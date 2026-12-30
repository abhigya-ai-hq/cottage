const COMMANDS: &[&str] = &["speech_available", "speech_speak", "speech_stop"];

fn main() {
    // The three speech commands are the whole webview surface. Each resolves
    // only when the synthesizer reported the end of the reply, or a stop cut it.
    tauri_plugin::Builder::new(COMMANDS).ios_path("ios").build();
}
