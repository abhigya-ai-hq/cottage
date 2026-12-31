#[path = "src/ios_app_variant.rs"]
mod ios_app_variant;
#[path = "src/release_config.rs"]
mod release_config;

fn main() {
    println!("cargo:rerun-if-env-changed=VITE_COTTAGE_PCR_ENVIRONMENT");
    println!("cargo:rerun-if-env-changed=COTTAGE_GOOGLE_CLIENT_ID");
    println!("cargo:rerun-if-env-changed=COTTAGE_GOOGLE_CLIENT_SECRET");
    println!("cargo:rerun-if-env-changed=COTTAGE_MICROSOFT_CLIENT_ID");
    println!("cargo:rerun-if-env-changed=COTTAGE_RELEASE_BUILD");
    println!("cargo:rerun-if-env-changed=COTTAGE_PROXY_URL");
    println!("cargo:rerun-if-env-changed=VITE_PROXY_URL");
    println!("cargo:rerun-if-changed=tauri.conf.json");

    generate_trust_roots();
    configure_release_proxy();

    let target_os = std::env::var("CARGO_CFG_TARGET_OS").unwrap_or_default();
    if target_os == "ios" {
        println!("cargo:rustc-link-lib=c++");
    }

    tauri_build::build();

    // The deep-link plugin's build.rs overwrites CFBundleURLTypes in Info.plist
    // based on the mobile config, stripping our custom URL scheme.
    // Re-add it after all plugin build scripts have run.
    if target_os == "ios" {
        ensure_ios_custom_url_scheme();
    }
}

fn generate_trust_roots() {
    println!("cargo:rerun-if-env-changed=COTTAGE_TRUST_ROOTS_FILE");
    println!("cargo:rerun-if-env-changed=COTTAGE_RELEASE_BUILD");

    let manifest_dir = std::env::var("CARGO_MANIFEST_DIR")
        .expect("CARGO_MANIFEST_DIR is set by cargo for build scripts");
    let repo_root = std::path::Path::new(&manifest_dir)
        .parent()
        .expect("src-tauri has a repository root parent")
        .to_path_buf();
    let profile = std::env::var("PROFILE").unwrap_or_default();
    let release = profile == "release"
        || std::env::var("COTTAGE_RELEASE_BUILD").is_ok_and(|value| value == "1");

    let owner = std::env::var("COTTAGE_TRUST_ROOTS_FILE").ok();
    let selected_input = match owner.as_deref().map(str::trim) {
        Some(path) if !path.is_empty() => {
            if std::path::Path::new(path).is_absolute() {
                std::path::PathBuf::from(path)
            } else {
                repo_root.join(path)
            }
        }
        _ if release => std::path::PathBuf::new(),
        _ => repo_root.join("services/core-proxy/release/trust-roots.dev.json"),
    };
    if !selected_input.as_os_str().is_empty() {
        println!("cargo:rerun-if-changed={}", selected_input.display());
    }
    println!(
        "cargo:rerun-if-changed={}",
        repo_root
            .join("services/core-proxy/spec/fixtures/release-test-keys.json")
            .display()
    );
    println!(
        "cargo:rerun-if-changed={}",
        repo_root.join("scripts/generate-trust-roots.ts").display()
    );

    let bun = std::env::var("BUN").unwrap_or_else(|_| "bun".to_string());
    let mut command = std::process::Command::new(&bun);
    command
        .current_dir(&repo_root)
        .arg(repo_root.join("scripts/generate-trust-roots.ts"));
    if release {
        command.arg("--release");
    }
    let output = command.output().unwrap_or_else(|error| {
        panic!(
            "failed to run {bun} scripts/generate-trust-roots.ts from {}: {error}",
            repo_root.display()
        )
    });
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        let stdout = String::from_utf8_lossy(&output.stdout);
        panic!(
            "release trust-root generation failed ({}{}): {}{}",
            if release {
                "release build"
            } else {
                "debug build"
            },
            owner
                .as_deref()
                .map(|path| format!(", COTTAGE_TRUST_ROOTS_FILE={path}"))
                .unwrap_or_default(),
            stdout,
            stderr
        );
    }
}

fn configure_release_proxy() {
    let release = std::env::var("COTTAGE_RELEASE_BUILD")
        .map(|value| value == "1")
        .unwrap_or(false);
    let proxy_url = std::env::var("COTTAGE_PROXY_URL").ok();
    let vite_proxy_url = std::env::var("VITE_PROXY_URL").ok();

    let manifest_dir = std::env::var("CARGO_MANIFEST_DIR")
        .expect("CARGO_MANIFEST_DIR is set by cargo for build scripts");
    let config_path = std::path::Path::new(&manifest_dir).join("tauri.conf.json");
    let config = std::fs::read_to_string(&config_path).unwrap_or_else(|error| {
        panic!(
            "failed to read {} for release CSP validation: {error}",
            config_path.display()
        )
    });
    let csp = release_config::extract_production_csp(&config).unwrap_or_else(|error| {
        panic!(
            "invalid production CSP in {}: {error}",
            config_path.display()
        )
    });

    match release_config::validate_release_proxy_config(
        release,
        proxy_url.as_deref(),
        vite_proxy_url.as_deref(),
        &csp,
    ) {
        Ok(Some(origin)) => {
            println!("cargo:rustc-env=COTTAGE_PROXY_URL={origin}");
        }
        Ok(None) => {}
        Err(error) => panic!("invalid release proxy configuration: {error}"),
    }
}

#[allow(dead_code)]
fn ensure_ios_custom_url_scheme() {
    let plist_path = std::path::Path::new("gen/apple/Cottage_iOS/Info.plist");
    if !plist_path.exists() {
        return;
    }

    let mut plist: plist::Value = plist::from_file(plist_path).expect("failed to read Info.plist");
    let dict = plist
        .as_dictionary_mut()
        .expect("Info.plist is not a dictionary");

    let scheme = ios_app_variant::CUSTOM_URL_SCHEME;

    let has_scheme = dict
        .get("CFBundleURLTypes")
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter().any(|entry| {
                entry
                    .as_dictionary()
                    .and_then(|d| d.get("CFBundleURLSchemes"))
                    .and_then(|v| v.as_array())
                    .map(|schemes| schemes.iter().any(|s| s.as_string() == Some(scheme)))
                    .unwrap_or(false)
            })
        })
        .unwrap_or(false);

    if has_scheme {
        return;
    }

    let mut url_type = plist::Dictionary::new();
    url_type.insert(
        "CFBundleURLSchemes".into(),
        vec![plist::Value::String(scheme.to_string())].into(),
    );
    url_type.insert(
        "CFBundleURLName".into(),
        plist::Value::String(scheme.to_string()),
    );

    if !dict.contains_key("CFBundleURLTypes") {
        dict.insert("CFBundleURLTypes".into(), plist::Value::Array(vec![]));
    }

    if let Some(arr) = dict
        .get_mut("CFBundleURLTypes")
        .and_then(|v| v.as_array_mut())
    {
        arr.push(plist::Value::Dictionary(url_type));
    }

    plist::to_file_xml(plist_path, &plist).expect("failed to write Info.plist");
}
