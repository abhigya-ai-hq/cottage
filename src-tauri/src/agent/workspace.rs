//! The folder a conversation runs in, and the listing the webview renders.
//!
//! A session's workspace is usually an app-managed folder under
//! `agent-workspaces`, created per conversation and removed with the session.
//! `agent_start` may instead take a folder the person chose. That folder is
//! validated and canonicalised, and it is never created, cleared, or removed
//! here: only the directories this crate made are ever cleaned up.

use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::UNIX_EPOCH;

use serde::Serialize;

/// The longest user-provided root accepted, in bytes.
pub const MAX_WORKSPACE_ROOT_BYTES: usize = 4096;

/// Folders the host-side native picker approved during this process.
///
/// The set lives only in memory: an app restart starts empty, so a saved
/// project folder must be chosen again before the agent may use it. There is
/// deliberately no disk representation for renderer code to edit.
#[derive(Debug, Default)]
pub struct ApprovedRoots {
    roots: Mutex<HashSet<PathBuf>>,
}

impl ApprovedRoots {
    pub fn new() -> Self {
        Self::default()
    }

    /// Validate a path from the native picker and remember its canonical root.
    pub fn approve_picked(&self, raw: &str) -> Result<PathBuf, ()> {
        let canonical = user_root(raw.trim())?;
        self.roots.lock().map_err(|_| ())?.insert(canonical.clone());
        Ok(canonical)
    }

    /// Whether a canonical root is currently approved by the picker.
    pub fn is_approved(&self, canonical: &Path) -> bool {
        self.roots
            .lock()
            .map(|roots| roots.contains(canonical))
            .unwrap_or(false)
    }

    /// The longest approved root containing `path`, canonicalising both sides.
    ///
    /// Path policy uses this to confine tools to a folder the person chose.
    /// A missing path, a poisoned lock, or a sibling with a shared name prefix
    /// yields `None`.
    pub fn approved_root_for(&self, path: &Path) -> Option<PathBuf> {
        let canonical = std::fs::canonicalize(path).ok()?;
        let roots = self.roots.lock().ok()?;
        roots
            .iter()
            .filter(|root| canonical.starts_with(root))
            .max_by_key(|root| root.components().count())
            .cloned()
    }
}

/// How many entries one listing returns.
pub const MAX_WORKSPACE_ENTRIES: usize = 200;

/// One top-level item of a conversation's workspace.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceEntry {
    pub name: String,
    /// Absolute and canonical.
    pub path: String,
    pub is_dir: bool,
    /// Bytes for a file; a directory reports zero.
    pub size: u64,
    pub modified_ms: Option<u64>,
}

/// Validate a folder the person chose and return its canonical path.
///
/// The value must be absolute, at most [`MAX_WORKSPACE_ROOT_BYTES`], and an
/// existing directory. Anything else is refused: an unusable root must not
/// become a session workspace, and a root is never created here.
pub fn user_root(value: &str) -> Result<PathBuf, ()> {
    user_root_with_roots(value, &[])
}

/// Validate a folder the person chose with explicit app-managed workspace
/// parents configured by the embedding app.
pub fn user_root_with_roots(value: &str, app_roots: &[PathBuf]) -> Result<PathBuf, ()> {
    if value.is_empty() || value.len() > MAX_WORKSPACE_ROOT_BYTES {
        return Err(());
    }
    let path = Path::new(value);
    if !path.is_absolute() {
        return Err(());
    }
    cottage_security::validate_workspace_root_with_app_roots(path, app_roots).map_err(|_| ())
}

/// List the top level of a workspace, sorted and capped.
///
/// Directories come first, then names in case-insensitive order. A symlink is
/// followed only inside the workspace: an entry whose canonical path escapes it
/// is skipped, and a broken link has nothing to measure so it is skipped too.
/// File contents are never read.
pub fn list(workspace: &Path) -> Vec<WorkspaceEntry> {
    let root = match std::fs::canonicalize(workspace) {
        Ok(root) => root,
        Err(_) => return Vec::new(),
    };
    let read_dir = match std::fs::read_dir(&root) {
        Ok(read_dir) => read_dir,
        Err(_) => return Vec::new(),
    };
    let mut entries: Vec<WorkspaceEntry> = read_dir
        .flatten()
        .filter_map(|item| entry_for(&root, &item))
        .collect();
    entries.sort_by(|left, right| {
        right
            .is_dir
            .cmp(&left.is_dir)
            .then_with(|| left.name.to_lowercase().cmp(&right.name.to_lowercase()))
            .then_with(|| left.name.cmp(&right.name))
    });
    entries.truncate(MAX_WORKSPACE_ENTRIES);
    entries
}

fn entry_for(root: &Path, item: &std::fs::DirEntry) -> Option<WorkspaceEntry> {
    // A name that is not text cannot be shown, so it is left out rather than
    // rendered lossily.
    let name = item.file_name().to_str()?.to_string();
    let path = std::fs::canonicalize(item.path()).ok()?;
    if !path.starts_with(root) {
        return None;
    }
    let metadata = std::fs::metadata(&path).ok()?;
    let is_dir = metadata.is_dir();
    Some(WorkspaceEntry {
        name,
        path: path.to_str()?.to_string(),
        is_dir,
        size: if is_dir { 0 } else { metadata.len() },
        modified_ms: metadata
            .modified()
            .ok()
            .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
            .map(|since| since.as_millis() as u64),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn dir() -> tempfile::TempDir {
        tempfile::tempdir().unwrap()
    }

    #[test]
    fn an_absolute_existing_directory_is_accepted_and_canonicalised() {
        let dir = dir();
        let root = std::fs::canonicalize(dir.path()).unwrap();
        assert_eq!(user_root(dir.path().to_str().unwrap()).unwrap(), root);
    }

    #[test]
    fn an_absolute_directory_is_accepted_through_a_link() {
        let dir = dir();
        let target = dir.path().join("target");
        std::fs::create_dir(&target).unwrap();
        #[cfg(unix)]
        {
            let link = dir.path().join("link");
            std::os::unix::fs::symlink(&target, &link).unwrap();
            assert_eq!(
                user_root(link.to_str().unwrap()).unwrap(),
                std::fs::canonicalize(&target).unwrap()
            );
        }
    }

    #[test]
    fn broad_system_and_credential_roots_are_rejected() {
        for path in ["/", "/etc", "/usr", "/var", "/home", "../escape"] {
            assert!(user_root(path).is_err(), "{path}");
        }
        if let Some(home) = cottage_security::account_home() {
            assert!(user_root(home.to_str().unwrap()).is_err());
        }
        let dir = dir();
        let ssh = dir.path().join(".ssh");
        std::fs::create_dir(&ssh).unwrap();
        assert!(user_root(ssh.to_str().unwrap()).is_err());
        let project = dir.path().join("project");
        std::fs::create_dir(&project).unwrap();
        assert!(user_root(project.to_str().unwrap()).is_ok());
    }

    #[cfg(unix)]
    #[test]
    fn broad_system_app_data_and_parent_roots_are_rejected() {
        let base = dir();
        let cottage = base.path().join(".cottage");
        let workspaces = cottage.join("workspaces");
        let conversation = workspaces.join("conversation");
        std::fs::create_dir_all(&conversation).unwrap();
        assert!(user_root(cottage.to_str().unwrap()).is_err());
        assert!(user_root(workspaces.to_str().unwrap()).is_err());
        assert!(user_root(conversation.to_str().unwrap()).is_err());
        assert!(user_root(conversation.join("nested").to_str().unwrap()).is_err());

        let data = base
            .path()
            .join("Library/Application Support/ai.cottage.app");
        let app_managed = data.join("agent-workspaces").join("conversation");
        std::fs::create_dir_all(&app_managed).unwrap();
        assert!(user_root(data.to_str().unwrap()).is_err());
        assert!(user_root(app_managed.to_str().unwrap()).is_err());
        for rejected in ["/", "/etc"] {
            assert!(user_root(rejected).is_err(), "{rejected}");
        }
        if let Some(home) = cottage_security::account_home() {
            assert!(user_root(home.to_str().unwrap()).is_err());
        }
    }

    #[test]
    fn a_relative_missing_or_file_root_is_rejected() {
        let dir = dir();
        let file = dir.path().join("notes.txt");
        std::fs::write(&file, "notes").unwrap();
        for value in [
            "relative/folder",
            "./folder",
            "",
            dir.path().join("missing").to_str().unwrap(),
            file.to_str().unwrap(),
        ] {
            assert!(user_root(value).is_err(), "{value}");
        }
    }

    #[test]
    fn an_overlong_root_is_rejected() {
        let dir = dir();
        let mut value = dir
            .path()
            .join("x".repeat(MAX_WORKSPACE_ROOT_BYTES))
            .to_str()
            .unwrap()
            .to_string();
        assert!(value.len() > MAX_WORKSPACE_ROOT_BYTES);
        assert!(user_root(&value).is_err());
        value.truncate(MAX_WORKSPACE_ROOT_BYTES);
        assert!(user_root(&value).is_err(), "not a directory either");
    }

    #[test]
    fn entries_are_directories_first_then_case_insensitive() {
        let dir = dir();
        for name in ["beta.txt", "Alpha.txt", "zeta"] {
            std::fs::write(dir.path().join(name), "x").unwrap();
        }
        for name in ["delta", "Charlie"] {
            std::fs::create_dir(dir.path().join(name)).unwrap();
        }

        let names: Vec<String> = list(dir.path()).into_iter().map(|e| e.name).collect();
        assert_eq!(names, ["Charlie", "delta", "Alpha.txt", "beta.txt", "zeta"]);
    }

    #[test]
    fn a_listed_file_carries_its_size_and_time() {
        let dir = dir();
        std::fs::write(dir.path().join("notes.txt"), "hello").unwrap();

        let entries = list(dir.path());
        assert_eq!(entries.len(), 1);
        let entry = &entries[0];
        assert_eq!(entry.name, "notes.txt");
        assert_eq!(entry.size, 5);
        assert!(!entry.is_dir);
        assert!(entry.modified_ms.is_some());
        assert!(std::path::Path::new(&entry.path).is_absolute());
        assert_eq!(
            std::fs::canonicalize(&entry.path).unwrap(),
            std::path::Path::new(&entry.path)
        );
    }

    #[test]
    fn the_listing_is_capped() {
        let dir = dir();
        // One more than the cap, so the boundary is the assertion.
        for index in 0..=MAX_WORKSPACE_ENTRIES {
            std::fs::write(dir.path().join(format!("file-{index:03}")), "").unwrap();
        }

        let entries = list(dir.path());
        assert_eq!(entries.len(), MAX_WORKSPACE_ENTRIES);
        // The cap is applied after the sort, so the first names survive.
        assert_eq!(entries[0].name, "file-000");
        assert_eq!(entries[MAX_WORKSPACE_ENTRIES - 1].name, "file-199");
    }

    #[cfg(unix)]
    #[test]
    fn a_link_that_escapes_the_workspace_is_skipped() {
        let dir = dir();
        let workspace = dir.path().join("workspace");
        let outside = dir.path().join("outside");
        std::fs::create_dir(&workspace).unwrap();
        std::fs::create_dir(&outside).unwrap();
        std::fs::write(outside.join("secret.txt"), "hidden").unwrap();
        std::os::unix::fs::symlink(&outside, workspace.join("escape")).unwrap();
        std::os::unix::fs::symlink(outside.join("secret.txt"), workspace.join("leak.txt")).unwrap();
        std::os::unix::fs::symlink(workspace.join("missing.txt"), workspace.join("broken"))
            .unwrap();
        std::fs::write(workspace.join("inside.txt"), "kept").unwrap();
        std::os::unix::fs::symlink(workspace.join("inside.txt"), workspace.join("shortcut"))
            .unwrap();

        let names: Vec<String> = list(&workspace).into_iter().map(|e| e.name).collect();
        assert_eq!(names, ["inside.txt", "shortcut"]);
    }

    #[test]
    fn approved_roots_remember_canonical_paths_for_the_process() {
        let dir = dir();
        let root = dir.path().join("project");
        let nested = root.join("src/deep");
        std::fs::create_dir_all(&nested).unwrap();
        let canonical = std::fs::canonicalize(&root).unwrap();
        let approved = ApprovedRoots::new();

        assert!(!approved.is_approved(&canonical));
        assert_eq!(approved.approved_root_for(&nested), None);
        assert_eq!(
            approved.approve_picked(root.to_str().unwrap()),
            Ok(canonical.clone())
        );
        assert!(approved.is_approved(&canonical));
        assert_eq!(approved.approved_root_for(&nested), Some(canonical.clone()));
        assert_eq!(approved.approved_root_for(&root), Some(canonical));
        assert_eq!(approved.approved_root_for(&root.join("missing")), None);

        // A new registry is a new process: no approval is carried over.
        let restarted = ApprovedRoots::new();
        assert!(!restarted.is_approved(&std::fs::canonicalize(&root).unwrap()));
        assert_eq!(restarted.approved_root_for(&nested), None);
    }

    #[test]
    fn approved_roots_reject_unusable_paths_and_pick_the_most_specific_root() {
        let dir = dir();
        let outer = dir.path().join("outer");
        let inner = outer.join("inner");
        let sibling = dir.path().join("outer-other");
        std::fs::create_dir_all(&inner).unwrap();
        std::fs::create_dir_all(&sibling).unwrap();
        let approved = ApprovedRoots::new();

        assert_eq!(approved.approve_picked("relative/folder"), Err(()));
        assert_eq!(approved.approve_picked(""), Err(()));
        assert_eq!(approved.approved_root_for(&sibling), None);

        let outer = std::fs::canonicalize(&outer).unwrap();
        let inner = std::fs::canonicalize(&inner).unwrap();
        approved.approve_picked(outer.to_str().unwrap()).unwrap();
        approved.approve_picked(inner.to_str().unwrap()).unwrap();
        let inside = inner.join("file");
        std::fs::write(&inside, "x").unwrap();
        assert_eq!(approved.approved_root_for(&inside), Some(inner.clone()));
        assert_eq!(approved.approved_root_for(&sibling), None);
        assert!(approved.is_approved(&outer));
        assert!(approved.is_approved(&inner));
    }
}
