mod highlights;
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
    kills: Option<i64>,
    deaths: Option<i64>,
    assists: Option<i64>,
    highlight_count: usize,
    has_video: bool,
}

impl GameSummary {
    fn new(r: GameRecord, root: &std::path::Path) -> Self {
        let score = |key: &str| r.my_scores().and_then(|s| s[key].as_i64());
        Self {
            kills: score("kills"),
            deaths: score("deaths"),
            assists: score("assists"),
            highlight_count: highlights::highlights(&r).len(),
            has_video: video_path(&r, root).is_some(),
            id: r.id,
            started_at: r.started_at,
            ended_at: r.ended_at,
            queue_id: r.queue_id,
            game_mode: r.game_mode,
            champion: r.champion,
            result: r.result,
        }
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct GameDetail {
    record: GameRecord,
    highlights: Vec<highlights::Highlight>,
    /// Absolute path, for the webview's asset protocol.
    video_path: Option<String>,
}

fn video_path(r: &GameRecord, root: &std::path::Path) -> Option<PathBuf> {
    let path = r.dir(root).join(r.video_file.as_deref()?);
    path.is_file().then_some(path)
}

/// Game ids are folder names we generated; reject anything else (e.g. `..`).
fn valid_id(id: &str) -> bool {
    !id.is_empty() && id.chars().all(|c| c.is_ascii_digit() || c == '-' || c == '_')
}

fn load_record(root: &std::path::Path, id: &str) -> Result<GameRecord, String> {
    if !valid_id(id) {
        return Err(format!("invalid game id '{id}'"));
    }
    let bytes = std::fs::read(root.join(id).join(RECORD_FILE)).map_err(|e| e.to_string())?;
    serde_json::from_slice(&bytes).map_err(|e| e.to_string())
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
            let id = entry.file_name().to_string_lossy().into_owned();
            if !valid_id(&id) {
                return None; // e.g. `_test`
            }
            let r = load_record(&root.0, &id)
                .inspect_err(|e| log::warn!("skipping {id}: {e}"))
                .ok()?;
            Some(GameSummary::new(r, &root.0))
        })
        .collect();
    games.sort_by(|a, b| b.started_at.cmp(&a.started_at));
    games
}

#[tauri::command]
fn get_game(root: State<'_, RecordingsRoot>, id: String) -> Result<GameDetail, String> {
    let record = load_record(&root.0, &id)?;
    Ok(GameDetail {
        highlights: highlights::highlights(&record),
        video_path: video_path(&record, &root.0).map(|p| p.display().to_string()),
        record,
    })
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
            // Let the webview stream recorded videos (asset protocol supports range requests).
            app.asset_protocol_scope().allow_directory(&root, true)?;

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
            get_game,
            test_recording
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
