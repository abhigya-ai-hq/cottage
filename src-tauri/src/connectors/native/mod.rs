//! Native connectors.
//!
//! A native connector is a provider that hosts no MCP server, so there is
//! nothing to hand a tool list to and nothing to proxy a call through. Each one
//! declares its own fixed action list and owns its HTTP calls; the registry,
//! the policy, and the tool gate treat it exactly like an MCP connection.

pub mod github;
