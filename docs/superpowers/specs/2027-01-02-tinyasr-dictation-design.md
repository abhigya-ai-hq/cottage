# TinyASR dictation everywhere except iOS: design

**Date:** 2027-01-02
**Status:** proposed for review

## Intent

Replace every non-iOS speech recogniser in Cottage with the bundled, on-device TinyASR model, and add local dictation to the browser. This covers desktop dictation and voice mode, Android dictation and voice mode, and web dictation. iOS keeps `SFSpeechRecognizer`; read-aloud and its TTS engines must not change.

TinyASR is a Rust library with INT4 Zipformer models, an embedded punctuation/capitalisation model, a Silero VAD and an end-of-turn head, licensed Apache-2.0. It recognizes 16 kHz mono float audio, one named language per session, and emits committed words, replaceable partial words and end-of-turn probabilities. It is speech-to-text only; this plan does not change text-to-speech.

## Goals

- Desktop macOS, Windows and Linux use TinyASR for the composer microphone, streaming dictation and live voice mode.
- Android uses TinyASR instead of Android's on-device `SpeechRecognizer` for dictation and live voice mode, while keeping its foreground-mic service, permission flow, talk-over gate and the audio path that echo cancellation protects.
- The browser offers mic dictation using a WASM build of TinyASR on the web build. Capture and recognition are local; model bytes are served same-origin by the web app. No audio goes to a server.
- TinyASR consumes the platform audio contract already used here: 16 kHz mono float PCM, local-only processing, one dictation per document, and the existing UI event and error vocabulary.
- Recognition model bytes are runtime-verified against pinned hashes in every shell. Models are build-time bundled, never fetched from a third party by the installed app.
- Adding the TinyASR path without touching TTS, iOS, or Android's unrelated phone-call VAD code; old paths stay in the repository for flag-off rollback until a later cleanup.

## Non-goals

- iOS dictation, the Swift `SFSpeechRecognizer` plugin, iOS voice mode, or bundling TinyASR on iOS.
- Browser voice mode, browser barge-in, or browser TTS changes. The browser gets dictation only. Its read-aloud path and platform voices are untouched.
- Language selection, spoken-language identification (`tinylid`), paragraph formatting (`tinypar`), or non-English model packs. This release bundles the English v11 pack and names TinyASR language `en`.
- Changing cloud TTS, phone-call VAD, OCR, or any server feature.
- Downloading models from Hugging Face or another host from the running client. A browser first use fetches bundled assets from the app's own origin and can then work offline; it never contacts Hugging Face.

## Constraints and decisions

- TinyASR source is pinned to GitHub commit `1aeee83863b9fd795a8b994965d379735dfdab67` (crate 0.2.0, model/library version 11). Model artifacts are pinned to Hugging Face revision `92e3cd22052e233b2eec70f91f5fafb6ceda338b`; no `resolve/main` URL is used.
- Pinned files and licence texts:

  | File | Compressed or source SHA-256 | Unpacked SHA-256 / size |
  |---|---|---|
  | `models/en.tzf.gz` | `90099a89382206519d84202a902d818cac6779187932e2b1f4571c48ba314574` | `23bdcaa1fa8d67162e9445edf5940ab615dd761c69729337292efb5453e732bb`, 39890767 bytes |
  | `models/silero_vad.onnx.gz` | `4f4fd094f7d05a852d037c5c190c91fd2c0b87047f4f788da63ad7322e7fbc13` | `f6f4407b41e05e277e7f5cfd9b9ae957b1dfe763c6076a934734c0b448e09b31`, 2204103 bytes |
  | TinyASR repository `LICENSE` at the pinned commit | `cfc7749b96f63bd31c3c42b5c471bf756814053e847c10f3eb003417bc523d30` | 11358 bytes |
  | TinyASR model repository `LICENSE` at the HF revision | `58d1e17ffe5109a7ae296caafcadfdbe6a7d176f0bc4ab01e12a689b0499d8bd` | 11357 bytes |
  | Silero VAD `LICENSE` at `snakers4/silero-vad` commit `446da2ad95fc90d67a3b12e12ea3f5410b9b3ec4` | `2e63e9a38b6e8fc0c7bc37ce174caca1862870856c6daf5697cfb785e925520b` | 1075 bytes |

- One tracked JSON pin file under `src-tauri/` is the source of truth for every URL, revision, hash and size. The build provider, Rust runtime verifier, Vite asset emitter and tests read that file; values are not copied into separate scripts or constants.
- Models are fetched at build time, verified in both compressed and unpacked form, and never committed. The installed desktop/Android app opens no network socket to recognize speech. The web app fetches only hashed model/licence files from its own origin.
- Web builds carry the WASM module, hashed model files, licence files and a third-party notices document. Native Tauri builds omit all browser/WASM assets. Android carries the model files in the APK. iOS manifests and sources do not change.
- Desktop and Android keep the UI protocol in `docs/voice-input.md` and `src/m1/dictation.ts`. No new dictation error code or wire event is introduced. Native and web get realm-accurate copy for the same existing codes.
- Browser wording is accurate: `model-invalid` covers load/download/verify failure and says to check the connection and retry/reload on the web; native says to reinstall/repair the app. `unsupported` on the web describes a secure-context/current-browser requirement, not that the device lacks dictation.
- The 60-second dictation cap stays. If captured words exist, the stop reason is `too-long` and the words are kept; an empty capped capture reports `no-speech` (or `too-short` below one second), never "your words were kept". Live voice mode has no call-duration cap. TinyASR's internal bounded streaming context replaces the old 60-second retained-turn-audio rule.
- Dictation is English-only in this release. Host locale does not gate the mic (an English speaker can use an English UI on a non-English system); the UI states that dictation understands English, and non-English speech is unsupported. No cloud or OS recogniser fallback exists. Non-English packs are a later build-data addition.
- Engine model lifetime is separate from session lifetime. A loaded model (about 120 MiB resident) is reused across dictations and turns in a host process; a session is created per dictation/turn. Browser keeps the model in its worker while alive and reuses the cached, verified bytes after a worker restart.
- TTS and its bundled Kokoro files are out of scope. Android's `phone_call.rs` may keep its Whisper VAD dependency; no unrelated Whisper code or licence is removed while it is still compiled or shipped.
- **Rollback build flag:** TinyASR is opt-in at build time with `COTTAGE_TINYASR=1`. With the variable unset, the shipped desktop/Android/browser behaviour, assets, commands and dependencies are exactly today's Whisper/OS-recognizer/no-browser-mic paths. No runtime flag, database migration or remote config is involved: rebuilding without the variable restores the old build. Rust uses a Cargo feature on the Tauri crate/mobile plugin; Vite exposes a `typeof __COTTAGE_TINYASR__` guard from the same environment variable; native resource overlays and browser/WASM assets are emitted only when the flag is on. Existing Whisper code, models, scripts and OS-recognizer paths stay in the repository until a later cleanup change, so rollback needs no revert. Default tests exercise flag-off paths; flag-on tests run with `COTTAGE_TINYASR=1`.

## Approaches considered

1. **Swap the recogniser behind each platform's existing host (chosen).** Keep desktop capture/AEC, Android capture/service/AEC, and build one browser capture path. Put TinyASR behind a small shared Rust core; desktop calls it directly, Android reaches it through the existing plugin via JNI, and the browser calls a WASM C ABI. The Tauri/frontend protocol changes only for browser selection, copy and continuous Android streaming. This keeps the audio/lifecycle code that already works.
2. **Reimplement all capture and voice-mode loops around TinyASR.** It would rewrite working AEC, foreground-service, talk-over, interruption and error handling on three platforms. Rejected: larger risk with no recognition benefit.
3. **Run TinyASR in a cloud or core-proxy service.** It breaks the local-only promise. Rejected.
4. **Use `wasm-bindgen` glue for the browser.** It adds a generated-JS boundary and another pinned toolchain; TinyASR already exposes a C ABI built as wasm. Rejected after the browser review; the web wrapper exports a narrow C ABI and a checked-in TypeScript loader controls all calls.

## Architecture

### Core: model plus sessions, shared by hosts

`src-tauri/crates/dictation-core` is a Rust crate shared by desktop, Android and the WASM wrapper. TinyASR's Rust session borrows the model, so the core uses TinyASR's C ABI handles inside safe wrappers, making model and session lifetimes independent. Unsafe pointer operations are confined there.

The core exposes:

- `Model`: loaded once from verified files or bytes with a language, thread count and version assertion. It verifies SHA-256 against the pin file before loading, asserts the model version is 11 and owns the `tinyasr_models` handle until dropped. `Model::session(&self, low_cpu: bool)` creates a session sharing the model. Concurrent sessions are allowed only as TinyASR permits; the host still enforces one user dictation.
- `Session`: owns one `tinyasr_session` handle plus an `Arc<Model>`, buffers incoming PCM into TinyASR's required frame size if needed, calls `push`/`finish`, parses TinyASR event JSON and exposes `CoreEvent`s. Callers may pass arbitrary positive sample counts; tests prove ragged 1/160/256/320-sample pushes produce the same final text as one contiguous push. `cancel` marks it dead; no further events are returned.
- `TranscriptState`: reconciles TinyASR `Commit`, `Partial { open, tail }`, `Replace`, `Eou { p }` and `join` flags. `committed` accumulates committed words; `tentative` is the current `open` followed by `tail`; partial replaces partial, never appends. `Replace` replaces all committed words (required when tinypar is enabled later; without it TinyASR only emits Replace at finish). EOU exactly 0.5 is not ended; NaN is ignored. Emits `TurnEnded` for each EOU > 0.5; hosts latch the first one per turn. `FinishResult` contains events and `final_text: Option<String>`; core does not decide whether silence is a dictation error or a live re-listen.
- `DictationError` with `code() -> &'static str` using the existing union: `permission-denied`, `no-input-device`, `too-short`, `no-speech`, `model-invalid`, `decode-failed`, `on-device-unavailable`, plus existing capture/service codes as produced by hosts. TinyASR load/format/version/hash errors are `model-invalid`; runtime C API/parse errors after start are `decode-failed`.

The core owns no microphone, filesystem watcher, Tauri handle or thread. Hosts own threads, queues, permissions, rounding policy and delivery. A tiny model-backed test runs only when `COTTAGE_TINYASR_TEST_MODEL_DIR` is set; default tests use event fixtures and invalid bytes.

### Shared resource staging

`src-tauri/crates/dictation-assets` resolves bundled resources through Tauri's asset resolver and stages them into persistent app-local storage (not evictable cache) under a hash/version path, e.g. `dictation-models/tinyasr/<unpacked-sha256>/en.tzf`. It verifies the unpacked hash before every reuse, writes through a temp file and atomic rename, rejects symlinks, and never trusts a pre-existing filename. If a cached file mismatches it deletes it and rematerialises once; failure is `model-invalid`. Desktop and the Android plugin both use this crate; the plugin does not depend on the app binary crate. Model materialisation runs off the UI thread and can be cancelled before load.

### Desktop

`src-tauri/src/dictation.rs` keeps cpal capture, resampler, level publisher, AEC3 barge-in, command slots, generation checks and Tauri event names. In the TinyASR feature build, the Whisper decoder, rolling-window/LocalAgreement code and ggml VAD gate are cfg-disabled; the flag-off build keeps compiling and using them unchanged.

A process-wide lazy `ModelHost` loads the verified English model once and reuses it for all sessions. Each session gets a decoder worker thread and bounded PCM queue. Commands never hold state locks across model load, push, finish or callback. A session has a monotonic generation/epoch; cancellation flips its token, drops queued audio and makes every event sink check the epoch before publishing. `cancel` returns without waiting for a synchronous TinyASR call; a later start joins/unwinds the old worker on a background thread before creating its session, never on the UI thread. A new start cannot overlap the old worker's model call.

Dictation:
- One session starts per dictation/stream. PCM is enqueued; snapshots are throttled to 100 ms with final/phase immediate. The 60 s limit is a sample-count barrier queued behind exactly 60 s of samples, not a timer that can overtake queued audio. On limit, finish once; non-empty text keeps words and marks `too-long`, empty text yields no-speech (or too-short below one second).
- Stop queues a finish barrier behind already-enqueued audio; finish is called only on the worker. Cancel discards everything. Preserve the existing silent-zero/macOS microphone-denied check before treating low signal as no-speech.

Live voice:
- `DictationState` and capture/AEC remain. A turn is one TinyASR session, reusing the loaded model. Raw AEC-cleaned PCM is continuously captured. A new turn is seeded with the AEC-cleaned pre-roll ring (covering the preserved barge-in keep window) plus current audio, so the first word is not lost.
- EOU > 0.5 latches and ends the turn once. Immediately stop feeding that session; enqueue finish behind samples already queued; publish one final transcript and let the caller start the reply. If EOU never crosses 0.5, a fallback of 2.5 s of continuous silence after speech ends the turn. While the assistant reply is playing, barge-in energy still opens a new turn; `ReplyStarted` invalidates any lingering turn epoch and suppresses its late snapshots/finals. `ReplyEnded` does not resume an old session. Mute/unmute discards session state across the gap. Stop/cancel discard.
- Live `LiveCapture` no longer sets the 60 s retention flag and `device_lost` is a separate flag; only real source loss maps to `no-input-device`. A >60 s turn continues capturing and recognizing.

### Android

Android keeps the plugin boundary (`tauri-plugin-dictation`), permission/activity flow, foreground-mic service, and TalkOver/Barge machinery. It replaces `SpeechRecognizer` with AudioRecord capture and the shared native engine through a JNI surface on the plugin's Rust side.

- The plugin's status/start/streamStart checks no longer ask `SpeechRecognizer.isOnDeviceRecognitionAvailable` or require API 31. They check the bundled verified model. A missing/corrupt model is `model-invalid`; `unsupported` is reserved for a build with no dictation capability.
- `PcmCapture` (dictation/streaming) and the existing `TalkOverCapture` (live) own one AudioRecord at a time. AudioRecord uses mono 16 kHz `VOICE_RECOGNITION` where supported; if it cannot open/resample, that is a capture error, not silently wrong-rate audio. PCM16 is converted to float. Capture instances are injectable for JVM tests.
- TinyASR emits no OS recognizer tone. Remove the old whole-session/transition `STREAM_MUSIC` mute and tone silencer calls from TinyASR paths; retain volume restoration code only if another shipped capture path still produces tones. Verify ordinary streaming does not mute media.
- Streaming/dictation keeps one session until user stop or the 60 s barrier, not until the first sentence EOU. EOU commits text; plugin emits snapshots/finals with session generations. `endsOnFinal` is false for Android TinyASR streaming (true remains only for the iOS OS recognizer). On stop/cap, finish behind queued samples and emit one terminal event; on cancel, discard and emit no final. No timeout-based "pretend final" can duplicate a late one.
- Live mode keeps one talk-over capture continuously. The gate decides when user speech interrupts assistant audio; it must not feed its zeroed/altered output to the recognizer. The AEC-cleaned raw PCM ring is the recognizer input. On barge/start of a turn, create a session seeded with the AEC-cleaned pre-roll plus current block, then feed raw frames. When the reply starts, close the finished turn's session and stop feeding it; the next barge starts a new one. EOU/fallback end the turn as on desktop.
- JNI engine host: Kotlin copy/bridge interfaces are testable without real AudioRecord. A bounded queue (sized for worst-case latency) absorbs PCM. Overflow or a lost capture device fails the session with `decode-failed`/`no-input-device` and stops accepting audio, never silently dropping samples. The decoder thread owns the engine; events are posted to the plugin's main Handler, never while a host lock is held. Rust JNI entry points catch panics and never unwind across the boundary. Kotlin session IDs/generations reject stale callbacks. Cancellation marks the epoch and discards queued audio; responses arriving later are ignored. One Kotlin `GlobalRef` callback object is released on teardown.
- `AndroidEngineHost.configure` loads the model once per process and caches it; sessions per turn are cheap. Plugins release it on teardown. Thread count is capped at four and live uses TinyASR's low-CPU option; capture priority is set on Android audio threads.

### Browser

The browser path is a WASM adapter plus a thin TypeScript port.

- `src-tauri/crates/tinyasr-browser` compiles `dictation-core` for `wasm32-unknown-unknown` with SIMD128, single-threaded, as a `cdylib`. It exports a narrow C ABI: allocate/free buffers, load model bytes, start a session, push PCM, finish, cancel, free. It returns UTF-8 JSON events/errors in a per-call buffer; a small checked-in loader copies JS arrays into wasm memory, calls, copies the string out and parses it. There is no wasm-bindgen, no generated JS glue and no shared-memory/COOP-COEP requirement. A feasibility spike proves compile, load, push and finish before platform work relies on it.
- `scripts/build-tinyasr-wasm.sh` builds the cdylib with the repository's pinned Rust toolchain, verifies the target exists and writes only `tinyasr_browser.wasm` build output under a gitignored directory. The Vite plugin exposes it through a typed virtual module: only when `COTTAGE_TINYASR=1` and `TAURI_ENV_PLATFORM` is unset does it emit a content-hashed WASM URL; native, flag-off and Bun builds resolve a stub that reports unsupported. `src/env.d.ts` declares the module so `tsc -b` never imports a missing generated JS file.
- A dedicated Worker owns the module instance, the verified model bytes, `Model` and one active `Session`. It accepts `start {sessionId, asrUrl, vadUrl, language, lowCpu}`, fetches same-origin assets, verifies the unpacked SHA-256 with WebCrypto against the pin file, loads, and only then replies `started {sessionId}`. Model bytes are cached only after verification under URL+hash keys; `Cache.put` failure is non-fatal. Every load re-verifies bytes. The Worker reports bounded-queue/backpressure; if its incoming audio queue exceeds its cap it fails the session with `decode-failed` rather than growing memory or silently dropping audio. Normal stop keeps the loaded model and worker alive for the next dictation; cancel terminates the worker and releases everything; the next start creates a new worker and re-fetches only if cache is unavailable.
- Port/engine integration:
  - `browserDictationPort` is one memoized instance. It implements `status/start/stop/cancel/startStream/stopStream/cancelStream/onTranscript/onLevel` and deliberately omits all live/talk-over methods so `engine.live` stays false. `endsOnFinal` is false: worker final follows explicit stop, not an arbitrary engine sentence end. It owns `BrowserCapture`.
  - On start, the user gesture synchronously constructs/resumes the AudioContext. Start requests permission, gets the stream, starts the worker; until `started` the engine is in a starting/busy state with announced "Starting dictation…" feedback. Capture audio is not fed until the session starts; if load fails, the stream is stopped and one `model-invalid` is emitted. A capture failure never fetches/loads the 40 MB model, and the warm worker can be reused on retry. The start operation resolves only when both worker and capture are running.
  - `stop` immediately stops tracks (mic indicator off) then sends `finish`; worker's `finished` resolves stop. `cancel` stops capture, terminates the worker and ignores late messages. A worker `error`/`messageerror` or capture `onError` mid-session stops capture, sends a synthetic `phase: "final"` transcript to close the composer, stores the mapped code, and rejects any pending stop with it. A cap emits final text + completion; it is not an error that discards tentative text.
  - `onTranscript` passes through `createTranscriptThrottle` (150 ms, final not delayed), matching existing ports. Worker messages carry session IDs; stale IDs are ignored.
- Capture:
  - Construct `AudioContext({sampleRate: 16000})` inside the press handler; refuse with `unsupported` if it cannot produce a 16 kHz context. Load `pcm-worklet.ts` through a typed Vite asset module (`?worker&url` or emitted JS asset; verified in web dev and build), never as raw TypeScript. The worklet averages input channels to mono, buffers 128-frame render quanta to 256-sample blocks, emits RMS level (0..1) and posts blocks through its port. It outputs silence. A 256-sample block is 16 ms; there is one level path, not two.
  - `getUserMedia` asks for mono audio with browser defaults suitable for dictation; maps `NotAllowedError` to `permission-denied`, `NotFoundError`/`NotReadableError` to `no-input-device`, missing/insecure APIs to `unsupported`. A track `ended` during a session reports `no-input-device`. Every path stops tracks and closes the AudioContext once; a permission resolution arriving after cancel is immediately stopped and ignored.
- Failure/copy mapping: missing byte asset, model load/download/hash errors map to `model-invalid`; missing AudioWorklet/16 kHz context/insecure page maps to `unsupported`; a WASM compile/instantiate failure or mid-session decoder error maps to `decode-failed`. Browser-visible copy is realm-specific and tested for network error, 404/hash mismatch, cache quota failure, worker crash, insecure context, permission denial and unsupported APIs. `dictationEngine()` returns the browser engine only when the web assets are built and required APIs exist; it never fabricates live capability.
- Availability/capabilities: add an explicit dictation capability row to `capabilities.ts`, `docs/parity.md`, parity baseline/tests. Web advertises dictation, not voice chat; desktop/Android advertise both; iOS advertises existing OS dictation/voice status. The old browser `voiceChat` reason becomes "dictation only; reply voice and barge-in are unavailable" rather than claiming no dictation.
- CSP: native CSP already permits same-origin scripts, workers, media and `wasm-unsafe-eval`. The deployed web origin's CSP is host configuration outside Tauri; document the required response policy (`worker-src 'self'`, `script-src 'self' 'wasm-unsafe-eval'`, `connect-src 'self'`, `media-src 'self' mediastream:`) and verify the deployed response headers. If hosting config is in this repository, add it explicitly; if not, make the header check a release gate rather than silently assuming it.

### Build, assets and licences

- One tracked pin JSON drives provider, Rust verifier, Vite and tests. `provide-tinyasr-model.sh` downloads pinned model/licence URLs to temp files, verifies compressed SHA-256 before decompression, verifies unpacked SHA-256/size before atomic rename, and is idempotent. Model URLs use the HF revision, never `main`; licence URLs use pinned commits/revisions. It writes uncompressed model files under the existing gitignored `src-tauri/models/tinyasr/` (or a content-addressed subdir), plus licence copies used by packaging.
- Licences are staged into desktop/Android bundles and web output; web emits a notices document covering TinyASR, its model weights and Silero and links it from the app's existing settings/legal surface (or a minimal same-origin notices route linked there). Native `THIRD_PARTY_NOTICES` and resource validators include exact allowlists: flag-on desktop TinyASR/Kokoro/OCR and no old ggml speech weights (flag-off keeps current bundle); flag-on Android overlay TinyASR/OCR/licences and no Kokoro or iOS assets (flag-off keeps current OS path); iOS unchanged; flag-on web models/WASM/licences and no native model copies (flag-off emits none).
- `package.json` and Tauri scripts: web build is the default when `TAURI_ENV_PLATFORM` is unset (matching current Vite `tauriBuild` detection). With `COTTAGE_TINYASR=1`, `build:web:tinyasr` runs pin provision + wasm build + trust roots + `vite build` and fails if assets are missing; native Tauri builds use `TAURI_ENV_PLATFORM` and never emit web assets. The existing `build`/`desktop:build`/Android/iOS commands remain flag-off defaults. New `desktop:build:tinyasr`, Android build wrapper and web build scripts set the env and pass the Rust feature/overlay; CI adds opt-in jobs for these while keeping default jobs as rollback coverage. Do not remove old providers/assets/workflows.
- Supply chain: add the exact TinyASR Git source to `deny.toml` `allow-git` because unknown Git sources are denied. Run `cargo deny check` including sources and licences in CI, not only advisories/bans. No wasm-bindgen CLI dependency exists after the C ABI choice. Rust/target versions come from the repository toolchain.

### Failure and precedence table

| Situation | Dictation result | Live result |
|---|---|---|
| Microphone denied | `permission-denied` | error, no listening |
| Missing/lost capture device | `no-input-device` | error / re-listen per existing loop |
| Under 1 s captured | `too-short` | keep listening |
| No recognized words | `no-speech` | empty transcript, no `turn-error`, keep listening |
| 60 s with words | keep words, `too-long` | no call cap |
| 60 s with no words | `no-speech` (or `too-short`) | no call cap |
| Missing/corrupt/wrong-version/hash mismatch | `model-invalid` | `model-invalid` |
| TinyASR session/push/finish/JSON failure | `decode-failed` | turn error per existing loop |
| User stop | final if words, else no-speech | finish current turn |
| User cancel/reply start/mute | discard; no transcript | cancel/discard; no late events |
| Browser insecure/missing APIs/AudioWorklet | `unsupported` with web copy | unavailable |
| Browser bundle fetch/hash/format failure | `model-invalid` with web copy | unavailable |
| Browser worker crash mid-session | synthetic final + `decode-failed` copy | unavailable |

Android mapping: permission denial → `permission-denied`; AudioRecord unavailable, read error or lost device → `no-input-device`; model missing/unverified → `model-invalid`; decoder/session/JNI runtime error → `decode-failed`; only missing build capability/no recognizer → `unsupported`. `service-unavailable` remains for a retryable startup failure as already used.

## Testing and acceptance

- Core: event fixtures cover commit/partial/replace/EOU (0.49, 0.5, 0.51, NaN), first-word spacing, committed-then-tentative join, open+tail concatenation, Unicode/join text, empty replace and null finish. Tests cover ragged push sizes equal to contiguous input, model reuse across sessions, corrupt/truncated/wrong-version files, hash mismatch, runtime parse errors and cancellation before any emit. Model-backed test uses a synthetic, documented, redistributable 16 kHz mono fixture (not a personal recording) and is skipped only when no model is provisioned.
- Desktop: fake-engine tests cover blocked push + cancel, start racing an old worker, cancel during model load, 60 s sample barrier with and without words, stop/cancel idempotence, EOU exactly once, EOU racing ReplyStarted, silence fallback, mute/unmute, barge-in pre-roll, >60 s live turn with no device-loss error, silent-zero permission detection and no stale-generation events. Existing capture/level/AEC tests remain. Resource-manifest tests prove the flag-on desktop build has TinyASR and the flag-off default build still has its existing Whisper assets, and that Kokoro/voices/lexicon/TTS licences remain in both; run TTS tests.
- Android: JVM tests use injectable recorder/bridge to cover PCM conversion, error mapping, EOU/stop/cancel terminal rules, generation rejection, queue overflow, tone-silence removal, continuous streaming not ending at first EOU, and absence of `SpeechRecognizer` in status/start paths. Rust host tests use a fake event sink/engine for queue, panic boundary, lock-free callbacks, cancellation during a blocked call and model reuse. Device checklist: permission deny/allow, dictation, cap with/without words, cancel during load, live barge-in/talk-over/AEC, headset loss, background service, repeat sessions, model-missing and media-volume restoration. Run iOS build/tests to prove shared changes did not alter its recogniser route.
- Browser: worker tests cover sandboxed fetch, unpacked hash match/mismatch, cache quota failure, stale-session rejection, queue bound, worker `onerror`/`messageerror`, cancel during fetch, model reuse across dictations, and failure-code mapping; capture tests cover permission/lost track/insecure/missing worklet/16 kHz refusal, release after late permission, single level path and frame size. Port tests assert memoization, no live methods, `endsOnFinal === false`, throttle/final ordering, composer draft preservation through commit/replace/stop/cancel, and that `unsupported` never opens the mic. Build tests assert web output has hashed WASM/models/licences/notices, native output has none, and CSP headers are acceptable.
- Real browser: Playwright Chromium project serves the actual web build with fake-mic flags and a synthetic 16 kHz WAV, reaches the composer through a test-only signed-in/entitled fixture (or the real route), and asserts starting feedback, live then final text, stop releasing the mic indicator while transcribing, cancel releasing it immediately, hash mismatch → `model-invalid`, second dictation reusing worker/model without refetch, all request URLs same-origin, and no non-same-origin speech calls. Firefox/Safari are tested or recorded as unsupported per capability tests; unsupported browsers never request the mic. Record results in the PR/QA doc.
- Gates: provider idempotence, `cargo deny check`, workspace check/tests, TypeScript tests/typecheck, web build artifact inspection, Storybook/UI/boundary/lint/format checks, desktop build, Android debug build, iOS build, deployed web header check. No generated output or model in `git status`.

## Open calls resolved after review

- **English-only first release** is explicit UI copy and docs, not a locale-based refusal. Adding packs later changes build data, not architecture.
- **No browser voice mode.** Browser gets dictation only; no barge-in/TTS contract is opened.
- **Android keeps its plugin boundary**, capture/service and talk-over infrastructure; only recognizer and altered-audio routing change. Continuous streaming no longer ends on the first sentence.
- **Raw WASM C ABI, not wasm-bindgen.** Fewer generated artifacts and no unpinned global tool; a preflight proves feasibility before depending on it.
- **Model loaded once per host, not per dictation/turn.** Resident memory is the accepted cost of avoiding reload latency, especially for Android barge-in and live turns.
- **Keep old desktop Whisper/Android OS/browser-no-mic paths** behind the off build flag. No cleanup deletion until the flag has shipped proven and is retired; default builds must retain today's behaviour and assets.
- **Zero speech cap follows existing composer contract:** keep words → `too-long`, no words → `no-speech`/`too-short`.
