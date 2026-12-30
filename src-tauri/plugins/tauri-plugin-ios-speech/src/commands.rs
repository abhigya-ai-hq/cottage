use crate::{SpeechAvailability, SpeechExt};
use tauri::{command, AppHandle, Runtime};

#[command]
pub async fn speech_available<R: Runtime>(app: AppHandle<R>) -> Result<SpeechAvailability, String> {
    app.speech().available().await
}

#[command]
pub async fn speech_speak<R: Runtime>(
    app: AppHandle<R>,
    segments: Vec<String>,
) -> Result<(), String> {
    app.speech().speak(segments).await
}

#[command]
pub async fn speech_stop<R: Runtime>(app: AppHandle<R>) -> Result<(), String> {
    app.speech().stop().await
}
