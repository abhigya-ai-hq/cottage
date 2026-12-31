//! Shared Microsoft Graph verification for the native Microsoft connectors.
//!
//! The provider REST implementations live in their own modules; this shared
//! entry point is wired now so OAuth connect can verify a token while the
//! native action modules are built.

use super::super::types::ConnectorError;

/// Verifies a Microsoft Graph token and returns the account label.
pub async fn verify(_token: &str) -> Result<String, ConnectorError> {
    Err(ConnectorError::Unsupported(
        "Microsoft Graph verification is not implemented".to_string(),
    ))
}
