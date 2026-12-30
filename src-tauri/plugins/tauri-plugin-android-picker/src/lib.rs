//! Android document picker surface for session-granted content URIs.

#[cfg(target_os = "android")]
mod mobile;
use tauri::{
    plugin::{Builder, TauriPlugin},
    Wry,
};

/// Registers the native plugin on Android.
#[must_use]
pub fn init() -> TauriPlugin<Wry> {
    let builder = Builder::new("android-picker");
    #[cfg(target_os = "android")]
    let builder = builder.setup(|_, api| {
        match api.register_android_plugin("ai.cottage.app.picker", "DocumentPickerPlugin") {
            Ok(plugin) => mobile::install(plugin),
            Err(error) => log::warn!("Android picker plugin unavailable: {error}"),
        }
        Ok(())
    });
    builder.build()
}
#[cfg(target_os = "android")]
pub use mobile::{open_uri, pick_document};
