//! The speech contract over the Android `TextToSpeech` engine.
//!
//! `speech_available`, `speech_speak(segments)` and `speech_stop` are the same
//! three commands the desktop shell registers, so one renderer port reaches
//! whichever platform synthesiser the phone has. `speak` resolves only after the
//! engine finished the last segment or a stop cut the reply; a refusal to use a
//! voice that needs the network is reported as `no-local-voice`, the reason the
//! control already names.

use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

use tauri::command;

/// The engine segments at 240 characters, so a command may carry two without
/// letting a description-sized payload become speech.
const MAX_TEXT_CHARS: usize = 480;

/// A failed or hung engine is retryable and distinct from the one refusal the
/// platform can prove: no on-device voice. The control names this reason rather
/// than a raw engine code, whichever of init or the timeout failed.
const ENGINE_UNAVAILABLE: &str = "engine-unavailable";

/// Bumped by every speak and every stop. A speech loop that finds a newer
/// generation stops between segments, so a stopped reply cannot start speaking
/// again after the next call began.
static GENERATION: AtomicU64 = AtomicU64::new(0);

/// Speech runs at roughly 15 characters a second at rate 1. The bound includes
/// 30 seconds of setup headroom, with a 300-second ceiling, so an engine that
/// never reports its end cannot hold the caller's microphone shut.
fn time_limit(text: &str) -> Duration {
    let seconds = text.chars().count() as f64 / 15.0 + 30.0;
    Duration::from_secs(seconds.ceil().clamp(30.0, 300.0) as u64)
}

/// Whether this shell can speak, and why not when it cannot.
#[derive(serde::Serialize)]
pub struct SpeechAvailability {
    pub available: bool,
    pub reason: Option<String>,
}

/// Empty segments are silence, not an utterance. A segment over the cap is
/// refused rather than truncated, so the engine never speaks half a sentence.
fn prepared(segments: Vec<String>) -> Result<Vec<String>, String> {
    let kept: Vec<String> = segments
        .into_iter()
        .map(|segment| segment.trim().to_string())
        .filter(|segment| !segment.is_empty())
        .collect();
    if kept
        .iter()
        .any(|segment| segment.chars().count() > MAX_TEXT_CHARS)
    {
        return Err("tts-too-long".into());
    }
    Ok(kept)
}

/// The engine's verified on-device voice state, as the renderer's probe reads it.
#[command]
pub async fn speech_available() -> SpeechAvailability {
    match crate::status().await {
        Ok((true, _)) => SpeechAvailability {
            available: true,
            reason: None,
        },
        // The engine started and has no voice that runs without the network.
        Ok((false, _)) => SpeechAvailability {
            available: false,
            reason: Some("no-local-voice".into()),
        },
        // The engine could not initialise. That is retryable and is not the
        // same answer as "this device has no on-device voice".
        Err(_) => SpeechAvailability {
            available: false,
            reason: Some(ENGINE_UNAVAILABLE.into()),
        },
    }
}

/// Speaks the segments in order. Resolves when the last one finished, or when a
/// stop cut the reply; never before the engine settled the utterance.
#[command]
pub async fn speech_speak(segments: Vec<String>) -> Result<(), String> {
    let segments = prepared(segments)?;
    if segments.is_empty() {
        return Ok(());
    }
    let current = GENERATION.fetch_add(1, Ordering::SeqCst) + 1;
    for segment in &segments {
        if GENERATION.load(Ordering::SeqCst) != current {
            return Ok(());
        }
        let result = tokio::time::timeout(time_limit(segment), crate::speak(segment, 1.0)).await;
        let spoken = match result {
            Ok(result) => result,
            Err(_) => {
                crate::stop().await;
                return Err(ENGINE_UNAVAILABLE.into());
            }
        };
        match spoken {
            Ok(()) => {}
            // The engine settles its call as cancelled on a stop or a teardown;
            // that is the reply ending, not a failure to report.
            Err(error) if error == "tts-cancelled" || error == "tts-interrupted" => return Ok(()),
            // The engine could not start. Retryable, and not the same answer as
            // a device that has no on-device voice.
            Err(error) if error == "tts-unavailable" => return Err(ENGINE_UNAVAILABLE.into()),
            Err(error) => return Err(error),
        }
    }
    Ok(())
}

/// Stops now and releases whatever `speech_speak` was awaiting. Safe when idle.
#[command]
pub async fn speech_stop() -> Result<(), String> {
    GENERATION.fetch_add(1, Ordering::SeqCst);
    crate::stop().await;
    Ok(())
}
