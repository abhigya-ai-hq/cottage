use crate::{DeviceActionsExt, Result, models::is_known_action};
use serde_json::Value;
use tauri::{AppHandle, Runtime, command};

/// One command for every device action.
///
/// A single entry point is deliberate: the action name and its payload are
/// already a structured pair (the planner produces exactly this shape), and one
/// command keeps the permission surface to one capability row instead of
/// twenty.
#[command]
pub async fn device_action<R: Runtime>(
    app: AppHandle<R>,
    action: String,
    args: Option<Value>,
) -> Result<Value> {
    if !is_known_action(&action) {
        return Err(crate::Error::new("invalid", "Unknown device action."));
    }
    app.device_actions()
        .invoke(&action, args.unwrap_or(Value::Null))
        .await
}
