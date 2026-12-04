use std::fs;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};

use sha2::{Digest, Sha256};

/// Pinned FFmpeg build (GPL, Gyan.dev essentials) used for clip cutting/export.
const FFMPEG_VERSION: &str = "9.1";
const FFMPEG_URL: &str =
    "https://github.com/GyanD/codexffmpeg/releases/download/9.1/ffmpeg-9.1-essentials_build.zip";
const FFMPEG_SHA256: &str = "b9bbbb3acece000cbeec994f856649354e52c773807841e78908374b24d658fd";

fn main() {
    let target_dir = target_dir();

    // Download the OBS runtime matching the libobs crate version and place it
    // next to the built executable (target/<profile>/), cached in ./obs-build.
    cargo_obs_build::install().expect("failed to install OBS binaries");

    install_ffmpeg(&target_dir).expect("failed to install ffmpeg");

    tauri_build::build()
}

/// `target/<profile>/`, derived from OUT_DIR (`target/<profile>/build/<pkg>/out`).
fn target_dir() -> PathBuf {
    let out = PathBuf::from(std::env::var("OUT_DIR").unwrap());
    out.ancestors().nth(3).unwrap().to_path_buf()
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

/// Ensure `ffmpeg.exe` sits next to the executable. The verified binary is
/// cached in `./ffmpeg-build/` so the 120 MB archive is fetched only once.
fn install_ffmpeg(target_dir: &Path) -> Result<(), Box<dyn std::error::Error>> {
    let cache = PathBuf::from(std::env::var("CARGO_MANIFEST_DIR")?).join("ffmpeg-build");
    let cached_exe = cache.join(format!("ffmpeg-{FFMPEG_VERSION}.exe"));
    println!("cargo:rerun-if-changed={}", cached_exe.display());

    if !cached_exe.is_file() {
        fs::create_dir_all(&cache)?;
        println!("cargo:warning=downloading ffmpeg {FFMPEG_VERSION} (one time)");
        let mut archive = Vec::new();
        ureq::get(FFMPEG_URL)
            .call()?
            .into_body()
            .into_with_config()
            .limit(512 * 1024 * 1024)
            .reader()
            .read_to_end(&mut archive)?;

        let digest = hex(&Sha256::digest(&archive));
        if digest != FFMPEG_SHA256 {
            return Err(format!("ffmpeg checksum mismatch: got {digest}").into());
        }

        let mut zip = zip::ZipArchive::new(std::io::Cursor::new(archive))?;
        let name = zip
            .file_names()
            .find(|n| n.ends_with("/bin/ffmpeg.exe"))
            .ok_or("ffmpeg.exe not found in archive")?
            .to_string();
        let mut exe = Vec::new();
        zip.by_name(&name)?.read_to_end(&mut exe)?;
        let tmp = cache.join("ffmpeg.exe.tmp");
        fs::File::create(&tmp)?.write_all(&exe)?;
        fs::rename(&tmp, &cached_exe)?;
    }

    let dest = target_dir.join("ffmpeg.exe");
    let up_to_date = fs::metadata(&dest)
        .and_then(|d| Ok(d.len() == fs::metadata(&cached_exe)?.len()))
        .unwrap_or(false);
    if !up_to_date {
        fs::copy(&cached_exe, &dest)?;
    }
    Ok(())
}
