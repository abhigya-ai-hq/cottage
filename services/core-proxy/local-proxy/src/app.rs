//! The OpenAI-compatible HTTP surface.

use std::sync::Arc;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use axum::body::Body;
use axum::extract::{Request, State};
use axum::http::{header, HeaderMap, HeaderValue, StatusCode};
use axum::middleware::{self, Next};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use bytes::Bytes;
use serde::Serialize;
use serde_json::Value;
use zeroize::Zeroizing;

use cottage_protocol::session::{ResponseHead, Route, SealedError};

use crate::config::{
    MAX_MODELS_REQUEST_BODY, MAX_REQUEST_BODY, MAX_SPEECH_REQUEST_BODY, MAX_WEB_OPEN_REQUEST_BODY,
    MAX_WEB_RESPONSE_BODY, MAX_WEB_SEARCH_REQUEST_BODY,
};
use crate::error::ProxyError;
use crate::sealed::{self, FrameStream};
use crate::state::AppState;

/// Build the router.
pub fn router(state: Arc<AppState>) -> Router {
    Router::new()
        .route("/v1/chat/completions", post(chat))
        .route("/v1/models", get(models).post(models_post))
        .route("/v1/audio/speech", post(speech))
        .route("/v1/tools/web/search", post(web_search))
        .route("/v1/tools/web/open", post(web_open))
        .route("/healthz", get(health))
        .fallback(not_found)
        // Every route, not only the chat route: a page that can reach the
        // loopback listener must not read this proxy's model list or mode.
        .layer(middleware::from_fn(guard_local_origin))
        .with_state(state)
}

async fn not_found() -> Result<Response, ProxyError> {
    Err(ProxyError::new(
        StatusCode::NOT_FOUND,
        "not_found",
        "unknown path",
    ))
}

/// Loopback names the proxy answers to.
const LOOPBACK_HOSTS: [&str; 3] = ["127.0.0.1", "localhost", "[::1]"];

/// Reject a request whose `Host` or `Origin` is not this machine.
///
/// A malicious page can reach a loopback listener by DNS rebinding: the
/// rebind makes the attacker's origin same-origin, so no CORS check applies.
/// Requiring a loopback `Host` defeats the rebind, and requiring a loopback
/// `Origin` when one is sent stops a page that reaches the proxy directly.
///
/// The proxy is for native clients. A native client sends no `Origin`, and an
/// app webview origin (`tauri://localhost`, `http://tauri.localhost`) is
/// rejected rather than pinned: the proxy has no build-time allowlist, and a
/// webview that needs it can call it through a native bridge. A loopback
/// `http://` origin is accepted for local browser tooling. A trailing-dot
/// authority (`localhost.`) is refused: the client is documented to use the
/// three plain names, and the dotted form has no CORS meaning here.
async fn guard_local_origin(request: Request, next: Next) -> Result<Response, ProxyError> {
    let headers = request.headers();
    let host = headers
        .get(header::HOST)
        .and_then(|value| value.to_str().ok())
        .ok_or_else(ProxyError::forbidden)?;
    if !is_loopback_authority(host) {
        return Err(ProxyError::forbidden());
    }
    if let Some(origin) = headers.get(header::ORIGIN) {
        let origin = origin.to_str().map_err(|_| ProxyError::forbidden())?;
        if !origin_is_loopback(origin) {
            return Err(ProxyError::forbidden());
        }
    }
    Ok(next.run(request).await)
}

/// True for a loopback authority: a loopback host and an optional port.
fn is_loopback_authority(value: &str) -> bool {
    match split_authority(value) {
        Some((host, port)) => {
            port.map(|port| !port.is_empty() && port.bytes().all(|b| b.is_ascii_digit()))
                .unwrap_or(true)
                && LOOPBACK_HOSTS
                    .iter()
                    .any(|allowed| host.eq_ignore_ascii_case(allowed))
        }
        None => false,
    }
}

/// Split `host[:port]`, keeping a bracketed IPv6 host in brackets.
fn split_authority(value: &str) -> Option<(&str, Option<&str>)> {
    let value = value.trim();
    if value.is_empty() {
        return None;
    }
    if let Some(rest) = value.strip_prefix('[') {
        let end = rest.find(']')?;
        let host = &value[..end + 2];
        let tail = &rest[end + 1..];
        if tail.is_empty() {
            return Some((host, None));
        }
        return tail.strip_prefix(':').map(|port| (host, Some(port)));
    }
    match value.rsplit_once(':') {
        Some((host, port)) => {
            if host.is_empty() {
                return None;
            }
            Some((host, Some(port)))
        }
        None => Some((value, None)),
    }
}

/// True for an `http://` origin whose host is a loopback name.
fn origin_is_loopback(origin: &str) -> bool {
    let Some(rest) = origin.strip_prefix("http://") else {
        return false;
    };
    let authority = rest.split('/').next().unwrap_or_default();
    is_loopback_authority(authority)
}

#[derive(Serialize)]
struct Model {
    id: String,
    object: &'static str,
    created: u64,
    owned_by: &'static str,
}

#[derive(Serialize)]
struct ModelList {
    object: &'static str,
    data: Vec<Model>,
}

async fn models(State(state): State<Arc<AppState>>) -> Json<ModelList> {
    Json(ModelList {
        object: "list",
        data: state
            .models
            .iter()
            .map(|id| Model {
                id: id.clone(),
                object: "model",
                created: 0,
                owned_by: "cottage",
            })
            .collect(),
    })
}

async fn health(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    (
        [(header::CONTENT_TYPE, "application/json")],
        format!("{{\"status\":\"ok\",\"mode\":\"{}\"}}", state.policy.mode()),
    )
}

async fn chat(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    body: Body,
) -> Result<Response, ProxyError> {
    proxy_sealed(state, headers, body, Route::Chat, MAX_REQUEST_BODY).await
}

async fn models_post(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    body: Body,
) -> Result<Response, ProxyError> {
    proxy_sealed(state, headers, body, Route::Models, MAX_MODELS_REQUEST_BODY).await
}

async fn speech(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    body: Body,
) -> Result<Response, ProxyError> {
    proxy_sealed(state, headers, body, Route::Speech, MAX_SPEECH_REQUEST_BODY).await
}

async fn web_search(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    body: Body,
) -> Result<Response, ProxyError> {
    proxy_sealed(
        state,
        headers,
        body,
        Route::WebSearch,
        MAX_WEB_SEARCH_REQUEST_BODY,
    )
    .await
}

async fn web_open(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    body: Body,
) -> Result<Response, ProxyError> {
    proxy_sealed(
        state,
        headers,
        body,
        Route::WebOpen,
        MAX_WEB_OPEN_REQUEST_BODY,
    )
    .await
}

async fn proxy_sealed(
    state: Arc<AppState>,
    headers: HeaderMap,
    body: Body,
    route: Route,
    limit: usize,
) -> Result<Response, ProxyError> {
    let started = Instant::now();
    let now = unix_now();
    let token = match resolve_token(&headers, state.token.as_ref().map(|token| token.as_str())) {
        Ok(token) => token,
        Err(error) => {
            log_failure(&state, route, &error, started.elapsed(), "auth");
            return Err(error);
        }
    };
    let body = match read_body(body, limit).await {
        Ok(body) => body,
        Err(error) => {
            log_failure(&state, route, &error, started.elapsed(), "body");
            return Err(error);
        }
    };
    let payload = trim_trailing_whitespace(&body);
    let streaming = match parse_request_object(payload, route) {
        Ok(streaming) => streaming,
        Err(error) => {
            log_failure(&state, route, &error, started.elapsed(), "request");
            return Err(error);
        }
    };

    let mut established =
        match sealed::establish(&state.http, &state.core_url, &state.policy, now).await {
            Ok(established) => established,
            Err(error) => {
                log_failure(&state, route, &error, started.elapsed(), "attestation");
                return Err(error);
            }
        };
    let sealed_body = match sealed::seal(&mut established, route, token.as_str(), payload, now) {
        Ok(sealed_body) => sealed_body,
        Err(error) => {
            let error = ProxyError::from_protocol(&error);
            log_failure(&state, route, &error, started.elapsed(), "seal");
            return Err(error);
        }
    };
    let session_header = established.session_id_b64();
    let enc_header = established.enc_b64();

    let response = match state
        .http
        .post(format!("{}{}", state.core_url, route.path()))
        .header(header::CONTENT_TYPE, "application/x-confide-envelope")
        .header(header::ACCEPT, "application/x-confide-frames")
        .header("X-Confide-Session", session_header)
        .header("X-Confide-Enc", enc_header)
        .body(sealed_body)
        .send()
        .await
    {
        Ok(response) => response,
        Err(_) => {
            let error = ProxyError::core_unavailable();
            log_failure(&state, route, &error, started.elapsed(), "core");
            return Err(error);
        }
    };
    if response.status() != StatusCode::OK {
        let error = ProxyError::core_unavailable();
        log_failure(&state, route, &error, started.elapsed(), "core_status");
        return Err(error);
    }
    let content_type = response
        .headers()
        .get(header::CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .unwrap_or_default();
    if !content_type.starts_with("application/x-confide-frames") {
        let error = ProxyError::sealed_stream_failed();
        log_failure(
            &state,
            route,
            &error,
            started.elapsed(),
            "core_content_type",
        );
        return Err(error);
    }

    let sealed = match sealed::open_first(response, established.into_session()).await {
        Ok(sealed) => sealed,
        Err(error) => {
            log_failure(&state, route, &error, started.elapsed(), "open_first");
            return Err(error);
        }
    };
    if let Some(error) = SealedError::from_slice(&sealed.first) {
        let mapped = ProxyError::from_sealed(&error.error.code, error.error.status);
        state.logger.event(
            "request",
            &[
                ("route", route.as_str()),
                ("outcome", mapped.code),
                ("status", &mapped.status.as_u16().to_string()),
                ("mode", state.policy.mode()),
                ("stream", if streaming { "true" } else { "false" }),
                ("duration_ms", &started.elapsed().as_millis().to_string()),
            ],
        );
        return Err(mapped);
    }
    let head = match ResponseHead::from_slice(&sealed.first) {
        Ok(head) => head,
        Err(_) => {
            let error = ProxyError::sealed_stream_failed();
            log_failure(&state, route, &error, started.elapsed(), "head");
            return Err(error);
        }
    };
    if matches!(route, Route::WebSearch | Route::WebOpen) {
        return finish_web(&state, route, sealed, head, streaming, started).await;
    }

    let fallback_content = match route {
        Route::Chat if streaming => "text/event-stream",
        Route::Speech => "audio/wav",
        _ => "application/json",
    };
    let content = head
        .headers
        .get("content-type")
        .and_then(|value| HeaderValue::from_str(value).ok())
        .unwrap_or_else(|| HeaderValue::from_static(fallback_content));
    let content_is_sse = content
        .to_str()
        .map(|value| value.starts_with("text/event-stream"))
        .unwrap_or(false);

    let body_stream = FrameStream::spawn_remaining(sealed);
    let mut response = Response::new(Body::from_stream(body_stream));
    *response.status_mut() = StatusCode::from_u16(head.status).unwrap_or(StatusCode::BAD_GATEWAY);
    response.headers_mut().insert(header::CONTENT_TYPE, content);
    for name in ["retry-after", "x-tinfoil-usage-metrics"] {
        if let Some(value) = head
            .headers
            .get(name)
            .and_then(|value| HeaderValue::from_str(value).ok())
        {
            response.headers_mut().insert(name, value);
        }
    }
    response
        .headers_mut()
        .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    if content_is_sse {
        response
            .headers_mut()
            .insert("X-Accel-Buffering", HeaderValue::from_static("no"));
    }
    state.logger.event(
        "request",
        &[
            ("route", route.as_str()),
            ("outcome", "ok"),
            ("status", &head.status.to_string()),
            ("mode", state.policy.mode()),
            ("stream", if streaming { "true" } else { "false" }),
            ("duration_ms", &started.elapsed().as_millis().to_string()),
        ],
    );
    Ok(response)
}

/// Finish a sealed web response as plain JSON.
///
/// Web routes answer JSON only: body frames are collected under a fixed cap,
/// validated as a JSON object, and returned with `application/json`. Streaming
/// frames never reach the caller.
async fn finish_web(
    state: &AppState,
    route: Route,
    sealed: sealed::SealedResponse,
    head: ResponseHead,
    streaming: bool,
    started: Instant,
) -> Result<Response, ProxyError> {
    if head.status != StatusCode::OK.as_u16() {
        let error = ProxyError::from_sealed("upstream_error", head.status);
        log_failure(state, route, &error, started.elapsed(), "web_head");
        return Err(error);
    }
    let body = match sealed.collect_remaining(MAX_WEB_RESPONSE_BODY).await {
        Ok(body) => body,
        Err(error) => {
            log_failure(state, route, &error, started.elapsed(), "collect");
            return Err(error);
        }
    };
    let valid_object = serde_json::from_slice::<Value>(&body)
        .map(|value| value.is_object())
        .unwrap_or(false);
    if !valid_object {
        let error = ProxyError::sealed_stream_failed();
        log_failure(state, route, &error, started.elapsed(), "web_body");
        return Err(error);
    }
    state.logger.event(
        "request",
        &[
            ("route", route.as_str()),
            ("outcome", "ok"),
            ("status", "200"),
            ("mode", state.policy.mode()),
            ("stream", if streaming { "true" } else { "false" }),
            ("duration_ms", &started.elapsed().as_millis().to_string()),
        ],
    );
    let mut response = Response::new(Body::from(body));
    *response.status_mut() = StatusCode::OK;
    response.headers_mut().insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("application/json"),
    );
    response
        .headers_mut()
        .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    Ok(response)
}

/// Read the body, bounded, as an OpenAI error when it is over the limit.
///
/// The limit is enforced here rather than with `DefaultBodyLimit` so an
/// oversized body gets the same JSON error shape as every other failure.
async fn read_body(body: Body, limit: usize) -> Result<Bytes, ProxyError> {
    use futures_util::StreamExt as _;

    let mut stream = body.into_data_stream();
    let mut buffer = Vec::new();
    while let Some(chunk) = stream.next().await {
        let chunk =
            chunk.map_err(|_| ProxyError::bad_request("the request body could not be read"))?;
        if buffer.len() + chunk.len() > limit {
            return Err(ProxyError::payload_too_large());
        }
        buffer.extend_from_slice(&chunk);
    }
    Ok(Bytes::from(buffer))
}

/// Record a failure with a fixed code and no user data.
fn log_failure(state: &AppState, route: Route, error: &ProxyError, elapsed: Duration, stage: &str) {
    state.logger.event(
        "request",
        &[
            ("route", route.as_str()),
            ("outcome", error.code),
            ("status", &error.status.as_u16().to_string()),
            ("mode", state.policy.mode()),
            ("stage", stage),
            ("duration_ms", &elapsed.as_millis().to_string()),
        ],
    );
}

fn resolve_token(
    headers: &HeaderMap,
    fallback: Option<&str>,
) -> Result<Zeroizing<String>, ProxyError> {
    if let Some(value) = headers.get(header::AUTHORIZATION) {
        let value = value.to_str().map_err(|_| ProxyError::unauthorized())?;
        if let Some(token) = value.strip_prefix("Bearer ") {
            if !token.is_empty() {
                return Ok(Zeroizing::new(token.to_string()));
            }
        }
        return Err(ProxyError::unauthorized());
    }
    match fallback {
        Some(token) => Ok(Zeroizing::new(token.to_string())),
        None => Err(ProxyError::unauthorized()),
    }
}

/// Drop whitespace after the JSON object.
///
/// JSON whitespace after a value is not part of the value, and the envelope
/// embeds the body between braces, so the core can only recover the object
/// itself byte for byte. Trimming here keeps the promise exact.
fn trim_trailing_whitespace(body: &[u8]) -> &[u8] {
    let mut end = body.len();
    while end > 0 && matches!(body[end - 1], b' ' | b'\t' | b'\r' | b'\n') {
        end -= 1;
    }
    &body[..end]
}

fn parse_request_object(body: &[u8], route: Route) -> Result<bool, ProxyError> {
    let parsed: Value = serde_json::from_slice(body)
        .map_err(|_| ProxyError::bad_request("the request body is not JSON"))?;
    let object = parsed
        .as_object()
        .ok_or_else(|| ProxyError::bad_request("the request body must be a JSON object"))?;
    if route == Route::Chat {
        Ok(object
            .get("stream")
            .and_then(Value::as_bool)
            .unwrap_or(false))
    } else {
        Ok(false)
    }
}

fn unix_now() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or(Duration::from_secs(0))
        .as_secs() as i64
}
