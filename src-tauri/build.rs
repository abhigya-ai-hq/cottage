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
