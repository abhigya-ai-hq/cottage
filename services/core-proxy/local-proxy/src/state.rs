//! Shared application state.

use std::sync::Arc;

use zeroize::Zeroizing;

use crate::log::Logger;
use crate::modes::Policy;

/// Everything a request handler needs.
pub struct AppState {
    /// Core or gateway origin, without a trailing slash.
    pub core_url: String,
    /// Fallback entitlement token.
    pub token: Option<Zeroizing<String>>,
    /// Models reported by `/v1/models`.
    pub models: Vec<String>,
    /// The attestation policy for this build.
    pub policy: Policy,
    /// The HTTP client used for the core.
    pub http: reqwest::Client,
    /// Where events go.
    pub logger: Arc<Logger>,
}
