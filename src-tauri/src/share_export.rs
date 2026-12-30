//! Saves one file through the iOS share sheet.
//!
//! The renderer supplies the file name and the bytes; the command writes them
//! into a private per-share directory, presents `UIActivityViewController`, and
//! resolves `true` only when the user completes an activity without an error.
//!
//! **The temporary file is not deleted when the sheet closes.** “Save to
//! Files”, AirDrop and share extensions may still read or copy the source file
//! after the activity completes; deleting the only copy there can produce an
//! empty destination with no error. A normal completion therefore leaves the
//! directory for the sweep.
//!
//! Cleanup is bounded but deferred: each new share and each app launch sweep
//! `cache/share/*` entries older than one hour, so an active sheet can never be
//! swept. A process kill leaves a 0600 file in the app cache until that sweep.
//! Failures before presentation remove their own directory immediately; a
//! timeout leaves the directory for the sweep and releases the share lock.
//!
//! This is the iOS mechanism behind the shared `FilePort`. It accepts no path,
//! reaches no network, and stores no credential.

use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime};

use block2::RcBlock;
use objc2::rc::Retained;
use objc2::runtime::{AnyObject, Bool};
use objc2::{MainThreadMarker, MainThreadOnly};
use objc2_foundation::{NSArray, NSError, NSString, NSURL};
use objc2_ui_kit::{UIActivityType, UIActivityViewController, UIApplication, UIViewController};
use tauri::Manager;

use crate::export_save::{check_file_name, write_export, MAX_EXPORT_BYTES};

/// One sheet at a time, like the desktop save dialog's lock.
static SHARE_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

/// A sheet that never calls its completion handler must not pin the lock. The
/// directory is left for the sweep because the sheet may still be on screen.
const SHARE_TIMEOUT: Duration = Duration::from_secs(5 * 60);

/// An entry this old cannot belong to an active sheet; the next share or
/// launch may remove it. One hour is far longer than any share takes.
const SHARE_STALE_AFTER: Duration = Duration::from_secs(60 * 60);

/// What the sheet reported. The variant decides cleanup: a failure before the
/// sheet is presented leaves nothing to keep; a completion or a late error may
/// still be reading the file.
enum ShareResult {
    /// The user completed or dismissed an activity. Leave the file for the
    /// extension and let the sweep remove it later.
    Completed(bool),
    /// The sheet was never presented (no window, no anchor, no main thread).
    PresentFailed(String),
    /// An activity reported an NSError after presentation. Leave the file: a
    /// destination may already be reading it.
    ActivityFailed,
}

fn share_root(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    Ok(app
        .path()
        .app_cache_dir()
        .map_err(|_| "share-failed".to_string())?
        .join("share"))
}

fn share_directory(root: &Path) -> PathBuf {
    let unique = SystemTime::now()
        .duration_since(SystemTime::UNIX_EPOCH)
        .map(|duration| duration.as_nanos())
        .unwrap_or(0);
    root.join(format!("{}-{unique}", std::process::id()))
}

fn remove_share_directory(directory: &Path) {
    if let Err(error) = std::fs::remove_dir_all(directory) {
        log::warn!("Failed to remove the failed share directory: {error}");
    }
}

fn is_stale(path: &Path) -> bool {
    let Ok(modified) = std::fs::metadata(path).and_then(|metadata| metadata.modified()) else {
        return false;
    };
    match SystemTime::now().duration_since(modified) {
        Ok(age) => age > SHARE_STALE_AFTER,
        // A clock that moved backwards must not make a fresh file look stale.
        Err(_) => false,
    }
}

/// Removes cache entries a previous process (or an earlier share) left behind.
/// Callers hold `SHARE_LOCK`, so no live sheet owns these paths.
fn sweep_stale_shares(root: &Path) {
    let entries = match std::fs::read_dir(root) {
        Ok(entries) => entries,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return,
        Err(error) => {
            log::warn!("Failed to read the share cache: {error}");
            return;
        }
    };

    for entry in entries.flatten() {
        let path = entry.path();
        if !is_stale(&path) {
            continue;
        }
        let result = if path.is_dir() {
            std::fs::remove_dir_all(&path)
        } else {
            std::fs::remove_file(&path)
        };
        if let Err(error) = result {
            log::warn!("Failed to sweep a stale share file: {error}");
        }
    }
}

/// Startup hook. A kill cannot run cleanup code, so launch removes whatever a
/// previous process left once it is old enough to be unreferenced.
pub(crate) fn sweep_share_cache(app: &tauri::AppHandle) {
    let Ok(root) = share_root(app) else {
        return;
    };
    sweep_stale_shares(&root);
}

fn build_share_sheet(
    path: &Path,
) -> Result<
    (
        Retained<UIActivityViewController>,
        Retained<UIViewController>,
    ),
    String,
> {
    #[allow(deprecated)]
    let window = {
        let marker = MainThreadMarker::new().ok_or_else(|| "share-failed".to_string())?;
        let application = UIApplication::sharedApplication(marker);
        application
            .keyWindow()
            .or_else(|| application.windows().firstObject())
            .ok_or_else(|| "no-window".to_string())?
    };
    let marker = MainThreadMarker::new().ok_or_else(|| "share-failed".to_string())?;
    let root = window
        .rootViewController()
        .ok_or_else(|| "no-window".to_string())?;
    let presenter = root.presentedViewController().unwrap_or(root);
    // iPad presents this controller in a popover and throws when it has no
    // anchor. Refuse before presenting rather than risk an unanchored sheet.
    let anchor = presenter.view().ok_or_else(|| "share-failed".to_string())?;

    let path_string = path.to_str().ok_or_else(|| "share-failed".to_string())?;
    let url = NSURL::fileURLWithPath(&NSString::from_str(path_string));
    // `NSArray` takes objects; a URL is one, so the two superclass steps are
    // the type system's way of saying so.
    let item: Retained<AnyObject> = url.into_super().into_super();
    let items = NSArray::from_retained_slice(&[item]);

    // SAFETY: `items` holds one file URL and no application activities, which
    // is exactly the initializer's contract.
    let activity = unsafe {
        UIActivityViewController::initWithActivityItems_applicationActivities(
            UIActivityViewController::alloc(marker),
            &items,
            None,
        )
    };

    if let Some(popover) = activity.popoverPresentationController() {
        let bounds = anchor.bounds();
        let mut rect = bounds;
        rect.origin.x = bounds.size.width / 2.0;
        rect.origin.y = bounds.size.height / 2.0;
        rect.size.width = 1.0;
        rect.size.height = 1.0;
        popover.setSourceView(Some(&anchor));
        popover.setSourceRect(rect);
    }

    Ok((activity, presenter))
}

/// Presents the sheet on the main thread. A build failure is sent back with its
/// fixed code so the command removes the directory it wrote.
fn present_share_sheet(path: &Path, sender: tokio::sync::oneshot::Sender<ShareResult>) {
    let (activity, presenter) = match build_share_sheet(path) {
        Ok(sheet) => sheet,
        Err(code) => {
            log::warn!("Failed to build the share sheet: {code}");
            let _ = sender.send(ShareResult::PresentFailed(code));
            return;
        }
    };

    let handler = RcBlock::new({
        // The oneshot sender is consumed by `send`, while the block's `Fn`
        // contract allows repeated calls. A mutex lets the first call take it
        // and every later call become a no-op.
        let sender = std::sync::Mutex::new(Some(sender));
        move |_activity: *mut UIActivityType,
              completed: Bool,
              _items: *mut NSArray,
              error: *mut NSError| {
            let taken = sender.lock().ok().and_then(|mut slot| slot.take());
            if let Some(sender) = taken {
                // An activity that reports an error did not complete, even if
                // `completed` says otherwise; never report it as shared.
                let outcome = if error.is_null() {
                    ShareResult::Completed(completed.as_bool())
                } else {
                    ShareResult::ActivityFailed
                };
                let _ = sender.send(outcome);
            }
        }
    });
    let handler_ptr: *mut block2::DynBlock<
        dyn Fn(*mut UIActivityType, Bool, *mut NSArray, *mut NSError),
    > = &*handler as *const _ as *mut _;

    // SAFETY: the block matches the documented completion signature and is
    // copied by the controller, so it outlives this call.
    unsafe { activity.setCompletionWithItemsHandler(handler_ptr) };

    presenter.presentViewController_animated_completion(&activity, true, None);
}

/// Shares one file and reports whether the user completed an activity.
/// `Ok(false)` means the sheet was dismissed and nothing left the app.
#[tauri::command]
pub async fn share_export(
    app: tauri::AppHandle,
    window: tauri::WebviewWindow,
    file_name: String,
    contents: String,
) -> Result<bool, String> {
    if window.label() != "main" {
        return Err("share-failed".into());
    }
    check_file_name(&file_name)?;
    if contents.trim().is_empty() {
        return Err("empty".into());
    }
    if contents.len() > MAX_EXPORT_BYTES {
        return Err("too-large".into());
    }

    let _guard = SHARE_LOCK
        .try_lock()
        .map_err(|_| "share-open".to_string())?;

    let root = share_root(&app)?;
    std::fs::create_dir_all(&root).map_err(|_| "share-failed".to_string())?;
    sweep_stale_shares(&root);

    let directory = share_directory(&root);
    std::fs::create_dir_all(&directory).map_err(|_| "share-failed".to_string())?;
    let path = directory.join(&file_name);
    if let Err(error) = write_export(&path, &contents) {
        remove_share_directory(&directory);
        return Err(error);
    }

    let (sender, receiver) = tokio::sync::oneshot::channel();
    let present_path = path.clone();
    if let Err(error) = window.run_on_main_thread(move || {
        present_share_sheet(&present_path, sender);
    }) {
        remove_share_directory(&directory);
        log::warn!("Failed to reach the main thread for the share sheet: {error}");
        return Err("share-failed".into());
    }

    match tokio::time::timeout(SHARE_TIMEOUT, receiver).await {
        // The extension may still be reading the file; leave it for the sweep.
        Ok(Ok(ShareResult::Completed(completed))) => Ok(completed),
        Ok(Ok(ShareResult::PresentFailed(code))) => {
            remove_share_directory(&directory);
            Err(code)
        }
        // Presented, then the activity reported an error. Leave the file too:
        // a destination may already have started copying it.
        Ok(Ok(ShareResult::ActivityFailed)) => {
            log::warn!("The share sheet reported an error");
            Err("share-failed".into())
        }
        // The sender was dropped without a result. A presentation failure also
        // sends `PresentFailed`, so this can be a controller deallocated after
        // presentation without invoking its handler. We cannot distinguish the
        // two safely, so leave the directory to the one-hour sweep rather than
        // race a destination that may still be reading it.
        Ok(Err(_)) => {
            log::warn!("The share sheet dropped without a result");
            Err("share-failed".into())
        }
        // The sheet may still be on screen. Release the lock and let the next
        // share or launch sweep it once it is stale.
        Err(_) => {
            log::warn!("The share sheet did not finish within {SHARE_TIMEOUT:?}");
            Err("share-failed".into())
        }
    }
}
