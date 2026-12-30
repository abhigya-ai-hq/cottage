//! On-device dictation for the mobile shells.
//!
//! The plugin is a thin bridge: the platform recognises speech with its own
//! on-device model, and this crate only carries the four calls and the error
//! contract across the boundary. It never constructs a network recogniser and
//! never persists audio. The desktop shell does not use this plugin; it owns its
//! own capture path in the application crate.
//!
//! See `docs/voice-input.md` for the contract both shells implement.

mod models;
pub use models::*;

#[cfg_attr(not(any(mobile, test)), allow(dead_code))]
mod native_commands;

#[cfg(mobile)]
mod commands;
#[cfg(mobile)]
mod error;
#[cfg(mobile)]
mod mobile;
#[cfg(mobile)]
pub use error::{Error, Result};
#[cfg(mobile)]
pub use mobile::Dictation;

#[cfg(mobile)]
use tauri::Manager;
use tauri::{
    Runtime,
    plugin::{Builder, TauriPlugin},
};

#[cfg(mobile)]
pub trait DictationExt<R: Runtime> {
    fn dictation(&self) -> &Dictation<R>;
}

#[cfg(mobile)]
impl<R: Runtime, T: Manager<R>> DictationExt<R> for T {
    fn dictation(&self) -> &Dictation<R> {
        self.state::<Dictation<R>>().inner()
    }
}

/// Register only on the mobile shells. Desktop and web builds expose no commands.
#[must_use]
pub fn init<R: Runtime>() -> TauriPlugin<R> {
    let builder = Builder::new("dictation");
    #[cfg(mobile)]
    let builder = builder
        .invoke_handler(tauri::generate_handler![
            commands::status,
            commands::start,
            commands::stop,
            commands::cancel,
            commands::stream_start,
            commands::stream_stop,
            commands::stream_cancel,
        ])
        .setup(|app, api| {
            app.manage(mobile::init(app, api)?);
            Ok(())
        });
    builder.build()
}
