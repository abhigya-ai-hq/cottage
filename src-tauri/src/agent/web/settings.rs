//! The persisted "search the web" setting.
//!
//! The setting lives in `agent-web-search.json` under the app data directory,
//! and it is the only switch that enables the web tools: there is no
//! environment variable. A missing file means off. A corrupt file, a version
//! this build does not understand, or a symlink is refused with a warning and
//! treated as off, so a damaged file can never turn the tools on.
//!
//! The value is mirrored in a process-wide atomic. The app loads it during
//! setup, before any session exists, and the settings command updates the file
//! first and the atomic only after the save succeeds.

use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};

use serde::{Deserialize, Serialize};

/// The file name under the app data directory.
const FILE: &str = "agent-web-search.json";

/// The only file layout this build understands.
const VERSION: u32 = 1;

/// The user-facing failure. It never names a path.
const SAVE_FAILURE: &str = "Web search could not be saved.";

/// The value the rest of the process reads.
static PREFERENCE: AtomicBool = AtomicBool::new(false);

#[derive(Debug, Serialize, Deserialize)]
struct Stored {
    version: u32,
    web_search: bool,
}

/// Whether the person has turned web search and page reading on.
pub fn preference() -> bool {
    PREFERENCE.load(Ordering::SeqCst)
}

/// Mirror a loaded or just-saved value for the rest of the process.
pub fn set_preference(enabled: bool) {
    PREFERENCE.store(enabled, Ordering::SeqCst);
}

/// Load the saved setting from the app data directory.
///
/// Every failure is off with a logged reason; this never panics and never
/// leaves a session without an answer.
pub fn load(app: &tauri::AppHandle) -> bool {
    let path = match app_data_file(app) {
        Ok(path) => path,
        Err(error) => {
            log::warn!("Could not resolve the agent web search settings directory: {error}");
            return false;
        }
    };
    load_from(&path)
}

/// Persist the setting, then let the caller mirror it.
pub fn save(app: &tauri::AppHandle, enabled: bool) -> Result<(), String> {
    let path = app_data_file(app).map_err(|error| {
        log::warn!("Could not resolve the agent web search settings directory: {error}");
        SAVE_FAILURE.to_string()
    })?;
    save_to(&path, enabled)
}

/// The file path itself, split from the app handle so it can be tested.
fn app_data_file(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    use tauri::Manager;
    app.path()
        .app_data_dir()
        .map(|directory| directory.join(FILE))
        .map_err(|error| error.to_string())
}

/// Read the setting, treating anything but a regular version-1 file as off.
fn load_from(path: &Path) -> bool {
    let metadata = match std::fs::symlink_metadata(path) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return false,
        Err(error) => {
            log::warn!("Could not read the agent web search settings: {error}");
            return false;
        }
    };
    if metadata.file_type().is_symlink() {
        log::warn!("The agent web search settings file is a symlink; ignoring it");
        return false;
    }
    if !metadata.file_type().is_file() {
        log::warn!("The agent web search settings path is not a file; ignoring it");
        return false;
    }
    let contents = match std::fs::read_to_string(path) {
        Ok(contents) => contents,
        Err(error) => {
            log::warn!("Could not read the agent web search settings: {error}");
            return false;
        }
    };
    match serde_json::from_str::<Stored>(&contents) {
        Ok(stored) if stored.version == VERSION => stored.web_search,
        Ok(stored) => {
            log::warn!(
                "The agent web search settings have an unknown version {}; ignoring them",
                stored.version
            );
            false
        }
        Err(error) => {
            log::warn!("The agent web search settings are not readable: {error}");
            false
        }
    }
}

/// Write the setting atomically and privately.
///
/// The bytes go to a fresh sibling file created with `O_EXCL` and mode `0600`,
/// are flushed, and are renamed over the target. A failure removes the temp
/// file and leaves the previous setting in place.
fn save_to(path: &Path, enabled: bool) -> Result<(), String> {
    let parent = path.parent().ok_or_else(|| {
        log::warn!("The agent web search settings path has no parent directory");
        SAVE_FAILURE.to_string()
    })?;
    if let Err(error) = std::fs::create_dir_all(parent) {
        log::warn!("Could not create the agent web search settings directory: {error}");
        return Err(SAVE_FAILURE.to_string());
    }

    let stored = Stored {
        version: VERSION,
        web_search: enabled,
    };
    let mut bytes = serde_json::to_vec_pretty(&stored).map_err(|error| {
        log::warn!("Could not encode the agent web search settings: {error}");
        SAVE_FAILURE.to_string()
    })?;
    bytes.push(b'\n');

    let temp = temp_path(path);
    let result = write_private(&temp, &bytes).and_then(|()| std::fs::rename(&temp, path));
    match result {
        Ok(()) => Ok(()),
        Err(error) => {
            log::warn!("Could not save the agent web search settings: {error}");
            let _ = std::fs::remove_file(&temp);
            Err(SAVE_FAILURE.to_string())
        }
    }
}

/// Create the temp file exclusively with owner-only permissions.
fn write_private(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = options.open(path)?;
    file.write_all(bytes)?;
    file.sync_all()
}

/// A sibling name that cannot collide with another save in this process.
fn temp_path(path: &Path) -> PathBuf {
    static NEXT: AtomicU64 = AtomicU64::new(0);
    let name = path
        .file_name()
        .map(|name| name.to_string_lossy().into_owned())
        .unwrap_or_else(|| FILE.to_string());
    let nonce = NEXT.fetch_add(1, Ordering::Relaxed);
    path.with_file_name(format!("{name}.tmp-{}-{nonce}", std::process::id()))
}

/// Helpers for tests that change the process-wide preference.
#[cfg(test)]
pub(crate) mod test_support {
    use super::{preference, set_preference};
    use std::sync::{Mutex, MutexGuard};

    /// The preference is process-wide, so a test that changes it must hold this
    /// for the whole check. A panic in another test cannot poison the check
    /// permanently.
    static LOCK: Mutex<()> = Mutex::new(());

    pub(crate) fn lock() -> MutexGuard<'static, ()> {
        LOCK.lock().unwrap_or_else(|error| error.into_inner())
    }

    /// Restores the previous preference on drop, even on a panic.
    pub(crate) struct PreferenceGuard(bool);

    impl PreferenceGuard {
        pub(crate) fn set(enabled: bool) -> Self {
            let previous = preference();
            set_preference(enabled);
            Self(previous)
        }
    }

    impl Drop for PreferenceGuard {
        fn drop(&mut self) {
            set_preference(self.0);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::test_support::{lock, PreferenceGuard};
    use super::*;

    fn file(dir: &Path) -> PathBuf {
        dir.join(FILE)
    }

    #[test]
    fn the_default_preference_is_off() {
        // Read through the guard so another test cannot leave it on.
        let _lock = lock();
        let _guard = PreferenceGuard::set(false);
        assert!(!preference());
    }

    #[test]
    fn a_missing_file_is_off() {
        let dir = tempfile::tempdir().unwrap();
        assert!(!load_from(&file(dir.path())));
    }

    #[test]
    fn a_corrupt_file_is_off() {
        let dir = tempfile::tempdir().unwrap();
        let path = file(dir.path());
        std::fs::write(&path, "{ not json").unwrap();
        assert!(!load_from(&path));
    }

    #[test]
    fn a_future_version_is_off_even_when_it_says_on() {
        let dir = tempfile::tempdir().unwrap();
        let path = file(dir.path());
        std::fs::write(&path, r#"{"version":2,"web_search":true}"#).unwrap();
        assert!(!load_from(&path));
    }

    #[test]
    fn a_saved_value_is_read_back_privately() {
        let dir = tempfile::tempdir().unwrap();
        let path = file(dir.path());
        save_to(&path, true).expect("the setting is saved");
        assert!(load_from(&path), "a second reader sees the saved value");
        let saved = std::fs::read_to_string(&path).unwrap();
        assert!(saved.contains("\"web_search\": true"), "{saved}");
        assert!(saved.contains("\"version\": 1"), "{saved}");

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(&path).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o600, "the settings file is owner-only");
        }

        let names: Vec<String> = std::fs::read_dir(dir.path())
            .unwrap()
            .map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned())
            .collect();
        assert_eq!(names, vec![FILE.to_string()], "no temp file is left");

        save_to(&path, false).expect("the setting is saved");
        assert!(!load_from(&path));
    }

    #[cfg(unix)]
    #[test]
    fn a_symlinked_file_is_refused() {
        let dir = tempfile::tempdir().unwrap();
        let target = dir.path().join("elsewhere.json");
        std::fs::write(&target, r#"{"version":1,"web_search":true}"#).unwrap();
        let path = file(dir.path());
        std::os::unix::fs::symlink(&target, &path).unwrap();

        assert!(!load_from(&path), "a symlink cannot enable web search");
        assert!(target.exists(), "the load does not follow or remove it");
    }

    #[cfg(unix)]
    #[test]
    fn a_failed_save_keeps_the_previous_file() {
        use std::os::unix::fs::PermissionsExt;

        let dir = tempfile::tempdir().unwrap();
        let path = file(dir.path());
        save_to(&path, true).expect("the first save works");
        let previous = std::fs::read(&path).unwrap();

        let mode = std::fs::metadata(dir.path()).unwrap().permissions().mode();
        std::fs::set_permissions(dir.path(), std::fs::Permissions::from_mode(0o500)).unwrap();
        let result = save_to(&path, false);
        std::fs::set_permissions(dir.path(), std::fs::Permissions::from_mode(mode)).unwrap();

        assert!(result.is_err(), "a save without a writable directory fails");
        assert_eq!(
            std::fs::read(&path).unwrap(),
            previous,
            "the value is unchanged"
        );
        assert!(load_from(&path), "the old value still reads back");
    }

    #[test]
    fn the_preference_round_trips_through_the_atomic() {
        let _lock = lock();
        let _guard = PreferenceGuard::set(false);
        assert!(!preference());
        set_preference(true);
        assert!(preference());
    }
}
