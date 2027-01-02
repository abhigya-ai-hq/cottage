# TinyASR Dictation Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Replace every non-iOS speech recogniser with the bundled on-device TinyASR model on desktop and Android, and add local on-device dictation to the web build, without changing TTS or iOS.

**Architecture:** A shared Rust `dictation-core` owns hash-verified models and short-lived recognition sessions and reconciles TinyASR events into the existing transcript shape. Desktop and Android hosts keep their capture/AEC/service code and drive the core on background workers. A raw WASM C ABI exposes the same core in a browser Worker. Models are build-time provisioned, content-addressed and runtime-verified; no recogniser request uses the network.

**Tech Stack:** Rust (repository toolchain/edition), TinyASR 0.2.0 pinned by Git revision, Tauri 2, `wasm32-unknown-unknown` + SIMD128, WebAudio AudioWorklet, Web Crypto, Cache Storage, Vite, React/TypeScript, Bun tests, Playwright, Kotlin/JNI, Android AudioRecord.

**Spec:** `docs/superpowers/specs/2027-01-02-tinyasr-dictation-design.md`

## Global Constraints

- TinyASR GitHub commit: `1aeee83863b9fd795a8b994965d379735dfdab67`. Model repo revision: `92e3cd22052e233b2eec70f91f5fafb6ceda338b`. Library/model version 11. Session language: `en`.
- Hashes/sizes/URLs are the exact table in the spec and live in one tracked pin JSON consumed by provider, Rust, Vite and tests. Never use `resolve/main`; never commit downloaded files or generated WASM.
- TinyASR input is mono 16 kHz float PCM in `[-1, 1]`. Model is loaded once per host process and reused; sessions are short-lived.
- Desktop dictation keeps the 60 s cap, 1 s minimum, one dictation per document, existing command/event names and no new error code. Live voice mode has no call-duration cap and uses TinyASR bounded context, not a 60 s retained-audio replay.
- English-only this release: state it in UI/docs, do not gate on host locale, do not fall back to OS/cloud recognisers. Browser has dictation only, no voice chat/barge-in.
- Recognition is local. Installed apps open no recogniser network request; browser uses only same-origin bundled assets. Native bundles contain no browser WASM/assets; web output contains no native-only copies.
- iOS source, iOS resources and TTS behaviour do not change. Do not remove Android phone-call Whisper code or any asset still shipped.
- **Rollback build flag:** all TinyASR behaviour is opt-in with `COTTAGE_TINYASR=1` at build time. Flag-off/default builds must keep today's Whisper desktop, OS-recognizer Android/iOS and no-browser-mic paths unchanged, including dependencies/assets/scripts. Do not remove old engines/models/providers in this delivery; keep them for rollback. Rust feature `tinyasr-dictation` and frontend `__COTTAGE_TINYASR__` (set by Vite from the env var) gate the new paths. Native resource overlays and web WASM/model output exist only with the flag. Never use a runtime or remote flag.
- Public-repo hygiene and repository gates apply: no secrets, generated output, scratch files, remote flags or server code in the client.

## Review Focus

1. **Silent/short/capped input:** under 1 s, silence, or a silent 60 s cap returns the right error (never blank success or "words kept"); live silence re-listens without `turn-error`.
2. **Cancel and races:** cancel during model load or a blocked TinyASR call, cancel racing start, EOU racing ReplyStarted, and stale generations emit nothing and never deadlock a later start.
3. **Text reconciliation:** open+tail, `join` at committed/tentative boundary, non-Latin text, empty/all-committed replace, EOU exactly 0.5/NaN, and composer draft preservation all hold.
4. **Capture/device loss:** permission denial, AudioRecord/WebAudio failure, track end, unplug and Android background interruption release input once, use the correct existing code, and never leave a mic/service stuck.
5. **Model integrity:** missing, truncated, wrong-version or hash-mismatched model is `model-invalid` in every shell; browser never caches unverified bytes and no path silently falls back.

---

### Task 0: Browser WASM feasibility proof (time-boxed, no shipped files)

**Files:** no product file edits; throwaway probe outside tracked files.

**Interfaces:** proves the assumptions in Tasks 6-8 before they are built: TinyASR + C ABI compiles for `wasm32-unknown-unknown` with SIMD128 single-thread; `silero_vad.onnx` loads without an ONNX runtime or shared memory; no imports beyond a clock/log shim; the two model assets suffice; a 1 s 16 kHz WAV can be pushed and returns events in a browser worker. No COOP/COEP requirement is acceptable.

- [ ] **Step 1:** Build a throwaway probe around the pinned TinyASR C ABI and a minimal JS loader. Check imports with wasm tooling.
- [ ] **Step 2:** Serve it on a local origin, load the provisioned model in a Worker in Chromium, push a short WAV and measure wasm size, compile/load time, push/finish latency and peak memory. Test without cross-origin isolation.
- [ ] **Step 3:** If it succeeds, append the measured result and confirmed build command/features to the spec's browser section (no generated artifact). If it fails, stop browser implementation and report the blocking condition before changing the native tasks; do not silently substitute a different engine. No commit from the probe itself.

---

### Task 1: Pin file, shared core crate and transcript reconciliation

**Files:**
- Create: `src-tauri/tinyasr-pins.json` (single source: GitHub commit, HF revision, URLs, compressed/unpacked SHA-256 and bytes, licence URLs/hashes)
- Create: `src-tauri/crates/dictation-core/Cargo.toml`, `src/lib.rs`, `src/pins.rs`, `src/engine.rs`, `src/events.rs`, `src/transcript.rs`
- Modify: `src-tauri/Cargo.lock`
- Test: module unit tests

**Interfaces:**
- Consumes: pinned TinyASR dependency with C ABI; `sha2`, `serde_json`.
- Produces:
  - `pins::model_assets() -> &'static ModelAssets` / `pins::licence_assets()` loaded from `include_str!("../../../tinyasr-pins.json")`; assert library version `11` at load.
  - `Model::load_verified_files(asr: &Path, vad: &Path, lang: &str, threads: u32, low_cpu_default: bool) -> Result<Model, DictationError>` and `Model::load_verified_bytes(asr: &[u8], vad: &[u8], lang: &str, low_cpu: bool) -> Result<Model, DictationError>`. These verify unpacked SHA-256 against pins before loading, reject unsupported versions/languages, set thread count once, and own the TinyASR model handle. `Model::session(&self, low_cpu: bool) -> Result<Session, DictationError>` creates a session sharing the model (`Arc`/C ABI lifetime) without reloading it.
  - `Session::push(&mut self, pcm: &[f32]) -> Result<Vec<CoreEvent>, DictationError>`, `finish()`, `cancel()`, `Drop` frees only its session. Session internally buffers ragged input to TinyASR's frame contract.
  - Transcript types: `Word { text, start, end, join }`, `TinyEvent::{Commit, Partial{open,tail}, Replace, Eou}`, `CoreEvent::{Transcript{committed,tentative}, TurnEnded{p}}`; `TranscriptState::apply(&mut self, &[TinyEvent]) -> Vec<CoreEvent>` and `finish_events(&mut self, &[TinyEvent]) -> FinishResult { events, final_text: Option<String> }`. `FinishResult` does not classify silent finish as an error; hosts choose dictation `no-speech` versus live re-listen.
  - `DictationError` codes use the existing union strings. Load/format/version/hash errors → `model-invalid`; start/push/finish/parse failures after a valid load → `decode-failed`.

- [ ] **Step 1: Create the pin JSON and failing reconciliation tests.**

  Tests must include:
  - commit `Hello,` then partial `open:[world], tail:[]` → committed `"Hello,"`, tentative `"world"`.
  - partial replaced by a new partial → only the latest appears; `open` + `tail` concatenate; repeated words in old partial disappear.
  - committed `你好` followed by tentative `世界` with `join:true` at the boundary joins correctly; first word with `join:true`/`false` gets defined spacing; non-Latin text unchanged.
  - `Replace([Good morning])` replaces all committed words, then later commits append; `Replace([])` clears committed without panic.
  - EOU `0.49` no turn end, `0.50` no turn end, `0.51` emits `TurnEnded`; NaN ignored; partial words with join flags preserved.
  - finish with no words yields `final_text: None`; finish with a partial folds it into final text once.
  - parse error JSON and malformed event map to `decode-failed`; bad hashes/bytes map to `model-invalid`.

- [ ] **Step 2: Run the tests and see them fail.**

  Run: `cargo test -p dictation-core --lib`
  Expected: FAIL (crate/types absent).

- [ ] **Step 3: Implement the core around TinyASR C handles.**

  Confine unsafe externs/pointers to `engine.rs`; null-check and free exactly once via RAII. Store model and session in separate owning wrappers with an `Arc` model handle so a session keeps the model alive without a self-referential Rust struct. Feed arbitrary block sizes by buffering to TinyASR's required framing and flushing trailing samples at finish; verify against the pinned ABI. Do not create threads inside the core. Use TinyASR's `join` flag for all word joining. Re-export no raw pointers outside the crate.

- [ ] **Step 4: Add lifetime/framing/integrity tests.**

  Test one loaded model serving sequential sessions (same model handle, no reload hook called twice), session after model drop is rejected, ragged pushes (1, 160, 256, 320 samples) produce the same final text as contiguous input on the model-backed test, corrupt/truncated/wrong-version files fail as `model-invalid`, and runtime parse errors fail as `decode-failed`. The model-backed test is gated on `COTTAGE_TINYASR_TEST_MODEL_DIR` and skips cleanly without it.

  Run: `cargo test -p dictation-core`
  Expected: PASS (model-backed test reports skipped if not provisioned).

- [ ] **Step 5: Commit.**

```bash
git add src-tauri/tinyasr-pins.json src-tauri/crates/dictation-core src-tauri/Cargo.lock
git commit -m "feat(dictation): add pinned TinyASR core and transcript state"
```

---

### Task 2: Verified model/licence provisioning, shared asset staging and supply chain

**Files:**
- Create: `src-tauri/scripts/provide-tinyasr-model.sh`
- Create: `src-tauri/crates/dictation-assets/Cargo.toml`, `src/lib.rs` (Tauri asset-resolver staging; no app-crate dependency)
- Create: `src-tauri/resources/licenses/` entries for TinyASR code/model and Silero ONNX, populated/copied from pinned sources
- Modify: `package.json` (`tinyasr:provide`; do not drop Whisper yet)
- Modify: `src-tauri/deny.toml` (exact TinyASR Git source allowed)
- Modify: `THIRD_PARTY_NOTICES`, resource notice tests, `scripts/agent-resources.mjs` + test, CI cargo-deny step
- Tests: provider idempotence/checksum checks; asset staging unit tests

**Interfaces:**
- Consumes: Task 1 pin JSON and core hashing helpers.
- Produces:
  - `bash src-tauri/scripts/provide-tinyasr-model.sh` reads pins (Bun/Python parser available on build hosts), downloads `resolve/92e3...` unpacks to idempotent `src-tauri/models/tinyasr/` content, verifies compressed and unpacked digests/sizes, stages licences, prints `TINYASR_MODEL_PATH`, `TINYASR_VAD_PATH` and licence paths.
  - `dictation_assets::materialize(app: &AppHandle, asset_name: &str, expected_sha256: &str) -> Result<PathBuf, DictationError>` resolves a bundled resource, writes to app-local persistent storage at `dictation-models/tinyasr/<sha256>/<asset_name>` via temp+rename, re-verifies an existing file before use, deletes/rematerialises a mismatch once, rejects symlinks/non-files, and runs callable outside the UI thread. It is shared by desktop and the Android plugin.

- [ ] **Step 1: Write failing checks first.**

  Add tests that read `tinyasr-pins.json`, assert every URL is pinned (no `/main/`), and verify provisioned assets match compressed and unpacked pins. Asset-staging tests use a temporary app dir: matching cached file reused, mismatched cached file re-materialised, missing resource returns `model-invalid`, symlink rejected, interrupted temp file ignored. Start the script with `set -euo pipefail`, pinned checks and temp/atomic writes.

- [ ] **Step 2: Run them and fail.**

  Run: `bash src-tauri/scripts/provide-tinyasr-model.sh && cargo test -p dictation-assets`
  Expected: FAIL before implementation.

- [ ] **Step 3: Implement provider, staging and policy updates.**

  URLs are exactly the pinned HF/GitHub URLs in the spec. Verify compressed hash before decompression, then unpacked hash+size before atomically installing. Licences download from the pinned GitHub/HF commits and verify their own hashes; re-running downloads nothing. Add TinyASR crate/weights/Silero notice entries and licence text files; keep existing Whisper entries while still shipped. Add exact Git source to `deny.toml` and make CI run full `cargo deny check` (sources/licences as well as advisories/bans). Update resource-notice tests, but leave platform bundle manifests to their platform tasks. Do not add `wasm-bindgen`.

- [ ] **Step 4: Verify provider and policy.**

  Run twice and confirm no second download; run `cargo test -p dictation-assets`, the resource-notice tests and `cargo deny --manifest-path src-tauri/Cargo.toml check`. Expected PASS.

- [ ] **Step 5: Commit.**

```bash
git add src-tauri/scripts/provide-tinyasr-model.sh src-tauri/crates/dictation-assets src-tauri/resources/licenses package.json src-tauri/deny.toml THIRD_PARTY_NOTICES scripts/agent-resources.mjs scripts/agent-resources.test.ts .github/workflows
git commit -m "build(dictation): verify TinyASR assets and stage bundled models"
```

---

### Task 3: Desktop model host and streaming dictation

**Files:**
- Create: `src-tauri/src/dictation_engine.rs`
- Modify: `src-tauri/src/dictation.rs` (feature-gate the Whisper decode path; keep it compiling for flag-off build), `src-tauri/src/lib.rs`, `src-tauri/Cargo.toml` (feature `tinyasr-dictation`, default off)
- Test: `dictation_engine.rs`, `dictation.rs`, `src-tauri/tests/`

**Interfaces:**
- Consumes: Task 1 `Model`/`Session`/`TranscriptState`; Task 2 `materialize`; existing capture and `DictationState`.
- Produces:
  - Process-wide lazy `ModelHost` holding one verified `Model` for the language. `EngineHandle::start(model, config, sink)` creates a worker/session; `push`, `finish`, `cancel` route over channels. Config includes `max_seconds: 60`, `low_cpu: false`, thread cap `min(4, available_parallelism)`.
  - Existing Tauri command names/payloads unchanged. Event sink checks a generation token before emitting. Starting while a cancelled worker is still unwinding joins it on a background thread before loading/creating the next session; no IPC/UI thread blocks. Cancel is non-blocking.

- [ ] **Step 1: Write failing engine tests with injectable factory/clock.**

  Fake sessions cover: queued PCM order; 100 ms snapshot throttle while final immediate; finish barrier ordered after queued audio; sample-count 60 s cap (not a racing wall-clock timer); stop twice finishes once; cancel suppresses all snapshots/final including a blocked `push`; cancel during fake model load; start racing an old cancelled worker starts only after unwind; no stale generation emit. Test 59.99 s vs exactly 60 s sample boundary. Test stop-before-1 s maps `too-short`; silent finish maps `no-speech`; empty capped capture yields no-speech, non-empty capped yields `too-long` + words.

- [ ] **Step 2: Run focused tests and fail.**

  Run: `cargo test -p cottage dictation_engine`
  Expected: FAIL (module/handle absent).

- [ ] **Step 3: Implement worker, model reuse and desktop streaming.**

  Only when `feature = "tinyasr-dictation"` is enabled, resolve and verify model/VAD via `dictation_assets`, load `Model` once in `ModelHost`, never per dictation, and route dictation through the new worker. Worker owns its `Session`; UI state holds only generation/control. Queue audio with bounded chunks; apply events through `TranscriptState`; throttle snapshots 100 ms. Queue the 60 s finish marker behind exactly 60 s of samples. At finish, publish final once. Cancel flips epoch, clears queue, returns promptly; the worker discards results when its blocking call returns and then exits. The old epoch cannot emit into a new session. Keep the existing silent-zero macOS permission check before classifying silence. Keep the Whisper imports/window/LocalAgreement/VAD code compiled under `#[cfg(not(feature = "tinyasr-dictation"))]` so flag-off behavior is unchanged; do not delete old tests. Keep Android phone-call code untouched.

- [ ] **Step 4: Model-backed and command tests.**

  Add a synthetic 16 kHz mono WAV fixture generated by a documented open TTS voice (no personal recording); record generation source/tool/licence beside it. With `COTTAGE_TINYASR_TEST_MODEL_DIR`, assert final text contains letters and nonzero words; also assert two sequential dictations reuse one model (load counter/spy). Command test with fake capture: start → PCM → snapshots → stop final; cancel none; cap behavior. Run `cargo test -p cottage dictation_engine dictation` and `cargo check -p cottage`. Expected PASS.

- [ ] **Step 5: Commit.**

```bash
git add src-tauri/src/dictation_engine.rs src-tauri/src/dictation.rs src-tauri/src/lib.rs src-tauri/Cargo.toml src-tauri/Cargo.lock src-tauri/tests
git commit -m "feat(desktop): dictation on a reused TinyASR model"
```

---

### Task 4: Desktop live turns, packaging, workflow switch and TTS guard

**Files:**
- Modify: `src-tauri/src/dictation.rs` live/interruptible paths and `LiveCapture`
- Create: opt-in TinyASR desktop Tauri overlay config and opt-in package scripts (`*:tinyasr`)
- Modify: desktop feature-gated Tauri registration/package scripts only; leave default configs, Whisper provider references/assets and existing workflows untouched for rollback
- Test: live loop/dictation contract/resource-manifest/TTS tests

**Interfaces:**
- Consumes: Task 3 worker/model; existing capture/AEC/barge-in.
- Produces: `LiveCapture` has separate `device_lost` and retention flags; live no longer sets a 60 s cap. Session-per-turn uses `Model::session` on the shared model. Turn end = EOU > 0.5 latched once, or 2.5 s of continuous post-speech silence fallback.

- [ ] **Step 1: Write failing live/resource tests.**

  Cover: >60 s live turn continues and never reports device loss; real source loss maps `no-input-device`; EOU 0.51 finishes once immediately stops feeding and queues finish behind queued PCM; EOU after ReplyStarted ignored; ReplyStarted invalidates old epoch; mute/unmute discards session; barge-in starts a seeded session from the AEC-cleaned pre-roll + current audio; ReplyEnded does not resume old session; silence fallback finishes once; Stop/Cancel no late events. Resource-manifest tests assert the flag-on desktop overlay adds TinyASR model/licences without removing the default Whisper assets, while flag-off defaults keep the current bundle; Kokoro model/voices/lexicon and TTS licences remain in both. Run existing TTS tests as the guard.

- [ ] **Step 2: Run and fail.**

  Run: `cargo test -p cottage live_turn resource_manifest && cargo test -p cottage tts`
  Expected: live/resource tests FAIL before implementation; TTS baseline passes.

- [ ] **Step 3: Implement live semantics and packaging.**

  Only in the `tinyasr-dictation` build: keep one capture and the existing energy-based barge-in/AEC bridge. Maintain an AEC-cleaned rolling pre-roll ring for the current turn; on barge/turn start seed the session with that pre-roll + current block, feeding only raw cleaned PCM (never the gate's zeroed output). On EOU/fallback, stop feeding, enqueue finish, publish final once. ReplyStarted/Stop/Cancel invalidate epoch and suppress old events. ReplyEnded starts no session; a new turn starts only on barge/start. Mute/Unmute drops queued session state across the gap. In this feature build, `LiveCapture::pump` does not set the old live `MAX_SECONDS` cap; memory stays bounded by TinyASR/internal discard. Add a TinyASR resource overlay/config and licences for the opt-in build, and opt-in package scripts `desktop:dev:tinyasr`/`desktop:build:tinyasr` that set `COTTAGE_TINYASR=1` and the Cargo feature. Keep default Tauri resources, `provide-whisper-model.sh`, desktop scripts/workflows and old live tests unchanged for rollback. TTS files/configs untouched.

- [ ] **Step 4: Verify live, package contents and TTS.**

  Run focused live tests, all TTS tests, resource-manifest/TTS resource test, and update `bun.lock` only if package scripts changed. If host permits, run desktop build; otherwise run provider + `cargo test -p cottage` and inspect packaged resource list. Expected PASS; installed desktop dictation works with network disabled.

- [ ] **Step 5: Commit.**

```bash
git add src-tauri package.json bun.lock .github/workflows
git commit -m "feat(desktop): TinyASR live voice and relocatable model bundle"
```

---

### Task 5: Android native engine, capture, live routing and package

**Files:**
- Modify Rust plugin behind opt-in Cargo feature: `src-tauri/plugins/tauri-plugin-dictation/Cargo.toml`, `src/lib.rs`, `src/native_commands.rs`; create `src/android_engine.rs`
- Modify/create Kotlin only in the feature-selected path: `android/src/main/java/ai/cottage/app/dictation/DictationPlugin.kt`, `TinyAsrNative.kt`, `PcmCapture.kt`, `TalkOverCapture.kt`, `TalkOverGate.kt`, gating stale tone-silencer calls where TinyASR emits no tone; flag-off build keeps current SpeechRecognizer path active
- Create: opt-in Android resource overlay/build wrapper and opt-in CI job; leave `src-tauri/tauri.android.conf.json`, existing Android resource tests/workflow and flag-off behaviour unchanged
- Modify frontend: behind `__COTTAGE_TINYASR__`, Android mobile port selection (`endsOnFinal: false` only for Android TinyASR), leave iOS port `endsOnFinal: true`, flag-off Android OS path and Swift untouched
- Tests: Rust host + JNI boundary tests, Kotlin JVM tests, flag-off regression tests, device checklist

**Interfaces:**
- Consumes: Task 1 core, Task 2 `dictation-assets`, existing plugin commands/service/permission/talk-over, `PcmCapture` injectable recorder factory, Kotlin `TinyAsrEvents { onEvent(json); onError(code) }`.
- Produces:
  - Rust `AndroidEngineHost`: `configure` loads/caches one verified model; `start(session_id, low_cpu)` creates a session; bounded PCM channel; decoder thread owns session; callbacks posted to Kotlin main handler; participation via generation IDs. JNI exports are `extern "system"`, catch panics, cache one `GlobalRef` callback, attach/detach decoder thread, and release globals on teardown.
  - Kotlin `TinyAsrNative.configure(asrPath, vadPath): String?`, `start(sessionId, language, lowCpu, events)`, `push(sessionId, pcm: FloatArray)`, `finish(sessionId)`, `cancel(sessionId)`, `release()`. Kotlin can inject a fake native bridge for JVM tests.
  - `PcmCapture` (mono 16 kHz PCM16 → float) for dictation/stream; one `TalkOverCapture` owns live input. `stem`/gate only emits barge trigger; recognizer gets raw AEC-cleaned frames.

- [ ] **Step 1: Write failing tests first.**

  Rust fake-engine tests: one model load reused across sessions; bounded queue overflow stops session with `decode-failed`; blocked push + cancel suppress events; panic in engine converted to `decode-failed` without crossing JNI; callback re-entering finish/cancel does not deadlock (no lock held across callback); stale session ids ignored; model failure maps `model-invalid`. Kotlin JVM tests: injected recorder errors map permission→`permission-denied`, unavailable/read error/loss→`no-input-device`, engine init→`service-unavailable`/`decode-failed`, missing build capability only→`unsupported`; `PcmCapture` converts 16-bit to float and is idempotent on stop/release; a TinyASR streaming session does not mute media (assert no `VolumeSilencer`/tone hold); EOU commits text and does not end dictation stream; explicit stop/cap produces final once, cancel produces none; no `SpeechRecognizer` in status/start/stream/live source path. Status/start gates require model availability, not API 31/SpeechRecognizer availability. Frontend test asserts Android port `endsOnFinal === false`, iOS stays `true`.

- [ ] **Step 2: Run tests and fail.**

  Run focused Rust plugin tests and Kotlin Gradle unit tests. Expected: FAIL until bridge/capture exist.

- [ ] **Step 3: Implement capture, JNI engine host and plugin routing.**

  Status/start/stream check bundled verified model through `dictation_assets` (persistent app-local content-addressed path, re-verified before reuse), materialize off the UI thread; no API-31/is-on-device gate; `model-invalid` when missing. Replace SpeechRecognizer for dictation/stream/live:
  - Dictation/stream use `PcmCapture`; one TinyASR session from start until stop/60 s cap, EOU only commits. On stop/cap enqueue finish behind captured audio and emit one terminal event; cancel discards. No timeout fake-final. Android TinyASR frontend port has `endsOnFinal: false`.
  - Live reuses TalkOverCapture as sole mic owner. Capture continuously to AEC-cleaned raw PCM. Gate only triggers barge-in. On new turn/barge, seed a session with pre-roll + current block and then feed raw cleaned frames; if assistant reply starts, close/cancel old turn; on EOU/fallback finish/publish. Preserve foreground service, permission and existing barge behavior.
  - JNI: copy FloatArray to owned PCM then enqueue; never call Kotlin while holding engine lock. Decoder thread owns `Session`; Kotlin callbacks post to main Handler. Bound queue to absorb worst-case latency; overflow fails visibly and stops audio. `configure` loads once and reuses; release on teardown. Set thread count up to four big-core recommendation; live `low_cpu: true`; set audio thread priority where Android allows. Remove whole-session/transition tone muting from TinyASR paths; verify media volume is unaffected.

- [ ] **Step 4: Package and verify Android.**

  Add TinyASR model/licences in an opt-in Android resource overlay/config used only by the `COTTAGE_TINYASR=1` wrapper, with `tauri.android.conf.json` and the default Android job left unchanged. Ensure the flag-on APK has no iOS/Kokoro assets and flag-off keeps the OS path/bundle. Add an opt-in CI job for the enabled Android build; keep existing workflow as rollback coverage. Run Rust tests both features, Kotlin unit tests, flag-off regression tests, debug Android build via the opt-in wrapper using documented command, and device checklist: permission deny/allow, dictation, silent/worded cap, cancel during load, live barge-in/talk-over/AEC, headset loss, background service, repeated sessions, missing/corrupt model, media volume not muted. Also run iOS build/tests to verify shared frontend/plugin changes didn't affect iOS.

- [ ] **Step 5: Commit.**

```bash
git add src-tauri/plugins/tauri-plugin-dictation src-tauri/tauri.android.conf.json src/m1/dictation.ts src/m1/dictation.test.ts docs/android-build.md .github/workflows scripts
git commit -m "feat(android): run TinyASR dictation and voice on native capture"
```

---

### Task 6: Browser WASM C ABI and build-time asset boundary

**Files:**
- Create: `src-tauri/crates/tinyasr-browser/Cargo.toml`, `src/lib.rs` (cdylib, C ABI + `now` clock shim)
- Create: `scripts/build-tinyasr-wasm.sh`
- Create/modify: `scripts/vite-tinyasr-plugin.ts`, `vite.config.ts`, `src/env.d.ts`, `.gitignore`, `package.json` (`tinyasr:wasm`, `build:web:tinyasr`), opt-in workflow
- Test: wasm build + host-side serialization tests; artifact/boundary checks

**Interfaces:**
- Consumes: Task 1 core; repository Rust toolchain/target; Task 2 pins/model.
- Produces: generated gitignored `src/m1/voice/browser/generated/tinyasr_browser.wasm`; C exports allocate/free, load model bytes, start session, push PCM, finish, cancel, free; each event call returns a per-call UTF-8 JSON string. `build-tinyasr-wasm.sh` checks `wasm32-unknown-unknown` target and builds with `RUSTFLAGS="-C target-feature=+simd128"` single-threaded, no wasm-bindgen. Vite virtual module `virtual:tinyasr-browser-assets` (declared in `src/env.d.ts`) yields hashed wasm/model URLs and pin hashes only when both `!TAURI_ENV_PLATFORM` and `COTTAGE_TINYASR=1`, and an `unsupported` stub/`null` otherwise. The plugin fails an enabled web production build with a clear command if wasm/model/provision output is missing, and emits TinyASR licence files plus a web notices document. New `build:web:tinyasr` sets `COTTAGE_TINYASR=1` and runs `tinyasr:provide`, `tinyasr:wasm`, trust-root generate, `vite build`; the existing `build`/web commands remain flag-off defaults with no browser mic assets.

- [ ] **Step 1: Write failing serialization/boundary tests.**

  Test JSON serialization of core events/errors via the wrapper's pure helper; test Vite plugin selection by env (`TAURI_ENV_PLATFORM` present → native stub/no emitted model/wasm; unset → web assets emitted hashed and pins probed). Assert generated output path is gitignored and build outputs contain no `resolve/main`, no model committed and no licence omissions. Build script check fails cleanly when target absent.

- [ ] **Step 2: Run and fail.**

  Run: `bash scripts/build-tinyasr-wasm.sh && cargo test -p tinyasr-browser --lib`
  Expected: FAIL before crate/script exists.

- [ ] **Step 3: Implement C ABI wrapper, script and Vite boundary.**

  Export a small C ABI from the wrapper (`alloc`, `dealloc`, `load`, `start`, `push`, `finish`, `cancel`, `free`) with catch-unwind boundaries and a single-threaded build. Loader copies JS bytes/samples into wasm memory and copies returned strings out before the next call. Build script uses no generated JS and emits only the wasm file under gitignored generated dir. Vite plugin copies `en.tzf`, `silero_vad.onnx`, licence files and notices into web output from the provider paths with content-hashed names; keys inclusion on `tauriBuild = Boolean(process.env.TAURI_ENV_PLATFORM)` AND `COTTAGE_TINYASR === "1"`, not Vite mode. Native or flag-off builds get stub/unavailable assets and emit none. Add `build:web:tinyasr` and an opt-in workflow job that uses it + validates artifact contents/headers; existing default web workflow keeps building/running flag-off.

- [ ] **Step 4: Build and inspect artifacts.**

  Run: `bash scripts/build-tinyasr-wasm.sh`, `cargo check -p tinyasr-browser --target wasm32-unknown-unknown`, `bun run build:web:tinyasr`, `bun run build` (flag-off web), and a native flag-on build. Expected: flag-on web dist has hashed wasm, both models, licences and notices; flag-off web and native builds omit them; generated files ignored.

- [ ] **Step 5: Commit.**

```bash
git add src-tauri/crates/tinyasr-browser scripts/build-tinyasr-wasm.sh scripts/vite-tinyasr-plugin.ts vite.config.ts src/env.d.ts .gitignore package.json .github/workflows src-tauri/Cargo.lock
git commit -m "feat(browser): build TinyASR wasm and gate web-only assets"
```

---

### Task 7: Browser worker, verification, port and capabilities

**Files:**
- Create: `src/m1/voice/browser/wasmLoader.ts`, `workerProtocol.ts`, `tinyasrWorker.ts`, `browserDictationPort.ts`, `browserEngine.ts`
- Modify: `src/m1/dictation.ts` (selection/copy hooks; no fresh port per call), `src/m1/voice` capability probe, `src/m1/capabilities.ts`, `docs/parity.md`, parity baseline/tests
- Test: browser module unit tests, dictation/composer tests, parity tests, iOS-selection test

**Interfaces:**
- Consumes: Task 6 virtual assets/WASM; existing `DictationPort`, throttle helper and error union.
- Produces:
  - Worker messages: main→worker `start {sessionId, asrUrl, vadUrl, asrSha256, vadSha256, language:"en", lowCpu}` / `audio {sessionId, pcm}` (transfer) / `finish {sessionId}` / `cancel {sessionId}`; worker→main `started {sessionId}`, `transcript {sessionId, committed, tentative, phase}`, `level` not here, `error {sessionId, code}`, `finished {sessionId}`. Model loaded once per worker; session per dictation.
  - `browserDictationPort` memoized singleton implementing only `status/start/stop/cancel/startStream/stopStream/cancelStream/onTranscript/onLevel`; no live/talk-over methods, `endsOnFinal=false`; it owns capture (Task 8). `browserDictationAvailable()` checks web assets, secure context, `getUserMedia`, AudioContext, AudioWorklet, `crypto.subtle`; no permission request.
  - `capabilities.ts` + `docs/parity.md` + baseline/tests gain a dictation capability row: desktop/Android available, web dictation available (voiceChat still absent with revised reason), iOS existing status. Selection remains native on Tauri/iOS even if browser globals are mocked.

- [ ] **Step 1: Write failing worker/port/copy tests.**

  Fake Worker/Crypto/Cache Storage. Cover: asset fetch same-origin; unpacked hash verify before load; mismatch/404/network → `model-invalid` not cached; cache quota failure non-fatal; verified cache reuse; model loaded once across two normal dictations; `started` only after load; stale session IDs ignored; bad `start` while active rejected without corrupting state; worker `onerror`/`messageerror` mid-session emits synthetic final + one mapped error and rejects pending stop; cancel during fetch terminates worker and ignores late messages; queue overflow → `decode-failed`; `onTranscript` throttle collapses bursts but never delays final; normal stop keeps worker alive, cancel terminates/recreates. Port test asserts memoization, `live === false`, `endsOnFinal === false`; resolver returns same instance for attach/finish. Error-copy tests realm-specific: web `model-invalid` mentions connection/reload, native mentions repair/reinstall; web `unsupported` mentions secure/current browser; native/Android existing copy unchanged. Parity/iOS tests assert web shows dictation control not voice mode; iOS still selects OS port.

- [ ] **Step 2: Run and fail.**

  Run: `bun test src/m1/voice/browser src/m1/dictation.test.ts src/m1/capabilities.test.ts` (or the existing capability/parity test paths).
  Expected: FAIL before implementation.

- [ ] **Step 3: Implement worker/port and capability selection.**

  Worker uses WebCrypto SHA-256 with the pinned unpacked hashes from Task 6; fetch with same-origin credentials; cache only verified bytes keyed by URL+hash; free JS references after wasm load; keep one loaded model and a queue with a fixed sample cap. Parse wasm JSON into core events using `TranscriptState` semantics in TS or return already-mapped events from wasm; do not diverge join/spacing. Send transcript/phase/error with session IDs; finish final once. Port memoizes worker and owns capture start/stop/cancel ordering described in spec: getUserMedia then worker start (no audio fed until `started`), failure stops tracks, capture failure never fetches the model, stop releases tracks before awaiting finish, cancel kills worker. Mid-session errors synthesize a final event so composer closes, then reject pending stop with a coded error. Wire `dictationEngine()` to return the browser port only when `__COTTAGE_TINYASR__` is true and available; keep flag-off browser behavior unchanged (no microphone), memoize the port and keep native selection precedence. Add starting state/announcement in engine/composer (no new error/wire code). Update capabilities/parity/browser-absent reason and tests. Insecure/missing-API paths never request the mic.

- [ ] **Step 4: Run unit tests.**

  Run the focused browser/dictation/capabilities/parity tests. Expected: PASS including fake-worker crash, stale IDs, cache, copy and iOS-selection cases.

- [ ] **Step 5: Commit.**

```bash
git add src/m1/voice/browser src/m1/dictation.ts src/m1/capabilities.ts docs/parity.md scripts/parity-check-baseline.json scripts
git commit -m "feat(browser): verified TinyASR worker and dictation port"
```

---

### Task 8: Browser capture, AudioWorklet, web CSP and real-browser smoke

**Files:**
- Create: `src/m1/voice/browser/browserCapture.ts`, `pcm-worklet.ts` (emitted JS asset), tests
- Modify: Task 7 port/engine to own capture; composer starting/busy feedback if not already in Task 7
- Create: `scripts/ui-tests/tinyasr.pw.ts` (dedicated Playwright project/config), synthetic wav fixture, smoke script/serve helper
- Modify: CSP docs/config if host config is in repo; deploy header check script; package scripts
- Test: unit + Playwright Chromium + capability cases

**Interfaces:**
- Consumes: Task 7 port/worker, Task 6 emitted assets.
- Produces:
  - `BrowserCapture.start(callbacks {onFrame, onLevel, onError}): Promise<void>`, `stop()`, `cancel()`, `dispose()`. Creates/resumes `AudioContext({sampleRate:16000})` synchronously in the user gesture, loads emitted worklet via typed `?worker&url`/plugin URL, requests mono `getUserMedia`, delivers 256-sample float blocks and one RMS level path (~60 Hz). Worklet averages channels, buffers 128-frame render quanta to 256, outputs silence, returns true. Error mapping table: denied→permission-denied; absent/read/lost/track ended→no-input-device; insecure/missing AudioWorklet/16k rejection→unsupported; late permission after cancel stops stream. Release tracks/context/worklet once.
  - Real-browser test project serves `dist` from `build:web:tinyasr`, launches Chromium with fake media flags and synthetic 16 kHz WAV, reaches composer via test-only signed-in/entitled route fixture (or real route), covers start feedback/live+final text, track/indicator release, cancel, hash mismatch, reuse without refetch, all requests same-origin. Document Firefox/Safari capability result or unsupported mapping. Add a flag-off build/assertion that no browser mic control appears and no wasm/model assets are emitted.

- [ ] **Step 1: Write failing unit tests.**

  Inject fake mediaDevices/AudioContext/worklet. Cover every mapping above; 16 kHz constructor rejection; non-16k context refusal; missing AudioWorklet/secure context never opens mic; track ended mid-session triggers one error; stop/cancel/late permission release exactly once; worklet buffering 128→256, stereo→mono, RMS 0..1, frame count; worker never receives audio before `started`; capture failure doesn't start worker; stop stops tracks while worker finishes; worker error stops capture. Assert emitted worklet URL is JS in web build and native build has stub/no asset.

- [ ] **Step 2: Run tests and fail.**

  Run: `bun test src/m1/voice/browser`, then `bun run build:web:tinyasr`. Expected: unit tests FAIL before capture; enabled web build must have assets from Task 6.

- [ ] **Step 3: Implement capture/worklet and wire port.**

  Build the worklet as a real emitted JS asset (do not serve raw TS); load via typed URL. Start flow: in the press handler synchronously construct/resume AudioContext; request stream; attach context/worklet; send worker start; only after `started` forward frames and announce listening. Starting state shows busy/“Starting dictation…” and is aria-live/aria-busy friendly; model load failure stops stream and shows one `model-invalid`; permission/capture failure never fetches 40 MB. `stop` stops tracks first then signals finish and awaits `finished`; `cancel` drops all and terminates worker. Capture track ended while recording maps error and closes session. Rescue late permission resolutions. Add concise UI hint that dictation understands English (existing settings/dictation surface, follow DESIGN.md); no language picker. Add web CSP contract documentation and a header-check script for the deployed origin (`worker-src 'self'`, `script-src 'self' 'wasm-unsafe-eval'`, `connect-src 'self'`, `media-src 'self' mediastream:`); if deployment header config is in this repo add it, otherwise make the check a release gate. Do not widen native CSP unnecessarily.

- [ ] **Step 4: Add and run real-browser smoke.**

  Create synthetic 16 kHz speech WAV fixture from an open TTS voice (provenance file, no personal recording). Configure Playwright Chromium with `--use-fake-device-for-media-stream`, `--use-fake-ui-for-media-stream`, `--use-file-for-fake-audio-capture=<fixture>`. Expose the web notices/licence route and link it from the existing settings/legal surface (or a minimal notices route linked there), following the UI design rules. Run against built web output through test harness. Assert: clicking dictate shows starting then listening, live text then final on stop, mic indicator/tracks released while transcribing, cancel immediate, corrupt/hash-mismatch asset → model-invalid, second dictation does not refetch/reload model, all network URLs same-origin, no speech request to other hosts. Run unit suite + smoke. Expected PASS (or record explicit unsupported-browser finding; no silent skip).

- [ ] **Step 5: Commit.**

```bash
git add src/m1/voice/browser scripts/ui-tests/tinyasr.pw.ts scripts playwright.config.* package.json docs src-tauri
git commit -m "feat(browser): real mic capture and tested TinyASR dictation"
```

---

### Task 9: Contract docs, remaining cleanup and full gates

**Files:**
- Modify: `docs/voice-input.md`, `docs/voice.md`, `docs/parity.md`, `docs/android-build.md`, `docs/roadmap.md`; release docs and any workflow left from prior tasks
- Test: full repository gates and artifact verification; no functional code left for this task

**Interfaces:** consolidates documentation after implementation; no new feature behaviour.

- [ ] **Step 1: Update contracts.**

  In `voice-input.md`: TinyASR English v11 on desktop/Android/browser, iOS unchanged; model reuse/session lifetime; 60 s dictation precedence (words→too-long, none→no-speech/too-short); live EOU > 0.5 or 2.5 s silence fallback, no call cap, pre-roll barge-in, seed/epoch rules, mute discards; browser dictation only, first use fetches same-origin bundled assets then can be offline, no voice mode; Android continuous streaming and no tone mute; accurate realm copy; local-only guarantee. Update `voice.md`, parity, android build and roadmap claims (remove stale "browser has no microphone", OS-only Android statements, old Whisper/60 s retained audio). Document web CSP required headers and artifact checks.

- [ ] **Step 2: Exhaustive stale-path/build scan.**

  Search new TinyASR paths for `resolve/main`, unpinned model URLs and generated files; verify default flag-off code/assets/providers are unchanged. Old Whisper/OS paths intentionally remain for rollback. Verify iOS `git diff` paths are empty. Check workflows: existing jobs retain flag-off builds; opt-in jobs set `COTTAGE_TINYASR=1` and the Cargo feature, provision TinyASR, use `build:web:tinyasr`/desktop opt-in scripts and validate artifacts/headers; cache keys watch pin JSON; cargo deny full. Check tracked files for generated output/models.

- [ ] **Step 3: Run full gates.**

  Run repository-required checks plus:

```bash
bash src-tauri/scripts/provide-tinyasr-model.sh
cargo deny --manifest-path src-tauri/Cargo.toml check
cargo check --workspace --all-targets
cargo test -p dictation-core
cargo test -p dictation-assets
cargo test -p cottage dictation live_turn tts
bun run typecheck
bun run test
bun run lint
bun run format:check
bun run build:web:tinyasr
bun run build
bash scripts/check-boundaries.sh
```

  Run the repository's UI/Storybook checks, desktop build with model provisioning, Android debug build + unit tests, iOS build/tests, and the Playwright TinyASR smoke. Model-backed core/desktop tests run with provisioned models, not skipped. Expected PASS. If any host cannot run, report exact missing host command/result rather than claiming pass.

- [ ] **Step 4: Inspect final artifacts and hygiene.**

  Verify: flag-on desktop bundle has TinyASR and no browser wasm/models, TTS/Kokoro intact; flag-off default bundle still carries the old Whisper assets and paths; Android flag-on APK has TinyASR/licences, flag-off uses old OS recognizer; flag-on web dist has hashed wasm, uncompressed model files, licence files and notices, no resolve/main/third-party speech host, CSP headers check passes; flag-off web has no mic/wasm; `git status --porcelain` clean of generated/model files; `THIRD_PARTY_NOTICES` matches what ships.

- [ ] **Step 5: Commit.**

```bash
git add docs .github scripts package.json THIRD_PARTY_NOTICES RELEASING.md
git commit -m "docs(dictation): document TinyASR contract and release verification"
```
