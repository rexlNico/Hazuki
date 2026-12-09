//! Background transfer queues: one for uploads to the cloud and one for
//! downloads back to this PC.
//!
//! Each queue runs one transfer at a time, in queue order. The queue can be paused and
//! resumed (the running upload holds in place), single items stopped or
//! retried, and a speed limit applied live. Pending items are saved to disk
//! and resumed on the next start. Finished uploads are recorded in the game's
//! `game.json`; changes are broadcast as events.

use std::collections::VecDeque;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use anyhow::Result;
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager};
use tokio::sync::Notify;

use crate::clips;
use crate::cloud::control::{self, Bandwidth, Hold, UploadControl};
use crate::cloud::{CloudProvider, CloudTarget};
use crate::session::{GameRecord, RECORD_FILE};
use crate::settings::SettingsStore;
use crate::watcher::SharedStatus;

pub const EVT_UPLOAD: &str = "hazuki://upload";
pub const EVT_DOWNLOAD: &str = "hazuki://download";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Direction {
    Upload,
    Download,
}

impl Direction {
    fn noun(self) -> &'static str {
        match self {
            Self::Upload => "upload",
            Self::Download => "download",
        }
    }
}

/// The download queue (managed apart from the upload queue's `Arc<Uploads>`).
pub struct Downloads(pub Arc<Uploads>);
const RETRY_DELAYS: [Duration; 2] = [Duration::from_secs(15), Duration::from_secs(90)];
/// After the quick retries, a failed transfer goes to the back of the queue
/// again after these waits (connection down, cloud offline for a while).
const LATER_DELAYS: [Duration; 3] = [Duration::from_secs(5 * 60), Duration::from_secs(20 * 60), Duration::from_secs(60 * 60)];

/// An error retrying can't fix (file missing, not in the cloud, cloud not set up).
#[derive(Debug)]
struct Permanent(String);

impl std::fmt::Display for Permanent {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}

impl std::error::Error for Permanent {}

fn permanent(msg: impl Into<String>) -> anyhow::Error {
    Permanent(msg.into()).into()
}

fn is_permanent(e: &anyhow::Error) -> bool {
    e.downcast_ref::<Permanent>().is_some()
}
const PROGRESS_EVERY: Duration = Duration::from_millis(500);
/// Finished/failed/stopped items kept in the list.
const HISTORY: usize = 50;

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
    /// Held by the user (queue paused) or while a game is recorded.
    Paused,
    Done,
    Failed,
    /// Stopped by the user.
    Stopped,
}

impl UploadState {
    fn is_pending(self) -> bool {
        matches!(self, Self::Queued | Self::Uploading | Self::Paused)
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UploadStatus {
    pub direction: Direction,
    pub game: String,
    pub path: String,
    pub state: UploadState,
    pub sent: u64,
    pub total: u64,
    pub error: Option<String>,
    /// Why a paused upload waits: `user` or `game`.
    pub hold: Option<&'static str>,
    /// A failed transfer that is tried again on its own at this time.
    pub retry_at: Option<DateTime<Utc>>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct QueueView {
    pub paused: bool,
    pub limit_mbps: f64,
    /// Running item first, then queued in order, then recent history.
    pub items: Vec<UploadStatus>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
struct Job {
    game: String,
    path: String,
}

/// A failed job waiting for its next automatic try.
struct Delayed {
    job: Job,
    due: Instant,
    /// Automatic rounds used so far.
    rounds: usize,
}

struct Current {
    job: Job,
    cancel: Arc<AtomicBool>,
}

#[derive(Default)]
struct State {
    queue: VecDeque<Job>,
    current: Option<Current>,
    delayed: Vec<Delayed>,
    /// Automatic rounds used by jobs that were moved back into the queue.
    rounds: Vec<(Job, usize)>,
    /// Latest status per (game, path), insertion-ordered history.
    statuses: Vec<UploadStatus>,
}

pub struct Uploads {
    direction: Direction,
    app: AppHandle,
    settings: Arc<SettingsStore>,
    bandwidth: Arc<Bandwidth>,
    state: Mutex<State>,
    wake: Notify,
    queue_file: PathBuf,
}


impl Uploads {
    fn blank(&self, game: &str, path: &str, state: UploadState) -> UploadStatus {
        UploadStatus {
            direction: self.direction,
            game: game.into(),
            path: path.into(),
            state,
            sent: 0,
            total: 0,
            error: None,
            hold: None,
            retry_at: None,
        }
    }

    fn event(&self) -> &'static str {
        match self.direction {
            Direction::Upload => EVT_UPLOAD,
            Direction::Download => EVT_DOWNLOAD,
        }
    }

    pub fn start(app: AppHandle, settings: Arc<SettingsStore>, queue_file: PathBuf, direction: Direction) -> Arc<Self> {
        let gaming = {
            let (app, settings) = (app.clone(), settings.clone());
            move || {
                settings.get().cloud.pause_while_playing
                    && app.try_state::<SharedStatus>().is_some_and(|s| s.0.lock().unwrap().recording)
            }
        };
        let cloud = settings.get().cloud;
        let limit = match direction {
            Direction::Upload => cloud.max_upload_mbps,
            Direction::Download => cloud.max_download_mbps,
        };
        let bandwidth = Bandwidth::new(limit, gaming);
        let uploads = Arc::new(Self {
            direction,
            app,
            settings,
            bandwidth,
            state: Mutex::new(State::default()),
            wake: Notify::new(),
            queue_file,
        });
        uploads.restore();
        tauri::async_runtime::spawn(worker(uploads.clone()));
        uploads
    }

    // ---- persistence ------------------------------------------------------

    fn restore(&self) {
        let Ok(bytes) = std::fs::read(&self.queue_file) else { return };
        let Ok(jobs) = serde_json::from_slice::<Vec<Job>>(&bytes) else { return };
        let mut state = self.state.lock().unwrap();
        for job in jobs {
            state.statuses.push(self.blank(&job.game, &job.path, UploadState::Queued));
            state.queue.push_back(job);
        }
        if !state.queue.is_empty() {
            log::info!("resuming {} pending {}(s)", state.queue.len(), self.direction.noun());
        }
    }

    fn persist(&self, state: &State) {
        let jobs: Vec<&Job> = state
            .current
            .iter()
            .map(|c| &c.job)
            .chain(state.queue.iter())
            .chain(state.delayed.iter().map(|d| &d.job))
            .collect();
        if let Ok(bytes) = serde_json::to_vec(&jobs) {
            let tmp = self.queue_file.with_extension("json.tmp");
            if std::fs::write(&tmp, bytes).is_ok() {
                let _ = std::fs::rename(tmp, &self.queue_file);
            }
        }
    }

    // ---- status updates ---------------------------------------------------

    fn publish(&self, status: UploadStatus) {
        let _ = self.app.emit(self.event(), &status);
        let mut state = self.state.lock().unwrap();
        state.statuses.retain(|s| !(s.game == status.game && s.path == status.path));
        state.statuses.push(status);
        // Keep pending items plus the most recent history.
        let finished = state.statuses.iter().filter(|s| !s.state.is_pending()).count();
        if finished > HISTORY {
            let mut drop = finished - HISTORY;
            state.statuses.retain(|s| {
                if drop > 0 && !s.state.is_pending() {
                    drop -= 1;
                    false
                } else {
                    true
                }
            });
        }
    }

    // ---- public API -------------------------------------------------------

    fn enqueue(&self, game: &str, path: String) {
        {
            let mut state = self.state.lock().unwrap();
            let job = Job { game: game.into(), path: path.clone() };
            // Asked for again by hand: no need to wait for the automatic retry.
            state.delayed.retain(|d| d.job != job);
            state.rounds.retain(|(j, _)| *j != job);
            let busy = state.queue.contains(&job) || state.current.as_ref().is_some_and(|c| c.job == job);
            if busy {
                return;
            }
            state.queue.push_back(job);
            self.persist(&state);
        }
        self.publish(self.blank(game, &path, UploadState::Queued));
        self.wake.notify_one();
    }

    /// Queue a download of a backed-up file (`video.mp4`, `clips/<file>`).
    pub fn enqueue_download(&self, game: &str, path: &str) {
        self.enqueue(game, path.to_string());
    }

    /// Queue a game's full recording and its data file.
    pub fn enqueue_recording(&self, record: &GameRecord) {
        if let Some(video) = &record.video_file {
            self.enqueue(&record.id, video.clone());
        }
        self.enqueue(&record.id, RECORD_FILE.into());
    }

    pub fn enqueue_clip(&self, game: &str, file: &str) {
        self.enqueue(game, format!("{}/{file}", clips::CLIPS_DIR));
    }

    /// Start a stopped/failed upload again (or queue a new one).
    pub fn retry(&self, game: &str, path: &str) {
        self.enqueue(game, path.to_string());
    }

    /// Queue every failed transfer again. Returns how many.
    pub fn retry_failed(&self) -> usize {
        let failed: Vec<(String, String)> = self
            .state
            .lock()
            .unwrap()
            .statuses
            .iter()
            .filter(|s| s.state == UploadState::Failed)
            .map(|s| (s.game.clone(), s.path.clone()))
            .collect();
        for (game, path) in &failed {
            self.enqueue(game, path.clone());
        }
        failed.len()
    }

    /// Move failed jobs whose wait is over back into the queue.
    fn requeue_due(&self) {
        let due: Vec<Delayed> = {
            let mut state = self.state.lock().unwrap();
            let now = Instant::now();
            let (due, waiting): (Vec<Delayed>, Vec<Delayed>) = std::mem::take(&mut state.delayed).into_iter().partition(|d| d.due <= now);
            state.delayed = waiting;
            for d in &due {
                state.queue.push_back(d.job.clone());
                state.rounds.push((d.job.clone(), d.rounds));
            }
            due
        };
        for d in due {
            log::info!("trying {} {}/{} again", self.direction.noun(), d.job.game, d.job.path);
            self.publish(self.blank(&d.job.game, &d.job.path, UploadState::Queued));
        }
    }

    /// After a failure: wait and try again later, unless the rounds are used up.
    /// Returns when it will run again.
    fn retry_later(&self, job: &Job) -> Option<DateTime<Utc>> {
        let mut state = self.state.lock().unwrap();
        let used = state.rounds.iter().position(|(j, _)| j == job).map_or(0, |i| state.rounds.remove(i).1);
        let wait = *LATER_DELAYS.get(used)?;
        state.delayed.push(Delayed { job: job.clone(), due: Instant::now() + wait, rounds: used + 1 });
        self.persist(&state);
        Some(Utc::now() + chrono::Duration::from_std(wait).unwrap_or_default())
    }

    /// Stop one upload: removed from the queue, or aborted if running.
    pub fn stop(&self, game: &str, path: &str) {
        let removed = {
            let mut state = self.state.lock().unwrap();
            let before = state.queue.len() + state.delayed.len();
            state.queue.retain(|j| !(j.game == game && j.path == path));
            state.delayed.retain(|d| !(d.job.game == game && d.job.path == path));
            state.rounds.retain(|(j, _)| !(j.game == game && j.path == path));
            if let Some(current) = &state.current
                && current.job.game == game
                && current.job.path == path
            {
                current.cancel.store(true, Ordering::Relaxed);
            }
            self.persist(&state);
            before != state.queue.len() + state.delayed.len()
        };
        if removed {
            self.publish(self.blank(game, path, UploadState::Stopped));
        }
    }

    pub fn set_paused(&self, paused: bool) {
        self.bandwidth.set_paused(paused);
        if !paused {
            self.wake.notify_one();
        }
        // Re-broadcast queued items so their state ("paused"/"queued") updates.
        let queued: Vec<Job> = self.state.lock().unwrap().queue.iter().cloned().collect();
        for job in queued {
            let mut s = self.blank(&job.game, &job.path, if paused { UploadState::Paused } else { UploadState::Queued });
            s.hold = paused.then_some("user");
            self.publish(s);
        }
    }

    pub fn set_limit_mbps(&self, mbps: f64) {
        self.bandwidth.set_limit_mbps(mbps);
    }

    /// Drop finished statuses for files whose cloud copy was deleted
    /// (empty `paths` = the whole game).
    pub fn forget(&self, game: &str, paths: &[String]) {
        self.state.lock().unwrap().statuses.retain(|s| {
            !(s.game == game && !s.state.is_pending() && (paths.is_empty() || paths.contains(&s.path)))
        });
        let _ = self.app.emit(self.event(), ());
    }

    pub fn clear_finished(&self) {
        self.state.lock().unwrap().statuses.retain(|s| s.state.is_pending());
        let _ = self.app.emit(self.event(), ());
    }

    pub fn view(&self) -> QueueView {
        let state = self.state.lock().unwrap();
        let find = |job: &Job| {
            state
                .statuses
                .iter()
                .find(|s| s.game == job.game && s.path == job.path)
                .cloned()
                .unwrap_or_else(|| self.blank(&job.game, &job.path, UploadState::Queued))
        };
        let mut items: Vec<UploadStatus> = state.current.iter().map(|c| find(&c.job)).collect();
        items.extend(state.queue.iter().map(find));
        items.extend(state.statuses.iter().rev().filter(|s| !s.state.is_pending()).cloned());
        QueueView { paused: self.bandwidth.is_paused(), limit_mbps: self.bandwidth.limit_mbps(), items }
    }

    pub fn statuses(&self) -> Vec<UploadStatus> {
        self.state.lock().unwrap().statuses.clone()
    }

    /// Does this game have uploads that still need its local files?
    pub fn is_pending(&self, game: &str) -> bool {
        let state = self.state.lock().unwrap();
        state.queue.iter().any(|j| j.game == game)
            || state.delayed.iter().any(|d| d.job.game == game)
            || state.current.as_ref().is_some_and(|c| c.job.game == game)
    }

    /// Wait for the next job while the queue isn't paused.
    async fn next_job(&self) -> (Job, Arc<AtomicBool>) {
        loop {
            self.requeue_due();
            if !self.bandwidth.is_paused() {
                let mut state = self.state.lock().unwrap();
                if let Some(job) = state.queue.pop_front() {
                    let cancel = Arc::new(AtomicBool::new(false));
                    state.current = Some(Current { job: job.clone(), cancel: cancel.clone() });
                    return (job, cancel);
                }
            }
            // Re-check periodically too, in case a notification was missed.
            let _ = tokio::time::timeout(Duration::from_secs(5), self.wake.notified()).await;
        }
    }

    fn finish_current(&self) {
        let mut state = self.state.lock().unwrap();
        state.current = None;
        self.persist(&state);
    }
}

async fn worker(uploads: Arc<Uploads>) {
    loop {
        let (job, cancel) = uploads.next_job().await;
        let mut attempt = 0;
        let mut give_up = false;
        let outcome = loop {
            match run_job(&uploads, &job, &cancel).await {
                Ok(()) => break None,
                Err(e) if control::is_cancelled(&e) => break Some((UploadState::Stopped, None)),
                Err(e) if is_permanent(&e) => {
                    give_up = true;
                    log::warn!("{} {}/{} failed: {e:#}", uploads.direction.noun(), job.game, job.path);
                    break Some((UploadState::Failed, Some(format!("{e:#}"))));
                }
                Err(e) if attempt < RETRY_DELAYS.len() => {
                    log::warn!("{} {}/{} failed (will retry): {e:#}", uploads.direction.noun(), job.game, job.path);
                    let mut s = uploads.blank(&job.game, &job.path, UploadState::Queued);
                    s.error = Some(format!("Retrying: {e:#}"));
                    uploads.publish(s);
                    let deadline = Instant::now() + RETRY_DELAYS[attempt];
                    while Instant::now() < deadline && !cancel.load(Ordering::Relaxed) {
                        tokio::time::sleep(Duration::from_millis(500)).await;
                    }
                    if cancel.load(Ordering::Relaxed) {
                        break Some((UploadState::Stopped, None));
                    }
                    attempt += 1;
                }
                Err(e) => {
                    log::warn!("{} {}/{} failed: {e:#}", uploads.direction.noun(), job.game, job.path);
                    break Some((UploadState::Failed, Some(format!("{e:#}"))));
                }
            }
        };
        let retry_at = match &outcome {
            Some((UploadState::Failed, _)) if !give_up => uploads.retry_later(&job),
            _ => {
                uploads.state.lock().unwrap().rounds.retain(|(j, _)| *j != job);
                None
            }
        };
        uploads.finish_current();
        if let Some((state, error)) = outcome {
            let mut s = uploads.blank(&job.game, &job.path, state);
            s.error = error;
            s.retry_at = retry_at;
            uploads.publish(s);
        }
    }
}

async fn run_job(uploads: &Arc<Uploads>, job: &Job, cancel: &Arc<AtomicBool>) -> Result<()> {
    let config = uploads.settings.get();
    let root = config.recordings_dir.clone();
    let local: PathBuf = root.join(&job.game).join(job.path.replace('/', std::path::MAIN_SEPARATOR_STR));
    match uploads.direction {
        Direction::Upload if !local.is_file() => return Err(permanent(format!("{} no longer exists locally", job.path))),
        Direction::Upload => {}
        Direction::Download => {
            let record: GameRecord = std::fs::read(root.join(&job.game).join(RECORD_FILE))
                .ok()
                .and_then(|b| serde_json::from_slice(&b).ok())
                .ok_or_else(|| permanent("the game is no longer on this PC"))?;
            if !record.uploaded.iter().any(|u| u.path == job.path) {
                return Err(permanent("this file is not in the cloud"));
            }
            if local.is_file() {
                return Err(permanent("the file is already on this PC"));
            }
        }
    }
    let target = CloudTarget::from_settings(&config.cloud).map_err(|e| permanent(format!("{e:#}")))?;

    let progress_state = Arc::new(Mutex::new((Instant::now() - PROGRESS_EVERY, 0u64, 0u64, Hold::None)));
    let publish_progress = {
        let (uploads, job, ps) = (uploads.clone(), job.clone(), progress_state.clone());
        move |force: bool| {
            let mut p = ps.lock().unwrap();
            if !force && p.0.elapsed() < PROGRESS_EVERY {
                return;
            }
            p.0 = Instant::now();
            let (state, hold) = match p.3 {
                // "uploading" = transferring, in either direction.
                Hold::None => (UploadState::Uploading, None),
                Hold::User => (UploadState::Paused, Some("user")),
                Hold::Game => (UploadState::Paused, Some("game")),
            };
            let mut s = uploads.blank(&job.game, &job.path, state);
            (s.sent, s.total, s.hold) = (p.1, p.2, hold);
            uploads.publish(s);
        }
    };
    let publish_progress = Arc::new(publish_progress);

    let progress: crate::cloud::Progress = {
        let (ps, publish) = (progress_state.clone(), publish_progress.clone());
        Arc::new(move |sent, total| {
            {
                let mut p = ps.lock().unwrap();
                (p.1, p.2) = (sent, total);
            }
            publish(sent == total);
        })
    };
    let control = UploadControl {
        bandwidth: uploads.bandwidth.clone(),
        cancel: cancel.clone(),
        on_hold: {
            let (ps, publish) = (progress_state.clone(), publish_progress.clone());
            Arc::new(move |hold| {
                ps.lock().unwrap().3 = hold;
                publish(true);
            })
        },
    };

    publish_progress(true);
    let remote = format!("{}/{}", job.game, job.path);
    match uploads.direction {
        Direction::Upload => {
            target.upload(&local, &remote, progress, &control).await?;
            let provider = config.cloud.provider;
            let (path, game) = (job.path.clone(), job.game.clone());
            let record_root = root.clone();
            tauri::async_runtime::spawn_blocking(move || {
                clips::update_record(&record_root, &game, |r| {
                    r.uploaded.retain(|u| u.path != path);
                    r.uploaded.push(UploadedFile { path, provider, uploaded_at: Utc::now() });
                    Ok(())
                })
            })
            .await??;
        }
        Direction::Download => {
            if let Some(dir) = local.parent() {
                std::fs::create_dir_all(dir)?;
            }
            // Download next to it, then move into place, so a broken download
            // never looks like a complete file. The partial file is kept for
            // the next attempt (Nextcloud continues it), unless stopped.
            let partial = local.with_extension("download");
            if let Err(e) = target.download(&remote, &partial, progress, &control).await {
                if control::is_cancelled(&e) {
                    let _ = std::fs::remove_file(&partial);
                }
                return Err(e);
            }
            std::fs::rename(&partial, &local)?;
            let (path, game) = (job.path.clone(), job.game.clone());
            let record_root = root.clone();
            tauri::async_runtime::spawn_blocking(move || {
                clips::update_record(&record_root, &game, |r| {
                    if r.video_file.as_deref() == Some(path.as_str()) {
                        r.video_removed = false;
                        r.downloaded_at = Some(Utc::now());
                    }
                    Ok(())
                })
            })
            .await??;
            let _ = uploads.app.emit(crate::watcher::EVT_GAME_SAVED, &job.game);
        }
    }

    let size = std::fs::metadata(&local).map(|m| m.len()).unwrap_or(0);
    let mut done = uploads.blank(&job.game, &job.path, UploadState::Done);
    (done.sent, done.total) = (size, size);
    uploads.publish(done);
    log::info!("{} of {remote} finished", uploads.direction.noun());
    Ok(())
}

/// Delete files from cloud storage and drop them from the game's record.
/// `paths` empty = the game's whole remote folder.
pub async fn delete_remote(settings: &SettingsStore, game: &str, paths: &[String]) -> Result<()> {
    let config = settings.get();
    let target = CloudTarget::from_settings(&config.cloud)?;
    if paths.is_empty() {
        target.delete_dir(game).await?;
    } else {
        for path in paths {
            target.delete_file(&format!("{game}/{path}")).await?;
        }
    }
    let (root, game, paths) = (config.recordings_dir, game.to_string(), paths.to_vec());
    tauri::async_runtime::spawn_blocking(move || {
        if !root.join(&game).join(RECORD_FILE).is_file() {
            return Ok(()); // game already deleted locally
        }
        let clips_dir = clips::clips_dir(&root, &game);
        clips::update_record(&root, &game, |r| {
            if paths.is_empty() {
                r.uploaded.clear();
            } else {
                r.uploaded.retain(|u| !paths.contains(&u.path));
            }
            // A clip whose only copy was in the cloud is gone now.
            let in_cloud: Vec<String> = r.uploaded.iter().map(|u| u.path.clone()).collect();
            r.clips.retain(|c| {
                clips_dir.join(&c.file).is_file() || in_cloud.contains(&format!("{}/{}", clips::CLIPS_DIR, c.file))
            });
            Ok(())
        })
    })
    .await??;
    Ok(())
}
