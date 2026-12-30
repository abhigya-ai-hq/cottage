//! The phone call's microphone, from the Android service into the decoder.
//!
//! The platform plugin (`tauri-plugin-phone-call`) owns `AudioRecord` and the
//! foreground service that keeps it open; this module is the other end of that
//! bridge. A recording thread hands over blocks of 16 kHz mono PCM16 through the
//! JNI entry points at the bottom of this file, and the voice-mode worker in
//! [`crate::dictation`] reads them exactly as the desktop worker reads `cpal`.
//!
//! Nothing here keeps audio. A block is converted and moved into a bounded ring;
//! when the decoder is behind, the oldest waiting samples are dropped and
//! counted, because a call that falls behind must not grow a recording in
//! memory. This module opens no socket and writes no file.
//!
//! # Cost on the recording thread
//!
//! The service calls [`push`] fifty times a second from its own thread. A steady
//! call takes no lock on this bridge and allocates nothing: the thread caches the
//! ring it pushes to and validates it against the bridge's generation, and the
//! PCM → f32 conversion lands in a buffer this thread reserved on its first
//! block. The ring itself takes one short lock, and only ever for a bounded
//! copy: the decoder holds it to copy samples out, never across a decode.
//!
//! # Events from the notification
//!
//! The foreground service's Mute and Hang up actions can be pressed while the
//! webview is suspended, so they act here first: mute is recorded and forwarded
//! to the worker, hang up stops it. The matching Tauri events tell a surface that
//! is running what happened; the call is already ended if it is not.

use std::cell::RefCell;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::mpsc::Sender;
use std::sync::{Arc, Mutex, OnceLock};

use tauri::{AppHandle, Emitter};

use crate::call_audio::AudioRing;
use crate::dictation::LiveSignal;

/// The event a background Hang up uses to tell the surface the call is over.
pub const HANGUP_EVENT: &str = "dictation://hangup";

/// The event the notification's Mute action emits, so a running surface shows
/// the state it just set.
pub const MUTE_EVENT: &str = "dictation://mute";

struct Bridge {
    app: OnceLock<AppHandle>,
    /// The call's audio, present only while a call is open.
    audio: Mutex<Option<Arc<AudioRing>>>,
    /// Advances whenever `audio` changes, so the recording thread can tell that
    /// the ring it cached belongs to a call that has since ended.
    generation: AtomicU64,
    /// The running worker, for the notification's actions.
    signal: Mutex<Option<Sender<LiveSignal>>>,
    /// Set by the service when the recorder died; the worker ends the mode.
    lost: AtomicBool,
    /// The notification's mute state.
    muted: AtomicBool,
}

fn bridge() -> &'static Bridge {
    static BRIDGE: OnceLock<Bridge> = OnceLock::new();
    BRIDGE.get_or_init(|| Bridge {
        app: OnceLock::new(),
        audio: Mutex::new(None),
        generation: AtomicU64::new(0),
        signal: Mutex::new(None),
        lost: AtomicBool::new(false),
        muted: AtomicBool::new(false),
    })
}

/// Remembers the app handle the bridge emits through. Called once, from the
/// Android setup path, before any call can start.
pub fn install(app: AppHandle) {
    let _ = bridge().app.set(app);
}

/// Opens the audio channel for one call and returns its reading end.
pub fn open() -> Arc<AudioRing> {
    let ring = Arc::new(AudioRing::new());
    let mut slot = bridge()
        .audio
        .lock()
        .unwrap_or_else(|error| error.into_inner());
    *slot = Some(Arc::clone(&ring));
    bridge().generation.fetch_add(1, Ordering::AcqRel);
    bridge().lost.store(false, Ordering::SeqCst);
    bridge().muted.store(false, Ordering::SeqCst);
    ring
}

/// Closes the channel. Blocks arriving afterwards are dropped by the ring being
/// closed, which is the same privacy rule the desktop capture keeps: nothing
/// recorded after the call ends.
pub fn close() {
    let mut slot = bridge()
        .audio
        .lock()
        .unwrap_or_else(|error| error.into_inner());
    let last = slot.take();
    bridge().generation.fetch_add(1, Ordering::AcqRel);
    drop(slot);
    if let Some(ring) = last {
        ring.close();
    }
}

/// Lets the notification's actions reach the worker that is running now.
pub fn attach(signal: Sender<LiveSignal>) {
    let mut slot = bridge()
        .signal
        .lock()
        .unwrap_or_else(|error| error.into_inner());
    *slot = Some(signal);
}

/// Forgets the worker, so a hang up after the call cannot signal a new one.
pub fn detach() {
    let mut slot = bridge()
        .signal
        .lock()
        .unwrap_or_else(|error| error.into_inner());
    *slot = None;
}

/// Whether the recorder reported a failure since the call opened.
pub fn lost() -> bool {
    bridge().lost.load(Ordering::SeqCst)
}

fn forward(signal: LiveSignal) {
    let slot = bridge()
        .signal
        .lock()
        .unwrap_or_else(|error| error.into_inner());
    if let Some(sender) = slot.as_ref() {
        let _ = sender.send(signal);
    }
}

fn emit<T: serde::Serialize + Clone>(event: &str, payload: T) {
    if let Some(app) = bridge().app.get() {
        let _ = app.emit(event, payload);
    }
}

/// The payload of [`MUTE_EVENT`].
#[derive(Clone, serde::Serialize)]
pub struct MuteEvent {
    pub muted: bool,
}

/// The call's ring, as this recording thread last saw it.
///
/// Stored per thread so a steady call does not take the bridge's lock fifty
/// times a second. The generation is what makes the cache safe: it moves every
/// time the slot does, so a cached ring is only used for the call that installed
/// it, and a push racing a Hang up is dropped at the ring's own closed flag.
fn current_ring() -> Option<Arc<AudioRing>> {
    thread_local! {
        static CACHED: RefCell<Option<(u64, Option<Arc<AudioRing>>)>> = const { RefCell::new(None) };
    }
    let generation = bridge().generation.load(Ordering::Acquire);
    let cached = CACHED.with(|slot| slot.borrow().clone());
    if let Some((cached_generation, ring)) = cached {
        if cached_generation == generation {
            return ring;
        }
    }

    // The call opened or closed since the last block: read the slot once and
    // cache what it says.
    let slot = bridge()
        .audio
        .lock()
        .unwrap_or_else(|error| error.into_inner());
    let generation = bridge().generation.load(Ordering::Acquire);
    let ring = slot.as_ref().map(Arc::clone);
    drop(slot);
    CACHED.with(|cached| *cached.borrow_mut() = Some((generation, ring.clone())));
    ring
}

fn push(samples: &[i16]) {
    let Some(ring) = current_ring() else {
        return;
    };
    // Reused per recording thread: one buffer for the life of the call, sized by
    // the block the service sends, so a steady call allocates nothing here.
    thread_local! {
        static SAMPLES: RefCell<Vec<f32>> = const { RefCell::new(Vec::new()) };
    }
    SAMPLES.with(|scratch| {
        let mut samples_f32 = scratch.borrow_mut();
        if samples_f32.len() < samples.len() {
            samples_f32.resize(samples.len(), 0.0);
        }
        for (out, pcm) in samples_f32.iter_mut().zip(samples) {
            *out = f32::from(*pcm) / 32_768.0;
        }
        let dropped = ring.push(&samples_f32[..samples.len()]);
        if dropped > 0 {
            // The decoder is behind by the whole backlog. The ring kept the
            // newest audio; these samples were the oldest and nobody heard them.
            log::warn!("The call decoder fell behind; dropped {dropped} old sample(s)");
        }
    });
}

// The JNI entry points the service calls. The names are the platform's: the
// class and method decide them, so they are not free to rename.

#[no_mangle]
pub extern "system" fn Java_ai_cottage_app_phonecall_CallBridge_pushSamples<'local>(
    env: jni::JNIEnv<'local>,
    _class: jni::objects::JClass<'local>,
    samples: jni::sys::jshortArray,
    length: jni::sys::jint,
) {
    // Safety: the JVM owns the array for the length of the call.
    let array = unsafe { jni::objects::JShortArray::from_raw(samples) };
    let count = length.max(0) as usize;
    // Reused per recording thread, beside the f32 scratch: the JNI copy lands
    // here and the ring keeps its own copy, so this buffer is never the queue.
    thread_local! {
        static BLOCK: RefCell<Vec<i16>> = const { RefCell::new(Vec::new()) };
    }
    BLOCK.with(|block| {
        let mut block = block.borrow_mut();
        if block.len() < count {
            block.resize(count, 0);
        }
        if env
            .get_short_array_region(&array, 0, &mut block[..count])
            .is_err()
        {
            return;
        }
        push(&block[..count]);
    });
}

#[no_mangle]
pub extern "system" fn Java_ai_cottage_app_phonecall_CallBridge_onMuted<'local>(
    _env: jni::JNIEnv<'local>,
    _class: jni::objects::JClass<'local>,
    muted: jni::sys::jboolean,
) {
    let muted = muted != 0;
    bridge().muted.store(muted, Ordering::SeqCst);
    forward(if muted {
        LiveSignal::Mute
    } else {
        LiveSignal::Unmute
    });
    emit(MUTE_EVENT, MuteEvent { muted });
}

#[no_mangle]
pub extern "system" fn Java_ai_cottage_app_phonecall_CallBridge_onHangUp<'local>(
    _env: jni::JNIEnv<'local>,
    _class: jni::objects::JClass<'local>,
) {
    forward(LiveSignal::Stop);
    close();
    if let Some(app) = bridge().app.get() {
        crate::dictation::abandon_live(app);
    }
    emit(HANGUP_EVENT, ());
}

#[no_mangle]
pub extern "system" fn Java_ai_cottage_app_phonecall_CallBridge_onCaptureError<'local>(
    mut env: jni::JNIEnv<'local>,
    _class: jni::objects::JClass<'local>,
    code: jni::objects::JString<'local>,
) {
    let code: String = env
        .get_string(&code)
        .map(|value| value.into())
        .unwrap_or_else(|_| "no-input-device".to_string());
    log::warn!("The call recorder reported a failure: {code}");
    bridge().lost.store(true, Ordering::SeqCst);
    forward(LiveSignal::Stop);
}
