//! Thin wrapper around the bundled `ffmpeg.exe` for cutting and exporting clips.

use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::OnceLock;

use anyhow::{Context, Result, bail};

/// H.264 encoders to probe, best first. Listed ≠ usable (e.g. NVENC is listed
/// on AMD machines), so each is test-encoded once before use.
const ENCODERS: &[&str] = &["h264_nvenc", "h264_amf", "h264_qsv", "libx264"];

/// Audio in an exported file, as input stream indexes (`0:a:N`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum AudioMap {
    /// No audio.
    None,
    /// One existing track (0 = everything mixed).
    Track(usize),
    /// Several tracks mixed down into one.
    Mix(Vec<usize>),
}

/// Audio bitrate of exported files.
const AUDIO_KBPS: u64 = 160;
/// Lower audio bitrate when squeezing a clip under a size limit.
const SIZED_AUDIO_KBPS: u64 = 96;

/// Video settings for a size-limited export.
#[derive(Debug, Clone, Copy, PartialEq)]
struct SizedVideo {
    video_kbps: u64,
    /// Scale down to this height (keeps aspect), if lower than the source.
    max_height: Option<u32>,
    /// Cap the frame rate (fewer frames = sharper ones at low bitrates).
    max_fps: Option<u32>,
}

/// Fit `seconds` of video into `max_bytes`, leaving headroom for the MP4
/// container and encoder overshoot. `scale` < 1 tightens it after a miss.
fn plan_size(max_bytes: u64, seconds: f64, audio: bool, scale: f64) -> Result<SizedVideo> {
    let total_kbps = (max_bytes as f64 * 8.0 / 1000.0 * 0.9 * scale / seconds.max(1.0)) as u64;
    let audio_kbps = if audio { SIZED_AUDIO_KBPS } else { 0 };
    let video_kbps = total_kbps.saturating_sub(audio_kbps);
    if video_kbps < 200 {
        bail!(
            "a {:.0} s clip can't fit in {} MB at watchable quality; make it shorter",
            seconds,
            max_bytes / 1_000_000
        );
    }
    let (max_height, max_fps) = match video_kbps {
        0..800 => (Some(480), Some(30)),
        800..2000 => (Some(720), Some(30)),
        2000..4000 => (Some(720), None),
        _ => (None, None),
    };
    Ok(SizedVideo { video_kbps, max_height, max_fps })
}

/// Encoder settings for full-quality exports: quality-targeted but capped so
/// files stay shareable (~1 MB/s).
fn quality_args(cmd: &mut Command, encoder: &str) {
    match encoder {
        "libx264" => cmd.args(["-preset", "veryfast", "-crf", "21", "-maxrate", "8M", "-bufsize", "16M"]),
        "h264_nvenc" => cmd.args(["-preset", "p5", "-rc", "vbr", "-cq", "23", "-b:v", "0", "-maxrate", "8M", "-bufsize", "16M"]),
        _ => cmd.args(["-b:v", "8M", "-maxrate", "8M", "-bufsize", "16M"]),
    };
}

/// One clip of a montage.
#[derive(Debug, Clone)]
pub struct MontagePart {
    pub path: PathBuf,
    pub seconds: f64,
    pub has_audio: bool,
}

/// Fade length between montage parts.
const FADE: f64 = 0.4;

/// `-filter_complex` graph joining `parts` into `[v]`/`[a]` at one size and
/// frame rate, with silence for parts without sound and optional fades.
fn montage_graph(parts: &[MontagePart], width: u32, height: u32, fps: u32, fade: bool) -> String {
    let mut graph = String::new();
    for (i, p) in parts.iter().enumerate() {
        let d = p.seconds.max(0.1);
        let f = FADE.min(d / 3.0);
        let mut v = format!(
            "[{i}:v:0]scale={width}:{height}:force_original_aspect_ratio=decrease,\
             pad={width}:{height}:(ow-iw)/2:(oh-ih)/2,setsar=1,fps={fps},format=yuv420p"
        );
        let mut a = if p.has_audio {
            format!("[{i}:a:0]aformat=sample_rates=48000:channel_layouts=stereo,atrim=0:{d:.3},apad=whole_dur={d:.3}")
        } else {
            format!("anullsrc=r=48000:cl=stereo,atrim=0:{d:.3}")
        };
        if fade {
            v += &format!(",fade=t=in:st=0:d={f:.2},fade=t=out:st={:.3}:d={f:.2}", d - f);
            a += &format!(",afade=t=in:st=0:d={f:.2},afade=t=out:st={:.3}:d={f:.2}", d - f);
        }
        v += &format!(",trim=0:{d:.3},setpts=PTS-STARTPTS[v{i}];");
        a += &format!(",asetpts=PTS-STARTPTS[a{i}];");
        graph += &v;
        graph += &a;
    }
    for i in 0..parts.len() {
        graph += &format!("[v{i}][a{i}]");
    }
    graph += &format!("concat=n={}:v=1:a=1[v][a]", parts.len());
    graph
}

/// Scale, then build one palette for the whole GIF and dither with it
/// (much better colours than the default 256-colour web palette). Only the
/// changed area of each frame is stored.
fn gif_graph(height: u32, fps: u32) -> String {
    format!(
        "[0:v:0]fps={fps},scale=-2:'min({height},ih)':flags=lanczos,split[a][b];[a]palettegen=max_colors=128:stats_mode=diff[p];[b][p]paletteuse=dither=bayer:bayer_scale=5:diff_mode=rectangle"
    )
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

    #[cfg(test)]
    pub fn at(exe: PathBuf) -> Self {
        Self { exe, encoder: OnceLock::new() }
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

    /// Same as [`command`](Self::command), at below-normal CPU priority, for
    /// background work that must not disturb a running game.
    fn background_command(&self) -> Command {
        let mut cmd = self.command();
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            const CREATE_NO_WINDOW: u32 = 0x0800_0000;
            const BELOW_NORMAL_PRIORITY_CLASS: u32 = 0x0000_4000;
            cmd.creation_flags(CREATE_NO_WINDOW | BELOW_NORMAL_PRIORITY_CLASS);
        }
        cmd
    }

    /// Animated GIF of `start..end` with its own colour palette, at most
    /// `height` pixels high and `fps` frames per second.
    pub fn gif(&self, input: &Path, start: f64, end: f64, height: u32, fps: u32, output: &Path) -> Result<()> {
        let mut cmd = self.command();
        cmd.args(["-ss", &format!("{start:.3}")])
            .arg("-i")
            .arg(input)
            .args(["-t", &format!("{:.3}", end - start)])
            .args(["-filter_complex", &gif_graph(height, fps)])
            .args(["-loop", "0"])
            .arg(output);
        self.run(cmd)
    }

    /// Container duration in seconds.
    pub fn duration(&self, input: &Path) -> Result<f64> {
        let mut cmd = self.command();
        cmd.args(["-loglevel", "info", "-i"]).arg(input);
        let out = cmd.output().context("failed to run ffmpeg")?;
        parse_duration(&String::from_utf8_lossy(&out.stderr)).context("no duration in ffmpeg output")
    }

    /// Brightness and scene-change score of the first `seconds` of a video,
    /// sampled twice per second.
    pub fn frame_stats(&self, input: &Path, seconds: f64) -> Result<Vec<FrameStat>> {
        let mut cmd = self.background_command();
        cmd.args(["-loglevel", "info", "-t", &format!("{seconds:.0}"), "-i"])
            .arg(input)
            .args(["-an", "-sn", "-vf"])
            .arg("fps=2,scale=96:-2,signalstats,select='gte(scene,0)',metadata=print")
            .args(["-f", "null", "-"]);
        let out = cmd.output().context("failed to run ffmpeg")?;
        if !out.status.success() {
            bail!("ffmpeg failed: {}", String::from_utf8_lossy(&out.stderr).lines().last().unwrap_or(""));
        }
        Ok(parse_frame_stats(&String::from_utf8_lossy(&out.stderr)))
    }

    /// Lossless rewrite with the index at the front (so players open it
    /// instantly), optionally dropping everything before `start` (cut at the
    /// keyframe at or before it).
    pub fn remux(&self, input: &Path, start: Option<f64>, output: &Path) -> Result<()> {
        let mut cmd = self.background_command();
        if let Some(start) = start {
            cmd.args(["-ss", &format!("{start:.3}")]);
        }
        cmd.arg("-i")
            .arg(input)
            .args(["-map", "0", "-c", "copy", "-avoid_negative_ts", "make_zero"])
            .args(["-movflags", "+faststart"])
            .arg(output);
        self.run(cmd)
    }

    /// Join clips into one video of `width`x`height` at `fps`.
    pub fn montage(&self, parts: &[MontagePart], width: u32, height: u32, fps: u32, fade: bool, output: &Path) -> Result<()> {
        if parts.is_empty() {
            bail!("no clips to join");
        }
        let encoder = self.encoder();
        let mut cmd = self.command();
        for p in parts {
            cmd.arg("-i").arg(&p.path);
        }
        cmd.args(["-filter_complex", &montage_graph(parts, width, height, fps, fade)])
            .args(["-map", "[v]", "-map", "[a]", "-c:v", encoder]);
        quality_args(&mut cmd, encoder);
        cmd.args(["-pix_fmt", "yuv420p", "-c:a", "aac", "-b:a", &format!("{AUDIO_KBPS}k")])
            .args(["-movflags", "+faststart"])
            .arg(output);
        self.run(cmd)
    }

    /// Command re-encoding a recording to save space: at most 720p and 30 fps,
    /// lower bitrate, all audio tracks kept as they are. Low CPU priority.
    pub fn shrink_command(&self, input: &Path, output: &Path) -> Command {
        let encoder = self.encoder();
        let mut cmd = self.background_command();
        cmd.arg("-i")
            .arg(input)
            .args(["-map", "0:v:0", "-map", "0:a?"])
            .args(["-vf", "scale=-2:'min(720,ih)',fps='min(30,source_fps)'"])
            .args(["-c:v", encoder]);
        match encoder {
            "libx264" => cmd.args(["-preset", "veryfast", "-crf", "28", "-maxrate", "3M", "-bufsize", "6M"]),
            "h264_nvenc" => cmd.args(["-preset", "p5", "-rc", "vbr", "-cq", "30", "-b:v", "0", "-maxrate", "3M", "-bufsize", "6M"]),
            _ => cmd.args(["-b:v", "2M", "-maxrate", "3M", "-bufsize", "6M"]),
        };
        cmd.args(["-pix_fmt", "yuv420p", "-c:a", "copy", "-movflags", "+faststart"]).arg(output);
        cmd
    }

    /// One frame at `at` seconds, scaled to `width`, as a JPEG.
    pub fn thumbnail(&self, input: &Path, at: f64, width: u32, output: &Path) -> Result<()> {
        let mut cmd = self.background_command();
        cmd.args(["-ss", &format!("{:.3}", at.max(0.0))])
            .arg("-i")
            .arg(input)
            .args(["-frames:v", "1", "-an", "-vf", &format!("scale={width}:-2"), "-q:v", "5", "-f", "image2"])
            .arg(output);
        self.run(cmd)
    }

    /// Copy one audio stream (0 = the combined track) into an audio-only file.
    pub fn extract_audio(&self, input: &Path, stream: usize, output: &Path) -> Result<()> {
        let mut cmd = self.command();
        cmd.arg("-i")
            .arg(input)
            .args(["-map", &format!("0:a:{stream}"), "-vn", "-c", "copy", "-movflags", "+faststart", "-f", "mp4"])
            .arg(output);
        self.run(cmd)
    }

    /// Number of audio streams in a video file.
    pub fn audio_stream_count(&self, input: &Path) -> Result<usize> {
        // `ffmpeg -i file` prints the stream list (at info level) and exits with
        // "no output file" – that error is expected.
        let mut cmd = self.command();
        cmd.args(["-loglevel", "info", "-i"]).arg(input);
        let out = cmd.output().context("failed to run ffmpeg")?;
        let info = String::from_utf8_lossy(&out.stderr);
        Ok(info.lines().filter(|l| l.contains("Stream #0:") && l.contains("Audio:")).count())
    }

    /// Frame-accurate re-encode with a single audio track, ready to share.
    /// With `max_bytes`, bitrate (and if needed resolution and frame rate)
    /// are lowered so the file stays under that size.
    pub fn export(
        &self,
        input: &Path,
        start: f64,
        end: f64,
        audio: &AudioMap,
        max_bytes: Option<u64>,
        output: &Path,
    ) -> Result<()> {
        let seconds = end - start;
        let Some(max_bytes) = max_bytes else {
            return self.run(self.export_command(input, start, seconds, audio, None, output));
        };
        // Encoders overshoot a little; retry tighter if the file came out too big.
        for scale in [1.0, 0.85, 0.7] {
            let plan = plan_size(max_bytes, seconds, *audio != AudioMap::None, scale)?;
            self.run(self.export_command(input, start, seconds, audio, Some(plan), output))?;
            let size = std::fs::metadata(output)?.len();
            if size <= max_bytes {
                return Ok(());
            }
            log::info!("sized export was {size} bytes (limit {max_bytes}), retrying smaller");
        }
        let _ = std::fs::remove_file(output);
        bail!("could not get the clip under {} MB; make it shorter", max_bytes / 1_000_000)
    }

    fn export_command(
        &self,
        input: &Path,
        start: f64,
        seconds: f64,
        audio: &AudioMap,
        sized: Option<SizedVideo>,
        output: &Path,
    ) -> Command {
        let encoder = self.encoder();
        let mut cmd = self.command();
        cmd.args(["-ss", &format!("{start:.3}")])
            .arg("-i")
            .arg(input)
            .args(["-t", &format!("{seconds:.3}")])
            .args(["-map", "0:v:0"]);
        match audio {
            AudioMap::None => {
                cmd.arg("-an");
            }
            // `?`: clips cut from a recording without audio just have none.
            AudioMap::Track(i) => {
                cmd.args(["-map", &format!("0:a:{i}?")]);
            }
            AudioMap::Mix(tracks) => {
                let inputs: String = tracks.iter().map(|i| format!("[0:a:{i}]")).collect();
                let graph = format!("{inputs}amix=inputs={}:normalize=0[aout]", tracks.len());
                cmd.args(["-filter_complex", &graph, "-map", "[aout]"]);
            }
        }

        let mut filters = Vec::new();
        if let Some(h) = sized.and_then(|s| s.max_height) {
            filters.push(format!("scale=-2:'min({h},ih)',setsar=1"));
        }
        if let Some(fps) = sized.and_then(|s| s.max_fps) {
            filters.push(format!("fps='min({fps},source_fps)'"));
        }
        if !filters.is_empty() {
            cmd.args(["-vf", &filters.join(",")]);
        }

        cmd.args(["-c:v", encoder]);
        match sized {
            // Constant-ish bitrate so the size is predictable.
            Some(s) => {
                let rate = format!("{}k", s.video_kbps);
                let buf = format!("{}k", s.video_kbps * 2);
                match encoder {
                    "libx264" => cmd.args(["-preset", "veryfast"]),
                    "h264_nvenc" => cmd.args(["-preset", "p5", "-rc", "cbr"]),
                    _ => &mut cmd,
                };
                cmd.args(["-b:v", &rate, "-maxrate", &rate, "-bufsize", &buf]);
            }
            None => quality_args(&mut cmd, encoder),
        }
        let audio_kbps = if sized.is_some() { SIZED_AUDIO_KBPS } else { AUDIO_KBPS };
        cmd.args(["-pix_fmt", "yuv420p"]);
        if *audio != AudioMap::None {
            cmd.args(["-c:a", "aac", "-b:a", &format!("{audio_kbps}k")]);
        }
        cmd.args(["-movflags", "+faststart"]).arg(output);
        cmd
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sized_plan_fits_discord_limits() {
        // 30 s into 10 MB: ~2.3 Mbit/s video -> 720p.
        let p = plan_size(10_000_000, 30.0, true, 1.0).unwrap();
        assert!((2_000..2_500).contains(&p.video_kbps), "{p:?}");
        assert_eq!(p.max_height, Some(720));
        // Total stays under the limit with audio.
        assert!((p.video_kbps + SIZED_AUDIO_KBPS) * 30 * 1000 / 8 < 10_000_000);
        // Plenty of room: full resolution.
        assert_eq!(plan_size(50_000_000, 30.0, true, 1.0).unwrap().max_height, None);
        // Too long for the limit.
        assert!(plan_size(10_000_000, 600.0, true, 1.0).is_err());
    }
}

/// One sampled frame from [`Ffmpeg::frame_stats`].
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct FrameStat {
    pub time: f64,
    /// Average brightness (0-255).
    pub luma: f64,
    /// Difference to the previous sample (0-1).
    pub scene: f64,
}

/// `Duration: 00:34:47.88, ...` -> seconds.
fn parse_duration(text: &str) -> Option<f64> {
    let rest = text.split("Duration: ").nth(1)?;
    let hms = rest.split(',').next()?.trim();
    let mut parts = hms.split(':').map(|p| p.parse::<f64>().ok());
    let (h, m, s) = (parts.next()??, parts.next()??, parts.next()??);
    Some(h * 3600.0 + m * 60.0 + s)
}

/// Parse `metadata=print` output (`pts_time:` lines followed by key=value lines).
fn parse_frame_stats(text: &str) -> Vec<FrameStat> {
    let mut frames: Vec<FrameStat> = Vec::new();
    for line in text.lines() {
        if let Some(t) = line.split("pts_time:").nth(1) {
            if let Ok(time) = t.trim().parse() {
                frames.push(FrameStat { time, luma: 0.0, scene: 0.0 });
            }
        } else if let Some(frame) = frames.last_mut() {
            let value = |key: &str| line.split(key).nth(1).and_then(|v| v.trim().parse::<f64>().ok());
            if let Some(v) = value("lavfi.signalstats.YAVG=") {
                frame.luma = v;
            } else if let Some(v) = value("lavfi.scene_score=") {
                frame.scene = v;
            }
        }
    }
    frames
}

#[cfg(test)]
mod probe_tests {
    use super::*;

    #[test]
    fn parses_duration_and_frames() {
        assert_eq!(parse_duration("  Duration: 00:34:47.88, start: 0.000000"), Some(2087.88));
        let text = "[Parsed_metadata_4 @ 0] frame:0    pts:16      pts_time:8
                    [Parsed_metadata_4 @ 0] lavfi.signalstats.YAVG=74.2
                    [Parsed_metadata_4 @ 0] lavfi.scene_score=0.58
                    [Parsed_metadata_4 @ 0] frame:1    pts:17      pts_time:8.5
                    [Parsed_metadata_4 @ 0] lavfi.scene_score=0.01
";
        let f = parse_frame_stats(text);
        assert_eq!(f.len(), 2);
        assert_eq!(f[0], FrameStat { time: 8.0, luma: 74.2, scene: 0.58 });
        assert_eq!(f[1].time, 8.5);
    }
}
