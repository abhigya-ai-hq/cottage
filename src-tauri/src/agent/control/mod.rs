//! Phone remote control: end-to-end encrypted control channel.
//!
//! This module implements the client side of the control protocol shared by
//! desktop and mobile shells: X25519 identity, the handshake and AES-256-GCM
//! session transport, the relay WebSocket client, controller request/reply
//! correlation, and host adapter registration.

pub mod commands;
pub mod crypto;
pub mod host_local;
pub mod host_ssh;
pub mod protocol;
pub mod relay;
pub mod service;

#[cfg(test)]
mod tests;

#[allow(unused_imports)]
pub use commands::{
    control_configure, control_connect, control_disconnect, control_get_peer_key,
    control_identity, control_request, control_set_peer_keys, control_status,
    control_update_token,
};
#[allow(unused_imports)]
pub use protocol::{
    ControlConfigureInput, ControlError, ControlStatus, HostCapabilities, IdentityInfo,
    PeerKeyInput, PeerPresence,
};
#[allow(unused_imports)]
pub use service::{
    ControlEventSink, ControlService, HostAdapter, HostRequestContext, EVENT_CONTROL_EVENT,
    EVENT_PRESENCE, EVENT_STATUS,
};
