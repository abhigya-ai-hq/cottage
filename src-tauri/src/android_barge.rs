//! Android's talk-over bridge: the dictation plugin's verified AEC capture cuts
//! the shell's reply through the speech state, and the interruption is keyed to
//! the reply generation that was playing.
//!
//! The plugin reports whether Android 13+ injected audio and the platform echo
//! canceller are both available; `speech_available` reads that report so an
//! unsupported device is never advertised interruptible. When the capture
//! confirms sustained speech, the JNI entry point records the interruption
//! before stopping the reply, so the command that owns the reply cannot return
//! before its marker exists. Nothing here holds audio.

use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Mutex;
#[cfg(target_os = "android")]
use std::sync::OnceLock;

#[cfg(target_os = "android")]
use tauri::{AppHandle, Emitter, Manager};

use crate::dictation::barge_outcome;
#[cfg(target_os = "android")]
use crate::dictation::{BargeInEvent, BARGE_IN_EVENT};
#[cfg(target_os = "android")]
use crate::tts::SpeechState;

#[cfg(target_os = "android")]
static APP: OnceLock<AppHandle> = OnceLock::new();
/// Latest report from the dictation plugin's Android load. False until reported.
static TALK_OVER_AVAILABLE: AtomicBool = AtomicBool::new(false);

/// Ownership token returned by [`arm`]. Only the command that armed a marker
/// can read its outcome or clear it, so a stale close cannot erase a newer
/// reply's interruption.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct BargeArm(u64);

#[derive(Debug, Default)]
struct BargeMarker {
    /// Unique ownership token for this arm; zero means no active marker.
    token: u64,
    /// The stream generation this reply expects, or None for a batch reply.
    expected: Option<u64>,
    /// Milliseconds from the reply's start when it was cut, once recorded.
    at_ms: Option<u64>,
}

static NEXT_ARM: AtomicU64 = AtomicU64::new(1);

static MARKER: Mutex<BargeMarker> = Mutex::new(BargeMarker {
    token: 0,
    expected: None,
    at_ms: None,
});

/// Remembers the app handle the JNI entry points use. Called once in Android
/// setup before any voice mode can run.
#[cfg(target_os = "android")]
pub fn install(app: AppHandle) {
    let _ = APP.set(app);
}

/// Whether Android 13+ injected audio and the platform AEC are both available.
pub fn talk_over_available() -> bool {
    TALK_OVER_AVAILABLE.load(Ordering::SeqCst)
}

/// Arms a reply. `Some(stream)` accepts only that stream's interruption; `None`
/// is the batch `speech_speak_interruptible` shape. Returns the ownership
/// token that must be presented to [`outcome`] and [`clear`]. An older stream
/// generation cannot overwrite a newer stream that is already armed.
pub fn arm(generation: Option<u64>) -> BargeArm {
    let mut marker = MARKER.lock().unwrap_or_else(|error| error.into_inner());
    if let (Some(next), Some(current)) = (generation, marker.expected) {
        if marker.token != 0 && next <= current {
            return BargeArm(0);
        }
    }
    let token = NEXT_ARM.fetch_add(1, Ordering::Relaxed);
    marker.token = token;
    marker.expected = generation;
    marker.at_ms = None;
    BargeArm(token)
}

/// Records the interruption before the reply is stopped so the command that
/// stops cannot observe an empty marker. Returns the owning arm when the
/// interruption belongs to the active marker, or None for a stale generation.
fn record(generation: u64, at_ms: u64) -> Option<BargeArm> {
    let mut marker = MARKER.lock().unwrap_or_else(|error| error.into_inner());
    if marker.token == 0 || marker.at_ms.is_some() {
        return None;
    }
    if marker
        .expected
        .is_some_and(|expected| expected != generation)
    {
        return None;
    }
    marker.at_ms = Some(at_ms);
    Some(BargeArm(marker.token))
}

/// What the interruptible command that owns the reply should report.
pub fn outcome(arm: BargeArm, generation: Option<u64>) -> crate::dictation::BargeInOutcome {
    let marker = MARKER.lock().unwrap_or_else(|error| error.into_inner());
    if arm.0 == 0 || marker.token != arm.0 {
        return barge_outcome(0);
    }
    let matches = match (marker.expected, generation) {
        (Some(expected), Some(actual)) => expected == actual,
        (None, None) => true,
        _ => false,
    };
    match marker.at_ms {
        Some(at_ms) if matches => barge_outcome(at_ms + 1),
        _ => barge_outcome(0),
    }
}

/// Reads and claims the outcome for a stream close. The returned arm is zero
/// when a newer reply has already replaced the marker, so the stale close's
/// [`clear`] is a no-op.
pub fn outcome_stream(generation: u64) -> (crate::dictation::BargeInOutcome, BargeArm) {
    let marker = MARKER.lock().unwrap_or_else(|error| error.into_inner());
    if marker.token == 0 || marker.expected != Some(generation) {
        return (barge_outcome(0), BargeArm(0));
    }
    let cut = match marker.at_ms {
        Some(at_ms) => barge_outcome(at_ms + 1),
        None => barge_outcome(0),
    };
    (cut, BargeArm(marker.token))
}

/// Clears the marker after the command that owns it has read its outcome.
/// A stale close's token does not match the newer marker and is ignored.
pub fn clear(arm: BargeArm) {
    if arm.0 == 0 {
        return;
    }
    let mut marker = MARKER.lock().unwrap_or_else(|error| error.into_inner());
    if marker.token == arm.0 {
        marker.token = 0;
        marker.expected = None;
        marker.at_ms = None;
    }
}

/// `BargeBridge.reportAvailable(available)`.
#[cfg(target_os = "android")]
#[no_mangle]
pub extern "system" fn Java_ai_cottage_app_dictation_BargeBridge_reportAvailable<'local>(
    _env: jni::JNIEnv<'local>,
    _class: jni::objects::JClass<'local>,
    available: jni::sys::jboolean,
) {
    TALK_OVER_AVAILABLE.store(available != 0, Ordering::SeqCst);
}

/// `BargeBridge.interrupt()`: records the cut before stopping the reply playing
/// now, emits `speech://barge-in`, and reports whether a reply was cut.
#[cfg(target_os = "android")]
#[no_mangle]
pub extern "system" fn Java_ai_cottage_app_dictation_BargeBridge_interrupt<'local>(
    _env: jni::JNIEnv<'local>,
    _class: jni::objects::JClass<'local>,
) -> jni::sys::jboolean {
    let Some(app) = APP.get() else {
        return 0;
    };
    let Some(state) = app.try_state::<SpeechState>() else {
        return 0;
    };
    let speech = state.inner().clone();
    let Some((generation, at_ms)) = speech.playback_mark() else {
        return 0;
    };
    // Marker first: stopping the reply lets its owning command wake and read
    // the outcome immediately.
    let recorded = record(generation, at_ms);
    match speech.interrupt(app) {
        Some(segment) => {
            log::info!(
                "Call barge-in: Android talk-over gate stopped reply {generation} at segment {segment} ({at_ms} ms)"
            );
            let _ = app.emit(BARGE_IN_EVENT, BargeInEvent { at_ms });
            1
        }
        None => {
            if let Some(arm) = recorded {
                clear(arm);
            }
            0
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::MutexGuard;

    static TEST_LOCK: Mutex<()> = Mutex::new(());

    fn test_lock() -> MutexGuard<'static, ()> {
        TEST_LOCK.lock().unwrap_or_else(|error| error.into_inner())
    }

    #[test]
    fn markers_are_bound_to_their_reply_generation_and_late_cuts_are_ignored() {
        let _guard = test_lock();
        let first = arm(Some(7));
        record(7, 250);
        let cut = outcome(first, Some(7));
        assert!(cut.barged_in);
        assert_eq!(cut.at_ms, 250);
        // A different stream cannot read this reply's cut.
        assert!(!outcome(first, Some(8)).barged_in);
        assert!(!outcome(first, None).barged_in);
        clear(first);
        assert!(!outcome(first, Some(7)).barged_in);

        let batch = arm(None);
        record(9, 125);
        let cut = outcome(batch, None);
        assert!(cut.barged_in);
        assert_eq!(cut.at_ms, 125);
        assert!(!outcome(batch, Some(9)).barged_in);
        clear(batch);

        // A late interrupt from an old reply cannot record into the new one.
        let stream = arm(Some(10));
        record(9, 50);
        assert!(!outcome(stream, Some(10)).barged_in);
        record(10, 80);
        assert_eq!(outcome(stream, Some(10)).at_ms, 80);
        clear(stream);
    }

    #[test]
    fn stale_stream_clear_does_not_erase_the_newer_marker() {
        let _guard = test_lock();
        let old = arm(Some(11));
        record(11, 90);
        // The old close reads its own outcome, then the next reply arms before
        // the old close gets to clear its marker.
        let (old_cut, old_arm) = outcome_stream(11);
        assert!(old_cut.barged_in);
        let new = arm(Some(12));
        record(12, 140);
        // A stale close from stream 11 must not clear the newer marker.
        clear(old_arm);
        let cut = outcome(new, Some(12));
        assert!(cut.barged_in);
        assert_eq!(cut.at_ms, 140);
        clear(new);
    }

    #[test]
    fn stale_batch_clear_does_not_erase_the_newer_marker() {
        let _guard = test_lock();
        let old_batch = arm(None);
        record(13, 30);
        assert!(outcome(old_batch, None).barged_in);
        let new = arm(Some(14));
        record(14, 70);
        clear(old_batch);
        let cut = outcome(new, Some(14));
        assert!(cut.barged_in);
        assert_eq!(cut.at_ms, 70);
        clear(new);
    }

    #[test]
    fn stale_stream_arm_does_not_replace_a_newer_generation() {
        let _guard = test_lock();
        let current = arm(Some(21));
        let stale = arm(Some(20));
        record(21, 70);
        assert!(!outcome(stale, Some(20)).barged_in);
        let cut = outcome(current, Some(21));
        assert!(cut.barged_in);
        assert_eq!(cut.at_ms, 70);
        clear(current);
    }
}
