//! Path and URI policy for native open/reveal commands.
//!
//! The webview never gets a broad opener scope. Local paths must be canonical
//! existing entries under an app-managed workspace directory or under a folder
//! the host-side picker approved for this process. Content URIs on Android are
//! accepted only when they are the exact URI granted by the current native
//! picker result; the registry lives in memory and is cleared on restart.

use std::path::{Component, Path, PathBuf};
use std::sync::Mutex;

use crate::agent::error;
use crate::agent::runtime::{AgentState, WORKSPACE_ROOT};
use crate::agent::workspace::{ApprovedRoots, MAX_WORKSPACE_ROOT_BYTES};

/// The single content URI granted by the current Android picker result.
///
/// A new pick replaces the previous grant, and the app restart starts empty.
/// There is no disk representation and renderer code cannot insert a URI.
#[derive(Debug, Default)]
pub struct PickedUriRegistry {
    current: Mutex<Option<String>>,
}

impl PickedUriRegistry {
    pub fn new() -> Self {
        Self::default()
    }

    /// Remember the URI returned by the host-side native picker.
    pub fn approve_picked(&self, raw: &str) -> Result<String, ()> {
        let uri = validate_content_uri(raw.trim())?;
        let mut current = self.current.lock().map_err(|_| ())?;
        *current = Some(uri.to_string());
        Ok(uri.to_string())
    }

    /// Whether `raw` is exactly the current picker-granted URI.
    pub fn is_approved(&self, raw: &str) -> bool {
        let trimmed = raw.trim();
        self.current
            .lock()
            .map(|current| current.as_deref() == Some(trimmed))
            .unwrap_or(false)
    }

    /// Drop the current grant, if any.
    pub fn clear(&self) {
        if let Ok(mut current) = self.current.lock() {
            *current = None;
        }
    }
}

/// Accept only an absolute `content://` URI with an authority and no
/// whitespace or control characters. Exact-registry matching still decides
/// whether a particular URI was granted by the picker.
pub fn validate_content_uri(raw: &str) -> Result<&str, ()> {
    if raw.is_empty()
        || raw.len() > MAX_WORKSPACE_ROOT_BYTES
        || raw.chars().any(|ch| ch.is_whitespace() || ch.is_control())
    {
        return Err(());
    }
    let rest = raw.strip_prefix("content://").ok_or(())?;
    let authority = rest.split(['/', '?', '#']).next().unwrap_or_default();
    if authority.is_empty() {
        return Err(());
    }
    Ok(raw)
}

/// Resolve a local path for opening or revealing.
///
/// The path must be absolute, contain no `..` traversal component, exist, and
/// canonicalise under either an app-managed workspace directory or a folder
/// the native picker approved in this process. Canonicalisation resolves
/// symlinks, so an entry that points outside every allowed root is refused.
/// A saved project root from a previous run is absent from the in-memory
/// registry and returns the same re-approval code the agent gate emits.
pub fn resolve_workspace_path(
    raw: &str,
    data_dir: Option<&Path>,
    approved: &ApprovedRoots,
) -> Result<PathBuf, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > MAX_WORKSPACE_ROOT_BYTES {
        return Err(error::CODE_INVALID_INPUT.to_string());
    }
    let path = Path::new(trimmed);
    if !path.is_absolute()
        || path
            .components()
            .any(|component| matches!(component, Component::ParentDir))
    {
        return Err(error::CODE_INVALID_INPUT.to_string());
    }
    let canonical =
        std::fs::canonicalize(path).map_err(|_| error::CODE_INVALID_INPUT.to_string())?;
    if app_managed_workspace_path(&canonical, data_dir) {
        return Ok(canonical);
    }
    if approved.approved_root_for(&canonical).is_some() {
        return Ok(canonical);
    }
    Err(error::CODE_WORKSPACE_APPROVAL_REQUIRED.to_string())
}

/// Canonical files under the per-conversation app workspace, never the bare
/// workspace parent itself. Symlinked workspace parents are refused.
fn app_managed_workspace_path(canonical: &Path, data_dir: Option<&Path>) -> bool {
    let Some(data_dir) = data_dir else {
        return false;
    };
    let Ok(data) = std::fs::canonicalize(data_dir) else {
        return false;
    };
    let expected = data.join(WORKSPACE_ROOT);
    let Ok(metadata) = std::fs::symlink_metadata(&expected) else {
        return false;
    };
    if metadata.file_type().is_symlink() || !metadata.file_type().is_dir() {
        return false;
    }
    let Ok(workspaces) = std::fs::canonicalize(&expected) else {
        return false;
    };
    if workspaces != expected {
        return false;
    }
    let Ok(relative) = canonical.strip_prefix(&workspaces) else {
        return false;
    };
    matches!(
        relative.components().next(),
        Some(Component::Normal(name)) if !name.is_empty()
    )
}

fn require_main(window: &tauri::WebviewWindow) -> Result<(), String> {
    if window.label() != "main" {
        return Err(error::CODE_INVALID_INPUT.to_string());
    }
    Ok(())
}

/// Open a local workspace file or folder with the system default handler.
#[tauri::command]
pub fn open_external_path(
    window: tauri::WebviewWindow,
    state: tauri::State<'_, AgentState>,
    path: String,
) -> Result<(), String> {
    require_main(&window)?;
    let canonical = state.resolve_external_path(&path)?;
    let raw = canonical
        .to_str()
        .ok_or_else(|| error::CODE_INVALID_INPUT.to_string())?;
    use tauri_plugin_opener::OpenerExt;
    state
        .app()
        .opener()
        .open_path(raw, None::<&str>)
        .map_err(|_| error::CODE_WORKSPACE.to_string())
}

/// Reveal a local workspace file or folder in the system file manager.
#[tauri::command]
pub fn reveal_item(
    window: tauri::WebviewWindow,
    state: tauri::State<'_, AgentState>,
    path: String,
) -> Result<(), String> {
    require_main(&window)?;
    let canonical = state.resolve_external_path(&path)?;
    #[cfg(desktop)]
    {
        use tauri_plugin_opener::OpenerExt;
        state
            .app()
            .opener()
            .reveal_item_in_dir(&canonical)
            .map_err(|_| error::CODE_WORKSPACE.to_string())
    }
    #[cfg(not(desktop))]
    {
        let _ = canonical;
        Err(error::CODE_UNAVAILABLE.to_string())
    }
}

/// Hand the current picker-granted content URI to the system opener/reader.
/// Any other `content://` URI, including an old pick, is refused.
#[tauri::command]
pub async fn open_picked_uri(
    window: tauri::WebviewWindow,
    state: tauri::State<'_, AgentState>,
    uri: String,
) -> Result<(), String> {
    require_main(&window)?;
    let trimmed = uri.trim();
    if !state.is_picked_uri_approved(trimmed) {
        return Err(error::CODE_INVALID_INPUT.to_string());
    }
    #[cfg(target_os = "android")]
    {
        tauri_plugin_android_picker::open_uri(trimmed)
            .await
            .map_err(|_| error::CODE_UNAVAILABLE.to_string())
    }
    #[cfg(not(target_os = "android"))]
    {
        let _ = trimmed;
        Err(error::CODE_UNAVAILABLE.to_string())
    }
}

/// Open the system document picker and register only the URI it returned.
#[cfg(target_os = "android")]
#[tauri::command]
pub async fn pick_document_uri(
    window: tauri::WebviewWindow,
    state: tauri::State<'_, AgentState>,
) -> Result<Option<String>, String> {
    require_main(&window)?;
    match tauri_plugin_android_picker::pick_document().await {
        Ok(Some(uri)) => state.approve_picked_uri(&uri).map(Some),
        Ok(None) => Ok(None),
        Err(_) => Err(error::CODE_UNAVAILABLE.to_string()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir() -> tempfile::TempDir {
        tempfile::tempdir().unwrap()
    }

    fn project_with_file() -> (tempfile::TempDir, PathBuf, PathBuf) {
        let base = temp_dir();
        let project = base.path().join("project");
        std::fs::create_dir_all(&project).unwrap();
        let file = project.join("notes.md");
        std::fs::write(&file, "notes").unwrap();
        (base, project, file)
    }

    #[test]
    fn approved_root_allows_open_and_reveal_paths_for_process_lifetime() {
        let (_base, project, file) = project_with_file();
        let approved = ApprovedRoots::new();
        let root = approved.approve_picked(project.to_str().unwrap()).unwrap();
        let canonical_file = std::fs::canonicalize(&file).unwrap();
        for _ in 0..3 {
            assert_eq!(
                resolve_workspace_path(file.to_str().unwrap(), None, &approved),
                Ok(canonical_file.clone())
            );
        }
        assert_eq!(
            resolve_workspace_path(project.to_str().unwrap(), None, &approved),
            Ok(root)
        );
    }

    #[test]
    fn saved_root_after_restart_requires_reapproval_until_repicked() {
        let (_base, project, file) = project_with_file();
        let first_run = ApprovedRoots::new();
        first_run.approve_picked(project.to_str().unwrap()).unwrap();
        let restarted = ApprovedRoots::new();
        assert_eq!(
            resolve_workspace_path(file.to_str().unwrap(), None, &restarted),
            Err(error::CODE_WORKSPACE_APPROVAL_REQUIRED.to_string())
        );
        let root = restarted.approve_picked(project.to_str().unwrap()).unwrap();
        assert_eq!(
            resolve_workspace_path(file.to_str().unwrap(), None, &restarted),
            Ok(std::fs::canonicalize(&file).unwrap())
        );
        assert_eq!(
            resolve_workspace_path(project.to_str().unwrap(), None, &restarted),
            Ok(root)
        );
    }

    #[test]
    fn app_managed_workspace_paths_are_allowed_without_a_picker_grant() {
        let base = temp_dir();
        let data = base.path().join("data");
        let conversation = data.join(WORKSPACE_ROOT).join("chat-1");
        std::fs::create_dir_all(&conversation).unwrap();
        let file = conversation.join("report.md");
        std::fs::write(&file, "report").unwrap();
        let approved = ApprovedRoots::new();
        assert_eq!(
            resolve_workspace_path(file.to_str().unwrap(), Some(&data), &approved),
            Ok(std::fs::canonicalize(&file).unwrap())
        );
        assert_eq!(
            resolve_workspace_path(conversation.to_str().unwrap(), Some(&data), &approved),
            Ok(std::fs::canonicalize(&conversation).unwrap())
        );
        // The workspace parent itself is not an openable app-managed entry.
        assert_eq!(
            resolve_workspace_path(
                data.join(WORKSPACE_ROOT).to_str().unwrap(),
                Some(&data),
                &approved
            ),
            Err(error::CODE_WORKSPACE_APPROVAL_REQUIRED.to_string())
        );
    }

    #[test]
    fn traversal_relative_missing_and_outside_paths_are_rejected() {
        let (_base, project, file) = project_with_file();
        let approved = ApprovedRoots::new();
        approved.approve_picked(project.to_str().unwrap()).unwrap();
        let sibling = project.parent().unwrap().join("outside.txt");
        std::fs::write(&sibling, "outside").unwrap();
        for value in [
            "relative/notes.md",
            project.join("../outside.txt").to_str().unwrap(),
            project.join("missing.md").to_str().unwrap(),
            "",
            "   ",
        ] {
            assert_eq!(
                resolve_workspace_path(value, None, &approved),
                Err(error::CODE_INVALID_INPUT.to_string()),
                "{value}"
            );
        }
        assert_eq!(
            resolve_workspace_path(sibling.to_str().unwrap(), None, &approved),
            Err(error::CODE_WORKSPACE_APPROVAL_REQUIRED.to_string())
        );
        assert_eq!(
            resolve_workspace_path("/etc/passwd", None, &approved),
            Err(error::CODE_WORKSPACE_APPROVAL_REQUIRED.to_string())
        );
        assert!(resolve_workspace_path(file.to_str().unwrap(), None, &approved).is_ok());
    }

    #[cfg(unix)]
    #[test]
    fn symlink_escape_from_an_approved_root_is_rejected() {
        let (base, project, _file) = project_with_file();
        let outside = base.path().join("outside.txt");
        std::fs::write(&outside, "secret").unwrap();
        let link = project.join("escape.md");
        std::os::unix::fs::symlink(&outside, &link).unwrap();
        let approved = ApprovedRoots::new();
        approved.approve_picked(project.to_str().unwrap()).unwrap();
        assert_eq!(
            resolve_workspace_path(link.to_str().unwrap(), None, &approved),
            Err(error::CODE_WORKSPACE_APPROVAL_REQUIRED.to_string())
        );
        // A symlink whose canonical target stays inside the root is allowed.
        let inside = project.join("inside.md");
        std::fs::write(&inside, "inside").unwrap();
        let inside_link = project.join("inside-link.md");
        std::os::unix::fs::symlink(&inside, &inside_link).unwrap();
        assert_eq!(
            resolve_workspace_path(inside_link.to_str().unwrap(), None, &approved),
            Ok(std::fs::canonicalize(&inside).unwrap())
        );
    }

    #[cfg(unix)]
    #[test]
    fn symlinked_app_managed_workspace_parent_is_not_trusted() {
        let base = temp_dir();
        let data = base.path().join("data");
        std::fs::create_dir_all(&data).unwrap();
        let elsewhere = base.path().join("elsewhere");
        std::fs::create_dir_all(elsewhere.join("chat-1")).unwrap();
        let file = elsewhere.join("chat-1/report.md");
        std::fs::write(&file, "report").unwrap();
        std::os::unix::fs::symlink(&elsewhere, data.join(WORKSPACE_ROOT)).unwrap();
        let approved = ApprovedRoots::new();
        assert_eq!(
            resolve_workspace_path(file.to_str().unwrap(), Some(&data), &approved),
            Err(error::CODE_WORKSPACE_APPROVAL_REQUIRED.to_string())
        );
    }

    #[test]
    fn only_the_exact_current_picker_uri_is_accepted_and_repick_replaces_it() {
        let registry = PickedUriRegistry::new();
        assert!(!registry.is_approved("content://docs/one"));
        assert_eq!(registry.approve_picked("file:///etc/passwd"), Err(()));
        assert_eq!(registry.approve_picked("content:///missing"), Err(()));
        assert_eq!(registry.approve_picked("content://docs/one extra"), Err(()));
        assert_eq!(
            registry.approve_picked("content://docs/one"),
            Ok("content://docs/one".to_string())
        );
        assert!(registry.is_approved("content://docs/one"));
        assert!(!registry.is_approved("content://docs/two"));
        assert!(!registry.is_approved("content://docs/one/../secret"));
        assert_eq!(
            registry.approve_picked("content://docs/two"),
            Ok("content://docs/two".to_string())
        );
        assert!(!registry.is_approved("content://docs/one"));
        assert!(registry.is_approved("content://docs/two"));
    }

    #[test]
    fn picker_uri_registry_is_process_lifetime_and_clearable() {
        let first = PickedUriRegistry::new();
        first.approve_picked("content://docs/one").unwrap();
        let restarted = PickedUriRegistry::new();
        assert!(!restarted.is_approved("content://docs/one"));
        first.clear();
        assert!(!first.is_approved("content://docs/one"));
    }
}
