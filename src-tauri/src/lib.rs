mod lcu;
mod live;
mod recorder;
mod session;
mod watcher;

use std::path::PathBuf;

use serde::Serialize;
use tauri::{Manager, State};

use session::{GameRecord, RECORD_FILE};
use watcher::{SharedStatus, Status, Watcher};

struct RecordingsRoot(PathBuf);

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct GameSummary {
    id: String,
    started_at: chrono::DateTime<chrono::Utc>,
    ended_at: Option<chrono::DateTime<chrono::Utc>>,
    queue_id: Option<i64>,
    game_mode: Option<String>,
    champion: Option<String>,
    result: Option<String>,
    event_count: usize,
}

#[tauri::command]
fn get_status(status: State<'_, SharedStatus>) -> Status {
    status.0.lock().unwrap().clone()
}

#[tauri::command]
fn recordings_root(root: State<'_, RecordingsRoot>) -> String {
    root.0.display().to_string()
}

/// All saved games, newest first.
#[tauri::command]
fn list_games(root: State<'_, RecordingsRoot>) -> Vec<GameSummary> {
    let Ok(entries) = std::fs::read_dir(&root.0) else {
        return Vec::new();
    };
    let mut games: Vec<GameSummary> = entries
        .flatten()
        .filter_map(|entry| {
            let bytes = std::fs::read(entry.path().join(RECORD_FILE)).ok()?;
            let r: GameRecord = serde_json::from_slice(&bytes)
                .inspect_err(|e| log::warn!("skipping {}: {e}", entry.path().display()))
                .ok()?;
            Some(GameSummary {
                event_count: r.events.len(),
                id: r.id,
                started_at: r.started_at,
                ended_at: r.ended_at,
                queue_id: r.queue_id,
                game_mode: r.game_mode,
                champion: r.champion,
                result: r.result,
            })
        })
        .collect();
    games.sort_by(|a, b| b.started_at.cmp(&a.started_at));
    games
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(
            tauri_plugin_log::Builder::new()
                .level(log::LevelFilter::Info)
                .build(),
        )
        .plugin(tauri_plugin_opener::init())
        .manage(SharedStatus::default())
        .setup(|app| {
            let root = session::default_recordings_root();
            std::fs::create_dir_all(&root)?;
            app.manage(RecordingsRoot(root.clone()));

            let watcher = Watcher::new(
                app.handle().clone(),
                Box::new(recorder::NoopRecorder::default()),
                root,
            )?;
            tauri::async_runtime::spawn(watcher.run());
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![get_status, recordings_root, list_games])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
