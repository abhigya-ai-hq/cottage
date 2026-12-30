//! Rust handle to the Kotlin speech engine.
//!
//! `run_mobile_plugin_async` waits for the native response. The engine resolves
//! it on `onDone`, rejects it on `onError`, and resolves it when a stop or a
//! teardown cancels the utterance.

use std::sync::OnceLock;
use tauri::{
    plugin::{mobile::PluginInvokeError, PluginHandle},
    Wry,
};

/// Set once by the plugin's `setup`.
static HANDLE: OnceLock<PluginHandle<Wry>> = OnceLock::new();

pub(crate) fn install(handle: PluginHandle<Wry>) {
    let _ = HANDLE.set(handle);
}

/// Maps a native rejection to a stable code, never to engine text.
fn map_invoke_error(error: PluginInvokeError) -> String {
    match error {
        PluginInvokeError::InvokeRejected(response) => match response.code.as_deref() {
            Some("tts-init") => "tts-unavailable".to_string(),
            Some(code) if code.starts_with("tts-") => code.to_string(),
            _ => "tts-failed".to_string(),
        },
        _ => "tts-failed".to_string(),
    }
}

/// Speaks one segment; the future resolves only after the engine finishes it.
pub async fn speak(text: &str, rate: f64) -> Result<(), String> {
    let handle = HANDLE
        .get()
        .cloned()
        .ok_or_else(|| "tts-unavailable".to_string())?;
    handle
        .run_mobile_plugin_async::<()>(
            "speak",
            serde_json::json!({ "text": text, "rate": rate }),
        )
        .await
        .map_err(map_invoke_error)
}

/// Stops the active utterance and resolves the pending `speak` call.
pub async fn stop() {
    let Some(handle) = HANDLE.get().cloned() else {
        return;
    };
    let _ = handle
        .run_mobile_plugin_async::<()>("stop", serde_json::json!({}))
        .await;
}

/// Whether the engine has an on-device voice, and the language it selected.
pub async fn status() -> Result<(bool, Option<String>), String> {
    let handle = HANDLE
        .get()
        .cloned()
        .ok_or_else(|| "tts-unavailable".to_string())?;
    let value = handle
        .run_mobile_plugin_async::<serde_json::Value>("status", serde_json::json!({}))
        .await
        .map_err(map_invoke_error)?;
    let available = value
        .get("available")
        .and_then(serde_json::Value::as_bool)
        .unwrap_or(false);
    let language = value
        .get("language")
        .and_then(serde_json::Value::as_str)
        .map(str::to_string);
    Ok((available, language))
}
