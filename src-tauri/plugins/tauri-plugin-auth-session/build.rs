fn main() {
    // No webview commands: the Rust side calls this plugin directly and the
    // native commands must never be reachable from JavaScript.
    tauri_plugin::Builder::new(&[])
        .ios_path("ios")
        .android_path("android")
        .build();
}
