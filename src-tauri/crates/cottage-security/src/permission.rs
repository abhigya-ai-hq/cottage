//! Approval modes and the shared live cell that carries one.
//!
//! A mode is an approval policy, not a sandbox setting: the OS sandbox and the
//! workspace boundary are unchanged in every mode. The mode lives in a small
//! atomic cell shared by the tool gate and the bash operations, so a change
//! applies to the next tool call without rebuilding the session.

use std::sync::atomic::{AtomicU8, Ordering};

use serde::{Deserialize, Serialize};

/// How tool calls that would otherwise ask are handled.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "lowercase")]
pub enum PermissionMode {
    /// Ask as the policy decides (the default).
    #[default]
    Ask,
    /// Run sandboxed workspace actions; ask for the rest.
    Auto,
    /// No prompts for otherwise allowed actions; deny and sandbox still apply.
    Full,
}

impl PermissionMode {
    /// The stable lowercase name used on disk and over IPC.
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Ask => "ask",
            Self::Auto => "auto",
            Self::Full => "full",
        }
    }

    /// Parses the stable lowercase name; anything else is refused.
    pub fn parse(value: &str) -> Option<Self> {
        match value {
            "ask" => Some(Self::Ask),
            "auto" => Some(Self::Auto),
            "full" => Some(Self::Full),
            _ => None,
        }
    }

    fn to_u8(self) -> u8 {
        match self {
            Self::Ask => 0,
            Self::Auto => 1,
            Self::Full => 2,
        }
    }

    fn from_u8(value: u8) -> Self {
        match value {
            1 => Self::Auto,
            2 => Self::Full,
            _ => Self::Ask,
        }
    }
}

/// A thread-safe live mode shared by the gate, bash operations, and commands.
#[derive(Debug)]
pub struct PermissionModeCell(AtomicU8);

impl PermissionModeCell {
    pub fn new(mode: PermissionMode) -> Self {
        Self(AtomicU8::new(mode.to_u8()))
    }

    pub fn get(&self) -> PermissionMode {
        PermissionMode::from_u8(self.0.load(Ordering::SeqCst))
    }

    pub fn set(&self, mode: PermissionMode) {
        self.0.store(mode.to_u8(), Ordering::SeqCst);
    }
}

impl Default for PermissionModeCell {
    fn default() -> Self {
        Self::new(PermissionMode::Ask)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn mode_names_round_trip_and_reject_unknown() {
        for mode in [
            PermissionMode::Ask,
            PermissionMode::Auto,
            PermissionMode::Full,
        ] {
            assert_eq!(PermissionMode::parse(mode.as_str()), Some(mode));
        }
        assert_eq!(PermissionMode::parse("ask"), Some(PermissionMode::Ask));
        assert_eq!(PermissionMode::parse("Auto"), None);
        assert_eq!(PermissionMode::parse(""), None);
    }

    #[test]
    fn default_is_ask() {
        assert_eq!(PermissionMode::default(), PermissionMode::Ask);
        assert_eq!(PermissionModeCell::default().get(), PermissionMode::Ask);
    }

    #[test]
    fn cell_updates_live() {
        let cell = PermissionModeCell::new(PermissionMode::Ask);
        assert_eq!(cell.get(), PermissionMode::Ask);
        cell.set(PermissionMode::Full);
        assert_eq!(cell.get(), PermissionMode::Full);
        cell.set(PermissionMode::Auto);
        assert_eq!(cell.get(), PermissionMode::Auto);
    }
}
