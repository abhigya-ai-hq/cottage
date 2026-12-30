use crate::{native_commands, Result, StatusResponse, TranscriptResponse};
use serde::de::DeserializeOwned;
use tauri::{
    AppHandle, Runtime,
    plugin::{PluginApi, PluginHandle},
};

pub struct Dictation<R: Runtime>(PluginHandle<R>);

#[cfg(target_os = "ios")]
tauri::ios_plugin_binding!(init_plugin_dictation);

#[cfg(target_os = "ios")]
pub fn init<R: Runtime, C: DeserializeOwned>(
    _app: &AppHandle<R>,
    api: PluginApi<R, C>,
) -> Result<Dictation<R>> {
    Ok(Dictation(api.register_ios_plugin(init_plugin_dictation)?))
}

#[cfg(target_os = "android")]
pub fn init<R: Runtime, C: DeserializeOwned>(
    _app: &AppHandle<R>,
    api: PluginApi<R, C>,
) -> Result<Dictation<R>> {
    Ok(Dictation(
        api.register_android_plugin("ai.cottage.app.dictation", "DictationPlugin")?,
    ))
}

impl<R: Runtime> Dictation<R> {
    pub async fn status(&self) -> Result<StatusResponse> {
        self.0
            .run_mobile_plugin_async(native_commands::STATUS, serde_json::json!({}))
            .await
            .map_err(Into::into)
    }

    pub async fn start(&self) -> Result<()> {
        self.0
            .run_mobile_plugin_async(native_commands::START, serde_json::json!({}))
            .await
            .map_err(Into::into)
    }

    pub async fn stop(&self) -> Result<TranscriptResponse> {
        self.0
            .run_mobile_plugin_async(native_commands::STOP, serde_json::json!({}))
            .await
            .map_err(Into::into)
    }

    pub async fn cancel(&self) -> Result<()> {
        self.0
            .run_mobile_plugin_async(native_commands::CANCEL, serde_json::json!({}))
            .await
            .map_err(Into::into)
    }

    /// Opens a streaming session. Words arrive on `dictation://transcript`
    /// until the session ends. `talk_over` asks the Android plugin for its
    /// echo-cancelled, gated capture over a playing reply; the flag is carried
    /// through to Kotlin instead of being dropped at this bridge.
    pub async fn stream_start(&self, talk_over: bool) -> Result<()> {
        let payload = if talk_over {
            serde_json::json!({ "talkOver": true })
        } else {
            serde_json::json!({})
        };
        self.0
            .run_mobile_plugin_async(native_commands::STREAM_START, payload)
            .await
            .map_err(Into::into)
    }

    /// Ends the session and returns the settled transcript.
    pub async fn stream_stop(&self) -> Result<String> {
        self.0
            .run_mobile_plugin_async(native_commands::STREAM_STOP, serde_json::json!({}))
            .await
            .map_err(Into::into)
    }

    /// Drops the session without keeping anything it heard.
    pub async fn stream_cancel(&self) -> Result<()> {
        self.0
            .run_mobile_plugin_async(native_commands::STREAM_CANCEL, serde_json::json!({}))
            .await
            .map_err(Into::into)
    }
}
