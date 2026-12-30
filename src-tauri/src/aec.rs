//! Echo cancellation for the interruptible voice path.
//!
//! While the assistant speaks, the microphone stays open so the user can cut in.
//! The microphone also hears the speakers, which would otherwise look like the
//! user talking. This module subtracts the app's own playback — the render
//! reference tapped in [`crate::tts`] — from what the microphone hears, using
//! AEC3 through [`sonora_aec3`] (BSD-3-Clause, pure Rust, no native build step).
//!
//! # Geometry
//!
//! AEC3 runs at 16 kHz on 64-sample blocks. Both numbers are the library's, not
//! a choice: [`Block`] is fixed at 64 samples and [`BlockProcessor`] only accepts
//! 16, 32 or 48 kHz. Sixteen kilohertz is also what the decoder wants, so the
//! capture that passes through here needs no second resample later.
//!
//! A block is 4 ms, which is the granularity of the canceller's adaption and of
//! the gate that reads its output. The adaptive filter is pinned at
//! [`TAIL_BLOCKS`] blocks — 52 ms — rather than inherited from whatever the
//! library's default becomes; the bulk delay between the speakers and the
//! microphone is found by AEC3's own delay estimator, which looks back through
//! the render buffer rather than through the filter. Twenty milliseconds of tail
//! is not enough for a room, and a second is not needed for a desk: at 52 ms the
//! filter covers the reverberation of a small speaker on a laptop and stays cheap
//! enough to run on the capture thread.
//!
//! # Sample range
//!
//! AEC3 works on the int16 domain: its power thresholds are written for samples
//! around ±32768, and a signal at ±1 reads as silence to its render detector. The
//! wrapper therefore scales up on the way in and down on the way out, so callers
//! keep the `f32` in `[-1, 1]` the rest of the audio path uses.
//!
//! # Rates
//!
//! A device can record at any rate. Capture and render are each resampled into
//! [`RATE`] with [`crate::tts::resample`], the weighted box-average the playback
//! path already uses, so there is one resampling rule in the voice code rather
//! than two. The canceller never sees a device rate.
//!
//! # Bypass
//!
//! [`EchoCanceller::bypass`] resamples and returns the capture untouched. It is
//! what the gate loop runs with when nothing is playing: there is no echo to
//! remove, so there is no filter to run and no state to keep warm.
//!
//! # Adaptive phone gate invariant
//!
//! Echo residual scales with the app's playback, while near-end speech adds
//! residual the render reference does not explain. [`AdaptiveEchoGate`] keeps a
//! render-normalised echo baseline that starts at
//! [`ECHO_BASELINE_RATIO_FLOOR`] on the first active-reference tick of a reply
//! and is never raised by a frame, so a talk-over cannot absorb the threshold
//! that must cut it. From tick zero of a reply:
//!
//! - echo-only residual staying within `baseline_ratio * render_rms` (including
//!   playback-coupled amplitude growth in any render shape) is below
//!   `DOUBLE_TALK_MULTIPLE * baseline_ratio * render_rms` and can never hold the
//!   gate;
//! - a talk-over clears that threshold at any point in the reply, holds for
//!   [`BARGE_IN_HOLD_MS`], and cuts on the next tick while its audio remains in
//!   the kept clean buffer.
//!
//! When the render reference is silent, the absolute [`RESIDUAL_FLOOR`] is the
//! fallback. Reset clears both the baseline and the hold, so state cannot cross
//! replies or turns.

pub use crate::sample_tap::SampleTap;

use sonora_aec3::block::Block;
use sonora_aec3::block_processor::BlockProcessor;
use sonora_aec3::common::num_bands_for_rate;
use sonora_aec3::config::EchoCanceller3Config;

use crate::tts::StreamingResampler;

/// The rate the canceller runs at, and the rate of everything it returns.
pub const RATE: u32 = 16_000;

/// AEC3's processing block, in samples at [`RATE`].
pub const BLOCK: usize = sonora_aec3::common::BLOCK_SIZE;

/// AEC3's samples are int16-scaled floats; ours are unit-scaled.
const INT16: f32 = 32_768.0;

/// Echo tail the adaptive filter models, in 4 ms blocks.
///
/// Pinned here rather than taken from the library's default, so a dependency
/// bump cannot quietly change the tail while this module still documents 52 ms.
pub const TAIL_BLOCKS: usize = 13;

/// The largest device rate this wrapper will accept. Anything above it is a
/// device describing itself wrongly, not a sample rate to resample.
const MAX_DEVICE_RATE: u32 = 768_000;

/// Why echo cancellation could not be set up. The message is for the log; the
/// caller turns it into the `aec-init-failed` reason.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AecError {
    /// A device reported a rate the resampler cannot work with.
    UnsupportedRate(u32),
}

impl std::fmt::Display for AecError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::UnsupportedRate(rate) => {
                write!(formatter, "no usable sample rate ({rate} Hz)")
            }
        }
    }
}

/// What the capture loop should do with one frame while the assistant speaks.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CaptureAction {
    /// Drop the frame: either nobody is talking, or what the microphone heard is
    /// the app's own voice leaking past the canceller.
    Ignore,
    /// Keep the frame as the beginning of the user's turn, but do not cut the
    /// reply yet.
    Listen,
    /// The user is talking over the reply: stop it and hand the turn over.
    BargeIn,
}

/// How long near-end talk must last before it cuts the reply.
///
/// A cough, a door, or a chair is shorter; a word is not. The value is empirical:
/// it was not derived from a measured device round trip, and it is not a
/// sensitivity setting. Leaks that matter are kept out by the adaptive
/// render-normalised echo guard and baseline below, not by this number, so a
/// long output buffer cannot make a leak start the count.
pub const BARGE_IN_HOLD_MS: u32 = 120;

/// Post-cancellation RMS below which a frame is the app's own voice, not the
/// user.
///
/// Measured on synthetic double talk (see the tests below): AEC3 leaves about
/// 45 dB less echo than it was given, and near-end speech about 7 dB quieter
/// than it arrived. That puts ordinary speech above this line and the residue
/// well below it. It is a starting value for real hardware, not a law.
///
/// The two failure directions are not symmetric:
///
/// - too high, and a user who cannot get above it can never interrupt. Nothing
///   is logged by the gate itself and no event fires; the reply simply plays on.
///   The interruptible session therefore counts its gate decisions and logs them
///   when the reply ends, so a floor set too high is visible as zero decisions
///   over a long reply.
/// - too low, and the assistant's own voice that the canceller misses will cross
///   it; the hold means it has to do so for 120 ms, and the reply is cut with a
///   barge-in event the user did not ask for.
pub const RESIDUAL_FLOOR: f32 = 0.004;

/// What the capture loop should do with one frame while the assistant speaks.
///
/// `residual_energy` is post-AEC near-end energy, `render_active` says whether
/// the client is playing, `speech` is the VAD verdict, and `held_ms` how long
/// the current near-end talk has lasted.
pub fn capture_action(
    residual_energy: f32,
    render_active: bool,
    speech: bool,
    held_ms: u32,
) -> CaptureAction {
    if !render_active {
        // Nothing is playing, so nothing can be mistaken for the user. This is
        // the same verdict the gate reaches when there is no playback device at
        // all.
        return if speech {
            CaptureAction::Listen
        } else {
            CaptureAction::Ignore
        };
    }
    if !speech {
        return CaptureAction::Ignore;
    }
    if residual_energy < RESIDUAL_FLOOR {
        // The VAD heard something, but it is no louder than what the canceller
        // fails to remove: the assistant's own voice, arriving through the
        // microphone.
        return CaptureAction::Ignore;
    }
    if held_ms > BARGE_IN_HOLD_MS {
        CaptureAction::BargeIn
    } else {
        CaptureAction::Listen
    }
}

/// The gate's memory between frames: how long the current near-end talk has
/// lasted.
///
/// Split from [`capture_action`] so the hold is counted in one place rather than
/// in the capture loop, where a missed reset would leave barge-in permanently
/// armed.
#[derive(Debug, Default)]
pub struct GateHold {
    held_ms: u32,
}

impl GateHold {
    pub fn new() -> Self {
        Self::default()
    }

    /// How long the current talk has lasted, including this frame.
    #[cfg(test)]
    pub fn held_ms(&self) -> u32 {
        self.held_ms
    }

    /// Counts this frame and returns what the loop should do with it.
    pub fn next(
        &mut self,
        residual_energy: f32,
        render_active: bool,
        speech: bool,
        tick_ms: u32,
    ) -> CaptureAction {
        // Talk is near-end activity that clears the floor. Everything else ends
        // the count, so two coughs a second apart do not add up to a barge-in.
        if render_active && speech && residual_energy >= RESIDUAL_FLOOR {
            self.held_ms = self.held_ms.saturating_add(tick_ms);
        } else {
            self.held_ms = 0;
        }
        capture_action(residual_energy, render_active, speech, self.held_ms)
    }
}

/// Render-reference RMS below which a tick is treated as playback silence and
/// the gate falls back to the absolute residual floor.
pub const ECHO_RENDER_FLOOR: f32 = 0.001;

/// Starting render-normalised echo-coupling guard for a reply.
///
/// The measured handset echo band corresponds to residual/render ratios up to
/// about 0.0636 in the synthetic traces. The guard 0.064 sits just above that
/// band, so echo-only residual is below
/// `DOUBLE_TALK_MULTIPLE * ECHO_BASELINE_RATIO_FLOOR` from the first tick of a
/// reply. No frame ever raises this guard, so a talk-over onset cannot be
/// absorbed as echo before the hold completes; these are starting values for
/// real handset measurement.
pub const ECHO_BASELINE_RATIO_FLOOR: f32 = 0.064;

/// How far a talk-over's residual must clear the echo baseline to count as
/// double talk.
///
/// Echo residual scales with the playback reference, while near-end speech adds
/// residual the reference does not explain. Requiring 1.5x the learned
/// residual/render ratio keeps echo in the measured handset band (including
/// growth such as 0.0535 to 0.0636, about 1.19x) below the gate while a voice
/// such as 0.10 over the baseline can still hold the gate for
/// [`BARGE_IN_HOLD_MS`]. Candidate frames never feed the baseline, so a loud
/// syllable cannot absorb a following quieter voice. These are starting values
/// for real handset measurement.
pub const DOUBLE_TALK_MULTIPLE: f32 = 1.5;

/// The adaptive double-talk decision for one frame.
///
/// Like [`capture_action`], this is pure: `held_ms` is counted by the caller and
/// `echo_ratio` is the render-normalised echo-coupling guard before this frame.
/// When the render reference is silent (`render_rms < ECHO_RENDER_FLOOR`), only
/// the absolute [`RESIDUAL_FLOOR`] applies; otherwise a residual below
/// `DOUBLE_TALK_MULTIPLE * echo_ratio * render_rms` is the app's own voice.
pub fn double_talk_action(
    residual_rms: f32,
    render_rms: f32,
    echo_ratio: f32,
    render_active: bool,
    speech: bool,
    held_ms: u32,
) -> CaptureAction {
    if !render_active {
        return if speech {
            CaptureAction::Listen
        } else {
            CaptureAction::Ignore
        };
    }
    if !speech {
        return CaptureAction::Ignore;
    }
    if residual_rms < RESIDUAL_FLOOR {
        return CaptureAction::Ignore;
    }
    if render_rms >= ECHO_RENDER_FLOOR
        && residual_rms < DOUBLE_TALK_MULTIPLE * echo_ratio * render_rms
    {
        return CaptureAction::Ignore;
    }
    if held_ms > BARGE_IN_HOLD_MS {
        CaptureAction::BargeIn
    } else {
        CaptureAction::Listen
    }
}

/// The adaptive phone barge-in gate.
///
/// `baseline_ratio` is the render-normalised echo coupling guard. It starts at
/// [`ECHO_BASELINE_RATIO_FLOOR`] on the first active-reference tick of a reply
/// and no frame ever raises it; speech and candidate frames are excluded from
/// learning by construction. The baseline is thus frozen against talk-over from
/// tick zero of the reply, and a reset discards it and the hold.
///
/// Invariant from the first tick of a reply: echo-only residual that stays
/// within `baseline_ratio * render_rms` (including playback-coupled amplitude
/// growth in any render shape) is below
/// `DOUBLE_TALK_MULTIPLE * baseline_ratio * render_rms` and can never hold the
/// gate. A talk-over adds residual the reference does not explain, clears that
/// threshold at any point in the reply (the first tick included), and stays
/// there for [`BARGE_IN_HOLD_MS`]; it cuts on the next tick and keeps its words.
/// Split from [`double_talk_action`] so the decision itself stays pure.
#[derive(Debug)]
pub struct AdaptiveEchoGate {
    baseline_ratio: f32,
    held_ms: u32,
}

impl AdaptiveEchoGate {
    pub fn new() -> Self {
        Self {
            baseline_ratio: 0.0,
            held_ms: 0,
        }
    }

    pub fn reset(&mut self) {
        self.baseline_ratio = 0.0;
        self.held_ms = 0;
    }

    /// How long the current talk has lasted, for tests.
    #[cfg(test)]
    pub fn held_ms(&self) -> u32 {
        self.held_ms
    }

    /// The learned residual-to-render ratio, for reset tests.
    #[cfg(test)]
    pub fn baseline_ratio(&self) -> f32 {
        self.baseline_ratio
    }

    /// Decides one frame and returns the capture loop's action.
    pub fn next(
        &mut self,
        residual_rms: f32,
        render_rms: f32,
        render_active: bool,
        speech: bool,
        tick_ms: u32,
    ) -> CaptureAction {
        if !render_active {
            self.held_ms = 0;
            return double_talk_action(
                residual_rms,
                render_rms,
                self.baseline_ratio,
                false,
                speech,
                0,
            );
        }
        if render_rms < ECHO_RENDER_FLOOR {
            if speech && residual_rms >= RESIDUAL_FLOOR {
                self.held_ms = self.held_ms.saturating_add(tick_ms);
            } else {
                self.held_ms = 0;
            }
            return double_talk_action(
                residual_rms,
                render_rms,
                self.baseline_ratio,
                true,
                speech,
                self.held_ms,
            );
        }
        if self.baseline_ratio == 0.0 {
            self.baseline_ratio = ECHO_BASELINE_RATIO_FLOOR;
        }
        let candidate = speech
            && residual_rms >= RESIDUAL_FLOOR
            && residual_rms >= DOUBLE_TALK_MULTIPLE * self.baseline_ratio * render_rms;
        if candidate {
            self.held_ms = self.held_ms.saturating_add(tick_ms);
        } else {
            self.held_ms = 0;
        }
        double_talk_action(
            residual_rms,
            render_rms,
            self.baseline_ratio,
            true,
            speech,
            self.held_ms,
        )
    }
}

impl Default for AdaptiveEchoGate {
    fn default() -> Self {
        Self::new()
    }
}

/// Echo cancellation for one capture stream.
pub struct EchoCanceller {
    /// `None` in bypass mode: nothing is cancelled, the capture is only
    /// resampled.
    processor: Option<BlockProcessor>,
    capture_rate: u32,
    render_rate: u32,
    /// Device-rate to 16 kHz, carrying the fractional position across calls.
    render_stream: StreamingResampler,
    capture_stream: StreamingResampler,
    /// 16 kHz samples waiting to be cut into blocks.
    render: Vec<f32>,
    capture: Vec<f32>,
    /// Scratch for the resampled capture of one call.
    resampled: Vec<f32>,
    render_block: Block,
    capture_block: Block,
}

impl std::fmt::Debug for EchoCanceller {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("EchoCanceller")
            .field("bypass", &self.processor.is_none())
            .field("capture_rate", &self.capture_rate)
            .field("render_rate", &self.render_rate)
            .finish()
    }
}

impl EchoCanceller {
    /// Builds a canceller for a capture device at `capture_rate` and a playback
    /// device at `render_rate`. Both are resampled to [`RATE`] internally.
    pub fn new(capture_rate: u32, render_rate: u32) -> Result<Self, AecError> {
        let capture_rate = checked_rate(capture_rate)?;
        let render_rate = checked_rate(render_rate)?;
        let bands = num_bands_for_rate(RATE as usize);
        Ok(Self {
            processor: Some(BlockProcessor::new(&config(), RATE as usize, 1, 1)),
            capture_rate,
            render_rate,
            render_stream: StreamingResampler::new(render_rate, RATE),
            capture_stream: StreamingResampler::new(capture_rate, RATE),
            render: Vec::with_capacity(BLOCK * 8),
            capture: Vec::with_capacity(BLOCK * 8),
            resampled: Vec::with_capacity(BLOCK * 8),
            render_block: Block::new(bands, 1),
            capture_block: Block::new(bands, 1),
        })
    }

    /// Resamples the capture and cancels nothing. For a reply that is not
    /// playing there is no echo to remove; the gate still needs the same
    /// 16 kHz stream a cancelling session produces.
    pub fn bypass(capture_rate: u32) -> Result<Self, AecError> {
        let capture_rate = checked_rate(capture_rate)?;
        let bands = num_bands_for_rate(RATE as usize);
        Ok(Self {
            processor: None,
            capture_rate,
            render_rate: RATE,
            render_stream: StreamingResampler::new(RATE, RATE),
            capture_stream: StreamingResampler::new(capture_rate, RATE),
            render: Vec::new(),
            capture: Vec::new(),
            resampled: Vec::with_capacity(BLOCK * 8),
            render_block: Block::new(bands, 1),
            capture_block: Block::new(bands, 1),
        })
    }

    /// Whether the capture is being cancelled or only resampled.
    #[cfg(test)]
    pub fn is_bypass(&self) -> bool {
        self.processor.is_none()
    }

    /// Feeds one render frame, at the playback device's rate.
    ///
    /// The fractional read position is carried across calls, so a 44.1 kHz
    /// device does not lose its remainder every callback and leave the reference
    /// slowly behind the audio it describes.
    pub fn push_render(&mut self, samples: &[f32]) {
        if self.processor.is_none() || samples.is_empty() {
            return;
        }
        self.render_stream.push(samples);
        self.render_stream.drain_into(&mut self.render);
    }

    /// Feeds one capture frame, at the capture device's rate, and appends the
    /// echo-cancelled 16 kHz samples to `out`.
    ///
    /// The output is block-aligned, so it lags the input by at most one block.
    /// A caller that keeps every call's output therefore keeps every sample;
    /// only the timing within a tick moves.
    pub fn process(&mut self, capture: &[f32], out: &mut Vec<f32>) {
        // Same carried position as the reference: a fractional capture rate must
        // not lose a sample per call, or the turn's own words drift.
        self.capture_stream.push(capture);
        self.resampled.clear();
        self.capture_stream.drain_into(&mut self.resampled);

        let Self {
            processor,
            render,
            capture: pending,
            resampled,
            render_block,
            capture_block,
            ..
        } = self;
        let Some(processor) = processor.as_mut() else {
            out.extend_from_slice(resampled);
            return;
        };

        pending.extend_from_slice(resampled);
        while pending.len() >= BLOCK {
            render_into_block(render, render_block);
            for (slot, sample) in capture_block.view_mut(0, 0).iter_mut().zip(pending.iter()) {
                *slot = sample * INT16;
            }
            processor.buffer_render(render_block);
            processor.set_capture_output_usage(true);
            processor.process_capture(false, false, None, capture_block);
            out.extend(
                capture_block
                    .view(0, 0)
                    .iter()
                    .map(|sample| (sample / INT16).clamp(-1.0, 1.0)),
            );
            pending.drain(..BLOCK);
        }
    }

    /// Drops the adaptive filter and starts again. Called when the render
    /// reference lost frames: the filter has been trained against samples the
    /// app did not actually play, so continuing would subtract the wrong echo.
    pub fn reset(&mut self) {
        if self.processor.is_none() {
            return;
        }
        self.processor = Some(BlockProcessor::new(&config(), RATE as usize, 1, 1));
        self.render.clear();
        self.capture.clear();
    }

    /// Reference samples not yet cut into blocks, for the reset test.
    #[cfg(test)]
    fn render_pending(&self) -> usize {
        self.render.len()
    }

    /// Capture samples not yet cut into blocks, for the reset test.
    #[cfg(test)]
    fn capture_pending(&self) -> usize {
        self.capture.len()
    }

    /// The reference not yet cut into blocks, for the drift test.
    #[cfg(test)]
    fn render_samples(&self) -> &[f32] {
        &self.render
    }
}

/// The configuration every canceller in this module uses.
///
/// The filter length is set from [`TAIL_BLOCKS`] in all four places AEC3 keeps
/// one, so the modelled tail is the number this module documents and not a
/// library default that may change between releases. Everything else stays at
/// AEC3's own tuning.
fn config() -> EchoCanceller3Config {
    let mut config = EchoCanceller3Config::default();
    config.filter.refined.length_blocks = TAIL_BLOCKS;
    config.filter.coarse.length_blocks = TAIL_BLOCKS;
    config.filter.refined_initial.length_blocks = TAIL_BLOCKS;
    config.filter.coarse_initial.length_blocks = TAIL_BLOCKS;
    // Values outside the documented ranges are clamped rather than rejected: a
    // future library that changes a bound must not turn into a refusal to listen.
    config.validate();
    config
}

/// One block of render reference, zero-filled when the playback side has not
/// produced one.
///
/// With the fractional position carried across pushes this is not a steady loss
/// at a fractional device rate; it only happens before the first frame, or when
/// the playback callback has genuinely stalled. A reference frame the tap had to
/// drop is reported through the tap's own counter, never silently zero-filled
/// here.
fn render_into_block(render: &mut Vec<f32>, block: &mut Block) {
    let available = render.len().min(BLOCK);
    for (slot, sample) in block.view_mut(0, 0).iter_mut().zip(render.iter()) {
        *slot = sample * INT16;
    }
    for slot in block.view_mut(0, 0).iter_mut().skip(available) {
        *slot = 0.0;
    }
    render.drain(..available);
}

fn checked_rate(rate: u32) -> Result<u32, AecError> {
    if rate == 0 || rate > MAX_DEVICE_RATE {
        return Err(AecError::UnsupportedRate(rate));
    }
    Ok(rate)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A deterministic wideband signal: noise excites every band, which is what
    /// AEC3's adaptive filter needs. A pure tone is a single bin and converges
    /// far more slowly, so a tone-based test would measure the test, not the
    /// canceller.
    fn noise(len: usize, seed: u64, amplitude: f32) -> Vec<f32> {
        let mut state = seed;
        (0..len)
            .map(|_| {
                state = state
                    .wrapping_mul(6_364_136_223_846_793_005)
                    .wrapping_add(1_442_695_040_888_963_407);
                let unit = (state >> 33) as f32 / u32::MAX as f32 * 2.0 - 1.0;
                unit * amplitude
            })
            .collect()
    }

    /// The far-end signal the app plays, delayed and attenuated the way a
    /// speaker and a room deliver it to the microphone.
    fn echo_of(render: &[f32], delay: usize, gain: f32) -> Vec<f32> {
        let mut out = vec![0.0; render.len()];
        for (index, sample) in render.iter().enumerate() {
            if index + delay < out.len() {
                out[index + delay] = sample * gain;
            }
        }
        out
    }

    fn rms(samples: &[f32]) -> f32 {
        if samples.is_empty() {
            return 0.0;
        }
        (samples.iter().map(|s| s * s).sum::<f32>() / samples.len() as f32).sqrt()
    }

    fn db(numerator: f32, denominator: f32) -> f32 {
        20.0 * (numerator.max(1e-9) / denominator.max(1e-9)).log10()
    }

    /// Feeds `chunk` samples at a time, the way the capture loop does, and
    /// returns `(capture, clean)` for the settled tail of the run. The first
    /// second is dropped: AEC3 spends it learning the echo path.
    fn cancel(render: &[f32], capture: &[f32], chunk: usize) -> (Vec<f32>, Vec<f32>) {
        let mut canceller = EchoCanceller::new(RATE, RATE).expect("16 kHz is a valid rate");
        let mut out = Vec::new();
        for start in (0..render.len()).step_by(chunk) {
            let end = (start + chunk).min(render.len());
            canceller.push_render(&render[start..end]);
            canceller.process(&capture[start..end], &mut out);
        }
        let settled = RATE as usize * 3;
        let from = out.len().saturating_sub(settled);
        let input = capture.len().saturating_sub(settled);
        (capture[input..].to_vec(), out[from..].to_vec())
    }

    #[test]
    fn the_echo_of_our_own_playback_is_subtracted() {
        let render = noise(RATE as usize * 5, 7, 0.15);
        // 32 ms is roughly the round trip a laptop speaker and its microphone
        // add; every real device has more than zero, which is why the echo is
        // delayed here.
        let capture = echo_of(&render, RATE as usize * 32 / 1_000, 0.4);
        let (input, output) = cancel(&render, &capture, 320);
        let reduction = db(rms(&input), rms(&output));
        assert!(
            reduction > 20.0,
            "the cancelled capture should be well below the echo: {reduction:.1} dB of ERLE"
        );
    }

    #[test]
    fn near_end_speech_survives_the_canceller() {
        // The far end plays; the near end says something the far end never
        // played. It must come out of the canceller loud enough for the gate to
        // see it, or the user can never interrupt.
        let render = noise(RATE as usize * 5, 7, 0.15);
        // The user is louder than the bleed from the speakers, as they are in a
        // room: this near end is about 18 dB above the echo.
        let near = noise(RATE as usize * 5, 11, 0.4);
        let echo = echo_of(&render, RATE as usize * 32 / 1_000, 0.4);
        let capture: Vec<f32> = near
            .iter()
            .zip(&echo)
            .map(|(near, echo)| near + echo)
            .collect();
        let (input, output) = cancel(&render, &capture, 320);
        let kept = db(rms(&output), rms(&input));
        // AEC3's suppressor keeps the near end about 7 dB down during double
        // talk; it is not transparent, and the gate's floor is set under what
        // survives rather than assuming it is. The bound is the measured value
        // with margin, not a wish.
        assert!(
            kept > -8.0,
            "near-end speech must not be suppressed: {kept:.1} dB of the input was kept"
        );
        assert!(
            rms(&output) > RESIDUAL_FLOOR,
            "what survives must still clear the gate's floor"
        );
    }

    #[test]
    fn with_nothing_playing_the_gate_just_listens() {
        assert_eq!(capture_action(0.0, false, true, 0), CaptureAction::Listen);
        // The hold is irrelevant when nothing is playing: there is nothing to
        // cut into.
        assert_eq!(
            capture_action(0.5, false, true, 10_000),
            CaptureAction::Listen
        );
        assert_eq!(capture_action(0.0, false, false, 0), CaptureAction::Ignore);
        assert_eq!(capture_action(0.5, false, false, 0), CaptureAction::Ignore);
    }

    #[test]
    fn the_assistants_own_voice_is_ignored_not_listened_to() {
        // VAD says speech, render is active, but the residual is under the
        // floor: this is the leak the canceller did not remove. It must not
        // start the user's turn, and it must not cut the reply however long it
        // lasts.
        assert_eq!(
            capture_action(RESIDUAL_FLOOR / 2.0, true, true, 0),
            CaptureAction::Ignore
        );
        assert_eq!(
            capture_action(0.0, true, true, 10_000),
            CaptureAction::Ignore,
            "a leak that holds forever is still a leak"
        );
    }

    #[test]
    fn silence_while_playing_is_ignored() {
        assert_eq!(capture_action(0.0, true, false, 0), CaptureAction::Ignore);
        // No speech means no near-end talk, however loud the "energy" is.
        assert_eq!(
            capture_action(0.9, true, false, 10_000),
            CaptureAction::Ignore
        );
    }

    #[test]
    fn the_hold_must_elapse_before_the_reply_is_cut() {
        // A single frame above the floor is not a barge-in yet.
        assert_eq!(
            capture_action(0.05, true, true, BARGE_IN_HOLD_MS),
            CaptureAction::Listen,
            "exactly at the hold is not longer than it"
        );
        assert_eq!(
            capture_action(0.05, true, true, BARGE_IN_HOLD_MS + 1),
            CaptureAction::BargeIn
        );
    }

    #[test]
    fn the_floor_is_inclusive_so_a_marginal_frame_still_counts() {
        assert_eq!(
            capture_action(RESIDUAL_FLOOR - 0.0001, true, true, 1_000),
            CaptureAction::Ignore
        );
        assert_eq!(
            capture_action(RESIDUAL_FLOOR, true, true, 1_000),
            CaptureAction::BargeIn
        );
    }

    #[test]
    fn a_cough_does_not_cut_a_reply_but_speech_does() {
        let mut hold = GateHold::new();
        // One 20 ms frame of noise, then silence: the reply keeps playing.
        assert_eq!(hold.next(0.05, true, true, 20), CaptureAction::Listen);
        for _ in 0..20 {
            assert_eq!(hold.next(0.0, true, false, 20), CaptureAction::Ignore);
        }
        assert_eq!(hold.held_ms(), 0, "silence ends the count");

        // Ten ticks of speech is 200 ms, past the 120 ms hold.
        let actions: Vec<CaptureAction> =
            (0..10).map(|_| hold.next(0.05, true, true, 20)).collect();
        assert_eq!(
            actions
                .iter()
                .filter(|action| **action == CaptureAction::BargeIn)
                .count(),
            4,
            "200 ms of talk passes the hold after 140 ms"
        );
        assert_eq!(
            actions[6],
            CaptureAction::BargeIn,
            "the seventh tick cuts in"
        );
    }

    #[test]
    fn a_gap_between_noise_bursts_restarts_the_hold() {
        let mut hold = GateHold::new();
        assert_eq!(hold.next(0.05, true, true, 100), CaptureAction::Listen);
        assert_eq!(hold.next(0.0, true, false, 100), CaptureAction::Ignore);
        assert_eq!(
            hold.next(0.05, true, true, 100),
            CaptureAction::Listen,
            "the second burst starts again, it does not add to the first"
        );
        assert_eq!(hold.held_ms(), 100);
    }

    /// Feeds echo-only residual coupled to render; echo never cuts.
    fn feed_echo(gate: &mut AdaptiveEchoGate, residual: f32, render: f32) {
        for _ in 0..10 {
            assert_eq!(
                gate.next(residual, render, true, true, 20),
                CaptureAction::Ignore,
                "echo-only residual must never cut a reply"
            );
        }
    }

    #[test]
    fn echo_only_peaks_do_not_cut_a_phone_reply() {
        // Constant measured handset residual, even with the VAD claiming
        // speech throughout, stays inside the echo guard and never cuts.
        let mut gate = AdaptiveEchoGate::new();
        for _ in 0..6 {
            gate.next(0.0535, 1.0, true, true, 20);
        }
        for _ in 0..100 {
            assert_ne!(
                gate.next(0.0535, 1.0, true, true, 20),
                CaptureAction::BargeIn,
                "echo-only residual must not cut a reply"
            );
        }
        assert!(gate.held_ms() <= BARGE_IN_HOLD_MS);

        let mut alternating = AdaptiveEchoGate::new();
        feed_echo(&mut alternating, 0.0535, 1.0);
        for index in 0..100 {
            let residual = if index % 2 == 0 { 0.0145 } else { 0.0535 };
            assert_ne!(
                alternating.next(residual, 1.0, true, true, 20),
                CaptureAction::BargeIn
            );
        }

        // Playback amplitude growth raises the reference and the echo together,
        // so the normalized ratio stays inside the echo guard.
        let mut growth = AdaptiveEchoGate::new();
        feed_echo(&mut growth, 0.0636, 1.0);
        for index in 0..100 {
            let render = [0.2, 0.5, 1.0, 0.8, 1.2, 0.4][index % 6];
            let residual = 0.0636 * render;
            assert_ne!(
                growth.next(residual, render, true, true, 20),
                CaptureAction::BargeIn,
                "echo-only amplitude growth must not cut"
            );
        }
    }

    #[test]
    fn a_voice_clear_of_the_echo_baseline_cuts_after_the_hold() {
        let mut gate = AdaptiveEchoGate::new();
        feed_echo(&mut gate, 0.0535, 1.0);
        let actions: Vec<CaptureAction> = (0..10)
            .map(|_| gate.next(0.3, 1.0, true, true, 20))
            .collect();
        assert!(
            actions[..6]
                .iter()
                .all(|action| *action == CaptureAction::Listen),
            "the talk-over must wait for the 120 ms hold: {actions:?}"
        );
        assert_eq!(
            actions[6],
            CaptureAction::BargeIn,
            "the seventh 20 ms tick cuts once the voice clears the echo baseline"
        );
    }

    #[test]
    fn the_adaptive_gate_still_requires_vad_speech_and_a_live_reference() {
        let mut gate = AdaptiveEchoGate::new();
        feed_echo(&mut gate, 0.0535, 1.0);
        for _ in 0..20 {
            assert_eq!(gate.next(0.3, 1.0, true, false, 20), CaptureAction::Ignore);
        }
        assert_eq!(gate.held_ms(), 0);
        assert_eq!(
            double_talk_action(0.3, 1.0, 0.0535, false, true, 1_000),
            CaptureAction::Listen
        );
        assert_eq!(
            double_talk_action(
                DOUBLE_TALK_MULTIPLE * 0.0535,
                1.0,
                0.0535,
                true,
                true,
                BARGE_IN_HOLD_MS + 1
            ),
            CaptureAction::BargeIn
        );
        // With no playback reference the absolute residual floor is the only
        // guard, so a loud frame can still interrupt.
        assert_eq!(
            double_talk_action(0.02, 0.0, 0.0535, true, true, BARGE_IN_HOLD_MS + 1),
            CaptureAction::BargeIn
        );
        assert_eq!(
            double_talk_action(0.001, 0.0, 0.0535, true, true, BARGE_IN_HOLD_MS + 1),
            CaptureAction::Ignore
        );
    }

    #[test]
    fn review_trace_echo_then_voice_levels_cut_within_hold() {
        for voice in [0.10_f32, 0.12, 0.14] {
            let mut gate = AdaptiveEchoGate::new();
            feed_echo(&mut gate, 0.0535, 1.0);
            for _ in 0..15 {
                assert_ne!(
                    gate.next(0.0535, 1.0, true, true, 20),
                    CaptureAction::BargeIn
                );
            }
            let cut =
                (0..12).find(|_| gate.next(voice, 1.0, true, true, 20) == CaptureAction::BargeIn);
            assert!(
                cut.is_some(),
                "voice {voice} did not cut within hold+100 ms"
            );
        }
    }

    #[test]
    fn review_trace_loud_syllable_then_quieter_speech_cuts() {
        let mut gate = AdaptiveEchoGate::new();
        feed_echo(&mut gate, 0.0535, 1.0);
        for _ in 0..15 {
            assert_ne!(
                gate.next(0.0535, 1.0, true, true, 20),
                CaptureAction::BargeIn
            );
        }
        for _ in 0..5 {
            assert_ne!(gate.next(0.3, 1.0, true, true, 20), CaptureAction::BargeIn);
        }
        let cut = (0..12).find(|_| gate.next(0.12, 1.0, true, true, 20) == CaptureAction::BargeIn);
        assert!(cut.is_some(), "a 100 ms 0.3 syllable then 0.12 did not cut");
    }

    #[test]
    fn review_trace_echo_above_measured_peak_never_cuts() {
        for peak in [0.0535_f32, 0.0636, 0.064, 0.09] {
            let mut gate = AdaptiveEchoGate::new();
            for _ in 0..100 {
                assert_ne!(
                    gate.next(peak, 1.0, true, true, 20),
                    CaptureAction::BargeIn,
                    "echo-only {peak} cut"
                );
            }
        }
        // A louder playback raises render and echo together; a residual as
        // large as 0.2 stays at the same coupling ratio and must not cut.
        let mut coupled = AdaptiveEchoGate::new();
        for render in [1.0_f32, 1.5, 3.125, 0.8, 2.0] {
            for _ in 0..30 {
                assert_ne!(
                    coupled.next(0.064 * render, render, true, true, 20),
                    CaptureAction::BargeIn,
                    "coupled echo at render {render} cut"
                );
            }
        }
    }

    #[test]
    fn review_trace_voice_onset_from_tick_zero_cuts() {
        for voice in [0.10_f32, 0.12, 0.15] {
            let mut gate = AdaptiveEchoGate::new();
            let cut =
                (0..12).find(|_| gate.next(voice, 1.0, true, true, 20) == CaptureAction::BargeIn);
            assert!(
                cut.is_some(),
                "voice {voice} starting at tick 0 did not cut within hold+100 ms"
            );
        }
    }

    #[test]
    fn review_trace_onset_heavy_voice_then_steady_level_cuts() {
        let mut gate = AdaptiveEchoGate::new();
        for _ in 0..5 {
            gate.next(0.10, 1.0, true, true, 20);
        }
        let cut = (0..12).find(|_| gate.next(0.12, 1.0, true, true, 20) == CaptureAction::BargeIn);
        assert!(
            cut.is_some(),
            "onset 0.10 then steady 0.12 did not cut within hold+100 ms"
        );
    }

    #[test]
    fn review_trace_echo_only_from_tick_zero_any_shape_never_cuts() {
        let mut gate = AdaptiveEchoGate::new();
        for index in 0..120 {
            let render = [1.0_f32, 0.3, 0.8, 1.4, 0.5][index % 5];
            let ratio = if index % 7 == 0 { 0.0535 } else { 0.0636 };
            assert_ne!(
                gate.next(ratio * render, render, true, true, 20),
                CaptureAction::BargeIn,
                "echo-only from tick zero cut at tick {index}"
            );
        }
        let mut steady = AdaptiveEchoGate::new();
        for _ in 0..120 {
            assert_ne!(
                steady.next(0.0636, 1.0, true, true, 20),
                CaptureAction::BargeIn
            );
        }
    }

    #[test]
    fn a_fresh_reply_discards_the_previous_echo_baseline() {
        let mut gate = AdaptiveEchoGate::new();
        for _ in 0..5 {
            gate.next(0.3, 1.0, true, true, 20);
        }
        assert_eq!(gate.held_ms(), 100);
        assert!(gate.baseline_ratio() > 0.05);
        gate.reset();
        assert_eq!(gate.baseline_ratio(), 0.0);
        assert_eq!(gate.held_ms(), 0);

        // The next reply starts from the guard again: a voice at 0.10 cuts
        // from its first tick instead of inheriting the previous hold.
        feed_echo(&mut gate, 0.0535, 1.0);
        assert!((gate.baseline_ratio() - ECHO_BASELINE_RATIO_FLOOR).abs() < 0.0001);
        let cut = (0..12).find(|_| gate.next(0.10, 1.0, true, true, 20) == CaptureAction::BargeIn);
        assert!(cut.is_some(), "the new reply kept the previous hold");
    }

    #[test]
    fn the_reference_keeps_up_with_a_fractional_device_rate() {
        // 44.1 kHz at the 512-frame buffers a macOS device delivers: 512/2.75625
        // is 185.76 samples, and a stateless resample of each buffer would drop
        // the 0.76 and leave the reference about 4 ms per second behind.
        let frames = 512_usize;
        let buffers = 100_usize;
        let mut canceller = EchoCanceller::new(RATE, 44_100).expect("44.1 kHz is a valid rate");
        let input: Vec<f32> = (0..frames * buffers)
            .map(|index| ((index % 1_000) as f32 + 1.0) / 2_000.0)
            .collect();
        for chunk in input.chunks(frames) {
            canceller.push_render(chunk);
        }

        let expected = (frames * buffers) as f64 / (44_100.0 / RATE as f64);
        let produced = canceller.render_pending() as f64;
        assert!(
            produced >= expected - 1.0,
            "the reference advanced {produced} of {expected} samples: it is falling behind"
        );
        assert!(produced <= expected);
        assert!(
            canceller
                .render_samples()
                .iter()
                .all(|sample| *sample > 0.0),
            "the shortfall must not have been zero-filled"
        );
    }

    #[test]
    fn the_bypass_resamples_and_cancels_nothing() {
        let mut canceller = EchoCanceller::bypass(RATE).expect("16 kHz is a valid rate");
        assert!(canceller.is_bypass());
        let input = noise(1_000, 3, 0.2);
        let mut out = Vec::new();
        canceller.push_render(&noise(1_000, 5, 0.2));
        canceller.process(&input, &mut out);
        assert_eq!(out, input, "a bypass must return the capture untouched");

        let mut resampling = EchoCanceller::bypass(48_000).expect("48 kHz is a valid rate");
        let wide = noise(4_800, 3, 0.2);
        let mut out = Vec::new();
        resampling.process(&wide, &mut out);
        assert_eq!(
            out.len(),
            wide.len() / 3,
            "48 kHz is box-averaged to 16 kHz"
        );
    }

    #[test]
    fn a_device_rate_the_resampler_cannot_use_is_a_named_failure() {
        assert_eq!(
            EchoCanceller::new(0, 48_000).unwrap_err(),
            AecError::UnsupportedRate(0)
        );
        assert_eq!(
            EchoCanceller::new(16_000, MAX_DEVICE_RATE + 1).unwrap_err(),
            AecError::UnsupportedRate(MAX_DEVICE_RATE + 1)
        );
        assert!(EchoCanceller::new(44_100, 48_000).is_ok());
    }

    #[test]
    fn a_block_is_four_milliseconds_and_the_tail_is_fifty_two() {
        assert_eq!(BLOCK, 64);
        assert_eq!(BLOCK as u32 * 1_000 / RATE, 4, "a block is 4 ms");
        assert_eq!(
            TAIL_BLOCKS * BLOCK * 1_000 / RATE as usize,
            52,
            "the module doc's 52 ms tail is the configured filter length"
        );
    }

    #[test]
    fn output_is_block_aligned_and_never_longer_than_the_input() {
        let mut canceller = EchoCanceller::new(RATE, RATE).expect("16 kHz is a valid rate");
        let render = noise(1_000, 7, 0.15);
        let capture = echo_of(&render, 320, 0.4);
        let mut out = Vec::new();
        canceller.push_render(&render[..400]);
        canceller.process(&capture[..400], &mut out);
        assert_eq!(out.len(), 400 - 400 % BLOCK);
        assert_eq!(BLOCK, 64);
    }

    #[test]
    fn a_reset_clears_the_filter_and_the_pending_samples() {
        let mut canceller = EchoCanceller::new(RATE, RATE).expect("16 kHz is a valid rate");
        let render = noise(700, 7, 0.15);
        let mut out = Vec::new();
        canceller.push_render(&render);
        canceller.process(&render, &mut out);
        // 700 samples leave 60 behind after ten blocks, on both sides.
        assert_eq!(canceller.render_pending(), 700 - 640);
        assert_eq!(canceller.capture_pending(), 700 - 640);

        canceller.reset();

        assert_eq!(
            canceller.render_pending(),
            0,
            "a reference from before the reset must not be fed after it"
        );
        assert_eq!(
            canceller.capture_pending(),
            0,
            "nor capture the canceller had not processed"
        );

        // The pending counts are what makes this fail if either `clear` goes:
        // one stale sample on either side and the assertion above is exact.
        let mut after = Vec::new();
        canceller.process(&[0.25; BLOCK], &mut after);
        assert_eq!(after.len(), BLOCK, "one block in, one block out");
    }
}
