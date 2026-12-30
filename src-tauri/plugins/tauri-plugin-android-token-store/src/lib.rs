//! Android Keystore-backed storage for the M1 session token.
//!
//! Rust calls the Kotlin plugin directly; no command is exposed to the webview
//! and no capability grants access to it. The store fails closed: a missing
//! key or unreadable envelope is a signed-out session, never a plaintext
//! fallback.

#[cfg(target_os = "android")]
mod mobile;
#[cfg(target_os = "android")]
pub use mobile::{
    delete, delete_named, handle, load, load_named, save, save_named, ERR_STORAGE, ERR_UNAVAILABLE,
};

use tauri::{
    plugin::{Builder, TauriPlugin},
    Wry,
};

/// Registers the native plugin on Android. On other targets there is no native
/// service, so the plugin stays inert.
#[must_use]
pub fn init() -> TauriPlugin<Wry> {
    let builder = Builder::new("android-token-store");
    #[cfg(target_os = "android")]
    let builder = builder.setup(|_, api| {
        match api.register_android_plugin("ai.cottage.app.tokenstore", "TokenStorePlugin") {
            // A failed registration must not abort launch. Without a handle,
            // M1 sign-in fails later with `storage-unavailable`.
            Ok(plugin) => mobile::install(plugin),
            Err(error) => log::warn!("Android token store plugin unavailable: {error}"),
        }
        Ok(())
    });
    builder.build()
}
