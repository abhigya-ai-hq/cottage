//! Build script: compile the signed Nitro measurement manifest into the binary.
//!
//! There is no runtime manifest fetch. A Nitro build either pins the manifest
//! and its detached signature that the release process signed, together with
//! the pinned release public key, or refuses to verify anything. A
//! non-placeholder manifest is verified at build time; placeholder/dev/test
//! keys and invalid signatures fail the build.

mod build_support;

fn main() {
    for name in [
        "COTTAGE_NITRO_MANIFEST",
        "COTTAGE_NITRO_MANIFEST_SIGNATURE",
        "COTTAGE_RELEASE_PUBLIC_KEY",
        "COTTAGE_RELEASE_PUBLIC_KEY_FILE",
    ] {
        println!("cargo:rerun-if-env-changed={name}");
    }

    if std::env::var_os("CARGO_FEATURE_NITRO").is_none() {
        return;
    }

    let path = std::env::var("COTTAGE_NITRO_MANIFEST")
        .ok()
        .filter(|value| !value.is_empty())
        .unwrap_or_else(|| "../measurements/nitro-manifest.json".to_string());
    println!("cargo:rerun-if-changed={path}");
    let manifest = std::fs::read(&path).unwrap_or_else(|error| {
        panic!("Nitro build needs a measurement manifest at {path}: {error}")
    });
    let manifest_text = String::from_utf8(manifest)
        .unwrap_or_else(|_| panic!("Nitro measurement manifest at {path} is not valid UTF-8"));
    let placeholder = is_placeholder(&manifest_text);

    println!(
        "cargo:rustc-env=COTTAGE_NITRO_MANIFEST_B64={}",
        base64_encode(manifest_text.as_bytes())
    );
    println!("cargo:rustc-env=COTTAGE_NITRO_MANIFEST_PLACEHOLDER={placeholder}");

    if placeholder {
        // The in-repo placeholder compiles without a signature or key; the
        // proxy refuses to start with it. No sidecar or key is embedded.
        println!("cargo:rustc-env=COTTAGE_NITRO_MANIFEST_SIGNATURE_JSON=");
        println!("cargo:rustc-env=COTTAGE_RELEASE_PUBLIC_KEY=");
        return;
    }

    let signature_path = std::env::var("COTTAGE_NITRO_MANIFEST_SIGNATURE")
        .ok()
        .filter(|value| !value.is_empty())
        .unwrap_or_else(|| "../measurements/nitro-manifest.sig.json".to_string());
    println!("cargo:rerun-if-changed={signature_path}");
    let signature_raw = std::fs::read_to_string(&signature_path).unwrap_or_else(|error| {
        panic!(
            "Nitro release build needs a detached signature at {signature_path}: {error}. \
             Sign the manifest with scripts/sign-manifest.sh or set COTTAGE_NITRO_MANIFEST_SIGNATURE."
        )
    });

    let key_input = match std::env::var("COTTAGE_RELEASE_PUBLIC_KEY")
        .ok()
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
    {
        Some(value) => value.into_bytes(),
        None => {
            let key_path = std::env::var("COTTAGE_RELEASE_PUBLIC_KEY_FILE")
                .ok()
                .filter(|value| !value.is_empty())
                .unwrap_or_else(|| "../measurements/release-public-key.hex".to_string());
            println!("cargo:rerun-if-changed={key_path}");
            std::fs::read(&key_path).unwrap_or_else(|error| {
                panic!(
                    "Nitro release build needs COTTAGE_RELEASE_PUBLIC_KEY or a public key file at \
                     {key_path}: {error}"
                )
            })
        }
    };
    let public_key =
        build_support::validate_release_pin(&manifest_text, &signature_raw, &key_input)
            .unwrap_or_else(|error| {
                panic!(
                    "Nitro release build rejected the signed release pin: {error}. \
                 Placeholder, dev/test, and synthetic test-vector keys or invalid signatures \
                 cannot be compiled into a release proxy."
                )
            });

    // Newlines are whitespace in JSON and illegal inside a JSON string, so
    // replacing them keeps the document identical for a parser while staying
    // safe as an environment value.
    let signature = replace_whitespace(&signature_raw);
    let public_key = replace_whitespace(&public_key);

    println!("cargo:rustc-env=COTTAGE_NITRO_MANIFEST_SIGNATURE_JSON={signature}");
    println!("cargo:rustc-env=COTTAGE_RELEASE_PUBLIC_KEY={public_key}");
}

fn replace_whitespace(value: &str) -> String {
    value.replace(['\n', '\r'], " ")
}

/// Detect the placeholder without trusting malformed JSON: anything other than
/// an explicit top-level `"placeholder": true` is treated as a release
/// manifest, which requires a verified signature and public key.
fn is_placeholder(manifest: &str) -> bool {
    let Some(position) = manifest.find("\"placeholder\"") else {
        return false;
    };
    let rest = manifest[position + "\"placeholder\"".len()..].trim_start();
    let Some(rest) = rest.strip_prefix(':') else {
        return false;
    };
    let rest = rest.trim_start();
    let Some(rest) = rest.strip_prefix("true") else {
        return false;
    };
    !rest
        .chars()
        .next()
        .is_some_and(|next| next.is_ascii_alphanumeric() || next == '_')
}

fn base64_encode(bytes: &[u8]) -> String {
    const ALPHABET: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for chunk in bytes.chunks(3) {
        let first = chunk[0];
        let second = chunk.get(1).copied().unwrap_or(0);
        let third = chunk.get(2).copied().unwrap_or(0);
        out.push(ALPHABET[(first >> 2) as usize] as char);
        out.push(ALPHABET[(((first & 0x03) << 4) | (second >> 4)) as usize] as char);
        if chunk.len() > 1 {
            out.push(ALPHABET[(((second & 0x0f) << 2) | (third >> 6)) as usize] as char);
        } else {
            out.push('=');
        }
        if chunk.len() > 2 {
            out.push(ALPHABET[(third & 0x3f) as usize] as char);
        } else {
            out.push('=');
        }
    }
    out
}
