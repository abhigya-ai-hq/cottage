//! Keeps the Android app out of the cached state while a browser finishes a
//! connector sign-in.
//!
//! The loopback listener lives in this process. When Chrome comes to the
//! foreground, Android moves the app to the cached state and freezes it. The
//! kernel keeps the listening socket open, so the browser's connection is
//! accepted, but no userspace thread answers it: the consent page waits on a
//! redirect target that cannot reply. A `dataSync` foreground service holds the
//! process in the foreground-service state for the length of the attempt, which
//! is what lets the listener answer while the browser is in front.
//!
//! Desktop and iOS have no cached-process freeze, so the plugin is inert there.

#[cfg(target_os = "android")]
mod mobile;
#[cfg(target_os = "android")]
pub use mobile::{start, stop};

#[cfg(not(target_os = "android"))]
/// No-op on shells without a cached-process freeze.
pub async fn start() {}

#[cfg(not(target_os = "android"))]
/// No-op on shells without a cached-process freeze.
pub async fn stop() {}

use tauri::{
    plugin::{Builder, TauriPlugin},
    Wry,
};

/// Registers the keepalive on Android. The handle is kept in the crate because
/// the connector commands call it directly; no JavaScript command is exposed.
#[must_use]
pub fn init() -> TauriPlugin<Wry> {
    let builder = Builder::new("android-signin");
    #[cfg(target_os = "android")]
    let builder = builder.setup(|_, api| {
        match api.register_android_plugin("ai.cottage.app.signin", "SignInPlugin") {
            Ok(plugin) => mobile::install(plugin),
            // A failed registration must not abort launch. Without it a sign-in
            // still starts, but Android may freeze the listener behind Chrome.
            Err(error) => log::warn!("Android sign-in keepalive unavailable: {error}"),
        }
        Ok(())
    });
    builder.build()
}
