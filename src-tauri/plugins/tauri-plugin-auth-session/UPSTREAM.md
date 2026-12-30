# Vendored Tauri plugin scaffolding

Source: https://github.com/tauri-apps/tauri and
https://github.com/tauri-apps/tauri-plugin-template
Version: Tauri 2.12.4 (`tauri`); `tauri-plugin` 2.7.2 provides the build and
runtime helpers.
License: Apache-2.0 OR MIT. The upstream license texts are preserved in the
Tauri crates; the MIT text is also reproduced in `LICENSE`.

The Rust plugin registration, build script, Android Gradle module and Kotlin
plugin class follow the Tauri 2 plugin template and the Kotlin classes in
`tauri-android`. The iOS Swift class follows the Tauri plugin template and the
`tauri-api` Swift package. The URL validation, the Auth Tab and Custom Tab
handoff, the macOS presentation anchor, and the Cottage command surface are
Cottage-owned.

This plugin is mobile-first with a macOS implementation. It has no JavaScript
bindings and declares no permission entries: no webview can invoke
`plugin:auth-session|*`. Rust calls the native plugin directly.

The application exposes one wrapper command, `m1_oauth_open`, and it takes no
arguments: it opens the start URL the shell generated and stored in the pending
OAuth attempt, after checking that the URL still belongs to the pinned API
origin. A caller cannot redirect the auth surface to another site. Windows and
Linux have no native path and report `unsupported` so the caller keeps its
system-browser fallback.
