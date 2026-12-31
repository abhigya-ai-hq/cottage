//! OneDrive native connector placeholder.

use std::sync::Arc;

use super::super::connector::Connector;

/// Builds the OneDrive connector once the native implementation lands.
pub fn connector(_token: &str) -> Option<Arc<dyn Connector>> {
    None
}
