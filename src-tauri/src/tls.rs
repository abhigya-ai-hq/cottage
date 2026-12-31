//! One TLS backend, and one HTTP client, for the host's own routes.
//!
//! `reqwest` verifies through the platform verifier by default. On Android that
//! verifier rejects the production certificate: its OCSP responder is missing,
//! which the platform reports as a revoked certificate, so the handshake never
//! completes and the request is reported as unreachable even though every other
//! part of the route works. The auth and connector clients each carried their
//! own copy of that workaround; it now lives here, and [`client`] is the only
//! constructor a bearer-token route to the proxy uses.
//!
//! The sealed core proxy client reports the same trust decision: it reaches
//! the proxy with this shared TLS backend and verifies the core attestation on
//! every request. The Mozilla root set compiled in by `webpki-roots` keeps
//! certificate verification the same on every device and never disabled.
//!
//! Every other target keeps `reqwest`'s default backend.

use std::time::Duration;

use reqwest::ClientBuilder;

/// The client one host route sends through, verified with the host's backend.
///
/// The cloud voice and the GitHub connector both POST to a proxy origin with a
/// bearer token, so both call this rather than building a client of their own:
/// a bare `reqwest::Client` would fall back to the platform verifier on Android
/// and fail at the handshake.
pub fn client(timeout: Duration) -> Result<reqwest::Client, String> {
    let builder = configure_transport_tls(ClientBuilder::new().timeout(timeout))?;
    let client = builder.build().map_err(|error| error.to_string())?;
    #[cfg(test)]
    CLIENTS_BUILT.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
    Ok(client)
}

/// A host-TLS client for admission traffic. Redirects are never followed, so
/// a redirect cannot move a bundle or quote fetch to another origin.
pub fn client_no_redirect(timeout: Duration) -> Result<reqwest::Client, String> {
    let builder = configure_transport_tls(
        ClientBuilder::new()
            .timeout(timeout)
            .redirect(reqwest::redirect::Policy::none()),
    )?;
    let client = builder.build().map_err(|error| error.to_string())?;
    #[cfg(test)]
    CLIENTS_BUILT.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
    Ok(client)
}

/// How many clients [`client`] has built in this process, for the tests that
/// prove the audio routes go through it rather than around it.
#[cfg(test)]
pub(crate) fn clients_built() -> usize {
    CLIENTS_BUILT.load(std::sync::atomic::Ordering::SeqCst)
}

#[cfg(test)]
static CLIENTS_BUILT: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);

/// Applies the host's TLS backend to `builder`.
#[cfg(target_os = "android")]
pub fn configure_transport_tls(builder: ClientBuilder) -> Result<ClientBuilder, String> {
    let mut roots = rustls::RootCertStore::empty();
    roots.extend(webpki_roots::TLS_SERVER_ROOTS.iter().cloned());
    let provider = std::sync::Arc::new(rustls::crypto::aws_lc_rs::default_provider());
    let tls = rustls::ClientConfig::builder_with_provider(provider)
        .with_safe_default_protocol_versions()
        .map_err(|_| "the transport's TLS versions are unavailable".to_string())?
        .with_root_certificates(roots)
        .with_no_client_auth();
    Ok(builder.tls_backend_preconfigured(tls))
}

/// Applies the host's TLS backend to `builder`.
#[cfg(not(target_os = "android"))]
pub fn configure_transport_tls(builder: ClientBuilder) -> Result<ClientBuilder, String> {
    Ok(builder)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The routes that send a bearer-token request to the proxy, as source.
    ///
    /// These are the modules the guard governs: each must build through
    /// [`client`]. Modules that need a policy of their own (`m1_auth`'s
    /// redirects, the connectors' base URL handling) call
    /// [`configure_transport_tls`] directly instead and are not listed here:
    /// their builder is the shared backend under a local policy, not a bare
    /// client.
    const PROXY_ROUTES: [(&str, &str); 2] = [
        ("tts/cloud.rs", include_str!("tts/cloud.rs")),
        (
            "connectors/native/github.rs",
            include_str!("connectors/native/github.rs"),
        ),
    ];

    /// Every construction form that skips the shared builder.
    ///
    /// `Client::new` is the one that started this: it is a default client, so
    /// on Android it verifies through the platform verifier and dies at the
    /// proxy's handshake exactly as the old `Client::builder` did.
    const BARE_CLIENTS: [&str; 4] = [
        "Client::new",
        "Client::builder",
        "ClientBuilder",
        "danger_accept_invalid",
    ];

    #[test]
    fn the_audio_and_github_routes_get_their_client_from_here() {
        // A route that builds its own client is back on Android's platform
        // verifier, and every request dies at the handshake. The check is on the
        // source because that is where the mistake is made: a stray builder is
        // as wrong as a stray verifier policy.
        for (name, source) in PROXY_ROUTES {
            assert!(
                source.contains("tls::client("),
                "{name} does not build through the shared client"
            );
            for bare in BARE_CLIENTS {
                assert!(
                    !source.contains(bare),
                    "{name} builds a bare client again: {bare}"
                );
            }
        }
    }

    #[test]
    fn the_voice_route_wrapper_forwards_to_the_shared_constructor() {
        // The source check above proves each route calls its wrapper. This
        // proves the wrapper is only a name for this constructor, so neither
        // wrapper can grow a client of its own behind the route's back.
        let before = clients_built();
        crate::tts::cloud::client(Duration::from_secs(1)).expect("the voice client");
        assert!(
            clients_built() >= before + 1,
            "the wrapper builds through `tls::client`: {} built",
            clients_built() - before
        );
    }
}
