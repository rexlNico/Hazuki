//! Fills in the patch each game was played on. The in-game data doesn't say,
//! but the League client's match history does, so while the client is open
//! games without a version are looked up there a few at a time.

use std::collections::HashSet;
use std::path::Path;
use std::sync::Arc;
use std::time::Duration;

use tauri::{AppHandle, Emitter};

use crate::lcu::LcuClient;
use crate::session::{GameRecord, RECORD_FILE};
use crate::settings::SettingsStore;

const FIRST_PASS: Duration = Duration::from_secs(90);
const PASS_EVERY: Duration = Duration::from_secs(10 * 60);
/// Lookups per pass, so a long history is filled in gently.
const PER_PASS: usize = 40;

pub fn spawn(app: AppHandle, settings: Arc<SettingsStore>) {
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(FIRST_PASS).await;
        // Games the client has no history for (too old, other account): don't ask again.
        let mut unknown: HashSet<u64> = HashSet::new();
        loop {
            if !crate::finalize::game_running(&app)
                && let Some(lcu) = crate::lcu::discover().and_then(|c| LcuClient::new(c).ok())
            {
                pass(&app, &settings, &lcu, &mut unknown).await;
            }
            tokio::time::sleep(PASS_EVERY).await;
        }
    });
}

/// Games with a game id but no version yet, newest first.
fn missing(root: &Path) -> Vec<(String, u64)> {
    let Ok(dirs) = std::fs::read_dir(root) else { return Vec::new() };
    let mut out: Vec<(String, u64)> = dirs
        .flatten()
        .filter(|d| crate::storage::is_game_dir(&d.file_name().to_string_lossy()))
        .filter_map(|d| serde_json::from_slice::<GameRecord>(&std::fs::read(d.path().join(RECORD_FILE)).ok()?).ok())
        .filter(|r| r.game_version.is_none())
        .filter_map(|r| Some((r.id, r.game_id.filter(|id| *id > 0)?)))
        .collect();
    out.sort_by(|a, b| b.0.cmp(&a.0));
    out
}

async fn pass(app: &AppHandle, settings: &SettingsStore, lcu: &LcuClient, unknown: &mut HashSet<u64>) {
    let root = settings.get().recordings_dir;
    let todo: Vec<(String, u64)> = missing(&root).into_iter().filter(|(_, g)| !unknown.contains(g)).take(PER_PASS).collect();
    let mut filled = 0;
    for (id, game_id) in todo {
        if crate::finalize::game_running(app) {
            break;
        }
        let version = match lcu.get::<serde_json::Value>(&format!("/lol-match-history/v1/games/{game_id}")).await {
            Ok(game) => version_of(&game),
            Err(e) => {
                log::debug!("no match history for {game_id}: {e:#}");
                None
            }
        };
        let Some(version) = version else {
            unknown.insert(game_id);
            continue;
        };
        let saved = crate::clips::update_record(&root, &id, |r| {
            r.game_version = Some(version);
            Ok(())
        });
        if saved.is_ok() {
            filled += 1;
        }
        tokio::time::sleep(Duration::from_millis(300)).await;
    }
    if filled > 0 {
        log::info!("patch filled in for {filled} game(s)");
        let _ = app.emit(crate::watcher::EVT_GAME_SAVED, "");
    }
}

fn version_of(game: &serde_json::Value) -> Option<String> {
    game["gameVersion"].as_str().filter(|v| !v.is_empty()).map(str::to_owned)
}

/// `16.23.841.8428` → `16.23`.
pub fn patch_of(version: &str) -> Option<String> {
    let mut parts = version.split('.');
    let (major, minor) = (parts.next()?, parts.next()?);
    (major.chars().all(|c| c.is_ascii_digit()) && minor.chars().all(|c| c.is_ascii_digit()) && !major.is_empty() && !minor.is_empty())
        .then(|| format!("{major}.{minor}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_the_patch() {
        assert_eq!(patch_of("16.23.841.8428").as_deref(), Some("16.23"));
        assert_eq!(patch_of("16.1.1"), Some("16.1".into()));
        assert_eq!(patch_of("garbage"), None);
        assert_eq!(version_of(&serde_json::json!({"gameVersion": "16.23.841.8428"})).as_deref(), Some("16.23.841.8428"));
        assert_eq!(version_of(&serde_json::json!({})), None);
    }

    #[test]
    fn lists_games_without_a_version() {
        let root = std::env::temp_dir().join(format!("hazuki-patch-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        for (id, game_id, version) in [
            ("2026-12-01_10-00-00", Some(1u64), None),
            ("2026-12-02_10-00-00", Some(2), Some("16.23.1.1")),
            ("2026-12-03_10-00-00", None, None),
            ("2026-12-04_10-00-00", Some(4), None),
        ] {
            let mut r = GameRecord::new(&serde_json::json!({}));
            r.id = id.into();
            r.game_id = game_id;
            r.game_version = version.map(str::to_owned);
            std::fs::create_dir_all(root.join(id)).unwrap();
            r.save(&root).unwrap();
        }
        let ids: Vec<u64> = missing(&root).into_iter().map(|(_, g)| g).collect();
        assert_eq!(ids, [4, 1]);
        let _ = std::fs::remove_dir_all(&root);
    }
}
