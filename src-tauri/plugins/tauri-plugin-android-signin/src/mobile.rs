//! Rust handle to the Kotlin sign-in keepalive.
//!
//! The plugin is registered once at launch. Every call is best effort: a
//! keepalive that cannot start must not block the sign-in it is meant to
//! protect, so a failure is logged and the connector flow continues.

use std::sync::OnceLock;

use tauri::{plugin::PluginHandle, Wry};

const START: &str = "start";
const STOP: &str = "stop";

static HANDLE: OnceLock<PluginHandle<Wry>> = OnceLock::new();

pub(crate) fn install(handle: PluginHandle<Wry>) {
    let _ = HANDLE.set(handle);
}

async fn call(command: &'static str) {
    let Some(handle) = HANDLE.get().cloned() else {
        return;
    };
    if let Err(error) = handle
        .run_mobile_plugin_async::<()>(command, serde_json::json!({}))
        .await
    {
        log::warn!("Android sign-in keepalive {command} failed: {error}");
    }
}

/// Holds the process in the foreground-service state until [`stop`] or the
/// service's own timeout.
pub async fn start() {
    call(START).await;
}

/// Ends the keepalive. A service that is already gone is not an error.
pub async fn stop() {
    call(STOP).await;
}
