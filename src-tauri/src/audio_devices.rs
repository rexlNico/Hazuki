//! Microphones (audio capture endpoints) known to Windows. The ids are the
//! same endpoint ids OBS's `wasapi_input_capture` source expects.

use anyhow::Result;
use serde::Serialize;

/// Value of the mic setting that follows the Windows default device.
pub const DEFAULT_DEVICE: &str = "default";

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AudioDevice {
    pub id: String,
    pub name: String,
    /// The current Windows default recording device.
    pub is_default: bool,
}

/// Active microphones. Runs on its own thread so COM is set up cleanly.
pub fn input_devices() -> Result<Vec<AudioDevice>> {
    std::thread::spawn(enumerate)
        .join()
        .map_err(|_| anyhow::anyhow!("listing microphones crashed"))?
}

/// The device id to record from: the chosen one if it's connected, else the default.
pub fn resolve(chosen: &str) -> String {
    if chosen.is_empty() || chosen == DEFAULT_DEVICE {
        return DEFAULT_DEVICE.into();
    }
    match input_devices() {
        Ok(devices) if devices.iter().any(|d| d.id == chosen) => chosen.into(),
        Ok(_) => {
            log::warn!("chosen microphone is not connected; recording the default device");
            DEFAULT_DEVICE.into()
        }
        // Can't check: trust the setting, OBS records silence if it's gone.
        Err(_) => chosen.into(),
    }
}

#[cfg(windows)]
fn enumerate() -> Result<Vec<AudioDevice>> {
    use windows::Win32::Devices::FunctionDiscovery::PKEY_Device_FriendlyName;
    use windows::Win32::Media::Audio::{
        DEVICE_STATE_ACTIVE, IMMDeviceEnumerator, MMDeviceEnumerator, eCapture, eConsole,
    };
    use windows::Win32::System::Com::{
        CLSCTX_ALL, COINIT_MULTITHREADED, CoCreateInstance, CoInitializeEx, CoTaskMemFree, CoUninitialize, STGM_READ,
    };

    // SAFETY: plain COM calls on a thread we own; every returned string is
    // copied and freed with CoTaskMemFree.
    unsafe {
        CoInitializeEx(None, COINIT_MULTITHREADED).ok()?;
        let result = (|| -> Result<Vec<AudioDevice>> {
            let enumerator: IMMDeviceEnumerator = CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_ALL)?;
            let take = |p: windows::core::PWSTR| -> Result<String> {
                let s = p.to_string();
                CoTaskMemFree(Some(p.0 as _));
                Ok(s?)
            };
            let default_id = enumerator
                .GetDefaultAudioEndpoint(eCapture, eConsole)
                .ok()
                .and_then(|d| d.GetId().ok())
                .and_then(|p| take(p).ok());
            let collection = enumerator.EnumAudioEndpoints(eCapture, DEVICE_STATE_ACTIVE)?;
            let mut devices = Vec::new();
            for i in 0..collection.GetCount()? {
                let device = collection.Item(i)?;
                let id = take(device.GetId()?)?;
                let name = device
                    .OpenPropertyStore(STGM_READ)
                    .and_then(|store| store.GetValue(&PKEY_Device_FriendlyName))
                    .map(|v| v.to_string())
                    .ok()
                    .filter(|n| !n.is_empty())
                    .unwrap_or_else(|| "Unknown microphone".into());
                devices.push(AudioDevice { is_default: default_id.as_deref() == Some(id.as_str()), id, name });
            }
            devices.sort_by(|a, b| b.is_default.cmp(&a.is_default).then_with(|| a.name.cmp(&b.name)));
            Ok(devices)
        })();
        CoUninitialize();
        result
    }
}

#[cfg(not(windows))]
fn enumerate() -> Result<Vec<AudioDevice>> {
    Ok(Vec::new())
}

/// Manual check: `cargo test list_microphones -- --ignored --nocapture`
#[cfg(test)]
#[test]
#[ignore]
fn list_microphones() {
    for d in input_devices().unwrap() {
        println!("{}{} -> {}", if d.is_default { "* " } else { "  " }, d.name, d.id);
    }
}
