//! Background upload queue: one upload at a time, retried with backoff,
//! paused while a game is being recorded (if enabled). Finished uploads are
//! recorded in the game's `game.json`; live progress is emitted as events.

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use anyhow::Result;
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager};
use tokio::sync::mpsc::{UnboundedReceiver, UnboundedSender, unbounded_channel};

use crate::clips;
use crate::cloud::{CloudProvider, CloudTarget, futures_gate::GateFuture};
use crate::session::{GameRecord, RECORD_FILE};
use crate::settings::SettingsStore;
use crate::watcher::SharedStatus;

pub const EVT_UPLOAD: &str = "hazuki://upload";
const RETRY_DELAYS: [Duration; 2] = [Duration::from_secs(15), Duration::from_secs(90)];
const PAUSE_POLL: Duration = Duration::from_secs(5);
const PROGRESS_EVERY: Duration = Duration::from_millis(500);

/// A file that has been uploaded, stored in `game.json`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UploadedFile {
    /// Relative to the game folder: `video.mp4`, `game.json`, `clips/<file>`.
    pub path: String,
    pub provider: CloudProvider,
    pub uploaded_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum UploadState {
    Queued,
    Uploading,
    /// Waiting for the current game to end.
    Paused,
    Done,
    Failed,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UploadStatus {
    pub game: String,
    pub path: String,
    pub state: UploadState,
    pub sent: u64,
    pub total: u64,
    pub error: Option<String>,
}

#[derive(Debug, Clone)]
struct Job {
    game: String,
    path: String,
}

pub struct Uploads {
    tx: UnboundedSender<Job>,
    statuses: Mutex<HashMap<(String, String), UploadStatus>>,
}

impl Uploads {
    pub fn start(app: AppHandle, settings: Arc<SettingsStore>) -> Arc<Self> {
        let (tx, rx) = unbounded_channel();
        let uploads = Arc::new(Self { tx, statuses: Mutex::new(HashMap::new()) });
        tauri::async_runtime::spawn(worker(app, settings, uploads.clone(), rx));
        uploads
    }

    fn set(&self, app: &AppHandle, status: UploadStatus) {
        let _ = app.emit(EVT_UPLOAD, &status);
        self.statuses
            .lock()
            .unwrap()
            .insert((status.game.clone(), status.path.clone()), status);
    }

    fn enqueue(&self, app: &AppHandle, game: &str, path: String) {
        let key = (game.to_string(), path.clone());
        let busy = self.statuses.lock().unwrap().get(&key).is_some_and(|s| {
            matches!(s.state, UploadState::Queued | UploadState::Uploading | UploadState::Paused)
        });
        if busy {
            return;
        }
        self.set(app, UploadStatus {
            game: game.into(),
            path: path.clone(),
            state: UploadState::Queued,
            sent: 0,
            total: 0,
            error: None,
        });
        let _ = self.tx.send(Job { game: game.into(), path });
    }

    /// Queue a game's full recording and its data file.
    pub fn enqueue_recording(&self, app: &AppHandle, record: &GameRecord) {
        if let Some(video) = &record.video_file {
            self.enqueue(app, &record.id, video.clone());
        }
        self.enqueue(app, &record.id, RECORD_FILE.into());
    }

    pub fn enqueue_clip(&self, app: &AppHandle, game: &str, file: &str) {
        self.enqueue(app, game, format!("{}/{file}", clips::CLIPS_DIR));
    }

    pub fn statuses(&self) -> Vec<UploadStatus> {
        self.statuses.lock().unwrap().values().cloned().collect()
    }

    /// Does this game have uploads that still need its local files?
    pub fn is_pending(&self, game: &str) -> bool {
        self.statuses.lock().unwrap().values().any(|s| {
            s.game == game && matches!(s.state, UploadState::Queued | UploadState::Uploading | UploadState::Paused)
        })
    }
}

fn recording_now(app: &AppHandle) -> bool {
    app.try_state::<SharedStatus>()
        .is_some_and(|s| s.0.lock().unwrap().recording)
}

async fn worker(app: AppHandle, settings: Arc<SettingsStore>, uploads: Arc<Uploads>, mut rx: UnboundedReceiver<Job>) {
    while let Some(job) = rx.recv().await {
        let mut attempt = 0;
        loop {
            match run_job(&app, &settings, &uploads, &job).await {
                Ok(()) => break,
                Err(e) if attempt < RETRY_DELAYS.len() => {
                    log::warn!("upload {}/{} failed (will retry): {e:#}", job.game, job.path);
                    tokio::time::sleep(RETRY_DELAYS[attempt]).await;
                    attempt += 1;
                }
                Err(e) => {
                    log::warn!("upload {}/{} failed: {e:#}", job.game, job.path);
                    uploads.set(&app, UploadStatus {
                        game: job.game.clone(),
                        path: job.path.clone(),
                        state: UploadState::Failed,
                        sent: 0,
                        total: 0,
                        error: Some(format!("{e:#}")),
                    });
                    break;
                }
            }
        }
    }
}

async fn run_job(app: &AppHandle, settings: &Arc<SettingsStore>, uploads: &Arc<Uploads>, job: &Job) -> Result<()> {
    let config = settings.get();
    let root = config.recordings_dir.clone();
    let local: PathBuf = root.join(&job.game).join(job.path.replace('/', std::path::MAIN_SEPARATOR_STR));
    if !local.is_file() {
        anyhow::bail!("{} no longer exists locally", job.path);
    }
    let target = CloudTarget::from_settings(&config.cloud)?;
    let pause = config.cloud.pause_while_playing;

    let status = |state, sent, total| UploadStatus {
        game: job.game.clone(),
        path: job.path.clone(),
        state,
        sent,
        total,
        error: None,
    };

    // Waits (reporting "paused") while a game is being recorded.
    let gate = {
        let app = app.clone();
        let uploads = uploads.clone();
        let status = status(UploadState::Paused, 0, 0);
        move || -> GateFuture {
            let (app, uploads, status) = (app.clone(), uploads.clone(), status.clone());
            Box::pin(async move {
                let mut announced = false;
                while pause && recording_now(&app) {
                    if !announced {
                        uploads.set(&app, status.clone());
                        announced = true;
                    }
                    tokio::time::sleep(PAUSE_POLL).await;
                }
            })
        }
    };

    let last_emit = Mutex::new(Instant::now() - PROGRESS_EVERY);
    let progress = |sent: u64, total: u64| {
        let mut last = last_emit.lock().unwrap();
        if last.elapsed() >= PROGRESS_EVERY || sent == total {
            *last = Instant::now();
            uploads.set(app, status(UploadState::Uploading, sent, total));
        }
    };

    uploads.set(app, status(UploadState::Uploading, 0, 0));
    let remote = format!("{}/{}", job.game, job.path);
    target.upload(&local, &remote, &progress, &gate).await?;

    let provider = config.cloud.provider;
    let path = job.path.clone();
    let game = job.game.clone();
    tauri::async_runtime::spawn_blocking(move || {
        clips::update_record(&root, &game, |r| {
            r.uploaded.retain(|u| u.path != path);
            r.uploaded.push(UploadedFile { path, provider, uploaded_at: Utc::now() });
            Ok(())
        })
    })
    .await??;

    let size = std::fs::metadata(&local).map(|m| m.len()).unwrap_or(0);
    uploads.set(app, status(UploadState::Done, size, size));
    log::info!("uploaded {remote}");
    Ok(())
}
