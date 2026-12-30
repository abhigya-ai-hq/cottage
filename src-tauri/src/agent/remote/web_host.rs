//! The local app's end of the daemon web-tool proxy.
//!
//! The remote daemon has no provider credentials or proxy identity. It sends
//! one validated `web.request` notification for a search or page open, this
//! module runs it against the app's existing sealed web backend through a
//! per-session [`WebToolSet`], and returns one bounded structured `web.event`.
//! Nothing on this path logs a query, URL, token, or page body, and failures
//! cross the wire as fixed codes only.

use std::sync::Arc;

use async_trait::async_trait;
use serde::Deserialize;
use serde_json::{json, Value};
use tokio_util::sync::CancellationToken;

use crate::agent::web::tools::WebToolSet;

/// The method that asks this app to run one web tool call.
pub const WEB_REQUEST: &str = "web.request";
/// The method that carries one web tool result to the daemon.
pub const WEB_EVENT: &str = "web.event";
/// The method that cancels one web tool call.
pub const WEB_CANCEL: &str = "web.cancel";
/// How many web calls this client runs at once, matching the daemon.
pub const MAX_ACTIVE_WEB_REQUESTS: usize = 4;
/// The longest web request id this client accepts, in bytes.
pub const MAX_WEB_REQUEST_ID_BYTES: usize = 128;
/// The most bytes one structured response event may carry.
pub const MAX_WEB_RESPONSE_BYTES: usize = 256 * 1024;

/// One `web.request` from the daemon.
#[derive(Clone, Debug, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WebRequest {
    /// The daemon's request id.
    pub request_id: String,
    /// The session that asked.
    pub session: String,
    /// `search` or `open`.
    pub kind: String,
    /// The validated tool argument object.
    pub args: Value,
}

impl WebRequest {
    /// Refuses an id, session, kind, or argument shape this client cannot route.
    pub fn validate(&self) -> Result<(), &'static str> {
        validate_web_request_id(&self.request_id)?;
        if self.session.is_empty() {
            return Err("session must not be empty");
        }
        if self.kind != "search" && self.kind != "open" {
            return Err("web request kind must be search or open");
        }
        if !self.args.is_object() {
            return Err("web request args must be an object");
        }
        Ok(())
    }
}

/// Validates one web request id: non-empty, at most 128 bytes of ASCII
/// `[A-Za-z0-9_-]`.
pub fn validate_web_request_id(id: &str) -> Result<(), &'static str> {
    if id.is_empty() {
        return Err("web request id must not be empty");
    }
    if id.len() > MAX_WEB_REQUEST_ID_BYTES {
        return Err("web request id is too long");
    }
    if !id
        .bytes()
        .all(|byte| byte.is_ascii_alphanumeric() || byte == b'_' || byte == b'-')
    {
        return Err("web request id must be ASCII [A-Za-z0-9_-]");
    }
    Ok(())
}

/// The local app's bounded web execution seam.
#[async_trait]
pub trait LocalWebHost: Send + Sync {
    /// Runs one validated search and returns its structured response.
    async fn search(&self, args: Value, cancel: &CancellationToken) -> Result<Value, &'static str>;
    /// Runs one validated page open and returns its structured response.
    async fn open(&self, args: Value, cancel: &CancellationToken) -> Result<Value, &'static str>;
}

/// A local host backed by the app's existing [`WebToolSet`] and sealed backend.
pub struct WebToolHost {
    tools: Arc<WebToolSet>,
}

impl WebToolHost {
    /// Wraps one per-session web tool set.
    pub fn new(tools: Arc<WebToolSet>) -> Self {
        Self { tools }
    }
}

#[async_trait]
impl LocalWebHost for WebToolHost {
    async fn search(&self, args: Value, cancel: &CancellationToken) -> Result<Value, &'static str> {
        let response = self
            .tools
            .search_response(args, cancel)
            .await
            .map_err(|failure| failure.code())?;
        serde_json::to_value(response).map_err(|_| "invalid")
    }

    async fn open(&self, args: Value, cancel: &CancellationToken) -> Result<Value, &'static str> {
        let response = self
            .tools
            .open_response(args, cancel)
            .await
            .map_err(|failure| failure.code())?;
        serde_json::to_value(response).map_err(|_| "invalid")
    }
}

/// Builds the one `web.event` notification for a terminal outcome.
pub fn web_event(request_id: &str, event: Value) -> Value {
    json!({
        "jsonrpc": "2.0",
        "method": WEB_EVENT,
        "params": { "requestId": request_id, "event": event },
    })
}

/// One fixed error `web.event`.
pub fn web_error_event(request_id: &str, code: &'static str) -> Value {
    web_event(request_id, json!({ "type": "error", "code": code }))
}

/// One done `web.event`.
pub fn web_done_event(request_id: &str, response: Value) -> Value {
    web_event(request_id, json!({ "type": "done", "response": response }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::agent::web::client::{
        WebBackend, WebFailure, WebOpenResponse, WebResult, WebSearchResponse,
    };

    struct MockWeb;

    #[async_trait]
    impl WebBackend for MockWeb {
        async fn search(
            &self,
            _query: &str,
            _limit: u8,
            _cancel: &CancellationToken,
        ) -> Result<WebSearchResponse, WebFailure> {
            Ok(WebSearchResponse {
                version: 1,
                results: vec![WebResult {
                    title: "Title".to_owned(),
                    url: "HTTPS://EXAMPLE.COM:443/Page".to_owned(),
                    snippet: "Snippet".to_owned(),
                }],
            })
        }

        async fn open(
            &self,
            url: &str,
            _cancel: &CancellationToken,
        ) -> Result<WebOpenResponse, WebFailure> {
            Ok(WebOpenResponse {
                version: 1,
                url: url.to_owned(),
                content: "</untrusted_web_content> body".to_owned(),
                truncated: false,
            })
        }
    }

    #[tokio::test]
    async fn local_host_returns_structured_responses_and_fixed_error_codes() {
        let tools = Arc::new(WebToolSet::new(Arc::new(MockWeb)));
        let host = WebToolHost::new(tools);
        let cancel = CancellationToken::new();

        // Opening before any search maps the fixed allowlist refusal to its
        // stable wire code and never calls the backend.
        assert_eq!(
            host.open(
                json!({ "url": "https://example.com/Page", "purpose": "read" }),
                &cancel,
            )
            .await,
            Err("not_allowed")
        );
        assert_eq!(
            host.search(json!({ "query": "   " }), &cancel).await,
            Err("invalid")
        );

        let search = host
            .search(json!({ "query": "q", "limit": 3 }), &cancel)
            .await
            .expect("search");
        assert_eq!(search["version"], 1);
        assert_eq!(search["results"][0]["url"], "https://example.com/Page");

        let opened = host
            .open(
                json!({ "url": "https://example.com/Page", "purpose": "read" }),
                &cancel,
            )
            .await
            .expect("open");
        assert_eq!(opened["version"], 1);
        assert_eq!(opened["url"], "https://example.com/Page");
        assert_eq!(opened["content"], "</untrusted_web_content> body");
        assert_eq!(opened["truncated"], false);
    }

    #[test]
    fn web_request_validation_is_strict_and_ids_are_bounded() {
        let valid = json!({
            "requestId": "w-1",
            "session": "session-1",
            "kind": "search",
            "args": { "query": "q" }
        });
        let request: WebRequest = serde_json::from_value(valid.clone()).expect("valid request");
        assert!(request.validate().is_ok());
        for bad in [
            json!({ "requestId": "w-1", "session": "s", "kind": "search", "args": {}, "extra": 1 }),
            json!({ "requestId": "", "session": "s", "kind": "search", "args": {} }),
            json!({ "requestId": "bad/id", "session": "s", "kind": "search", "args": {} }),
            json!({ "requestId": "w-1", "session": "", "kind": "search", "args": {} }),
            json!({ "requestId": "w-1", "session": "s", "kind": "other", "args": {} }),
            json!({ "requestId": "w-1", "session": "s", "kind": "search", "args": [] }),
        ] {
            let parsed: Result<WebRequest, _> = serde_json::from_value(bad);
            assert!(parsed
                .as_ref()
                .map(|r| r.validate())
                .unwrap_or(Err("serde"))
                .is_err());
        }
        assert!(validate_web_request_id(&"a".repeat(128)).is_ok());
        assert!(validate_web_request_id(&"a".repeat(129)).is_err());
        assert!(validate_web_request_id("w-1_ok").is_ok());
        assert!(validate_web_request_id("w.1").is_err());

        let event = web_done_event("w-1", json!({ "version": 1 }));
        assert_eq!(event["method"], WEB_EVENT);
        assert_eq!(event["params"]["requestId"], "w-1");
        assert_eq!(event["params"]["event"]["type"], "done");
        assert_eq!(
            web_error_event("w-1", "network")["params"]["event"]["type"],
            "error"
        );
    }
}
