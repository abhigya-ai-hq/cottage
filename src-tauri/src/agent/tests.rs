//! Runtime tests over a fake transport and a fake interface. No network, no
//! enclave, no Tauri window.

use std::collections::VecDeque;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

use async_trait::async_trait;
use bytes::Bytes;
use futures_util::stream::{self, BoxStream};
use futures_util::StreamExt;
use pi_ai::openai::{HttpRequest, HttpResponse, HttpTransport};
use pi_ai::ThinkingLevel;
use pi_coding_agent::agent_session::{PromptOptions, PromptOutcome, StreamingBehavior};
use pi_coding_agent::extensions::{DialogOptions, ExtensionUi, InputSource};
use serde_json::json;
use tokio_util::sync::CancellationToken;

use crate::agent::device::{DeviceInvokeError, DeviceInvoker, DeviceToolSet, DeviceToolSpec};
use crate::agent::error;
use crate::agent::events::{AgentEventPayload, RecordingEmitter};
use crate::agent::grants::DeviceGrants;
use crate::agent::provider::{
    registry_for, AttestedPost, AttestedReply, CottageTransport, ModelSelection, SessionKeys,
    TokenSource, CONFIDE_MODEL_ID,
};
use crate::agent::runtime::{create_session, SessionEntry, SessionInputs};
use crate::connectors::connector::{Connector, ConnectorFuture, ConnectorRegistry};
use crate::connectors::types::{ActionEffect, ConnectorAction, ConnectorError, ExecCtx};

/// What the fake transport answers with on the next request.
pub(crate) enum Reply {
    Sse(String),
    /// Never answers, so a cancel is the only way the run can end.
    Stall,
}

struct FakeTransport {
    replies: Mutex<VecDeque<Reply>>,
    /// Every request the session sent, in order, so a test can read the body and
    /// the headers Pi built without a network.
    requests: Mutex<Vec<HttpRequest>>,
}

impl FakeTransport {
    fn new(replies: Vec<Reply>) -> Arc<Self> {
        Arc::new(Self {
            replies: Mutex::new(replies.into()),
            requests: Mutex::new(Vec::new()),
        })
    }

    /// The requests sent so far, oldest first.
    fn requests(&self) -> Vec<HttpRequest> {
        self.requests
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .clone()
    }
}

#[async_trait]
impl HttpTransport for FakeTransport {
    async fn post(
        &self,
        request: HttpRequest,
        cancel: CancellationToken,
    ) -> Result<HttpResponse, String> {
        self.requests
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .push(request);
        let reply = self
            .replies
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .pop_front();
        match reply.unwrap_or_else(|| Reply::Sse(text_reply(&["done"]))) {
            Reply::Sse(body) => {
                let chunks: Vec<Result<Bytes, String>> = body
                    .as_bytes()
                    .chunks(17)
                    .map(|chunk| Ok(Bytes::copy_from_slice(chunk)))
                    .collect();
                let body: BoxStream<'static, Result<Bytes, String>> = stream::iter(chunks).boxed();
                Ok(HttpResponse {
                    status: 200,
                    headers: vec![("content-type".to_string(), "text/event-stream".to_string())],
                    body,
                })
            }
            Reply::Stall => {
                cancel.cancelled().await;
                Err("the test transport was cancelled".to_string())
            }
        }
    }
}

/// A proxy that refuses every request as too many, counting what reached it.
///
/// It sits behind the real [`CottageTransport`], so a session built over it
/// exercises the transport's one retry and any retry Pi adds above it.
pub(crate) struct BusyProxy {
    calls: AtomicUsize,
}

impl BusyProxy {
    fn new() -> Arc<Self> {
        Arc::new(Self {
            calls: AtomicUsize::new(0),
        })
    }

    /// How many POSTs the proxy answered.
    pub(crate) fn calls(&self) -> usize {
        self.calls.load(Ordering::SeqCst)
    }
}

#[async_trait]
impl AttestedPost for BusyProxy {
    async fn post(
        &self,
        _url: String,
        _headers: Vec<(String, String)>,
        _body: Vec<u8>,
        _cancel: CancellationToken,
    ) -> Result<AttestedReply, String> {
        self.calls.fetch_add(1, Ordering::SeqCst);
        Ok(AttestedReply {
            status: 429,
            // No wait, so the transport's retry is immediate: the count, not
            // the clock, is what the test reads.
            headers: vec![("retry-after".to_string(), "0".to_string())],
            body: stream::iter(Vec::<Result<Bytes, String>>::new()).boxed(),
        })
    }
}

struct StaticToken;

#[async_trait]
impl TokenSource for StaticToken {
    async fn bearer(&self) -> Option<String> {
        Some("test-token".to_string())
    }
}

pub(crate) struct TestUi {
    answer: AtomicBool,
    asked: AtomicBool,
    notices: Mutex<Vec<(String, pi_coding_agent::extensions::NotifyLevel)>>,
}

impl TestUi {
    fn new(answer: bool) -> Arc<Self> {
        Arc::new(Self {
            answer: AtomicBool::new(answer),
            asked: AtomicBool::new(false),
            notices: Mutex::new(Vec::new()),
        })
    }

    pub(crate) fn notices(&self) -> Vec<(String, pi_coding_agent::extensions::NotifyLevel)> {
        self.notices
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .clone()
    }
}

#[async_trait]
impl ExtensionUi for TestUi {
    fn has_ui(&self) -> bool {
        true
    }

    fn notify(&self, message: &str, level: pi_coding_agent::extensions::NotifyLevel) {
        self.notices
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .push((message.to_string(), level));
    }

    async fn confirm(&self, _title: &str, _message: &str, _dialog: &DialogOptions) -> bool {
        self.asked.store(true, Ordering::SeqCst);
        self.answer.load(Ordering::SeqCst)
    }
}

pub(crate) struct Harness {
    pub(crate) entry: Arc<SessionEntry>,
    pub(crate) recorder: Arc<RecordingEmitter>,
    pub(crate) ui: Arc<TestUi>,
    pub(crate) workspace: PathBuf,
    /// Every request the session sent, so a test can read the body and headers.
    pub(crate) transport: Arc<FakeTransport>,
    _workspace_dir: Option<tempfile::TempDir>,
    _output_dir: tempfile::TempDir,
}

/// A device invoker that records each call and answers with one queued reply.
pub(crate) struct FakeDeviceInvoker {
    reply: Mutex<Option<Result<serde_json::Value, DeviceInvokeError>>>,
    calls: Mutex<Vec<(String, serde_json::Value)>>,
}

impl FakeDeviceInvoker {
    pub(crate) fn new(
        reply: Result<serde_json::Value, DeviceInvokeError>,
    ) -> Arc<FakeDeviceInvoker> {
        Arc::new(Self {
            reply: Mutex::new(Some(reply)),
            calls: Mutex::new(Vec::new()),
        })
    }

    pub(crate) fn calls(&self) -> Vec<(String, serde_json::Value)> {
        self.calls
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .clone()
    }
}

#[async_trait]
impl DeviceInvoker for FakeDeviceInvoker {
    async fn invoke(
        &self,
        action: &str,
        args: serde_json::Value,
    ) -> Result<serde_json::Value, DeviceInvokeError> {
        self.calls
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .push((action.to_string(), args));
        self.reply
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .clone()
            .unwrap_or(Ok(serde_json::json!({})))
    }
}

pub(crate) async fn harness(replies: Vec<Reply>, consent: bool, allow: bool) -> Harness {
    harness_with_tools(replies, consent, allow, None, None, None).await
}

pub(crate) async fn harness_with_device_tools(
    replies: Vec<Reply>,
    consent: bool,
    allow: bool,
    device_tools: Option<Arc<DeviceToolSet>>,
) -> Harness {
    harness_with_tools(replies, consent, allow, device_tools, None, None).await
}

pub(crate) async fn harness_with_connectors(
    replies: Vec<Reply>,
    consent: bool,
    allow: bool,
    connectors: ConnectorRegistry,
) -> Harness {
    harness_with_tools(replies, consent, allow, None, Some(connectors), None).await
}

/// A session started with the appended prompt a start would compose.
pub(crate) async fn harness_with_instructions(instructions: Option<String>) -> Harness {
    harness_with_tools(Vec::new(), true, true, None, None, instructions).await
}

/// A session started with an optional web toolset, as `agent_start` passes it.
pub(crate) async fn harness_with_web_tools(
    web_tools: Option<Arc<crate::agent::web::WebToolSet>>,
) -> Harness {
    harness_selected(
        Vec::new(),
        true,
        true,
        None,
        None,
        None,
        web_tools,
        ModelSelection::default(),
        ThinkingLevel::Low,
    )
    .await
}

/// A session started on one catalog selection and level, as `agent_start`
/// resolves them.
pub(crate) async fn harness_with_model(
    replies: Vec<Reply>,
    selection: ModelSelection,
    thinking_level: ThinkingLevel,
) -> Harness {
    harness_selected(
        replies,
        true,
        true,
        None,
        None,
        None,
        None,
        selection,
        thinking_level,
    )
    .await
}

async fn harness_with_tools(
    replies: Vec<Reply>,
    consent: bool,
    allow: bool,
    device_tools: Option<Arc<DeviceToolSet>>,
    connectors: Option<ConnectorRegistry>,
    instructions: Option<String>,
) -> Harness {
    harness_selected(
        replies,
        consent,
        allow,
        device_tools,
        connectors,
        instructions,
        None,
        ModelSelection::default(),
        ThinkingLevel::Low,
    )
    .await
}

async fn harness_selected(
    replies: Vec<Reply>,
    consent: bool,
    allow: bool,
    device_tools: Option<Arc<DeviceToolSet>>,
    connectors: Option<ConnectorRegistry>,
    instructions: Option<String>,
    web_tools: Option<Arc<crate::agent::web::WebToolSet>>,
    selection: ModelSelection,
    thinking_level: ThinkingLevel,
) -> Harness {
    let workspace_dir = tempfile::tempdir().unwrap();
    let workspace = std::fs::canonicalize(workspace_dir.path()).unwrap();
    let output_dir = tempfile::tempdir().unwrap();

    let transport = FakeTransport::new(replies);
    let keys = Arc::new(SessionKeys::new(Arc::new(StaticToken)));
    let (registry, model) = registry_for(transport.clone(), keys, "http://127.0.0.1:9", &selection);

    let recorder = Arc::new(RecordingEmitter::new());
    let ui = TestUi::new(allow);

    let entry = create_session(SessionInputs {
        conversation_id: "conversation".to_string(),
        workspace: workspace.clone(),
        workspace_is_user_root: false,
        app_workspace_roots: Vec::new(),
        output_dir: output_dir.path().to_path_buf(),
        registry,
        model,
        emitter: recorder.clone(),
        consented: Arc::new(AtomicBool::new(consent)),
        ui: ui.clone(),
        device_tools,
        connectors,
        web_tools,
        grants: Arc::new(Mutex::new(DeviceGrants::default())),
        permission_mode: cottage_security::PermissionMode::Ask,
        instructions,
        thinking_level,
    })
    .await
    .expect("the session starts");

    Harness {
        entry,
        recorder,
        ui,
        workspace,
        transport,
        _workspace_dir: Some(workspace_dir),
        _output_dir: output_dir,
    }
}

/// A session started in a folder the caller made and keeps alive, so a test can
/// name the workspace a start records, including one the person chose.
pub(crate) async fn harness_at(workspace: &std::path::Path, is_user_root: bool) -> Harness {
    let workspace = std::fs::canonicalize(workspace).expect("the folder exists");
    let output_dir = tempfile::tempdir().unwrap();
    let transport = FakeTransport::new(Vec::new());
    let keys = Arc::new(SessionKeys::new(Arc::new(StaticToken)));
    let (registry, model) = registry_for(
        transport.clone(),
        keys,
        "http://127.0.0.1:9",
        &ModelSelection::default(),
    );
    let recorder = Arc::new(RecordingEmitter::new());
    let ui = TestUi::new(true);

    let entry = create_session(SessionInputs {
        conversation_id: "conversation".to_string(),
        workspace: workspace.clone(),
        workspace_is_user_root: is_user_root,
        app_workspace_roots: Vec::new(),
        output_dir: output_dir.path().to_path_buf(),
        registry,
        model,
        emitter: recorder.clone(),
        consented: Arc::new(AtomicBool::new(true)),
        ui: ui.clone(),
        device_tools: None,
        connectors: None,
        web_tools: None,
        grants: Arc::new(Mutex::new(DeviceGrants::default())),
        permission_mode: cottage_security::PermissionMode::Ask,
        instructions: None,
        thinking_level: ThinkingLevel::Low,
    })
    .await
    .expect("the session starts");

    Harness {
        entry,
        recorder,
        ui,
        workspace,
        transport,
        _workspace_dir: None,
        _output_dir: output_dir,
    }
}

/// Starts a session in an existing folder with explicit app-managed parents,
/// returning the fence error instead of panicking when the root is refused.
pub(crate) async fn try_harness_at_with_roots(
    workspace: &std::path::Path,
    app_workspace_roots: Vec<PathBuf>,
) -> Result<Harness, String> {
    let workspace = std::fs::canonicalize(workspace).expect("the folder exists");
    let output_dir = tempfile::tempdir().unwrap();
    let transport = FakeTransport::new(Vec::new());
    let keys = Arc::new(SessionKeys::new(Arc::new(StaticToken)));
    let (registry, model) = registry_for(
        transport.clone(),
        keys,
        "http://127.0.0.1:9",
        &ModelSelection::default(),
    );
    let recorder = Arc::new(RecordingEmitter::new());
    let ui = TestUi::new(true);

    let entry = create_session(SessionInputs {
        conversation_id: "conversation".to_string(),
        workspace: workspace.clone(),
        workspace_is_user_root: false,
        app_workspace_roots,
        output_dir: output_dir.path().to_path_buf(),
        registry,
        model,
        emitter: recorder.clone(),
        consented: Arc::new(AtomicBool::new(true)),
        ui: ui.clone(),
        device_tools: None,
        connectors: None,
        web_tools: None,
        grants: Arc::new(Mutex::new(DeviceGrants::default())),
        permission_mode: cottage_security::PermissionMode::Ask,
        instructions: None,
        thinking_level: ThinkingLevel::Low,
    })
    .await?;

    Ok(Harness {
        entry,
        recorder,
        ui,
        workspace,
        transport,
        _workspace_dir: None,
        _output_dir: output_dir,
    })
}

/// A session built the way `agent_start` builds one, over a proxy that is busy
/// forever. Its own dirs are kept alive for as long as the harness lives.
pub(crate) struct BusyHarness {
    pub(crate) entry: Arc<SessionEntry>,
    pub(crate) recorder: Arc<RecordingEmitter>,
    pub(crate) proxy: Arc<BusyProxy>,
    _workspace_dir: tempfile::TempDir,
    _output_dir: tempfile::TempDir,
}

/// Build a session over [`BusyProxy`] through the real provider transport.
pub(crate) async fn harness_on_a_busy_service() -> BusyHarness {
    let workspace_dir = tempfile::tempdir().unwrap();
    let workspace = std::fs::canonicalize(workspace_dir.path()).unwrap();
    let output_dir = tempfile::tempdir().unwrap();

    let proxy = BusyProxy::new();
    let transport: Arc<dyn HttpTransport> = Arc::new(CottageTransport::new(proxy.clone()));
    let keys = Arc::new(SessionKeys::new(Arc::new(StaticToken)));
    let (registry, model) = registry_for(
        transport,
        keys,
        "http://127.0.0.1:9",
        &ModelSelection::default(),
    );
    let recorder = Arc::new(RecordingEmitter::new());

    let entry = create_session(SessionInputs {
        conversation_id: "conversation".to_string(),
        workspace: workspace.clone(),
        workspace_is_user_root: false,
        app_workspace_roots: Vec::new(),
        output_dir: output_dir.path().to_path_buf(),
        registry,
        model,
        emitter: recorder.clone(),
        consented: Arc::new(AtomicBool::new(true)),
        ui: TestUi::new(true),
        device_tools: None,
        connectors: None,
        web_tools: None,
        grants: Arc::new(Mutex::new(DeviceGrants::default())),
        permission_mode: cottage_security::PermissionMode::Ask,
        instructions: None,
        thinking_level: ThinkingLevel::Low,
    })
    .await
    .expect("the session starts");

    BusyHarness {
        entry,
        recorder,
        proxy,
        _workspace_dir: workspace_dir,
        _output_dir: output_dir,
    }
}

fn prompt_options() -> PromptOptions {
    PromptOptions {
        streaming_behavior: Some(StreamingBehavior::FollowUp),
        expand: false,
        source: InputSource::Interactive,
        ..Default::default()
    }
}

fn text_reply(fragments: &[&str]) -> String {
    let mut body = String::new();
    for fragment in fragments {
        let delta = json!({ "choices": [{ "delta": { "content": fragment } }] });
        body.push_str(&format!("data: {delta}\n\n"));
    }
    let done = json!({
        "choices": [{ "delta": {}, "finish_reason": "stop" }],
        "usage": { "prompt_tokens": 10, "completion_tokens": 5 }
    });
    body.push_str(&format!("data: {done}\n\ndata: [DONE]\n\n"));
    body
}

/// An SSE reply that reasons before it answers, as a provider sends it.
fn thinking_reply(reasoning: &[&str], answer: &[&str]) -> String {
    let mut body = String::new();
    for fragment in reasoning {
        let delta = json!({ "choices": [{ "delta": { "reasoning_content": fragment } }] });
        body.push_str(&format!("data: {delta}\n\n"));
    }
    body.push_str(&text_reply(answer));
    body
}

fn tool_reply(name: &str, arguments: &serde_json::Value) -> String {
    let delta = json!({
        "choices": [{
            "delta": {
                "tool_calls": [{
                    "index": 0,
                    "id": "call_1",
                    "function": { "name": name, "arguments": arguments.to_string() }
                }]
            },
            "finish_reason": "tool_calls"
        }]
    });
    format!("data: {delta}\n\ndata: [DONE]\n\n")
}

fn payloads(recorder: &RecordingEmitter) -> Vec<AgentEventPayload> {
    recorder.take()
}

#[tokio::test]
async fn thinking_streams_before_the_answer_and_rides_its_message() {
    let harness = harness(
        vec![Reply::Sse(thinking_reply(
            &["Plan ", "first."],
            &["Hel", "lo"],
        ))],
        true,
        true,
    )
    .await;

    harness
        .entry
        .session
        .prompt("hi", prompt_options())
        .await
        .expect("the prompt completes");

    let events = payloads(&harness.recorder);

    let phases: Vec<(String, String)> = events
        .iter()
        .filter_map(|event| match event {
            AgentEventPayload::Thinking(payload) => {
                Some((payload.phase.clone(), payload.text.clone()))
            }
            _ => None,
        })
        .collect();
    assert_eq!(
        phases.first().map(|(phase, _)| phase.as_str()),
        Some("start")
    );
    assert_eq!(phases.last().map(|(phase, _)| phase.as_str()), Some("end"));
    let deltas: Vec<&str> = phases
        .iter()
        .filter(|(phase, _)| phase == "delta")
        .map(|(_, text)| text.as_str())
        .collect();
    assert_eq!(deltas, ["Plan ", "first."]);

    let message = events
        .iter()
        .find_map(|event| match event {
            AgentEventPayload::Message(payload) if payload.role == "assistant" => Some(payload),
            _ => None,
        })
        .expect("the answer is stored as a message");
    assert_eq!(message.text, "Hello");
    assert_eq!(message.thinking.len(), 1);
    assert_eq!(message.thinking[0].text, "Plan first.");
    assert!(message.thinking[0].started_at.ends_with('Z'));
    assert!(message.thinking[0].ended_at.ends_with('Z'));
}

#[tokio::test]
async fn a_prompt_streams_deltas_then_messages_then_settled() {
    let harness = harness(vec![Reply::Sse(text_reply(&["Hel", "lo"]))], true, true).await;

    let outcome = harness
        .entry
        .session
        .prompt("hi", prompt_options())
        .await
        .expect("the prompt completes");
    assert_eq!(outcome, PromptOutcome::Completed);

    let events = payloads(&harness.recorder);

    let deltas: Vec<String> = events
        .iter()
        .filter_map(|event| match event {
            AgentEventPayload::Delta(payload) => Some(payload.text.clone()),
            _ => None,
        })
        .collect();
    assert_eq!(deltas, ["Hel", "lo"]);

    let messages: Vec<(String, String)> = events
        .iter()
        .filter_map(|event| match event {
            AgentEventPayload::Message(payload) => {
                Some((payload.role.clone(), payload.text.clone()))
            }
            _ => None,
        })
        .collect();
    // The chat send path already wrote the user turn, so the bridge emits
    // assistant text only.
    assert_eq!(messages, [("assistant".to_string(), "Hello".to_string())]);

    let settled: Vec<bool> = events
        .iter()
        .filter_map(|event| match event {
            AgentEventPayload::Settled(payload) => Some(payload.aborted),
            _ => None,
        })
        .collect();
    assert_eq!(settled, [false]);
}

/// The body of the last request the session sent.
fn last_request_body(harness: &Harness) -> serde_json::Value {
    let requests = harness.transport.requests();
    let request = requests.last().expect("the session sent a request");
    serde_json::from_slice(&request.body).expect("the body is JSON")
}

/// The value of one header, by case-insensitive name.
fn request_header(harness: &Harness, name: &str) -> Option<String> {
    let requests = harness.transport.requests();
    let request = requests.last().expect("the session sent a request");
    request
        .headers
        .iter()
        .find(|(header, _)| header.eq_ignore_ascii_case(name))
        .map(|(_, value)| value.clone())
}

/// What one start would resolve for a catalog entry: the advertised tiers,
/// highest first, and the level a turn asks for.
pub(crate) fn advertised(efforts: &[&str]) -> ModelSelection {
    ModelSelection {
        id: "glm-5-3".to_string(),
        efforts: efforts.iter().map(|effort| effort.to_string()).collect(),
        reasoning: true,
        image_input: false,
    }
}

#[tokio::test]
async fn the_conversations_model_names_the_request_and_its_routing_header() {
    let harness = harness_with_model(
        vec![Reply::Sse(text_reply(&["Hello"]))],
        advertised(&["high", "medium", "low"]),
        ThinkingLevel::Low,
    )
    .await;
    let info = harness.entry.model_id.clone();

    harness
        .entry
        .session
        .prompt("hi", prompt_options())
        .await
        .expect("the run completes");

    // The session runs and reports the model the caller named.
    assert_eq!(info, "glm-5-3");
    let body = last_request_body(&harness);
    assert_eq!(body["model"], "glm-5-3");
    assert_eq!(body["reasoning_effort"], "low");
    assert!(
        request_header(&harness, &["X-Tinfoil", "Model"].join("-")).is_none(),
        "the body model is the only model selector"
    );
    assert!(request_header(&harness, &["X-Tinfoil", "Enclave", "Url"].join("-")).is_none());
}

#[tokio::test]
async fn an_effort_the_catalog_does_not_list_is_not_sent() {
    // Minimal is not advertised here, so the level clamps up to the nearest
    // effort that is; the request never names one the catalog does not list.
    let harness = harness_with_model(
        vec![Reply::Sse(text_reply(&["Hello"]))],
        advertised(&["high", "medium", "low"]),
        ThinkingLevel::Minimal,
    )
    .await;
    harness
        .entry
        .session
        .prompt("hi", prompt_options())
        .await
        .expect("the run completes");
    assert_eq!(last_request_body(&harness)["reasoning_effort"], "low");

    // A model that advertises no tiers carries no effort at all, whatever the
    // caller asked for.
    let plain = harness_with_model(
        vec![Reply::Sse(text_reply(&["Hello"]))],
        ModelSelection {
            id: "plain-model".to_string(),
            efforts: Vec::new(),
            reasoning: false,
            image_input: false,
        },
        ThinkingLevel::High,
    )
    .await;
    plain
        .entry
        .session
        .prompt("hi", prompt_options())
        .await
        .expect("the run completes");
    let body = last_request_body(&plain);
    assert_eq!(body["model"], "plain-model");
    assert!(body.get("reasoning_effort").is_none(), "{body}");
}

#[tokio::test]
async fn an_effort_turns_a_reasoning_entry_with_no_tiers_off_and_on() {
    // The catalog says this entry reasons but names no tiers, so its effort is
    // the whole switch: Off has to reach the wire as `none`, and the level Auto
    // asks for has to turn reasoning on.
    let tierless = ModelSelection {
        id: "tierless-model".to_string(),
        efforts: Vec::new(),
        reasoning: true,
        image_input: false,
    };
    assert!(tierless.reasoning);
    assert!(tierless.efforts.is_empty());

    let off = harness_with_model(
        vec![Reply::Sse(text_reply(&["Off"]))],
        tierless.clone(),
        ThinkingLevel::Off,
    )
    .await;
    off.entry
        .session
        .prompt("hi", prompt_options())
        .await
        .expect("the run completes");
    assert_eq!(off.entry.effort.as_deref(), Some("none"));
    assert_eq!(last_request_body(&off)["reasoning_effort"], "none");

    let auto = harness_with_model(
        vec![Reply::Sse(text_reply(&["On"]))],
        tierless,
        ThinkingLevel::Low,
    )
    .await;
    auto.entry
        .session
        .prompt("hi", prompt_options())
        .await
        .expect("the run completes");
    assert_eq!(auto.entry.effort.as_deref(), Some("low"));
    assert_eq!(last_request_body(&auto)["reasoning_effort"], "low");
}

#[tokio::test]
async fn a_model_change_starts_a_session_that_asks_for_the_new_model() {
    // The live session answers on the model it started with, so a start that
    // names another one ends it and builds a new session for the new id — the
    // next request carries that id in the body and in the routing header.
    let first = harness_with_model(
        vec![Reply::Sse(text_reply(&["Hello"]))],
        advertised(&["high", "medium", "low"]),
        ThinkingLevel::Low,
    )
    .await;
    first
        .entry
        .session
        .prompt("hi", prompt_options())
        .await
        .expect("the run completes");
    assert_eq!(last_request_body(&first)["model"], "glm-5-3");

    let replacement = ModelSelection {
        id: "glm-5-3-next".to_string(),
        efforts: vec!["high".to_string(), "medium".to_string(), "low".to_string()],
        reasoning: true,
        image_input: false,
    };
    // The start decides from the live session's own model, not from a copy of
    // what the caller last sent.
    assert!(matches!(
        crate::agent::runtime::start_plan(
            Some(first.entry.clone()),
            None,
            &replacement,
            ThinkingLevel::Low
        ),
        crate::agent::runtime::StartPlan::Replace(_)
    ));

    let next = harness_with_model(
        vec![Reply::Sse(text_reply(&["Hello"]))],
        replacement,
        ThinkingLevel::Low,
    )
    .await;
    next.entry
        .session
        .prompt("hi", prompt_options())
        .await
        .expect("the run completes");

    assert_eq!(next.entry.model_id, "glm-5-3-next");
    assert_eq!(last_request_body(&next)["model"], "glm-5-3-next");
    assert!(request_header(&next, &["X-Tinfoil", "Model"].join("-")).is_none());
}

#[tokio::test]
async fn no_model_supplied_runs_the_documented_default() {
    let harness = harness(vec![Reply::Sse(text_reply(&["Hello"]))], true, true).await;
    assert_eq!(harness.entry.model_id, CONFIDE_MODEL_ID);

    harness
        .entry
        .session
        .prompt("hi", prompt_options())
        .await
        .expect("the run completes");

    let body = last_request_body(&harness);
    assert_eq!(body["model"], CONFIDE_MODEL_ID);
    assert!(body.get("reasoning_effort").is_none(), "{body}");
    assert!(request_header(&harness, &["X-Tinfoil", "Model"].join("-")).is_none());
}

#[tokio::test]
async fn a_refused_workspace_fails_closed_instead_of_using_unconfined_tools() {
    let base = tempfile::tempdir().unwrap();
    let refused = base.path().join("AppData/Local/OtherApp/project");
    std::fs::create_dir_all(&refused).unwrap();
    let error = match try_harness_at_with_roots(&refused, Vec::new()).await {
        Ok(_) => panic!("a refused workspace must not start a session"),
        Err(error) => error,
    };
    assert!(error.starts_with("workspace:"), "{error}");

    let fake_cottage = base.path().join(".cottage/workspaces/conversation");
    std::fs::create_dir_all(&fake_cottage).unwrap();
    assert!(
        try_harness_at_with_roots(&fake_cottage, Vec::new())
            .await
            .is_err(),
        "an unconfigured .cottage workspace is refused"
    );
}

#[cfg(unix)]
#[tokio::test]
async fn a_symlink_to_a_sensitive_workspace_is_still_refused() {
    let base = tempfile::tempdir().unwrap();
    let sensitive = base.path().join("AppData/Local/OtherApp/project");
    std::fs::create_dir_all(&sensitive).unwrap();
    let link = base.path().join("project-link");
    std::os::unix::fs::symlink(&sensitive, &link).unwrap();

    let error = match try_harness_at_with_roots(&link, Vec::new()).await {
        Ok(_) => panic!("a symlink to a sensitive root must not start a session"),
        Err(error) => error,
    };
    assert!(error.starts_with("workspace:"), "{error}");
}

#[tokio::test]
async fn configured_app_managed_workspace_starts_with_configured_roots() {
    let base = tempfile::tempdir().unwrap();
    let app_roots = base
        .path()
        .join("mobile/ai.cottage.app/files/agent-workspaces");
    let workspace = app_roots.join("conversation");
    std::fs::create_dir_all(&workspace).unwrap();
    assert!(
        try_harness_at_with_roots(&workspace, Vec::new())
            .await
            .is_err(),
        "without the configured root the sensitive app-data path is refused"
    );
    let harness = try_harness_at_with_roots(&workspace, vec![app_roots])
        .await
        .expect("configured app-managed workspace starts");
    assert_eq!(harness.workspace, workspace.canonicalize().unwrap());
}

#[tokio::test]
async fn a_read_tool_call_inside_the_workspace_runs() {
    let harness = harness(
        vec![
            Reply::Sse(tool_reply("read", &json!({ "path": "notes.txt" }))),
            Reply::Sse(text_reply(&["The note says hi."])),
        ],
        true,
        true,
    )
    .await;
    std::fs::write(harness.workspace.join("notes.txt"), "hi\n").unwrap();

    harness
        .entry
        .session
        .prompt("read notes.txt", prompt_options())
        .await
        .expect("the run completes");

    let events = payloads(&harness.recorder);
    let tool = events
        .iter()
        .find_map(|event| match event {
            AgentEventPayload::Tool(payload) => Some(payload.clone()),
            _ => None,
        })
        .expect("a tool event is emitted");
    assert_eq!(tool.tool_call_id, "call_1");
    assert_eq!(tool.name, "read");
    assert_eq!(tool.status, "running");
    assert_eq!(tool.input, json!({ "path": "notes.txt" }));

    let completed = events
        .iter()
        .filter_map(|event| match event {
            AgentEventPayload::Tool(payload) => Some(payload.clone()),
            _ => None,
        })
        .find(|payload| payload.status == "completed")
        .expect("the call completes");
    assert!(completed.output.as_deref().unwrap_or("").contains("hi"));
    // A tool-only assistant message stores no row, so the card names none.
    assert_eq!(completed.message_id, None);
}

#[tokio::test]
async fn an_approved_write_runs_and_a_denied_write_continues_the_run() {
    let allow = harness(
        vec![
            Reply::Sse(tool_reply(
                "write",
                &json!({ "path": "out.txt", "content": "written" }),
            )),
            Reply::Sse(text_reply(&["Saved."])),
        ],
        true,
        true,
    )
    .await;
    allow
        .entry
        .session
        .prompt("save it", prompt_options())
        .await
        .expect("the run completes");
    assert!(allow.ui.asked.load(Ordering::SeqCst));
    assert_eq!(
        std::fs::read_to_string(allow.workspace.join("out.txt")).unwrap(),
        "written"
    );
    assert!(payloads(&allow.recorder).iter().any(|event| matches!(
        event,
        AgentEventPayload::Tool(payload) if payload.status == "completed"
    )));

    let deny = harness(
        vec![
            Reply::Sse(tool_reply(
                "write",
                &json!({ "path": "out.txt", "content": "written" }),
            )),
            Reply::Sse(text_reply(&["I did not save it."])),
        ],
        true,
        false,
    )
    .await;
    deny.entry
        .session
        .prompt("save it", prompt_options())
        .await
        .expect("the run continues after a denial");

    assert!(!deny.workspace.join("out.txt").exists());
    let events = payloads(&deny.recorder);
    let denied = events
        .iter()
        .find_map(|event| match event {
            AgentEventPayload::Tool(payload) if payload.status == "denied" => Some(payload.clone()),
            _ => None,
        })
        .expect("a denial is reported as denied");
    assert_eq!(denied.tool_call_id, "call_1");
    assert!(events.iter().any(|event| matches!(
        event,
        AgentEventPayload::Message(payload)
            if payload.role == "assistant" && payload.text == "I did not save it."
    )));
}

fn device_set(invoker: Arc<FakeDeviceInvoker>) -> Arc<DeviceToolSet> {
    let spec: DeviceToolSpec = serde_json::from_value(json!({
        "id": "flashlight_set",
        "label": "Turn the torch on or off",
        "description": "Switch the phone's torch.",
        "approval": "silent",
        "parameters": [{
            "name": "on",
            "type": "boolean",
            "required": true,
            "description": "True turns it on."
        }]
    }))
    .expect("the fixture is a device tool spec");
    Arc::new(DeviceToolSet::new(vec![spec], invoker).expect("the manifest is valid"))
}

fn contact_set(invoker: Arc<FakeDeviceInvoker>) -> Arc<DeviceToolSet> {
    let spec: DeviceToolSpec = serde_json::from_value(json!({
        "id": "contact_find",
        "label": "Find a contact",
        "description": "Search the address book.",
        "approval": "ask",
        "parameters": [{
            "name": "query",
            "type": "string",
            "required": true,
            "description": "Name or number to search for."
        }]
    }))
    .expect("the fixture is a device tool spec");
    Arc::new(DeviceToolSet::new(vec![spec], invoker).expect("the manifest is valid"))
}

fn tool_payloads(harness: &Harness) -> Vec<crate::agent::events::ToolPayload> {
    payloads(&harness.recorder)
        .into_iter()
        .filter_map(|event| match event {
            AgentEventPayload::Tool(payload) => Some(payload),
            _ => None,
        })
        .collect()
}

#[tokio::test]
async fn a_silent_device_tool_reaches_the_plugin_without_asking() {
    let invoker = FakeDeviceInvoker::new(Ok(json!({ "on": true })));
    let harness = harness_with_device_tools(
        vec![
            Reply::Sse(tool_reply("flashlight_set", &json!({ "on": true }))),
            Reply::Sse(text_reply(&["The torch is on."])),
        ],
        true,
        true,
        Some(device_set(invoker.clone())),
    )
    .await;

    harness
        .entry
        .session
        .prompt("turn the torch on", prompt_options())
        .await
        .expect("the run completes");

    assert!(
        !harness.ui.asked.load(Ordering::SeqCst),
        "a silent tool asks nothing"
    );
    assert_eq!(
        invoker.calls(),
        vec![("flashlight_set".to_string(), json!({ "on": true }))]
    );

    let events = tool_payloads(&harness);
    let completed = events
        .iter()
        .find(|payload| payload.status == "completed")
        .expect("the card completes");
    assert_eq!(completed.name, "flashlight_set");
    assert_eq!(completed.input, json!({ "on": true }));
    assert!(completed
        .output
        .as_deref()
        .unwrap_or("")
        .starts_with("Turn the torch on or off"));
    // The card carries the manifest tool, so start_info must have named it too.
    assert!(harness
        .entry
        .tools
        .iter()
        .any(|tool| tool == "flashlight_set"));
    // The entry keeps the device names apart from the file tools, so a device
    // grant can be checked against them alone.
    assert_eq!(
        harness.entry.device_tools,
        vec!["flashlight_set".to_string()]
    );
    assert!(harness.entry.rememberable_tools.is_empty());
}

#[tokio::test]
async fn a_denied_asking_device_tool_never_reaches_the_plugin() {
    let invoker = FakeDeviceInvoker::new(Ok(json!({ "contacts": [] })));
    let harness = harness_with_device_tools(
        vec![
            Reply::Sse(tool_reply("contact_find", &json!({ "query": "Sam" }))),
            Reply::Sse(text_reply(&["I left the contacts alone."])),
        ],
        true,
        false,
        Some(contact_set(invoker.clone())),
    )
    .await;

    harness
        .entry
        .session
        .prompt("find Sam", prompt_options())
        .await
        .expect("the run continues after a denial");

    assert!(harness.ui.asked.load(Ordering::SeqCst));
    assert!(invoker.calls().is_empty());
    let events = tool_payloads(&harness);
    let denied = events
        .iter()
        .find(|payload| payload.status == "denied")
        .expect("a denial is reported as denied");
    assert_eq!(denied.name, "contact_find");
}

#[tokio::test]
async fn a_plugin_failure_reports_the_code_and_no_platform_text() {
    let invoker = FakeDeviceInvoker::new(Err(DeviceInvokeError {
        code: "permission-denied".to_string(),
    }));
    let harness = harness_with_device_tools(
        vec![
            Reply::Sse(tool_reply("flashlight_set", &json!({ "on": true }))),
            Reply::Sse(text_reply(&["The phone refused."])),
        ],
        true,
        true,
        Some(device_set(invoker.clone())),
    )
    .await;

    harness
        .entry
        .session
        .prompt("turn the torch on", prompt_options())
        .await
        .expect("the run completes");

    let events = tool_payloads(&harness);
    let failed = events
        .iter()
        .find(|payload| payload.status == "failed")
        .expect("the card fails");
    let output = failed.output.as_deref().unwrap_or("");
    assert!(output.contains("permission-denied"), "{output}");
    assert!(!output.contains("CameraManager"), "{output}");
}

/// A connector that records each call and answers with a fixed value.
pub(crate) struct StubConnector {
    reply: serde_json::Value,
    calls: Mutex<Vec<(String, serde_json::Value)>>,
}

impl StubConnector {
    pub(crate) fn new(reply: serde_json::Value) -> Arc<Self> {
        Arc::new(Self {
            reply,
            calls: Mutex::new(Vec::new()),
        })
    }

    pub(crate) fn calls(&self) -> Vec<(String, serde_json::Value)> {
        self.calls
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .clone()
    }
}

impl Connector for StubConnector {
    fn id(&self) -> &'static str {
        "notion"
    }

    fn actions(&self) -> Vec<ConnectorAction> {
        vec![
            ConnectorAction {
                name: "search".to_string(),
                description: "Search pages.".to_string(),
                input_schema: json!({
                    "type": "object",
                    "properties": { "query": { "type": "string" } }
                }),
                effect: ActionEffect::Read,
            },
            ConnectorAction {
                name: "create_page".to_string(),
                description: "Create a page.".to_string(),
                input_schema: json!({
                    "type": "object",
                    "properties": { "title": { "type": "string" } }
                }),
                effect: ActionEffect::Write,
            },
        ]
    }

    fn execute<'a>(
        &'a self,
        _context: &'a ExecCtx,
        action: &'a str,
        input: serde_json::Value,
    ) -> ConnectorFuture<'a, Result<serde_json::Value, ConnectorError>> {
        self.calls
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .push((action.to_string(), input));
        let reply = self.reply.clone();
        Box::pin(async move { Ok(reply) })
    }

    fn revoke<'a>(
        &'a self,
        _context: &'a ExecCtx,
    ) -> ConnectorFuture<'a, Result<(), ConnectorError>> {
        Box::pin(async { Ok(()) })
    }
}

fn connector_registry(connector: Arc<StubConnector>) -> ConnectorRegistry {
    let mut registry = ConnectorRegistry::new();
    registry.insert(connector);
    registry
}

#[tokio::test]
async fn a_connector_read_runs_without_asking() {
    let connector = StubConnector::new(json!({ "results": ["First"] }));
    let harness = harness_with_connectors(
        vec![
            Reply::Sse(tool_reply("notion_search", &json!({ "query": "first" }))),
            Reply::Sse(text_reply(&["I found one page."])),
        ],
        true,
        true,
        connector_registry(connector.clone()),
    )
    .await;

    harness
        .entry
        .session
        .prompt("find the first page", prompt_options())
        .await
        .expect("the run completes");

    assert!(
        !harness.ui.asked.load(Ordering::SeqCst),
        "a read runs on its own"
    );
    assert_eq!(
        connector.calls(),
        vec![("search".to_string(), json!({ "query": "first" }))]
    );

    let events = tool_payloads(&harness);
    let completed = events
        .iter()
        .find(|payload| payload.status == "completed")
        .expect("the card completes");
    assert_eq!(completed.name, "notion_search");
    assert!(completed.output.as_deref().unwrap_or("").contains("First"));
    assert!(harness
        .entry
        .tools
        .iter()
        .any(|tool| tool == "notion_search"));
}

#[tokio::test]
async fn a_connector_write_asks_and_runs_when_approved() {
    let connector = StubConnector::new(json!({ "created": true }));
    let harness = harness_with_connectors(
        vec![
            Reply::Sse(tool_reply("notion_create_page", &json!({ "title": "Tea" }))),
            Reply::Sse(text_reply(&["The page is saved."])),
        ],
        true,
        true,
        connector_registry(connector.clone()),
    )
    .await;

    harness
        .entry
        .session
        .prompt("save the page", prompt_options())
        .await
        .expect("the run completes");

    assert!(
        harness.ui.asked.load(Ordering::SeqCst),
        "a write is confirmed first"
    );
    assert_eq!(
        connector.calls(),
        vec![("create_page".to_string(), json!({ "title": "Tea" }))]
    );
    assert_eq!(
        tool_payloads(&harness)
            .iter()
            .filter(|payload| payload.status == "completed")
            .count(),
        1
    );
}

#[tokio::test]
async fn a_denied_connector_write_never_reaches_the_connector() {
    let connector = StubConnector::new(json!({ "created": true }));
    let harness = harness_with_connectors(
        vec![
            Reply::Sse(tool_reply("notion_create_page", &json!({ "title": "Tea" }))),
            Reply::Sse(text_reply(&["I left the page alone."])),
        ],
        true,
        false,
        connector_registry(connector.clone()),
    )
    .await;

    harness
        .entry
        .session
        .prompt("save the page", prompt_options())
        .await
        .expect("the run continues after a denial");

    assert!(harness.ui.asked.load(Ordering::SeqCst));
    assert!(connector.calls().is_empty(), "nothing runs unconfirmed");
    let events = tool_payloads(&harness);
    let denied = events
        .iter()
        .find(|payload| payload.status == "denied")
        .expect("a denial is reported as denied");
    assert_eq!(denied.name, "notion_create_page");
}

#[tokio::test]
async fn a_write_without_consent_is_blocked_without_asking() {
    let harness = harness(
        vec![
            Reply::Sse(tool_reply(
                "write",
                &json!({ "path": "out.txt", "content": "written" }),
            )),
            Reply::Sse(text_reply(&["I cannot save yet."])),
        ],
        false,
        true,
    )
    .await;
    harness
        .entry
        .session
        .prompt("save it", prompt_options())
        .await
        .expect("the run continues");

    assert!(!harness.ui.asked.load(Ordering::SeqCst));
    assert!(!harness.workspace.join("out.txt").exists());
    assert!(payloads(&harness.recorder).iter().any(|event| matches!(
        event,
        AgentEventPayload::Tool(payload) if payload.status == "denied"
    )));
}

#[tokio::test]
async fn a_cancelled_run_settles_aborted() {
    let harness = harness(vec![Reply::Stall, Reply::Stall], true, true).await;
    let session = harness.entry.session.clone();

    let run = tokio::spawn(async move { session.prompt("wait", prompt_options()).await });
    tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    harness.entry.session.abort();

    let outcome = tokio::time::timeout(std::time::Duration::from_secs(5), run)
        .await
        .expect("the run ends")
        .expect("the task does not panic");
    let _ = outcome;

    let events = payloads(&harness.recorder);
    let settled: Vec<bool> = events
        .iter()
        .filter_map(|event| match event {
            AgentEventPayload::Settled(payload) => Some(payload.aborted),
            _ => None,
        })
        .collect();
    assert_eq!(settled, [true]);
}

#[tokio::test]
async fn a_settled_event_names_the_session_it_belongs_to() {
    let first = harness(Vec::new(), true, true).await;
    let second = harness(Vec::new(), true, true).await;
    // Two sessions are told apart by their ids, so a replacement can be
    // distinguished from the session it replaced.
    assert_ne!(first.entry.session_id, second.entry.session_id);

    first
        .entry
        .session
        .prompt("hi", prompt_options())
        .await
        .expect("the run completes");

    let settled: Vec<String> = payloads(&first.recorder)
        .into_iter()
        .filter_map(|event| match event {
            AgentEventPayload::Settled(payload) => Some(payload.session_id),
            _ => None,
        })
        .collect();
    assert_eq!(settled, [first.entry.session_id.clone()]);
}

#[tokio::test]
async fn a_whitespace_assistant_message_writes_no_row() {
    let harness = harness(vec![Reply::Sse(text_reply(&["   "]))], true, true).await;
    harness
        .entry
        .session
        .prompt("hi", prompt_options())
        .await
        .expect("the run completes");

    let events = payloads(&harness.recorder);
    let messages: Vec<(String, String)> = events
        .iter()
        .filter_map(|event| match event {
            AgentEventPayload::Message(payload) => {
                Some((payload.role.clone(), payload.text.clone()))
            }
            _ => None,
        })
        .collect();
    assert!(messages.is_empty());
}

/// A run that ends with no assistant text at all — the model answered with an
/// empty message, or only whitespace — must not settle silently. Nothing is
/// stored for the webview to read the reply from, so the run has to report why
/// the turn it was given has no answer.
#[tokio::test]
async fn a_run_that_produces_no_reply_reports_a_failure() {
    let empty = |finish: &str| {
        format!(
            "data: {}\n\ndata: [DONE]\n\n",
            json!({ "choices": [{ "delta": {}, "finish_reason": finish }] })
        )
    };
    for reply in [
        text_reply(&["   "]),
        empty("stop"),
        // A reasoning model that spent its whole reply budget thinking ends
        // with `length` and no text at all.
        empty("length"),
    ] {
        let harness = harness(vec![Reply::Sse(reply)], true, true).await;
        harness
            .entry
            .session
            .prompt("hi", prompt_options())
            .await
            .expect("the run completes");

        let events = payloads(&harness.recorder);
        let errors: Vec<(String, String, String)> = events
            .iter()
            .filter_map(|event| match event {
                AgentEventPayload::Error(payload) => Some((
                    payload.session_id.clone(),
                    payload.code.clone(),
                    payload.message.clone(),
                )),
                _ => None,
            })
            .collect();
        // The reason is said inside the settle of this very run, under the
        // session being watched: the webview must not drop it as stale.
        assert_eq!(
            errors,
            [(
                harness.entry.session_id.clone(),
                error::CODE_RUN_FAILED.to_string(),
                error::MESSAGE_RUN_FAILED.to_string()
            )]
        );
        assert!(events
            .iter()
            .any(|event| matches!(event, AgentEventPayload::Settled(_))));
    }
}

/// The two-POST bound is structural, not a coincidence the transport pins on
/// its own: the session comes from the real assembly, the proxy refuses every
/// request forever, and the whole turn costs exactly the transport's one retry.
/// The assembled settings are read too, so a provider retry armed anywhere
/// above the transport fails here before it can multiply POSTs.
#[tokio::test]
async fn a_busy_service_costs_one_transport_retry_through_the_assembled_session() {
    let busy = harness_on_a_busy_service().await;

    assert_eq!(
        busy.entry.session.settings().retry.provider.max_retries,
        Some(0),
        "the assembled session armed Pi's provider retry above the transport"
    );

    busy.entry
        .session
        .prompt("hi", prompt_options())
        .await
        .expect("a failed turn still settles the run");

    // One request, one transport retry, then the busy failure. A provider
    // retry would send the failure again; this count is the whole bound.
    assert_eq!(busy.proxy.calls(), 2);

    let errors: Vec<(String, String)> = payloads(&busy.recorder)
        .iter()
        .filter_map(|event| match event {
            AgentEventPayload::Error(payload) => {
                Some((payload.code.clone(), payload.message.clone()))
            }
            _ => None,
        })
        .collect();
    assert_eq!(
        errors,
        [(
            error::CODE_RATE_LIMITED.to_string(),
            error::MESSAGE_RATE_LIMITED.to_string()
        )]
    );
}
