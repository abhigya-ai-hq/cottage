use crate::Result;
use serde::de::DeserializeOwned;
use serde_json::Value;
use tauri::{
    AppHandle, Runtime,
    plugin::{PluginApi, PluginHandle},
};

/// The registered native plugin.
///
/// `dispatch` is the one native method. The payload is `{ action, args }`, and
/// the native side answers with the action's result object, so adding an action
/// never changes this file.
pub struct DeviceActions<R: Runtime>(PluginHandle<R>);

#[cfg(target_os = "ios")]
tauri::ios_plugin_binding!(init_plugin_device_actions);

#[cfg(target_os = "ios")]
pub fn init<R: Runtime, C: DeserializeOwned>(
    _app: &AppHandle<R>,
    api: PluginApi<R, C>,
) -> Result<DeviceActions<R>> {
    Ok(DeviceActions(
        api.register_ios_plugin(init_plugin_device_actions)?,
    ))
}

#[cfg(target_os = "android")]
pub fn init<R: Runtime, C: DeserializeOwned>(
    _app: &AppHandle<R>,
    api: PluginApi<R, C>,
) -> Result<DeviceActions<R>> {
    Ok(DeviceActions(api.register_android_plugin(
        "ai.cottage.app.actions",
        "DeviceActionsPlugin",
    )?))
}

impl<R: Runtime> DeviceActions<R> {
    pub async fn invoke(&self, action: &str, args: Value) -> Result<Value> {
        self.0
            .run_mobile_plugin_async(
                "dispatch",
                serde_json::json!({ "action": action, "args": args }),
            )
            .await
            .map_err(Into::into)
    }

    /// Native identity read, separate from the agent-visible `device_action`
    /// dispatch so the tool capability surface stays unchanged.
    pub async fn identity(&self) -> Result<Value> {
        self.0
            .run_mobile_plugin_async("deviceIdentity", serde_json::json!({}))
            .await
            .map_err(Into::into)
    }
}
