//! The remote conversation: one session, one agent, one sandboxed loop.
//!
//! These tests speak the daemon's own protocol over an in-process duplex
//! stream, and play the part of the local app: every `model.request` is
//! answered with a scripted stream of `model.event`s, so a full prompt runs
//! without a provider or a network.
//!
//! The harness holds three rules:
//!
//! - a response is matched to its request id, and a notification is recorded
//!   as it arrives, so ordering assertions are about what the wire carried;
//! - a model request with no script is answered with a terminal error instead
//!   of left hanging, so a broken test fails instead of timing out;
//! - reads are bounded, so a daemon that stops writing fails the test.

#![cfg(unix)]

use std::collections::{HashMap, VecDeque};
use std::path::Path;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use cottage_agent::agent::BUILTIN_TOOLS;
use cottage_agent::protocol::{MODEL_CANCEL, MODEL_EVENT, MODEL_REQUEST, SESSION_EVENT};
use cottage_agent::session::SESSION_IDLE_TIMEOUT;
use cottage_agent::{
    serve_connection, serve_connection_observed, ModelBridge, SessionRegistry, State,
};
use serde_json::{json, Value};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader, DuplexStream};
use tokio::task::JoinHandle;

/// The longest a single read may wait.
const READ_TIMEOUT: Duration = Duration::from_secs(30);

/// The longest a quiet check listens before deciding nothing more is coming.
const QUIET: Duration = Duration::from_millis(400);

// ---------------------------------------------------------------------------
// Scripted model output
// ---------------------------------------------------------------------------

fn assistant_message(text: &str, stop_reason: &str) -> Value {
    json!({
        "api": "cottage-remote",
        "provider": "cottage",
        "model": "cottage-remote",
        "content": [{"type": "text", "text": text}],
        "stopReason": stop_reason,
        "timestamp": 0,
    })
}

fn tool_message(id: &str, name: &str, arguments: Value) -> Value {
    json!({
        "api": "cottage-remote",
        "provider": "cottage",
        "model": "cottage-remote",
        "content": [{
            "type": "toolCall",
            "id": id,
            "name": name,
            "arguments": arguments,
        }],
        "stopReason": "toolUse",
        "timestamp": 0,
    })
}

/// One plain answer: metadata, one text block, and its deltas.
fn text_script(text: &str) -> Vec<Value> {
    vec![
        json!({"type": "start", "message": assistant_message("", "stop")}),
        json!({"type": "text_start", "index": 0}),
        json!({"type": "text_delta", "index": 0, "delta": text}),
        json!({"type": "text_end", "index": 0}),
        json!({"type": "done", "message": assistant_message(text, "stop")}),
    ]
}

/// One tool call and no text.
fn tool_script(id: &str, name: &str, arguments: Value) -> Vec<Value> {
    vec![
        json!({"type": "start", "message": assistant_message("", "stop")}),
        json!({"type": "tool_call_start", "index": 0, "id": id, "name": name}),
        json!({
            "type": "tool_call_end",
            "index": 0,
            "tool_call": {"id": id, "name": name, "arguments": arguments},
        }),
        json!({"type": "done", "message": tool_message(id, name, arguments)}),
    ]
}

/// A stream that stops mid-answer and never ends, for the cancel test.
fn partial_script(text: &str) -> Vec<Value> {
    vec![
        json!({"type": "start", "message": assistant_message("", "stop")}),
        json!({"type": "text_start", "index": 0}),
        json!({"type": "text_delta", "index": 0, "delta": text}),
    ]
}

// ---------------------------------------------------------------------------
// The harness
// ---------------------------------------------------------------------------

struct Harness {
    peer: BufReader<DuplexStream>,
    server: JoinHandle<()>,
    state: Arc<State>,
    /// The connection's bridge, for asserting that no stream is left open.
    bridge: Arc<Mutex<Option<ModelBridge>>>,
    next_id: i64,
    /// One script per model request, in order.
    scripts: VecDeque<Vec<Value>>,
    /// Model requests held back while `defer` is set.
    deferred: Vec<Value>,
    defer: bool,
    /// Every `model.request` body the daemon sent.
    requests: Vec<Value>,
    /// Every `session.event` envelope the daemon sent.
    raw_events: Vec<Value>,
    /// Every inner event of a `session.event` the daemon sent.
    events: Vec<Value>,
    /// Every `model.cancel` body the daemon sent.
    cancels: Vec<Value>,
    /// The permission request ids this harness has answered, so a card with
    /// more than one request answers the one still waiting.
    answered_permissions: Vec<String>,
    /// Every response, by request id.
    responses: HashMap<i64, Value>,
    /// Every other line the daemon sent, for diagnosis.
    others: Vec<Value>,
}

impl Harness {
    /// One connection that can carry model streams, as the app opens one.
    async fn connected() -> Self {
        Self::start_with(State::new(SessionRegistry::new(SESSION_IDLE_TIMEOUT))).await
    }

    /// One connection that cannot, as the plain attach path opens one.
    async fn plain() -> Self {
        Self::start_plain(State::new(SessionRegistry::new(SESSION_IDLE_TIMEOUT))).await
    }

    /// One connection on an existing daemon, as a reconnect opens one.
    async fn reconnected(state: &Arc<State>) -> Self {
        let (client, server_side) = tokio::io::duplex(4 * 1024 * 1024);
        let running = Arc::clone(state);
        let bridge = Arc::new(Mutex::new(None));
        let captured = Arc::clone(&bridge);
        let server = tokio::spawn(async move {
            let _ = serve_connection_observed(server_side, running, move |bridge| {
                *captured.lock().expect("bridge slot") = Some(bridge);
            })
            .await;
        });
        Self::build(client, server, Arc::clone(state), bridge)
    }

    async fn start_with(daemon: State) -> Self {
        let (client, server_side) = tokio::io::duplex(4 * 1024 * 1024);
        let state = Arc::new(daemon);
        let bridge = Arc::new(Mutex::new(None));
        let captured = Arc::clone(&bridge);
        let server = {
            let state = Arc::clone(&state);
            tokio::spawn(async move {
                let _ = serve_connection_observed(server_side, state, move |bridge| {
                    *captured.lock().expect("bridge slot") = Some(bridge);
                })
                .await;
            })
        };
        Self::build(client, server, state, bridge)
    }

    async fn start_plain(daemon: State) -> Self {
        let (client, server_side) = tokio::io::duplex(4 * 1024 * 1024);
        let state = Arc::new(daemon);
        let server = {
            let state = Arc::clone(&state);
            tokio::spawn(async move {
                let _ = serve_connection(server_side, state).await;
            })
        };
        let bridge = Arc::new(Mutex::new(None));
        Self::build(client, server, state, bridge)
    }

    fn build(
        client: DuplexStream,
        server: JoinHandle<()>,
        state: Arc<State>,
        bridge: Arc<Mutex<Option<ModelBridge>>>,
    ) -> Self {
        Self {
            peer: BufReader::new(client),
            server,
            state,
            bridge,
            next_id: 1,
            scripts: VecDeque::new(),
            deferred: Vec::new(),
            defer: false,
            requests: Vec::new(),
            raw_events: Vec::new(),
            events: Vec::new(),
            cancels: Vec::new(),
            answered_permissions: Vec::new(),
            responses: HashMap::new(),
            others: Vec::new(),
        }
    }

    async fn send(&mut self, value: &Value) {
        let mut line = serde_json::to_vec(value).expect("json");
        line.push(b'\n');
        self.peer
            .get_mut()
            .write_all(&line)
            .await
            .expect("write to the daemon");
        self.peer.get_mut().flush().await.expect("flush");
    }

    async fn read_line(&mut self) -> Value {
        match self.read_line_within(READ_TIMEOUT).await {
            Some(value) => value,
            None => panic!(
                "the daemon stopped writing; requests: {:?}, events: {:?}, others: {:?}",
                self.requests, self.events, self.others
            ),
        }
    }

    async fn read_line_within(&mut self, limit: Duration) -> Option<Value> {
        let mut line = String::new();
        match tokio::time::timeout(limit, self.peer.read_line(&mut line)).await {
            Err(_) => None,
            Ok(Err(error)) => panic!("read from the daemon failed: {error}"),
            Ok(Ok(0)) => None,
            Ok(Ok(_)) => Some(serde_json::from_str(&line).expect("a JSON line")),
        }
    }

    /// Files one incoming line under its kind, answering model requests.
    async fn handle(&mut self, value: Value) {
        match value.get("method").and_then(Value::as_str) {
            Some(MODEL_REQUEST) => {
                let request = value["params"].clone();
                if self.defer {
                    self.deferred.push(request);
                } else {
                    self.answer(request).await;
                }
            }
            Some(MODEL_EVENT) => self.others.push(value),
            Some(MODEL_CANCEL) => {
                self.cancels.push(value["params"].clone());
                self.others.push(value);
            }
            Some(SESSION_EVENT) => {
                self.raw_events.push(value["params"].clone());
                self.events.push(value["params"]["event"].clone());
            }
            Some(_) => self.others.push(value),
            None => {
                let id = value["id"].as_i64().expect("a response id");
                self.responses.insert(id, value);
            }
        }
    }

    /// Plays the next script for one model request.
    async fn answer(&mut self, request: Value) {
        self.requests.push(request.clone());
        let stream_id = request["streamId"]
            .as_str()
            .expect("a stream id")
            .to_owned();
        let script = self.scripts.pop_front().unwrap_or_else(|| {
            vec![json!({
                "type": "error",
                "message": assistant_message("no script", "error"),
            })]
        });
        for event in script {
            let value = json!({
                "jsonrpc": "2.0",
                "method": MODEL_EVENT,
                "params": {"streamId": stream_id, "event": event},
            });
            self.send(&value).await;
        }
    }

    async fn call(&mut self, method: &str, params: Value) -> Value {
        let id = self.next_id;
        self.next_id += 1;
        let request = json!({"jsonrpc": "2.0", "id": id, "method": method, "params": params});
        self.send(&request).await;
        loop {
            if let Some(response) = self.responses.remove(&id) {
                return response;
            }
            let value = self.read_line().await;
            self.handle(value).await;
        }
    }

    async fn initialize(&mut self) -> Value {
        let response = self
            .call(
                "initialize",
                json!({"protocol": 1, "client": "test", "version": "0"}),
            )
            .await;
        assert!(
            response.get("result").is_some(),
            "initialize refused: {response}"
        );
        response
    }

    async fn create_session(&mut self, workspace: &Path) -> String {
        let response = self
            .call(
                "session.create",
                json!({"workspace": workspace.display().to_string()}),
            )
            .await;
        response["result"]["id"]
            .as_str()
            .unwrap_or_else(|| panic!("session.create failed: {response}"))
            .to_owned()
    }

    async fn create_session_with_history(&mut self, workspace: &Path, history: Value) -> Value {
        self.call(
            "session.create",
            json!({
                "workspace": workspace.display().to_string(),
                "history": history,
            }),
        )
        .await
    }

    /// Reads and files lines until `check` holds.
    async fn wait_until(&mut self, check: impl Fn(&Self) -> bool) {
        loop {
            if check(self) {
                return;
            }
            let value = self.read_line().await;
            self.handle(value).await;
        }
    }

    async fn wait_for_event(&mut self, kind: &str) {
        self.wait_until(|harness| {
            harness
                .events
                .iter()
                .any(|event| event["type"].as_str() == Some(kind))
        })
        .await;
    }

    /// Answers the newest permission card the daemon is showing for `session`.
    ///
    /// A previous card may already have been answered by an earlier call, so
    /// the newest request that this harness has not answered is the one still
    /// waiting.
    async fn answer_permission(&mut self, session: &str, approved: bool) {
        let answered = self.answered_permissions.clone();
        self.wait_until(|harness| {
            harness.events.iter().any(|event| {
                event["type"] == "permission"
                    && event["requestId"]
                        .as_str()
                        .is_some_and(|id| !answered.iter().any(|answered| answered == id))
            })
        })
        .await;
        let request_id = self
            .events
            .iter()
            .rev()
            .find_map(|event| {
                let id = event["requestId"].as_str()?;
                (event["type"] == "permission"
                    && !self
                        .answered_permissions
                        .iter()
                        .any(|answered| answered == id))
                .then(|| id.to_owned())
            })
            .expect("an unanswered permission card");
        self.answered_permissions.push(request_id.clone());
        let response = self
            .call(
                "session.approval_reply",
                json!({"session": session, "requestId": request_id, "approved": approved}),
            )
            .await;
        assert_eq!(response["result"]["resolved"], true, "{response}");
    }

    /// Reads whatever arrives within `limit`, and returns it.
    async fn drain(&mut self, limit: Duration) -> Vec<Value> {
        let mut lines = Vec::new();
        while let Some(value) = self.read_line_within(limit).await {
            self.handle(value.clone()).await;
            lines.push(value);
        }
        lines
    }

    fn event_types(&self) -> Vec<&str> {
        self.events
            .iter()
            .filter_map(|event| event["type"].as_str())
            .collect()
    }

    fn errors(&self) -> Vec<&Value> {
        self.events
            .iter()
            .filter(|event| event["type"] == "error")
            .collect()
    }

    /// The daemon this connection is attached to, for a reconnect.
    fn daemon(&self) -> Arc<State> {
        Arc::clone(&self.state)
    }

    /// Model streams this connection still holds open.
    fn active_streams(&self) -> usize {
        self.bridge
            .lock()
            .expect("bridge slot")
            .as_ref()
            .map_or(0, ModelBridge::active)
    }

    async fn close(self) {
        let Harness {
            peer, mut server, ..
        } = self;
        drop(peer);
        let _ = tokio::time::timeout(Duration::from_secs(5), &mut server).await;
    }
}

fn workspace() -> tempfile::TempDir {
    tempfile::tempdir().expect("workspace")
}

/// The daemon's private output folder for one session.
fn output_dir(session: &str) -> std::path::PathBuf {
    std::env::temp_dir().join("cottage-agent").join(session)
}

/// Starts one prompt, answering `scripts` in order, without waiting for it.
async fn start_prompt(harness: &mut Harness, session: &str, text: &str) {
    let response = harness
        .call("session.prompt", json!({"session": session, "text": text}))
        .await;
    assert_eq!(response["result"]["accepted"], true, "{response}");
}

/// Runs one prompt to its settle, answering `scripts` in order.
async fn run_prompt(harness: &mut Harness, session: &str, text: &str) {
    start_prompt(harness, session, text).await;
    harness.wait_for_event("settled").await;
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

#[tokio::test]
async fn initialize_reports_the_agent_capability() {
    let mut harness = Harness::connected().await;
    let response = harness.initialize().await;
    assert_eq!(response["result"]["capabilities"]["agent"], true);
    harness.close().await;
}

#[tokio::test]
async fn a_prompt_without_a_bridge_is_refused_with_a_fixed_error() {
    let mut harness = Harness::plain().await;
    harness.initialize().await;
    let dir = workspace();
    let session = harness.create_session(dir.path()).await;
    let response = harness
        .call("session.prompt", json!({"session": session, "text": "hi"}))
        .await;
    assert_eq!(response["error"]["code"], -32000);
    assert_eq!(
        response["error"]["message"],
        "agent bridge is not connected"
    );
    assert_eq!(response["error"]["data"]["reason"], "bridge_unavailable");
    harness.close().await;
}

#[tokio::test]
async fn a_prompt_is_accepted_before_the_model_answers_and_its_events_are_ordered() {
    let mut harness = Harness::connected().await;
    harness.initialize().await;
    let dir = workspace();
    let session = harness.create_session(dir.path()).await;

    harness
        .scripts
        .push_back(text_script("hello from the model"));
    // Hold the model request until the acceptance has been read, so the test
    // proves the response did not wait for the model.
    harness.defer = true;
    let response = harness
        .call("session.prompt", json!({"session": session, "text": "hi"}))
        .await;
    assert_eq!(response["result"]["accepted"], true);
    // Nothing answered the model yet: the response came first, not waiting on it.
    assert!(
        harness.requests.is_empty(),
        "the model was answered before the prompt was accepted"
    );

    harness.defer = false;
    let held: Vec<Value> = std::mem::take(&mut harness.deferred);
    for request in held {
        harness.answer(request).await;
    }
    harness.wait_for_event("settled").await;

    // Every notification names the session and carries one tagged event.
    assert!(!harness.raw_events.is_empty());
    for envelope in &harness.raw_events {
        assert_eq!(envelope["session"], session.as_str(), "{envelope}");
        assert!(envelope["event"]["type"].as_str().is_some(), "{envelope}");
        // The app payloads key the row by conversation; the daemon has one
        // conversation per session, so both ids are the session.
        assert_eq!(envelope["event"]["conversationId"], session.as_str());
        if envelope["event"]["type"] == "settled" {
            assert_eq!(envelope["event"]["sessionId"], session.as_str());
        }
    }

    let types = harness.event_types();
    assert_eq!(types, vec!["delta", "message", "settled"], "{types:?}");
    let delta = &harness.events[0];
    assert_eq!(delta["text"], "hello from the model");
    let message = &harness.events[1];
    assert_eq!(message["role"], "assistant");
    assert_eq!(message["text"], "hello from the model");
    assert!(message["messageId"].as_str().is_some());
    assert!(message["createdAt"].as_str().is_some());
    assert_eq!(harness.events[2]["aborted"], false);
    assert!(harness.errors().is_empty());

    // The request carried the fixed model, the transcript, and only allowlisted
    // options.
    let request = &harness.requests[0];
    assert_eq!(request["session"], session.as_str());
    assert_eq!(request["model"]["id"], "cottage-remote");
    assert_eq!(request["model"]["provider"], "cottage");
    assert!(request["context"]["messages"].as_array().is_some());
    let options = request["options"].as_object().expect("options");
    for key in options.keys() {
        assert!(
            [
                "temperature",
                "maxTokens",
                "reasoning",
                "sessionId",
                "timeoutMs",
                "maxRetries"
            ]
            .contains(&key.as_str()),
            "unexpected option {key}"
        );
    }
    harness.close().await;
}

#[tokio::test]
async fn a_read_tool_call_reads_inside_the_workspace_and_returns_to_the_model() {
    let mut harness = Harness::connected().await;
    harness.initialize().await;
    let dir = workspace();
    std::fs::write(dir.path().join("note.txt"), "file contents\n").expect("write");
    let session = harness.create_session(dir.path()).await;

    harness
        .scripts
        .push_back(tool_script("call-1", "read", json!({"path": "note.txt"})));
    harness
        .scripts
        .push_back(text_script("the file says hello"));
    run_prompt(&mut harness, &session, "read note.txt").await;
    harness.wait_for_event("message").await;

    let tool = harness
        .events
        .iter()
        .find(|event| event["type"] == "tool" && event["status"] == "completed")
        .unwrap_or_else(|| panic!("no completed tool card: {:?}", harness.events));
    assert_eq!(tool["name"], "read");
    assert_eq!(tool["input"]["path"], "note.txt");
    assert!(
        tool["output"]
            .as_str()
            .unwrap_or_default()
            .contains("file contents"),
        "{tool}"
    );

    // The second request carried the tool result back to the model.
    assert_eq!(harness.requests.len(), 2, "{:?}", harness.requests);
    let messages = harness.requests[1]["context"]["messages"]
        .as_array()
        .expect("messages");
    let result = messages
        .iter()
        .find(|message| message["role"] == "toolResult")
        .unwrap_or_else(|| panic!("no tool result in {messages:?}"));
    assert!(result["content"][0]["text"]
        .as_str()
        .unwrap_or_default()
        .contains("file contents"));
    assert_eq!(result["isError"], false);
    assert!(harness.errors().is_empty());
    harness.close().await;
}

#[tokio::test]
async fn a_write_tool_call_inside_the_workspace_writes_the_file() {
    let mut harness = Harness::connected().await;
    harness.initialize().await;
    let dir = workspace();
    let session = harness.create_session(dir.path()).await;

    harness.scripts.push_back(tool_script(
        "call-1",
        "write",
        json!({"path": "out.txt", "content": "written by the remote agent\n"}),
    ));
    harness.scripts.push_back(text_script("wrote the file"));
    start_prompt(&mut harness, &session, "write out.txt").await;
    // A remote write asks the local app before it changes a file.
    harness.answer_permission(&session, true).await;
    harness.wait_for_event("settled").await;
    harness.wait_for_event("message").await;

    assert_eq!(
        std::fs::read_to_string(dir.path().join("out.txt")).expect("read back"),
        "written by the remote agent\n"
    );
    let tool = harness
        .events
        .iter()
        .find(|event| event["type"] == "tool" && event["status"] == "completed")
        .expect("a completed tool card");
    assert_eq!(tool["name"], "write");
    harness.close().await;
}

#[tokio::test]
async fn a_write_tool_call_outside_the_workspace_is_refused() {
    let mut harness = Harness::connected().await;
    harness.initialize().await;
    let dir = workspace();
    let escape = format!("escape-{}", std::process::id());
    let session = harness.create_session(dir.path()).await;

    harness.scripts.push_back(tool_script(
        "call-1",
        "write",
        json!({"path": format!("../{escape}.txt"), "content": "no"}),
    ));
    harness.scripts.push_back(text_script("refused"));
    start_prompt(&mut harness, &session, "write outside").await;
    // Refused by the workspace gate before any approval card is shown.
    harness.wait_for_event("settled").await;
    harness.wait_for_event("message").await;

    let tool = harness
        .events
        .iter()
        .find(|event| event["type"] == "tool" && event["status"] == "failed")
        .unwrap_or_else(|| panic!("no failed tool card: {:?}", harness.events));
    assert_eq!(tool["name"], "write");
    let outside = dir
        .path()
        .parent()
        .expect("parent")
        .join(format!("{escape}.txt"));
    assert!(!outside.exists(), "the file escaped the workspace");
    harness.close().await;
}

#[tokio::test]
async fn a_cancel_denies_a_pending_write_and_the_run_settles_at_once() {
    let mut harness = Harness::connected().await;
    harness.initialize().await;
    let dir = workspace();
    let session = harness.create_session(dir.path()).await;

    harness.scripts.push_back(tool_script(
        "call-1",
        "write",
        json!({"path": "cancelled.txt", "content": "no"}),
    ));
    harness.scripts.push_back(text_script("finished"));
    start_prompt(&mut harness, &session, "write cancelled.txt").await;
    harness.wait_for_event("permission").await;
    // The card is unanswered, so the write has not reached the file.
    assert!(!dir.path().join("cancelled.txt").exists());

    let started = std::time::Instant::now();
    let cancelled = harness
        .call("session.cancel", json!({"session": session}))
        .await;
    assert_eq!(cancelled["result"]["cancelled"], true, "{cancelled}");
    harness.wait_for_event("settled").await;

    // The cancel denies the waiting card, so the run ends at once instead of
    // waiting out the 120 s approval window.
    assert!(
        started.elapsed() < Duration::from_secs(10),
        "cancel waited out the approval window: {:?}",
        started.elapsed()
    );
    let settled = harness
        .events
        .iter()
        .find(|event| event["type"] == "settled")
        .expect("a settle");
    assert_eq!(settled["aborted"], true);
    assert!(
        !dir.path().join("cancelled.txt").exists(),
        "a cancelled write wrote the file"
    );
    harness.close().await;
}

#[tokio::test]
async fn a_cancel_stops_the_stream_and_the_run_reports_it() {
    let mut harness = Harness::connected().await;
    harness.initialize().await;
    let dir = workspace();
    let session = harness.create_session(dir.path()).await;

    harness.scripts.push_back(partial_script("partial"));
    let response = harness
        .call("session.prompt", json!({"session": session, "text": "hi"}))
        .await;
    assert_eq!(response["result"]["accepted"], true);
    harness.wait_for_event("delta").await;

    let cancelled = harness
        .call("session.cancel", json!({"session": session}))
        .await;
    assert_eq!(cancelled["result"]["cancelled"], true, "{cancelled}");
    harness.wait_for_event("settled").await;

    // A cancel is not a failure: no error frame, and the stream is closed.
    assert!(
        harness.errors().is_empty(),
        "a cancel reported an error: {:?}",
        harness.errors()
    );
    assert_eq!(harness.active_streams(), 0, "a stream was left open");

    let settled = harness
        .events
        .iter()
        .find(|event| event["type"] == "settled")
        .expect("a settle");
    assert_eq!(settled["aborted"], true);
    // The stream was dropped, so exactly one cancel went back to the app.
    assert_eq!(harness.cancels.len(), 1, "{:?}", harness.cancels);

    let before = harness.events.len();
    harness.drain(QUIET).await;
    assert_eq!(
        harness.events.len(),
        before,
        "events arrived after the settle: {:?}",
        harness.events
    );
    harness.close().await;
}

#[tokio::test]
async fn a_stopped_session_removes_its_private_output_folder() {
    let mut harness = Harness::connected().await;
    harness.initialize().await;
    let dir = workspace();
    let session = harness.create_session(dir.path()).await;
    let private = output_dir(&session);
    assert!(
        private.is_dir(),
        "no output folder at {}",
        private.display()
    );

    harness.scripts.push_back(text_script("done"));
    run_prompt(&mut harness, &session, "hi").await;

    let response = harness
        .call("session.stop", json!({"session": session}))
        .await;
    assert_eq!(response["result"]["ok"], true, "{response}");
    assert!(!private.exists(), "the output folder survived the stop");

    let missing = harness
        .call("session.get", json!({"session": session}))
        .await;
    assert_eq!(missing["error"]["code"], -32011);
    harness.close().await;
}

#[tokio::test]
async fn two_prompts_run_in_order_and_both_answer() {
    let mut harness = Harness::connected().await;
    harness.initialize().await;
    let dir = workspace();
    let session = harness.create_session(dir.path()).await;

    harness.scripts.push_back(text_script("first"));
    harness.scripts.push_back(text_script("second"));
    let first = harness
        .call("session.prompt", json!({"session": session, "text": "one"}))
        .await;
    let second = harness
        .call("session.prompt", json!({"session": session, "text": "two"}))
        .await;
    assert_eq!(first["result"]["accepted"], true);
    assert_eq!(second["result"]["accepted"], true, "{second}");

    // The second prompt queues as a follow-up inside the first run, so the
    // daemon settles once and both replies arrive before it.
    harness
        .wait_until(|harness| {
            harness
                .events
                .iter()
                .filter(|event| event["type"] == "message")
                .count()
                == 2
        })
        .await;
    harness.wait_for_event("settled").await;

    let texts: Vec<&str> = harness
        .events
        .iter()
        .filter(|event| event["type"] == "message")
        .filter_map(|event| event["text"].as_str())
        .collect();
    assert_eq!(texts, vec!["first", "second"], "{:?}", harness.events);
    assert!(harness.errors().is_empty(), "{:?}", harness.errors());
    harness.close().await;
}

#[tokio::test]
async fn malformed_prompts_and_unknown_sessions_are_typed_errors() {
    let mut harness = Harness::connected().await;
    harness.initialize().await;
    let dir = workspace();
    let session = harness.create_session(dir.path()).await;

    let missing_field = harness.call("session.prompt", json!({"text": "hi"})).await;
    assert_eq!(missing_field["error"]["code"], -32602);

    let empty = harness
        .call("session.prompt", json!({"session": session, "text": "  "}))
        .await;
    assert_eq!(empty["error"]["code"], -32602);
    assert_eq!(empty["error"]["data"]["reason"], "empty_prompt");

    let oversized = harness
        .call(
            "session.prompt",
            json!({"session": session, "text": "x".repeat(100_001)}),
        )
        .await;
    assert_eq!(oversized["error"]["code"], -32013);
    assert_eq!(oversized["error"]["data"]["reason"], "prompt_too_long");

    let unknown = harness
        .call(
            "session.prompt",
            json!({"session": "missing", "text": "hi"}),
        )
        .await;
    assert_eq!(unknown["error"]["code"], -32011);

    let cancel_unknown = harness
        .call("session.cancel", json!({"session": "missing"}))
        .await;
    assert_eq!(cancel_unknown["error"]["code"], -32011);

    let cancel_idle = harness
        .call("session.cancel", json!({"session": session}))
        .await;
    assert_eq!(cancel_idle["result"]["cancelled"], false);

    assert!(
        harness.requests.is_empty(),
        "a malformed prompt reached the model"
    );
    harness.close().await;
}

#[tokio::test]
async fn a_remote_session_offers_bash_only_with_a_sandbox() {
    // The constant is the file tools; bash is appended for a build that has a
    // backend behind it.
    assert!(!BUILTIN_TOOLS.contains(&"bash"));
    assert!(!BUILTIN_TOOLS.contains(&"powershell"));
    assert_eq!(
        BUILTIN_TOOLS,
        ["read", "edit", "write", "grep", "find", "ls"]
    );

    let mut harness = Harness::connected().await;
    harness.initialize().await;
    let dir = workspace();
    let session = harness.create_session(dir.path()).await;
    harness.scripts.push_back(text_script("done"));
    run_prompt(&mut harness, &session, "run a command").await;

    let request = serde_json::to_string(&harness.requests[0]).expect("json");
    for tool in BUILTIN_TOOLS {
        assert!(
            request.contains(&format!("\"name\":\"{tool}\"")),
            "the model was not offered {tool}"
        );
    }
    // Bash follows the host. With no backend there is no shell at all, and
    // with one the tool is offered behind the sandbox; it is never offered
    // unsandboxed.
    let sandboxed = cottage_security::sandbox::detect().kind != cottage_security::SandboxKind::None;
    assert_eq!(
        request.contains("\"name\":\"bash\""),
        sandboxed,
        "bash was offered against the host's sandbox"
    );
    assert!(
        !request.contains("\"powershell\""),
        "the model was offered powershell"
    );
    harness.close().await;
}

#[tokio::test]
async fn a_cancel_with_the_acceptance_stops_the_run_before_a_reply() {
    let mut harness = Harness::connected().await;
    harness.initialize().await;
    let dir = workspace();
    let session = harness.create_session(dir.path()).await;

    harness.scripts.push_back(partial_script("partial"));
    let response = harness
        .call("session.prompt", json!({"session": session, "text": "hi"}))
        .await;
    assert_eq!(response["result"]["accepted"], true);

    // No settle has arrived yet: the run is either at Pi's start or waiting to
    // start, and the cancel must cover both windows.
    let cancelled = harness
        .call("session.cancel", json!({"session": session}))
        .await;
    assert_eq!(cancelled["result"]["cancelled"], true, "{cancelled}");
    harness.wait_for_event("settled").await;

    assert_eq!(harness.events.last().expect("settled")["aborted"], true);
    assert!(
        !harness
            .events
            .iter()
            .any(|event| event["type"] == "message"),
        "a cancelled run produced a reply: {:?}",
        harness.events
    );
    assert!(harness.errors().is_empty(), "{:?}", harness.errors());
    assert_eq!(harness.active_streams(), 0);
    harness.close().await;
}

#[tokio::test]
async fn a_second_connection_carries_the_next_prompt() {
    let mut first = Harness::connected().await;
    first.initialize().await;
    let dir = workspace();
    let session = first.create_session(dir.path()).await;
    first.scripts.push_back(text_script("first"));
    run_prompt(&mut first, &session, "one").await;
    assert!(first
        .events
        .iter()
        .any(|event| event["type"] == "message" && event["text"] == "first"));
    let daemon = first.daemon();
    first.close().await;

    // A new connection binds the session on its next prompt. The session keeps
    // its agent, and the next prompt streams over the new connection instead
    // of the dead one.
    let mut second = Harness::reconnected(&daemon).await;
    second.initialize().await;
    second.scripts.push_back(text_script("second"));
    run_prompt(&mut second, &session, "two").await;
    assert!(
        second
            .events
            .iter()
            .any(|event| event["type"] == "message" && event["text"] == "second"),
        "the reply did not arrive on the new connection: {:?}",
        second.events
    );
    assert!(second.errors().is_empty(), "{:?}", second.errors());
    second.close().await;
}

#[tokio::test]
async fn another_connection_does_not_steal_or_clear_a_sessions_bridge() {
    let mut first = Harness::connected().await;
    first.initialize().await;
    let dir = workspace();
    let session = first.create_session(dir.path()).await;
    let daemon = first.daemon();

    // A second attach, as the app's folder browser opens, must not take the
    // session's link away from the connection that owns the run.
    let mut second = Harness::reconnected(&daemon).await;
    second.initialize().await;
    first.scripts.push_back(text_script("first"));
    run_prompt(&mut first, &session, "one").await;
    assert!(
        first
            .events
            .iter()
            .any(|event| event["type"] == "message" && event["text"] == "first"),
        "the reply did not arrive on the session connection: {:?}",
        first.events
    );
    assert!(
        second.requests.is_empty(),
        "another connection received the model request: {:?}",
        second.requests
    );

    // Closing the second connection leaves the session's link intact for the
    // next prompt on the first connection.
    second.close().await;
    first.scripts.push_back(text_script("again"));
    start_prompt(&mut first, &session, "two").await;
    first
        .wait_until(|harness| {
            harness
                .events
                .iter()
                .any(|event| event["type"] == "message" && event["text"] == "again")
        })
        .await;
    assert!(first.errors().is_empty(), "{:?}", first.errors());
    first.close().await;
}

#[tokio::test]
async fn the_workspace_is_locked_after_the_first_prompt() {
    let mut harness = Harness::connected().await;
    harness.initialize().await;
    let dir = workspace();
    let session = harness.create_session(dir.path()).await;
    harness.scripts.push_back(text_script("ready"));
    run_prompt(&mut harness, &session, "hi").await;

    let other = workspace();
    let response = harness
        .call(
            "workspace.set",
            json!({"session": session, "workspace": other.path()}),
        )
        .await;
    assert_eq!(response["error"]["code"], -32000, "{response}");
    assert_eq!(response["error"]["data"]["reason"], "workspace_locked");
    assert_eq!(
        response["error"]["message"],
        "the session workspace cannot change after its first prompt"
    );
    harness.close().await;
}

#[tokio::test]
async fn a_cancel_drops_the_queued_prompt_and_only_the_next_one_answers() {
    let mut harness = Harness::connected().await;
    harness.initialize().await;
    let dir = workspace();
    let session = harness.create_session(dir.path()).await;

    // The first run streams and never finishes on its own; the second is
    // queued behind it as Pi's follow-up.
    harness.scripts.push_back(partial_script("partial"));
    harness.scripts.push_back(text_script("second"));
    for text in ["one", "two"] {
        let response = harness
            .call("session.prompt", json!({"session": session, "text": text}))
            .await;
        assert_eq!(response["result"]["accepted"], true, "{response}");
    }
    harness.wait_for_event("delta").await;

    let cancelled = harness
        .call("session.cancel", json!({"session": session}))
        .await;
    assert_eq!(cancelled["result"]["cancelled"], true, "{cancelled}");
    harness.wait_for_event("settled").await;

    // The running stream was cancelled on the provider side.
    assert_eq!(harness.cancels.len(), 1, "{:?}", harness.cancels);
    assert_eq!(harness.cancels[0]["streamId"], "m-1");
    assert_eq!(harness.active_streams(), 0);

    // Nothing queued runs on its own. The queued prompt never reached the
    // model either: only the cancelled run took a stream, and the script
    // waiting for the queued prompt is still unused.
    harness.drain(QUIET).await;
    assert_eq!(harness.requests.len(), 1, "{:?}", harness.requests);
    assert_eq!(harness.requests[0]["streamId"], "m-1");
    assert_eq!(
        harness.scripts.len(),
        1,
        "the queued prompt reached the model: {:?}",
        harness.requests
    );
    assert!(
        !harness
            .events
            .iter()
            .any(|event| event["type"] == "message"),
        "a cancelled conversation produced a reply: {:?}",
        harness.events
    );

    // A second cancel has nothing left to stop, so it says so.
    let again = harness
        .call("session.cancel", json!({"session": session}))
        .await;
    assert_eq!(again["result"]["cancelled"], false, "{again}");

    // The next prompt is the only one that answers, and the request ids show
    // the dropped prompt never took a stream of its own.
    harness.scripts.clear();
    harness.scripts.push_back(text_script("third"));
    let response = harness
        .call(
            "session.prompt",
            json!({"session": session, "text": "three"}),
        )
        .await;
    assert_eq!(response["result"]["accepted"], true, "{response}");
    harness
        .wait_until(|harness| {
            harness
                .events
                .iter()
                .any(|event| event["type"] == "message" && event["text"] == "third")
        })
        .await;
    harness.drain(QUIET).await;

    let stream_ids: Vec<&str> = harness
        .requests
        .iter()
        .filter_map(|request| request["streamId"].as_str())
        .collect();
    assert_eq!(stream_ids, vec!["m-1", "m-2"], "{:?}", harness.requests);
    let messages: Vec<&Value> = harness
        .events
        .iter()
        .filter(|event| event["type"] == "message")
        .collect();
    assert_eq!(
        messages.len(),
        1,
        "more than one prompt answered: {:?}",
        harness.events
    );
    assert_eq!(messages[0]["text"], "third");
    assert!(
        !harness.events.iter().any(|event| event["text"] == "second"),
        "the cancelled queued prompt answered: {:?}",
        harness.events
    );
    harness.close().await;
}

#[tokio::test]
async fn an_empty_reply_reports_no_reply_before_it_settles() {
    let mut harness = Harness::connected().await;
    harness.initialize().await;
    let dir = workspace();
    let session = harness.create_session(dir.path()).await;

    harness.scripts.push_back(vec![
        json!({"type": "start", "message": assistant_message("", "stop")}),
        json!({"type": "done", "message": assistant_message("", "stop")}),
    ]);
    run_prompt(&mut harness, &session, "say nothing").await;

    assert_eq!(harness.event_types(), vec!["error", "settled"]);
    assert_eq!(harness.events[0]["code"], "no-reply");
    assert_eq!(harness.events[0]["message"], "the model returned no reply");
    assert_eq!(harness.events[1]["aborted"], false);
    harness.close().await;
}

#[tokio::test]
async fn a_reconnect_mid_run_does_not_wedge_the_next_prompt() {
    let mut first = Harness::connected().await;
    first.initialize().await;
    let dir = workspace();
    let session = first.create_session(dir.path()).await;

    // A run that streams and never ends, then the connection dies.
    first.scripts.push_back(partial_script("partial"));
    let response = first
        .call("session.prompt", json!({"session": session, "text": "one"}))
        .await;
    assert_eq!(response["result"]["accepted"], true);
    first.wait_for_event("delta").await;
    let daemon = first.daemon();
    first.close().await;

    // The dead connection's stream is closed at the connection end, so the
    // queued prompt on the new connection does not wait out the idle window.
    let mut second = Harness::reconnected(&daemon).await;
    second.initialize().await;
    second.scripts.push_back(text_script("after"));
    let completed = tokio::time::timeout(Duration::from_secs(15), async {
        let response = second
            .call(
                "session.prompt",
                json!({"session": session, "text": "after"}),
            )
            .await;
        assert_eq!(response["result"]["accepted"], true, "{response}");
        second.wait_for_event("message").await;
    })
    .await;
    assert!(
        completed.is_ok(),
        "a reconnect mid-run kept the next prompt waiting: {:?}",
        second.events
    );
    let message = second
        .events
        .iter()
        .find(|event| event["type"] == "message")
        .expect("a reply");
    assert_eq!(message["text"], "after");
    second.close().await;
}

#[tokio::test]
async fn seeded_history_precedes_the_new_prompt_in_the_model_context() {
    let mut harness = Harness::connected().await;
    harness.initialize().await;
    let dir = workspace();
    let created = harness
        .create_session_with_history(
            dir.path(),
            json!([
                { "role": "user", "text": "earlier question" },
                { "role": "assistant", "text": "earlier answer" },
            ]),
        )
        .await;
    let session = created["result"]["id"]
        .as_str()
        .unwrap_or_else(|| panic!("session.create failed: {created}"))
        .to_owned();

    harness.scripts.push_back(text_script("new answer"));
    run_prompt(&mut harness, &session, "new question").await;
    harness.wait_for_event("message").await;

    let messages = harness.requests[0]["context"]["messages"]
        .as_array()
        .expect("the model request carried messages");
    // The build adds one system message; the transcript follows it.
    let transcript: Vec<&Value> = messages
        .iter()
        .filter(|message| message["role"] != "system")
        .collect();
    assert_eq!(transcript.len(), 3, "{transcript:?}");
    assert_eq!(transcript[0]["role"], "user");
    assert_eq!(transcript[0]["content"][0]["text"], "earlier question");
    assert_eq!(transcript[1]["role"], "assistant");
    assert_eq!(transcript[1]["content"][0]["text"], "earlier answer");
    assert_eq!(transcript[2]["role"], "user");
    assert_eq!(transcript[2]["content"][0]["text"], "new question");
    harness.close().await;
}

#[tokio::test]
async fn an_absent_history_sends_only_the_new_prompt() {
    let mut harness = Harness::connected().await;
    harness.initialize().await;
    let dir = workspace();
    let session = harness.create_session(dir.path()).await;

    harness.scripts.push_back(text_script("answer"));
    run_prompt(&mut harness, &session, "only question").await;
    harness.wait_for_event("message").await;

    let messages = harness.requests[0]["context"]["messages"]
        .as_array()
        .expect("the model request carried messages");
    let transcript: Vec<&Value> = messages
        .iter()
        .filter(|message| message["role"] != "system")
        .collect();
    assert_eq!(transcript.len(), 1, "{transcript:?}");
    assert_eq!(transcript[0]["role"], "user");
    assert_eq!(transcript[0]["content"][0]["text"], "only question");
    harness.close().await;
}

#[tokio::test]
async fn a_refused_history_creates_no_session() {
    let mut harness = Harness::connected().await;
    harness.initialize().await;
    let dir = workspace();

    let bad_role = harness
        .create_session_with_history(
            dir.path(),
            json!([{ "role": "system", "text": "you are helpful" }]),
        )
        .await;
    assert_eq!(bad_role["error"]["code"], -32602, "{bad_role}");

    let empty_text = harness
        .create_session_with_history(dir.path(), json!([{ "role": "user", "text": "  " }]))
        .await;
    assert_eq!(empty_text["error"]["code"], -32602, "{empty_text}");

    let too_many: Vec<Value> = (0..201)
        .map(|index| {
            let role = if index % 2 == 0 { "user" } else { "assistant" };
            json!({ "role": role, "text": "hi" })
        })
        .collect();
    let many = harness
        .create_session_with_history(dir.path(), Value::from(too_many))
        .await;
    assert_eq!(many["error"]["code"], -32013, "{many}");

    let one_too_long = "x".repeat(100_001);
    let long = harness
        .create_session_with_history(
            dir.path(),
            json!([{ "role": "user", "text": one_too_long }]),
        )
        .await;
    assert_eq!(long["error"]["code"], -32013, "{long}");

    let mut too_large = Vec::new();
    for _ in 0..3 {
        too_large.push(json!({ "role": "user", "text": "x".repeat(70_000) }));
    }
    let total = harness
        .create_session_with_history(dir.path(), Value::from(too_large))
        .await;
    assert_eq!(total["error"]["code"], -32013, "{total}");

    let listed = harness.call("session.list", json!({})).await;
    assert_eq!(
        listed["result"]["sessions"].as_array().map(Vec::len),
        Some(0),
        "{listed}"
    );
    harness.close().await;
}

#[tokio::test]
async fn seeding_history_emits_no_event_and_no_model_request() {
    let mut harness = Harness::connected().await;
    harness.initialize().await;
    let dir = workspace();
    harness
        .create_session_with_history(
            dir.path(),
            json!([
                { "role": "user", "text": "earlier question" },
                { "role": "assistant", "text": "earlier answer" },
            ]),
        )
        .await;

    let lines = harness.drain(QUIET).await;
    assert!(lines.is_empty(), "seeding wrote to the wire: {lines:?}");
    assert!(
        harness.requests.is_empty(),
        "seeding requested a model: {:?}",
        harness.requests
    );
    assert!(
        harness.events.is_empty(),
        "seeding emitted an event: {:?}",
        harness.events
    );
    harness.close().await;
}
