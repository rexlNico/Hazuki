//! S3-compatible upload (AWS S3, Cloudflare R2, MinIO, ...), multipart for
//! large files via rust-s3.

use std::path::Path;
use std::pin::Pin;
use std::task::{Context as TaskContext, Poll};

use anyhow::{Context, Result, bail};
use s3::creds::Credentials;
use s3::{Bucket, Region};
use tokio::io::{AsyncRead, ReadBuf};

use super::{Gate, Progress, S3Settings};

pub struct S3Target {
    bucket: Box<Bucket>,
    prefix: String,
}

impl S3Target {
    pub fn new(settings: &S3Settings, secret_key: &str) -> Result<Self> {
        let region = Region::Custom {
            region: if settings.region.trim().is_empty() { "auto".into() } else { settings.region.trim().into() },
            endpoint: settings.endpoint.trim().trim_end_matches('/').into(),
        };
        let creds = Credentials::new(Some(settings.access_key_id.trim()), Some(secret_key), None, None, None)?;
        let mut bucket = Bucket::new(settings.bucket.trim(), region, creds)?;
        if settings.path_style {
            bucket = bucket.with_path_style();
        }
        Ok(Self { bucket, prefix: settings.prefix.trim_matches(['/', ' ']).to_string() })
    }

    fn key(&self, remote: &str) -> String {
        if self.prefix.is_empty() { remote.to_string() } else { format!("{}/{remote}", self.prefix) }
    }

    pub async fn test(&self) -> Result<String> {
        // Write and remove a tiny marker object: proves credentials and write access.
        let key = self.key(".hazuki-connection-test");
        let res = self.bucket.put_object(&key, b"ok").await.context("upload to bucket failed")?;
        if !(200..300).contains(&res.status_code()) {
            bail!("bucket returned {}", res.status_code());
        }
        let _ = self.bucket.delete_object(&key).await;
        Ok(format!("Connected; uploads go to {}/{}", self.bucket.name(), self.prefix))
    }

    pub async fn upload(&self, local: &Path, remote: &str, progress: Progress<'_>, gate: Gate<'_>) -> Result<()> {
        gate().await;
        let file = tokio::fs::File::open(local)
            .await
            .with_context(|| format!("cannot open {}", local.display()))?;
        let total = file.metadata().await?.len();
        let mut reader = CountingReader { inner: file, read: 0, total, progress };
        self.bucket
            .put_object_stream(&mut reader, self.key(remote))
            .await
            .context("S3 upload failed")?;
        progress(total, total);
        Ok(())
    }
}

/// Reports bytes read (≈ bytes handed to the uploader) as progress.
struct CountingReader<'a, R> {
    inner: R,
    read: u64,
    total: u64,
    progress: Progress<'a>,
}

impl<R: AsyncRead + Unpin> AsyncRead for CountingReader<'_, R> {
    fn poll_read(mut self: Pin<&mut Self>, cx: &mut TaskContext<'_>, buf: &mut ReadBuf<'_>) -> Poll<std::io::Result<()>> {
        let before = buf.filled().len();
        let poll = Pin::new(&mut self.inner).poll_read(cx, buf);
        if let Poll::Ready(Ok(())) = &poll {
            let n = (buf.filled().len() - before) as u64;
            if n > 0 {
                self.read += n;
                (self.progress)(self.read.min(self.total), self.total);
            }
        }
        poll
    }
}
