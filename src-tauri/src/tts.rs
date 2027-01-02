//! Read-aloud for the native shells.
//!
//! The output half of voice. Desktop bundles Kokoro-82M and speaks with it in
//! Cottage's own ONNX Runtime session; a phone ships no voice at all and speaks
//! only through the sealed model service. The PCM is played through `cpal`
//! either way, and the app holds the audio: the platform synthesiser never did.
//!
//! Nothing on the desktop path opens a socket unless the reader chose the cloud
//! voice. The model, the voice embeddings, the phoneme tokens and the
//! word-to-phoneme lexicon are the files the desktop bundle carries, each
//! verified against the hash pinned in `scripts/provide-kokoro-model.sh` before
//! the weights are loaded. The two licence texts are shipped beside them but
//! never read, so they are not checked here. A build without the voice refuses
//! the control and says why.
//!
//! # The two voices
//!
//! On desktop the bundled engine is what speaks unless the reader asks
//! otherwise, and it is the fallback in every case. A reader who chooses the
//! cloud voice has that reply spoken by the sealed model service instead: one
//! sentence per request, through the proxy and the pinned router the chat path
//! already uses (see [`cloud`]). The sentence audio arrives as a whole WAV and is
//! decoded in memory; the reply text has already left the device for inference,
//! so the audio coming back is not a new disclosure — it is the same turn,
//! spoken.
//!
//! On a phone there is only the second voice. The APK carries no speech
//! weights, so the bundle cannot be a fallback there: a reply the service
//! cannot speak reports the reason and stops, rather than going silent through
//! a voice model that is not in the archive. See `docs/voice.md`.
//!
//! The choice is fixed for a reply when the command resolves it
//! ([`ReplyVoice`]), so a reply never changes voice between sentences.
//!
//! # Where the files live
//!
//! Desktop reads them from the resource directory. The same four files were once
//! carried inside the APK; they are not any more, and an Android build has no
//! [`VoiceSource::Assets`] to open.

//!
//! # Threads
//!
//! The reply thread is not the UI thread, and neither is any audio thread:
//!
//! - the command thread, which owns the job slot and can silence the device
//!   without waiting for the worker. The one device open has its own lock, so
//!   even that cannot hold a stop up;
//! - one full-core session for the first segment of a reply, and a pool of
//!   look-ahead workers behind it, up to [`POOL_WIDTH`] sessions in total and no
//!   more than the machine has cores, each over the same verified weights. The
//!   workers synthesise later segments ahead of playback into a bounded queue,
//!   so a short clause no longer has to outrun the one before it; the reply
//!   thread queues each finished segment in reply order. The first segment is
//!   never given to the pool: its sessions divide the cores, and the first word
//!   is what the listener is waiting for;
//! - a state monitor, which names the segment the device has actually reached
//!   rather than the furthest one queued;
//! - the audio thread, which owns the `cpal::Stream` and rebuilds it on the
//!   default device when the route is lost. `cpal::Stream` is not `Send` on
//!   every backend, so it is created and dropped on the one thread that also
//!   runs its callback.
//!
//! # The audio callback
//!
//! The callback runs on a real-time thread, so it takes no lock and allocates
//! nothing. Frames arrive through [`Ring`]: storage sized once, a frame stored
//! as its bit pattern in an `AtomicU32`, and indices as atomics. The worker is
//! the only producer and the callback the only consumer.
//!
//! # Failure
//!
//! A stream that dies (headphones unplugged, a USB interface removed, an
//! output device disconnected) either reports an error, which the callback
//! turns into a fault, or silently stops calling back, which the worker notices
//! as a lack of progress. The reply keeps its ring dead while it reopens the
//! default output device once, then commits the reopen and resumes the queued
//! frames. A timeout or failed reopen retires the reply's epoch and revokes its
//! stream lease, so a stream that finishes late stays muted; if the device is
//! gone again, the reply ends with an error rather than a promise that never
//! settles.
//!
//! # State
//!
//! One document has one voice. A second `speech_speak` cancels the first before
//! it starts, and a second `speech_open` cancels a previous streaming reply
//! before it starts. A `speech_open` that arrives while a batch job — a
//! thinking filler — is still audible keeps that filler on the ring while the
//! reply opens and synthesises; the reply takes the job slot and ring write
//! epoch as its first audio frame is about to be queued, while any queued
//! filler tail plays out ahead of the reply frames. `speech_stop` cancels
//! everything present, audible or pending, or
//! does nothing at all. Every transition bumps a generation number, which is
//! also the ring's write epoch: a segment that finishes after a stop cannot
//! write into the ring, resume the reply, or announce itself.
//!
//! A stream is addressed by the generation `speech_open` returned. A push or a
//! close that names a retired stream writes nothing, so a late segment from one
//! reply can never enter the next one, whichever order the two arrive in.
//!
//! # Latency
//!
//! The model is not a streaming one: a segment is synthesised whole and then
//! played, so the first frame of a reply arrives one segment's synthesis after
//! the command. Measured by `examples/kokoro-bench.rs` on this Mac (Apple M4),
//! the bundled fp32 model synthesised the benchmark sentence in 606-637 ms
//! (real-time factor 0.25-0.26); the earlier int8 export of the same weights
//! took 1191-1267 ms (0.49-0.52). That is still outside the 400 ms first-frame
//! budget the voice was briefed against, which the product owner waived; the
//! measurement tables in that harness are the record.
//!
//! A reply job is [`speech_open`] once and fed segments as the reply streams,
//! so the pause a listener used to hear between sentences is gone: the first
//! segment is synthesised on a session with every core, and the look-ahead
//! sessions fill the ring behind it while that audio plays. Measured on the same
//! Mac, `--stream` put the first word at the same 266-320 ms as one full-core
//! session and held the largest gap between sentences under one drain poll,
//! against 266-1500 ms of silence per sentence boundary when every sentence
//! paid its own cold start. See the tables in that harness.
//!
//! The pool divides the machine's cores between its sessions, so one pool
//! session synthesises slower than a lone full-core session. That is why the
//! first segment does not use it: a 7-character clause measured 320 ms on one
//! full-core session and 741 ms on a three-thread pool session, while a
//! six-segment reply was ready in 2.7-3.2 s instead of 4.0-5.3 s. Every measured
//! segment ran faster than its own audio (real-time factor 0.22-0.35), so the
//! one-ahead rule did not leave the ring empty on this machine; the pool is what
//! buys headroom for a slower one.
//!
//! # Echo cancellation
//!
//! The callback copies every frame it hands to the device into a
//! [`SampleTap`] before the channel split: the exact samples, in order, at the
//! device's rate. The interruptible capture path in `crate::dictation` reads
//! them and subtracts what the app is playing from what the microphone hears,
//! so the user can talk over a reply. Nothing is written to disk and nothing
//! leaves the process. See `src-tauri/src/aec.rs` and `docs/voice-input.md`.

// The phone builds no local voice, so the bundled engine's constants, pool and
// session types are compiled for desktop and tests and unreachable on Android.
// They stay because the desktop still runs them, and each one carries its own
// `cfg_attr(target_os = "android", allow(dead_code))` so a phone-only item that
// goes dead is not hidden by a module-wide switch.
use std::collections::{BTreeMap, HashMap};
// The file-backed source is desktop-only in a shipped build, and stays compiled
// for the tests that build a directory of their own.
#[cfg(any(desktop, test))]
use std::fs::File;
#[cfg(any(desktop, test))]
use std::io::Read;
#[cfg(any(desktop, test))]
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, AtomicUsize, Ordering};
use std::sync::mpsc::{self, RecvTimeoutError};
use std::sync::{Arc, Condvar, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use cpal::traits::{DeviceTrait, HostTrait, StreamTrait};
use cpal::Sample;
use serde::Serialize;
#[cfg(any(desktop, test))]
use sha2::{Digest, Sha256};
use tauri::{AppHandle, Emitter, Manager, State};

use crate::agent::provider::{
    configured_proxy_url, resolve_sealed_endpoint, AuthTokenSource, NoSealedService,
};
use crate::sample_tap::SampleTap;

/// The sealed voice, beside the bundle. One module because the choice is one
/// choice: the pool here decides which engine speaks a sentence, and that module
/// knows how to ask the service and how to fall back.
pub(crate) mod cloud;

/// Where the bundle puts the voice, relative to the resource directory.
#[cfg_attr(target_os = "android", allow(dead_code))]
const MODEL_DIR_RELATIVE: &str = "models/kokoro";

#[cfg_attr(target_os = "android", allow(dead_code))]
const MODEL_FILE: &str = "model.onnx";
const VOICES_FILE: &str = "voices.bin";
const TOKENS_FILE: &str = "tokens.txt";
const LEXICON_FILE: &str = "lexicon-us-en.txt";

/// The hashes from `scripts/provide-kokoro-model.sh`. Duplicated deliberately:
/// the build verifies the files it copies, and the app verifies the files it
/// loads. The two licence texts are pinned there too, but nothing reads them at
/// run time, so they are not checked here.
#[cfg_attr(target_os = "android", allow(dead_code))]
const PINNED: [(&str, &str); 4] = [
    (
        MODEL_FILE,
        "b40f62b166ac8164b0627ef48a0b358eda0985e272fb03ef5252e7206305da11",
    ),
    (
        VOICES_FILE,
        "1c5a5b983d3d50d8586d437a51f3faa2da7919ce76a013c081e65671a3447c29",
    ),
    (
        TOKENS_FILE,
        "6ebb6bb288f20f3ae8d004d3c2ca27697da27c037d75e81a60e2a6a663f95425",
    ),
    (
        LEXICON_FILE,
        "7daaab53a181be9885b853a8582bf1838186317e5dadacbcef9c426d6fa0da14",
    ),
];

/// Kokoro's own output rate. The model card pins it; the session has no opinion.
const MODEL_RATE: u32 = 24_000;

/// One style row per token count, 256 floats wide, up to 510 rows per speaker.
const STYLE_WIDTH: usize = 256;
const STYLE_ROWS: usize = 510;

/// The voice used when nobody asks for one: `af_heart`, the preset Kokoro's
/// model card leads with and the default this product ships. The release ships
/// its embeddings without a name table, so the row order is the only identifier
/// the file itself carries.
pub const DEFAULT_SPEAKER: usize = 3;

/// The word a warm-up synthesises. It is never played: its only job is to make
/// the sessions load and the first inference happen before a reply needs them.
#[cfg_attr(target_os = "android", allow(dead_code))]
const PREWARM_TEXT: &str = "Ready.";

/// The preset names, in the order the shipped `voices.bin` stores them.
///
/// Proven from the release, not recalled. `scripts/provide-kokoro-model.sh`
/// pins `csukuangfj/kokoro-multi-lang-v1_0` at revision
/// `f7b96bb6bef5c5da4d3aa4f4e0498fbbf62dc78b`, the sherpa-onnx fp32 export of
/// Kokoro v1.0. That export builds `voices.bin` from an explicit
/// `id2speaker` table in
/// `scripts/kokoro/v1.0/generate_voices_bin.py` at sherpa-onnx commit
/// `edd126edb552001356bbf2000ed73a18ef5da9b0`:
///
/// <https://github.com/k2-fsa/sherpa-onnx/blob/edd126edb552001356bbf2000ed73a18ef5da9b0/scripts/kokoro/v1.0/generate_voices_bin.py>
///
/// The script writes one speaker's 510 x 256 float32 rows per entry, in that
/// dictionary's order, so index 0 through 53 below are exactly its keys. The
/// pinned `voices.bin` is 28,200,960 bytes — 54 x 510 x 256 x 4 — so one name
/// covers every row, and the table is contiguous from zero.
const VOICES: [&str; 54] = [
    "af_alloy",
    "af_aoede",
    "af_bella",
    "af_heart",
    "af_jessica",
    "af_kore",
    "af_nicole",
    "af_nova",
    "af_river",
    "af_sarah",
    "af_sky",
    "am_adam",
    "am_echo",
    "am_eric",
    "am_fenrir",
    "am_liam",
    "am_michael",
    "am_onyx",
    "am_puck",
    "am_santa",
    "bf_alice",
    "bf_emma",
    "bf_isabella",
    "bf_lily",
    "bm_daniel",
    "bm_fable",
    "bm_george",
    "bm_lewis",
    "ef_dora",
    "em_alex",
    "ff_siwis",
    "hf_alpha",
    "hf_beta",
    "hm_omega",
    "hm_psi",
    "if_sara",
    "im_nicola",
    "jf_alpha",
    "jf_gongitsune",
    "jf_nezumi",
    "jf_tebukuro",
    "jm_kumo",
    "pf_dora",
    "pm_alex",
    "pm_santa",
    "zf_xiaobei",
    "zf_xiaoni",
    "zf_xiaoxiao",
    "zf_xiaoyi",
    "zm_yunjian",
    "zm_yunxi",
    "zm_yunxia",
    "zm_yunyang",
    "em_santa",
];

/// The presets the picker offers, in the order it shows them.
///
/// The table above is the full bundle and stays internal: it is a fact about
/// `voices.bin`, not a menu. This is the product's shortlist, and it is the only
/// part of the table `speech_available` reports.
///
/// Only the English presets belong here. The bundle ships one text front end,
/// `lexicon-us-en.txt`, so a Japanese, Chinese, Spanish or Hindi preset cannot
/// read the replies this build hands it. The English presets number 28; this
/// shortlist is the eight the product chose from them for range and clarity
/// (four women, four men), led by the default. A different eight needs no new
/// bundle: edit this list and every name still resolves against [`VOICES`].
///
/// Every name must exist in [`VOICES`]: [`CURATED_SPEAKERS`] resolves this list
/// at build time and a missing name fails the build, so a typo can never become
/// a picker entry that silently does nothing.
pub const CURATED_VOICE_NAMES: [&str; 8] = [
    "af_heart",
    "af_bella",
    "af_nova",
    "af_sarah",
    "am_michael",
    "am_fenrir",
    "bm_george",
    "bf_emma",
];

/// The index each curated name resolves to. Const-evaluated, so a name that is
/// not in [`VOICES`] is a compile error rather than a silent drop at run time.
const CURATED_SPEAKERS: [usize; CURATED_VOICE_NAMES.len()] = [
    preset_index(CURATED_VOICE_NAMES[0]),
    preset_index(CURATED_VOICE_NAMES[1]),
    preset_index(CURATED_VOICE_NAMES[2]),
    preset_index(CURATED_VOICE_NAMES[3]),
    preset_index(CURATED_VOICE_NAMES[4]),
    preset_index(CURATED_VOICE_NAMES[5]),
    preset_index(CURATED_VOICE_NAMES[6]),
    preset_index(CURATED_VOICE_NAMES[7]),
];

/// The index of one preset name in [`VOICES`], for use in a const context.
const fn preset_index(name: &str) -> usize {
    let wanted = name.as_bytes();
    let mut index = 0;
    while index < VOICES.len() {
        let candidate = VOICES[index].as_bytes();
        if candidate.len() == wanted.len() {
            let mut byte = 0;
            let mut same = true;
            while byte < candidate.len() {
                if candidate[byte] != wanted[byte] {
                    same = false;
                    break;
                }
                byte += 1;
            }
            if same {
                return index;
            }
        }
        index += 1;
    }
    panic!("CURATED_VOICE_NAMES holds a preset the bundled voices.bin does not name")
}

/// One named voice, as the front end reads it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct SpeechVoice {
    /// The index `speech_speak` takes.
    pub index: usize,
    pub name: &'static str,
}

/// The voice the sealed service speaks in. A phone's APK carries no voice
/// model, so
/// this is the only voice it has.
const SERVICE_VOICE_NAME: &str = "Service voice";

/// The index a phone's one voice takes. Index 0 is what `speech_speak` accepts
/// there; every preset index belongs to a bundle a phone does not carry.
const SERVICE_VOICE_INDEX: usize = 0;

/// The platform this build speaks on. Everything that differs per platform is
/// decided by matching on this value, and the match is the only thing a test
/// cannot hand a literal to: the tests below drive both arms on any host, so a
/// rule that collapses back into one shape fails on the machine that runs them.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Platform {
    Desktop,
    Phone,
}

/// The platform this binary was built for. The one place the compile target is
/// read for speech; every rule below takes the value instead of asking again.
fn current_platform() -> Platform {
    if cfg!(target_os = "android") {
        Platform::Phone
    } else {
        Platform::Desktop
    }
}

/// The voices a build reports, given the platform it speaks on.
///
/// A phone's `speech_available` used to return the eight desktop presets, which
/// invited a client to offer a choice the phone cannot honour. It reports the
/// one service voice instead, so no client can name a preset a phone cannot
/// speak. The desktop shortlist is unchanged.
fn reported_voices_for(platform: Platform) -> Vec<SpeechVoice> {
    if platform == Platform::Phone {
        return vec![SpeechVoice {
            index: SERVICE_VOICE_INDEX,
            name: SERVICE_VOICE_NAME,
        }];
    }
    CURATED_VOICE_NAMES
        .iter()
        .zip(CURATED_SPEAKERS)
        .map(|(name, index)| SpeechVoice { index, name })
        .collect()
}

/// The speaker a reply uses when the caller names none.
///
/// The phone's one voice is the service's, so its resting choice is that voice's
/// index, not the desktop default (which is one of the eight presets).
/// The resting speaker, given the platform.
fn default_speaker_for(platform: Platform) -> usize {
    match platform {
        Platform::Phone => SERVICE_VOICE_INDEX,
        Platform::Desktop => DEFAULT_SPEAKER,
    }
}

/// Resolves the speaker for one reply. `None` is the default voice.
///
/// An index no preset backs is refused, never clamped: reading a reply in a
/// voice the caller did not choose is worse than not reading it.
fn resolve_speaker(speaker: Option<usize>) -> SpeechResult<usize> {
    resolve_speaker_for(current_platform(), speaker)
}

/// Resolves the engine for one reply: the engine that will actually speak.
fn resolve_engine(requested: Option<&str>) -> SpeechResult<VoiceEngine> {
    resolve_engine_for(current_platform(), requested)
}

/// The engine that will speak a reply, given the platform and the caller's word.
///
/// A phone ships no bundle, so the sealed service is its only engine whatever
/// the caller used; a desktop speaks the engine the caller chose. The resolved
/// value is carried by [`ReplyVoice`] so the log line names the value rather
/// than asking the platform again.
fn resolve_engine_for(platform: Platform, requested: Option<&str>) -> SpeechResult<VoiceEngine> {
    let chosen = VoiceEngine::parse(requested)?;
    Ok(match platform {
        Platform::Phone => VoiceEngine::Cloud,
        Platform::Desktop => chosen,
    })
}

/// The resolution rule, given the platform.
///
/// A phone has one voice. A preset index is refused there rather than spoken as
/// index 0, so a client that stored a preset on a desktop is told the phone does
/// not have it instead of hearing the service's voice as if it were that preset.
fn resolve_speaker_for(platform: Platform, speaker: Option<usize>) -> SpeechResult<usize> {
    if platform == Platform::Phone {
        return match speaker {
            None | Some(SERVICE_VOICE_INDEX) => Ok(SERVICE_VOICE_INDEX),
            Some(index) => Err(format!(
                "unknown-speaker: a phone has one voice; {index} is not it"
            )),
        };
    }
    let index = speaker.unwrap_or(DEFAULT_SPEAKER);
    if index < VOICES.len() {
        Ok(index)
    } else {
        Err(format!(
            "unknown-speaker: this build has {} bundled voices; {index} is not one",
            VOICES.len()
        ))
    }
}

/// Longest segment the ring is sized for, in seconds.
///
/// A reply segment is at most 240 characters (`READ_ALOUD_SEGMENT_MAX` in
/// `src/m1/voice.ts`), and the measured voice takes about 73 ms of audio per
/// character (5825 ms for the 80-character sentence in
/// `examples/kokoro-bench.rs`), so the longest segment is ~17.5 s. Rounded up
/// to 18.
const SEGMENT_SECONDS: usize = 18;

/// Segments the synthesis pool keeps ready ahead of the device.
const QUEUE_DEPTH: usize = 3;

/// Frames of playback the ring holds.
///
/// The producer fills this from the front of the reply, so the bound is what
/// lets the device run ahead of the listener without ever running dry: it holds
/// [`QUEUE_DEPTH`] whole segments, `3 × 18 s = 54 s`, so a segment is always
/// accepted without waiting for the device to finish the one before it. At
/// 48 kHz that is 2.59 M `AtomicU32` slots, 10.4 MB, sized once. A segment
/// longer than 18 s still plays: it waits for room at the device's pace instead
/// of being queued in one push.
const RING_SECONDS: usize = QUEUE_DEPTH * SEGMENT_SECONDS;

/// Sessions in the synthesis pool, before the core count caps it. One of them is
/// the full-core lead the first segment is synthesised on; the rest look ahead.
/// Each session already runs several threads, so three is enough to keep a reply
/// ahead of playback without oversubscribing the machine; a bigger pool would
/// spend its time contending rather than synthesising.
#[cfg_attr(target_os = "android", allow(dead_code))]
const POOL_WIDTH: usize = 3;

/// Look-ahead sessions behind the lead, one fewer than the pool width because
/// the lead is one of them.
#[cfg_attr(target_os = "android", allow(dead_code))]
const LOOK_AHEAD_WIDTH: usize = POOL_WIDTH - 1;

/// How often a waiting worker re-checks the ring, its reply, and the device.
const DRAIN_POLL: Duration = Duration::from_millis(5);

/// How much of the render reference the bounded ring holds. The capture loop
/// drains it every few milliseconds; a second is far more than that, and the
/// cost is one `AtomicU32` per sample.
const RENDER_TAP_SECONDS: usize = 1;

/// How long playback may make no progress before the stream is treated as gone.
/// A device that is unplugged and never calls back again is only visible as
/// silence, so this is the only evidence there is.
const STALL: Duration = Duration::from_millis(2_000);

/// The event the front end listens on.
const STATE_EVENT: &str = "speech://state";

/// The reason codes a status or a refusal may carry. The code is the contract;
/// everything after it in the error string is for the log. `unknown-speaker` is
/// a `speech_speak` refusal, not a status: it says the caller asked for a voice
/// this build does not ship.
const REASONS: [&str; 5] = [
    "model-missing",
    "model-invalid",
    "runtime-missing",
    "no-output-device",
    "unknown-speaker",
];

/// Why this build cannot speak. `reason` is the contract the front end shows;
/// the message behind it is for the log. `voices` is the curated shortlist the
/// picker offers, in show order, and it is compiled in, so it is reported
/// whether or not this build can play it.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SpeechStatus {
    pub available: bool,
    pub reason: Option<&'static str>,
    pub voices: Vec<SpeechVoice>,
    pub default_speaker: usize,
    /// Whether this shell can offer the interruptible path: it has a playback
    /// render reference for the capture gate to cancel against, and automatic
    /// barge-in is enabled on this platform. A shell without one keeps the
    /// one-way voice and says so here.
    pub interruptible: bool,
}

#[derive(Debug, Clone, Serialize)]
struct SpeechStateEvent {
    speaking: bool,
    segment: usize,
}

type SpeechResult<T> = Result<T, String>;

/// Which engine speaks a reply.
///
/// `Bundled` is the default and the fallback on desktop: it is what a build
/// without the cloud voice speaks with, and what an unpinned reader hears.
/// `Cloud` is the sealed voice, and a desktop reply that says so still has the
/// bundle behind every sentence it cannot fetch. A phone has no bundle, so
/// there `Cloud` is the only engine whatever the caller asked for.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(crate) enum VoiceEngine {
    #[default]
    Bundled,
    Cloud,
}

impl VoiceEngine {
    /// The command's word for an engine. Absent, blank and `automatic` all mean
    /// the bundle; a word this build does not know is refused rather than
    /// quietly speaking something the caller did not ask for.
    fn parse(requested: Option<&str>) -> SpeechResult<Self> {
        match requested.map(str::trim) {
            None | Some("") | Some("automatic") | Some("bundled") => Ok(Self::Bundled),
            Some("cloud") => Ok(Self::Cloud),
            Some(other) => Err(format!("unknown-engine: {other}")),
        }
    }
}

/// What one reply speaks with, resolved once when its command runs.
///
/// It is one value rather than three fields on the state so a reply cannot take
/// its voice from one command and its engine from another. The interruptible
/// path in `crate::dictation` reads the last resolved value, which is why this is
/// kept at all: it has no speaker or engine argument of its own.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct ReplyVoice {
    pub speaker: usize,
    pub engine: VoiceEngine,
    /// The proxy the webview named, or `None` for this build's configuration.
    pub proxy_url: Option<String>,
}

#[cfg(test)]
type PlaybackSource = fn() -> SpeechResult<Arc<Playback>>;

/// Whether a segment played to its end or the reply was interrupted.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum PlayOutcome {
    Played,
    Cancelled,
}

/// Whether a job was opened as a batch command (`speech_speak`) or as a
/// streaming reply (`speech_open`).
///
/// A streaming reply opened while a batch job is still audible — a thinking
/// filler — keeps that batch job playing until the reply's first audio frame
/// is ready to queue. Only a batch job is deferred behind; a streaming reply
/// replaces another streaming reply immediately.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum JobKind {
    Batch,
    Stream,
}

/// One reply in flight. Cancellation is per reply, not global: the previous job
/// is cancelled by the next one without touching a shared flag, and its
/// generation is the ring's write epoch.
struct Job {
    generation: u64,
    /// The segment being spoken, so a stop can say where it stopped.
    segment: AtomicUsize,
    cancel: AtomicBool,
    kind: JobKind,
}

impl Job {
    fn new(generation: u64) -> Self {
        Self {
            generation,
            segment: AtomicUsize::new(0),
            cancel: AtomicBool::new(false),
            kind: JobKind::Batch,
        }
    }

    fn new_stream(generation: u64) -> Self {
        Self {
            kind: JobKind::Stream,
            ..Self::new(generation)
        }
    }

    fn cancelled(&self) -> bool {
        self.cancel.load(Ordering::SeqCst)
    }
}

/// Where the four pinned files come from.
///
/// Desktop keeps them as files in the resource directory and the session opens
/// the weights by path. A phone has no such source any more: the APK carries no
/// voice, so nothing on Android builds a `VoiceSource`, and every reply there
/// goes to the sealed service.
pub(crate) enum VoiceSource {
    /// A directory of files beside the app (desktop, and `tauri dev`).
    #[cfg(any(desktop, test))]
    Directory(PathBuf),
}

impl VoiceSource {
    /// Every file the engine opens, checked against its pinned hash.
    #[cfg_attr(target_os = "android", allow(dead_code))]
    fn verify(&self) -> SpeechResult<()> {
        match self {
            #[cfg(any(desktop, test))]
            Self::Directory(directory) => verify_files(directory, &PINNED),
            #[cfg(target_os = "android")]
            _ => unreachable!("a phone has no bundled voice to verify"),
        }
    }

    /// The session over the weights this source holds.
    #[cfg_attr(target_os = "android", allow(unused_variables))]
    fn session(&self, threads: usize) -> SpeechResult<ort::session::Session> {
        match self {
            #[cfg(any(desktop, test))]
            Self::Directory(directory) => {
                let builder = ort::session::Session::builder()
                    .map_err(|error| {
                        format!("runtime-missing: cannot build a voice session: {error}")
                    })?
                    .with_intra_threads(threads)
                    .map_err(|error| {
                        format!("runtime-missing: cannot size the session: {error}")
                    })?;
                builder
                    .commit_from_file(directory.join(MODEL_FILE))
                    .map_err(|error| format!("model-invalid: cannot load {MODEL_FILE}: {error}"))
            }
            #[cfg(target_os = "android")]
            _ => unreachable!("a phone has no bundled voice to load"),
        }
    }

    fn read(&self, file: &str) -> SpeechResult<Vec<u8>> {
        match self {
            #[cfg(any(desktop, test))]
            Self::Directory(directory) => std::fs::read(directory.join(file))
                .map_err(|error| format!("model-invalid: cannot read {file}: {error}")),
            #[cfg(target_os = "android")]
            _ => {
                let _ = file;
                Err("model-missing: a phone has no bundled voice".to_string())
            }
        }
    }

    fn read_to_string(&self, file: &str) -> SpeechResult<String> {
        let bytes = self.read(file)?;
        String::from_utf8(bytes)
            .map_err(|error| format!("model-invalid: cannot read {file}: {error}"))
    }
}

struct Engine {
    session: ort::session::Session,
    front_end: FrontEnd,
    voices: Vec<f32>,
}

impl Engine {
    /// Loads the weights beside the verified tokens and lexicon. One instance
    /// per pool worker: the session owns roughly 326 MB of fp32 weights, so a
    /// reply uses `POOL_WIDTH` of them over the same verified bundle rather
    /// than re-decoding the file per reply.
    ///
    /// `threads` is this session's own intra-op thread count. A pool divides
    /// the machine's cores between its sessions; one session takes them all.
    fn load(source: &VoiceSource, threads: usize) -> SpeechResult<Self> {
        crate::onnxruntime::ensure_initialized()
            .map_err(|error| format!("runtime-missing: {error}"))?;
        // Measured in `examples/kokoro-bench.rs`: the session is compute-bound,
        // and its own threads are what keep it ahead of playback. A pool
        // divides the cores between its sessions, so `threads` is smaller than
        // the core count; a single session takes them all and more than that
        // only adds contention.
        let session = source.session(threads)?;

        let bytes = source.read(VOICES_FILE)?;
        let voices: Vec<f32> = bytes
            .as_chunks::<4>()
            .0
            .iter()
            .map(|word| f32::from_le_bytes(*word))
            .collect();
        if voices.len() < STYLE_ROWS * STYLE_WIDTH {
            return Err(format!(
                "model-invalid: {VOICES_FILE} holds {} floats, fewer than one speaker's rows",
                voices.len()
            ));
        }

        Ok(Self {
            session,
            front_end: FrontEnd::load(source)?,
            voices,
        })
    }

    /// Mono f32 at [`MODEL_RATE`]. The model is not a streaming one, so this
    /// returns a whole segment at a time. `speaker` is a resolved index into
    /// [`VOICES`], and one reply keeps the same one for every segment.
    fn synthesize(&mut self, text: &str, speaker: usize) -> SpeechResult<Vec<f32>> {
        let ids = self.front_end.ids(text);
        if ids.len() <= 2 {
            // Nothing but the pad tokens: there was no speakable text.
            return Ok(Vec::new());
        }

        let (length, row) = (ids.len() as i64, ids.len().min(STYLE_ROWS - 1));
        let style_offset = (speaker * STYLE_ROWS + row) * STYLE_WIDTH;
        let style = self.voices[style_offset..style_offset + STYLE_WIDTH].to_vec();

        let tokens = ort::value::Tensor::from_array(([1_i64, length], ids))
            .map_err(|error| format!("runtime-missing: cannot build the token tensor: {error}"))?;
        let style = ort::value::Tensor::from_array(([1_i64, STYLE_WIDTH as i64], style))
            .map_err(|error| format!("runtime-missing: cannot build the style tensor: {error}"))?;
        let speed = ort::value::Tensor::from_array(([1_i64], vec![1.0_f32]))
            .map_err(|error| format!("runtime-missing: cannot build the speed tensor: {error}"))?;

        let outputs = self
            .session
            .run(ort::inputs! [
                "tokens" => tokens,
                "style" => style,
                "speed" => speed,
            ])
            .map_err(|error| {
                format!("runtime-missing: the voice model refused the run: {error}")
            })?;
        let (_, samples) = outputs[0]
            .try_extract_tensor::<f32>()
            .map_err(|error| format!("runtime-missing: cannot read the audio tensor: {error}"))?;

        Ok(samples.to_vec())
    }
}

/// The synthesis side of a reply: a fixed set of sessions over the same
/// verified weights, one per worker.
///
/// Split from [`Engine`] so the queue can be tested without a model: the test
/// pool answers with PCM it made up, and the ordering, the depth and the stop
/// rules are asserted against the same code the real pool drives.
trait SynthesisPool: Send + Sync {
    /// Look-ahead workers that may synthesise at the same time. The first
    /// segment of a reply does not use one of these; it has its own session.
    fn width(&self) -> usize;

    /// Synthesises one segment on `worker`. A worker index is never used by two
    /// threads at once, so the session behind it needs no queue of its own.
    fn synthesize(&self, worker: usize, text: &str, speaker: usize) -> SpeechResult<Vec<f32>>;

    /// Synthesises the first segment of a reply, on the session that has every
    /// core. The first word is what the listener waits for, and dividing the
    /// cores between look-ahead sessions makes one of them slower than a lone
    /// full-core session, so the lead is never handed to the pool.
    fn synthesize_lead(&self, text: &str, speaker: usize) -> SpeechResult<Vec<f32>> {
        self.synthesize(0, text, speaker)
    }

    /// Synthesises the first segment, handing PCM pieces to `emit` as they
    /// become ready. A pool that can only answer whole emits its clip once;
    /// the cloud voice emits each decoded WAV chunk so playback starts before
    /// the sentence's body has finished arriving.
    fn synthesize_lead_streaming(
        &self,
        text: &str,
        speaker: usize,
        emit: &mut dyn FnMut(Vec<f32>) -> SpeechResult<()>,
    ) -> SpeechResult<()> {
        let pcm = self.synthesize_lead(text, speaker)?;
        if !pcm.is_empty() {
            emit(pcm)?;
        }
        Ok(())
    }

    /// Whether a segment may be started as soon as the segment before it is
    /// queued, rather than only once the one before it is audible.
    ///
    /// The bundle runs slower than real time on a slow machine, so it is
    /// started as far ahead as [`QUEUE_DEPTH`] holds, and the queue absorbs a
    /// segment that outlasts the one before it. A cloud sentence is a network
    /// request that has to be paid for once per sentence either way: it is
    /// started once the sentence before it is queued, at most one sentence
    /// ahead of playback. That keeps the first request fast, keeps playback in
    /// order, and stops the ring running dry while the next sentence arrives.
    fn one_sentence_ahead(&self) -> bool {
        false
    }
}

/// The full-core session for the first segment, and one `ort::Session` per
/// look-ahead worker, all over the same verified bundle.
///
/// Sessions are loaded on first use, so the first reply pays one segment's
/// latency rather than every load before its first frame, and a reply that
/// never fills the pool never pays for the idle sessions.
struct EnginePool {
    source: Arc<VoiceSource>,
    /// Intra-op threads each look-ahead session gets. The machine's cores are
    /// divided between the sessions so the pool does not oversubscribe them.
    threads: usize,
    /// Every core, for the first segment.
    lead_threads: usize,
    /// The first segment's session, loaded on first use.
    lead: Mutex<Option<Engine>>,
    /// The look-ahead sessions, loaded on first use.
    sessions: Vec<Mutex<Option<Engine>>>,
}

impl EnginePool {
    #[cfg_attr(target_os = "android", allow(dead_code))]
    fn new(source: Arc<VoiceSource>) -> Self {
        let cores = std::thread::available_parallelism()
            .map(|count| count.get())
            .unwrap_or(4);
        // The lead takes one of the pool's sessions, so the look-ahead width is
        // one less on desktop and one on Android (see [`LOOK_AHEAD_WIDTH`]).
        let width = LOOK_AHEAD_WIDTH;
        Self {
            source,
            threads: (cores / width).max(1),
            lead_threads: cores,
            lead: Mutex::new(None),
            sessions: (0..width).map(|_| Mutex::new(None)).collect(),
        }
    }
}

impl SynthesisPool for EnginePool {
    fn width(&self) -> usize {
        self.sessions.len()
    }

    fn synthesize(&self, worker: usize, text: &str, speaker: usize) -> SpeechResult<Vec<f32>> {
        let mut slot = self.sessions[worker]
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        if slot.is_none() {
            *slot = Some(Engine::load(&self.source, self.threads)?);
        }
        let started = Instant::now();
        let pcm = slot
            .as_mut()
            .expect("the engine was just loaded")
            .synthesize(text, speaker)?;
        log_synthesis(started, self.threads, &pcm, "look-ahead");
        Ok(pcm)
    }

    fn synthesize_lead(&self, text: &str, speaker: usize) -> SpeechResult<Vec<f32>> {
        let mut slot = self.lead.lock().unwrap_or_else(|error| error.into_inner());
        if slot.is_none() {
            *slot = Some(Engine::load(&self.source, self.lead_threads)?);
        }
        let started = Instant::now();
        let pcm = slot
            .as_mut()
            .expect("the engine was just loaded")
            .synthesize(text, speaker)?;
        log_synthesis(started, self.lead_threads, &pcm, "lead");
        Ok(pcm)
    }
}

/// One synthesis run's line, timed against the audio it produced.
///
/// The real-time factor is the only number that says whether synthesis keeps
/// ahead of playback on a phone, and it is the number a segment's silence
/// divides into: a run at 2.0 needs two seconds to make one second of sound.
/// The lead and the look-ahead sessions run at different widths, so the line
/// names the role and the thread count. Nothing else logs per segment.
fn synthesis_log_line(role: &str, elapsed_ms: u128, audio_ms: u128, threads: usize) -> String {
    format!(
        "Read-aloud synthesis ({role}): {elapsed_ms} ms for {audio_ms} ms of audio at {threads} thread(s)"
    )
}

fn log_synthesis(started: Instant, threads: usize, pcm: &[f32], role: &str) {
    let elapsed = started.elapsed().as_millis();
    let audio = pcm.len() as u128 * 1000 / u128::from(MODEL_RATE);
    log::info!("{}", synthesis_log_line(role, elapsed, audio, threads));
}

/// The longest token the compound scan considers. A longer token is not a word
/// anyone pastes by accident, and splitting it is not worth the work.
const COMPOUND_MAX_LETTERS: usize = 32;

/// The longest first half the compound scan tries.
const COMPOUND_MAX_PREFIX: usize = 16;

/// The number of splits the compound scan tries at most.
const COMPOUND_MAX_ATTEMPTS: usize = 16;

/// Kokoro's phoneme vocabulary and its word-to-phoneme table.
///
/// A table lookup first: the release ships the pronunciations, and a table
/// cannot pull in a GPL engine. Apostrophe variants are folded to the ASCII
/// apostrophe before the lookup, because the lexicon spells `don't` and `it's`
/// with that one.
///
/// A missed word then takes a fixed order of steps, each of which can only run
/// after the whole-word lookup has missed, so an entry is never shadowed:
/// [`Self::contraction`] splits an apostrophe word into a base and a tail,
/// [`Self::morphology`] resolves a regular inflection from its base,
/// [`Self::compound`] joins two lexicon words, a numeral, a time, a range, a
/// date or an amount of money is said as its words,
/// and [`Self::acronym`] spells an initialism. Anything left is approximated by
/// the letter-to-sound rules in [`Self::rules`]. Spelling a word out one letter
/// at a time is reserved for the acronym step; a word outside the lexicon is
/// pronounced, never spelled.
struct FrontEnd {
    tokens: HashMap<String, i64>,
    lexicon: HashMap<String, Vec<String>>,
}

impl FrontEnd {
    fn load(source: &VoiceSource) -> SpeechResult<Self> {
        let tokens = source.read_to_string(TOKENS_FILE)?;
        let tokens: HashMap<String, i64> = tokens
            .lines()
            .filter_map(|line| {
                let (token, id) = line.rsplit_once(' ')?;
                Some((token.to_owned(), id.parse().ok()?))
            })
            .collect();
        if !tokens.contains_key(" ") {
            return Err(format!("model-invalid: {TOKENS_FILE} has no space token"));
        }

        let lexicon = source.read_to_string(LEXICON_FILE)?;
        let lexicon: HashMap<String, Vec<String>> = lexicon
            .lines()
            .filter_map(|line| {
                let mut parts = line.split(' ');
                let word = parts.next()?.to_lowercase();
                let phonemes: Vec<String> = parts.map(str::to_owned).collect();
                (!phonemes.is_empty()).then_some((word, phonemes))
            })
            .collect();

        let front_end = Self { tokens, lexicon };
        if !front_end.rules_are_known() {
            return Err(format!(
                "model-invalid: {TOKENS_FILE} is missing a letter-to-sound phoneme"
            ));
        }
        Ok(front_end)
    }

    /// Whether the token table carries every phoneme a rule can emit. Loading
    /// refuses a table that does not, so a rule can never silently drop a sound.
    fn rules_are_known(&self) -> bool {
        rule_inventory()
            .iter()
            .all(|phoneme| self.tokens.contains_key(*phoneme))
    }

    /// The phonemes for one cleaned token.
    ///
    /// The whole-word lookup runs first, then contractions and inflections, so
    /// an existing entry can never be shadowed. A word still unresolved takes
    /// the first step that resolves: a two-word compound, a number, a mixed
    /// token, a deliberate acronym, and finally the letter-to-sound rules. Only
    /// the acronym step spells letters, and only for an all-caps token of two
    /// to five letters that the lexicon does not hold.
    fn pronounce(&self, original: &str) -> Vec<Vec<String>> {
        let word = original.to_lowercase();
        if let Some(phonemes) = self.entry(&word) {
            return vec![phonemes];
        }
        if let Some(phonemes) = self.compound(&word) {
            return vec![phonemes];
        }
        if word.chars().any(|character| character.is_ascii_digit()) {
            if let Some(words) = number_words(&word) {
                let words: Vec<Vec<String>> = words
                    .iter()
                    .map(|word| self.entry(word).unwrap_or_else(|| self.rules(word)))
                    .filter(|phonemes| !phonemes.is_empty())
                    .collect();
                if !words.is_empty() {
                    return words;
                }
            }
            // A letter-bearing token is never a numeric shape: `M1` and
            // `1Password` keep their letters and read the digits as numbers.
            if word
                .chars()
                .any(|character| character.is_ascii_alphabetic())
            {
                let mixed = self.mixed(original);
                if !mixed.is_empty() {
                    return mixed;
                }
            }
        }
        if let Some(phonemes) = self.acronym(original) {
            return vec![phonemes];
        }
        vec![self.rules(&word)]
    }

    /// The phonemes for a token that mixes letters and digits: `M1` is the
    /// letter then "one", `MP3` spells "M P" then says "three", `1Password`
    /// says "one password" and `sha256` says "sha two hundred fifty six".
    ///
    /// The token is split into runs of letters and runs of digits with the
    /// separators a number may hold. A letter run keeps the readings `pronounce`
    /// uses for a whole token; a digit run keeps the numeric readings. No run is
    /// dropped, so a letter can never disappear because a digit sits beside it.
    fn mixed(&self, original: &str) -> Vec<Vec<String>> {
        let mut words = Vec::new();
        let mut run = String::new();
        let mut digits = false;
        for character in original.chars() {
            let digit = character.is_ascii_digit()
                || matches!(character, '.' | ':' | '-' | '/' | '%' | '$' | ',');
            if !digit && !character.is_ascii_alphabetic() {
                continue;
            }
            if !run.is_empty() && digit != digits {
                self.push_mixed(&mut words, &run, digits);
                run.clear();
            }
            digits = digit;
            run.push(character);
        }
        if !run.is_empty() {
            self.push_mixed(&mut words, &run, digits);
        }
        words
    }

    /// Appends the phonemes for one run of a mixed token. A digit run reads as
    /// its number words, each still a separate spoken word; a letter run reads
    /// as a word, a compound, an acronym or the rules, in the same order
    /// `pronounce` tries them.
    fn push_mixed(&self, words: &mut Vec<Vec<String>>, run: &str, digits: bool) {
        if digits {
            let Some(words_for_run) = number_words(run).or_else(|| digit_words(run)) else {
                return;
            };
            for word in words_for_run {
                let phonemes = self.entry(&word).unwrap_or_else(|| self.rules(&word));
                if !phonemes.is_empty() {
                    words.push(phonemes);
                }
            }
            return;
        }
        let lower = run.to_lowercase();
        if let Some(phonemes) = self.entry(&lower) {
            words.push(phonemes);
        } else if let Some(phonemes) = self.compound(&lower) {
            words.push(phonemes);
        } else if let Some(phonemes) = self.acronym(run) {
            words.push(phonemes);
        } else {
            words.push(self.rules(&lower));
        }
    }

    /// A whole-word entry, or a contraction or inflection of one. This is the
    /// only way a compound half or a number's word resolves: neither step may
    /// recurse into itself.
    fn entry(&self, word: &str) -> Option<Vec<String>> {
        match self.lexicon.get(word) {
            Some(phonemes) => Some(phonemes.clone()),
            None => self.contraction(word).or_else(|| self.morphology(word)),
        }
    }

    /// Joins two lexicon words into one: `firewall` becomes `fire` and `wall`,
    /// `worktree` becomes `work` and `tree`. The split is taken only when both
    /// halves are at least three letters and both resolve, so a coincidental
    /// fragment can never win over the rules.
    ///
    /// The scan is bounded: a token longer than [`COMPOUND_MAX_LETTERS`] is only
    /// worth the rules, the first half is never longer than
    /// [`COMPOUND_MAX_PREFIX`], and at most [`COMPOUND_MAX_ATTEMPTS`] splits are
    /// tried. That keeps a pasted long token — a base64 blob, a minified line —
    /// from turning one call into a quadratic scan.
    fn compound(&self, word: &str) -> Option<Vec<String>> {
        // A byte-length check first keeps a long token from even being decoded.
        if word.len() < 6 || word.len() > COMPOUND_MAX_LETTERS * 4 {
            return None;
        }
        let letters: Vec<char> = word.chars().collect();
        if !(6..=COMPOUND_MAX_LETTERS).contains(&letters.len()) {
            return None;
        }
        let last_split = (letters.len() - 3).min(COMPOUND_MAX_PREFIX);
        let mut attempts = 0;
        for split in 3..=last_split {
            if attempts == COMPOUND_MAX_ATTEMPTS {
                break;
            }
            attempts += 1;
            let left: String = letters[..split].iter().collect();
            let right: String = letters[split..].iter().collect();
            if let (Some(mut left), Some(right)) = (self.entry(&left), self.entry(&right)) {
                left.extend(right);
                return Some(left);
            }
        }
        None
    }

    /// Spells an all-caps token letter by letter, because that is how people say
    /// it: `PDF`, `API`, `GPU`, `HTTP`.
    ///
    /// This is the only step that emits letter phonemes, and it keys on the
    /// source casing, which the rest of the pipeline discards. A caps token the
    /// lexicon holds is not an acronym: `NASA` is a word. A caps token of four
    /// or five letters is spelled only when it has no vowel, so `WASM` and
    /// `JSON` are approximated as words instead of read out as letters.
    fn acronym(&self, original: &str) -> Option<Vec<String>> {
        let letters: Vec<char> = original.chars().collect();
        if !(2..=5).contains(&letters.len())
            || !letters.iter().all(|letter| letter.is_ascii_uppercase())
        {
            return None;
        }
        let vowel_free = !letters
            .iter()
            .any(|letter| matches!(letter.to_ascii_lowercase(), 'a' | 'e' | 'i' | 'o' | 'u'));
        if letters.len() > 3 && !vowel_free {
            return None;
        }
        let mut phonemes = Vec::new();
        for letter in letters {
            phonemes.extend(
                self.lexicon
                    .get(&letter.to_ascii_lowercase().to_string())?
                    .clone(),
            );
        }
        Some(phonemes)
    }

    /// An approximate pronunciation from the letter-to-sound rules.
    ///
    /// The input is the lowercased token; anything that is not an ASCII letter
    /// is ignored. The result is never empty for a token with at least one
    /// letter, and it is never a spelling: the worst case is a wrong vowel.
    fn rules(&self, word: &str) -> Vec<String> {
        let word: String = word
            .chars()
            .filter(char::is_ascii_alphabetic)
            .collect::<String>()
            .to_lowercase();
        if word.is_empty() {
            return Vec::new();
        }
        for (ending, tail) in RULE_ENDINGS {
            if word.len() > ending.len() && word.ends_with(ending) {
                let mut phonemes = self.rules(&word[..word.len() - ending.len()]);
                phonemes.extend(tail.iter().map(|phoneme| (*phoneme).to_owned()));
                return phonemes;
            }
        }
        self.spell_out(&word)
    }

    /// One left-to-right pass over a word: silent final `e`, doubled consonants,
    /// digraphs, soft `c` and `g`, and the default letter sounds.
    fn spell_out(&self, word: &str) -> Vec<String> {
        let letters: Vec<char> = word.chars().collect();
        let mut end = letters.len();
        let mut long_vowel = None;
        if end >= 3 && letters[end - 1] == 'e' {
            let consonant = letters[end - 2];
            let vowel = letters[end - 3];
            if !RULE_VOWELS.contains(&consonant) && RULE_VOWELS.contains(&vowel) {
                end -= 1;
                long_vowel = Some(end - 1);
            }
        }
        let mut phonemes = Vec::new();
        let mut index = 0;
        while index < end {
            if Some(index) == long_vowel {
                phonemes.extend(
                    long_vowel_sounds(letters[index])
                        .iter()
                        .map(|phoneme| (*phoneme).to_owned()),
                );
                index += 1;
                continue;
            }
            let letter = letters[index];
            if index + 1 < end
                && letter == letters[index + 1]
                && !RULE_VOWELS.contains(&letter)
                && letter != 'h'
            {
                phonemes.extend(
                    letter_sounds(letter, letters.get(index + 2).copied(), false)
                        .iter()
                        .map(|phoneme| (*phoneme).to_owned()),
                );
                index += 2;
                continue;
            }
            if let Some((length, sounds)) = digraph(&letters[index..end]) {
                phonemes.extend(sounds.iter().map(|phoneme| (*phoneme).to_owned()));
                index += length;
                continue;
            }
            let last = index + 1 == end;
            phonemes.extend(
                letter_sounds(letter, letters.get(index + 1).copied(), last)
                    .iter()
                    .map(|phoneme| (*phoneme).to_owned()),
            );
            index += 1;
        }
        phonemes
    }

    /// Pad token, then each word's phonemes followed by a space token.
    fn ids(&self, text: &str) -> Vec<i64> {
        let mut ids = vec![0_i64];
        let space = self.tokens.get(" ").copied();
        for word in text.split_whitespace() {
            let word = cleaned(word);
            if word.is_empty() {
                continue;
            }
            for phonemes in self.pronounce(&word) {
                for phoneme in phonemes {
                    if let Some(id) = self.tokens.get(&phoneme) {
                        ids.push(*id);
                    }
                }
                ids.extend(space);
            }
        }
        ids.push(0);
        ids
    }

    /// Splits an apostrophe word the lexicon does not hold into a base and a
    /// tail, and concatenates their phonemes.
    ///
    /// This runs only after the whole-word lookup has missed, so it can never
    /// shadow an entry: `don't` and `it's` keep the pronunciations the lexicon
    /// spells for them. Both pieces must resolve through the lexicon, or a
    /// phoneme the token table carries, for the expansion to win; otherwise
    /// [`Self::pronounce`] moves on to the compound, numeral, acronym and rule
    /// steps.
    ///
    /// A plural or possessive tail agrees in voicing with the base, so `that's`
    /// takes /s/ after the unvoiced `t` and `here's` takes /z/ after the voiced
    /// `ɹ`.
    fn contraction(&self, word: &str) -> Option<Vec<String>> {
        let (base, tail) = word.split_once('\'')?;
        if base.is_empty() || tail.is_empty() {
            return None;
        }
        let mut phonemes = self.lexicon.get(base)?.clone();
        let mut tail_phonemes = match tail {
            "s" => vec![if self.ends_voiceless(base) { "s" } else { "z" }.to_owned()],
            "t" => vec!["t".to_owned()],
            "d" => self.lexicon.get("would")?.clone(),
            "m" => self.lexicon.get("am")?.clone(),
            "re" => self.lexicon.get("are")?.clone(),
            "ve" => self.lexicon.get("have")?.clone(),
            "ll" => self.lexicon.get("will")?.clone(),
            _ => return None,
        };
        if !phonemes
            .iter()
            .chain(tail_phonemes.iter())
            .all(|phoneme| self.tokens.contains_key(phoneme))
        {
            return None;
        }
        phonemes.append(&mut tail_phonemes);
        Some(phonemes)
    }

    /// Resolves a regular inflection the lexicon does not hold as a whole word:
    /// plural and third-person `-s`, past `-ed`, `-ing`, and `-ly`, `-er` and
    /// `-est`.
    ///
    /// This runs only after the whole-word lookup and [`Self::contraction`], so
    /// an entry can never be shadowed. Each branch tries a fixed, short list of
    /// candidate bases; the first whose base is in the lexicon and whose added
    /// phonemes are in the token table wins. A word whose candidates all miss
    /// falls through to the later steps in [`Self::pronounce`].
    fn morphology(&self, word: &str) -> Option<Vec<String>> {
        self.plural(word)
            .or_else(|| self.past(word))
            .or_else(|| self.gerund(word))
            .or_else(|| self.derived(word, "ly", &["l", "i"]))
            .or_else(|| self.derived(word, "er", &["ɚ"]))
            .or_else(|| self.derived(word, "est", &["ɪ", "s", "t"]))
    }

    /// A plural or third-person singular: `-ies` restores the `y`, `-es` and
    /// `-s` keep their base. The tail agrees in voicing with the base: /ɪz/
    /// after a sibilant, /s/ after an unvoiced sound, /z/ otherwise.
    fn plural(&self, word: &str) -> Option<Vec<String>> {
        if let Some(stem) = word.strip_suffix("ies") {
            if let Some(phonemes) = self.with_sibilant(&format!("{stem}y")) {
                return Some(phonemes);
            }
        }
        if let Some(base) = word.strip_suffix("es") {
            if let Some(phonemes) = self.with_sibilant(base) {
                return Some(phonemes);
            }
        }
        word.strip_suffix('s')
            .and_then(|base| self.with_sibilant(base))
    }

    fn with_sibilant(&self, base: &str) -> Option<Vec<String>> {
        let tail = if self.ends_sibilant(base) {
            &["ɪ", "z"][..]
        } else if self.ends_voiceless(base) {
            &["s"][..]
        } else {
            &["z"][..]
        };
        self.with_suffix(base, tail)
    }

    /// A past tense: `-ied` restores the `y`; `-d` keeps an `e`-final base, and
    /// `-ed` keeps every other base. The tail is /ɪd/ after `t` or `d`, /t/
    /// after an unvoiced sound, /d/ otherwise. A doubled final consonant is
    /// undone as the last candidate, so `stopped` reaches `stop`.
    ///
    /// An `e`-final base is tried before the `-ed` strip, because the shorter
    /// strip can be a different word: `rated` is `rate` + `d`, not `rat` + `ed`,
    /// and `gated` is `gate` + `d`, not `gat` + `ed`.
    fn past(&self, word: &str) -> Option<Vec<String>> {
        if let Some(stem) = word.strip_suffix("ied") {
            if let Some(phonemes) = self.with_suffix(&format!("{stem}y"), &["d"]) {
                return Some(phonemes);
            }
        }
        if let Some(base) = word.strip_suffix('d') {
            if let Some(phonemes) = self.past_base(base) {
                return Some(phonemes);
            }
        }
        word.strip_suffix("ed")
            .and_then(|base| self.past_base(base))
    }

    fn past_base(&self, base: &str) -> Option<Vec<String>> {
        if let Some(phonemes) = self.with_past_suffix(base) {
            return Some(phonemes);
        }
        let base = dedoubled(base)?;
        self.with_past_suffix(base)
    }

    fn with_past_suffix(&self, base: &str) -> Option<Vec<String>> {
        let tail = if self.ends_with_sound(base, &["t", "d"]) {
            &["ɪ", "d"][..]
        } else if self.ends_voiceless(base) {
            &["t"][..]
        } else {
            &["d"][..]
        };
        self.with_suffix(base, tail)
    }

    /// A present participle: the base with a restored final `e` (`making`), the
    /// plain base, or the base with a doubled final consonant undone
    /// (`running`), in that fixed order.
    fn gerund(&self, word: &str) -> Option<Vec<String>> {
        let stem = word.strip_suffix("ing")?;
        if stem.is_empty() {
            return None;
        }
        if let Some(phonemes) = self.with_suffix(&format!("{stem}e"), &["ɪ", "ŋ"]) {
            return Some(phonemes);
        }
        if let Some(phonemes) = self.with_suffix(stem, &["ɪ", "ŋ"]) {
            return Some(phonemes);
        }
        let stem = dedoubled(stem)?;
        self.with_suffix(stem, &["ɪ", "ŋ"])
    }

    /// A `-ly`, `-er` or `-est` form: the base with a restored final `e`
    /// (`rater` from `rate`, `cutest` from `cute`), the plain base, or the base
    /// with a doubled final consonant undone (`biggest` from `big`), in that
    /// fixed order.
    ///
    /// The restored `e` comes first because the plain strip can be a different
    /// word: `rater` is `rate` + `r`, not `rat` + `er`, and `cutest` is
    /// `cute` + `st`, not `cut` + `est`.
    fn derived(&self, word: &str, suffix: &str, tail: &[&str]) -> Option<Vec<String>> {
        let base = word.strip_suffix(suffix)?;
        if base.is_empty() {
            return None;
        }
        if let Some(phonemes) = self.with_suffix(&format!("{base}e"), tail) {
            return Some(phonemes);
        }
        if let Some(phonemes) = self.with_suffix(base, tail) {
            return Some(phonemes);
        }
        let base = dedoubled(base)?;
        self.with_suffix(base, tail)
    }

    /// Joins a base's phonemes with a tail, only when both resolve: the base
    /// must be in the lexicon and every phoneme, including the base's, must be
    /// in the token table.
    fn with_suffix(&self, base: &str, tail: &[&str]) -> Option<Vec<String>> {
        if base.chars().count() < 2
            || !tail
                .iter()
                .all(|phoneme| self.tokens.contains_key(*phoneme))
        {
            return None;
        }
        let phonemes = self.lexicon.get(base)?;
        if !phonemes
            .iter()
            .all(|phoneme| self.tokens.contains_key(phoneme))
        {
            return None;
        }
        let mut phonemes = phonemes.clone();
        phonemes.extend(tail.iter().map(|phoneme| (*phoneme).to_owned()));
        Some(phonemes)
    }

    /// Whether the base ends in an unvoiced sound, which takes /s/ rather than
    /// /z/. The last real phoneme decides; stress marks and the syllabic mark
    /// are not sounds.
    fn ends_voiceless(&self, base: &str) -> bool {
        self.ends_with_sound(base, &["p", "t", "k", "f", "θ", "s", "ʃ", "ʧ"])
    }

    /// Whether the base ends in a sibilant, which takes the syllabic /ɪz/.
    fn ends_sibilant(&self, base: &str) -> bool {
        self.ends_with_sound(base, &["s", "z", "ʃ", "ʒ", "ʧ", "ʤ"])
    }

    /// Whether the last real phoneme of a lexicon base is one of `sounds`.
    /// Stress marks and the syllabic mark are not sounds, so they are skipped.
    fn ends_with_sound(&self, base: &str, sounds: &[&str]) -> bool {
        self.lexicon
            .get(base)
            .and_then(|phonemes| {
                phonemes
                    .iter()
                    .rev()
                    .find(|phoneme| !matches!(phoneme.as_str(), "ˈ" | "ˌ" | "ᵊ"))
            })
            .is_some_and(|phoneme| sounds.contains(&phoneme.as_str()))
    }
}

/// The letter-to-sound rules, as ordered pairs of a spelling and the phonemes
/// it stands for. Order matters: an entry earlier in the table wins, so `igh`
/// is tested before `gh` and before a single `i`.
///
/// The output is approximate by design. A word no other step resolves gets a
/// pronunciation a listener can follow, not a spelling; a wrong vowel is a
/// smaller failure than reading a word out as its letters.
const RULE_DIGRAPHS: &[(&str, &[&str])] = &[
    ("igh", &["a", "ɪ"]),
    ("ch", &["ʧ"]),
    ("sh", &["ʃ"]),
    ("th", &["θ"]),
    ("ph", &["f"]),
    ("wh", &["w"]),
    ("ck", &["k"]),
    ("ng", &["ŋ"]),
    ("qu", &["k", "w"]),
    ("oo", &["u"]),
    ("ee", &["i"]),
    ("ea", &["i"]),
    ("ai", &["e", "ɪ"]),
    ("ay", &["e", "ɪ"]),
    ("oa", &["o", "ʊ"]),
    ("ow", &["a", "ʊ"]),
    ("ou", &["a", "ʊ"]),
    ("oi", &["ɔ", "ɪ"]),
    ("oy", &["ɔ", "ɪ"]),
    ("au", &["ɔ"]),
    ("aw", &["ɔ"]),
];

/// The endings that are said as one unit, tested before the digraphs so `-tion`
/// is not read as `t` + `ion`.
const RULE_ENDINGS: &[(&str, &[&str])] = &[
    ("tion", &["ʃ", "ə", "n"]),
    ("sion", &["ʒ", "ə", "n"]),
    ("ous", &["ə", "s"]),
    ("ing", &["ɪ", "ŋ"]),
];

/// The default sound of each letter: a short vowel, a hard `c` or `g`, and the
/// consonant everyone expects. `c` and `g` widen through [`RULE_SOFT_C`] and
/// [`RULE_SOFT_G`] before `e`, `i` or `y`.
const RULE_LETTERS: &[(&str, &[&str])] = &[
    ("a", &["æ"]),
    ("b", &["b"]),
    ("c", &["k"]),
    ("d", &["d"]),
    ("e", &["ɛ"]),
    ("f", &["f"]),
    ("g", &["ɡ"]),
    ("h", &["h"]),
    ("i", &["ɪ"]),
    ("j", &["ʤ"]),
    ("k", &["k"]),
    ("l", &["l"]),
    ("m", &["m"]),
    ("n", &["n"]),
    ("o", &["ɑ"]),
    ("p", &["p"]),
    ("q", &["k"]),
    ("r", &["ɹ"]),
    ("s", &["s"]),
    ("t", &["t"]),
    ("u", &["ʌ"]),
    ("v", &["v"]),
    ("w", &["w"]),
    ("x", &["k", "s"]),
    ("y", &["ɪ"]),
    ("z", &["z"]),
];

const RULE_SOFT_C: &[&str] = &["s"];
const RULE_SOFT_G: &[&str] = &["ʤ"];

/// The long vowels a final silent `e` leaves behind, as in `time`, `code` and
/// `made`.
const RULE_LONG_VOWELS: &[(&str, &[&str])] = &[
    ("a", &["e", "ɪ"]),
    ("e", &["i"]),
    ("i", &["a", "ɪ"]),
    ("o", &["o", "ʊ"]),
    ("u", &["u"]),
];

/// The letters that count as vowels for the silent-`e` and doubled-consonant
/// rules.
const RULE_VOWELS: &[char] = &['a', 'e', 'i', 'o', 'u'];

/// Every phoneme a rule can emit, in table order. A front end refuses to load,
/// and [`FrontEnd::rules_are_known`] returns false, unless the token table
/// carries every one of them.
fn rule_inventory() -> Vec<&'static str> {
    RULE_DIGRAPHS
        .iter()
        .chain(RULE_ENDINGS)
        .chain(RULE_LETTERS)
        .chain(RULE_LONG_VOWELS)
        .flat_map(|(_, phonemes)| phonemes.iter().copied())
        .chain(RULE_SOFT_C.iter().copied())
        .chain(RULE_SOFT_G.iter().copied())
        .collect()
}

/// The alphabetic, numeric and apostrophe characters of one
/// whitespace-separated token, with typographic apostrophes folded to the ASCII
/// one. A separator that joins two digits survives, so `3.5` stays one decimal,
/// `12:30` stays one time and `9-5` stays one range, while a sentence's full
/// stop and a hyphen between letters are still dropped. A percent mark counts
/// as a digit for that test, so `50%-60%` stays one range. A leading `$`
/// survives because it marks money.
fn cleaned(word: &str) -> String {
    let mut cleaned = String::new();
    let mut characters = word.chars().peekable();
    while let Some(character) = characters.next() {
        let character = match character {
            '\u{2019}' | '\u{02bc}' => '\'',
            other => other,
        };
        let after_digit = cleaned.chars().next_back().is_some_and(|previous| {
            previous.is_ascii_digit()
                || (previous == '%'
                    && cleaned
                        .chars()
                        .rev()
                        .nth(1)
                        .is_some_and(|digit| digit.is_ascii_digit()))
        });
        let before_digit = characters.peek().is_some_and(|next| next.is_ascii_digit());
        let keep = character.is_alphanumeric()
            || matches!(character, '\'' | '%')
            || (matches!(character, '.' | ':' | '-') && after_digit && before_digit)
            || (character == '$' && before_digit);
        if keep {
            cleaned.push(character);
        }
    }
    cleaned
}

/// The first digraph, in table order, that the letters start with.
fn digraph(letters: &[char]) -> Option<(usize, &'static [&'static str])> {
    for (spelling, sounds) in RULE_DIGRAPHS {
        let spelling: Vec<char> = spelling.chars().collect();
        if letters.len() >= spelling.len() && letters[..spelling.len()] == spelling[..] {
            return Some((spelling.len(), sounds));
        }
    }
    None
}

/// The default sound of one letter. A final `y` says /i/, a `c` or `g` before
/// `e`, `i` or `y` goes soft, and everything else takes its table entry.
fn letter_sounds(letter: char, next: Option<char>, last: bool) -> &'static [&'static str] {
    if letter == 'y' {
        return if last { &["i"] } else { &["ɪ"] };
    }
    if matches!(letter, 'c' | 'g') && next.is_some_and(|next| matches!(next, 'e' | 'i' | 'y')) {
        return if letter == 'c' {
            RULE_SOFT_C
        } else {
            RULE_SOFT_G
        };
    }
    RULE_LETTERS
        .iter()
        .find(|(spelling, _)| spelling.starts_with(letter))
        .map(|(_, sounds)| *sounds)
        .unwrap_or(&[])
}

/// The long sound of a vowel left before a silent final `e`.
fn long_vowel_sounds(letter: char) -> &'static [&'static str] {
    RULE_LONG_VOWELS
        .iter()
        .find(|(spelling, _)| spelling.starts_with(letter))
        .map(|(_, sounds)| *sounds)
        .unwrap_or(&[])
}

/// The longest numeric token the shape readings parse. A longer run of digits
/// is read digit by digit instead of being split and parsed, so one pasted
/// token cannot turn the readings into a long scan.
const NUMBER_MAX_CHARS: usize = 24;

/// Whether a token is a numeric shape and nothing else.
///
/// Only digits and the separators the numeric readings use count: `.`, `:`,
/// `-`, `/`, `%`, `$` and `,`, plus a trailing `am`/`pm` on a clock time and an
/// ordinal suffix on a numeral. Any letter else makes the token mixed, so
/// `M1`, `MP3` and `1Password` keep their letters instead of being read as a
/// number.
fn numeric_token(token: &str) -> bool {
    if token
        .chars()
        .any(|character| character.is_ascii_alphabetic())
    {
        if let Some(base) = token
            .strip_suffix("am")
            .or_else(|| token.strip_suffix("pm"))
        {
            return numeric_digits(base);
        }
        for suffix in ["st", "nd", "rd", "th"] {
            if let Some(digits) = token.strip_suffix(suffix) {
                return !digits.is_empty() && digits.chars().all(|digit| digit.is_ascii_digit());
            }
        }
        return false;
    }
    numeric_digits(token)
}

/// Whether a token is made of digits and the separators a numeric shape uses,
/// with at least one digit.
fn numeric_digits(token: &str) -> bool {
    token.chars().any(|character| character.is_ascii_digit())
        && token.chars().all(|character| {
            character.is_ascii_digit()
                || matches!(character, '.' | ':' | '-' | '/' | '%' | '$' | ',')
        })
}

/// The words a numeral, time, range, date or money token is said as.
///
/// `2024` is "two thousand twenty four", `3.14` is "three point one four",
/// `1st` is "first" and `42%` is "forty two percent". A time, a range, a date
/// and money each keep the reading their shape asks for: `12:30` is "twelve
/// thirty", `12:30:45` is "twelve thirty forty five", `9-5` is "nine to five",
/// `50%-60%` is "fifty percent to sixty percent", `1-800-555-1212` is read
/// group by group, `2024-12-12` is "december twelfth two thousand twenty four"
/// and `$4.99` is "four dollars ninety nine cents".
///
/// A numeric shape the readings do not recognise is still spoken, one digit at
/// a time, so no token made of digits can end up silent. A token that carries a
/// letter is not numeric and returns `None`, so its letters are spoken by the
/// mixed reading instead of being dropped.
fn number_words(token: &str) -> Option<Vec<String>> {
    if token.len() > NUMBER_MAX_CHARS {
        return numeric_token(token).then(|| digit_words(token)).flatten();
    }
    if !numeric_token(token) {
        return None;
    }
    if let Some(amount) = token.strip_prefix('$') {
        return money_words(amount).or_else(|| digit_words(token));
    }
    if token.contains('-') {
        return date_or_range_words(token).or_else(|| digit_words(token));
    }
    let (number, unit) = split_unit(token);
    let mut words = match if number.contains(':') {
        time_words(number)
    } else {
        numeral_words(number)
    } {
        Some(words) => words,
        None => return digit_words(token),
    };
    if let Some(unit) = unit {
        words.extend(unit.iter().map(|word| (*word).to_owned()));
    }
    Some(words)
}

/// Splits a trailing unit off a numeral: `42%` is `("42", percent)` and
/// `12:30pm` is `("12:30", p m)`. A range keeps its units on each part, so it
/// is never split here.
fn split_unit(token: &str) -> (&str, Option<&'static [&'static str]>) {
    if let Some(token) = token.strip_suffix('%') {
        return (token, Some(&["percent"]));
    }
    if let Some(token) = token.strip_suffix("am") {
        return (token, Some(&["a", "m"]));
    }
    if let Some(token) = token.strip_suffix("pm") {
        return (token, Some(&["p", "m"]));
    }
    (token, None)
}

/// The words for each digit of a numeric token, ignoring separators. This is
/// the last reading for a shape the other readings do not know, so a token
/// such as `1-2-3` or a 30-digit number is never silent.
fn digit_words(token: &str) -> Option<Vec<String>> {
    let words: Vec<String> = token
        .chars()
        .filter_map(|character| character.to_digit(10))
        .map(|digit| NUMBER_UNITS[digit as usize].to_owned())
        .collect();
    (!words.is_empty()).then_some(words)
}

/// The words a plain numeral is said as, with its ordinal and decimal forms.
fn numeral_words(token: &str) -> Option<Vec<String>> {
    let (token, ordinal) = ordinal_parts(token)?;
    let mut words = match token.split_once('.') {
        Some((whole, fraction)) => {
            if fraction.is_empty() || !fraction.chars().all(|digit| digit.is_ascii_digit()) {
                return None;
            }
            let mut words = cardinal(whole.parse().ok()?)?;
            words.push("point".to_owned());
            words.extend(
                fraction
                    .chars()
                    .filter_map(|digit| digit.to_digit(10))
                    .map(|digit| NUMBER_UNITS[digit as usize].to_owned()),
            );
            words
        }
        None => cardinal(token.parse().ok()?)?,
    };
    if ordinal {
        let last = words.pop()?;
        words.push(ordinal_word(&last)?.to_owned());
    }
    Some(words)
}

/// The words a clock time is said as: `12:30` is "twelve thirty", `3:05` is
/// "three oh five", `12:30:45` is "twelve thirty forty five" and a whole hour
/// on the hour is "twelve o'clock".
fn time_words(token: &str) -> Option<Vec<String>> {
    let parts: Vec<&str> = token.split(':').collect();
    if !(2..=3).contains(&parts.len())
        || parts.iter().any(|part| {
            part.is_empty() || part.len() > 2 || !part.chars().all(|digit| digit.is_ascii_digit())
        })
    {
        return None;
    }
    let mut words = cardinal(parts[0].parse().ok()?)?;
    for (index, part) in parts.iter().enumerate().skip(1) {
        words.extend(clock_part_words(part, index + 1 == parts.len())?);
    }
    Some(words)
}

/// The words for the minute or second of a clock time. The last part of a
/// whole hour is "o'clock"; a leading zero is said as "oh".
fn clock_part_words(part: &str, last: bool) -> Option<Vec<String>> {
    if part == "00" {
        return Some(vec![if last { "o'clock" } else { "zero" }.to_owned()]);
    }
    if part.len() == 2 && part.starts_with('0') {
        let mut words = vec!["oh".to_owned()];
        words.extend(cardinal(part[1..].parse().ok()?)?);
        return Some(words);
    }
    cardinal(part.parse().ok()?)
}

/// The words an ISO date, a numeric range or a phone number is said as.
///
/// A four-digit year, a month and a day form a date; two digit runs are a range
/// joined by "to", with a percent kept on each end; and a longer hyphenated run
/// of digits is a phone number, read group by group. `2024-12-12` and `9-5`
/// look alike otherwise, and `1-2-3` is neither.
fn date_or_range_words(token: &str) -> Option<Vec<String>> {
    let parts: Vec<&str> = token.split('-').collect();
    if parts.iter().any(|part| part.is_empty()) {
        return None;
    }
    if parts
        .iter()
        .all(|part| part.chars().all(|digit| digit.is_ascii_digit()))
    {
        if let Some(words) = iso_date_words(&parts) {
            return Some(words);
        }
        if parts.len() >= 3 {
            return phone_words(&parts);
        }
        if parts.len() == 2 {
            let mut words = cardinal(parts[0].parse().ok()?)?;
            words.push("to".to_owned());
            words.extend(cardinal(parts[1].parse().ok()?)?);
            return Some(words);
        }
        return None;
    }
    if parts.len() == 2 {
        let mut words = percent_part_words(parts[0])?;
        words.push("to".to_owned());
        words.extend(percent_part_words(parts[1])?);
        return Some(words);
    }
    None
}

/// The words for one end of a percent range: `50%` is "fifty percent" and
/// `50` is just "fifty".
fn percent_part_words(part: &str) -> Option<Vec<String>> {
    match part.strip_suffix('%') {
        Some(number) => {
            let mut words = numeral_words(number)?;
            words.push("percent".to_owned());
            Some(words)
        }
        None => numeral_words(part),
    }
}

/// The words for a four-digit year, a month and a day, in that shape. The
/// month and day may be one or two digits, so `2024-1-1` is a date too.
fn iso_date_words(parts: &[&str]) -> Option<Vec<String>> {
    if parts.len() != 3 || parts[0].len() != 4 {
        return None;
    }
    if !(1..=2).contains(&parts[1].len()) || !(1..=2).contains(&parts[2].len()) {
        return None;
    }
    let month: u64 = parts[1].parse().ok()?;
    let day: u64 = parts[2].parse().ok()?;
    if !(1..=12).contains(&month) || !(1..=31).contains(&day) {
        return None;
    }
    let mut words = vec![NUMBER_MONTHS[month as usize - 1].to_owned()];
    let mut day_words = cardinal(day)?;
    let last = day_words.pop()?;
    day_words.push(ordinal_word(&last)?.to_owned());
    words.extend(day_words);
    words.extend(cardinal(parts[0].parse().ok()?)?);
    Some(words)
}

/// The words a phone number is said as, group by group. A single digit and a
/// group ending in two zeros keep their quantity (`1`, `800`); every other
/// group is read one digit at a time, as phone numbers are: `555` is "five
/// five five" and `1212` is "one two one two".
fn phone_words(parts: &[&str]) -> Option<Vec<String>> {
    let mut words = Vec::new();
    for part in parts {
        if !part.chars().all(|digit| digit.is_ascii_digit()) {
            return None;
        }
        if part.len() <= 3 && (part.len() == 1 || part.ends_with("00")) {
            words.extend(cardinal(part.parse().ok()?)?);
        } else {
            words.extend(digit_words(part)?);
        }
    }
    Some(words)
}

/// The words an amount of money is said as: `$4.99` is "four dollars ninety
/// nine cents", `$5.00` is "five dollars". A bare `$4` is dollars too, and a
/// single fraction digit is read as cents, so `$4.9` is "four dollars ninety
/// cents".
fn money_words(amount: &str) -> Option<Vec<String>> {
    let (whole, fraction) = match amount.split_once('.') {
        Some((whole, fraction)) => (whole, fraction),
        None => (amount, ""),
    };
    if whole.is_empty() || !whole.chars().all(|digit| digit.is_ascii_digit()) {
        return None;
    }
    if !fraction.is_empty()
        && (fraction.len() > 2 || !fraction.chars().all(|digit| digit.is_ascii_digit()))
    {
        return None;
    }
    let dollars: u64 = whole.parse().ok()?;
    let mut words = cardinal(dollars)?;
    words.push(if dollars == 1 { "dollar" } else { "dollars" }.to_owned());
    let cents = match fraction.len() {
        0 => 0,
        1 => fraction.parse::<u64>().ok()? * 10,
        _ => fraction.parse().ok()?,
    };
    if cents > 0 {
        let mut cents_words = cardinal(cents)?;
        cents_words.push(if cents == 1 { "cent" } else { "cents" }.to_owned());
        words.extend(cents_words);
    }
    Some(words)
}

/// Splits a numeral from its ordinal suffix: `1st` is `("1", true)`, `2024` is
/// `("2024", false)`. A leading sign or a stray letter returns `None`.
fn ordinal_parts(token: &str) -> Option<(&str, bool)> {
    for suffix in ["st", "nd", "rd", "th"] {
        if let Some(digits) = token.strip_suffix(suffix) {
            if !digits.is_empty() && digits.chars().all(|digit| digit.is_ascii_digit()) {
                return Some((digits, true));
            }
        }
    }
    if !token.is_empty()
        && token
            .chars()
            .all(|character| character.is_ascii_digit() || character == '.')
    {
        return Some((token, false));
    }
    None
}

/// The words for a whole number below a quadrillion.
fn cardinal(number: u64) -> Option<Vec<String>> {
    if number == 0 {
        return Some(vec![NUMBER_UNITS[0].to_owned()]);
    }
    let mut groups = Vec::new();
    let mut rest = number;
    while rest > 0 {
        groups.push((rest % 1000) as u16);
        rest /= 1000;
    }
    if groups.len() > NUMBER_SCALES.len() {
        return None;
    }
    let mut words = Vec::new();
    for (index, group) in groups.iter().enumerate().rev() {
        if *group == 0 {
            continue;
        }
        words.extend(group_words(*group));
        if !NUMBER_SCALES[index].is_empty() {
            words.push(NUMBER_SCALES[index].to_owned());
        }
    }
    Some(words)
}

/// The words for one group of three digits.
fn group_words(group: u16) -> Vec<String> {
    let mut words = Vec::new();
    let hundreds = group / 100;
    let rest = group % 100;
    if hundreds > 0 {
        words.push(NUMBER_UNITS[hundreds as usize].to_owned());
        words.push("hundred".to_owned());
    }
    if rest >= 20 {
        words.push(NUMBER_TENS[(rest / 10) as usize].to_owned());
        if rest % 10 > 0 {
            words.push(NUMBER_UNITS[(rest % 10) as usize].to_owned());
        }
    } else if rest > 0 {
        words.push(NUMBER_UNITS[rest as usize].to_owned());
    }
    words
}

/// The ordinal form of a cardinal word: `one` -> `first`, `twenty` ->
/// `twentieth`, `hundred` -> `hundredth`.
fn ordinal_word(word: &str) -> Option<&'static str> {
    Some(match word {
        "zero" => "zeroth",
        "one" => "first",
        "two" => "second",
        "three" => "third",
        "four" => "fourth",
        "five" => "fifth",
        "six" => "sixth",
        "seven" => "seventh",
        "eight" => "eighth",
        "nine" => "ninth",
        "ten" => "tenth",
        "eleven" => "eleventh",
        "twelve" => "twelfth",
        "thirteen" => "thirteenth",
        "fourteen" => "fourteenth",
        "fifteen" => "fifteenth",
        "sixteen" => "sixteenth",
        "seventeen" => "seventeenth",
        "eighteen" => "eighteenth",
        "nineteen" => "nineteenth",
        "twenty" => "twentieth",
        "thirty" => "thirtieth",
        "forty" => "fortieth",
        "fifty" => "fiftieth",
        "sixty" => "sixtieth",
        "seventy" => "seventieth",
        "eighty" => "eightieth",
        "ninety" => "ninetieth",
        "hundred" => "hundredth",
        "thousand" => "thousandth",
        "million" => "millionth",
        "billion" => "billionth",
        "trillion" => "trillionth",
        _ => return None,
    })
}

/// The cardinal words zero to nineteen.
const NUMBER_UNITS: [&str; 20] = [
    "zero",
    "one",
    "two",
    "three",
    "four",
    "five",
    "six",
    "seven",
    "eight",
    "nine",
    "ten",
    "eleven",
    "twelve",
    "thirteen",
    "fourteen",
    "fifteen",
    "sixteen",
    "seventeen",
    "eighteen",
    "nineteen",
];

/// The tens, indexed by their leading digit. The first two entries are unused.
const NUMBER_TENS: [&str; 10] = [
    "", "", "twenty", "thirty", "forty", "fifty", "sixty", "seventy", "eighty", "ninety",
];

/// The scale of each three-digit group, lowest first.
const NUMBER_SCALES: [&str; 5] = ["", "thousand", "million", "billion", "trillion"];

/// The month names, so an ISO date is said as a date and not as three numbers.
const NUMBER_MONTHS: [&str; 12] = [
    "january",
    "february",
    "march",
    "april",
    "may",
    "june",
    "july",
    "august",
    "september",
    "october",
    "november",
    "december",
];

/// The same word with a doubled final consonant undone: `runn` -> `run`,
/// `stopp` -> `stop`. Returns `None` when the word does not end in two equal
/// ASCII consonants.
fn dedoubled(word: &str) -> Option<&str> {
    let last = word.chars().next_back()?;
    if !last.is_ascii_alphabetic() || matches!(last, 'a' | 'e' | 'i' | 'o' | 'u') {
        return None;
    }
    let stem = word.strip_suffix(last)?;
    stem.ends_with(last).then_some(stem)
}

/// The result of handing one frame to the ring.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Push {
    Queued,
    Full,
    /// The frame's reply no longer owns the ring.
    Stale,
    /// The stream is gone.
    Dead,
}

/// Whether the callback took over a reply's epoch.
enum Adoption {
    Ready,
    Cancelled,
    Dead(String),
}

/// A single-producer, single-consumer ring of mono frames.
///
/// The producer is the reply worker; the consumer is the device callback, which
/// runs on a real-time thread and therefore takes no lock and allocates
/// nothing. The storage is sized once, a frame is its bit pattern in an
/// `AtomicU32`, and the indices are atomics, so the callback's only cost is a
/// few atomic loads and stores per frame.
///
/// `epoch` is the generation of the reply allowed to write. A reply that was
/// stopped or replaced has a stale generation, so its late frames are refused
/// instead of queued behind the reply that replaced it. Each queued frame also
/// carries the epoch that wrote it, so the callback can tell a filler tail from
/// the reply that took over behind it. A normal epoch change makes the consumer
/// drop whatever is queued, which is how a stop takes effect inside one
/// callback period; a handoff keeps the filler tail queued and switches to the
/// reply only when the reply's own frames reach the callback.
///
/// `fault` is a `Mutex`, but only the error path and the workers touch it: the
/// data callback never does.
struct Ring {
    slots: Vec<AtomicU32>,
    /// The generation that queued each slot, parallel to `slots`. Sized once
    /// and read by the callback with one relaxed atomic load per frame.
    slot_epochs: Vec<AtomicU64>,
    write: AtomicUsize,
    read: AtomicUsize,
    /// Frames the callback took out of the ring. Silence is not counted, so a
    /// reply only waits for its own samples.
    played: AtomicU64,
    epoch: AtomicU64,
    /// Whether the next consumer adoption keeps the frames already queued
    /// (a filler-to-reply handoff) instead of dropping them (a stop or a
    /// replacement).
    keep_queued: AtomicBool,
    /// The epoch the callback has taken over. A reply normally waits for its
    /// own epoch here so the previous reply's backlog is dropped first; a
    /// handoff reply appends behind the filler tail without that barrier.
    adopted: AtomicU64,
    dead: AtomicBool,
    fault: Mutex<Option<String>>,
    /// Incremented on every failure, so a reopen that was overtaken by a later
    /// stream error does not clear that error when it commits.
    fault_revision: AtomicU64,
}

/// The epoch a replied generations never reach: once a reply's device loss is
/// final, its ring is retired so no late callback can take it back or revive
/// its queued audio.
const RETIRED_EPOCH: u64 = u64::MAX;

impl Ring {
    fn new(capacity: usize) -> Self {
        let capacity = capacity.max(1);
        Self {
            slots: (0..capacity).map(|_| AtomicU32::new(0)).collect(),
            slot_epochs: (0..capacity).map(|_| AtomicU64::new(0)).collect(),
            write: AtomicUsize::new(0),
            read: AtomicUsize::new(0),
            played: AtomicU64::new(0),
            epoch: AtomicU64::new(0),
            keep_queued: AtomicBool::new(false),
            adopted: AtomicU64::new(0),
            dead: AtomicBool::new(false),
            fault: Mutex::new(None),
            fault_revision: AtomicU64::new(0),
        }
    }

    /// Only the tests need the bound; the producer gets it from `push`.
    #[cfg(test)]
    fn capacity(&self) -> usize {
        self.slots.len()
    }

    /// Producer only. `epoch` is the caller's reply generation.
    fn push(&self, sample: f32, epoch: u64) -> Push {
        if self.dead.load(Ordering::Relaxed) {
            return Push::Dead;
        }
        if self.epoch.load(Ordering::Acquire) != epoch {
            return Push::Stale;
        }
        let write = self.write.load(Ordering::Relaxed);
        let read = self.read.load(Ordering::Acquire);
        if write.wrapping_sub(read) >= self.slots.len() {
            return Push::Full;
        }
        // Re-checked after the indices: a stop that adopted the ring between the
        // first check and here would otherwise leave this frame in the next
        // reply's queue. That narrows the window from two loads to one store; a
        // frame that still crosses it is a single sample inside one callback
        // period, and the stop is audible either way.
        if self.epoch.load(Ordering::Acquire) != epoch {
            return Push::Stale;
        }
        let index = write % self.slots.len();
        self.slots[index].store(sample.to_bits(), Ordering::Relaxed);
        self.slot_epochs[index].store(epoch, Ordering::Relaxed);
        self.write.store(write.wrapping_add(1), Ordering::Release);
        Push::Queued
    }

    /// Consumer only. Returns the sample with the generation that queued it.
    fn pop(&self) -> Option<(f32, u64)> {
        let read = self.read.load(Ordering::Relaxed);
        if read == self.write.load(Ordering::Acquire) {
            return None;
        }
        let index = read % self.slots.len();
        let bits = self.slots[index].load(Ordering::Relaxed);
        let epoch = self.slot_epochs[index].load(Ordering::Relaxed);
        self.read.store(read.wrapping_add(1), Ordering::Release);
        self.played.fetch_add(1, Ordering::Relaxed);
        Some((f32::from_bits(bits), epoch))
    }

    /// Producer side: how many frames are queued for the device to take.
    fn queued(&self) -> usize {
        let write = self.write.load(Ordering::Acquire);
        let read = self.read.load(Ordering::Acquire);
        write.wrapping_sub(read)
    }

    /// Consumer only: drop everything queued under the previous epoch.
    fn discard(&self) {
        let write = self.write.load(Ordering::Acquire);
        self.read.store(write, Ordering::Release);
    }

    fn epoch(&self) -> u64 {
        self.epoch.load(Ordering::Acquire)
    }

    /// Consumer only: take over `epoch`. A normal open drops the previous
    /// reply's backlog; a handoff keeps the filler tail queued so it plays out
    /// in order ahead of the reply frames already appended behind it.
    fn adopt(&self, epoch: u64) {
        if !self.keep_queued.load(Ordering::Acquire) {
            self.discard();
        }
        self.adopted.store(epoch, Ordering::Release);
    }

    /// Producer only: wait until the callback has adopted this reply, so the
    /// first frames cannot be discarded with the previous reply's backlog.
    ///
    /// A reply that stops owning the ring while it waits was stopped or
    /// replaced, which is not a failure. A callback that never adopts it is a
    /// device that stopped calling back.
    fn await_adoption(&self, epoch: u64, stall: Duration) -> Adoption {
        let waiting = Instant::now();
        loop {
            if self.is_dead() {
                return Adoption::Dead(self.fault());
            }
            if self.epoch.load(Ordering::Acquire) != epoch {
                return Adoption::Cancelled;
            }
            if self.adopted.load(Ordering::Acquire) == epoch {
                return Adoption::Ready;
            }
            if waiting.elapsed() > stall {
                let reason = "no-output-device: the stream never took over the reply".to_string();
                self.fail(reason.clone());
                return Adoption::Dead(reason);
            }
            thread::sleep(DRAIN_POLL);
        }
    }

    /// Producer side: claim the ring for a reply, dropping the previous
    /// reply's queued backlog when the callback adopts the new epoch.
    fn open(&self, epoch: u64) {
        self.keep_queued.store(false, Ordering::Release);
        self.epoch.store(epoch, Ordering::Release);
    }

    /// Producer side: take the ring over from a filler without cutting its
    /// queued tail. The reply's frames append behind whatever the filler queued;
    /// the callback adopts the new write epoch without discarding that tail.
    fn handoff(&self, epoch: u64) {
        self.keep_queued.store(true, Ordering::Release);
        self.epoch.store(epoch, Ordering::Release);
    }

    /// Stop the stream from being used again. Called from the error callback,
    /// which is not the data callback, so the allocation in `format!` is fine.
    fn fail(&self, reason: impl Into<String>) {
        let mut fault = self.fault.lock().unwrap_or_else(|error| error.into_inner());
        if fault.is_none() {
            *fault = Some(reason.into());
        }
        self.fault_revision.fetch_add(1, Ordering::AcqRel);
        self.dead.store(true, Ordering::Release);
    }

    fn fault_revision(&self) -> u64 {
        self.fault_revision.load(Ordering::Acquire)
    }

    /// Producer side: the reply's device loss is final. The ring stays dead
    /// and its epoch is retired, so a late callback from a reopen that timed
    /// out or failed cannot adopt a later reply or play the old backlog.
    fn abandon(&self, epoch: u64) -> bool {
        let abandoned = self
            .epoch
            .compare_exchange(epoch, RETIRED_EPOCH, Ordering::AcqRel, Ordering::Acquire)
            .is_ok();
        if abandoned {
            self.dead.store(true, Ordering::Release);
        }
        abandoned
    }

    /// Producer side: the reopened stream acknowledged and no later failure
    /// landed, so the reply takes the same ring back. Queued frames stay where
    /// they were, so playback resumes on the frame the old stream stopped at.
    /// The adoption the new callback already made is kept.
    fn commit_reopen(&self, epoch: u64, revision: u64) -> bool {
        let mut fault = self.fault.lock().unwrap_or_else(|error| error.into_inner());
        if self.epoch.load(Ordering::Acquire) != epoch
            || self.fault_revision.load(Ordering::Acquire) != revision
        {
            return false;
        }
        *fault = None;
        self.dead.store(false, Ordering::Release);
        true
    }

    fn is_dead(&self) -> bool {
        self.dead.load(Ordering::Acquire)
    }

    fn fault(&self) -> String {
        self.fault
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .clone()
            .unwrap_or_else(|| "no-output-device: the stream stopped".to_string())
    }
}

/// When a reply's audio actually reached the device.
///
/// The playback callback records the first frame it hands over, so the barge-in
/// gate arms when there is something to cancel, not when the microphone opens:
/// synthesising a reply takes between half a second (one word) and two seconds
/// (a short sentence), and a cough in that window used to look like an
/// interruption of a reply nobody had heard yet.
///
/// The origin is this process's playback device, so `since_start_ms` is a
/// duration since the reply's first frame, not a wall-clock timestamp.
///
/// The clock belongs to one reply generation at a time, the same token the ring
/// uses. A worker that returns after its reply was replaced therefore cannot
/// arm or disarm the reply that replaced it: every transition names the
/// generation it is for, and a stale name is ignored.
pub struct PlaybackClock {
    origin: Instant,
    /// Generation of the reply this clock describes, or zero before the first.
    owner: AtomicU64,
    /// Microseconds since `origin` of the first frame of the current reply, or
    /// zero before one has been handed over.
    started_us: AtomicU64,
    /// Set when the reply ends, however it ends.
    finished: AtomicBool,
}

impl PlaybackClock {
    fn new() -> Self {
        Self {
            origin: Instant::now(),
            owner: AtomicU64::new(0),
            started_us: AtomicU64::new(0),
            finished: AtomicBool::new(false),
        }
    }

    /// Called from the audio callback for every frame it takes out of the ring.
    /// `generation` is the epoch that queued the frame; a frame from a filler
    /// or an older reply cannot start the current reply's clock. After the
    /// first frame of the owning reply this is two relaxed/acquire loads; it
    /// takes no lock, allocates nothing and logs nothing.
    fn mark_started(&self, generation: u64) {
        if self.owner.load(Ordering::Acquire) != generation {
            return;
        }
        if self.started_us.load(Ordering::Relaxed) == 0 {
            let micros = self.origin.elapsed().as_micros() as u64;
            self.started_us.store(micros.max(1), Ordering::Relaxed);
        }
    }

    /// Producer side: `generation` owns the device, and nothing has been handed
    /// to it yet.
    fn arm(&self, generation: u64) {
        self.owner.store(generation, Ordering::Release);
        self.started_us.store(0, Ordering::Relaxed);
        self.finished.store(false, Ordering::Release);
    }

    /// Producer side: `generation` is over, so nothing it owns is playing. A
    /// stale generation is ignored rather than applied to the reply that now
    /// owns the clock.
    fn finish(&self, generation: u64) {
        if self.owner.load(Ordering::Acquire) == generation {
            self.finished.store(true, Ordering::Release);
        }
    }

    /// Milliseconds from the reply's first frame to now, or `None` when the
    /// reply has not reached the device yet.
    #[allow(dead_code)]
    pub fn since_start_ms(&self) -> Option<u64> {
        let started = self.started_us.load(Ordering::Acquire);
        if started == 0 {
            return None;
        }
        let now = self.origin.elapsed().as_micros() as u64;
        Some(now.saturating_sub(started) / 1_000)
    }

    /// Whether this reply is playing right now: it has reached the device and
    /// has not ended.
    #[allow(dead_code)]
    pub fn is_active(&self) -> bool {
        self.since_start_ms().is_some() && !self.finished.load(Ordering::Acquire)
    }
}

/// What an interruptible capture loop needs from the reply it cancels: the
/// frames being played, and when they began.
///
/// Desktop and Android build the same reference from the same callback. The
/// desktop live capture and the Android phone call both cancel their capture
/// against the tap and read the clock to know when the reply is reaching the
/// speaker.
#[allow(dead_code)]
pub(crate) struct RenderReference {
    pub tap: Arc<SampleTap>,
    pub clock: Arc<PlaybackClock>,
}

/// Asks the audio thread to rebuild the output stream on the default device.
/// `owner_epoch` names the reply asking, `consumer_epoch` is the epoch the new
/// callback starts from (the reply's generation to resume it, or zero to adopt
/// the ring's current generation), and `token` is the stream lease: a stream
/// whose token is no longer current is muted so a timed-out reopen cannot play
/// anything.
type Reopen = Box<dyn Fn(u64, u64, u64) -> SpeechResult<()> + Send>;

/// The device side of one reply.
struct Playback {
    ring: Ring,
    /// What the device is playing, for the echo canceller.
    render: Arc<SampleTap>,
    /// When the current reply's audio started, for the barge-in gate.
    clock: Arc<PlaybackClock>,
    rate: u32,
    /// How long silence means the stream is gone rather than quiet.
    stall: Duration,
    /// Set by `start_playback` to the audio thread's stream-rebuild request.
    /// Absent in unit tests that construct a device-less playback.
    reopen: Mutex<Option<Reopen>>,
    /// Lock-free mirror of `reopen.is_some()`, so a reply can reserve its
    /// stream lease while another reply is inside the reopen hook.
    reopen_installed: AtomicBool,
    /// Last stream lease handed out. Every reservation gets a fresh value so
    /// an older reply can never revoke a newer reply's lease.
    stream_seq: AtomicU64,
    /// Lease of the one output stream allowed to take frames from the ring,
    /// or zero when no stream is leased. A reopen reserves a new lease; a
    /// reply only releases the lease it reserved itself.
    stream_lease: AtomicU64,
}

impl Playback {
    fn new(rate: u32, stall: Duration) -> Self {
        Self {
            ring: Ring::new(rate as usize * RING_SECONDS),
            render: Arc::new(SampleTap::new(rate, rate as usize * RENDER_TAP_SECONDS)),
            clock: Arc::new(PlaybackClock::new()),
            rate,
            stall,
            reopen: Mutex::new(None),
            reopen_installed: AtomicBool::new(false),
            stream_seq: AtomicU64::new(1),
            stream_lease: AtomicU64::new(1),
        }
    }

    fn install_reopen(&self, reopen: impl Fn(u64, u64, u64) -> SpeechResult<()> + Send + 'static) {
        *self
            .reopen
            .lock()
            .unwrap_or_else(|error| error.into_inner()) = Some(Box::new(reopen));
        self.reopen_installed.store(true, Ordering::Release);
    }

    /// Whether `start_playback` gave this playback a stream-rebuild hook.
    fn has_reopen(&self) -> bool {
        self.reopen_installed.load(Ordering::Acquire)
    }

    /// Producer/control thread only. `None` when no device owns this playback
    /// (unit tests without the reopen hook), which keeps the pre-recovery error.
    fn try_reopen(
        &self,
        owner_epoch: u64,
        consumer_epoch: u64,
        token: u64,
    ) -> Option<SpeechResult<()>> {
        let reopen = self
            .reopen
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        reopen
            .as_ref()
            .map(|reopen| reopen(owner_epoch, consumer_epoch, token))
    }

    /// Lease the initial stream opened by `start_playback`.
    fn stream_token(&self) -> u64 {
        self.stream_lease.load(Ordering::Acquire)
    }

    /// Producer only: reserve the next stream lease for a reopen request.
    /// The newest reservation owns the lease, so two overlapping replies
    /// cannot revoke each other's stream.
    fn next_stream_token(&self) -> u64 {
        let token = self.stream_seq.fetch_add(1, Ordering::AcqRel) + 1;
        self.stream_lease.fetch_max(token, Ordering::AcqRel);
        token
    }

    /// Producer only: release `token` only if it is still the current lease.
    /// Returns false when another reply has since reserved its own lease.
    fn release_stream(&self, token: u64) -> bool {
        token != 0
            && self
                .stream_lease
                .compare_exchange(token, 0, Ordering::AcqRel, Ordering::Acquire)
                .is_ok()
    }

    /// Producer only: give a lease back when its reply released it just as a
    /// new reply took the ring and no newer stream was reserved. The new
    /// reply keeps playing on the same hardware stream.
    fn restore_stream(&self, token: u64) {
        let _ = self
            .stream_lease
            .compare_exchange(0, token, Ordering::AcqRel, Ordering::Acquire);
    }

    fn stream_is_current(&self, token: u64) -> bool {
        token != 0 && self.stream_lease.load(Ordering::Acquire) == token
    }

    #[allow(dead_code)]
    fn reference(&self) -> RenderReference {
        RenderReference {
            tap: Arc::clone(&self.render),
            clock: Arc::clone(&self.clock),
        }
    }
}

/// One reply's view of the audio path.
///
/// Split from the queue so it can be tested without a device or a model: a test
/// sink records what is queued and when the queue has drained, which is what the
/// pipeline is asserted against.
trait PlaybackSink: Sync {
    /// Queues a whole segment and returns the frame count the device will have
    /// taken when it is finished. `None` means the reply was interrupted.
    fn enqueue(&self, samples: &[f32], job: &Job) -> SpeechResult<Option<u64>>;

    /// Queues one piece of a segment whose PCM keeps arriving. A sink whose
    /// output runs at a different rate carries its resampler across calls; a
    /// sink that only queues whole clips treats the piece as a clip.
    fn enqueue_stream(&self, samples: &[f32], job: &Job) -> SpeechResult<Option<u64>> {
        self.enqueue(samples, job)
    }

    /// Flushes the trailing frames a streaming resampler held back. A sink
    /// with no carry-over has nothing to flush.
    fn finish_stream(&self, _job: &Job) -> SpeechResult<Option<u64>> {
        Ok(None)
    }

    /// Waits until the device has taken `target` frames.
    fn drain(&self, target: u64, job: &Job) -> SpeechResult<PlayOutcome>;

    /// Frames the device has taken so far. The state monitor reads it to name
    /// the segment that is playing, not the one that is merely queued.
    fn played(&self) -> u64;

    /// Absolute frame position where the audio most recently queued by this
    /// sink begins, when the sink can name it. A deferred reply appends behind
    /// a filler tail, so its first frame starts after that queued tail rather
    /// than at the current played cursor.
    fn last_enqueued_start(&self) -> Option<u64> {
        None
    }

    /// Names the segment the producer is about to queue, so device-loss logs
    /// carry the segment index as well as the frame counts.
    fn begin_segment(&self, _index: usize) {}

    /// Frames queued but not yet played, for the waiting log numbers.
    fn queued(&self) -> u64 {
        0
    }

    /// Polls the output while the producer waits for the next sentence. A real
    /// sink checks queued audio for a device that stopped consuming it and
    /// runs the reopen path; a fake sink with no device clock does nothing.
    /// Only a device that fails to consume queued audio faults here, so a dry
    /// ring waiting for the network never fails.
    fn poll_wait(&self, _job: &Job, _waiting_for: usize) -> SpeechResult<()> {
        Ok(())
    }
}

/// How many times one reply may ask for its output device to be reopened. A
/// route change disconnects the old stream once; if the new route goes away
/// too, the reply ends with a reason that names the lost device.
const REOPEN_BUDGET: usize = 1;

fn device_lost_reason(reason: &str) -> String {
    let detail = reason
        .strip_prefix("no-output-device:")
        .map(str::trim)
        .filter(|detail| !detail.is_empty());
    match detail {
        Some(detail) => format!(
            "no-output-device: the output device was lost while playing the reply: {detail}"
        ),
        None => "no-output-device: the output device was lost while playing the reply".to_string(),
    }
}

/// A streaming reply that opened while a filler was still audible.
///
/// The device is opened early (so the cold-start cost stays hidden), but the
/// ring stays with the filler until the reply has a real frame to queue. The
/// first non-empty chunk calls [`SpeechState::claim_stream`], which hands the
/// ring write epoch to the reply; any filler tail already queued stays ahead of
/// the reply frames, which append behind it.
struct DeferredClaim {
    state: SpeechState,
    job: Arc<Job>,
    claimed: AtomicBool,
}

struct AudioSink {
    playback: Arc<Playback>,
    /// Reopens already spent by this reply.
    reopens: AtomicUsize,
    /// Whether the device has already adopted this reply, so a later loss
    /// resumes its queued frames rather than starting it afresh.
    started: AtomicBool,
    /// Stream lease this reply holds: the initial stream's lease, or the one
    /// it reserved for its own reopen.
    token: AtomicU64,
    /// Resampler for the first, streamed segment, carried across its chunks so
    /// a non-integer ratio keeps its fractional position and its last frame.
    stream: Mutex<Option<StreamingResampler>>,
    /// Segment the producer is queueing, for the device-loss log line.
    segment: AtomicUsize,
    /// Progress watchdog used while the producer waits for the next sentence.
    wait: Mutex<Option<Progress>>,
    /// Absolute frame position where the last pushed PCM began, or
    /// `NEVER_ENQUEUED` before the sink has pushed a frame.
    last_start: AtomicU64,
    /// Set only for a reply opened above a filler: the ring is claimed at the
    /// first audible frame rather than at stream open.
    deferred: Option<DeferredClaim>,
}

/// Sentinel for [`AudioSink::last_start`] before its first push.
const NEVER_ENQUEUED: u64 = u64::MAX;

impl AudioSink {
    fn new(playback: Arc<Playback>) -> Self {
        let token = playback.stream_token();
        Self {
            playback,
            reopens: AtomicUsize::new(0),
            started: AtomicBool::new(false),
            token: AtomicU64::new(token),
            stream: Mutex::new(None),
            segment: AtomicUsize::new(0),
            wait: Mutex::new(None),
            last_start: AtomicU64::new(NEVER_ENQUEUED),
            deferred: None,
        }
    }

    /// A sink whose reply waits for its first audible frame before taking the
    /// ring from the filler that is still playing.
    fn new_deferred(playback: Arc<Playback>, state: SpeechState, job: Arc<Job>) -> Self {
        Self {
            deferred: Some(DeferredClaim {
                state,
                job,
                claimed: AtomicBool::new(false),
            }),
            ..Self::new(playback)
        }
    }

    /// Whether a deferred reply is still waiting to claim the ring.
    fn deferred_pending(&self) -> bool {
        self.deferred
            .as_ref()
            .is_some_and(|deferred| !deferred.claimed.load(Ordering::Acquire))
    }

    /// Performs the deferred rendezvous once, as the first non-empty reply
    /// frame is about to be queued. A non-deferred sink is always ready.
    fn claim_deferred(&self, job: &Job) -> SpeechResult<bool> {
        let Some(deferred) = self.deferred.as_ref() else {
            return Ok(true);
        };
        if deferred.claimed.load(Ordering::Acquire) {
            return Ok(true);
        }
        if !std::ptr::eq(deferred.job.as_ref(), job) {
            return Ok(true);
        }
        if job.cancelled() {
            return Ok(false);
        }
        if !deferred.state.claim_stream(&deferred.job) {
            return Ok(false);
        }
        deferred.claimed.store(true, Ordering::Release);
        Ok(true)
    }

    /// Numbers that tell network starvation from device loss: which segment was
    /// being queued, how many frames the device has played, how many are still
    /// queued, and how long nothing moved.
    fn loss_numbers(&self, ring: &Ring, waited: Duration) -> String {
        format!(
            "segment {}, played {} frame(s), {} queued, waited {} ms",
            self.segment.load(Ordering::Relaxed),
            ring.played.load(Ordering::Relaxed),
            ring.queued(),
            waited.as_millis()
        )
    }

    /// Producer/control thread: release this reply's own lease and retire its
    /// epoch, but only while both are still its own. If another reply took the
    /// ring or reserved a newer stream, cleanup belongs to that reply and this
    /// one leaves the lease and ring untouched.
    fn release_owned(&self, ring: &Ring, generation: u64, token: u64) {
        if ring.epoch() != generation {
            return;
        }
        if !self.playback.release_stream(token) {
            return;
        }
        if !ring.abandon(generation) && ring.epoch() != RETIRED_EPOCH {
            // A new reply took the ring between the epoch check and the CAS;
            // it is still playing on this stream, so give the lease back.
            self.playback.restore_stream(token);
        }
    }

    /// Producer/control thread: reopen the default output device once per
    /// reply. `fresh` is a stream that died before it adopted the reply, so
    /// the replacement must adopt the ring afresh; otherwise the reply is
    /// already playing and the replacement resumes the queued frames.
    fn recover(&self, ring: &Ring, job: &Job, fresh: bool, waited: Duration) -> SpeechResult<()> {
        let fault = ring.fault();
        let revision = ring.fault_revision();
        let numbers = self.loss_numbers(ring, waited);
        let attempt = self.reopens.fetch_add(1, Ordering::SeqCst);
        if attempt >= REOPEN_BUDGET {
            log::warn!("Read-aloud output device lost again after reopen: {fault} ({numbers})");
            let token = self.token.load(Ordering::Acquire);
            self.release_owned(ring, job.generation, token);
            return Err(device_lost_reason(&fault));
        }
        log::warn!("Read-aloud output device lost, reopening: {fault} ({numbers})");
        if !self.playback.has_reopen() {
            return Err(fault);
        }
        let consumer_epoch = if fresh { 0 } else { job.generation };
        let token = self.playback.next_stream_token();
        self.token.store(token, Ordering::Release);
        // The ring stays dead until the audio thread acknowledges that the new
        // stream is playing, and the caller commits only if the reply still
        // owns the ring and no later error landed. A timeout or a failed reopen
        // retires this reply's own epoch and releases only its own lease
        // before returning, so a stream that finishes late stays muted and
        // cannot touch a later reply.
        match self
            .playback
            .try_reopen(job.generation, consumer_epoch, token)
        {
            None => {
                self.release_owned(ring, job.generation, token);
                Err(fault)
            }
            Some(Err(error)) => {
                log::warn!("Read-aloud output device reopen failed: {error} ({numbers})");
                self.release_owned(ring, job.generation, token);
                Err(device_lost_reason(&error))
            }
            Some(Ok(())) => {
                if !ring.commit_reopen(job.generation, revision) {
                    if ring.epoch() != job.generation {
                        // Another reply owns the ring now. Whether it reserved
                        // a newer stream or is using this one, the lease is not
                        // ours to release.
                        return Ok(());
                    }
                    let fault = ring.fault();
                    self.release_owned(ring, job.generation, token);
                    return Err(device_lost_reason(&fault));
                }
                log::info!("Read-aloud output device reopened; continuing the reply ({numbers})");
                Ok(())
            }
        }
    }

    /// Waits until the ring is alive and adopted by this reply. Returns false
    /// when the reply was interrupted before it could queue anything.
    fn prepare(&self, job: &Job) -> SpeechResult<bool> {
        self.prepare_with(job, true)
    }

    /// A deferred reply's handoff keeps the filler tail queued and appends its
    /// frames behind it, so it must not wait for the callback to adopt: the
    /// callback can keep playing the filler tail while the reply pushes. The
    /// ring still has to be alive and owned by this reply.
    fn prepare_handoff(&self, job: &Job) -> SpeechResult<bool> {
        self.prepare_with(job, false)
    }

    fn prepare_with(&self, job: &Job, await_adoption: bool) -> SpeechResult<bool> {
        let ring = &self.playback.ring;
        if ring.is_dead() {
            if job.cancelled() || ring.epoch() != job.generation {
                return Ok(false);
            }
            self.recover(
                ring,
                job,
                !self.started.load(Ordering::Acquire),
                Duration::ZERO,
            )?;
        }
        loop {
            if job.cancelled() || ring.epoch() != job.generation {
                return Ok(false);
            }
            if !await_adoption {
                return Ok(true);
            }
            match ring.await_adoption(job.generation, self.playback.stall) {
                Adoption::Ready => return Ok(true),
                Adoption::Cancelled => return Ok(false),
                Adoption::Dead(_) => {
                    if job.cancelled() || ring.epoch() != job.generation {
                        return Ok(false);
                    }
                    self.recover(
                        ring,
                        job,
                        !self.started.load(Ordering::Acquire),
                        Duration::ZERO,
                    )?;
                }
            }
        }
    }

    /// Queues PCM already at the device rate and returns the frame count the
    /// device will have taken when it is finished.
    fn push_pcm(&self, pcm: &[f32], job: &Job) -> SpeechResult<Option<u64>> {
        let ring = &self.playback.ring;
        self.started.store(true, Ordering::Release);
        // Every frame already queued still plays before this segment ends, so
        // both the start and the target count the backlog as well as the new
        // segment. The start is where this PCM's first frame will be heard; a
        // deferred reply appends behind the filler tail.
        let start = ring.played.load(Ordering::Relaxed) + ring.queued() as u64;
        self.last_start.store(start, Ordering::Release);
        let target = start + pcm.len() as u64;
        let mut progress = Progress::new(ring);

        let mut index = 0;
        while index < pcm.len() {
            if job.cancelled() || ring.epoch() != job.generation {
                return Ok(None);
            }
            match ring.push(pcm[index], job.generation) {
                Push::Queued => index += 1,
                Push::Stale => return Ok(None),
                Push::Dead => {
                    if job.cancelled() || ring.epoch() != job.generation {
                        return Ok(None);
                    }
                    let waited = progress.elapsed();
                    self.recover(ring, job, false, waited)?;
                    progress = Progress::new(ring);
                }
                Push::Full => {
                    if let Some((_, waited)) = progress.watch(ring, self.playback.stall) {
                        if job.cancelled() || ring.epoch() != job.generation {
                            return Ok(None);
                        }
                        self.recover(ring, job, false, waited)?;
                        progress = Progress::new(ring);
                        continue;
                    }
                    thread::sleep(DRAIN_POLL);
                }
            }
        }
        Ok(Some(target))
    }
}

impl PlaybackSink for AudioSink {
    fn enqueue(&self, samples: &[f32], job: &Job) -> SpeechResult<Option<u64>> {
        let deferred = self.deferred.is_some();
        if !deferred && !self.prepare(job)? {
            return Ok(None);
        }
        let pcm = resample(samples, MODEL_RATE, self.playback.rate);
        if pcm.is_empty() {
            let ring = &self.playback.ring;
            return Ok(Some(if self.deferred_pending() {
                ring.played.load(Ordering::Relaxed)
            } else {
                ring.played.load(Ordering::Relaxed) + ring.queued() as u64
            }));
        }
        if deferred {
            if !self.claim_deferred(job)? {
                return Ok(None);
            }
            if !self.prepare_handoff(job)? {
                return Ok(None);
            }
        }
        self.push_pcm(&pcm, job)
    }

    fn enqueue_stream(&self, samples: &[f32], job: &Job) -> SpeechResult<Option<u64>> {
        let deferred = self.deferred.is_some();
        if !deferred && !self.prepare(job)? {
            return Ok(None);
        }
        let mut pcm = Vec::new();
        {
            let mut slot = self
                .stream
                .lock()
                .unwrap_or_else(|error| error.into_inner());
            let resampler =
                slot.get_or_insert_with(|| StreamingResampler::new(MODEL_RATE, self.playback.rate));
            resampler.push(samples);
            resampler.drain_into(&mut pcm);
        }
        if pcm.is_empty() {
            let ring = &self.playback.ring;
            // A deferred reply has not taken the ring yet; the filler's queued
            // frames are not this reply's cursor.
            let target = if self.deferred_pending() {
                ring.played.load(Ordering::Relaxed)
            } else {
                ring.played.load(Ordering::Relaxed) + ring.queued() as u64
            };
            return Ok(Some(target));
        }
        if deferred {
            if !self.claim_deferred(job)? {
                return Ok(None);
            }
            if !self.prepare_handoff(job)? {
                return Ok(None);
            }
        }
        self.push_pcm(&pcm, job)
    }

    fn finish_stream(&self, job: &Job) -> SpeechResult<Option<u64>> {
        let mut resampler = self
            .stream
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .take();
        let Some(resampler) = resampler.as_mut() else {
            return Ok(None);
        };
        let mut pcm = Vec::new();
        resampler.finish_into(&mut pcm);
        if pcm.is_empty() {
            return Ok(None);
        }
        if self.deferred.is_some() {
            if !self.claim_deferred(job)? {
                return Ok(None);
            }
            if !self.prepare_handoff(job)? {
                return Ok(None);
            }
        } else if !self.prepare(job)? {
            return Ok(None);
        }
        self.push_pcm(&pcm, job)
    }

    fn drain(&self, target: u64, job: &Job) -> SpeechResult<PlayOutcome> {
        let ring = &self.playback.ring;
        let mut progress = Progress::new(ring);
        while ring.played.load(Ordering::Relaxed) < target {
            if job.cancelled() || ring.epoch() != job.generation {
                return Ok(PlayOutcome::Cancelled);
            }
            if let Some((_, waited)) = progress.watch(ring, self.playback.stall) {
                if job.cancelled() || ring.epoch() != job.generation {
                    return Ok(PlayOutcome::Cancelled);
                }
                self.recover(ring, job, false, waited)?;
                progress = Progress::new(ring);
                continue;
            }
            thread::sleep(DRAIN_POLL);
        }
        Ok(PlayOutcome::Played)
    }

    fn played(&self) -> u64 {
        self.playback.ring.played.load(Ordering::Relaxed)
    }

    fn last_enqueued_start(&self) -> Option<u64> {
        let start = self.last_start.load(Ordering::Acquire);
        (start != NEVER_ENQUEUED).then_some(start)
    }

    fn begin_segment(&self, index: usize) {
        self.segment.store(index, Ordering::Relaxed);
    }

    fn queued(&self) -> u64 {
        self.playback.ring.queued() as u64
    }

    fn poll_wait(&self, job: &Job, waiting_for: usize) -> SpeechResult<()> {
        let ring = &self.playback.ring;
        if job.cancelled() || ring.epoch() != job.generation {
            return Ok(());
        }
        if ring.is_dead() {
            let waited = self
                .wait
                .lock()
                .unwrap_or_else(|error| error.into_inner())
                .as_ref()
                .map(Progress::elapsed)
                .unwrap_or(Duration::ZERO);
            self.segment.store(waiting_for, Ordering::Relaxed);
            let result = self.recover(ring, job, false, waited);
            *self.wait.lock().unwrap_or_else(|error| error.into_inner()) = None;
            return result;
        }
        let stall = self.playback.stall;
        let detected = {
            let mut slot = self.wait.lock().unwrap_or_else(|error| error.into_inner());
            if ring.queued() == 0 {
                // Nothing is queued: the device is idle while the next
                // sentence is in flight, not stalled.
                *slot = None;
                return Ok(());
            }
            let progress = slot.get_or_insert_with(|| Progress::new(ring));
            progress.watch(ring, stall)
        };
        let Some((_, waited)) = detected else {
            return Ok(());
        };
        if job.cancelled() || ring.epoch() != job.generation {
            return Ok(());
        }
        self.segment.store(waiting_for, Ordering::Relaxed);
        let result = self.recover(ring, job, false, waited);
        *self.wait.lock().unwrap_or_else(|error| error.into_inner()) = None;
        result
    }
}

/// Detects a stream that stopped calling back. Progress is the only evidence:
/// a device that was unplugged and one that is merely quiet look the same, and
/// the reply is the only thing that knows the difference.
struct Progress {
    last: u64,
    since: Instant,
}

impl Progress {
    fn new(ring: &Ring) -> Self {
        Self {
            last: ring.played.load(Ordering::Relaxed),
            since: Instant::now(),
        }
    }

    /// How long playback has not moved since the last observed frame.
    fn elapsed(&self) -> Duration {
        self.since.elapsed()
    }

    /// Returns the reason and how long nothing moved when the stream stopped
    /// calling back for the stall window.
    fn watch(&mut self, ring: &Ring, stall: Duration) -> Option<(String, Duration)> {
        if ring.is_dead() {
            return Some((ring.fault(), self.since.elapsed()));
        }
        let played = ring.played.load(Ordering::Relaxed);
        if played != self.last {
            self.last = played;
            self.since = Instant::now();
            return None;
        }
        let waited = self.since.elapsed();
        (waited > stall).then(|| {
            let reason = "no-output-device: the stream stopped calling back".to_string();
            ring.fail(reason.clone());
            (reason, waited)
        })
    }
}

/// Resamples mono to the device rate.
///
/// Upsampling (24 kHz into 44.1 or 48 kHz, the usual case) interpolates between
/// the two nearest input samples, and a linear interpolation of an upsampled
/// signal folds nothing back.
///
/// Downsampling only happens on a device below 24 kHz (22.05 kHz, 16 kHz). There
/// each output frame is the mean of the input samples its window covers, weighted
/// by how much of each falls inside it. That is a box average: it keeps the
/// duration and the pitch right for a non-integer ratio, and it attenuates the
/// fold region by a few dB, which is cheap and imperfect rather than a real
/// anti-alias filter.
pub(crate) fn resample(samples: &[f32], from: u32, to: u32) -> Vec<f32> {
    if from == to || samples.is_empty() {
        return samples.to_vec();
    }

    let ratio = f64::from(from) / f64::from(to);
    let length = (samples.len() as f64 / ratio).floor() as usize;
    let mut out = Vec::with_capacity(length);

    for index in 0..length {
        let start = index as f64 * ratio;
        let end = start + ratio;
        if ratio <= 1.0 {
            let left = start.floor() as usize;
            let right = (left + 1).min(samples.len() - 1);
            let weight = (start - left as f64) as f32;
            out.push(samples[left] * (1.0 - weight) + samples[right] * weight);
            continue;
        }

        let first = start.floor() as usize;
        let last = ((end.ceil() as usize).min(samples.len())).max(first + 1);
        let mut sum = 0.0_f64;
        let mut covered = 0.0_f64;
        for (position, sample) in samples.iter().enumerate().take(last).skip(first) {
            let low = (position as f64).max(start);
            let high = ((position + 1) as f64).min(end);
            let share = (high - low).max(0.0);
            sum += f64::from(*sample) * share;
            covered += share;
        }
        out.push(if covered > 0.0 {
            (sum / covered) as f32
        } else {
            samples[first]
        });
    }
    out
}

/// [`resample`] fed one chunk at a time.
///
/// A chunked resample must carry the fractional read position across calls.
/// `resample` computes `floor(len / ratio)` for each buffer it is given, so at a
/// non-integer rate (44.1 kHz into 16 kHz is 2.75625) every chunk loses its
/// fractional remainder and the output advances more slowly than real time. For
/// a render reference that is a growing lead the canceller cannot recover from:
/// it would zero-fill the shortfall instead of reporting a hole.
///
/// This keeps the input samples the next window still needs and the exact
/// fractional position, and produces the same values [`resample`] would for the
/// same stream. Only the trailing output whose window the stream has not
/// finished is held back — two samples at most, at the end of the whole stream,
/// not one lost sample per chunk.
pub(crate) struct StreamingResampler {
    from: u32,
    to: u32,
    ratio: f64,
    /// Output produced so far.
    out: Vec<f32>,
    /// Input the next output still needs, and the whole-stream index of `raw[0]`.
    raw: Vec<f32>,
    base: usize,
    /// Input samples pushed, and output samples produced, as absolute counts.
    fed: usize,
    produced: usize,
}

impl StreamingResampler {
    pub(crate) fn new(from: u32, to: u32) -> Self {
        Self {
            from,
            to,
            ratio: f64::from(from) / f64::from(to),
            out: Vec::new(),
            raw: Vec::new(),
            base: 0,
            fed: 0,
            produced: 0,
        }
    }

    /// The samples produced so far. Complete for everything except the trailing
    /// window that the next push settles.
    #[cfg(test)]
    pub(crate) fn samples(&self) -> &[f32] {
        &self.out
    }

    pub(crate) fn push(&mut self, input: &[f32]) {
        if input.is_empty() {
            return;
        }
        if self.from == self.to {
            self.out.extend_from_slice(input);
            self.fed += input.len();
            return;
        }

        self.raw.extend_from_slice(input);
        self.fed += input.len();
        loop {
            let start = self.produced as f64 * self.ratio;
            if self.ratio <= 1.0 {
                // Interpolate between the two samples around the position; the
                // right-hand one has to be here before this output exists.
                let left = start.floor() as usize;
                if left + 1 >= self.fed {
                    break;
                }
                let weight = (start - left as f64) as f32;
                let low = self.raw[left - self.base];
                let high = self.raw[left + 1 - self.base];
                self.out.push(low * (1.0 - weight) + high * weight);
                self.produced += 1;
                continue;
            }

            let end = start + self.ratio;
            // Wait for the whole window: the box average covers [start, end).
            let last = end.ceil() as usize;
            if last > self.fed {
                break;
            }
            let first = start.floor() as usize;
            let mut sum = 0.0_f64;
            let mut covered = 0.0_f64;
            for position in first..last {
                let low = (position as f64).max(start);
                let high = ((position + 1) as f64).min(end);
                let share = (high - low).max(0.0);
                sum += f64::from(self.raw[position - self.base]) * share;
                covered += share;
            }
            self.out.push(if covered > 0.0 {
                (sum / covered) as f32
            } else {
                self.raw[first - self.base]
            });
            self.produced += 1;
        }

        // Drop input no future window can read.
        let next = (self.produced as f64 * self.ratio).floor() as usize;
        let drop = next.saturating_sub(self.base);
        if drop > 0 {
            self.raw.drain(..drop);
            self.base += drop;
        }
    }

    /// Moves the produced samples into `out`, so a caller that consumes as it
    /// goes does not accumulate the whole stream. The counters are absolute, so
    /// the next push continues exactly where this one stopped.
    pub(crate) fn drain_into(&mut self, out: &mut Vec<f32>) {
        out.append(&mut self.out);
    }

    /// Finishes the stream: produces the trailing outputs the whole-buffer
    /// rule defines for the input fed so far and moves them into `out`. This is
    /// what makes the generated samples equal `resample` in both count and
    /// values, with no frame lost at the end of the stream.
    pub(crate) fn finish_into(&mut self, out: &mut Vec<f32>) {
        if self.from == self.to {
            self.drain_into(out);
            return;
        }
        let target = (self.fed as f64 / self.ratio).floor() as usize;
        while self.produced < target {
            let start = self.produced as f64 * self.ratio;
            if self.ratio <= 1.0 {
                let left = start.floor() as usize;
                let right = (left + 1).min(self.fed - 1);
                let weight = (start - left as f64) as f32;
                let low = self.raw[left - self.base];
                let high = self.raw[right - self.base];
                self.out.push(low * (1.0 - weight) + high * weight);
            } else {
                let end = start + self.ratio;
                let first = start.floor() as usize;
                let last = ((end.ceil() as usize).min(self.fed)).max(first + 1);
                let mut sum = 0.0_f64;
                let mut covered = 0.0_f64;
                for position in first..last {
                    let low = (position as f64).max(start);
                    let high = ((position + 1) as f64).min(end);
                    let share = (high - low).max(0.0);
                    sum += f64::from(self.raw[position - self.base]) * share;
                    covered += share;
                }
                self.out.push(if covered > 0.0 {
                    (sum / covered) as f32
                } else {
                    self.raw[first - self.base]
                });
            }
            self.produced += 1;
        }
        self.raw.clear();
        self.base = self.fed;
        self.drain_into(out);
    }
}

/// One frame of the playback callback: the next sample for the device, with the
/// reply's first frame recorded on the clock.
///
/// Split from the stream closure so the wiring (`pop` → `mark_started`) can be
/// tested without a device; the closure runs on the real-time thread, so this
/// must stay a couple of atomics and a branch.
fn take_frame(playback: &Playback) -> f32 {
    match playback.ring.pop() {
        Some((sample, epoch)) => {
            // The first frame of a reply is what arms the barge-in gate, so it
            // is recorded here and not when the reply was claimed. The frame's
            // own epoch keeps a filler tail from arming the reply's clock.
            playback.clock.mark_started(epoch);
            sample
        }
        None => 0.0,
    }
}

/// One output stream's half of the callback state.
///
/// It runs on the real-time thread: every field is a plain value or an atomic
/// read, so it takes no lock, allocates nothing and never blocks. It refuses to
/// touch the ring while its stream lease is revoked or the ring is dead, so a
/// late or retired stream can only emit silence.
struct StreamConsumer {
    playback: Arc<Playback>,
    consumer_epoch: u64,
    token: u64,
    channels: usize,
    muted: bool,
}

impl StreamConsumer {
    fn new(playback: Arc<Playback>, start_epoch: u64, token: u64, channels: usize) -> Self {
        Self {
            playback,
            consumer_epoch: start_epoch,
            token,
            channels,
            muted: false,
        }
    }

    /// Called once per device buffer before its frames are filled.
    fn begin_buffer(&mut self) {
        if !self.playback.stream_is_current(self.token) {
            self.muted = true;
            return;
        }
        self.muted = false;
        let epoch = self.playback.ring.epoch();
        if epoch != self.consumer_epoch {
            self.consumer_epoch = epoch;
            self.playback.ring.adopt(epoch);
        }
    }

    fn next_sample(&mut self) -> f32 {
        if self.muted || self.playback.ring.is_dead() {
            return 0.0;
        }
        take_frame(&self.playback)
    }
}

/// What the stream's error callback should do with a backend error.
#[derive(Debug, Clone, PartialEq, Eq)]
enum PlaybackFault {
    /// A transient glitch or an in-place reroute: the stream is still live.
    Ignored,
    /// The output device went away; the reason names the loss.
    Lost(String),
}

/// Classifies one backend error. Transient underruns and a route change the
/// backend kept alive are not device loss: failing the stream there would
/// reopen a live route.
fn classify_playback_error(error: &cpal::Error) -> PlaybackFault {
    match error.kind() {
        cpal::ErrorKind::Xrun => {
            log::debug!("Read-aloud playback glitch: {error}");
            PlaybackFault::Ignored
        }
        cpal::ErrorKind::DeviceChanged => {
            log::info!("Read-aloud output route changed in place: {error}");
            PlaybackFault::Ignored
        }
        _ => {
            log::warn!("Read-aloud playback error: {error}");
            PlaybackFault::Lost(format!("no-output-device: {error}"))
        }
    }
}

/// Error callback for one stream. Not the data callback, so the lock inside
/// `fail` and the log allocation are allowed here.
fn handle_playback_error(playback: &Playback, token: u64, error: cpal::Error) {
    match classify_playback_error(&error) {
        PlaybackFault::Ignored => {}
        PlaybackFault::Lost(reason) => {
            if playback.stream_is_current(token) {
                playback.ring.fail(reason);
            } else {
                log::debug!("Read-aloud stale stream error ignored: {error}");
            }
        }
    }
}

/// The part of an output device that `build_stream` needs: build a stream for
/// one sample type from a data callback that only sees the buffer. The real
/// implementation forwards to cpal; a unit test can drive `build_stream` with
/// a device that invokes the callback once without an audio host.
trait OutputDevice {
    type Stream;

    fn open_output<T, D, E>(
        &self,
        config: &cpal::StreamConfig,
        data: D,
        error: E,
    ) -> Result<Self::Stream, cpal::Error>
    where
        T: cpal::SizedSample,
        D: FnMut(&mut [T]) + Send + 'static,
        E: FnMut(cpal::Error) + Send + 'static;
}

impl OutputDevice for cpal::Device {
    type Stream = cpal::Stream;

    fn open_output<T, D, E>(
        &self,
        config: &cpal::StreamConfig,
        mut data: D,
        error: E,
    ) -> Result<Self::Stream, cpal::Error>
    where
        T: cpal::SizedSample,
        D: FnMut(&mut [T]) + Send + 'static,
        E: FnMut(cpal::Error) + Send + 'static,
    {
        self.build_output_stream::<T, _, _>(
            config.clone(),
            move |buffer, _info| data(buffer),
            error,
            None,
        )
    }
}

/// Builds the output stream for whatever sample format the device offers.
///
/// The callback locks nothing and allocates nothing: it reads the ring, drops
/// the backlog when the reply changes, and converts each frame for every
/// channel.
fn build_stream<D: OutputDevice>(
    device: &D,
    config: &cpal::StreamConfig,
    sample_format: cpal::SampleFormat,
    playback: Arc<Playback>,
    start_epoch: u64,
    token: u64,
) -> SpeechResult<D::Stream> {
    let channels = config.channels as usize;
    let on_error = {
        let playback = Arc::clone(&playback);
        move |error: cpal::Error| handle_playback_error(&playback, token, error)
    };

    macro_rules! stream_for {
        ($sample:ty) => {{
            let playback = Arc::clone(&playback);
            // The epoch the callback last saw. A change means a new reply owns
            // the ring (or a stop took it), so whatever was queued is not
            // wanted any more. A reopened stream for the playing reply starts
            // on that reply's generation so it keeps the queued frames; a fresh
            // stream starts on zero so it adopts the reply before anything is
            // queued for it.
            let mut consumer = StreamConsumer::new(playback, start_epoch, token, channels);
            device
                .open_output(
                    config,
                    move |data: &mut [$sample]| {
                        consumer.begin_buffer();
                        let channels = consumer.channels;
                        for frame in data.chunks_mut(channels) {
                            let mono = consumer.next_sample();
                            // Echo cancellation taps here: `mono` is the exact
                            // frame handed to the device, copied once per frame
                            // before the channel split.
                            consumer.playback.render.push(mono);
                            for slot in frame.iter_mut() {
                                *slot = <$sample>::from_sample(mono);
                            }
                        }
                    },
                    on_error,
                )
                .map_err(|error| format!("no-output-device: {error}"))
        }};
    }

    match sample_format {
        cpal::SampleFormat::F32 => stream_for!(f32),
        cpal::SampleFormat::I16 => stream_for!(i16),
        cpal::SampleFormat::U16 => stream_for!(u16),
        cpal::SampleFormat::I32 => stream_for!(i32),
        cpal::SampleFormat::U8 => stream_for!(u8),
        other => Err(format!(
            "no-output-device: unsupported output sample format {other:?}"
        )),
    }
}

/// Picks the output configuration for `device`. On a reopen `wanted_rate`
/// keeps the playback's rate so resampling stays in step with the frames
/// already queued, asking the device for a matching supported configuration.
fn output_config(
    device: &cpal::Device,
    wanted_rate: Option<u32>,
) -> SpeechResult<(u32, cpal::SampleFormat, cpal::StreamConfig)> {
    let supported = device
        .default_output_config()
        .map_err(|error| format!("no-output-device: {error}"))?;
    let chosen = match wanted_rate {
        Some(wanted) if supported.sample_rate() != wanted => device
            .supported_output_configs()
            .map_err(|error| format!("no-output-device: {error}"))?
            .filter_map(|range| {
                let low = range.min_sample_rate();
                let high = range.max_sample_rate();
                (low <= wanted && wanted <= high)
                    .then(|| range.try_with_sample_rate(wanted))
                    .flatten()
            })
            .next()
            .ok_or_else(|| format!("no-output-device: the device does not support {wanted} Hz"))?,
        _ => supported,
    };
    let rate = chosen.sample_rate();
    let sample_format = chosen.sample_format();
    let config: cpal::StreamConfig = chosen.into();
    Ok((rate, sample_format, config))
}

/// Rebuilds the stream on the current default output device, on the audio
/// thread that owns the old one. The ring stays dead until the producer commits
/// the reopen, so the new callback can adopt the reply but cannot play a frame
/// before the producer knows the device is back.
fn reopen_output(
    playback: &Arc<Playback>,
    consumer_epoch: u64,
    token: u64,
) -> SpeechResult<cpal::Stream> {
    let host = cpal::default_host();
    let device = host
        .default_output_device()
        .ok_or_else(|| "no-output-device: no default output".to_string())?;
    let (rate, sample_format, config) = output_config(&device, Some(playback.rate))?;
    let stream = build_stream(
        &device,
        &config,
        sample_format,
        Arc::clone(playback),
        consumer_epoch,
        token,
    )?;
    stream
        .play()
        .map_err(|error| format!("no-output-device: {error}"))?;
    log::info!(
        "Read-aloud device reopened: {rate} Hz, {} channel(s)",
        config.channels
    );
    Ok(stream)
}

/// How long the producer waits for the audio thread to acknowledge a reopen.
const REOPEN_ACK_TIMEOUT: Duration = Duration::from_secs(5);

struct ReopenRequest {
    owner_epoch: u64,
    consumer_epoch: u64,
    token: u64,
    ack: mpsc::Sender<SpeechResult<()>>,
}

/// One stream-rebuild request and its bounded wait. A timeout returns an error
/// with the replay's lease still revoked by the caller.
fn ask_reopen(
    requests: &mpsc::Sender<ReopenRequest>,
    owner_epoch: u64,
    consumer_epoch: u64,
    token: u64,
    timeout: Duration,
) -> SpeechResult<()> {
    let (ack_tx, ack_rx) = mpsc::channel();
    requests
        .send(ReopenRequest {
            owner_epoch,
            consumer_epoch,
            token,
            ack: ack_tx,
        })
        .map_err(|_| "no-output-device: the audio thread stopped".to_string())?;
    match ack_rx.recv_timeout(timeout) {
        Ok(result) => result,
        Err(RecvTimeoutError::Timeout) => Err("no-output-device: the device did not reopen".into()),
        Err(RecvTimeoutError::Disconnected) => {
            Err("no-output-device: the audio thread stopped".into())
        }
    }
}

/// Runs one stream rebuild for `owner_epoch`. A failure only marks the ring
/// dead when that reply still owns it: a late failure from an abandoned reopen
/// must not fault the reply that replaced it.
fn perform_reopen<S>(
    playback: &Arc<Playback>,
    owner_epoch: u64,
    open: impl FnOnce() -> SpeechResult<S>,
) -> SpeechResult<S> {
    match open() {
        Ok(stream) => Ok(stream),
        Err(error) => {
            log::warn!("Read-aloud device reopen failed: {error}");
            if playback.ring.epoch() == owner_epoch {
                playback.ring.fail(error.clone());
            }
            Err(error)
        }
    }
}

/// Opens the device once and keeps it for the life of the process. A stream
/// that loses its device is rebuilt here on the same playback, keeping the
/// ring and the echo-cancellation reference the reply already uses.
///
/// The stream is created and held on its own thread because `cpal::Stream` is
/// not `Send` on every backend. That thread stays with the stream and answers
/// reopen requests; the process exit releases the device.
fn start_playback() -> SpeechResult<Arc<Playback>> {
    let (ready_tx, ready_rx) = mpsc::channel::<SpeechResult<Arc<Playback>>>();
    let (reopen_tx, reopen_rx) = mpsc::channel::<ReopenRequest>();

    thread::Builder::new()
        .name("cottage-read-aloud".into())
        .spawn(move || {
            let host = cpal::default_host();
            let Some(device) = host.default_output_device() else {
                let _ = ready_tx.send(Err("no-output-device: no default output".into()));
                return;
            };
            let (rate, sample_format, config) = match output_config(&device, None) {
                Ok(opened) => opened,
                Err(error) => {
                    let _ = ready_tx.send(Err(error));
                    return;
                }
            };
            let playback = Arc::new(Playback::new(rate, STALL));
            let requests = reopen_tx;
            playback.install_reopen(move |owner_epoch, consumer_epoch, token| {
                ask_reopen(
                    &requests,
                    owner_epoch,
                    consumer_epoch,
                    token,
                    REOPEN_ACK_TIMEOUT,
                )
            });

            let stream = match build_stream(
                &device,
                &config,
                sample_format,
                Arc::clone(&playback),
                playback.ring.epoch(),
                playback.stream_token(),
            ) {
                Ok(stream) => stream,
                Err(error) => {
                    let _ = ready_tx.send(Err(error));
                    return;
                }
            };
            if let Err(error) = stream.play() {
                let _ = ready_tx.send(Err(format!("no-output-device: {error}")));
                return;
            }
            // Which device the reply will be heard on, and at what rate: a
            // silent reply is either this line with a Bluetooth route and no
            // frames, or no line at all.
            log::info!(
                "Read-aloud device open: {rate} Hz, {} channel(s)",
                config.channels
            );
            let _ = ready_tx.send(Ok(Arc::clone(&playback)));
            let mut stream = Some(stream);
            while let Ok(request) = reopen_rx.recv() {
                // Release the old route before asking for the new default one.
                stream = None;
                let opened = perform_reopen(&playback, request.owner_epoch, || {
                    reopen_output(&playback, request.consumer_epoch, request.token)
                });
                match opened {
                    Ok(opened) => {
                        stream = Some(opened);
                        let _ = request.ack.send(Ok(()));
                    }
                    Err(error) => {
                        let _ = request.ack.send(Err(error));
                    }
                }
            }
        })
        .map_err(|error| format!("no-output-device: cannot start the audio thread: {error}"))?;

    match ready_rx.recv_timeout(Duration::from_secs(5)) {
        Ok(result) => result,
        Err(RecvTimeoutError::Timeout) => Err("no-output-device: the device did not open".into()),
        Err(RecvTimeoutError::Disconnected) => {
            Err("no-output-device: the audio thread stopped".into())
        }
    }
}

impl Default for ReplyVoice {
    fn default() -> Self {
        Self {
            speaker: DEFAULT_SPEAKER,
            engine: VoiceEngine::Bundled,
            proxy_url: None,
        }
    }
}

#[derive(Default)]
struct Inner {
    /// The job currently allowed to speak.
    job: Mutex<Option<Arc<Job>>>,
    /// The one hash check this process performs, and its verdict. Shared, so
    /// the one loaded engine and every later reply name the same source.
    #[cfg_attr(target_os = "android", allow(dead_code))]
    voice: Mutex<Option<SpeechResult<Arc<VoiceSource>>>>,
    /// The loaded weights: one lead session and its look-ahead pool, kept for
    /// the life of the process.
    engine: Mutex<Option<Arc<EnginePool>>>,
    /// The reply currently being fed segments as it streams, if any.
    stream: Mutex<Option<StreamSlot>>,
    /// The output stream, opened on the first reply.
    playback: Mutex<Option<Arc<Playback>>>,
    /// Serialises the one device open. Kept separate from `playback` so a stop
    /// never waits behind a device that is slow to appear.
    opening: Mutex<()>,
    /// Test seam: builds the audio path without a device, which is the shape of
    /// a cold start. `None` in a real build, where `start_playback` opens one.
    #[cfg(test)]
    playback_source: Mutex<Option<PlaybackSource>>,
    /// Test seam: pauses `open_playback` after its ownership check so a test
    /// can interleave a deferred claim with the check/write window.
    #[cfg(test)]
    open_playback_hook: Mutex<Option<(Arc<std::sync::Barrier>, Arc<std::sync::Barrier>)>>,
    generation: AtomicU64,
    /// The voice a reply speaks with, resolved from the caller's choice. Kept
    /// here because the interruptible command is a different command in another
    /// module: it has no speaker, engine or proxy argument, and a reply it speaks
    /// must not fall back to the default voice, or to the bundle, while the reply
    /// around it used another.
    chosen: Mutex<ReplyVoice>,
}

#[derive(Clone)]
pub struct SpeechState {
    inner: Arc<Inner>,
}

impl Default for SpeechState {
    fn default() -> Self {
        Self {
            inner: Arc::new(Inner::default()),
        }
    }
}

impl SpeechState {
    /// Resolves the caller's choice to the voice, engine and proxy every segment
    /// of a reply will use, and remembers them for the interruptible command. An
    /// unknown index or engine is refused here, before a reply is claimed, so
    /// nothing is announced for a choice this build does not have.
    pub(crate) fn choose(
        &self,
        speaker: Option<usize>,
        engine: Option<String>,
        proxy_url: Option<String>,
    ) -> SpeechResult<ReplyVoice> {
        let speaker = resolve_speaker(speaker)?;
        let voice = ReplyVoice {
            speaker,
            engine: resolve_engine(engine.as_deref())?,
            proxy_url: proxy_url.filter(|value| !value.trim().is_empty()),
        };
        *self
            .inner
            .chosen
            .lock()
            .unwrap_or_else(|error| error.into_inner()) = voice.clone();
        Ok(voice)
    }

    /// The voice, engine and proxy the last resolved reply spoke with. The
    /// desktop live path and the Android `speak_now` interruptible command read
    /// it back, as do the tests; the batch phone commands speak with the value
    /// `choose` returns.
    #[cfg(any(desktop, target_os = "android", test))]
    pub(crate) fn chosen(&self) -> ReplyVoice {
        self.inner
            .chosen
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .clone()
    }

    /// The voice the last resolved reply spoke with.
    #[cfg(test)]
    fn chosen_speaker(&self) -> usize {
        self.chosen().speaker
    }

    /// Claims the slot for a reply, or returns `None` when there is nothing to
    /// say. An empty payload claims nothing: a later stop must not announce a
    /// reply that never started.
    fn claim(&self, segments: &mut Vec<String>) -> Option<Arc<Job>> {
        segments.retain(|segment| !segment.trim().is_empty());
        if segments.is_empty() {
            return None;
        }
        Some(self.begin())
    }

    /// Claims the slot for a reply, cancelling the previous one and handing the
    /// ring to this generation. The previous reply's `speech_speak` resolves
    /// when it notices, which is why this is the only place a job is replaced.
    fn begin(&self) -> Arc<Job> {
        let generation = self.inner.generation.fetch_add(1, Ordering::SeqCst) + 1;
        let job = Arc::new(Job::new(generation));
        let previous = self
            .inner
            .job
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .replace(Arc::clone(&job));
        if let Some(previous) = previous {
            previous.cancel.store(true, Ordering::SeqCst);
        }
        // A replaced streaming reply's worker is blocked on text it will never
        // receive. Closing its feed lets it leave with the cancelled job.
        if let Some(stream) = self
            .inner
            .stream
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .take()
        {
            // A pending streaming reply is a job too; closing its feed alone
            // would leave its worker thinking it is still live until it
            // notices the ring epoch, so cancel it as well.
            stream.job.cancel.store(true, Ordering::SeqCst);
            stream.feed.close();
        }
        if let Some(playback) = self.playback_slot().as_ref() {
            playback.ring.open(job.generation);
            // Claimed here, so the gate reads "not playing" from the moment a
            // reply takes the slot until its first frame reaches the device. A
            // previous reply's late `finish` names a generation that no longer
            // owns the clock, and cannot undo this.
            playback.clock.arm(job.generation);
        }
        job
    }

    /// Opens a streaming reply without taking the ring from a batch job that is
    /// still audible (a thinking filler).
    ///
    /// Returns the reply job, its text feed, and whether the reply is deferred:
    /// a deferred reply owns its generation (so the filler's play-state events
    /// stop reporting) but leaves the job slot and ring with the filler until
    /// [`Self::claim_stream`] is called as the reply's first audio frame is
    /// about to be queued. A previous streaming reply is retired at once: a new
    /// reply replaces another reply, never waiting behind it.
    fn begin_stream(&self) -> (Arc<Job>, Arc<Feed>, bool) {
        let mut slot = self
            .inner
            .job
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        let previous_stream = self
            .inner
            .stream
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .take();
        let previous_claimed = previous_stream.as_ref().is_some_and(|stream| {
            slot.as_ref()
                .is_some_and(|current| Arc::ptr_eq(current, &stream.job))
        });
        if let Some(previous) = previous_stream {
            previous.job.cancel.store(true, Ordering::SeqCst);
            previous.feed.close();
        }
        let generation = self.inner.generation.fetch_add(1, Ordering::SeqCst) + 1;
        let job = Arc::new(Job::new_stream(generation));
        let defer = !previous_claimed
            && slot
                .as_ref()
                .is_some_and(|current| current.kind == JobKind::Batch && !current.cancelled());
        if !defer {
            if let Some(previous) = slot.replace(Arc::clone(&job)) {
                if !Arc::ptr_eq(&previous, &job) {
                    previous.cancel.store(true, Ordering::SeqCst);
                }
            }
            if let Some(playback) = self.playback_slot().as_ref() {
                playback.ring.open(job.generation);
                playback.clock.arm(job.generation);
            }
        } else if let Some(playback) = self.playback_slot().as_ref() {
            // The reply owns the clock from open even though the filler keeps
            // the ring. Filler frames carry the filler's epoch, so they cannot
            // arm this clock while the reply waits for its first real frame.
            playback.clock.arm(job.generation);
        }
        let feed = Arc::new(Feed::new());
        *self
            .inner
            .stream
            .lock()
            .unwrap_or_else(|error| error.into_inner()) = Some(StreamSlot {
            generation,
            job: Arc::clone(&job),
            feed: Arc::clone(&feed),
            join: None,
        });
        (job, feed, defer)
    }

    /// The rendezvous for a deferred streaming reply: the reply is about to
    /// queue its first audio frame, so it replaces the filler in the job slot,
    /// cancels it, and takes the ring write epoch in the same lock order the
    /// other ownership changes use. The filler tail already queued stays ahead
    /// of the reply under a handoff adoption. Returns false when the reply was
    /// retired before reaching this point (stop, close, or a newer command), so
    /// nothing reaches a ring it no longer owns.
    fn claim_stream(&self, job: &Arc<Job>) -> bool {
        let mut slot = self
            .inner
            .job
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        if job.cancelled() || !self.is_current(job.generation) || job.kind != JobKind::Stream {
            return false;
        }
        // The stream slot is not the liveness check: `close_stream` takes the
        // slot before it joins the worker so the reply can still drain, and a
        // deferred reply whose text completed immediately must be allowed to
        // claim the ring while that join waits. A stop or a newer command
        // cancels this job or bumps the generation, which is what retires it.
        if slot
            .as_ref()
            .is_some_and(|current| Arc::ptr_eq(current, job))
        {
            return true;
        }
        if slot
            .as_ref()
            .is_some_and(|current| current.kind != JobKind::Batch || current.cancelled())
        {
            return false;
        }
        if let Some(previous) = slot.replace(Arc::clone(job)) {
            if !Arc::ptr_eq(&previous, job) {
                previous.cancel.store(true, Ordering::SeqCst);
            }
        }
        if let Some(playback) = self.playback_slot().as_ref() {
            // Keep the filler tail queued and append the reply behind it: the
            // callback plays it out and hands over on the first reply frame.
            playback.ring.handoff(job.generation);
            playback.clock.arm(job.generation);
        }
        true
    }

    /// Cancels the current reply, if any. Returns the stopped job's generation
    /// and segment, so a stop can announce the end without waiting for the
    /// worker and the line names the reply it actually cut.
    ///
    /// The inner generation is bumped here too, so a segment that was already
    /// past its cancellation check cannot announce itself after the stop did.
    /// That bumped value is the next reply's, not this one's: reporting it would
    /// name a job that never existed.
    fn stop(&self) -> Option<(u64, usize)> {
        let mut slot = self
            .inner
            .job
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        let job = slot.take();
        // A streaming reply opened over a filler has not taken the job slot yet,
        // so a stop has to retire that stream as well as whatever is audible.
        let stream = self
            .inner
            .stream
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .take();
        if job.is_none() && stream.is_none() {
            return None;
        }
        // The ring and the clock move to the value no reply holds, so whatever
        // is still queued is dropped on the callback's next tick.
        // A stopped job consumes this generation even if its replacement never
        // opens: cancelling a thinking filler lets the following reply open two
        // numbers later (for example generation 13 after 11), which is intended.
        let next = self.inner.generation.fetch_add(1, Ordering::SeqCst) + 1;
        if let Some(job) = &job {
            job.cancel.store(true, Ordering::SeqCst);
        }
        let stream_job = stream.map(|stream| {
            stream.job.cancel.store(true, Ordering::SeqCst);
            stream.feed.close();
            stream.job
        });
        let primary = job.or(stream_job)?;
        if let Some(playback) = self.playback_slot().as_ref() {
            // No reply owns the ring now, so the callback drops what is queued
            // on its next tick.
            playback.ring.open(next);
            playback.clock.finish(primary.generation);
        }
        Some((primary.generation, primary.segment.load(Ordering::SeqCst)))
    }

    fn is_current(&self, generation: u64) -> bool {
        self.inner.generation.load(Ordering::SeqCst) == generation
    }

    fn playback_slot(&self) -> std::sync::MutexGuard<'_, Option<Arc<Playback>>> {
        self.inner
            .playback
            .lock()
            .unwrap_or_else(|error| error.into_inner())
    }

    fn playback(&self) -> SpeechResult<Arc<Playback>> {
        if let Some(playback) = self.playback_slot().as_ref() {
            return Ok(Arc::clone(playback));
        }

        // The device is opened outside the slot lock, so `stop` and `begin` are
        // never held behind a slow open. Only the open itself is serialised.
        let _opening = self
            .inner
            .opening
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        if let Some(playback) = self.playback_slot().as_ref() {
            return Ok(Arc::clone(playback));
        }

        #[cfg(test)]
        let opened = match *self
            .inner
            .playback_source
            .lock()
            .unwrap_or_else(|error| error.into_inner())
        {
            Some(source) => source(),
            None => start_playback(),
        };
        #[cfg(not(test))]
        let opened = start_playback();

        let playback = opened?;
        *self.playback_slot() = Some(Arc::clone(&playback));
        Ok(playback)
    }

    /// Opens the audio path for this reply and hands the ring to its generation.
    ///
    /// The one place the handshake happens: a reply cannot start writing before
    /// it owns the ring, which matters on a cold process where the ring is
    /// created after the reply claimed the slot. A reply that a stop retired
    /// while the device was opening leaves the ring alone.
    fn open_playback(&self, job: &Job) -> SpeechResult<Arc<Playback>> {
        let playback = self.playback()?;
        // Ownership and the ring/clock write share the job lock: a deferred
        // claim, stop or replacement cannot slip between the check and the
        // write and leave a stale worker owning the ring.
        let slot = self
            .inner
            .job
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        let owns = !job.cancelled()
            && slot
                .as_ref()
                .is_some_and(|current| std::ptr::eq(Arc::as_ptr(current), job));
        if !owns {
            return Ok(playback);
        }
        #[cfg(test)]
        {
            let hook = self
                .inner
                .open_playback_hook
                .lock()
                .unwrap_or_else(|error| error.into_inner())
                .clone();
            if let Some((entered, release)) = hook {
                entered.wait();
                release.wait();
            }
        }
        playback.ring.open(job.generation);
        // A cold process opens the device here, after the job was claimed and
        // no playback existed to arm. A deferred reply waiting behind this
        // filler already owns the clock: its generation is newer and the filler
        // frames must not arm it.
        let clock_generation = {
            let stream = self
                .inner
                .stream
                .lock()
                .unwrap_or_else(|error| error.into_inner());
            stream
                .as_ref()
                .filter(|stream| {
                    stream.job.kind == JobKind::Stream
                        && !stream.job.cancelled()
                        && !std::ptr::eq(Arc::as_ptr(&stream.job), job)
                        && stream.generation != job.generation
                        && self.inner.generation.load(Ordering::SeqCst) == stream.generation
                })
                .map(|stream| stream.generation)
                .unwrap_or(job.generation)
        };
        playback.clock.arm(clock_generation);
        drop(slot);
        Ok(playback)
    }

    /// The render reference the interruptible capture path cancels against.
    ///
    /// Opens the playback device when it is not open yet: without a device there
    /// is no reference to read, and opening one only when a reply is already
    /// playing would leave the microphone with nothing to cancel for the first
    /// moments of the reply. `no-render-reference` is returned only when no
    /// device can play at all.
    #[cfg(any(desktop, target_os = "android"))]
    pub(crate) fn interruptible_render(&self) -> SpeechResult<RenderReference> {
        self.playback()
            .map(|playback| playback.reference())
            .map_err(|error| format!("no-render-reference: {error}"))
    }

    /// Speaks a reply synchronously, so the caller can tell "played to the end"
    /// from "the user cut in". Only the interruptible path uses this; the
    /// command path keeps its own worker. It speaks with the voice the last
    /// reply chose, so talking over a reply does not change who is speaking.
    #[cfg(any(desktop, target_os = "android"))]
    pub(crate) fn speak_now(&self, app: &AppHandle, segments: Vec<String>) -> SpeechResult<()> {
        let mut segments = segments;
        let Some(job) = self.claim(&mut segments) else {
            return Ok(());
        };
        let voice = self.chosen();
        speak(app, self, &job, segments, &voice)
    }

    /// Releases the slot when a reply ends on its own, so `stop` means "stop
    /// what is playing" rather than "stop what was once claimed". Without this a
    /// finished reply stayed claimed for the life of the process, and
    /// [`Self::interrupt`] reported a reply that had already played out.
    fn finish(&self, job: &Arc<Job>) {
        let mut slot = self
            .inner
            .job
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        if slot
            .as_ref()
            .is_some_and(|current| Arc::ptr_eq(current, job))
        {
            *slot = None;
            // Only the reply that still owns the slot may end the clock. A
            // worker whose reply was replaced leaves both alone, which is what
            // keeps the replacement's gate armed.
            if let Some(playback) = self.playback_slot().as_ref() {
                playback.clock.finish(job.generation);
            }
        }
    }

    /// Stops the reply that is playing, if any, and tells the front end. Returns
    /// the segment it stopped at, which the barge-in event reports as `at_ms`.
    #[cfg(any(desktop, target_os = "android"))]
    pub(crate) fn interrupt(&self, app: &AppHandle) -> Option<usize> {
        let (generation, segment) = self.stop()?;
        log::info!("Read-aloud stopped at segment {segment} ({generation})");
        emit_state(app, false, segment);
        Some(segment)
    }

    /// The reply generation and how long it had been playing before an
    /// interruption stops it. `None` when no reply holds the speaker.
    #[cfg(any(desktop, target_os = "android"))]
    pub(crate) fn playback_mark(&self) -> Option<(u64, u64)> {
        let held = self
            .inner
            .job
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .is_some();
        if !held {
            return None;
        }
        let generation = self.inner.generation.load(Ordering::SeqCst);
        let at_ms = self
            .playback_slot()
            .as_ref()
            .and_then(|playback| playback.clock.since_start_ms())
            .unwrap_or(0);
        Some((generation, at_ms))
    }

    /// Opens one reply that will be fed as it streams, and returns the
    /// generation that names it.
    ///
    /// The stream slot and generation are claimed here, so a stop between the
    /// open and the first push retires the stream before any text arrives. A
    /// batch filler still audible keeps the job slot and ring until the reply's
    /// first audio frame is ready (see [`Self::begin_stream`]); otherwise the
    /// reply takes them now. The worker is spawned but reads nothing until
    /// [`Self::push_stream`] gives it a segment, which keeps open cheap: it
    /// must return before the model has produced a word.
    pub(crate) fn open_stream(&self, app: &AppHandle, voice: &ReplyVoice) -> SpeechResult<u64> {
        let (job, feed, deferred) = self.begin_stream();
        let generation = job.generation;
        let thread_feed = Arc::clone(&feed);
        let app = app.clone();
        let state = self.clone();
        let thread_job = Arc::clone(&job);
        let thread_voice = voice.clone();
        let spawned = thread::Builder::new()
            .name("speech-stream".into())
            .spawn(move || {
                speak_stream_reply(
                    &app,
                    &state,
                    &thread_job,
                    &thread_feed,
                    &thread_voice,
                    deferred,
                )
            });
        match spawned {
            Ok(join) => {
                let mut slot = self
                    .inner
                    .stream
                    .lock()
                    .unwrap_or_else(|error| error.into_inner());
                match slot.as_mut() {
                    Some(stream) if stream.generation == generation => {
                        stream.join = Some(join);
                    }
                    // A stop or a newer reply retired this stream while its
                    // worker was being spawned. The feed is closed and the job
                    // cancelled, so the worker leaves at once; dropping the
                    // handle detaches it rather than registering a dead stream.
                    _ => {}
                }
                Ok(generation)
            }
            Err(error) => {
                {
                    let mut slot = self
                        .inner
                        .stream
                        .lock()
                        .unwrap_or_else(|error| error.into_inner());
                    let ours = slot
                        .as_ref()
                        .is_some_and(|stream| stream.generation == generation);
                    if ours {
                        if let Some(stream) = slot.take() {
                            stream.job.cancel.store(true, Ordering::SeqCst);
                            stream.feed.close();
                        }
                    }
                }
                job.cancel.store(true, Ordering::SeqCst);
                // Drop the stream guard before `finish`: other paths lock
                // `job` then `stream`, and this path must keep that order.
                self.finish(&job);
                Err(format!(
                    "failed: cannot start the read-aloud worker: {error}"
                ))
            }
        }
    }

    /// Queues more of a streaming reply. A stream that is no longer current is
    /// dropped: its worker has left, and the text belongs to a reply nobody can
    /// hear. This is what keeps a late segment out of the next reply.
    pub(crate) fn push_stream(&self, generation: u64, segments: Vec<String>) -> SpeechResult<()> {
        let count = segments
            .iter()
            .filter(|segment| !segment.trim().is_empty())
            .count();
        let slot = self
            .inner
            .stream
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        match slot.as_ref() {
            Some(stream) if stream.generation == generation => {
                if count > 0 {
                    log::info!("Read-aloud reply pushed {count} segment(s) ({generation})");
                }
                stream.feed.push(segments);
                Ok(())
            }
            _ => {
                if count > 0 {
                    // The reply this text belonged to was stopped or replaced
                    // before it arrived. Logged at info because it is how a
                    // silent reply is explained: the audio never got text.
                    log::info!(
                        "Read-aloud dropped {count} segment(s) for retired stream {generation}"
                    );
                }
                Ok(())
            }
        }
    }

    /// Ends a streaming reply and waits for it to play out, exactly as
    /// [`speech_speak`] settles. A stream that is no longer current settles at
    /// once: it was stopped or replaced, and this caller must not wait for a
    /// reply it no longer owns.
    pub(crate) fn close_stream(&self, generation: u64) -> SpeechResult<()> {
        let slot = {
            let mut slot = self
                .inner
                .stream
                .lock()
                .unwrap_or_else(|error| error.into_inner());
            match slot.as_ref() {
                Some(stream) if stream.generation == generation => slot.take(),
                _ => None,
            }
        };
        let Some(mut slot) = slot else {
            log::info!("Read-aloud closed reply {generation} after it was retired");
            return Ok(());
        };
        log::info!("Read-aloud reply closed ({generation})");
        slot.feed.close();
        match slot.join.take() {
            Some(join) => join.join().unwrap_or_else(|_| {
                Err("failed: the read-aloud worker stopped unexpectedly".to_string())
            }),
            None => Ok(()),
        }
    }

    /// The synthesis pool, loaded on first use. The sessions are created over
    /// the one verified source, so a later reply reuses them instead of
    /// re-reading the weights.
    #[cfg_attr(target_os = "android", allow(dead_code))]
    fn pool(&self, source: Arc<VoiceSource>) -> SpeechResult<Arc<EnginePool>> {
        let mut slot = self
            .inner
            .engine
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        if let Some(pool) = slot.as_ref() {
            return Ok(Arc::clone(pool));
        }
        let pool = Arc::new(EnginePool::new(source));
        *slot = Some(Arc::clone(&pool));
        Ok(pool)
    }

    /// The pool one reply speaks through: the bundle, or the sealed voice with
    /// the bundle behind it for the sentences the service cannot speak.
    ///
    /// A cloud reply does not need the bundle to start, but it wants it for the
    /// fallback: without one, a sentence the service refuses is the reply's
    /// failure, which is what a build that ships no voice would report anyway.
    fn reply_pool(
        &self,
        app: &AppHandle,
        job: &Arc<Job>,
        voice: &ReplyVoice,
    ) -> SpeechResult<ReplyPool> {
        // A phone ships no voice: the bundle has no weights to fall back to, so
        // the sealed service is its only engine whatever word the caller used.
        // An install that cannot name the service reports that reason instead of
        // the silent reply a missing model would give.
        #[cfg(target_os = "android")]
        {
            let _ = &voice.engine;
            let service = sealed_service(app, voice)
                .map_err(|reason| format!("cloud-voice-unavailable: {}", reason.reason()))?;
            return Ok(ReplyPool::Cloud(cloud::CloudPool::new(
                service,
                None,
                Arc::clone(job),
            )));
        }

        #[cfg(not(target_os = "android"))]
        {
            let bundled = self.voice_source(app).and_then(|source| self.pool(source));
            if voice.engine == VoiceEngine::Cloud {
                match sealed_service(app, voice) {
                    Ok(service) => {
                        let fallback = bundled.ok().map(|pool| pool as Arc<dyn SynthesisPool>);
                        return Ok(ReplyPool::Cloud(cloud::CloudPool::new(
                            service,
                            fallback,
                            Arc::clone(job),
                        )));
                    }
                    Err(reason) => {
                        // One line, once per reply, naming the condition only. An
                        // install that cannot name the service still speaks: the
                        // bundle is the fallback the reader can always hear.
                        log::info!(
                            "Read-aloud cloud voice unavailable: {}; replies use the bundled voice",
                            reason.reason()
                        );
                    }
                }
            }
            Ok(ReplyPool::Bundled(bundled?))
        }
    }

    /// The voice source, verified once per process. Desktop only: a phone has
    /// no bundle to resolve.
    #[cfg(not(target_os = "android"))]
    fn voice_source(&self, app: &AppHandle) -> SpeechResult<Arc<VoiceSource>> {
        let mut slot = self
            .inner
            .voice
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        if let Some(verdict) = slot.as_ref() {
            return verdict.clone();
        }
        let verdict = verify_bundle(app);
        *slot = Some(verdict.clone());
        verdict
    }
}

/// The pool one reply speaks through.
///
/// It exists so the pipeline above never learns which engine produced a
/// segment: [`speak_stream`] asks for a segment's PCM and gets it, whether that
/// came from a local ONNX session or from one request to the sealed service.
enum ReplyPool {
    #[cfg_attr(target_os = "android", allow(dead_code))]
    Bundled(Arc<EnginePool>),
    Cloud(cloud::CloudPool),
}

impl SynthesisPool for ReplyPool {
    fn width(&self) -> usize {
        match self {
            Self::Bundled(pool) => pool.width(),
            Self::Cloud(pool) => pool.width(),
        }
    }

    fn one_sentence_ahead(&self) -> bool {
        match self {
            Self::Bundled(_) => false,
            Self::Cloud(pool) => pool.one_sentence_ahead(),
        }
    }

    fn synthesize(&self, worker: usize, text: &str, speaker: usize) -> SpeechResult<Vec<f32>> {
        match self {
            Self::Bundled(pool) => pool.synthesize(worker, text, speaker),
            Self::Cloud(pool) => pool.synthesize(worker, text, speaker),
        }
    }

    fn synthesize_lead(&self, text: &str, speaker: usize) -> SpeechResult<Vec<f32>> {
        match self {
            Self::Bundled(pool) => pool.synthesize_lead(text, speaker),
            Self::Cloud(pool) => pool.synthesize_lead(text, speaker),
        }
    }

    fn synthesize_lead_streaming(
        &self,
        text: &str,
        speaker: usize,
        emit: &mut dyn FnMut(Vec<f32>) -> SpeechResult<()>,
    ) -> SpeechResult<()> {
        match self {
            Self::Bundled(pool) => pool.synthesize_lead_streaming(text, speaker, emit),
            Self::Cloud(pool) => pool.synthesize_lead_streaming(text, speaker, emit),
        }
    }
}

/// The sealed voice service one reply sends to.
///
/// The proxy is the one the webview named for this reply, or this build's
/// configuration; the enclave is the router host already pinned through that
/// proxy's origin. Both come from the same resolution the transcription route
/// uses, so the two audio routes cannot reach different routers.
fn sealed_service(
    app: &AppHandle,
    voice: &ReplyVoice,
) -> Result<Arc<dyn cloud::SpeechService>, NoSealedService> {
    let state = app
        .try_state::<crate::agent::AgentState>()
        .ok_or(NoSealedService::NoState)?;
    let pins = state.pins().map_err(|_| NoSealedService::PinsUnreadable)?;
    let endpoint = resolve_sealed_endpoint(voice.proxy_url.clone(), configured_proxy_url, pins)?;
    Ok(Arc::new(cloud::CloudService::new(
        endpoint,
        Arc::new(AuthTokenSource::new(app.clone())),
    )))
}

/// Resolves the voice from the bundle. A debug build also accepts the working
/// copy the provider script leaves in `src-tauri/models/`, so `tauri dev` works
/// without a bundle step; a release build has only the resource.
#[cfg(desktop)]
fn model_directory(app: &AppHandle) -> Option<PathBuf> {
    let bundled = app
        .path()
        .resource_dir()
        .ok()
        .map(|directory| directory.join(MODEL_DIR_RELATIVE))
        .filter(|directory| directory.join(MODEL_FILE).is_file());
    if bundled.is_some() {
        return bundled;
    }

    #[cfg(debug_assertions)]
    {
        let working = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join(MODEL_DIR_RELATIVE);
        if working.join(MODEL_FILE).is_file() {
            return Some(working);
        }
    }

    None
}

/// The voice the APK carries, or `None` when it carries none.
///
/// Tauri's Android resolver answers the APK's asset root as the URI prefix
/// `asset://localhost/` rather than a directory, so the voice is named relative
/// to that root and opened through the asset manager.
/// Where this build's four pinned files are, or `None` when it ships none.
///
/// Desktop only: a phone ships no voice, so nothing there builds a source and
/// no path looks for weights that are not in the APK.
#[cfg(not(target_os = "android"))]
fn voice_source(app: &AppHandle) -> Option<VoiceSource> {
    model_directory(app).map(VoiceSource::Directory)
}

/// The verified voice. A build whose bundle is incomplete or tampered with is
/// refused here, before any weight is loaded, with the reason the control shows.
#[cfg(not(target_os = "android"))]
fn verify_bundle(app: &AppHandle) -> SpeechResult<Arc<VoiceSource>> {
    let source = voice_source(app)
        .ok_or_else(|| "model-missing: the provider script has not run".to_string())?;
    source.verify()?;
    Ok(Arc::new(source))
}

#[cfg(any(desktop, test))]
fn sha256_file(path: &Path) -> std::io::Result<String> {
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

/// Every file the engine opens, checked against its pinned hash. Split from the
/// app handle so it can be tested with a directory of this machine's making.
#[cfg(test)]
fn verify_bundle_at(directory: Option<PathBuf>) -> SpeechResult<PathBuf> {
    let directory =
        directory.ok_or_else(|| "model-missing: the provider script has not run".to_string())?;
    VoiceSource::Directory(directory.clone()).verify()?;
    Ok(directory)
}

/// Every entry is checked: the loop does not stop at the weights, which is what
/// makes a tampered tokens or lexicon file visible here rather than at the first
/// sentence.
#[cfg(any(desktop, test))]
fn verify_files(directory: &Path, pins: &[(&str, &str)]) -> SpeechResult<()> {
    for (file, expected) in pins {
        verify_file(directory, file, expected)?;
    }
    Ok(())
}

#[cfg(any(desktop, test))]
fn verify_file(directory: &Path, file: &str, expected: &str) -> SpeechResult<()> {
    let path = directory.join(file);
    if !path.is_file() {
        return Err(format!("model-missing: {file} is not in the bundle"));
    }
    let actual = sha256_file(&path)
        .map_err(|error| format!("model-invalid: cannot read {file}: {error}"))?;
    if actual != expected {
        return Err(format!(
            "model-invalid: {file} hash {actual} does not match the pinned hash"
        ));
    }
    Ok(())
}

/// The reason a status carries. The code is the contract; everything after it
/// is for the log. An error nobody recognised is still a failure the control
/// can report, not a missing model.
fn reason_of(error: &str) -> &'static str {
    REASONS
        .iter()
        .copied()
        .find(|code| error.starts_with(code))
        .unwrap_or("failed")
}

/// The voice an availability check asks with.
///
/// Availability is a question about the same service a reply speaks through, so
/// it carries the same proxy the webview names. A build that sets no
/// `COTTAGE_PROXY_URL` — every APK — still answers yes, because the webview's
/// origin alone resolves the endpoint. A blank value counts as absent, exactly
/// as it does for a reply.
fn availability_voice(proxy_url: Option<String>) -> ReplyVoice {
    ReplyVoice {
        proxy_url: proxy_url.filter(|value| !value.trim().is_empty()),
        ..ReplyVoice::default()
    }
}

/// Everything `speech_available` has to prove before the control is offered.
/// Whether this build can speak, and why not when it cannot. Resolves and caches
/// the voice, so the first call is the expensive one and every later one is
/// free.
fn check_available(state: &SpeechState, app: &AppHandle, voice: &ReplyVoice) -> SpeechResult<()> {
    // A phone ships no voice. Its one engine is the sealed service, so the
    // question is whether that service can be reached, not whether a bundle is
    // present: there is no bundle to look for and no provider script to blame.
    #[cfg(target_os = "android")]
    {
        let _ = state;
        sealed_service(app, voice)
            .map_err(|reason| format!("cloud-voice-unavailable: {}", reason.reason()))?;
        return Ok(());
    }
    #[cfg(not(target_os = "android"))]
    {
        // Desktop speaks with the bundle, so the webview's proxy is not part of
        // the question it answers.
        let _ = voice;
        state.voice_source(app)?;
        // The voice cannot be loaded without a runtime, so a build that shipped
        // without one must say so here rather than at the first sentence.
        crate::onnxruntime::ensure_initialized()
            .map_err(|error| format!("runtime-missing: {error}"))
    }
}

/// Whether this build can speak, and why not when it cannot. Resolves and caches
/// the voice, so the first call is the expensive one and every later one is
/// free. `proxy_url` is the proxy the webview named, the same value it hands
/// `speech_speak`: an APK that exports no `COTTAGE_PROXY_URL` still reaches the
/// cloud voice through it.
#[tauri::command]
pub async fn speech_available(
    app: AppHandle,
    state: State<'_, SpeechState>,
    proxy_url: Option<String>,
) -> Result<SpeechStatus, String> {
    let state = state.inner().clone();
    let probe = state.clone();
    let voice = availability_voice(proxy_url);
    let checked =
        tauri::async_runtime::spawn_blocking(move || check_available(&probe, &app, &voice))
            .await
            .map_err(|error| format!("failed: the availability check stopped: {error}"))?;

    if let Err(error) = &checked {
        log::info!("Read-aloud unavailable: {error}");
    }
    // The interruptible path needs a real playback render reference, not just
    // a claimed capability: a device with no output cannot be talked over.
    // Android's app cloud voice also plays through cpal with a real render
    // reference; while it speaks the plugin captures with hardware echo
    // cancellation and a speech-energy gate, feeding only gated PCM to the OS
    // on-device recogniser and cutting the reply when speech starts. The
    // platform TextToSpeech fallback has no render reference and stays one-way
    // in the front end.
    #[cfg(target_os = "android")]
    let capability = crate::android_barge::talk_over_available();
    #[cfg(not(target_os = "android"))]
    let capability = true;
    let render_ready = interruptible_ready(&checked, capability, || {
        state.interruptible_render().is_ok()
    });
    let platform = current_platform();
    if platform == Platform::Phone && render_ready {
        log::info!(
            "Call barge-in: Android interruptible replies enabled (render reference tapped; Android 13+ verified AEC talk-over capture available)"
        );
    } else if platform == Platform::Phone && !capability {
        log::info!(
            "Call barge-in: Android talk-over unavailable (needs Android 13+ injected audio and platform echo cancellation); speech stays one-way"
        );
    } else if platform == Platform::Phone {
        log::info!(
            "Call barge-in: Android interruptible replies unavailable (no reachable voice or render reference; speech stays one-way)"
        );
    }
    Ok(speech_status_for(platform, checked, render_ready))
}

/// Whether a reachable voice is interruptible: it must be able to speak and
/// the shell must hold a real playback render reference. Kept as one rule for
/// both platforms so a phone cannot quietly hard-code itself one-way while its
/// app voice is playing through a render-referenced device.
fn interruptible_ready(
    checked: &SpeechResult<()>,
    capability: bool,
    render_ready: impl FnOnce() -> bool,
) -> bool {
    checked.is_ok() && capability && render_ready()
}

/// The payload `speech_available` returns, given the platform and the outcome of
/// the reachability check.
///
/// The platform is an argument rather than a compile-time constant so both
/// payloads can be asserted on any host: a rule that collapses back into the
/// desktop shape fails on the machine that runs the tests, not only on a phone.
fn speech_status_for(
    platform: Platform,
    checked: SpeechResult<()>,
    interruptible: bool,
) -> SpeechStatus {
    match checked {
        Ok(()) => SpeechStatus {
            available: true,
            reason: None,
            voices: reported_voices_for(platform),
            default_speaker: default_speaker_for(platform),
            interruptible,
        },
        Err(error) => SpeechStatus {
            available: false,
            reason: Some(reason_of(&error)),
            voices: reported_voices_for(platform),
            default_speaker: default_speaker_for(platform),
            interruptible: false,
        },
    }
}

/// Loads the voice and the synthesis sessions before a reply needs them.
///
/// The sessions are built on first use, and the first inference is seconds of
/// silence between the reply's words and its first sound. The mode asks for this
/// when it starts, so the wait happens while the reader is still talking. A
/// later call finds the work already done. A phone has nothing to warm: its
/// voice is a service request, not a session.
#[tauri::command]
pub async fn speech_prewarm(app: AppHandle, state: State<'_, SpeechState>) -> Result<(), String> {
    // A phone has no local voice to warm, but its cloud sentences do share one
    // HTTP client; build it while the reader is still talking instead of on
    // the reply's first request.
    #[cfg(target_os = "android")]
    {
        let _ = (&app, &state);
        let started = Instant::now();
        match cloud::warm_client() {
            Ok(()) => log::info!(
                "Read-aloud cloud client warmed in {} ms",
                started.elapsed().as_millis()
            ),
            Err(error) => log::info!("Read-aloud cloud client warm-up failed: {}", error.reason()),
        }
        return Ok(());
    }
    #[cfg(not(target_os = "android"))]
    {
        let state = state.inner().clone();
        let warmed = tauri::async_runtime::spawn_blocking(move || {
            let source = state.voice_source(&app)?;
            let pool = state.pool(Arc::clone(&source))?;
            let started = Instant::now();
            // The lead session is the one a reply's first segment uses. A
            // look-ahead worker is warmed too, or the reply pays for it while
            // its first sentence is already playing.
            pool.synthesize_lead(PREWARM_TEXT, DEFAULT_SPEAKER)?;
            if pool.width() > 0 {
                pool.synthesize(0, PREWARM_TEXT, DEFAULT_SPEAKER)?;
            }
            log::info!("Read-aloud warmed in {} ms", started.elapsed().as_millis());
            Ok::<(), String>(())
        })
        .await;
        return match warmed {
            Ok(done) => {
                // A failure is the reply's to report, but it must still leave a
                // line: a warm-up that silently did nothing is how the cold
                // start this exists to remove would come back unnoticed.
                if let Err(error) = &done {
                    log::info!("Read-aloud warm-up failed: {error}");
                }
                done
            }
            Err(error) => {
                let message = format!("failed: the warm-up stopped: {error}");
                log::warn!("Read-aloud warm-up failed: {message}");
                Err(message)
            }
        };
    }
}

/// Speaks the segments in order and resolves when the last one has played or a
/// stop interrupts the reply. A second call cancels the first. `speaker` is an
/// index into the reported voices; `None` is the default. An index no preset
/// backs is refused before anything is announced. `engine` names the voice the
/// whole reply uses — absent or `bundled` is the bundle, `cloud` is the sealed
/// voice with the bundle behind it — and `proxy_url` is the proxy the webview
/// named, or `None` for this build's own.
#[tauri::command]
pub async fn speech_speak(
    app: AppHandle,
    state: State<'_, SpeechState>,
    segments: Vec<String>,
    speaker: Option<usize>,
    engine: Option<String>,
    proxy_url: Option<String>,
) -> Result<(), String> {
    let state = state.inner().clone();
    let voice = state.choose(speaker, engine, proxy_url)?;
    let mut segments = segments;
    // Filtered before the slot is claimed: an empty payload must not leave a
    // job behind for a later stop to announce.
    let Some(job) = state.claim(&mut segments) else {
        return Ok(());
    };
    log::info!(
        "Read-aloud speaking {} segment(s) ({}) with the {} voice",
        segments.len(),
        job.generation,
        engine_name(voice.engine)
    );

    tauri::async_runtime::spawn_blocking(move || speak(&app, &state, &job, segments, &voice))
        .await
        .map_err(|error| format!("failed: the read-aloud worker stopped: {error}"))?
}

/// Opens one reply that is fed segments as it streams, and returns the
/// generation that names it for `speech_push` and `speech_close`.
///
/// One reply is one job: the open claims a generation, and a second open
/// cancels a previous streaming reply. If a batch filler is still audible, the
/// open defers cutting it until this reply's first audio frame is ready, so the
/// filler keeps covering the wait while the cloud voice synthesises. Opening
/// returns before any text arrives; the first push is what starts synthesis.
#[tauri::command]
pub async fn speech_open(
    app: AppHandle,
    state: State<'_, SpeechState>,
    speaker: Option<usize>,
    engine: Option<String>,
    proxy_url: Option<String>,
) -> Result<u64, String> {
    let state = state.inner().clone();
    let voice = state.choose(speaker, engine, proxy_url)?;
    let generation = state.open_stream(&app, &voice)?;
    // The open claims the slot before any text exists. Logged, because a reply
    // that is opened and then stopped before its first segment leaves no other
    // trace: the stop names a generation that nothing in the log introduced.
    log::info!("Read-aloud reply opened ({generation})");
    Ok(generation)
}

/// Adds the segments the reply has produced since the last push.
///
/// A push that names a retired stream is dropped rather than refused: a stop
/// retiring the reply between the model's segment and this call is the normal
/// race, and the caller has nothing to repair. The text never reaches another
/// reply, which is the guarantee that matters.
#[tauri::command]
pub async fn speech_push(
    state: State<'_, SpeechState>,
    stream: u64,
    segments: Vec<String>,
) -> Result<(), String> {
    let state = state.inner().clone();
    state.push_stream(stream, segments)
}

/// Ends a streaming reply and resolves when its last queued frame has played,
/// or when a stop cuts it. A stream that was stopped or replaced resolves at
/// once.
#[tauri::command]
pub async fn speech_close(state: State<'_, SpeechState>, stream: u64) -> Result<(), String> {
    let state = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || state.close_stream(stream))
        .await
        .map_err(|error| format!("failed: the read-aloud worker stopped: {error}"))?
}

/// Stops now. Safe and silent when nothing is playing.
#[tauri::command]
pub async fn speech_stop(app: AppHandle, state: State<'_, SpeechState>) -> Result<(), String> {
    if let Some((generation, segment)) = state.inner().stop() {
        log::info!("Read-aloud stopped at segment {segment} ({generation})");
        emit_state(&app, false, segment);
    } else {
        // A stop that found nothing is still worth a line: it is how a caller
        // that expected to silence a reply is told it was too late or early.
        log::debug!("Read-aloud stop found no reply");
    }
    Ok(())
}

/// The engine's name for a log line.
fn engine_name(engine: VoiceEngine) -> &'static str {
    match engine {
        VoiceEngine::Bundled => "bundled",
        VoiceEngine::Cloud => "sealed service",
    }
}

fn emit_state(app: &AppHandle, speaking: bool, segment: usize) {
    if let Err(error) = app.emit(STATE_EVENT, SpeechStateEvent { speaking, segment }) {
        log::warn!("Failed to emit {STATE_EVENT}: {error}");
    }
}

/// Releases a reply's claim when [`speak`] leaves, on every path.
///
/// `speak` can return early before it opens the device — an unverified bundle, a
/// device that refuses to open — and those replies never reach the code that
/// clears the slot. A guard makes the release structural rather than a call
/// every future early return has to remember.
struct Claim<'a> {
    state: &'a SpeechState,
    job: &'a Arc<Job>,
}

impl Drop for Claim<'_> {
    fn drop(&mut self) {
        self.state.finish(self.job);
    }
}

/// The whole reply: verify, open the device, then synthesise and play.
fn speak(
    app: &AppHandle,
    state: &SpeechState,
    job: &Arc<Job>,
    segments: Vec<String>,
    voice: &ReplyVoice,
) -> SpeechResult<()> {
    let _claim = Claim { state, job };
    let started = Instant::now();
    let pool = match state.reply_pool(app, job, voice) {
        Ok(pool) => pool,
        Err(error) => {
            // Nothing is playing at this point, so the failure is the whole
            // story: logged where it happens rather than left to the caller.
            log::warn!("Read-aloud reply {} has no voice: {error}", job.generation);
            return Err(error);
        }
    };
    let playback = match state.open_playback(job) {
        Ok(playback) => playback,
        Err(error) => {
            log::warn!(
                "Read-aloud reply {} has no audio device: {error}",
                job.generation
            );
            return Err(error);
        }
    };
    let sink = AudioSink::new(playback);
    log::info!(
        "Read-aloud reply {} ready in {} ms",
        job.generation,
        started.elapsed().as_millis()
    );

    let result = speak_segments(
        segments,
        job,
        &pool,
        voice.speaker,
        &sink,
        |speaking, segment| {
            if state.is_current(job.generation) {
                emit_state(app, speaking, segment);
            }
        },
    );

    // `_claim` releases the slot when this function leaves, including the early
    // returns above: a finished reply must leave the slot as empty as a stopped
    // one, or a later stop would answer for a reply nobody can hear.
    match result {
        // A stop already silenced the device and announced the end. This job
        // still returns Ok: it was interrupted, not broken.
        _ if job.cancelled() => Ok(()),
        Err(error) => Err(error),
        Ok(()) => Ok(()),
    }
}

/// The text of one reply, arriving over time.
///
/// A batch reply closes the feed the moment it is built; a streaming reply
/// pushes segments as the model produces them and closes when the turn ends.
/// Both drive the same pipeline: the producer takes segment 0 for the full-core
/// lead session, and the look-ahead workers pull segment 1 onwards in the order
/// they arrived.
struct Feed {
    state: Mutex<FeedState>,
    /// Wakes a worker waiting for the next segment, and a producer waiting for
    /// the first one.
    wake: Condvar,
}

struct FeedState {
    /// Segments pushed so far, in reply order.
    segments: Vec<String>,
    /// The next index a worker may take. Index 0 is the lead's, so it starts at
    /// one: no worker can take the segment the first word is waiting on.
    dispatched: usize,
    /// No more segments will arrive.
    closed: bool,
}

impl Feed {
    fn new() -> Self {
        Self {
            state: Mutex::new(FeedState {
                segments: Vec::new(),
                dispatched: 1,
                closed: false,
            }),
            wake: Condvar::new(),
        }
    }

    /// Queues the segments a push carried. Empty segments are dropped here, so
    /// the index a worker takes is always an index a reader would hear.
    fn push(&self, segments: Vec<String>) {
        let mut state = self.state.lock().unwrap_or_else(|error| error.into_inner());
        if state.closed {
            // The reply is over. Text that arrives now belongs to no job.
            return;
        }
        let before = state.segments.len();
        state
            .segments
            .extend(segments.into_iter().filter(|text| !text.trim().is_empty()));
        let added = state.segments.len() != before;
        drop(state);
        if added {
            self.wake.notify_all();
        }
    }

    /// No more segments. A worker waiting for text leaves; a producer waiting
    /// for the end sees it.
    fn close(&self) {
        self.state
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .closed = true;
        self.wake.notify_all();
    }

    /// The segment at `index`, waiting for it to be pushed if it has not arrived
    /// yet. `None` means no such segment will ever come: the feed closed first,
    /// or the reply was cancelled.
    fn text_at(&self, index: usize, job: &Job) -> Option<String> {
        let mut state = self.state.lock().unwrap_or_else(|error| error.into_inner());
        loop {
            if let Some(text) = state.segments.get(index) {
                return Some(text.clone());
            }
            if state.closed || job.cancelled() {
                return None;
            }
            let (next, _) = self
                .wake
                .wait_timeout(state, DRAIN_POLL)
                .unwrap_or_else(|error| error.into_inner());
            state = next;
        }
    }

    /// The next segment a worker may synthesise, in arrival order. `None` ends
    /// the worker: the feed closed or the reply was cancelled.
    fn next(&self, job: &Job) -> Option<(usize, String)> {
        let mut state = self.state.lock().unwrap_or_else(|error| error.into_inner());
        loop {
            if let Some(text) = state.segments.get(state.dispatched) {
                let index = state.dispatched;
                let text = text.clone();
                state.dispatched += 1;
                return Some((index, text));
            }
            if state.closed || job.cancelled() {
                return None;
            }
            let (next, _) = self
                .wake
                .wait_timeout(state, DRAIN_POLL)
                .unwrap_or_else(|error| error.into_inner());
            state = next;
        }
    }

    /// How many segments exist, and whether more can arrive.
    fn counts(&self) -> (usize, bool) {
        let state = self.state.lock().unwrap_or_else(|error| error.into_inner());
        (state.segments.len(), state.closed)
    }
}

/// One open streaming reply: the text feed the worker reads, and the worker.
struct StreamSlot {
    generation: u64,
    /// The streaming reply's job, kept here while a deferred reply has not yet
    /// taken the job slot; `stop` and a newer batch command cancel it through
    /// this reference as well.
    job: Arc<Job>,
    feed: Arc<Feed>,
    join: Option<thread::JoinHandle<SpeechResult<()>>>,
}

/// One streaming reply: verify, open the device, then synthesise and play as
/// the feed fills.
///
/// The same wrapper as [`speak`]: the claim is released on every path, and a
/// cancelled reply returns `Ok` because a stop is not a failure. The reply
/// settles only when the last queued frame has played, so `speech_close`
/// resolving means the words are heard, not merely handed to the device.
fn speak_stream_reply(
    app: &AppHandle,
    state: &SpeechState,
    job: &Arc<Job>,
    feed: &Feed,
    voice: &ReplyVoice,
    deferred: bool,
) -> SpeechResult<()> {
    let _claim = Claim { state, job };
    let started = Instant::now();
    let pool = match state.reply_pool(app, job, voice) {
        Ok(pool) => pool,
        Err(error) => {
            // A reply that cannot load the voice never reaches the device. The
            // worker's own Result is the only report, and `close` is the only
            // caller that reads it, so it is logged here too.
            log::warn!("Read-aloud reply {} has no voice: {error}", job.generation);
            return Err(error);
        }
    };
    let playback = match if deferred {
        // Open the device early so the cold-start cost stays hidden, but leave
        // the ring with the filler until the first reply frame is ready.
        state.playback()
    } else {
        state.open_playback(job)
    } {
        Ok(playback) => playback,
        Err(error) => {
            log::warn!(
                "Read-aloud reply {} has no audio device: {error}",
                job.generation
            );
            return Err(error);
        }
    };
    let sink = if deferred {
        AudioSink::new_deferred(playback, state.clone(), Arc::clone(job))
    } else {
        AudioSink::new(playback)
    };
    log::info!(
        "Read-aloud reply {} ready in {} ms",
        job.generation,
        started.elapsed().as_millis()
    );

    let result = speak_stream(
        feed,
        job,
        &pool,
        voice.speaker,
        &sink,
        |speaking, segment| {
            if state.is_current(job.generation) {
                emit_state(app, speaking, segment);
            }
        },
    );

    match result {
        // A stop already silenced the device and announced the end. This job
        // still returns Ok: it was interrupted, not broken.
        _ if job.cancelled() => Ok(()),
        Err(error) => Err(error),
        Ok(()) => Ok(()),
    }
}

/// The hand-off between the synthesis workers and the producer.
///
/// `ready` is keyed by segment index, so the producer takes completions in
/// reply order no matter which worker finished first. `taken` is how many
/// segments the producer has removed; workers wait until their own index is
/// within [`QUEUE_DEPTH`] of it, which is what bounds the queue.
struct Handoff {
    ready: BTreeMap<usize, SpeechResult<Vec<f32>>>,
    /// Segments the producer has taken, in order.
    taken: usize,
    /// The producer has left; workers stop at their next check.
    closed: bool,
}

impl Handoff {
    fn new() -> Self {
        Self {
            ready: BTreeMap::new(),
            taken: 0,
            closed: false,
        }
    }
}

/// Synthesises ahead of playback on a pool of sessions and queues each segment
/// as soon as it is ready, in reply order.
///
/// The producer is this thread: it takes completions in order and pushes them
/// into the ring, blocking only when the ring is full. The first segment is
/// synthesised here, on the full-core lead session, so the first word is never
/// slower than a lone session. The workers are [`SynthesisPool`] look-ahead
/// sessions; a bundle segment is dispatched as soon as a worker is free, not
/// after the previous segment drains, so a synthesis that outlasts the segment
/// before it is absorbed by the segments already queued instead of emptying the
/// ring. A pool that [`one_sentence_ahead`](SynthesisPool::one_sentence_ahead)
/// is started one segment later, once the segment before it is queued: at most
/// one sentence ahead of playback, in reply order. Waiting for the network is
/// never called a stalled device; the ring's own progress watchdog owns that
/// classification and its reopen path.
///
/// The queue holds [`QUEUE_DEPTH`] segments; the ring holds at least that much
/// audio (see [`RING_SECONDS`]), so a ready segment is always accepted without
/// waiting for the device to finish the one before it.
///
/// State events follow the device, not the queue: a monitor reads the frame
/// count the callback has consumed and names a segment only once its first
/// frame is audible. The reply settles when the last queued frame has played.
///
/// Split from [`speak`] so the queue can be tested without a model, a device or
/// an app handle: the pool produces one segment's PCM and `sink` plays it.
fn speak_segments<P, E>(
    segments: Vec<String>,
    job: &Job,
    pool: &P,
    speaker: usize,
    sink: &dyn PlaybackSink,
    on_state: E,
) -> SpeechResult<()>
where
    P: SynthesisPool,
    E: Fn(bool, usize) + Sync,
{
    let feed = Feed::new();
    feed.push(segments);
    feed.close();
    speak_stream(&feed, job, pool, speaker, sink, on_state)
}

/// The streaming form of [`speak_segments`]: the text arrives over time and the
/// same pipeline synthesises it ahead of playback.
///
/// Reading segment 0 waits for the first push; the look-ahead workers wait for
/// the next one. Closing the feed is what tells both that the reply is
/// complete, so the reply's last word plays exactly as a batch reply's does.
fn speak_stream<P, E>(
    feed: &Feed,
    job: &Job,
    pool: &P,
    speaker: usize,
    sink: &dyn PlaybackSink,
    on_state: E,
) -> SpeechResult<()>
where
    P: SynthesisPool,
    E: Fn(bool, usize) + Sync,
{
    let width = pool.width().max(1);

    let handoff = Mutex::new(Handoff::new());
    let wake = Condvar::new();

    // Where each queued segment begins. Appended by the producer, read by the
    // monitor, so the state names the segment the device is playing.
    let timeline = Mutex::new(Vec::<(usize, u64)>::new());
    let announced = AtomicUsize::new(0);
    // The last segment whose first frame reached the device, as `segment + 1`
    // so zero means "nothing is audible yet". Written by the monitor alone.
    let audible = AtomicUsize::new(0);
    let done = AtomicBool::new(false);

    let outcome = thread::scope(|scope| -> SpeechResult<()> {
        // The monitor is the only caller of `on_state(true, ..)`: it runs while
        // the producer is blocked in a full ring, which is exactly when the
        // producer cannot poll the device itself.
        scope.spawn(|| {
            let announce = || {
                let played = sink.played();
                let starts = timeline.lock().unwrap_or_else(|error| error.into_inner());
                let mut position = announced.load(Ordering::Acquire);
                while position < starts.len() {
                    let (segment, start) = starts[position];
                    // Strictly past the start: a frame of this segment has
                    // actually been consumed. `played == start` means the
                    // audio was only just queued, which is not yet "playing".
                    if played <= start {
                        break;
                    }
                    job.segment.store(segment, Ordering::SeqCst);
                    audible.store(segment + 1, Ordering::SeqCst);
                    on_state(true, segment);
                    position += 1;
                    announced.store(position, Ordering::Release);
                }
            };
            loop {
                announce();
                if done.load(Ordering::Acquire) || job.cancelled() {
                    // One last pass when the reply ended on its own; a stop
                    // has already announced the end and names no segment.
                    if done.load(Ordering::Acquire) {
                        announce();
                    }
                    return;
                }
                thread::sleep(DRAIN_POLL);
            }
        });

        for worker in 0..width {
            let handoff = &handoff;
            let wake = &wake;
            let audible = &audible;
            scope.spawn(move || loop {
                // The lead session owns index 0; a worker starts at one and
                // waits for text rather than indexing a batch it was handed.
                let Some((index, text)) = feed.next(job) else {
                    return;
                };
                {
                    let mut queue = handoff.lock().unwrap_or_else(|error| error.into_inner());
                    loop {
                        if queue.closed || job.cancelled() {
                            return;
                        }
                        let ready = if pool.one_sentence_ahead() {
                            // One sentence ahead: this sentence starts once
                            // the one before it is queued and the sentence
                            // before that is already playing, so at most one
                            // sentence is requested beyond the queued audio
                            // and never a full queue ahead. The next worker's
                            // index waits on `taken` until then, so only one
                            // request is in flight and strict play order is
                            // preserved. No clock here: the producer polls
                            // real output health in `poll_wait` while it
                            // waits, so a healthy network wait never looks
                            // like a lost device.
                            queue.taken >= index && audible.load(Ordering::SeqCst) + 1 >= index
                        } else {
                            index < queue.taken + QUEUE_DEPTH
                        };
                        if ready {
                            break;
                        }
                        let (next, _) = wake
                            .wait_timeout(queue, DRAIN_POLL)
                            .unwrap_or_else(|error| error.into_inner());
                        queue = next;
                    }
                }
                let result = pool.synthesize(worker, &text, speaker);
                let mut queue = handoff.lock().unwrap_or_else(|error| error.into_inner());
                if queue.closed {
                    return;
                }
                queue.ready.insert(index, result);
                drop(queue);
                wake.notify_all();
            });
        }

        // Producer: take segments in order and queue each one as it arrives.
        let mut cursor: Option<u64> = None;
        let mut failure: Option<String> = None;
        let mut index = 0;
        loop {
            if job.cancelled() {
                break;
            }
            if index == 0 {
                // The first word is the one the listener is waiting for, so it
                // is synthesised on the full-core session rather than on a
                // look-ahead worker that owns only a share of the cores. Its
                // chunks are queued as they arrive, not after the whole
                // segment has been synthesised.
                let Some(text) = feed.text_at(0, job) else {
                    break;
                };
                sink.begin_segment(0);
                let mut queued_any = false;
                let mut enqueue_failure: Option<String> = None;
                let streamed = {
                    let timeline = &timeline;
                    let mut emit = |pcm: Vec<f32>| -> SpeechResult<()> {
                        if pcm.is_empty() {
                            return Ok(());
                        }
                        if job.cancelled() {
                            return Err(cloud::CANCELLED.to_string());
                        }
                        // The segment begins where the previous one ended. The
                        // first begins at the frame the sink says its queued
                        // audio starts, which for a deferred reply is behind
                        // any filler tail still playing.
                        let before = sink.played();
                        match sink.enqueue_stream(&pcm, job) {
                            Ok(Some(target)) => {
                                let start = if !queued_any {
                                    sink.last_enqueued_start().or(cursor).unwrap_or(before)
                                } else {
                                    cursor.unwrap_or_else(|| {
                                        sink.last_enqueued_start().unwrap_or(before)
                                    })
                                };
                                if !queued_any && target > start {
                                    queued_any = true;
                                    log::info!(
                                        "Read-aloud first segment queued ({}), {} frame(s)",
                                        job.generation,
                                        pcm.len()
                                    );
                                    timeline
                                        .lock()
                                        .unwrap_or_else(|error| error.into_inner())
                                        .push((0, start));
                                }
                                cursor = Some(target);
                                Ok(())
                            }
                            Ok(None) => Err(cloud::CANCELLED.to_string()),
                            Err(error) => {
                                enqueue_failure = Some(error.clone());
                                Err(error)
                            }
                        }
                    };
                    pool.synthesize_lead_streaming(&text, speaker, &mut emit)
                };
                if let Err(error) = streamed {
                    if !job.cancelled() {
                        failure = Some(enqueue_failure.unwrap_or(error));
                    }
                    break;
                }
                if job.cancelled() {
                    break;
                }
                let before = sink.played();
                match sink.finish_stream(job) {
                    Ok(Some(target)) => {
                        if !queued_any {
                            let start = sink.last_enqueued_start().or(cursor).unwrap_or(before);
                            log::info!(
                                "Read-aloud first segment queued ({}), trailing frame(s)",
                                job.generation
                            );
                            timeline
                                .lock()
                                .unwrap_or_else(|error| error.into_inner())
                                .push((0, start));
                        }
                        cursor = Some(target);
                    }
                    Ok(None) => {}
                    Err(error) => {
                        if !job.cancelled() {
                            failure = Some(error);
                        }
                        break;
                    }
                }
                index += 1;
                let mut queue = handoff.lock().unwrap_or_else(|error| error.into_inner());
                queue.taken = index;
                drop(queue);
                wake.notify_all();
                continue;
            }

            let mut wait_failure: Option<String> = None;
            let bundle = {
                let mut queue = handoff.lock().unwrap_or_else(|error| error.into_inner());
                let mut dry_since: Option<Instant> = None;
                let mut dry_logged = false;
                loop {
                    if let Some(bundle) = queue.ready.remove(&index) {
                        if let Some(since) = dry_since {
                            log::info!(
                                "Read-aloud reply {} segment {} arrived after {} ms of waiting while the device was dry: played {} frame(s), queued {} frame(s)",
                                job.generation,
                                index,
                                since.elapsed().as_millis(),
                                sink.played(),
                                sink.queued()
                            );
                        }
                        break Some(bundle);
                    }
                    // A closed feed that is shorter than this index means no
                    // worker will ever produce it: the reply is complete.
                    let (length, closed) = feed.counts();
                    if closed && index >= length {
                        break None;
                    }
                    if !job.cancelled() {
                        if let Err(error) = sink.poll_wait(job, index) {
                            wait_failure = Some(error);
                            break None;
                        }
                        if let Some(target) = cursor {
                            if sink.played() >= target {
                                let since = *dry_since.get_or_insert_with(Instant::now);
                                if !dry_logged && since.elapsed() >= Duration::from_millis(200) {
                                    dry_logged = true;
                                    log::info!(
                                        "Read-aloud reply {} waiting for segment {}: device ran dry, played {} frame(s), queued {} frame(s), waited {} ms; network wait, device not lost",
                                        job.generation,
                                        index,
                                        sink.played(),
                                        sink.queued(),
                                        since.elapsed().as_millis()
                                    );
                                }
                            }
                        }
                    }
                    let (next, _) = wake
                        .wait_timeout(queue, DRAIN_POLL)
                        .unwrap_or_else(|error| error.into_inner());
                    queue = next;
                    if job.cancelled() {
                        break None;
                    }
                }
            };
            let Some(bundle) = bundle else {
                if let Some(error) = wait_failure {
                    failure = Some(error);
                }
                break;
            };

            // A stop can land while this segment was being synthesised. It
            // must not be queued after the device was silenced.
            if job.cancelled() {
                break;
            }

            match bundle {
                Ok(pcm) if pcm.is_empty() => {}
                Ok(pcm) => {
                    let before = sink.played();
                    sink.begin_segment(index);
                    match sink.enqueue(&pcm, job) {
                        Ok(Some(target)) => {
                            let start = cursor
                                .unwrap_or_else(|| sink.last_enqueued_start().unwrap_or(before));
                            timeline
                                .lock()
                                .unwrap_or_else(|error| error.into_inner())
                                .push((index, start));
                            cursor = Some(target);
                        }
                        Ok(None) => break,
                        Err(error) => {
                            failure = Some(error);
                            break;
                        }
                    }
                }
                Err(error) => {
                    failure = Some(error);
                    break;
                }
            }

            index += 1;
            let mut queue = handoff.lock().unwrap_or_else(|error| error.into_inner());
            queue.taken = index;
            drop(queue);
            wake.notify_all();
        }

        // The reply is over on every path from here: a failure, a cancelled
        // ring, or the caller's close. Closing the feed is what releases a
        // look-ahead worker still waiting for text — without it the workers
        // would park forever and this thread would never join. It is
        // idempotent, so the caller's own close is unharmed.
        feed.close();

        // Stop the workers before touching the device again: nothing they
        // produce after this point can be played.
        {
            let mut queue = handoff.lock().unwrap_or_else(|error| error.into_inner());
            queue.closed = true;
            queue.ready.clear();
        }
        wake.notify_all();

        if let Some(error) = failure {
            // Let the audio already queued finish rather than cutting a word in
            // half, then report the failure.
            if let Some(target) = cursor {
                let _ = sink.drain(target, job);
            }
            done.store(true, Ordering::Release);
            return Err(error);
        }

        if let Some(target) = cursor {
            match sink.drain(target, job) {
                Ok(PlayOutcome::Played) => {}
                Ok(PlayOutcome::Cancelled) => {}
                Err(error) => {
                    done.store(true, Ordering::Release);
                    return Err(error);
                }
            }
        }

        done.store(true, Ordering::Release);
        Ok(())
    });

    // The monitor has stopped, so a finished reply announces its end after the
    // last segment, never before one of them. An interrupted one has already
    // been announced by `speech_stop`. A stream that never received text has
    // no segment to name.
    let (length, _) = feed.counts();
    if outcome.is_ok() && !job.cancelled() && length > 0 {
        on_state(false, length - 1);
    }
    match &outcome {
        Ok(()) if job.cancelled() => log::info!(
            "Read-aloud reply {} cut after {length} segment(s)",
            job.generation
        ),
        Ok(()) => log::info!(
            "Read-aloud reply {} played {length} segment(s)",
            job.generation
        ),
        Err(error) => log::warn!("Read-aloud reply {} failed: {error}", job.generation),
    }
    outcome
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::mpsc;

    /// Records what happens to each segment, in the order it happens.
    struct TestSink {
        events: Mutex<Vec<String>>,
        /// Cancels the reply once this many segments have been queued, standing
        /// in for a stop that lands during playback or synthesis.
        stop_after: Mutex<Option<(usize, Arc<Job>)>>,
        /// Fails the reply with this message instead of playing it.
        fail: Option<String>,
        played: AtomicU64,
        enqueued: AtomicUsize,
    }

    impl TestSink {
        fn new() -> Self {
            Self {
                events: Mutex::new(Vec::new()),
                stop_after: Mutex::new(None),
                fail: None,
                played: AtomicU64::new(0),
                enqueued: AtomicUsize::new(0),
            }
        }

        /// Cancels `job` once `segments` have been queued.
        fn stop_after(&self, segments: usize, job: Arc<Job>) {
            *self
                .stop_after
                .lock()
                .unwrap_or_else(|error| error.into_inner()) = Some((segments, job));
        }

        fn record(&self, event: String) {
            self.events
                .lock()
                .unwrap_or_else(|error| error.into_inner())
                .push(event);
        }

        fn events(&self) -> Vec<String> {
            self.events
                .lock()
                .unwrap_or_else(|error| error.into_inner())
                .clone()
        }
    }

    impl PlaybackSink for TestSink {
        fn enqueue(&self, samples: &[f32], job: &Job) -> SpeechResult<Option<u64>> {
            self.record(format!("enqueue {}", samples[0] as i32));
            if let Some(failure) = &self.fail {
                return Err(failure.clone());
            }
            if job.cancelled() {
                return Ok(None);
            }
            // The target is the frame count after this segment, matching the
            // real sink: `start + len`, not `start`.
            let target = self
                .played
                .fetch_add(samples.len() as u64, Ordering::SeqCst)
                + samples.len() as u64;
            let count = self.enqueued.fetch_add(1, Ordering::SeqCst) + 1;
            let cancel = self
                .stop_after
                .lock()
                .unwrap_or_else(|error| error.into_inner())
                .as_ref()
                .filter(|(after, _)| *after == count)
                .map(|(_, job)| Arc::clone(job));
            if let Some(job) = cancel {
                job.cancel.store(true, Ordering::SeqCst);
            }
            Ok(Some(target))
        }

        fn drain(&self, target: u64, job: &Job) -> SpeechResult<PlayOutcome> {
            self.record(format!("drain {target}"));
            if let Some(failure) = &self.fail {
                return Err(failure.clone());
            }
            // A stop silences the device before the reply can drain.
            if job.cancelled() {
                return Ok(PlayOutcome::Cancelled);
            }
            let played = self.played.load(Ordering::SeqCst);
            self.played.store(played.max(target), Ordering::SeqCst);
            Ok(PlayOutcome::Played)
        }

        fn played(&self) -> u64 {
            self.played.load(Ordering::SeqCst)
        }
    }

    /// A device whose playback starts late: nothing is audible until `delay`,
    /// then one frame is consumed and the rest follow at `fps`. Before the
    /// delay, audio is only queued, which is what a stalled or slow start
    /// looks like from the pool.
    struct DelayedSink {
        started: Instant,
        delay: Duration,
        fps: u64,
        queued: AtomicU64,
    }

    impl DelayedSink {
        fn new(delay: Duration, fps: u64) -> Self {
            Self {
                started: Instant::now(),
                delay,
                fps,
                queued: AtomicU64::new(0),
            }
        }
    }

    impl PlaybackSink for DelayedSink {
        fn enqueue(&self, samples: &[f32], job: &Job) -> SpeechResult<Option<u64>> {
            if job.cancelled() {
                return Ok(None);
            }
            let queued = self
                .queued
                .fetch_add(samples.len() as u64, Ordering::SeqCst)
                + samples.len() as u64;
            Ok(Some(queued))
        }

        fn drain(&self, target: u64, job: &Job) -> SpeechResult<PlayOutcome> {
            while self.played() < target {
                if job.cancelled() {
                    return Ok(PlayOutcome::Cancelled);
                }
                thread::sleep(DRAIN_POLL);
            }
            Ok(PlayOutcome::Played)
        }

        fn played(&self) -> u64 {
            let elapsed = self.started.elapsed();
            if elapsed < self.delay {
                return 0;
            }
            // The first frame is taken the moment playback starts, so the
            // segment before the next one is audible from that instant.
            let seconds = (elapsed - self.delay).as_secs_f64();
            let frames = 1 + (seconds * self.fps as f64) as u64;
            frames.min(self.queued.load(Ordering::SeqCst))
        }
    }

    /// A synthesis pool a test can dictate: the same closure answers every
    /// worker, so the tests assert the queue around it, not the model.
    struct TestPool {
        synth: Box<dyn Fn(&str) -> SpeechResult<Vec<f32>> + Sync + Send>,
        /// The first segment's session, when a test wants to see which one the
        /// lead took. Omitted runs the same closure as the workers.
        lead: Option<Box<dyn Fn(&str) -> SpeechResult<Vec<f32>> + Sync + Send>>,
        width: usize,
        /// Whether the pool starts a segment once the one before it is queued,
        /// as the cloud voice does: one sentence ahead, never a queue ahead.
        waits: bool,
    }

    impl TestPool {
        fn new(synth: impl Fn(&str) -> SpeechResult<Vec<f32>> + Sync + Send + 'static) -> Self {
            Self {
                synth: Box::new(synth),
                lead: None,
                width: 2,
                waits: false,
            }
        }

        /// Makes the pool behave like the cloud voice: one request in flight,
        /// started once the sentence before it is queued.
        fn with_waits(mut self, waits: bool) -> Self {
            self.waits = waits;
            self
        }

        /// Answers the first segment from its own session, so a test can prove
        /// the first word did not go through the pool.
        fn with_lead(
            mut self,
            lead: impl Fn(&str) -> SpeechResult<Vec<f32>> + Sync + Send + 'static,
        ) -> Self {
            self.lead = Some(Box::new(lead));
            self
        }

        /// Parallel workers, or one to make the synthesis order predictable.
        fn with_width(mut self, width: usize) -> Self {
            self.width = width;
            self
        }
    }

    impl SynthesisPool for TestPool {
        fn width(&self) -> usize {
            self.width
        }

        fn one_sentence_ahead(&self) -> bool {
            self.waits
        }

        fn synthesize(
            &self,
            _worker: usize,
            text: &str,
            _speaker: usize,
        ) -> SpeechResult<Vec<f32>> {
            (self.synth)(text)
        }

        fn synthesize_lead(&self, text: &str, _speaker: usize) -> SpeechResult<Vec<f32>> {
            match &self.lead {
                Some(lead) => lead(text),
                None => (self.synth)(text),
            }
        }
    }

    fn sha_of(bytes: &[u8]) -> &'static str {
        // Leaked deliberately: a test process is short-lived, and the pins table
        // borrows `&'static str`.
        Box::leak(format!("{:x}", Sha256::digest(bytes)).into_boxed_str())
    }

    /// Segments with distinct first samples, so the sink can name them.
    fn segments() -> Vec<String> {
        vec!["One.".into(), "Two.".into(), "Three.".into()]
    }

    /// A real-time factor can only be read off this line if it names the
    /// thread count and the audio it made. The docs and every stored phone
    /// measurement filter logcat on this prefix, so the format is a contract.
    #[test]
    fn the_synthesis_line_names_its_role_threads_and_audio() {
        assert_eq!(
            synthesis_log_line("lead", 1_759, 1_300, 4),
            "Read-aloud synthesis (lead): 1759 ms for 1300 ms of audio at 4 thread(s)"
        );
        assert_eq!(
            synthesis_log_line("look-ahead", 740, 900, 2),
            "Read-aloud synthesis (look-ahead): 740 ms for 900 ms of audio at 2 thread(s)"
        );
    }

    /// Appends every queue and drain to one shared log, so synthesis and
    /// playback interleave in the order the user would hear it.
    struct LogSink(Arc<Mutex<Vec<String>>>, AtomicU64);

    impl PlaybackSink for LogSink {
        fn enqueue(&self, samples: &[f32], _job: &Job) -> SpeechResult<Option<u64>> {
            {
                let mut log = self.0.lock().unwrap_or_else(|error| error.into_inner());
                log.push(format!("enqueue {}", samples[0] as i32));
            }
            // The real sink returns the frame count the device will have taken
            // by the time the segment is over, so the test does the same.
            Ok(Some(
                self.1.fetch_add(samples.len() as u64, Ordering::SeqCst) + samples.len() as u64,
            ))
        }

        fn drain(&self, target: u64, _job: &Job) -> SpeechResult<PlayOutcome> {
            self.0
                .lock()
                .unwrap_or_else(|error| error.into_inner())
                .push(format!("drain {target}"));
            Ok(PlayOutcome::Played)
        }

        fn played(&self) -> u64 {
            self.1.load(Ordering::SeqCst)
        }
    }

    #[test]
    fn the_queue_keeps_the_reply_order() {
        let job = Job::new(0);
        let log = Arc::new(Mutex::new(Vec::<String>::new()));
        let sink = LogSink(Arc::clone(&log), AtomicU64::new(0));
        let synth_log = Arc::clone(&log);
        let pool = TestPool::new(move |text| {
            let mut log = synth_log.lock().unwrap_or_else(|error| error.into_inner());
            log.push(format!("synth {}", text.len() as i32));
            Ok(vec![text.len() as f32; 4])
        });

        speak_segments(segments(), &job, &pool, DEFAULT_SPEAKER, &sink, |_, _| {}).unwrap();

        let events = log
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .clone();
        let enqueued: Vec<&String> = events
            .iter()
            .filter(|event| event.starts_with("enqueue"))
            .collect();
        // Completion order is whatever the workers finish in; the queue must
        // still hand the reply to the device in spoken order.
        assert_eq!(
            enqueued,
            vec!["enqueue 4", "enqueue 4", "enqueue 6"],
            "the queue hands segments over in reply order: {events:?}"
        );
        // Every segment was in hand before the first frame had finished
        // playing: synthesis ran ahead of the device instead of behind it.
        let first_drain = events
            .iter()
            .position(|event| event.starts_with("drain"))
            .expect("the reply drained");
        let final_synthesis = events
            .iter()
            .rposition(|event| event.starts_with("synth"))
            .expect("the reply synthesised");
        assert!(
            final_synthesis < first_drain,
            "the whole queue was synthesised before the last segment drained: {events:?}"
        );
    }

    #[test]
    fn a_stop_mid_queue_drops_the_rest_of_the_reply() {
        let job = Arc::new(Job::new(1));
        let sink = TestSink::new();
        sink.stop_after(1, Arc::clone(&job));
        let synthesised = Mutex::new(Vec::<String>::new());
        let pool = TestPool::new(move |text| {
            synthesised
                .lock()
                .unwrap_or_else(|error| error.into_inner())
                .push(text.to_owned());
            Ok(vec![1.0; 4])
        });

        let result = speak_segments(segments(), &job, &pool, DEFAULT_SPEAKER, &sink, |_, _| {});

        assert!(result.is_ok(), "an interruption is not a failure");
        let enqueued = sink
            .events()
            .into_iter()
            .filter(|event| event.starts_with("enqueue"))
            .count();
        assert_eq!(enqueued, 1, "only the playing segment is heard");
    }

    #[test]
    fn a_stop_during_synthesis_drops_the_rest_of_the_reply() {
        let job = Arc::new(Job::new(1));
        let sink = TestSink::new();
        // A handshake, so "segment 1 is being synthesised" is a fact the test
        // can act on rather than a sleep that hopes for it.
        let (started_tx, started_rx) = mpsc::channel::<()>();
        let (release_tx, release_rx) = mpsc::channel::<()>();
        let started_tx = Arc::new(Mutex::new(started_tx));
        let release_rx = Arc::new(Mutex::new(release_rx));
        let pool = {
            let started_tx = Arc::clone(&started_tx);
            let release_rx = Arc::clone(&release_rx);
            TestPool::new(move |text| {
                if text == "Two." {
                    started_tx
                        .lock()
                        .unwrap_or_else(|error| error.into_inner())
                        .send(())
                        .expect("signal");
                    release_rx
                        .lock()
                        .unwrap_or_else(|error| error.into_inner())
                        .recv()
                        .expect("release");
                }
                Ok(vec![1.0; 4])
            })
            .with_width(1)
        };
        let started_rx = Mutex::new(started_rx);
        let release_tx = Mutex::new(release_tx);

        thread::scope(|scope| {
            let run = scope.spawn(|| {
                speak_segments(segments(), &job, &pool, DEFAULT_SPEAKER, &sink, |_, _| {})
            });
            started_rx
                .lock()
                .unwrap_or_else(|error| error.into_inner())
                .recv_timeout(Duration::from_secs(5))
                .expect("segment 1 reached synthesis");
            // Wait for the first segment to be queued, so the stop lands while
            // the second is mid-synthesis, not before the first was heard.
            let deadline = Instant::now() + Duration::from_secs(5);
            while !sink
                .events()
                .iter()
                .any(|event| event.starts_with("enqueue"))
            {
                assert!(Instant::now() < deadline, "segment 0 was never queued");
                thread::sleep(Duration::from_millis(1));
            }
            job.cancel.store(true, Ordering::SeqCst);
            release_tx
                .lock()
                .unwrap_or_else(|error| error.into_inner())
                .send(())
                .expect("release");
            assert!(
                run.join().expect("the reply worker joined").is_ok(),
                "an interruption is not a failure"
            );
        });

        let enqueued = sink
            .events()
            .into_iter()
            .filter(|event| event.starts_with("enqueue"))
            .count();
        assert_eq!(
            enqueued, 1,
            "the segment a stop caught in synthesis must not be queued"
        );
    }

    #[test]
    fn a_segment_with_no_audio_does_not_block_the_queue() {
        let job = Job::new(0);
        let sink = TestSink::new();
        let pool = TestPool::new(|text| {
            Ok(if text == "..." {
                Vec::new()
            } else {
                vec![1.0; 3]
            })
        });

        speak_segments(
            vec!["...".into(), "Two.".into()],
            &job,
            &pool,
            DEFAULT_SPEAKER,
            &sink,
            |_, _| {},
        )
        .unwrap();

        let enqueued: Vec<String> = sink
            .events()
            .into_iter()
            .filter(|event| event.starts_with("enqueue"))
            .collect();
        assert_eq!(enqueued, vec!["enqueue 1"]);
    }

    #[test]
    fn a_failed_segment_fails_the_reply() {
        let job = Job::new(0);
        let sink = TestSink::new();
        let pool = TestPool::new(|_| Err("model broke".into()));

        let result = speak_segments(segments(), &job, &pool, DEFAULT_SPEAKER, &sink, |_, _| {});

        assert_eq!(result, Err("model broke".to_string()));
    }

    #[test]
    fn a_synthesis_error_after_audio_started_lets_the_audible_part_finish() {
        let job = Job::new(0);
        let sink = TestSink::new();
        let calls = AtomicUsize::new(0);
        let pool = TestPool::new(move |_| {
            // Segment 0 is fine; the next run breaks the model.
            if calls.fetch_add(1, Ordering::SeqCst) == 0 {
                Ok(vec![1.0; 4])
            } else {
                Err("model broke".into())
            }
        })
        .with_width(1);

        let result = speak_segments(segments(), &job, &pool, DEFAULT_SPEAKER, &sink, |_, _| {});

        assert_eq!(result, Err("model broke".to_string()));
        let events = sink.events();
        assert!(
            events.iter().any(|event| event == "enqueue 1"),
            "the first segment was queued: {events:?}"
        );
        assert!(
            events.iter().any(|event| event == "drain 4"),
            "the audible part was allowed to finish before the failure: {events:?}"
        );
    }

    #[test]
    fn a_pushed_stream_plays_in_order_without_a_cold_start() {
        let job = Arc::new(Job::new(1));
        let log = Arc::new(Mutex::new(Vec::<String>::new()));
        let sink = LogSink(Arc::clone(&log), AtomicU64::new(0));
        let pool_log = Arc::clone(&log);
        let worker_log = Arc::clone(&pool_log);
        let pool = TestPool::new(move |text| {
            worker_log
                .lock()
                .unwrap_or_else(|error| error.into_inner())
                .push(format!("pool {text}"));
            Ok(vec![text.len() as f32; 4])
        })
        .with_lead(move |text| {
            pool_log
                .lock()
                .unwrap_or_else(|error| error.into_inner())
                .push(format!("lead {text}"));
            Ok(vec![text.len() as f32; 4])
        });

        let feed = Arc::new(Feed::new());
        let feeding = Arc::clone(&feed);
        let events = Arc::clone(&log);
        let contains = |events: &Arc<Mutex<Vec<String>>>, wanted: &str| {
            let deadline = Instant::now() + Duration::from_secs(5);
            loop {
                if events
                    .lock()
                    .unwrap_or_else(|error| error.into_inner())
                    .iter()
                    .any(|event| event == wanted)
                {
                    return;
                }
                assert!(
                    Instant::now() < deadline,
                    "the reply never reached {wanted}: {:?}",
                    events.lock().unwrap_or_else(|error| error.into_inner())
                );
                thread::sleep(Duration::from_millis(1));
            }
        };

        thread::scope(|scope| {
            let run = scope.spawn(|| {
                speak_stream(
                    feed.as_ref(),
                    &job,
                    &pool,
                    DEFAULT_SPEAKER,
                    &sink,
                    |_, _| {},
                )
            });

            // The reply arrives one sentence at a time, as a streamed reply
            // does: the job is open across all of them.
            feeding.push(vec!["One.".into()]);
            contains(&events, "enqueue 4");
            feeding.push(vec!["Two.".into()]);
            // The second sentence was synthesised while the first was still
            // the reply's only audio: no cold start at the boundary.
            contains(&events, "pool Two.");
            feeding.push(vec!["Three.".into()]);
            feeding.close();

            run.join().expect("the reply worker joined").unwrap();
        });

        let events = log
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .clone();
        let enqueued: Vec<&String> = events
            .iter()
            .filter(|event| event.starts_with("enqueue"))
            .collect();
        assert_eq!(
            enqueued,
            vec!["enqueue 4", "enqueue 4", "enqueue 6"],
            "the pushed stream plays in reply order: {events:?}"
        );
        assert_eq!(
            events.iter().filter(|event| *event == "lead One.").count(),
            1,
            "the first segment was synthesised on the full-core lead: {events:?}"
        );
        assert!(
            events.iter().all(|event| event != "pool One."),
            "the first word never went through the pool: {events:?}"
        );
        let first_drain = events
            .iter()
            .position(|event| event.starts_with("drain"))
            .expect("the reply drained");
        let second_synth = events
            .iter()
            .position(|event| event == "pool Two.")
            .expect("the second segment was synthesised");
        assert!(
            second_synth < first_drain,
            "look-ahead ran before playback ended: {events:?}"
        );
    }

    /// A device a test advances by hand: enqueued audio stays queued until
    /// `advance` marks frames played, so overlap and waiting are deterministic.
    struct GateSink {
        played: AtomicU64,
        queued: AtomicU64,
        events: Arc<Mutex<Vec<String>>>,
    }

    impl GateSink {
        fn new(events: Arc<Mutex<Vec<String>>>) -> Self {
            Self {
                played: AtomicU64::new(0),
                queued: AtomicU64::new(0),
                events,
            }
        }

        fn advance(&self, frames: u64) {
            let played = self.played.fetch_add(frames, Ordering::SeqCst) + frames;
            assert!(played <= self.queued.load(Ordering::SeqCst));
        }
    }

    impl PlaybackSink for GateSink {
        fn enqueue(&self, samples: &[f32], job: &Job) -> SpeechResult<Option<u64>> {
            if job.cancelled() {
                return Ok(None);
            }
            let total = self
                .queued
                .fetch_add(samples.len() as u64, Ordering::SeqCst)
                + samples.len() as u64;
            self.events
                .lock()
                .unwrap_or_else(|error| error.into_inner())
                .push(format!("queue {}", samples[0] as i32));
            Ok(Some(total))
        }

        fn drain(&self, target: u64, job: &Job) -> SpeechResult<PlayOutcome> {
            loop {
                if job.cancelled() {
                    return Ok(PlayOutcome::Cancelled);
                }
                if self.played.load(Ordering::SeqCst) >= target {
                    return Ok(PlayOutcome::Played);
                }
                thread::sleep(DRAIN_POLL);
            }
        }

        fn played(&self) -> u64 {
            self.played.load(Ordering::SeqCst)
        }

        fn queued(&self) -> u64 {
            self.queued
                .load(Ordering::SeqCst)
                .saturating_sub(self.played.load(Ordering::SeqCst))
        }
    }

    #[test]
    fn a_cloud_worker_starts_the_next_sentence_before_the_first_plays_and_never_runs_a_queue_ahead()
    {
        let job = Arc::new(Job::new(1));
        let events = Arc::new(Mutex::new(Vec::<String>::new()));
        let sink = Arc::new(GateSink::new(Arc::clone(&events)));
        let (two_started_tx, two_started) = mpsc::channel();
        let (three_started_tx, three_started) = mpsc::channel();
        let four_started = Arc::new(AtomicUsize::new(0));
        let (release_two_tx, release_two) = mpsc::channel::<()>();
        let (release_three_tx, release_three) = mpsc::channel::<()>();
        let release_two = Arc::new(Mutex::new(release_two));
        let release_three = Arc::new(Mutex::new(release_three));
        let synth_events = Arc::clone(&events);
        let four_log = Arc::clone(&four_started);
        let pool = TestPool::new(move |text| {
            synth_events
                .lock()
                .unwrap_or_else(|error| error.into_inner())
                .push(format!("start {text}"));
            match text {
                "Two." => {
                    two_started_tx.send(()).unwrap();
                    release_two
                        .lock()
                        .unwrap_or_else(|error| error.into_inner())
                        .recv_timeout(Duration::from_secs(5))
                        .expect("the test released the second request");
                }
                "Three." => {
                    three_started_tx.send(()).unwrap();
                    release_three
                        .lock()
                        .unwrap_or_else(|error| error.into_inner())
                        .recv_timeout(Duration::from_secs(5))
                        .expect("the test released the third request");
                }
                "Four." => {
                    four_log.fetch_add(1, Ordering::SeqCst);
                }
                _ => {}
            }
            synth_events
                .lock()
                .unwrap_or_else(|error| error.into_inner())
                .push(format!("done {text}"));
            let tag = match text {
                "One." => 1.0,
                "Two." => 2.0,
                "Three." => 3.0,
                _ => 4.0,
            };
            Ok(vec![tag; 4])
        })
        .with_waits(true)
        .with_width(2)
        .with_lead({
            let events = Arc::clone(&events);
            move |text| {
                events
                    .lock()
                    .unwrap_or_else(|error| error.into_inner())
                    .push(format!("lead {text}"));
                Ok(vec![1.0; 4])
            }
        });

        let feed = Arc::new(Feed::new());
        feed.push(vec![
            "One.".into(),
            "Two.".into(),
            "Three.".into(),
            "Four.".into(),
        ]);
        feed.close();

        thread::scope(|scope| {
            let run = scope.spawn(|| {
                speak_stream(
                    &feed,
                    &job,
                    &pool,
                    DEFAULT_SPEAKER,
                    sink.as_ref(),
                    |_, _| {},
                )
            });

            // The first sentence goes out at once on the lead session.
            two_started
                .recv_timeout(Duration::from_secs(2))
                .expect("the second request started");
            assert_eq!(sink.played(), 0, "the second request waited for playback");
            let snapshot = events
                .lock()
                .unwrap_or_else(|error| error.into_inner())
                .clone();
            assert!(snapshot.iter().any(|event| event == "lead One."));
            assert!(snapshot.iter().any(|event| event == "queue 1"));
            let queued_one = snapshot
                .iter()
                .position(|event| event == "queue 1")
                .unwrap();
            let started_two = snapshot
                .iter()
                .position(|event| event == "start Two.")
                .unwrap();
            assert!(
                queued_one < started_two,
                "the second request ran before the first sentence was queued: {snapshot:?}"
            );

            // The third sentence waits while the second is still in flight.
            thread::sleep(Duration::from_millis(80));
            assert!(
                three_started.try_recv().is_err(),
                "a third request ran while the second was still in flight"
            );

            // The second finishes and is queued while the first is still
            // unplayed. The third still waits: the sentence before it is
            // queued, but the first has not started playing.
            release_two_tx.send(()).unwrap();
            let deadline = Instant::now() + Duration::from_secs(2);
            loop {
                let queued = events
                    .lock()
                    .unwrap_or_else(|error| error.into_inner())
                    .iter()
                    .filter(|event| event.as_str() == "queue 2")
                    .count();
                if queued == 1 {
                    break;
                }
                assert!(
                    Instant::now() < deadline,
                    "the second sentence was never queued"
                );
                thread::sleep(Duration::from_millis(2));
            }
            assert_eq!(
                sink.played(),
                0,
                "the second sentence played before the first"
            );
            thread::sleep(Duration::from_millis(80));
            assert!(
                three_started.try_recv().is_err(),
                "a third request ran while only two sentences were queued and none played"
            );
            assert_eq!(four_started.load(Ordering::SeqCst), 0);

            // The first sentence starts playing: now the third request starts,
            // while the first still has frames left and the second is queued.
            sink.advance(1);
            three_started
                .recv_timeout(Duration::from_secs(2))
                .expect("the third request started once the first was audible");
            assert!(
                sink.played() < 4,
                "the third request waited for the first to finish"
            );
            thread::sleep(Duration::from_millis(80));
            assert_eq!(
                four_started.load(Ordering::SeqCst),
                0,
                "a fourth request ran while the third was still in flight"
            );

            // A stop cancels the third request in flight and sends nothing more.
            job.cancel.store(true, Ordering::SeqCst);
            release_three_tx.send(()).unwrap();
            let result = run.join().expect("the reply worker joined");
            assert_eq!(result, Ok(()), "a stopped reply is not a failure");
        });

        let events = events
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .clone();
        let queues: Vec<&String> = events
            .iter()
            .filter(|event| event.starts_with("queue"))
            .collect();
        assert_eq!(
            queues,
            vec!["queue 1", "queue 2"],
            "playback order was not strict, or a cancelled sentence was queued: {events:?}"
        );
        assert_eq!(four_started.load(Ordering::SeqCst), 0);
        assert!(
            !events.iter().any(|event| event.starts_with("start Four.")),
            "a sentence after the cancelled one was requested: {events:?}"
        );
    }

    #[test]
    fn waiting_for_the_network_never_claims_the_device_stopped() {
        // A healthy device drains the queued sentences and then sits dry while
        // the next sentence is slow on the network. The device is not stalled:
        // the reply completes once the sentence arrives.
        let job = Arc::new(Job::new(1));
        let started = Arc::new(Mutex::new(Vec::<String>::new()));
        let asked = Arc::clone(&started);
        let pool = TestPool::new(move |text| {
            asked
                .lock()
                .unwrap_or_else(|error| error.into_inner())
                .push(text.to_string());
            if text == "Two." {
                thread::sleep(Duration::from_millis(300));
            }
            Ok(vec![text.len() as f32; 4])
        })
        .with_waits(true)
        .with_width(2);
        let sink = TestSink::new();

        let feed = Feed::new();
        feed.push(segments());
        feed.close();
        let result = speak_stream(&feed, &job, &pool, DEFAULT_SPEAKER, &sink, |_, _| {});
        assert_eq!(
            result,
            Ok(()),
            "waiting for the network on a dry healthy device was reported as a device failure"
        );
        assert_eq!(
            started
                .lock()
                .unwrap_or_else(|error| error.into_inner())
                .clone(),
            vec!["One.", "Two.", "Three."],
            "not every sentence was requested and played"
        );
    }

    /// A service that refuses every sentence, so the bundle behind the cloud
    /// pool is the only voice a reply can hear.
    struct RefusingService;

    impl cloud::SpeechService for RefusingService {
        fn speak(
            &self,
            _sentence: &str,
            _cancel: &std::sync::atomic::AtomicBool,
        ) -> Result<cloud::Clip, cloud::CloudError> {
            Err(cloud::CloudError::Unreadable)
        }
    }

    #[test]
    fn the_reply_pool_speaks_a_refused_sentence_with_the_bundle_behind_it() {
        let job = Arc::new(Job::new(1));
        let spoken = Arc::new(Mutex::new(Vec::<String>::new()));
        let bundle_log = Arc::clone(&spoken);
        let bundle = TestPool::new(move |text| {
            bundle_log
                .lock()
                .unwrap_or_else(|error| error.into_inner())
                .push(text.to_string());
            Ok(vec![0.5; 4])
        });

        // The pool the app speaks through: the cloud voice with the bundle
        // behind it. The service refuses every sentence, so every fallback
        // path has to reach the bundle through `ReplyPool` rather than dying
        // in its default, and the whole reply must still be spoken in order.
        let pool = ReplyPool::Cloud(cloud::CloudPool::new(
            Arc::new(RefusingService),
            Some(Arc::new(bundle)),
            Arc::clone(&job),
        ));
        let sink = TestSink::new();

        let feed = Feed::new();
        feed.push(segments());
        feed.close();
        let result = speak_stream(&feed, &job, &pool, DEFAULT_SPEAKER, &sink, |_, _| {});

        assert!(
            result.is_ok(),
            "a refused sentence failed the whole reply: {result:?}"
        );
        let spoken = spoken
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .clone();
        assert_eq!(
            spoken,
            vec!["One.", "Two.", "Three."],
            "the bundle did not speak every refused sentence: {spoken:?}"
        );
        let queued = sink
            .events()
            .into_iter()
            .filter(|event| event.starts_with("enqueue"))
            .count();
        assert_eq!(queued, 3, "not every fallback sentence reached the device");
    }

    /// A service whose plan does not include the cloud voice.
    struct UsageDeniedService;

    impl cloud::SpeechService for UsageDeniedService {
        fn speak(
            &self,
            _sentence: &str,
            _cancel: &std::sync::atomic::AtomicBool,
        ) -> Result<cloud::Clip, cloud::CloudError> {
            Err(cloud::CloudError::UsageDenied)
        }
    }

    fn usage_denied_pool(job: &Arc<Job>) -> (ReplyPool, Arc<Mutex<Vec<String>>>) {
        let spoken = Arc::new(Mutex::new(Vec::<String>::new()));
        let bundle_log = Arc::clone(&spoken);
        let bundle = TestPool::new(move |text| {
            bundle_log
                .lock()
                .unwrap_or_else(|error| error.into_inner())
                .push(text.to_string());
            Ok(vec![0.5; 4])
        });
        let pool = ReplyPool::Cloud(cloud::CloudPool::new(
            Arc::new(UsageDeniedService),
            Some(Arc::new(bundle)),
            Arc::clone(job),
        ));
        (pool, spoken)
    }

    #[test]
    fn the_reply_pool_stops_on_usage_denied_with_plan_code_and_no_bundle() {
        let job = Arc::new(Job::new(1));
        let (pool, spoken) = usage_denied_pool(&job);
        let sink = TestSink::new();

        let result = speak_segments(segments(), &job, &pool, DEFAULT_SPEAKER, &sink, |_, _| {});

        assert_eq!(result, Err(cloud::USAGE_DENIED.to_string()));
        assert_eq!(cloud::USAGE_DENIED, "tts-usage-denied");
        let spoken = spoken
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .clone();
        assert!(
            spoken.is_empty(),
            "a plan denial must not fall back to the bundle: {spoken:?}"
        );
    }

    #[test]
    fn a_streamed_reply_stops_on_usage_denied_with_plan_code_and_no_bundle() {
        let job = Arc::new(Job::new(1));
        let (pool, spoken) = usage_denied_pool(&job);
        let sink = TestSink::new();
        let feed = Feed::new();
        feed.push(segments());
        feed.close();

        let result = speak_stream(&feed, &job, &pool, DEFAULT_SPEAKER, &sink, |_, _| {});

        assert_eq!(result, Err(cloud::USAGE_DENIED.to_string()));
        let spoken = spoken
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .clone();
        assert!(
            spoken.is_empty(),
            "a plan denial must not fall back to the bundle: {spoken:?}"
        );
    }

    /// A cloud service that answers both ways, so a test can see whether the
    /// reply-level lead call took the streaming route or the whole-sentence one.
    struct StreamingCloudService {
        log: Arc<Mutex<Vec<String>>>,
    }

    impl cloud::SpeechService for StreamingCloudService {
        fn speak(
            &self,
            _sentence: &str,
            _cancel: &std::sync::atomic::AtomicBool,
        ) -> Result<cloud::Clip, cloud::CloudError> {
            self.log
                .lock()
                .unwrap_or_else(|error| error.into_inner())
                .push("whole service".to_string());
            Ok(cloud::Clip {
                samples: vec![1.0; 4],
                rate: MODEL_RATE,
            })
        }

        fn speak_audio(
            &self,
            _sentence: &str,
            _cancel: &std::sync::atomic::AtomicBool,
            on_audio: &mut dyn FnMut(&[f32], u32) -> Result<(), ()>,
        ) -> Result<cloud::Clip, cloud::CloudError> {
            let record = |event: &str| {
                self.log
                    .lock()
                    .unwrap_or_else(|error| error.into_inner())
                    .push(event.to_string());
            };
            record("stream start");
            on_audio(&[1.0; 2], MODEL_RATE).map_err(|_| cloud::CloudError::Cancelled)?;
            record("stream between");
            on_audio(&[1.0; 2], MODEL_RATE).map_err(|_| cloud::CloudError::Cancelled)?;
            record("stream end");
            Ok(cloud::Clip {
                samples: vec![1.0; 4],
                rate: MODEL_RATE,
            })
        }
    }

    #[test]
    fn the_reply_pool_forwards_cloud_streaming_to_the_service() {
        let job = Arc::new(Job::new(1));
        let log = Arc::new(Mutex::new(Vec::<String>::new()));
        let service = Arc::new(StreamingCloudService {
            log: Arc::clone(&log),
        });
        let pool = ReplyPool::Cloud(cloud::CloudPool::new(service, None, Arc::clone(&job)));
        let sink = LogSink(Arc::clone(&log), AtomicU64::new(0));

        speak_segments(
            vec!["One.".into()],
            &job,
            &pool,
            DEFAULT_SPEAKER,
            &sink,
            |_, _| {},
        )
        .unwrap();

        let events = log
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .clone();
        assert_eq!(
            events,
            vec![
                "stream start",
                "stream between",
                "stream end",
                "enqueue 0",
                "drain 4",
            ],
            "the reply's lead call must reach the streaming cloud service, not the whole-sentence default"
        );
    }

    #[test]
    fn a_barge_mid_stream_drops_the_queued_audio_within_one_poll() {
        let job = Arc::new(Job::new(1));
        let sink = TestSink::new();
        // The stop lands after the first segment is queued: the remaining
        // pushed segments are already in hand and must never be heard.
        sink.stop_after(1, Arc::clone(&job));
        let pool = TestPool::new(|_| Ok(vec![1.0; 4])).with_width(1);
        let feed = Feed::new();
        feed.push(segments());
        feed.close();

        let started = Instant::now();
        let result = speak_stream(&feed, &job, &pool, DEFAULT_SPEAKER, &sink, |_, _| {});
        let elapsed = started.elapsed();

        assert!(result.is_ok(), "a barge is a cut, not a failure");
        let enqueued = sink
            .events()
            .into_iter()
            .filter(|event| event.starts_with("enqueue"))
            .count();
        assert_eq!(
            enqueued, 1,
            "only the segment playing when the user spoke is heard"
        );
        // The producer checks its reply once per drain poll, so the cut is
        // visible one poll after the stop, not after the queue drains.
        assert!(
            elapsed < Duration::from_millis(250),
            "the stream kept running for {elapsed:?} after the barge"
        );
    }

    /// Runs `speak_stream` on its own thread and returns what it returned, or
    /// panics after `bound`. A pipeline that parks a worker would otherwise
    /// hang the test process instead of failing it.
    fn speak_stream_within(
        feed: Arc<Feed>,
        job: Arc<Job>,
        pool: Arc<TestPool>,
        sink: Arc<TestSink>,
        bound: Duration,
    ) -> SpeechResult<()> {
        let (sender, receiver) = mpsc::channel();
        thread::spawn(move || {
            let result = speak_stream(
                feed.as_ref(),
                &job,
                pool.as_ref(),
                DEFAULT_SPEAKER,
                sink.as_ref(),
                |_, _| {},
            );
            let _ = sender.send(result);
        });
        receiver.recv_timeout(bound).unwrap_or_else(|_| {
            panic!("speak_stream did not return within {bound:?}; a worker is parked")
        })
    }

    /// Waits until the reply has queued a segment, so a test can place its
    /// failure after audio has started rather than before it.
    fn wait_for_enqueue(sink: &TestSink) {
        let deadline = Instant::now() + Duration::from_secs(5);
        while !sink
            .events()
            .iter()
            .any(|event| event.starts_with("enqueue"))
        {
            assert!(Instant::now() < deadline, "the reply queued no audio");
            thread::sleep(Duration::from_millis(1));
        }
    }

    #[test]
    fn a_synthesis_error_mid_stream_returns_instead_of_parking_workers() {
        let job = Arc::new(Job::new(1));
        let sink = Arc::new(TestSink::new());
        let pool = Arc::new(TestPool::new(|text| {
            if text == "Two." {
                Err("model broke".into())
            } else {
                Ok(vec![1.0; 4])
            }
        }));
        // A streaming reply: the feed stays open while the failure lands, so
        // nothing but the pipeline itself can release the look-ahead workers.
        let feed = Arc::new(Feed::new());
        feed.push(vec!["One.".into()]);

        let feeding = Arc::clone(&feed);
        let waiting = Arc::clone(&sink);
        let producer = thread::spawn(move || {
            wait_for_enqueue(&waiting);
            feeding.push(vec!["Two.".into()]);
        });

        let result = speak_stream_within(
            Arc::clone(&feed),
            job,
            pool,
            Arc::clone(&sink),
            Duration::from_secs(2),
        );
        producer.join().expect("the feeder joined");

        assert_eq!(result, Err("model broke".to_string()));
    }

    #[test]
    fn a_device_error_mid_stream_returns_instead_of_parking_workers() {
        let job = Arc::new(Job::new(1));
        let mut sink = TestSink::new();
        // The first segment fails to reach the device; the feed is left open,
        // as a streaming reply's is.
        sink.fail = Some("no-output-device: unplugged".to_string());
        let sink = Arc::new(sink);
        let pool = Arc::new(TestPool::new(|_| Ok(vec![1.0; 4])));
        let feed = Arc::new(Feed::new());
        feed.push(vec!["One.".into(), "Two.".into()]);

        let result = speak_stream_within(
            Arc::clone(&feed),
            job,
            pool,
            Arc::clone(&sink),
            Duration::from_secs(2),
        );

        assert_eq!(result, Err("no-output-device: unplugged".to_string()));
    }

    #[test]
    fn a_retired_stream_never_receives_the_next_reply_text() {
        let state = SpeechState::default();
        let feed = Arc::new(Feed::new());
        *state
            .inner
            .stream
            .lock()
            .unwrap_or_else(|error| error.into_inner()) = Some(StreamSlot {
            generation: 7,
            job: Arc::new(Job::new_stream(7)),
            feed: Arc::clone(&feed),
            join: None,
        });

        state
            .push_stream(6, vec!["Old.".into()])
            .expect("a retired push is dropped, not an error");
        assert_eq!(
            feed.counts(),
            (0, false),
            "text for an old reply never enters the live job"
        );

        state.push_stream(7, vec!["New.".into()]).expect("push");
        assert_eq!(feed.counts(), (1, false), "the live job took its text");

        state
            .close_stream(6)
            .expect("a retired close settles at once");
        assert_eq!(
            feed.counts(),
            (1, false),
            "closing an old reply does not end the live one"
        );

        state.close_stream(7).expect("close");
        assert!(feed.counts().1, "closing the live reply ends its feed");
    }

    #[test]
    fn a_dead_device_fails_the_reply_with_its_reason() {
        let job = Job::new(0);
        let mut sink = TestSink::new();
        sink.fail = Some("no-output-device: unplugged".to_string());

        let pool = TestPool::new(|_| Ok(vec![1.0; 4]));
        let result = speak_segments(segments(), &job, &pool, DEFAULT_SPEAKER, &sink, |_, _| {});

        assert_eq!(result, Err("no-output-device: unplugged".to_string()));
    }

    #[test]
    fn the_state_names_the_segment_the_device_is_playing() {
        let job = Job::new(0);
        let sink = TestSink::new();
        let states = Arc::new(Mutex::new(Vec::<(bool, usize)>::new()));
        let recorder = Arc::clone(&states);
        let pool = TestPool::new(|_| Ok(vec![1.0; 4]));

        speak_segments(
            segments(),
            &job,
            &pool,
            DEFAULT_SPEAKER,
            &sink,
            move |speaking, segment| {
                recorder
                    .lock()
                    .unwrap_or_else(|error| error.into_inner())
                    .push((speaking, segment));
            },
        )
        .unwrap();

        let states = states
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .clone();
        assert_eq!(
            states,
            vec![(true, 0), (true, 1), (true, 2), (false, 2)],
            "one start per segment, in order, then the end"
        );
        assert_eq!(
            job.segment.load(Ordering::SeqCst),
            2,
            "a stop reads the segment the device reached, not a queued one"
        );
    }

    #[test]
    fn the_ring_holds_the_whole_synthesis_queue() {
        let ring = Ring::new(48_000 * RING_SECONDS);
        let longest = 48_000 * SEGMENT_SECONDS;

        assert!(
            ring.capacity() >= QUEUE_DEPTH * longest,
            "a full queue of the longest segments must fit: {} < {}",
            ring.capacity(),
            QUEUE_DEPTH * longest
        );
    }

    #[test]
    fn a_stop_with_nothing_playing_is_not_an_error() {
        let state = SpeechState::default();

        assert_eq!(state.stop(), None);
        assert_eq!(state.stop(), None);
    }

    #[test]
    fn a_second_speak_cancels_the_first() {
        let state = SpeechState::default();
        let first = state.begin();
        assert!(!first.cancelled());

        let second = state.begin();

        assert!(first.cancelled(), "the older reply must be interrupted");
        assert!(!second.cancelled());
        assert!(state.is_current(second.generation));
        assert!(!state.is_current(first.generation));
    }

    /// A batch job already audible on a device-less playback, standing in for a
    /// thinking filler whose first frame is playing.
    fn filler_on_playback(state: &SpeechState) -> (Arc<Job>, Arc<Playback>) {
        install_device_less_playback(state);
        let mut segments = vec!["One moment.".to_string()];
        let filler = state.claim(&mut segments).expect("the filler is claimed");
        let playback = state.open_playback(&filler).expect("the device opens");
        playback.ring.adopt(filler.generation);
        assert_eq!(playback.ring.push(0.5, filler.generation), Push::Queued);
        (filler, playback)
    }

    #[test]
    fn a_stream_opened_over_a_filler_keeps_the_filler_audible_until_its_first_frame() {
        let state = SpeechState::default();
        let (filler, playback) = filler_on_playback(&state);

        let (reply, _feed, deferred) = state.begin_stream();

        // Opening the streaming reply must not cut the filler or take its ring.
        assert!(
            !filler.cancelled(),
            "the filler keeps playing through the wait"
        );
        assert_eq!(playback.ring.epoch(), filler.generation);
        assert!(
            deferred,
            "a stream over a batch filler waits for its first frame"
        );
        assert_eq!(
            playback.ring.queued(),
            1,
            "queued filler audio is untouched"
        );
        assert!(state.is_current(reply.generation));
        assert!(
            !state.is_current(filler.generation),
            "the filler's state events are fenced once the reply opens"
        );
        assert!(
            state
                .inner
                .job
                .lock()
                .unwrap_or_else(|error| error.into_inner())
                .as_ref()
                .is_some_and(|current| Arc::ptr_eq(current, &filler)),
            "the filler still owns the job slot while the reply waits"
        );

        // The instant the reply has its first frame ready, it replaces the filler.
        assert!(state.claim_stream(&reply));
        assert!(
            filler.cancelled(),
            "the filler stops at the reply's first frame"
        );
        assert_eq!(playback.ring.epoch(), reply.generation);
        playback.ring.adopt(reply.generation);
        assert_eq!(
            playback.ring.queued(),
            1,
            "the handoff keeps the filler tail queued so it plays out ahead of the reply"
        );
        state.close_stream(reply.generation).expect("close");
        state.finish(&reply);
    }

    #[test]
    fn a_deferred_reply_claims_the_ring_only_on_its_first_queued_frame() {
        let state = SpeechState::default();
        let (filler, playback) = filler_on_playback(&state);
        let (reply, _feed, deferred) = state.begin_stream();
        assert!(
            !filler.cancelled(),
            "the filler is still audible while the reply waits"
        );
        assert!(deferred);
        let sink =
            AudioSink::new_deferred(Arc::clone(&playback), state.clone(), Arc::clone(&reply));

        // A resampler held back (one input sample at 24 kHz into 48 kHz) has no
        // output frame yet, so the filler is still untouched.
        assert_eq!(sink.enqueue_stream(&[0.25], &reply), Ok(Some(0)));
        assert!(!filler.cancelled());
        assert_eq!(playback.ring.epoch(), filler.generation);

        // The callback adopts the reply's epoch once the first real chunk is
        // queued, exactly as the audio thread does.
        let consumer = {
            let playback = Arc::clone(&playback);
            let generation = reply.generation;
            thread::spawn(move || {
                let deadline = Instant::now() + Duration::from_secs(2);
                while Instant::now() < deadline {
                    if playback.ring.epoch() == generation {
                        playback.ring.adopt(generation);
                        return;
                    }
                    thread::sleep(Duration::from_millis(1));
                }
                panic!("the reply never took the ring");
            })
        };
        let queued = sink.enqueue_stream(&[0.25; 64], &reply);
        consumer.join().expect("consumer joined");

        assert!(
            queued.expect("the first frame queues").is_some(),
            "the reply's first frame reaches the ring"
        );
        assert!(filler.cancelled(), "the filler is cut as the reply starts");
        assert_eq!(playback.ring.epoch(), reply.generation);
        state.close_stream(reply.generation).expect("close");
        state.finish(&reply);
    }

    #[test]
    fn a_stop_during_the_header_wait_cuts_the_filler_and_the_pending_stream() {
        let state = SpeechState::default();
        let (filler, playback) = filler_on_playback(&state);
        let (reply, feed, deferred) = state.begin_stream();
        assert!(deferred);

        let stopped = state.stop().expect("the filler was still audible");

        assert_eq!(stopped.0, filler.generation);
        assert!(filler.cancelled(), "stop cuts the audible filler");
        assert!(
            reply.cancelled(),
            "stop also retires the pending reply stream"
        );
        assert!(feed.counts().1, "the pending stream feed is closed");
        assert!(
            state
                .inner
                .stream
                .lock()
                .unwrap_or_else(|error| error.into_inner())
                .is_none(),
            "the stream slot is retired"
        );
        assert_ne!(playback.ring.epoch(), filler.generation);
        assert_ne!(playback.ring.epoch(), reply.generation);
        assert_eq!(state.stop(), None, "a second stop has nothing left to cut");
        assert!(
            !state.claim_stream(&reply),
            "a stopped deferred reply cannot claim the ring later"
        );
    }

    #[test]
    fn a_stream_that_never_spoke_leaves_the_filler_alone_when_it_closes() {
        let state = SpeechState::default();
        let (filler, playback) = filler_on_playback(&state);
        let (reply, feed, deferred) = state.begin_stream();
        assert!(deferred);
        assert!(
            !filler.cancelled(),
            "opening the empty reply did not cut the filler"
        );

        state
            .close_stream(reply.generation)
            .expect("close the empty stream");

        assert!(!filler.cancelled(), "an empty reply never cuts the filler");
        assert_eq!(playback.ring.epoch(), filler.generation);
        assert_eq!(playback.ring.queued(), 1, "the filler audio stays queued");
        assert!(feed.counts().1);
        state.stop().expect("the filler still stops cleanly");
        assert!(filler.cancelled());
    }

    #[test]
    fn a_deferred_stream_closed_before_its_first_frame_can_still_claim_the_ring() {
        let state = SpeechState::default();
        let (filler, playback) = filler_on_playback(&state);
        let (reply, _feed, deferred) = state.begin_stream();
        assert!(deferred);

        // Text completed before the first frame was ready: close takes the
        // stream slot and joins the worker, while the worker still synthesises
        // and must be allowed to claim the ring.
        state.close_stream(reply.generation).expect("close");

        assert!(
            state.claim_stream(&reply),
            "closing the feed does not retire a reply that is still playing out"
        );
        assert!(filler.cancelled());
        assert_eq!(playback.ring.epoch(), reply.generation);
        state.finish(&reply);
    }

    #[test]
    fn a_second_stream_replaces_a_claimed_stream_immediately() {
        let state = SpeechState::default();
        install_device_less_playback(&state);
        let (first, _first_feed, first_deferred) = state.begin_stream();
        assert!(!first_deferred, "nothing was audible to defer behind");

        let (second, _second_feed, second_deferred) = state.begin_stream();

        assert!(!second_deferred);
        assert!(
            first.cancelled(),
            "a new reply stream replaces the last one"
        );
        assert!(state.is_current(second.generation));
        assert!(!state.is_current(first.generation));
    }

    #[test]
    fn a_batch_reply_replaces_a_deferred_stream_and_its_filler_immediately() {
        let state = SpeechState::default();
        let (filler, playback) = filler_on_playback(&state);
        let (reply, feed, deferred) = state.begin_stream();
        assert!(deferred);

        let mut segments = vec!["A newer reply.".to_string()];
        let batch = state.claim(&mut segments).expect("the batch is claimed");

        assert!(filler.cancelled(), "the batch replaces the filler at once");
        assert!(reply.cancelled(), "the deferred stream is retired too");
        assert!(feed.counts().1, "the deferred stream's feed is closed");
        assert_eq!(playback.ring.epoch(), batch.generation);
        assert!(state.is_current(batch.generation));
    }

    #[test]
    fn a_stop_cancels_the_current_reply_and_names_its_segment() {
        let state = SpeechState::default();
        let job = state.begin();
        job.segment.store(2, Ordering::SeqCst);

        assert_eq!(state.stop().map(|(_, segment)| segment), Some(2));
        assert!(job.cancelled());
        assert_eq!(state.stop(), None, "a second stop has nothing to cancel");
    }

    #[test]
    fn a_stop_names_the_generation_it_cut_not_the_one_after_it() {
        let state = SpeechState::default();
        let job = state.begin();

        let (generation, _) = state.stop().expect("a stop");

        // The log line must name the reply that was cut: the bumped value is
        // the next reply's and names a job that never existed.
        assert_eq!(generation, job.generation);
        assert!(!state.is_current(job.generation));
        assert!(
            state.begin().generation > job.generation,
            "the stop still retired the generation"
        );
    }

    #[test]
    fn a_stop_retires_the_generation_so_a_late_segment_cannot_announce_itself() {
        let state = SpeechState::default();
        let job = state.begin();

        state.stop();

        assert!(
            !state.is_current(job.generation),
            "the worker's state events are fenced on the generation, so a stop must retire it"
        );
    }

    #[test]
    fn an_empty_payload_claims_no_slot() {
        let state = SpeechState::default();
        let mut segments = vec!["   ".to_string(), String::new()];

        assert!(state.claim(&mut segments).is_none());
        assert_eq!(
            state.stop(),
            None,
            "nothing was claimed, so a later stop has nothing to announce"
        );
    }

    #[test]
    fn a_speakable_payload_claims_the_slot_and_stop_releases_it() {
        let state = SpeechState::default();
        let mut segments = vec!["  ".to_string(), "One.".to_string()];

        let job = state.claim(&mut segments).expect("a job");

        assert_eq!(
            segments,
            vec!["One.".to_string()],
            "blank segments are dropped"
        );
        assert!(state.is_current(job.generation));
        assert_eq!(state.stop().map(|(_, segment)| segment), Some(0));
    }

    #[test]
    fn every_pinned_file_is_checked_not_only_the_weights() {
        let directory = tempfile::tempdir().expect("a temporary directory");
        let first = directory.path().join("first.bin");
        let second = directory.path().join("second.bin");
        std::fs::write(&first, b"fine").expect("write");
        std::fs::write(&second, b"tampered").expect("write");
        let pins = [
            ("first.bin", sha_of(b"fine")),
            ("second.bin", sha_of(b"fine")),
        ];

        let error = verify_files(directory.path(), &pins).unwrap_err();

        assert!(
            error.contains("second.bin"),
            "the second entry is checked: {error}"
        );
        assert_eq!(reason_of(&error), "model-invalid");
    }

    #[test]
    fn a_missing_voice_is_unsupported_with_a_reason() {
        let error = verify_bundle_at(None).unwrap_err();

        assert_eq!(reason_of(&error), "model-missing");
        assert!(!error.is_empty());
    }

    #[test]
    fn a_known_index_maps_to_its_preset_name() {
        assert_eq!(VOICES.len(), 54);
        assert_eq!(VOICES[0], "af_alloy");
        assert_eq!(VOICES[DEFAULT_SPEAKER], "af_heart");
        assert_eq!(VOICES[2], "af_bella");
        assert_eq!(VOICES[7], "af_nova");
        assert_eq!(VOICES[9], "af_sarah");
        assert_eq!(VOICES[14], "am_fenrir");
        assert_eq!(VOICES[16], "am_michael");
        assert_eq!(VOICES[21], "bf_emma");
        assert_eq!(VOICES[26], "bm_george");
        assert_eq!(VOICES[28], "ef_dora", "the other languages follow");
        assert_eq!(VOICES[45], "zf_xiaobei");
        assert_eq!(VOICES[53], "em_santa", "last row in the pinned file");
    }

    #[test]
    fn an_unknown_speaker_is_refused_not_clamped() {
        assert_eq!(resolve_speaker(None), Ok(DEFAULT_SPEAKER));
        assert_eq!(resolve_speaker(Some(53)), Ok(53));

        let error = resolve_speaker(Some(VOICES.len())).unwrap_err();

        assert_eq!(reason_of(&error), "unknown-speaker", "{error}");
        assert!(
            error.contains("54"),
            "the refusal names the size of the list: {error}"
        );
        assert_ne!(
            resolve_speaker(Some(VOICES.len())),
            Ok(DEFAULT_SPEAKER),
            "an unknown index must not be turned into the default voice"
        );
    }

    #[test]
    fn the_reported_voices_are_the_curated_shortlist() {
        let voices = reported_voices_for(Platform::Desktop);

        assert_eq!(voices.len(), CURATED_VOICE_NAMES.len());
        assert_eq!(voices.len(), 8, "the picker offers eight English presets");
        for (position, voice) in voices.iter().enumerate() {
            assert_eq!(voice.name, CURATED_VOICE_NAMES[position], "show order");
            assert_eq!(
                voice.index,
                preset_index(CURATED_VOICE_NAMES[position]),
                "every offered name resolves to its real row"
            );
            assert_eq!(VOICES[voice.index], voice.name);
            let language = voice.name.as_bytes()[0];
            assert!(
                language == b'a' || language == b'b',
                "{} is not an English preset",
                voice.name
            );
        }
        assert!(
            voices.iter().any(|voice| voice.index == DEFAULT_SPEAKER),
            "the default voice is offered, so the picker can show the resting choice"
        );
        assert_eq!(
            voices[0].index, DEFAULT_SPEAKER,
            "the default is listed first, so the closed select shows it"
        );
        assert!(
            voices.len() < VOICES.len(),
            "the full table is internal; the picker is a shortlist"
        );
    }

    #[test]
    fn the_production_entry_point_reports_this_platform_and_not_the_other() {
        // The rules above are asserted for both platforms through their pure
        // functions; this drives the entry point `speech_available` actually
        // calls, so the compile-target decision is exercised on whatever host
        // runs it.
        let voices = reported_voices_for(current_platform());
        if current_platform() == Platform::Phone {
            assert_eq!(voices.len(), 1, "a phone reports one voice: {voices:?}");
            assert_eq!(voices[0].index, SERVICE_VOICE_INDEX);
            assert_eq!(voices[0].name, SERVICE_VOICE_NAME);
            assert_eq!(default_speaker_for(current_platform()), SERVICE_VOICE_INDEX);
        } else {
            assert_eq!(voices.len(), 8, "a desktop reports the curated shortlist");
            assert_eq!(
                voices,
                reported_voices_for(Platform::Desktop),
                "the entry point asks for this platform's table"
            );
            assert_eq!(default_speaker_for(current_platform()), DEFAULT_SPEAKER);
            assert_ne!(
                voices.len(),
                reported_voices_for(Platform::Phone).len(),
                "the two platforms do not share a shape"
            );
        }
    }

    #[test]
    fn a_reachable_voice_is_interruptible_only_with_a_render_reference() {
        // Both platforms share this rule: the app voice must be reachable and
        // its playback device must have handed over a real render reference.
        // A phone that plays its cloud voice through cpal is therefore
        // interruptible, and one with no output device stays one-way.
        assert!(interruptible_ready(&Ok(()), true, || true));
        assert!(!interruptible_ready(&Ok(()), true, || false));
        assert!(!interruptible_ready(&Ok(()), false, || {
            panic!("capability false must not probe the render reference")
        }));
        assert!(!interruptible_ready(
            &Err("model-missing".into()),
            true,
            || false
        ));
        assert!(!interruptible_ready(
            &Err("service-unavailable".into()),
            true,
            || false
        ));
    }

    #[test]
    fn the_status_payload_is_built_for_the_platform_it_names() {
        // The payload `speech_available` returns is built by a pure function of
        // the platform, so both payloads are asserted here whatever the host is.
        // A rule that collapses to one platform's shape — the defect #457 removes
        // — fails on this machine, not only on a phone.
        let phone = speech_status_for(Platform::Phone, Ok(()), true);
        assert_eq!(phone.available, true);
        assert_eq!(
            phone.interruptible, true,
            "a phone with a render reference is interruptible"
        );
        assert_eq!(phone.voices.len(), 1, "a phone payload has one voice");
        assert_eq!(phone.voices[0].name, SERVICE_VOICE_NAME);
        assert_eq!(phone.default_speaker, SERVICE_VOICE_INDEX);
        let phone_one_way = speech_status_for(Platform::Phone, Ok(()), false);
        assert_eq!(
            phone_one_way.interruptible, false,
            "a phone without a render reference is one-way"
        );

        let desktop = speech_status_for(Platform::Desktop, Ok(()), false);
        assert_eq!(
            desktop.voices.len(),
            8,
            "a desktop payload has the shortlist"
        );
        assert_eq!(desktop.voices, reported_voices_for(Platform::Desktop));
        assert_eq!(desktop.default_speaker, DEFAULT_SPEAKER);
        assert_eq!(
            desktop.interruptible, false,
            "available speech without a render reference is one-way"
        );

        // A refusing build reports the same voices for its platform: the list is
        // what the shell can speak with, not what it can reach today.
        let refused_phone = speech_status_for(Platform::Phone, Err("model-missing".into()), true);
        assert_eq!(refused_phone.available, false);
        assert_eq!(refused_phone.interruptible, false);
        assert_eq!(refused_phone.voices.len(), 1);
        assert_eq!(refused_phone.default_speaker, SERVICE_VOICE_INDEX);
        let refused_desktop =
            speech_status_for(Platform::Desktop, Err("model-missing".into()), true);
        assert_eq!(refused_desktop.voices.len(), 8);
        assert_eq!(refused_desktop.default_speaker, DEFAULT_SPEAKER);
        assert_eq!(refused_desktop.interruptible, false);
    }

    #[test]
    fn the_status_payload_spells_interruptible_in_the_key_the_client_reads() {
        let ready = speech_status_for(Platform::Desktop, Ok(()), true);
        let wire = serde_json::to_value(&ready).expect("status payload");
        assert_eq!(
            wire.get("interruptible"),
            Some(&serde_json::json!(true)),
            "the client reads this key: {wire}"
        );
        let one_way = speech_status_for(Platform::Phone, Ok(()), false);
        let wire = serde_json::to_value(&one_way).expect("status payload");
        assert_eq!(
            wire.get("interruptible"),
            Some(&serde_json::json!(false)),
            "a phone reply without a render reference is one-way: {wire}"
        );
        let interruptible = speech_status_for(Platform::Phone, Ok(()), true);
        let wire = serde_json::to_value(&interruptible).expect("status payload");
        assert_eq!(
            wire.get("interruptible"),
            Some(&serde_json::json!(true)),
            "a phone reply with a render reference is interruptible: {wire}"
        );
    }

    #[test]
    fn a_phone_reports_one_voice_and_not_the_desktop_shortlist() {
        // A phone's APK carries no voice model: its speech commands are the
        // sealed service. Reporting the eight presets there offered a picker
        // full of voices the phone cannot speak, so the reported list is the one
        // voice that exists.
        let voices = reported_voices_for(Platform::Phone);

        assert_eq!(voices.len(), 1, "a phone has one voice: {voices:?}");
        assert_eq!(voices[0].index, SERVICE_VOICE_INDEX);
        assert_eq!(voices[0].name, SERVICE_VOICE_NAME);
        assert_eq!(
            voices[0].name, "Service voice",
            "named plainly, not a preset"
        );
        assert_ne!(
            voices[0].name, CURATED_VOICE_NAMES[0],
            "the phone's voice is not the desktop default wearing its name"
        );
    }

    #[test]
    fn a_phone_refuses_a_preset_speaker_instead_of_speaking_index_zero() {
        assert_eq!(
            resolve_speaker_for(Platform::Phone, None),
            Ok(SERVICE_VOICE_INDEX)
        );
        assert_eq!(
            resolve_speaker_for(Platform::Phone, Some(SERVICE_VOICE_INDEX)),
            Ok(SERVICE_VOICE_INDEX)
        );
        for &index in &CURATED_SPEAKERS {
            let error = resolve_speaker_for(Platform::Phone, Some(index))
                .expect_err("a preset index is not a voice a phone has");
            assert!(
                error.starts_with("unknown-speaker"),
                "the refusal is named, not a silent default: {error}"
            );
            assert!(
                error.contains("one voice"),
                "the refusal says what the phone does have: {error}"
            );
        }
        // The desktop rule is unchanged: the same index is a real voice there.
        assert_eq!(
            resolve_speaker_for(Platform::Desktop, Some(CURATED_SPEAKERS[0])),
            Ok(CURATED_SPEAKERS[0])
        );
    }

    #[test]
    fn the_status_payload_spells_the_default_in_the_key_the_client_reads() {
        // The renderer reads `defaultSpeaker` (`src/m1/voice.ts`). Pinning the
        // serialised key here is what stops the field and its reader drifting
        // apart again: the picker's resting choice and the "choosing the default
        // stores nothing" rule both depend on this number arriving.
        let status = SpeechStatus {
            available: true,
            reason: None,
            voices: reported_voices_for(current_platform()),
            default_speaker: default_speaker_for(current_platform()),
            interruptible: true,
        };
        let wire = serde_json::to_value(&status).expect("status payload");

        assert_eq!(
            wire.get("defaultSpeaker"),
            Some(&serde_json::json!(default_speaker_for(current_platform()))),
            "the client reads this key: {wire}"
        );
        assert!(
            wire.get("default_speaker").is_none(),
            "the snake_case key is not the client's: {wire}"
        );
    }

    #[test]
    fn a_curated_name_outside_the_table_fails_the_build() {
        // The compile-time resolution above is the guard. This test states the
        // rule the guard enforces, so a future edit to the table cannot make a
        // missing curated name look like an empty picker instead.
        for name in CURATED_VOICE_NAMES {
            let index = VOICES.iter().position(|preset| preset == &name);
            assert!(index.is_some(), "{name} is offered but not in voices.bin");
        }
    }

    #[test]
    fn the_interruptible_path_keeps_the_chosen_voice() {
        let state = SpeechState::default();
        assert_eq!(state.chosen_speaker(), DEFAULT_SPEAKER);

        let chosen = state.choose(Some(7), None, None).unwrap();
        assert_eq!(chosen.speaker, 7);
        assert_eq!(chosen.engine, VoiceEngine::Bundled);
        assert_eq!(
            state.chosen_speaker(),
            7,
            "the command in the other module reads this"
        );

        assert!(state.choose(Some(VOICES.len()), None, None).is_err());
        assert_eq!(
            state.chosen_speaker(),
            7,
            "a refused choice leaves the last one in place"
        );
    }

    #[test]
    fn the_engine_is_latched_once_per_reply() {
        let state = SpeechState::default();
        // Absent, blank and the front end's own word all mean the bundle: a
        // reader who has not chosen a cloud voice hears the one on the device.
        for requested in [
            None,
            Some(String::new()),
            Some("automatic".into()),
            Some("bundled".into()),
        ] {
            assert_eq!(
                state.choose(None, requested, None).unwrap().engine,
                VoiceEngine::Bundled
            );
        }
        let voice = state
            .choose(
                Some(2),
                Some("cloud".to_string()),
                Some("https://proxy.example".into()),
            )
            .unwrap();
        assert_eq!(voice.engine, VoiceEngine::Cloud);
        assert_eq!(voice.proxy_url.as_deref(), Some("https://proxy.example"));
        // What the interruptible command reads is the same whole choice, so a
        // reply cannot speak its first sentence in one engine and its last in
        // another.
        assert_eq!(state.chosen(), voice);
        // A word this build does not know is refused rather than silently
        // speaking the bundle, and leaves the last choice in place.
        assert!(state.choose(None, Some("neural".into()), None).is_err());
        assert_eq!(state.chosen(), voice);
        // A blank proxy is no proxy, not an empty one.
        let blank = state
            .choose(None, Some("cloud".to_string()), Some("   ".into()))
            .unwrap();
        assert_eq!(blank.proxy_url, None);
    }

    #[test]
    fn the_read_aloud_log_names_the_engine_that_will_speak() {
        // A phone has no bundle: whatever word the caller used, the sealed
        // service speaks and the label says so. Desktop speaks what was asked.
        let label = |platform, requested| {
            engine_name(resolve_engine_for(platform, requested).expect("a known engine word"))
        };
        for requested in [None, Some("automatic"), Some("bundled"), Some("cloud")] {
            assert_eq!(
                label(Platform::Phone, requested),
                "sealed service",
                "a phone speaks through the sealed service: {requested:?}"
            );
        }
        assert_eq!(label(Platform::Desktop, None), "bundled");
        assert_eq!(label(Platform::Desktop, Some("bundled")), "bundled");
        assert_eq!(label(Platform::Desktop, Some("cloud")), "sealed service");
        assert!(resolve_engine_for(Platform::Phone, Some("neural")).is_err());
    }

    #[test]
    fn availability_resolves_the_cloud_voice_origin_without_a_build_variable() {
        // The Android release shape: nothing exports `COTTAGE_PROXY_URL` for an
        // APK, so the build fallback refuses. The proxy the webview names is
        // what resolves the origin, and the availability question carries it
        // exactly as a reply does, so the control is offered on a phone.
        let voice = availability_voice(Some("https://app.cottage.abhigya.ai/".into()));
        let directory = tempfile::tempdir().expect("a temporary directory");
        let pins = Arc::new(crate::agent::trust::TrustPins::new(
            directory.keep().join("pins.json"),
        ));
        let endpoint = resolve_sealed_endpoint(
            voice.proxy_url,
            || Err("this build named no proxy".to_string()),
            pins,
        )
        .expect("the webview's proxy is enough on its own");

        assert_eq!(endpoint.proxy_url, "https://app.cottage.abhigya.ai/");
        assert_eq!(endpoint.proxy_origin, "https://app.cottage.abhigya.ai");
    }

    #[test]
    fn availability_refuses_honestly_when_nothing_names_an_origin() {
        // A blank value is no value, and a build with no variable has nothing
        // to fall back to. The refusal names the condition instead of inventing
        // an origin, and the surface then keeps its platform voice.
        let voice = availability_voice(Some("   ".into()));
        let directory = tempfile::tempdir().expect("a temporary directory");
        let pins = Arc::new(crate::agent::trust::TrustPins::new(
            directory.keep().join("pins.json"),
        ));
        let refused = resolve_sealed_endpoint(
            voice.proxy_url,
            || Err("this build named no proxy".to_string()),
            pins,
        );

        assert_eq!(refused.unwrap_err(), NoSealedService::NoProxy);
        assert_eq!(
            NoSealedService::NoProxy.reason(),
            "this install named no proxy to send through"
        );
    }

    #[test]
    fn a_source_without_the_weights_is_refused_before_anything_loads() {
        let directory = tempfile::tempdir().expect("a temporary directory");

        let error = VoiceSource::Directory(directory.path().to_path_buf())
            .verify()
            .unwrap_err();

        assert_eq!(reason_of(&error), "model-missing", "{error}");
        assert!(
            error.contains(MODEL_FILE),
            "the reason names the file the bundle is missing: {error}"
        );
    }

    #[test]
    fn every_file_the_engine_opens_is_pinned() {
        assert_eq!(PINNED.len(), 4);
        let names: Vec<&str> = PINNED.iter().map(|(file, _)| *file).collect();
        assert_eq!(
            names,
            vec![MODEL_FILE, VOICES_FILE, TOKENS_FILE, LEXICON_FILE],
            "the loader opens exactly these files"
        );
    }

    #[test]
    fn a_file_that_fails_its_hash_is_refused() {
        let directory = tempfile::tempdir().expect("a temporary directory");
        std::fs::write(directory.path().join(MODEL_FILE), b"not the voice").expect("write");

        let error = verify_file(directory.path(), MODEL_FILE, "0000").unwrap_err();

        assert_eq!(reason_of(&error), "model-invalid", "{error}");
    }

    #[test]
    fn a_voice_file_missing_from_the_bundle_is_refused() {
        let directory = tempfile::tempdir().expect("a temporary directory");

        let error = verify_bundle_at(Some(directory.path().to_path_buf())).unwrap_err();

        assert_eq!(reason_of(&error), "model-missing", "{error}");
    }

    #[test]
    fn an_unrecognised_failure_is_not_blamed_on_a_missing_model() {
        assert_eq!(
            reason_of("Failed to load ONNX Runtime from /x: no such file"),
            "failed"
        );
        assert_eq!(reason_of("runtime-missing: no runtime"), "runtime-missing");
        assert_eq!(reason_of("no-output-device: unplugged"), "no-output-device");
    }

    #[test]
    fn resampling_reaches_the_device_rate() {
        let input: Vec<f32> = (0..240).map(|index| index as f32 / 240.0).collect();

        assert_eq!(resample(&input, 24_000, 48_000).len(), 480);
        assert_eq!(resample(&input, 24_000, 24_000), input);
        assert!(resample(&[], 24_000, 48_000).is_empty());
    }

    #[test]
    fn downsampling_keeps_the_duration_and_the_pitch() {
        // A ramp, low enough for the means to be exact.
        let ramp: Vec<f32> = (0..6).map(|index| index as f32).collect();

        let halved = resample(&ramp, 48_000, 24_000);
        assert_eq!(halved, vec![0.5, 2.5, 4.5]);

        // The bug this replaces: a non-integer ratio rounded its window to one
        // sample and played the input at the wrong rate.
        let third = resample(&ramp, 24_000, 16_000);
        assert_eq!(third.len(), 4, "6 frames at 24 kHz are 4 frames at 16 kHz");
        assert!(
            third.windows(2).all(|pair| pair[0] < pair[1]),
            "the ramp stays monotonic: {third:?}"
        );
        assert!((third[0] - 1.0 / 3.0).abs() < 1e-6, "{third:?}");

        // 24 kHz into 22.05 kHz must still change the frame count.
        let odd = resample(&ramp, 24_000, 22_050);
        assert_eq!(odd.len(), 5, "6 frames at 24 kHz are 5.5 at 22.05 kHz");
    }

    #[test]
    fn the_streaming_resample_matches_the_whole_buffer_rule() {
        let input: Vec<f32> = (0..4_096)
            .map(|index| ((index as f32) * 0.017).sin() * 0.5)
            .collect();
        for (from, to) in [
            (44_100, 16_000),
            (48_000, 16_000),
            (16_000, 16_000),
            (8_000, 16_000),
            (22_050, 16_000),
            (44_100, 24_000),
            (48_000, 24_000),
            (24_000, 44_100),
            (24_000, 48_000),
        ] {
            let whole = resample(&input, from, to);
            for chunk in [1_usize, 7, 64, 512, 1_000] {
                let mut stream = StreamingResampler::new(from, to);
                let mut out = Vec::new();
                for part in input.chunks(chunk) {
                    stream.push(part);
                    stream.drain_into(&mut out);
                    // A consumer that takes as it goes must not lose the
                    // position, so keep checking across drains.
                    assert!(stream.samples().is_empty(), "drain_into empties the output");
                }
                assert!(
                    out.len() <= whole.len(),
                    "{from}->{to} chunk {chunk} produced more than the whole buffer"
                );
                // Only the tail that completes on a later push is missing; a
                // chunk boundary must not cost anything of its own.
                assert!(
                    whole.len() - out.len() <= 2,
                    "{from}->{to} chunk {chunk}: {} of {} samples",
                    out.len(),
                    whole.len()
                );
                assert_eq!(
                    out[..],
                    whole[..out.len()],
                    "{from}->{to} chunk {chunk} differs from the whole-buffer rule"
                );
                let mut tail = Vec::new();
                stream.finish_into(&mut tail);
                out.extend_from_slice(&tail);
                assert_eq!(
                    out, whole,
                    "{from}->{to} chunk {chunk}: finish lost or changed frames"
                );
            }
        }
    }

    #[test]
    fn the_clock_starts_at_the_first_frame_and_stops_at_the_end() {
        let clock = PlaybackClock::new();
        assert!(!clock.is_active(), "nothing has reached the device yet");
        assert_eq!(clock.since_start_ms(), None);

        clock.arm(1);
        assert!(!clock.is_active(), "claiming a reply is not playing it");

        clock.mark_started(1);
        assert!(clock.is_active());
        assert!(matches!(clock.since_start_ms(), Some(ms) if ms < 100));

        clock.finish(1);
        assert!(!clock.is_active(), "a finished reply is not playing");
        assert!(
            clock.since_start_ms().is_some(),
            "when it started does not change"
        );
    }

    #[test]
    fn the_first_frame_the_callback_takes_starts_the_clock() {
        let state = SpeechState::default();
        let playback = Arc::new(Playback::new(48_000, STALL));
        *state.playback_slot() = Some(Arc::clone(&playback));

        let first = state.begin();
        assert!(!playback.clock.is_active(), "a claim is not playback");
        assert_eq!(take_frame(&playback), 0.0, "an empty ring is silence");
        assert!(!playback.clock.is_active());

        playback.ring.push(0.5, first.generation);
        assert_eq!(take_frame(&playback), 0.5);
        assert!(
            playback.clock.is_active(),
            "the first frame the callback takes starts the clock"
        );

        // A second claim starts from "not playing": the gate must not read the
        // retired reply as the one it is now meant to cancel.
        let second = state.begin();
        assert!(!playback.clock.is_active(), "a claim resets the clock");
        playback.ring.push(0.25, second.generation);
        assert_eq!(take_frame(&playback), 0.25);
        assert!(playback.clock.is_active());
    }

    #[test]
    fn a_replaced_reply_cannot_disarm_the_current_one() {
        let state = SpeechState::default();
        let playback = Arc::new(Playback::new(48_000, STALL));
        *state.playback_slot() = Some(Arc::clone(&playback));

        let first = state.begin();
        // The reply that replaces it claims, and its first frame reaches the
        // device.
        let second = state.begin();
        playback.clock.mark_started(second.generation);
        assert!(playback.clock.is_active());

        // The replaced reply's worker returns now.
        state.finish(&first);
        assert!(
            playback.clock.is_active(),
            "a replaced reply must not disarm the one that replaced it"
        );

        // Nor can a stale generation end it directly.
        playback.clock.finish(first.generation);
        assert!(playback.clock.is_active(), "a stale generation is ignored");

        state.finish(&second);
        assert!(!playback.clock.is_active());
    }

    #[test]
    fn a_claim_is_released_when_it_goes_out_of_scope() {
        let state = SpeechState::default();
        let job = state.begin();
        {
            let _claim = Claim {
                state: &state,
                job: &job,
            };
        }
        assert!(
            state.stop().is_none(),
            "the guard must release the slot on every exit"
        );
    }

    #[test]
    fn a_reply_that_played_out_is_not_stopped_twice() {
        let state = SpeechState::default();
        let job = state.begin();
        state.finish(&job);
        assert!(
            state.stop().is_none(),
            "a reply that reached its end must not answer a later stop"
        );

        // The next reply still owns the slot while it runs.
        let _next = state.begin();
        assert!(state.stop().is_some());
    }

    #[test]
    fn the_ring_refuses_a_frame_when_it_is_full() {
        let ring = Ring::new(4);
        ring.open(1);

        for _ in 0..4 {
            assert_eq!(ring.push(0.5, 1), Push::Queued);
        }

        assert_eq!(ring.push(0.5, 1), Push::Full);
        assert_eq!(ring.capacity(), 4, "the ring never grows");
        assert_eq!(ring.pop(), Some((0.5, 1)));
        assert_eq!(ring.push(0.5, 1), Push::Queued);
    }

    #[test]
    fn the_ring_refuses_frames_from_a_reply_that_lost_the_slot() {
        let ring = Ring::new(4);
        ring.open(1);
        assert_eq!(ring.push(0.5, 1), Push::Queued);

        ring.open(2);

        assert_eq!(ring.push(0.5, 1), Push::Stale);
        assert_eq!(ring.push(0.5, 2), Push::Queued);
    }

    #[test]
    fn a_reply_cannot_write_until_the_callback_has_taken_it_over() {
        let ring = Ring::new(4);
        ring.open(7);

        assert!(matches!(
            ring.await_adoption(7, Duration::from_millis(20)),
            Adoption::Dead(_)
        ));

        let ring = Ring::new(4);
        ring.open(8);
        ring.adopt(8);
        assert!(matches!(
            ring.await_adoption(8, Duration::from_millis(20)),
            Adoption::Ready
        ));
    }

    #[test]
    fn a_reply_that_loses_the_ring_while_waiting_is_cancelled_not_failed() {
        let ring = Ring::new(4);
        ring.open(3);
        // A stop (or a second reply) takes the ring while this one waits.
        ring.open(4);

        assert!(matches!(
            ring.await_adoption(3, Duration::from_millis(50)),
            Adoption::Cancelled
        ));
    }

    #[test]
    fn a_dead_stream_refuses_frames_and_reports_why() {
        let ring = Ring::new(4);
        ring.open(1);
        ring.fail("no-output-device: unplugged");

        assert_eq!(ring.push(0.5, 1), Push::Dead);
        assert_eq!(ring.fault(), "no-output-device: unplugged");
        assert!(ring.is_dead());
    }

    #[test]
    fn one_producer_and_one_consumer_keep_every_frame_in_order() {
        // The shape the audio callback relies on: a single producer thread and a
        // single consumer, a small ring, no locks.
        let ring = Arc::new(Ring::new(64));
        ring.open(1);
        let total = 20_000_usize;

        let (done_tx, done_rx) = mpsc::channel();
        let producer = {
            let ring = Arc::clone(&ring);
            thread::spawn(move || {
                for index in 0..total {
                    loop {
                        match ring.push(index as f32, 1) {
                            Push::Queued => break,
                            Push::Full => thread::yield_now(),
                            other => panic!("unexpected push result {other:?}"),
                        }
                    }
                }
                done_tx.send(()).expect("signal");
            })
        };

        let mut received = Vec::with_capacity(total);
        while received.len() < total {
            match ring.pop() {
                Some((sample, _)) => received.push(sample as usize),
                None => thread::yield_now(),
            }
        }
        producer.join().expect("producer");
        done_rx.recv().expect("producer finished");

        assert_eq!(received, (0..total).collect::<Vec<usize>>());
        assert_eq!(ring.played.load(Ordering::Relaxed), total as u64);
    }

    /// The shape of a cold process: the reply claims its slot before any device
    /// exists, so the ring is created afterwards by `open_playback`.
    fn install_device_less_playback(state: &SpeechState) {
        fn source() -> SpeechResult<Arc<Playback>> {
            // Rate and stall are fixed for the seam; the tests assert the
            // handshake, not the device.
            Ok(Arc::new(Playback::new(48_000, Duration::from_millis(50))))
        }
        *state
            .inner
            .playback_source
            .lock()
            .unwrap_or_else(|error| error.into_inner()) = Some(source);
    }

    #[test]
    fn the_first_reply_of_a_process_opens_the_ring_for_its_own_generation() {
        let state = SpeechState::default();
        install_device_less_playback(&state);

        // `claim` finds no ring to open: this is the cold path.
        let mut segments = vec!["One.".to_string()];
        let job = state.claim(&mut segments).expect("claimed");
        let playback = state.open_playback(&job).expect("the audio path opens");

        assert_eq!(
            playback.ring.epoch(),
            job.generation,
            "the ring must belong to this reply, not to generation zero"
        );

        // The device callback's half: it adopts the epoch it finds.
        playback.ring.adopt(playback.ring.epoch());
        let sink = AudioSink::new(Arc::clone(&playback));
        assert!(
            sink.enqueue(&[0.1; 8], &job)
                .expect("queueing does not fail")
                .is_some(),
            "the first reply of a process must queue audio, not resolve silently"
        );
    }

    #[test]
    fn a_reply_retired_while_the_device_opened_queues_nothing() {
        let state = SpeechState::default();
        install_device_less_playback(&state);
        let mut segments = vec!["One.".to_string()];
        let job = state.claim(&mut segments).expect("claimed");

        // A stop lands before the device is published.
        state.stop();

        let playback = state.open_playback(&job).expect("the audio path opens");
        assert_ne!(
            playback.ring.epoch(),
            job.generation,
            "a retired reply must not take the ring back"
        );
        let sink = AudioSink::new(Arc::clone(&playback));
        assert_eq!(sink.enqueue(&[0.1; 8], &job), Ok(None));
    }

    fn test_playback(stall: Duration) -> Arc<Playback> {
        // `Playback` alone does not open a device: only `start_playback` does.
        let playback = Playback::new(48_000, stall);
        // Stand in for one device callback: it takes over the epoch it finds.
        playback.ring.adopt(playback.ring.epoch());
        Arc::new(playback)
    }

    fn open_for(playback: &Playback, epoch: u64) {
        playback.ring.open(epoch);
        // The callback's half of the handshake.
        playback.ring.adopt(epoch);
    }

    #[test]
    fn a_reply_waits_for_the_callback_to_take_it_over() {
        let playback = test_playback(Duration::from_millis(50));
        let sink = AudioSink::new(Arc::clone(&playback));
        let job = Job::new(1);
        playback.ring.open(job.generation);

        // Nobody adopts the epoch: this is a device that stopped calling back,
        // and the reply must fail instead of queueing audio nobody will play.
        let started = Instant::now();
        let result = sink.enqueue(&[0.1; 64], &job);

        assert_eq!(
            result,
            Err("no-output-device: the stream never took over the reply".to_string())
        );
        assert!(started.elapsed() < Duration::from_secs(2), "no hang");
    }

    #[test]
    fn a_stream_that_stops_taking_audio_fails_the_reply_instead_of_hanging() {
        let playback = test_playback(Duration::from_millis(50));
        let sink = AudioSink::new(Arc::clone(&playback));
        let job = Job::new(1);
        open_for(&playback, job.generation);

        // The callback ran once and then stopped: the frames are queued and
        // never taken.
        let target = sink
            .enqueue(&[0.1; 64], &job)
            .expect("the segment fits")
            .expect("not cancelled");
        let started = Instant::now();
        let result = sink.drain(target, &job);

        assert_eq!(
            result,
            Err("no-output-device: the stream stopped calling back".to_string())
        );
        assert!(started.elapsed() < Duration::from_secs(2), "no hang");
    }

    #[test]
    fn a_segment_longer_than_the_ring_fails_when_the_device_is_gone() {
        let playback = test_playback(Duration::from_millis(50));
        let sink = AudioSink::new(Arc::clone(&playback));
        let job = Job::new(1);
        open_for(&playback, job.generation);

        // Every second of model audio becomes half a second at the device rate
        // only through `resample`; here the point is a payload larger than the
        // ring, with nothing draining it.
        let too_long = vec![0.1_f32; RING_SECONDS * 48_000 * 2];
        let result = sink.enqueue(&too_long, &job);

        assert!(matches!(result, Err(ref reason) if reason.starts_with("no-output-device")));
    }

    #[test]
    fn a_dead_device_fails_the_next_reply_before_it_synthesises() {
        let playback = test_playback(Duration::from_secs(30));
        let sink = AudioSink::new(Arc::clone(&playback));
        let job = Job::new(1);
        open_for(&playback, job.generation);
        playback.ring.fail("no-output-device: unplugged");

        assert_eq!(
            sink.enqueue(&[0.1; 8], &job),
            Err("no-output-device: unplugged".to_string())
        );
    }

    #[test]
    fn an_interrupted_enqueue_queues_nothing_more() {
        let playback = test_playback(Duration::from_secs(30));
        let sink = AudioSink::new(Arc::clone(&playback));
        let job = Job::new(1);
        open_for(&playback, job.generation);
        job.cancel.store(true, Ordering::SeqCst);

        assert_eq!(sink.enqueue(&[0.1; 8], &job), Ok(None));
        assert_eq!(sink.drain(1, &job), Ok(PlayOutcome::Cancelled));
    }

    /// Three segments of eight distinct frames each, at the model rate, so the
    /// test device consumes exactly what the producer queued, in order.
    fn distinct_pool() -> TestPool {
        TestPool::new(|text| {
            let sample = match text {
                "One." => 1.0,
                "Two." => 2.0,
                _ => 3.0,
            };
            Ok(vec![sample; 8])
        })
    }

    fn distinct_reply() -> (Arc<Playback>, TestPool, Arc<AtomicUsize>) {
        let playback = Arc::new(Playback::new(MODEL_RATE, Duration::from_secs(5)));
        let opens = Arc::new(AtomicUsize::new(0));
        let counted = Arc::clone(&opens);
        playback.install_reopen(move |_owner_epoch, _consumer_epoch, _token| {
            counted.fetch_add(1, Ordering::SeqCst);
            Ok(())
        });
        let pool = distinct_pool();
        (playback, pool, opens)
    }

    fn wait_for_reopens(opens: &AtomicUsize, wanted: usize) {
        let deadline = Instant::now() + Duration::from_secs(5);
        while opens.load(Ordering::SeqCst) < wanted {
            assert!(
                Instant::now() < deadline,
                "the output device was never reopened"
            );
            thread::sleep(Duration::from_millis(1));
        }
    }

    fn wait_for_live(playback: &Playback) {
        let deadline = Instant::now() + Duration::from_secs(5);
        while playback.ring.is_dead() {
            assert!(
                Instant::now() < deadline,
                "the reopened device never took the reply back"
            );
            thread::sleep(Duration::from_millis(1));
        }
    }

    fn pop_frames(playback: &Playback, count: usize, collected: &mut Vec<f32>) {
        let deadline = Instant::now() + Duration::from_secs(5);
        while collected.len() < count {
            assert!(
                Instant::now() < deadline,
                "the device waited for frames that never arrived"
            );
            match playback.ring.pop() {
                Some((sample, _)) => collected.push(sample),
                None => thread::sleep(Duration::from_millis(1)),
            }
        }
    }

    #[test]
    fn a_reply_resumes_on_the_reopened_device_after_the_output_is_lost() {
        let (playback, pool, opens) = distinct_reply();
        let job = Arc::new(Job::new(1));
        open_for(&playback, job.generation);
        let sink = AudioSink::new(Arc::clone(&playback));
        let speaking_job = Arc::clone(&job);
        let (done_tx, done_rx) = mpsc::channel();
        let speaker = thread::spawn(move || {
            let result = speak_segments(
                segments(),
                &speaking_job,
                &pool,
                DEFAULT_SPEAKER,
                &sink,
                |_, _| {},
            );
            let _ = done_tx.send(result);
        });

        // The old device plays the first four frames, then its route goes away
        // mid-segment, as Bluetooth removal does.
        let mut heard = Vec::new();
        pop_frames(&playback, 4, &mut heard);
        playback.ring.fail("no-output-device: Disconnected");
        wait_for_reopens(&opens, 1);
        wait_for_live(&playback);
        // The reopened default device picks up the remaining frames of the
        // failing segment and the later segments.
        pop_frames(&playback, 24, &mut heard);

        let result = done_rx
            .recv_timeout(Duration::from_secs(5))
            .expect("the reply settled instead of hanging");
        speaker.join().expect("the reply thread joined");
        assert_eq!(result, Ok(()), "the reply settles as played, not failed");
        assert_eq!(opens.load(Ordering::SeqCst), 1, "one reopen per reply");
        let expected: Vec<f32> = [1.0_f32; 8]
            .into_iter()
            .chain([2.0_f32; 8])
            .chain([3.0_f32; 8])
            .collect();
        assert_eq!(
            heard, expected,
            "every frame played once, in order, across the device change"
        );
    }

    #[test]
    fn a_second_device_loss_after_the_reopen_budget_names_the_lost_device() {
        let (playback, pool, opens) = distinct_reply();
        let job = Arc::new(Job::new(1));
        open_for(&playback, job.generation);
        let sink = AudioSink::new(Arc::clone(&playback));
        let speaking_job = Arc::clone(&job);
        let (done_tx, done_rx) = mpsc::channel();
        let speaker = thread::spawn(move || {
            let result = speak_segments(
                segments(),
                &speaking_job,
                &pool,
                DEFAULT_SPEAKER,
                &sink,
                |_, _| {},
            );
            let _ = done_tx.send(result);
        });

        let mut heard = Vec::new();
        pop_frames(&playback, 4, &mut heard);
        playback.ring.fail("no-output-device: Disconnected");
        wait_for_reopens(&opens, 1);
        wait_for_live(&playback);
        let next = heard.len() + 4;
        pop_frames(&playback, next, &mut heard);
        playback.ring.fail("no-output-device: Disconnected");

        let result = done_rx
            .recv_timeout(Duration::from_secs(5))
            .expect("the reply settled instead of hanging");
        speaker.join().expect("the reply thread joined");
        let error = result.expect_err("a second loss ends the reply");
        assert!(
            error.starts_with("no-output-device"),
            "the failure keeps the shell's device reason: {error}"
        );
        assert!(
            error.contains("output device was lost"),
            "the reason names device loss, not silence: {error}"
        );
        assert!(
            error.contains("Disconnected"),
            "the reason keeps what the stream reported: {error}"
        );
        assert_eq!(
            opens.load(Ordering::SeqCst),
            1,
            "the reply reopens the device once, not without bound"
        );
    }

    #[test]
    fn a_long_predecessor_still_playing_while_the_next_sentence_is_queued_never_looks_stalled() {
        // The phone's original shape: sentence 0 is long and still progressing
        // on a healthy device for more than the old two-second stall window;
        // sentence 1 is already queued; sentence 2 is slow to arrive. The old
        // worker treated sentence 0 still playing as a lost device and failed
        // the reply. The device is healthy here, so it must play through.
        let playback = Arc::new(Playback::new(48_000, Duration::from_millis(100)));
        let opens = Arc::new(AtomicUsize::new(0));
        let counted = Arc::clone(&opens);
        playback.install_reopen(move |_owner, _consumer, _token| {
            counted.fetch_add(1, Ordering::SeqCst);
            Ok(())
        });
        let job = Arc::new(Job::new(1));
        open_for(&playback, job.generation);
        let sink = AudioSink::new(Arc::clone(&playback));

        let pool = TestPool::new(|text| match text {
            "One." => Ok(vec![0.1; (MODEL_RATE as usize * 5) / 2]),
            "Two." => Ok(vec![0.2; 8]),
            _ => {
                thread::sleep(Duration::from_millis(2_200));
                Ok(vec![0.3; 8])
            }
        })
        .with_waits(true)
        .with_width(2);

        let stop = Arc::new(AtomicBool::new(false));
        let consuming = Arc::clone(&playback);
        let stopping = Arc::clone(&stop);
        let consumer = thread::spawn(move || {
            // Consume at 48 kHz in 10 ms blocks: the 2.5 s first sentence plays
            // for about 2.5 s of wall time instead of draining instantly.
            while !stopping.load(Ordering::SeqCst) {
                for _ in 0..480 {
                    if consuming.ring.pop().is_none() {
                        break;
                    }
                }
                thread::sleep(Duration::from_millis(10));
            }
            while consuming.ring.pop().is_some() {}
        });

        let speaking_job = Arc::clone(&job);
        let (done_tx, done_rx) = mpsc::channel();
        let speaker = thread::spawn(move || {
            let result = speak_segments(
                segments(),
                &speaking_job,
                &pool,
                DEFAULT_SPEAKER,
                &sink,
                |_, _| {},
            );
            let _ = done_tx.send(result);
        });
        let result = done_rx
            .recv_timeout(Duration::from_secs(6))
            .expect("the reply settled instead of failing on a healthy device");
        stop.store(true, Ordering::SeqCst);
        speaker.join().expect("the reply thread joined");
        consumer.join().expect("the consumer joins");
        assert_eq!(
            result,
            Ok(()),
            "a healthy long predecessor failed the reply"
        );
        assert_eq!(
            opens.load(Ordering::SeqCst),
            0,
            "nothing was lost or reopened"
        );
    }

    #[test]
    fn a_device_that_stops_consuming_while_the_producer_waits_is_reopened_then_reported_lost() {
        // The lead sentence is queued, the device stops taking frames, and the
        // next sentence is slow: the producer is in the wait state when the
        // device dies. The watchdog must fire there, attempt the one reopen,
        // and return the device-loss reason instead of hanging. The slow
        // synthesis is released once the reopen is attempted, or by a fallback
        // timer so the test stays bounded even when no watchdog fires.
        let playback = Arc::new(Playback::new(MODEL_RATE, Duration::from_millis(50)));
        let opens = Arc::new(AtomicUsize::new(0));
        let counted = Arc::clone(&opens);
        playback.install_reopen(move |_owner, _consumer, _token| {
            counted.fetch_add(1, Ordering::SeqCst);
            Err("Disconnected".to_string())
        });
        let job = Arc::new(Job::new(1));
        open_for(&playback, job.generation);
        let sink = AudioSink::new(Arc::clone(&playback));

        let (release_tx, release_rx) = mpsc::channel::<()>();
        let release = Arc::new(Mutex::new(release_rx));
        let pool = TestPool::new(move |text| match text {
            "One." => Ok(vec![1.0; 8]),
            _ => {
                let _ = release
                    .lock()
                    .unwrap_or_else(|error| error.into_inner())
                    .recv_timeout(Duration::from_secs(5));
                Ok(vec![2.0; 8])
            }
        })
        .with_waits(true)
        .with_width(2);

        let releaser = {
            let opens = Arc::clone(&opens);
            thread::spawn(move || {
                let deadline = Instant::now() + Duration::from_millis(1_500);
                while Instant::now() < deadline && opens.load(Ordering::SeqCst) == 0 {
                    thread::sleep(Duration::from_millis(2));
                }
                let _ = release_tx.send(());
            })
        };

        let feed = Feed::new();
        feed.push(vec!["One.".into(), "Two.".into()]);
        feed.close();
        let speaking_job = Arc::clone(&job);
        let (done_tx, done_rx) = mpsc::channel();
        let speaker = thread::spawn(move || {
            let result = speak_stream(
                &feed,
                &speaking_job,
                &pool,
                DEFAULT_SPEAKER,
                &sink,
                |_, _| {},
            );
            let _ = done_tx.send(result);
        });
        let result = done_rx
            .recv_timeout(Duration::from_millis(800))
            .expect("the wait-state watchdog settled the reply instead of hanging");
        speaker.join().expect("the reply thread joined");
        releaser.join().expect("the releaser joins");
        let error = result.expect_err("an unrecoverable device loss fails the reply");
        assert!(
            error.starts_with("no-output-device"),
            "the failure keeps the device reason: {error}"
        );
        assert!(
            error.contains("output device was lost"),
            "the reason names device loss, not silence: {error}"
        );
        assert_eq!(
            opens.load(Ordering::SeqCst),
            1,
            "the wait-state watchdog must attempt the reopen once"
        );
    }

    #[test]
    fn playback_errors_classify_transient_glitches_and_reroutes_as_not_loss() {
        let playback = Arc::new(Playback::new(MODEL_RATE, Duration::from_secs(5)));
        let token = playback.stream_token();
        playback.ring.open(1);
        playback.ring.adopt(1);

        handle_playback_error(&playback, token, cpal::Error::new(cpal::ErrorKind::Xrun));
        assert!(
            !playback.ring.is_dead(),
            "an underrun glitch must not fail the reply"
        );
        handle_playback_error(
            &playback,
            token,
            cpal::Error::new(cpal::ErrorKind::DeviceChanged),
        );
        assert!(
            !playback.ring.is_dead(),
            "a reroute the backend kept alive must not fail the reply"
        );
        handle_playback_error(
            &playback,
            token,
            cpal::Error::with_message(cpal::ErrorKind::DeviceNotAvailable, "Disconnected"),
        );
        assert!(
            playback.ring.is_dead(),
            "a disconnected device fails the reply"
        );
        assert_eq!(
            playback.ring.fault(),
            "no-output-device: Disconnected",
            "the reason keeps what the backend reported"
        );

        let stale = Arc::new(Playback::new(MODEL_RATE, Duration::from_secs(5)));
        let live_token = stale.stream_token();
        stale.ring.open(1);
        stale.ring.adopt(1);
        handle_playback_error(
            &stale,
            live_token + 100,
            cpal::Error::with_message(cpal::ErrorKind::DeviceNotAvailable, "Disconnected"),
        );
        assert!(
            !stale.ring.is_dead(),
            "an error from a revoked stream must not fail the live one"
        );
    }

    #[test]
    fn a_segment_target_counts_frames_already_queued_before_it() {
        let playback = Arc::new(Playback::new(MODEL_RATE, Duration::from_secs(5)));
        let job = Job::new(1);
        open_for(&playback, job.generation);
        let sink = AudioSink::new(Arc::clone(&playback));

        let first = sink
            .enqueue(&[1.0; 4], &job)
            .expect("the first segment queues")
            .expect("not cancelled");
        assert_eq!(first, 4);
        let second = sink
            .enqueue(&[2.0; 4], &job)
            .expect("the second segment queues")
            .expect("not cancelled");
        assert_eq!(
            second, 8,
            "the target includes the first segment's four queued frames"
        );
        let mut heard = Vec::new();
        for _ in 0..8 {
            heard.push(playback.ring.pop().expect("eight frames were queued").0);
        }
        assert_eq!(
            heard,
            [vec![1.0_f32; 4], vec![2.0_f32; 4]].concat(),
            "both segments are in the ring in order"
        );
        assert_eq!(sink.drain(second, &job), Ok(PlayOutcome::Played));
    }

    #[test]
    fn a_fresh_reopen_adopts_the_reply_before_the_producer_commits_it() {
        let playback = Arc::new(Playback::new(MODEL_RATE, Duration::from_secs(5)));
        let job = Job::new(1);
        playback.ring.open(job.generation);
        playback.ring.fail("no-output-device: Disconnected");
        let revision = playback.ring.fault_revision();
        let token = playback.stream_token();

        let mut consumer = StreamConsumer::new(Arc::clone(&playback), 0, token, 1);
        consumer.begin_buffer();
        assert_eq!(
            playback.ring.adopted.load(Ordering::Acquire),
            job.generation,
            "a fresh stream starts on zero and adopts the reply it was opened for"
        );
        assert_eq!(
            consumer.next_sample(),
            0.0,
            "a callback cannot take frames before the reopen commits"
        );
        assert_eq!(playback.ring.played.load(Ordering::Relaxed), 0);

        assert!(playback.ring.commit_reopen(job.generation, revision));
        assert!(!playback.ring.is_dead());
        assert_eq!(
            playback.ring.adopted.load(Ordering::Acquire),
            job.generation,
            "committing keeps the adoption the fresh callback already made"
        );
        assert!(matches!(
            playback
                .ring
                .await_adoption(job.generation, Duration::from_millis(20)),
            Adoption::Ready
        ));
        assert_eq!(playback.ring.push(0.5, job.generation), Push::Queued);
        assert_eq!(consumer.next_sample(), 0.5);
    }

    #[test]
    fn a_resumed_stream_starts_on_the_reply_epoch_and_keeps_the_queued_frames() {
        let playback = Arc::new(Playback::new(MODEL_RATE, Duration::from_secs(5)));
        let job = Job::new(1);
        open_for(&playback, job.generation);
        for sample in 1..=6 {
            assert_eq!(
                playback.ring.push(sample as f32, job.generation),
                Push::Queued
            );
        }
        let token = playback.stream_token();
        let mut old = StreamConsumer::new(Arc::clone(&playback), job.generation, token, 1);
        old.begin_buffer();
        assert_eq!(old.next_sample(), 1.0);
        assert_eq!(old.next_sample(), 2.0);
        assert_eq!(playback.ring.played.load(Ordering::Relaxed), 2);

        playback.ring.fail("no-output-device: Disconnected");
        let revision = playback.ring.fault_revision();
        let mut resumed = StreamConsumer::new(Arc::clone(&playback), job.generation, token, 1);
        resumed.begin_buffer();
        assert_eq!(
            resumed.next_sample(),
            0.0,
            "a resumed stream is silent until the reopen commits"
        );
        assert_eq!(
            playback.ring.played.load(Ordering::Relaxed),
            2,
            "silence while dead does not consume queued frames"
        );
        assert_eq!(playback.ring.queued(), 4);

        assert!(playback.ring.commit_reopen(job.generation, revision));
        resumed.begin_buffer();
        let rest: Vec<f32> = (0..4).map(|_| resumed.next_sample()).collect();
        assert_eq!(
            rest,
            vec![3.0, 4.0, 5.0, 6.0],
            "a resumed stream starts on the reply's epoch and plays the remaining frames"
        );
    }

    #[test]
    fn a_timed_out_reopen_retires_the_reply_so_a_late_stream_cannot_play_it() {
        let playback = Arc::new(Playback::new(MODEL_RATE, Duration::from_secs(5)));
        let (requests_tx, requests_rx) = mpsc::channel::<ReopenRequest>();
        playback.install_reopen(move |owner_epoch, consumer_epoch, token| {
            ask_reopen(
                &requests_tx,
                owner_epoch,
                consumer_epoch,
                token,
                Duration::from_millis(20),
            )
        });
        let job = Arc::new(Job::new(1));
        open_for(&playback, job.generation);
        let sink = AudioSink::new(Arc::clone(&playback));
        let pool = distinct_pool();
        let speaking_job = Arc::clone(&job);
        let (done_tx, done_rx) = mpsc::channel();
        let speaker = thread::spawn(move || {
            let result = speak_segments(
                segments(),
                &speaking_job,
                &pool,
                DEFAULT_SPEAKER,
                &sink,
                |_, _| {},
            );
            let _ = done_tx.send(result);
        });

        // The old device plays four frames, then reports the route going away.
        let mut heard = Vec::new();
        pop_frames(&playback, 4, &mut heard);
        playback.ring.fail("no-output-device: Disconnected");

        let result = done_rx
            .recv_timeout(Duration::from_secs(5))
            .expect("the timed-out reopen settles instead of hanging");
        speaker.join().expect("the reply thread joined");
        let error = result.expect_err("a timed-out reopen ends the reply");
        assert!(
            error.contains("output device was lost"),
            "the timeout names device loss: {error}"
        );
        assert!(
            error.contains("did not reopen"),
            "the timeout keeps its reason: {error}"
        );
        assert!(playback.ring.is_dead(), "the ring stays dead after timeout");
        assert_eq!(
            playback.ring.epoch(),
            RETIRED_EPOCH,
            "the timed-out reply's epoch is retired"
        );

        // The audio thread finishes late: it "opens" a stream and the old
        // request's callback starts running.
        let request = requests_rx
            .recv_timeout(Duration::from_secs(1))
            .expect("the reopen request reached the audio thread");
        assert_eq!(request.owner_epoch, job.generation);
        assert_eq!(request.consumer_epoch, job.generation);
        let opened = perform_reopen(&playback, request.owner_epoch, || Ok(()));
        assert!(opened.is_ok(), "the late open itself succeeds");
        let _ = request.ack.send(Ok(()));
        let mut late = StreamConsumer::new(
            Arc::clone(&playback),
            request.consumer_epoch,
            request.token,
            1,
        );
        for _ in 0..12 {
            late.begin_buffer();
            assert_eq!(
                late.next_sample(),
                0.0,
                "a late stream from a timed-out reopen must stay muted"
            );
        }
        assert_eq!(
            playback.ring.played.load(Ordering::Relaxed),
            4,
            "no audio of the retired reply played after the timeout"
        );
        assert_eq!(
            playback.ring.queued(),
            20,
            "the retired reply's remaining frames were not consumed"
        );
    }

    #[test]
    fn a_reopen_failure_fails_the_ring_only_for_the_reply_that_owns_it() {
        let playback = Arc::new(Playback::new(MODEL_RATE, Duration::from_secs(5)));
        playback.ring.open(2);
        playback.ring.adopt(2);

        let stale = perform_reopen::<()>(&playback, 1, || {
            Err("no-output-device: late stale failure".to_string())
        });
        assert!(stale.is_err());
        assert!(
            !playback.ring.is_dead(),
            "a late failure from an old reply must not fail the live reply"
        );

        let owned = perform_reopen::<()>(&playback, 2, || {
            Err("no-output-device: Disconnected".to_string())
        });
        assert!(owned.is_err());
        assert!(playback.ring.is_dead());
        assert_eq!(
            playback.ring.fault(),
            "no-output-device: Disconnected",
            "the owning reply gets the failure reason"
        );
    }

    #[test]
    fn a_subsequent_reply_is_unaffected_by_an_abandoned_reopen() {
        let playback = Arc::new(Playback::new(MODEL_RATE, Duration::from_secs(5)));
        playback.ring.open(1);
        playback.ring.adopt(1);
        for _ in 0..4 {
            assert_eq!(playback.ring.push(9.0, 1), Push::Queued);
        }
        playback.ring.fail("no-output-device: Disconnected");
        playback.ring.abandon(1);
        assert!(playback.ring.is_dead());
        assert_eq!(playback.ring.fault(), "no-output-device: Disconnected");

        let late = perform_reopen::<()>(&playback, 1, || {
            Err("no-output-device: late failure".to_string())
        });
        assert!(late.is_err());
        assert_eq!(
            playback.ring.fault(),
            "no-output-device: Disconnected",
            "a late failure does not rewrite the archived reason"
        );

        let opens = Arc::new(AtomicUsize::new(0));
        let token_seen = Arc::new(AtomicU64::new(0));
        let owner_seen = Arc::new(AtomicU64::new(0));
        let consumer_seen = Arc::new(AtomicU64::new(u64::MAX));
        let counted = Arc::clone(&opens);
        let token_slot = Arc::clone(&token_seen);
        let owner_slot = Arc::clone(&owner_seen);
        let consumer_slot = Arc::clone(&consumer_seen);
        playback.install_reopen(move |owner_epoch, consumer_epoch, token| {
            counted.fetch_add(1, Ordering::SeqCst);
            owner_slot.store(owner_epoch, Ordering::SeqCst);
            consumer_slot.store(consumer_epoch, Ordering::SeqCst);
            token_slot.store(token, Ordering::SeqCst);
            Ok(())
        });

        let job = Arc::new(Job::new(2));
        playback.ring.open(job.generation);
        let sink = AudioSink::new(Arc::clone(&playback));
        let pool = distinct_pool();
        let speaking_job = Arc::clone(&job);
        let (done_tx, done_rx) = mpsc::channel();
        let speaker = thread::spawn(move || {
            let result = speak_segments(
                segments(),
                &speaking_job,
                &pool,
                DEFAULT_SPEAKER,
                &sink,
                |_, _| {},
            );
            let _ = done_tx.send(result);
        });

        let deadline = Instant::now() + Duration::from_secs(5);
        while opens.load(Ordering::SeqCst) == 0 {
            assert!(Instant::now() < deadline, "the next reply did not reopen");
            thread::sleep(Duration::from_millis(1));
        }
        let mut consumer = StreamConsumer::new(
            Arc::clone(&playback),
            0,
            token_seen.load(Ordering::SeqCst),
            1,
        );
        let mut heard = Vec::new();
        while heard.len() < 24 {
            assert!(
                Instant::now() < deadline,
                "the next reply never played on its reopened stream"
            );
            consumer.begin_buffer();
            let sample = consumer.next_sample();
            if sample != 0.0 {
                heard.push(sample);
            } else {
                thread::sleep(Duration::from_millis(1));
            }
        }
        let result = done_rx
            .recv_timeout(Duration::from_secs(5))
            .expect("the next reply settled");
        speaker.join().expect("the reply thread joined");
        assert_eq!(result, Ok(()), "the next reply plays to completion");
        assert_eq!(opens.load(Ordering::SeqCst), 1);
        assert_eq!(owner_seen.load(Ordering::SeqCst), 2);
        assert_eq!(
            consumer_seen.load(Ordering::SeqCst),
            0,
            "the next reply opens a fresh stream that adopts its epoch"
        );
        let expected: Vec<f32> = [1.0_f32; 8]
            .into_iter()
            .chain([2.0_f32; 8])
            .chain([3.0_f32; 8])
            .collect();
        assert_eq!(
            heard, expected,
            "the next reply hears only its own frames; the old backlog was discarded"
        );

        let late_after = perform_reopen::<()>(&playback, 1, || {
            Err("no-output-device: late failure".to_string())
        });
        assert!(late_after.is_err());
        assert!(
            !playback.ring.is_dead(),
            "a late failure from the abandoned reply leaves the next reply alive"
        );
    }

    #[test]
    fn a_stale_recover_finishing_does_not_mute_the_next_reply_that_reserved_between() {
        let playback = Arc::new(Playback::new(MODEL_RATE, Duration::from_millis(200)));
        let (a_inside_tx, a_inside_rx) = mpsc::channel::<()>();
        let (release_a_tx, release_a_rx) = mpsc::channel::<()>();
        let calls = Arc::new(AtomicUsize::new(0));
        let token_b_seen = Arc::new(AtomicU64::new(0));
        let hook_calls = Arc::clone(&calls);
        let token_b_slot = Arc::clone(&token_b_seen);
        playback.install_reopen(move |_owner_epoch, _consumer_epoch, token| {
            let call = hook_calls.fetch_add(1, Ordering::SeqCst) + 1;
            if call == 1 {
                // Reply A is waiting inside its reopen while it holds the hook.
                let _ = a_inside_tx.send(());
                let _ = release_a_rx.recv_timeout(Duration::from_secs(5));
                Err("no-output-device: the device did not reopen".to_string())
            } else {
                token_b_slot.store(token, Ordering::SeqCst);
                Ok(())
            }
        });

        // Reply A loses its device and enters recover.
        let job_a = Arc::new(Job::new(1));
        open_for(&playback, job_a.generation);
        playback.ring.fail("no-output-device: Disconnected");
        let sink_a = AudioSink::new(Arc::clone(&playback));
        let pool_a = distinct_pool();
        let job_a_run = Arc::clone(&job_a);
        let (done_a_tx, done_a_rx) = mpsc::channel();
        let speaker_a = thread::spawn(move || {
            let result = speak_segments(
                segments(),
                &job_a_run,
                &pool_a,
                DEFAULT_SPEAKER,
                &sink_a,
                |_, _| {},
            );
            let _ = done_a_tx.send(result);
        });
        a_inside_rx
            .recv_timeout(Duration::from_secs(5))
            .expect("reply A entered its reopen");
        let token_a = playback.stream_token();
        assert_ne!(token_a, 0);

        // Reply B starts while A is still inside the reopen: it opens a new
        // ring epoch, reserves its own stream lease, and waits on the same
        // reopen mutex behind A.
        let job_b = Arc::new(Job::new(2));
        playback.ring.open(job_b.generation);
        let sink_b = AudioSink::new(Arc::clone(&playback));
        let pool_b = distinct_pool();
        let job_b_run = Arc::clone(&job_b);
        let (done_b_tx, done_b_rx) = mpsc::channel();
        let speaker_b = thread::spawn(move || {
            let result = speak_segments(
                segments(),
                &job_b_run,
                &pool_b,
                DEFAULT_SPEAKER,
                &sink_b,
                |_, _| {},
            );
            let _ = done_b_tx.send(result);
        });
        let deadline = Instant::now() + Duration::from_secs(5);
        let token_b = loop {
            let lease = playback.stream_token();
            if lease != 0 && lease != token_a {
                break lease;
            }
            assert!(
                Instant::now() < deadline,
                "reply B never reserved its own stream lease"
            );
            thread::sleep(Duration::from_millis(1));
        };

        // A's reopen fails while B's reservation is live. A's cleanup must
        // not revoke B's lease or mark B's ring dead.
        release_a_tx.send(()).expect("release reply A");
        let a_result = done_a_rx
            .recv_timeout(Duration::from_secs(5))
            .expect("reply A settled");
        speaker_a.join().expect("reply A thread joined");
        let a_error = a_result.expect_err("reply A's failed reopen ends reply A");
        assert!(
            a_error.contains("output device was lost"),
            "reply A reports its own device loss: {a_error}"
        );

        // B's reopen now runs on its own still-live lease and B plays.
        let mut consumer_b = StreamConsumer::new(Arc::clone(&playback), 0, token_b, 1);
        let mut heard = Vec::new();
        let deadline = Instant::now() + Duration::from_secs(5);
        while heard.len() < 24 {
            if let Ok(result) = done_b_rx.try_recv() {
                panic!("reply B reported device loss although its device opened: {result:?}");
            }
            assert!(
                Instant::now() < deadline,
                "reply B never played on its reopened stream"
            );
            consumer_b.begin_buffer();
            let sample = consumer_b.next_sample();
            if sample != 0.0 {
                heard.push(sample);
            } else {
                thread::sleep(Duration::from_millis(1));
            }
        }
        let result_b = done_b_rx
            .recv_timeout(Duration::from_secs(5))
            .expect("reply B settled");
        speaker_b.join().expect("reply B thread joined");
        assert_eq!(
            result_b,
            Ok(()),
            "reply B settles as played, not device loss"
        );
        assert_eq!(
            calls.load(Ordering::SeqCst),
            2,
            "reply A failed in the hook, then reply B reopened on its own turn"
        );
        assert_eq!(
            token_b_seen.load(Ordering::SeqCst),
            token_b,
            "reply B's callback was built with B's reserved lease"
        );
        assert_eq!(
            playback.stream_token(),
            token_b,
            "A's cleanup must leave B's reserved lease untouched"
        );
        assert_eq!(
            playback.ring.epoch(),
            job_b.generation,
            "A's cleanup must leave B's ring epoch untouched"
        );
        let expected: Vec<f32> = [1.0_f32; 8]
            .into_iter()
            .chain([2.0_f32; 8])
            .chain([3.0_f32; 8])
            .collect();
        assert_eq!(
            heard, expected,
            "reply B heard every frame of its own reply"
        );
    }

    struct InvokingOutputDevice {
        frames: usize,
    }

    impl OutputDevice for InvokingOutputDevice {
        type Stream = ();

        fn open_output<T, D, E>(
            &self,
            _config: &cpal::StreamConfig,
            mut data: D,
            _error: E,
        ) -> Result<(), cpal::Error>
        where
            T: cpal::SizedSample,
            D: FnMut(&mut [T]) + Send + 'static,
            E: FnMut(cpal::Error) + Send + 'static,
        {
            let mut buffer = vec![<T as cpal::Sample>::EQUILIBRIUM; self.frames];
            data(&mut buffer);
            Ok(())
        }
    }

    #[test]
    fn build_stream_starts_the_callback_on_the_epoch_it_is_given() {
        let playback = Arc::new(Playback::new(MODEL_RATE, Duration::from_secs(5)));
        let job = Job::new(1);
        open_for(&playback, job.generation);
        for sample in 1..=3 {
            assert_eq!(
                playback.ring.push(sample as f32, job.generation),
                Push::Queued
            );
        }
        playback.ring.fail("no-output-device: Disconnected");
        let token = playback.stream_token();
        let config = cpal::StreamConfig {
            channels: 1,
            sample_rate: MODEL_RATE,
            buffer_size: cpal::BufferSize::Default,
        };
        let device = InvokingOutputDevice { frames: 2 };

        let _stream = build_stream(
            &device,
            &config,
            cpal::SampleFormat::F32,
            Arc::clone(&playback),
            job.generation,
            token,
        )
        .expect("the fake device builds the stream");

        assert_eq!(
            playback.ring.queued(),
            3,
            "a resumed stream built by build_stream starts on the reply's epoch and keeps its queued frames"
        );
        assert_eq!(
            playback.ring.adopted.load(Ordering::Acquire),
            job.generation
        );
        assert_eq!(
            playback.ring.played.load(Ordering::Relaxed),
            0,
            "the dead ring emits silence without consuming frames"
        );
    }

    /// End to end, with the real weights and the real device.
    ///
    /// Ignored by default: it needs `scripts/provide-kokoro-model.sh` to have
    /// run and an output device to play through, neither of which a test
    /// machine is guaranteed to have. Run it with
    /// `cargo test --lib -- --ignored a_two_segment_reply`.
    #[test]
    #[ignore = "needs the bundled voice and an output device"]
    fn a_two_segment_reply_plays_and_a_stop_silences_it() {
        let directory = Path::new(env!("CARGO_MANIFEST_DIR")).join(MODEL_DIR_RELATIVE);
        let source = Arc::new(VoiceSource::Directory(directory));
        let mut engine = Engine::load(&source, 1).expect("the provider script has run");
        assert!(!engine
            .synthesize("Hi.", DEFAULT_SPEAKER)
            .expect("synthesise")
            .is_empty());
        let pool = EnginePool::new(Arc::clone(&source));

        // The production path, not a hand-opened ring: claim the slot, let
        // `open_playback` create the device and hand the ring to this
        // generation, then speak. This is what a cold process does.
        let state = SpeechState::default();
        let mut owned = vec![
            "The build finished.".to_string(),
            "Every test passed.".to_string(),
        ];
        let job = state.claim(&mut owned).expect("the reply is claimed");
        let playback = state.open_playback(&job).expect("the device opens");
        assert_eq!(
            playback.ring.epoch(),
            job.generation,
            "the first reply must own the ring it just opened"
        );
        let sink = AudioSink::new(Arc::clone(&playback));

        let finished = AtomicBool::new(false);
        thread::scope(|scope| {
            scope.spawn(|| {
                speak_segments(owned, &job, &pool, DEFAULT_SPEAKER, &sink, |_, _| {})
                    .expect("the reply plays");
                finished.store(true, Ordering::SeqCst);
            });

            // Wait for the first segment to reach the device: synthesis runs
            // ahead of playback, so nothing is queued for the first moment.
            let waiting = Instant::now();
            while playback.ring.played.load(Ordering::Relaxed) == 0 {
                assert!(
                    waiting.elapsed() < Duration::from_secs(10),
                    "the first segment never reached the device"
                );
                thread::sleep(Duration::from_millis(10));
            }
            thread::sleep(Duration::from_millis(100));

            // Stop it the way `speech_stop` does: cancel the reply and retire
            // its generation, which makes the callback drop the backlog.
            assert!(state.stop().is_some(), "the reply was still in the slot");
            let stopped = Instant::now();
            let mut last = playback.ring.played.load(Ordering::Relaxed);
            loop {
                thread::sleep(Duration::from_millis(10));
                let now = playback.ring.played.load(Ordering::Relaxed);
                if now == last {
                    break;
                }
                last = now;
                assert!(
                    stopped.elapsed() < Duration::from_millis(100),
                    "audio kept reaching the device after a stop"
                );
            }
        });

        assert!(
            finished.load(Ordering::SeqCst),
            "an interrupted reply resolves instead of hanging"
        );
    }

    /// A front end over a hand-written table, so the word tests never need the
    /// bundled voice. Every letter has its own marked phoneme, which makes a
    /// letter-by-letter spelling visibly different from a word lookup.
    fn spelling_front_end(words: &[(&str, &[&str])]) -> FrontEnd {
        let mut tokens = HashMap::new();
        tokens.insert(" ".to_owned(), 1_i64);
        let mut lexicon = HashMap::new();
        for (word, phonemes) in words {
            let phonemes: Vec<String> =
                phonemes.iter().map(|phoneme| phoneme.to_string()).collect();
            for phoneme in &phonemes {
                let next = tokens.len() as i64 + 1;
                tokens.entry(phoneme.clone()).or_insert(next);
            }
            lexicon.insert((*word).to_owned(), phonemes);
        }
        for letter in 'a'..='z' {
            let next = tokens.len() as i64 + 1;
            let word = letter.to_string();
            let phoneme = format!("<{letter}>");
            tokens.entry(phoneme.clone()).or_insert(next);
            lexicon.insert(word, vec![phoneme]);
        }
        FrontEnd { tokens, lexicon }
    }

    /// The ids the front end must produce for a sequence of lexicon words.
    fn ids_of(front_end: &FrontEnd, words: &[&str]) -> Vec<i64> {
        let mut ids = vec![0_i64];
        for word in words {
            let phonemes = front_end
                .lexicon
                .get(*word)
                .unwrap_or_else(|| panic!("{word} is in the test lexicon"));
            for phoneme in phonemes {
                ids.push(front_end.tokens[phoneme]);
            }
            ids.push(front_end.tokens[" "]);
        }
        ids.push(0);
        ids
    }

    /// The ids one contiguous run of phonemes produces, as a contraction
    /// expansion concatenates its pieces without a space between them.
    fn ids_of_phonemes(front_end: &FrontEnd, phonemes: &[String]) -> Vec<i64> {
        let mut ids = vec![0_i64];
        for phoneme in phonemes {
            ids.push(front_end.tokens[phoneme]);
        }
        ids.push(front_end.tokens[" "]);
        ids.push(0);
        ids
    }

    /// The ids a letter-by-letter spelling produces: no space between letters.
    fn ids_of_letters(front_end: &FrontEnd, letters: &str) -> Vec<i64> {
        let mut ids = vec![0_i64];
        for letter in letters.chars() {
            for phoneme in &front_end.lexicon[&letter.to_string()] {
                ids.push(front_end.tokens[phoneme]);
            }
        }
        ids.push(front_end.tokens[" "]);
        ids.push(0);
        ids
    }

    /// The ids several spoken runs produce, each run a list of phonemes. A
    /// mixed token says one run after another, with a space between them.
    fn ids_of_runs(front_end: &FrontEnd, runs: &[Vec<String>]) -> Vec<i64> {
        let mut ids = vec![0_i64];
        for run in runs {
            for phoneme in run {
                ids.push(front_end.tokens[phoneme]);
            }
            ids.push(front_end.tokens[" "]);
        }
        ids.push(0);
        ids
    }

    /// The runs of letters in a token, in order, so a test can prove none of
    /// them went missing from the spoken form.
    fn letter_runs(token: &str) -> Vec<String> {
        token
            .split(|character: char| !character.is_ascii_alphabetic())
            .filter(|run| !run.is_empty())
            .map(str::to_owned)
            .collect()
    }

    /// A front end with the base words the miss-only expansion needs, the
    /// words `re`, `ve`, `ll`, `d` and `m` expand into, and one contraction of
    /// its own. Its `s` and `z` phonemes are distinct from the letter entries,
    /// so a voice-aware tail is visible in the ids.
    fn contraction_front_end() -> FrontEnd {
        spelling_front_end(&[
            ("don't", &["d", "O", "n", "t"]),
            ("it", &["ɪ", "t"]),
            ("it's", &["ɪ", "t", "S"]),
            ("that", &["ð", "æ", "t"]),
            ("what", &["w", "ʌ", "t"]),
            ("here", &["h", "ɪ", "ɹ"]),
            ("where", &["w", "ɛ", "ɹ"]),
            ("how", &["h", "aʊ"]),
            ("are", &["ɑ", "ɹ"]),
            ("have", &["h", "æ", "v"]),
            ("will", &["w", "ɪ", "l"]),
            ("would", &["w", "ʊ", "d"]),
            ("am", &["æ", "m"]),
            ("s", &["s"]),
            ("z", &["z"]),
        ])
    }

    /// A front end with the bases and the suffix phonemes the morphology step
    /// needs, so the derived forms stay off the bundled voice.
    fn morphology_front_end() -> FrontEnd {
        let mut front_end = spelling_front_end(&[
            ("quick", &["k", "w", "ɪ", "k"]),
            ("fast", &["f", "æ", "s", "t"]),
            ("big", &["b", "ɪ", "g"]),
            ("hope", &["h", "oʊ", "p"]),
            ("run", &["ɹ", "ʌ", "n"]),
        ]);
        for phoneme in ["l", "i", "ɚ", "ŋ", "d", "z"] {
            let next = front_end.tokens.len() as i64 + 1;
            front_end.tokens.entry(phoneme.to_owned()).or_insert(next);
        }
        front_end
    }

    /// The bundled voice, provisioned by `scripts/provide-kokoro-model.sh`.
    fn bundled_front_end() -> FrontEnd {
        let directory = Path::new(env!("CARGO_MANIFEST_DIR")).join(MODEL_DIR_RELATIVE);
        FrontEnd::load(&VoiceSource::Directory(directory)).expect("the bundled lexicon loads")
    }

    /// Words the bundled lexicon carries, plus the letters the fallback needs.
    fn word_front_end() -> FrontEnd {
        spelling_front_end(&[
            ("don't", &["d", "O", "n", "t"]),
            ("it's", &["ɪ", "t", "s"]),
            ("a's", &["A", "z"]),
            ("o'clock", &["ə", "k", "l", "ɑ", "k"]),
            ("ma'am", &["m", "æ", "m"]),
            ("john's", &["dʒ", "o", "n", "z"]),
            ("table", &["t", "eɪ", "b", "ə", "l"]),
            ("tables", &["t", "eɪ", "b", "ə", "l", "z"]),
            ("the", &["ð", "ə"]),
            ("quick", &["k", "w", "ɪ", "k"]),
            ("brown", &["b", "r", "a", "ʊ", "n"]),
            ("fox", &["f", "ɑ", "k", "s"]),
            ("jumps", &["dʒ", "ʌ", "m", "p", "s"]),
            ("over", &["o", "ʊ", "v", "ə"]),
            ("lazy", &["l", "eɪ", "z", "i"]),
            ("dog", &["d", "ɔ", "g"]),
        ])
    }

    #[test]
    fn a_typographic_apostrophe_resolves_like_a_straight_one() {
        let front_end = word_front_end();
        let straight = front_end.ids("don't");
        assert_eq!(front_end.ids("don’t"), straight);
        assert_eq!(
            front_end.ids("donʼt"),
            straight,
            "the modifier apostrophe folds too"
        );
        assert_eq!(front_end.ids("Don’t"), straight);
        assert_eq!(straight, ids_of(&front_end, &["don't"]));
        assert_ne!(
            straight,
            ids_of_letters(&front_end, "dont"),
            "the word must not be spelled letter by letter"
        );
    }

    #[test]
    fn a_typographic_apostrophe_keeps_the_lexicon_word() {
        let front_end = word_front_end();
        assert_eq!(front_end.ids("it’s"), ids_of(&front_end, &["it's"]));
        assert_ne!(front_end.ids("it’s"), ids_of_letters(&front_end, "its"));
    }

    #[test]
    fn a_plain_sentence_is_unchanged() {
        let front_end = word_front_end();
        let words = [
            "the", "quick", "brown", "fox", "jumps", "over", "the", "lazy", "dog",
        ];
        assert_eq!(
            front_end.ids("the quick brown fox jumps over the lazy dog"),
            ids_of(&front_end, &words)
        );
    }

    #[test]
    fn a_word_with_a_lexicon_entry_keeps_that_entry() {
        let front_end = word_front_end();
        for word in ["table", "tables", "a's", "o'clock", "ma'am", "john's"] {
            assert_eq!(
                front_end.ids(word),
                ids_of(&front_end, &[word]),
                "{word} must keep its own entry"
            );
        }
    }

    #[test]
    fn a_possessive_without_an_entry_is_approximated() {
        let front_end = bundled_front_end();
        // `zzz's` has no entry of its own and no `zzz` stem, so it reaches the
        // rules exactly as every other unknown word does.
        let ids = front_end.ids("zzz's");
        assert!(!ids.is_empty());
        assert_ne!(ids, ids_of_letters(&front_end, "zzzs"));
    }

    #[test]
    fn the_bundled_lexicon_resolves_both_apostrophes() {
        let directory = Path::new(env!("CARGO_MANIFEST_DIR")).join(MODEL_DIR_RELATIVE);
        let front_end =
            FrontEnd::load(&VoiceSource::Directory(directory)).expect("the bundled lexicon loads");

        let straight = front_end.ids("don't");
        assert_eq!(front_end.ids("don’t"), straight);
        assert_eq!(straight, ids_of(&front_end, &["don't"]));
        assert_ne!(straight, ids_of_letters(&front_end, "dont"));
    }

    #[test]
    fn a_missing_contraction_expands_into_its_base_and_tail() {
        let front_end = contraction_front_end();
        assert_eq!(
            front_end.ids("that's"),
            ids_of_phonemes(
                &front_end,
                &["ð".into(), "æ".into(), "t".into(), "s".into()]
            )
        );
        assert_eq!(
            front_end.ids("what's"),
            ids_of_phonemes(
                &front_end,
                &["w".into(), "ʌ".into(), "t".into(), "s".into()]
            )
        );
        assert_eq!(
            front_end.ids("here's"),
            ids_of_phonemes(
                &front_end,
                &["h".into(), "ɪ".into(), "ɹ".into(), "z".into()]
            ),
            "a voiced base takes the z tail"
        );
        assert_eq!(
            front_end.ids("where's"),
            ids_of_phonemes(
                &front_end,
                &["w".into(), "ɛ".into(), "ɹ".into(), "z".into()]
            )
        );
        assert_eq!(
            front_end.ids("how's"),
            ids_of_phonemes(&front_end, &["h".into(), "aʊ".into(), "z".into()])
        );
        for word in ["that's", "what's", "here's", "where's", "how's"] {
            assert_ne!(
                front_end.ids(word),
                ids_of_letters(&front_end, &word.replace('\'', "")),
                "{word} must not be spelled letter by letter"
            );
        }
    }

    #[test]
    fn a_lexicon_contraction_is_never_expanded() {
        let front_end = contraction_front_end();
        assert_eq!(front_end.ids("don't"), ids_of(&front_end, &["don't"]));
        assert_eq!(
            front_end.ids("it's"),
            ids_of(&front_end, &["it's"]),
            "a word with its own entry keeps that entry"
        );
        assert_ne!(
            ids_of(&front_end, &["it's"]),
            ids_of_phonemes(&front_end, &["ɪ".into(), "t".into(), "s".into()]),
            "the expansion would have produced different ids, so the entry won"
        );
    }

    #[test]
    fn an_apostrophe_word_without_a_resolving_base_is_approximated() {
        let front_end = bundled_front_end();
        let ids = front_end.ids("zzz'q");
        assert!(
            !ids.is_empty(),
            "both pieces must resolve for the expansion"
        );
        assert_ne!(
            ids,
            ids_of_letters(&front_end, "zzzq"),
            "a missing base no longer spells the word"
        );
    }

    #[test]
    fn an_inflection_without_an_entry_resolves_from_its_base() {
        let front_end = bundled_front_end();
        for (word, base, suffix) in [
            ("programmers", "programmer", &["z"][..]),
            ("developers", "developer", &["z"][..]),
            ("designers", "designer", &["z"][..]),
            ("requests", "request", &["s"][..]),
            ("responses", "response", &["ɪ", "z"][..]),
            ("errors", "error", &["z"][..]),
            ("results", "result", &["s"][..]),
            ("engines", "engine", &["z"][..]),
            ("alleys", "alley", &["z"][..]),
            ("copies", "copy", &["z"][..]),
            ("wanted", "want", &["ɪ", "d"][..]),
        ] {
            let mut phonemes = front_end.lexicon[base].clone();
            phonemes.extend(suffix.iter().map(|phoneme| (*phoneme).to_owned()));
            assert_eq!(
                front_end.ids(word),
                ids_of_phonemes(&front_end, &phonemes),
                "{word} must expand into {base} plus its ending"
            );
            assert_ne!(
                front_end.ids(word),
                ids_of_letters(&front_end, word),
                "{word} must not be spelled letter by letter"
            );
        }
    }

    #[test]
    fn common_inflections_never_fall_back_to_letters() {
        let front_end = bundled_front_end();
        for word in [
            "programmers",
            "developers",
            "designers",
            "requests",
            "responses",
            "errors",
            "results",
            "engines",
            "alleys",
            "copies",
            "wanted",
            "walked",
            "started",
            "running",
            "making",
            "talking",
            "working",
            "looking",
            "calling",
            "closed",
            "saved",
            "loaded",
            "moved",
            "added",
            "removed",
            "updated",
            "checked",
            "searched",
            "changed",
            "shared",
            "joined",
            "connected",
            "downloaded",
            "uploaded",
            "studies",
            "studied",
            "stopped",
            "planned",
            "hoping",
        ] {
            assert_ne!(
                front_end.ids(word),
                ids_of_letters(&front_end, word),
                "{word} must be spoken as a word"
            );
        }
    }

    #[test]
    fn a_lexicon_entry_is_unchanged_by_the_morphology_step() {
        let front_end = bundled_front_end();
        for word in [
            "exceptional",
            "walked",
            "started",
            "running",
            "making",
            "studies",
            "stopped",
        ] {
            assert_eq!(
                front_end.ids(word),
                ids_of(&front_end, &[word]),
                "{word} must keep its own entry"
            );
        }
    }

    #[test]
    fn a_word_without_a_morphology_candidate_is_approximated() {
        let front_end = bundled_front_end();
        assert_ne!(
            front_end.ids("zzorping"),
            ids_of_letters(&front_end, "zzorping"),
            "a base that does not resolve is pronounced, not spelled"
        );
    }

    #[test]
    fn derived_forms_and_gerunds_resolve_through_a_fixture_lexicon() {
        let front_end = morphology_front_end();
        assert_eq!(
            front_end.ids("quickly"),
            ids_of_phonemes(
                &front_end,
                &["k", "w", "ɪ", "k", "l", "i"].map(str::to_owned).to_vec()
            )
        );
        assert_eq!(
            front_end.ids("faster"),
            ids_of_phonemes(
                &front_end,
                &["f", "æ", "s", "t", "ɚ"].map(str::to_owned).to_vec()
            )
        );
        assert_eq!(
            front_end.ids("biggest"),
            ids_of_phonemes(
                &front_end,
                &["b", "ɪ", "g", "ɪ", "s", "t"].map(str::to_owned).to_vec()
            )
        );
        assert_eq!(
            front_end.ids("hoping"),
            ids_of_phonemes(
                &front_end,
                &["h", "oʊ", "p", "ɪ", "ŋ"].map(str::to_owned).to_vec()
            ),
            "a dropped final e is restored before the plain stem is tried"
        );
        assert_eq!(
            front_end.ids("running"),
            ids_of_phonemes(
                &front_end,
                &["ɹ", "ʌ", "n", "ɪ", "ŋ"].map(str::to_owned).to_vec()
            ),
            "a doubled final consonant is undone"
        );
    }

    #[test]
    fn an_e_final_base_is_preferred_over_the_shorter_strip() {
        let front_end = bundled_front_end();
        for (word, base, tail) in [
            ("rated", "rate", &["ɪ", "d"][..]),
            ("gated", "gate", &["ɪ", "d"][..]),
            ("cutest", "cute", &["ɪ", "s", "t"][..]),
        ] {
            let mut phonemes = front_end.lexicon[base].clone();
            phonemes.extend(tail.iter().map(|phoneme| (*phoneme).to_owned()));
            assert_eq!(
                front_end.ids(word),
                ids_of_phonemes(&front_end, &phonemes),
                "{word} must expand into {base} plus its ending, not the shorter strip"
            );
        }
        for word in ["walked", "started", "running", "making"] {
            assert_eq!(
                front_end.ids(word),
                ids_of(&front_end, &[word]),
                "{word} must keep its own entry"
            );
        }
    }

    #[test]
    fn the_bundled_lexicon_expands_missing_contractions() {
        let directory = Path::new(env!("CARGO_MANIFEST_DIR")).join(MODEL_DIR_RELATIVE);
        let front_end =
            FrontEnd::load(&VoiceSource::Directory(directory)).expect("the bundled lexicon loads");

        for (word, base, tail) in [
            ("that's", "that", "s"),
            ("what's", "what", "s"),
            ("here's", "here", "z"),
        ] {
            let mut phonemes = front_end.lexicon[base].clone();
            phonemes.push(tail.to_owned());
            assert_eq!(
                front_end.ids(word),
                ids_of_phonemes(&front_end, &phonemes),
                "{word} must expand into {base} + {tail}"
            );
            assert_ne!(
                front_end.ids(word),
                ids_of_letters(&front_end, &word.replace('\'', "")),
                "{word} must not be spelled letter by letter"
            );
        }

        assert_eq!(
            front_end.ids("don't"),
            ids_of(&front_end, &["don't"]),
            "a lexicon contraction is untouched"
        );
    }

    /// Words the bundled lexicon does not hold, one from each family the
    /// defect hit: technical terms, product names, compounds, numbers. Before
    /// the rule-based fallback every one of them was spelled letter by letter.
    ///
    /// Each was checked against `lexicon-us-en.txt`; none has an entry.
    const PREVIOUSLY_SPELLED: [&str; 40] = [
        "kubernetes",
        "postgres",
        "graphql",
        "oauth",
        "wasm",
        "tokio",
        "serde",
        "nginx",
        "redis",
        "sqlite",
        "ffmpeg",
        "protobuf",
        "grpc",
        "devops",
        "changelog",
        "dotenv",
        "nodejs",
        "monorepo",
        "worktree",
        "lockfile",
        "filepath",
        "timezone",
        "websocket",
        "dropdown",
        "hotkey",
        "datastore",
        "tauri",
        "vercel",
        "supabase",
        "cloudflare",
        "figma",
        "mozilla",
        "github",
        "openai",
        "2024",
        "3.5",
        "1st",
        "42%",
        "uuid",
        "yaml",
    ];

    #[test]
    fn previously_spelled_words_are_pronounced() {
        let front_end = bundled_front_end();
        for word in PREVIOUSLY_SPELLED {
            let ids = front_end.ids(word);
            assert!(
                ids.len() > 2,
                "{word} produced no pronunciation at all: {ids:?}"
            );
            if word.chars().all(char::is_alphabetic) {
                assert_ne!(
                    ids,
                    ids_of_letters(&front_end, word),
                    "{word} is still spelled letter by letter"
                );
            }
        }
    }

    #[test]
    fn numbers_are_said_as_words() {
        let front_end = bundled_front_end();
        for (number, words) in [
            ("2024", &["two", "thousand", "twenty", "four"][..]),
            ("3.5", &["three", "point", "five"][..]),
            ("1.5", &["one", "point", "five"][..]),
            ("3.14", &["three", "point", "one", "four"][..]),
            ("1st", &["first"][..]),
            ("42%", &["forty", "two", "percent"][..]),
            ("21st", &["twenty", "first"][..]),
            ("0", &["zero"][..]),
        ] {
            assert_eq!(
                front_end.ids(number),
                ids_of(&front_end, words),
                "{number} must be said as its words"
            );
        }
    }

    #[test]
    fn a_time_is_read_as_a_time_not_a_quantity() {
        let front_end = bundled_front_end();
        for (time, words) in [
            ("3:05", &["three", "oh", "five"][..]),
            ("12:30", &["twelve", "thirty"][..]),
            ("12:00", &["twelve", "o'clock"][..]),
            ("12:30pm", &["twelve", "thirty", "p", "m"][..]),
        ] {
            assert_eq!(
                front_end.ids(time),
                ids_of(&front_end, words),
                "{time} must be said as a time"
            );
        }
        assert_ne!(
            front_end.ids("12:30"),
            ids_of(&front_end, &["one", "thousand", "two", "hundred", "thirty"]),
            "12:30 is a time, not a quantity"
        );
    }

    #[test]
    fn a_range_is_read_as_two_numbers() {
        let front_end = bundled_front_end();
        assert_eq!(
            front_end.ids("9-5"),
            ids_of(&front_end, &["nine", "to", "five"]),
            "9-5 is a range"
        );
    }

    #[test]
    fn a_time_with_seconds_is_read_in_three_parts() {
        let front_end = bundled_front_end();
        assert_eq!(
            front_end.ids("12:30:45"),
            ids_of(&front_end, &["twelve", "thirty", "forty", "five"]),
            "a clock time with seconds is read in order"
        );
    }

    #[test]
    fn a_phone_number_is_read_in_groups() {
        let front_end = bundled_front_end();
        assert_eq!(
            front_end.ids("1-800-555-1212"),
            ids_of(
                &front_end,
                &["one", "eight", "hundred", "five", "five", "five", "one", "two", "one", "two"]
            ),
            "a phone number is read group by group"
        );
    }

    #[test]
    fn a_short_iso_date_is_read_as_month_day_year() {
        let front_end = bundled_front_end();
        assert_eq!(
            front_end.ids("2024-1-1"),
            ids_of(
                &front_end,
                &["january", "first", "two", "thousand", "twenty", "four"]
            ),
            "a date with single-digit month and day is still a date"
        );
    }

    #[test]
    fn a_percent_range_is_read_as_two_percents() {
        let front_end = bundled_front_end();
        assert_eq!(
            front_end.ids("50%-60%"),
            ids_of(&front_end, &["fifty", "percent", "to", "sixty", "percent"]),
            "each end of a percent range keeps its percent"
        );
    }

    #[test]
    fn a_three_part_number_is_read_digit_by_digit() {
        let front_end = bundled_front_end();
        assert_eq!(
            front_end.ids("1-2-3"),
            ids_of(&front_end, &["one", "two", "three"]),
            "a number that is not a date or a range is read as digits"
        );
    }

    #[test]
    fn a_letter_next_to_a_digit_keeps_its_sound() {
        let front_end = bundled_front_end();
        assert_eq!(
            front_end.ids("M1"),
            ids_of_runs(
                &front_end,
                &[
                    front_end.lexicon["m"].clone(),
                    front_end.lexicon["one"].clone(),
                ]
            ),
            "M1 is the letter then one, not one alone"
        );
        assert_eq!(
            front_end.ids("MP3"),
            ids_of_runs(
                &front_end,
                &[
                    [
                        front_end.lexicon["m"].clone(),
                        front_end.lexicon["p"].clone(),
                    ]
                    .concat(),
                    front_end.lexicon["three"].clone(),
                ]
            ),
            "MP3 spells M P then says three"
        );
        assert_eq!(
            front_end.ids("1Password"),
            ids_of_runs(
                &front_end,
                &[
                    front_end.lexicon["one"].clone(),
                    front_end.lexicon["password"].clone(),
                ]
            ),
            "1Password is one password, not one alone"
        );
        let sha = front_end
            .entry("sha")
            .unwrap_or_else(|| front_end.rules("sha"));
        assert_eq!(
            front_end.ids("sha256"),
            ids_of_runs(
                &front_end,
                &[
                    sha,
                    front_end.lexicon["two"].clone(),
                    front_end.lexicon["hundred"].clone(),
                    front_end.lexicon["fifty"].clone(),
                    front_end.lexicon["six"].clone(),
                ]
            ),
            "sha256 keeps sha and reads the digits as a number"
        );
    }

    #[test]
    fn a_letter_run_is_never_dropped_from_a_mixed_token() {
        let front_end = bundled_front_end();
        for token in [
            "M1",
            "MP3",
            "1Password",
            "sha256",
            "utf8",
            "iPhone15",
            "gpt-4o",
            "GLIBC_2.28",
            "M1MessageActions.tsx",
            "550e8400-e29b-41d4-a716-446655440000",
        ] {
            let spoken: Vec<String> = front_end
                .pronounce(&cleaned(token))
                .into_iter()
                .flatten()
                .collect();
            assert!(!spoken.is_empty(), "{token} produced no phonemes");
            let runs = letter_runs(&cleaned(token));
            assert!(!runs.is_empty(), "{token} has letters to speak");
            for run in runs {
                let letters: Vec<String> = front_end
                    .pronounce(&cleaned(&run))
                    .into_iter()
                    .flatten()
                    .collect();
                assert!(!letters.is_empty(), "{run} in {token} produced no phonemes");
                assert!(
                    spoken
                        .windows(letters.len())
                        .any(|window| window == letters.as_slice()),
                    "{token} dropped the letters of {run}: {spoken:?}"
                );
            }
        }
    }

    #[test]
    fn no_numeric_shape_is_silent() {
        let front_end = bundled_front_end();
        for shape in [
            "12:30",
            "12:30:45",
            "2024",
            "2024-1-1",
            "2024-12-12",
            "50%",
            "50%-60%",
            "1-800-555-1212",
            "1-2-3",
            "9-5",
            "3.14",
            "1st",
            "42%",
            "$4.99",
            "12:30pm",
            "123456789012345678901234567890",
        ] {
            let ids = front_end.ids(shape);
            assert!(
                ids.len() > 3,
                "{shape} produced no phonemes at all: {ids:?}"
            );
        }
    }

    #[test]
    fn money_is_read_as_dollars_and_cents() {
        let front_end = bundled_front_end();
        for (amount, words) in [
            ("$4.99", &["four", "dollars", "ninety", "nine", "cents"][..]),
            ("$5.00", &["five", "dollars"][..]),
            ("$1.01", &["one", "dollar", "one", "cent"][..]),
        ] {
            assert_eq!(
                front_end.ids(amount),
                ids_of(&front_end, words),
                "{amount} must be said as money"
            );
        }
    }

    #[test]
    fn a_date_is_read_as_month_day_year() {
        let front_end = bundled_front_end();
        assert_eq!(
            front_end.ids("2024-12-12"),
            ids_of(
                &front_end,
                &["december", "twelfth", "two", "thousand", "twenty", "four"]
            ),
            "an ISO date is read as a date"
        );
    }

    #[test]
    fn a_very_long_token_does_not_stall_the_compound_scan() {
        let front_end = bundled_front_end();
        let token = "a".repeat(20_000);
        let started = Instant::now();
        let compound = front_end.compound(&token);
        let elapsed = started.elapsed();
        assert!(compound.is_none(), "a 20,000-character chain has no split");
        // Measured 458 ns for the scan; before the length and attempt caps the
        // same call took 4,860 ms in a release build. The ceiling is loose so a
        // loaded or unoptimized machine cannot make this flake.
        assert!(
            elapsed < Duration::from_millis(50),
            "the compound scan on a 20,000-character token took {elapsed:?}"
        );
        let ids = front_end.ids(&token);
        assert!(ids.len() > 2, "the long token produced nothing: {ids:?}");
    }

    #[test]
    fn an_acronym_is_spelled_deliberately() {
        let front_end = bundled_front_end();
        for acronym in ["PDF", "API", "GPU", "HTTP"] {
            assert_eq!(
                front_end.ids(acronym),
                ids_of_letters(&front_end, &acronym.to_lowercase()),
                "{acronym} is said letter by letter"
            );
        }
    }

    #[test]
    fn a_caps_word_in_the_lexicon_is_pronounced() {
        let front_end = bundled_front_end();
        assert_eq!(front_end.ids("NASA"), ids_of(&front_end, &["nasa"]));
        assert_ne!(
            front_end.ids("NASA"),
            ids_of_letters(&front_end, "nasa"),
            "a word with an entry is not spelled"
        );
        assert_eq!(front_end.ids("radar"), ids_of(&front_end, &["radar"]));
        assert_ne!(front_end.ids("radar"), ids_of_letters(&front_end, "radar"));
    }

    #[test]
    fn a_compound_splits_into_two_lexicon_words() {
        let front_end = bundled_front_end();
        for word in [
            "worktree",
            "lockfile",
            "filepath",
            "timezone",
            "websocket",
            "dropdown",
            "hotkey",
            "datastore",
        ] {
            let ids = front_end.ids(word);
            assert_ne!(
                ids,
                ids_of_letters(&front_end, word),
                "{word} is spelled letter by letter"
            );
            assert!(
                ids.len() > 6,
                "{word} must join two words, not drop one: {ids:?}"
            );
        }
        let mut expected = front_end.lexicon["work"].clone();
        expected.extend(front_end.lexicon["tree"].clone());
        assert_eq!(
            front_end.ids("worktree"),
            ids_of_phonemes(&front_end, &expected),
            "worktree is work plus tree"
        );
    }

    #[test]
    fn every_rule_phoneme_is_a_bundled_token() {
        let front_end = bundled_front_end();
        for phoneme in rule_inventory() {
            assert!(
                front_end.tokens.contains_key(phoneme),
                "{phoneme} is not a token in {TOKENS_FILE}"
            );
        }
        assert!(
            front_end.rules_are_known(),
            "the bundled token table must carry every rule output"
        );
    }

    #[test]
    fn a_plain_lexicon_sentence_is_byte_identical() {
        let front_end = bundled_front_end();
        let words = [
            "the", "quick", "brown", "fox", "jumps", "over", "the", "lazy", "dog",
        ];
        assert_eq!(
            front_end.ids("the quick brown fox jumps over the lazy dog"),
            ids_of(&front_end, &words)
        );
    }

    #[test]
    fn a_nonsense_word_still_gets_a_pronunciation() {
        let front_end = bundled_front_end();
        for word in ["flurbex", "zzorping", "blorptastic", "qwerty"] {
            let ids = front_end.ids(word);
            assert!(ids.len() > 2, "{word} produced nothing: {ids:?}");
            assert_ne!(
                ids,
                ids_of_letters(&front_end, word),
                "{word} must be approximated, not spelled"
            );
        }
    }

    /// A pool whose lead streams two pieces and whose look-ahead workers answer
    /// whole, so a test can see the first piece reach the device before the
    /// lead has finished producing the segment.
    struct StreamLeadPool {
        log: Arc<Mutex<Vec<String>>>,
    }

    impl SynthesisPool for StreamLeadPool {
        fn width(&self) -> usize {
            1
        }

        fn synthesize(
            &self,
            _worker: usize,
            text: &str,
            _speaker: usize,
        ) -> SpeechResult<Vec<f32>> {
            self.log
                .lock()
                .unwrap_or_else(|error| error.into_inner())
                .push(format!("pool {text}"));
            Ok(vec![text.len() as f32; 4])
        }

        fn synthesize_lead_streaming(
            &self,
            _text: &str,
            _speaker: usize,
            emit: &mut dyn FnMut(Vec<f32>) -> SpeechResult<()>,
        ) -> SpeechResult<()> {
            let record = |event: &str| {
                self.log
                    .lock()
                    .unwrap_or_else(|error| error.into_inner())
                    .push(event.to_string());
            };
            record("stream start");
            emit(vec![1.0; 2])?;
            record("stream between");
            emit(vec![1.0; 2])?;
            record("stream end");
            Ok(())
        }
    }

    #[test]
    fn a_streamed_lead_queues_its_first_chunk_before_the_segment_ends() {
        let job = Arc::new(Job::new(1));
        let log = Arc::new(Mutex::new(Vec::<String>::new()));
        let sink = LogSink(Arc::clone(&log), AtomicU64::new(0));
        let pool = StreamLeadPool {
            log: Arc::clone(&log),
        };

        speak_segments(segments(), &job, &pool, DEFAULT_SPEAKER, &sink, |_, _| {}).unwrap();

        let events = log
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .clone();
        let enqueued: Vec<&String> = events
            .iter()
            .filter(|event| event.starts_with("enqueue"))
            .collect();
        assert_eq!(
            enqueued,
            vec!["enqueue 1", "enqueue 1", "enqueue 4", "enqueue 6"],
            "the lead's chunks and then the look-ahead sentences keep their order: {events:?}"
        );
        let position = |needle: &str| {
            events
                .iter()
                .position(|event| event == needle)
                .unwrap_or_else(|| panic!("{needle} missing from {events:?}"))
        };
        let first = position("enqueue 1");
        let between = position("stream between");
        let second = events
            .iter()
            .rposition(|event| event == "enqueue 1")
            .expect("second lead chunk");
        let end = position("stream end");
        assert!(
            first < between && between < second && second < end,
            "the first chunk was queued before the lead produced the second: {events:?}"
        );
        assert_eq!(
            events.iter().filter(|event| *event == "drain 12").count(),
            1,
            "the reply drains once after both chunks and both sentences: {events:?}"
        );
    }

    /// A pool whose lead emits prepared PCM pieces at the model rate, so a real
    /// `AudioSink` can be driven through the whole reply route at non-24 kHz
    /// device rates.
    struct SignalStreamPool {
        chunks: Vec<Vec<f32>>,
    }

    impl SynthesisPool for SignalStreamPool {
        fn width(&self) -> usize {
            1
        }

        fn synthesize(
            &self,
            _worker: usize,
            _text: &str,
            _speaker: usize,
        ) -> SpeechResult<Vec<f32>> {
            Ok(Vec::new())
        }

        fn synthesize_lead_streaming(
            &self,
            _text: &str,
            _speaker: usize,
            emit: &mut dyn FnMut(Vec<f32>) -> SpeechResult<()>,
        ) -> SpeechResult<()> {
            for chunk in &self.chunks {
                emit(chunk.clone())?;
            }
            Ok(())
        }
    }

    #[test]
    fn a_streamed_lead_reaches_the_device_without_losing_tail_frames() {
        let input: Vec<f32> = (0..2_048)
            .map(|index| ((index as f32) * 0.017).sin() * 0.5)
            .collect();
        let chunks: Vec<Vec<f32>> = input.chunks(173).map(<[f32]>::to_vec).collect();

        for rate in [44_100u32, 48_000] {
            let expected = resample(&input, MODEL_RATE, rate);
            let playback = Arc::new(Playback::new(rate, Duration::from_secs(5)));
            let job = Arc::new(Job::new(1));
            open_for(&playback, job.generation);
            let sink = AudioSink::new(Arc::clone(&playback));
            let pool = SignalStreamPool {
                chunks: chunks.clone(),
            };
            let (sender, receiver) = mpsc::channel();
            let speaker_job = Arc::clone(&job);
            let speaker = thread::spawn(move || {
                let result = speak_segments(
                    vec!["One.".into()],
                    &speaker_job,
                    &pool,
                    DEFAULT_SPEAKER,
                    &sink,
                    |_, _| {},
                );
                let _ = sender.send(result);
            });

            let mut heard = Vec::with_capacity(expected.len());
            let deadline = Instant::now() + Duration::from_secs(5);
            let mut timed_out = false;
            while heard.len() < expected.len() {
                if let Some((sample, _)) = playback.ring.pop() {
                    heard.push(sample);
                } else if Instant::now() >= deadline {
                    timed_out = true;
                    break;
                } else {
                    thread::sleep(Duration::from_millis(1));
                }
            }
            if timed_out {
                job.cancel.store(true, Ordering::SeqCst);
            }
            let result = receiver
                .recv_timeout(Duration::from_secs(5))
                .expect("the reply returned");
            speaker.join().unwrap();

            assert!(
                !timed_out,
                "at {rate} Hz the device heard {} of {} frames",
                heard.len(),
                expected.len()
            );
            assert_eq!(result, Ok(()), "at {rate} Hz");

            assert_eq!(
                heard, expected,
                "at {rate} Hz the streamed lead differs from the whole-buffer resample"
            );
        }
    }

    #[test]
    fn filler_tail_frames_do_not_start_the_reply_clock() {
        let state = SpeechState::default();
        let (filler, playback) = filler_on_playback(&state);
        let (reply, _feed, deferred) = state.begin_stream();
        assert!(deferred);
        assert!(state.claim_stream(&reply));

        // The callback may consume a queued filler frame while the reply is
        // taking over. It belongs to the filler's generation, not the reply's.
        assert_eq!(take_frame(&playback), 0.5);
        assert!(
            !playback.clock.is_active(),
            "a filler tail frame must not arm the reply's playback clock"
        );

        assert_eq!(playback.ring.push(0.25, reply.generation), Push::Queued);
        assert_eq!(take_frame(&playback), 0.25);
        assert!(
            playback.clock.is_active(),
            "the first reply frame starts the clock"
        );
        state.close_stream(reply.generation).expect("close");
        state.finish(&reply);
        let _ = filler;
    }

    #[test]
    fn speaking_waits_for_the_first_reply_frame_after_a_deferred_claim() {
        let state = SpeechState::default();
        let playback = Arc::new(Playback::new(MODEL_RATE, Duration::from_millis(50)));
        *state.playback_slot() = Some(Arc::clone(&playback));
        let mut filler_segments = vec!["One moment.".to_string()];
        let filler = state.claim(&mut filler_segments).expect("filler claimed");
        playback.ring.adopt(filler.generation);
        const FILLER_FRAMES: usize = 8;
        for _ in 0..FILLER_FRAMES {
            assert_eq!(playback.ring.push(0.5, filler.generation), Push::Queued);
        }
        let (reply, _state_feed, deferred) = state.begin_stream();
        assert!(deferred);
        let sink =
            AudioSink::new_deferred(Arc::clone(&playback), state.clone(), Arc::clone(&reply));
        let pool = SignalStreamPool {
            chunks: vec![vec![1.0; 4]],
        };
        let feed = Feed::new();
        feed.push(vec!["One.".to_string()]);
        feed.close();

        let states = Arc::new(Mutex::new(Vec::<(bool, usize)>::new()));
        let recorder = Arc::clone(&states);
        let speaking_job = Arc::clone(&reply);
        let speaker = thread::spawn(move || {
            speak_stream(
                &feed,
                &speaking_job,
                &pool,
                DEFAULT_SPEAKER,
                &sink,
                move |speaking, segment| {
                    recorder
                        .lock()
                        .unwrap_or_else(|error| error.into_inner())
                        .push((speaking, segment));
                },
            )
        });

        let mut consumer = StreamConsumer::new(
            Arc::clone(&playback),
            filler.generation,
            playback.stream_token(),
            1,
        );
        consumer.begin_buffer();
        let deadline = Instant::now() + Duration::from_secs(2);
        while playback.ring.epoch() != reply.generation {
            assert!(
                Instant::now() < deadline,
                "the reply never claimed the ring"
            );
            thread::sleep(Duration::from_millis(1));
        }
        // Consume the filler tail in the in-flight callback buffer while the
        // reply is taking over.
        for _ in 0..FILLER_FRAMES {
            assert_eq!(consumer.next_sample(), 0.5);
        }
        // The next callback adopts the reply epoch.
        consumer.begin_buffer();

        let deadline = Instant::now() + Duration::from_secs(1);
        while playback.ring.queued() < 4 {
            assert!(
                Instant::now() < deadline,
                "the reply audio was never queued"
            );
            thread::sleep(Duration::from_millis(1));
        }
        // Give the monitor time to observe the played cursor while no reply
        // frame has been consumed yet.
        thread::sleep(Duration::from_millis(30));
        assert!(
            !states
                .lock()
                .unwrap_or_else(|error| error.into_inner())
                .iter()
                .any(|(speaking, _)| *speaking),
            "Speaking must wait for the first reply frame, not filler tail: {:?}",
            *states.lock().unwrap_or_else(|error| error.into_inner())
        );

        for index in 0..4 {
            assert_eq!(consumer.next_sample(), 1.0);
            if index == 0 {
                let deadline = Instant::now() + Duration::from_secs(1);
                loop {
                    if states
                        .lock()
                        .unwrap_or_else(|error| error.into_inner())
                        .iter()
                        .any(|(speaking, _)| *speaking)
                    {
                        break;
                    }
                    assert!(Instant::now() < deadline, "Speaking never began");
                    thread::sleep(Duration::from_millis(1));
                }
            }
        }
        let outcome = speaker.join().expect("speaker joined");
        assert_eq!(outcome, Ok(()), "the reply settles after its frames play");
        state.close_stream(reply.generation).expect("close");
        state.finish(&reply);
    }

    #[test]
    fn the_filler_tail_runs_consecutively_into_the_reply_without_a_gap() {
        let state = SpeechState::default();
        let playback = Arc::new(Playback::new(MODEL_RATE, Duration::from_secs(5)));
        *state.playback_slot() = Some(Arc::clone(&playback));
        let mut filler_segments = vec!["One moment.".to_string()];
        let filler = state.claim(&mut filler_segments).expect("filler claimed");
        let playback = state.open_playback(&filler).expect("playback opens");
        playback.ring.adopt(filler.generation);
        const FILLER_FRAMES: usize = 12;
        for _ in 0..FILLER_FRAMES {
            assert_eq!(playback.ring.push(0.5, filler.generation), Push::Queued);
        }
        let (reply, _feed, deferred) = state.begin_stream();
        assert!(deferred);
        let sink =
            AudioSink::new_deferred(Arc::clone(&playback), state.clone(), Arc::clone(&reply));
        let reply_job = Arc::clone(&reply);
        let speaker = thread::spawn(move || sink.enqueue(&[1.0; 16], &reply_job));

        // Wait for the reply frames to be appended behind the filler tail. The
        // old shape blocks this until adoption, so it times out and is then
        // driven through the adoption below.
        let deadline = Instant::now() + Duration::from_millis(200);
        while playback.ring.queued() < FILLER_FRAMES + 16 && Instant::now() < deadline {
            thread::sleep(Duration::from_millis(1));
        }

        let mut consumer = StreamConsumer::new(
            Arc::clone(&playback),
            filler.generation,
            playback.stream_token(),
            1,
        );
        let mut heard = Vec::with_capacity(FILLER_FRAMES + 16);
        while heard.len() < FILLER_FRAMES + 16 {
            if heard.len() % 4 == 0 {
                consumer.begin_buffer();
            }
            heard.push(consumer.next_sample());
        }
        let enqueued = speaker.join().expect("speaker joined");

        assert_eq!(
            heard,
            [vec![0.5_f32; FILLER_FRAMES], vec![1.0_f32; 16]].concat(),
            "the filler tail must play out and hand over to the reply with consecutive frames"
        );
        assert_eq!(enqueued, Ok(Some((FILLER_FRAMES + 16) as u64)));
        state.close_stream(reply.generation).expect("close");
        state.finish(&reply);
    }

    #[test]
    fn a_late_filler_worker_cannot_overwrite_the_deferred_reply_ring() {
        let state = SpeechState::default();
        install_device_less_playback(&state);
        let mut filler_segments = vec!["One moment.".to_string()];
        let filler = state.claim(&mut filler_segments).expect("filler claimed");
        let playback = state.playback().expect("playback opens");
        let (reply, _feed, deferred) = state.begin_stream();
        assert!(deferred);

        let entered = Arc::new(std::sync::Barrier::new(2));
        let release = Arc::new(std::sync::Barrier::new(2));
        *state
            .inner
            .open_playback_hook
            .lock()
            .unwrap_or_else(|error| error.into_inner()) =
            Some((Arc::clone(&entered), Arc::clone(&release)));
        let opening_state = state.clone();
        let opening_job = Arc::clone(&filler);
        let opening = thread::spawn(move || opening_state.open_playback(&opening_job));
        entered.wait();

        let claiming_state = state.clone();
        let claiming_job = Arc::clone(&reply);
        let claiming = thread::spawn(move || claiming_state.claim_stream(&claiming_job));
        // On the old shape the claim runs while the filler worker is paused out
        // of the job lock, so this observes the reply epoch before release.
        let deadline = Instant::now() + Duration::from_millis(100);
        while playback.ring.epoch() != reply.generation && Instant::now() < deadline {
            thread::sleep(Duration::from_millis(1));
        }
        release.wait();
        let _ = opening.join().expect("opening joined");
        let claimed = claiming.join().expect("claiming joined");
        assert!(claimed);
        assert_eq!(
            playback.ring.epoch(),
            reply.generation,
            "a stale filler open must not overwrite the reply's ring"
        );
        assert_eq!(
            playback.clock.owner.load(Ordering::Acquire),
            reply.generation,
            "a stale filler open must not overwrite the reply's clock"
        );
        state.finish(&reply);
    }
}
