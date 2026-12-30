use serde::{Deserialize, Serialize};

/// What the shell can do before the user presses the control.
///
/// `available` is false when the OS has no on-device recogniser for the current
/// device or locale; `code` then carries the contract code the composer shows.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct StatusResponse {
    pub available: bool,
    pub code: Option<String>,
}

/// The text one dictation produced, and whether the cap stopped it early.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TranscriptResponse {
    pub text: String,
    pub capped: bool,
}
