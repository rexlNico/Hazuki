//! S3-compatible upload (AWS S3, Cloudflare R2, MinIO, ...), multipart for
//! large files via rust-s3.

use std::future::Future;
use std::path::Path;
use std::pin::Pin;
use std::task::{Context as TaskContext, Poll};

use anyhow::{Context, Result, bail};
use s3::creds::Credentials;
use s3::{Bucket, Region};
use tokio::io::{AsyncRead, ReadBuf};

use super::control::{Cancelled, SLICE, UploadControl};
use super::{Progress, S3Settings};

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

    pub async fn upload(&self, local: &Path, remote: &str, progress: Progress, control: &UploadControl) -> Result<()> {
        let file = tokio::fs::File::open(local)
            .await
            .with_context(|| format!("cannot open {}", local.display()))?;
        let total = file.metadata().await?.len();
        let mut reader = ThrottledReader {
            inner: file,
            control: control.clone(),
            pending: None,
            granted: 0,
            read: 0,
            total,
            progress: progress.clone(),
        };
        let result = self.bucket.put_object_stream(&mut reader, self.key(remote)).await;
        if control.is_cancelled() {
            bail!(Cancelled);
        }
        result.context("S3 upload failed")?;
        progress(total, total);
        Ok(())
    }

    pub async fn download(&self, remote: &str, local: &Path, progress: Progress, control: &UploadControl) -> Result<()> {
        use futures_util::StreamExt;
        use tokio::io::AsyncWriteExt;
        let key = self.key(remote);
        let total = match self.bucket.head_object(&key).await {
            Ok((head, _)) => head.content_length.unwrap_or(0).max(0) as u64,
            Err(e) => bail!("the file is not in the bucket ({e})"),
        };
        let mut stream = self.bucket.get_object_stream(&key).await.context("S3 download failed")?;
        let mut file = tokio::fs::File::create(local).await?;
        let mut done = 0u64;
        progress(0, total);
        while let Some(chunk) = stream.next().await {
            let chunk = chunk.context("download interrupted")?;
            control.acquire(chunk.len()).await?;
            file.write_all(&chunk).await?;
            done += chunk.len() as u64;
            progress(done, total.max(done));
        }
        file.flush().await?;
        progress(done, done);
        Ok(())
    }

    pub async fn delete_file(&self, remote: &str) -> Result<()> {
        // S3 deletes are idempotent: a missing key is not an error.
        self.bucket.delete_object(self.key(remote)).await.context("S3 delete failed")?;
        Ok(())
    }

    /// Delete every object under `<prefix>/<remote>/`.
    pub async fn delete_prefix(&self, remote: &str) -> Result<()> {
        let prefix = format!("{}/", self.key(remote).trim_end_matches('/'));
        let pages = self.bucket.list(prefix, None).await.context("S3 list failed")?;
        for object in pages.iter().flat_map(|p| &p.contents) {
            self.bucket.delete_object(&object.key).await.context("S3 delete failed")?;
        }
        Ok(())
    }
}

type Acquire = Pin<Box<dyn Future<Output = Result<()>> + Send>>;

/// Releases file data to the uploader only as fast as the upload control
/// allows (speed limit, pause, stop), and reports progress.
struct ThrottledReader<R> {
    inner: R,
    control: UploadControl,
    pending: Option<Acquire>,
    /// Bytes we may still read before acquiring again.
    granted: usize,
    read: u64,
    total: u64,
    progress: Progress,
}

impl<R: AsyncRead + Unpin> AsyncRead for ThrottledReader<R> {
    fn poll_read(mut self: Pin<&mut Self>, cx: &mut TaskContext<'_>, buf: &mut ReadBuf<'_>) -> Poll<std::io::Result<()>> {
        let this = &mut *self;
        if this.granted == 0 {
            let want = SLICE.min(buf.remaining()).max(1);
            let control = this.control.clone();
            let fut = this.pending.get_or_insert_with(|| Box::pin(async move { control.acquire(want).await }));
            match fut.as_mut().poll(cx) {
                Poll::Pending => return Poll::Pending,
                Poll::Ready(Err(e)) => {
                    this.pending = None;
                    return Poll::Ready(Err(std::io::Error::other(e.to_string())));
                }
                Poll::Ready(Ok(())) => {
                    this.pending = None;
                    this.granted = want;
                }
            }
        }

        let limit = this.granted.min(buf.remaining());
        let mut limited = buf.take(limit);
        let poll = Pin::new(&mut this.inner).poll_read(cx, &mut limited);
        let n = limited.filled().len();
        if let Poll::Ready(Ok(())) = &poll {
            // SAFETY: `limited` wrote `n` initialized bytes into `buf`'s unfilled part.
            unsafe { buf.assume_init(n) };
            buf.advance(n);
            this.granted -= n;
            if n > 0 {
                this.read += n as u64;
                (this.progress)(this.read.min(this.total), this.total);
            }
        }
        poll
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::AsyncReadExt;

    #[tokio::test]
    async fn throttled_reader_passes_all_bytes_through() {
        let data: Vec<u8> = (0..(SLICE * 2 + 123)).map(|i| (i % 251) as u8).collect();
        let progress: Progress = std::sync::Arc::new(|_, _| {});
        let mut reader = ThrottledReader {
            inner: std::io::Cursor::new(data.clone()),
            control: crate::cloud::control::test_control(),
            pending: None,
            granted: 0,
            read: 0,
            total: data.len() as u64,
            progress,
        };
        let mut out = Vec::new();
        reader.read_to_end(&mut out).await.unwrap();
        assert_eq!(out, data);
    }
}
