//! Video recorder abstraction. The libobs implementation plugs in here; until
//! then [`NoopRecorder`] only logs, so detection can be tested end to end.

use std::path::Path;

use anyhow::Result;

pub trait Recorder: Send {
    /// Start recording into `output` (file path without extension decided by the impl).
    fn start(&mut self, output: &Path) -> Result<()>;
    /// Stop recording and finalize the file.
    fn stop(&mut self) -> Result<()>;
    fn is_recording(&self) -> bool;
}

#[derive(Default)]
pub struct NoopRecorder {
    recording: bool,
}

impl Recorder for NoopRecorder {
    fn start(&mut self, output: &Path) -> Result<()> {
        log::info!("[noop recorder] start -> {}", output.display());
        self.recording = true;
        Ok(())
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
