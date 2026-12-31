//! Control service: managed state, relay connection loop, handshakes,
//! controller request/reply correlation and host adapter dispatch.

use std::collections::{HashMap, VecDeque};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use async_trait::async_trait;
use rand::rngs::OsRng;
use rand::RngCore;
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};
use tauri::Emitter;
use tokio::sync::{oneshot, Mutex as AsyncMutex, Notify};
use tokio::task::AbortHandle;
use tokio::time::Instant;
use zeroize::Zeroizing;

use super::crypto::{
    b64url_encode, decode_key, derive_initiator_keys, derive_responder_keys, Ephemeral,
    HandshakeMessage, Identity, SecureSession, SessionRole, KEY_LEN,
};
use super::protocol::{
    client_frame_message, decode_relay_payload, hello_message, parse_server_message,
    validate_device_id, ControlConfigureInput, ControlError, ControlStatus, HandshakePayload,
    HostCapabilities, IdentityInfo, InnerMessage, PeerKeyInput, PeerPresence, PresencePayload,
    RelayPayload, ServerMessage, DEFAULT_REQUEST_TIMEOUT_MS, HANDSHAKE_TIMEOUT_SECS,
    PROTOCOL_VERSION,
};
use super::relay::{
    backoff_delay, RelayChannel, RelayEvent, RelayReceiver, RelaySender, RelayTransport,
    WsTransport,
};

/// Event channel for online peer changes.
pub const EVENT_PRESENCE: &str = "control://presence";
/// Event channel for unsolicited inner messages.
pub const EVENT_CONTROL_EVENT: &str = "control://event";
/// Event channel for connection status changes.
pub const EVENT_STATUS: &str = "control://status";

/// Maximum queued inner messages per peer while a handshake is pending.
pub const MAX_PEER_OUTBOX: usize = 64;
/// Request timeout bounds in milliseconds.
const MIN_REQUEST_TIMEOUT_MS: u64 = 1;
const MAX_REQUEST_TIMEOUT_MS: u64 = 300_000;
/// Minimum interval between accepted inbound `hs1` frames from one peer.
const MIN_HS1_INTERVAL: Duration = Duration::from_secs(1);

#[cfg(test)]
pub(crate) mod test_hooks {
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::{Arc, Mutex, OnceLock};

    use tokio::sync::Notify;

    pub(crate) struct SendGate {
        peer: String,
        armed: AtomicBool,
        entered: Notify,
        release: Notify,
    }

    impl SendGate {
        pub(crate) async fn entered(&self) {
            self.entered.notified().await;
        }

        pub(crate) fn release(&self) {
            self.release.notify_one();
        }
    }

    static GATE: OnceLock<Mutex<Option<Arc<SendGate>>>> = OnceLock::new();

    fn slot() -> &'static Mutex<Option<Arc<SendGate>>> {
        GATE.get_or_init(|| Mutex::new(None))
    }

    pub(crate) fn install_send_gate(peer: &str) -> Arc<SendGate> {
        let gate = Arc::new(SendGate {
            peer: peer.to_string(),
            armed: AtomicBool::new(true),
            entered: Notify::new(),
            release: Notify::new(),
        });
        *slot().lock().unwrap() = Some(gate.clone());
        gate
    }

    pub(crate) fn remove_send_gate(peer: &str) {
        let mut slot = slot().lock().unwrap();
        if slot.as_ref().map(|gate| gate.peer == peer).unwrap_or(false) {
            *slot = None;
        }
    }

    pub(crate) async fn after_seal(peer: &str) {
        let gate = {
            let slot = slot().lock().unwrap();
            slot.as_ref().filter(|gate| gate.peer == peer).cloned()
        };
        let Some(gate) = gate else {
            return;
        };
        if gate.armed.swap(false, Ordering::SeqCst) {
            gate.entered.notify_one();
            gate.release.notified().await;
        }
    }
}

/// Host request kinds defined by the v1 contract.
pub const CONTROLLER_REQUEST_KINDS: [&str; 10] = [
    "sessions.list",
    "session.snapshot",
    "session.prompt",
    "session.configure",
    "session.cancel",
    "session.approval_reply",
    "session.start",
    "ssh.list",
    "ssh.add",
    "ssh.setup",
];

/// Unsolicited host-to-controller inner kinds.
pub const UNSOLICITED_KINDS: [&str; 4] = [
    "session.event",
    "session.approval_request",
    "session.approval_resolved",
    "session.state",
];

/// Sink for Tauri events. Injectable so tests never need an app handle.
pub trait ControlEventSink: Send + Sync {
    /// Emit one event with a JSON payload.
    fn emit(&self, event: &str, payload: Value);
}

struct TauriEventSink {
    app: tauri::AppHandle,
}

impl ControlEventSink for TauriEventSink {
    fn emit(&self, event: &str, payload: Value) {
        if let Err(error) = self.app.emit(event, payload) {
            log::warn!("Could not emit {event}: {error}");
        }
    }
}

/// Context passed to a host adapter for one controller request.
#[derive(Clone)]
#[allow(dead_code)]
pub struct HostRequestContext {
    /// Device id of the controller that sent the request.
    pub controller_device_id: String,
    /// The request kind.
    pub kind: String,
    /// The service, so the adapter can send events and replies.
    pub service: ControlService,
}

/// A host adapter handles controller requests for one runtime (local or SSH).
#[async_trait]
pub trait HostAdapter: Send + Sync {
    /// Capabilities this adapter contributes to the device hello.
    fn capabilities(&self) -> HostCapabilities {
        HostCapabilities::default()
    }

    /// Handle one request. Return `ControlError::unsupported` when the adapter
    /// does not handle the kind so the next adapter can be tried.
    async fn handle_request(
        &self,
        ctx: HostRequestContext,
        kind: &str,
        payload: Value,
    ) -> Result<Value, ControlError>;
}

/// Supplies a fresh bearer token when the relay closes a socket with 4001.
#[async_trait]
pub trait TokenProvider: Send + Sync {
    /// Return a fresh JWT. The result is kept in memory only.
    async fn fresh_token(&self) -> Result<String, ControlError>;
}

#[derive(Clone)]
struct ControlConfig {
    relay_url: String,
    token: String,
    device_id: String,
    user_id: String,
    /// Stored for host adapters that need the configured push endpoint.
    #[allow(dead_code)]
    push_url: Option<String>,
    /// The shell's attested inference proxy, used when hosting remote turns.
    proxy_url: Option<String>,
}

struct PendingInitiator {
    ephemeral: Ephemeral,
    peer_key: [u8; KEY_LEN],
}

struct QueueItem {
    kind: String,
    fields: Map<String, Value>,
    request_id: Option<String>,
}

#[derive(Default)]
struct PeerLink {
    session: Option<SecureSession>,
    pending_initiator: Option<PendingInitiator>,
    handshake_started: Option<Instant>,
    outbox: VecDeque<QueueItem>,
}

impl PeerLink {
    fn is_ready(&self) -> bool {
        self.session
            .as_ref()
            .map(|session| session.ready_sent() && session.ready_received())
            .unwrap_or(false)
    }
}

struct PendingRequest {
    peer: String,
    frame_id: Option<String>,
    reply_tx: oneshot::Sender<Result<Value, ControlError>>,
}

type SenderHandle = Arc<AsyncMutex<Box<dyn RelaySender>>>;

struct ManagerHandle {
    abort: AbortHandle,
}

struct CoreState {
    config: Option<ControlConfig>,
    identity: Option<Identity>,
    own_public_key: Option<String>,
    peer_keys: HashMap<String, String>,
    online: Vec<PeerPresence>,
    connected: bool,
    desired: bool,
    generation: u64,
    manager: Option<ManagerHandle>,
    sender: Option<SenderHandle>,
    links: HashMap<String, PeerLink>,
    pending: HashMap<String, PendingRequest>,
    adapters: Vec<Arc<dyn HostAdapter>>,
    app_data_dir: Option<PathBuf>,
    events: Arc<dyn ControlEventSink>,
    token_provider: Option<Arc<dyn TokenProvider>>,
    last_hs1: HashMap<String, Instant>,
    /// Explicit conversation ownership: conversation id -> adapter index.
    /// `session.start` records the adapter that handled it (handoff from local
    /// to SSH overwrites the previous owner); later conversation-scoped
    /// requests route to that adapter first.
    conversation_owners: HashMap<String, usize>,
}

struct Inner {
    state: Mutex<CoreState>,
    transport: Arc<dyn RelayTransport>,
    handshake_timeout: Duration,
    handshake_wake: Notify,
    /// Per-peer outbound ordering. A peer's frames are sealed and sent while
    /// holding this lock so concurrent senders cannot reorder sequence numbers.
    outbound: Mutex<HashMap<String, Arc<AsyncMutex<()>>>>,
}

impl CoreState {
    fn status(&self, reason: Option<String>) -> ControlStatus {
        ControlStatus {
            configured: self.config.is_some(),
            connected: self.connected,
            user_id: self.config.as_ref().map(|c| c.user_id.clone()),
            device_id: self.config.as_ref().map(|c| c.device_id.clone()),
            own_public_key: self
                .own_public_key
                .clone()
                .or_else(|| self.identity.as_ref().map(Identity::public_key)),
            online: self.online.clone(),
            reason,
        }
    }
}

enum ConnectionOutcome {
    Closed { code: Option<u16>, welcomed: bool },
}

/// Managed control-core service.
#[derive(Clone)]
pub struct ControlService {
    inner: Arc<Inner>,
}

impl ControlService {
    /// Build the service for the running app: Tauri event sink, app data
    /// directory for the identity file, and the rustls WebSocket transport.
    pub fn new(app: &tauri::AppHandle) -> Self {
        let dir = {
            use tauri::Manager;
            app.path().app_data_dir().ok()
        };
        Self {
            inner: Arc::new(Inner {
                state: Mutex::new(CoreState {
                    config: None,
                    identity: None,
                    own_public_key: None,
                    peer_keys: HashMap::new(),
                    online: Vec::new(),
                    connected: false,
                    desired: false,
                    generation: 0,
                    manager: None,
                    sender: None,
                    links: HashMap::new(),
                    pending: HashMap::new(),
                    adapters: Vec::new(),
                    app_data_dir: dir,
                    events: Arc::new(TauriEventSink { app: app.clone() }),
                    token_provider: None,
                    last_hs1: HashMap::new(),
                    conversation_owners: HashMap::new(),
                }),
                transport: Arc::new(WsTransport::new()),
                handshake_timeout: Duration::from_secs(HANDSHAKE_TIMEOUT_SECS),
                handshake_wake: Notify::new(),
                outbound: Mutex::new(HashMap::new()),
            }),
        }
    }

    /// Build a service with an injected transport, event sink and directory.
    /// Used by tests and by platform shells that supply their own transport.
    #[allow(dead_code)]
    pub fn with_parts(
        transport: Arc<dyn RelayTransport>,
        events: Arc<dyn ControlEventSink>,
        app_data_dir: Option<PathBuf>,
    ) -> Self {
        Self::with_parts_and_timeout(
            transport,
            events,
            app_data_dir,
            Duration::from_secs(HANDSHAKE_TIMEOUT_SECS),
        )
    }

    /// Build a service with a custom handshake timeout. Tests use this to
    /// exercise timeout expiry without waiting the production ten seconds.
    #[allow(dead_code)]
    pub fn with_parts_and_timeout(
        transport: Arc<dyn RelayTransport>,
        events: Arc<dyn ControlEventSink>,
        app_data_dir: Option<PathBuf>,
        handshake_timeout: Duration,
    ) -> Self {
        Self {
            inner: Arc::new(Inner {
                state: Mutex::new(CoreState {
                    config: None,
                    identity: None,
                    own_public_key: None,
                    peer_keys: HashMap::new(),
                    online: Vec::new(),
                    connected: false,
                    desired: false,
                    generation: 0,
                    manager: None,
                    sender: None,
                    links: HashMap::new(),
                    pending: HashMap::new(),
                    adapters: Vec::new(),
                    app_data_dir,
                    events,
                    token_provider: None,
                    last_hs1: HashMap::new(),
                    conversation_owners: HashMap::new(),
                }),
                transport,
                handshake_timeout,
                handshake_wake: Notify::new(),
                outbound: Mutex::new(HashMap::new()),
            }),
        }
    }

    /// The attested inference proxy this shell's webview configured, when any.
    /// Host adapters use it when starting local sessions for remote controllers.
    pub fn host_proxy_url(&self) -> Option<String> {
        self.lock()
            .config
            .as_ref()
            .and_then(|config| config.proxy_url.clone())
    }

    /// Install the token provider consulted after a 4001 relay close.
    #[allow(dead_code)]
    pub fn set_token_provider(&self, provider: Arc<dyn TokenProvider>) {
        self.lock().token_provider = Some(provider);
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, CoreState> {
        self.inner
            .state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    fn outbound_lock(&self, peer: &str) -> Arc<AsyncMutex<()>> {
        let mut locks = self
            .inner
            .outbound
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        locks
            .entry(peer.to_string())
            .or_insert_with(|| Arc::new(AsyncMutex::new(())))
            .clone()
    }

    /// Register a host adapter. Its capabilities join the hello and it
    /// handles controller requests in registration order.
    #[allow(dead_code)]
    pub fn register_host_adapter(&self, adapter: Arc<dyn HostAdapter>) {
        self.lock().adapters.push(adapter);
    }

    /// Merged capability set from all registered host adapters.
    pub fn host_capabilities(&self) -> HostCapabilities {
        let adapters: Vec<Arc<dyn HostAdapter>> = self.lock().adapters.clone();
        let mut caps = HostCapabilities::default();
        for adapter in adapters {
            caps.merge(adapter.capabilities());
        }
        caps
    }

    /// Validate and store the control configuration in memory. The token is
    /// never persisted. Any active connection is stopped.
    pub fn configure(&self, input: ControlConfigureInput) -> Result<ControlStatus, ControlError> {
        validate_relay_url(&input.relay_url)?;
        if input.token.trim().is_empty() {
            return Err(ControlError::new(
                "invalid_token",
                "token must not be empty",
            ));
        }
        validate_device_id(&input.device_id)?;
        if input.user_id.trim().is_empty() || input.user_id.chars().count() > 200 {
            return Err(ControlError::new(
                "invalid_user_id",
                "userId must be 1..200 characters",
            ));
        }
        if let Some(push_url) = &input.push_url {
            validate_http_url(push_url)?;
        }
        if let Some(proxy_url) = &input.proxy_url {
            crate::agent::provider::validate_proxy_url(proxy_url).map_err(|_| {
                ControlError::new("invalid_url", "proxyUrl is not a valid inference proxy URL")
            })?;
        }

        let (old_pending, was_active, status) = {
            let mut state = self.lock();
            if let Some(manager) = state.manager.take() {
                manager.abort.abort();
            }
            let was_active = state.desired || state.connected || state.sender.is_some();
            state.desired = false;
            state.generation = state.generation.wrapping_add(1);
            state.connected = false;
            state.sender = None;
            state.online.clear();
            state.links.clear();
            let old_pending: Vec<PendingRequest> = state.pending.drain().map(|(_, p)| p).collect();
            let old_user = state.config.as_ref().map(|c| c.user_id.clone());
            if old_user.as_deref() != Some(input.user_id.as_str()) {
                state.identity = None;
                state.own_public_key = None;
                // Peer keys belong to the signed-in account. A different
                // account must not inherit trust in the previous one's peers.
                state.peer_keys.clear();
            }
            state.last_hs1.clear();
            state.peer_keys.remove(&input.device_id);
            state.config = Some(ControlConfig {
                relay_url: input.relay_url,
                token: input.token,
                device_id: input.device_id,
                user_id: input.user_id,
                push_url: input.push_url,
                proxy_url: input.proxy_url,
            });
            (old_pending, was_active, state.status(None))
        };
        for pending in old_pending {
            let _ = pending.reply_tx.send(Err(ControlError::new(
                "disconnected",
                "control configuration changed",
            )));
        }
        if was_active {
            self.emit_presence(Vec::new());
            self.emit_status(Some("configured".into()));
        }
        Ok(status)
    }

    /// Replace the in-memory token and reconnect when a connection is active.
    pub async fn update_token(&self, token: String) -> Result<ControlStatus, ControlError> {
        if token.trim().is_empty() {
            return Err(ControlError::new(
                "invalid_token",
                "token must not be empty",
            ));
        }
        let (restart, old_pending, status) = {
            let mut state = self.lock();
            if state.config.is_none() {
                return Err(ControlError::new(
                    "not_configured",
                    "control is not configured",
                ));
            }
            state.config.as_mut().expect("checked config").token = token;
            let restart = state.desired;
            let old_pending = if restart {
                if let Some(manager) = state.manager.take() {
                    manager.abort.abort();
                }
                state.generation = state.generation.wrapping_add(1);
                state.connected = false;
                state.sender = None;
                state.online.clear();
                state.links.clear();
                state.last_hs1.clear();
                state.pending.drain().map(|(_, p)| p).collect()
            } else {
                Vec::new()
            };
            (restart, old_pending, state.status(None))
        };
        for pending in old_pending {
            let _ = pending.reply_tx.send(Err(ControlError::new(
                "token_updated",
                "control token was refreshed",
            )));
        }
        if restart {
            self.emit_presence(Vec::new());
            self.emit_status(Some("token_updated".into()));
            self.spawn_manager().await?;
        }
        Ok(status)
    }

    /// Begin the relay connection and keep reconnecting with jittered backoff.
    pub async fn connect(&self) -> Result<ControlStatus, ControlError> {
        {
            let state = self.lock();
            if state.config.is_none() {
                return Err(ControlError::new(
                    "not_configured",
                    "control is not configured",
                ));
            }
            if state.desired && state.manager.is_some() {
                return Ok(state.status(None));
            }
        }
        self.spawn_manager().await
    }

    /// Stop reconnecting and close the socket. Pending requests fail.
    pub fn disconnect(&self) -> ControlStatus {
        let (old_pending, status) = {
            let mut state = self.lock();
            if let Some(manager) = state.manager.take() {
                manager.abort.abort();
            }
            state.desired = false;
            state.generation = state.generation.wrapping_add(1);
            state.connected = false;
            state.sender = None;
            state.online.clear();
            state.links.clear();
            state.last_hs1.clear();
            let old_pending: Vec<PendingRequest> = state.pending.drain().map(|(_, p)| p).collect();
            (old_pending, state.status(None))
        };
        for pending in old_pending {
            let _ = pending.reply_tx.send(Err(ControlError::new(
                "disconnected",
                "control disconnected",
            )));
        }
        self.emit_presence(Vec::new());
        self.emit_status(Some("disconnected".into()));
        status
    }

    /// Current control status.
    pub fn status(&self) -> ControlStatus {
        self.lock().status(None)
    }

    async fn spawn_manager(&self) -> Result<ControlStatus, ControlError> {
        let (generation, status) = {
            let mut state = self.lock();
            if state.config.is_none() {
                return Err(ControlError::new(
                    "not_configured",
                    "control is not configured",
                ));
            }
            if let Some(manager) = state.manager.take() {
                manager.abort.abort();
            }
            state.desired = true;
            state.generation = state.generation.wrapping_add(1);
            state.connected = false;
            state.sender = None;
            state.online.clear();
            state.links.clear();
            let generation = state.generation;
            (generation, state.status(None))
        };
        let service = self.clone();
        let join = tokio::spawn(async move {
            manager_loop(service, generation).await;
        });
        {
            let mut state = self.lock();
            if state.generation == generation && state.desired {
                state.manager = Some(ManagerHandle {
                    abort: join.abort_handle(),
                });
            } else {
                join.abort();
            }
        }
        Ok(status)
    }

    /// Load or create the account-scoped local X25519 identity.
    pub fn identity(&self) -> Result<IdentityInfo, ControlError> {
        // Hold the service lock across load-or-create so the relay manager and
        // a command caller cannot race while the identity file is first written.
        let mut state = self.lock();
        let user_id = state
            .config
            .as_ref()
            .ok_or_else(|| ControlError::new("not_configured", "control is not configured"))?
            .user_id
            .clone();
        let dir = state
            .app_data_dir
            .clone()
            .ok_or_else(|| ControlError::new("identity_unavailable", "no app data directory"))?;
        let identity = load_or_create_identity(&dir, &user_id)?;
        let public_key = identity.public_key();
        let same_user = state
            .config
            .as_ref()
            .map(|c| c.user_id == user_id)
            .unwrap_or(false);
        if same_user {
            state.identity = Some(identity);
            state.own_public_key = Some(public_key.clone());
        }
        Ok(IdentityInfo { public_key })
    }

    fn ensure_identity(&self) -> Result<Identity, ControlError> {
        if let Some(identity) = self.lock().identity.clone() {
            return Ok(identity);
        }
        let _ = self.identity()?;
        self.lock()
            .identity
            .clone()
            .ok_or_else(|| ControlError::new("identity_unavailable", "identity is unavailable"))
    }

    /// Replace the trusted peer static key snapshot in memory.
    ///
    /// The caller supplies the current synced device rows, so keys absent from
    /// this snapshot are pruned. An entry for this device is ignored: the own
    /// public key comes only from the local identity file.
    pub fn set_peer_keys(&self, keys: Vec<PeerKeyInput>) -> Result<(), ControlError> {
        let mut parsed = Vec::with_capacity(keys.len());
        for key in keys {
            validate_device_id(&key.device_id)?;
            let raw = decode_key(&key.control_key)?;
            parsed.push((key.device_id, b64url_encode(&raw)));
        }
        let mut state = self.lock();
        let own_device_id = state.config.as_ref().map(|c| c.device_id.clone());
        state.peer_keys = parsed
            .into_iter()
            .filter(|(device_id, _)| own_device_id.as_deref() != Some(device_id.as_str()))
            .collect();
        Ok(())
    }

    /// Look up a stored peer static key.
    pub fn get_peer_key(&self, device_id: &str) -> Result<Option<String>, ControlError> {
        validate_device_id(device_id)?;
        let state = self.lock();
        if state.config.as_ref().map(|c| c.device_id.as_str()) == Some(device_id) {
            if let Some(own) = &state.own_public_key {
                return Ok(Some(own.clone()));
            }
        }
        Ok(state.peer_keys.get(device_id).cloned())
    }

    /// Controller-side request/reply RPC.
    pub async fn request(
        &self,
        device_id: &str,
        kind: &str,
        payload: Value,
        timeout_ms: Option<u64>,
    ) -> Result<Value, ControlError> {
        validate_device_id(device_id)?;
        validate_kind(kind)?;
        let payload = match payload {
            Value::Object(map) => map,
            _ => {
                return Err(ControlError::new(
                    "invalid_payload",
                    "request payload must be a JSON object",
                ))
            }
        };
        for reserved in ["v", "seq", "kind", "requestId"] {
            if payload.contains_key(reserved) {
                return Err(ControlError::new(
                    "reserved_field",
                    format!("{reserved} is managed by the transport"),
                ));
            }
        }

        let request_id = random_id("r-", 16);
        let mut fields = payload;
        fields.insert("requestId".into(), Value::from(request_id.clone()));

        let (reply_tx, mut reply_rx) = oneshot::channel();
        {
            let mut state = self.lock();
            let config = state
                .config
                .clone()
                .ok_or_else(|| ControlError::new("not_configured", "control is not configured"))?;
            if device_id == config.device_id {
                return Err(ControlError::new(
                    "invalid_peer",
                    "cannot send a request to self",
                ));
            }
            if !state.connected {
                return Err(ControlError::new(
                    "not_connected",
                    "control is not connected",
                ));
            }
            if !state.online.iter().any(|peer| peer.device_id == device_id) {
                return Err(ControlError::new("offline", "peer is offline"));
            }
            if !state.peer_keys.contains_key(device_id) {
                return Err(ControlError::new("unknown_peer_key", "peer key is unknown"));
            }
            state.pending.insert(
                request_id.clone(),
                PendingRequest {
                    peer: device_id.to_string(),
                    frame_id: None,
                    reply_tx,
                },
            );
        }

        if let Err(error) = self
            .send_inner(device_id, kind, fields, Some(request_id.clone()))
            .await
        {
            self.fail_request(&request_id, error.clone());
            return Err(error);
        }

        let timeout_ms = timeout_ms
            .unwrap_or(DEFAULT_REQUEST_TIMEOUT_MS)
            .clamp(MIN_REQUEST_TIMEOUT_MS, MAX_REQUEST_TIMEOUT_MS);
        let reply_deadline = Instant::now()
            .checked_add(Duration::from_millis(timeout_ms))
            .unwrap_or_else(|| Instant::now() + Duration::from_millis(MAX_REQUEST_TIMEOUT_MS));

        tokio::select! {
            result = &mut reply_rx => {
                match result {
                    Ok(result) => result,
                    Err(_) => Err(ControlError::new("disconnected", "control disconnected")),
                }
            }
            _ = tokio::time::sleep_until(reply_deadline) => {
                self.fail_request(
                    &request_id,
                    ControlError::new("timeout", "request timed out"),
                );
                Err(ControlError::new("timeout", "request timed out"))
            }
        }
    }

    fn fail_request(&self, request_id: &str, error: ControlError) {
        let entry = self.lock().pending.remove(request_id);
        if let Some(entry) = entry {
            let _ = entry.reply_tx.send(Err(error));
        }
    }

    /// Reset any peer handshake that has not reached ready within the
    /// configured handshake timeout, and fail requests waiting on it.
    fn expire_handshakes(&self, generation: u64) {
        let now = Instant::now();
        let timeout = self.inner.handshake_timeout;
        let mut failed = Vec::new();
        {
            let mut state = self.lock();
            if state.generation != generation {
                return;
            }
            let expired_peers: Vec<String> = state
                .links
                .iter()
                .filter(|(_, link)| {
                    !link.is_ready()
                        && link
                            .handshake_started
                            .map(|started| now.duration_since(started) >= timeout)
                            .unwrap_or(false)
                })
                .map(|(peer, _)| peer.clone())
                .collect();
            for peer in expired_peers {
                if let Some(link) = state.links.remove(&peer) {
                    let queued_ids: Vec<String> = link
                        .outbox
                        .into_iter()
                        .filter_map(|item| item.request_id)
                        .collect();
                    for id in queued_ids {
                        if let Some(pending) = state.pending.remove(&id) {
                            failed.push(pending);
                        }
                    }
                }
                let extra: Vec<String> = state
                    .pending
                    .iter()
                    .filter(|(_, pending)| pending.peer == peer)
                    .map(|(id, _)| id.clone())
                    .collect();
                for id in extra {
                    if let Some(pending) = state.pending.remove(&id) {
                        failed.push(pending);
                    }
                }
            }
        }
        for pending in failed {
            let _ = pending.reply_tx.send(Err(ControlError::new(
                "handshake_timeout",
                "secure handshake timed out",
            )));
        }
    }

    fn fail_peer(&self, peer: &str, code: &str, message: &str) {
        let failed: Vec<PendingRequest> = {
            let mut state = self.lock();
            state.links.remove(peer);
            state.last_hs1.remove(peer);
            let ids: Vec<String> = state
                .pending
                .iter()
                .filter(|(_, pending)| pending.peer == peer)
                .map(|(id, _)| id.clone())
                .collect();
            ids.into_iter()
                .filter_map(|id| state.pending.remove(&id))
                .collect()
        };
        for pending in failed {
            let _ = pending.reply_tx.send(Err(ControlError::new(code, message)));
        }
    }

    /// Send one relay frame. Callers must already hold the peer's outbound
    /// lock so frames leave in the same order their inner sequence was sealed.
    async fn send_frame(
        &self,
        sender: &SenderHandle,
        to: &str,
        payload: String,
        request_id: Option<&str>,
    ) -> Result<String, ControlError> {
        let frame_id = random_id("f-", 16);
        if let Some(request_id) = request_id {
            // Reserve the frame id before sending so a fast frame.ack can
            // always be matched to its pending request.
            let mut state = self.lock();
            if let Some(pending) = state.pending.get_mut(request_id) {
                pending.frame_id = Some(frame_id.clone());
            }
        }
        let text = client_frame_message(&frame_id, to, &payload)?;
        #[cfg(test)]
        test_hooks::after_seal(to).await;
        let mut guard = sender.lock().await;
        guard.send_text(text).await?;
        Ok(frame_id)
    }

    async fn send_inner(
        &self,
        device_id: &str,
        kind: &str,
        fields: Map<String, Value>,
        request_id: Option<String>,
    ) -> Result<(), ControlError> {
        for reserved in ["v", "seq", "kind"] {
            if fields.contains_key(reserved) {
                return Err(ControlError::new(
                    "reserved_field",
                    format!("{reserved} is managed by the transport"),
                ));
            }
        }

        let outbound = self.outbound_lock(device_id);
        let _outbound_guard = outbound.lock().await;

        let mut hs1_payload: Option<String> = None;
        let mut ready_payload: Option<String> = None;
        let sender: Option<SenderHandle>;
        {
            let mut state = self.lock();
            let config = state
                .config
                .clone()
                .ok_or_else(|| ControlError::new("not_configured", "control is not configured"))?;
            if device_id == config.device_id {
                return Err(ControlError::new("invalid_peer", "cannot send to self"));
            }
            if !state.connected {
                return Err(ControlError::new(
                    "not_connected",
                    "control is not connected",
                ));
            }
            sender = state.sender.clone();
            if sender.is_none() {
                return Err(ControlError::new(
                    "not_connected",
                    "control is not connected",
                ));
            }
            if !state.online.iter().any(|peer| peer.device_id == device_id) {
                return Err(ControlError::new("offline", "peer is offline"));
            }
            let peer_key = state.peer_keys.get(device_id).cloned();

            let ready = state
                .links
                .get(device_id)
                .map(PeerLink::is_ready)
                .unwrap_or(false);

            if ready {
                let link = state.links.get_mut(device_id).expect("ready link exists");
                let session = link.session.as_mut().expect("ready session exists");
                ready_payload = Some(session.seal(kind, &fields)?);
            } else {
                let link = state.links.entry(device_id.to_string()).or_default();
                let needs_handshake = link.pending_initiator.is_none() && link.session.is_none();
                if needs_handshake && peer_key.is_none() {
                    return Err(ControlError::new("unknown_peer_key", "peer key is unknown"));
                }
                if link.outbox.len() >= MAX_PEER_OUTBOX {
                    return Err(ControlError::new(
                        "outbox_full",
                        "too many messages are queued for the peer",
                    ));
                }
                link.outbox.push_back(QueueItem {
                    kind: kind.to_string(),
                    fields,
                    request_id: request_id.clone(),
                });
                if needs_handshake {
                    let peer_key = peer_key.expect("checked peer key");
                    let peer_bytes = decode_key(&peer_key)?;
                    let ephemeral = Ephemeral::generate();
                    let hs1 = HandshakeMessage::encode(
                        "hs1",
                        &config.device_id,
                        device_id,
                        &ephemeral.public_bytes(),
                    )?;
                    link.pending_initiator = Some(PendingInitiator {
                        ephemeral,
                        peer_key: peer_bytes,
                    });
                    link.handshake_started = Some(Instant::now());
                    hs1_payload = Some(hs1);
                }
            }
        }

        let sender = sender.expect("sender checked above");
        if hs1_payload.is_some() {
            // A handshake may have started from a command task; wake the
            // connection loop so its deadline is armed without idle polling.
            self.inner.handshake_wake.notify_one();
        }
        if let Some(hs1) = hs1_payload {
            if let Err(error) = self.send_frame(&sender, device_id, hs1, None).await {
                self.fail_peer(device_id, &error.code, &error.message);
                return Err(error);
            }
        }
        if let Some(payload) = ready_payload {
            if let Err(error) = self
                .send_frame(&sender, device_id, payload, request_id.as_deref())
                .await
            {
                self.fail_peer(device_id, &error.code, &error.message);
                return Err(error);
            }
        }
        self.flush_outbox_ordered(device_id).await;
        Ok(())
    }

    async fn flush_outbox(&self, device_id: &str) {
        let outbound = self.outbound_lock(device_id);
        let _outbound_guard = outbound.lock().await;
        self.flush_outbox_ordered(device_id).await;
    }

    /// Flush queued messages while the caller already holds the peer's
    /// outbound lock.
    async fn flush_outbox_ordered(&self, device_id: &str) {
        enum Outcome {
            Sealed {
                payload: String,
                request_id: Option<String>,
            },
            Failed {
                request_id: Option<String>,
                error: ControlError,
            },
        }
        loop {
            let outcome = {
                let mut state = self.lock();
                let Some(link) = state.links.get_mut(device_id) else {
                    break;
                };
                if !link.is_ready() {
                    break;
                }
                let Some(item) = link.outbox.pop_front() else {
                    break;
                };
                if let Some(request_id) = &item.request_id {
                    if !state.pending.contains_key(request_id) {
                        continue;
                    }
                }
                let link = state.links.get_mut(device_id).expect("link still exists");
                let session = link.session.as_mut().expect("ready session exists");
                match session.seal(&item.kind, &item.fields) {
                    Ok(payload) => Outcome::Sealed {
                        payload,
                        request_id: item.request_id,
                    },
                    Err(error) => Outcome::Failed {
                        request_id: item.request_id,
                        error,
                    },
                }
            };
            match outcome {
                Outcome::Sealed {
                    payload,
                    request_id,
                } => {
                    let sender = self.lock().sender.clone();
                    let Some(sender) = sender else {
                        if let Some(request_id) = request_id {
                            self.fail_request(
                                &request_id,
                                ControlError::new("disconnected", "control disconnected"),
                            );
                        }
                        return;
                    };
                    if let Err(error) = self
                        .send_frame(&sender, device_id, payload, request_id.as_deref())
                        .await
                    {
                        // A send failure leaves the sealed sequence number
                        // uncertain, so drop the session and let the next
                        // message start a fresh handshake with seq=1.
                        self.fail_peer(device_id, &error.code, &error.message);
                        return;
                    }
                }
                Outcome::Failed { request_id, error } => {
                    if let Some(request_id) = request_id {
                        self.fail_request(&request_id, error);
                    }
                }
            }
        }
    }

    async fn send_now_inner(
        &self,
        device_id: &str,
        kind: &str,
        fields: Map<String, Value>,
    ) -> Result<(), ControlError> {
        let outbound = self.outbound_lock(device_id);
        let _outbound_guard = outbound.lock().await;
        let (payload, sender) =
            {
                let mut state = self.lock();
                if !state.connected {
                    return Err(ControlError::new(
                        "not_connected",
                        "control is not connected",
                    ));
                }
                let sender = state.sender.clone().ok_or_else(|| {
                    ControlError::new("not_connected", "control is not connected")
                })?;
                let link = state.links.get_mut(device_id).ok_or_else(|| {
                    ControlError::new("no_session", "no secure session with peer")
                })?;
                let session = link.session.as_mut().ok_or_else(|| {
                    ControlError::new("no_session", "no secure session with peer")
                })?;
                if !(session.ready_sent() && session.ready_received()) {
                    return Err(ControlError::new(
                        "session_not_ready",
                        "secure session is not ready",
                    ));
                }
                let payload = session.seal(kind, &fields)?;
                (payload, sender)
            };
        if let Err(error) = self.send_frame(&sender, device_id, payload, None).await {
            self.fail_peer(device_id, &error.code, &error.message);
            return Err(error);
        }
        Ok(())
    }

    /// Send an unsolicited inner message to a peer, queueing it until a fresh
    /// handshake is ready when needed.
    ///
    /// Adapters may pass either the logical fields or a complete inner message
    /// with `v`, `kind` and `seq`. The transport reserves those envelope fields:
    /// `v` must be 1, `kind` must match, and `seq` is stripped.
    #[allow(dead_code)]
    pub async fn send_unsolicited(
        &self,
        device_id: &str,
        kind: &str,
        payload: Value,
    ) -> Result<(), ControlError> {
        validate_device_id(device_id)?;
        if !UNSOLICITED_KINDS.contains(&kind) {
            return Err(ControlError::new(
                "invalid_kind",
                "unsupported unsolicited message kind",
            ));
        }
        let mut fields = match payload {
            Value::Object(map) => map,
            _ => {
                return Err(ControlError::new(
                    "invalid_payload",
                    "unsolicited payload must be a JSON object",
                ))
            }
        };
        if let Some(version) = fields.remove("v") {
            if version.as_u64() != Some(PROTOCOL_VERSION as u64) {
                return Err(ControlError::new(
                    "unsupported_version",
                    "unsupported inner message version",
                ));
            }
        }
        if let Some(message_kind) = fields.remove("kind") {
            if message_kind.as_str() != Some(kind) {
                return Err(ControlError::new(
                    "kind_mismatch",
                    "inner message kind does not match the requested kind",
                ));
            }
        }
        fields.remove("seq");
        self.send_inner(device_id, kind, fields, None).await
    }

    /// Forward a session event from a host adapter to a controller.
    ///
    /// The inner envelope's `seq` is owned by the secure transport, so a
    /// per-conversation sequence supplied as `seq` is carried as `eventSeq`.
    #[allow(dead_code)]
    pub async fn send_session_event(
        &self,
        device_id: &str,
        mut inner_json: Value,
    ) -> Result<(), ControlError> {
        if let Value::Object(map) = &mut inner_json {
            if let Some(seq) = map.remove("seq") {
                map.entry("eventSeq".to_string()).or_insert(seq);
            }
        }
        self.send_unsolicited(device_id, "session.event", inner_json)
            .await
    }

    /// Send an approval request from a host adapter to a controller.
    #[allow(dead_code)]
    pub async fn send_approval_request(
        &self,
        device_id: &str,
        conversation_id: &str,
        approval_request_id: &str,
        tool: &str,
        summary: &str,
        options: &[String],
    ) -> Result<(), ControlError> {
        let payload = serde_json::json!({
            "conversationId": conversation_id,
            "approvalRequestId": approval_request_id,
            "tool": tool,
            "summary": summary,
            "options": options,
        });
        self.send_unsolicited(device_id, "session.approval_request", payload)
            .await
    }

    fn emit_presence(&self, online: Vec<PeerPresence>) {
        let events = self.lock().events.clone();
        let payload = PresencePayload { online };
        if let Ok(value) = serde_json::to_value(&payload) {
            events.emit(EVENT_PRESENCE, value);
        }
    }

    fn emit_status(&self, reason: Option<String>) {
        let (event, value) = {
            let state = self.lock();
            let status = state.status(reason);
            match serde_json::to_value(&status) {
                Ok(value) => (state.events.clone(), value),
                Err(_) => return,
            }
        };
        event.emit(EVENT_STATUS, value);
    }

    fn emit_control_event(&self, device_id: &str, kind: &str, fields: Map<String, Value>) {
        let mut payload = fields;
        payload.insert("deviceId".into(), Value::from(device_id));
        payload.insert("kind".into(), Value::from(kind));
        let events = self.lock().events.clone();
        events.emit(EVENT_CONTROL_EVENT, Value::Object(payload));
    }

    async fn cleanup_connection(&self, generation: Option<u64>, reason: Option<String>) {
        let (failed, events) = {
            let mut state = self.lock();
            if let Some(generation) = generation {
                if state.generation != generation {
                    return;
                }
            }
            state.connected = false;
            state.sender = None;
            state.online.clear();
            state.links.clear();
            state.last_hs1.clear();
            let failed: Vec<PendingRequest> = state.pending.drain().map(|(_, p)| p).collect();
            (failed, state.events.clone())
        };
        for pending in failed {
            let _ = pending.reply_tx.send(Err(ControlError::new(
                "disconnected",
                "control disconnected",
            )));
        }
        let payload = PresencePayload { online: Vec::new() };
        if let Ok(value) = serde_json::to_value(&payload) {
            events.emit(EVENT_PRESENCE, value);
        }
        self.emit_status(reason);
    }

    fn next_handshake_deadline(&self, generation: u64) -> Option<Instant> {
        let state = self.lock();
        if state.generation != generation {
            return None;
        }
        let timeout = self.inner.handshake_timeout;
        state
            .links
            .values()
            .filter(|link| !link.is_ready())
            .filter_map(|link| link.handshake_started.map(|started| started + timeout))
            .min()
    }

    async fn run_connection(
        self,
        generation: u64,
        config: ControlConfig,
        capabilities: HostCapabilities,
        channel: RelayChannel,
    ) -> ConnectionOutcome {
        let RelayChannel { sender, receiver } = channel;
        let sender: SenderHandle = Arc::new(AsyncMutex::new(sender));
        {
            let mut state = self.lock();
            if state.generation != generation || !state.desired {
                return ConnectionOutcome::Closed {
                    code: None,
                    welcomed: false,
                };
            }
            state.sender = Some(sender.clone());
            state.connected = false;
        }
        let hello = match hello_message(&config.device_id, &config.token, capabilities) {
            Ok(hello) => hello,
            Err(error) => {
                self.cleanup_connection(Some(generation), Some(error.code))
                    .await;
                return ConnectionOutcome::Closed {
                    code: None,
                    welcomed: false,
                };
            }
        };
        if sender.lock().await.send_text(hello).await.is_err() {
            self.cleanup_connection(Some(generation), Some("disconnected".into()))
                .await;
            return ConnectionOutcome::Closed {
                code: None,
                welcomed: false,
            };
        }
        let mut receiver: Box<dyn RelayReceiver> = receiver;
        let mut welcomed = false;
        loop {
            // Wake at the next handshake deadline. When none is armed, wait
            // for a frame or a handshake started outside this task.
            let event = if let Some(deadline) = self.next_handshake_deadline(generation) {
                tokio::select! {
                    event = receiver.recv() => Some(event),
                    _ = tokio::time::sleep_until(deadline) => {
                        self.expire_handshakes(generation);
                        None
                    }
                }
            } else {
                tokio::select! {
                    event = receiver.recv() => Some(event),
                    _ = self.inner.handshake_wake.notified() => None,
                }
            };
            let Some(event) = event else {
                continue;
            };
            match event {
                RelayEvent::Text(text) => {
                    if self.lock().generation != generation {
                        return ConnectionOutcome::Closed {
                            code: None,
                            welcomed,
                        };
                    }
                    match parse_server_message(&text) {
                        Ok(message) => {
                            let fatal = self
                                .handle_server_message(
                                    generation,
                                    &config,
                                    &sender,
                                    message,
                                    &mut welcomed,
                                )
                                .await;
                            if fatal {
                                self.cleanup_connection(
                                    Some(generation),
                                    Some("protocol_error".into()),
                                )
                                .await;
                                return ConnectionOutcome::Closed {
                                    code: None,
                                    welcomed,
                                };
                            }
                        }
                        Err(error) => {
                            log::warn!("Ignoring malformed control relay frame: {}", error.code);
                        }
                    }
                }
                RelayEvent::Closed { code, reason } => {
                    if self.lock().generation != generation {
                        return ConnectionOutcome::Closed { code, welcomed };
                    }
                    let close_reason = match code {
                        Some(4001) => "token_expired".to_string(),
                        Some(1013) => "try_again_later".to_string(),
                        Some(1008) => "bad_request".to_string(),
                        _ => reason
                            .filter(|r| !r.is_empty())
                            .unwrap_or_else(|| "disconnected".to_string()),
                    };
                    self.cleanup_connection(Some(generation), Some(close_reason))
                        .await;
                    return ConnectionOutcome::Closed { code, welcomed };
                }
            }
        }
    }

    async fn handle_server_message(
        &self,
        generation: u64,
        config: &ControlConfig,
        sender: &SenderHandle,
        message: ServerMessage,
        welcomed: &mut bool,
    ) -> bool {
        let is_welcome = matches!(&message, ServerMessage::Welcome { .. });
        if is_welcome && *welcomed {
            return true;
        }
        if !is_welcome && !*welcomed {
            // The relay protocol requires welcome before any other message.
            return true;
        }
        match message {
            ServerMessage::Welcome { device_id, online } => {
                if device_id != config.device_id {
                    return true;
                }
                let (presence_events, status_event) = {
                    let mut state = self.lock();
                    if state.generation != generation {
                        return true;
                    }
                    state.connected = true;
                    state.last_hs1.clear();
                    state.online = online
                        .into_iter()
                        .filter(|peer| peer.device_id != config.device_id)
                        .collect();
                    state.links.clear();
                    let payload = PresencePayload {
                        online: state.online.clone(),
                    };
                    let status = state.status(None);
                    (
                        serde_json::to_value(&payload).ok(),
                        serde_json::to_value(&status).ok(),
                    )
                };
                *welcomed = true;
                let events = self.lock().events.clone();
                if let Some(value) = presence_events {
                    events.emit(EVENT_PRESENCE, value);
                }
                if let Some(value) = status_event {
                    events.emit(EVENT_STATUS, value);
                }
                false
            }
            ServerMessage::Presence {
                device_id,
                online,
                capabilities,
            } => {
                if device_id == config.device_id {
                    return false;
                }
                let (presence_payload, events) = {
                    let mut state = self.lock();
                    if state.generation != generation {
                        return true;
                    }
                    if online {
                        if let Some(existing) = state
                            .online
                            .iter_mut()
                            .find(|peer| peer.device_id == device_id)
                        {
                            existing.capabilities = capabilities;
                        } else {
                            state.online.push(PeerPresence {
                                device_id: device_id.clone(),
                                capabilities,
                            });
                        }
                    } else {
                        state.online.retain(|peer| peer.device_id != device_id);
                    }
                    let payload = PresencePayload {
                        online: state.online.clone(),
                    };
                    (serde_json::to_value(&payload).ok(), state.events.clone())
                };
                if online {
                    // A repeated online presence means the peer opened a new
                    // socket; drop any old session so the next hs1 is accepted.
                    self.fail_peer(&device_id, "peer_reconnected", "peer connection changed");
                } else {
                    self.fail_peer(&device_id, "offline", "peer went offline");
                }
                if let Some(value) = presence_payload {
                    events.emit(EVENT_PRESENCE, value);
                }
                false
            }
            ServerMessage::Frame {
                from,
                id: _,
                payload,
            } => {
                self.handle_frame(generation, config, sender, &from, &payload)
                    .await;
                false
            }
            ServerMessage::FrameAck { id, ok, reason } => {
                if !ok {
                    let failed = {
                        let mut state = self.lock();
                        let request_id = state
                            .pending
                            .iter()
                            .find(|(_, pending)| pending.frame_id.as_deref() == Some(id.as_str()))
                            .map(|(request_id, _)| request_id.clone());
                        request_id.and_then(|request_id| state.pending.remove(&request_id))
                    };
                    if let Some(pending) = failed {
                        let code = reason
                            .filter(|reason| !reason.is_empty())
                            .unwrap_or_else(|| "frame_rejected".to_string());
                        let _ = pending
                            .reply_tx
                            .send(Err(ControlError::new(code, "relay rejected the frame")));
                    }
                }
                false
            }
            ServerMessage::Error { code } => {
                self.emit_status(Some(code));
                false
            }
        }
    }

    async fn handle_frame(
        &self,
        generation: u64,
        config: &ControlConfig,
        sender: &SenderHandle,
        from: &str,
        payload: &str,
    ) {
        let decoded = match decode_relay_payload(payload) {
            Ok(decoded) => decoded,
            Err(_) => return,
        };
        match decoded {
            RelayPayload::Handshake(handshake) => {
                if handshake.from != from || handshake.to != config.device_id {
                    return;
                }
                match handshake.t.as_str() {
                    "hs1" => {
                        self.handle_hs1(generation, config, sender, from, handshake)
                            .await
                    }
                    "hs2" => {
                        self.handle_hs2(generation, config, sender, from, handshake)
                            .await
                    }
                    _ => {}
                }
            }
            RelayPayload::Encrypted(_) => {
                self.handle_encrypted(generation, config, from, payload)
                    .await
            }
        }
    }

    async fn handle_hs1(
        &self,
        generation: u64,
        config: &ControlConfig,
        sender: &SenderHandle,
        from: &str,
        handshake: HandshakePayload,
    ) {
        let outbound = self.outbound_lock(from);
        let _outbound_guard = outbound.lock().await;
        // Inbound hs1 policy: a ready session that still has requests in
        // flight is never replaced, and accepted hs1 frames are rate-limited
        // to one per peer per second so a peer cannot churn handshakes.
        {
            let mut state = self.lock();
            if state.generation != generation {
                return;
            }
            let ready_with_pending = state
                .links
                .get(from)
                .map(PeerLink::is_ready)
                .unwrap_or(false)
                && state.pending.values().any(|pending| pending.peer == from);
            if ready_with_pending {
                return;
            }
            let now = Instant::now();
            if let Some(last) = state.last_hs1.get(from) {
                if now.duration_since(*last) < MIN_HS1_INTERVAL {
                    return;
                }
            }
            state.last_hs1.insert(from.to_string(), now);
        }

        let Ok(identity) = self.ensure_identity() else {
            return;
        };
        let Some(peer_key) = self.lock().peer_keys.get(from).cloned() else {
            return;
        };
        let Ok(peer_bytes) = decode_key(&peer_key) else {
            return;
        };
        let Ok(initiator_ephemeral) = decode_key(&handshake.ephemeral) else {
            return;
        };
        let responder_ephemeral = Ephemeral::generate();
        let keys = match derive_responder_keys(
            &identity,
            &responder_ephemeral,
            &peer_bytes,
            &initiator_ephemeral,
            from,
            &config.device_id,
        ) {
            Ok(keys) => keys,
            Err(_) => return,
        };
        let mut session = SecureSession::new(
            SessionRole::Responder,
            config.device_id.clone(),
            from.to_string(),
            keys,
        );
        let empty = Map::new();
        let Ok(ready_payload) = session.seal("ready", &empty) else {
            return;
        };
        let Ok(hs2_payload) = HandshakeMessage::encode(
            "hs2",
            &config.device_id,
            from,
            &responder_ephemeral.public_bytes(),
        ) else {
            return;
        };

        let failed = {
            let mut state = self.lock();
            if state.generation != generation {
                return;
            }
            // Re-check the ready/pending rule after the key derivation in
            // case a request arrived concurrently.
            let ready_with_pending = state
                .links
                .get(from)
                .map(PeerLink::is_ready)
                .unwrap_or(false)
                && state.pending.values().any(|pending| pending.peer == from);
            if ready_with_pending {
                return;
            }
            let now = Instant::now();
            let failed = replace_link(
                state.links.entry(from.to_string()).or_default(),
                session,
                now,
            );
            let ids: Vec<String> = failed
                .into_iter()
                .filter_map(|item| item.request_id)
                .collect();
            ids.into_iter()
                .filter_map(|id| state.pending.remove(&id))
                .collect::<Vec<_>>()
        };
        for pending in failed {
            let _ = pending.reply_tx.send(Err(ControlError::new(
                "session_reset",
                "peer started a new handshake",
            )));
        }

        if let Err(error) = self.send_frame(sender, from, hs2_payload, None).await {
            self.fail_peer(from, &error.code, &error.message);
            return;
        }
        if let Err(error) = self.send_frame(sender, from, ready_payload, None).await {
            self.fail_peer(from, &error.code, &error.message);
        }
    }

    async fn handle_hs2(
        &self,
        generation: u64,
        config: &ControlConfig,
        sender: &SenderHandle,
        from: &str,
        handshake: HandshakePayload,
    ) {
        let outbound = self.outbound_lock(from);
        let _outbound_guard = outbound.lock().await;
        let Ok(identity) = self.ensure_identity() else {
            return;
        };
        let Ok(responder_ephemeral) = decode_key(&handshake.ephemeral) else {
            return;
        };
        let pending = {
            let mut state = self.lock();
            if state.generation != generation {
                return;
            }
            state
                .links
                .get_mut(from)
                .and_then(|link| link.pending_initiator.take())
        };
        let Some(pending) = pending else {
            return;
        };
        let keys = match derive_initiator_keys(
            &identity,
            &pending.ephemeral,
            &pending.peer_key,
            &responder_ephemeral,
            &config.device_id,
            from,
        ) {
            Ok(keys) => keys,
            Err(error) => {
                self.fail_peer(from, &error.code, &error.message);
                return;
            }
        };
        let mut session = SecureSession::new(
            SessionRole::Initiator,
            config.device_id.clone(),
            from.to_string(),
            keys,
        );
        let empty = Map::new();
        let ready_payload = match session.seal("ready", &empty) {
            Ok(payload) => payload,
            Err(error) => {
                self.fail_peer(from, &error.code, &error.message);
                return;
            }
        };
        {
            let mut state = self.lock();
            if state.generation != generation {
                return;
            }
            let Some(link) = state.links.get_mut(from) else {
                return;
            };
            link.session = Some(session);
            if link.handshake_started.is_none() {
                link.handshake_started = Some(Instant::now());
            }
        }
        if let Err(error) = self.send_frame(sender, from, ready_payload, None).await {
            self.fail_peer(from, &error.code, &error.message);
        }
    }

    async fn handle_encrypted(
        &self,
        generation: u64,
        _config: &ControlConfig,
        from: &str,
        payload: &str,
    ) {
        let message: InnerMessage = {
            let mut state = self.lock();
            if state.generation != generation {
                return;
            }
            let Some(link) = state.links.get_mut(from) else {
                return;
            };
            let Some(session) = link.session.as_mut() else {
                return;
            };
            match session.open(payload) {
                Ok(message) => message,
                Err(_) => return,
            }
        };

        match message.kind.as_str() {
            "ready" => {
                {
                    let mut state = self.lock();
                    if let Some(link) = state.links.get_mut(from) {
                        if link.is_ready() {
                            link.handshake_started = None;
                        }
                    }
                }
                self.flush_outbox(from).await;
            }
            "reply" => {
                self.handle_reply(from, &message.fields);
            }
            kind if UNSOLICITED_KINDS.contains(&kind) => {
                let host_capable = {
                    let state = self.lock();
                    state
                        .online
                        .iter()
                        .any(|peer| peer.device_id == from && peer.capabilities.host)
                };
                // Only a peer advertising the host capability may push
                // unsolicited host-to-controller messages.
                if host_capable {
                    self.emit_control_event(from, kind, message.fields);
                }
            }
            kind if CONTROLLER_REQUEST_KINDS.contains(&kind) => {
                let Some(request_id) = message
                    .fields
                    .get("requestId")
                    .and_then(Value::as_str)
                    .map(str::to_string)
                else {
                    return;
                };
                if request_id.is_empty() || request_id.chars().count() > 100 {
                    return;
                }
                let mut payload = message.fields;
                payload.remove("requestId");
                let service = self.clone();
                let controller = from.to_string();
                let kind = kind.to_string();
                tokio::spawn(async move {
                    let result = service
                        .dispatch_host_request(
                            controller.clone(),
                            kind.clone(),
                            Value::Object(payload),
                        )
                        .await;
                    let fields: Map<String, Value> = match result {
                        Ok(result) => {
                            let mut map = Map::new();
                            map.insert("requestId".into(), Value::from(request_id));
                            map.insert("ok".into(), Value::from(true));
                            map.insert("result".into(), result);
                            map
                        }
                        Err(error) => {
                            let mut map = Map::new();
                            map.insert("requestId".into(), Value::from(request_id));
                            map.insert("ok".into(), Value::from(false));
                            map.insert(
                                "error".into(),
                                serde_json::json!({"code": error.code, "message": error.message}),
                            );
                            map
                        }
                    };
                    let _ = service.send_now_inner(&controller, "reply", fields).await;
                });
            }
            _ => {
                let Some(request_id) = message
                    .fields
                    .get("requestId")
                    .and_then(Value::as_str)
                    .map(str::to_string)
                else {
                    return;
                };
                if request_id.is_empty() || request_id.chars().count() > 100 {
                    return;
                }
                let service = self.clone();
                let controller = from.to_string();
                tokio::spawn(async move {
                    let mut fields = Map::new();
                    fields.insert("requestId".into(), Value::from(request_id));
                    fields.insert("ok".into(), Value::from(false));
                    fields.insert(
                        "error".into(),
                        serde_json::json!({
                            "code": "unsupported",
                            "message": "unsupported request kind",
                        }),
                    );
                    let _ = service.send_now_inner(&controller, "reply", fields).await;
                });
            }
        }
    }

    fn handle_reply(&self, from: &str, fields: &Map<String, Value>) {
        let Some(request_id) = fields.get("requestId").and_then(Value::as_str) else {
            return;
        };
        let ok = fields.get("ok").and_then(Value::as_bool).unwrap_or(false);
        let result: Result<Value, ControlError> = if ok {
            Ok(fields.get("result").cloned().unwrap_or(Value::Null))
        } else {
            let error = fields.get("error");
            let code = error
                .and_then(|e| e.get("code"))
                .and_then(Value::as_str)
                .unwrap_or("host_error");
            let message = error
                .and_then(|e| e.get("message"))
                .and_then(Value::as_str)
                .unwrap_or("host rejected the request");
            Err(ControlError::new(code, message))
        };
        let pending = {
            let mut state = self.lock();
            match state.pending.get(request_id) {
                Some(entry) if entry.peer == from => state.pending.remove(request_id),
                _ => None,
            }
        };
        if let Some(pending) = pending {
            let _ = pending.reply_tx.send(result);
        }
    }

    fn conversation_owner(&self, conversation_id: &str) -> Option<usize> {
        self.lock()
            .conversation_owners
            .get(conversation_id)
            .copied()
    }

    fn set_conversation_owner(&self, conversation_id: &str, adapter_index: usize) {
        self.lock()
            .conversation_owners
            .insert(conversation_id.to_string(), adapter_index);
    }

    fn clear_conversation_owner(&self, conversation_id: &str, adapter_index: usize) {
        let mut state = self.lock();
        if state.conversation_owners.get(conversation_id) == Some(&adapter_index) {
            state.conversation_owners.remove(conversation_id);
        }
    }

    async fn dispatch_sessions_list(
        &self,
        ctx: &HostRequestContext,
        adapters: &[Arc<dyn HostAdapter>],
        payload: &Value,
    ) -> Result<Value, ControlError> {
        let mut sessions: Vec<Value> = Vec::new();
        let mut positions: HashMap<String, usize> = HashMap::new();
        let mut errors: Vec<ControlError> = Vec::new();
        let mut any_ok = false;
        let mut ok_count = 0usize;
        let mut first_result: Option<Value> = None;
        for (index, adapter) in adapters.iter().enumerate() {
            match adapter
                .handle_request(ctx.clone(), "sessions.list", payload.clone())
                .await
            {
                Ok(result) => {
                    any_ok = true;
                    ok_count += 1;
                    if first_result.is_none() {
                        first_result = Some(result.clone());
                    }
                    let Some(list) = result.get("sessions").and_then(Value::as_array) else {
                        continue;
                    };
                    for session in list {
                        let Some(conversation_id) =
                            session.get("conversationId").and_then(Value::as_str)
                        else {
                            continue;
                        };
                        let existing = self.conversation_owner(conversation_id);
                        if existing.is_none() {
                            self.set_conversation_owner(conversation_id, index);
                        }
                        let owner = existing.unwrap_or(index);
                        if owner != index {
                            // Another adapter owns this conversation (for
                            // example after a local-to-SSH handoff); skip the
                            // stale or duplicate summary.
                            continue;
                        }
                        if let Some(&position) = positions.get(conversation_id) {
                            sessions[position] = session.clone();
                        } else {
                            positions.insert(conversation_id.to_string(), sessions.len());
                            sessions.push(session.clone());
                        }
                    }
                }
                Err(error) if error.code == "unsupported" => {}
                Err(error) => errors.push(error),
            }
        }
        if !any_ok {
            if let Some(error) = errors.into_iter().next() {
                return Err(error);
            }
            return Err(ControlError::unsupported(
                "no host adapter handles sessions.list",
            ));
        }
        if ok_count == 1 {
            if let Some(result) = first_result {
                return Ok(result);
            }
        }
        Ok(json!({ "sessions": sessions }))
    }

    async fn dispatch_host_request(
        &self,
        controller_device_id: String,
        kind: String,
        payload: Value,
    ) -> Result<Value, ControlError> {
        let adapters = self.lock().adapters.clone();
        if adapters.is_empty() {
            return Err(ControlError::unsupported("no host adapter is registered"));
        }
        let ctx = HostRequestContext {
            controller_device_id,
            kind: kind.clone(),
            service: self.clone(),
        };
        if kind == "sessions.list" {
            return self.dispatch_sessions_list(&ctx, &adapters, &payload).await;
        }
        let conversation_id = payload
            .get("conversationId")
            .and_then(Value::as_str)
            .filter(|id| !id.trim().is_empty())
            .map(str::to_string);
        // Conversation-scoped requests go to the explicit owner first.
        // `session.start` itself chooses the owner from the adapter that
        // accepts it, so a local-to-SSH handoff can overwrite prior ownership.
        if kind != "session.start" {
            if let (Some(conversation_id), Some(owner)) = (
                conversation_id.as_deref(),
                conversation_id
                    .as_deref()
                    .and_then(|id| self.conversation_owner(id)),
            ) {
                if let Some(adapter) = adapters.get(owner) {
                    match adapter
                        .handle_request(ctx.clone(), &kind, payload.clone())
                        .await
                    {
                        Ok(result) => return Ok(result),
                        Err(error) if error.code == "unsupported" => {
                            self.clear_conversation_owner(conversation_id, owner);
                        }
                        Err(error) => return Err(error),
                    }
                } else {
                    self.clear_conversation_owner(conversation_id, owner);
                }
            }
        }
        let mut last_unsupported = None;
        for (index, adapter) in adapters.iter().enumerate() {
            match adapter
                .handle_request(ctx.clone(), &kind, payload.clone())
                .await
            {
                Ok(result) => {
                    if let Some(conversation_id) = conversation_id.as_deref() {
                        self.set_conversation_owner(conversation_id, index);
                    }
                    return Ok(result);
                }
                Err(error) if error.code == "unsupported" => last_unsupported = Some(error),
                Err(error) => return Err(error),
            }
        }
        Err(last_unsupported.unwrap_or_else(|| ControlError::unsupported("unsupported request")))
    }
}

fn replace_link(link: &mut PeerLink, session: SecureSession, started: Instant) -> Vec<QueueItem> {
    link.session = Some(session);
    link.pending_initiator = None;
    link.handshake_started = Some(started);
    link.outbox.drain(..).collect()
}

async fn manager_loop(service: ControlService, generation: u64) {
    let mut attempt: u32 = 0;
    loop {
        let snapshot = {
            let state = service.lock();
            if !state.desired || state.generation != generation {
                return;
            }
            state.config.clone()
        };
        let Some(config) = snapshot else {
            return;
        };
        if service.ensure_identity().is_err() {
            service.emit_status(Some("identity_unavailable".into()));
            if !wait_for_retry(&service, generation, &mut attempt).await {
                return;
            }
            continue;
        }
        let capabilities = service.host_capabilities();
        let channel = match service.inner.transport.connect(&config.relay_url).await {
            Ok(channel) => channel,
            Err(error) => {
                if !service.is_current(generation) {
                    return;
                }
                service.emit_status(Some(error.code));
                if !wait_for_retry(&service, generation, &mut attempt).await {
                    return;
                }
                continue;
            }
        };
        let outcome = service
            .clone()
            .run_connection(generation, config, capabilities, channel)
            .await;
        if !service.is_current(generation) {
            return;
        }
        let ConnectionOutcome::Closed { code, welcomed } = outcome;
        attempt = next_attempt_after_close(attempt, welcomed, code);
        if code == Some(4001) {
            refresh_token(&service, generation).await;
            if !service.is_current(generation) {
                return;
            }
        }
        if !wait_for_retry(&service, generation, &mut attempt).await {
            return;
        }
    }
}

/// Decide the backoff attempt counter after a connection closes.
///
/// Only a connection that reached `welcome` and closed for a normal reason
/// resets the counter. Token-expiry (`4001`) happens after `welcome` in the
/// relay protocol, and retry-later (`1013`) can also close an established
/// socket, so both keep growing the 1s..30s backoff until a fresh token from
/// `control_update_token` (or a wired `TokenProvider`) or a clean session
/// succeeds.
pub(super) fn next_attempt_after_close(attempt: u32, welcomed: bool, code: Option<u16>) -> u32 {
    let clean_welcomed_close = welcomed && !matches!(code, Some(4001) | Some(1013));
    if clean_welcomed_close {
        0
    } else {
        attempt.saturating_add(1)
    }
}

async fn refresh_token(service: &ControlService, generation: u64) {
    let provider = {
        let state = service.lock();
        if state.generation != generation || !state.desired {
            return;
        }
        state.token_provider.clone()
    };
    let Some(provider) = provider else {
        return;
    };
    match provider.fresh_token().await {
        Ok(token) if !token.trim().is_empty() => {
            let mut state = service.lock();
            if state.generation == generation && state.desired {
                if let Some(config) = state.config.as_mut() {
                    config.token = token;
                }
            }
        }
        _ => service.emit_status(Some("token_refresh_failed".into())),
    }
}

async fn wait_for_retry(service: &ControlService, generation: u64, attempt: &mut u32) -> bool {
    let delay = backoff_delay(*attempt);
    *attempt = attempt.saturating_add(1);
    tokio::time::sleep(delay).await;
    let state = service.lock();
    state.desired && state.generation == generation
}

impl ControlService {
    fn is_current(&self, generation: u64) -> bool {
        let state = self.lock();
        state.desired && state.generation == generation
    }
}

fn validate_kind(kind: &str) -> Result<(), ControlError> {
    if kind.is_empty() || kind.chars().count() > 100 {
        return Err(ControlError::new(
            "invalid_kind",
            "kind must be 1..100 characters",
        ));
    }
    if matches!(kind, "ready" | "reply") {
        return Err(ControlError::new(
            "invalid_kind",
            "kind is reserved by the transport",
        ));
    }
    Ok(())
}

fn validate_relay_url(url: &str) -> Result<(), ControlError> {
    if let Some(rest) = url.strip_prefix("wss://") {
        return validate_url_rest(rest, "relayUrl");
    }
    let Some(rest) = url.strip_prefix("ws://") else {
        return Err(ControlError::new(
            "invalid_url",
            "relayUrl must start with wss:// or loopback ws://",
        ));
    };
    let authority = rest.split(['/', '?', '#']).next().unwrap_or(rest);
    let host = if let Some(bracketed) = authority.strip_prefix('[') {
        bracketed
            .split_once(']')
            .map(|(host, _)| format!("[{host}]"))
            .unwrap_or_default()
    } else {
        authority.split(':').next().unwrap_or("").to_string()
    };
    if !matches!(host.as_str(), "localhost" | "127.0.0.1" | "[::1]") {
        return Err(ControlError::new(
            "invalid_url",
            "relayUrl must use wss:// unless it is loopback",
        ));
    }
    validate_url_rest(rest, "relayUrl")
}

fn validate_http_url(url: &str) -> Result<(), ControlError> {
    let rest = url
        .strip_prefix("https://")
        .or_else(|| url.strip_prefix("http://"))
        .ok_or_else(|| {
            ControlError::new("invalid_url", "pushUrl must start with http:// or https://")
        })?;
    validate_url_rest(rest, "pushUrl")
}

fn validate_port(port: &str, field: &str) -> Result<(), ControlError> {
    if port.is_empty() || !port.chars().all(|c| c.is_ascii_digit()) {
        return Err(ControlError::new(
            "invalid_url",
            format!("{field} has an invalid port"),
        ));
    }
    let value: u32 = port
        .parse()
        .map_err(|_| ControlError::new("invalid_url", format!("{field} has an invalid port")))?;
    if value == 0 || value > 65_535 {
        return Err(ControlError::new(
            "invalid_url",
            format!("{field} has an invalid port"),
        ));
    }
    Ok(())
}

fn validate_url_rest(rest: &str, field: &str) -> Result<(), ControlError> {
    if rest.is_empty()
        || rest.chars().any(|c| c.is_whitespace() || c.is_control())
        || rest.contains('@')
        || rest.contains('?')
        || rest.contains('#')
    {
        return Err(ControlError::new(
            "invalid_url",
            format!("{field} is not a valid URL"),
        ));
    }
    let authority = rest.split(['/', '?', '#']).next().unwrap_or(rest);
    if authority.is_empty() {
        return Err(ControlError::new(
            "invalid_url",
            format!("{field} is missing a host"),
        ));
    }
    if let Some(bracketed) = authority.strip_prefix('[') {
        let Some((host, after)) = bracketed.split_once(']') else {
            return Err(ControlError::new(
                "invalid_url",
                format!("{field} has an invalid host"),
            ));
        };
        if host.is_empty()
            || !host.contains(':')
            || !host
                .chars()
                .all(|c| c.is_ascii_hexdigit() || c == ':' || c == '.')
        {
            return Err(ControlError::new(
                "invalid_url",
                format!("{field} has an invalid host"),
            ));
        }
        if after.is_empty() {
            return Ok(());
        }
        let Some(port) = after.strip_prefix(':') else {
            return Err(ControlError::new(
                "invalid_url",
                format!("{field} has an invalid host"),
            ));
        };
        return validate_port(port, field);
    }
    if authority.matches(':').count() > 1 {
        return Err(ControlError::new(
            "invalid_url",
            format!("{field} has an invalid host"),
        ));
    }
    if let Some((host, port)) = authority.rsplit_once(':') {
        if host.is_empty() {
            return Err(ControlError::new(
                "invalid_url",
                format!("{field} has an invalid host"),
            ));
        }
        validate_port(port, field)?;
    }
    Ok(())
}

fn random_id(prefix: &str, bytes: usize) -> String {
    let mut buffer = vec![0u8; bytes];
    OsRng.fill_bytes(&mut buffer);
    format!("{prefix}{}", b64url_encode(&buffer))
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct StoredIdentity {
    private_key: String,
    #[serde(default)]
    public_key: Option<String>,
}

fn identity_path(dir: &Path, user_id: &str) -> PathBuf {
    let digest = Sha256::digest(user_id.as_bytes());
    let mut hex = String::with_capacity(digest.len() * 2);
    for byte in digest {
        hex.push_str(&format!("{byte:02x}"));
    }
    dir.join(format!("control_identity_{hex}.json"))
}

fn load_or_create_identity(dir: &Path, user_id: &str) -> Result<Identity, ControlError> {
    let path = identity_path(dir, user_id);
    if path.exists() {
        return load_identity_file(&path);
    }
    std::fs::create_dir_all(dir)
        .map_err(|_| ControlError::new("identity_io", "could not create app data directory"))?;
    let identity = Identity::generate();
    let stored = StoredIdentity {
        private_key: b64url_encode(&identity.private_bytes()[..]),
        public_key: Some(identity.public_key()),
    };
    let bytes = Zeroizing::new(
        serde_json::to_vec(&stored)
            .map_err(|_| ControlError::new("identity_io", "could not serialize identity"))?,
    );
    match write_identity_file(&path, &bytes) {
        Ok(true) => Ok(identity),
        Ok(false) => load_identity_file(&path),
        Err(error) => Err(error),
    }
}

fn load_identity_file(path: &Path) -> Result<Identity, ControlError> {
    let bytes = Zeroizing::new(
        std::fs::read(path)
            .map_err(|_| ControlError::new("identity_io", "could not read identity file"))?,
    );
    let stored: StoredIdentity = serde_json::from_slice(&bytes)
        .map_err(|_| ControlError::new("identity_corrupt", "identity file is not valid JSON"))?;
    let raw =
        Zeroizing::new(decode_key(&stored.private_key).map_err(|_| {
            ControlError::new("identity_corrupt", "identity private key is invalid")
        })?);
    let identity = Identity::from_bytes(*raw);
    if let Some(public_key) = stored.public_key {
        if public_key != identity.public_key() {
            return Err(ControlError::new(
                "identity_corrupt",
                "identity public key does not match its private key",
            ));
        }
    }
    restrict_identity_permissions(path);
    Ok(identity)
}

fn identity_temp_path(path: &Path) -> PathBuf {
    path.with_file_name(format!(".control_identity_{}.tmp", random_id("", 12)))
}

#[cfg(unix)]
fn write_identity_file(path: &Path, bytes: &[u8]) -> Result<bool, ControlError> {
    use std::io::Write;
    use std::os::unix::fs::OpenOptionsExt;
    let temp = identity_temp_path(path);
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create_new(true).mode(0o600);
    let mut file = options
        .open(&temp)
        .map_err(|_| ControlError::new("identity_io", "could not create identity temp file"))?;
    let write_result = (|| -> Result<(), ControlError> {
        file.write_all(bytes)
            .map_err(|_| ControlError::new("identity_io", "could not write identity file"))?;
        file.sync_all()
            .map_err(|_| ControlError::new("identity_io", "could not sync identity file"))?;
        Ok(())
    })();
    drop(file);
    if let Err(error) = write_result {
        let _ = std::fs::remove_file(&temp);
        return Err(error);
    }
    // Publish the fully written file without ever exposing a partial or
    // overly permissive identity: hard_link fails atomically if another
    // creator won the race. Android SELinux denies hard links to app data
    // files, so fall back to reserving the final path directly.
    match std::fs::hard_link(&temp, path) {
        Ok(()) => {
            let _ = std::fs::remove_file(&temp);
            restrict_identity_permissions(path);
            Ok(true)
        }
        Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {
            let _ = std::fs::remove_file(&temp);
            Ok(false)
        }
        Err(_) => {
            let _ = std::fs::remove_file(&temp);
            write_identity_file_direct(path, bytes)
        }
    }
}

#[cfg(unix)]
fn write_identity_file_direct(path: &Path, bytes: &[u8]) -> Result<bool, ControlError> {
    use std::io::Write;
    use std::os::unix::fs::OpenOptionsExt;
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create_new(true).mode(0o600);
    let mut file = match options.open(path) {
        Ok(file) => file,
        Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => return Ok(false),
        Err(_) => {
            return Err(ControlError::new(
                "identity_io",
                "could not install identity file",
            ));
        }
    };
    let write_result = (|| -> Result<(), ControlError> {
        file.write_all(bytes)
            .map_err(|_| ControlError::new("identity_io", "could not write identity file"))?;
        file.sync_all()
            .map_err(|_| ControlError::new("identity_io", "could not sync identity file"))?;
        Ok(())
    })();
    drop(file);
    if let Err(error) = write_result {
        let _ = std::fs::remove_file(path);
        return Err(error);
    }
    restrict_identity_permissions(path);
    Ok(true)
}

#[cfg(not(unix))]
fn write_identity_file(path: &Path, bytes: &[u8]) -> Result<bool, ControlError> {
    use std::io::Write;
    let temp = identity_temp_path(path);
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create_new(true);
    let mut file = options
        .open(&temp)
        .map_err(|_| ControlError::new("identity_io", "could not create identity temp file"))?;
    let write_result = (|| -> Result<(), ControlError> {
        file.write_all(bytes)
            .map_err(|_| ControlError::new("identity_io", "could not write identity file"))?;
        file.sync_all()
            .map_err(|_| ControlError::new("identity_io", "could not sync identity file"))?;
        Ok(())
    })();
    drop(file);
    if let Err(error) = write_result {
        let _ = std::fs::remove_file(&temp);
        return Err(error);
    }
    match std::fs::rename(&temp, path) {
        Ok(()) => Ok(true),
        Err(error) if path.exists() => {
            let _ = std::fs::remove_file(&temp);
            let _ = error;
            Ok(false)
        }
        Err(_) => {
            let _ = std::fs::remove_file(&temp);
            Err(ControlError::new(
                "identity_io",
                "could not install identity file",
            ))
        }
    }
}

#[cfg(unix)]
fn restrict_identity_permissions(path: &Path) {
    use std::os::unix::fs::PermissionsExt;
    let _ = std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600));
}

#[cfg(not(unix))]
fn restrict_identity_permissions(_path: &Path) {}

#[cfg(all(test, unix))]
mod identity_file_tests {
    use super::*;
    use std::os::unix::fs::PermissionsExt;

    #[test]
    fn direct_identity_install_reserves_the_path_privately() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("control_identity_test.json");

        assert!(write_identity_file_direct(&path, b"first").unwrap());
        assert_eq!(std::fs::read(&path).unwrap(), b"first");
        let mode = std::fs::metadata(&path).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o600);

        assert!(!write_identity_file_direct(&path, b"second").unwrap());
        assert_eq!(std::fs::read(&path).unwrap(), b"first");
    }
}
