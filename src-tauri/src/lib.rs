mod audio_devices;
mod changelog;
mod clips;
mod cloud;
mod desktop;
mod diagnostics;
mod ffmpeg;
mod finalize;
mod highlights;
mod hotkeys;
mod items;
mod lcu;
mod live;
mod media_server;
mod montage;
mod obs_recorder;
mod patch;
mod rank;
mod recorder;
mod session;
mod settings;
mod shrink;
mod sounds;
mod stats;
mod storage;
mod thumbs;
mod update_check;
mod uploads;
mod watcher;

use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde::Serialize;
use tauri::{Manager, State};

use recorder::{Recorder, SharedRecorder};
use session::{GameRecord, RECORD_FILE};
use watcher::{SharedStatus, Status, Watcher};

/// Current recordings folder (follows the settings).
struct RecordingsRoot(Arc<settings::SettingsStore>);

impl RecordingsRoot {
    fn path(&self) -> PathBuf {
        self.0.root()
    }
}
struct FfmpegState(Option<Arc<ffmpeg::Ffmpeg>>);

impl FfmpegState {
    fn get(&self) -> Result<Arc<ffmpeg::Ffmpeg>, String> {
        self.0.clone().ok_or_else(|| "ffmpeg.exe is missing next to Hazuki".to_string())
    }
}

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
    clip_count: usize,
    has_video: bool,
    /// Size of the full recording on this PC (0 without one).
    video_bytes: u64,
    favorite: bool,
    video_removed: bool,
    /// The full recording is backed up to the cloud.
    cloud_video: bool,
    /// How many of the game's clips are backed up.
    cloud_clips: usize,
    /// Game notes and marker texts, for searching.
    notes: String,
    marker_count: usize,
    /// Both teams' champions in lane order.
    teams: Option<stats::Teams>,
    /// The role played (`TOP`, `JUNGLE`, `MIDDLE`, `BOTTOM`, `UTILITY`).
    position: Option<String>,
    /// Ranked standing after the game (`Gold II`) and the LP won or lost.
    rank: Option<String>,
    lp_change: Option<i64>,
    /// Minions and monsters killed.
    cs: Option<i64>,
    /// Enemy champion in the same role.
    opponent: Option<String>,
}

impl GameSummary {
    fn new(r: GameRecord, root: &std::path::Path) -> Self {
        let score = |key: &str| r.my_scores().and_then(|s| s[key].as_i64());
        let ranked = r
            .rank_before
            .as_deref()
            .zip(r.rank_after.as_deref())
            .and_then(|(before, after)| rank::change(r.queue_id, before, after))
            .map(|(now, lp)| (rank::name(now), lp));
        Self {
            rank: ranked.as_ref().map(|r| r.0.clone()),
            lp_change: ranked.map(|r| r.1),
            kills: score("kills"),
            deaths: score("deaths"),
            assists: score("assists"),
            highlight_count: highlights::highlights(&r).len(),
            clip_count: r.clips.len(),
            has_video: video_path(&r, root).is_some(),
            video_bytes: video_path(&r, root).and_then(|p| std::fs::metadata(p).ok()).map_or(0, |m| m.len()),
            favorite: r.favorite,
            video_removed: r.video_removed,
            cloud_video: r.video_file.as_ref().is_some_and(|v| r.uploaded.iter().any(|u| &u.path == v)),
            cloud_clips: r
                .clips
                .iter()
                .filter(|c| r.uploaded.iter().any(|u| u.path == format!("{}/{}", clips::CLIPS_DIR, c.file)))
                .count(),
            notes: std::iter::once(r.notes.as_str())
                .chain(r.markers.iter().map(|m| m.text.as_str()))
                .filter(|t| !t.trim().is_empty())
                .collect::<Vec<_>>()
                .join("\n"),
            marker_count: r.markers.len(),
            teams: stats::teams(&r),
            position: stats::position(&r),
            cs: stats::cs(&r),
            opponent: stats::matchup(&r).and_then(|m| m.1),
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
    /// Absolute folder holding this game's clip files.
    clips_dir: String,
    /// Separate audio tracks of the recording (`game`, `mic`, `discord`).
    audio_tracks: Vec<String>,
    /// Clips that are only in the cloud (file not on this PC).
    missing_clips: Vec<String>,
    /// The same numbers as on the stats page (for the summary image).
    stats: stats::GameStats,
    teams: Option<stats::Teams>,
    /// `+18 LP · Gold II` for ranked games once the client counted them.
    rank_line: Option<String>,
    /// Size of the full recording on this PC (0 without one).
    video_bytes: u64,
}

/// Clip files of a record that aren't on this PC.
fn missing_clips(root: &std::path::Path, record: &GameRecord) -> Vec<String> {
    let dir = clips::clips_dir(root, &record.id);
    record.clips.iter().filter(|c| !dir.join(&c.file).is_file()).map(|c| c.file.clone()).collect()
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

/// Microphones that can be recorded.
#[tauri::command]
async fn audio_input_devices() -> Result<Vec<audio_devices::AudioDevice>, String> {
    blocking(audio_devices::input_devices).await
}

/// Version of an update found by the background check, if any.
/// Published release notes, newest first.
#[tauri::command]
async fn release_notes() -> Result<Vec<changelog::ReleaseNotes>, String> {
    changelog::notes().await.map_err(|e| format!("{e:#}"))
}

/// Recent releases and the changes in each, newest first.
#[tauri::command]
async fn changelog() -> Result<Vec<changelog::Release>, String> {
    changelog::releases().await.map_err(|e| format!("{e:#}"))
}

#[tauri::command]
fn pending_update(pending: State<'_, update_check::PendingUpdate>) -> Option<String> {
    pending.0.lock().unwrap().clone()
}

/// Base URL of the local video server (empty if it couldn't start).
#[tauri::command]
fn media_base(base: State<'_, media_server::MediaBase>) -> String {
    base.0.clone().unwrap_or_default()
}

#[tauri::command]
fn get_status(status: State<'_, SharedStatus>) -> Status {
    status.0.lock().unwrap().clone()
}

#[tauri::command]
fn recordings_root(root: State<'_, RecordingsRoot>) -> String {
    root.path().display().to_string()
}

/// Every saved game record (unordered).
pub(crate) fn all_records(root: &std::path::Path) -> Vec<GameRecord> {
    let Ok(entries) = std::fs::read_dir(root) else {
        return Vec::new();
    };
    entries
        .flatten()
        .filter_map(|entry| {
            let id = entry.file_name().to_string_lossy().into_owned();
            if !valid_id(&id) {
                return None; // e.g. `_test`
            }
            load_record(root, &id)
                .inspect_err(|e| log::warn!("skipping {id}: {e}"))
                .ok()
        })
        .collect()
}

/// All saved games, newest first.
#[tauri::command]
async fn list_games(root: State<'_, RecordingsRoot>) -> Result<Vec<GameSummary>, String> {
    let root = root.path();
    blocking(move || {
        let mut games: Vec<GameSummary> =
            all_records(&root).into_iter().map(|r| GameSummary::new(r, &root)).collect();
        games.sort_by(|a, b| b.started_at.cmp(&a.started_at));
        Ok(games)
    })
    .await
}

/// A game's clips, for the clips page.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ClipGroup {
    game: GameSummary,
    /// Absolute folder holding the clip files.
    clips_dir: String,
    clips: Vec<clips::Clip>,
    /// Clip files backed up to the cloud.
    uploaded: Vec<String>,
    /// Clip files only in the cloud.
    missing: Vec<String>,
}

/// Every game that has clips, newest game first.
#[tauri::command]
async fn list_clips(root: State<'_, RecordingsRoot>) -> Result<Vec<ClipGroup>, String> {
    let root = root.path();
    blocking(move || {
        let prefix = format!("{}/", clips::CLIPS_DIR);
        let mut groups: Vec<ClipGroup> = all_records(&root)
            .into_iter()
            .filter(|r| !r.clips.is_empty())
            .map(|r| {
                let uploaded = r
                    .uploaded
                    .iter()
                    .filter_map(|u| u.path.strip_prefix(&prefix).map(String::from))
                    .collect();
                ClipGroup {
                    missing: missing_clips(&root, &r),
                    clips_dir: clips::clips_dir(&root, &r.id).display().to_string(),
                    clips: r.clips.clone(),
                    uploaded,
                    game: GameSummary::new(r, &root),
                }
            })
            .collect();
        groups.sort_by(|a, b| b.game.started_at.cmp(&a.game.started_at));
        Ok(groups)
    })
    .await
}

/// Save a game summary image (PNG made by the page) to `Pictures\Hazuki`
/// and show it in Explorer. Returns the file path.
#[tauri::command]
fn save_image(name: String, bytes: Vec<u8>) -> Result<String, String> {
    const PNG: &[u8] = &[0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A];
    if !bytes.starts_with(PNG) || bytes.len() > 20_000_000 {
        return Err("not a PNG image".into());
    }
    let dir = dirs::picture_dir()
        .or_else(dirs::home_dir)
        .ok_or("no Pictures folder")?
        .join("Hazuki");
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let stem: String = name
        .chars()
        .map(|c| if c.is_alphanumeric() || matches!(c, ' ' | '-' | '_') { c } else { '-' })
        .take(80)
        .collect();
    let stem = if stem.trim().is_empty() { "Hazuki".to_string() } else { stem.trim().to_string() };
    let mut path = dir.join(format!("{stem}.png"));
    let mut n = 2;
    while path.exists() {
        path = dir.join(format!("{stem} ({n}).png"));
        n += 1;
    }
    std::fs::write(&path, bytes).map_err(|e| e.to_string())?;
    let _ = tauri_plugin_opener::reveal_item_in_dir(&path);
    Ok(path.display().to_string())
}

/// The settings file format: the settings plus a marker so other JSON isn't taken for it.
#[derive(Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct SettingsBackup {
    hazuki_settings: u32,
    app_version: String,
    settings: settings::Settings,
}

fn json_path(path: &str) -> Result<PathBuf, String> {
    let path = PathBuf::from(path);
    let is_json = path.extension().is_some_and(|e| e.eq_ignore_ascii_case("json"));
    if !is_json || !path.is_absolute() {
        return Err("choose a .json file".into());
    }
    Ok(path)
}

/// Write the current settings to a file (cloud passwords and keys stay in the
/// Windows Credential Manager and are not included).
#[tauri::command]
fn export_settings(root: State<'_, RecordingsRoot>, path: String) -> Result<(), String> {
    let path = json_path(&path)?;
    let backup = SettingsBackup { hazuki_settings: 1, app_version: env!("CARGO_PKG_VERSION").into(), settings: root.0.get() };
    let json = serde_json::to_vec_pretty(&backup).map_err(|e| e.to_string())?;
    std::fs::write(&path, json).map_err(|e| format!("could not write the file: {e}"))
}

/// Read settings from a file made by `export_settings` (not applied yet).
#[tauri::command]
fn read_settings_file(path: String) -> Result<settings::Settings, String> {
    let path = json_path(&path)?;
    let bytes = std::fs::read(&path).map_err(|e| format!("could not read the file: {e}"))?;
    if bytes.len() > 1_000_000 {
        return Err("this is not a Hazuki settings file".into());
    }
    let backup: SettingsBackup =
        serde_json::from_slice(&bytes).map_err(|_| "this is not a Hazuki settings file".to_string())?;
    backup.settings.validate().map_err(|e| format!("the settings in this file are not valid: {e:#}"))?;
    Ok(backup.settings)
}

/// Numbers of every saved game for the stats page, newest first.
#[tauri::command]
async fn game_stats(root: State<'_, RecordingsRoot>) -> Result<Vec<stats::GameStats>, String> {
    let root = root.path();
    blocking(move || {
        let mut games: Vec<stats::GameStats> = all_records(&root).iter().map(stats::GameStats::new).collect();
        games.sort_by(|a, b| b.started_at.cmp(&a.started_at));
        Ok(games)
    })
    .await
}

#[tauri::command]
async fn get_game(
    root: State<'_, RecordingsRoot>,
    ffmpeg: State<'_, FfmpegState>,
    id: String,
) -> Result<GameDetail, String> {
    let (root, ffmpeg) = (root.path(), ffmpeg.0.clone());
    blocking(move || {
        let record = load_record(&root, &id).map_err(anyhow::Error::msg)?;
        Ok(GameDetail {
            highlights: highlights::highlights(&record),
            video_path: video_path(&record, &root).map(|p| p.display().to_string()),
            video_bytes: video_path(&record, &root).and_then(|p| std::fs::metadata(p).ok()).map_or(0, |m| m.len()),
            clips_dir: clips::clips_dir(&root, &record.id).display().to_string(),
            audio_tracks: clips::audio_tracks(ffmpeg.as_deref(), &root, &record),
            missing_clips: missing_clips(&root, &record),
            stats: stats::GameStats::new(&record),
            teams: stats::teams(&record),
            rank_line: record
                .rank_before
                .as_deref()
                .zip(record.rank_after.as_deref())
                .and_then(|(b, a)| rank::describe(record.queue_id, b, a)),
            record,
        })
    })
    .await
}

/// Audio-only copy of one of a recording's tracks (0 = all sound combined),
/// so the player can switch tracks. Made once and kept next to the video.
#[tauri::command]
async fn audio_track(
    root: State<'_, RecordingsRoot>,
    ffmpeg: State<'_, FfmpegState>,
    id: String,
    track: usize,
) -> Result<String, String> {
    use anyhow::Context as _;
    static EXTRACTING: Mutex<()> = Mutex::new(());
    let (root, ffmpeg) = (root.path(), ffmpeg.0.clone());
    blocking(move || {
        let record = load_record(&root, &id).map_err(anyhow::Error::msg)?;
        let video = video_path(&record, &root).context("the recording is gone")?;
        let ffmpeg = ffmpeg.context("ffmpeg is not available")?;
        if track > clips::audio_tracks(Some(&*ffmpeg), &root, &record).len() {
            anyhow::bail!("this recording has no audio track {track}");
        }
        let dir = record.dir(&root).join(storage::AUDIO_CACHE_DIR);
        let out = dir.join(format!("track-{track}.m4a"));
        let _guard = EXTRACTING.lock().unwrap_or_else(|e| e.into_inner());
        let modified = |p: &std::path::Path| p.metadata().and_then(|m| m.modified()).ok();
        // Rebuilt when the video is newer (e.g. rewritten to cut the loading screen).
        if !(out.is_file() && modified(&out) >= modified(&video)) {
            std::fs::create_dir_all(&dir)?;
            let part = dir.join(format!("track-{track}.part.m4a"));
            ffmpeg.extract_audio(&video, track, &part)?;
            std::fs::rename(&part, &out)?;
        }
        Ok(out.display().to_string())
    })
    .await
}

/// Run blocking work off the async runtime, mapping errors to strings for the UI.
async fn blocking<T: Send + 'static>(
    f: impl FnOnce() -> anyhow::Result<T> + Send + 'static,
) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(f)
        .await
        .map_err(|e| e.to_string())?
        .map_err(|e| format!("{e:#}"))
}

/// (Re)create automatic highlight clips for a game.
#[tauri::command]
async fn generate_clips(
    app: tauri::AppHandle,
    root: State<'_, RecordingsRoot>,
    ffmpeg: State<'_, FfmpegState>,
    id: String,
) -> Result<Vec<clips::Clip>, String> {
    if !valid_id(&id) {
        return Err("invalid game id".into());
    }
    let (ffmpeg, root_path) = (ffmpeg.get()?, root.path());
    let game = id.clone();
    let made = blocking(move || clips::generate_auto_clips(&ffmpeg, &root_path, &id)).await?;
    auto_upload_clips(&app, &root, &game, made.iter().map(|c| c.file.as_str()));
    Ok(made)
}

/// Queue new clips for upload if auto-upload is on.
fn auto_upload_clips<'a>(app: &tauri::AppHandle, root: &RecordingsRoot, game: &str, files: impl Iterator<Item = &'a str>) {
    let cloud = root.0.get().cloud;
    if !(cloud.enabled() && cloud.auto_upload_clips) {
        return;
    }
    if let Some(uploads) = app.try_state::<Arc<uploads::Uploads>>() {
        for file in files {
            uploads.enqueue_clip(game, file);
        }
    }
}

#[tauri::command]
#[allow(clippy::too_many_arguments)] // Tauri command arguments map 1:1 to the JS call
async fn export_clip(
    app: tauri::AppHandle,
    root: State<'_, RecordingsRoot>,
    ffmpeg: State<'_, FfmpegState>,
    id: String,
    start: f64,
    end: f64,
    audio: clips::AudioChoice,
    max_mb: Option<u32>,
    label: String,
) -> Result<clips::Clip, String> {
    if !valid_id(&id) {
        return Err("invalid game id".into());
    }
    let (ffmpeg, root_path) = (ffmpeg.get()?, root.path());
    let game = id.clone();
    let max_bytes = max_mb.map(|mb| mb as u64 * 1_000_000);
    let clip =
        blocking(move || clips::export_clip(&ffmpeg, &root_path, &id, start, end, audio, max_bytes, &label)).await?;
    auto_upload_clips(&app, &root, &game, std::iter::once(clip.file.as_str()));
    Ok(clip)
}

/// Put a file on the clipboard, ready to paste into Discord or Explorer.
fn copy_file_to_clipboard(path: &std::path::Path) -> Result<(), String> {
    use clipboard_win::Setter;
    let path = path.display().to_string();
    let _clipboard = clipboard_win::Clipboard::new_attempts(10).map_err(|e| format!("clipboard busy: {e}"))?;
    clipboard_win::formats::FileList
        .write_clipboard(&[path.as_str()][..])
        .map_err(|e| format!("could not copy to the clipboard: {e}"))
}

/// Make a copy of a clip under `max_mb` (Discord's upload limit) and put it
/// on the clipboard. Returns the file path.
#[tauri::command]
async fn share_clip(
    root: State<'_, RecordingsRoot>,
    ffmpeg: State<'_, FfmpegState>,
    id: String,
    file: String,
    max_mb: u32,
) -> Result<String, String> {
    clip_file(&root.path(), &id, &file)?;
    if !(1..=2000).contains(&max_mb) {
        return Err("invalid size limit".into());
    }
    let (ffmpeg, root) = (ffmpeg.get()?, root.path());
    let path = blocking(move || clips::share_clip(&ffmpeg, &root, &id, &file, max_mb as u64 * 1_000_000)).await?;
    copy_file_to_clipboard(&path)?;
    Ok(path.display().to_string())
}

/// Save part of a clip (seconds into the clip) as a new clip.
#[tauri::command]
#[allow(clippy::too_many_arguments)]
async fn trim_clip(
    app: tauri::AppHandle,
    root: State<'_, RecordingsRoot>,
    ffmpeg: State<'_, FfmpegState>,
    id: String,
    file: String,
    start: f64,
    end: f64,
    label: Option<String>,
) -> Result<clips::Clip, String> {
    clip_file(&root.path(), &id, &file)?;
    let (ffmpeg, root_path) = (ffmpeg.get()?, root.path());
    let game = id.clone();
    let clip =
        blocking(move || clips::trim_clip(&ffmpeg, &root_path, &id, &file, start, end, label.as_deref())).await?;
    auto_upload_clips(&app, &root, &game, std::iter::once(clip.file.as_str()));
    Ok(clip)
}

/// Give a clip another name.
#[tauri::command]
async fn rename_clip(root: State<'_, RecordingsRoot>, id: String, file: String, label: String) -> Result<clips::Clip, String> {
    // The file itself may be only in the cloud, so it isn't required on disk.
    valid_clip(&id, &file)?;
    let root = root.path();
    blocking(move || clips::rename_clip(&root, &id, &file, &label)).await
}

/// Make a GIF of part of a clip and put the file on the clipboard. Returns its size.
#[tauri::command]
async fn gif_clip(
    root: State<'_, RecordingsRoot>,
    ffmpeg: State<'_, FfmpegState>,
    id: String,
    file: String,
    start: f64,
    end: f64,
    height: u32,
) -> Result<u64, String> {
    clip_file(&root.path(), &id, &file)?;
    if ![320, 480, 720].contains(&height) {
        return Err("invalid GIF size".into());
    }
    let (ffmpeg, root) = (ffmpeg.get()?, root.path());
    let path = blocking(move || clips::gif_clip(&ffmpeg, &root, &id, &file, start, end, height)).await?;
    copy_file_to_clipboard(&path)?;
    std::fs::metadata(&path).map(|m| m.len()).map_err(|e| e.to_string())
}

/// Copy a clip file to the clipboard.
#[tauri::command]
fn copy_clip(root: State<'_, RecordingsRoot>, id: String, file: String) -> Result<(), String> {
    copy_file_to_clipboard(&clip_file(&root.path(), &id, &file)?)
}


#[tauri::command]
fn open_log_folder(app: tauri::AppHandle) -> Result<(), String> {
    let dir = diagnostics::log_dir(&app).map_err(|e| format!("{e:#}"))?;
    tauri_plugin_opener::open_path(dir, None::<&str>).map_err(|e| e.to_string())
}

/// Write a problem report, show it in Explorer and open a prefilled GitHub issue.
#[tauri::command]
async fn report_problem(app: tauri::AppHandle, root: State<'_, RecordingsRoot>) -> Result<String, String> {
    let settings = root.0.get();
    let handle = app.clone();
    let report = blocking(move || diagnostics::create_report(&handle, &settings)).await?;
    let _ = tauri_plugin_opener::reveal_item_in_dir(&report.path);
    tauri_plugin_opener::open_url(diagnostics::issue_url(&report.summary), None::<&str>).map_err(|e| e.to_string())?;
    Ok(report.path)
}

#[tauri::command]
fn upload_recording(
    root: State<'_, RecordingsRoot>,
    uploads: State<'_, Arc<uploads::Uploads>>,
    id: String,
) -> Result<(), String> {
    if !root.0.get().cloud.enabled() {
        return Err("Set up cloud storage in Settings first".into());
    }
    let record = load_record(&root.path(), &id)?;
    uploads.enqueue_recording(&record);
    Ok(())
}

#[tauri::command]
fn upload_clip(
    root: State<'_, RecordingsRoot>,
    uploads: State<'_, Arc<uploads::Uploads>>,
    id: String,
    file: String,
) -> Result<(), String> {
    if !root.0.get().cloud.enabled() {
        return Err("Set up cloud storage in Settings first".into());
    }
    clip_file(&root.path(), &id, &file)?;
    uploads.enqueue_clip(&id, &file);
    Ok(())
}

#[tauri::command]
fn upload_statuses(uploads: State<'_, Arc<uploads::Uploads>>) -> Vec<uploads::UploadStatus> {
    uploads.statuses()
}

#[tauri::command]
fn upload_queue(uploads: State<'_, Arc<uploads::Uploads>>) -> uploads::QueueView {
    uploads.view()
}

#[tauri::command]
fn upload_stop(uploads: State<'_, Arc<uploads::Uploads>>, game: String, path: String) {
    uploads.stop(&game, &path);
}

#[tauri::command]
fn upload_retry(
    root: State<'_, RecordingsRoot>,
    uploads: State<'_, Arc<uploads::Uploads>>,
    game: String,
    path: String,
) -> Result<(), String> {
    if !valid_id(&game) || path.contains("..") || path.contains('\\') {
        return Err("invalid upload".into());
    }
    if !root.0.get().cloud.enabled() {
        return Err("Set up cloud storage in Settings first".into());
    }
    uploads.retry(&game, &path);
    Ok(())
}

#[tauri::command]
fn uploads_set_paused(uploads: State<'_, Arc<uploads::Uploads>>, paused: bool) {
    uploads.set_paused(paused);
}

#[tauri::command]
fn uploads_clear_finished(uploads: State<'_, Arc<uploads::Uploads>>) {
    uploads.clear_finished();
}

#[tauri::command]
fn uploads_retry_failed(uploads: State<'_, Arc<uploads::Uploads>>) -> usize {
    uploads.retry_failed()
}

/// Delete files from cloud storage. `paths` are relative to the game folder
/// (`video.mp4`, `game.json`, `clips/<file>`); empty = the whole game folder.
#[tauri::command]
async fn delete_cloud(
    app: tauri::AppHandle,
    root: State<'_, RecordingsRoot>,
    uploads: State<'_, Arc<uploads::Uploads>>,
    id: String,
    paths: Vec<String>,
) -> Result<(), String> {
    if !valid_id(&id) || paths.iter().any(|p| p.contains("..") || p.contains('\\')) {
        return Err("invalid cloud path".into());
    }
    // Don't race an upload or download of the same files.
    let downloads = app.try_state::<uploads::Downloads>();
    for path in &paths {
        uploads.stop(&id, path);
        if let Some(d) = &downloads {
            d.0.stop(&id, path);
        }
    }
    if paths.is_empty() && uploads.is_pending(&id) {
        return Err("Stop this game's uploads first".into());
    }
    uploads::delete_remote(&root.0, &id, &paths).await.map_err(|e| format!("{e:#}"))?;
    uploads.forget(&id, &paths);
    Ok(())
}

/// Queue a download of a backed-up file (`video.mp4`, `clips/<file>`) back to this PC.
#[tauri::command]
fn download_cloud(
    root: State<'_, RecordingsRoot>,
    downloads: State<'_, uploads::Downloads>,
    id: String,
    path: String,
) -> Result<(), String> {
    if !valid_id(&id) || path.contains("..") || path.contains('\\') {
        return Err("invalid cloud path".into());
    }
    if !root.0.get().cloud.enabled() {
        return Err("Set up cloud storage in Settings first".into());
    }
    let record = load_record(&root.path(), &id)?;
    if !record.uploaded.iter().any(|u| u.path == path) {
        return Err("this file is not in the cloud".into());
    }
    downloads.0.enqueue_download(&id, &path);
    Ok(())
}

#[tauri::command]
fn download_statuses(downloads: State<'_, uploads::Downloads>) -> Vec<uploads::UploadStatus> {
    downloads.0.statuses()
}

#[tauri::command]
fn download_queue(downloads: State<'_, uploads::Downloads>) -> uploads::QueueView {
    downloads.0.view()
}

#[tauri::command]
fn download_stop(downloads: State<'_, uploads::Downloads>, game: String, path: String) {
    downloads.0.stop(&game, &path);
}

#[tauri::command]
fn downloads_set_paused(downloads: State<'_, uploads::Downloads>, paused: bool) {
    downloads.0.set_paused(paused);
}

#[tauri::command]
fn downloads_clear_finished(downloads: State<'_, uploads::Downloads>) {
    downloads.0.clear_finished();
}

#[tauri::command]
fn downloads_retry_failed(downloads: State<'_, uploads::Downloads>) -> usize {
    downloads.0.retry_failed()
}

/// Store the app password / secret key in the Windows Credential Manager.
/// An empty secret removes it.
#[tauri::command]
fn set_cloud_secret(provider: cloud::CloudProvider, secret: String) -> Result<(), String> {
    cloud::set_secret(provider, &secret).map_err(|e| format!("{e:#}"))
}

#[tauri::command]
fn has_cloud_secret(provider: cloud::CloudProvider) -> bool {
    cloud::get_secret(provider).is_some()
}

/// Try the given (possibly unsaved) cloud settings with the stored secret.
#[tauri::command]
async fn test_cloud(cloud: cloud::CloudSettings) -> Result<String, String> {
    let target = cloud::CloudTarget::from_settings(&cloud).map_err(|e| format!("{e:#}"))?;
    target.test().await.map_err(|e| format!("{e:#}"))
}

#[tauri::command]
async fn delete_clip(root: State<'_, RecordingsRoot>, id: String, file: String) -> Result<(), String> {
    if !valid_id(&id) {
        return Err("invalid game id".into());
    }
    let root = root.path();
    blocking(move || clips::delete_clip(&root, &id, &file)).await
}

#[tauri::command]
fn get_settings(root: State<'_, RecordingsRoot>) -> settings::Settings {
    root.0.get()
}

/// Validate, persist and apply new settings. Returns the saved settings.
#[tauri::command]
async fn save_settings(
    app: tauri::AppHandle,
    root: State<'_, RecordingsRoot>,
    recorder: State<'_, SharedRecorder>,
    settings: settings::Settings,
) -> Result<settings::Settings, String> {
    let store = root.0.clone();
    let recorder = recorder.inner().clone();
    let saved = settings.clone();
    settings.validate().map_err(|e| format!("{e:#}"))?;

    // Hotkey/autostart first: if the hotkey is taken, nothing gets saved.
    if let Err(e) = desktop::apply_hotkey(&app, &settings) {
        let _ = desktop::apply_hotkey(&app, &store.get());
        return Err(format!("{e:#}"));
    }
    desktop::apply_autostart(&app, settings.launch_at_startup)
        .map_err(|e| format!("could not change launch at startup: {e:#}"))?;

    blocking(move || {
        settings.validate()?;
        std::fs::create_dir_all(&settings.recordings_dir)?;
        app.asset_protocol_scope()
            .allow_directory(&settings.recordings_dir, true)?;
        store.save(settings.clone())?;
        recorder.lock().unwrap().set_config(settings.recorder_config());
        if let Some(uploads) = app.try_state::<Arc<uploads::Uploads>>() {
            uploads.set_limit_mbps(settings.cloud.max_upload_mbps);
        }
        if let Some(downloads) = app.try_state::<uploads::Downloads>() {
            downloads.0.set_limit_mbps(settings.cloud.max_download_mbps);
        }
        // A lower cap or new cleanup rule may require cleanup right away.
        let keep = |game: &str| {
            app.try_state::<Arc<uploads::Uploads>>().is_some_and(|u| u.is_pending(game))
        };
        let removed = storage::enforce(&settings.recordings_dir, &settings.storage, &keep)?;
        if !removed.is_empty() {
            use tauri::Emitter;
            let _ = app.emit(watcher::EVT_STORAGE_CHANGED, &removed);
        }
        Ok(())
    })
    .await?;
    Ok(saved)
}

#[tauri::command]
async fn storage_usage(root: State<'_, RecordingsRoot>) -> Result<storage::StorageUsage, String> {
    let store = root.0.clone();
    blocking(move || {
        let s = store.get();
        Ok(storage::usage(&s.recordings_dir, s.storage.cap_bytes()))
    })
    .await
}

#[tauri::command]
async fn set_favorite(root: State<'_, RecordingsRoot>, id: String, favorite: bool) -> Result<(), String> {
    if !valid_id(&id) {
        return Err("invalid game id".into());
    }
    let root = root.path();
    blocking(move || storage::set_favorite(&root, &id, favorite)).await
}

/// Delete only the full recording of a game (keeps clips and stats).
#[tauri::command]
async fn delete_recording(root: State<'_, RecordingsRoot>, id: String) -> Result<(), String> {
    if !valid_id(&id) {
        return Err("invalid game id".into());
    }
    let root = root.path();
    blocking(move || storage::delete_recording(&root, &id)).await
}

/// Delete a game entirely, including its clips.
#[tauri::command]
async fn delete_game(root: State<'_, RecordingsRoot>, id: String) -> Result<(), String> {
    let root = root.path();
    blocking(move || storage::delete_game(&root, &id)).await
}

/// A game id and a plain clip file name (nothing outside the clip folder).
fn valid_clip(id: &str, file: &str) -> Result<(), String> {
    if !valid_id(id) || file.is_empty() || file.contains(['/', '\\']) || file.contains("..") {
        return Err("invalid clip".into());
    }
    Ok(())
}

/// Resolve a clip file, refusing anything outside the game's clip folder.
fn clip_file(root: &std::path::Path, id: &str, file: &str) -> Result<PathBuf, String> {
    valid_clip(id, file)?;
    let path = clips::clips_dir(root, id).join(file);
    path.is_file().then_some(path).ok_or_else(|| "clip file not found".into())
}

/// Open a clip in the default video player.
#[tauri::command]
fn open_clip(root: State<'_, RecordingsRoot>, id: String, file: String) -> Result<(), String> {
    let path = clip_file(&root.path(), &id, &file)?;
    tauri_plugin_opener::open_path(path, None::<&str>).map_err(|e| e.to_string())
}

const MAX_NOTES: usize = 10_000;
const MAX_MARKERS: usize = 500;
const MAX_MARKER_TEXT: usize = 500;

/// Save a game's notes and markers (replacing both).
#[tauri::command]
async fn save_notes(
    root: State<'_, RecordingsRoot>,
    id: String,
    notes: String,
    mut markers: Vec<session::Marker>,
) -> Result<(), String> {
    if !valid_id(&id) {
        return Err("invalid game id".into());
    }
    if notes.chars().count() > MAX_NOTES
        || markers.len() > MAX_MARKERS
        || markers.iter().any(|m| m.text.chars().count() > MAX_MARKER_TEXT || !m.time.is_finite() || m.time < 0.0)
    {
        return Err("notes are too long".into());
    }
    markers.sort_by(|a, b| a.time.total_cmp(&b.time));
    let root = root.path();
    blocking(move || {
        clips::update_record(&root, &id, |r| {
            r.notes = notes;
            r.markers = markers;
            Ok(())
        })
    })
    .await
}

/// Join clips (in order) into a new montage video.
#[tauri::command]
async fn make_montage(
    root: State<'_, RecordingsRoot>,
    ffmpeg: State<'_, FfmpegState>,
    parts: Vec<montage::Part>,
    title: String,
    fade: bool,
) -> Result<montage::Montage, String> {
    let ffmpeg = ffmpeg.get()?;
    let settings = root.0.get();
    blocking(move || montage::create(&ffmpeg, &settings.recordings_dir, &settings.video, &parts, &title, fade)).await
}

#[tauri::command]
async fn list_montages(root: State<'_, RecordingsRoot>) -> Result<Vec<montage::Montage>, String> {
    let root = root.path();
    blocking(move || Ok(montage::list(&root))).await
}

#[tauri::command]
async fn delete_montage(root: State<'_, RecordingsRoot>, file: String) -> Result<(), String> {
    let root = root.path();
    blocking(move || montage::delete(&root, &file)).await
}

/// `action`: "open" (default player), "reveal" (Explorer) or "copy" (clipboard).
#[tauri::command]
fn montage_action(root: State<'_, RecordingsRoot>, file: String, action: String) -> Result<(), String> {
    let path = montage::file_path(&root.path(), &file).map_err(|e| format!("{e:#}"))?;
    match action.as_str() {
        "open" => tauri_plugin_opener::open_path(path, None::<&str>).map_err(|e| e.to_string()),
        "reveal" => tauri_plugin_opener::reveal_item_in_dir(path).map_err(|e| e.to_string()),
        "copy" => copy_file_to_clipboard(&path),
        _ => Err("unknown action".into()),
    }
}

/// Preview image of a clip; `None` when there's nothing to grab from.
#[tauri::command]
async fn thumbnail(
    root: State<'_, RecordingsRoot>,
    ffmpeg: State<'_, FfmpegState>,
    id: String,
    clip: String,
) -> Result<Option<String>, String> {
    if !valid_id(&id) || clip.contains(['/', '\\']) || clip.contains("..") {
        return Err("invalid thumbnail request".into());
    }
    let (root, ffmpeg) = (root.path(), ffmpeg.0.clone());
    blocking(move || {
        let Some(ffmpeg) = ffmpeg else { return Ok(None) };
        let record = load_record(&root, &id).map_err(anyhow::Error::msg)?;
        let path = thumbs::thumbnail(&ffmpeg, &root, &record, &clip)?;
        Ok(path.map(|p| p.display().to_string()))
    })
    .await
}

/// Show a clip (or the game folder when `file` is empty) in Explorer.
#[tauri::command]
fn reveal_clip(root: State<'_, RecordingsRoot>, id: String, file: String) -> Result<(), String> {
    let path = if file.is_empty() {
        if !valid_id(&id) {
            return Err("invalid game id".into());
        }
        root.path().join(&id)
    } else {
        clip_file(&root.path(), &id, &file)?
    };
    tauri_plugin_opener::reveal_item_in_dir(path).map_err(|e| e.to_string())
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
        // Must be first: a second launch just focuses the running instance
        // (two instances would both record).
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            desktop::show_main_window(app);
        }))
        .plugin(
            tauri_plugin_log::Builder::new()
                .level(log::LevelFilter::Info)
                .max_file_size(4_000_000)
                .rotation_strategy(tauri_plugin_log::RotationStrategy::KeepSome(3))
                .build(),
        )
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init())
        .plugin(tauri_plugin_autostart::init(
            tauri_plugin_autostart::MacosLauncher::LaunchAgent,
            Some(vec![desktop::MINIMIZED_ARG]),
        ))
        .manage(SharedStatus::default())
        .setup(|app| {
            let store = Arc::new(settings::SettingsStore::load(
                app.path().app_config_dir()?.join("settings.json"),
            ));
            let config = store.get();
            let root = config.recordings_dir.clone();
            std::fs::create_dir_all(&root)?;
            app.manage(RecordingsRoot(store.clone()));
            // Videos play through the local video server; the asset protocol
            // stays as a fallback.
            app.asset_protocol_scope().allow_directory(&root, true)?;
            let media = tauri::async_runtime::block_on(media_server::start(store.clone()));
            app.manage(media_server::MediaBase(
                media.inspect_err(|e| log::error!("video server failed to start: {e:#}")).ok(),
            ));

            // Apply the storage limit and cleanup rules now and every hour
            // (rules go by age, so they apply even without new games).
            let cleanup_app = app.handle().clone();
            let cleanup_store = store.clone();
            tauri::async_runtime::spawn(async move {
                // Short first wait, so the upload queue is loaded and its games kept.
                let mut wait = Duration::from_secs(20);
                loop {
                    tokio::time::sleep(wait).await;
                    wait = Duration::from_secs(60 * 60);
                    let (app, settings) = (cleanup_app.clone(), cleanup_store.get());
                    let _ = tauri::async_runtime::spawn_blocking(move || {
                        let keep = |game: &str| {
                            app.try_state::<Arc<uploads::Uploads>>().is_some_and(|u| u.is_pending(game))
                        };
                        match storage::enforce(&settings.recordings_dir, &settings.storage, &keep) {
                            Ok(removed) if !removed.is_empty() => {
                                use tauri::Emitter;
                                let _ = app.emit(watcher::EVT_STORAGE_CHANGED, &removed);
                            }
                            Ok(_) => {}
                            Err(e) => log::warn!("storage cleanup failed: {e:#}"),
                        }
                    })
                    .await;
                }
            });

            let recorder: Box<dyn Recorder> =
                match obs_recorder::ObsRecorder::new(config.recorder_config()) {
                    Ok(r) => Box::new(r),
                    Err(e) => {
                        log::error!("OBS unavailable, games will be tracked without video: {e:#}");
                        Box::new(recorder::NoopRecorder::default())
                    }
                };
            let recorder: SharedRecorder = Arc::new(Mutex::new(recorder));
            app.manage(recorder.clone());
            let ffmpeg = ffmpeg::Ffmpeg::locate().map(Arc::new);
            if ffmpeg.is_none() {
                log::error!("ffmpeg.exe not found next to the executable; clips are disabled");
            }
            app.manage(FfmpegState(ffmpeg.clone()));
            if let Some(ffmpeg) = &ffmpeg {
                finalize::spawn_backlog(app.handle().clone(), ffmpeg.clone(), store.clone());
            }
            let queue_file = app.path().app_data_dir()?.join("upload-queue.json");
            if let Some(dir) = queue_file.parent() {
                std::fs::create_dir_all(dir)?;
            }
            let download_file = queue_file.with_file_name("download-queue.json");
            app.manage(uploads::Uploads::start(app.handle().clone(), store.clone(), queue_file, uploads::Direction::Upload));
            app.manage(uploads::Downloads(uploads::Uploads::start(
                app.handle().clone(),
                store.clone(),
                download_file,
                uploads::Direction::Download,
            )));

            update_check::spawn(app.handle().clone(), store.clone());
            patch::spawn(app.handle().clone(), store.clone());
            if let Some(ffmpeg) = &ffmpeg {
                shrink::spawn(app.handle().clone(), store.clone(), ffmpeg.clone());
            }
            let (tx, rx) = tokio::sync::mpsc::unbounded_channel();
            app.manage(desktop::WatcherChannel(tx));
            let hotkeys = hotkeys::Hotkeys::default();
            hotkeys.spawn(app.handle().clone());
            app.manage(hotkeys);
            let watcher = Watcher::new(app.handle().clone(), recorder, ffmpeg, store, rx)?;
            tauri::async_runtime::spawn(watcher.run());

            desktop::setup_tray(app.handle())?;
            if let Err(e) = desktop::apply_hotkey(app.handle(), &config) {
                log::warn!("{e:#}");
            }
            if let Err(e) = desktop::apply_autostart(app.handle(), config.launch_at_startup) {
                log::warn!("autostart: {e:#}");
            }
            // Autostart launches straight to the tray.
            if !std::env::args().any(|a| a == desktop::MINIMIZED_ARG) {
                desktop::show_main_window(app.handle());
            }
            Ok(())
        })
        // Closing the window keeps Hazuki recording in the tray; quit from the tray menu.
        .on_window_event(|window, event| {
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                api.prevent_close();
                let _ = window.hide();
            }
        })
        .invoke_handler(tauri::generate_handler![
            media_base,
            get_status,
            recordings_root,
            list_games,
            list_clips,
            thumbnail,
            save_notes,
            make_montage,
            list_montages,
            delete_montage,
            montage_action,
            get_game,
            pending_update,
            changelog,
            release_notes,
            audio_input_devices,
            audio_track,
            generate_clips,
            export_clip,
            delete_clip,
            open_clip,
            reveal_clip,
            get_settings,
            save_settings,
            storage_usage,
            set_favorite,
            delete_recording,
            delete_game,
            upload_recording,
            upload_clip,
            upload_statuses,
            upload_queue,
            upload_stop,
            upload_retry,
            uploads_set_paused,
            uploads_clear_finished,
            uploads_retry_failed,
            delete_cloud,
            download_cloud,
            save_image,
            export_settings,
            read_settings_file,
            download_statuses,
            download_queue,
            download_stop,
            downloads_set_paused,
            downloads_clear_finished,
            downloads_retry_failed,
            set_cloud_secret,
            has_cloud_secret,
            test_cloud,
            game_stats,
            share_clip,
            trim_clip,
            rename_clip,
            gif_clip,
            copy_clip,
            open_log_folder,
            report_problem
        ])
        .build(tauri::generate_context!())
        .expect("error while building tauri application")
        .run(|app, event| {
            if let tauri::RunEvent::Exit = event {
                // Finalize an in-progress recording so the file stays playable.
                if let Some(recorder) = app.try_state::<SharedRecorder>()
                    && let Ok(mut rec) = recorder.lock()
                    && rec.is_recording()
                {
                    log::info!("quitting during a recording; finalizing video");
                    let _ = rec.stop();
                }
            }
        });
}
