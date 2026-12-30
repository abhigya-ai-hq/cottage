const COMMANDS: &[&str] = &[
    "status",
    "start",
    "stop",
    "cancel",
    "stream_start",
    "stream_stop",
    "stream_cancel",
];

fn main() {
    tauri_plugin::Builder::new(COMMANDS)
        .ios_path("ios")
        .android_path("android")
        .build();
}
