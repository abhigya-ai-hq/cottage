//! Connector model, static catalog, action policy, and registry.
//!
//! This module has no network code and no UI. Later lanes add the transport,
//! the OAuth flows, and the command surface that consume these types.

// The model, policy, and registry are consumed by later lanes. Keep the public
// surface available without dead-code warnings in this build.
#![allow(dead_code)]

pub mod auth;
pub mod catalog;
pub mod commands;
pub mod config;
pub mod connector;
pub mod mcpc;
pub mod native;
pub mod policy;
pub mod registry;
pub mod session;
pub mod state;
pub mod tls;
pub mod types;
pub mod vault;
