//! User settings, persisted as JSON in the app config directory.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::RwLock;

use anyhow::{Result, bail};
use serde::{Deserialize, Serialize};

use crate::obs_recorder::RecorderConfig;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct VideoSettings {
    pub width: u32,
    pub height: u32,
    pub fps: u32,
    pub bitrate_kbps: u32,
    /// Start recording when the game clock starts instead of at the loading screen.
    pub skip_loading_screen: bool,
}

impl Default for VideoSettings {
    fn default() -> Self {
        Self { width: 1920, height: 1080, fps: 60, bitrate_kbps: 12_000, skip_loading_screen: true }
    }
}

const MAX_TRACK_NAME: usize = 40;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct AudioSettings {
    pub record_mic: bool,
    pub record_discord: bool,
    /// Microphone endpoint id, or `default` for the Windows default device.
    pub mic_device: String,
    /// Custom names for the audio tracks (`all`, `game`, `mic`, `discord`).
    pub track_names: BTreeMap<String, String>,
}

impl AudioSettings {
    /// Separate tracks a new recording gets, in file order after the combined
    /// track (must match `ObsRecorder::start_output`).
    pub fn tracks(&self) -> Vec<String> {
        let mut tracks = vec!["game".to_string()];
        if self.record_mic {
            tracks.push("mic".into());
        }
        if self.record_discord {
            tracks.push("discord".into());
        }
        tracks
    }
}

impl Default for AudioSettings {
    fn default() -> Self {
        Self {
            record_mic: true,
            record_discord: true,
            mic_device: crate::audio_devices::DEFAULT_DEVICE.into(),
            track_names: BTreeMap::new(),
        }
    }
}

/// Which kinds of games get recorded.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct ModeSettings {
    pub ranked: bool,
    pub normal: bool,
    pub aram: bool,
    pub arena: bool,
    pub coop: bool,
    pub practice: bool,
    pub custom: bool,
    /// Rotating modes (URF, One for All, ...) and anything unrecognised.
    pub other: bool,
}

impl Default for ModeSettings {
    fn default() -> Self {
        Self {
            ranked: true,
            normal: true,
            aram: true,
            arena: true,
            coop: true,
            practice: true,
            custom: true,
            other: true,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Mode {
    Ranked,
    Normal,
    Aram,
    Arena,
    Coop,
    Practice,
    Custom,
    Other,
}

/// Classify a game from its queue id and game mode.
pub fn mode_of(queue_id: Option<i64>, game_mode: Option<&str>) -> Mode {
    match game_mode {
        Some("PRACTICETOOL") => return Mode::Practice,
        Some("ARAM") => return Mode::Aram,
        Some("CHERRY") => return Mode::Arena,
        _ => {}
    }
    match queue_id {
        Some(420 | 440 | 710) => Mode::Ranked,
        Some(400 | 430 | 480 | 490) => Mode::Normal,
        Some(100 | 450 | 2400) => Mode::Aram,
        Some(1700 | 1710) => Mode::Arena,
        Some(830 | 840 | 850 | 870 | 880 | 890) => Mode::Coop,
        Some(3140) => Mode::Practice,
        None | Some(-1 | 0) => Mode::Custom,
        Some(_) => Mode::Other,
    }
}

impl Mode {
    /// Key used in settings (`ranked`, `aram`, ...).
    pub fn key(self) -> &'static str {
        match self {
            Mode::Ranked => "ranked",
            Mode::Normal => "normal",
            Mode::Aram => "aram",
            Mode::Arena => "arena",
            Mode::Coop => "coop",
            Mode::Practice => "practice",
            Mode::Custom => "custom",
            Mode::Other => "other",
        }
    }
}

impl ModeSettings {
    pub fn records(&self, mode: Mode) -> bool {
        match mode {
            Mode::Ranked => self.ranked,
            Mode::Normal => self.normal,
            Mode::Aram => self.aram,
            Mode::Arena => self.arena,
            Mode::Coop => self.coop,
            Mode::Practice => self.practice,
            Mode::Custom => self.custom,
            Mode::Other => self.other,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct StorageSettings {
    /// Cap for full recordings in GB; 0 = unlimited. Clips don't count.
    pub max_recordings_gb: f64,
    /// Re-encode recordings older than this many days to a smaller size
    /// (720p, 30 fps); 0 = off. Favourites are left alone.
    pub shrink_after_days: u32,
    /// Delete recordings of some kinds of games after a number of days.
    pub cleanup: CleanupRules,
}

impl Default for StorageSettings {
    fn default() -> Self {
        Self { max_recordings_gb: 100.0, shrink_after_days: 0, cleanup: CleanupRules::default() }
    }
}

/// Age limits for recordings by kind of game. Only the video is deleted;
/// game data and clips stay, and favourites are never touched.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct CleanupRules {
    /// Days to keep recordings, by mode key (`ranked`, `aram`, ...). A
    /// missing mode or 0 keeps them.
    pub days: BTreeMap<String, u32>,
    /// Keep games that have clips, markers or notes.
    pub keep_marked: bool,
}

impl Default for CleanupRules {
    fn default() -> Self {
        Self { days: BTreeMap::new(), keep_marked: true }
    }
}

impl CleanupRules {
    /// Days to keep recordings of `mode`, if limited.
    pub fn days_for(&self, mode: Mode) -> Option<u32> {
        self.days.get(mode.key()).copied().filter(|d| *d > 0)
    }

    pub fn any(&self) -> bool {
        self.days.values().any(|d| *d > 0)
    }
}

impl StorageSettings {
    pub fn cap_bytes(&self) -> Option<u64> {
        (self.max_recordings_gb > 0.0).then(|| (self.max_recordings_gb * 1024f64.powi(3)) as u64)
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct HotkeySettings {
    pub enabled: bool,
    /// e.g. `Alt+F8`.
    pub shortcut: String,
    /// How many seconds before the key press to keep.
    pub seconds: u32,
    /// Drops a marker (a note to fill in later) at the current moment; empty = off.
    pub marker_shortcut: String,
    /// Play a short sound when a hotkey saves a clip or marker.
    pub sound: bool,
}

impl Default for HotkeySettings {
    fn default() -> Self {
        Self { enabled: true, shortcut: "Alt+F8".into(), seconds: 30, marker_shortcut: "Alt+F9".into(), sound: true }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct Settings {
    pub recordings_dir: PathBuf,
    pub video: VideoSettings,
    pub audio: AudioSettings,
    pub modes: ModeSettings,
    pub storage: StorageSettings,
    pub hotkey: HotkeySettings,
    pub notifications: bool,
    /// Problems (recording failed, low disk space, missing video), shown
    /// even with the other notifications off.
    pub warnings: bool,
    pub launch_at_startup: bool,
    /// Look for a new release at start and every few hours.
    pub auto_update_check: bool,
    pub cloud: crate::cloud::CloudSettings,
    /// Default filters of the Library and Stats tabs. Only the UI reads them.
    pub view_defaults: serde_json::Value,
}

impl Default for Settings {
    fn default() -> Self {
        Self {
            recordings_dir: crate::session::default_recordings_root(),
            video: VideoSettings::default(),
            audio: AudioSettings::default(),
            modes: ModeSettings::default(),
            storage: StorageSettings::default(),
            hotkey: HotkeySettings::default(),
            notifications: true,
            warnings: true,
            launch_at_startup: false,
            auto_update_check: true,
            cloud: crate::cloud::CloudSettings::default(),
            view_defaults: serde_json::Value::Object(Default::default()),
        }
    }
}

impl Settings {
    pub fn validate(&self) -> Result<()> {
        let v = &self.video;
        if !(640..=7680).contains(&v.width) || !(360..=4320).contains(&v.height) {
            bail!("unsupported resolution {}x{}", v.width, v.height);
        }
        if !(10..=240).contains(&v.fps) {
            bail!("unsupported frame rate {}", v.fps);
        }
        if !(1_000..=100_000).contains(&v.bitrate_kbps) {
            bail!("bitrate must be between 1 and 100 Mbps");
        }
        if self.storage.max_recordings_gb < 0.0 || !self.storage.max_recordings_gb.is_finite() {
            bail!("storage limit must be 0 (unlimited) or more");
        }
        if self.storage.shrink_after_days > 3650 {
            bail!("shrink age must be at most 3650 days");
        }
        if self.storage.cleanup.days.values().any(|d| *d > 3650) {
            bail!("cleanup age must be at most 3650 days");
        }
        if self.hotkey.enabled {
            crate::desktop::parse_shortcut(&self.hotkey.shortcut)?;
        }
        let marker = self.hotkey.marker_shortcut.trim();
        if !marker.is_empty() {
            let parsed = crate::desktop::parse_shortcut(marker)?;
            if self.hotkey.enabled && crate::desktop::parse_shortcut(&self.hotkey.shortcut)? == parsed {
                bail!("the marker hotkey must differ from the clip hotkey");
            }
        }
        if !(5..=300).contains(&self.hotkey.seconds) {
            bail!("hotkey clip length must be 5–300 seconds");
        }
        if self.audio.track_names.values().any(|n| n.chars().count() > MAX_TRACK_NAME) {
            bail!("audio track names can be at most {MAX_TRACK_NAME} characters");
        }
        self.cloud.validate()?;
        if !self.recordings_dir.is_absolute() {
            bail!("recordings folder must be an absolute path");
        }
        Ok(())
    }

    pub fn recorder_config(&self) -> RecorderConfig {
        RecorderConfig {
            width: self.video.width,
            height: self.video.height,
            fps: self.video.fps,
            video_bitrate_kbps: self.video.bitrate_kbps,
            audio_bitrate_kbps: 160,
            record_mic: self.audio.record_mic,
            mic_device: self.audio.mic_device.clone(),
            record_discord: self.audio.record_discord,
        }
    }
}

pub struct SettingsStore {
    path: PathBuf,
    current: RwLock<Settings>,
}

impl SettingsStore {
    /// Load from `path`, falling back to defaults if missing or unreadable.
    pub fn load(path: PathBuf) -> Self {
        let current = std::fs::read(&path)
            .ok()
            .and_then(|b| {
                serde_json::from_slice::<Settings>(&b)
                    .inspect_err(|e| log::warn!("ignoring invalid settings file: {e}"))
                    .ok()
            })
            .filter(|s| s.validate().is_ok())
            .unwrap_or_default();
        Self { path, current: RwLock::new(current) }
    }

    pub fn get(&self) -> Settings {
        self.current.read().unwrap().clone()
    }

    pub fn root(&self) -> PathBuf {
        self.current.read().unwrap().recordings_dir.clone()
    }

    pub fn save(&self, settings: Settings) -> Result<()> {
        settings.validate()?;
        write_atomic(&self.path, &serde_json::to_vec_pretty(&settings)?)?;
        *self.current.write().unwrap() = settings;
        Ok(())
    }
}

fn write_atomic(path: &Path, bytes: &[u8]) -> Result<()> {
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir)?;
    }
    let tmp = path.with_extension("json.tmp");
    std::fs::write(&tmp, bytes)?;
    std::fs::rename(tmp, path)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn classifies_modes() {
        assert_eq!(mode_of(Some(420), Some("CLASSIC")), Mode::Ranked);
        assert_eq!(mode_of(Some(710), Some("CLASSIC")), Mode::Ranked);
        assert_eq!(mode_of(Some(490), Some("CLASSIC")), Mode::Normal);
        assert_eq!(mode_of(Some(450), Some("ARAM")), Mode::Aram);
        assert_eq!(mode_of(Some(3140), Some("PRACTICETOOL")), Mode::Practice);
        assert_eq!(mode_of(Some(1700), Some("CHERRY")), Mode::Arena);
        assert_eq!(mode_of(Some(0), Some("CLASSIC")), Mode::Custom);
        assert_eq!(mode_of(Some(1900), Some("URF")), Mode::Other);
    }

    #[test]
    fn partial_settings_file_fills_defaults() {
        // Unknown keys (e.g. the removed `autoClips`) are ignored.
        let s: Settings = serde_json::from_str(r#"{"video": {"fps": 30}, "autoClips": false}"#).unwrap();
        assert_eq!(s.video.fps, 30);
        assert_eq!(s.video.width, 1920);
        assert!(s.modes.ranked);
    }

    #[test]
    fn rejects_bad_values() {
        let mut s = Settings::default();
        s.video.fps = 0;
        assert!(s.validate().is_err());
        let mut s = Settings::default();
        s.storage.max_recordings_gb = -1.0;
        assert!(s.validate().is_err());
    }

    #[test]
    fn zero_cap_means_unlimited() {
        let s = StorageSettings { max_recordings_gb: 0.0, ..Default::default() };
        assert_eq!(s.cap_bytes(), None);
        let s = StorageSettings { max_recordings_gb: 1.0, ..Default::default() };
        assert_eq!(s.cap_bytes(), Some(1 << 30));
    }
}
