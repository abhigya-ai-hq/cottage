//! Service-level tests for the control core. They run against an in-memory
//! relay hub: real relay frames and real crypto between two services, with no
//! sockets and no network.

use std::collections::HashMap;
use std::path::Path;
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use async_trait::async_trait;
use serde_json::{json, Map, Value};
use tokio::sync::mpsc;

use super::crypto::{decode_key, Ephemeral, HandshakeMessage, Identity};
use super::protocol::{
    ControlConfigureInput, ControlError, HostCapabilities, HostKind, HostSessionSummary,
    InnerMessage, PeerKeyInput, PresencePayload, SessionStatus,
};
use super::relay::{RelayChannel, RelayEvent, RelayReceiver, RelaySender, RelayTransport};
use super::service::{
    next_attempt_after_close, test_hooks, ControlEventSink, ControlService, HostAdapter,
    HostRequestContext, TokenProvider, EVENT_CONTROL_EVENT, EVENT_PRESENCE, EVENT_STATUS,
    MAX_PEER_OUTBOX,
};

#[derive(Default)]
struct CaptureEvents {
    events: Mutex<Vec<(String, Value)>>,
}

impl ControlEventSink for CaptureEvents {
    fn emit(&self, event: &str, payload: Value) {
        self.events
            .lock()
            .unwrap()
            .push((event.to_string(), payload));
    }
}

impl CaptureEvents {
    fn snapshot(&self) -> Vec<(String, Value)> {
        self.events.lock().unwrap().clone()
    }

    fn last(&self, event: &str) -> Option<Value> {
        self.snapshot()
            .into_iter()
            .rev()
            .find(|(name, _)| name == event)
            .map(|(_, value)| value)
    }
}

struct Conn {
    device_id: Option<String>,
    capabilities: HostCapabilities,
    tx: mpsc::UnboundedSender<RelayEvent>,
}

struct HubState {
    next_conn: u64,
    conns: HashMap<u64, Conn>,
}

impl Default for HubState {
    fn default() -> Self {
        Self {
            next_conn: 0,
            conns: HashMap::new(),
        }
    }
}

#[derive(Default)]
struct FakeHub {
    state: Mutex<HubState>,
    hellos: Mutex<Vec<Value>>,
    frames: Mutex<Vec<Value>>,
    hold_hello: AtomicBool,
    hold_frames: AtomicBool,
    fail_sends: AtomicU32,
    reject_frames_delay_ms: Mutex<Option<u64>>,
}

impl FakeHub {
    fn new() -> Arc<Self> {
        Arc::new(Self::default())
    }

    fn hello_messages(&self) -> Vec<Value> {
        self.hellos.lock().unwrap().clone()
    }

    fn connection_count(&self) -> usize {
        self.state.lock().unwrap().conns.len()
    }

    fn frame_log(&self) -> Vec<Value> {
        self.frames.lock().unwrap().clone()
    }

    fn set_hold_hello(&self, hold: bool) {
        self.hold_hello.store(hold, Ordering::SeqCst);
    }

    fn set_hold_frames(&self, hold: bool) {
        self.hold_frames.store(hold, Ordering::SeqCst);
    }

    fn fail_next_sends(&self, count: u32) {
        self.fail_sends.store(count, Ordering::SeqCst);
    }

    fn reject_frames_with_delay(&self, delay_ms: Option<u64>) {
        *self.reject_frames_delay_ms.lock().unwrap() = delay_ms;
    }

    fn send_raw(&self, device_id: &str, text: String) -> usize {
        let targets: Vec<mpsc::UnboundedSender<RelayEvent>> = self
            .state
            .lock()
            .unwrap()
            .conns
            .values()
            .filter(|conn| conn.device_id.as_deref() == Some(device_id))
            .map(|conn| conn.tx.clone())
            .collect();
        let count = targets.len();
        for tx in targets {
            let _ = tx.send(RelayEvent::Text(text.clone()));
        }
        count
    }

    fn inject_frame(&self, from: &str, to: &str, payload: &str) {
        let frame = json!({
            "type": "frame",
            "from": from,
            "id": "injected-frame",
            "payload": payload,
        });
        self.send_raw(to, frame.to_string());
    }

    fn handle_text(self: &Arc<Self>, conn_id: u64, text: &str) {
        let value: Value = match serde_json::from_str(text) {
            Ok(value) => value,
            Err(_) => return,
        };
        match value.get("type").and_then(Value::as_str) {
            Some("hello") => self.handle_hello(conn_id, &value, text),
            Some("frame") => self.handle_frame(conn_id, &value),
            _ => {}
        }
    }

    fn handle_hello(self: &Arc<Self>, conn_id: u64, value: &Value, raw: &str) {
        let Some(device_id) = value.get("deviceId").and_then(Value::as_str) else {
            return;
        };
        let capabilities: HostCapabilities = value
            .get("capabilities")
            .cloned()
            .and_then(|c| serde_json::from_value(c).ok())
            .unwrap_or_default();
        let (others, online, welcome) = {
            let mut state = self.state.lock().unwrap();
            let Some(conn) = state.conns.get_mut(&conn_id) else {
                return;
            };
            conn.device_id = Some(device_id.to_string());
            conn.capabilities = capabilities;
            let mut online = Vec::new();
            let mut others = Vec::new();
            for (other_id, conn) in &state.conns {
                if *other_id == conn_id {
                    continue;
                }
                if let Some(id) = &conn.device_id {
                    online.push(json!({
                        "deviceId": id,
                        "capabilities": conn.capabilities,
                    }));
                    others.push((*other_id, conn.tx.clone()));
                }
            }
            let welcome = json!({
                "type": "welcome",
                "v": 1,
                "deviceId": device_id,
                "online": online,
            });
            (others, online, welcome)
        };
        let _ = online;
        self.hellos.lock().unwrap().push(value.clone());
        if self.hold_hello.load(Ordering::SeqCst) {
            return;
        }
        let self_tx = {
            let state = self.state.lock().unwrap();
            state.conns.get(&conn_id).map(|c| c.tx.clone())
        };
        if let Some(tx) = self_tx {
            let _ = tx.send(RelayEvent::Text(welcome.to_string()));
        }
        let presence = json!({
            "type": "presence",
            "deviceId": device_id,
            "online": true,
            "capabilities": capabilities,
        });
        for (_, tx) in others {
            let _ = tx.send(RelayEvent::Text(presence.to_string()));
        }
        let _ = raw;
    }

    fn handle_frame(self: &Arc<Self>, conn_id: u64, value: &Value) {
        let (from, to, id, payload) = {
            let state = self.state.lock().unwrap();
            let Some(conn) = state.conns.get(&conn_id) else {
                return;
            };
            let Some(from) = conn.device_id.clone() else {
                return;
            };
            let Some(to) = value.get("to").and_then(Value::as_str) else {
                return;
            };
            let Some(id) = value.get("id").and_then(Value::as_str) else {
                return;
            };
            let Some(payload) = value.get("payload").and_then(Value::as_str) else {
                return;
            };
            (from, to.to_string(), id.to_string(), payload.to_string())
        };
        self.frames.lock().unwrap().push(json!({
            "from": from,
            "to": to,
            "id": id,
            "payload": payload,
        }));
        if let Some(delay_ms) = *self.reject_frames_delay_ms.lock().unwrap() {
            let self_tx = self
                .state
                .lock()
                .unwrap()
                .conns
                .get(&conn_id)
                .map(|c| c.tx.clone());
            if let Some(tx) = self_tx {
                let ack = json!({"type": "frame.ack", "id": id, "ok": false, "reason": "offline"});
                let _ = tx.send(RelayEvent::Text(ack.to_string()));
            }
            // Give the receiver task time to process the ack before send_text
            // returns, exercising the frame-id reservation race.
            std::thread::sleep(Duration::from_millis(delay_ms));
            return;
        }
        if self.hold_frames.load(Ordering::SeqCst) {
            return;
        }
        let (targets, ack_ok, self_tx) = {
            let state = self.state.lock().unwrap();
            let targets: Vec<mpsc::UnboundedSender<RelayEvent>> = state
                .conns
                .values()
                .filter(|conn| conn.device_id.as_deref() == Some(to.as_str()))
                .map(|conn| conn.tx.clone())
                .collect();
            let ack_ok = !targets.is_empty();
            let self_tx = state.conns.get(&conn_id).map(|c| c.tx.clone());
            (targets, ack_ok, self_tx)
        };
        if ack_ok {
            let frame = json!({
                "type": "frame",
                "from": from,
                "id": id,
                "payload": payload,
            });
            for tx in targets {
                let _ = tx.send(RelayEvent::Text(frame.to_string()));
            }
        }
        if let Some(tx) = self_tx {
            let ack = if ack_ok {
                json!({"type": "frame.ack", "id": id, "ok": true})
            } else {
                json!({"type": "frame.ack", "id": id, "ok": false, "reason": "offline"})
            };
            let _ = tx.send(RelayEvent::Text(ack.to_string()));
        }
    }

    fn drop_device(&self, device_id: &str, code: Option<u16>) {
        let mut state = self.state.lock().unwrap();
        let ids: Vec<u64> = state
            .conns
            .iter()
            .filter(|(_, conn)| conn.device_id.as_deref() == Some(device_id))
            .map(|(id, _)| *id)
            .collect();
        for id in ids {
            if let Some(conn) = state.conns.remove(&id) {
                let _ = conn.tx.send(RelayEvent::Closed {
                    code,
                    reason: Some("closed".into()),
                });
            }
        }
        let remaining: Vec<mpsc::UnboundedSender<RelayEvent>> =
            state.conns.values().map(|conn| conn.tx.clone()).collect();
        drop(state);
        let presence = json!({
            "type": "presence",
            "deviceId": device_id,
            "online": false,
            "capabilities": HostCapabilities::default(),
        });
        for tx in remaining {
            let _ = tx.send(RelayEvent::Text(presence.to_string()));
        }
    }
}

struct HubSender {
    hub: Arc<FakeHub>,
    conn_id: u64,
}

#[async_trait]
impl RelaySender for HubSender {
    async fn send_text(&mut self, text: String) -> Result<(), ControlError> {
        let remaining = self.hub.fail_sends.load(Ordering::SeqCst);
        if remaining > 0 {
            self.hub.fail_sends.store(remaining - 1, Ordering::SeqCst);
            return Err(ControlError::new(
                "transport_failed",
                "injected send failure",
            ));
        }
        self.hub.handle_text(self.conn_id, &text);
        Ok(())
    }

    async fn close(&mut self) {
        self.hub.drop_device_by_conn(self.conn_id, None);
    }
}

struct HubReceiver {
    rx: mpsc::UnboundedReceiver<RelayEvent>,
}

#[async_trait]
impl RelayReceiver for HubReceiver {
    async fn recv(&mut self) -> RelayEvent {
        self.rx.recv().await.unwrap_or(RelayEvent::Closed {
            code: None,
            reason: None,
        })
    }
}

impl FakeHub {
    fn drop_device_by_conn(&self, conn_id: u64, code: Option<u16>) {
        let mut state = self.state.lock().unwrap();
        let device_id = state
            .conns
            .get(&conn_id)
            .and_then(|conn| conn.device_id.clone());
        let removed = state.conns.remove(&conn_id);
        let still_online = device_id.as_ref().map(|id| {
            state
                .conns
                .values()
                .any(|conn| conn.device_id.as_deref() == Some(id.as_str()))
        });
        let remaining: Vec<mpsc::UnboundedSender<RelayEvent>> =
            state.conns.values().map(|conn| conn.tx.clone()).collect();
        drop(state);
        if let Some(conn) = removed {
            let _ = conn.tx.send(RelayEvent::Closed {
                code,
                reason: Some("closed".into()),
            });
        }
        if let Some(device_id) = device_id {
            // The relay reports offline only after the last socket for the
            // device is gone.
            if still_online == Some(true) {
                return;
            }
            let presence = json!({
                "type": "presence",
                "deviceId": device_id,
                "online": false,
                "capabilities": HostCapabilities::default(),
            });
            for tx in remaining {
                let _ = tx.send(RelayEvent::Text(presence.to_string()));
            }
        }
    }
}

impl Drop for HubSender {
    fn drop(&mut self) {
        // Dropping the connection half closes the fake socket, matching the
        // relay's disconnect presence broadcast.
        self.hub.drop_device_by_conn(self.conn_id, None);
    }
}

struct FakeTransport {
    hub: Arc<FakeHub>,
}

impl FakeTransport {
    fn new(hub: Arc<FakeHub>) -> Arc<Self> {
        Arc::new(Self { hub })
    }
}

#[async_trait]
impl RelayTransport for FakeTransport {
    async fn connect(&self, _url: &str) -> Result<RelayChannel, ControlError> {
        let conn_id = {
            let mut state = self.hub.state.lock().unwrap();
            state.next_conn += 1;
            state.next_conn
        };
        let (tx, rx) = mpsc::unbounded_channel();
        {
            let mut state = self.hub.state.lock().unwrap();
            state.conns.insert(
                conn_id,
                Conn {
                    device_id: None,
                    capabilities: HostCapabilities::default(),
                    tx,
                },
            );
        }
        Ok(RelayChannel {
            sender: Box::new(HubSender {
                hub: Arc::clone(&self.hub),
                conn_id,
            }),
            receiver: Box::new(HubReceiver { rx }),
        })
    }
}

fn configure_input(device_id: &str, user_id: &str) -> ControlConfigureInput {
    ControlConfigureInput {
        relay_url: "wss://relay.example.test/control/v1".into(),
        token: format!("token-{device_id}"),
        device_id: device_id.into(),
        user_id: user_id.into(),
        push_url: None,
        proxy_url: None,
    }
}

fn service_with(hub: &Arc<FakeHub>, dir: Option<&Path>) -> (ControlService, Arc<CaptureEvents>) {
    service_with_timeout(hub, dir, Duration::from_secs(10))
}

fn service_with_timeout(
    hub: &Arc<FakeHub>,
    dir: Option<&Path>,
    handshake_timeout: Duration,
) -> (ControlService, Arc<CaptureEvents>) {
    let events = Arc::new(CaptureEvents::default());
    let service = ControlService::with_parts_and_timeout(
        FakeTransport::new(Arc::clone(hub)),
        events.clone() as Arc<dyn ControlEventSink>,
        dir.map(Path::to_path_buf),
        handshake_timeout,
    );
    (service, events)
}

struct EchoAdapter {
    capabilities: HostCapabilities,
    seen: Mutex<Vec<(String, String, Value)>>,
    follow_up: Mutex<Option<Arc<dyn Fn(HostRequestContext, Value) + Send + Sync>>>,
}

impl EchoAdapter {
    fn new(capabilities: HostCapabilities) -> Arc<Self> {
        Arc::new(Self {
            capabilities,
            seen: Mutex::new(Vec::new()),
            follow_up: Mutex::new(None),
        })
    }

    fn seen(&self) -> Vec<(String, String, Value)> {
        self.seen.lock().unwrap().clone()
    }
}

#[async_trait]
impl HostAdapter for EchoAdapter {
    fn capabilities(&self) -> HostCapabilities {
        self.capabilities
    }

    async fn handle_request(
        &self,
        ctx: HostRequestContext,
        kind: &str,
        payload: Value,
    ) -> Result<Value, ControlError> {
        self.seen.lock().unwrap().push((
            ctx.controller_device_id.clone(),
            kind.to_string(),
            payload.clone(),
        ));
        let follow_up = self.follow_up.lock().unwrap().clone();
        if let Some(follow_up) = follow_up {
            follow_up(ctx, payload.clone());
        }
        if kind == "sessions.list" {
            let summary = HostSessionSummary {
                conversation_id: "conv-1".into(),
                title: "Hello".into(),
                status: SessionStatus::Idle,
                host_kind: HostKind::Local,
                host_alias: None,
                project_id: None,
            };
            Ok(json!({"sessions": [summary]}))
        } else {
            Ok(json!({"echo": payload}))
        }
    }
}

async fn wait_until<F: Fn() -> bool>(timeout: Duration, condition: F) -> bool {
    let deadline = tokio::time::Instant::now() + timeout;
    while tokio::time::Instant::now() < deadline {
        if condition() {
            return true;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    condition()
}

fn peer_keys(host: &ControlService, controller: &ControlService) -> Result<(), ControlError> {
    let host_key = host.identity()?.public_key;
    let controller_key = controller.identity()?.public_key;
    host.set_peer_keys(vec![PeerKeyInput {
        device_id: "controller".into(),
        control_key: controller_key,
    }])?;
    controller.set_peer_keys(vec![PeerKeyInput {
        device_id: "host".into(),
        control_key: host_key,
    }])?;
    Ok(())
}

#[test]
fn configure_validates_inputs_and_keeps_token_out_of_debug() {
    let hub = FakeHub::new();
    let (service, _events) = service_with(&hub, None);
    assert!(!service.status().configured);

    let mut bad = configure_input("host", "user-1");
    bad.relay_url = "https://relay.example.test".into();
    assert_eq!(service.configure(bad).unwrap_err().code, "invalid_url");

    let mut bad = configure_input("host", "user-1");
    bad.relay_url = "wss://".into();
    assert_eq!(service.configure(bad).unwrap_err().code, "invalid_url");

    let mut bad = configure_input("host", "user-1");
    bad.token = "   ".into();
    assert_eq!(service.configure(bad).unwrap_err().code, "invalid_token");

    let mut bad = configure_input("", "user-1");
    bad.device_id = String::new();
    assert_eq!(
        service.configure(bad).unwrap_err().code,
        "invalid_device_id"
    );

    let mut bad = configure_input("host", "user-1");
    bad.push_url = Some("ftp://push.example.test".into());
    assert_eq!(service.configure(bad).unwrap_err().code, "invalid_url");

    let mut bad = configure_input("host", "user-1");
    bad.proxy_url = Some("ftp://proxy.example.test".into());
    assert_eq!(service.configure(bad).unwrap_err().code, "invalid_url");

    let mut bad = configure_input("host", "user-1");
    bad.proxy_url = Some("https://user:pass@proxy.example.test".into());
    assert_eq!(service.configure(bad).unwrap_err().code, "invalid_url");

    let input = configure_input("host", "user-1");
    let debug = format!("{input:?}");
    assert!(!debug.contains("token-host"));
    assert!(debug.contains("<redacted>"));

    let mut good = configure_input("host", "user-1");
    good.relay_url = "ws://127.0.0.1:4405/control/v1".into();
    good.push_url = Some("https://push.example.test".into());
    good.proxy_url = Some("https://app.cottage.ai/".into());
    let status = service.configure(good).unwrap();
    assert!(status.configured);
    assert!(!status.connected);
    assert_eq!(status.device_id.as_deref(), Some("host"));
    assert_eq!(status.user_id.as_deref(), Some("user-1"));
    assert!(status.own_public_key.is_none());
    assert!(service.status().configured);
    assert_eq!(
        service.host_proxy_url().as_deref(),
        Some("https://app.cottage.ai/")
    );
}

#[test]
fn identity_is_per_user_reloaded_and_private_on_unix() {
    let dir = tempfile::tempdir().unwrap();
    let hub = FakeHub::new();
    let (service, _events) = service_with(&hub, Some(dir.path()));
    service
        .configure(configure_input("host", "user-a"))
        .unwrap();
    let first = service.identity().unwrap().public_key;
    assert_eq!(first.len(), 43);

    let files: Vec<_> = std::fs::read_dir(dir.path())
        .unwrap()
        .map(|entry| entry.unwrap().path())
        .collect();
    assert_eq!(files.len(), 1);
    let name = files[0].file_name().unwrap().to_string_lossy().to_string();
    assert!(name.starts_with("control_identity_"));
    assert!(name.ends_with(".json"));
    assert!(!name.contains("user-a"));

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = std::fs::metadata(&files[0]).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o600);
    }

    // A second service with the same user loads the same key.
    let (reloaded, _events) = service_with(&hub, Some(dir.path()));
    reloaded
        .configure(configure_input("host", "user-a"))
        .unwrap();
    assert_eq!(reloaded.identity().unwrap().public_key, first);

    // A different account gets its own file and key.
    let (other_user, _events) = service_with(&hub, Some(dir.path()));
    other_user
        .configure(configure_input("host", "user-b"))
        .unwrap();
    let second = other_user.identity().unwrap().public_key;
    assert_ne!(first, second);
    assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 2);

    // Stored private key and public key agree.
    let raw = std::fs::read_to_string(&files[0]).unwrap();
    let stored: Value = serde_json::from_str(&raw).unwrap();
    let public = stored.get("publicKey").and_then(Value::as_str).unwrap();
    assert_eq!(public, first);
    let private = stored.get("privateKey").and_then(Value::as_str).unwrap();
    let restored = Identity::from_bytes(decode_key(private).unwrap());
    assert_eq!(restored.public_key(), first);
}

#[test]
fn peer_keys_are_snapshot_scoped_and_never_override_own_key() {
    let hub = FakeHub::new();
    let dir = tempfile::tempdir().unwrap();
    let (service, _events) = service_with(&hub, Some(dir.path()));
    service
        .configure(configure_input("host", "user-a"))
        .unwrap();
    let own = service.identity().unwrap().public_key;
    let key = Identity::generate().public_key();
    let attacker = Identity::generate().public_key();

    assert!(service.get_peer_key("peer").unwrap().is_none());
    let bad = service
        .set_peer_keys(vec![PeerKeyInput {
            device_id: "peer".into(),
            control_key: "not-a-key".into(),
        }])
        .unwrap_err();
    assert_eq!(bad.code, "invalid_key");

    service
        .set_peer_keys(vec![
            PeerKeyInput {
                device_id: "peer".into(),
                control_key: key.clone(),
            },
            PeerKeyInput {
                device_id: "host".into(),
                control_key: attacker.clone(),
            },
        ])
        .unwrap();
    assert_eq!(
        service.get_peer_key("peer").unwrap().as_deref(),
        Some(key.as_str())
    );
    // An entry for this device is ignored; the own key comes only from the
    // local identity.
    assert_eq!(
        service.get_peer_key("host").unwrap().as_deref(),
        Some(own.as_str())
    );
    assert_eq!(
        service.status().own_public_key.as_deref(),
        Some(own.as_str())
    );
    assert_ne!(
        service.status().own_public_key.as_deref(),
        Some(attacker.as_str())
    );

    // The next snapshot replaces the map: absent peers are pruned.
    service.set_peer_keys(Vec::new()).unwrap();
    assert!(service.get_peer_key("peer").unwrap().is_none());
    assert_eq!(
        service.get_peer_key("host").unwrap().as_deref(),
        Some(own.as_str())
    );

    service
        .set_peer_keys(vec![PeerKeyInput {
            device_id: "peer".into(),
            control_key: key.clone(),
        }])
        .unwrap();
    // Reconfiguring the same account keeps the snapshot.
    service
        .configure(configure_input("host", "user-a"))
        .unwrap();
    assert_eq!(
        service.get_peer_key("peer").unwrap().as_deref(),
        Some(key.as_str())
    );

    // Switching accounts clears peer trust and the previous identity cache.
    service
        .configure(configure_input("host", "user-b"))
        .unwrap();
    assert!(service.get_peer_key("peer").unwrap().is_none());
    assert!(service.status().own_public_key.is_none());
}

#[test]
fn host_capabilities_merge_across_adapters() {
    let hub = FakeHub::new();
    let (service, _events) = service_with(&hub, None);
    assert_eq!(service.host_capabilities(), HostCapabilities::default());

    service.register_host_adapter(EchoAdapter::new(HostCapabilities {
        host: true,
        agent: true,
        ssh: false,
        push: false,
    }));
    service.register_host_adapter(EchoAdapter::new(HostCapabilities {
        host: false,
        agent: false,
        ssh: true,
        push: true,
    }));
    let caps = service.host_capabilities();
    assert!(caps.host && caps.agent && caps.ssh && caps.push);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn handshake_request_reply_and_unsolicited_events_work_in_memory() {
    let hub = FakeHub::new();
    let host_dir = tempfile::tempdir().unwrap();
    let controller_dir = tempfile::tempdir().unwrap();
    let (host, host_events) = service_with(&hub, Some(host_dir.path()));
    let (controller, controller_events) = service_with(&hub, Some(controller_dir.path()));
    host.configure(configure_input("host", "user-1")).unwrap();
    controller
        .configure(configure_input("controller", "user-1"))
        .unwrap();
    peer_keys(&host, &controller).unwrap();

    let adapter = EchoAdapter::new(HostCapabilities {
        host: true,
        agent: true,
        ssh: false,
        push: false,
    });
    let host_service_for_adapter = host.clone();
    *adapter.follow_up.lock().unwrap() = Some(Arc::new(move |ctx, _payload| {
        let service = ctx.service.clone();
        let controller_id = ctx.controller_device_id.clone();
        tokio::spawn(async move {
            let _ = service
                .send_session_event(
                    &controller_id,
                    json!({"conversationId": "conv-1", "seq": 7, "event": {"kind": "delta", "text": "hi"}}),
                )
                .await;
        });
        let _ = &host_service_for_adapter;
    }));
    host.register_host_adapter(adapter.clone());

    host.connect().await.unwrap();
    controller.connect().await.unwrap();
    assert!(
        wait_until(Duration::from_secs(3), || {
            host.status().connected
                && controller.status().connected
                && host
                    .status()
                    .online
                    .iter()
                    .any(|peer| peer.device_id == "controller")
                && controller
                    .status()
                    .online
                    .iter()
                    .any(|peer| peer.device_id == "host")
        })
        .await,
        "both services connect and see presence"
    );

    // Hello advertises adapter capabilities.
    let host_hello = hub
        .hello_messages()
        .into_iter()
        .find(|hello| hello.get("deviceId").and_then(Value::as_str) == Some("host"))
        .expect("host hello");
    assert_eq!(
        host_hello["capabilities"],
        json!({"host": true, "agent": true, "ssh": false, "push": false})
    );
    assert!(host_hello.get("token").and_then(Value::as_str).is_some());

    // Presence event emitted.
    let presence = controller_events
        .last(EVENT_PRESENCE)
        .expect("presence event");
    let parsed: PresencePayload = serde_json::from_value(presence).unwrap();
    assert!(parsed
        .online
        .iter()
        .any(|peer| peer.device_id == "host" && peer.capabilities.host));
    assert!(host_events
        .snapshot()
        .iter()
        .any(|(name, value)| name == EVENT_STATUS
            && value.get("connected") == Some(&Value::Bool(true))));

    // Request/reply through a fresh handshake.
    let result = controller
        .request("host", "sessions.list", json!({}), Some(3000))
        .await
        .unwrap();
    assert_eq!(result["sessions"][0]["conversationId"], "conv-1");
    assert_eq!(result["sessions"][0]["hostKind"], "local");
    assert_eq!(result["sessions"][0]["status"], "idle");
    assert_eq!(adapter.seen()[0].0, "controller");

    // Unsolicited session.event reaches controller event channel with the
    // logical event sequence preserved as eventSeq.
    assert!(
        wait_until(Duration::from_secs(2), || {
            controller_events.snapshot().iter().any(|(name, value)| {
                name == EVENT_CONTROL_EVENT
                    && value.get("kind").and_then(Value::as_str) == Some("session.event")
            })
        })
        .await,
        "session.event emitted"
    );
    let event = controller_events.last(EVENT_CONTROL_EVENT).unwrap();
    assert_eq!(event["deviceId"], "host");
    assert_eq!(event["conversationId"], "conv-1");
    assert_eq!(event["eventSeq"], 7);
    assert_eq!(event["event"]["kind"], "delta");

    // Adapters may send a full inner message; the transport strips envelope
    // fields and carries the per-conversation sequence as eventSeq.
    host.send_session_event(
        "controller",
        json!({
            "v": 1,
            "seq": 11,
            "kind": "session.event",
            "conversationId": "conv-2",
            "event": {"kind": "settled"}
        }),
    )
    .await
    .unwrap();
    assert!(
        wait_until(Duration::from_secs(2), || {
            controller_events.snapshot().iter().any(|(name, value)| {
                name == EVENT_CONTROL_EVENT
                    && value.get("conversationId").and_then(Value::as_str) == Some("conv-2")
            })
        })
        .await,
        "full inner session.event emitted"
    );
    let full_event = controller_events.last(EVENT_CONTROL_EVENT).unwrap();
    assert_eq!(full_event["eventSeq"], 11);
    assert_eq!(full_event["kind"], "session.event");
    assert_eq!(full_event["deviceId"], "host");
    assert!(full_event.get("v").is_none());
    assert!(full_event.get("seq").is_none());

    host.send_unsolicited(
        "controller",
        "session.state",
        json!({
            "v": 1,
            "kind": "session.state",
            "seq": 99,
            "conversationId": "conv-2",
            "status": "idle"
        }),
    )
    .await
    .unwrap();
    assert!(
        wait_until(Duration::from_secs(2), || {
            controller_events.snapshot().iter().any(|(name, value)| {
                name == EVENT_CONTROL_EVENT
                    && value.get("kind").and_then(Value::as_str) == Some("session.state")
            })
        })
        .await,
        "full inner session.state emitted"
    );
    let state_event = controller_events.last(EVENT_CONTROL_EVENT).unwrap();
    assert_eq!(state_event["status"], "idle");
    assert!(state_event.get("v").is_none());
    assert!(state_event.get("seq").is_none());

    let mismatch = host
        .send_unsolicited(
            "controller",
            "session.state",
            json!({"v": 1, "kind": "session.event", "conversationId": "conv-2"}),
        )
        .await
        .unwrap_err();
    assert_eq!(mismatch.code, "kind_mismatch");
    let bad_version = host
        .send_unsolicited(
            "controller",
            "session.state",
            json!({"v": 2, "conversationId": "conv-2"}),
        )
        .await
        .unwrap_err();
    assert_eq!(bad_version.code, "unsupported_version");

    // A second request reuses the session (no new handshake).
    let hello_count = hub.hello_messages().len();
    let echo = controller
        .request(
            "host",
            "session.prompt",
            json!({"conversationId": "conv-1", "text": "hi"}),
            Some(3000),
        )
        .await
        .unwrap();
    assert_eq!(echo["echo"]["conversationId"], "conv-1");
    assert_eq!(hub.hello_messages().len(), hello_count);

    // Request validation rejects self, unknown key, and offline peers.
    assert_eq!(
        controller
            .request("controller", "sessions.list", json!({}), Some(100))
            .await
            .unwrap_err()
            .code,
        "invalid_peer"
    );

    controller.disconnect();
    host.disconnect();
    assert!(!controller.status().connected);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn concurrent_peer_sends_preserve_secure_frame_order() {
    const HOST: &str = "gate-host";
    const CONTROLLER: &str = "gate-controller";
    let hub = FakeHub::new();
    let host_dir = tempfile::tempdir().unwrap();
    let controller_dir = tempfile::tempdir().unwrap();
    let (host, host_events) = service_with(&hub, Some(host_dir.path()));
    let (controller, controller_events) = service_with(&hub, Some(controller_dir.path()));
    host.configure(configure_input(HOST, "user-1")).unwrap();
    controller
        .configure(configure_input(CONTROLLER, "user-1"))
        .unwrap();
    let host_key = host.identity().unwrap().public_key;
    let controller_key = controller.identity().unwrap().public_key;
    host.set_peer_keys(vec![PeerKeyInput {
        device_id: CONTROLLER.into(),
        control_key: controller_key,
    }])
    .unwrap();
    controller
        .set_peer_keys(vec![PeerKeyInput {
            device_id: HOST.into(),
            control_key: host_key,
        }])
        .unwrap();
    host.register_host_adapter(EchoAdapter::new(HostCapabilities {
        host: true,
        agent: false,
        ssh: false,
        push: false,
    }));

    host.connect().await.unwrap();
    controller.connect().await.unwrap();
    assert!(
        wait_until(Duration::from_secs(3), || {
            let host_online = host
                .status()
                .online
                .iter()
                .any(|peer| peer.device_id == CONTROLLER);
            let controller_online = controller
                .status()
                .online
                .iter()
                .any(|peer| peer.device_id == HOST);
            let presence_settled =
                host_events.snapshot().iter().any(|(name, value)| {
                    name == EVENT_PRESENCE
                        && value["online"]
                            .as_array()
                            .map(|online| {
                                online
                                    .iter()
                                    .any(|peer| peer["deviceId"] == Value::from(CONTROLLER))
                            })
                            .unwrap_or(false)
                }) || controller_events.snapshot().iter().any(|(name, value)| {
                    name == EVENT_PRESENCE
                        && value["online"]
                            .as_array()
                            .map(|online| {
                                online
                                    .iter()
                                    .any(|peer| peer["deviceId"] == Value::from(HOST))
                            })
                            .unwrap_or(false)
                });
            host_online && controller_online && presence_settled
        })
        .await,
        "both services connect and settle presence"
    );

    host.send_unsolicited(
        CONTROLLER,
        "session.event",
        json!({
            "conversationId": "conv-init",
            "event": {"kind": "delta", "text": "init"}
        }),
    )
    .await
    .unwrap();
    assert!(
        wait_until(Duration::from_secs(2), || {
            controller_events.snapshot().iter().any(|(name, value)| {
                name == EVENT_CONTROL_EVENT && value["conversationId"] == "conv-init"
            })
        })
        .await,
        "initial event establishes the secure session"
    );

    let gate = test_hooks::install_send_gate(CONTROLLER);
    let first_host = host.clone();
    let first = tokio::spawn(async move {
        first_host
            .send_unsolicited(
                CONTROLLER,
                "session.event",
                json!({
                    "conversationId": "conv-first",
                    "event": {"kind": "delta", "text": "first"}
                }),
            )
            .await
    });
    tokio::time::timeout(Duration::from_secs(2), gate.entered())
        .await
        .expect("first send reached the post-seal gate");

    let second_host = host.clone();
    let second = tokio::spawn(async move {
        second_host
            .send_unsolicited(
                CONTROLLER,
                "session.event",
                json!({
                    "conversationId": "conv-second",
                    "event": {"kind": "delta", "text": "second"}
                }),
            )
            .await
    });
    // Without per-peer outbound ordering the second send seals and transmits
    // while the first is paused after sealing.
    tokio::time::sleep(Duration::from_millis(50)).await;
    gate.release();
    let first_result = first.await.unwrap();
    let second_result = second.await.unwrap();
    test_hooks::remove_send_gate(CONTROLLER);
    first_result.unwrap();
    second_result.unwrap();

    assert!(
        wait_until(Duration::from_secs(2), || {
            let events = controller_events.snapshot();
            events.iter().any(|(name, value)| {
                name == EVENT_CONTROL_EVENT && value["conversationId"] == "conv-second"
            })
        })
        .await,
        "both concurrent events are delivered"
    );
    let conversations: Vec<String> = controller_events
        .snapshot()
        .into_iter()
        .filter(|(name, _)| name == EVENT_CONTROL_EVENT)
        .filter_map(|(_, value)| {
            value
                .get("conversationId")
                .and_then(Value::as_str)
                .map(str::to_string)
        })
        .collect();
    assert_eq!(
        conversations,
        vec!["conv-init", "conv-first", "conv-second"]
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn request_rejects_unknown_peer_key_offline_peer_and_times_out() {
    let hub = FakeHub::new();
    let host_dir = tempfile::tempdir().unwrap();
    let controller_dir = tempfile::tempdir().unwrap();
    let (host, _host_events) = service_with(&hub, Some(host_dir.path()));
    let (controller, _controller_events) = service_with(&hub, Some(controller_dir.path()));
    host.configure(configure_input("host", "user-1")).unwrap();
    controller
        .configure(configure_input("controller", "user-1"))
        .unwrap();
    host.identity().unwrap();
    controller.identity().unwrap();

    host.connect().await.unwrap();
    controller.connect().await.unwrap();
    assert!(
        wait_until(Duration::from_secs(3), || {
            controller
                .status()
                .online
                .iter()
                .any(|peer| peer.device_id == "host")
        })
        .await
    );

    // No peer key set for host yet.
    let error = controller
        .request("host", "sessions.list", json!({}), Some(500))
        .await
        .unwrap_err();
    assert_eq!(error.code, "unknown_peer_key");

    peer_keys(&host, &controller).unwrap();

    // Slow adapter makes the request time out.
    struct SlowAdapter;
    #[async_trait]
    impl HostAdapter for SlowAdapter {
        async fn handle_request(
            &self,
            _ctx: HostRequestContext,
            _kind: &str,
            _payload: Value,
        ) -> Result<Value, ControlError> {
            tokio::time::sleep(Duration::from_millis(500)).await;
            Ok(json!({"late": true}))
        }
    }
    host.register_host_adapter(Arc::new(SlowAdapter));

    let error = controller
        .request("host", "sessions.list", json!({}), Some(150))
        .await
        .unwrap_err();
    assert_eq!(error.code, "timeout");

    // Timeout bounds: zero is clamped to the minimum without panicking.
    let started = tokio::time::Instant::now();
    let zero = controller
        .request("host", "sessions.list", json!({}), Some(0))
        .await
        .unwrap_err();
    assert_eq!(zero.code, "timeout");
    assert!(started.elapsed() < Duration::from_millis(400));
    // u64::MAX is clamped to the maximum and does not overflow the deadline.
    let huge = controller
        .request("host", "sessions.list", json!({}), Some(u64::MAX))
        .await
        .unwrap();
    assert_eq!(huge["late"], true);

    // Peer goes offline: presence fails future requests.
    hub.drop_device("host", None);
    assert!(
        wait_until(Duration::from_secs(2), || {
            !controller
                .status()
                .online
                .iter()
                .any(|peer| peer.device_id == "host")
        })
        .await
    );
    let error = controller
        .request("host", "sessions.list", json!({}), Some(500))
        .await
        .unwrap_err();
    assert_eq!(error.code, "offline");

    controller.disconnect();
    host.disconnect();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn reconnect_after_token_or_retry_close_uses_a_new_session() {
    let hub = FakeHub::new();
    let host_dir = tempfile::tempdir().unwrap();
    let controller_dir = tempfile::tempdir().unwrap();
    let (host, _host_events) = service_with(&hub, Some(host_dir.path()));
    let (controller, controller_events) = service_with(&hub, Some(controller_dir.path()));
    host.configure(configure_input("host", "user-1")).unwrap();
    controller
        .configure(configure_input("controller", "user-1"))
        .unwrap();
    peer_keys(&host, &controller).unwrap();
    host.register_host_adapter(EchoAdapter::new(HostCapabilities {
        host: true,
        agent: true,
        ssh: false,
        push: false,
    }));

    host.connect().await.unwrap();
    controller.connect().await.unwrap();
    assert!(
        wait_until(Duration::from_secs(3), || {
            host.status().connected && controller.status().connected
        })
        .await
    );
    let first = controller
        .request("host", "sessions.list", json!({}), Some(3000))
        .await
        .unwrap();
    assert_eq!(first["sessions"][0]["conversationId"], "conv-1");

    // Simulate relay token expiry close on controller. The client backs off
    // and reconnects with the current token.
    let before = hub.connection_count();
    hub.drop_device("controller", Some(4001));
    assert!(
        wait_until(Duration::from_secs(5), || {
            controller.status().connected
                && hub.connection_count() >= before
                && controller_events.snapshot().iter().any(|(name, value)| {
                    name == EVENT_STATUS
                        && value.get("reason").and_then(Value::as_str) == Some("token_expired")
                })
        })
        .await,
        "client reconnects after 4001"
    );
    let after = controller
        .request("host", "sessions.list", json!({}), Some(5000))
        .await
        .unwrap();
    assert_eq!(after["sessions"][0]["conversationId"], "conv-1");

    // Token refresh while connected triggers reconnect and new handshake.
    controller
        .update_token("token-controller-2".into())
        .await
        .unwrap();
    assert!(wait_until(Duration::from_secs(5), || { controller.status().connected }).await);
    let refreshed = controller
        .request("host", "sessions.list", json!({}), Some(5000))
        .await
        .unwrap();
    assert_eq!(refreshed["sessions"][0]["conversationId"], "conv-1");

    controller.disconnect();
    host.disconnect();
}

#[test]
fn inner_message_serialization_and_status_shapes_match_contract() {
    let message = InnerMessage {
        v: 1,
        seq: 3,
        kind: "session.event".into(),
        fields: Map::from_iter([("conversationId".into(), json!("conv-1"))]),
    };
    let value = serde_json::to_value(&message).unwrap();
    assert_eq!(value["v"], 1);
    assert_eq!(value["seq"], 3);
    assert_eq!(value["kind"], "session.event");
    assert_eq!(value["conversationId"], "conv-1");
}

fn frames_between(hub: &FakeHub, from: &str, to: &str) -> usize {
    hub.frame_log()
        .iter()
        .filter(|frame| frame["from"] == from && frame["to"] == to)
        .count()
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn token_provider_refreshes_on_4001_and_1013_reconnects() {
    struct StaticTokenProvider {
        token: String,
        calls: AtomicU32,
    }

    #[async_trait]
    impl TokenProvider for StaticTokenProvider {
        async fn fresh_token(&self) -> Result<String, ControlError> {
            self.calls.fetch_add(1, Ordering::SeqCst);
            Ok(self.token.clone())
        }
    }

    let hub = FakeHub::new();
    let host_dir = tempfile::tempdir().unwrap();
    let controller_dir = tempfile::tempdir().unwrap();
    let (host, _host_events) = service_with(&hub, Some(host_dir.path()));
    let (controller, _controller_events) = service_with(&hub, Some(controller_dir.path()));
    host.configure(configure_input("host", "user-1")).unwrap();
    controller
        .configure(configure_input("controller", "user-1"))
        .unwrap();
    peer_keys(&host, &controller).unwrap();
    let provider = Arc::new(StaticTokenProvider {
        token: "fresh-controller-token".into(),
        calls: AtomicU32::new(0),
    });
    controller.set_token_provider(provider.clone());

    host.connect().await.unwrap();
    controller.connect().await.unwrap();
    assert!(
        wait_until(Duration::from_secs(3), || {
            host.status().connected && controller.status().connected
        })
        .await
    );

    // 4001 close: the provider supplies a fresh token for the new hello.
    hub.drop_device("controller", Some(4001));
    assert!(
        wait_until(Duration::from_secs(5), || {
            controller.status().connected
                && hub.hello_messages().iter().any(|hello| {
                    hello.get("deviceId").and_then(Value::as_str) == Some("controller")
                        && hello.get("token").and_then(Value::as_str)
                            == Some("fresh-controller-token")
                })
        })
        .await,
        "fresh token hello after 4001"
    );
    assert!(provider.calls.load(Ordering::SeqCst) >= 1);

    // 1013 close: reconnect still happens after the jittered backoff, not in
    // a tight loop.
    let hellos_before = hub
        .hello_messages()
        .iter()
        .filter(|hello| hello.get("deviceId").and_then(Value::as_str) == Some("controller"))
        .count();
    let started = tokio::time::Instant::now();
    hub.drop_device("controller", Some(1013));
    assert!(
        wait_until(Duration::from_secs(12), || {
            let hellos_after = hub
                .hello_messages()
                .iter()
                .filter(|hello| hello.get("deviceId").and_then(Value::as_str) == Some("controller"))
                .count();
            controller.status().connected && hellos_after > hellos_before
        })
        .await,
        "reconnect after 1013"
    );
    assert!(
        started.elapsed() >= Duration::from_millis(800),
        "1013 reconnect used backoff: {:?}",
        started.elapsed()
    );

    controller.disconnect();
    host.disconnect();
}

#[test]
fn reconnect_attempt_counter_resets_only_on_clean_welcomed_close() {
    assert_eq!(next_attempt_after_close(5, true, None), 0);
    assert_eq!(next_attempt_after_close(5, true, Some(1000)), 0);
    assert_eq!(next_attempt_after_close(0, false, None), 1);
    assert_eq!(next_attempt_after_close(5, false, Some(1008)), 6);
    assert_eq!(next_attempt_after_close(0, true, Some(4001)), 1);
    assert_eq!(next_attempt_after_close(5, true, Some(4001)), 6);
    assert_eq!(next_attempt_after_close(0, true, Some(1013)), 1);
    assert_eq!(next_attempt_after_close(5, true, Some(1013)), 6);
    assert_eq!(next_attempt_after_close(u32::MAX, false, None), u32::MAX);
}

fn hellos_for(hub: &FakeHub, device_id: &str) -> usize {
    hub.hello_messages()
        .iter()
        .filter(|hello| hello.get("deviceId").and_then(Value::as_str) == Some(device_id))
        .count()
}

async fn wait_for_hello_count(
    hub: &FakeHub,
    device_id: &str,
    target: usize,
    timeout: Duration,
) -> Duration {
    let started = tokio::time::Instant::now();
    while started.elapsed() < timeout {
        if hellos_for(hub, device_id) >= target {
            return started.elapsed();
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    panic!(
        "{device_id} did not reconnect within {timeout:?} (hellos {} < {target})",
        hellos_for(hub, device_id)
    );
}

#[test]
fn validate_urls_handles_ipv6_and_port_ranges() {
    let hub = FakeHub::new();
    let (service, _events) = service_with(&hub, None);
    for bad in [
        "wss://relay.example.test:70000/control/v1",
        "wss://relay.example.test:0/control/v1",
        "wss://relay.example.test:abc/control/v1",
        "wss://relay.example.test:/control/v1",
        "wss://[::1/control/v1",
        "wss://[]/control/v1",
        "wss://[::1]x/control/v1",
        "wss://[::1]:70000/control/v1",
        "wss://::1/control/v1",
        "wss://user@relay.example.test/control/v1",
        "ws://relay.example.test/control/v1",
        "ws://localhost.evil.test/control/v1",
        "ws://127.0.0.1.evil.test/control/v1",
        "ws://127.0.0.2/control/v1",
        "ws://[::2]/control/v1",
        "wss://relay.example.test/control/v1?token=1",
        "wss://relay.example.test/control/v1#frag",
        "ws://localhost/control/v1?x=1",
        "ws://[::1]/control/v1#frag",
    ] {
        let mut input = configure_input("host", "user-1");
        input.relay_url = bad.into();
        assert_eq!(
            service.configure(input).unwrap_err().code,
            "invalid_url",
            "{bad}"
        );
    }
    for good in [
        "wss://[::1]:4405/control/v1",
        "wss://[::1]/control/v1",
        "ws://127.0.0.1:4405/control/v1",
        "ws://[::1]:4405/control/v1",
        "ws://localhost:4405/control/v1",
        "wss://relay.example.test/control/v1",
    ] {
        let mut input = configure_input("host", "user-1");
        input.relay_url = good.into();
        assert!(service.configure(input).is_ok(), "{good}");
    }
    let mut bad_push = configure_input("host", "user-1");
    bad_push.push_url = Some("https://push.example.test:65536".into());
    assert_eq!(service.configure(bad_push).unwrap_err().code, "invalid_url");
    for bad_push in [
        "https://push.example.test/push?token=1",
        "https://push.example.test/push#frag",
        "http://localhost:4405/push?x=1",
    ] {
        let mut input = configure_input("host", "user-1");
        input.push_url = Some(bad_push.into());
        assert_eq!(
            service.configure(input).unwrap_err().code,
            "invalid_url",
            "{bad_push}"
        );
    }
    let mut good_push = configure_input("host", "user-1");
    good_push.push_url = Some("https://[2001:db8::1]:8443/push".into());
    assert!(service.configure(good_push).is_ok());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn handshake_timeout_fails_request_and_next_send_retries() {
    let hub = FakeHub::new();
    let host_dir = tempfile::tempdir().unwrap();
    let controller_dir = tempfile::tempdir().unwrap();
    let (host, _host_events) = service_with(&hub, Some(host_dir.path()));
    let (controller, _controller_events) = service_with_timeout(
        &hub,
        Some(controller_dir.path()),
        Duration::from_millis(120),
    );
    host.configure(configure_input("host", "user-1")).unwrap();
    controller
        .configure(configure_input("controller", "user-1"))
        .unwrap();
    peer_keys(&host, &controller).unwrap();
    host.register_host_adapter(EchoAdapter::new(HostCapabilities {
        host: true,
        agent: true,
        ssh: false,
        push: false,
    }));

    host.connect().await.unwrap();
    controller.connect().await.unwrap();
    assert!(
        wait_until(Duration::from_secs(3), || {
            controller
                .status()
                .online
                .iter()
                .any(|peer| peer.device_id == "host")
        })
        .await
    );

    hub.set_hold_frames(true);
    let started = tokio::time::Instant::now();
    let error = controller
        .request("host", "sessions.list", json!({}), Some(2000))
        .await
        .unwrap_err();
    assert_eq!(error.code, "handshake_timeout");
    assert!(started.elapsed() < Duration::from_millis(1000));

    // The expired handshake is gone, so the next send starts a fresh hs1.
    hub.set_hold_frames(false);
    let result = controller
        .request("host", "sessions.list", json!({}), Some(2000))
        .await
        .unwrap();
    assert_eq!(result["sessions"][0]["conversationId"], "conv-1");

    controller.disconnect();
    host.disconnect();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn unsolicited_handshake_timeout_clears_pending_and_retries() {
    let hub = FakeHub::new();
    let host_dir = tempfile::tempdir().unwrap();
    let controller_dir = tempfile::tempdir().unwrap();
    let (host, _host_events) =
        service_with_timeout(&hub, Some(host_dir.path()), Duration::from_millis(120));
    let (controller, controller_events) = service_with_timeout(
        &hub,
        Some(controller_dir.path()),
        Duration::from_millis(120),
    );
    host.configure(configure_input("host", "user-1")).unwrap();
    controller
        .configure(configure_input("controller", "user-1"))
        .unwrap();
    peer_keys(&host, &controller).unwrap();
    host.register_host_adapter(EchoAdapter::new(HostCapabilities {
        host: true,
        agent: true,
        ssh: false,
        push: false,
    }));

    host.connect().await.unwrap();
    controller.connect().await.unwrap();
    assert!(
        wait_until(Duration::from_secs(3), || {
            host.status().connected
                && controller.status().connected
                && host
                    .status()
                    .online
                    .iter()
                    .any(|peer| peer.device_id == "controller")
        })
        .await
    );

    hub.set_hold_frames(true);
    host.send_unsolicited(
        "controller",
        "session.state",
        json!({"conversationId": "conv-1", "status": "idle"}),
    )
    .await
    .unwrap();
    tokio::time::sleep(Duration::from_millis(260)).await;
    assert!(controller_events.last(EVENT_CONTROL_EVENT).is_none());

    hub.set_hold_frames(false);
    host.send_unsolicited(
        "controller",
        "session.state",
        json!({"conversationId": "conv-1", "status": "idle"}),
    )
    .await
    .unwrap();
    assert!(
        wait_until(Duration::from_secs(2), || {
            controller_events.snapshot().iter().any(|(name, value)| {
                name == EVENT_CONTROL_EVENT
                    && value.get("kind").and_then(Value::as_str) == Some("session.state")
            })
        })
        .await,
        "unsolicited message arrives after handshake retry"
    );

    controller.disconnect();
    host.disconnect();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn failed_send_resets_link_and_retries_fresh_handshake() {
    let hub = FakeHub::new();
    let host_dir = tempfile::tempdir().unwrap();
    let controller_dir = tempfile::tempdir().unwrap();
    let (host, _host_events) = service_with(&hub, Some(host_dir.path()));
    let (controller, _controller_events) = service_with(&hub, Some(controller_dir.path()));
    host.configure(configure_input("host", "user-1")).unwrap();
    controller
        .configure(configure_input("controller", "user-1"))
        .unwrap();
    peer_keys(&host, &controller).unwrap();
    host.register_host_adapter(EchoAdapter::new(HostCapabilities {
        host: true,
        agent: true,
        ssh: false,
        push: false,
    }));

    host.connect().await.unwrap();
    controller.connect().await.unwrap();
    assert!(
        wait_until(Duration::from_secs(3), || {
            controller
                .status()
                .online
                .iter()
                .any(|peer| peer.device_id == "host")
        })
        .await
    );

    // A failed hs1 send clears the pending initiator; the next send retries.
    hub.fail_next_sends(1);
    let error = controller
        .request("host", "sessions.list", json!({}), Some(2000))
        .await
        .unwrap_err();
    assert_eq!(error.code, "transport_failed");
    let result = controller
        .request("host", "sessions.list", json!({}), Some(2000))
        .await
        .unwrap();
    assert_eq!(result["sessions"][0]["conversationId"], "conv-1");
    let hs1_after_retry = frames_between(&hub, "controller", "host");

    // A failed send on a ready session drops it so the next message starts a
    // new handshake with seq reset, instead of reusing advanced sequence
    // numbers on the peer's old session. Wait past the peer's one-second hs1
    // rate-limit window before the replacement handshake.
    tokio::time::sleep(Duration::from_millis(1100)).await;
    hub.fail_next_sends(1);
    let error = controller
        .request("host", "sessions.list", json!({}), Some(2000))
        .await
        .unwrap_err();
    assert_eq!(error.code, "transport_failed");
    let result = controller
        .request("host", "sessions.list", json!({}), Some(2000))
        .await
        .unwrap();
    assert_eq!(result["sessions"][0]["conversationId"], "conv-1");
    assert!(
        frames_between(&hub, "controller", "host") > hs1_after_retry,
        "a new handshake frame was sent after the failed send"
    );

    controller.disconnect();
    host.disconnect();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn handshake_outbox_is_bounded_per_peer() {
    let hub = FakeHub::new();
    let host_dir = tempfile::tempdir().unwrap();
    let controller_dir = tempfile::tempdir().unwrap();
    let (host, _host_events) = service_with(&hub, Some(host_dir.path()));
    let (controller, _controller_events) = service_with(&hub, Some(controller_dir.path()));
    host.configure(configure_input("host", "user-1")).unwrap();
    controller
        .configure(configure_input("controller", "user-1"))
        .unwrap();
    peer_keys(&host, &controller).unwrap();
    host.connect().await.unwrap();
    controller.connect().await.unwrap();
    assert!(
        wait_until(Duration::from_secs(3), || {
            controller
                .status()
                .online
                .iter()
                .any(|peer| peer.device_id == "host")
        })
        .await
    );

    hub.set_hold_frames(true);
    for index in 0..MAX_PEER_OUTBOX {
        controller
            .send_unsolicited(
                "host",
                "session.state",
                json!({"conversationId": format!("conv-{index}"), "status": "idle"}),
            )
            .await
            .unwrap();
    }
    let error = controller
        .send_unsolicited(
            "host",
            "session.state",
            json!({"conversationId": "overflow", "status": "idle"}),
        )
        .await
        .unwrap_err();
    assert_eq!(error.code, "outbox_full");

    hub.set_hold_frames(false);
    controller.disconnect();
    host.disconnect();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn inbound_hs1_is_rate_limited_per_peer() {
    let hub = FakeHub::new();
    let host_dir = tempfile::tempdir().unwrap();
    let controller_dir = tempfile::tempdir().unwrap();
    let (host, _host_events) = service_with(&hub, Some(host_dir.path()));
    let (controller, _controller_events) = service_with(&hub, Some(controller_dir.path()));
    host.configure(configure_input("host", "user-1")).unwrap();
    controller
        .configure(configure_input("controller", "user-1"))
        .unwrap();
    peer_keys(&host, &controller).unwrap();
    host.register_host_adapter(EchoAdapter::new(HostCapabilities {
        host: true,
        agent: true,
        ssh: false,
        push: false,
    }));
    host.connect().await.unwrap();
    controller.connect().await.unwrap();
    assert!(
        wait_until(Duration::from_secs(3), || {
            host.status().connected && controller.status().connected
        })
        .await
    );

    let hs1 = HandshakeMessage::encode(
        "hs1",
        "controller",
        "host",
        &Ephemeral::generate().public_bytes(),
    )
    .unwrap();
    let baseline = frames_between(&hub, "host", "controller");
    hub.inject_frame("controller", "host", &hs1);
    assert!(
        wait_until(Duration::from_secs(2), || {
            frames_between(&hub, "host", "controller") >= baseline + 2
        })
        .await,
        "first hs1 gets hs2 and ready"
    );
    let after_first = frames_between(&hub, "host", "controller");

    hub.inject_frame("controller", "host", &hs1);
    tokio::time::sleep(Duration::from_millis(120)).await;
    assert_eq!(
        frames_between(&hub, "host", "controller"),
        after_first,
        "second hs1 within one second is ignored"
    );

    controller.disconnect();
    host.disconnect();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn inbound_hs1_does_not_replace_ready_session_with_pending_request() {
    struct DelayedAdapter;

    #[async_trait]
    impl HostAdapter for DelayedAdapter {
        fn capabilities(&self) -> HostCapabilities {
            HostCapabilities {
                host: true,
                agent: true,
                ssh: false,
                push: false,
            }
        }

        async fn handle_request(
            &self,
            _ctx: HostRequestContext,
            kind: &str,
            payload: Value,
        ) -> Result<Value, ControlError> {
            if kind == "sessions.list" {
                return Ok(json!({"sessions": []}));
            }
            tokio::time::sleep(Duration::from_millis(800)).await;
            Ok(json!({"done": payload}))
        }
    }

    let hub = FakeHub::new();
    let host_dir = tempfile::tempdir().unwrap();
    let controller_dir = tempfile::tempdir().unwrap();
    let (host, _host_events) = service_with(&hub, Some(host_dir.path()));
    let (controller, _controller_events) = service_with(&hub, Some(controller_dir.path()));
    host.configure(configure_input("host", "user-1")).unwrap();
    controller
        .configure(configure_input("controller", "user-1"))
        .unwrap();
    peer_keys(&host, &controller).unwrap();
    host.register_host_adapter(Arc::new(DelayedAdapter));
    host.connect().await.unwrap();
    controller.connect().await.unwrap();
    assert!(
        wait_until(Duration::from_secs(3), || {
            controller
                .status()
                .online
                .iter()
                .any(|peer| peer.device_id == "host")
        })
        .await
    );

    // Establish a ready session with a fast request.
    controller
        .request("host", "sessions.list", json!({}), Some(2000))
        .await
        .unwrap();
    let before = frames_between(&hub, "controller", "host");

    // Start a slow request so the ready session has a pending request.
    let pending_controller = controller.clone();
    let pending = tokio::spawn(async move {
        pending_controller
            .request(
                "host",
                "session.prompt",
                json!({"conversationId": "conv-1", "text": "hi"}),
                Some(3000),
            )
            .await
    });
    assert!(
        wait_until(Duration::from_secs(2), || {
            frames_between(&hub, "controller", "host") > before
        })
        .await,
        "request frame sent while ready session pending"
    );

    let hs1 = HandshakeMessage::encode(
        "hs1",
        "host",
        "controller",
        &Ephemeral::generate().public_bytes(),
    )
    .unwrap();
    let host_to_controller = frames_between(&hub, "host", "controller");
    hub.inject_frame("host", "controller", &hs1);
    tokio::time::sleep(Duration::from_millis(150)).await;
    assert_eq!(
        frames_between(&hub, "host", "controller"),
        host_to_controller,
        "hs1 must not replace a ready session with pending requests"
    );

    let result = pending.await.unwrap().unwrap();
    assert_eq!(result["done"]["conversationId"], "conv-1");

    controller.disconnect();
    host.disconnect();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn unknown_request_kind_replies_unsupported() {
    let hub = FakeHub::new();
    let host_dir = tempfile::tempdir().unwrap();
    let controller_dir = tempfile::tempdir().unwrap();
    let (host, _host_events) = service_with(&hub, Some(host_dir.path()));
    let (controller, _controller_events) = service_with(&hub, Some(controller_dir.path()));
    host.configure(configure_input("host", "user-1")).unwrap();
    controller
        .configure(configure_input("controller", "user-1"))
        .unwrap();
    peer_keys(&host, &controller).unwrap();
    host.connect().await.unwrap();
    controller.connect().await.unwrap();
    assert!(
        wait_until(Duration::from_secs(3), || {
            controller
                .status()
                .online
                .iter()
                .any(|peer| peer.device_id == "host")
        })
        .await
    );

    let error = controller
        .request("host", "bogus.kind", json!({}), Some(2000))
        .await
        .unwrap_err();
    assert_eq!(error.code, "unsupported");

    controller.disconnect();
    host.disconnect();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn unsolicited_messages_from_non_host_peer_are_ignored() {
    let hub = FakeHub::new();
    let host_dir = tempfile::tempdir().unwrap();
    let controller_dir = tempfile::tempdir().unwrap();
    let (host, host_events) = service_with(&hub, Some(host_dir.path()));
    let (controller, _controller_events) = service_with(&hub, Some(controller_dir.path()));
    host.configure(configure_input("host", "user-1")).unwrap();
    controller
        .configure(configure_input("controller", "user-1"))
        .unwrap();
    peer_keys(&host, &controller).unwrap();
    host.connect().await.unwrap();
    controller.connect().await.unwrap();
    assert!(
        wait_until(Duration::from_secs(3), || {
            controller
                .status()
                .online
                .iter()
                .any(|peer| peer.device_id == "host")
        })
        .await
    );

    controller
        .send_unsolicited(
            "host",
            "session.state",
            json!({"conversationId": "conv-1", "status": "idle"}),
        )
        .await
        .unwrap();
    assert!(
        wait_until(Duration::from_secs(2), || {
            frames_between(&hub, "controller", "host") >= 3
        })
        .await,
        "controller sends handshake and message"
    );
    tokio::time::sleep(Duration::from_millis(120)).await;
    assert!(host_events
        .snapshot()
        .iter()
        .all(|(name, _)| name != EVENT_CONTROL_EVENT));

    controller.disconnect();
    host.disconnect();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn pre_welcome_server_frame_is_a_protocol_error() {
    let hub = FakeHub::new();
    let dir = tempfile::tempdir().unwrap();
    let (service, events) = service_with(&hub, Some(dir.path()));
    service
        .configure(configure_input("controller", "user-1"))
        .unwrap();
    hub.set_hold_hello(true);
    service.connect().await.unwrap();
    assert!(
        wait_until(Duration::from_secs(2), || {
            !hub.hello_messages().is_empty()
        })
        .await
    );
    let presence = json!({
        "type": "presence",
        "deviceId": "host",
        "online": true,
        "capabilities": {}
    });
    assert_eq!(hub.send_raw("controller", presence.to_string()), 1);
    assert!(
        wait_until(Duration::from_secs(2), || {
            events.snapshot().iter().any(|(name, value)| {
                name == EVENT_STATUS
                    && value.get("reason").and_then(Value::as_str) == Some("protocol_error")
            })
        })
        .await,
        "frame before welcome is fatal"
    );
    assert!(!service.status().connected);
    service.disconnect();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn fast_rejected_frame_ack_fails_request_immediately() {
    let hub = FakeHub::new();
    let host_dir = tempfile::tempdir().unwrap();
    let controller_dir = tempfile::tempdir().unwrap();
    let (host, _host_events) = service_with(&hub, Some(host_dir.path()));
    let (controller, _controller_events) = service_with(&hub, Some(controller_dir.path()));
    host.configure(configure_input("host", "user-1")).unwrap();
    controller
        .configure(configure_input("controller", "user-1"))
        .unwrap();
    peer_keys(&host, &controller).unwrap();
    host.register_host_adapter(EchoAdapter::new(HostCapabilities {
        host: true,
        agent: true,
        ssh: false,
        push: false,
    }));
    host.connect().await.unwrap();
    controller.connect().await.unwrap();
    assert!(
        wait_until(Duration::from_secs(3), || {
            controller
                .status()
                .online
                .iter()
                .any(|peer| peer.device_id == "host")
        })
        .await
    );

    // First request establishes the secure session.
    controller
        .request("host", "sessions.list", json!({}), Some(2000))
        .await
        .unwrap();

    // The relay rejects the next frame and the ack is processed while
    // send_text is still in flight.
    hub.reject_frames_with_delay(Some(40));
    let started = tokio::time::Instant::now();
    let error = controller
        .request("host", "sessions.list", json!({}), Some(2000))
        .await
        .unwrap_err();
    assert_eq!(error.code, "offline");
    assert!(
        started.elapsed() < Duration::from_millis(1000),
        "ack failure returned promptly: {:?}",
        started.elapsed()
    );
    hub.reject_frames_with_delay(None);

    controller.disconnect();
    host.disconnect();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn repeated_4001_and_1013_closes_grow_reconnect_backoff() {
    struct SameTokenProvider;

    #[async_trait]
    impl TokenProvider for SameTokenProvider {
        async fn fresh_token(&self) -> Result<String, ControlError> {
            Ok("same-expired-token".into())
        }
    }

    let hub = FakeHub::new();
    let token_dir = tempfile::tempdir().unwrap();
    let retry_dir = tempfile::tempdir().unwrap();
    let (token_client, _token_events) = service_with(&hub, Some(token_dir.path()));
    let (retry_client, _retry_events) = service_with(&hub, Some(retry_dir.path()));
    token_client
        .configure(configure_input("token-client", "user-1"))
        .unwrap();
    retry_client
        .configure(configure_input("retry-client", "user-1"))
        .unwrap();
    token_client.set_token_provider(Arc::new(SameTokenProvider));

    token_client.connect().await.unwrap();
    retry_client.connect().await.unwrap();
    assert!(
        wait_until(Duration::from_secs(3), || {
            token_client.status().connected && retry_client.status().connected
        })
        .await
    );

    // First close of each kind: both reconnect after the initial 1s..2s step.
    let token_target = hellos_for(&hub, "token-client") + 1;
    let retry_target = hellos_for(&hub, "retry-client") + 1;
    hub.drop_device("token-client", Some(4001));
    hub.drop_device("retry-client", Some(1013));
    let (first_4001, first_1013) = tokio::join!(
        wait_for_hello_count(&hub, "token-client", token_target, Duration::from_secs(8)),
        wait_for_hello_count(&hub, "retry-client", retry_target, Duration::from_secs(8)),
    );
    assert!(
        first_4001 >= Duration::from_millis(800),
        "first 4001 reconnect used backoff: {first_4001:?}"
    );
    assert!(
        first_1013 >= Duration::from_millis(800),
        "first 1013 reconnect used backoff: {first_1013:?}"
    );
    assert!(
        wait_until(Duration::from_secs(3), || {
            token_client.status().connected && retry_client.status().connected
        })
        .await
    );

    // Second consecutive close: the attempt counter grew, so the delay moves
    // to the 4s..8s step instead of collapsing back to 1s.
    let token_target = hellos_for(&hub, "token-client") + 1;
    let retry_target = hellos_for(&hub, "retry-client") + 1;
    hub.drop_device("token-client", Some(4001));
    hub.drop_device("retry-client", Some(1013));
    let (second_4001, second_1013) = tokio::join!(
        wait_for_hello_count(&hub, "token-client", token_target, Duration::from_secs(15)),
        wait_for_hello_count(&hub, "retry-client", retry_target, Duration::from_secs(15)),
    );
    assert!(
        second_4001 >= Duration::from_millis(3_500),
        "second 4001 reconnect grew past 1s backoff: {second_4001:?}"
    );
    assert!(
        second_1013 >= Duration::from_millis(3_500),
        "second 1013 reconnect grew past 1s backoff: {second_1013:?}"
    );

    token_client.disconnect();
    retry_client.disconnect();
}
