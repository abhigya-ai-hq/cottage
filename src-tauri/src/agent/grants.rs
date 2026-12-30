//! The tools this device has allowed, for every conversation.
//!
//! A per-conversation grant dies with the chat, so a person who approves
//! `message_compose` is asked again in the next one. This file is the answer
//! that outlives the chat: one exact tool name per line, at the device level,
//! revocable from settings.
//!
//! The file is `agent-grants.json` in the agent data directory, written 0600:
//!
//! ```json
//! { "version": 1, "tools": ["message_compose"] }
//! ```
//!
//! A grant is one exact name. It never covers another tool, and the policy gate
//! still refuses a file write without workspace consent.

use std::collections::BTreeSet;
use std::io::Write as _;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

use serde::{Deserialize, Serialize};

/// The allow list's file name in the app data directory.
pub const GRANTS_FILE: &str = "agent-grants.json";

/// How many tool names one list remembers. A device manifest carries 21 tools,
/// so this is room for every surface several times over. Past it `grant`
/// refuses and the caller reports the list as full: dropping a name quietly
/// would leave the person asked again with no explanation.
pub const MAX_GRANTS: usize = 64;

/// The only file format this build writes.
const GRANTS_VERSION: u64 = 1;

/// Distinguishes one save's temporary file from another's in the same process.
static NEXT_TEMPORARY: AtomicU64 = AtomicU64::new(1);

/// The whole file.
#[derive(Debug, Deserialize, Serialize)]
struct GrantsFile {
    version: u64,
    tools: Vec<String>,
}

/// The tools this device allows, in name order.
#[derive(Debug, Default)]
pub struct DeviceGrants {
    tools: BTreeSet<String>,
}

impl DeviceGrants {
    /// Read the file, treating a missing or unreadable one as empty.
    ///
    /// A malformed file is a warning, not a failure: the list is a
    /// convenience, and losing it must not stop a session or a settings page.
    /// The warning is fixed copy and names no path.
    pub fn load(path: &Path) -> Self {
        let bytes = match std::fs::read(path) {
            Ok(bytes) => bytes,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Self::default(),
            Err(_) => {
                log::warn!("Ignoring an unreadable agent tool grant list");
                return Self::default();
            }
        };
        match serde_json::from_slice::<GrantsFile>(&bytes) {
            Ok(file) if file.version == GRANTS_VERSION => Self::from_names(file.tools),
            _ => {
                log::warn!("Ignoring an unreadable agent tool grant list");
                Self::default()
            }
        }
    }

    /// Write the whole list through a temporary file in the same directory, so
    /// a reader sees either the old file or the new one, never half of either.
    pub fn save(&self, path: &Path) -> std::io::Result<()> {
        let parent = path.parent().ok_or_else(|| {
            std::io::Error::new(
                std::io::ErrorKind::InvalidInput,
                "grant list has no directory",
            )
        })?;
        std::fs::create_dir_all(parent)?;
        let body = serde_json::to_vec(&GrantsFile {
            version: GRANTS_VERSION,
            tools: self.names(),
        })
        .map_err(|_| std::io::Error::new(std::io::ErrorKind::InvalidData, "grants"))?;
        replace(path, parent, &body, sync_directory)
    }

    /// True when this exact tool name is allowed on this device.
    pub fn allows(&self, tool: &str) -> bool {
        self.tools.contains(tool)
    }

    /// Allow one exact tool name, reporting whether the list accepted it.
    ///
    /// A name that is already allowed is a no-op that reports `true`, and an
    /// empty name is refused. At [`MAX_GRANTS`] a new name is refused rather
    /// than replacing one: the list is the person's answers, and a silent drop
    /// of an older one is a permission they never revoked.
    pub fn grant(&mut self, tool: &str) -> bool {
        if tool.is_empty() {
            return false;
        }
        if self.tools.contains(tool) {
            return true;
        }
        if self.tools.len() >= MAX_GRANTS {
            return false;
        }
        self.tools.insert(tool.to_string())
    }

    /// Drop one tool name, reporting whether it was there.
    pub fn revoke(&mut self, tool: &str) -> bool {
        self.tools.remove(tool)
    }

    /// Every allowed tool name, in name order.
    pub fn names(&self) -> Vec<String> {
        self.tools.iter().cloned().collect()
    }

    /// A file this build did not write, or one that grew by hand, keeps the
    /// names in the order it lists them until the cap is reached.
    fn from_names(names: Vec<String>) -> Self {
        let mut grants = Self::default();
        for name in names {
            if !grants.grant(&name) && !name.is_empty() {
                break;
            }
        }
        grants
    }
}

/// Put `body` in place at `path`, then make the directory entry durable with
/// `sync`.
///
/// A temporary sibling with a unique name means two saves cannot collide, and a
/// crash leaves a stray `.tmp` rather than a corrupt list. Only the write and
/// the rename decide whether the list is in place: once the rename succeeded the
/// list is there, so a failed directory sync is a warning, never a report that
/// an unwritten list was written. Split from [`DeviceGrants::save`] so a test
/// can fail the sync and still see the list it was given.
fn replace(
    path: &Path,
    parent: &Path,
    body: &[u8],
    sync: impl FnOnce(&Path) -> std::io::Result<()>,
) -> std::io::Result<()> {
    let temporary = temporary_path(path)?;
    if let Err(error) =
        write_private(&temporary, body).and_then(|()| std::fs::rename(&temporary, path))
    {
        let _ = std::fs::remove_file(&temporary);
        return Err(error);
    }
    if sync(parent).is_err() {
        log::warn!("Could not make the agent tool grant list durable");
    }
    Ok(())
}

#[cfg(unix)]
fn write_private(path: &Path, body: &[u8]) -> std::io::Result<()> {
    use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
    let mut file = std::fs::OpenOptions::new()
        .write(true)
        .create(true)
        .truncate(true)
        .mode(0o600)
        .open(path)?;
    // An existing temp file keeps the mode it was created with, so the mode is
    // applied after opening as well as at creation.
    file.set_permissions(std::fs::Permissions::from_mode(0o600))?;
    file.write_all(body)?;
    file.sync_all()
}

#[cfg(not(unix))]
fn write_private(path: &Path, body: &[u8]) -> std::io::Result<()> {
    let mut file = std::fs::OpenOptions::new()
        .write(true)
        .create(true)
        .truncate(true)
        .open(path)?;
    file.write_all(body)?;
    file.sync_all()
}

/// A sibling of the list with a name no other save in this process uses.
fn temporary_path(path: &Path) -> std::io::Result<PathBuf> {
    let name = path
        .file_name()
        .and_then(|name| name.to_str())
        .ok_or_else(|| {
            std::io::Error::new(std::io::ErrorKind::InvalidInput, "grant list has no name")
        })?;
    let unique = NEXT_TEMPORARY.fetch_add(1, Ordering::Relaxed);
    Ok(path.with_file_name(format!("{name}.{}.{unique}.tmp", std::process::id())))
}

/// Make a rename in `parent` durable. Windows cannot open a directory as a
/// file, so the rename's own flush is all it gets there.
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

    fn store() -> (tempfile::TempDir, std::path::PathBuf) {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(GRANTS_FILE);
        (dir, path)
    }

    #[test]
    fn a_granted_tool_is_allowed_and_survives_reload() {
        let (_dir, path) = store();
        let mut grants = DeviceGrants::load(&path);
        assert!(!grants.allows("message_compose"));

        grants.grant("message_compose");
        assert!(grants.allows("message_compose"));
        grants.save(&path).unwrap();

        // A second load over the same file stands in for a restarted app.
        let reloaded = DeviceGrants::load(&path);
        assert!(reloaded.allows("message_compose"));
        assert!(!reloaded.allows("payment_upi"));
    }

    #[test]
    fn a_saved_list_is_the_documented_shape_and_private() {
        let (dir, path) = store();
        let mut grants = DeviceGrants::default();
        grants.grant("payment_upi");
        grants.grant("call_place");
        grants.save(&path).unwrap();

        let body = std::fs::read(dir.path().join(GRANTS_FILE)).unwrap();
        let value: serde_json::Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(value["version"], serde_json::json!(1));
        assert_eq!(
            value["tools"],
            serde_json::json!(["call_place", "payment_upi"])
        );
        assert_eq!(
            value.as_object().unwrap().len(),
            2,
            "version and tools only"
        );

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(dir.path().join(GRANTS_FILE))
                .unwrap()
                .permissions()
                .mode();
            assert_eq!(mode & 0o777, 0o600);
        }
    }

    #[test]
    fn revoking_one_tool_leaves_the_others() {
        let mut grants = DeviceGrants::default();
        grants.grant("message_compose");
        grants.grant("payment_upi");

        assert!(grants.revoke("message_compose"));
        assert!(!grants.revoke("message_compose"));
        assert!(!grants.allows("message_compose"));
        assert!(grants.allows("payment_upi"));
        assert_eq!(grants.names(), vec!["payment_upi".to_string()]);
    }

    #[test]
    fn granting_the_same_tool_twice_lists_it_once() {
        let mut grants = DeviceGrants::default();
        grants.grant("message_compose");
        grants.grant("message_compose");
        assert_eq!(grants.names(), vec!["message_compose".to_string()]);
    }

    #[test]
    fn a_full_list_refuses_a_new_name_and_keeps_every_answer() {
        let mut grants = DeviceGrants::default();
        for index in 0..MAX_GRANTS {
            assert!(grants.grant(&format!("k{index:03}")), "k{index:03} fits");
        }

        // The list is full: the new name is refused, and no older answer is
        // dropped on its behalf.
        assert!(!grants.grant("k064"));
        assert!(!grants.allows("k064"));
        assert!(grants.allows("k000"));
        assert_eq!(grants.names().len(), MAX_GRANTS);

        // A name that is already there is still a no-op yes at the cap.
        assert!(grants.grant("k000"));
        assert_eq!(grants.names().len(), MAX_GRANTS);
    }

    #[test]
    fn clearing_and_saving_writes_an_empty_list() {
        let (_dir, path) = store();
        let mut grants = DeviceGrants::default();
        grants.grant("message_compose");
        grants.save(&path).unwrap();

        grants = DeviceGrants::default();
        grants.save(&path).unwrap();

        let body = std::fs::read(&path).unwrap();
        let value: serde_json::Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(value, serde_json::json!({ "version": 1, "tools": [] }));
        assert!(DeviceGrants::load(&path).names().is_empty());
    }

    #[test]
    fn an_unreadable_list_reads_as_empty_and_recoverable() {
        let (dir, path) = store();
        for body in [
            &b"{not json"[..],
            // A valid document in an unknown version is not this build's file.
            &br#"{"version":2,"tools":["message_compose"]}"#[..],
            // A name that is not a string is not this build's file.
            &br#"{"version":1,"tools":[1]}"#[..],
        ] {
            std::fs::write(&path, body).unwrap();
            assert!(DeviceGrants::load(&path).names().is_empty(), "{body:?}");
        }

        // Treating the file as empty leaves a fresh write possible.
        let mut grants = DeviceGrants::load(&path);
        grants.grant("message_compose");
        grants.save(&path).unwrap();
        assert!(DeviceGrants::load(&path).allows("message_compose"));

        // A missing directory is created by the save, not an error.
        let nested = dir.path().join("nested").join(GRANTS_FILE);
        grants.save(&nested).unwrap();
        assert!(DeviceGrants::load(&nested).allows("message_compose"));
    }

    #[test]
    fn a_hand_written_list_over_the_cap_keeps_the_names_it_lists_first() {
        let (_dir, path) = store();
        let names: Vec<String> = (0..(MAX_GRANTS + 4))
            .map(|index| format!("k{index:03}"))
            .collect();
        let body = serde_json::json!({ "version": 1, "tools": names });
        std::fs::write(&path, serde_json::to_vec(&body).unwrap()).unwrap();

        let grants = DeviceGrants::load(&path);
        assert_eq!(grants.names().len(), MAX_GRANTS);
        assert!(grants.allows("k000"));
        assert!(!grants.allows("k064"), "past the cap, the file is cut");
    }

    #[test]
    fn a_file_that_exists_but_cannot_be_read_is_empty() {
        let (dir, path) = store();
        // A directory where the file should be cannot be read as a list, on
        // every platform and for every uid: the `Err(_)` branch is reached
        // without depending on the mode or on running as root.
        std::fs::create_dir(&path).unwrap();

        let grants = DeviceGrants::load(&path);
        assert!(grants.names().is_empty());
        assert_eq!(dir.path().join(GRANTS_FILE), path);
    }

    #[test]
    fn a_duplicate_past_the_cap_does_not_stop_the_read() {
        // Past the cap, a name already kept is skipped rather than read as a
        // refusal: the loop only stops on a genuinely new name it cannot fit.
        let mut names: Vec<String> = (0..MAX_GRANTS)
            .map(|index| format!("k{index:03}"))
            .collect();
        names.push("k000".to_string());
        names.push("k064".to_string());

        let grants = DeviceGrants::from_names(names);
        assert_eq!(grants.names().len(), MAX_GRANTS);
        assert!(grants.allows("k000"));
        assert!(!grants.allows("k064"), "the new name past the cap is cut");
    }

    #[test]
    fn a_failed_directory_sync_leaves_the_list_it_wrote() {
        let (_dir, path) = store();
        let parent = path.parent().unwrap();
        let body = serde_json::to_vec(&GrantsFile {
            version: GRANTS_VERSION,
            tools: vec!["message_compose".to_string()],
        })
        .unwrap();

        // The rename succeeded, so the list is in place; a sync that fails after
        // it reports no failure and leaves no temporary behind.
        replace(&path, parent, &body, |_| {
            Err(std::io::Error::other("sync refused"))
        })
        .unwrap();

        assert!(DeviceGrants::load(&path).allows("message_compose"));
        let leftovers: Vec<_> = std::fs::read_dir(parent)
            .unwrap()
            .filter_map(|entry| entry.ok())
            .filter(|entry| entry.file_name().to_string_lossy().ends_with(".tmp"))
            .collect();
        assert!(leftovers.is_empty(), "no temporary survives the save");
    }

    #[test]
    fn a_save_into_a_file_parent_fails_and_writes_nothing() {
        let (dir, _path) = store();
        // A path whose parent is a file cannot be written at all.
        let blocked = dir.path().join("blocked");
        std::fs::write(&blocked, "not a directory").unwrap();
        let mut grants = DeviceGrants::default();
        grants.grant("message_compose");

        assert!(grants.save(&blocked.join(GRANTS_FILE)).is_err());
        assert!(!blocked.join(GRANTS_FILE).exists());
        assert_eq!(
            std::fs::read_to_string(&blocked).unwrap(),
            "not a directory"
        );
    }
}
