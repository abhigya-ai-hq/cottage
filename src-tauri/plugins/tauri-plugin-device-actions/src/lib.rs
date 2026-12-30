//! Device actions: the things Cottage can ask the phone to do.
//!
//! One Rust command carries every action (`device_action`) so the WebView, the
//! planner and the native side share a single contract. The crate is a bridge:
//! it validates the action name, forwards the payload and returns what the OS
//! confirmed. It never decides what an action means, and it never sends a
//! message, places a call or dials anything.
//!
//! The shell is phone-only. The plugin registers no command on desktop or web,
//! so a call there rejects and the capability matrix already says the feature is
//! absent.
//!
//! See `docs/device-actions.md` for the action table and the payloads.

#[cfg(mobile)]
mod commands;
#[cfg(mobile)]
mod error;
#[cfg(mobile)]
mod mobile;
mod models;

#[cfg(mobile)]
pub use error::{Error, Result};
#[cfg(mobile)]
pub use mobile::DeviceActions;
// The list is a pure contract with no mobile dependency, so the desktop agent
// can validate a tool manifest against it without the phone modules.
pub use models::{KNOWN_ACTIONS, is_known_action};

#[cfg(mobile)]
use tauri::Manager;
use tauri::{
    Runtime,
    plugin::{Builder, TauriPlugin},
};

#[cfg(mobile)]
pub trait DeviceActionsExt<R: Runtime> {
    fn device_actions(&self) -> &DeviceActions<R>;
}

#[cfg(mobile)]
impl<R: Runtime, T: Manager<R>> DeviceActionsExt<R> for T {
    fn device_actions(&self) -> &DeviceActions<R> {
        self.state::<DeviceActions<R>>().inner()
    }
}

/// Register the bridge on the phone shells only.
#[must_use]
pub fn init<R: Runtime>() -> TauriPlugin<R> {
    let builder = Builder::new("device-actions");
    #[cfg(mobile)]
    let builder = builder
        .invoke_handler(tauri::generate_handler![commands::device_action])
        .setup(|app, api| {
            app.manage(mobile::init(app, api)?);
            Ok(())
        });
    builder.build()
}
