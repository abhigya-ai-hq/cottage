//! Content-addressed staging for bundled TinyASR resources.
//!
//! The app bundle carries the verified `en.tzf`, `silero_vad.onnx` and licence
//! files. On Android the bundle lives inside the APK and has no ordinary file
//! path; the shared dictation core also expects stable filesystem paths. This
//! crate resolves a bundled resource through Tauri's path resolver, stages it
//! into persistent app-local storage under its pinned SHA-256, and verifies
//! the staged copy on every reuse.
//!
//! Staging never trusts a pre-existing filename: the destination path embeds
//! the expected SHA-256, an existing file is hashed before use, a mismatching
//! file is deleted and rematerialised once, symlinks and non-files are
//! rejected, and new bytes land through a temp file plus atomic rename in the
//! same directory. Every failure is `model-invalid`; the caller never receives
//! an unverified path.
//!
//! This function does blocking file I/O and is callable from any thread; call
//! it off the UI thread.

use std::fs;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};

use dictation_core::DictationError;
use sha2::{Digest, Sha256};
use tauri::path::BaseDirectory;
use tauri::{AppHandle, Manager, Runtime};

/// Resolve a bundled TinyASR resource and stage it under the app-local
/// persistent data directory:
///
/// `dictation-models/tinyasr/<expected_sha256>/<asset_name>`
///
/// `asset_name` is a plain file name (no path separators) and the bundled
/// resource is read from `models/tinyasr/<asset_name>` under Tauri's resource
/// directory. `expected_sha256` is the pinned lowercase SHA-256 hex.
pub fn materialize<R: Runtime>(
    app: &AppHandle<R>,
    asset_name: &str,
    expected_sha256: &str,
) -> Result<PathBuf, DictationError> {
    validate_asset_name(asset_name)?;
    validate_sha256(expected_sha256)?;

    let resource = app
        .path()
        .resolve(
            format!("models/tinyasr/{asset_name}"),
            BaseDirectory::Resource,
        )
        .map_err(|error| {
            DictationError::model_invalid(format!(
                "cannot resolve bundled TinyASR resource {asset_name}: {error}"
            ))
        })?;
    let local_data = app.path().app_local_data_dir().map_err(|error| {
        DictationError::model_invalid(format!("cannot resolve app-local data directory: {error}"))
    })?;

    materialize_resolved(&resource, &local_data, asset_name, expected_sha256)
}

/// Testable inner implementation: stage `source` into
/// `app_local_data_dir/dictation-models/tinyasr/<expected_sha256>/<asset_name>`.
///
/// `app_local_data_dir` is the persistent app-local root Tauri returns from
/// `app_local_data_dir()` (never the evictable cache directory).
pub fn materialize_resolved(
    source: &Path,
    app_local_data_dir: &Path,
    asset_name: &str,
    expected_sha256: &str,
) -> Result<PathBuf, DictationError> {
    validate_asset_name(asset_name)?;
    validate_sha256(expected_sha256)?;

    let root = app_local_data_dir
        .join("dictation-models")
        .join("tinyasr")
        .join(expected_sha256);
    let target = root.join(asset_name);

    // Verify before reuse. Symlinks are rejected outright, never followed or
    // deleted; a regular file that mismatches is stale and removed.
    match fs::symlink_metadata(&target) {
        Ok(metadata) if metadata.file_type().is_symlink() => {
            return Err(DictationError::model_invalid(format!(
                "staged TinyASR asset {} is a symlink",
                target.display()
            )));
        }
        Ok(metadata) if !metadata.is_file() => {
            return Err(DictationError::model_invalid(format!(
                "staged TinyASR asset {} is not a regular file",
                target.display()
            )));
        }
        Ok(_) => {
            if file_matches(&target, expected_sha256) {
                return Ok(target);
            }
            fs::remove_file(&target).map_err(|error| {
                DictationError::model_invalid(format!(
                    "cannot replace mismatched staged TinyASR asset {}: {error}",
                    target.display()
                ))
            })?;
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(error) => {
            return Err(DictationError::model_invalid(format!(
                "cannot inspect staged TinyASR asset {}: {error}",
                target.display()
            )));
        }
    }

    // Verify the bundled source before writing anything. Missing, symlinked,
    // non-file or mismatching resources never create a destination file.
    let source_metadata = fs::symlink_metadata(source).map_err(|error| {
        DictationError::model_invalid(format!(
            "bundled TinyASR resource {} is unavailable: {error}",
            source.display()
        ))
    })?;
    if source_metadata.file_type().is_symlink() {
        return Err(DictationError::model_invalid(format!(
            "bundled TinyASR resource {} is a symlink",
            source.display()
        )));
    }
    if !source_metadata.is_file() {
        return Err(DictationError::model_invalid(format!(
            "bundled TinyASR resource {} is not a regular file",
            source.display()
        )));
    }
    let bytes = fs::read(source).map_err(|error| {
        DictationError::model_invalid(format!(
            "cannot read bundled TinyASR resource {}: {error}",
            source.display()
        ))
    })?;
    let actual_source = sha256_hex(&bytes);
    if actual_source != expected_sha256 {
        return Err(DictationError::model_invalid(format!(
            "bundled TinyASR resource {} SHA-256 mismatch: expected {expected_sha256}, got {actual_source}",
            source.display()
        )));
    }

    ensure_directory(&root)?;

    // Write through a same-directory temp file and atomic rename. A leftover
    // temp from an interrupted run is ignored (and never picked up as the
    // destination because its name is not the asset name).
    let mut temporary = tempfile::Builder::new()
        .prefix(".tinyasr-tmp-")
        .tempfile_in(&root)
        .map_err(|error| {
            DictationError::model_invalid(format!(
                "cannot create temp file for {}: {error}",
                target.display()
            ))
        })?;
    temporary.write_all(&bytes).map_err(|error| {
        DictationError::model_invalid(format!(
            "cannot write temp file for {}: {error}",
            target.display()
        ))
    })?;
    temporary.as_file().sync_all().map_err(|error| {
        DictationError::model_invalid(format!(
            "cannot sync temp file for {}: {error}",
            target.display()
        ))
    })?;
    temporary.persist(&target).map_err(|error| {
        DictationError::model_invalid(format!(
            "cannot install staged TinyASR asset {}: {}",
            target.display(),
            error.error
        ))
    })?;

    // Re-verify the installed file once. If it still does not match after the
    // single rematerialisation, remove it and fail; never loop or hand back a
    // mismatching path.
    let installed = fs::read(&target).map_err(|error| {
        DictationError::model_invalid(format!(
            "cannot verify installed TinyASR asset {}: {error}",
            target.display()
        ))
    })?;
    let actual_target = sha256_hex(&installed);
    if actual_target != expected_sha256 {
        let _ = fs::remove_file(&target);
        return Err(DictationError::model_invalid(format!(
            "staged TinyASR asset {} SHA-256 mismatch after rematerialisation: expected {expected_sha256}, got {actual_target}",
            target.display()
        )));
    }

    Ok(target)
}

fn validate_asset_name(asset_name: &str) -> Result<(), DictationError> {
    let valid = !asset_name.is_empty()
        && asset_name != "."
        && asset_name != ".."
        && !asset_name.contains('/')
        && !asset_name.contains('\\')
        && !asset_name.contains('\0');
    if valid {
        Ok(())
    } else {
        Err(DictationError::model_invalid(format!(
            "invalid TinyASR asset name {asset_name:?}"
        )))
    }
}

fn validate_sha256(expected_sha256: &str) -> Result<(), DictationError> {
    let valid = expected_sha256.len() == 64
        && expected_sha256
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b));
    if valid {
        Ok(())
    } else {
        Err(DictationError::model_invalid(format!(
            "invalid TinyASR asset SHA-256 {expected_sha256:?}"
        )))
    }
}

fn ensure_directory(path: &Path) -> Result<(), DictationError> {
    match fs::symlink_metadata(path) {
        Ok(metadata) if metadata.file_type().is_symlink() => Err(DictationError::model_invalid(
            format!("staged TinyASR directory {} is a symlink", path.display()),
        )),
        Ok(metadata) if !metadata.is_dir() => Err(DictationError::model_invalid(format!(
            "staged TinyASR path {} is not a directory",
            path.display()
        ))),
        Ok(_) => Ok(()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            fs::create_dir_all(path).map_err(|error| {
                DictationError::model_invalid(format!(
                    "cannot create staged TinyASR directory {}: {error}",
                    path.display()
                ))
            })
        }
        Err(error) => Err(DictationError::model_invalid(format!(
            "cannot inspect staged TinyASR directory {}: {error}",
            path.display()
        ))),
    }
}

fn file_matches(path: &Path, expected_sha256: &str) -> bool {
    let Ok(file) = fs::File::open(path) else {
        return false;
    };
    let Ok(actual) = sha256_hex_reader(file) else {
        return false;
    };
    actual == expected_sha256
}

fn sha256_hex(bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    hex_encode(hasher.finalize())
}

fn sha256_hex_reader(mut reader: impl Read) -> std::io::Result<String> {
    let mut hasher = Sha256::new();
    let mut buffer = [0_u8; 64 * 1024];
    loop {
        let read = reader.read(&mut buffer)?;
        if read == 0 {
            break;
        }
        hasher.update(&buffer[..read]);
    }
    Ok(hex_encode(hasher.finalize()))
}

fn hex_encode(bytes: impl AsRef<[u8]>) -> String {
    let bytes = bytes.as_ref();
    let mut out = String::with_capacity(bytes.len() * 2);
    for byte in bytes {
        use std::fmt::Write as _;
        let _ = write!(&mut out, "{byte:02x}");
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    const ASSET: &str = "en.tzf";

    fn sha(bytes: &[u8]) -> String {
        sha256_hex(bytes)
    }

    fn setup() -> (tempfile::TempDir, PathBuf, PathBuf, String) {
        let dir = tempfile::tempdir().unwrap();
        let source_dir = dir.path().join("bundle");
        let local_dir = dir.path().join("local");
        fs::create_dir_all(&source_dir).unwrap();
        fs::create_dir_all(&local_dir).unwrap();
        let source = source_dir.join(ASSET);
        let bytes = b"verified tinyasr model payload";
        fs::write(&source, bytes).unwrap();
        (dir, source, local_dir, sha(bytes))
    }

    #[test]
    fn stages_content_addressed_file_then_reuses_verified_copy() {
        let (_dir, source, local, expected) = setup();
        let first = materialize_resolved(&source, &local, ASSET, &expected).unwrap();
        assert_eq!(
            first,
            local
                .join("dictation-models")
                .join("tinyasr")
                .join(&expected)
                .join(ASSET)
        );
        assert_eq!(fs::read(&first).unwrap(), b"verified tinyasr model payload");

        // Once staged, the bundled source is no longer needed: reuse must
        // verify and return the staged copy without reading the resource.
        fs::remove_file(&source).unwrap();
        let second = materialize_resolved(&source, &local, ASSET, &expected).unwrap();
        assert_eq!(second, first);
        assert_eq!(fs::read(&second).unwrap(), b"verified tinyasr model payload");
    }

    #[test]
    fn mismatched_cached_file_is_deleted_and_rematerialised() {
        let (_dir, source, local, expected) = setup();
        let target = materialize_resolved(&source, &local, ASSET, &expected).unwrap();
        fs::write(&target, b"corrupted cache contents").unwrap();

        let recovered = materialize_resolved(&source, &local, ASSET, &expected).unwrap();
        assert_eq!(recovered, target);
        assert_eq!(fs::read(&recovered).unwrap(), b"verified tinyasr model payload");
    }

    #[test]
    fn corrupt_source_is_rejected_before_creating_cached_file() {
        let (_dir, source, local, expected) = setup();
        fs::write(&source, b"wrong bytes").unwrap();
        let error = materialize_resolved(&source, &local, ASSET, &expected).unwrap_err();
        assert_eq!(error.code(), "model-invalid");
        let target = local
            .join("dictation-models")
            .join("tinyasr")
            .join(&expected)
            .join(ASSET);
        assert!(!target.exists());
    }

    #[test]
    fn mismatched_cache_with_corrupt_source_fails_and_drops_stale_file() {
        let (_dir, source, local, expected) = setup();
        let target = materialize_resolved(&source, &local, ASSET, &expected).unwrap();
        fs::write(&target, b"bad cache").unwrap();
        fs::write(&source, b"bad source").unwrap();
        let error = materialize_resolved(&source, &local, ASSET, &expected).unwrap_err();
        assert_eq!(error.code(), "model-invalid");
        assert!(!target.exists());
    }

    #[test]
    fn missing_resource_is_model_invalid() {
        let (_dir, source, local, expected) = setup();
        fs::remove_file(&source).unwrap();
        let error = materialize_resolved(&source, &local, ASSET, &expected).unwrap_err();
        assert_eq!(error.code(), "model-invalid");
        assert!(error.message().contains("unavailable"));
    }

    #[test]
    fn directory_resource_is_model_invalid() {
        let (_dir, source, local, expected) = setup();
        fs::remove_file(&source).unwrap();
        fs::create_dir(&source).unwrap();
        let error = materialize_resolved(&source, &local, ASSET, &expected).unwrap_err();
        assert_eq!(error.code(), "model-invalid");
        assert!(error.message().contains("not a regular file"));
    }

    #[test]
    fn interrupted_temp_file_is_ignored() {
        let (_dir, source, local, expected) = setup();
        let root = local
            .join("dictation-models")
            .join("tinyasr")
            .join(&expected);
        fs::create_dir_all(&root).unwrap();
        fs::write(root.join(".tinyasr-tmp-interrupted"), b"partial").unwrap();

        let target = materialize_resolved(&source, &local, ASSET, &expected).unwrap();
        assert_eq!(target, root.join(ASSET));
        assert_eq!(fs::read(&target).unwrap(), b"verified tinyasr model payload");
        assert_eq!(
            fs::read(root.join(".tinyasr-tmp-interrupted")).unwrap(),
            b"partial",
            "a leftover temp is ignored, never treated as the asset"
        );
    }

    #[test]
    fn invalid_names_and_hashes_are_rejected() {
        let (_dir, source, local, expected) = setup();
        for name in ["", ".", "..", "../en.tzf", "nested/en.tzf", "nested\\en.tzf"] {
            let error = materialize_resolved(&source, &local, name, &expected).unwrap_err();
            assert_eq!(error.code(), "model-invalid", "name {name:?}");
        }
        for bad_hash in [
            "",
            "abc",
            "90099A89382206519D84202A902D818CAC6779187932E2B1F4571C48BA314574",
            "90099a89382206519d84202a902d818cac6779187932e2b1f4571c48ba31457z",
        ] {
            let error = materialize_resolved(&source, &local, ASSET, bad_hash).unwrap_err();
            assert_eq!(error.code(), "model-invalid", "hash {bad_hash:?}");
        }
    }

    #[test]
    fn directory_at_cached_path_is_rejected_not_replaced() {
        let (_dir, source, local, expected) = setup();
        let target = local
            .join("dictation-models")
            .join("tinyasr")
            .join(&expected)
            .join(ASSET);
        fs::create_dir_all(&target).unwrap();
        let error = materialize_resolved(&source, &local, ASSET, &expected).unwrap_err();
        assert_eq!(error.code(), "model-invalid");
        assert!(error.message().contains("not a regular file"));
        assert!(target.is_dir());
    }

    #[cfg(unix)]
    #[test]
    fn symlinked_source_and_target_are_rejected() {
        use std::os::unix::fs::symlink;

        let (dir, source, local, expected) = setup();
        let real_source = dir.path().join("real.tzf");
        fs::rename(&source, &real_source).unwrap();
        symlink(&real_source, &source).unwrap();
        let error = materialize_resolved(&source, &local, ASSET, &expected).unwrap_err();
        assert_eq!(error.code(), "model-invalid");
        assert!(error.message().contains("symlink"));

        // A symlink where the staged file belongs is rejected and left alone,
        // even if it points at bytes that would match.
        let root = local
            .join("dictation-models")
            .join("tinyasr")
            .join(&expected);
        fs::create_dir_all(&root).unwrap();
        let target = root.join(ASSET);
        let outside = dir.path().join("outside.tzf");
        fs::write(&outside, b"verified tinyasr model payload").unwrap();
        symlink(&outside, &target).unwrap();
        let error = materialize_resolved(&real_source, &local, ASSET, &expected).unwrap_err();
        assert_eq!(error.code(), "model-invalid");
        assert!(error.message().contains("symlink"));
        assert!(fs::symlink_metadata(&target).unwrap().file_type().is_symlink());
    }
}
