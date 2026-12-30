//! Rust handle to the Kotlin token store.
//!
//! `PluginHandle::run_mobile_plugin` blocks until Kotlin responds and has no
//! timeout of its own. Every call therefore runs on a short-lived thread and is
//! bounded by [`CALL_TIMEOUT`], so a stuck Kotlin command cannot pin an async
//! worker forever.

use serde::de::DeserializeOwned;
use std::{
    sync::{mpsc, OnceLock},
    time::Duration,
};
use tauri::{
    plugin::{mobile::PluginInvokeError, PluginHandle},
    Wry,
};

/// A native round trip should take milliseconds. This only bounds a bug or a
/// wedged main thread; it is not a user-visible wait.
const CALL_TIMEOUT: Duration = Duration::from_secs(5);

/// A real native rejection. The store could not read or write its material.
pub const ERR_STORAGE: &str = "storage";
/// The native side did not answer in time. Retryable, so it must not look like
/// a broken store.
pub const ERR_UNAVAILABLE: &str = "unavailable";

/// Set once by the plugin's `setup`. There is no fallback store.
static HANDLE: OnceLock<PluginHandle<Wry>> = OnceLock::new();

pub(crate) fn install(handle: PluginHandle<Wry>) {
    let _ = HANDLE.set(handle);
}

/// The registered plugin handle, if registration succeeded.
pub fn handle() -> Option<&'static PluginHandle<Wry>> {
    HANDLE.get()
}

/// Maps a native failure to the store contract. Kotlin's `unavailable`
/// rejection stays retryable; every other plugin error is a real store failure.
fn map_invoke_error(error: PluginInvokeError) -> String {
    match error {
        PluginInvokeError::InvokeRejected(response)
            if response.code.as_deref() == Some(ERR_UNAVAILABLE) =>
        {
            ERR_UNAVAILABLE.to_string()
        }
        _ => ERR_STORAGE.to_string(),
    }
}

/// Runs one native command with a bounded wait. The payload and the result are
/// owned so the worker thread is `'static`; plugin errors map through
/// [`map_invoke_error`] and a timeout becomes [`ERR_UNAVAILABLE`].
fn call<T: DeserializeOwned + Send + 'static>(
    handle: &PluginHandle<Wry>,
    command: &'static str,
    payload: serde_json::Value,
) -> Result<T, String> {
    let handle = handle.clone();
    let (sender, receiver) = mpsc::channel();
    std::thread::spawn(move || {
        let result = handle
            .run_mobile_plugin::<T>(command, payload)
            .map_err(map_invoke_error);
        let _ = sender.send(result);
    });
    match receiver.recv_timeout(CALL_TIMEOUT) {
        Ok(result) => result,
        Err(_) => Err(ERR_UNAVAILABLE.to_string()),
    }
}

pub fn load(handle: &PluginHandle<Wry>) -> Result<Option<String>, String> {
    call(handle, "loadToken", serde_json::json!({}))
}

/// Saves the token. A timed-out native call is reconciled by reading the store
/// once: Kotlin is not cancelled by the Rust timeout, so the re-read reports the
/// true on-disk state instead of a false failure.
pub fn save(handle: &PluginHandle<Wry>, token: &str) -> Result<(), String> {
    match call::<()>(handle, "saveToken", serde_json::json!({ "token": token })) {
        Ok(()) => Ok(()),
        Err(error) if error == ERR_UNAVAILABLE => match load(handle) {
            Ok(Some(saved)) if saved == token => Ok(()),
            _ => Err(ERR_UNAVAILABLE.to_string()),
        },
        Err(error) => Err(error),
    }
}

/// Deletes the token and the Keystore entry. A timed-out native call is
/// reconciled the same way as [`save`].
pub fn delete(handle: &PluginHandle<Wry>) -> Result<(), String> {
    match call::<()>(handle, "deleteToken", serde_json::json!({})) {
        Ok(()) => Ok(()),
        Err(error) if error == ERR_UNAVAILABLE => match load(handle) {
            Ok(None) => Ok(()),
            _ => Err(ERR_UNAVAILABLE.to_string()),
        },
        Err(error) => Err(error),
    }
}

/// Reads one named secret, such as a connector token.
pub fn load_named(handle: &PluginHandle<Wry>, name: &str) -> Result<Option<String>, String> {
    call(handle, "loadSecret", serde_json::json!({ "name": name }))
}

/// Writes one named secret. A timed-out native call is reconciled by reading
/// the store once, exactly like [`save`].
pub fn save_named(handle: &PluginHandle<Wry>, name: &str, value: &str) -> Result<(), String> {
    match call::<()>(
        handle,
        "saveSecret",
        serde_json::json!({ "name": name, "value": value }),
    ) {
        Ok(()) => Ok(()),
        Err(error) if error == ERR_UNAVAILABLE => match load_named(handle, name) {
            Ok(Some(saved)) if saved == value => Ok(()),
            _ => Err(ERR_UNAVAILABLE.to_string()),
        },
        Err(error) => Err(error),
    }
}

/// Removes one named secret and its Keystore entry. Removing an absent secret
/// is success.
pub fn delete_named(handle: &PluginHandle<Wry>, name: &str) -> Result<(), String> {
    match call::<()>(handle, "deleteSecret", serde_json::json!({ "name": name })) {
        Ok(()) => Ok(()),
        Err(error) if error == ERR_UNAVAILABLE => match load_named(handle, name) {
            Ok(None) => Ok(()),
            _ => Err(ERR_UNAVAILABLE.to_string()),
        },
        Err(error) => Err(error),
    }
}
