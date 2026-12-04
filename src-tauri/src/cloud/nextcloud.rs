//! Nextcloud upload over WebDAV.
//!
//! Small files are a single `PUT`. Larger files use Nextcloud's chunked
//! upload v2 (`MKCOL` an upload folder, `PUT` numbered chunks, `MOVE .file`
//! into place), which avoids server/proxy request-size limits and lets the
//! upload pause between chunks.

use std::path::Path;
use std::time::Duration;

use anyhow::{Context, Result, bail};
use reqwest::{Method, StatusCode};
use tokio::io::AsyncReadExt;
use tokio::sync::OnceCell;

use super::{Gate, NextcloudSettings, Progress};

/// Files above this use chunked upload; also the chunk size.
const DEFAULT_CHUNK: usize = 50 * 1024 * 1024;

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

    pub async fn upload(&self, local: &Path, remote: &str, progress: Progress<'_>, gate: Gate<'_>) -> Result<()> {
        let mut file = tokio::fs::File::open(local)
            .await
            .with_context(|| format!("cannot open {}", local.display()))?;
        let total = file.metadata().await?.len();
        if let Some((dir, _)) = remote.rsplit_once('/') {
            self.ensure_dirs(dir).await?;
        } else {
            self.ensure_dirs("").await?;
        }
        let dest = self.files_url(remote).await?;

        if total as usize <= self.chunk_size {
            let mut body = Vec::with_capacity(total as usize);
            file.read_to_end(&mut body).await?;
            let res = self.request(Method::PUT, &dest).body(body).send().await?;
            if !res.status().is_success() {
                bail!("upload failed: {}", res.status());
            }
            progress(total, total);
            return Ok(());
        }

        // Chunked upload v2.
        let user = self.user_id().await?.to_string();
        let upload_dir = format!(
            "{}/remote.php/dav/uploads/{}/hazuki-{}",
            self.base,
            encode_segment(&user),
            uuid_like()
        );
        let res = self
            .request(Method::from_bytes(b"MKCOL")?, &upload_dir)
            .header("Destination", &dest)
            .send()
            .await?;
        if !res.status().is_success() {
            bail!("could not start chunked upload: {}", res.status());
        }

        let result = async {
            let mut sent: u64 = 0;
            let mut index = 1;
            let mut buf = vec![0u8; self.chunk_size];
            loop {
                let mut filled = 0;
                while filled < buf.len() {
                    let n = file.read(&mut buf[filled..]).await?;
                    if n == 0 {
                        break;
                    }
                    filled += n;
                }
                if filled == 0 {
                    break;
                }
                gate().await;
                let res = self
                    .request(Method::PUT, &format!("{upload_dir}/{index:05}"))
                    .header("Destination", &dest)
                    .header("OC-Total-Length", total.to_string())
                    .body(buf[..filled].to_vec())
                    .send()
                    .await?;
                if !res.status().is_success() {
                    bail!("chunk {index} failed: {}", res.status());
                }
                sent += filled as u64;
                progress(sent, total);
                index += 1;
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

        if result.is_err() {
            // Best effort: drop the partial upload folder.
            let _ = self.request(Method::DELETE, &upload_dir).send().await;
        }
        result
    }
}

/// Unique-enough id for an upload folder.
fn uuid_like() -> String {
    use std::time::{SystemTime, UNIX_EPOCH};
    let nanos = SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_nanos();
    format!("{nanos:x}-{:x}", std::process::id())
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

    fn open_gate() -> super::super::futures_gate::GateFuture {
        Box::pin(async {})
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
        let seen = Mutex::new(Vec::new());
        nc.upload(&file, "g1/clips/a.mp4", &|s, t| seen.lock().unwrap().push((s, t)), &open_gate)
            .await
            .unwrap();
        assert_eq!(seen.into_inner().unwrap(), [(1000, 1000)]);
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
        let seen = Mutex::new(Vec::new());
        nc.upload(&file, "g1/video.mp4", &|s, t| seen.lock().unwrap().push((s, t)), &open_gate)
            .await
            .unwrap();
        assert_eq!(seen.into_inner().unwrap(), [(1000, 2500), (2000, 2500), (2500, 2500)]);
        std::fs::remove_file(file).unwrap();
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
