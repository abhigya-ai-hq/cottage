const COMMANDS: &[&str] = &["speech_available", "speech_speak", "speech_stop"];

fn main() {
    // Only the three speech commands reach the WebView; the engine's own
    // speak/stop/status calls stay Rust-side. The commands resolve on finish or
    // on stop, and refuse a voice the engine reports as needing the network.
    tauri_plugin::Builder::new(COMMANDS)
        .android_path("android")
        .build();
}
