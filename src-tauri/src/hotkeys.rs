//! Clip and marker hotkeys, read by polling the keyboard state.
//!
//! Windows' registered hotkeys (`RegisterHotKey`, used by the global-shortcut
//! plugin) don't fire while a game that reads raw keyboard input has focus,
//! and League is one of them. Like OBS, Hazuki instead checks the key state
//! many times a second, which works in and out of games.

use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use anyhow::{Result, bail};
use tauri::{AppHandle, Manager};
use tauri_plugin_global_shortcut::{Code, Modifiers};

use crate::desktop::{WatcherChannel, WatcherCommand, parse_shortcut};
use crate::settings::Settings;

/// How often the keys are checked.
const POLL: Duration = Duration::from_millis(20);

/// A key plus the exact modifiers that must be held with it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Binding {
    vk: i32,
    mods: Modifiers,
}

#[derive(Default)]
struct Bindings {
    clip: Option<Binding>,
    marker: Option<Binding>,
}

/// The active hotkeys, shared with the polling thread.
#[derive(Default, Clone)]
pub struct Hotkeys(Arc<Mutex<Bindings>>);

impl Hotkeys {
    /// Take the hotkeys from the settings. Fails (changing nothing) when one
    /// can't be used.
    pub fn apply(&self, settings: &Settings) -> Result<()> {
        let hk = &settings.hotkey;
        let clip = if hk.enabled { Some(binding(&hk.shortcut)?) } else { None };
        let marker = match hk.marker_shortcut.trim() {
            "" => None,
            s => Some(binding(s)?),
        };
        if clip.is_some() && clip == marker {
            bail!("the clip and marker hotkeys are the same");
        }
        *self.0.lock().unwrap() = Bindings { clip, marker };
        if clip.is_some() {
            log::info!("clip hotkey: {}", hk.shortcut);
        }
        if marker.is_some() {
            log::info!("marker hotkey: {}", hk.marker_shortcut.trim());
        }
        Ok(())
    }

    /// Start checking the keys (once, at startup).
    pub fn spawn(&self, app: AppHandle) {
        let bindings = self.0.clone();
        std::thread::Builder::new()
            .name("hotkeys".into())
            .spawn(move || {
                let (mut clip_down, mut marker_down) = (false, false);
                loop {
                    std::thread::sleep(POLL);
                    let (clip, marker) = {
                        let b = bindings.lock().unwrap();
                        (b.clip, b.marker)
                    };
                    // React once per press, when the combination goes down.
                    let now = clip.is_some_and(held);
                    if now && !clip_down {
                        send(&app, WatcherCommand::Bookmark(Instant::now()));
                    }
                    clip_down = now;
                    let now = marker.is_some_and(held);
                    if now && !marker_down {
                        send(&app, WatcherCommand::Marker(Instant::now()));
                    }
                    marker_down = now;
                }
            })
            .expect("failed to start the hotkey thread");
    }
}

fn send(app: &AppHandle, cmd: WatcherCommand) {
    if let Some(channel) = app.try_state::<WatcherChannel>() {
        let _ = channel.0.send(cmd);
    }
}

/// Parse a settings hotkey (`Alt+F8`, `Control+Shift+KeyC`).
pub fn binding(text: &str) -> Result<Binding> {
    let shortcut = parse_shortcut(text)?;
    let Some(vk) = key_to_vk(shortcut.key) else {
        bail!("the key in '{text}' can't be used as a hotkey");
    };
    Ok(Binding { vk, mods: shortcut.mods })
}

#[cfg(windows)]
fn down(vk: i32) -> bool {
    // The high bit is set while the key is held.
    unsafe { windows::Win32::UI::Input::KeyboardAndMouse::GetAsyncKeyState(vk) as u16 & 0x8000 != 0 }
}

#[cfg(not(windows))]
fn down(_vk: i32) -> bool {
    false
}

const VK_SHIFT: i32 = 0x10;
const VK_CONTROL: i32 = 0x11;
const VK_MENU: i32 = 0x12;
const VK_LWIN: i32 = 0x5B;
const VK_RWIN: i32 = 0x5C;

/// The key and exactly the binding's modifiers are held (so Ctrl+Alt+F8
/// doesn't count as Alt+F8).
fn held(b: Binding) -> bool {
    let want = |m: Modifiers| b.mods.contains(m);
    down(b.vk)
        && down(VK_MENU) == want(Modifiers::ALT)
        && down(VK_CONTROL) == want(Modifiers::CONTROL)
        && down(VK_SHIFT) == want(Modifiers::SHIFT)
        && (down(VK_LWIN) || down(VK_RWIN)) == want(Modifiers::SUPER)
}

/// Windows virtual-key code of a key (after global-hotkey's `key_to_vk`, MIT/Apache-2.0).
fn key_to_vk(key: Code) -> Option<i32> {
    use Code::*;
    let letters = [KeyA, KeyB, KeyC, KeyD, KeyE, KeyF, KeyG, KeyH, KeyI, KeyJ, KeyK, KeyL, KeyM, KeyN, KeyO, KeyP, KeyQ, KeyR, KeyS, KeyT, KeyU, KeyV, KeyW, KeyX, KeyY, KeyZ];
    if let Some(i) = letters.iter().position(|k| *k == key) {
        return Some(0x41 + i as i32);
    }
    let digits = [Digit0, Digit1, Digit2, Digit3, Digit4, Digit5, Digit6, Digit7, Digit8, Digit9];
    if let Some(i) = digits.iter().position(|k| *k == key) {
        return Some(0x30 + i as i32);
    }
    let numpad = [Numpad0, Numpad1, Numpad2, Numpad3, Numpad4, Numpad5, Numpad6, Numpad7, Numpad8, Numpad9];
    if let Some(i) = numpad.iter().position(|k| *k == key) {
        return Some(0x60 + i as i32);
    }
    let f = [F1, F2, F3, F4, F5, F6, F7, F8, F9, F10, F11, F12, F13, F14, F15, F16, F17, F18, F19, F20, F21, F22, F23, F24];
    if let Some(i) = f.iter().position(|k| *k == key) {
        return Some(0x70 + i as i32);
    }
    Some(match key {
        Equal => 0xBB,
        Comma => 0xBC,
        Minus => 0xBD,
        Period => 0xBE,
        Semicolon => 0xBA,
        Slash => 0xBF,
        Backquote => 0xC0,
        BracketLeft => 0xDB,
        Backslash => 0xDC,
        BracketRight => 0xDD,
        Quote => 0xDE,
        Backspace => 0x08,
        Tab => 0x09,
        Space => 0x20,
        Enter | NumpadEnter => 0x0D,
        PageUp => 0x21,
        PageDown => 0x22,
        End => 0x23,
        Home => 0x24,
        ArrowLeft => 0x25,
        ArrowUp => 0x26,
        ArrowRight => 0x27,
        ArrowDown => 0x28,
        PrintScreen => 0x2C,
        Insert => 0x2D,
        Delete => 0x2E,
        NumpadMultiply => 0x6A,
        NumpadAdd => 0x6B,
        NumpadSubtract => 0x6D,
        NumpadDecimal => 0x6E,
        NumpadDivide => 0x6F,
        ScrollLock => 0x91,
        Pause => 0x13,
        _ => return None,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn maps_settings_hotkeys_to_keys() {
        let b = binding("Alt+F8").unwrap();
        assert_eq!((b.vk, b.mods), (0x77, Modifiers::ALT));
        assert_eq!(binding("Control+Shift+KeyC").unwrap().vk, 0x43);
        assert_eq!(binding("Alt+Digit1").unwrap().vk, 0x31);
        assert_eq!(binding("Alt+Numpad5").unwrap().vk, 0x65);
        assert_eq!(binding("Shift+Backquote").unwrap().vk, 0xC0);
        assert!(binding("Alt+CapsLock").is_err());
    }
}
