//! Android read-aloud through the platform's `TextToSpeech` engine.
//!
//! The WebView in the shipped Android shell has no `speechSynthesis`, so the
//! browser path cannot speak there. This plugin owns one engine and one
//! utterance, takes text only, and never accepts a file or a URL.
//!
//! It also answers the same three-command speech contract the iOS and desktop
//! shells answer — `speech_available`, `speech_speak`, `speech_stop` — so one
//! renderer port reaches whichever platform synthesiser the phone has.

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
    let builder = Builder::new("android-tts");
    #[cfg(target_os = "android")]
    let builder = builder
        .invoke_handler(tauri::generate_handler![
            commands::speech_available,
            commands::speech_speak,
            commands::speech_stop,
        ])
        .setup(|_, api| {
            match api.register_android_plugin("ai.cottage.app.tts", "AndroidTtsPlugin") {
                Ok(plugin) => mobile::install(plugin),
                Err(error) => log::warn!("Android TTS plugin unavailable: {error}"),
            }
            Ok(())
        });
    builder.build()
}
#[cfg(target_os = "android")]
pub use mobile::{speak, status, stop};
