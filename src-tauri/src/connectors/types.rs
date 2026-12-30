//! Core connector model shared by the catalog, the policy, and the registry.

use std::fmt;

use serde::{Deserialize, Serialize};

/// How the client reaches a connector.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ConnectorKind {
    /// A connector implemented inside the client.
    Native,
    /// A remote MCP server reached over HTTPS.
    RemoteMcp,
    /// A user-supplied address that is resolved at connect time.
    Address,
}

/// Credential mechanism a connector uses.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum AuthKind {
    /// OAuth 2.0 authorization code flow with a known client.
    OAuth2,
    /// OAuth 2.0 with dynamic client registration.
    McpDcr,
    /// A static API key supplied by the user.
    ApiKey,
    /// No credentials are required.
    #[default]
    None,
}

/// Client registration strategy for an OAuth-protected endpoint.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum Registration {
    /// The client registers itself with the authorization server.
    Dynamic,
    /// The client identity is fixed and known in advance.
    Fixed,
    /// The connector does not use OAuth registration.
    #[default]
    NotApplicable,
}

/// Everything needed to start an authorization flow for a connector.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct AuthSpec {
    /// Credential mechanism in use.
    pub kind: AuthKind,
    /// Authorization endpoint for the flow.
    pub authorization_url: Option<String>,
    /// Token endpoint for the flow.
    pub token_url: Option<String>,
    /// Scopes requested from the authorization server.
    pub scopes: Vec<String>,
    /// Whether the flow uses PKCE.
    pub pkce: bool,
    /// How the client identity is registered.
    pub registration: Registration,
}

/// Whether an action reads data or changes it.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ActionEffect {
    /// The action only reads data.
    Read,
    /// The action changes data.
    Write,
}

/// One callable action exposed by a connected provider.
#[derive(Clone, Debug, PartialEq)]
pub struct ConnectorAction {
    /// Provider-qualified name, such as `notion_search`.
    pub name: String,
    /// One line describing what the action does.
    pub description: String,
    /// JSON schema for the action input.
    pub input_schema: serde_json::Value,
    /// Whether the action reads or writes.
    pub effect: ActionEffect,
}

/// Failure returned by connector operations.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum ConnectorError {
    /// The account has no usable credentials for the provider.
    AuthRequired,
    /// The stored credentials are no longer valid.
    AuthExpired,
    /// The policy rejected the operation.
    NotAllowed(String),
    /// The request did not match the action schema.
    InvalidInput(String),
    /// The transport failed before a provider response arrived.
    Transport(String),
    /// The provider returned an error status.
    Provider {
        /// HTTP status returned by the provider.
        status: u16,
        /// Provider message, already trimmed for display.
        message: String,
    },
    /// The provider or action is not supported by this build.
    Unsupported(String),
}

impl fmt::Display for ConnectorError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::AuthRequired => write!(formatter, "authentication required"),
            Self::AuthExpired => write!(formatter, "authentication expired"),
            Self::NotAllowed(reason) => write!(formatter, "not allowed: {reason}"),
            Self::InvalidInput(reason) => write!(formatter, "invalid input: {reason}"),
            Self::Transport(reason) => write!(formatter, "transport error: {reason}"),
            Self::Provider { status, message } => {
                write!(formatter, "provider error {status}: {message}")
            }
            Self::Unsupported(reason) => write!(formatter, "unsupported: {reason}"),
        }
    }
}

impl std::error::Error for ConnectorError {}

/// Context passed to a single connector execution.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ExecCtx {
    /// Account the execution runs for.
    pub account_id: String,
    /// Identifier used to correlate logs and cancellation.
    pub request_id: String,
    /// Wall-clock deadline for the call, in milliseconds since the epoch.
    pub deadline_ms: u64,
}
