//! Shared fixtures for the Gate 0 sandbox tests.

use std::path::Path;

use cottage_security::SandboxSpec;
#[cfg(target_os = "macos")]
use cottage_security::{wrap, WrappedCommand};

pub struct Workspace {
    dir: tempfile::TempDir,
    temp: tempfile::TempDir,
}

impl Workspace {
    #[allow(clippy::new_without_default)]
    pub fn new() -> Self {
        Self {
            dir: tempfile::tempdir().expect("create workspace temp dir"),
            temp: tempfile::tempdir().expect("create session temp root"),
        }
    }

    pub fn path(&self) -> &Path {
        self.dir.path()
    }

    pub fn spec(&self) -> SandboxSpec {
        SandboxSpec {
            workspace: self.dir.path().to_path_buf(),
            cwd: self.dir.path().to_path_buf(),
            temp_root: self.temp.path().to_path_buf(),
            network: false,
            allow_unsandboxed: false,
        }
    }

    #[cfg(target_os = "macos")]
    pub fn wrap(&self, command: &str) -> WrappedCommand {
        wrap(&self.spec(), command).expect("sandbox wraps the command")
    }
}
