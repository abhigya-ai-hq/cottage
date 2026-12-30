//! The APK's assets, reached through the NDK's asset manager.
//!
//! Android has no file system path for a resource a Tauri bundle carries: the
//! files live inside the APK, and `resource_dir()` answers the URI prefix
//! `asset://localhost/` rather than a directory. [`crate::tts`] therefore reads
//! the voice from here instead of from disk.
//!
//! Nothing here copies a file out of the APK. An uncompressed asset is mapped
//! and read through [`ndk::asset::Asset::buffer`]; a compressed one is read into
//! memory a chunk at a time. Either way the bytes the engine loads are the bytes
//! the APK carries, verified against the same pinned hashes the desktop bundle
//! is verified against, and no second copy is written anywhere.
//!
//! The asset manager comes from the Java context, which the Android app glue
//! installs before the Rust entry point runs (the same context the audio host
//! reads). It is shared for the life of the process: `AAssetManager` is
//! documented thread safe, and the files it opens are not.

use std::ffi::CString;
use std::io::Read;
use std::ptr::NonNull;

use sha2::{Digest, Sha256};

/// The prefix Tauri's Android path resolver answers for the resource directory.
pub const ASSET_PREFIX: &str = "asset://localhost/";

/// The APK's asset root.
pub struct Assets {
    manager: ndk::asset::AssetManager,
}

impl Assets {
    /// Opens the APK's asset manager through the Java context.
    pub fn connect() -> Result<Self, String> {
        // The context is installed by the app glue; a process that reached this
        // point without one has no JVM to ask, and the caller reports that as a
        // missing model rather than panicking on the UI path.
        let context = std::panic::catch_unwind(ndk_context::android_context)
            .map_err(|_| "the Android context is not initialised".to_string())?;
        let vm = unsafe { jni::JavaVM::from_raw(context.vm().cast()) }
            .map_err(|error| format!("cannot reach the JVM: {error}"))?;
        let mut env = vm
            .attach_current_thread()
            .map_err(|error| format!("cannot attach to the JVM: {error}"))?;

        let activity = unsafe { jni::objects::JObject::from_raw(context.context().cast()) };
        let manager = env
            .call_method(
                &activity,
                "getAssets",
                "()Landroid/content/res/AssetManager;",
                &[],
            )
            .and_then(|value| value.l())
            .map_err(|error| format!("cannot read the asset manager: {error}"))?;

        // `AAssetManager` is owned by the application, so the Rust side borrows
        // it and never drops it: `from_ptr` only wraps the pointer. The NDK and
        // `jni` crates each declare their own JNI types, so the two raw
        // pointers are cast rather than converted.
        let pointer = unsafe {
            ndk_sys::AAssetManager_fromJava(
                env.get_raw().cast(),
                manager.as_raw().cast(),
            )
        };
        let pointer = NonNull::new(pointer)
            .ok_or_else(|| "the asset manager is unavailable".to_string())?;

        Ok(Self {
            manager: unsafe { ndk::asset::AssetManager::from_ptr(pointer) },
        })
    }

    /// Whether the APK carries this asset.
    pub fn is_file(&self, path: &str) -> bool {
        self.open(path).is_ok()
    }

    /// Opens one asset. The handle is not `Send`, so it is used on the thread
    /// that opened it and dropped there.
    pub fn open(&self, path: &str) -> Result<ndk::asset::Asset, String> {
        let name = CString::new(path).map_err(|error| format!("{path}: {error}"))?;
        self.manager
            .open(&name)
            .ok_or_else(|| format!("{path} is not in the APK's assets"))
    }

    /// The whole asset, read a chunk at a time. Used for a compressed asset,
    /// whose bytes have no address to map.
    pub fn read(&self, path: &str) -> Result<Vec<u8>, String> {
        let mut asset = self.open(path)?;
        let mut bytes = Vec::with_capacity(asset.length());
        asset
            .read_to_end(&mut bytes)
            .map_err(|error| format!("cannot read {path}: {error}"))?;
        Ok(bytes)
    }

    /// SHA-256 of the asset, streamed so the weights are never held in memory
    /// twice just to be checked.
    pub fn sha256(&self, path: &str) -> Result<String, String> {
        let mut asset = self.open(path)?;
        let mut hasher = Sha256::new();
        let mut buffer = vec![0u8; 1024 * 1024];
        loop {
            let read = asset
                .read(&mut buffer)
                .map_err(|error| format!("cannot read {path}: {error}"))?;
            if read == 0 {
                break;
            }
            hasher.update(&buffer[..read]);
        }
        Ok(format!("{:x}", hasher.finalize()))
    }
}
