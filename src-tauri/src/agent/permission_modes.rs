//! The approval mode saved per conversation.
//!
//! A mode is an approval policy, not a sandbox setting: every mode keeps the
//! OS sandbox, the workspace boundary, and the deny rules. The file is
//! `agent-permission-modes.json` in the agent data directory:
//!
//! ```json
//! {
//!   "version": 1,
//!   "modes": [
//!     { "conversationId": "abc", "mode": "auto" }
//!   ]
//! }
//! ```
//!
//! Entries are ordered oldest to newest so the bounded list can trim the
//! oldest conversation first. A missing, corrupt, future-version, or symlinked
//! file reads as no entries: every conversation then defaults to Ask.

use std::io::Write as _;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

use cottage_security::PermissionMode;
use serde::{Deserialize, Serialize};

/// The file name under the app data directory.
pub const MODES_FILE: &str = "agent-permission-modes.json";

/// How many conversations keep a saved mode. Past the cap the oldest entry is
/// dropped; that conversation falls back to Ask.
pub const MAX_PERMISSION_MODES: usize = 256;

/// The only file layout this build writes.
const VERSION: u32 = 1;

/// The fixed user-facing save failure. It never names a path.
pub const SAVE_FAILURE: &str = "Permission mode could not be saved.";

/// The fixed user-facing refusal for an unknown mode name.
pub const INVALID_MODE: &str = "That permission mode is not valid.";

/// Distinguishes one save's temporary file from another's in the same process.
static NEXT_TEMPORARY: AtomicU64 = AtomicU64::new(1);

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ModeEntry {
    conversation_id: String,
    mode: PermissionMode,
}

/// The whole file.
#[derive(Debug, Deserialize, Serialize)]
struct ModesFile {
    version: u32,
    modes: Vec<ModeEntry>,
}

/// Every conversation's saved mode, oldest entry first.
#[derive(Debug, Clone, Default)]
pub struct PermissionModes {
    entries: Vec<ModeEntry>,
}

impl PermissionModes {
    /// Read the file, treating every failure as no saved modes (Ask).
    pub fn load(path: &Path) -> Self {
        let metadata = match std::fs::symlink_metadata(path) {
            Ok(metadata) => metadata,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Self::default(),
            Err(_) => {
                log::warn!("Ignoring an unreadable agent permission mode file");
                return Self::default();
            }
        };
        if metadata.file_type().is_symlink() {
            log::warn!("The agent permission mode file is a symlink; ignoring it");
            return Self::default();
        }
        if !metadata.file_type().is_file() {
            log::warn!("The agent permission mode path is not a file; ignoring it");
            return Self::default();
        }
        let bytes = match std::fs::read(path) {
            Ok(bytes) => bytes,
            Err(_) => {
                log::warn!("Ignoring an unreadable agent permission mode file");
                return Self::default();
            }
        };
        match serde_json::from_slice::<ModesFile>(&bytes) {
            Ok(file) if file.version == VERSION => Self::from_entries(file.modes),
            Ok(file) => {
                log::warn!(
                    "The agent permission mode file has an unknown version {}; ignoring it",
                    file.version
                );
                Self::default()
            }
            Err(_) => {
                log::warn!("Ignoring an unreadable agent permission mode file");
                Self::default()
            }
        }
    }

    /// Keep the most recent entries within the cap, dropping empty ids.
    fn from_entries(entries: Vec<ModeEntry>) -> Self {
        let mut modes = Self::default();
        for entry in entries {
            if entry.conversation_id.is_empty() || entry.conversation_id.len() > 128 {
                continue;
            }
            modes.set(&entry.conversation_id, entry.mode);
        }
        modes
    }

    /// Write the whole map atomically and privately (0600).
    ///
    /// A symlink at the target is refused rather than replaced. The bytes go
    /// to a fresh sibling file created with `O_EXCL` and mode `0600`, are
    /// flushed, and are renamed over the target. A failure removes the temp
    /// file and leaves the previous file in place.
    pub fn save(&self, path: &Path) -> std::io::Result<()> {
        if let Ok(metadata) = std::fs::symlink_metadata(path) {
            if metadata.file_type().is_symlink() {
                log::warn!("Refusing to save the agent permission mode file over a symlink");
                return Err(std::io::Error::new(
                    std::io::ErrorKind::InvalidInput,
                    "permission mode file is a symlink",
                ));
            }
            if !metadata.file_type().is_file() {
                return Err(std::io::Error::new(
                    std::io::ErrorKind::InvalidInput,
                    "permission mode path is not a file",
                ));
            }
        }
        let parent = path.parent().ok_or_else(|| {
            std::io::Error::new(
                std::io::ErrorKind::InvalidInput,
                "permission mode file has no directory",
            )
        })?;
        std::fs::create_dir_all(parent)?;
        let body = serde_json::to_vec_pretty(&ModesFile {
            version: VERSION,
            modes: self.entries.clone(),
        })
        .map_err(|_| std::io::Error::new(std::io::ErrorKind::InvalidData, "modes"))?;
        let mut body = body;
        body.push(b'\n');

        let temporary = temporary_path(path)?;
        if let Err(error) =
            write_private(&temporary, &body).and_then(|()| std::fs::rename(&temporary, path))
        {
            let _ = std::fs::remove_file(&temporary);
            return Err(error);
        }
        if sync_directory(parent).is_err() {
            log::warn!("Could not make the agent permission mode file durable");
        }
        Ok(())
    }

    /// The saved mode for one conversation; Ask when there is none.
    pub fn get(&self, conversation_id: &str) -> PermissionMode {
        self.entries
            .iter()
            .find(|entry| entry.conversation_id == conversation_id)
            .map(|entry| entry.mode)
            .unwrap_or(PermissionMode::Ask)
    }

    /// Remember one conversation's mode, moving it to the newest position and
    /// trimming the oldest entry past the cap.
    pub fn set(&mut self, conversation_id: &str, mode: PermissionMode) {
        self.entries
            .retain(|entry| entry.conversation_id != conversation_id);
        self.entries.push(ModeEntry {
            conversation_id: conversation_id.to_string(),
            mode,
        });
        while self.entries.len() > MAX_PERMISSION_MODES {
            self.entries.remove(0);
        }
    }
}

#[cfg(unix)]
fn write_private(path: &Path, body: &[u8]) -> std::io::Result<()> {
    use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
    let mut file = std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(path)?;
    file.set_permissions(std::fs::Permissions::from_mode(0o600))?;
    file.write_all(body)?;
    file.sync_all()
}

#[cfg(not(unix))]
fn write_private(path: &Path, body: &[u8]) -> std::io::Result<()> {
    let mut file = std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(path)?;
    file.write_all(body)?;
    file.sync_all()
}

/// A sibling of the file with a name no other save in this process uses.
fn temporary_path(path: &Path) -> std::io::Result<PathBuf> {
    let name = path
        .file_name()
        .and_then(|name| name.to_str())
        .ok_or_else(|| {
            std::io::Error::new(std::io::ErrorKind::InvalidInput, "modes file has no name")
        })?;
    let unique = NEXT_TEMPORARY.fetch_add(1, Ordering::Relaxed);
    Ok(path.with_file_name(format!("{name}.{}.{unique}.tmp", std::process::id())))
}

#[cfg(unix)]
fn sync_directory(parent: &Path) -> std::io::Result<()> {
    std::fs::File::open(parent)?.sync_all()
}

#[cfg(not(unix))]
fn sync_directory(_parent: &Path) -> std::io::Result<()> {
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn store() -> (tempfile::TempDir, PathBuf) {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(MODES_FILE);
        (dir, path)
    }

    #[test]
    fn a_missing_file_defaults_every_conversation_to_ask() {
        let (_dir, path) = store();
        let modes = PermissionModes::load(&path);
        assert_eq!(modes.get("anything"), PermissionMode::Ask);
        assert_eq!(PermissionMode::default(), PermissionMode::Ask);
    }

    #[test]
    fn corrupt_and_future_files_load_as_ask_and_stay_rewritable() {
        let (_dir, path) = store();
        for body in [
            &b"{not json"[..],
            &br#"{"version":2,"modes":[{"conversationId":"a","mode":"full"}]}"#[..],
            &br#"{"version":1,"modes":[{"conversationId":"a","mode":"turbo"}]}"#[..],
            &br#"{"version":1,"modes":"nope"}"#[..],
        ] {
            std::fs::write(&path, body).unwrap();
            assert_eq!(
                PermissionModes::load(&path).get("a"),
                PermissionMode::Ask,
                "{body:?}"
            );
        }
        let mut modes = PermissionModes::load(&path);
        modes.set("a", PermissionMode::Full);
        modes.save(&path).unwrap();
        assert_eq!(PermissionModes::load(&path).get("a"), PermissionMode::Full);
    }

    #[test]
    fn a_saved_mode_round_trips_privately_and_atomically() {
        let (dir, path) = store();
        let mut modes = PermissionModes::default();
        modes.set("conv-1", PermissionMode::Auto);
        modes.set("conv-2", PermissionMode::Full);
        modes.save(&path).unwrap();

        let value: serde_json::Value =
            serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
        assert_eq!(value["version"], serde_json::json!(1));
        assert_eq!(
            value["modes"],
            serde_json::json!([
                { "conversationId": "conv-1", "mode": "auto" },
                { "conversationId": "conv-2", "mode": "full" }
            ])
        );
        assert_eq!(
            value.as_object().unwrap().len(),
            2,
            "version and modes only"
        );

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(&path).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o600);
        }
        let names: Vec<String> = std::fs::read_dir(dir.path())
            .unwrap()
            .map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned())
            .collect();
        assert_eq!(names, vec![MODES_FILE.to_string()], "no temp file is left");

        let reloaded = PermissionModes::load(&path);
        assert_eq!(reloaded.get("conv-1"), PermissionMode::Auto);
        assert_eq!(reloaded.get("conv-2"), PermissionMode::Full);
        assert_eq!(reloaded.get("conv-3"), PermissionMode::Ask);

        modes.set("conv-1", PermissionMode::Ask);
        modes.save(&path).unwrap();
        let reloaded = PermissionModes::load(&path);
        assert_eq!(reloaded.get("conv-1"), PermissionMode::Ask);
        assert_eq!(reloaded.get("conv-2"), PermissionMode::Full);
    }

    #[cfg(unix)]
    #[test]
    fn a_symlink_is_refused_for_both_load_and_save() {
        let (dir, path) = store();
        let target = dir.path().join("elsewhere.json");
        std::fs::write(
            &target,
            r#"{"version":1,"modes":[{"conversationId":"a","mode":"full"}]}"#,
        )
        .unwrap();
        std::os::unix::fs::symlink(&target, &path).unwrap();

        assert_eq!(
            PermissionModes::load(&path).get("a"),
            PermissionMode::Ask,
            "a symlink cannot set a mode"
        );

        let mut modes = PermissionModes::default();
        modes.set("a", PermissionMode::Auto);
        assert!(
            modes.save(&path).is_err(),
            "a save never writes through a symlink"
        );
        assert!(path.symlink_metadata().unwrap().file_type().is_symlink());
        let target_body = std::fs::read_to_string(&target).unwrap();
        assert!(target_body.contains("\"full\""), "the target is untouched");
    }

    #[test]
    fn the_cap_keeps_the_newest_entries_and_trims_the_oldest() {
        let mut modes = PermissionModes::default();
        for index in 0..MAX_PERMISSION_MODES {
            modes.set(&format!("conv-{index:03}"), PermissionMode::Auto);
        }
        assert_eq!(modes.get("conv-000"), PermissionMode::Auto);

        modes.set("conv-new", PermissionMode::Full);
        assert_eq!(modes.get("conv-000"), PermissionMode::Ask, "oldest trimmed");
        assert_eq!(modes.get("conv-001"), PermissionMode::Auto);
        assert_eq!(modes.get("conv-new"), PermissionMode::Full);

        // Updating an existing entry moves it to newest without changing size.
        let before = modes.clone();
        modes.set("conv-001", PermissionMode::Full);
        assert_eq!(modes.get("conv-001"), PermissionMode::Full);
        assert_eq!(modes.get("conv-002"), PermissionMode::Auto);
        assert_eq!(before.get("conv-002"), PermissionMode::Auto);
    }
}
