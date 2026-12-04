//! Thin wrapper around the bundled `ffmpeg.exe` for cutting and exporting clips.

use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::OnceLock;

use anyhow::{Context, Result, bail};

/// H.264 encoders to probe, best first. Listed ≠ usable (e.g. NVENC is listed
/// on AMD machines), so each is test-encoded once before use.
const ENCODERS: &[&str] = &["h264_nvenc", "h264_amf", "h264_qsv", "libx264"];

/// Which audio to keep in an exported clip.
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum AudioChoice {
    /// Track 1: game + mic + Discord mixed.
    All,
    /// Track 2: game sound only (no voices).
    Game,
}

impl AudioChoice {
    fn stream(self) -> &'static str {
        match self {
            Self::All => "0:a:0",
            Self::Game => "0:a:1",
        }
    }
}

pub struct Ffmpeg {
    exe: PathBuf,
    encoder: OnceLock<&'static str>,
}

impl Ffmpeg {
    /// `ffmpeg.exe` next to the running executable.
    pub fn locate() -> Option<Self> {
        let exe = std::env::current_exe().ok()?.parent()?.join("ffmpeg.exe");
        exe.is_file().then(|| Self { exe, encoder: OnceLock::new() })
    }

    fn command(&self) -> Command {
        let mut cmd = Command::new(&self.exe);
        cmd.args(["-hide_banner", "-loglevel", "error", "-nostdin", "-y"]);
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            const CREATE_NO_WINDOW: u32 = 0x0800_0000;
            cmd.creation_flags(CREATE_NO_WINDOW);
        }
        cmd
    }

    fn run(&self, mut cmd: Command) -> Result<()> {
        let out = cmd.output().context("failed to run ffmpeg")?;
        if !out.status.success() {
            bail!("ffmpeg failed: {}", String::from_utf8_lossy(&out.stderr).trim());
        }
        Ok(())
    }

    /// Best working H.264 encoder on this machine (probed once).
    pub fn encoder(&self) -> &'static str {
        self.encoder.get_or_init(|| {
            let found = ENCODERS[..ENCODERS.len() - 1].iter().copied().find(|enc| {
                let mut cmd = self.command();
                cmd.args(["-f", "lavfi", "-i", "color=size=256x256:duration=0.2"])
                    .args(["-c:v", enc, "-f", "null", "-"]);
                self.run(cmd).is_ok()
            });
            let enc = found.unwrap_or("libx264");
            log::info!("ffmpeg export encoder: {enc}");
            enc
        })
    }

    /// Lossless, fast cut (stream copy). Starts at the keyframe at or before
    /// `start`, which is fine for clips with built-in lead-up.
    pub fn cut_copy(&self, input: &Path, start: f64, end: f64, output: &Path) -> Result<()> {
        let mut cmd = self.command();
        cmd.args(["-ss", &format!("{start:.3}")])
            .arg("-i")
            .arg(input)
            .args(["-t", &format!("{:.3}", end - start)])
            .args(["-map", "0", "-c", "copy", "-avoid_negative_ts", "make_zero"])
            .args(["-movflags", "+faststart"])
            .arg(output);
        self.run(cmd)
    }

    /// Frame-accurate re-encode with a single audio track, ready to share.
    pub fn export(&self, input: &Path, start: f64, end: f64, audio: AudioChoice, output: &Path) -> Result<()> {
        let encoder = self.encoder();
        let mut cmd = self.command();
        cmd.args(["-ss", &format!("{start:.3}")])
            .arg("-i")
            .arg(input)
            .args(["-t", &format!("{:.3}", end - start)])
            .args(["-map", "0:v:0", "-map", audio.stream()])
            .args(["-c:v", encoder]);
        match encoder {
            "libx264" => cmd.args(["-preset", "veryfast", "-crf", "21", "-maxrate", "8M", "-bufsize", "16M"]),
            // Quality-targeted but capped so clips stay shareable (~1 MB/s).
            "h264_nvenc" => cmd.args(["-preset", "p5", "-rc", "vbr", "-cq", "23", "-b:v", "0", "-maxrate", "8M", "-bufsize", "16M"]),
            _ => cmd.args(["-b:v", "8M", "-maxrate", "8M", "-bufsize", "16M"]),
        };
        cmd.args(["-pix_fmt", "yuv420p", "-c:a", "aac", "-b:a", "160k"])
            .args(["-movflags", "+faststart"])
            .arg(output);
        self.run(cmd)
    }
}
