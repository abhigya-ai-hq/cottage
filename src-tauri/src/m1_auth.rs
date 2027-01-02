//! Native M1 sign-in for the Tauri shell.
//!
//! The long-lived better-auth session token lives only in the OS credential
//! store and in this module's memory. No command returns it to the webview,
//! writes it to disk, or logs it. Only short-lived material crosses IPC: the
//! two-part Ed25519 entitlement token minted at
//! `/api/auth/entitlement-token`, the relay pass JSON minted by the narrow
//! `m1_pass_fetch` bridge, and the raw status/body relayed by the narrow
//! `m1_workspace_fetch` bridge.
//!
//! `m1_workspace_fetch` accepts only four workspace routes: `GET /api/workspace`
//! and `POST /api/workspace/reset` with no body, plus `POST /api/workspace/claim`
//! and `POST /api/workspace/device` with a JSON object whose exact key set
//! matches the backend (`ownerAuthPub`, `deviceId`, `label`, and optionally
//! `locator` on `device`). Request bodies are capped at 8 KiB and the whole
//! request has a 10-second Rust budget. The bearer token stays in Rust: a 401
//! discards the stored session and answers `signed-out`, and no result or error
//! ever carries the session token.
//!
//! Error values are stable machine codes (`signed-out`, `denied`, `expired`,
//! …), never backend text or transport details, so the frontend can render
//! fixed copy without echoing server messages.

use base64::Engine as _;
use rand::RngCore;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    future::Future,
    sync::{
        atomic::{AtomicU64, Ordering},
        OnceLock,
    },
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};
use tauri::State;
use tokio::sync::{watch, Mutex};

const PRODUCTION_API_ORIGIN: &str = "https://app.cottage.abhigya.ai";
const DEVELOPMENT_API_ORIGIN: &str = "http://localhost:3001";
const PRODUCTION_WEB_ORIGIN: &str = "https://app.cottage.abhigya.ai";
const DEVELOPMENT_WEB_ORIGIN: &str = "http://localhost:5173";
const DEV_AUTH_ORIGIN_ENV: &str = "COTTAGE_M1_DEV_AUTH";
const DEV_AUTH_ORIGIN_URL_ENV: &str = "COTTAGE_M1_DEV_AUTH_ORIGIN";

const DEVICE_CODE_PATH: &str = "/api/auth/device/code";
const DEVICE_TOKEN_PATH: &str = "/api/auth/device/token";
const NATIVE_SIGN_IN_PATH: &str = "/api/auth/native/sign-in";
const NATIVE_SIGN_UP_PATH: &str = "/api/auth/native/sign-up";
const OAUTH_START_PATH: &str = "/api/auth/native/start";
const OAUTH_CLAIM_PATH: &str = "/api/auth/native/claim";
const REQUEST_PASSWORD_RESET_PATH: &str = "/api/auth/request-password-reset";
const RESEND_VERIFICATION_PATH: &str = "/api/auth/native/resend-verification";
const SESSION_PATH: &str = "/api/auth/get-session";
const ENTITLEMENT_TOKEN_PATH: &str = "/api/auth/entitlement-token";
const CONTROL_TOKEN_PATH: &str = "/api/auth/token";
const SIGN_OUT_PATH: &str = "/api/auth/sign-out";
const DEVICE_CERT_PATH: &str = "/api/devices/cert";
const DEVICE_STATUS_PATH: &str = "/api/devices/status";
const DEVICE_SESSIONS_PATH: &str = "/api/auth/device/sessions";
const DEVICE_SESSIONS_REVOKE_PATH: &str = "/api/auth/device/sessions/revoke";
const WORKSPACE_STATE_PATH: &str = "/api/workspace";
const WORKSPACE_CLAIM_PATH: &str = "/api/workspace/claim";
const WORKSPACE_DEVICE_PATH: &str = "/api/workspace/device";
const WORKSPACE_RESET_PATH: &str = "/api/workspace/reset";

const DEVICE_CLIENT_ID: &str = "cottage-app";
const OAUTH_CLIENT_ID: &str = "cottage-app";
/// The return channel this build uses. Android gets its verified https App
/// Link, Apple platforms get the custom scheme their auth surface captures, and
/// Windows and Linux register a loopback listener.
const OAUTH_PLATFORM: &str = if cfg!(target_os = "android") {
    "android"
} else if cfg!(target_os = "ios") {
    "ios"
} else if cfg!(target_os = "macos") {
    "macos"
} else {
    "desktop"
};
/// Only these builds bind a loopback listener, and only they may claim the
/// `session` return marker: the others hand the callback back themselves.
const OAUTH_LOOPBACK: bool = cfg!(any(target_os = "windows", target_os = "linux"));
const DEVICE_GRANT_TYPE: &str = "urn:ietf:params:oauth:grant-type:device_code";
const DEVICE_FLOW_TTL_SECONDS: u64 = 10 * 60;
/// The Google handoff is short-lived: the verifier is useless after it.
const OAUTH_ATTEMPT_TTL: Duration = Duration::from_secs(5 * 60);
/// The callback scheme the shell is registered for, and the only path this
/// module accepts. A different host or path is a different deep link.
const OAUTH_CALLBACK_SCHEME: &str = "ai.cottage.app";
/// The loopback return a Windows or Linux flow registers at start. It carries
/// no authority of its own: `oauth_loopback` binds the port before the server
/// is told about it.
const OAUTH_LOOPBACK_SCHEME: &str = "http";
const OAUTH_LOOPBACK_HOST: &str = "127.0.0.1";
const OAUTH_LOOPBACK_PATH: &str = "/auth/callback";
const OAUTH_LOOPBACK_MIN_PORT: u16 = 1024;
const OAUTH_LOOPBACK_MAX_PORT: u16 = 65535;
/// What the iOS client sends so the service skips its consent page.
const OAUTH_SESSION_RETURN: &str = "session";
const OAUTH_CALLBACK_HOST: &str = "auth";
const OAUTH_CALLBACK_PATH: &str = "/callback";
/// The Android App Link the service redirects to. It is a second accepted
/// shape, not a replacement: desktop and older builds keep the custom scheme.
const OAUTH_LINK_SCHEME: &str = "https";
const OAUTH_LINK_HOST: &str = "app.cottage.abhigya.ai";
const OAUTH_LINK_PATH: &str = "/api/auth/native/callback";
const MAX_OAUTH_GRANT_BYTES: usize = 2048;
const DEVICE_INTERVAL_MAX_SECONDS: u64 = 60;
const JWT_CACHE_MARGIN_SECONDS: u64 = 60;
const MAX_RESPONSE_BYTES: usize = 64 * 1024;
const MAX_DEVICE_REQUEST_BYTES: usize = 2048;
/// The workspace routes reject any body above 8 KiB, so check the encoded
/// request in Rust before opening a socket.
const MAX_WORKSPACE_REQUEST_BYTES: usize = 8 * 1024;
/// Refused before a socket opens. better-auth caps an email at 254 bytes and
/// a password at 128; these limits are deliberately generous, not policy.
const MAX_EMAIL_BYTES: usize = 320;
/// An avatar URL is a display string, not a request target: it only has to be
/// short enough that a session body cannot carry a payload through it.
const MAX_IMAGE_URL_BYTES: usize = 2048;
const MAX_PASSWORD_BYTES: usize = 1024;
const MAX_NAME_BYTES: usize = 200;
/// The relay rejects a certificate with a lifetime longer than this.
const DEVICE_CERT_TTL_SECONDS: u64 = 24 * 60 * 60;
const DEVICE_CERT_TTL_SKEW_SECONDS: u64 = 5 * 60;
const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
const REQUEST_TIMEOUT: Duration = Duration::from_secs(20);
/// Whole-request budget for the workspace bridge. It sits below the webview's
/// own timeout so the Rust deadline settles an IPC call first.
const WORKSPACE_REQUEST_TIMEOUT: Duration = Duration::from_secs(10);

const ERR_SIGNED_OUT: &str = "signed-out";
const ERR_NOT_ENTITLED: &str = "not-entitled";
const ERR_UNKNOWN: &str = "unknown";
const ERR_CANCELLED: &str = "cancelled";
const ERR_DENIED: &str = "denied";
const ERR_EXPIRED: &str = "expired";
const ERR_NOT_PENDING: &str = "not-pending";
const ERR_ALREADY_WAITING: &str = "already-waiting";
const ERR_STATE: &str = "state";
const ERR_UNAVAILABLE: &str = "unavailable";
const ERR_NETWORK: &str = "network";
const ERR_INVALID: &str = "invalid";
const ERR_INVALID_RESPONSE: &str = "invalid-response";
const ERR_AUTHORIZATION: &str = "unauthorized";
const ERR_RATE_LIMITED: &str = "rate-limited";
const ERR_NOT_FOUND: &str = "not-found";
const ERR_DEVICE_REVOKED: &str = "device_revoked";
const ERR_OWNER_NOT_REGISTERED: &str = "owner-not-registered";
const ERR_DEVICE_OWNER_MISMATCH: &str = "device-owner-mismatch";
const ERR_DEVICE_LIMIT: &str = "device-limit";
const ERR_CLOCK_SKEW: &str = "clock-skew";
const ERR_STORAGE: &str = "storage";
const ERR_STORAGE_UNAVAILABLE: &str = "storage-unavailable";
const ERR_INVALID_CREDENTIALS: &str = "invalid-credentials";
const ERR_EMAIL_UNVERIFIED: &str = "email-unverified";
const ERR_EMAIL_IN_USE: &str = "email-in-use";
const ERR_PASSWORD_TOO_SHORT: &str = "password-too-short";

const KEYCHAIN_SERVICE: &str = "ai.cottage.app";
const KEYCHAIN_ACCOUNT: &str = "m1-session-token";

/// The production origin is pinned; the loopback origin is reachable only in a
/// debug build that explicitly opts in, and never in a release build.
pub(crate) fn dev_origin_enabled() -> bool {
    cfg!(debug_assertions) && std::env::var(DEV_AUTH_ORIGIN_ENV).ok().as_deref() == Some("1")
}

/// A development auth origin must be plain HTTP on loopback, with no path,
/// query, userinfo, or fragment. Anything else falls back to the default.
fn dev_api_origin(value: &str) -> Option<String> {
    let url = reqwest::Url::parse(value).ok()?;
    if url.scheme() != "http"
        || url.username() != ""
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
        || !(url.path() == "/" || url.path().is_empty())
    {
        return None;
    }
    let host = url.host_str()?;
    if host != "localhost" && host != "127.0.0.1" && host != "[::1]" {
        return None;
    }
    Some(value.trim_end_matches('/').to_string())
}

/// Resolves the one API origin the native client may talk to. No command takes
/// an origin from JavaScript.
fn api_origin(dev_flag: bool) -> String {
    if dev_flag {
        std::env::var(DEV_AUTH_ORIGIN_URL_ENV)
            .ok()
            .and_then(|value| dev_api_origin(&value))
            .unwrap_or_else(|| DEVELOPMENT_API_ORIGIN.to_string())
    } else {
        PRODUCTION_API_ORIGIN.to_string()
    }
}

/// Whether the auth surface may open this URL. It must share the pinned API
/// origin, so a state mismatch or tampering cannot redirect the sign-in page.
fn is_trusted_start_url(value: &str, dev_flag: bool) -> bool {
    let (Ok(url), Ok(origin)) = (
        tauri::Url::parse(value),
        tauri::Url::parse(&api_origin(dev_flag)),
    ) else {
        return false;
    };
    url.origin() == origin.origin()
}

/// The web origin that hosts `/device`. The webview must use the same origin
/// for the envelope and relay URLs, or auth and sync silently split across two
/// deployments.
fn web_origin(dev_flag: bool) -> &'static str {
    if dev_flag {
        DEVELOPMENT_WEB_ORIGIN
    } else {
        PRODUCTION_WEB_ORIGIN
    }
}

/// The web origin used for browser handoffs such as desktop billing checkout.
pub(crate) fn active_web_origin() -> &'static str {
    web_origin(dev_origin_enabled())
}

/// Android's platform verifier rejects the production certificate because its
/// OCSP responder is missing, reporting it as revoked. The host's shared backend
/// is the Mozilla root set instead, so auth and the audio routes reach the proxy
/// under one trust decision.
fn configure_http_tls(builder: reqwest::ClientBuilder) -> Result<reqwest::ClientBuilder, String> {
    crate::tls::configure_transport_tls(builder)
}

/// The User-Agent for native auth requests. The `Cottage/<version>` token
/// marks the native app for the service and the shared client UA parser, and
/// the platform tokens keep the displayed label specific per target.
fn native_user_agent() -> String {
    let platform = if cfg!(target_os = "android") {
        "Linux; Android"
    } else if cfg!(target_os = "ios") {
        "iPhone; CPU iPhone OS like Mac OS X"
    } else if cfg!(target_os = "macos") {
        "Macintosh; Mac OS X"
    } else if cfg!(target_os = "windows") {
        "Windows NT 10.0"
    } else {
        "Linux"
    };
    format!("Cottage/{} ({platform})", env!("CARGO_PKG_VERSION"))
}

fn build_http_client() -> Result<reqwest::Client, String> {
    configure_http_tls(reqwest::Client::builder())?
        .user_agent(native_user_agent())
        // A redirect would let an intermediary move a bearer token to another
        // origin. The pinned origin never redirects, so never follow one.
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(CONNECT_TIMEOUT)
        .timeout(REQUEST_TIMEOUT)
        // There is no cookie jar: bearer auth is the only credential and an
        // HttpOnly browser cookie must never be attached to these requests.
        .no_proxy()
        .build()
        .map_err(|_| ERR_UNAVAILABLE.to_string())
}

#[derive(Clone, PartialEq, Eq)]
pub struct HttpReply {
    pub status: u16,
    pub body: Vec<u8>,
}

impl HttpReply {
    fn is_success(&self) -> bool {
        (200..300).contains(&self.status)
    }
}

/// The small HTTP surface the auth flow needs. Tests script it without a
/// network or a keychain.
pub trait AuthHttp: Send + Sync {
    fn post_json<'a>(
        &'a self,
        path: &'a str,
        body: &'a Value,
        bearer: Option<&'a str>,
    ) -> impl Future<Output = Result<HttpReply, String>> + Send + 'a;

    fn get<'a>(
        &'a self,
        path: &'a str,
        bearer: &'a str,
    ) -> impl Future<Output = Result<HttpReply, String>> + Send + 'a;

    /// A POST with no body and no content-type, used by routes that reject any
    /// request payload. `Content-Length: 0` is explicit so the server reads it
    /// as an empty body instead of waiting for chunked data.
    fn post_empty<'a>(
        &'a self,
        path: &'a str,
        bearer: &'a str,
    ) -> impl Future<Output = Result<HttpReply, String>> + Send + 'a;
}

pub struct ReqwestAuthHttp {
    client: reqwest::Client,
    origin: reqwest::Url,
}

impl ReqwestAuthHttp {
    fn new(client: reqwest::Client, origin: reqwest::Url) -> Self {
        Self { client, origin }
    }

    fn url(&self, path: &str) -> Result<reqwest::Url, String> {
        if !path.starts_with('/') || path.starts_with("//") {
            return Err(ERR_STATE.to_string());
        }
        let url = self.origin.join(path).map_err(|_| ERR_STATE.to_string())?;
        if url.origin() != self.origin.origin()
            || url.username() != ""
            || url.password().is_some()
            || url.query().is_some()
            || url.fragment().is_some()
        {
            return Err(ERR_STATE.to_string());
        }
        Ok(url)
    }
}

async fn read_reply(response: reqwest::Response) -> Result<HttpReply, String> {
    let status = response.status().as_u16();
    if response
        .content_length()
        .is_some_and(|length| length > MAX_RESPONSE_BYTES as u64)
    {
        return Err(ERR_INVALID_RESPONSE.to_string());
    }
    let body = response
        .bytes()
        .await
        .map_err(|_| ERR_NETWORK.to_string())?;
    if body.len() > MAX_RESPONSE_BYTES {
        return Err(ERR_INVALID_RESPONSE.to_string());
    }
    Ok(HttpReply {
        status,
        body: body.to_vec(),
    })
}

impl AuthHttp for ReqwestAuthHttp {
    fn post_json<'a>(
        &'a self,
        path: &'a str,
        body: &'a Value,
        bearer: Option<&'a str>,
    ) -> impl Future<Output = Result<HttpReply, String>> + Send + 'a {
        async move {
            let url = self.url(path)?;
            let payload = serde_json::to_vec(body).map_err(|_| ERR_INVALID_RESPONSE.to_string())?;
            let mut request = self
                .client
                .post(url)
                .header(reqwest::header::CONTENT_TYPE, "application/json")
                .body(payload);
            if let Some(token) = bearer {
                request = request.bearer_auth(token);
            }
            let response = request.send().await.map_err(|_| ERR_NETWORK.to_string())?;
            read_reply(response).await
        }
    }

    fn get<'a>(
        &'a self,
        path: &'a str,
        bearer: &'a str,
    ) -> impl Future<Output = Result<HttpReply, String>> + Send + 'a {
        async move {
            let url = self.url(path)?;
            let response = self
                .client
                .get(url)
                .bearer_auth(bearer)
                .send()
                .await
                .map_err(|_| ERR_NETWORK.to_string())?;
            read_reply(response).await
        }
    }

    fn post_empty<'a>(
        &'a self,
        path: &'a str,
        bearer: &'a str,
    ) -> impl Future<Output = Result<HttpReply, String>> + Send + 'a {
        async move {
            let url = self.url(path)?;
            let response = self
                .client
                .post(url)
                .header(reqwest::header::CONTENT_LENGTH, "0")
                .bearer_auth(bearer)
                .send()
                .await
                .map_err(|_| ERR_NETWORK.to_string())?;
            read_reply(response).await
        }
    }
}

/// Secure at-rest storage for the session token. Implementations must fail
/// closed: there is deliberately no plaintext-file fallback.
pub trait TokenStore: Send + Sync {
    fn load(&self) -> Result<Option<String>, String>;
    fn save(&self, token: &str) -> Result<(), String>;
    fn delete(&self) -> Result<(), String>;
}

/// Used on platforms without an implemented secure store. Every operation
/// fails so the app can report that native sign-in is unavailable instead of
/// persisting a session token in plaintext.
#[derive(Default)]
#[allow(dead_code)] // Exercised directly on Apple; the platform alias on other targets.
pub struct UnsupportedTokenStore;

impl TokenStore for UnsupportedTokenStore {
    fn load(&self) -> Result<Option<String>, String> {
        Err(ERR_STORAGE_UNAVAILABLE.to_string())
    }

    fn save(&self, _token: &str) -> Result<(), String> {
        Err(ERR_STORAGE_UNAVAILABLE.to_string())
    }

    fn delete(&self) -> Result<(), String> {
        Err(ERR_STORAGE_UNAVAILABLE.to_string())
    }
}

/// Builds the store during lazy service initialization. Android cannot build
/// its store until the annotated plugin has registered a handle, so
/// `ERR_STORAGE_UNAVAILABLE` is retryable rather than a permanent failure.
pub trait TokenStoreInit: TokenStore + Sized {
    fn init_store() -> Result<Self, String>;
}

impl TokenStoreInit for UnsupportedTokenStore {
    fn init_store() -> Result<Self, String> {
        Err(ERR_STORAGE_UNAVAILABLE.to_string())
    }
}

#[cfg(target_os = "android")]
mod android_store {
    use super::{TokenStore, TokenStoreInit, ERR_STORAGE, ERR_STORAGE_UNAVAILABLE};
    use tauri::{plugin::PluginHandle, Wry};

    /// The Android Keystore store. Kotlin owns encryption and the private
    /// preference; this adapter only maps its answers to the store contract.
    ///
    /// Never call this from a synchronous Tauri command or the Android main
    /// thread: the native call needs the main looper that drains the JNI pipe,
    /// so a sync command would deadlock.
    pub struct AndroidTokenStore(PluginHandle<Wry>);

    impl TokenStore for AndroidTokenStore {
        fn load(&self) -> Result<Option<String>, String> {
            match tauri_plugin_android_token_store::load(&self.0)? {
                Some(token) if !token.is_empty() => Ok(Some(token)),
                Some(_) => Err(ERR_STORAGE.to_string()),
                None => Ok(None),
            }
        }

        fn save(&self, token: &str) -> Result<(), String> {
            if token.is_empty() {
                return Err(ERR_STORAGE.to_string());
            }
            tauri_plugin_android_token_store::save(&self.0, token)
        }

        fn delete(&self) -> Result<(), String> {
            tauri_plugin_android_token_store::delete(&self.0)
        }
    }

    impl TokenStoreInit for AndroidTokenStore {
        fn init_store() -> Result<Self, String> {
            tauri_plugin_android_token_store::handle()
                .cloned()
                .map(Self)
                .ok_or_else(|| ERR_STORAGE_UNAVAILABLE.to_string())
        }
    }
}

#[cfg(any(target_os = "macos", target_os = "ios"))]
mod keychain {
    use super::{TokenStore, ERR_STORAGE};
    use core_foundation::base::TCFType;
    use core_foundation::string::CFString;
    use security_framework::passwords::{
        delete_generic_password_options, generic_password, set_generic_password_options,
        PasswordOptions,
    };
    use security_framework_sys::access_control::kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly;
    use security_framework_sys::base::errSecItemNotFound;

    const SERVICE: &str = super::KEYCHAIN_SERVICE;
    const ACCOUNT: &str = super::KEYCHAIN_ACCOUNT;

    /// A generic password item in the non-synchronizable keychain, available
    /// after the first unlock and never migrated to iCloud Keychain.
    #[derive(Default)]
    pub struct KeychainTokenStore;

    /// `errSecMissingEntitlement`: the data-protection keychain needs a signed
    /// app with a keychain access group. Unsigned development builds cannot use
    /// it, so debug builds fall back to the login keychain.
    const ERR_SEC_MISSING_ENTITLEMENT: i32 = -34_018;

    fn item_options(protected: bool) -> PasswordOptions {
        let mut options = PasswordOptions::new_generic_password(SERVICE, ACCOUNT);
        options.set_access_synchronized(Some(false));
        // The legacy file-based keychain ignores kSecAttrAccessible. The
        // data-protection keychain applies the ThisDeviceOnly policy below;
        // only a signed release build may use it.
        if protected {
            options.use_protected_keychain();
        }
        options
    }

    fn add_options(protected: bool) -> PasswordOptions {
        let mut options = item_options(protected);
        if protected {
            #[allow(deprecated)]
            options.query.push((
                // `kSecAttrAccessible` itself is not exported by the sys crate;
                // its documented CFString value is "pdmn" (verified against the
                // platform constant).
                CFString::from_static_string("pdmn"),
                unsafe {
                    CFString::wrap_under_get_rule(kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly)
                }
                .into_CFType(),
            ));
        }
        options
    }

    fn storage_error() -> String {
        ERR_STORAGE.to_string()
    }

    fn read(protected: bool) -> Result<Option<String>, String> {
        match generic_password(item_options(protected)) {
            Ok(bytes) => String::from_utf8(bytes)
                .map(Some)
                .map_err(|_| storage_error()),
            Err(error) if error.code() == errSecItemNotFound => Ok(None),
            Err(_) => Err(storage_error()),
        }
    }

    impl TokenStore for KeychainTokenStore {
        fn load(&self) -> Result<Option<String>, String> {
            match read(true) {
                Ok(Some(token)) => Ok(Some(token)),
                // A debug build on the dev loopback may use the login keychain
                // because an unsigned app cannot reach the data-protection one.
                // Release builds never read the weaker store.
                Ok(None) if cfg!(debug_assertions) && super::dev_origin_enabled() => read(false),
                Ok(None) => Ok(None),
                Err(error) if cfg!(debug_assertions) && super::dev_origin_enabled() => {
                    read(false).map_err(|_| error)
                }
                Err(error) => Err(error),
            }
        }

        fn save(&self, token: &str) -> Result<(), String> {
            if token.is_empty() {
                return Err(storage_error());
            }
            // The accessibility attribute is only valid on add. Remove both
            // variants first so a reinstall cannot leave a weaker copy behind;
            // the legacy delete is best effort and never masks the real one.
            let _ = delete_generic_password_options(item_options(true));
            let _ = delete_generic_password_options(item_options(false));

            match set_generic_password_options(token.as_bytes(), add_options(true)) {
                Ok(()) => Ok(()),
                Err(error)
                    if cfg!(debug_assertions)
                        && super::dev_origin_enabled()
                        && error.code() == ERR_SEC_MISSING_ENTITLEMENT =>
                {
                    log::warn!(
                        "data-protection keychain unavailable in this unsigned dev build; using the login keychain"
                    );
                    set_generic_password_options(token.as_bytes(), add_options(false))
                        .map_err(|_| storage_error())
                }
                Err(_) => Err(storage_error()),
            }
        }

        fn delete(&self) -> Result<(), String> {
            // Clean up any weaker legacy copy, but decide success from the
            // protected item only. A release sign-out must fail if the real
            // token could not be removed.
            let _ = delete_generic_password_options(item_options(false));
            match delete_generic_password_options(item_options(true)) {
                Ok(()) => Ok(()),
                Err(error) if error.code() == errSecItemNotFound => Ok(()),
                Err(_) => Err(storage_error()),
            }
        }
    }

    #[cfg(test)]
    mod tests {
        use super::add_options;

        #[test]
        fn protected_options_request_the_data_protection_keychain() {
            let protected = add_options(true);
            let legacy = add_options(false);
            let keys: Vec<String> = protected
                .query
                .iter()
                .map(|(key, _)| key.to_string())
                .collect();

            assert!(keys.iter().any(|key| key == "pdmn"), "{keys:?}");
            assert!(protected.query.len() > legacy.query.len());
            assert!(!legacy
                .query
                .iter()
                .any(|(key, _)| key.to_string() == "pdmn"));
        }
    }
}

#[cfg(any(target_os = "windows", target_os = "linux"))]
mod keyring_store {
    use super::{TokenStore, ERR_STORAGE};
    use keyring::{Entry, Error as KeyringError};

    const SERVICE: &str = super::KEYCHAIN_SERVICE;
    const ACCOUNT: &str = super::KEYCHAIN_ACCOUNT;

    /// The keyring operations the store depends on. Tests substitute a fake so
    /// the error mapping is covered without a live OS credential store.
    trait KeyringBackend: Sized {
        fn open() -> Result<Self, KeyringError>;
        fn set_password(&self, password: &str) -> Result<(), KeyringError>;
        fn get_password(&self) -> Result<String, KeyringError>;
        fn delete_credential(&self) -> Result<(), KeyringError>;
    }

    struct OsKeyring(Entry);

    impl KeyringBackend for OsKeyring {
        fn open() -> Result<Self, KeyringError> {
            Entry::new(SERVICE, ACCOUNT).map(Self)
        }

        fn set_password(&self, password: &str) -> Result<(), KeyringError> {
            self.0.set_password(password)
        }

        fn get_password(&self) -> Result<String, KeyringError> {
            self.0.get_password()
        }

        fn delete_credential(&self) -> Result<(), KeyringError> {
            self.0.delete_credential()
        }
    }

    fn storage_error() -> String {
        ERR_STORAGE.to_string()
    }

    /// A session-token entry in Windows Credential Manager or the Linux Secret
    /// Service. Backend failures map to `storage`; a locked or missing Secret
    /// Service fails closed instead of falling back to a plaintext file.
    #[derive(Default)]
    pub struct KeyringTokenStore;

    impl KeyringTokenStore {
        fn load_with<B: KeyringBackend>() -> Result<Option<String>, String> {
            match B::open().and_then(|entry| entry.get_password()) {
                Ok(password) => Ok(Some(password)),
                Err(KeyringError::NoEntry) => Ok(None),
                Err(_) => Err(storage_error()),
            }
        }

        fn save_with<B: KeyringBackend>(token: &str) -> Result<(), String> {
            if token.is_empty() {
                return Err(storage_error());
            }
            B::open()
                .and_then(|entry| entry.set_password(token))
                .map_err(|_| storage_error())
        }

        fn delete_with<B: KeyringBackend>() -> Result<(), String> {
            match B::open().and_then(|entry| entry.delete_credential()) {
                Ok(()) | Err(KeyringError::NoEntry) => Ok(()),
                Err(_) => Err(storage_error()),
            }
        }
    }

    impl TokenStore for KeyringTokenStore {
        fn load(&self) -> Result<Option<String>, String> {
            Self::load_with::<OsKeyring>()
        }

        fn save(&self, token: &str) -> Result<(), String> {
            Self::save_with::<OsKeyring>(token)
        }

        fn delete(&self) -> Result<(), String> {
            Self::delete_with::<OsKeyring>()
        }
    }

    #[cfg(test)]
    mod tests {
        use super::*;
        use std::cell::RefCell;

        #[derive(Default)]
        struct FakeState {
            password: Option<String>,
            fail: bool,
        }

        thread_local! {
            static FAKE_STATE: RefCell<FakeState> = RefCell::new(FakeState::default());
        }

        fn reset(fail: bool) {
            FAKE_STATE.with(|state| {
                *state.borrow_mut() = FakeState {
                    password: None,
                    fail,
                };
            });
        }

        fn platform_failure() -> KeyringError {
            KeyringError::PlatformFailure(Box::new(std::io::Error::other("fake keyring failure")))
        }

        struct FakeBackend;

        impl KeyringBackend for FakeBackend {
            fn open() -> Result<Self, KeyringError> {
                Ok(Self)
            }

            fn set_password(&self, password: &str) -> Result<(), KeyringError> {
                FAKE_STATE.with(|state| {
                    let failing = state.borrow().fail;
                    if failing {
                        return Err(platform_failure());
                    }
                    state.borrow_mut().password = Some(password.to_string());
                    Ok(())
                })
            }

            fn get_password(&self) -> Result<String, KeyringError> {
                FAKE_STATE.with(|state| {
                    let state = state.borrow();
                    if state.fail {
                        return Err(platform_failure());
                    }
                    state.password.clone().ok_or(KeyringError::NoEntry)
                })
            }

            fn delete_credential(&self) -> Result<(), KeyringError> {
                FAKE_STATE.with(|state| {
                    let mut state = state.borrow_mut();
                    if state.fail {
                        return Err(platform_failure());
                    }
                    state
                        .password
                        .take()
                        .map(|_| ())
                        .ok_or(KeyringError::NoEntry)
                })
            }
        }

        struct FailingOpen;

        impl KeyringBackend for FailingOpen {
            fn open() -> Result<Self, KeyringError> {
                Err(platform_failure())
            }

            fn set_password(&self, _password: &str) -> Result<(), KeyringError> {
                Err(platform_failure())
            }

            fn get_password(&self) -> Result<String, KeyringError> {
                Err(platform_failure())
            }

            fn delete_credential(&self) -> Result<(), KeyringError> {
                Err(platform_failure())
            }
        }

        #[test]
        fn round_trips_and_treats_a_missing_entry_as_signed_out() {
            reset(false);
            assert_eq!(KeyringTokenStore::load_with::<FakeBackend>().unwrap(), None);

            KeyringTokenStore::save_with::<FakeBackend>("one").unwrap();
            assert_eq!(
                KeyringTokenStore::load_with::<FakeBackend>()
                    .unwrap()
                    .as_deref(),
                Some("one")
            );

            KeyringTokenStore::save_with::<FakeBackend>("two").unwrap();
            assert_eq!(
                KeyringTokenStore::load_with::<FakeBackend>()
                    .unwrap()
                    .as_deref(),
                Some("two")
            );

            KeyringTokenStore::delete_with::<FakeBackend>().unwrap();
            assert_eq!(KeyringTokenStore::load_with::<FakeBackend>().unwrap(), None);
            // Deleting an entry that is already gone is success.
            KeyringTokenStore::delete_with::<FakeBackend>().unwrap();
        }

        #[test]
        fn rejects_an_empty_token_and_maps_backend_failures_to_storage() {
            reset(false);
            assert_eq!(
                KeyringTokenStore::save_with::<FakeBackend>("").unwrap_err(),
                ERR_STORAGE
            );

            reset(true);
            assert_eq!(
                KeyringTokenStore::load_with::<FakeBackend>().unwrap_err(),
                ERR_STORAGE
            );
            assert_eq!(
                KeyringTokenStore::save_with::<FakeBackend>("token").unwrap_err(),
                ERR_STORAGE
            );
            assert_eq!(
                KeyringTokenStore::delete_with::<FakeBackend>().unwrap_err(),
                ERR_STORAGE
            );

            assert_eq!(
                KeyringTokenStore::load_with::<FailingOpen>().unwrap_err(),
                ERR_STORAGE
            );
            assert_eq!(
                KeyringTokenStore::save_with::<FailingOpen>("token").unwrap_err(),
                ERR_STORAGE
            );
            assert_eq!(
                KeyringTokenStore::delete_with::<FailingOpen>().unwrap_err(),
                ERR_STORAGE
            );
        }
    }
}

#[cfg(any(target_os = "windows", target_os = "linux"))]
pub use keyring_store::KeyringTokenStore;
#[cfg(any(target_os = "windows", target_os = "linux"))]
impl TokenStoreInit for KeyringTokenStore {
    fn init_store() -> Result<Self, String> {
        Ok(Self)
    }
}
#[cfg(any(target_os = "windows", target_os = "linux"))]
pub type PlatformTokenStore = KeyringTokenStore;

#[cfg(any(target_os = "macos", target_os = "ios"))]
pub use keychain::KeychainTokenStore;
#[cfg(any(target_os = "macos", target_os = "ios"))]
impl TokenStoreInit for KeychainTokenStore {
    fn init_store() -> Result<Self, String> {
        Ok(Self)
    }
}
#[cfg(any(target_os = "macos", target_os = "ios"))]
pub type PlatformTokenStore = KeychainTokenStore;

#[cfg(target_os = "android")]
pub use android_store::AndroidTokenStore;
#[cfg(target_os = "android")]
pub type PlatformTokenStore = AndroidTokenStore;

#[cfg(not(any(
    target_os = "macos",
    target_os = "ios",
    target_os = "windows",
    target_os = "linux",
    target_os = "android"
)))]
pub type PlatformTokenStore = UnsupportedTokenStore;

#[derive(Deserialize)]
struct DeviceCodeResponse {
    device_code: String,
    user_code: String,
    verification_uri: String,
    expires_in: u64,
    interval: u64,
}

#[derive(Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DeviceBegin {
    user_code: String,
    verification_uri: String,
    expires_in: u64,
    interval: u64,
}

#[derive(Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct NativeSession {
    user_id: String,
    entitled: bool,
    /// Display-only identity from the session body. Omitted when the service
    /// did not supply one, so a password session's payload is unchanged.
    #[serde(skip_serializing_if = "Option::is_none")]
    email: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    image: Option<String>,
}

/// Where the webview sends the browser. The verifier that completes the grant
/// stays in Rust and is never part of this value.
#[derive(Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct OAuthBegin {
    url: String,
}

/// The claim reply. `expiresAt` is deliberately not read: the token and the
/// account fields are the only things the session needs.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct OAuthClaimBody {
    token: String,
    user_id: String,
    entitled: bool,
}

/// The sign-up outcome. With email verification enabled the service answers
/// 2xx and no session token, so there is nothing to store; the caller shows
/// the verification state instead of a session.
#[derive(Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", tag = "kind", content = "session")]
pub enum NativePasswordSignUp {
    Session(NativeSession),
    VerificationRequired,
}

#[derive(Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct NativeToken {
    token: String,
}

/// Narrow authenticated bridge for relay pass minting. The path is checked in
/// Rust so the webview cannot turn this into a general authenticated fetch.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PassFetchRequest {
    method: String,
    path: String,
    body: Option<String>,
}

#[derive(Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PassFetchReply {
    status: u16,
    body: String,
}

/// Narrow authenticated bridge for the workspace routes. The path, method, and
/// body shape are checked in Rust against the backend contract, so the webview
/// cannot turn this into a general authenticated fetch. No `Debug` impl: the
/// body carries owner-scoped workspace metadata.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WorkspaceFetchRequest {
    method: String,
    path: String,
    body: Option<String>,
}

/// Raw workspace reply status and UTF-8 body. No `Debug` impl: the body may
/// carry workspace metadata that should not reach logs.
#[derive(Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceFetchReply {
    status: u16,
    body: String,
}

const WORKSPACE_CLAIM_REQUIRED_KEYS: [&str; 3] = ["ownerAuthPub", "deviceId", "label"];
const WORKSPACE_DEVICE_OPTIONAL_KEYS: [&str; 1] = ["locator"];

enum WorkspaceAction {
    GetState,
    Claim(Value),
    Device(Value),
    Reset,
}

fn validate_workspace_body(
    body: &Option<String>,
    required: &[&str],
    optional: &[&str],
) -> Result<Value, String> {
    let Some(raw) = body else {
        return Err(ERR_INVALID.to_string());
    };
    if raw.trim().is_empty() || raw.len() > MAX_WORKSPACE_REQUEST_BYTES {
        return Err(ERR_INVALID.to_string());
    }
    let value: Value = serde_json::from_str(raw).map_err(|_| ERR_INVALID.to_string())?;
    let Some(object) = value.as_object() else {
        return Err(ERR_INVALID.to_string());
    };
    for (key, value) in object {
        if !required.contains(&key.as_str()) && !optional.contains(&key.as_str()) {
            return Err(ERR_INVALID.to_string());
        }
        if !value.is_string() {
            return Err(ERR_INVALID.to_string());
        }
    }
    if required.iter().any(|key| !object.contains_key(*key)) {
        return Err(ERR_INVALID.to_string());
    }
    Ok(value)
}

fn validate_workspace_request(request: &WorkspaceFetchRequest) -> Result<WorkspaceAction, String> {
    let no_body = || -> Result<(), String> {
        if request.body.is_some() {
            return Err(ERR_INVALID.to_string());
        }
        Ok(())
    };
    match (request.path.as_str(), request.method.as_str()) {
        (WORKSPACE_STATE_PATH, "GET") => {
            no_body()?;
            Ok(WorkspaceAction::GetState)
        }
        (WORKSPACE_RESET_PATH, "POST") => {
            no_body()?;
            Ok(WorkspaceAction::Reset)
        }
        (WORKSPACE_CLAIM_PATH, "POST") => Ok(WorkspaceAction::Claim(validate_workspace_body(
            &request.body,
            &WORKSPACE_CLAIM_REQUIRED_KEYS,
            &[],
        )?)),
        (WORKSPACE_DEVICE_PATH, "POST") => Ok(WorkspaceAction::Device(validate_workspace_body(
            &request.body,
            &WORKSPACE_CLAIM_REQUIRED_KEYS,
            &WORKSPACE_DEVICE_OPTIONAL_KEYS,
        )?)),
        _ => Err(ERR_STATE.to_string()),
    }
}

/// Only fixed transport codes leave the bridge. Any unexpected error text is
/// collapsed to `network`, so a token can never ride an error string out.
fn workspace_http_error(error: String) -> String {
    match error.as_str() {
        ERR_INVALID_RESPONSE | ERR_UNAVAILABLE | ERR_STATE | ERR_INVALID | ERR_NETWORK => error,
        _ => ERR_NETWORK.to_string(),
    }
}

const BILLING_OVERVIEW_PATH: &str = "/api/billing/overview";
const BILLING_CHECKOUT_PATH: &str = "/api/billing/checkout";
const BILLING_APPLE_STORE_PATH: &str = "/api/billing/store/apple";
const BILLING_GOOGLE_STORE_PATH: &str = "/api/billing/store/google";
const MAX_BILLING_PRODUCT_ID_BYTES: usize = 160;
const MAX_BILLING_CREDENTIAL_BYTES: usize = 96 * 1024;

/// Raw billing response forwarded to the webview, which parses an allowlisted
/// shape. No `Debug` impl: the body may carry subscription details.
#[derive(Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct BillingFetchReply {
    status: u16,
    body: String,
}

/// Checkout selection forwarded to the pinned backend. No `Debug` impl: the
/// request is validated against the public price catalog before any HTTP.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct BillingCheckoutRequest {
    plan: String,
    cycle: String,
    currency: String,
}

fn validate_billing_checkout(request: &BillingCheckoutRequest) -> Result<(), String> {
    match request.plan.as_str() {
        "pro" | "max" | "ultra" => {}
        _ => return Err(ERR_INVALID.to_string()),
    }
    match request.cycle.as_str() {
        "monthly" | "yearly" => {}
        _ => return Err(ERR_INVALID.to_string()),
    }
    match request.currency.as_str() {
        "USD" | "INR" => {}
        _ => return Err(ERR_INVALID.to_string()),
    }
    Ok(())
}

/// Store purchase verification body bound for the pinned backend. No `Debug`
/// impl: the credential is an Apple JWS or a Google Play purchase token and
/// must never reach logs.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct BillingStoreLinkRequest {
    channel: String,
    product_id: String,
    credential: String,
}

fn validate_billing_store_link(product_id: &str, credential: &str) -> Result<(), String> {
    if product_id.trim().is_empty() || product_id.len() > MAX_BILLING_PRODUCT_ID_BYTES {
        return Err(ERR_INVALID.to_string());
    }
    if credential.trim().is_empty() || credential.len() > MAX_BILLING_CREDENTIAL_BYTES {
        return Err(ERR_INVALID.to_string());
    }
    Ok(())
}

const BILLING_WORKSPACES_ACTIVE_PATH: &str = "/api/billing/workspaces/active";
const BILLING_TEAM_CHECKOUT_PATH: &str = "/api/billing/team/checkout";
const BILLING_TEAM_INVITES_PATH: &str = "/api/billing/team/invites";
const BILLING_TEAM_INVITES_REVOKE_PATH: &str = "/api/billing/team/invites/revoke";
const BILLING_TEAM_INVITES_PREVIEW_PATH: &str = "/api/billing/team/invites/preview";
const BILLING_TEAM_INVITES_ACCEPT_PATH: &str = "/api/billing/team/invites/accept";
const BILLING_TEAM_MEMBERS_ROLE_PATH: &str = "/api/billing/team/members/role";
const BILLING_TEAM_MEMBERS_REMOVE_PATH: &str = "/api/billing/team/members/remove";
const BILLING_TEAM_LEAVE_PATH: &str = "/api/billing/team/leave";
const BILLING_TEAM_TRANSFER_PATH: &str = "/api/billing/team/transfer";
const BILLING_TEAM_SEATS_PATH: &str = "/api/billing/team/seats";
const BILLING_TEAM_CANCEL_PATH: &str = "/api/billing/team/cancel";

const FEEDBACK_PATH: &str = "/api/feedback";
const MAX_FEEDBACK_TITLE_CHARS: usize = 120;
const MAX_FEEDBACK_DETAILS_CHARS: usize = 4000;
const MAX_FEEDBACK_APP_VERSION_CHARS: usize = 32;

/// Feedback report forwarded to the pinned backend. No `Debug` impl: the
/// report is user-authored. Fields are validated and trimmed before any HTTP;
/// the exact five camelCase keys are the whole request.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct FeedbackSubmitRequest {
    kind: String,
    title: String,
    details: String,
    platform: String,
    app_version: String,
}

fn feedback_choice(raw: &str, allowed: &[&str]) -> Result<String, String> {
    if raw.contains('\0') {
        return Err(ERR_INVALID.to_string());
    }
    let value = raw.trim();
    if allowed.contains(&value) {
        Ok(value.to_string())
    } else {
        Err(ERR_INVALID.to_string())
    }
}

fn feedback_text(raw: &str, max_chars: usize) -> Result<String, String> {
    if raw.contains('\0') {
        return Err(ERR_INVALID.to_string());
    }
    let trimmed = raw.trim();
    let length = trimmed.chars().count();
    if length == 0 || length > max_chars {
        return Err(ERR_INVALID.to_string());
    }
    Ok(trimmed.to_string())
}

fn feedback_submit_body(request: FeedbackSubmitRequest) -> Result<Value, String> {
    let kind = feedback_choice(&request.kind, &["bug", "feature", "connector"])?;
    let platform = feedback_choice(&request.platform, &["web", "desktop", "ios", "android"])?;
    let title = feedback_text(&request.title, MAX_FEEDBACK_TITLE_CHARS)?;
    let details = feedback_text(&request.details, MAX_FEEDBACK_DETAILS_CHARS)?;
    let app_version = feedback_text(&request.app_version, MAX_FEEDBACK_APP_VERSION_CHARS)?;
    Ok(json!({
        "kind": kind,
        "title": title,
        "details": details,
        "platform": platform,
        "appVersion": app_version,
    }))
}

/// Team billing request forwarded to the pinned backend. No `Debug` impl: it
/// may carry an invite token, email, or workspace name. Fields are optional in
/// the wire shape only so each operation can require its exact allowlist.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct BillingTeamRequest {
    op: String,
    workspace_id: Option<String>,
    name: Option<String>,
    seats: Option<i64>,
    billing_cycle: Option<String>,
    currency: Option<String>,
    email: Option<String>,
    role: Option<String>,
    invite_id: Option<String>,
    token: Option<String>,
    user_id: Option<String>,
}

enum BillingTeamHttp {
    Get,
    Post,
}

struct BillingTeamCall {
    method: BillingTeamHttp,
    path: String,
    body: Option<Value>,
}

fn billing_team_bounded_id(value: &str) -> Result<(), String> {
    if value.is_empty()
        || value.len() > 128
        || !value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'_' || byte == b'-')
    {
        return Err(ERR_INVALID.to_string());
    }
    Ok(())
}

fn billing_team_invite_token(value: &str) -> Result<(), String> {
    if value.len() < 32 || value.len() > 128 {
        return Err(ERR_INVALID.to_string());
    }
    billing_team_bounded_id(value)
}

fn billing_team_name(raw: &str) -> Result<String, String> {
    if raw.chars().any(char::is_control) {
        return Err(ERR_INVALID.to_string());
    }
    let trimmed = raw.trim();
    let length = trimmed.chars().count();
    if length == 0 || length > 80 {
        return Err(ERR_INVALID.to_string());
    }
    Ok(trimmed.to_string())
}

fn billing_team_email(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > 254 {
        return Err(ERR_INVALID.to_string());
    }
    let lower = trimmed.to_lowercase();
    if lower.len() > 254
        || lower
            .chars()
            .any(|ch| ch.is_control() || ch.is_whitespace())
    {
        return Err(ERR_INVALID.to_string());
    }
    let mut parts = lower.split('@');
    let local = parts.next().ok_or_else(|| ERR_INVALID.to_string())?;
    let domain = parts.next().ok_or_else(|| ERR_INVALID.to_string())?;
    if parts.next().is_some() || local.is_empty() || domain.is_empty() || domain.len() > 253 {
        return Err(ERR_INVALID.to_string());
    }
    let labels = domain.split('.').collect::<Vec<_>>();
    if labels.len() < 2
        || labels
            .iter()
            .any(|label| label.is_empty() || label.len() > 63)
    {
        return Err(ERR_INVALID.to_string());
    }
    Ok(lower)
}

fn billing_team_choice(value: &str, allowed: &[&str]) -> Result<(), String> {
    if allowed.contains(&value) {
        Ok(())
    } else {
        Err(ERR_INVALID.to_string())
    }
}

fn billing_team_seats(seats: i64) -> Result<u32, String> {
    if !(2..=50).contains(&seats) {
        return Err(ERR_INVALID.to_string());
    }
    Ok(seats as u32)
}

impl BillingTeamRequest {
    fn present_fields(&self) -> Vec<&'static str> {
        let mut fields = Vec::new();
        if self.workspace_id.is_some() {
            fields.push("workspaceId");
        }
        if self.name.is_some() {
            fields.push("name");
        }
        if self.seats.is_some() {
            fields.push("seats");
        }
        if self.billing_cycle.is_some() {
            fields.push("billingCycle");
        }
        if self.currency.is_some() {
            fields.push("currency");
        }
        if self.email.is_some() {
            fields.push("email");
        }
        if self.role.is_some() {
            fields.push("role");
        }
        if self.invite_id.is_some() {
            fields.push("inviteId");
        }
        if self.token.is_some() {
            fields.push("token");
        }
        if self.user_id.is_some() {
            fields.push("userId");
        }
        fields.sort_unstable();
        fields
    }
}

fn build_billing_team_call(mut request: BillingTeamRequest) -> Result<BillingTeamCall, String> {
    let expected: &[&str] = match request.op.as_str() {
        "switchWorkspace" => &["workspaceId"],
        "teamCheckout" => &["billingCycle", "currency", "name", "seats"],
        "teamDetail" => &["workspaceId"],
        "inviteMember" => &["email", "role", "workspaceId"],
        "revokeInvite" => &["inviteId", "workspaceId"],
        "previewInvite" | "acceptInvite" => &["token"],
        "updateMemberRole" => &["role", "userId", "workspaceId"],
        "removeMember" | "transferOwnership" => &["userId", "workspaceId"],
        "leaveTeam" | "cancelTeam" => &["workspaceId"],
        "updateSeats" => &["seats", "workspaceId"],
        _ => return Err(ERR_INVALID.to_string()),
    };
    if request.present_fields() != expected {
        return Err(ERR_INVALID.to_string());
    }

    let op = request.op.as_str();
    let call = match op {
        "switchWorkspace" => {
            let workspace_id = request
                .workspace_id
                .take()
                .ok_or_else(|| ERR_INVALID.to_string())?;
            billing_team_bounded_id(&workspace_id)?;
            BillingTeamCall {
                method: BillingTeamHttp::Post,
                path: BILLING_WORKSPACES_ACTIVE_PATH.to_string(),
                body: Some(json!({ "workspaceId": workspace_id })),
            }
        }
        "teamCheckout" => {
            let name =
                billing_team_name(&request.name.take().ok_or_else(|| ERR_INVALID.to_string())?)?;
            let seats = billing_team_seats(
                request
                    .seats
                    .take()
                    .ok_or_else(|| ERR_INVALID.to_string())?,
            )?;
            let billing_cycle = request
                .billing_cycle
                .take()
                .ok_or_else(|| ERR_INVALID.to_string())?;
            let currency = request
                .currency
                .take()
                .ok_or_else(|| ERR_INVALID.to_string())?;
            billing_team_choice(&billing_cycle, &["monthly", "yearly"])?;
            billing_team_choice(&currency, &["USD", "INR"])?;
            BillingTeamCall {
                method: BillingTeamHttp::Post,
                path: BILLING_TEAM_CHECKOUT_PATH.to_string(),
                body: Some(json!({
                    "name": name,
                    "seats": seats,
                    "billingCycle": billing_cycle,
                    "currency": currency,
                })),
            }
        }
        "teamDetail" => {
            let workspace_id = request
                .workspace_id
                .take()
                .ok_or_else(|| ERR_INVALID.to_string())?;
            billing_team_bounded_id(&workspace_id)?;
            BillingTeamCall {
                method: BillingTeamHttp::Get,
                path: format!("/api/billing/team/{workspace_id}"),
                body: None,
            }
        }
        "inviteMember" => {
            let workspace_id = request
                .workspace_id
                .take()
                .ok_or_else(|| ERR_INVALID.to_string())?;
            billing_team_bounded_id(&workspace_id)?;
            let email = billing_team_email(
                &request
                    .email
                    .take()
                    .ok_or_else(|| ERR_INVALID.to_string())?,
            )?;
            let role = request.role.take().ok_or_else(|| ERR_INVALID.to_string())?;
            billing_team_choice(&role, &["admin", "member"])?;
            BillingTeamCall {
                method: BillingTeamHttp::Post,
                path: BILLING_TEAM_INVITES_PATH.to_string(),
                body: Some(json!({
                    "workspaceId": workspace_id,
                    "email": email,
                    "role": role,
                })),
            }
        }
        "revokeInvite" => {
            let workspace_id = request
                .workspace_id
                .take()
                .ok_or_else(|| ERR_INVALID.to_string())?;
            let invite_id = request
                .invite_id
                .take()
                .ok_or_else(|| ERR_INVALID.to_string())?;
            billing_team_bounded_id(&workspace_id)?;
            billing_team_bounded_id(&invite_id)?;
            BillingTeamCall {
                method: BillingTeamHttp::Post,
                path: BILLING_TEAM_INVITES_REVOKE_PATH.to_string(),
                body: Some(json!({
                    "workspaceId": workspace_id,
                    "inviteId": invite_id,
                })),
            }
        }
        "previewInvite" | "acceptInvite" => {
            let token = request
                .token
                .take()
                .ok_or_else(|| ERR_INVALID.to_string())?;
            billing_team_invite_token(&token)?;
            BillingTeamCall {
                method: BillingTeamHttp::Post,
                path: if op == "previewInvite" {
                    BILLING_TEAM_INVITES_PREVIEW_PATH.to_string()
                } else {
                    BILLING_TEAM_INVITES_ACCEPT_PATH.to_string()
                },
                body: Some(json!({ "token": token })),
            }
        }
        "updateMemberRole" => {
            let workspace_id = request
                .workspace_id
                .take()
                .ok_or_else(|| ERR_INVALID.to_string())?;
            let user_id = request
                .user_id
                .take()
                .ok_or_else(|| ERR_INVALID.to_string())?;
            let role = request.role.take().ok_or_else(|| ERR_INVALID.to_string())?;
            billing_team_bounded_id(&workspace_id)?;
            billing_team_bounded_id(&user_id)?;
            billing_team_choice(&role, &["admin", "member"])?;
            BillingTeamCall {
                method: BillingTeamHttp::Post,
                path: BILLING_TEAM_MEMBERS_ROLE_PATH.to_string(),
                body: Some(json!({
                    "workspaceId": workspace_id,
                    "userId": user_id,
                    "role": role,
                })),
            }
        }
        "removeMember" | "transferOwnership" => {
            let workspace_id = request
                .workspace_id
                .take()
                .ok_or_else(|| ERR_INVALID.to_string())?;
            let user_id = request
                .user_id
                .take()
                .ok_or_else(|| ERR_INVALID.to_string())?;
            billing_team_bounded_id(&workspace_id)?;
            billing_team_bounded_id(&user_id)?;
            BillingTeamCall {
                method: BillingTeamHttp::Post,
                path: if op == "removeMember" {
                    BILLING_TEAM_MEMBERS_REMOVE_PATH.to_string()
                } else {
                    BILLING_TEAM_TRANSFER_PATH.to_string()
                },
                body: Some(json!({
                    "workspaceId": workspace_id,
                    "userId": user_id,
                })),
            }
        }
        "leaveTeam" | "cancelTeam" => {
            let workspace_id = request
                .workspace_id
                .take()
                .ok_or_else(|| ERR_INVALID.to_string())?;
            billing_team_bounded_id(&workspace_id)?;
            BillingTeamCall {
                method: BillingTeamHttp::Post,
                path: if op == "leaveTeam" {
                    BILLING_TEAM_LEAVE_PATH.to_string()
                } else {
                    BILLING_TEAM_CANCEL_PATH.to_string()
                },
                body: Some(json!({ "workspaceId": workspace_id })),
            }
        }
        "updateSeats" => {
            let workspace_id = request
                .workspace_id
                .take()
                .ok_or_else(|| ERR_INVALID.to_string())?;
            billing_team_bounded_id(&workspace_id)?;
            let seats = billing_team_seats(
                request
                    .seats
                    .take()
                    .ok_or_else(|| ERR_INVALID.to_string())?,
            )?;
            BillingTeamCall {
                method: BillingTeamHttp::Post,
                path: BILLING_TEAM_SEATS_PATH.to_string(),
                body: Some(json!({
                    "workspaceId": workspace_id,
                    "seats": seats,
                })),
            }
        }
        _ => return Err(ERR_INVALID.to_string()),
    };
    Ok(call)
}

/// The `POST /api/devices/cert` body the webview built; Rust forwards it.
#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DeviceCertRequest {
    owner_id: String,
    device_id: String,
    device_public_key: String,
    owner_auth_pub: String,
    issued_at: u64,
    owner_proof: String,
    device_proof: String,
}

/// The `POST /api/devices/status` body; the signature is the credential.
#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DeviceStatusRequest {
    owner_id: String,
    device_id: String,
    timestamp: u64,
    signature: String,
}

/// Never log replies or failures: a certificate is a bearer capability, so
/// `Debug` exists for tests only.
#[derive(Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DeviceCertReply {
    cert: String,
    not_after: u64,
    enforced: bool,
}

#[derive(Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DeviceStatusReply {
    revoked: bool,
    revoked_at: Option<String>,
}

/// One allowlisted row of the native session list. The backend owns the
/// timestamps; no token or raw better-auth row crosses IPC.
#[derive(Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DeviceSessionRow {
    id: String,
    created_at: String,
    updated_at: String,
    expires_at: String,
    ip_address: Option<String>,
    user_agent: Option<String>,
    current: bool,
}

#[derive(Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DeviceSessionsReply {
    sessions: Vec<DeviceSessionRow>,
}

#[derive(Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DeviceSessionsRevokeReply {
    current: bool,
}

/// Stable device-route failure: `{ code, serverTime? }`, never backend text.
#[derive(Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DeviceFailure {
    code: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    server_time: Option<u64>,
}

impl DeviceFailure {
    fn code(code: impl Into<String>) -> Self {
        Self {
            code: code.into(),
            server_time: None,
        }
    }
}

impl From<String> for DeviceFailure {
    fn from(code: String) -> Self {
        Self::code(code)
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct DeviceErrorBody {
    error: String,
    server_time: Option<u64>,
}

#[derive(Deserialize)]
struct DeviceTokenSuccess {
    access_token: String,
}

#[derive(Debug, Deserialize)]
struct DeviceTokenError {
    error: String,
}

/// The native sign-in/sign-up success body. The token is the only credential;
/// the account fields come from the same response so the caller never guesses
/// an identity or re-reads it over a second request.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PasswordSessionBody {
    token: String,
    user_id: String,
    entitled: bool,
}

/// The native endpoint's failure body. Only the machine code is read; the
/// message, if any, is never returned, logged, or compared as text. The struct
/// is deliberately not `Debug`, so a response body cannot be printed by
/// accident.
#[derive(Deserialize)]
struct PasswordErrorBody {
    #[serde(default)]
    error: Option<String>,
}

/// A sign-up that has not created a session yet.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PasswordVerificationBody {
    #[serde(default)]
    verification_required: bool,
}

#[derive(Debug, Deserialize)]
struct SessionBody {
    user: Option<SessionUser>,
}

#[derive(Debug, Deserialize)]
struct SessionUser {
    id: Option<String>,
    entitled: Option<bool>,
    email: Option<String>,
    image: Option<String>,
}

#[derive(Deserialize)]
struct TokenBody {
    token: Option<String>,
}

struct PendingFlow {
    id: u64,
    device_code: String,
    interval: Duration,
    expires_at: Instant,
    cancel: watch::Sender<bool>,
    waiting: bool,
}

impl PendingFlow {
    fn handle(&self) -> FlowHandle {
        FlowHandle {
            id: self.id,
            device_code: self.device_code.clone(),
            interval: self.interval,
            expires_at: self.expires_at,
            cancel: self.cancel.subscribe(),
        }
    }

    fn cancel(&self) {
        let _ = self.cancel.send(true);
    }
}

struct FlowHandle {
    id: u64,
    device_code: String,
    interval: Duration,
    expires_at: Instant,
    cancel: watch::Receiver<bool>,
}

impl FlowHandle {
    fn is_cancelled(&self) -> bool {
        *self.cancel.borrow()
    }
}

struct CachedJwt {
    token: String,
    valid_until: Instant,
}

/// One Google handoff in flight. Only the newest attempt may be claimed, and
/// the verifier never leaves this struct except as a claim request body.
struct PendingOAuth {
    /// The attempt epoch this handoff was started under. A claim only stores a
    /// session while this is still the newest attempt.
    attempt: u64,
    verifier: String,
    /// The start URL this handoff was built for. The auth surface opens exactly
    /// this value; the renderer never supplies a URL of its own.
    url: String,
    /// The loopback listener, when this platform uses one. Dropping it aborts
    /// the accept loop, so a claim, cancel, or new begin ends it too.
    loopback: Option<crate::oauth_loopback::LoopbackReturn>,
    expires_at: Instant,
}

pub struct M1AuthService<H: AuthHttp, S: TokenStore> {
    http: H,
    tokens: S,
    /// The configured API origin, so the Google start URL is built against the
    /// same deployment the HTTP client talks to. Never taken from JavaScript.
    api_base: String,
    pending: Mutex<Option<PendingFlow>>,
    oauth: Mutex<Option<PendingOAuth>>,
    jwt_cache: Mutex<Option<CachedJwt>>,
    next_flow_id: AtomicU64,
    /// The newest password attempt. A command refuses to save a session when a
    /// newer attempt has begun, so a late result cannot outlive the UI run that
    /// asked for it.
    attempt_epoch: std::sync::Mutex<u64>,
}

impl<H: AuthHttp, S: TokenStore> M1AuthService<H, S> {
    pub fn new(http: H, tokens: S) -> Self {
        Self {
            http,
            tokens,
            api_base: api_origin(dev_origin_enabled()),
            pending: Mutex::new(None),
            oauth: Mutex::new(None),
            jwt_cache: Mutex::new(None),
            next_flow_id: AtomicU64::new(0),
            attempt_epoch: std::sync::Mutex::new(0),
        }
    }

    /// Starts a new password attempt and returns its epoch. Every later
    /// attempt bumps the epoch; only the newest may store a session.
    ///
    /// Bumping also discards the stored session. A save that completed just
    /// before the bump would otherwise leave a live token while the UI has
    /// already moved on.
    pub async fn begin_attempt(&self) -> u64 {
        let epoch = self.take_next_attempt();
        self.discard_session().await;
        epoch
    }

    /// Bumps the epoch without touching the store. Cancel and sign-out use it
    /// so a late result from any mechanism is refused.
    fn take_next_attempt(&self) -> u64 {
        let mut epoch = self.attempt_epoch();
        *epoch += 1;
        *epoch
    }

    fn attempt_epoch(&self) -> std::sync::MutexGuard<'_, u64> {
        self.attempt_epoch
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    fn attempt_is_current(&self, attempt: u64) -> bool {
        *self.attempt_epoch() == attempt
    }

    /// The current epoch, tagged onto a launch callback so it cannot be spent
    /// by a later attempt.
    pub fn attempt_epoch_value(&self) -> u64 {
        *self.attempt_epoch()
    }

    /// Best-effort removal of any stored session. The credential store is the
    /// only place a stale token could outlive the signed-out gate.
    async fn discard_session(&self) {
        let _ = self.tokens.delete();
        self.jwt_cache.lock().await.take();
    }

    /// Discards the session only while `attempt` is still the newest, so a
    /// stale failure cannot delete a newer sign-in's token. The epoch is held
    /// across the delete, exactly like the save path.
    async fn discard_current_attempt(&self, attempt: u64) {
        {
            let epoch = self.attempt_epoch();
            if *epoch != attempt {
                return;
            }
            let _ = self.tokens.delete();
        }
        self.jwt_cache.lock().await.take();
    }

    pub async fn device_begin(&self) -> Result<DeviceBegin, String> {
        let id = self.next_flow_id.fetch_add(1, Ordering::Relaxed) + 1;
        let reply = self
            .http
            .post_json(
                DEVICE_CODE_PATH,
                &json!({ "client_id": DEVICE_CLIENT_ID }),
                None,
            )
            .await?;
        if reply.status == 401 {
            return Err(ERR_SIGNED_OUT.to_string());
        }
        if !reply.is_success() {
            return Err(ERR_UNAVAILABLE.to_string());
        }

        let parsed: DeviceCodeResponse =
            serde_json::from_slice(&reply.body).map_err(|_| ERR_INVALID_RESPONSE.to_string())?;
        if parsed.device_code.is_empty() || parsed.user_code.is_empty() {
            return Err(ERR_INVALID_RESPONSE.to_string());
        }
        if !verification_uri_allowed(&parsed.verification_uri, dev_origin_enabled()) {
            return Err(ERR_INVALID_RESPONSE.to_string());
        }

        let expires_in = parsed.expires_in.clamp(1, DEVICE_FLOW_TTL_SECONDS);
        let interval_seconds = parsed.interval.clamp(1, DEVICE_INTERVAL_MAX_SECONDS);
        let interval = Duration::from_secs(interval_seconds);
        let expires_at = Instant::now() + Duration::from_secs(expires_in);

        let flow = PendingFlow {
            id,
            device_code: parsed.device_code,
            interval,
            expires_at,
            cancel: watch::channel(false).0,
            waiting: false,
        };

        let mut pending = self.pending.lock().await;
        if pending.as_ref().is_some_and(|current| current.id > id) {
            return Err(ERR_STATE.to_string());
        }
        if let Some(older) = pending.take() {
            older.cancel();
        }
        *pending = Some(flow);

        Ok(DeviceBegin {
            user_code: parsed.user_code,
            verification_uri: parsed.verification_uri,
            expires_in,
            interval: interval.as_secs(),
        })
    }

    pub async fn device_wait(&self) -> Result<NativeSession, String> {
        let handle = {
            let mut pending = self.pending.lock().await;
            let flow = pending
                .as_mut()
                .ok_or_else(|| ERR_NOT_PENDING.to_string())?;
            if flow.waiting {
                return Err(ERR_ALREADY_WAITING.to_string());
            }
            if Instant::now() >= flow.expires_at {
                let expired = pending
                    .take()
                    .expect("pending flow disappeared while locked");
                expired.cancel();
                return Err(ERR_EXPIRED.to_string());
            }
            flow.waiting = true;
            flow.handle()
        };

        let result = self.poll_device_flow(&handle).await;

        let mut pending = self.pending.lock().await;
        if pending
            .as_ref()
            .is_some_and(|current| current.id == handle.id)
        {
            *pending = None;
        }
        result
    }

    async fn poll_device_flow(&self, handle: &FlowHandle) -> Result<NativeSession, String> {
        let mut interval = handle.interval;
        loop {
            if handle.is_cancelled() {
                return Err(ERR_CANCELLED.to_string());
            }
            if Instant::now() >= handle.expires_at {
                return Err(ERR_EXPIRED.to_string());
            }

            let remaining = handle.expires_at.saturating_duration_since(Instant::now());
            if remaining.is_zero() {
                return Err(ERR_EXPIRED.to_string());
            }
            let mut cancelled = handle.cancel.clone();
            tokio::select! {
                _ = tokio::time::sleep(interval.min(remaining)) => {}
                changed = cancelled.changed() => {
                    let _ = changed;
                    return Err(ERR_CANCELLED.to_string());
                }
            }
            if handle.is_cancelled() {
                return Err(ERR_CANCELLED.to_string());
            }
            if Instant::now() >= handle.expires_at {
                return Err(ERR_EXPIRED.to_string());
            }

            let token_request = json!({
                "grant_type": DEVICE_GRANT_TYPE,
                "device_code": handle.device_code,
                "client_id": DEVICE_CLIENT_ID,
            });
            let reply = {
                let mut cancelled = handle.cancel.clone();
                tokio::select! {
                    result = self.http.post_json(DEVICE_TOKEN_PATH, &token_request, None) => result?,
                    changed = cancelled.changed() => {
                        let _ = changed;
                        return Err(ERR_CANCELLED.to_string());
                    }
                }
            };

            if reply.status == 401 {
                self.forget_session().await?;
                return Err(ERR_SIGNED_OUT.to_string());
            }

            if reply.is_success() {
                let token: DeviceTokenSuccess = serde_json::from_slice(&reply.body)
                    .map_err(|_| ERR_INVALID_RESPONSE.to_string())?;
                if token.access_token.is_empty() {
                    return Err(ERR_INVALID_RESPONSE.to_string());
                }
                if handle.is_cancelled() {
                    return Err(ERR_CANCELLED.to_string());
                }
                self.tokens
                    .save(&token.access_token)
                    .map_err(map_storage_error)?;
                self.jwt_cache.lock().await.take();
                return match self.lookup_session(&token.access_token).await? {
                    Some(session) => Ok(session),
                    None => Err(ERR_SIGNED_OUT.to_string()),
                };
            }

            match device_error_code(&reply.body).as_deref() {
                Some("authorization_pending") => continue,
                Some("slow_down") => {
                    interval = apply_slow_down(interval);
                    continue;
                }
                Some("access_denied") => return Err(ERR_DENIED.to_string()),
                Some("expired_token") | Some("invalid_grant") => {
                    return Err(ERR_EXPIRED.to_string());
                }
                _ => return Err(ERR_UNAVAILABLE.to_string()),
            }
        }
    }

    pub async fn cancel_device_flow(&self) -> Result<(), String> {
        let mut pending = self.pending.lock().await;
        if let Some(flow) = pending.take() {
            flow.cancel();
        }
        Ok(())
    }

    /// Starts a Google handoff. The verifier is generated here and stays here;
    /// the webview receives only the URL to open. A second begin replaces the
    /// first and takes a new attempt epoch, so neither an abandoned browser tab
    /// nor a claim that resolves late can store a session.
    pub async fn oauth_begin(
        &self,
        dispatch: impl Fn(String) + Send + 'static,
    ) -> Result<OAuthBegin, String> {
        let attempt = self.begin_attempt().await;
        let verifier = new_oauth_verifier()?;
        let challenge = oauth_challenge(&verifier);
        // Bind before the browser opens, so the port the service is told about
        // is already listening when the redirect arrives.
        let loopback = if OAUTH_LOOPBACK {
            Some(
                crate::oauth_loopback::start(
                    crate::oauth_loopback::Callback::Auth,
                    |_| true,
                    dispatch,
                )
                .map_err(|_| ERR_UNAVAILABLE.to_string())?,
            )
        } else {
            None
        };
        let redirect = match (&loopback, cfg!(target_os = "ios")) {
            (Some(loopback), _) => Some(loopback.url.as_str()),
            (None, true) => Some(OAUTH_SESSION_RETURN),
            (None, false) => None,
        };
        let url = oauth_start_url(&self.api_base, &challenge, OAUTH_PLATFORM, redirect);
        let mut oauth = self.oauth.lock().await;
        *oauth = Some(PendingOAuth {
            attempt,
            verifier,
            url: url.clone(),
            loopback,
            expires_at: Instant::now() + OAUTH_ATTEMPT_TTL,
        });
        Ok(OAuthBegin { url })
    }

    /// The start URL of the unexpired handoff, if one is waiting. The renderer
    /// cannot name a different URL: the shell opens only what it built.
    pub async fn pending_oauth_url(&self) -> Option<String> {
        self.oauth
            .lock()
            .await
            .as_ref()
            .filter(|pending| Instant::now() < pending.expires_at)
            .map(|pending| pending.url.clone())
    }

    /// Completes a Google handoff from the deep link. The grant is worthless
    /// without the verifier this module kept, so the claim is the only place an
    /// OAuth session token is obtained. The URL is validated before the attempt
    /// is consumed, so a malformed link cannot destroy a live sign-in. The
    /// attempt is consumed before any network call: a retry needs a new begin,
    /// never a second claim.
    pub async fn oauth_claim(&self, callback_url: &str) -> Result<NativeSession, String> {
        let callback = parse_oauth_callback(callback_url)?;
        let pending = self.oauth.lock().await.take();
        let Some(pending) = pending else {
            return Err(ERR_EXPIRED.to_string());
        };
        if Instant::now() >= pending.expires_at {
            return Err(ERR_EXPIRED.to_string());
        }

        let grant = match callback {
            OAuthCallback::Grant(grant) => grant,
            OAuthCallback::Error(code) => {
                self.discard_current_attempt(pending.attempt).await;
                return Err(oauth_callback_error(&code));
            }
        };

        let body = json!({ "grant": grant, "verifier": pending.verifier });
        let reply = match self.http.post_json(OAUTH_CLAIM_PATH, &body, None).await {
            Ok(reply) => reply,
            Err(_) => {
                self.discard_current_attempt(pending.attempt).await;
                return Err(ERR_UNAVAILABLE.to_string());
            }
        };
        if !reply.is_success() {
            self.discard_current_attempt(pending.attempt).await;
            return Err(oauth_claim_failure(&reply));
        }

        let parsed: OAuthClaimBody = match serde_json::from_slice::<OAuthClaimBody>(&reply.body) {
            Ok(parsed) if !parsed.token.is_empty() && !parsed.user_id.is_empty() => parsed,
            _ => {
                self.discard_current_attempt(pending.attempt).await;
                return Err(ERR_UNKNOWN.to_string());
            }
        };
        // Same guard as the password path: a claim that resolves after cancel,
        // unmount, another begin, or a parallel password sign-in must not save.
        self.store_password_session(
            (
                parsed.token,
                NativeSession {
                    user_id: parsed.user_id,
                    entitled: parsed.entitled,
                    email: None,
                    image: None,
                },
            ),
            pending.attempt,
        )
        .await
    }

    /// Abandons the in-flight handoff. The verifier is dropped with it and the
    /// epoch moves on, so a claim on the wire cannot store a session. A claim
    /// that already stored one before the bump is deleted under the same guard,
    /// so a cancel never leaves a token for the next launch to restore.
    pub async fn cancel_oauth_flow(&self) -> Result<(), String> {
        self.oauth.lock().await.take();
        let epoch = self.take_next_attempt();
        self.discard_current_attempt(epoch).await;
        Ok(())
    }

    /// The epoch of an unexpired handoff waiting for its callback.
    pub async fn oauth_pending_attempt(&self) -> Option<u64> {
        self.oauth
            .lock()
            .await
            .as_ref()
            .filter(|pending| Instant::now() < pending.expires_at)
            .map(|pending| pending.attempt)
    }

    pub async fn session(&self) -> Result<Option<NativeSession>, String> {
        let Some(token) = self.load_token()? else {
            return Ok(None);
        };
        self.lookup_session(&token).await
    }

    /// Email and password sign-in against the native auth endpoints. The
    /// request carries no `Origin` and no bearer: this is the credential, and
    /// the shell must not look like a browser session. The response body holds
    /// the session token and the account fields, so a 2xx without them is a
    /// failure, never an empty success.
    pub async fn password_sign_in(
        &self,
        email: &str,
        password: &str,
        attempt: u64,
    ) -> Result<NativeSession, String> {
        self.start_password_attempt(attempt).await?;
        let body = password_request_body(email, password, None)?;
        // A transport failure, a malformed reply, and a 5xx are one outcome to
        // the user: the credential did not reach the service.
        let reply = self
            .http
            .post_json(NATIVE_SIGN_IN_PATH, &body, None)
            .await
            .map_err(|_| ERR_UNAVAILABLE.to_string())?;
        if !reply.is_success() {
            self.discard_session().await;
            return Err(password_failure(reply.status, &reply));
        }
        let parsed = match password_session(&reply.body) {
            Ok(parsed) => parsed,
            Err(code) => {
                self.discard_session().await;
                return Err(code);
            }
        };
        self.store_password_session(parsed, attempt).await
    }

    /// Email, password, and display name. With verification enabled the service
    /// returns success with `verificationRequired` and no token; the caller
    /// shows the verification state and nothing is stored.
    pub async fn password_sign_up(
        &self,
        email: &str,
        password: &str,
        name: &str,
        attempt: u64,
    ) -> Result<NativePasswordSignUp, String> {
        self.start_password_attempt(attempt).await?;
        let body = password_request_body(email, password, Some(name))?;
        let reply = self
            .http
            .post_json(NATIVE_SIGN_UP_PATH, &body, None)
            .await
            .map_err(|_| ERR_UNAVAILABLE.to_string())?;
        if !reply.is_success() {
            self.discard_session().await;
            return Err(password_failure(reply.status, &reply));
        }
        let verification: PasswordVerificationBody =
            serde_json::from_slice(&reply.body).map_err(|_| ERR_UNAVAILABLE.to_string())?;
        if verification.verification_required {
            return Ok(NativePasswordSignUp::VerificationRequired);
        }
        let parsed = match password_session(&reply.body) {
            Ok(parsed) => parsed,
            Err(code) => {
                self.discard_session().await;
                return Err(code);
            }
        };
        self.store_password_session(parsed, attempt)
            .await
            .map(NativePasswordSignUp::Session)
    }

    /// Mails a reset link. The endpoint is public and returns the same success
    /// for a known and an unknown address, so this never varies its result by
    /// account existence. The link opens on the web origin; its token cannot
    /// return to a `tauri://` page.
    pub async fn password_request_reset(&self, email: &str) -> Result<(), String> {
        let email = email.trim();
        if email.is_empty() || email.len() > MAX_EMAIL_BYTES {
            return Err(ERR_INVALID.to_string());
        }
        let reply = self
            .http
            .post_json(
                REQUEST_PASSWORD_RESET_PATH,
                &json!({ "email": email }),
                None,
            )
            .await
            .map_err(|_| ERR_UNAVAILABLE.to_string())?;
        match reply.status {
            429 => Err(ERR_RATE_LIMITED.to_string()),
            status if (200..300).contains(&status) => Ok(()),
            _ => Err(ERR_UNAVAILABLE.to_string()),
        }
    }

    /// Re-sends the verification link for an address the service already
    /// registered. The route is public: no cookie and no bearer. It answers
    /// uniformly, so a success never reveals whether the address exists or
    /// whether mail was delivered. The address and the reply are not logged.
    pub async fn password_resend_verification(&self, email: &str) -> Result<(), String> {
        let email = email.trim();
        if email.is_empty() || email.len() > MAX_EMAIL_BYTES {
            return Err(ERR_INVALID.to_string());
        }
        let reply = self
            .http
            .post_json(RESEND_VERIFICATION_PATH, &json!({ "email": email }), None)
            .await
            .map_err(|_| ERR_UNAVAILABLE.to_string())?;
        if reply.is_success() {
            return Ok(());
        }
        Err(resend_verification_failure(reply.status, &reply))
    }

    /// Refuses a stale attempt before any network or store work, then clears
    /// the stored session so a failed attempt cannot leave the previous account
    /// restorable from the signed-out gate.
    async fn start_password_attempt(&self, attempt: u64) -> Result<(), String> {
        if !self.attempt_is_current(attempt) {
            return Err(ERR_CANCELLED.to_string());
        }
        self.forget_session().await
    }

    /// Saves the token the service just issued and returns the account it
    /// reported. The epoch is checked and the save performed under one lock, so
    /// a newer attempt can never be overwritten by this one. A refusal deletes
    /// nothing.
    async fn store_password_session(
        &self,
        (token, session): (String, NativeSession),
        attempt: u64,
    ) -> Result<NativeSession, String> {
        {
            let epoch = self.attempt_epoch();
            if *epoch != attempt {
                return Err(ERR_CANCELLED.to_string());
            }
            self.tokens.save(&token).map_err(map_storage_error)?;
        }
        self.jwt_cache.lock().await.take();
        Ok(session)
    }

    async fn lookup_session(&self, token: &str) -> Result<Option<NativeSession>, String> {
        let reply = self.http.get(SESSION_PATH, token).await?;
        if reply.status == 401 {
            self.forget_session().await?;
            return Ok(None);
        }
        if !reply.is_success() {
            return Err(ERR_UNAVAILABLE.to_string());
        }

        let value: Value =
            serde_json::from_slice(&reply.body).map_err(|_| ERR_INVALID_RESPONSE.to_string())?;
        if value.is_null() {
            self.forget_session().await?;
            return Ok(None);
        }

        let body: SessionBody =
            serde_json::from_value(value).map_err(|_| ERR_INVALID_RESPONSE.to_string())?;
        let Some(user) = body.user else {
            self.forget_session().await?;
            return Ok(None);
        };
        let Some(user_id) = user.id.filter(|id| !id.is_empty()) else {
            return Err(ERR_INVALID_RESPONSE.to_string());
        };
        Ok(Some(NativeSession {
            user_id,
            entitled: user.entitled.unwrap_or(false),
            email: user.email.and_then(session_email),
            image: user.image.and_then(session_image),
        }))
    }

    pub async fn token(&self) -> Result<NativeToken, String> {
        let Some(session_token) = self.load_token()? else {
            return Err(ERR_SIGNED_OUT.to_string());
        };
        if let Some(token) = self.cached_jwt().await {
            return Ok(NativeToken { token });
        }

        // The entitlement token endpoint is GET only, with no request body.
        let reply = self
            .http
            .get(ENTITLEMENT_TOKEN_PATH, &session_token)
            .await?;
        match reply.status {
            401 => {
                self.forget_session().await?;
                return Err(ERR_SIGNED_OUT.to_string());
            }
            402 => return Err(ERR_NOT_ENTITLED.to_string()),
            503 => return Err(ERR_UNAVAILABLE.to_string()),
            _ if !reply.is_success() => return Err(ERR_UNAVAILABLE.to_string()),
            _ => {}
        }

        let body: TokenBody =
            serde_json::from_slice(&reply.body).map_err(|_| ERR_INVALID_RESPONSE.to_string())?;
        let Some(token) = body.token.filter(|token| is_entitlement_token(token)) else {
            return Err(ERR_INVALID_RESPONSE.to_string());
        };

        if let Some(valid_until) = entitlement_cache_deadline(&token) {
            *self.jwt_cache.lock().await = Some(CachedJwt {
                token: token.clone(),
                valid_until,
            });
        }
        Ok(NativeToken { token })
    }

    /// Mints a fresh control JWT with the keychain session token. Nothing is
    /// cached: the relay verifies each token on connect, and the session token
    /// never crosses IPC.
    pub async fn control_token(&self) -> Result<NativeToken, String> {
        let Some(session_token) = self.load_token()? else {
            return Err(ERR_SIGNED_OUT.to_string());
        };
        let reply = self.http.get(CONTROL_TOKEN_PATH, &session_token).await?;
        match reply.status {
            401 => {
                self.forget_session().await?;
                return Err(ERR_SIGNED_OUT.to_string());
            }
            402 => return Err(ERR_NOT_ENTITLED.to_string()),
            503 => return Err(ERR_UNAVAILABLE.to_string()),
            _ if !reply.is_success() => return Err(ERR_UNAVAILABLE.to_string()),
            _ => {}
        }

        let body: TokenBody =
            serde_json::from_slice(&reply.body).map_err(|_| ERR_INVALID_RESPONSE.to_string())?;
        let Some(token) = body.token.filter(|token| !token.trim().is_empty()) else {
            return Err(ERR_INVALID_RESPONSE.to_string());
        };
        Ok(NativeToken { token })
    }

    /// Mint or challenge a relay pass with the keychain session token. Only the
    /// two pass paths are reachable; the token never enters the webview.
    pub async fn pass_fetch(&self, request: PassFetchRequest) -> Result<PassFetchReply, String> {
        if request.path != "/api/relay/pass" && request.path != "/api/relay/pass/challenge" {
            return Err(ERR_STATE.to_string());
        }
        let Some(token) = self.load_token()? else {
            return Err(ERR_SIGNED_OUT.to_string());
        };
        let reply = match request.method.to_ascii_uppercase().as_str() {
            "GET" => self.http.get(&request.path, &token).await?,
            "POST" => {
                let body = request
                    .body
                    .ok_or_else(|| ERR_INVALID_RESPONSE.to_string())?;
                let value: Value =
                    serde_json::from_str(&body).map_err(|_| ERR_INVALID_RESPONSE.to_string())?;
                self.http
                    .post_json(&request.path, &value, Some(&token))
                    .await?
            }
            _ => return Err(ERR_STATE.to_string()),
        };
        if reply.status == 401 {
            self.forget_session().await?;
            return Err(ERR_SIGNED_OUT.to_string());
        }
        let body = String::from_utf8(reply.body).map_err(|_| ERR_INVALID_RESPONSE.to_string())?;
        Ok(PassFetchReply {
            status: reply.status,
            body,
        })
    }

    /// Fetch a workspace route with the keychain bearer token. Only the four
    /// backend workspace paths are reachable, with their exact methods and JSON
    /// body shapes; the token never enters the webview. A 401 discards the
    /// stored session and answers `signed-out`.
    pub async fn workspace_fetch(
        &self,
        request: WorkspaceFetchRequest,
    ) -> Result<WorkspaceFetchReply, String> {
        self.workspace_fetch_with_budget(request, WORKSPACE_REQUEST_TIMEOUT)
            .await
    }

    async fn workspace_fetch_with_budget(
        &self,
        request: WorkspaceFetchRequest,
        budget: Duration,
    ) -> Result<WorkspaceFetchReply, String> {
        let action = validate_workspace_request(&request)?;
        let Some(token) = self.load_token()? else {
            return Err(ERR_SIGNED_OUT.to_string());
        };
        let reply = tokio::time::timeout(budget, async {
            match action {
                WorkspaceAction::GetState => self.http.get(WORKSPACE_STATE_PATH, &token).await,
                WorkspaceAction::Reset => self.http.post_empty(WORKSPACE_RESET_PATH, &token).await,
                WorkspaceAction::Claim(body) => {
                    self.http
                        .post_json(WORKSPACE_CLAIM_PATH, &body, Some(&token))
                        .await
                }
                WorkspaceAction::Device(body) => {
                    self.http
                        .post_json(WORKSPACE_DEVICE_PATH, &body, Some(&token))
                        .await
                }
            }
        })
        .await
        .map_err(|_| ERR_UNAVAILABLE.to_string())?;
        let reply = reply.map_err(workspace_http_error)?;
        if reply.status == 401 {
            self.discard_session().await;
            return Err(ERR_SIGNED_OUT.to_string());
        }
        if reply.body.len() > MAX_RESPONSE_BYTES {
            return Err(ERR_INVALID_RESPONSE.to_string());
        }
        let body = String::from_utf8(reply.body).map_err(|_| ERR_INVALID_RESPONSE.to_string())?;
        Ok(WorkspaceFetchReply {
            status: reply.status,
            body,
        })
    }

    /// Read the billing overview with the keychain bearer. The backend still
    /// owns the payload allowlist; Rust only relays status and UTF-8 text.
    pub async fn billing_overview(&self) -> Result<BillingFetchReply, String> {
        let Some(token) = self.load_token()? else {
            return Err(ERR_SIGNED_OUT.to_string());
        };
        let reply = self.http.get(BILLING_OVERVIEW_PATH, &token).await?;
        if reply.status == 401 {
            self.discard_session().await;
            return Err(ERR_SIGNED_OUT.to_string());
        }
        let body = String::from_utf8(reply.body).map_err(|_| ERR_INVALID_RESPONSE.to_string())?;
        Ok(BillingFetchReply {
            status: reply.status,
            body,
        })
    }

    /// Create a checkout for the selected public plan with the keychain
    /// bearer. The plan, cycle, and currency are checked before any HTTP
    /// request; the raw status and body are relayed for the webview allowlist.
    pub async fn billing_checkout(
        &self,
        request: BillingCheckoutRequest,
    ) -> Result<BillingFetchReply, String> {
        validate_billing_checkout(&request)?;
        let Some(token) = self.load_token()? else {
            return Err(ERR_SIGNED_OUT.to_string());
        };
        let body = json!({
            "plan": request.plan,
            "cycle": request.cycle,
            "currency": request.currency,
        });
        let reply = self
            .http
            .post_json(BILLING_CHECKOUT_PATH, &body, Some(&token))
            .await?;
        if reply.status == 401 {
            self.discard_session().await;
            return Err(ERR_SIGNED_OUT.to_string());
        }
        let body = String::from_utf8(reply.body).map_err(|_| ERR_INVALID_RESPONSE.to_string())?;
        Ok(BillingFetchReply {
            status: reply.status,
            body,
        })
    }

    /// Forward a store purchase credential to the pinned backend with the
    /// keychain bearer. Channel, product id, and credential shape are checked
    /// before any HTTP request; errors never echo the credential.
    pub async fn billing_store_link(
        &self,
        request: BillingStoreLinkRequest,
    ) -> Result<BillingFetchReply, String> {
        let (path, body) = match request.channel.as_str() {
            "app_store" => {
                validate_billing_store_link(&request.product_id, &request.credential)?;
                (
                    BILLING_APPLE_STORE_PATH,
                    json!({
                        "productId": request.product_id,
                        "signedTransactionInfo": request.credential,
                    }),
                )
            }
            "google_play" => {
                validate_billing_store_link(&request.product_id, &request.credential)?;
                (
                    BILLING_GOOGLE_STORE_PATH,
                    json!({
                        "productId": request.product_id,
                        "purchaseToken": request.credential,
                    }),
                )
            }
            _ => return Err(ERR_INVALID.to_string()),
        };
        let Some(token) = self.load_token()? else {
            return Err(ERR_SIGNED_OUT.to_string());
        };
        let reply = self.http.post_json(path, &body, Some(&token)).await?;
        if reply.status == 401 {
            self.discard_session().await;
            return Err(ERR_SIGNED_OUT.to_string());
        }
        let body = String::from_utf8(reply.body).map_err(|_| ERR_INVALID_RESPONSE.to_string())?;
        Ok(BillingFetchReply {
            status: reply.status,
            body,
        })
    }

    /// Forward one Team billing operation with the keychain bearer. Every
    /// operation and field is validated before any HTTP; Rust owns the URL,
    /// method, and JSON body. The raw status and body are relayed for the
    /// webview allowlist; errors never echo a token, email, or workspace name.
    pub async fn billing_team_request(
        &self,
        request: BillingTeamRequest,
    ) -> Result<BillingFetchReply, String> {
        let call = build_billing_team_call(request)?;
        let Some(token) = self.load_token()? else {
            return Err(ERR_SIGNED_OUT.to_string());
        };
        let reply = match (call.method, call.body) {
            (BillingTeamHttp::Get, None) => self.http.get(&call.path, &token).await?,
            (BillingTeamHttp::Post, Some(body)) => {
                self.http.post_json(&call.path, &body, Some(&token)).await?
            }
            _ => return Err(ERR_INVALID.to_string()),
        };
        if reply.status == 401 {
            self.discard_session().await;
            return Err(ERR_SIGNED_OUT.to_string());
        }
        let body = String::from_utf8(reply.body).map_err(|_| ERR_INVALID_RESPONSE.to_string())?;
        Ok(BillingFetchReply {
            status: reply.status,
            body,
        })
    }

    /// Forward one feedback report with the keychain bearer. Every field is
    /// validated and trimmed before any HTTP; Rust owns the URL, method, and
    /// exact JSON body. Only the HTTP status is returned and no response body
    /// is read or exposed. A 401 discards the stored session.
    pub async fn feedback_submit(&self, request: FeedbackSubmitRequest) -> Result<u16, String> {
        let body = feedback_submit_body(request)?;
        let Some(token) = self.load_token()? else {
            return Err(ERR_SIGNED_OUT.to_string());
        };
        let reply = self
            .http
            .post_json(FEEDBACK_PATH, &body, Some(&token))
            .await?;
        if reply.status == 401 {
            self.discard_session().await;
            return Err(ERR_SIGNED_OUT.to_string());
        }
        Ok(reply.status)
    }

    /// List the signed-in account's sessions with the keychain bearer. This is
    /// the native counterpart of the web `/sessions` list; only the allowlisted
    /// row shape leaves Rust.
    pub async fn device_sessions(&self) -> Result<DeviceSessionsReply, String> {
        let Some(token) = self.load_token()? else {
            return Err(ERR_SIGNED_OUT.to_string());
        };
        let reply = self.http.get(DEVICE_SESSIONS_PATH, &token).await?;
        if reply.status == 401 {
            self.forget_session().await?;
            return Err(ERR_SIGNED_OUT.to_string());
        }
        if !reply.is_success() {
            return Err(session_status_error(reply.status));
        }

        let parsed: DeviceSessionsReply =
            serde_json::from_slice(&reply.body).map_err(|_| ERR_INVALID_RESPONSE.to_string())?;
        if parsed.sessions.iter().any(|row| row.id.trim().is_empty()) {
            return Err(ERR_INVALID_RESPONSE.to_string());
        }
        Ok(parsed)
    }

    /// Revoke one session by its opaque id. A caller that revokes its own row
    /// loses the keychain token, so the UI must return to sign-in.
    pub async fn device_sessions_revoke(
        &self,
        session_id: String,
    ) -> Result<DeviceSessionsRevokeReply, String> {
        let id = session_id.trim();
        if id.is_empty() || id.len() > 255 {
            return Err(ERR_INVALID.to_string());
        }
        let Some(token) = self.load_token()? else {
            return Err(ERR_SIGNED_OUT.to_string());
        };
        let reply = self
            .http
            .post_json(
                DEVICE_SESSIONS_REVOKE_PATH,
                &json!({ "sessionId": id }),
                Some(&token),
            )
            .await?;
        if reply.status == 401 {
            self.forget_session().await?;
            return Err(ERR_SIGNED_OUT.to_string());
        }
        if !reply.is_success() {
            return Err(session_status_error(reply.status));
        }

        let value: Value =
            serde_json::from_slice(&reply.body).map_err(|_| ERR_INVALID_RESPONSE.to_string())?;
        if value.get("status").and_then(Value::as_bool) != Some(true) {
            return Err(ERR_INVALID_RESPONSE.to_string());
        }
        let current = value
            .get("current")
            .and_then(Value::as_bool)
            .ok_or_else(|| ERR_INVALID_RESPONSE.to_string())?;
        if current {
            self.forget_session().await?;
        }
        Ok(DeviceSessionsRevokeReply { current })
    }

    /// Attach the keychain bearer to the webview-built certificate body.
    pub async fn device_cert(
        &self,
        request: DeviceCertRequest,
    ) -> Result<DeviceCertReply, DeviceFailure> {
        let body = device_request_value(&request)?;
        let Some(token) = self.load_token()? else {
            return Err(DeviceFailure::code(ERR_SIGNED_OUT));
        };
        let reply = self
            .http
            .post_json(DEVICE_CERT_PATH, &body, Some(&token))
            .await?;
        if reply.status == 401 {
            self.forget_session().await?;
            return Err(DeviceFailure::code(ERR_AUTHORIZATION));
        }
        if !reply.is_success() {
            return Err(device_failure(&reply));
        }
        let parsed: DeviceCertReply = serde_json::from_slice(&reply.body)
            .map_err(|_| DeviceFailure::code(ERR_INVALID_RESPONSE))?;
        if !is_well_formed_cert(&parsed.cert)
            || parsed.not_after == 0
            || parsed.not_after.saturating_sub(request.issued_at)
                > DEVICE_CERT_TTL_SECONDS + DEVICE_CERT_TTL_SKEW_SECONDS
        {
            return Err(DeviceFailure::code(ERR_INVALID_RESPONSE));
        }
        Ok(parsed)
    }

    /// Ask the registry; the device signature is the credential.
    pub async fn device_status(
        &self,
        request: DeviceStatusRequest,
    ) -> Result<DeviceStatusReply, DeviceFailure> {
        let body = device_request_value(&request)?;
        let reply = self.http.post_json(DEVICE_STATUS_PATH, &body, None).await?;
        if !reply.is_success() {
            return Err(device_failure(&reply));
        }
        let parsed: DeviceStatusReply = serde_json::from_slice(&reply.body)
            .map_err(|_| DeviceFailure::code(ERR_INVALID_RESPONSE))?;
        if parsed.revoked_at.as_ref().is_some_and(|at| at.len() > 64) {
            return Err(DeviceFailure::code(ERR_INVALID_RESPONSE));
        }
        Ok(parsed)
    }

    async fn cached_jwt(&self) -> Option<String> {
        let mut cache = self.jwt_cache.lock().await;
        match cache.as_ref() {
            Some(cached) if Instant::now() < cached.valid_until => Some(cached.token.clone()),
            Some(_) => {
                *cache = None;
                None
            }
            None => None,
        }
    }

    pub async fn sign_out(&self) -> Result<(), String> {
        // Move the epoch first: a password or OAuth result already on the wire
        // must not store a session after this sign-out.
        let _ = self.take_next_attempt();
        if let Some(flow) = self.pending.lock().await.take() {
            flow.cancel();
        }
        self.oauth.lock().await.take();
        self.jwt_cache.lock().await.take();

        // Read before deleting; the session token is needed only in memory for
        // the best-effort revocation below.
        let token = self.tokens.load().ok().flatten();
        let deleted = self.tokens.delete();
        if let Some(token) = token {
            let _ = self
                .http
                .post_json(SIGN_OUT_PATH, &json!({}), Some(&token))
                .await;
        }
        deleted.map_err(map_storage_error)
    }

    fn load_token(&self) -> Result<Option<String>, String> {
        match self.tokens.load().map_err(map_storage_error)? {
            Some(token) if !token.is_empty() => Ok(Some(token)),
            Some(_) => Err(ERR_STORAGE.to_string()),
            None => Ok(None),
        }
    }

    async fn forget_session(&self) -> Result<(), String> {
        let deleted = self.tokens.delete();
        self.jwt_cache.lock().await.take();
        deleted.map_err(map_storage_error)
    }
}

impl<S: TokenStore> M1AuthService<ReqwestAuthHttp, S> {
    /// Builds the HTTP client around an already-constructed store. Android's
    /// store has no `Default`, so construction is store-parameterized.
    pub fn with_reqwest(store: S) -> Result<Self, String> {
        let api_base = api_origin(dev_origin_enabled());
        let origin = reqwest::Url::parse(&api_base).map_err(|_| ERR_STATE.to_string())?;
        let client = build_http_client()?;
        let mut service = Self::new(ReqwestAuthHttp::new(client, origin), store);
        service.api_base = api_base;
        Ok(service)
    }
}

#[cfg(not(target_os = "android"))]
impl M1AuthService<ReqwestAuthHttp, PlatformTokenStore> {
    pub fn platform() -> Result<Self, String> {
        Self::with_reqwest(PlatformTokenStore::default())
    }
}

/// What a valid callback carries: a grant to claim, or a stable error code.
/// Both the custom scheme and the Android App Link carry this.
enum OAuthCallback {
    Grant(String),
    Error(String),
}

/// Accepts exactly one of two shapes — the custom scheme and the Android App
/// Link — each with its own scheme, host, and path, and one of `grant` or
/// `error`. Any other parameter, a port, userinfo, or a fragment is a
/// different deep link and is refused as `state`.
fn parse_oauth_callback(value: &str) -> Result<OAuthCallback, String> {
    let url = reqwest::Url::parse(value).map_err(|_| ERR_STATE.to_string())?;
    let host_matches = |expected: &str| {
        url.host_str()
            .is_some_and(|host| host.eq_ignore_ascii_case(expected))
    };
    let shape_matches = match url.scheme() {
        OAUTH_CALLBACK_SCHEME => {
            host_matches(OAUTH_CALLBACK_HOST) && url.path() == OAUTH_CALLBACK_PATH
        }
        OAUTH_LINK_SCHEME => host_matches(OAUTH_LINK_HOST) && url.path() == OAUTH_LINK_PATH,
        // The loopback return carries the port the app bound; a bare scheme
        // host would be a different listener.
        OAUTH_LOOPBACK_SCHEME => {
            host_matches(OAUTH_LOOPBACK_HOST)
                && url.path() == OAUTH_LOOPBACK_PATH
                && url.port().is_some_and(|port| {
                    (OAUTH_LOOPBACK_MIN_PORT..=OAUTH_LOOPBACK_MAX_PORT).contains(&port)
                })
        }
        _ => false,
    };
    let port_ok = match url.scheme() {
        OAUTH_LOOPBACK_SCHEME => url.port().is_some(),
        _ => url.port().is_none(),
    };
    if !shape_matches
        || !port_ok
        || url.username() != ""
        || url.password().is_some()
        || url.fragment().is_some()
    {
        return Err(ERR_STATE.to_string());
    }

    let mut grant = None;
    let mut error = None;
    for (key, value) in url.query_pairs() {
        match key.as_ref() {
            "grant" => {
                if grant.is_some() {
                    return Err(ERR_STATE.to_string());
                }
                grant = Some(value.into_owned());
            }
            "error" => {
                if error.is_some() {
                    return Err(ERR_STATE.to_string());
                }
                error = Some(value.into_owned());
            }
            _ => return Err(ERR_STATE.to_string()),
        }
    }

    match (grant, error) {
        (Some(grant), None) if !grant.is_empty() && grant.len() <= MAX_OAUTH_GRANT_BYTES => {
            Ok(OAuthCallback::Grant(grant))
        }
        (None, Some(error)) if !error.is_empty() && error.len() <= 64 => {
            Ok(OAuthCallback::Error(error))
        }
        _ => Err(ERR_STATE.to_string()),
    }
}

/// Whether a URL is the callback this module can claim. Used to decide what
/// the shell keeps for a cold start.
pub(crate) fn is_oauth_callback_url(value: &str) -> bool {
    parse_oauth_callback(value).is_ok()
}

/// Callback error values the service forwards. Each is an allowlisted machine
/// code, never text. Linking refusals keep their identity so the gate can say
/// the Google account cannot be linked; retry-class values stay separate so a
/// second attempt is offered. Anything else collapses to `unknown`.
///
/// Kept identical to `OAUTH_LINK_FAILURE_CODES` and `OAUTH_RETRY_CODES` in
/// `src/adapters/native/m1OAuthSignIn.ts`; the TypeScript parity test fails on
/// drift.
const OAUTH_LINK_FAILURE_CODES: [&str; 7] = [
    "account_not_linked",
    "unable_to_link_account",
    "account_already_linked_to_different_user",
    "email_does_not_match",
    "email_not_found",
    "email_not_verified",
    "signup_disabled",
];
const OAUTH_RETRY_CODES: [&str; 11] = [
    "state_mismatch",
    "no_code",
    "no_callback_url",
    "invalid_code",
    "issuer_mismatch",
    "nonce_binding_missing",
    "unable_to_get_user_info",
    "unable_to_create_user",
    "unable_to_create_session",
    "unable_to_update_account",
    "oauth_provider_not_found",
];

/// The backend's redirect error values, narrowed to stable codes. Text is
/// never returned. `rate_limited` is a browser route that was throttled.
fn oauth_callback_error(code: &str) -> String {
    if OAUTH_LINK_FAILURE_CODES.contains(&code) || OAUTH_RETRY_CODES.contains(&code) {
        return code.to_string();
    }
    match code {
        // The browser reported a refusal, either spelling.
        "access_denied" | "denied" => ERR_DENIED,
        "unavailable" => ERR_UNAVAILABLE,
        "rate_limited" => ERR_RATE_LIMITED,
        _ => ERR_UNKNOWN,
    }
    .to_string()
}

/// The claim failure body's machine code. Never rendered or logged; compared
/// only. The struct is deliberately not `Debug`.
#[derive(Deserialize)]
struct OAuthClaimErrorBody {
    #[serde(default)]
    error: Option<String>,
}

/// Maps a rejected claim to one stable code. The body's machine code is read
/// first because `invalid_verifier` is the contract's answer even when the
/// transport status is not a 401; the status is the fallback.
fn oauth_claim_failure(reply: &HttpReply) -> String {
    let name = serde_json::from_slice::<OAuthClaimErrorBody>(&reply.body)
        .ok()
        .and_then(|body| body.error);
    match name.as_deref() {
        // The verifier did not match the grant: this attempt never owned it.
        Some("invalid_verifier") | Some("invalid_request") => ERR_UNKNOWN,
        Some("grant_not_found") | Some("grant_used") | Some("grant_expired") => ERR_EXPIRED,
        Some("rate_limited") => ERR_RATE_LIMITED,
        Some("unavailable") => ERR_UNAVAILABLE,
        _ => match reply.status {
            // A rejected claim is a protocol failure, not an outage.
            400 | 401 => ERR_UNKNOWN,
            404 | 409 | 410 => ERR_EXPIRED,
            429 => ERR_RATE_LIMITED,
            _ => ERR_UNAVAILABLE,
        },
    }
    .to_string()
}

/// 32 bytes of base64url: a 43-character PKCE verifier.
/// The start URL. The redirect value is either a loopback origin the service
/// checked, or the `session` marker; nothing else reaches this function.
fn oauth_start_url(
    api_base: &str,
    challenge: &str,
    platform: &str,
    redirect: Option<&str>,
) -> String {
    let mut url = format!(
        "{api_base}{OAUTH_START_PATH}?challenge={challenge}&client={OAUTH_CLIENT_ID}&platform={platform}"
    );
    if let Some(redirect) = redirect {
        url.push_str("&redirect=");
        url.push_str(redirect);
    }
    url
}

fn new_oauth_verifier() -> Result<String, String> {
    let mut bytes = [0_u8; 32];
    rand::thread_rng()
        .try_fill_bytes(&mut bytes)
        .map_err(|_| ERR_UNAVAILABLE.to_string())?;
    Ok(base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(bytes))
}

/// `base64url(sha256(verifier))`, the value the start URL carries.
fn oauth_challenge(verifier: &str) -> String {
    use sha2::{Digest, Sha256};
    let digest = Sha256::digest(verifier.as_bytes());
    base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(digest)
}

#[cfg(test)]
impl<H: AuthHttp, S: TokenStore> M1AuthService<H, S> {
    async fn oauth_verifier(&self) -> Option<String> {
        self.oauth
            .lock()
            .await
            .as_ref()
            .map(|pending| pending.verifier.clone())
    }

    async fn set_oauth_expiry(&self, expires_at: Instant) {
        if let Some(pending) = self.oauth.lock().await.as_mut() {
            pending.expires_at = expires_at;
        }
    }
}

/// The approval page is the only URL this response may send the browser to.
fn verification_uri_allowed(uri: &str, dev_flag: bool) -> bool {
    let Ok(parsed) = reqwest::Url::parse(uri) else {
        return false;
    };
    let Ok(expected) = reqwest::Url::parse(&format!("{}/device", web_origin(dev_flag))) else {
        return false;
    };
    parsed.origin() == expected.origin()
        && parsed.path() == "/device"
        && parsed.query().is_none()
        && parsed.username() == ""
        && parsed.password().is_none()
        && parsed.fragment().is_none()
}

fn apply_slow_down(current: Duration) -> Duration {
    let next = current.as_secs().saturating_add(5);
    Duration::from_secs(next.min(DEVICE_INTERVAL_MAX_SECONDS))
}

fn device_error_code(body: &[u8]) -> Option<String> {
    serde_json::from_slice::<DeviceTokenError>(body)
        .ok()
        .map(|error| error.error)
}

/// `dc1.<payload>.<signature>` in unpadded base64url: one safe path segment.
fn is_well_formed_cert(value: &str) -> bool {
    let base64url = |part: &str| {
        !part.is_empty()
            && part
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
    };
    let mut parts = value.split('.');
    matches!(
        (parts.next(), parts.next(), parts.next(), parts.next()),
        (Some("dc1"), Some(payload), Some(signature), None)
            if base64url(payload) && base64url(signature)
    )
}

/// Serializes the webview body and refuses anything over the cap before a
/// socket is opened.
fn device_request_value<T: Serialize>(request: &T) -> Result<Value, DeviceFailure> {
    let value =
        serde_json::to_value(request).map_err(|_| DeviceFailure::code(ERR_INVALID_RESPONSE))?;
    let size = serde_json::to_vec(&value)
        .map_err(|_| DeviceFailure::code(ERR_INVALID_RESPONSE))?
        .len();
    if size > MAX_DEVICE_REQUEST_BYTES {
        return Err(DeviceFailure::code(ERR_INVALID));
    }
    Ok(value)
}

/// Fixed codes for the session routes; the backend's body is never rendered.
fn session_status_error(status: u16) -> String {
    match status {
        400 => ERR_INVALID,
        404 => ERR_NOT_FOUND,
        429 => ERR_RATE_LIMITED,
        _ => ERR_UNAVAILABLE,
    }
    .to_string()
}

/// Builds the sign-in or sign-up body without echoing any field. Sizes are
/// bounded so a megabyte password never reaches a socket.
fn password_request_body(email: &str, password: &str, name: Option<&str>) -> Result<Value, String> {
    let email = email.trim();
    if email.is_empty() || email.len() > MAX_EMAIL_BYTES {
        return Err(ERR_INVALID.to_string());
    }
    if password.is_empty() || password.len() > MAX_PASSWORD_BYTES {
        return Err(ERR_INVALID.to_string());
    }
    match name {
        Some(name) => {
            let name = name.trim();
            if name.is_empty() || name.len() > MAX_NAME_BYTES {
                return Err(ERR_INVALID.to_string());
            }
            Ok(json!({ "email": email, "password": password, "name": name }))
        }
        None => Ok(json!({ "email": email, "password": password })),
    }
}

/// Reads the success body into the token and the session it describes. An
/// empty token or user id is not a session; a 2xx must carry both.
fn password_session(body: &[u8]) -> Result<(String, NativeSession), String> {
    let parsed: PasswordSessionBody =
        serde_json::from_slice(body).map_err(|_| ERR_UNAVAILABLE.to_string())?;
    if parsed.token.is_empty() || parsed.user_id.is_empty() {
        return Err(ERR_UNAVAILABLE.to_string());
    }
    Ok((
        parsed.token,
        NativeSession {
            user_id: parsed.user_id,
            entitled: parsed.entitled,
            email: None,
            image: None,
        },
    ))
}

/// Trims a session-body address and rejects an empty or oversized one. The
/// value stays display-only; it never reaches a request.
fn session_email(value: String) -> Option<String> {
    let trimmed = value.trim();
    if trimmed.is_empty() || trimmed.len() > MAX_EMAIL_BYTES {
        return None;
    }
    Some(trimmed.to_string())
}

/// Accepts only an HTTPS avatar URL. Anything else keeps the monogram rather
/// than letting a session body name an arbitrary scheme as an image source.
fn session_image(value: String) -> Option<String> {
    let trimmed = value.trim();
    if trimmed.len() > MAX_IMAGE_URL_BYTES || !trimmed.starts_with("https://") {
        return None;
    }
    Some(trimmed.to_string())
}

/// Maps a rejected credential reply to one stable code. The body is parsed for
/// its machine code only; nothing from it is returned or logged. The status is
/// a fallback when the body is absent or unreadable.
fn password_failure(status: u16, reply: &HttpReply) -> String {
    let name = serde_json::from_slice::<PasswordErrorBody>(&reply.body)
        .ok()
        .and_then(|body| body.error);
    match name.as_deref() {
        Some("invalid_credentials") => ERR_INVALID_CREDENTIALS,
        Some("email_unverified") => ERR_EMAIL_UNVERIFIED,
        Some("email_in_use") => ERR_EMAIL_IN_USE,
        Some("password_too_short") => ERR_PASSWORD_TOO_SHORT,
        Some("rate_limited") => ERR_RATE_LIMITED,
        _ => match status {
            401 => ERR_INVALID_CREDENTIALS,
            409 => ERR_EMAIL_IN_USE,
            429 => ERR_RATE_LIMITED,
            // A bare 403 is not proof that the address is unverified: a proxy
            // or WAF answers the same way. Only the body's explicit
            // `email_unverified` above may send the user to the inbox state.
            _ => ERR_UNAVAILABLE,
        },
    }
    .to_string()
}

/// Maps a rejected verification-mail request to one stable code. The body is
/// read for its machine code first; text is never returned or logged. A bare
/// 403 is a refusal to reauthenticate, not an unverified address.
fn resend_verification_failure(status: u16, reply: &HttpReply) -> String {
    let name = serde_json::from_slice::<PasswordErrorBody>(&reply.body)
        .ok()
        .and_then(|body| body.error);
    match name.as_deref() {
        Some("invalid_request") | Some("payload_too_large") => ERR_INVALID,
        Some("rate_limited") => ERR_RATE_LIMITED,
        Some("auth_unavailable") => ERR_UNAVAILABLE,
        Some("reauth_required") => ERR_UNKNOWN,
        _ => match status {
            400 | 413 => ERR_INVALID,
            403 => ERR_UNKNOWN,
            429 => ERR_RATE_LIMITED,
            _ => ERR_UNAVAILABLE,
        },
    }
    .to_string()
}

/// Maps a non-success device reply to one stable code. Backend text is only
/// compared, never returned; `clock_skew` is the one body datum that survives.
fn device_failure(reply: &HttpReply) -> DeviceFailure {
    let error = serde_json::from_slice::<DeviceErrorBody>(&reply.body).ok();
    let server_time = error.as_ref().and_then(|body| body.server_time);
    let name = error.as_ref().map(|body| body.error.as_str());
    match (reply.status, name) {
        (401, _) => DeviceFailure::code(ERR_AUTHORIZATION),
        (403, Some("device_revoked")) => DeviceFailure::code(ERR_DEVICE_REVOKED),
        (403, Some("owner_not_registered")) => DeviceFailure::code(ERR_OWNER_NOT_REGISTERED),
        (409, Some("device_owner_mismatch")) => DeviceFailure::code(ERR_DEVICE_OWNER_MISMATCH),
        (409, Some("device_limit")) => DeviceFailure::code(ERR_DEVICE_LIMIT),
        (400, Some("clock_skew")) => DeviceFailure {
            code: ERR_CLOCK_SKEW.to_string(),
            server_time,
        },
        (400 | 422, _) => DeviceFailure::code(ERR_INVALID),
        (429, _) => DeviceFailure::code(ERR_RATE_LIMITED),
        _ => DeviceFailure::code(ERR_UNAVAILABLE),
    }
}

fn map_storage_error(error: String) -> String {
    if error == ERR_STORAGE_UNAVAILABLE || error == ERR_UNAVAILABLE {
        error
    } else {
        ERR_STORAGE.to_string()
    }
}

/// The entitlement token wire shape: `base64url(payload) "." base64url(sig)`,
/// where the signature is one Ed25519 signature (64 bytes).
fn is_entitlement_token(token: &str) -> bool {
    let mut parts = token.split('.');
    let (Some(payload), Some(signature), None) = (parts.next(), parts.next(), parts.next()) else {
        return false;
    };
    if payload.is_empty() || signature.is_empty() {
        return false;
    }
    let engine = base64::engine::general_purpose::URL_SAFE_NO_PAD;
    engine.decode(payload).is_ok()
        && engine
            .decode(signature)
            .is_ok_and(|bytes| bytes.len() == 64)
}

fn entitlement_cache_deadline(token: &str) -> Option<Instant> {
    let mut parts = token.split('.');
    let payload = parts.next()?;
    let _signature = parts.next()?;
    if parts.next().is_some() {
        return None;
    }
    let decoded = base64::engine::general_purpose::URL_SAFE_NO_PAD
        .decode(payload)
        .or_else(|_| base64::engine::general_purpose::URL_SAFE.decode(payload))
        .ok()?;
    let value: Value = serde_json::from_slice(&decoded).ok()?;
    let expires_at = value.get("exp")?.as_u64()?;
    let now = SystemTime::now().duration_since(UNIX_EPOCH).ok()?.as_secs();
    if expires_at <= now.saturating_add(JWT_CACHE_MARGIN_SECONDS) {
        return None;
    }
    Instant::now().checked_add(Duration::from_secs(
        expires_at - now - JWT_CACHE_MARGIN_SECONDS,
    ))
}

/// Process-wide state managed by Tauri. Desktop, Apple, Windows, and Linux
/// build the service eagerly at construction; Android builds it once on first
/// use so it can wait for the native plugin handle. A permanent construction
/// error is cached; a missing handle is not.
pub struct M1AuthState<S: TokenStore = PlatformTokenStore> {
    service: OnceLock<M1AuthService<ReqwestAuthHttp, S>>,
    init_error: OnceLock<String>,
    /// The callback URL the shell was launched with, and the attempt epoch it
    /// arrived under. A deep link that arrives before the gate mounts would
    /// otherwise be dropped — and a link from an older attempt must not be
    /// spent by a newer one.
    launched_callback: std::sync::Mutex<Option<(u64, String)>>,
}

impl M1AuthState<PlatformTokenStore> {
    pub fn new() -> Self {
        let state = Self {
            service: OnceLock::new(),
            init_error: OnceLock::new(),
            launched_callback: std::sync::Mutex::new(None),
        };
        // Desktop and Apple stores are cheap and always available, so keep the
        // eager construction and its startup diagnostic. Android waits for its
        // plugin handle and leaves both cells empty.
        #[cfg(not(target_os = "android"))]
        match M1AuthService::platform() {
            Ok(service) => {
                let _ = state.service.set(service);
            }
            Err(code) => {
                log::error!("M1 native auth is unavailable ({code})");
                let _ = state.init_error.set(code);
            }
        }
        state
    }
}

impl Default for M1AuthState<PlatformTokenStore> {
    fn default() -> Self {
        Self::new()
    }
}

impl<S: TokenStore + TokenStoreInit> M1AuthState<S> {
    fn service(&self) -> Result<&M1AuthService<ReqwestAuthHttp, S>, String> {
        if let Some(service) = self.service.get() {
            return Ok(service);
        }
        if let Some(code) = self.init_error.get() {
            return Err(code.clone());
        }
        match S::init_store().and_then(M1AuthService::<ReqwestAuthHttp, S>::with_reqwest) {
            Ok(service) => Ok(self.service.get_or_init(|| service)),
            Err(code) => {
                // A missing native handle is retryable: do not cache it, so a
                // late plugin registration can still be picked up.
                if code != ERR_STORAGE_UNAVAILABLE {
                    let _ = self.init_error.set(code.clone());
                }
                Err(code)
            }
        }
    }

    /// Mints the short-lived entitlement token the desktop agent and cloud
    /// voice send inside the sealed core envelope. The long-lived session
    /// token stays in this module: only the minted token crosses the boundary,
    /// and only for one request.
    pub(crate) async fn agent_jwt(&self) -> Result<String, String> {
        Ok(self.service()?.token().await?.token)
    }

    /// Mints a fresh control JWT for the relay token-refresh provider. The
    /// session token stays in this module.
    pub(crate) async fn agent_control_token(&self) -> Result<String, String> {
        Ok(self.service()?.control_token().await?.token)
    }
}

/// Bridges the relay's 4001 refresh hook to the keychain-backed auth service.
struct ControlTokenProvider {
    app: tauri::AppHandle,
}

#[async_trait::async_trait]
impl crate::agent::control::service::TokenProvider for ControlTokenProvider {
    async fn fresh_token(&self) -> Result<String, crate::agent::control::protocol::ControlError> {
        use crate::agent::control::protocol::ControlError;
        use tauri::Manager;
        let state = self.app.state::<M1AuthState>();
        state
            .agent_control_token()
            .await
            .map_err(|_| ControlError::new(ERR_UNAVAILABLE, "control token unavailable"))
    }
}

/// Installs the relay token-refresh provider after the control service is
/// managed. Both services stay app-scoped; the provider holds only the handle.
pub(crate) fn install_control_token_provider(app: &tauri::AppHandle) {
    use tauri::Manager;
    let service = app.state::<crate::agent::control::ControlService>();
    service.set_token_provider(std::sync::Arc::new(ControlTokenProvider {
        app: app.clone(),
    }));
}

#[cfg(test)]
impl<S: TokenStore + TokenStoreInit> M1AuthState<S> {
    fn for_test() -> Self {
        Self {
            service: OnceLock::new(),
            init_error: OnceLock::new(),
            launched_callback: std::sync::Mutex::new(None),
        }
    }
}

impl<S: TokenStore> M1AuthState<S> {
    /// Keeps a callback that no gate was listening for, tagged with the attempt
    /// epoch it arrived under. Only the callback path is kept, and a later
    /// begin moves the epoch so this link can never be spent by it.
    pub fn note_callback(&self, url: &str) {
        if !is_oauth_callback_url(url) {
            return;
        }
        let Some(service) = self.service.get() else {
            return;
        };
        let epoch = service.attempt_epoch_value();
        let mut slot = self
            .launched_callback
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        *slot = Some((epoch, url.to_string()));
    }

    fn take_tagged_callback(&self) -> Option<(u64, String)> {
        self.launched_callback
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .take()
    }

    /// Hands the launch callback to the gate, if the app was started by one.
    pub fn take_callback(&self) -> Option<String> {
        self.take_tagged_callback().map(|(_, url)| url)
    }

    /// The launch callback, but only while the attempt it arrived under is
    /// still the live handoff. A stale or spent link is dropped instead of
    /// consuming a newer attempt.
    pub async fn take_launch_callback(&self) -> Option<String> {
        let (epoch, url) = self.take_tagged_callback()?;
        let Some(service) = self.service.get() else {
            return None;
        };
        match service.oauth_pending_attempt().await {
            Some(pending) if pending == epoch => Some(url),
            _ => None,
        }
    }
}

#[tauri::command]
pub async fn m1_device_begin(state: State<'_, M1AuthState>) -> Result<DeviceBegin, String> {
    state.service()?.device_begin().await
}

#[tauri::command]
pub async fn m1_device_wait(state: State<'_, M1AuthState>) -> Result<NativeSession, String> {
    state.service()?.device_wait().await
}

#[tauri::command]
pub async fn m1_device_cancel(state: State<'_, M1AuthState>) -> Result<(), String> {
    state.service()?.cancel_device_flow().await
}

#[tauri::command]
pub async fn m1_oauth_begin(
    app: tauri::AppHandle,
    state: State<'_, M1AuthState>,
) -> Result<OAuthBegin, String> {
    state
        .service()?
        .oauth_begin(move |url| crate::handle_deep_link_event(&url, &app))
        .await
}

#[tauri::command]
pub async fn m1_oauth_claim(
    state: State<'_, M1AuthState>,
    callback_url: String,
) -> Result<NativeSession, String> {
    state.service()?.oauth_claim(&callback_url).await
}

#[tauri::command]
pub async fn m1_oauth_cancel(state: State<'_, M1AuthState>) -> Result<(), String> {
    state.service()?.cancel_oauth_flow().await
}

/// Presents the pending start URL in an OS-owned auth surface. This command
/// takes no URL: the shell generated and holds the only value it may open, so
/// a script in the webview cannot point the auth surface at another origin.
/// `unsupported` is the only code that permits the system-browser fallback.
#[tauri::command]
pub async fn m1_oauth_open(
    app: tauri::AppHandle,
    state: State<'_, M1AuthState>,
) -> Result<(), String> {
    let url = state
        .service()?
        .pending_oauth_url()
        .await
        .ok_or_else(|| ERR_EXPIRED.to_string())?;
    if !is_trusted_start_url(&url, dev_origin_enabled()) {
        return Err(ERR_INVALID.to_string());
    }
    // Desktop debug builds use the visible system browser. Mobile keeps the
    // auth-session surface so Android can fall back to the JS opener.
    if cfg!(all(
        debug_assertions,
        not(any(target_os = "android", target_os = "ios"))
    )) {
        tauri_plugin_opener::open_url(&url, None::<&str>).map_err(|error| error.to_string())?;
        return Ok(());
    }
    match tauri_plugin_auth_session::open(&app, &url).await {
        Ok(()) => Ok(()),
        Err(error) => Err(error.code().to_string()),
    }
}

/// The URL that launched the app, if it was this callback and an attempt is
/// still waiting for it. Read once by the gate so a reload mid-flow finishes
/// the sign-in it was started for.
#[tauri::command]
pub async fn m1_oauth_launch_callback(
    state: State<'_, M1AuthState>,
) -> Result<Option<String>, String> {
    Ok(state.take_launch_callback().await)
}

#[tauri::command]
pub async fn m1_auth_begin_attempt(state: State<'_, M1AuthState>) -> Result<u64, String> {
    Ok(state.service()?.begin_attempt().await)
}

#[tauri::command]
pub async fn m1_password_sign_in(
    state: State<'_, M1AuthState>,
    email: String,
    password: String,
    attempt: u64,
) -> Result<NativeSession, String> {
    state
        .service()?
        .password_sign_in(&email, &password, attempt)
        .await
}

#[tauri::command]
pub async fn m1_password_sign_up(
    state: State<'_, M1AuthState>,
    email: String,
    password: String,
    name: String,
    attempt: u64,
) -> Result<NativePasswordSignUp, String> {
    state
        .service()?
        .password_sign_up(&email, &password, &name, attempt)
        .await
}

#[tauri::command]
pub async fn m1_password_request_reset(
    state: State<'_, M1AuthState>,
    email: String,
) -> Result<(), String> {
    state.service()?.password_request_reset(&email).await
}

#[tauri::command]
pub async fn m1_password_resend_verification(
    state: State<'_, M1AuthState>,
    email: String,
) -> Result<(), String> {
    state.service()?.password_resend_verification(&email).await
}

#[tauri::command]
pub async fn m1_session(state: State<'_, M1AuthState>) -> Result<Option<NativeSession>, String> {
    state.service()?.session().await
}

#[tauri::command]
pub async fn m1_token(state: State<'_, M1AuthState>) -> Result<NativeToken, String> {
    state.service()?.token().await
}

#[tauri::command]
pub async fn m1_control_token(state: State<'_, M1AuthState>) -> Result<NativeToken, String> {
    state.service()?.control_token().await
}

#[tauri::command]
pub async fn m1_sign_out(state: State<'_, M1AuthState>) -> Result<(), String> {
    state.service()?.sign_out().await
}

#[tauri::command]
pub async fn m1_pass_fetch(
    state: State<'_, M1AuthState>,
    request: PassFetchRequest,
) -> Result<PassFetchReply, String> {
    state.service()?.pass_fetch(request).await
}

#[tauri::command]
pub async fn m1_workspace_fetch(
    state: State<'_, M1AuthState>,
    request: WorkspaceFetchRequest,
) -> Result<WorkspaceFetchReply, String> {
    state.service()?.workspace_fetch(request).await
}

#[tauri::command]
pub async fn m1_billing_overview(
    state: State<'_, M1AuthState>,
) -> Result<BillingFetchReply, String> {
    state.service()?.billing_overview().await
}

#[tauri::command]
pub async fn m1_billing_checkout(
    state: State<'_, M1AuthState>,
    request: BillingCheckoutRequest,
) -> Result<BillingFetchReply, String> {
    state.service()?.billing_checkout(request).await
}

#[tauri::command]
pub async fn m1_billing_store_link(
    state: State<'_, M1AuthState>,
    request: BillingStoreLinkRequest,
) -> Result<BillingFetchReply, String> {
    state.service()?.billing_store_link(request).await
}

#[tauri::command]
pub async fn m1_billing_team_request(
    state: State<'_, M1AuthState>,
    request: BillingTeamRequest,
) -> Result<BillingFetchReply, String> {
    state.service()?.billing_team_request(request).await
}

#[tauri::command]
pub async fn m1_feedback_submit(
    state: State<'_, M1AuthState>,
    request: FeedbackSubmitRequest,
) -> Result<u16, String> {
    state.service()?.feedback_submit(request).await
}

#[tauri::command]
pub async fn m1_device_sessions(
    state: State<'_, M1AuthState>,
) -> Result<DeviceSessionsReply, String> {
    state.service()?.device_sessions().await
}

#[tauri::command]
pub async fn m1_device_sessions_revoke(
    state: State<'_, M1AuthState>,
    session_id: String,
) -> Result<DeviceSessionsRevokeReply, String> {
    state.service()?.device_sessions_revoke(session_id).await
}

#[tauri::command]
pub async fn m1_device_cert(
    state: State<'_, M1AuthState>,
    request: DeviceCertRequest,
) -> Result<DeviceCertReply, DeviceFailure> {
    state
        .service()
        .map_err(DeviceFailure::from)?
        .device_cert(request)
        .await
}

#[tauri::command]
pub async fn m1_device_status(
    state: State<'_, M1AuthState>,
    request: DeviceStatusRequest,
) -> Result<DeviceStatusReply, DeviceFailure> {
    state
        .service()
        .map_err(DeviceFailure::from)?
        .device_status(request)
        .await
}

#[tauri::command]
pub fn m1_web_origin() -> &'static str {
    active_web_origin()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::VecDeque;
    use std::sync::atomic::AtomicUsize;
    use std::sync::Mutex as StdMutex;

    #[derive(Clone)]
    enum Reply {
        Json(u16, Value),
        Body(u16, Vec<u8>),
        /// A transport failure, the shape `ReqwestAuthHttp` reports as network.
        Transport(String),
        /// A request that never answers, used to prove the Rust budget settles
        /// a non-abortable invoke.
        Pending,
    }

    #[derive(Default)]
    struct FakeHttp {
        replies: StdMutex<VecDeque<Reply>>,
        posts: StdMutex<Vec<(String, Option<String>)>>,
        bodies: StdMutex<Vec<Value>>,
        gets: StdMutex<Vec<(String, Option<String>)>>,
        empty_posts: StdMutex<Vec<(String, Option<String>)>>,
        methods: StdMutex<Vec<(&'static str, String)>>,
    }

    impl FakeHttp {
        fn with(replies: Vec<Reply>) -> Self {
            Self {
                replies: StdMutex::new(replies.into()),
                ..Self::default()
            }
        }

        fn paths(&self) -> Vec<String> {
            self.posts
                .lock()
                .unwrap()
                .iter()
                .map(|(path, _)| path.clone())
                .collect()
        }
    }

    impl AuthHttp for FakeHttp {
        fn post_json<'a>(
            &'a self,
            path: &'a str,
            body: &'a Value,
            bearer: Option<&'a str>,
        ) -> impl Future<Output = Result<HttpReply, String>> + Send + 'a {
            async move {
                self.methods
                    .lock()
                    .unwrap()
                    .push(("POST", path.to_string()));
                self.posts
                    .lock()
                    .unwrap()
                    .push((path.to_string(), bearer.map(str::to_string)));
                self.bodies.lock().unwrap().push(body.clone());
                let reply = self
                    .replies
                    .lock()
                    .unwrap()
                    .pop_front()
                    .ok_or_else(|| ERR_INVALID_RESPONSE.to_string())?;
                Ok(match reply {
                    Reply::Json(status, value) => HttpReply {
                        status,
                        body: serde_json::to_vec(&value).unwrap(),
                    },
                    Reply::Body(status, body) => HttpReply { status, body },
                    Reply::Transport(error) => return Err(error),
                    Reply::Pending => std::future::pending::<HttpReply>().await,
                })
            }
        }

        fn get<'a>(
            &'a self,
            path: &'a str,
            bearer: &'a str,
        ) -> impl Future<Output = Result<HttpReply, String>> + Send + 'a {
            async move {
                self.methods.lock().unwrap().push(("GET", path.to_string()));
                self.gets
                    .lock()
                    .unwrap()
                    .push((path.to_string(), Some(bearer.to_string())));
                let reply = self
                    .replies
                    .lock()
                    .unwrap()
                    .pop_front()
                    .ok_or_else(|| ERR_INVALID_RESPONSE.to_string())?;
                Ok(match reply {
                    Reply::Json(status, value) => HttpReply {
                        status,
                        body: serde_json::to_vec(&value).unwrap(),
                    },
                    Reply::Body(status, body) => HttpReply { status, body },
                    Reply::Transport(error) => return Err(error),
                    Reply::Pending => std::future::pending::<HttpReply>().await,
                })
            }
        }

        fn post_empty<'a>(
            &'a self,
            path: &'a str,
            bearer: &'a str,
        ) -> impl Future<Output = Result<HttpReply, String>> + Send + 'a {
            async move {
                self.methods
                    .lock()
                    .unwrap()
                    .push(("POST", path.to_string()));
                self.empty_posts
                    .lock()
                    .unwrap()
                    .push((path.to_string(), Some(bearer.to_string())));
                let reply = self
                    .replies
                    .lock()
                    .unwrap()
                    .pop_front()
                    .ok_or_else(|| ERR_INVALID_RESPONSE.to_string())?;
                Ok(match reply {
                    Reply::Json(status, value) => HttpReply {
                        status,
                        body: serde_json::to_vec(&value).unwrap(),
                    },
                    Reply::Body(status, body) => HttpReply { status, body },
                    Reply::Transport(error) => return Err(error),
                    Reply::Pending => std::future::pending::<HttpReply>().await,
                })
            }
        }
    }

    #[derive(Default)]
    struct FakeStore {
        token: StdMutex<Option<String>>,
        events: StdMutex<Vec<&'static str>>,
    }

    impl TokenStore for FakeStore {
        fn load(&self) -> Result<Option<String>, String> {
            self.events.lock().unwrap().push("load");
            Ok(self.token.lock().unwrap().clone())
        }

        fn save(&self, token: &str) -> Result<(), String> {
            self.events.lock().unwrap().push("save");
            *self.token.lock().unwrap() = Some(token.to_string());
            Ok(())
        }

        fn delete(&self) -> Result<(), String> {
            self.events.lock().unwrap().push("delete");
            self.token.lock().unwrap().take();
            Ok(())
        }
    }

    impl TokenStoreInit for FakeStore {
        fn init_store() -> Result<Self, String> {
            Ok(Self::default())
        }
    }

    struct FailingStore;

    static FAILING_INIT_CALLS: AtomicUsize = AtomicUsize::new(0);

    impl TokenStore for FailingStore {
        fn load(&self) -> Result<Option<String>, String> {
            unreachable!("a failing store is never built")
        }

        fn save(&self, _token: &str) -> Result<(), String> {
            unreachable!("a failing store is never built")
        }

        fn delete(&self) -> Result<(), String> {
            unreachable!("a failing store is never built")
        }
    }

    impl TokenStoreInit for FailingStore {
        fn init_store() -> Result<Self, String> {
            FAILING_INIT_CALLS.fetch_add(1, Ordering::SeqCst);
            Err(ERR_STATE.to_string())
        }
    }

    fn jwt(expires_in: u64) -> String {
        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_secs();
        let payload = base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(
            serde_json::to_vec(&json!({
                "sub": "user-1",
                "exp": now + expires_in,
                "scope": "chat"
            }))
            .unwrap(),
        );
        let signature = base64::engine::general_purpose::URL_SAFE_NO_PAD.encode([7u8; 64]);
        format!("{payload}.{signature}")
    }

    /// A store that refuses every save with the given stable code.
    struct DeniedStore(&'static str);

    impl TokenStore for DeniedStore {
        fn load(&self) -> Result<Option<String>, String> {
            Ok(None)
        }

        fn save(&self, _token: &str) -> Result<(), String> {
            Err(self.0.to_string())
        }

        fn delete(&self) -> Result<(), String> {
            Ok(())
        }
    }

    const PASSWORD_TOKEN: &str = "password-session-token-never-crosses-ipc";

    fn token_reply(token: &str) -> Reply {
        Reply::Json(
            200,
            json!({
                "token": token,
                "userId": "user-1",
                "entitled": true,
                "expiresAt": "2099-01-01T00:00:00.000Z",
            }),
        )
    }

    fn password_service(replies: Vec<Reply>) -> M1AuthService<FakeHttp, FakeStore> {
        M1AuthService::new(FakeHttp::with(replies), FakeStore::default())
    }

    fn device_code_response() -> Value {
        json!({
            "device_code": "device-code-never-crosses-ipc",
            "user_code": "ABCD-EFGH",
            "verification_uri": "https://app.cottage.abhigya.ai/device",
            "verification_uri_complete": "https://app.cottage.abhigya.ai/device?user_code=ABCD-EFGH",
            "expires_in": 600,
            "interval": 5,
        })
    }

    #[test]
    fn api_origin_is_pinned_to_two_reviewed_values() {
        assert_eq!(api_origin(false), "https://app.cottage.abhigya.ai");
        assert_eq!(
            dev_api_origin("http://127.0.0.1:3002").as_deref(),
            Some("http://127.0.0.1:3002")
        );
        assert_eq!(dev_api_origin("https://127.0.0.1:3002"), None);
        assert_eq!(dev_api_origin("http://evil.example:3002"), None);
        assert_eq!(dev_api_origin("http://127.0.0.1:3002/path"), None);
        assert_eq!(dev_api_origin("http://user:pass@127.0.0.1:3002"), None);
    }

    #[test]
    fn the_auth_surface_only_opens_the_pinned_api_origin() {
        assert!(is_trusted_start_url(
            "https://app.cottage.abhigya.ai/api/auth/native/start?challenge=c&client=cottage-app",
            false
        ));
        assert!(!is_trusted_start_url(
            "https://evil.example/api/auth/native/start?challenge=c",
            false
        ));
        assert!(!is_trusted_start_url(
            concat!("https://app.", "cottage.abhigya.", "ai.evil.example/start"),
            false
        ));
        assert!(!is_trusted_start_url(
            concat!(
                "http://app.",
                "cottage.abhigya.",
                "ai/api/auth/native/start"
            ),
            false
        ));
        // The development origin is http, and it is trusted only when the
        // debug flag is on.
        assert!(!is_trusted_start_url(
            "http://localhost:3001/api/auth/native/start",
            false
        ));
        assert!(is_trusted_start_url(
            "http://localhost:3001/api/auth/native/start",
            true
        ));
    }

    #[test]
    fn only_the_configured_web_origin_approval_page_is_accepted() {
        assert!(verification_uri_allowed(
            "https://app.cottage.abhigya.ai/device",
            false
        ));
        assert!(verification_uri_allowed(
            "http://localhost:5173/device",
            true
        ));
        assert!(!verification_uri_allowed(
            "https://evil.cottage.ai/device",
            false
        ));
        assert!(!verification_uri_allowed(
            "https://evil.example/device",
            false
        ));
        assert!(!verification_uri_allowed(
            "https://app.cottage.abhigya.ai/other",
            false
        ));
        assert!(!verification_uri_allowed(
            "https://app.cottage.abhigya.ai/device?target=evil",
            false
        ));
        assert!(!verification_uri_allowed(
            "http://localhost:5173/device",
            false
        ));
        assert!(!verification_uri_allowed(
            "http://127.0.0.1:5173/device",
            true
        ));
        assert!(!verification_uri_allowed(
            concat!("https://user:pass@app.", "cottage.abhigya.", "ai/device"),
            false
        ));
        assert!(!verification_uri_allowed("javascript:alert(1)", true));
    }

    #[test]
    fn token_payload_contains_only_the_entitlement_token() {
        let payload = NativeToken { token: jwt(900) };
        let value = serde_json::to_value(payload).unwrap();
        let object = value.as_object().unwrap();
        assert_eq!(object.keys().collect::<Vec<_>>(), vec!["token"]);
        assert!(object.get("sessionToken").is_none());
        assert!(object.get("accessToken").is_none());
    }

    #[test]
    fn session_payload_omits_identity_the_service_did_not_supply() {
        let payload = NativeSession {
            user_id: "user-1".to_string(),
            entitled: true,
            email: None,
            image: None,
        };
        assert_eq!(
            serde_json::to_value(payload).unwrap(),
            json!({ "userId": "user-1", "entitled": true })
        );
    }

    #[test]
    fn session_payload_carries_the_display_identity() {
        let payload = NativeSession {
            user_id: "user-1".to_string(),
            entitled: true,
            email: Some("person@example.test".to_string()),
            image: Some("https://lh3.googleusercontent.com/a/photo".to_string()),
        };
        assert_eq!(
            serde_json::to_value(payload).unwrap(),
            json!({
                "userId": "user-1",
                "entitled": true,
                "email": "person@example.test",
                "image": "https://lh3.googleusercontent.com/a/photo",
            })
        );
    }

    #[test]
    fn session_identity_rejects_an_empty_address_and_a_non_https_image() {
        assert_eq!(session_email("  ".to_string()), None);
        assert_eq!(session_email("e".repeat(MAX_EMAIL_BYTES + 1)), None);
        assert_eq!(
            session_email(" person@example.test ".to_string()).as_deref(),
            Some("person@example.test")
        );

        assert_eq!(session_image("http://example.test/photo".to_string()), None);
        assert_eq!(session_image("javascript:alert(1)".to_string()), None);
        assert_eq!(session_image("data:image/png;base64,AA".to_string()), None);
        assert_eq!(session_image("i".repeat(MAX_IMAGE_URL_BYTES + 1)), None);
        assert_eq!(
            session_image(" https://lh3.googleusercontent.com/a/photo ".to_string()).as_deref(),
            Some("https://lh3.googleusercontent.com/a/photo")
        );
    }

    const OAUTH_CALLBACK: &str = "ai.cottage.app://auth/callback";
    const OAUTH_GRANT: &str = "oauth-grant-never-crosses-ipc";
    const OAUTH_TOKEN: &str = "oauth-session-token-never-crosses-ipc";

    #[test]
    fn oauth_begin_payload_never_includes_the_verifier() {
        let payload = OAuthBegin {
            url: "https://app.cottage.abhigya.ai/api/auth/native/start?challenge=c&client=cottage-app"
                .to_string(),
        };
        assert_eq!(
            serde_json::to_value(payload).unwrap(),
            json!({
                "url": "https://app.cottage.abhigya.ai/api/auth/native/start?challenge=c&client=cottage-app",
            })
        );
    }

    #[tokio::test]
    async fn oauth_begin_builds_the_pinned_start_url_and_keeps_the_verifier() {
        let service = M1AuthService::new(FakeHttp::with(Vec::new()), FakeStore::default());
        let begin = service.oauth_begin(|_| {}).await.unwrap();

        let url = reqwest::Url::parse(&begin.url).unwrap();
        assert_eq!(
            url.origin().ascii_serialization(),
            "https://app.cottage.abhigya.ai"
        );
        assert_eq!(url.path(), "/api/auth/native/start");
        let params: Vec<(String, String)> = url
            .query_pairs()
            .map(|(key, value)| (key.into_owned(), value.into_owned()))
            .collect();
        let has_redirect = OAUTH_LOOPBACK || cfg!(target_os = "ios");
        assert_eq!(params.len(), if has_redirect { 4 } else { 3 });
        assert_eq!(params[0].0, "challenge");
        assert_eq!(params[1], ("client".to_string(), "cottage-app".to_string()));
        assert_eq!(
            params[2],
            ("platform".to_string(), OAUTH_PLATFORM.to_string())
        );
        if has_redirect {
            assert_eq!(params[3].0, "redirect");
            if OAUTH_LOOPBACK {
                assert!(params[3].1.starts_with("http://127.0.0.1:"));
                assert!(params[3].1.ends_with("/auth/callback"));
            } else {
                assert_eq!(params[3].1, OAUTH_SESSION_RETURN);
            }
        }

        let verifier = service.oauth_verifier().await.unwrap();
        assert_eq!(verifier.len(), 43);
        assert_eq!(params[0].1.len(), 43);
        assert_eq!(params[0].1, oauth_challenge(&verifier));
        assert!(!begin.url.contains(&verifier));
        assert!(service.http.posts.lock().unwrap().is_empty());
        assert!(service.http.gets.lock().unwrap().is_empty());
    }

    #[tokio::test]
    async fn oauth_claim_without_an_attempt_is_expired() {
        let service = M1AuthService::new(FakeHttp::with(Vec::new()), FakeStore::default());
        assert_eq!(
            service
                .oauth_claim(&format!("{OAUTH_CALLBACK}?grant={OAUTH_GRANT}"))
                .await
                .unwrap_err(),
            ERR_EXPIRED
        );
        assert!(service.http.posts.lock().unwrap().is_empty());
    }

    #[tokio::test]
    async fn oauth_error_callback_maps_to_stable_codes_and_consumes_the_attempt() {
        for (error, expected) in [
            ("access_denied", ERR_DENIED),
            ("denied", ERR_DENIED),
            ("unavailable", ERR_UNAVAILABLE),
            ("rate_limited", ERR_RATE_LIMITED),
            ("account_not_linked", "account_not_linked"),
            ("unable_to_link_account", "unable_to_link_account"),
            (
                "account_already_linked_to_different_user",
                "account_already_linked_to_different_user",
            ),
            ("email_does_not_match", "email_does_not_match"),
            ("email_not_found", "email_not_found"),
            ("email_not_verified", "email_not_verified"),
            ("signup_disabled", "signup_disabled"),
            ("state_mismatch", "state_mismatch"),
            ("no_code", "no_code"),
            ("no_callback_url", "no_callback_url"),
            ("invalid_code", "invalid_code"),
            ("issuer_mismatch", "issuer_mismatch"),
            ("nonce_binding_missing", "nonce_binding_missing"),
            ("unable_to_get_user_info", "unable_to_get_user_info"),
            ("unable_to_create_user", "unable_to_create_user"),
            ("unable_to_create_session", "unable_to_create_session"),
            ("unable_to_update_account", "unable_to_update_account"),
            ("oauth_provider_not_found", "oauth_provider_not_found"),
            // Not forwarded, and anything else, stays generic.
            ("internal_server_error", ERR_UNKNOWN),
            ("invalid_request", ERR_UNKNOWN),
        ] {
            let service = M1AuthService::new(FakeHttp::with(Vec::new()), FakeStore::default());
            service.oauth_begin(|_| {}).await.unwrap();
            assert_eq!(
                service
                    .oauth_claim(&format!("{OAUTH_CALLBACK}?error={error}"))
                    .await
                    .unwrap_err(),
                expected,
                "{error}"
            );
            assert!(service.oauth_verifier().await.is_none());
            assert!(service.http.posts.lock().unwrap().is_empty());
        }
    }

    #[tokio::test]
    async fn oauth_rejects_any_callback_that_is_not_ours() {
        let callbacks = [
            "https://app.cottage.abhigya.ai/auth/callback?grant=g",
            "ai.cottage.app://other/callback?grant=g",
            "ai.cottage.app://auth/other?grant=g",
            "ai.cottage.app://auth:9/callback?grant=g",
            "ai.cottage.app://auth/callback",
            "ai.cottage.app://auth/callback?grant=",
            "ai.cottage.app://auth/callback?grant=one&grant=two",
            "ai.cottage.app://auth/callback?grant=g&error=denied",
            "ai.cottage.app://auth/callback?grant=g&next=evil",
            "ai.cottage.app://auth/callback?grant=g#fragment",
            "ai.cottage.app://user:pass@auth/callback?grant=g",
        ];
        for callback in callbacks {
            let service = M1AuthService::new(FakeHttp::with(Vec::new()), FakeStore::default());
            service.oauth_begin(|_| {}).await.unwrap();
            assert_eq!(
                service.oauth_claim(callback).await.unwrap_err(),
                ERR_STATE,
                "{callback}"
            );
            // The URL is validated before the attempt is consumed: a crafted
            // link cannot destroy a live sign-in.
            assert!(service.oauth_verifier().await.is_some(), "{callback}");
        }

        assert!(is_oauth_callback_url(&format!(
            "{OAUTH_CALLBACK}?grant={OAUTH_GRANT}"
        )));
        assert!(is_oauth_callback_url(&format!(
            "{OAUTH_CALLBACK}?error=denied"
        )));
        assert!(!is_oauth_callback_url(
            "ai.cottage.app://other/callback?grant=g"
        ));
        assert!(!is_oauth_callback_url(
            "ai.cottage.app://auth:9/callback?grant=g"
        ));
        assert!(!is_oauth_callback_url(
            "ai.cottage.app://auth/callback?grant=g&next=evil"
        ));

        // The loopback return carries the port the app bound, and nothing else.
        assert!(is_oauth_callback_url(&format!(
            "http://127.0.0.1:53211/auth/callback?grant={OAUTH_GRANT}"
        )));
        assert!(is_oauth_callback_url(
            "http://127.0.0.1:53211/auth/callback?error=denied"
        ));
        for refused in [
            "http://127.0.0.1/auth/callback?grant=g",
            "http://127.0.0.1:80/auth/callback?grant=g",
            "http://127.0.0.1:0/auth/callback?grant=g",
            "http://localhost:53211/auth/callback?grant=g",
            "https://127.0.0.1:53211/auth/callback?grant=g",
            "http://127.0.0.1:53211/auth/other?grant=g",
            "http://127.0.0.1:53211/auth/callback?grant=g&x=1",
            "http://127.0.0.1:53211/auth/callback?grant=g#x",
        ] {
            assert!(!is_oauth_callback_url(refused), "{refused}");
        }
    }

    #[test]
    fn the_start_url_carries_the_platform_channel() {
        let challenge = "c";
        assert_eq!(
            oauth_start_url("https://api.example", challenge, "desktop", Some("http://127.0.0.1:53211/auth/callback")),
            "https://api.example/api/auth/native/start?challenge=c&client=cottage-app&platform=desktop&redirect=http://127.0.0.1:53211/auth/callback"
        );
        assert_eq!(
            oauth_start_url("https://api.example", challenge, "ios", Some(OAUTH_SESSION_RETURN)),
            "https://api.example/api/auth/native/start?challenge=c&client=cottage-app&platform=ios&redirect=session"
        );
        assert_eq!(
            oauth_start_url("https://api.example", challenge, "macos", None),
            "https://api.example/api/auth/native/start?challenge=c&client=cottage-app&platform=macos"
        );
        assert_eq!(
            oauth_start_url("https://api.example", challenge, "android", None),
            "https://api.example/api/auth/native/start?challenge=c&client=cottage-app&platform=android"
        );
    }

    #[tokio::test]
    async fn oauth_accepts_the_android_app_link_and_keeps_the_shape_strict() {
        let app_link = "https://app.cottage.abhigya.ai/api/auth/native/callback";
        assert!(is_oauth_callback_url(&format!(
            "{app_link}?grant={OAUTH_GRANT}"
        )));
        assert!(is_oauth_callback_url(&format!("{app_link}?error=denied")));

        // Both accepted shapes must still claim.
        for callback in [
            format!("{OAUTH_CALLBACK}?grant={OAUTH_GRANT}"),
            format!("{app_link}?grant={OAUTH_GRANT}"),
        ] {
            let service = M1AuthService::new(
                FakeHttp::with(vec![token_reply(OAUTH_TOKEN)]),
                FakeStore::default(),
            );
            service.oauth_begin(|_| {}).await.unwrap();
            let session = service.oauth_claim(&callback).await.unwrap();
            assert_eq!(session.user_id, "user-1", "{callback}");
        }

        let rejected = [
            // The service's own paths are not the callback path.
            "https://app.cottage.abhigya.ai/auth/callback?grant=g",
            "https://app.cottage.abhigya.ai/api/auth/native/other?grant=g",
            // Plain http, another host, and a port are different links.
            concat!(
                "http://app.",
                "cottage.abhigya.",
                "ai/api/auth/native/callback?grant=g"
            ),
            "https://evil.example/api/auth/native/callback?grant=g",
            concat!(
                "https://app.",
                "cottage.abhigya.",
                "ai:8443/api/auth/native/callback?grant=g"
            ),
            concat!(
                "https://user:pass@app.",
                "cottage.abhigya.",
                "ai/api/auth/native/callback?grant=g"
            ),
            // One of grant or error, once, and nothing beside it.
            "https://app.cottage.abhigya.ai/api/auth/native/callback",
            "https://app.cottage.abhigya.ai/api/auth/native/callback?grant=",
            "https://app.cottage.abhigya.ai/api/auth/native/callback?grant=g&grant=h",
            "https://app.cottage.abhigya.ai/api/auth/native/callback?grant=g&error=denied",
            "https://app.cottage.abhigya.ai/api/auth/native/callback?grant=g&next=evil",
            "https://app.cottage.abhigya.ai/api/auth/native/callback?grant=g#fragment",
        ];
        for callback in rejected {
            let service = M1AuthService::new(FakeHttp::with(Vec::new()), FakeStore::default());
            service.oauth_begin(|_| {}).await.unwrap();
            assert_eq!(
                service.oauth_claim(callback).await.unwrap_err(),
                ERR_STATE,
                "{callback}"
            );
            assert!(service.oauth_verifier().await.is_some(), "{callback}");
        }
    }

    #[tokio::test]
    async fn oauth_claim_stores_the_token_and_returns_the_reported_account() {
        let store = FakeStore::default();
        let service = M1AuthService::new(FakeHttp::with(vec![token_reply(OAUTH_TOKEN)]), store);
        service.oauth_begin(|_| {}).await.unwrap();
        let verifier = service.oauth_verifier().await.unwrap();

        let session = service
            .oauth_claim(&format!("{OAUTH_CALLBACK}?grant={OAUTH_GRANT}"))
            .await
            .unwrap();
        assert_eq!(
            serde_json::to_value(&session).unwrap(),
            json!({ "userId": "user-1", "entitled": true })
        );
        assert_eq!(session.user_id, "user-1");
        assert!(session.entitled);

        assert_eq!(
            service.tokens.token.lock().unwrap().as_deref(),
            Some(OAUTH_TOKEN)
        );
        assert!(service.oauth_verifier().await.is_none());

        let posts = service.http.posts.lock().unwrap();
        assert_eq!(posts.len(), 1);
        assert_eq!(posts[0].0, "/api/auth/native/claim");
        assert_eq!(posts[0].1, None, "the claim carries no bearer");
        drop(posts);
        let bodies = service.http.bodies.lock().unwrap();
        assert_eq!(bodies[0]["grant"], OAUTH_GRANT);
        assert_eq!(bodies[0]["verifier"], verifier);
    }

    #[tokio::test]
    async fn oauth_claim_maps_grant_failures_to_stable_codes() {
        for (status, expected) in [
            (401, ERR_UNKNOWN),
            (404, ERR_EXPIRED),
            (409, ERR_EXPIRED),
            (410, ERR_EXPIRED),
            (429, ERR_RATE_LIMITED),
            (500, ERR_UNAVAILABLE),
        ] {
            let service = M1AuthService::new(
                FakeHttp::with(vec![Reply::Json(
                    status,
                    json!({ "error": "backend-text" }),
                )]),
                FakeStore::default(),
            );
            service.oauth_begin(|_| {}).await.unwrap();
            let error = service
                .oauth_claim(&format!("{OAUTH_CALLBACK}?grant={OAUTH_GRANT}"))
                .await
                .unwrap_err();
            assert_eq!(error, expected, "status {status}");
            assert!(!error.contains("backend-text"));
            assert!(service.oauth_verifier().await.is_none());
            assert!(service.tokens.token.lock().unwrap().is_none());
        }
    }

    #[tokio::test]
    async fn oauth_claim_reads_the_error_body_before_the_status() {
        // The service's machine code wins, including on a 400 that would
        // otherwise read as an outage.
        for (status, code, expected) in [
            (400, "invalid_verifier", ERR_UNKNOWN),
            (400, "grant_expired", ERR_EXPIRED),
            (400, "grant_not_found", ERR_EXPIRED),
            (400, "grant_used", ERR_EXPIRED),
            (400, "rate_limited", ERR_RATE_LIMITED),
            (400, "unavailable", ERR_UNAVAILABLE),
            (403, "invalid_verifier", ERR_UNKNOWN),
        ] {
            let service = M1AuthService::new(
                FakeHttp::with(vec![Reply::Json(status, json!({ "error": code }))]),
                FakeStore::default(),
            );
            service.oauth_begin(|_| {}).await.unwrap();
            assert_eq!(
                service
                    .oauth_claim(&format!("{OAUTH_CALLBACK}?grant={OAUTH_GRANT}"))
                    .await
                    .unwrap_err(),
                expected,
                "{status} {code}"
            );
        }
    }

    #[tokio::test]
    async fn oauth_claim_after_a_newer_password_attempt_stores_nothing() {
        let store = FakeStore::default();
        let service = M1AuthService::new(FakeHttp::with(vec![token_reply(OAUTH_TOKEN)]), store);
        service.oauth_begin(|_| {}).await.unwrap();
        // A password sign-in started after the browser handoff moved the epoch.
        let newer = service.begin_attempt().await;

        assert_eq!(
            service
                .oauth_claim(&format!("{OAUTH_CALLBACK}?grant={OAUTH_GRANT}"))
                .await
                .unwrap_err(),
            ERR_CANCELLED
        );
        assert!(service.tokens.token.lock().unwrap().is_none());
        assert!(service.attempt_is_current(newer));
    }

    #[tokio::test]
    async fn cancel_after_a_completed_claim_removes_the_stored_session() {
        let service = M1AuthService::new(
            FakeHttp::with(vec![token_reply(OAUTH_TOKEN)]),
            FakeStore::default(),
        );
        service.oauth_begin(|_| {}).await.unwrap();

        let session = service
            .oauth_claim(&format!("{OAUTH_CALLBACK}?grant={OAUTH_GRANT}"))
            .await
            .unwrap();
        assert_eq!(session.user_id, "user-1");
        assert_eq!(
            service.tokens.token.lock().unwrap().as_deref(),
            Some(OAUTH_TOKEN)
        );

        // The user pressed Cancel while the card still said "Opening Google…":
        // the claim had already saved the token, so the cancel must delete it.
        service.cancel_oauth_flow().await.unwrap();

        assert!(service.tokens.token.lock().unwrap().is_none());
        assert!(service.oauth_verifier().await.is_none());
    }

    #[tokio::test]
    async fn cancel_without_an_attempt_is_harmless() {
        let service = M1AuthService::new(FakeHttp::with(Vec::new()), FakeStore::default());

        service.cancel_oauth_flow().await.unwrap();

        assert!(service.tokens.token.lock().unwrap().is_none());
        assert!(service.oauth_verifier().await.is_none());
        assert!(service.http.posts.lock().unwrap().is_empty());
    }

    #[tokio::test]
    async fn a_stale_cancel_epoch_leaves_a_newer_session_alone() {
        let service = M1AuthService::new(FakeHttp::with(Vec::new()), FakeStore::default());
        let newer = service.begin_attempt().await;
        service
            .store_password_session(
                (
                    PASSWORD_TOKEN.to_string(),
                    NativeSession {
                        user_id: "user-1".to_string(),
                        entitled: true,
                        email: None,
                        image: None,
                    },
                ),
                newer,
            )
            .await
            .unwrap();

        // A cancel that lost the race to a newer attempt must not delete it.
        service.discard_current_attempt(newer - 1).await;

        assert_eq!(
            service.tokens.token.lock().unwrap().as_deref(),
            Some(PASSWORD_TOKEN)
        );
    }

    #[tokio::test]
    async fn a_password_result_is_refused_after_a_newer_oauth_attempt() {
        let service = M1AuthService::new(FakeHttp::with(Vec::new()), FakeStore::default());
        let password_attempt = service.begin_attempt().await;
        // Google started after the password request was already on the wire.
        service.oauth_begin(|_| {}).await.unwrap();

        assert_eq!(
            service
                .store_password_session(
                    (
                        PASSWORD_TOKEN.to_string(),
                        NativeSession {
                            user_id: "user-1".to_string(),
                            entitled: true,
                            email: None,
                            image: None,
                        },
                    ),
                    password_attempt,
                )
                .await
                .unwrap_err(),
            ERR_CANCELLED
        );
        assert!(service.tokens.token.lock().unwrap().is_none());
    }

    #[tokio::test]
    async fn oauth_begin_replaces_the_previous_attempt() {
        let service = M1AuthService::new(FakeHttp::with(Vec::new()), FakeStore::default());
        let first = service.oauth_begin(|_| {}).await.unwrap();
        let first_verifier = service.oauth_verifier().await.unwrap();
        let second = service.oauth_begin(|_| {}).await.unwrap();
        let second_verifier = service.oauth_verifier().await.unwrap();

        assert_ne!(first.url, second.url);
        assert_ne!(first_verifier, second_verifier);
        assert_eq!(
            service.oauth.lock().await.as_ref().unwrap().verifier,
            second_verifier
        );
    }

    #[tokio::test]
    async fn oauth_claim_expires_after_the_attempt_ttl() {
        let service = M1AuthService::new(FakeHttp::with(Vec::new()), FakeStore::default());
        service.oauth_begin(|_| {}).await.unwrap();
        service
            .set_oauth_expiry(Instant::now() - Duration::from_secs(1))
            .await;

        assert_eq!(
            service
                .oauth_claim(&format!("{OAUTH_CALLBACK}?grant={OAUTH_GRANT}"))
                .await
                .unwrap_err(),
            ERR_EXPIRED
        );
        assert!(service.oauth_verifier().await.is_none());
        assert!(service.http.posts.lock().unwrap().is_empty());
    }

    fn state_with_service() -> M1AuthState<FakeStore> {
        let state = M1AuthState::<FakeStore>::for_test();
        let service = M1AuthService::<_, FakeStore>::with_reqwest(FakeStore::default()).unwrap();
        assert!(state.service.set(service).is_ok());
        state
    }

    #[tokio::test]
    async fn launch_callback_is_kept_only_for_the_callback_path() {
        let state = state_with_service();
        state
            .service
            .get()
            .unwrap()
            .oauth_begin(|_| {})
            .await
            .unwrap();

        state.note_callback("https://evil.example/auth/callback?grant=g");
        state.note_callback("ai.cottage.app://other/callback?grant=g");
        state.note_callback("ai.cottage.app://auth/callback?grant=g&next=evil");
        assert_eq!(state.take_callback(), None);

        state.note_callback(&format!("{OAUTH_CALLBACK}?grant=one"));
        state.note_callback(&format!("{OAUTH_CALLBACK}?grant=two"));
        assert_eq!(
            state.take_callback().as_deref(),
            Some("ai.cottage.app://auth/callback?grant=two")
        );
        assert_eq!(state.take_callback(), None);
    }

    #[tokio::test]
    async fn launch_callback_is_withheld_without_a_live_attempt() {
        let state = M1AuthState::<FakeStore>::for_test();
        state.note_callback(&format!("{OAUTH_CALLBACK}?grant={OAUTH_GRANT}"));

        // No service, so no verifier can exist; the link is dropped, not
        // replayed once an attempt starts.
        assert_eq!(state.take_launch_callback().await, None);
        assert_eq!(state.take_callback(), None);
    }

    #[tokio::test]
    async fn launch_callback_from_an_older_attempt_is_not_spent_by_a_newer_one() {
        let state = state_with_service();
        let service = state.service.get().unwrap();
        service.oauth_begin(|_| {}).await.unwrap();
        state.note_callback(&format!("{OAUTH_CALLBACK}?grant=old"));

        // A second begin replaces the attempt; the buffered link belongs to the
        // first one and must not be claimed with the second verifier.
        service.oauth_begin(|_| {}).await.unwrap();
        assert_eq!(state.take_launch_callback().await, None);
    }

    #[tokio::test]
    async fn launch_callback_is_dropped_after_the_attempt_is_claimed() {
        let state = state_with_service();
        let service = state.service.get().unwrap();
        service.oauth_begin(|_| {}).await.unwrap();
        let callback = format!("{OAUTH_CALLBACK}?error=denied");
        state.note_callback(&callback);

        assert_eq!(
            state.take_launch_callback().await.as_deref(),
            Some(callback.as_str())
        );
        // A later restore must not hand the spent link back.
        state.note_callback(&callback);
        assert_eq!(
            service.oauth_claim(&callback).await.unwrap_err(),
            ERR_DENIED
        );
        assert_eq!(state.take_launch_callback().await, None);
    }

    #[test]
    fn device_begin_payload_never_includes_the_device_code() {
        let payload = DeviceBegin {
            user_code: "ABCD-EFGH".to_string(),
            verification_uri: "https://app.cottage.abhigya.ai/device".to_string(),
            expires_in: 600,
            interval: 5,
        };
        let value = serde_json::to_value(payload).unwrap();
        assert_eq!(
            value,
            json!({
                "userCode": "ABCD-EFGH",
                "verificationUri": "https://app.cottage.abhigya.ai/device",
                "expiresIn": 600,
                "interval": 5,
            })
        );
        assert!(!value.to_string().contains("device_code"));
        assert!(!value.to_string().contains("device-code"));
    }

    #[tokio::test]
    async fn begin_returns_the_user_code_and_keeps_the_device_code_in_rust() {
        let http = FakeHttp::with(vec![Reply::Json(200, device_code_response())]);
        let service = M1AuthService::new(http, FakeStore::default());
        let begin = service.device_begin().await.unwrap();
        assert_eq!(begin.user_code, "ABCD-EFGH");
        assert_eq!(
            begin.verification_uri,
            "https://app.cottage.abhigya.ai/device"
        );
        assert_eq!(begin.expires_in, 600);
        assert_eq!(begin.interval, 5);
        let serialized = serde_json::to_string(&begin).unwrap();
        assert!(!serialized.contains("device-code"));
        assert_eq!(
            service.http.paths(),
            vec!["/api/auth/device/code".to_string()]
        );
    }

    #[tokio::test]
    async fn wait_polls_pending_then_stores_the_session_and_returns_introspection() {
        let mut code = device_code_response();
        code["interval"] = json!(1);
        let http = FakeHttp::with(vec![
            Reply::Json(200, code),
            Reply::Json(400, json!({ "error": "authorization_pending" })),
            Reply::Json(
                200,
                json!({
                    "access_token": "session-token-never-crosses-ipc",
                    "token_type": "Bearer",
                    "expires_in": 604_800,
                }),
            ),
            Reply::Json(
                200,
                json!({
                    "user": { "id": "user-1", "entitled": true },
                    "session": { "token": "session-token-never-crosses-ipc" },
                }),
            ),
        ]);
        let store = FakeStore::default();
        let service = M1AuthService::new(http, store);
        service.device_begin().await.unwrap();
        let session = tokio::time::timeout(Duration::from_secs(15), service.device_wait())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(
            serde_json::to_value(session).unwrap(),
            json!({ "userId": "user-1", "entitled": true })
        );
        assert_eq!(
            service.tokens.token.lock().unwrap().as_deref(),
            Some("session-token-never-crosses-ipc")
        );
    }

    #[tokio::test]
    async fn cancellation_stops_the_wait_loop_immediately() {
        let http = FakeHttp::with(vec![
            Reply::Json(200, device_code_response()),
            Reply::Json(400, json!({ "error": "authorization_pending" })),
        ]);
        let service = std::sync::Arc::new(M1AuthService::new(http, FakeStore::default()));
        service.device_begin().await.unwrap();
        let waiter = {
            let service = service.clone();
            tokio::spawn(async move { service.device_wait().await })
        };
        tokio::time::sleep(Duration::from_millis(25)).await;
        service.cancel_device_flow().await.unwrap();
        let result = tokio::time::timeout(Duration::from_millis(500), waiter)
            .await
            .expect("wait loop observed cancellation")
            .unwrap();
        assert_eq!(result.unwrap_err(), ERR_CANCELLED);
    }

    #[tokio::test]
    async fn session_401_forgets_the_keychain_token() {
        let http = FakeHttp::with(vec![Reply::Body(401, Vec::new())]);
        let store = FakeStore::default();
        *store.token.lock().unwrap() = Some("expired-session".to_string());
        let service = M1AuthService::new(http, store);
        assert_eq!(service.session().await.unwrap(), None);
        assert!(service.tokens.token.lock().unwrap().is_none());
    }

    #[tokio::test]
    async fn session_keeps_transport_failures_and_server_errors_distinct() {
        // A transport failure is a lost path; a non-success status is a server
        // verdict. Only the former may open a cached identity offline.
        let transport = FakeHttp::with(vec![Reply::Transport(ERR_NETWORK.to_string())]);
        let store = FakeStore::default();
        *store.token.lock().unwrap() = Some("session-token".to_string());
        let service = M1AuthService::new(transport, store);
        assert!(matches!(
            service.session().await,
            Err(error) if error == ERR_NETWORK
        ));

        let server = FakeHttp::with(vec![Reply::Body(503, Vec::new())]);
        let store = FakeStore::default();
        *store.token.lock().unwrap() = Some("session-token".to_string());
        let service = M1AuthService::new(server, store);
        assert!(matches!(
            service.session().await,
            Err(error) if error == ERR_UNAVAILABLE
        ));
    }

    #[tokio::test]
    async fn token_401_deletes_the_keychain_item_and_reports_signed_out() {
        let http = FakeHttp::with(vec![Reply::Body(401, Vec::new())]);
        let store = FakeStore::default();
        *store.token.lock().unwrap() = Some("expired-session".to_string());
        let service = M1AuthService::new(http, store);
        let result = service.token().await;
        assert!(matches!(result, Err(error) if error == ERR_SIGNED_OUT));
        assert!(service.tokens.token.lock().unwrap().is_none());
    }

    #[tokio::test]
    async fn session_parses_the_display_identity_and_never_the_raw_response() {
        let http = FakeHttp::with(vec![Reply::Json(
            200,
            json!({
                "user": {
                    "id": "user-1",
                    "email": "person@example.test",
                    "image": "https://lh3.googleusercontent.com/a/photo",
                    "entitled": true,
                },
                "session": {
                    "token": "session-token-never-crosses-ipc",
                    "expiresAt": "2099-01-01T00:00:00.000Z",
                },
            }),
        )]);
        let store = FakeStore::default();
        *store.token.lock().unwrap() = Some("session-token".to_string());
        let service = M1AuthService::new(http, store);
        let session = service.session().await.unwrap().unwrap();
        let value = serde_json::to_value(session).unwrap();
        assert_eq!(
            value,
            json!({
                "userId": "user-1",
                "entitled": true,
                "email": "person@example.test",
                "image": "https://lh3.googleusercontent.com/a/photo",
            })
        );
        let serialized = value.to_string();
        assert!(!serialized.contains("session-token"));
    }

    #[tokio::test]
    async fn token_uses_get_with_bearer_and_only_the_entitlement_token_crosses_ipc() {
        let http = FakeHttp::with(vec![Reply::Json(200, json!({ "token": jwt(900) }))]);
        let store = FakeStore::default();
        *store.token.lock().unwrap() = Some("session-token".to_string());
        let service = M1AuthService::new(http, store);
        let token = service.token().await.unwrap();

        assert!(
            service.http.posts.lock().unwrap().is_empty(),
            "the entitlement token endpoint must not be called with POST"
        );
        assert_eq!(
            service.http.methods.lock().unwrap().as_slice(),
            &[("GET", "/api/auth/entitlement-token".to_string())]
        );
        let gets = service.http.gets.lock().unwrap();
        assert_eq!(gets.len(), 1);
        assert_eq!(gets[0].0, "/api/auth/entitlement-token");
        assert_eq!(gets[0].1.as_deref(), Some("session-token"));

        // The returned token is the two-part Ed25519 form.
        assert_eq!(token.token.split('.').count(), 2);
        let value = serde_json::to_value(token).unwrap();
        assert_eq!(
            value.as_object().unwrap().keys().collect::<Vec<_>>(),
            vec!["token"]
        );
        assert!(!value.to_string().contains("session-token"));
    }

    #[tokio::test]
    async fn token_maps_402_not_entitled_and_503_auth_unavailable_without_backend_text() {
        let http = FakeHttp::with(vec![Reply::Json(
            402,
            json!({ "error": "backend entitlement detail must not cross IPC" }),
        )]);
        let store = FakeStore::default();
        *store.token.lock().unwrap() = Some("session-token".to_string());
        let service = M1AuthService::new(http, store);
        let error = service.token().await.err().expect("402 is not entitled");
        assert_eq!(error, ERR_NOT_ENTITLED);
        assert!(!error.contains("backend"));
        assert!(service.tokens.token.lock().unwrap().is_some());

        let http = FakeHttp::with(vec![Reply::Json(
            503,
            json!({ "error": "backend auth outage detail must not cross IPC" }),
        )]);
        let store = FakeStore::default();
        *store.token.lock().unwrap() = Some("session-token".to_string());
        let service = M1AuthService::new(http, store);
        let error = service.token().await.err().expect("503 is unavailable");
        assert_eq!(error, ERR_UNAVAILABLE);
        assert!(!error.contains("backend"));
    }

    #[tokio::test]
    async fn token_rejects_old_three_part_jwt_and_malformed_tokens() {
        let old = format!("header.{}.signature", jwt(900).split('.').next().unwrap());
        for bad in [old, "not-a-token".to_string(), "a.b.c".to_string()] {
            let http = FakeHttp::with(vec![Reply::Json(200, json!({ "token": bad }))]);
            let store = FakeStore::default();
            *store.token.lock().unwrap() = Some("session-token".to_string());
            let service = M1AuthService::new(http, store);
            assert_eq!(
                service.token().await.err(),
                Some(ERR_INVALID_RESPONSE.to_string())
            );
        }
    }

    #[tokio::test]
    async fn token_uses_the_cached_jwt_before_the_margin() {
        let http = FakeHttp::with(vec![
            Reply::Json(200, json!({ "token": jwt(900) })),
            Reply::Json(200, json!({ "token": jwt(900) })),
        ]);
        let store = FakeStore::default();
        *store.token.lock().unwrap() = Some("session-token".to_string());
        let service = M1AuthService::new(http, store);
        let first = service.token().await.unwrap();
        let second = service.token().await.unwrap();
        assert_eq!(first.token, second.token);
        assert_eq!(service.http.gets.lock().unwrap().len(), 1);
    }

    #[tokio::test]
    async fn control_token_uses_get_with_bearer_and_only_the_control_jwt_crosses_ipc() {
        let control = "eyJhbGciOiJFZERTQSJ9.eyJzdWIiOiJ1c2VyLTEifQ.c2lnbmF0dXJl";
        let http = FakeHttp::with(vec![Reply::Json(200, json!({ "token": control }))]);
        let store = FakeStore::default();
        *store.token.lock().unwrap() = Some("session-token".to_string());
        let service = M1AuthService::new(http, store);
        let token = service.control_token().await.unwrap();

        assert!(
            service.http.posts.lock().unwrap().is_empty(),
            "the control token endpoint must not be called with POST"
        );
        assert_eq!(
            service.http.methods.lock().unwrap().as_slice(),
            &[("GET", "/api/auth/token".to_string())]
        );
        let gets = service.http.gets.lock().unwrap();
        assert_eq!(gets.len(), 1);
        assert_eq!(gets[0].0, "/api/auth/token");
        assert_eq!(gets[0].1.as_deref(), Some("session-token"));

        assert_eq!(token.token, control);
        assert_eq!(token.token.split('.').count(), 3);
        let value = serde_json::to_value(token).unwrap();
        assert_eq!(
            value.as_object().unwrap().keys().collect::<Vec<_>>(),
            vec!["token"]
        );
        assert!(!value.to_string().contains("session-token"));
    }

    #[tokio::test]
    async fn control_token_401_deletes_the_keychain_item_and_reports_signed_out() {
        let http = FakeHttp::with(vec![Reply::Body(401, Vec::new())]);
        let store = FakeStore::default();
        *store.token.lock().unwrap() = Some("expired-session".to_string());
        let service = M1AuthService::new(http, store);
        let result = service.control_token().await;
        assert!(matches!(result, Err(error) if error == ERR_SIGNED_OUT));
        assert!(service.tokens.token.lock().unwrap().is_none());
        assert_eq!(
            service.tokens.events.lock().unwrap().as_slice(),
            &["load", "delete"]
        );
    }

    #[tokio::test]
    async fn control_token_maps_402_503_and_other_errors_without_backend_text() {
        let http = FakeHttp::with(vec![Reply::Json(
            402,
            json!({ "error": "backend entitlement detail must not cross IPC" }),
        )]);
        let store = FakeStore::default();
        *store.token.lock().unwrap() = Some("session-token".to_string());
        let service = M1AuthService::new(http, store);
        let error = service
            .control_token()
            .await
            .err()
            .expect("402 is not entitled");
        assert_eq!(error, ERR_NOT_ENTITLED);
        assert!(!error.contains("backend"));

        for status in [503, 500, 404] {
            let http = FakeHttp::with(vec![Reply::Json(
                status,
                json!({ "error": "backend auth detail must not cross IPC" }),
            )]);
            let store = FakeStore::default();
            *store.token.lock().unwrap() = Some("session-token".to_string());
            let service = M1AuthService::new(http, store);
            let error = service.control_token().await.err().expect("non-success");
            assert_eq!(error, ERR_UNAVAILABLE);
            assert!(!error.contains("backend"));
        }
    }

    #[tokio::test]
    async fn control_token_rejects_malformed_or_empty_tokens() {
        for bad in [
            json!({ "token": "" }),
            json!({ "token": "   " }),
            json!({ "token": 42 }),
            json!({ "access_token": "wrong-field" }),
            json!({}),
        ] {
            let http = FakeHttp::with(vec![Reply::Json(200, bad)]);
            let store = FakeStore::default();
            *store.token.lock().unwrap() = Some("session-token".to_string());
            let service = M1AuthService::new(http, store);
            assert_eq!(
                service.control_token().await.err(),
                Some(ERR_INVALID_RESPONSE.to_string())
            );
        }

        let unreadable = FakeHttp::with(vec![Reply::Body(200, b"not json".to_vec())]);
        let store = FakeStore::default();
        *store.token.lock().unwrap() = Some("session-token".to_string());
        let service = M1AuthService::new(unreadable, store);
        assert_eq!(
            service.control_token().await.err(),
            Some(ERR_INVALID_RESPONSE.to_string())
        );
    }

    #[tokio::test]
    async fn control_token_is_never_cached_and_requires_a_session() {
        let http = FakeHttp::with(vec![
            Reply::Json(200, json!({ "token": "first.control.jwt" })),
            Reply::Json(200, json!({ "token": "second.control.jwt" })),
        ]);
        let store = FakeStore::default();
        *store.token.lock().unwrap() = Some("session-token".to_string());
        let service = M1AuthService::new(http, store);
        let first = service.control_token().await.unwrap();
        let second = service.control_token().await.unwrap();
        assert_eq!(first.token, "first.control.jwt");
        assert_eq!(second.token, "second.control.jwt");
        assert_eq!(service.http.gets.lock().unwrap().len(), 2);

        let http = FakeHttp::with(vec![]);
        let store = FakeStore::default();
        let service = M1AuthService::new(http, store);
        assert_eq!(
            service.control_token().await.err(),
            Some(ERR_SIGNED_OUT.to_string())
        );
        assert!(service.http.gets.lock().unwrap().is_empty());
    }

    #[tokio::test]
    async fn sign_out_deletes_first_then_revokes_with_the_bearer() {
        let http = FakeHttp::with(vec![Reply::Body(204, Vec::new())]);
        let store = FakeStore::default();
        *store.token.lock().unwrap() = Some("session-token".to_string());
        let service = M1AuthService::new(http, store);
        service.sign_out().await.unwrap();
        assert!(service.tokens.token.lock().unwrap().is_none());
        assert_eq!(
            service.tokens.events.lock().unwrap().as_slice(),
            &["load", "delete"]
        );
        let posts = service.http.posts.lock().unwrap();
        assert_eq!(posts.len(), 1);
        assert_eq!(posts[0].0, "/api/auth/sign-out");
        assert_eq!(posts[0].1.as_deref(), Some("session-token"));
    }

    #[test]
    fn keychain_fake_replaces_and_removes_the_token() {
        let store = FakeStore::default();
        store.save("one").unwrap();
        assert_eq!(store.load().unwrap().as_deref(), Some("one"));
        store.save("two").unwrap();
        assert_eq!(store.load().unwrap().as_deref(), Some("two"));
        store.delete().unwrap();
        assert_eq!(store.load().unwrap(), None);
    }

    #[test]
    fn unsupported_platform_storage_fails_closed() {
        let store = UnsupportedTokenStore;
        assert_eq!(store.load().unwrap_err(), ERR_STORAGE_UNAVAILABLE);
        assert_eq!(store.save("token").unwrap_err(), ERR_STORAGE_UNAVAILABLE);
        assert_eq!(store.delete().unwrap_err(), ERR_STORAGE_UNAVAILABLE);
    }

    #[test]
    fn storage_errors_preserve_retryable_codes_and_map_everything_else() {
        assert_eq!(
            map_storage_error(ERR_STORAGE_UNAVAILABLE.to_string()),
            ERR_STORAGE_UNAVAILABLE
        );
        assert_eq!(
            map_storage_error(ERR_UNAVAILABLE.to_string()),
            ERR_UNAVAILABLE
        );
        assert_eq!(map_storage_error("backend-text".to_string()), ERR_STORAGE);
    }

    #[test]
    fn unsupported_store_fails_lazy_initialization_without_caching_it() {
        assert_eq!(
            UnsupportedTokenStore::init_store().err(),
            Some(ERR_STORAGE_UNAVAILABLE.to_string())
        );
        let state = M1AuthState::<UnsupportedTokenStore>::for_test();
        for _ in 0..2 {
            assert_eq!(
                state.service().err(),
                Some(ERR_STORAGE_UNAVAILABLE.to_string())
            );
        }
    }

    #[tokio::test]
    async fn lazy_state_reuses_one_service_and_skips_http_for_an_empty_store() {
        let state = M1AuthState::<FakeStore>::for_test();
        let first = state.service().unwrap() as *const _;
        let second = state.service().unwrap() as *const _;
        assert!(std::ptr::eq(first, second));

        // FakeStore starts empty, so session() must not reach the network.
        assert!(state.service().unwrap().session().await.unwrap().is_none());
    }

    #[test]
    fn permanent_initialization_errors_are_cached() {
        FAILING_INIT_CALLS.store(0, Ordering::SeqCst);
        let state = M1AuthState::<FailingStore>::for_test();
        for _ in 0..2 {
            assert_eq!(state.service().err(), Some(ERR_STATE.to_string()));
        }
        assert_eq!(FAILING_INIT_CALLS.load(Ordering::SeqCst), 1);
    }

    #[test]
    fn slow_down_adds_five_seconds_and_caps_the_interval() {
        assert_eq!(apply_slow_down(Duration::from_secs(5)).as_secs(), 10);
        assert_eq!(apply_slow_down(Duration::from_secs(58)).as_secs(), 60);
        assert_eq!(apply_slow_down(Duration::from_secs(60)).as_secs(), 60);
    }

    #[test]
    fn entitlement_token_without_enough_remaining_lifetime_is_not_cached() {
        assert!(entitlement_cache_deadline(&jwt(30)).is_none());
        assert!(entitlement_cache_deadline("not-a-jwt").is_none());
        assert!(entitlement_cache_deadline(&jwt(900)).is_some());
    }

    #[tokio::test]
    async fn reqwest_client_does_not_follow_redirects() {
        use std::io::{Read, Write};
        use std::net::TcpListener;
        use std::sync::atomic::{AtomicUsize, Ordering as AtomicOrdering};

        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let requests = std::sync::Arc::new(AtomicUsize::new(0));
        let counter = requests.clone();
        let server = std::thread::spawn(move || {
            for stream in listener.incoming().take(2) {
                let mut stream = stream.unwrap();
                let mut buffer = [0_u8; 2048];
                let _ = stream.read(&mut buffer);
                counter.fetch_add(1, AtomicOrdering::SeqCst);
                let response = format!(
                    "HTTP/1.1 302 Found\r\nLocation: http://127.0.0.1:{}/next\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
                    address.port()
                );
                let _ = stream.write_all(response.as_bytes());
            }
        });

        let client = build_http_client().unwrap();
        let response = client
            .get(format!("http://127.0.0.1:{}/start", address.port()))
            .send()
            .await
            .unwrap();
        assert_eq!(response.status().as_u16(), 302);
        tokio::time::sleep(Duration::from_millis(150)).await;
        assert_eq!(requests.load(AtomicOrdering::SeqCst), 1);
        drop(server);
    }

    #[tokio::test]
    async fn pass_fetch_is_limited_to_the_relay_pass_paths() {
        let store = FakeStore::default();
        *store.token.lock().unwrap() = Some("session-token".to_string());
        let http = FakeHttp::with(vec![Reply::Json(
            200,
            json!({"nonceId": "n", "nonce": "abc"}),
        )]);
        let service = M1AuthService::new(http, store);

        let rejected = service
            .pass_fetch(PassFetchRequest {
                method: "GET".to_string(),
                path: "/api/auth/get-session".to_string(),
                body: None,
            })
            .await;
        assert_eq!(rejected.unwrap_err(), ERR_STATE);

        let allowed = service
            .pass_fetch(PassFetchRequest {
                method: "GET".to_string(),
                path: "/api/relay/pass/challenge".to_string(),
                body: None,
            })
            .await
            .unwrap();
        assert_eq!(allowed.status, 200);
        assert!(allowed.body.contains("nonceId"));
    }

    fn workspace_request(method: &str, path: &str, body: Option<Value>) -> WorkspaceFetchRequest {
        WorkspaceFetchRequest {
            method: method.to_string(),
            path: path.to_string(),
            body: body.map(|value| value.to_string()),
        }
    }

    #[tokio::test]
    async fn workspace_state_gets_with_bearer_and_returns_status_and_body() {
        let service = signed_in_service(FakeHttp::with(vec![Reply::Json(
            200,
            json!({"workspace": {"id": "ws-1", "envelopeScope": "scope-1"}}),
        )]));

        let reply = service
            .workspace_fetch(workspace_request("GET", "/api/workspace", None))
            .await
            .unwrap();
        assert_eq!(reply.status, 200);
        assert_eq!(
            serde_json::from_str::<Value>(&reply.body).unwrap(),
            json!({"workspace": {"id": "ws-1", "envelopeScope": "scope-1"}})
        );
        assert!(!reply.body.contains(TOKEN));
        assert_eq!(
            service.http.gets.lock().unwrap().as_slice(),
            [("/api/workspace".to_string(), Some(TOKEN.to_string()))]
        );
        assert_eq!(
            service.http.methods.lock().unwrap().as_slice(),
            [("GET", "/api/workspace".to_string())]
        );
        assert!(service.http.posts.lock().unwrap().is_empty());
        assert!(service.http.empty_posts.lock().unwrap().is_empty());
        assert_eq!(service.tokens.token.lock().unwrap().as_deref(), Some(TOKEN));
    }

    #[tokio::test]
    async fn workspace_claim_and_device_post_parsed_json_with_bearer() {
        let claim = json!({
            "ownerAuthPub": "pub-1",
            "deviceId": "device-1",
            "label": "MacBook Pro",
        });
        let device = json!({
            "ownerAuthPub": "pub-1",
            "locator": "locator-1",
            "deviceId": "device-1",
            "label": "MacBook Pro",
        });
        let service = signed_in_service(FakeHttp::with(vec![
            Reply::Json(
                201,
                json!({"workspaceId": "ws-1", "envelopeScope": "scope-1"}),
            ),
            Reply::Json(200, json!({"status": "active", "workspaceId": "ws-1"})),
        ]));

        let claimed = service
            .workspace_fetch(workspace_request(
                "POST",
                "/api/workspace/claim",
                Some(claim.clone()),
            ))
            .await
            .unwrap();
        assert_eq!(claimed.status, 201);
        assert!(!claimed.body.contains(TOKEN));

        let reported = service
            .workspace_fetch(workspace_request(
                "POST",
                "/api/workspace/device",
                Some(device.clone()),
            ))
            .await
            .unwrap();
        assert_eq!(reported.status, 200);
        assert!(!reported.body.contains(TOKEN));

        assert_eq!(
            service.http.posts.lock().unwrap().as_slice(),
            [
                ("/api/workspace/claim".to_string(), Some(TOKEN.to_string())),
                ("/api/workspace/device".to_string(), Some(TOKEN.to_string())),
            ]
        );
        assert_eq!(
            service.http.bodies.lock().unwrap().as_slice(),
            [claim, device]
        );
        assert_eq!(
            service.http.methods.lock().unwrap().as_slice(),
            [
                ("POST", "/api/workspace/claim".to_string()),
                ("POST", "/api/workspace/device".to_string()),
            ]
        );
        assert!(service.http.gets.lock().unwrap().is_empty());
        assert!(service.http.empty_posts.lock().unwrap().is_empty());
        assert_eq!(service.tokens.token.lock().unwrap().as_deref(), Some(TOKEN));
    }

    #[tokio::test]
    async fn workspace_reset_posts_empty_with_bearer_and_no_content_type() {
        let service =
            signed_in_service(FakeHttp::with(vec![Reply::Json(200, json!({"ok": true}))]));

        let reply = service
            .workspace_fetch(workspace_request("POST", "/api/workspace/reset", None))
            .await
            .unwrap();
        assert_eq!(reply.status, 200);
        assert_eq!(
            service.http.empty_posts.lock().unwrap().as_slice(),
            [("/api/workspace/reset".to_string(), Some(TOKEN.to_string()))]
        );
        assert_eq!(
            service.http.methods.lock().unwrap().as_slice(),
            [("POST", "/api/workspace/reset".to_string())]
        );
        assert!(service.http.posts.lock().unwrap().is_empty());
        assert!(service.http.bodies.lock().unwrap().is_empty());
        assert_eq!(service.tokens.token.lock().unwrap().as_deref(), Some(TOKEN));
    }

    #[tokio::test]
    async fn reqwest_post_empty_sends_bearer_content_length_zero_and_no_body() {
        use std::io::{Read, Write};
        use std::net::TcpListener;

        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let capture = std::sync::Arc::new(StdMutex::new(String::new()));
        let captured = capture.clone();
        let server = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            stream
                .set_read_timeout(Some(Duration::from_millis(500)))
                .unwrap();
            let mut buffer = [0_u8; 4096];
            let read = stream.read(&mut buffer).unwrap();
            *captured.lock().unwrap() = String::from_utf8_lossy(&buffer[..read]).to_string();
            let body = r#"{"ok":true}"#;
            let response = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                body.len(),
                body
            );
            stream.write_all(response.as_bytes()).unwrap();
        });
        let origin = reqwest::Url::parse(&format!("http://127.0.0.1:{}", address.port())).unwrap();
        let http = ReqwestAuthHttp::new(build_http_client().unwrap(), origin);
        let reply = http
            .post_empty("/api/workspace/reset", TOKEN)
            .await
            .unwrap();
        assert_eq!(reply.status, 200);
        server.join().unwrap();
        let raw = capture.lock().unwrap().to_lowercase();
        assert!(raw.starts_with("post /api/workspace/reset http/1.1\r\n"));
        assert!(raw.contains(&format!("authorization: bearer {}", TOKEN.to_lowercase())));
        assert!(raw.contains("content-length: 0"));
        assert!(!raw.contains("content-type"));
        assert!(raw.ends_with("\r\n\r\n"));
    }

    #[tokio::test]
    async fn workspace_rejects_invalid_paths_methods_bodies_and_request_fields() {
        let valid_claim = json!({
            "ownerAuthPub": "pub-1",
            "deviceId": "device-1",
            "label": "MacBook Pro",
        });
        let oversized = {
            let mut value = valid_claim.clone();
            value["label"] = Value::String("x".repeat(MAX_WORKSPACE_REQUEST_BYTES));
            value
        };
        let bad = vec![
            workspace_request("GET", "/api/auth/get-session", None),
            workspace_request("GET", "/api/workspace?x=1", None),
            workspace_request("GET", "/api/workspace#frag", None),
            workspace_request("GET", "https://app.cottage.abhigya.ai/api/workspace", None),
            workspace_request("GET", "//evil.example/api/workspace", None),
            workspace_request("POST", "/api/workspace", None),
            workspace_request("GET", "/api/workspace/claim", None),
            workspace_request("DELETE", "/api/workspace", None),
            workspace_request("PATCH", "/api/workspace/reset", None),
            workspace_request("get", "/api/workspace", None),
            workspace_request("POST", "/api/workspace/claim", None),
            workspace_request(
                "POST",
                "/api/workspace/claim",
                Some(Value::String("   ".to_string())),
            ),
            workspace_request("POST", "/api/workspace/claim", Some(Value::Array(vec![]))),
            workspace_request("POST", "/api/workspace/claim", Some(Value::Null)),
            workspace_request(
                "POST",
                "/api/workspace/claim",
                Some(json!({
                    "ownerAuthPub": "pub-1",
                    "deviceId": "device-1",
                    "label": "MacBook Pro",
                    "extra": "no",
                })),
            ),
            workspace_request(
                "POST",
                "/api/workspace/claim",
                Some(json!({"ownerAuthPub": "pub-1", "deviceId": "device-1"})),
            ),
            workspace_request(
                "POST",
                "/api/workspace/claim",
                Some(json!({"ownerAuthPub": "pub-1", "deviceId": 7, "label": "Mac"})),
            ),
            workspace_request(
                "POST",
                "/api/workspace/claim",
                Some(json!({"ownerAuthPub": "pub-1", "deviceId": "d", "label": null})),
            ),
            workspace_request(
                "POST",
                "/api/workspace/claim",
                Some(json!({
                    "ownerAuthPub": "pub-1",
                    "deviceId": "d",
                    "label": "Mac",
                    "locator": "not-allowed"
                })),
            ),
            workspace_request("POST", "/api/workspace/device", None),
            workspace_request(
                "POST",
                "/api/workspace/device",
                Some(json!({
                    "ownerAuthPub": "pub-1",
                    "deviceId": "d",
                    "label": "Mac",
                    "locator": null
                })),
            ),
            workspace_request(
                "POST",
                "/api/workspace/device",
                Some(json!({
                    "ownerAuthPub": "pub-1",
                    "deviceId": "d",
                    "label": ["Mac"]
                })),
            ),
            workspace_request("POST", "/api/workspace/device", Some(oversized)),
            workspace_request("GET", "/api/workspace", Some(json!({}))),
            workspace_request(
                "POST",
                "/api/workspace/reset",
                Some(json!({"anything": true})),
            ),
        ];

        for request in bad {
            let service = signed_in_service(FakeHttp::with(Vec::new()));
            let error = service
                .workspace_fetch(request)
                .await
                .err()
                .expect("invalid workspace request");
            assert!(
                error == ERR_STATE || error == ERR_INVALID,
                "unexpected error code {error}"
            );
            assert!(service.http.methods.lock().unwrap().is_empty());
            assert!(service.http.posts.lock().unwrap().is_empty());
            assert!(service.http.empty_posts.lock().unwrap().is_empty());
            assert_eq!(service.tokens.token.lock().unwrap().as_deref(), Some(TOKEN));
        }

        let valid = json!({"method": "GET", "path": "/api/workspace", "body": null});
        assert!(serde_json::from_value::<WorkspaceFetchRequest>(valid.clone()).is_ok());
        let mut with_extra = valid;
        with_extra["extra"] = json!("no");
        assert!(serde_json::from_value::<WorkspaceFetchRequest>(with_extra).is_err());
    }

    #[tokio::test]
    async fn workspace_missing_session_returns_signed_out_without_http() {
        let service = M1AuthService::new(FakeHttp::with(Vec::new()), FakeStore::default());
        let error = service
            .workspace_fetch(workspace_request("GET", "/api/workspace", None))
            .await
            .err()
            .expect("missing session");
        assert_eq!(error, ERR_SIGNED_OUT);
        assert!(!error.contains(TOKEN));
        assert!(service.http.methods.lock().unwrap().is_empty());
        assert!(service.http.gets.lock().unwrap().is_empty());
        assert!(service.http.posts.lock().unwrap().is_empty());
        assert!(service.http.empty_posts.lock().unwrap().is_empty());
    }

    #[tokio::test]
    async fn workspace_401_discards_the_stored_session_and_returns_signed_out() {
        let service = signed_in_service(FakeHttp::with(vec![Reply::Json(
            401,
            json!({"error": "unauthorized"}),
        )]));
        *service.jwt_cache.lock().await = Some(CachedJwt {
            token: jwt(600),
            valid_until: Instant::now() + Duration::from_secs(600),
        });

        let error = service
            .workspace_fetch(workspace_request("GET", "/api/workspace", None))
            .await
            .err()
            .expect("401 is signed-out");
        assert_eq!(error, ERR_SIGNED_OUT);
        assert!(!error.contains(TOKEN));
        assert_eq!(service.tokens.token.lock().unwrap().as_deref(), None);
        assert!(service.jwt_cache.lock().await.is_none());
        assert!(service.tokens.events.lock().unwrap().contains(&"delete"));
        assert_eq!(service.http.methods.lock().unwrap().len(), 1);
    }

    #[tokio::test]
    async fn workspace_failures_map_to_fixed_codes_and_never_leak_the_token() {
        let timeout_service = signed_in_service(FakeHttp::with(vec![Reply::Pending]));
        let started = Instant::now();
        let error = timeout_service
            .workspace_fetch_with_budget(
                workspace_request("GET", "/api/workspace", None),
                Duration::from_millis(20),
            )
            .await
            .err()
            .expect("timed out");
        assert_eq!(error, ERR_UNAVAILABLE);
        assert!(!error.contains(TOKEN));
        assert!(started.elapsed() < Duration::from_secs(2));

        let cases = vec![
            (Reply::Transport(ERR_NETWORK.to_string()), ERR_NETWORK),
            (
                Reply::Transport(format!("transport leaked {TOKEN}")),
                ERR_NETWORK,
            ),
            (
                Reply::Transport(format!("invalid-response {TOKEN}")),
                ERR_NETWORK,
            ),
            (
                Reply::Body(200, vec![0xff, 0xfe, 0xfd]),
                ERR_INVALID_RESPONSE,
            ),
            (
                Reply::Body(200, vec![b'x'; MAX_RESPONSE_BYTES + 1]),
                ERR_INVALID_RESPONSE,
            ),
        ];
        for (reply, expected) in cases {
            let service = signed_in_service(FakeHttp::with(vec![reply]));
            let error = service
                .workspace_fetch(workspace_request("GET", "/api/workspace", None))
                .await
                .err()
                .expect("fixed workspace failure");
            assert_eq!(error, expected);
            assert!(!error.contains(TOKEN));
        }
    }

    const STORE_CREDENTIAL: &str = "store-credential-never-logged-jws-or-token";

    fn store_link_request(
        channel: &str,
        product_id: &str,
        credential: &str,
    ) -> BillingStoreLinkRequest {
        BillingStoreLinkRequest {
            channel: channel.to_string(),
            product_id: product_id.to_string(),
            credential: credential.to_string(),
        }
    }

    #[tokio::test]
    async fn billing_overview_gets_with_bearer_and_returns_status_and_body() {
        let service = signed_in_service(FakeHttp::with(vec![
            Reply::Json(
                200,
                json!({"plan": "free", "subscription": null, "internalBudgetMicros": 42}),
            ),
            Reply::Body(200, b"not json but utf8".to_vec()),
        ]));

        let reply = service.billing_overview().await.unwrap();
        assert_eq!(reply.status, 200);
        assert_eq!(
            serde_json::from_str::<Value>(&reply.body).unwrap(),
            json!({"plan": "free", "subscription": null, "internalBudgetMicros": 42})
        );
        assert!(!reply.body.contains(TOKEN));

        let raw = service.billing_overview().await.unwrap();
        assert_eq!(raw.status, 200);
        assert_eq!(raw.body, "not json but utf8");

        assert_eq!(
            service.http.gets.lock().unwrap().as_slice(),
            [
                ("/api/billing/overview".to_string(), Some(TOKEN.to_string())),
                ("/api/billing/overview".to_string(), Some(TOKEN.to_string())),
            ]
        );
        assert_eq!(
            service.http.methods.lock().unwrap().as_slice(),
            [
                ("GET", "/api/billing/overview".to_string()),
                ("GET", "/api/billing/overview".to_string()),
            ]
        );
        assert!(service.http.posts.lock().unwrap().is_empty());
        assert!(service.http.bodies.lock().unwrap().is_empty());
        assert_eq!(service.tokens.token.lock().unwrap().as_deref(), Some(TOKEN));
    }

    #[tokio::test]
    async fn billing_overview_preserves_other_statuses_and_keeps_the_session() {
        let service = signed_in_service(FakeHttp::with(vec![Reply::Json(
            503,
            json!({"error": "billing_unavailable"}),
        )]));
        let reply = service.billing_overview().await.unwrap();
        assert_eq!(reply.status, 503);
        assert_eq!(
            serde_json::from_str::<Value>(&reply.body).unwrap(),
            json!({"error": "billing_unavailable"})
        );
        assert_eq!(service.tokens.token.lock().unwrap().as_deref(), Some(TOKEN));
    }

    #[tokio::test]
    async fn billing_overview_401_discards_the_session() {
        let service = signed_in_service(FakeHttp::with(vec![Reply::Json(
            401,
            json!({"error": "signed-out"}),
        )]));
        assert_eq!(
            service
                .billing_overview()
                .await
                .err()
                .expect("billing error"),
            ERR_SIGNED_OUT
        );
        assert!(service.tokens.token.lock().unwrap().is_none());
    }

    #[tokio::test]
    async fn billing_store_link_posts_each_store_body_with_bearer() {
        let apple = signed_in_service(FakeHttp::with(vec![Reply::Json(200, json!({"ok": true}))]));
        let reply = apple
            .billing_store_link(store_link_request(
                "app_store",
                "ai.cottage.app.pro.monthly",
                STORE_CREDENTIAL,
            ))
            .await
            .unwrap();
        assert_eq!(reply.status, 200);
        assert_eq!(
            serde_json::from_str::<Value>(&reply.body).unwrap(),
            json!({"ok": true})
        );
        assert_eq!(apple.http.paths(), vec!["/api/billing/store/apple"]);
        assert_eq!(
            apple.http.posts.lock().unwrap().as_slice(),
            [(
                "/api/billing/store/apple".to_string(),
                Some(TOKEN.to_string())
            )]
        );
        assert_eq!(
            apple.http.bodies.lock().unwrap().as_slice(),
            [json!({
                "productId": "ai.cottage.app.pro.monthly",
                "signedTransactionInfo": STORE_CREDENTIAL,
            })]
        );
        let apple_body = serde_json::to_string(&apple.http.bodies.lock().unwrap()[0]).unwrap();
        assert!(!apple_body.contains(TOKEN));
        assert_eq!(apple.tokens.token.lock().unwrap().as_deref(), Some(TOKEN));

        let google = signed_in_service(FakeHttp::with(vec![Reply::Json(200, json!({"ok": true}))]));
        let reply = google
            .billing_store_link(store_link_request(
                "google_play",
                "cottage_pro_monthly",
                STORE_CREDENTIAL,
            ))
            .await
            .unwrap();
        assert_eq!(reply.status, 200);
        assert_eq!(google.http.paths(), vec!["/api/billing/store/google"]);
        assert_eq!(
            google.http.posts.lock().unwrap().as_slice(),
            [(
                "/api/billing/store/google".to_string(),
                Some(TOKEN.to_string())
            )]
        );
        assert_eq!(
            google.http.bodies.lock().unwrap().as_slice(),
            [json!({
                "productId": "cottage_pro_monthly",
                "purchaseToken": STORE_CREDENTIAL,
            })]
        );
        let google_body = serde_json::to_string(&google.http.bodies.lock().unwrap()[0]).unwrap();
        assert!(!google_body.contains(TOKEN));
        assert!(google.http.gets.lock().unwrap().is_empty());
        assert_eq!(google.tokens.token.lock().unwrap().as_deref(), Some(TOKEN));
    }

    #[tokio::test]
    async fn billing_store_link_preserves_other_statuses_and_401_discards_the_session() {
        let conflict = signed_in_service(FakeHttp::with(vec![Reply::Json(
            409,
            json!({"error": "already_subscribed"}),
        )]));
        let reply = conflict
            .billing_store_link(store_link_request(
                "google_play",
                "cottage_max_yearly",
                STORE_CREDENTIAL,
            ))
            .await
            .unwrap();
        assert_eq!(reply.status, 409);
        assert_eq!(
            serde_json::from_str::<Value>(&reply.body).unwrap(),
            json!({"error": "already_subscribed"})
        );
        assert_eq!(
            conflict.tokens.token.lock().unwrap().as_deref(),
            Some(TOKEN)
        );

        let unauthorized = signed_in_service(FakeHttp::with(vec![Reply::Json(
            401,
            json!({"error": "signed-out"}),
        )]));
        let error = unauthorized
            .billing_store_link(store_link_request(
                "app_store",
                "ai.cottage.app.ultra.yearly",
                STORE_CREDENTIAL,
            ))
            .await
            .err()
            .expect("billing error");
        assert_eq!(error, ERR_SIGNED_OUT);
        assert!(!error.contains(TOKEN));
        assert!(!error.contains(STORE_CREDENTIAL));
        assert!(unauthorized.tokens.token.lock().unwrap().is_none());
    }

    #[tokio::test]
    async fn billing_store_link_rejects_bad_shape_before_http_without_echoing_credential() {
        let long_product = "p".repeat(MAX_BILLING_PRODUCT_ID_BYTES + 1);
        let long_credential = format!("secret-{}", "c".repeat(MAX_BILLING_CREDENTIAL_BYTES));
        let cases = vec![
            ("razorpay", "ai.cottage.app.pro.monthly", STORE_CREDENTIAL),
            ("APP_STORE", "ai.cottage.app.pro.monthly", STORE_CREDENTIAL),
            ("app_store", "", STORE_CREDENTIAL),
            ("app_store", "   ", STORE_CREDENTIAL),
            ("google_play", long_product.as_str(), STORE_CREDENTIAL),
            ("app_store", "ai.cottage.app.pro.monthly", ""),
            ("google_play", "cottage_pro_monthly", "   "),
            (
                "app_store",
                "ai.cottage.app.pro.monthly",
                long_credential.as_str(),
            ),
        ];
        for (channel, product_id, credential) in cases {
            let service = signed_in_service(FakeHttp::with(Vec::new()));
            let error = service
                .billing_store_link(store_link_request(channel, product_id, credential))
                .await
                .err()
                .expect("billing error");
            assert_eq!(error, ERR_INVALID);
            if !credential.is_empty() {
                assert!(!error.contains(credential));
            }
            assert!(!error.contains(TOKEN));
            assert!(service.http.posts.lock().unwrap().is_empty());
            assert!(service.http.gets.lock().unwrap().is_empty());
            assert_eq!(service.tokens.token.lock().unwrap().as_deref(), Some(TOKEN));
        }
    }

    #[tokio::test]
    async fn billing_store_link_accepts_shape_at_the_limits() {
        let product_id = "p".repeat(MAX_BILLING_PRODUCT_ID_BYTES);
        let credential = "c".repeat(MAX_BILLING_CREDENTIAL_BYTES);
        let service = signed_in_service(FakeHttp::with(vec![Reply::Json(200, json!({}))]));
        let reply = service
            .billing_store_link(store_link_request("google_play", &product_id, &credential))
            .await
            .unwrap();
        assert_eq!(reply.status, 200);
        assert_eq!(service.http.paths(), vec!["/api/billing/store/google"]);
    }

    fn checkout_request(plan: &str, cycle: &str, currency: &str) -> BillingCheckoutRequest {
        BillingCheckoutRequest {
            plan: plan.to_string(),
            cycle: cycle.to_string(),
            currency: currency.to_string(),
        }
    }

    #[test]
    fn billing_checkout_request_shape_is_strict() {
        let valid: BillingCheckoutRequest = serde_json::from_value(json!({
            "plan": "pro",
            "cycle": "monthly",
            "currency": "USD",
        }))
        .expect("valid checkout request");
        assert_eq!(valid.plan, "pro");
        assert_eq!(valid.cycle, "monthly");
        assert_eq!(valid.currency, "USD");

        for bad in [
            json!({"plan": "pro", "cycle": "monthly"}),
            json!({"plan": "pro", "cycle": "monthly", "currency": "USD", "returnUrl": "http://127.0.0.1:1"}),
            json!({"plan": "pro", "cycle": "monthly", "currency": "USD", "extra": true}),
        ] {
            assert!(serde_json::from_value::<BillingCheckoutRequest>(bad).is_err());
        }
    }

    #[tokio::test]
    async fn billing_checkout_posts_selection_with_bearer_and_returns_status_and_body() {
        let service = signed_in_service(FakeHttp::with(vec![
            Reply::Json(
                200,
                json!({
                    "checkoutUrl": "https://checkout.example.test/session/abc",
                    "razorpay": {"keyId": "rzp_test_123", "subscriptionId": "sub_UF123abc"},
                    "internalBudgetMicros": 42,
                }),
            ),
            Reply::Body(200, b"not json but utf8".to_vec()),
        ]));

        let reply = service
            .billing_checkout(checkout_request("max", "yearly", "INR"))
            .await
            .unwrap();
        assert_eq!(reply.status, 200);
        assert_eq!(
            serde_json::from_str::<Value>(&reply.body).unwrap(),
            json!({
                "checkoutUrl": "https://checkout.example.test/session/abc",
                "razorpay": {"keyId": "rzp_test_123", "subscriptionId": "sub_UF123abc"},
                "internalBudgetMicros": 42,
            })
        );
        assert!(!reply.body.contains(TOKEN));

        let raw = service
            .billing_checkout(checkout_request("pro", "monthly", "USD"))
            .await
            .unwrap();
        assert_eq!(raw.status, 200);
        assert_eq!(raw.body, "not json but utf8");

        assert_eq!(
            service.http.posts.lock().unwrap().as_slice(),
            [
                (BILLING_CHECKOUT_PATH.to_string(), Some(TOKEN.to_string())),
                (BILLING_CHECKOUT_PATH.to_string(), Some(TOKEN.to_string())),
            ]
        );
        assert_eq!(
            service.http.methods.lock().unwrap().as_slice(),
            [
                ("POST", BILLING_CHECKOUT_PATH.to_string()),
                ("POST", BILLING_CHECKOUT_PATH.to_string()),
            ]
        );
        assert_eq!(
            service.http.bodies.lock().unwrap().as_slice(),
            [
                json!({"plan": "max", "cycle": "yearly", "currency": "INR"}),
                json!({"plan": "pro", "cycle": "monthly", "currency": "USD"}),
            ]
        );
        assert!(service.http.gets.lock().unwrap().is_empty());
        assert_eq!(service.tokens.token.lock().unwrap().as_deref(), Some(TOKEN));
    }

    #[tokio::test]
    async fn billing_checkout_preserves_other_statuses_and_keeps_the_session() {
        for (status, error) in [
            (400, "invalid_request"),
            (409, "already_subscribed"),
            (503, "billing_unavailable"),
        ] {
            let service = signed_in_service(FakeHttp::with(vec![Reply::Json(
                status,
                json!({"error": error}),
            )]));
            let reply = service
                .billing_checkout(checkout_request("pro", "monthly", "USD"))
                .await
                .unwrap();
            assert_eq!(reply.status, status);
            assert_eq!(
                serde_json::from_str::<Value>(&reply.body).unwrap(),
                json!({"error": error})
            );
            assert_eq!(service.tokens.token.lock().unwrap().as_deref(), Some(TOKEN));
        }
    }

    #[tokio::test]
    async fn billing_checkout_401_discards_the_session() {
        let service = signed_in_service(FakeHttp::with(vec![Reply::Json(
            401,
            json!({"error": "signed-out"}),
        )]));
        let error = service
            .billing_checkout(checkout_request("ultra", "yearly", "INR"))
            .await
            .err()
            .expect("billing error");
        assert_eq!(error, ERR_SIGNED_OUT);
        assert!(!error.contains(TOKEN));
        assert!(service.tokens.token.lock().unwrap().is_none());
    }

    #[tokio::test]
    async fn billing_checkout_rejects_bad_shape_before_http() {
        let cases = [
            ("free", "monthly", "USD"),
            ("PRO", "monthly", "USD"),
            ("", "monthly", "USD"),
            ("pro", "weekly", "USD"),
            ("pro", "MONTHLY", "USD"),
            ("pro", "monthly", "EUR"),
            ("pro", "monthly", "usd"),
            ("pro", "monthly", ""),
        ];
        for (plan, cycle, currency) in cases {
            let service = signed_in_service(FakeHttp::with(Vec::new()));
            let error = service
                .billing_checkout(checkout_request(plan, cycle, currency))
                .await
                .err()
                .expect("billing error");
            assert_eq!(error, ERR_INVALID);
            for value in [plan, cycle, currency] {
                if !value.is_empty() {
                    assert!(!error.contains(value));
                }
            }
            assert!(!error.contains(TOKEN));
            assert!(service.http.posts.lock().unwrap().is_empty());
            assert!(service.http.gets.lock().unwrap().is_empty());
            assert_eq!(service.tokens.token.lock().unwrap().as_deref(), Some(TOKEN));
        }
    }

    #[tokio::test]
    async fn billing_checkout_requires_a_keychain_session() {
        let service = M1AuthService::new(FakeHttp::with(Vec::new()), FakeStore::default());
        let error = service
            .billing_checkout(checkout_request("pro", "monthly", "USD"))
            .await
            .err()
            .expect("billing error");
        assert_eq!(error, ERR_SIGNED_OUT);
        assert!(service.http.posts.lock().unwrap().is_empty());
        assert!(service.http.gets.lock().unwrap().is_empty());
    }

    #[tokio::test]
    async fn billing_checkout_non_utf8_and_transport_errors_are_fixed_codes() {
        let malformed = signed_in_service(FakeHttp::with(vec![Reply::Body(200, vec![0xff, 0xfe])]));
        assert_eq!(
            malformed
                .billing_checkout(checkout_request("pro", "monthly", "USD"))
                .await
                .err()
                .expect("billing error"),
            ERR_INVALID_RESPONSE
        );

        let offline = signed_in_service(FakeHttp::with(vec![Reply::Transport(
            ERR_NETWORK.to_string(),
        )]));
        let error = offline
            .billing_checkout(checkout_request("pro", "monthly", "USD"))
            .await
            .err()
            .expect("billing error");
        assert_eq!(error, ERR_NETWORK);
        assert!(!error.contains(TOKEN));
    }

    #[tokio::test]
    async fn billing_methods_require_a_keychain_session() {
        let service = M1AuthService::new(FakeHttp::with(Vec::new()), FakeStore::default());
        assert_eq!(
            service
                .billing_overview()
                .await
                .err()
                .expect("billing error"),
            ERR_SIGNED_OUT
        );
        assert_eq!(
            service
                .billing_store_link(store_link_request(
                    "app_store",
                    "ai.cottage.app.pro.monthly",
                    STORE_CREDENTIAL,
                ))
                .await
                .err()
                .expect("billing error"),
            ERR_SIGNED_OUT
        );
        assert!(service.http.gets.lock().unwrap().is_empty());
        assert!(service.http.posts.lock().unwrap().is_empty());
    }

    #[tokio::test]
    async fn billing_non_utf8_replies_and_transport_errors_are_fixed_codes() {
        let overview = signed_in_service(FakeHttp::with(vec![Reply::Body(200, vec![0xff, 0xfe])]));
        assert_eq!(
            overview
                .billing_overview()
                .await
                .err()
                .expect("billing error"),
            ERR_INVALID_RESPONSE
        );

        let link = signed_in_service(FakeHttp::with(vec![Reply::Body(200, vec![0xff, 0xfe])]));
        assert_eq!(
            link.billing_store_link(store_link_request(
                "google_play",
                "cottage_pro_monthly",
                STORE_CREDENTIAL,
            ))
            .await
            .err()
            .expect("invalid response"),
            ERR_INVALID_RESPONSE
        );

        let overview_network = signed_in_service(FakeHttp::with(vec![Reply::Transport(
            ERR_NETWORK.to_string(),
        )]));
        assert_eq!(
            overview_network
                .billing_overview()
                .await
                .err()
                .expect("billing error"),
            ERR_NETWORK
        );

        let link_network = signed_in_service(FakeHttp::with(vec![Reply::Transport(
            ERR_NETWORK.to_string(),
        )]));
        let error = link_network
            .billing_store_link(store_link_request(
                "app_store",
                "ai.cottage.app.pro.monthly",
                STORE_CREDENTIAL,
            ))
            .await
            .err()
            .expect("billing error");
        assert_eq!(error, ERR_NETWORK);
        assert!(!error.contains(TOKEN));
        assert!(!error.contains(STORE_CREDENTIAL));
    }

    fn team_request(value: Value) -> BillingTeamRequest {
        serde_json::from_value(value).expect("team request shape")
    }

    #[test]
    fn billing_team_request_shape_is_strict() {
        let valid = team_request(json!({"op": "switchWorkspace", "workspaceId": "personal"}));
        assert_eq!(valid.op, "switchWorkspace");
        assert!(serde_json::from_value::<BillingTeamRequest>(json!({})).is_err());
        assert!(serde_json::from_value::<BillingTeamRequest>(json!({
            "op": "switchWorkspace",
            "workspaceId": "ws-1",
            "extra": true
        }))
        .is_err());
        assert!(serde_json::from_value::<BillingTeamRequest>(json!({
            "op": "switchWorkspace",
            "workspace_id": "ws-1"
        }))
        .is_err());
        assert!(serde_json::from_value::<BillingTeamRequest>(json!({
            "op": "teamCheckout",
            "name": "Acme",
            "seats": 2.5,
            "billingCycle": "monthly",
            "currency": "USD"
        }))
        .is_err());
    }

    #[tokio::test]
    async fn billing_team_request_routes_each_operation_with_bearer_and_fixed_body() {
        let token = "a".repeat(32);
        let posts = vec![
            (
                "switchWorkspace",
                json!({"op": "switchWorkspace", "workspaceId": "ws-1"}),
                BILLING_WORKSPACES_ACTIVE_PATH,
                json!({"workspaceId": "ws-1"}),
            ),
            (
                "teamCheckout",
                json!({
                    "op": "teamCheckout",
                    "name": "  Acme Corp  ",
                    "seats": 3,
                    "billingCycle": "monthly",
                    "currency": "USD"
                }),
                BILLING_TEAM_CHECKOUT_PATH,
                json!({
                    "name": "Acme Corp",
                    "seats": 3,
                    "billingCycle": "monthly",
                    "currency": "USD"
                }),
            ),
            (
                "inviteMember",
                json!({
                    "op": "inviteMember",
                    "workspaceId": "ws-1",
                    "email": "  User@Example.COM ",
                    "role": "admin"
                }),
                BILLING_TEAM_INVITES_PATH,
                json!({
                    "workspaceId": "ws-1",
                    "email": "user@example.com",
                    "role": "admin"
                }),
            ),
            (
                "revokeInvite",
                json!({"op": "revokeInvite", "workspaceId": "ws-1", "inviteId": "inv-1"}),
                BILLING_TEAM_INVITES_REVOKE_PATH,
                json!({"workspaceId": "ws-1", "inviteId": "inv-1"}),
            ),
            (
                "previewInvite",
                json!({"op": "previewInvite", "token": token}),
                BILLING_TEAM_INVITES_PREVIEW_PATH,
                json!({"token": token}),
            ),
            (
                "acceptInvite",
                json!({"op": "acceptInvite", "token": token}),
                BILLING_TEAM_INVITES_ACCEPT_PATH,
                json!({"token": token}),
            ),
            (
                "updateMemberRole",
                json!({
                    "op": "updateMemberRole",
                    "workspaceId": "ws-1",
                    "userId": "user-2",
                    "role": "member"
                }),
                BILLING_TEAM_MEMBERS_ROLE_PATH,
                json!({"workspaceId": "ws-1", "userId": "user-2", "role": "member"}),
            ),
            (
                "removeMember",
                json!({"op": "removeMember", "workspaceId": "ws-1", "userId": "user-2"}),
                BILLING_TEAM_MEMBERS_REMOVE_PATH,
                json!({"workspaceId": "ws-1", "userId": "user-2"}),
            ),
            (
                "leaveTeam",
                json!({"op": "leaveTeam", "workspaceId": "ws-1"}),
                BILLING_TEAM_LEAVE_PATH,
                json!({"workspaceId": "ws-1"}),
            ),
            (
                "transferOwnership",
                json!({"op": "transferOwnership", "workspaceId": "ws-1", "userId": "user-2"}),
                BILLING_TEAM_TRANSFER_PATH,
                json!({"workspaceId": "ws-1", "userId": "user-2"}),
            ),
            (
                "updateSeats",
                json!({"op": "updateSeats", "workspaceId": "ws-1", "seats": 12}),
                BILLING_TEAM_SEATS_PATH,
                json!({"workspaceId": "ws-1", "seats": 12}),
            ),
            (
                "cancelTeam",
                json!({"op": "cancelTeam", "workspaceId": "ws-1"}),
                BILLING_TEAM_CANCEL_PATH,
                json!({"workspaceId": "ws-1"}),
            ),
        ];
        for (name, request, path, body) in posts {
            let service =
                signed_in_service(FakeHttp::with(vec![Reply::Json(202, json!({"ok": true}))]));
            let reply = service
                .billing_team_request(team_request(request))
                .await
                .unwrap_or_else(|error| panic!("{name}: {error}"));
            assert_eq!(reply.status, 202, "{name}");
            assert_eq!(
                serde_json::from_str::<Value>(&reply.body).unwrap(),
                json!({"ok": true}),
                "{name}"
            );
            assert_eq!(service.http.paths(), vec![path], "{name}");
            assert_eq!(
                service.http.posts.lock().unwrap().as_slice(),
                [(path.to_string(), Some(TOKEN.to_string()))],
                "{name}"
            );
            assert_eq!(
                service.http.bodies.lock().unwrap().as_slice(),
                [body],
                "{name}"
            );
            assert!(service.http.gets.lock().unwrap().is_empty(), "{name}");
            assert_eq!(service.tokens.token.lock().unwrap().as_deref(), Some(TOKEN));
        }

        let detail = signed_in_service(FakeHttp::with(vec![Reply::Json(
            200,
            json!({"workspace": {}}),
        )]));
        let reply = detail
            .billing_team_request(team_request(json!({
                "op": "teamDetail",
                "workspaceId": "ws-1"
            })))
            .await
            .unwrap();
        assert_eq!(reply.status, 200);
        assert_eq!(
            detail.http.gets.lock().unwrap().as_slice(),
            [(
                "/api/billing/team/ws-1".to_string(),
                Some(TOKEN.to_string())
            )]
        );
        assert!(detail.http.posts.lock().unwrap().is_empty());
        assert_eq!(detail.tokens.token.lock().unwrap().as_deref(), Some(TOKEN));
    }

    #[tokio::test]
    async fn billing_team_request_rejects_bad_shape_before_http_without_echo() {
        let long_name = "n".repeat(81);
        let bad_token = "secret-token-short";
        let bad = vec![
            json!({"op": "unknownOp"}),
            json!({"op": "switchWorkspace"}),
            json!({"op": "switchWorkspace", "workspaceId": "ws/1"}),
            json!({"op": "switchWorkspace", "workspaceId": ""}),
            json!({"op": "switchWorkspace", "workspaceId": "w".repeat(129)}),
            json!({"op": "switchWorkspace", "workspaceId": "ws-1", "name": "extra"}),
            json!({
                "op": "teamCheckout",
                "name": "bad\u{0007}name",
                "seats": 2,
                "billingCycle": "monthly",
                "currency": "USD"
            }),
            json!({
                "op": "teamCheckout",
                "name": long_name,
                "seats": 2,
                "billingCycle": "monthly",
                "currency": "USD"
            }),
            json!({
                "op": "teamCheckout",
                "name": "Acme",
                "seats": 1,
                "billingCycle": "monthly",
                "currency": "USD"
            }),
            json!({
                "op": "teamCheckout",
                "name": "Acme",
                "seats": 51,
                "billingCycle": "monthly",
                "currency": "USD"
            }),
            json!({
                "op": "teamCheckout",
                "name": "Acme",
                "seats": 2,
                "billingCycle": "weekly",
                "currency": "USD"
            }),
            json!({
                "op": "teamCheckout",
                "name": "Acme",
                "seats": 2,
                "billingCycle": "monthly",
                "currency": "EUR"
            }),
            json!({
                "op": "inviteMember",
                "workspaceId": "ws-1",
                "email": "secret-no-domain",
                "role": "admin"
            }),
            json!({
                "op": "inviteMember",
                "workspaceId": "ws-1",
                "email": "a@b.co",
                "role": "owner"
            }),
            json!({
                "op": "inviteMember",
                "workspaceId": "ws-1",
                "email": "a@b.co",
                "role": "member",
                "name": "extra"
            }),
            json!({"op": "previewInvite", "token": bad_token}),
            json!({"op": "acceptInvite", "token": "t".repeat(129)}),
            json!({"op": "teamDetail", "workspaceId": "ws-1", "token": bad_token}),
            json!({
                "op": "updateMemberRole",
                "workspaceId": "ws-1",
                "userId": "u-1",
                "role": "owner"
            }),
        ];
        for request in bad {
            let service = signed_in_service(FakeHttp::with(Vec::new()));
            let error = service
                .billing_team_request(team_request(request))
                .await
                .err()
                .expect("team request error");
            assert_eq!(error, ERR_INVALID);
            assert!(!error.contains(TOKEN));
            assert!(!error.contains(bad_token));
            assert!(!error.contains("secret"));
            assert!(!error.contains("Control"));
            assert!(service.http.gets.lock().unwrap().is_empty());
            assert!(service.http.posts.lock().unwrap().is_empty());
            assert_eq!(service.tokens.token.lock().unwrap().as_deref(), Some(TOKEN));
        }
    }

    #[tokio::test]
    async fn billing_team_request_401_discards_session() {
        let service = signed_in_service(FakeHttp::with(vec![Reply::Json(
            401,
            json!({"error": "signed-out"}),
        )]));
        let error = service
            .billing_team_request(team_request(json!({
                "op": "teamDetail",
                "workspaceId": "ws-1"
            })))
            .await
            .err()
            .expect("team request error");
        assert_eq!(error, ERR_SIGNED_OUT);
        assert!(!error.contains(TOKEN));
        assert!(service.tokens.token.lock().unwrap().is_none());
    }

    #[tokio::test]
    async fn billing_team_request_preserves_statuses_and_maps_transport_errors() {
        let service = signed_in_service(FakeHttp::with(vec![Reply::Json(
            409,
            json!({"error": "owner_must_transfer"}),
        )]));
        let reply = service
            .billing_team_request(team_request(json!({
                "op": "leaveTeam",
                "workspaceId": "ws-1"
            })))
            .await
            .unwrap();
        assert_eq!(reply.status, 409);
        assert_eq!(
            serde_json::from_str::<Value>(&reply.body).unwrap(),
            json!({"error": "owner_must_transfer"})
        );
        assert_eq!(service.tokens.token.lock().unwrap().as_deref(), Some(TOKEN));

        let malformed = signed_in_service(FakeHttp::with(vec![Reply::Body(200, vec![0xff, 0xfe])]));
        assert_eq!(
            malformed
                .billing_team_request(team_request(json!({
                    "op": "cancelTeam",
                    "workspaceId": "ws-1"
                })))
                .await
                .err()
                .expect("team request error"),
            ERR_INVALID_RESPONSE
        );

        let offline = signed_in_service(FakeHttp::with(vec![Reply::Transport(
            ERR_NETWORK.to_string(),
        )]));
        let error = offline
            .billing_team_request(team_request(json!({
                "op": "updateSeats",
                "workspaceId": "ws-1",
                "seats": 3
            })))
            .await
            .err()
            .expect("team request error");
        assert_eq!(error, ERR_NETWORK);
        assert!(!error.contains(TOKEN));
    }

    #[tokio::test]
    async fn billing_team_request_requires_a_keychain_session() {
        let service = M1AuthService::new(FakeHttp::with(Vec::new()), FakeStore::default());
        let error = service
            .billing_team_request(team_request(json!({
                "op": "switchWorkspace",
                "workspaceId": "personal"
            })))
            .await
            .err()
            .expect("team request error");
        assert_eq!(error, ERR_SIGNED_OUT);
        assert!(service.http.gets.lock().unwrap().is_empty());
        assert!(service.http.posts.lock().unwrap().is_empty());
    }

    fn feedback_request(value: Value) -> FeedbackSubmitRequest {
        serde_json::from_value(value).expect("feedback request shape")
    }

    fn valid_feedback_json() -> Value {
        json!({
            "kind": "bug",
            "title": "Sign-in fails",
            "details": "Happens after the update.",
            "platform": "desktop",
            "appVersion": "1.2.3"
        })
    }

    #[tokio::test]
    async fn feedback_submit_posts_exact_trimmed_body_with_bearer() {
        let service = signed_in_service(FakeHttp::with(vec![Reply::Json(
            201,
            json!({"id": "feedback-1"}),
        )]));
        let status = service
            .feedback_submit(feedback_request(json!({
                "kind": "  bug  ",
                "title": "  Sign-in fails  ",
                "details": "  Happens after the update.  ",
                "platform": "  desktop  ",
                "appVersion": "  1.2.3  "
            })))
            .await
            .unwrap();

        assert_eq!(status, 201);
        assert_eq!(service.http.paths(), vec![FEEDBACK_PATH]);
        assert_eq!(
            service.http.methods.lock().unwrap().as_slice(),
            [("POST", FEEDBACK_PATH.to_string())]
        );
        assert_eq!(
            service.http.posts.lock().unwrap().as_slice(),
            [(FEEDBACK_PATH.to_string(), Some(TOKEN.to_string()))]
        );
        let bodies = service.http.bodies.lock().unwrap();
        assert_eq!(
            bodies.as_slice(),
            [json!({
                "kind": "bug",
                "title": "Sign-in fails",
                "details": "Happens after the update.",
                "platform": "desktop",
                "appVersion": "1.2.3"
            })]
        );
        assert_eq!(
            keys(&bodies[0]),
            ["appVersion", "details", "kind", "platform", "title"]
        );
        assert_eq!(service.tokens.token.lock().unwrap().as_deref(), Some(TOKEN));
    }

    #[tokio::test]
    async fn feedback_submit_accepts_max_code_point_lengths() {
        let emoji_title = "😀".repeat(120);
        let emoji_details = "😀".repeat(4000);
        let emoji_version = "😀".repeat(32);
        let service = signed_in_service(FakeHttp::with(vec![Reply::Json(
            201,
            json!({"id": "feedback-1"}),
        )]));
        let status = service
            .feedback_submit(feedback_request(json!({
                "kind": "feature",
                "title": emoji_title,
                "details": emoji_details,
                "platform": "web",
                "appVersion": emoji_version
            })))
            .await
            .unwrap();

        assert_eq!(status, 201);
        assert_eq!(
            service.http.bodies.lock().unwrap().as_slice(),
            [json!({
                "kind": "feature",
                "title": emoji_title,
                "details": emoji_details,
                "platform": "web",
                "appVersion": emoji_version
            })]
        );
    }

    #[tokio::test]
    async fn feedback_submit_rejects_bad_fields_without_http() {
        let bad = vec![
            json!({"kind": "other", "title": "Title", "details": "Details", "platform": "web", "appVersion": "1.0.0"}),
            json!({"kind": "bug", "title": "Title", "details": "Details", "platform": "linux", "appVersion": "1.0.0"}),
            json!({"kind": "bug", "title": "   ", "details": "Details", "platform": "web", "appVersion": "1.0.0"}),
            json!({"kind": "bug", "title": "Title", "details": "   ", "platform": "web", "appVersion": "1.0.0"}),
            json!({"kind": "bug", "title": "Title", "details": "Details", "platform": "web", "appVersion": "   "}),
            json!({"kind": "bug", "title": "😀".repeat(121), "details": "Details", "platform": "web", "appVersion": "1.0.0"}),
            json!({"kind": "bug", "title": "Title", "details": "😀".repeat(4001), "platform": "web", "appVersion": "1.0.0"}),
            json!({"kind": "bug", "title": "Title", "details": "Details", "platform": "web", "appVersion": "😀".repeat(33)}),
            json!({"kind": "bug", "title": "Title\u{0000}", "details": "Details", "platform": "web", "appVersion": "1.0.0"}),
            json!({"kind": "bug", "title": "Title", "details": "Details\u{0000}", "platform": "web", "appVersion": "1.0.0"}),
            json!({"kind": "bug", "title": "Title", "details": "Details", "platform": "web", "appVersion": "1.0.0\u{0000}"}),
        ];
        for request in bad {
            let service = signed_in_service(FakeHttp::with(Vec::new()));
            let error = service
                .feedback_submit(feedback_request(request))
                .await
                .err()
                .expect("feedback error");
            assert_eq!(error, ERR_INVALID);
            assert!(service.http.posts.lock().unwrap().is_empty());
            assert!(service.http.gets.lock().unwrap().is_empty());
            assert!(service.http.methods.lock().unwrap().is_empty());
            assert_eq!(service.tokens.token.lock().unwrap().as_deref(), Some(TOKEN));
        }

        let mut missing = valid_feedback_json();
        missing.as_object_mut().unwrap().remove("appVersion");
        assert!(serde_json::from_value::<FeedbackSubmitRequest>(missing).is_err());

        let mut unknown = valid_feedback_json();
        unknown
            .as_object_mut()
            .unwrap()
            .insert("extra".to_string(), json!(true));
        assert!(serde_json::from_value::<FeedbackSubmitRequest>(unknown).is_err());
    }

    #[tokio::test]
    async fn feedback_submit_requires_keychain_session() {
        let service = M1AuthService::new(FakeHttp::with(Vec::new()), FakeStore::default());
        let error = service
            .feedback_submit(feedback_request(valid_feedback_json()))
            .await
            .err()
            .expect("feedback error");

        assert_eq!(error, ERR_SIGNED_OUT);
        assert!(service.http.posts.lock().unwrap().is_empty());
        assert!(service.http.gets.lock().unwrap().is_empty());
        assert!(service.http.methods.lock().unwrap().is_empty());
    }

    #[tokio::test]
    async fn feedback_submit_401_clears_keychain_token() {
        let service = signed_in_service(FakeHttp::with(vec![Reply::Json(
            401,
            json!({"error": "signed-out"}),
        )]));
        let error = service
            .feedback_submit(feedback_request(valid_feedback_json()))
            .await
            .err()
            .expect("feedback error");

        assert_eq!(error, ERR_SIGNED_OUT);
        assert!(!error.contains(TOKEN));
        assert!(service.tokens.token.lock().unwrap().is_none());
        assert_eq!(
            service.http.posts.lock().unwrap().as_slice(),
            [(FEEDBACK_PATH.to_string(), Some(TOKEN.to_string()))]
        );
    }

    #[tokio::test]
    async fn feedback_submit_returns_non_success_status() {
        let service = signed_in_service(FakeHttp::with(vec![Reply::Json(
            429,
            json!({"error": "rate_limited"}),
        )]));
        let status = service
            .feedback_submit(feedback_request(valid_feedback_json()))
            .await
            .unwrap();

        assert_eq!(status, 429);
        assert_eq!(service.tokens.token.lock().unwrap().as_deref(), Some(TOKEN));
    }

    const TEST_CERT: &str = "dc1.cGF5bG9hZA.c2ln";
    const TOKEN: &str = "session-token-never-returned";

    fn cert_request() -> DeviceCertRequest {
        DeviceCertRequest {
            owner_id: "owner".to_string(),
            device_id: "device".to_string(),
            device_public_key: "device-key".to_string(),
            owner_auth_pub: "owner-auth".to_string(),
            issued_at: 1_767_225_600,
            owner_proof: "owner-proof".to_string(),
            device_proof: "device-proof".to_string(),
        }
    }

    fn status_request() -> DeviceStatusRequest {
        DeviceStatusRequest {
            owner_id: "owner".to_string(),
            device_id: "device".to_string(),
            timestamp: 1_767_225_600,
            signature: "signature".to_string(),
        }
    }

    fn signed_in_service(http: FakeHttp) -> M1AuthService<FakeHttp, FakeStore> {
        let store = FakeStore::default();
        *store.token.lock().unwrap() = Some(TOKEN.to_string());
        M1AuthService::new(http, store)
    }

    fn keys(value: &Value) -> Vec<&str> {
        let mut keys: Vec<&str> = value
            .as_object()
            .unwrap()
            .keys()
            .map(String::as_str)
            .collect();
        keys.sort_unstable();
        keys
    }

    #[tokio::test]
    async fn device_cert_attaches_the_bearer_and_returns_only_public_fields() {
        let service = signed_in_service(FakeHttp::with(vec![Reply::Json(
            200,
            json!({
                "cert": TEST_CERT, "notAfter": 1_767_312_000u64,
                "enforced": true, "serverTime": 1_767_225_600u64,
            }),
        )]));
        let reply = service.device_cert(cert_request()).await.unwrap();
        assert_eq!(
            serde_json::to_value(&reply).unwrap(),
            json!({ "cert": TEST_CERT, "notAfter": 1_767_312_000u64, "enforced": true })
        );
        assert_eq!(
            service.http.posts.lock().unwrap().as_slice(),
            &[(DEVICE_CERT_PATH.to_string(), Some(TOKEN.to_string()))]
        );
        let bodies = service.http.bodies.lock().unwrap();
        assert_eq!(
            keys(&bodies[0]),
            [
                "deviceId",
                "deviceProof",
                "devicePublicKey",
                "issuedAt",
                "ownerAuthPub",
                "ownerId",
                "ownerProof",
            ]
        );
        assert!(bodies[0].get("timestamp").is_none());
        assert!(bodies[0].get("signature").is_none());
    }

    #[tokio::test]
    async fn device_cert_401_drops_the_session_once() {
        let service = signed_in_service(FakeHttp::with(vec![Reply::Body(401, Vec::new())]));
        assert_eq!(
            service.device_cert(cert_request()).await.unwrap_err().code,
            ERR_AUTHORIZATION
        );
        assert_eq!(
            service.tokens.events.lock().unwrap().as_slice(),
            &["load", "delete"]
        );
        assert_eq!(service.http.posts.lock().unwrap().len(), 1);
        assert!(service.tokens.token.lock().unwrap().is_none());
    }

    #[tokio::test]
    async fn device_cert_maps_every_documented_reply() {
        let cases: [(u16, &str, &str); 8] = [
            (403, r#"{"error":"device_revoked"}"#, ERR_DEVICE_REVOKED),
            (
                403,
                r#"{"error":"owner_not_registered"}"#,
                ERR_OWNER_NOT_REGISTERED,
            ),
            (
                409,
                r#"{"error":"device_owner_mismatch"}"#,
                ERR_DEVICE_OWNER_MISMATCH,
            ),
            (409, r#"{"error":"device_limit"}"#, ERR_DEVICE_LIMIT),
            (
                400,
                r#"{"error":"clock_skew","serverTime":7}"#,
                ERR_CLOCK_SKEW,
            ),
            (401, "{}", ERR_AUTHORIZATION),
            (429, "{}", ERR_RATE_LIMITED),
            (503, "{}", ERR_UNAVAILABLE),
        ];
        for (status, raw, expected) in cases {
            let service = signed_in_service(FakeHttp::with(vec![Reply::Body(
                status,
                raw.as_bytes().to_vec(),
            )]));
            let error = service.device_cert(cert_request()).await.unwrap_err();
            let shape = if expected == ERR_CLOCK_SKEW {
                json!({ "code": expected, "serverTime": 7u64 })
            } else {
                json!({ "code": expected })
            };
            assert_eq!(
                serde_json::to_value(&error).unwrap(),
                shape,
                "status {status}"
            );
        }

        let transport = signed_in_service(FakeHttp::with(vec![Reply::Transport(
            ERR_NETWORK.to_string(),
        )]));
        assert_eq!(
            transport
                .device_cert(cert_request())
                .await
                .unwrap_err()
                .code,
            ERR_NETWORK
        );
        for raw in [
            r#"{"cert":"not-a-cert","notAfter":1767312000,"enforced":true}"#,
            r#"{"cert":"dc1..c2ln","notAfter":1767312000,"enforced":true}"#,
            r#"{"cert":"dc1.cGF5bG9hZA","notAfter":1767312000,"enforced":true}"#,
            r#"{"cert":"dc1.cGF5bG9hZA.c2ln.x","notAfter":1767312000,"enforced":true}"#,
            r#"{"cert":"dc1.cGF5 bG9hZA.c2ln","notAfter":1767312000,"enforced":true}"#,
            r#"{"cert":"dc1.cGF5bG9hZA.c2ln","notAfter":0,"enforced":true}"#,
            r#"{"cert":"dc1.cGF5bG9hZA.c2ln","notAfter":1767312301,"enforced":true}"#,
            r#"{"cert":"dc1.cGF5bG9hZA.c2ln","notAfter":1767312000}"#,
        ] {
            let service = signed_in_service(FakeHttp::with(vec![Reply::Body(
                200,
                raw.as_bytes().to_vec(),
            )]));
            assert_eq!(
                service.device_cert(cert_request()).await.unwrap_err().code,
                ERR_INVALID_RESPONSE,
                "{raw}"
            );
        }
    }

    #[tokio::test]
    async fn device_requests_over_the_body_cap_never_hit_the_network() {
        let service = signed_in_service(FakeHttp::with(vec![]));
        let mut oversized = cert_request();
        oversized.owner_id = "o".repeat(2 * MAX_DEVICE_REQUEST_BYTES);
        assert_eq!(
            service.device_cert(oversized).await.unwrap_err().code,
            ERR_INVALID
        );
        let mut status = status_request();
        status.signature = "s".repeat(2 * MAX_DEVICE_REQUEST_BYTES);
        assert_eq!(
            service.device_status(status).await.unwrap_err().code,
            ERR_INVALID
        );
        assert!(service.http.posts.lock().unwrap().is_empty());
    }

    #[tokio::test]
    async fn device_status_uses_the_signature_without_the_session() {
        let service = M1AuthService::new(
            FakeHttp::with(vec![Reply::Body(
                200,
                r#"{"revoked":true,"revokedAt":"2026-01-01T00:00:00.000Z","serverTime":1}"#
                    .as_bytes()
                    .to_vec(),
            )]),
            FakeStore::default(),
        );
        let reply = service.device_status(status_request()).await.unwrap();
        assert_eq!(
            serde_json::to_value(&reply).unwrap(),
            json!({ "revoked": true, "revokedAt": "2026-01-01T00:00:00.000Z" })
        );
        assert_eq!(
            service.http.posts.lock().unwrap().as_slice(),
            &[(DEVICE_STATUS_PATH.to_string(), None)]
        );
        let bodies = service.http.bodies.lock().unwrap();
        assert_eq!(
            keys(&bodies[0]),
            ["deviceId", "ownerId", "signature", "timestamp"]
        );
        assert!(bodies[0].get("ownerProof").is_none());
        assert!(bodies[0].get("deviceProof").is_none());
        assert!(service.tokens.events.lock().unwrap().is_empty());
    }

    #[tokio::test]
    async fn device_sessions_uses_the_bearer_and_returns_only_allowlisted_rows() {
        let service = signed_in_service(FakeHttp::with(vec![Reply::Json(
            200,
            json!({
                "sessions": [{
                    "id": "session-1",
                    "createdAt": "2026-12-01T10:00:00.000Z",
                    "updatedAt": "2026-12-02T10:00:00.000Z",
                    "expiresAt": "2026-12-09T10:00:00.000Z",
                    "ipAddress": "203.0.113.4",
                    "userAgent": "Mozilla/5.0 (Macintosh)",
                    "current": true,
                    "token": "must-not-cross-ipc",
                    "userId": "must-not-cross-ipc"
                }]
            }),
        )]));
        let reply = service.device_sessions().await.unwrap();

        assert_eq!(
            serde_json::to_value(&reply).unwrap(),
            json!({
                "sessions": [{
                    "id": "session-1",
                    "createdAt": "2026-12-01T10:00:00.000Z",
                    "updatedAt": "2026-12-02T10:00:00.000Z",
                    "expiresAt": "2026-12-09T10:00:00.000Z",
                    "ipAddress": "203.0.113.4",
                    "userAgent": "Mozilla/5.0 (Macintosh)",
                    "current": true
                }]
            })
        );
        let gets = service.http.gets.lock().unwrap();
        assert_eq!(gets.len(), 1);
        assert_eq!(gets[0].0, DEVICE_SESSIONS_PATH);
        assert_eq!(gets[0].1.as_deref(), Some(TOKEN));
        assert!(service.http.posts.lock().unwrap().is_empty());
    }

    #[tokio::test]
    async fn device_sessions_401_forgets_the_keychain_token() {
        let service = signed_in_service(FakeHttp::with(vec![Reply::Json(401, json!({}))]));
        assert_eq!(service.device_sessions().await.unwrap_err(), ERR_SIGNED_OUT);
        assert!(service.tokens.token.lock().unwrap().is_none());
        assert!(service.tokens.events.lock().unwrap().contains(&"delete"));
    }

    #[tokio::test]
    async fn device_sessions_revoke_posts_only_the_id_and_current_forgets() {
        let service = signed_in_service(FakeHttp::with(vec![Reply::Json(
            200,
            json!({ "status": true, "current": true }),
        )]));
        let reply = service
            .device_sessions_revoke(" session-1 ".to_string())
            .await
            .unwrap();
        assert!(reply.current);
        assert!(service.tokens.token.lock().unwrap().is_none());
        assert_eq!(
            service.http.posts.lock().unwrap().as_slice(),
            &[(
                DEVICE_SESSIONS_REVOKE_PATH.to_string(),
                Some(TOKEN.to_string())
            )]
        );
        let bodies = service.http.bodies.lock().unwrap();
        assert_eq!(bodies[0], json!({ "sessionId": "session-1" }));
    }

    #[tokio::test]
    async fn device_sessions_revoke_maps_not_found_and_keeps_the_token() {
        let service = signed_in_service(FakeHttp::with(vec![Reply::Json(
            404,
            json!({ "error": "not found" }),
        )]));
        assert_eq!(
            service
                .device_sessions_revoke("session-1".to_string())
                .await
                .unwrap_err(),
            ERR_NOT_FOUND
        );
        assert!(service.tokens.token.lock().unwrap().is_some());
    }

    #[test]
    fn sign_up_payload_separates_a_session_from_verification() {
        let session = NativePasswordSignUp::Session(NativeSession {
            user_id: "user-1".to_string(),
            entitled: true,
            email: None,
            image: None,
        });
        assert_eq!(
            serde_json::to_value(session).unwrap(),
            json!({
                "kind": "session",
                "session": { "userId": "user-1", "entitled": true },
            })
        );
        assert_eq!(
            serde_json::to_value(NativePasswordSignUp::VerificationRequired).unwrap(),
            json!({ "kind": "verificationRequired" })
        );
    }

    #[tokio::test]
    async fn begin_attempt_is_monotonic() {
        let service = password_service(vec![]);
        let first = service.begin_attempt().await;
        let second = service.begin_attempt().await;
        assert_eq!(first, 1);
        assert_eq!(second, 2);
        assert!(!service.attempt_is_current(first));
        assert!(service.attempt_is_current(second));
    }

    #[tokio::test]
    async fn abandoning_an_attempt_discards_a_stored_session() {
        let service = password_service(vec![]);
        *service.tokens.token.lock().unwrap() = Some("previous-session".to_string());

        service.begin_attempt().await;

        assert!(service.tokens.token.lock().unwrap().is_none());
        assert!(service.tokens.events.lock().unwrap().contains(&"delete"));
    }

    #[tokio::test]
    async fn a_stale_attempt_is_refused_before_the_network_and_deletes_nothing() {
        let service = password_service(vec![]);
        let stale = service.begin_attempt().await;
        service.begin_attempt().await;
        // A save that landed just before the abandon is already gone; this
        // token is set afterwards to prove the refusal itself deletes nothing.
        *service.tokens.token.lock().unwrap() = Some("previous-session".to_string());
        let events_before = service.tokens.events.lock().unwrap().len();

        assert_eq!(
            service
                .password_sign_in("person@example.test", "correct horse battery", stale)
                .await
                .unwrap_err(),
            ERR_CANCELLED
        );
        assert_eq!(
            service
                .password_sign_up(
                    "person@example.test",
                    "correct horse battery",
                    "Person",
                    stale
                )
                .await
                .unwrap_err(),
            ERR_CANCELLED
        );
        assert!(service.http.posts.lock().unwrap().is_empty());
        assert_eq!(
            service.tokens.token.lock().unwrap().as_deref(),
            Some("previous-session")
        );
        assert_eq!(service.tokens.events.lock().unwrap().len(), events_before);
    }

    #[tokio::test]
    async fn password_sign_in_stores_the_body_token_and_returns_the_session() {
        let service = password_service(vec![token_reply(PASSWORD_TOKEN)]);
        let attempt = service.begin_attempt().await;
        let session = service
            .password_sign_in("person@example.test", "correct horse battery", attempt)
            .await
            .unwrap();

        assert_eq!(
            serde_json::to_value(&session).unwrap(),
            json!({ "userId": "user-1", "entitled": true })
        );
        assert_eq!(
            service.tokens.token.lock().unwrap().as_deref(),
            Some(PASSWORD_TOKEN)
        );
        assert_eq!(
            service.http.methods.lock().unwrap().as_slice(),
            &[("POST", NATIVE_SIGN_IN_PATH.to_string())]
        );
        assert!(service.http.gets.lock().unwrap().is_empty());
        assert_eq!(
            service.http.posts.lock().unwrap().as_slice(),
            &[(NATIVE_SIGN_IN_PATH.to_string(), None)]
        );
        let bodies = service.http.bodies.lock().unwrap();
        assert_eq!(keys(&bodies[0]), ["email", "password"]);
        assert!(bodies[0].get("name").is_none());
    }

    #[tokio::test]
    async fn password_sign_up_stores_the_body_token_and_includes_the_name() {
        let service = password_service(vec![token_reply(PASSWORD_TOKEN)]);
        let attempt = service.begin_attempt().await;
        let outcome = service
            .password_sign_up(
                "person@example.test",
                "correct horse battery",
                " Person ",
                attempt,
            )
            .await
            .unwrap();

        assert_eq!(
            outcome,
            NativePasswordSignUp::Session(NativeSession {
                user_id: "user-1".to_string(),
                entitled: true,
                email: None,
                image: None,
            })
        );
        assert_eq!(
            service.tokens.token.lock().unwrap().as_deref(),
            Some(PASSWORD_TOKEN)
        );
        assert_eq!(
            service.http.methods.lock().unwrap().as_slice(),
            &[("POST", NATIVE_SIGN_UP_PATH.to_string())]
        );
        assert!(service.http.gets.lock().unwrap().is_empty());
        let bodies = service.http.bodies.lock().unwrap();
        assert_eq!(keys(&bodies[0]), ["email", "name", "password"]);
        assert_eq!(bodies[0]["email"], "person@example.test");
        assert_eq!(bodies[0]["name"], "Person");
    }

    #[tokio::test]
    async fn sign_up_with_verification_required_stores_nothing() {
        let service = password_service(vec![Reply::Json(
            200,
            json!({ "verificationRequired": true }),
        )]);
        *service.tokens.token.lock().unwrap() = Some("previous-session".to_string());
        let attempt = service.begin_attempt().await;
        let outcome = service
            .password_sign_up(
                "person@example.test",
                "correct horse battery",
                "Person",
                attempt,
            )
            .await
            .unwrap();

        assert_eq!(outcome, NativePasswordSignUp::VerificationRequired);
        // The attempt clears the previous session but never writes a new one.
        assert!(service.tokens.token.lock().unwrap().is_none());
        assert!(!service.tokens.events.lock().unwrap().contains(&"save"));
        assert!(service.http.gets.lock().unwrap().is_empty());
    }

    #[tokio::test]
    async fn sign_in_without_a_body_token_is_unavailable_not_a_session() {
        for body in [json!({}), json!({ "verificationRequired": true })] {
            let service = password_service(vec![Reply::Json(200, body)]);
            let attempt = service.begin_attempt().await;
            assert_eq!(
                service
                    .password_sign_in("person@example.test", "correct horse battery", attempt)
                    .await
                    .unwrap_err(),
                ERR_UNAVAILABLE
            );
            assert!(service.tokens.token.lock().unwrap().is_none());
        }
    }

    #[tokio::test]
    async fn wrong_credentials_clear_the_previous_session() {
        let service = password_service(vec![Reply::Json(
            401,
            json!({ "error": "invalid_credentials" }),
        )]);
        *service.tokens.token.lock().unwrap() = Some("previous-session".to_string());
        let attempt = service.begin_attempt().await;
        assert_eq!(
            service
                .password_sign_in("person@example.test", "wrong password", attempt)
                .await
                .unwrap_err(),
            ERR_INVALID_CREDENTIALS
        );
        assert!(service.tokens.token.lock().unwrap().is_none());

        // A body-less 401 is the same verdict, not a transport failure.
        let bare = password_service(vec![Reply::Body(401, Vec::new())]);
        let attempt = bare.begin_attempt().await;
        assert_eq!(
            bare.password_sign_in("person@example.test", "wrong password", attempt)
                .await
                .unwrap_err(),
            ERR_INVALID_CREDENTIALS
        );
    }

    #[tokio::test]
    async fn an_unverified_email_maps_to_its_own_code() {
        let service = password_service(vec![Reply::Json(
            403,
            json!({ "error": "email_unverified" }),
        )]);
        let attempt = service.begin_attempt().await;
        assert_eq!(
            service
                .password_sign_in("person@example.test", "correct horse battery", attempt)
                .await
                .unwrap_err(),
            ERR_EMAIL_UNVERIFIED
        );
    }

    #[tokio::test]
    async fn a_bare_403_is_an_outage_not_an_unverified_address() {
        // A WAF or proxy answers 403 with no machine code. The gate must not
        // tell the user to verify an address that was never refused.
        for reply in [
            Reply::Body(403, Vec::new()),
            Reply::Json(403, json!({ "error": "forbidden" })),
            Reply::Body(403, b"blocked".to_vec()),
        ] {
            let service = password_service(vec![reply]);
            let attempt = service.begin_attempt().await;
            assert_eq!(
                service
                    .password_sign_in("person@example.test", "correct horse battery", attempt)
                    .await
                    .unwrap_err(),
                ERR_UNAVAILABLE
            );
        }
    }

    #[tokio::test]
    async fn an_existing_account_maps_to_its_own_code() {
        let service = password_service(vec![Reply::Json(409, json!({ "error": "email_in_use" }))]);
        let attempt = service.begin_attempt().await;
        assert_eq!(
            service
                .password_sign_up(
                    "person@example.test",
                    "correct horse battery",
                    "Person",
                    attempt
                )
                .await
                .unwrap_err(),
            ERR_EMAIL_IN_USE
        );
    }

    #[tokio::test]
    async fn a_short_password_maps_to_its_own_code() {
        let service = password_service(vec![Reply::Json(
            400,
            json!({ "error": "password_too_short" }),
        )]);
        let attempt = service.begin_attempt().await;
        assert_eq!(
            service
                .password_sign_up("person@example.test", "short", "Person", attempt)
                .await
                .unwrap_err(),
            ERR_PASSWORD_TOO_SHORT
        );
    }

    #[tokio::test]
    async fn a_throttled_request_maps_to_rate_limited() {
        let service = password_service(vec![Reply::Json(429, json!({ "error": "rate_limited" }))]);
        let attempt = service.begin_attempt().await;
        assert_eq!(
            service
                .password_sign_in("person@example.test", "correct horse battery", attempt)
                .await
                .unwrap_err(),
            ERR_RATE_LIMITED
        );
    }

    #[tokio::test]
    async fn transport_server_and_malformed_failures_are_unavailable() {
        let transport = password_service(vec![Reply::Transport(ERR_NETWORK.to_string())]);
        let attempt = transport.begin_attempt().await;
        assert_eq!(
            transport
                .password_sign_in("person@example.test", "correct horse battery", attempt)
                .await
                .unwrap_err(),
            ERR_UNAVAILABLE
        );

        let server = password_service(vec![Reply::Json(
            503,
            json!({ "error": "auth_unavailable" }),
        )]);
        let attempt = server.begin_attempt().await;
        assert_eq!(
            server
                .password_sign_up(
                    "person@example.test",
                    "correct horse battery",
                    "Person",
                    attempt
                )
                .await
                .unwrap_err(),
            ERR_UNAVAILABLE
        );

        for body in [
            json!({ "error": "invalid_request" }),
            json!({ "token": "present", "entitled": true }),
            json!({ "token": "", "userId": "user-1", "entitled": true }),
            json!({ "token": "present", "userId": "", "entitled": true }),
        ] {
            let service = password_service(vec![Reply::Json(
                if body.get("error").is_some() {
                    400
                } else {
                    200
                },
                body,
            )]);
            let attempt = service.begin_attempt().await;
            assert_eq!(
                service
                    .password_sign_in("person@example.test", "correct horse battery", attempt)
                    .await
                    .unwrap_err(),
                ERR_UNAVAILABLE
            );
        }

        let malformed = password_service(vec![Reply::Body(200, b"not json".to_vec())]);
        let attempt = malformed.begin_attempt().await;
        assert_eq!(
            malformed
                .password_sign_in("person@example.test", "correct horse battery", attempt)
                .await
                .unwrap_err(),
            ERR_UNAVAILABLE
        );
    }

    #[tokio::test]
    async fn a_failed_token_store_save_maps_to_storage() {
        for (code, expected) in [
            (ERR_STORAGE, ERR_STORAGE),
            (ERR_STORAGE_UNAVAILABLE, ERR_STORAGE_UNAVAILABLE),
        ] {
            let service = M1AuthService::new(
                FakeHttp::with(vec![token_reply(PASSWORD_TOKEN)]),
                DeniedStore(code),
            );
            let attempt = service.begin_attempt().await;
            assert_eq!(
                service
                    .password_sign_in("person@example.test", "correct horse battery", attempt)
                    .await
                    .unwrap_err(),
                expected,
                "{code}"
            );
        }
    }

    #[tokio::test]
    async fn requests_over_the_field_caps_never_hit_the_network() {
        let service = password_service(vec![]);
        let attempt = service.begin_attempt().await;
        assert_eq!(
            service
                .password_sign_in("", "correct horse battery", attempt)
                .await
                .unwrap_err(),
            ERR_INVALID
        );
        assert_eq!(
            service
                .password_sign_in(
                    &"e".repeat(MAX_EMAIL_BYTES + 1),
                    "correct horse battery",
                    attempt,
                )
                .await
                .unwrap_err(),
            ERR_INVALID
        );
        assert_eq!(
            service
                .password_sign_in(
                    "person@example.test",
                    &"p".repeat(MAX_PASSWORD_BYTES + 1),
                    attempt,
                )
                .await
                .unwrap_err(),
            ERR_INVALID
        );
        assert_eq!(
            service
                .password_sign_up("person@example.test", "correct horse battery", " ", attempt)
                .await
                .unwrap_err(),
            ERR_INVALID
        );
        assert!(service.http.posts.lock().unwrap().is_empty());
    }

    #[tokio::test]
    async fn password_reset_returns_the_same_success_for_known_and_unknown_addresses() {
        for body in [json!({ "status": true }), json!({})] {
            let service = password_service(vec![Reply::Json(200, body)]);
            assert_eq!(
                service.password_request_reset("person@example.test").await,
                Ok(())
            );
            assert_eq!(
                service.http.posts.lock().unwrap().as_slice(),
                &[(REQUEST_PASSWORD_RESET_PATH.to_string(), None)]
            );
            assert_eq!(
                service.http.bodies.lock().unwrap().as_slice(),
                &[json!({ "email": "person@example.test" })]
            );
            assert!(service.tokens.events.lock().unwrap().is_empty());
        }
    }

    #[tokio::test]
    async fn password_reset_surfaces_rate_limits_and_transport_failures() {
        let throttled =
            password_service(vec![Reply::Json(429, json!({ "error": "rate_limited" }))]);
        assert_eq!(
            throttled
                .password_request_reset("person@example.test")
                .await
                .unwrap_err(),
            ERR_RATE_LIMITED
        );

        let transport = password_service(vec![Reply::Transport(ERR_NETWORK.to_string())]);
        assert_eq!(
            transport
                .password_request_reset("person@example.test")
                .await
                .unwrap_err(),
            ERR_UNAVAILABLE
        );

        let rejected = password_service(vec![Reply::Body(400, b"bad request".to_vec())]);
        assert_eq!(
            rejected
                .password_request_reset("person@example.test")
                .await
                .unwrap_err(),
            ERR_UNAVAILABLE
        );

        let oversized = password_service(vec![]);
        assert_eq!(
            oversized
                .password_request_reset(&"e".repeat(MAX_EMAIL_BYTES + 1))
                .await
                .unwrap_err(),
            ERR_INVALID
        );
        assert!(oversized.http.posts.lock().unwrap().is_empty());
    }

    #[tokio::test]
    async fn verification_resend_posts_email_without_a_bearer() {
        let service = password_service(vec![Reply::Json(200, json!({ "sent": true }))]);
        // Even a stored session must not ride along: the route is public.
        *service.tokens.token.lock().unwrap() = Some("previous-session".to_string());

        assert_eq!(
            service
                .password_resend_verification("person@example.test")
                .await,
            Ok(())
        );
        assert_eq!(
            service.http.posts.lock().unwrap().as_slice(),
            &[(RESEND_VERIFICATION_PATH.to_string(), None)]
        );
        assert_eq!(
            service.http.bodies.lock().unwrap().as_slice(),
            &[json!({ "email": "person@example.test" })]
        );
        // A resend reads no session and writes none.
        assert!(service.tokens.events.lock().unwrap().is_empty());
        assert_eq!(
            service.tokens.token.lock().unwrap().as_deref(),
            Some("previous-session")
        );
    }

    #[tokio::test]
    async fn verification_resend_maps_every_documented_reply() {
        for (reply, expected) in [
            (
                Reply::Json(400, json!({ "error": "invalid_request" })),
                ERR_INVALID,
            ),
            (
                Reply::Json(413, json!({ "error": "payload_too_large" })),
                ERR_INVALID,
            ),
            (Reply::Body(400, b"bad request".to_vec()), ERR_INVALID),
            (
                Reply::Json(403, json!({ "error": "reauth_required" })),
                ERR_UNKNOWN,
            ),
            (
                Reply::Json(429, json!({ "error": "rate_limited" })),
                ERR_RATE_LIMITED,
            ),
            (Reply::Body(429, Vec::new()), ERR_RATE_LIMITED),
            (
                Reply::Json(503, json!({ "error": "auth_unavailable" })),
                ERR_UNAVAILABLE,
            ),
            (Reply::Body(503, Vec::new()), ERR_UNAVAILABLE),
            (Reply::Body(405, Vec::new()), ERR_UNAVAILABLE),
        ] {
            let service = password_service(vec![reply]);
            let error = service
                .password_resend_verification("person@example.test")
                .await
                .unwrap_err();
            assert_eq!(error, expected);
            assert!(!error.contains("person@example.test"));
            assert!(service.tokens.events.lock().unwrap().is_empty());
        }
    }

    #[tokio::test]
    async fn verification_resend_surfaces_transport_failure_and_refuses_bad_input() {
        let transport = password_service(vec![Reply::Transport(ERR_NETWORK.to_string())]);
        assert_eq!(
            transport
                .password_resend_verification("person@example.test")
                .await
                .unwrap_err(),
            ERR_UNAVAILABLE
        );

        let empty = password_service(vec![]);
        assert_eq!(
            empty.password_resend_verification("  ").await.unwrap_err(),
            ERR_INVALID
        );
        let oversized = password_service(vec![]);
        assert_eq!(
            oversized
                .password_resend_verification(&"e".repeat(MAX_EMAIL_BYTES + 1))
                .await
                .unwrap_err(),
            ERR_INVALID
        );
        assert!(empty.http.posts.lock().unwrap().is_empty());
        assert!(oversized.http.posts.lock().unwrap().is_empty());
    }
}
