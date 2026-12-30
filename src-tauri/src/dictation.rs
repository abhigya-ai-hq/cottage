//! Dictation and voice mode for the desktop shell.
//!
//! The input half of voice. The user presses a mic control, speaks, and the
//! words come back as text. Capture is `cpal` (mono, 16 kHz) on the desktop.
//!
//! Every desktop turn is read on this device with the bundled whisper.cpp model
//! through `whisper-rs`. Audio is never written to disk and never leaves the
//! machine. The model is the file the bundle carries, verified against the hash
//! pinned in `scripts/whisper-model-pins.sh` before it is loaded.
//!
//! The phone shells use the OS recogniser through the dictation plugin, with
//! on-device mode required. This module still owns the desktop live session and
//! its interruptible playback path. See `docs/voice-input.md`.
//!
//! # State
//!
//! One document has one dictation. A second start while one is running is
//! rejected by the front end; this module also refuses to hold two recorders, so
//! a lost event cannot leave two microphones open.
//!
//! # Threads
//!
//! `cpal::Stream` is not `Send` on every backend, and a Whisper decode takes
//! seconds. The stream therefore lives on its own thread for the length of one
//! dictation, and every command that can block runs on the blocking pool.
//! Nothing here touches the UI thread.

// Android phones use the OS recogniser through the dictation plugin. The
// desktop helpers still compile here, so dead-code warnings are silenced as a
// group.
#![cfg_attr(target_os = "android", allow(dead_code))]

use std::collections::VecDeque;
use std::fs::File;
use std::io::Read;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering};
use std::sync::mpsc::{self, RecvTimeoutError};
use std::sync::{Arc, Mutex};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use cpal::traits::{DeviceTrait, HostTrait, StreamTrait};
use cpal::Sample;
use serde::Serialize;
use sha2::{Digest, Sha256};
use tauri::{AppHandle, Emitter, Manager, State};
use whisper_rs::{
    FullParams, SamplingStrategy, WhisperContext, WhisperContextParameters, WhisperState,
    WhisperVadContext, WhisperVadContextParams,
};

#[cfg(any(desktop, target_os = "android"))]
use crate::aec::{
    AdaptiveEchoGate, CaptureAction, EchoCanceller, GateHold, SampleTap, RATE as AEC_RATE,
    RESIDUAL_FLOOR,
};
#[cfg(any(desktop, target_os = "android"))]
use crate::tts::{PlaybackClock, RenderReference, SpeechState};

/// Where the bundle puts the model, relative to the resource directory.
///
/// Desktop only. The APK carries no recogniser weights: phones use the OS
/// on-device recogniser through the dictation plugin, which is why the Android
/// bundle no longer lists this file. See `docs/voice-input.md`.
#[cfg(not(target_os = "android"))]
const MODEL_RELATIVE: &str = "models/ggml-base-q5_1.bin";

/// The hash from `scripts/whisper-model-pins.sh`. Duplicated deliberately: the
/// build verifies the file it copies, and the app verifies the file it loads.
#[cfg(not(target_os = "android"))]
const MODEL_SHA256: &str = "422f1ae452ade6f30a004d7e5c6a43195e4433bc370bf23fac9cc591f01a8898";

/// The voice-activity model the streaming path gates the decoder with. It is
/// fetched by the same provider script and pinned there; the hash is duplicated
/// here for the same reason as the weights: the app verifies the file it loads.
const VAD_MODEL_RELATIVE: &str = "models/ggml-silero-v5.1.2.bin";
const VAD_MODEL_SHA256: &str = "29940d98d42b91fbd05ce489f3ecf7c72f0a42f027e4875919a28fb4c04ea2cf";

/// The IPC event a streaming session emits. Committed text is stable; tentative
/// text is the tail the decoder has not agreed on twice yet.
const STREAM_EVENT: &str = "dictation://transcript";

/// The event a running streaming session emits with the microphone's level, so
/// the voice orb moves with the person's voice instead of on a timer.
const LEVEL_EVENT: &str = "dictation://level";

/// How often a running session publishes a level. About sixty frames a second
/// lets the surface follow a syllable with no visible hold between samples.
///
/// The live mode's ticker runs on its own thread and reads the level the capture
/// callback already measured, so a Whisper decode on the worker never pauses the
/// wave. The one-shot streaming loop still ticks on its own wake.
const LEVEL_TICK: Duration = Duration::from_millis(16);

/// Full-scale reference for the level: the RMS of ordinary speech at a normal
/// distance from a desktop microphone. 0 dBFS is 1.0 peak and 0.707 RMS, which
/// speech never approaches; dividing by 0.2 puts a normal voice across the top
/// half of the 0..1 range instead of in its first tenth.
const LEVEL_FULL_SCALE: f32 = 0.2;

/// The event that tells the front end the user talked over a reply.
#[cfg(any(desktop, target_os = "android"))]
pub(crate) const BARGE_IN_EVENT: &str = "speech://barge-in";

/// The event a live voice-mode session emits when its capture cannot stay open.
/// The client ends the mode and reports the failure; it must never reopen a
/// capture per turn and call that listening.
const LIVE_ERROR_EVENT: &str = "dictation://live-error";

/// The event a live call emits when one turn could not be transcribed while
/// the capture stayed open. The mode shows the reason and keeps listening; the
/// next turn arrives on the same capture.
const TURN_ERROR_EVENT: &str = "dictation://turn-error";

/// How much of the audio heard before a barge-in is kept as the beginning of
/// the user's turn. The gate needs a few ticks to agree that the reader spoke,
/// so the words that started the interruption are already behind the newest
/// sample; one second covers the gate's hold and the VAD look-back.
#[cfg(any(desktop, target_os = "android"))]
const BARGE_IN_KEEP_SECONDS: f32 = 1.0;

/// How often the interruptible capture loop decides what to do with the
/// microphone. Short enough that the reply stops within a sentence, long enough
/// that the loop is not a second audio callback.
#[cfg(any(desktop, target_os = "android"))]
const GATE_TICK_MS: u32 = 20;
#[cfg(any(desktop, target_os = "android"))]
const GATE_TICK: Duration = Duration::from_millis(GATE_TICK_MS as u64);

const TARGET_RATE: u32 = 16_000;
const MAX_SECONDS: u32 = 60;
/// One turn's bound at 16 kHz, matching the dictation cap. A live call still
/// has one open microphone, but each turn retains and uploads at most this much.
const MAX_TURN_SAMPLES: usize = TARGET_RATE as usize * MAX_SECONDS as usize;
const MIN_SECONDS: f32 = 1.0;
/// Below this peak amplitude the recording is treated as silence, not decoded.
/// A quiet room still produces a few thousandths of a count on most microphones,
/// so this is deliberately well under speech and well over line noise.
const SILENCE_PEAK: f32 = 0.004;

/// Streaming cadence and window. A decode every ~700 ms over at most 15 s of
/// audio keeps each decode short enough to finish inside the next tick, and the
/// overlap keeps a word from being cut in half between two windows.
const STREAM_TICK: Duration = Duration::from_millis(700);
const STREAM_WINDOW_SECONDS: f32 = 15.0;
const STREAM_OVERLAP_SECONDS: f32 = 0.2;
/// The longest span a phone decodes in one window.
///
/// The desktop keeps 15 s because a desktop finishes the decode either way. On a
/// phone the encoder is the whole cost and it grows with the span, so a
/// monologue is committed in chunks of this length instead: the window starts
/// after the last committed word, so the sentence is still read once, and the
/// per-decode cost stays flat however long the caller talks.
#[cfg(any(test, target_os = "android"))]
const PHONE_WINDOW_SECONDS: f32 = 8.0;
/// Encoder context frames per second of audio. Whisper's encoder consumes 50
/// frames for every second of mel, so a window's encoder work can be bounded by
/// the audio it actually holds.
#[cfg(any(test, target_os = "android"))]
const AUDIO_CTX_PER_SECOND: f32 = 50.0;
/// Encoder frames kept past the end of the audio. The window starts one overlap
/// before the first word and the last phone frame may fall inside a partial
/// 20 ms mel frame.
///
/// Three seconds is what a fixed sentence set settled on, not a coverage
/// minimum: [`decode_audio_ctx`] already covers any slice of its own length at
/// any positive margin, so a smaller margin cannot truncate a slice by
/// arithmetic. On that set, three seconds matched the full window's words on
/// four of five sentences, the fifth being unstable at full width too. The
/// harness that chose it measured its own decode at a 1.1 s margin (190 frames
/// for a 2.7 s sentence); the shipped margin asks for 285 frames for the same
/// span, which is wider than anything measured.
#[cfg(any(test, target_os = "android"))]
const AUDIO_CTX_MARGIN_SECONDS: f32 = 3.0;
/// VAD looks at the newest audio only; a longer look-back would keep reporting
/// speech long after the speaker stopped.
const VAD_LOOKBACK_SECONDS: f32 = 1.2;
const VAD_THRESHOLD: f32 = 0.5;
/// The tail the end-of-turn rule asks about. Shorter than the decode look-back
/// on purpose: the decode wants to hear a word that straddles a window edge, and
/// a turn that ended must not wait a second for the gate to agree.
const ENDPOINT_VAD_SECONDS: f32 = 0.3;
/// How long the newest audio must be quiet before a streaming session ends by
/// itself, once speech has been heard.
///
/// Without this the session only ends when the control is pressed, which reads
/// as a microphone that never notices the sentence finished. A pause shorter
/// than this is punctuation. The real delay is this plus up to one 700 ms tick,
/// so it stays under a second and a half; a longer constant would make every
/// turn feel slow, a shorter one would cut a thoughtful pause in half.
const ENDPOINT_SILENCE: Duration = Duration::from_millis(700);
/// Phone analysis cadence. A phone turn is judged on live ticks while the
/// speaker is still finishing, so it ticks faster than a desktop stream decode
/// and pays only a small VAD/energy check per tick.
#[cfg(any(test, target_os = "android"))]
const PHONE_STREAM_TICK: Duration = Duration::from_millis(100);
/// How long a phone turn waits in confirmed silence before it ends.
///
/// The VAD tail and the energy gate decide when quiet starts; this countdown
/// runs only after both agree speech stopped. A shorter countdown than the
/// desktop's 700 ms gives a pure-rule bound of 350 ms plus up to one 100 ms
/// phone tick (0.4–0.5 s of confirmed silence). Whether 350 ms is safe against
/// a natural mid-sentence pause is not measured on a device: the loop's
/// 600 ms / 25% VAD majority window and the energy gate also hold
/// `recent_speech`, so the real last-word-to-endpoint latency and pause
/// behaviour remain unverified on hardware.
#[cfg(any(test, target_os = "android"))]
const PHONE_ENDPOINT_SILENCE: Duration = Duration::from_millis(350);
/// RMS below which a phone frame is never speech, whatever the VAD says.
///
/// A quiet room's microphone floor sits well under this, while a voice at the
/// phone's distance clears it. It carries the one-shot recorder's silence
/// number onto an RMS measurement of the turn's tail.
#[cfg(any(test, target_os = "android"))]
const SPEECH_ENERGY_FLOOR: f32 = 0.004;
/// How far a frame must stand above the learned room floor, or fall below the
/// recent peak, before it counts as speech.
///
/// The gate learns the room's steady RMS from low-level ticks. A background
/// floor at that same level is not speech and cannot keep a turn alive, while
/// a quiet speaker above a quiet room floor still clears it. The peak drop
/// also ends a turn when a louder voice falls back to the room.
#[cfg(any(test, target_os = "android"))]
const SPEECH_NOISE_RATIO: f32 = 2.0;
/// Quiet-room learning band: low-level ticks in this band teach the gate the
/// room's steady floor. Louder ticks are already clearly above ordinary room
/// noise, so they pass without a room baseline; this is not a speech ceiling.
#[cfg(any(test, target_os = "android"))]
const SPEECH_ROOM_NOISE_BAND: f32 = 0.02;
/// Analysis ticks the recent peak looks back over (about eleven seconds at the
/// 100 ms phone cadence).
#[cfg(any(test, target_os = "android"))]
const SPEECH_ENERGY_HISTORY_TICKS: usize = 112;
/// Sub-frame width for the energy measure, about one short syllable.
#[cfg(any(test, target_os = "android"))]
const SPEECH_ENERGY_WINDOW_MS: u32 = 50;

/// A failure the control can say out loud. `code` is the contract in
/// `docs/voice-input.md`; the message is for logs, never for the user.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DictationError {
    pub code: &'static str,
    pub message: String,
}

impl DictationError {
    fn new(code: &'static str, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
        }
    }

    fn code_only(code: &'static str) -> Self {
        Self {
            code,
            message: code.into(),
        }
    }
}

type DictationResult<T> = Result<T, DictationError>;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DictationStatus {
    pub available: bool,
    /// Why not, when `available` is false.
    pub code: Option<&'static str>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DictationTranscript {
    pub text: String,
    /// True when the 60-second cap ended the recording, so the front end can
    /// say the cap was hit while keeping what was heard.
    pub capped: bool,
}

/// The payload of `speech://barge-in`.
#[derive(Debug, Clone, Copy, Serialize)]
#[cfg(any(desktop, target_os = "android"))]
pub struct BargeInEvent {
    /// Milliseconds from the start of the reply to the frame that cut it.
    pub at_ms: u64,
}

/// What an interruptible reply did: play out, or get cut short.
#[derive(Debug, Clone, Copy, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg(any(desktop, target_os = "android"))]
pub struct BargeInOutcome {
    pub barged_in: bool,
    /// Where the reply was cut, in milliseconds from its start. Zero when it was
    /// not cut.
    pub at_ms: u64,
}

#[cfg(any(desktop, target_os = "android"))]
impl BargeInOutcome {
    /// The reply played to its end and the microphone closed with it.
    const PLAYED: Self = Self {
        barged_in: false,
        at_ms: 0,
    };
}

/// Reads the shared barge-in marker into the command outcome. Zero means the
/// reply played out; any other value is the interruption millisecond plus one
/// so zero can mean "not cut".
#[cfg(any(desktop, test, target_os = "android"))]
pub(crate) fn barge_outcome(marker: u64) -> BargeInOutcome {
    match marker {
        0 => BargeInOutcome::PLAYED,
        marker => BargeInOutcome {
            barged_in: true,
            at_ms: marker - 1,
        },
    }
}

#[derive(Default)]
struct ModelSlot {
    /// The result of the one hash check this process performs. The weights
    /// themselves are loaded per dictation and dropped with it, so opening the
    /// chat does not commit 57 MB to memory.
    verdict: Option<ModelVerdict>,
}

enum ModelVerdict {
    Verified,
    Invalid,
}

/// Which path owns the microphone. Only one can at a time.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum MicOwner {
    OneShot,
    Stream,
    /// The mode-level capture voice chat holds for a whole call: opened once on
    /// entry, closed once on exit, and never reopened between turns.
    Live,
}

/// What a live voice-mode session is told while it runs.
///
/// The capture belongs to the session for the whole mode, so the reply, the
/// privacy pause and the exit are messages to that one worker rather than
/// commands that open or close a microphone. That is what makes the mode a call
/// instead of one capture per turn.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum LiveSignal {
    /// A reply is about to play. The session stops decoding and gates the room
    /// for a talk-over, against the reply's own render reference.
    ReplyStarted,
    /// The reply is over and nobody interrupted: the session discards what the
    /// speaker played and listens on the same microphone.
    ReplyEnded,
    /// The reader turned the input off. The capture closes; the session stays.
    Mute,
    /// The reader turned it back on. The same session opens its capture again.
    Unmute,
    /// The mode ended and the capture closes.
    Stop,
    /// The mode ended and a start still inside the permission prompt must not
    /// publish.
    Cancel,
}

/// Everything the commands share about the microphone.
///
/// One mutex, not one per handle. `dictation_start` has to know whether a
/// streaming session is running and `dictation_stream_start` has to know
/// whether a recorder is, and taking one lock and then the other deadlocks a
/// racing start: each holds one slot and waits for the other. One lock has one
/// order, so a racing start has exactly one winner and neither command can
/// block on a lock the other is holding.
#[derive(Default)]
struct Slots {
    recorder: Option<Recorder>,
    stream: Option<StreamSession>,
    /// The mode-level session voice chat holds. It owns the capture across
    /// turns, so a `dictation_stream_start` that found it open is refused.
    live: Option<LiveSession>,
    /// Set between claiming the microphone and publishing the handle, so a
    /// start that is still opening its device refuses a second one too.
    starting: Option<MicOwner>,
}

#[derive(Clone, Default)]
pub struct DictationState {
    slots: Arc<Mutex<Slots>>,
    model: Arc<Mutex<ModelSlot>>,
    /// The voice-activity model, verified once per process like the weights.
    vad: Arc<Mutex<ModelSlot>>,
    /// Serializes decode work: one dictation at a time, and a stop that arrives
    /// while another decode is running waits instead of fighting it.
    decoding: Arc<AtomicBool>,
    /// Set by a cancel that arrives while `dictation_start` is still opening
    /// the stream. The start path consumes it and closes what it opened, so a
    /// navigate-away during the permission prompt cannot leave a live mic.
    cancelled: Arc<AtomicBool>,
}

/// The payload of `dictation://transcript`.
///
/// `committed` is final, `tentative` is the decoder's current guess for the
/// words after it, and `phase` says whether the session is still listening,
/// settling its tail, or done. Audio never crosses this event: only words.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StreamTranscriptEvent {
    pub committed: String,
    pub tentative: String,
    pub phase: &'static str,
}

fn stream_event(
    phase: &'static str,
    committed: &[String],
    tentative: &[String],
) -> StreamTranscriptEvent {
    StreamTranscriptEvent {
        committed: committed.join(" "),
        tentative: tentative.join(" "),
        phase,
    }
}

/// The payload of `dictation://level`. Audio never crosses this event: one
/// number, the loudness of the samples that just arrived. Nothing is written to
/// disk with it.
#[derive(Debug, Clone, Copy, Serialize)]
pub struct LevelEvent {
    pub level: f32,
}

/// The level of one tick's samples, 0..1 against [`LEVEL_FULL_SCALE`].
fn level_from(samples: &[f32]) -> f32 {
    level_from_rms(frame_rms(samples))
}

/// The same fixed scale for a level whose RMS is already measured.
fn level_from_rms(rms: f32) -> f32 {
    if rms.is_finite() {
        (rms / LEVEL_FULL_SCALE).clamp(0.0, 1.0)
    } else {
        0.0
    }
}

/// The capture callback's latest measured level, published without a buffer.
///
/// The audio callback already averages each device frame to mono for the sample
/// tap, so it sums those mono squares and stores one normalised level at the
/// end of the callback. The level ticker reads the newest value on its own
/// thread; the lock-free tap carries no audio to it.
#[cfg(any(desktop, target_os = "android"))]
struct CaptureLevel {
    level: AtomicU32,
}

#[cfg(any(desktop, target_os = "android"))]
impl CaptureLevel {
    fn new() -> Self {
        Self {
            level: AtomicU32::new(0),
        }
    }

    /// One callback's sum of squared mono samples and how many formed it.
    fn publish_energy(&self, sum_squares: f32, count: usize) {
        if count == 0 {
            return;
        }
        let rms = (sum_squares.max(0.0) / count as f32).sqrt();
        self.level
            .store(level_from_rms(rms).to_bits(), Ordering::Relaxed);
    }

    fn read(&self) -> f32 {
        f32::from_bits(self.level.load(Ordering::Relaxed))
    }
}

/// The live session's level ticker, on its own thread.
///
/// The live worker decodes Whisper windows synchronously and cannot wake to
/// publish a level while a decode runs. This thread keeps the cadence
/// independently and reads the newest value the capture callback measured.
/// `enabled` is the gate the worker and command side close on pause, reply,
/// stop and cancel, so a blocked decode can never leave stale levels flowing.
#[cfg(any(desktop, target_os = "android"))]
struct LevelPublisher {
    stop: Option<mpsc::Sender<()>>,
    handle: Option<JoinHandle<()>>,
}

#[cfg(any(desktop, target_os = "android"))]
impl LevelPublisher {
    fn spawn(
        level: Arc<CaptureLevel>,
        enabled: Arc<AtomicBool>,
        emit: impl FnMut(f32) + Send + 'static,
    ) -> DictationResult<Self> {
        Self::spawn_with_tick(level, enabled, LEVEL_TICK, emit)
    }

    fn spawn_with_tick(
        level: Arc<CaptureLevel>,
        enabled: Arc<AtomicBool>,
        tick: Duration,
        mut emit: impl FnMut(f32) + Send + 'static,
    ) -> DictationResult<Self> {
        let (stop_tx, stop_rx) = mpsc::channel::<()>();
        let handle = thread::Builder::new()
            .name("cottage-dictation-level".into())
            .spawn(move || {
                let mut next = Instant::now() + tick;
                loop {
                    let wait = next.saturating_duration_since(Instant::now());
                    match stop_rx.recv_timeout(wait) {
                        Ok(()) | Err(RecvTimeoutError::Disconnected) => return,
                        Err(RecvTimeoutError::Timeout) => {}
                    }
                    if enabled.load(Ordering::Acquire) {
                        emit(level.read());
                    }
                    next += tick;
                    let now = Instant::now();
                    if next <= now {
                        next = now + tick;
                    }
                }
            })
            .map_err(|error| DictationError::new("decode-failed", format!("{error}")))?;
        Ok(Self {
            stop: Some(stop_tx),
            handle: Some(handle),
        })
    }

    fn stop(&mut self) {
        if let Some(stop) = self.stop.take() {
            let _ = stop.send(());
        }
        if let Some(handle) = self.handle.take() {
            let _ = handle.join();
        }
    }
}

#[cfg(any(desktop, target_os = "android"))]
impl Drop for LevelPublisher {
    fn drop(&mut self) {
        self.stop();
    }
}

/// What one wake of the session loop decided, before any model work: whether
/// the session is over, and, if not, the samples that arrived and the level to
/// publish for them.
///
/// The order is the rule. A stop, a cancel, a disconnect or the cap ends the
/// session on the wake that saw it: that wake reads no audio and publishes no
/// level. Only a continuing wake reaches the samples.
enum Wake {
    /// The session is over. The ticker is already closed when this is returned.
    Ended { cancelled: bool },
    /// The session continues with the samples this wake read. `level` is the
    /// value to publish, `None` since the ticker closed and a late buffer
    /// arrived anyway.
    Audio { tail: Vec<f32>, level: Option<f32> },
}

/// Publishes the level of the samples a streaming session already reads.
///
/// The samples are the ones the decoder gets, so this is one pass over the new
/// audio per tick: no second microphone, no second buffer. `running` is the
/// session gate: the wake that ends the session closes it, so a late buffer
/// cannot move a microphone that has closed.
struct LevelMeter {
    running: bool,
}

impl LevelMeter {
    fn new() -> Self {
        Self { running: true }
    }

    /// One wake of the session loop: the signal, the cap, then the samples.
    /// `emit` is called at most once, and only while the session continues, so
    /// the caller has no way to publish a level for a wake that ended it.
    fn wake(
        &mut self,
        signal: Result<CaptureSignal, RecvTimeoutError>,
        source: &mut dyn AudioSource,
        emit: &mut dyn FnMut(f32),
    ) -> Wake {
        let cancelled = match signal {
            Ok(CaptureSignal::Stop) => false,
            Ok(CaptureSignal::Cancel) | Err(RecvTimeoutError::Disconnected) => true,
            // Only the interruptible path sends this, and it sends it before the
            // session starts. A timeout is the ordinary case: a tick with no
            // signal.
            Ok(CaptureSignal::ReplyEnded) | Err(RecvTimeoutError::Timeout) => {
                // The cap ends capture, not the session: the words heard up to it
                // are still decoded once the user stops.
                if source.capped() {
                    self.stop();
                    return Wake::Ended { cancelled: false };
                }
                let tail = source.tail();
                let level = self.read(&tail);
                if let Some(value) = level {
                    emit(value);
                }
                return Wake::Audio { tail, level };
            }
        };
        self.stop();
        Wake::Ended { cancelled }
    }

    /// The level for this tick's samples, or `None` once the session ended.
    fn read(&self, samples: &[f32]) -> Option<f32> {
        self.running.then(|| level_from(samples))
    }

    fn stop(&mut self) {
        self.running = false;
    }
}

/// A word from one streaming decode, with where it ended inside the window it
/// was decoded from. The time is what lets the next window start after the last
/// committed word instead of re-decoding it.
struct HypothesisWord {
    text: String,
    end_seconds: f32,
}

/// The LocalAgreement-2 commit policy, as a pure function.
///
/// `committed` is the words the current window already treats as settled — in a
/// session that is the previous hypothesis — and `hypothesis` is the decode that
/// just finished. The longest common prefix of the two is agreement, so it is
/// returned as committed; everything after it stays tentative and may change on
/// the next decode. A word that was heard one way and then the other is not in
/// the prefix, so it is never frozen early, and a hypothesis that is shorter
/// than the settled words shortens the result with it.
fn commit_words(committed: &[String], hypothesis: &[String]) -> (Vec<String>, Vec<String>) {
    let agreement = committed
        .iter()
        .zip(hypothesis)
        .take_while(|(left, right)| left == right)
        .count();
    (
        hypothesis[..agreement].to_vec(),
        hypothesis[agreement..].to_vec(),
    )
}

enum CaptureSignal {
    Stop,
    Cancel,
    /// The interruptible path's reply ended (played out, or stopped by the
    /// barge-in itself). The capture loop moves from gating to transcribing, or
    /// closes when nobody interrupted.
    ReplyEnded,
}

struct CaptureOutput {
    samples: Vec<f32>,
    capped: bool,
    cancelled: bool,
}

struct Recorder {
    signal: mpsc::Sender<CaptureSignal>,
    handle: JoinHandle<DictationResult<CaptureOutput>>,
}

/// Resolves the model from the bundle. A debug build also accepts the working
/// copy the provider script leaves in `src-tauri/models/`, so `tauri dev` works
/// without a bundle step; a release build has only the resource.
#[cfg(not(target_os = "android"))]
fn asset_path(app: &AppHandle, relative: &str) -> Option<PathBuf> {
    if let Ok(directory) = app.path().resource_dir() {
        let bundled = directory.join(relative);
        if bundled.is_file() {
            return Some(bundled);
        }
    }

    #[cfg(debug_assertions)]
    {
        let working = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join(relative);
        if working.is_file() {
            return Some(working);
        }
    }

    None
}

/// A resource the APK carries has no file-system path: it is an entry in the
/// assets archive. `whisper.cpp` opens weights by path, so the first use copies
/// the entry out of the APK once, verifying the pinned hash as it writes, and
/// every later use reads the copy. Nothing is downloaded, and a file whose bytes
/// do not match the pin is deleted rather than loaded.
#[cfg(target_os = "android")]
fn asset_path(_app: &AppHandle, relative: &str) -> Option<PathBuf> {
    debug_assert_eq!(relative, VAD_MODEL_RELATIVE);
    materialize_asset(relative, VAD_MODEL_SHA256)
}

/// The app's private files directory, through the same Java context the asset
/// manager and the audio host use.
#[cfg(target_os = "android")]
fn app_files_dir() -> Result<PathBuf, String> {
    use jni::objects::JObject;

    let context = std::panic::catch_unwind(ndk_context::android_context)
        .map_err(|_| "the Android context is not initialised".to_string())?;
    let vm = unsafe { jni::JavaVM::from_raw(context.vm().cast()) }
        .map_err(|error| format!("cannot reach the JVM: {error}"))?;
    let mut env = vm
        .attach_current_thread()
        .map_err(|error| format!("cannot attach to the JVM: {error}"))?;
    let activity = unsafe { JObject::from_raw(context.context().cast()) };
    let directory = env
        .call_method(&activity, "getFilesDir", "()Ljava/io/File;", &[])
        .and_then(|value| value.l())
        .map_err(|error| format!("cannot read the files directory: {error}"))?;
    let path = env
        .call_method(&directory, "getAbsolutePath", "()Ljava/lang/String;", &[])
        .and_then(|value| value.l())
        .map_err(|error| format!("cannot read the files path: {error}"))?;
    let path: String = env
        .get_string(&path.into())
        .map_err(|error| format!("cannot read the files path: {error}"))?
        .into();
    Ok(PathBuf::from(path))
}

/// The cached copy of one APK asset, writing it on first use.
#[cfg(target_os = "android")]
fn materialize_asset(relative: &str, expected: &str) -> Option<PathBuf> {
    use std::io::Write;

    let name = std::path::Path::new(relative)
        .file_name()
        .and_then(|name| name.to_str())?;
    let directory = match app_files_dir() {
        Ok(directory) => directory.join("models"),
        Err(error) => {
            log::warn!("Model asset copy failed: {error}");
            return None;
        }
    };
    let target = directory.join(name);
    if target.is_file() {
        return Some(target);
    }
    let assets = match crate::android_assets::Assets::connect() {
        Ok(assets) => assets,
        Err(error) => {
            log::warn!("Model asset copy failed: {error}");
            return None;
        }
    };
    if !assets.is_file(relative) {
        log::warn!("Model asset is not in the APK: {relative}");
        return None;
    }
    let mut asset = match assets.open(relative) {
        Ok(asset) => asset,
        Err(error) => {
            log::warn!("Model asset open failed: {error}");
            return None;
        }
    };
    if let Err(error) = std::fs::create_dir_all(&directory) {
        log::warn!("Model asset directory failed: {error}");
        return None;
    }
    let temporary = directory.join(format!("{name}.part"));
    let created = match File::create(&temporary) {
        Ok(file) => file,
        Err(error) => {
            log::warn!("Model asset copy create failed: {error}");
            return None;
        }
    };
    let mut writer = std::io::BufWriter::new(created);
    let mut hasher = Sha256::new();
    let mut buffer = vec![0u8; 1024 * 1024];
    loop {
        let read = match asset.read(&mut buffer) {
            Ok(read) => read,
            Err(error) => {
                log::warn!("Model asset read failed: {error}");
                let _ = std::fs::remove_file(&temporary);
                return None;
            }
        };
        if read == 0 {
            break;
        }
        hasher.update(&buffer[..read]);
        if let Err(error) = writer.write_all(&buffer[..read]) {
            log::warn!("Model asset write failed: {error}");
            let _ = std::fs::remove_file(&temporary);
            return None;
        }
    }
    if let Err(error) = writer.flush() {
        log::warn!("Model asset flush failed: {error}");
        let _ = std::fs::remove_file(&temporary);
        return None;
    }
    drop(writer);
    let actual = format!("{:x}", hasher.finalize());
    if actual != expected {
        log::warn!(
            "Model asset {relative} hash {actual} does not match pinned {expected}"
        );
        let _ = std::fs::remove_file(&temporary);
        return None;
    }
    if let Err(error) = std::fs::rename(&temporary, &target) {
        log::warn!("Model asset rename failed: {error}");
        let _ = std::fs::remove_file(&temporary);
        return None;
    }
    Some(target)
}

/// Whether the APK carries the voice-activity model, asked without copying it:
/// a status probe on composer mount must not pay for a call that may never
/// happen.
#[cfg(target_os = "android")]
fn model_shipped(relative: &str) -> bool {
    if let Ok(directory) = app_files_dir() {
        let name = std::path::Path::new(relative)
            .file_name()
            .and_then(|name| name.to_str())
            .unwrap_or_default();
        if directory.join("models").join(name).is_file() {
            return true;
        }
    }
    crate::android_assets::Assets::connect()
        .map(|assets| assets.is_file(relative))
        .unwrap_or(false)
}

#[cfg(not(target_os = "android"))]
fn model_path(app: &AppHandle) -> Option<PathBuf> {
    asset_path(app, MODEL_RELATIVE)
}

fn sha256_file(path: &PathBuf) -> std::io::Result<String> {
    let mut file = File::open(path)?;
    let mut hasher = Sha256::new();
    let mut buffer = vec![0u8; 1024 * 1024];
    loop {
        let read = file.read(&mut buffer)?;
        if read == 0 {
            break;
        }
        hasher.update(&buffer[..read]);
    }
    Ok(format!("{:x}", hasher.finalize()))
}

/// Verifies the model once per process and returns its path. Loading the
/// weights is deliberately not part of this: `dictation_status` runs on composer
/// mount, and a user who never dictates should not pay for the model in RSS.
#[cfg(not(target_os = "android"))]
fn verify_model(app: &AppHandle, state: &DictationState) -> DictationResult<PathBuf> {
    let mut slot = state
        .model
        .lock()
        .unwrap_or_else(|error| error.into_inner());

    if let Some(verdict) = &slot.verdict {
        match verdict {
            ModelVerdict::Verified => {
                if let Some(path) = model_path(app) {
                    return Ok(path);
                }
            }
            ModelVerdict::Invalid => {
                return Err(DictationError::new(
                    "model-invalid",
                    "the dictation model failed its hash check",
                ));
            }
        }
    }

    let path = model_path(app).ok_or_else(|| {
        DictationError::new(
            "unsupported",
            "the bundle carries no dictation model (run scripts/provide-whisper-model.sh)",
        )
    })?;

    let actual = sha256_file(&path).map_err(|error| {
        DictationError::new(
            "model-invalid",
            format!("cannot read {}: {error}", path.display()),
        )
    })?;
    if actual != MODEL_SHA256 {
        slot.verdict = Some(ModelVerdict::Invalid);
        return Err(DictationError::new(
            "model-invalid",
            format!("model hash {actual} does not match the pinned hash"),
        ));
    }
    slot.verdict = Some(ModelVerdict::Verified);
    Ok(path)
}

/// A phone has no bundled dictation model to verify: the APK carries no speech
/// model resources and phones use the OS on-device recogniser through the
/// dictation plugin. The one-shot and streaming commands are desktop-only and
/// are not registered on Android, but they still compile with this module, so
/// this answer keeps them building and names the truth if one is ever reached.
#[cfg(target_os = "android")]
fn verify_model(_app: &AppHandle, _state: &DictationState) -> DictationResult<PathBuf> {
    Err(DictationError::new(
        "unsupported",
        "this build has no bundled dictation model; phones use the OS on-device recogniser",
    ))
}

/// Verifies the voice-activity model once per process and returns its path.
///
/// A streaming session with no VAD model would have to decode every window,
/// including silence, which is exactly the battery and latency cost the gate
/// exists to avoid. A build without the file therefore refuses the session
/// outright; the client shows it as the same `model-invalid` failure a broken
/// weights file produces, because to the user both mean "this install cannot
/// dictate".
fn verify_vad(app: &AppHandle, state: &DictationState) -> DictationResult<PathBuf> {
    let mut slot = state.vad.lock().unwrap_or_else(|error| error.into_inner());

    if let Some(verdict) = &slot.verdict {
        match verdict {
            ModelVerdict::Verified => {
                if let Some(path) = asset_path(app, VAD_MODEL_RELATIVE) {
                    return Ok(path);
                }
            }
            ModelVerdict::Invalid => {
                return Err(DictationError::new(
                    "model-invalid",
                    "the voice-activity model failed its hash check",
                ));
            }
        }
    }

    let path = asset_path(app, VAD_MODEL_RELATIVE).ok_or_else(|| {
        DictationError::new(
            "model-invalid",
            "the bundle carries no voice-activity model (run scripts/provide-whisper-model.sh)",
        )
    })?;

    match verified_asset(&path, VAD_MODEL_SHA256, "voice-activity model") {
        Ok(()) => {
            slot.verdict = Some(ModelVerdict::Verified);
            Ok(path)
        }
        Err(error) => {
            slot.verdict = Some(ModelVerdict::Invalid);
            Err(error)
        }
    }
}

/// Reads a pinned file and compares its SHA-256. This is the VAD gate's rule,
/// split out so it can be tested without an `AppHandle`; the Whisper weights
/// keep their own inline comparison in `verify_model`.
fn verified_asset(path: &PathBuf, expected: &str, label: &str) -> DictationResult<()> {
    let actual = sha256_file(path).map_err(|error| {
        DictationError::new(
            "model-invalid",
            format!("cannot read {}: {error}", path.display()),
        )
    })?;
    if actual != expected {
        return Err(DictationError::new(
            "model-invalid",
            format!("{label} hash {actual} does not match the pinned hash"),
        ));
    }
    Ok(())
}

/// Whether macOS has already refused microphone access. The platform stays
/// silent when TCC has denied it, so silence alone is not evidence that nobody
/// spoke.
#[cfg(target_os = "macos")]
fn microphone_denied() -> bool {
    use objc2_av_foundation::{AVAuthorizationStatus, AVCaptureDevice, AVMediaTypeAudio};

    let status = unsafe {
        let Some(media) = AVMediaTypeAudio else {
            return false;
        };
        AVCaptureDevice::authorizationStatusForMediaType(media)
    };
    status.0 == AVAuthorizationStatus::Denied.0 || status.0 == AVAuthorizationStatus::Restricted.0
}

#[cfg(not(target_os = "macos"))]
fn microphone_denied() -> bool {
    false
}

/// Averages every channel of every frame into one mono stream at the device
/// rate. The callback only appends; the thread that owns the stream decides
/// when to stop.
fn build_stream(
    device: &cpal::Device,
    config: &cpal::StreamConfig,
    sample_format: cpal::SampleFormat,
    sink: Arc<Mutex<Vec<f32>>>,
    frames: Arc<AtomicU64>,
    capped: Arc<AtomicBool>,
) -> DictationResult<cpal::Stream> {
    let channels = config.channels as usize;
    let max_frames = u64::from(config.sample_rate) * u64::from(MAX_SECONDS);
    let on_error = |error: cpal::Error| {
        log::warn!("Dictation capture error: {error}");
    };

    macro_rules! stream_for {
        ($sample:ty) => {{
            let sink = Arc::clone(&sink);
            let frames = Arc::clone(&frames);
            let capped = Arc::clone(&capped);
            device
                .build_input_stream(
                    config.clone(),
                    move |data: &[$sample], _: &cpal::InputCallbackInfo| {
                        let mut mono = sink.lock().unwrap_or_else(|error| error.into_inner());
                        for frame in data.chunks(channels) {
                            // The cap bounds memory as well as duration: a
                            // dictation left open must not grow the buffer past
                            // the length it will ever decode.
                            if frames.load(Ordering::Relaxed) >= max_frames {
                                capped.store(true, Ordering::Relaxed);
                                break;
                            }
                            let sum: f32 =
                                frame.iter().map(|sample| f32::from_sample(*sample)).sum();
                            mono.push(sum / channels as f32);
                            frames.fetch_add(1, Ordering::Relaxed);
                        }
                    },
                    on_error,
                    None,
                )
                .map_err(|error| DictationError::new("no-input-device", format!("{error}")))
        }};
    }

    match sample_format {
        cpal::SampleFormat::F32 => stream_for!(f32),
        cpal::SampleFormat::I16 => stream_for!(i16),
        cpal::SampleFormat::U16 => stream_for!(u16),
        cpal::SampleFormat::I32 => stream_for!(i32),
        cpal::SampleFormat::U8 => stream_for!(u8),
        other => Err(DictationError::new(
            "unsupported",
            format!("unsupported input sample format {other:?}"),
        )),
    }
}

/// Resampling to the 16 kHz whisper.cpp expects.
///
/// The common device rates are integer multiples of 16 kHz, and a bare point
/// sample there folds everything above 8 kHz back into speech as aliasing. For
/// those rates each output is the mean of its window, which is a cheap
/// anti-alias filter. Other rates (8 kHz capture, odd USB interfaces) fall back
/// to linear interpolation, where the error is small relative to the model's
/// own tolerance.
fn resample(samples: &[f32], from: u32) -> Vec<f32> {
    if from == TARGET_RATE || samples.is_empty() {
        return samples.to_vec();
    }

    let ratio = f64::from(from) / f64::from(TARGET_RATE);
    if ratio > 1.0 && (ratio - ratio.round()).abs() < 0.01 {
        let width = ratio.round() as usize;
        let length = samples.len() / width;
        return (0..length)
            .map(|index| {
                let window = &samples[index * width..(index + 1) * width];
                window.iter().sum::<f32>() / width as f32
            })
            .collect();
    }

    let length = (samples.len() as f64 / ratio).floor() as usize;
    let mut out = Vec::with_capacity(length);
    for index in 0..length {
        let position = index as f64 * ratio;
        let left = position.floor() as usize;
        let right = (left + 1).min(samples.len() - 1);
        let weight = (position - left as f64) as f32;
        out.push(samples[left] * (1.0 - weight) + samples[right] * weight);
    }
    out
}

fn peak(samples: &[f32]) -> f32 {
    samples
        .iter()
        .fold(0.0_f32, |peak, sample| peak.max(sample.abs()))
}

/// The resampling rule [`resample`] uses, named once so the streaming
/// accumulator cannot pick a different one.
enum ResampleMode {
    /// The device already records at 16 kHz.
    Identity,
    /// An integer multiple of 16 kHz, averaged over `width` input samples.
    Box(usize),
    /// Any other rate, interpolated.
    Linear(f64),
}

fn resample_mode(from: u32) -> ResampleMode {
    if from == TARGET_RATE {
        return ResampleMode::Identity;
    }
    let ratio = f64::from(from) / f64::from(TARGET_RATE);
    if ratio > 1.0 && (ratio - ratio.round()).abs() < 0.01 {
        ResampleMode::Box(ratio.round() as usize)
    } else {
        ResampleMode::Linear(ratio)
    }
}

/// [`resample`], fed one tick at a time.
///
/// A session's capture buffer only ever grows, and a whole-buffer resample per
/// tick would copy and filter the entire recording every 700 ms while the audio
/// callback waits on the same lock. This keeps only the raw samples the next
/// output needs, appends output as soon as it is computable, and reproduces
/// `resample` over the whole buffer exactly — same values, same truncation rule.
/// The session's windows therefore see the same 16 kHz stream the one-shot path
/// would have produced for the same capture.
struct IncrementalResampler {
    mode: ResampleMode,
    /// Every 16 kHz sample produced so far.
    out: Vec<f32>,
    /// Raw samples the next output still needs, and the whole-stream index of
    /// `raw[0]`.
    raw: Vec<f32>,
    base: usize,
    /// How many raw samples have been fed in, and output samples produced.
    fed: usize,
    produced: usize,
    /// Input index of the next box-filter window, and the first raw index linear
    /// interpolation still needs.
    window_start: usize,
    /// The most 16 kHz samples this resampler retains, so a continuous turn
    /// cannot grow memory without bound.
    limit: usize,
}

impl IncrementalResampler {
    fn new(from: u32) -> Self {
        Self {
            mode: resample_mode(from),
            out: Vec::new(),
            raw: Vec::new(),
            base: 0,
            fed: 0,
            produced: 0,
            window_start: 0,
            limit: MAX_TURN_SAMPLES,
        }
    }

    /// The 16 kHz samples produced so far. Complete for everything except the
    /// one clamped output `finish` settles.
    fn samples(&self) -> &[f32] {
        &self.out
    }

    /// Whether the retained turn has reached its cap.
    fn is_full(&self) -> bool {
        self.out.len() >= self.limit
    }

    /// Keeps at most [`Self::limit`] output samples. The cap is also enforced
    /// here, not only by the loop that resets a turn, so no caller can grow the
    /// buffer past the cap.
    fn cap_output(&mut self) {
        if self.out.len() > self.limit {
            self.out.truncate(self.limit);
        }
    }

    fn push(&mut self, input: &[f32]) {
        if input.is_empty() {
            return;
        }
        match self.mode {
            ResampleMode::Identity => {
                self.out.extend_from_slice(input);
                self.fed += input.len();
                self.produced = self.out.len();
            }
            ResampleMode::Box(width) => {
                self.raw.extend_from_slice(input);
                self.fed += input.len();
                while self.window_start + width <= self.fed {
                    let from = self.window_start - self.base;
                    let window = &self.raw[from..from + width];
                    self.out.push(window.iter().sum::<f32>() / width as f32);
                    self.produced += 1;
                    self.window_start += width;
                }
                let drop = self.window_start - self.base;
                self.raw.drain(..drop);
                self.base = self.window_start;
            }
            ResampleMode::Linear(ratio) => {
                self.raw.extend_from_slice(input);
                self.fed += input.len();
                let limit = (self.fed as f64 / ratio).floor() as usize;
                while self.produced < limit {
                    let left = (self.produced as f64 * ratio).floor() as usize;
                    if left + 1 >= self.fed {
                        break;
                    }
                    let value = self.interpolate(left, ratio);
                    self.out.push(value);
                    self.produced += 1;
                }
                let next_left = (self.produced as f64 * ratio).floor() as usize;
                let drop = next_left.saturating_sub(self.base);
                self.raw.drain(..drop);
                self.base += drop;
            }
        }
        self.cap_output();
    }

    /// Settles the last output, which `resample` clamps to the final sample
    /// because it has no right-hand neighbour.
    fn finish(self) -> Vec<f32> {
        let Self {
            mode,
            out,
            raw,
            base,
            fed,
            produced,
            limit: max_samples,
            ..
        } = self;
        match mode {
            ResampleMode::Linear(ratio) => {
                let mut out = out;
                let total = (fed as f64 / ratio).floor() as usize;
                for index in produced..total {
                    if out.len() >= max_samples {
                        break;
                    }
                    let position = index as f64 * ratio;
                    let left = position.floor() as usize;
                    let right = (left + 1).min(fed.saturating_sub(1));
                    let weight = (position - left as f64) as f32;
                    out.push(raw[left - base] * (1.0 - weight) + raw[right - base] * weight);
                }
                out.truncate(max_samples);
                out
            }
            _ => {
                let mut out = out;
                out.truncate(max_samples);
                out
            }
        }
    }

    fn interpolate(&self, left: usize, ratio: f64) -> f32 {
        let position = self.produced as f64 * ratio;
        let weight = (position - left as f64) as f32;
        self.raw[left - self.base] * (1.0 - weight) + self.raw[left + 1 - self.base] * weight
    }
}

/// An open microphone and the buffer it writes to, at the device's own rate.
/// Created on, and confined to, the thread that owns the stream.
struct Capture {
    /// `None` once the microphone has been closed; the stream is not `Send`, so
    /// it is dropped where it was built.
    stream: Option<cpal::Stream>,
    sink: Arc<Mutex<Vec<f32>>>,
    capped: Arc<AtomicBool>,
    rate: u32,
    /// How much of `sink` the caller has already taken.
    consumed: usize,
}

/// Where a streaming session takes its audio from.
///
/// The two implementations are the plain device capture (silence and speech, no
/// reply playing) and the interruptible capture (the reply's echo already
/// subtracted). Keeping the session on a trait rather than on `Capture` is what
/// lets the barge-in path keep what it heard instead of opening the microphone
/// a second time.
trait AudioSource {
    /// The rate of the samples `tail` returns.
    fn rate(&self) -> u32;
    /// The samples that arrived since the previous call, at `rate`.
    fn tail(&mut self) -> Vec<f32>;
    /// True once the 60 s cap has been reached.
    fn capped(&self) -> bool;
    /// Releases the microphone. The session calls this before waiting for a
    /// stop, so a failed decode never leaves a live mic behind.
    fn close(&mut self);
}

impl AudioSource for Capture {
    fn rate(&self) -> u32 {
        self.rate
    }

    /// Copies only the samples that arrived since the last tick. Moving
    /// `consumed` forward is what lets the streaming path avoid re-copying the
    /// whole recording every ~700 ms while the audio callback holds the same
    /// lock.
    fn tail(&mut self) -> Vec<f32> {
        let sink = self.sink.lock().unwrap_or_else(|error| error.into_inner());
        let start = self.consumed.min(sink.len());
        let tail = sink[start..].to_vec();
        self.consumed = sink.len();
        tail
    }

    fn capped(&self) -> bool {
        self.capped.load(Ordering::Relaxed)
    }

    fn close(&mut self) {
        self.stream.take();
    }
}

/// Opens the default microphone for a one-shot or streaming dictation: device
/// frames are averaged to mono and kept at the device's own rate.
fn open_capture() -> DictationResult<Capture> {
    let host = cpal::default_host();
    let device = host
        .default_input_device()
        .ok_or_else(|| DictationError::code_only("no-input-device"))?;
    let supported = device
        .default_input_config()
        .map_err(|error| DictationError::new("no-input-device", format!("{error}")))?;
    let rate = supported.sample_rate();
    let sample_format = supported.sample_format();
    let config: cpal::StreamConfig = supported.into();

    let sink = Arc::new(Mutex::new(Vec::<f32>::new()));
    let frames = Arc::new(AtomicU64::new(0));
    let capped = Arc::new(AtomicBool::new(false));

    let stream = build_stream(
        &device,
        &config,
        sample_format,
        Arc::clone(&sink),
        Arc::clone(&frames),
        Arc::clone(&capped),
    )?;

    stream
        .play()
        .map_err(|error| DictationError::new("decode-failed", format!("{error}")))?;

    Ok(Capture {
        stream: Some(stream),
        sink,
        capped,
        rate,
        consumed: 0,
    })
}

/// Builds the interruptible path's input stream: every frame is copied into a
/// bounded tap and nothing else.
///
/// The callback takes no lock, allocates nothing and logs nothing, which is what
/// separates this path from [`build_stream`]'s buffer under a mutex. The tap
/// refuses (and counts) a frame when the loop behind it has fallen behind.
#[cfg(any(desktop, target_os = "android"))]
fn build_tap_stream(
    device: &cpal::Device,
    config: &cpal::StreamConfig,
    sample_format: cpal::SampleFormat,
    tap: Arc<SampleTap>,
    frames: Arc<AtomicU64>,
    capped: Arc<AtomicBool>,
    level: Arc<CaptureLevel>,
) -> DictationResult<cpal::Stream> {
    let channels = config.channels as usize;
    let max_frames = u64::from(config.sample_rate) * u64::from(MAX_SECONDS);
    let on_error = |error: cpal::Error| {
        log::warn!("Barge-in capture error: {error}");
    };

    macro_rules! stream_for {
        ($sample:ty) => {{
            let tap = Arc::clone(&tap);
            let frames = Arc::clone(&frames);
            let capped = Arc::clone(&capped);
            let level = Arc::clone(&level);
            device
                .build_input_stream(
                    config.clone(),
                    move |data: &[$sample], _: &cpal::InputCallbackInfo| {
                        let mut sum_squares = 0.0_f32;
                        let mut counted = 0_usize;
                        for frame in data.chunks(channels) {
                            // The cap bounds the turn as well as memory: a
                            // session left open must not grow past the length it
                            // will ever decode.
                            if frames.load(Ordering::Relaxed) >= max_frames {
                                capped.store(true, Ordering::Relaxed);
                                break;
                            }
                            let sum: f32 =
                                frame.iter().map(|sample| f32::from_sample(*sample)).sum();
                            let mono = sum / channels as f32;
                            tap.push(mono);
                            frames.fetch_add(1, Ordering::Relaxed);
                            sum_squares += mono * mono;
                            counted += 1;
                        }
                        level.publish_energy(sum_squares, counted);
                    },
                    on_error,
                    None,
                )
                .map_err(|error| DictationError::new("no-input-device", format!("{error}")))
        }};
    }

    match sample_format {
        cpal::SampleFormat::F32 => stream_for!(f32),
        cpal::SampleFormat::I16 => stream_for!(i16),
        cpal::SampleFormat::U16 => stream_for!(u16),
        cpal::SampleFormat::I32 => stream_for!(i32),
        cpal::SampleFormat::U8 => stream_for!(u8),
        other => Err(DictationError::new(
            "unsupported",
            format!("unsupported input sample format {other:?}"),
        )),
    }
}

/// The interruptible path's microphone: device frames are cancelled against the
/// reply and kept as 16 kHz samples, so the turn survives the barge-in.
///
/// Confined to the thread that opened the stream, for the same reason as
/// [`Capture`]: `cpal::Stream` is not `Send` on every backend.
#[cfg(any(desktop, target_os = "android"))]
struct LiveCapture {
    stream: Option<cpal::Stream>,
    tap: Arc<SampleTap>,
    rate: u32,
    capped: Arc<AtomicBool>,
    canceller: EchoCanceller,
    /// The reply's frames, tapped by the playback callback.
    render: Arc<SampleTap>,
    /// Every clean 16 kHz sample of the turn so far, including the ones heard
    /// before the barge-in. This is the buffer the decoder starts from.
    clean: Vec<f32>,
    /// How much of `clean` the streaming session has already taken.
    consumed: usize,
    /// Reused across ticks, so a steady-state tick does not allocate.
    raw: Vec<f32>,
    reference: Vec<f32>,
}

#[cfg(any(desktop, target_os = "android"))]
impl LiveCapture {
    fn new(
        stream: Option<cpal::Stream>,
        tap: Arc<SampleTap>,
        rate: u32,
        capped: Arc<AtomicBool>,
        render: Arc<SampleTap>,
        canceller: EchoCanceller,
    ) -> Self {
        Self {
            stream,
            tap,
            rate,
            capped,
            canceller,
            render,
            clean: Vec::new(),
            consumed: 0,
            raw: Vec::new(),
            reference: Vec::new(),
        }
    }

    /// Pulls what the microphone and the playback callback have produced since
    /// the last tick, cancels the reply out, and appends the clean samples.
    fn pump(&mut self) {
        if self.capped.load(Ordering::Relaxed) {
            return;
        }
        self.raw.clear();
        self.reference.clear();
        let dropped = self.tap.drain(&mut self.raw);
        let render_dropped = self.render.drain(&mut self.reference);
        if render_dropped > 0 {
            // A hole in the reference means the filter was trained on audio the
            // app did not play. Keeping it would subtract the wrong echo for the
            // rest of the turn; starting again costs a fraction of a second of
            // cancellation and no words.
            self.canceller.reset();
        }
        if !self.reference.is_empty() {
            self.canceller.push_render(&self.reference);
        }
        if !self.raw.is_empty() {
            self.canceller.process(&self.raw, &mut self.clean);
        }
        if dropped > 0 {
            // A hole in the capture is not recoverable: the words around it were
            // never recorded. The turn ends here with what was heard, rather
            // than being decoded across the hole as if the two sides met.
            log::warn!("Barge-in capture lost {dropped} frame(s); ending the turn at the hole");
            self.capped.store(true, Ordering::Relaxed);
        }
        let cap = u64::from(AEC_RATE) * u64::from(MAX_SECONDS);
        if self.clean.len() as u64 >= cap {
            self.capped.store(true, Ordering::Relaxed);
            self.clean.truncate(cap as usize);
        }
    }

    /// The reply is over, so there is nothing left to cancel. The canceller
    /// becomes a resampler: plain capture, which is all the decoder needs.
    fn let_reply_end(&mut self) {
        if let Ok(bypass) = EchoCanceller::bypass(self.rate) {
            self.canceller = bypass;
        }
    }

    /// The newest `milliseconds` of clean audio, for the gate's energy test.
    fn newest(&self, milliseconds: u32) -> &[f32] {
        let length = (AEC_RATE * milliseconds / 1_000) as usize;
        let start = self.clean.len().saturating_sub(length);
        &self.clean[start..]
    }

    /// The newest `seconds` of clean audio, for the beginning of the turn a
    /// barge-in opened.
    fn recent(&self, seconds: f32) -> &[f32] {
        let length = (AEC_RATE as f32 * seconds) as usize;
        let start = self.clean.len().saturating_sub(length);
        &self.clean[start..]
    }

    /// Drops every clean sample older than `seconds`. A live session runs for
    /// the whole mode, so holding every sample of a call would be an unbounded
    /// recording; only what a barge-in may still need as the beginning of a
    /// turn is kept. The cap in [`pump`] is about a lost device, not about the
    /// length of a call.
    fn discard_older_than(&mut self, seconds: f32) {
        let keep = (AEC_RATE as f32 * seconds) as usize;
        let drop = self.clean.len().saturating_sub(keep);
        if drop == 0 {
            return;
        }
        self.clean.drain(..drop);
        self.consumed = self.consumed.saturating_sub(drop);
    }
}

#[cfg(any(desktop, target_os = "android"))]
impl AudioSource for LiveCapture {
    fn rate(&self) -> u32 {
        AEC_RATE
    }

    fn tail(&mut self) -> Vec<f32> {
        self.pump();
        let start = self.consumed.min(self.clean.len());
        let tail = self.clean[start..].to_vec();
        self.consumed = self.clean.len();
        tail
    }

    fn capped(&self) -> bool {
        self.capped.load(Ordering::Relaxed)
    }

    fn close(&mut self) {
        self.stream.take();
    }
}

/// Opens the microphone for the interruptible path and pairs it with a
/// canceller built for its actual capture rate.
#[cfg(any(desktop, target_os = "android"))]
fn open_interruptible_capture(
    render: Arc<SampleTap>,
    level: Arc<CaptureLevel>,
) -> DictationResult<LiveCapture> {
    let host = cpal::default_host();
    let device = host
        .default_input_device()
        .ok_or_else(|| DictationError::code_only("no-input-device"))?;
    let supported = device
        .default_input_config()
        .map_err(|error| DictationError::new("no-input-device", format!("{error}")))?;
    let rate = supported.sample_rate();
    let sample_format = supported.sample_format();
    let config: cpal::StreamConfig = supported.into();

    // The playback rate is the tap's to know; the canceller needs it to resample
    // the reference into its own rate.
    let render_rate = render.rate();
    let canceller = EchoCanceller::new(rate, render_rate)
        .map_err(|error| DictationError::new("aec-init-failed", format!("{error}")))?;

    let tap = Arc::new(SampleTap::new(rate, capture_capacity(rate)));
    let frames = Arc::new(AtomicU64::new(0));
    let capped = Arc::new(AtomicBool::new(false));

    let stream = build_tap_stream(
        &device,
        &config,
        sample_format,
        Arc::clone(&tap),
        Arc::clone(&frames),
        Arc::clone(&capped),
        Arc::clone(&level),
    )?;
    stream
        .play()
        .map_err(|error| DictationError::new("decode-failed", format!("{error}")))?;

    // The playback device has been running since the render reference was
    // asked for, and everything it played before this microphone opened cannot
    // have been heard by it. Discarding that backlog keeps the reference and the
    // capture aligned; keeping it would put the echo a second behind the
    // canceller's search window.
    let mut stale = Vec::new();
    render.drain(&mut stale);

    Ok(LiveCapture::new(
        Some(stream),
        tap,
        rate,
        capped,
        render,
        canceller,
    ))
}

/// How many frames the capture tap holds.
///
/// It has to span the slowest reader: the gate drains it every [`GATE_TICK`], but
/// the streaming session that follows a barge-in drains it once per [`LEVEL_TICK`]
/// (16 ms), and a frame it loses would be two hundred milliseconds of the user's
/// words. Two seconds is the margin, and it costs 384 KB at 48 kHz.
#[cfg(any(desktop, target_os = "android"))]
fn capture_capacity(rate: u32) -> usize {
    rate as usize * 2
}

/// One streaming session's worker. The thread owns the microphone, the model
/// context, and the decode window, so nothing here crosses to the UI thread.
struct StreamSession {
    signal: mpsc::Sender<CaptureSignal>,
    handle: JoinHandle<DictationResult<String>>,
}

/// The mode-level voice-chat session.
///
/// One capture, one worker, one model context for the whole call. The worker
/// emits a `final` at each endpoint and keeps capturing; replies, the privacy
/// pause and the exit are signals to it, never a reason to open a second
/// microphone. `barged` is shared with `speech_speak_interruptible`, which
/// reads the moment the user talked over the reply.
struct LiveSession {
    signal: mpsc::Sender<LiveSignal>,
    barged: Arc<AtomicU64>,
    /// Whether this live session can cancel its own playback out of the call's
    /// capture. Desktop sets it once the capture is open; Android sets it when
    /// the canceller builds against the playback reference. False means the
    /// interruptible commands refuse with `aec-init-failed` rather than faking
    /// a talk-over the session cannot hear.
    aec_ready: Arc<AtomicBool>,
    /// Shared with the live worker and its level ticker. The command side
    /// closes it before a pause, reply or stop reaches the worker, so a level
    /// cannot be emitted while a decode still holds the worker.
    level_enabled: Arc<AtomicBool>,
    handle: JoinHandle<DictationResult<()>>,
}

/// The payload of `dictation://live-error` and `dictation://turn-error`. A live
/// error ends the mode because its capture cannot stay open; a turn error is
/// one failed turn on a capture that stays open. `code` is the contract in
/// `docs/voice-input.md`.
#[derive(Debug, Clone, Serialize)]
pub struct LiveErrorEvent {
    pub code: &'static str,
}

/// Everything the worker keeps between ticks: what has been committed, what the
/// previous decode of the current window said, and where that window starts.
struct StreamWindow {
    committed: Vec<String>,
    previous: Vec<String>,
    /// Sample index in the 16 kHz stream where the uncommitted window begins.
    start: usize,
}

impl StreamWindow {
    fn new() -> Self {
        Self {
            committed: Vec::new(),
            previous: Vec::new(),
            start: 0,
        }
    }
}

fn stream_threads() -> i32 {
    std::thread::available_parallelism()
        .map(|count| count.get().min(4))
        .unwrap_or(2) as i32
}

/// The encoder window that matches `samples`, in context frames.
///
/// Whisper pads every input to 30 s and encodes all of it unless it is told
/// otherwise, so a three-second sentence costs the same encoder work as half a
/// minute. Passing the span back as `audio_ctx` is the difference between a
/// decode that fits inside a call's turn and one that does not: on the device
/// this was measured on, one 2.7 s sentence took 3805 ms at the model's full
/// window and 433 ms with a 190-frame encoder window (a 1.1 s margin), with the
/// same words out. The shipped margin is wider than the one measured, so the
/// same sentence asks for 285 frames here.
#[cfg(any(test, target_os = "android"))]
fn decode_audio_ctx(samples: usize) -> i32 {
    let seconds = samples as f32 / TARGET_RATE as f32;
    let frames = ((seconds + AUDIO_CTX_MARGIN_SECONDS) * AUDIO_CTX_PER_SECOND).ceil() as i32;
    // The margin is the floor: even an empty window asks for the margin's worth
    // of encoder, because a decode with no frames is not a decode. The ceiling
    // is the longest slice a phone can hand over with its margin included
    // (8 s + 3 s = 550), so raising [`PHONE_WINDOW_SECONDS`] raises the ceiling
    // with it instead of truncating the encoder under a longer slice.
    let ceiling = ((PHONE_WINDOW_SECONDS + AUDIO_CTX_MARGIN_SECONDS) * AUDIO_CTX_PER_SECOND) as i32;
    frames.min(ceiling)
}

/// What one decode asks the model for: the language to decode in, and how much
/// of the 30 s encoder window to run.
///
/// The two decisions belong to the caller, so they travel as one value rather
/// than as two loose arguments. Every desktop path passes [`DecodeRequest::FULL`]
/// — detection at the model's full width is cheap where a desktop decodes — and
/// a call passes [`DecodeRequest::for_call`], which pins the language the device
/// gave once and bounds the encoder to the window. A call never constructs
/// `FULL`: that is the double encoder pass this path exists to remove.
#[derive(Debug, Clone, PartialEq, Eq)]
struct DecodeRequest {
    /// `None` keeps per-decode detection.
    language: Option<String>,
    /// Encoder frames; 0 keeps the model's full width.
    audio_ctx: i32,
}

impl DecodeRequest {
    /// Detection over the model's full 30 s encoder.
    const FULL: Self = Self {
        language: None,
        audio_ctx: 0,
    };
}

#[cfg(any(test, target_os = "android"))]
impl DecodeRequest {
    /// What a call asks for a window of `samples`: the language the device gave
    /// once, and an encoder no wider than that window plus its margin.
    fn for_call(language: Option<&str>, samples: usize) -> Self {
        Self {
            language: language.map(str::to_string),
            audio_ctx: decode_audio_ctx(samples),
        }
    }
}

/// Decodes one window into words with their end times. The times let the next
/// window start after the last committed word instead of decoding it twice.
///
/// `request` says what to decode in and how much of the encoder to run. A phone
/// pays for both on every tick — auto-detection encodes the audio a second time,
/// at full width, before the language is known — so a call pins the language and
/// bounds the width; a desktop passes [`DecodeRequest::FULL`] and pays neither.
fn decode_window(
    state: &mut WhisperState,
    samples: &[f32],
    request: DecodeRequest,
) -> DictationResult<Vec<HypothesisWord>> {
    let mut params = FullParams::new(SamplingStrategy::Greedy { best_of: 1 });
    params.set_n_threads(stream_threads());
    params.set_language(request.language.as_deref());
    if request.audio_ctx > 0 {
        params.set_audio_ctx(request.audio_ctx);
    }
    params.set_translate(false);
    params.set_no_context(true);
    params.set_no_timestamps(false);
    params.set_single_segment(true);
    params.set_suppress_blank(true);
    params.set_print_special(false);
    params.set_print_progress(false);
    params.set_print_realtime(false);
    params.set_print_timestamps(false);

    state
        .full(params, samples)
        .map_err(|error| DictationError::new("decode-failed", format!("{error}")))?;

    let mut words = Vec::new();
    for segment in state.as_iter() {
        let Ok(text) = segment.to_str() else {
            continue;
        };
        let pieces: Vec<&str> = text.split_whitespace().collect();
        if pieces.is_empty() {
            continue;
        }
        // The decoder times a segment, not a word. Spreading the segment over
        // its words is close enough to advance the window: the 200 ms overlap
        // absorbs the error.
        let start = segment.start_timestamp() as f32 / 100.0;
        let end = segment.end_timestamp() as f32 / 100.0;
        let span = (end - start) / pieces.len() as f32;
        for (index, piece) in pieces.iter().enumerate() {
            words.push(HypothesisWord {
                text: (*piece).to_string(),
                end_seconds: start + span * (index + 1) as f32,
            });
        }
    }
    Ok(words)
}

/// Whether a streaming session should end on its own.
///
/// Silence alone is not enough: the caller only asks once speech has been heard,
/// so a quiet room before the first word never ends an empty session. Kept pure
/// so the boundary is testable without a model or a device.
fn endpoint_due(recent_speech: bool, silent_for: Duration) -> bool {
    endpoint_due_with(ENDPOINT_SILENCE, recent_speech, silent_for)
}

fn endpoint_due_with(threshold: Duration, recent_speech: bool, silent_for: Duration) -> bool {
    !recent_speech && silent_for >= threshold
}

/// The whole end-of-turn rule, including the guard that keeps a room quiet before
/// the first word from ending an empty session.
fn should_end_turn(heard_speech: bool, recent_speech: bool, silent_for: Duration) -> bool {
    heard_speech && endpoint_due(recent_speech, silent_for)
}

/// The phone's confirm-silence rule: same guards, shorter countdown.
#[cfg(any(test, target_os = "android"))]
fn phone_endpoint_due(recent_speech: bool, silent_for: Duration) -> bool {
    endpoint_due_with(PHONE_ENDPOINT_SILENCE, recent_speech, silent_for)
}

#[cfg(any(test, target_os = "android"))]
fn phone_should_end_turn(heard_speech: bool, recent_speech: bool, silent_for: Duration) -> bool {
    heard_speech && phone_endpoint_due(recent_speech, silent_for)
}

/// Whether the newest audio looks like speech. Silence is not decoded: on a
/// quiet room that is the difference between one decode per sentence and one
/// per 700 ms.
fn vad_speech(vad: &mut WhisperVadContext, samples: &[f32]) -> bool {
    vad_speech_span(vad, samples, VAD_LOOKBACK_SECONDS)
}

/// The same question over a shorter tail.
///
/// The 1.2 s look-back keeps a word from being cut between windows, but it also
/// keeps reporting speech for a second after the speaker stops. Ending a turn
/// asks about the newest audio only, so it uses this narrower span and the
/// 900 ms count starts when the speech actually ended.
fn vad_speech_span(vad: &mut WhisperVadContext, samples: &[f32], seconds: f32) -> bool {
    let lookback = (TARGET_RATE as f32 * seconds) as usize;
    let start = samples.len().saturating_sub(lookback);
    let recent = &samples[start..];
    if recent.len() < (TARGET_RATE as usize / 4) {
        return false;
    }
    if vad.detect_speech(recent).is_err() {
        return false;
    }
    vad_decision(vad.probabilities())
}

/// Whether a frame set contains speech, given the model's per-frame
/// probabilities. Split out so the threshold rule is testable without loading
/// the model.
fn vad_decision(probabilities: &[f32]) -> bool {
    probabilities
        .iter()
        .any(|probability| *probability > VAD_THRESHOLD)
}

/// How many words at the head of `words` repeat the tail of `committed`. The
/// window overlaps what was already committed so no word is cut, and the
/// overlap means a decode can hear the last committed word again; committing it
/// twice would duplicate it in the draft.
fn overlap_repeat(committed: &[String], words: &[String]) -> usize {
    const MAX_OVERLAP_WORDS: usize = 4;
    let overlap = committed.len().min(words.len()).min(MAX_OVERLAP_WORDS);
    for count in (1..=overlap).rev() {
        let same = words[..count]
            .iter()
            .zip(&committed[committed.len() - count..])
            .all(|(word, settled)| word == settled);
        if same {
            return count;
        }
    }
    0
}

/// Advances the window past the words that just committed, and returns the
/// event those words describe.
fn commit_hypothesis(
    window: &mut StreamWindow,
    start: usize,
    mut hypothesis: Vec<HypothesisWord>,
) -> StreamTranscriptEvent {
    let raw: Vec<String> = hypothesis.iter().map(|word| word.text.clone()).collect();
    let repeated = overlap_repeat(&window.committed, &raw);
    if repeated > 0 {
        hypothesis.drain(..repeated);
    }
    if hypothesis.is_empty() {
        return stream_event("listening", &window.committed, &window.previous);
    }

    let words: Vec<String> = hypothesis.iter().map(|word| word.text.clone()).collect();
    let (agreed, tentative) = commit_words(&window.previous, &words);

    if !agreed.is_empty() {
        window.committed.extend(agreed.iter().cloned());
        let last_end = hypothesis[agreed.len() - 1].end_seconds;
        let advance = ((last_end - STREAM_OVERLAP_SECONDS).max(0.0) * TARGET_RATE as f32) as usize;
        window.start = start + advance;
        window.previous = tentative.clone();
    } else {
        window.previous = words;
    }

    stream_event("listening", &window.committed, &tentative)
}

/// The words the tail decode adds to what is already committed.
fn merge_final_tail(committed: &[String], tail: Vec<String>) -> Vec<String> {
    let repeated = overlap_repeat(committed, &tail);
    let mut words = committed.to_vec();
    words.extend(tail.into_iter().skip(repeated));
    words
}

/// Root mean square of a frame, which is what the gate compares against its
/// floor. Split out so the gate tests and the loop cannot disagree on the
/// definition.
fn frame_rms(samples: &[f32]) -> f32 {
    if samples.is_empty() {
        return 0.0;
    }
    (samples.iter().map(|sample| sample * sample).sum::<f32>() / samples.len() as f32).sqrt()
}

/// Peak short-window RMS over the newly arrived span.
///
/// A single RMS over a whole 700 ms analysis tick dilutes a 40 ms word below
/// the floor. Measuring ~50 ms windows keeps a short word visible, and
/// discarding the largest sample of each window keeps one click from looking
/// like a syllable.
#[cfg(any(test, target_os = "android"))]
fn speech_energy_window(samples: &[f32]) -> f32 {
    let window = (TARGET_RATE as usize * SPEECH_ENERGY_WINDOW_MS as usize / 1_000).max(2);
    let mut peak = 0.0_f32;
    for chunk in samples.chunks(window) {
        if chunk.len() < 2 {
            continue;
        }
        let mut sum = 0.0_f32;
        let mut loudest = 0.0_f32;
        for sample in chunk {
            let square = sample * sample;
            sum += square;
            if square > loudest {
                loudest = square;
            }
        }
        let rms = ((sum - loudest) / (chunk.len() - 1) as f32).max(0.0).sqrt();
        if rms > peak {
            peak = rms;
        }
    }
    peak
}

/// Energy gate in front of the phone call's VAD.
///
/// Silero VAD can stay positive on room noise even when nothing is being said,
/// which kept a turn's tail alive for seconds after the last word and can open
/// a turn on ordinary non-DC noise. The gate learns a low-level room floor
/// from the quietest ambient tick and compares that floor with every tick:
/// steady background noise at its own RMS cannot count as speech, while a
/// quiet speaker above a quieter room floor still can. A clear drop below a
/// recently louder voice also ends the tail, and the absolute floor keeps
/// digital silence quiet. The scalar [`Self::allows`] history still never lets
/// a tick's own level become the floor that blocks a continuous quiet speaker.
#[cfg(any(test, target_os = "android"))]
struct SpeechEnergyGate {
    recent: VecDeque<f32>,
    room_noise: Option<f32>,
}

#[cfg(any(test, target_os = "android"))]
impl SpeechEnergyGate {
    fn new() -> Self {
        Self {
            recent: VecDeque::with_capacity(SPEECH_ENERGY_HISTORY_TICKS),
            room_noise: None,
        }
    }

    fn reset(&mut self) {
        self.recent.clear();
        self.room_noise = None;
    }

    /// Records this tick's energy and says whether it can be speech.
    ///
    /// The relative floor comes from prior ticks only. The current tick is
    /// never part of the floor that judges it, so a quiet onset or a continuous
    /// quiet speaker is not blocked by its own amplitude. Low-level ticks also
    /// teach the learned room-noise floor used by [`Self::above_room_noise`].
    fn allows(&mut self, tick_energy: f32) -> bool {
        if tick_energy <= SPEECH_ROOM_NOISE_BAND {
            self.room_noise = Some(match self.room_noise {
                Some(current) => current.min(tick_energy),
                None => tick_energy,
            });
        }
        let floor = if self.recent.is_empty() {
            SPEECH_ENERGY_FLOOR
        } else {
            let peak = self
                .recent
                .iter()
                .fold(0.0_f32, |highest, value| highest.max(*value));
            (peak / SPEECH_NOISE_RATIO).max(SPEECH_ENERGY_FLOOR)
        };
        if self.recent.len() == SPEECH_ENERGY_HISTORY_TICKS {
            self.recent.pop_front();
        }
        self.recent.push_back(tick_energy);
        tick_energy > floor
    }

    /// Says whether this tick clears the learned room-noise floor.
    ///
    /// Loud ticks above the low-level room band pass without depending on an
    /// ambient estimate; quiet ticks must stand above the learned room level
    /// (with the absolute floor as the minimum). Steady room noise at its own
    /// RMS therefore never keeps a turn alive, while a quiet speaker above a
    /// quieter room floor still clears it.
    fn above_room_noise(&self, tick_energy: f32) -> bool {
        if tick_energy > SPEECH_ROOM_NOISE_BAND {
            return true;
        }
        let floor = self
            .room_noise
            .unwrap_or(SPEECH_ENERGY_FLOOR)
            .max(SPEECH_ENERGY_FLOOR / SPEECH_NOISE_RATIO)
            * SPEECH_NOISE_RATIO;
        tick_energy > floor.max(SPEECH_ENERGY_FLOOR)
    }
}

/// Runs the interruptible reply: the microphone is open while it plays, the
/// canceller removes it from the capture, and the gate decides whether the user
/// talked over it.
///
/// Two phases share one microphone. The first gates the reply; the second is the
/// ordinary streaming session, handed the audio the first phase already collected
/// so the words spoken before the barge-in are not lost. A reply nobody talked
/// over closes the microphone and returns nothing.
#[cfg(any(desktop, target_os = "android"))]
fn run_interruptible(
    app: AppHandle,
    speech: SpeechState,
    weights: PathBuf,
    vad_model: PathBuf,
    reference: RenderReference,
    barged: Arc<AtomicU64>,
    signal_rx: mpsc::Receiver<CaptureSignal>,
    ready_tx: mpsc::Sender<DictationResult<()>>,
) -> DictationResult<String> {
    // The gate cannot decide anything without the voice-activity model, and a
    // model that will not load must not leave a microphone open.
    let vad_path = vad_model.to_string_lossy().to_string();
    let mut vad =
        WhisperVadContext::new(&vad_path, WhisperVadContextParams::default()).map_err(|error| {
            DictationError::new(
                "model-invalid",
                format!("whisper.cpp refused the voice-activity model: {error}"),
            )
        })?;

    let clock = Arc::clone(&reference.clock);
    let mut live = match open_interruptible_capture(reference.tap, Arc::new(CaptureLevel::new())) {
        Ok(live) => live,
        Err(error) => {
            let _ = ready_tx.send(Err(error.clone()));
            return Err(error);
        }
    };
    let _ = ready_tx.send(Ok(()));

    let mut hold = GateHold::new();
    let mut cut_in = false;
    let mut cancelled = false;
    // What the gate decided, so a floor set wrong shows up in a log line rather
    // than as "the user cannot interrupt" with nothing to go on.
    let mut gate_decisions = 0_u32;

    // Phase 1: gate the reply.
    loop {
        match signal_rx.recv_timeout(GATE_TICK) {
            Ok(CaptureSignal::Cancel) | Err(RecvTimeoutError::Disconnected) => {
                cancelled = true;
                break;
            }
            Ok(CaptureSignal::Stop) | Ok(CaptureSignal::ReplyEnded) => break,
            Err(RecvTimeoutError::Timeout) => {}
        }

        live.pump();
        if live.capped() {
            // The cap, or a capture hole: either way there is no more audio, and
            // the gate must not keep deciding on the last frame it saw. Before a
            // barge-in there is no turn to keep either: the capture exists only
            // to decide whether the user is interrupting, so the session stops
            // listening and lets the reply play on. After one, `stream_loop`
            // keeps what was heard up to the hole.
            break;
        }
        // A reply that has not reached the device has nothing to interrupt, and
        // nothing to cancel: its echo arrives later still. The frame is kept as
        // the start of the turn, which is what the gate would do with it anyway.
        let active = clock.is_active();
        let energy = frame_rms(live.newest(GATE_TICK_MS));
        let speaking = vad_speech(&mut vad, &live.clean);
        if hold.next(energy, active, speaking, GATE_TICK_MS) != CaptureAction::BargeIn {
            continue;
        }

        let Some(at_ms) = clock.since_start_ms() else {
            // The clock says nothing has played, so the decision was made on a
            // sentence that has no reply behind it yet.
            hold = GateHold::new();
            continue;
        };
        gate_decisions += 1;
        if speech.interrupt(&app).is_none() {
            // Nothing was playing after all: the reply ended between the frame
            // being captured and this decision. The turn belongs to the normal
            // dictation flow from here, not to a barge-in.
            hold = GateHold::new();
            continue;
        }
        cut_in = true;
        // Zero means "not cut", so the marker is one past the timestamp.
        barged.store(at_ms + 1, Ordering::SeqCst);
        live.let_reply_end();
        let _ = app.emit(BARGE_IN_EVENT, BargeInEvent { at_ms });
        break;
    }

    log::info!(
        "Barge-in gate: {gate_decisions} decision(s) over {} ms of reply",
        clock.since_start_ms().unwrap_or(0)
    );

    if cancelled || !cut_in {
        live.close();
        return Ok(String::new());
    }

    // Phase 2: the turn. The microphone stays open and its samples become the
    // beginning of what the decoder reads.
    let (context, mut stream_vad) = load_session(&weights, &vad_model)?;
    let mut state = context
        .create_state()
        .map_err(|error| DictationError::new("decode-failed", format!("{error}")))?;
    stream_loop(
        &app,
        &mut state,
        &mut stream_vad,
        &mut live,
        &signal_rx,
    )
}

#[cfg(any(desktop, target_os = "android"))]
fn spawn_interruptible(
    app: AppHandle,
    speech: SpeechState,
    weights: PathBuf,
    vad_model: PathBuf,
    reference: RenderReference,
    barged: Arc<AtomicU64>,
) -> DictationResult<StreamSession> {
    let (ready_tx, ready_rx) = mpsc::channel::<DictationResult<()>>();
    let (signal_tx, signal_rx) = mpsc::channel::<CaptureSignal>();

    let handle = thread::Builder::new()
        .name("cottage-barge-in".into())
        .spawn(move || {
            run_interruptible(
                app, speech, weights, vad_model, reference, barged, signal_rx, ready_tx,
            )
        })
        .map_err(|error| DictationError::new("decode-failed", format!("{error}")))?;

    // The microphone and the canceller are open before this returns, so a failure
    // is reported by the start call rather than by a later stop.
    match ready_rx.recv_timeout(Duration::from_secs(20)) {
        Ok(Ok(())) => Ok(StreamSession {
            signal: signal_tx,
            handle,
        }),
        Ok(Err(error)) => {
            let _ = handle.join();
            Err(error)
        }
        Err(_) => {
            let _ = signal_tx.send(CaptureSignal::Cancel);
            Err(DictationError::new(
                "permission-denied",
                "microphone access was not granted",
            ))
        }
    }
}

/// Loads the decoder and the voice-activity model for one session. The context
/// is returned with its state because whisper.cpp's state borrows the context:
/// the two cannot be split into a struct, so the caller keeps both.
fn load_session(
    weights: &PathBuf,
    vad_model: &PathBuf,
) -> DictationResult<(WhisperContext, WhisperVadContext)> {
    let context = WhisperContext::new_with_params(weights, WhisperContextParameters::default())
        .map_err(|error| {
            DictationError::new(
                "model-invalid",
                format!("whisper.cpp refused the model: {error}"),
            )
        })?;
    let vad_path = vad_model.to_string_lossy().to_string();
    let vad =
        WhisperVadContext::new(&vad_path, WhisperVadContextParams::default()).map_err(|error| {
            DictationError::new(
                "model-invalid",
                format!("whisper.cpp refused the voice-activity model: {error}"),
            )
        })?;
    Ok((context, vad))
}

/// Loads the voice-activity gate, which is the only on-device model a phone
/// carries. The recogniser weights are desktop-only; see `verify_model`.
#[cfg(target_os = "android")]
fn load_vad(vad_model: &PathBuf) -> DictationResult<WhisperVadContext> {
    let vad_path = vad_model.to_string_lossy().to_string();
    WhisperVadContext::new(&vad_path, WhisperVadContextParams::default()).map_err(|error| {
        DictationError::new(
            "model-invalid",
            format!("whisper.cpp refused the voice-activity model: {error}"),
        )
    })
}

/// Runs one streaming session to completion. Returns the final transcript, or
/// the failure the control should explain.
fn run_stream(
    app: AppHandle,
    weights: PathBuf,
    vad_model: PathBuf,
    signal_rx: mpsc::Receiver<CaptureSignal>,
    ready_tx: mpsc::Sender<DictationResult<()>>,
) -> DictationResult<String> {
    // The model is loaded once per session: reloading it per window would cost
    // more than the decode it feeds.
    let (context, mut vad) = load_session(&weights, &vad_model)?;
    let mut state = context
        .create_state()
        .map_err(|error| DictationError::new("decode-failed", format!("{error}")))?;

    let mut capture = match open_capture() {
        Ok(capture) => capture,
        Err(error) => {
            let _ = ready_tx.send(Err(error.clone()));
            return Err(error);
        }
    };
    let _ = ready_tx.send(Ok(()));
    stream_loop(
        &app,
        &mut state,
        &mut vad,
        &mut capture,
        &signal_rx,
    )
}

/// The session proper: VAD-gated windows, the LocalAgreement commit policy, and
/// the final tail decode.
///
/// It takes its audio through [`AudioSource`] so the interruptible path can hand
/// over a microphone that is already open and already had the reply cancelled out
/// of it. The words heard before the barge-in are the first samples the loop
/// reads, not a special case.
fn stream_loop(
    app: &AppHandle,
    state: &mut WhisperState,
    vad: &mut WhisperVadContext,
    source: &mut dyn AudioSource,
    signal_rx: &mpsc::Receiver<CaptureSignal>,
) -> DictationResult<String> {
    let _ = app.emit(STREAM_EVENT, stream_event("listening", &[], &[]));

    let min_decode = (TARGET_RATE as f32 * 0.6) as usize;
    let window_limit = (TARGET_RATE as f32 * STREAM_WINDOW_SECONDS) as usize;
    let mut window = StreamWindow::new();
    let mut last_emitted = String::new();
    let mut cancelled = false;
    // Only the audio that arrived since the last tick is copied and resampled:
    // the 16 kHz stream is the same one the whole-buffer path produces.
    let mut resampler = IncrementalResampler::new(source.rate());
    // A decode that fails mid-session must not leave the composer looking like
    // it is still listening. The microphone closes, the session announces that
    // it is over, and the stop that follows returns this error.
    let mut failure: Option<DictationError> = None;
    // When the newest audio stopped containing speech. A session ends by itself
    // once this has been set long enough, so a hands-free turn needs no press to
    // finish. It starts at the tick that first finds the 300 ms tail silent.
    let mut silence_start: Option<Instant> = None;
    let mut heard_speech = false;
    let mut ended_quietly = false;
    let mut level = LevelMeter::new();
    // The decoder keeps its 700 ms cadence while the loop wakes every
    // [`LEVEL_TICK`] for the level. Model work is gated by this clock, so
    // sixty wakes a second cost one RMS each and not sixty VAD runs.
    let mut next_analysis = Instant::now() + STREAM_TICK;

    'session: loop {
        let tail = match level.wake(
            signal_rx.recv_timeout(LEVEL_TICK),
            &mut *source,
            &mut |value| {
                let _ = app.emit(LEVEL_EVENT, LevelEvent { level: value });
            },
        ) {
            Wake::Ended {
                cancelled: ended_cancelled,
            } => {
                cancelled = ended_cancelled;
                break;
            }
            Wake::Audio { tail, .. } => tail,
        };
        resampler.push(&tail);
        if Instant::now() < next_analysis {
            continue;
        }
        'analysis: {
            let samples = resampler.samples();
            let speaking = vad_speech(vad, samples);
            if speaking {
                heard_speech = true;
            }
            // The tail, not the look-back: speech that ended can still sit inside
            // the 1.2 s window the decoder uses, so the end-of-turn question is
            // asked of the newest 300 ms only. Asking it of the look-back would
            // make every turn wait a second for the decoder's own gate to agree.
            let recent_speech = if heard_speech {
                vad_speech_span(vad, samples, ENDPOINT_VAD_SECONDS)
            } else {
                speaking
            };
            if recent_speech {
                silence_start = None;
            } else if heard_speech {
                let start = *silence_start.get_or_insert_with(Instant::now);
                // A session that heard speech but settled no word still ends here,
                // with nothing to send; otherwise it would sit listening for ever.
                if should_end_turn(heard_speech, recent_speech, start.elapsed()) {
                    ended_quietly = true;
                    break 'session;
                }
            } else {
                // Nothing heard yet: a quiet room before the first word is not a
                // finished sentence.
                silence_start = None;
            }
            if samples.len().saturating_sub(window.start) < min_decode {
                break 'analysis;
            }
            if !speaking {
                break 'analysis;
            }

            let end = samples.len();
            let start = window.start.max(end.saturating_sub(window_limit));
            let hypothesis = match decode_window(state, &samples[start..end], DecodeRequest::FULL) {
                Ok(hypothesis) => hypothesis,
                Err(error) => {
                    failure = Some(error);
                    break 'session;
                }
            };
            if hypothesis.is_empty() {
                break 'analysis;
            }
            let event = commit_hypothesis(&mut window, start, hypothesis);
            // A tick where neither the settled nor the tentative text moved is not
            // news to the composer.
            let key = format!("{}\u{0}{}", event.committed, event.tentative);
            if key != last_emitted {
                last_emitted = key;
                let _ = app.emit(STREAM_EVENT, event);
            }
        }
        // The clock starts when the work ends, so a decode that overran its tick
        // does not make the next analysis run back to back with it.
        next_analysis = Instant::now() + STREAM_TICK;
    }

    // The ticker closed on the wake that ended the session, before any tail
    // decode: a stop or a cancel is never followed by one more level for a
    // microphone that is closing. Nothing reads the meter after this point.

    if cancelled {
        return Ok(String::new());
    }

    if let Some(error) = failure {
        // Closing the microphone is the privacy-relevant part: nothing is
        // captured after a decode fails. The event tells the client the session
        // is over, and the stop that follows reports why.
        source.close();
        let _ = app.emit(STREAM_EVENT, stream_event("final", &window.committed, &[]));
        return match signal_rx.recv() {
            // `ReplyEnded` is sent before the session starts, so it cannot be
            // waiting here; treating it as a stop keeps the wait finite.
            Ok(CaptureSignal::Stop) | Ok(CaptureSignal::ReplyEnded) => Err(error),
            // A cancel that beat the stop keeps nothing, including the error.
            Ok(CaptureSignal::Cancel) | Err(_) => Ok(String::new()),
        };
    }

    let _ = app.emit(
        STREAM_EVENT,
        stream_event("transcribing", &window.committed, &window.previous),
    );

    resampler.push(&source.tail());
    let samples = resampler.finish();
    let seconds = samples.len() as f32 / TARGET_RATE as f32;

    if seconds < MIN_SECONDS {
        return Err(DictationError::code_only("too-short"));
    }
    if peak(&samples) < SILENCE_PEAK {
        if microphone_denied() {
            return Err(DictationError::code_only("permission-denied"));
        }
        return Err(DictationError::code_only("no-speech"));
    }

    let end = samples.len();
    let start = window.start.max(end.saturating_sub(window_limit));
    let mut words = window.committed.clone();
    if end.saturating_sub(start) >= min_decode {
        let tail = decode_window(state, &samples[start..end], DecodeRequest::FULL)?;
        let tail: Vec<String> = tail.into_iter().map(|word| word.text).collect();
        words = merge_final_tail(&window.committed, tail);
    }

    // A turn that ended because the room went quiet and heard no word is not an
    // error to report: the client has to receive a final transcript or it waits
    // for one that never comes. Nothing is sent for an empty one.
    if words.is_empty() && ended_quietly {
        let _ = app.emit(STREAM_EVENT, stream_event("final", &[], &[]));
        return Ok(String::new());
    }

    // The cap ends the recording, not the words: what was heard up to the cap is
    // kept, the same way the one-shot path keeps it.
    if words.is_empty() {
        return Err(DictationError::code_only("no-speech"));
    }

    let _ = app.emit(STREAM_EVENT, stream_event("final", &words, &[]));
    Ok(words.join(" "))
}

fn spawn_stream(
    app: AppHandle,
    weights: PathBuf,
    vad_model: PathBuf,
) -> DictationResult<StreamSession> {
    let (ready_tx, ready_rx) = mpsc::channel::<DictationResult<()>>();
    let (signal_tx, signal_rx) = mpsc::channel::<CaptureSignal>();

    let handle = thread::Builder::new()
        .name("cottage-dictation-stream".into())
        .spawn(move || run_stream(app, weights, vad_model, signal_rx, ready_tx))
        .map_err(|error| DictationError::new("decode-failed", format!("{error}")))?;

    // The first press can block on the system permission prompt; the model load
    // takes a moment too. Both happen before the session is published, so a
    // failure is reported by the start call rather than by a later stop.
    match ready_rx.recv_timeout(Duration::from_secs(20)) {
        Ok(Ok(())) => Ok(StreamSession {
            signal: signal_tx,
            handle,
        }),
        Ok(Err(error)) => {
            let _ = handle.join();
            Err(error)
        }
        Err(_) => {
            let _ = signal_tx.send(CaptureSignal::Cancel);
            Err(DictationError::new(
                "permission-denied",
                "microphone access was not granted",
            ))
        }
    }
}

/// Starts the decoder's next turn. The capture is deliberately not part of this:
/// a live session ends a turn, never the microphone.
fn begin_next_turn(window: &mut StreamWindow) {
    *window = StreamWindow::new();
}

/// The channel and payload a desktop live call uses for one failed turn. A
/// decode failure is not a lost capture: the mode reports the turn's reason and
/// stays in listening on the capture it holds.
#[cfg(any(desktop, target_os = "android"))]
fn live_turn_failure(error: &DictationError) -> (&'static str, LiveErrorEvent) {
    (TURN_ERROR_EVENT, LiveErrorEvent { code: error.code })
}

/// Runs the mode-level session: one capture, many turns.
///
/// The loop differs from [`stream_loop`] in only one promise: an endpoint emits
/// the turn's `final` and resets the decoder, then the same microphone keeps
/// listening. A reply switches the loop to gating the room for a talk-over
/// against the reply's render reference; the words that interrupt are kept as
/// the beginning of the next turn.
#[cfg(any(desktop, target_os = "android"))]
fn live_loop(
    app: &AppHandle,
    speech: &SpeechState,
    state: &mut WhisperState,
    vad: &mut WhisperVadContext,
    source: &mut LiveCapture,
    render: Arc<SampleTap>,
    clock: Arc<PlaybackClock>,
    signal_rx: &mpsc::Receiver<LiveSignal>,
    barged: &Arc<AtomicU64>,
    level: &Arc<CaptureLevel>,
    level_enabled: &Arc<AtomicBool>,
) -> DictationResult<()> {
    let min_decode = (TARGET_RATE as f32 * 0.6) as usize;
    let window_limit = (TARGET_RATE as f32 * STREAM_WINDOW_SECONDS) as usize;
    let mut window = StreamWindow::new();
    let mut last_emitted = String::new();
    let mut resampler = IncrementalResampler::new(source.rate());
    let mut heard_speech = false;
    let mut silence_start: Option<Instant> = None;
    let mut next_analysis = Instant::now() + STREAM_TICK;
    let mut replying = false;
    let mut paused = false;
    let mut hold = GateHold::new();

    let _ = app.emit(STREAM_EVENT, stream_event("listening", &[], &[]));
    level_enabled.store(true, Ordering::Release);

    loop {
        // A reply is gated on the short tick, because the interruption has to
        // land inside a sentence; listening wakes on the level's cadence to
        // drain the capture tap. The level itself is published by its own
        // ticker, so a decode on this thread never stops the wave.
        let wait = if replying { GATE_TICK } else { LEVEL_TICK };
        let signal = match signal_rx.recv_timeout(wait) {
            Ok(signal) => Some(signal),
            Err(RecvTimeoutError::Timeout) => None,
            Err(RecvTimeoutError::Disconnected) => Some(LiveSignal::Cancel),
        };

        match signal {
            Some(LiveSignal::Stop) | Some(LiveSignal::Cancel) => {
                level_enabled.store(false, Ordering::Release);
                source.close();
                return Ok(());
            }
            Some(LiveSignal::Mute) => {
                if !paused {
                    paused = true;
                    level_enabled.store(false, Ordering::Release);
                    source.close();
                }
                continue;
            }
            Some(LiveSignal::Unmute) => {
                if paused {
                    match open_interruptible_capture(Arc::clone(&render), Arc::clone(level)) {
                        Ok(next) => {
                            *source = next;
                            paused = false;
                            level_enabled.store(!replying, Ordering::Release);
                            resampler = IncrementalResampler::new(source.rate());
                            begin_next_turn(&mut window);
                            heard_speech = false;
                            silence_start = None;
                            last_emitted.clear();
                            hold = GateHold::new();
                        }
                        Err(error) => {
                            source.close();
                            let _ = app.emit(LIVE_ERROR_EVENT, LiveErrorEvent { code: error.code });
                            return Err(error);
                        }
                    }
                }
                continue;
            }
            Some(LiveSignal::ReplyStarted) => {
                // Nothing the speaker is about to say belongs to a turn of the
                // reader's, so the decoder starts clean and waits.
                replying = true;
                level_enabled.store(false, Ordering::Release);
                hold = GateHold::new();
                resampler = IncrementalResampler::new(source.rate());
                begin_next_turn(&mut window);
                heard_speech = false;
                silence_start = None;
                last_emitted.clear();
                continue;
            }
            Some(LiveSignal::ReplyEnded) => {
                if replying {
                    replying = false;
                    level_enabled.store(!paused, Ordering::Release);
                    hold = GateHold::new();
                    // The reply played out: its echo is not the reader's turn,
                    // and the capture is the same one it was before.
                    resampler = IncrementalResampler::new(source.rate());
                    begin_next_turn(&mut window);
                    heard_speech = false;
                    silence_start = None;
                    last_emitted.clear();
                }
                continue;
            }
            None => {}
        }

        if paused {
            continue;
        }

        let tail = source.tail();
        if source.capped() {
            // A device that stopped delivering frames cannot be listened on any
            // more. The mode is told, so it stops claiming a microphone instead
            // of opening a new one for every turn.
            level_enabled.store(false, Ordering::Release);
            source.close();
            let error = DictationError::new("no-input-device", "the live capture ended");
            let _ = app.emit(LIVE_ERROR_EVENT, LiveErrorEvent { code: error.code });
            return Err(error);
        }
        // Keep only what a barge-in may still need as the start of a turn.
        source.discard_older_than(BARGE_IN_KEEP_SECONDS + 0.5);

        if replying {
            let active = clock.is_active();
            let energy = frame_rms(source.newest(GATE_TICK_MS));
            let speaking = vad_speech(vad, &source.clean);
            if hold.next(energy, active, speaking, GATE_TICK_MS) != CaptureAction::BargeIn {
                continue;
            }
            let Some(at_ms) = clock.since_start_ms() else {
                // Nothing has reached the device, so there is no reply behind
                // this sentence yet.
                hold = GateHold::new();
                continue;
            };
            if speech.interrupt(app).is_none() {
                hold = GateHold::new();
                continue;
            }
            barged.store(at_ms + 1, Ordering::SeqCst);
            source.let_reply_end();
            level_enabled.store(!paused, Ordering::Release);
            let _ = app.emit(BARGE_IN_EVENT, BargeInEvent { at_ms });
            // The words that started the interruption are already behind the
            // newest sample the gate looked at. They are the beginning of the
            // next turn, so they are decoded rather than dropped.
            let heard = source.recent(BARGE_IN_KEEP_SECONDS).to_vec();
            let rate = source.rate();
            resampler = IncrementalResampler::new(rate);
            resampler.push(&heard);
            begin_next_turn(&mut window);
            heard_speech = true;
            silence_start = None;
            last_emitted.clear();
            next_analysis = Instant::now();
            replying = false;
            continue;
        }

        resampler.push(&tail);

        if Instant::now() < next_analysis {
            continue;
        }
        let mut decode_failed = false;
        let mut cap_silence = false;
        let ended = 'analysis: {
            let samples = resampler.samples();
            let speaking = vad_speech(vad, samples);
            if speaking {
                heard_speech = true;
            }
            // The tail, not the look-back: the same end-of-turn rule every
            // streaming session uses. A live session applies it per turn and
            // keeps the capture afterwards.
            let recent_speech = if heard_speech {
                vad_speech_span(vad, samples, ENDPOINT_VAD_SECONDS)
            } else {
                speaking
            };
            if recent_speech {
                silence_start = None;
            } else if heard_speech {
                let start = *silence_start.get_or_insert_with(Instant::now);
                if should_end_turn(heard_speech, recent_speech, start.elapsed()) {
                    break 'analysis true;
                }
            } else {
                silence_start = None;
            }
            // A continuous turn stops at the same 60 s cap as one dictation:
            // the bounded slice is the whole turn both engines receive. A quiet
            // stretch that never heard speech resets instead of pinning the cap.
            if resampler.is_full() {
                if heard_speech {
                    break 'analysis true;
                }
                cap_silence = true;
                break 'analysis false;
            }
            if samples.len().saturating_sub(window.start) < min_decode {
                break 'analysis false;
            }
            if !speaking {
                break 'analysis false;
            }

            let end = samples.len();
            let start = window.start.max(end.saturating_sub(window_limit));
            let hypothesis = match decode_window(state, &samples[start..end], DecodeRequest::FULL) {
                Ok(hypothesis) => hypothesis,
                Err(error) => {
                    // One turn failed to decode. The capture is still open: the
                    // mode reports this turn's reason and keeps listening.
                    let (event, payload) = live_turn_failure(&error);
                    let _ = app.emit(event, payload);
                    decode_failed = true;
                    break 'analysis false;
                }
            };
            if hypothesis.is_empty() {
                break 'analysis false;
            }
            let event = commit_hypothesis(&mut window, start, hypothesis);
            let key = format!("{}\u{0}{}", event.committed, event.tentative);
            if key != last_emitted {
                last_emitted = key;
                let _ = app.emit(STREAM_EVENT, event);
            }
            false
        };

        if decode_failed || cap_silence {
            resampler = IncrementalResampler::new(source.rate());
            begin_next_turn(&mut window);
            heard_speech = false;
            silence_start = None;
            last_emitted.clear();
            next_analysis = Instant::now() + STREAM_TICK;
            continue;
        }

        if ended {
            // The turn is over. Sending it is the client's job; the capture is
            // not closed for it, so the next sentence is heard on the same
            // session with the same emitter.
            let _ = app.emit(
                STREAM_EVENT,
                stream_event("transcribing", &window.committed, &window.previous),
            );
            // The turn is copied out bounded by the resampler's 60 s cap, so
            // both the upload and the local fallback see the same slice.
            let samples: Vec<f32> = resampler.samples().to_vec();
                let end = samples.len();
                let start = window.start.max(end.saturating_sub(window_limit));
                let mut words = window.committed.clone();
                let mut endpoint_failed = false;
                if end.saturating_sub(start) >= min_decode {
                    match decode_window(state, &samples[start..end], DecodeRequest::FULL) {
                        Ok(tail) => {
                            let tail: Vec<String> =
                                tail.into_iter().map(|word| word.text).collect();
                            words = merge_final_tail(&window.committed, tail);
                        }
                        Err(error) => {
                            // The tail failed to decode. The turn reports its
                            // reason; the capture stays open for the next turn.
                            let (event, payload) = live_turn_failure(&error);
                            let _ = app.emit(event, payload);
                            endpoint_failed = true;
                        }
                    }
                }
                if !endpoint_failed {
                    let _ = app.emit(STREAM_EVENT, stream_event("final", &words, &[]));
                }
            resampler = IncrementalResampler::new(source.rate());
            begin_next_turn(&mut window);
            heard_speech = false;
            silence_start = None;
            last_emitted.clear();
        }
        // The clock starts when the work ends, so a decode that overran its
        // tick does not make the next analysis run back to back with it.
        next_analysis = Instant::now() + STREAM_TICK;
    }
}

/// Opens the mode-level session: the model is loaded once, the microphone opens
/// once, and the worker keeps both until the mode ends.
#[cfg(any(desktop, target_os = "android"))]
fn run_live(
    app: AppHandle,
    speech: SpeechState,
    weights: PathBuf,
    vad_model: PathBuf,
    reference: RenderReference,
    barged: Arc<AtomicU64>,
    level_enabled: Arc<AtomicBool>,
    signal_rx: mpsc::Receiver<LiveSignal>,
    ready_tx: mpsc::Sender<DictationResult<()>>,
) -> DictationResult<()> {
    let (context, mut vad) = match load_session(&weights, &vad_model) {
        Ok(loaded) => loaded,
        Err(error) => {
            let _ = ready_tx.send(Err(error.clone()));
            return Err(error);
        }
    };
    let mut state = match context.create_state() {
        Ok(state) => state,
        Err(error) => {
            let error = DictationError::new("decode-failed", format!("{error}"));
            let _ = ready_tx.send(Err(error.clone()));
            return Err(error);
        }
    };
    let render = Arc::clone(&reference.tap);
    let clock = Arc::clone(&reference.clock);
    let level = Arc::new(CaptureLevel::new());
    let mut capture = match open_interruptible_capture(Arc::clone(&render), Arc::clone(&level)) {
        Ok(capture) => capture,
        Err(error) => {
            let _ = ready_tx.send(Err(error.clone()));
            return Err(error);
        }
    };
    let level_emit = {
        let app = app.clone();
        move |value| {
            let _ = app.emit(LEVEL_EVENT, LevelEvent { level: value });
        }
    };
    let level_ticker =
        match LevelPublisher::spawn(Arc::clone(&level), Arc::clone(&level_enabled), level_emit) {
            Ok(ticker) => ticker,
            Err(error) => {
                let _ = ready_tx.send(Err(error.clone()));
                return Err(error);
            }
        };
    let _ = ready_tx.send(Ok(()));
    let result = live_loop(
        &app,
        &speech,
        &mut state,
        &mut vad,
        &mut capture,
        render,
        clock,
        &signal_rx,
        &barged,
        &level,
        &level_enabled,
    );
    level_enabled.store(false, Ordering::Release);
    drop(level_ticker);
    result
}

#[cfg(any(desktop, target_os = "android"))]
fn spawn_live(
    app: AppHandle,
    speech: SpeechState,
    weights: PathBuf,
    vad_model: PathBuf,
    reference: RenderReference,
    barged: Arc<AtomicU64>,
) -> DictationResult<LiveSession> {
    let (ready_tx, ready_rx) = mpsc::channel::<DictationResult<()>>();
    let (signal_tx, signal_rx) = mpsc::channel::<LiveSignal>();

    let worker_barged = Arc::clone(&barged);
    let level_enabled = Arc::new(AtomicBool::new(false));
    let worker_level_enabled = Arc::clone(&level_enabled);
    let handle = thread::Builder::new()
        .name("cottage-dictation-live".into())
        .spawn(move || {
            run_live(
                app,
                speech,
                weights,
                vad_model,
                reference,
                worker_barged,
                worker_level_enabled,
                signal_rx,
                ready_tx,
            )
        })
        .map_err(|error| DictationError::new("decode-failed", format!("{error}")))?;

    // The model is loaded and the microphone is open before this returns, so a
    // refusal is the start call's answer rather than a `Listening` with nothing
    // behind it.
    match ready_rx.recv_timeout(Duration::from_secs(20)) {
        Ok(Ok(())) => Ok(LiveSession {
            signal: signal_tx,
            barged,
            aec_ready: Arc::new(AtomicBool::new(true)),
            level_enabled,
            handle,
        }),
        Ok(Err(error)) => {
            let _ = handle.join();
            Err(error)
        }
        Err(_) => {
            level_enabled.store(false, Ordering::Release);
            let _ = signal_tx.send(LiveSignal::Cancel);
            Err(DictationError::new(
                "permission-denied",
                "microphone access was not granted",
            ))
        }
    }
}

fn spawn_capture() -> DictationResult<Recorder> {
    let (ready_tx, ready_rx) = mpsc::channel::<DictationResult<u32>>();
    let (signal_tx, signal_rx) = mpsc::channel::<CaptureSignal>();

    let handle = thread::Builder::new()
        .name("cottage-dictation".into())
        .spawn(move || -> DictationResult<CaptureOutput> {
            let capture = match open_capture() {
                Ok(capture) => capture,
                Err(error) => {
                    let _ = ready_tx.send(Err(error.clone()));
                    return Err(error);
                }
            };

            let _ = ready_tx.send(Ok(capture.rate));

            let mut cancelled = false;
            loop {
                match signal_rx.recv_timeout(Duration::from_millis(50)) {
                    Ok(CaptureSignal::Stop) => break,
                    Ok(CaptureSignal::Cancel) => {
                        cancelled = true;
                        break;
                    }
                    // Only the interruptible path sends this and it never runs
                    // through here.
                    Ok(CaptureSignal::ReplyEnded) => {}
                    Err(RecvTimeoutError::Timeout) => {
                        if capture.capped.load(Ordering::Relaxed) {
                            break;
                        }
                    }
                    // The command side went away. Treat it as a cancel: an
                    // unreferenced microphone must not keep running.
                    Err(RecvTimeoutError::Disconnected) => {
                        cancelled = true;
                        break;
                    }
                }
            }

            drop(capture.stream);

            if cancelled {
                return Ok(CaptureOutput {
                    samples: Vec::new(),
                    capped: false,
                    cancelled: true,
                });
            }

            let captured = capture
                .sink
                .lock()
                .unwrap_or_else(|error| error.into_inner());
            Ok(CaptureOutput {
                samples: resample(&captured, capture.rate),
                capped: capture.capped.load(Ordering::Relaxed),
                cancelled: false,
            })
        })
        .map_err(|error| DictationError::new("decode-failed", format!("{error}")))?;

    // The first press can block on the system permission prompt, which a human
    // answers in their own time. Give it long enough to be answered, then treat
    // an unanswered prompt as a refusal rather than a decode failure. The thread
    // is not joined on that path: if the driver never returns, waiting for it
    // would hang the command, and the cancel signal ends it as soon as the
    // driver lets go.
    match ready_rx.recv_timeout(Duration::from_secs(20)) {
        Ok(Ok(_rate)) => Ok(Recorder {
            signal: signal_tx,
            handle,
        }),
        Ok(Err(error)) => {
            let _ = handle.join();
            Err(error)
        }
        Err(_) => {
            let _ = signal_tx.send(CaptureSignal::Cancel);
            Err(DictationError::new(
                "permission-denied",
                "microphone access was not granted",
            ))
        }
    }
}

/// Reads one local turn with the bundled Whisper model, normalised to words.
fn local_turn_words(
    local: &mut dyn FnMut(&[f32]) -> DictationResult<String>,
    samples: &[f32],
) -> DictationResult<Vec<String>> {
    let text = local(samples)?;
    let words: Vec<String> = text.split_whitespace().map(str::to_string).collect();
    if words.is_empty() {
        return Err(DictationError::code_only("no-speech"));
    }
    Ok(words)
}

fn transcribe(path: &PathBuf, samples: &[f32]) -> DictationResult<String> {
    // Loaded for this decode only. The context owns hundreds of megabytes of
    // weights and scratch space, so it is dropped when the sentence is done
    // rather than held for the life of the window.
    let context = WhisperContext::new_with_params(path, WhisperContextParameters::default())
        .map_err(|error| {
            DictationError::new(
                "model-invalid",
                format!("whisper.cpp refused the model: {error}"),
            )
        })?;
    let mut state = context
        .create_state()
        .map_err(|error| DictationError::new("decode-failed", format!("{error}")))?;

    let mut params = FullParams::new(SamplingStrategy::Greedy { best_of: 5 });
    let threads = std::thread::available_parallelism()
        .map(|count| count.get().min(4))
        .unwrap_or(2);
    params.set_n_threads(threads as i32);
    // `None` lets the model detect the language: a prompt is the user's own
    // words, not the interface's language.
    params.set_language(None);
    params.set_translate(false);
    params.set_no_timestamps(true);
    params.set_suppress_blank(true);
    params.set_print_special(false);
    params.set_print_progress(false);
    params.set_print_realtime(false);
    params.set_print_timestamps(false);

    state
        .full(params, samples)
        .map_err(|error| DictationError::new("decode-failed", format!("{error}")))?;

    let mut text = String::new();
    for segment in state.as_iter() {
        if let Ok(piece) = segment.to_str() {
            text.push_str(piece);
        }
    }
    Ok(text.trim().to_string())
}

/// Whether this build can dictate, and why not when it cannot. Resolves and
/// caches the model, so the first call is the expensive one and every later
/// one is free.
#[tauri::command]
pub async fn dictation_status(
    app: AppHandle,
    state: State<'_, DictationState>,
) -> Result<DictationStatus, DictationError> {
    // The APK carries no speech model resources and phones use the OS
    // on-device recogniser through the dictation plugin. This command is
    // desktop-only and not registered on Android; keep the branch compiling for
    // shared helpers.
    #[cfg(target_os = "android")]
    {
        let _ = (&state, &app);
        let available = tauri::async_runtime::spawn_blocking(move || {
            model_shipped(VAD_MODEL_RELATIVE)
        })
        .await
        .unwrap_or(false);
        return Ok(DictationStatus {
            available,
            code: (!available).then_some("unsupported"),
        });
    }

    #[cfg(not(target_os = "android"))]
    {
        let state = state.inner().clone();
        let verified =
            tauri::async_runtime::spawn_blocking(move || verify_model(&app, &state).map(|_| ()))
                .await
                .map_err(|error| DictationError::new("decode-failed", format!("{error}")))?;

        Ok(match verified {
            Ok(()) => DictationStatus {
                available: true,
                code: None,
            },
            Err(error) => DictationStatus {
                available: false,
                code: Some(error.code),
            },
        })
    }
}

#[tauri::command]
pub async fn dictation_start(
    app: AppHandle,
    state: State<'_, DictationState>,
) -> Result<(), DictationError> {
    if microphone_denied() {
        return Err(DictationError::new(
            "permission-denied",
            "microphone access is not allowed for Cottage",
        ));
    }

    {
        let state_for_model = state.inner().clone();
        let app_for_model = app.clone();
        tauri::async_runtime::spawn_blocking(move || {
            verify_model(&app_for_model, &state_for_model).map(|_| ())
        })
        .await
        .map_err(|error| DictationError::new("decode-failed", format!("{error}")))??;
    }

    state.cancelled.store(false, Ordering::SeqCst);
    if dictation_busy(&state) {
        return Err(DictationError::new(
            "decode-failed",
            "a dictation is already running",
        ));
    }

    let recorder = tauri::async_runtime::spawn_blocking(spawn_capture)
        .await
        .map_err(|error| DictationError::new("decode-failed", format!("{error}")))??;

    // A second start that raced this one got here first. Dropping the recorder
    // closes its command channel, which the capture thread treats as a cancel,
    // so the losing stream closes rather than staying live and unreferenced.
    // The claim is one lock, so a streaming start racing this one is refused
    // here and this one is refused by its claim.
    if let Err(error) = claim_microphone(&state, MicOwner::OneShot) {
        drop(recorder);
        return Err(error);
    }
    // A cancel that arrived while the stream was opening found no recorder to
    // stop, so it left a flag instead. Honour it here rather than publishing a
    // microphone the front end has already stopped listening for. The flag can
    // also land after this read and before the publish below: that cancel found
    // no handle and returned `Ok`, so the client cancels again on that answer.
    if state.cancelled.swap(false, Ordering::SeqCst) {
        release_claim(&state);
        let _ = recorder.signal.send(CaptureSignal::Cancel);
        let _ = recorder.handle.join();
        return Ok(());
    }

    publish_recorder(&state, recorder);
    Ok(())
}

#[tauri::command]
pub async fn dictation_cancel(state: State<'_, DictationState>) -> Result<(), DictationError> {
    // A start may still be inside the permission prompt; the flag is what makes
    // that press close its stream instead of publishing it.
    state.cancelled.store(true, Ordering::SeqCst);
    let recorder = take_recorder(&state);
    let Some(recorder) = recorder else {
        return Ok(());
    };

    tauri::async_runtime::spawn_blocking(move || {
        let _ = recorder.signal.send(CaptureSignal::Cancel);
        let _ = recorder.handle.join();
    })
    .await
    .map_err(|error| DictationError::new("decode-failed", format!("{error}")))?;
    Ok(())
}

#[tauri::command]
pub async fn dictation_stop(
    app: AppHandle,
    state: State<'_, DictationState>,
) -> Result<DictationTranscript, DictationError> {
    let recorder = take_recorder(&state);
    let Some(recorder) = recorder else {
        return Err(DictationError::new(
            "decode-failed",
            "no dictation is running",
        ));
    };

    let state = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || -> DictationResult<DictationTranscript> {
        // One decode at a time. The flag is a refusal rather than a queue: a
        // second stop means the front end lost track of the first.
        if state.decoding.swap(true, Ordering::SeqCst) {
            let _ = recorder.signal.send(CaptureSignal::Cancel);
            let _ = recorder.handle.join();
            return Err(DictationError::new(
                "decode-failed",
                "a transcription is already running",
            ));
        }
        let guard = DecodeGuard(Arc::clone(&state.decoding));

        let _ = recorder.signal.send(CaptureSignal::Stop);
        let output = recorder
            .handle
            .join()
            .map_err(|_| DictationError::new("decode-failed", "the capture thread panicked"))??;

        if output.cancelled {
            return Ok(DictationTranscript {
                text: String::new(),
                capped: false,
            });
        }

        let seconds = output.samples.len() as f32 / TARGET_RATE as f32;
        if seconds < MIN_SECONDS {
            return Err(DictationError::code_only("too-short"));
        }
        if peak(&output.samples) < SILENCE_PEAK {
            // TCC denial is silent on macOS: the stream opens and delivers
            // zeros. Name the refusal instead of blaming the speaker.
            if microphone_denied() {
                return Err(DictationError::code_only("permission-denied"));
            }
            return Err(DictationError::code_only("no-speech"));
        }

        let path = verify_model(&app, &state)?;
        let text = transcribe(&path, &output.samples)?;
        if text.split_whitespace().next().is_none() {
            return Err(DictationError::code_only("no-speech"));
        }

        drop(guard);
        Ok(DictationTranscript {
            text,
            capped: output.capped,
        })
    })
    .await
    .map_err(|error| DictationError::new("decode-failed", format!("{error}")))?
}

/// Clears the decode flag even if a decode panics or returns early.
struct DecodeGuard(Arc<AtomicBool>);

impl Drop for DecodeGuard {
    fn drop(&mut self) {
        self.0.store(false, Ordering::SeqCst);
    }
}

/// The one way a command reads or changes what owns the microphone. Nothing
/// takes a second lock while holding this one: the slots are the only shared
/// state the commands contend for.
fn slots(state: &DictationState) -> std::sync::MutexGuard<'_, Slots> {
    state
        .slots
        .lock()
        .unwrap_or_else(|error| error.into_inner())
}

/// Whether some path already holds, or is opening, the microphone. One document
/// has one audio conversation, so a one-shot recording and a streaming session
/// cannot run together.
fn dictation_busy(state: &DictationState) -> bool {
    let slots = slots(state);
    slots.recorder.is_some()
        || slots.stream.is_some()
        || slots.live.is_some()
        || slots.starting.is_some()
}

/// Claims the microphone for one path, or refuses because another owns it.
///
/// The check and the claim happen under the one slots lock, so two starts that
/// raced past their spawns cannot both pass: the winner learns it owns the
/// microphone and the loser closes what it opened. `starting` covers the window
/// between this claim and the handle being published.
fn claim_microphone(state: &DictationState, owner: MicOwner) -> DictationResult<()> {
    let mut slots = slots(state);
    if slots.recorder.is_some()
        || slots.stream.is_some()
        || slots.live.is_some()
        || slots.starting.is_some()
    {
        return Err(DictationError::new(
            "decode-failed",
            "a dictation is already running",
        ));
    }
    slots.starting = Some(owner);
    Ok(())
}

/// Drops a claim and opens nothing: the start that made it has closed what it
/// opened and will not publish.
fn release_claim(state: &DictationState) {
    slots(state).starting = None;
}

fn publish_recorder(state: &DictationState, recorder: Recorder) {
    let mut slots = slots(state);
    slots.recorder = Some(recorder);
    slots.starting = None;
}

fn publish_stream(state: &DictationState, session: StreamSession) {
    let mut slots = slots(state);
    slots.stream = Some(session);
    slots.starting = None;
}

/// Publishes the mode-level session, which holds the microphone until the mode
/// ends rather than until one turn does.
fn publish_live(state: &DictationState, session: LiveSession) {
    let mut slots = slots(state);
    slots.live = Some(session);
    slots.starting = None;
}

/// Takes the one-shot recorder, if there is one. A stop or cancel with nothing
/// to take is a no-op.
fn take_recorder(state: &DictationState) -> Option<Recorder> {
    slots(state).recorder.take()
}

/// Takes the running streaming session, if there is one. The single owner of
/// that slot take, so stop and cancel agree that a second call is a no-op.
fn take_stream(state: &DictationState) -> Option<StreamSession> {
    slots(state).stream.take()
}

/// Takes the mode-level session. One exit closes it, and a second exit has
/// nothing left to close.
fn take_live(state: &DictationState) -> Option<LiveSession> {
    slots(state).live.take()
}

/// The live session's handles without taking it: the reply commands push their
/// state into the session that already holds the microphone instead of opening
/// a second capture.
struct LiveTarget {
    signal: mpsc::Sender<LiveSignal>,
    barged: Arc<AtomicU64>,
    /// Closed before a pause, reply, stop or cancel reaches the worker, so the
    /// level ticker stops even while a decode still holds the worker.
    level_enabled: Arc<AtomicBool>,
}

fn live_target(state: &DictationState) -> Option<LiveTarget> {
    let slots = slots(state);
    slots.live.as_ref().map(|session| LiveTarget {
        signal: session.signal.clone(),
        barged: Arc::clone(&session.barged),
        level_enabled: Arc::clone(&session.level_enabled),
    })
}

/// Whether the live session can cancel its own playback out of its capture.
/// A session that cannot refuses the interruptible commands with
/// `aec-init-failed` rather than claiming a talk-over it cannot hear.
fn live_aec_ready(state: &DictationState) -> bool {
    slots(state)
        .live
        .as_ref()
        .is_some_and(|session| session.aec_ready.load(Ordering::SeqCst))
}

/// Opens a streaming dictation session.
///
/// The weights and the VAD model are verified before the microphone opens, so a
/// build without them refuses here with `model-invalid` instead of starting a
/// session that could only fail later.
#[tauri::command]
pub async fn dictation_stream_start(
    app: AppHandle,
    state: State<'_, DictationState>,
) -> Result<(), DictationError> {
    if microphone_denied() {
        return Err(DictationError::new(
            "permission-denied",
            "microphone access is not allowed for Cottage",
        ));
    }
    if dictation_busy(&state) {
        return Err(DictationError::new(
            "decode-failed",
            "a dictation is already running",
        ));
    }

    let paths = tauri::async_runtime::spawn_blocking({
        let state_for_models = state.inner().clone();
        let app_for_models = app.clone();
        move || {
            let weights = verify_model(&app_for_models, &state_for_models)?;
            let vad = verify_vad(&app_for_models, &state_for_models)?;
            Ok::<_, DictationError>((weights, vad))
        }
    })
    .await
    .map_err(|error| DictationError::new("decode-failed", format!("{error}")))??;

    state.cancelled.store(false, Ordering::SeqCst);

    let session = tauri::async_runtime::spawn_blocking({
        let app_for_session = app.clone();
        let (weights, vad) = paths;
        move || spawn_stream(app_for_session, weights, vad)
    })
    .await
    .map_err(|error| DictationError::new("decode-failed", format!("{error}")))??;

    // A second start that raced this one got here first. Dropping the session
    // closes its command channel, which the worker treats as a cancel, so the
    // losing microphone closes instead of staying live and unreferenced. The
    // claim is the one lock both start paths share, so neither can be holding
    // a lock the other wants.
    if let Err(error) = claim_microphone(&state, MicOwner::Stream) {
        let _ = session.signal.send(CaptureSignal::Cancel);
        let _ = session.handle.join();
        return Err(error);
    }
    // A cancel that arrived while the session was opening found no session to
    // stop, so it left a flag instead. Honour it here rather than publishing a
    // microphone the front end has already stopped listening for. The flag can
    // also land after this read and before the publish below: that cancel found
    // no handle and returned `Ok`, so the client cancels again on that answer.
    if state.cancelled.swap(false, Ordering::SeqCst) {
        release_claim(&state);
        let _ = session.signal.send(CaptureSignal::Cancel);
        let _ = session.handle.join();
        return Ok(());
    }

    publish_stream(&state, session);
    Ok(())
}

/// Ends a streaming session and returns the final transcript.
///
/// A stop with no session is a no-op: a cap timer and a press can both land
/// here, and the second one has nothing left to settle.
#[tauri::command]
pub async fn dictation_stream_stop(
    state: State<'_, DictationState>,
) -> Result<String, DictationError> {
    let Some(session) = take_stream(&state) else {
        return Ok(String::new());
    };

    tauri::async_runtime::spawn_blocking(move || -> DictationResult<String> {
        let _ = session.signal.send(CaptureSignal::Stop);
        session
            .handle
            .join()
            .map_err(|_| DictationError::new("decode-failed", "the capture thread panicked"))?
    })
    .await
    .map_err(|error| DictationError::new("decode-failed", format!("{error}")))?
}

/// Drops a streaming session without keeping anything it heard.
#[tauri::command]
pub async fn dictation_stream_cancel(
    state: State<'_, DictationState>,
) -> Result<(), DictationError> {
    // A start may still be inside the permission prompt; the flag is what makes
    // that press close its microphone instead of publishing it.
    state.cancelled.store(true, Ordering::SeqCst);
    let Some(session) = take_stream(&state) else {
        return Ok(());
    };

    tauri::async_runtime::spawn_blocking(move || {
        let _ = session.signal.send(CaptureSignal::Cancel);
        let _ = session.handle.join();
    })
    .await
    .map_err(|error| DictationError::new("decode-failed", format!("{error}")))?;
    Ok(())
}

/// Opens the mode-level capture voice chat holds for a whole conversation.
///
/// One microphone, one decoder, one worker until the mode ends. Each spoken
/// turn arrives as a `dictation://transcript` `final` on the same session; the
/// session does not close to send it and does not reopen to hear the next one.
/// The reply is played through `speech_speak_interruptible`, which pushes its
/// playback into this session instead of opening a capture of its own, so a
/// talk-over is heard on the microphone that was already open.
///
/// It refuses when the machine has no playback device to cancel against: the
/// mode cannot both speak and hear the interruption, and a listen-only capture
/// would report a call it cannot hold.
#[cfg(desktop)]
#[tauri::command]
pub async fn dictation_live_start(
    app: AppHandle,
    state: State<'_, DictationState>,
    speech_state: State<'_, SpeechState>,
) -> Result<(), DictationError> {
    if microphone_denied() {
        return Err(DictationError::new(
            "permission-denied",
            "microphone access is not allowed for Cottage",
        ));
    }
    if dictation_busy(&state) {
        return Err(DictationError::new(
            "decode-failed",
            "a dictation is already running",
        ));
    }

    let paths = tauri::async_runtime::spawn_blocking({
        let state_for_models = state.inner().clone();
        let app_for_models = app.clone();
        move || {
            let weights = verify_model(&app_for_models, &state_for_models)?;
            let vad = verify_vad(&app_for_models, &state_for_models)?;
            Ok::<_, DictationError>((weights, vad))
        }
    })
    .await
    .map_err(|error| DictationError::new("decode-failed", format!("{error}")))??;

    let speech = speech_state.inner().clone();
    let reference = speech
        .interruptible_render()
        .map_err(|error| DictationError::new("no-render-reference", error))?;

    state.cancelled.store(false, Ordering::SeqCst);
    let barged = Arc::new(AtomicU64::new(0));
    let aec_ready = Arc::new(AtomicBool::new(false));
    let session = tauri::async_runtime::spawn_blocking({
        let app_for_session = app.clone();
        let (weights, vad) = paths;
        let barged_for_session = Arc::clone(&barged);
        move || {
            spawn_live(
                app_for_session,
                speech,
                weights,
                vad,
                reference,
                barged_for_session,
            )
        }
    })
    .await
    .map_err(|error| DictationError::new("decode-failed", format!("{error}")))??;

    if let Err(error) = claim_microphone(&state, MicOwner::Live) {
        session.level_enabled.store(false, Ordering::Release);
        let _ = session.signal.send(LiveSignal::Cancel);
        let _ = session.handle.join();
        return Err(error);
    }
    if state.cancelled.swap(false, Ordering::SeqCst) {
        release_claim(&state);
        session.level_enabled.store(false, Ordering::Release);
        let _ = session.signal.send(LiveSignal::Cancel);
        let _ = session.handle.join();
        return Ok(());
    }

    publish_live(&state, session);
    Ok(())
}

/// Ends the mode-level capture. One exit closes it; a second has nothing to
/// close. The transcript of a turn is never collected by stopping the session:
/// each turn already arrived as a `final` while the capture stayed open.
#[cfg(desktop)]
#[tauri::command]
pub async fn dictation_live_stop(state: State<'_, DictationState>) -> Result<(), DictationError> {
    let Some(session) = take_live(&state) else {
        return Ok(());
    };

    tauri::async_runtime::spawn_blocking(move || {
        session.level_enabled.store(false, Ordering::Release);
        let _ = session.signal.send(LiveSignal::Stop);
        let _ = session.handle.join();
    })
    .await
    .map_err(|error| DictationError::new("decode-failed", format!("{error}")))?;
    Ok(())
}

/// The reader's privacy pause: the capture closes, the session and the
/// conversation stay. Unmuting is {@link dictation_live_resume}, not a new
/// session.
#[cfg(desktop)]
#[tauri::command]
pub async fn dictation_live_pause(state: State<'_, DictationState>) -> Result<(), DictationError> {
    if let Some(session) = live_target(&state) {
        session.level_enabled.store(false, Ordering::Release);
        let _ = session.signal.send(LiveSignal::Mute);
    }
    Ok(())
}

/// Clears the privacy pause on the same session, so the next words are heard on
/// the microphone the mode already owns rather than on a session opened for
/// them. A capture that cannot reopen reports `dictation://live-error`; it is
/// never retried behind the user's back, one turn at a time.
#[cfg(desktop)]
#[tauri::command]
pub async fn dictation_live_resume(state: State<'_, DictationState>) -> Result<(), DictationError> {
    if let Some(session) = live_target(&state) {
        let _ = session.signal.send(LiveSignal::Unmute);
    }
    Ok(())
}

/// Ends the call from the notification's Hang up, when no surface may be
/// running to send the stop.
///
/// The service has already closed the recorder, so the capture is over whatever
/// this does; this returns the microphone slot and closes the bridge, so the
/// next call is not refused for a session the user hung up.
#[cfg(target_os = "android")]
pub(crate) fn abandon_live(app: &AppHandle) {
    let state = app.state::<DictationState>();
    if let Some(session) = take_live(&state) {
        // The worker was already told to stop and its capture is closed; the
        // handle is dropped rather than joined so the audio thread never waits
        // on the UI thread for a decode to finish.
        drop(session);
    }
    crate::phone_call::detach();
    crate::phone_call::close();
}

/// Speaks a reply with the microphone open, and hands the turn back when the
/// user talks over it.
///
/// This is the only path where the microphone is open while the assistant
/// speaks. Everything else — `speech_speak`, `dictation_start`,
/// `dictation_stream_start` — keeps its old behaviour, so a client that does not
/// ask for interruption never gains a live mic during playback.
///
/// Two shapes, one contract. When the mode-level session from
/// [`dictation_live_start`] is running, the reply is pushed into it: that
/// worker already owns the capture and its render reference, so nothing opens
/// or closes here, and the same microphone carries on as the user's turn. A
/// caller with no live session gets the standalone shape, where this command
/// opens a capture for the reply and closes it as it resolves.
///
/// It resolves when the reply ends. `bargedIn` says whether the user cut it. On
/// the standalone shape, a barge-in keeps the session open as the beginning of
/// their turn: the front end gets `speech://barge-in`, then
/// `dictation://transcript`, and ends the turn with `dictation_stream_stop`; a
/// reply nobody interrupted closes the microphone as it resolves. On the live
/// shape, the session is listening before the reply and after it, interrupted
/// or not.
///
/// Refuses with `no-render-reference` when there is no playback device to cancel
/// against, and `aec-init-failed` when the canceller cannot be built for the
/// devices in use. Both are results, not panics: the caller falls back to
/// push-to-talk.
#[cfg(any(desktop, target_os = "android"))]
#[tauri::command]
pub async fn speech_speak_interruptible(
    app: AppHandle,
    state: State<'_, DictationState>,
    speech_state: State<'_, SpeechState>,
    segments: Vec<String>,
    speaker: Option<usize>,
    engine: Option<String>,
    proxy_url: Option<String>,
) -> Result<BargeInOutcome, DictationError> {
    let segments: Vec<String> = segments
        .into_iter()
        .filter(|segment| !segment.trim().is_empty())
        .collect();
    if segments.is_empty() {
        return Ok(BargeInOutcome::PLAYED);
    }
    if microphone_denied() {
        return Err(DictationError::new(
            "permission-denied",
            "microphone access is not allowed for Cottage",
        ));
    }

    // Android's cloud voice plays through cpal with a real render reference.
    // The front end opens an echo-cancelled talk-over stream while it plays:
    // the plugin runs the platform AEC and an energy gate, feeds only gated
    // PCM to the OS on-device recogniser through `EXTRA_AUDIO_SOURCE`, and
    // calls `BargeBridge.interrupt()` when sustained speech cuts the reply.
    // The marker it sets turns this command's answer into `bargedIn`.
    #[cfg(target_os = "android")]
    {
        let speech = speech_state.inner().clone();
        speech
            .choose(speaker, engine, proxy_url)
            .map_err(voice_error)?;
        let armed = crate::android_barge::arm(None);
        let played = tauri::async_runtime::spawn_blocking({
            let app_for_reply = app.clone();
            let speech_for_reply = speech.clone();
            move || speech_for_reply.speak_now(&app_for_reply, segments)
        })
        .await
        .map_err(|error| DictationError::new("decode-failed", format!("{error}")))?;
        played.map_err(|error| DictationError::new("decode-failed", error))?;
        let outcome = crate::android_barge::outcome(armed, None);
        crate::android_barge::clear(armed);
        return Ok(outcome);
    }

    // The mode-level capture already holds the microphone and its render
    // reference. The reply is pushed into that session: it keeps listening and
    // its gate hears the talk-over, so nothing is opened or closed here and the
    // one capture never passes between owners.
    if let Some(target) = live_target(&state) {
        if !live_aec_ready(&state) {
            return Err(DictationError::new(
                "aec-init-failed",
                "echo cancellation could not be set up for this call",
            ));
        }
        let speech = speech_state.inner().clone();
        speech
            .choose(speaker, engine, proxy_url)
            .map_err(voice_error)?;
        target.barged.store(0, Ordering::SeqCst);
        target.level_enabled.store(false, Ordering::Release);
        let _ = target.signal.send(LiveSignal::ReplyStarted);
        let played = tauri::async_runtime::spawn_blocking({
            let app_for_reply = app.clone();
            let speech_for_reply = speech.clone();
            move || speech_for_reply.speak_now(&app_for_reply, segments)
        })
        .await
        .map_err(|error| DictationError::new("decode-failed", format!("{error}")))?;
        // Told before the result is read, so a reply that ended with a word
        // heard over it is still the user's turn.
        let _ = target.signal.send(LiveSignal::ReplyEnded);
        if let Err(error) = played {
            return Err(DictationError::new("decode-failed", error));
        }
        return match target.barged.load(Ordering::SeqCst) {
            0 => Ok(BargeInOutcome::PLAYED),
            marker => Ok(BargeInOutcome {
                barged_in: true,
                at_ms: marker - 1,
            }),
        };
    }

    if dictation_busy(&state) {
        return Err(DictationError::new(
            "decode-failed",
            "a dictation is already running",
        ));
    }

    // The models are verified before the microphone opens: a build that cannot
    // decode the turn must not start one.
    let paths = tauri::async_runtime::spawn_blocking({
        let state_for_models = state.inner().clone();
        let app_for_models = app.clone();
        move || {
            let weights = verify_model(&app_for_models, &state_for_models)?;
            let vad = verify_vad(&app_for_models, &state_for_models)?;
            Ok::<_, DictationError>((weights, vad))
        }
    })
    .await
    .map_err(|error| DictationError::new("decode-failed", format!("{error}")))??;

    let state = state.inner().clone();
    let speech = speech_state.inner().clone();

    // The chosen voice travels with this command too: the reply's `speak_now`
    // reads the last resolved choice, so a barge-in that cuts the reply leaves
    // the next one in the voice and engine the mode chose instead of the
    // defaults. An unknown index or engine is refused here, before the
    // microphone opens.
    speech
        .choose(speaker, engine, proxy_url)
        .map_err(voice_error)?;

    // The render reference is what makes cancellation possible at all. Asking
    // for it opens the playback device, so a refusal here is "this machine
    // cannot play", not "nothing is playing right now".
    let render = speech
        .interruptible_render()
        .map_err(|error| DictationError::new("no-render-reference", error))?;

    state.cancelled.store(false, Ordering::SeqCst);
    let barged = Arc::new(AtomicU64::new(0));

    let session = tauri::async_runtime::spawn_blocking({
        let app_for_session = app.clone();
        let speech_for_session = speech.clone();
        let (weights, vad) = paths;
        let barged = Arc::clone(&barged);
        move || {
            spawn_interruptible(
                app_for_session,
                speech_for_session,
                weights,
                vad,
                render,
                barged,
            )
        }
    })
    .await
    .map_err(|error| DictationError::new("decode-failed", format!("{error}")))??;

    // A second start that raced this one got here first: close what this one
    // opened rather than leaving an unreferenced microphone behind.
    if let Err(error) = claim_microphone(&state, MicOwner::Stream) {
        let _ = session.signal.send(CaptureSignal::Cancel);
        let _ = session.handle.join();
        return Err(error);
    }
    if state.cancelled.swap(false, Ordering::SeqCst) {
        release_claim(&state);
        let _ = session.signal.send(CaptureSignal::Cancel);
        let _ = session.handle.join();
        return Ok(BargeInOutcome::PLAYED);
    }

    // Kept before the session moves into the slot: the reply has to tell the
    // worker it is over, and the worker outlives this command when it was cut.
    let signal = session.signal.clone();
    publish_stream(&state, session);

    let played = tauri::async_runtime::spawn_blocking({
        let app_for_reply = app.clone();
        let speech_for_reply = speech.clone();
        move || speech_for_reply.speak_now(&app_for_reply, segments)
    })
    .await
    .map_err(|error| DictationError::new("decode-failed", format!("{error}")))?;

    let _ = signal.send(CaptureSignal::ReplyEnded);

    if let Err(error) = played {
        // The device died mid-reply. Close the microphone rather than leaving a
        // session the front end is not showing.
        let _ = signal.send(CaptureSignal::Cancel);
        if let Some(session) = take_stream(&state) {
            let _ = session.handle.join();
        }
        return Err(DictationError::new("decode-failed", error));
    }

    match barged.load(Ordering::SeqCst) {
        0 => {
            // Nobody cut in, so the reply's capture ends with it: the mode's own
            // stream opens the next one. See the command's note above for why
            // this session cannot stay open across a played-out reply.
            //
            // The worker is free to have started its own turn in the window
            // between the last tick and the reply ending, so cancel as well as
            // end: the join is bounded whatever it decided, and no microphone
            // stays open with no way to stop it.
            let _ = signal.send(CaptureSignal::Cancel);
            if let Some(session) = take_stream(&state) {
                let _ = session.handle.join();
            }
            Ok(BargeInOutcome::PLAYED)
        }
        marker => Ok(BargeInOutcome {
            barged_in: true,
            at_ms: marker - 1,
        }),
    }
}

/// Opens one streaming reply against the mode's live capture.
///
/// The batch form above has two shapes, because it may have to open a capture
/// for a reply nobody is holding one for. Streaming is opened by the
/// hands-free mode, which has already started its capture with
/// [`dictation_live_start`]; a stream is refused rather than opening a second
/// one, so a talk-over is heard on the microphone the mode owns.
///
/// The open is the same claim the batch command makes: choose the voice once,
/// tell the live session a reply is starting, open the reply job. The close
/// sends the end signal and reports whether the user talked over it.
///
/// Both desktop and Android register this command and [`speech_close_interruptible`],
/// along with [`BargeInOutcome`]; the gate keeps the shared type and commands
/// compiled only where that path exists. A phone call without a render
/// reference is refused by `live_aec_ready` with `aec-init-failed`.
/// Maps a refused voice choice to the code the caller already knows.
///
/// The two refusals are different answers: an index this build has no preset
/// for, and an engine word it does not know. The code names which, so the
/// front end can fall back to the defaults it shipped with rather than retrying
/// the same choice.
#[cfg(any(desktop, target_os = "android"))]
fn voice_error(error: String) -> DictationError {
    let code = if error.starts_with("unknown-engine:") {
        "unknown-engine"
    } else {
        "unknown-speaker"
    };
    DictationError::new(code, error)
}

#[cfg(any(desktop, target_os = "android"))]
#[tauri::command]
pub async fn speech_open_interruptible(
    app: AppHandle,
    state: State<'_, DictationState>,
    speech_state: State<'_, SpeechState>,
    speaker: Option<usize>,
    engine: Option<String>,
    proxy_url: Option<String>,
) -> Result<u64, DictationError> {
    if microphone_denied() {
        return Err(DictationError::new(
            "permission-denied",
            "microphone access is not allowed for Cottage",
        ));
    }

    // On Android the app's cloud voice streams through cpal with its real
    // render reference while the plugin's echo-cancelled talk-over capture
    // hears the interruption. No Rust live capture exists there: opening the
    // stream arms the JNI interruption marker, and
    // `speech_close_interruptible` reports whether the gate cut it.
    #[cfg(target_os = "android")]
    {
        let speech = speech_state.inner().clone();
        let voice = speech.choose(speaker, engine, proxy_url).map_err(voice_error)?;
        let stream = speech
            .open_stream(&app, &voice)
            .map_err(|error| DictationError::new("decode-failed", error))?;
        let _ = crate::android_barge::arm(Some(stream));
        return Ok(stream);
    }

    let Some(target) = live_target(&state) else {
        return Err(DictationError::new(
            "no-live-session",
            "the streaming talk-over path needs an open dictation session",
        ));
    };
    if !live_aec_ready(&state) {
        return Err(DictationError::new(
            "aec-init-failed",
            "echo cancellation could not be set up for this call",
        ));
    }

    let speech = speech_state.inner().clone();
    let voice = speech.choose(speaker, engine, proxy_url).map_err(voice_error)?;
    target.barged.store(0, Ordering::SeqCst);
    target.level_enabled.store(false, Ordering::Release);
    let _ = target.signal.send(LiveSignal::ReplyStarted);
    match speech.open_stream(&app, &voice) {
        Ok(stream) => Ok(stream),
        Err(error) => {
            // The session was told a reply would play; it must be told the
            // reply never started, or its gate waits through the next turn.
            let _ = target.signal.send(LiveSignal::ReplyEnded);
            Err(DictationError::new("decode-failed", error))
        }
    }
}

/// Ends a streaming reply opened by [`speech_open_interruptible`].
///
/// Resolves when the reply has played out or the user talked over it, and says
/// which. A stream the mode stopped settles at once, as the batch command does,
/// so the caller is never left waiting on audio no longer playing.
///
/// Desktop and Android register this command with the open above, and the gate
/// keeps the shared result type and command compiled only where that path
/// exists. Keep the pair gated together.
#[cfg(any(desktop, target_os = "android"))]
#[tauri::command]
pub async fn speech_close_interruptible(
    state: State<'_, DictationState>,
    speech_state: State<'_, SpeechState>,
    stream: u64,
) -> Result<BargeInOutcome, DictationError> {
    let speech = speech_state.inner().clone();
    #[cfg(target_os = "android")]
    {
        let played = tauri::async_runtime::spawn_blocking(move || speech.close_stream(stream))
            .await
            .map_err(|error| DictationError::new("decode-failed", format!("{error}")))?;
        if let Err(error) = played {
            return Err(DictationError::new("decode-failed", error));
        }
        let (outcome, armed) = crate::android_barge::outcome_stream(stream);
        crate::android_barge::clear(armed);
        return Ok(outcome);
    }
    #[cfg(not(target_os = "android"))]
    {
        let live = live_target(&state);
        let played = tauri::async_runtime::spawn_blocking(move || speech.close_stream(stream))
            .await
            .map_err(|error| DictationError::new("decode-failed", format!("{error}")))?;
        // Told before the result is read, so a reply that ended with a word heard
        // over it is still the user's turn.
        if let Some(target) = live.as_ref() {
            let _ = target.signal.send(LiveSignal::ReplyEnded);
        }
        if let Err(error) = played {
            return Err(DictationError::new("decode-failed", error));
        }
        let marker = live
            .map(|target| target.barged.load(Ordering::SeqCst))
            .unwrap_or(0);
        return Ok(barge_outcome(marker));
    }
    #[cfg(target_os = "android")]
    {
        unreachable!("the Android branch above returns")
    }
}

#[cfg(test)]
mod tests {
    use std::collections::VecDeque;
    use std::time::{Duration, Instant};

    use super::{
        barge_outcome, begin_next_turn, claim_microphone, commit_words, decode_audio_ctx,
        dictation_busy, endpoint_due, frame_rms, level_from, live_target, live_turn_failure,
        merge_final_tail, overlap_repeat, phone_endpoint_due, phone_should_end_turn, publish_live,
        publish_stream, release_claim, resample, sha256_file, should_end_turn, take_live,
        take_stream, vad_decision, vad_speech, verified_asset, AudioSource, BargeInEvent,
        BargeInOutcome, Capture, CaptureLevel, CaptureSignal, DecodeRequest, DictationError,
        DictationResult, DictationState, HypothesisWord, IncrementalResampler, LevelEvent,
        LevelMeter, LevelPublisher, LiveCapture, LiveSession, LiveSignal, MicOwner, StreamSession,
        StreamTranscriptEvent, StreamWindow, Wake, AEC_RATE, ENDPOINT_SILENCE, GATE_TICK,
        GATE_TICK_MS, LIVE_ERROR_EVENT, PHONE_ENDPOINT_SILENCE, PHONE_STREAM_TICK,
        PHONE_WINDOW_SECONDS, TARGET_RATE, TURN_ERROR_EVENT, VAD_MODEL_RELATIVE,
    };
    use crate::aec::{CaptureAction, EchoCanceller, GateHold, SampleTap};
    use std::path::PathBuf;
    use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
    use std::sync::mpsc;
    use std::sync::{Arc, Mutex};
    use std::thread;
    use whisper_rs::{WhisperVadContext, WhisperVadContextParams};

    fn words(text: &str) -> Vec<String> {
        text.split_whitespace().map(str::to_string).collect()
    }

    /// A deterministic signal, so the two resamplers see the same recording.
    fn recording(len: usize) -> Vec<f32> {
        (0..len)
            .map(|index| ((index as f32) * 0.017).sin() * 0.5 + (index % 7) as f32 * 0.001)
            .collect()
    }

    fn bits(values: &[f32]) -> Vec<u32> {
        values.iter().map(|value| value.to_bits()).collect()
    }

    fn feed_chunked(raw: &[f32], rate: u32, sizes: &[usize]) -> Vec<f32> {
        let mut resampler = IncrementalResampler::new(rate);
        let mut index = 0;
        let mut turn = 0;
        while index < raw.len() {
            let take = sizes[turn % sizes.len()].min(raw.len() - index);
            resampler.push(&raw[index..index + take]);
            index += take;
            turn += 1;
        }
        resampler.finish()
    }

    #[test]
    fn a_live_capture_keeps_only_the_newest_audio_for_a_long_call() {
        // A call can run for hours. The worker drops everything older than the
        // window it may still decode, so retained audio and memory stay flat
        // instead of growing with the call. The read cursor moves with the
        // shift, so nothing already taken is emitted twice.
        let capped = Arc::new(AtomicBool::new(false));
        let mut capture = LiveCapture::new(
            None,
            Arc::new(SampleTap::new(16_000, 16_000)),
            AEC_RATE,
            Arc::clone(&capped),
            Arc::new(SampleTap::new(AEC_RATE, AEC_RATE as usize)),
            EchoCanceller::bypass(AEC_RATE).expect("bypass canceller"),
        );
        capture.clean = recording(AEC_RATE as usize * 30);
        capture.consumed = capture.clean.len();

        capture.discard_older_than(2.0);

        let keep = (AEC_RATE as f32 * 2.0) as usize;
        assert_eq!(capture.clean.len(), keep);
        assert!(capture.tail().is_empty());
        // Retention is not the device-loss cap: the session keeps listening.
        assert!(!capped.load(Ordering::Relaxed));
    }

    #[test]
    fn a_stream_ends_only_after_heard_speech_and_a_real_pause() {
        // Speech that is still arriving never ends the session, however long the
        // pause estimate says otherwise.
        assert!(!endpoint_due(true, Duration::from_secs(5)));
        // One tick short is a pause, not a full stop.
        assert!(!endpoint_due(
            false,
            ENDPOINT_SILENCE - Duration::from_millis(1)
        ));
        assert!(endpoint_due(false, ENDPOINT_SILENCE));
        // The guard that a quiet room before the first word cannot end a
        // session: no speech heard yet means no turn to end.
        assert!(!should_end_turn(false, false, Duration::from_secs(5)));
        assert!(should_end_turn(true, false, ENDPOINT_SILENCE));
        assert!(!should_end_turn(true, true, Duration::from_secs(5)));
    }

    #[test]
    fn the_phone_endpoint_rule_ends_within_half_a_second_of_confirmed_silence_at_every_tick_phase() {
        // Pure-rule phase sweep: once `recent_speech` is already false (the
        // first quiet tick), the confirmed-silence countdown starts there and
        // is polled at the phone cadence, so every phase lands in 0.4 to 0.5 s.
        // This does not measure the energy gate, the VAD tail, or a natural
        // mid-sentence pause; those are unverified on a device.
        let tick = PHONE_STREAM_TICK;
        let mut earliest = Duration::MAX;
        let mut latest = Duration::ZERO;
        for phase_ms in (0..=tick.as_millis() as u64).step_by(10) {
            let mut now = Duration::from_millis(phase_ms);
            let mut silence_start: Option<Duration> = None;
            let mut ended = None;
            while now < Duration::from_secs(2) {
                let since = *silence_start.get_or_insert(now);
                if phone_should_end_turn(true, false, now.saturating_sub(since)) {
                    ended = Some(now);
                    break;
                }
                now += tick;
            }
            let at = ended.expect("a confirmed-silent phone turn must end");
            assert!(
                at >= PHONE_ENDPOINT_SILENCE,
                "phase {phase_ms} ms ended early at {at:?}"
            );
            earliest = earliest.min(at);
            latest = latest.max(at);
        }
        assert!(earliest >= Duration::from_millis(400), "{earliest:?}");
        assert!(latest <= Duration::from_millis(600), "{latest:?}");

        // Speech, and an empty turn before any speech, never end on a timer.
        assert!(!phone_should_end_turn(true, true, Duration::from_secs(5)));
        assert!(!phone_should_end_turn(false, false, Duration::from_secs(5)));
        assert!(!phone_endpoint_due(
            false,
            PHONE_ENDPOINT_SILENCE - Duration::from_millis(1)
        ));
        assert!(phone_endpoint_due(false, PHONE_ENDPOINT_SILENCE));
        // The desktop rule is untouched.
        assert_eq!(ENDPOINT_SILENCE, Duration::from_millis(700));
    }

    #[test]
    fn a_decode_window_covers_the_audio_it_was_handed() {
        // Fifty encoder frames per second of audio, plus the margin, so a
        // three-second sentence asks for six seconds of encoder instead of the
        // model's full half minute.
        assert_eq!(decode_audio_ctx(3 * TARGET_RATE as usize), 300);
        assert_eq!(decode_audio_ctx(TARGET_RATE as usize / 2), 175);
        // Empty and tiny windows still ask for the margin's worth of encoder.
        assert_eq!(decode_audio_ctx(0), 150);
        // The shipped margin, on the two spans the device was timed with: 285
        // frames for a 2.7 s sentence (5.7 s of encoder) and 325 for a 3.5 s
        // one (6.5 s), well inside the model's 1500-frame encoder.
        assert_eq!(decode_audio_ctx(27 * TARGET_RATE as usize / 10), 285);
        assert_eq!(decode_audio_ctx(35 * TARGET_RATE as usize / 10), 325);
        // The ceiling is the phone's longest slice plus its margin, so a slice
        // the loop cannot produce still cannot ask for less encoder than the
        // 8 s window needs, and a longer one cannot truncate itself.
        assert_eq!(decode_audio_ctx(8 * TARGET_RATE as usize), 550);
        assert_eq!(decode_audio_ctx(15 * TARGET_RATE as usize), 550);
        assert_eq!(decode_audio_ctx(usize::MAX / 2), 550);
    }

    #[test]
    fn the_incremental_window_matches_the_whole_buffer_resample() {
        // Every device rate the capture path can hand us, including an integer
        // multiple, the identity rate, an upsample, and a fractional ratio.
        let sizes = [1_usize, 5, 64, 3, 257, 17];
        for rate in [16_000_u32, 48_000, 44_100, 8_000, 96_000] {
            let raw = recording(2_048);
            for end in [0_usize, 1, 2, 3, 7, 33, 100, 511, 1_024, 2_048] {
                let expected = bits(&resample(&raw[..end], rate));
                let actual = bits(&feed_chunked(&raw[..end], rate, &sizes));
                assert_eq!(actual, expected, "rate {rate}, prefix {end}");
            }

            // One session feeding the same recording a tick at a time: the
            // windows are the stream the one-shot path would have produced.
            let mut resampler = IncrementalResampler::new(rate);
            let tick = (rate as usize / 10).max(1); // ~100 ms of input per tick
            let mut index = 0;
            while index < raw.len() {
                let take = tick.min(raw.len() - index);
                resampler.push(&raw[index..index + take]);
                index += take;
            }
            assert_eq!(
                bits(&resampler.finish()),
                bits(&resample(&raw, rate)),
                "tick-fed session at rate {rate}"
            );
        }
    }

    #[test]
    fn one_frame_over_the_threshold_is_speech() {
        assert!(!vad_decision(&[]));
        assert!(!vad_decision(&[0.0, 0.1, 0.49]));
        assert!(vad_decision(&[0.0, 0.51, 0.1]));
        // Exactly at the threshold is not over it, the same rule as `vad_speech`.
        assert!(!vad_decision(&[0.5]));
    }

    #[test]
    fn the_capture_source_only_hands_out_each_sample_once() {
        let sink = Arc::new(Mutex::new(vec![0.1, 0.2]));
        let mut capture = Capture {
            stream: None,
            sink: Arc::clone(&sink),
            capped: Arc::new(AtomicBool::new(false)),
            rate: 16_000,
            consumed: 0,
        };

        assert_eq!(capture.rate(), 16_000);
        assert_eq!(capture.tail(), vec![0.1, 0.2]);
        assert!(
            capture.tail().is_empty(),
            "a tick with no new audio is empty"
        );

        sink.lock()
            .unwrap_or_else(|error| error.into_inner())
            .push(0.3);
        assert_eq!(
            capture.tail(),
            vec![0.3],
            "only what arrived since last time"
        );
        assert!(!capture.capped());

        capture.close();
        capture.close();
    }

    #[test]
    fn the_interruptible_turn_keeps_what_it_heard_before_the_barge_in() {
        let tap = Arc::new(SampleTap::new(16_000, 16_000));
        let render = Arc::new(SampleTap::new(16_000, 16_000));
        let mut live = LiveCapture::new(
            None,
            Arc::clone(&tap),
            16_000,
            Arc::new(AtomicBool::new(false)),
            render,
            EchoCanceller::bypass(16_000).expect("16 kHz is a valid rate"),
        );

        // What the gate heard while the reply was still playing is the
        // beginning of the turn, and the streaming session must receive it.
        for sample in [0.1, 0.2, 0.3] {
            tap.push(sample);
        }
        assert_eq!(live.tail(), vec![0.1, 0.2, 0.3]);

        tap.push(0.4);
        assert_eq!(live.tail(), vec![0.4], "and no sample is handed out twice");
        assert_eq!(live.rate(), AEC_RATE, "the session reads 16 kHz samples");

        live.close();
        live.close();
    }

    #[test]
    fn frame_energy_is_root_mean_square() {
        assert_eq!(frame_rms(&[]), 0.0);
        assert!((frame_rms(&[0.5, -0.5, 0.5, -0.5]) - 0.5).abs() < 1e-6);
        assert!((frame_rms(&[0.3]) - 0.3).abs() < 1e-6);
        // A single peak in an otherwise quiet frame is not a loud frame, which
        // is why the gate compares an average and not a maximum.
        assert!(frame_rms(&[0.9, 0.0, 0.0, 0.0]) < 0.5);
    }

    #[test]
    fn the_level_event_carries_only_the_level() {
        let event = serde_json::to_value(LevelEvent { level: 0.25 }).expect("level payload");
        assert_eq!(event, serde_json::json!({ "level": 0.25 }));
    }

    #[test]
    fn the_level_is_rms_against_a_fixed_full_scale() {
        // Full scale is 0.2 RMS: half of it reads 0.5, room tone reads nothing,
        // and a signal hotter than the reference cannot leave the unit range.
        assert!((level_from(&[0.1; 400]) - 0.5).abs() < 1e-6);
        assert_eq!(level_from(&[0.0; 400]), 0.0);
        assert_eq!(level_from(&[1.0; 400]), 1.0);
        assert_eq!(level_from(&[]), 0.0);
    }

    #[test]
    fn the_capture_level_uses_the_same_rms_scale_without_a_buffer() {
        let level = CaptureLevel::new();
        assert_eq!(level.read(), 0.0, "a new capture has no measured level");

        let half = [0.1_f32; 400];
        let energy: f32 = half.iter().map(|sample| sample * sample).sum();
        level.publish_energy(energy, half.len());
        assert!((level.read() - level_from(&half)).abs() < 1e-6);

        level.publish_energy(0.0, 400);
        assert_eq!(level.read(), 0.0, "a quiet callback returns to zero");

        level.publish_energy(1.0, 1);
        assert_eq!(level.read(), 1.0, "the level stays inside 0..1");
        level.publish_energy(0.0, 0);
        assert_eq!(level.read(), 1.0, "an empty callback has no measurement");
    }

    #[test]
    fn live_levels_keep_publishing_while_the_decoder_blocks() {
        // The live worker decodes Whisper windows synchronously on its own
        // thread. The level ticker runs apart from it, so the waveform keeps
        // moving while that worker is blocked in a decode.
        let level = Arc::new(CaptureLevel::new());
        level.publish_energy(0.01 * 400.0, 400);
        let enabled = Arc::new(AtomicBool::new(true));
        let (published, receiver) = mpsc::channel();
        let mut publisher = LevelPublisher::spawn_with_tick(
            Arc::clone(&level),
            Arc::clone(&enabled),
            Duration::from_millis(4),
            move |value| {
                let _ = published.send(value);
            },
        )
        .expect("the level ticker starts");

        // Stand in for the live worker being blocked inside decode_window.
        thread::sleep(Duration::from_millis(80));
        let mut values = Vec::new();
        while let Ok(value) = receiver.try_recv() {
            values.push(value);
        }
        assert!(
            values.len() >= 4,
            "the level ticker paused with the blocked decoder: {} ticks in 80 ms",
            values.len()
        );
        assert!(
            values.iter().all(|value| (*value - 0.5).abs() < 1e-6),
            "every tick publishes the newest measured level"
        );

        // Disabling stops publication without waiting for the worker to exit,
        // so a pause or a stop is never followed by a stale level.
        enabled.store(false, Ordering::Release);
        thread::sleep(Duration::from_millis(24));
        while receiver.try_recv().is_ok() {}
        thread::sleep(Duration::from_millis(24));
        assert!(
            receiver.try_recv().is_err(),
            "a disabled level ticker published a level"
        );
        publisher.stop();
    }

    #[test]
    fn a_stopped_session_publishes_no_further_level() {
        let mut source = Capture {
            stream: None,
            sink: Arc::new(Mutex::new(vec![0.1; 160])),
            capped: Arc::new(AtomicBool::new(false)),
            rate: 16_000,
            consumed: 0,
        };
        let mut meter = LevelMeter::new();
        let mut published = Vec::new();

        // A running session publishes a level for the samples it read.
        match meter.wake(
            Err(mpsc::RecvTimeoutError::Timeout),
            &mut source,
            &mut |value| published.push(value),
        ) {
            Wake::Audio { tail, level } => {
                assert_eq!(tail.len(), 160, "the running tick reads the samples");
                assert!((level.expect("a level") - 0.5).abs() < 1e-6);
            }
            Wake::Ended { .. } => panic!("a quiet, uncapped capture does not end the session"),
        }
        assert_eq!(published.len(), 1);

        // The stop is the wake that ends the session: nothing is published for
        // it, and the audio still arriving is not even read.
        let wake = meter.wake(Ok(CaptureSignal::Stop), &mut source, &mut |value| {
            published.push(value)
        });
        assert!(matches!(wake, Wake::Ended { cancelled: false }));
        assert_eq!(published.len(), 1, "a stop is not followed by a level");

        // The real post-stop state: the ticker is closed, so a late buffer
        // cannot move a microphone that has closed.
        assert_eq!(meter.read(&[0.1; 160]), None, "the stop closed the ticker");
        let wake = meter.wake(
            Err(mpsc::RecvTimeoutError::Timeout),
            &mut source,
            &mut |value| published.push(value),
        );
        assert!(matches!(wake, Wake::Audio { level: None, .. }));
        assert_eq!(published.len(), 1, "a late buffer publishes no level");
    }

    #[test]
    fn a_cancelled_session_publishes_no_further_level() {
        // A cancel and a disconnected channel are the same end for the ticker:
        // the session is over either way.
        for signal in [
            Ok(CaptureSignal::Cancel),
            Err(mpsc::RecvTimeoutError::Disconnected),
        ] {
            let mut source = Capture {
                stream: None,
                sink: Arc::new(Mutex::new(vec![0.1; 160])),
                capped: Arc::new(AtomicBool::new(false)),
                rate: 16_000,
                consumed: 0,
            };
            let mut meter = LevelMeter::new();
            let mut published = Vec::new();

            let wake = meter.wake(signal, &mut source, &mut |value| published.push(value));
            assert!(matches!(wake, Wake::Ended { cancelled: true }));
            assert!(published.is_empty(), "a cancel is not followed by a level");
            assert_eq!(
                meter.read(&[0.1; 160]),
                None,
                "the cancel closed the ticker"
            );
        }
    }

    #[test]
    fn a_capped_capture_ends_the_ticker_without_a_level() {
        let mut source = Capture {
            stream: None,
            sink: Arc::new(Mutex::new(vec![0.1; 160])),
            capped: Arc::new(AtomicBool::new(true)),
            rate: 16_000,
            consumed: 0,
        };
        let mut meter = LevelMeter::new();
        let mut published = Vec::new();

        let wake = meter.wake(
            Err(mpsc::RecvTimeoutError::Timeout),
            &mut source,
            &mut |value| published.push(value),
        );
        assert!(matches!(wake, Wake::Ended { cancelled: false }));
        assert!(published.is_empty(), "the cap is not followed by a level");
        assert_eq!(meter.read(&[0.1; 160]), None, "the cap closed the ticker");
    }

    #[test]
    fn a_barge_in_marker_keeps_the_moment_and_zero_means_played_out() {
        assert_eq!(barge_outcome(0).barged_in, false);
        assert_eq!(barge_outcome(0).at_ms, 0);
        let cut = barge_outcome(501);
        assert!(cut.barged_in);
        assert_eq!(cut.at_ms, 500);
    }

    #[test]
    fn the_barge_in_event_carries_the_moment_it_happened() {
        let event = serde_json::to_value(BargeInEvent { at_ms: 1_240 }).expect("event payload");
        assert_eq!(
            event,
            serde_json::json!({ "at_ms": 1_240 }),
            "the front end reads `at_ms`"
        );

        let listened = serde_json::to_value(BargeInOutcome::PLAYED).expect("outcome payload");
        assert_eq!(
            listened,
            serde_json::json!({ "bargedIn": false, "atMs": 0 })
        );
    }

    #[test]
    fn the_vad_model_is_accepted_only_on_its_pinned_hash() {
        let dir = tempfile::tempdir().expect("temporary directory");
        let path = dir.path().join("ggml-silero-v5.1.2.bin");
        std::fs::write(&path, b"voice-activity").expect("write fixture");
        let actual = sha256_file(&path).expect("hash fixture");

        assert!(verified_asset(&path, &actual, "voice-activity model").is_ok());

        let error = verified_asset(&path, &"0".repeat(64), "voice-activity model")
            .expect_err("a wrong hash must be refused");
        assert_eq!(error.code, "model-invalid");
        assert!(error.message.contains("voice-activity model hash"));

        let missing = dir.path().join("absent.bin");
        let error = verified_asset(&missing, &actual, "voice-activity model")
            .expect_err("a missing file must be refused");
        assert_eq!(error.code, "model-invalid");
    }

    /// A hardware probe for the interruptible path: the default output plays a
    /// synthesised reply while the default input records the room.
    ///
    /// The two ignored tests below are the only place the canceller meets a real
    /// speaker and a real microphone. Everything else about this path is proved
    /// with synthetic signals.
    struct Probe {
        render: Arc<SampleTap>,
        capture: Arc<SampleTap>,
        input_rate: u32,
        output_rate: u32,
        _output: cpal::Stream,
        _input: cpal::Stream,
    }

    fn probe(seconds: f32) -> Option<Probe> {
        use cpal::traits::{DeviceTrait, HostTrait, StreamTrait};
        use cpal::Sample;

        let host = cpal::default_host();
        // A machine whose default output is a headset has no acoustic path from
        // that output to a microphone the OS can read separately. Set
        // `COTTAGE_AEC_OUTPUT` to a device name to measure a different speaker,
        // such as the built-in one on a laptop with a built-in microphone.
        let out_device = match std::env::var("COTTAGE_AEC_OUTPUT") {
            Ok(name) => match host
                .output_devices()
                .ok()?
                .find(|device| device.to_string().contains(&name))
            {
                Some(device) => device,
                None => {
                    eprintln!("probe: no output device matching {name:?}");
                    return None;
                }
            },
            Err(_) => {
                let Some(device) = host.default_output_device() else {
                    eprintln!("probe: no default output device");
                    return None;
                };
                device
            }
        };
        let out_supported = match out_device.default_output_config() {
            Ok(supported) => supported,
            Err(error) => {
                eprintln!("probe: output config: {error}");
                return None;
            }
        };
        let output_rate = out_supported.sample_rate();
        let out_format = out_supported.sample_format();
        let out_config: cpal::StreamConfig = out_supported.into();
        let out_channels = out_config.channels as usize;
        let render = Arc::new(SampleTap::new(output_rate, output_rate as usize));
        let total = (output_rate as f32 * seconds) as u64;

        macro_rules! play {
            ($sample:ty) => {{
                let render = Arc::clone(&render);
                let mut index: u64 = 0;
                out_device
                    .build_output_stream(
                        out_config.clone(),
                        move |data: &mut [$sample], _: &cpal::OutputCallbackInfo| {
                            for frame in data.chunks_mut(out_channels) {
                                let t = index as f32 / output_rate as f32;
                                let sample = if index < total {
                                    // Speech-shaped enough to excite AEC3: two
                                    // tones under a slow envelope.
                                    let envelope =
                                        0.5 + 0.5 * (2.0 * std::f32::consts::PI * 3.0 * t).sin();
                                    0.2 * envelope
                                        * ((2.0 * std::f32::consts::PI * 200.0 * t).sin()
                                            + 0.5 * (2.0 * std::f32::consts::PI * 800.0 * t).sin())
                                } else {
                                    0.0
                                };
                                render.push(sample);
                                for slot in frame.iter_mut() {
                                    *slot = <$sample>::from_sample(sample);
                                }
                                index += 1;
                            }
                        },
                        |error| log::warn!("probe output: {error}"),
                        None,
                    )
                    .map_err(|error| eprintln!("probe: output stream: {error}"))
                    .ok()?
            }};
        }
        let output = match out_format {
            cpal::SampleFormat::F32 => play!(f32),
            cpal::SampleFormat::I16 => play!(i16),
            cpal::SampleFormat::U16 => play!(u16),
            cpal::SampleFormat::I32 => play!(i32),
            cpal::SampleFormat::U8 => play!(u8),
            other => {
                eprintln!("probe: unsupported output format {other:?}");
                return None;
            }
        };

        let Some(in_device) = host.default_input_device() else {
            eprintln!("probe: no default input device");
            return None;
        };
        let in_supported = match in_device.default_input_config() {
            Ok(supported) => supported,
            Err(error) => {
                eprintln!("probe: input config: {error}");
                return None;
            }
        };
        let input_rate = in_supported.sample_rate();
        let in_format = in_supported.sample_format();
        let in_config: cpal::StreamConfig = in_supported.into();
        let in_channels = in_config.channels as usize;
        let capture = Arc::new(SampleTap::new(input_rate, input_rate as usize));

        macro_rules! record {
            ($sample:ty) => {{
                let capture = Arc::clone(&capture);
                in_device
                    .build_input_stream(
                        in_config.clone(),
                        move |data: &[$sample], _: &cpal::InputCallbackInfo| {
                            for frame in data.chunks(in_channels) {
                                let sum: f32 =
                                    frame.iter().map(|sample| f32::from_sample(*sample)).sum();
                                capture.push(sum / in_channels as f32);
                            }
                        },
                        |error| log::warn!("probe input: {error}"),
                        None,
                    )
                    .map_err(|error| eprintln!("probe: input stream: {error}"))
                    .ok()?
            }};
        }
        let input = match in_format {
            cpal::SampleFormat::F32 => record!(f32),
            cpal::SampleFormat::I16 => record!(i16),
            cpal::SampleFormat::U16 => record!(u16),
            cpal::SampleFormat::I32 => record!(i32),
            cpal::SampleFormat::U8 => record!(u8),
            other => {
                eprintln!("probe: unsupported input format {other:?}");
                return None;
            }
        };

        if let Err(error) = output.play() {
            eprintln!("probe: output play: {error}");
            return None;
        }
        if let Err(error) = input.play() {
            eprintln!("probe: input play: {error}");
            return None;
        }
        Some(Probe {
            render,
            capture,
            input_rate,
            output_rate,
            _output: output,
            _input: input,
        })
    }

    /// Runs the capture loop against the probe for `seconds`, handing each tick
    /// the clean 16 kHz samples heard so far.
    fn run_probe(
        probe: &Probe,
        seconds: f32,
        mut on_tick: impl FnMut(&[f32]),
    ) -> (Vec<f32>, Vec<f32>) {
        let mut canceller = EchoCanceller::new(probe.input_rate, probe.output_rate)
            .expect("the probe reported usable rates");
        let mut raw = Vec::new();
        let mut reference = Vec::new();
        let mut captured = Vec::new();
        let mut clean = Vec::new();
        let ticks = (seconds * 1_000.0 / GATE_TICK_MS as f32) as usize;
        for _ in 0..ticks {
            thread::sleep(GATE_TICK);
            raw.clear();
            reference.clear();
            let dropped = probe.capture.drain(&mut raw);
            let render_dropped = probe.render.drain(&mut reference);
            if dropped > 0 || render_dropped > 0 {
                canceller.reset();
            }
            if !reference.is_empty() {
                canceller.push_render(&reference);
            }
            if !raw.is_empty() {
                captured.extend_from_slice(&raw);
                canceller.process(&raw, &mut clean);
            }
            on_tick(&clean);
        }
        (captured, clean)
    }

    fn rms_of(samples: &[f32]) -> f32 {
        frame_rms(samples)
    }

    /// The tail of the run, in seconds, where the canceller has settled.
    fn settled(samples: &[f32], rate: u32, seconds: f32) -> &[f32] {
        let length = (rate as f32 * seconds) as usize;
        &samples[samples.len().saturating_sub(length)..]
    }

    #[test]
    #[ignore = "plays audio through the speakers and records the room; needs a quiet room"]
    fn the_reply_is_cancelled_out_of_the_microphone() {
        let Some(probe) = probe(8.0) else {
            panic!(
                "no audio devices: this probe needs a microphone and a speaker on the same machine"
            );
        };
        let (captured, clean) = run_probe(&probe, 6.0, |_| {});

        let heard = rms_of(settled(&captured, probe.input_rate, 2.0));
        let left = rms_of(settled(&clean, AEC_RATE, 2.0));
        let erle = 20.0 * (heard.max(1e-9) / left.max(1e-9)).log10();
        eprintln!(
            "loopback: heard {heard:.4} rms, left {left:.4} rms, {erle:.1} dB of cancellation \
             (input {} Hz, output {} Hz)",
            probe.input_rate, probe.output_rate
        );

        assert!(
            heard > 0.0005,
            "no echo reached the microphone ({heard:.5} rms): put the input and output on the \
             same device and raise the volume"
        );
        assert!(
            erle > 6.0,
            "the canceller left {erle:.1} dB of the echo it was given"
        );
    }

    #[test]
    #[ignore = "needs someone to talk over the reply while it plays"]
    fn speaking_over_the_reply_cuts_it() {
        let Some(probe) = probe(12.0) else {
            panic!(
                "no audio devices: this probe needs a microphone and a speaker on the same machine"
            );
        };
        let vad_path = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join(VAD_MODEL_RELATIVE);
        assert!(
            vad_path.is_file(),
            "no VAD model: run src-tauri/scripts/provide-whisper-model.sh"
        );
        let mut vad = WhisperVadContext::new(
            &vad_path.to_string_lossy(),
            WhisperVadContextParams::default(),
        )
        .expect("the provisioned voice-activity model");
        let mut hold = GateHold::new();
        let mut cut_in = false;
        let mut false_cuts = 0_usize;
        let mut ticks = 0_usize;

        eprintln!("probe: the reply is playing. Speak now.");
        run_probe(&probe, 8.0, |clean| {
            ticks += 1;
            let energy = frame_rms(
                &clean[clean
                    .len()
                    .saturating_sub((AEC_RATE * GATE_TICK_MS / 1_000) as usize)..],
            );
            let speech = vad_speech(&mut vad, clean);
            if hold.next(energy, true, speech, GATE_TICK_MS) == CaptureAction::BargeIn {
                if cut_in {
                    false_cuts += 1;
                }
                cut_in = true;
            }
        });

        assert!(
            cut_in,
            "nobody was heard over the reply in {ticks} ticks; speak while it plays"
        );
        assert_eq!(false_cuts, 0, "the gate fired more than once");
    }

    /// A session whose worker waits for the test's signal, so the slot has a
    /// real handle behind it.
    fn fake_session() -> StreamSession {
        let (signal, receiver) = mpsc::channel();
        let handle = thread::spawn(move || match receiver.recv() {
            Ok(CaptureSignal::Stop) => Ok(String::from("stopped")),
            _ => Ok(String::new()),
        });
        StreamSession { signal, handle }
    }

    /// A live session whose worker stays alive for replies and exits on the
    /// mode's stop, as the real worker does.
    fn fake_live() -> LiveSession {
        let (signal, receiver) = mpsc::channel();
        let barged = Arc::new(AtomicU64::new(0));
        let handle = thread::spawn(move || {
            while let Ok(next) = receiver.recv() {
                if matches!(next, LiveSignal::Stop | LiveSignal::Cancel) {
                    return Ok(());
                }
                // Every other signal is inside one open mode: the capture is
                // not given up for a reply or a pause.
            }
            Ok(())
        });
        LiveSession {
            signal,
            barged,
            aec_ready: Arc::new(AtomicBool::new(true)),
            level_enabled: Arc::new(AtomicBool::new(false)),
            handle,
        }
    }

    #[test]
    fn a_live_session_holds_the_microphone_until_the_mode_stops() {
        let state = DictationState::default();
        assert!(!dictation_busy(&state), "an idle state is not busy");

        publish_live(&state, fake_live());
        assert!(
            dictation_busy(&state),
            "the live capture is the mode's microphone"
        );
        // No second capture path can claim it, which is what makes one capture
        // per mode structural rather than a client habit.
        let refused = claim_microphone(&state, MicOwner::Stream).expect_err("the mode owns it");
        assert_eq!(refused.code, "decode-failed");

        let session = take_live(&state).expect("the live session is there");
        assert!(!dictation_busy(&state), "the exit frees the microphone");
        // A second stop has nothing left to close.
        assert!(take_live(&state).is_none());

        session.signal.send(LiveSignal::Stop).unwrap();
        session.handle.join().unwrap().unwrap();
    }

    #[test]
    fn a_desktop_live_decode_failure_is_a_turn_error_not_a_lost_capture() {
        let error = DictationError::new("decode-failed", "the decoder refused the window");
        let (event, payload) = live_turn_failure(&error);
        assert_eq!(event, TURN_ERROR_EVENT);
        assert_ne!(event, LIVE_ERROR_EVENT, "the capture is not lost");
        assert_eq!(payload.code, "decode-failed");
    }

    #[test]
    fn a_live_turn_boundary_resets_the_decoder_and_not_the_capture() {
        let mut window = StreamWindow::new();
        window.committed = words("hello there");
        window.previous = words("again");
        window.start = 8_000;

        begin_next_turn(&mut window);

        // The next turn decodes from a clean window...
        assert!(window.committed.is_empty());
        assert!(window.previous.is_empty());
        assert_eq!(window.start, 0);

        // ...while the session that heard the turn is still the mode's capture.
        let state = DictationState::default();
        publish_live(&state, fake_live());
        begin_next_turn(&mut window);
        assert!(
            dictation_busy(&state),
            "a final is a turn boundary, not the end of the mode"
        );
        let session = take_live(&state).expect("the live session outlived the turn");
        session.signal.send(LiveSignal::Stop).unwrap();
        session.handle.join().unwrap().unwrap();
    }

    #[test]
    fn a_reply_is_pushed_into_the_live_session_without_taking_it() {
        let state = DictationState::default();
        publish_live(&state, fake_live());

        let target = live_target(&state).expect("the live session answers");
        target.barged.store(501, Ordering::SeqCst);
        let _ = target.signal.send(LiveSignal::ReplyStarted);
        let _ = target.signal.send(LiveSignal::ReplyEnded);

        // The reply borrowed the session's signal; the microphone is still the
        // mode's and its barge-in marker still reports the moment.
        assert!(dictation_busy(&state));
        assert_eq!(target.barged.load(Ordering::SeqCst), 501);
        let session = take_live(&state).expect("still open after the reply");
        session.signal.send(LiveSignal::Stop).unwrap();
        session.handle.join().unwrap().unwrap();
    }

    #[test]
    fn a_running_session_holds_the_microphone_and_stops_once() {
        let state = DictationState::default();
        assert!(!dictation_busy(&state), "an idle state is not busy");

        publish_stream(&state, fake_session());
        assert!(
            dictation_busy(&state),
            "a published session must refuse a second start"
        );

        let session = take_stream(&state).expect("the session is there");
        assert!(!dictation_busy(&state), "taking it frees the microphone");
        // The second stop has nothing left to settle and must be a no-op.
        assert!(take_stream(&state).is_none());

        session.signal.send(CaptureSignal::Stop).unwrap();
        assert_eq!(session.handle.join().unwrap().unwrap(), "stopped");
    }

    #[test]
    fn the_microphone_has_one_owner_at_a_time() {
        let state = DictationState::default();
        assert!(!dictation_busy(&state));

        claim_microphone(&state, MicOwner::OneShot).expect("the first claim wins");
        assert!(
            dictation_busy(&state),
            "a claimed microphone refuses a second start"
        );
        let error = claim_microphone(&state, MicOwner::Stream).expect_err("the second claim loses");
        assert_eq!(error.code, "decode-failed");

        release_claim(&state);
        assert!(
            !dictation_busy(&state),
            "a released claim frees the microphone"
        );
        claim_microphone(&state, MicOwner::Stream).expect("the next claim wins");
        release_claim(&state);
    }

    #[test]
    fn a_racing_one_shot_and_stream_start_neither_block_nor_both_claim() {
        use std::sync::{Arc, Barrier};
        use std::time::Duration;

        const ROUNDS: usize = 500;
        let state = Arc::new(DictationState::default());
        let (finished, report) = mpsc::channel::<usize>();

        // The whole contention runs on its own thread so a lock inversion parks
        // it instead of hanging the test binary: the timeout below is what turns
        // that hang into a failure.
        let contender = {
            let state = Arc::clone(&state);
            thread::spawn(move || {
                let mut winners = 0;
                for _ in 0..ROUNDS {
                    // Both threads wait for each other before claiming, so the
                    // claim is contended rather than sequential...
                    let ready = Arc::new(Barrier::new(2));
                    // ...and neither releases the claim until the other has
                    // attempted, so a round has exactly one winner.
                    let hold = Arc::new(Barrier::new(2));
                    let mut handles = Vec::with_capacity(2);
                    for owner in [MicOwner::OneShot, MicOwner::Stream] {
                        let state = Arc::clone(&state);
                        let ready = Arc::clone(&ready);
                        let hold = Arc::clone(&hold);
                        handles.push(thread::spawn(move || {
                            ready.wait();
                            // Drives the seam both commands share for their
                            // whole contention: a busy pre-check that takes and
                            // releases the slots lock, then the claim. It
                            // proves the claim is exclusive under contention; it
                            // cannot see a lock inversion reintroduced inside
                            // the command bodies, which never run here.
                            let _ = dictation_busy(&state);
                            let won = claim_microphone(&state, owner).is_ok();
                            hold.wait();
                            if won {
                                release_claim(&state);
                            }
                            won
                        }));
                    }
                    for handle in handles {
                        if handle.join().expect("claim thread") {
                            winners += 1;
                        }
                    }
                }
                let _ = finished.send(winners);
            })
        };

        match report.recv_timeout(Duration::from_secs(30)) {
            Ok(winners) => assert_eq!(
                winners, ROUNDS,
                "exactly one of the two racing starts may claim the microphone"
            ),
            Err(_) => panic!("a racing claim blocked for 30 s: the claim seam is not exclusive"),
        }
        contender.join().expect("contender thread");
        assert!(!dictation_busy(&state), "every claim was released");
    }

    #[test]
    fn an_empty_hypothesis_agrees_on_nothing() {
        assert_eq!(
            commit_words(&words("hello there"), &[]),
            (Vec::<String>::new(), Vec::<String>::new())
        );
        assert_eq!(
            commit_words(&[], &[]),
            (Vec::<String>::new(), Vec::<String>::new())
        );
    }

    #[test]
    fn one_word_agreement_commits_the_word() {
        let (committed, tentative) = commit_words(&words("hello there"), &words("hello world"));
        assert_eq!(committed, words("hello"));
        assert_eq!(tentative, words("world"));
    }

    #[test]
    fn a_corrected_word_is_not_frozen_early() {
        // The first decode heard "their", the second "there". They disagree at
        // the first word, so nothing is committed and the correction stays
        // tentative.
        let (committed, tentative) = commit_words(&words("their house"), &words("there house"));
        assert!(committed.is_empty());
        assert_eq!(tentative, words("there house"));
    }

    #[test]
    fn repeated_words_agree_on_one_per_position() {
        let (committed, tentative) = commit_words(&words("the the"), &words("the the the"));
        assert_eq!(committed, words("the the"));
        assert_eq!(tentative, words("the"));
    }

    #[test]
    fn a_shorter_hypothesis_shortens_the_commit() {
        let (committed, tentative) = commit_words(&words("one two three"), &words("one two"));
        assert_eq!(committed, words("one two"));
        assert!(tentative.is_empty());
    }

    #[test]
    fn the_final_tail_drops_the_words_the_overlap_repeats() {
        let merged = merge_final_tail(&words("remind me to"), words("me to call Sam"));
        assert_eq!(merged, words("remind me to call Sam"));
    }

    #[test]
    fn a_final_tail_without_overlap_is_appended_whole() {
        let merged = merge_final_tail(&words("remind me"), words("to call Sam"));
        assert_eq!(merged, words("remind me to call Sam"));
    }

    #[test]
    fn the_overlap_repeat_is_measured_from_the_head_of_the_window() {
        assert_eq!(
            overlap_repeat(&words("remind me to"), &words("me to call Sam")),
            2
        );
        assert_eq!(
            overlap_repeat(&words("remind me"), &words("to call Sam")),
            0
        );
        // Nothing committed yet cannot repeat.
        assert_eq!(overlap_repeat(&[], &words("hello")), 0);
    }

    #[test]
    fn a_long_live_turn_is_capped_at_the_same_slice_for_local_decode() {
        let mut resampler = IncrementalResampler::new(TARGET_RATE);
        let chunk = vec![0.1_f32; TARGET_RATE as usize * 5];
        for _ in 0..25 {
            resampler.push(&chunk);
            assert!(
                resampler.samples().len() <= super::MAX_TURN_SAMPLES,
                "retained audio never grows past the cap"
            );
        }
        assert_eq!(resampler.samples().len(), super::MAX_TURN_SAMPLES);
        assert!(resampler.is_full());
        let finished = resampler.finish();
        assert_eq!(
            finished.len(),
            TARGET_RATE as usize * super::MAX_SECONDS as usize,
            "100 s of speech settles as the 60 s cap"
        );
        let mut seen = 0;
        let text = super::local_turn_words(&mut |slice: &[f32]| {
            seen = slice.len();
            Ok("local words".to_string())
        }, &finished)
        .expect("the local decoder reads the bounded slice");
        assert_eq!(seen, super::MAX_TURN_SAMPLES);
        assert_eq!(text, words("local words"));
    }
}
