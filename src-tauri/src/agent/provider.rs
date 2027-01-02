//! The sealed provider: Pi's OpenAI-compatible client over the native core
//! proxy protocol.
//!
//! Pi serializes the request; this module only carries it. The body is sealed
//! to the core attested for this one request and forwarded through the
//! configured proxy, so the proxy cannot read it. The provider's API key is the
//! short-lived entitlement token, minted by the native auth service for each
//! request rather than cached here. The body `model` is the only model
//! selector.
//!
//! There is no hard-coded host. `COTTAGE_PROXY_URL` is build/runtime
//! configuration, and a missing or unusable value fails the session closed.

use std::collections::BTreeMap;
use std::sync::Arc;
use std::time::Duration;

use async_trait::async_trait;
use bytes::Bytes;
use futures_util::stream::BoxStream;
use futures_util::StreamExt;
use pi_ai::openai::{HttpRequest, HttpResponse, HttpTransport, OpenAiCompletions};
use pi_ai::{Model, ThinkingLevel};
use pi_coding_agent::models::{ApiKeySource, ModelRegistry};
use tokio_util::sync::CancellationToken;

use crate::agent::trust::{is_code_digest, PinError, TrustPins};
use crate::core_proxy::{
    CoreError, CoreHttp, Measurement, ReqwestCoreHttp, Route, SealedClient, Verifier,
};

/// The model the agent runs when the caller names none, and the label every
/// build sent before the model was the conversation's.
///
/// Frozen wire/persisted compatibility label; do not rename.
pub const CONFIDE_MODEL_ID: &str = "gpt-oss-120b";
pub const COTTAGE_MODEL_NAME: &str = "Cottage";
/// The provider id Pi looks the API key up under. This is a persisted compat
/// identifier, not a user-facing brand. Frozen label; do not rename.
pub const CONFIDE_PROVIDER: &str = "confide";
/// The Pi API implementation that serves the model.
pub const CONFIDE_API: &str = "openai-completions";
/// The published context window of the model.
pub const CONFIDE_CONTEXT_WINDOW: u64 = 131_072;
/// The reply budget every request asks for.
pub const CONFIDE_MAX_TOKENS: u64 = 8_192;
/// The effort names this build understands, highest first. The order is the
/// catalog's, so an effort is never spelled differently here and there.
pub const EFFORT_TIERS: [&str; 6] = ["max", "xhigh", "high", "medium", "low", "minimal"];
/// The longest model id a start accepts, matching the webview's own check.
const MAX_MODEL_ID_CHARS: usize = 100;
/// The build/runtime variable naming the sealed inference proxy.
pub const PROXY_URL_VARIABLE: &str = "COTTAGE_PROXY_URL";
/// Whether this binary was compiled as an explicit release build.
pub fn release_build() -> bool {
    matches!(option_env!("COTTAGE_RELEASE_BUILD"), Some("1"))
}

/// The model one session runs, as the caller's catalog describes it.
///
/// The id and the advertised efforts travel together because both come from the
/// same catalog entry: a model id is asked for on its own, but an effort is only
/// ever one the catalog lists for that model.
#[derive(Clone, Debug, PartialEq)]
pub struct ModelSelection {
    /// The catalog id; [`CONFIDE_MODEL_ID`] when the caller named none.
    pub id: String,
    /// The effort tiers the catalog advertises, highest first. Empty when the
    /// catalog publishes none, which is also how a model that does not reason
    /// reads.
    pub efforts: Vec<String>,
    /// Whether the entry reasons at all. A catalog entry can say a model
    /// reasons without naming any tier, and then the effort is its only
    /// switch: Off is `none`, anything else is on. An entry's tiers already
    /// imply this, so a non-empty `efforts` always reads as reasoning.
    pub reasoning: bool,
    /// Whether the catalog marks the model as accepting image input.
    pub image_input: bool,
}

impl Default for ModelSelection {
    fn default() -> Self {
        Self {
            id: CONFIDE_MODEL_ID.to_string(),
            efforts: Vec::new(),
            reasoning: false,
            image_input: false,
        }
    }
}

impl ModelSelection {
    /// Whether this selection reasons, from either half of the contract.
    fn reasons(&self) -> bool {
        self.reasoning || !self.efforts.is_empty()
    }
}

/// Whether a model id can travel: printable ASCII, no whitespace, within the
/// same length the webview accepts.
fn is_model_id(value: &str) -> bool {
    !value.is_empty()
        && value.chars().count() <= MAX_MODEL_ID_CHARS
        && value.chars().all(|character| character.is_ascii_graphic())
}

/// The selection a start carries, checked.
///
/// An absent or blank id is the documented default, so a caller that names no
/// model keeps the request every earlier build sent. An id the wire cannot
/// carry, or an effort name this build does not understand, is refused with the
/// command's own code: a session must never start on a model the caller did not
/// ask for.
///
/// `reasoning` is what the caller read from the same catalog entry: an effort
/// it sent at all means the entry reasons, even when the entry publishes no
/// tiers. A named tier always implies it.
pub fn parse_model_selection(
    id: Option<String>,
    efforts: Option<Vec<String>>,
    reasoning: bool,
    image_input: bool,
) -> Result<ModelSelection, String> {
    let invalid = || crate::agent::error::CODE_INVALID_INPUT.to_string();
    let id = match id.as_deref().map(str::trim) {
        Some(value) if !value.is_empty() => value.to_string(),
        _ => CONFIDE_MODEL_ID.to_string(),
    };
    if !is_model_id(&id) {
        return Err(invalid());
    }

    let mut accepted: Vec<String> = Vec::new();
    for effort in efforts.unwrap_or_default() {
        if !EFFORT_TIERS.contains(&effort.as_str()) || accepted.contains(&effort) {
            return Err(invalid());
        }
        accepted.push(effort);
    }
    Ok(ModelSelection {
        id,
        reasoning: reasoning || !accepted.is_empty(),
        efforts: accepted,
        image_input,
    })
}

/// The name the webview uses for a level: Off is `none`, as the composer spells
/// it, and every other level is its own tier.
///
/// The session reports this back, so a caller compares the level it asked for
/// with the level the session kept, in one vocabulary.
pub fn effort_name(level: ThinkingLevel) -> &'static str {
    match level {
        ThinkingLevel::Off => "none",
        other => other.as_str(),
    }
}

/// The level a turn asks for.
///
/// An absent effort asks for the lowest safe tier, so a reasoning model cannot
/// spend the whole reply budget before its first visible token. `none` asks for
/// off, exactly as the composer's own choice does. A model that advertises no
/// tiers clamps every level to off, and then no effort field is sent at all.
pub fn parse_thinking_level(effort: Option<&str>) -> Result<ThinkingLevel, String> {
    match effort.map(str::trim) {
        None | Some("") => Ok(ThinkingLevel::Low),
        Some("none") => Ok(ThinkingLevel::Off),
        Some(name) => match EFFORT_TIERS.iter().find(|tier| **tier == name) {
            Some(tier) => Ok(ThinkingLevel::parse(tier).unwrap_or(ThinkingLevel::Low)),
            None => Err(crate::agent::error::CODE_INVALID_INPUT.to_string()),
        },
    }
}

/// A transport failure, in fixed copy. No upstream body, token, or hostname.
pub const TRANSPORT_NETWORK: &str = crate::agent::error::MESSAGE_PROVIDER;
pub const TRANSPORT_ATTESTATION: &str = crate::agent::error::MESSAGE_ATTESTATION;
pub const TRANSPORT_CONFIGURATION: &str = crate::agent::error::MESSAGE_NOT_CONFIGURED;
pub const TRANSPORT_RANDOM: &str = "The sealed model service could not be reached safely.";
pub const TRANSPORT_CANCELLED: &str = "The model request was cancelled.";
pub const TRANSPORT_BODY: &str = "The sealed model service response could not be read.";
pub const TRANSPORT_SIGNED_OUT: &str = crate::agent::error::MESSAGE_SIGNED_OUT;
pub const TRANSPORT_RATE_LIMITED: &str = crate::agent::error::MESSAGE_RATE_LIMITED;
pub const TRANSPORT_USAGE_DENIED: &str = crate::agent::error::MESSAGE_USAGE_DENIED;
pub const TRANSPORT_PIN_CHANGED: &str = crate::agent::error::MESSAGE_PIN_CHANGED;
pub const TRANSPORT_PIN_UNREADABLE: &str = crate::agent::error::MESSAGE_PIN_UNREADABLE;
pub const TRANSPORT_PIN_UNWRITABLE: &str = crate::agent::error::MESSAGE_PIN_UNWRITABLE;
pub const TRANSPORT_RELEASE_DOWNGRADE: &str =
    "The sealed model service release is older than the version this device accepts.";
pub const TRANSPORT_RELEASE_CONFLICT: &str =
    "The sealed model service release conflicts with the policy this device accepted.";
pub const TRANSPORT_RELEASE_MISSING: &str =
    "The release policy for the sealed model service is unavailable.";
pub const TRANSPORT_RELEASE_UNTRUSTED: &str =
    "The release policy for the sealed model service could not be verified.";
pub const TRANSPORT_RELEASE_MISMATCH: &str =
    "The sealed model service did not match the verified release policy.";
pub const TRANSPORT_RELEASE_MIGRATION: &str =
    "This device needs a release policy that includes its previously accepted measurement.";
pub const TRANSPORT_RELEASE_STORAGE: &str = "The release trust state could not be read or saved.";

/// The fixed copy for a core proxy protocol error.
pub fn transport_copy(error: &CoreError) -> &'static str {
    match error {
        CoreError::Configuration => TRANSPORT_CONFIGURATION,
        CoreError::Network => TRANSPORT_NETWORK,
        CoreError::Cancelled => TRANSPORT_CANCELLED,
        CoreError::Attestation(_) => TRANSPORT_ATTESTATION,
        CoreError::Random => TRANSPORT_RANDOM,
        CoreError::TooLarge(_) => TRANSPORT_BODY,
        CoreError::InvalidRequest(_) => TRANSPORT_CONFIGURATION,
        CoreError::Framing(_) => TRANSPORT_BODY,
        CoreError::Sealed { code, status } => match (code.as_str(), *status) {
            ("usage_denied", _) => TRANSPORT_USAGE_DENIED,
            ("usage_sink_unavailable", _) => TRANSPORT_RATE_LIMITED,
            ("entitlement_required" | "unauthorized", _) | (_, 401 | 402) => TRANSPORT_SIGNED_OUT,
            ("overloaded" | "upstream_unavailable" | "internal", _) => TRANSPORT_NETWORK,
            _ => TRANSPORT_BODY,
        },
        CoreError::Pin(error) => transport_copy_for_pin(*error),
        CoreError::Release(error) => match error.code {
            crate::core_proxy::ReleaseErrorCode::Downgrade => TRANSPORT_RELEASE_DOWNGRADE,
            crate::core_proxy::ReleaseErrorCode::Conflict => TRANSPORT_RELEASE_CONFLICT,
            crate::core_proxy::ReleaseErrorCode::Missing => TRANSPORT_RELEASE_MISSING,
            crate::core_proxy::ReleaseErrorCode::Untrusted => TRANSPORT_RELEASE_UNTRUSTED,
            crate::core_proxy::ReleaseErrorCode::Mismatch => TRANSPORT_RELEASE_MISMATCH,
            crate::core_proxy::ReleaseErrorCode::MigrationRequired => TRANSPORT_RELEASE_MIGRATION,
            crate::core_proxy::ReleaseErrorCode::Storage => TRANSPORT_RELEASE_STORAGE,
        },
    }
}

/// Read the proxy URL from the build/runtime environment and check it.
///
/// A debug build lets the runtime variable win so a developer or a test can
/// point the build elsewhere. A release build ignores the process environment
/// and uses only the URL compiled in with `COTTAGE_PROXY_URL`, so an
/// environment change cannot re-point a shipped app at another proxy.
pub fn configured_proxy_url() -> Result<String, String> {
    configured_proxy_url_with(
        cfg!(debug_assertions) && !release_build(),
        || std::env::var(PROXY_URL_VARIABLE).ok(),
        option_env!("COTTAGE_PROXY_URL"),
    )
}

fn configured_proxy_url_with(
    debug: bool,
    runtime: impl FnOnce() -> Option<String>,
    compiled: Option<&str>,
) -> Result<String, String> {
    if debug {
        if let Some(raw) = runtime() {
            return validate_proxy_url_for(&raw, true);
        }
    }
    if let Some(raw) = compiled {
        return validate_proxy_url_for(raw, debug);
    }
    Err(TRANSPORT_CONFIGURATION.to_string())
}

/// Resolve the proxy one command acts on.
///
/// The webview carries the proxy the chat surface uses, so both halves of the
/// app talk to one service. An explicit value wins; a blank one counts as
/// absent; absent falls back to this build's configuration. Whatever the
/// source, the result is validated, so an unusable value fails closed instead
/// of reaching the transport.
///
/// The fallback is injected so a test can exercise the absent case without
/// mutating the process environment.
pub fn resolve_proxy_url(
    requested: Option<String>,
    fallback: impl FnOnce() -> Result<String, String>,
) -> Result<String, String> {
    let candidate = match requested.as_deref().map(str::trim) {
        Some(value) if !value.is_empty() => value.to_string(),
        _ => fallback()?,
    };
    validate_proxy_url(&candidate)
}

/// The proxy an agent command acts on, in the command's error vocabulary.
///
/// Commands reject with `agent-not-configured` when neither the webview nor
/// the build supplies a usable proxy, before any directory or pin is touched.
pub fn command_proxy_url(
    requested: Option<String>,
    fallback: impl FnOnce() -> Result<String, String>,
) -> Result<String, String> {
    resolve_proxy_url(requested, fallback)
        .map_err(|_| crate::agent::error::CODE_NOT_CONFIGURED.to_string())
}

/// A proxy URL must be absolute HTTPS, or loopback HTTP in a debug build. It
/// carries no credentials, query, or fragment.
pub fn validate_proxy_url(raw: &str) -> Result<String, String> {
    validate_proxy_url_for(raw, cfg!(debug_assertions))
}

fn validate_proxy_url_for(raw: &str, allow_loopback_http: bool) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(TRANSPORT_CONFIGURATION.to_string());
    }
    let url = reqwest::Url::parse(trimmed).map_err(|_| TRANSPORT_CONFIGURATION.to_string())?;
    if !url.username().is_empty() || url.password().is_some() {
        return Err(TRANSPORT_CONFIGURATION.to_string());
    }
    if url.query().is_some() || url.fragment().is_some() {
        return Err(TRANSPORT_CONFIGURATION.to_string());
    }
    let loopback = matches!(
        url.host_str(),
        Some("localhost") | Some("127.0.0.1") | Some("::1") | Some("[::1]")
    );
    match url.scheme() {
        "https" => {}
        "http" if allow_loopback_http && loopback => {}
        _ => return Err(TRANSPORT_CONFIGURATION.to_string()),
    }
    Ok(url.to_string())
}

/// The origin of a validated proxy URL: scheme, host, and port.
///
/// The pin records this, so re-pointing the agent at another proxy for the
/// same router host is a change of trust rather than a silent re-route.
pub fn proxy_origin(proxy_url: &str) -> Result<String, String> {
    let url = reqwest::Url::parse(proxy_url).map_err(|_| TRANSPORT_CONFIGURATION.to_string())?;
    if !matches!(url.scheme(), "https" | "http") {
        return Err(TRANSPORT_CONFIGURATION.to_string());
    }
    Ok(url.origin().ascii_serialization())
}

/// The sealed service one request goes to: the validated proxy base and the
/// install's trust pin guard for the verified core measurement.
#[derive(Clone)]
pub struct SealedEndpoint {
    pub proxy_url: String,
    pub proxy_origin: String,
    pub guard: Arc<DigestGuard>,
}

impl std::fmt::Debug for SealedEndpoint {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("SealedEndpoint")
            .field("proxy_url", &self.proxy_url)
            .field("proxy_origin", &self.proxy_origin)
            .finish()
    }
}

/// Why this install cannot name the sealed service.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum NoSealedService {
    /// No proxy was named and this build carries none.
    NoProxy,
    /// The app has no agent state to read a pin from.
    NoState,
    /// The saved trust pin could not be read.
    PinsUnreadable,
}

impl NoSealedService {
    /// The condition, as a log line and a caller can name it. It carries no
    /// reply text and no address.
    pub fn reason(self) -> &'static str {
        match self {
            Self::NoProxy => "this install named no proxy to send through",
            Self::NoState => "the app has no agent state to read a pin from",
            Self::PinsUnreadable => "the saved trust pin could not be read",
        }
    }
}

/// Resolve the proxy the sealed service is reached through.
///
/// The proxy is the one the webview named, or this build's configuration. The
/// trust pin is enforced against the core measurement each request verifies,
/// not against a router host the webview accepted: see [`DigestGuard`].
pub fn resolve_sealed_endpoint(
    requested: Option<String>,
    fallback: impl FnOnce() -> Result<String, String>,
    pins: Arc<TrustPins>,
) -> Result<SealedEndpoint, NoSealedService> {
    let proxy_url = resolve_proxy_url(requested, fallback).map_err(|_| NoSealedService::NoProxy)?;
    let origin = proxy_origin(&proxy_url).map_err(|_| NoSealedService::NoProxy)?;
    let guard = Arc::new(DigestGuard::new(pins, origin.clone()));
    Ok(SealedEndpoint {
        proxy_url,
        proxy_origin: origin,
        guard,
    })
}

/// Where a request's API key comes from.
#[async_trait]
pub trait TokenSource: Send + Sync {
    /// The short-lived inference JWT, or `None` when the person is signed out
    /// or the service refused.
    async fn bearer(&self) -> Option<String>;
}

/// The native auth service's JWT. The long-lived session token never leaves
/// `m1_auth`.
pub struct AuthTokenSource {
    app: tauri::AppHandle,
}

impl AuthTokenSource {
    pub fn new(app: tauri::AppHandle) -> Self {
        Self { app }
    }
}

#[async_trait]
impl TokenSource for AuthTokenSource {
    async fn bearer(&self) -> Option<String> {
        use tauri::Manager;
        let state = self.app.try_state::<crate::m1_auth::M1AuthState>()?;
        state.agent_jwt().await.ok()
    }
}

/// Pi's credential lookup, one request at a time.
pub struct SessionKeys {
    source: Arc<dyn TokenSource>,
}

impl SessionKeys {
    pub fn new(source: Arc<dyn TokenSource>) -> Self {
        Self { source }
    }
}

#[async_trait]
impl ApiKeySource for SessionKeys {
    async fn api_key(&self, _provider: &str) -> Option<String> {
        self.source.bearer().await
    }
}

/// Build the registry and the model a session runs over one transport.
///
/// The selection is the caller's catalog entry: its id names the request in the
/// body, the only model selector the sealed core needs, and its advertised
/// efforts become the only levels the model accepts. Every other level is
/// marked unsupported, so Pi clamps a request to an effort the catalog
/// actually lists.
pub fn registry_for(
    transport: Arc<dyn HttpTransport>,
    keys: Arc<dyn ApiKeySource>,
    proxy_url: &str,
    selection: &ModelSelection,
) -> (ModelRegistry, Model) {
    let models = ModelRegistry::new(keys);
    models.register_api(CONFIDE_API, Arc::new(OpenAiCompletions::new(transport)));
    let model = model_for(selection, proxy_url);
    models.register_models([model.clone()]);
    (models, model)
}

/// The Pi model for one catalog selection.
fn model_for(selection: &ModelSelection, proxy_url: &str) -> Model {
    // No advertised tier means the model either does not reason or publishes no
    // tier names. The second still reasons, and then its effort is the switch:
    // Off sends `none`, and every level but off sends the value Auto asks for.
    let reasoning = selection.reasons();
    let mut thinking_levels: BTreeMap<ThinkingLevel, Option<String>> = BTreeMap::new();
    if reasoning {
        for level in ThinkingLevel::ALL {
            let value = match level {
                // The catalog spells "do not reason" as `none`, as the composer
                // does when the person chooses Off.
                ThinkingLevel::Off => Some("none".to_string()),
                // No published tiers: any level but off is the on-switch, and
                // `low` is the one Auto asks for.
                ThinkingLevel::Low if selection.efforts.is_empty() => Some("low".to_string()),
                other
                    if selection
                        .efforts
                        .iter()
                        .any(|effort| effort == other.as_str()) =>
                {
                    Some(other.as_str().to_string())
                }
                _ => None,
            };
            thinking_levels.insert(level, value);
        }
    }

    // The body `model` is the only model selector: no routing header is sent.
    let headers: BTreeMap<String, String> = BTreeMap::new();

    let mut compat = pi_ai::ModelCompat::default();
    // The proxy speaks the OpenAI Chat Completions shape the web client sends,
    // which names the reply budget `max_tokens` and sends an effort only when
    // this model advertises one.
    compat.max_tokens_field = pi_ai::MaxTokensField::MaxTokens;
    compat.supports_usage_in_streaming = true;
    compat.supports_reasoning_effort = reasoning;

    Model {
        id: selection.id.clone(),
        name: COTTAGE_MODEL_NAME.to_string(),
        api: CONFIDE_API.to_string(),
        provider: CONFIDE_PROVIDER.to_string(),
        base_url: format!("{}/v1", proxy_url.trim_end_matches('/')),
        reasoning,
        input: if selection.image_input {
            vec![pi_ai::InputModality::Text, pi_ai::InputModality::Image]
        } else {
            vec![pi_ai::InputModality::Text]
        },
        cost: Default::default(),
        context_window: CONFIDE_CONTEXT_WINDOW,
        max_tokens: CONFIDE_MAX_TOKENS,
        thinking_levels,
        headers,
        sampling_params: Default::default(),
        sampling_params_by_thinking_level: Default::default(),
        compat,
    }
}

/// One reply from the attested client.
pub struct AttestedReply {
    pub status: u16,
    pub headers: Vec<(String, String)>,
    pub body: BoxStream<'static, Result<Bytes, String>>,
}

/// The attested client behind the provider, in the shape the transport needs.
///
/// It is a trait so the provider's mapping can be tested without a network or
/// an enclave, and so a future unsealed transport can replace it.
#[async_trait]
pub trait AttestedPost: Send + Sync {
    async fn post(
        &self,
        url: String,
        headers: Vec<(String, String)>,
        body: Vec<u8>,
        cancel: CancellationToken,
    ) -> Result<AttestedReply, String>;
}

/// The status a busy model service answers with.
const HTTP_TOO_MANY_REQUESTS: u16 = 429;

/// The longest wait before the one retry a busy service gets.
const MAX_RETRY_WAIT: std::time::Duration = std::time::Duration::from_secs(5);

/// The wait before the one retry a busy model service gets.
///
/// `Retry-After` is honoured when it is a whole number of seconds, capped so a
/// busy service cannot stall a turn. Anything else waits one second.
fn retry_after(headers: &[(String, String)]) -> std::time::Duration {
    headers
        .iter()
        .find(|(name, _)| name.eq_ignore_ascii_case("retry-after"))
        .and_then(|(_, value)| value.trim().parse::<u64>().ok())
        .map(std::time::Duration::from_secs)
        .unwrap_or(std::time::Duration::from_secs(1))
        .min(MAX_RETRY_WAIT)
}

/// Pi's transport, over an attested client.
///
/// A reply that is only "too many requests" is retried once, after
/// `Retry-After` when numeric and never longer than [`MAX_RETRY_WAIT`]. Nothing
/// has been read from the first reply's body, so the retry sends the same sealed
/// request again; a request the person cancelled is never retried.
///
/// A second `429` returns as the busy failure, so one send costs at most two
/// POSTs. Handing the second reply on is not an option: Pi sends a `429` reply
/// again, and its message would carry the status into Pi's session retry too.
/// The bound is structural: `runtime::create_session` sets
/// `retry.provider.max_retries` to zero on every session it builds, so Pi's
/// provider retry is off above this transport, and the busy sentence does not
/// match the pattern Pi's session retry uses. A settings or copy change that
/// re-arms either retry fails a test instead of multiplying POSTs against a
/// service that is already refusing work: the assembled-session test drives a
/// permanently busy proxy through this transport and counts the POSTs, and
/// `the_busy_failure_is_not_one_pi_retries` pins the copy.
pub struct CottageTransport {
    inner: Arc<dyn AttestedPost>,
}

impl CottageTransport {
    pub fn new(inner: Arc<dyn AttestedPost>) -> Self {
        Self { inner }
    }
}

#[async_trait]
impl HttpTransport for CottageTransport {
    async fn post(
        &self,
        request: HttpRequest,
        cancel: CancellationToken,
    ) -> Result<HttpResponse, String> {
        let HttpRequest { url, headers, body } = request;

        let reply = self
            .inner
            .post(url.clone(), headers.clone(), body.clone(), cancel.clone())
            .await?;
        if reply.status != HTTP_TOO_MANY_REQUESTS {
            return Ok(http_response(reply));
        }

        // The reply is dropped unread, so nothing of the busy response has been
        // consumed and the same request can safely be sent again.
        let wait = retry_after(&reply.headers);
        drop(reply);

        tokio::select! {
            _ = cancel.cancelled() => return Err(TRANSPORT_CANCELLED.to_string()),
            _ = tokio::time::sleep(wait) => {}
        }

        let reply = self.inner.post(url, headers, body, cancel).await?;
        if reply.status == HTTP_TOO_MANY_REQUESTS {
            return Err(TRANSPORT_RATE_LIMITED.to_string());
        }
        Ok(http_response(reply))
    }
}

/// The reply Pi consumes, unchanged.
fn http_response(reply: AttestedReply) -> HttpResponse {
    HttpResponse {
        status: reply.status,
        headers: reply.headers,
        body: reply.body,
    }
}

/// The trust-pin check for one core origin.
///
/// Every attestation is verified fresh and its release admission is checked
/// against the origin's durable floor before any sealed request is sent.
/// Legacy router-host pins seeded by the webview remain separate and do not
/// take part in core admission; the synthetic `CORE_PIN_HOST` record is never
/// written by this guard.
pub struct DigestGuard {
    pins: Arc<TrustPins>,
    proxy_origin: String,
}

impl DigestGuard {
    pub fn new(pins: Arc<TrustPins>, proxy_origin: impl Into<String>) -> Self {
        Self {
            pins,
            proxy_origin: proxy_origin.into(),
        }
    }
}

impl crate::core_proxy::client::TrustPinCheck for DigestGuard {
    fn admit_release(
        &self,
        proxy_origin: &str,
        release: &crate::core_proxy::VerifiedRelease,
        quote: &crate::core_proxy::QuoteResponse<'_>,
        expected_nonce: &str,
        now: i64,
    ) -> Result<crate::core_proxy::Admission, crate::core_proxy::ReleaseError> {
        if proxy_origin != self.proxy_origin || proxy_origin != release.origin() {
            return Err(crate::core_proxy::ReleaseErrorCode::Mismatch.into());
        }
        crate::core_proxy::verify_and_admit(
            release,
            quote,
            expected_nonce,
            now,
            self.pins.release_floors(),
        )
    }
}

fn transport_copy_for_pin(error: PinError) -> &'static str {
    match error {
        PinError::Changed => TRANSPORT_PIN_CHANGED,
        PinError::Unreadable => TRANSPORT_PIN_UNREADABLE,
        PinError::Write => TRANSPORT_PIN_UNWRITABLE,
        PinError::InvalidDigest | PinError::InvalidHost | PinError::InvalidProxy => {
            TRANSPORT_CONFIGURATION
        }
    }
}

/// The entitlement token from Pi's authorization header, or `None` when the
/// person is signed out. The value is only ever placed inside the sealed
/// envelope, never on the outer HTTP request.
fn entitlement_token(headers: &[(String, String)]) -> Option<String> {
    let value = headers
        .iter()
        .find(|(name, _)| name.eq_ignore_ascii_case("authorization"))
        .map(|(_, value)| value.trim())?;
    let token = value
        .strip_prefix("Bearer ")
        .or_else(|| value.strip_prefix("bearer "))
        .unwrap_or(value)
        .trim();
    if token.is_empty() {
        None
    } else {
        Some(token.to_string())
    }
}

/// The sealed chat client: one fresh attestation and one fresh HPKE session
/// per request, streamed through the validated proxy.
pub struct SealedPost {
    proxy_url: String,
    proxy_origin: String,
    guard: Arc<DigestGuard>,
    verifier: Option<Verifier>,
    verifier_error: Option<&'static str>,
    http: tokio::sync::OnceCell<Arc<dyn CoreHttp>>,
    http_override: Option<Arc<dyn CoreHttp>>,
}

impl SealedPost {
    pub fn new(proxy_url: String, proxy_origin: String, pins: Arc<TrustPins>) -> Self {
        let (verifier, verifier_error) = match Verifier::from_env() {
            Ok(verifier) => (Some(verifier), None),
            Err(_) => (None, Some("the attestation trust pin is not usable")),
        };
        Self {
            proxy_url,
            proxy_origin: proxy_origin.clone(),
            guard: Arc::new(DigestGuard::new(pins, proxy_origin)),
            verifier,
            verifier_error,
            http: tokio::sync::OnceCell::new(),
            http_override: None,
        }
    }

    #[cfg(test)]
    pub(crate) fn with_mock_core(
        proxy_url: String,
        proxy_origin: String,
        pins: Arc<TrustPins>,
        http: Arc<dyn CoreHttp>,
        verifier: Verifier,
    ) -> Self {
        Self {
            proxy_url,
            proxy_origin: proxy_origin.clone(),
            guard: Arc::new(DigestGuard::new(pins, proxy_origin)),
            verifier: Some(verifier),
            verifier_error: None,
            http: tokio::sync::OnceCell::new(),
            http_override: Some(http),
        }
    }

    async fn sealed(&self) -> Result<SealedClient, String> {
        let http = match &self.http_override {
            Some(http) => http.clone(),
            None => self
                .http
                .get_or_try_init(|| async {
                    ReqwestCoreHttp::new_no_redirect(Duration::from_secs(600))
                        .map(|http| Arc::new(http) as Arc<dyn CoreHttp>)
                        .map_err(|error| transport_copy(&error).to_string())
                })
                .await?
                .clone(),
        };
        let verifier = self.verifier.clone().ok_or_else(|| {
            self.verifier_error
                .unwrap_or("the attestation trust pin is not usable")
                .to_string()
        })?;
        Ok(SealedClient::new(
            self.proxy_url.clone(),
            self.proxy_origin.clone(),
            self.guard.clone(),
            verifier,
            http,
        ))
    }
}

#[async_trait]
impl AttestedPost for SealedPost {
    async fn post(
        &self,
        url: String,
        headers: Vec<(String, String)>,
        body: Vec<u8>,
        cancel: CancellationToken,
    ) -> Result<AttestedReply, String> {
        // Pi adds `authorization` only when the auth service minted a token, so
        // an absent token means signed out. Refuse before verification so a
        // signed-out app neither contacts the proxy nor reports a network
        // failure.
        let token = entitlement_token(&headers).ok_or_else(|| TRANSPORT_SIGNED_OUT.to_string())?;

        let parsed = reqwest::Url::parse(&url).map_err(|_| TRANSPORT_CONFIGURATION.to_string())?;
        if !parsed.path().ends_with(Route::Chat.path()) {
            return Err(TRANSPORT_CONFIGURATION.to_string());
        }

        let client = self.sealed().await?;
        let reply = client
            .post(Route::Chat, &token, &body, Some(&cancel))
            .await
            .map_err(|error| transport_copy(&error).to_string())?;

        let status = reply.status;
        let headers = reply.headers;
        let body = reply
            .body
            .map(|chunk| chunk.map_err(|error| transport_copy(&error).to_string()))
            .boxed();

        Ok(AttestedReply {
            status,
            headers,
            body,
        })
    }
}

#[cfg(test)]
mod tests {
    use std::collections::VecDeque;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::Mutex;
    use std::time::Duration;

    use super::*;
    use futures_util::stream;

    struct FakePost;

    #[async_trait]
    impl AttestedPost for FakePost {
        async fn post(
            &self,
            url: String,
            headers: Vec<(String, String)>,
            body: Vec<u8>,
            _cancel: CancellationToken,
        ) -> Result<AttestedReply, String> {
            assert_eq!(url, "https://proxy.test/v1/chat/completions");
            assert_eq!(body, b"{}");
            assert_eq!(
                headers,
                vec![("authorization".to_string(), "Bearer token".to_string())]
            );
            let chunks: Vec<Result<Bytes, String>> = vec![
                Ok(Bytes::from_static(b"one")),
                Ok(Bytes::from_static(b"two")),
                Ok(Bytes::from_static(b"three")),
            ];
            Ok(AttestedReply {
                status: 200,
                headers: vec![("content-type".to_string(), "text/event-stream".to_string())],
                body: stream::iter(chunks).boxed(),
            })
        }
    }

    /// A post that answers from a script and counts how many times it ran.
    struct ScriptedPost {
        replies: Mutex<VecDeque<AttestedReply>>,
        calls: AtomicUsize,
    }

    impl ScriptedPost {
        fn new(replies: Vec<AttestedReply>) -> Self {
            Self {
                replies: Mutex::new(replies.into()),
                calls: AtomicUsize::new(0),
            }
        }

        fn calls(&self) -> usize {
            self.calls.load(Ordering::SeqCst)
        }

        fn remaining(&self) -> usize {
            self.replies
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .len()
        }
    }

    #[async_trait]
    impl AttestedPost for ScriptedPost {
        async fn post(
            &self,
            _url: String,
            _headers: Vec<(String, String)>,
            _body: Vec<u8>,
            _cancel: CancellationToken,
        ) -> Result<AttestedReply, String> {
            self.calls.fetch_add(1, Ordering::SeqCst);
            self.replies
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .pop_front()
                .ok_or_else(|| "the script ran out".to_string())
        }
    }

    /// One scripted reply, with the bytes its body carries.
    fn reply(
        status: u16,
        retry_after: Option<&str>,
        chunks: &'static [&'static [u8]],
    ) -> AttestedReply {
        let body = chunks
            .iter()
            .map(|chunk| Ok(Bytes::from_static(chunk)))
            .collect::<Vec<_>>();
        let headers = retry_after
            .map(|value| vec![("retry-after".to_string(), value.to_string())])
            .unwrap_or_default();
        AttestedReply {
            status,
            headers,
            body: stream::iter(body).boxed(),
        }
    }

    fn request() -> HttpRequest {
        HttpRequest {
            url: "https://proxy.test/v1/chat/completions".to_string(),
            headers: vec![("authorization".to_string(), "Bearer token".to_string())],
            body: b"{}".to_vec(),
        }
    }

    async fn read_body(body: BoxStream<'static, Result<Bytes, String>>) -> Vec<u8> {
        let mut seen = Vec::new();
        let mut body = body;
        while let Some(chunk) = body.next().await {
            seen.extend_from_slice(&chunk.expect("the chunk is readable"));
        }
        seen
    }

    struct FailingPost;

    #[async_trait]
    impl AttestedPost for FailingPost {
        async fn post(
            &self,
            _url: String,
            _headers: Vec<(String, String)>,
            _body: Vec<u8>,
            _cancel: CancellationToken,
        ) -> Result<AttestedReply, String> {
            Err(TRANSPORT_ATTESTATION.to_string())
        }
    }

    #[tokio::test]
    async fn the_transport_preserves_status_headers_and_stream_order() {
        let transport = CottageTransport::new(Arc::new(FakePost));
        let response = transport
            .post(
                HttpRequest {
                    url: "https://proxy.test/v1/chat/completions".to_string(),
                    headers: vec![("authorization".to_string(), "Bearer token".to_string())],
                    body: b"{}".to_vec(),
                },
                CancellationToken::new(),
            )
            .await
            .expect("the fake transport answers");

        assert_eq!(response.status, 200);
        assert_eq!(
            response.headers,
            vec![("content-type".to_string(), "text/event-stream".to_string())]
        );

        assert_eq!(read_body(response.body).await, b"onetwothree");
    }

    #[tokio::test]
    async fn a_rate_limited_reply_is_retried_once_and_the_retry_is_returned() {
        let post = Arc::new(ScriptedPost::new(vec![
            reply(429, Some("0"), &[b"busy"]),
            reply(200, None, &[b"ok"]),
        ]));
        let transport = CottageTransport::new(post.clone());

        let response = transport
            .post(request(), CancellationToken::new())
            .await
            .expect("the retry answers");

        assert_eq!(response.status, 200);
        assert_eq!(post.calls(), 2);
        assert_eq!(read_body(response.body).await, b"ok");
    }

    #[tokio::test]
    async fn two_rate_limited_replies_fail_as_busy() {
        let post = Arc::new(ScriptedPost::new(vec![
            reply(429, Some("0"), &[b"busy"]),
            reply(429, Some("0"), &[b"busy"]),
        ]));
        let transport = CottageTransport::new(post.clone());

        let error = transport
            .post(request(), CancellationToken::new())
            .await
            .err()
            .expect("the second refusal is returned");

        assert_eq!(error, TRANSPORT_RATE_LIMITED);
        assert_eq!(post.calls(), 2);
    }

    /// A busy storm is bounded by the transport, not by anything Pi is configured
    /// with: five refusals in a row cost exactly two POSTs, the second is the only
    /// retry, and the remaining refusals are never sent for.
    #[tokio::test]
    async fn a_busy_storm_costs_at_most_two_posts() {
        let post = Arc::new(ScriptedPost::new(vec![
            reply(429, Some("0"), &[b"busy"]),
            reply(429, Some("0"), &[b"busy"]),
            reply(429, Some("0"), &[b"busy"]),
            reply(429, Some("0"), &[b"busy"]),
            reply(429, Some("0"), &[b"busy"]),
        ]));
        let transport = CottageTransport::new(post.clone());

        let error = transport
            .post(request(), CancellationToken::new())
            .await
            .err()
            .expect("the storm ends in the busy failure");

        assert_eq!(error, TRANSPORT_RATE_LIMITED);
        assert_eq!(post.calls(), 2);
        // Three scripted refusals were never asked for: the bound is two POSTs, not
        // "two until the script runs out".
        assert_eq!(post.remaining(), 3);
    }

    /// The busy failure reaches Pi as a transport error with no status, which Pi
    /// sends again when a provider retry is configured. Neither fact is ours to
    /// change from here, so pin both: Pi's default provider retry is off, and the
    /// busy copy is not one Pi's session retry would pick up either.
    #[test]
    fn the_busy_failure_is_not_one_pi_retries() {
        assert!(
            pi_coding_agent::settings::RetrySettings::default()
                .provider
                .max_retries
                .is_none(),
            "Pi's default provider retry is on, so one send can cost more than two POSTs"
        );

        let failed = pi_ai::AssistantMessage {
            content: Vec::new(),
            api: "openai-completions".to_string(),
            provider: "confide".to_string(),
            model: "confide".to_string(),
            response_id: None,
            thinking_level: None,
            usage: pi_ai::Usage::default(),
            stop_reason: pi_ai::StopReason::Error,
            error_message: Some(TRANSPORT_RATE_LIMITED.to_string()),
            timestamp: 0,
        };
        assert!(
            !pi_ai::is_retryable_error(&failed),
            "the busy copy matches Pi's retryable pattern, so a copy edit would re-arm Pi's retries"
        );
    }

    #[tokio::test]
    async fn the_retry_waits_for_retry_after() {
        // A slow busy service is waited for, not hammered.
        let post = Arc::new(ScriptedPost::new(vec![
            reply(429, Some("1"), &[b"busy"]),
            reply(200, None, &[b"ok"]),
        ]));
        let transport = CottageTransport::new(post.clone());
        let started = std::time::Instant::now();

        let response = transport
            .post(request(), CancellationToken::new())
            .await
            .expect("the retry answers");

        assert_eq!(response.status, 200);
        assert!(
            started.elapsed() >= Duration::from_secs(1),
            "waited {:?}",
            started.elapsed()
        );
    }

    #[test]
    fn the_retry_waits_for_retry_after_capped_at_five_seconds() {
        let seconds = |value: &'static str| vec![("retry-after".to_string(), value.to_string())];

        // A numeric Retry-After is honoured.
        assert_eq!(retry_after(&seconds("2")), Duration::from_secs(2));
        // A long one is capped, so a busy service cannot stall a turn.
        assert_eq!(retry_after(&seconds("30")), MAX_RETRY_WAIT);
        assert_eq!(MAX_RETRY_WAIT, Duration::from_secs(5));
        // Absent or non-numeric falls back to one second.
        assert_eq!(retry_after(&[]), Duration::from_secs(1));
        assert_eq!(retry_after(&seconds("soon")), Duration::from_secs(1));
        assert_eq!(retry_after(&seconds("-1")), Duration::from_secs(1));
    }

    #[tokio::test]
    async fn a_signed_out_reply_is_never_retried() {
        for status in [401, 403] {
            let post = Arc::new(ScriptedPost::new(vec![reply(status, None, &[b"no"])]));
            let transport = CottageTransport::new(post.clone());

            let response = transport
                .post(request(), CancellationToken::new())
                .await
                .expect("the refusal is handed on");

            assert_eq!(response.status, status);
            assert_eq!(post.calls(), 1, "{status}");
        }
    }

    #[tokio::test]
    async fn every_other_status_is_handed_on_without_a_retry() {
        let post = Arc::new(ScriptedPost::new(vec![reply(502, None, &[b"up"])]));
        let transport = CottageTransport::new(post.clone());

        let response = transport
            .post(request(), CancellationToken::new())
            .await
            .expect("the failure is handed on");

        assert_eq!(response.status, 502);
        assert_eq!(post.calls(), 1);
    }

    #[tokio::test]
    async fn a_cancelled_request_is_never_retried() {
        let post = Arc::new(ScriptedPost::new(vec![
            reply(429, Some("2"), &[b"busy"]),
            reply(200, None, &[b"ok"]),
        ]));
        let transport = CottageTransport::new(post.clone());
        let cancel = CancellationToken::new();
        cancel.cancel();

        let error = transport
            .post(request(), cancel)
            .await
            .err()
            .expect("the cancelled request is refused");

        assert_eq!(error, TRANSPORT_CANCELLED);
        assert_eq!(post.calls(), 1);
    }

    #[tokio::test]
    async fn a_transport_failure_carries_fixed_copy() {
        let transport = CottageTransport::new(Arc::new(FailingPost));
        let error = transport
            .post(
                HttpRequest {
                    url: "https://proxy.test/v1/chat/completions".to_string(),
                    headers: Vec::new(),
                    body: Vec::new(),
                },
                CancellationToken::new(),
            )
            .await
            .err()
            .expect("the failure is returned");
        assert_eq!(error, TRANSPORT_ATTESTATION);
        assert!(!error.contains("proxy.test"));
    }

    #[test]
    fn each_core_protocol_error_has_fixed_copy() {
        assert_eq!(
            transport_copy(&CoreError::Configuration),
            TRANSPORT_CONFIGURATION
        );
        assert_eq!(transport_copy(&CoreError::Network), TRANSPORT_NETWORK);
        assert_eq!(
            transport_copy(&CoreError::Attestation("nonce")),
            TRANSPORT_ATTESTATION
        );
        assert_eq!(transport_copy(&CoreError::Random), TRANSPORT_RANDOM);
        assert_eq!(transport_copy(&CoreError::Cancelled), TRANSPORT_CANCELLED);
        assert_eq!(transport_copy(&CoreError::Framing("aead")), TRANSPORT_BODY);
        assert_eq!(
            transport_copy(&CoreError::Sealed {
                code: "unauthorized".to_string(),
                status: 401
            }),
            TRANSPORT_SIGNED_OUT
        );
        assert_eq!(
            transport_copy(&CoreError::Sealed {
                code: "usage_denied".to_string(),
                status: 402
            }),
            TRANSPORT_USAGE_DENIED
        );
        assert_eq!(
            transport_copy(&CoreError::Sealed {
                code: "usage_sink_unavailable".to_string(),
                status: 503
            }),
            TRANSPORT_RATE_LIMITED
        );
        assert_eq!(
            transport_copy(&CoreError::Sealed {
                code: "entitlement_required".to_string(),
                status: 402
            }),
            TRANSPORT_SIGNED_OUT
        );
        assert_eq!(
            transport_copy(&CoreError::Sealed {
                code: "unknown_auth".to_string(),
                status: 402
            }),
            TRANSPORT_SIGNED_OUT
        );
        assert_eq!(
            transport_copy(&CoreError::Sealed {
                code: "overloaded".to_string(),
                status: 503
            }),
            TRANSPORT_NETWORK
        );
        assert_eq!(
            transport_copy(&CoreError::Sealed {
                code: "replayed".to_string(),
                status: 409
            }),
            TRANSPORT_BODY
        );
        assert_eq!(
            transport_copy(&CoreError::Pin(PinError::Changed)),
            TRANSPORT_PIN_CHANGED
        );
        assert_eq!(
            transport_copy(&CoreError::Pin(PinError::Unreadable)),
            TRANSPORT_PIN_UNREADABLE
        );
        assert_eq!(
            transport_copy(&CoreError::Pin(PinError::Write)),
            TRANSPORT_PIN_UNWRITABLE
        );
        assert_eq!(
            transport_copy(&CoreError::Pin(PinError::InvalidDigest)),
            TRANSPORT_CONFIGURATION
        );
    }

    #[test]
    fn the_proxy_must_be_https_or_loopback_http() {
        assert_eq!(
            validate_proxy_url("https://proxy.example/base").unwrap(),
            "https://proxy.example/base"
        );
        assert_eq!(
            validate_proxy_url("http://127.0.0.1:8080/").unwrap(),
            "http://127.0.0.1:8080/"
        );
        assert_eq!(
            validate_proxy_url("http://localhost:8080").unwrap(),
            "http://localhost:8080/"
        );
        for rejected in [
            "",
            "http://proxy.example/",
            "ftp://proxy.example/",
            "https://user:pass@proxy.example/",
            "https://proxy.example/?q=1",
            "https://proxy.example/#f",
        ] {
            assert_eq!(
                validate_proxy_url(rejected),
                Err(TRANSPORT_CONFIGURATION.to_string()),
                "{rejected}"
            );
        }
    }

    #[test]
    fn release_ignores_runtime_env_and_loopback_http() {
        let resolved = configured_proxy_url_with(
            false,
            || Some("https://runtime.example/".to_string()),
            Some("https://compiled.example/"),
        )
        .expect("compiled fallback is used");
        assert_eq!(resolved, "https://compiled.example/");

        let absent =
            configured_proxy_url_with(false, || Some("https://runtime.example/".to_string()), None);
        assert_eq!(absent, Err(TRANSPORT_CONFIGURATION.to_string()));

        assert_eq!(
            validate_proxy_url_for("http://127.0.0.1:8080/", false),
            Err(TRANSPORT_CONFIGURATION.to_string())
        );
        assert_eq!(
            validate_proxy_url_for("http://127.0.0.1:8080/", true).unwrap(),
            "http://127.0.0.1:8080/"
        );
        assert_eq!(
            validate_proxy_url_for("https://proxy.example/", false).unwrap(),
            "https://proxy.example/"
        );
    }

    #[test]
    fn debug_uses_runtime_env_before_the_build_configuration() {
        let resolved = configured_proxy_url_with(
            true,
            || Some("https://runtime.example/".to_string()),
            Some("https://compiled.example/"),
        )
        .expect("runtime override wins in debug");
        assert_eq!(resolved, "https://runtime.example/");
    }

    #[test]
    fn an_explicit_proxy_wins_over_the_build_configuration() {
        let explicit = resolve_proxy_url(Some("https://explicit.example/".to_string()), || {
            unreachable!("the fallback must not run")
        })
        .expect("the explicit proxy is valid");
        assert_eq!(explicit, "https://explicit.example/");
    }

    #[test]
    fn a_blank_proxy_is_absent_and_falls_back() {
        for blank in ["", "   "] {
            let resolved = resolve_proxy_url(Some(blank.to_string()), || {
                Ok("https://configured.example/".to_string())
            })
            .expect("the fallback is valid");
            assert_eq!(resolved, "https://configured.example/", "{blank:?}");
        }
    }

    #[test]
    fn an_invalid_proxy_is_rejected_without_consulting_the_fallback() {
        let error = resolve_proxy_url(Some("http://public.example/".to_string()), || {
            unreachable!("the fallback must not run")
        })
        .expect_err("a non-loopback http proxy is refused");
        assert_eq!(error, TRANSPORT_CONFIGURATION);

        for raw in ["ftp://proxy.example/", "https://user:pass@proxy.example/"] {
            assert!(
                resolve_proxy_url(Some(raw.to_string()), || {
                    Ok("https://configured.example/".to_string())
                })
                .is_err(),
                "{raw}"
            );
        }
    }

    #[test]
    fn an_absent_proxy_fails_closed_as_not_configured() {
        let not_configured = crate::agent::error::CODE_NOT_CONFIGURED.to_string();

        assert_eq!(
            command_proxy_url(None, || Err(TRANSPORT_CONFIGURATION.to_string())),
            Err(not_configured.clone())
        );
        assert_eq!(
            command_proxy_url(Some("   ".to_string()), || Err(
                TRANSPORT_CONFIGURATION.to_string()
            )),
            Err(not_configured)
        );
        // What the webview sends is enough when the build has no configuration.
        assert_eq!(
            command_proxy_url(Some("https://explicit.example/".to_string()), || Err(
                TRANSPORT_CONFIGURATION.to_string()
            )),
            Ok("https://explicit.example/".to_string())
        );
    }

    #[test]
    fn the_model_is_registered_under_the_sealed_api() {
        struct NoKeys;
        #[async_trait]
        impl ApiKeySource for NoKeys {
            async fn api_key(&self, _provider: &str) -> Option<String> {
                None
            }
        }

        let transport = Arc::new(CottageTransport::new(Arc::new(FailingPost)));
        let (registry, model) = registry_for(
            transport,
            Arc::new(NoKeys),
            "https://proxy.example/",
            &ModelSelection::default(),
        );
        assert_eq!(model.api, CONFIDE_API);
        assert_eq!(model.provider, CONFIDE_PROVIDER);
        assert_eq!(model.id, CONFIDE_MODEL_ID);
        assert_eq!(model.base_url, "https://proxy.example/v1");
        assert_eq!(model.context_window, CONFIDE_CONTEXT_WINDOW);
        assert_eq!(model.max_tokens, CONFIDE_MAX_TOKENS);
        assert!(registry.find(CONFIDE_PROVIDER, CONFIDE_MODEL_ID).is_some());
    }

    /// The body Pi builds for one selection at one level.
    fn body_for(selection: &ModelSelection, level: ThinkingLevel) -> serde_json::Value {
        let transport = Arc::new(CottageTransport::new(Arc::new(FailingPost)));
        let (_registry, model) = registry_for(
            transport,
            Arc::new(StaticKeys),
            "https://proxy.example/",
            selection,
        );
        let options = pi_ai::StreamOptions {
            reasoning: (level != ThinkingLevel::Off).then_some(level),
            ..pi_ai::StreamOptions::default()
        };
        pi_ai::openai::build_request_body(&model, &pi_ai::Context::default(), &options)
            .expect("the body builds")
    }

    /// The body Pi builds for the level a session keeps. A session always names
    /// its level, Off included, so this is the shape a real turn sends.
    fn session_body_for(selection: &ModelSelection, level: ThinkingLevel) -> serde_json::Value {
        let transport = Arc::new(CottageTransport::new(Arc::new(FailingPost)));
        let (_registry, model) = registry_for(
            transport,
            Arc::new(StaticKeys),
            "https://proxy.example/",
            selection,
        );
        let options = pi_ai::StreamOptions {
            reasoning: Some(level),
            ..pi_ai::StreamOptions::default()
        };
        pi_ai::openai::build_request_body(&model, &pi_ai::Context::default(), &options)
            .expect("the body builds")
    }

    struct StaticKeys;
    #[async_trait]
    impl ApiKeySource for StaticKeys {
        async fn api_key(&self, _provider: &str) -> Option<String> {
            Some("test-token".to_string())
        }
    }

    fn advertised() -> ModelSelection {
        ModelSelection {
            id: "glm-5-3".to_string(),
            efforts: vec!["high".to_string(), "medium".to_string(), "low".to_string()],
            reasoning: true,
            image_input: false,
        }
    }

    #[test]
    fn a_selection_names_the_body_and_sends_no_routing_header() {
        let transport = Arc::new(CottageTransport::new(Arc::new(FailingPost)));
        let keys = Arc::new(StaticKeys);
        let (_, model) = registry_for(transport, keys, "https://proxy.example/", &advertised());

        assert_eq!(model.id, "glm-5-3");
        assert!(
            model
                .headers
                .keys()
                .all(|name| !name.eq_ignore_ascii_case(&legacy_model_header())),
            "the body model is the only model selector"
        );
        assert!(model.headers.is_empty());
        // The id travels in the body, and the effort is the one advertised.
        let body = body_for(&advertised(), ThinkingLevel::Low);
        assert_eq!(body["model"], "glm-5-3");
        assert_eq!(body["reasoning_effort"], "low");
    }

    #[test]
    fn only_an_advertised_effort_is_sent() {
        // Minimal is not advertised by this catalog entry, so the level clamps
        // up to the nearest one that is.
        assert_eq!(
            body_for(&advertised(), ThinkingLevel::Minimal)["reasoning_effort"],
            "low"
        );
        // A model with no advertised tiers and no reasoning control carries no
        // effort at all, whatever the caller asked for.
        let plain = ModelSelection {
            id: "plain-model".to_string(),
            efforts: Vec::new(),
            reasoning: false,
            image_input: false,
        };
        assert!(body_for(&plain, ThinkingLevel::High)
            .get("reasoning_effort")
            .is_none());
    }

    #[test]
    fn an_image_input_selection_marks_the_model_as_accepting_images() {
        let plain = advertised();
        let vision = ModelSelection {
            image_input: true,
            ..advertised()
        };
        let (_, plain_model) = registry_for(
            Arc::new(CottageTransport::new(Arc::new(FailingPost))),
            Arc::new(StaticKeys),
            "https://proxy.example/",
            &plain,
        );
        let (_, vision_model) = registry_for(
            Arc::new(CottageTransport::new(Arc::new(FailingPost))),
            Arc::new(StaticKeys),
            "https://proxy.example/",
            &vision,
        );
        assert!(!plain_model.supports_images());
        assert!(vision_model.supports_images());
    }

    #[test]
    fn a_reasoning_entry_with_no_tiers_hears_off_as_none_and_auto_as_low() {
        // The catalog says this entry reasons but names no tiers, so its effort
        // is the switch: Off is `none`, and the lowest tier Auto asks for is
        // what turns it on.
        let tierless = ModelSelection {
            id: "tierless-model".to_string(),
            efforts: Vec::new(),
            reasoning: true,
            image_input: false,
        };
        assert_eq!(
            session_body_for(&tierless, ThinkingLevel::Off)["reasoning_effort"],
            "none"
        );
        assert_eq!(
            session_body_for(&tierless, ThinkingLevel::Low)["reasoning_effort"],
            "low"
        );
        // A level the entry does not name is clamped to the one it does, never
        // sent as itself.
        assert_eq!(
            session_body_for(&tierless, ThinkingLevel::Max)["reasoning_effort"],
            "low"
        );
    }

    #[test]
    fn no_model_supplied_is_the_documented_default() {
        let transport = Arc::new(CottageTransport::new(Arc::new(FailingPost)));
        let keys = Arc::new(StaticKeys);
        let (_, model) = registry_for(
            transport,
            keys,
            "https://proxy.example/",
            &ModelSelection::default(),
        );
        assert_eq!(model.id, CONFIDE_MODEL_ID);
        assert_eq!(
            parser_selection(None, None),
            ModelSelection {
                id: CONFIDE_MODEL_ID.to_string(),
                efforts: Vec::new(),
                reasoning: false,
                image_input: false
            }
        );
        assert!(!model.reasoning);
        assert!(body_for(&ModelSelection::default(), ThinkingLevel::Low)
            .get("reasoning_effort")
            .is_none());
    }

    /// [`parse_model_selection`] with the arguments a start carries.
    fn parser_selection(id: Option<&str>, efforts: Option<&[&str]>) -> ModelSelection {
        parse_model_selection(
            id.map(str::to_string),
            efforts.map(|list| list.iter().map(|effort| effort.to_string()).collect()),
            false,
            false,
        )
        .expect("the selection is valid")
    }

    #[test]
    fn an_unusable_model_id_or_effort_name_is_refused() {
        let refused = crate::agent::error::CODE_INVALID_INPUT.to_string();
        for id in ["two words", "tab\there", "line\nbreak"] {
            assert_eq!(
                parse_model_selection(Some(id.to_string()), None, false, false),
                Err(refused.clone()),
                "{id:?}"
            );
        }
        for effort in ["ultra", "HIGH", "none"] {
            assert_eq!(
                parse_model_selection(None, Some(vec![effort.to_string()]), false, false),
                Err(refused.clone()),
                "{effort:?}"
            );
        }
        // `none` is the Off spelling, not an advertised tier.
        assert_eq!(parse_thinking_level(Some("none")), Ok(ThinkingLevel::Off));
        assert_eq!(
            parse_thinking_level(None),
            Ok(ThinkingLevel::Low),
            "an absent effort asks for the lowest safe tier"
        );
        assert_eq!(parse_thinking_level(Some("ultra")), Err(refused));
    }

    #[test]
    fn an_effort_names_a_reasoning_entry_with_no_tiers() {
        // A caller that sends an effort at all is describing a reasoning entry,
        // even when the entry publishes no tier names.
        let tierless = parse_model_selection(Some("tierless-model".to_string()), None, true, false)
            .expect("the selection is valid");
        assert!(tierless.reasoning);
        assert!(tierless.efforts.is_empty());
        let vision = parse_model_selection(Some("vision-model".to_string()), None, false, true)
            .expect("the selection is valid");
        assert!(vision.image_input);

        // The tiers already say it, so a caller that names one needs no flag.
        let tiered = parse_model_selection(
            Some("glm-5-3".to_string()),
            Some(vec!["low".to_string()]),
            false,
            false,
        )
        .expect("the selection is valid");
        assert!(tiered.reasoning);
    }

    fn legacy_model_header() -> String {
        ["x-tinfoil", "model"].join("-")
    }

    fn legacy_enclave_header() -> String {
        ["x-tinfoil", "enclave", "url"].join("-")
    }

    fn measurement(digest: &str) -> Measurement {
        Measurement {
            mode: "dev",
            label: "dev-measurement-v1".to_string(),
            digest: digest.to_string(),
        }
    }

    #[test]
    fn constructing_the_digest_guard_never_writes_the_synthetic_core_pin() {
        let dir = tempfile::tempdir().unwrap();
        let pins = Arc::new(TrustPins::new(dir.path().join("pins.json")));
        let _guard = DigestGuard::new(pins.clone(), "https://proxy.example");
        assert!(pins
            .record_for(crate::agent::trust::CORE_PIN_HOST)
            .unwrap()
            .is_none());
    }

    #[test]
    fn unrelated_router_pins_are_preserved_beside_release_floors() {
        let dir = tempfile::tempdir().unwrap();
        let pins = Arc::new(TrustPins::new(dir.path().join("pins.json")));
        let legacy = "a".repeat(64);
        pins.seed("https://proxy.example", "accepted.example", &legacy)
            .expect("the webview seeds a legacy router pin");
        assert!(pins
            .record_for(crate::agent::trust::CORE_PIN_HOST)
            .unwrap()
            .is_none());
        assert_eq!(
            pins.record_for("accepted.example")
                .unwrap()
                .map(|record| record.digest),
            Some(legacy)
        );
    }

    #[test]
    fn seeding_does_not_create_or_change_the_core_pin() {
        let dir = tempfile::tempdir().unwrap();
        let pins = Arc::new(TrustPins::new(dir.path().join("pins.json")));
        pins.seed("https://proxy.example", "proxy.example", &"a".repeat(64))
            .unwrap();
        assert_eq!(
            pins.record_for("proxy.example")
                .unwrap()
                .map(|record| record.digest),
            Some("a".repeat(64))
        );
        assert!(pins
            .record_for(crate::agent::trust::CORE_PIN_HOST)
            .unwrap()
            .is_none());
    }

    #[test]
    fn ipv6_seeds_do_not_write_the_core_pin() {
        for (origin, host) in [
            ("http://[::1]", "[::1]"),
            ("http://[::1]:8080", "[::1]:8080"),
        ] {
            let dir = tempfile::tempdir().unwrap();
            let pins = Arc::new(TrustPins::new(dir.path().join("pins.json")));
            pins.seed(origin, host, &"a".repeat(64)).unwrap();
            assert!(pins
                .record_for(crate::agent::trust::CORE_PIN_HOST)
                .unwrap()
                .is_none());
        }
    }

    #[test]
    fn a_seeded_pin_binds_the_host_the_digest_and_the_proxy() {
        let dir = tempfile::tempdir().unwrap();
        let pins = TrustPins::new(dir.path().join("pins.json"));
        let digest = "a".repeat(64);

        // The webview carries its proxy and seeds what the chat accepted.
        let proxy_url = command_proxy_url(Some("https://proxy.example/".to_string()), || {
            unreachable!("the explicit proxy must be used")
        })
        .expect("the webview proxy is valid");
        let origin = proxy_origin(&proxy_url).expect("the proxy has an origin");
        pins.seed(&origin, "accepted.example", &digest)
            .expect("the accepted host is seeded");

        pins.check(&origin, "accepted.example", &digest)
            .expect("the seeded host and digest pass");
        // A non-empty set refuses a host it never accepted.
        assert_eq!(
            pins.check(&origin, "other.example", &digest),
            Err(PinError::Unreadable)
        );
        // The same host through another proxy is a change of trust.
        assert_eq!(
            pins.check("https://other.example", "accepted.example", &digest),
            Err(PinError::Changed)
        );
        // Nor may a seed move an accepted host to another proxy.
        assert_eq!(
            pins.seed("https://other.example", "accepted.example", &digest),
            Err(PinError::Changed)
        );
    }

    #[test]
    fn the_proxy_origin_is_scheme_host_and_port() {
        assert_eq!(
            proxy_origin("https://proxy.example/some/path/").unwrap(),
            "https://proxy.example"
        );
        assert_eq!(
            proxy_origin("https://proxy.example:8443/").unwrap(),
            "https://proxy.example:8443"
        );
        assert_eq!(
            proxy_origin("http://127.0.0.1:8080/").unwrap(),
            "http://127.0.0.1:8080"
        );
        assert_eq!(
            proxy_origin("not a url"),
            Err(TRANSPORT_CONFIGURATION.to_string())
        );
    }

    fn mock_post(core: Arc<crate::core_proxy::test_support::MockCore>) -> SealedPost {
        let dir = tempfile::tempdir().unwrap();
        // Keep the store alive for the test process: the guard owns the path.
        let path = dir.keep().join("pins.json");
        let pins = Arc::new(TrustPins::new(path));
        pins.import_legacy_pins("https://proxy.example", &[])
            .unwrap();
        pins.mark_legacy_import_complete("https://proxy.example")
            .unwrap();
        let verifier = crate::core_proxy::test_support::dev_verifier();
        SealedPost::with_mock_core(
            "https://proxy.example".to_string(),
            "https://proxy.example".to_string(),
            pins,
            core,
            verifier,
        )
    }

    #[tokio::test]
    async fn a_request_without_an_authorization_header_is_signed_out() {
        let core = Arc::new(crate::core_proxy::test_support::MockCore::new());
        let post = mock_post(core.clone());
        let error = post
            .post(
                "https://proxy.example/v1/chat/completions".to_string(),
                Vec::new(),
                b"{}".to_vec(),
                CancellationToken::new(),
            )
            .await
            .err()
            .expect("the request is refused");
        assert_eq!(error, TRANSPORT_SIGNED_OUT);
        assert_eq!(
            core.attestations(),
            0,
            "a signed-out request never contacts the proxy"
        );
    }

    #[tokio::test]
    async fn sealed_chat_streams_sse_and_preserves_usage_headers() {
        let core = Arc::new(crate::core_proxy::test_support::MockCore::new());
        core.script_head_and_body(
            200,
            vec![
                ("content-type", "text/event-stream"),
                ("x-tinfoil-usage-metrics", "prompt_tokens=3"),
            ],
            vec![
                b"data: {\"x\":1}\n\n".to_vec(),
                b"data: [DONE]\n\n".to_vec(),
            ],
        );
        let post = mock_post(core.clone());
        let reply = post
            .post(
                "https://proxy.example/v1/chat/completions".to_string(),
                vec![
                    ("authorization".to_string(), "Bearer token.abc".to_string()),
                    (legacy_model_header(), "ignored".to_string()),
                ],
                b"{\"model\":\"glm-5-3\"}".to_vec(),
                CancellationToken::new(),
            )
            .await
            .expect("sealed reply");
        assert_eq!(reply.status, 200);
        assert_eq!(
            reply.headers,
            vec![
                ("content-type".to_string(), "text/event-stream".to_string()),
                (
                    "x-tinfoil-usage-metrics".to_string(),
                    "prompt_tokens=3".to_string()
                )
            ]
        );
        assert_eq!(
            read_body(reply.body).await,
            b"data: {\"x\":1}\n\ndata: [DONE]\n\n"
        );
        let calls = core.calls();
        assert_eq!(calls.len(), 1);
        assert_eq!(calls[0].path, "/v1/chat/completions");
        assert_eq!(calls[0].route, "chat");
        assert_eq!(calls[0].token, "token.abc");
        assert_eq!(calls[0].body, b"{\"model\":\"glm-5-3\"}");
        assert!(calls[0].headers.iter().all(|(name, _)| {
            !name.eq_ignore_ascii_case(&legacy_model_header())
                && !name.eq_ignore_ascii_case(&legacy_enclave_header())
                && !name.eq_ignore_ascii_case("authorization")
        }));
    }

    #[tokio::test]
    async fn sealed_chat_preserves_401_402_and_429_statuses_for_transport_handling() {
        for status in [401u16, 402, 429] {
            let core = Arc::new(crate::core_proxy::test_support::MockCore::new());
            core.script_head_and_body(
                status,
                vec![("content-type", "application/json"), ("retry-after", "0")],
                vec![b"{\"error\":{}}".to_vec()],
            );
            let post = mock_post(core);
            let reply = post
                .post(
                    "https://proxy.example/v1/chat/completions".to_string(),
                    vec![("authorization".to_string(), "Bearer token.abc".to_string())],
                    b"{}".to_vec(),
                    CancellationToken::new(),
                )
                .await
                .expect("status reaches the transport");
            assert_eq!(reply.status, status);
        }
    }

    #[tokio::test]
    async fn sealed_chat_preserves_usage_and_auth_errors_distinctly() {
        for (code, status, expected) in [
            ("usage_denied", 402, TRANSPORT_USAGE_DENIED),
            ("usage_sink_unavailable", 503, TRANSPORT_RATE_LIMITED),
            ("entitlement_required", 402, TRANSPORT_SIGNED_OUT),
            ("unauthorized", 401, TRANSPORT_SIGNED_OUT),
        ] {
            let core = Arc::new(crate::core_proxy::test_support::MockCore::new());
            core.script_sealed_error(code, status);
            let transport = CottageTransport::new(Arc::new(mock_post(core.clone())));
            let error = transport
                .post(request(), CancellationToken::new())
                .await
                .err()
                .expect("sealed error reaches the chat transport");
            assert_eq!(error, expected, "{code}");
            assert_eq!(core.calls().len(), 1, "{code}");
        }
    }

    #[tokio::test]
    async fn sealed_chat_429_is_retried_once_and_two_429s_stay_bounded() {
        let core = Arc::new(crate::core_proxy::test_support::MockCore::new());
        core.script_head_and_body(429, vec![("retry-after", "0")], Vec::new());
        let post = mock_post(core.clone());
        let transport = CottageTransport::new(Arc::new(post));
        let response = transport
            .post(request(), CancellationToken::new())
            .await
            .expect("the retry answers");
        assert_eq!(response.status, 200);
        assert_eq!(core.calls().len(), 2);
        assert_eq!(core.attestations(), 2);

        let core = Arc::new(crate::core_proxy::test_support::MockCore::new());
        core.script_twice_429();
        let post = mock_post(core.clone());
        let transport = CottageTransport::new(Arc::new(post));
        let error = transport
            .post(request(), CancellationToken::new())
            .await
            .err()
            .expect("two refusals fail as busy");
        assert_eq!(error, TRANSPORT_RATE_LIMITED);
        assert_eq!(core.calls().len(), 2);
    }
}
