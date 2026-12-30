//! Plaintext exports from the settings surface.
//!
//! The renderer supplies the file name and the bytes; the user chooses where
//! they go in a native save dialog. Nothing here accepts a path, so a renderer
//! cannot aim the write at an arbitrary location. The file is written the same
//! way the recovery-key save writes it: a private temporary file, an atomic
//! rename, and no following of an existing symlink.

use std::{io::Write, path::Path};

#[cfg(desktop)]
use tauri_plugin_dialog::DialogExt;

#[cfg(desktop)]
static SAVE_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

/// An export is a transcript. 32 MiB is far past any realistic conversation
/// and still small enough to write in one blocking pass.
pub(crate) const MAX_EXPORT_BYTES: usize = 32 * 1024 * 1024;

/// The save dialog shows this, so it must stay a filename, not a path.
const MAX_NAME_BYTES: usize = 160;

/// The three shapes the surface can produce. Anything else is refused before
/// the dialog opens, so the extension always matches the contents. `.txt` is
/// scoped to the fixed recovery-key name; an arbitrary text export is not a
/// supported shape.
const RECOVERY_KEY_FILE_NAME: &str = "cottage-recovery-key.txt";

fn allowed_extension(name: &str) -> Option<&'static str> {
    let lower = name.to_ascii_lowercase();
    if lower.ends_with(".md") {
        Some("Markdown")
    } else if lower.ends_with(".json") {
        Some("JSON")
    } else if lower == RECOVERY_KEY_FILE_NAME {
        Some("Plain text")
    } else {
        None
    }
}

pub(crate) fn check_file_name(name: &str) -> Result<&'static str, String> {
    if name.is_empty()
        || name.len() > MAX_NAME_BYTES
        || !name
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.'))
    {
        return Err("invalid-name".into());
    }
    allowed_extension(name).ok_or_else(|| "invalid-name".to_string())
}

/// Android saves through the document picker, so the atomic file helper is not
/// called there; the desktop dialog and the iOS share write through it.
#[cfg_attr(target_os = "android", allow(dead_code))]
pub(crate) fn write_export(path: &Path, content: &str) -> Result<(), String> {
    if !path.is_absolute() {
        return Err("write-failed".into());
    }
    let name = path
        .file_name()
        .and_then(|value| value.to_str())
        .ok_or_else(|| "invalid-name".to_string())?;
    allowed_extension(name).ok_or_else(|| "invalid-name".to_string())?;
    match std::fs::symlink_metadata(path) {
        Ok(metadata) if !metadata.file_type().is_file() => return Err("write-failed".into()),
        Err(error) if error.kind() != std::io::ErrorKind::NotFound => {
            return Err("write-failed".into());
        }
        _ => {}
    }
    let parent = path.parent().ok_or_else(|| "write-failed".to_string())?;
    // A private temporary file (0600 on Unix), then an atomic replacement, so a
    // partial write never leaves a readable half transcript on disk.
    let mut file =
        tempfile::NamedTempFile::new_in(parent).map_err(|_| "write-failed".to_string())?;
    file.write_all(content.as_bytes())
        .map_err(|_| "write-failed".to_string())?;
    file.as_file()
        .sync_all()
        .map_err(|_| "write-failed".to_string())?;
    file.persist(path).map_err(|_| "write-failed".to_string())?;
    Ok(())
}

/// Saves one export file. `Ok(true)` means the bytes are on disk; `Ok(false)`
/// means the user dismissed the dialog and nothing was written. Every failure
/// is a stable code, never a path or a filename.
#[cfg(desktop)]
#[tauri::command]
pub async fn save_export(
    window: tauri::WebviewWindow,
    file_name: String,
    contents: String,
) -> Result<bool, String> {
    if window.label() != "main" {
        return Err("write-failed".into());
    }
    let filter = check_file_name(&file_name)?;
    if contents.trim().is_empty() {
        return Err("empty".into());
    }
    if contents.len() > MAX_EXPORT_BYTES {
        return Err("too-large".into());
    }
    let extension = file_name
        .rsplit('.')
        .next()
        .unwrap_or("txt")
        .to_ascii_lowercase();

    let _guard = SAVE_LOCK
        .try_lock()
        .map_err(|_| "dialog-open".to_string())?;
    let (sender, receiver) = tokio::sync::oneshot::channel();
    window
        .dialog()
        .file()
        .set_parent(&window)
        .set_title("Export from Cottage")
        .set_file_name(&file_name)
        .add_filter(filter, &[extension.as_str()])
        .save_file(move |path| {
            let _ = sender.send(path);
        });
    let Some(path) = receiver.await.map_err(|_| "write-failed".to_string())? else {
        return Ok(false);
    };
    let path = path.into_path().map_err(|_| "write-failed".to_string())?;
    tauri::async_runtime::spawn_blocking(move || write_export(&path, &contents))
        .await
        .map_err(|_| "write-failed".to_string())??;
    Ok(true)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_accepts_a_plain_export_name_with_a_known_extension() {
        assert_eq!(
            check_file_name("cottage-export-2026-12-01.json").unwrap(),
            "JSON"
        );
        assert_eq!(
            check_file_name("cottage-pilot-terms-2026-12-01.md").unwrap(),
            "Markdown"
        );
        assert_eq!(
            check_file_name("cottage-recovery-key.txt").unwrap(),
            "Plain text"
        );

        for name in [
            "",
            "../escape.json",
            "dir/file.json",
            "dir\\file.json",
            "name.txt",
            "other-recovery-key.txt",
            "name.json.exe",
            "name\nline.json",
            "name.json\0",
            "é.json",
            &format!("{}.json", "a".repeat(MAX_NAME_BYTES)),
        ] {
            assert!(check_file_name(name).is_err(), "{name:?} should be refused");
        }
    }

    #[test]
    fn writes_the_recovery_key_text_file_end_to_end() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("cottage-recovery-key.txt");
        let contents = "Cottage recovery key\n\nABCD EFGH IJKL MNOP\n";

        write_export(&path, contents).unwrap();

        assert_eq!(std::fs::read_to_string(&path).unwrap(), contents);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(
                std::fs::metadata(&path).unwrap().permissions().mode() & 0o777,
                0o600
            );
        }
    }

    #[test]
    fn writes_the_whole_file_and_replaces_an_existing_one() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("cottage-export-2026-12-01.json");
        std::fs::write(&path, "old content").unwrap();

        write_export(&path, "{\"schemaVersion\":1}\n").unwrap();

        assert_eq!(
            std::fs::read_to_string(&path).unwrap(),
            "{\"schemaVersion\":1}\n"
        );
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(
                std::fs::metadata(&path).unwrap().permissions().mode() & 0o777,
                0o600
            );
        }
    }

    #[test]
    fn refuses_a_directory_a_missing_parent_and_a_foreign_extension() {
        let directory = tempfile::tempdir().unwrap();

        assert!(write_export(directory.path(), "text").is_err());
        assert!(write_export(&directory.path().join("missing/file.json"), "text").is_err());
        assert!(write_export(&directory.path().join("file.sh"), "text").is_err());
        assert!(write_export(Path::new("relative.json"), "text").is_err());
    }

    #[cfg(unix)]
    #[test]
    fn refuses_a_symlink_without_touching_its_target() {
        let directory = tempfile::tempdir().unwrap();
        let target = directory.path().join("target.json");
        let link = directory.path().join("link.json");
        std::fs::write(&target, "unchanged").unwrap();
        std::os::unix::fs::symlink(&target, &link).unwrap();

        assert!(write_export(&link, "new").is_err());
        assert_eq!(std::fs::read_to_string(&target).unwrap(), "unchanged");
    }
}
