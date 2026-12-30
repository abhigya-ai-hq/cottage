//! The phone's device actions, offered to the agent as Pi tools.
//!
//! The webview owns the manifest (`src/ports/deviceActionTools.ts`): one entry
//! per action with the words a person would use and the parameters the native
//! side reads. This module validates that manifest, builds one Pi tool per
//! entry, and forwards a call to the device-action plugin. It defines no action
//! of its own, so the manifest and the plugin's `KNOWN_ACTIONS` stay the only
//! contract.
//!
//! Every tool is gated by `policy::ToolGate`, which always asks the person
//! first; nothing here can run a device action without that answer.
//!
//! A desktop build accepts no manifest at all, so it gains no tools.
//!
//! The browser and the desktop binary compile the validation and tool-building
//! halves without ever calling them: only the phone registers the tools, and
//! `prepare` is the one entry every target needs. The rules stay in one place so
//! the host tests exercise exactly what the phone runs.
#![allow(dead_code)]

use std::collections::HashSet;
use std::fmt;
use std::sync::Arc;

use async_trait::async_trait;
use pi_agent_core::{AgentToolResult, FnTool, ToolInvocation};
use pi_ai::Tool;
use pi_coding_agent::extensions::{Extension, ExtensionApi, ToolPrompt};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

use crate::agent::error;
use crate::agent::events::{cap_text, MAX_TOOL_OUTPUT_CHARS};
use crate::agent::policy::{DeviceToolPolicy, ToolApproval, BASE_ALLOWED_TOOLS};

/// The most tools one manifest may carry. The current list has 21.
pub const MAX_TOOLS: usize = 32;
/// The most parameters one tool may carry. The current maximum is 6.
pub const MAX_PARAMETERS: usize = 16;
/// The longest tool or parameter name. Pi sends it to the model as-is.
pub const MAX_NAME_CHARS: usize = 64;
/// The longest label or description one entry may carry.
pub const MAX_TEXT_CHARS: usize = 1_000;

/// The actions that run without asking. Every other known action asks.
///
/// The list is the native floor: a manifest may make one of these stricter, but
/// it can never make an asking action silent. Keep it in step with the
/// `approval` field in `src/ports/deviceActionTools.ts`.
pub const SILENT_ACTIONS: [&str; 15] = [
    "alarm_set",
    "timer_start",
    "call_place",
    "message_compose",
    "email_compose",
    "navigate",
    "share_text",
    "clipboard_write",
    "flashlight_set",
    "volume_set",
    "brightness_set",
    "device_status",
    "time_now",
    "note_save",
    "note_list",
];

/// The approval an action needs whatever a manifest says.
pub fn minimum_approval(action: &str) -> ToolApproval {
    if SILENT_ACTIONS.contains(&action) {
        ToolApproval::Silent
    } else {
        ToolApproval::Ask
    }
}

/// What the model is told about an action that asks.
pub const CONFIRMATION_GUIDELINE: &str =
    "The person is asked once before this action runs, and may allow it on this device.";

/// What the model is told about an action that does not ask.
pub const SILENT_GUIDELINE: &str =
    "This action runs without a confirmation prompt. Call it only for what the person asked for.";

/// The parameter kinds the manifest may use.
const PARAMETER_TYPES: [&str; 5] = ["string", "number", "boolean", "strings", "numbers"];

/// One tool's parameter, as the webview sends it.
#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DeviceToolParameter {
    pub name: String,
    #[serde(rename = "type")]
    pub kind: String,
    #[serde(default)]
    pub required: bool,
    pub description: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub values: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub minimum: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub maximum: Option<f64>,
}

/// One device action, as the webview sends it.
#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DeviceToolSpec {
    /// The plugin's action name, and the Pi tool name.
    pub id: String,
    /// The confirmation sheet's button.
    pub label: String,
    /// What the model reads in the tool list.
    pub description: String,
    /// Whether the gate asks first. A missing value is the safe answer.
    #[serde(default)]
    pub approval: ToolApproval,
    #[serde(default)]
    pub parameters: Vec<DeviceToolParameter>,
}

/// Why a manifest was refused. Every variant maps to one fixed rejection, so a
/// caller never learns which entry failed from the error copy.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ManifestError {
    TooManyTools,
    EmptyId,
    InvalidId,
    UnknownAction,
    DuplicateId,
    FileToolCollision,
    InvalidText,
    WeakApproval,
    TooManyParameters,
    EmptyParameterName,
    InvalidParameterName,
    DuplicateParameterName,
    UnknownParameterType,
    InvalidParameterDescription,
    InvalidParameterValues,
    InvalidParameterRange,
}

impl fmt::Display for ManifestError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        let reason = match self {
            Self::TooManyTools => "too many tools",
            Self::EmptyId => "an empty id",
            Self::InvalidId => "an id that is not a tool name",
            Self::UnknownAction => "an action the plugin does not know",
            Self::DuplicateId => "a duplicate id",
            Self::FileToolCollision => "an id that collides with a file tool",
            Self::InvalidText => "an empty or oversized label or description",
            Self::WeakApproval => "an approval weaker than the action needs",
            Self::TooManyParameters => "too many parameters",
            Self::EmptyParameterName => "an empty parameter name",
            Self::InvalidParameterName => "a parameter name that is not an argument name",
            Self::DuplicateParameterName => "a duplicate parameter name",
            Self::UnknownParameterType => "an unknown parameter type",
            Self::InvalidParameterDescription => "an empty or oversized parameter description",
            Self::InvalidParameterValues => "invalid enumerated values",
            Self::InvalidParameterRange => "an invalid numeric range",
        };
        write!(formatter, "device tool manifest refused: {reason}")
    }
}

/// Where one call goes. Production forwards to the device-action plugin; tests
/// answer with a value or a failure code, so no phone is needed.
#[async_trait]
pub trait DeviceInvoker: Send + Sync {
    async fn invoke(&self, action: &str, args: Value) -> Result<Value, DeviceInvokeError>;
}

/// A plugin rejection, reduced to its code. The plugin's message never leaves
/// this module: it can name a platform detail the agent must not repeat.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DeviceInvokeError {
    pub code: String,
}

/// The plugin's success answer, rendered for the model and bounded.
pub fn success_text(label: &str, value: &Value) -> String {
    let rendered = match value {
        Value::Null => "done.".to_string(),
        other => serde_json::to_string_pretty(other).unwrap_or_else(|_| "done.".to_string()),
    };
    cap_text(&format!("{label}: {rendered}"), MAX_TOOL_OUTPUT_CHARS).0
}

/// The code the model sees: one of the five the contract defines, or `failed`.
pub fn normalize_code(code: &str) -> &'static str {
    match code {
        "unavailable" => "unavailable",
        "permission-denied" => "permission-denied",
        "invalid" => "invalid",
        "cancelled" => "cancelled",
        _ => "failed",
    }
}

/// Fixed copy for a code. The model may repeat this; it never carries a
/// platform error, a path, or a vendor message.
pub fn safe_message(code: &str) -> &'static str {
    match normalize_code(code) {
        "unavailable" => "This phone cannot do that action.",
        "permission-denied" => "The person did not grant the permission this action needs.",
        "invalid" => "The action arguments were not valid.",
        "cancelled" => "The person dismissed the screen this action opened.",
        _ => "The phone could not complete this action.",
    }
}

/// What a failed device tool returns. Pi turns the display text into the tool
/// error the model reads.
#[derive(Debug)]
pub struct DeviceToolFailure {
    action: String,
    code: &'static str,
    message: &'static str,
}

impl DeviceToolFailure {
    pub fn new(action: &str, code: &str) -> Self {
        let code = normalize_code(code);
        Self {
            action: action.to_string(),
            code,
            message: safe_message(code),
        }
    }
}

impl fmt::Display for DeviceToolFailure {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(
            formatter,
            "{} failed ({}). {}",
            self.action, self.code, self.message
        )
    }
}

impl std::error::Error for DeviceToolFailure {}

/// The JSON Schema the model is given for one tool.
pub fn parameters_schema(spec: &DeviceToolSpec) -> Value {
    let mut properties = Map::new();
    let mut required = Vec::new();
    for parameter in &spec.parameters {
        let mut property = Map::new();
        property.insert(
            "description".to_string(),
            Value::from(parameter.description.clone()),
        );
        match parameter.kind.as_str() {
            "number" => {
                property.insert("type".to_string(), Value::from("number"));
                insert_range(&mut property, parameter);
            }
            "numbers" => {
                property.insert("type".to_string(), Value::from("array"));
                let mut items = Map::new();
                items.insert("type".to_string(), Value::from("number"));
                insert_range(&mut items, parameter);
                property.insert("items".to_string(), Value::Object(items));
            }
            "boolean" => {
                property.insert("type".to_string(), Value::from("boolean"));
            }
            "strings" => {
                property.insert("type".to_string(), Value::from("array"));
                property.insert("items".to_string(), serde_json::json!({ "type": "string" }));
            }
            _ => {
                property.insert("type".to_string(), Value::from("string"));
            }
        }
        if let Some(values) = &parameter.values {
            property.insert("enum".to_string(), serde_json::json!(values));
        }
        properties.insert(parameter.name.clone(), Value::Object(property));
        if parameter.required {
            required.push(Value::from(parameter.name.clone()));
        }
    }

    serde_json::json!({
        "type": "object",
        "properties": properties,
        "required": required,
    })
}

fn insert_range(property: &mut Map<String, Value>, parameter: &DeviceToolParameter) {
    if let Some(minimum) = parameter.minimum {
        property.insert("minimum".to_string(), serde_json::json!(minimum));
    }
    if let Some(maximum) = parameter.maximum {
        property.insert("maximum".to_string(), serde_json::json!(maximum));
    }
}

/// A validated manifest and where its calls go.
pub struct DeviceToolSet {
    specs: Vec<DeviceToolSpec>,
    invoker: Arc<dyn DeviceInvoker>,
}

impl DeviceToolSet {
    /// Validate a manifest and keep it. An empty manifest is valid: it yields a
    /// set with no tools.
    pub fn new(
        manifest: Vec<DeviceToolSpec>,
        invoker: Arc<dyn DeviceInvoker>,
    ) -> Result<Self, ManifestError> {
        Ok(Self {
            specs: validate(manifest)?,
            invoker,
        })
    }

    pub fn is_empty(&self) -> bool {
        self.specs.is_empty()
    }

    /// The tool names, in manifest order.
    pub fn names(&self) -> Vec<String> {
        self.specs.iter().map(|spec| spec.id.clone()).collect()
    }

    /// What the gate needs to confirm each tool.
    pub fn policies(&self) -> Vec<DeviceToolPolicy> {
        self.specs
            .iter()
            .map(|spec| DeviceToolPolicy {
                name: spec.id.clone(),
                label: spec.label.clone(),
                approval: spec.approval,
                keys: spec
                    .parameters
                    .iter()
                    .filter(|parameter| parameter.required)
                    .map(|parameter| parameter.name.clone())
                    .collect(),
            })
            .collect()
    }

    /// The extension that registers one Pi tool per spec.
    pub fn extension(self: &Arc<Self>) -> Arc<dyn Extension> {
        Arc::new(DeviceToolExtension { set: self.clone() })
    }
}

/// Validate a manifest without building tools, so a start fails before any
/// session, directory or pin exists.
///
/// A device tool may not shadow a tool the session owns, and every built-in
/// shell name is reserved unconditionally: a manifest must never claim `bash`
/// or `powershell`, whatever the session flag says. Otherwise a manifest could
/// register `bash` and take the call the gate blocks.
pub fn validate(manifest: Vec<DeviceToolSpec>) -> Result<Vec<DeviceToolSpec>, ManifestError> {
    if manifest.len() > MAX_TOOLS {
        return Err(ManifestError::TooManyTools);
    }

    let mut seen = HashSet::new();
    for spec in &manifest {
        if collides_with_a_tool(&spec.id) {
            return Err(ManifestError::FileToolCollision);
        }
        validate_spec(spec)?;
        if !seen.insert(spec.id.as_str()) {
            return Err(ManifestError::DuplicateId);
        }
    }

    Ok(manifest)
}

/// True when a manifest id names a tool the session itself owns.
fn collides_with_a_tool(id: &str) -> bool {
    BASE_ALLOWED_TOOLS.contains(&id) || matches!(id, "bash" | "powershell")
}

fn validate_spec(spec: &DeviceToolSpec) -> Result<(), ManifestError> {
    if spec.id.is_empty() {
        return Err(ManifestError::EmptyId);
    }
    if spec.id.len() > MAX_NAME_CHARS || !is_tool_id(&spec.id) {
        return Err(ManifestError::InvalidId);
    }
    if !tauri_plugin_device_actions::is_known_action(&spec.id) {
        return Err(ManifestError::UnknownAction);
    }
    if spec.approval < minimum_approval(&spec.id) {
        return Err(ManifestError::WeakApproval);
    }
    if !is_text(&spec.label) || !is_text(&spec.description) {
        return Err(ManifestError::InvalidText);
    }
    if spec.parameters.len() > MAX_PARAMETERS {
        return Err(ManifestError::TooManyParameters);
    }

    let mut seen = HashSet::new();
    for parameter in &spec.parameters {
        validate_parameter(parameter)?;
        if !seen.insert(parameter.name.as_str()) {
            return Err(ManifestError::DuplicateParameterName);
        }
    }
    Ok(())
}

fn validate_parameter(parameter: &DeviceToolParameter) -> Result<(), ManifestError> {
    if parameter.name.is_empty() {
        return Err(ManifestError::EmptyParameterName);
    }
    if parameter.name.len() > MAX_NAME_CHARS || !is_argument_name(&parameter.name) {
        return Err(ManifestError::InvalidParameterName);
    }
    if !PARAMETER_TYPES.contains(&parameter.kind.as_str()) {
        return Err(ManifestError::UnknownParameterType);
    }
    if parameter.description.trim().is_empty()
        || parameter.description.chars().count() > MAX_TEXT_CHARS
    {
        return Err(ManifestError::InvalidParameterDescription);
    }

    match parameter.kind.as_str() {
        "string" => {
            if parameter.minimum.is_some() || parameter.maximum.is_some() {
                return Err(ManifestError::InvalidParameterRange);
            }
            if let Some(values) = &parameter.values {
                if values.is_empty()
                    || values.len() > MAX_PARAMETERS
                    || values.iter().any(|value| {
                        value.trim().is_empty() || value.chars().count() > MAX_NAME_CHARS
                    })
                {
                    return Err(ManifestError::InvalidParameterValues);
                }
                let mut seen = HashSet::new();
                if !values.iter().all(|value| seen.insert(value.as_str())) {
                    return Err(ManifestError::InvalidParameterValues);
                }
            }
        }
        "number" | "numbers" => {
            if parameter.values.is_some() {
                return Err(ManifestError::InvalidParameterValues);
            }
            if let (Some(minimum), Some(maximum)) = (parameter.minimum, parameter.maximum) {
                if minimum > maximum {
                    return Err(ManifestError::InvalidParameterRange);
                }
            }
        }
        _ => {
            if parameter.values.is_some()
                || parameter.minimum.is_some()
                || parameter.maximum.is_some()
            {
                return Err(ManifestError::InvalidParameterRange);
            }
        }
    }

    Ok(())
}

fn is_text(value: &str) -> bool {
    !value.trim().is_empty() && value.chars().count() <= MAX_TEXT_CHARS
}

/// A tool id: a lowercase letter, then lowercase letters, digits, `_`. The
/// plugin's action names are snake_case, and an id reaches the model as the
/// tool name.
fn is_tool_id(value: &str) -> bool {
    let mut bytes = value.bytes();
    match bytes.next() {
        Some(first) if first.is_ascii_lowercase() => {}
        _ => return false,
    }
    bytes.all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'_')
}

/// An argument name: a letter, then letters, digits, `_`. Argument names are
/// camelCase (`allDay`, `remindAt`), which a tool id may not be.
fn is_argument_name(value: &str) -> bool {
    let mut bytes = value.bytes();
    match bytes.next() {
        Some(first) if first.is_ascii_alphabetic() => {}
        _ => return false,
    }
    bytes.all(|byte| byte.is_ascii_alphanumeric() || byte == b'_')
}

/// The extension that registers every manifest tool.
struct DeviceToolExtension {
    set: Arc<DeviceToolSet>,
}

impl Extension for DeviceToolExtension {
    fn name(&self) -> &str {
        "cottage-device-tools"
    }

    fn register(&self, api: &mut ExtensionApi<'_>) {
        for spec in &self.set.specs {
            let declaration = Tool::new(
                spec.id.clone(),
                spec.description.clone(),
                parameters_schema(spec),
            );
            let action = spec.id.clone();
            let label = spec.label.clone();
            let guideline = match spec.approval {
                ToolApproval::Silent => SILENT_GUIDELINE,
                ToolApproval::Ask => CONFIRMATION_GUIDELINE,
            };
            let invoker = self.set.invoker.clone();
            let tool = FnTool::new(declaration, move |invocation: ToolInvocation| {
                let action = action.clone();
                let label = label.clone();
                let invoker = invoker.clone();
                async move {
                    match invoker.invoke(&action, invocation.args).await {
                        Ok(value) => Ok(AgentToolResult::text(success_text(&label, &value))),
                        Err(error) => Err(Box::new(DeviceToolFailure::new(&action, &error.code))
                            as pi_agent_core::ToolError),
                    }
                }
            })
            .sequential()
            .shared();

            api.register_tool(
                tool,
                ToolPrompt {
                    snippet: None,
                    guidelines: vec![guideline.to_string()],
                },
                true,
            );
        }
    }
}

/// The set a start should register: none for an absent or empty manifest, and
/// none off the phone. A non-empty manifest on a platform without the plugin is
/// refused, so a desktop build never gains a device tool.
pub fn prepare(
    app: &tauri::AppHandle,
    manifest: Option<Vec<DeviceToolSpec>>,
) -> Result<Option<Arc<DeviceToolSet>>, String> {
    prepare_for(cfg!(mobile), manifest, || production_invoker(app))
}

/// The platform decision, split from the app handle so host tests can exercise
/// both answers. The invoker is built only when the tools are actually made.
pub fn prepare_for(
    platform_supports_devices: bool,
    manifest: Option<Vec<DeviceToolSpec>>,
    invoker: impl FnOnce() -> Arc<dyn DeviceInvoker>,
) -> Result<Option<Arc<DeviceToolSet>>, String> {
    let Some(manifest) = manifest else {
        return Ok(None);
    };
    if manifest.is_empty() {
        return Ok(None);
    }
    if !platform_supports_devices {
        return Err(error::CODE_INVALID_INPUT.to_string());
    }

    let set = DeviceToolSet::new(manifest, invoker())
        .map_err(|_| error::CODE_INVALID_INPUT.to_string())?;
    Ok(Some(Arc::new(set)))
}

#[cfg(mobile)]
fn production_invoker(app: &tauri::AppHandle) -> Arc<dyn DeviceInvoker> {
    Arc::new(AppDeviceInvoker::new(app.clone()))
}

/// A desktop build never calls this: `prepare_for` refuses a manifest first.
#[cfg(not(mobile))]
fn production_invoker(_app: &tauri::AppHandle) -> Arc<dyn DeviceInvoker> {
    Arc::new(UnavailableInvoker)
}

#[cfg(not(mobile))]
struct UnavailableInvoker;

#[cfg(not(mobile))]
#[async_trait]
impl DeviceInvoker for UnavailableInvoker {
    async fn invoke(&self, _action: &str, _args: Value) -> Result<Value, DeviceInvokeError> {
        Err(DeviceInvokeError {
            code: "unavailable".to_string(),
        })
    }
}

/// The production invoker: one plugin call, code only.
#[cfg(mobile)]
pub struct AppDeviceInvoker {
    app: tauri::AppHandle,
}

#[cfg(mobile)]
impl AppDeviceInvoker {
    pub fn new(app: tauri::AppHandle) -> Self {
        Self { app }
    }
}

#[cfg(mobile)]
#[async_trait]
impl DeviceInvoker for AppDeviceInvoker {
    async fn invoke(&self, action: &str, args: Value) -> Result<Value, DeviceInvokeError> {
        use tauri_plugin_device_actions::DeviceActionsExt;

        self.app
            .device_actions()
            .invoke(action, args)
            .await
            .map_err(|error| DeviceInvokeError { code: error.code })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::agent::tests::FakeDeviceInvoker;
    use serde_json::json;
    use std::sync::atomic::{AtomicBool, Ordering};

    fn spec(value: Value) -> DeviceToolSpec {
        serde_json::from_value(value).expect("the fixture is a device tool spec")
    }

    fn flashlight() -> DeviceToolSpec {
        spec(json!({
            "id": "flashlight_set",
            "label": "Turn the torch on or off",
            "description": "Switch the phone's torch.",
            "parameters": [{
                "name": "on",
                "type": "boolean",
                "required": true,
                "description": "True turns it on."
            }]
        }))
    }

    fn alarm() -> DeviceToolSpec {
        spec(json!({
            "id": "alarm_set",
            "label": "Set an alarm",
            "description": "Set an alarm at a time of day.",
            "parameters": [
                {
                    "name": "hour",
                    "type": "number",
                    "required": true,
                    "description": "Hour, 0 to 23.",
                    "minimum": 0,
                    "maximum": 23
                },
                { "name": "label", "type": "string", "description": "What it is for." },
                { "name": "days", "type": "numbers", "description": "Weekdays.", "minimum": 1, "maximum": 7 }
            ]
        }))
    }

    fn set(manifest: Vec<DeviceToolSpec>) -> Result<DeviceToolSet, ManifestError> {
        DeviceToolSet::new(manifest, FakeDeviceInvoker::new(Ok(json!({}))))
    }

    fn refusal(manifest: Vec<DeviceToolSpec>) -> ManifestError {
        match set(manifest) {
            Ok(_) => panic!("the manifest must be refused"),
            Err(error) => error,
        }
    }

    /// The committed fixture is the same list the webview ships. If the real
    /// manifest gains a shape the validator refuses, this test fails here
    /// rather than on a phone at start.
    #[test]
    fn the_committed_manifest_fixture_is_accepted() {
        let manifest: Vec<DeviceToolSpec> =
            serde_json::from_str(include_str!("../../../src/ports/fixtures/deviceTools.json"))
                .expect("the fixture has the manifest shape");

        assert_eq!(manifest.len(), 21);
        for spec in &manifest {
            assert!(
                tauri_plugin_device_actions::is_known_action(&spec.id),
                "{} is not a plugin action",
                spec.id
            );
        }

        let set = set(manifest).expect("the validator accepts the real manifest");
        assert_eq!(set.names().len(), 21);
        for spec in &set.specs {
            let schema = parameters_schema(spec);
            assert_eq!(
                schema["properties"]
                    .as_object()
                    .map(|properties| properties.len()),
                Some(spec.parameters.len()),
                "{}",
                spec.id
            );
        }
    }

    #[test]
    fn a_desktop_build_refuses_a_non_empty_manifest_without_building_the_invoker() {
        let built = Arc::new(AtomicBool::new(false));
        let called = built.clone();
        let invoker = FakeDeviceInvoker::new(Ok(json!({})));

        let result = prepare_for(false, Some(vec![flashlight()]), move || {
            called.store(true, Ordering::SeqCst);
            invoker
        });

        match result {
            Err(error) => assert_eq!(error, error::CODE_INVALID_INPUT),
            Ok(_) => panic!("desktop must refuse a non-empty manifest"),
        }
        assert!(
            !built.load(Ordering::SeqCst),
            "a refused manifest builds no invoker"
        );
    }

    #[test]
    fn an_absent_or_empty_manifest_registers_nothing_on_any_platform() {
        for platform_supports_devices in [false, true] {
            for manifest in [None, Some(Vec::new())] {
                let invoker = FakeDeviceInvoker::new(Ok(json!({})));
                let result = prepare_for(platform_supports_devices, manifest, move || invoker);
                assert!(
                    matches!(result, Ok(None)),
                    "platform {platform_supports_devices} with no tools"
                );
            }
        }
    }

    #[test]
    fn a_phone_build_builds_the_set_from_the_manifest() {
        let invoker = FakeDeviceInvoker::new(Ok(json!({ "on": true })));
        let result = prepare_for(true, Some(vec![flashlight()]), move || invoker)
            .expect("a phone accepts the manifest")
            .expect("the set is built");
        assert_eq!(result.names(), ["flashlight_set"]);
        assert_eq!(result.policies().len(), 1);
    }

    #[test]
    fn a_phone_refuses_a_malformed_manifest_with_the_same_fixed_code() {
        let mut unknown = flashlight();
        unknown.id = "launch_rocket".to_string();
        let invoker = FakeDeviceInvoker::new(Ok(json!({})));
        match prepare_for(true, Some(vec![unknown]), move || invoker) {
            Err(error) => assert_eq!(error, error::CODE_INVALID_INPUT),
            Ok(_) => panic!("the manifest must be refused"),
        }
    }

    #[test]
    fn the_manifest_is_validated_against_the_plugin_actions() {
        let set = set(vec![alarm(), flashlight()]).expect("the manifest is valid");
        assert_eq!(set.names(), ["alarm_set", "flashlight_set"]);
        assert!(!set.is_empty());
    }

    #[test]
    fn an_unknown_action_is_refused() {
        let mut unknown = flashlight();
        unknown.id = "launch_rocket".to_string();
        assert_eq!(refusal(vec![unknown]), ManifestError::UnknownAction);
    }

    #[test]
    fn the_native_floor_keeps_the_private_actions_asking() {
        for action in SILENT_ACTIONS {
            assert_eq!(minimum_approval(action), ToolApproval::Silent, "{action}");
        }
        for action in [
            "contact_find",
            "calendar_create",
            "calendar_agenda",
            "clipboard_read",
            "location_current",
            "payment_upi",
        ] {
            assert_eq!(minimum_approval(action), ToolApproval::Ask, "{action}");
        }
        // A new plugin action is private until it is listed as silent.
        assert_eq!(minimum_approval("future_action"), ToolApproval::Ask);
    }

    #[test]
    fn a_manifest_cannot_make_an_asking_action_silent() {
        let mut private = flashlight();
        private.id = "contact_find".to_string();
        private.approval = ToolApproval::Silent;
        assert_eq!(refusal(vec![private]), ManifestError::WeakApproval);

        // A stricter answer than the floor is accepted: an alarm may ask.
        let mut stricter = alarm();
        stricter.approval = ToolApproval::Ask;
        assert_eq!(set(vec![stricter]).expect("valid").names(), ["alarm_set"]);
    }

    #[test]
    fn a_duplicate_id_is_refused() {
        assert_eq!(
            refusal(vec![flashlight(), flashlight()]),
            ManifestError::DuplicateId
        );
    }

    #[test]
    fn a_file_tool_id_is_refused() {
        for id in [
            "read",
            "write",
            "edit",
            "grep",
            "find",
            "ls",
            "bash",
            "powershell",
        ] {
            let mut collision = flashlight();
            collision.id = id.to_string();
            assert_eq!(
                refusal(vec![collision]),
                ManifestError::FileToolCollision,
                "{id}"
            );
        }
    }

    #[test]
    fn a_builtin_shell_name_is_always_reserved() {
        // A device manifest may never claim the built-in shell name, whatever
        // the session flag says: the reservation is the same in every session,
        // not a second predicate that can disagree with the gate.
        for id in ["bash", "powershell"] {
            let mut shell = flashlight();
            shell.id = id.to_string();
            assert_eq!(
                validate(vec![shell]),
                Err(ManifestError::FileToolCollision),
                "{id}"
            );
        }
    }

    #[test]
    fn a_camel_case_argument_name_is_accepted() {
        let note = spec(json!({
            "id": "note_save",
            "label": "Save a note",
            "description": "Keep a short note.",
            "parameters": [
                { "name": "text", "type": "string", "required": true, "description": "The note." },
                { "name": "remindAt", "type": "string", "description": "When to be reminded." }
            ]
        }));
        assert_eq!(set(vec![note]).expect("valid").names(), ["note_save"]);
    }

    #[test]
    fn an_uppercase_tool_id_is_refused() {
        for id in ["Flashlight_set", "FLASHLIGHT_SET", "FlashlightSet"] {
            let mut uppercase = flashlight();
            uppercase.id = id.to_string();
            assert_eq!(refusal(vec![uppercase]), ManifestError::InvalidId, "{id}");
        }
    }

    #[test]
    fn the_tool_and_parameter_caps_are_enforced() {
        let mut tools = Vec::new();
        for _ in 0..=MAX_TOOLS {
            tools.push(flashlight());
        }
        assert_eq!(refusal(tools), ManifestError::TooManyTools);

        let parameters: Vec<Value> = (0..=MAX_PARAMETERS)
            .map(|index| {
                json!({
                    "name": format!("p{index}"),
                    "type": "string",
                    "description": "A parameter."
                })
            })
            .collect();
        let crowded = spec(json!({
            "id": "device_status",
            "label": "Check the device",
            "description": "Read the device state.",
            "parameters": parameters
        }));
        assert_eq!(refusal(vec![crowded]), ManifestError::TooManyParameters);
    }

    #[test]
    fn an_empty_manifest_registers_no_tools() {
        let set = set(Vec::new()).expect("nothing to refuse");
        assert!(set.is_empty());
        assert!(set.names().is_empty());
        assert!(set.policies().is_empty());
    }

    #[test]
    fn malformed_parameters_are_refused() {
        let cases: [(Value, ManifestError); 7] = [
            (
                json!([{ "name": "on", "type": "colour", "description": "Booleans only." }]),
                ManifestError::UnknownParameterType,
            ),
            (
                json!([
                    { "name": "on", "type": "boolean", "description": "One." },
                    { "name": "on", "type": "boolean", "description": "Two." }
                ]),
                ManifestError::DuplicateParameterName,
            ),
            (
                json!([{ "name": "", "type": "boolean", "description": "Nameless." }]),
                ManifestError::EmptyParameterName,
            ),
            (
                json!([{ "name": "On Value", "type": "boolean", "description": "Not an argument." }]),
                ManifestError::InvalidParameterName,
            ),
            (
                json!([{ "name": "on", "type": "boolean", "description": " " }]),
                ManifestError::InvalidParameterDescription,
            ),
            (
                json!([{
                    "name": "percent", "type": "number", "description": "Volume.",
                    "minimum": 100, "maximum": 0
                }]),
                ManifestError::InvalidParameterRange,
            ),
            (
                json!([{ "name": "channel", "type": "string", "description": "Where.", "values": [] }]),
                ManifestError::InvalidParameterValues,
            ),
        ];

        for (parameters, expected) in cases {
            let broken = spec(json!({
                "id": "device_status",
                "label": "Check the device",
                "description": "Read the device state.",
                "parameters": parameters
            }));
            assert_eq!(refusal(vec![broken]), expected, "{parameters}");
        }
    }

    #[test]
    fn a_bad_entry_shape_is_refused() {
        let parsed: Result<DeviceToolSpec, _> = serde_json::from_value(json!({
            "id": "device_status",
            "label": "Check the device",
            "description": "Read the device state.",
            "parameters": [{ "name": "x", "type": "string", "description": "d", "extra": true }]
        }));
        assert!(parsed.is_err(), "an unknown parameter key is refused");
    }

    #[test]
    fn a_schema_names_only_the_parameters_the_manifest_declares() {
        let schema = parameters_schema(&alarm());
        assert_eq!(schema["type"], json!("object"));
        assert_eq!(schema["required"], json!(["hour"]));
        assert_eq!(schema["properties"]["hour"]["type"], json!("number"));
        assert_eq!(schema["properties"]["hour"]["minimum"], json!(0.0));
        assert_eq!(
            schema["properties"]["days"]["items"]["type"],
            json!("number")
        );
        assert_eq!(schema["properties"]["days"]["items"]["maximum"], json!(7.0));
        assert_eq!(schema["properties"]["label"]["type"], json!("string"));
    }

    #[test]
    fn a_policy_names_the_action_and_its_required_arguments() {
        let policies = set(vec![alarm()]).expect("valid").policies();
        assert_eq!(policies.len(), 1);
        assert_eq!(policies[0].name, "alarm_set");
        assert_eq!(policies[0].keys, ["hour"]);
    }

    #[test]
    fn every_plugin_code_maps_to_fixed_copy_and_an_unknown_one_fails() {
        for code in ["unavailable", "permission-denied", "invalid", "cancelled"] {
            assert_eq!(normalize_code(code), code);
            assert_eq!(
                DeviceToolFailure::new("alarm_set", code).to_string(),
                format!("alarm_set failed ({code}). {}", safe_message(code))
            );
        }
        assert_eq!(normalize_code("platform-explosion"), "failed");
        assert_eq!(
            DeviceToolFailure::new("alarm_set", "platform-explosion").to_string(),
            format!("alarm_set failed (failed). {}", safe_message("failed"))
        );
        for message in [
            safe_message("unavailable"),
            safe_message("permission-denied"),
            safe_message("invalid"),
            safe_message("cancelled"),
            safe_message("failed"),
        ] {
            assert!(!message.contains("android"), "{message}");
            assert!(!message.contains("ios"), "{message}");
        }
    }

    #[test]
    fn a_success_answer_is_readable_and_bounded() {
        assert_eq!(
            success_text("Check the device", &json!({ "battery": 80 })),
            "Check the device: {\n  \"battery\": 80\n}"
        );
        assert_eq!(
            success_text("Start a timer", &Value::Null),
            "Start a timer: done."
        );

        let huge = json!({ "text": "x".repeat(MAX_TOOL_OUTPUT_CHARS * 2) });
        let rendered = success_text("Read the clipboard", &huge);
        assert!(rendered.chars().count() <= MAX_TOOL_OUTPUT_CHARS + 32);
        assert!(rendered.contains("truncated"));
    }
}
