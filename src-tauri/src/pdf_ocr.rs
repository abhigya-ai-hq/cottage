use once_cell::sync::{Lazy, OnceCell};
use pdf_oxide::ocr::{OcrConfig, OcrEngine};
use sha2::{Digest, Sha256};
use std::fs::{self, File};
use std::io::Read;
#[cfg(target_os = "android")]
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use tauri::{AppHandle, Manager};

const OCR_MODEL_DIR: &str = "models/ocr";
const DET_MODEL_FILE: &str = "det.onnx";
const REC_MODEL_FILE: &str = "rec.onnx";
const DICT_MODEL_FILE: &str = "en_dict.txt";

struct ModelFile {
    name: &'static str,
    size: u64,
    sha256: &'static str,
}

// These files are fetched at build time by `scripts/provide-ocr-model.sh`,
// verified against the same pins, and bundled with every native build. The
// installed app never downloads them: see docs/m1.md.
const MODEL_FILES: &[ModelFile] = &[
    ModelFile {
        name: DET_MODEL_FILE,
        size: 4_745_517,
        sha256: "d2a7720d45a54257208b1e13e36a8479894cb74155a5efe29462512d42f49da9",
    },
    ModelFile {
        name: REC_MODEL_FILE,
        size: 7_830_888,
        sha256: "4e16deb22c4da6468bdca539b2cd3c8687825538b67109177c47d359ab994cd7",
    },
    ModelFile {
        name: DICT_MODEL_FILE,
        size: 1_416,
        sha256: "e025a66d31f327ba0c232e03f407ae8d105e1e709e7ccb3f408aa778c24e70d6",
    },
];

static OCR_ENGINE: OnceCell<Arc<OcrEngine>> = OnceCell::new();
static OCR_SETUP_LOCK: Lazy<tokio::sync::Mutex<()>> = Lazy::new(|| tokio::sync::Mutex::new(()));

pub async fn get_or_prepare_engine(app: &AppHandle) -> Result<Arc<OcrEngine>, String> {
    if let Some(engine) = OCR_ENGINE.get() {
        return Ok(engine.clone());
    }

    let _setup_guard = OCR_SETUP_LOCK.lock().await;
    if let Some(engine) = OCR_ENGINE.get() {
        return Ok(engine.clone());
    }

    let app = app.clone();
    let engine = tokio::task::spawn_blocking(move || prepare_engine(&app))
        .await
        .map_err(|e| {
            log::error!("The OCR setup task stopped unexpectedly: {e}");
            format!(
                "Cottage's on-device OCR engine stopped unexpectedly. Try the PDF again. ({e})"
            )
        })??;

    // Another task cannot race this initialization because OCR_SETUP_LOCK is held.
    let _ = OCR_ENGINE.set(engine.clone());
    Ok(engine)
}

fn prepare_engine(app: &AppHandle) -> Result<Arc<OcrEngine>, String> {
    let models_dir = models_directory(app).map_err(|error| {
        log::error!("OCR model setup failed: {error}");
        format!(
            "Cottage couldn't load its bundled on-device OCR models. Reinstall the app and try the PDF again. ({error})"
        )
    })?;

    crate::onnxruntime::ensure_initialized().map_err(|error| {
        log::error!("ONNX Runtime setup failed before OCR initialization: {error}");
        format!("Cottage couldn't start its on-device OCR engine. Try the PDF again. ({error})")
    })?;

    let det_path = models_dir.join(DET_MODEL_FILE);
    let rec_path = models_dir.join(REC_MODEL_FILE);
    let dict_path = models_dir.join(DICT_MODEL_FILE);
    OcrEngine::new(det_path, rec_path, dict_path, OcrConfig::default())
        .map(Arc::new)
        .map_err(|error| {
            log::error!("OCR engine initialization failed: {error}");
            format!(
                "Cottage couldn't initialize its on-device OCR engine. Reinstall the app and try the PDF again. ({error})"
            )
        })
}

#[cfg(not(target_os = "android"))]
fn models_directory(app: &AppHandle) -> Result<PathBuf, String> {
    if let Ok(directory) = app.path().resource_dir() {
        let bundled = directory.join(OCR_MODEL_DIR);
        if bundled.join(DET_MODEL_FILE).is_file() {
            verify_models(&bundled)?;
            return Ok(bundled);
        }
    }

    #[cfg(debug_assertions)]
    {
        let working = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join(OCR_MODEL_DIR);
        if working.join(DET_MODEL_FILE).is_file() {
            verify_models(&working)?;
            return Ok(working);
        }
    }

    Err(
        "Cottage couldn't find its bundled OCR models. Reinstall the app and try the PDF again."
            .to_string(),
    )
}

fn verify_models(directory: &Path) -> Result<(), String> {
    for model in MODEL_FILES {
        let path = directory.join(model.name);
        let valid = verify_model_file(&path, model)?;
        if !valid {
            return Err(format!(
                "Cottage's bundled OCR model {} is missing or damaged. Reinstall the app and try the PDF again.",
                model.name
            ));
        }
    }
    Ok(())
}

/// The APK carries the OCR models as assets, which have no file-system path.
/// The first use copies each verified asset into the cache, and later uses read
/// that copy. Nothing is downloaded, and a tampered or partial copy is replaced
/// from the APK rather than loaded.
#[cfg(target_os = "android")]
fn models_directory(app: &AppHandle) -> Result<PathBuf, String> {
    let directory = app
        .path()
        .app_cache_dir()
        .map_err(|e| format!("Cottage couldn't locate its OCR cache: {e}"))?
        .join("ocr")
        .join("models");
    fs::create_dir_all(&directory)
        .map_err(|e| format!("Cottage couldn't prepare its OCR cache: {e}"))?;
    for model in MODEL_FILES {
        materialize_android_model(&directory, model)?;
    }
    Ok(directory)
}

#[cfg(target_os = "android")]
fn materialize_android_model(directory: &Path, model: &ModelFile) -> Result<(), String> {
    let target = directory.join(model.name);
    if verify_model_file(&target, model)? {
        return Ok(());
    }
    let _ = fs::remove_file(&target);

    let assets = crate::android_assets::Assets::connect()
        .map_err(|e| format!("Cottage couldn't read its bundled OCR model {}: {e}", model.name))?;
    let asset_path = format!("{OCR_MODEL_DIR}/{}", model.name);
    let mut asset = assets.open(&asset_path).map_err(|e| {
        format!(
            "Cottage couldn't find its bundled OCR model {}: {e}. Reinstall the app and try the PDF again.",
            model.name
        )
    })?;

    let temporary = directory.join(format!("{}.part", model.name));
    let _ = fs::remove_file(&temporary);
    let result = (|| -> Result<(), String> {
        let mut file = File::create(&temporary).map_err(|e| e.to_string())?;
        let mut hasher = Sha256::new();
        let mut written = 0_u64;
        let mut buffer = vec![0_u8; 1024 * 1024];
        loop {
            let read = asset.read(&mut buffer).map_err(|e| e.to_string())?;
            if read == 0 {
                break;
            }
            written = written
                .checked_add(read as u64)
                .ok_or_else(|| "asset size overflow".to_string())?;
            if written > model.size {
                return Err("asset exceeds its pinned size".to_string());
            }
            file.write_all(&buffer[..read]).map_err(|e| e.to_string())?;
            hasher.update(&buffer[..read]);
        }
        if written != model.size {
            return Err(format!(
                "expected {} bytes, got {written}",
                model.size
            ));
        }
        let actual = format!("{:x}", hasher.finalize());
        if actual != model.sha256 {
            return Err("asset hash does not match the pinned value".to_string());
        }
        file.flush().map_err(|e| e.to_string())?;
        drop(file);
        fs::rename(&temporary, &target).map_err(|e| e.to_string())
    })();

    if result.is_err() {
        let _ = fs::remove_file(&temporary);
    }
    result.map_err(|error| {
        format!(
            "Cottage couldn't prepare its bundled OCR model {}: {error}. Reinstall the app and try the PDF again.",
            model.name
        )
    })
}

fn verify_model_file(path: &Path, model: &ModelFile) -> Result<bool, String> {
    let metadata = match fs::metadata(path) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(false),
        Err(error) => {
            return Err(format!(
                "Failed to inspect bundled OCR model {}: {error}",
                model.name
            ));
        }
    };
    if !metadata.is_file() || metadata.len() != model.size {
        return Ok(false);
    }

    let actual_hash = sha256_file(path)
        .map_err(|e| format!("Failed to verify bundled OCR model {}: {e}", model.name))?;
    Ok(actual_hash == model.sha256)
}

fn sha256_file(path: &Path) -> Result<String, std::io::Error> {
    let mut file = File::open(path)?;
    let mut hasher = Sha256::new();
    let mut buffer = [0_u8; 64 * 1024];
    loop {
        let read = file.read(&mut buffer)?;
        if read == 0 {
            break;
        }
        hasher.update(&buffer[..read]);
    }
    Ok(format!("{:x}", hasher.finalize()))
}

#[cfg(test)]
mod tests {
    use super::{sha256_file, verify_model_file, ModelFile};
    use std::fs;

    #[test]
    fn model_verification_checks_size_and_sha256() {
        let dir = tempfile::tempdir().expect("temporary directory");
        let path = dir.path().join("tiny-model");
        fs::write(&path, b"cottage").expect("write fixture");
        let model = ModelFile {
            name: "tiny-model",
            size: 7,
            sha256: "11102e6ea692987aa6358753f9d02cae6e853a53df3202b0bfdac11ecdcb6a31",
        };

        assert!(verify_model_file(&path, &model).expect("verify model"));

        fs::write(&path, b"Cottage").expect("replace fixture");
        assert!(!verify_model_file(&path, &model).expect("reject bad hash"));
    }

    #[test]
    fn missing_bundled_file_is_not_valid() {
        let dir = tempfile::tempdir().expect("temporary directory");
        let model = ModelFile {
            name: "missing",
            size: 0,
            sha256: "",
        };

        assert!(!verify_model_file(&dir.path().join("missing"), &model).expect("missing model"));
    }

    #[test]
    fn sha256_file_uses_lowercase_hex() {
        let dir = tempfile::tempdir().expect("temporary directory");
        let path = dir.path().join("hash-input");
        fs::write(&path, b"cottage").expect("write fixture");

        assert_eq!(
            sha256_file(&path).expect("hash fixture"),
            "11102e6ea692987aa6358753f9d02cae6e853a53df3202b0bfdac11ecdcb6a31"
        );
    }
}
