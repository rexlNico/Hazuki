//! Looks for a new Hazuki release shortly after start and then every few
//! hours (Hazuki usually runs in the tray for days). Installing stays a
//! user decision: this only tells the window and shows a notification.

use std::sync::{Arc, Mutex};
use std::time::Duration;

use tauri::{AppHandle, Emitter, Manager};
use tauri_plugin_updater::UpdaterExt;

use crate::settings::SettingsStore;

/// Payload: the new version.
pub const EVT_UPDATE_AVAILABLE: &str = "hazuki://update-available";

/// Let startup (client discovery, recorder setup) settle first.
const FIRST_CHECK: Duration = Duration::from_secs(10);
const CHECK_EVERY: Duration = Duration::from_secs(6 * 60 * 60);
/// While a game runs, wait this long between looks before notifying.
const GAME_POLL: Duration = Duration::from_secs(60);

/// Newest version found, for a window that opens after the check ran.
#[derive(Default)]
pub struct PendingUpdate(pub Mutex<Option<String>>);

pub fn spawn(app: AppHandle, settings: Arc<SettingsStore>) {
    app.manage(PendingUpdate::default());
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(FIRST_CHECK).await;
        let mut notified: Option<String> = None;
        loop {
            if settings.get().auto_update_check {
                check_once(&app, &settings, &mut notified).await;
            }
            tokio::time::sleep(CHECK_EVERY).await;
        }
    });
}

async fn check_once(app: &AppHandle, settings: &SettingsStore, notified: &mut Option<String>) {
    let update = match app.updater() {
        Ok(updater) => updater.check().await,
        Err(e) => {
            log::warn!("updater unavailable: {e}");
            return;
        }
    };
    let version = match update {
        Ok(Some(update)) => update.version,
        Ok(None) => {
            log::info!("update check: up to date");
            return;
        }
        // Offline or GitHub unreachable: try again next time.
        Err(e) => {
            log::info!("update check failed: {e}");
            return;
        }
    };
    log::info!("update {version} is available");
    *app.state::<PendingUpdate>().0.lock().unwrap() = Some(version.clone());
    let _ = app.emit(EVT_UPDATE_AVAILABLE, &version);

    if notified.as_deref() == Some(version.as_str()) {
        return;
    }
    // No toast in the middle of a game.
    while crate::finalize::game_running(app) {
        tokio::time::sleep(GAME_POLL).await;
    }
    crate::desktop::notify(
        app,
        &settings.get(),
        &format!("Hazuki {version} is available"),
        "Open Hazuki to install it.",
    );
    *notified = Some(version);
}
