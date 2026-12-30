const COMMANDS: &[&str] = &["purchase", "query_purchases"];

fn main() {
    // Only the purchase and subscription recovery commands reach the WebView.
    // Acknowledgement and consumption stay with the backend.
    tauri_plugin::Builder::new(COMMANDS)
        .android_path("android")
        .build();
}
