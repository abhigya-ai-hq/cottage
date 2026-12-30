/// Cottage's only custom URL scheme.
///
/// The app ships a single bundle identity and registers only this scheme for
/// desktop deep links. The Android https App Link is a mobile callback and is
/// gated by the full callback parser in `lib.rs`, not by this registration.
pub const CALLBACK_SCHEME: &str = "ai.cottage.app";
