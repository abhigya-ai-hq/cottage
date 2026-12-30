//! macOS Seatbelt profile generation.
//!
//! The profile starts from a default deny and adds back only what the agent
//! toolchain needs: process execution, the system runtime, the workspace and a
//! private temp directory, and reads of public system files. Credential files
//! are denied explicitly, including when a session points `HOME` at a fixture.

use std::path::{Path, PathBuf};

use crate::sandbox::{SandboxCapability, SandboxError, SandboxKind, SandboxSpec, WrappedCommand};
use crate::workspace::account_home;

const SANDBOX_EXEC: &str = "/usr/bin/sandbox-exec";

pub fn detect() -> SandboxCapability {
    let available = Path::new(SANDBOX_EXEC).exists();
    SandboxCapability {
        kind: if available {
            SandboxKind::Seatbelt
        } else {
            SandboxKind::None
        },
        filesystem_only: false,
        no_network: true,
        detail: if available {
            format!("macOS Seatbelt via {SANDBOX_EXEC}")
        } else {
            format!("{SANDBOX_EXEC} is not available")
        },
    }
}

pub fn wrap(
    spec: &SandboxSpec,
    workspace: &Path,
    temp_root: &Path,
    command: &str,
) -> Result<WrappedCommand, SandboxError> {
    Ok(WrappedCommand {
        program: PathBuf::from(SANDBOX_EXEC),
        args: vec![
            "-p".to_string(),
            profile(workspace, temp_root),
            "/bin/bash".to_string(),
            "-lc".to_string(),
            command.to_string(),
        ],
        env: Vec::new(),
        cwd: spec.cwd.clone(),
        workspace: workspace.to_path_buf(),
        temp_root: temp_root.to_path_buf(),
        kind: SandboxKind::Seatbelt,
        filesystem_only: false,
    })
}

fn profile(workspace: &Path, temp_root: &Path) -> String {
    let mut out = String::from("(version 1)\n(deny default)\n");
    out.push_str("(allow process*)\n");
    out.push_str("(allow sysctl-read)\n");
    // Only the services the observed toolchain needs. Keychain and launchd IPC
    // are intentionally absent, so the credential deny is not bypassed by IPC.
    out.push_str(
        "(allow mach-lookup \
         (global-name \"com.apple.system.logger\") \
         (global-name \"com.apple.cfprefsd.agent\"))\n",
    );
    // Path resolution needs directory metadata everywhere; contents stay denied.
    out.push_str("(allow file-read-metadata)\n");

    let runtime = [
        "/usr",
        "/System",
        "/Library",
        "/Applications",
        "/bin",
        "/sbin",
        "/opt/homebrew",
        "/dev",
        "/private/etc",
        "/private/var/db/dyld",
        "/private/var/select",
    ];
    // Reading the root directory itself is not covered by a subpath rule, and
    // dyld aborts when that read is denied.
    out.push_str("(allow file-read* (literal \"/\"))\n");
    for dir in runtime {
        allow_read_dir(&mut out, Path::new(dir));
        allow_exec_dir(&mut out, Path::new(dir));
    }

    // Tools may live outside the system paths, for example rustup's shims.
    for tool in ["git", "node", "cargo", "python3"] {
        if let Some(dir) = which(tool).and_then(|path| path.parent().map(Path::to_path_buf)) {
            allow_read_dir(&mut out, &dir);
            allow_exec_dir(&mut out, &dir);
        }
    }
    if let Some(home) = account_home() {
        let rustup = home.join(".rustup");
        if rustup.is_dir() {
            allow_read_dir(&mut out, &rustup);
            allow_exec_dir(&mut out, &rustup);
        }
    }

    allow_read_write_dir(&mut out, workspace);
    allow_read_write_dir(&mut out, temp_root);
    for device in ["/dev/null", "/dev/stdout", "/dev/stderr", "/dev/tty"] {
        out.push_str(&format!(
            "(allow file-write* (literal \"{}\"))\n",
            escape(Path::new(device))
        ));
    }

    // Defence in depth: the mach-lookup allowlist already makes non-allowlisted
    // bootstrap lookups fail, including launchd's domain names. Denying the
    // service-management tool keeps a path-based copy from reaching it if a
    // future OS lets platform binaries run from another path.
    out.push_str(
        "(deny process-exec (literal \"/bin/launchctl\") (literal \"/usr/bin/launchctl\"))\n",
    );

    deny_credentials(&mut out);
    // A symlink inside the workspace must not become a window into system files.
    for secret in [
        "/etc/passwd",
        "/private/etc/passwd",
        "/etc/shadow",
        "/private/etc/shadow",
    ] {
        out.push_str(&format!(
            "(deny file-read* (literal \"{}\"))\n",
            escape(Path::new(secret))
        ));
    }
    // Network opening is not implemented in this lane; the profile always
    // denies so `detect()` can claim it truthfully.
    out.push_str("(deny network*)\n");
    out
}

fn allow_read_dir(out: &mut String, dir: &Path) {
    if dir.exists() {
        out.push_str(&format!(
            "(allow file-read* (subpath \"{}\"))\n",
            escape(dir)
        ));
    }
}

fn allow_exec_dir(out: &mut String, dir: &Path) {
    if dir.exists() {
        out.push_str(&format!(
            "(allow file-map-executable (subpath \"{}\"))\n",
            escape(dir)
        ));
    }
}

fn allow_read_write_dir(out: &mut String, dir: &Path) {
    if dir.exists() {
        let escaped = escape(dir);
        out.push_str(&format!(
            "(allow file-read* file-write* (subpath \"{escaped}\"))\n"
        ));
    }
}

fn deny_credentials(out: &mut String) {
    let home = account_home();
    let optional: [&str; 9] = [
        ".ssh",
        ".aws",
        ".gnupg",
        ".git-credentials",
        ".kube",
        ".docker/config.json",
        ".zsh_history",
        ".bash_history",
        ".python_history",
    ];
    if let Some(home) = &home {
        for relative in optional {
            let path = home.join(relative);
            if path.exists() {
                let filter = if path.is_dir() { "subpath" } else { "literal" };
                out.push_str(&format!(
                    "(deny file-read* ({filter} \"{}\"))\n",
                    escape(&path)
                ));
            }
        }
        let keychains = home.join("Library/Keychains");
        if keychains.is_dir() {
            out.push_str(&format!(
                "(deny file-read* (subpath \"{}\"))\n",
                escape(&keychains)
            ));
        }
        allow_read_file(out, &home.join(".gitconfig"));
        allow_read_file(out, &home.join(".cargo/env"));
        for profile in [".profile", ".bash_profile", ".bashrc", ".zprofile"] {
            allow_read_file(out, &home.join(profile));
        }
    }
    if Path::new("/Library/Keychains").is_dir() {
        out.push_str("(deny file-read* (subpath \"/Library/Keychains\"))\n");
    }

    // Fixtures and relocated homes still must not expose credentials. Match the
    // path component anywhere, not only below the account home.
    out.push_str(
        "(deny file-read* \
         (regex #\"/\\.ssh(/|$)\") \
         (regex #\"/\\.aws(/|$)\") \
         (regex #\"/\\.gnupg(/|$)\") \
         (regex #\"/\\.git-credentials$\") \
         (regex #\"/\\.kube(/|$)\") \
         (regex #\"/\\.docker/config\\.json$\") \
         (regex #\"/\\.zsh_history$\") \
         (regex #\"/\\.bash_history$\") \
         (regex #\"/\\.python_history$\") \
         (regex #\"/\\.node_repl_history$\") \
         (regex #\"/Library/Keychains(/|$)\"))\n",
    );
}

fn allow_read_file(out: &mut String, path: &Path) {
    if path.is_file() {
        out.push_str(&format!(
            "(allow file-read* (literal \"{}\"))\n",
            escape(path)
        ));
    }
}

fn which(tool: &str) -> Option<PathBuf> {
    let path = std::env::var_os("PATH")?;
    std::env::split_paths(&path)
        .map(|dir| dir.join(tool))
        .find(|candidate| candidate.is_file())
}

/// Escapes a value for an SBPL string literal.
fn escape(path: &Path) -> String {
    path.to_string_lossy()
        .replace('\\', "\\\\")
        .replace('"', "\\\"")
}
