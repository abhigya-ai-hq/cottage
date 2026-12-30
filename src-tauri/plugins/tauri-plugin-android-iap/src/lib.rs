//! Android Google Play Billing bridge for subscriptions.
//!
//! Exposes two WebView commands, `purchase` and `query_purchases`. Purchases
//! are delivered without acknowledgement or consumption; the backend verifies
//! and acknowledges them through the Google Play Developer API. Never log a
//! purchase token, order ID, or account identifier.
//!
//! Off Android the plugin registers nothing and exposes no native service; the
//! models and their JSON contract are still host-testable.

mod models;
pub use models::*;

#[cfg(target_os = "android")]
mod commands;
#[cfg(target_os = "android")]
mod mobile;

use tauri::{
    plugin::{Builder, TauriPlugin},
    Wry,
};

/// Registers the native plugin on Android.
#[must_use]
pub fn init() -> TauriPlugin<Wry> {
    let builder = Builder::new("android-iap");
    #[cfg(target_os = "android")]
    let builder = builder
        .invoke_handler(tauri::generate_handler![
            commands::purchase,
            commands::query_purchases,
        ])
        .setup(|_, api| {
            match api.register_android_plugin("ai.cottage.app.iap", "BillingPlugin") {
                Ok(plugin) => mobile::install(plugin),
                // A failed registration must not abort launch. Later calls
                // reject with `unavailable`.
                Err(error) => log::warn!("Android billing plugin unavailable: {error}"),
            }
            Ok(())
        });
    builder.build()
}
