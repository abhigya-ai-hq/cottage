//! Shared TinyASR dictation core.
//!
//! The crate owns the pinned model verification, the safe wrappers around
//! TinyASR's C ABI handles, and transcript reconciliation. It owns no
//! microphone, filesystem watcher, Tauri handle or worker thread: hosts own
//! capture, queues, delivery and the policy that decides whether an empty
//! finish is `no-speech` or a live re-listen.
//!
//! `Model` and `Session` deliberately have separate lifetimes. TinyASR's Rust
//! session borrows the model, while its C ABI stores an owned model reference
//! in each session handle. Wrapping the C handles keeps a loaded model reusable
//! across sessions without a self-referential Rust struct.

mod engine;
mod events;
mod pins;
mod transcript;

use std::fmt;

pub use engine::{Model, Session};
pub use events::{parse_tiny_events, CoreEvent, TinyEvent, Word};
pub use pins::{
    file as pin_file, licence_assets, model_assets, LicenceAsset, LicenceAssets, ModelAsset,
    ModelAssets, PinFile, PinnedSource,
};
pub use transcript::{FinishResult, TranscriptState};

/// Error returned by the dictation core.
///
/// `code()` is the existing dictation error union string; no new wire code is
/// introduced here. Load, format, version and hash failures are
/// `model-invalid`; C API and event JSON failures after a valid load are
/// `decode-failed`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DictationError {
    code: &'static str,
    message: String,
}

impl DictationError {
    pub fn model_invalid(message: impl Into<String>) -> Self {
        Self {
            code: "model-invalid",
            message: message.into(),
        }
    }

    pub fn decode_failed(message: impl Into<String>) -> Self {
        Self {
            code: "decode-failed",
            message: message.into(),
        }
    }

    /// An existing host-owned dictation code with a diagnostic message.
    pub fn with_code(code: &'static str, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
        }
    }

    pub fn code(&self) -> &'static str {
        self.code
    }

    pub fn message(&self) -> &str {
        &self.message
    }
}

impl fmt::Display for DictationError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}: {}", self.code, self.message)
    }
}

impl std::error::Error for DictationError {}

/// Lowercase SHA-256 hex for byte slices.
pub(crate) fn sha256_hex(bytes: &[u8]) -> String {
    use sha2::{Digest, Sha256};

    let digest = Sha256::digest(bytes);
    let mut out = String::with_capacity(digest.len() * 2);
    for byte in digest {
        use std::fmt::Write as _;
        let _ = write!(&mut out, "{byte:02x}");
    }
    out
}
