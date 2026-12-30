use serde::de::DeserializeOwned;
use serde::Serialize;
use tauri::{
    AppHandle, Runtime,
    plugin::{PluginApi, PluginHandle},
};

use crate::native_commands::{PAUSE, RESUME, START, STATUS, STOP};
use crate::Result;

/// The platform plugin, reached through the Android bridge.
pub struct PhoneCall<R: Runtime>(PluginHandle<R>);

/// What the platform answers when a call is asked to start.
///
/// The bridge deserializes this reply, so its shape has to name what Kotlin
/// resolves: `started`, and the refusal `code` when it is false. Declaring the
/// call as unit here failed with `invalid type: map, expected unit` on a
/// `{ "started": true }` reply, after the foreground service had already opened
/// its recorder — so every call start rejected, closed the service, and the
/// surface reported a refusal the reader could not act on.
#[derive(Debug, Clone, Serialize, serde::Deserialize)]
pub struct StartResponse {
    /// Whether the service took the call. False means it asked for something
    /// first (the notification permission) and refused this press.
    #[serde(default)]
    pub started: bool,
    /// Why it refused, when `started` is false.
    #[serde(default)]
    pub code: Option<String>,
}

/// What the platform says about its ability to hold a call.
#[derive(Debug, Clone, Serialize, serde::Deserialize)]
pub struct StatusResponse {
    /// Whether microphone access is granted; a call that cannot open says so
    /// before the surface offers it.
    pub available: bool,
    /// Whether a call is already holding the microphone.
    pub running: bool,
    /// Whether the call's notification can be shown. The notification is the
    /// call's only Mute and Hang up while the app is backgrounded, so a surface
    /// that would offer a call without it asks this first.
    #[serde(default, rename = "canNotify")]
    pub can_notify: bool,
}

#[cfg(target_os = "android")]
pub fn init<R: Runtime, C: DeserializeOwned>(
    _app: &AppHandle<R>,
    api: PluginApi<R, C>,
) -> Result<PhoneCall<R>> {
    Ok(PhoneCall(
        api.register_android_plugin("ai.cottage.app.phonecall", "PhoneCallPlugin")?,
    ))
}

impl<R: Runtime> PhoneCall<R> {
    pub async fn status(&self) -> Result<StatusResponse> {
        self.0
            .run_mobile_plugin_async(STATUS, serde_json::json!({}))
            .await
            .map_err(Into::into)
    }

    /// Opens the foreground service and the one capture the call keeps.
    pub async fn start(&self) -> Result<StartResponse> {
        self.0
            .run_mobile_plugin_async(START, serde_json::json!({}))
            .await
            .map_err(Into::into)
    }

    /// Ends the call: recorder released, notification gone.
    pub async fn stop(&self) -> Result<()> {
        self.0
            .run_mobile_plugin_async(STOP, serde_json::json!({}))
            .await
            .map_err(Into::into)
    }

    /// The privacy pause. The service stays, the microphone is closed.
    pub async fn pause(&self) -> Result<()> {
        self.0
            .run_mobile_plugin_async(PAUSE, serde_json::json!({}))
            .await
            .map_err(Into::into)
    }

    /// Clears the pause on the same call.
    pub async fn resume(&self) -> Result<()> {
        self.0
            .run_mobile_plugin_async(RESUME, serde_json::json!({}))
            .await
            .map_err(Into::into)
    }
}

#[tauri::command]
pub async fn status<R: Runtime>(app: AppHandle<R>) -> Result<StatusResponse> {
    crate::PhoneCallExt::phone_call(&app).status().await
}

#[tauri::command]
pub async fn start<R: Runtime>(app: AppHandle<R>) -> Result<StartResponse> {
    crate::PhoneCallExt::phone_call(&app).start().await
}

#[tauri::command]
pub async fn stop<R: Runtime>(app: AppHandle<R>) -> Result<()> {
    crate::PhoneCallExt::phone_call(&app).stop().await
}

#[tauri::command]
pub async fn pause<R: Runtime>(app: AppHandle<R>) -> Result<()> {
    crate::PhoneCallExt::phone_call(&app).pause().await
}

#[tauri::command]
pub async fn resume<R: Runtime>(app: AppHandle<R>) -> Result<()> {
    crate::PhoneCallExt::phone_call(&app).resume().await
}
