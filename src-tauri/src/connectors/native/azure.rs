//! Azure native connector placeholder.

use std::sync::Arc;

use super::super::connector::Connector;
use super::super::types::ConnectorError;

/// Builds the Azure connector once the native implementation lands.
pub fn connector(_token: &str) -> Option<Arc<dyn Connector>> {
    None
}

/// Verifies an Azure token and returns the account label.
pub async fn verify(_token: &str) -> Result<String, ConnectorError> {
    Err(ConnectorError::Unsupported(
        "Azure verification is not implemented".to_string(),
    ))
}
