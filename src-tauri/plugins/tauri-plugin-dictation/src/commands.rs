use crate::{DictationExt, Result, StatusResponse, TranscriptResponse};
use tauri::{AppHandle, Runtime, command};

#[command]
pub async fn status<R: Runtime>(app: AppHandle<R>) -> Result<StatusResponse> {
    app.dictation().status().await
}

#[command]
pub async fn start<R: Runtime>(app: AppHandle<R>) -> Result<()> {
    app.dictation().start().await
}

#[command]
pub async fn stop<R: Runtime>(app: AppHandle<R>) -> Result<TranscriptResponse> {
    app.dictation().stop().await
}

#[command]
pub async fn cancel<R: Runtime>(app: AppHandle<R>) -> Result<()> {
    app.dictation().cancel().await
}

#[command]
pub async fn stream_start<R: Runtime>(app: AppHandle<R>, talk_over: Option<bool>) -> Result<()> {
    app.dictation().stream_start(talk_over.unwrap_or(false)).await
}

#[command]
pub async fn stream_stop<R: Runtime>(app: AppHandle<R>) -> Result<String> {
    app.dictation().stream_stop().await
}

#[command]
pub async fn stream_cancel<R: Runtime>(app: AppHandle<R>) -> Result<()> {
    app.dictation().stream_cancel().await
}
