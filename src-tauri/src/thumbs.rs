//! Preview images for games and clips, grabbed once with ffmpeg and kept in
//! `<game>/thumbs/` (they survive the recording being deleted).

use std::path::{Path, PathBuf};
use std::sync::Mutex;

use anyhow::Result;

use crate::clips::CLIPS_DIR;
use crate::ffmpeg::Ffmpeg;
use crate::highlights;
use crate::session::GameRecord;

pub const THUMB_DIR: &str = "thumbs";
const WIDTH: u32 = 384;
/// One ffmpeg at a time: a long list asks for many at once.
static GRAB: Mutex<()> = Mutex::new(());

fn thumb_path(root: &Path, id: &str, clip: Option<&str>) -> PathBuf {
    let name = match clip {
        Some(file) => format!("clip-{}.jpg", file.strip_suffix(".mp4").unwrap_or(file)),
        None => "game.jpg".into(),
    };
    root.join(id).join(THUMB_DIR).join(name)
}

fn modified(path: &Path) -> Option<std::time::SystemTime> {
    std::fs::metadata(path).and_then(|m| m.modified()).ok()
}

/// The preview image of a game (`clip` = None) or one of its clips. Made on
/// first use and again when the source file changes. `None` when there is
/// nothing to grab from (recording deleted before a preview was made).
pub fn thumbnail(ffmpeg: &Ffmpeg, root: &Path, record: &GameRecord, clip: Option<&str>) -> Result<Option<PathBuf>> {
    let out = thumb_path(root, &record.id, clip);
    let (source, at) = match clip {
        Some(file) => {
            let c = record.clips.iter().find(|c| c.file == file);
            let len = c.map_or(10.0, |c| c.end - c.start);
            (record.dir(root).join(CLIPS_DIR).join(file), len * 0.6)
        }
        None => {
            let Some(video) = record.video_file.as_deref() else {
                return Ok(out.is_file().then_some(out));
            };
            // The middle of the best moment, else a few minutes in.
            let best = highlights::highlights(record)
                .into_iter()
                .max_by_key(|h| h.score)
                .map(|h| (h.start + h.end) / 2.0);
            (record.dir(root).join(video), best.unwrap_or(240.0))
        }
    };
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
        // Past the end (short recording): fall back to the first frame.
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
    let _ = std::fs::remove_file(thumb_path(root, id, Some(file)));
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
    r.video_file = Some("video.mp4".into());
    r.clips.push(Clip {
        file: "01-kill.mp4".into(),
        label: "Kill".into(),
        kind: ClipKind::Auto,
        start: 1.0,
        end: 3.0,
        created_at: chrono::Utc::now(),
    });
    r.save(&root).unwrap();
    std::fs::create_dir_all(r.dir(&root).join(CLIPS_DIR)).unwrap();
    for (file, secs) in [("video.mp4", 6), ("clips/01-kill.mp4", 2)] {
        let ok = std::process::Command::new(&exe)
            .args(["-loglevel", "error", "-y", "-f", "lavfi", "-i", &format!("testsrc=size=640x360:rate=30:duration={secs}")])
            .args(["-pix_fmt", "yuv420p"])
            .arg(r.dir(&root).join(file))
            .status()
            .unwrap()
            .success();
        assert!(ok);
    }
    // No highlights: 240 s is past the end, so it falls back to the first frame.
    let game = thumbnail(&ffmpeg, &root, &r, None).unwrap().unwrap();
    let clip = thumbnail(&ffmpeg, &root, &r, Some("01-kill.mp4")).unwrap().unwrap();
    assert!(std::fs::metadata(&game).unwrap().len() > 1000);
    assert!(std::fs::metadata(&clip).unwrap().len() > 1000);
    // Cached: same file, not regenerated.
    let before = modified(&game);
    assert_eq!(thumbnail(&ffmpeg, &root, &r, None).unwrap().unwrap(), game);
    assert_eq!(modified(&game), before);
    // Recording deleted: the preview stays.
    std::fs::remove_file(r.dir(&root).join("video.mp4")).unwrap();
    assert_eq!(thumbnail(&ffmpeg, &root, &r, None).unwrap(), Some(game));
    std::fs::remove_dir_all(&root).unwrap();
}
