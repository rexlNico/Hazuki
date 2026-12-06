//! Desktop integration: tray icon, notifications, clip hotkey, autostart.

use std::str::FromStr;
use std::time::Instant;

use anyhow::{Context, Result};
use tauri::image::Image;
use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Manager, Wry};
use tauri_plugin_global_shortcut::{GlobalShortcutExt, Shortcut, ShortcutState};
use tauri_plugin_notification::NotificationExt;
use tokio::sync::mpsc::UnboundedSender;

use crate::settings::Settings;
use crate::watcher::Status;

const TRAY_ID: &str = "main";
/// Passed by the autostart entry so Hazuki starts in the tray.
pub const MINIMIZED_ARG: &str = "--minimized";

/// Requests from the UI/hotkey to the game watcher.
#[derive(Debug)]
pub enum WatcherCommand {
    /// Clip hotkey pressed at this moment.
    Bookmark(Instant),
    /// Marker hotkey pressed at this moment.
    Marker(Instant),
}

pub struct WatcherChannel(pub UnboundedSender<WatcherCommand>);

struct TrayState {
    status_item: MenuItem<Wry>,
    idle_icon: Image<'static>,
    rec_icon: Image<'static>,
}

pub fn show_main_window(app: &AppHandle) {
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.unminimize();
        let _ = w.show();
        let _ = w.set_focus();
    }
}

/// Copy of the app icon with a red "recording" dot in the bottom-right corner.
fn with_record_dot(base: &Image<'_>) -> Image<'static> {
    let (w, h) = (base.width(), base.height());
    let mut rgba = base.rgba().to_vec();
    let r = w.min(h) as f32 * 0.3;
    let (cx, cy) = (w as f32 - r - 0.5, h as f32 - r - 0.5);
    for y in 0..h {
        for x in 0..w {
            let d = ((x as f32 - cx).powi(2) + (y as f32 - cy).powi(2)).sqrt();
            let i = ((y * w + x) * 4) as usize;
            if d <= r {
                rgba[i..i + 4].copy_from_slice(&[239, 68, 68, 255]);
            } else if d <= r + 1.5 {
                // Dark outline keeps the dot visible on red-ish taskbars.
                rgba[i..i + 4].copy_from_slice(&[20, 20, 20, 255]);
            }
        }
    }
    Image::new_owned(rgba, w, h)
}

pub fn setup_tray(app: &AppHandle) -> Result<()> {
    let base = Image::from_bytes(include_bytes!("../icons/32x32.png"))?.to_owned();
    let rec_icon = with_record_dot(&base);

    let status_item = MenuItem::with_id(app, "status", "Waiting for a game", false, None::<&str>)?;
    let open = MenuItem::with_id(app, "open", "Open Hazuki", true, None::<&str>)?;
    let quit = MenuItem::with_id(app, "quit", "Quit Hazuki", true, None::<&str>)?;
    let menu = Menu::with_items(app, &[&status_item, &PredefinedMenuItem::separator(app)?, &open, &quit])?;

    TrayIconBuilder::with_id(TRAY_ID)
        .icon(base.clone())
        .tooltip("Hazuki")
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| match event.id.as_ref() {
            "open" => show_main_window(app),
            "quit" => app.exit(0),
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                show_main_window(tray.app_handle());
            }
        })
        .build(app)?;

    app.manage(TrayState { status_item, idle_icon: base, rec_icon });
    Ok(())
}

/// Reflect watcher status in the tray icon, tooltip and menu.
pub fn update_tray(app: &AppHandle, status: &Status) {
    let (Some(tray), Some(state)) = (app.tray_by_id(TRAY_ID), app.try_state::<TrayState>()) else {
        return;
    };
    let text = if status.recording {
        match &status.champion {
            Some(champ) => format!("Recording ({champ})"),
            None => "Recording".to_string(),
        }
    } else if !status.client_connected {
        "League client not running".to_string()
    } else {
        "Waiting for a game".to_string()
    };
    let icon = if status.recording { &state.rec_icon } else { &state.idle_icon };
    let _ = tray.set_icon(Some(icon.clone()));
    let _ = tray.set_tooltip(Some(format!("Hazuki: {text}")));
    let _ = state.status_item.set_text(text);
}

pub fn notify(app: &AppHandle, settings: &Settings, title: &str, body: &str) {
    if !settings.notifications {
        return;
    }
    if let Err(e) = app.notification().builder().title(title).body(body).show() {
        log::warn!("notification failed: {e}");
    }
}

/// A problem the player should know about; shown unless warnings are off.
pub fn warn(app: &AppHandle, settings: &Settings, title: &str, body: &str) {
    log::warn!("{title}: {body}");
    if !settings.warnings {
        return;
    }
    if let Err(e) = app.notification().builder().title(title).body(body).show() {
        log::warn!("notification failed: {e}");
    }
}

pub fn parse_shortcut(s: &str) -> Result<Shortcut> {
    Shortcut::from_str(s.trim()).map_err(|e| anyhow::anyhow!("invalid hotkey '{s}': {e}"))
}

/// (Re)register the clip hotkey according to settings.
pub fn apply_hotkey(app: &AppHandle, settings: &Settings) -> Result<()> {
    let gs = app.global_shortcut();
    gs.unregister_all()?;
    if settings.hotkey.enabled {
        let shortcut = parse_shortcut(&settings.hotkey.shortcut)?;
        gs.on_shortcut(shortcut, |app, _, event| {
            if event.state() != ShortcutState::Pressed {
                return;
            }
            if let Some(channel) = app.try_state::<WatcherChannel>() {
                let _ = channel.0.send(WatcherCommand::Bookmark(Instant::now()));
            }
        })
        .with_context(|| {
            format!("could not register hotkey {} (another app may be using it)", settings.hotkey.shortcut)
        })?;
        log::info!("clip hotkey: {}", settings.hotkey.shortcut);
    }
    let marker = settings.hotkey.marker_shortcut.trim();
    if !marker.is_empty() {
        let shortcut = parse_shortcut(marker)?;
        gs.on_shortcut(shortcut, |app, _, event| {
            if event.state() != ShortcutState::Pressed {
                return;
            }
            if let Some(channel) = app.try_state::<WatcherChannel>() {
                let _ = channel.0.send(WatcherCommand::Marker(Instant::now()));
            }
        })
        .with_context(|| format!("could not register hotkey {marker} (another app may be using it)"))?;
        log::info!("marker hotkey: {marker}");
    }
    Ok(())
}

/// Enable or disable launching with Windows.
pub fn apply_autostart(app: &AppHandle, enabled: bool) -> Result<()> {
    use tauri_plugin_autostart::ManagerExt;
    let launcher = app.autolaunch();
    if launcher.is_enabled().unwrap_or(false) != enabled {
        if enabled {
            launcher.enable()?;
        } else {
            launcher.disable()?;
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_hotkeys() {
        assert!(parse_shortcut("Alt+F8").is_ok());
        assert!(parse_shortcut("Ctrl+Shift+C").is_ok());
        assert!(parse_shortcut("NotAKey").is_err());
        // Browser `KeyboardEvent.code` names, as produced by the settings UI.
        for s in ["Alt+KeyC", "Control+Shift+Digit1", "Alt+Numpad5", "Shift+Backquote"] {
            assert!(parse_shortcut(s).is_ok(), "{s}");
        }
    }

    #[test]
    fn record_dot_marks_corner_only() {
        let base = Image::new_owned(vec![0; 32 * 32 * 4], 32, 32);
        let rec = with_record_dot(&base);
        let px = |x: u32, y: u32| &rec.rgba()[((y * 32 + x) * 4) as usize..][..4];
        assert_eq!(px(0, 0), [0, 0, 0, 0]);
        assert_eq!(px(25, 25), [239, 68, 68, 255]);
    }
}
