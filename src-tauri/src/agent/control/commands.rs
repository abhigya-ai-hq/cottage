//! Tauri command surface for the control core.
//!
//! Every command delegates to the managed [`ControlService`]. Tokens stay in
//! memory; nothing here logs a token, a payload or inner message content.

use serde_json::Value;
use tauri::State;

use super::protocol::{
    ControlConfigureInput, ControlError, ControlStatus, IdentityInfo, PeerKeyInput,
};
use super::service::ControlService;

/// Validate and store the relay configuration.
#[tauri::command]
pub fn control_configure(
    input: ControlConfigureInput,
    service: State<'_, ControlService>,
) -> Result<ControlStatus, ControlError> {
    service.configure(input)
}

/// Replace the in-memory relay JWT and reconnect when connected.
#[tauri::command]
pub async fn control_update_token(
    token: String,
    service: State<'_, ControlService>,
) -> Result<ControlStatus, ControlError> {
    service.update_token(token).await
}

/// Load or create the account-scoped local X25519 identity.
#[tauri::command]
pub fn control_identity(service: State<'_, ControlService>) -> Result<IdentityInfo, ControlError> {
    service.identity()
}

/// Start the relay connection with automatic reconnect.
#[tauri::command]
pub async fn control_connect(
    service: State<'_, ControlService>,
) -> Result<ControlStatus, ControlError> {
    service.connect().await
}

/// Stop reconnecting and close the relay socket.
#[tauri::command]
pub fn control_disconnect(
    service: State<'_, ControlService>,
) -> Result<ControlStatus, ControlError> {
    Ok(service.disconnect())
}

/// Current control status.
#[tauri::command]
pub fn control_status(
    service: State<'_, ControlService>,
) -> Result<ControlStatus, ControlError> {
    Ok(service.status())
}

/// Controller-side request/reply RPC to a peer device.
#[tauri::command]
pub async fn control_request(
    device_id: String,
    kind: String,
    payload: Value,
    timeout_ms: Option<u64>,
    service: State<'_, ControlService>,
) -> Result<Value, ControlError> {
    service
        .request(&device_id, &kind, payload, timeout_ms)
        .await
}

/// Look up the stored static key of a peer device.
#[tauri::command]
pub fn control_get_peer_key(
    device_id: String,
    service: State<'_, ControlService>,
) -> Result<Option<String>, ControlError> {
    service.get_peer_key(&device_id)
}

/// Store peer static keys supplied by the synced device rows.
#[tauri::command]
pub fn control_set_peer_keys(
    keys: Vec<PeerKeyInput>,
    service: State<'_, ControlService>,
) -> Result<(), ControlError> {
    service.set_peer_keys(keys)
}
