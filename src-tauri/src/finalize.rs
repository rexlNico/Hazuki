//! After a game is saved: cut the loading screen (and the black frames before
//! the capture hooks in) and rewrite the MP4 with its index at the front, so
//! the player opens it instantly. Lossless (stream copy), a few seconds per
//! game.
//!
//! New games are finalized right after they're saved; older recordings are
//! done one at a time in the background while no game is running.

use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use anyhow::{Context, Result, bail};
use tauri::{AppHandle, Emitter, Manager};

use crate::ffmpeg::{Ffmpeg, FrameStat};
use crate::session::{self, GameRecord};
use crate::settings::SettingsStore;
use crate::watcher::SharedStatus;

/// How much of the start of a recording is searched for the game start.
const SCAN_SECONDS: f64 = 300.0;
/// Average brightness above which a frame isn't black.
const LIT_LUMA: f64 = 30.0;
/// Scene-change score of the cut from the loading screen into the game.
const GAME_CUT: f64 = 0.3;
/// Don't bother rewriting a file to drop less than this.
const MIN_TRIM: f64 = 1.0;
/// Frames are sampled every 0.5 s, so the real cut is up to 0.5 s earlier.
const SAMPLE_HALF: f64 = 0.25;
/// Free space to leave on the drive besides the rewritten copy.
const RESERVE_BYTES: u64 = 2 << 30;

/// Video time where the game itself starts: the cut out of the loading
/// screen, or (for recordings started in game) the first non-black frame.
pub fn game_start(frames: &[FrameStat], has_loading_screen: bool) -> Option<f64> {
    let lit = frames.iter().find(|f| f.luma > LIT_LUMA)?;
    if !has_loading_screen {
        return Some(lit.time);
    }
    // The first lit frame is itself a big cut (black -> loading screen).
    frames.iter().find(|f| f.time > lit.time + 1.0 && f.scene >= GAME_CUT).map(|f| f.time)
}

/// Shift everything stored in video seconds after `trimmed` seconds were cut
/// from the front. `game_start` (when found in a recording that included the
/// loading screen) also corrects the game clock offset, which older versions
/// synced during the loading screen.
fn shift_times(record: &mut GameRecord, trimmed: f64, game_start: Option<f64>, had_loading_screen: bool) {
    match (had_loading_screen, game_start) {
        (true, Some(start)) => record.game_time_offset = Some(start - SAMPLE_HALF - trimmed),
        _ => {
            if let Some(offset) = &mut record.game_time_offset {
                *offset -= trimmed;
            }
        }
    }
    for b in &mut record.bookmarks {
        *b = (*b - trimmed).max(0.0);
    }
    for m in &mut record.markers {
        m.time = (m.time - trimmed).max(0.0);
    }
    for c in &mut record.clips {
        c.start = (c.start - trimmed).max(0.0);
        c.end = (c.end - trimmed).max(0.0);
    }
}

fn backup_path(video: &Path) -> PathBuf {
    video.with_extension("orig.mp4")
}

/// Put back a video left as `.orig.mp4` by an interrupted swap.
fn recover(video: &Path) {
    let backup = backup_path(video);
    if !video.exists() && backup.exists() {
        match std::fs::rename(&backup, video) {
            Ok(()) => log::warn!("restored {} after an interrupted rewrite", video.display()),
            Err(e) => log::error!("could not restore {}: {e}", backup.display()),
        }
    }
    let _ = std::fs::remove_file(video.with_extension("part.mp4"));
}

/// Swap the rewritten file in, keeping the original until it's done.
fn replace(video: &Path, part: &Path) -> Result<()> {
    let backup = backup_path(video);
    std::fs::rename(video, &backup).context("video is in use")?;
    if let Err(e) = std::fs::rename(part, video) {
        let _ = std::fs::rename(&backup, video);
        return Err(e).context("could not move the rewritten video into place");
    }
    let _ = std::fs::remove_file(&backup);
    Ok(())
}

/// Finalize one game's recording. Returns whether the file was rewritten.
pub fn finalize(ffmpeg: &Ffmpeg, root: &Path, id: &str, trim_loading: bool) -> Result<bool> {
    let record = session::load(root, id)?;
    let Some(file) = record.video_file.clone().filter(|_| !record.video_finalized && !record.video_removed) else {
        return Ok(false);
    };
    let video = record.dir(root).join(file);
    recover(&video);
    if !video.is_file() {
        return Ok(false);
    }
    let size = video.metadata()?.len();
    if crate::storage::free_space(&video).is_some_and(|free| free < size + RESERVE_BYTES) {
        bail!("not enough free disk space to rewrite the video");
    }

    let had_loading_screen = !record.starts_in_game;
    let start = if trim_loading {
        match ffmpeg.frame_stats(&video, SCAN_SECONDS) {
            Ok(frames) => game_start(&frames, had_loading_screen),
            Err(e) => {
                log::warn!("could not scan {id} for the game start: {e:#}");
                None
            }
        }
    } else {
        None
    };
    let cut = start.filter(|t| *t >= MIN_TRIM);

    let before = ffmpeg.duration(&video)?;
    let part = video.with_extension("part.mp4");
    if let Err(e) = ffmpeg.remux(&video, cut, &part) {
        let _ = std::fs::remove_file(&part);
        return Err(e);
    }
    let after = ffmpeg.duration(&part).unwrap_or(0.0);
    let expected = before - cut.unwrap_or(0.0);
    // Stream copy only cuts at keyframes, so up to a few seconds more stay in.
    if after < expected - 1.0 || after > before + 1.0 {
        let _ = std::fs::remove_file(&part);
        bail!("rewritten video has an unexpected length ({after:.1}s, expected about {expected:.1}s)");
    }
    replace(&video, &part)?;
    let trimmed = if cut.is_some() { (before - after).max(0.0) } else { 0.0 };

    // Reload: the record may have changed (clips, favourite) meanwhile.
    let mut record = session::load(root, id)?;
    shift_times(&mut record, trimmed, start, had_loading_screen && trim_loading);
    if start.is_some() || !had_loading_screen {
        record.starts_in_game = true;
    }
    record.video_finalized = true;
    record.save(root)?;
    log::info!(
        "finalized {id}: {}index moved to the front",
        if trimmed > 0.0 { format!("cut {trimmed:.1}s from the start, ") } else { String::new() }
    );
    Ok(true)
}

/// Finalize older recordings, newest first, one at a time and only while no
/// game is running. Runs once per app start.
pub fn spawn_backlog(app: AppHandle, ffmpeg: Arc<Ffmpeg>, settings: Arc<SettingsStore>) {
    std::thread::spawn(move || {
        // Let the app and the watcher settle first.
        std::thread::sleep(Duration::from_secs(30));
        let root = settings.root();
        let mut ids: Vec<String> = std::fs::read_dir(&root)
            .into_iter()
            .flatten()
            .flatten()
            .filter(|e| e.path().join(session::RECORD_FILE).is_file())
            .map(|e| e.file_name().to_string_lossy().into_owned())
            .collect();
        // Folder names are start timestamps.
        ids.sort_unstable_by(|a, b| b.cmp(a));

        for id in ids {
            // The folder may have changed in settings meanwhile.
            let root = settings.root();
            let Ok(record) = session::load(&root, &id) else { continue };
            if record.video_finalized || record.video_removed || record.video_file.is_none() {
                continue;
            }
            while game_running(&app) {
                std::thread::sleep(Duration::from_secs(30));
            }
            let uploading = app
                .try_state::<Arc<crate::uploads::Uploads>>()
                .is_some_and(|u| u.is_pending(&id));
            if uploading {
                continue;
            }
            match finalize(&ffmpeg, &root, &id, settings.get().video.skip_loading_screen) {
                Ok(true) => {
                    let _ = app.emit(crate::watcher::EVT_GAME_SAVED, &id);
                }
                Ok(false) => {}
                Err(e) => log::warn!("could not finalize {id}: {e:#}"),
            }
        }
    });
}

pub(crate) fn game_running(app: &AppHandle) -> bool {
    app.try_state::<SharedStatus>().is_some_and(|s| {
        let s = s.0.lock().unwrap();
        s.recording || s.phase.as_deref().is_some_and(crate::watcher::is_in_game_phase)
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn frame(time: f64, luma: f64, scene: f64) -> FrameStat {
        FrameStat { time, luma, scene }
    }

    /// Black until 8 s, loading screen until 31 s, then the game (measured on
    /// a real recording).
    fn recording() -> Vec<FrameStat> {
        let mut f = vec![frame(0.0, 16.0, 0.0), frame(7.5, 16.0, 0.0), frame(8.0, 74.0, 0.58)];
        f.extend((17..62).map(|i| frame(i as f64 / 2.0, 74.0, 0.01)));
        f.push(frame(31.0, 84.0, 0.40));
        f.push(frame(33.5, 62.0, 0.28));
        f
    }

    #[test]
    fn finds_the_end_of_the_loading_screen() {
        assert_eq!(game_start(&recording(), true), Some(31.0));
        // Started in game: only the black frames go.
        assert_eq!(game_start(&recording(), false), Some(8.0));
        assert_eq!(game_start(&[frame(0.0, 16.0, 0.0)], true), None);
    }

    #[test]
    fn shifts_times_after_a_cut() {
        let mut r = GameRecord::new(&json!({}));
        r.game_time_offset = Some(5.07);
        r.bookmarks = vec![10.0, 100.0];
        r.markers = vec![crate::session::Marker { time: 50.8, text: "recall".into() }];
        // Loading screen recording: offset comes from the detected start.
        shift_times(&mut r, 30.8, Some(31.0), true);
        assert!((r.game_time_offset.unwrap() - (31.0 - SAMPLE_HALF - 30.8)).abs() < 1e-9);
        assert_eq!(r.bookmarks[0], 0.0);
        assert!((r.bookmarks[1] - 69.2).abs() < 1e-9);
        assert!((r.markers[0].time - 20.0).abs() < 1e-9);

        let mut r = GameRecord::new(&json!({}));
        r.game_time_offset = Some(-3.0);
        shift_times(&mut r, 6.5, Some(7.0), false);
        assert_eq!(r.game_time_offset, Some(-9.5));
    }
}

/// Manual check on a real recording: `HAZUKI_ROOT=<copy of recordings>
/// HAZUKI_GAME=<id> HAZUKI_FFMPEG=<ffmpeg.exe> cargo test finalize_real -- --ignored`
#[cfg(test)]
#[test]
#[ignore]
fn finalize_real() {
    let root = PathBuf::from(std::env::var("HAZUKI_ROOT").unwrap());
    let id = std::env::var("HAZUKI_GAME").unwrap();
    let ffmpeg = Ffmpeg::at(PathBuf::from(std::env::var("HAZUKI_FFMPEG").unwrap()));
    let before = session::load(&root, &id).unwrap();
    assert!(finalize(&ffmpeg, &root, &id, true).unwrap());
    let after = session::load(&root, &id).unwrap();
    println!("offset {:?} -> {:?}", before.game_time_offset, after.game_time_offset);
    assert!(after.video_finalized && after.starts_in_game);
    // Second run is a no-op.
    assert!(!finalize(&ffmpeg, &root, &id, true).unwrap());
}
