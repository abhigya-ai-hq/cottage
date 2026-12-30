//! Rust handle to the Kotlin document picker and system opener.

use std::sync::OnceLock;
use tauri::{
    plugin::{mobile::PluginInvokeError, PluginHandle},
    Wry,
};

static HANDLE: OnceLock<PluginHandle<Wry>> = OnceLock::new();

pub(crate) fn install(handle: PluginHandle<Wry>) {
    let _ = HANDLE.set(handle);
}

fn unavailable(error: PluginInvokeError) -> String {
    let _ = error;
    "picker-unavailable".to_string()
}

/// Opens the system picker. The returned content URI is granted to this app
/// for the current process; cancellation is `None`.
pub async fn pick_document() -> Result<Option<String>, String> {
    let handle = HANDLE
        .get()
        .cloned()
        .ok_or_else(|| "picker-unavailable".to_string())?;
    handle
        .run_mobile_plugin_async::<Option<String>>("pickDocument", serde_json::json!({}))
        .await
        .map_err(unavailable)
}

/// Hands a previously registered content URI to the system opener/reader with
/// a temporary read grant. Rust validates the URI against the session registry
/// before calling this.
pub async fn open_uri(uri: &str) -> Result<(), String> {
    let handle = HANDLE
        .get()
        .cloned()
        .ok_or_else(|| "picker-unavailable".to_string())?;
    handle
        .run_mobile_plugin_async::<()>("openUri", serde_json::json!({ "uri": uri }))
        .await
        .map_err(unavailable)
}
