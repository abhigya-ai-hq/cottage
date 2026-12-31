//! OAuth 2.1 authorization code flow with PKCE (RFC 7636, RFC 7591, RFC 8252).
//!
//! This module is protocol only. It builds the authorization URL, exchanges the
//! returned code, and refreshes tokens; it never launches a browser and never
//! logs a grant. The registration strategy for a connector is
//! [`super::types::Registration`]; this module reuses it rather than defining a
//! second type.
//!
//! Every request goes through [`HttpClient`] so tests run without a network.

use std::future::Future;
use std::pin::Pin;
use std::time::Duration;

use base64::Engine;
use serde::Deserialize;
use sha2::{Digest, Sha256};

use super::types::ConnectorError;
use super::vault::{ToolCacheState, VaultEntry};

/// Length of a generated verifier, inside the 43-128 character range.
const VERIFIER_LEN: usize = 64;
/// Characters allowed in a verifier: the RFC 3986 unreserved set.
const VERIFIER_ALPHABET: &[u8] =
    b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-._~";
/// Request timeout for one token or registration call.
const REQUEST_TIMEOUT: Duration = Duration::from_secs(20);
/// User agent sent with every provider request.
const USER_AGENT: &str = "Cottage";
/// Longest provider message kept in an error.
const MAX_ERROR_MESSAGE: usize = 200;
/// Content type for the token and registration requests.
const FORM_CONTENT_TYPE: &str = "application/x-www-form-urlencoded";

/// A PKCE verifier and the S256 challenge derived from it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PkcePair {
    /// Secret held on the device until the code is exchanged.
    pub verifier: String,
    /// Value sent to the authorization endpoint.
    pub challenge: String,
}

impl PkcePair {
    /// Generates a random verifier and its S256 challenge.
    pub fn generate() -> PkcePair {
        use rand::Rng;

        let mut rng = rand::thread_rng();
        let verifier: String = (0..VERIFIER_LEN)
            .map(|_| {
                let index = rng.gen_range(0..VERIFIER_ALPHABET.len());
                VERIFIER_ALPHABET[index] as char
            })
            .collect();

        Self {
            challenge: challenge_for(&verifier),
            verifier,
        }
    }
}

/// Base64url-encoded SHA-256 of the verifier, without padding.
fn challenge_for(verifier: &str) -> String {
    let digest = Sha256::digest(verifier.as_bytes());
    base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(digest)
}

/// How a provider expects client credentials on a token request.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum ClientAuth {
    /// `client_id`, plus `client_secret` when configured, in the form body.
    #[default]
    Post,
    /// HTTP Basic header; no client secret in the form body.
    Basic,
}

/// Shape of a provider's token response.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum TokenFormat {
    /// Standard OAuth JSON with a top-level `access_token`.
    #[default]
    Standard,
    /// Slack's `ok`-tagged JSON, whose scopes may be comma-separated.
    Slack,
}

/// Everything needed to run one authorization flow.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AuthConfig {
    /// Authorization endpoint the browser opens.
    pub authorize_url: String,
    /// Token endpoint for the code exchange.
    pub token_url: String,
    /// Refresh endpoint, when it differs from the token endpoint.
    pub refresh_url: Option<String>,
    /// Registration endpoint, when the client registers itself.
    pub registration_url: Option<String>,
    /// Client identifier issued to this app.
    pub client_id: String,
    /// Installed-app client secret, when the token endpoint requires one.
    ///
    /// Google's desktop clients publish this value with the app; it is not a
    /// user credential and never leaves the device except in a token request.
    pub client_secret: Option<String>,
    /// Redirect target registered with the client.
    pub redirect_uri: String,
    /// Scopes requested from the provider.
    pub scopes: Vec<String>,
    /// Authorization parameter carrying the scopes.
    pub scope_param: String,
    /// Character used between scopes on the authorization URL.
    pub scope_separator: char,
    /// How client credentials are sent to the token endpoint.
    pub client_auth: ClientAuth,
    /// Shape of the token response.
    pub token_format: TokenFormat,
    /// RFC 8707 resource indicator, when the provider binds tokens to one.
    pub resource: Option<String>,
    /// Provider-specific parameters appended to the authorization URL.
    pub extra_params: Vec<(String, String)>,
}

impl Default for AuthConfig {
    fn default() -> Self {
        Self {
            authorize_url: String::new(),
            token_url: String::new(),
            refresh_url: None,
            registration_url: None,
            client_id: String::new(),
            client_secret: None,
            redirect_uri: String::new(),
            scopes: Vec::new(),
            scope_param: "scope".to_string(),
            scope_separator: ' ',
            client_auth: ClientAuth::Post,
            token_format: TokenFormat::Standard,
            resource: None,
            extra_params: Vec::new(),
        }
    }
}

/// Builds the authorization URL for one attempt.
///
/// Required parameters are written once; `extra_params` follow them in order.
pub fn authorize_url(cfg: &AuthConfig, state: &str, pkce: &PkcePair) -> String {
    let scope_param = if cfg.scope_param.is_empty() {
        "scope"
    } else {
        cfg.scope_param.as_str()
    };
    let scope_separator = if cfg.scope_separator == '\0' {
        ' '
    } else {
        cfg.scope_separator
    };
    let mut parameters = vec![
        ("response_type", "code".to_string()),
        ("client_id", cfg.client_id.clone()),
        ("redirect_uri", cfg.redirect_uri.clone()),
        (scope_param, cfg.scopes.join(&scope_separator.to_string())),
        ("state", state.to_string()),
        ("code_challenge", pkce.challenge.clone()),
        ("code_challenge_method", "S256".to_string()),
    ];
    if let Some(resource) = &cfg.resource {
        parameters.push(("resource", resource.clone()));
    }
    for (name, value) in &cfg.extra_params {
        parameters.push((name.as_str(), value.clone()));
    }

    let query = parameters
        .iter()
        .map(|(name, value)| format!("{}={}", encode_component(name), encode_component(value)))
        .collect::<Vec<_>>()
        .join("&");

    let separator = if cfg.authorize_url.contains('?') {
        '&'
    } else {
        '?'
    };
    format!("{}{separator}{query}", cfg.authorize_url)
}

/// Percent-encodes one query component, leaving the unreserved set intact.
fn encode_component(value: &str) -> String {
    let mut encoded = String::with_capacity(value.len());
    for byte in value.bytes() {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'.' | b'_' | b'~' => {
                encoded.push(byte as char);
            }
            _ => encoded.push_str(&format!("%{byte:02X}")),
        }
    }
    encoded
}

/// Checks the callback state against the value sent with the request.
///
/// The comparison does not short-circuit, so a mismatch of the same length takes
/// the same work regardless of where the first differing byte is.
pub fn validate_callback(expected_state: &str, returned_state: &str) -> Result<(), ConnectorError> {
    if expected_state.is_empty() {
        return Err(ConnectorError::AuthRequired);
    }
    if !constant_time_eq(expected_state.as_bytes(), returned_state.as_bytes()) {
        return Err(ConnectorError::AuthRequired);
    }
    Ok(())
}

/// Comparable-in-time byte equality for equal-length inputs.
pub(super) fn constant_time_eq(left: &[u8], right: &[u8]) -> bool {
    if left.len() != right.len() {
        return false;
    }
    let difference = left
        .iter()
        .zip(right.iter())
        .fold(0u8, |difference, (left, right)| difference | (left ^ right));
    difference == 0
}

/// Future returned by an [`HttpClient`] call: status and body.
pub type HttpResponse<'a> =
    Pin<Box<dyn Future<Output = Result<(u16, String), ConnectorError>> + Send + 'a>>;

/// Minimal HTTP client the flow needs.
///
/// Both methods return the status and the raw body, so the caller decides how a
/// provider response is parsed.
pub trait HttpClient {
    /// Sends a form-encoded POST.
    fn post_form<'a>(&'a self, url: &'a str, form: &'a [(String, String)]) -> HttpResponse<'a>;

    /// Sends a form-encoded POST with HTTP Basic client authentication.
    fn post_form_basic<'a>(
        &'a self,
        url: &'a str,
        client_id: &'a str,
        client_secret: &'a str,
        form: &'a [(String, String)],
    ) -> HttpResponse<'a>;

    /// Sends a JSON POST.
    fn post_json<'a>(&'a self, url: &'a str, body: serde_json::Value) -> HttpResponse<'a>;
}

/// HTTP client backed by `reqwest`.
pub struct ReqwestClient {
    client: reqwest::Client,
}

impl ReqwestClient {
    /// Builds a client with the fixed user agent and timeout.
    pub fn new() -> Result<Self, ConnectorError> {
        let client = super::tls::configure_connector_tls(
            reqwest::Client::builder()
                .user_agent(USER_AGENT)
                .timeout(REQUEST_TIMEOUT),
        )
        .map_err(ConnectorError::Transport)?
        .build()
        .map_err(|error| ConnectorError::Transport(error.to_string()))?;
        Ok(Self { client })
    }
}

fn encode_form(form: &[(String, String)]) -> String {
    form.iter()
        .map(|(name, value)| format!("{}={}", encode_component(name), encode_component(value)))
        .collect::<Vec<_>>()
        .join("&")
}

impl HttpClient for ReqwestClient {
    fn post_form<'a>(&'a self, url: &'a str, form: &'a [(String, String)]) -> HttpResponse<'a> {
        let body = encode_form(form);
        Box::pin(async move {
            let response = self
                .client
                .post(url)
                .header(reqwest::header::CONTENT_TYPE, FORM_CONTENT_TYPE)
                .body(body)
                .send()
                .await
                .map_err(|error| ConnectorError::Transport(error.to_string()))?;
            read_response(response).await
        })
    }

    fn post_form_basic<'a>(
        &'a self,
        url: &'a str,
        client_id: &'a str,
        client_secret: &'a str,
        form: &'a [(String, String)],
    ) -> HttpResponse<'a> {
        let body = encode_form(form);
        Box::pin(async move {
            let response = self
                .client
                .post(url)
                .header(reqwest::header::CONTENT_TYPE, FORM_CONTENT_TYPE)
                .basic_auth(client_id, Some(client_secret))
                .body(body)
                .send()
                .await
                .map_err(|error| ConnectorError::Transport(error.to_string()))?;
            read_response(response).await
        })
    }

    fn post_json<'a>(&'a self, url: &'a str, body: serde_json::Value) -> HttpResponse<'a> {
        Box::pin(async move {
            let response = self
                .client
                .post(url)
                .json(&body)
                .send()
                .await
                .map_err(|error| ConnectorError::Transport(error.to_string()))?;
            read_response(response).await
        })
    }
}

async fn read_response(response: reqwest::Response) -> Result<(u16, String), ConnectorError> {
    let status = response.status().as_u16();
    let body = response
        .text()
        .await
        .map_err(|error| ConnectorError::Transport(error.to_string()))?;
    Ok((status, body))
}

/// Registers this client with an authorization server and returns its id.
pub async fn register_client<H: HttpClient>(
    http: &H,
    registration_url: &str,
    redirect_uri: &str,
    scopes: &[String],
    client_name: &str,
) -> Result<String, ConnectorError> {
    let mut body = serde_json::json!({
        "client_name": client_name,
        "redirect_uris": [redirect_uri],
        "grant_types": ["authorization_code", "refresh_token"],
        "response_types": ["code"],
        "token_endpoint_auth_method": "none",
    });
    if !scopes.is_empty() {
        body["scope"] = serde_json::Value::String(scopes.join(" "));
    }

    let (status, response_body) = http.post_json(registration_url, body).await?;
    if !is_success(status) {
        return Err(provider_error(status, &response_body));
    }

    #[derive(Deserialize)]
    struct RegistrationResponse {
        client_id: String,
    }

    let response: RegistrationResponse =
        serde_json::from_str(&response_body).map_err(|_| malformed_response(status))?;
    if response.client_id.is_empty() {
        return Err(malformed_response(status));
    }
    Ok(response.client_id)
}

/// One token response from the provider.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct TokenSet {
    /// Bearer token for provider calls.
    pub access_token: String,
    /// Token used to obtain a new access token.
    pub refresh_token: Option<String>,
    /// Lifetime in seconds, when the provider states one.
    pub expires_in: Option<u64>,
    /// Space-separated scopes the provider granted.
    pub scope: Option<String>,
}

impl TokenSet {
    /// Converts the response into a vault entry.
    ///
    /// A provider that omits the refresh token keeps the previous one: many
    /// servers return it only on the first exchange.
    pub fn to_vault(&self, now_ms: u64, previous_refresh: Option<String>) -> VaultEntry {
        VaultEntry {
            access_token: self.access_token.clone(),
            refresh_token: self.refresh_token.clone().or(previous_refresh),
            expires_at_ms: self
                .expires_in
                .map(|seconds| now_ms.saturating_add(seconds.saturating_mul(1_000))),
            scopes: self
                .scope
                .as_deref()
                .map(|scope| {
                    scope
                        .split_whitespace()
                        .map(str::to_string)
                        .collect::<Vec<_>>()
                })
                .unwrap_or_default(),
            token_url: None,
            client_id: None,
            account_label: None,
            tool_cache: None,
            tool_cache_state: ToolCacheState::Unknown,
        }
    }
}

/// Exchanges an authorization code for tokens.
pub async fn exchange_code<H: HttpClient>(
    http: &H,
    cfg: &AuthConfig,
    code: &str,
    verifier: &str,
) -> Result<TokenSet, ConnectorError> {
    let mut form = vec![
        ("grant_type".to_string(), "authorization_code".to_string()),
        ("code".to_string(), code.to_string()),
        ("redirect_uri".to_string(), cfg.redirect_uri.clone()),
        ("client_id".to_string(), cfg.client_id.clone()),
        ("code_verifier".to_string(), verifier.to_string()),
    ];
    if cfg.client_auth == ClientAuth::Basic {
        form.retain(|(name, _)| name != "client_id");
    }
    request_tokens(
        http,
        cfg,
        with_client_secret(cfg, with_resource(cfg, form)),
        false,
    )
    .await
}

/// Adds the installed-app client secret to one token form, when configured.
fn with_client_secret(cfg: &AuthConfig, mut form: Vec<(String, String)>) -> Vec<(String, String)> {
    if cfg.client_auth == ClientAuth::Post {
        if let Some(secret) = &cfg.client_secret {
            form.push(("client_secret".to_string(), secret.clone()));
        }
    }
    form
}

/// Adds the RFC 8707 resource indicator to one token form.
fn with_resource(cfg: &AuthConfig, mut form: Vec<(String, String)>) -> Vec<(String, String)> {
    if let Some(resource) = &cfg.resource {
        form.push(("resource".to_string(), resource.clone()));
    }
    form
}

/// Obtains a new access token with a refresh token.
pub async fn refresh<H: HttpClient + ?Sized>(
    http: &H,
    cfg: &AuthConfig,
    refresh_token: &str,
) -> Result<TokenSet, ConnectorError> {
    let mut form = vec![
        ("grant_type".to_string(), "refresh_token".to_string()),
        ("refresh_token".to_string(), refresh_token.to_string()),
        ("client_id".to_string(), cfg.client_id.clone()),
    ];
    if cfg.client_auth == ClientAuth::Basic {
        form.retain(|(name, _)| name != "client_id");
    }
    request_tokens(
        http,
        cfg,
        with_client_secret(cfg, with_resource(cfg, form)),
        true,
    )
    .await
}

async fn request_tokens<H: HttpClient + ?Sized>(
    http: &H,
    cfg: &AuthConfig,
    form: Vec<(String, String)>,
    refresh: bool,
) -> Result<TokenSet, ConnectorError> {
    let url = if refresh {
        cfg.refresh_url.as_deref().unwrap_or(&cfg.token_url)
    } else {
        &cfg.token_url
    };
    let (status, body) = match cfg.client_auth {
        ClientAuth::Post => http.post_form(url, &form).await?,
        ClientAuth::Basic => {
            let secret = cfg
                .client_secret
                .as_deref()
                .ok_or(ConnectorError::AuthRequired)?;
            http.post_form_basic(url, &cfg.client_id, secret, &form)
                .await?
        }
    };
    parse_token_response_for(status, &body, cfg.token_format)
}

/// Parses a standard token endpoint response.
#[cfg(test)]
fn parse_token_response(status: u16, body: &str) -> Result<TokenSet, ConnectorError> {
    parse_token_response_for(status, body, TokenFormat::Standard)
}

fn parse_token_response_for(
    status: u16,
    body: &str,
    format: TokenFormat,
) -> Result<TokenSet, ConnectorError> {
    match format {
        TokenFormat::Standard => parse_standard_token_response(status, body),
        TokenFormat::Slack => parse_slack_token_response(status, body),
    }
}

/// Parses a standard token endpoint response.
///
/// `invalid_grant` means the stored grant is gone, so the caller must reconnect;
/// anything else that fails is a provider fault.
fn parse_standard_token_response(status: u16, body: &str) -> Result<TokenSet, ConnectorError> {
    if !is_success(status) {
        let error = serde_json::from_str::<TokenErrorBody>(body).ok();
        let code = error
            .as_ref()
            .and_then(|error| error.error.as_deref())
            .unwrap_or_default();
        if is_expired_error_code(code) {
            return Err(ConnectorError::AuthExpired);
        }
        return Err(provider_error(status, body));
    }

    let response: TokenResponse =
        serde_json::from_str(body).map_err(|_| malformed_response(status))?;
    if response.access_token.is_empty() {
        return Err(malformed_response(status));
    }
    Ok(TokenSet {
        access_token: response.access_token,
        refresh_token: response.refresh_token,
        expires_in: response.expires_in,
        scope: response.scope,
    })
}

/// Parses Slack's `ok`-tagged token response.
///
/// Slack returns HTTP 200 with `{"ok":false,"error":"..."}` for OAuth failures.
/// Only the bounded `error` code is surfaced, never the body. Slack accepts
/// comma-separated scopes, normalized to spaces so vault storage can split on
/// whitespace.
fn parse_slack_token_response(status: u16, body: &str) -> Result<TokenSet, ConnectorError> {
    let value: serde_json::Value = match serde_json::from_str(body) {
        Ok(value) => value,
        Err(_) => {
            if is_success(status) {
                return Err(malformed_response(status));
            }
            return Err(provider_error(status, body));
        }
    };
    let ok = value.get("ok").and_then(serde_json::Value::as_bool);
    if ok == Some(false) || !is_success(status) {
        let code = value
            .get("error")
            .and_then(serde_json::Value::as_str)
            .unwrap_or_default();
        if is_expired_error_code(code) {
            return Err(ConnectorError::AuthExpired);
        }
        let message = if code.is_empty() {
            "token request failed".to_string()
        } else {
            truncate(code, MAX_ERROR_MESSAGE)
        };
        return Err(ConnectorError::Provider { status, message });
    }

    let Some(object) = slack_token_object(&value) else {
        return Err(malformed_response(status));
    };
    let access_token = object
        .get("access_token")
        .and_then(serde_json::Value::as_str)
        .unwrap_or_default();
    if access_token.is_empty() {
        return Err(malformed_response(status));
    }
    let field = |name: &str| object.get(name).or_else(|| value.get(name));
    let refresh_token = field("refresh_token")
        .and_then(serde_json::Value::as_str)
        .map(str::to_string);
    let expires_in = field("expires_in").and_then(serde_json::Value::as_u64);
    let scope = field("scope")
        .and_then(serde_json::Value::as_str)
        .map(normalize_slack_scopes);
    Ok(TokenSet {
        access_token: access_token.to_string(),
        refresh_token,
        expires_in,
        scope,
    })
}

/// Finds the token object in Slack's top-level or nested refresh responses.
fn slack_token_object(value: &serde_json::Value) -> Option<&serde_json::Value> {
    let mut candidates = vec![value];
    if let Some(nested) = value.get("authed_user") {
        candidates.push(nested);
    }
    if let Some(nested) = value.get("data") {
        candidates.push(nested);
    }
    candidates.into_iter().find(|candidate| {
        candidate
            .get("access_token")
            .and_then(serde_json::Value::as_str)
            .is_some_and(|token| !token.is_empty())
    })
}

/// Normalizes comma- or whitespace-separated scopes to one space-separated list.
fn normalize_slack_scopes(scope: &str) -> String {
    scope
        .split(|character: char| character == ',' || character.is_whitespace())
        .filter(|part| !part.is_empty())
        .collect::<Vec<_>>()
        .join(" ")
}

fn is_expired_error_code(code: &str) -> bool {
    code.eq_ignore_ascii_case("invalid_grant") || code.to_ascii_lowercase().contains("expired")
}

#[derive(Deserialize)]
struct TokenResponse {
    access_token: String,
    #[serde(default)]
    refresh_token: Option<String>,
    #[serde(default)]
    expires_in: Option<u64>,
    #[serde(default)]
    scope: Option<String>,
}

#[derive(Deserialize)]
struct TokenErrorBody {
    #[serde(default)]
    error: Option<String>,
    #[serde(default)]
    error_description: Option<String>,
}

fn is_success(status: u16) -> bool {
    (200..300).contains(&status)
}

/// Provider error with a bounded, non-secret message.
///
/// The message comes from `error_description` or `error` only; the response body
/// is never copied in, so a token cannot reach a log through this path.
fn provider_error(status: u16, body: &str) -> ConnectorError {
    let message = serde_json::from_str::<TokenErrorBody>(body)
        .ok()
        .and_then(|error| error.error_description.or(error.error))
        .map(|message| truncate(&message, MAX_ERROR_MESSAGE))
        .filter(|message| !message.is_empty())
        .unwrap_or_else(|| "token request failed".to_string());
    ConnectorError::Provider { status, message }
}

fn malformed_response(status: u16) -> ConnectorError {
    ConnectorError::Provider {
        status,
        message: "malformed provider response".to_string(),
    }
}

/// Shortens a message without splitting a character.
fn truncate(value: &str, limit: usize) -> String {
    if value.len() <= limit {
        return value.to_string();
    }
    let mut end = limit;
    while !value.is_char_boundary(end) {
        end -= 1;
    }
    value[..end].to_string()
}

#[cfg(test)]
mod tests {
    use std::cell::RefCell;

    use super::*;

    /// Canned response, plus the requests it received.
    struct FakeHttp {
        response: Result<(u16, String), ConnectorError>,
        forms: RefCell<Vec<(String, Vec<(String, String)>)>>,
        basic: RefCell<Vec<(String, String, String, Vec<(String, String)>)>>,
        json: RefCell<Vec<(String, serde_json::Value)>>,
    }

    impl FakeHttp {
        fn ok(body: &str) -> Self {
            Self {
                response: Ok((200, body.to_string())),
                forms: RefCell::new(Vec::new()),
                basic: RefCell::new(Vec::new()),
                json: RefCell::new(Vec::new()),
            }
        }

        fn status(status: u16, body: &str) -> Self {
            Self {
                response: Ok((status, body.to_string())),
                forms: RefCell::new(Vec::new()),
                basic: RefCell::new(Vec::new()),
                json: RefCell::new(Vec::new()),
            }
        }
    }

    impl HttpClient for FakeHttp {
        fn post_form<'a>(&'a self, url: &'a str, form: &'a [(String, String)]) -> HttpResponse<'a> {
            self.forms
                .borrow_mut()
                .push((url.to_string(), form.to_vec()));
            let response = self.response.clone();
            Box::pin(async move { response })
        }

        fn post_form_basic<'a>(
            &'a self,
            url: &'a str,
            client_id: &'a str,
            client_secret: &'a str,
            form: &'a [(String, String)],
        ) -> HttpResponse<'a> {
            self.basic.borrow_mut().push((
                url.to_string(),
                client_id.to_string(),
                client_secret.to_string(),
                form.to_vec(),
            ));
            let response = self.response.clone();
            Box::pin(async move { response })
        }

        fn post_json<'a>(&'a self, url: &'a str, body: serde_json::Value) -> HttpResponse<'a> {
            self.json.borrow_mut().push((url.to_string(), body));
            let response = self.response.clone();
            Box::pin(async move { response })
        }
    }

    fn config() -> AuthConfig {
        AuthConfig {
            authorize_url: "https://provider.example/authorize".to_string(),
            token_url: "https://provider.example/token".to_string(),
            registration_url: Some("https://provider.example/register".to_string()),
            client_id: "client-123".to_string(),
            client_secret: None,
            redirect_uri: "http://127.0.0.1:53211/auth/callback".to_string(),
            scopes: vec!["read".to_string(), "files:write".to_string()],
            resource: None,
            extra_params: Vec::new(),
            ..Default::default()
        }
    }

    fn pkce() -> PkcePair {
        PkcePair {
            verifier: "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk".to_string(),
            challenge: "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM".to_string(),
        }
    }

    fn occurrences(haystack: &str, needle: &str) -> usize {
        haystack.matches(needle).count()
    }

    #[test]
    fn pkce_challenge_matches_the_rfc_vector() {
        assert_eq!(
            challenge_for("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk"),
            "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM"
        );
    }

    #[test]
    fn generated_verifier_is_unreserved_and_in_range() {
        let pair = PkcePair::generate();

        assert!(
            (43..=128).contains(&pair.verifier.len()),
            "length {}",
            pair.verifier.len()
        );
        assert!(pair
            .verifier
            .chars()
            .all(|character| character.is_ascii_alphanumeric()
                || matches!(character, '-' | '.' | '_' | '~')));
        assert_eq!(pair.challenge, challenge_for(&pair.verifier));
    }

    #[test]
    fn generated_pairs_differ() {
        assert_ne!(PkcePair::generate().verifier, PkcePair::generate().verifier);
    }

    #[test]
    fn authorize_url_carries_each_required_parameter_once() {
        let url = authorize_url(&config(), "state-value", &pkce());

        for parameter in [
            "response_type=code",
            "client_id=client-123",
            "redirect_uri=http%3A%2F%2F127.0.0.1%3A53211%2Fauth%2Fcallback",
            "scope=read%20files%3Awrite",
            "state=state-value",
            "code_challenge=E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM",
            "code_challenge_method=S256",
        ] {
            assert_eq!(occurrences(&url, parameter), 1, "{url}");
        }
        assert_eq!(occurrences(&url, "response_type="), 1, "{url}");
        assert_eq!(occurrences(&url, "state="), 1, "{url}");
        assert!(
            url.starts_with("https://provider.example/authorize?"),
            "{url}"
        );
    }

    #[test]
    fn authorize_url_appends_extra_parameters() {
        let mut cfg = config();
        cfg.extra_params = vec![("prompt".to_string(), "consent".to_string())];

        let url = authorize_url(&cfg, "state-value", &pkce());
        assert_eq!(occurrences(&url, "prompt=consent"), 1, "{url}");
    }

    #[test]
    fn authorize_url_keeps_an_existing_query() {
        let mut cfg = config();
        cfg.authorize_url = "https://provider.example/authorize?tenant=a".to_string();

        let url = authorize_url(&cfg, "state-value", &pkce());
        assert!(url.contains("?tenant=a&response_type=code"), "{url}");
    }

    #[test]
    fn authorize_url_carries_the_resource_binding() {
        let mut cfg = config();
        cfg.resource = Some("https://gmailmcp.googleapis.com/mcp/v1self".to_string());

        let url = authorize_url(&cfg, "state-value", &pkce());
        assert_eq!(
            occurrences(
                &url,
                "resource=https%3A%2F%2Fgmailmcp.googleapis.com%2Fmcp%2Fv1self"
            ),
            1,
            "{url}"
        );
    }

    #[tokio::test]
    async fn exchange_and_refresh_carry_the_resource_without_a_secret() {
        let http = FakeHttp::ok(r#"{"access_token":"a"}"#);
        let mut cfg = config();
        cfg.resource = Some("https://gmailmcp.googleapis.com/mcp/v1self".to_string());

        exchange_code(&http, &cfg, "code", &pkce().verifier)
            .await
            .expect("exchange failed");
        refresh(&http, &cfg, "refresh")
            .await
            .expect("refresh failed");

        let forms = http.forms.borrow();
        assert_eq!(forms.len(), 2);
        for (_, form) in forms.iter() {
            assert!(form.iter().any(|(name, value)| {
                name == "resource" && value == "https://gmailmcp.googleapis.com/mcp/v1self"
            }));
            assert!(!form.iter().any(|(name, _)| name == "client_secret"));
        }
    }

    #[tokio::test]
    async fn exchange_and_refresh_send_a_configured_client_secret() {
        let http = FakeHttp::ok(r#"{"access_token":"a"}"#);
        let mut cfg = config();
        cfg.client_secret = Some("public-installed-app-secret".to_string());

        exchange_code(&http, &cfg, "code", &pkce().verifier)
            .await
            .expect("exchange failed");
        refresh(&http, &cfg, "refresh")
            .await
            .expect("refresh failed");

        let forms = http.forms.borrow();
        assert_eq!(forms.len(), 2);
        for (_, form) in forms.iter() {
            assert!(form.iter().any(|(name, value)| {
                name == "client_secret" && value == "public-installed-app-secret"
            }));
        }
    }

    #[test]
    fn matching_state_is_accepted() {
        assert_eq!(validate_callback("state-value", "state-value"), Ok(()));
    }

    #[test]
    fn mismatched_state_is_rejected() {
        assert_eq!(
            validate_callback("state-value", "state-valuf"),
            Err(ConnectorError::AuthRequired)
        );
        assert_eq!(
            validate_callback("state-value", "state"),
            Err(ConnectorError::AuthRequired)
        );
    }

    #[test]
    fn empty_expected_state_is_rejected() {
        assert_eq!(validate_callback("", ""), Err(ConnectorError::AuthRequired));
        assert_eq!(
            validate_callback("", "state-value"),
            Err(ConnectorError::AuthRequired)
        );
    }

    #[test]
    fn parses_a_token_response_without_refresh() {
        let set = parse_token_response(200, r#"{"access_token":"a","expires_in":3600}"#)
            .expect("parse failed");

        assert_eq!(set.access_token, "a");
        assert_eq!(set.refresh_token, None);
        assert_eq!(set.expires_in, Some(3600));
        assert_eq!(set.scope, None);
    }

    #[test]
    fn parses_a_token_response_with_refresh_and_scope() {
        let body = r#"{"access_token":"a","refresh_token":"r","expires_in":60,"scope":"read files:write"}"#;
        let set = parse_token_response(200, body).expect("parse failed");

        assert_eq!(set.refresh_token.as_deref(), Some("r"));
        assert_eq!(set.scope.as_deref(), Some("read files:write"));
    }

    #[test]
    fn invalid_grant_means_the_grant_expired() {
        let body = r#"{"error":"invalid_grant","error_description":"code expired"}"#;

        assert_eq!(
            parse_token_response(400, body),
            Err(ConnectorError::AuthExpired)
        );
    }

    #[test]
    fn other_token_errors_are_provider_errors() {
        let body = r#"{"error":"invalid_client","error_description":"unknown client"}"#;

        assert_eq!(
            parse_token_response(401, body),
            Err(ConnectorError::Provider {
                status: 401,
                message: "unknown client".to_string(),
            })
        );
    }

    #[test]
    fn provider_errors_never_echo_a_body_without_a_known_field() {
        let error = provider_error(500, r#"{"access_token":"secret-value"}"#);

        assert_eq!(
            error,
            ConnectorError::Provider {
                status: 500,
                message: "token request failed".to_string(),
            }
        );
        assert!(!error.to_string().contains("secret-value"));
    }

    #[test]
    fn to_vault_converts_expiry_and_scopes() {
        let set = TokenSet {
            access_token: "a".to_string(),
            refresh_token: Some("r".to_string()),
            expires_in: Some(60),
            scope: Some("read files:write".to_string()),
        };

        let entry = set.to_vault(1_000, Some("old".to_string()));
        assert_eq!(entry.access_token, "a");
        assert_eq!(entry.refresh_token.as_deref(), Some("r"));
        assert_eq!(entry.expires_at_ms, Some(61_000));
        assert_eq!(
            entry.scopes,
            vec!["read".to_string(), "files:write".to_string()]
        );
    }

    #[test]
    fn to_vault_keeps_the_previous_refresh_token() {
        let set = TokenSet {
            access_token: "a".to_string(),
            refresh_token: None,
            expires_in: None,
            scope: None,
        };

        let entry = set.to_vault(1_000, Some("old".to_string()));
        assert_eq!(entry.refresh_token.as_deref(), Some("old"));
        assert_eq!(entry.expires_at_ms, None);
        assert!(entry.scopes.is_empty());
    }

    #[tokio::test]
    async fn exchange_code_posts_the_verifier() {
        let http = FakeHttp::ok(r#"{"access_token":"a","refresh_token":"r"}"#);
        let set = exchange_code(&http, &config(), "code-value", "verifier-value")
            .await
            .expect("exchange failed");

        assert_eq!(set.access_token, "a");
        let forms = http.forms.borrow();
        let (url, form) = forms.first().expect("no request");
        assert_eq!(url, "https://provider.example/token");
        assert!(form.contains(&("grant_type".to_string(), "authorization_code".to_string())));
        assert!(form.contains(&("code".to_string(), "code-value".to_string())));
        assert!(form.contains(&("code_verifier".to_string(), "verifier-value".to_string())));
        assert!(form.contains(&("client_id".to_string(), "client-123".to_string())));
        assert!(form.contains(&(
            "redirect_uri".to_string(),
            "http://127.0.0.1:53211/auth/callback".to_string()
        )));
    }

    #[tokio::test]
    async fn exchange_code_reports_an_expired_grant() {
        let http = FakeHttp::status(400, r#"{"error":"invalid_grant"}"#);
        let result = exchange_code(&http, &config(), "code-value", "verifier-value").await;

        assert_eq!(result, Err(ConnectorError::AuthExpired));
    }

    #[tokio::test]
    async fn refresh_posts_the_refresh_token() {
        let http = FakeHttp::ok(r#"{"access_token":"b"}"#);
        let set = refresh(&http, &config(), "refresh-value")
            .await
            .expect("refresh failed");

        assert_eq!(set.access_token, "b");
        let forms = http.forms.borrow();
        let (_, form) = forms.first().expect("no request");
        assert!(form.contains(&("grant_type".to_string(), "refresh_token".to_string())));
        assert!(form.contains(&("refresh_token".to_string(), "refresh-value".to_string())));
    }

    #[tokio::test]
    async fn refresh_reports_an_expired_grant() {
        let http = FakeHttp::status(400, r#"{"error":"invalid_grant"}"#);
        let result = refresh(&http, &config(), "refresh-value").await;

        assert_eq!(result, Err(ConnectorError::AuthExpired));
    }

    #[tokio::test]
    async fn register_client_posts_the_rfc_7591_body() {
        let http = FakeHttp::ok(r#"{"client_id":"new-client"}"#);
        let client_id = register_client(
            &http,
            "https://provider.example/register",
            "http://127.0.0.1:53211/auth/callback",
            &["read".to_string()],
            "Cottage",
        )
        .await
        .expect("registration failed");

        assert_eq!(client_id, "new-client");
        let json = http.json.borrow();
        let (url, body) = json.first().expect("no request");
        assert_eq!(url, "https://provider.example/register");
        assert_eq!(body["client_name"], serde_json::json!("Cottage"));
        assert_eq!(
            body["redirect_uris"],
            serde_json::json!(["http://127.0.0.1:53211/auth/callback"])
        );
        assert_eq!(
            body["grant_types"],
            serde_json::json!(["authorization_code", "refresh_token"])
        );
        assert_eq!(body["response_types"], serde_json::json!(["code"]));
        assert_eq!(
            body["token_endpoint_auth_method"],
            serde_json::json!("none")
        );
        assert_eq!(body["scope"], serde_json::json!("read"));
    }

    #[tokio::test]
    async fn register_client_reports_a_rejected_body() {
        let http = FakeHttp::status(400, r#"{"error":"invalid_redirect_uri"}"#);
        let result = register_client(
            &http,
            "https://provider.example/register",
            "http://127.0.0.1:53211/auth/callback",
            &[],
            "Cottage",
        )
        .await;

        assert_eq!(
            result,
            Err(ConnectorError::Provider {
                status: 400,
                message: "invalid_redirect_uri".to_string(),
            })
        );
    }

    #[tokio::test]
    async fn register_client_requires_a_client_id() {
        let http = FakeHttp::ok(r#"{"client_id":""}"#);
        let result =
            register_client(&http, "https://provider.example/register", "r", &[], "c").await;

        assert!(matches!(result, Err(ConnectorError::Provider { .. })));
    }

    #[test]
    fn slack_authorize_sends_only_user_scopes_comma_separated() {
        let mut cfg = config();
        cfg.scope_param = "user_scope".to_string();
        cfg.scope_separator = ',';
        cfg.scopes = vec!["channels:read".to_string(), "chat:write".to_string()];

        let url = authorize_url(&cfg, "state-value", &pkce());
        let parsed = reqwest::Url::parse(&url).expect("authorize url");
        let pairs: Vec<(String, String)> = parsed
            .query_pairs()
            .map(|(key, value)| (key.into_owned(), value.into_owned()))
            .collect();
        assert!(pairs.contains(&(
            "user_scope".to_string(),
            "channels:read,chat:write".to_string()
        )));
        assert!(!pairs.iter().any(|(key, _)| key == "scope"), "{url}");
        assert_eq!(occurrences(&url, "user_scope="), 1, "{url}");
    }

    #[tokio::test]
    async fn refresh_uses_the_separate_refresh_url() {
        let http = FakeHttp::ok(r#"{"access_token":"a"}"#);
        let mut cfg = config();
        cfg.refresh_url = Some("https://provider.example/refresh".to_string());

        refresh(&http, &cfg, "refresh")
            .await
            .expect("refresh failed");
        let forms = http.forms.borrow();
        assert_eq!(forms[0].0, "https://provider.example/refresh");
    }

    #[tokio::test]
    async fn basic_auth_omits_client_credentials_from_the_form() {
        let http = FakeHttp::ok(r#"{"access_token":"a","refresh_token":"r"}"#);
        let mut cfg = config();
        cfg.client_auth = ClientAuth::Basic;
        cfg.client_secret = Some("zoom-secret".to_string());

        exchange_code(&http, &cfg, "code", &pkce().verifier)
            .await
            .expect("exchange failed");
        refresh(&http, &cfg, "refresh")
            .await
            .expect("refresh failed");

        assert!(http.forms.borrow().is_empty());
        let basic = http.basic.borrow();
        assert_eq!(basic.len(), 2);
        for (url, client_id, client_secret, form) in basic.iter() {
            assert_eq!(url, "https://provider.example/token");
            assert_eq!(client_id, "client-123");
            assert_eq!(client_secret, "zoom-secret");
            assert!(!form.iter().any(|(name, _)| name == "client_secret"));
            assert!(!form.iter().any(|(name, _)| name == "client_id"));
        }
    }

    #[tokio::test]
    async fn slack_exchange_and_refresh_use_slack_urls_and_form_credentials() {
        let http = FakeHttp::ok(
            r#"{"ok":true,"access_token":"xoxp","refresh_token":"xoxe","expires_in":3600,"scope":"channels:read,chat:write"}"#,
        );
        let mut cfg = config();
        cfg.authorize_url = "https://slack.com/oauth/v2_user/authorize".to_string();
        cfg.token_url = "https://slack.com/api/oauth.v2.user.access".to_string();
        cfg.refresh_url = Some("https://slack.com/api/oauth.v2.access".to_string());
        cfg.client_secret = Some("slack-secret".to_string());
        cfg.token_format = TokenFormat::Slack;

        let set = exchange_code(&http, &cfg, "code", &pkce().verifier)
            .await
            .expect("exchange failed");
        assert_eq!(set.scope.as_deref(), Some("channels:read chat:write"));
        let refreshed = refresh(&http, &cfg, "refresh")
            .await
            .expect("refresh failed");
        assert_eq!(refreshed.scope.as_deref(), Some("channels:read chat:write"));

        let forms = http.forms.borrow();
        assert_eq!(forms[0].0, "https://slack.com/api/oauth.v2.user.access");
        assert_eq!(forms[1].0, "https://slack.com/api/oauth.v2.access");
        for (_, form) in forms.iter() {
            assert!(form.contains(&("client_secret".to_string(), "slack-secret".to_string())));
            assert!(form.contains(&("client_id".to_string(), "client-123".to_string())));
        }
    }

    #[test]
    fn slack_token_parser_accepts_nested_refresh_shapes() {
        let body = r#"{"ok":true,"data":{"access_token":"nested","refresh_token":"r","expires_in":60,"scope":"a,b"}}"#;
        let set = parse_token_response_for(200, body, TokenFormat::Slack).expect("nested parse");
        assert_eq!(set.access_token, "nested");
        assert_eq!(set.refresh_token.as_deref(), Some("r"));
        assert_eq!(set.expires_in, Some(60));
        assert_eq!(set.scope.as_deref(), Some("a b"));

        let body = r#"{"ok":true,"authed_user":{"access_token":"user","scope":"a, b"}}"#;
        let set = parse_token_response_for(200, body, TokenFormat::Slack).expect("nested parse");
        assert_eq!(set.access_token, "user");
        assert_eq!(set.scope.as_deref(), Some("a b"));
    }

    #[test]
    fn slack_ok_false_is_a_bounded_provider_error_or_auth_expired() {
        let body = r#"{"ok":false,"error":"invalid_grant","access_token":"secret-value"}"#;
        assert_eq!(
            parse_token_response_for(200, body, TokenFormat::Slack),
            Err(ConnectorError::AuthExpired)
        );
        let body = r#"{"ok":false,"error":"token_expired"}"#;
        assert_eq!(
            parse_token_response_for(200, body, TokenFormat::Slack),
            Err(ConnectorError::AuthExpired)
        );
        let body = r#"{"ok":false,"error":"invalid_auth","access_token":"secret-value"}"#;
        let error = parse_token_response_for(200, body, TokenFormat::Slack).unwrap_err();
        assert_eq!(
            error,
            ConnectorError::Provider {
                status: 200,
                message: "invalid_auth".to_string(),
            }
        );
        assert!(!error.to_string().contains("secret-value"));
    }
}
