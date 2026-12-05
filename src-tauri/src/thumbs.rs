//! Preview images for clips, grabbed once with ffmpeg and kept in
//! `<game>/thumbs/`.

use std::path::{Path, PathBuf};
use std::sync::Mutex;

use anyhow::Result;

use crate::clips::CLIPS_DIR;
use crate::ffmpeg::Ffmpeg;
use crate::session::GameRecord;

pub const THUMB_DIR: &str = "thumbs";
const WIDTH: u32 = 384;
/// One ffmpeg at a time: a long list asks for many at once.
static GRAB: Mutex<()> = Mutex::new(());

fn thumb_path(root: &Path, id: &str, clip: &str) -> PathBuf {
    let name = format!("clip-{}.jpg", clip.strip_suffix(".mp4").unwrap_or(clip));
    root.join(id).join(THUMB_DIR).join(name)
}

fn modified(path: &Path) -> Option<std::time::SystemTime> {
    std::fs::metadata(path).and_then(|m| m.modified()).ok()
}

/// The preview image of one of a game's clips. Made on first use and again
/// when the clip file changes. `None` when there is nothing to grab from
/// (clip only in the cloud and no preview made before).
pub fn thumbnail(ffmpeg: &Ffmpeg, root: &Path, record: &GameRecord, clip: &str) -> Result<Option<PathBuf>> {
    let out = thumb_path(root, &record.id, clip);
    let len = record.clips.iter().find(|c| c.file == clip).map_or(10.0, |c| c.end - c.start);
    let (source, at) = (record.dir(root).join(CLIPS_DIR).join(clip), len * 0.6);
    let fresh = match (modified(&out), modified(&source)) {
        (Some(t), Some(s)) => t >= s,
        (Some(_), None) => true,
        _ => false,
    };
    if fresh {
        return Ok(Some(out));
    }
    if !source.is_file() {
        return Ok(None);
    }
    let _guard = GRAB.lock().unwrap();
    std::fs::create_dir_all(out.parent().unwrap())?;
    let partial = out.with_extension("part.jpg");
    let grabbed = ffmpeg.thumbnail(&source, at, WIDTH, &partial).and_then(|_| {
        // Past the end (clip shorter than recorded): fall back to the first frame.
        if std::fs::metadata(&partial).map_or(true, |m| m.len() == 0) {
            ffmpeg.thumbnail(&source, 0.0, WIDTH, &partial)
        } else {
            Ok(())
        }
    });
    if let Err(e) = grabbed {
        let _ = std::fs::remove_file(&partial);
        return Err(e);
    }
    std::fs::rename(&partial, &out)?;
    Ok(Some(out))
}

/// Forget a clip's preview (the clip was deleted).
pub fn remove_clip_thumb(root: &Path, id: &str, file: &str) {
    let _ = std::fs::remove_file(thumb_path(root, id, file));
}

/// Needs an ffmpeg: `HAZUKI_FFMPEG=<ffmpeg.exe> cargo test grabs_thumbnails -- --ignored`
#[cfg(test)]
#[test]
#[ignore]
fn grabs_thumbnails() {
    use crate::clips::{Clip, ClipKind};
    let exe = PathBuf::from(std::env::var("HAZUKI_FFMPEG").unwrap());
    let ffmpeg = Ffmpeg::at(exe.clone());
    let root = std::env::temp_dir().join(format!("hazuki-thumbs-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&root);
    let mut r = GameRecord::new(&serde_json::json!({}));
    r.id = "2026-12-01_10-00-00".into();
    // The record says 20 s but the file is 2 s: falls back to the first frame.
    for (file, end) in [("01-kill.mp4", 3.0), ("02-long.mp4", 21.0)] {
        r.clips.push(Clip { file: file.into(), label: "Kill".into(), kind: ClipKind::Auto, start: 1.0, end, created_at: chrono::Utc::now() });
    }
    r.save(&root).unwrap();
    std::fs::create_dir_all(r.dir(&root).join(CLIPS_DIR)).unwrap();
    for file in ["01-kill.mp4", "02-long.mp4"] {
        let ok = std::process::Command::new(&exe)
            .args(["-loglevel", "error", "-y", "-f", "lavfi", "-i", "testsrc=size=640x360:rate=30:duration=2"])
            .args(["-pix_fmt", "yuv420p"])
            .arg(r.dir(&root).join(CLIPS_DIR).join(file))
            .status()
            .unwrap()
            .success();
        assert!(ok);
    }
    let clip = thumbnail(&ffmpeg, &root, &r, "01-kill.mp4").unwrap().unwrap();
    let long = thumbnail(&ffmpeg, &root, &r, "02-long.mp4").unwrap().unwrap();
    assert!(std::fs::metadata(&clip).unwrap().len() > 1000);
    assert!(std::fs::metadata(&long).unwrap().len() > 1000);
    // Cached: same file, not regenerated.
    let before = modified(&clip);
    assert_eq!(thumbnail(&ffmpeg, &root, &r, "01-kill.mp4").unwrap().unwrap(), clip);
    assert_eq!(modified(&clip), before);
    // Clip file gone (only in the cloud): the preview stays.
    std::fs::remove_file(r.dir(&root).join(CLIPS_DIR).join("01-kill.mp4")).unwrap();
    assert_eq!(thumbnail(&ffmpeg, &root, &r, "01-kill.mp4").unwrap(), Some(clip));
    remove_clip_thumb(&root, &r.id, "01-kill.mp4");
    assert_eq!(thumbnail(&ffmpeg, &root, &r, "01-kill.mp4").unwrap(), None);
    std::fs::remove_dir_all(&root).unwrap();
}
