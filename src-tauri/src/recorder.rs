//! Video recorder abstraction. The libobs implementation plugs in here; until
//! then [`NoopRecorder`] only logs, so detection can be tested end to end.

use std::path::{Path, PathBuf};

use std::sync::{Arc, Mutex};

use anyhow::Result;

/// Recorder shared between the game watcher and UI commands (e.g. test recording).
pub type SharedRecorder = Arc<Mutex<Box<dyn Recorder>>>;

pub trait Recorder: Send {
    /// Start recording into the game folder `dir`; returns the video file path.
    fn start(&mut self, dir: &Path) -> Result<PathBuf>;
    /// Stop recording and finalize the file.
    fn stop(&mut self) -> Result<()>;
    fn is_recording(&self) -> bool;
    /// New settings; applied from the next recording on.
    fn set_config(&mut self, _config: crate::obs_recorder::RecorderConfig) {}
}

#[derive(Default)]
pub struct NoopRecorder {
    recording: bool,
}

impl Recorder for NoopRecorder {
    fn start(&mut self, dir: &Path) -> Result<PathBuf> {
        log::info!("[noop recorder] start -> {}", dir.display());
        self.recording = true;
        Ok(dir.join("video.none"))
    }

    fn stop(&mut self) -> Result<()> {
        log::info!("[noop recorder] stop");
        self.recording = false;
        Ok(())
    }

    fn is_recording(&self) -> bool {
        self.recording
    }
}
