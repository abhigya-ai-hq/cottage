//! OS-owned presentation for the native sign-in handoff.
//!
//! The Google flow must not run in an embedded WebView: Google blocks it and
//! RFC 8252 forbids it. Instead this plugin asks the operating system for an
//! auth surface that slides over the app, keeps a real URL bar, shares the
//! browser profile, and returns through the app's existing `ai.cottage.app`
//! callback.
//!
//! - Android: Auth Tab when the browser supports it, Custom Tabs otherwise.
//! - iOS and macOS: `ASWebAuthenticationSession`.
//! - Windows and Linux: no native surface, so [`open`] reports
//!   [`OpenError::Unsupported`] and the caller keeps its system-browser path.
//!
//! The plugin declares no webview commands and no permissions. Rust calls the
//! native commands directly, the URL is validated here, and an invalid URL
//! never reaches a browser.

mod error;
pub use error::OpenError;

#[cfg(any(target_os = "android", target_os = "ios"))]
mod mobile;

#[cfg(target_os = "macos")]
mod macos;

use std::sync::Arc;
#[cfg(target_os = "macos")]
use tauri::Manager;
use tauri::{
    plugin::{Builder, TauriPlugin},
    AppHandle, Runtime, Wry,
};

/// The only callback scheme the auth surface may return.
pub const CALLBACK_SCHEME: &str = "ai.cottage.app";

/// The app's deep-link handler, run when a platform captures the callback
/// itself and cannot hand it back through an OS intent.
pub(crate) type CallbackDispatch<R> = Arc<dyn Fn(&AppHandle<R>, &str) + Send + Sync>;

/// macOS captures the callback itself; the other platforms return it through
/// an OS intent or URL open and never need the dispatch.
#[cfg(target_os = "macos")]
pub(crate) struct CallbackSlot<R: Runtime>(pub(crate) CallbackDispatch<R>);

/// Registers the native plugin. `on_callback` receives a captured callback URL
/// and must hand it to the same deep-link path an OS intent would use.
///
/// Registration failure is not fatal: [`open`] then reports `unsupported`, and
/// the caller falls back to the system browser.
#[must_use]
pub fn init(
    on_callback: impl Fn(&AppHandle<Wry>, &str) + Send + Sync + 'static,
) -> TauriPlugin<Wry> {
    let on_callback: CallbackDispatch<Wry> = Arc::new(on_callback);
    Builder::new("auth-session")
        .setup(move |app, api| {
            let _ = (&app, &api);

            #[cfg(target_os = "macos")]
            app.manage(CallbackSlot(Arc::clone(&on_callback)));
            #[cfg(not(target_os = "macos"))]
            let _ = &on_callback;

            #[cfg(target_os = "android")]
            match api.register_android_plugin("ai.cottage.app.authsession", "AuthSessionPlugin") {
                Ok(plugin) => mobile::install(plugin),
                Err(error) => log::warn!("Android auth session plugin unavailable: {error}"),
            }

            #[cfg(target_os = "ios")]
            match mobile::register(api) {
                Ok(plugin) => {
                    // The session hands its captured URL back through this
                    // channel, never through the OS scheme router.
                    if let Err(error) =
                        mobile::watch(&plugin, Arc::clone(&on_callback), app.clone())
                    {
                        log::warn!("iOS auth session callback channel unavailable: {error}");
                    }
                    mobile::install(plugin);
                }
                Err(error) => log::warn!("iOS auth session plugin unavailable: {error}"),
            }

            Ok(())
        })
        .build()
}

/// Opens `url` in the platform's auth surface.
///
/// Only `https` URLs with a host and without embedded credentials are accepted.
/// The call returns once the surface is presented; the callback arrives later
/// through the app's deep-link path.
pub async fn open<R: Runtime>(app: &AppHandle<R>, url: &str) -> Result<(), OpenError> {
    let url = validate(url)?;

    #[cfg(target_os = "android")]
    {
        let _ = app;
        mobile::open(url.as_str()).await
    }

    #[cfg(target_os = "ios")]
    {
        let _ = app;
        mobile::open(url.as_str()).await
    }

    #[cfg(target_os = "macos")]
    {
        macos::open(app, &url).await
    }

    #[cfg(not(any(target_os = "android", target_os = "ios", target_os = "macos")))]
    {
        let _ = (app, &url);
        Err(OpenError::Unsupported)
    }
}

/// Accepts only an absolute `https` URL with a host and without user info.
///
/// Plain `http` is the debug API origin. There is no native session for it, so
/// it reports `unsupported` and the caller keeps the system browser instead of
/// failing the sign-in. Any other scheme stays `invalid-url`.
fn validate(value: &str) -> Result<tauri::Url, OpenError> {
    let url = tauri::Url::parse(value).map_err(|_| OpenError::InvalidUrl)?;
    if url.host_str().is_none() {
        return Err(OpenError::InvalidUrl);
    }
    if !url.username().is_empty() || url.password().is_some() {
        return Err(OpenError::InvalidUrl);
    }
    match url.scheme() {
        "https" => Ok(url),
        "http" => Err(OpenError::Unsupported),
        _ => Err(OpenError::InvalidUrl),
    }
}

/// Whether a captured URL is this app's callback scheme.
#[cfg(target_os = "macos")]
fn is_callback(value: &str) -> bool {
    tauri::Url::parse(value).is_ok_and(|url| url.scheme() == CALLBACK_SCHEME)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_https_urls_without_user_info_are_accepted() {
        for url in [
            "https://app.cottage.abhigya.ai/api/auth/native/start?challenge=c",
            "https://example.test/path",
        ] {
            assert!(validate(url).is_ok(), "{url}");
        }
        for url in [
            "",
            "app.cottage.abhigya.ai",
            "ai.cottage.app://auth/callback?grant=x",
            "file:///tmp/start",
            "javascript:alert(1)",
            "https://",
            concat!("https://user:pass@app.", "cottage.abhigya.", "ai/start"),
        ] {
            assert_eq!(validate(url).unwrap_err(), OpenError::InvalidUrl, "{url}");
        }
        // The debug origin is http; the caller falls back to the browser
        // rather than losing sign-in.
        assert_eq!(
            validate("http://localhost:3001/api/auth/native/start").unwrap_err(),
            OpenError::Unsupported
        );
    }

    #[test]
    fn only_a_json_string_carries_a_callback_url() {
        assert_eq!(
            channel_url("\"ai.cottage.app://auth/callback?grant=x\""),
            Some("ai.cottage.app://auth/callback?grant=x".to_string())
        );
        for payload in ["\"\"", "null", "[1]", "42", "not json", ""] {
            assert_eq!(channel_url(payload), None, "{payload}");
        }
    }

    #[test]
    fn only_the_app_scheme_counts_as_a_callback() {
        assert!(is_callback("ai.cottage.app://auth/callback?grant=x"));
        assert!(!is_callback(
            "https://app.cottage.abhigya.ai/api/auth/native/callback"
        ));
        assert!(!is_callback("not a url"));
    }
}

/// The callback URL the iOS session sends over its channel, if the payload is
/// one JSON string. Anything else is ignored rather than guessed at.
pub(crate) fn channel_url(payload: &str) -> Option<String> {
  let url: String = serde_json::from_str(payload).ok()?;
  if url.is_empty() {
    return None;
  }
  Some(url)
}
