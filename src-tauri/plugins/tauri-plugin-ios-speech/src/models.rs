use serde::{Deserialize, Serialize};

/// What `speech_available` answers.
///
/// `available` is false when the device lists no installed voice at all;
/// `reason` then carries the contract reason the read-aloud control already
/// names. A voice that needs a download is never offered as available.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SpeechAvailability {
    pub available: bool,
    pub reason: Option<String>,
}
