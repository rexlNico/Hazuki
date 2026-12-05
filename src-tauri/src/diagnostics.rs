//! Log viewer and problem reports.
//!
//! Reports are plain text (version, system, settings, recent log) with
//! personal details removed, so they can be attached to a GitHub issue as-is.

use std::path::{Path, PathBuf};

use anyhow::{Context, Result};
use serde::Serialize;
use tauri::{AppHandle, Manager};

use crate::settings::Settings;

pub const ISSUES_URL: &str = "https://github.com/rexlNico/Hazuki/issues/new";
/// Log lines included in a report.
const REPORT_LOG_LINES: usize = 1500;

pub fn log_dir(app: &AppHandle) -> Result<PathBuf> {
    Ok(app.path().app_log_dir()?)
}

/// The log file currently being written (newest `.log` in the log folder).
fn current_log(app: &AppHandle) -> Result<PathBuf> {
    let dir = log_dir(app)?;
    std::fs::read_dir(&dir)
        .with_context(|| format!("no log folder at {}", dir.display()))?
        .flatten()
        .filter(|e| e.path().extension().is_some_and(|x| x == "log"))
        .max_by_key(|e| e.metadata().and_then(|m| m.modified()).ok())
        .map(|e| e.path())
        .context("no log file yet")
}

/// Last `n` lines of `text`.
fn tail(text: &str, n: usize) -> Vec<&str> {
    let lines: Vec<&str> = text.lines().collect();
    lines[lines.len().saturating_sub(n)..].to_vec()
}

/// Replace the user's home folder (contains their Windows user name).
fn redact_paths(text: &str) -> String {
    let Some(home) = dirs::home_dir() else { return text.to_string() };
    let home = home.display().to_string();
    // Paths show up with both separators and in different cases.
    let mut out = text.to_string();
    for variant in [home.clone(), home.replace('\\', "/"), home.to_lowercase(), home.to_lowercase().replace('\\', "/")] {
        out = out.replace(&variant, "%USERPROFILE%");
    }
    out
}

/// The last `lines` lines of the current log, home folder removed.
pub fn read_log(app: &AppHandle, lines: usize) -> Result<Vec<String>> {
    let text = std::fs::read(current_log(app)?)?;
    let text = String::from_utf8_lossy(&text);
    Ok(tail(&text, lines).into_iter().map(redact_paths).collect())
}

/// Settings without anything that identifies the user or their storage.
fn redacted_settings(settings: &Settings) -> serde_json::Value {
    let mut s = settings.clone();
    let hide = |v: &mut String| {
        if !v.is_empty() {
            *v = "<set>".into();
        }
    };
    hide(&mut s.cloud.nextcloud.url);
    hide(&mut s.cloud.nextcloud.username);
    hide(&mut s.cloud.s3.endpoint);
    hide(&mut s.cloud.s3.bucket);
    hide(&mut s.cloud.s3.access_key_id);
    let mut json = serde_json::to_value(&s).unwrap_or_default();
    json["recordingsDir"] = redact_paths(&settings.recordings_dir.display().to_string()).into();
    json
}

fn system_info() -> Vec<(String, String)> {
    use sysinfo::System;
    let mut sys = System::new();
    sys.refresh_memory();
    sys.refresh_cpu_list(sysinfo::CpuRefreshKind::nothing());
    vec![
        ("OS".into(), System::long_os_version().unwrap_or_else(|| "unknown".into())),
        ("CPU".into(), sys.cpus().first().map(|c| c.brand().trim().to_string()).unwrap_or_default()),
        ("CPU threads".into(), sys.cpus().len().to_string()),
        ("RAM".into(), format!("{:.1} GB", sys.total_memory() as f64 / 1024f64.powi(3))),
    ]
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Report {
    pub path: String,
    /// Short summary for the GitHub issue body.
    pub summary: String,
}

/// Write a report file into the log folder.
pub fn create_report(app: &AppHandle, settings: &Settings) -> Result<Report> {
    let version = app.package_info().version.to_string();
    let mut summary = format!("Hazuki {version}\n");
    for (k, v) in system_info() {
        summary += &format!("{k}: {v}\n");
    }

    let mut text = String::from("Hazuki problem report\n=====================\n\n");
    text += &summary;
    text += &format!("Created: {}\n\n", chrono::Local::now().format("%Y-%m-%d %H:%M:%S"));
    text += "Settings\n--------\n";
    text += &serde_json::to_string_pretty(&redacted_settings(settings))?;
    text += "\n\nLog (most recent last)\n----------------------\n";
    match read_log(app, REPORT_LOG_LINES) {
        Ok(lines) => text += &lines.join("\n"),
        Err(e) => text += &format!("(log unavailable: {e:#})"),
    }
    text.push('\n');

    let dir = log_dir(app)?;
    std::fs::create_dir_all(&dir)?;
    let path = dir.join(format!("hazuki-report-{}.txt", chrono::Local::now().format("%Y%m%d-%H%M%S")));
    std::fs::write(&path, text)?;
    remove_old_reports(&dir, &path);
    Ok(Report { path: path.display().to_string(), summary })
}

/// Keep only the newest few reports.
fn remove_old_reports(dir: &Path, keep: &Path) {
    let Ok(entries) = std::fs::read_dir(dir) else { return };
    let mut reports: Vec<PathBuf> = entries
        .flatten()
        .map(|e| e.path())
        .filter(|p| p.file_name().is_some_and(|n| n.to_string_lossy().starts_with("hazuki-report-")))
        .collect();
    reports.sort();
    let excess = reports.len().saturating_sub(5);
    for old in reports.into_iter().take(excess).filter(|p| p != keep) {
        let _ = std::fs::remove_file(old);
    }
}

/// GitHub "new issue" link with the summary filled in. The report file itself
/// has to be attached by the user (GitHub can't take files via the URL).
pub fn issue_url(summary: &str) -> String {
    let body = format!(
        "**What happened?**\n\n\n**What did you expect?**\n\n\n**Steps to reproduce**\n\n\n---\n{summary}\n\
         _Please drag the report file (hazuki-report-….txt) into this box._\n"
    );
    format!("{ISSUES_URL}?body={}", urlencode(&body))
}

fn urlencode(s: &str) -> String {
    s.bytes()
        .map(|b| match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => (b as char).to_string(),
            _ => format!("%{b:02X}"),
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tails_lines() {
        assert_eq!(tail("a\nb\nc\n", 2), vec!["b", "c"]);
        assert_eq!(tail("a", 5), vec!["a"]);
    }

    #[test]
    fn hides_cloud_details() {
        let mut s = Settings::default();
        s.cloud.nextcloud.username = "someone".into();
        s.cloud.nextcloud.url = "https://cloud.example.com".into();
        let json = redacted_settings(&s).to_string();
        assert!(!json.contains("someone") && !json.contains("example.com"));
        assert!(json.contains("<set>"));
    }

    #[test]
    fn encodes_issue_body() {
        assert_eq!(urlencode("a b\n#"), "a%20b%0A%23");
    }
}
