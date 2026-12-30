//! Speaks one read-aloud segment through Android's `TextToSpeech` engine.
//!
//! The WebView in the shipped Android shell has no `speechSynthesis`, so the
//! browser path cannot speak there. The renderer sends one segment of plain
//! text and a rate; the plugin verifies an on-device voice and owns the engine.
//! Desktop has no native engine and returns the same unavailable error; iOS has
//! no caller and does not register these commands.

use std::time::Duration;

/// The engine segments at 240 characters, so two segments leave room for a
/// direct caller without letting a description-sized payload become speech.
const MAX_TEXT_CHARS: usize = 480;

const MIN_RATE: f64 = 0.1;
const MAX_RATE: f64 = 3.0;

/// Rejects empty text and bounds the utterance; returns the text to speak.
pub fn checked_text(text: &str) -> Result<&str, String> {
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return Err("tts-invalid".into());
    }
    if trimmed.chars().count() > MAX_TEXT_CHARS {
        return Err("tts-too-long".into());
    }
    Ok(trimmed)
}

/// Clamps the rate to the engine's useful range; a bad value reads normally.
pub fn checked_rate(rate: f64) -> f64 {
    if rate.is_finite() {
        rate.clamp(MIN_RATE, MAX_RATE)
    } else {
        1.0
    }
}

/// Speech runs at roughly 15 characters a second at rate 1. The bound grows as
/// the rate falls and includes 30 seconds of setup headroom, with a 300-second
/// ceiling for a pathological direct call; the 240-character UI segment stays
/// around 46 seconds.
pub fn speak_timeout(text: &str, rate: f64) -> Duration {
    let characters = text.chars().count() as f64;
    let seconds = characters / (15.0 * rate) + 30.0;
    Duration::from_secs(seconds.ceil().clamp(30.0, 300.0) as u64)
}

/// The engine's verified local-voice state, for the renderer's voice list.
#[derive(serde::Serialize)]
pub struct TtsStatus {
    pub available: bool,
    pub language: Option<String>,
}

/// Speaks one segment and resolves only after the engine finishes it.
#[tauri::command]
pub async fn tts_speak(
    window: tauri::WebviewWindow,
    text: String,
    rate: f64,
) -> Result<(), String> {
    if window.label() != "main" {
        return Err("tts-failed".into());
    }
    let text = checked_text(&text)?;
    let rate = checked_rate(rate);

    #[cfg(target_os = "android")]
    {
        match tokio::time::timeout(
            speak_timeout(text, rate),
            tauri_plugin_android_tts::speak(text, rate),
        )
        .await
        {
            Ok(result) => result,
            Err(_) => {
                tauri_plugin_android_tts::stop().await;
                Err("tts-timeout".into())
            }
        }
    }
    #[cfg(not(target_os = "android"))]
    {
        let _ = (text, rate);
        Err("tts-unavailable".into())
    }
}

/// Stops the active utterance. A stop with nothing speaking is not an error.
#[tauri::command]
pub async fn tts_stop(window: tauri::WebviewWindow) -> Result<(), String> {
    if window.label() != "main" {
        return Err("tts-failed".into());
    }
    #[cfg(target_os = "android")]
    {
        tauri_plugin_android_tts::stop().await;
        Ok(())
    }
    #[cfg(not(target_os = "android"))]
    {
        Err("tts-unavailable".into())
    }
}

/// Reports whether an on-device voice is verified and which language it speaks.
#[tauri::command]
pub async fn tts_status(window: tauri::WebviewWindow) -> Result<TtsStatus, String> {
    if window.label() != "main" {
        return Err("tts-failed".into());
    }
    #[cfg(target_os = "android")]
    {
        let (available, language) = tauri_plugin_android_tts::status().await?;
        Ok(TtsStatus {
            available,
            language,
        })
    }
    #[cfg(not(target_os = "android"))]
    {
        Err("tts-unavailable".into())
    }
}

#[cfg(test)]
mod tests {
    use super::{checked_rate, checked_text, speak_timeout};

    #[test]
    fn empty_or_blank_text_is_refused() {
        assert_eq!(checked_text("").unwrap_err(), "tts-invalid");
        assert_eq!(checked_text("  \n\t ").unwrap_err(), "tts-invalid");
    }

    #[test]
    fn a_segment_is_trimmed_and_bounded() {
        assert_eq!(checked_text("  hello  "), Ok("hello"));
        let too_long = "a".repeat(481);
        assert_eq!(checked_text(&too_long).unwrap_err(), "tts-too-long");
        assert!(checked_text(&"a".repeat(480)).is_ok());
    }

    #[test]
    fn the_rate_is_clamped_and_a_bad_value_reads_normally() {
        assert_eq!(checked_rate(1.0), 1.0);
        assert_eq!(checked_rate(0.0), 0.1);
        assert_eq!(checked_rate(9.0), 3.0);
        assert_eq!(checked_rate(f64::NAN), 1.0);
    }

    #[test]
    fn the_timeout_follows_text_length_and_rate() {
        let short = speak_timeout(&"a".repeat(240), 1.0);
        let slow = speak_timeout(&"a".repeat(240), 0.5);
        let long = speak_timeout(&"a".repeat(480), 0.1);
        assert!(slow > short);
        assert!(long > slow);
        assert_eq!(long.as_secs(), 300);
    }
}
