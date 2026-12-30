//! Saves one export through the Android document picker.
//!
//! The renderer supplies a file name and the bytes; the Kotlin plugin presents
//! the Storage Access Framework picker and resolves `true` only after the write
//! succeeds. A dismissed picker is `false` (cancelled), and every failure is a
//! stable code, never a path or the picked URI.
//!
//! The timeout is terminal: when it expires this command cancels the request on
//! the native side before returning, so a pick that arrives later resolves
//! without writing.

use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

use crate::export_save::{check_file_name, MAX_EXPORT_BYTES};

/// The picker waits for a human: no shorter bound than the iOS share sheet.
const SAVE_TIMEOUT: Duration = Duration::from_secs(5 * 60);

/// Request ids only have to distinguish concurrent saves in this process.
static NEXT_REQUEST: AtomicU64 = AtomicU64::new(1);

/// Saves one export file. `Ok(true)` means the bytes are at the destination;
/// `false` means the user dismissed the picker.
#[tauri::command]
pub async fn save_export(
    window: tauri::WebviewWindow,
    file_name: String,
    contents: String,
) -> Result<bool, String> {
    if window.label() != "main" {
        return Err("write-failed".into());
    }
    check_file_name(&file_name)?;
    if contents.trim().is_empty() {
        return Err("empty".into());
    }
    if contents.len() > MAX_EXPORT_BYTES {
        return Err("too-large".into());
    }

    let request_id = NEXT_REQUEST.fetch_add(1, Ordering::Relaxed);
    match tokio::time::timeout(
        SAVE_TIMEOUT,
        tauri_plugin_android_save::save(request_id, &file_name, &contents),
    )
    .await
    {
        Ok(result) => result,
        Err(_) => {
            tauri_plugin_android_save::cancel(request_id).await;
            Err("save-unknown".into())
        }
    }
}
