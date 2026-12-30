//! iOS read-aloud through `AVSpeechSynthesizer`.
//!
//! The phone shells ship no bundled voice, so this plugin is the platform
//! synthesiser behind the same three commands the desktop shell registers:
//! `speech_available`, `speech_speak(segments)` and `speech_stop`. `speak`
//! resolves only when the delegate reported the last utterance finished, or a
//! stop cut the reply, so the hands-free loop can reopen the microphone.
//!
//! Every voice chosen here is installed on the device. A voice that would need a
//! download is not in `AVSpeechSynthesisVoice.speechVoices()` and is therefore
//! never selected silently at speak time. See `docs/voice.md`.

mod models;
pub use models::*;

#[cfg(target_os = "ios")]
mod commands;
#[cfg(target_os = "ios")]
mod mobile;
#[cfg(target_os = "ios")]
pub use mobile::Speech;

#[cfg(target_os = "ios")]
use tauri::Manager;
use tauri::{
    plugin::{Builder, TauriPlugin},
    Runtime,
};

#[cfg(target_os = "ios")]
pub trait SpeechExt<R: Runtime> {
    fn speech(&self) -> &Speech<R>;
}

#[cfg(target_os = "ios")]
impl<R: Runtime, T: Manager<R>> SpeechExt<R> for T {
    fn speech(&self) -> &Speech<R> {
        self.state::<Speech<R>>().inner()
    }
}

/// Register only on iOS. Every other build exposes no command and no synthesiser.
#[must_use]
pub fn init<R: Runtime>() -> TauriPlugin<R> {
    let builder = Builder::new("ios-speech");
    #[cfg(target_os = "ios")]
    let builder = builder
        .invoke_handler(tauri::generate_handler![
            commands::speech_available,
            commands::speech_speak,
            commands::speech_stop,
        ])
        .setup(|app, api| {
            app.manage(mobile::init(app, api)?);
            Ok(())
        });
    builder.build()
}
