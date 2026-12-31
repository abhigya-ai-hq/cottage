//! Build-time release proxy configuration validation.
//!
//! Shared by `build.rs` and the library unit tests. This module uses only the
//! standard library so the build script can compile it without extra build
//! dependencies.

/// A release proxy URL must be a bare HTTPS origin: no credentials, query,
/// fragment, or path beyond `/`, and never a loopback host.
pub fn release_proxy_origin(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("the release proxy URL is empty".to_string());
    }
    if trimmed
        .chars()
        .any(|character| character.is_whitespace() || character.is_control())
    {
        return Err("the release proxy URL must not contain whitespace".to_string());
    }
    let rest = trimmed
        .strip_prefix("https://")
        .ok_or_else(|| "the release proxy URL must use https".to_string())?;
    if rest.is_empty() {
        return Err("the release proxy URL has no host".to_string());
    }
    if rest.contains('?') || rest.contains('#') || rest.contains('@') || rest.contains('\\') {
        return Err(
            "the release proxy URL must not contain credentials, query, or fragment".to_string(),
        );
    }
    let (authority, path) = match rest.find('/') {
        Some(index) => (&rest[..index], &rest[index..]),
        None => (rest, ""),
    };
    if !(path.is_empty() || path == "/") {
        return Err("the release proxy URL must be an origin without a path".to_string());
    }
    if authority.is_empty() {
        return Err("the release proxy URL has no host".to_string());
    }

    let (host_part, host_for_loopback, port) =
        if let Some(after_bracket) = authority.strip_prefix('[') {
            let end = after_bracket
                .find(']')
                .ok_or_else(|| "the release proxy URL has an invalid IPv6 host".to_string())?;
            let host = &after_bracket[..end];
            if host.is_empty() {
                return Err("the release proxy URL has no host".to_string());
            }
            let remainder = &after_bracket[end + 1..];
            let port = if remainder.is_empty() {
                None
            } else {
                let value = remainder
                    .strip_prefix(':')
                    .ok_or_else(|| "the release proxy URL has an invalid authority".to_string())?;
                Some(parse_port(value)?)
            };
            let lowercase = host.to_ascii_lowercase();
            (format!("[{lowercase}]"), lowercase, port)
        } else {
            if authority.matches(':').count() > 1 {
                return Err("the release proxy URL has an invalid host".to_string());
            }
            let (host, port) = match authority.split_once(':') {
                Some((host, port)) => (host, Some(parse_port(port)?)),
                None => (authority, None),
            };
            if host.is_empty() {
                return Err("the release proxy URL has no host".to_string());
            }
            if !host.chars().all(|character| {
                character.is_ascii_alphanumeric() || matches!(character, '.' | '-' | '_')
            }) {
                return Err("the release proxy URL has an invalid host".to_string());
            }
            let lowercase = host.to_ascii_lowercase();
            (lowercase.clone(), lowercase, port)
        };

    let normalized_host = host_for_loopback.trim_end_matches('.');
    if normalized_host == "localhost"
        || normalized_host.ends_with(".localhost")
        || normalized_host == "127.0.0.1"
        || normalized_host.starts_with("127.")
        || normalized_host == "0.0.0.0"
        || normalized_host == "::1"
        || normalized_host == "::"
        || normalized_host.starts_with("::ffff:127.")
        || normalized_host.starts_with("::ffff:7f")
    {
        return Err(
            "the release proxy URL must not point at localhost or a loopback address".to_string(),
        );
    }

    let port_part = match port {
        Some(443) | None => String::new(),
        Some(port) => format!(":{port}"),
    };
    Ok(format!("https://{host_part}{port_part}"))
}

fn parse_port(value: &str) -> Result<u16, String> {
    if value.is_empty() || !value.chars().all(|character| character.is_ascii_digit()) {
        return Err("the release proxy URL has an invalid port".to_string());
    }
    let port: u16 = value
        .parse()
        .map_err(|_| "the release proxy URL has an invalid port".to_string())?;
    if port == 0 {
        return Err("the release proxy URL has an invalid port".to_string());
    }
    Ok(port)
}

/// Exact whitespace tokens of every production CSP `connect-src` directive.
pub fn csp_connect_src_tokens(csp: &str) -> Vec<&str> {
    let mut tokens = Vec::new();
    for directive in csp.split(';') {
        let mut parts = directive.split_whitespace();
        let Some(name) = parts.next() else {
            continue;
        };
        if name.eq_ignore_ascii_case("connect-src") {
            tokens.extend(parts);
        }
    }
    tokens
}

/// Whether the production CSP `connect-src` contains an exact origin token.
pub fn csp_contains_exact_origin(csp: &str, origin: &str) -> Result<bool, String> {
    let tokens = csp_connect_src_tokens(csp);
    if tokens.is_empty() {
        return Err("production CSP has no connect-src directive".to_string());
    }
    Ok(tokens.iter().any(|token| *token == origin))
}

fn trimmed_nonempty(value: Option<&str>) -> Option<&str> {
    value.map(str::trim).filter(|value| !value.is_empty())
}

/// Validate the client build's proxy environment against the production CSP.
///
/// A release build requires both variables, equal, a strict HTTPS origin, and
/// an exact matching CSP token. A non-release build may omit both; when both
/// are supplied they must satisfy the same strict rules.
pub fn validate_release_proxy_config(
    release: bool,
    proxy_url: Option<&str>,
    vite_proxy_url: Option<&str>,
    csp: &str,
) -> Result<Option<String>, String> {
    let proxy = trimmed_nonempty(proxy_url);
    let vite = trimmed_nonempty(vite_proxy_url);

    if release {
        let proxy =
            proxy.ok_or_else(|| "COTTAGE_PROXY_URL is required for a release build".to_string())?;
        let vite =
            vite.ok_or_else(|| "VITE_PROXY_URL is required for a release build".to_string())?;
        if proxy != vite {
            return Err(
                "COTTAGE_PROXY_URL and VITE_PROXY_URL must be equal for a release build"
                    .to_string(),
            );
        }
        let origin = release_proxy_origin(proxy)?;
        if !csp_contains_exact_origin(csp, &origin)? {
            return Err(format!(
                "proxy origin {origin} is not an exact token in the production CSP connect-src directive"
            ));
        }
        return Ok(Some(origin));
    }

    match (proxy, vite) {
        (Some(proxy), Some(vite)) => {
            if proxy != vite {
                return Err(
                    "COTTAGE_PROXY_URL and VITE_PROXY_URL must be equal when both are set"
                        .to_string(),
                );
            }
            let origin = release_proxy_origin(proxy)?;
            if !csp_contains_exact_origin(csp, &origin)? {
                return Err(format!(
                    "proxy origin {origin} is not an exact token in the production CSP connect-src directive"
                ));
            }
            Ok(Some(origin))
        }
        (Some(proxy), None) => Ok(Some(proxy.to_string())),
        _ => Ok(None),
    }
}

/// Extract the production CSP string value for the `"csp"` key from
/// `src-tauri/tauri.conf.json` without adding a build dependency.
pub fn extract_production_csp(config: &str) -> Result<String, String> {
    const KEY: &str = "\"csp\"";
    let key_start = config
        .find(KEY)
        .ok_or_else(|| "the production CSP key is missing in tauri.conf.json".to_string())?;
    let mut rest = &config[key_start + KEY.len()..];
    rest = rest.trim_start();
    rest = rest
        .strip_prefix(':')
        .ok_or_else(|| "the production CSP value is malformed in tauri.conf.json".to_string())?;
    rest = rest.trim_start();
    let mut chars = rest
        .strip_prefix('"')
        .ok_or_else(|| "the production CSP value must be a string".to_string())?
        .chars();
    let mut value = String::new();
    while let Some(character) = chars.next() {
        match character {
            '"' => return Ok(value),
            '\\' => {
                let escaped = chars
                    .next()
                    .ok_or_else(|| "unterminated escape in production CSP".to_string())?;
                match escaped {
                    '"' => value.push('"'),
                    '\\' => value.push('\\'),
                    '/' => value.push('/'),
                    'b' => value.push('\u{0008}'),
                    'f' => value.push('\u{000c}'),
                    'n' => value.push('\n'),
                    'r' => value.push('\r'),
                    't' => value.push('\t'),
                    other => return Err(format!("unsupported escape \\{other} in production CSP")),
                }
            }
            other => value.push(other),
        }
    }
    Err("unterminated production CSP string in tauri.conf.json".to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    const CSP: &str = "default-src 'self'; connect-src 'self' ipc: http://ipc.localhost https://app.cottage.abhigya.ai https://cottage.abhigya.ai https://proxy.cottage.ai wss://app.cottage.abhigya.ai; script-src 'self'";

    #[test]
    fn accepts_bare_https_origin() {
        assert_eq!(
            release_proxy_origin("https://proxy.cottage.ai").unwrap(),
            "https://proxy.cottage.ai"
        );
        assert_eq!(
            release_proxy_origin(" https://proxy.cottage.ai/ ").unwrap(),
            "https://proxy.cottage.ai"
        );
        assert_eq!(
            release_proxy_origin("https://proxy.cottage.ai:443/").unwrap(),
            "https://proxy.cottage.ai"
        );
        assert_eq!(
            release_proxy_origin("https://proxy.cottage.ai:8443").unwrap(),
            "https://proxy.cottage.ai:8443"
        );
    }

    #[test]
    fn rejects_non_https_loopback_and_non_origin_urls() {
        for rejected in [
            "",
            "http://proxy.cottage.ai/",
            "https://localhost/",
            "https://app.localhost/",
            "https://127.0.0.1/",
            "https://127.0.0.2/",
            "https://0.0.0.0/",
            "https://[::1]/",
            "https://[::]/",
            "https://[::ffff:127.0.0.1]/",
            "https://[::ffff:7f00:1]/",
            "https://proxy.cottage.ai/v1",
            "https://proxy.cottage.ai/v1/",
            "https://user:pass@proxy.cottage.ai/",
            "https://proxy.cottage.ai/?token=x",
            "https://proxy.cottage.ai/#frag",
            "https://proxy cottage.ai/",
            "ftp://proxy.cottage.ai/",
        ] {
            assert!(release_proxy_origin(rejected).is_err(), "{rejected}");
        }
    }

    #[test]
    fn csp_match_is_exact_whitespace_token_not_substring() {
        assert!(csp_contains_exact_origin(CSP, "https://proxy.cottage.ai").unwrap());
        assert!(!csp_contains_exact_origin(CSP, "https://proxy.cottage.ai:443").unwrap());
        assert!(!csp_contains_exact_origin(CSP, "https://proxy.cottage.ai.evil.example").unwrap());
        assert!(!csp_contains_exact_origin(CSP, "https://proxy.cottage.ai/path").unwrap());
        assert!(!csp_contains_exact_origin(
            "default-src https://proxy.cottage.ai; connect-src 'self'",
            "https://proxy.cottage.ai"
        )
        .unwrap());
        assert!(csp_contains_exact_origin(CSP, "https://app.cottage.abhigya.ai").unwrap());
        assert!(csp_contains_exact_origin(CSP, "wss://app.cottage.abhigya.ai").unwrap());
        assert!(csp_contains_exact_origin(CSP, "https://cottage.abhigya.ai").unwrap());
        assert!(!csp_contains_exact_origin(CSP, concat!("https://app.", "cottage.ai")).unwrap());
        assert!(!csp_contains_exact_origin(
            CSP,
            concat!("https://app.", "cottage.abhigya.", "ai.evil.example")
        )
        .unwrap());
        assert!(
            csp_contains_exact_origin("default-src 'self'", "https://proxy.cottage.ai").is_err()
        );
    }

    #[test]
    fn release_requires_equal_valid_proxy_urls_in_csp() {
        assert_eq!(
            validate_release_proxy_config(
                true,
                Some("https://proxy.cottage.ai/"),
                Some(" https://proxy.cottage.ai/ "),
                CSP
            )
            .unwrap(),
            Some("https://proxy.cottage.ai".to_string())
        );
        assert!(validate_release_proxy_config(true, None, None, CSP).is_err());
        assert!(
            validate_release_proxy_config(true, Some("https://proxy.cottage.ai"), None, CSP)
                .is_err()
        );
        assert!(validate_release_proxy_config(
            true,
            Some("https://proxy.cottage.ai"),
            Some("https://other.cottage.ai"),
            CSP
        )
        .is_err());
        assert!(validate_release_proxy_config(
            true,
            Some("http://proxy.cottage.ai"),
            Some("http://proxy.cottage.ai"),
            CSP
        )
        .is_err());
        assert!(validate_release_proxy_config(
            true,
            Some("https://localhost:8443"),
            Some("https://localhost:8443"),
            CSP
        )
        .is_err());
        assert!(validate_release_proxy_config(
            true,
            Some("https://proxy.cottage.ai/v1"),
            Some("https://proxy.cottage.ai/v1"),
            CSP
        )
        .is_err());
        assert!(validate_release_proxy_config(
            true,
            Some("https://other.cottage.ai"),
            Some("https://other.cottage.ai"),
            CSP
        )
        .is_err());
    }

    #[test]
    fn non_release_may_omit_and_checks_equality_when_both_set() {
        assert_eq!(
            validate_release_proxy_config(false, None, None, CSP).unwrap(),
            None
        );
        assert_eq!(
            validate_release_proxy_config(false, None, Some("https://proxy.cottage.ai"), CSP)
                .unwrap(),
            None
        );
        assert_eq!(
            validate_release_proxy_config(false, Some("http://localhost:8080/"), None, CSP)
                .unwrap(),
            Some("http://localhost:8080/".to_string())
        );
        assert!(validate_release_proxy_config(
            false,
            Some("https://proxy.cottage.ai"),
            Some("https://other.cottage.ai"),
            CSP
        )
        .is_err());
        assert_eq!(
            validate_release_proxy_config(
                false,
                Some("https://proxy.cottage.ai"),
                Some("https://proxy.cottage.ai"),
                CSP
            )
            .unwrap(),
            Some("https://proxy.cottage.ai".to_string())
        );
    }

    #[test]
    fn extracts_production_csp_from_tauri_config() {
        let config = r#"{"app":{"security":{"csp":"default-src 'self'; connect-src https://proxy.cottage.ai","devCsp":"default-src *"}}}"#;
        assert_eq!(
            extract_production_csp(config).unwrap(),
            "default-src 'self'; connect-src https://proxy.cottage.ai"
        );
        assert!(extract_production_csp(r#"{"app":{"security":{}}}"#).is_err());
        assert!(extract_production_csp(r#"{"app":{"security":{"csp":42}}}"#).is_err());
    }
}
