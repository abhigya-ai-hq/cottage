//! One call's audio, between the recorder thread and the decoder.
//!
//! The capture thread appends 20 ms blocks and the decoder appends them to its
//! turn on each tick. The handover is a bounded ring of samples: when the
//! decoder is behind — a Whisper decode can take many seconds on a phone — the
//! ring overwrites its **oldest** samples, because the words a person just said
//! are the ones still worth transcribing and a call that falls behind must not
//! grow a recording in memory. That is the same rule the desktop capture
//! applies to its own backlog.
//!
//! Nothing here keeps a file or opens a socket, and a push that arrives after
//! [`AudioRing::close`] is dropped: nothing recorded after the call ends.
//!
//! # Why this is not a `mpsc` channel
//!
//! `SyncSender::try_send` hands the block back when the channel is full, which
//! drops the newest audio instead of the oldest. A senders-only channel cannot
//! reach the front of its own queue, so the queue lives here instead, and its
//! cost is one lock the decoder only takes to copy samples out.

use std::sync::{Condvar, Mutex};
use std::time::Duration;

/// One block the service sends: 20 ms of 16 kHz mono audio.
pub const BLOCK_SAMPLES: usize = 320;

/// How many blocks the decoder may be behind before the oldest samples are
/// dropped. Thirty seconds is the longest turn the decoder will ever read, so a
/// decode can no longer leave a hole in the words that follow it.
pub const BACKLOG_BLOCKS: usize = 1500;

/// The ring's capacity in samples.
pub const BACKLOG_SAMPLES: usize = BLOCK_SAMPLES * BACKLOG_BLOCKS;

/// A bounded sample ring with a reader that waits for audio.
pub struct AudioRing {
    shared: Mutex<Ring>,
    /// Signalled when samples arrive or the call closes.
    ready: Condvar,
}

struct Ring {
    /// Reserved when the call opens; the write path never grows it.
    buffer: Vec<f32>,
    /// Index of the oldest sample in `buffer`.
    head: usize,
    /// Samples that hold audio.
    len: usize,
    /// Samples dropped from the front since the call opened.
    dropped: usize,
    /// Set by [`AudioRing::close`]; also forbids any further push.
    closed: bool,
}

impl AudioRing {
    pub fn new() -> Self {
        Self::with_capacity(BACKLOG_SAMPLES)
    }

    pub fn with_capacity(samples: usize) -> Self {
        Self {
            shared: Mutex::new(Ring {
                buffer: vec![0.0; samples.max(1)],
                head: 0,
                len: 0,
                dropped: 0,
                closed: false,
            }),
            ready: Condvar::new(),
        }
    }

    /// Appends one block, discarding the oldest samples when the ring is full.
    ///
    /// Returns how many samples that drop cost, so the caller can say so in a
    /// log without reading the ring back. Never blocks and never allocates.
    pub fn push(&self, samples: &[f32]) -> usize {
        if samples.is_empty() {
            return 0;
        }
        let mut ring = self.lock();
        if ring.closed {
            return 0;
        }
        let capacity = ring.buffer.len();
        // A block longer than the ring is all that can survive: keep its tail,
        // which is the part spoken last.
        let incoming = if samples.len() > capacity {
            &samples[samples.len() - capacity..]
        } else {
            samples
        };
        let overflow = (ring.len + incoming.len()).saturating_sub(capacity);
        if overflow > 0 {
            ring.head = (ring.head + overflow) % capacity;
            ring.len -= overflow;
            ring.dropped += overflow;
        }
        let mut tail = (ring.head + ring.len) % capacity;
        for sample in incoming {
            ring.buffer[tail] = *sample;
            tail = (tail + 1) % capacity;
        }
        ring.len += incoming.len();
        drop(ring);
        self.ready.notify_all();
        overflow
    }

    /// Appends everything waiting to `out`, oldest first. Returns the count.
    pub fn append(&self, out: &mut Vec<f32>) -> usize {
        let mut ring = self.lock();
        let count = ring.len;
        let capacity = ring.buffer.len();
        for index in 0..count {
            out.push(ring.buffer[(ring.head + index) % capacity]);
        }
        ring.head = (ring.head + count) % capacity;
        ring.len = 0;
        count
    }

    /// Waits until there is audio to read, or the call closes.
    ///
    /// `false` means no audio will arrive: a call that opened with a microphone
    /// nobody can hear reports that instead of reporting a capture.
    pub fn wait_for_audio(&self, timeout: Duration) -> bool {
        let mut ring = self.lock();
        let deadline = std::time::Instant::now() + timeout;
        loop {
            if ring.len > 0 {
                return true;
            }
            if ring.closed {
                return false;
            }
            let left = deadline.saturating_duration_since(std::time::Instant::now());
            if left.is_zero() {
                return false;
            }
            let (next, _) = self
                .ready
                .wait_timeout(ring, left)
                .unwrap_or_else(|error| error.into_inner());
            ring = next;
        }
    }

    /// Ends the call: no push after this, and a waiter is released.
    pub fn close(&self) {
        let mut ring = self.lock();
        ring.closed = true;
        drop(ring);
        self.ready.notify_all();
    }

    /// Samples dropped from the front since the call opened.
    ///
    /// Read by the queue's tests; the service logs each drop it causes instead
    /// of reading the total back.
    #[cfg_attr(not(test), allow(dead_code))]
    pub fn dropped(&self) -> usize {
        self.lock().dropped
    }

    /// Samples waiting to be read.
    #[cfg_attr(not(test), allow(dead_code))]
    pub fn buffered(&self) -> usize {
        self.lock().len
    }

    #[cfg_attr(not(test), allow(dead_code))]
    pub fn is_closed(&self) -> bool {
        self.lock().closed
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, Ring> {
        self.shared
            .lock()
            .unwrap_or_else(|error| error.into_inner())
    }
}

impl Default for AudioRing {
    fn default() -> Self {
        Self::new()
    }
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;
    use std::thread;
    use std::time::Duration;

    use super::AudioRing;

    #[test]
    fn a_full_ring_drops_the_oldest_samples_not_the_newest() {
        // The decoder is a decode behind and the next sentence is arriving. The
        // words just spoken are the ones worth keeping, so the front of the
        // queue goes, not the block that was just handed over.
        let ring = AudioRing::with_capacity(8);
        ring.push(&[1.0, 2.0, 3.0]);
        ring.push(&[4.0, 5.0, 6.0]);
        let dropped = ring.push(&[7.0, 8.0, 9.0]);

        let mut out = Vec::new();
        ring.append(&mut out);

        assert_eq!(out, vec![2.0, 3.0, 4.0, 5.0, 6.0, 7.0, 8.0, 9.0]);
        assert_eq!(dropped, 1);
        assert_eq!(ring.dropped(), 1);
    }

    #[test]
    fn a_block_bigger_than_the_ring_keeps_its_tail() {
        // Dropping the old front of an oversized block still leaves the audio
        // spoken last, which is what a turn decodes.
        let ring = AudioRing::with_capacity(4);
        ring.push(&[1.0, 2.0, 3.0, 4.0, 5.0, 6.0]);

        let mut out = Vec::new();
        ring.append(&mut out);

        assert_eq!(out, vec![3.0, 4.0, 5.0, 6.0]);
    }

    #[test]
    fn append_reads_in_order_and_empties_the_ring() {
        let ring = AudioRing::with_capacity(16);
        ring.push(&[0.1, 0.2]);
        ring.push(&[0.3]);

        let mut out = Vec::new();
        assert_eq!(ring.append(&mut out), 3);
        assert_eq!(out, vec![0.1, 0.2, 0.3]);
        assert_eq!(ring.buffered(), 0);

        // A second read is empty rather than a repeat of the first.
        let mut again = Vec::new();
        assert_eq!(ring.append(&mut again), 0);
        assert!(again.is_empty());
    }

    #[test]
    fn a_closed_call_keeps_no_audio_that_arrives_after_it() {
        // The service's last read can race the Hang up. Audio that arrives after
        // the call ended is not the call's, so it is dropped rather than queued
        // for a decoder that is about to read it.
        let ring = AudioRing::with_capacity(8);
        ring.close();
        ring.push(&[1.0, 2.0, 3.0]);

        let mut out = Vec::new();
        assert_eq!(ring.append(&mut out), 0);
        assert!(out.is_empty());
        assert!(ring.is_closed());
    }

    #[test]
    fn a_reader_waiting_on_a_silent_call_is_released_when_it_closes() {
        let ring = Arc::new(AudioRing::with_capacity(8));
        let waiting = Arc::clone(&ring);
        let reader = thread::spawn(move || waiting.wait_for_audio(Duration::from_secs(30)));

        thread::sleep(Duration::from_millis(50));
        ring.close();

        assert!(
            !reader.join().expect("the reader thread"),
            "a closed call has no audio to report"
        );
    }

    #[test]
    fn a_reader_is_woken_by_the_first_block() {
        let ring = Arc::new(AudioRing::with_capacity(8));
        let waiting = Arc::clone(&ring);
        let reader = thread::spawn(move || waiting.wait_for_audio(Duration::from_secs(30)));

        thread::sleep(Duration::from_millis(50));
        ring.push(&[0.5]);

        assert!(reader.join().expect("the reader thread"));
        assert_eq!(ring.buffered(), 1);
    }
}
