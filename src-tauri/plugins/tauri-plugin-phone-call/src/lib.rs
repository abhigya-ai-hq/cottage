//! The phone call's capture control for the Android shell.
//!
//! The plugin carries five calls across the boundary — start, stop, pause,
//! resume, status — and the microphone itself lives in the platform's foreground
//! service. This crate owns no audio: frames go straight from the recorder thread
//! to the application library, which decodes them on the device.
//!
//! See `docs/voice-input.md` for the contract.

#[cfg(target_os = "android")]
mod error;
#[cfg(target_os = "android")]
mod mobile;
mod native_commands;

#[cfg(target_os = "android")]
pub use error::{Error, Result};
#[cfg(target_os = "android")]
pub use mobile::PhoneCall;

#[cfg(target_os = "android")]
use tauri::Manager;
use tauri::{
    Runtime,
    plugin::{Builder, TauriPlugin},
};

#[cfg(target_os = "android")]
pub trait PhoneCallExt<R: Runtime> {
    fn phone_call(&self) -> &PhoneCall<R>;
}

#[cfg(target_os = "android")]
impl<R: Runtime, T: Manager<R>> PhoneCallExt<R> for T {
    fn phone_call(&self) -> &PhoneCall<R> {
        self.state::<PhoneCall<R>>().inner()
    }
}

/// Registers the calls on Android. Every other shell has no call microphone and
/// therefore no commands.
#[must_use]
pub fn init<R: Runtime>() -> TauriPlugin<R> {
    let builder = Builder::new("phone-call");
    #[cfg(target_os = "android")]
    let builder = builder
        .invoke_handler(tauri::generate_handler![
            mobile::status,
            mobile::start,
            mobile::stop,
            mobile::pause,
            mobile::resume,
        ])
        .setup(|app, api| {
            app.manage(mobile::init(app, api)?);
            Ok(())
        });
    builder.build()
}
