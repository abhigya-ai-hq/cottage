//! The app-side SSH layer for the remote engine.
//!
//! - [`host`] reads the connectable aliases in `~/.ssh/config` and validates
//!   one before it reaches a process argument.
//! - [`install`] detects the remote OS and architecture, uploads the bundled
//!   helper over the SSH channel's stdin, and verifies its version and hash.
//! - [`client`] starts `cottage-agent attach --stdio` over `ssh` and speaks
//!   line JSON-RPC with it.
//! - [`model_host`] serves the daemon's model streams with the app's fixed
//!   local provider, so no credential or provider URL crosses the wire.
//! - [`session`] owns one attached conversation per app conversation, forwards
//!   the daemon's events onto the existing `agent://*` channels, and reconnects
//!   once when the pipe closes.
//!
//! Approvals, packaging, and UI are deliberately absent from this lane.

pub mod client;
pub mod host;
pub mod install;
pub mod model_host;
pub mod session;
pub mod web_host;
