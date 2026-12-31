//! The connector command surface the settings UI calls.
//!
//! One attempt is held in memory between `begin` and `complete`: the PKCE
//! verifier stays in this process. Only the authorize URL reaches the sheet.
//! The loopback listener peeks and compares the `state` to route a callback,
//! and `complete` checks it again before the exchange. A completed or cancelled
//! attempt is dropped. Every failure reaches the renderer as one fixed
//! sentence, so no message can carry a token, a URL, or a `state` value.
//!
//! The authorization endpoints for a remote entry are discovered from the
//! server itself (RFC 9728 protected-resource metadata, then RFC 8414 or OIDC
//! authorization-server metadata), and the client registers dynamically when
//! the catalog says it may. No endpoint is hard-coded here.

use std::collections::HashMap;
use std::future::Future;
use std::pin::Pin;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde::Serialize;
use serde_json::{json, Value};
use tauri::{Emitter, State};
use tauri_plugin_opener::OpenerExt;

use super::auth::{self, AuthConfig, HttpClient, PkcePair, ReqwestClient};
use super::catalog::CatalogEntry;
use super::config::{self, AuthProfile};
use super::connector::Connector;
use super::mcpc::{McpClient, McpConnection};
use super::native::github::GithubConnector;
use super::registry;
use super::session::ConnectorStatus;
use super::state::ConnectorState;
use super::types::{
    ActionEffect, AuthKind, ConnectorAction, ConnectorError, ConnectorKind, ExecCtx, Registration,
};
use super::vault::{AppCredentials, ToolCacheState, VaultEntry};

/// How long one attempt may wait for its callback. Same window as the loopback
/// listener: when the port stops answering, the attempt stops being offered.
const ATTEMPT_TTL_MS: u64 = crate::oauth_loopback::LISTEN_TIMEOUT.as_millis() as u64;
/// Longest one metadata request may run.
const REQUEST_TIMEOUT: Duration = Duration::from_secs(20);
/// Longest the tool listing at the end of a connect may run.
const TOOL_TIMEOUT_MS: u64 = 30_000;
/// User agent sent with every metadata request.
const USER_AGENT: &str = "Cottage";
/// Event the shell emits when the loopback listener receives a callback.
const CALLBACK_EVENT: &str = "connectors-callback";
/// GitHub action that reports which account a token belongs to.
const GITHUB_WHOAMI: &str = "github_whoami";

/// The loopback return is the only callback path a connector has. Desktop and
/// Android bind it: the provider redirects the browser to `127.0.0.1`, which
/// reaches the app because the browser runs on the same device. No connector
/// has a deep-link route of its own.
#[cfg(any(desktop, target_os = "android"))]
const CONNECT_LOOPBACK: bool = true;

/// iOS has no callback path for a connector yet.
#[cfg(all(not(desktop), not(target_os = "android")))]
const CONNECT_LOOPBACK: bool = false;

const MSG_UNKNOWN_PROVIDER: &str = "unknownProvider: That app is not in the list.";
const MSG_API_KEY_PROVIDER: &str = "apiKeyProvider: That app connects with an API key.";
const MSG_NOT_SIGN_IN: &str = "notSignIn: That app does not sign in.";
const MSG_NOT_CONFIGURED: &str = "configured: Sign-in for that app is not set up in this build.";
const MSG_UNAVAILABLE: &str = "unavailable: That app could not be reached to start sign-in.";
const MSG_MOBILE: &str = "mobile: Connecting an app is not available on this device yet.";
const MSG_ATTEMPT: &str = "expired: That sign-in attempt has expired.";
const MSG_ALREADY_USED: &str = "used: That sign-in already finished.";
const MSG_FAILED: &str = "failed: That sign-in could not be completed. Start again.";
const MSG_PENDING: &str = "pending: That sign-in is still finishing.";
const MSG_OPEN: &str = "browser: The browser did not open.";
const MSG_VERIFY: &str = "verify: That sign-in could not be verified.";
const MSG_DENIED: &str = "denied: The sign-in was cancelled in the browser. Start again.";
const MSG_EXCHANGE: &str = "exchange: That app did not finish the sign-in.";
const MSG_STORE: &str = "store: The sign-in could not be saved on this device.";
const MSG_LIST: &str = "list: The connection list could not be read.";
const MSG_DISCONNECT: &str = "remove: That connection could not be removed.";
const MSG_API_KEY_ONLY: &str = "apiKeyOnly: That app does not connect with an API key.";
const MSG_API_KEY_REJECTED: &str = "token: That token was not accepted by GitHub.";
const MSG_PORT: &str =
    "port: The sign-in callback port is already in use. Close the app using it and try again.";
const MSG_APP_CREDENTIALS: &str = "appCredentials: Add this app's client ID and secret to connect.";

/// Setup details shown for providers that require user-supplied app credentials.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SetupView {
    /// Callback URL the user registers on their OAuth app.
    pub callback_url: String,
    /// Scopes the OAuth app must request.
    pub scopes: Vec<String>,
}

/// One catalog entry as the picker reads it.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CatalogView {
    /// Stable identifier used by every other command.
    pub id: String,
    /// Display name.
    pub name: String,
    /// One factual sentence describing the app.
    pub summary: String,
    /// Grouping in the picker.
    pub category: String,
    /// How the client reaches the app.
    pub kind: String,
    /// Credential mechanism the app uses.
    pub auth: String,
    /// Whether this build can start sign-in for the app now.
    pub available: bool,
    /// Registration details for providers that need user-supplied credentials.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub setup: Option<SetupView>,
}

/// What the renderer needs to finish or replay the sign-in.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BeginResult {
    /// Identifier the callback completes with.
    pub attempt_id: String,
    /// Authorization URL the system browser opens.
    pub authorize_url: String,
    /// Whether the native shell handed the URL to the system browser.
    pub opened: bool,
}

/// Payload of [`CALLBACK_EVENT`].
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
struct CallbackEvent {
    attempt_id: String,
    callback_url: String,
}

/// The authorization endpoints one attempt runs against.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Endpoints {
    /// Where the browser is sent.
    pub authorize_url: String,
    /// Where the code is exchanged.
    pub token_url: String,
    /// Client identifier the exchange is made with.
    pub client_id: String,
    /// Installed-app secret the token endpoint requires, when any.
    pub client_secret: Option<String>,
    /// Scopes requested from the provider.
    pub scopes: Vec<String>,
    /// RFC 8707 resource named by the provider's metadata, when published.
    pub resource: Option<String>,
}

/// Supplies the authorization endpoints for one catalog entry.
///
/// The live implementation discovers them from the provider; tests supply a
/// fixed set so no flow needs a network.
pub trait EndpointSource: Send + Sync {
    /// Resolves the endpoints for `entry`, registering the client when the
    /// catalog allows it.
    fn endpoints<'a>(
        &'a self,
        entry: &'static CatalogEntry,
        redirect_uri: &'a str,
        app_credentials: Option<&'a AppCredentials>,
    ) -> Pin<Box<dyn Future<Output = Result<Endpoints, ConnectorError>> + Send + 'a>>;
}

/// Endpoints discovered from the provider at connect time.
pub struct LiveEndpoints;

impl EndpointSource for LiveEndpoints {
    fn endpoints<'a>(
        &'a self,
        entry: &'static CatalogEntry,
        redirect_uri: &'a str,
        app_credentials: Option<&'a AppCredentials>,
    ) -> Pin<Box<dyn Future<Output = Result<Endpoints, ConnectorError>> + Send + 'a>> {
        Box::pin(live_endpoints(entry, redirect_uri, app_credentials))
    }
}

/// One authorization flow waiting for its callback.
struct Attempt {
    /// Catalog identifier of the provider.
    provider: &'static str,
    /// How the client reaches the provider.
    kind: ConnectorKind,
    /// Endpoint the cached tool list comes from, for a remote provider.
    tool_url: Option<&'static str>,
    /// Secret held until the code is exchanged.
    pkce: PkcePair,
    /// Value the callback must echo.
    state: String,
    /// Account identifier: the attempt id, unless the provider names one.
    account_id: String,
    /// URL the browser opens, kept so it can be opened again.
    authorize_url: String,
    /// OAuth profile for the provider, when it has fixed OAuth.
    profile: Option<AuthProfile>,
    /// User-supplied app credentials held until sign-in succeeds.
    app_credentials: Option<AppCredentials>,
    /// Everything the exchange needs.
    config: AuthConfig,
    /// When the attempt was started.
    created_ms: u64,
    /// The listener that receives the callback. Dropping it ends the wait.
    loopback: Option<crate::oauth_loopback::LoopbackReturn>,
}

/// The attempts in flight, behind the managed state.
///
/// The mutexes sit behind `Arc` so the loopback listener can peek the state of
/// one attempt without owning the managed state.
#[derive(Clone, Default)]
pub struct ConnectorAttempts {
    attempts: Arc<Mutex<HashMap<String, Attempt>>>,
    /// Attempts a callback consumed, with their outcome, so a replay can name
    /// what happened instead of calling every missing id expired.
    finished: Arc<Mutex<HashMap<String, (AttemptOutcome, u64)>>>,
}

/// What an attempt id names now.
#[derive(Clone, Debug, PartialEq, Eq)]
enum AttemptLookup {
    /// Still waiting, with the URL to open again.
    Waiting(String),
    /// Taken by a callback whose exchange is still running.
    Pending,
    /// Taken by a callback that completed and stored the account.
    Used,
    /// Taken by a callback that could not complete.
    Failed,
    /// Never started, cancelled, or past its TTL.
    Expired,
}

/// How a consumed attempt ended.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum AttemptOutcome {
    Pending,
    Used,
    Failed,
}

impl ConnectorAttempts {
    /// An empty store.
    pub fn new() -> Self {
        Self::default()
    }

    /// Stores an attempt, first dropping every attempt that has lapsed.
    fn insert(&self, attempt_id: String, attempt: Attempt, now_ms: u64) {
        let mut attempts = self.lock();
        attempts.retain(|_, stored| now_ms.saturating_sub(stored.created_ms) < ATTEMPT_TTL_MS);
        attempts.insert(attempt_id, attempt);
        self.finished_retain(now_ms);
    }

    /// Whether a callback's state belongs to this waiting attempt.
    fn state_matches(&self, attempt_id: &str, state: &str, now_ms: u64) -> bool {
        if state.is_empty() {
            return false;
        }
        let attempts = self.lock();
        let Some(attempt) = attempts.get(attempt_id) else {
            return false;
        };
        if now_ms.saturating_sub(attempt.created_ms) >= ATTEMPT_TTL_MS {
            return false;
        }

        auth::constant_time_eq(attempt.state.as_bytes(), state.as_bytes())
    }

    /// Reads what an attempt id names without consuming the attempt.
    fn lookup(&self, attempt_id: &str, now_ms: u64) -> AttemptLookup {
        {
            let attempts = self.lock();
            if let Some(attempt) = attempts.get(attempt_id) {
                return if now_ms.saturating_sub(attempt.created_ms) < ATTEMPT_TTL_MS {
                    AttemptLookup::Waiting(attempt.authorize_url.clone())
                } else {
                    AttemptLookup::Expired
                };
            }
        }

        self.finished_retain(now_ms);
        let finished = self.finished_lock();
        match finished.get(attempt_id) {
            Some((outcome, created_ms)) if now_ms.saturating_sub(*created_ms) < ATTEMPT_TTL_MS => {
                match outcome {
                    AttemptOutcome::Pending => AttemptLookup::Pending,
                    AttemptOutcome::Used => AttemptLookup::Used,
                    AttemptOutcome::Failed => AttemptLookup::Failed,
                }
            }
            _ => AttemptLookup::Expired,
        }
    }

    /// Takes an attempt. A second call for the same id finds nothing. The id is
    /// marked pending until the flow names its outcome.
    fn take(&self, attempt_id: &str, now_ms: u64) -> Option<Attempt> {
        let mut attempts = self.lock();
        let attempt = attempts.remove(attempt_id)?;
        if now_ms.saturating_sub(attempt.created_ms) >= ATTEMPT_TTL_MS {
            return None;
        }
        self.finished_lock().insert(
            attempt_id.to_string(),
            (AttemptOutcome::Pending, attempt.created_ms),
        );

        Some(attempt)
    }

    /// Records how a consumed attempt ended.
    fn finish(&self, attempt_id: &str, created_ms: u64, connected: bool) {
        self.finished_lock().insert(
            attempt_id.to_string(),
            (
                if connected {
                    AttemptOutcome::Used
                } else {
                    AttemptOutcome::Failed
                },
                created_ms,
            ),
        );
    }

    /// Forgets an attempt and aborts its listener.
    fn remove(&self, attempt_id: &str) {
        self.lock().remove(attempt_id);
    }

    /// Number of attempts waiting. Used by tests.
    #[cfg(test)]
    fn len(&self) -> usize {
        self.lock().len()
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, HashMap<String, Attempt>> {
        self.attempts
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    fn finished_lock(&self) -> std::sync::MutexGuard<'_, HashMap<String, (AttemptOutcome, u64)>> {
        self.finished
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    fn finished_retain(&self, now_ms: u64) {
        self.finished_lock()
            .retain(|_, (_, created_ms)| now_ms.saturating_sub(*created_ms) < ATTEMPT_TTL_MS);
    }
}

/// The connector catalog in display order, limited to entries this build can
/// connect.
///
/// An address-only entry has neither an endpoint nor a sign-in flow, so
/// `connectors_begin` refuses it. An entry without its build configuration
/// cannot start sign-in either. Offering either in the picker would be a
/// control that cannot act, so the list the picker reads never contains one.
#[tauri::command]
pub fn connectors_catalog() -> Vec<CatalogView> {
    visible_catalog_views(
        option_env!("COTTAGE_GOOGLE_CLIENT_ID"),
        option_env!("COTTAGE_MICROSOFT_CLIENT_ID"),
    )
}

/// Builds the full catalog list for supplied build configuration.
///
/// A pure helper so tests can exercise availability without process globals.
pub fn catalog_views(
    google_client_id: Option<&str>,
    microsoft_client_id: Option<&str>,
) -> Vec<CatalogView> {
    registry::list()
        .iter()
        .filter(|entry| entry.kind != ConnectorKind::Address && entry.auth != AuthKind::None)
        .map(|entry| catalog_view(entry, google_client_id, microsoft_client_id))
        .collect()
}

/// The picker list: only the entries this build can actually connect.
fn visible_catalog_views(
    google_client_id: Option<&str>,
    microsoft_client_id: Option<&str>,
) -> Vec<CatalogView> {
    catalog_views(google_client_id, microsoft_client_id)
        .into_iter()
        .filter(|view| view.available)
        .collect()
}

/// One status per saved account.
#[tauri::command]
pub async fn connectors_list(
    state: State<'_, ConnectorState>,
) -> Result<Vec<ConnectorStatus>, String> {
    state
        .refresh_online()
        .await
        .map_err(|_| MSG_LIST.to_string())
}

/// Starts one sign-in and returns the URL the browser opens.
#[tauri::command]
pub async fn connectors_begin(
    app: tauri::AppHandle,
    attempts: State<'_, ConnectorAttempts>,
    state: State<'_, ConnectorState>,
    provider: String,
    app_client_id: Option<String>,
    app_client_secret: Option<String>,
) -> Result<BeginResult, String> {
    let entry = entry_for(&provider).map_err(str::to_string)?;
    // Checked before the listener binds, so a refused app never opens a port.
    check_entry(entry).map_err(str::to_string)?;
    if !config::is_available(
        entry,
        option_env!("COTTAGE_GOOGLE_CLIENT_ID"),
        option_env!("COTTAGE_MICROSOFT_CLIENT_ID"),
    ) {
        return Err(MSG_NOT_CONFIGURED.to_string());
    }

    let needs_app_credentials =
        config::profile(entry).is_some_and(AuthProfile::needs_app_credentials);
    let supplied_id_present = app_client_id
        .as_deref()
        .is_some_and(|value| !value.trim().is_empty());
    let supplied_secret_present = app_client_secret
        .as_deref()
        .is_some_and(|value| !value.trim().is_empty());
    let stored_credentials =
        if needs_app_credentials && !supplied_id_present && !supplied_secret_present {
            state.load_app_credentials(entry.id).unwrap_or(None)
        } else {
            None
        };
    let app_credentials = resolve_app_credentials(
        entry,
        app_client_id.as_deref(),
        app_client_secret.as_deref(),
        stored_credentials,
    )
    .map_err(str::to_string)?;

    let attempt_id = random_hex(16);
    let fixed_port = config::profile(entry).and_then(AuthProfile::fixed_port);
    let loopback = if CONNECT_LOOPBACK {
        let callback_attempt = attempt_id.clone();
        let handle = app.clone();
        let guard_attempts = attempts.inner().clone();
        let guard_attempt_id = attempt_id.clone();
        let accept = move |url: &str| {
            callback_state(url).is_some_and(|state| {
                guard_attempts.state_matches(&guard_attempt_id, &state, now_ms())
            })
        };
        Some(
            crate::oauth_loopback::start_at_port(
                crate::oauth_loopback::Callback::Connector,
                config::loopback_path(entry),
                fixed_port,
                accept,
                move |callback_url| {
                    let payload = CallbackEvent {
                        attempt_id: callback_attempt.clone(),
                        callback_url,
                    };
                    if handle.emit_to("main", CALLBACK_EVENT, payload).is_err() {
                        log::warn!("Could not deliver a connector callback");
                    }
                },
            )
            .map_err(|error| loopback_failure(&error, fixed_port))?,
        )
    } else {
        None
    };
    let Some(loopback) = loopback else {
        return Err(MSG_MOBILE.to_string());
    };

    let redirect_uri = loopback.url.clone();
    let started_ms = now_ms();
    let (authorize_url, mut attempt) = plan_begin(
        entry,
        &LiveEndpoints,
        &redirect_uri,
        attempt_id.clone(),
        started_ms,
        app_credentials,
    )
    .await
    .map_err(str::to_string)?;
    attempt.loopback = Some(loopback);
    attempts.insert(attempt_id.clone(), attempt, started_ms);

    // Android freezes a cached process once Chrome is in front, and a frozen
    // listener accepts the browser's socket without answering it. The
    // foreground service keeps the process running for the attempt's window;
    // every other shell treats this as a no-op.
    tauri_plugin_android_signin::start().await;

    // The native shell owns the browser hand-off: the plugin's IPC scope covers
    // only the app's own hosts, while a provider authorize host is arbitrary.
    // A failure is reported, never raised: the attempt is still valid, so the
    // renderer can offer the URL again.
    let result = finish_begin(attempt_id, authorize_url, |url| open_in_browser(&app, url));
    if !result.opened {
        // The attempt stays valid for a retry, but no browser is waiting on the
        // listener, so the keepalive has nothing to hold.
        tauri_plugin_android_signin::stop().await;
    }

    Ok(result)
}

/// Opens one stored attempt's authorize URL again.
#[tauri::command]
pub async fn connectors_open(
    app: tauri::AppHandle,
    attempts: State<'_, ConnectorAttempts>,
    attempt_id: String,
) -> Result<(), String> {
    tauri_plugin_android_signin::start().await;
    let result = open_attempt(&attempts, &attempt_id, now_ms(), |url| {
        open_in_browser(&app, url)
    });
    if result.is_err() {
        tauri_plugin_android_signin::stop().await;
    }

    result.map_err(str::to_string)
}

/// Completes one sign-in from the callback the listener received.
#[tauri::command]
pub async fn connectors_complete(
    state: State<'_, ConnectorState>,
    attempts: State<'_, ConnectorAttempts>,
    attempt_id: String,
    callback_url: String,
) -> Result<ConnectorStatus, String> {
    let http = ReqwestClient::new().map_err(|_| MSG_EXCHANGE.to_string())?;
    let result = complete_with(
        &state,
        &attempts,
        &http,
        &attempt_id,
        &callback_url,
        now_ms(),
    )
    .await
    .map_err(str::to_string);
    // The callback arrived, so the browser no longer needs the listener. Stop
    // even on a failed exchange: the attempt is consumed and cannot be retried.
    tauri_plugin_android_signin::stop().await;

    result
}

/// Cancels one waiting sign-in.
#[tauri::command]
pub async fn connectors_cancel(
    attempts: State<'_, ConnectorAttempts>,
    attempt_id: String,
) -> Result<(), String> {
    attempts.remove(&attempt_id);
    tauri_plugin_android_signin::stop().await;
    Ok(())
}

/// Forgets one connected account.
#[tauri::command]
pub async fn connectors_disconnect(
    state: State<'_, ConnectorState>,
    provider: String,
    account_id: String,
) -> Result<(), String> {
    state
        .disconnect(&provider, &account_id)
        .map_err(|_| MSG_DISCONNECT.to_string())?;
    state.refresh().map_err(|_| MSG_LIST.to_string())?;

    Ok(())
}

/// Stores an API key after the provider confirms which account it belongs to.
#[tauri::command]
pub async fn connectors_api_key(
    state: State<'_, ConnectorState>,
    provider: String,
    token: String,
) -> Result<ConnectorStatus, String> {
    let entry = api_key_entry(&provider)?;
    let token = token.trim().to_string();
    if token.is_empty() {
        return Err(MSG_API_KEY_REJECTED.to_string());
    }

    store_api_key(&state, entry, &token, verify_api_key(entry, &token)).await
}

/// Builds the begin payload around the browser hand-off, so the reported
/// `opened` flag has one path a test can drive without an app handle.
fn finish_begin(
    attempt_id: String,
    authorize_url: String,
    mut open: impl FnMut(&str) -> bool,
) -> BeginResult {
    let opened = open(&authorize_url);

    BeginResult {
        attempt_id,
        authorize_url,
        opened,
    }
}

/// Opens one attempt without consuming it, so a failed hand-off can be retried.
fn open_attempt(
    attempts: &ConnectorAttempts,
    attempt_id: &str,
    now_ms: u64,
    mut open: impl FnMut(&str) -> bool,
) -> Result<(), &'static str> {
    let url = match attempts.lookup(attempt_id, now_ms) {
        AttemptLookup::Waiting(url) => url,
        AttemptLookup::Pending => return Err(MSG_PENDING),
        AttemptLookup::Used => return Err(MSG_ALREADY_USED),
        AttemptLookup::Failed => return Err(MSG_FAILED),
        AttemptLookup::Expired => return Err(MSG_ATTEMPT),
    };

    if !open(&url) {
        return Err(MSG_OPEN);
    }

    Ok(())
}

/// Hands one URL to the system browser. The plugin's error text is dropped:
/// it can carry the URL, and the URL carries the PKCE challenge and the state.
fn open_in_browser(app: &tauri::AppHandle, url: &str) -> bool {
    if app.opener().open_url(url, None::<&str>).is_ok() {
        return true;
    }
    log::warn!("Could not open a connector sign-in page");
    false
}

/// Builds one attempt, without storing it.
///
/// The caller has already bound the callback path, so the redirect target is
/// fixed before the provider is told about it.
async fn plan_begin<S: EndpointSource>(
    entry: &'static CatalogEntry,
    source: &S,
    redirect_uri: &str,
    attempt_id: String,
    now_ms: u64,
    app_credentials: Option<AppCredentials>,
) -> Result<(String, Attempt), &'static str> {
    check_entry(entry)?;
    let profile = config::profile(entry);
    let endpoints = source
        .endpoints(entry, redirect_uri, app_credentials.as_ref())
        .await
        .map_err(|error| {
            log::warn!("Could not start sign-in for {}: {}", entry.id, error);
            failure(&error)
        })?;
    let pkce = PkcePair::generate();
    let state = random_hex(16);
    let config = AuthConfig {
        authorize_url: endpoints.authorize_url.clone(),
        token_url: endpoints.token_url,
        refresh_url: profile
            .filter(|profile| profile.refresh_url() != profile.token_url())
            .map(|profile| profile.refresh_url().to_string()),
        registration_url: None,
        client_id: endpoints.client_id,
        client_secret: endpoints.client_secret,
        redirect_uri: redirect_uri.to_string(),
        scopes: endpoints.scopes,
        scope_param: profile
            .map(|profile| profile.scope_param().to_string())
            .unwrap_or_else(|| "scope".to_string()),
        scope_separator: profile
            .map(|profile| profile.scope_separator())
            .unwrap_or(' '),
        client_auth: profile
            .map(|profile| profile.client_auth())
            .unwrap_or_default(),
        token_format: profile
            .map(|profile| profile.token_format())
            .unwrap_or_default(),
        resource: endpoints
            .resource
            .or_else(|| profile.and_then(|profile| profile.resource_for(entry)))
            .filter(|resource| !resource.is_empty()),
        extra_params: profile
            .map(|profile| {
                profile
                    .extra_authorize_params()
                    .iter()
                    .map(|(name, value)| (name.to_string(), value.to_string()))
                    .collect()
            })
            .unwrap_or_default(),
    };
    let authorize_url = auth::authorize_url(&config, &state, &pkce);
    let attempt = Attempt {
        provider: entry.id,
        kind: entry.kind,
        tool_url: entry.url,
        pkce,
        state,
        account_id: attempt_id,
        authorize_url: authorize_url.clone(),
        profile,
        app_credentials,
        config,
        created_ms: now_ms,
        loopback: None,
    };

    Ok((authorize_url, attempt))
}

/// Resolves app credentials for providers where the user supplies the OAuth app.
///
/// A complete supplied pair wins. A partial pair is refused rather than mixed
/// with stored credentials. With neither supplied, the stored pair is used;
/// when that is also absent the specific app-credentials refusal is returned.
fn resolve_app_credentials(
    entry: &CatalogEntry,
    app_client_id: Option<&str>,
    app_client_secret: Option<&str>,
    stored: Option<AppCredentials>,
) -> Result<Option<AppCredentials>, &'static str> {
    let Some(profile) = config::profile(entry) else {
        return Ok(None);
    };
    if !profile.needs_app_credentials() {
        return Ok(None);
    }

    let client_id = app_client_id
        .map(str::trim)
        .filter(|value| !value.is_empty());
    let client_secret = app_client_secret
        .map(str::trim)
        .filter(|value| !value.is_empty());
    match (client_id, client_secret) {
        (Some(client_id), Some(client_secret)) => Ok(Some(AppCredentials {
            client_id: client_id.to_string(),
            client_secret: client_secret.to_string(),
        })),
        (Some(_), None) | (None, Some(_)) => Err(MSG_APP_CREDENTIALS),
        (None, None) => stored.map(Some).ok_or(MSG_APP_CREDENTIALS),
    }
}

/// Maps a loopback bind failure to its user-facing refusal.
fn loopback_failure(error: &std::io::Error, fixed_port: Option<u16>) -> &'static str {
    if fixed_port.is_some() && error.kind() == std::io::ErrorKind::AddrInUse {
        MSG_PORT
    } else {
        MSG_UNAVAILABLE
    }
}

/// Future returned by the native token verifier.
type VerifyFuture = Pin<Box<dyn Future<Output = Result<String, ConnectorError>> + Send>>;

/// Native verifier used by the production connect flow.
type NativeVerifier = dyn Fn(&'static str, &str) -> VerifyFuture + Send + Sync;

fn verify_with_native(provider: &'static str, token: &str) -> VerifyFuture {
    let token = token.to_string();
    Box::pin(async move { super::native::verify(provider, &token).await })
}

/// Completes one attempt over a supplied HTTP client.
async fn complete_with<H: HttpClient>(
    state: &ConnectorState,
    attempts: &ConnectorAttempts,
    http: &H,
    attempt_id: &str,
    callback_url: &str,
    now_ms: u64,
) -> Result<ConnectorStatus, &'static str> {
    complete_with_verify(
        state,
        attempts,
        http,
        attempt_id,
        callback_url,
        now_ms,
        &verify_with_native,
    )
    .await
}

/// Completes one attempt with an explicit native verifier, for tests.
async fn complete_with_verify<H: HttpClient>(
    state: &ConnectorState,
    attempts: &ConnectorAttempts,
    http: &H,
    attempt_id: &str,
    callback_url: &str,
    now_ms: u64,
    verify: &NativeVerifier,
) -> Result<ConnectorStatus, &'static str> {
    complete_with_take_verify(
        state,
        attempts,
        http,
        attempt_id,
        callback_url,
        now_ms,
        |attempt_id, now_ms| attempts.take(attempt_id, now_ms),
        verify,
    )
    .await
}

/// The take step is a parameter so a test can drive the race where the lookup
/// still sees a waiting attempt but another caller consumes it before the take.
async fn complete_with_take<H: HttpClient, T>(
    state: &ConnectorState,
    attempts: &ConnectorAttempts,
    http: &H,
    attempt_id: &str,
    callback_url: &str,
    now_ms: u64,
    take: T,
) -> Result<ConnectorStatus, &'static str>
where
    T: Fn(&str, u64) -> Option<Attempt>,
{
    complete_with_take_verify(
        state,
        attempts,
        http,
        attempt_id,
        callback_url,
        now_ms,
        take,
        &verify_with_native,
    )
    .await
}

async fn complete_with_take_verify<H: HttpClient, T>(
    state: &ConnectorState,
    attempts: &ConnectorAttempts,
    http: &H,
    attempt_id: &str,
    callback_url: &str,
    now_ms: u64,
    take: T,
    verify: &NativeVerifier,
) -> Result<ConnectorStatus, &'static str>
where
    T: Fn(&str, u64) -> Option<Attempt>,
{
    // Taking the attempt is what makes it single use. Look first so a replay
    // names the state it is in: in flight, stored, failed, or expired.
    match attempts.lookup(attempt_id, now_ms) {
        AttemptLookup::Waiting(_) => {}
        AttemptLookup::Pending => return Err(MSG_PENDING),
        AttemptLookup::Used => return Err(MSG_ALREADY_USED),
        AttemptLookup::Failed => return Err(MSG_FAILED),
        AttemptLookup::Expired => return Err(MSG_ATTEMPT),
    }
    // The lookup just saw a waiting attempt and `now_ms` has not moved, so a
    // missing take means another caller consumed it: cancel or a second
    // completion, not expiry.
    let attempt = take(attempt_id, now_ms).ok_or(MSG_ALREADY_USED)?;
    let created_ms = attempt.created_ms;
    let outcome = finish_complete(state, http, attempt, callback_url, now_ms, verify).await;
    // A consumed attempt is only "used" when the account was actually stored.
    // A forged state, a refused exchange or a failed write is a failure, not a
    // completed connection.
    attempts.finish(attempt_id, created_ms, outcome.is_ok());

    outcome
}

/// Runs one taken attempt through the callback, exchange and store.
async fn finish_complete<H: HttpClient>(
    state: &ConnectorState,
    http: &H,
    attempt: Attempt,
    callback_url: &str,
    now_ms: u64,
    verify: &NativeVerifier,
) -> Result<ConnectorStatus, &'static str> {
    let callback = Callback::parse(callback_url)
        .and_then(|callback| {
            auth::validate_callback(&attempt.state, &callback.state)
                .ok()
                .map(|()| callback)
        })
        .ok_or(MSG_VERIFY)?;
    if callback.denied {
        return Err(MSG_DENIED);
    }
    let code = callback.code.ok_or(MSG_VERIFY)?;

    let tokens = auth::exchange_code(http, &attempt.config, &code, &attempt.pkce.verifier)
        .await
        .map_err(|error| {
            log::warn!("Connector token exchange failed: {error}");
            MSG_EXCHANGE
        })?;
    // The token response is not an identity: no provider here names the account
    // in it, so the attempt id is the stable name for the saved account.
    let account_id = attempt.account_id.clone();
    let mut stored = tokens.to_vault(now_ms, None);
    let native_oauth = registry::find(attempt.provider)
        .is_some_and(|entry| entry.kind == ConnectorKind::Native && entry.auth == AuthKind::OAuth2);
    if native_oauth {
        match verify(attempt.provider, &tokens.access_token).await {
            Ok(label) => {
                let label = label.trim();
                if !label.is_empty() {
                    stored.account_label = Some(label.to_string());
                }
            }
            Err(error) => {
                log::warn!(
                    "Connector token verification failed for {}: {}",
                    attempt.provider,
                    error
                );
                return Err(MSG_VERIFY);
            }
        }
    }
    stored.token_url = Some(
        attempt
            .config
            .refresh_url
            .clone()
            .unwrap_or_else(|| attempt.config.token_url.clone()),
    );
    stored.client_id = Some(attempt.config.client_id.clone());
    state
        .store(attempt.provider, &account_id, &stored)
        .map_err(|_| MSG_STORE)?;
    // Supplied app credentials are written only after the account itself was
    // stored, so a failed store cannot leave credentials behind for a sign-in
    // that never completed.
    if let Some(credentials) = &attempt.app_credentials {
        state
            .store_app_credentials(attempt.provider, credentials)
            .map_err(|_| MSG_STORE)?;
    }
    // A provider that names no account gets one saved row per attempt, but the
    // registry holds one connector per provider. Dropping the account this
    // sign-in replaces keeps the list at one row instead of two identical ones.
    if state
        .forget_other_accounts(attempt.provider, &account_id)
        .is_err()
    {
        log::warn!(
            "{} kept a superseded account after reconnecting",
            attempt.provider
        );
    }

    // The account is stored, so the connect has succeeded. Everything below is
    // best effort: a tool list that cannot be fetched leaves the row usable
    // with no cached actions, and a list refresh failure still answers Ok so
    // the callback path reloads the list instead of reporting a false failure.
    if let Some(url) = attempt.tool_url {
        if cache_tools(state, attempt.provider, url, &account_id, &stored)
            .await
            .is_err()
        {
            log::debug!(
                "{} connected without updating the tool cache",
                attempt.provider
            );
        }
    }

    let fallback = ConnectorStatus::Ready {
        provider: attempt.provider.to_string(),
        account_id: account_id.clone(),
        actions: None,
    };
    match state.refresh() {
        Ok(statuses) => Ok(status_for(statuses, attempt.provider, &account_id).unwrap_or(fallback)),
        Err(_) => Ok(fallback),
    }
}

/// Caches the tools a remote provider offers, so a restart lists them offline.
///
/// A provider that will not list its tools still leaves a usable connection:
/// the token is already stored and the account reports an unknown action count.
async fn cache_tools(
    state: &ConnectorState,
    provider: &'static str,
    url: &str,
    account_id: &str,
    stored: &VaultEntry,
) -> Result<(), &'static str> {
    let connection = McpConnection {
        url: url.to_string(),
        bearer: stored.access_token.clone(),
    };
    record_tools(
        state,
        provider,
        account_id,
        stored,
        McpClient::list_tools(&connection, TOOL_TIMEOUT_MS).await,
    )
}

/// Persists a successful tool list, including an empty one, and leaves the
/// cache absent when the list could not be obtained.
fn record_tools(
    state: &ConnectorState,
    provider: &'static str,
    account_id: &str,
    stored: &VaultEntry,
    listed: Result<Vec<ConnectorAction>, ConnectorError>,
) -> Result<(), &'static str> {
    let actions = match listed {
        Ok(actions) => actions,
        Err(error) => {
            // Leave the cache absent: an empty list was never obtained, so the
            // status must report an unknown action count, not zero.
            log::warn!("Could not list tools for {provider}: {error}");
            return Ok(());
        }
    };

    // An empty list is a successful answer and is stored as `[]` with the
    // listed state, so a restart still tells "zero tools" apart from "never
    // listed".
    let mut cached = stored.clone();
    cached.tool_cache = Some(tool_cache(&actions));
    cached.tool_cache_state = ToolCacheState::Listed;
    state
        .store(provider, account_id, &cached)
        .map_err(|_| MSG_STORE)
}

/// Stores one API key, after `verify` names the account it belongs to.
async fn store_api_key<F>(
    state: &ConnectorState,
    entry: &'static CatalogEntry,
    token: &str,
    verify: F,
) -> Result<ConnectorStatus, String>
where
    F: Future<Output = Result<String, ConnectorError>>,
{
    let account = verify
        .await
        .map(|account| account.trim().to_string())
        .map_err(|_| MSG_API_KEY_REJECTED.to_string())?;
    if account.is_empty() {
        return Err(MSG_API_KEY_REJECTED.to_string());
    }

    let stored = VaultEntry {
        access_token: token.to_string(),
        refresh_token: None,
        expires_at_ms: None,
        scopes: Vec::new(),
        token_url: None,
        client_id: None,
        account_label: Some(account.clone()),
        tool_cache: None,
        tool_cache_state: ToolCacheState::Unknown,
    };
    state
        .store(entry.id, &account, &stored)
        .map_err(|_| MSG_STORE.to_string())?;
    let statuses = state.refresh().map_err(|_| MSG_LIST.to_string())?;

    status_for(statuses, entry.id, &account).ok_or_else(|| MSG_STORE.to_string())
}

/// Asks the provider which account a key belongs to.
async fn verify_api_key(
    entry: &'static CatalogEntry,
    token: &str,
) -> Result<String, ConnectorError> {
    match entry.id {
        "github" => {
            let connector = GithubConnector::new(token.to_string());
            let context = ExecCtx {
                account_id: String::new(),
                request_id: "connect".to_string(),
                deadline_ms: 0,
            };
            let account = connector
                .execute(&context, GITHUB_WHOAMI, json!({}))
                .await?;

            account
                .get("login")
                .and_then(Value::as_str)
                .filter(|login| !login.is_empty())
                .map(str::to_string)
                .ok_or_else(|| ConnectorError::Provider {
                    status: 200,
                    message: "no account in the token response".to_string(),
                })
        }
        _ => Err(ConnectorError::Unsupported(
            "this build cannot verify that provider's key".to_string(),
        )),
    }
}

/// Finds a catalog entry, or explains why it cannot be connected.
fn entry_for(provider: &str) -> Result<&'static CatalogEntry, &'static str> {
    registry::find(provider).ok_or(MSG_UNKNOWN_PROVIDER)
}

/// Refuses an entry the sign-in flow cannot serve.
fn check_entry(entry: &CatalogEntry) -> Result<(), &'static str> {
    match entry.auth {
        AuthKind::ApiKey => Err(MSG_API_KEY_PROVIDER),
        AuthKind::None => Err(MSG_NOT_SIGN_IN),
        AuthKind::OAuth2 | AuthKind::McpDcr => match (entry.kind, entry.auth) {
            (ConnectorKind::RemoteMcp, _) | (ConnectorKind::Native, AuthKind::OAuth2) => Ok(()),
            _ => Err(MSG_NOT_CONFIGURED),
        },
    }
}

/// Finds a native entry that connects with an API key.
fn api_key_entry(provider: &str) -> Result<&'static CatalogEntry, String> {
    let entry = entry_for(provider).map_err(str::to_string)?;
    if entry.kind != ConnectorKind::Native || entry.auth != AuthKind::ApiKey {
        return Err(MSG_API_KEY_ONLY.to_string());
    }

    Ok(entry)
}

/// Maps a connector failure to one sentence, so a message can never carry a
/// token, a URL, or a provider detail.
fn failure(error: &ConnectorError) -> &'static str {
    match error {
        ConnectorError::AuthRequired | ConnectorError::AuthExpired => MSG_VERIFY,
        ConnectorError::Unsupported(_) => MSG_NOT_CONFIGURED,
        ConnectorError::NotAllowed(_)
        | ConnectorError::InvalidInput(_)
        | ConnectorError::Transport(_)
        | ConnectorError::Provider { .. } => MSG_UNAVAILABLE,
    }
}

/// Picks the status a connect or disconnect just produced.
fn status_for(
    statuses: Vec<ConnectorStatus>,
    provider: &str,
    account_id: &str,
) -> Option<ConnectorStatus> {
    statuses.into_iter().find(|status| match status {
        ConnectorStatus::Ready {
            provider: stored,
            account_id: stored_account,
            ..
        }
        | ConnectorStatus::Expired {
            provider: stored,
            account_id: stored_account,
        } => stored == provider && stored_account == account_id,
        ConnectorStatus::Unsupported {
            provider: stored, ..
        } => stored == provider,
    })
}

/// One catalog entry as the picker reads it.
fn catalog_view(
    entry: &CatalogEntry,
    google_client_id: Option<&str>,
    microsoft_client_id: Option<&str>,
) -> CatalogView {
    let setup = config::profile(entry)
        .filter(|profile| profile.needs_app_credentials())
        .map(|_| SetupView {
            callback_url: config::setup_callback_url(),
            scopes: entry.scopes.iter().map(|scope| scope.to_string()).collect(),
        });
    CatalogView {
        id: entry.id.to_string(),
        name: entry.name.to_string(),
        summary: entry.summary.to_string(),
        category: match entry.category {
            super::catalog::Category::Productivity => "productivity",
            super::catalog::Category::Communication => "communication",
            super::catalog::Category::Teams => "teams",
            super::catalog::Category::Business => "business",
            super::catalog::Category::Developer => "developer",
        }
        .to_string(),
        kind: match entry.kind {
            ConnectorKind::Native => "native",
            ConnectorKind::RemoteMcp => "remoteMcp",
            ConnectorKind::Address => "address",
        }
        .to_string(),
        auth: match entry.auth {
            AuthKind::OAuth2 => "oauth2",
            AuthKind::McpDcr => "mcpDcr",
            AuthKind::ApiKey => "apiKey",
            AuthKind::None => "none",
        }
        .to_string(),
        available: config::is_available(entry, google_client_id, microsoft_client_id),
        setup,
    }
}

/// The `state` a connector callback carries, if exactly one is present.
fn callback_state(url: &str) -> Option<String> {
    let parsed = reqwest::Url::parse(url).ok()?;
    let mut state = None;
    for (key, value) in parsed.query_pairs() {
        if key == "state" {
            if state.is_some() {
                return None;
            }
            state = Some(value.into_owned());
        }
    }

    state
}

/// The callback query, as the provider returned it.
struct Callback {
    /// Authorization code, absent when the provider reported an error.
    code: Option<String>,
    /// Whether the provider reported a declined sign-in.
    denied: bool,
    /// Value that must match the attempt.
    state: String,
}

impl Callback {
    /// Reads a callback URL. A missing state, a repeated state, or both a code
    /// and an error is refused rather than guessed at.
    fn parse(url: &str) -> Option<Self> {
        let parsed = reqwest::Url::parse(url).ok()?;
        let mut state: Option<String> = None;
        let mut code: Option<String> = None;
        let mut failed = false;

        for (name, value) in parsed.query_pairs() {
            match name.as_ref() {
                "state" => {
                    if state.is_some() {
                        return None;
                    }
                    state = Some(value.into_owned());
                }
                "code" => {
                    if code.is_some() || failed {
                        return None;
                    }
                    let value = value.into_owned();
                    if value.is_empty() {
                        return None;
                    }
                    code = Some(value);
                }
                "error" => {
                    if code.is_some() || failed {
                        return None;
                    }
                    failed = true;
                }
                _ => {}
            }
        }

        Some(Self {
            code: if failed { None } else { code },
            denied: failed,
            state: state?,
        })
    }
}

/// The cached tool list, in the shape `McpConnector` reads back.
fn tool_cache(actions: &[ConnectorAction]) -> Value {
    Value::Array(
        actions
            .iter()
            .map(|action| {
                json!({
                    "name": action.name,
                    "description": action.description,
                    "inputSchema": action.input_schema,
                    "effect": match action.effect {
                        ActionEffect::Read => "read",
                        ActionEffect::Write => "write",
                    },
                })
            })
            .collect(),
    )
}

/// Resolves endpoints for one entry: fixed profile, or live discovery.
async fn live_endpoints(
    entry: &'static CatalogEntry,
    redirect_uri: &str,
    app_credentials: Option<&AppCredentials>,
) -> Result<Endpoints, ConnectorError> {
    if let Some(profile) = config::profile(entry) {
        return profile_endpoints(entry, profile, app_credentials);
    }
    discover(entry, redirect_uri).await
}

/// Builds the fixed endpoints and identity for a profiled provider.
fn profile_endpoints(
    entry: &'static CatalogEntry,
    profile: AuthProfile,
    app_credentials: Option<&AppCredentials>,
) -> Result<Endpoints, ConnectorError> {
    let (client_id, client_secret) = if profile.needs_app_credentials() {
        let credentials = app_credentials.ok_or_else(|| {
            ConnectorError::Unsupported("this provider needs app credentials".to_string())
        })?;
        (
            credentials.client_id.clone(),
            Some(credentials.client_secret.clone()),
        )
    } else if profile == AuthProfile::Google {
        (
            config::fixed_identity(
                entry,
                option_env!("COTTAGE_GOOGLE_CLIENT_ID"),
                option_env!("COTTAGE_MICROSOFT_CLIENT_ID"),
            )?,
            config::fixed_client_secret(entry, option_env!("COTTAGE_GOOGLE_CLIENT_SECRET")),
        )
    } else {
        (
            config::fixed_identity(
                entry,
                option_env!("COTTAGE_GOOGLE_CLIENT_ID"),
                option_env!("COTTAGE_MICROSOFT_CLIENT_ID"),
            )?,
            None,
        )
    };
    Ok(Endpoints {
        authorize_url: profile.authorize_url().to_string(),
        token_url: profile.token_url().to_string(),
        client_id,
        client_secret,
        scopes: entry.scopes.iter().map(|scope| scope.to_string()).collect(),
        resource: profile.resource_for(entry),
    })
}

/// Discovers the authorization endpoints of one remote entry.
///
/// The resource names its authorization server; the server publishes the two
/// endpoints. A provider that publishes neither is reported, not guessed at.
async fn discover(
    entry: &'static CatalogEntry,
    redirect_uri: &str,
) -> Result<Endpoints, ConnectorError> {
    let resource = entry
        .url
        .ok_or_else(|| ConnectorError::Unsupported("the entry has no endpoint".to_string()))?;
    let client = super::tls::configure_connector_tls(
        reqwest::Client::builder()
            .user_agent(USER_AGENT)
            .timeout(REQUEST_TIMEOUT),
    )
    .map_err(ConnectorError::Transport)?
    .build()
    .map_err(|_| ConnectorError::Transport("client unavailable".to_string()))?;

    let resource_metadata = first_json(&client, &resource_metadata_urls(resource)).await?;
    let bound_resource = resource_metadata
        .get("resource")
        .and_then(Value::as_str)
        .filter(|value| is_https(value))
        .map(str::to_string)
        .or_else(|| Some(resource.to_string()));
    let issuer = authorization_server(&resource_metadata)
        .or_else(|| origin(resource))
        .ok_or_else(|| ConnectorError::Unsupported("no authorization server".to_string()))?;
    let metadata = first_json(&client, &metadata_urls(&issuer)).await?;
    let published = endpoints_from(&metadata)
        .ok_or_else(|| ConnectorError::Unsupported("no authorization endpoints".to_string()))?;

    let client_id = match entry.registration {
        Registration::Dynamic => {
            let registration_url = published.registration_url.ok_or_else(|| {
                ConnectorError::Unsupported("no registration endpoint".to_string())
            })?;
            let http = ReqwestClient::new()?;
            auth::register_client(&http, &registration_url, redirect_uri, &[], USER_AGENT).await?
        }
        Registration::Fixed | Registration::NotApplicable => config::fixed_identity(
            entry,
            option_env!("COTTAGE_GOOGLE_CLIENT_ID"),
            option_env!("COTTAGE_MICROSOFT_CLIENT_ID"),
        )?,
    };

    Ok(Endpoints {
        authorize_url: published.authorize_url,
        token_url: published.token_url,
        client_id,
        client_secret: config::fixed_client_secret(
            entry,
            option_env!("COTTAGE_GOOGLE_CLIENT_SECRET"),
        ),
        scopes: entry.scopes.iter().map(|scope| scope.to_string()).collect(),
        resource: bound_resource,
    })
}

/// The endpoints one authorization server publishes.
struct Published {
    authorize_url: String,
    token_url: String,
    registration_url: Option<String>,
}

/// Reads the endpoints from authorization-server metadata.
fn endpoints_from(metadata: &Value) -> Option<Published> {
    Some(Published {
        authorize_url: metadata
            .get("authorization_endpoint")?
            .as_str()?
            .to_string(),
        token_url: metadata.get("token_endpoint")?.as_str()?.to_string(),
        registration_url: metadata
            .get("registration_endpoint")
            .and_then(Value::as_str)
            .map(str::to_string),
    })
    .filter(|published| {
        is_https(&published.authorize_url)
            && is_https(&published.token_url)
            && published.registration_url.as_deref().is_none_or(is_https)
    })
}

/// Reads the authorization server from protected-resource metadata.
pub(super) fn authorization_server(metadata: &Value) -> Option<String> {
    metadata
        .get("authorization_servers")?
        .as_array()?
        .iter()
        .filter_map(Value::as_str)
        .find(|server| is_https(server))
        .map(str::to_string)
}

/// Candidate protected-resource metadata URLs for an MCP endpoint.
pub(super) fn resource_metadata_urls(resource: &str) -> Vec<String> {
    let Ok(parsed) = reqwest::Url::parse(resource) else {
        return Vec::new();
    };
    if parsed.scheme() != "https" {
        return Vec::new();
    }
    let Some(origin) = origin(resource) else {
        return Vec::new();
    };
    let path = parsed.path().trim_end_matches('/');
    if path.is_empty() {
        return vec![format!("{origin}/.well-known/oauth-protected-resource")];
    }

    vec![
        format!("{origin}/.well-known/oauth-protected-resource{path}"),
        format!("{origin}/.well-known/oauth-protected-resource"),
    ]
}

/// Candidate authorization-server metadata URLs for an issuer.
pub(super) fn metadata_urls(issuer: &str) -> Vec<String> {
    let Ok(parsed) = reqwest::Url::parse(issuer) else {
        return Vec::new();
    };
    if parsed.scheme() != "https" {
        return Vec::new();
    }
    let Some(origin) = origin(issuer) else {
        return Vec::new();
    };
    let path = parsed.path().trim_end_matches('/');
    let mut urls = vec![
        format!("{origin}/.well-known/oauth-authorization-server{path}"),
        format!("{origin}/.well-known/openid-configuration{path}"),
    ];
    if !path.is_empty() {
        urls.push(format!("{origin}/.well-known/oauth-authorization-server"));
        urls.push(format!("{origin}/.well-known/openid-configuration"));
    }

    urls
}

/// The scheme and authority of an HTTPS URL.
pub(super) fn origin(url: &str) -> Option<String> {
    let parsed = reqwest::Url::parse(url).ok()?;
    if parsed.scheme() != "https" {
        return None;
    }
    let host = parsed.host_str()?;

    Some(match parsed.port() {
        Some(port) => format!("https://{host}:{port}"),
        None => format!("https://{host}"),
    })
}

fn is_https(url: &str) -> bool {
    reqwest::Url::parse(url).is_ok_and(|parsed| parsed.scheme() == "https")
}

/// Returns the first URL that answers with a JSON object.
async fn first_json(client: &reqwest::Client, urls: &[String]) -> Result<Value, ConnectorError> {
    for url in urls {
        let Ok(response) = client
            .get(url)
            .header(reqwest::header::ACCEPT, "application/json")
            .send()
            .await
        else {
            continue;
        };
        if !response.status().is_success() {
            continue;
        }
        let Ok(body) = response.text().await else {
            continue;
        };
        if let Ok(value @ Value::Object(_)) = serde_json::from_str::<Value>(&body) {
            return Ok(value);
        }
    }

    Err(ConnectorError::Transport(
        "no authorization metadata".to_string(),
    ))
}

/// Random bytes as lowercase hex. 16 bytes is 128 bits.
fn random_hex(bytes: usize) -> String {
    use rand::Rng;

    let mut buffer = vec![0_u8; bytes];
    rand::thread_rng().fill(&mut buffer[..]);

    buffer.iter().map(|byte| format!("{byte:02x}")).collect()
}

/// Wall-clock time in milliseconds since the epoch.
fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|since| since.as_millis() as u64)
        .unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use std::cell::RefCell;

    use super::*;
    use crate::connectors::session::McpConnector;
    use crate::connectors::vault::{MemoryBackend, SecretBackend};

    const REDIRECT: &str = "http://127.0.0.1:53211/auth/callback";
    const SECRET: &str = "secret-token-value";

    /// Endpoints that need no network.
    struct FixedEndpoints;

    impl EndpointSource for FixedEndpoints {
        fn endpoints<'a>(
            &'a self,
            entry: &'static CatalogEntry,
            _redirect_uri: &'a str,
            app_credentials: Option<&'a AppCredentials>,
        ) -> Pin<Box<dyn Future<Output = Result<Endpoints, ConnectorError>> + Send + 'a>> {
            Box::pin(async move {
                let (client_id, client_secret) = match app_credentials {
                    Some(credentials) => (
                        credentials.client_id.clone(),
                        Some(credentials.client_secret.clone()),
                    ),
                    None => ("client-123".to_string(), None),
                };
                Ok(Endpoints {
                    authorize_url: "https://provider.example/authorize".to_string(),
                    token_url: "https://provider.example/token".to_string(),
                    client_id,
                    client_secret,
                    scopes: entry.scopes.iter().map(|scope| scope.to_string()).collect(),
                    resource: None,
                })
            })
        }
    }

    /// One canned token response.
    struct FakeHttp {
        body: String,
        forms: RefCell<usize>,
        urls: RefCell<Vec<String>>,
        basic: RefCell<Vec<(String, String, String, Vec<(String, String)>)>>,
    }

    impl FakeHttp {
        fn ok() -> Self {
            Self {
                body: format!(r#"{{"access_token":"{SECRET}"}}"#),
                forms: RefCell::new(0),
                urls: RefCell::new(Vec::new()),
                basic: RefCell::new(Vec::new()),
            }
        }

        fn with_body(body: &str) -> Self {
            Self {
                body: body.to_string(),
                forms: RefCell::new(0),
                urls: RefCell::new(Vec::new()),
                basic: RefCell::new(Vec::new()),
            }
        }
    }

    impl HttpClient for FakeHttp {
        fn post_form<'a>(
            &'a self,
            url: &'a str,
            _form: &'a [(String, String)],
        ) -> auth::HttpResponse<'a> {
            *self.forms.borrow_mut() += 1;
            self.urls.borrow_mut().push(url.to_string());
            let body = self.body.clone();
            Box::pin(async move { Ok((200, body)) })
        }

        fn post_form_basic<'a>(
            &'a self,
            url: &'a str,
            client_id: &'a str,
            client_secret: &'a str,
            form: &'a [(String, String)],
        ) -> auth::HttpResponse<'a> {
            *self.forms.borrow_mut() += 1;
            self.urls.borrow_mut().push(url.to_string());
            self.basic.borrow_mut().push((
                url.to_string(),
                client_id.to_string(),
                client_secret.to_string(),
                form.to_vec(),
            ));
            let body = self.body.clone();
            Box::pin(async move { Ok((200, body)) })
        }

        fn post_json<'a>(
            &'a self,
            _url: &'a str,
            _body: serde_json::Value,
        ) -> auth::HttpResponse<'a> {
            Box::pin(async { Ok((200, "{}".to_string())) })
        }
    }

    fn empty_state() -> ConnectorState {
        ConnectorState::with_backend(Box::new(MemoryBackend::new()))
    }

    fn stored_entry() -> VaultEntry {
        VaultEntry {
            access_token: "access-token-value".to_string(),
            refresh_token: None,
            expires_at_ms: None,
            scopes: Vec::new(),
            token_url: None,
            client_id: None,
            account_label: None,
            tool_cache: None,
            tool_cache_state: ToolCacheState::Unknown,
        }
    }

    fn config() -> AuthConfig {
        AuthConfig {
            authorize_url: "https://provider.example/authorize".to_string(),
            token_url: "https://provider.example/token".to_string(),
            registration_url: None,
            client_id: "client-123".to_string(),
            client_secret: None,
            redirect_uri: REDIRECT.to_string(),
            scopes: Vec::new(),
            resource: None,
            extra_params: Vec::new(),
            ..Default::default()
        }
    }

    fn attempt(now_ms: u64) -> Attempt {
        Attempt {
            provider: "github",
            kind: ConnectorKind::Native,
            tool_url: None,
            pkce: PkcePair {
                verifier: "verifier-value".to_string(),
                challenge: "challenge-value".to_string(),
            },
            state: "state-value".to_string(),
            account_id: "attempt-1".to_string(),
            authorize_url: "https://provider.example/authorize?state=state-value".to_string(),
            profile: None,
            app_credentials: None,
            config: config(),
            created_ms: now_ms,
            loopback: None,
        }
    }

    fn callback(code: &str, state: &str) -> String {
        format!("{REDIRECT}?code={code}&state={state}")
    }

    #[test]
    fn an_unknown_provider_is_refused() {
        assert_eq!(entry_for("nosuchapp"), Err(MSG_UNKNOWN_PROVIDER));
    }

    #[test]
    fn an_api_key_provider_is_refused_by_begin() {
        let github = registry::find("github").expect("github missing");

        assert_eq!(check_entry(github), Err(MSG_API_KEY_PROVIDER));
    }

    #[test]
    fn an_address_provider_is_refused_by_begin() {
        let vana = registry::find("vana").expect("vana missing");

        assert_eq!(check_entry(vana), Err(MSG_NOT_SIGN_IN));
    }

    #[tokio::test]
    async fn begin_adds_google_offline_and_scope_parameters() {
        let gmail = registry::find("gmail").expect("gmail missing");
        let (url, _) = plan_begin(
            gmail,
            &FixedEndpoints,
            REDIRECT,
            "attempt-google".to_string(),
            1_000,
            None,
        )
        .await
        .expect("plan failed");

        assert!(url.contains("access_type=offline"), "{url}");
        assert!(url.contains("prompt=consent"), "{url}");
        assert!(
            url.contains("resource=https%3A%2F%2Fgmailmcp.googleapis.com%2Fmcp%2Fv1self"),
            "{url}"
        );
        assert!(
            url.contains("scope=https%3A%2F%2Fwww.googleapis.com%2Fauth%2Fgmail.modify"),
            "{url}"
        );
    }

    #[tokio::test]
    async fn begin_builds_a_pkce_url_for_a_remote_entry() {
        let notion = registry::find("notion").expect("notion missing");
        let (url, attempt) = plan_begin(
            notion,
            &FixedEndpoints,
            REDIRECT,
            "attempt-1".to_string(),
            1_000,
            None,
        )
        .await
        .expect("plan failed");

        assert!(
            url.starts_with("https://provider.example/authorize?"),
            "{url}"
        );
        assert!(url.contains("code_challenge_method=S256"), "{url}");
        assert!(url.contains(&format!("state={}", attempt.state)), "{url}");
        assert_eq!(attempt.state.len(), 32);
        assert_eq!(attempt.provider, "notion");
        assert_eq!(attempt.kind, ConnectorKind::RemoteMcp);
        assert_eq!(attempt.tool_url, Some("https://mcp.notion.com/mcp"));
        assert_eq!(attempt.account_id, "attempt-1");
        assert_eq!(attempt.config.redirect_uri, REDIRECT);
        assert_eq!(attempt.pkce.challenge.len(), 43);
    }

    #[test]
    fn generated_attempt_ids_differ_and_are_128_bits() {
        let first = random_hex(16);
        let second = random_hex(16);

        assert_eq!(first.len(), 32);
        assert_ne!(first, second);
        assert!(first.chars().all(|character| character.is_ascii_hexdigit()));
    }

    #[tokio::test]
    async fn a_completed_attempt_stores_one_account() {
        let state = empty_state();
        let attempts = ConnectorAttempts::new();
        let http = FakeHttp::ok();
        attempts.insert("attempt-1".to_string(), attempt(1_000), 1_000);

        let status = complete_with(
            &state,
            &attempts,
            &http,
            "attempt-1",
            &callback("code-value", "state-value"),
            1_000,
        )
        .await
        .expect("complete failed");

        assert_eq!(
            status,
            ConnectorStatus::Ready {
                provider: "github".to_string(),
                account_id: "attempt-1".to_string(),
                actions: Some(5),
            }
        );
        assert_eq!(state.refresh().expect("refresh failed").len(), 1);
        assert_eq!(*http.forms.borrow(), 1);
        assert_eq!(attempts.lookup("attempt-1", 1_000), AttemptLookup::Used);
    }

    #[tokio::test]
    async fn a_reconnect_replaces_the_account_it_supersedes() {
        let state = empty_state();
        let attempts = ConnectorAttempts::new();
        let http = FakeHttp::ok();
        state
            .store("github", "older-attempt", &stored_entry())
            .expect("seed failed");
        attempts.insert("attempt-1".to_string(), attempt(1_000), 1_000);

        complete_with(
            &state,
            &attempts,
            &http,
            "attempt-1",
            &callback("code-value", "state-value"),
            1_000,
        )
        .await
        .expect("complete failed");

        let statuses = state.refresh().expect("refresh failed");
        assert_eq!(statuses.len(), 1, "{statuses:?}");
        assert!(
            matches!(
                &statuses[0],
                ConnectorStatus::Ready { account_id, .. } if account_id == "attempt-1"
            ),
            "{statuses:?}"
        );
    }

    #[tokio::test]
    async fn a_second_complete_for_the_same_attempt_fails_and_stores_nothing() {
        let state = empty_state();
        let attempts = ConnectorAttempts::new();
        let http = FakeHttp::ok();
        attempts.insert("attempt-1".to_string(), attempt(1_000), 1_000);
        complete_with(
            &state,
            &attempts,
            &http,
            "attempt-1",
            &callback("code-value", "state-value"),
            1_000,
        )
        .await
        .expect("first complete failed");

        let second = complete_with(
            &state,
            &attempts,
            &http,
            "attempt-1",
            &callback("code-value", "state-value"),
            1_000,
        )
        .await;

        assert_eq!(second, Err(MSG_ALREADY_USED));
        assert_eq!(state.refresh().expect("refresh failed").len(), 1);
        assert_eq!(*http.forms.borrow(), 1);
    }

    #[test]
    fn an_unknown_action_count_is_omitted() {
        let status = ConnectorStatus::Ready {
            provider: "notion".to_string(),
            account_id: "acct-studio".to_string(),
            actions: None,
        };
        let encoded = serde_json::to_value(&status).expect("encode failed");
        let ready = encoded.get("ready").expect("ready missing");

        assert!(ready.get("actions").is_none(), "{ready}");
    }

    #[tokio::test]
    async fn an_empty_tool_list_is_a_known_zero_after_restart() {
        let state = empty_state();
        let stored = stored_entry();
        state
            .store("notion", "acct-1", &stored)
            .expect("store failed");

        record_tools(&state, "notion", "acct-1", &stored, Ok(Vec::new())).expect("record failed");

        let statuses = state.refresh().expect("refresh failed");
        assert!(
            matches!(
                &statuses[0],
                ConnectorStatus::Ready {
                    actions: Some(0),
                    ..
                }
            ),
            "{statuses:?}"
        );
        let encoded = serde_json::to_value(&statuses[0]).expect("encode failed");
        assert_eq!(encoded["ready"]["actions"], json!(0));
    }

    #[tokio::test]
    async fn a_failed_tool_list_stays_unknown_after_restart() {
        let state = empty_state();
        let stored = stored_entry();
        state
            .store("notion", "acct-1", &stored)
            .expect("store failed");

        record_tools(
            &state,
            "notion",
            "acct-1",
            &stored,
            Err(ConnectorError::Transport("offline".to_string())),
        )
        .expect("record failed");

        let statuses = state.refresh().expect("refresh failed");
        assert!(
            matches!(&statuses[0], ConnectorStatus::Ready { actions: None, .. }),
            "{statuses:?}"
        );
        let encoded = serde_json::to_value(&statuses[0]).expect("encode failed");
        assert!(encoded["ready"].get("actions").is_none(), "{encoded}");
    }

    #[tokio::test]
    async fn a_stored_account_survives_a_failed_tool_list() {
        let state = empty_state();
        let attempts = ConnectorAttempts::new();
        let http = FakeHttp::ok();
        let mut taken = attempt(1_000);
        taken.provider = "notion";
        taken.kind = ConnectorKind::RemoteMcp;
        taken.tool_url = Some("https://unknown.example/mcp");
        attempts.insert("attempt-1".to_string(), taken, 1_000);

        let status = complete_with(
            &state,
            &attempts,
            &http,
            "attempt-1",
            &callback("code-value", "state-value"),
            1_000,
        )
        .await
        .expect("a connected account was reported as failed");

        assert!(
            matches!(&status, ConnectorStatus::Ready { actions: None, .. }),
            "{status:?}"
        );
        let encoded = serde_json::to_value(&status).expect("encode failed");
        assert!(encoded["ready"].get("actions").is_none(), "{encoded}");
        assert_eq!(attempts.lookup("attempt-1", 1_000), AttemptLookup::Used);
        assert_eq!(state.refresh().expect("refresh failed").len(), 1);
    }

    #[tokio::test]
    async fn completing_names_the_attempt_state_it_found() {
        let state = empty_state();
        let attempts = ConnectorAttempts::new();
        let http = FakeHttp::ok();
        attempts.insert("attempt-1".to_string(), attempt(1_000), 1_000);
        assert!(attempts.take("attempt-1", 1_000).is_some());
        assert_eq!(
            complete_with(
                &state,
                &attempts,
                &http,
                "attempt-1",
                &callback("code-value", "state-value"),
                1_000,
            )
            .await,
            Err(MSG_PENDING)
        );
        attempts.finish("attempt-1", 1_000, true);
        assert_eq!(
            complete_with(
                &state,
                &attempts,
                &http,
                "attempt-1",
                &callback("code-value", "state-value"),
                1_000,
            )
            .await,
            Err(MSG_ALREADY_USED)
        );

        attempts.insert("attempt-2".to_string(), attempt(1_000), 1_000);
        assert!(attempts.take("attempt-2", 1_000).is_some());
        attempts.finish("attempt-2", 1_000, false);
        assert_eq!(
            complete_with(
                &state,
                &attempts,
                &http,
                "attempt-2",
                &callback("code-value", "state-value"),
                1_000,
            )
            .await,
            Err(MSG_FAILED)
        );

        attempts.insert("attempt-3".to_string(), attempt(1_000), 1_000);
        assert_eq!(
            complete_with(
                &state,
                &attempts,
                &http,
                "attempt-3",
                &callback("code-value", "state-value"),
                1_000 + ATTEMPT_TTL_MS,
            )
            .await,
            Err(MSG_ATTEMPT)
        );
    }

    #[tokio::test]
    async fn a_take_race_names_the_attempt_as_consumed() {
        let state = empty_state();
        let attempts = ConnectorAttempts::new();
        let http = FakeHttp::ok();
        attempts.insert("attempt-1".to_string(), attempt(1_000), 1_000);

        // The lookup still sees it waiting, but the take finds it gone.
        let result = complete_with_take(
            &state,
            &attempts,
            &http,
            "attempt-1",
            &callback("code-value", "state-value"),
            1_000,
            |_, _| None,
        )
        .await;

        assert_eq!(result, Err(MSG_ALREADY_USED));
    }

    #[tokio::test]
    async fn a_wrong_state_is_refused_and_stores_nothing() {
        let state = empty_state();
        let attempts = ConnectorAttempts::new();
        let http = FakeHttp::ok();
        attempts.insert("attempt-1".to_string(), attempt(1_000), 1_000);

        let result = complete_with(
            &state,
            &attempts,
            &http,
            "attempt-1",
            &callback("code-value", "wrong-state-value"),
            1_000,
        )
        .await;

        assert_eq!(result, Err(MSG_VERIFY));
        assert_eq!(state.refresh().expect("refresh failed").len(), 0);
        assert_eq!(*http.forms.borrow(), 0);
        // A consumed attempt that never stored an account is failed, not used.
        assert_eq!(attempts.lookup("attempt-1", 1_000), AttemptLookup::Failed);
        assert_eq!(
            open_attempt(&attempts, "attempt-1", 1_000, |_| true),
            Err(MSG_FAILED)
        );
    }

    #[tokio::test]
    async fn a_cancelled_callback_is_named_as_a_denial() {
        let state = empty_state();
        let attempts = ConnectorAttempts::new();
        let http = FakeHttp::ok();
        attempts.insert("attempt-1".to_string(), attempt(1_000), 1_000);

        let result = complete_with(
            &state,
            &attempts,
            &http,
            "attempt-1",
            &format!("{REDIRECT}?error=access_denied&state=state-value"),
            1_000,
        )
        .await;

        assert_eq!(result, Err(MSG_DENIED));
        assert_eq!(state.refresh().expect("refresh failed").len(), 0);
    }

    #[tokio::test]
    async fn an_attempt_past_its_ttl_is_evicted_by_the_next_begin() {
        let attempts = ConnectorAttempts::new();
        let notion = registry::find("notion").expect("notion missing");
        let (_, old) = plan_begin(
            notion,
            &FixedEndpoints,
            REDIRECT,
            "old-attempt".to_string(),
            1_000,
            None,
        )
        .await
        .expect("plan failed");
        attempts.insert("old-attempt".to_string(), old, 1_000);

        let later = 1_000 + ATTEMPT_TTL_MS + 1;
        let (_, fresh) = plan_begin(
            notion,
            &FixedEndpoints,
            REDIRECT,
            "new-attempt".to_string(),
            later,
            None,
        )
        .await
        .expect("plan failed");
        attempts.insert("new-attempt".to_string(), fresh, later);

        assert_eq!(attempts.len(), 1);
        assert!(attempts.take("old-attempt", later).is_none());
    }

    #[tokio::test]
    async fn an_attempt_past_its_ttl_is_refused() {
        let state = empty_state();
        let attempts = ConnectorAttempts::new();
        let http = FakeHttp::ok();
        attempts.insert("attempt-1".to_string(), attempt(1_000), 1_000);

        let result = complete_with(
            &state,
            &attempts,
            &http,
            "attempt-1",
            &callback("code-value", "state-value"),
            1_000 + ATTEMPT_TTL_MS,
        )
        .await;

        assert_eq!(result, Err(MSG_ATTEMPT));
        assert_eq!(
            attempts.lookup("attempt-1", 1_000 + ATTEMPT_TTL_MS),
            AttemptLookup::Expired
        );
    }

    #[test]
    fn cancel_forgets_the_attempt() {
        let attempts = ConnectorAttempts::new();
        attempts.insert("attempt-1".to_string(), attempt(1_000), 1_000);

        attempts.remove("attempt-1");

        assert_eq!(attempts.len(), 0);
    }

    #[test]
    fn failure_messages_carry_no_secret() {
        let errors = [
            ConnectorError::AuthRequired,
            ConnectorError::AuthExpired,
            ConnectorError::NotAllowed(SECRET.to_string()),
            ConnectorError::InvalidInput(SECRET.to_string()),
            ConnectorError::Transport(SECRET.to_string()),
            ConnectorError::Provider {
                status: 500,
                message: SECRET.to_string(),
            },
            ConnectorError::Unsupported(SECRET.to_string()),
        ];

        for error in errors {
            let message = failure(&error);
            assert!(!message.contains(SECRET), "{message}");
            assert!(message.ends_with('.'), "{message}");
        }
    }

    #[tokio::test]
    async fn a_refused_callback_names_no_state_or_code() {
        let state = empty_state();
        let attempts = ConnectorAttempts::new();
        let http = FakeHttp::ok();
        attempts.insert("attempt-1".to_string(), attempt(1_000), 1_000);

        let message = complete_with(
            &state,
            &attempts,
            &http,
            "attempt-1",
            &callback("code-value", "state-value-wrong"),
            1_000,
        )
        .await
        .expect_err("wrong state accepted");

        assert!(!message.contains("state-value"), "{message}");
        assert!(!message.contains("code-value"), "{message}");
    }

    #[tokio::test]
    async fn an_accepted_api_key_is_stored_under_the_login() {
        let state = empty_state();
        let github = registry::find("github").expect("github missing");

        let status = store_api_key(&state, github, SECRET, async { Ok("octocat".to_string()) })
            .await
            .expect("store failed");

        assert_eq!(
            status,
            ConnectorStatus::Ready {
                provider: "github".to_string(),
                account_id: "octocat".to_string(),
                actions: Some(5),
            }
        );
        assert_eq!(state.refresh().expect("refresh failed").len(), 1);
    }

    #[tokio::test]
    async fn a_rejected_api_key_stores_nothing() {
        let state = empty_state();
        let github = registry::find("github").expect("github missing");

        let message = store_api_key(&state, github, SECRET, async {
            Err(ConnectorError::AuthExpired)
        })
        .await
        .expect_err("bad token accepted");

        assert_eq!(message, MSG_API_KEY_REJECTED);
        assert!(!message.contains(SECRET));
        assert_eq!(state.refresh().expect("refresh failed").len(), 0);
    }

    #[test]
    fn only_a_native_api_key_entry_accepts_a_token() {
        assert_eq!(
            api_key_entry("github").expect("github refused").id,
            "github"
        );
        assert_eq!(
            api_key_entry("notion").expect_err("notion accepted"),
            MSG_API_KEY_ONLY
        );
        assert_eq!(
            api_key_entry("nosuchapp").expect_err("unknown accepted"),
            MSG_UNKNOWN_PROVIDER
        );
    }

    #[test]
    fn the_catalog_lists_only_connectable_entries_in_order_with_the_picker_fields() {
        let views = visible_catalog_views(None, None);

        // 41 catalog entries: two address-only entries and sixteen entries
        // without build credentials are left out. Nothing in the picker can
        // fail at `begin`.
        assert_eq!(views.len(), 23);
        assert_eq!(views[0].id, "github");
        assert_eq!(views[1].id, "notion");
        assert_eq!(views[views.len() - 1].id, "sentry");
        assert!(views
            .iter()
            .all(|view| view.available && view.kind != "address" && view.auth != "none"));
        assert!(views
            .iter()
            .all(|view| !view.name.is_empty() && !view.summary.is_empty()));

        for hidden in [
            "airtable",
            "monday",
            "stripe",
            "cloudflare",
            "supabase",
            "gmail",
            "onedrive",
        ] {
            assert!(!views.iter().any(|view| view.id == hidden), "{hidden}");
        }
    }

    #[test]
    fn the_picker_command_hides_entries_this_build_cannot_connect() {
        let views = connectors_catalog();

        assert!(views.iter().all(|view| view.available));
        for hidden in ["airtable", "monday", "stripe", "cloudflare", "supabase"] {
            assert!(!views.iter().any(|view| view.id == hidden), "{hidden}");
        }
    }

    #[test]
    fn catalog_availability_follows_build_configuration() {
        let unconfigured = catalog_views(None, None);
        let find = |views: &[CatalogView], id: &str| {
            views
                .iter()
                .find(|view| view.id == id)
                .unwrap_or_else(|| panic!("{id} missing"))
                .clone()
        };

        assert!(find(&unconfigured, "github").available);
        assert!(find(&unconfigured, "notion").available);
        assert!(find(&unconfigured, "loom").available);
        assert!(find(&unconfigured, "slack").available);
        assert!(find(&unconfigured, "zoom").available);
        assert!(!find(&unconfigured, "gmail").available);
        assert!(!find(&unconfigured, "google_meet").available);
        assert!(!find(&unconfigured, "google_cloud").available);
        assert!(!find(&unconfigured, "onedrive").available);
        assert!(!find(&unconfigured, "outlook").available);
        assert!(!find(&unconfigured, "azure").available);
        assert!(!find(&unconfigured, "airtable").available);
        assert!(!find(&unconfigured, "monday").available);
        assert!(!find(&unconfigured, "stripe").available);
        assert!(!find(&unconfigured, "cloudflare").available);
        assert!(!find(&unconfigured, "supabase").available);

        let google = catalog_views(Some("google-id"), None);
        assert!(find(&google, "gmail").available);
        assert!(find(&google, "google_meet").available);
        assert!(find(&google, "google_cloud").available);
        assert!(!find(&google, "outlook").available);

        let microsoft = catalog_views(None, Some("microsoft-id"));
        assert!(find(&microsoft, "onedrive").available);
        assert!(find(&microsoft, "outlook").available);
        assert!(find(&microsoft, "microsoft_teams").available);
        assert!(find(&microsoft, "azure").available);
        assert!(!find(&microsoft, "gmail").available);

        let both = catalog_views(Some("google-id"), Some("microsoft-id"));
        assert!(find(&both, "gmail").available);
        assert!(find(&both, "outlook").available);
        assert!(!find(&both, "airtable").available);
    }

    #[test]
    fn only_slack_and_zoom_expose_setup_details() {
        let views = catalog_views(None, None);
        let slack = views
            .iter()
            .find(|view| view.id == "slack")
            .expect("slack missing");
        assert_eq!(slack.category, "communication");
        let setup = slack.setup.as_ref().expect("slack setup missing");
        assert_eq!(setup.callback_url, "http://127.0.0.1:53682/auth/callback");
        assert_eq!(
            setup.scopes,
            registry::find("slack")
                .expect("slack")
                .scopes
                .iter()
                .map(|scope| scope.to_string())
                .collect::<Vec<_>>()
        );

        let zoom = views
            .iter()
            .find(|view| view.id == "zoom")
            .expect("zoom missing");
        let setup = zoom.setup.as_ref().expect("zoom setup missing");
        assert_eq!(setup.callback_url, "http://127.0.0.1:53682/auth/callback");
        assert!(!setup.scopes.is_empty());

        let slack_json = serde_json::to_value(slack).expect("encode failed");
        assert_eq!(slack_json["available"], json!(true));
        assert_eq!(slack_json["category"], json!("communication"));
        assert_eq!(
            slack_json["setup"]["callbackUrl"],
            json!("http://127.0.0.1:53682/auth/callback")
        );
        assert!(slack_json["setup"]["scopes"].is_array());

        for view in views {
            if view.id != "slack" && view.id != "zoom" {
                assert!(view.setup.is_none(), "{} exposed setup", view.id);
            }
        }
    }

    #[test]
    fn a_catalog_view_serializes_camel_case() {
        let views = catalog_views(Some("google-id"), Some("microsoft-id"));
        let github = serde_json::to_value(&views[0]).expect("encode failed");
        let notion = serde_json::to_value(&views[1]).expect("encode failed");

        assert_eq!(
            github,
            json!({
                "id": "github",
                "name": "GitHub",
                "summary": "Repositories, issues, and code search.",
                "category": "developer",
                "kind": "native",
                "auth": "apiKey",
                "available": true,
            })
        );
        assert_eq!(notion["kind"], json!("remoteMcp"));
        assert_eq!(notion["auth"], json!("mcpDcr"));
        assert_eq!(notion["category"], json!("productivity"));
        assert_eq!(notion["available"], json!(true));
        assert!(notion.get("setup").is_none(), "{notion}");
    }

    #[test]
    fn a_begin_result_serializes_camel_case() {
        let result = BeginResult {
            attempt_id: "attempt-1".to_string(),
            authorize_url: "https://provider.example/authorize?x=1".to_string(),
            opened: true,
        };

        assert_eq!(
            serde_json::to_value(&result).expect("encode failed"),
            json!({
                "attemptId": "attempt-1",
                "authorizeUrl": "https://provider.example/authorize?x=1",
                "opened": true,
            })
        );
    }

    #[test]
    fn begin_reports_whether_the_browser_opened() {
        let mut seen: Vec<String> = Vec::new();
        let opened = finish_begin(
            "attempt-1".to_string(),
            "https://provider.example/authorize?x=1".to_string(),
            |url| {
                seen.push(url.to_string());
                true
            },
        );
        assert!(opened.opened);
        assert_eq!(opened.attempt_id, "attempt-1");
        assert_eq!(
            opened.authorize_url,
            "https://provider.example/authorize?x=1"
        );
        assert_eq!(
            seen,
            vec!["https://provider.example/authorize?x=1".to_string()]
        );

        let failed = finish_begin(
            "attempt-2".to_string(),
            "https://provider.example/authorize?y=2".to_string(),
            |_| false,
        );
        assert!(!failed.opened);
        assert_eq!(failed.attempt_id, "attempt-2");
    }

    #[test]
    fn a_failed_open_serializes_opened_false() {
        let result = BeginResult {
            attempt_id: "attempt-1".to_string(),
            authorize_url: "https://provider.example/authorize?x=1".to_string(),
            opened: false,
        };

        let encoded = serde_json::to_value(&result).expect("encode failed");
        assert_eq!(encoded["opened"], json!(false));
    }

    #[test]
    fn only_the_stored_state_matches_the_waiting_attempt() {
        let attempts = ConnectorAttempts::new();
        attempts.insert("attempt-1".to_string(), attempt(1_000), 1_000);

        assert!(attempts.state_matches("attempt-1", "state-value", 1_000));
        assert!(!attempts.state_matches("attempt-1", "", 1_000));
        assert!(!attempts.state_matches("attempt-1", "wrong-state", 1_000));
        assert!(!attempts.state_matches("attempt-1", "state-value", 1_000 + ATTEMPT_TTL_MS));
        assert!(!attempts.state_matches("nosuchattempt", "state-value", 1_000));
        // A rejected state leaves the attempt untouched and single-use.
        assert!(matches!(
            attempts.lookup("attempt-1", 1_000),
            AttemptLookup::Waiting(_)
        ));
        assert!(attempts.take("attempt-1", 1_000).is_some());
        assert!(attempts.take("attempt-1", 1_000).is_none());
    }

    #[test]
    fn the_authorize_url_is_read_without_consuming_the_attempt() {
        let attempts = ConnectorAttempts::new();
        attempts.insert("attempt-1".to_string(), attempt(1_000), 1_000);

        assert_eq!(
            attempts.lookup("attempt-1", 1_000),
            AttemptLookup::Waiting(
                "https://provider.example/authorize?state=state-value".to_string()
            )
        );
        assert!(attempts.take("attempt-1", 1_000).is_some());
    }

    #[test]
    fn an_expired_authorize_url_is_not_read() {
        let attempts = ConnectorAttempts::new();
        attempts.insert("attempt-1".to_string(), attempt(1_000), 1_000);

        assert_eq!(
            attempts.lookup("attempt-1", 1_000 + ATTEMPT_TTL_MS),
            AttemptLookup::Expired
        );
        assert_eq!(
            attempts.lookup("nosuchattempt", 1_000),
            AttemptLookup::Expired
        );
    }

    #[test]
    fn a_taken_attempt_is_pending_until_it_finishes() {
        let attempts = ConnectorAttempts::new();
        attempts.insert("attempt-1".to_string(), attempt(1_000), 1_000);
        assert!(attempts.take("attempt-1", 1_000).is_some());

        assert_eq!(attempts.lookup("attempt-1", 1_000), AttemptLookup::Pending);
        assert_eq!(
            open_attempt(&attempts, "attempt-1", 1_000, |_| true),
            Err(MSG_PENDING)
        );
    }

    #[test]
    fn a_stored_attempt_is_used_and_a_failed_one_is_failed() {
        let attempts = ConnectorAttempts::new();
        attempts.insert("used".to_string(), attempt(1_000), 1_000);
        attempts.insert("failed".to_string(), attempt(1_000), 1_000);
        assert!(attempts.take("used", 1_000).is_some());
        assert!(attempts.take("failed", 1_000).is_some());

        attempts.finish("used", 1_000, true);
        attempts.finish("failed", 1_000, false);

        assert_eq!(attempts.lookup("used", 1_000), AttemptLookup::Used);
        assert_eq!(attempts.lookup("failed", 1_000), AttemptLookup::Failed);
        assert_eq!(
            open_attempt(&attempts, "used", 1_000, |_| true),
            Err(MSG_ALREADY_USED)
        );
        assert_eq!(
            open_attempt(&attempts, "failed", 1_000, |_| true),
            Err(MSG_FAILED)
        );
        // Every marker lapses with the same window as the attempt itself.
        assert_eq!(
            attempts.lookup("used", 1_000 + ATTEMPT_TTL_MS),
            AttemptLookup::Expired
        );
    }

    #[test]
    fn refusals_name_their_kind() {
        for (message, token) in [
            (MSG_UNKNOWN_PROVIDER, "unknownProvider:"),
            (MSG_API_KEY_PROVIDER, "apiKeyProvider:"),
            (MSG_NOT_SIGN_IN, "notSignIn:"),
            (MSG_NOT_CONFIGURED, "configured:"),
            (MSG_UNAVAILABLE, "unavailable:"),
            (MSG_MOBILE, "mobile:"),
            (MSG_ATTEMPT, "expired:"),
            (MSG_ALREADY_USED, "used:"),
            (MSG_FAILED, "failed:"),
            (MSG_PENDING, "pending:"),
            (MSG_OPEN, "browser:"),
            (MSG_VERIFY, "verify:"),
            (MSG_EXCHANGE, "exchange:"),
            (MSG_STORE, "store:"),
            (MSG_LIST, "list:"),
            (MSG_DISCONNECT, "remove:"),
            (MSG_API_KEY_ONLY, "apiKeyOnly:"),
            (MSG_API_KEY_REJECTED, "token:"),
            (MSG_PORT, "port:"),
            (MSG_APP_CREDENTIALS, "appCredentials:"),
        ] {
            assert!(message.starts_with(token), "{message}");
        }
    }

    #[test]
    fn reopening_an_attempt_keeps_it_and_a_failed_open_is_reported() {
        let attempts = ConnectorAttempts::new();
        attempts.insert("attempt-1".to_string(), attempt(1_000), 1_000);
        let mut opened: Vec<String> = Vec::new();

        open_attempt(&attempts, "attempt-1", 1_000, |url| {
            opened.push(url.to_string());
            true
        })
        .expect("open refused");
        assert_eq!(
            opened,
            vec!["https://provider.example/authorize?state=state-value".to_string()]
        );
        assert_eq!(attempts.len(), 1);

        assert_eq!(
            open_attempt(&attempts, "attempt-1", 1_000, |_| false),
            Err(MSG_OPEN)
        );
        assert_eq!(attempts.len(), 1);
    }

    #[test]
    fn reopening_a_missing_or_expired_attempt_is_refused() {
        let attempts = ConnectorAttempts::new();
        attempts.insert("attempt-1".to_string(), attempt(1_000), 1_000);

        assert_eq!(
            open_attempt(&attempts, "nosuchattempt", 1_000, |_| true),
            Err(MSG_ATTEMPT)
        );
        assert_eq!(
            open_attempt(&attempts, "attempt-1", 1_000 + ATTEMPT_TTL_MS, |_| true),
            Err(MSG_ATTEMPT)
        );
    }

    #[test]
    fn a_callback_is_read_once() {
        let parsed = Callback::parse(&callback("code-value", "state-value")).expect("parse failed");
        assert_eq!(parsed.code.as_deref(), Some("code-value"));
        assert_eq!(parsed.state, "state-value");

        let error = Callback::parse(&format!("{REDIRECT}?error=denied&state=state-value"))
            .expect("parse failed");
        assert_eq!(error.code, None);
        assert!(error.denied);
    }

    #[test]
    fn a_malformed_callback_is_refused() {
        for url in [
            REDIRECT.to_string(),
            format!("{REDIRECT}?code=code-value"),
            format!("{REDIRECT}?code=a&code=b&state=state-value"),
            format!("{REDIRECT}?state=a&state=b"),
            format!("{REDIRECT}?code=a&error=denied&state=state-value"),
            format!("{REDIRECT}?code=&state=state-value"),
            "not a url".to_string(),
        ] {
            assert!(Callback::parse(&url).is_none(), "{url}");
        }
    }

    #[test]
    fn a_cached_tool_list_becomes_actions() {
        let actions = vec![
            ConnectorAction {
                name: "notion_search".to_string(),
                description: "Search pages".to_string(),
                input_schema: json!({ "type": "object", "properties": {} }),
                effect: ActionEffect::Read,
            },
            ConnectorAction {
                name: "notion_create_page".to_string(),
                description: "Create a page".to_string(),
                input_schema: json!({ "type": "object", "properties": {} }),
                effect: ActionEffect::Write,
            },
        ];
        let cache = tool_cache(&actions);

        let connector =
            McpConnector::new("notion", "https://mcp.notion.com/mcp", SECRET, Some(&cache));

        assert_eq!(connector.actions().len(), 2);
        assert_eq!(connector.actions()[0].effect, ActionEffect::Read);
        assert_eq!(connector.actions()[1].effect, ActionEffect::Write);
    }

    #[test]
    fn protected_resource_metadata_is_looked_up_on_the_endpoint_host() {
        assert_eq!(
            resource_metadata_urls("https://mcp.notion.com/mcp"),
            vec![
                "https://mcp.notion.com/.well-known/oauth-protected-resource/mcp".to_string(),
                "https://mcp.notion.com/.well-known/oauth-protected-resource".to_string(),
            ]
        );
        assert_eq!(
            resource_metadata_urls("https://mcp.notion.com"),
            vec!["https://mcp.notion.com/.well-known/oauth-protected-resource".to_string()]
        );
        assert!(resource_metadata_urls("http://mcp.notion.com/mcp").is_empty());
        assert!(resource_metadata_urls("not a url").is_empty());
    }

    #[test]
    fn authorization_server_metadata_is_looked_up_on_the_issuer() {
        assert_eq!(
            metadata_urls("https://auth.example.com"),
            vec![
                "https://auth.example.com/.well-known/oauth-authorization-server".to_string(),
                "https://auth.example.com/.well-known/openid-configuration".to_string(),
            ]
        );
        assert_eq!(
            metadata_urls("https://auth.example.com/tenant"),
            vec![
                "https://auth.example.com/.well-known/oauth-authorization-server/tenant"
                    .to_string(),
                "https://auth.example.com/.well-known/openid-configuration/tenant".to_string(),
                "https://auth.example.com/.well-known/oauth-authorization-server".to_string(),
                "https://auth.example.com/.well-known/openid-configuration".to_string(),
            ]
        );
        assert!(metadata_urls("http://auth.example.com").is_empty());
    }

    #[test]
    fn the_authorization_server_is_read_from_resource_metadata() {
        let metadata = json!({ "authorization_servers": ["https://auth.example.com"] });
        assert_eq!(
            authorization_server(&metadata),
            Some("https://auth.example.com".to_string())
        );

        assert_eq!(authorization_server(&json!({})), None);
        assert_eq!(
            authorization_server(&json!({ "authorization_servers": [] })),
            None
        );
        assert_eq!(
            authorization_server(&json!({ "authorization_servers": ["http://auth.example.com"] })),
            None
        );
    }

    #[test]
    fn the_endpoints_are_read_from_server_metadata() {
        let metadata = json!({
            "authorization_endpoint": "https://auth.example.com/authorize",
            "token_endpoint": "https://auth.example.com/token",
            "registration_endpoint": "https://auth.example.com/register",
        });

        let published = endpoints_from(&metadata).expect("metadata refused");

        assert_eq!(
            published.authorize_url,
            "https://auth.example.com/authorize"
        );
        assert_eq!(published.token_url, "https://auth.example.com/token");
        assert_eq!(
            published.registration_url.as_deref(),
            Some("https://auth.example.com/register")
        );
    }

    #[test]
    fn incomplete_or_insecure_metadata_is_refused() {
        assert!(
            endpoints_from(&json!({ "authorization_endpoint": "https://a.example" })).is_none()
        );
        assert!(endpoints_from(&json!({
            "authorization_endpoint": "http://a.example/authorize",
            "token_endpoint": "https://a.example/token",
        }))
        .is_none());
        assert!(endpoints_from(&json!({
            "authorization_endpoint": "https://a.example/authorize",
            "token_endpoint": "https://a.example/token",
            "registration_endpoint": "http://a.example/register",
        }))
        .is_none());
    }

    #[test]
    fn native_oauth_entries_are_accepted_by_begin_checks() {
        for id in [
            "onedrive",
            "outlook",
            "microsoft_teams",
            "google_meet",
            "azure",
        ] {
            let entry = registry::find(id).expect(id);
            assert_eq!(check_entry(entry), Ok(()), "{id}");
        }
        assert_eq!(
            check_entry(registry::find("github").expect("github")),
            Err(MSG_API_KEY_PROVIDER)
        );
        assert_eq!(
            check_entry(registry::find("vana").expect("vana")),
            Err(MSG_NOT_SIGN_IN)
        );
    }

    #[test]
    fn app_credentials_resolve_for_slack_and_zoom_only() {
        let slack = registry::find("slack").expect("slack");
        let stored = AppCredentials {
            client_id: "stored-id".to_string(),
            client_secret: "stored-secret".to_string(),
        };

        assert_eq!(
            resolve_app_credentials(
                slack,
                Some("  supplied-id  "),
                Some(" supplied-secret "),
                Some(stored.clone())
            ),
            Ok(Some(AppCredentials {
                client_id: "supplied-id".to_string(),
                client_secret: "supplied-secret".to_string(),
            }))
        );
        assert_eq!(
            resolve_app_credentials(slack, None, None, Some(stored.clone())),
            Ok(Some(stored.clone()))
        );
        assert_eq!(
            resolve_app_credentials(slack, Some(""), Some("   "), Some(stored.clone())),
            Ok(Some(stored))
        );
        assert_eq!(
            resolve_app_credentials(slack, None, None, None),
            Err(MSG_APP_CREDENTIALS)
        );
        assert_eq!(
            resolve_app_credentials(slack, Some("only-id"), None, None),
            Err(MSG_APP_CREDENTIALS)
        );
        assert_eq!(
            resolve_app_credentials(slack, Some("only-id"), Some(""), None),
            Err(MSG_APP_CREDENTIALS)
        );
        assert_eq!(
            resolve_app_credentials(slack, None, Some("only-secret"), None),
            Err(MSG_APP_CREDENTIALS)
        );

        let zoom = registry::find("zoom").expect("zoom");
        assert!(resolve_app_credentials(zoom, Some("id"), Some("secret"), None).is_ok());

        let gmail = registry::find("gmail").expect("gmail");
        assert_eq!(
            resolve_app_credentials(gmail, Some("id"), Some("secret"), None),
            Ok(None)
        );
    }

    #[test]
    fn a_port_in_use_maps_to_the_port_refusal() {
        let in_use = std::io::Error::new(std::io::ErrorKind::AddrInUse, "in use");
        assert_eq!(loopback_failure(&in_use, Some(53682)), MSG_PORT);
        assert_eq!(loopback_failure(&in_use, None), MSG_UNAVAILABLE);
        let other = std::io::Error::other("denied");
        assert_eq!(loopback_failure(&other, Some(53682)), MSG_UNAVAILABLE);
    }

    #[test]
    fn profile_endpoints_use_fixed_provider_urls_and_supplied_app_credentials() {
        let slack = registry::find("slack").expect("slack");
        let credentials = AppCredentials {
            client_id: "slack-app-id".to_string(),
            client_secret: "slack-app-secret".to_string(),
        };
        let endpoints =
            profile_endpoints(slack, AuthProfile::Slack, Some(&credentials)).expect("endpoints");
        assert_eq!(
            endpoints.authorize_url,
            "https://slack.com/oauth/v2_user/authorize"
        );
        assert_eq!(
            endpoints.token_url,
            "https://slack.com/api/oauth.v2.user.access"
        );
        assert_eq!(endpoints.client_id, "slack-app-id");
        assert_eq!(endpoints.client_secret.as_deref(), Some("slack-app-secret"));
        assert_eq!(endpoints.resource, None);
        assert!(matches!(
            profile_endpoints(slack, AuthProfile::Slack, None),
            Err(ConnectorError::Unsupported(_))
        ));

        let zoom = registry::find("zoom").expect("zoom");
        let endpoints =
            profile_endpoints(zoom, AuthProfile::Zoom, Some(&credentials)).expect("endpoints");
        assert_eq!(endpoints.authorize_url, "https://zoom.us/oauth/authorize");
        assert_eq!(endpoints.token_url, "https://zoom.us/oauth/token");
        assert_eq!(endpoints.client_id, "slack-app-id");
        assert_eq!(endpoints.resource, None);
    }

    #[tokio::test]
    async fn slack_plan_uses_user_scope_and_refresh_endpoint() {
        let slack = registry::find("slack").expect("slack");
        let credentials = AppCredentials {
            client_id: "slack-app-id".to_string(),
            client_secret: "slack-app-secret".to_string(),
        };
        let (url, attempt) = plan_begin(
            slack,
            &FixedEndpoints,
            REDIRECT,
            "attempt-slack".to_string(),
            1_000,
            Some(credentials.clone()),
        )
        .await
        .expect("plan failed");

        let parsed = reqwest::Url::parse(&url).expect("authorize url");
        let pairs: Vec<(String, String)> = parsed
            .query_pairs()
            .map(|(key, value)| (key.into_owned(), value.into_owned()))
            .collect();
        assert!(
            pairs
                .iter()
                .any(|(key, value)| key == "user_scope" && value.contains(',')),
            "{url}"
        );
        assert!(!pairs.iter().any(|(key, _)| key == "scope"), "{url}");
        assert!(!url.contains("access_type=offline"), "{url}");

        assert_eq!(attempt.profile, Some(AuthProfile::Slack));
        assert_eq!(attempt.app_credentials, Some(credentials));
        assert_eq!(attempt.config.scope_param, "user_scope");
        assert_eq!(attempt.config.scope_separator, ',');
        assert_eq!(attempt.config.client_auth, auth::ClientAuth::Post);
        assert_eq!(attempt.config.token_format, auth::TokenFormat::Slack);
        assert_eq!(
            attempt.config.refresh_url.as_deref(),
            Some("https://slack.com/api/oauth.v2.access")
        );
        assert_eq!(attempt.config.resource, None);
        assert_eq!(attempt.config.client_id, "slack-app-id");
        assert_eq!(
            attempt.config.client_secret.as_deref(),
            Some("slack-app-secret")
        );
    }

    #[tokio::test]
    async fn zoom_plan_uses_basic_auth_and_the_zoom_endpoints() {
        let zoom = registry::find("zoom").expect("zoom");
        let credentials = AppCredentials {
            client_id: "zoom-app-id".to_string(),
            client_secret: "zoom-app-secret".to_string(),
        };
        let (_, attempt) = plan_begin(
            zoom,
            &FixedEndpoints,
            REDIRECT,
            "attempt-zoom".to_string(),
            1_000,
            Some(credentials),
        )
        .await
        .expect("plan failed");

        assert_eq!(attempt.profile, Some(AuthProfile::Zoom));
        assert_eq!(attempt.config.scope_param, "scope");
        assert_eq!(attempt.config.scope_separator, ' ');
        assert_eq!(attempt.config.client_auth, auth::ClientAuth::Basic);
        assert_eq!(attempt.config.token_format, auth::TokenFormat::Standard);
        assert_eq!(attempt.config.refresh_url, None);
        assert_eq!(attempt.config.resource, None);
        assert_eq!(attempt.config.client_id, "zoom-app-id");
        assert_eq!(
            attempt.config.client_secret.as_deref(),
            Some("zoom-app-secret")
        );
    }

    #[tokio::test]
    async fn google_cloud_and_native_google_do_not_bind_a_resource() {
        for id in ["google_cloud", "google_meet"] {
            let entry = registry::find(id).expect(id);
            let (_, attempt) = plan_begin(
                entry,
                &FixedEndpoints,
                REDIRECT,
                format!("attempt-{id}"),
                1_000,
                None,
            )
            .await
            .expect("plan failed");
            assert_eq!(attempt.config.resource, None, "{id}");
            assert_eq!(attempt.config.refresh_url, None, "{id}");
            assert!(attempt
                .config
                .extra_params
                .contains(&("access_type".to_string(), "offline".to_string())));
            assert!(attempt
                .config
                .extra_params
                .contains(&("prompt".to_string(), "consent".to_string())));
        }
    }

    #[tokio::test]
    async fn slack_completion_persists_supplied_app_credentials_only_after_success() {
        let state = empty_state();
        let attempts = ConnectorAttempts::new();
        let slack = registry::find("slack").expect("slack");
        let credentials = AppCredentials {
            client_id: "slack-app-id".to_string(),
            client_secret: "slack-app-secret".to_string(),
        };
        let (_, mut planned) = plan_begin(
            slack,
            &FixedEndpoints,
            REDIRECT,
            "attempt-slack".to_string(),
            1_000,
            Some(credentials.clone()),
        )
        .await
        .expect("plan failed");
        planned.state = "state-value".to_string();
        planned.tool_url = None;
        attempts.insert("attempt-1".to_string(), planned, 1_000);
        assert_eq!(
            state.load_app_credentials("slack").expect("load creds"),
            None
        );

        let failing = FakeHttp::with_body(r#"{"ok":false,"error":"invalid_auth"}"#);
        let result = complete_with(
            &state,
            &attempts,
            &failing,
            "attempt-1",
            &callback("code-value", "state-value"),
            1_000,
        )
        .await;
        assert_eq!(result, Err(MSG_EXCHANGE));
        assert_eq!(
            state.load_app_credentials("slack").expect("load creds"),
            None
        );

        let (_, mut planned) = plan_begin(
            slack,
            &FixedEndpoints,
            REDIRECT,
            "attempt-slack-2".to_string(),
            1_000,
            Some(credentials.clone()),
        )
        .await
        .expect("plan failed");
        planned.state = "state-value".to_string();
        planned.tool_url = None;
        attempts.insert("attempt-2".to_string(), planned, 1_000);
        let http = FakeHttp::with_body(
            r#"{"ok":true,"access_token":"xoxp","refresh_token":"xoxe","scope":"channels:read,chat:write"}"#,
        );
        let status = complete_with(
            &state,
            &attempts,
            &http,
            "attempt-2",
            &callback("code-value", "state-value"),
            1_000,
        )
        .await
        .expect("complete failed");

        assert!(
            matches!(status, ConnectorStatus::Ready { ref provider, .. } if provider == "slack"),
            "{status:?}"
        );
        assert_eq!(
            state.load_app_credentials("slack").expect("load creds"),
            Some(credentials)
        );
        assert!(http.basic.borrow().is_empty());
        assert_eq!(*http.forms.borrow(), 1);
    }

    struct FailingSlackAccountStore {
        inner: MemoryBackend,
    }

    impl SecretBackend for FailingSlackAccountStore {
        fn get(&self, name: &str) -> Result<Option<String>, ConnectorError> {
            self.inner.get(name)
        }

        fn set(&self, name: &str, value: &str) -> Result<(), ConnectorError> {
            if name.starts_with("cottage.connector.slack.") {
                return Err(ConnectorError::Transport(
                    "account store failed".to_string(),
                ));
            }
            self.inner.set(name, value)
        }

        fn delete(&self, name: &str) -> Result<(), ConnectorError> {
            self.inner.delete(name)
        }
    }

    #[tokio::test]
    async fn failed_account_store_does_not_persist_supplied_app_credentials() {
        let state = ConnectorState::with_backend(Box::new(FailingSlackAccountStore {
            inner: MemoryBackend::new(),
        }));
        let attempts = ConnectorAttempts::new();
        let slack = registry::find("slack").expect("slack");
        let credentials = AppCredentials {
            client_id: "slack-app-id".to_string(),
            client_secret: "slack-app-secret".to_string(),
        };
        let (_, mut planned) = plan_begin(
            slack,
            &FixedEndpoints,
            REDIRECT,
            "attempt-slack".to_string(),
            1_000,
            Some(credentials),
        )
        .await
        .expect("plan failed");
        planned.state = "state-value".to_string();
        planned.tool_url = None;
        attempts.insert("attempt-1".to_string(), planned, 1_000);
        let http =
            FakeHttp::with_body(r#"{"ok":true,"access_token":"xoxp","refresh_token":"xoxe"}"#);

        let result = complete_with(
            &state,
            &attempts,
            &http,
            "attempt-1",
            &callback("code-value", "state-value"),
            1_000,
        )
        .await;

        assert_eq!(result, Err(MSG_STORE));
        assert_eq!(
            state.load_app_credentials("slack").expect("load creds"),
            None
        );
        assert!(state.refresh().expect("refresh failed").is_empty());
    }

    #[tokio::test]
    async fn zoom_completion_uses_basic_auth_and_stores_the_account() {
        let state = empty_state();
        let attempts = ConnectorAttempts::new();
        let zoom = registry::find("zoom").expect("zoom");
        let credentials = AppCredentials {
            client_id: "zoom-app-id".to_string(),
            client_secret: "zoom-app-secret".to_string(),
        };
        let (_, mut planned) = plan_begin(
            zoom,
            &FixedEndpoints,
            REDIRECT,
            "attempt-zoom".to_string(),
            1_000,
            Some(credentials.clone()),
        )
        .await
        .expect("plan failed");
        planned.state = "state-value".to_string();
        planned.tool_url = None;
        attempts.insert("attempt-1".to_string(), planned, 1_000);
        let http =
            FakeHttp::with_body(r#"{"access_token":"zoom-token","refresh_token":"zoom-refresh"}"#);

        let status = complete_with(
            &state,
            &attempts,
            &http,
            "attempt-1",
            &callback("code-value", "state-value"),
            1_000,
        )
        .await
        .expect("complete failed");

        assert!(
            matches!(status, ConnectorStatus::Ready { ref provider, .. } if provider == "zoom"),
            "{status:?}"
        );
        let basic = http.basic.borrow();
        assert_eq!(basic.len(), 1);
        assert_eq!(basic[0].1, "zoom-app-id");
        assert_eq!(basic[0].2, "zoom-app-secret");
        assert!(!basic[0].3.iter().any(|(name, _)| name == "client_id"));
        assert!(!basic[0].3.iter().any(|(name, _)| name == "client_secret"));
        assert_eq!(
            state.load_app_credentials("zoom").expect("load creds"),
            Some(credentials)
        );
    }

    fn native_oauth_attempt(provider: &'static str, now_ms: u64) -> Attempt {
        let entry = registry::find(provider).expect(provider);
        let mut attempt = attempt(now_ms);
        attempt.provider = entry.id;
        attempt.kind = entry.kind;
        attempt.tool_url = entry.url;
        attempt.profile = config::profile(entry);
        attempt
    }

    #[tokio::test]
    async fn native_oauth_verification_failure_refuses_and_stores_nothing() {
        let state = empty_state();
        let attempts = ConnectorAttempts::new();
        let http = FakeHttp::ok();
        attempts.insert(
            "attempt-1".to_string(),
            native_oauth_attempt("outlook", 1_000),
            1_000,
        );
        let calls = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
        let recorded = calls.clone();
        let verify = move |provider: &'static str, token: &str| -> VerifyFuture {
            recorded
                .lock()
                .expect("calls")
                .push((provider, token.to_string()));
            Box::pin(async {
                Err(ConnectorError::Unsupported(
                    "verification unavailable".to_string(),
                ))
            })
        };

        let result = complete_with_verify(
            &state,
            &attempts,
            &http,
            "attempt-1",
            &callback("code-value", "state-value"),
            1_000,
            &verify,
        )
        .await;

        assert_eq!(result, Err(MSG_VERIFY));
        assert_eq!(
            *calls.lock().expect("calls"),
            vec![("outlook", SECRET.to_string())]
        );
        assert_eq!(state.refresh().expect("refresh failed").len(), 0);
        assert_eq!(attempts.lookup("attempt-1", 1_000), AttemptLookup::Failed);
    }

    #[tokio::test]
    async fn native_oauth_verification_success_stores_the_account() {
        let state = empty_state();
        let attempts = ConnectorAttempts::new();
        let http = FakeHttp::ok();
        attempts.insert(
            "attempt-1".to_string(),
            native_oauth_attempt("outlook", 1_000),
            1_000,
        );
        let calls = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
        let recorded = calls.clone();
        let verify = move |provider: &'static str, token: &str| -> VerifyFuture {
            recorded
                .lock()
                .expect("calls")
                .push((provider, token.to_string()));
            Box::pin(async { Ok("Verified Person".to_string()) })
        };

        let result = complete_with_verify(
            &state,
            &attempts,
            &http,
            "attempt-1",
            &callback("code-value", "state-value"),
            1_000,
            &verify,
        )
        .await;

        // The token verified and the account stored; Outlook has a native
        // implementation in this build, so refresh registers its six actions.
        assert_eq!(
            result,
            Ok(ConnectorStatus::Ready {
                provider: "outlook".to_string(),
                account_id: "attempt-1".to_string(),
                actions: Some(6),
            })
        );
        assert_eq!(
            *calls.lock().expect("calls"),
            vec![("outlook", SECRET.to_string())]
        );
        assert_eq!(state.refresh().expect("refresh failed").len(), 1);
        assert_eq!(attempts.lookup("attempt-1", 1_000), AttemptLookup::Used);
    }

    #[tokio::test]
    async fn remote_oauth_never_calls_the_native_verifier() {
        let state = empty_state();
        let attempts = ConnectorAttempts::new();
        let http = FakeHttp::ok();
        let notion = registry::find("notion").expect("notion");
        let (_, mut planned) = plan_begin(
            notion,
            &FixedEndpoints,
            REDIRECT,
            "attempt-1".to_string(),
            1_000,
            None,
        )
        .await
        .expect("plan failed");
        planned.state = "state-value".to_string();
        planned.account_id = "attempt-1".to_string();
        planned.tool_url = None;
        attempts.insert("attempt-1".to_string(), planned, 1_000);
        let calls = std::sync::Arc::new(std::sync::Mutex::new(0usize));
        let recorded = calls.clone();
        let verify = move |_provider: &'static str, _token: &str| -> VerifyFuture {
            *recorded.lock().expect("calls") += 1;
            Box::pin(async { Ok("unexpected".to_string()) })
        };

        complete_with_verify(
            &state,
            &attempts,
            &http,
            "attempt-1",
            &callback("code-value", "state-value"),
            1_000,
            &verify,
        )
        .await
        .expect("complete failed");

        assert_eq!(*calls.lock().expect("calls"), 0);
    }
}
