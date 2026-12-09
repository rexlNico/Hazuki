//! Short sounds that confirm a hotkey press, since notifications usually
//! don't show over a fullscreen game. They are made here (no sound files) and
//! played through the default output device. League's audio is recorded from
//! the game process only, so they don't end up in recordings.

use std::sync::OnceLock;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Sound {
    /// Clip hotkey: the moment is saved (rising two-note chime).
    Clip,
    /// Marker hotkey: one short note.
    Marker,
    /// A hotkey was pressed while nothing is being recorded (falling notes).
    NotRecording,
}

const RATE: u32 = 44_100;
/// Peak level (0..1); quiet enough not to startle mid-game.
const VOLUME: f64 = 0.22;

/// Notes as (frequency Hz, length s); 0 Hz is a pause.
fn notes(sound: Sound) -> &'static [(f64, f64)] {
    match sound {
        Sound::Clip => &[(880.0, 0.07), (0.0, 0.015), (1318.5, 0.12)],
        Sound::Marker => &[(1046.5, 0.11)],
        Sound::NotRecording => &[(392.0, 0.09), (0.0, 0.015), (293.7, 0.14)],
    }
}

/// 16-bit mono PCM samples: each note is a sine with a quick fade in and a
/// smooth fade out, so there are no clicks.
fn samples(sound: Sound) -> Vec<i16> {
    let mut out = Vec::new();
    for &(freq, secs) in notes(sound) {
        let n = (secs * RATE as f64) as usize;
        let attack = (0.004 * RATE as f64) as usize;
        for i in 0..n {
            if freq == 0.0 {
                out.push(0);
                continue;
            }
            let t = i as f64 / RATE as f64;
            let fade_in = (i as f64 / attack as f64).min(1.0);
            let fade_out = (1.0 - i as f64 / n as f64).powf(1.6);
            let v = (2.0 * std::f64::consts::PI * freq * t).sin() * VOLUME * fade_in * fade_out;
            out.push((v * i16::MAX as f64) as i16);
        }
    }
    out
}

/// A complete WAV file (RIFF header + PCM data).
fn wav(samples: &[i16]) -> Vec<u8> {
    let data_len = (samples.len() * 2) as u32;
    let mut w = Vec::with_capacity(44 + data_len as usize);
    w.extend_from_slice(b"RIFF");
    w.extend_from_slice(&(36 + data_len).to_le_bytes());
    w.extend_from_slice(b"WAVEfmt ");
    w.extend_from_slice(&16u32.to_le_bytes()); // fmt chunk size
    w.extend_from_slice(&1u16.to_le_bytes()); // PCM
    w.extend_from_slice(&1u16.to_le_bytes()); // mono
    w.extend_from_slice(&RATE.to_le_bytes());
    w.extend_from_slice(&(RATE * 2).to_le_bytes()); // bytes per second
    w.extend_from_slice(&2u16.to_le_bytes()); // block align
    w.extend_from_slice(&16u16.to_le_bytes()); // bits per sample
    w.extend_from_slice(b"data");
    w.extend_from_slice(&data_len.to_le_bytes());
    for s in samples {
        w.extend_from_slice(&s.to_le_bytes());
    }
    w
}

fn bytes(sound: Sound) -> &'static [u8] {
    static CLIP: OnceLock<Vec<u8>> = OnceLock::new();
    static MARKER: OnceLock<Vec<u8>> = OnceLock::new();
    static NOT_RECORDING: OnceLock<Vec<u8>> = OnceLock::new();
    let cell = match sound {
        Sound::Clip => &CLIP,
        Sound::Marker => &MARKER,
        Sound::NotRecording => &NOT_RECORDING,
    };
    cell.get_or_init(|| wav(&samples(sound)))
}

/// Play a sound without waiting for it to finish.
#[cfg(windows)]
pub fn play(sound: Sound) {
    use windows::Win32::Media::Audio::{PlaySoundW, SND_ASYNC, SND_MEMORY, SND_NODEFAULT};
    use windows::core::PCWSTR;
    // With SND_MEMORY the "name" is the WAV data; it is 'static, so it
    // outlives the asynchronous playback.
    let data = bytes(sound);
    let ok = unsafe { PlaySoundW(PCWSTR(data.as_ptr().cast()), None, SND_MEMORY | SND_ASYNC | SND_NODEFAULT) };
    if !ok.as_bool() {
        log::warn!("could not play the {sound:?} sound");
    }
}

#[cfg(not(windows))]
pub fn play(_sound: Sound) {}

#[cfg(test)]
mod tests {
    use super::*;

    /// Plays each sound through the speakers (run by hand: `--ignored`).
    #[cfg(windows)]
    #[test]
    #[ignore]
    fn plays_through_speakers() {
        use windows::Win32::Media::Audio::{PlaySoundW, SND_MEMORY, SND_NODEFAULT};
        use windows::core::PCWSTR;
        for sound in [Sound::Clip, Sound::Marker, Sound::NotRecording] {
            let data = bytes(sound);
            // Synchronous here, so the test waits for each one.
            let ok = unsafe { PlaySoundW(PCWSTR(data.as_ptr().cast()), None, SND_MEMORY | SND_NODEFAULT) };
            assert!(ok.as_bool(), "{sound:?}");
        }
    }

    #[test]
    fn builds_valid_wav() {
        for sound in [Sound::Clip, Sound::Marker, Sound::NotRecording] {
            let w = bytes(sound);
            assert_eq!(&w[..4], b"RIFF");
            assert_eq!(&w[8..16], b"WAVEfmt ");
            let data_len = u32::from_le_bytes(w[40..44].try_into().unwrap()) as usize;
            assert_eq!(w.len(), 44 + data_len);
            // Short and never clipping.
            assert!(data_len / 2 < RATE as usize / 2);
            let peak = w[44..].chunks(2).map(|c| i16::from_le_bytes([c[0], c[1]]).unsigned_abs()).max().unwrap();
            assert!(peak > 1000 && peak < (i16::MAX as f64 * VOLUME) as u16 + 1);
        }
    }
}
