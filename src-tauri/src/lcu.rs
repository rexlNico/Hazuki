//! League Client (LCU) API access.
//!
//! The client exposes a local HTTPS API on a random port protected by a random
//! token. Both are discovered from the `LeagueClientUx.exe` command line, or
//! from the `lockfile` in the install directory as a fallback.

use std::path::{Path, PathBuf};
use std::time::Duration;

use anyhow::{Context, Result, anyhow};
use serde::de::DeserializeOwned;
use sysinfo::{ProcessRefreshKind, ProcessesToUpdate, System, UpdateKind};

const CLIENT_PROCESS: &str = "LeagueClientUx.exe";
const DEFAULT_INSTALL_DIRS: &[&str] = &[
    r"C:\Riot Games\League of Legends",
    r"D:\Riot Games\League of Legends",
];

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Credentials {
    pub port: u16,
    pub token: String,
}

/// Locate the running client and its API credentials.
pub fn discover() -> Option<Credentials> {
    let mut sys = System::new();
    sys.refresh_processes_specifics(
        ProcessesToUpdate::All,
        true,
        ProcessRefreshKind::nothing()
            .with_cmd(UpdateKind::OnlyIfNotSet)
            .with_exe(UpdateKind::OnlyIfNotSet),
    );

    let mut install_dirs: Vec<PathBuf> = Vec::new();
    for process in sys.processes().values() {
        if !process.name().eq_ignore_ascii_case(CLIENT_PROCESS) {
            continue;
        }
        let args: Vec<String> = process
            .cmd()
            .iter()
            .map(|a| a.to_string_lossy().into_owned())
            .collect();
        if let Some(creds) = parse_args(&args) {
            return Some(creds);
        }
        if let Some(dir) = arg_value(&args, "--install-directory=") {
            install_dirs.push(PathBuf::from(dir));
        }
        if let Some(dir) = process.exe().and_then(Path::parent) {
            install_dirs.push(dir.to_path_buf());
        }
    }

    // No readable command line (e.g. client running elevated): try lockfiles.
    install_dirs.extend(DEFAULT_INSTALL_DIRS.iter().map(PathBuf::from));
    install_dirs
        .iter()
        .find_map(|dir| read_lockfile(&dir.join("lockfile")).ok())
}

fn arg_value<'a>(args: &'a [String], prefix: &str) -> Option<&'a str> {
    args.iter()
        .find_map(|a| a.trim_matches('"').strip_prefix(prefix))
}

fn parse_args(args: &[String]) -> Option<Credentials> {
    let port = arg_value(args, "--app-port=")?.parse().ok()?;
    let token = arg_value(args, "--remoting-auth-token=")?.to_string();
    Some(Credentials { port, token })
}

/// Lockfile format: `name:pid:port:password:protocol`.
fn read_lockfile(path: &Path) -> Result<Credentials> {
    let content = std::fs::read_to_string(path)?;
    parse_lockfile(&content)
}

fn parse_lockfile(content: &str) -> Result<Credentials> {
    let parts: Vec<&str> = content.trim().split(':').collect();
    if parts.len() < 5 {
        return Err(anyhow!("malformed lockfile"));
    }
    Ok(Credentials {
        port: parts[2].parse().context("lockfile port")?,
        token: parts[3].to_string(),
    })
}

/// Thin authenticated client for the LCU REST API.
#[derive(Clone)]
pub struct LcuClient {
    http: reqwest::Client,
    creds: Credentials,
}

impl LcuClient {
    pub fn new(creds: Credentials) -> Result<Self> {
        let http = reqwest::Client::builder()
            // The client uses a self-signed Riot certificate on localhost.
            .danger_accept_invalid_certs(true)
            .timeout(Duration::from_secs(5))
            .build()?;
        Ok(Self { http, creds })
    }

    pub fn credentials(&self) -> &Credentials {
        &self.creds
    }

    pub async fn get<T: DeserializeOwned>(&self, path: &str) -> Result<T> {
        let url = format!("https://127.0.0.1:{}{}", self.creds.port, path);
        let res = self
            .http
            .get(&url)
            .basic_auth("riot", Some(&self.creds.token))
            .send()
            .await?
            .error_for_status()?;
        Ok(res.json().await?)
    }

    /// Current gameflow phase, e.g. `Lobby`, `ChampSelect`, `InProgress`, `EndOfGame`.
    pub async fn gameflow_phase(&self) -> Result<String> {
        self.get("/lol-gameflow/v1/gameflow-phase").await
    }

    /// Full gameflow session (queue, map, game id, ...).
    pub async fn gameflow_session(&self) -> Result<serde_json::Value> {
        self.get("/lol-gameflow/v1/session").await
    }

    /// End-of-game stats block; only available after the game has finished.
    pub async fn eog_stats(&self) -> Result<serde_json::Value> {
        self.get("/lol-end-of-game/v1/eog-stats-block").await
    }

    /// Ranked standing in every queue.
    pub async fn ranked_stats(&self) -> Result<Vec<crate::rank::RankEntry>> {
        let stats: serde_json::Value = self.get("/lol-ranked/v1/current-ranked-stats").await?;
        Ok(crate::rank::parse(&stats))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_command_line() {
        let args = vec![
            "LeagueClientUx.exe".to_string(),
            "--remoting-auth-token=abc123".to_string(),
            "\"--app-port=51234\"".to_string(),
        ];
        assert_eq!(
            parse_args(&args),
            Some(Credentials { port: 51234, token: "abc123".into() })
        );
    }

    #[test]
    fn parses_lockfile() {
        let creds = parse_lockfile("LeagueClient:1234:51234:secret:https").unwrap();
        assert_eq!(creds, Credentials { port: 51234, token: "secret".into() });
        assert!(parse_lockfile("garbage").is_err());
    }
}
