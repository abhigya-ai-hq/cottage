fn main() {
    // No webview commands: the Rust side calls this plugin directly and the
    // Kotlin commands must never be reachable from JavaScript.
    tauri_plugin::Builder::new(&[])
        .android_path("android")
        .build();
}
