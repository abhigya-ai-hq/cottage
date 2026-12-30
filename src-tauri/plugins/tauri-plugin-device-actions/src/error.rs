use tauri::plugin::mobile::{ErrorResponse, PluginInvokeError};

/// The contract error a feature switches on.
///
/// The native side rejects with a code and a message; both survive the bridge
/// because only the code selects copy and only the message explains a failure
/// in a log. See `docs/device-actions.md` for the code table.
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
                code: code.unwrap_or_else(|| "failed".to_owned()),
                message: message.unwrap_or_default(),
            },
            other => Self::new("failed", &other.to_string()),
        }
    }
}

pub type Result<T> = std::result::Result<T, Error>;
