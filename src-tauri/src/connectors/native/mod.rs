//! Native connectors.
//!
//! A native connector is a provider that hosts no MCP server, so there is
//! nothing to hand a tool list to and nothing to proxy a call through. Each one
//! declares its own fixed action list and owns its HTTP calls; the registry,
//! the policy, and the tool gate treat it exactly like an MCP connection.

use std::sync::Arc;

use super::connector::Connector;
use super::types::ConnectorError;

pub mod azure;
pub mod github;
pub mod graph;
pub mod meet;
pub mod onedrive;
pub mod outlook;
pub mod teams;

/// Builds the native connector for a provider, when it has an implementation.
pub fn connector(provider: &'static str, token: &str) -> Option<Arc<dyn Connector>> {
    match provider {
        "github" => Some(Arc::new(github::GithubConnector::new(token.to_string()))),
        "onedrive" => onedrive::connector(token),
        "outlook" => outlook::connector(token),
        "microsoft_teams" => teams::connector(token),
        "google_meet" => meet::connector(token),
        "azure" => azure::connector(token),
        _ => None,
    }
}

/// Verifies a freshly issued token and returns its account label.
///
/// Microsoft Graph providers share one verifier; each native provider that is
/// not implemented yet reports `Unsupported`, so the connect flow refuses the
/// token instead of storing something it could not verify.
pub async fn verify(provider: &str, token: &str) -> Result<String, ConnectorError> {
    match provider {
        "onedrive" | "outlook" | "microsoft_teams" => graph::verify(token).await,
        "google_meet" => meet::verify(token).await,
        "azure" => azure::verify(token).await,
        _ => Err(ConnectorError::Unsupported(format!(
            "token verification is not available for {provider}"
        ))),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn connector_dispatches_github_and_unknown_is_absent() {
        assert!(connector("github", "token").is_some());
        assert!(connector("notion", "token").is_none());
    }

    #[tokio::test]
    async fn verification_reports_unsupported_for_github_and_unknown() {
        for provider in ["github", "notion"] {
            assert!(
                matches!(
                    verify(provider, "token").await,
                    Err(ConnectorError::Unsupported(_))
                ),
                "{provider}"
            );
        }
    }
}
