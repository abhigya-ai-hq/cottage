//! The tracked TinyASR pin file, compiled into the core.
//!
//! `src-tauri/tinyasr-pins.json` is the one source for every URL, revision,
//! hash and size. The provider script and the Vite/build tooling read the same
//! file, so a value never lives in a second constant.

use std::sync::OnceLock;

use serde::Deserialize;

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PinFile {
    pub schema_version: u32,
    pub library_version: u32,
    pub language: String,
    pub source: PinnedSource,
    pub model_repository: ModelRepository,
    pub models: ModelAssets,
    pub licences: LicenceAssets,
}

#[derive(Debug, Deserialize)]
pub struct PinnedSource {
    pub url: String,
    #[serde(rename = "crate")]
    pub crate_name: String,
    pub version: String,
    pub commit: String,
}

#[derive(Debug, Deserialize)]
pub struct ModelRepository {
    pub url: String,
    pub revision: String,
}

#[derive(Debug, Deserialize)]
pub struct ModelAssets {
    pub asr: ModelAsset,
    pub vad: ModelAsset,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelAsset {
    /// Uncompressed file name installed in `models/tinyasr/` and in the bundle.
    pub name: String,
    pub compressed_name: String,
    /// Pinned URL of the compressed download; never a moving `main` ref.
    pub compressed_url: String,
    pub compressed_sha256: String,
    /// SHA-256 of the uncompressed bytes the runtime verifies before loading.
    pub sha256: String,
    pub size: u64,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LicenceAsset {
    /// File name beside the staged models and in `resources/licenses/`.
    pub file_name: String,
    pub url: String,
    pub sha256: String,
    pub size: u64,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LicenceAssets {
    pub tinyasr: LicenceAsset,
    pub tinyasr_model: LicenceAsset,
    pub silero_vad_onnx: LicenceAsset,
}

const PINS_JSON: &str = include_str!("../../../tinyasr-pins.json");

/// The whole parsed pin file.
pub fn file() -> &'static PinFile {
    static PINS: OnceLock<PinFile> = OnceLock::new();
    PINS.get_or_init(|| {
        let pins: PinFile = serde_json::from_str(PINS_JSON).expect("tracked tinyasr-pins.json must parse");
        assert_eq!(pins.schema_version, 1, "unsupported TinyASR pin schema");
        pins
    })
}

/// The pinned recogniser and VAD asset metadata.
pub fn model_assets() -> &'static ModelAssets {
    &file().models
}

/// The pinned licence files for TinyASR code, model weights and Silero VAD.
pub fn licence_assets() -> &'static LicenceAssets {
    &file().licences
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pins_match_the_design_table() {
        let pins = file();
        assert_eq!(pins.schema_version, 1);
        assert_eq!(pins.library_version, 11);
        assert_eq!(pins.language, "en");

        assert_eq!(pins.source.crate_name, "tinyasr");
        assert_eq!(pins.source.version, "0.2.0");
        assert_eq!(pins.source.commit, "1aeee83863b9fd795a8b994965d379735dfdab67");
        assert_eq!(pins.model_repository.revision, "92e3cd22052e233b2eec70f91f5fafb6ceda338b");

        let asr = &pins.models.asr;
        assert_eq!(asr.name, "en.tzf");
        assert_eq!(asr.compressed_name, "en.tzf.gz");
        assert_eq!(
            asr.compressed_sha256,
            "90099a89382206519d84202a902d818cac6779187932e2b1f4571c48ba314574"
        );
        assert_eq!(asr.sha256, "23bdcaa1fa8d67162e9445edf5940ab615dd761c69729337292efb5453e732bb");
        assert_eq!(asr.size, 39_890_767);

        let vad = &pins.models.vad;
        assert_eq!(vad.name, "silero_vad.onnx");
        assert_eq!(vad.compressed_name, "silero_vad.onnx.gz");
        assert_eq!(
            vad.compressed_sha256,
            "4f4fd094f7d05a852d037c5c190c91fd2c0b87047f4f788da63ad7322e7fbc13"
        );
        assert_eq!(vad.sha256, "f6f4407b41e05e277e7f5cfd9b9ae957b1dfe763c6076a934734c0b448e09b31");
        assert_eq!(vad.size, 2_204_103);

        let licences = &pins.licences;
        assert_eq!(licences.tinyasr.file_name, "LICENSE.tinyasr");
        assert_eq!(
            licences.tinyasr.sha256,
            "cfc7749b96f63bd31c3c42b5c471bf756814053e847c10f3eb003417bc523d30"
        );
        assert_eq!(licences.tinyasr.size, 11_358);
        assert_eq!(licences.tinyasr_model.file_name, "LICENSE.tinyasr-model");
        assert_eq!(
            licences.tinyasr_model.sha256,
            "58d1e17ffe5109a7ae296caafcadfdbe6a7d176f0bc4ab01e12a689b0499d8bd"
        );
        assert_eq!(licences.tinyasr_model.size, 11_357);
        assert_eq!(licences.silero_vad_onnx.file_name, "LICENSE.silero-vad-onnx");
        assert_eq!(
            licences.silero_vad_onnx.sha256,
            "2e63e9a38b6e8fc0c7bc37ce174caca1862870856c6daf5697cfb785e925520b"
        );
        assert_eq!(licences.silero_vad_onnx.size, 1_075);
    }

    #[test]
    fn every_url_is_pinned_to_an_immutable_revision() {
        let pins = file();
        let commit = pins.source.commit.as_str();
        let revision = pins.model_repository.revision.as_str();
        assert!(!commit.is_empty() && !revision.is_empty());

        let urls = [
            pins.source.url.as_str(),
            pins.model_repository.url.as_str(),
            pins.models.asr.compressed_url.as_str(),
            pins.models.vad.compressed_url.as_str(),
            pins.licences.tinyasr.url.as_str(),
            pins.licences.tinyasr_model.url.as_str(),
            pins.licences.silero_vad_onnx.url.as_str(),
        ];
        for url in urls {
            assert!(url.starts_with("https://"), "{url} is not HTTPS");
            assert!(!url.contains("/main/"), "{url} uses a moving main ref");
            assert!(!url.ends_with("/main"), "{url} uses a moving main ref");
            assert!(!url.contains("resolve/main"), "{url} uses resolve/main");
        }

        assert!(pins.models.asr.compressed_url.contains(revision));
        assert!(pins.models.vad.compressed_url.contains(revision));
        assert!(pins.licences.tinyasr.url.contains(commit));
        assert!(pins.licences.tinyasr_model.url.contains(revision));
        assert!(pins.licences.silero_vad_onnx.url.contains("446da2ad95fc90d67a3b12e12ea3f5410b9b3ec4"));

        for hash in [
            pins.models.asr.compressed_sha256.as_str(),
            pins.models.asr.sha256.as_str(),
            pins.models.vad.compressed_sha256.as_str(),
            pins.models.vad.sha256.as_str(),
            pins.licences.tinyasr.sha256.as_str(),
            pins.licences.tinyasr_model.sha256.as_str(),
            pins.licences.silero_vad_onnx.sha256.as_str(),
        ] {
            assert_eq!(hash.len(), 64, "{hash} is not SHA-256 hex");
            assert!(hash.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b)));
        }
        // No URL contains its own hash copy; the hashes only live in the
        // dedicated fields. This keeps the pin file the obvious source.
        assert!(pins.source.url.contains("dkaraush/tinyasr"));
    }

    #[test]
    fn tracked_licence_copies_match_their_pins() {
        let licences = [
            &licence_assets().tinyasr,
            &licence_assets().tinyasr_model,
            &licence_assets().silero_vad_onnx,
        ];
        for licence in licences {
            let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
                .join("../../resources/licenses")
                .join(&licence.file_name);
            let bytes = std::fs::read(&path)
                .unwrap_or_else(|error| panic!("read tracked licence {}: {error}", path.display()));
            assert_eq!(bytes.len() as u64, licence.size, "{} size", licence.file_name);
            assert_eq!(crate::sha256_hex(&bytes), licence.sha256, "{} hash", licence.file_name);
        }
    }
}
