//! Durable per-origin release floors and legacy migration constraints.
//!
//! The floor is stored in a new sibling file (`release-floors.json` by
//! default) and never reuses or deletes the legacy `agent-trust-pins.json`.
//! Every advance takes an exclusive OS lock, reloads, compares, writes a
//! private temp file, fsyncs the file, atomically renames, and fsyncs the
//! directory. Any corrupt, unreadable, or unwritable state fails closed with
//! `release-storage`; there is no in-memory fallback.

use std::collections::BTreeMap;
use std::fs::{File, OpenOptions};
use std::io::Write as _;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use crate::core_proxy::release::{
    canonical_origin, ReleaseError, ReleaseErrorCode, VerifiedRelease,
};

/// The durable floor record for one canonical origin.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct FloorRecord {
    pub version: u8,
    pub sequence: String,
    pub policy_sha256: String,
}

/// The result of one locked compare-and-swap.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum FloorDecision {
    Created { legacy_matches: Vec<LegacyMatch> },
    Advanced,
    Unchanged,
}

/// Which legacy digest encoding matched a policy entry.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct LegacyMatch {
    pub digest: String,
    pub encoding: String,
    pub release_id: String,
}

/// Test-only pending migration descriptor used to seed stores.
#[cfg(test)]
#[derive(Clone, Debug)]
pub struct PendingMigration {
    pub digests: Vec<String>,
}

#[cfg(test)]
impl PendingMigration {
    pub fn complete_for_test(digests: &[String]) -> Self {
        Self {
            digests: digests.to_vec(),
        }
    }
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct FloorFile {
    version: u8,
    floors: BTreeMap<String, FloorRecord>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct PendingOrigin {
    digests: Vec<String>,
    import_complete: bool,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct PendingFile {
    version: u8,
    origins: BTreeMap<String, PendingOrigin>,
}

/// The native owner of release floors and pending legacy migration constraints.
#[derive(Clone, Debug)]
pub struct ReleaseFloors {
    path: PathBuf,
    lock_path: PathBuf,
    pending_path: PathBuf,
    pending_lock_path: PathBuf,
}

impl ReleaseFloors {
    /// Create a floor store. `path` is the new sibling floor file; lock and
    /// pending files are derived beside it.
    pub fn new(path: impl Into<PathBuf>) -> Self {
        let path = path.into();
        let lock_path = path.with_extension("lock");
        let pending_path = path.with_file_name("release-legacy-pending.json");
        let pending_lock_path = pending_path.with_extension("lock");
        Self {
            path,
            lock_path,
            pending_path,
            pending_lock_path,
        }
    }

    pub fn path(&self) -> &Path {
        &self.path
    }

    fn acquire(&self, lock_path: &Path) -> Result<File, ReleaseError> {
        if let Some(parent) = lock_path.parent() {
            std::fs::create_dir_all(parent)
                .map_err(|_| ReleaseError::storage("create floor directory"))?;
        }
        let file = OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .truncate(false)
            .open(lock_path)
            .map_err(|_| ReleaseError::storage("open floor lock"))?;
        file.lock()
            .map_err(|_| ReleaseError::storage("lock floor store"))?;
        Ok(file)
    }

    fn read_floors(&self) -> Result<BTreeMap<String, FloorRecord>, ReleaseError> {
        let bytes = match std::fs::read(&self.path) {
            Ok(bytes) => bytes,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                return Ok(BTreeMap::new())
            }
            Err(_) => return Err(ReleaseError::storage("read floors")),
        };
        let text = std::str::from_utf8(&bytes).map_err(|_| ReleaseError::storage("floors utf8"))?;
        crate::core_proxy::attestation::reject_duplicate_json_keys(text)
            .map_err(|_| ReleaseError::storage("floors duplicate key"))?;
        let file: FloorFile =
            serde_json::from_str(text).map_err(|_| ReleaseError::storage("floors shape"))?;
        if file.version != 1 {
            return Err(ReleaseError::storage("floors version"));
        }
        for (origin, record) in &file.floors {
            validate_floor(origin, record)?;
        }
        Ok(file.floors)
    }

    fn read_pending(&self) -> Result<Option<PendingFile>, ReleaseError> {
        let bytes = match std::fs::read(&self.pending_path) {
            Ok(bytes) => bytes,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            Err(_) => return Err(ReleaseError::storage("read pending legacy")),
        };
        let text = std::str::from_utf8(&bytes)
            .map_err(|_| ReleaseError::storage("pending legacy utf8"))?;
        crate::core_proxy::attestation::reject_duplicate_json_keys(text)
            .map_err(|_| ReleaseError::storage("pending legacy duplicate key"))?;
        let file: PendingFile = serde_json::from_str(text)
            .map_err(|_| ReleaseError::storage("pending legacy shape"))?;
        if file.version != 1 {
            return Err(ReleaseError::storage("pending legacy version"));
        }
        for (origin, entry) in &file.origins {
            validate_origin(origin)?;
            for digest in &entry.digests {
                validate_digest(digest)?;
            }
        }
        Ok(Some(file))
    }

    fn write_durable(&self, path: &Path, bytes: &[u8]) -> Result<(), ReleaseError> {
        let parent = path
            .parent()
            .ok_or_else(|| ReleaseError::storage("store parent missing"))?;
        std::fs::create_dir_all(parent).map_err(|_| ReleaseError::storage("create store dir"))?;
        let name = path
            .file_name()
            .and_then(|name| name.to_str())
            .unwrap_or("release-store");
        let temp = write_new_temp(parent, name, bytes)?;
        std::fs::rename(&temp, path).map_err(|error| {
            let _ = std::fs::remove_file(&temp);
            let _ = error;
            ReleaseError::storage("atomic rename")
        })?;
        sync_directory(parent)
    }

    fn write_floors(&self, floors: &BTreeMap<String, FloorRecord>) -> Result<(), ReleaseError> {
        let file = FloorFile {
            version: 1,
            floors: floors.clone(),
        };
        let body = serde_json::to_vec(&file).map_err(|_| ReleaseError::storage("encode floors"))?;
        self.write_durable(&self.path, &body)
    }

    fn write_pending(&self, pending: &PendingFile) -> Result<(), ReleaseError> {
        let body =
            serde_json::to_vec(pending).map_err(|_| ReleaseError::storage("encode pending"))?;
        self.write_durable(&self.pending_path, &body)
    }

    /// The current durable floor for `origin`, if one exists.
    pub fn current_floor(&self, origin: &str) -> Result<Option<FloorRecord>, ReleaseError> {
        validate_origin(origin)?;
        let floors = self.read_floors()?;
        Ok(floors.get(origin).cloned())
    }

    /// Store pending legacy migration constraints for one canonical origin.
    /// Does not mark bootstrap import complete; admission stays closed until
    /// [`Self::mark_import_complete`] is called for that origin.
    pub fn store_pending_constraints(
        &self,
        origin: &str,
        digests: &[String],
    ) -> Result<(), ReleaseError> {
        validate_origin(origin)?;
        for digest in digests {
            validate_digest(digest)?;
        }
        let _lock = self.acquire(&self.pending_lock_path)?;
        let mut pending = self.read_pending()?.unwrap_or(PendingFile {
            version: 1,
            origins: BTreeMap::new(),
        });
        let entry = pending
            .origins
            .entry(origin.to_string())
            .or_insert(PendingOrigin {
                digests: Vec::new(),
                import_complete: false,
            });
        if entry.import_complete {
            return Ok(());
        }
        for digest in digests {
            if !entry.digests.contains(digest) {
                entry.digests.push(digest.clone());
            }
        }
        entry.digests.sort();
        self.write_pending(&pending)
    }

    /// Mark bootstrap legacy import complete for one canonical origin. The
    /// marker is durable before admission for that origin can proceed.
    pub fn mark_import_complete(&self, origin: &str) -> Result<(), ReleaseError> {
        validate_origin(origin)?;
        let _lock = self.acquire(&self.pending_lock_path)?;
        let mut pending = self
            .read_pending()?
            .ok_or_else(|| ReleaseError::migration_required("legacy import not started"))?;
        let entry = pending
            .origins
            .get_mut(origin)
            .ok_or_else(|| ReleaseError::migration_required("legacy import not started"))?;
        if entry.import_complete {
            return Ok(());
        }
        entry.import_complete = true;
        self.write_pending(&pending)
    }

    /// Test/setup helper: store complete pending constraints for every origin
    /// in `records`; origins with no records are not marked complete.
    pub fn store_import_complete(&self, records: &[(String, String)]) -> Result<(), ReleaseError> {
        let mut grouped: BTreeMap<String, Vec<String>> = BTreeMap::new();
        for (origin, digest) in records {
            validate_origin(origin)?;
            validate_digest(digest)?;
            let entry = grouped.entry(origin.clone()).or_default();
            if !entry.contains(digest) {
                entry.push(digest.clone());
            }
        }
        for (origin, digests) in grouped {
            self.store_pending_constraints(&origin, &digests)?;
            self.mark_import_complete(&origin)?;
        }
        Ok(())
    }

    /// Whether bootstrap import has been marked complete for `origin`.
    pub fn is_import_complete(&self, origin: &str) -> Result<bool, ReleaseError> {
        validate_origin(origin)?;
        Ok(self
            .read_pending()?
            .and_then(|pending| {
                pending
                    .origins
                    .get(origin)
                    .map(|entry| entry.import_complete)
            })
            .unwrap_or(false))
    }

    /// Pending legacy digests currently stored for one origin.
    pub fn pending_digests(&self, origin: &str) -> Result<Vec<String>, ReleaseError> {
        validate_origin(origin)?;
        Ok(self
            .read_pending()?
            .and_then(|pending| {
                pending
                    .origins
                    .get(origin)
                    .map(|entry| entry.digests.clone())
            })
            .unwrap_or_default())
    }

    /// Locked durable compare-and-swap. Private to admission code: callers
    /// cannot pass raw sequence or hash values.
    pub(crate) fn advance(
        &self,
        origin: &str,
        release: &VerifiedRelease,
    ) -> Result<FloorDecision, ReleaseError> {
        validate_origin(origin)?;
        if origin != release.origin() {
            return Err(ReleaseError::mismatch("floor origin mismatch"));
        }
        // Lock order is fixed: floor lock first, then pending lock. Other
        // methods take only the pending lock, so this order cannot deadlock.
        let _lock = self.acquire(&self.lock_path)?;
        let _pending_lock = self.acquire(&self.pending_lock_path)?;
        let mut floors = self.read_floors()?;
        if let Some(existing) = floors.get(origin).cloned() {
            let existing_sequence: u64 = existing
                .sequence
                .parse()
                .map_err(|_| ReleaseError::storage("stored floor sequence"))?;
            let candidate_sequence: u64 = release
                .sequence()
                .parse()
                .map_err(|_| ReleaseError::untrusted("release sequence"))?;
            if candidate_sequence < existing_sequence {
                return Err(ReleaseError::downgrade("lower release sequence"));
            }
            if candidate_sequence == existing_sequence {
                if existing.policy_sha256 != release.policy_sha256() {
                    return Err(ReleaseError::conflict("same sequence different policy"));
                }
                return Ok(FloorDecision::Unchanged);
            }
            floors.insert(
                origin.to_string(),
                FloorRecord {
                    version: 1,
                    sequence: release.sequence().to_string(),
                    policy_sha256: release.policy_sha256().to_string(),
                },
            );
            self.write_floors(&floors)?;
            return Ok(FloorDecision::Advanced);
        }

        let pending = self
            .read_pending()?
            .ok_or_else(|| ReleaseError::migration_required("legacy import not complete"))?;
        let Some(origin_pending) = pending.origins.get(origin) else {
            return Err(ReleaseError::migration_required(
                "legacy import not complete",
            ));
        };
        if !origin_pending.import_complete {
            return Err(ReleaseError::migration_required(
                "legacy import not complete",
            ));
        }
        let (matches, missing) = release.legacy_matches_against(&origin_pending.digests);
        if !missing.is_empty() {
            return Err(ReleaseError::migration_required(
                "policy lacks legacy digest",
            ));
        }
        floors.insert(
            origin.to_string(),
            FloorRecord {
                version: 1,
                sequence: release.sequence().to_string(),
                policy_sha256: release.policy_sha256().to_string(),
            },
        );
        self.write_floors(&floors)?;
        // Clear only this origin's native pending constraints after the floor
        // is durable; legacy stores themselves are untouched.
        let mut cleared = pending;
        cleared.origins.remove(origin);
        self.write_pending(&cleared)?;
        Ok(FloorDecision::Created {
            legacy_matches: matches,
        })
    }

    #[cfg(test)]
    pub(crate) fn seed_floor_for_test(
        &self,
        origin: &str,
        floor: &FloorRecord,
    ) -> Result<(), ReleaseError> {
        validate_origin(origin)?;
        validate_floor(origin, floor)?;
        let _lock = self.acquire(&self.lock_path)?;
        let mut floors = self.read_floors()?;
        floors.insert(origin.to_string(), floor.clone());
        self.write_floors(&floors)?;
        Ok(())
    }

    #[cfg(test)]
    pub(crate) fn seed_pending_for_test(
        &self,
        origin: &str,
        digests: &[String],
    ) -> Result<(), ReleaseError> {
        validate_origin(origin)?;
        for digest in digests {
            validate_digest(digest)?;
        }
        let _lock = self.acquire(&self.pending_lock_path)?;
        let mut pending = self.read_pending()?.unwrap_or(PendingFile {
            version: 1,
            origins: BTreeMap::new(),
        });
        pending.origins.insert(
            origin.to_string(),
            PendingOrigin {
                digests: digests.to_vec(),
                import_complete: true,
            },
        );
        self.write_pending(&pending)
    }
}

fn validate_origin(origin: &str) -> Result<(), ReleaseError> {
    if canonical_origin(origin).as_deref() != Some(origin) {
        return Err(ReleaseError::new(
            ReleaseErrorCode::Storage,
            "floor origin not canonical",
        ));
    }
    Ok(())
}

fn validate_digest(digest: &str) -> Result<(), ReleaseError> {
    if digest.len() != 64
        || !digest
            .bytes()
            .all(|byte| byte.is_ascii_digit() || matches!(byte, b'a'..=b'f'))
    {
        return Err(ReleaseError::new(
            ReleaseErrorCode::Storage,
            "legacy digest shape",
        ));
    }
    Ok(())
}

fn validate_floor(origin: &str, record: &FloorRecord) -> Result<(), ReleaseError> {
    validate_origin(origin)?;
    if record.version != 1 {
        return Err(ReleaseError::storage("floor version"));
    }
    if record.sequence.is_empty()
        || record.sequence.len() > 16
        || record.sequence.starts_with('0')
        || !record.sequence.bytes().all(|byte| byte.is_ascii_digit())
        || record
            .sequence
            .parse::<u64>()
            .map(|value| value == 0 || value > 9_007_199_254_740_991)
            .unwrap_or(true)
    {
        return Err(ReleaseError::storage("floor sequence"));
    }
    validate_digest(&record.policy_sha256).map_err(|_| ReleaseError::storage("floor hash"))
}

fn write_new_temp(parent: &Path, name: &str, bytes: &[u8]) -> Result<PathBuf, ReleaseError> {
    use std::sync::atomic::{AtomicU64, Ordering};
    static TEMP_COUNTER: AtomicU64 = AtomicU64::new(0);
    for _ in 0..128 {
        let counter = TEMP_COUNTER.fetch_add(1, Ordering::Relaxed);
        let temp = parent.join(format!(".{}.tmp.{}.{}", name, std::process::id(), counter));
        let mut file = match create_private_new(&temp) {
            Ok(file) => file,
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(_) => return Err(ReleaseError::storage("create temp file")),
        };
        if file.write_all(bytes).is_err() || file.sync_all().is_err() || file.flush().is_err() {
            drop(file);
            let _ = std::fs::remove_file(&temp);
            return Err(ReleaseError::storage("write temp file"));
        }
        return Ok(temp);
    }
    Err(ReleaseError::storage("create temp file"))
}

#[cfg(unix)]
fn create_private_new(path: &Path) -> std::io::Result<File> {
    use std::os::unix::fs::{OpenOptionsExt as _, PermissionsExt as _};
    let file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .custom_flags(libc::O_NOFOLLOW)
        .open(path)?;
    file.set_permissions(std::fs::Permissions::from_mode(0o600))?;
    Ok(file)
}

#[cfg(not(unix))]
fn create_private_new(path: &Path) -> std::io::Result<File> {
    OpenOptions::new().write(true).create_new(true).open(path)
}

fn sync_directory(path: &Path) -> Result<(), ReleaseError> {
    #[cfg(unix)]
    {
        let dir = File::open(path).map_err(|_| ReleaseError::storage("open store dir"))?;
        dir.sync_all()
            .map_err(|_| ReleaseError::storage("fsync store dir"))?;
        Ok(())
    }
    #[cfg(not(unix))]
    {
        let _ = path;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn floor_file_round_trips_and_is_private() {
        let dir = tempfile::tempdir().unwrap();
        let floors = ReleaseFloors::new(dir.path().join("release-floors.json"));
        let floor = FloorRecord {
            version: 1,
            sequence: "41".to_string(),
            policy_sha256: "a".repeat(64),
        };
        floors
            .seed_floor_for_test("https://core.example", &floor)
            .unwrap();
        assert_eq!(
            floors.current_floor("https://core.example").unwrap(),
            Some(floor)
        );
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt as _;
            let mode = std::fs::metadata(floors.path())
                .unwrap()
                .permissions()
                .mode();
            assert_eq!(mode & 0o777, 0o600);
        }
    }

    #[test]
    fn legacy_import_completion_requires_a_prior_import() {
        let dir = tempfile::tempdir().unwrap();
        let floors = ReleaseFloors::new(dir.path().join("release-floors.json"));
        assert_eq!(
            floors
                .mark_import_complete("https://core.example")
                .unwrap_err()
                .code,
            ReleaseErrorCode::MigrationRequired
        );
        assert!(!floors.is_import_complete("https://core.example").unwrap());
        floors
            .store_pending_constraints("https://core.example", &[])
            .unwrap();
        floors.mark_import_complete("https://core.example").unwrap();
        assert!(floors.is_import_complete("https://core.example").unwrap());
    }

    #[test]
    fn private_temp_creation_rejects_existing_paths_and_symlinks() {
        let dir = tempfile::tempdir().unwrap();
        let existing = dir.path().join("existing");
        std::fs::write(&existing, b"keep").unwrap();
        assert!(create_private_new(&existing).is_err());
        assert_eq!(std::fs::read(&existing).unwrap(), b"keep");

        #[cfg(unix)]
        {
            let target = dir.path().join("target");
            let link = dir.path().join("link");
            std::fs::write(&target, b"untouched").unwrap();
            std::os::unix::fs::symlink(&target, &link).unwrap();
            assert!(create_private_new(&link).is_err());
            assert_eq!(std::fs::read(&target).unwrap(), b"untouched");
        }
    }

    #[test]
    fn legacy_digests_validate_origin_and_shape() {
        let dir = tempfile::tempdir().unwrap();
        let floors = ReleaseFloors::new(dir.path().join("release-floors.json"));
        assert!(floors
            .store_import_complete(&[("https://Core.example".to_string(), "a".repeat(64))])
            .is_err());
        assert!(floors
            .store_import_complete(&[("https://core.example".to_string(), "short".to_string())])
            .is_err());
        floors
            .store_import_complete(&[("https://core.example".to_string(), "a".repeat(64))])
            .unwrap();
    }
}
