use tauri::plugin::mobile::{ErrorResponse, PluginInvokeError};

/// The failure the call surface reports.
///
/// The platform rejects with a code and a message; the code is the contract in
/// `docs/voice-input.md`, and the message is for logs.
#[derive(Debug, thiserror::Error, serde::Serialize)]
#[error("{message}")]
pub struct Error {
    pub code: String,
    pub message: String,
}

impl Error {
    pub fn new(code: &str, message: &str) -> Self {
        Self {
            code: code.to_owned(),
            message: message.to_owned(),
        }
    }
}

impl From<PluginInvokeError> for Error {
    fn from(error: PluginInvokeError) -> Self {
        match error {
            PluginInvokeError::InvokeRejected(ErrorResponse { code, message, .. }) => Self {
                code: code.unwrap_or_else(|| "decode-failed".to_owned()),
                message: message.unwrap_or_default(),
            },
            other => Self::new("decode-failed", &other.to_string()),
        }
    }
}

pub type Result<T> = std::result::Result<T, Error>;
