//! Game lifecycle state machine.
//!
//! Polls the League client for the gameflow phase, starts the recorder when a
//! game begins, collects live events while it runs, and saves the game record
//! (with end-of-game stats) once it ends.

use std::path::PathBuf;
use std::time::{Duration, Instant};

use chrono::Utc;
use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager};

use std::sync::Arc;

use crate::clips;
use crate::desktop::{self, WatcherCommand};
use crate::ffmpeg::Ffmpeg;
use crate::lcu::{self, LcuClient};
use crate::live::{GameEvent, LiveClient};
use crate::recorder::SharedRecorder;
use crate::items::ItemTracker;
use crate::session::GameRecord;
use crate::settings::{self, SettingsStore};
use crate::sounds::{self, Sound};
use crate::storage;
use crate::uploads::Uploads;

const TICK: Duration = Duration::from_secs(1);
const DISCOVER_EVERY: Duration = Duration::from_secs(5);
/// Also the item-tracking resolution: purchases are timed to within this.
const SNAPSHOT_EVERY: Duration = Duration::from_secs(2);
/// Consecutive failed live polls (after it was reachable) that mean the game closed.
const LIVE_LOST_TICKS: u32 = 10;
/// Start recording anyway if the game clock hasn't been seen by then
/// (e.g. the live API is blocked), so a game is never lost.
const LOADING_TIMEOUT: Duration = Duration::from_secs(240);
/// How long to wait for end-of-game stats before saving without them.
const EOG_TIMEOUT: Duration = Duration::from_secs(90);

pub const EVT_STATUS: &str = "hazuki://status";
pub const EVT_GAME_EVENT: &str = "hazuki://game-event";
pub const EVT_GAME_SAVED: &str = "hazuki://game-saved";
pub const EVT_CLIPS_READY: &str = "hazuki://clips-ready";
pub const EVT_STORAGE_CHANGED: &str = "hazuki://storage-changed";

/// Below this much free space on the recordings drive, warn when a game starts.
const LOW_DISK_BYTES: u64 = 10 * 1024 * 1024 * 1024;
/// A video smaller than this after a game is as good as missing.
const MIN_VIDEO_BYTES: u64 = 256 * 1024;
/// The client updates LP a little after the end-of-game screen, sometimes
/// many minutes later; look again after these waits (about 40 minutes in all).
const RANK_RETRIES: [Duration; 9] = [
    Duration::from_secs(5),
    Duration::from_secs(20),
    Duration::from_secs(40),
    Duration::from_secs(60),
    Duration::from_secs(120),
    Duration::from_secs(240),
    Duration::from_secs(300),
    Duration::from_secs(600),
    Duration::from_secs(1200),
];
/// After a restart, keep waiting for the LP of a ranked game this recent.
const RANK_RESUME_HOURS: i64 = 12;

const IN_GAME_PHASES: &[&str] = &["GameStart", "InProgress", "Reconnect"];

pub fn is_in_game_phase(phase: &str) -> bool {
    IN_GAME_PHASES.contains(&phase)
}

#[derive(Debug, Clone, Default, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Status {
    pub client_connected: bool,
    pub phase: Option<String>,
    pub recording: bool,
    pub game_id: Option<String>,
    pub champion: Option<String>,
    pub queue_id: Option<i64>,
    pub event_count: usize,
}

struct ActiveGame {
    record: GameRecord,
    /// Recordings folder at game start (settings may change mid-game).
    root: PathBuf,
    /// When the game phase began (loading screen).
    entered: Instant,
    /// When the video started; `None` while waiting out the loading screen
    /// (or if the recorder failed).
    recording_started: Option<Instant>,
    /// A start was tried (successfully or not); don't retry every tick.
    start_attempted: bool,
    /// Game clock at the previous poll, to tell a running clock from the
    /// near-zero value it sits at during the loading screen.
    last_clock: Option<f64>,
    live_seen: bool,
    live_failures: u32,
    last_snapshot: Option<Instant>,
    items: ItemTracker,
}

struct AwaitingStats {
    record: GameRecord,
    root: PathBuf,
    deadline: Instant,
}

enum State {
    Idle,
    /// In a game whose mode is not being recorded; wait until it ends.
    Ignored,
    InGame(ActiveGame),
    AwaitingStats(AwaitingStats),
}

pub struct Watcher {
    app: AppHandle,
    recorder: SharedRecorder,
    ffmpeg: Option<Arc<Ffmpeg>>,
    settings: Arc<SettingsStore>,
    commands: tokio::sync::mpsc::UnboundedReceiver<WatcherCommand>,
    lcu: Option<LcuClient>,
    last_discover: Option<Instant>,
    live: LiveClient,
    phase: Option<String>,
    state: State,
    last_status: Option<Status>,
}

impl Watcher {
    pub fn new(
        app: AppHandle,
        recorder: SharedRecorder,
        ffmpeg: Option<Arc<Ffmpeg>>,
        settings: Arc<SettingsStore>,
        commands: tokio::sync::mpsc::UnboundedReceiver<WatcherCommand>,
    ) -> anyhow::Result<Self> {
        Ok(Self {
            app,
            recorder,
            ffmpeg,
            settings,
            commands,
            lcu: None,
            last_discover: None,
            live: LiveClient::new()?,
            phase: None,
            state: State::Idle,
            last_status: None,
        })
    }

    pub async fn run(mut self) {
        log::info!("watcher started, recordings at {}", self.settings.root().display());
        let mut interval = tokio::time::interval(TICK);
        interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        loop {
            interval.tick().await;
            self.tick().await;
            self.publish_status();
        }
    }

    async fn tick(&mut self) {
        self.handle_commands();
        self.refresh_phase().await;

        let state = std::mem::replace(&mut self.state, State::Idle);
        self.state = match state {
            State::Idle => self.on_idle().await,
            State::Ignored if self.in_game_phase() => State::Ignored,
            State::Ignored => State::Idle,
            State::InGame(game) => self.on_in_game(game).await,
            State::AwaitingStats(wait) => self.on_awaiting_stats(wait).await,
        };
    }

    fn handle_commands(&mut self) {
        while let Ok(cmd) = self.commands.try_recv() {
            match cmd {
                WatcherCommand::Bookmark(at) => self.bookmark(at),
                WatcherCommand::Marker(at) => self.marker(at),
            }
        }
    }

    fn bookmark(&mut self, at: Instant) {
        let settings = self.settings.get();
        let sound = |s: Sound| {
            if settings.hotkey.sound {
                sounds::play(s);
            }
        };
        let started = match &self.state {
            State::InGame(game) if game.record.video_file.is_some() => game.recording_started,
            _ => None,
        };
        match (&mut self.state, started) {
            (State::InGame(game), Some(started)) => {
                let t = at.saturating_duration_since(started).as_secs_f64();
                game.record.bookmarks.push(t);
                log::info!("clip hotkey at {t:.1}s");
                sound(Sound::Clip);
                desktop::notify(
                    &self.app,
                    &settings,
                    "Clip saved",
                    &format!("The last {}s will be cut when the game ends.", settings.hotkey.seconds),
                );
            }
            (State::InGame(game), None) if !game.start_attempted => {
                sound(Sound::NotRecording);
                desktop::notify(
                    &self.app,
                    &settings,
                    "Not recording yet",
                    "Recording starts when the game clock starts (after the loading screen).",
                )
            }
            _ => {
                log::info!("clip hotkey pressed while not recording");
                sound(Sound::NotRecording);
                desktop::notify(
                    &self.app,
                    &settings,
                    "Not recording",
                    "The clip hotkey works while a game is being recorded.",
                )
            }
        }
    }

    fn marker(&mut self, at: Instant) {
        let settings = self.settings.get();
        match &mut self.state {
            State::InGame(game) if game.record.video_file.is_some() && game.recording_started.is_some() => {
                let Some(started) = game.recording_started else { return };
                let t = at.saturating_duration_since(started).as_secs_f64();
                game.record.markers.push(crate::session::Marker { time: t, text: String::new() });
                log::info!("marker hotkey at {t:.1}s");
                if settings.hotkey.sound {
                    sounds::play(Sound::Marker);
                }
                desktop::notify(&self.app, &settings, "Marker added", "Add a note to it after the game.");
            }
            _ => {
                log::info!("marker hotkey pressed while not recording");
                if settings.hotkey.sound {
                    sounds::play(Sound::NotRecording);
                }
                desktop::notify(
                    &self.app,
                    &settings,
                    "Not recording",
                    "The marker hotkey works while a game is being recorded.",
                )
            }
        }
    }

    async fn refresh_phase(&mut self) {
        if self.lcu.is_none() {
            let due = self.last_discover.is_none_or(|t| t.elapsed() >= DISCOVER_EVERY);
            if !due {
                return;
            }
            self.last_discover = Some(Instant::now());
            if let Some(creds) = lcu::discover() {
                match LcuClient::new(creds) {
                    Ok(client) => {
                        log::info!("connected to League client on port {}", client.credentials().port);
                        resume_rank(self.app.clone(), self.settings.clone(), client.clone());
                        self.lcu = Some(client);
                    }
                    Err(e) => log::warn!("failed to build LCU client: {e:#}"),
                }
            }
        }

        if let Some(lcu) = &self.lcu {
            match lcu.gameflow_phase().await {
                Ok(phase) => {
                    if self.phase.as_deref() != Some(phase.as_str()) {
                        log::info!("gameflow phase: {phase}");
                    }
                    self.phase = Some(phase);
                }
                Err(e) => {
                    log::info!("lost League client: {e:#}");
                    self.lcu = None;
                    self.phase = None;
                }
            }
        }
    }

    fn in_game_phase(&self) -> bool {
        self.phase.as_deref().is_some_and(is_in_game_phase)
    }

    async fn on_idle(&mut self) -> State {
        if !self.in_game_phase() {
            return State::Idle;
        }
        let session = match &self.lcu {
            Some(lcu) => lcu.gameflow_session().await.unwrap_or_default(),
            None => serde_json::Value::Null,
        };
        let mut record = GameRecord::new(&session);
        let config = self.settings.get();
        let mode = settings::mode_of(record.queue_id, record.game_mode.as_deref());
        if !config.modes.records(mode) {
            log::info!("not recording {mode:?} game (queue {:?}), disabled in settings", record.queue_id);
            return State::Ignored;
        }
        log::info!(
            "game started (queue {:?}, mode {:?}) -> {}",
            record.queue_id,
            record.game_mode,
            record.id
        );

        if let Some(lcu) = &self.lcu {
            match lcu.ranked_stats().await {
                Ok(standing) => {
                    log::info!("ranked standing: placed in {} queue(s)", standing.len());
                    // Kept empty for ranked games too, so the game that ends
                    // placements still gets its standing afterwards.
                    record.rank_before = (!standing.is_empty() || mode == settings::Mode::Ranked).then_some(standing);
                }
                Err(e) => log::warn!("ranked standing unavailable: {e:#}"),
            }
        }
        let root = config.recordings_dir.clone();
        // The standing now may be the first one with the last game counted.
        if let Some(standing) = record.rank_before.clone() {
            let (app, root) = (self.app.clone(), root.clone());
            tauri::async_runtime::spawn_blocking(move || {
                if let Some(id) = crate::rank::repair_saved(&root, Some(&standing)).first() {
                    let _ = app.emit(EVT_GAME_SAVED, id);
                }
            });
        }
        let dir = record.dir(&root);
        if let Err(e) = std::fs::create_dir_all(&dir) {
            log::error!("cannot create {}: {e:#}", dir.display());
        }
        if let Some(free) = storage::free_space(&root).filter(|f| *f < LOW_DISK_BYTES) {
            desktop::warn(
                &self.app,
                &config,
                "Low disk space",
                &format!(
                    "Only {:.1} GB free on the recordings drive. The recording stops if it fills up.",
                    free as f64 / 1024f64.powi(3)
                ),
            );
        }
        let mut game = ActiveGame {
            record,
            root,
            entered: Instant::now(),
            recording_started: None,
            start_attempted: false,
            last_clock: None,
            live_seen: false,
            live_failures: 0,
            last_snapshot: None,
            items: ItemTracker::default(),
        };
        if config.video.skip_loading_screen {
            log::info!("waiting for the game clock to start recording");
        } else {
            self.start_recording(&mut game);
        }
        State::InGame(game)
    }

    fn start_recording(&mut self, game: &mut ActiveGame) {
        game.start_attempted = true;
        let config = self.settings.get();
        let mode = settings::mode_of(game.record.queue_id, game.record.game_mode.as_deref());
        let dir = game.record.dir(&game.root);
        match tokio::task::block_in_place(|| self.recorder.lock().unwrap().start(&dir)) {
            Ok(video) => {
                game.recording_started = Some(Instant::now());
                game.record.video_file = video.file_name().map(|n| n.to_string_lossy().into_owned());
                game.record.audio_tracks = Some(config.audio.tracks());
                desktop::notify(&self.app, &config, "Recording started", &format!("{mode:?} game"));
            }
            Err(e) => {
                log::error!("recorder failed to start: {e:#}");
                desktop::warn(
                    &self.app,
                    &config,
                    "Recording failed",
                    "The game is tracked without video. Check the log for details.",
                );
            }
        }
    }

    async fn on_in_game(&mut self, mut game: ActiveGame) -> State {
        match self.live.events().await {
            Ok(events) => {
                game.live_seen = true;
                game.live_failures = 0;
                self.merge_events(&mut game.record, events);

                let need_clock = !game.start_attempted || game.record.game_time_offset.is_none();
                // gameTime sits at ~0 (e.g. 0.02) during the loading screen and
                // only starts counting once everyone has loaded in.
                if need_clock
                    && let Ok(t) = self.live.game_time().await
                    && t > 0.0
                {
                    let running = clock_running(game.last_clock, t);
                    game.last_clock = Some(t);
                    if !game.start_attempted && running {
                        log::info!("game clock started at {t:.1}s");
                        self.start_recording(&mut game);
                        game.record.starts_in_game = game.recording_started.is_some();
                    }
                    if let Some(started) = game.recording_started
                        && game.record.game_time_offset.is_none()
                    {
                        let video_t = started.elapsed().as_secs_f64();
                        game.record.game_time_offset = Some(video_t - t);
                        log::info!("game clock synced: offset {:.2}s", video_t - t);
                    }
                }

                if game.last_snapshot.is_none_or(|t| t.elapsed() >= SNAPSHOT_EVERY)
                    && let Ok(snapshot) = self.live.all_game_data().await
                {
                    game.record.apply_snapshot(snapshot);
                    game.last_snapshot = Some(Instant::now());
                    track_items(&mut game);
                }
            }
            Err(_) if game.live_seen => game.live_failures += 1,
            Err(_) => {}
        }

        if !game.start_attempted && game.entered.elapsed() >= LOADING_TIMEOUT {
            log::warn!("game clock not seen after {LOADING_TIMEOUT:?}; recording anyway");
            self.start_recording(&mut game);
        }

        let phase_ended = self.lcu.is_some() && !self.in_game_phase();
        let game_closed = game.live_seen && game.live_failures >= LIVE_LOST_TICKS;
        if !(phase_ended || game_closed) {
            return State::InGame(game);
        }

        log::info!(
            "game ended ({}), {} events",
            if phase_ended { "phase change" } else { "game process gone" },
            game.record.events.len()
        );
        if let Err(e) = tokio::task::block_in_place(|| self.recorder.lock().unwrap().stop()) {
            log::error!("recorder failed to stop: {e:#}");
        }
        self.check_video(&game);
        game.record.ended_at = Some(Utc::now());
        // Save immediately so a crash while waiting for stats loses nothing.
        if let Err(e) = game.record.save(&game.root) {
            log::error!("failed to save game record: {e:#}");
        }
        State::AwaitingStats(AwaitingStats {
            record: game.record,
            root: game.root,
            deadline: Instant::now() + EOG_TIMEOUT,
        })
    }

    async fn on_awaiting_stats(&mut self, mut wait: AwaitingStats) -> State {
        let timed_out = Instant::now() >= wait.deadline;
        let stats = match (&self.lcu, self.phase.as_deref()) {
            (Some(lcu), Some("EndOfGame")) => lcu.eog_stats().await.ok(),
            _ => None,
        };
        // A new game started before stats arrived: save what we have.
        let new_game = self.in_game_phase();

        if stats.is_none() && !timed_out && !new_game {
            return State::AwaitingStats(wait);
        }
        if stats.is_none() {
            log::warn!("saving game without end-of-game stats");
        }
        wait.record.set_eog_stats(stats);
        wait.record.resolve_result();
        // The standing after the game is found and checked by the follow-up,
        // against all saved games (see `rank::repair`).
        let ranked = settings::mode_of(wait.record.queue_id, wait.record.game_mode.as_deref()) == settings::Mode::Ranked;
        match wait.record.save(&wait.root) {
            Ok(path) => {
                log::info!("game saved: {}", path.display());
                let _ = self.app.emit(EVT_GAME_SAVED, &wait.record.id);
                if ranked && let Some(lcu) = &self.lcu {
                    follow_up_rank(self.app.clone(), self.settings.clone(), lcu.clone(), wait.record.id.clone(), wait.root.clone());
                }
                self.spawn_post_processing(&wait.record, wait.root.clone());
            }
            Err(e) => log::error!("failed to save game record: {e:#}"),
        }
        State::Idle
    }

    /// Warn when a game ends without a usable video.
    fn check_video(&self, game: &ActiveGame) {
        let config = self.settings.get();
        let (title, body) = match &game.record.video_file {
            Some(file) => {
                let size = std::fs::metadata(game.record.dir(&game.root).join(file)).map_or(0, |m| m.len());
                if size >= MIN_VIDEO_BYTES {
                    return;
                }
                ("Recording missing", "The game was saved, but its video file is empty or missing. Check the log for details.")
            }
            // A failed start already warned.
            None if game.start_attempted => return,
            None => ("Game not recorded", "The game ended before the recording started."),
        };
        desktop::warn(&self.app, &config, title, body);
    }

    /// After a game is saved: cut highlight clips, then enforce the storage
    /// cap (clips first, since they need the full recording).
    fn spawn_post_processing(&self, record: &GameRecord, root: PathBuf) {
        let config = self.settings.get();
        let ffmpeg = self.ffmpeg.clone().filter(|_| record.video_file.is_some());
        let (app, id) = (self.app.clone(), record.id.clone());
        let title = match record.result.as_deref() {
            Some("Win") => format!("Victory saved{}", champ_suffix(record)),
            Some("Lose") => format!("Defeat saved{}", champ_suffix(record)),
            _ => format!("Game saved{}", champ_suffix(record)),
        };
        let highlight_count = crate::highlights::highlights(record).len();
        tauri::async_runtime::spawn_blocking(move || {
            // Highlight clips are only cut on request (button in the game view);
            // hotkey clips were explicitly asked for during the game.
            let mut new_clips = Vec::new();
            if let Some(ffmpeg) = &ffmpeg {
                // Before clips: cutting the front shifts the video times they use.
                match crate::finalize::finalize(ffmpeg, &root, &id, config.video.skip_loading_screen) {
                    Ok(true) => {
                        let _ = app.emit(EVT_GAME_SAVED, &id);
                    }
                    Ok(false) => {}
                    Err(e) => log::warn!("could not finalize {id}: {e:#}"),
                }
                match clips::generate_hotkey_clips(ffmpeg, &root, &id, config.hotkey.seconds) {
                    Ok(files) => new_clips = files,
                    Err(e) => log::warn!("hotkey clips for {id} failed: {e:#}"),
                }
                if !new_clips.is_empty() {
                    let _ = app.emit(EVT_CLIPS_READY, &id);
                }
            }
            let hotkey_clips = new_clips.len();

            // Cloud backup (queued before cleanup, which then keeps these files).
            let uploads = app.try_state::<Arc<Uploads>>().map(|u| u.inner().clone());
            if let Some(uploads) = &uploads
                && config.cloud.enabled()
            {
                if config.cloud.auto_upload_recordings
                    && let Ok(record) = crate::session::load(&root, &id)
                {
                    uploads.enqueue_recording(&record);
                }
                if config.cloud.auto_upload_clips {
                    for file in &new_clips {
                        uploads.enqueue_clip(&id, file);
                    }
                }
            }
            let plural = |n: usize, word: &str| format!("{n} {word}{}", if n == 1 { "" } else { "s" });
            // LP comes in its own notification once the client counted the game.
            let mut body = plural(highlight_count, "highlight");
            if hotkey_clips > 0 {
                body += &format!(" · {}", plural(hotkey_clips, "hotkey clip"));
            }
            desktop::notify(&app, &config, &title, &body);
            let keep = |game: &str| uploads.as_ref().is_some_and(|u| u.is_pending(game));
            match storage::enforce(&root, &config.storage, &keep) {
                Ok(removed) if !removed.is_empty() => {
                    let _ = app.emit(EVT_STORAGE_CHANGED, &removed);
                }
                Ok(_) => {}
                Err(e) => log::warn!("storage cleanup failed: {e:#}"),
            }
        });
    }

    fn merge_events(&self, record: &mut GameRecord, events: Vec<GameEvent>) {
        let known = record.events.last().map(|e| e.id);
        for event in events {
            if known.is_some_and(|k| event.id <= k) {
                continue;
            }
            let _ = self.app.emit(EVT_GAME_EVENT, &event);
            record.events.push(event);
        }
    }

    pub fn status(&self) -> Status {
        let record = match &self.state {
            State::InGame(g) => Some(&g.record),
            State::AwaitingStats(w) => Some(&w.record),
            State::Idle | State::Ignored => None,
        };
        Status {
            client_connected: self.lcu.is_some(),
            phase: self.phase.clone(),
            // Busy lock = a recording operation (e.g. test recording) is in progress.
            recording: self.recorder.try_lock().map_or(true, |r| r.is_recording()),
            game_id: record.map(|r| r.id.clone()),
            champion: record.and_then(|r| r.champion.clone()),
            queue_id: record.and_then(|r| r.queue_id),
            event_count: record.map_or(0, |r| r.events.len()),
        }
    }

    fn publish_status(&mut self) {
        let status = self.status();
        if self.last_status.as_ref() != Some(&status) {
            desktop::update_tray(&self.app, &status);
            let _ = self.app.emit(EVT_STATUS, &status);
            if let Some(state) = self.app.try_state::<SharedStatus>() {
                *state.0.lock().unwrap() = status.clone();
            }
            self.last_status = Some(status);
        }
    }
}

/// The game clock moved forward since the last poll (polls are ~1 s apart),
/// or is already well past the loading screen.
fn clock_running(previous: Option<f64>, now: f64) -> bool {
    now >= 3.0 || previous.is_some_and(|p| now - p >= 0.3)
}

/// Feed the latest snapshot's inventory into the build-order tracker.
fn track_items(game: &mut ActiveGame) {
    let Some(snapshot) = game.record.live_snapshot.as_ref() else { return };
    let Some(me) = game.record.my_player(snapshot) else { return };
    let gold = snapshot["activePlayer"]["currentGold"].as_f64();
    let game_time = snapshot["gameData"]["gameTime"].as_f64().unwrap_or(0.0);
    game.items.update(&me["items"], gold, game_time);
    game.record.build = game.items.entries().to_vec();
}

fn champ_suffix(record: &GameRecord) -> String {
    record.champion.as_deref().map(|c| format!(" ({c})")).unwrap_or_default()
}

/// Latest status, readable by the frontend on startup via the `get_status` command.
#[derive(Default)]
pub struct SharedStatus(pub std::sync::Mutex<Status>);

/// Ask the client for the ranked standing until it has counted game `id`,
/// correct the saved standings with it, then say how much LP the game was.
fn follow_up_rank(app: AppHandle, settings: Arc<SettingsStore>, lcu: LcuClient, id: String, root: PathBuf) {
    tauri::async_runtime::spawn(async move {
        for wait in RANK_RETRIES {
            tokio::time::sleep(wait).await;
            let Ok(now) = lcu.ranked_stats().await else { continue };
            let (r, game) = (root.clone(), id.clone());
            let line = tauri::async_runtime::spawn_blocking(move || {
                let fixed = crate::rank::repair_saved(&r, Some(&now));
                let line = crate::session::load(&r, &game).ok().and_then(|g| {
                    crate::rank::describe(g.queue_id, g.rank_before.as_deref()?, g.rank_after.as_deref()?)
                });
                (line, !fixed.is_empty())
            })
            .await;
            let Ok((line, fixed)) = line else { continue };
            if fixed || line.is_some() {
                let _ = app.emit(EVT_GAME_SAVED, &id);
            }
            if let Some(line) = line {
                desktop::notify(&app, &settings.get(), "Ranked", &line);
                return;
            }
        }
        log::info!("ranked standing of {id} did not update in time");
    });
}

/// On connecting to the client (e.g. after a restart): correct the saved
/// standings with the current one, and keep waiting for the LP of a recent
/// ranked game that doesn't have it yet.
fn resume_rank(app: AppHandle, settings: Arc<SettingsStore>, lcu: LcuClient) {
    let root = settings.get().recordings_dir.clone();
    tauri::async_runtime::spawn(async move {
        let now = lcu.ranked_stats().await.ok();
        let r = root.clone();
        let pending = tauri::async_runtime::spawn_blocking(move || {
            if let Some(id) = crate::rank::repair_saved(&r, now.as_deref()).first() {
                let _ = app.emit(EVT_GAME_SAVED, id);
            }
            let since = Utc::now() - chrono::Duration::hours(RANK_RESUME_HOURS);
            let mut recent: Vec<GameRecord> = crate::all_records(&r)
                .into_iter()
                .filter(|g| matches!(g.queue_id, Some(420 | 440)))
                .filter(|g| matches!(g.result.as_deref(), Some("Win" | "Lose")))
                .filter(|g| g.ended_at.is_some_and(|t| t > since))
                .collect();
            recent.sort_by(|a, b| b.started_at.cmp(&a.started_at));
            let newest = recent.into_iter().next()?;
            let known = newest
                .rank_before
                .as_deref()
                .zip(newest.rank_after.as_deref())
                .and_then(|(b, a)| crate::rank::change(newest.queue_id, b, a))
                .is_some();
            (!known).then_some((newest.id, app))
        })
        .await;
        if let Ok(Some((id, app))) = pending {
            log::info!("still waiting for the ranked standing after {id}");
            follow_up_rank(app, settings, lcu, id, root);
        }
    });
}

#[cfg(test)]
mod tests {
    use super::clock_running;

    #[test]
    fn loading_screen_clock_is_not_running() {
        // Frozen near zero while loading.
        assert!(!clock_running(None, 0.02));
        assert!(!clock_running(Some(0.02), 0.02));
        // Counting after load.
        assert!(clock_running(Some(0.02), 0.9));
        // Hazuki started mid-game.
        assert!(clock_running(None, 600.0));
    }
}
