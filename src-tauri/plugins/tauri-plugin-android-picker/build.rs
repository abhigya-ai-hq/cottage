fn main() {
    // No webview commands: only the host-side Rust commands call this plugin,
    // so renderer JavaScript cannot present its own content URI as granted.
    tauri_plugin::Builder::new(&[])
        .android_path("android")
        .build();
}
