//! Makes old recordings smaller instead of only deleting them: recordings
//! older than the configured age are re-encoded (720p, 30 fps, lower
//! bitrate) in the background, one at a time, and never while a game runs.

use std::path::{Path, PathBuf};
use std::process::Child;
use std::sync::Arc;
use std::time::Duration;

use anyhow::{Result, bail};
use chrono::Utc;
use tauri::{AppHandle, Emitter, Manager};

use crate::ffmpeg::Ffmpeg;
use crate::session::{GameRecord, RECORD_FILE};
use crate::settings::SettingsStore;
use crate::storage::AUDIO_CACHE_DIR;

/// Let startup settle before the first pass.
const FIRST_PASS: Duration = Duration::from_secs(120);
const PASS_EVERY: Duration = Duration::from_secs(20 * 60);
const POLL: Duration = Duration::from_secs(2);

pub fn spawn(app: AppHandle, settings: Arc<SettingsStore>, ffmpeg: Arc<Ffmpeg>) {
    std::thread::Builder::new()
        .name("shrink".into())
        .spawn(move || {
            std::thread::sleep(FIRST_PASS);
            loop {
                let days = settings.get().storage.shrink_after_days;
                if days > 0 {
                    pass(&app, &settings, &ffmpeg, days);
                }
                std::thread::sleep(PASS_EVERY);
            }
        })
        .expect("spawn shrink thread");
}

/// Recordings to shrink, oldest first.
fn candidates(root: &Path, days: u32) -> Vec<GameRecord> {
    let cutoff = Utc::now() - chrono::Duration::days(i64::from(days));
    let Ok(dirs) = std::fs::read_dir(root) else { return Vec::new() };
    let mut out: Vec<GameRecord> = dirs
        .flatten()
        .filter(|d| crate::storage::is_game_dir(&d.file_name().to_string_lossy()))
        .filter_map(|d| serde_json::from_slice::<GameRecord>(&std::fs::read(d.path().join(RECORD_FILE)).ok()?).ok())
        .filter(|r| {
            !r.video_shrunk
                && !r.favorite
                && !r.recently_downloaded()
                && r.started_at < cutoff
                && r.video_file.as_ref().is_some_and(|v| r.dir(root).join(v).is_file())
        })
        .collect();
    out.sort_by_key(|r| r.started_at);
    out
}

fn pass(app: &AppHandle, settings: &SettingsStore, ffmpeg: &Ffmpeg, days: u32) {
    let root = settings.get().recordings_dir;
    for record in candidates(&root, days) {
        if crate::finalize::game_running(app) || settings.get().storage.shrink_after_days == 0 {
            return;
        }
        let busy = app.try_state::<Arc<crate::uploads::Uploads>>().is_some_and(|u| u.is_pending(&record.id))
            || app.try_state::<crate::uploads::Downloads>().is_some_and(|d| d.0.is_pending(&record.id));
        if busy {
            continue;
        }
        match shrink(app, ffmpeg, &root, &record) {
            Ok(Some((before, after))) => {
                log::info!("shrank {} from {} MB to {} MB", record.id, before / 1_000_000, after / 1_000_000);
                let _ = app.emit(crate::watcher::EVT_GAME_SAVED, &record.id);
            }
            Ok(None) => return, // stopped for a game
            Err(e) => log::warn!("shrinking {} failed: {e:#}", record.id),
        }
    }
}

fn partial_path(video: &Path) -> PathBuf {
    video.with_extension("shrink.mp4")
}

/// Re-encode one recording. `Ok(None)` when it was stopped because a game started.
fn shrink(app: &AppHandle, ffmpeg: &Ffmpeg, root: &Path, record: &GameRecord) -> Result<Option<(u64, u64)>> {
    let Some(file) = record.video_file.as_deref() else { bail!("no recording") };
    let video = record.dir(root).join(file);
    let partial = partial_path(&video);
    let mut child: Child = ffmpeg.shrink_command(&video, &partial).spawn()?;
    loop {
        if let Some(status) = child.try_wait()? {
            if !status.success() {
                let _ = std::fs::remove_file(&partial);
                bail!("ffmpeg exited with {status}");
            }
            break;
        }
        if crate::finalize::game_running(app) {
            let _ = child.kill();
            let _ = child.wait();
            let _ = std::fs::remove_file(&partial);
            log::info!("shrinking {} paused for a game", record.id);
            return Ok(None);
        }
        std::thread::sleep(POLL);
    }
    replace(root, record, &video, &partial).map(Some)
}

/// Swap in the smaller file (if it is smaller) and mark the game as shrunk.
fn replace(root: &Path, record: &GameRecord, video: &Path, partial: &Path) -> Result<(u64, u64)> {
    let before = std::fs::metadata(video)?.len();
    let after = std::fs::metadata(partial)?.len();
    if after == 0 {
        let _ = std::fs::remove_file(partial);
        bail!("re-encode produced an empty file");
    }
    if after < before {
        if let Err(e) = std::fs::rename(partial, video) {
            let _ = std::fs::remove_file(partial);
            bail!("could not replace the recording (in use?): {e}");
        }
        // The player's audio-only copies were made from the old file.
        let _ = std::fs::remove_dir_all(record.dir(root).join(AUDIO_CACHE_DIR));
    } else {
        let _ = std::fs::remove_file(partial);
    }
    crate::clips::update_record(root, &record.id, |r| {
        r.video_shrunk = true;
        Ok(())
    })?;
    Ok((before, after.min(before)))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn game(root: &Path, id: &str, days_old: i64, favorite: bool) -> GameRecord {
        let mut r = GameRecord::new(&serde_json::json!({}));
        r.id = id.into();
        r.started_at = Utc::now() - chrono::Duration::days(days_old);
        r.video_file = Some("video.mp4".into());
        r.favorite = favorite;
        r.save(root).unwrap();
        std::fs::write(r.dir(root).join("video.mp4"), vec![0u8; 100]).unwrap();
        r
    }

    #[test]
    fn picks_old_non_favourite_recordings() {
        let root = std::env::temp_dir().join(format!("hazuki-shrink-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        game(&root, "2026-01-01_10-00-00", 40, false);
        game(&root, "2026-01-02_10-00-00", 35, true);
        game(&root, "2026-01-03_10-00-00", 2, false);
        let mut done = game(&root, "2026-01-04_10-00-00", 50, false);
        done.video_shrunk = true;
        done.save(&root).unwrap();
        let ids: Vec<String> = candidates(&root, 30).into_iter().map(|r| r.id).collect();
        assert_eq!(ids, ["2026-01-01_10-00-00"]);

        // A bigger result is thrown away but the game still counts as done.
        let r = candidates(&root, 30).remove(0);
        let video = r.dir(&root).join("video.mp4");
        std::fs::write(partial_path(&video), vec![1u8; 500]).unwrap();
        assert_eq!(replace(&root, &r, &video, &partial_path(&video)).unwrap(), (100, 100));
        assert!(!partial_path(&video).exists());
        assert!(candidates(&root, 30).is_empty());
        std::fs::remove_dir_all(&root).unwrap();
    }

    /// Needs an ffmpeg: `HAZUKI_FFMPEG=<ffmpeg.exe> cargo test shrinks_real_video -- --ignored`
    #[test]
    #[ignore]
    fn shrinks_real_video() {
        let exe = PathBuf::from(std::env::var("HAZUKI_FFMPEG").unwrap());
        let ffmpeg = Ffmpeg::at(exe.clone());
        let dir = std::env::temp_dir().join(format!("hazuki-shrink-real-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let input = dir.join("video.mp4");
        let ok = std::process::Command::new(&exe)
            .args(["-loglevel", "error", "-y", "-f", "lavfi", "-i", "testsrc2=size=1920x1080:rate=60:duration=4"])
            .args(["-f", "lavfi", "-i", "sine=duration=4", "-f", "lavfi", "-i", "sine=frequency=880:duration=4"])
            .args(["-map", "0", "-map", "1", "-map", "2", "-c:v", "libx264", "-b:v", "20M", "-pix_fmt", "yuv420p"])
            .arg(&input)
            .status()
            .unwrap()
            .success();
        assert!(ok);
        let out = partial_path(&input);
        assert!(ffmpeg.shrink_command(&input, &out).status().unwrap().success());
        assert!(std::fs::metadata(&out).unwrap().len() < std::fs::metadata(&input).unwrap().len() / 2);
        assert_eq!(ffmpeg.audio_stream_count(&out).unwrap(), 2);
        assert!((ffmpeg.duration(&out).unwrap() - 4.0).abs() < 0.2);
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
