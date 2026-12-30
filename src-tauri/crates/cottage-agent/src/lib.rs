//! Headless daemon and stdio attach bridge for Cottage's remote agent.
//!
//! The daemon owns a user-only Unix socket at `$HOME/.cottage/agent.sock` and a
//! registry of workspace-scoped sessions. The attach bridge moves JSON-RPC
//! frames between an SSH channel and that socket. A session's filesystem is
//! confined by [`cottage_security::WorkspaceFs`]: every path is relative to the
//! chosen workspace and opened by descriptor without following a symlink.
//!
//! A session can own one Pi agent, built on its first prompt, whose model
//! streams go back to the app that started the attach: the daemon never holds
//! a provider key and never calls a provider. The agent's tools are the six
//! file tools, plus `bash` when the host has a sandbox backend. Every command
//! the rules ask about is approved in the local app, and no command runs
//! without the sandbox. The agent's events travel to the app as
//! `session.event` notifications.
//!
//! This crate deliberately contains no SSH client and no installer. Inference
//! is the app's, and approval is the app's: the daemon only asks.
//!
//! `WorkspaceFs` is a Unix descriptor API, so the daemon and the bridge are
//! Linux and macOS only. [`supported`] reports whether this build can run.

/// The versioned JSON-RPC frames, error codes, and limits.
pub mod protocol;

#[cfg(unix)]
pub mod agent;
#[cfg(unix)]
pub mod attach;
#[cfg(unix)]
pub mod daemon;
#[cfg(unix)]
pub mod events;
#[cfg(unix)]
pub mod fs;
#[cfg(unix)]
pub mod gate;
#[cfg(unix)]
pub mod link;
#[cfg(unix)]
pub mod model;
#[cfg(unix)]
pub mod rules;
#[cfg(unix)]
pub mod server;
#[cfg(unix)]
pub mod session;
#[cfg(unix)]
pub mod web;

/// True when this build target can run the daemon.
pub const fn supported() -> bool {
    cfg!(unix)
}

/// The daemon socket, lock, and accept loop.
#[cfg(unix)]
pub use daemon::{serve, DaemonError, RuntimePaths};

/// The receipt sink that forwards each remote bash call to the app.
#[cfg(unix)]
pub use events::RemoteReceiptSink;
/// The daemon half of the model bridge.
#[cfg(unix)]
pub use link::{Attached, Link};
pub use model::{BridgeError, ModelBridge, ModelStream};

/// One JSON-RPC connection over any byte stream.
#[cfg(unix)]
pub use server::{serve_connection, serve_connection_observed, State};

/// The daemon's live user-rule store.
#[cfg(unix)]
pub use rules::RuleAdmin;

/// The in-memory session registry.
#[cfg(unix)]
pub use session::SessionRegistry;
