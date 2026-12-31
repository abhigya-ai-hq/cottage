//! The agent: Pi's agent loop in the Tauri core.
//!
//! Cottage runs the vendored Rust Pi runtime in-process. There is no sidecar,
//! no listener, and no Node: the webview starts a session, sends text, answers
//! the confirmation prompts, and reads the same events the Evolu writer
//! mirrors. Every shell compiles the same runtime, provider and tool policy;
//! the phone builds differ only in the platform lifecycle hook that cleans up
//! a session.

pub mod bash;
pub mod bash_settings;
pub mod connector_tools;
pub mod control;
pub mod device;
pub mod error;
pub mod events;
pub mod grants;
pub mod permission_modes;
pub mod policy;
pub mod provider;
pub mod release_floor;
pub mod remote;
pub mod runtime;
pub mod trust;
pub mod ui;
pub mod web;
pub mod workspace;
pub mod workspaces;

#[cfg(test)]
mod tests;

pub use runtime::AgentState;
