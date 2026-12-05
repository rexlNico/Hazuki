//! Montages: several clips joined into one video, kept in `<root>/Montages/`.

use std::path::{Path, PathBuf};

use anyhow::{Context, Result, bail};
use chrono::{DateTime, Local, Utc};
use serde::{Deserialize, Serialize};

use crate::clips::CLIPS_DIR;
use crate::ffmpeg::{Ffmpeg, MontagePart};
use crate::settings::VideoSettings;

pub const MONTAGE_DIR: &str = "Montages";
const MAX_TITLE: usize = 60;
const MAX_PARTS: usize = 50;

/// A clip to put in a montage.
#[derive(Debug, Clone, Deserialize)]
pub struct Part {
    /// Game id.
    pub id: String,
    pub file: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Montage {
    pub file: String,
    /// Absolute path, for the player.
    pub path: String,
    pub title: String,
    pub bytes: u64,
    pub created_at: DateTime<Utc>,
}

pub fn dir(root: &Path) -> PathBuf {
    root.join(MONTAGE_DIR)
}

/// A montage file inside the montage folder (no paths smuggled in).
pub fn file_path(root: &Path, file: &str) -> Result<PathBuf> {
    if file.is_empty() || file.contains(['/', '\\']) || file.contains("..") || !file.ends_with(".mp4") {
        bail!("invalid montage file name");
    }
    Ok(dir(root).join(file))
}

/// Title → file-name-safe text (keeps spaces and most letters).
fn clean_title(title: &str) -> String {
    let t: String = title
        .chars()
        .map(|c| if c.is_control() || "<>:\"/\\|?*".contains(c) { ' ' } else { c })
        .collect();
    let t = t.split_whitespace().collect::<Vec<_>>().join(" ");
    let t: String = t.chars().take(MAX_TITLE).collect();
    let t = t.trim_end_matches(['.', ' ']).to_string();
    if t.is_empty() { "Montage".into() } else { t }
}

/// `2026-12-05_21-30-00 Best plays.mp4` → `Best plays`.
fn title_of(file: &str) -> String {
    let stem = file.strip_suffix(".mp4").unwrap_or(file);
    match stem.split_once(' ') {
        Some((date, title)) if date.len() == 19 && date.chars().all(|c| c.is_ascii_digit() || c == '-' || c == '_') => {
            title.to_string()
        }
        _ => stem.to_string(),
    }
}

pub fn list(root: &Path) -> Vec<Montage> {
    let Ok(entries) = std::fs::read_dir(dir(root)) else {
        return Vec::new();
    };
    let mut out: Vec<Montage> = entries
        .flatten()
        .filter_map(|e| {
            let file = e.file_name().to_string_lossy().into_owned();
            if !file.ends_with(".mp4") || file.ends_with(".part.mp4") {
                return None;
            }
            let meta = e.metadata().ok()?;
            Some(Montage {
                title: title_of(&file),
                path: e.path().display().to_string(),
                bytes: meta.len(),
                created_at: meta.modified().ok().map(DateTime::<Utc>::from).unwrap_or_else(Utc::now),
                file,
            })
        })
        .collect();
    out.sort_by(|a, b| b.created_at.cmp(&a.created_at));
    out
}

/// Join `parts` (in this order) into a new montage.
pub fn create(ffmpeg: &Ffmpeg, root: &Path, video: &VideoSettings, parts: &[Part], title: &str, fade: bool) -> Result<Montage> {
    if parts.len() < 2 {
        bail!("pick at least two clips");
    }
    if parts.len() > MAX_PARTS {
        bail!("a montage can have at most {MAX_PARTS} clips");
    }
    let mut inputs = Vec::new();
    for p in parts {
        if !crate::storage::is_game_dir(&p.id) || p.file.contains(['/', '\\']) || p.file.contains("..") {
            bail!("invalid clip");
        }
        let path = root.join(&p.id).join(CLIPS_DIR).join(&p.file);
        if !path.is_file() {
            bail!("clip {} is not on this PC", p.file);
        }
        let seconds = ffmpeg.duration(&path).with_context(|| format!("cannot read {}", p.file))?;
        let has_audio = ffmpeg.audio_stream_count(&path).unwrap_or(0) > 0;
        inputs.push(MontagePart { path, seconds, has_audio });
    }
    let title = clean_title(title);
    let file = format!("{} {title}.mp4", Local::now().format("%Y-%m-%d_%H-%M-%S"));
    std::fs::create_dir_all(dir(root))?;
    let out = dir(root).join(&file);
    let partial = out.with_extension("part.mp4");
    // Even dimensions for yuv420p, and a sane frame-rate cap for sharing.
    let (w, h) = (video.width & !1, video.height & !1);
    let fps = video.fps.min(60);
    if let Err(e) = ffmpeg.montage(&inputs, w, h, fps, fade, &partial) {
        let _ = std::fs::remove_file(&partial);
        return Err(e);
    }
    std::fs::rename(&partial, &out)?;
    log::info!("montage {file} made from {} clips", parts.len());
    list(root).into_iter().find(|m| m.file == file).context("montage file vanished")
}

pub fn delete(root: &Path, file: &str) -> Result<()> {
    let path = file_path(root, file)?;
    if path.exists() {
        std::fs::remove_file(path)?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn titles_and_names() {
        assert_eq!(clean_title("  Best: plays / week 1?  "), "Best plays week 1");
        assert_eq!(clean_title("..."), "Montage");
        assert_eq!(title_of("2026-12-05_21-30-00 Best plays.mp4"), "Best plays");
        assert_eq!(title_of("other.mp4"), "other");
        assert!(file_path(Path::new("C:/r"), "../x.mp4").is_err());
        assert!(file_path(Path::new("C:/r"), "a.mp4").is_ok());
    }

    /// Needs an ffmpeg: `HAZUKI_FFMPEG=<ffmpeg.exe> cargo test joins_clips -- --ignored`
    #[test]
    #[ignore]
    fn joins_clips() {
        let exe = PathBuf::from(std::env::var("HAZUKI_FFMPEG").unwrap());
        let ffmpeg = Ffmpeg::at(exe.clone());
        let root = std::env::temp_dir().join(format!("hazuki-montage-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        let id = "2026-12-01_10-00-00";
        std::fs::create_dir_all(root.join(id).join(CLIPS_DIR)).unwrap();
        // One clip with sound at 1280x720, one silent at another size.
        let make = |file: &str, extra: &[&str]| {
            let ok = std::process::Command::new(&exe)
                .args(["-loglevel", "error", "-y", "-f", "lavfi", "-i", "testsrc=size=1280x720:rate=30:duration=2"])
                .args(extra)
                .args(["-pix_fmt", "yuv420p", "-shortest"])
                .arg(root.join(id).join(CLIPS_DIR).join(file))
                .status()
                .unwrap()
                .success();
            assert!(ok);
        };
        make("a.mp4", &["-f", "lavfi", "-i", "sine=frequency=440:duration=2"]);
        make("b.mp4", &["-vf", "scale=800:600"]);
        let video = VideoSettings { width: 640, height: 360, fps: 30, ..VideoSettings::default() };
        let parts = [Part { id: id.into(), file: "a.mp4".into() }, Part { id: id.into(), file: "b.mp4".into() }];
        let m = create(&ffmpeg, &root, &video, &parts, "Test reel", true).unwrap();
        assert_eq!(m.title, "Test reel");
        let len = ffmpeg.duration(Path::new(&m.path)).unwrap();
        assert!((len - 4.0).abs() < 0.3, "length {len}");
        assert_eq!(ffmpeg.audio_stream_count(Path::new(&m.path)).unwrap(), 1);
        assert_eq!(list(&root).len(), 1);
        delete(&root, &m.file).unwrap();
        assert!(list(&root).is_empty());
        std::fs::remove_dir_all(&root).unwrap();
    }
}
