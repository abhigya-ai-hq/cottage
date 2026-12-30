//! Workspace-scoped filesystem methods.
//!
//! Every path a client sends is relative to the session workspace. Absolute
//! paths, `..`, empty strings, and NUL bytes are refused before any system
//! call, and [`cottage_security::WorkspaceFs`] opens the rest one component at a
//! time without following a symlink. Nothing here resolves a path against the
//! daemon's working directory.

use std::io::Read;
use std::path::{Component, Path, PathBuf};
use std::sync::Arc;

use cottage_security::{account_home, WorkspaceError, WorkspaceFs};
use serde_json::{json, Value};

use crate::protocol::{workspace_reason, RpcError, FS_DENIED, INVALID_CONTENT, MAX_READ_BYTES};

/// Validates a client-supplied path as workspace-relative.
///
/// `.` names the workspace root, which is what `fs.list` needs; an empty string
/// is refused so a client cannot mean "the daemon's cwd" by accident.
pub fn relative(raw: &str) -> Result<PathBuf, RpcError> {
    if raw.is_empty() {
        return Err(RpcError::new(
            FS_DENIED,
            "path must be relative to the workspace and must not be empty",
        )
        .with_data(json!({ "reason": "empty_path" })));
    }
    if raw.as_bytes().contains(&0) {
        return Err(RpcError::new(FS_DENIED, "path must not contain a NUL byte")
            .with_data(json!({ "reason": "invalid_path" })));
    }
    let path = PathBuf::from(raw);
    if path.is_absolute() {
        return Err(RpcError::new(
            FS_DENIED,
            "path must be relative to the workspace, not absolute",
        )
        .with_data(json!({ "reason": "absolute_path" })));
    }
    for component in path.components() {
        match component {
            Component::Normal(_) | Component::CurDir => {}
            Component::ParentDir => {
                return Err(RpcError::new(FS_DENIED, "path must not contain '..'")
                    .with_data(json!({ "reason": "parent_dir" })));
            }
            Component::RootDir | Component::Prefix(_) => {
                return Err(
                    RpcError::new(FS_DENIED, "path must be relative to the workspace")
                        .with_data(json!({ "reason": "absolute_path" })),
                );
            }
        }
    }
    Ok(path)
}

/// `fs.list`: the directory entries under `rel`.
pub async fn list(fs: Arc<WorkspaceFs>, rel: PathBuf) -> Result<Value, RpcError> {
    let entries = blocking(move || {
        let entries = fs.read_dir(&rel)?;
        Ok::<_, WorkspaceError>(
            entries
                .into_iter()
                .map(|entry| {
                    json!({
                        "name": entry.name.to_string_lossy(),
                        "kind": kind_of(&entry),
                    })
                })
                .collect::<Vec<_>>(),
        )
    })
    .await?;
    Ok(json!({ "entries": entries }))
}

/// The most directories one `fs.browse` reply carries.
pub const MAX_BROWSE_ENTRIES: usize = 500;

/// `fs.browse`: the folders under one absolute host path, for a folder picker.
///
/// An empty path starts at the account home. The reply holds only directories,
/// never files, so the picker cannot be used to read a directory's file names.
/// `selectable` says whether the listed folder itself can be a workspace root;
/// `reason` names a policy refusal when it cannot, or warns that a selectable
/// folder is the root, the account home, or an ancestor of home.
pub async fn browse(raw: &str) -> Result<Value, RpcError> {
    if raw.as_bytes().contains(&0) {
        return Err(RpcError::new(FS_DENIED, "path must not contain a NUL byte")
            .with_data(json!({ "reason": "invalid_path" })));
    }
    let requested = if raw.is_empty() {
        None
    } else if raw.starts_with('/') {
        Some(PathBuf::from(raw))
    } else {
        return Err(RpcError::new(FS_DENIED, "path must be absolute or empty")
            .with_data(json!({ "reason": "invalid_path" })));
    };
    tokio::task::spawn_blocking(move || browse_blocking(requested))
        .await
        .map_err(|error| {
            RpcError::internal(format!("directory browse did not complete: {error}"))
        })?
}

fn browse_blocking(requested: Option<PathBuf>) -> Result<Value, RpcError> {
    let path = match requested {
        Some(path) => path,
        None => std::env::var_os("HOME")
            .map(PathBuf::from)
            .ok_or_else(|| browse_error("home_unavailable", "the account home is unavailable"))?,
    };
    let canonical = std::fs::canonicalize(&path).map_err(|error| match error.kind() {
        std::io::ErrorKind::NotFound => browse_error("not_found", "the folder does not exist"),
        std::io::ErrorKind::PermissionDenied => {
            browse_error("permission_denied", "the folder cannot be read")
        }
        std::io::ErrorKind::NotADirectory => {
            browse_error("not_a_directory", "path is not a folder")
        }
        _ => browse_error("unreadable", "the folder cannot be read"),
    })?;
    let metadata = std::fs::metadata(&canonical).map_err(|error| match error.kind() {
        std::io::ErrorKind::PermissionDenied => {
            browse_error("permission_denied", "the folder cannot be read")
        }
        _ => browse_error("unreadable", "the folder cannot be read"),
    })?;
    if !metadata.is_dir() {
        return Err(browse_error("not_a_directory", "path is not a folder"));
    }
    let read = std::fs::read_dir(&canonical).map_err(|error| match error.kind() {
        std::io::ErrorKind::PermissionDenied => {
            browse_error("permission_denied", "the folder cannot be read")
        }
        _ => browse_error("unreadable", "the folder cannot be read"),
    })?;
    let mut entries: Vec<(String, String)> = Vec::new();
    let mut truncated = false;
    for item in read {
        let Ok(item) = item else { continue };
        if entries.len() >= MAX_BROWSE_ENTRIES {
            truncated = true;
            break;
        }
        let Ok(file_type) = item.file_type() else {
            continue;
        };
        if !file_type.is_dir() {
            continue;
        }
        let Some(name) = item.file_name().to_str().map(str::to_string) else {
            continue;
        };
        let child = canonical.join(&name);
        let Some(child) = child.to_str() else {
            continue;
        };
        entries.push((name, child.to_string()));
    }
    entries.sort_by_key(|entry| entry.0.to_lowercase());
    let entries: Vec<Value> = entries
        .into_iter()
        .map(|(name, path)| json!({ "name": name, "path": path }))
        .collect();
    let parent = canonical
        .parent()
        .and_then(|parent| parent.to_str())
        .map(str::to_string);
    let path = canonical
        .to_str()
        .ok_or_else(|| browse_error("unreadable", "the folder cannot be read"))?;
    // Any existing directory can be a project root. A broad root stays
    // selectable, with `reason` warning the picker what access it grants.
    let (selectable, mut reason) = match WorkspaceFs::open(&canonical) {
        Ok(_) => (true, None),
        Err(error) => (false, Some(workspace_reason(&error))),
    };
    if selectable {
        reason = workspace_warning(&canonical);
    }
    Ok(json!({
        "path": path,
        "parent": parent,
        "entries": entries,
        "truncated": truncated,
        "selectable": selectable,
        "reason": reason,
    }))
}

fn workspace_warning(canonical: &Path) -> Option<&'static str> {
    if canonical.parent().is_none() {
        return Some("filesystem_root");
    }
    let home = account_home()?.canonicalize().ok()?;
    if canonical == home {
        Some("home_directory")
    } else if home.starts_with(canonical) {
        Some("above_home")
    } else {
        None
    }
}

fn browse_error(reason: &str, message: &str) -> RpcError {
    RpcError::new(FS_DENIED, message).with_data(json!({ "reason": reason }))
}

/// `fs.mkdir`: creates `rel` and any missing parent inside the workspace.
pub async fn mkdir(fs: Arc<WorkspaceFs>, rel: PathBuf) -> Result<Value, RpcError> {
    blocking(move || fs.create_dir_all(&rel)).await?;
    Ok(json!({ "ok": true }))
}

/// `fs.read`: the first [`MAX_READ_BYTES`] of a regular file.
///
/// Only regular files are read. A FIFO or a device would block `open` until a
/// peer appears and pin a blocking-pool thread forever, so the kind is checked
/// with `stat` before the open and confirmed on the opened descriptor. The read
/// itself is bounded to the cap plus one byte, so a file that grows while it is
/// read still cannot exceed the cap.
pub async fn read(fs: Arc<WorkspaceFs>, rel: PathBuf) -> Result<Value, RpcError> {
    let bytes = read_bounded(fs, rel).await?;

    let truncated = bytes.len() > MAX_READ_BYTES;
    let slice = &bytes[..bytes.len().min(MAX_READ_BYTES)];
    let content = match std::str::from_utf8(slice) {
        Ok(text) => text,
        // A truncated read may split a multi-byte character. That is not
        // invalid content, so the partial character is dropped with the frame
        // already reporting `truncated: true`.
        Err(error) if truncated && error.error_len().is_none() => {
            std::str::from_utf8(&slice[..error.valid_up_to()])
                .expect("the prefix before an incomplete sequence is valid UTF-8")
        }
        Err(_) => {
            return Err(RpcError::new(
                INVALID_CONTENT,
                "file content is not valid UTF-8",
            ))
        }
    };
    Ok(json!({ "content": content, "truncated": truncated }))
}

/// The refused kind behind a `fs.read` that names a FIFO, socket, or device.
fn not_a_regular_file() -> RpcError {
    RpcError::new(FS_DENIED, "path is not a regular file")
        .with_data(json!({ "reason": "not_a_regular_file" }))
}

/// Reads at most [`MAX_READ_BYTES`] plus one byte from a regular file.
async fn read_bounded(fs: Arc<WorkspaceFs>, rel: PathBuf) -> Result<Vec<u8>, RpcError> {
    let task = tokio::task::spawn_blocking(move || -> Result<Vec<u8>, RpcError> {
        let metadata = fs.metadata(&rel).map_err(fs_error)?;
        if metadata.is_symlink || !metadata.is_file {
            return Err(not_a_regular_file());
        }
        let file = fs.open_read(&rel).map_err(fs_error)?;
        let opened = file.metadata().map_err(|source| {
            fs_error(WorkspaceError::Io {
                path: rel.clone(),
                source,
            })
        })?;
        if !opened.is_file() {
            return Err(not_a_regular_file());
        }
        let mut bytes = Vec::new();
        file.take(MAX_READ_BYTES as u64 + 1)
            .read_to_end(&mut bytes)
            .map_err(|source| fs_error(WorkspaceError::Io { path: rel, source }))?;
        Ok(bytes)
    })
    .await;
    match task {
        Ok(result) => result,
        Err(error) => Err(RpcError::internal(format!(
            "filesystem operation did not complete: {error}"
        ))),
    }
}

/// Maps a workspace failure onto the filesystem error code.
pub fn fs_error(error: WorkspaceError) -> RpcError {
    let reason = workspace_reason(&error);
    RpcError::new(FS_DENIED, error.to_string()).with_data(json!({ "reason": reason }))
}

fn kind_of(entry: &cottage_security::DirEntry) -> &'static str {
    if entry.is_symlink {
        "symlink"
    } else if entry.is_dir {
        "dir"
    } else if entry.is_file {
        "file"
    } else {
        "other"
    }
}

/// Runs a descriptor operation off the async runtime.
///
/// The workspace gate is a blocking descriptor API, and one frame may name a
/// large directory or file, so every method runs on the blocking pool.
async fn blocking<T, F>(operation: F) -> Result<T, RpcError>
where
    T: Send + 'static,
    F: FnOnce() -> Result<T, WorkspaceError> + Send + 'static,
{
    match tokio::task::spawn_blocking(operation).await {
        Ok(Ok(value)) => Ok(value),
        Ok(Err(error)) => Err(fs_error(error)),
        Err(error) => Err(RpcError::internal(format!(
            "filesystem operation did not complete: {error}"
        ))),
    }
}
