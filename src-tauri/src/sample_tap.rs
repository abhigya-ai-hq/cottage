//! A bounded copy of one audio direction, for echo cancellation.
//!
//! The playback side fills one with the frames it hands to the device
//! ([`crate::tts`]); the capture side fills one with the frames the microphone
//! delivered ([`crate::dictation`]). Both are single producer, single consumer.
//!
//! Single producer (the audio callback), single consumer (the interruptible
//! capture loop). Storage is sized once, a frame is its bit pattern in an
//! `AtomicU32`, and the indices are atomics: the callback takes no lock,
//! allocates nothing and logs nothing.
//!
//! The producer refuses a frame instead of overwriting one when the consumer has
//! fallen behind, and counts the refusal. A consumer that sees a count knows the
//! reference has a hole in it and must reset its filter. Without that count a
//! short read would be indistinguishable from the device going quiet, and a
//! canceller taught that silence was playing would subtract the wrong thing.
//!
//! The tap lives in its own module because the playback half that fills it is
//! built for every shell that speaks from the bundle. The canceller that reads
//! it runs on desktop and on the Android phone call.

use std::sync::atomic::{AtomicU32, AtomicU64, AtomicUsize, Ordering};

pub struct SampleTap {
    slots: Vec<AtomicU32>,
    /// The rate of the direction this tap copies.
    rate: u32,
    write: AtomicUsize,
    read: AtomicUsize,
    dropped: AtomicU64,
}

impl SampleTap {
    pub(crate) fn new(rate: u32, capacity: usize) -> Self {
        Self {
            slots: (0..capacity.max(1)).map(|_| AtomicU32::new(0)).collect(),
            rate,
            write: AtomicUsize::new(0),
            read: AtomicUsize::new(0),
            dropped: AtomicU64::new(0),
        }
    }

    /// Producer only: one frame, exactly as it was handed to the device.
    pub(crate) fn push(&self, sample: f32) {
        let write = self.write.load(Ordering::Relaxed);
        let read = self.read.load(Ordering::Acquire);
        if write.wrapping_sub(read) >= self.slots.len() {
            self.dropped.fetch_add(1, Ordering::Relaxed);
            return;
        }
        self.slots[write % self.slots.len()].store(sample.to_bits(), Ordering::Relaxed);
        self.write.store(write.wrapping_add(1), Ordering::Release);
    }

    /// The rate of the samples this tap carries.
    #[allow(dead_code)]
    pub fn rate(&self) -> u32 {
        self.rate
    }

    /// Consumer only: appends the frames played since the last call and returns
    /// how many were lost to a full ring, which resets the count.
    #[allow(dead_code)]
    pub fn drain(&self, out: &mut Vec<f32>) -> u64 {
        let mut read = self.read.load(Ordering::Relaxed);
        let write = self.write.load(Ordering::Acquire);
        while read != write {
            let bits = self.slots[read % self.slots.len()].load(Ordering::Relaxed);
            out.push(f32::from_bits(bits));
            read = read.wrapping_add(1);
        }
        self.read.store(read, Ordering::Release);
        self.dropped.swap(0, Ordering::AcqRel)
    }

    /// Only the tests need the bound; the producer gets it from `push`.
    #[cfg(test)]
    fn capacity(&self) -> usize {
        self.slots.len()
    }
}

#[cfg(test)]
mod tests {
    use super::SampleTap;

    #[test]
    fn the_render_tap_returns_the_frames_the_device_played_in_order() {
        let tap = SampleTap::new(48_000, 8);
        for sample in [0.0, 0.1, -0.25, 1.0] {
            tap.push(sample);
        }
        let mut out = Vec::new();
        assert_eq!(tap.drain(&mut out), 0, "nothing was lost");
        assert_eq!(out, vec![0.0, 0.1, -0.25, 1.0]);
        assert_eq!(tap.capacity(), 8, "the tap never grows");

        // A second drain has nothing to give: the consumer does not see a frame
        // twice.
        let mut again = Vec::new();
        tap.drain(&mut again);
        assert!(again.is_empty());
    }

    #[test]
    fn a_full_render_tap_reports_the_frames_it_lost() {
        let tap = SampleTap::new(48_000, 4);
        for sample in [0.1, 0.2, 0.3, 0.4, 0.5, 0.6] {
            tap.push(sample);
        }

        let mut out = Vec::new();
        let dropped = tap.drain(&mut out);
        assert_eq!(dropped, 2, "a full ring is a frame drop, not silence");
        assert_eq!(
            out,
            vec![0.1, 0.2, 0.3, 0.4],
            "the frames present are the ones played, not padding"
        );
        assert!(
            !out.iter().any(|sample| *sample == 0.0),
            "a lost frame must never be indistinguishable from a quiet device"
        );

        // The count is reported once, so one hole does not reset the canceller
        // on every later drain.
        let mut next = Vec::new();
        assert_eq!(tap.drain(&mut next), 0);
    }
}
