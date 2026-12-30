# Vendored Tauri plugin scaffolding

Source: https://github.com/tauri-apps/tauri
Version: Tauri 2.12.4 (`tauri`); `tauri-plugin` 2.7.2 provides the build and
runtime helpers.
License: Apache-2.0 OR MIT. The upstream license texts are preserved in the
Tauri crates; the MIT text is also reproduced in `LICENSE`.

The Rust plugin registration, build script, Android Gradle module and Kotlin
plugin class follow the Tauri 2 plugin template and the Kotlin classes in
`tauri-android`. The `KeystoreTokenStore` implementation, the storage format,
and the Cottage command surface are Cottage-owned.

This plugin is Android-only. It has no JavaScript bindings and declares no
permission entries: nothing in the webview can reach it. Rust calls the Kotlin
plugin directly through a `PluginHandle` and keeps the session token in native
memory. Never log a token, plaintext, IV, or ciphertext.
