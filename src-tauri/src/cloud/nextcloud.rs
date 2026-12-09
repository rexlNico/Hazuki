//! Nextcloud upload over WebDAV.
//!
//! Small files are a single `PUT`. Larger files use Nextcloud's chunked
//! upload v2 (`MKCOL` an upload folder, `PUT` numbered chunks, `MOVE .file`
//! into place), which avoids server/proxy request-size limits.
//!
//! Pauses (a game starting, or the user) close the connection instead of
//! keeping a request open for the whole game. The upload folder is named
//! after the file, so a chunked upload continues with the chunks the server
//! doesn't have yet: after a pause, a network error or a restart. Downloads
//! continue from the partial file with a `Range` request.

use std::path::Path;
use std::time::Duration;

use anyhow::{Context, Result, bail};
use reqwest::{Method, StatusCode};
use tokio::io::{AsyncReadExt, AsyncSeekExt};
use tokio::sync::OnceCell;

use super::control::{Held, SLICE, UploadControl};
use super::{NextcloudSettings, Progress};

/// Files above this use chunked upload; also the chunk size. At most this
/// much is sent again when a pause interrupts a chunk.
const DEFAULT_CHUNK: usize = 20 * 1024 * 1024;

pub struct Nextcloud {
    http: reqwest::Client,
    base: String,
    login: String,
    password: String,
    folder: String,
    user_id: OnceCell<String>,
    chunk_size: usize,
}

fn encode_segment(s: &str) -> String {
    let mut out = String::new();
    for b in s.bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => out.push(b as char),
            _ => out.push_str(&format!("%{b:02X}")),
        }
    }
    out
}

fn encode_path(path: &str) -> String {
    path.split('/').filter(|s| !s.is_empty()).map(encode_segment).collect::<Vec<_>>().join("/")
}

impl Nextcloud {
    pub fn new(settings: &NextcloudSettings, password: &str) -> Result<Self> {
        let http = reqwest::Client::builder()
            .connect_timeout(Duration::from_secs(15))
            .timeout(Duration::from_secs(30 * 60))
            .build()?;
        Ok(Self {
            http,
            base: settings.url.trim().trim_end_matches('/').to_string(),
            login: settings.username.trim().to_string(),
            password: password.to_string(),
            folder: settings.folder.trim_matches(['/', ' ']).to_string(),
            user_id: OnceCell::new(),
            chunk_size: DEFAULT_CHUNK,
        })
    }

    #[cfg(test)]
    fn with_chunk_size(mut self, size: usize) -> Self {
        self.chunk_size = size;
        self
    }

    fn request(&self, method: Method, url: &str) -> reqwest::RequestBuilder {
        self.http
            .request(method, url)
            .basic_auth(&self.login, Some(&self.password))
    }

    /// The WebDAV user id (can differ from the login name, e.g. email logins).
    async fn user_id(&self) -> Result<&str> {
        self.user_id
            .get_or_try_init(|| async {
                let res = self
                    .request(Method::GET, &format!("{}/ocs/v2.php/cloud/user?format=json", self.base))
                    .header("OCS-APIRequest", "true")
                    .send()
                    .await
                    .context("cannot reach Nextcloud")?;
                match res.status() {
                    StatusCode::UNAUTHORIZED => bail!("Nextcloud rejected the username or app password"),
                    s if !s.is_success() => bail!("Nextcloud returned {s} for the user lookup"),
                    _ => {}
                }
                let body: serde_json::Value = res.json().await.context("unexpected Nextcloud response")?;
                body["ocs"]["data"]["id"]
                    .as_str()
                    .map(str::to_owned)
                    .context("Nextcloud did not return a user id")
            })
            .await
            .map(String::as_str)
    }

    async fn files_url(&self, path: &str) -> Result<String> {
        let user = self.user_id().await?;
        let mut url = format!("{}/remote.php/dav/files/{}", self.base, encode_segment(user));
        let full = format!("{}/{}", self.folder, path);
        let encoded = encode_path(&full);
        if !encoded.is_empty() {
            url.push('/');
            url.push_str(&encoded);
        }
        Ok(url)
    }

    /// Create every folder along `dir` (relative to the Hazuki folder).
    async fn ensure_dirs(&self, dir: &str) -> Result<()> {
        let mut current = String::new();
        let parts = std::iter::once(self.folder.as_str()).chain(dir.split('/'));
        let user = self.user_id().await?.to_string();
        for part in parts.filter(|p| !p.is_empty()) {
            for segment in part.split('/').filter(|s| !s.is_empty()) {
                current.push('/');
                current.push_str(&encode_segment(segment));
                let url = format!("{}/remote.php/dav/files/{}{}", self.base, encode_segment(&user), current);
                let res = self.request(Method::from_bytes(b"MKCOL")?, &url).send().await?;
                // 201 created, 405 already exists.
                if !(res.status().is_success() || res.status() == StatusCode::METHOD_NOT_ALLOWED) {
                    bail!("could not create folder {current}: {}", res.status());
                }
            }
        }
        Ok(())
    }

    pub async fn test(&self) -> Result<String> {
        let user = self.user_id().await?.to_string();
        self.ensure_dirs("").await?;
        Ok(format!("Connected as {user}; uploads go to /{}", self.folder))
    }

    /// `DELETE` a file or folder (folders are removed recursively); 404 is fine.
    pub async fn delete(&self, remote: &str) -> Result<()> {
        let url = self.files_url(remote).await?;
        let res = self.request(Method::DELETE, &url).send().await?;
        if !(res.status().is_success() || res.status() == StatusCode::NOT_FOUND) {
            bail!("delete failed: {}", res.status());
        }
        Ok(())
    }

    /// `GET` a file into `local`. A partial `local` from an earlier attempt
    /// is continued with a `Range` request; pauses close the connection and
    /// continue afterwards.
    pub async fn download(&self, remote: &str, local: &Path, progress: Progress, control: &UploadControl) -> Result<()> {
        use tokio::io::AsyncWriteExt;
        let url = self.files_url(remote).await?;
        loop {
            control.wait_while_held().await?;
            let have = tokio::fs::metadata(local).await.map_or(0, |m| m.len());
            let mut req = self.request(Method::GET, &url);
            if have > 0 {
                req = req.header("Range", format!("bytes={have}-"));
            }
            let mut res = req.send().await.context("cannot reach Nextcloud")?;
            let (mut file, mut done, total) = match res.status() {
                StatusCode::NOT_FOUND => bail!("the file is no longer in the cloud"),
                // Everything is already here.
                StatusCode::RANGE_NOT_SATISFIABLE if have > 0 => {
                    progress(have, have);
                    return Ok(());
                }
                StatusCode::PARTIAL_CONTENT => {
                    let file = tokio::fs::OpenOptions::new().append(true).open(local).await?;
                    (file, have, have + res.content_length().unwrap_or(0))
                }
                s if s.is_success() => (tokio::fs::File::create(local).await?, 0, res.content_length().unwrap_or(0)),
                s => bail!("download failed: {s}"),
            };
            progress(done, total);
            let mut paused = false;
            while let Some(chunk) = res.chunk().await.context("download interrupted")? {
                match control.acquire_or_hold(chunk.len()).await {
                    Err(e) if e.is::<Held>() => {
                        paused = true;
                        break;
                    }
                    other => other?,
                }
                file.write_all(&chunk).await?;
                done += chunk.len() as u64;
                progress(done, total.max(done));
            }
            file.flush().await?;
            if paused {
                // Drop the connection; continue from `done` after the pause.
                continue;
            }
            progress(done, done);
            return Ok(());
        }
    }

    pub async fn upload(&self, local: &Path, remote: &str, progress: Progress, control: &UploadControl) -> Result<()> {
        let mut file = tokio::fs::File::open(local)
            .await
            .with_context(|| format!("cannot open {}", local.display()))?;
        let meta = file.metadata().await?;
        let total = meta.len();
        if let Some((dir, _)) = remote.rsplit_once('/') {
            self.ensure_dirs(dir).await?;
        } else {
            self.ensure_dirs("").await?;
        }
        let dest = self.files_url(remote).await?;

        if total as usize <= self.chunk_size {
            let mut data = Vec::with_capacity(total as usize);
            file.read_to_end(&mut data).await?;
            loop {
                control.wait_while_held().await?;
                let body = throttled_body(data.clone(), control.clone(), progress.clone(), 0, total);
                let res = self.request(Method::PUT, &dest).body(body).send().await;
                match check_sent(res, control) {
                    // Paused mid-file: send it again afterwards.
                    Err(_) if control.is_held() => continue,
                    other => other?,
                }
                progress(total, total);
                return Ok(());
            }
        }

        // Chunked upload v2, in a folder named after this exact file (path,
        // size and modification time), so a later attempt finds the chunks
        // that already arrived.
        let user = self.user_id().await?.to_string();
        let modified = meta
            .modified()
            .ok()
            .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
            .map_or(0, |d| d.as_secs());
        let upload_dir = format!(
            "{}/remote.php/dav/uploads/{}/hazuki-{}",
            self.base,
            encode_segment(&user),
            upload_id(remote, total, modified, self.chunk_size)
        );
        let res = self
            .request(Method::from_bytes(b"MKCOL")?, &upload_dir)
            .header("Destination", &dest)
            .send()
            .await?;
        // 405: the folder is already there (an earlier attempt).
        if !(res.status().is_success() || res.status() == StatusCode::METHOD_NOT_ALLOWED) {
            bail!("could not start chunked upload: {}", res.status());
        }
        let existing = self.uploaded_chunks(&upload_dir).await.unwrap_or_else(|e| {
            log::warn!("could not list uploaded chunks, sending all: {e:#}");
            Default::default()
        });

        let result = async {
            let chunk = self.chunk_size as u64;
            let count = total.div_ceil(chunk);
            let mut sent: u64 = 0;
            let mut skipped = 0;
            let mut buf = vec![0u8; self.chunk_size];
            for index in 1..=count {
                let offset = (index - 1) * chunk;
                let len = chunk.min(total - offset);
                if existing.get(&index) == Some(&len) {
                    sent += len;
                    skipped += 1;
                    progress(sent, total);
                    continue;
                }
                file.seek(std::io::SeekFrom::Start(offset)).await?;
                file.read_exact(&mut buf[..len as usize]).await?;
                loop {
                    control.wait_while_held().await?;
                    let body = throttled_body(buf[..len as usize].to_vec(), control.clone(), progress.clone(), sent, total);
                    let res = self
                        .request(Method::PUT, &format!("{upload_dir}/{index:05}"))
                        .header("Destination", &dest)
                        .header("OC-Total-Length", total.to_string())
                        .body(body)
                        .send()
                        .await;
                    match check_sent(res, control) {
                        // Paused during this chunk: send it again afterwards.
                        Err(_) if control.is_held() => continue,
                        other => other.with_context(|| format!("chunk {index}"))?,
                    }
                    break;
                }
                sent += len;
                progress(sent, total);
            }
            if skipped > 0 {
                log::info!("resumed upload of {remote}: {skipped} of {count} chunks were already on the server");
            }
            let res = self
                .request(Method::from_bytes(b"MOVE")?, &format!("{upload_dir}/.file"))
                .header("Destination", &dest)
                .header("OC-Total-Length", total.to_string())
                .header("Overwrite", "T")
                .send()
                .await?;
            if !res.status().is_success() {
                bail!("finishing the upload failed: {}", res.status());
            }
            Ok(())
        }
        .await;

        // Stopped by the user: drop the partial upload. Other errors keep it,
        // so the next attempt continues where this one ended.
        if result.as_ref().is_err_and(super::control::is_cancelled) {
            let _ = self.request(Method::DELETE, &upload_dir).send().await;
        }
        result
    }

    /// Chunks already in an upload folder: chunk number → size.
    async fn uploaded_chunks(&self, upload_dir: &str) -> Result<std::collections::HashMap<u64, u64>> {
        let res = self
            .request(Method::from_bytes(b"PROPFIND")?, upload_dir)
            .header("Depth", "1")
            .header("Content-Type", "application/xml")
            .body(r#"<?xml version="1.0"?><d:propfind xmlns:d="DAV:"><d:prop><d:getcontentlength/></d:prop></d:propfind>"#)
            .send()
            .await?;
        if !res.status().is_success() {
            bail!("listing the upload folder failed: {}", res.status());
        }
        Ok(parse_chunks(&res.text().await?))
    }
}

/// Chunk numbers and sizes from a WebDAV `PROPFIND` answer (`.../00003` →
/// 3). Namespace prefixes vary between servers, so only local names are used.
fn parse_chunks(xml: &str) -> std::collections::HashMap<u64, u64> {
    let mut out = std::collections::HashMap::new();
    // Each <response> holds one <href> and, for files, a <getcontentlength>.
    for part in xml.split("response>").skip(1) {
        let text = |tag: &str| -> Option<&str> {
            let start = part.find(&format!("{tag}>"))? + tag.len() + 1;
            let end = start + part[start..].find('<')?;
            Some(part[start..end].trim())
        };
        let Some(name) = text("href").and_then(|h| h.trim_end_matches('/').rsplit('/').next()) else { continue };
        let (Ok(index), Some(Ok(size))) = (name.parse::<u64>(), text("getcontentlength").map(str::parse::<u64>)) else {
            continue;
        };
        out.insert(index, size);
    }
    out
}

/// Stable name for one file's upload folder (FNV-1a, so it stays the same
/// across Hazuki versions).
fn upload_id(remote: &str, size: u64, modified: u64, chunk: usize) -> String {
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    for b in format!("{remote}\0{size}\0{modified}\0{chunk}").bytes() {
        hash ^= b as u64;
        hash = hash.wrapping_mul(0x0000_0100_0000_01b3);
    }
    format!("{hash:016x}")
}

/// Request body that releases data in slices through the upload control
/// (speed limit, pause, stop) and reports progress as it goes.
fn throttled_body(data: Vec<u8>, control: UploadControl, progress: Progress, base: u64, total: u64) -> reqwest::Body {
    let stream = futures_util::stream::unfold((data, 0usize), move |(data, offset)| {
        let (control, progress) = (control.clone(), progress.clone());
        async move {
            if offset >= data.len() {
                return None;
            }
            let end = (offset + SLICE).min(data.len());
            // A pause ends the request; the caller sends this part again later.
            if let Err(e) = control.acquire_or_hold(end - offset).await {
                return Some((Err(std::io::Error::other(e.to_string())), (data, usize::MAX)));
            }
            let piece = data[offset..end].to_vec();
            progress(base + end as u64, total);
            Some((Ok::<_, std::io::Error>(piece), (data, end)))
        }
    });
    reqwest::Body::wrap_stream(stream)
}

/// Turn a send result into an error, preferring "stopped" if the user cancelled.
fn check_sent(res: reqwest::Result<reqwest::Response>, control: &UploadControl) -> Result<()> {
    if control.is_cancelled() {
        bail!(super::control::Cancelled);
    }
    let res = res?;
    if !res.status().is_success() {
        bail!("upload failed: {}", res.status());
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Mutex;
    use wiremock::matchers::{header, header_exists, method, path, path_regex};
    use wiremock::{Mock, MockServer, ResponseTemplate};

    fn settings(url: &str) -> NextcloudSettings {
        NextcloudSettings { url: url.into(), username: "me@example.com".into(), folder: "Hazuki".into() }
    }

    async fn server_with_user() -> MockServer {
        let server = MockServer::start().await;
        Mock::given(method("GET"))
            .and(path("/ocs/v2.php/cloud/user"))
            .and(header("OCS-APIRequest", "true"))
            .respond_with(ResponseTemplate::new(200).set_body_json(serde_json::json!({"ocs": {"data": {"id": "me"}}})))
            .mount(&server)
            .await;
        Mock::given(method("MKCOL"))
            .and(path_regex(r"^/remote\.php/dav/files/me/.*"))
            .respond_with(ResponseTemplate::new(201))
            .mount(&server)
            .await;
        server
    }

    fn temp_file(name: &str, size: usize) -> std::path::PathBuf {
        let path = std::env::temp_dir().join(format!("hazuki-nc-{}-{name}", std::process::id()));
        std::fs::write(&path, vec![7u8; size]).unwrap();
        path
    }

    type Seen = std::sync::Arc<Mutex<Vec<(u64, u64)>>>;

    fn recorder() -> (Progress, Seen) {
        let seen = std::sync::Arc::new(Mutex::new(Vec::new()));
        let s = seen.clone();
        (std::sync::Arc::new(move |a, b| s.lock().unwrap().push((a, b))), seen)
    }

    #[test]
    fn encodes_paths() {
        assert_eq!(encode_path("Hazuki/2026-12-04_19-02-44/clips/01 double kill.mp4"),
                   "Hazuki/2026-12-04_19-02-44/clips/01%20double%20kill.mp4");
    }

    #[tokio::test]
    async fn small_file_is_one_put_to_resolved_user() {
        let server = server_with_user().await;
        Mock::given(method("PUT"))
            .and(path("/remote.php/dav/files/me/Hazuki/g1/clips/a.mp4"))
            .respond_with(ResponseTemplate::new(201))
            .expect(1)
            .mount(&server)
            .await;

        let nc = Nextcloud::new(&settings(&server.uri()), "app-pass").unwrap();
        let file = temp_file("small", 1000);
        let (progress, seen) = recorder();
        nc.upload(&file, "g1/clips/a.mp4", progress, &crate::cloud::control::test_control())
            .await
            .unwrap();
        assert_eq!(seen.lock().unwrap().last(), Some(&(1000, 1000)));
        std::fs::remove_file(file).unwrap();
    }

    #[tokio::test]
    async fn large_file_uses_chunked_upload() {
        let server = server_with_user().await;
        Mock::given(method("MKCOL"))
            .and(path_regex(r"^/remote\.php/dav/uploads/me/hazuki-[^/]+$"))
            .and(header_exists("Destination"))
            .respond_with(ResponseTemplate::new(201))
            .expect(1)
            .mount(&server)
            .await;
        Mock::given(method("PUT"))
            .and(path_regex(r"^/remote\.php/dav/uploads/me/hazuki-[^/]+/\d{5}$"))
            .and(header("OC-Total-Length", "2500"))
            .respond_with(ResponseTemplate::new(201))
            .expect(3)
            .mount(&server)
            .await;
        Mock::given(method("MOVE"))
            .and(path_regex(r"^/remote\.php/dav/uploads/me/hazuki-[^/]+/\.file$"))
            .and(header_exists("Destination"))
            .respond_with(ResponseTemplate::new(201))
            .expect(1)
            .mount(&server)
            .await;

        let nc = Nextcloud::new(&settings(&server.uri()), "app-pass").unwrap().with_chunk_size(1000);
        let file = temp_file("large", 2500);
        let (progress, seen) = recorder();
        nc.upload(&file, "g1/video.mp4", progress, &crate::cloud::control::test_control())
            .await
            .unwrap();
        let seen = seen.lock().unwrap();
        for done in [1000, 2000, 2500] {
            assert!(seen.contains(&(done, 2500)), "missing progress {done}: {seen:?}");
        }
        std::fs::remove_file(file).unwrap();
    }

    #[test]
    fn reads_uploaded_chunks() {
        let xml = r#"<?xml version="1.0"?>
<d:multistatus xmlns:d="DAV:" xmlns:s="http://sabredav.org/ns">
 <d:response><d:href>/remote.php/dav/uploads/me/hazuki-abc/</d:href>
  <d:propstat><d:prop/><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>
 <d:response><d:href>/remote.php/dav/uploads/me/hazuki-abc/00001</d:href>
  <d:propstat><d:prop><d:getcontentlength>1000</d:getcontentlength></d:prop></d:propstat></d:response>
 <d:response><d:href>/remote.php/dav/uploads/me/hazuki-abc/00002</d:href>
  <d:propstat><d:prop><d:getcontentlength>400</d:getcontentlength></d:prop></d:propstat></d:response>
</d:multistatus>"#;
        let chunks = parse_chunks(xml);
        assert_eq!(chunks.len(), 2);
        assert_eq!((chunks[&1], chunks[&2]), (1000, 400));
        // Same file, same folder; any change, another one.
        assert_eq!(upload_id("g/video.mp4", 5, 9, 1), upload_id("g/video.mp4", 5, 9, 1));
        assert_ne!(upload_id("g/video.mp4", 5, 9, 1), upload_id("g/video.mp4", 6, 9, 1));
    }

    #[tokio::test]
    async fn resumed_upload_sends_only_missing_chunks() {
        let server = server_with_user().await;
        // The folder is already there from an earlier attempt.
        Mock::given(method("MKCOL"))
            .and(path_regex(r"^/remote\.php/dav/uploads/me/hazuki-[0-9a-f]{16}$"))
            .respond_with(ResponseTemplate::new(405))
            .mount(&server)
            .await;
        // Chunk 1 arrived completely, chunk 2 only partly.
        Mock::given(method("PROPFIND"))
            .and(path_regex(r"^/remote\.php/dav/uploads/me/hazuki-[0-9a-f]{16}$"))
            .respond_with(ResponseTemplate::new(207).set_body_string(
                r#"<d:multistatus xmlns:d="DAV:"><d:response><d:href>/x/00001</d:href><d:propstat><d:prop><d:getcontentlength>1000</d:getcontentlength></d:prop></d:propstat></d:response><d:response><d:href>/x/00002</d:href><d:propstat><d:prop><d:getcontentlength>10</d:getcontentlength></d:prop></d:propstat></d:response></d:multistatus>"#,
            ))
            .mount(&server)
            .await;
        Mock::given(method("PUT"))
            .and(path_regex(r"/00001$"))
            .respond_with(ResponseTemplate::new(201))
            .expect(0)
            .mount(&server)
            .await;
        Mock::given(method("PUT"))
            .and(path_regex(r"/0000[23]$"))
            .respond_with(ResponseTemplate::new(201))
            .expect(2)
            .mount(&server)
            .await;
        Mock::given(method("MOVE"))
            .respond_with(ResponseTemplate::new(201))
            .expect(1)
            .mount(&server)
            .await;
        let nc = Nextcloud::new(&settings(&server.uri()), "app-pass").unwrap().with_chunk_size(1000);
        let file = temp_file("resume", 2500);
        let (progress, seen) = recorder();
        nc.upload(&file, "g1/video.mp4", progress, &crate::cloud::control::test_control())
            .await
            .unwrap();
        assert_eq!(seen.lock().unwrap().last(), Some(&(2500, 2500)));
        std::fs::remove_file(file).unwrap();
    }

    #[tokio::test]
    async fn nothing_is_sent_while_paused() {
        let server = server_with_user().await;
        Mock::given(method("PUT"))
            .respond_with(ResponseTemplate::new(201))
            .expect(1)
            .mount(&server)
            .await;
        let nc = Nextcloud::new(&settings(&server.uri()), "app-pass").unwrap();
        let file = temp_file("paused", 1000);
        let control = crate::cloud::control::test_control();
        control.bandwidth.set_paused(true);
        let bw = control.bandwidth.clone();
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(700)).await;
            bw.set_paused(false);
        });
        let started = std::time::Instant::now();
        nc.upload(&file, "g1/clips/p.mp4", recorder().0, &control).await.unwrap();
        assert!(started.elapsed() >= Duration::from_millis(600));
        std::fs::remove_file(file).unwrap();
    }

    #[tokio::test]
    async fn pause_mid_file_resends_it_afterwards() {
        let server = server_with_user().await;
        Mock::given(method("PUT")).respond_with(ResponseTemplate::new(201)).mount(&server).await;
        let nc = Nextcloud::new(&settings(&server.uri()), "app-pass").unwrap();
        let size = SLICE * 3;
        let file = temp_file("midpause", size);
        let control = crate::cloud::control::test_control();
        // Pause once the first slice is out; resume a little later.
        let bw = control.bandwidth.clone();
        let paused_once = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
        let progress: Progress = std::sync::Arc::new(move |sent, _| {
            if sent > 0 && !paused_once.swap(true, std::sync::atomic::Ordering::Relaxed) {
                bw.set_paused(true);
                let bw = bw.clone();
                tokio::spawn(async move {
                    tokio::time::sleep(Duration::from_millis(700)).await;
                    bw.set_paused(false);
                });
            }
        });
        let started = std::time::Instant::now();
        nc.upload(&file, "g1/clips/m.mp4", progress, &control).await.unwrap();
        assert!(started.elapsed() >= Duration::from_millis(600), "did not wait for the pause");
        let puts = server.received_requests().await.unwrap().into_iter().filter(|r| r.method.as_str() == "PUT").count();
        assert!(puts >= 1);
        std::fs::remove_file(file).unwrap();
    }

    #[tokio::test]
    async fn download_continues_partial_file() {
        let server = server_with_user().await;
        Mock::given(method("GET"))
            .and(path("/remote.php/dav/files/me/Hazuki/g1/video.mp4"))
            .and(header("Range", "bytes=1000-"))
            .respond_with(ResponseTemplate::new(206).set_body_bytes(vec![9u8; 2000]))
            .expect(1)
            .mount(&server)
            .await;
        let nc = Nextcloud::new(&settings(&server.uri()), "app-pass").unwrap();
        let out = temp_file("partial", 1000);
        let (progress, seen) = recorder();
        nc.download("g1/video.mp4", &out, progress, &crate::cloud::control::test_control()).await.unwrap();
        let data = std::fs::read(&out).unwrap();
        assert_eq!(data.len(), 3000);
        assert!(data[..1000].iter().all(|b| *b == 7) && data[1000..].iter().all(|b| *b == 9));
        assert_eq!(seen.lock().unwrap().last(), Some(&(3000, 3000)));
        let _ = std::fs::remove_file(out);
    }

    #[tokio::test]
    async fn stopped_upload_reports_cancelled() {
        let server = server_with_user().await;
        Mock::given(method("PUT")).respond_with(ResponseTemplate::new(201)).mount(&server).await;
        let nc = Nextcloud::new(&settings(&server.uri()), "app-pass").unwrap();
        let file = temp_file("cancel", 1000);
        let control = crate::cloud::control::test_control();
        control.cancel.store(true, std::sync::atomic::Ordering::Relaxed);
        let (progress, _) = recorder();
        let err = nc.upload(&file, "g1/clips/b.mp4", progress, &control).await.unwrap_err();
        assert!(crate::cloud::control::is_cancelled(&err), "{err:#}");
        std::fs::remove_file(file).unwrap();
    }

    #[tokio::test]
    async fn downloads_file_and_reports_missing() {
        let server = server_with_user().await;
        Mock::given(method("GET"))
            .and(path("/remote.php/dav/files/me/Hazuki/g1/clips/a.mp4"))
            .respond_with(ResponseTemplate::new(200).set_body_bytes(vec![7u8; 3000]))
            .mount(&server)
            .await;
        Mock::given(method("GET"))
            .and(path("/remote.php/dav/files/me/Hazuki/g1/video.mp4"))
            .respond_with(ResponseTemplate::new(404))
            .mount(&server)
            .await;
        let nc = Nextcloud::new(&settings(&server.uri()), "app-pass").unwrap();
        let out = temp_file("download-target", 0);
        let (progress, seen) = recorder();
        let control = crate::cloud::control::test_control();
        nc.download("g1/clips/a.mp4", &out, progress.clone(), &control).await.unwrap();
        assert_eq!(std::fs::read(&out).unwrap(), vec![7u8; 3000]);
        assert_eq!(seen.lock().unwrap().last(), Some(&(3000, 3000)));
        let err = nc.download("g1/video.mp4", &out, progress, &control).await.unwrap_err();
        assert!(err.to_string().contains("no longer in the cloud"));
        // Stopped by the user: the download ends with "cancelled".
        control.cancel.store(true, std::sync::atomic::Ordering::Relaxed);
        let err = nc.download("g1/clips/a.mp4", &out, recorder().0, &control).await.unwrap_err();
        assert!(crate::cloud::control::is_cancelled(&err));
        let _ = std::fs::remove_file(out);
    }

    #[tokio::test]
    async fn deletes_remote_file_and_tolerates_missing() {
        let server = server_with_user().await;
        Mock::given(method("DELETE"))
            .and(path("/remote.php/dav/files/me/Hazuki/g1/clips/a.mp4"))
            .respond_with(ResponseTemplate::new(204))
            .expect(1)
            .mount(&server)
            .await;
        Mock::given(method("DELETE"))
            .and(path("/remote.php/dav/files/me/Hazuki/g2"))
            .respond_with(ResponseTemplate::new(404))
            .mount(&server)
            .await;
        let nc = Nextcloud::new(&settings(&server.uri()), "app-pass").unwrap();
        nc.delete("g1/clips/a.mp4").await.unwrap();
        nc.delete("g2").await.unwrap();
    }

    #[tokio::test]
    async fn bad_password_is_reported() {
        let server = MockServer::start().await;
        Mock::given(method("GET"))
            .respond_with(ResponseTemplate::new(401))
            .mount(&server)
            .await;
        let nc = Nextcloud::new(&settings(&server.uri()), "wrong").unwrap();
        let err = nc.test().await.unwrap_err().to_string();
        assert!(err.contains("app password"), "{err}");
    }
}
