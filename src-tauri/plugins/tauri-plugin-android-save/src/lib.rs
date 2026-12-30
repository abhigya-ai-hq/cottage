//! Android save surface for exports: the picker resolves `true` only after the
//! bytes are written.

#[cfg(target_os = "android")]
mod mobile;
use tauri::{
    plugin::{Builder, TauriPlugin},
    Wry,
};

/// Registers the native plugin on Android.
#[must_use]
pub fn init() -> TauriPlugin<Wry> {
    let builder = Builder::new("android-save");
    #[cfg(target_os = "android")]
    let builder = builder.setup(|_, api| {
        match api.register_android_plugin("ai.cottage.app.save", "SaveExportPlugin") {
            Ok(plugin) => mobile::install(plugin),
            // A failed registration is a save failure, never a saved file.
            Err(error) => log::warn!("Android save plugin unavailable: {error}"),
        }
        Ok(())
    });
    builder.build()
}
#[cfg(target_os = "android")]
pub use mobile::{cancel, save};
