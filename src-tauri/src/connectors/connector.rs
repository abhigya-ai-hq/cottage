//! The connector trait and the registry that holds live connectors.
//!
//! A connector is one provider the person has connected: a native REST client,
//! or a vendor-hosted MCP server. Both present the same surface to the agent,
//! so the tool gate and the chat trace do not care which one runs a call.

use std::collections::HashMap;
use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;

use serde_json::Value;

use crate::connectors::types::{ConnectorAction, ConnectorError, ExecCtx};

/// A boxed future returned by a connector.
///
/// The trait avoids `async-trait` so a connector can borrow its context for the
/// length of one call without an extra allocation per method.
pub type ConnectorFuture<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

/// One connected provider.
pub trait Connector: Send + Sync {
    /// The catalog id, matching `catalog::CatalogEntry::id`.
    fn id(&self) -> &'static str;

    /// The actions this connection currently offers.
    ///
    /// Native connectors return a fixed list. MCP connectors return what the
    /// server reported at connect time.
    fn actions(&self) -> Vec<ConnectorAction>;

    /// Run one action.
    fn execute<'a>(
        &'a self,
        context: &'a ExecCtx,
        action: &'a str,
        input: Value,
    ) -> ConnectorFuture<'a, Result<Value, ConnectorError>>;

    /// Discard the credential, at the provider when the provider supports it.
    fn revoke<'a>(
        &'a self,
        context: &'a ExecCtx,
    ) -> ConnectorFuture<'a, Result<(), ConnectorError>>;
}

/// The connectors available in this session, by catalog id.
#[derive(Default, Clone)]
pub struct ConnectorRegistry {
    connectors: HashMap<&'static str, Arc<dyn Connector>>,
}

impl ConnectorRegistry {
    /// An empty registry.
    pub fn new() -> Self {
        Self::default()
    }

    /// Add a connector, replacing any connector already registered under the
    /// same id. The last registration for an id wins, because a reconnect
    /// produces a new instance with a fresh token.
    pub fn insert(&mut self, connector: Arc<dyn Connector>) {
        self.connectors.insert(connector.id(), connector);
    }

    /// Look up a connector by id.
    pub fn get(&self, id: &str) -> Option<Arc<dyn Connector>> {
        self.connectors.get(id).cloned()
    }

    /// Remove a connector, returning it when present.
    pub fn remove(&mut self, id: &str) -> Option<Arc<dyn Connector>> {
        self.connectors.remove(id)
    }

    /// The registered ids, sorted, for rendering and tests.
    pub fn ids(&self) -> Vec<&'static str> {
        let mut ids: Vec<&'static str> = self.connectors.keys().copied().collect();
        ids.sort_unstable();
        ids
    }

    /// Whether no connector is registered.
    pub fn is_empty(&self) -> bool {
        self.connectors.is_empty()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::connectors::types::ActionEffect;

    struct Stub {
        id: &'static str,
        reply: Value,
    }

    impl Connector for Stub {
        fn id(&self) -> &'static str {
            self.id
        }

        fn actions(&self) -> Vec<ConnectorAction> {
            vec![ConnectorAction {
                name: "stub_read".to_string(),
                description: "Read a stub value.".to_string(),
                input_schema: serde_json::json!({"type": "object"}),
                effect: ActionEffect::Read,
            }]
        }

        fn execute<'a>(
            &'a self,
            _context: &'a ExecCtx,
            action: &'a str,
            _input: Value,
        ) -> ConnectorFuture<'a, Result<Value, ConnectorError>> {
            let reply = if action == "stub_read" {
                Ok(self.reply.clone())
            } else {
                Err(ConnectorError::NotAllowed(action.to_string()))
            };
            Box::pin(async move { reply })
        }

        fn revoke<'a>(
            &'a self,
            _context: &'a ExecCtx,
        ) -> ConnectorFuture<'a, Result<(), ConnectorError>> {
            Box::pin(async { Ok(()) })
        }
    }

    fn context() -> ExecCtx {
        ExecCtx {
            account_id: "account".to_string(),
            request_id: "request".to_string(),
            deadline_ms: 0,
        }
    }

    #[test]
    fn insert_then_get_returns_the_connector() {
        let mut registry = ConnectorRegistry::new();
        registry.insert(Arc::new(Stub {
            id: "stub",
            reply: serde_json::json!({"ok": true}),
        }));

        assert!(!registry.is_empty());
        assert_eq!(registry.ids(), vec!["stub"]);
        assert!(registry.get("stub").is_some());
        assert!(registry.get("other").is_none());
    }

    #[test]
    fn a_reconnect_replaces_the_previous_instance() {
        let mut registry = ConnectorRegistry::new();
        registry.insert(Arc::new(Stub {
            id: "stub",
            reply: serde_json::json!({"generation": 1}),
        }));
        registry.insert(Arc::new(Stub {
            id: "stub",
            reply: serde_json::json!({"generation": 2}),
        }));

        assert_eq!(registry.ids(), vec!["stub"]);
        assert_eq!(registry.connectors.len(), 1);
    }

    #[test]
    fn remove_returns_the_connector_once() {
        let mut registry = ConnectorRegistry::new();
        registry.insert(Arc::new(Stub {
            id: "stub",
            reply: Value::Null,
        }));

        assert!(registry.remove("stub").is_some());
        assert!(registry.remove("stub").is_none());
        assert!(registry.is_empty());
    }
}
