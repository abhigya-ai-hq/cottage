//! Build-time and provider profile configuration.
//!
//! Only the fixed-registration providers that ship a client identity, and the
//! providers whose OAuth endpoints are fixed, belong here. Values are read at
//! the call site so tests never mutate a global.

use super::auth::{ClientAuth, TokenFormat};
use super::catalog::CatalogEntry;
use super::types::{AuthKind, ConnectorError, ConnectorKind, Registration};

/// Build-configured client credentials handed to one refresh operation.
///
/// The live values come from option_env! at the call site; tests pass explicit
/// values so no global environment is mutated.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct ProfileEnv<'a> {
    /// Build-configured Google OAuth client id.
    pub google_client_id: Option<&'a str>,
    /// Build-configured Google OAuth client secret.
    pub google_client_secret: Option<&'a str>,
    /// Build-configured Microsoft OAuth client id.
    pub microsoft_client_id: Option<&'a str>,
}

impl ProfileEnv<'static> {
    /// Reads the build-configured OAuth client values.
    pub fn live() -> Self {
        Self {
            google_client_id: option_env!("COTTAGE_GOOGLE_CLIENT_ID"),
            google_client_secret: option_env!("COTTAGE_GOOGLE_CLIENT_SECRET"),
            microsoft_client_id: option_env!("COTTAGE_MICROSOFT_CLIENT_ID"),
        }
    }
}

/// OAuth provider profile shared by one or more catalog entries.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum AuthProfile {
    /// Google OAuth for Google Workspace and Google Meet.
    Google,
    /// Microsoft identity platform for OneDrive, Outlook, Teams, and Azure.
    Microsoft,
    /// Slack user-token OAuth with user-supplied app credentials.
    Slack,
    /// Zoom user OAuth with user-supplied app credentials and Basic auth.
    Zoom,
}

impl AuthProfile {
    /// Profile for a catalog provider id, when the provider has fixed OAuth.
    pub fn for_provider(provider: &str) -> Option<Self> {
        match provider {
            "gmail" | "google_drive" | "google_docs" | "google_calendar" | "google_sheets"
            | "google_meet" | "google_cloud" => Some(Self::Google),
            "onedrive" | "outlook" | "microsoft_teams" | "azure" => Some(Self::Microsoft),
            "slack" => Some(Self::Slack),
            "zoom" => Some(Self::Zoom),
            _ => None,
        }
    }

    /// Authorization endpoint.
    pub fn authorize_url(self) -> &'static str {
        match self {
            Self::Google => "https://accounts.google.com/o/oauth2/v2/auth",
            Self::Microsoft => "https://login.microsoftonline.com/common/oauth2/v2.0/authorize",
            Self::Slack => "https://slack.com/oauth/v2_user/authorize",
            Self::Zoom => "https://zoom.us/oauth/authorize",
        }
    }

    /// Token endpoint for the code exchange.
    pub fn token_url(self) -> &'static str {
        match self {
            Self::Google => "https://oauth2.googleapis.com/token",
            // Same endpoint handles exchange and refresh.
            Self::Microsoft => "https://login.microsoftonline.com/common/oauth2/v2.0/token",
            Self::Slack => "https://slack.com/api/oauth.v2.user.access",
            Self::Zoom => "https://zoom.us/oauth/token",
        }
    }

    /// Token endpoint for a refresh, which differs from the exchange on Slack.
    pub fn refresh_url(self) -> &'static str {
        match self {
            Self::Slack => "https://slack.com/api/oauth.v2.access",
            _ => self.token_url(),
        }
    }

    /// Name of the authorization scope parameter.
    pub fn scope_param(self) -> &'static str {
        match self {
            // Slack bot scopes would be `scope`; Cottage only asks for user scopes.
            Self::Slack => "user_scope",
            _ => "scope",
        }
    }

    /// Separator between scopes in the authorization URL.
    pub fn scope_separator(self) -> char {
        match self {
            Self::Slack => ',',
            _ => ' ',
        }
    }

    /// How client credentials are sent to the token endpoint.
    pub fn client_auth(self) -> ClientAuth {
        match self {
            Self::Zoom => ClientAuth::Basic,
            _ => ClientAuth::Post,
        }
    }

    /// Shape of the token response body.
    pub fn token_format(self) -> TokenFormat {
        match self {
            Self::Slack => TokenFormat::Slack,
            _ => TokenFormat::Standard,
        }
    }

    /// Extra parameters sent only on the authorization URL.
    pub fn extra_authorize_params(self) -> &'static [(&'static str, &'static str)] {
        match self {
            Self::Google => &[("access_type", "offline"), ("prompt", "consent")],
            _ => &[],
        }
    }

    /// Loopback path the provider accepts for this profile.
    pub fn loopback_path(self) -> &'static str {
        match self {
            // Google desktop clients accept the bare loopback origin.
            Self::Google => "/",
            _ => crate::oauth_loopback::LOOPBACK_PATH,
        }
    }

    /// Fixed loopback port required by the provider, when it registers one.
    pub fn fixed_port(self) -> Option<u16> {
        match self {
            Self::Slack | Self::Zoom => Some(crate::oauth_loopback::FIXED_PORT),
            _ => None,
        }
    }

    /// Whether the user supplies the OAuth app client id and secret.
    pub fn needs_app_credentials(self) -> bool {
        matches!(self, Self::Slack | Self::Zoom)
    }

    /// RFC 8707 resource indicator for one entry, when the provider binds it.
    ///
    /// Google's remote MCP servers bind a token to that server's URL. Native
    /// Google connectors and Google Cloud do not take a resource indicator.
    pub fn resource_for(self, entry: &CatalogEntry) -> Option<String> {
        if self == Self::Google
            && entry.kind == ConnectorKind::RemoteMcp
            && entry.id != "google_cloud"
        {
            entry.url.map(str::to_string)
        } else {
            None
        }
    }
}

/// Profile for one catalog entry, when it has fixed OAuth.
pub fn profile(entry: &CatalogEntry) -> Option<AuthProfile> {
    AuthProfile::for_provider(entry.id)
}

/// Whether this entry uses Google's OAuth profile.
pub fn is_google(entry: &CatalogEntry) -> bool {
    profile(entry) == Some(AuthProfile::Google)
}

/// Returns the configured public client id for a fixed-registration entry.
///
/// Google and Microsoft each have one build-configured client id; Slack and
/// Zoom take user-supplied credentials instead. An empty or whitespace-only
/// value is treated as absent, so a build without a real id still fails closed.
pub fn fixed_client_id(
    entry: &CatalogEntry,
    google_configured: Option<&str>,
    microsoft_configured: Option<&str>,
) -> Option<String> {
    let configured = match profile(entry)? {
        AuthProfile::Google => google_configured,
        AuthProfile::Microsoft => microsoft_configured,
        AuthProfile::Slack | AuthProfile::Zoom => return None,
    };
    configured
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_string)
}

/// Loopback path the provider will accept for this entry.
pub fn loopback_path(entry: &CatalogEntry) -> &'static str {
    profile(entry).map_or(
        crate::oauth_loopback::LOOPBACK_PATH,
        AuthProfile::loopback_path,
    )
}

/// Resolves the fixed identity or reports the configured refusal.
pub fn fixed_identity(
    entry: &CatalogEntry,
    google_configured: Option<&str>,
    microsoft_configured: Option<&str>,
) -> Result<String, ConnectorError> {
    fixed_client_id(entry, google_configured, microsoft_configured).ok_or_else(|| {
        ConnectorError::Unsupported("no client identity for this provider".to_string())
    })
}

/// Returns the installed-app client secret for a fixed-registration entry.
///
/// Google's desktop client secret is published with every installed copy and is
/// not a user credential. It is still build configuration, never committed.
/// Microsoft's public client sends only its client id; Slack and Zoom use
/// user-supplied credentials.
pub fn fixed_client_secret(
    entry: &CatalogEntry,
    google_configured: Option<&str>,
) -> Option<String> {
    if profile(entry) != Some(AuthProfile::Google) {
        return None;
    }
    google_configured
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_string)
}

/// Whether one catalog entry can start sign-in with the supplied build config.
///
/// Dynamic-registration entries, GitHub, and the user-credential providers are
/// always available. Fixed providers need their build-configured client id.
pub fn is_available(
    entry: &CatalogEntry,
    google_configured: Option<&str>,
    microsoft_configured: Option<&str>,
) -> bool {
    match profile(entry) {
        Some(AuthProfile::Google) => return non_empty(google_configured).is_some(),
        Some(AuthProfile::Microsoft) => return non_empty(microsoft_configured).is_some(),
        Some(AuthProfile::Slack | AuthProfile::Zoom) => return true,
        None => {}
    }
    match (entry.kind, entry.auth, entry.registration) {
        (ConnectorKind::Native, AuthKind::ApiKey, _) => true,
        (ConnectorKind::RemoteMcp, AuthKind::McpDcr, Registration::Dynamic) => true,
        _ => false,
    }
}

fn non_empty(value: Option<&str>) -> Option<&str> {
    value.map(str::trim).filter(|value| !value.is_empty())
}

/// Callback URL shown to users of providers that require app credentials.
pub fn setup_callback_url() -> String {
    format!(
        "http://127.0.0.1:{}{}",
        crate::oauth_loopback::FIXED_PORT,
        crate::oauth_loopback::LOOPBACK_PATH
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::connectors::registry;

    #[test]
    fn google_entries_take_the_configured_client_id() {
        let entry = registry::find("gmail").expect("gmail");
        assert_eq!(
            fixed_client_id(entry, Some("  client-123  "), None),
            Some("client-123".to_string())
        );
        assert_eq!(fixed_client_id(entry, None, Some("microsoft-123")), None);
    }

    #[test]
    fn microsoft_entries_take_the_microsoft_client_id() {
        let entry = registry::find("outlook").expect("outlook");
        assert_eq!(
            fixed_client_id(entry, None, Some("  microsoft-123  ")),
            Some("microsoft-123".to_string())
        );
        assert_eq!(fixed_client_id(entry, Some("google-123"), None), None);
    }

    #[test]
    fn user_credential_entries_do_not_take_build_configuration() {
        for id in ["slack", "zoom"] {
            let entry = registry::find(id).expect(id);
            assert_eq!(
                fixed_client_id(entry, Some("google"), Some("microsoft")),
                None
            );
            assert_eq!(fixed_client_secret(entry, Some("secret")), None);
        }
    }

    #[test]
    fn other_fixed_entries_do_not() {
        let entry = registry::find("stripe").expect("stripe");
        assert_eq!(
            fixed_client_id(entry, Some("client-123"), Some("microsoft-123")),
            None
        );
    }

    #[test]
    fn empty_configuration_is_absent() {
        let entry = registry::find("google_drive").expect("drive");
        assert_eq!(fixed_client_id(entry, Some("   "), None), None);
        assert_eq!(fixed_client_id(entry, None, None), None);
        let microsoft = registry::find("onedrive").expect("onedrive");
        assert_eq!(
            fixed_client_id(microsoft, Some("google"), Some("   ")),
            None
        );
    }

    #[test]
    fn a_configured_identity_resolves_and_a_missing_one_refuses() {
        let entry = registry::find("gmail").expect("gmail");
        assert_eq!(
            fixed_identity(entry, Some("client-123"), None).expect("configured"),
            "client-123"
        );
        assert!(matches!(
            fixed_identity(entry, None, Some("microsoft-123")),
            Err(ConnectorError::Unsupported(_))
        ));
        let microsoft = registry::find("azure").expect("azure");
        assert_eq!(
            fixed_identity(microsoft, Some("google-123"), Some("microsoft-123"))
                .expect("configured"),
            "microsoft-123"
        );
    }

    #[test]
    fn google_uses_the_bare_loopback_origin() {
        assert_eq!(loopback_path(registry::find("gmail").expect("gmail")), "/");
        assert_eq!(
            loopback_path(registry::find("google_meet").expect("meet")),
            "/"
        );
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
            fixed_client_secret(registry::find("outlook").expect("outlook"), Some("secret")),
            None
        );
        assert_eq!(
            fixed_client_secret(registry::find("gmail").expect("gmail"), Some("  ")),
            None
        );
    }

    #[test]
    fn profiles_publish_their_exact_oauth_surface() {
        let google = AuthProfile::Google;
        assert_eq!(
            google.authorize_url(),
            "https://accounts.google.com/o/oauth2/v2/auth"
        );
        assert_eq!(google.token_url(), "https://oauth2.googleapis.com/token");
        assert_eq!(google.scope_param(), "scope");
        assert_eq!(google.scope_separator(), ' ');
        assert_eq!(google.client_auth(), ClientAuth::Post);
        assert_eq!(google.token_format(), TokenFormat::Standard);
        assert_eq!(
            google.extra_authorize_params(),
            &[("access_type", "offline"), ("prompt", "consent")]
        );
        assert_eq!(google.fixed_port(), None);

        let microsoft = AuthProfile::Microsoft;
        assert_eq!(
            microsoft.authorize_url(),
            "https://login.microsoftonline.com/common/oauth2/v2.0/authorize"
        );
        assert_eq!(
            microsoft.token_url(),
            "https://login.microsoftonline.com/common/oauth2/v2.0/token"
        );
        assert_eq!(microsoft.scope_param(), "scope");
        assert_eq!(microsoft.scope_separator(), ' ');
        assert_eq!(microsoft.client_auth(), ClientAuth::Post);
        assert_eq!(microsoft.token_format(), TokenFormat::Standard);
        assert_eq!(microsoft.extra_authorize_params(), &[]);
        assert_eq!(microsoft.fixed_port(), None);

        let slack = AuthProfile::Slack;
        assert_eq!(
            slack.authorize_url(),
            "https://slack.com/oauth/v2_user/authorize"
        );
        assert_eq!(
            slack.token_url(),
            "https://slack.com/api/oauth.v2.user.access"
        );
        assert_eq!(slack.refresh_url(), "https://slack.com/api/oauth.v2.access");
        assert_eq!(slack.scope_param(), "user_scope");
        assert_eq!(slack.scope_separator(), ',');
        assert_eq!(slack.client_auth(), ClientAuth::Post);
        assert_eq!(slack.token_format(), TokenFormat::Slack);
        assert_eq!(slack.fixed_port(), Some(53682));
        assert_eq!(slack.loopback_path(), "/auth/callback");
        assert!(slack.needs_app_credentials());

        let zoom = AuthProfile::Zoom;
        assert_eq!(zoom.authorize_url(), "https://zoom.us/oauth/authorize");
        assert_eq!(zoom.token_url(), "https://zoom.us/oauth/token");
        assert_eq!(zoom.refresh_url(), "https://zoom.us/oauth/token");
        assert_eq!(zoom.scope_param(), "scope");
        assert_eq!(zoom.scope_separator(), ' ');
        assert_eq!(zoom.client_auth(), ClientAuth::Basic);
        assert_eq!(zoom.token_format(), TokenFormat::Standard);
        assert_eq!(zoom.fixed_port(), Some(53682));
        assert_eq!(zoom.loopback_path(), "/auth/callback");
        assert!(zoom.needs_app_credentials());
    }

    #[test]
    fn profiles_cover_expected_providers() {
        for id in [
            "gmail",
            "google_drive",
            "google_docs",
            "google_calendar",
            "google_sheets",
            "google_meet",
            "google_cloud",
        ] {
            assert_eq!(
                profile(registry::find(id).expect(id)),
                Some(AuthProfile::Google),
                "{id}"
            );
        }
        for id in ["onedrive", "outlook", "microsoft_teams", "azure"] {
            assert_eq!(
                profile(registry::find(id).expect(id)),
                Some(AuthProfile::Microsoft),
                "{id}"
            );
        }
        assert_eq!(
            profile(registry::find("slack").expect("slack")),
            Some(AuthProfile::Slack)
        );
        assert_eq!(
            profile(registry::find("zoom").expect("zoom")),
            Some(AuthProfile::Zoom)
        );
        assert_eq!(profile(registry::find("notion").expect("notion")), None);
        assert_eq!(profile(registry::find("loom").expect("loom")), None);
    }

    #[test]
    fn resource_is_only_for_google_remote_mcp() {
        let gmail = registry::find("gmail").expect("gmail");
        assert_eq!(
            AuthProfile::Google.resource_for(gmail).as_deref(),
            Some("https://gmailmcp.googleapis.com/mcp/v1self")
        );
        assert_eq!(
            AuthProfile::Google.resource_for(registry::find("google_meet").expect("meet")),
            None
        );
        assert_eq!(
            AuthProfile::Google.resource_for(registry::find("google_cloud").expect("cloud")),
            None
        );
        assert_eq!(
            AuthProfile::Microsoft.resource_for(registry::find("outlook").expect("outlook")),
            None
        );
        assert_eq!(
            AuthProfile::Slack.resource_for(registry::find("slack").expect("slack")),
            None
        );
    }

    #[test]
    fn availability_reflects_build_configuration() {
        assert!(is_available(
            registry::find("gmail").expect("gmail"),
            Some("google-id"),
            None
        ));
        assert!(!is_available(
            registry::find("gmail").expect("gmail"),
            None,
            Some("microsoft-id")
        ));
        assert!(!is_available(
            registry::find("gmail").expect("gmail"),
            Some("   "),
            Some("microsoft-id")
        ));

        assert!(is_available(
            registry::find("outlook").expect("outlook"),
            None,
            Some("microsoft-id")
        ));
        assert!(!is_available(
            registry::find("azure").expect("azure"),
            Some("google-id"),
            None
        ));

        assert!(is_available(
            registry::find("slack").expect("slack"),
            None,
            None
        ));
        assert!(is_available(
            registry::find("zoom").expect("zoom"),
            None,
            None
        ));
        assert!(is_available(
            registry::find("github").expect("github"),
            None,
            None
        ));
        assert!(is_available(
            registry::find("notion").expect("notion"),
            None,
            None
        ));
        assert!(is_available(
            registry::find("loom").expect("loom"),
            None,
            None
        ));

        for id in ["airtable", "monday", "stripe", "cloudflare", "supabase"] {
            assert!(
                !is_available(
                    registry::find(id).expect(id),
                    Some("google"),
                    Some("microsoft")
                ),
                "{id}"
            );
        }
    }

    #[test]
    fn setup_callback_points_at_the_fixed_port() {
        assert_eq!(setup_callback_url(), "http://127.0.0.1:53682/auth/callback");
    }
}
