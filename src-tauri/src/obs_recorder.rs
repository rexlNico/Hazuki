//! libobs-backed recorder.
//!
//! One OBS context lives for the whole app. Sources are only created while a
//! game is being recorded, so the microphone is not held open between games.
//!
//! Audio layout (OBS mixes → file tracks):
//! - track 1 (mix 0): everything combined, what a normal player plays
//! - track 2 (mix 1): game audio
//! - track 3 (mix 2): microphone
//! - track 4 (mix 3): Discord

use std::path::{Path, PathBuf};

use anyhow::{Context, Result};
use libobs_simple::output::simple::ObsContextSimpleExt;
use libobs_simple::sources::windows::{
    GameCaptureSourceBuilder, ObsGameCaptureMode, ObsWindowPriority,
};
use libobs_wrapper::{
    context::ObsContext,
    data::{
        ObsData,
        audio::{AudioEncoderSlot, AudioMixIndex, AudioMixMask},
        output::{ObsOutputRef, ObsOutputTrait},
        video::ObsVideoInfoBuilder,
    },
    encoders::ObsVideoEncoderType,
    scenes::{ObsSceneRef, SceneItemTrait},
    sources::{ObsSourceAudioExt, ObsSourceBuilder, ObsSourceRef},
    utils::{ObsPath, StartupInfo},
};

use crate::recorder::Recorder;

/// OBS window match string: `title:class:exe`.
const LEAGUE_WINDOW: &str = "League of Legends (TM) Client:RiotWindowClass:League of Legends.exe";
const DISCORD_WINDOW: &str = "Discord:Chrome_WidgetWin_1:Discord.exe";

const SRC_APP_AUDIO: &str = "wasapi_process_output_capture";
const SRC_MIC: &str = "wasapi_input_capture";

/// `WINDOW_PRIORITY_EXE`: match the executable, ignoring title/class changes.
const PRIORITY_EXE: i64 = 2;

pub const VIDEO_FILE: &str = "video.mp4";

#[derive(Debug, Clone, PartialEq)]
pub struct RecorderConfig {
    pub width: u32,
    pub height: u32,
    pub fps: u32,
    pub video_bitrate_kbps: u32,
    pub audio_bitrate_kbps: u32,
    pub record_mic: bool,
    /// Endpoint id or `default`.
    pub mic_device: String,
    pub record_discord: bool,
}

impl Default for RecorderConfig {
    fn default() -> Self {
        Self {
            width: 1920,
            height: 1080,
            fps: 60,
            video_bitrate_kbps: 12_000,
            audio_bitrate_kbps: 160,
            record_mic: true,
            mic_device: crate::audio_devices::DEFAULT_DEVICE.into(),
            record_discord: true,
        }
    }
}

const X264: &str = "obs_x264";

/// Rank hardware encoders: a discrete NVIDIA GPU is the usual best choice,
/// and on hybrid laptops/desktops AMF/QSV often sit on the integrated GPU.
fn encoder_rank(id: &str) -> u8 {
    let id = id.to_ascii_lowercase();
    match () {
        _ if id.contains("nvenc") => 0,
        _ if id.contains("amf") => 1,
        _ if id.contains("qsv") => 2,
        _ => 3,
    }
}

fn video_info(config: &RecorderConfig) -> libobs_wrapper::data::video::ObsVideoInfo {
    ObsVideoInfoBuilder::new()
        .base_width(config.width)
        .base_height(config.height)
        .output_width(config.width)
        .output_height(config.height)
        .fps_num(config.fps)
        .fps_den(1)
        .build()
}

struct Active {
    output: ObsOutputRef,
}

pub struct ObsRecorder {
    context: ObsContext,
    scene: ObsSceneRef,
    config: RecorderConfig,
    /// Settings change waiting to be applied at the next start.
    pending: Option<RecorderConfig>,
    active: Option<Active>,
    /// Encoder that last started successfully; tried first next time.
    working_encoder: Option<String>,
    attempt: u32,
}

impl ObsRecorder {
    pub fn new(config: RecorderConfig) -> Result<Self> {
        let video = video_info(&config);
        // OBS plugins write runtime config (e.g. win-capture compatibility data);
        // keep it out of the working directory.
        let config_dir = dirs::data_local_dir()
            .unwrap_or_else(std::env::temp_dir)
            .join("Hazuki")
            .join("obs");
        std::fs::create_dir_all(&config_dir)?;
        let mut context = StartupInfo::new()
            .set_module_config_path(ObsPath::new(config_dir.to_string_lossy().as_ref()))
            .set_video_info(video)
            .start()
            .context("failed to start OBS")?;
        log::info!("OBS {} started", context.get_version().unwrap_or_default());

        let scene = context.scene("hazuki", Some(0))?;
        Ok(Self {
            context,
            scene,
            config,
            pending: None,
            active: None,
            working_encoder: None,
            attempt: 0,
        })
    }

    /// H.264 encoders to try, best first, ending with x264 (always available).
    fn encoder_candidates(&self) -> Result<Vec<String>> {
        let caps = self.context.capabilities()?;
        let mut ids: Vec<String> = caps
            .select_video_encoder()
            .codec("h264")
            .require_hardware()
            .matches()
            .into_iter()
            .filter(|e| !e.is_deprecated() && !e.is_internal())
            .map(|e| e.id().to_string())
            .collect();
        ids.sort_by_key(|id| encoder_rank(id));
        ids.dedup();
        ids.push(X264.to_string());
        if let Some(working) = &self.working_encoder {
            ids.retain(|id| id != working);
            ids.insert(0, working.clone());
        }
        Ok(ids)
    }

    fn start_output(&mut self, path: &Path, encoder: &str) -> Result<ObsOutputRef> {
        self.attempt += 1;
        let mut builder = self
            .context
            .simple_output_builder(
                format!("hazuki-recording-{}", self.attempt),
                ObsPath::new(path.to_string_lossy().as_ref()),
            )
            .explicit_video_encoder(ObsVideoEncoderType::from(encoder))
            .video_bitrate(self.config.video_bitrate_kbps)
            .audio_bitrate(self.config.audio_bitrate_kbps)
            .audio_track(Self::mix(1)?, AudioEncoderSlot::new(1)?);
        if self.config.record_mic {
            builder = builder.audio_track(Self::mix(2)?, AudioEncoderSlot::new(2)?);
        }
        if self.config.record_discord {
            builder = builder.audio_track(Self::mix(3)?, AudioEncoderSlot::new(3)?);
        }
        let output = builder.build()?;
        output.start()?;
        Ok(output)
    }

    fn mix(i: usize) -> Result<AudioMixIndex> {
        Ok(AudioMixIndex::new(i)?)
    }

    /// Route a source to the combined mix 0 and its own dedicated mix.
    fn route(source: &ObsSourceRef, own_mix: usize) -> Result<()> {
        source.set_audio_mixes(
            AudioMixMask::empty()
                .with_mix(Self::mix(0)?)
                .with_mix(Self::mix(own_mix)?),
        )?;
        Ok(())
    }

    fn create_source(&self, type_id: &str, name: &str, settings: &[(&str, Setting)]) -> Result<ObsSourceRef> {
        let source_type = self
            .context
            .source_type(type_id)?
            .with_context(|| format!("OBS source type '{type_id}' not available"))?;
        let mut data = ObsData::new(self.context.runtime().clone())?;
        let mut updater = data.bulk_update();
        for (key, value) in settings {
            match value {
                Setting::Str(s) => updater.set_string_ref(*key, *s),
                Setting::Int(i) => updater.set_int_ref(*key, *i),
            }
        }
        updater.apply()?;
        Ok(self.context.create_source(&source_type, name, Some(data))?)
    }

    fn build_scene(&mut self) -> Result<()> {
        self.scene.clear()?;

        let item = self
            .context
            .source_builder::<GameCaptureSourceBuilder, _>("league-video")?
            .set_capture_mode(ObsGameCaptureMode::CaptureSpecificWindow)
            .set_window_raw(LEAGUE_WINDOW.to_string())
            .set_priority(ObsWindowPriority::Executable)
            .set_capture_cursor(true)
            .add_to_scene(&mut self.scene)?;
        item.fit_source_to_screen()?;

        let window_settings = |window| [("window", Setting::Str(window)), ("priority", Setting::Int(PRIORITY_EXE))];

        let game_audio = self.create_source(SRC_APP_AUDIO, "league-audio", &window_settings(LEAGUE_WINDOW))?;
        Self::route(&game_audio, 1)?;
        self.scene.add(game_audio)?;

        if self.config.record_mic {
            // Checked at each start: a chosen device may have been unplugged since.
            let device = crate::audio_devices::resolve(&self.config.mic_device);
            match self.create_source(SRC_MIC, "microphone", &[("device_id", Setting::Str(&device))]) {
                Ok(mic) => {
                    Self::route(&mic, 2)?;
                    self.scene.add(mic)?;
                }
                Err(e) => log::warn!("microphone capture unavailable: {e:#}"),
            }
        }

        if self.config.record_discord {
            match self.create_source(SRC_APP_AUDIO, "discord-audio", &window_settings(DISCORD_WINDOW)) {
                Ok(discord) => {
                    Self::route(&discord, 3)?;
                    self.scene.add(discord)?;
                }
                Err(e) => log::warn!("Discord capture unavailable: {e:#}"),
            }
        }
        Ok(())
    }
}

enum Setting<'a> {
    Str(&'a str),
    Int(i64),
}

impl Recorder for ObsRecorder {
    fn start(&mut self, dir: &Path) -> Result<PathBuf> {
        if self.active.is_some() {
            self.stop()?;
        }
        if let Some(new) = self.pending.take() {
            let video_changed = (new.width, new.height, new.fps)
                != (self.config.width, self.config.height, self.config.fps);
            if video_changed {
                match self.context.reset_video(video_info(&new)) {
                    Ok(()) => log::info!("video reset to {}x{}@{}", new.width, new.height, new.fps),
                    Err(e) => log::error!("failed to apply new video settings: {e}"),
                }
            }
            self.config = new;
        }
        self.build_scene()?;

        let path = dir.join(VIDEO_FILE);
        let mut last_err = None;
        for encoder in self.encoder_candidates()? {
            match self.start_output(&path, &encoder) {
                Ok(output) => {
                    log::info!("recording started with {encoder} -> {}", path.display());
                    self.working_encoder = Some(encoder);
                    self.active = Some(Active { output });
                    return Ok(path);
                }
                Err(e) => {
                    log::warn!("encoder {encoder} failed: {e:#}");
                    last_err = Some(e);
                }
            }
        }
        let _ = self.scene.clear();
        Err(last_err.unwrap_or_else(|| anyhow::anyhow!("no video encoder available")))
    }

    fn stop(&mut self) -> Result<()> {
        let Some(active) = self.active.take() else {
            return Ok(());
        };
        let result = active.output.stop();
        // Release capture sources (frees the microphone, unhooks the game).
        if let Err(e) = self.scene.clear() {
            log::warn!("failed to clear scene: {e:#}");
        }
        result?;
        log::info!("recording stopped");
        Ok(())
    }

    fn is_recording(&self) -> bool {
        self.active.is_some()
    }

    fn set_config(&mut self, config: RecorderConfig) {
        if config != self.config {
            self.pending = Some(config);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn prefers_nvenc_then_amf_then_qsv() {
        let mut ids = vec!["obs_qsv11_v2", "h264_texture_amf", "obs_nvenc_h264_tex", "other"];
        ids.sort_by_key(|id| encoder_rank(id));
        assert_eq!(ids, ["obs_nvenc_h264_tex", "h264_texture_amf", "obs_qsv11_v2", "other"]);
    }
}
