//! Rust handle to the Kotlin document picker.
//!
//! `run_mobile_plugin_async` waits for the native response, and the native
//! command holds its response open while the picker is on screen. The caller
//! bounds that wait and cancels the request on timeout; this module maps the
//! native result to the shared fixed error codes.

use std::sync::OnceLock;
use std::time::Duration;
use tauri::{
    plugin::{mobile::PluginInvokeError, PluginHandle},
    Wry,
};

/// A timeout cancellation is a local command, not a user interaction.
const CANCEL_TIMEOUT: Duration = Duration::from_secs(2);

/// Set once by the plugin's `setup`.
static HANDLE: OnceLock<PluginHandle<Wry>> = OnceLock::new();

pub(crate) fn install(handle: PluginHandle<Wry>) {
    let _ = HANDLE.set(handle);
}

/// Maps a native rejection to the shared fixed codes.
fn map_invoke_error(error: PluginInvokeError) -> String {
    match error {
        PluginInvokeError::InvokeRejected(response) => match response.code.as_deref() {
            Some("save-open") => "dialog-open".to_string(),
            Some("invalid-name") => "invalid-name".to_string(),
            _ => "write-failed".to_string(),
        },
        _ => "write-failed".to_string(),
    }
}

/// Saves one export; `false` means the picker was dismissed.
pub async fn save(request_id: u64, file_name: &str, contents: &str) -> Result<bool, String> {
    let handle = HANDLE
        .get()
        .cloned()
        .ok_or_else(|| "write-failed".to_string())?;
    handle
        .run_mobile_plugin_async::<bool>(
            "saveExport",
            serde_json::json!({
                "requestId": request_id,
                "fileName": file_name,
                "contents": contents
            }),
        )
        .await
        .map_err(map_invoke_error)
}

/// Cancels the native request. A pick that arrives after the timeout resolves
/// without writing; a write already in flight may still complete.
pub async fn cancel(request_id: u64) {
    let Some(handle) = HANDLE.get().cloned() else {
        return;
    };
    let _ = tokio::time::timeout(
        CANCEL_TIMEOUT,
        handle.run_mobile_plugin_async::<()>(
            "cancelSave",
            serde_json::json!({ "requestId": request_id }),
        ),
    )
    .await;
}
