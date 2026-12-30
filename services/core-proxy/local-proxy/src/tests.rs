//! Tests for the local proxy against an in-process fake core.
//!
//! The fake core implements the receiving half of the protocol with the same
//! crate the client uses, so these tests exercise real HPKE, real framing, and
//! real attestation verification without a Go process.

use std::net::SocketAddr;
use std::sync::{Arc, Mutex};

use axum::body::Bytes;
use axum::extract::{Query, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::Router;
use cottage_protocol::attestation::{AttestationResponse, Bindings};
use cottage_protocol::b64;
use cottage_protocol::session::{RequestEnvelope, ResponseHead, SealedError, ServerSession};
use cottage_protocol::{MODE_DEV, NONCE_LEN, SESSION_ID_LEN, X25519_KEY_LEN};
use ed25519_dalek::{Signer as _, SigningKey};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use tokio::sync::oneshot;

use crate::log::Logger;
use crate::modes::{Expectation, Policy};
use crate::state::AppState;

const DEV_MEASUREMENT: &str = "dev-measurement-v1";

/// What the fake core should do with a request.
#[derive(Clone)]
enum Behaviour {
    Stream(Vec<&'static str>),
    Json(&'static str),
    JsonChunks(Vec<Vec<u8>>),
    Sealed(SealedError),
    Response {
        status: u16,
        headers: Vec<(&'static str, &'static str)>,
        body: Vec<u8>,
    },
    AttestationRejected,
}

struct FakeCore {
    signing_key: SigningKey,
    session_private: Vec<u8>,
    session_public: Vec<u8>,
    session_id: Vec<u8>,
    measurement: String,
    behaviour: Behaviour,
    seen: Arc<Mutex<Seen>>,
}

#[derive(Default)]
struct Seen {
    bodies: Vec<Vec<u8>>,
    tokens: Vec<String>,
    paths: Vec<String>,
    routes: Vec<String>,
    session_present: bool,
}

#[derive(Serialize)]
struct DevPayload {
    version: u8,
    mode: String,
    nonce: String,
    session_id: String,
    session_public_key: String,
    measurement: String,
    issued_at: i64,
    expires_at: i64,
}

#[derive(Serialize)]
struct DevDocument {
    payload: String,
    signature: String,
}

#[derive(Deserialize)]
struct AttestationQuery {
    nonce: String,
}

impl FakeCore {
    fn new(signing_key: SigningKey, behaviour: Behaviour) -> Arc<Self> {
        let private = vec![0x5au8; X25519_KEY_LEN];
        let public = ServerSession::public_key(&private).expect("public key");
        Arc::new(Self {
            signing_key,
            session_private: private,
            session_public: public,
            session_id: vec![0x11u8; SESSION_ID_LEN],
            measurement: DEV_MEASUREMENT.to_string(),
            behaviour,
            seen: Arc::new(Mutex::new(Seen::default())),
        })
    }

    fn sign(&self, nonce: &str) -> Vec<u8> {
        let now = unix_now();
        let payload = DevPayload {
            version: 1,
            mode: MODE_DEV.to_string(),
            nonce: nonce.to_string(),
            session_id: b64::encode_url(&self.session_id),
            session_public_key: b64::encode_url(&self.session_public),
            measurement: self.measurement.clone(),
            issued_at: now,
            expires_at: now + 300,
        };
        let payload_bytes = serde_json::to_vec(&payload).expect("payload");
        let signature = self.signing_key.sign(&payload_bytes);
        serde_json::to_vec(&DevDocument {
            payload: b64::encode_std(&payload_bytes),
            signature: b64::encode_std(&signature.to_bytes()),
        })
        .expect("document")
    }
}

async fn attestation(
    State(core): State<Arc<FakeCore>>,
    Query(query): Query<AttestationQuery>,
) -> Response {
    if matches!(core.behaviour, Behaviour::AttestationRejected) {
        return (StatusCode::OK, "not a document").into_response();
    }
    let document = core.sign(&query.nonce);
    let body = serde_json::json!({
        "version": 1,
        "mode": MODE_DEV,
        "session_id": b64::encode_url(&core.session_id),
        "session_public_key": b64::encode_url(&core.session_public),
        "attestation_document": b64::encode_std(&document),
        "expires_at": unix_now() + 300,
    });
    (StatusCode::OK, axum::Json(body)).into_response()
}

async fn chat(
    State(core): State<Arc<FakeCore>>,
    uri: axum::http::Uri,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    let session_id = headers
        .get("X-Confide-Session")
        .and_then(|value| value.to_str().ok())
        .and_then(|value| b64::decode_url(value).ok())
        .unwrap_or_default();
    let enc = headers
        .get("X-Confide-Enc")
        .and_then(|value| value.to_str().ok())
        .and_then(|value| b64::decode_url(value).ok())
        .unwrap_or_default();
    {
        let mut seen = core.seen.lock().expect("seen");
        seen.session_present = !session_id.is_empty() && !enc.is_empty();
    }
    let server = match ServerSession::accept(&core.session_private, &enc, &session_id) {
        Ok(server) => server,
        Err(_) => return (StatusCode::BAD_REQUEST, "sealed session rejected").into_response(),
    };
    let plaintext = match server.open_request(&body) {
        Ok(plaintext) => plaintext,
        Err(_) => return (StatusCode::BAD_REQUEST, "unseal rejected").into_response(),
    };
    let envelope = RequestEnvelope::parse(&plaintext).expect("envelope is json");
    let body_bytes = envelope.body_bytes().to_vec();
    {
        let mut seen = core.seen.lock().expect("seen");
        seen.bodies.push(body_bytes);
        seen.tokens.push(envelope.token.clone());
        seen.paths.push(uri.path().to_string());
        seen.routes.push(envelope.route.as_str().to_string());
    }

    let mut server = server;
    let head = |status: u16, content_type: Option<&str>, extra: &[(&str, &str)]| {
        let mut headers = BTreeMap::new();
        if let Some(content_type) = content_type {
            headers.insert("content-type".to_string(), content_type.to_string());
        }
        for (name, value) in extra {
            headers.insert((*name).to_string(), (*value).to_string());
        }
        ResponseHead {
            version: 1,
            status,
            headers,
        }
        .to_bytes()
    };
    let mut plaintexts: Vec<Vec<u8>> = Vec::new();
    match &core.behaviour {
        Behaviour::Stream(chunks) => {
            plaintexts.push(head(200, Some("text/event-stream"), &[]));
            for chunk in chunks {
                plaintexts.push(chunk.as_bytes().to_vec());
            }
        }
        Behaviour::Json(payload) => {
            plaintexts.push(head(200, Some("application/json"), &[]));
            plaintexts.push(payload.as_bytes().to_vec());
        }
        Behaviour::JsonChunks(chunks) => {
            plaintexts.push(head(200, Some("application/json"), &[]));
            for chunk in chunks {
                plaintexts.push(chunk.clone());
            }
        }
        Behaviour::Response {
            status,
            headers,
            body,
        } => {
            let content = headers
                .iter()
                .find(|(name, _)| *name == "content-type")
                .map(|(_, value)| *value);
            plaintexts.push(head(*status, content, headers));
            if !body.is_empty() {
                plaintexts.push(body.clone());
            }
        }
        Behaviour::Sealed(error) => match server.seal_frame(&error.to_bytes()) {
            Ok(frame) => {
                let mut body = Vec::new();
                body.extend_from_slice(
                    &cottage_protocol::session::encode_frame(&frame).expect("frame"),
                );
                return (
                    StatusCode::OK,
                    [("content-type", "application/x-confide-frames")],
                    body,
                )
                    .into_response();
            }
            Err(_) => return (StatusCode::INTERNAL_SERVER_ERROR, "seal").into_response(),
        },
        _ => return (StatusCode::OK, "").into_response(),
    }
    let mut frames = Vec::new();
    for plaintext in plaintexts {
        match server.seal_frame(&plaintext) {
            Ok(frame) => frames.extend_from_slice(
                &cottage_protocol::session::encode_frame(&frame).expect("frame"),
            ),
            Err(_) => return (StatusCode::INTERNAL_SERVER_ERROR, "seal").into_response(),
        }
    }
    (
        StatusCode::OK,
        [("content-type", "application/x-confide-frames")],
        frames,
    )
        .into_response()
}

fn unix_now() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .expect("clock")
        .as_secs() as i64
}

/// A running fake core plus the proxy configuration that points at it.
struct Harness {
    core: Arc<FakeCore>,
    proxy: Arc<AppState>,
    _shutdown: oneshot::Sender<()>,
}

async fn spawn(behaviour: Behaviour, measurement: &str) -> Harness {
    let signing_key = SigningKey::from_bytes(&[0x33u8; 32]);
    let mut core = FakeCore::new(signing_key.clone(), behaviour);
    if measurement != DEV_MEASUREMENT {
        Arc::get_mut(&mut core).expect("unique core").measurement = measurement.to_string();
    }
    let app = Router::new()
        .route("/attestation", get(attestation))
        .route("/v1/chat/completions", post(chat))
        .route("/v1/models", post(chat))
        .route("/v1/audio/speech", post(chat))
        .route("/v1/tools/web/search", post(chat))
        .route("/v1/tools/web/open", post(chat))
        .with_state(core.clone());
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind core");
    let address: SocketAddr = listener.local_addr().expect("address");
    let (shutdown, mut shutdown_rx) = oneshot::channel::<()>();
    tokio::spawn(async move {
        let _ = axum::serve(listener, app)
            .with_graceful_shutdown(async move {
                let _ = (&mut shutdown_rx).await;
            })
            .await;
    });

    let root = b64::encode_url(signing_key.verifying_key().as_bytes());
    let policy = crate::modes::dev::DevPolicy::new(&root, DEV_MEASUREMENT).expect("dev policy");
    let proxy = Arc::new(AppState {
        core_url: format!("http://{address}"),
        token: Some(zeroize::Zeroizing::new("token.canary".to_string())),
        models: vec!["confide-core-v1".to_string()],
        policy: Policy::boxed(Box::new(policy)),
        http: reqwest::Client::new(),
        logger: Arc::new(Logger::capture()),
    });
    Harness {
        core,
        proxy,
        _shutdown: shutdown,
    }
}

async fn serve(proxy: Arc<AppState>) -> (SocketAddr, oneshot::Sender<()>) {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind proxy");
    let address = listener.local_addr().expect("address");
    let app = crate::app::router(proxy);
    let (shutdown, mut shutdown_rx) = oneshot::channel::<()>();
    tokio::spawn(async move {
        let _ = axum::serve(listener, app)
            .with_graceful_shutdown(async move {
                let _ = (&mut shutdown_rx).await;
            })
            .await;
    });
    (address, shutdown)
}

const CANARY_PROMPT: &str = "canary-prompt-do-not-log";

fn chat_body(stream: bool) -> Vec<u8> {
    serde_json::to_vec(&serde_json::json!({
        "model": "confide-core-v1",
        "stream": stream,
        "messages": [{"role": "user", "content": CANARY_PROMPT}],
    }))
    .expect("body")
}

#[tokio::test]
async fn streams_openai_sse_and_preserves_body_bytes() {
    let harness = spawn(
        Behaviour::Stream(vec![
            "data: {\"choices\":[{\"delta\":{\"content\":\"hi\"}}]}\n\n",
            "data: [DONE]\n\n",
        ]),
        DEV_MEASUREMENT,
    )
    .await;
    let (address, _shutdown) = serve(harness.proxy.clone()).await;

    let body = chat_body(true);
    let response = reqwest::Client::new()
        .post(format!("http://{address}/v1/chat/completions"))
        .body(body.clone())
        .send()
        .await
        .expect("request");
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(
        response
            .headers()
            .get("content-type")
            .and_then(|value| value.to_str().ok()),
        Some("text/event-stream")
    );
    let text = response.text().await.expect("body");
    assert!(text.contains("data: [DONE]"));
    assert!(text.contains("\"content\":\"hi\""));

    let seen = harness.core.seen.lock().expect("seen");
    assert!(seen.session_present);
    assert_eq!(seen.bodies.len(), 1);
    assert_eq!(
        seen.bodies[0], body,
        "the OpenAI body must arrive unchanged"
    );
    assert_eq!(seen.tokens[0], "token.canary");

    let lines = harness.proxy.logger.captured();
    assert!(!lines.is_empty());
    for line in lines {
        assert!(!line.contains(CANARY_PROMPT), "prompt leaked: {line}");
        assert!(!line.contains("token.canary"), "token leaked: {line}");
        assert!(!line.contains("hi"), "content leaked: {line}");
    }
}

#[tokio::test]
async fn non_stream_returns_json() {
    let harness = spawn(
        Behaviour::Json("{\"id\":\"chatcmpl-1\",\"choices\":[]}"),
        DEV_MEASUREMENT,
    )
    .await;
    let (address, _shutdown) = serve(harness.proxy.clone()).await;

    let response = reqwest::Client::new()
        .post(format!("http://{address}/v1/chat/completions"))
        .body(chat_body(false))
        .send()
        .await
        .expect("request");
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(
        response
            .headers()
            .get("content-type")
            .and_then(|value| value.to_str().ok()),
        Some("application/json")
    );
    let text = response.text().await.expect("body");
    assert_eq!(text, "{\"id\":\"chatcmpl-1\",\"choices\":[]}");
}

#[tokio::test]
async fn sealed_upstream_error_maps_to_an_openai_error() {
    let harness = spawn(
        Behaviour::Sealed(SealedError::new(
            "upstream_error",
            "the upstream returned an error",
            502,
        )),
        DEV_MEASUREMENT,
    )
    .await;
    let (address, _shutdown) = serve(harness.proxy.clone()).await;

    let response = reqwest::Client::new()
        .post(format!("http://{address}/v1/chat/completions"))
        .body(chat_body(true))
        .send()
        .await
        .expect("request");
    assert_eq!(response.status(), StatusCode::BAD_GATEWAY);
    let body: serde_json::Value = response.json().await.expect("error body");
    assert_eq!(body["error"]["type"], "confide_proxy_error");
    assert_eq!(body["error"]["message"], "the upstream returned an error");
}

#[tokio::test]
async fn sealed_replay_maps_to_conflict() {
    let harness = spawn(
        Behaviour::Sealed(SealedError::new(
            "replayed",
            "request was already processed",
            409,
        )),
        DEV_MEASUREMENT,
    )
    .await;
    let (address, _shutdown) = serve(harness.proxy.clone()).await;

    let response = reqwest::Client::new()
        .post(format!("http://{address}/v1/chat/completions"))
        .body(chat_body(true))
        .send()
        .await
        .expect("request");
    assert_eq!(response.status(), StatusCode::CONFLICT);
}

#[tokio::test]
async fn wrong_measurement_fails_closed() {
    let harness = spawn(
        Behaviour::Stream(vec!["data: [DONE]\n\n"]),
        "rogue-measurement",
    )
    .await;
    let (address, _shutdown) = serve(harness.proxy.clone()).await;

    let response = reqwest::Client::new()
        .post(format!("http://{address}/v1/chat/completions"))
        .body(chat_body(true))
        .send()
        .await
        .expect("request");
    assert_eq!(response.status(), StatusCode::BAD_GATEWAY);
    let body: serde_json::Value = response.json().await.expect("error body");
    assert_eq!(body["error"]["code"], "attestation_failed");
    assert_eq!(
        harness.core.seen.lock().expect("seen").bodies.len(),
        0,
        "no request may reach the core after a failed attestation"
    );
}

#[tokio::test]
async fn unsigned_attestation_fails_closed() {
    let harness = spawn(Behaviour::AttestationRejected, DEV_MEASUREMENT).await;
    let (address, _shutdown) = serve(harness.proxy.clone()).await;

    let response = reqwest::Client::new()
        .post(format!("http://{address}/v1/chat/completions"))
        .body(chat_body(true))
        .send()
        .await
        .expect("request");
    assert_eq!(response.status(), StatusCode::BAD_GATEWAY);
}

#[tokio::test]
async fn attestation_signed_by_another_root_fails_closed() {
    let harness = spawn(Behaviour::Stream(vec!["data: [DONE]\n\n"]), DEV_MEASUREMENT).await;
    // Point the proxy at a proxy policy with a different root.
    let other = SigningKey::from_bytes(&[0x77u8; 32]);
    let policy = crate::modes::dev::DevPolicy::new(
        &b64::encode_url(other.verifying_key().as_bytes()),
        DEV_MEASUREMENT,
    )
    .expect("policy");
    let proxy = Arc::new(AppState {
        core_url: harness.proxy.core_url.clone(),
        token: harness.proxy.token.clone(),
        models: harness.proxy.models.clone(),
        policy: Policy::boxed(Box::new(policy)),
        http: reqwest::Client::new(),
        logger: Arc::new(Logger::capture()),
    });
    let (address, _shutdown) = serve(proxy).await;
    let response = reqwest::Client::new()
        .post(format!("http://{address}/v1/chat/completions"))
        .body(chat_body(true))
        .send()
        .await
        .expect("request");
    assert_eq!(response.status(), StatusCode::BAD_GATEWAY);
}

#[tokio::test]
async fn missing_token_is_rejected_without_touching_the_core() {
    let harness = spawn(Behaviour::Stream(vec!["data: [DONE]\n\n"]), DEV_MEASUREMENT).await;
    let proxy = Arc::new(AppState {
        core_url: harness.proxy.core_url.clone(),
        token: None,
        models: harness.proxy.models.clone(),
        policy: Policy::boxed(Box::new(
            crate::modes::dev::DevPolicy::new(
                &b64::encode_url(
                    SigningKey::from_bytes(&[0x33u8; 32])
                        .verifying_key()
                        .as_bytes(),
                ),
                DEV_MEASUREMENT,
            )
            .expect("policy"),
        )),
        http: reqwest::Client::new(),
        logger: Arc::new(Logger::capture()),
    });
    let (address, _shutdown) = serve(proxy).await;
    let response = reqwest::Client::new()
        .post(format!("http://{address}/v1/chat/completions"))
        .body(chat_body(true))
        .send()
        .await
        .expect("request");
    assert_eq!(response.status(), StatusCode::UNAUTHORIZED);
    assert_eq!(harness.core.seen.lock().expect("seen").bodies.len(), 0);
}

#[tokio::test]
async fn bearer_token_overrides_the_environment_token() {
    let harness = spawn(Behaviour::Stream(vec!["data: [DONE]\n\n"]), DEV_MEASUREMENT).await;
    let (address, _shutdown) = serve(harness.proxy.clone()).await;
    let response = reqwest::Client::new()
        .post(format!("http://{address}/v1/chat/completions"))
        .header("authorization", "Bearer header.token")
        .body(chat_body(true))
        .send()
        .await
        .expect("request");
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(
        harness.core.seen.lock().expect("seen").tokens[0],
        "header.token"
    );
}

#[tokio::test]
async fn models_and_healthz_are_static() {
    let harness = spawn(Behaviour::Stream(vec!["data: [DONE]\n\n"]), DEV_MEASUREMENT).await;
    let (address, _shutdown) = serve(harness.proxy.clone()).await;
    let models: serde_json::Value = reqwest::get(format!("http://{address}/v1/models"))
        .await
        .expect("models")
        .json()
        .await
        .expect("json");
    assert_eq!(models["object"], "list");
    assert_eq!(models["data"][0]["id"], "confide-core-v1");

    let health: serde_json::Value = reqwest::get(format!("http://{address}/healthz"))
        .await
        .expect("health")
        .json()
        .await
        .expect("json");
    assert_eq!(health["status"], "ok");
    assert_eq!(health["mode"], MODE_DEV);
}

#[tokio::test]
async fn non_json_body_is_rejected() {
    let harness = spawn(Behaviour::Stream(vec!["data: [DONE]\n\n"]), DEV_MEASUREMENT).await;
    let (address, _shutdown) = serve(harness.proxy.clone()).await;
    let response = reqwest::Client::new()
        .post(format!("http://{address}/v1/chat/completions"))
        .body("not json")
        .send()
        .await
        .expect("request");
    assert_eq!(response.status(), StatusCode::BAD_REQUEST);
}

#[tokio::test]
async fn a_core_that_is_down_is_a_gateway_error() {
    let policy = Policy::boxed(Box::new(
        crate::modes::dev::DevPolicy::new(
            &b64::encode_url(
                SigningKey::from_bytes(&[0x33u8; 32])
                    .verifying_key()
                    .as_bytes(),
            ),
            DEV_MEASUREMENT,
        )
        .expect("policy"),
    ));
    let proxy = Arc::new(AppState {
        core_url: "http://127.0.0.1:1".to_string(),
        token: Some(zeroize::Zeroizing::new("token".to_string())),
        models: Vec::new(),
        policy,
        http: reqwest::Client::new(),
        logger: Arc::new(Logger::capture()),
    });
    let (address, _shutdown) = serve(proxy).await;
    let response = reqwest::Client::new()
        .post(format!("http://{address}/v1/chat/completions"))
        .body(chat_body(true))
        .send()
        .await
        .expect("request");
    assert_eq!(response.status(), StatusCode::BAD_GATEWAY);
}

#[tokio::test]
async fn attestation_bindings_are_enforced() {
    // A policy that rejects the response mode must fail before sealing.
    let harness = spawn(Behaviour::Stream(vec!["data: [DONE]\n\n"]), DEV_MEASUREMENT).await;
    let _ = harness;
    let response = AttestationResponse::parse(
        br#"{"version":1,"mode":"nitro","session_id":"AAECAwQFBgcICQoLDA0ODw","session_public_key":"AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8","attestation_document":"","expires_at":9999999999}"#,
    )
    .expect("attestation");
    let bindings = Bindings {
        session_id: vec![0u8; SESSION_ID_LEN],
        session_public_key: vec![0u8; X25519_KEY_LEN],
        document: Vec::new(),
        expires_at: 9_999_999_999,
    };
    let policy = crate::modes::dev::DevPolicy::new(
        &b64::encode_url(
            SigningKey::from_bytes(&[0x33u8; 32])
                .verifying_key()
                .as_bytes(),
        ),
        DEV_MEASUREMENT,
    )
    .expect("policy");
    let expectation = Expectation {
        nonce: &[0u8; NONCE_LEN],
        nonce_b64: "AA",
        session_id: &bindings.session_id,
        session_id_b64: "AA",
        session_public_key: &bindings.session_public_key,
        session_public_key_b64: "AA",
    };
    let wrapped = Policy::boxed(Box::new(policy));
    assert!(wrapped
        .verify(&expectation, &response, &bindings, 0)
        .is_err());
}

#[test]
fn dev_policy_requires_a_root() {
    assert!(crate::modes::dev::DevPolicy::new("", DEV_MEASUREMENT).is_err());
    assert!(crate::modes::dev::DevPolicy::new("not-base64!", DEV_MEASUREMENT).is_err());
}

#[test]
fn sealed_error_mapping_is_bounded() {
    let mapped = crate::error::ProxyError::from_sealed("unauthorized", 999);
    assert_eq!(mapped.status, StatusCode::BAD_GATEWAY);
    let mapped = crate::error::ProxyError::from_sealed("replayed", 409);
    assert_eq!(mapped.status, StatusCode::CONFLICT);
    let mapped = crate::error::ProxyError::from_sealed("overloaded", 503);
    assert_eq!(mapped.status, StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(mapped.code, "overloaded");
}

#[tokio::test]
async fn overloaded_maps_to_a_503_openai_error() {
    // The core refused a session at its marker capacity. The caller must see a
    // 503 with its own machine code, not an upstream-error rewrite, and the
    // body must keep the OpenAI error shape.
    let mapped = crate::error::ProxyError::from_sealed("overloaded", 503);
    let response = mapped.into_response();
    assert_eq!(response.status(), StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(
        response.headers()[axum::http::header::CONTENT_TYPE],
        "application/json"
    );
    let body = axum::body::to_bytes(response.into_body(), 4096)
        .await
        .expect("body");
    let parsed: serde_json::Value = serde_json::from_slice(&body).expect("json");
    assert_eq!(parsed["error"]["code"], "overloaded");
    assert_eq!(
        parsed["error"]["message"],
        "the Cottage core is at its session limit"
    );
    assert_eq!(parsed["error"]["type"], "confide_proxy_error");
}

#[test]
fn a_client_side_second_seal_maps_to_conflict() {
    // The client half of the single-use session rule fails the same way the
    // core half does.
    let mapped = crate::error::ProxyError::from_protocol(&cottage_protocol::Error::SessionUsed);
    assert_eq!(mapped.status, StatusCode::CONFLICT);
    assert_eq!(mapped.code, "invalid_request_error");
}

/// Send a raw HTTP/1.1 request so the test controls `Host` and `Origin`.
async fn raw_request(address: SocketAddr, request: &str) -> String {
    use tokio::io::{AsyncReadExt as _, AsyncWriteExt as _};

    let mut stream = tokio::net::TcpStream::connect(address)
        .await
        .expect("connect");
    stream.write_all(request.as_bytes()).await.expect("write");
    let mut response = Vec::new();
    let _ = tokio::time::timeout(
        std::time::Duration::from_secs(5),
        stream.read_to_end(&mut response),
    )
    .await;
    String::from_utf8_lossy(&response).into_owned()
}

#[tokio::test]
async fn a_rebound_host_is_rejected_on_every_route() {
    let harness = spawn(Behaviour::Stream(vec!["data: [DONE]\n\n"]), DEV_MEASUREMENT).await;
    let (address, _shutdown) = serve(harness.proxy.clone()).await;

    for path in ["/v1/chat/completions", "/v1/models", "/healthz"] {
        let response = raw_request(
            address,
            &format!(
                "POST {path} HTTP/1.1\r\nHost: evil.example\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
            ),
        )
        .await;
        assert!(
            response.starts_with("HTTP/1.1 403"),
            "{} answered {response}",
            path
        );
        assert!(response.contains("\"code\":\"forbidden\""), "{response}");
    }
    assert_eq!(harness.core.seen.lock().expect("seen").bodies.len(), 0);
}

#[tokio::test]
async fn a_cross_site_origin_is_rejected() {
    let harness = spawn(Behaviour::Stream(vec!["data: [DONE]\n\n"]), DEV_MEASUREMENT).await;
    let (address, _shutdown) = serve(harness.proxy.clone()).await;

    for origin in [
        "http://evil.example",
        "https://127.0.0.1:8787",
        "null",
        "tauri://localhost",
        "http://tauri.localhost",
        "https://localhost",
        "http://localhost.:8787",
    ] {
        let response = raw_request(
            address,
            &format!(
                "GET /healthz HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nOrigin: {origin}\r\nConnection: close\r\n\r\n",
                address.port()
            ),
        )
        .await;
        assert!(
            response.starts_with("HTTP/1.1 403"),
            "origin {origin} answered {response}"
        );
    }
}

#[tokio::test]
async fn a_trailing_dot_host_is_refused() {
    let harness = spawn(Behaviour::Stream(vec!["data: [DONE]\n\n"]), DEV_MEASUREMENT).await;
    let (address, _shutdown) = serve(harness.proxy.clone()).await;
    let response = raw_request(
        address,
        &format!(
            "GET /healthz HTTP/1.1\r\nHost: localhost.:{}\r\nConnection: close\r\n\r\n",
            address.port()
        ),
    )
    .await;
    assert!(response.starts_with("HTTP/1.1 403"), "{response}");
}

#[tokio::test]
async fn a_loopback_origin_is_accepted() {
    let harness = spawn(Behaviour::Stream(vec!["data: [DONE]\n\n"]), DEV_MEASUREMENT).await;
    let (address, _shutdown) = serve(harness.proxy.clone()).await;

    for host in [
        format!("127.0.0.1:{}", address.port()),
        format!("localhost:{}", address.port()),
        format!("[::1]:{}", address.port()),
    ] {
        let response = raw_request(
            address,
            &format!(
                "GET /healthz HTTP/1.1\r\nHost: {host}\r\nOrigin: http://{host}\r\nConnection: close\r\n\r\n"
            ),
        )
        .await;
        assert!(response.starts_with("HTTP/1.1 200"), "{host}: {response}");
    }
}

#[tokio::test]
async fn an_oversized_body_is_an_openai_error() {
    let harness = spawn(Behaviour::Json("{\"ok\":true}"), DEV_MEASUREMENT).await;
    let (address, _shutdown) = serve(harness.proxy.clone()).await;
    let client = reqwest::Client::new();
    let url = format!("http://{address}/v1/chat/completions");

    let over = vec![b'a'; crate::config::MAX_REQUEST_BODY + 1];
    let response = client.post(&url).body(over).send().await.expect("request");
    assert_eq!(response.status(), StatusCode::PAYLOAD_TOO_LARGE);
    let body = response.text().await.expect("body");
    assert!(body.contains("\"code\":\"payload_too_large\""), "{body}");

    // Just under the limit the proxy reads the body; the fake core answers.
    let mut near = serde_json::to_vec(&serde_json::json!({
        "model": "confide-core-v1",
        "stream": false,
        "pad": "",
    }))
    .expect("body");
    let pad = crate::config::MAX_REQUEST_BODY - near.len();
    near.splice(
        near.len() - 2..near.len() - 2,
        std::iter::repeat_n(b'a', pad),
    );
    assert_eq!(near.len(), crate::config::MAX_REQUEST_BODY);
    let response = client.post(&url).body(near).send().await.expect("request");
    assert_ne!(response.status(), StatusCode::PAYLOAD_TOO_LARGE);
}

#[tokio::test]
async fn active_routes_reach_their_own_core_path_with_their_route_in_the_envelope() {
    let wav = b"RIFF\x24\x00\x00\x00WAVEfmt \x10\x00\x00\x00\x01\x00\x01\x00\x44\xac\x00\x00\x88\x58\x01\x00\x02\x00\x10\x00data\x00\x00\x00\x00".to_vec();
    let harness = spawn(
        Behaviour::Response {
            status: 200,
            headers: vec![("content-type", "audio/wav")],
            body: wav.clone(),
        },
        DEV_MEASUREMENT,
    )
    .await;
    let (address, _shutdown) = serve(harness.proxy.clone()).await;
    let client = reqwest::Client::new();

    let speech_body = serde_json::to_vec(&serde_json::json!({
        "model": "voxtral-tts",
        "input": "hello",
    }))
    .expect("body");
    let response = client
        .post(format!("http://{address}/v1/audio/speech"))
        .body(speech_body.clone())
        .send()
        .await
        .expect("request");
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(
        response
            .headers()
            .get("content-type")
            .and_then(|value| value.to_str().ok()),
        Some("audio/wav")
    );
    assert_eq!(
        response.bytes().await.expect("body").as_ref(),
        wav.as_slice()
    );
    {
        let seen = harness.core.seen.lock().expect("seen");
        assert_eq!(seen.paths, vec!["/v1/audio/speech"]);
        assert_eq!(seen.routes, vec!["speech"]);
        assert_eq!(seen.bodies[0], speech_body);
    }
}

#[tokio::test]
async fn post_models_catalog_is_sealed_and_streams_the_core_answer() {
    let catalog = r#"{"object":"list","data":[{"id":"confide-core-v1","object":"model"},{"id":"voxtral-tts","object":"model"}]}"#;
    let harness = spawn(Behaviour::Json(catalog), DEV_MEASUREMENT).await;
    let (address, _shutdown) = serve(harness.proxy.clone()).await;
    let response = reqwest::Client::new()
        .post(format!("http://{address}/v1/models"))
        .body("{\"stream\":true}")
        .send()
        .await
        .expect("request");
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(
        response
            .headers()
            .get("content-type")
            .and_then(|value| value.to_str().ok()),
        Some("application/json")
    );
    assert!(response.headers().get("x-accel-buffering").is_none());
    assert_eq!(response.text().await.expect("body"), catalog);
    let seen = harness.core.seen.lock().expect("seen");
    assert_eq!(seen.paths, vec!["/v1/models"]);
    assert_eq!(seen.routes, vec!["models"]);
    drop(seen);
    let lines = harness.proxy.logger.captured();
    assert!(lines.iter().any(|line| line.contains("route=models")
        && line.contains("outcome=ok")
        && line.contains("status=200")
        && line.contains("stream=false")));
}

#[tokio::test]
async fn upstream_error_status_headers_and_body_pass_through() {
    let error_body =
        r#"{"error":{"message":"slow down","type":"rate_limit_error","code":"rate_limit"}}"#;
    let harness = spawn(
        Behaviour::Response {
            status: 429,
            headers: vec![
                ("content-type", "application/json"),
                ("retry-after", "7"),
                ("x-tinfoil-usage-metrics", "prompt_tokens=3"),
            ],
            body: error_body.as_bytes().to_vec(),
        },
        DEV_MEASUREMENT,
    )
    .await;
    let (address, _shutdown) = serve(harness.proxy.clone()).await;
    let response = reqwest::Client::new()
        .post(format!("http://{address}/v1/chat/completions"))
        .body(chat_body(false))
        .send()
        .await
        .expect("request");
    assert_eq!(response.status(), StatusCode::TOO_MANY_REQUESTS);
    assert_eq!(
        response
            .headers()
            .get("content-type")
            .and_then(|value| value.to_str().ok()),
        Some("application/json")
    );
    assert_eq!(
        response
            .headers()
            .get("retry-after")
            .and_then(|value| value.to_str().ok()),
        Some("7")
    );
    assert_eq!(
        response
            .headers()
            .get("x-tinfoil-usage-metrics")
            .and_then(|value| value.to_str().ok()),
        Some("prompt_tokens=3")
    );
    assert_eq!(
        response
            .headers()
            .get("cache-control")
            .and_then(|value| value.to_str().ok()),
        Some("no-store")
    );
    assert_eq!(response.text().await.expect("body"), error_body);
    let lines = harness.proxy.logger.captured();
    assert!(lines.iter().any(|line| line.contains("route=chat")
        && line.contains("outcome=ok")
        && line.contains("status=429")
        && !line.contains(error_body)));
}

#[tokio::test]
async fn content_type_falls_back_by_route_when_the_head_omits_it() {
    let cases = [
        (
            "/v1/chat/completions",
            chat_body(true),
            "text/event-stream",
            true,
        ),
        (
            "/v1/chat/completions",
            chat_body(false),
            "application/json",
            false,
        ),
        ("/v1/models", br#"{}"#.to_vec(), "application/json", false),
        (
            "/v1/audio/speech",
            br#"{"model":"voxtral-tts","input":"hi"}"#.to_vec(),
            "audio/wav",
            false,
        ),
    ];
    for (path, body, expected_type, expect_sse) in cases {
        let harness = spawn(
            Behaviour::Response {
                status: 200,
                headers: Vec::new(),
                body: b"body".to_vec(),
            },
            DEV_MEASUREMENT,
        )
        .await;
        let (address, _shutdown) = serve(harness.proxy.clone()).await;
        let response = reqwest::Client::new()
            .post(format!("http://{address}{path}"))
            .body(body)
            .send()
            .await
            .expect("request");
        assert_eq!(response.status(), StatusCode::OK, "{path}");
        assert_eq!(
            response
                .headers()
                .get("content-type")
                .and_then(|value| value.to_str().ok()),
            Some(expected_type),
            "{path}"
        );
        assert_eq!(
            response.headers().get("x-accel-buffering").is_some(),
            expect_sse,
            "{path}"
        );
        assert_eq!(response.text().await.expect("body"), "body", "{path}");
    }
}

#[tokio::test]
async fn response_head_content_type_and_usage_headers_are_copied() {
    let harness = spawn(
        Behaviour::Response {
            status: 200,
            headers: vec![
                ("content-type", "application/json; charset=utf-8"),
                (
                    "x-tinfoil-usage-metrics",
                    "prompt_tokens=5,completion_tokens=2",
                ),
            ],
            body: b"{}".to_vec(),
        },
        DEV_MEASUREMENT,
    )
    .await;
    let (address, _shutdown) = serve(harness.proxy.clone()).await;
    let response = reqwest::Client::new()
        .post(format!("http://{address}/v1/audio/speech"))
        .body(r#"{"model":"voxtral-tts","input":"hi"}"#)
        .send()
        .await
        .expect("request");
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(
        response
            .headers()
            .get("content-type")
            .and_then(|value| value.to_str().ok()),
        Some("application/json; charset=utf-8")
    );
    assert_eq!(
        response
            .headers()
            .get("x-tinfoil-usage-metrics")
            .and_then(|value| value.to_str().ok()),
        Some("prompt_tokens=5,completion_tokens=2")
    );
    assert_eq!(response.text().await.expect("body"), "{}");
}

#[tokio::test]
async fn empty_body_sends_only_the_head_frame() {
    let harness = spawn(
        Behaviour::Response {
            status: 204,
            headers: vec![("content-type", "application/json")],
            body: Vec::new(),
        },
        DEV_MEASUREMENT,
    )
    .await;
    let (address, _shutdown) = serve(harness.proxy.clone()).await;
    let response = reqwest::Client::new()
        .post(format!("http://{address}/v1/models"))
        .body("{}")
        .send()
        .await
        .expect("request");
    assert_eq!(response.status(), StatusCode::NO_CONTENT);
    assert!(response.bytes().await.expect("body").is_empty());
}

#[tokio::test]
async fn models_and_speech_have_separate_body_limits() {
    let client = reqwest::Client::new();
    let cases = [
        (
            "/v1/models",
            crate::config::MAX_MODELS_REQUEST_BODY,
            br#"{"pad":""}"#.to_vec(),
        ),
        (
            "/v1/audio/speech",
            crate::config::MAX_SPEECH_REQUEST_BODY,
            br#"{"input":""}"#.to_vec(),
        ),
    ];
    for (path, limit, template) in cases {
        let harness = spawn(Behaviour::Json("{}"), DEV_MEASUREMENT).await;
        let (address, _shutdown) = serve(harness.proxy.clone()).await;
        let url = format!("http://{address}{path}");

        let over = vec![b'a'; limit + 1];
        let response = client.post(&url).body(over).send().await.expect("request");
        assert_eq!(response.status(), StatusCode::PAYLOAD_TOO_LARGE, "{path}");
        assert_eq!(harness.core.seen.lock().expect("seen").bodies.len(), 0);

        let mut near = template;
        let pad = limit - near.len();
        near.splice(
            near.len() - 2..near.len() - 2,
            std::iter::repeat_n(b'a', pad),
        );
        assert_eq!(near.len(), limit);
        let response = client.post(&url).body(near).send().await.expect("request");
        assert_ne!(response.status(), StatusCode::PAYLOAD_TOO_LARGE, "{path}");
    }
}

#[tokio::test]
async fn non_object_bodies_are_rejected_on_every_route() {
    let harness = spawn(Behaviour::Json("{}"), DEV_MEASUREMENT).await;
    let (address, _shutdown) = serve(harness.proxy.clone()).await;
    let client = reqwest::Client::new();
    for path in ["/v1/chat/completions", "/v1/models", "/v1/audio/speech"] {
        for body in ["[]", "\"text\"", "not json"] {
            let response = client
                .post(format!("http://{address}{path}"))
                .body(body)
                .send()
                .await
                .expect("request");
            assert_eq!(response.status(), StatusCode::BAD_REQUEST, "{path} {body}");
        }
    }
    assert_eq!(harness.core.seen.lock().expect("seen").bodies.len(), 0);
    let lines = harness.proxy.logger.captured();
    assert!(lines
        .iter()
        .all(|line| line.contains("stage=request") && line.contains("route=")));
}

#[tokio::test]
async fn unknown_v1_paths_return_openai_json_404() {
    let harness = spawn(Behaviour::Json("{}"), DEV_MEASUREMENT).await;
    let (address, _shutdown) = serve(harness.proxy.clone()).await;
    let client = reqwest::Client::new();
    for path in ["/v1/responses", "/v1/audio/transcriptions", "/v1/unknown"] {
        let response = client
            .get(format!("http://{address}{path}"))
            .send()
            .await
            .expect("request");
        assert_eq!(response.status(), StatusCode::NOT_FOUND, "{path}");
        let body: serde_json::Value = response.json().await.expect("json");
        assert_eq!(body["error"]["code"], "not_found");
    }
}

#[tokio::test]
async fn stream_logs_identify_route_and_status_without_content() {
    let harness = spawn(
        Behaviour::Stream(vec!["data: {\"choices\":[]}\n\n", "data: [DONE]\n\n"]),
        DEV_MEASUREMENT,
    )
    .await;
    let (address, _shutdown) = serve(harness.proxy.clone()).await;
    let response = reqwest::Client::new()
        .post(format!("http://{address}/v1/chat/completions"))
        .body(chat_body(true))
        .send()
        .await
        .expect("request");
    assert!(response.text().await.expect("body").contains("[DONE]"));
    let lines = harness.proxy.logger.captured();
    assert!(lines.iter().any(|line| line.contains("route=chat")
        && line.contains("outcome=ok")
        && line.contains("status=200")
        && line.contains("stream=true")));
    for line in lines {
        assert!(!line.contains(CANARY_PROMPT));
        assert!(!line.contains("token.canary"));
        assert!(!line.contains("data:"));
    }
}

#[tokio::test]
async fn web_search_returns_plain_json_and_preserves_the_route_body() {
    let search_response = r#"{"version":1,"results":[{"title":"Example","url":"https://example.com/","snippet":"result-snippet-canary"}]}"#;
    let harness = spawn(
        Behaviour::Response {
            status: 200,
            headers: Vec::new(),
            body: search_response.as_bytes().to_vec(),
        },
        DEV_MEASUREMENT,
    )
    .await;
    let (address, _shutdown) = serve(harness.proxy.clone()).await;
    let request_body = br#"{"version":1,"query":"canary-web-query","limit":2}"#;

    let response = reqwest::Client::new()
        .post(format!("http://{address}/v1/tools/web/search"))
        .body(request_body.to_vec())
        .send()
        .await
        .expect("request");
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(
        response
            .headers()
            .get("content-type")
            .and_then(|value| value.to_str().ok()),
        Some("application/json")
    );
    assert_eq!(
        response
            .headers()
            .get("cache-control")
            .and_then(|value| value.to_str().ok()),
        Some("no-store")
    );
    assert!(
        response.headers().get("x-accel-buffering").is_none(),
        "web routes must not expose streaming headers"
    );
    assert_eq!(response.text().await.expect("body"), search_response);

    {
        let seen = harness.core.seen.lock().expect("seen");
        assert_eq!(seen.paths, vec!["/v1/tools/web/search"]);
        assert_eq!(seen.routes, vec!["web_search"]);
        assert_eq!(seen.bodies, vec![request_body.to_vec()]);
        assert_eq!(seen.tokens, vec!["token.canary"]);
    }
    let lines = harness.proxy.logger.captured();
    assert!(lines.iter().any(|line| line.contains("route=web_search")
        && line.contains("outcome=ok")
        && line.contains("status=200")
        && line.contains("stream=false")));
    for line in lines {
        assert!(!line.contains("canary-web-query"), "query leaked: {line}");
        assert!(
            !line.contains("result-snippet-canary"),
            "response leaked: {line}"
        );
        assert!(!line.contains("token.canary"), "token leaked: {line}");
    }
}

#[tokio::test]
async fn web_open_joins_multiple_frames_and_returns_plain_json() {
    let content = "page-content-canary-".repeat(2_000);
    let open_response = serde_json::to_vec(&serde_json::json!({
        "version": 1,
        "url": "https://example.com/canary-open-url",
        "content": content,
        "truncated": false,
    }))
    .expect("open response");
    assert!(open_response.len() > 32 * 1024);
    let chunks: Vec<Vec<u8>> = open_response
        .chunks(16 * 1024)
        .map(|chunk| chunk.to_vec())
        .collect();
    assert!(chunks.len() > 1);
    let harness = spawn(Behaviour::JsonChunks(chunks), DEV_MEASUREMENT).await;
    let (address, _shutdown) = serve(harness.proxy.clone()).await;
    let request_body = br#"{"version":1,"url":"https://example.com/canary-open-url"}"#;

    let response = reqwest::Client::new()
        .post(format!("http://{address}/v1/tools/web/open"))
        .body(request_body.to_vec())
        .send()
        .await
        .expect("request");
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(
        response
            .headers()
            .get("content-type")
            .and_then(|value| value.to_str().ok()),
        Some("application/json")
    );
    assert!(response.headers().get("x-accel-buffering").is_none());
    assert_eq!(
        response.bytes().await.expect("body").as_ref(),
        open_response
    );

    let seen = harness.core.seen.lock().expect("seen");
    assert_eq!(seen.paths, vec!["/v1/tools/web/open"]);
    assert_eq!(seen.routes, vec!["web_open"]);
    assert_eq!(seen.bodies, vec![request_body.to_vec()]);
    drop(seen);
    let lines = harness.proxy.logger.captured();
    assert!(lines
        .iter()
        .any(|line| line.contains("route=web_open") && line.contains("outcome=ok")));
    for line in lines {
        assert!(!line.contains("canary-open-url"), "url leaked: {line}");
        assert!(
            !line.contains("page-content-canary"),
            "content leaked: {line}"
        );
        assert!(!line.contains("token.canary"), "token leaked: {line}");
    }
}

fn web_response_payload(total_len: usize) -> Vec<u8> {
    let prefix = br#"{"data":""#;
    let suffix = br#""}"#;
    let mut payload = Vec::with_capacity(total_len);
    payload.extend_from_slice(prefix);
    payload.extend(std::iter::repeat_n(
        b'a',
        total_len - prefix.len() - suffix.len(),
    ));
    payload.extend_from_slice(suffix);
    assert_eq!(payload.len(), total_len);
    payload
}

fn frame_chunks(bytes: &[u8]) -> Vec<Vec<u8>> {
    bytes
        .chunks(cottage_protocol::MAX_FRAME_PLAINTEXT)
        .map(|chunk| chunk.to_vec())
        .collect()
}

#[tokio::test]
async fn web_response_collection_accepts_the_exact_cap_and_rejects_over_it() {
    let client = reqwest::Client::new();
    for path in ["/v1/tools/web/search", "/v1/tools/web/open"] {
        let exact = web_response_payload(crate::config::MAX_WEB_RESPONSE_BODY);
        let harness = spawn(Behaviour::JsonChunks(frame_chunks(&exact)), DEV_MEASUREMENT).await;
        let (address, _shutdown) = serve(harness.proxy.clone()).await;
        let request_body = if path.ends_with("search") {
            br#"{"version":1,"query":"ok"}"#.to_vec()
        } else {
            br#"{"version":1,"url":"https://example.com/"}"#.to_vec()
        };
        let response = client
            .post(format!("http://{address}{path}"))
            .body(request_body.clone())
            .send()
            .await
            .expect("request");
        assert_eq!(response.status(), StatusCode::OK, "{path}");
        assert_eq!(
            response.bytes().await.expect("body").as_ref(),
            exact.as_slice(),
            "{path}"
        );

        let over = web_response_payload(crate::config::MAX_WEB_RESPONSE_BODY + 1);
        let harness = spawn(Behaviour::JsonChunks(frame_chunks(&over)), DEV_MEASUREMENT).await;
        let (address, _shutdown) = serve(harness.proxy.clone()).await;
        let response = client
            .post(format!("http://{address}{path}"))
            .body(request_body)
            .send()
            .await
            .expect("request");
        assert_eq!(response.status(), StatusCode::PAYLOAD_TOO_LARGE, "{path}");
        let body: serde_json::Value = response.json().await.expect("error body");
        assert_eq!(body["error"]["code"], "payload_too_large", "{path}");
        let lines = harness.proxy.logger.captured();
        assert!(lines.iter().any(
            |line| line.contains("stage=collect") && line.contains("outcome=payload_too_large")
        ));
        for line in lines {
            assert!(!line.contains("aaaa"), "body leaked: {line}");
        }
    }
}

#[tokio::test]
async fn web_request_body_caps_are_enforced_per_route() {
    let client = reqwest::Client::new();
    let cases = [
        (
            "/v1/tools/web/search",
            crate::config::MAX_WEB_SEARCH_REQUEST_BODY,
            br#"{"version":1,"query":""}"#.to_vec(),
        ),
        (
            "/v1/tools/web/open",
            crate::config::MAX_WEB_OPEN_REQUEST_BODY,
            br#"{"version":1,"url":""}"#.to_vec(),
        ),
    ];
    for (path, limit, template) in cases {
        let harness = spawn(Behaviour::Json("{}"), DEV_MEASUREMENT).await;
        let (address, _shutdown) = serve(harness.proxy.clone()).await;
        let url = format!("http://{address}{path}");

        let over = vec![b'a'; limit + 1];
        let response = client.post(&url).body(over).send().await.expect("request");
        assert_eq!(response.status(), StatusCode::PAYLOAD_TOO_LARGE, "{path}");
        assert_eq!(harness.core.seen.lock().expect("seen").bodies.len(), 0);

        let mut near = template;
        let pad = limit - near.len();
        near.splice(
            near.len() - 2..near.len() - 2,
            std::iter::repeat_n(b'a', pad),
        );
        assert_eq!(near.len(), limit);
        let response = client
            .post(&url)
            .body(near.clone())
            .send()
            .await
            .expect("request");
        assert_eq!(response.status(), StatusCode::OK, "{path}");
        let seen = harness.core.seen.lock().expect("seen");
        assert_eq!(seen.bodies, vec![near], "{path}");
    }
}

#[tokio::test]
async fn web_routes_reject_bad_json_requests_without_touching_the_core() {
    let harness = spawn(Behaviour::Json("{}"), DEV_MEASUREMENT).await;
    let (address, _shutdown) = serve(harness.proxy.clone()).await;
    let client = reqwest::Client::new();
    for path in ["/v1/tools/web/search", "/v1/tools/web/open"] {
        for body in ["[]", "\"text\"", "not json", ""] {
            let response = client
                .post(format!("http://{address}{path}"))
                .body(body)
                .send()
                .await
                .expect("request");
            assert_eq!(response.status(), StatusCode::BAD_REQUEST, "{path} {body}");
        }
    }
    assert_eq!(harness.core.seen.lock().expect("seen").bodies.len(), 0);
    let lines = harness.proxy.logger.captured();
    assert!(lines
        .iter()
        .all(|line| line.contains("stage=request") && line.contains("route=")));
}

#[tokio::test]
async fn web_routes_reject_invalid_core_json() {
    for body in [b"not json".to_vec(), b"[]".to_vec(), Vec::new()] {
        let harness = spawn(Behaviour::JsonChunks(vec![body]), DEV_MEASUREMENT).await;
        let (address, _shutdown) = serve(harness.proxy.clone()).await;
        let response = reqwest::Client::new()
            .post(format!("http://{address}/v1/tools/web/search"))
            .body(r#"{"version":1,"query":"canary-query"}"#)
            .send()
            .await
            .expect("request");
        assert_eq!(response.status(), StatusCode::BAD_GATEWAY);
        let error: serde_json::Value = response.json().await.expect("error body");
        assert_eq!(error["error"]["code"], "sealed_stream_failed");
        assert_eq!(error["error"]["type"], "confide_proxy_error");
        let lines = harness.proxy.logger.captured();
        assert!(lines.iter().any(|line| line.contains("stage=web_body")));
        for line in lines {
            assert!(!line.contains("canary-query"), "query leaked: {line}");
            assert!(!line.contains("not json"), "body leaked: {line}");
        }
    }
}

#[tokio::test]
async fn web_routes_map_sealed_errors_to_fixed_proxy_errors() {
    let cases = [
        (
            "web_unavailable",
            503,
            "web_unavailable",
            Some("web search is unavailable"),
        ),
        (
            "bad_request",
            400,
            "invalid_request_error",
            Some("the Cottage core rejected the request"),
        ),
        (
            "payload_too_large",
            413,
            "request_too_large",
            Some("the request is too large"),
        ),
        ("overloaded", 503, "overloaded", None),
        ("upstream_unavailable", 502, "upstream_error", None),
        ("upstream_error", 502, "upstream_error", None),
        (
            "unauthorized",
            401,
            "invalid_api_key",
            Some("the entitlement token was rejected"),
        ),
        (
            "replayed",
            409,
            "invalid_request_error",
            Some("the request was already processed"),
        ),
    ];
    for (code, status, expected_code, expected_message) in cases {
        let provider_detail = format!("provider-detail-canary-{code}");
        let harness = spawn(
            Behaviour::Sealed(SealedError::new(code, &provider_detail, status)),
            DEV_MEASUREMENT,
        )
        .await;
        let (address, _shutdown) = serve(harness.proxy.clone()).await;
        let response = reqwest::Client::new()
            .post(format!("http://{address}/v1/tools/web/search"))
            .body(r#"{"version":1,"query":"sealed-query-canary"}"#)
            .send()
            .await
            .expect("request");
        assert_eq!(response.status(), status, "{code}");
        let body: serde_json::Value = response.json().await.expect("error body");
        assert_eq!(body["error"]["type"], "confide_proxy_error", "{code}");
        assert_eq!(body["error"]["code"], expected_code, "{code}");
        if let Some(message) = expected_message {
            assert_eq!(body["error"]["message"], message, "{code}");
        }
        let rendered = body.to_string();
        assert!(!rendered.contains(&provider_detail), "{code}");
        assert!(!rendered.contains("sealed-query-canary"), "{code}");
        let lines = harness.proxy.logger.captured();
        for line in lines {
            assert!(!line.contains(&provider_detail), "{code}: {line}");
            assert!(!line.contains("sealed-query-canary"), "{code}: {line}");
            assert!(!line.contains("token.canary"), "{code}: {line}");
        }
    }
}

#[tokio::test]
async fn web_routes_enforce_the_loopback_guard() {
    let harness = spawn(Behaviour::Json("{}"), DEV_MEASUREMENT).await;
    let (address, _shutdown) = serve(harness.proxy.clone()).await;
    for path in ["/v1/tools/web/search", "/v1/tools/web/open"] {
        let rebound = raw_request(
            address,
            &format!(
                "POST {path} HTTP/1.1\r\nHost: evil.example\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
            ),
        )
        .await;
        assert!(
            rebound.starts_with("HTTP/1.1 403") && rebound.contains("\"code\":\"forbidden\""),
            "{path}: {rebound}"
        );
        let cross_site = raw_request(
            address,
            &format!(
                "POST {path} HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nOrigin: http://evil.example\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
                address.port()
            ),
        )
        .await;
        assert!(
            cross_site.starts_with("HTTP/1.1 403") && cross_site.contains("\"code\":\"forbidden\""),
            "{path}: {cross_site}"
        );
    }
    assert_eq!(harness.core.seen.lock().expect("seen").bodies.len(), 0);
}

#[test]
fn web_unavailable_sealed_error_maps_to_503() {
    let mapped = crate::error::ProxyError::from_sealed("web_unavailable", 503);
    assert_eq!(mapped.status, StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(mapped.code, "web_unavailable");
    assert_eq!(mapped.message, "web search is unavailable");
}
