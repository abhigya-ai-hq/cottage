//! The live model link a session's agent streams through.
//!
//! Each session owns one [`Link`]. The connection serving that session
//! installs its bridge, and only another connection addressing the same
//! session replaces it. The agent holds the link, not a copy of one bridge, so
//! a session that outlives its connection resolves the current bridge on its
//! next stream and its events follow the same path. An in-flight stream keeps
//! the bridge it opened with; when that connection is gone the stream fails
//! with a fixed error instead of hanging.

use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

use serde_json::Value;
use tokio::sync::mpsc;

use crate::model::ModelBridge;
use crate::web::{WebBridge, WebBridgeLimits};

/// One connection's bridge and notification queue.
#[derive(Clone)]
pub struct Attached {
    /// Which attach installed this entry.
    generation: u64,
    /// The bridge that opens and routes model streams.
    bridge: ModelBridge,
    /// The bridge that proxies web tool calls to the desktop.
    web: WebBridge,
    /// The queue session events travel on.
    notifications: mpsc::Sender<Value>,
}

impl Attached {
    /// The bridge that opens and routes model streams.
    pub fn bridge(&self) -> &ModelBridge {
        &self.bridge
    }

    /// The bridge that proxies web tool calls to the desktop.
    pub fn web(&self) -> &WebBridge {
        &self.web
    }

    /// The queue session events travel on.
    pub fn notifications(&self) -> &mpsc::Sender<Value> {
        &self.notifications
    }
}

/// The slot that holds the current connection's [`Attached`].
pub struct Link {
    generation: AtomicU64,
    current: Mutex<Option<Attached>>,
    /// Counts every change to `current`, so a waiter learns an answer sent to
    /// one connection cannot arrive.
    ///
    /// A watch, not a notification: a clear that happens between a waiter's
    /// check and its wait is still observed, because the value is retained.
    changed: tokio::sync::watch::Sender<u64>,
}

impl Default for Link {
    fn default() -> Self {
        let (changed, _receiver) = tokio::sync::watch::channel(0);
        Self {
            generation: AtomicU64::new(0),
            current: Mutex::new(None),
            changed,
        }
    }
}

impl Link {
    /// An empty link.
    pub fn new() -> Self {
        Self::default()
    }

    /// Installs `bridge` as the connection that carries model streams, and
    /// returns the generation that may clear it.
    pub fn attach(&self, bridge: ModelBridge, notifications: mpsc::Sender<Value>) -> u64 {
        let web = WebBridge::new(notifications.clone(), WebBridgeLimits::default());
        self.attach_with_web(bridge, web, notifications)
    }

    /// Installs a model bridge and its matching per-connection web bridge.
    pub fn attach_with_web(
        &self,
        bridge: ModelBridge,
        web: WebBridge,
        notifications: mpsc::Sender<Value>,
    ) -> u64 {
        let generation = self.generation.fetch_add(1, Ordering::AcqRel) + 1;
        *lock(&self.current) = Some(Attached {
            generation,
            bridge,
            web,
            notifications,
        });
        let _ = self.changed.send(generation);
        generation
    }

    /// Clears the link when `generation` still owns it, so a closing
    /// connection cannot clear the link a newer one installed.
    pub fn clear(&self, generation: u64) {
        let mut current = lock(&self.current);
        if current
            .as_ref()
            .is_some_and(|attached| attached.generation == generation)
        {
            *current = None;
            let _ = self.changed.send(generation);
        }
    }

    /// A receiver that resolves whenever the link is attached or cleared.
    ///
    /// A waiter subscribes before it sends its last event, so a clear that
    /// lands before its wait is still seen as a change.
    pub fn changes(&self) -> tokio::sync::watch::Receiver<u64> {
        self.changed.subscribe()
    }

    /// The live link, if a connection is attached.
    pub fn current(&self) -> Option<Attached> {
        lock(&self.current).clone()
    }

    /// The generation of the current attachment, if any.
    ///
    /// A connection checks this before re-attaching so serving another request
    /// for the session it already owns does not look like a connection change
    /// to a waiting approval.
    pub fn current_generation(&self) -> Option<u64> {
        lock(&self.current)
            .as_ref()
            .map(|attached| attached.generation)
    }

    /// The live link, shared, for an agent that outlives one connection.
    pub fn shared(self) -> Arc<Self> {
        Arc::new(self)
    }
}

fn lock<T>(mutex: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|error| error.into_inner())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn bridge() -> (ModelBridge, mpsc::Receiver<Value>) {
        let (outbound, inbound) = mpsc::channel(8);
        (
            ModelBridge::new(outbound, crate::model::BridgeLimits::default()),
            inbound,
        )
    }

    #[tokio::test]
    async fn an_attached_link_is_current_and_a_stale_clear_is_ignored() {
        let link = Link::new();
        let (first, _first_in) = bridge();
        let (sender, _queue) = mpsc::channel(8);
        let generation = link.attach(first, sender);

        let (second, _second_in) = bridge();
        let (sender, _queue) = mpsc::channel(8);
        let newer = link.attach(second, sender);

        // The first connection closing does not clear the newer link.
        link.clear(generation);
        assert!(link.current().is_some());

        link.clear(newer);
        assert!(link.current().is_none());
    }
}
