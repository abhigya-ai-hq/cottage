//! Rust handle to the native auth surfaces.
//!
//! Both mobile commands resolve as soon as the surface is presented. The
//! callback is not part of the response: Android delivers it through the app's
//! intent filter, and iOS sends it over a channel the plugin subscribed to, so
//! the existing deep-link claim path stays the only way a grant is spent and
//! the URL never passes through the OS scheme router.

use crate::OpenError;
#[cfg(target_os = "ios")]
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::OnceLock;
use tauri::{
    plugin::{mobile::PluginInvokeError, PluginHandle},
    Wry,
};

#[cfg(target_os = "ios")]
tauri::ios_plugin_binding!(init_plugin_auth_session);

/// The Swift binding function is module-private; registration goes through
/// here so the plugin entry point stays in `lib.rs`.
#[cfg(target_os = "ios")]
pub(crate) fn register<C: serde::de::DeserializeOwned>(
    api: tauri::plugin::PluginApi<Wry, C>,
) -> Result<PluginHandle<Wry>, PluginInvokeError> {
    api.register_ios_plugin(init_plugin_auth_session)
}

static HANDLE: OnceLock<PluginHandle<Wry>> = OnceLock::new();
/// True once the session's callback channel is subscribed. Without it, a
/// captured callback would have nowhere to go, so `open` refuses instead of
/// stranding the user on a sheet that never returns.
#[cfg(target_os = "ios")]
static WATCH_READY: AtomicBool = AtomicBool::new(false);

pub(crate) fn install(handle: PluginHandle<Wry>) {
    let _ = HANDLE.set(handle);
}

/// Maps a native rejection to the shared contract. An unregistered handle is
/// `unsupported` so the caller falls back to the system browser.
fn handle() -> Result<PluginHandle<Wry>, OpenError> {
    HANDLE.get().cloned().ok_or(OpenError::Unsupported)
}

fn map_error(error: PluginInvokeError) -> OpenError {
    match error {
        PluginInvokeError::InvokeRejected(response) => match response.code.as_deref() {
            Some("invalid-url") => OpenError::InvalidUrl,
            _ => OpenError::Unavailable,
        },
        _ => OpenError::Unavailable,
    }
}

/// Subscribes to the iOS session's callback channel. The session sends the
/// captured URL over it instead of reopening the app through the OS.
#[cfg(target_os = "ios")]
pub(crate) fn watch(
    plugin: &PluginHandle<Wry>,
    dispatch: crate::CallbackDispatch<Wry>,
    app: tauri::AppHandle<Wry>,
) -> Result<(), PluginInvokeError> {
    let channel: tauri::ipc::Channel = tauri::ipc::Channel::new(move |body| {
        if let tauri::ipc::InvokeResponseBody::Json(payload) = body {
            if let Some(url) = crate::channel_url(&payload) {
                dispatch(&app, &url);
            }
        }
        Ok(())
    });
    plugin.run_mobile_plugin::<()>(
        "watchAuthSession",
        serde_json::json!({ "channel": channel }),
    )?;
    WATCH_READY.store(true, Ordering::SeqCst);
    Ok(())
}

pub(crate) async fn open(url: &str) -> Result<(), OpenError> {
    #[cfg(target_os = "ios")]
    if !WATCH_READY.load(Ordering::SeqCst) {
        // The caller falls back to the system browser, which still finishes.
        return Err(OpenError::Unavailable);
    }
    handle()?
        .run_mobile_plugin_async::<()>("openAuthSession", serde_json::json!({ "url": url }))
        .await
        .map_err(map_error)
}
