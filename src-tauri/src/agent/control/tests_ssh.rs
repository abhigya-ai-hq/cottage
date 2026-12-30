#![allow(dead_code)]
//! Service-level tests for the control core. They run against an in-memory
//! relay hub: real relay frames and real crypto between two services, with no
//! sockets and no network.

use std::collections::HashMap;
use std::path::Path;
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use async_trait::async_trait;
use cottage_security::PermissionMode;
use serde_json::{json, Value};
use tokio::sync::mpsc;

use crate::agent::control::protocol::{
    ControlConfigureInput, ControlError, HostCapabilities, PeerKeyInput, SessionStatus,
};
use crate::agent::control::relay::{
    RelayChannel, RelayEvent, RelayReceiver, RelaySender, RelayTransport,
};
use crate::agent::control::service::{
    ControlEventSink, ControlService, HostAdapter, HostRequestContext, EVENT_CONTROL_EVENT,
};

use std::sync::Mutex as StdMutex;

use super::{ActiveSshSession, SshAddHostInput, SshHostAdapter, SshHostBackend, SshStartRequest};
use crate::agent::control::host_local::{
    HostNotifier, LocalHostAdapter, LocalRuntime, StartRequest,
};
use crate::agent::remote::install::InstallError;
use crate::agent::remote::session::tests::{
    answer, answer_params, environment, environment_with_timeout, event, initialized,
    session_result, FakeEnv, Step,
};
use crate::agent::remote::session::{
    self as remote_session, RemoteCancelInfo, RemoteHostInfo, RemotePromptInfo, RemoteSessions,
    RemoteStartInfo, RemoteStopInfo,
};
use crate::agent::runtime::{self, PromptImage};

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

/// Scripted backend over the real `RemoteSessions` registry and `FakeEnv`.
struct TestBackend {
    registry: Arc<RemoteSessions>,
    env: Arc<FakeEnv>,
    ssh_dir: tempfile::TempDir,
    adds: StdMutex<Vec<SshAddHostInput>>,
    setups: StdMutex<Vec<String>>,
    last_start: StdMutex<Option<SshStartRequest>>,
    last_configure: StdMutex<Option<(String, Option<PermissionMode>, Option<bool>)>>,
    last_reply: StdMutex<Option<(String, String, bool, bool)>>,
    prompts: StdMutex<Vec<(String, String)>>,
}

impl TestBackend {
    fn new(env: Arc<FakeEnv>) -> Self {
        Self {
            registry: Arc::new(RemoteSessions::new()),
            env,
            ssh_dir: tempfile::tempdir().expect("ssh tempdir"),
            adds: StdMutex::new(Vec::new()),
            setups: StdMutex::new(Vec::new()),
            last_start: StdMutex::new(None),
            last_configure: StdMutex::new(None),
            last_reply: StdMutex::new(None),
            prompts: StdMutex::new(Vec::new()),
        }
    }

    fn ssh_config(&self) -> std::path::PathBuf {
        self.ssh_dir.path().join("config")
    }
}

#[async_trait]
impl SshHostBackend for TestBackend {
    fn hosts(&self) -> Result<Vec<RemoteHostInfo>, String> {
        Ok(vec![RemoteHostInfo {
            alias: "host".into(),
            hostname: Some("example.com".into()),
            user: Some("me".into()),
            port: 22,
        }])
    }

    fn add_host(&self, input: SshAddHostInput) -> Result<RemoteHostInfo, String> {
        self.adds.lock().unwrap().push(input.clone());
        remote_session::add_host_at(
            &self.ssh_config(),
            &input.alias,
            &input.hostname,
            input.user.as_deref(),
            input.port,
        )
    }

    async fn setup_host(&self, alias: &str) -> Result<(), String> {
        self.setups.lock().unwrap().push(alias.to_string());
        remote_session::setup_host(self.env.clone(), alias.to_string()).await
    }

    async fn active_sessions(&self) -> Result<Vec<ActiveSshSession>, String> {
        Ok(self
            .registry
            .active_entries()
            .await
            .into_iter()
            .map(|(conversation_id, alias)| ActiveSshSession {
                conversation_id,
                alias,
            })
            .collect())
    }

    async fn start(&self, request: SshStartRequest) -> Result<RemoteStartInfo, String> {
        *self.last_start.lock().unwrap() = Some(request.clone());
        let built = remote_session::start_request_with_controls(
            request.conversation_id,
            request.alias,
            request.workspace,
            Some("https://proxy.invalid".into()),
            request.model,
            request.reasoning_effort.map(|effort| vec![effort]),
            None,
            None,
            request.permission_mode,
            request.web_search_enabled,
        )?;
        self.registry.connect(built, self.env.clone()).await
    }

    async fn configure(
        &self,
        conversation_id: &str,
        permission_mode: Option<PermissionMode>,
        web_search_enabled: Option<bool>,
    ) -> Result<bool, String> {
        *self.last_configure.lock().unwrap() = Some((
            conversation_id.to_string(),
            permission_mode,
            web_search_enabled,
        ));
        self.registry
            .configure(conversation_id, permission_mode, web_search_enabled)
            .await
    }

    async fn prompt(&self, conversation_id: &str, text: &str) -> Result<RemotePromptInfo, String> {
        self.prompts
            .lock()
            .unwrap()
            .push((conversation_id.to_string(), text.to_string()));
        self.registry.prompt(conversation_id, text).await
    }

    async fn cancel(&self, conversation_id: &str) -> Result<RemoteCancelInfo, String> {
        self.registry.cancel(conversation_id).await
    }

    async fn stop(&self, conversation_id: &str) -> Result<RemoteStopInfo, String> {
        self.registry.stop(conversation_id).await
    }

    async fn permission_reply(
        &self,
        conversation_id: &str,
        request_id: &str,
        approved: bool,
        remember: bool,
    ) -> Result<bool, String> {
        *self.last_reply.lock().unwrap() = Some((
            conversation_id.to_string(),
            request_id.to_string(),
            approved,
            remember,
        ));
        self.registry
            .permission_reply(conversation_id, request_id, approved, remember)
            .await
    }
}

struct Fixture {
    _host_dir: tempfile::TempDir,
    _controller_dir: tempfile::TempDir,
    host: ControlService,
    host_events: Arc<CaptureEvents>,
    controller: ControlService,
    controller_events: Arc<CaptureEvents>,
    env: Arc<FakeEnv>,
    backend: Arc<TestBackend>,
    registry: Arc<RemoteSessions>,
    adapter: Arc<SshHostAdapter>,
}

fn input_request() -> remote_session::ConnectRequest {
    remote_session::start_request(
        "conversation".into(),
        "host".into(),
        Some("/home/me/project".into()),
        Some("https://proxy.invalid".into()),
        None,
        None,
        None,
        None,
    )
    .expect("connect request")
}

async fn fixture(hub: &Arc<FakeHub>, steps: Vec<Step>, preconnect: bool) -> Fixture {
    let env = environment_with_timeout(Duration::from_secs(30));
    let backend = Arc::new(TestBackend::new(env.clone()));
    let registry = backend.registry.clone();

    let host_dir = tempfile::tempdir().expect("host identity dir");
    let controller_dir = tempfile::tempdir().expect("controller identity dir");
    let (host, host_events) = service_with(hub, Some(host_dir.path()));
    // A local-like adapter contributes host/agent; the SSH adapter adds ssh.
    host.register_host_adapter(Arc::new(CapOnlyAdapter));
    let adapter = Arc::new(SshHostAdapter::new(backend.clone(), host.clone()));
    assert!(adapter.capabilities().ssh);
    assert!(!adapter.capabilities().host);
    assert!(!adapter.capabilities().agent);
    registry.set_observer(adapter.observer());
    host.register_host_adapter(adapter.clone());

    if preconnect {
        env.push_connection(steps);
        registry
            .connect(input_request(), env.clone())
            .await
            .expect("preconnected remote session");
    } else {
        env.push_connection(steps);
    }

    let (controller, controller_events) = service_with(hub, Some(controller_dir.path()));
    host.configure(configure_input("host", "user-1"))
        .expect("configure host");
    controller
        .configure(configure_input("controller", "user-1"))
        .expect("configure controller");
    host.connect().await.expect("host connects");
    controller.connect().await.expect("controller connects");
    let ready = wait_until(Duration::from_secs(15), || {
        let host_online = controller.status().online.iter().any(|peer| {
            peer.device_id == "host" && peer.capabilities.host && peer.capabilities.ssh
        });
        let controller_online = host
            .status()
            .online
            .iter()
            .any(|peer| peer.device_id == "controller");
        host_online && controller_online
    })
    .await;
    assert!(
        ready,
        "both peers saw each other online with merged capabilities: host={:?} controller={:?} hello={:?}",
        host.status(),
        controller.status(),
        hub.hello_messages()
    );
    peer_keys(&host, &controller).expect("peer keys");

    Fixture {
        _host_dir: host_dir,
        _controller_dir: controller_dir,
        host,
        host_events,
        controller,
        controller_events,
        env,
        backend,
        registry,
        adapter,
    }
}

fn control_events(events: &CaptureEvents, kind: &str) -> Vec<Value> {
    events
        .snapshot()
        .into_iter()
        .filter(|(name, _)| name == EVENT_CONTROL_EVENT)
        .filter(|(_, payload)| payload.get("kind").and_then(Value::as_str) == Some(kind))
        .map(|(_, payload)| payload)
        .collect()
}

async fn wait_control_event(
    events: &CaptureEvents,
    kind: &str,
    predicate: impl Fn(&Value) -> bool,
) -> Value {
    let deadline = tokio::time::Instant::now() + Duration::from_secs(15);
    loop {
        if let Some(found) = control_events(events, kind)
            .into_iter()
            .find(|payload| predicate(payload))
        {
            return found;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "timed out waiting for {kind}; saw {:?}",
            events.snapshot()
        );
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
}

struct CapOnlyAdapter;

#[async_trait]
impl HostAdapter for CapOnlyAdapter {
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
        _kind: &str,
        _payload: Value,
    ) -> Result<Value, ControlError> {
        Err(ControlError::unsupported("capability only"))
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn ssh_capability_merges_with_local_adapter_and_lists_hosts() {
    let hub = FakeHub::new();
    let fixture = fixture(&hub, Vec::new(), false).await;
    // The host advertised capabilities merged from both adapters.
    let caps = fixture.host.host_capabilities();
    assert_eq!(
        caps,
        HostCapabilities {
            host: true,
            agent: true,
            ssh: true,
            push: false,
        }
    );
    let host_seen = fixture
        .controller
        .status()
        .online
        .into_iter()
        .find(|peer| peer.device_id == "host")
        .expect("host online");
    assert!(host_seen.capabilities.host);
    assert!(host_seen.capabilities.agent);
    assert!(host_seen.capabilities.ssh);

    let hosts = fixture
        .controller
        .request("host", "ssh.list", json!({}), Some(15_000))
        .await
        .expect("ssh.list");
    assert_eq!(
        hosts,
        json!({
            "hosts": [{
                "alias": "host",
                "hostname": "example.com",
                "user": "me",
                "port": 22,
            }]
        })
    );
    let host = hosts["hosts"][0].as_object().expect("host object");
    let mut keys: Vec<&str> = host.keys().map(String::as_str).collect();
    keys.sort_unstable();
    assert_eq!(keys, ["alias", "hostname", "port", "user"]);
    let serialized = hosts.to_string().to_lowercase();
    for sensitive in ["private", "identityfile", "token", "secret", "key"] {
        assert!(
            !serialized.contains(sensitive),
            "ssh.list leaked {sensitive}"
        );
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn ssh_add_forwards_validated_input_and_returns_the_added_host() {
    let hub = FakeHub::new();
    let fixture = fixture(&hub, Vec::new(), false).await;
    let added = fixture
        .controller
        .request(
            "host",
            "ssh.add",
            json!({
                "alias": "prod",
                "hostname": "prod.example.com",
                "user": "deploy",
                "port": 2222,
            }),
            Some(15_000),
        )
        .await
        .expect("ssh.add");
    assert_eq!(
        added,
        json!({
            "host": {
                "alias": "prod",
                "hostname": "prod.example.com",
                "user": "deploy",
                "port": 2222,
            }
        })
    );
    assert_eq!(
        fixture.backend.adds.lock().unwrap().as_slice(),
        &[SshAddHostInput {
            alias: "prod".into(),
            hostname: "prod.example.com".into(),
            user: Some("deploy".into()),
            port: 2222,
        }]
    );
    let text = std::fs::read_to_string(fixture.backend.ssh_config()).expect("config written");
    assert!(text.contains("# Cottage host: prod"));
    assert!(text.contains("Host prod"));
    assert!(text.contains("HostName prod.example.com"));
    assert!(text.contains("User deploy"));
    assert!(text.contains("Port 2222"));
    let serialized = added.to_string().to_lowercase();
    for sensitive in ["private", "identityfile", "token", "secret"] {
        assert!(
            !serialized.contains(sensitive),
            "ssh.add leaked {sensitive}"
        );
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn ssh_add_defaults_optional_fields_and_refuses_duplicates() {
    let hub = FakeHub::new();
    let fixture = fixture(&hub, Vec::new(), false).await;
    let added = fixture
        .controller
        .request(
            "host",
            "ssh.add",
            json!({"alias": "prod", "hostname": "prod.example.com", "user": null}),
            Some(15_000),
        )
        .await
        .expect("ssh.add defaults");
    assert_eq!(
        added,
        json!({
            "host": {
                "alias": "prod",
                "hostname": "prod.example.com",
                "user": null,
                "port": 22,
            }
        })
    );

    for alias in ["prod", "PROD"] {
        let duplicate = fixture
            .controller
            .request(
                "host",
                "ssh.add",
                json!({"alias": alias, "hostname": "other.example.com"}),
                Some(15_000),
            )
            .await
            .expect_err("duplicate alias refused");
        assert_eq!(duplicate.code, "host-exists", "{alias}");
    }
    let text = std::fs::read_to_string(fixture.backend.ssh_config()).expect("config");
    assert_eq!(text.matches("Host prod").count(), 1, "no duplicate block");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn ssh_add_rejects_malformed_and_invalid_fields() {
    let hub = FakeHub::new();
    let fixture = fixture(&hub, Vec::new(), false).await;
    let cases = [
        (
            json!("not-an-object"),
            "invalid_payload",
            "non-object payload",
        ),
        (
            json!({"hostname": "prod.example.com"}),
            "invalid_input",
            "missing alias",
        ),
        (
            json!({"alias": "prod"}),
            "invalid_input",
            "missing hostname",
        ),
        (
            json!({"alias": 7, "hostname": "prod.example.com"}),
            "invalid_input",
            "non-string alias",
        ),
        (
            json!({"alias": "prod", "hostname": "prod.example.com", "user": 7}),
            "invalid_input",
            "non-string user",
        ),
        (
            json!({"alias": "bad name", "hostname": "prod.example.com"}),
            "host-alias-invalid",
            "bad alias",
        ),
        (
            json!({"alias": "-oProxyCommand=x", "hostname": "prod.example.com"}),
            "host-alias-invalid",
            "option alias",
        ),
        (
            json!({"alias": "prod", "hostname": "-oProxyCommand=x"}),
            "host-hostname-invalid",
            "bad hostname",
        ),
        (
            json!({"alias": "prod", "hostname": "prod.example.com", "user": "de ploy"}),
            "host-user-invalid",
            "bad user",
        ),
        (
            json!({"alias": "prod", "hostname": "prod.example.com", "port": 0}),
            "host-port-invalid",
            "zero port",
        ),
        (
            json!({"alias": "prod", "hostname": "prod.example.com", "port": 70000}),
            "host-port-invalid",
            "large port",
        ),
        (
            json!({"alias": "prod", "hostname": "prod.example.com", "port": "22"}),
            "host-port-invalid",
            "string port",
        ),
        (
            json!({"alias": "prod", "hostname": "prod.example.com", "port": 1.5}),
            "host-port-invalid",
            "fractional port",
        ),
    ];
    for (payload, expected, label) in cases {
        let error = fixture
            .controller
            .request("host", "ssh.add", payload, Some(15_000))
            .await
            .expect_err(label);
        assert_eq!(error.code, expected, "{label}");
        assert!(!error.message.is_empty(), "{label}");
    }
    assert!(
        !fixture.backend.ssh_config().exists(),
        "invalid requests must not write config"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn ssh_setup_installs_helper_without_creating_a_session() {
    let hub = FakeHub::new();
    let fixture = fixture(&hub, Vec::new(), false).await;
    let ready = fixture
        .controller
        .request("host", "ssh.setup", json!({"alias": "host"}), Some(15_000))
        .await
        .expect("ssh.setup");
    assert_eq!(ready, json!({"ready": true}));
    assert_eq!(fixture.backend.setups.lock().unwrap().as_slice(), &["host"]);
    assert_eq!(fixture.env.steps(), vec!["install"]);
    assert!(
        fixture.registry.active_entries().await.is_empty(),
        "setup opens no session"
    );
    assert_eq!(fixture.registry.len().await, 0);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn ssh_setup_reports_missing_hosts_and_install_failures() {
    let hub = FakeHub::new();
    let fixture = fixture(&hub, Vec::new(), false).await;
    let missing = fixture
        .controller
        .request(
            "host",
            "ssh.setup",
            json!({"alias": "missing"}),
            Some(15_000),
        )
        .await
        .expect_err("missing host");
    assert_eq!(missing.code, "host-not-found");
    assert!(!missing.message.is_empty());

    let invalid = fixture
        .controller
        .request(
            "host",
            "ssh.setup",
            json!({"alias": "bad name"}),
            Some(15_000),
        )
        .await
        .expect_err("invalid alias");
    assert_eq!(invalid.code, "host-alias-invalid");

    for payload in [json!({"alias": ""}), json!({"alias": "   "}), json!({})] {
        let error = fixture
            .controller
            .request("host", "ssh.setup", payload, Some(15_000))
            .await
            .expect_err("malformed setup payload");
        assert_eq!(error.code, "invalid_input");
    }
    let non_object = fixture
        .controller
        .request("host", "ssh.setup", json!("x"), Some(15_000))
        .await
        .expect_err("non-object setup payload");
    assert_eq!(non_object.code, "invalid_payload");
    assert!(
        fixture.env.steps().is_empty(),
        "validation failures install nothing"
    );

    fixture.env.push_install(Err(InstallError::HelperMissing));
    let failed = fixture
        .controller
        .request("host", "ssh.setup", json!({"alias": "host"}), Some(15_000))
        .await
        .expect_err("install failure");
    assert_eq!(failed.code, "host-install-failed");
    assert!(!failed.message.is_empty());
    assert_eq!(fixture.env.steps(), vec!["install"]);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn unknown_ssh_kinds_remain_unsupported() {
    let hub = FakeHub::new();
    let fixture = fixture(&hub, Vec::new(), false).await;
    let error = fixture
        .controller
        .request("host", "ssh.remove", json!({"alias": "host"}), Some(15_000))
        .await
        .expect_err("unknown kind");
    assert_eq!(error.code, "unsupported");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn sessions_list_includes_active_ssh_sessions() {
    let hub = FakeHub::new();
    let fixture = fixture(
        &hub,
        vec![
            answer("initialize", initialized()),
            answer("session.create", session_result()),
        ],
        true,
    )
    .await;

    let result = fixture
        .controller
        .request("host", "sessions.list", json!({}), Some(15_000))
        .await
        .expect("sessions.list");
    let sessions = result["sessions"].as_array().expect("sessions array");
    assert_eq!(sessions.len(), 1);
    assert_eq!(sessions[0]["conversationId"], "conversation");
    assert_eq!(sessions[0]["title"], "host");
    assert_eq!(sessions[0]["status"], "idle");
    assert_eq!(sessions[0]["hostKind"], "ssh");
    assert_eq!(sessions[0]["hostAlias"], "host");
    assert!(sessions[0]["projectId"].is_null());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn session_start_uses_ssh_connect_flow_and_maps_fields() {
    let hub = FakeHub::new();
    let fixture = fixture(
        &hub,
        vec![
            answer("initialize", initialized()),
            answer("session.create", session_result()),
        ],
        false,
    )
    .await;

    let result = fixture
        .controller
        .request(
            "host",
            "session.start",
            json!({
                "conversationId": "conv-ssh-1",
                "sshAlias": "host",
                "model": "gpt-oss-120b",
                "reasoningEffort": "high",
                "instructions": "be brief",
            }),
            Some(15_000),
        )
        .await
        .expect("session.start");
    assert_eq!(
        result,
        json!({
            "started": true,
            "hostKind": "ssh",
            "hostAlias": "host",
        })
    );
    let seen = fixture.backend.last_start.lock().unwrap().clone();
    assert_eq!(
        seen,
        Some(SshStartRequest {
            conversation_id: "conv-ssh-1".into(),
            alias: "host".into(),
            workspace: None,
            model: Some("gpt-oss-120b".into()),
            reasoning_effort: Some("high".into()),
            permission_mode: None,
            web_search_enabled: None,
        })
    );
    assert_eq!(
        fixture.registry.active_entries().await,
        vec![("conv-ssh-1".to_string(), "host".to_string())]
    );
    let snapshot = fixture
        .controller
        .request(
            "host",
            "session.snapshot",
            json!({"conversationId": "conv-ssh-1"}),
            Some(15_000),
        )
        .await
        .expect("snapshot after start");
    assert_eq!(snapshot["conversationId"], "conv-ssh-1");
    assert_eq!(snapshot["hostKind"], "ssh");
    assert_eq!(snapshot["hostAlias"], "host");
    assert_eq!(snapshot["status"], "idle");
    assert_eq!(snapshot["seq"], 0);
    assert_eq!(snapshot["events"], json!([]));
    assert_eq!(snapshot["pendingApprovals"], json!([]));
    assert_eq!(snapshot["truncated"], false);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn session_start_and_configure_forward_approval_and_web_controls_to_daemon() {
    let hub = FakeHub::new();
    let fixture = fixture(
        &hub,
        vec![
            answer("initialize", initialized()),
            answer_params(
                "session.create",
                json!({
                    "conversationId": "conv-controls",
                    "permissionMode": "auto",
                    "webSearchEnabled": true,
                }),
                session_result(),
            ),
            answer_params(
                "session.configure",
                json!({
                    "session": "remote-session",
                    "permissionMode": "full",
                    "webSearchEnabled": false,
                }),
                json!({ "configured": true }),
            ),
        ],
        false,
    )
    .await;

    let started = fixture
        .controller
        .request(
            "host",
            "session.start",
            json!({
                "conversationId": "conv-controls",
                "sshAlias": "host",
                "permissionMode": "auto",
                "webSearchEnabled": true,
            }),
            Some(15_000),
        )
        .await
        .expect("session.start with controls");
    assert_eq!(started["hostKind"], "ssh");
    let seen = fixture
        .backend
        .last_start
        .lock()
        .unwrap()
        .clone()
        .expect("start");
    assert_eq!(seen.permission_mode, Some(PermissionMode::Auto));
    assert_eq!(seen.web_search_enabled, Some(true));

    let configured = fixture
        .controller
        .request(
            "host",
            "session.configure",
            json!({
                "conversationId": "conv-controls",
                "permissionMode": "full",
                "webSearchEnabled": false,
            }),
            Some(15_000),
        )
        .await
        .expect("session.configure");
    assert_eq!(configured, json!({ "configured": true }));
    assert_eq!(
        fixture.backend.last_configure.lock().unwrap().clone(),
        Some((
            "conv-controls".to_string(),
            Some(PermissionMode::Full),
            Some(false)
        ))
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn session_start_and_configure_reject_malformed_controls() {
    let hub = FakeHub::new();
    let fixture = fixture(&hub, Vec::new(), false).await;
    for (field, value) in [
        ("permissionMode", json!("yolo")),
        ("permissionMode", json!(1)),
        ("permissionMode", json!("Ask")),
        ("webSearchEnabled", json!("yes")),
        ("webSearchEnabled", json!(1)),
    ] {
        let mut payload = json!({
            "conversationId": "conv-bad-controls",
            "sshAlias": "host",
        });
        payload[field] = value;
        let error = fixture
            .controller
            .request("host", "session.start", payload, Some(15_000))
            .await
            .expect_err("malformed start control");
        assert_eq!(error.code, "invalid_input", "{field}");
    }
    for (field, value) in [
        ("permissionMode", json!("yolo")),
        ("permissionMode", json!(false)),
        ("webSearchEnabled", json!("true")),
        ("webSearchEnabled", json!([])),
    ] {
        let mut payload = json!({ "conversationId": "conv-bad-controls" });
        payload[field] = value;
        let error = fixture
            .controller
            .request("host", "session.configure", payload, Some(15_000))
            .await
            .expect_err("malformed configure control");
        assert_eq!(error.code, "invalid_input", "{field}");
    }
    assert!(fixture.backend.last_start.lock().unwrap().is_none());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn session_start_rejects_bad_input_and_unknown_host() {
    let hub = FakeHub::new();
    let fixture = fixture(&hub, Vec::new(), false).await;

    let missing_alias = fixture
        .controller
        .request(
            "host",
            "session.start",
            json!({"conversationId": "conv-1"}),
            Some(15_000),
        )
        .await
        .expect_err("missing sshAlias");
    assert_eq!(missing_alias.code, "invalid_input");

    for workspace_root in [json!(7), json!(true), json!({}), json!([])] {
        let invalid_workspace = fixture
            .controller
            .request(
                "host",
                "session.start",
                json!({
                    "conversationId": "conv-1",
                    "sshAlias": "host",
                    "workspaceRoot": workspace_root,
                }),
                Some(15_000),
            )
            .await
            .expect_err("non-string workspaceRoot");
        assert_eq!(invalid_workspace.code, "invalid_input");
    }

    let unknown_host = fixture
        .controller
        .request(
            "host",
            "session.start",
            json!({
                "conversationId": "conv-1",
                "sshAlias": "not-configured",
            }),
            Some(15_000),
        )
        .await
        .expect_err("unknown host");
    assert_eq!(unknown_host.code, "invalid_host");
    assert_eq!(fixture.registry.active_entries().await.len(), 0);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn session_start_accepts_missing_and_blank_workspace_for_app_managed() {
    let hub = FakeHub::new();
    let steps = || {
        vec![
            answer("initialize", initialized()),
            answer("session.create", session_result()),
        ]
    };
    let fixture = fixture(&hub, steps(), false).await;

    let cases = [
        ("conv-missing-workspace", None),
        ("conv-null-workspace", Some(Value::Null)),
        ("conv-blank-workspace", Some(json!("   "))),
    ];
    for (index, (conversation_id, workspace_root)) in cases.into_iter().enumerate() {
        if index > 0 {
            fixture.env.push_connection(steps());
        }
        let mut payload = json!({
            "conversationId": conversation_id,
            "sshAlias": "host",
        });
        if let Some(workspace_root) = workspace_root {
            payload["workspaceRoot"] = workspace_root;
        }
        let result = fixture
            .controller
            .request("host", "session.start", payload, Some(15_000))
            .await
            .expect("session.start without workspaceRoot");
        assert_eq!(
            result,
            json!({
                "started": true,
                "hostKind": "ssh",
                "hostAlias": "host",
            }),
            "{conversation_id}"
        );
        let seen = fixture.backend.last_start.lock().unwrap().clone();
        assert_eq!(
            seen,
            Some(SshStartRequest {
                conversation_id: conversation_id.into(),
                alias: "host".into(),
                workspace: None,
                model: None,
                reasoning_effort: None,
                permission_mode: None,
                web_search_enabled: None,
            }),
            "{conversation_id}"
        );
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn session_start_rejects_explicit_workspace_root_from_controller() {
    let hub = FakeHub::new();
    let fixture = fixture(&hub, Vec::new(), false).await;
    for root in [
        "/home/me/project",
        " /home/me/project ",
        "/",
        "/etc",
        "relative",
        "../escape",
    ] {
        let error = fixture
            .controller
            .request(
                "host",
                "session.start",
                json!({
                    "conversationId": "conv-explicit-workspace",
                    "sshAlias": "host",
                    "workspaceRoot": root,
                }),
                Some(15_000),
            )
            .await
            .expect_err("controller workspace root is refused");
        assert_eq!(error.code, "workspace_refused", "{root}");
    }
    assert!(fixture.backend.last_start.lock().unwrap().is_none());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn prompt_cancel_and_events_relay_to_controller_and_snapshot() {
    let hub = FakeHub::new();
    let delta = event(
        "remote-session",
        json!({
            "type": "delta",
            "conversationId": "conversation",
            "messageId": "m1",
            "text": "hello",
        }),
    );
    let fixture = fixture(
        &hub,
        vec![
            answer("initialize", initialized()),
            answer("session.create", session_result()),
            answer("session.prompt", json!({ "accepted": true })),
            Step::Send(delta),
            answer("session.cancel", json!({ "cancelled": true })),
        ],
        true,
    )
    .await;

    let prompt = fixture
        .controller
        .request(
            "host",
            "session.prompt",
            json!({"conversationId": "conversation", "text": "hello"}),
            Some(15_000),
        )
        .await
        .expect("session.prompt");
    assert_eq!(prompt, json!({"accepted": true}));

    let relayed = wait_control_event(&fixture.controller_events, "session.event", |payload| {
        payload.get("conversationId").and_then(Value::as_str) == Some("conversation")
            && payload.get("eventSeq").and_then(Value::as_u64) == Some(1)
    })
    .await;
    assert_eq!(relayed["deviceId"], "host");
    assert_eq!(relayed["event"]["type"], "delta");
    assert_eq!(relayed["event"]["text"], "hello");
    assert!(relayed.get("seq").is_none(), "transport strips seq");

    let running = wait_control_event(&fixture.controller_events, "session.state", |payload| {
        payload.get("conversationId").and_then(Value::as_str) == Some("conversation")
            && payload.get("status").and_then(Value::as_str) == Some("running")
    })
    .await;
    assert_eq!(running["deviceId"], "host");

    // The desktop still receives the existing local event channel too.
    let deadline = tokio::time::Instant::now() + Duration::from_secs(15);
    let mut local_events = Vec::new();
    while tokio::time::Instant::now() < deadline {
        local_events.extend(fixture.env.emitter.take_raw());
        if local_events
            .iter()
            .any(|(channel, value)| channel.contains("delta") && value["text"] == "hello")
        {
            break;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    assert!(
        local_events
            .iter()
            .any(|(channel, value)| { channel.contains("delta") && value["text"] == "hello" }),
        "local event was forwarded: {local_events:?}"
    );

    let snapshot = fixture
        .controller
        .request(
            "host",
            "session.snapshot",
            json!({"conversationId": "conversation"}),
            Some(15_000),
        )
        .await
        .expect("session.snapshot");
    assert_eq!(snapshot["status"], "running");
    assert_eq!(snapshot["hostKind"], "ssh");
    assert_eq!(snapshot["hostAlias"], "host");
    assert_eq!(snapshot["seq"], 1);
    assert_eq!(snapshot["truncated"], false);
    assert_eq!(snapshot["events"].as_array().unwrap().len(), 1);
    assert_eq!(snapshot["events"][0]["type"], "delta");
    assert_eq!(snapshot["events"][0]["text"], "hello");

    let cancelled = fixture
        .controller
        .request(
            "host",
            "session.cancel",
            json!({"conversationId": "conversation"}),
            Some(15_000),
        )
        .await
        .expect("session.cancel");
    assert_eq!(cancelled, json!({"cancelled": true}));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn controller_approval_reply_wins_and_late_reply_is_already_resolved() {
    let hub = FakeHub::new();
    let permission = event(
        "remote-session",
        json!({
            "type": "permission",
            "conversationId": "conversation",
            "requestId": "ap-1",
            "toolName": "bash",
            "summary": "echo hi",
            "timeoutMs": 5000,
        }),
    );
    let fixture = fixture(
        &hub,
        vec![
            answer("initialize", initialized()),
            answer("session.create", session_result()),
            answer("session.prompt", json!({ "accepted": true })),
            Step::Send(permission),
            answer("session.approval_reply", json!({ "resolved": true })),
            answer("session.approval_reply", json!({ "resolved": false })),
        ],
        true,
    )
    .await;

    fixture
        .controller
        .request(
            "host",
            "session.prompt",
            json!({"conversationId": "conversation", "text": "hello"}),
            Some(15_000),
        )
        .await
        .expect("prompt");

    let approval = wait_control_event(
        &fixture.controller_events,
        "session.approval_request",
        |payload| payload.get("approvalRequestId").and_then(Value::as_str) == Some("ap-1"),
    )
    .await;
    assert_eq!(approval["deviceId"], "host");
    assert_eq!(approval["conversationId"], "conversation");
    assert_eq!(approval["tool"], "bash");
    assert_eq!(approval["summary"], "echo hi");
    assert_eq!(approval["options"], json!(["once", "deny", "remember"]));

    let permission_event =
        wait_control_event(&fixture.controller_events, "session.event", |payload| {
            payload["event"]["type"].as_str() == Some("permission")
                && payload["event"]["requestId"].as_str() == Some("ap-1")
        })
        .await;
    assert_eq!(permission_event["conversationId"], "conversation");

    wait_control_event(&fixture.controller_events, "session.state", |payload| {
        payload["conversationId"].as_str() == Some("conversation")
            && payload["status"].as_str() == Some("needs_approval")
    })
    .await;

    let snapshot = fixture
        .controller
        .request(
            "host",
            "session.snapshot",
            json!({"conversationId": "conversation"}),
            Some(15_000),
        )
        .await
        .expect("snapshot with pending approval");
    assert_eq!(snapshot["status"], "needs_approval");
    assert_eq!(snapshot["pendingApprovals"].as_array().unwrap().len(), 1);
    assert_eq!(snapshot["pendingApprovals"][0]["approvalRequestId"], "ap-1");
    assert_eq!(snapshot["pendingApprovals"][0]["tool"], "bash");
    assert_eq!(
        snapshot["pendingApprovals"][0]["options"],
        json!(["once", "deny", "remember"])
    );

    let reply = fixture
        .controller
        .request(
            "host",
            "session.approval_reply",
            json!({
                "conversationId": "conversation",
                "approvalRequestId": "ap-1",
                "confirmed": true,
                "remember": true,
            }),
            Some(15_000),
        )
        .await
        .expect("first approval reply wins");
    assert_eq!(reply, json!({"ok": true}));
    assert_eq!(
        fixture.backend.last_reply.lock().unwrap().clone(),
        Some(("conversation".into(), "ap-1".into(), true, true,)),
        "remember is passed through to the existing remote permission reply"
    );

    let resolved = wait_control_event(
        &fixture.controller_events,
        "session.approval_resolved",
        |payload| {
            payload["conversationId"].as_str() == Some("conversation")
                && payload["approvalRequestId"].as_str() == Some("ap-1")
        },
    )
    .await;
    assert_eq!(resolved["confirmed"], true);
    assert_eq!(resolved["deviceId"], "host");

    wait_control_event(&fixture.controller_events, "session.state", |payload| {
        payload["conversationId"].as_str() == Some("conversation")
            && payload["status"].as_str() == Some("running")
    })
    .await;

    // A late reply from the controller is refused without another wire call.
    let late = fixture
        .controller
        .request(
            "host",
            "session.approval_reply",
            json!({
                "conversationId": "conversation",
                "approvalRequestId": "ap-1",
                "confirmed": false,
                "remember": false,
            }),
            Some(15_000),
        )
        .await
        .expect_err("late reply loses");
    assert_eq!(late.code, "already_resolved");
    assert_eq!(late.message, "Already resolved.");

    // The desktop UI late reply is also answered false by the daemon and
    // does not fan out a second resolved message.
    let desktop_late = fixture
        .registry
        .permission_reply("conversation", "ap-1", false, false)
        .await
        .expect("late desktop answer reaches daemon");
    assert!(!desktop_late);
    tokio::time::sleep(Duration::from_millis(50)).await;
    let resolved_count = control_events(&fixture.controller_events, "session.approval_resolved")
        .into_iter()
        .filter(|payload| payload["approvalRequestId"].as_str() == Some("ap-1"))
        .count();
    assert_eq!(resolved_count, 1, "only the winning resolution fans out");

    let snapshot = fixture
        .controller
        .request(
            "host",
            "session.snapshot",
            json!({"conversationId": "conversation"}),
            Some(15_000),
        )
        .await
        .expect("snapshot after resolution");
    assert_eq!(snapshot["pendingApprovals"], json!([]));
    assert_eq!(snapshot["status"], "running");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn desktop_reply_first_wins_and_controller_late_reply_is_refused() {
    let hub = FakeHub::new();
    let permission = event(
        "remote-session",
        json!({
            "type": "permission",
            "conversationId": "conversation",
            "requestId": "ap-2",
            "toolName": "bash",
            "summary": "rm -rf tmp",
            "timeoutMs": 5000,
        }),
    );
    let fixture = fixture(
        &hub,
        vec![
            answer("initialize", initialized()),
            answer("session.create", session_result()),
            answer("session.prompt", json!({ "accepted": true })),
            Step::Send(permission),
            answer("session.approval_reply", json!({ "resolved": true })),
        ],
        true,
    )
    .await;

    fixture
        .controller
        .request(
            "host",
            "session.prompt",
            json!({"conversationId": "conversation", "text": "hello"}),
            Some(15_000),
        )
        .await
        .expect("prompt");
    wait_control_event(
        &fixture.controller_events,
        "session.approval_request",
        |payload| payload["approvalRequestId"].as_str() == Some("ap-2"),
    )
    .await;

    // The desktop host UI approves first through the existing registry.
    let desktop = fixture
        .registry
        .permission_reply("conversation", "ap-2", true, false)
        .await
        .expect("desktop approval");
    assert!(desktop);

    let resolved = wait_control_event(
        &fixture.controller_events,
        "session.approval_resolved",
        |payload| payload["approvalRequestId"].as_str() == Some("ap-2"),
    )
    .await;
    assert_eq!(resolved["confirmed"], true);

    let late = fixture
        .controller
        .request(
            "host",
            "session.approval_reply",
            json!({
                "conversationId": "conversation",
                "approvalRequestId": "ap-2",
                "confirmed": true,
                "remember": false,
            }),
            Some(15_000),
        )
        .await
        .expect_err("controller reply loses to desktop");
    assert_eq!(late.code, "already_resolved");
    assert_eq!(late.message, "Already resolved.");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn unknown_conversation_and_invalid_requests_return_clear_errors() {
    let hub = FakeHub::new();
    let fixture = fixture(
        &hub,
        vec![
            answer("initialize", initialized()),
            answer("session.create", session_result()),
            answer("session.stop", json!({ "ok": true })),
        ],
        true,
    )
    .await;

    for (kind, payload) in [
        ("session.snapshot", json!({"conversationId": "missing"})),
        (
            "session.prompt",
            json!({"conversationId": "missing", "text": "hi"}),
        ),
        ("session.cancel", json!({"conversationId": "missing"})),
        (
            "session.approval_reply",
            json!({
                "conversationId": "missing",
                "approvalRequestId": "ap-1",
                "confirmed": true,
                "remember": false,
            }),
        ),
    ] {
        let error = fixture
            .controller
            .request("host", kind, payload, Some(15_000))
            .await
            .expect_err("unknown conversation");
        assert_eq!(error.code, "unknown_conversation", "{kind}");
    }

    let stop_unknown = fixture
        .adapter
        .handle_request(
            HostRequestContext {
                controller_device_id: "controller".into(),
                kind: "session.stop".into(),
                service: fixture.host.clone(),
            },
            "session.stop",
            json!({"conversationId": "missing"}),
        )
        .await
        .expect_err("stop on unknown conversation");
    assert_eq!(stop_unknown.code, "unknown_conversation");

    // An active session with no matching pending approval is already resolved.
    let not_pending = fixture
        .controller
        .request(
            "host",
            "session.approval_reply",
            json!({
                "conversationId": "conversation",
                "approvalRequestId": "ap-99",
                "confirmed": true,
                "remember": false,
            }),
            Some(15_000),
        )
        .await
        .expect_err("no pending approval");
    assert_eq!(not_pending.code, "already_resolved");

    let empty_prompt = fixture
        .controller
        .request(
            "host",
            "session.prompt",
            json!({"conversationId": "conversation", "text": "   "}),
            Some(15_000),
        )
        .await
        .expect_err("empty prompt");
    assert_eq!(empty_prompt.code, "empty_prompt");

    let images = fixture
        .controller
        .request(
            "host",
            "session.prompt",
            json!({
                "conversationId": "conversation",
                "text": "look",
                "images": ["data:image/png;base64,AAAA"],
            }),
            Some(15_000),
        )
        .await
        .expect_err("images unsupported");
    assert_eq!(images.code, "invalid_input");

    let bad_confirm = fixture
        .controller
        .request(
            "host",
            "session.approval_reply",
            json!({
                "conversationId": "conversation",
                "approvalRequestId": "ap-1",
                "confirmed": "yes",
            }),
            Some(15_000),
        )
        .await
        .expect_err("bad confirmed type");
    assert_eq!(bad_confirm.code, "invalid_input");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn session_stop_maps_result_and_relays_stopped_state() {
    let hub = FakeHub::new();
    let fixture = fixture(
        &hub,
        vec![
            answer("initialize", initialized()),
            answer("session.create", session_result()),
            answer("session.stop", json!({ "ok": true })),
        ],
        true,
    )
    .await;

    // Attaching happens on list/snapshot/prompt; list attaches the controller.
    fixture
        .controller
        .request("host", "sessions.list", json!({}), Some(15_000))
        .await
        .expect("sessions.list");

    // B1's request kinds do not forward `session.stop`; the adapter still
    // maps it when a dispatcher invokes it directly.
    let stopped = fixture
        .adapter
        .handle_request(
            HostRequestContext {
                controller_device_id: "controller".into(),
                kind: "session.stop".into(),
                service: fixture.host.clone(),
            },
            "session.stop",
            json!({"conversationId": "conversation"}),
        )
        .await
        .expect("session.stop");
    assert_eq!(stopped, json!({"stopped": true}));

    let state = wait_control_event(&fixture.controller_events, "session.state", |payload| {
        payload["conversationId"].as_str() == Some("conversation")
            && payload["status"].as_str() == Some("stopped")
    })
    .await;
    assert_eq!(state["deviceId"], "host");

    let snapshot = fixture
        .controller
        .request(
            "host",
            "session.snapshot",
            json!({"conversationId": "conversation"}),
            Some(15_000),
        )
        .await
        .expect("snapshot after stop");
    assert_eq!(snapshot["status"], "stopped");

    let again = fixture
        .adapter
        .handle_request(
            HostRequestContext {
                controller_device_id: "controller".into(),
                kind: "session.stop".into(),
                service: fixture.host.clone(),
            },
            "session.stop",
            json!({"conversationId": "conversation"}),
        )
        .await
        .expect_err("already stopped");
    assert_eq!(again.code, "unknown_conversation");
}

#[derive(Default)]
struct RecordingLocalRuntime {
    starts: StdMutex<Vec<StartRequest>>,
    prompts: StdMutex<Vec<(String, String)>>,
    cancels: StdMutex<Vec<String>>,
    replies: StdMutex<Vec<(String, String, bool, bool)>>,
}

#[async_trait]
impl LocalRuntime for RecordingLocalRuntime {
    async fn start(&self, request: StartRequest) -> Result<(), String> {
        self.starts.lock().unwrap().push(request);
        Ok(())
    }

    async fn prompt(
        &self,
        conversation_id: &str,
        text: &str,
        _images: Option<Vec<PromptImage>>,
    ) -> Result<(), String> {
        self.prompts
            .lock()
            .unwrap()
            .push((conversation_id.to_string(), text.to_string()));
        Ok(())
    }

    async fn cancel(&self, conversation_id: &str) -> Result<(), String> {
        self.cancels
            .lock()
            .unwrap()
            .push(conversation_id.to_string());
        Ok(())
    }

    async fn approval_reply(
        &self,
        conversation_id: &str,
        approval_request_id: &str,
        confirmed: bool,
        remember: bool,
    ) -> runtime::PermissionReplyOutcome {
        self.replies.lock().unwrap().push((
            conversation_id.to_string(),
            approval_request_id.to_string(),
            confirmed,
            remember,
        ));
        runtime::PermissionReplyOutcome {
            resolved: true,
            error: None,
        }
    }

    async fn configure(
        &self,
        _conversation_id: &str,
        _permission_mode: Option<PermissionMode>,
        _web_search_enabled: Option<bool>,
    ) -> Result<bool, String> {
        Ok(true)
    }
}

struct NoopLocalNotifier;

#[async_trait]
impl HostNotifier for NoopLocalNotifier {
    async fn session_event(
        &self,
        _device_id: &str,
        _conversation_id: &str,
        _event_seq: u64,
        _event: &Value,
    ) {
    }

    async fn approval_request(
        &self,
        _device_id: &str,
        _conversation_id: &str,
        _approval_request_id: &str,
        _tool: &str,
        _summary: &str,
        _options: &[String],
    ) {
    }

    async fn approval_resolved(
        &self,
        _device_id: &str,
        _conversation_id: &str,
        _approval_request_id: &str,
        _confirmed: bool,
    ) {
    }

    async fn state(&self, _device_id: &str, _conversation_id: &str, _status: SessionStatus) {}
}

/// Combined merged-main test: real B4a local adapter registered first, SSH
/// adapter second. Covers sessions.list aggregation and local->SSH handoff
/// routing on one conversation id.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn real_local_and_ssh_adapters_aggregate_lists_and_hand_off_ownership() {
    let hub = FakeHub::new();
    let env = environment();
    let permission = event(
        "remote-session",
        json!({
            "type": "permission",
            "conversationId": "conv-shared",
            "requestId": "ap-77",
            "toolName": "bash",
            "summary": "echo ssh",
            "timeoutMs": 5000,
        }),
    );
    env.push_connection(vec![
        answer("initialize", initialized()),
        answer("session.create", session_result()),
        answer("session.prompt", json!({ "accepted": true })),
        Step::Send(permission),
        answer("session.approval_reply", json!({ "resolved": true })),
        answer("session.cancel", json!({ "cancelled": true })),
    ]);
    let backend = Arc::new(TestBackend::new(env.clone()));
    let registry = backend.registry.clone();
    let host_dir = tempfile::tempdir().expect("host identity dir");
    let controller_dir = tempfile::tempdir().expect("controller identity dir");
    let (host, _host_events) = service_with(&hub, Some(host_dir.path()));

    let local_runtime = Arc::new(RecordingLocalRuntime::default());
    let local_adapter = Arc::new(LocalHostAdapter::new(
        local_runtime.clone(),
        Arc::new(NoopLocalNotifier),
        None,
    ));
    // Registration order matches lib.rs setup: local first, SSH second.
    host.register_host_adapter(local_adapter);
    let ssh_adapter = Arc::new(SshHostAdapter::new(backend.clone(), host.clone()));
    registry.set_observer(ssh_adapter.observer());
    host.register_host_adapter(ssh_adapter);

    let (controller, controller_events) = service_with(&hub, Some(controller_dir.path()));
    host.configure(configure_input("host", "user-1"))
        .expect("configure host");
    controller
        .configure(configure_input("controller", "user-1"))
        .expect("configure controller");
    host.connect().await.expect("host connects");
    controller.connect().await.expect("controller connects");
    let ready = wait_until(Duration::from_secs(15), || {
        controller.status().online.iter().any(|peer| {
            peer.device_id == "host"
                && peer.capabilities.host
                && peer.capabilities.agent
                && peer.capabilities.ssh
        }) && host
            .status()
            .online
            .iter()
            .any(|peer| peer.device_id == "controller")
    })
    .await;
    assert!(
        ready,
        "both peers online with merged local+ssh capabilities"
    );
    peer_keys(&host, &controller).expect("peer keys");

    // Local starts and owns two conversations first.
    for conversation_id in ["conv-local", "conv-shared"] {
        let started = controller
            .request(
                "host",
                "session.start",
                json!({"conversationId": conversation_id}),
                Some(15_000),
            )
            .await
            .expect("local start");
        assert_eq!(
            started,
            json!({
                "started": true,
                "hostKind": "local",
                "hostAlias": null,
            })
        );
    }
    let local_prompt = controller
        .request(
            "host",
            "session.prompt",
            json!({"conversationId": "conv-shared", "text": "local hello"}),
            Some(15_000),
        )
        .await
        .expect("local prompt");
    assert_eq!(local_prompt, json!({"accepted": true}));
    assert_eq!(
        local_runtime.prompts.lock().unwrap().as_slice(),
        &[("conv-shared".to_string(), "local hello".to_string())]
    );

    // Hand off the same conversationId to SSH.
    let ssh_start = controller
        .request(
            "host",
            "session.start",
            json!({
                "conversationId": "conv-shared",
                "sshAlias": "host",
            }),
            Some(15_000),
        )
        .await
        .expect("SSH start");
    assert_eq!(
        ssh_start,
        json!({
            "started": true,
            "hostKind": "ssh",
            "hostAlias": "host",
        })
    );

    // Snapshot routes to SSH even though local still tracks conv-shared.
    let snapshot = controller
        .request(
            "host",
            "session.snapshot",
            json!({"conversationId": "conv-shared"}),
            Some(15_000),
        )
        .await
        .expect("snapshot after handoff");
    assert_eq!(snapshot["hostKind"], "ssh");
    assert_eq!(snapshot["hostAlias"], "host");

    // Prompt routes to SSH, not the local runtime.
    let ssh_prompt = controller
        .request(
            "host",
            "session.prompt",
            json!({"conversationId": "conv-shared", "text": "ssh hello"}),
            Some(15_000),
        )
        .await
        .expect("SSH prompt");
    assert_eq!(ssh_prompt, json!({"accepted": true}));
    assert_eq!(
        backend.prompts.lock().unwrap().as_slice(),
        &[("conv-shared".to_string(), "ssh hello".to_string())]
    );
    assert_eq!(
        local_runtime.prompts.lock().unwrap().len(),
        1,
        "local runtime did not see the SSH prompt"
    );

    wait_control_event(&controller_events, "session.approval_request", |payload| {
        payload["conversationId"].as_str() == Some("conv-shared")
            && payload["approvalRequestId"].as_str() == Some("ap-77")
    })
    .await;

    // Approval reply routes to SSH, not the local runtime.
    let reply = controller
        .request(
            "host",
            "session.approval_reply",
            json!({
                "conversationId": "conv-shared",
                "approvalRequestId": "ap-77",
                "confirmed": true,
                "remember": false,
            }),
            Some(15_000),
        )
        .await
        .expect("SSH approval reply");
    assert_eq!(reply, json!({"ok": true}));
    assert_eq!(
        backend.last_reply.lock().unwrap().clone(),
        Some(("conv-shared".to_string(), "ap-77".to_string(), true, false,))
    );
    assert!(local_runtime.replies.lock().unwrap().is_empty());

    // Cancel routes to SSH, not the local runtime.
    let cancel = controller
        .request(
            "host",
            "session.cancel",
            json!({"conversationId": "conv-shared"}),
            Some(15_000),
        )
        .await
        .expect("SSH cancel");
    assert_eq!(cancel, json!({"cancelled": true}));
    assert!(local_runtime.cancels.lock().unwrap().is_empty());

    // sessions.list aggregates local and SSH, with conv-shared owned by SSH
    // exactly once despite the stale local entry.
    let listed = controller
        .request("host", "sessions.list", json!({}), Some(15_000))
        .await
        .expect("aggregated sessions.list");
    let sessions = listed["sessions"].as_array().expect("sessions array");
    assert_eq!(
        sessions.len(),
        2,
        "aggregated list deduplicated: {sessions:?}"
    );
    let local = sessions
        .iter()
        .find(|session| session["conversationId"] == "conv-local")
        .expect("local session listed");
    assert_eq!(local["hostKind"], "local");
    assert_eq!(local["hostAlias"], Value::Null);
    let shared = sessions
        .iter()
        .find(|session| session["conversationId"] == "conv-shared")
        .expect("handed-off session listed");
    assert_eq!(shared["hostKind"], "ssh");
    assert_eq!(shared["hostAlias"], "host");
    assert_eq!(
        sessions
            .iter()
            .filter(|session| session["conversationId"] == "conv-shared")
            .count(),
        1
    );

    let hosts = controller
        .request("host", "ssh.list", json!({}), Some(15_000))
        .await
        .expect("ssh.list still works");
    assert_eq!(hosts["hosts"][0]["alias"], "host");

    // Non-conversation SSH host requests fall past the local adapter to the
    // SSH adapter, even after conversations are owned by local and SSH.
    let added = controller
        .request(
            "host",
            "ssh.add",
            json!({"alias": "prod", "hostname": "prod.example.com", "user": "deploy"}),
            Some(15_000),
        )
        .await
        .expect("ssh.add past local adapter");
    assert_eq!(
        added,
        json!({
            "host": {
                "alias": "prod",
                "hostname": "prod.example.com",
                "user": "deploy",
                "port": 22,
            }
        })
    );
    assert_eq!(
        backend.adds.lock().unwrap().as_slice(),
        &[SshAddHostInput {
            alias: "prod".into(),
            hostname: "prod.example.com".into(),
            user: Some("deploy".into()),
            port: 22,
        }]
    );
    let config = std::fs::read_to_string(backend.ssh_config()).expect("ssh config written");
    assert!(config.contains("Host prod"));

    let ready = controller
        .request("host", "ssh.setup", json!({"alias": "host"}), Some(15_000))
        .await
        .expect("ssh.setup past local adapter");
    assert_eq!(ready, json!({"ready": true}));
    assert_eq!(backend.setups.lock().unwrap().as_slice(), &["host"]);

    let unknown = controller
        .request("host", "ssh.remove", json!({"alias": "host"}), Some(15_000))
        .await
        .expect_err("unknown kind");
    assert_eq!(unknown.code, "unsupported");
}

async fn pending_cleared_by_daemon_event(
    event_type: &str,
    event_payload: Value,
    expected_status: &str,
    request_id: &str,
) {
    let hub = FakeHub::new();
    let permission = event(
        "remote-session",
        json!({
            "type": "permission",
            "conversationId": "conversation",
            "requestId": request_id,
            "toolName": "bash",
            "summary": "echo hi",
            "timeoutMs": 5000,
        }),
    );
    let follow_up = event(
        "remote-session",
        json!({
            "type": event_type,
            "conversationId": "conversation",
            "eventPayload": event_payload,
        }),
    );
    let fixture = fixture(
        &hub,
        vec![
            answer("initialize", initialized()),
            answer("session.create", session_result()),
            answer("session.prompt", json!({ "accepted": true })),
            Step::Send(permission),
            Step::Send(follow_up),
        ],
        true,
    )
    .await;

    fixture
        .controller
        .request(
            "host",
            "session.prompt",
            json!({"conversationId": "conversation", "text": "hello"}),
            Some(15_000),
        )
        .await
        .expect("prompt");

    wait_control_event(
        &fixture.controller_events,
        "session.approval_request",
        |payload| payload["approvalRequestId"].as_str() == Some(request_id),
    )
    .await;
    let resolved = wait_control_event(
        &fixture.controller_events,
        "session.approval_resolved",
        |payload| {
            payload["conversationId"].as_str() == Some("conversation")
                && payload["approvalRequestId"].as_str() == Some(request_id)
        },
    )
    .await;
    assert_eq!(resolved["confirmed"], false);
    assert_eq!(resolved["deviceId"], "host");

    let snapshot = fixture
        .controller
        .request(
            "host",
            "session.snapshot",
            json!({"conversationId": "conversation"}),
            Some(15_000),
        )
        .await
        .expect("snapshot after daemon-side resolution");
    assert_eq!(snapshot["pendingApprovals"], json!([]));
    assert_eq!(snapshot["status"], expected_status);

    // A late controller reply after daemon-side invalidation is already_resolved.
    let late = fixture
        .controller
        .request(
            "host",
            "session.approval_reply",
            json!({
                "conversationId": "conversation",
                "approvalRequestId": request_id,
                "confirmed": true,
                "remember": false,
            }),
            Some(15_000),
        )
        .await
        .expect_err("late reply after daemon cleared pending");
    assert_eq!(late.code, "already_resolved");
    tokio::time::sleep(Duration::from_millis(50)).await;
    let denied = control_events(&fixture.controller_events, "session.approval_resolved")
        .into_iter()
        .filter(|payload| payload["approvalRequestId"].as_str() == Some(request_id))
        .count();
    assert_eq!(denied, 1, "one denied resolution is emitted");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn daemon_tool_event_clears_pending_approval_and_emits_denied_resolution() {
    pending_cleared_by_daemon_event(
        "tool",
        json!({"toolCallId": "tc-1", "name": "bash", "status": "end"}),
        "running",
        "ap-10",
    )
    .await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn daemon_settled_event_clears_pending_approval_timeout_or_cancel() {
    pending_cleared_by_daemon_event("settled", json!({"outcome": "denied"}), "idle", "ap-11").await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn daemon_error_event_clears_pending_approval_and_marks_failed() {
    pending_cleared_by_daemon_event(
        "error",
        json!({"code": "run-failed", "message": "run failed"}),
        "failed",
        "ap-12",
    )
    .await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn controller_cancel_clears_pending_approval_and_emits_denied_resolution() {
    let hub = FakeHub::new();
    let permission = event(
        "remote-session",
        json!({
            "type": "permission",
            "conversationId": "conversation",
            "requestId": "ap-20",
            "toolName": "bash",
            "summary": "echo hi",
            "timeoutMs": 5000,
        }),
    );
    let fixture = fixture(
        &hub,
        vec![
            answer("initialize", initialized()),
            answer("session.create", session_result()),
            answer("session.prompt", json!({ "accepted": true })),
            Step::Send(permission),
            answer("session.cancel", json!({ "cancelled": true })),
        ],
        true,
    )
    .await;
    fixture
        .controller
        .request(
            "host",
            "session.prompt",
            json!({"conversationId": "conversation", "text": "hello"}),
            Some(15_000),
        )
        .await
        .expect("prompt");
    wait_control_event(
        &fixture.controller_events,
        "session.approval_request",
        |payload| payload["approvalRequestId"].as_str() == Some("ap-20"),
    )
    .await;

    let cancelled = fixture
        .controller
        .request(
            "host",
            "session.cancel",
            json!({"conversationId": "conversation"}),
            Some(15_000),
        )
        .await
        .expect("cancel");
    assert_eq!(cancelled, json!({"cancelled": true}));

    let resolved = wait_control_event(
        &fixture.controller_events,
        "session.approval_resolved",
        |payload| payload["approvalRequestId"].as_str() == Some("ap-20"),
    )
    .await;
    assert_eq!(resolved["confirmed"], false);
    let snapshot = fixture
        .controller
        .request(
            "host",
            "session.snapshot",
            json!({"conversationId": "conversation"}),
            Some(15_000),
        )
        .await
        .expect("snapshot after cancel");
    assert_eq!(snapshot["pendingApprovals"], json!([]));
    assert_eq!(snapshot["status"], "idle");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn stop_clears_pending_approval_and_emits_denied_resolution() {
    let hub = FakeHub::new();
    let permission = event(
        "remote-session",
        json!({
            "type": "permission",
            "conversationId": "conversation",
            "requestId": "ap-21",
            "toolName": "bash",
            "summary": "echo hi",
            "timeoutMs": 5000,
        }),
    );
    let fixture = fixture(
        &hub,
        vec![
            answer("initialize", initialized()),
            answer("session.create", session_result()),
            answer("session.prompt", json!({ "accepted": true })),
            Step::Send(permission),
            answer("session.stop", json!({ "ok": true })),
        ],
        true,
    )
    .await;
    fixture
        .controller
        .request(
            "host",
            "session.prompt",
            json!({"conversationId": "conversation", "text": "hello"}),
            Some(15_000),
        )
        .await
        .expect("prompt");
    wait_control_event(
        &fixture.controller_events,
        "session.approval_request",
        |payload| payload["approvalRequestId"].as_str() == Some("ap-21"),
    )
    .await;

    let stopped = fixture
        .adapter
        .handle_request(
            HostRequestContext {
                controller_device_id: "controller".into(),
                kind: "session.stop".into(),
                service: fixture.host.clone(),
            },
            "session.stop",
            json!({"conversationId": "conversation"}),
        )
        .await
        .expect("stop");
    assert_eq!(stopped, json!({"stopped": true}));

    let resolved = wait_control_event(
        &fixture.controller_events,
        "session.approval_resolved",
        |payload| payload["approvalRequestId"].as_str() == Some("ap-21"),
    )
    .await;
    assert_eq!(resolved["confirmed"], false);
    wait_control_event(&fixture.controller_events, "session.state", |payload| {
        payload["conversationId"].as_str() == Some("conversation")
            && payload["status"].as_str() == Some("stopped")
    })
    .await;
    let snapshot = fixture
        .controller
        .request(
            "host",
            "session.snapshot",
            json!({"conversationId": "conversation"}),
            Some(15_000),
        )
        .await
        .expect("snapshot after stop");
    assert_eq!(snapshot["pendingApprovals"], json!([]));
    assert_eq!(snapshot["status"], "stopped");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn snapshot_bounds_events_to_latest_200_and_marks_truncated() {
    let hub = FakeHub::new();
    let fixture = fixture(
        &hub,
        vec![
            answer("initialize", initialized()),
            answer("session.create", session_result()),
        ],
        true,
    )
    .await;
    let observer = fixture.adapter.observer();
    observer.session_opened("conv-many", "host");
    for index in 0..205 {
        observer.session_event(
            "conv-many",
            "host",
            json!({
                "type": "delta",
                "conversationId": "conv-many",
                "text": format!("m{index}"),
            }),
        );
    }
    let snapshot = fixture
        .controller
        .request(
            "host",
            "session.snapshot",
            json!({"conversationId": "conv-many"}),
            Some(15_000),
        )
        .await
        .expect("snapshot");
    assert_eq!(snapshot["seq"], 205);
    assert_eq!(snapshot["truncated"], true);
    let events = snapshot["events"].as_array().expect("events array");
    assert_eq!(events.len(), 200);
    assert_eq!(events[0]["text"], "m5");
    assert_eq!(events[199]["text"], "m204");
}
