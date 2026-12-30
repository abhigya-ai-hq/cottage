//! OpenAI-shaped errors.
//!
//! The local proxy is an OpenAI-compatible endpoint, so it answers failures
//! with the OpenAI error object. Messages are fixed strings; nothing derived
//! from a prompt, a token, or a response body ever reaches the caller.

use axum::http::{header, StatusCode};
use axum::response::{IntoResponse, Response};
use serde::Serialize;

use cottage_protocol::Error as ProtocolError;

/// A failure that is safe to describe to the caller.
#[derive(Debug, Clone)]
pub struct ProxyError {
    /// HTTP status to answer with.
    pub status: StatusCode,
    /// Stable machine-readable code.
    pub code: &'static str,
    /// Fixed human-readable message.
    pub message: &'static str,
}

#[derive(Serialize)]
struct ErrorBody {
    error: ErrorDetail,
}

#[derive(Serialize)]
struct ErrorDetail {
    message: &'static str,
    #[serde(rename = "type")]
    kind: &'static str,
    param: Option<String>,
    code: &'static str,
}

impl ProxyError {
    /// Build an error with a fixed code and message.
    pub const fn new(status: StatusCode, code: &'static str, message: &'static str) -> Self {
        Self {
            status,
            code,
            message,
        }
    }

    /// A startup failure. Never reaches a caller.
    pub fn startup(message: &'static str) -> Self {
        Self::new(StatusCode::INTERNAL_SERVER_ERROR, "startup_failed", message)
    }

    /// A missing or unusable caller credential.
    pub fn unauthorized() -> Self {
        Self::new(
            StatusCode::UNAUTHORIZED,
            "invalid_api_key",
            "a Cottage entitlement token is required",
        )
    }

    /// A request that is not an OpenAI chat request.
    pub fn bad_request(message: &'static str) -> Self {
        Self::new(StatusCode::BAD_REQUEST, "invalid_request_error", message)
    }

    /// The request did not name the local proxy as its origin.
    pub fn forbidden() -> Self {
        Self::new(
            StatusCode::FORBIDDEN,
            "forbidden",
            "the request must target the local Cottage proxy",
        )
    }

    /// The request body is over the proxy's limit.
    pub fn payload_too_large() -> Self {
        Self::new(
            StatusCode::PAYLOAD_TOO_LARGE,
            "payload_too_large",
            "the request is too large",
        )
    }

    /// The core could not be reached or answered unexpectedly.
    pub fn core_unavailable() -> Self {
        Self::new(
            StatusCode::BAD_GATEWAY,
            "upstream_unavailable",
            "the Cottage core could not be reached",
        )
    }

    /// Attestation failed. Never retried, never downgraded.
    pub fn attestation_failed() -> Self {
        Self::new(
            StatusCode::BAD_GATEWAY,
            "attestation_failed",
            "the Cottage core could not be attested",
        )
    }

    /// The sealed stream was malformed or truncated.
    pub fn sealed_stream_failed() -> Self {
        Self::new(
            StatusCode::BAD_GATEWAY,
            "sealed_stream_failed",
            "the sealed response could not be read",
        )
    }

    /// Map a sealed error from the core onto an OpenAI error.
    pub fn from_sealed(code: &str, status: u16) -> Self {
        let status = StatusCode::from_u16(status)
            .ok()
            .filter(|status| status.is_client_error() || status.is_server_error())
            .unwrap_or(StatusCode::BAD_GATEWAY);
        let message = match code {
            "unauthorized" => "the entitlement token was rejected",
            "replayed" => "the request was already processed",
            "stale_request" => "the request timestamp is outside the allowed window",
            "payload_too_large" => "the request is too large",
            "upstream_error" => "the upstream returned an error",
            "upstream_unavailable" => "the upstream is unavailable",
            "overloaded" => "the Cottage core is at its session limit",
            "web_unavailable" => "web search is unavailable",
            _ => "the Cottage core rejected the request",
        };
        let code = match code {
            "unauthorized" => "invalid_api_key",
            "replayed" | "stale_request" | "bad_request" => "invalid_request_error",
            "payload_too_large" => "request_too_large",
            "overloaded" => "overloaded",
            "web_unavailable" => "web_unavailable",
            _ => "upstream_error",
        };
        Self {
            status,
            code,
            message,
        }
    }

    /// Map a protocol failure that happened before the core answered.
    pub fn from_protocol(error: &ProtocolError) -> Self {
        match error.code() {
            "attestation_failed" | "frame_rejected" => Self::attestation_failed(),
            "bad_request" => Self::bad_request("the request could not be sealed"),
            "payload_too_large" => Self::new(
                StatusCode::PAYLOAD_TOO_LARGE,
                "request_too_large",
                "the request is too large",
            ),
            "replayed" => Self::new(
                StatusCode::CONFLICT,
                "invalid_request_error",
                "this sealed session already carried a request",
            ),
            _ => Self::sealed_stream_failed(),
        }
    }
}

impl std::fmt::Display for ProxyError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(formatter, "{}: {}", self.code, self.message)
    }
}

impl std::error::Error for ProxyError {}

impl IntoResponse for ProxyError {
    fn into_response(self) -> Response {
        let body = ErrorBody {
            error: ErrorDetail {
                message: self.message,
                kind: "confide_proxy_error",
                param: None,
                code: self.code,
            },
        };
        let payload = serde_json::to_vec(&body).unwrap_or_else(|_| b"{}".to_vec());
        (
            self.status,
            [
                (header::CONTENT_TYPE, "application/json"),
                (header::CACHE_CONTROL, "no-store"),
            ],
            payload,
        )
            .into_response()
    }
}
