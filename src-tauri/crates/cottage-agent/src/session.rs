//! In-memory session registry, and the one agent each session can own.
//!
//! A session is a validated workspace root, the descriptor that confines it,
//! and the private folder a tool may write full output into. Once its first
//! prompt arrives it also owns one Pi agent, wired to the connection that will
//! carry its model streams.
//!
//! Sessions live in memory and disappear when the daemon exits. Stopping one,
//! or sweeping it idle, also stops its agent and removes its output folder, so
//! a remote session leaves nothing behind.
//!
//! Idle expiry is measured with a monotonic [`Instant`] so a wall-clock jump
//! cannot extend a session. The last-active time also keeps a wall-clock stamp
//! for `session.list`.

use std::collections::HashMap;
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use cottage_security::{PermissionMode, PermissionModeCell, Rule, WorkspaceFs};
use pi_coding_agent::AgentSession;
use tokio::sync::oneshot;

use crate::events::SessionEvents;
use crate::link::Link;
use crate::protocol::HistoryMessage;

/// How long a session may sit idle before the daemon sweeps it.
pub const SESSION_IDLE_TIMEOUT: Duration = Duration::from_secs(15 * 60);

/// How many sessions one daemon holds before it refuses another.
///
/// Each session keeps a workspace directory descriptor, so the cap also bounds
/// descriptor use; without it a client could exhaust the daemon's `EMFILE`
/// budget faster than the idle sweep reclaims sessions.
pub const MAX_SESSIONS: usize = 64;

/// The folder, under the system temporary directory, that holds one folder per
/// session for tool output that is too large to return inline.
pub const OUTPUT_DIRECTORY: &str = "cottage-agent";

/// The mode of a session's output folder: owner only.
const OUTPUT_DIRECTORY_MODE: u32 = 0o700;

struct Workspace {
    /// The canonical root, as the client sees it.
    path: PathBuf,
    /// The descriptor every file operation goes through.
    fs: Arc<WorkspaceFs>,
}

/// One live session.
pub struct Session {
    id: String,
    created_at: SystemTime,
    workspace: Mutex<Workspace>,
    last_active: Mutex<Active>,
    /// The Pi agent, built on the first prompt and replaced by no one.
    agent: Mutex<Option<Arc<AgentSession>>>,
    /// The event sink attached to `agent`.
    events: Mutex<Option<Arc<SessionEvents>>>,
    /// The transcript the agent is seeded with when it is first built.
    ///
    /// It is written once, by the registry, and never replaced: a later
    /// `workspace.set` changes the root, not the conversation.
    seed_history: Vec<HistoryMessage>,
    /// The private folder a tool writes full output into.
    output_dir: PathBuf,
    /// The run state shared with the agent's stream function.
    signal: Arc<RunSignal>,
    /// The shell confirmations waiting for the app.
    approvals: Arc<Approvals>,
    /// The connection that carries this session's model streams and events.
    /// Each session owns its own link, so another connection cannot steal it.
    link: Arc<Link>,
    /// The live approval mode shared with shell policy and the write gate.
    permission_mode: Arc<PermissionModeCell>,
    /// Whether web tools are active for this session.
    web_search_enabled: AtomicBool,
    /// The active tool names this session's sandbox exposes before web tools.
    base_tools: Mutex<Vec<String>>,
    /// App-managed workspace parents configured by the daemon.
    app_workspace_roots: Vec<PathBuf>,
}

/// The shell confirmations one session is waiting for.
///
/// Held by its own `Arc`, not by [`Session`] alone: the approver that answers a
/// command outlives neither, and holding only this keeps a built agent from
/// keeping its session alive through a reference cycle.
pub struct Approvals {
    state: Mutex<ApprovalState>,
}

/// The shell confirmations one session is waiting for.
///
/// An entry is removed by its own answer, by a timeout in the waiter, by a
/// cancel, or by the session ending. No id is ever reused, so a late reply can
/// only ever address a request that is gone. An entry also carries the exact
/// rules a "remember" answer would add; dropping the entry (denial, timeout,
/// cancel, link loss) drops them with it.
#[derive(Default)]
struct ApprovalState {
    next: u64,
    pending: HashMap<String, PendingApproval>,
}

/// One waiting confirmation and the rules its approval may store.
struct PendingApproval {
    sender: oneshot::Sender<bool>,
    rules: Vec<Rule>,
}

impl Approvals {
    /// An empty set of confirmations.
    pub fn new() -> Arc<Self> {
        Arc::new(Self {
            state: Mutex::new(ApprovalState::default()),
        })
    }

    /// Registers one confirmation and returns its id and answer channel.
    ///
    /// The id is `ap-<n>`, unique for the life of the session. The waiter
    /// removes it when its own wait ends, so a timeout or a link loss cannot
    /// leave a sender behind that a later reply would answer.
    pub fn begin(&self) -> (String, oneshot::Receiver<bool>) {
        self.begin_with(Vec::new())
    }

    /// Registers one confirmation that would remember `rules` if approved.
    pub fn begin_with(&self, rules: Vec<Rule>) -> (String, oneshot::Receiver<bool>) {
        let (sender, receiver) = oneshot::channel();
        let mut state = lock(&self.state);
        state.next += 1;
        let request_id = format!("ap-{}", state.next);
        state
            .pending
            .insert(request_id.clone(), PendingApproval { sender, rules });
        (request_id, receiver)
    }

    /// Answers one confirmation. Unknown, already answered, or expired ids
    /// answer `false`.
    pub fn resolve(&self, request_id: &str, approved: bool) -> bool {
        self.resolve_with_rules(request_id, approved).0
    }

    /// Answers one confirmation and returns both the answer and the rules the
    /// request had carried, so an approval can store them and a denial drops
    /// them without touching the live store.
    pub fn resolve_with_rules(&self, request_id: &str, approved: bool) -> (bool, Vec<Rule>) {
        let Some(entry) = lock(&self.state).pending.remove(request_id) else {
            return (false, Vec::new());
        };
        let resolved = entry.sender.send(approved).is_ok();
        (resolved, entry.rules)
    }

    /// Denies every waiting confirmation and removes it.
    pub fn cancel(&self) {
        let pending = std::mem::take(&mut lock(&self.state).pending);
        for (_, entry) in pending {
            let _ = entry.sender.send(false);
        }
    }

    /// How many confirmations are still waiting. A test uses this to prove a
    /// dropped wait removed its own request.
    #[cfg(test)]
    pub fn pending_len(&self) -> usize {
        lock(&self.state).pending.len()
    }
}

/// Whether a prompt is in flight, and whether a cancel is waiting for it.
///
/// A cancel cannot rely on Pi's own abort flag: Pi clears it when a run starts,
/// so a cancel recorded while the run is still starting would be erased. This
/// state is set before `abort` and read again by the stream function, so a run
/// that reaches the model after the cancel is refused there by construction —
/// no prompt is sent to the local app for it.
#[derive(Default)]
pub struct RunSignal {
    active: AtomicBool,
    cancelled: AtomicBool,
}

impl RunSignal {
    /// A session's first prompt was accepted: a run may follow.
    ///
    /// Clearing the cancel here is what makes the next prompt after a
    /// cancelled one runnable again.
    pub fn prompt_accepted(&self) {
        self.cancelled.store(false, Ordering::SeqCst);
        self.active.store(true, Ordering::SeqCst);
    }

    /// Pi started a run. It does not clear a waiting cancel: that cancel may
    /// have arrived before this run began.
    pub fn started(&self) {
        self.active.store(true, Ordering::SeqCst);
    }

    /// Pi settled; nothing is streaming or queued any more.
    pub fn settled(&self) {
        self.active.store(false, Ordering::SeqCst);
    }

    /// Records a cancel and reports whether a run was in flight.
    pub fn cancel(&self) -> bool {
        self.cancelled.store(true, Ordering::SeqCst);
        self.active.load(Ordering::SeqCst)
    }

    /// True when a cancel is waiting, and consumes it for this stream.
    pub fn take_cancelled(&self) -> bool {
        self.cancelled.swap(false, Ordering::SeqCst)
    }

    /// True while a prompt is in flight or queued.
    pub fn is_active(&self) -> bool {
        self.active.load(Ordering::SeqCst)
    }
}

#[derive(Clone, Copy)]
struct Active {
    instant: Instant,
    wall_clock: SystemTime,
}

impl std::fmt::Debug for Session {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("Session")
            .field("id", &self.id)
            .finish_non_exhaustive()
    }
}

impl Session {
    /// The session id: 16 random bytes as lowercase hex.
    pub fn id(&self) -> &str {
        &self.id
    }

    /// The canonical workspace root.
    pub fn workspace(&self) -> PathBuf {
        lock(&self.workspace).path.clone()
    }

    /// The descriptor every operation must open through, and a liveness bump.
    pub fn fs(&self) -> Arc<WorkspaceFs> {
        let fs = lock(&self.workspace).fs.clone();
        self.touch();
        fs
    }

    /// The private output folder for this session's tools.
    pub fn output_dir(&self) -> &Path {
        &self.output_dir
    }

    /// App-managed workspace parents configured for this session.
    pub fn app_workspace_roots(&self) -> &[PathBuf] {
        &self.app_workspace_roots
    }

    /// The connection link this session's agent resolves through.
    pub fn link(&self) -> Arc<Link> {
        Arc::clone(&self.link)
    }

    /// The agent, once the first prompt built it.
    pub fn agent(&self) -> Option<Arc<AgentSession>> {
        lock(&self.agent).clone()
    }

    /// The event sink attached to the agent, once it exists.
    pub fn events(&self) -> Option<Arc<SessionEvents>> {
        lock(&self.events).clone()
    }

    /// The transcript to seed a newly built agent with.
    pub fn seed_history(&self) -> &[HistoryMessage] {
        &self.seed_history
    }

    /// Stores the agent and its sink. Called once, on the first prompt.
    pub fn attach_agent(&self, agent: Arc<AgentSession>, events: Arc<SessionEvents>) {
        // The sink goes first, so a reader that sees an agent always sees its
        // sink too. A second attach would replace both, which only a rebuild
        // after a stop could do, and a stopped session is gone from the
        // registry before this runs.
        *lock(&self.events) = Some(events);
        *lock(&self.agent) = Some(agent);
    }

    /// Replaces the workspace root, keeping the old one on refusal.
    pub fn replace_workspace(
        &self,
        root: &Path,
    ) -> Result<PathBuf, cottage_security::WorkspaceError> {
        self.replace_workspace_with_roots(root, &self.app_workspace_roots())
    }

    /// Replaces the workspace root with explicit app-managed parents.
    pub fn replace_workspace_with_roots(
        &self,
        root: &Path,
        app_roots: &[PathBuf],
    ) -> Result<PathBuf, cottage_security::WorkspaceError> {
        let opened = WorkspaceFs::open_with_app_roots(root, app_roots)?;
        let canonical = opened.root().to_path_buf();
        let mut workspace = lock(&self.workspace);
        *workspace = Workspace {
            path: canonical.clone(),
            fs: Arc::new(opened),
        };
        self.touch();
        Ok(canonical)
    }

    /// The `session.list` / `session.get` shape.
    pub fn to_json(&self) -> serde_json::Value {
        let last_active = lock(&self.last_active).wall_clock;
        serde_json::json!({
            "id": self.id,
            "workspace": self.workspace().display().to_string(),
            "created_at": rfc3339(self.created_at),
            "last_active_at": rfc3339(last_active),
        })
    }

    /// The run state shared with the agent's stream function.
    pub fn signal(&self) -> Arc<RunSignal> {
        Arc::clone(&self.signal)
    }

    /// The live approval mode cell shared with the session's tools.
    pub fn permission_mode(&self) -> Arc<PermissionModeCell> {
        Arc::clone(&self.permission_mode)
    }

    /// Whether web tools are enabled for this session.
    pub fn web_search_enabled(&self) -> bool {
        self.web_search_enabled.load(Ordering::SeqCst)
    }

    /// Records the names of this session's always-registered tools.
    pub fn set_base_tools(&self, names: Vec<String>) {
        *lock(&self.base_tools) = names;
    }

    /// The tool names active for the current mode and web setting.
    pub fn desired_active_tools(&self) -> Vec<String> {
        let mut names = lock(&self.base_tools).clone();
        if self.web_search_enabled() {
            names.push(crate::web::WEB_SEARCH_TOOL.to_string());
            names.push(crate::web::OPEN_URL_TOOL.to_string());
        }
        names
    }

    /// Updates the live session settings. The permission cell and active tool
    /// set change for the next tool call; pending approval cards are untouched.
    pub fn configure(
        &self,
        permission_mode: Option<PermissionMode>,
        web_search_enabled: Option<bool>,
    ) -> bool {
        if let Some(mode) = permission_mode {
            self.permission_mode.set(mode);
        }
        if let Some(enabled) = web_search_enabled {
            self.web_search_enabled.store(enabled, Ordering::SeqCst);
        }
        if let Some(agent) = self.agent() {
            agent.set_active_tools(&self.desired_active_tools());
        }
        true
    }

    /// Registers one shell confirmation and returns its id and answer channel.
    ///
    /// The caller removes it when its own wait ends, so a timeout or a link
    /// loss cannot leave a sender behind that a later reply would answer.
    pub fn begin_approval(&self) -> (String, oneshot::Receiver<bool>) {
        self.approvals.begin()
    }

    /// Registers one shell confirmation that would remember `rules` if the app
    /// answers with `remember`.
    pub fn begin_approval_with(&self, rules: Vec<Rule>) -> (String, oneshot::Receiver<bool>) {
        self.approvals.begin_with(rules)
    }

    /// Answers one shell confirmation. Unknown, already answered, or expired
    /// ids answer `false`.
    pub fn resolve_approval(&self, request_id: &str, approved: bool) -> bool {
        self.approvals.resolve(request_id, approved)
    }

    /// Answers one shell confirmation and hands back the rules it carried, so
    /// the server can store them when the answer is `remember`.
    pub fn resolve_approval_with_rules(
        &self,
        request_id: &str,
        approved: bool,
    ) -> (bool, Vec<Rule>) {
        self.approvals.resolve_with_rules(request_id, approved)
    }

    /// Denies every waiting confirmation and removes it, as a stop does.
    pub fn cancel_approvals(&self) {
        self.approvals.cancel();
    }

    /// The confirmations a built agent answers through.
    ///
    /// This is the handle the approver holds instead of the session, so a
    /// built agent never keeps its session alive.
    pub fn approvals(&self) -> Arc<Approvals> {
        Arc::clone(&self.approvals)
    }

    /// Stops the agent and removes the private output folder.
    ///
    /// The wait for idle is bounded: a wedged run must not hold up a stop. The
    /// folder is removed whether or not the wait finished, because the daemon
    /// has already dropped the session from its registry.
    pub async fn shutdown(&self) {
        // A confirmation still waiting has no connection to answer it, and the
        // command behind it must not start.
        self.cancel_approvals();
        let agent = lock(&self.agent).take();
        *lock(&self.events) = None;
        if let Some(agent) = agent {
            agent.abort();
            let waited = tokio::time::timeout(
                Duration::from_secs(crate::agent::SHUTDOWN_TIMEOUT_SECS),
                agent.wait_for_idle(),
            )
            .await;
            if waited.is_err() {
                tracing::warn!(session = %self.id, "agent did not reach idle before the deadline");
            }
        }
        self.remove_output_dir();
    }

    fn remove_output_dir(&self) {
        if let Err(error) = std::fs::remove_dir_all(&self.output_dir) {
            if error.kind() != std::io::ErrorKind::NotFound {
                tracing::warn!(session = %self.id, %error, "could not remove the output folder");
            }
        }
    }

    /// Marks the session active now.
    pub fn touch(&self) {
        self.touch_at(Instant::now());
    }

    /// Marks the session active at `instant`; tests inject their own clock.
    pub fn touch_at(&self, instant: Instant) {
        let mut active = lock(&self.last_active);
        active.instant = instant;
        active.wall_clock = SystemTime::now();
    }

    fn last_active_at(&self) -> Instant {
        lock(&self.last_active).instant
    }
}

impl Drop for Session {
    fn drop(&mut self) {
        // A session dropped without a stop still leaves no folder behind, and
        // no confirmation it was waiting for may later start a command.
        self.cancel_approvals();
        let _ = std::fs::remove_dir_all(&self.output_dir);
    }
}

/// Every live session, keyed by id.
pub struct SessionRegistry {
    sessions: Mutex<HashMap<String, Arc<Session>>>,
    idle_timeout: Duration,
    max_sessions: usize,
    app_workspace_roots: Mutex<Vec<PathBuf>>,
}

impl SessionRegistry {
    /// Builds an empty registry that expires a session after `idle_timeout`.
    pub fn new(idle_timeout: Duration) -> Self {
        Self::with_limit(idle_timeout, MAX_SESSIONS)
    }

    /// Builds a registry with an explicit cap; tests shrink it.
    pub fn with_limit(idle_timeout: Duration, max_sessions: usize) -> Self {
        Self {
            sessions: Mutex::new(HashMap::new()),
            idle_timeout,
            max_sessions,
            app_workspace_roots: Mutex::new(Vec::new()),
        }
    }

    /// The configured session cap.
    pub fn limit(&self) -> usize {
        self.max_sessions
    }

    /// Configures the app-managed workspace parents trusted by this registry.
    pub fn set_app_workspaces(&self, roots: Vec<PathBuf>) {
        *lock(&self.app_workspace_roots) = roots;
    }

    /// The configured app-managed workspace parents.
    pub fn app_workspace_roots(&self) -> Vec<PathBuf> {
        lock(&self.app_workspace_roots).clone()
    }

    /// Opens `root` and registers a session for it.
    ///
    /// `history` is the transcript the session's agent is seeded with when it
    /// is first built, already validated by the caller. It is dropped with the
    /// session and no operation replaces it.
    ///
    /// The workspace policy is applied by [`WorkspaceFs::open`]; a refusal is
    /// returned unchanged so the caller can answer with the typed reason.
    pub fn create(
        &self,
        root: &Path,
        history: Vec<HistoryMessage>,
    ) -> Result<Arc<Session>, CreateError> {
        self.create_with_settings(root, history, PermissionMode::Ask, false)
    }

    /// Opens `root` with explicit session settings; old clients keep the
    /// defaults through [`Self::create`].
    pub fn create_with_settings(
        &self,
        root: &Path,
        history: Vec<HistoryMessage>,
        permission_mode: PermissionMode,
        web_search_enabled: bool,
    ) -> Result<Arc<Session>, CreateError> {
        // Refuse before opening a descriptor when the registry is already full,
        // then re-check after the open so two racing creators cannot overshoot.
        if self.len() >= self.max_sessions {
            return Err(CreateError::Full {
                limit: self.max_sessions,
            });
        }
        let app_workspace_roots = self.app_workspace_roots();
        let fs = WorkspaceFs::open_with_app_roots(root, &app_workspace_roots)
            .map_err(CreateError::Workspace)?;
        let id = new_session_id().map_err(CreateError::Entropy)?;
        let output_dir = output_dir_for(&id);
        create_output_dir(&output_dir).map_err(CreateError::Output)?;
        let session = Arc::new(Session {
            id,
            created_at: SystemTime::now(),
            workspace: Mutex::new(Workspace {
                path: fs.root().to_path_buf(),
                fs: Arc::new(fs),
            }),
            last_active: Mutex::new(Active {
                instant: Instant::now(),
                wall_clock: SystemTime::now(),
            }),
            agent: Mutex::new(None),
            events: Mutex::new(None),
            seed_history: history,
            output_dir,
            signal: Arc::new(RunSignal::default()),
            approvals: Approvals::new(),
            link: Arc::new(Link::new()),
            permission_mode: Arc::new(PermissionModeCell::new(permission_mode)),
            web_search_enabled: AtomicBool::new(web_search_enabled),
            base_tools: Mutex::new(Vec::new()),
            app_workspace_roots,
        });
        let mut sessions = lock(&self.sessions);
        if sessions.len() >= self.max_sessions {
            return Err(CreateError::Full {
                limit: self.max_sessions,
            });
        }
        sessions.insert(session.id.clone(), session.clone());
        Ok(session)
    }

    /// Finds a session, marking it active.
    pub fn get(&self, id: &str) -> Option<Arc<Session>> {
        let session = lock(&self.sessions).get(id).cloned()?;
        session.touch();
        Some(session)
    }

    /// Every session, in id order.
    pub fn list(&self) -> Vec<Arc<Session>> {
        let sessions = lock(&self.sessions);
        let mut listed: Vec<_> = sessions.values().cloned().collect();
        listed.sort_by(|left, right| left.id.cmp(&right.id));
        listed
    }

    /// Removes a session, returning it so the caller can shut it down.
    ///
    /// A confirmation still waiting is denied here, before the caller gets the
    /// session: no command may start after its session left the registry.
    pub fn stop(&self, id: &str) -> Option<Arc<Session>> {
        let session = lock(&self.sessions).remove(id);
        if let Some(session) = &session {
            session.cancel_approvals();
        }
        session
    }

    /// Re-opens the workspace and swaps it in on success.
    pub fn set_workspace(&self, id: &str, root: &Path) -> Result<Arc<Session>, SetWorkspaceError> {
        let session = self
            .get(id)
            .ok_or(SetWorkspaceError::NotFound(id.to_owned()))?;
        session
            .replace_workspace_with_roots(root, &self.app_workspace_roots())
            .map_err(SetWorkspaceError::Workspace)?;
        Ok(session)
    }

    /// Removes every session idle at or before `idle_timeout`, measured at
    /// `now`. Returns the removed sessions, for the caller to shut down.
    pub fn sweep_idle(&self, now: Instant) -> Vec<Arc<Session>> {
        let mut sessions = lock(&self.sessions);
        let mut removed = Vec::new();
        sessions.retain(|_, session| {
            let idle = now.saturating_duration_since(session.last_active_at());
            if idle >= self.idle_timeout {
                // A swept session may still be waiting on a confirmation: deny
                // it before the caller drops the session, so the command behind
                // it cannot start.
                session.cancel_approvals();
                removed.push(session.clone());
                false
            } else {
                true
            }
        });
        removed
    }

    /// How many sessions are live.
    pub fn len(&self) -> usize {
        lock(&self.sessions).len()
    }

    /// True when no session is live.
    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }
}

/// Why [`SessionRegistry::set_workspace`] failed.
#[derive(Debug)]
pub enum SetWorkspaceError {
    /// The session id is not registered.
    NotFound(String),
    /// The new root was refused.
    Workspace(cottage_security::WorkspaceError),
}

/// Why [`SessionRegistry::create`] failed.
#[derive(Debug)]
pub enum CreateError {
    /// The root was refused by the workspace policy or could not be opened.
    Workspace(cottage_security::WorkspaceError),
    /// The OS did not provide 16 random bytes for the session id.
    Entropy(String),
    /// The private output folder could not be created.
    Output(std::io::Error),
    /// The registry already holds its maximum number of sessions.
    Full {
        /// The configured cap.
        limit: usize,
    },
}

impl std::fmt::Display for CreateError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Workspace(error) => write!(formatter, "{error}"),
            Self::Entropy(error) => write!(formatter, "session id entropy failed: {error}"),
            Self::Output(error) => write!(formatter, "session output folder failed: {error}"),
            Self::Full { limit } => {
                write!(formatter, "session limit reached: the limit is {limit}")
            }
        }
    }
}

/// The private output folder for one session id.
pub fn output_dir_for(id: &str) -> PathBuf {
    std::env::temp_dir().join(OUTPUT_DIRECTORY).join(id)
}

/// Creates one session's output folder, owner-only, with an owner-only parent.
///
/// The parent lives under the shared temporary directory, where another local
/// user could pre-create it as a symlink. A symlink is refused rather than
/// followed, so the daemon neither chmods nor creates through a target it does
/// not own. The check and the create are separate syscalls; a race here needs
/// write access to the same parent, which the 0700 mode denies once this runs.
fn create_output_dir(path: &Path) -> std::io::Result<()> {
    if let Some(parent) = path.parent() {
        match std::fs::symlink_metadata(parent) {
            Ok(metadata) if metadata.file_type().is_symlink() => {
                return Err(std::io::Error::new(
                    std::io::ErrorKind::PermissionDenied,
                    "the output folder's parent is a symlink",
                ));
            }
            Ok(metadata) if !metadata.is_dir() => {
                return Err(std::io::Error::new(
                    std::io::ErrorKind::NotADirectory,
                    "the output folder's parent is not a directory",
                ));
            }
            Ok(_) => {}
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                // Two sessions created at once may both find the parent
                // missing; the one that loses the race must not fail.
                std::fs::create_dir_all(parent)?;
            }
            Err(error) => return Err(error),
        }
        std::fs::set_permissions(
            parent,
            std::fs::Permissions::from_mode(OUTPUT_DIRECTORY_MODE),
        )?;
    }
    match std::fs::symlink_metadata(path) {
        Ok(metadata) if metadata.file_type().is_symlink() => {
            return Err(std::io::Error::new(
                std::io::ErrorKind::PermissionDenied,
                "the output folder is a symlink",
            ));
        }
        // A collision here is a generated id repeating, which is refused
        // rather than shared with the session that already owns it.
        Ok(_) => std::fs::create_dir(path)?,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            std::fs::create_dir(path)?;
        }
        Err(error) => return Err(error),
    }
    std::fs::set_permissions(path, std::fs::Permissions::from_mode(OUTPUT_DIRECTORY_MODE))
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|error| error.into_inner())
}

/// 16 random bytes as lowercase hex.
fn new_session_id() -> Result<String, String> {
    let mut bytes = [0u8; 16];
    getrandom::fill(&mut bytes).map_err(|error| error.to_string())?;
    let mut id = String::with_capacity(32);
    for byte in bytes {
        use std::fmt::Write as _;
        let _ = write!(id, "{byte:02x}");
    }
    Ok(id)
}

/// Formats `time` as an RFC 3339 UTC timestamp with second precision.
pub fn rfc3339(time: SystemTime) -> String {
    let seconds = time
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs();
    format_rfc3339(seconds, None)
}

/// Formats `time` as an RFC 3339 UTC timestamp with millisecond precision, the
/// shape the app's `DateIso` columns carry.
pub fn rfc3339_millis(time: SystemTime) -> String {
    let elapsed = time.duration_since(UNIX_EPOCH).unwrap_or_default();
    format_rfc3339(elapsed.as_secs(), Some(elapsed.subsec_millis()))
}

fn format_rfc3339(seconds: u64, millis: Option<u32>) -> String {
    let days = seconds / 86_400;
    let within_day = seconds % 86_400;
    let (year, month, day) = civil_from_days(days as i64);
    let clock = format!(
        "{:02}:{:02}:{:02}",
        within_day / 3_600,
        (within_day % 3_600) / 60,
        within_day % 60
    );
    match millis {
        Some(millis) => format!("{year:04}-{month:02}-{day:02}T{clock}.{millis:03}Z"),
        None => format!("{year:04}-{month:02}-{day:02}T{clock}Z"),
    }
}

/// The current time as RFC 3339, for `ping`.
pub fn rfc3339_now() -> String {
    rfc3339(SystemTime::now())
}

/// Days since the Unix epoch to a civil date. Howard Hinnant's algorithm.
fn civil_from_days(days: i64) -> (i64, u32, u32) {
    let shifted = days + 719_468;
    let era = if shifted >= 0 {
        shifted
    } else {
        shifted - 146_096
    } / 146_097;
    let day_of_era = (shifted - era * 146_097) as u64;
    let year_of_era =
        (day_of_era - day_of_era / 1_460 + day_of_era / 36_524 - day_of_era / 146_096) / 365;
    let year = year_of_era as i64 + era * 400;
    let day_of_year = day_of_era - (365 * year_of_era + year_of_era / 4 - year_of_era / 100);
    let month_prime = (5 * day_of_year + 2) / 153;
    let day = (day_of_year - (153 * month_prime + 2) / 5 + 1) as u32;
    let month = if month_prime < 10 {
        month_prime + 3
    } else {
        month_prime - 9
    } as u32;
    (if month <= 2 { year + 1 } else { year }, month, day)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn workspace() -> tempfile::TempDir {
        tempfile::tempdir().expect("workspace")
    }

    #[test]
    fn ids_are_32_hex_characters_and_unique() {
        let registry = SessionRegistry::new(SESSION_IDLE_TIMEOUT);
        let first = registry
            .create(workspace().path(), Vec::new())
            .expect("first");
        let second = registry
            .create(workspace().path(), Vec::new())
            .expect("second");
        assert_eq!(first.id().len(), 32);
        assert!(first.id().chars().all(|c| c.is_ascii_hexdigit()));
        assert_ne!(first.id(), second.id());
    }

    #[test]
    fn the_registry_stops_at_its_session_cap() {
        let registry = SessionRegistry::with_limit(SESSION_IDLE_TIMEOUT, 1);
        let first = tempfile::tempdir().expect("first");
        let second = tempfile::tempdir().expect("second");

        let session = registry
            .create(first.path(), Vec::new())
            .expect("first session");
        let refused = registry.create(second.path(), Vec::new()).expect_err("cap");
        match refused {
            CreateError::Full { limit } => assert_eq!(limit, 1),
            other => panic!("unexpected error: {other}"),
        }
        assert_eq!(registry.len(), 1);

        assert!(registry.stop(session.id()).is_some());
        registry
            .create(second.path(), Vec::new())
            .expect("room after stop");
        assert_eq!(registry.len(), 1);
    }

    #[test]
    fn the_default_session_cap_is_64() {
        let registry = SessionRegistry::new(SESSION_IDLE_TIMEOUT);
        assert_eq!(registry.limit(), MAX_SESSIONS);
        assert_eq!(MAX_SESSIONS, 64);
    }

    #[test]
    fn list_get_and_stop() {
        let registry = SessionRegistry::new(SESSION_IDLE_TIMEOUT);
        let session = registry
            .create(workspace().path(), Vec::new())
            .expect("session");
        assert_eq!(registry.list().len(), 1);
        let fetched = registry.get(session.id()).expect("get");
        assert_eq!(fetched.id(), session.id());
        assert!(registry.stop(session.id()).is_some());
        assert!(registry.stop(session.id()).is_none());
        assert!(registry.list().is_empty());
        assert!(registry.get(session.id()).is_none());
    }

    #[test]
    fn idle_sweep_uses_the_injected_clock() {
        let registry = SessionRegistry::new(Duration::from_secs(60));
        let session = registry
            .create(workspace().path(), Vec::new())
            .expect("session");
        assert!(registry.sweep_idle(Instant::now()).is_empty());
        let removed = registry.sweep_idle(Instant::now() + Duration::from_secs(61));
        let ids: Vec<_> = removed
            .iter()
            .map(|session| session.id().to_owned())
            .collect();
        assert_eq!(ids, vec![session.id().to_owned()]);
        assert!(registry.is_empty());
    }

    #[test]
    fn a_touched_session_survives_the_sweep() {
        let registry = SessionRegistry::new(Duration::from_secs(60));
        let session = registry
            .create(workspace().path(), Vec::new())
            .expect("session");
        let now = Instant::now() + Duration::from_secs(61);
        session.touch_at(now);
        assert!(registry.sweep_idle(now).is_empty());
    }

    #[test]
    fn set_workspace_swaps_the_root() {
        let registry = SessionRegistry::new(SESSION_IDLE_TIMEOUT);
        let first = workspace();
        let second = workspace();
        let session = registry.create(first.path(), Vec::new()).expect("session");
        let swapped = registry
            .set_workspace(session.id(), second.path())
            .expect("set");
        assert_eq!(swapped.workspace(), second.path().canonicalize().unwrap());
    }

    #[test]
    fn set_workspace_keeps_the_old_root_when_the_new_root_cannot_open() {
        let registry = SessionRegistry::new(SESSION_IDLE_TIMEOUT);
        let first = workspace();
        let session = registry.create(first.path(), Vec::new()).expect("session");
        let before = session.workspace();
        let missing = first.path().join("missing-root");
        let error = registry
            .set_workspace(session.id(), &missing)
            .expect_err("missing root");
        assert!(matches!(
            error,
            SetWorkspaceError::Workspace(cottage_security::WorkspaceError::CannotResolve { .. })
        ));
        assert_eq!(session.workspace(), before);
    }

    #[test]
    fn set_workspace_reports_an_unknown_session() {
        let registry = SessionRegistry::new(SESSION_IDLE_TIMEOUT);
        let error = registry
            .set_workspace("missing", Path::new("/tmp"))
            .expect_err("missing");
        assert!(matches!(error, SetWorkspaceError::NotFound(_)));
    }

    #[test]
    fn session_json_carries_the_documented_fields() {
        let registry = SessionRegistry::new(SESSION_IDLE_TIMEOUT);
        let session = registry
            .create(workspace().path(), Vec::new())
            .expect("session");
        let value = session.to_json();
        assert_eq!(value["id"], session.id());
        assert!(value["workspace"].as_str().unwrap().starts_with('/'));
        let created = value["created_at"].as_str().expect("created_at");
        assert_eq!(created.len(), 20);
        assert!(created.ends_with('Z'));
        assert!(value["last_active_at"].as_str().is_some());
    }

    #[test]
    fn rfc3339_matches_known_instants() {
        assert_eq!(rfc3339(UNIX_EPOCH), "1970-01-01T00:00:00Z");
        assert_eq!(
            rfc3339(UNIX_EPOCH + Duration::from_secs(1_700_000_000)),
            "2023-11-14T22:13:20Z"
        );
        // A leap day, so the civil-date conversion is exercised.
        assert_eq!(
            rfc3339(UNIX_EPOCH + Duration::from_secs(1_709_164_800)),
            "2024-02-29T00:00:00Z"
        );
    }

    #[test]
    fn rfc3339_millis_keeps_three_digits() {
        assert_eq!(rfc3339_millis(UNIX_EPOCH), "1970-01-01T00:00:00.000Z");
        assert_eq!(
            rfc3339_millis(UNIX_EPOCH + Duration::from_millis(1_700_000_000_007)),
            "2023-11-14T22:13:20.007Z"
        );
    }

    #[test]
    fn a_session_gets_an_owner_only_output_folder() {
        let registry = SessionRegistry::new(SESSION_IDLE_TIMEOUT);
        let session = registry
            .create(workspace().path(), Vec::new())
            .expect("session");
        let dir = session.output_dir();
        assert_eq!(dir, output_dir_for(session.id()).as_path());
        assert!(dir.is_dir());
        let mode = std::fs::metadata(dir)
            .expect("metadata")
            .permissions()
            .mode();
        assert_eq!(mode & 0o777, OUTPUT_DIRECTORY_MODE);
    }

    #[tokio::test]
    async fn a_swept_session_is_shut_down_and_cleaned() {
        let registry = SessionRegistry::new(Duration::from_secs(60));
        let session = registry
            .create(workspace().path(), Vec::new())
            .expect("session");
        let dir = session.output_dir().to_path_buf();
        assert!(dir.is_dir());

        let removed = registry.sweep_idle(Instant::now() + Duration::from_secs(61));
        assert_eq!(removed.len(), 1);
        assert_eq!(removed[0].id(), session.id());
        assert!(registry.is_empty(), "the sweep left the session in place");

        // The daemon calls `shutdown` on every swept session; it must remove
        // the folder and leave no run behind.
        removed[0].shutdown().await;
        assert!(!dir.exists(), "the swept session kept its output folder");
    }

    #[test]
    fn a_cancel_waits_for_the_next_stream_and_clears_on_a_new_prompt() {
        let signal = RunSignal::default();
        assert!(!signal.is_active());

        signal.prompt_accepted();
        assert!(signal.is_active());

        // A cancel reports the run in flight and leaves a flag the stream
        // function consumes; Pi clearing its own abort flag cannot lose it.
        assert!(signal.cancel());
        assert!(signal.take_cancelled(), "the cancel was lost");
        assert!(!signal.take_cancelled(), "the cancel was delivered twice");

        signal.settled();
        assert!(!signal.is_active());

        // A queued prompt keeps the session active until Pi settles.
        signal.prompt_accepted();
        assert!(signal.is_active());
        assert!(signal.cancel());

        signal.settled();
        // The next accepted prompt clears the cancel rather than inheriting it.
        signal.prompt_accepted();
        assert!(!signal.take_cancelled());
        assert!(signal.is_active());
    }

    #[test]
    fn a_symlinked_output_parent_is_refused_without_touching_its_target() {
        let root = workspace();
        let victim = root.path().join("victim");
        std::fs::create_dir(&victim).expect("victim");
        std::fs::set_permissions(&victim, std::fs::Permissions::from_mode(0o755))
            .expect("victim mode");
        let parent = root.path().join(OUTPUT_DIRECTORY);
        std::os::unix::fs::symlink(&victim, &parent).expect("symlink");

        let error = create_output_dir(&parent.join("session")).expect_err("refused");
        assert_eq!(error.kind(), std::io::ErrorKind::PermissionDenied);
        let mode = std::fs::metadata(&victim)
            .expect("metadata")
            .permissions()
            .mode()
            & 0o777;
        assert_eq!(mode, 0o755, "the symlink's target was chmodded");
        assert!(
            !victim.join("session").exists(),
            "the session folder was created through the symlink"
        );
    }

    #[tokio::test]
    async fn an_approval_is_answered_once_and_cancel_denies_the_rest() {
        let registry = SessionRegistry::new(SESSION_IDLE_TIMEOUT);
        let session = registry
            .create(workspace().path(), Vec::new())
            .expect("session");

        let (first, first_rx) = session.begin_approval();
        assert!(first.starts_with("ap-"), "{first}");

        assert!(session.resolve_approval(&first, true));
        assert!(first_rx.await.expect("answered"));
        // Exactly one answer: the second reply addresses nothing.
        assert!(!session.resolve_approval(&first, true));

        // A stop denies what is still waiting rather than leaving it to time
        // out.
        let (second, second_rx) = session.begin_approval();
        assert_ne!(first, second);
        session.cancel_approvals();
        assert!(!second_rx.await.expect("answered"));
        assert!(!session.resolve_approval(&second, true));

        // A denial is a real answer too.
        let (third, third_rx) = session.begin_approval();
        assert!(session.resolve_approval(&third, false));
        assert!(!third_rx.await.expect("answered"));
    }

    #[tokio::test]
    async fn a_swept_session_denies_its_pending_approval() {
        let registry = SessionRegistry::new(Duration::from_secs(60));
        let session = registry
            .create(workspace().path(), Vec::new())
            .expect("session");
        let (_id, receiver) = session.begin_approval();

        let removed = registry.sweep_idle(Instant::now() + Duration::from_secs(61));
        assert_eq!(removed.len(), 1);
        assert!(!receiver.await.expect("answered"));
    }

    #[test]
    fn a_dropped_session_removes_its_output_folder() {
        let registry = SessionRegistry::new(SESSION_IDLE_TIMEOUT);
        let session = registry
            .create(workspace().path(), Vec::new())
            .expect("session");
        let dir = session.output_dir().to_path_buf();
        assert!(dir.is_dir());
        let stopped = registry.stop(session.id()).expect("stop");
        drop(stopped);
        drop(session);
        assert!(!dir.exists());
    }
}
