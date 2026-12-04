mod lcu;
mod live;
mod obs_recorder;
mod recorder;
mod session;
mod watcher;

use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde::Serialize;
use tauri::{Manager, State};

use recorder::{Recorder, SharedRecorder};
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

/// Record 5 seconds into `<recordings>/_test` to verify capture and encoding work.
/// Returns the video path.
#[tauri::command]
async fn test_recording(
    recorder: State<'_, SharedRecorder>,
    root: State<'_, RecordingsRoot>,
) -> Result<String, String> {
    let recorder = recorder.inner().clone();
    let dir = root.0.join("_test");
    tauri::async_runtime::spawn_blocking(move || {
        let mut rec = recorder.lock().unwrap();
        if rec.is_recording() {
            return Err("a game is being recorded right now".to_string());
        }
        std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
        let path = rec.start(&dir).map_err(|e| format!("{e:#}"))?;
        std::thread::sleep(Duration::from_secs(5));
        rec.stop().map_err(|e| format!("{e:#}"))?;
        Ok(path.display().to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Headless check used by `hazuki.exe --test-recording [dir]`: records 5 seconds
/// with the real OBS pipeline, prints the file path and exits.
pub fn self_test(dir: Option<PathBuf>) -> anyhow::Result<PathBuf> {
    let dir = dir.unwrap_or_else(|| session::default_recordings_root().join("_test"));
    std::fs::create_dir_all(&dir)?;
    let mut rec = obs_recorder::ObsRecorder::new(obs_recorder::RecorderConfig::default())?;
    let path = rec.start(&dir)?;
    std::thread::sleep(Duration::from_secs(5));
    rec.stop()?;
    Ok(path)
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

            let recorder: Box<dyn Recorder> =
                match obs_recorder::ObsRecorder::new(obs_recorder::RecorderConfig::default()) {
                    Ok(r) => Box::new(r),
                    Err(e) => {
                        log::error!("OBS unavailable, games will be tracked without video: {e:#}");
                        Box::new(recorder::NoopRecorder::default())
                    }
                };
            let recorder: SharedRecorder = Arc::new(Mutex::new(recorder));
            app.manage(recorder.clone());
            let watcher = Watcher::new(app.handle().clone(), recorder, root)?;
            tauri::async_runtime::spawn(watcher.run());
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            get_status,
            recordings_root,
            list_games,
            test_recording
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
