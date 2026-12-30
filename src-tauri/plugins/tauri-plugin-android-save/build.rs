fn main() {
    // No webview commands: the Rust side calls this plugin directly and the
    // native command must never be reachable from JavaScript.
    tauri_plugin::Builder::new(&[])
        .android_path("android")
        .build();
}
