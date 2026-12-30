//! Cottage local proxy.
//!
//! An OpenAI-compatible endpoint on the user's machine. It verifies the core's
//! attestation, seals the request to the core, and decrypts the sealed
//! response. It never talks to Tinfoil and never keeps a plaintext copy of the
//! response beyond the bytes it hands to the caller.

#![deny(unsafe_code)]

mod app;
mod config;
mod error;
mod healthcheck;
mod log;
mod modes;
mod sealed;
mod state;

#[cfg(all(test, feature = "dev"))]
mod tests;
#[cfg(all(test, feature = "nitro"))]
mod tests_nitro;
#[cfg(all(test, feature = "off"))]
mod tests_off;

#[cfg(not(any(feature = "dev", feature = "nitro", feature = "off")))]
compile_error!("select an attestation mode: dev (default), nitro, or off");

#[cfg(all(feature = "dev", feature = "nitro"))]
compile_error!("select exactly one attestation mode");

#[cfg(all(feature = "dev", feature = "off"))]
compile_error!("select exactly one attestation mode");

#[cfg(all(feature = "nitro", feature = "off"))]
compile_error!("select exactly one attestation mode");

use std::net::SocketAddr;
use std::sync::Arc;

use tokio::net::TcpListener;

use crate::config::Config;
use crate::log::Logger;
use crate::state::AppState;

#[tokio::main]
async fn main() {
    if healthcheck::requested() {
        if let Err(error) = healthcheck::run() {
            eprintln!("healthcheck_failed: {error}");
            std::process::exit(1);
        }
        return;
    }
    let logger = Arc::new(Logger::stderr());
    match run(logger.clone()).await {
        Ok(()) => {}
        Err(error) => {
            logger.event("startup_failed", &[("error", &error.to_string())]);
            std::process::exit(1);
        }
    }
}

async fn run(logger: Arc<Logger>) -> Result<(), error::ProxyError> {
    let config = Config::from_env()?;
    let policy = modes::Policy::from_env()?;
    // `connect_timeout` bounds the handshake, `read_timeout` bounds a stalled
    // response, and the attestation request adds its own overall timeout.
    // There is no total timeout on a chat request: a healthy generation may
    // stream for minutes, and the idle timeout still catches a dead core.
    let client = reqwest::Client::builder()
        .user_agent("cottage-local-proxy/0.1")
        .connect_timeout(std::time::Duration::from_secs(10))
        .read_timeout(config::STREAM_IDLE_TIMEOUT)
        .pool_idle_timeout(std::time::Duration::from_secs(90))
        .build()
        .map_err(|_| error::ProxyError::startup("http client"))?;

    let address: SocketAddr = config
        .listen
        .parse()
        .map_err(|_| error::ProxyError::startup("listen address"))?;

    let state = Arc::new(AppState {
        core_url: config.core_url.clone(),
        token: config.token.clone(),
        models: config.models.clone(),
        policy,
        http: client,
        logger: logger.clone(),
    });

    let listener = TcpListener::bind(address)
        .await
        .map_err(|_| error::ProxyError::startup("listen"))?;
    let bound = listener
        .local_addr()
        .map(|address| address.to_string())
        .unwrap_or_else(|_| address.to_string());
    logger.event(
        "proxy_started",
        &[("mode", state.policy.mode()), ("listen", &bound)],
    );
    axum::serve(listener, app::router(state))
        .with_graceful_shutdown(shutdown_signal())
        .await
        .map_err(|_| error::ProxyError::startup("serve"))?;
    Ok(())
}

async fn shutdown_signal() {
    let _ = tokio::signal::ctrl_c().await;
}
