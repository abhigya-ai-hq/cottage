//! Safe wrappers around TinyASR's C ABI handles.
//!
//! All raw pointers and `extern "C"` calls live in this module. A `Model` owns
//! a `tinyasr_models` handle behind an `Arc`; each `Session` owns a
//! `tinyasr_session` handle and an `Arc` reference to that model wrapper.
//! TinyASR's C session stores its own owned model reference too, so a session
//! remains valid even after the host drops its `Model` value; the Rust `Arc`
//! additionally keeps our `tinyasr_models` handle from being freed twice or
//! early.

use std::ffi::{c_char, CStr, CString};
use std::io::Read;
use std::path::Path;
use std::sync::Arc;

use sha2::{Digest, Sha256};

use crate::events::{parse_tiny_events, CoreEvent};
use crate::pins::{self, ModelAsset};
use crate::transcript::{FinishResult, TranscriptState};
use crate::DictationError;

/// TinyASR frames at 640 samples (40 ms at 16 kHz). The pinned library also
/// buffers arbitrary pushes internally, and feeding it whole frames here keeps
/// event boundaries identical for every caller block size.
const FRAME_SAMPLES: usize = 640;

const ERROR_BUFFER_LEN: usize = 512;

#[repr(C)]
struct TinyasrModels {
    _private: [u8; 0],
}

#[repr(C)]
struct TinyasrSession {
    _private: [u8; 0],
}

// The C ABI header (include/tinyasr.h, pinned commit) declares these entry
// points. `tinyasr::version()` is also referenced so the dependency is linked
// and the Rust and C API versions are checked against the pin together.
unsafe extern "C" {
    fn tinyasr_version() -> u32;
    fn tinyasr_load(
        asr: *const u8,
        asr_len: usize,
        vad: *const u8,
        vad_len: usize,
        err: *mut c_char,
        err_len: usize,
    ) -> *mut TinyasrModels;
    fn tinyasr_load_file(
        asr_path: *const c_char,
        vad_path: *const c_char,
        err: *mut c_char,
        err_len: usize,
    ) -> *mut TinyasrModels;
    fn tinyasr_free(models: *mut TinyasrModels);
    fn tinyasr_set_threads(models: *mut TinyasrModels, threads: u32);
    fn tinyasr_lang_count(models: *const TinyasrModels) -> u32;
    fn tinyasr_lang(models: *const TinyasrModels, index: u32) -> *const c_char;
    fn tinyasr_session_new(
        models: *const TinyasrModels,
        language: *const c_char,
        clock: Option<extern "C" fn() -> f64>,
        beam: u32,
        low_cpu: i32,
        err: *mut c_char,
        err_len: usize,
    ) -> *mut TinyasrSession;
    fn tinyasr_session_push(
        session: *mut TinyasrSession,
        pcm: *const f32,
        samples: usize,
    ) -> *const c_char;
    fn tinyasr_session_finish(session: *mut TinyasrSession) -> *const c_char;
    fn tinyasr_session_free(session: *mut TinyasrSession);
}

/// The library and model version this release reads.
fn verify_library_version() -> Result<u32, DictationError> {
    let pinned = pins::file().library_version;
    let rust_api = tinyasr::version();
    // SAFETY: version takes no arguments and touches no memory.
    let c_api = unsafe { tinyasr_version() };
    if rust_api != pinned || c_api != pinned {
        return Err(DictationError::model_invalid(format!(
            "TinyASR version mismatch: pinned {pinned}, library {rust_api}/{c_api}"
        )));
    }
    Ok(pinned)
}

fn err_buffer() -> [c_char; ERROR_BUFFER_LEN] {
    [0 as c_char; ERROR_BUFFER_LEN]
}

fn err_text(err: &[c_char; ERROR_BUFFER_LEN]) -> String {
    // SAFETY: the buffer is zero-initialised and TinyASR terminates any text
    // it writes. An untouched buffer is an empty C string.
    let text = unsafe { CStr::from_ptr(err.as_ptr()) }.to_string_lossy();
    let trimmed = text.trim_end_matches('\0').trim();
    if trimmed.is_empty() {
        "TinyASR reported no detail".to_string()
    } else {
        trimmed.to_string()
    }
}

struct ModelInner {
    handle: *mut TinyasrModels,
}

impl Drop for ModelInner {
    fn drop(&mut self) {
        if !self.handle.is_null() {
            // SAFETY: handle came from tinyasr_load/tinyasr_load_file and is
            // freed exactly once here.
            unsafe { tinyasr_free(self.handle) };
        }
    }
}

// TinyASR documents that a loaded model is read-only and can serve several
// sessions from different threads (`tinyasr_set_threads` is called once at
// load, before any session exists).
unsafe impl Send for ModelInner {}
unsafe impl Sync for ModelInner {}

/// A loaded, verified TinyASR model and its VAD companion.
pub struct Model {
    inner: Arc<ModelInner>,
    language: String,
    threads: u32,
    low_cpu_default: bool,
}

impl Model {
    /// Verify two uncompressed files against the pin file and load them.
    ///
    /// Both the hash and the byte length must match the pin before TinyASR
    /// parses anything. `threads` is applied once to the loaded model.
    pub fn load_verified_files(
        asr: &Path,
        vad: &Path,
        lang: &str,
        threads: u32,
        low_cpu_default: bool,
    ) -> Result<Model, DictationError> {
        verify_library_version()?;
        let assets = pins::model_assets();
        verify_file(asr, &assets.asr, "recognizer model")?;
        verify_file(vad, &assets.vad, "voice-activity model")?;

        let asr_c = path_to_c_string(asr, "recognizer model path")?;
        let vad_c = path_to_c_string(vad, "voice-activity model path")?;
        let mut err = err_buffer();
        // SAFETY: both paths are valid NUL-terminated strings and the error
        // buffer is writable for its declared length.
        let handle = unsafe {
            tinyasr_load_file(asr_c.as_ptr(), vad_c.as_ptr(), err.as_mut_ptr(), err.len())
        };
        if handle.is_null() {
            return Err(DictationError::model_invalid(format!(
                "TinyASR could not load the model files: {}",
                err_text(&err)
            )));
        }
        finish_load(handle, lang, threads, low_cpu_default)
    }

    /// Verify in-memory model bytes against the pin file and load them.
    pub fn load_verified_bytes(
        asr: &[u8],
        vad: &[u8],
        lang: &str,
        low_cpu: bool,
    ) -> Result<Model, DictationError> {
        verify_library_version()?;
        let assets = pins::model_assets();
        verify_bytes(asr, &assets.asr, "recognizer model")?;
        verify_bytes(vad, &assets.vad, "voice-activity model")?;

        let mut err = err_buffer();
        // SAFETY: slices are valid pointers for their lengths for the duration
        // of the call; TinyASR copies what it needs. The error buffer is
        // writable for its declared length.
        let handle = unsafe {
            tinyasr_load(
                asr.as_ptr(),
                asr.len(),
                vad.as_ptr(),
                vad.len(),
                err.as_mut_ptr(),
                err.len(),
            )
        };
        if handle.is_null() {
            return Err(DictationError::model_invalid(format!(
                "TinyASR could not load the model bytes: {}",
                err_text(&err)
            )));
        }
        finish_load(handle, lang, 1, low_cpu)
    }

    /// Create a new session sharing this loaded model. No model bytes are
    /// re-read or re-verified here.
    pub fn session(&self, low_cpu: bool) -> Result<Session, DictationError> {
        let lang = CString::new(self.language.as_str())
            .map_err(|_| DictationError::decode_failed("language contains a NUL byte"))?;
        let mut err = err_buffer();
        // SAFETY: the model handle is valid while `self.inner` is alive and
        // `lang` is a valid NUL-terminated string; clock is optional and null
        // lets TinyASR estimate re-decode time itself.
        let handle = unsafe {
            tinyasr_session_new(
                self.inner.handle,
                lang.as_ptr(),
                None,
                0,
                i32::from(low_cpu),
                err.as_mut_ptr(),
                err.len(),
            )
        };
        if handle.is_null() {
            return Err(DictationError::decode_failed(format!(
                "TinyASR could not start a session: {}",
                err_text(&err)
            )));
        }
        Ok(Session {
            handle,
            _model: Arc::clone(&self.inner),
            framer: PcmFramer::new(),
            transcript: TranscriptState::new(),
            alive: true,
            finished: false,
        })
    }

    /// Create a session using the model's configured `low_cpu_default`.
    pub fn default_session(&self) -> Result<Session, DictationError> {
        self.session(self.low_cpu_default)
    }

    pub fn language(&self) -> &str {
        &self.language
    }

    pub fn threads(&self) -> u32 {
        self.threads
    }

    pub fn low_cpu_default(&self) -> bool {
        self.low_cpu_default
    }

    /// The TinyASR library/model version the loaded model was verified for.
    pub fn library_version(&self) -> u32 {
        pins::file().library_version
    }
}

fn finish_load(
    handle: *mut TinyasrModels,
    lang: &str,
    threads: u32,
    low_cpu_default: bool,
) -> Result<Model, DictationError> {
    // Wrap immediately so every validation error path frees the model exactly
    // once.
    let inner = Arc::new(ModelInner { handle });
    // SAFETY: handle is a fresh, non-null model handle and no session has been
    // created from it yet.
    unsafe { tinyasr_set_threads(inner.handle, threads) };

    canonical_language(inner.handle, lang).ok_or_else(|| {
        let supported = supported_languages(inner.handle).join(", ");
        DictationError::model_invalid(format!(
            "model does not support language {lang:?}; it supports: {supported}"
        ))
    })?;
    // Keep the host's supported code (normally the pinned "en"). TinyASR
    // resolves it to its regional model language (the English v11 model names
    // "en-US") inside session creation.
    let language = lang.trim().to_string();

    Ok(Model {
        inner,
        language,
        threads,
        low_cpu_default,
    })
}

fn supported_languages(handle: *const TinyasrModels) -> Vec<String> {
    // SAFETY: handle is a loaded model for the duration of the call.
    let count = unsafe { tinyasr_lang_count(handle) };
    let mut languages = Vec::new();
    for index in 0..count {
        // SAFETY: index is below the count TinyASR just reported; returned
        // strings live as long as the model.
        let ptr = unsafe { tinyasr_lang(handle, index) };
        if ptr.is_null() {
            continue;
        }
        // SAFETY: TinyASR returns a valid NUL-terminated string or null.
        let code = unsafe { CStr::from_ptr(ptr) }.to_string_lossy().into_owned();
        if !code.is_empty() {
            languages.push(code);
        }
    }
    languages
}

/// Match TinyASR's one-language resolution: an exact code (case-insensitive,
/// `_` equal to `-`) or a plain language prefix of a regional code such as
/// `en` for `en-US`.
fn canonical_language(handle: *const TinyasrModels, requested: &str) -> Option<String> {
    let requested = requested.trim();
    if requested.is_empty() {
        return None;
    }
    let normalized = requested.replace('_', "-");
    for code in supported_languages(handle) {
        let code_normalized = code.replace('_', "-");
        let exact = code_normalized.eq_ignore_ascii_case(&normalized);
        let base = code_normalized
            .split('-')
            .next()
            .is_some_and(|head| head.eq_ignore_ascii_case(&normalized));
        if exact || base {
            return Some(code);
        }
    }
    None
}

fn path_to_c_string(path: &Path, label: &str) -> Result<CString, DictationError> {
    let text = path
        .to_str()
        .ok_or_else(|| DictationError::model_invalid(format!("{label} is not UTF-8")))?;
    CString::new(text).map_err(|_| DictationError::model_invalid(format!("{label} contains a NUL byte")))
}

fn verify_file(path: &Path, asset: &ModelAsset, label: &str) -> Result<(), DictationError> {
    let metadata = std::fs::metadata(path).map_err(|error| {
        DictationError::model_invalid(format!("cannot read {label} {}: {error}", path.display()))
    })?;
    if !metadata.is_file() {
        return Err(DictationError::model_invalid(format!(
            "{label} {} is not a regular file",
            path.display()
        )));
    }
    if metadata.len() != asset.size {
        return Err(DictationError::model_invalid(format!(
            "{label} {} has size {}, pinned size is {}",
            path.display(),
            metadata.len(),
            asset.size
        )));
    }
    let file = std::fs::File::open(path).map_err(|error| {
        DictationError::model_invalid(format!("cannot open {label} {}: {error}", path.display()))
    })?;
    let actual = sha256_hex_reader(file).map_err(|error| {
        DictationError::model_invalid(format!("cannot hash {label} {}: {error}", path.display()))
    })?;
    if actual != asset.sha256 {
        return Err(DictationError::model_invalid(format!(
            "{label} {} SHA-256 mismatch: expected {}, got {actual}",
            path.display(),
            asset.sha256
        )));
    }
    Ok(())
}

fn verify_bytes(bytes: &[u8], asset: &ModelAsset, label: &str) -> Result<(), DictationError> {
    if bytes.len() as u64 != asset.size {
        return Err(DictationError::model_invalid(format!(
            "{label} has size {}, pinned size is {}",
            bytes.len(),
            asset.size
        )));
    }
    let actual = crate::sha256_hex(bytes);
    if actual != asset.sha256 {
        return Err(DictationError::model_invalid(format!(
            "{label} SHA-256 mismatch: expected {}, got {actual}",
            asset.sha256
        )));
    }
    Ok(())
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
    let digest = hasher.finalize();
    let mut out = String::with_capacity(digest.len() * 2);
    for byte in digest {
        use std::fmt::Write as _;
        let _ = write!(&mut out, "{byte:02x}");
    }
    Ok(out)
}

/// One live TinyASR session. Owned by the decoding host's worker thread; it is
/// not shared between threads.
pub struct Session {
    handle: *mut TinyasrSession,
    _model: Arc<ModelInner>,
    framer: PcmFramer,
    transcript: TranscriptState,
    alive: bool,
    finished: bool,
}

// The session handle is owned exclusively by one worker at a time. Moving it
// to another thread is permitted because no call is made concurrently.
unsafe impl Send for Session {}

impl Session {
    /// Feed arbitrary positive numbers of 16 kHz mono float samples. Events
    /// are returned as the framer completes TinyASR frames. Pushing empty
    /// slices or pushing/finishing after cancel returns no events.
    pub fn push(&mut self, pcm: &[f32]) -> Result<Vec<CoreEvent>, DictationError> {
        if !self.alive || self.finished || pcm.is_empty() {
            return Ok(Vec::new());
        }
        let Session {
            handle,
            framer,
            transcript,
            ..
        } = self;
        let handle = *handle;
        let mut events = Vec::new();
        framer.push_into(pcm, |frame| {
            let frame_events = raw_push(handle, frame, transcript)?;
            events.extend(frame_events);
            Ok(())
        })?;
        Ok(events)
    }

    /// Flush remaining samples, finish TinyASR, and fold any remaining
    /// tentative words into `final_text` once.
    pub fn finish(&mut self) -> Result<FinishResult, DictationError> {
        if !self.alive {
            return Ok(FinishResult {
                events: Vec::new(),
                final_text: None,
            });
        }
        if self.finished {
            let committed = self.transcript.committed_text();
            return Ok(FinishResult {
                events: Vec::new(),
                final_text: if committed.is_empty() {
                    None
                } else {
                    Some(committed)
                },
            });
        }

        let Session {
            handle,
            framer,
            transcript,
            ..
        } = self;
        let handle = *handle;
        let mut events = Vec::new();
        framer.finish(|frame| {
            let frame_events = raw_push(handle, frame, transcript)?;
            events.extend(frame_events);
            Ok(())
        })?;
        let finish = raw_finish(handle, transcript)?;
        events.extend(finish.events);
        self.finished = true;
        Ok(FinishResult {
            events,
            final_text: finish.final_text,
        })
    }

    /// Mark the session dead and release its TinyASR handle immediately. No
    /// further events are returned; pending audio is discarded.
    pub fn cancel(&mut self) {
        self.alive = false;
        self.framer.clear();
        self.free_handle();
    }

    pub fn is_cancelled(&self) -> bool {
        !self.alive
    }

    pub fn is_finished(&self) -> bool {
        self.finished
    }

    fn free_handle(&mut self) {
        if !self.handle.is_null() {
            // SAFETY: handle came from tinyasr_session_new and is freed once;
            // the null assignment prevents a second free in Drop.
            unsafe { tinyasr_session_free(self.handle) };
            self.handle = std::ptr::null_mut();
        }
    }
}

impl Drop for Session {
    fn drop(&mut self) {
        self.free_handle();
    }
}

fn raw_push(
    handle: *mut TinyasrSession,
    pcm: &[f32],
    transcript: &mut TranscriptState,
) -> Result<Vec<CoreEvent>, DictationError> {
    if handle.is_null() {
        return Err(DictationError::decode_failed(
            "TinyASR session handle is null",
        ));
    }
    // SAFETY: handle is live and pcm points to `pcm.len()` readable floats for
    // the duration of the call. The returned pointer is owned by the session
    // and valid until its next call, so it is copied before returning.
    let ptr = unsafe { tinyasr_session_push(handle, pcm.as_ptr(), pcm.len()) };
    if ptr.is_null() {
        return Err(DictationError::decode_failed(
            "TinyASR push returned no event payload",
        ));
    }
    // SAFETY: TinyASR returns a NUL-terminated UTF-8 JSON string or null.
    let json = unsafe { CStr::from_ptr(ptr) }
        .to_str()
        .map_err(|error| DictationError::decode_failed(format!("TinyASR event JSON is not UTF-8: {error}")))?;
    let events = parse_tiny_events(json)?;
    Ok(transcript.apply(&events))
}

fn raw_finish(
    handle: *mut TinyasrSession,
    transcript: &mut TranscriptState,
) -> Result<FinishResult, DictationError> {
    if handle.is_null() {
        return Err(DictationError::decode_failed(
            "TinyASR session handle is null",
        ));
    }
    // SAFETY: handle is live. The returned pointer is owned by the session and
    // copied before the session is dropped or called again.
    let ptr = unsafe { tinyasr_session_finish(handle) };
    if ptr.is_null() {
        return Err(DictationError::decode_failed(
            "TinyASR finish returned no event payload",
        ));
    }
    // SAFETY: TinyASR returns a NUL-terminated UTF-8 JSON string or null.
    let json = unsafe { CStr::from_ptr(ptr) }
        .to_str()
        .map_err(|error| DictationError::decode_failed(format!("TinyASR finish JSON is not UTF-8: {error}")))?;
    let events = parse_tiny_events(json)?;
    Ok(transcript.finish_events(&events))
}

/// Buffers arbitrary caller pushes into TinyASR's 640-sample frames and flushes
/// the trailing samples at finish. The pinned C ABI would buffer these itself;
/// doing it here keeps frame boundaries explicit and testable without a model.
struct PcmFramer {
    pending: Vec<f32>,
}

impl PcmFramer {
    fn new() -> Self {
        Self {
            pending: Vec::with_capacity(FRAME_SAMPLES),
        }
    }

    fn push_into(
        &mut self,
        pcm: &[f32],
        mut emit: impl FnMut(&[f32]) -> Result<(), DictationError>,
    ) -> Result<(), DictationError> {
        self.pending.extend_from_slice(pcm);
        let mut offset = 0;
        let mut outcome = Ok(());
        while self.pending.len() - offset >= FRAME_SAMPLES {
            let end = offset + FRAME_SAMPLES;
            if let Err(error) = emit(&self.pending[offset..end]) {
                outcome = Err(error);
                offset = end;
                break;
            }
            offset = end;
        }
        if offset > 0 {
            self.pending.drain(..offset);
        }
        outcome
    }

    fn finish(
        &mut self,
        mut emit: impl FnMut(&[f32]) -> Result<(), DictationError>,
    ) -> Result<(), DictationError> {
        if self.pending.is_empty() {
            return Ok(());
        }
        let outcome = emit(&self.pending);
        self.pending.clear();
        outcome
    }

    fn clear(&mut self) {
        self.pending.clear();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::events::TinyEvent;

    fn frame_collector(splits: &[usize], total: usize) -> Vec<Vec<f32>> {
        let input: Vec<f32> = (0..total).map(|i| (i as f32) / 1000.0).collect();
        let mut framer = PcmFramer::new();
        let mut chunks: Vec<Vec<f32>> = Vec::new();
        let mut cursor = 0;
        let mut split_index = 0;
        while cursor < input.len() {
            let size = splits[split_index % splits.len()].max(1);
            split_index += 1;
            let end = (cursor + size).min(input.len());
            framer
                .push_into(&input[cursor..end], |frame| {
                    chunks.push(frame.to_vec());
                    Ok(())
                })
                .unwrap();
            cursor = end;
        }
        framer
            .finish(|frame| {
                chunks.push(frame.to_vec());
                Ok(())
            })
            .unwrap();
        chunks
    }

    #[test]
    fn framer_ragged_pushes_match_contiguous_frames() {
        let total = 1600;
        let contiguous = frame_collector(&[total], total);
        let lengths: Vec<usize> = contiguous.iter().map(Vec::len).collect();
        assert_eq!(lengths, vec![FRAME_SAMPLES, FRAME_SAMPLES, total - 2 * FRAME_SAMPLES]);

        for splits in [
            vec![1],
            vec![160],
            vec![256],
            vec![320],
            vec![1, 160, 256, 320],
            vec![639, 1, 640, 319, 1],
        ] {
            let ragged = frame_collector(&splits, total);
            assert_eq!(ragged, contiguous, "splits {splits:?}");
            let flattened: Vec<f32> = ragged.into_iter().flatten().collect();
            let expected: Vec<f32> = (0..total).map(|i| (i as f32) / 1000.0).collect();
            assert_eq!(flattened, expected, "splits {splits:?}");
        }
    }

    #[test]
    fn framer_emits_full_frames_immediately_and_flushes_tail() {
        let mut framer = PcmFramer::new();
        let mut seen = Vec::new();
        framer
            .push_into(&vec![1.0; FRAME_SAMPLES], |frame| {
                seen.push(frame.len());
                Ok(())
            })
            .unwrap();
        assert_eq!(seen, vec![FRAME_SAMPLES]);
        let pending_before_finish = framer.pending.len();
        assert_eq!(pending_before_finish, 0);

        framer
            .push_into(&vec![2.0; 17], |frame| {
                seen.push(frame.len());
                Ok(())
            })
            .unwrap();
        assert_eq!(seen, vec![FRAME_SAMPLES], "partial frame waits for finish");
        framer
            .finish(|frame| {
                seen.push(frame.len());
                Ok(())
            })
            .unwrap();
        assert_eq!(seen, vec![FRAME_SAMPLES, 17]);

        // A second finish after the tail was flushed emits nothing.
        framer
            .finish(|frame| {
                seen.push(frame.len());
                Ok(())
            })
            .unwrap();
        assert_eq!(seen, vec![FRAME_SAMPLES, 17]);
    }

    #[test]
    fn framer_empty_push_and_empty_finish_emit_nothing() {
        let mut framer = PcmFramer::new();
        let mut seen = 0;
        framer
            .push_into(&[], |_| {
                seen += 1;
                Ok(())
            })
            .unwrap();
        framer
            .finish(|_| {
                seen += 1;
                Ok(())
            })
            .unwrap();
        assert_eq!(seen, 0);
    }

    #[test]
    fn library_version_matches_the_pin() {
        assert_eq!(verify_library_version().unwrap(), 11);
    }

    #[test]
    fn invalid_bytes_and_files_are_model_invalid() {
        assert_eq!(
            Model::load_verified_bytes(&[], &[], "en", false)
                .err()
                .expect("empty bytes rejected")
                .code(),
            "model-invalid"
        );

        let dir = tempfile::tempdir().unwrap();
        let asr_path = dir.path().join("en.tzf");
        let vad_path = dir.path().join("silero_vad.onnx");
        std::fs::write(&asr_path, b"TZF8 wrong version").unwrap();
        std::fs::write(&vad_path, b"not an onnx model").unwrap();
        let error = Model::load_verified_files(&asr_path, &vad_path, "en", 1, false)
            .err()
            .expect("garbage model rejected");
        assert_eq!(error.code(), "model-invalid");
        assert!(error.message().contains("size") || error.message().contains("SHA-256"));

        // Right byte length, wrong bytes, wrong version header: still a hash
        // mismatch before TinyASR sees it.
        let pinned_size = pins::model_assets().asr.size as usize;
        std::fs::write(&asr_path, vec![0xA5_u8; pinned_size]).unwrap();
        let error = Model::load_verified_files(&asr_path, &vad_path, "en", 1, false)
            .err()
            .expect("wrong bytes rejected");
        assert_eq!(error.code(), "model-invalid");
        assert!(error.message().contains("SHA-256 mismatch"));

        // Missing file is model-invalid as well.
        std::fs::remove_file(&asr_path).unwrap();
        assert_eq!(
            Model::load_verified_files(&asr_path, &vad_path, "en", 1, false)
                .err()
                .unwrap()
                .code(),
            "model-invalid"
        );

        // A directory is not a model file.
        std::fs::create_dir(&asr_path).unwrap();
        assert_eq!(
            Model::load_verified_files(&asr_path, &vad_path, "en", 1, false)
                .err()
                .unwrap()
                .code(),
            "model-invalid"
        );
    }

    #[test]
    fn truncated_and_wrong_size_bytes_are_model_invalid() {
        let asr = vec![0_u8; 12];
        let vad = vec![0_u8; 4];
        let error = Model::load_verified_bytes(&asr, &vad, "en", false)
            .err()
            .expect("truncated models rejected");
        assert_eq!(error.code(), "model-invalid");
    }

    #[test]
    fn runtime_ffi_and_parse_failures_are_decode_failed() {
        let mut transcript = TranscriptState::new();
        let error = raw_push(std::ptr::null_mut(), &[0.0; 4], &mut transcript)
            .expect_err("null push handle");
        assert_eq!(error.code(), "decode-failed");
        let error = raw_finish(std::ptr::null_mut(), &mut transcript)
            .expect_err("null finish handle");
        assert_eq!(error.code(), "decode-failed");

        assert_eq!(
            parse_tiny_events("{\"not\":\"an array\"}").unwrap_err().code(),
            "decode-failed"
        );
    }

    #[test]
    fn cancelled_session_emits_nothing_and_finish_is_silent() {
        // A dead session with no C handle: the cancel guards must stop every
        // FFI path before it is reached.
        let mut session = Session {
            handle: std::ptr::null_mut(),
            _model: Arc::new(ModelInner {
                handle: std::ptr::null_mut(),
            }),
            framer: PcmFramer::new(),
            transcript: TranscriptState::new(),
            alive: true,
            finished: false,
        };
        session.cancel();
        session.cancel();
        assert!(session.is_cancelled());
        assert!(session.push(&[0.0; 800]).unwrap().is_empty());
        let finish = session.finish().unwrap();
        assert!(finish.events.is_empty());
        assert_eq!(finish.final_text, None);
    }

    #[test]
    fn supported_language_matcher_accepts_exact_and_plain_prefix() {
        // Pure check of the matching helper without a model handle is not
        // possible because it reads TinyASR's language list; this asserts the
        // empty-input guard that runs before any FFI call.
        assert_eq!(canonical_language(std::ptr::null(), ""), None);
        assert_eq!(canonical_language(std::ptr::null(), "   "), None);
    }

    #[test]
    fn model_backed_tests_when_provisioned() {
        let Some(dir) = std::env::var_os("COTTAGE_TINYASR_TEST_MODEL_DIR") else {
            eprintln!("skipping model-backed dictation-core test: COTTAGE_TINYASR_TEST_MODEL_DIR is not set");
            return;
        };
        let dir = std::path::PathBuf::from(dir);
        let asr = dir.join(&pins::model_assets().asr.name);
        let vad = dir.join(&pins::model_assets().vad.name);
        let model = Model::load_verified_files(&asr, &vad, "en", 1, false)
            .unwrap_or_else(|error| panic!("load provisioned model {}: {error}", asr.display()));
        assert_eq!(model.language(), "en");
        assert_eq!(model.library_version(), 11);
        assert!(!model.low_cpu_default());
        assert_eq!(model.threads(), 1);

        // Deterministic, non-personal synthetic PCM: a short low tone plus
        // silence, five TinyASR frames in total. The test cares that every
        // framing returns the same result as a contiguous push, not which
        // words the model hears.
        let mut samples = Vec::with_capacity(3_200);
        for i in 0..2_000 {
            let t = i as f32 / 16_000.0;
            samples.push((2.0 * std::f32::consts::PI * 220.0 * t).sin() * 0.15);
        }
        samples.resize(3_200, 0.0);

        let mut contiguous = model.session(false).expect("contiguous session");
        contiguous.push(&samples).expect("contiguous push");
        let contiguous_finish = contiguous.finish().expect("contiguous finish");
        let expected_text = contiguous_finish.final_text.clone();

        // Reuse the same loaded model for sequential sessions with ragged
        // pushes; every split must yield the same final text.
        for split in [1_usize, 160, 256, 320, 641] {
            let mut session = model.session(false).expect("ragged session");
            for block in samples.chunks(split) {
                session.push(block).expect("ragged push");
            }
            let finish = session.finish().expect("ragged finish");
            assert_eq!(
                finish.final_text, expected_text,
                "split size {split} changed the final text"
            );
        }

        // A session keeps the underlying model alive after the host drops its
        // Model value, and cancel suppresses every pending and trailing event.
        let mut survivor = model.session(false).expect("survivor session");
        let mut cancelled = model.session(false).expect("cancel session");
        drop(model);
        survivor.push(&samples).expect("push after model drop");
        let finish = survivor.finish().expect("finish after model drop");
        assert_eq!(finish.final_text, expected_text);

        cancelled.cancel();
        assert!(cancelled.push(&samples).unwrap().is_empty());
        let finish = cancelled.finish().unwrap();
        assert!(finish.events.is_empty());
        assert_eq!(finish.final_text, None);
    }

    #[test]
    fn events_fixture_through_transcript_end_to_end() {
        // No model or processing: fixture events exercise the same parse and
        // reconcile path the engine uses.
        let json = r#"[{"type":"commit","words":[{"text":"Hello,","start":0.00,"end":0.40}]},{"type":"partial","open":[{"text":"world","start":0.50,"end":0.90}],"tail":[]},{"type":"eou","at":1.0,"p":0.51}]"#;
        let events: Vec<TinyEvent> = parse_tiny_events(json).unwrap();
        let mut transcript = TranscriptState::new();
        let core = transcript.apply(&events);
        assert_eq!(
            core,
            vec![
                CoreEvent::Transcript {
                    committed: "Hello,".into(),
                    tentative: String::new()
                },
                CoreEvent::Transcript {
                    committed: "Hello,".into(),
                    tentative: "world".into()
                },
                CoreEvent::TurnEnded { p: 0.51 },
            ]
        );
        let finish = transcript.finish_events(&[]);
        assert_eq!(finish.final_text.as_deref(), Some("Hello, world"));
    }
}
