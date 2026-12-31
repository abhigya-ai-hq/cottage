//! Google Meet native connector placeholder.

use std::sync::Arc;

use super::super::connector::Connector;
use super::super::types::ConnectorError;

/// Builds the Google Meet connector once the native implementation lands.
pub fn connector(_token: &str) -> Option<Arc<dyn Connector>> {
    None
}

/// Verifies a Google Meet token and returns the account label.
pub async fn verify(_token: &str) -> Result<String, ConnectorError> {
    Err(ConnectorError::Unsupported(
        "Google Meet verification is not implemented".to_string(),
    ))
}
