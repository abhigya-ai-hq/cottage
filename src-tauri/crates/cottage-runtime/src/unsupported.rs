//! The non-Unix stand-in.
//!
//! [`cottage_security::WorkspaceFs`] is a Unix descriptor API, so the workspace
//! operations are compiled only there. This module keeps the crate present on
//! Windows, where the app still builds and the agent's file tools keep their
//! local implementations. It offers no operations, because a workspace gate
//! that cannot open by descriptor must not claim one.

/// No workspace operations are available on this platform.
///
/// The app wires the operations only under `#[cfg(unix)]`, so nothing is
/// constructed here. The type is a marker that keeps the absence explicit
/// rather than a silent `cfg` gap.
pub struct NoWorkspaceOperations;
