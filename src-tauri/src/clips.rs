//! Clip files stored in `<game>/clips/`. Unlike full recordings, clips are
//! never removed by storage cleanup.

use std::path::{Path, PathBuf};
use std::sync::Mutex;

use anyhow::{Context, Result, bail};
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};

use crate::ffmpeg::{AudioMap, Ffmpeg};
use crate::highlights;
use crate::session::{GameRecord, RECORD_FILE};

pub const CLIPS_DIR: &str = "clips";
/// Size-limited copies made for sharing, inside the clips folder.
pub const SHARE_DIR: &str = "share";

/// Which sources to keep in an exported clip.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AudioChoice {
    pub game: bool,
    pub mic: bool,
    pub discord: bool,
}

impl AudioChoice {
    fn includes(&self, track: &str) -> bool {
        match track {
            "game" => self.game,
            "mic" => self.mic,
            "discord" => self.discord,
            _ => false,
        }
    }
}

/// The separate audio tracks of a recording (after the combined track 0).
/// Older records didn't save them, so they are guessed from the file.
pub fn audio_tracks(ffmpeg: Option<&Ffmpeg>, root: &Path, record: &GameRecord) -> Vec<String> {
    if let Some(tracks) = &record.audio_tracks {
        return tracks.clone();
    }
    let count = ffmpeg
        .zip(source_video(root, record).ok())
        .and_then(|(f, video)| f.audio_stream_count(&video).ok())
        .unwrap_or(2);
    // Combined + game, then mic and Discord (mic is the more common one).
    ["game", "mic", "discord"].iter().take(count.saturating_sub(1)).map(|t| t.to_string()).collect()
}

/// Map an audio choice onto a recording's tracks.
fn audio_map(tracks: &[String], choice: AudioChoice) -> AudioMap {
    let wanted: Vec<usize> = tracks
        .iter()
        .enumerate()
        .filter(|(_, t)| choice.includes(t))
        .map(|(i, _)| i + 1)
        .collect();
    match wanted.len() {
        0 => AudioMap::None,
        // Track 0 already holds exactly this mix.
        n if n == tracks.len() => AudioMap::Track(0),
        1 => AudioMap::Track(wanted[0]),
        _ => AudioMap::Mix(wanted),
    }
}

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

/// Re-encode a user-chosen range into a shareable clip, optionally kept
/// under `max_bytes` (e.g. Discord's upload limit).
#[allow(clippy::too_many_arguments)]
pub fn export_clip(
    ffmpeg: &Ffmpeg,
    root: &Path,
    id: &str,
    start: f64,
    end: f64,
    audio: AudioChoice,
    max_bytes: Option<u64>,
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
    let tracks = audio_tracks(Some(ffmpeg), root, &record);
    ffmpeg.export(&video, start, end, &audio_map(&tracks, audio), max_bytes, &dir.join(&file))?;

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

/// Make a copy of a clip that fits in `max_bytes` (for Discord), in
/// `clips/share/`. Reuses an earlier copy of the same size.
pub fn share_clip(ffmpeg: &Ffmpeg, root: &Path, id: &str, file: &str, max_bytes: u64) -> Result<PathBuf> {
    if file.contains(['/', '\\']) || file.contains("..") {
        bail!("invalid clip file name");
    }
    let record = crate::session::load(root, id)?;
    let clip = record.clips.iter().find(|c| c.file == file).context("clip not found")?;
    let source = clips_dir(root, id).join(file);
    if !source.is_file() {
        bail!("clip file is missing");
    }
    let out_dir = clips_dir(root, id).join(SHARE_DIR);
    std::fs::create_dir_all(&out_dir)?;
    let output = out_dir.join(share_name(file, max_bytes));
    if output.is_file() {
        return Ok(output);
    }
    let seconds = clip.end - clip.start;
    // Track 0 of a clip is everything mixed (cut clips) or the chosen audio (edited clips).
    let tmp = output.with_extension("part.mp4");
    let result = ffmpeg.export(&source, 0.0, seconds, &AudioMap::Track(0), Some(max_bytes), &tmp);
    if let Err(e) = result {
        let _ = std::fs::remove_file(&tmp);
        return Err(e);
    }
    std::fs::rename(&tmp, &output)?;
    Ok(output)
}

/// A clip of the game with its file checked to be on disk.
fn existing_clip(root: &Path, id: &str, file: &str) -> Result<(Clip, PathBuf)> {
    if file.contains(['/', '\\']) || file.contains("..") {
        bail!("invalid clip file name");
    }
    let record = crate::session::load(root, id)?;
    let clip = record.clips.iter().find(|c| c.file == file).context("clip not found")?.clone();
    let source = clips_dir(root, id).join(file);
    if !source.is_file() {
        bail!("clip file is missing");
    }
    Ok((clip, source))
}

/// `start..end` (seconds into the clip) is a usable part of a clip that long.
fn valid_part(start: f64, end: f64, length: f64) -> bool {
    start.is_finite() && end.is_finite() && start >= 0.0 && end - start >= 0.5 && end <= length + 0.5
}

/// Save `start..end` of a clip (seconds into the clip) as a new clip.
pub fn trim_clip(
    ffmpeg: &Ffmpeg,
    root: &Path,
    id: &str,
    file: &str,
    start: f64,
    end: f64,
    label: Option<&str>,
) -> Result<Clip> {
    let (clip, source) = existing_clip(root, id, file)?;
    if !valid_part(start, end, clip.end - clip.start) {
        bail!("invalid trim range");
    }
    let label = match label.filter(|l| !l.trim().is_empty()) {
        Some(l) => clean_label(l)?,
        None => format!("{} (trimmed)", clip.label.trim_end_matches(" (trimmed)")),
    };
    let stamp = Utc::now().format("%H%M%S");
    let out = format!("edit-{stamp}-{}.mp4", slug(&label));
    // Track 0 of a clip is its sound (all tracks mixed, or the chosen mix).
    ffmpeg.export(&source, start, end, &AudioMap::Track(0), None, &clips_dir(root, id).join(&out))?;
    let trimmed = Clip {
        file: out,
        label,
        kind: ClipKind::Manual,
        start: clip.start + start,
        end: clip.start + end,
        created_at: Utc::now(),
    };
    let saved = trimmed.clone();
    update_record(root, id, move |r| {
        r.clips.push(saved);
        Ok(())
    })?;
    Ok(trimmed)
}

/// Longest GIF export, in seconds (GIFs get big quickly).
pub const GIF_MAX_SECONDS: f64 = 15.0;

/// Make a GIF of `start..end` of a clip in `clips/share/`.
pub fn gif_clip(ffmpeg: &Ffmpeg, root: &Path, id: &str, file: &str, start: f64, end: f64, height: u32) -> Result<PathBuf> {
    let (clip, source) = existing_clip(root, id, file)?;
    if !valid_part(start, end, clip.end - clip.start) {
        bail!("invalid GIF range");
    }
    if end - start > GIF_MAX_SECONDS + 0.05 {
        bail!("a GIF can be at most {GIF_MAX_SECONDS:.0} seconds; make it shorter");
    }
    let fps = if height > 480 { 15 } else { 12 };
    let out_dir = clips_dir(root, id).join(SHARE_DIR);
    std::fs::create_dir_all(&out_dir)?;
    let stem = file.strip_suffix(".mp4").unwrap_or(file);
    let output = out_dir.join(format!("{stem}-{:.0}-{:.0}-{height}p.gif", start * 10.0, end * 10.0));
    if output.is_file() {
        return Ok(output);
    }
    let tmp = output.with_extension("part.gif");
    if let Err(e) = ffmpeg.gif(&source, start, end, height, fps, &tmp) {
        let _ = std::fs::remove_file(&tmp);
        return Err(e);
    }
    std::fs::rename(&tmp, &output)?;
    Ok(output)
}

/// `03-double-kill.mp4` + 10 MB → `03-double-kill-10mb.mp4`.
fn share_name(file: &str, max_bytes: u64) -> String {
    let stem = file.strip_suffix(".mp4").unwrap_or(file);
    format!("{stem}-{}mb.mp4", max_bytes / 1_000_000)
}

/// Longest clip name.
pub const MAX_LABEL: usize = 60;

/// A clip name as typed: trimmed, not empty, not too long.
fn clean_label(label: &str) -> Result<String> {
    let label = label.trim();
    if label.is_empty() {
        bail!("the clip needs a name");
    }
    if label.chars().count() > MAX_LABEL {
        bail!("clip names can be at most {MAX_LABEL} characters");
    }
    Ok(label.to_string())
}

/// Give a clip another name (the file keeps its name).
pub fn rename_clip(root: &Path, id: &str, file: &str, label: &str) -> Result<Clip> {
    let label = clean_label(label)?;
    update_record(root, id, |r| {
        let clip = r.clips.iter_mut().find(|c| c.file == file).context("clip not found")?;
        clip.label = label;
        Ok(clip.clone())
    })
}

pub fn delete_clip(root: &Path, id: &str, file: &str) -> Result<()> {
    if file.contains(['/', '\\']) || file.contains("..") {
        bail!("invalid clip file name");
    }
    update_record(root, id, |r| {
        // A clip backed up to the cloud stays listed so it can be downloaded again.
        let in_cloud = r.uploaded.iter().any(|u| u.path == format!("{CLIPS_DIR}/{file}"));
        if !in_cloud {
            r.clips.retain(|c| c.file != file);
        }
        Ok(())
    })?;
    let path = clips_dir(root, id).join(file);
    if path.exists() {
        std::fs::remove_file(path)?;
    }
    crate::thumbs::remove_clip_thumb(root, id, file);
    // Shared copies of it, too.
    let stem = file.strip_suffix(".mp4").unwrap_or(file);
    if let Ok(entries) = std::fs::read_dir(clips_dir(root, id).join(SHARE_DIR)) {
        for entry in entries.flatten() {
            let name = entry.file_name().to_string_lossy().into_owned();
            if name.strip_prefix(stem).is_some_and(|rest| rest.starts_with('-') && rest.ends_with("mb.mp4")) {
                let _ = std::fs::remove_file(entry.path());
            }
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn checks_clip_names() {
        assert_eq!(clean_label("  Baron steal ").unwrap(), "Baron steal");
        assert!(clean_label("   ").is_err());
        assert!(clean_label(&"x".repeat(MAX_LABEL)).is_ok());
        assert!(clean_label(&"x".repeat(MAX_LABEL + 1)).is_err());
    }

    #[test]
    fn slugs_labels() {
        assert_eq!(slug("Double kill"), "double-kill");
        assert_eq!(slug("Fire dragon (stolen!)"), "fire-dragon-stolen");
        assert_eq!(slug("Killed by a turret +2"), "killed-by-a-turret-2");
        assert_eq!(slug("!!!"), "clip");
    }

    #[test]
    fn maps_audio_choices_to_tracks() {
        let all: Vec<String> = ["game", "mic", "discord"].map(String::from).to_vec();
        let pick = |game, mic, discord| audio_map(&all, AudioChoice { game, mic, discord });
        assert_eq!(pick(true, true, true), AudioMap::Track(0));
        assert_eq!(pick(true, false, false), AudioMap::Track(1));
        assert_eq!(pick(false, false, true), AudioMap::Track(3));
        assert_eq!(pick(true, false, true), AudioMap::Mix(vec![1, 3]));
        assert_eq!(pick(false, false, false), AudioMap::None);
        // Recording without a mic track: game + Discord is everything.
        let no_mic: Vec<String> = ["game", "discord"].map(String::from).to_vec();
        assert_eq!(audio_map(&no_mic, AudioChoice { game: true, mic: true, discord: true }), AudioMap::Track(0));
        assert_eq!(audio_map(&no_mic, AudioChoice { game: false, mic: false, discord: true }), AudioMap::Track(2));
    }

    #[test]
    fn deleting_a_backed_up_clip_keeps_it_listed() {
        use crate::uploads::UploadedFile;
        let root = std::env::temp_dir().join(format!("hazuki-clips-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        let id = "2026-12-01_10-00-00";
        let mut r = GameRecord::new(&serde_json::json!({}));
        r.id = id.into();
        for file in ["01-kill.mp4", "02-kill.mp4"] {
            r.clips.push(Clip {
                file: file.into(),
                label: "Kill".into(),
                kind: ClipKind::Auto,
                start: 0.0,
                end: 5.0,
                created_at: Utc::now(),
            });
        }
        r.uploaded.push(UploadedFile {
            path: "clips/01-kill.mp4".into(),
            provider: crate::cloud::CloudProvider::Nextcloud,
            uploaded_at: Utc::now(),
        });
        r.save(&root).unwrap();
        std::fs::create_dir_all(clips_dir(&root, id)).unwrap();
        for file in ["01-kill.mp4", "02-kill.mp4"] {
            std::fs::write(clips_dir(&root, id).join(file), b"clip").unwrap();
        }

        delete_clip(&root, id, "01-kill.mp4").unwrap();
        delete_clip(&root, id, "02-kill.mp4").unwrap();
        let r: GameRecord = serde_json::from_slice(&std::fs::read(root.join(id).join(RECORD_FILE)).unwrap()).unwrap();
        let left: Vec<&str> = r.clips.iter().map(|c| c.file.as_str()).collect();
        assert_eq!(left, ["01-kill.mp4"]);
        assert!(!clips_dir(&root, id).join("01-kill.mp4").exists());
        std::fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn share_names() {
        assert_eq!(share_name("03-double-kill.mp4", 10_000_000), "03-double-kill-10mb.mp4");
    }
}
