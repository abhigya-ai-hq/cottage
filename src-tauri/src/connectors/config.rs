//! Build-time connector configuration.
//!
//! Only the fixed-registration providers that ship a client identity belong
//! here. The value is read at the call site so tests never mutate a global.

use super::catalog::CatalogEntry;

/// Ids whose fixed registration is supplied by this build.
const GOOGLE: [&str; 3] = ["gmail", "google_drive", "google_docs"];

/// Returns the configured public client id for a fixed-registration entry.
///
/// The lookup is closed: an entry outside [`GOOGLE`] has no identity here even
/// when a value is configured. An empty or whitespace-only value is treated as
/// absent, so a build without a real id still fails closed.
pub fn fixed_client_id(entry: &CatalogEntry, configured: Option<&str>) -> Option<String> {
    if !is_google(entry) {
        return None;
    }

    configured
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_string)
}

/// Whether this entry uses Google's OAuth parameters.
pub fn is_google(entry: &CatalogEntry) -> bool {
    GOOGLE.contains(&entry.id)
}

/// Loopback path the provider will accept for this entry.
///
/// Google's desktop client accepts the bare loopback origin; providers that
/// register the callback keep the shared path.
pub fn loopback_path(entry: &CatalogEntry) -> &'static str {
    if is_google(entry) {
        "/"
    } else {
        crate::oauth_loopback::LOOPBACK_PATH
    }
}

/// Resolves the fixed identity or reports the configured refusal.
pub fn fixed_identity(
    entry: &CatalogEntry,
    configured: Option<&str>,
) -> Result<String, super::types::ConnectorError> {
    fixed_client_id(entry, configured).ok_or_else(|| {
        super::types::ConnectorError::Unsupported(
            "no client identity for this provider".to_string(),
        )
    })
}

/// Returns the installed-app client secret for a fixed-registration entry.
///
/// Google's desktop client secret is published with every installed copy and is
/// not a user credential. It is still build configuration, never committed.
pub fn fixed_client_secret(entry: &CatalogEntry, configured: Option<&str>) -> Option<String> {
    if !is_google(entry) {
        return None;
    }

    configured
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_string)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::connectors::registry;

    #[test]
    fn google_entries_take_the_configured_client_id() {
        let entry = registry::find("gmail").expect("gmail");
        assert_eq!(
            fixed_client_id(entry, Some("  client-123  ")),
            Some("client-123".to_string())
        );
    }

    #[test]
    fn other_fixed_entries_do_not() {
        let entry = registry::find("stripe").expect("stripe");
        assert_eq!(fixed_client_id(entry, Some("client-123")), None);
    }

    #[test]
    fn empty_configuration_is_absent() {
        let entry = registry::find("google_drive").expect("drive");
        assert_eq!(fixed_client_id(entry, Some("   ")), None);
        assert_eq!(fixed_client_id(entry, None), None);
    }

    #[test]
    fn a_configured_identity_resolves_and_a_missing_one_refuses() {
        let entry = registry::find("gmail").expect("gmail");
        assert_eq!(
            fixed_identity(entry, Some("client-123")).expect("configured"),
            "client-123"
        );
        assert!(matches!(
            fixed_identity(entry, None),
            Err(crate::connectors::types::ConnectorError::Unsupported(_))
        ));
    }

    #[test]
    fn google_uses_the_bare_loopback_origin() {
        assert_eq!(loopback_path(registry::find("gmail").expect("gmail")), "/");
        assert_eq!(
            loopback_path(registry::find("notion").expect("notion")),
            "/auth/callback"
        );
    }

    #[test]
    fn only_google_takes_a_configured_client_secret() {
        assert_eq!(
            fixed_client_secret(registry::find("gmail").expect("gmail"), Some(" secret ")),
            Some("secret".to_string())
        );
        assert_eq!(
            fixed_client_secret(registry::find("notion").expect("notion"), Some("secret")),
            None
        );
        assert_eq!(
            fixed_client_secret(registry::find("gmail").expect("gmail"), Some("  ")),
            None
        );
    }
}
