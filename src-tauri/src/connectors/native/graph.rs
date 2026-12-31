//! Shared Microsoft Graph verification for the native Microsoft connectors.
//!
//! OneDrive, Outlook, and Teams all store a Microsoft Graph token after OAuth
//! exchange. Before the token is stored, connect asks Graph who owns it so the
//! account can be labelled and a bad token is refused. The live request goes
//! through [`GraphTransport`] so tests never touch the network, and no error
//! carries the token or the request URL.

use std::future::Future;
use std::pin::Pin;
use std::time::Duration;

use serde_json::Value;

use super::super::types::ConnectorError;

/// The Graph endpoint that names the signed-in account.
const VERIFY_URL: &str =
    "https://graph.microsoft.com/v1.0/me?$select=id,displayName,userPrincipalName,mail";
/// Request timeout for the verification call.
const REQUEST_TIMEOUT: Duration = Duration::from_secs(20);
/// Label used when Graph returns no usable account fields.
const FALLBACK_LABEL: &str = "Microsoft account";
/// Longest provider message kept in an error.
const MAX_ERROR_MESSAGE: usize = 300;

/// Verifies a Microsoft Graph token and returns the account label.
pub async fn verify(token: &str) -> Result<String, ConnectorError> {
    // Build through the host's verified client. A failure keeps `None`, so the
    // call reports a network failure instead of falling back to an unverified
    // client with a weaker TLS backend on Android.
    let transport = LiveGraph {
        client: crate::tls::client(REQUEST_TIMEOUT).ok(),
    };
    verify_with(&transport, token).await
}

/// Runs verification over a supplied transport, so tests need no network.
async fn verify_with<T: GraphTransport>(
    transport: &T,
    token: &str,
) -> Result<String, ConnectorError> {
    let (status, body) = transport.get(VERIFY_URL, token).await?;
    parse_verify_response(status, &body)
}

/// One GET against Graph, returning the status and response text.
trait GraphTransport {
    fn get<'a>(
        &'a self,
        url: &'a str,
        token: &'a str,
    ) -> Pin<Box<dyn Future<Output = Result<(u16, String), ConnectorError>> + Send + 'a>>;
}

/// The real Graph transport: the host's TLS client or the reason it is absent.
struct LiveGraph {
    client: Option<reqwest::Client>,
}

impl GraphTransport for LiveGraph {
    fn get<'a>(
        &'a self,
        url: &'a str,
        token: &'a str,
    ) -> Pin<Box<dyn Future<Output = Result<(u16, String), ConnectorError>> + Send + 'a>> {
        let client = self.client.clone();
        let url = url.to_string();
        let token = token.to_string();
        Box::pin(async move {
            let client = client.ok_or_else(|| ConnectorError::Transport("network".to_string()))?;
            // The transport error is dropped because its display includes the
            // URL, and the URL carries a query string.
            let response = client
                .get(url)
                .timeout(REQUEST_TIMEOUT)
                .header(reqwest::header::AUTHORIZATION, format!("Bearer {token}"))
                .header(reqwest::header::ACCEPT, "application/json")
                .send()
                .await
                .map_err(|_| ConnectorError::Transport("network".to_string()))?;
            let status = response.status().as_u16();
            let body = response
                .text()
                .await
                .map_err(|_| ConnectorError::Transport("network".to_string()))?;
            Ok((status, body))
        })
    }
}

/// Turns one verification response into the account label or an error.
fn parse_verify_response(status: u16, body: &str) -> Result<String, ConnectorError> {
    if !(200..300).contains(&status) {
        return Err(provider_error(status, body));
    }
    let value: Value = serde_json::from_str(body).map_err(|_| ConnectorError::Provider {
        status,
        message: "malformed provider response".to_string(),
    })?;
    Ok(account_label(&value))
}

/// Chooses the first usable account label from a `/me` response.
fn account_label(value: &Value) -> String {
    for field in ["mail", "userPrincipalName", "displayName", "id"] {
        if let Some(text) = value.get(field).and_then(Value::as_str) {
            let trimmed = text.trim();
            if !trimmed.is_empty() {
                return trimmed.to_string();
            }
        }
    }
    FALLBACK_LABEL.to_string()
}

/// Maps a failed status to the error the caller sees.
///
/// Only Graph's own message fields are kept, so the body can never be echoed
/// wholesale through this path.
fn provider_error(status: u16, body: &str) -> ConnectorError {
    if status == 401 {
        return ConnectorError::AuthExpired;
    }
    let message = serde_json::from_str::<Value>(body)
        .ok()
        .and_then(|value| {
            value
                .get("error")
                .and_then(|error| error.get("message"))
                .and_then(Value::as_str)
                .or_else(|| value.get("message").and_then(Value::as_str))
                .map(|message| truncate(message.trim(), MAX_ERROR_MESSAGE))
        })
        .filter(|message| !message.is_empty())
        .unwrap_or_else(|| "request failed".to_string());
    ConnectorError::Provider { status, message }
}

/// Shortens a message without splitting a character.
fn truncate(value: &str, limit: usize) -> String {
    if value.len() <= limit {
        return value.to_string();
    }
    let mut end = limit;
    while !value.is_char_boundary(end) {
        end -= 1;
    }
    value[..end].to_string()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Mutex;

    struct FakeGraph {
        reply: Result<(u16, String), ConnectorError>,
        requests: Mutex<Vec<(String, String)>>,
    }

    impl FakeGraph {
        fn status(status: u16, body: &str) -> Self {
            Self {
                reply: Ok((status, body.to_string())),
                requests: Mutex::new(Vec::new()),
            }
        }

        fn transport_failure() -> Self {
            Self {
                reply: Err(ConnectorError::Transport("network".to_string())),
                requests: Mutex::new(Vec::new()),
            }
        }

        fn requests(&self) -> Vec<(String, String)> {
            self.requests
                .lock()
                .unwrap_or_else(|error| error.into_inner())
                .clone()
        }
    }

    impl GraphTransport for FakeGraph {
        fn get<'a>(
            &'a self,
            url: &'a str,
            token: &'a str,
        ) -> Pin<Box<dyn Future<Output = Result<(u16, String), ConnectorError>> + Send + 'a>>
        {
            self.requests
                .lock()
                .unwrap_or_else(|error| error.into_inner())
                .push((url.to_string(), token.to_string()));
            let reply = self.reply.clone();
            Box::pin(async move { reply })
        }
    }

    #[tokio::test]
    async fn calls_me_with_the_bearer_token_and_returns_the_account_label() {
        let fake = FakeGraph::status(
            200,
            r#"{"id":"user-1","displayName":"Ada Lovelace","userPrincipalName":"ada@example.test","mail":"ada@example.test"}"#,
        );
        let label = verify_with(&fake, "graph-token").await.unwrap();

        assert_eq!(label, "ada@example.test");
        assert_eq!(
            fake.requests(),
            vec![(VERIFY_URL.to_string(), "graph-token".to_string())]
        );
        assert_eq!(
            VERIFY_URL,
            "https://graph.microsoft.com/v1.0/me?$select=id,displayName,userPrincipalName,mail"
        );
    }

    #[test]
    fn the_label_falls_back_through_the_me_fields_and_then_a_constant() {
        assert_eq!(
            account_label(&serde_json::json!({
                "mail": "  ",
                "userPrincipalName": "ada@example.test",
                "displayName": "Ada"
            })),
            "ada@example.test"
        );
        assert_eq!(
            account_label(&serde_json::json!({"displayName": "Ada", "id": "user-1"})),
            "Ada"
        );
        assert_eq!(
            account_label(&serde_json::json!({"id": "user-1"})),
            "user-1"
        );
        assert_eq!(account_label(&serde_json::json!({})), FALLBACK_LABEL);
        assert_eq!(account_label(&serde_json::json!(null)), FALLBACK_LABEL);
    }

    #[test]
    fn non_json_and_error_shapes_map_to_safe_errors() {
        match parse_verify_response(200, "not json") {
            Err(ConnectorError::Provider { status, message }) => {
                assert_eq!(status, 200);
                assert_eq!(message, "malformed provider response");
            }
            other => panic!("unexpected {other:?}"),
        }

        assert_eq!(
            parse_verify_response(
                401,
                r#"{"error":{"code":"InvalidAuthenticationToken","message":"Access token has expired."}}"#
            ),
            Err(ConnectorError::AuthExpired)
        );

        match parse_verify_response(
            403,
            r#"{"error":{"code":"Authorization_RequestDenied","message":"Insufficient privileges."}}"#,
        ) {
            Err(ConnectorError::Provider { status, message }) => {
                assert_eq!(status, 403);
                assert_eq!(message, "Insufficient privileges.");
            }
            other => panic!("unexpected {other:?}"),
        }

        let long = "x".repeat(400);
        let body = serde_json::json!({"error": {"message": long}}).to_string();
        match parse_verify_response(500, &body) {
            Err(ConnectorError::Provider { status, message }) => {
                assert_eq!(status, 500);
                assert!(message.len() <= MAX_ERROR_MESSAGE);
                assert!(!message.is_empty());
            }
            other => panic!("unexpected {other:?}"),
        }

        match parse_verify_response(404, "plain text failure") {
            Err(ConnectorError::Provider { status, message }) => {
                assert_eq!(status, 404);
                assert_eq!(message, "request failed");
            }
            other => panic!("unexpected {other:?}"),
        }
    }

    #[tokio::test]
    async fn transport_failure_and_a_missing_client_report_network() {
        let fake = FakeGraph::transport_failure();
        assert_eq!(
            verify_with(&fake, "token").await,
            Err(ConnectorError::Transport("network".to_string()))
        );

        let missing = LiveGraph { client: None };
        assert_eq!(
            verify_with(&missing, "token").await,
            Err(ConnectorError::Transport("network".to_string()))
        );
    }
}
