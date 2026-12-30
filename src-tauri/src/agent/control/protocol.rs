//! Wire shapes, limits and validation for the control relay and the inner
//! control protocol.

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

use super::crypto::{b64url_decode, decode_key, encode_key, encode_payload_json, KEY_LEN};

/// Protocol version for relay, handshake and inner messages.
pub const PROTOCOL_VERSION: u8 = 1;
/// Relay payload strings are base64url and capped at 262144 characters.
pub const MAX_RELAY_PAYLOAD_CHARS: usize = 262_144;
/// One relay frame JSON is capped at 524288 bytes.
pub const MAX_RELAY_FRAME_BYTES: usize = 524_288;
/// Handshake must finish within 10 seconds.
pub const HANDSHAKE_TIMEOUT_SECS: u64 = 10;
/// Default timeout for a controller request.
pub const DEFAULT_REQUEST_TIMEOUT_MS: u64 = 30_000;
/// Device identifiers are 1..100 characters.
pub const DEVICE_ID_MAX_CHARS: usize = 100;
/// Request and frame identifiers are 1..100 characters.
pub const ID_MAX_CHARS: usize = 100;

/// A structured control error. Serializes as `{"code","message"}`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct ControlError {
    pub code: String,
    pub message: String,
}

impl ControlError {
    /// Build an error with a stable code and message.
    pub fn new(code: impl Into<String>, message: impl Into<String>) -> Self {
        Self {
            code: code.into(),
            message: message.into(),
        }
    }

    /// The adapter reports that it does not handle the requested kind.
    pub fn unsupported(message: impl Into<String>) -> Self {
        Self::new("unsupported", message)
    }
}

impl std::fmt::Display for ControlError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}: {}", self.code, self.message)
    }
}

impl std::error::Error for ControlError {}

/// Validate a device or frame identifier: 1..100 non-whitespace characters.
pub fn validate_id(value: &str, field: &str) -> Result<(), ControlError> {
    let length = value.chars().count();
    if length == 0 || length > ID_MAX_CHARS || value.trim().is_empty() {
        return Err(ControlError::new(
            "invalid_id",
            format!("{field} must be 1..{ID_MAX_CHARS} characters"),
        ));
    }
    Ok(())
}

/// Validate a device identifier.
pub fn validate_device_id(value: &str) -> Result<(), ControlError> {
    if value.chars().count() > DEVICE_ID_MAX_CHARS || value.trim().is_empty() {
        return Err(ControlError::new(
            "invalid_device_id",
            format!("deviceId must be 1..{DEVICE_ID_MAX_CHARS} characters"),
        ));
    }
    Ok(())
}

/// Capabilities a device advertises in hello and presence.
#[derive(Clone, Copy, Debug, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct HostCapabilities {
    #[serde(default)]
    pub host: bool,
    #[serde(default)]
    pub agent: bool,
    #[serde(default)]
    pub ssh: bool,
    #[serde(default)]
    pub push: bool,
}

impl HostCapabilities {
    /// Merge another capability set into this one.
    pub fn merge(&mut self, other: HostCapabilities) {
        self.host |= other.host;
        self.agent |= other.agent;
        self.ssh |= other.ssh;
        self.push |= other.push;
    }
}

/// One online peer advertised by the relay.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PeerPresence {
    pub device_id: String,
    #[serde(default)]
    pub capabilities: HostCapabilities,
}

/// Payload of the `control://presence` event.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub struct PresencePayload {
    pub online: Vec<PeerPresence>,
}

/// Live control status returned by the Tauri commands.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ControlStatus {
    pub configured: bool,
    pub connected: bool,
    pub user_id: Option<String>,
    pub device_id: Option<String>,
    pub own_public_key: Option<String>,
    pub online: Vec<PeerPresence>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
}

/// Input for `control_configure`. The token is kept in memory only.
#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ControlConfigureInput {
    pub relay_url: String,
    pub token: String,
    pub device_id: String,
    pub user_id: String,
    #[serde(default)]
    pub push_url: Option<String>,
    /// The shell's attested inference proxy, used when hosting remote turns.
    #[serde(default)]
    pub proxy_url: Option<String>,
}

impl std::fmt::Debug for ControlConfigureInput {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ControlConfigureInput")
            .field("relay_url", &self.relay_url)
            .field("device_id", &self.device_id)
            .field("user_id", &self.user_id)
            .field("push_url", &self.push_url)
            .field("proxy_url", &self.proxy_url)
            .field("token", &"<redacted>")
            .finish()
    }
}

/// One peer static key supplied by the auth/Evolu layer.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PeerKeyInput {
    pub device_id: String,
    pub control_key: String,
}

/// Return shape of `control_identity`.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct IdentityInfo {
    pub public_key: String,
}

/// Shared session status string.
#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
#[allow(dead_code)]
pub enum SessionStatus {
    Idle,
    Running,
    NeedsApproval,
    Failed,
    Stopped,
}

/// Shared host kind string.
#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
#[allow(dead_code)]
pub enum HostKind {
    Local,
    Ssh,
}

/// One host session summary returned by `sessions.list`.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
#[allow(dead_code)]
pub struct HostSessionSummary {
    pub conversation_id: String,
    pub title: String,
    pub status: SessionStatus,
    pub host_kind: HostKind,
    pub host_alias: Option<String>,
    pub project_id: Option<String>,
}

/// One pending approval in a session snapshot.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
#[allow(dead_code)]
pub struct PendingApproval {
    pub approval_request_id: String,
    pub tool: String,
    pub summary: String,
    pub options: Vec<String>,
}

/// One session snapshot returned by `session.snapshot`.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
#[allow(dead_code)]
pub struct SessionSnapshot {
    pub conversation_id: String,
    pub status: SessionStatus,
    pub host_kind: HostKind,
    pub host_alias: Option<String>,
    pub events: Vec<Value>,
    pub pending_approvals: Vec<PendingApproval>,
    pub seq: u64,
    pub truncated: bool,
}

/// Inner plaintext message envelope.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
pub struct InnerMessage {
    pub v: u8,
    pub seq: u64,
    pub kind: String,
    #[serde(flatten)]
    pub fields: Map<String, Value>,
}

/// Handshake object carried inside the relay payload.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub struct HandshakePayload {
    pub t: String,
    pub v: u8,
    pub from: String,
    pub to: String,
    pub ephemeral: String,
}

impl HandshakePayload {
    /// Build and encode a handshake payload.
    pub fn encode(
        kind: &str,
        from: &str,
        to: &str,
        ephemeral_public: &[u8; KEY_LEN],
    ) -> Result<String, ControlError> {
        let message = Self {
            t: kind.into(),
            v: PROTOCOL_VERSION,
            from: from.into(),
            to: to.into(),
            ephemeral: encode_key(ephemeral_public),
        };
        let value = serde_json::to_value(&message)
            .map_err(|_| ControlError::new("invalid_message", "could not serialize handshake"))?;
        encode_payload_json(&value)
    }

    /// Validate the parsed relay payload and return the handshake object.
    #[allow(dead_code)]
    pub fn parse(payload: &RelayPayload) -> Result<Self, ControlError> {
        match payload {
            RelayPayload::Handshake(message) => Ok(message.clone()),
            RelayPayload::Encrypted(_) => Err(ControlError::new(
                "malformed_payload",
                "expected a handshake payload",
            )),
        }
    }
}

/// Encrypted payload object carried inside the relay payload.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub struct EncryptedPayload {
    pub t: String,
    pub v: u8,
    pub n: String,
    pub c: String,
}

/// Decoded relay payload field.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum RelayPayload {
    Handshake(HandshakePayload),
    Encrypted(EncryptedPayload),
}

/// Decode and validate a relay payload field. Handshake ephemerals must be
/// 32-byte base64url keys; encrypted envelopes must carry a 12-byte nonce.
pub fn decode_relay_payload(payload: &str) -> Result<RelayPayload, ControlError> {
    if payload.is_empty() || payload.chars().count() > MAX_RELAY_PAYLOAD_CHARS {
        return Err(ControlError::new(
            "invalid_payload",
            "payload is empty or exceeds the relay limit",
        ));
    }
    let bytes = b64url_decode(payload)?;
    let value: Value = serde_json::from_slice(&bytes)
        .map_err(|_| ControlError::new("malformed_payload", "payload is not valid JSON"))?;
    let kind = value
        .get("t")
        .and_then(Value::as_str)
        .ok_or_else(|| ControlError::new("malformed_payload", "payload is missing type"))?;
    match kind {
        "hs1" | "hs2" => {
            let message: HandshakePayload = serde_json::from_value(value)
                .map_err(|_| ControlError::new("malformed_payload", "invalid handshake payload"))?;
            if message.v != PROTOCOL_VERSION {
                return Err(ControlError::new(
                    "unsupported_version",
                    "unsupported handshake version",
                ));
            }
            validate_device_id(&message.from)?;
            validate_device_id(&message.to)?;
            decode_key(&message.ephemeral)?;
            Ok(RelayPayload::Handshake(message))
        }
        "msg" => {
            let message: EncryptedPayload = serde_json::from_value(value)
                .map_err(|_| ControlError::new("malformed_payload", "invalid encrypted payload"))?;
            if message.v != PROTOCOL_VERSION {
                return Err(ControlError::new(
                    "unsupported_version",
                    "unsupported message version",
                ));
            }
            let nonce = b64url_decode(&message.n)?;
            if nonce.len() != super::crypto::NONCE_LEN {
                return Err(ControlError::new("malformed_payload", "bad nonce length"));
            }
            b64url_decode(&message.c)?;
            Ok(RelayPayload::Encrypted(message))
        }
        _ => Err(ControlError::new(
            "malformed_payload",
            "unknown payload type",
        )),
    }
}

/// Server-to-client relay message.
#[derive(Clone, Debug, PartialEq)]
pub enum ServerMessage {
    Welcome {
        device_id: String,
        online: Vec<PeerPresence>,
    },
    Presence {
        device_id: String,
        online: bool,
        capabilities: HostCapabilities,
    },
    Frame {
        from: String,
        id: String,
        payload: String,
    },
    FrameAck {
        id: String,
        ok: bool,
        reason: Option<String>,
    },
    Error {
        code: String,
    },
}

fn parse_capabilities(value: Option<&Value>) -> Result<HostCapabilities, ControlError> {
    match value {
        None | Some(Value::Null) => Ok(HostCapabilities::default()),
        Some(value) => serde_json::from_value(value.clone())
            .map_err(|_| ControlError::new("malformed_message", "invalid capabilities")),
    }
}

/// Parse one server relay frame, enforcing the frame byte cap and field rules.
pub fn parse_server_message(text: &str) -> Result<ServerMessage, ControlError> {
    if text.len() > MAX_RELAY_FRAME_BYTES {
        return Err(ControlError::new(
            "frame_too_large",
            "relay frame exceeds the byte limit",
        ));
    }
    let value: Value = serde_json::from_str(text)
        .map_err(|_| ControlError::new("malformed_message", "relay frame is not valid JSON"))?;
    let kind = value
        .get("type")
        .and_then(Value::as_str)
        .ok_or_else(|| ControlError::new("malformed_message", "relay frame is missing type"))?;
    match kind {
        "welcome" => {
            if value.get("v").and_then(Value::as_u64) != Some(PROTOCOL_VERSION as u64) {
                return Err(ControlError::new(
                    "unsupported_version",
                    "unsupported welcome version",
                ));
            }
            let device_id = value
                .get("deviceId")
                .and_then(Value::as_str)
                .ok_or_else(|| {
                    ControlError::new("malformed_message", "welcome is missing deviceId")
                })?
                .to_string();
            validate_device_id(&device_id)?;
            let online_value = value
                .get("online")
                .and_then(Value::as_array)
                .ok_or_else(|| {
                    ControlError::new("malformed_message", "welcome is missing online")
                })?;
            let mut online = Vec::with_capacity(online_value.len());
            for entry in online_value {
                let id = entry
                    .get("deviceId")
                    .and_then(Value::as_str)
                    .ok_or_else(|| {
                        ControlError::new("malformed_message", "online entry is missing deviceId")
                    })?
                    .to_string();
                validate_device_id(&id)?;
                online.push(PeerPresence {
                    device_id: id,
                    capabilities: parse_capabilities(entry.get("capabilities"))?,
                });
            }
            Ok(ServerMessage::Welcome { device_id, online })
        }
        "presence" => {
            let device_id = value
                .get("deviceId")
                .and_then(Value::as_str)
                .ok_or_else(|| {
                    ControlError::new("malformed_message", "presence is missing deviceId")
                })?
                .to_string();
            validate_device_id(&device_id)?;
            let online = value
                .get("online")
                .and_then(Value::as_bool)
                .ok_or_else(|| {
                    ControlError::new("malformed_message", "presence is missing online")
                })?;
            let capabilities = parse_capabilities(value.get("capabilities"))?;
            Ok(ServerMessage::Presence {
                device_id,
                online,
                capabilities,
            })
        }
        "frame" => {
            let from = value
                .get("from")
                .and_then(Value::as_str)
                .ok_or_else(|| ControlError::new("malformed_message", "frame is missing from"))?
                .to_string();
            let id = value
                .get("id")
                .and_then(Value::as_str)
                .ok_or_else(|| ControlError::new("malformed_message", "frame is missing id"))?
                .to_string();
            let payload = value
                .get("payload")
                .and_then(Value::as_str)
                .ok_or_else(|| {
                    ControlError::new("malformed_message", "frame is missing payload")
                })?;
            validate_device_id(&from)?;
            validate_id(&id, "frame id")?;
            if payload.chars().count() > MAX_RELAY_PAYLOAD_CHARS {
                return Err(ControlError::new(
                    "payload_too_large",
                    "frame payload exceeds the relay limit",
                ));
            }
            if !payload
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
            {
                return Err(ControlError::new(
                    "malformed_message",
                    "frame payload is not base64url",
                ));
            }
            Ok(ServerMessage::Frame {
                from,
                id,
                payload: payload.to_string(),
            })
        }
        "frame.ack" => {
            let id = value
                .get("id")
                .and_then(Value::as_str)
                .ok_or_else(|| ControlError::new("malformed_message", "frame.ack is missing id"))?
                .to_string();
            validate_id(&id, "frame id")?;
            let ok = value
                .get("ok")
                .and_then(Value::as_bool)
                .ok_or_else(|| ControlError::new("malformed_message", "frame.ack is missing ok"))?;
            let reason = value
                .get("reason")
                .and_then(Value::as_str)
                .map(sanitize_ack_reason);
            Ok(ServerMessage::FrameAck { id, ok, reason })
        }
        "error" => {
            let code = value
                .get("code")
                .and_then(Value::as_str)
                .ok_or_else(|| ControlError::new("malformed_message", "error is missing code"))?
                .to_string();
            Ok(ServerMessage::Error { code })
        }
        _ => Err(ControlError::new(
            "unknown_message",
            "unknown relay message type",
        )),
    }
}

/// Normalize a relay-provided `frame.ack` reason. The relay is untrusted for
/// display text, so only short lowercase ASCII tokens pass through; anything
/// else becomes a fixed code.
fn sanitize_ack_reason(reason: &str) -> String {
    let valid = !reason.is_empty()
        && reason.len() <= 64
        && reason
            .chars()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '_' || c == '-');
    if valid {
        reason.to_string()
    } else {
        "frame_rejected".to_string()
    }
}

/// Build the hello frame sent first on every relay connection.
pub fn hello_message(
    device_id: &str,
    token: &str,
    capabilities: HostCapabilities,
) -> Result<String, ControlError> {
    validate_device_id(device_id)?;
    if token.trim().is_empty() {
        return Err(ControlError::new("invalid_token", "token is empty"));
    }
    let value = serde_json::json!({
        "type": "hello",
        "v": PROTOCOL_VERSION,
        "role": "device",
        "deviceId": device_id,
        "token": token,
        "capabilities": capabilities,
    });
    serialize_client_frame(&value)
}

/// Build a client `frame` message, enforcing id, payload and frame limits.
pub fn client_frame_message(id: &str, to: &str, payload: &str) -> Result<String, ControlError> {
    validate_id(id, "frame id")?;
    validate_device_id(to)?;
    if payload.is_empty() || payload.chars().count() > MAX_RELAY_PAYLOAD_CHARS {
        return Err(ControlError::new(
            "payload_too_large",
            "payload is empty or exceeds the relay limit",
        ));
    }
    if !payload
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
    {
        return Err(ControlError::new(
            "invalid_payload",
            "frame payload is not base64url",
        ));
    }
    let value = serde_json::json!({
        "type": "frame",
        "id": id,
        "to": to,
        "payload": payload,
    });
    serialize_client_frame(&value)
}

fn serialize_client_frame(value: &Value) -> Result<String, ControlError> {
    let text = serde_json::to_string(value)
        .map_err(|_| ControlError::new("invalid_message", "could not serialize frame"))?;
    if text.len() > MAX_RELAY_FRAME_BYTES {
        return Err(ControlError::new(
            "frame_too_large",
            "relay frame exceeds the byte limit",
        ));
    }
    Ok(text)
}

/// Validate a peer static key field and return the raw bytes.
#[allow(dead_code)]
pub fn validate_peer_key(control_key: &str) -> Result<[u8; KEY_LEN], ControlError> {
    decode_key(control_key)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn capabilities_default_missing_fields_to_false() {
        let caps: HostCapabilities = serde_json::from_value(json!({"host": true})).unwrap();
        assert!(caps.host);
        assert!(!caps.agent);
        assert!(!caps.ssh);
        assert!(!caps.push);
    }

    #[test]
    fn server_messages_parse_exactly() {
        let welcome = parse_server_message(
            &json!({
                "type": "welcome",
                "v": 1,
                "deviceId": "phone",
                "online": [{"deviceId": "desktop", "capabilities": {"host": true, "agent": true, "ssh": true, "push": false}}]
            })
            .to_string(),
        )
        .unwrap();
        assert_eq!(
            welcome,
            ServerMessage::Welcome {
                device_id: "phone".into(),
                online: vec![PeerPresence {
                    device_id: "desktop".into(),
                    capabilities: HostCapabilities {
                        host: true,
                        agent: true,
                        ssh: true,
                        push: false,
                    },
                }],
            }
        );

        let presence = parse_server_message(
            &json!({
                "type": "presence",
                "deviceId": "desktop",
                "online": false,
                "capabilities": {}
            })
            .to_string(),
        )
        .unwrap();
        assert_eq!(
            presence,
            ServerMessage::Presence {
                device_id: "desktop".into(),
                online: false,
                capabilities: HostCapabilities::default(),
            }
        );

        let ack = parse_server_message(
            &json!({"type": "frame.ack", "id": "f1", "ok": false, "reason": "offline"}).to_string(),
        )
        .unwrap();
        assert_eq!(
            ack,
            ServerMessage::FrameAck {
                id: "f1".into(),
                ok: false,
                reason: Some("offline".into()),
            }
        );

        let error =
            parse_server_message(&json!({"type": "error", "code": "bad_message"}).to_string())
                .unwrap();
        assert_eq!(
            error,
            ServerMessage::Error {
                code: "bad_message".into()
            }
        );
    }

    #[test]
    fn frame_ack_reasons_are_sanitized() {
        let ack = |reason: serde_json::Value| {
            parse_server_message(
                &json!({"type": "frame.ack", "id": "f1", "ok": false, "reason": reason})
                    .to_string(),
            )
            .unwrap()
        };
        for (reason, expected) in [
            (json!("Token=secret value"), Some("frame_rejected")),
            (json!("A".repeat(65)), Some("frame_rejected")),
            (json!(""), Some("frame_rejected")),
            (json!(42), None),
            (json!(null), None),
            (json!("offline-2"), Some("offline-2")),
        ] {
            match ack(reason) {
                ServerMessage::FrameAck { reason, .. } => {
                    assert_eq!(reason.as_deref(), expected)
                }
                other => panic!("unexpected message: {other:?}"),
            }
        }
    }

    #[test]
    fn frame_payload_and_size_limits_are_enforced() {
        let big_payload = "A".repeat(MAX_RELAY_PAYLOAD_CHARS + 1);
        let frame =
            json!({"type": "frame", "from": "a", "id": "1", "payload": big_payload}).to_string();
        assert_eq!(
            parse_server_message(&frame).unwrap_err().code,
            "payload_too_large"
        );

        let huge = "x".repeat(MAX_RELAY_FRAME_BYTES + 1);
        assert_eq!(
            parse_server_message(&huge).unwrap_err().code,
            "frame_too_large"
        );

        let bad =
            json!({"type": "frame", "from": "a", "id": "1", "payload": "not base64!"}).to_string();
        assert_eq!(
            parse_server_message(&bad).unwrap_err().code,
            "malformed_message"
        );

        let error = client_frame_message("id", "peer", &"a".repeat(MAX_RELAY_PAYLOAD_CHARS + 1))
            .err()
            .unwrap();
        assert_eq!(error.code, "payload_too_large");
    }

    #[test]
    fn handshake_payload_validation_rejects_bad_keys_and_versions() {
        let good_eph = super::super::crypto::Ephemeral::generate().public_key();
        let good = super::super::crypto::HandshakeMessage::encode(
            "hs1",
            "a",
            "b",
            &super::super::crypto::Ephemeral::generate().public_bytes(),
        )
        .unwrap();
        assert!(decode_relay_payload(&good).is_ok());

        let bad = super::super::crypto::b64url_encode(
            &serde_json::to_vec(
                &json!({"t": "hs1", "v": 1, "from": "a", "to": "b", "ephemeral": "short"}),
            )
            .unwrap(),
        );
        assert_eq!(decode_relay_payload(&bad).unwrap_err().code, "invalid_key");

        let bad_version = super::super::crypto::b64url_encode(
            &serde_json::to_vec(
                &json!({"t": "hs1", "v": 2, "from": "a", "to": "b", "ephemeral": good_eph}),
            )
            .unwrap(),
        );
        assert_eq!(
            decode_relay_payload(&bad_version).unwrap_err().code,
            "unsupported_version"
        );
    }

    #[test]
    fn status_and_event_shapes_serialize_camel_case() {
        let status = ControlStatus {
            configured: true,
            connected: false,
            user_id: Some("u".into()),
            device_id: Some("d".into()),
            own_public_key: None,
            online: vec![PeerPresence {
                device_id: "p".into(),
                capabilities: HostCapabilities {
                    host: true,
                    ..Default::default()
                },
            }],
            reason: None,
        };
        let value = serde_json::to_value(&status).unwrap();
        assert_eq!(value["userId"], "u");
        assert_eq!(value["ownPublicKey"], Value::Null);
        assert_eq!(value["online"][0]["deviceId"], "p");
        assert_eq!(value["online"][0]["capabilities"]["host"], true);

        let summary = HostSessionSummary {
            conversation_id: "c".into(),
            title: "t".into(),
            status: SessionStatus::NeedsApproval,
            host_kind: HostKind::Ssh,
            host_alias: Some("box".into()),
            project_id: None,
        };
        let value = serde_json::to_value(&summary).unwrap();
        assert_eq!(value["conversationId"], "c");
        assert_eq!(value["status"], "needs_approval");
        assert_eq!(value["hostKind"], "ssh");
        assert_eq!(value["hostAlias"], "box");
    }

    #[test]
    fn inner_message_keeps_logical_fields_flat() {
        let message: InnerMessage = serde_json::from_value(json!({
            "v": 1,
            "seq": 3,
            "kind": "session.prompt",
            "conversationId": "c",
            "text": "hi"
        }))
        .unwrap();
        assert_eq!(message.kind, "session.prompt");
        assert_eq!(message.fields.get("conversationId").unwrap(), "c");
        let value = serde_json::to_value(&message).unwrap();
        assert_eq!(value["seq"], 3);
        assert_eq!(value["text"], "hi");
    }
}
