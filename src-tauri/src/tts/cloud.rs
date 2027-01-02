//! The sealed voice: one WAV per sentence, played by the same device path as
//! the bundle.
//!
//! A reply is split into sentences, each sentence is requested from the sealed
//! model service as one whole WAV, and the audio is decoded in memory and
//! pushed into the ring the bundled engine already plays through. Nothing is
//! stored: a response lives as `Vec<f32>` for as long as the sentence it
//! belongs to, and this module opens no file.
//!
//! ## Why the text may leave the device here
//!
//! The reply text has already left the device to be inferred: the answer came
//! back from the same service, through the same proxy, under the same pin. So
//! synthesising it there is not a new disclosure — it is the same turn, spoken.
//! The bundled voice stays the fallback and stays selectable, and the audio is
//! still produced off-device when the cloud voice is chosen, which `docs/`
//! `voice.md` says in those words.
//!
//! ## Prefetch and fallback
//!
//! The pool is [`CLOUD_WIDTH`] workers wide, and a worker is handed a sentence
//! only once the sentence before it has reached the device, so a reply has one
//! request in flight and the next one starts while the current sentence plays.
//! A sentence that fails — no network, a refusal, a request that outran its
//! budget, audio that will not parse — is spoken by the bundled engine instead,
//! and only that sentence pays for it: the rest of the reply keeps its order
//! and its voice. Both failing is the reply's failure, which the surface
//! reports.
//!
//! ## Stop
//!
//! The reply's [`Job`] is the cancellation token. A stop sets its flag, closes
//! the ring and bumps the generation; the request in flight observes the flag
//! on its next poll and is dropped, which closes the connection rather than
//! letting a sentence nobody will hear play on.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use futures_util::StreamExt;

use super::{resample, Job, SpeechResult, StreamingResampler, MODEL_RATE};
use crate::core_proxy::{sealed_client, CoreError, CoreHttp, ReqwestCoreHttp, Route, Verifier};

/// The model the sealed service speaks with. `voxtral-tts` is 4B and is priced
/// at $0.002 against `qwen3-tts`'s $0.01; it is the model this build asks for,
/// and its first audio is slower to arrive than the 1.7B model's. It speaks
/// nine languages.
pub const CLOUD_MODEL: &str = "voxtral-tts";

/// A Voxtral preset voice name, not an OpenAI one. `alloy` is an OpenAI name
/// and does not exist on this service; `vivian` is a Qwen3-TTS voice and this
/// model rejects it. The presets are `neutral_female`, `neutral_male`,
/// `casual_female`, `casual_male` and `cheerful_female`, plus per-language
/// pairs for most of the nine languages (Arabic ships one, `ar_male`). The
/// bundled picker's names are unrelated to all of them.
pub const CLOUD_VOICE: &str = "neutral_female";

/// The sealed speech route the proxy exposes.
#[allow(dead_code)]
pub const CLOUD_PATH: &str = "/v1/audio/speech";

/// The most text one request may carry, as the service counts it.
pub const CLOUD_INPUT_MAX: usize = 2_000;

/// The longest one request may take, retry included.
///
/// Ten seconds is the longest wait that still reads as "this sentence is late"
/// rather than "read-aloud is broken": the bundled fallback for that sentence
/// starts after it, and the sentence after it waits until this one is queued.
pub const CLOUD_BUDGET: Duration = Duration::from_secs(10);

/// How many look-ahead workers a cloud reply opens.
///
/// Two is the service's concurrency, not the reply's: the pipeline starts a
/// sentence's request once the sentence before it is queued, at most one
/// sentence ahead of playback. It is also what sizes the pool, so the pool must
/// never be wider than the bundle behind it — see `CloudPool::look_ahead_width`.
pub const CLOUD_WIDTH: usize = 2;

/// How often an in-flight request re-reads the reply's cancellation flag.
const CANCEL_POLL: Duration = Duration::from_millis(25);

/// The loudness every cloud sentence is brought to, as RMS in `0..=1` over
/// active speech frames.
const LEVEL_TARGET_RMS: f32 = 0.12;

/// Bounds on the static gain one sentence may receive.
const LEVEL_MIN_GAIN: f32 = 0.05;
const LEVEL_MAX_GAIN: f32 = 20.0;

/// Speech analysis frame: 10 ms at the model rate. Frames are only used to
/// find where the speech is; the RMS is accumulated from the real samples in
/// the active frames, not from padded frames.
const LEVEL_FRAME_SAMPLES: usize = (MODEL_RATE as usize * 10) / 1_000;

/// A frame quieter than this is silence or a breath, not speech.
const LEVEL_ACTIVE_FLOOR: f32 = 0.006;

/// A frame this far below the loudest frame in the sentence is a soft lead-in
/// or a pause, not the body that sets the sentence's level.
const LEVEL_ACTIVE_RATIO: f32 = 0.1;

/// Output delay and look-ahead for the streamed lead sentence: 20 frames of
/// 10 ms = 200 ms. Each emitted 10 ms frame takes its gain from active-speech
/// statistics over a 210 ms window that starts at that frame (the frame itself
/// plus the next 200 ms). The streamed lead therefore holds 200 ms of audio
/// before its first frame is emitted; that is the added first-word latency for
/// a lead sentence, not a whole sentence (cloud responses took 1.4–2.8 s).
/// Buffered sentences have no added delay because the producer already waits
/// for the whole sentence before queueing it.
///
/// What the streamed lead guarantees: leading silence and quiet onsets never
/// set a settled gain; when a louder body enters the look-ahead window, the
/// gain moves linearly over the following 200 ms and reaches the body's own
/// target before the body's first frame is emitted. Every frame's applied
/// gain is also capped so its peak stays at or below the knee: the soft-knee
/// limiter is only a final guard, not part of normal speech leveling. A steady
/// body lands within the same tolerance of the target as the buffered path.
/// Audio already emitted before a later louder body entered the window cannot
/// be re-leveled (it played at its own measured level), so the streamed and
/// buffered outputs agree on the body and on steady sentences, not on an
/// opening quieter than a body more than 200 ms later.
const LEVEL_LEAD_FRAMES: usize = 20;
const LEVEL_LEAD_WINDOW_SAMPLES: usize = (LEVEL_LEAD_FRAMES + 1) * LEVEL_FRAME_SAMPLES;

/// Soft-knee shaper bounds: above the knee a sample is tanh-shaped toward the
/// ceiling instead of clipped, so every output stays below the ceiling.
const LEVEL_KNEE: f32 = 0.88;
const LEVEL_CEILING: f32 = 0.97;

/// The active-speech level of a sentence: frames below the floor or far below
/// the loudest frame are ignored, so leading silence and soft onsets do not
/// set the gain.
struct SpeechStats {
    active_samples: usize,
    rms: f32,
    peak: f32,
}

fn frame_rms(frame: &[f32]) -> f32 {
    if frame.is_empty() {
        return 0.0;
    }
    let energy = frame
        .iter()
        .map(|sample| {
            let sample = *sample as f64;
            sample * sample
        })
        .sum::<f64>();
    (energy / frame.len() as f64).sqrt() as f32
}

fn speech_stats(samples: &[f32]) -> SpeechStats {
    if samples.is_empty() {
        return SpeechStats {
            active_samples: 0,
            rms: 0.0,
            peak: 0.0,
        };
    }
    let loudest = samples
        .chunks(LEVEL_FRAME_SAMPLES)
        .map(frame_rms)
        .fold(0.0_f32, f32::max);
    let peak = samples
        .iter()
        .fold(0.0_f32, |peak, sample| peak.max(sample.abs()));
    if !loudest.is_finite() || loudest < LEVEL_ACTIVE_FLOOR {
        return SpeechStats {
            active_samples: 0,
            rms: 0.0,
            peak,
        };
    }
    let threshold = (loudest * LEVEL_ACTIVE_RATIO).max(LEVEL_ACTIVE_FLOOR);
    let mut energy = 0.0_f64;
    let mut active_samples = 0usize;
    for frame in samples.chunks(LEVEL_FRAME_SAMPLES) {
        if frame_rms(frame) < threshold {
            continue;
        }
        active_samples += frame.len();
        energy += frame
            .iter()
            .map(|sample| {
                let sample = *sample as f64;
                sample * sample
            })
            .sum::<f64>();
    }
    let rms = if active_samples == 0 {
        0.0
    } else {
        (energy / active_samples as f64).sqrt() as f32
    };
    SpeechStats {
        active_samples,
        rms,
        peak,
    }
}

fn gain_for(stats: &SpeechStats) -> f32 {
    if stats.active_samples == 0 || !stats.rms.is_finite() || stats.rms < 1e-6 {
        return 1.0;
    }
    let mut gain = (LEVEL_TARGET_RMS / stats.rms).clamp(LEVEL_MIN_GAIN, LEVEL_MAX_GAIN);
    if stats.peak > 0.0 {
        gain = gain.min(LEVEL_KNEE / stats.peak);
    }
    gain.max(0.0)
}

/// Brings a buffered sentence to one loudness with a single gain fixed from
/// its active speech. The gain never moves inside a sentence, so it cannot
/// pump between words; the memoryless knee only rounds off peaks that the
/// static gain would otherwise push near full scale.
pub(super) struct Leveler {
    pending: Vec<f32>,
    gain: Option<f32>,
    ramp_target: f32,
    ramp_step: f32,
    ramp_frames: usize,
}

impl Leveler {
    /// The streamed lead form: holds 200 ms of look-ahead and measures each
    /// 10 ms frame's gain from the 210 ms window that starts there. A louder
    /// sound in the window is reached before its own frame is emitted.
    pub(super) fn new() -> Self {
        Self {
            pending: Vec::with_capacity(LEVEL_LEAD_WINDOW_SAMPLES),
            gain: None,
            ramp_target: 1.0,
            ramp_step: 0.0,
            ramp_frames: 0,
        }
    }

    pub(super) fn push(&mut self, samples: &[f32], out: &mut Vec<f32>) {
        if !samples.is_empty() {
            self.pending.extend_from_slice(samples);
        }
        while self.pending.len() >= LEVEL_LEAD_WINDOW_SAMPLES {
            self.emit_frame(LEVEL_LEAD_WINDOW_SAMPLES, false, out);
        }
    }

    pub(super) fn finish(&mut self, out: &mut Vec<f32>) {
        while !self.pending.is_empty() {
            let window = self.pending.len();
            self.emit_frame(window, true, out);
        }
    }

    fn emit_frame(&mut self, window_len: usize, finishing: bool, out: &mut Vec<f32>) {
        let take = self.pending.len().min(LEVEL_FRAME_SAMPLES);
        if take == 0 {
            return;
        }
        let stats = speech_stats(&self.pending[..window_len.min(self.pending.len())]);
        let target = gain_for(&stats);
        let smooth = if finishing {
            self.gain = Some(target);
            self.ramp_frames = 0;
            target
        } else {
            self.next_gain(target)
        };
        // Keep every frame's peak at or below the knee even while a ramp is
        // still moving; in normal speech the target gain is already below
        // this cap, so the limiter is never driven.
        let frame_peak = self.pending[..take]
            .iter()
            .fold(0.0_f32, |peak, sample| peak.max(sample.abs()));
        let capped = if frame_peak > 0.0 {
            smooth.min(LEVEL_KNEE / frame_peak)
        } else {
            smooth
        };
        let gain = capped.max(0.0);
        for sample in self.pending.drain(..take) {
            out.push(shape(sample * gain));
        }
    }

    fn next_gain(&mut self, target: f32) -> f32 {
        let Some(mut gain) = self.gain else {
            self.gain = Some(target);
            self.ramp_target = target;
            self.ramp_frames = 0;
            return target;
        };
        if self.ramp_frames > 0 {
            if target < self.ramp_target - 1e-4 {
                self.ramp_target = target;
                self.ramp_step = (target - gain) / self.ramp_frames as f32;
            }
            gain += self.ramp_step;
            self.ramp_frames -= 1;
            if self.ramp_frames == 0 {
                gain = self.ramp_target;
            }
            self.gain = Some(gain);
            return gain;
        }
        if (target - gain).abs() > 1e-4 {
            self.ramp_target = target;
            self.ramp_step = (target - gain) / LEVEL_LEAD_FRAMES as f32;
            self.ramp_frames = LEVEL_LEAD_FRAMES;
            gain += self.ramp_step;
            self.ramp_frames -= 1;
            if self.ramp_frames == 0 {
                gain = self.ramp_target;
            }
            self.gain = Some(gain);
        }
        gain
    }
}

/// Levels a complete sentence with one static gain from its active speech.
/// This is the buffered path: no look-ahead delay is added because the
/// producer already waits for the whole sentence.
pub(super) fn level_whole(samples: &[f32]) -> Vec<f32> {
    let gain = gain_for(&speech_stats(samples));
    let mut out = Vec::with_capacity(samples.len());
    apply_gain(samples, gain, &mut out);
    out
}

fn apply_gain(samples: &[f32], gain: f32, out: &mut Vec<f32>) {
    out.extend(samples.iter().map(|sample| shape(sample * gain)));
}

fn shape(scaled: f32) -> f32 {
    let magnitude = scaled.abs();
    if magnitude <= LEVEL_KNEE {
        return scaled;
    }
    let span = LEVEL_CEILING - LEVEL_KNEE;
    let limited = LEVEL_KNEE + span * ((magnitude - LEVEL_KNEE) / span).tanh();
    limited.copysign(scaled)
}

/// One sentence's audio, as the service returned it and as samples.
pub struct Clip {
    /// Mono samples in `-1.0..=1.0`.
    pub samples: Vec<f32>,
    /// The rate the samples are at, as the WAV header declared.
    pub rate: u32,
}

/// Why a sentence did not come back.
///
/// Every variant but [`CloudError::Cancelled`] and [`CloudError::UsageDenied`]
/// falls back to the bundled engine for that sentence. Cancellation does not:
/// a stop means stop, not "speak it on the device instead". A plan denial does
/// not either: it must stop read-aloud with the plan notice.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum CloudError {
    /// The reply was stopped while this sentence was in flight.
    Cancelled,
    /// Nobody is signed in, so there is no token to send.
    SignedOut,
    /// The signed-in plan does not include the cloud voice.
    UsageDenied,
    /// The proxy or the network did not answer inside the budget.
    Unreachable,
    /// The service answered, and the answer was a refusal.
    Refused,
    /// The answer was not audio this client can play.
    Unreadable,
    /// The release policy or admission failed with a shared release code.
    Release(crate::core_proxy::ReleaseErrorCode),
}

impl CloudError {
    /// The condition, for the reply's one log line. It carries no words and no
    /// audio.
    pub fn reason(self) -> &'static str {
        match self {
            Self::Cancelled => "the reply was stopped",
            Self::SignedOut => "nobody is signed in",
            Self::UsageDenied => "the voice service is not included in this plan",
            Self::Unreachable => "the voice service did not answer",
            Self::Refused => "the voice service refused the sentence",
            Self::Unreadable => "the voice service returned unplayable audio",
            Self::Release(code) => code.as_str(),
        }
    }
}

/// One sentence spoken somewhere. It is a trait so the pool's prefetch,
/// fallback and cancellation can be proved without a socket, a token or a
/// model.
pub trait SpeechService: Send + Sync {
    fn speak(&self, sentence: &str, cancel: &AtomicBool) -> Result<Clip, CloudError>;

    /// Speaks one sentence, handing decoded PCM to `on_audio` as soon as each
    /// frame of it arrives. A service that can only answer whole hands over
    /// the clip once; the cloud service streams the WAV body chunk by chunk.
    fn speak_audio(
        &self,
        sentence: &str,
        cancel: &AtomicBool,
        on_audio: &mut dyn FnMut(&[f32], u32) -> Result<(), ()>,
    ) -> Result<Clip, CloudError> {
        let clip = self.speak(sentence, cancel)?;
        if !clip.samples.is_empty() {
            on_audio(&clip.samples, clip.rate).map_err(|_| CloudError::Cancelled)?;
        }
        Ok(clip)
    }
}

/// The service's answer to one request. The body is delivered to the
/// transport's chunk callback as it arrives, so only the status is returned.
pub struct Reply {
    pub status: u16,
}

/// One sealed exchange, as this module needs it: a POST, a timeout, and a flag
/// that cancels it.
///
/// The entitlement token is sealed inside the request envelope, never sent as
/// an outer header. A successful response's decrypted body is handed to
/// `on_chunk` as it arrives. The callback returns `Err(())` to stop reading
/// early; the transport then closes the connection and reports the exchange
/// stopped.
trait Transport: Send + Sync {
    fn post(
        &self,
        token: &str,
        body: String,
        timeout: Duration,
        cancel: &AtomicBool,
        on_chunk: &mut dyn FnMut(&[u8]) -> Result<(), ()>,
    ) -> Result<Reply, CloudError>;
}

/// The HTTP client the voice requests share.
///
/// Building a client compiles the TLS backend and opens no connections, and a
/// fresh client per sentence cannot reuse the previous sentence's connection.
/// One client for the process keeps that work off every reply and lets the
/// sentences of a reply, and consecutive replies, reuse the proxy connection.
/// Each request still carries its own remaining budget as its timeout.
static SHARED_CLIENT: Mutex<Option<reqwest::Client>> = Mutex::new(None);

fn shared_client() -> Result<reqwest::Client, CloudError> {
    let mut slot = SHARED_CLIENT
        .lock()
        .unwrap_or_else(|error| error.into_inner());
    if let Some(client) = slot.as_ref() {
        return Ok(client.clone());
    }
    let built =
        crate::tls::client_no_redirect(CLOUD_BUDGET).map_err(|_| CloudError::Unreachable)?;
    *slot = Some(built.clone());
    Ok(built)
}

/// Builds the shared voice client before the first sentence needs it.
///
/// The phone mode calls this when it starts, while the reader is still
/// talking, so the first reply does not pay for the TLS client build.
pub fn warm_client() -> Result<(), CloudError> {
    shared_client().map(|_| ())
}

/// What a request observed, for the per-sentence timing line.
///
/// Only lengths, timings, status and response header values are recorded: the
/// sentence text and the body never enter the trace.
#[derive(Default)]
struct ExchangeTrace {
    headers_ms: Option<u128>,
    first_byte_ms: Option<u128>,
    complete_ms: Option<u128>,
    status: Option<u16>,
    bytes: usize,
    encoding: Option<String>,
    length: Option<String>,
    content_type: Option<String>,
}

impl ExchangeTrace {
    fn line(&self, host: &str, chars: usize, started: Instant) -> String {
        let ms =
            |value: Option<u128>| value.map_or_else(|| "-".to_string(), |value| value.to_string());
        let text = |value: &Option<String>| value.clone().unwrap_or_else(|| "-".to_string());
        format!(
            "Read-aloud cloud timing: host={host} chars={chars} status={} encoding={} length={} type={} headers_ms={} first_byte_ms={} complete_ms={} bytes={}",
            self.status.map_or_else(|| "-".to_string(), |value| value.to_string()),
            text(&self.encoding),
            text(&self.length),
            text(&self.content_type),
            ms(self.headers_ms),
            ms(self.first_byte_ms),
            self.complete_ms
                .map_or_else(|| format!("cancelled@{}", started.elapsed().as_millis()), |value| value.to_string()),
            self.bytes,
        )
    }
}

fn map_core_error(error: CoreError) -> CloudError {
    match error {
        CoreError::Cancelled => CloudError::Cancelled,
        CoreError::Sealed { code, .. } if code == "usage_denied" => CloudError::UsageDenied,
        CoreError::Sealed { code, .. } if code == "usage_sink_unavailable" => {
            CloudError::Unreachable
        }
        CoreError::Sealed { code, status }
            if code == "entitlement_required"
                || code == "unauthorized"
                || status == 401
                || status == 402 =>
        {
            CloudError::SignedOut
        }
        CoreError::Sealed { .. } => CloudError::Refused,
        CoreError::Release(error) => CloudError::Release(error.code),
        CoreError::Network
        | CoreError::Attestation(_)
        | CoreError::Random
        | CoreError::TooLarge(_)
        | CoreError::InvalidRequest(_)
        | CoreError::Framing(_)
        | CoreError::Pin(_)
        | CoreError::Configuration => CloudError::Unreachable,
    }
}

/// The real exchange, sealed to the attested core for every request.
struct SealedTransport {
    proxy_url: String,
    proxy_origin: String,
    guard: Arc<crate::agent::provider::DigestGuard>,
    http_override: Option<Arc<dyn CoreHttp>>,
    verifier_override: Option<Verifier>,
}

impl SealedTransport {
    fn new(endpoint: crate::agent::provider::SealedEndpoint) -> Self {
        Self {
            proxy_url: endpoint.proxy_url,
            proxy_origin: endpoint.proxy_origin,
            guard: endpoint.guard,
            http_override: None,
            verifier_override: None,
        }
    }

    #[cfg(test)]
    fn with_mock(
        endpoint: crate::agent::provider::SealedEndpoint,
        http: Arc<dyn CoreHttp>,
        verifier: Verifier,
    ) -> Self {
        Self {
            proxy_url: endpoint.proxy_url,
            proxy_origin: endpoint.proxy_origin,
            guard: endpoint.guard,
            http_override: Some(http),
            verifier_override: Some(verifier),
        }
    }
}

impl Transport for SealedTransport {
    fn post(
        &self,
        token: &str,
        body: String,
        timeout: Duration,
        cancel: &AtomicBool,
        on_chunk: &mut dyn FnMut(&[u8]) -> Result<(), ()>,
    ) -> Result<Reply, CloudError> {
        let host = reqwest::Url::parse(&self.proxy_url)
            .ok()
            .and_then(|url| url.host_str().map(str::to_string))
            .unwrap_or_else(|| "-".to_string());
        let chars = serde_json::from_str::<serde_json::Value>(&body)
            .ok()
            .and_then(|value| {
                value
                    .get("input")
                    .and_then(|input| input.as_str())
                    .map(|input| input.chars().count())
            })
            .unwrap_or(0);
        let trace = Arc::new(std::sync::Mutex::new(ExchangeTrace::default()));
        let writer = Arc::clone(&trace);
        let started = Instant::now();

        let http: Result<Arc<dyn CoreHttp>, CloudError> = match &self.http_override {
            Some(http) => Ok(http.clone()),
            None => shared_client()
                .map(|client| Arc::new(ReqwestCoreHttp::from_client(client)) as Arc<dyn CoreHttp>),
        };
        let verifier = match self.verifier_override.clone() {
            Some(verifier) => verifier,
            None => Verifier::from_env().map_err(map_core_error)?,
        };

        let request = async {
            let http = http?;
            let sealed = sealed_client(
                self.proxy_url.clone(),
                self.proxy_origin.clone(),
                self.guard.clone(),
                verifier,
                http,
            );
            let reply = sealed
                .post(Route::Speech, token, body.as_bytes(), None)
                .await
                .map_err(map_core_error)?;
            let status = reply.status;
            {
                let mut trace = writer.lock().unwrap_or_else(|error| error.into_inner());
                trace.headers_ms = Some(started.elapsed().as_millis());
                trace.status = Some(status);
                trace.content_type = reply
                    .headers
                    .iter()
                    .find(|(name, _)| name == "content-type")
                    .map(|(_, value)| value.clone());
            }
            let mut received = 0usize;
            let successful = (200..300).contains(&status);
            let mut stream = reply.body;
            while let Some(chunk) = stream.next().await {
                let chunk = chunk.map_err(map_core_error)?;
                if chunk.is_empty() {
                    continue;
                }
                // The callback may have queued frames while a stop landed, or
                // the body may already hold the next chunk: check the flag on
                // every piece so a stop closes the stream in one poll period.
                if cancel.load(Ordering::SeqCst) {
                    return Err(CloudError::Cancelled);
                }
                let mut trace = writer.lock().unwrap_or_else(|error| error.into_inner());
                if trace.first_byte_ms.is_none() {
                    trace.first_byte_ms = Some(started.elapsed().as_millis());
                }
                received += chunk.len();
                trace.bytes = received;
                drop(trace);
                if successful && on_chunk(&chunk).is_err() {
                    return Err(CloudError::Cancelled);
                }
            }
            writer
                .lock()
                .unwrap_or_else(|error| error.into_inner())
                .complete_ms = Some(started.elapsed().as_millis());
            Ok::<Reply, CloudError>(Reply { status })
        };

        // Dropping the future is what cancels the request: the sealed stream is
        // dropped and closes the connection rather than finishing a sentence
        // nobody will hear.
        let outcome = tauri::async_runtime::block_on(async {
            tokio::select! {
                result = tokio::time::timeout(timeout, request) => match result {
                    Ok(reply) => reply,
                    Err(_) => Err(CloudError::Unreachable),
                },
                () = stopped(cancel) => Err(CloudError::Cancelled),
            }
        });
        {
            let trace = trace.lock().unwrap_or_else(|error| error.into_inner());
            if trace.headers_ms.is_some() {
                log::info!("{}", trace.line(&host, chars, started));
            }
        }
        outcome
    }
}

/// Resolves when the reply is stopped, polling the flag it was given.
async fn stopped(cancel: &AtomicBool) {
    while !cancel.load(Ordering::SeqCst) {
        tokio::time::sleep(CANCEL_POLL).await;
    }
}

/// The body the service expects, in the shape its transcription sibling uses:
/// JSON in, one audio file out.
///
/// `response_format` is named rather than left to the route's default: the
/// decoder reads a WAV and nothing else, and a default of mp3 would turn every
/// sentence into a silent fallback to the bundle.
pub fn request_body(model: &str, input: &str, voice: &str) -> String {
    serde_json::json!({
        "model": model,
        "input": input,
        "voice": voice,
        "response_format": "wav",
    })
    .to_string()
}

/// The sealed service, reached through this install's proxy and pin.
pub struct CloudService {
    token: Arc<dyn crate::agent::provider::TokenSource>,
    model: &'static str,
    voice: &'static str,
    budget: Duration,
    transport: Arc<dyn Transport>,
}

impl CloudService {
    /// The service one reply speaks through. `endpoint` is what
    /// [`crate::agent::provider::resolve_sealed_endpoint`] resolved; every
    /// request verifies the core attestation fresh and pins its measurement.
    pub fn new(
        endpoint: crate::agent::provider::SealedEndpoint,
        token: Arc<dyn crate::agent::provider::TokenSource>,
    ) -> Self {
        Self {
            token,
            model: CLOUD_MODEL,
            voice: CLOUD_VOICE,
            budget: CLOUD_BUDGET,
            transport: Arc::new(SealedTransport::new(endpoint)),
        }
    }

    #[cfg(test)]
    fn with_transport(mut self, transport: Arc<dyn Transport>) -> Self {
        self.transport = transport;
        self
    }

    #[cfg(test)]
    fn with_budget(mut self, budget: Duration) -> Self {
        self.budget = budget;
        self
    }

    /// One sentence's worth of audio, decoded and handed over as each piece of
    /// the WAV body arrives.
    fn speak_streaming(
        &self,
        sentence: &str,
        cancel: &AtomicBool,
        on_audio: &mut dyn FnMut(&[f32], u32) -> Result<(), ()>,
    ) -> Result<Clip, CloudError> {
        if cancel.load(Ordering::SeqCst) {
            return Err(CloudError::Cancelled);
        }
        let auth_started = Instant::now();
        let bearer =
            tauri::async_runtime::block_on(self.token.bearer()).ok_or(CloudError::SignedOut)?;
        let auth_ms = auth_started.elapsed().as_millis();
        // The sentence is cut to the limit before it is sent: a service that
        // truncates instead would read half a sentence and say nothing about it.
        let input: String = sentence.chars().take(CLOUD_INPUT_MAX).collect();
        let body = request_body(self.model, &input, self.voice);

        let deadline = Instant::now() + self.budget;
        let mut attempt = 0;
        loop {
            let remaining = deadline.saturating_duration_since(Instant::now());
            if remaining.is_zero() {
                return Err(CloudError::Unreachable);
            }
            let request_started = Instant::now();
            let mut decoder = WavStream::new();
            let mut samples = Vec::new();
            let mut emitted_audio = false;
            let mut decode_error: Option<CloudError> = None;
            let answered = {
                let mut on_decoded = |pcm: &[f32], rate: u32| -> Result<(), ()> {
                    if pcm.is_empty() {
                        return Ok(());
                    }
                    samples.extend_from_slice(pcm);
                    emitted_audio = true;
                    on_audio(pcm, rate)
                };
                let mut on_chunk = |bytes: &[u8]| -> Result<(), ()> {
                    match decoder.push(bytes, &mut on_decoded) {
                        Ok(()) => Ok(()),
                        Err(error) => {
                            decode_error = Some(error);
                            Err(())
                        }
                    }
                };
                self.transport
                    .post(&bearer, body.clone(), remaining, cancel, &mut on_chunk)
            };
            log::info!(
                "Read-aloud cloud sentence request: {} ms token, {} ms transport",
                auth_ms,
                request_started.elapsed().as_millis()
            );
            if let Some(error) = decode_error {
                return Err(error);
            }
            // A stop is not a failure to retry, and not one to fall back from.
            match answered.as_ref().err() {
                Some(&CloudError::Cancelled) => return Err(CloudError::Cancelled),
                Some(&CloudError::UsageDenied) => return Err(CloudError::UsageDenied),
                _ => {}
            }
            let retryable = !emitted_audio
                && match &answered {
                    // One retry, and only inside the budget: the same rule the
                    // transcription route uses, so the two audio routes behave
                    // alike when the service is having a bad minute. Once a
                    // frame has played, a retry would repeat it.
                    Err(_) => true,
                    Ok(reply) => reply.status >= 500,
                };
            if retryable && attempt == 0 && Instant::now() < deadline {
                attempt = 1;
                continue;
            }
            return match answered {
                Err(error) => Err(error),
                Ok(reply) if !(200..300).contains(&reply.status) => Err(CloudError::Refused),
                Ok(_) => {
                    decoder.finish()?;
                    if samples.is_empty() {
                        return Err(CloudError::Unreadable);
                    }
                    let rate = decoder.rate().ok_or(CloudError::Unreadable)?;
                    Ok(Clip { samples, rate })
                }
            };
        }
    }
}

impl SpeechService for CloudService {
    fn speak(&self, sentence: &str, cancel: &AtomicBool) -> Result<Clip, CloudError> {
        self.speak_streaming(sentence, cancel, &mut |_, _| Ok(()))
    }

    fn speak_audio(
        &self,
        sentence: &str,
        cancel: &AtomicBool,
        on_audio: &mut dyn FnMut(&[f32], u32) -> Result<(), ()>,
    ) -> Result<Clip, CloudError> {
        self.speak_streaming(sentence, cancel, on_audio)
    }
}

/// The sentences one request may carry.
///
/// The service takes one utterance per request, so a segment is cut at its
/// sentence ends — punctuation followed by space or end of text — and a
/// sentence longer than [`CLOUD_INPUT_MAX`] is cut at a word boundary, never
/// mid-word. Abbreviations and decimals stay whole because a full stop inside
/// a number or a word does not end a sentence here.
pub fn split_sentences(text: &str) -> Vec<String> {
    let mut sentences = Vec::new();
    let mut current = String::new();
    let chars: Vec<char> = text.chars().collect();

    for (index, character) in chars.iter().enumerate() {
        if *character == '\n' {
            push_sentence(&mut sentences, &mut current);
            continue;
        }
        current.push(*character);
        if !matches!(character, '.' | '!' | '?' | '…') {
            continue;
        }
        let next = chars.get(index + 1).copied();
        // A run of terminal punctuation ("?!", "…") belongs to the same end.
        if matches!(next, Some('.' | '!' | '?' | '…' | '"' | '\'' | ')' | ']')) {
            continue;
        }
        if next.is_some_and(|value| !value.is_whitespace()) {
            // `3.5` and `v1.2.0`: a full stop inside a token, not at its end.
            continue;
        }
        push_sentence(&mut sentences, &mut current);
    }
    push_sentence(&mut sentences, &mut current);

    sentences
        .into_iter()
        .flat_map(|sentence| wrap(&sentence))
        .collect()
}

fn push_sentence(sentences: &mut Vec<String>, current: &mut String) {
    let trimmed = current.trim();
    if !trimmed.is_empty() {
        sentences.push(trimmed.to_string());
    }
    current.clear();
}

/// Cuts one over-long sentence at a space, never at an arbitrary character.
fn wrap(sentence: &str) -> Vec<String> {
    if sentence.chars().count() <= CLOUD_INPUT_MAX {
        return vec![sentence.to_string()];
    }
    let mut pieces = Vec::new();
    let mut rest = sentence;
    while rest.chars().count() > CLOUD_INPUT_MAX {
        let window: String = rest.chars().take(CLOUD_INPUT_MAX).collect();
        let cut = window
            .rfind(' ')
            .filter(|index| *index > 0)
            .unwrap_or(window.len());
        let (piece, tail) = rest.split_at(cut);
        if !piece.trim().is_empty() {
            pieces.push(piece.trim().to_string());
        }
        rest = tail;
    }
    if !rest.trim().is_empty() {
        pieces.push(rest.trim().to_string());
    }
    pieces
}

/// A whole WAV file, as mono samples.
///
/// The response is one file, not a stream, so the header is parsed here rather
/// than handed to an audio library: the service returns 16-bit PCM or 32-bit
/// float, and anything else is a refusal to play rather than a guess at how to
/// read it.
#[cfg(test)]
pub fn decode_wav(bytes: &[u8]) -> Result<Clip, CloudError> {
    if bytes.len() < 12 || &bytes[0..4] != b"RIFF" || &bytes[8..12] != b"WAVE" {
        return Err(CloudError::Unreadable);
    }

    let mut format: Option<(u16, u16, u32, u16)> = None;
    let mut data: Option<&[u8]> = None;
    let mut offset = 12;
    while offset + 8 <= bytes.len() {
        let id = &bytes[offset..offset + 4];
        let size = u32::from_le_bytes([
            bytes[offset + 4],
            bytes[offset + 5],
            bytes[offset + 6],
            bytes[offset + 7],
        ]) as usize;
        let body = offset + 8;
        let end = body.saturating_add(size).min(bytes.len());
        if id == b"fmt " && size >= 16 && body + 16 <= bytes.len() {
            let encoding = u16::from_le_bytes([bytes[body], bytes[body + 1]]);
            let channels = u16::from_le_bytes([bytes[body + 2], bytes[body + 3]]);
            let rate = u32::from_le_bytes([
                bytes[body + 4],
                bytes[body + 5],
                bytes[body + 6],
                bytes[body + 7],
            ]);
            let bits = u16::from_le_bytes([bytes[body + 14], bytes[body + 15]]);
            format = Some((encoding, channels, rate, bits));
        } else if id == b"data" {
            data = Some(&bytes[body..end]);
        }
        // Chunks are word-aligned: an odd size is followed by a pad byte.
        offset = end + (size & 1);
    }

    let (encoding, channels, rate, bits) = format.ok_or(CloudError::Unreadable)?;
    let data = data.ok_or(CloudError::Unreadable)?;
    if channels == 0 || data.is_empty() || !(8_000..=48_000).contains(&rate) {
        return Err(CloudError::Unreadable);
    }

    let frame = match (encoding, bits) {
        (1, 16) => 2,
        (3, 32) => 4,
        _ => return Err(CloudError::Unreadable),
    } * channels as usize;
    if frame == 0 {
        return Err(CloudError::Unreadable);
    }

    let mut samples = Vec::with_capacity(data.len() / frame.max(1));
    for chunk in data.chunks_exact(frame) {
        let mut sum = 0.0_f32;
        for channel in 0..channels as usize {
            let start = channel * (frame / channels as usize);
            let value = match (encoding, bits) {
                (1, 16) => i16::from_le_bytes([chunk[start], chunk[start + 1]]) as f32 / 32_768.0,
                _ => f32::from_le_bytes([
                    chunk[start],
                    chunk[start + 1],
                    chunk[start + 2],
                    chunk[start + 3],
                ]),
            };
            sum += value;
        }
        samples.push((sum / channels as f32).clamp(-1.0, 1.0));
    }
    if samples.is_empty() {
        return Err(CloudError::Unreadable);
    }
    Ok(Clip { samples, rate })
}

/// The format fields of a WAV `fmt ` chunk, validated the same way
/// [`decode_wav`] validates a whole file.
#[derive(Clone, Copy)]
struct WavFormat {
    encoding: u16,
    channels: u16,
    rate: u32,
    bits: u16,
    frame: usize,
}

impl WavFormat {
    fn parse(bytes: &[u8]) -> Option<Self> {
        let encoding = u16::from_le_bytes([bytes[0], bytes[1]]);
        let channels = u16::from_le_bytes([bytes[2], bytes[3]]);
        let rate = u32::from_le_bytes([bytes[4], bytes[5], bytes[6], bytes[7]]);
        let bits = u16::from_le_bytes([bytes[14], bytes[15]]);
        if channels == 0 || !(8_000..=48_000).contains(&rate) {
            return None;
        }
        let bytes_per_sample = match (encoding, bits) {
            (1, 16) => 2,
            (3, 32) => 4,
            _ => return None,
        };
        Some(Self {
            encoding,
            channels,
            rate,
            bits,
            frame: bytes_per_sample * channels as usize,
        })
    }
}

/// Decodes complete mono frames from a byte slice. A trailing partial frame is
/// ignored, which is what [`decode_wav`] does with a whole file too.
fn decode_pcm_frames(
    data: &[u8],
    encoding: u16,
    channels: u16,
    bits: u16,
    frame: usize,
) -> Vec<f32> {
    if frame == 0 {
        return Vec::new();
    }
    let sample_bytes = frame / channels as usize;
    let mut samples = Vec::with_capacity(data.len() / frame);
    for chunk in data.chunks_exact(frame) {
        let mut sum = 0.0_f32;
        for channel in 0..channels as usize {
            let start = channel * sample_bytes;
            let value = match (encoding, bits) {
                (1, 16) => i16::from_le_bytes([chunk[start], chunk[start + 1]]) as f32 / 32_768.0,
                _ => f32::from_le_bytes([
                    chunk[start],
                    chunk[start + 1],
                    chunk[start + 2],
                    chunk[start + 3],
                ]),
            };
            sum += value;
        }
        samples.push((sum / channels as f32).clamp(-1.0, 1.0));
    }
    samples
}

enum WavState {
    Riff,
    Chunks,
    Skip(u64),
    Data { remaining: Option<u64> },
    Done,
}

/// Incremental WAV reader: accepts the response body in whatever pieces the
/// network delivers, handles a WAV header split across pieces, buffers a
/// partial PCM frame until the rest arrives, and leaves the bytes after the
/// `data` chunk alone.
struct WavStream {
    buffer: Vec<u8>,
    format: Option<WavFormat>,
    state: WavState,
    emitted: bool,
}

impl WavStream {
    fn new() -> Self {
        Self {
            buffer: Vec::new(),
            format: None,
            state: WavState::Riff,
            emitted: false,
        }
    }

    fn rate(&self) -> Option<u32> {
        self.format.map(|format| format.rate)
    }

    fn push(
        &mut self,
        bytes: &[u8],
        on_samples: &mut dyn FnMut(&[f32], u32) -> Result<(), ()>,
    ) -> Result<(), CloudError> {
        if bytes.is_empty() || matches!(self.state, WavState::Done) {
            return Ok(());
        }
        self.buffer.extend_from_slice(bytes);
        loop {
            match self.state {
                WavState::Riff => {
                    if self.buffer.len() < 12 {
                        break;
                    }
                    if &self.buffer[0..4] != b"RIFF" || &self.buffer[8..12] != b"WAVE" {
                        return Err(CloudError::Unreadable);
                    }
                    self.buffer.drain(..12);
                    self.state = WavState::Chunks;
                }
                WavState::Chunks => {
                    if self.buffer.len() < 8 {
                        break;
                    }
                    let id = [
                        self.buffer[0],
                        self.buffer[1],
                        self.buffer[2],
                        self.buffer[3],
                    ];
                    let size = u32::from_le_bytes([
                        self.buffer[4],
                        self.buffer[5],
                        self.buffer[6],
                        self.buffer[7],
                    ]) as u64;
                    if &id == b"fmt " {
                        if size < 16 {
                            return Err(CloudError::Unreadable);
                        }
                        if self.buffer.len() < 24 {
                            break;
                        }
                        let format =
                            WavFormat::parse(&self.buffer[8..24]).ok_or(CloudError::Unreadable)?;
                        self.format = Some(format);
                        self.buffer.drain(..24);
                        let skip = (size - 16) + (size & 1);
                        self.state = if skip == 0 {
                            WavState::Chunks
                        } else {
                            WavState::Skip(skip)
                        };
                    } else if &id == b"data" {
                        if self.format.is_none() {
                            return Err(CloudError::Unreadable);
                        }
                        self.buffer.drain(..8);
                        let remaining = if size == u32::MAX as u64 {
                            None
                        } else {
                            Some(size)
                        };
                        self.state = if remaining == Some(0) {
                            WavState::Done
                        } else {
                            WavState::Data { remaining }
                        };
                        if matches!(self.state, WavState::Done) {
                            self.buffer.clear();
                            break;
                        }
                    } else {
                        self.buffer.drain(..8);
                        let skip = size + (size & 1);
                        self.state = if skip == 0 {
                            WavState::Chunks
                        } else {
                            WavState::Skip(skip)
                        };
                    }
                }
                WavState::Skip(bytes) => {
                    let take = bytes.min(self.buffer.len() as u64);
                    self.buffer.drain(..take as usize);
                    let left = bytes - take;
                    if left == 0 {
                        self.state = WavState::Chunks;
                    } else {
                        self.state = WavState::Skip(left);
                        break;
                    }
                }
                WavState::Data { remaining } => {
                    let format = self.format.ok_or(CloudError::Unreadable)?;
                    let available = self.buffer.len() as u64;
                    let usable = remaining.map_or(available, |left| left.min(available));
                    let frames = (usable / format.frame as u64) as usize;
                    if frames == 0 {
                        if let Some(left) = remaining {
                            if left > 0 && left < format.frame as u64 && available >= left {
                                // Less than one frame is left in the declared
                                // data chunk; drop the unusable tail and anything
                                // after it, then stop reading.
                                self.buffer.drain(..left as usize);
                                self.state = WavState::Done;
                                self.buffer.clear();
                                break;
                            }
                        }
                        break;
                    }
                    let consume = frames * format.frame;
                    let samples = decode_pcm_frames(
                        &self.buffer[..consume],
                        format.encoding,
                        format.channels,
                        format.bits,
                        format.frame,
                    );
                    self.buffer.drain(..consume);
                    let next = remaining.map(|left| left - consume as u64);
                    self.state = if next == Some(0) {
                        WavState::Done
                    } else {
                        WavState::Data { remaining: next }
                    };
                    if matches!(self.state, WavState::Done) {
                        self.buffer.clear();
                    }
                    if !samples.is_empty() {
                        self.emitted = true;
                        on_samples(&samples, format.rate).map_err(|_| CloudError::Cancelled)?;
                    }
                    if matches!(self.state, WavState::Done) {
                        break;
                    }
                }
                WavState::Done => break,
            }
        }
        Ok(())
    }

    fn finish(&self) -> Result<(), CloudError> {
        if self.emitted
            && matches!(
                self.state,
                WavState::Done | WavState::Data { remaining: None }
            )
        {
            Ok(())
        } else {
            Err(CloudError::Unreadable)
        }
    }
}

/// The cloud voice as a synthesis pool: one request per sentence, with the
/// bundled engine behind it for the sentences the service could not speak.
pub(super) struct CloudPool {
    service: Arc<dyn SpeechService>,
    /// The bundle, when this build has one. Absent means a cloud failure is the
    /// reply's failure: there is nothing on the device left to try.
    fallback: Option<Arc<dyn super::SynthesisPool>>,
    /// The reply's cancellation flag. A stop sets it, and the request in flight
    /// leaves on its next poll.
    job: Arc<Job>,
}

impl CloudPool {
    pub(super) fn new(
        service: Arc<dyn SpeechService>,
        fallback: Option<Arc<dyn super::SynthesisPool>>,
        job: Arc<Job>,
    ) -> Self {
        Self {
            service,
            fallback,
            job,
        }
    }

    /// The look-ahead width this pool can honour.
    ///
    /// A sentence the service refuses is spoken by the bundle on the worker's
    /// own session, and the bundle is narrower on a phone: one look-ahead
    /// session there, beside the lead. Dispatching a worker the bundle does not
    /// have is a fallback that indexes past its pool and kills the reply, so the
    /// pool is never wider than the engine behind it.
    fn look_ahead_width(&self) -> usize {
        let fallback = self
            .fallback
            .as_ref()
            .map_or(CLOUD_WIDTH, |pool| pool.width().max(1));
        CLOUD_WIDTH.min(fallback)
    }

    fn speak(
        &self,
        text: &str,
        worker: usize,
        speaker: usize,
        lead: bool,
    ) -> SpeechResult<Vec<f32>> {
        let mut pcm = Vec::new();
        for sentence in split_sentences(text) {
            if self.job.cancelled() {
                return Err(CANCELLED.to_string());
            }
            match self.service.speak(&sentence, &self.job.cancel) {
                Ok(clip) => {
                    let resampled = resample(&clip.samples, clip.rate, MODEL_RATE);
                    pcm.extend(level_whole(&resampled));
                }
                // A stop is not a fallback: the sentence was cut, not refused.
                Err(CloudError::Cancelled) => return Err(CANCELLED.to_string()),
                // A plan denial is not a fallback either: read-aloud stops.
                Err(CloudError::UsageDenied) => return Err(USAGE_DENIED.to_string()),
                Err(error) => {
                    let Some(fallback) = self.fallback.as_ref() else {
                        return Err(format!("failed: {}", error.reason()));
                    };
                    // One line per sentence, naming the condition only: the
                    // sentence itself never reaches the log.
                    log::info!(
                        "Read-aloud cloud voice fell back for one sentence: {}",
                        error.reason()
                    );
                    let audio = if lead {
                        fallback.synthesize_lead(&sentence, speaker)
                    } else {
                        fallback.synthesize(worker, &sentence, speaker)
                    };
                    pcm.extend(level_whole(&audio?));
                    if self.job.cancelled() {
                        return Err(CANCELLED.to_string());
                    }
                }
            }
        }
        Ok(pcm)
    }

    /// The first segment streams: every decoded WAV chunk is resampled and
    /// handed through a per-sentence [`Leveler`] to the producer, so the device
    /// starts playing while the rest of the same sentence is still arriving.
    /// Only the look-ahead window is held back before the first chunk is
    /// emitted.
    fn speak_lead_streaming(
        &self,
        text: &str,
        speaker: usize,
        emit: &mut dyn FnMut(Vec<f32>) -> SpeechResult<()>,
    ) -> SpeechResult<()> {
        for sentence in split_sentences(text) {
            if self.job.cancelled() {
                return Err(CANCELLED.to_string());
            }
            let mut emit_error: Option<String> = None;
            let mut sentence_emitted = false;
            let mut resampler: Option<StreamingResampler> = None;
            let mut leveler = Leveler::new();
            let answered = {
                let mut on_audio = |samples: &[f32], rate: u32| -> Result<(), ()> {
                    let pcm = {
                        let resampler = resampler
                            .get_or_insert_with(|| StreamingResampler::new(rate, MODEL_RATE));
                        resampler.push(samples);
                        let mut pcm = Vec::new();
                        resampler.drain_into(&mut pcm);
                        pcm
                    };
                    if pcm.is_empty() {
                        return Ok(());
                    }
                    let mut leveled = Vec::new();
                    leveler.push(&pcm, &mut leveled);
                    if leveled.is_empty() {
                        return Ok(());
                    }
                    match emit(leveled) {
                        Ok(()) => {
                            sentence_emitted = true;
                            Ok(())
                        }
                        Err(error) => {
                            emit_error = Some(error);
                            Err(())
                        }
                    }
                };
                self.service
                    .speak_audio(&sentence, &self.job.cancel, &mut on_audio)
            };
            match answered {
                Ok(_) => {
                    if let Some(resampler) = resampler.as_mut() {
                        let mut pcm = Vec::new();
                        resampler.finish_into(&mut pcm);
                        if !pcm.is_empty() {
                            let mut leveled = Vec::new();
                            leveler.push(&pcm, &mut leveled);
                            if !leveled.is_empty() {
                                sentence_emitted = true;
                                emit(leveled)?;
                            }
                        }
                    }
                    let mut tail = Vec::new();
                    leveler.finish(&mut tail);
                    if !tail.is_empty() {
                        sentence_emitted = true;
                        emit(tail)?;
                    }
                }
                Err(CloudError::Cancelled) => {
                    if let Some(error) = emit_error {
                        return Err(error);
                    }
                    return Err(CANCELLED.to_string());
                }
                Err(CloudError::UsageDenied) => {
                    if let Some(error) = emit_error {
                        return Err(error);
                    }
                    return Err(USAGE_DENIED.to_string());
                }
                Err(error) => {
                    if let Some(error) = emit_error {
                        return Err(error);
                    }
                    if sentence_emitted {
                        // Audio from this sentence already played: repeating it
                        // from the bundle would say its opening words twice.
                        return Err(format!("failed: {}", error.reason()));
                    }
                    let Some(fallback) = self.fallback.as_ref() else {
                        return Err(format!("failed: {}", error.reason()));
                    };
                    log::info!(
                        "Read-aloud cloud voice fell back for one sentence: {}",
                        error.reason()
                    );
                    let audio = level_whole(&fallback.synthesize_lead(&sentence, speaker)?);
                    if !audio.is_empty() {
                        emit(audio)?;
                    }
                    if self.job.cancelled() {
                        return Err(CANCELLED.to_string());
                    }
                }
            }
        }
        Ok(())
    }
}

/// The marker a cancelled pool returns, so the reply wrapper can tell a stop
/// from a failure without reading the service's error.
pub const CANCELLED: &str = "cancelled";

/// The marker a usage-denied pool returns, so read-aloud stops with the plan
/// notice instead of falling back or reporting a generic failure.
pub const USAGE_DENIED: &str = "tts-usage-denied";

impl super::SynthesisPool for CloudPool {
    fn width(&self) -> usize {
        self.look_ahead_width()
    }

    fn synthesize(&self, worker: usize, text: &str, speaker: usize) -> SpeechResult<Vec<f32>> {
        self.speak(text, worker, speaker, false)
    }

    fn synthesize_lead(&self, text: &str, speaker: usize) -> SpeechResult<Vec<f32>> {
        self.speak(text, 0, speaker, true)
    }

    fn synthesize_lead_streaming(
        &self,
        text: &str,
        speaker: usize,
        emit: &mut dyn FnMut(Vec<f32>) -> SpeechResult<()>,
    ) -> SpeechResult<()> {
        self.speak_lead_streaming(text, speaker, emit)
    }

    /// Every sentence here is a network request, so the next one may be sent
    /// as soon as the sentence before it is queued: at most one sentence ahead
    /// of playback, never a queue ahead.
    fn one_sentence_ahead(&self) -> bool {
        true
    }
}

#[cfg(test)]
mod tests {
    use super::super::SynthesisPool;
    use super::*;
    use crate::agent::provider::{resolve_sealed_endpoint as resolve_endpoint, NoSealedService};
    use std::sync::atomic::AtomicU64;
    use std::sync::Mutex;

    /// A pool that answers from a script, standing in for the bundle.
    struct Scripted {
        answer: Box<dyn Fn(&str) -> SpeechResult<Vec<f32>> + Send + Sync>,
    }

    /// A token that is always there, so the request tests do not need auth.
    struct FixedToken;

    #[async_trait::async_trait]
    impl crate::agent::provider::TokenSource for FixedToken {
        async fn bearer(&self) -> Option<String> {
            Some("turn-token".to_string())
        }
    }

    /// One recorded request, as the transport saw it.
    #[derive(Default)]
    struct Sent {
        calls: Mutex<Vec<(String, String, Duration)>>,
        /// Statuses and bodies to answer with, in order.
        replies: Mutex<Vec<(u16, Vec<u8>)>>,
        /// Whether the transport waits for the reply's stop instead of answering.
        blocks: bool,
    }

    impl Transport for Sent {
        fn post(
            &self,
            token: &str,
            body: String,
            timeout: Duration,
            cancel: &AtomicBool,
            on_chunk: &mut dyn FnMut(&[u8]) -> Result<(), ()>,
        ) -> Result<Reply, CloudError> {
            self.calls
                .lock()
                .unwrap()
                .push((token.to_string(), body, timeout));
            if self.blocks {
                while !cancel.load(Ordering::SeqCst) {
                    std::thread::sleep(Duration::from_millis(1));
                }
                return Err(CloudError::Cancelled);
            }
            let mut replies = self.replies.lock().unwrap();
            if replies.is_empty() {
                return Err(CloudError::Unreachable);
            }
            let (status, body) = replies.remove(0);
            if (200..300).contains(&status) && on_chunk(&body).is_err() {
                return Err(CloudError::Cancelled);
            }
            Ok(Reply { status })
        }
    }

    impl Scripted {
        fn replies(
            answer: impl Fn(&str) -> SpeechResult<Vec<f32>> + Send + Sync + 'static,
        ) -> Arc<Self> {
            Arc::new(Self {
                answer: Box::new(answer),
            })
        }
    }

    impl super::super::SynthesisPool for Scripted {
        fn width(&self) -> usize {
            1
        }

        fn synthesize(
            &self,
            _worker: usize,
            text: &str,
            _speaker: usize,
        ) -> SpeechResult<Vec<f32>> {
            (self.answer)(text)
        }

        fn synthesize_lead(&self, text: &str, _speaker: usize) -> SpeechResult<Vec<f32>> {
            (self.answer)(text)
        }
    }

    /// A service that answers from a script and records every sentence.
    struct ScriptedService {
        answers: Mutex<Vec<Result<Clip, CloudError>>>,
        asked: Mutex<Vec<String>>,
        /// Waits for cancellation before answering, to model a request in
        /// flight when a stop arrives.
        blocks: bool,
    }

    /// A bundle of `width` look-ahead sessions. It refuses an index it does
    /// not have, exactly as the real pool does when it indexes its sessions.
    struct Narrow {
        width: usize,
        asked: Mutex<Vec<(usize, String)>>,
    }

    impl Narrow {
        fn new(width: usize) -> Arc<Self> {
            Arc::new(Self {
                width,
                asked: Mutex::new(Vec::new()),
            })
        }

        fn asked(&self) -> Vec<(usize, String)> {
            self.asked.lock().unwrap().clone()
        }
    }

    impl super::super::SynthesisPool for Narrow {
        fn width(&self) -> usize {
            self.width
        }

        fn synthesize(&self, worker: usize, text: &str, _speaker: usize) -> SpeechResult<Vec<f32>> {
            assert!(
                worker < self.width,
                "the bundle has no session {worker}: its pool is {} wide",
                self.width
            );
            self.asked.lock().unwrap().push((worker, text.to_string()));
            Ok(vec![0.5; 8])
        }
    }

    /// A device that takes every segment at once, so a test never waits on
    /// playback to see the next sentence.
    #[derive(Default)]
    struct Sink {
        played: AtomicU64,
    }

    impl super::super::PlaybackSink for Sink {
        fn enqueue(&self, samples: &[f32], _job: &Job) -> SpeechResult<Option<u64>> {
            Ok(Some(
                self.played
                    .fetch_add(samples.len() as u64, Ordering::SeqCst)
                    + samples.len() as u64,
            ))
        }

        fn drain(&self, target: u64, _job: &Job) -> SpeechResult<super::super::PlayOutcome> {
            let played = self.played.load(Ordering::SeqCst);
            self.played.store(played.max(target), Ordering::SeqCst);
            Ok(super::super::PlayOutcome::Played)
        }

        fn played(&self) -> u64 {
            self.played.load(Ordering::SeqCst)
        }
    }

    impl ScriptedService {
        fn replies(answers: Vec<Result<Clip, CloudError>>) -> Arc<Self> {
            Arc::new(Self {
                answers: Mutex::new(answers),
                asked: Mutex::new(Vec::new()),
                blocks: false,
            })
        }

        fn blocking() -> Arc<Self> {
            Arc::new(Self {
                answers: Mutex::new(Vec::new()),
                asked: Mutex::new(Vec::new()),
                blocks: true,
            })
        }

        fn asked(&self) -> Vec<String> {
            self.asked.lock().unwrap().clone()
        }
    }

    impl SpeechService for ScriptedService {
        fn speak(&self, sentence: &str, cancel: &AtomicBool) -> Result<Clip, CloudError> {
            self.asked.lock().unwrap().push(sentence.to_string());
            if self.blocks {
                while !cancel.load(Ordering::SeqCst) {
                    std::thread::sleep(Duration::from_millis(1));
                }
                return Err(CloudError::Cancelled);
            }
            let mut answers = self.answers.lock().unwrap();
            if answers.is_empty() {
                return Err(CloudError::Refused);
            }
            answers.remove(0)
        }
    }

    fn clip(sample: f32) -> Clip {
        Clip {
            samples: vec![sample; 480],
            rate: 24_000,
        }
    }

    fn wav(encoding: u16, bits: u16, channels: u16, rate: u32, data: &[u8]) -> Vec<u8> {
        let mut bytes = Vec::new();
        bytes.extend_from_slice(b"RIFF");
        bytes.extend_from_slice(&(36 + data.len() as u32).to_le_bytes());
        bytes.extend_from_slice(b"WAVE");
        bytes.extend_from_slice(b"fmt ");
        bytes.extend_from_slice(&16u32.to_le_bytes());
        bytes.extend_from_slice(&encoding.to_le_bytes());
        bytes.extend_from_slice(&channels.to_le_bytes());
        bytes.extend_from_slice(&rate.to_le_bytes());
        bytes.extend_from_slice(&(rate * channels as u32 * (bits as u32 / 8)).to_le_bytes());
        bytes.extend_from_slice(&(channels * (bits / 8)).to_le_bytes());
        bytes.extend_from_slice(&bits.to_le_bytes());
        bytes.extend_from_slice(b"data");
        bytes.extend_from_slice(&(data.len() as u32).to_le_bytes());
        bytes.extend_from_slice(data);
        bytes
    }

    fn job() -> Arc<Job> {
        Arc::new(Job::new(1))
    }

    #[test]
    fn one_request_per_sentence() {
        let service = ScriptedService::replies(vec![Ok(clip(0.25)), Ok(clip(0.5))]);
        let pool = CloudPool::new(service.clone(), None, job());
        let pcm = pool.synthesize(0, "One. Two.", 3).unwrap();
        assert_eq!(service.asked(), vec!["One.", "Two."]);
        // Each sentence's samples arrive in order, at the engine's rate, and
        // both land on the same loudness despite arriving at different levels.
        assert_eq!(pcm.len(), 960);
        assert!((pcm[0] - LEVEL_TARGET_RMS).abs() < 1e-4);
        assert!((pcm[480] - LEVEL_TARGET_RMS).abs() < 1e-4);
    }

    #[test]
    fn the_request_body_names_the_model_the_text_and_a_voice() {
        let body = request_body(CLOUD_MODEL, "Read this.", CLOUD_VOICE);
        let parsed: serde_json::Value = serde_json::from_str(&body).unwrap();
        assert_eq!(parsed["model"], "voxtral-tts");
        assert_eq!(parsed["input"], "Read this.");
        // A Voxtral preset voice, pinned by name. `alloy` is an OpenAI voice and
        // does not exist on this service; `vivian` is a Qwen3-TTS voice, so the
        // three must not be swapped.
        assert_eq!(parsed["voice"], "neutral_female");
        assert_eq!(CLOUD_VOICE, "neutral_female");
        assert_ne!(CLOUD_VOICE, "alloy");
        assert_ne!(CLOUD_VOICE, "vivian");
        // The decoder reads a WAV and nothing else: the format is asked for,
        // never left to the route's default.
        assert_eq!(parsed["response_format"], "wav");
    }

    #[test]
    fn sentences_split_at_their_ends_and_never_mid_sentence() {
        assert_eq!(
            split_sentences("One. Two! Three?"),
            vec!["One.", "Two!", "Three?"]
        );
        // A decimal and a dotted version are inside a token, not a sentence end.
        assert_eq!(
            split_sentences("Pi is 3.14 today"),
            vec!["Pi is 3.14 today"]
        );
        // Newlines divide as well, and blanks are not sentences.
        assert_eq!(split_sentences("A\n\nB"), vec!["A", "B"]);
    }

    #[test]
    fn a_sentence_over_the_limit_is_cut_at_a_word() {
        let long = "word ".repeat(600);
        let pieces = split_sentences(&long);
        assert!(pieces.len() > 1);
        for piece in &pieces {
            assert!(piece.chars().count() <= CLOUD_INPUT_MAX);
            assert!(piece.ends_with("word"), "{piece:?}");
        }
        // Every word survives the cut exactly once.
        let rejoined = pieces.join(" ");
        assert_eq!(rejoined.split_whitespace().count(), 600);
    }

    #[test]
    fn every_failure_kind_falls_back_to_the_bundle() {
        for error in [
            CloudError::Unreachable,
            CloudError::Refused,
            CloudError::Unreadable,
            CloudError::SignedOut,
        ] {
            let service = ScriptedService::replies(vec![Err(error), Ok(clip(0.5))]);
            // The fallback produces a distinctive sample, so the test can tell
            // which engine spoke which sentence.
            let fallback =
                Scripted::replies(|text| Ok(vec![if text == "One." { 0.125 } else { 0.75 }]));
            let pool = CloudPool::new(service.clone(), Some(fallback), job());
            let pcm = pool.synthesize(0, "One. Two.", 3).unwrap();
            // The first sentence fell back, the second was spoken by the
            // service: the reply continues rather than failing, and both
            // sentences come out at the same level.
            assert_eq!(pcm.len(), 1 + 480, "{error:?}");
            assert!((pcm[0] - LEVEL_TARGET_RMS).abs() < 1e-4, "{error:?}");
            assert!(
                pcm[1..]
                    .iter()
                    .all(|sample| (*sample - LEVEL_TARGET_RMS).abs() < 1e-4),
                "{error:?}"
            );
            assert_eq!(service.asked(), vec!["One.", "Two."]);
        }
    }

    #[test]
    fn usage_denied_stops_with_plan_code_and_never_falls_back() {
        let service = ScriptedService::replies(vec![Err(CloudError::UsageDenied)]);
        let fallback = Scripted::replies(|_| Err("fallback must not run".to_string()));
        let pool = CloudPool::new(service.clone(), Some(fallback), job());
        assert_eq!(
            pool.synthesize(0, "One. Two.", 3),
            Err(USAGE_DENIED.to_string())
        );
        assert_eq!(service.asked(), vec!["One."]);

        let service = ScriptedService::replies(vec![Ok(clip(0.5)), Err(CloudError::UsageDenied)]);
        let fallback = Scripted::replies(|_| Err("fallback must not run".to_string()));
        let pool = CloudPool::new(service.clone(), Some(fallback), job());
        let mut emitted = Vec::new();
        let result = pool.synthesize_lead_streaming("One. Two.", 3, &mut |pcm| {
            emitted.extend_from_slice(&pcm);
            Ok(())
        });
        assert_eq!(result, Err(USAGE_DENIED.to_string()));
        assert_eq!(service.asked(), vec!["One.", "Two."]);
        assert!(!emitted.is_empty(), "the first sentence had already played");
    }

    #[test]
    fn sealed_codes_map_to_usage_and_auth_categories() {
        for (error, expected) in [
            (
                CoreError::Sealed {
                    code: "usage_denied".to_string(),
                    status: 402,
                },
                CloudError::UsageDenied,
            ),
            (
                CoreError::Sealed {
                    code: "usage_sink_unavailable".to_string(),
                    status: 503,
                },
                CloudError::Unreachable,
            ),
            (
                CoreError::Sealed {
                    code: "entitlement_required".to_string(),
                    status: 402,
                },
                CloudError::SignedOut,
            ),
            (
                CoreError::Sealed {
                    code: "unauthorized".to_string(),
                    status: 401,
                },
                CloudError::SignedOut,
            ),
            (
                CoreError::Sealed {
                    code: "other".to_string(),
                    status: 402,
                },
                CloudError::SignedOut,
            ),
            (
                CoreError::Sealed {
                    code: "other".to_string(),
                    status: 400,
                },
                CloudError::Refused,
            ),
        ] {
            assert_eq!(map_core_error(error.clone()), expected, "{error:?}");
        }
        assert_eq!(map_core_error(CoreError::Cancelled), CloudError::Cancelled);
        assert_eq!(map_core_error(CoreError::Network), CloudError::Unreachable);
    }

    #[test]
    fn both_failing_is_the_replys_failure() {
        let service = ScriptedService::replies(vec![Err(CloudError::Unreachable)]);
        let fallback = Scripted::replies(|_| Err("runtime-missing".to_string()));
        let pool = CloudPool::new(service, Some(fallback), job());
        assert!(pool.synthesize(0, "One.", 3).is_err());
    }

    #[test]
    fn a_stop_cancels_the_request_in_flight() {
        let service = ScriptedService::blocking();
        let shared = job();
        let pool = CloudPool::new(service.clone(), None, Arc::clone(&shared));
        let stopper = Arc::clone(&shared);
        let flag = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(20));
            stopper.cancel.store(true, Ordering::SeqCst);
        });
        let started = Instant::now();
        let outcome = pool.synthesize(0, "One.", 3);
        flag.join().unwrap();
        // The pool leaves with the stop rather than waiting for the service,
        // and it does not fall back to the bundle for a sentence it cut.
        assert_eq!(outcome, Err(CANCELLED.to_string()));
        assert!(started.elapsed() < Duration::from_secs(2));
        assert_eq!(service.asked(), vec!["One."]);
    }

    #[test]
    fn a_wav_is_decoded_in_memory() {
        let data = [0x00, 0x40, 0x00, 0xc0];
        let clip = decode_wav(&wav(1, 16, 1, 24_000, &data)).unwrap();
        assert_eq!(clip.rate, 24_000);
        assert_eq!(clip.samples.len(), 2);
        assert!((clip.samples[0] - 0.5).abs() < 1e-4);
        assert!((clip.samples[1] + 0.5).abs() < 1e-4);
    }

    #[test]
    fn stereo_is_mixed_down_and_float_is_read_as_samples() {
        let mut data = Vec::new();
        for value in [1.0_f32, 0.0, 0.0, 1.0] {
            data.extend_from_slice(&value.to_le_bytes());
        }
        let clip = decode_wav(&wav(3, 32, 2, 24_000, &data)).unwrap();
        assert_eq!(clip.samples, vec![0.5, 0.5]);
    }

    #[test]
    fn audio_that_does_not_parse_is_a_refusal() {
        for bytes in [
            b"not a wav".to_vec(),
            // A header with no data chunk.
            wav(1, 16, 1, 24_000, &[]),
            // An encoding this client cannot read.
            wav(6, 8, 1, 24_000, &[0, 1]),
        ] {
            assert_eq!(decode_wav(&bytes).err(), Some(CloudError::Unreadable));
        }
    }

    #[test]
    fn an_html_answer_is_not_played_and_the_sentence_falls_back() {
        let transport = Arc::new(Sent::default());
        transport.replies.lock().unwrap().push((
            200,
            b"<!doctype html><html><body>gateway timeout</body></html>".to_vec(),
        ));
        let service: Arc<dyn SpeechService> = Arc::new(service_with(Arc::clone(&transport)));
        // A 200 with a page instead of a WAV is not audio: the magic is
        // checked before anything is decoded or queued.
        assert_eq!(
            service.speak("One.", &AtomicBool::new(false)).err(),
            Some(CloudError::Unreadable)
        );
        // And the reply still speaks that sentence, in the bundled voice.
        let fallback = Scripted::replies(|_| Ok(vec![0.25; 8]));
        let pool = CloudPool::new(service, Some(fallback), job());
        let pcm = pool.synthesize(0, "One.", 3).unwrap();
        assert_eq!(pcm.len(), 8, "the page was played instead of the bundle");
        assert!(
            pcm.iter()
                .all(|sample| (*sample - LEVEL_TARGET_RMS).abs() < 1e-4),
            "the fallback was not levelled like a cloud sentence"
        );
    }

    #[test]
    fn the_cloud_voice_writes_nothing_to_disk() {
        // A static check, because the promise is structural: this module has no
        // reason to open a file, and the one way to break it is to add one. The
        // names are assembled so this test's own text is not a match.
        let source = include_str!("cloud.rs");
        for forbidden in [
            ["std", "::fs"].concat(),
            ["File", "::create"].concat(),
            ["Open", "Options"].concat(),
            ["write", "_all"].concat(),
        ] {
            assert!(
                !source.contains(&forbidden),
                "the cloud voice must stay in memory, but the module names {forbidden}"
            );
        }
    }

    fn endpoint() -> crate::agent::provider::SealedEndpoint {
        let dir = tempfile::tempdir().unwrap();
        let pins = Arc::new(crate::agent::trust::TrustPins::new(
            dir.keep().join("pins.json"),
        ));
        pins.import_legacy_pins("https://proxy.example", &[])
            .unwrap();
        pins.mark_legacy_import_complete("https://proxy.example")
            .unwrap();
        resolve_endpoint(
            Some("https://proxy.example/".to_string()),
            || Err("no build value".to_string()),
            pins,
        )
        .unwrap()
    }

    #[test]
    fn the_sealed_endpoint_is_the_named_proxy_with_a_measurement_pin_guard() {
        let endpoint = endpoint();
        assert_eq!(endpoint.proxy_url, "https://proxy.example/");
        assert_eq!(endpoint.proxy_origin, "https://proxy.example");
        let dir = tempfile::tempdir().unwrap();
        let pins = Arc::new(crate::agent::trust::TrustPins::new(
            dir.keep().join("pins.json"),
        ));
        assert_eq!(
            resolve_endpoint(None, || Err("none".to_string()), pins).err(),
            Some(NoSealedService::NoProxy)
        );
    }

    fn service_with<T: Transport + 'static>(transport: Arc<T>) -> CloudService {
        CloudService::new(endpoint(), Arc::new(FixedToken)).with_transport(transport)
    }

    #[test]
    fn one_request_carries_the_sealed_token_and_body_within_budget() {
        let transport = Arc::new(Sent::default());
        transport
            .replies
            .lock()
            .unwrap()
            .push((200, wav(1, 16, 1, 24_000, &[0x00, 0x40])));
        let service = service_with(Arc::clone(&transport));

        let clip = service
            .speak("Read this.", &AtomicBool::new(false))
            .unwrap();
        assert_eq!(clip.rate, 24_000);

        let calls = transport.calls.lock().unwrap();
        assert_eq!(calls.len(), 1);
        let (token, body, timeout) = &calls[0];
        assert_eq!(token, "turn-token");
        let parsed: serde_json::Value = serde_json::from_str(body).unwrap();
        assert_eq!(parsed["model"], CLOUD_MODEL);
        assert_eq!(parsed["input"], "Read this.");
        assert_eq!(parsed["voice"], CLOUD_VOICE);
        // The timeout is what is left of the budget, never more.
        assert!(*timeout <= CLOUD_BUDGET);
    }

    #[test]
    fn a_server_error_is_retried_once_and_a_refusal_is_not() {
        let transport = Arc::new(Sent::default());
        transport.replies.lock().unwrap().extend([
            (503, Vec::new()),
            (200, wav(1, 16, 1, 24_000, &[0x00, 0x40])),
            (400, b"no".to_vec()),
        ]);
        let service = service_with(Arc::clone(&transport));

        assert!(service.speak("One.", &AtomicBool::new(false)).is_ok());
        assert_eq!(transport.calls.lock().unwrap().len(), 2);

        assert_eq!(
            service.speak("Two.", &AtomicBool::new(false)).err(),
            Some(CloudError::Refused)
        );
        // The refusal is not retried, and not guessed at.
        assert_eq!(transport.calls.lock().unwrap().len(), 3);
    }

    #[test]
    fn a_stop_during_the_request_cancels_it_rather_than_reading_it() {
        let transport = Arc::new(Sent {
            blocks: true,
            ..Sent::default()
        });
        let service = service_with(Arc::clone(&transport));
        let cancel = Arc::new(AtomicBool::new(false));
        let flag = Arc::clone(&cancel);
        std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(20));
            flag.store(true, Ordering::SeqCst);
        });
        assert_eq!(
            service.speak("One.", &cancel).err(),
            Some(CloudError::Cancelled)
        );
        assert_eq!(transport.calls.lock().unwrap().len(), 1);
    }

    #[test]
    fn a_call_past_its_budget_is_not_retried() {
        let transport = Arc::new(Sent::default());
        // No reply scripted: every attempt is a network error, which is what a
        // timeout looks like from here.
        let service = service_with(Arc::clone(&transport)).with_budget(Duration::ZERO);

        assert_eq!(
            service.speak("One.", &AtomicBool::new(false)).err(),
            Some(CloudError::Unreachable)
        );
        assert_eq!(transport.calls.lock().unwrap().len(), 0);
    }

    fn sealed_service_with(core: Arc<crate::core_proxy::test_support::MockCore>) -> CloudService {
        let transport = SealedTransport::with_mock(
            endpoint(),
            core,
            crate::core_proxy::test_support::dev_verifier(),
        );
        CloudService::new(endpoint(), Arc::new(FixedToken)).with_transport(Arc::new(transport))
    }

    #[test]
    fn sealed_speech_streams_binary_wav_frames_without_plaintext_headers() {
        let core = Arc::new(crate::core_proxy::test_support::MockCore::new());
        let data = [0x00u8, 0x40, 0x00, 0xc0];
        let bytes = wav(1, 16, 1, 24_000, &data);
        let expected = decode_wav(&bytes).unwrap();
        let chunks = vec![
            bytes[..16].to_vec(),
            bytes[16..37].to_vec(),
            bytes[37..].to_vec(),
        ];
        core.script_head_and_body(200, vec![("content-type", "audio/wav")], chunks);
        let service = sealed_service_with(core.clone());

        let mut streamed = Vec::new();
        let clip = service
            .speak_audio("Read this.", &AtomicBool::new(false), &mut |pcm, rate| {
                assert_eq!(rate, 24_000);
                streamed.extend_from_slice(pcm);
                Ok(())
            })
            .expect("sealed WAV decodes");
        assert_eq!(clip.samples, expected.samples);
        assert_eq!(streamed, expected.samples);

        let calls = core.calls();
        assert_eq!(calls.len(), 1);
        assert_eq!(calls[0].path, "/v1/audio/speech");
        assert_eq!(calls[0].route, "speech");
        assert_eq!(calls[0].token, "turn-token");
        let parsed: serde_json::Value = serde_json::from_slice(&calls[0].body).unwrap();
        assert_eq!(parsed["model"], CLOUD_MODEL);
        assert_eq!(parsed["input"], "Read this.");
        assert_eq!(parsed["voice"], CLOUD_VOICE);
        let legacy_enclave = ["x-tinfoil", "enclave", "url"].join("-");
        let legacy_model = ["x-tinfoil", "model"].join("-");
        assert!(calls[0].headers.iter().all(|(name, _)| {
            !name.eq_ignore_ascii_case(&legacy_enclave)
                && !name.eq_ignore_ascii_case(&legacy_model)
                && !name.eq_ignore_ascii_case("authorization")
        }));
        assert_eq!(core.attestations(), 1);
    }

    #[test]
    fn sealed_speech_non_2xx_and_sealed_errors_map_without_leaking_text() {
        let core = Arc::new(crate::core_proxy::test_support::MockCore::new());
        core.script_head_and_body(
            402,
            vec![("content-type", "application/json")],
            vec![b"{\"error\":\"not entitled\"}".to_vec()],
        );
        let service = sealed_service_with(core.clone());
        assert_eq!(
            service.speak("One.", &AtomicBool::new(false)).err(),
            Some(CloudError::Refused)
        );
        assert_eq!(core.calls().len(), 1, "a refusal is not retried");

        let core = Arc::new(crate::core_proxy::test_support::MockCore::new());
        core.script_sealed_error("unauthorized", 401);
        core.script_sealed_error("unauthorized", 401);
        let service = sealed_service_with(core.clone());
        assert_eq!(
            service.speak("One.", &AtomicBool::new(false)).err(),
            Some(CloudError::SignedOut)
        );
        assert_eq!(core.calls().len(), 2, "one retry inside the budget");
    }

    #[test]
    fn sealed_speech_usage_denied_is_not_retried_and_maps_to_plan_denial() {
        let core = Arc::new(crate::core_proxy::test_support::MockCore::new());
        core.script_sealed_error("usage_denied", 402);
        let service = sealed_service_with(core.clone());
        assert_eq!(
            service.speak("One.", &AtomicBool::new(false)).err(),
            Some(CloudError::UsageDenied)
        );
        assert_eq!(core.calls().len(), 1, "a plan denial is not retried");
    }

    #[test]
    fn sealed_speech_usage_sink_unavailable_is_retried_as_unavailable() {
        let core = Arc::new(crate::core_proxy::test_support::MockCore::new());
        core.script_sealed_error("usage_sink_unavailable", 503);
        core.script_sealed_error("usage_sink_unavailable", 503);
        let service = sealed_service_with(core.clone());
        assert_eq!(
            service.speak("One.", &AtomicBool::new(false)).err(),
            Some(CloudError::Unreachable)
        );
        assert_eq!(core.calls().len(), 2, "one retry inside the budget");
    }

    #[test]
    fn sealed_speech_auth_402_maps_signed_out() {
        let core = Arc::new(crate::core_proxy::test_support::MockCore::new());
        core.script_sealed_error("entitlement_required", 402);
        core.script_sealed_error("entitlement_required", 402);
        let service = sealed_service_with(core.clone());
        assert_eq!(
            service.speak("One.", &AtomicBool::new(false)).err(),
            Some(CloudError::SignedOut)
        );
        assert_eq!(core.calls().len(), 2, "one retry inside the budget");
    }

    #[test]
    fn the_pool_is_never_wider_than_the_bundle_behind_it() {
        let service: Arc<dyn SpeechService> = ScriptedService::replies(Vec::new());
        // A phone's bundle has one look-ahead session; handing a worker index
        // to it that it does not have is a fallback that panics, so the cloud
        // pool narrows to the bundle.
        let narrow_fallback: Arc<dyn SynthesisPool> = Narrow::new(1);
        let narrow = CloudPool::new(Arc::clone(&service), Some(narrow_fallback), job());
        assert_eq!(narrow.width(), 1);
        // A desktop bundle has as many sessions as the service has workers, so
        // the pool keeps its full width there.
        let wide_fallback: Arc<dyn SynthesisPool> = Narrow::new(CLOUD_WIDTH);
        let wide = CloudPool::new(Arc::clone(&service), Some(wide_fallback), job());
        assert_eq!(wide.width(), CLOUD_WIDTH);
        // No bundle at all is the service's own width: a failure is the
        // reply's failure, not a session's.
        let lone = CloudPool::new(service, None, job());
        assert_eq!(lone.width(), CLOUD_WIDTH);
        // One sentence ahead: the next sentence waits for the one before it to
        // be queued, never for it to finish playing.
        assert!(lone.one_sentence_ahead());
    }

    #[test]
    fn two_fallbacks_in_one_reply_neither_panic_nor_park() {
        // Two sentences are refused by the service in one reply, and the
        // bundle behind them is one session wide, as it is on a phone. The
        // reply must carry on in the bundled voice: no session index past the
        // bundle, and no worker left waiting for one.
        let service = ScriptedService::replies(vec![Err(CloudError::Unreachable)]);
        let fallback = Narrow::new(1);
        let job = job();
        let bundle: Arc<dyn SynthesisPool> = fallback.clone();
        let pool = Arc::new(CloudPool::new(service, Some(bundle), Arc::clone(&job)));
        let sink = Arc::new(Sink::default());

        let (sender, receiver) = std::sync::mpsc::channel();
        let runner = {
            let pool = Arc::clone(&pool);
            let job = Arc::clone(&job);
            let sink = Arc::clone(&sink);
            std::thread::spawn(move || {
                let result = super::super::speak_segments(
                    vec!["One.".into(), "Two.".into(), "Three.".into()],
                    &job,
                    pool.as_ref(),
                    super::super::DEFAULT_SPEAKER,
                    sink.as_ref(),
                    |_, _| {},
                );
                let _ = sender.send(result);
            })
        };
        let result = receiver.recv_timeout(Duration::from_secs(5)).unwrap_or_else(|_| {
            panic!("the reply parked: a fallback worker is waiting for a session the bundle does not have")
        });
        runner.join().unwrap();

        assert_eq!(result, Ok(()), "a refused sentence is spoken by the bundle");
        assert_eq!(
            fallback.asked(),
            vec![
                (0, "One.".to_string()),
                (0, "Two.".to_string()),
                (0, "Three.".to_string()),
            ],
            "every fallback ran on a session the bundle has"
        );
    }

    /// A transport that hands the body over in scheduled pieces, naming each
    /// piece so a test can see audio decoded between two deliveries.
    struct Chunked {
        chunks: Mutex<Vec<Vec<u8>>>,
        events: Arc<Mutex<Vec<String>>>,
        cancel: Arc<AtomicBool>,
    }

    impl Transport for Chunked {
        fn post(
            &self,
            _token: &str,
            _body: String,
            _timeout: Duration,
            _cancel: &AtomicBool,
            on_chunk: &mut dyn FnMut(&[u8]) -> Result<(), ()>,
        ) -> Result<Reply, CloudError> {
            let chunks = std::mem::take(&mut *self.chunks.lock().unwrap());
            for (index, chunk) in chunks.into_iter().enumerate() {
                if self.cancel.load(Ordering::SeqCst) {
                    return Err(CloudError::Cancelled);
                }
                self.events.lock().unwrap().push(format!("deliver {index}"));
                if on_chunk(&chunk).is_err() {
                    return Err(CloudError::Cancelled);
                }
            }
            Ok(Reply { status: 200 })
        }
    }

    fn chunked(
        chunks: Vec<Vec<u8>>,
        cancel: Arc<AtomicBool>,
    ) -> (Arc<Chunked>, Arc<Mutex<Vec<String>>>) {
        let events = Arc::new(Mutex::new(Vec::new()));
        (
            Arc::new(Chunked {
                chunks: Mutex::new(chunks),
                events: Arc::clone(&events),
                cancel,
            }),
            events,
        )
    }

    #[test]
    fn a_streamed_wav_decodes_frames_before_the_body_finishes() {
        let samples: [i16; 4] = [1000, -1000, 2000, -2000];
        let mut data = Vec::new();
        for sample in samples {
            data.extend_from_slice(&sample.to_le_bytes());
        }
        let bytes = wav(1, 16, 1, 24_000, &data);
        // Split the 44-byte header twice and leave a bug-prone 3-byte tail
        // on the second chunk: one complete frame plus one byte of the next.
        let chunks = vec![
            bytes[..10].to_vec(),
            bytes[10..30].to_vec(),
            bytes[30..47].to_vec(),
            bytes[47..].to_vec(),
        ];
        let (transport, events) = chunked(chunks, Arc::new(AtomicBool::new(false)));
        let service = service_with(transport);
        let audio_events = Arc::clone(&events);
        let mut emitted = Vec::new();
        let clip = service
            .speak_audio("Read this.", &AtomicBool::new(false), &mut |pcm, rate| {
                audio_events
                    .lock()
                    .unwrap()
                    .push(format!("audio {rate}x{}", pcm.len()));
                emitted.extend_from_slice(pcm);
                Ok(())
            })
            .unwrap();

        let expected = decode_wav(&bytes).unwrap();
        assert_eq!(clip.rate, expected.rate);
        assert_eq!(clip.samples, expected.samples);
        assert_eq!(emitted, expected.samples);
        assert_eq!(
            *events.lock().unwrap(),
            vec![
                "deliver 0",
                "deliver 1",
                "deliver 2",
                "audio 24000x1",
                "deliver 3",
                "audio 24000x3",
            ],
            "the first decoded frame was handed over before the last chunk arrived"
        );
    }

    #[test]
    fn a_whole_body_response_still_decodes_once() {
        let data = [0x00, 0x40, 0x00, 0xc0];
        let bytes = wav(1, 16, 1, 24_000, &data);
        let expected = decode_wav(&bytes).unwrap();
        let (transport, events) = chunked(vec![bytes.clone()], Arc::new(AtomicBool::new(false)));
        let service = service_with(transport);
        let audio_events = Arc::clone(&events);
        let mut chunks = 0usize;
        let clip = service
            .speak_audio("Read this.", &AtomicBool::new(false), &mut |pcm, rate| {
                chunks += 1;
                audio_events
                    .lock()
                    .unwrap()
                    .push(format!("audio {rate}x{}", pcm.len()));
                assert_eq!(pcm, expected.samples.as_slice());
                Ok(())
            })
            .unwrap();
        assert_eq!(clip.samples, expected.samples);
        assert_eq!(chunks, 1);
        assert_eq!(
            *events.lock().unwrap(),
            vec!["deliver 0", "audio 24000x2"],
            "a body arriving whole is decoded in one piece"
        );
    }

    #[test]
    fn a_stop_mid_stream_ends_delivery_after_the_queued_chunk() {
        let mut data = Vec::new();
        for sample in [100i16, 200, 300, 400] {
            data.extend_from_slice(&sample.to_le_bytes());
        }
        let bytes = wav(1, 16, 1, 24_000, &data);
        let cancel = Arc::new(AtomicBool::new(false));
        let chunks = vec![bytes[..48].to_vec(), bytes[48..].to_vec()];
        let (transport, events) = chunked(chunks, Arc::clone(&cancel));
        let service = service_with(transport);
        let audio_events = Arc::clone(&events);
        let cancel_from_callback = Arc::clone(&cancel);
        let result = service.speak_audio("Read this.", &cancel, &mut |pcm, rate| {
            audio_events
                .lock()
                .unwrap()
                .push(format!("audio {rate}x{}", pcm.len()));
            cancel_from_callback.store(true, Ordering::SeqCst);
            Ok(())
        });
        assert_eq!(result.err(), Some(CloudError::Cancelled));
        assert_eq!(
            *events.lock().unwrap(),
            vec!["deliver 0", "audio 24000x2"],
            "the stop closed the stream before the second chunk was read"
        );
    }

    #[test]
    fn cloud_streaming_resampling_matches_the_whole_buffer_at_44_1_and_48_khz() {
        for rate in [44_100u32, 48_000] {
            let mut data = Vec::new();
            for index in 0..20_000_i32 {
                let sample = (((index as f32) * 0.13).sin() * 20_000.0) as i16;
                data.extend_from_slice(&sample.to_le_bytes());
            }
            let bytes = wav(1, 16, 1, rate, &data);
            let chunks: Vec<Vec<u8>> = bytes.chunks(173).map(<[u8]>::to_vec).collect();
            let (transport, _events) = chunked(chunks, Arc::new(AtomicBool::new(false)));
            let service = service_with(transport);
            let pool = CloudPool::new(Arc::new(service), None, job());
            let mut emitted = Vec::new();
            let mut emissions = 0usize;
            pool.speak_lead_streaming("One.", 0, &mut |pcm| {
                emissions += 1;
                emitted.extend_from_slice(&pcm);
                Ok(())
            })
            .unwrap();

            let clip = decode_wav(&bytes).unwrap();
            let expected = level_whole(&resample(&clip.samples, clip.rate, MODEL_RATE));
            assert!(
                emissions > 1,
                "the body arrived in many pieces at {rate} Hz"
            );
            assert_eq!(
                emitted.len(),
                expected.len(),
                "chunked resampling at {rate} Hz lost or shifted frames"
            );
            let streamed_rms = rms(&emitted);
            let buffered_rms = rms(&expected);
            let tolerance = LEVEL_TARGET_RMS * 0.08;
            assert!(
                (streamed_rms - buffered_rms).abs() <= tolerance,
                "chunked resampling at {rate} Hz changed the level: streamed {streamed_rms}, buffered {buffered_rms}"
            );
            assert!(
                (streamed_rms - LEVEL_TARGET_RMS).abs() <= LEVEL_TARGET_RMS * 0.12,
                "chunked resampling at {rate} Hz missed the target: {streamed_rms}"
            );
        }
    }

    fn sine(level: f32, len: usize) -> Vec<f32> {
        (0..len)
            .map(|index| (index as f32 * 0.09).sin() * level)
            .collect()
    }

    fn rms(samples: &[f32]) -> f32 {
        (samples
            .iter()
            .map(|sample| (*sample as f64) * (*sample as f64))
            .sum::<f64>()
            / samples.len() as f64)
            .sqrt() as f32
    }

    #[test]
    fn sentences_at_different_levels_come_out_within_a_decibel_and_never_clip() {
        // Each case is a spoken-body range that must land at the target. The
        // leading silence and soft onsets are real TTS shapes: they must not
        // decide the gain, and a soft onset must not push the body into the
        // knee. The body ranges are measured, not the whole clip, because the
        // leading frames are silence or a much quieter onset.
        let body = 12_000usize;
        let mut levels = Vec::new();
        for (name, source, start) in [
            (
                "leading silence",
                [vec![0.0; 2_880], sine(0.5, body)].concat(),
                2_880,
            ),
            (
                "soft onset then loud body",
                [sine(0.01, 2_880), sine(0.5, body)].concat(),
                2_880,
            ),
            ("quiet body", sine(0.02, body), 0),
            ("medium body", sine(0.25, body), 0),
            ("loud body", sine(0.9, body), 0),
        ] {
            let leveled = level_whole(&source);
            assert_eq!(leveled.len(), source.len());
            assert!(
                leveled
                    .iter()
                    .all(|sample| sample.is_finite() && sample.abs() < 1.0),
                "{name} clipped"
            );
            let spoken = &leveled[start..start + body];
            assert!(
                spoken.iter().all(|sample| sample.abs() < LEVEL_KNEE),
                "{name} was pushed into the shaper: peak {}",
                spoken
                    .iter()
                    .fold(0.0_f32, |peak, sample| peak.max(sample.abs()))
            );
            let loudness = rms(spoken);
            let tolerance = LEVEL_TARGET_RMS * 0.12;
            assert!(
                (loudness - LEVEL_TARGET_RMS).abs() <= tolerance,
                "{name} body came out at {loudness}, expected {LEVEL_TARGET_RMS} ± {tolerance}"
            );
            levels.push(loudness);
        }
        let quietest = levels.iter().cloned().fold(f32::MAX, f32::min);
        let loudest = levels.iter().cloned().fold(0.0_f32, f32::max);
        assert!(
            loudest / quietest < 1.13,
            "the sentences differ by more than 1 dB: {levels:?}"
        );
    }

    #[test]
    fn a_soft_onset_does_not_drive_the_loud_body_into_the_shaper() {
        let onset = sine(0.01, 2_880);
        let body = sine(0.5, 12_000);
        let source = [onset.clone(), body.clone()].concat();
        let leveled = level_whole(&source);
        let spoken = &leveled[onset.len()..];
        let peak = spoken
            .iter()
            .fold(0.0_f32, |peak, sample| peak.max(sample.abs()));
        assert!(
            peak < LEVEL_KNEE,
            "the soft onset drove the body into the shaper: peak {peak}"
        );
        let loudness = rms(spoken);
        let tolerance = LEVEL_TARGET_RMS * 0.12;
        assert!(
            (loudness - LEVEL_TARGET_RMS).abs() <= tolerance,
            "body came out at {loudness}, expected {LEVEL_TARGET_RMS} ± {tolerance}"
        );
    }

    #[test]
    fn silence_stays_silent_and_odd_lengths_do_not_panic_or_clip() {
        assert!(level_whole(&[0.0; 4_321])
            .iter()
            .all(|sample| *sample == 0.0));
        let single = level_whole(&[0.5]);
        assert_eq!(single.len(), 1);
        assert!(single[0].is_finite() && single[0].abs() < LEVEL_KNEE);
        assert!(
            (single[0].abs() - LEVEL_TARGET_RMS).abs() < 0.01,
            "a single sample came out at {}",
            single[0]
        );
        for len in [1usize, 7, 239, 241, 4_799, 4_801, 10_003] {
            let mut source = vec![0.0; 1_000];
            source.extend(sine(0.4, len));
            let leveled = level_whole(&source);
            assert_eq!(leveled.len(), source.len());
            assert!(
                leveled
                    .iter()
                    .all(|sample| sample.is_finite() && sample.abs() < 1.0),
                "length {len} clipped"
            );
        }
    }

    #[test]
    fn a_loud_spike_in_the_look_ahead_is_measured_before_it_is_emitted() {
        let body = sine(0.08, 12_000);
        let mut leveler = Leveler::new();
        let mut leveled = Vec::new();
        leveler.push(&body, &mut leveled);
        let settled = leveled.clone();
        // A single near-full-scale sample arrives after steady speech. The
        // look-ahead sees it before its frame is emitted, so it is attenuated
        // to the target instead of driving the limiter.
        leveler.push(&[0.99], &mut leveled);
        leveler.finish(&mut leveled);
        assert_eq!(leveled.len(), body.len() + 1);
        assert_eq!(&leveled[..settled.len()], settled.as_slice());
        let peak = leveled
            .iter()
            .fold(0.0_f32, |peak, sample| peak.max(sample.abs()));
        assert!(
            peak < LEVEL_KNEE,
            "the spike pushed the output to {peak}, at the limiter knee {LEVEL_KNEE}"
        );
        assert!(peak < 1.0, "peak {peak} clipped");
        let spike = leveled.last().copied().unwrap_or(0.0).abs();
        assert!(
            (spike - LEVEL_TARGET_RMS).abs() <= LEVEL_TARGET_RMS * 0.12,
            "the spike came out at {spike}, not near the target"
        );
        assert!(
            settled.iter().all(|sample| sample.abs() < LEVEL_KNEE),
            "the settled body was pushed into the shaper"
        );
    }

    #[test]
    fn silence_and_steady_speech_stream_at_the_buffered_level_at_every_chunk_size() {
        for chunk in [1usize, 256, 1_000, 4_800, 8_000] {
            let silence = vec![0.0; 4_321];
            let mut leveler = Leveler::new();
            let mut streamed = Vec::new();
            for piece in silence.chunks(chunk) {
                leveler.push(piece, &mut streamed);
            }
            leveler.finish(&mut streamed);
            assert_eq!(streamed.len(), silence.len());
            assert!(
                streamed.iter().all(|sample| *sample == 0.0),
                "silence was made audible at chunk {chunk}"
            );

            for level in [0.02f32, 0.25, 0.9] {
                let samples = sine(level, 20_000);
                let buffered = level_whole(&samples);
                let buffered_rms = rms(&buffered);
                let mut leveler = Leveler::new();
                let mut streamed = Vec::new();
                for piece in samples.chunks(chunk) {
                    leveler.push(piece, &mut streamed);
                }
                leveler.finish(&mut streamed);
                assert_eq!(streamed.len(), samples.len());
                let streamed_rms = rms(&streamed);
                let tolerance = LEVEL_TARGET_RMS * 0.08;
                assert!(
                    (streamed_rms - buffered_rms).abs() <= tolerance,
                    "steady {level} chunk {chunk}: streamed {streamed_rms} vs buffered {buffered_rms}"
                );
                assert!(
                    (streamed_rms - LEVEL_TARGET_RMS).abs() <= LEVEL_TARGET_RMS * 0.12,
                    "steady {level} chunk {chunk}: streamed {streamed_rms} missed target"
                );
                assert!(
                    streamed
                        .iter()
                        .all(|sample| sample.is_finite() && sample.abs() < LEVEL_KNEE * 0.5),
                    "steady {level} chunk {chunk} came near the limiter knee"
                );
            }

            let silence_len = 2_880;
            let samples = [vec![0.0; silence_len], sine(0.5, 12_000)].concat();
            let buffered = level_whole(&samples);
            let mut leveler = Leveler::new();
            let mut streamed = Vec::new();
            for piece in samples.chunks(chunk) {
                leveler.push(piece, &mut streamed);
            }
            leveler.finish(&mut streamed);
            let spoken = &streamed[silence_len..];
            let peak = spoken
                .iter()
                .fold(0.0_f32, |peak, sample| peak.max(sample.abs()));
            let streamed_body = rms(spoken);
            let buffered_body = rms(&buffered[silence_len..]);
            assert!(
                peak < LEVEL_KNEE * 0.5,
                "leading silence chunk {chunk}: body peak {peak} came near the knee"
            );
            assert!(
                (streamed_body - buffered_body).abs() <= LEVEL_TARGET_RMS * 0.08,
                "leading silence chunk {chunk}: streamed {streamed_body} vs buffered {buffered_body}"
            );
            assert!(
                (streamed_body - LEVEL_TARGET_RMS).abs() <= LEVEL_TARGET_RMS * 0.12,
                "leading silence chunk {chunk}: body {streamed_body} missed target"
            );
            assert!(spoken
                .iter()
                .all(|sample| sample.is_finite() && sample.abs() < 1.0));
        }
    }

    #[test]
    fn the_streamed_lead_path_matches_the_buffered_path_at_every_chunk_size() {
        // Leading silence and a soft onset before the loud body: the streamed
        // sentence must converge to the same level as the buffered one, not
        // freeze the gain on silence or the onset.
        let onset = sine(0.01, 2_880);
        let body = sine(0.5, 20_000);
        let samples = [vec![0.0; 1_440], onset.clone(), body.clone()].concat();
        let body_start = 1_440 + onset.len();
        let buffered = level_whole(&samples);
        let buffered_body = rms(&buffered[body_start..]);
        let tolerance = LEVEL_TARGET_RMS * 0.08;
        for chunk in [256usize, 1_000, 2_880, 8_000] {
            let mut leveler = Leveler::new();
            let mut streamed = Vec::new();
            for piece in samples.chunks(chunk) {
                leveler.push(piece, &mut streamed);
            }
            leveler.finish(&mut streamed);
            assert_eq!(
                streamed.len(),
                samples.len(),
                "chunk size {chunk} changed the frame count"
            );
            assert!(
                streamed
                    .iter()
                    .all(|sample| sample.is_finite() && sample.abs() < 1.0),
                "chunk size {chunk} clipped"
            );
            let streamed_body = rms(&streamed[body_start..]);
            assert!(
                (streamed_body - LEVEL_TARGET_RMS).abs() <= tolerance,
                "chunk size {chunk} streamed body came out at {streamed_body}"
            );
            assert!(
                (streamed_body - buffered_body).abs() <= tolerance,
                "chunk size {chunk} streamed {streamed_body} vs buffered {buffered_body}"
            );
        }
    }

    #[test]
    fn a_sustained_soft_onset_never_sets_the_settled_gain_for_the_loud_body() {
        // A soft onset longer than any opening window (300 ms, 500 ms, 1 s)
        // followed by a loud body: the body's own frames must be measured
        // before they are emitted, so the streamed body stays at the target
        // and well below the knee, matching the buffered sentence.
        let body = sine(0.5, 12_000);
        let tolerance = LEVEL_TARGET_RMS * 0.08;
        for onset_ms in [300usize, 500, 1_000] {
            let onset_len = MODEL_RATE as usize * onset_ms / 1_000;
            let samples = [sine(0.01, onset_len), body.clone()].concat();
            let buffered = level_whole(&samples);
            let buffered_body = rms(&buffered[onset_len..]);
            for chunk in [256usize, 1_000, 4_800] {
                let mut leveler = Leveler::new();
                let mut streamed = Vec::new();
                for piece in samples.chunks(chunk) {
                    leveler.push(piece, &mut streamed);
                }
                leveler.finish(&mut streamed);
                assert_eq!(streamed.len(), samples.len());
                let spoken = &streamed[onset_len..];
                let peak = spoken
                    .iter()
                    .fold(0.0_f32, |peak, sample| peak.max(sample.abs()));
                let streamed_body = rms(spoken);
                assert!(
                    peak < LEVEL_KNEE * 0.5,
                    "onset {onset_ms} ms chunk {chunk}: loud body peak {peak} came near the knee"
                );
                assert!(
                    (streamed_body - LEVEL_TARGET_RMS).abs() <= tolerance,
                    "onset {onset_ms} ms chunk {chunk}: streamed body {streamed_body} missed target"
                );
                assert!(
                    (streamed_body - buffered_body).abs() <= tolerance,
                    "onset {onset_ms} ms chunk {chunk}: streamed {streamed_body} vs buffered {buffered_body}"
                );
            }
        }
    }

    #[test]
    fn a_wav_stream_clears_and_ignores_bytes_after_its_data_chunk() {
        let mut data = Vec::new();
        for sample in [100i16, 200, 300, 400] {
            data.extend_from_slice(&sample.to_le_bytes());
        }
        let bytes = wav(1, 16, 1, 24_000, &data);
        let mut decoder = WavStream::new();
        let mut emitted = Vec::new();
        decoder
            .push(&bytes, &mut |pcm, _rate| {
                emitted.extend_from_slice(pcm);
                Ok(())
            })
            .unwrap();
        assert!(matches!(decoder.state, WavState::Done));
        assert!(decoder.buffer.is_empty());
        let capacity = decoder.buffer.capacity();
        for _ in 0..16 {
            decoder
                .push(&[0xAA; 4_096], &mut |_pcm, _rate| Ok(()))
                .unwrap();
            assert!(decoder.buffer.is_empty(), "trailing bytes were buffered");
            assert!(
                decoder.buffer.capacity() <= capacity,
                "trailing bytes grew the buffer from {capacity} to {}",
                decoder.buffer.capacity()
            );
        }
        assert_eq!(emitted.len(), 4);

        // A declared data tail shorter than one frame also ends the stream and
        // clears whatever followed it in the same network chunk.
        let mut short = wav(1, 16, 1, 24_000, &[0u8; 5]);
        short.extend_from_slice(&[0xBB; 4_096]);
        let mut decoder = WavStream::new();
        let mut frames = 0usize;
        decoder
            .push(&short, &mut |pcm, _rate| {
                frames += pcm.len();
                Ok(())
            })
            .unwrap();
        assert!(matches!(decoder.state, WavState::Done));
        assert!(decoder.buffer.is_empty());
        assert_eq!(frames, 2);
    }

    #[test]
    fn a_truncated_data_chunk_is_not_a_successful_finish() {
        let data = [0u8; 8];
        let mut bytes = wav(1, 16, 1, 24_000, &data);
        bytes.truncate(44 + 6);
        let mut decoder = WavStream::new();
        let mut frames = 0usize;
        decoder
            .push(&bytes, &mut |pcm, _rate| {
                frames += pcm.len();
                Ok(())
            })
            .unwrap();
        assert_eq!(frames, 3);
        assert_eq!(decoder.finish(), Err(CloudError::Unreadable));
    }

    #[test]
    fn a_stop_after_a_chunk_stops_the_sealed_transport() {
        let mut data = Vec::new();
        for sample in [100i16, 200, 300, 400] {
            data.extend_from_slice(&sample.to_le_bytes());
        }
        let bytes = wav(1, 16, 1, 24_000, &data);
        let core = Arc::new(crate::core_proxy::test_support::MockCore::new());
        core.script_head_and_body(
            200,
            vec![("content-type", "audio/wav")],
            vec![bytes[..48].to_vec(), bytes[48..].to_vec()],
        );
        let service = sealed_service_with(core);
        let cancel = AtomicBool::new(false);
        let mut chunks = 0usize;
        let result = service.speak_audio("Read this.", &cancel, &mut |_pcm, _rate| {
            chunks += 1;
            cancel.store(true, Ordering::SeqCst);
            Ok(())
        });
        assert_eq!(result.err(), Some(CloudError::Cancelled));
        assert_eq!(
            chunks, 1,
            "the next decrypted frame must not reach the callback after the stop flag is set"
        );
    }
}
