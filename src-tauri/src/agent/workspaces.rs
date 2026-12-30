//! Where each conversation's folder lives, for the life of the install.
//!
//! A session keeps its workspace in memory, so the folder becomes unknown the
//! moment the app restarts or the idle sweeper drops the session. This file is
//! the locator that outlives both: one absolute path per conversation, written
//! after a session starts and read by the listing and the read when no session
//! exists.
//!
//! The registry is a locator, not an owner. It records no user-chosen flag, no
//! file contents, and nothing is removed from it when a session stops or is
//! cleaned up: a folder stays addressable even while nothing runs in it.
//!
//! The file is `agent-workspaces.json` in the agent data directory, beside
//! `agent-trust-pins.json`:
//!
//! ```json
//! { "v": 1, "roots": { "<conversationId>": { "path": "<absolute>" } } }
//! ```

use std::collections::BTreeMap;
use std::io::Write as _;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use serde::{Deserialize, Serialize};

use crate::agent::runtime::valid_conversation_id;

/// The registry's file name in the agent data directory.
pub const REGISTRY_FILE: &str = "agent-workspaces.json";

/// How many conversations one registry remembers. Past this, the
/// lexicographically first id is dropped to make room.
pub const MAX_REGISTRY_ROOTS: usize = 500;

/// The only file format this build writes.
const REGISTRY_VERSION: u64 = 1;

/// Why a record was refused or not written.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum RegistryError {
    /// The conversation id is not a value this crate uses as a folder name.
    InvalidId,
    /// The root is not an absolute path.
    InvalidPath,
    /// The file could not be written.
    Write,
}

/// One conversation's folder.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize)]
struct RegistryRoot {
    path: String,
}

/// The whole file.
#[derive(Debug, Deserialize, Serialize)]
struct RegistryFile {
    v: u64,
    roots: BTreeMap<String, RegistryRoot>,
}

impl Default for RegistryFile {
    fn default() -> Self {
        Self {
            v: REGISTRY_VERSION,
            roots: BTreeMap::new(),
        }
    }
}

/// The on-disk locator, guarded by one lock for every read-modify-write.
///
/// Nothing is cached in memory: each call reads the file, so a second process
/// or a hand edit cannot be silently overwritten by a stale copy.
pub struct Workspaces {
    path: PathBuf,
    lock: Mutex<()>,
}

impl Workspaces {
    pub fn new(path: impl Into<PathBuf>) -> Self {
        Self {
            path: path.into(),
            lock: Mutex::new(()),
        }
    }

    /// Remember where a conversation's folder is, replacing any earlier entry.
    ///
    /// The id must be the same shape the runtime uses as a folder name, and the
    /// path must be absolute. A failed write is logged with one fixed message
    /// that carries no path, and is reported to the caller, which never lets it
    /// fail a start.
    pub fn record(&self, conversation_id: &str, path: &Path) -> Result<(), RegistryError> {
        if !valid_conversation_id(conversation_id) {
            return Err(RegistryError::InvalidId);
        }
        if !path.is_absolute() {
            return Err(RegistryError::InvalidPath);
        }
        let path_text = path.to_str().ok_or(RegistryError::InvalidPath)?.to_string();

        let _guard = self
            .lock
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let mut file = self.read();
        file.roots.insert(
            conversation_id.to_string(),
            RegistryRoot { path: path_text },
        );
        // Adding past the cap drops the lexicographically first id, which the
        // ordered map gives without a scan.
        while file.roots.len() > MAX_REGISTRY_ROOTS {
            file.roots.pop_first();
        }
        if self.write(&file).is_err() {
            log::warn!("Could not write the agent workspace registry");
            return Err(RegistryError::Write);
        }
        Ok(())
    }

    /// The folder recorded for a conversation, if any.
    ///
    /// Only the record is returned: whether it still exists is the caller's
    /// question, because a deleted folder means "unavailable", not "unknown".
    pub fn lookup(&self, conversation_id: &str) -> Option<PathBuf> {
        let _guard = self
            .lock
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        self.read()
            .roots
            .get(conversation_id)
            .map(|root| PathBuf::from(&root.path))
    }

    /// Read the file, treating a missing or unreadable one as empty.
    ///
    /// A malformed file is a warning, not a failure: the locator is a
    /// convenience, and losing it must not stop a start or a listing. The
    /// warning is fixed copy and names no path.
    fn read(&self) -> RegistryFile {
        let bytes = match std::fs::read(&self.path) {
            Ok(bytes) => bytes,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                return RegistryFile::default()
            }
            Err(_) => {
                log::warn!("Ignoring an unreadable agent workspace registry");
                return RegistryFile::default();
            }
        };
        match parse(&bytes) {
            Some(file) => file,
            None => {
                log::warn!("Ignoring an unreadable agent workspace registry");
                RegistryFile::default()
            }
        }
    }

    /// Write the whole file through a temporary file in the same directory, so
    /// a reader sees either the old file or the new one, never half of either.
    fn write(&self, file: &RegistryFile) -> std::io::Result<()> {
        let parent = self.path.parent().ok_or_else(|| {
            std::io::Error::new(
                std::io::ErrorKind::InvalidInput,
                "registry has no directory",
            )
        })?;
        std::fs::create_dir_all(parent)?;
        let body = serde_json::to_vec(file)
            .map_err(|_| std::io::Error::new(std::io::ErrorKind::InvalidData, "registry"))?;
        let temporary = self.path.with_extension("json.tmp");
        write_private(&temporary, &body)?;
        std::fs::rename(&temporary, &self.path)
    }
}

/// Parse a registry file, or `None` when any part of it is not the documented
/// shape. One bad entry makes the whole file unusable rather than trusted in
/// part: the file is written whole, so a partial read is a tamper signal or a
/// stale format, not something to merge from.
fn parse(bytes: &[u8]) -> Option<RegistryFile> {
    let file: RegistryFile = serde_json::from_slice(bytes).ok()?;
    if file.v != REGISTRY_VERSION {
        return None;
    }
    for (conversation_id, root) in &file.roots {
        if !valid_conversation_id(conversation_id) {
            return None;
        }
        if root.path.is_empty() || !Path::new(&root.path).is_absolute() {
            return None;
        }
    }
    Some(file)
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

/// A log sink the tests install once, so a proof can assert that no failure
/// message carries a path or file contents.
#[cfg(test)]
pub(crate) mod log_capture {
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::{Mutex, Once};

    static INSTALL: Once = Once::new();
    static INSTALLED: AtomicBool = AtomicBool::new(false);
    static RECORDS: Mutex<Vec<String>> = Mutex::new(Vec::new());

    struct Capture;

    impl log::Log for Capture {
        fn enabled(&self, _metadata: &log::Metadata<'_>) -> bool {
            true
        }

        fn log(&self, record: &log::Record<'_>) {
            if let Ok(mut records) = RECORDS.lock() {
                records.push(record.args().to_string());
            }
        }

        fn flush(&self) {}
    }

    /// Install the capture sink, returning false when another logger already
    /// owns the process and nothing can be observed.
    pub(crate) fn install() -> bool {
        INSTALL.call_once(|| {
            if log::set_boxed_logger(Box::new(Capture)).is_ok() {
                log::set_max_level(log::LevelFilter::Trace);
                INSTALLED.store(true, Ordering::SeqCst);
            }
        });
        INSTALLED.load(Ordering::SeqCst)
    }

    /// Every message captured so far, across the whole test binary.
    pub(crate) fn messages() -> Vec<String> {
        RECORDS
            .lock()
            .map(|records| records.clone())
            .unwrap_or_default()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn store() -> (tempfile::TempDir, Workspaces) {
        let dir = tempfile::tempdir().unwrap();
        let registry = Workspaces::new(dir.path().join(REGISTRY_FILE));
        (dir, registry)
    }

    #[test]
    fn a_recorded_root_survives_a_new_registry() {
        let (_dir, registry) = store();
        let root = std::fs::canonicalize(tempfile::tempdir().unwrap().path()).unwrap();
        registry.record("conversation", &root).unwrap();
        assert_eq!(registry.lookup("conversation"), Some(root.clone()));

        // A second instance over the same file stands in for a restarted app:
        // nothing was cached, so the answer comes from disk.
        let reopened = Workspaces::new(registry.path.clone());
        assert_eq!(reopened.lookup("conversation"), Some(root));
        assert_eq!(reopened.lookup("unknown"), None);
    }

    #[test]
    fn a_recorded_root_is_the_documented_shape_and_private() {
        let (dir, registry) = store();
        let root = std::fs::canonicalize(tempfile::tempdir().unwrap().path()).unwrap();
        registry.record("conversation", &root).unwrap();

        let body = std::fs::read(dir.path().join(REGISTRY_FILE)).unwrap();
        let value: serde_json::Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(value["v"], serde_json::json!(1));
        assert_eq!(
            value["roots"]["conversation"]["path"],
            serde_json::json!(root.to_str().unwrap())
        );
        assert_eq!(value.as_object().unwrap().len(), 2, "v and roots only");

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(dir.path().join(REGISTRY_FILE))
                .unwrap()
                .permissions()
                .mode();
            assert_eq!(mode & 0o777, 0o600);
        }
    }

    #[test]
    fn recording_replaces_the_entry_for_a_conversation() {
        let (_dir, registry) = store();
        let first = std::fs::canonicalize(tempfile::tempdir().unwrap().path()).unwrap();
        let second = std::fs::canonicalize(tempfile::tempdir().unwrap().path()).unwrap();
        registry.record("conversation", &first).unwrap();
        registry.record("conversation", &second).unwrap();
        assert_eq!(registry.lookup("conversation"), Some(second));
    }

    #[test]
    fn an_invalid_id_or_relative_path_is_refused_without_writing() {
        let (dir, registry) = store();
        let root = std::fs::canonicalize(tempfile::tempdir().unwrap().path()).unwrap();
        for id in ["", "../x", "a/b", "a b", "a.b"] {
            assert_eq!(
                registry.record(id, &root),
                Err(RegistryError::InvalidId),
                "{id}"
            );
        }
        assert_eq!(
            registry.record("conversation", Path::new("relative/folder")),
            Err(RegistryError::InvalidPath)
        );
        assert!(!dir.path().join(REGISTRY_FILE).exists());
    }

    #[test]
    fn a_full_registry_drops_the_first_id() {
        let (_dir, registry) = store();
        let root = std::fs::canonicalize(tempfile::tempdir().unwrap().path()).unwrap();
        for index in 0..MAX_REGISTRY_ROOTS {
            registry.record(&format!("k{index:03}"), &root).unwrap();
        }
        registry.record("k500", &root).unwrap();

        assert_eq!(registry.lookup("k000"), None, "the first id made room");
        assert_eq!(registry.lookup("k001"), Some(root.clone()));
        assert_eq!(registry.lookup("k500"), Some(root));
    }

    #[test]
    fn a_malformed_file_reads_as_empty_and_recoverable() {
        let (dir, registry) = store();
        let path = dir.path().join(REGISTRY_FILE);

        for body in [
            &b"{not json"[..],
            // A valid document in an unknown version is not this build's file.
            &br#"{"v":2,"roots":{}}"#[..],
            // A relative path is not a shape this build wrote.
            &br#"{"v":1,"roots":{"conversation":{"path":"relative"}}}"#[..],
            // An id that could not be a folder name is not this build's file.
            &br#"{"v":1,"roots":{"../escape":{"path":"/tmp"}}}"#[..],
        ] {
            std::fs::write(&path, body).unwrap();
            assert_eq!(registry.lookup("conversation"), None, "{body:?}");
        }

        // Treating the file as empty leaves a fresh write possible.
        let root = std::fs::canonicalize(tempfile::tempdir().unwrap().path()).unwrap();
        registry.record("conversation", &root).unwrap();
        assert_eq!(registry.lookup("conversation"), Some(root));
    }

    #[test]
    fn no_failure_logs_a_path_or_contents() {
        assert!(
            log_capture::install(),
            "no other logger owns the test process"
        );
        let marker = "registry-log-proof-marker";
        let dir = tempfile::tempdir().unwrap();
        let dir_text = dir.path().to_str().unwrap();

        // A write that cannot happen: the registry's own parent is a file.
        let blocked = dir.path().join("blocked");
        std::fs::write(&blocked, "not a directory").unwrap();
        let unwritable = Workspaces::new(blocked.join(REGISTRY_FILE));
        let root = std::fs::canonicalize(tempfile::tempdir().unwrap().path()).unwrap();
        assert_eq!(
            unwritable.record("conversation", &root),
            Err(RegistryError::Write)
        );

        // A file whose contents are not the documented shape, carrying text
        // that must never reach a log.
        let malformed = dir.path().join("malformed.json");
        std::fs::write(&malformed, format!("{{ {marker}")).unwrap();
        let registry = Workspaces::new(malformed.clone());
        assert_eq!(registry.lookup("conversation"), None);

        for message in log_capture::messages() {
            assert!(!message.contains(dir_text), "{message}");
            assert!(!message.contains(marker), "{message}");
            assert!(!message.contains(root.to_str().unwrap()), "{message}");
        }
    }
}
