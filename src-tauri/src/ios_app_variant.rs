/// Custom URL scheme shared by the iOS bundle and the Tauri build script.
///
/// The iOS build script re-adds this scheme after the deep-link plugin rewrites
/// `CFBundleURLTypes`. There is no longer a separate dev variant.
pub const CUSTOM_URL_SCHEME: &str = "ai.cottage.app";
