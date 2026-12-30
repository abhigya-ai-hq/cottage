//! Rust handle to the Swift speech engine.
//!
//! The command resolves when the Swift side resolves it: after the delegate
//! reports the last utterance finished, or when a stop cuts the reply.

use tauri::{
    plugin::{mobile::PluginInvokeError, PluginApi, PluginHandle},
    Runtime,
};

use crate::SpeechAvailability;

pub struct Speech<R: Runtime>(PluginHandle<R>);

#[cfg(target_os = "ios")]
tauri::ios_plugin_binding!(init_plugin_ios_speech);

#[cfg(target_os = "ios")]
pub fn init<R: Runtime, C: serde::de::DeserializeOwned>(
    _app: &tauri::AppHandle<R>,
    api: PluginApi<R, C>,
) -> Result<Speech<R>, PluginInvokeError> {
    Ok(Speech(api.register_ios_plugin(init_plugin_ios_speech)?))
}

/// Maps a native rejection to a stable reason, never to engine text.
fn reason_of(error: PluginInvokeError) -> String {
    match error {
        PluginInvokeError::InvokeRejected(response) => match response.code.as_deref() {
            // No installed voice, so speaking would need a download.
            Some("speech-no-voice") => "no-local-voice".to_string(),
            Some(code) if code.starts_with("speech-") => code.to_string(),
            _ => "speech-failed".to_string(),
        },
        _ => "speech-failed".to_string(),
    }
}

impl<R: Runtime> Speech<R> {
    /// Whether the device lists an installed voice, and why not when it does not.
    pub async fn available(&self) -> Result<SpeechAvailability, String> {
        self.0
            .run_mobile_plugin_async::<SpeechAvailability>("speechAvailable", serde_json::json!({}))
            .await
            .map_err(reason_of)
    }

    /// Speaks the segments in order; resolves on the last one or on a stop.
    pub async fn speak(&self, segments: Vec<String>) -> Result<(), String> {
        self.0
            .run_mobile_plugin_async::<()>(
                "speechSpeak",
                serde_json::json!({ "segments": segments }),
            )
            .await
            .map_err(reason_of)
    }

    /// Stops now; the pending speak resolves as stopped, not as a failure.
    pub async fn stop(&self) -> Result<(), String> {
        self.0
            .run_mobile_plugin_async::<()>("speechStop", serde_json::json!({}))
            .await
            .map_err(reason_of)
    }
}
