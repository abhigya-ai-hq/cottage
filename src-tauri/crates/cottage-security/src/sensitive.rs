//! Credential and private-configuration path checks.
//!
//! File tools read only the workspace. These names are refused even when they
//! sit inside a chosen workspace, so a repository's `.env` or a home-shaped
//! fixture cannot expose credentials, keychains, or browser profiles.

use std::path::{Component, Path};

const SENSITIVE_DIRS: &[&str] = &[
    ".ssh",
    ".aws",
    ".gnupg",
    ".kube",
    ".docker",
    ".config",
    ".password-store",
    ".mozilla",
    ".thunderbird",
    ".cottage",
    "ai.cottage.app",
];

const SENSITIVE_BASENAMES: &[&str] = &[
    "id_rsa",
    "id_dsa",
    "id_ecdsa",
    "id_ed25519",
    "id_ecdsa_sk",
    "id_ed25519_sk",
    "login.keychain",
    "login.keychain-db",
    "credentials",
    "credentials.json",
    "secrets.json",
    "secrets.toml",
    "auth.json",
    "token.json",
    ".netrc",
    ".npmrc",
    ".pypirc",
    ".git-credentials",
];

const SENSITIVE_SEQUENCES: &[&[&str]] = &[
    &["library", "keychains"],
    &["library", "cookies"],
    &["library", "safari"],
    &["library", "application support"],
    &["appdata", "local"],
    &["appdata", "roaming"],
    &["appdata", "locallow"],
    &[".local", "share"],
    &[".local", "state", "keyrings"],
];

fn is_windows_temp(components: &[String]) -> bool {
    components
        .windows(3)
        .any(|window| window == ["appdata", "local", "temp"])
}

fn lower_components(path: &Path) -> Vec<String> {
    path.components()
        .filter_map(|component| match component {
            Component::Normal(value) => Some(value.to_string_lossy().to_ascii_lowercase()),
            _ => None,
        })
        .collect()
}

fn sensitive_basename(name: &str) -> bool {
    if name == ".env" {
        return true;
    }
    if let Some(suffix) = name.strip_prefix(".env.") {
        return !matches!(suffix, "example" | "sample" | "template");
    }
    if name.starts_with("control_identity_") {
        return true;
    }
    if name.ends_with(".keychain") || name.ends_with(".keychain-db") {
        return true;
    }
    if SENSITIVE_BASENAMES
        .iter()
        .any(|candidate| *candidate == name)
    {
        return true;
    }
    matches!(
        Path::new(name).extension().and_then(|value| value.to_str()),
        Some("pem" | "key" | "p12" | "pfx" | "kdbx" | "jks")
    )
}

/// Whether a workspace-relative or absolute path names credentials, private
/// configuration, a keychain, or a browser profile.
pub fn is_sensitive_path(path: &Path) -> bool {
    let components = lower_components(path);
    if components.is_empty() {
        return false;
    }
    for component in &components {
        if SENSITIVE_DIRS.iter().any(|dir| *dir == component)
            || component.ends_with(".app")
            || component.ends_with(".bundle")
        {
            return true;
        }
    }
    if !is_windows_temp(&components) {
        for sequence in SENSITIVE_SEQUENCES {
            if components.windows(sequence.len()).any(|window| {
                window
                    .iter()
                    .zip(*sequence)
                    .all(|(left, right)| left == right)
            }) {
                return true;
            }
        }
    }
    sensitive_basename(components.last().expect("checked non-empty"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn credentials_and_profiles_are_sensitive() {
        for path in [
            ".ssh/id_rsa",
            ".aws/credentials",
            ".gnupg/private-keys-v1.d/key",
            ".config/gh/hosts.yml",
            ".env",
            ".env.local",
            "config/.env.production",
            "Library/Keychains/login.keychain-db",
            "Library/Application Support/Google/Chrome/Default/Cookies",
            "Library/Application Support/ai.cottage.app/control_identity_abc.json",
            "Library/Application Support/ai.cottage.app",
            "AppData/Roaming/ai.cottage.app/agent-trust-pins.json",
            ".local/share/ai.cottage.app/control-identity.json",
            "AppData/Local/Google/Chrome/User Data",
            "Applications/Cottage.app/Contents/Info.plist",
            "control_identity_abcd.json",
            "nested/login.keychain-db",
            "certs/server.pem",
            "secrets.json",
        ] {
            assert!(is_sensitive_path(Path::new(path)), "{path}");
        }
    }

    #[test]
    fn ordinary_workspace_files_are_not_sensitive() {
        for path in [
            "src/main.rs",
            "notes/a.txt",
            "docs/.env.example",
            "README.md",
            ".github/workflows/ci.yml",
            "src/keys.ts",
            "src/windows/main.ts",
            "AppData/Local/Temp/project/notes.txt",
        ] {
            assert!(!is_sensitive_path(Path::new(path)), "{path}");
        }
        for path in [
            "Library/Application Support/SomeOtherApp/data.txt",
            ".local/share/project/notes.txt",
            "AppData/Roaming/SomeOtherApp/settings.txt",
            "AppData/Local/SomeOtherApp/settings.json",
        ] {
            assert!(is_sensitive_path(Path::new(path)), "{path}");
        }
    }

    #[test]
    fn windows_temp_workspaces_are_not_sensitive() {
        for path in [
            "C:/Users/reader/AppData/Local/Temp/cottage/project",
            "C:/Users/reader/AppData/Local/Temp/cottage/project/src/main.rs",
        ] {
            assert!(!is_sensitive_path(Path::new(path)), "{path}");
        }
        for path in [
            "C:/Users/reader/AppData/Local/SomeOtherApp/settings.json",
            "C:/Users/reader/AppData/Roaming/SomeOtherApp/settings.json",
        ] {
            assert!(is_sensitive_path(Path::new(path)), "{path}");
        }
    }
}
