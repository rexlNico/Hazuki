//! Disk usage and cleanup of full recordings.
//!
//! Only `video.mp4` files count toward the cap and are ever deleted
//! automatically. Game data (`game.json`), clips and favourited games are kept.

use std::path::Path;

use anyhow::{Result, bail};
use serde::Serialize;

use crate::clips;
use crate::session::{GameRecord, RECORD_FILE};
use crate::settings::{CleanupRules, StorageSettings};

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StorageUsage {
    pub recordings_bytes: u64,
    pub clips_bytes: u64,
    pub recording_count: usize,
    pub game_count: usize,
    pub cap_bytes: Option<u64>,
    /// Free space on the drive holding the recordings folder.
    pub free_bytes: Option<u64>,
}

struct Entry {
    record: GameRecord,
    video_bytes: u64,
}

/// A recording downloaded back from the cloud is kept this long, even if it is
/// the oldest one when the storage limit is reached.
pub const KEEP_DOWNLOADED_DAYS: i64 = 7;

pub fn is_game_dir(name: &str) -> bool {
    !name.is_empty() && name.chars().all(|c| c.is_ascii_digit() || c == '-' || c == '_')
}

fn load_entries(root: &Path) -> Vec<Entry> {
    let Ok(dirs) = std::fs::read_dir(root) else {
        return Vec::new();
    };
    dirs.flatten()
        .filter(|d| is_game_dir(&d.file_name().to_string_lossy()))
        .filter_map(|d| {
            let record: GameRecord =
                serde_json::from_slice(&std::fs::read(d.path().join(RECORD_FILE)).ok()?).ok()?;
            let video_bytes = record
                .video_file
                .as_ref()
                .and_then(|f| std::fs::metadata(d.path().join(f)).ok())
                .map_or(0, |m| m.len());
            Some(Entry { record, video_bytes })
        })
        .collect()
}

fn dir_size(path: &Path) -> u64 {
    std::fs::read_dir(path)
        .into_iter()
        .flatten()
        .flatten()
        .filter_map(|e| e.metadata().ok())
        .filter(|m| m.is_file())
        .map(|m| m.len())
        .sum()
}

pub fn free_space(path: &Path) -> Option<u64> {
    let disks = sysinfo::Disks::new_with_refreshed_list();
    let path = std::fs::canonicalize(path).ok()?;
    // Longest mount point that contains the path (e.g. `D:\`).
    disks
        .list()
        .iter()
        .filter(|d| path.starts_with(d.mount_point()) || path_on_mount(&path, d.mount_point()))
        .max_by_key(|d| d.mount_point().as_os_str().len())
        .map(|d| d.available_space())
}

/// `canonicalize` yields `\\?\D:\...` on Windows; compare against `D:\` too.
fn path_on_mount(path: &Path, mount: &Path) -> bool {
    let p = path.to_string_lossy();
    let p = p.strip_prefix(r"\\?\").unwrap_or(&p);
    p.to_ascii_lowercase()
        .starts_with(&mount.to_string_lossy().to_ascii_lowercase())
}

pub fn usage(root: &Path, cap_bytes: Option<u64>) -> StorageUsage {
    let entries = load_entries(root);
    StorageUsage {
        recordings_bytes: entries.iter().map(|e| e.video_bytes).sum(),
        clips_bytes: entries
            .iter()
            .map(|e| dir_size(&clips::clips_dir(root, &e.record.id)))
            .sum(),
        recording_count: entries.iter().filter(|e| e.video_bytes > 0).count(),
        game_count: entries.len(),
        cap_bytes,
        free_bytes: free_space(root),
    }
}

/// Which games' recordings to delete (oldest first) to get under `cap`.
/// Favourites are never chosen.
fn plan_cleanup(mut entries: Vec<(String, chrono::DateTime<chrono::Utc>, u64, bool)>, cap: u64) -> Vec<String> {
    let mut total: u64 = entries.iter().map(|e| e.2).sum();
    entries.sort_by_key(|e| e.1);
    let mut doomed = Vec::new();
    for (id, _, bytes, favorite) in entries {
        if total <= cap {
            break;
        }
        if favorite || bytes == 0 {
            continue;
        }
        total -= bytes;
        doomed.push(id);
    }
    doomed
}

/// Delete the oldest non-favourite recordings until under the cap.
/// Games for which `keep` returns true (e.g. uploads in progress) are skipped.
/// Returns the ids whose recordings were removed.
pub fn enforce_cap(root: &Path, cap_bytes: Option<u64>, keep: &dyn Fn(&str) -> bool) -> Result<Vec<String>> {
    let Some(cap) = cap_bytes else {
        return Ok(Vec::new());
    };
    let entries = load_entries(root)
        .into_iter()
        .map(|e| {
            let protected = e.record.favorite || e.record.recently_downloaded() || keep(&e.record.id);
            (e.record.id, e.record.started_at, e.video_bytes, protected)
        })
        .collect();
    let doomed = plan_cleanup(entries, cap);
    for id in &doomed {
        if let Err(e) = delete_recording(root, id) {
            log::warn!("cleanup of {id} failed: {e:#}");
        }
    }
    if !doomed.is_empty() {
        log::info!("storage cleanup removed {} recording(s)", doomed.len());
    }
    Ok(doomed)
}

/// The game's recording is past the age its kind of game is kept for.
fn expired(r: &GameRecord, rules: &CleanupRules, now: chrono::DateTime<chrono::Utc>) -> bool {
    let mode = crate::settings::mode_of(r.queue_id, r.game_mode.as_deref());
    let Some(days) = rules.days_for(mode) else { return false };
    let marked = !r.clips.is_empty() || !r.markers.is_empty() || !r.notes.trim().is_empty() || !r.bookmarks.is_empty();
    !(rules.keep_marked && marked) && now - r.started_at >= chrono::Duration::days(days.into())
}

/// Delete recordings that are older than the cleanup rules allow.
pub fn apply_rules(root: &Path, rules: &CleanupRules, keep: &dyn Fn(&str) -> bool) -> Vec<String> {
    if !rules.any() {
        return Vec::new();
    }
    let now = chrono::Utc::now();
    let doomed: Vec<String> = load_entries(root)
        .into_iter()
        .filter(|e| e.video_bytes > 0 && !e.record.favorite && !e.record.recently_downloaded())
        .filter(|e| expired(&e.record, rules, now) && !keep(&e.record.id))
        .map(|e| e.record.id)
        .collect();
    let mut removed = Vec::new();
    for id in doomed {
        match delete_recording(root, &id) {
            Ok(()) => removed.push(id),
            Err(e) => log::warn!("cleanup of {id} failed: {e:#}"),
        }
    }
    if !removed.is_empty() {
        log::info!("cleanup rules removed {} recording(s)", removed.len());
    }
    removed
}

/// Cleanup rules, then the storage limit. Returns every game whose recording
/// was removed.
pub fn enforce(root: &Path, storage: &StorageSettings, keep: &dyn Fn(&str) -> bool) -> Result<Vec<String>> {
    let mut removed = apply_rules(root, &storage.cleanup, keep);
    removed.extend(enforce_cap(root, storage.cap_bytes(), keep)?);
    Ok(removed)
}

/// Remove a game's full recording but keep its data and clips.
/// Per-game folder with audio-only copies of the recording's tracks.
pub const AUDIO_CACHE_DIR: &str = "audio";

pub fn delete_recording(root: &Path, id: &str) -> Result<()> {
    clips::update_record(root, id, |r| {
        if let Some(file) = r.video_file.as_deref() {
            let path = r.dir(root).join(file);
            if path.exists() {
                std::fs::remove_file(path)?;
            }
        }
        // Audio copies made for the player's track switch.
        let _ = std::fs::remove_dir_all(r.dir(root).join(AUDIO_CACHE_DIR));
        r.video_removed = true;
        Ok(())
    })
}

/// Remove a game completely: recording, clips and data.
pub fn delete_game(root: &Path, id: &str) -> Result<()> {
    if !is_game_dir(id) {
        bail!("invalid game id");
    }
    let dir = root.join(id);
    if !dir.join(RECORD_FILE).is_file() {
        bail!("not a Hazuki game folder");
    }
    std::fs::remove_dir_all(dir)?;
    Ok(())
}

pub fn set_favorite(root: &Path, id: &str, favorite: bool) -> Result<()> {
    clips::update_record(root, id, |r| {
        r.favorite = favorite;
        Ok(())
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::{TimeZone, Utc};

    fn at(day: u32) -> chrono::DateTime<Utc> {
        Utc.with_ymd_and_hms(2026, 12, day, 12, 0, 0).unwrap()
    }

    #[test]
    fn deletes_oldest_first_skipping_favourites() {
        let entries = vec![
            ("c".into(), at(3), 10, false),
            ("a".into(), at(1), 10, true), // oldest but favourite
            ("b".into(), at(2), 10, false),
            ("d".into(), at(4), 10, false),
        ];
        // 40 total, cap 20 → remove 20 bytes: b then c.
        assert_eq!(plan_cleanup(entries, 20), ["b", "c"]);
    }

    #[test]
    fn rules_delete_by_mode_and_age() {
        let mut rules = CleanupRules::default();
        rules.days.insert("aram".into(), 3);
        let now = at(10);
        let game = |queue: i64, day: u32| {
            let mut r = GameRecord::new(&serde_json::json!({}));
            r.queue_id = Some(queue);
            r.started_at = at(day);
            r
        };
        assert!(expired(&game(450, 6), &rules, now));
        assert!(!expired(&game(450, 8), &rules, now)); // too recent
        assert!(!expired(&game(420, 1), &rules, now)); // ranked has no rule
        let mut marked = game(450, 1);
        marked.notes = "good fight".into();
        assert!(!expired(&marked, &rules, now));
        rules.keep_marked = false;
        assert!(expired(&marked, &rules, now));
    }

    #[test]
    fn nothing_to_do_under_cap() {
        let entries = vec![("a".into(), at(1), 10, false)];
        assert!(plan_cleanup(entries, 50).is_empty());
    }

    #[test]
    fn real_cleanup_keeps_data_and_clips() {
        let root = std::env::temp_dir().join(format!("hazuki-storage-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        for (id, day) in [("2026-12-01_10-00-00", 1), ("2026-12-02_10-00-00", 2)] {
            let mut r = GameRecord::new(&serde_json::json!({}));
            r.id = id.into();
            r.started_at = at(day);
            r.video_file = Some("video.mp4".into());
            r.save(&root).unwrap();
            std::fs::write(root.join(id).join("video.mp4"), vec![0u8; 1000]).unwrap();
            std::fs::create_dir_all(clips::clips_dir(&root, id)).unwrap();
            std::fs::write(clips::clips_dir(&root, id).join("01-kill.mp4"), b"clip").unwrap();
        }

        let removed = enforce_cap(&root, Some(1500), &|_| false).unwrap();
        assert_eq!(removed, ["2026-12-01_10-00-00"]);
        let old = root.join("2026-12-01_10-00-00");
        assert!(!old.join("video.mp4").exists());
        assert!(old.join(RECORD_FILE).exists());
        assert!(old.join("clips").join("01-kill.mp4").exists());
        assert!(root.join("2026-12-02_10-00-00").join("video.mp4").exists());

        let u = usage(&root, Some(1500));
        assert_eq!((u.recordings_bytes, u.recording_count, u.game_count), (1000, 1, 2));
        std::fs::remove_dir_all(&root).unwrap();
    }
}
