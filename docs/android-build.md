# Building the Android app

This is the end-to-end local build for the Tauri Android shell. CI does not
build mobile targets, so everything here is run by hand. The commands and
versions below were used to produce a working, signed `aarch64` APK on macOS.

For the desktop build, see [`docs/voice-input.md`](voice-input.md) and the
section in the README. Android voice mode uses the OS on-device recogniser
through `tauri-plugin-dictation`, so the APK carries no recogniser, VAD or
voice weights. It carries the bundled OCR models used to read scanned PDFs
offline.

## What the app needs

| Piece | Tested version | Notes |
| --- | --- | --- |
| JDK | 21 (`openjdk@21`) | Android Gradle Plugin 8 needs 17 or newer. |
| Android SDK | command-line tools, `platforms;android-36` | `compileSdk` and `targetSdk` come from `src-tauri/gen/android/gradle.properties`. |
| Build tools | `36.0.0` | `minSdk` is 26: AAudio, which read-aloud playback uses, exists from Android 8.0. |
| NDK | `27.0.12077973` | Rust compiles the app library against this NDK. |
| CMake | `3.22.1` | Used by native dependencies. |
| Rust targets | the four Android ABIs | See below. |
| Bun | the version pinned in `package.json` | Installs JS dependencies. |

Install on macOS:

```bash
brew install openjdk@21
brew install --cask android-commandlinetools

export JAVA_HOME="$(/usr/libexec/java_home -v 21)"
# Homebrew install path; override if android-commandlinetools is installed elsewhere.
export ANDROID_HOME="$(brew --prefix)/share/android-commandlinetools"
export ANDROID_SDK_ROOT="$ANDROID_HOME"

"$ANDROID_HOME/cmdline-tools/latest/bin/sdkmanager" --install \
  "platform-tools" "platforms;android-36" "build-tools;36.0.0" \
  "ndk;27.0.12077973" "cmake;3.22.1"
yes | "$ANDROID_HOME/cmdline-tools/latest/bin/sdkmanager" --licenses

rustup target add aarch64-linux-android armv7-linux-androideabi \
  i686-linux-android x86_64-linux-android
```

Add the same `JAVA_HOME`, `ANDROID_HOME`, `ANDROID_SDK_ROOT`, and
`ANDROID_NDK_HOME` exports to your shell profile, with `cmdline-tools/latest/bin`
and `platform-tools` on `PATH`. Guard them with directory checks so the file
stays usable on machines without the SDK.

`ANDROID_NDK_HOME` must point at the installed NDK, for example
`$ANDROID_HOME/ndk/27.0.12077973`.

The NDK ships `llvm-ranlib`, `llvm-ar`, and the other binutils without the
target prefixes that some native build scripts look up by name — `openssl-sys`
invokes `aarch64-linux-android-ranlib` when it builds OpenSSL for Android.
Create per-target links in a directory of your own and put it first on `PATH`:

```bash
export SHIMS="$HOME/.android-toolchain-shims/bin"
NDK_BIN="$ANDROID_NDK_HOME/toolchains/llvm/prebuilt/darwin-x86_64/bin"
mkdir -p "$SHIMS"
for target in aarch64-linux-android armv7a-linux-androideabi \
  arm-linux-androideabi i686-linux-android x86_64-linux-android; do
  for tool in ar nm objcopy objdump ranlib strip; do
    ln -sf "$NDK_BIN/llvm-$tool" "$SHIMS/$target-$tool"
  done
done
export PATH="$SHIMS:$PATH"
```

The prebuilt directory is named `darwin-x86_64` on Apple silicon too. Repeat the
link loop after changing the NDK version.

## Provision the native artefacts

```bash
bun install --frozen-lockfile
bash src-tauri/scripts/provide-android-onnxruntime.sh
bash src-tauri/scripts/provide-ocr-model.sh
```

The ONNX Runtime provider downloads the pinned AAR, verifies it, and stages the
JNI libraries under `src-tauri/gen/android/app/src/main/jniLibs`. Document
processing fails without it.

The OCR model provider fetches the three pinned PP-OCRv4 files and their two
licence texts into `src-tauri/models/ocr/`, verifying each against a hard-coded
SHA-256. `tauri.android.conf.json` lists those OCR files beside the runtime
licence, so the APK carries them (about 12 MB) and scanned PDFs need no network
request. Run the provider before `bunx tauri android build`.

Android voice mode uses the OS on-device recogniser through
`tauri-plugin-dictation`, one session per turn, with on-device mode required and
no network fallback. The APK carries no recogniser, VAD or voice weights, and
`tauri.android.conf.json` lists no speech model, so no voice model fetch is
needed for an Android build; `provide-whisper-model.sh` only provisions the
desktop Whisper and VAD models.

`whisper-rs-sys` 0.15.0 cannot build whisper.cpp for Android as published: its
build script never loads the NDK toolchain, and it asks the linker for a BLAS
archive based on the host OS. `src-tauri/patches/whisper-rs-sys-0.15.0` is that
crate with both defects fixed, with the changes marked `Confide:`; the patch in
`Cargo.toml` points at it. The NDK is found through `ANDROID_NDK_HOME`.

The read-aloud voice is **not** in the Android APK: a phone speaks through the
sealed model service, or through its platform `TextToSpeech` engine when that
engine has a local voice. `tauri.android.conf.json` lists no `models/kokoro/**`
file, so do not run `bash src-tauri/scripts/provide-kokoro-model.sh` for an
Android build. See [`docs/voice.md`](voice.md#what-ships-on-android).

The frontend is built by Tauri through `beforeBuildCommand` (`bun run build`);
there is no separate step.

### Checking the Rust for Android without Gradle

`bunx tauri android build` exports the NDK compilers itself. A bare check needs
them named, including the C compiler `whisper-rs-sys` hands to CMake:

```bash
TC="$ANDROID_NDK_HOME/toolchains/llvm/prebuilt/darwin-x86_64/bin"
export CC_aarch64_linux_android="$TC/aarch64-linux-android26-clang"
export CXX_aarch64_linux_android="$TC/aarch64-linux-android26-clang++"
export AR_aarch64_linux_android="$TC/llvm-ar"
export CARGO_TARGET_AARCH64_LINUX_ANDROID_LINKER="$TC/aarch64-linux-android26-clang"
cargo check --target aarch64-linux-android
```

## Signing

Release APKs are signed from `src-tauri/gen/android/keystore.properties`, which
is gitignored. It reads exactly three keys:

```properties
storeFile=/absolute/path/to/cottage-dev.jks
password=your-store-and-key-password
keyAlias=cottage
```

`storeFile` should be absolute; Gradle resolves relative paths from the app
module. The Gradle config uses the same value for the store and key password.

Create a local keystore if you do not have a release key:

```bash
keytool -genkeypair -keystore cottage-dev.jks -alias cottage \
  -keyalg RSA -keysize 2048 -validity 10000 \
  -storepass "$(openssl rand -base64 24)" -keypass "$(openssl rand -base64 24)" \
  -dname "CN=Cottage Local Build, O=Cottage, C=IN"
```

Keep the keystore, its passwords, and `keystore.properties` out of Git. This
repository is public; anyone holding the key can sign an update that Android
will accept as the same app.

## Build

The frontend is compiled into the APK, so the build environment must name your
deployment's service origins. Export them before the Tauri command; the
`https://app.cottage.abhigya.ai` value below is the Cottage default example and is
configurable at build time:

```bash
export VITE_APP_ORIGIN="https://app.cottage.abhigya.ai"
# Replace the development defaults with your deployed services.
export VITE_PROXY_URL="<https origin of the blind inference proxy>"
export VITE_PROXY_URLS="<https origin of the envelope service, or a comma-separated list>"
export VITE_RELAY_WS_URLS="<wss origin of the relay, or a comma-separated list>"
```

`VITE_APP_ORIGIN` is the web build's origin and the fallback the native shell
starts from. The shell then adopts the origin its Rust auth client reports, so
a missing `VITE_APP_ORIGIN` does not stop the app from booting on native. Set it
anyway: it is what the bundle links to before adoption and what a web build
uses for absolute links, and a wrong value makes web-facing URLs wrong even
though the shell recovers. A release APK must not ship the
`http://localhost` development defaults for the proxy and relay values; the
build substitutes whatever `VITE_*` values are exported.

Signed release APK for a physical phone (arm64):

```bash
export JAVA_HOME="$(/usr/libexec/java_home -v 21)"
# Homebrew install path; override if android-commandlinetools is installed elsewhere.
export ANDROID_HOME="$(brew --prefix)/share/android-commandlinetools"
export ANDROID_SDK_ROOT="$ANDROID_HOME"
export NDK_HOME="$ANDROID_HOME/ndk/27.0.12077973"
export ANDROID_NDK_HOME="$NDK_HOME"

bunx tauri android build --apk --target aarch64
```

Output:

```text
src-tauri/gen/android/app/build/outputs/apk/universal/release/app-universal-release.apk
```

Other shapes:

- Every ABI in one APK: drop `--target`. This is four Rust builds and takes
  correspondingly longer.
- One APK per ABI: add `--split-per-abi`.
- An installable emulator build: `--target x86_64`.

Install over USB with the platform tools:

```bash
adb install -r src-tauri/gen/android/app/build/outputs/apk/universal/release/app-universal-release.apk
```

Package id is `ai.cottage.app`. The first launch asks for microphone access the
first time the mic control is pressed, not at startup.

### Debug builds are not installable on their own

`bunx tauri android build --debug --apk` produces an APK that loads the frontend
from `devUrl` (`http://localhost:5173`), so it shows a blank page on a phone
unless a dev server is reachable. Use it only together with
`bunx tauri android dev`, or use a release build to hand the app to someone.

The debug APK is also large — around 740 MB for one ABI — because the Rust
library keeps its debug symbols. If you need a smaller debug artefact, build
with `CARGO_PROFILE_DEV_DEBUG=0`, which drops the symbols:

```bash
CARGO_PROFILE_DEV_DEBUG=0 bunx tauri android build --debug --apk --target aarch64
```

That number is not a shipping size. Compare release builds when discussing app
size.

## Embedding connector client credentials

The Google and Microsoft connector tiles need their client credentials at
compile time: `src-tauri/build.rs` reads `COTTAGE_GOOGLE_CLIENT_ID`,
`COTTAGE_GOOGLE_CLIENT_SECRET`, and `COTTAGE_MICROSOFT_CLIENT_ID`, and re-runs
when any of them changes. Keep the values outside the repository, for example
in `~/.config/cottage/build.env` with mode `600`, and source it before the
build:

```bash
set -a
. "$HOME/.config/cottage/build.env"
set +a
bunx tauri android build --apk --target aarch64
```

Without a Google ID the build still succeeds, but every Google tile shows
`Not available on this build` and makes no connect attempt. Without the Google
secret, sign-in reaches Google but the token exchange fails, so set both Google
values together. Without `COTTAGE_MICROSOFT_CLIENT_ID`, the OneDrive, Outlook,
Microsoft Teams, and Azure tiles show `Not available on this build` and make no
connect attempt. Never commit any of these values or the file that holds them.
See [`connectors-setup.md`](connectors-setup.md) for the full connector setup
and requirements.

## Release values for the Cottage default origins

A release APK must name the deployed origins, not the `http://localhost`
development defaults. The values below use the Cottage default origins and are
configurable at build time:

```bash
export VITE_M1_ENABLED=true
export VITE_APP_ORIGIN="https://app.cottage.abhigya.ai"
export VITE_AUTH_BASE_URL="/api/auth"
export VITE_PROXY_URL="https://app.cottage.abhigya.ai/"
export VITE_PROXY_URLS="/envelope"
export VITE_RELAY_WS_URLS="wss://app.cottage.abhigya.ai/relay-ws/"
export VITE_RELAY_HTTP_URLS="/relay"
export VITE_RELAY_PASS_URL="<same-origin relay pass endpoint>"
```

No proxy API URL or client ID is set for this shape: the native shell adopts the
origin its Rust auth client reports. Exporting a development proxy URL such as
`http://127.0.0.1:8080/` produces a build that boots to "This version of Cottage
can't connect" when it cannot reach that address, and `m1ProxyReady` rejects a
non-loopback `http` proxy in a release build, so replace the origins above with
your deployment values.

## What the build touches

- `src-tauri/gen/android/` is checked in and is the authoritative project. Do
  not run `tauri android init`; it overwrites Cottage customisations (theme,
  insets, signing). See the README.
- Build outputs are ignored: `gen/android/app/build/`, `gen/android/app/src/main/assets/`,
  plugin `.tauri/` caches, `jniLibs` staged by the provider, and `target/`.
- The ONNX Runtime AAR and JNI libraries, the keystore, and
  `keystore.properties` are never committed.

## Troubleshooting

**`Failed to install the following Android SDK packages ... licenses`** — run
`yes | sdkmanager --licenses`, then repeat the install.

**`NDK not found` or a missing `aarch64-linux-android-clang`** — the NDK
directory does not match `ANDROID_NDK_HOME`. Check
`ls "$ANDROID_HOME/ndk"` and export the version that exists. Installing a new NDK
without exporting it is the usual cause.

**Release fails in `openssl-sys` with `aarch64-linux-android-ranlib: command not
found`** — the per-target binutils links are missing or not on `PATH` (see
above). The NDK's own `bin` directory is not enough: it has `llvm-ranlib`, not
the prefixed name the build script calls. Debug builds can hide this when their
OpenSSL artefacts are already cached; a release build starts from a clean
profile and fails.

**Gradle fails on the JDK version** — point `JAVA_HOME` at JDK 21 (or 17) and
confirm `java -version` in the same shell.

**Gradle cannot read `tauri.settings.gradle` in a fresh worktree** — that file
is generated and gitignored, so a checkout that has never run a Tauri Android
build does not have it and `./gradlew` fails before Gradle can configure the
project. Run `bunx tauri android build` once to generate it, then run the plugin
unit tests from the Android project directory:

```bash
cd src-tauri/gen/android
./gradlew :tauri-plugin-dictation:testDebugUnitTest --offline
```

**A blank white screen on the phone** — the installed APK is a debug build
without a dev server, or it was built before `bun run build` succeeded. Build a
release APK.

**The installed app is not the build you just made** — a store update can replace
a sideloaded APK. Compare the hash of the installed package with the file you
built before testing:

```bash
adb shell sha256sum "$(adb shell pm path ai.cottage.app | sed 's/package://' | tr -d '\r')"
shasum -a 256 src-tauri/gen/android/app/build/outputs/apk/universal/release/app-universal-release.apk
```

Reinstall with `adb install -r -d <apk>` when the hashes differ. A debug APK is
signed with the debug key, so `adb install` fails with
`INSTALL_FAILED_UPDATE_INCOMPATIBLE` against a release-signed install; test on
device with a release build instead of uninstalling the app.

**The first build is slow** — Gradle downloads its distribution (8.14.3) and
dependencies, and Rust compiles the Tauri stack for the target. Later builds are
incremental.

**`resource path models/ggml-base-q5_1.bin doesn't exist`**, a missing
`models/kokoro/model.onnx`, or a missing `models/ocr/det.onnx` — the models were
never fetched. Run `bun run model:provide` for a desktop build, or for an
Android build run `bash src-tauri/scripts/provide-ocr-model.sh` for the OCR
models. The Android bundle lists only the runtime licence and OCR models; it
needs no VAD, recogniser or voice weights.

## Verification checklist

The build succeeds and the APK installs. Before calling an Android build good:

1. Launch it without a dev server and confirm the chat renders.
2. Press the mic control: Android shows its microphone prompt, and refusal
   leaves the draft untouched.
3. Speak a sentence, stop, and confirm the text arrives in the composer as a
   draft rather than being sent.
4. Confirm no dictation audio file exists in the app cache or the device's
   temporary directory.
5. Delete the app data and confirm dictation and Voice Mode still work offline
   through the OS on-device recogniser, or refuse with `on-device-unavailable`
   when the device has no model for the language.
6. Save a recovery key and export a conversation: the system document picker
   opens, and the saved file opens from the device's Files app.
7. Open Settings → Sessions: the sheet lists the signed-in sessions, and
   revoking the current row signs the app out.
8. Open the drawer, a sheet, the command palette, the account menu, then a
   delete and a sign-out confirmation, and press Back once per surface: each
   closes the topmost one and leaves the draft. With nothing open, Back closes
   the app.
9. Open Settings from the account menu and press Back once: the chat returns
   and the app stays open.
10. Open Connectors from the rail and press Back once: the chat returns.
11. Open a project from the rail and press Back once: the chat returns.
12. Open the drawer, choose Settings, then press Back once: Settings closes,
    the drawer stays closed, and the app stays open.
13. From Settings, open Connectors, then press Back once: the chat returns.
14. Focus the composer and open a bottom sheet with the keyboard up, on an API
    30 device and an API 36 device, portrait and landscape: the field and the
    sheet's buttons stay above the keyboard, once.
15. Rotate to landscape on a device with a camera cutout: the drawer's rows and
    close control clear the cutout, not just the status bar.
16. Switch the OS theme and choose Dark inside the app: the strip and the page
    agree in a matching mode, and the app's own preference is the known gap
    recorded in `docs/parity.md`.
17. Tap Read aloud on a reply: the platform engine speaks it on the device.
    Stop silences it, a long reply chains segments without gaps, and switching
    conversation or leaving the app stops the audio.
