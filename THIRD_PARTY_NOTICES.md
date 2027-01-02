# Third-party notices

Cottage is distributed under the MIT License (see `LICENSE`). This file lists
the upstream and third-party components that require attribution, plus the
licensing rules for bundled media. It is informational and does not replace the
license texts shipped with each component.

## Upstream client

The client is derived from the upstream client frontend.

- Copyright (c) 2025 Cottage
- License: MIT
- Upstream: https://github.com/MaplePrivacyLabs/Maple
- Imported tag: `v3.4.10`
- Imported commit: `58bca75907877313b0db0ed969514b1a61ccab13`
- Provenance and modifications: `UPSTREAM.md`

The upstream MIT license text follows:

```text
MIT License

Copyright (c) 2025 Cottage

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

Cottage changes are Copyright (c) 2026 Cottage and are licensed under the same
MIT terms.

## Vendored and patched Rust crates

These components are checked into `src-tauri/` and are built from local source.
Each directory contains the license text that applies to it. Most of these are
modified copies, and the modifications are not endorsed by the upstream authors;
the three Pi crates are unmodified apart from their package manifests.

### tao 0.37.1

- Path: `src-tauri/patches/tao-0.37.1/`
- Copyright: 2021-2023 The Tauri Programme in the Commons Conservancy
  (`LICENSE.spdx`)
- License: Apache License 2.0 (`LICENSE` and `LICENSE.spdx`)
- Upstream: https://github.com/tauri-apps/tao
- Status: modified vendored copy of `tao` 0.37.1, not endorsed by the upstream
  authors. `LICENSE` and the SPDX attribution file `LICENSE.spdx` (package name
  `tao`, supplier The Tauri Programme in the Commons Conservancy, declared
  Apache-2.0, download location `git+https://github.com/tauri-apps/tao`) are
  preserved. No separate NOTICE file is present in the vendored tree; this
  section and the preserved license and SPDX files provide the attribution.
- Purpose: Android null-intent hardening (upstream issue tauri-apps/tao#1217,
  backported for Tauri deep links) and iOS scene URL delivery fixes (upstream
  issue tauri-apps/tao#1376). See the patch notes in `src-tauri/Cargo.toml`.

### tauri-plugin-sign-in-with-apple 1.0.2

- Path: `src-tauri/patches/tauri-plugin-sign-in-with-apple-1.0.2/`
- Copyright (c) 2024 Manaf Mhamdi Alaoui
- License: MIT (`LICENSE`)
- Status: modified vendored copy
- Purpose: keep Apple sign-in behavior compatible with this app's mobile targets.

### Cottage Tauri plugins

All plugins under `src-tauri/plugins/` carry an MIT `LICENSE` in their
directory. Cottage-owned plugins derive from the Tauri 2 plugin template
scaffolding (https://github.com/tauri-apps/tauri, Apache-2.0 OR MIT, Copyright
(c) 2019-2024 Tauri Programme within The Commons Conservancy) unless noted
below. Their other code and native implementations are Copyright (c) 2026
Cottage. The plugins are not endorsed by the Tauri Programme.

- **tauri-plugin-android-iap 0.1.0** — Path:
  `src-tauri/plugins/tauri-plugin-android-iap/`. Copyright (c) 2019-2024 Tauri
  Programme within The Commons Conservancy (plugin scaffolding); Copyright (c)
  2026 Cottage (BillingPlugin flow, command surface, JSON contract, and Kotlin
  implementation). License: MIT (`LICENSE`). Android-only bridge to Google Play
  Billing subscriptions; it does not verify or acknowledge purchases, holds no
  backend credentials, and never logs purchase tokens, order IDs, or account
  identifiers. `UPSTREAM.md` records the derivation.
- **tauri-plugin-android-save 0.1.0** — Path:
  `src-tauri/plugins/tauri-plugin-android-save/`. Android document-picker save
  surface for exports; Cottage-owned, MIT (`LICENSE`).
- **tauri-plugin-android-signin 0.1.0** — Path:
  `src-tauri/plugins/tauri-plugin-android-signin/`. Android foreground service
  keepalive for the loopback sign-in callback; Cottage-owned, MIT (`LICENSE`).
- **tauri-plugin-android-token-store 0.1.0** — Path:
  `src-tauri/plugins/tauri-plugin-android-token-store/`. Copyright (c) 2019-2024
  Tauri Programme within The Commons Conservancy (plugin scaffolding); Copyright
  (c) 2026 Cottage (storage implementation). Android-only plugin whose Keystore
  storage design and Kotlin implementation are Cottage-owned; MIT (`LICENSE`).
  `UPSTREAM.md` records the derivation.
- **tauri-plugin-android-tts 0.1.0** — Path:
  `src-tauri/plugins/tauri-plugin-android-tts/`. Android TextToSpeech engine
  bridge for read aloud; Cottage-owned, MIT (`LICENSE`).
- **tauri-plugin-auth-session 0.1.0** — Path:
  `src-tauri/plugins/tauri-plugin-auth-session/`. Copyright (c) 2019-2024 Tauri
  Programme within The Commons Conservancy (plugin scaffolding); Copyright (c)
  2026 Cottage (auth presentation). OS-owned auth session presentation;
  Cottage-owned, MIT (`LICENSE`). `UPSTREAM.md` records the derivation. The
  macOS presentation anchor uses `objc2-authentication-services` 0.3.2
  (Copyright (c) Mads Marquart, Zlib OR Apache-2.0 OR MIT,
  https://github.com/madsmtm/objc2); it is also used transitively by the Tauri
  macOS shell's `objc2` family.
- **tauri-plugin-device-actions 0.1.0** — Path:
  `src-tauri/plugins/tauri-plugin-device-actions/`. Device-action bridge for
  Android and iOS; Cottage-owned, MIT (`LICENSE`).
- **tauri-plugin-dictation 0.1.0** — Path:
  `src-tauri/plugins/tauri-plugin-dictation/`. On-device dictation bridge for
  Android and iOS; Cottage-owned, MIT (`LICENSE`).
- **tauri-plugin-iap 0.10.0-rc.10** — Path:
  `src-tauri/plugins/tauri-plugin-iap/`. Copyright (c) 2025 Vladimir Pankratov.
  License: MIT (`LICENSE`). Upstream:
  https://github.com/Choochmeque/tauri-plugin-iap. Modified, iOS-only
  deferred-finish StoreKit fork; the vendored `UPSTREAM.md` records the exact
  revision and changes.
- **tauri-plugin-ios-speech 0.1.0** — Path:
  `src-tauri/plugins/tauri-plugin-ios-speech/`. iOS AVSpeechSynthesizer bridge
  for read aloud; Cottage-owned, MIT (`LICENSE`).
- **tauri-plugin-phone-call 0.1.0** — Path:
  `src-tauri/plugins/tauri-plugin-phone-call/`. Android call capture using one
  AudioRecord for the whole call in a microphone foreground service;
  Cottage-owned, MIT (`LICENSE`).

### pi-ai, pi-agent-core, pi-coding-agent 0.0.27

- Paths: `src-tauri/vendor/pi/{pi-ai,pi-agent-core,pi-coding-agent}/`
- Copyright (c) 2025 Cottage (Maple Work's Rust port of Pi)
- Upstream: https://github.com/MaplePrivacyLabs/Maple at
  `d7b6bf25cf4f7d2c94e0e0de21e1bcf164fcda3f`
- Ported from Pi `v1.4.0`
  (`4a080252f06caf63a525d7873c5d94d3c23887e0`), Copyright (c) 2025 Mario
  Zechner and contributors
- License: MIT (`LICENSE` in each directory, carrying both copyright lines)
- Status: unmodified vendored copy. Manifests spell out the package fields and
  dependency versions that Maple's workspace supplied; no source file differs
  from the pinned commit.
- Purpose: Pi's agent loop, tools, sessions, and OpenAI-compatible provider run
  in the desktop Tauri core. Only these three crates are vendored; Maple's
  runtime, billing, storage, ACP server, UI, and provider code are not copied.
- Provenance and update policy: `docs/pi-port.md`

The MIT license text for these crates follows, with both copyright lines:

```text
MIT License

Copyright (c) 2025 Cottage
Copyright (c) 2025 Mario Zechner

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

The import also pulls in ordinary crates.io dependencies. Their versions are
pinned by `src-tauri/Cargo.lock` and their license texts stay in the crate
source. Those that are Apache-2.0, or dual-licensed including Apache-2.0:

| Crate                                                          | Version                                | License           |
| -------------------------------------------------------------- | -------------------------------------- | ----------------- |
| `similar`                                                      | 2.7.0                                  | Apache-2.0        |
| `unicode-general-category`                                     | 1.1.0                                  | Apache-2.0        |
| `bytecount`                                                    | 0.6.9                                  | Apache-2.0 or MIT |
| `num-cmp`                                                      | 0.1.0                                  | MIT or Apache-2.0 |
| `ahash`, `allocator-api2`, `bstr`, `email_address`, `fraction` | 0.8.16, 0.2.22, 1.14.0, 0.2.10, 0.17.0 | MIT or Apache-2.0 |
| `serde_yaml`                                                   | 0.9.34                                 | MIT or Apache-2.0 |
| `globset`, `ignore`                                            | 0.4.22, 0.4.35                         | Unlicense or MIT  |
| `unicode-normalization`                                        | 0.1.25                                 | MIT or Apache-2.0 |

Each crate's license text is in the license files the crate package ships in the
source that Cargo downloads at build time; `similar` and
`unicode-general-category` ship a single Apache-2.0 `LICENSE` there.

### AndroidX Browser and Activity

- `androidx.browser:browser:1.9.0` and `androidx.activity:activity:1.9.0`
- Copyright (c) The Android Open Source Project
- License: Apache License 2.0
  (https://developer.android.com/jetpack/androidx/repository)
- Upstream: https://android.googlesource.com/platform/frameworks/support/
  (`browser` and `activity`)
- Status: resolved from Google's Maven repository by
  `src-tauri/plugins/tauri-plugin-auth-session/android/build.gradle.kts`; no
  source is vendored here. `browser` 1.9.0 is the first release that ships
  `androidx.browser.auth.AuthTabIntent`; 1.8.0 does not contain it.

### Android runtime Gradle dependencies

These libraries are resolved from Google's Maven repository and Maven Central
at Android build time and packaged into the APK. No source is vendored here;
the AARs carry their own license files.

- `com.android.billingclient:billing:7.1.1` — Google Play Billing Library.
  Copyright (c) Google LLC. License: Android Software Development Kit License
  (https://developer.android.com/studio/terms.html). Upstream:
  https://developer.android.com/google/play/billing. Used by
  `src-tauri/plugins/tauri-plugin-android-iap/android/build.gradle.kts` for
  Play subscriptions.
- `androidx.appcompat:appcompat:1.6.1` — Android AppCompat Library. Copyright
  (c) The Android Open Source Project. License: Apache License 2.0
  (https://www.apache.org/licenses/LICENSE-2.0). Upstream:
  https://android.googlesource.com/platform/frameworks/support/
  (https://developer.android.com/jetpack/androidx/releases/appcompat). Used by
  the Android plugins and `src-tauri/gen/android/app/build.gradle.kts`.
- `androidx.webkit:webkit:1.6.1` — Android WebView Support Library. Copyright
  (c) The Android Open Source Project. License: Apache License 2.0
  (https://www.apache.org/licenses/LICENSE-2.0). Upstream:
  https://android.googlesource.com/platform/frameworks/support/
  (https://developer.android.com/jetpack/androidx/releases/webkit). Used by
  `src-tauri/gen/android/app/build.gradle.kts`.
- `com.google.android.material:material:1.8.0` — Material Components for
  Android. Copyright (c) The Android Open Source Project. License: Apache
  License 2.0 (https://www.apache.org/licenses/LICENSE-2.0). Upstream:
  https://github.com/material-components/material-components-android. Used by
  `src-tauri/gen/android/app/build.gradle.kts`.
- `rustls:rustls-platform-verifier:0.1.1@aar` — JVM support component of the
  `rustls-platform-verifier` crate. Copyright (c) the rustls contributors.
  License: MIT OR Apache-2.0. Upstream:
  https://github.com/rustls/rustls-platform-verifier. Resolved from the local
  Maven directory produced by the `rustls-platform-verifier-android` 0.1.1
  crate; used by `src-tauri/gen/android/app/build.gradle.kts` for Android
  platform certificate verification.

## Evolu sync

| Component            | Version       | Copyright          | License            |
| -------------------- | ------------- | ------------------ | ------------------ |
| `@evolu/common`      | 8.30.0        | Daniel Steigerwald | MIT                |
| `@evolu/web`         | 3.9.1         | Daniel Steigerwald | MIT                |
| `@evolu/sqlite-wasm` | 3.54.1-build4 | Evolu              | MIT                |
| `fake-indexeddb`     | 6.2.8         | Jeremy Stucki      | Apache License 2.0 |

- `ws` is a transitive WebSocket implementation where other dependencies still
  resolve it.
- Upstream: https://github.com/evoluhq/evolu
- `fake-indexeddb` is a test-only dependency used to verify the IndexedDB
  Account Secret store adapter.
- The packages' `LICENSE` files are preserved in the installed dependency
  directories. The SQLite WASM binary is emitted by the app build; its upstream
  MIT license is preserved in `@evolu/sqlite-wasm`.

## JavaScript, Rust, and system dependencies

Runtime and build dependencies are declared in `package.json`,
`src-tauri/Cargo.toml`; exact versions are pinned by
the committed lockfiles. Their licenses are available from the package registry
or crate source used to build them. This repository does not relicense those
dependencies.

When adding a dependency:

1. Check that its license is compatible with a public MIT-licensed client.
2. Keep its license text in the dependency's normal location.
3. Add attribution here if the license requires it (Apache-2.0, BSD, MPL, or a
   notice requirement).
4. Do not add dependencies with unclear, missing, or non-compatible licensing.

### SVG Logos by Gil Barbara (connector logos)

- Copyright (c) Gil Barbara
- License: CC0 1.0 Universal (public domain dedication)
- Upstream: https://github.com/gilbarbara/logos
- Status: the following source SVGs are copied into `public/connectors/`:
  `airtable.svg`, `atlassian.svg`, `clickup.svg` (`clickup-icon`),
  `cloudflare.svg` (`cloudflare-icon`), `dropbox.svg`,
  `google_drive.svg` (`google-drive-2020`), `intercom.svg` (`intercom-icon`),
  `loom.svg` (`loom-icon`), `monday.svg` (`monday-icon`), `miro.svg`
  (`miro-icon`), `square.svg`, and `wix.svg`. The marks remain trademarks of
  their respective owners.

### SVGL (connector logos)

- Copyright (c) 2022 Pablo Hdez
- License: MIT, https://github.com/pheralb/svgl/blob/main/LICENSE
- Upstream: https://github.com/pheralb/svgl
- Status: the following source SVGs from `static/library/` are copied into
  `public/connectors/`: `azure.svg`, `github.svg` (`github_light`),
  `gitlab.svg`, `gmail.svg`, `google_calendar.svg` (`google-calendar`),
  `google_cloud.svg` (`google-cloud`), `google_meet.svg` (`google-meet`),
  `google_sheets.svg` (`google-sheets`), `linear.svg`,
  `microsoft_teams.svg` (`microsoft-teams`), `notion.svg`,
  `onedrive.svg` (`microsoft-onedrive`), `outlook.svg` (`microsoft-outlook`),
  `paypal.svg`, `sentry.svg`, `slack.svg`, `stripe.svg`, `supabase.svg`,
  `todoist.svg`, `vercel.svg`, `wordpress.svg`, and `zoom.svg`. The marks
  remain trademarks of their respective owners.

### selfh.st Icons (connector logos)

- Copyright (c) selfh.st
- License: Creative Commons Attribution 4.0 International (CC BY 4.0),
  https://creativecommons.org/licenses/by/4.0/
- Upstream: https://github.com/selfhst/icons
- Status: the YNAB icon (`selfhst:ynab`) and Google Docs icon
  (`selfhst:google-docs`) are copied from `svg/` into `public/connectors/` as
  `ynab.svg` and `google_docs.svg`. The YNAB and Google Docs names and marks
  remain trademarks of their respective owners.

### Official provider marks (connector logos)

- Sources:
  - Evernote favicon: https://evernote.com/images/evernote-favicon.svg, copied
    to `public/connectors/evernote.svg`
  - Privacy.com web clip: https://privacy.com (official 256 px PNG), copied to
    `public/connectors/privacy.png`
  - Zapier favicon: https://zapier.com/favicon.ico, converted to
    `public/connectors/zapier.png`
- Status: these are official provider marks used nominatively to identify the
  service a connection belongs to. They are not open-source icons and no
  license is claimed. Their names and marks remain trademarks of their owners;
  their use does not imply affiliation, sponsorship, or endorsement, and no
  permission is granted to reuse them for any other purpose.

The connector logos are trademarks of their respective owners. They are used
nominatively, only to identify the service a connector belongs to; their use
does not imply affiliation, sponsorship, or endorsement by the mark owner.

### `rmcp` 3.12.1

- Copyright (c) the Model Context Protocol project contributors
- License: Apache License 2.0
- Upstream: https://github.com/modelcontextprotocol/rust-sdk
- Status: an ordinary crates.io dependency of the client's MCP transport. No
  source is vendored here; the license text stays in the crate package.

### `landlock` 0.4.8

- Copyright (c) the Landlock Rust crate authors
- License: MIT OR Apache-2.0
- Upstream: https://github.com/landlock-lsm/rust-landlock
- Status: an ordinary crates.io dependency of the Linux target only. It builds
  the filesystem ruleset that `confide-security` applies when bubblewrap cannot
  create a user namespace. No source is vendored here; the license text stays in
  the crate package.

### `cap-std` 3.4.6

- Copyright (c) the cap-std project contributors
- License: MIT OR Apache-2.0
- Upstream: https://github.com/bytecodealliance/cap-std
- Status: an ordinary crates.io dependency of `confide-security`. It provides
  the capability-relative root handle for the workspace gate. No source is
  vendored here; the license text stays in the crate package.
- The family it pulls in is covered collectively by the same MIT OR Apache-2.0
  terms: `cap-primitives` 3.4.6, `rustix` 1.1.6, `io-lifetimes` 2.0.4,
  `io-extras` 0.18.4, `ambient-authority` 0.0.2, `fs-set-times` 0.20.4,
  `maybe-owned` 0.3.4, `rustix-linux-procfs` 0.1.1, `streaming-iterator`
  0.1.9, and `winx` 0.36.5 (Windows target only). Each is a crates.io
  dependency; no source is vendored.

### `tree-sitter` 0.25.10 and `tree-sitter-bash` 0.25.1

- Copyright (c) the tree-sitter contributors and the tree-sitter-bash authors
- License: MIT
- Upstream: https://github.com/tree-sitter/tree-sitter and
  https://github.com/tree-sitter/tree-sitter-bash
- Status: ordinary crates.io dependencies of `confide-security`. They parse a
  bash command into a syntax tree so the shell policy can match argv instead of
  raw text. The grammar is compiled from source by the crate's build script; no
  source is vendored here and no separate license text is bundled. The
  supporting `tree-sitter-language` 0.1.9 crate carries the same MIT terms.

### `serde`, `serde_json`, and `thiserror`

- Copyright (c) the serde, serde_json, and thiserror authors
- License: MIT OR Apache-2.0
- Status: ordinary crates.io dependencies that were already in the dependency
  graph. `confide-security` names them directly for rule serialization and
  errors; no new crate version is introduced and no source is vendored here.

## iOS share sheet bindings

The iOS share command uses the Objective-C bindings that Tauri already brings
into the dependency graph. They are named directly for the iOS target:

| Component          | Version | Copyright     | License                   |
| ------------------ | ------- | ------------- | ------------------------- |
| `objc2`            | 0.6.4   | Mads Marquart | Zlib OR Apache-2.0 OR MIT |
| `objc2-foundation` | 0.3.2   | Mads Marquart | Zlib OR Apache-2.0 OR MIT |
| `objc2-ui-kit`     | 0.3.2   | Mads Marquart | Zlib OR Apache-2.0 OR MIT |
| `block2`           | 0.6.2   | Mads Marquart | Zlib OR Apache-2.0 OR MIT |

Upstream: https://github.com/madsmtm/objc2. No source is vendored in this
repository. The crates were already present transitively through the Tauri iOS
shell; this change adds no new crate version.

## Cryptographic dependencies

- **@noble/curves 1.9.7** — Copyright (c) 2022 Paul Miller (https://paulmillr.com), MIT License. Used for Ed25519 relay-auth key derivation/signing.
- **@noble/hashes 1.8.0** — Copyright (c) 2022 Paul Miller (https://paulmillr.com), MIT License. Used for HKDF-SHA256, SHA-256, and Argon2id in the Account Secret, recovery-key, and envelope paths.
- **@noble/ciphers 2.4.0** — Copyright (c) 2022 Paul Miller (https://paulmillr.com), MIT License. Used for AES-256-GCM sealed core-proxy frames and XChaCha20-Poly1305 envelope sealing and opening.
- **@peculiar/x509 1.14.3** — Copyright (c) Peculiar Ventures, MIT License. Used by the browser Nitro attestation verifier for X.509 certificate parsing and chain verification.
- **cbor2 1.12.0** — Copyright (c) 2023 Joe Hildebrand, MIT License. Used by the browser Nitro attestation verifier for COSE Sign1 CBOR decoding and SigStructure encoding.

The package license texts remain in the installed dependency directories.

## Device-linking QR

- **qrcode 1.5.4** — Copyright (c) 2012 Ryan Day, MIT License. Used to encode
  the sender's one-time link payload as a QR module matrix.
- **jsqr 1.4.0** — Copyright (c) 2016 Cosmo Wolfe, Apache License 2.0. Used only
  by the dynamically imported camera scanner on phones and tablets.
- **@types/qrcode 1.5.5** — DefinitelyTyped contributors, MIT License.
  Development-only TypeScript declarations for `qrcode`.

The package license texts remain in the installed dependency directories.

## Device-link match phrase word list

`src/m1/link/wordlist.ts` embeds the English BIP39 word list (2048 words),
used only to render the 12-word device-link comparison phrase.

- **BIP39 English word list** — Copyright (c) 2013 Bitcoin Community, MIT
  License. Source:
  https://github.com/bitcoin/bips/blob/master/bip-0039/english.txt
- **@scure/bip39 2.4.0 word-list packaging** — Copyright (c) 2022 Patricio
  Palladino and Paul Miller (paulmillr.com), MIT License.
  https://github.com/paulmillr/scure-bip39

```text
MIT License

Copyright (c) 2013 Bitcoin Community
Copyright (c) 2022 Patricio Palladino, Paul Miller

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## Bundled styles

- **github-markdown-css 5.2.0** — Copyright (c) Sindre Sorhus
  <sindresorhus@gmail.com>, MIT License. Portions are embedded in
  `src/chat.css`.
- **Tokyo Night theme** — Copyright (c) 2021 Henri Vandersleyen, MIT License.
  Syntax-highlighting colors are embedded in `src/chat.css`.

## Native parsing and inference binaries

- **pdf_oxide** (pinned Git dependency) and **office_oxide** — MIT-licensed
  document parsing libraries used by the native shell.
- **ONNX Runtime 1.23.2** — MIT License, Copyright (c) Microsoft Corporation.
  `src-tauri/resources/onnxruntime/LICENSE` is bundled with native builds that
  include the ONNX Runtime shared library. It runs the bundled OCR models on
  desktop, Android and iOS and, through the `ort` crate, the read-aloud voice
  on desktop.
- **ort 2.0.0-rc.11** — MIT OR Apache-2.0, Copyright (c) pyke.io and
  contributors. https://github.com/pykeio/ort. The Rust binding used for both of
  those sessions; loaded dynamically, so no runtime is vendored into the crate.
- **cpal 0.18.2** — Apache License 2.0, Copyright (c) 2015 The Rust Audio
  Developers. Desktop microphone capture and read-aloud playback, and read-aloud
  playback on Android through its AAudio host. On Linux it links `libasound2` at
  build and runtime; on Android it links the platform `libaaudio.so`, which
  exists from API 26, so the Android shell's minimum is Android 8.0. It pulls
  `dasp_sample` (MIT OR Apache-2.0) on every target.
- **ndk 0.9.0, ndk-sys 0.6.0, ndk-context 0.1.1** — MIT OR Apache-2.0,
  Copyright (c) 2017-2018 The Rust Mobile and Android NDK contributors.
  https://github.com/rust-mobile/ndk. Bindings to the Android NDK. The Android
  build reads bundled assets such as the OCR models out of the APK through
  `AAssetManager`, which has no file system path, and the same crates arrive
  anyway as `cpal`'s AAudio bindings. No native code is vendored: they call the
  NDK API the platform already provides.
- **sonora-aec3 0.3.0** — BSD-3-Clause, Copyright (c) the Sonora contributors.
  https://github.com/dignifiedquire/sonora. A pure-Rust port of WebRTC's echo
  canceller (AEC3), linked by the desktop build for the opt-in interruptible
  reply command, which subtracts read-aloud playback from the microphone while a
  reply plays. No shipped surface calls that command yet. It is statically
  linked: no native code, no build-time download, and no additional runtime. Its
  companion crates `sonora-common-audio`, `sonora-fft` and `sonora-simd`, all
  version 0.3.0, are BSD-3-Clause under the same repository. The algorithm is
  derived from WebRTC's `modules/audio_processing/aec3`, Copyright (c) 2016 The
  WebRTC project authors, also BSD-3-Clause.
- **whisper.cpp** — MIT License, Copyright (c) 2023-2026 The ggml authors.
  Vendored by `whisper-rs-sys` 0.15.0 and linked by the desktop build for
  on-device dictation. The Android build compiles this shared module but ships
  no recogniser weights and no VAD model.
- **whisper-rs 0.16.0 and whisper-rs-sys 0.15.0** — Unlicense (public domain);
  no attribution required. https://github.com/tazz4843/whisper-rs. The Android
  build uses a vendored copy of `whisper-rs-sys` 0.15.0 from crates.io under
  `src-tauri/patches/whisper-rs-sys-0.15.0` (with `Cargo.toml.orig`), containing
  two build-script fixes marked `Confide:` in `build.rs`; the license is
  unchanged and the vendored `whisper.cpp` directory keeps its MIT license.
  The fixes are (1) loading the Android NDK toolchain so CMake cross-compiles
  Android objects instead of host Mach-O objects, and (2) selecting the BLAS
  archive with Cargo's target rather than the build host's `macos` check. Both
  are Android cross-compilation defects; remove the patch once upstream fixes
  them.
- **Whisper `base` weights (ggml, q5_1)** — MIT License, Copyright (c) 2022
  OpenAI. https://github.com/openai/whisper. Converted to ggml and quantised to
  q5_1 by the whisper.cpp project; q5_1 is a lossy re-encoding of OpenAI's
  `base` weights, not a bit-identical copy. Fetched at build time by
  `src-tauri/scripts/provide-whisper-model.sh`, shipped in the desktop bundle
  only, verified against a pinned SHA-256. The Android APK carries no recogniser
  weights, so neither these bytes nor their licence texts ship on a phone. Both
  upstream licence texts are fetched with the desktop model and shipped beside
  it as `LICENSE.whisper.cpp` and `LICENSE.openai-whisper`.
- **Silero VAD v5.1.2 weights (ggml)** — MIT License, Copyright (c) 2020-present
  Silero Team. https://github.com/snakers4/silero-vad. Converted to ggml by the
  whisper.cpp project and published at
  https://huggingface.co/ggml-org/whisper-vad (revision
  `9ffd54a1e1ee413ddf265af9913beaf518d1639b`). The desktop streaming dictation
  path gates the decoder with this model, so silence never reaches it. Fetched
  at build time by `src-tauri/scripts/provide-whisper-model.sh`, verified
  against a pinned SHA-256, and shipped in the desktop bundle only; the licence
  text is fetched with it and shipped beside it as `LICENSE.silero-vad` on
  desktop. The Android APK carries no VAD model, no recogniser weights and no
  voice weights: phones use the OS on-device recogniser through
  `tauri-plugin-dictation`, and `tauri.android.conf.json` lists no speech
  model.
- **tinyasr 0.2.0 (TinyASR)** — Apache License 2.0.
  https://github.com/dkaraush/tinyasr. Pinned by exact Git
  revision `1aeee83863b9fd795a8b994965d379735dfdab67` and consumed through its
  C ABI (`c-api` feature) by the opt-in `dictation-core` crate. The source is
  not vendored; Cargo fetches that exact commit (the sole Git source allowed by
  `src-tauri/deny.toml`) only for the `tinyasr-dictation` feature or the
  shared crates. The full licence text is tracked at
  `src-tauri/resources/licenses/LICENSE.tinyasr` and staged beside the models
  by `src-tauri/scripts/provide-tinyasr-model.sh`. Flag-off builds do not
  compile or ship it.
- **TinyASR English v11 model (`en.tzf`)** — Apache License 2.0. Published at
  https://huggingface.co/TelegramMessenger/TinyASR at revision
  `92e3cd22052e233b2eec70f91f5fafb6ceda338b`; compressed SHA-256
  `90099a89382206519d84202a902d818cac6779187932e2b1f4571c48ba314574`,
  uncompressed SHA-256
  `23bdcaa1fa8d67162e9445edf5940ab615dd761c69729337292efb5453e732bb`
  (39,890,767 bytes). Fetched at build time by
  `src-tauri/scripts/provide-tinyasr-model.sh` from the pinned revision (never
  `resolve/main`), verified in compressed and uncompressed form, and never
  committed. Only the opt-in TinyASR build ships it; the flag-off desktop
  bundle keeps the Whisper assets above and the Android APK ships no speech
  weights. Its licence text is tracked at
  `src-tauri/resources/licenses/LICENSE.tinyasr-model` and staged beside the
  model.
- **Silero VAD ONNX (`silero_vad.onnx`, TinyASR companion)** — MIT License,
  Copyright (c) 2020-present Silero Team. https://github.com/snakers4/silero-vad
  at commit `446da2ad95fc90d67a3b12e12ea3f5410b9b3ec4`; published for TinyASR
  at revision `92e3cd22052e233b2eec70f91f5fafb6ceda338b` of
  https://huggingface.co/TelegramMessenger/TinyASR. Compressed SHA-256
  `4f4fd094f7d05a852d037c5c190c91fd2c0b87047f4f788da63ad7322e7fbc13`,
  uncompressed SHA-256
  `f6f4407b41e05e277e7f5cfd9b9ae957b1dfe763c6076a934734c0b448e09b31`
  (2,204,103 bytes). TinyASR loads this ONNX file directly for voice-activity
  detection; it is distinct from the ggml Silero weights used by the old
  Whisper desktop gate above. Fetched and verified by the same provider script,
  shipped only in the opt-in TinyASR build, with its licence text tracked at
  `src-tauri/resources/licenses/LICENSE.silero-vad-onnx` and staged beside the
  model.
- **PP-OCRv4 OCR models (ONNX)** — Apache License 2.0. The detection weights
  (`ch_PP-OCRv4_det_infer.onnx`) come from `SWHL/RapidOCR` at revision
  `1cfba2e90fc938db55889873735088de210cc173`, and the English recognition
  weights (`rec.onnx`) and dictionary (`en_dict.txt`) come from
  `monkt/paddleocr-onnx` at revision
  `7b02d0a30a07ba2b92ad1ff5a8941ae2c633de65`; both derive from PaddleOCR.
  Fetched at build time by `src-tauri/scripts/provide-ocr-model.sh`, verified
  against pinned SHA-256 values, and shipped as `models/ocr/det.onnx`,
  `models/ocr/rec.onnx` and `models/ocr/en_dict.txt` in the desktop, Android
  and iOS bundles. Scanned PDFs are read on the device through the bundled ONNX
  Runtime and open no network request. The RapidOCR licence text (Copyright
  (c) 2021 RapidOCR Authors) and PaddleOCR's licence text are fetched with the
  models and shipped beside them as `LICENSE.rapidocr` and
  `LICENSE.paddleocr`.
- **Kokoro-82M weights (ONNX, fp32)** — Apache License 2.0, Copyright (c)
  2025 hexgrad and contributors. https://huggingface.co/hexgrad/Kokoro-82M.
  Converted to ONNX in full fp32 by the sherpa-onnx project, whose release
  `csukuangfj/kokoro-multi-lang-v1_0` (revision
  `f7b96bb6bef5c5da4d3aa4f4e0498fbbf62dc78b`) is the pinned source of the
  325,560,556-byte weights. Read-aloud on desktop synthesises with this model in
  Cottage's own ONNX Runtime session. The Android APK carries no speech weights,
  so this model and its licences ship on desktop only. The fp32 export replaced int8 because it
  measured about twice as fast on the reference machine (606–637 ms against
  1,191–1,267 ms for one sentence) and sounded cleaner to the product owner.
  Both licence texts are fetched with the model by
  `src-tauri/scripts/provide-kokoro-model.sh`, verified against pinned SHA-256
  values, and shipped beside it as `LICENSE.sherpa-onnx-model` and
  `LICENSE.kokoro`.
- **Kokoro voice embeddings, phoneme tokens and English lexicon** — Apache
  License 2.0, from the same pinned release. `voices.bin` holds the 54 speaker
  style rows (28,200,960 bytes), `tokens.txt` the phoneme vocabulary, and
  `lexicon-us-en.txt` the word-to-phoneme table (derived from the CMU
  pronouncing dictionary). The lexicon is read as data; no third-party
  phonemiser or GPL text front end is linked.
- **sherpa-onnx 2.0.3** — Apache License 2.0, Copyright (c) 2023-2026 The
  sherpa-onnx authors. https://github.com/k2-fsa/sherpa-onnx. Measurement
  harness only: `src-tauri/examples/kokoro-bench.rs` compares its offline TTS
  wrapper against Cottage's session, behind the `tts-bench` Cargo feature. No
  build of the application enables that feature, so neither it nor its prebuilt
  native libraries ship.
- **libc 0.2** — MIT OR Apache-2.0, Copyright the Rust project developers.
  https://github.com/rust-lang/libc. The measurement harness reads peak RSS and
  CPU time through `getrusage`. It was already in the dependency graph; this
  branch only names it directly, as a development dependency.
- **ndarray 0.17** — MIT OR Apache-2.0, Copyright (c) 2014-2016 bluss and
  ndarray contributors. https://github.com/rust-ndarray/ndarray. The harness
  builds ORT tensors with the same crate and version the desktop OCR path
  already resolves; it is a development dependency here.

## Browser document parsing

- **pdfjs-dist 6.5.438** — Apache License 2.0, Copyright (c) Mozilla Foundation
  and contributors. Reads a PDF's text layer in the browser build
  (`src/m1/pdfText.ts`); imported on demand and shipped with the web bundle,
  including its worker. The full license text is in
  `node_modules/pdfjs-dist/LICENSE`.
- **fflate 0.8.3** — MIT License, Copyright (c) 2023 Arjun Barrett. Inflates the
  one entry a `.docx` keeps its body in (`src/m1/docxText.ts`); shipped with the
  web bundle.

## Visual regression tooling

- **Playwright** — Apache License 2.0, Copyright (c) Microsoft Corporation.
  Development-only dependency used to capture Storybook fixtures and verify
  that the committed reference screenshots still match the rendered UI. It is
  not shipped in the application bundle.

## Core proxy dependencies

The attested proxy under `services/core-proxy/` is MIT-licensed Cottage code
that links third-party libraries. Rust dependencies are pinned in
`services/core-proxy/Cargo.lock`; Go dependencies are pinned in
`services/core-proxy/go.sum`. The full license text of each crate and module is
available from its published package, and `services/core-proxy/deny.toml` limits
the allowed licenses.

Rust:

- **hpke 0.15** — MIT OR Apache-2.0, Copyright (c) Michael Rosenberg. RFC 9180
  hybrid public key encryption.
- **aes-gcm, hkdf, sha2, zeroize, ed25519-dalek, x25519-dalek** — MIT OR
  Apache-2.0, Copyright the RustCrypto authors and the dalek-cryptography
  authors.
- **tokio-tungstenite, tungstenite, sha1** — MIT OR Apache-2.0, Copyright the
  tokio-tungstenite, tungstenite, and RustCrypto authors. WebSocket transport
  for the device control relay client and its handshake helper.
- **nitro_attest 0.2** — MIT, Copyright (c) Joern Barthel. Parses and validates
  AWS Nitro attestation documents; it embeds the AWS Nitro root certificate.
- **axum, tokio, hyper, reqwest, rustls** — MIT, Copyright (c) Tokio
  contributors, Sean McArthur, and the rustls authors. HTTP serving, streaming,
  and TLS.
- **serde, serde_json, base64, thiserror, bytes, futures-util, getrandom,
  time** — MIT OR Apache-2.0, Copyright their respective authors.
- The AWS Nitro attestation fixture in `services/core-proxy/spec/fixtures/` is a
  platform attestation document, not third-party code; its provenance is
  recorded in `spec/fixtures/README.md`.

Go:

- **github.com/tinfoilsh/tinfoil-go v0.17.1** — Apache License 2.0. Verified
  router and enclave clients used by the Nitro build of the core
  (`services/core-proxy/core/upstream_tinfoil.go`). The upstream project ships
  no NOTICE file; this notice and the module's own `LICENSE` are the
  attribution, and the license text is available from the module cache or
  `go mod download`.
- **github.com/prometheus/client_golang** — Apache License 2.0, Copyright The
  Prometheus Authors. Core metrics.
- **golang.org/x/crypto** — BSD 3-Clause, Copyright The Go Authors. HKDF-SHA256
  in the known-answer generator (`services/core-proxy/mocks/cmd/gen-vectors`).
- **golang.org/x/sys** — BSD 3-Clause, Copyright The Go Authors. The Nitro
  Security Module device call in the Nitro build.
- The Go standard library, including `crypto/hpke`, is covered by the Go
  project's BSD 3-Clause license and is not vendored.

## Fonts, images, icons, and other media

The MIT license covers source code, not bundled media:

- **Code** (including build scripts and styles) is under the MIT license in
  `LICENSE`.
- **Fonts.** **Archivo** is licensed under the SIL Open Font License 1.1 —
  Copyright 2020 The Archivo Project Authors
  (<https://github.com/Omnibus-Type/Archivo>). The license text is at
  `public/fonts/OFL-Archivo.txt`. **Bricolage Grotesque** is licensed under the
  SIL Open Font License 1.1 — Copyright 2022 The Bricolage Grotesque Project
  Authors (<https://github.com/ateliertriay/bricolage>). The license text is at
  `public/fonts/OFL-BricolageGrotesque.txt`. Both faces ship as subsets covering
  Latin and ASCII punctuation only, converted from the upstream woff2 cuts to
  TTF so the shell can measure them.
- **Brand assets.** The Cottage wordmark, app icons, DMG artwork, favicons, and
  placeholder social assets were created for Cottage and are owned by the
  project. They are excluded from the MIT license unless explicitly licensed;
  do not reuse them outside this project without permission.
- **Third-party marks.** Third-party names and marks remain the property of
  their respective owners and are used only for attribution and
  interoperability description. Upstream marks, founder photographs, investor
  logos, store badges, social cards, and unlicensed fonts were removed and are
  not distributed in this repository.

### Google sign-in mark

`public/google-g.svg` is the Google "G" logo, a trademark of Google LLC. It is
included unmodified to identify Google sign-in, under the Google Sign-In
branding guidelines (<https://developers.google.com/identity/branding-guidelines>).
It is not covered by the repository's MIT licence and may not be recoloured,
rotated, or reused for any other purpose.

## highlight.js

- Files panel syntax highlighting for text and code previews.
- License: BSD-3-Clause
- Upstream: https://github.com/highlightjs/highlight.js
