//! Static connector catalog.
//!
//! Provenance: the seed list comes from Maple `v3.4.10`
//! `apps/maple-agent/crates/maple-agent/src/agent/mcp/catalog.json` (MIT).
//! Cottage extends that seed list with its own connectors, including Google
//! Calendar, Google Sheets, OneDrive, Outlook, Slack, Microsoft Teams, Zoom,
//! Google Meet, Loom, Google Cloud, Azure, Privacy.com, PayPal, Vana, and Home
//! Assistant. Vana and Home Assistant are address entries: they take a
//! user-supplied address instead of a hosted endpoint, so they carry no URL and
//! no OAuth registration. No endpoint here is a Maple host.
//!
//! The originally shipped remote endpoints were probed on 2026-12-09. Those
//! endpoints answered and resolved discovery metadata; entries that declare
//! fixed registration report `REVIEW (client id)` when this build ships no
//! client id for them. The entries added after that probe (Google Calendar,
//! Google Sheets, OneDrive, Outlook, Slack, Microsoft Teams, Zoom, Google Meet,
//! Loom, Google Cloud, and Azure) have not been probed live yet, so their
//! discovery is still unverified until the ignored test
//! `network_probe::probe_remote_endpoints` is rerun. A failed resolve is always
//! `REVIEW`, never a delete: `std` does not report a missing name as `NotFound`
//! on every platform.

use super::types::{AuthKind, ConnectorKind, Registration};

/// Grouping used by the connector picker.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum Category {
    /// Notes, tasks, files, and personal finance.
    Productivity,
    /// Mail, messaging, meetings, and recordings.
    Communication,
    /// Team planning and issue tracking.
    Teams,
    /// Commerce, payments, and site hosting.
    Business,
    /// Source control and infrastructure.
    Developer,
}

/// One connector the client can offer.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct CatalogEntry {
    /// Stable lowercase snake_case identifier.
    pub id: &'static str,
    /// Display name.
    pub name: &'static str,
    /// Grouping in the connector picker.
    pub category: Category,
    /// How the client reaches the connector.
    pub kind: ConnectorKind,
    /// Credential mechanism used to connect.
    pub auth: AuthKind,
    /// Remote endpoint, or `None` for address connectors.
    pub url: Option<&'static str>,
    /// Client registration strategy for the endpoint.
    pub registration: Registration,
    /// OAuth scopes requested when the entry signs in.
    pub scopes: &'static [&'static str],
    /// One factual sentence describing the app.
    pub summary: &'static str,
}

static ENTRIES: &[CatalogEntry] = &[
    // Native connectors come first. Each one carries its own action list, while
    // a remote entry publishes tools through MCP.
    CatalogEntry {
        id: "github",
        name: "GitHub",
        category: Category::Developer,
        kind: ConnectorKind::Native,
        auth: AuthKind::ApiKey,
        url: None,
        registration: Registration::NotApplicable,
        summary: "Repositories, issues, and code search.",
        scopes: &[],
    },
    CatalogEntry {
        id: "notion",
        name: "Notion",
        category: Category::Productivity,
        kind: ConnectorKind::RemoteMcp,
        auth: AuthKind::McpDcr,
        url: Some("https://mcp.notion.com/mcp"),
        registration: Registration::Dynamic,
        summary: "Workspace pages, databases, and search.",
        scopes: &[],
    },
    CatalogEntry {
        id: "todoist",
        name: "Todoist",
        category: Category::Productivity,
        kind: ConnectorKind::RemoteMcp,
        auth: AuthKind::McpDcr,
        url: Some("https://ai.todoist.net/mcp"),
        registration: Registration::Dynamic,
        summary: "Tasks, projects, and due dates.",
        scopes: &[],
    },
    CatalogEntry {
        id: "dropbox",
        name: "Dropbox",
        category: Category::Productivity,
        kind: ConnectorKind::RemoteMcp,
        auth: AuthKind::McpDcr,
        url: Some("https://mcp.dropbox.com/mcp"),
        registration: Registration::Dynamic,
        summary: "Files and folders in a Dropbox account.",
        scopes: &[],
    },
    CatalogEntry {
        id: "airtable",
        name: "Airtable",
        category: Category::Productivity,
        kind: ConnectorKind::RemoteMcp,
        auth: AuthKind::McpDcr,
        url: Some("https://mcp.airtable.com/mcp"),
        registration: Registration::Fixed,
        summary: "Bases, tables, and records.",
        scopes: &[],
    },
    CatalogEntry {
        id: "evernote",
        name: "Evernote",
        category: Category::Productivity,
        kind: ConnectorKind::RemoteMcp,
        auth: AuthKind::McpDcr,
        url: Some("https://mcp.evernote.com/mcp"),
        registration: Registration::Dynamic,
        summary: "Notes and notebooks.",
        scopes: &[],
    },
    CatalogEntry {
        id: "miro",
        name: "Miro",
        category: Category::Productivity,
        kind: ConnectorKind::RemoteMcp,
        auth: AuthKind::McpDcr,
        url: Some("https://mcp.miro.com"),
        registration: Registration::Dynamic,
        summary: "Boards, frames, and sticky notes.",
        scopes: &[],
    },
    CatalogEntry {
        id: "zapier",
        name: "Zapier",
        category: Category::Productivity,
        kind: ConnectorKind::RemoteMcp,
        auth: AuthKind::McpDcr,
        url: Some("https://mcp.zapier.com/api/v1/connect"),
        registration: Registration::Dynamic,
        summary: "Zaps and connected app actions.",
        scopes: &[],
    },
    CatalogEntry {
        id: "privacy",
        name: "Privacy.com",
        category: Category::Productivity,
        kind: ConnectorKind::RemoteMcp,
        auth: AuthKind::McpDcr,
        url: Some("https://mcp.privacy.com"),
        registration: Registration::Dynamic,
        summary: "Virtual cards and card transactions.",
        scopes: &[],
    },
    CatalogEntry {
        id: "ynab",
        name: "YNAB",
        category: Category::Productivity,
        kind: ConnectorKind::RemoteMcp,
        auth: AuthKind::McpDcr,
        url: Some("https://api.ynab.com/mcp"),
        registration: Registration::Dynamic,
        summary: "Budgets, accounts, and transactions.",
        scopes: &[],
    },
    CatalogEntry {
        id: "google_drive",
        name: "Google Drive",
        category: Category::Productivity,
        kind: ConnectorKind::RemoteMcp,
        auth: AuthKind::OAuth2,
        url: Some("https://drivemcp.googleapis.com/mcp/v1self"),
        registration: Registration::Fixed,
        scopes: &[
            "https://www.googleapis.com/auth/drive.readonly",
            "https://www.googleapis.com/auth/drive.file",
        ],
        summary: "Files, folders, and shared drives.",
    },
    CatalogEntry {
        id: "google_docs",
        name: "Google Docs",
        category: Category::Productivity,
        kind: ConnectorKind::RemoteMcp,
        auth: AuthKind::OAuth2,
        url: Some("https://docsmcp.googleapis.com/mcp/v1self"),
        registration: Registration::Fixed,
        scopes: &[
            "https://www.googleapis.com/auth/documents",
            "https://www.googleapis.com/auth/drive.readonly",
            "https://www.googleapis.com/auth/drive.file",
        ],
        summary: "Document content and edits.",
    },
    CatalogEntry {
        id: "google_calendar",
        name: "Google Calendar",
        category: Category::Productivity,
        kind: ConnectorKind::RemoteMcp,
        auth: AuthKind::OAuth2,
        url: Some("https://calendarmcp.googleapis.com/mcp/v1self"),
        registration: Registration::Fixed,
        scopes: &[
            "https://www.googleapis.com/auth/calendar.calendarlist.readonly",
            "https://www.googleapis.com/auth/calendar.events.freebusy",
            "https://www.googleapis.com/auth/calendar.events.readonly",
            "https://www.googleapis.com/auth/calendar.events",
        ],
        summary: "Calendar events, calendars, and availability.",
    },
    CatalogEntry {
        id: "google_sheets",
        name: "Google Sheets",
        category: Category::Productivity,
        kind: ConnectorKind::RemoteMcp,
        auth: AuthKind::OAuth2,
        url: Some("https://sheetsmcp.googleapis.com/mcp/v1self"),
        registration: Registration::Fixed,
        scopes: &[
            "https://www.googleapis.com/auth/drive.readonly",
            "https://www.googleapis.com/auth/drive.file",
            "https://www.googleapis.com/auth/spreadsheets.readonly",
            "https://www.googleapis.com/auth/spreadsheets",
        ],
        summary: "Spreadsheets, values, and formulas.",
    },
    CatalogEntry {
        id: "onedrive",
        name: "OneDrive",
        category: Category::Productivity,
        kind: ConnectorKind::Native,
        auth: AuthKind::OAuth2,
        url: None,
        registration: Registration::NotApplicable,
        scopes: &["User.Read", "Files.ReadWrite", "offline_access"],
        summary: "Files and folders in OneDrive.",
    },
    CatalogEntry {
        id: "gmail",
        name: "Gmail",
        category: Category::Communication,
        kind: ConnectorKind::RemoteMcp,
        auth: AuthKind::OAuth2,
        url: Some("https://gmailmcp.googleapis.com/mcp/v1self"),
        registration: Registration::Fixed,
        scopes: &["https://www.googleapis.com/auth/gmail.modify"],
        summary: "Mail search, threads, and drafts.",
    },
    CatalogEntry {
        id: "outlook",
        name: "Outlook",
        category: Category::Communication,
        kind: ConnectorKind::Native,
        auth: AuthKind::OAuth2,
        url: None,
        registration: Registration::NotApplicable,
        scopes: &[
            "User.Read",
            "Mail.ReadWrite",
            "Mail.Send",
            "Calendars.ReadWrite",
            "offline_access",
        ],
        summary: "Mail and calendar in Outlook.",
    },
    CatalogEntry {
        id: "slack",
        name: "Slack",
        category: Category::Communication,
        kind: ConnectorKind::RemoteMcp,
        auth: AuthKind::OAuth2,
        url: Some("https://mcp.slack.com/mcp"),
        registration: Registration::Fixed,
        scopes: &[
            "search:read.public",
            "search:read.private",
            "search:read.mpim",
            "search:read.im",
            "search:read.users",
            "search:read.files",
            "files:read",
            "emoji:read",
            "chat:write",
            "channels:history",
            "groups:history",
            "mpim:history",
            "im:history",
            "channels:read",
            "groups:read",
            "im:read",
            "mpim:read",
            "channels:write",
            "groups:write",
            "im:write",
            "mpim:write",
            "reactions:read",
            "reactions:write",
            "pins:read",
            "pins:write",
            "canvases:read",
            "canvases:write",
            "users:read",
            "users:read.email",
            "lists:read",
            "lists:write",
            "todos:read",
            "todos:write",
            "files:write",
        ],
        summary: "Messages, channels, and search in Slack.",
    },
    CatalogEntry {
        id: "microsoft_teams",
        name: "Microsoft Teams",
        category: Category::Communication,
        kind: ConnectorKind::Native,
        auth: AuthKind::OAuth2,
        url: None,
        registration: Registration::NotApplicable,
        scopes: &[
            "User.Read",
            "Team.ReadBasic.All",
            "Channel.ReadBasic.All",
            "ChannelMessage.Read.All",
            "ChannelMessage.Send",
            "Chat.ReadWrite",
            "offline_access",
        ],
        summary: "Teams, channels, chats, and messages.",
    },
    CatalogEntry {
        id: "zoom",
        name: "Zoom",
        category: Category::Communication,
        kind: ConnectorKind::RemoteMcp,
        auth: AuthKind::OAuth2,
        url: Some("https://mcp.zoom.us/mcp/zoom/streamable"),
        registration: Registration::Fixed,
        scopes: &[
            "cloud_recording:read:list_user_recordings",
            "cloud_recording:read:content",
            "meeting:write:meeting",
            "meeting:update:meeting",
            "meeting:delete:meeting",
            "meeting:update:in_meeting_controls",
            "meeting:read:search",
            "meeting:read:assets",
            "docs:write:import",
            "docs:read:export",
            "docs:read:list_file_collaborators",
            "docs:write:collaborator",
            "docs:update:collaborator",
            "docs:delete:collaborator",
            "my_notes:read:content",
            "hub:read:content",
            "hub:write:content",
            "agentic_search:read:search",
            "agentic_search:read:ask",
            "workflow:read:definition",
            "workflow:read:list_definitions",
            "workflow:write:definition",
            "team_chat:write:user_channel",
            "team_chat:read:list_user_messages",
            "team_chat:read:channel",
            "team_chat:read:list_user_channels",
            "team_chat:update:user_channel",
            "team_chat:read:list_contacts",
            "team_chat:update:user_message",
            "team_chat:write:user_message",
            "team_chat:update:channel_member_role",
            "team_chat:read:list_members",
            "team_chat:read:list_user_files",
            "team_chat:read:list_user_sessions",
            "team_chat:write:members",
            "team_chat:write:contact_information",
        ],
        summary: "Meetings, recordings, chat, and docs in Zoom.",
    },
    CatalogEntry {
        id: "google_meet",
        name: "Google Meet",
        category: Category::Communication,
        kind: ConnectorKind::Native,
        auth: AuthKind::OAuth2,
        url: None,
        registration: Registration::NotApplicable,
        scopes: &[
            "openid",
            "email",
            "profile",
            "https://www.googleapis.com/auth/meetings.space.created",
            "https://www.googleapis.com/auth/meetings.space.readonly",
            "https://www.googleapis.com/auth/meetings.space.settings",
        ],
        summary: "Meet spaces, recordings, transcripts, and participants.",
    },
    CatalogEntry {
        id: "loom",
        name: "Loom",
        category: Category::Communication,
        kind: ConnectorKind::RemoteMcp,
        auth: AuthKind::McpDcr,
        url: Some("https://mcp.atlassian.com/v2/mcp?tools=all"),
        registration: Registration::Dynamic,
        scopes: &[],
        summary: "Loom videos, transcripts, and sharing.",
    },
    CatalogEntry {
        id: "atlassian",
        name: "Atlassian",
        category: Category::Teams,
        kind: ConnectorKind::RemoteMcp,
        auth: AuthKind::McpDcr,
        url: Some("https://mcp.atlassian.com/v2/mcp"),
        registration: Registration::Dynamic,
        summary: "Jira issues and Confluence pages.",
        scopes: &[],
    },
    CatalogEntry {
        id: "monday",
        name: "Monday",
        category: Category::Teams,
        kind: ConnectorKind::RemoteMcp,
        auth: AuthKind::McpDcr,
        url: Some("https://mcp.monday.com/mcp"),
        registration: Registration::Fixed,
        summary: "Boards, items, and columns.",
        scopes: &[],
    },
    CatalogEntry {
        id: "clickup",
        name: "ClickUp",
        category: Category::Teams,
        kind: ConnectorKind::RemoteMcp,
        auth: AuthKind::McpDcr,
        url: Some("https://mcp.clickup.com/mcp"),
        registration: Registration::Dynamic,
        summary: "Tasks, lists, and workspaces.",
        scopes: &[],
    },
    CatalogEntry {
        id: "stripe",
        name: "Stripe",
        category: Category::Business,
        kind: ConnectorKind::RemoteMcp,
        auth: AuthKind::McpDcr,
        url: Some("https://mcp.stripe.com"),
        registration: Registration::Fixed,
        summary: "Payments, customers, and invoices.",
        scopes: &[],
    },
    CatalogEntry {
        id: "paypal",
        name: "PayPal",
        category: Category::Business,
        kind: ConnectorKind::RemoteMcp,
        auth: AuthKind::McpDcr,
        url: Some("https://mcp.paypal.com/mcp"),
        registration: Registration::Dynamic,
        summary: "Transactions and payment links.",
        scopes: &[],
    },
    CatalogEntry {
        id: "square",
        name: "Square",
        category: Category::Business,
        kind: ConnectorKind::RemoteMcp,
        auth: AuthKind::McpDcr,
        url: Some("https://mcp.squareup.com/mcp"),
        registration: Registration::Dynamic,
        summary: "Catalog items, orders, and payments.",
        scopes: &[],
    },
    CatalogEntry {
        id: "intercom",
        name: "Intercom",
        category: Category::Business,
        kind: ConnectorKind::RemoteMcp,
        auth: AuthKind::McpDcr,
        url: Some("https://mcp.intercom.com/mcp"),
        registration: Registration::Dynamic,
        summary: "Customer conversations and contacts.",
        scopes: &[],
    },
    CatalogEntry {
        id: "wix",
        name: "Wix",
        category: Category::Business,
        kind: ConnectorKind::RemoteMcp,
        auth: AuthKind::McpDcr,
        url: Some("https://mcp.wix.com/mcp"),
        registration: Registration::Dynamic,
        summary: "Site content and store orders.",
        scopes: &[],
    },
    CatalogEntry {
        id: "wordpress",
        name: "WordPress",
        category: Category::Business,
        kind: ConnectorKind::RemoteMcp,
        auth: AuthKind::McpDcr,
        url: Some("https://public-api.wordpress.com/wpcom/v2/mcp/v1"),
        registration: Registration::Dynamic,
        summary: "Posts, pages, and site settings.",
        scopes: &[],
    },
    CatalogEntry {
        id: "gitlab",
        name: "GitLab",
        category: Category::Developer,
        kind: ConnectorKind::RemoteMcp,
        auth: AuthKind::McpDcr,
        url: Some("https://gitlab.com/api/v4/mcp"),
        registration: Registration::Dynamic,
        summary: "Projects, merge requests, and pipelines.",
        scopes: &[],
    },
    CatalogEntry {
        id: "vercel",
        name: "Vercel",
        category: Category::Developer,
        kind: ConnectorKind::RemoteMcp,
        auth: AuthKind::McpDcr,
        url: Some("https://mcp.vercel.com"),
        registration: Registration::Dynamic,
        summary: "Projects, deployments, and logs.",
        scopes: &[],
    },
    CatalogEntry {
        id: "cloudflare",
        name: "Cloudflare",
        category: Category::Developer,
        kind: ConnectorKind::RemoteMcp,
        auth: AuthKind::McpDcr,
        url: Some("https://mcp.cloudflare.com/mcp"),
        registration: Registration::Fixed,
        summary: "Zones, DNS records, and workers.",
        scopes: &[],
    },
    CatalogEntry {
        id: "supabase",
        name: "Supabase",
        category: Category::Developer,
        kind: ConnectorKind::RemoteMcp,
        auth: AuthKind::McpDcr,
        url: Some("https://mcp.supabase.com/mcp"),
        registration: Registration::Fixed,
        summary: "Projects, tables, and SQL queries.",
        scopes: &[],
    },
    CatalogEntry {
        id: "linear",
        name: "Linear",
        category: Category::Developer,
        kind: ConnectorKind::RemoteMcp,
        auth: AuthKind::McpDcr,
        url: Some("https://mcp.linear.app/mcp"),
        registration: Registration::Dynamic,
        summary: "Issues, projects, and cycles.",
        scopes: &[],
    },
    CatalogEntry {
        id: "google_cloud",
        name: "Google Cloud",
        category: Category::Developer,
        kind: ConnectorKind::RemoteMcp,
        auth: AuthKind::OAuth2,
        url: Some("https://bigquery.googleapis.com/mcp"),
        registration: Registration::Fixed,
        scopes: &["https://www.googleapis.com/auth/cloud-platform"],
        summary: "BigQuery, Compute, GKE, Run, Logging, and Monitoring.",
    },
    CatalogEntry {
        id: "azure",
        name: "Azure",
        category: Category::Developer,
        kind: ConnectorKind::Native,
        auth: AuthKind::OAuth2,
        url: None,
        registration: Registration::NotApplicable,
        scopes: &[
            "https://management.azure.com/user_impersonation",
            "offline_access",
        ],
        summary: "Subscriptions, resource groups, and resources in Azure.",
    },
    CatalogEntry {
        id: "sentry",
        name: "Sentry",
        category: Category::Developer,
        kind: ConnectorKind::RemoteMcp,
        auth: AuthKind::McpDcr,
        url: Some("https://mcp.sentry.dev/mcp"),
        registration: Registration::Dynamic,
        summary: "Issues, events, and release health.",
        scopes: &[],
    },
    CatalogEntry {
        id: "vana",
        name: "Vana",
        category: Category::Productivity,
        kind: ConnectorKind::Address,
        auth: AuthKind::None,
        url: None,
        registration: Registration::NotApplicable,
        summary: "Personal data network reached at a user-supplied address.",
        scopes: &[],
    },
    CatalogEntry {
        id: "home_assistant",
        name: "Home Assistant",
        category: Category::Productivity,
        kind: ConnectorKind::Address,
        auth: AuthKind::None,
        url: None,
        registration: Registration::NotApplicable,
        summary: "Home devices reached at a user-supplied address.",
        scopes: &[],
    },
];

/// Returns the full catalog in display order.
pub fn entries() -> &'static [CatalogEntry] {
    ENTRIES
}

#[cfg(test)]
mod tests {
    use super::*;

    fn entry(id: &str) -> &'static CatalogEntry {
        entries()
            .iter()
            .find(|entry| entry.id == id)
            .unwrap_or_else(|| panic!("missing catalog entry `{id}`"))
    }

    #[test]
    fn has_exactly_41_entries() {
        assert_eq!(entries().len(), 41);
    }

    #[test]
    fn ids_are_unique() {
        let mut seen = std::collections::BTreeSet::new();
        for entry in entries() {
            assert!(seen.insert(entry.id), "duplicate id `{}`", entry.id);
        }
    }

    #[test]
    fn ids_are_lowercase_snake_case() {
        for entry in entries() {
            let id = entry.id;
            assert!(!id.is_empty(), "empty id");
            assert!(
                id.chars().all(|character| character.is_ascii_lowercase()
                    || character.is_ascii_digit()
                    || character == '_'),
                "id `{id}` is not lowercase snake_case"
            );
            assert!(!id.starts_with('_'), "id `{id}` starts with `_`");
            assert!(!id.ends_with('_'), "id `{id}` ends with `_`");
            assert!(!id.contains("__"), "id `{id}` has an empty segment");
        }
    }

    #[test]
    fn remote_entries_have_https_urls() {
        for entry in entries() {
            if entry.kind != ConnectorKind::RemoteMcp {
                continue;
            }
            let url = entry
                .url
                .unwrap_or_else(|| panic!("`{}` has no url", entry.id));
            assert!(
                url.starts_with("https://"),
                "`{}` url is not https: {url}",
                entry.id
            );
        }
    }

    #[test]
    fn remote_entries_use_only_dynamic_or_fixed_registration() {
        for entry in entries() {
            if entry.kind != ConnectorKind::RemoteMcp {
                continue;
            }
            assert!(
                matches!(
                    entry.registration,
                    Registration::Dynamic | Registration::Fixed
                ),
                "`{}` has registration {:?}",
                entry.id,
                entry.registration
            );
        }
    }

    #[test]
    fn the_fixed_registration_entries_are_the_known_thirteen() {
        let mut fixed: Vec<&str> = entries()
            .iter()
            .filter(|entry| entry.registration == Registration::Fixed)
            .map(|entry| entry.id)
            .collect();
        fixed.sort_unstable();

        assert_eq!(
            fixed,
            vec![
                "airtable",
                "cloudflare",
                "gmail",
                "google_calendar",
                "google_cloud",
                "google_docs",
                "google_drive",
                "google_sheets",
                "monday",
                "slack",
                "stripe",
                "supabase",
                "zoom",
            ]
        );
    }

    #[test]
    fn the_google_remote_entries_are_fixed_oauth_self_mode() {
        for id in [
            "gmail",
            "google_drive",
            "google_docs",
            "google_calendar",
            "google_sheets",
        ] {
            let entry = entries().iter().find(|entry| entry.id == id).expect(id);
            let expected = if id == "gmail" {
                Category::Communication
            } else {
                Category::Productivity
            };
            assert_eq!(entry.category, expected, "{id}");
            assert_eq!(entry.kind, ConnectorKind::RemoteMcp, "{id}");
            assert_eq!(entry.auth, AuthKind::OAuth2, "{id}");
            assert_eq!(entry.registration, Registration::Fixed, "{id}");
            let url = entry.url.expect("url");
            assert!(url.starts_with("https://"), "{id}");
            assert!(url.ends_with("/mcp/v1self"), "{id}");
            assert!(!entry.scopes.is_empty(), "{id}");
            assert!(
                entry
                    .scopes
                    .iter()
                    .all(|scope| scope.starts_with("https://")),
                "{id}"
            );
        }
    }

    #[test]
    fn communication_entries_cover_mail_chat_meetings_and_recording() {
        let mut communication: Vec<&str> = entries()
            .iter()
            .filter(|entry| entry.category == Category::Communication)
            .map(|entry| entry.id)
            .collect();
        communication.sort_unstable();
        assert_eq!(
            communication,
            vec![
                "gmail",
                "google_meet",
                "loom",
                "microsoft_teams",
                "outlook",
                "slack",
                "zoom",
            ]
        );
        let gmail = entries()
            .iter()
            .find(|entry| entry.id == "gmail")
            .expect("gmail");
        assert_eq!(gmail.category, Category::Communication);
    }

    #[test]
    fn native_oauth_entries_are_exposed() {
        for (id, category) in [
            ("onedrive", Category::Productivity),
            ("outlook", Category::Communication),
            ("microsoft_teams", Category::Communication),
            ("google_meet", Category::Communication),
            ("azure", Category::Developer),
        ] {
            let entry = entries().iter().find(|entry| entry.id == id).expect(id);
            assert_eq!(entry.kind, ConnectorKind::Native, "{id}");
            assert_eq!(entry.auth, AuthKind::OAuth2, "{id}");
            assert_eq!(entry.category, category, "{id}");
            assert_eq!(entry.registration, Registration::NotApplicable, "{id}");
            assert_eq!(entry.url, None, "{id}");
            assert!(!entry.scopes.is_empty(), "{id}");
        }
    }

    #[test]
    fn special_mcp_entries_match_their_registration_shape() {
        let loom = entries()
            .iter()
            .find(|entry| entry.id == "loom")
            .expect("loom");
        assert_eq!(loom.kind, ConnectorKind::RemoteMcp);
        assert_eq!(loom.auth, AuthKind::McpDcr);
        assert_eq!(loom.registration, Registration::Dynamic);
        assert_eq!(loom.url, Some("https://mcp.atlassian.com/v2/mcp?tools=all"));
        assert!(loom.scopes.is_empty());

        let google_cloud = entries()
            .iter()
            .find(|entry| entry.id == "google_cloud")
            .expect("google_cloud");
        assert_eq!(google_cloud.category, Category::Developer);
        assert_eq!(google_cloud.kind, ConnectorKind::RemoteMcp);
        assert_eq!(google_cloud.auth, AuthKind::OAuth2);
        assert_eq!(google_cloud.registration, Registration::Fixed);
        assert_eq!(
            google_cloud.url,
            Some("https://bigquery.googleapis.com/mcp")
        );
        assert_eq!(
            google_cloud.scopes,
            &["https://www.googleapis.com/auth/cloud-platform"]
        );
    }

    #[test]
    fn address_entries_have_no_url_and_no_auth() {
        let mut address_entries = 0;
        for entry in entries() {
            if entry.kind != ConnectorKind::Address {
                continue;
            }
            address_entries += 1;
            assert_eq!(entry.url, None, "`{}` has a url", entry.id);
            assert_eq!(entry.auth, AuthKind::None, "`{}` has auth", entry.id);
            assert_eq!(
                entry.registration,
                Registration::NotApplicable,
                "`{}` has registration",
                entry.id
            );
        }
        assert_eq!(address_entries, 2);
    }

    #[test]
    fn category_counts_match_the_picker() {
        let count = |category: Category| {
            entries()
                .iter()
                .filter(|entry| entry.category == category)
                .count()
        };

        assert_eq!(count(Category::Productivity), 16);
        assert_eq!(count(Category::Communication), 7);
        assert_eq!(count(Category::Teams), 3);
        assert_eq!(count(Category::Business), 6);
        assert_eq!(count(Category::Developer), 9);
    }

    #[test]
    fn the_github_entry_is_native_and_takes_an_api_key() {
        let entry = entries()
            .iter()
            .find(|entry| entry.id == "github")
            .expect("github missing");

        assert_eq!(entry.kind, ConnectorKind::Native);
        assert_eq!(entry.auth, AuthKind::ApiKey);
        assert_eq!(entry.url, None);
    }

    #[test]
    fn new_and_moved_entries_match_the_exact_catalog_table() {
        assert_eq!(
            entry("google_calendar"),
            &CatalogEntry {
                id: "google_calendar",
                name: "Google Calendar",
                category: Category::Productivity,
                kind: ConnectorKind::RemoteMcp,
                auth: AuthKind::OAuth2,
                url: Some("https://calendarmcp.googleapis.com/mcp/v1self"),
                registration: Registration::Fixed,
                scopes: &[
                    "https://www.googleapis.com/auth/calendar.calendarlist.readonly",
                    "https://www.googleapis.com/auth/calendar.events.freebusy",
                    "https://www.googleapis.com/auth/calendar.events.readonly",
                    "https://www.googleapis.com/auth/calendar.events",
                ],
                summary: "Calendar events, calendars, and availability.",
            }
        );
        assert_eq!(
            entry("google_sheets"),
            &CatalogEntry {
                id: "google_sheets",
                name: "Google Sheets",
                category: Category::Productivity,
                kind: ConnectorKind::RemoteMcp,
                auth: AuthKind::OAuth2,
                url: Some("https://sheetsmcp.googleapis.com/mcp/v1self"),
                registration: Registration::Fixed,
                scopes: &[
                    "https://www.googleapis.com/auth/drive.readonly",
                    "https://www.googleapis.com/auth/drive.file",
                    "https://www.googleapis.com/auth/spreadsheets.readonly",
                    "https://www.googleapis.com/auth/spreadsheets",
                ],
                summary: "Spreadsheets, values, and formulas.",
            }
        );
        assert_eq!(
            entry("onedrive"),
            &CatalogEntry {
                id: "onedrive",
                name: "OneDrive",
                category: Category::Productivity,
                kind: ConnectorKind::Native,
                auth: AuthKind::OAuth2,
                url: None,
                registration: Registration::NotApplicable,
                scopes: &["User.Read", "Files.ReadWrite", "offline_access"],
                summary: "Files and folders in OneDrive.",
            }
        );
        assert_eq!(
            entry("gmail"),
            &CatalogEntry {
                id: "gmail",
                name: "Gmail",
                category: Category::Communication,
                kind: ConnectorKind::RemoteMcp,
                auth: AuthKind::OAuth2,
                url: Some("https://gmailmcp.googleapis.com/mcp/v1self"),
                registration: Registration::Fixed,
                scopes: &["https://www.googleapis.com/auth/gmail.modify"],
                summary: "Mail search, threads, and drafts.",
            }
        );
        assert_eq!(
            entry("outlook"),
            &CatalogEntry {
                id: "outlook",
                name: "Outlook",
                category: Category::Communication,
                kind: ConnectorKind::Native,
                auth: AuthKind::OAuth2,
                url: None,
                registration: Registration::NotApplicable,
                scopes: &[
                    "User.Read",
                    "Mail.ReadWrite",
                    "Mail.Send",
                    "Calendars.ReadWrite",
                    "offline_access",
                ],
                summary: "Mail and calendar in Outlook.",
            }
        );
        let slack = entry("slack");
        assert_eq!(slack.scopes.len(), 34);
        assert_eq!(
            slack,
            &CatalogEntry {
                id: "slack",
                name: "Slack",
                category: Category::Communication,
                kind: ConnectorKind::RemoteMcp,
                auth: AuthKind::OAuth2,
                url: Some("https://mcp.slack.com/mcp"),
                registration: Registration::Fixed,
                scopes: &[
                    "search:read.public",
                    "search:read.private",
                    "search:read.mpim",
                    "search:read.im",
                    "search:read.users",
                    "search:read.files",
                    "files:read",
                    "emoji:read",
                    "chat:write",
                    "channels:history",
                    "groups:history",
                    "mpim:history",
                    "im:history",
                    "channels:read",
                    "groups:read",
                    "im:read",
                    "mpim:read",
                    "channels:write",
                    "groups:write",
                    "im:write",
                    "mpim:write",
                    "reactions:read",
                    "reactions:write",
                    "pins:read",
                    "pins:write",
                    "canvases:read",
                    "canvases:write",
                    "users:read",
                    "users:read.email",
                    "lists:read",
                    "lists:write",
                    "todos:read",
                    "todos:write",
                    "files:write",
                ],
                summary: "Messages, channels, and search in Slack.",
            }
        );
        assert_eq!(
            entry("microsoft_teams"),
            &CatalogEntry {
                id: "microsoft_teams",
                name: "Microsoft Teams",
                category: Category::Communication,
                kind: ConnectorKind::Native,
                auth: AuthKind::OAuth2,
                url: None,
                registration: Registration::NotApplicable,
                scopes: &[
                    "User.Read",
                    "Team.ReadBasic.All",
                    "Channel.ReadBasic.All",
                    "ChannelMessage.Read.All",
                    "ChannelMessage.Send",
                    "Chat.ReadWrite",
                    "offline_access",
                ],
                summary: "Teams, channels, chats, and messages.",
            }
        );
        assert_eq!(
            entry("zoom"),
            &CatalogEntry {
                id: "zoom",
                name: "Zoom",
                category: Category::Communication,
                kind: ConnectorKind::RemoteMcp,
                auth: AuthKind::OAuth2,
                url: Some("https://mcp.zoom.us/mcp/zoom/streamable"),
                registration: Registration::Fixed,
                scopes: &[
                    "cloud_recording:read:list_user_recordings",
                    "cloud_recording:read:content",
                    "meeting:write:meeting",
                    "meeting:update:meeting",
                    "meeting:delete:meeting",
                    "meeting:update:in_meeting_controls",
                    "meeting:read:search",
                    "meeting:read:assets",
                    "docs:write:import",
                    "docs:read:export",
                    "docs:read:list_file_collaborators",
                    "docs:write:collaborator",
                    "docs:update:collaborator",
                    "docs:delete:collaborator",
                    "my_notes:read:content",
                    "hub:read:content",
                    "hub:write:content",
                    "agentic_search:read:search",
                    "agentic_search:read:ask",
                    "workflow:read:definition",
                    "workflow:read:list_definitions",
                    "workflow:write:definition",
                    "team_chat:write:user_channel",
                    "team_chat:read:list_user_messages",
                    "team_chat:read:channel",
                    "team_chat:read:list_user_channels",
                    "team_chat:update:user_channel",
                    "team_chat:read:list_contacts",
                    "team_chat:update:user_message",
                    "team_chat:write:user_message",
                    "team_chat:update:channel_member_role",
                    "team_chat:read:list_members",
                    "team_chat:read:list_user_files",
                    "team_chat:read:list_user_sessions",
                    "team_chat:write:members",
                    "team_chat:write:contact_information",
                ],
                summary: "Meetings, recordings, chat, and docs in Zoom.",
            }
        );
        assert_eq!(
            entry("google_meet"),
            &CatalogEntry {
                id: "google_meet",
                name: "Google Meet",
                category: Category::Communication,
                kind: ConnectorKind::Native,
                auth: AuthKind::OAuth2,
                url: None,
                registration: Registration::NotApplicable,
                scopes: &[
                    "openid",
                    "email",
                    "profile",
                    "https://www.googleapis.com/auth/meetings.space.created",
                    "https://www.googleapis.com/auth/meetings.space.readonly",
                    "https://www.googleapis.com/auth/meetings.space.settings",
                ],
                summary: "Meet spaces, recordings, transcripts, and participants.",
            }
        );
        assert_eq!(
            entry("loom"),
            &CatalogEntry {
                id: "loom",
                name: "Loom",
                category: Category::Communication,
                kind: ConnectorKind::RemoteMcp,
                auth: AuthKind::McpDcr,
                url: Some("https://mcp.atlassian.com/v2/mcp?tools=all"),
                registration: Registration::Dynamic,
                scopes: &[],
                summary: "Loom videos, transcripts, and sharing.",
            }
        );
        assert_eq!(
            entry("linear"),
            &CatalogEntry {
                id: "linear",
                name: "Linear",
                category: Category::Developer,
                kind: ConnectorKind::RemoteMcp,
                auth: AuthKind::McpDcr,
                url: Some("https://mcp.linear.app/mcp"),
                registration: Registration::Dynamic,
                scopes: &[],
                summary: "Issues, projects, and cycles.",
            }
        );
        assert_eq!(
            entry("google_cloud"),
            &CatalogEntry {
                id: "google_cloud",
                name: "Google Cloud",
                category: Category::Developer,
                kind: ConnectorKind::RemoteMcp,
                auth: AuthKind::OAuth2,
                url: Some("https://bigquery.googleapis.com/mcp"),
                registration: Registration::Fixed,
                scopes: &["https://www.googleapis.com/auth/cloud-platform"],
                summary: "BigQuery, Compute, GKE, Run, Logging, and Monitoring.",
            }
        );
        assert_eq!(
            entry("azure"),
            &CatalogEntry {
                id: "azure",
                name: "Azure",
                category: Category::Developer,
                kind: ConnectorKind::Native,
                auth: AuthKind::OAuth2,
                url: None,
                registration: Registration::NotApplicable,
                scopes: &[
                    "https://management.azure.com/user_impersonation",
                    "offline_access",
                ],
                summary: "Subscriptions, resource groups, and resources in Azure.",
            }
        );
    }
}

/// Live probe of the remote endpoints in this catalog.
///
/// The test is ignored by default because it needs the public internet, and it
/// asserts nothing about a provider, so an outage cannot fail CI. It follows the
/// sign-in chain in `connectors::commands`: resolve the host, request the MCP
/// endpoint, read the protected-resource metadata, then the authorization-server
/// metadata, and check that the endpoints sign-in opens are published. It prints
/// one line per entry and one summary line.
///
/// Run it from `src-tauri/` when the catalog changes:
///
/// ```text
/// cargo test --lib catalog -- --include-ignored
/// ```
///
/// The verdict is either `keep` or `REVIEW (<step>)`; the probe never says to
/// delete an entry. `keep` means every step answered, the issuer and endpoints
/// are HTTPS, and a dynamic entry publishes an HTTPS registration endpoint. It
/// does not mean an account completed OAuth, and the probe never posts to the
/// registration endpoint. Sign-in falls back to the resource origin when
/// protected-resource metadata has no HTTPS authorization server, so a `no-https`
/// document still yields an issuer; it is reviewed because relying on that
/// fallback is a downgrade. Any DNS failure is `REVIEW`, because `std` does not
/// report a missing name as `NotFound` on every platform. Run the ignored
/// test to refresh the per-provider results.
#[cfg(test)]
mod network_probe {
    use std::net::ToSocketAddrs;
    use std::time::Duration;

    use futures_util::future::join_all;
    use serde_json::{json, Value};

    use super::*;

    /// Per-request timeout for one probe request.
    const PROBE_TIMEOUT: Duration = Duration::from_secs(15);
    /// How long the probe waits for a resolver before reporting.
    ///
    /// This is a reporting bound, not a cancellation: `spawn_blocking` cannot
    /// cancel `getaddrinfo`, so the lookup itself may outlive the wait.
    const DNS_TIMEOUT: Duration = Duration::from_secs(10);
    /// User agent sent by the probe.
    const PROBE_USER_AGENT: &str = "Cottage catalog probe";

    /// Resolver outcome.
    ///
    /// A missing name and a blocked resolver are one state on purpose: `std`
    /// reports `EAI_NONAME` as `ErrorKind::Uncategorized` on macOS, so the two
    /// cannot be told apart portably. Both are `REVIEW`, never a delete.
    #[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
    enum Dns {
        /// The host resolved.
        Ok,
        /// The lookup failed, for any reason.
        #[default]
        Unreachable,
    }

    impl Dns {
        /// Short label used in the probe line.
        fn label(self) -> &'static str {
            match self {
                Self::Ok => "ok",
                Self::Unreachable => "unreachable",
            }
        }
    }

    /// What protected-resource metadata says about authorization servers.
    ///
    /// `Unknown` is the default: the probe may return before reading any
    /// metadata, and that must not read as a statement about the key. `Missing`
    /// and `Absent` both fall back to the resource origin, matching `discover`;
    /// only `NoHttps` is a downgrade the verdict reviews.
    #[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
    enum Servers {
        /// The protected-resource document was never read.
        #[default]
        Unknown,
        /// The key is absent.
        Missing,
        /// The key is present but has no usable string entry.
        Absent,
        /// The key lists servers but none of them is HTTPS.
        NoHttps,
        /// At least one HTTPS server was selected.
        Https,
    }

    impl Servers {
        /// Short label used in the probe line.
        fn label(self) -> &'static str {
            match self {
                Self::Unknown => "-",
                Self::Missing => "missing",
                Self::Absent => "absent",
                Self::NoHttps => "no-https",
                Self::Https => "https",
            }
        }
    }

    /// One HTTP reply, reduced to what discovery reads.
    #[derive(Debug, Default)]
    struct Reply {
        /// Status, or `None` when no response arrived.
        status: Option<u16>,
        /// URL the client ended at after redirects.
        final_url: Option<String>,
        /// Body, when it parsed as a JSON object.
        body: Option<Value>,
    }

    impl Reply {
        /// Whether the request produced a status at all.
        fn answered(&self) -> bool {
            self.status.is_some()
        }

        /// Whether `commands::first_json` would accept this reply.
        fn is_json_object(&self) -> bool {
            self.status
                .is_some_and(|status| (200..300).contains(&status))
                && self.body.is_some()
        }
    }

    /// Everything the probe learned about one entry.
    #[derive(Debug, Default)]
    struct Finding {
        /// Resolver outcome.
        dns: Dns,
        /// Reply from the MCP endpoint.
        endpoint: Reply,
        /// Reply from the protected-resource metadata for the endpoint path.
        prm_path: Reply,
        /// Reply from the protected-resource metadata at the origin root.
        prm_root: Reply,
        /// Whether protected-resource metadata was requested.
        prm_attempted: bool,
        /// Whether the protected-resource chain answered: a document parsed, or
        /// every candidate tried returned a response.
        prm_transport_ok: bool,
        /// Whether a protected-resource document parsed as JSON.
        prm_json: bool,
        /// Whether that document named an HTTPS authorization server.
        authorization_servers: Servers,
        /// Issuer sign-in would use.
        issuer: Option<String>,
        /// Reply from the first candidate that answered, else the first
        /// candidate tried.
        as_metadata: Reply,
        /// Whether authorization-server metadata was requested.
        as_attempted: bool,
        /// Whether the authorization-server chain answered: a document parsed,
        /// or every candidate tried returned a response.
        as_transport_ok: bool,
        /// Whether authorization-server metadata parsed as JSON.
        as_json: bool,
        /// Whether it published both HTTPS endpoints sign-in opens.
        endpoints_ok: bool,
        /// Whether it published an HTTPS registration endpoint.
        registration_endpoint: bool,
        /// Whether it advertises PKCE `S256`; `None` when it says nothing.
        pkce_s256: Option<bool>,
        /// Final origin, when a redirect left the requested origin.
        redirect_origin: Option<String>,
        /// Registration strategy the catalog declares for the entry.
        registration: Registration,
    }

    /// Short flag for a step that may not have run.
    fn flag(attempted: bool, ok: bool) -> &'static str {
        match (attempted, ok) {
            (false, _) => "-",
            (true, true) => "yes",
            (true, false) => "no",
        }
    }

    impl Finding {
        /// What the evidence supports.
        ///
        /// `keep` requires the whole chain: a resolved host, an endpoint that
        /// answered, protected-resource metadata that parsed, an HTTPS issuer,
        /// authorization-server metadata that parsed, both HTTPS endpoints, and
        /// a dynamic registration endpoint. Anything short of that is `REVIEW`
        /// with the failed step. There is no delete verdict: a dead name and a
        /// blocked resolver are indistinguishable, so the probe never asks for
        /// a removal.
        fn verdict(&self) -> &'static str {
            if self.dns != Dns::Ok {
                return "REVIEW (dns unreachable)";
            }
            if self.redirect_origin.is_some() {
                return "REVIEW (redirect)";
            }
            let Some(endpoint_status) = self.endpoint.status else {
                return "REVIEW (endpoint unreachable)";
            };
            if endpoint_status == 404 {
                return "REVIEW (endpoint missing)";
            }
            if !self.prm_transport_ok {
                return "REVIEW (prm unreachable)";
            }
            if !self.prm_json {
                return "REVIEW (prm-json)";
            }
            if self.authorization_servers == Servers::NoHttps {
                return "REVIEW (authorization_servers)";
            }
            if self.issuer.is_none() {
                return "REVIEW (authorization_servers)";
            }
            if !self.as_transport_ok {
                return "REVIEW (as-metadata unreachable)";
            }
            if !self.as_json {
                return "REVIEW (as-metadata)";
            }
            if !self.endpoints_ok {
                return "REVIEW (endpoints)";
            }
            match self.registration {
                Registration::Dynamic => {
                    if !self.registration_endpoint {
                        return "REVIEW (registration)";
                    }
                }
                Registration::Fixed => return "REVIEW (client id)",
                Registration::NotApplicable => return "REVIEW (registration)",
            }
            if self.pkce_s256 == Some(false) {
                return "REVIEW (pkce)";
            }
            "keep"
        }

        /// Renders the finding as one probe line.
        fn line(&self, id: &str) -> String {
            let status = |reply: &Reply| match reply.status {
                Some(code) => code.to_string(),
                None => "-".to_string(),
            };
            let registration = match self.registration {
                Registration::Dynamic => "dynamic",
                Registration::Fixed => "fixed",
                Registration::NotApplicable => "-",
            };
            let registration_endpoint = flag(self.as_json, self.registration_endpoint);
            let pkce = match self.pkce_s256 {
                Some(true) => "S256",
                Some(false) => "none",
                None => "-",
            };
            let authorization_servers = self.authorization_servers.label();
            let mut line = format!(
                "catalog probe: {id} dns={} endpoint={} prm_path={} prm_root={} prm_json={} \
                 authorization_servers={authorization_servers} issuer={} as_metadata={} \
                 endpoints={} registration={registration} \
                 registration_endpoint={registration_endpoint} pkce={pkce}",
                self.dns.label(),
                status(&self.endpoint),
                status(&self.prm_path),
                status(&self.prm_root),
                flag(self.prm_attempted, self.prm_json),
                self.issuer.as_deref().unwrap_or("-"),
                status(&self.as_metadata),
                flag(self.as_json, self.endpoints_ok),
            );
            if let Some(origin) = &self.redirect_origin {
                line.push_str(&format!(" redirect={origin}"));
            }
            line.push_str(&format!(" verdict={}", self.verdict()));
            line
        }
    }

    /// Resolves a host off the runtime and waits at most `DNS_TIMEOUT`.
    ///
    /// The wait bounds the report, not the lookup: the blocking call is
    /// abandoned, not cancelled. Every failure maps to [`Dns::Unreachable`]; see
    /// that type for why a missing name is not separated from a blocked
    /// resolver.
    async fn dns_state(host: String) -> Dns {
        let lookup = tokio::task::spawn_blocking(move || {
            (host.as_str(), 443u16)
                .to_socket_addrs()
                .is_ok_and(|mut addresses| addresses.next().is_some())
        });

        match tokio::time::timeout(DNS_TIMEOUT, lookup).await {
            Ok(Ok(true)) => Dns::Ok,
            _ => Dns::Unreachable,
        }
    }

    /// Requests one URL and reduces the reply to what discovery reads.
    async fn request(client: &reqwest::Client, url: &str) -> Reply {
        let Ok(response) = client
            .get(url)
            .header(reqwest::header::ACCEPT, "application/json")
            .send()
            .await
        else {
            return Reply::default();
        };
        let status = response.status().as_u16();
        let final_url = response.url().to_string();
        let body = response
            .text()
            .await
            .ok()
            .and_then(|text| serde_json::from_str::<Value>(&text).ok())
            .filter(Value::is_object);

        Reply {
            status: Some(status),
            final_url: Some(final_url),
            body,
        }
    }

    /// Scheme and authority of any absolute URL.
    fn url_origin(url: &str) -> Option<String> {
        let parsed = reqwest::Url::parse(url).ok()?;
        let host = parsed.host_str()?;
        let scheme = parsed.scheme();

        Some(match parsed.port() {
            Some(port) => format!("{scheme}://{host}:{port}"),
            None => format!("{scheme}://{host}"),
        })
    }

    /// Scheme and authority of an HTTPS URL, matching `commands::origin`.
    fn https_origin(url: &str) -> Option<String> {
        if !is_https(url) {
            return None;
        }
        url_origin(url)
    }

    /// Whether a URL is absolute HTTPS, matching `commands::is_https`.
    fn is_https(url: &str) -> bool {
        reqwest::Url::parse(url).is_ok_and(|parsed| parsed.scheme() == "https")
    }

    /// Origin a reply landed on, when a redirect changed the origin.
    fn redirect_origin(requested: &str, reply: &Reply) -> Option<String> {
        let landed = url_origin(reply.final_url.as_deref()?)?;
        let expected = url_origin(requested)?;

        (landed != expected).then_some(landed)
    }

    /// Protected-resource metadata candidates, in the order sign-in tries them.
    ///
    /// This mirrors `commands::resource_metadata_urls`; the probe keeps its own
    /// copy so it can run without the command module.
    fn protected_resource_urls(resource: &str) -> Vec<String> {
        let Ok(parsed) = reqwest::Url::parse(resource) else {
            return Vec::new();
        };
        if parsed.scheme() != "https" {
            return Vec::new();
        }
        let Some(origin) = https_origin(resource) else {
            return Vec::new();
        };
        let path = parsed.path().trim_end_matches('/');
        if path.is_empty() {
            return vec![format!("{origin}/.well-known/oauth-protected-resource")];
        }

        vec![
            format!("{origin}/.well-known/oauth-protected-resource{path}"),
            format!("{origin}/.well-known/oauth-protected-resource"),
        ]
    }

    /// Authorization-server metadata candidates for an issuer.
    ///
    /// This mirrors `commands::metadata_urls`, including the HTTPS-only rule.
    fn authorization_server_urls(issuer: &str) -> Vec<String> {
        let Ok(parsed) = reqwest::Url::parse(issuer) else {
            return Vec::new();
        };
        if parsed.scheme() != "https" {
            return Vec::new();
        }
        let Some(origin) = https_origin(issuer) else {
            return Vec::new();
        };
        let path = parsed.path().trim_end_matches('/');
        let mut urls = vec![
            format!("{origin}/.well-known/oauth-authorization-server{path}"),
            format!("{origin}/.well-known/openid-configuration{path}"),
        ];
        if !path.is_empty() {
            urls.push(format!("{origin}/.well-known/oauth-authorization-server"));
            urls.push(format!("{origin}/.well-known/openid-configuration"));
        }

        urls
    }

    /// Issuer sign-in would use, and what the key said.
    ///
    /// This mirrors `commands::discover`: the first HTTPS authorization server,
    /// else the resource origin. The fallback runs for a missing key, a key with
    /// no usable entry, and a key with no HTTPS entry, so a `NoHttps` document
    /// still yields an issuer; the verdict reviews it anyway because relying on
    /// the fallback is a downgrade.
    fn select_issuer(metadata: &Value, resource: &str) -> (Servers, Option<String>) {
        let key = metadata.get("authorization_servers");
        let listed = key.and_then(Value::as_array);
        let has_entry = listed.is_some_and(|servers| {
            servers
                .iter()
                .any(|server| server.as_str().is_some_and(|text| !text.is_empty()))
        });
        let selected = listed.and_then(|servers| {
            servers
                .iter()
                .filter_map(Value::as_str)
                .find(|server| is_https(server))
                .map(str::to_string)
        });
        let servers = match (key.is_some(), has_entry, selected.is_some()) {
            (false, _, _) => Servers::Missing,
            (true, false, _) => Servers::Absent,
            (true, true, true) => Servers::Https,
            (true, true, false) => Servers::NoHttps,
        };

        (servers, selected.or_else(|| https_origin(resource)))
    }

    /// Whether authorization-server metadata publishes HTTPS endpoints.
    ///
    /// Returns whether the authorization and token endpoints are both HTTPS,
    /// and whether an HTTPS registration endpoint exists. This mirrors the
    /// filter in `commands::endpoints_from`.
    fn published_endpoints(metadata: &Value) -> (bool, bool) {
        let https_field = |key: &str| {
            metadata
                .get(key)
                .and_then(Value::as_str)
                .is_some_and(is_https)
        };

        (
            https_field("authorization_endpoint") && https_field("token_endpoint"),
            https_field("registration_endpoint"),
        )
    }

    /// Runs the whole sign-in chain for one entry.
    async fn probe_entry(client: &reqwest::Client, entry: &CatalogEntry) -> Finding {
        let mut finding = Finding {
            registration: entry.registration,
            ..Finding::default()
        };
        let Some(url) = entry.url else {
            return finding;
        };
        let host = reqwest::Url::parse(url)
            .ok()
            .and_then(|parsed| parsed.host_str().map(str::to_string))
            .unwrap_or_default();
        finding.dns = dns_state(host).await;
        if finding.dns != Dns::Ok {
            return finding;
        }

        finding.endpoint = request(client, url).await;
        finding.redirect_origin = redirect_origin(url, &finding.endpoint);

        finding.prm_attempted = true;
        let mut prm_missed = false;
        let mut prm_redirect = None;
        let mut resource_metadata = None;
        for (index, candidate) in protected_resource_urls(url).into_iter().enumerate() {
            let reply = request(client, &candidate).await;
            if !reply.answered() {
                prm_missed = true;
            }
            if index == 0 {
                finding.prm_path.status = reply.status;
            } else {
                finding.prm_root.status = reply.status;
            }
            if reply.is_json_object() {
                prm_redirect = redirect_origin(&candidate, &reply);
                resource_metadata = reply.body;
                break;
            }
        }
        finding.prm_transport_ok = resource_metadata.is_some() || !prm_missed;
        let Some(resource_metadata) = resource_metadata else {
            return finding;
        };
        finding.prm_json = true;
        if finding.redirect_origin.is_none() {
            finding.redirect_origin = prm_redirect;
        }

        let (servers, issuer) = select_issuer(&resource_metadata, url);
        finding.authorization_servers = servers;
        let Some(issuer) = issuer else {
            return finding;
        };
        finding.issuer = Some(issuer.clone());

        finding.as_attempted = true;
        let mut as_missed = false;
        let mut as_redirect = None;
        let mut metadata = None;
        for candidate in authorization_server_urls(&issuer) {
            let reply = request(client, &candidate).await;
            if !reply.answered() {
                as_missed = true;
            }
            if finding.as_metadata.status.is_none() {
                finding.as_metadata.status = reply.status;
            }
            if reply.is_json_object() {
                as_redirect = redirect_origin(&candidate, &reply);
                finding.as_metadata.status = reply.status;
                metadata = reply.body;
                break;
            }
        }
        finding.as_transport_ok = metadata.is_some() || !as_missed;
        let Some(metadata) = metadata else {
            return finding;
        };
        finding.as_json = true;
        if finding.redirect_origin.is_none() {
            finding.redirect_origin = as_redirect;
        }
        let (endpoints_ok, registration_endpoint) = published_endpoints(&metadata);
        finding.endpoints_ok = endpoints_ok;
        finding.registration_endpoint = registration_endpoint;
        finding.pkce_s256 = metadata
            .get("code_challenge_methods_supported")
            .and_then(Value::as_array)
            .map(|methods| methods.iter().any(|method| method.as_str() == Some("S256")));

        finding
    }

    /// A finding that meets every condition of `keep`.
    ///
    /// Tests start here and break one condition, so each verdict branch has a
    /// case that only that branch can explain.
    fn healthy() -> Finding {
        Finding {
            dns: Dns::Ok,
            endpoint: Reply {
                status: Some(401),
                final_url: Some("https://mcp.example.test/mcp".to_string()),
                body: None,
            },
            prm_path: Reply {
                status: Some(200),
                final_url: Some(
                    "https://mcp.example.test/.well-known/oauth-protected-resource/mcp".to_string(),
                ),
                body: None,
            },
            prm_root: Reply::default(),
            prm_attempted: true,
            prm_transport_ok: true,
            prm_json: true,
            authorization_servers: Servers::Https,
            issuer: Some("https://auth.example.test".to_string()),
            as_metadata: Reply {
                status: Some(200),
                final_url: Some(
                    "https://auth.example.test/.well-known/oauth-authorization-server".to_string(),
                ),
                body: None,
            },
            as_attempted: true,
            as_transport_ok: true,
            as_json: true,
            endpoints_ok: true,
            registration_endpoint: true,
            pkce_s256: Some(true),
            redirect_origin: None,
            registration: Registration::Dynamic,
        }
    }

    #[test]
    fn a_healthy_chain_is_kept() {
        assert_eq!(healthy().verdict(), "keep");
    }

    #[test]
    fn a_missing_endpoint_is_reviewed() {
        let mut finding = healthy();
        finding.endpoint.status = Some(404);
        assert_eq!(finding.verdict(), "REVIEW (endpoint missing)");
    }

    #[test]
    fn an_endpoint_transport_failure_is_reviewed() {
        let mut finding = healthy();
        finding.endpoint.status = None;
        assert_eq!(finding.verdict(), "REVIEW (endpoint unreachable)");
    }

    #[test]
    fn a_prm_transport_failure_is_reviewed() {
        let mut finding = healthy();
        finding.prm_json = false;
        finding.prm_transport_ok = false;
        assert_eq!(finding.verdict(), "REVIEW (prm unreachable)");
    }

    #[test]
    fn a_non_json_prm_is_reviewed() {
        let mut finding = healthy();
        finding.prm_json = false;
        assert_eq!(finding.verdict(), "REVIEW (prm-json)");
    }

    #[test]
    fn select_issuer_falls_back_for_a_missing_key() {
        let (servers, issuer) = select_issuer(&json!({}), "https://mcp.example.test/mcp");

        assert_eq!(servers, Servers::Missing);
        assert_eq!(issuer.as_deref(), Some("https://mcp.example.test"));
    }

    #[test]
    fn select_issuer_falls_back_for_an_empty_list() {
        let (servers, issuer) = select_issuer(
            &json!({ "authorization_servers": [] }),
            "https://mcp.example.test/mcp",
        );

        assert_eq!(servers, Servers::Absent);
        assert_eq!(issuer.as_deref(), Some("https://mcp.example.test"));
    }

    #[test]
    fn select_issuer_falls_back_without_an_https_entry() {
        let (servers, issuer) = select_issuer(
            &json!({ "authorization_servers": ["http://auth.example.test"] }),
            "https://mcp.example.test/mcp",
        );

        assert_eq!(servers, Servers::NoHttps);
        assert_eq!(issuer.as_deref(), Some("https://mcp.example.test"));
    }

    #[test]
    fn select_issuer_takes_the_first_https_entry() {
        let (servers, issuer) = select_issuer(
            &json!({
                "authorization_servers": [
                    "http://auth.example.test",
                    "https://auth.example.test",
                    "https://second.example.test",
                ]
            }),
            "https://mcp.example.test/mcp",
        );

        assert_eq!(servers, Servers::Https);
        assert_eq!(issuer.as_deref(), Some("https://auth.example.test"));
    }

    #[test]
    fn select_issuer_treats_a_non_array_key_as_no_usable_entry() {
        for metadata in [
            json!({ "authorization_servers": null }),
            json!({ "authorization_servers": "https://auth.example.test" }),
        ] {
            let (servers, issuer) = select_issuer(&metadata, "https://mcp.example.test/mcp");

            assert_eq!(servers, Servers::Absent, "state for {metadata}");
            assert_eq!(
                issuer.as_deref(),
                Some("https://mcp.example.test"),
                "issuer for {metadata}"
            );
        }
    }

    #[test]
    fn select_issuer_treats_non_string_entries_as_no_usable_entry() {
        let (servers, issuer) = select_issuer(
            &json!({ "authorization_servers": [42] }),
            "https://mcp.example.test/mcp",
        );

        assert_eq!(servers, Servers::Absent);
        assert_eq!(issuer.as_deref(), Some("https://mcp.example.test"));
    }

    #[test]
    fn an_empty_authorization_servers_list_keeps_through_the_fallback() {
        let (servers, issuer) = select_issuer(
            &json!({ "authorization_servers": [] }),
            "https://mcp.example.test/mcp",
        );
        let finding = Finding {
            authorization_servers: servers,
            issuer,
            ..healthy()
        };

        assert_eq!(finding.verdict(), "keep");
    }

    #[test]
    fn authorization_servers_without_an_https_entry_are_reviewed() {
        let mut finding = healthy();
        finding.authorization_servers = Servers::NoHttps;
        assert_eq!(finding.verdict(), "REVIEW (authorization_servers)");
    }

    #[test]
    fn a_missing_issuer_is_reviewed() {
        let mut finding = healthy();
        finding.authorization_servers = Servers::Missing;
        finding.issuer = None;
        assert_eq!(finding.verdict(), "REVIEW (authorization_servers)");
    }

    #[test]
    fn unpublished_endpoints_are_reviewed() {
        let mut finding = healthy();
        finding.endpoints_ok = false;
        assert_eq!(finding.verdict(), "REVIEW (endpoints)");
    }

    #[test]
    fn an_as_metadata_transport_failure_is_reviewed() {
        let mut finding = healthy();
        finding.as_json = false;
        finding.as_transport_ok = false;
        assert_eq!(finding.verdict(), "REVIEW (as-metadata unreachable)");
    }

    #[test]
    fn non_json_as_metadata_is_reviewed() {
        let mut finding = healthy();
        finding.as_json = false;
        assert_eq!(finding.verdict(), "REVIEW (as-metadata)");
    }

    #[test]
    fn a_non_https_authorization_endpoint_is_not_published() {
        let metadata = json!({
            "authorization_endpoint": "http://auth.example.test/authorize",
            "token_endpoint": "https://auth.example.test/token",
            "registration_endpoint": "https://auth.example.test/register",
        });

        assert_eq!(published_endpoints(&metadata), (false, true));
    }

    #[test]
    fn a_non_https_token_endpoint_is_not_published() {
        let metadata = json!({
            "authorization_endpoint": "https://auth.example.test/authorize",
            "token_endpoint": "http://auth.example.test/token",
        });

        assert_eq!(published_endpoints(&metadata), (false, false));
    }

    #[test]
    fn a_non_https_registration_endpoint_is_absent() {
        let metadata = json!({
            "authorization_endpoint": "https://auth.example.test/authorize",
            "token_endpoint": "https://auth.example.test/token",
            "registration_endpoint": "http://auth.example.test/register",
        });

        assert_eq!(published_endpoints(&metadata), (true, false));
    }

    #[test]
    fn fixed_registration_needs_a_client_id() {
        let mut finding = healthy();
        finding.registration = Registration::Fixed;
        assert_eq!(finding.verdict(), "REVIEW (client id)");
    }

    #[test]
    fn an_inapplicable_registration_is_reviewed() {
        let mut finding = healthy();
        finding.registration = Registration::NotApplicable;
        assert_eq!(finding.verdict(), "REVIEW (registration)");
    }

    #[test]
    fn a_dynamic_entry_without_a_registration_endpoint_is_reviewed() {
        let mut finding = healthy();
        finding.registration_endpoint = false;
        assert_eq!(finding.verdict(), "REVIEW (registration)");
    }

    #[test]
    fn pkce_is_only_a_gate_when_the_server_states_it() {
        let mut finding = healthy();
        finding.pkce_s256 = None;
        assert_eq!(finding.verdict(), "keep");
        finding.pkce_s256 = Some(false);
        assert_eq!(finding.verdict(), "REVIEW (pkce)");
    }

    #[test]
    fn a_cross_origin_redirect_is_reviewed() {
        let mut finding = healthy();
        finding.redirect_origin = Some("https://consent.example.test".to_string());
        assert_eq!(finding.verdict(), "REVIEW (redirect)");
    }

    #[test]
    fn candidate_urls_match_the_command_module() {
        use crate::connectors::commands::{
            authorization_server, metadata_urls, origin, resource_metadata_urls,
        };

        let urls = [
            "https://mcp.notion.com/mcp",
            "https://mcp.notion.com/mcp/",
            "https://mcp.notion.com",
            "http://mcp.notion.com/mcp",
            "https://mcp.notion.com:8443/mcp",
            "not a url",
        ];
        for url in urls {
            assert_eq!(https_origin(url), origin(url), "HTTPS origin for {url}");
        }

        for resource in urls {
            assert_eq!(
                protected_resource_urls(resource),
                resource_metadata_urls(resource),
                "protected-resource candidates for {resource}"
            );
        }

        let selection_cases = [
            json!({}),
            json!({ "authorization_servers": null }),
            json!({ "authorization_servers": "https://auth.example.com" }),
            json!({ "authorization_servers": [] }),
            json!({ "authorization_servers": [42] }),
            json!({ "authorization_servers": ["http://auth.example.com"] }),
            json!({ "authorization_servers": ["http://auth.example.com", "https://auth.example.com"] }),
            json!({ "authorization_servers": ["https://auth.example.com", "https://second.example.com"] }),
        ];
        for metadata in selection_cases {
            let (_, ours) = select_issuer(&metadata, "https://mcp.example.com/mcp");
            let theirs =
                authorization_server(&metadata).or_else(|| origin("https://mcp.example.com/mcp"));

            assert_eq!(ours, theirs, "issuer for {metadata}");
        }

        for issuer in [
            "https://auth.example.com",
            "https://auth.example.com/",
            "https://auth.example.com/tenant",
            "http://auth.example.com",
            "not a url",
        ] {
            assert_eq!(
                authorization_server_urls(issuer),
                metadata_urls(issuer),
                "authorization-server candidates for {issuer}"
            );
        }
    }

    /// A name that cannot exist must read as a review, never as a delete.
    ///
    /// `std` reports `EAI_NONAME` as `ErrorKind::Uncategorized` on macOS, so the
    /// probe cannot map a missing name to its own state. This pins the intended
    /// behaviour against the reserved `.invalid` TLD.
    #[tokio::test]
    #[ignore = "network"]
    async fn an_invalid_name_is_reviewed_not_removed() {
        let finding = Finding {
            dns: dns_state("cottage-probe.invalid".to_string()).await,
            ..Finding::default()
        };

        assert_eq!(finding.dns, Dns::Unreachable);
        assert_eq!(finding.verdict(), "REVIEW (dns unreachable)");
    }

    #[tokio::test]
    #[ignore = "network"]
    async fn probe_remote_endpoints() {
        let client = reqwest::Client::builder()
            .user_agent(PROBE_USER_AGENT)
            .timeout(PROBE_TIMEOUT)
            .build()
            .expect("probe client");

        let remote: Vec<&'static CatalogEntry> = entries()
            .iter()
            .filter(|entry| entry.kind == ConnectorKind::RemoteMcp)
            .collect();
        assert!(
            !remote.is_empty(),
            "the probe found no remote entries to check"
        );

        let findings = join_all(remote.iter().map(|entry| probe_entry(&client, entry))).await;

        let (mut keeps, mut reviews) = (0, 0);
        for (entry, finding) in remote.iter().zip(findings.iter()) {
            println!("{}", finding.line(entry.id));
            match finding.verdict() {
                "keep" => keeps += 1,
                _ => reviews += 1,
            }
        }
        println!(
            "catalog probe: {} remote entries probed, {keeps} keep, {reviews} REVIEW",
            remote.len()
        );
    }
}
