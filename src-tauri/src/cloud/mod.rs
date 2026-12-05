//! Cloud backup of recordings and clips to Nextcloud (WebDAV) or S3-compatible
//! storage (AWS S3, Cloudflare R2, MinIO, ...).
//!
//! Remote layout mirrors the local one:
//! `<folder or prefix>/<game id>/{video.mp4, game.json, clips/<file>}`.
//! Secrets (app password / secret key) live in the Windows Credential Manager,
//! never in the settings file.

pub mod control;
pub mod nextcloud;
pub mod s3;

use std::path::Path;

use anyhow::{Context, Result, bail};
use serde::{Deserialize, Serialize};

const KEYRING_SERVICE: &str = "Hazuki";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum CloudProvider {
    #[default]
    None,
    Nextcloud,
    S3,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct NextcloudSettings {
    /// e.g. `https://cloud.example.com` (subpath installs work too).
    pub url: String,
    /// Login name (may be an email); the WebDAV user id is resolved from it.
    pub username: String,
    /// Remote folder that receives the games.
    pub folder: String,
}

impl Default for NextcloudSettings {
    fn default() -> Self {
        Self { url: String::new(), username: String::new(), folder: "Hazuki".into() }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct S3Settings {
    /// e.g. `https://<account>.r2.cloudflarestorage.com` or `https://s3.eu-central-1.amazonaws.com`.
    pub endpoint: String,
    /// `auto` for R2.
    pub region: String,
    pub bucket: String,
    pub access_key_id: String,
    /// Key prefix ("folder") inside the bucket.
    pub prefix: String,
    /// Path-style URLs (`endpoint/bucket/key`); needed by R2 and MinIO.
    pub path_style: bool,
}

impl Default for S3Settings {
    fn default() -> Self {
        Self {
            endpoint: String::new(),
            region: "auto".into(),
            bucket: String::new(),
            access_key_id: String::new(),
            prefix: "hazuki".into(),
            path_style: true,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct CloudSettings {
    pub provider: CloudProvider,
    pub nextcloud: NextcloudSettings,
    pub s3: S3Settings,
    /// Upload every new clip automatically.
    pub auto_upload_clips: bool,
    /// Upload each full recording (plus game data) after the game.
    pub auto_upload_recordings: bool,
    /// Hold uploads while a game is being recorded, to avoid lag.
    pub pause_while_playing: bool,
    /// Upload speed limit in Mbit/s; 0 = unlimited.
    pub max_upload_mbps: f64,
    /// Download speed limit in Mbit/s; 0 = unlimited.
    pub max_download_mbps: f64,
}

impl Default for CloudSettings {
    fn default() -> Self {
        Self {
            provider: CloudProvider::None,
            nextcloud: NextcloudSettings::default(),
            s3: S3Settings::default(),
            auto_upload_clips: false,
            auto_upload_recordings: false,
            pause_while_playing: true,
            max_upload_mbps: 0.0,
            max_download_mbps: 0.0,
        }
    }
}

impl CloudSettings {
    pub fn enabled(&self) -> bool {
        self.provider != CloudProvider::None
    }

    pub fn validate(&self) -> Result<()> {
        if !(self.max_upload_mbps >= 0.0 && self.max_upload_mbps.is_finite()) {
            bail!("upload limit must be 0 (unlimited) or more");
        }
        if !(self.max_download_mbps >= 0.0 && self.max_download_mbps.is_finite()) {
            bail!("download limit must be 0 (unlimited) or more");
        }
        match self.provider {
            CloudProvider::None => {}
            CloudProvider::Nextcloud => {
                let n = &self.nextcloud;
                if !(n.url.starts_with("https://") || n.url.starts_with("http://")) {
                    bail!("Nextcloud URL must start with https://");
                }
                if n.username.trim().is_empty() {
                    bail!("Nextcloud username is required");
                }
            }
            CloudProvider::S3 => {
                let s = &self.s3;
                if !(s.endpoint.starts_with("https://") || s.endpoint.starts_with("http://")) {
                    bail!("S3 endpoint must start with https://");
                }
                if s.bucket.trim().is_empty() || s.access_key_id.trim().is_empty() {
                    bail!("S3 bucket and access key ID are required");
                }
            }
        }
        Ok(())
    }

    /// Keyring account for this provider's secret.
    fn secret_account(provider: CloudProvider) -> Option<&'static str> {
        match provider {
            CloudProvider::None => None,
            CloudProvider::Nextcloud => Some("nextcloud-app-password"),
            CloudProvider::S3 => Some("s3-secret-access-key"),
        }
    }
}

pub fn set_secret(provider: CloudProvider, secret: &str) -> Result<()> {
    let account = CloudSettings::secret_account(provider).context("no provider selected")?;
    let entry = keyring::Entry::new(KEYRING_SERVICE, account)?;
    if secret.is_empty() {
        let _ = entry.delete_credential();
    } else {
        entry.set_password(secret)?;
    }
    Ok(())
}

pub fn get_secret(provider: CloudProvider) -> Option<String> {
    let account = CloudSettings::secret_account(provider)?;
    keyring::Entry::new(KEYRING_SERVICE, account)
        .ok()?
        .get_password()
        .ok()
        .filter(|s| !s.is_empty())
}

/// Upload progress callback: `(bytes sent, total bytes)`.
pub type Progress = std::sync::Arc<dyn Fn(u64, u64) + Send + Sync>;

pub use control::UploadControl;

/// A configured destination.
pub enum CloudTarget {
    Nextcloud(nextcloud::Nextcloud),
    S3(s3::S3Target),
}

impl CloudTarget {
    pub fn from_settings(cloud: &CloudSettings) -> Result<Self> {
        cloud.validate()?;
        let secret = get_secret(cloud.provider).context("no password/secret saved for this provider")?;
        Ok(match cloud.provider {
            CloudProvider::None => bail!("cloud upload is not configured"),
            CloudProvider::Nextcloud => Self::Nextcloud(nextcloud::Nextcloud::new(&cloud.nextcloud, &secret)?),
            CloudProvider::S3 => Self::S3(s3::S3Target::new(&cloud.s3, &secret)?),
        })
    }

    /// Check credentials and that the destination is writable.
    pub async fn test(&self) -> Result<String> {
        match self {
            Self::Nextcloud(n) => n.test().await,
            Self::S3(s) => s.test().await,
        }
    }

    /// Upload `local` to `<base>/<remote>` (`remote` uses `/` separators).
    pub async fn upload(&self, local: &Path, remote: &str, progress: Progress, control: &UploadControl) -> Result<()> {
        match self {
            Self::Nextcloud(n) => n.upload(local, remote, progress, control).await,
            Self::S3(s) => s.upload(local, remote, progress, control).await,
        }
    }

    /// Download `<base>/<remote>` to `local` (overwritten), honouring the
    /// control's speed limit, pause and stop.
    pub async fn download(&self, remote: &str, local: &Path, progress: Progress, control: &UploadControl) -> Result<()> {
        match self {
            Self::Nextcloud(n) => n.download(remote, local, progress, control).await,
            Self::S3(s) => s.download(remote, local, progress, control).await,
        }
    }

    /// Delete one remote file; a missing file is not an error.
    pub async fn delete_file(&self, remote: &str) -> Result<()> {
        match self {
            Self::Nextcloud(n) => n.delete(remote).await,
            Self::S3(s) => s.delete_file(remote).await,
        }
    }

    /// Delete a remote folder (e.g. a whole game) and everything in it.
    pub async fn delete_dir(&self, remote: &str) -> Result<()> {
        match self {
            Self::Nextcloud(n) => n.delete(remote).await,
            Self::S3(s) => s.delete_prefix(remote).await,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Round-trips a throwaway entry through the real OS credential store.
    #[test]
    #[cfg(windows)]
    fn credential_manager_round_trip() {
        let entry = keyring::Entry::new(KEYRING_SERVICE, "hazuki-selftest").unwrap();
        entry.set_password("s3cret").unwrap();
        assert_eq!(entry.get_password().unwrap(), "s3cret");
        entry.delete_credential().unwrap();
        assert!(entry.get_password().is_err());
    }

    #[test]
    fn validates_provider_fields() {
        let mut c = CloudSettings::default();
        assert!(c.validate().is_ok());
        c.provider = CloudProvider::Nextcloud;
        assert!(c.validate().is_err());
        c.nextcloud.url = "https://cloud.example.com".into();
        c.nextcloud.username = "me".into();
        assert!(c.validate().is_ok());
        c.provider = CloudProvider::S3;
        assert!(c.validate().is_err());
    }
}
