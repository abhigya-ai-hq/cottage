//! One Pi agent per daemon session, for a remote conversation.
//!
//! The daemon never talks to a model provider. Every stream goes back to the
//! app that started the attach, over the `model.request` / `model.event` /
//! `model.cancel` notifications, and the app runs it with the person's own
//! credentials.
//!
//! Two things follow from that and are deliberate:
//!
//! - the model is fixed. The client cannot name a provider, a model, or a base
//!   URL, because the app owns the choice. `model` travels in the request for
//!   bookkeeping only.
//! - there is no unsandboxed shell. The six file tools always run behind the
//!   workspace descriptor. `bash` is added only when [`cottage_security::sandbox::detect`]
//!   reports a backend: the command is parsed, evaluated against the built-in
//!   rule floor, and run through [`cottage_runtime::SandboxedBashOperations`],
//!   which refuses to start anything without isolation. On a host with no
//!   backend the tool is absent, not run raw.
//!
//! Every command the rules ask about, and every remote `write` or `edit`, is
//! approved in the local app. The daemon emits one `permission` event per call
//! and waits for `session.approval_reply`; a denial, a timeout, a cancel, or a
//! dropped connection means no spawn and no file changed. The rule floor is
//! the built-in set only: a remote session has no saved rules and no
//! allow-always. Every bash call, including one that never spawned, sends one
//! `receipt` event, which the app shows in the row it already has for a local
//! call.
//!
//! The agent is built lazily, on a session's first prompt, because building it
//! needs a connection that can carry its streams. It holds the [`Link`], not
//! one bridge, so a session outlives its connection: its workspace and
//! transcript stay, and the next prompt's stream and events resolve the bridge
//! that is attached then. A stream already in flight when the connection goes
//! away fails with a fixed error rather than hanging.

use std::path::Path;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::{Duration, SystemTime};

use async_trait::async_trait;
use cottage_runtime::{ReceiptSink, SandboxedBashOperations, ShellApprovalRequest, ShellApprover};
use cottage_security::sandbox::{self, SandboxCapability, SandboxKind};
use cottage_security::{
    rules_for_command, Effect, PermissionMode, PermissionModeCell, Rule, RuleStore,
};
use futures_util::FutureExt;
use pi_ai::{
    AssistantContent, AssistantMessage, AssistantMessageEvent, AssistantMessageStream, Context,
    Message, Model, StopReason, StreamFn, StreamOptions, ThinkingLevel, UserMessage,
};
use pi_coding_agent::agent_session::{AgentSession, AgentSessionOptions};
use pi_coding_agent::extensions::{Extension, NoUi};
use pi_coding_agent::models::{ModelRegistry, StaticKeys};
use pi_coding_agent::session::SessionManager;
use pi_coding_agent::tools::{BashOperations, ExecError, ExecOptions, ToolsOptions};
use pi_coding_agent::SessionMessage;
use serde_json::{json, Map, Value};
use tokio_util::sync::CancellationToken;

use crate::events::{
    PermissionPayload, RemoteReceiptSink, SessionEvents, CODE_RUN_FAILED, MESSAGE_RUN_FAILED,
    MESSAGE_USAGE_DENIED,
};
use crate::gate::RemoteWriteGate;
use crate::link::Link;
use crate::rules::{fresh_origin, RuleAdmin};
use crate::session::{Approvals, RunSignal, Session};
use crate::web::{RemoteWebBackend, WebToolSet};

/// The provider name of the fixed model.
pub const MODEL_PROVIDER: &str = "cottage";
/// The id of the fixed model.
pub const MODEL_ID: &str = "cottage-remote";
/// The API key the fixed model is registered under. It names the daemon's own
/// stream function, not a vendor.
pub const MODEL_API: &str = "cottage-remote";
/// The fixed model's context window, in tokens.
pub const MODEL_CONTEXT_WINDOW: u64 = 131_072;
/// The fixed model's output cap, in tokens.
pub const MODEL_MAX_TOKENS: u64 = 8_192;

/// The only built-in tools a remote session gets, in the order the prompt
/// lists them.
///
/// No `powershell`. `bash` is appended only when the host has a sandbox
/// backend; see [`tools_for`].
pub const BUILTIN_TOOLS: [&str; 6] = ["read", "edit", "write", "grep", "find", "ls"];

/// The shell tool, offered only with a sandbox behind it.
pub const BASH_TOOL: &str = "bash";

/// How long the daemon waits for the app to answer one command.
///
/// The app's card counts down the same window, so a card and its wait end
/// together.
pub const APPROVAL_TIMEOUT_MS: u64 = 120_000;

/// The built-in tools for one build.
///
/// Bash is included only for a real backend: with [`SandboxKind::None`] there
/// is no way to run a command behind isolation, so the tool is absent rather
/// than run raw.
pub fn tools_for(kind: SandboxKind) -> Vec<&'static str> {
    let mut tools: Vec<&'static str> = BUILTIN_TOOLS.to_vec();
    if kind != SandboxKind::None {
        tools.push(BASH_TOOL);
    }
    tools
}

/// The fixed failure for a workspace the policy refuses.
pub const WORKSPACE_UNUSABLE: &str = "session workspace is not usable";
/// The fixed failure for a workspace that exists but cannot be opened.
pub const WORKSPACE_UNOPENABLE: &str = "session workspace could not be opened";
/// The fixed failure for an agent Pi would not start.
pub const SESSION_UNUSABLE: &str = "the agent session could not be started";
/// The fixed failure for a stream that ended without a result.
pub const STREAM_FAILED: &str = "the model stream failed";
/// The fixed failure for a stream stopped by a cancellation.
pub const STREAM_CANCELLED: &str = "the model stream was cancelled";

/// The most one prompt's answer can wait for its idle point, in seconds.
pub const SHUTDOWN_TIMEOUT_SECS: u64 = 5;

/// Why an agent could not be built.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BuildError {
    /// The workspace policy refused the session's folder.
    Workspace,
    /// The workspace could not be opened for another reason.
    WorkspaceOpen,
    /// Pi refused the options.
    Session,
}

impl BuildError {
    /// The fixed message for this failure.
    pub fn message(self) -> &'static str {
        match self {
            Self::Workspace => WORKSPACE_UNUSABLE,
            Self::WorkspaceOpen => WORKSPACE_UNOPENABLE,
            Self::Session => SESSION_UNUSABLE,
        }
    }

    /// The typed reason carried in `error.data.reason`.
    pub fn reason(self) -> &'static str {
        match self {
            Self::Workspace => "workspace_unusable",
            Self::WorkspaceOpen => "workspace_unopenable",
            Self::Session => "session_unusable",
        }
    }
}

impl std::fmt::Display for BuildError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str(self.message())
    }
}

impl std::error::Error for BuildError {}

/// The model every remote session runs. The client cannot choose it.
pub fn fixed_model() -> Model {
    Model {
        id: MODEL_ID.to_string(),
        name: "Cottage".to_string(),
        api: MODEL_API.to_string(),
        provider: MODEL_PROVIDER.to_string(),
        base_url: String::new(),
        reasoning: false,
        input: vec![pi_ai::InputModality::Text],
        cost: Default::default(),
        context_window: MODEL_CONTEXT_WINDOW,
        max_tokens: MODEL_MAX_TOKENS,
        thinking_levels: Default::default(),
        headers: Default::default(),
        sampling_params: Default::default(),
        sampling_params_by_thinking_level: Default::default(),
        compat: Default::default(),
    }
}

/// Builds one session's agent, wired to the live connection link.
///
/// The caller stores the pair on the session and builds it once. Building it
/// twice would attach two agents to one folder.
pub async fn build(
    session: &Arc<Session>,
    link: Arc<Link>,
) -> Result<(Arc<AgentSession>, Arc<SessionEvents>), BuildError> {
    build_with(session, link, sandbox::detect).await
}

/// Builds the agent with an explicit capability probe.
///
/// The probe is called once, here, and once per command by the bash
/// operations. A test uses this to prove both builds without depending on the
/// host's sandbox.
pub async fn build_with(
    session: &Arc<Session>,
    link: Arc<Link>,
    detect: fn() -> SandboxCapability,
) -> Result<(Arc<AgentSession>, Arc<SessionEvents>), BuildError> {
    build_with_rules(session, link, detect, Arc::new(RuleAdmin::in_memory())).await
}

/// Builds the agent against the daemon's live rule store.
///
/// The daemon calls this with the store it loaded at start and serves the
/// `rules.*` methods from; a local test uses [`build`], which keeps its rules
/// in memory.
pub async fn build_with_rules(
    session: &Arc<Session>,
    link: Arc<Link>,
    detect: fn() -> SandboxCapability,
    rules: Arc<RuleAdmin>,
) -> Result<(Arc<AgentSession>, Arc<SessionEvents>), BuildError> {
    let workspace: PathBuf = session.workspace();
    let output_dir = session.output_dir().to_path_buf();
    let mut tool_options = ToolsOptions {
        output_dir: Some(output_dir.clone()),
        ..ToolsOptions::default()
    };
    let fs = cottage_runtime::attach_with_roots(
        &mut tool_options,
        &workspace,
        session.app_workspace_roots(),
    )
    .map_err(|error| {
        if cottage_runtime::is_policy_refusal(&error) {
            BuildError::Workspace
        } else {
            BuildError::WorkspaceOpen
        }
    })?;

    let capability = detect();
    let kind = if capability.kind != SandboxKind::None && owner_only(&output_dir) {
        capability.kind
    } else {
        SandboxKind::None
    };

    let signal = session.signal();
    let events = Arc::new(SessionEvents::new(
        session.id(),
        Arc::clone(&link),
        Arc::clone(&signal),
    ));

    // One approver for the whole session: bash and the write gate share its
    // pending set, its window, and its cancel.
    let approver = Arc::new(
        RemoteApprover::new(
            session.id().to_owned(),
            session.approvals(),
            Arc::clone(&events),
            Duration::from_millis(APPROVAL_TIMEOUT_MS),
        )
        .with_rules(Arc::clone(&rules)),
    );

    let permission = session.permission_mode();
    if kind != SandboxKind::None {
        // Every session reads the one live store, so a rule added now applies
        // to the next command without rebuilding the agent.
        let fixed = RuleStore::new(Vec::new()).map_err(|_| BuildError::Session)?;
        let receipts: Arc<dyn ReceiptSink> = Arc::new(RemoteReceiptSink::new(Arc::clone(&events)));
        let shell_approver: Arc<dyn ShellApprover> = Arc::<RemoteApprover>::clone(&approver);
        let operations = SandboxedBashOperations::new(
            fs,
            output_dir,
            Arc::new(fixed),
            shell_approver,
            receipts,
            permission.clone(),
            true,
        )
        .with_shared_rules(rules.shared())
        .with_detector(detect)
        // The mode was checked when the session was built; this keeps it true
        // for every command, including a folder replaced later.
        .with_temp_root_check(owner_only);
        tool_options.bash.operations = Some(Arc::new(operations));
    } else {
        // Pi constructs its built-in bash tool even when the tool is not
        // active, and with no operations it would fall back to the local
        // shell. Install a tool that refuses instead, so the local shell is
        // never the fallback in a remote session.
        tool_options.bash.operations = Some(Arc::new(UnavailableBash));
    }

    let models = ModelRegistry::new(Arc::new(StaticKeys::default()));
    let model = fixed_model();
    models.register_models([model.clone()]);
    models.register_api(
        MODEL_API,
        Arc::new(RemoteStreamFn::new(
            Arc::clone(&link),
            session.id().to_owned(),
            Arc::clone(&signal),
        )),
    );

    // Seeding only fills the manager's message list: no request, tool call, or
    // event is produced, because the agent is built from it afterwards.
    let mut session_manager = SessionManager::in_memory(workspace.to_string_lossy().into_owned());
    for message in session.seed_history() {
        let seeded = match message.role.as_str() {
            "user" => SessionMessage::Llm(Message::User(UserMessage::text(message.text.clone()))),
            "assistant" => SessionMessage::Llm(Message::Assistant(AssistantMessage {
                content: vec![AssistantContent::text(message.text.clone())],
                stop_reason: StopReason::Stop,
                ..AssistantMessage::empty(&model)
            })),
            // The server validates every role before a session is created.
            _ => continue,
        };
        session_manager.append_message(seeded);
    }

    let mut options =
        AgentSessionOptions::new(workspace.clone(), "Cottage", session_manager, models);
    options.model = Some(model);
    options.tool_options = tool_options;
    let base_tools: Vec<String> = tools_for(kind).into_iter().map(str::to_owned).collect();
    session.set_base_tools(base_tools.clone());
    options.builtin_tools = Some(base_tools);
    options.settings.default_thinking_level = Some(ThinkingLevel::Off);
    options.settings.retry.provider.max_retries = Some(0);
    options.project_trusted = false;
    options.settings_file = None;
    options.resources = Default::default();
    options.ui = Arc::new(NoUi);
    let web_tools = Arc::new(WebToolSet::new(Arc::new(RemoteWebBackend::new(
        Arc::clone(&link),
        session.id().to_owned(),
    ))));
    let write_gate = RemoteWriteGate::with_policy(
        Arc::clone(&approver),
        permission,
        Arc::clone(&rules),
        workspace.clone(),
    );
    options.extensions = vec![
        Arc::new(write_gate) as Arc<dyn Extension>,
        web_tools.extension(),
    ];

    let agent = AgentSession::new(options)
        .await
        .map_err(|_| BuildError::Session)?;
    let agent = Arc::new(agent);
    agent.set_active_tools(&session.desired_active_tools());
    let listener = Arc::clone(&events);
    agent.subscribe(move |event| listener.handle(event));
    Ok((agent, events))
}

/// True when the folder's permissions deny every other account.
///
/// The sandbox hands the session's temp root to every command as `TMPDIR`, so a
/// root another local user can read or write would widen the command's reach
/// beyond the workspace. The session creates it `0700`; this check is what makes
/// a pre-existing or replaced folder refuse bash instead of trusting it.
fn owner_only(path: &std::path::Path) -> bool {
    use std::os::unix::fs::PermissionsExt;
    std::fs::metadata(path)
        .map(|metadata| metadata.is_dir() && metadata.permissions().mode() & 0o077 == 0)
        .unwrap_or(false)
}

/// Asks the local app whether one tool call may run.
///
/// One request is one confirmation: the app answers with
/// `session.approval_reply`. A denial, a timeout, the call's cancellation, or a
/// connection change all answer `false`, and an answer that arrives after any
/// of them answers nothing. A dropped `ask` future removes its request as it
/// is dropped.
///
/// It holds the session id and the confirmations, not the session, so a built
/// agent never keeps its session alive.
pub struct RemoteApprover {
    session: String,
    approvals: Arc<Approvals>,
    events: Arc<SessionEvents>,
    timeout: Duration,
    /// The live user-rule store, present in the daemon.
    ///
    /// It is what makes "always allow this command" possible: the candidate
    /// rules are built here, carried with the request, and stored by the
    /// server only after the app answers with `remember`.
    rules: Option<Arc<RuleAdmin>>,
}

impl RemoteApprover {
    /// Builds the approver for one session.
    pub fn new(
        session: impl Into<String>,
        approvals: Arc<Approvals>,
        events: Arc<SessionEvents>,
        timeout: Duration,
    ) -> Self {
        Self {
            session: session.into(),
            approvals,
            events,
            timeout,
            rules: None,
        }
    }

    /// Replaces the confirmation window. A test uses a short one; a session
    /// always keeps the production value.
    #[doc(hidden)]
    pub fn with_timeout(mut self, timeout: Duration) -> Self {
        self.timeout = timeout;
        self
    }

    /// Lets this approver offer exact rules for a command.
    #[doc(hidden)]
    pub fn with_rules(mut self, rules: Arc<RuleAdmin>) -> Self {
        self.rules = Some(rules);
        self
    }

    /// Asks whether one tool call may run, and waits for the app's answer.
    pub async fn ask(&self, tool: &str, summary: String) -> bool {
        self.ask_with(tool, summary, None, Vec::new()).await
    }

    /// The one wait behind every approval.
    ///
    /// `cancel` is the call's own token, which only the shell has; a gate is
    /// denied by the daemon's cancel or stop, or by its future being dropped.
    /// `rules` are the exact commands a remember answer would store; they are
    /// empty for every tool that cannot produce one.
    async fn ask_with(
        &self,
        tool: &str,
        summary: String,
        cancel: Option<CancellationToken>,
        rules: Vec<Rule>,
    ) -> bool {
        // No connection means nobody can answer: deny before a request exists,
        // so nothing is left waiting for an app that is not there.
        if !self.events.connected() {
            return false;
        }
        let can_remember = !rules.is_empty();
        let (request_id, receiver) = self.approvals.begin_with(rules);
        // Even a dropped future (a cancelled tool call, an aborted run) takes
        // its request out of the map and answers it denied.
        let _pending = PendingApproval {
            approvals: Arc::clone(&self.approvals),
            request_id: request_id.clone(),
        };
        // Subscribed before the event is queued, so a clear that lands while
        // the event is on its way is still seen as a change.
        let mut changes = self.events.link_changes();
        self.events.permission(PermissionPayload {
            conversation_id: self.session.clone(),
            request_id,
            tool_name: tool.to_owned(),
            summary,
            timeout_ms: u64::try_from(self.timeout.as_millis()).unwrap_or(APPROVAL_TIMEOUT_MS),
            device_tool: false,
            can_remember,
        });
        // The link can drop between the check above and the queue write. The
        // event is then dropped with it, and no card will ever be answered.
        if !self.events.connected() {
            return false;
        }
        let cancelled = async move {
            match cancel {
                Some(token) => token.cancelled().await,
                None => std::future::pending().await,
            }
        };

        let decided = tokio::select! {
            biased;
            () = cancelled => None,
            _ = tokio::time::sleep(self.timeout) => None,
            // The card was delivered to a connection that is gone or replaced,
            // so this request can no longer be answered.
            _ = changes.changed() => None,
            answer = receiver => Some(answer.unwrap_or(false)),
        };
        decided.unwrap_or(false)
    }
}

/// Removes one confirmation when its wait ends, by answer, timeout, cancel, or
/// by the future being dropped.
struct PendingApproval {
    approvals: Arc<Approvals>,
    request_id: String,
}

impl Drop for PendingApproval {
    fn drop(&mut self) {
        // Already answered: the entry is gone and this sends nothing.
        self.approvals.resolve(&self.request_id, false);
    }
}

#[async_trait]
impl ShellApprover for RemoteApprover {
    // `async_trait` boxes the future and repeats the method's `must_use` on it.
    #[allow(clippy::double_must_use)]
    async fn approve(&self, request: ShellApprovalRequest) -> bool {
        let rules = match &self.rules {
            Some(_) => exact_rules(&request.command),
            None => Vec::new(),
        };
        self.ask_with(
            BASH_TOOL,
            request.command.clone(),
            Some(request.cancel.clone()),
            rules,
        )
        .await
    }
}

/// The exact rules an approved shell command would remember.
///
/// The parser decides: a dynamic, empty, or oversized command yields none, so
/// the card cannot offer an answer the store could not keep.
fn exact_rules(command: &str) -> Vec<Rule> {
    rules_for_command(
        command,
        Effect::Allow,
        &fresh_origin(),
        &crate::session::rfc3339(SystemTime::now()),
    )
    .unwrap_or_default()
}

/// The bash tool a session without a sandbox backend gets.
///
/// Pi constructs the tool whether or not it is active, and an absent
/// operations object means the local shell. This one refuses every call, so an
/// inactive or mistakenly activated tool can never run a command.
struct UnavailableBash;

#[async_trait]
impl BashOperations for UnavailableBash {
    // `async_trait` boxes the future and repeats the method's `must_use` on it.
    #[allow(clippy::double_must_use)]
    async fn exec(
        &self,
        _command: &str,
        _cwd: &Path,
        _options: ExecOptions,
    ) -> Result<Option<i32>, ExecError> {
        Err(ExecError::Failed(
            "bash is unavailable: no sandbox backend is available".to_string(),
        ))
    }
}

/// Runs one prompt to its settle, reporting a failure the run could not name
/// itself.
///
/// The bridge of an agent that a later connection replaced can fail its
/// streams. That is a broken reply, not a broken process: the run ends, the
/// session stays usable, and the app can prompt again.
pub fn spawn_prompt(agent: Arc<AgentSession>, events: Arc<SessionEvents>, text: String) {
    tokio::spawn(async move {
        let options = pi_coding_agent::PromptOptions {
            streaming_behavior: Some(pi_coding_agent::StreamingBehavior::FollowUp),
            expand: false,
            ..Default::default()
        };
        let outcome = std::panic::AssertUnwindSafe(agent.prompt(&text, options))
            .catch_unwind()
            .await;
        if !matches!(outcome, Ok(Ok(_))) {
            tracing::debug!(?outcome, "the prompt ended without a completed run");
            // Pi usually names the failure before it settles; this covers a
            // panic or a refusal that produced no events. `fail` refuses to
            // emit after a settle, so the wire never shows an error there.
            events.fail(CODE_RUN_FAILED, MESSAGE_RUN_FAILED);
        }
    });
}

/// A `StreamFn` that forwards each model stream to the local app.
///
/// The stream ends when the app sends a terminal event, when the bridge
/// refuses or closes, or when the run is cancelled. It never carries provider
/// text from a failure: the app's error text is replaced with a fixed reason,
/// because a provider message can quote the request.
#[derive(Clone)]
pub struct RemoteStreamFn {
    link: Arc<Link>,
    session: String,
    signal: Arc<RunSignal>,
}

impl std::fmt::Debug for RemoteStreamFn {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("RemoteStreamFn")
            .field("session", &self.session)
            .finish_non_exhaustive()
    }
}

impl RemoteStreamFn {
    /// Builds the provider for one daemon session.
    pub fn new(link: Arc<Link>, session: String, signal: Arc<RunSignal>) -> Self {
        Self {
            link,
            session,
            signal,
        }
    }
}

impl StreamFn for RemoteStreamFn {
    fn stream(
        &self,
        model: &Model,
        context: Context,
        options: StreamOptions,
    ) -> AssistantMessageStream {
        let (sender, stream) = AssistantMessageStream::channel();
        // A cancel recorded before this run reached the model is honoured
        // here, before a `model.request` can leave: Pi clears its own abort
        // flag when a run starts, so this check is what closes that window by
        // construction rather than by timing.
        if self.signal.take_cancelled() {
            let _ = sender.send(AssistantMessageEvent::Error {
                message: AssistantMessage::failed(
                    model,
                    pi_ai::StopReason::Aborted,
                    STREAM_CANCELLED,
                ),
            });
            return stream;
        }
        let session = self.session.clone();
        let link = Arc::clone(&self.link);
        let request_model = serde_json::to_value(model).unwrap_or_else(|_| json!({}));
        let request_context = json!({ "messages": context.messages });
        let fallback = model.clone();

        let spawned = tokio::runtime::Handle::try_current().map(|runtime| {
            runtime.spawn(async move {
                forward(
                    sender,
                    link,
                    session,
                    fallback,
                    options,
                    request_model,
                    request_context,
                )
                .await;
            })
        });
        if spawned.is_err() {
            // Outside a runtime there is no task to stream from, so the
            // response fails at once rather than waiting for an event that
            // will never come.
            let (error, stream) = AssistantMessageStream::channel();
            let _ = error.send(AssistantMessageEvent::Error {
                message: AssistantMessage::failed(model, pi_ai::StopReason::Error, STREAM_FAILED),
            });
            return stream;
        }
        stream
    }
}

/// The allowlisted request options, in the app's own camelCase names.
///
/// The list is closed on purpose: a new field reaches the app only when both
/// sides agree on it. After the app fills in its defaults it needs exactly
/// these.
fn stream_options(options: &StreamOptions) -> Value {
    let mut body = Map::new();
    if let Some(temperature) = options.temperature {
        body.insert("temperature".to_owned(), json!(temperature));
    }
    if let Some(max_tokens) = options.max_tokens {
        body.insert("maxTokens".to_owned(), json!(max_tokens));
    }
    if let Some(reasoning) = options.reasoning {
        body.insert("reasoning".to_owned(), json!(reasoning));
    }
    if let Some(session_id) = &options.session_id {
        body.insert("sessionId".to_owned(), json!(session_id));
    }
    if let Some(timeout_ms) = options.timeout_ms {
        body.insert("timeoutMs".to_owned(), json!(timeout_ms));
    }
    if let Some(max_retries) = options.max_retries {
        body.insert("maxRetries".to_owned(), json!(max_retries));
    }
    Value::Object(body)
}

/// Forwards one stream until it ends, and never leaves the channel open.
#[allow(clippy::too_many_arguments)]
async fn forward(
    sender: pi_ai::AssistantStreamSender,
    link: Arc<Link>,
    session: String,
    model: Model,
    options: StreamOptions,
    request_model: Value,
    request_context: Value,
) {
    let request_options = stream_options(&options);
    let cancel = options.cancel.clone();
    // Resolve the connection now: a stream opened after a reconnect goes to
    // the connection that is attached at this moment, not the one that built
    // the agent.
    let opened = match link.current() {
        Some(attached) => {
            attached
                .bridge()
                .open(&session, request_model, request_context, request_options)
        }
        None => Err(crate::model::BridgeError::Closed),
    };
    let mut stream = match opened {
        Ok(stream) => stream,
        Err(_) => {
            let _ = sender.send(AssistantMessageEvent::Error {
                message: AssistantMessage::failed(&model, pi_ai::StopReason::Error, STREAM_FAILED),
            });
            return;
        }
    };
    loop {
        tokio::select! {
            biased;
            () = cancel.cancelled() => {
                // Dropping the stream below sends exactly one `model.cancel`.
                let _ = sender.send(AssistantMessageEvent::Error {
                    message: AssistantMessage::failed(&model, pi_ai::StopReason::Aborted, STREAM_CANCELLED),
                });
                return;
            }
            next = stream.next() => {
                let Some(value) = next else {
                    let _ = sender.send(AssistantMessageEvent::Error {
                        message: AssistantMessage::failed(&model, pi_ai::StopReason::Error, STREAM_FAILED),
                    });
                    return;
                };
                let Ok(event) = serde_json::from_value::<AssistantMessageEvent>(value) else {
                    let _ = sender.send(AssistantMessageEvent::Error {
                        message: AssistantMessage::failed(&model, pi_ai::StopReason::Error, STREAM_FAILED),
                    });
                    return;
                };
                let terminal = event.is_terminal();
                let event = sanitise(event);
                if sender.send(event).is_err() {
                    return;
                }
                if terminal {
                    return;
                }
            }
        }
    }
}

/// Replaces a provider's failure text with a fixed reason.
///
/// The stop reason is kept when it is `Aborted`, which happened because this
/// run was cancelled, and forced to `Error` otherwise.
fn sanitise(event: AssistantMessageEvent) -> AssistantMessageEvent {
    match event {
        AssistantMessageEvent::Error { mut message } => {
            let preserved = if message.stop_reason == pi_ai::StopReason::Aborted {
                STREAM_FAILED
            } else if message.error_message.as_deref() == Some(MESSAGE_USAGE_DENIED) {
                MESSAGE_USAGE_DENIED
            } else {
                STREAM_FAILED
            };
            message.error_message = Some(preserved.to_owned());
            if message.stop_reason != pi_ai::StopReason::Aborted {
                message.stop_reason = pi_ai::StopReason::Error;
            }
            AssistantMessageEvent::Error { message }
        }
        other => other,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::model::{BridgeLimits, ModelBridge};
    use crate::session::{SessionRegistry, SESSION_IDLE_TIMEOUT};
    use cottage_security::{evaluate_shell, parse, Decision, Scope, ShellContext};
    use pi_ai::{Context, StreamOptions};
    use pi_coding_agent::tools::{BashOperations, ExecOptions};
    use tokio_util::sync::CancellationToken;

    /// A link whose notifications this test can read.
    fn observable_link() -> (Arc<Link>, u64, tokio::sync::mpsc::Receiver<Value>) {
        let (outbound, _inbound) = tokio::sync::mpsc::channel(8);
        let (notifications, queue) = tokio::sync::mpsc::channel(8);
        let link = Arc::new(Link::new());
        let generation = link.attach(
            ModelBridge::new(outbound, BridgeLimits::default()),
            notifications,
        );
        (link, generation, queue)
    }

    fn approval_request(command: &str, dir: &tempfile::TempDir) -> ShellApprovalRequest {
        ShellApprovalRequest {
            command: command.to_string(),
            cwd: dir.path().to_path_buf(),
            reason: "no matching rule".to_string(),
            cancel: CancellationToken::new(),
        }
    }

    /// The production approver for one session and event sink.
    fn approver(session: &Arc<Session>, events: &Arc<SessionEvents>) -> RemoteApprover {
        RemoteApprover::new(
            session.id().to_owned(),
            session.approvals(),
            Arc::clone(events),
            Duration::from_millis(APPROVAL_TIMEOUT_MS),
        )
    }

    /// A detector that reports a backend without probing the host.
    fn seatbelt() -> SandboxCapability {
        SandboxCapability {
            kind: SandboxKind::Seatbelt,
            filesystem_only: false,
            no_network: true,
            detail: "injected by a test".to_string(),
        }
    }

    /// A detector that reports no backend, whatever the host has.
    fn no_sandbox() -> SandboxCapability {
        SandboxCapability {
            kind: SandboxKind::None,
            filesystem_only: false,
            no_network: false,
            detail: "injected by a test".to_string(),
        }
    }

    #[test]
    fn bash_is_offered_only_with_a_backend() {
        assert_eq!(tools_for(SandboxKind::None), BUILTIN_TOOLS.to_vec());
        for kind in [
            SandboxKind::Seatbelt,
            SandboxKind::Bwrap,
            SandboxKind::Landlock,
        ] {
            let tools = tools_for(kind);
            assert_eq!(tools.len(), 7, "{kind:?}");
            assert_eq!(tools.last(), Some(&BASH_TOOL));
        }
    }

    #[test]
    fn the_daemon_floor_denies_before_an_approval() {
        let workspace = tempfile::tempdir().expect("workspace");
        let temp = tempfile::tempdir().expect("temp root");
        let rules = RuleStore::new(Vec::new()).expect("the floor builds");
        let root = workspace.path().canonicalize().expect("canonical");
        let context = ShellContext {
            workspace: &root,
            temp_root: temp.path(),
        };

        // The floor is not the sandbox, but it still keeps the obvious
        // escalations away from the app's card.
        let sudo = parse("sudo true").expect("parse");
        assert!(matches!(
            evaluate_shell(rules.rules(), &sudo, &context),
            Decision::Denied { .. }
        ));

        // A redirect outside both roots is refused by the same evaluation, so
        // it never reaches the approver.
        let redirect = parse("echo x > /etc/cottage-outside").expect("parse");
        assert!(matches!(
            evaluate_shell(rules.rules(), &redirect, &context),
            Decision::Denied { .. }
        ));
    }

    #[test]
    fn only_an_owner_only_temp_root_is_usable() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().expect("dir");
        std::fs::set_permissions(dir.path(), std::fs::Permissions::from_mode(0o700)).expect("mode");
        assert!(owner_only(dir.path()), "a 0700 root was refused");
        std::fs::set_permissions(dir.path(), std::fs::Permissions::from_mode(0o750)).expect("mode");
        assert!(
            !owner_only(dir.path()),
            "a group-readable root was accepted"
        );
        std::fs::set_permissions(dir.path(), std::fs::Permissions::from_mode(0o707)).expect("mode");
        assert!(
            !owner_only(dir.path()),
            "a world-writable root was accepted"
        );
    }

    #[test]
    fn an_exact_command_yields_one_rule_per_segment_and_dynamic_none() {
        let rules = exact_rules("git status && echo done");
        assert_eq!(rules.len(), 2);
        assert_eq!(rules[0].pattern, vec!["git", "status"]);
        assert_eq!(rules[1].pattern, vec!["echo", "done"]);
        assert!(rules.iter().all(|rule| rule.scope == Scope::User));
        assert!(rules.iter().all(|rule| rule.effect == Effect::Allow));
        assert!(exact_rules("echo $HOME").is_empty());
        assert!(exact_rules("   ").is_empty());
    }

    #[tokio::test]
    async fn an_approved_command_answers_the_app_and_runs_in_the_workspace() {
        let dir = tempfile::tempdir().expect("workspace");
        let registry = SessionRegistry::new(SESSION_IDLE_TIMEOUT);
        let session = registry
            .create(dir.path(), Vec::new())
            .expect("a session opens");
        let (link, _generation, mut queue) = observable_link();
        let events = Arc::new(SessionEvents::new(
            session.id(),
            Arc::clone(&link),
            session.signal(),
        ));
        let approver = Arc::new(approver(&session, &events));

        let request = approval_request("echo hi", &dir);
        let waiting = tokio::spawn(async move { approver.approve(request).await });

        // The app sees one confirmation naming the exact command.
        let frame = tokio::time::timeout(Duration::from_secs(2), queue.recv())
            .await
            .expect("the permission event arrives")
            .expect("a frame");
        let event = &frame["params"]["event"];
        assert_eq!(event["type"], "permission");
        assert_eq!(event["conversationId"], session.id());
        assert_eq!(event["toolName"], "bash");
        assert_eq!(event["summary"], "echo hi");
        assert_eq!(event["timeoutMs"], 120_000);
        assert_eq!(event["deviceTool"], false);
        assert_eq!(event["canRemember"], false);
        assert_eq!(frame["params"]["session"], session.id());
        let request_id = event["requestId"].as_str().expect("a request id");

        assert!(session.resolve_approval(request_id, true));
        assert!(
            tokio::time::timeout(Duration::from_secs(2), waiting)
                .await
                .expect("the approval ends")
                .expect("the task joins"),
            "an approved command was denied"
        );
    }

    #[tokio::test]
    async fn a_denied_command_answers_false_and_runs_nothing() {
        let dir = tempfile::tempdir().expect("workspace");
        let registry = SessionRegistry::new(SESSION_IDLE_TIMEOUT);
        let session = registry
            .create(dir.path(), Vec::new())
            .expect("a session opens");
        let (link, _generation, mut queue) = observable_link();
        let events = Arc::new(SessionEvents::new(
            session.id(),
            Arc::clone(&link),
            session.signal(),
        ));
        let approver = Arc::new(approver(&session, &events));

        let marker = dir.path().join("marker.txt");
        let request = approval_request("touch marker.txt", &dir);
        let waiting = tokio::spawn(async move { approver.approve(request).await });

        let frame = tokio::time::timeout(Duration::from_secs(2), queue.recv())
            .await
            .expect("the permission event arrives")
            .expect("a frame");
        let request_id = frame["params"]["event"]["requestId"]
            .as_str()
            .expect("a request id");
        assert!(session.resolve_approval(request_id, false));
        assert!(
            !tokio::time::timeout(Duration::from_secs(2), waiting)
                .await
                .expect("the approval ends")
                .expect("the task joins"),
            "a denied command was approved"
        );
        assert!(!marker.exists(), "a denied command still ran");
    }

    #[tokio::test]
    async fn a_cleared_link_denies_a_waiting_command() {
        let dir = tempfile::tempdir().expect("workspace");
        let registry = SessionRegistry::new(SESSION_IDLE_TIMEOUT);
        let session = registry
            .create(dir.path(), Vec::new())
            .expect("a session opens");
        let (link, generation, mut queue) = observable_link();
        let events = Arc::new(SessionEvents::new(
            session.id(),
            Arc::clone(&link),
            session.signal(),
        ));
        let approver = Arc::new(approver(&session, &events));

        let request = approval_request("echo hi", &dir);
        let waiting = tokio::spawn(async move { approver.approve(request).await });
        let _ = tokio::time::timeout(Duration::from_secs(2), queue.recv())
            .await
            .expect("the permission event arrives");

        // The connection that carried the card is gone, so nobody can answer.
        link.clear(generation);
        assert!(
            !tokio::time::timeout(Duration::from_secs(2), waiting)
                .await
                .expect("the approval ends")
                .expect("the task joins"),
            "a command survived the loss of its connection"
        );
    }

    #[tokio::test]
    async fn without_a_connection_no_request_is_registered() {
        let dir = tempfile::tempdir().expect("workspace");
        let registry = SessionRegistry::new(SESSION_IDLE_TIMEOUT);
        let session = registry
            .create(dir.path(), Vec::new())
            .expect("a session opens");
        let link = Arc::new(Link::new());
        let events = Arc::new(SessionEvents::new(
            session.id(),
            Arc::clone(&link),
            session.signal(),
        ));
        let approver = approver(&session, &events);

        assert!(!approver.approve(approval_request("echo hi", &dir)).await);
        // The id space did not advance: nothing is waiting on the app.
        assert!(!session.resolve_approval("ap-1", true));
    }

    #[tokio::test]
    async fn a_cancelled_wait_denies_and_leaves_no_sender() {
        let dir = tempfile::tempdir().expect("workspace");
        let registry = SessionRegistry::new(SESSION_IDLE_TIMEOUT);
        let session = registry
            .create(dir.path(), Vec::new())
            .expect("a session opens");
        let (link, _generation, mut queue) = observable_link();
        let events = Arc::new(SessionEvents::new(
            session.id(),
            Arc::clone(&link),
            session.signal(),
        ));
        let approver = Arc::new(approver(&session, &events));

        let cancel = CancellationToken::new();
        let request = ShellApprovalRequest {
            command: "echo hi".to_string(),
            cwd: dir.path().to_path_buf(),
            reason: "no matching rule".to_string(),
            cancel: cancel.clone(),
        };
        let waiting = tokio::spawn(async move { approver.approve(request).await });
        let frame = tokio::time::timeout(Duration::from_secs(2), queue.recv())
            .await
            .expect("the permission event arrives")
            .expect("a frame");
        let request_id = frame["params"]["event"]["requestId"]
            .as_str()
            .expect("a request id")
            .to_owned();

        cancel.cancel();
        assert!(!tokio::time::timeout(Duration::from_secs(2), waiting)
            .await
            .expect("the approval ends")
            .expect("the task joins"));
        // The wait removed its request, so a late yes answers nothing.
        assert!(!session.resolve_approval(&request_id, true));
    }

    #[tokio::test]
    async fn an_expired_approval_denies_and_spawns_nothing() {
        let dir = tempfile::tempdir().expect("workspace");
        let registry = SessionRegistry::new(SESSION_IDLE_TIMEOUT);
        let session = registry
            .create(dir.path(), Vec::new())
            .expect("a session opens");
        let (link, _generation, mut queue) = observable_link();
        let events = Arc::new(SessionEvents::new(
            session.id(),
            Arc::clone(&link),
            session.signal(),
        ));
        // A short window stands in for the production 120 seconds.
        let approver =
            Arc::new(approver(&session, &events).with_timeout(Duration::from_millis(50)));
        let operations = Arc::new(
            SandboxedBashOperations::new(
                session.fs(),
                session.output_dir().to_path_buf(),
                Arc::new(RuleStore::new(Vec::new()).expect("the floor builds")),
                approver,
                Arc::new(RemoteReceiptSink::new(Arc::clone(&events))) as Arc<dyn ReceiptSink>,
                Arc::new(PermissionModeCell::new(PermissionMode::Ask)),
                true,
            )
            .with_temp_root_check(owner_only),
        );

        let marker = dir.path().join("marker.txt");
        let result = operations
            .exec(
                "touch marker.txt",
                &session.workspace(),
                ExecOptions {
                    on_data: Arc::new(|_chunk: &[u8]| {}),
                    cancel: CancellationToken::new(),
                    timeout: Some(5.0),
                    env: None,
                },
            )
            .await;
        assert!(result.is_err(), "an expired approval ran the command");
        assert!(
            !marker.exists(),
            "an expired approval still ran the command"
        );

        // The card was shown, and the request it named is gone.
        let frame = tokio::time::timeout(Duration::from_secs(2), queue.recv())
            .await
            .expect("the permission event was queued")
            .expect("a frame");
        let request_id = frame["params"]["event"]["requestId"]
            .as_str()
            .expect("a request id");
        assert!(!session.resolve_approval(request_id, true));
        assert_eq!(session.approvals().pending_len(), 0, "a request leaked");
    }

    #[tokio::test]
    async fn a_dropped_approval_wait_removes_its_request() {
        let dir = tempfile::tempdir().expect("workspace");
        let registry = SessionRegistry::new(SESSION_IDLE_TIMEOUT);
        let session = registry
            .create(dir.path(), Vec::new())
            .expect("a session opens");
        let (link, _generation, mut queue) = observable_link();
        let events = Arc::new(SessionEvents::new(
            session.id(),
            Arc::clone(&link),
            session.signal(),
        ));
        let approver = Arc::new(approver(&session, &events));
        let waiting =
            tokio::spawn(async move { approver.approve(approval_request("echo hi", &dir)).await });
        let frame = tokio::time::timeout(Duration::from_secs(2), queue.recv())
            .await
            .expect("the permission event arrives")
            .expect("a frame");
        let request_id = frame["params"]["event"]["requestId"]
            .as_str()
            .expect("a request id")
            .to_owned();
        assert_eq!(session.approvals().pending_len(), 1);

        // A cancelled call drops the approve future instead of letting it
        // return; the guard must still take the request out.
        waiting.abort();
        let _ = waiting.await;
        assert_eq!(
            session.approvals().pending_len(),
            0,
            "a dropped wait left its request behind"
        );
        assert!(!session.resolve_approval(&request_id, true));
    }

    #[tokio::test]
    async fn a_build_without_a_backend_offers_only_the_file_tools() {
        let dir = tempfile::tempdir().expect("workspace");
        let registry = SessionRegistry::new(SESSION_IDLE_TIMEOUT);
        let session = registry
            .create(dir.path(), Vec::new())
            .expect("a session opens");

        let (agent, _events) = build_with(&session, Arc::new(Link::new()), no_sandbox)
            .await
            .expect("the agent builds");

        let mut tools = agent.active_tools();
        tools.sort();
        let mut expected: Vec<String> = BUILTIN_TOOLS
            .iter()
            .map(|tool| (*tool).to_owned())
            .collect();
        expected.sort();
        assert_eq!(tools, expected, "a no-sandbox build offered bash");
    }

    #[tokio::test]
    async fn a_build_on_a_host_with_a_backend_offers_bash() {
        if sandbox::detect().kind == SandboxKind::None {
            return;
        }
        let dir = tempfile::tempdir().expect("workspace");
        let registry = SessionRegistry::new(SESSION_IDLE_TIMEOUT);
        let session = registry
            .create(dir.path(), Vec::new())
            .expect("a session opens");

        let (agent, _events) = build_with(&session, Arc::new(Link::new()), sandbox::detect)
            .await
            .expect("the agent builds");

        let tools = agent.active_tools();
        assert_eq!(
            tools.len(),
            7,
            "a sandboxed build was missing bash: {tools:?}"
        );
        assert!(tools.iter().any(|tool| tool.as_str() == BASH_TOOL));
    }

    #[tokio::test]
    async fn dropping_the_last_session_arc_removes_its_output_folder() {
        let dir = tempfile::tempdir().expect("workspace");
        let registry = SessionRegistry::new(SESSION_IDLE_TIMEOUT);
        let session = registry
            .create(dir.path(), Vec::new())
            .expect("a session opens");
        let output = session.output_dir().to_path_buf();

        // A built agent holds the sandboxed bash operations, which hold the
        // approver. None of them may hold the session, or this drop never runs.
        let (agent, events) = build_with(&session, Arc::new(Link::new()), seatbelt)
            .await
            .expect("the agent builds");
        session.attach_agent(agent, events);
        drop(registry);
        drop(session);

        assert!(
            !output.exists(),
            "a built agent kept its session alive and the folder behind"
        );
    }

    #[tokio::test]
    async fn the_unsandboxed_fallback_refuses_every_command() {
        let error = UnavailableBash
            .exec(
                "echo hi",
                Path::new("/"),
                ExecOptions {
                    on_data: Arc::new(|_chunk: &[u8]| {}),
                    cancel: CancellationToken::new(),
                    timeout: Some(1.0),
                    env: None,
                },
            )
            .await
            .expect_err("the fallback ran a command");
        match error {
            ExecError::Failed(message) => {
                assert!(message.contains("no sandbox backend"), "{message}")
            }
            other => panic!("unexpected error: {other:?}"),
        }
    }

    #[tokio::test]
    async fn a_widened_temp_root_is_refused_before_a_card_or_a_spawn() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().expect("workspace");
        let registry = SessionRegistry::new(SESSION_IDLE_TIMEOUT);
        let session = registry
            .create(dir.path(), Vec::new())
            .expect("a session opens");
        let (link, _generation, mut queue) = observable_link();
        let events = Arc::new(SessionEvents::new(
            session.id(),
            Arc::clone(&link),
            session.signal(),
        ));
        let approver = Arc::new(approver(&session, &events));
        let operations = Arc::new(
            SandboxedBashOperations::new(
                session.fs(),
                session.output_dir().to_path_buf(),
                Arc::new(RuleStore::new(Vec::new()).expect("the floor builds")),
                approver,
                Arc::new(RemoteReceiptSink::new(Arc::clone(&events))) as Arc<dyn ReceiptSink>,
                Arc::new(PermissionModeCell::new(PermissionMode::Ask)),
                true,
            )
            .with_temp_root_check(owner_only),
        );
        // The folder was replaced or chmodded after the session was built.
        std::fs::set_permissions(session.output_dir(), std::fs::Permissions::from_mode(0o755))
            .expect("mode");

        let root = session.workspace();
        let result = operations
            .exec(
                "touch widened.txt",
                &root,
                ExecOptions {
                    on_data: Arc::new(|_chunk: &[u8]| {}),
                    cancel: CancellationToken::new(),
                    timeout: Some(5.0),
                    env: None,
                },
            )
            .await;

        assert!(result.is_err(), "a widened temp root ran the command");
        assert!(!root.join("widened.txt").exists());
        // The refusal is a receipt, never a card: the app has nothing to
        // answer, so no permission event may reach it.
        let mut asked = false;
        while let Ok(Some(frame)) =
            tokio::time::timeout(Duration::from_millis(200), queue.recv()).await
        {
            asked |= frame["params"]["event"]["type"] == "permission";
        }
        assert!(!asked, "a widened temp root still asked the app");
    }

    /// The daemon's own wiring, end to end on a host with a backend: an
    /// approved command runs in the workspace, and a denied one leaves no
    /// marker. Skipped where no sandbox exists, which is where bash is absent.
    #[tokio::test]
    async fn an_approved_command_runs_through_the_sandbox_and_a_denial_spawns_nothing() {
        if sandbox::detect().kind == SandboxKind::None {
            return;
        }
        let dir = tempfile::tempdir().expect("workspace");
        let registry = SessionRegistry::new(SESSION_IDLE_TIMEOUT);
        let session = registry
            .create(dir.path(), Vec::new())
            .expect("a session opens");
        let root = session.workspace();
        let (link, _generation, mut queue) = observable_link();
        let events = Arc::new(SessionEvents::new(
            session.id(),
            Arc::clone(&link),
            session.signal(),
        ));
        let approver = Arc::new(approver(&session, &events));
        let operations = Arc::new(SandboxedBashOperations::new(
            session.fs(),
            session.output_dir().to_path_buf(),
            Arc::new(RuleStore::new(Vec::new()).expect("the floor builds")),
            approver,
            Arc::new(RemoteReceiptSink::new(Arc::clone(&events))) as Arc<dyn ReceiptSink>,
            Arc::new(PermissionModeCell::new(PermissionMode::Ask)),
            true,
        ));

        // Approved: the command writes a file inside the workspace.
        let approved = tokio::spawn({
            let operations = Arc::clone(&operations);
            let root = root.clone();
            async move {
                let output = Arc::new(std::sync::Mutex::new(Vec::<u8>::new()));
                let sink = Arc::clone(&output);
                let result = operations
                    .exec(
                        "echo hello > marker.txt && echo hello",
                        &root,
                        ExecOptions {
                            on_data: Arc::new(move |chunk: &[u8]| {
                                sink.lock().expect("sink").extend_from_slice(chunk);
                            }),
                            cancel: CancellationToken::new(),
                            timeout: Some(10.0),
                            env: None,
                        },
                    )
                    .await;
                let output = output.lock().expect("sink").clone();
                (result, output)
            }
        });
        let frame = next_event(&mut queue, "permission").await;
        let request_id = frame["requestId"].as_str().expect("a request id");
        assert!(session.resolve_approval(request_id, true));
        let (result, output) = tokio::time::timeout(Duration::from_secs(30), approved)
            .await
            .expect("the command ends")
            .expect("the task joins");
        assert_eq!(result.expect("the command ran"), Some(0));
        assert_eq!(String::from_utf8_lossy(&output).trim(), "hello");
        assert!(
            root.join("marker.txt").exists(),
            "the command ran elsewhere"
        );

        // Denied: no marker is created.
        let denied = tokio::spawn({
            let operations = Arc::clone(&operations);
            let root = root.clone();
            async move {
                operations
                    .exec(
                        "touch denied.txt",
                        &root,
                        ExecOptions {
                            on_data: Arc::new(|_chunk: &[u8]| {}),
                            cancel: CancellationToken::new(),
                            timeout: Some(10.0),
                            env: None,
                        },
                    )
                    .await
            }
        });
        let frame = next_event(&mut queue, "permission").await;
        let request_id = frame["requestId"].as_str().expect("a request id");
        assert!(session.resolve_approval(request_id, false));
        let refused = tokio::time::timeout(Duration::from_secs(30), denied)
            .await
            .expect("the command ends")
            .expect("the task joins");
        assert!(refused.is_err(), "a denied command ran");
        assert!(
            !root.join("denied.txt").exists(),
            "a denied command still touched the workspace"
        );
    }

    /// Reads frames until the next `session.event` of `kind`, skipping cards.
    async fn next_event(queue: &mut tokio::sync::mpsc::Receiver<Value>, kind: &str) -> Value {
        loop {
            let frame = tokio::time::timeout(Duration::from_secs(30), queue.recv())
                .await
                .expect("the event arrives")
                .expect("a frame");
            let event = &frame["params"]["event"];
            if event["type"] == kind {
                return event.clone();
            }
        }
    }

    /// One sandboxed command, one receipt, with the fields the app's row reads.
    #[tokio::test]
    async fn an_approved_remote_command_sends_exactly_one_receipt() {
        if sandbox::detect().kind == SandboxKind::None {
            return;
        }
        let dir = tempfile::tempdir().expect("workspace");
        let registry = SessionRegistry::new(SESSION_IDLE_TIMEOUT);
        let session = registry
            .create(dir.path(), Vec::new())
            .expect("a session opens");
        let root = session.workspace();
        let (link, _generation, mut queue) = observable_link();
        let events = Arc::new(SessionEvents::new(
            session.id(),
            Arc::clone(&link),
            session.signal(),
        ));
        let approver = Arc::new(approver(&session, &events));
        let operations = Arc::new(SandboxedBashOperations::new(
            session.fs(),
            session.output_dir().to_path_buf(),
            Arc::new(RuleStore::new(Vec::new()).expect("the floor builds")),
            approver,
            Arc::new(RemoteReceiptSink::new(Arc::clone(&events))) as Arc<dyn ReceiptSink>,
            Arc::new(PermissionModeCell::new(PermissionMode::Ask)),
            true,
        ));

        let running = tokio::spawn({
            let operations = Arc::clone(&operations);
            let root = root.clone();
            async move {
                operations
                    .exec(
                        "echo hello",
                        &root,
                        ExecOptions {
                            on_data: Arc::new(|_chunk: &[u8]| {}),
                            cancel: CancellationToken::new(),
                            timeout: Some(10.0),
                            env: None,
                        },
                    )
                    .await
            }
        });
        let permission = next_event(&mut queue, "permission").await;
        assert!(session.resolve_approval(
            permission["requestId"].as_str().expect("a request id"),
            true
        ));
        let result = tokio::time::timeout(Duration::from_secs(30), running)
            .await
            .expect("the command ends")
            .expect("the task joins");
        assert_eq!(result.expect("the command ran"), Some(0));

        let receipt = next_event(&mut queue, "receipt").await;
        assert_eq!(receipt["conversationId"], session.id());
        assert_eq!(receipt["receipt"]["command"], "echo hello");
        assert_eq!(receipt["receipt"]["cwd"], root.to_string_lossy().as_ref());
        assert_eq!(receipt["receipt"]["decision"], "askApproved");
        assert_eq!(receipt["receipt"]["exitCode"], 0);
        assert!(receipt["receipt"]["durationMs"].as_u64().is_some());
        assert_ne!(receipt["receipt"]["sandboxKind"], "none");

        // Exactly one: nothing else is on the wire, and a second receipt
        // would be a second row for the same call.
        let extra = tokio::time::timeout(Duration::from_millis(300), queue.recv()).await;
        assert!(
            extra.is_err(),
            "a second event followed one receipt: {extra:?}"
        );
    }

    /// A floor denial reports itself, and nothing is spawned.
    #[tokio::test]
    async fn a_denied_remote_command_sends_one_receipt_and_spawns_nothing() {
        let dir = tempfile::tempdir().expect("workspace");
        let registry = SessionRegistry::new(SESSION_IDLE_TIMEOUT);
        let session = registry
            .create(dir.path(), Vec::new())
            .expect("a session opens");
        let root = session.workspace();
        let (link, _generation, mut queue) = observable_link();
        let events = Arc::new(SessionEvents::new(
            session.id(),
            Arc::clone(&link),
            session.signal(),
        ));
        let approver = Arc::new(approver(&session, &events));
        let operations = Arc::new(SandboxedBashOperations::new(
            session.fs(),
            session.output_dir().to_path_buf(),
            Arc::new(RuleStore::new(Vec::new()).expect("the floor builds")),
            approver,
            Arc::new(RemoteReceiptSink::new(Arc::clone(&events))) as Arc<dyn ReceiptSink>,
            Arc::new(PermissionModeCell::new(PermissionMode::Ask)),
            true,
        ));

        let result = operations
            .exec(
                "sudo true",
                &root,
                ExecOptions {
                    on_data: Arc::new(|_chunk: &[u8]| {}),
                    cancel: CancellationToken::new(),
                    timeout: Some(10.0),
                    env: None,
                },
            )
            .await;
        assert!(result.is_err(), "the floor allowed sudo");

        // A denial never asked the app and never ran, so its receipt is first.
        let receipt = next_event(&mut queue, "receipt").await;
        assert_eq!(receipt["receipt"]["decision"], "denied");
        assert!(receipt["receipt"]["exitCode"].is_null());
        assert_eq!(receipt["receipt"]["command"], "sudo true");
        assert!(receipt["receipt"]["matchedRule"].as_str().is_some());
    }

    /// A cancelled call still reports once: the row says why nothing ran.
    #[tokio::test]
    async fn a_cancelled_remote_command_sends_one_receipt() {
        let dir = tempfile::tempdir().expect("workspace");
        let registry = SessionRegistry::new(SESSION_IDLE_TIMEOUT);
        let session = registry
            .create(dir.path(), Vec::new())
            .expect("a session opens");
        let root = session.workspace();
        let (link, _generation, mut queue) = observable_link();
        let events = Arc::new(SessionEvents::new(
            session.id(),
            Arc::clone(&link),
            session.signal(),
        ));
        let approver = Arc::new(approver(&session, &events));
        let operations = Arc::new(SandboxedBashOperations::new(
            session.fs(),
            session.output_dir().to_path_buf(),
            Arc::new(RuleStore::new(Vec::new()).expect("the floor builds")),
            approver,
            Arc::new(RemoteReceiptSink::new(Arc::clone(&events))) as Arc<dyn ReceiptSink>,
            Arc::new(PermissionModeCell::new(PermissionMode::Ask)),
            true,
        ));

        let cancel = CancellationToken::new();
        cancel.cancel();
        let result = operations
            .exec(
                "echo hello",
                &root,
                ExecOptions {
                    on_data: Arc::new(|_chunk: &[u8]| {}),
                    cancel,
                    timeout: Some(10.0),
                    env: None,
                },
            )
            .await;
        assert!(result.is_err(), "a cancelled command ran");

        let receipt = next_event(&mut queue, "receipt").await;
        assert_eq!(receipt["receipt"]["cancelled"], true);
        // A cancel that arrives before the call is classified as an error:
        // no rule ran, no approval was asked, and nothing spawned.
        assert_eq!(receipt["receipt"]["decision"], "error");
        assert!(receipt["receipt"]["exitCode"].is_null());
    }

    #[tokio::test]
    async fn shell_approval_modes_use_the_live_session_cell_and_keep_deny_and_sandbox() {
        if !sandbox::detect().no_network {
            return;
        }
        let dir = tempfile::tempdir().expect("workspace");
        let registry = SessionRegistry::new(SESSION_IDLE_TIMEOUT);
        let session = registry
            .create_with_settings(dir.path(), Vec::new(), PermissionMode::Auto, false)
            .expect("a session opens");
        let root = session.workspace();
        let (link, _generation, mut queue) = observable_link();
        let events = Arc::new(SessionEvents::new(
            session.id(),
            Arc::clone(&link),
            session.signal(),
        ));
        let approver = Arc::new(approver(&session, &events));
        let admin = Arc::new(RuleAdmin::in_memory());
        admin
            .remember(vec![
                Rule {
                    id: "ask-shell".to_owned(),
                    scope: Scope::User,
                    action: cottage_security::Action::Shell,
                    pattern: vec!["echo".to_owned(), "asker".to_owned()],
                    effect: cottage_security::Effect::Ask,
                    note: None,
                    created_at: "2026-01-01T00:00:00Z".to_owned(),
                },
                Rule {
                    id: "deny-shell".to_owned(),
                    scope: Scope::User,
                    action: cottage_security::Action::Shell,
                    pattern: vec!["echo".to_owned(), "forbidden".to_owned()],
                    effect: cottage_security::Effect::Deny,
                    note: None,
                    created_at: "2026-01-01T00:00:00Z".to_owned(),
                },
            ])
            .expect("rules store");
        let operations = Arc::new(
            SandboxedBashOperations::new(
                session.fs(),
                session.output_dir().to_path_buf(),
                Arc::new(RuleStore::new(Vec::new()).expect("the floor builds")),
                approver,
                Arc::new(RemoteReceiptSink::new(Arc::clone(&events))) as Arc<dyn ReceiptSink>,
                session.permission_mode(),
                true,
            )
            .with_shared_rules(admin.shared())
            .with_temp_root_check(owner_only),
        );
        let exec =
            |command: &'static str, root: std::path::PathBuf, ops: Arc<SandboxedBashOperations>| {
                tokio::spawn(async move {
                    ops.exec(
                        command,
                        &root,
                        ExecOptions {
                            on_data: Arc::new(|_chunk: &[u8]| {}),
                            cancel: CancellationToken::new(),
                            timeout: Some(10.0),
                            env: None,
                        },
                    )
                    .await
                })
            };

        // Auto approves an ordinary command without a card.
        let running = exec("echo auto", root.clone(), Arc::clone(&operations));
        let receipt = next_event(&mut queue, "receipt").await;
        assert_eq!(receipt["receipt"]["decision"], "modeApproved", "{receipt}");
        assert_eq!(
            tokio::time::timeout(Duration::from_secs(30), running)
                .await
                .expect("the command ends")
                .expect("the task joins")
                .expect("the command ran"),
            Some(0)
        );

        // Auto still asks for an explicit user Ask rule.
        let running = exec("echo asker", root.clone(), Arc::clone(&operations));
        let permission = next_event(&mut queue, "permission").await;
        let request_id = permission["requestId"].as_str().expect("a request id");
        // Switching the live cell to Full does not remove the pending card.
        assert!(session.configure(Some(PermissionMode::Full), None));
        assert!(session.resolve_approval(request_id, false));
        let result = tokio::time::timeout(Duration::from_secs(30), running)
            .await
            .expect("the command ends")
            .expect("the task joins");
        assert!(result.is_err(), "a denied explicit Ask command ran");
        let denied_receipt = next_event(&mut queue, "receipt").await;
        assert_eq!(denied_receipt["receipt"]["decision"], "askRejected");

        // The next command sees Full and bypasses the user Ask rule.
        let running = exec("echo asker", root.clone(), Arc::clone(&operations));
        let receipt = next_event(&mut queue, "receipt").await;
        assert_eq!(receipt["receipt"]["decision"], "modeApproved", "{receipt}");
        assert_eq!(
            tokio::time::timeout(Duration::from_secs(30), running)
                .await
                .expect("the command ends")
                .expect("the task joins")
                .expect("the command ran"),
            Some(0)
        );

        // Deny rules still win in Full and never prompt.
        let running = exec("echo forbidden", root.clone(), Arc::clone(&operations));
        let receipt = next_event(&mut queue, "receipt").await;
        assert_eq!(receipt["receipt"]["decision"], "denied", "{receipt}");
        let result = tokio::time::timeout(Duration::from_secs(30), running)
            .await
            .expect("the command ends")
            .expect("the task joins");
        assert!(result.is_err(), "a denied command ran in Full mode");

        // Full never bypasses the sandbox: an escape attempt fails without
        // writing outside the workspace.
        let running = exec(
            "echo escape > ../escape.txt",
            root.clone(),
            Arc::clone(&operations),
        );
        let receipt = next_event(&mut queue, "receipt").await;
        assert_ne!(receipt["receipt"]["exitCode"], 0, "{receipt}");
        let _ = tokio::time::timeout(Duration::from_secs(30), running)
            .await
            .expect("the command ends")
            .expect("the task joins");
        assert!(
            !root.parent().expect("temp dir").join("escape.txt").exists(),
            "Full mode bypassed the sandbox"
        );
    }

    #[tokio::test]
    async fn a_cancelled_run_never_sends_a_model_request() {
        let (outbound, mut inbound) = tokio::sync::mpsc::channel(8);
        let (notifications, _queue) = tokio::sync::mpsc::channel(8);
        let link = Arc::new(Link::new());
        link.attach(
            ModelBridge::new(outbound, BridgeLimits::default()),
            notifications,
        );

        // The cancel is recorded before the run reaches the model, which is
        // the window Pi's own abort flag cannot cover.
        let signal = Arc::new(RunSignal::default());
        signal.prompt_accepted();
        assert!(signal.cancel());

        let provider = RemoteStreamFn::new(link, "session-1".to_owned(), signal);
        let mut stream = provider.stream(
            &fixed_model(),
            Context {
                messages: Vec::new(),
            },
            StreamOptions::default(),
        );
        match stream.next().await.expect("one terminal event") {
            AssistantMessageEvent::Error { message } => {
                assert_eq!(message.stop_reason, pi_ai::StopReason::Aborted);
                assert_eq!(message.error_message.as_deref(), Some(STREAM_CANCELLED));
            }
            other => panic!("expected an aborted error, got {other:?}"),
        }
        assert!(stream.next().await.is_none(), "the stream did not close");
        assert!(
            inbound.try_recv().is_err(),
            "a cancelled run sent a model.request"
        );
    }

    async fn remote_error_for(copy: &str) -> pi_ai::AssistantMessage {
        let (outbound, mut inbound) = tokio::sync::mpsc::channel(8);
        let (notifications, _queue) = tokio::sync::mpsc::channel(8);
        let link = Arc::new(Link::new());
        let bridge = ModelBridge::new(outbound, BridgeLimits::default());
        link.attach(bridge.clone(), notifications);
        let signal = Arc::new(RunSignal::default());
        signal.prompt_accepted();
        let provider = RemoteStreamFn::new(link, "session-1".to_owned(), signal);
        let mut stream = provider.stream(
            &fixed_model(),
            Context {
                messages: Vec::new(),
            },
            StreamOptions::default(),
        );
        let request = tokio::time::timeout(
            std::time::Duration::from_secs(2),
            inbound.recv(),
        )
        .await
        .expect("the model request arrives")
        .expect("a model request");
        let stream_id = request["params"]["streamId"]
            .as_str()
            .expect("a stream id");
        let event = serde_json::to_value(AssistantMessageEvent::Error {
            message: pi_ai::AssistantMessage::failed(
                &fixed_model(),
                pi_ai::StopReason::Error,
                copy,
            ),
        })
        .expect("the error event serializes");
        assert!(
            bridge.handle(
                crate::protocol::MODEL_EVENT,
                &json!({ "streamId": stream_id, "event": event }),
            ),
            "the bridge accepts the provider event"
        );
        let message = match stream.next().await.expect("one terminal event") {
            AssistantMessageEvent::Error { message } => message,
            other => panic!("expected an error event, got {other:?}"),
        };
        assert!(stream.next().await.is_none(), "the stream did not close");
        message
    }

    #[tokio::test]
    async fn a_provider_usage_denial_survives_the_remote_bridge_as_fixed_copy() {
        let message = remote_error_for(crate::events::MESSAGE_USAGE_DENIED).await;
        assert_eq!(message.stop_reason, pi_ai::StopReason::Error);
        assert_eq!(
            message.error_message.as_deref(),
            Some(crate::events::MESSAGE_USAGE_DENIED)
        );
        assert_ne!(message.error_message.as_deref(), Some(STREAM_FAILED));
    }

    #[tokio::test]
    async fn auth_and_other_provider_errors_stay_generic_over_the_remote_bridge() {
        for copy in [
            "Sign in to use the agent.",
            "The model service is busy. Try again in a moment.",
            "upstream said something private",
        ] {
            let message = remote_error_for(copy).await;
            assert_eq!(
                message.error_message.as_deref(),
                Some(STREAM_FAILED),
                "{copy}"
            );
            assert_ne!(
                message.error_message.as_deref(),
                Some(crate::events::MESSAGE_USAGE_DENIED),
                "{copy}"
            );
        }
    }
}
