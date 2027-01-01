//! Local-only device identity: a human-readable model name and a raw OS machine
//! id.
//!
//! The frontend calls this once on native startup. The raw id never leaves the
//! process unhashed: it is used as HMAC input with an account-scoped key and is
//! never written to Evolu, logs, or the UI. Every read is best-effort and
//! local-only; failures return empty fields so startup keeps working.

use serde::Serialize;

/// Bound on the returned model label so it fits the device schema and UI.
pub const MAX_MODEL_CHARS: usize = 100;
/// Bound on the raw OS machine id before the frontend derives an opaque id.
pub const MAX_MACHINE_ID_CHARS: usize = 128;

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DeviceIdentity {
    pub model: Option<String>,
    pub machine_id: Option<String>,
}

impl DeviceIdentity {
    fn new(model: Option<String>, machine_id: Option<String>) -> Self {
        Self { model, machine_id }
    }
}

fn truncate_chars(value: &str, max: usize) -> String {
    if value.chars().count() <= max {
        return value.to_string();
    }
    value.chars().take(max).collect()
}

/// Trims and bounds a model name. Placeholder firmware strings such as
/// `Unknown` are never presented as a model.
pub fn sanitize_model(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    if trimmed.chars().any(is_unsafe_model_char) {
        return None;
    }
    let lowered = trimmed.to_ascii_lowercase();
    if matches!(
        lowered.as_str(),
        "unknown"
            | "none"
            | "n/a"
            | "default string"
            | "system product name"
            | "to be filled by o.e.m."
            | "not specified"
            | "not applicable"
            | "not available"
    ) {
        return None;
    }
    let bounded = truncate_chars(trimmed, MAX_MODEL_CHARS);
    let bounded = bounded.trim_end();
    if bounded.is_empty() {
        None
    } else {
        Some(bounded.to_string())
    }
}

/// Control, format, and line-separator code points are rejected from a device
/// label so it can never break the workspace JSON contract or render as
/// spoofed text. A rejected name falls back to the app's composite label.
fn is_unsafe_model_char(c: char) -> bool {
    c.is_control()
        || matches!(
            c,
            '\u{00AD}'
                | '\u{061C}'
                | '\u{06DD}'
                | '\u{070F}'
                | '\u{0890}'..='\u{0891}'
                | '\u{08E2}'
                | '\u{180E}'
                | '\u{200B}'..='\u{200F}'
                | '\u{2028}'..='\u{202E}'
                | '\u{2060}'..='\u{206F}'
                | '\u{FEFF}'
                | '\u{FFF9}'..='\u{FFFB}'
                | '\u{110BD}'
                | '\u{110CD}'
                | '\u{13430}'..='\u{1343F}'
                | '\u{1BCA0}'..='\u{1BCA3}'
                | '\u{1D173}'..='\u{1D17A}'
                | '\u{E0001}'
                | '\u{E0020}'..='\u{E007F}'
        )
}

/// Trims and bounds a raw OS machine id. It is opaque input, not a display
/// string: callers must hash it with the account secret before syncing.
pub fn sanitize_machine_id(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    let bounded = truncate_chars(trimmed, MAX_MACHINE_ID_CHARS);
    if bounded.is_empty() {
        None
    } else {
        Some(bounded)
    }
}

/// Pulls the human model name from `system_profiler SPHardwareDataType -json`.
pub fn parse_system_profiler_model(json: &str) -> Option<String> {
    let value: serde_json::Value = serde_json::from_str(json).ok()?;
    let entries = value.get("SPHardwareDataType")?.as_array()?;
    let entry = entries.first()?;
    let raw = entry
        .get("machine_name")
        .or_else(|| entry.get("model_name"))
        .or_else(|| entry.get("machine_model"))
        .and_then(|value| value.as_str())?;
    sanitize_model(raw)
}

/// Fallback machine id from the same `system_profiler` snapshot, used only
/// when `ioreg` cannot be read.
pub fn parse_system_profiler_uuid(json: &str) -> Option<String> {
    let value: serde_json::Value = serde_json::from_str(json).ok()?;
    let entries = value.get("SPHardwareDataType")?.as_array()?;
    let entry = entries.first()?;
    let raw = entry.get("platform_UUID")?.as_str()?;
    sanitize_machine_id(raw)
}

/// Reads a quoted or bare `key` value from one `ioreg` text line, e.g.
/// `"IOPlatformUUID" = "FIXTURE-UUID"`.
pub fn parse_ioreg_value(output: &str, key: &str) -> Option<String> {
    let needle = format!("\"{key}\" = ");
    for line in output.lines() {
        let Some((_, rest)) = line.split_once(&needle) else {
            continue;
        };
        let rest = rest.trim();
        let raw = if let Some(quoted) = rest.strip_prefix('"') {
            quoted.split('"').next().unwrap_or(quoted)
        } else {
            rest.split_whitespace().next().unwrap_or(rest)
        };
        return sanitize_machine_id(raw);
    }
    None
}

/// Reads a value from `reg query ... /v <name>` output, e.g.
/// `    MachineGuid    REG_SZ    FIXTURE-GUID`.
#[cfg(any(target_os = "windows", test))]
pub fn parse_reg_query_value(output: &str, value_name: &str) -> Option<String> {
    for line in output.lines() {
        let parts: Vec<&str> = line.split_whitespace().collect();
        if parts.first().copied() != Some(value_name) {
            continue;
        }
        let value_start = parts
            .iter()
            .position(|part| part.starts_with("REG_"))
            .map(|index| index + 1)
            .unwrap_or(1);
        if value_start >= parts.len() {
            continue;
        }
        let value = parts[value_start..].join(" ");
        if !value.trim().is_empty() {
            return Some(value.trim().to_string());
        }
    }
    None
}

#[cfg(any(mobile, test))]
pub fn identity_from_plugin_value(value: &serde_json::Value) -> DeviceIdentity {
    DeviceIdentity::new(
        value
            .get("model")
            .and_then(serde_json::Value::as_str)
            .and_then(sanitize_model),
        value
            .get("machineId")
            .and_then(serde_json::Value::as_str)
            .and_then(sanitize_machine_id),
    )
}

#[cfg(target_os = "macos")]
fn read_desktop_identity() -> DeviceIdentity {
    use std::process::Command;

    let hardware_json = Command::new("system_profiler")
        .args(["SPHardwareDataType", "-json"])
        .output()
        .ok()
        .filter(|output| output.status.success())
        .map(|output| String::from_utf8_lossy(&output.stdout).into_owned());

    let model = hardware_json
        .as_deref()
        .and_then(parse_system_profiler_model);

    let ioreg = Command::new("ioreg")
        .args(["-rd1", "-c", "IOPlatformExpertDevice"])
        .output()
        .ok()
        .filter(|output| output.status.success())
        .map(|output| String::from_utf8_lossy(&output.stdout).into_owned());

    let machine_id = ioreg
        .as_deref()
        .and_then(|output| parse_ioreg_value(output, "IOPlatformUUID"))
        .or_else(|| {
            hardware_json
                .as_deref()
                .and_then(parse_system_profiler_uuid)
        });

    DeviceIdentity::new(model, machine_id)
}

#[cfg(target_os = "windows")]
fn read_desktop_identity() -> DeviceIdentity {
    use std::process::Command;

    fn reg_value(key: &str, name: &str) -> Option<String> {
        let output = Command::new("reg")
            .args(["query", key, "/v", name])
            .output()
            .ok()
            .filter(|output| output.status.success())?;
        parse_reg_query_value(&String::from_utf8_lossy(&output.stdout), name)
    }

    let model = reg_value(
        r"HKLM\SYSTEM\CurrentControlSet\Control\SystemInformation",
        "SystemProductName",
    )
    .and_then(|value| sanitize_model(&value));
    let machine_id = reg_value(r"HKLM\SOFTWARE\Microsoft\Cryptography", "MachineGuid")
        .and_then(|value| sanitize_machine_id(&value));

    DeviceIdentity::new(model, machine_id)
}

#[cfg(target_os = "linux")]
fn read_desktop_identity() -> DeviceIdentity {
    use std::fs;

    fn read_trimmed(path: &str) -> Option<String> {
        fs::read_to_string(path).ok()
    }

    let model = read_trimmed("/sys/class/dmi/id/product_name")
        .as_deref()
        .and_then(sanitize_model);
    let machine_id = read_trimmed("/etc/machine-id")
        .as_deref()
        .and_then(sanitize_machine_id)
        .or_else(|| {
            read_trimmed("/var/lib/dbus/machine-id")
                .as_deref()
                .and_then(sanitize_machine_id)
        });

    DeviceIdentity::new(model, machine_id)
}

#[cfg(all(
    desktop,
    not(any(target_os = "macos", target_os = "windows", target_os = "linux"))
))]
fn read_desktop_identity() -> DeviceIdentity {
    DeviceIdentity::default()
}

#[cfg(mobile)]
async fn read_mobile_identity<R: tauri::Runtime>(app: &tauri::AppHandle<R>) -> DeviceIdentity {
    use tauri_plugin_device_actions::DeviceActionsExt;

    match app.device_actions().identity().await {
        Ok(value) => identity_from_plugin_value(&value),
        Err(_) => DeviceIdentity::default(),
    }
}

/// Returns this machine's local model name and raw machine id.
///
/// Best-effort: an OS read failure yields `{ model: null, machineId: null }`
/// instead of failing startup. The raw machine id is never logged here.
#[tauri::command]
pub async fn device_identity<R: tauri::Runtime>(app: tauri::AppHandle<R>) -> DeviceIdentity {
    #[cfg(mobile)]
    {
        read_mobile_identity(&app).await
    }
    #[cfg(desktop)]
    {
        let _ = app;
        tauri::async_runtime::spawn_blocking(read_desktop_identity)
            .await
            .unwrap_or_default()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sanitizes_and_bounds_model_names() {
        assert_eq!(
            sanitize_model("  MacBook Pro  "),
            Some("MacBook Pro".into())
        );
        assert_eq!(sanitize_model(""), None);
        assert_eq!(sanitize_model("   "), None);
        assert_eq!(sanitize_model("Unknown"), None);
        assert_eq!(sanitize_model(" unknown "), None);
        assert_eq!(sanitize_model("Not Specified"), None);
        assert_eq!(sanitize_model(" not applicable "), None);
        assert_eq!(sanitize_model("Not Available"), None);
        let long = "x".repeat(MAX_MODEL_CHARS + 20);
        assert_eq!(
            sanitize_model(&long).map(|value| value.chars().count()),
            Some(MAX_MODEL_CHARS)
        );
    }

    #[test]
    fn rejects_control_and_format_characters_in_model_names() {
        assert_eq!(sanitize_model("MacBook\nPro"), None);
        assert_eq!(sanitize_model("MacBook\tPro"), None);
        assert_eq!(sanitize_model("MacBook\u{202E}Pro"), None);
        assert_eq!(sanitize_model("MacBook\u{200B}Pro"), None);
        assert_eq!(sanitize_model("MacBook\u{2028}Pro"), None);
        assert_eq!(sanitize_model("MacBook Pro"), Some("MacBook Pro".into()));
    }

    #[test]
    fn sanitizes_trimmed_raw_machine_ids_without_logging_them() {
        assert_eq!(
            sanitize_machine_id("  FIXTURE-MACHINE-ID  "),
            Some("FIXTURE-MACHINE-ID".into())
        );
        assert_eq!(sanitize_machine_id(""), None);
        let long = "m".repeat(MAX_MACHINE_ID_CHARS + 20);
        assert_eq!(
            sanitize_machine_id(&long).map(|value| value.chars().count()),
            Some(MAX_MACHINE_ID_CHARS)
        );
    }

    #[test]
    fn parses_macos_hardware_json_and_ioreg_output() {
        let hardware = r#"{
            "SPHardwareDataType": [{
                "machine_name": " MacBook Pro ",
                "platform_UUID": "FIXTURE-PLATFORM-UUID"
            }]
        }"#;
        assert_eq!(
            parse_system_profiler_model(hardware),
            Some("MacBook Pro".into())
        );
        assert_eq!(
            parse_system_profiler_uuid(hardware),
            Some("FIXTURE-PLATFORM-UUID".into())
        );
        let ioreg = r#"
            "model" = <"Mac16,10">
            "IOPlatformUUID" = "FIXTURE-IO-PLATFORM-UUID"
        "#;
        assert_eq!(
            parse_ioreg_value(ioreg, "IOPlatformUUID"),
            Some("FIXTURE-IO-PLATFORM-UUID".into())
        );
        assert_eq!(parse_ioreg_value(ioreg, "Missing"), None);
        assert_eq!(parse_system_profiler_model("not json"), None);
    }

    #[test]
    fn parses_windows_registry_query_output() {
        let guid = "HKEY_LOCAL_MACHINE\\SOFTWARE\\Microsoft\\Cryptography\r\n    MachineGuid    REG_SZ    FIXTURE-GUID\r\n";
        assert_eq!(
            parse_reg_query_value(guid, "MachineGuid"),
            Some("FIXTURE-GUID".into())
        );
        let product = "HKEY_LOCAL_MACHINE\\SYSTEM\\CurrentControlSet\\Control\\SystemInformation\r\n    SystemProductName    REG_SZ    Surface Laptop Studio\r\n";
        assert_eq!(
            parse_reg_query_value(product, "SystemProductName"),
            Some("Surface Laptop Studio".into())
        );
        assert_eq!(parse_reg_query_value("", "MachineGuid"), None);
    }

    #[test]
    fn plugin_value_parsing_sanitizes_mobile_identity() {
        let value = serde_json::json!({
            "model": "  moto edge 60 pro ",
            "machineId": "  FIXTURE-ANDROID-ID  "
        });
        assert_eq!(
            identity_from_plugin_value(&value),
            DeviceIdentity::new(
                Some("moto edge 60 pro".into()),
                Some("FIXTURE-ANDROID-ID".into())
            )
        );
        assert_eq!(
            identity_from_plugin_value(&serde_json::json!({ "model": "Unknown" })),
            DeviceIdentity::default()
        );
        assert_eq!(
            identity_from_plugin_value(&serde_json::json!({ "model": null, "machineId": 3 })),
            DeviceIdentity::default()
        );
    }

    #[test]
    fn serializes_identity_as_camel_case_json() {
        let identity = DeviceIdentity::new(Some("MacBook Pro".into()), Some("raw".into()));
        let json = serde_json::to_value(identity).expect("identity serializes");
        assert_eq!(
            json,
            serde_json::json!({ "model": "MacBook Pro", "machineId": "raw" })
        );
    }
}
