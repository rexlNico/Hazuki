//! Clip files stored in `<game>/clips/`. Unlike full recordings, clips are
//! never removed by storage cleanup.

use std::path::{Path, PathBuf};
use std::sync::Mutex;

use anyhow::{Context, Result, bail};
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};

use crate::ffmpeg::{AudioChoice, Ffmpeg};
use crate::highlights;
use crate::session::{GameRecord, RECORD_FILE};

pub const CLIPS_DIR: &str = "clips";

/// Serializes read-modify-write of `game.json` between background clip jobs
/// and UI commands.
static RECORD_LOCK: Mutex<()> = Mutex::new(());

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ClipKind {
    /// Cut automatically from a detected highlight.
    Auto,
    /// Exported by the user from the clip editor.
    Manual,
    /// Saved with the clip hotkey during the game.
    Hotkey,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Clip {
    /// File name inside `<game>/clips/`.
    pub file: String,
    pub label: String,
    pub kind: ClipKind,
    /// Range in the source recording (video seconds).
    pub start: f64,
    pub end: f64,
    pub created_at: DateTime<Utc>,
}

pub fn clips_dir(root: &Path, game_id: &str) -> PathBuf {
    root.join(game_id).join(CLIPS_DIR)
}

/// File-name-safe version of a label: `Double kill` → `double-kill`.
fn slug(label: &str) -> String {
    let s: String = label
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() { c.to_ascii_lowercase() } else { '-' })
        .collect();
    let s = s.split('-').filter(|p| !p.is_empty()).collect::<Vec<_>>().join("-");
    if s.is_empty() { "clip".into() } else { s }
}

/// Load, modify and save a game record under the global record lock.
pub fn update_record<T>(root: &Path, id: &str, f: impl FnOnce(&mut GameRecord) -> Result<T>) -> Result<T> {
    let _guard = RECORD_LOCK.lock().unwrap();
    let path = root.join(id).join(RECORD_FILE);
    let mut record: GameRecord = serde_json::from_slice(&std::fs::read(&path)?)?;
    let out = f(&mut record)?;
    record.save(root)?;
    Ok(out)
}

fn source_video(root: &Path, record: &GameRecord) -> Result<PathBuf> {
    let file = record.video_file.as_deref().context("game has no recording")?;
    let path = record.dir(root).join(file);
    if !path.is_file() {
        bail!("recording file is missing (deleted by storage cleanup?)");
    }
    Ok(path)
}

/// Cut every highlight of a game into its own clip (stream copy, fast).
/// Existing auto clips are replaced; manual clips are kept.
pub fn generate_auto_clips(ffmpeg: &Ffmpeg, root: &Path, id: &str) -> Result<Vec<Clip>> {
    let record: GameRecord = {
        let _guard = RECORD_LOCK.lock().unwrap();
        serde_json::from_slice(&std::fs::read(root.join(id).join(RECORD_FILE))?)?
    };
    let video = source_video(root, &record)?;
    let dir = clips_dir(root, id);
    std::fs::create_dir_all(&dir)?;

    // Remove previous auto clips so regenerating stays consistent.
    for old in record.clips.iter().filter(|c| c.kind == ClipKind::Auto) {
        let _ = std::fs::remove_file(dir.join(&old.file));
    }

    let mut clips = Vec::new();
    for (i, h) in highlights::highlights(&record).iter().enumerate() {
        let file = format!("{:02}-{}.mp4", i + 1, slug(&h.label));
        if let Err(e) = ffmpeg.cut_copy(&video, h.start, h.end, &dir.join(&file)) {
            log::warn!("clip {file} failed: {e:#}");
            continue;
        }
        clips.push(Clip {
            file,
            label: h.label.clone(),
            kind: ClipKind::Auto,
            start: h.start,
            end: h.end,
            created_at: Utc::now(),
        });
    }

    let created = clips.clone();
    update_record(root, id, move |r| {
        r.clips.retain(|c| c.kind != ClipKind::Auto);
        r.clips.extend(clips);
        Ok(())
    })?;
    log::info!("{} auto clips created for {id}", created.len());
    Ok(created)
}

/// Seconds kept after a hotkey press (the press usually comes right after the play).
const HOTKEY_POST_ROLL: f64 = 2.0;

/// Cut a clip for every clip-hotkey bookmark that doesn't have one yet.
/// Returns the file names of the new clips.
pub fn generate_hotkey_clips(ffmpeg: &Ffmpeg, root: &Path, id: &str, seconds: u32) -> Result<Vec<String>> {
    let record: GameRecord = {
        let _guard = RECORD_LOCK.lock().unwrap();
        serde_json::from_slice(&std::fs::read(root.join(id).join(RECORD_FILE))?)?
    };
    if record.bookmarks.is_empty() {
        return Ok(Vec::new());
    }
    let video = source_video(root, &record)?;
    let dir = clips_dir(root, id);
    std::fs::create_dir_all(&dir)?;

    let mut clips = Vec::new();
    for (i, &at) in record.bookmarks.iter().enumerate() {
        let file = format!("hotkey-{:02}.mp4", i + 1);
        if record.clips.iter().any(|c| c.file == file) {
            continue;
        }
        let (start, end) = ((at - seconds as f64).max(0.0), at + HOTKEY_POST_ROLL);
        if let Err(e) = ffmpeg.cut_copy(&video, start, end, &dir.join(&file)) {
            log::warn!("hotkey clip {file} failed: {e:#}");
            continue;
        }
        clips.push(Clip {
            file,
            label: format!("Hotkey clip {}", i + 1),
            kind: ClipKind::Hotkey,
            start,
            end,
            created_at: Utc::now(),
        });
    }
    let files = clips.iter().map(|c| c.file.clone()).collect();
    update_record(root, id, move |r| {
        r.clips.extend(clips);
        Ok(())
    })?;
    Ok(files)
}

/// Re-encode a user-chosen range into a shareable clip.
pub fn export_clip(
    ffmpeg: &Ffmpeg,
    root: &Path,
    id: &str,
    start: f64,
    end: f64,
    audio: AudioChoice,
    label: &str,
) -> Result<Clip> {
    if !(end > start && start >= 0.0) {
        bail!("invalid clip range");
    }
    let record: GameRecord = {
        let _guard = RECORD_LOCK.lock().unwrap();
        serde_json::from_slice(&std::fs::read(root.join(id).join(RECORD_FILE))?)?
    };
    let video = source_video(root, &record)?;
    let dir = clips_dir(root, id);
    std::fs::create_dir_all(&dir)?;

    let label = if label.trim().is_empty() { "Clip" } else { label.trim() };
    let stamp = Utc::now().format("%H%M%S");
    let file = format!("edit-{stamp}-{}.mp4", slug(label));
    ffmpeg.export(&video, start, end, audio, &dir.join(&file))?;

    let clip = Clip {
        file,
        label: label.to_string(),
        kind: ClipKind::Manual,
        start,
        end,
        created_at: Utc::now(),
    };
    let saved = clip.clone();
    update_record(root, id, move |r| {
        r.clips.push(saved);
        Ok(())
    })?;
    Ok(clip)
}

pub fn delete_clip(root: &Path, id: &str, file: &str) -> Result<()> {
    if file.contains(['/', '\\']) || file.contains("..") {
        bail!("invalid clip file name");
    }
    update_record(root, id, |r| {
        r.clips.retain(|c| c.file != file);
        Ok(())
    })?;
    let path = clips_dir(root, id).join(file);
    if path.exists() {
        std::fs::remove_file(path)?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn slugs_labels() {
        assert_eq!(slug("Double kill"), "double-kill");
        assert_eq!(slug("Fire dragon (stolen!)"), "fire-dragon-stolen");
        assert_eq!(slug("Killed by a turret +2"), "killed-by-a-turret-2");
        assert_eq!(slug("!!!"), "clip");
    }
}
