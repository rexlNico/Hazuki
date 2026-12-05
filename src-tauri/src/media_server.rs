//! Serves recordings and clips to the player over plain HTTP on localhost.
//!
//! WebView2 passes custom-protocol responses (Tauri's asset protocol) through
//! COM in 1 MB pieces, which makes opening and seeking multi-GB videos slow.
//! Its media stack is much faster against a real HTTP server with range
//! support. Only files inside the recordings folder are served, and only to
//! URLs carrying a random per-run token.

use std::hash::{BuildHasher, Hasher};
use std::io::SeekFrom;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use anyhow::Result;
use tokio::fs::File;
use tokio::io::{AsyncReadExt, AsyncSeekExt, AsyncWriteExt, BufReader};
use tokio::net::{TcpListener, TcpStream};

use crate::settings::SettingsStore;

/// Largest request header accepted.
const MAX_HEADER: usize = 16 * 1024;
const COPY_BUFFER: usize = 512 * 1024;

/// `http://127.0.0.1:<port>/<token>/`; append the URL-encoded file path.
pub struct MediaBase(pub Option<String>);

fn random_token() -> String {
    // RandomState is seeded from the OS RNG per instance.
    (0..2)
        .map(|i| {
            let mut h = std::collections::hash_map::RandomState::new().build_hasher();
            h.write_u64(i);
            h.write_u128(std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap_or_default().as_nanos());
            format!("{:016x}", h.finish())
        })
        .collect()
}

pub async fn start(settings: Arc<SettingsStore>) -> Result<String> {
    let listener = TcpListener::bind("127.0.0.1:0").await?;
    let port = listener.local_addr()?.port();
    let token = Arc::new(random_token());
    let base = format!("http://127.0.0.1:{port}/{token}/");
    log::info!("video server listening on 127.0.0.1:{port}");
    tauri::async_runtime::spawn(async move {
        loop {
            let Ok((stream, _)) = listener.accept().await else { continue };
            let (settings, token) = (settings.clone(), token.clone());
            tauri::async_runtime::spawn(async move {
                if let Err(e) = handle(stream, &token, &settings.root()).await {
                    log::debug!("video server: {e:#}");
                }
            });
        }
    });
    Ok(base)
}

#[derive(Debug, PartialEq)]
struct Request {
    head_only: bool,
    path: String,
    range: Option<String>,
}

fn parse_request(text: &str, token: &str) -> Option<Request> {
    let mut lines = text.split("\r\n");
    let mut first = lines.next()?.split(' ');
    let method = first.next()?;
    let target = first.next()?;
    if method != "GET" && method != "HEAD" {
        return None;
    }
    let target = target.split('?').next()?;
    let encoded = target.strip_prefix('/')?.strip_prefix(token)?.strip_prefix('/')?;
    let range = lines
        .take_while(|l| !l.is_empty())
        .find_map(|l| l.split_once(':').filter(|(k, _)| k.eq_ignore_ascii_case("range")).map(|(_, v)| v.trim().to_string()));
    Some(Request { head_only: method == "HEAD", path: percent_decode(encoded)?, range })
}

fn percent_decode(s: &str) -> Option<String> {
    let bytes = s.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            let hex = std::str::from_utf8(bytes.get(i + 1..i + 3)?).ok()?;
            out.push(u8::from_str_radix(hex, 16).ok()?);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).ok()
}

/// `bytes=a-b`, `bytes=a-`, `bytes=-n` -> inclusive (start, end).
fn parse_range(header: &str, len: u64) -> Option<(u64, u64)> {
    let spec = header.strip_prefix("bytes=")?.split(',').next()?.trim();
    let (a, b) = spec.split_once('-')?;
    let (start, end) = match (a.trim(), b.trim()) {
        ("", n) => {
            let n: u64 = n.parse().ok()?;
            (len.checked_sub(n.min(len))?, len.checked_sub(1)?)
        }
        (a, "") => (a.parse().ok()?, len.checked_sub(1)?),
        (a, b) => (a.parse().ok()?, b.parse::<u64>().ok()?.min(len.checked_sub(1)?)),
    };
    (start <= end && end < len).then_some((start, end))
}

/// The file, if it's inside the recordings folder.
fn allowed(path: &str, root: &Path) -> Option<PathBuf> {
    let file = std::fs::canonicalize(path).ok()?;
    let root = std::fs::canonicalize(root).ok()?;
    (file.starts_with(&root) && file.is_file()).then_some(file)
}

fn content_type(path: &Path) -> &'static str {
    match path.extension().and_then(|e| e.to_str()).map(|e| e.to_ascii_lowercase()).as_deref() {
        Some("mp4" | "m4v") => "video/mp4",
        Some("webm") => "video/webm",
        Some("mkv") => "video/x-matroska",
        Some("jpg" | "jpeg") => "image/jpeg",
        _ => "application/octet-stream",
    }
}

async fn respond(stream: &mut TcpStream, status: &str) -> Result<()> {
    let msg = format!("HTTP/1.1 {status}\r\nContent-Length: 0\r\nConnection: close\r\nAccess-Control-Allow-Origin: *\r\n\r\n");
    stream.write_all(msg.as_bytes()).await?;
    Ok(())
}

async fn handle(mut stream: TcpStream, token: &str, root: &Path) -> Result<()> {
    let _ = stream.set_nodelay(true);
    let mut buf = Vec::with_capacity(2048);
    let mut chunk = [0u8; 2048];
    while !buf.windows(4).any(|w| w == b"\r\n\r\n") {
        let n = stream.read(&mut chunk).await?;
        if n == 0 || buf.len() > MAX_HEADER {
            return Ok(());
        }
        buf.extend_from_slice(&chunk[..n]);
    }
    let text = String::from_utf8_lossy(&buf);
    let Some(req) = parse_request(&text, token) else {
        return respond(&mut stream, "404 Not Found").await;
    };
    let Some(path) = allowed(&req.path, root) else {
        return respond(&mut stream, "404 Not Found").await;
    };
    let mut file = File::open(&path).await?;
    let len = file.metadata().await?.len();

    let (status, start, end) = match req.range.as_deref() {
        Some(r) => match parse_range(r, len) {
            Some((s, e)) => ("206 Partial Content", s, e),
            None => {
                let msg = format!(
                    "HTTP/1.1 416 Range Not Satisfiable\r\nContent-Range: bytes */{len}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                );
                stream.write_all(msg.as_bytes()).await?;
                return Ok(());
            }
        },
        None => ("200 OK", 0, len.saturating_sub(1)),
    };
    let body_len = if len == 0 { 0 } else { end - start + 1 };
    let mut head = format!(
        "HTTP/1.1 {status}\r\nContent-Type: {}\r\nContent-Length: {body_len}\r\nAccept-Ranges: bytes\r\n\
         Access-Control-Allow-Origin: *\r\nCache-Control: no-store\r\nConnection: close\r\n",
        content_type(&path)
    );
    if status.starts_with("206") {
        head += &format!("Content-Range: bytes {start}-{end}/{len}\r\n");
    }
    head += "\r\n";
    stream.write_all(head.as_bytes()).await?;
    if req.head_only || body_len == 0 {
        return Ok(());
    }
    file.seek(SeekFrom::Start(start)).await?;
    // The player closes the connection when it has enough or seeks elsewhere.
    let mut body = BufReader::with_capacity(COPY_BUFFER, file.take(body_len));
    tokio::io::copy_buf(&mut body, &mut stream).await?;
    stream.flush().await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_requests() {
        let req = parse_request(
            "GET /tok/C%3A%5CVideos%5Cgame%201%5Cvideo.mp4 HTTP/1.1\r\nHost: x\r\nRange: bytes=100-\r\n\r\n",
            "tok",
        )
        .unwrap();
        assert_eq!(req.path, r"C:\Videos\game 1\video.mp4");
        assert_eq!(req.range.as_deref(), Some("bytes=100-"));
        assert!(!req.head_only);
        assert!(parse_request("GET /wrong/C%3A HTTP/1.1\r\n\r\n", "tok").is_none());
        assert!(parse_request("POST /tok/C%3A HTTP/1.1\r\n\r\n", "tok").is_none());
    }

    #[test]
    fn parses_ranges() {
        assert_eq!(parse_range("bytes=0-", 1000), Some((0, 999)));
        assert_eq!(parse_range("bytes=10-19", 1000), Some((10, 19)));
        assert_eq!(parse_range("bytes=990-5000", 1000), Some((990, 999)));
        assert_eq!(parse_range("bytes=-100", 1000), Some((900, 999)));
        assert_eq!(parse_range("bytes=1000-", 1000), None);
        assert_eq!(parse_range("bytes=5-2", 1000), None);
    }

    #[test]
    fn only_serves_the_recordings_folder() {
        let root = std::env::temp_dir().join("hazuki-media-test");
        std::fs::create_dir_all(&root).unwrap();
        let inside = root.join("v.mp4");
        std::fs::write(&inside, b"x").unwrap();
        assert!(allowed(inside.to_str().unwrap(), &root).is_some());
        let escape = format!("{}\\..\\..\\Windows\\win.ini", root.display());
        assert!(allowed(&escape, &root).is_none());
        let _ = std::fs::remove_dir_all(&root);
    }
}

/// Manual check: `HAZUKI_SETTINGS=<settings.json> cargo test serve_for_manual_check -- --ignored --nocapture`
#[cfg(test)]
#[test]
#[ignore]
fn serve_for_manual_check() {
    let settings = Arc::new(SettingsStore::load(PathBuf::from(std::env::var("HAZUKI_SETTINGS").unwrap())));
    let base = tauri::async_runtime::block_on(start(settings)).unwrap();
    println!("BASE {base}");
    std::thread::sleep(std::time::Duration::from_secs(240));
}
