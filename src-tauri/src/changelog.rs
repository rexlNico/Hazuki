//! What changed in each release, read from the repository's commit history.
//! Every release is an empty "Release vX.Y.Z" commit on top of the commits
//! it ships, so the commits between two release commits belong to the newer
//! one. One GitHub request covers the last ~100 commits.

use std::sync::Mutex;
use std::time::{Duration, Instant};

use anyhow::{Context, Result};
use serde::Serialize;
use serde_json::Value;

const COMMITS_URL: &str = "https://api.github.com/repos/rexlNico/Hazuki/commits?sha=main&per_page=100";
const RELEASES_URL: &str = "https://api.github.com/repos/rexlNico/Hazuki/releases?per_page=30";
/// GitHub allows 60 anonymous requests an hour; don't ask more than needed.
const CACHE_FOR: Duration = Duration::from_secs(15 * 60);

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Change {
    pub title: String,
    /// Bullet points / paragraphs from the commit message body.
    pub details: Vec<String>,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Release {
    /// Without the leading `v`.
    pub version: String,
    pub date: String,
    pub changes: Vec<Change>,
}

/// The published notes of one release (Markdown, written for players).
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ReleaseNotes {
    pub version: String,
    pub date: String,
    pub notes: String,
}

static CACHE: Mutex<Option<(Instant, Vec<Release>)>> = Mutex::new(None);
static NOTES_CACHE: Mutex<Option<(Instant, Vec<ReleaseNotes>)>> = Mutex::new(None);

async fn github(url: &str) -> Result<Vec<Value>> {
    let client = reqwest::Client::builder().timeout(Duration::from_secs(15)).build()?;
    let res = client
        .get(url)
        .header("User-Agent", concat!("Hazuki/", env!("CARGO_PKG_VERSION")))
        .header("Accept", "application/vnd.github+json")
        .send()
        .await
        .context("cannot reach GitHub")?;
    if !res.status().is_success() {
        anyhow::bail!("GitHub returned {}", res.status());
    }
    res.json().await.context("unexpected GitHub response")
}

pub async fn releases() -> Result<Vec<Release>> {
    if let Some((at, list)) = CACHE.lock().unwrap().as_ref()
        && at.elapsed() < CACHE_FOR
    {
        return Ok(list.clone());
    }
    let list = group(&github(COMMITS_URL).await?);
    *CACHE.lock().unwrap() = Some((Instant::now(), list.clone()));
    Ok(list)
}

/// Notes of the published releases, newest first.
pub async fn notes() -> Result<Vec<ReleaseNotes>> {
    if let Some((at, list)) = NOTES_CACHE.lock().unwrap().as_ref()
        && at.elapsed() < CACHE_FOR
    {
        return Ok(list.clone());
    }
    let list = published_notes(&github(RELEASES_URL).await?);
    *NOTES_CACHE.lock().unwrap() = Some((Instant::now(), list.clone()));
    Ok(list)
}

/// GitHub releases → notes, skipping drafts and pre-releases.
fn published_notes(releases: &[Value]) -> Vec<ReleaseNotes> {
    releases
        .iter()
        .filter(|r| !r["draft"].as_bool().unwrap_or(false) && !r["prerelease"].as_bool().unwrap_or(false))
        .filter_map(|r| {
            let tag = r["tag_name"].as_str()?;
            Some(ReleaseNotes {
                version: tag.trim_start_matches('v').to_string(),
                date: r["published_at"].as_str().unwrap_or_default().to_string(),
                notes: r["body"].as_str().unwrap_or_default().replace("\r\n", "\n").trim().to_string(),
            })
        })
        .collect()
}

/// Commits (newest first, GitHub API shape) → releases (newest first).
/// Commits newer than the latest release aren't released yet and are left out.
fn group(commits: &[Value]) -> Vec<Release> {
    let mut out: Vec<Release> = Vec::new();
    for c in commits {
        let message = c["commit"]["message"].as_str().unwrap_or_default();
        let date = c["commit"]["author"]["date"].as_str().unwrap_or_default();
        let (title, body) = message.split_once('\n').unwrap_or((message, ""));
        let title = title.trim();
        if let Some(version) = title.strip_prefix("Release v") {
            out.push(Release { version: version.trim().to_string(), date: date.to_string(), changes: Vec::new() });
            continue;
        }
        if let Some(release) = out.last_mut() {
            release.changes.push(Change { title: title.to_string(), details: details(body) });
        }
    }
    out
}

/// Commit body → points: `- ` lines start a new point, wrapped lines continue it.
fn details(body: &str) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    let mut open = false;
    for line in body.lines() {
        let line = line.trim();
        if line.is_empty() {
            open = false;
            continue;
        }
        if line.starts_with("Co-Authored-By:") || line.starts_with("Signed-off-by:") {
            continue;
        }
        if let Some(point) = line.strip_prefix("- ").or_else(|| line.strip_prefix("* ")) {
            out.push(point.to_string());
            open = true;
        } else if open && let Some(last) = out.last_mut() {
            last.push(' ');
            last.push_str(line);
        } else {
            out.push(line.to_string());
            open = true;
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn commit(message: &str) -> Value {
        serde_json::json!({ "commit": { "message": message, "author": { "date": "2026-12-05T20:00:00Z" } } })
    }

    #[test]
    fn groups_commits_under_release_commits() {
        let commits = [
            commit("Unreleased work"),
            commit("Release v0.1.10\n\nCo-Authored-By: Claude <x@y>"),
            commit("Show stats first\n\nCo-Authored-By: Claude <x@y>"),
            commit("Release v0.1.9"),
            commit(
                "Clips tab\n\n- New Clips tab lists every clip,\n  grouped by game.\n- Cloud menu.\n\nCo-Authored-By: Claude <x@y>",
            ),
            commit("Fix A"),
            commit("Release v0.1.8"),
        ];
        let list = group(&commits);
        let versions: Vec<&str> = list.iter().map(|r| r.version.as_str()).collect();
        assert_eq!(versions, ["0.1.10", "0.1.9", "0.1.8"]);
        assert_eq!(list[0].changes, [Change { title: "Show stats first".into(), details: vec![] }]);
        assert_eq!(list[1].changes.len(), 2);
        assert_eq!(list[1].changes[0].details, ["New Clips tab lists every clip, grouped by game.", "Cloud menu."]);
        assert!(list[2].changes.is_empty());
    }

    #[test]
    fn reads_published_release_notes() {
        let releases = [
            serde_json::json!({"tag_name": "v0.1.14", "draft": true, "body": "x"}),
            serde_json::json!({"tag_name": "v0.1.13", "draft": false, "prerelease": false,
                "published_at": "2026-12-05T22:00:00Z", "body": "## New\r\n- Transfers tab\r\n"}),
        ];
        let notes = published_notes(&releases);
        assert_eq!(notes.len(), 1);
        assert_eq!(notes[0].version, "0.1.13");
        assert_eq!(notes[0].notes, "## New\n- Transfers tab");
    }

    /// Manual check against GitHub: `cargo test fetch_changelog -- --ignored --nocapture`
    #[tokio::test]
    #[ignore]
    async fn fetch_changelog() {
        for n in notes().await.unwrap().iter().take(2) {
            println!("notes {} ({}):\n{}", n.version, n.date, n.notes);
        }
        for r in releases().await.unwrap().iter().take(3) {
            println!("{} ({})", r.version, r.date);
            for c in &r.changes {
                println!("  {} {:?}", c.title, c.details);
            }
        }
    }
}
