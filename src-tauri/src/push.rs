//! Mobile push registration commands and deep-link parsing.
//!
//! The TypeScript service owns registration, deletion, foreground suppression
//! decisions, and conversation routing. This module supplies the native bridge
//! commands it calls and the chat deep-link parser shared with the shell gate.
//!
//! # Platform status
//!
//! Remote push token acquisition requires platform plumbing that cannot be
//! compiled or exercised in a desktop-only build:
//!
//! - iOS: a Push Notifications entitlement (`aps-environment`), an APNs key and
//!   team/bundle id on the push service, `UIBackgroundModes` with
//!   `remote-notification`, and a native delegate implementing
//!   `registerForRemoteNotifications` plus
//!   `didRegisterForRemoteNotificationsWithDeviceToken` that forwards the token
//!   into the command layer.
//! - Android: a Firebase project and `google-services.json`, the FCM SDK, the
//!   `POST_NOTIFICATIONS` runtime permission, a notification channel, and a
//!   `FirebaseMessagingService` that forwards the token and tap extras.
//!
//! Until those native hooks exist, the commands report `unsupported` on
//! desktop and `unavailable` on mobile with reason `native_push_not_configured`.
//! They never fabricate a device token.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;

use serde::{Deserialize, Serialize};
use serde_json::Value;

/// Existing app custom scheme; chat links reuse it as `://chat/<id>`.
pub const CHAT_DEEP_LINK_PREFIX: &str = "ai.cottage.app://chat/";
pub const MAX_CONVERSATION_ID_LENGTH: usize = 200;
pub const PUSH_EVENTS: [&str; 4] = [
    "reply_done",
    "approval_needed",
    "run_failed",
    "device_offline",
];
#[cfg_attr(not(any(mobile, test)), allow(dead_code))]
pub const NATIVE_PUSH_UNAVAILABLE_REASON: &str = "native_push_not_configured";

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PushLaunchTarget {
    pub route: String,
    pub conversation_id: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PushNotificationTarget {
    pub route: String,
    pub conversation_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub event: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PushPermissionResponse {
    pub status: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<&'static str>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PushTokenResponse {
    pub status: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub token: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<&'static str>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PushForegroundResponse {
    pub foreground: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PushNotificationDecision {
    pub foreground: bool,
    pub suppress_banner: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub conversation_id: Option<String>,
}

fn valid_conversation_id_char(character: char) -> bool {
    character.is_ascii_alphanumeric()
        || matches!(character, '.' | '_' | '~' | ':' | '+' | '=' | '-')
}

/// Strict validation shared by deep links and notification payloads.
pub fn is_valid_conversation_id(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= MAX_CONVERSATION_ID_LENGTH
        && value.chars().all(valid_conversation_id_char)
}

/// Parses `ai.cottage.app://chat/<conversationId>` and returns the target, or
/// `None` for every other link. Queries, fragments, credentials, ports, extra
/// path segments, whitespace, and blank ids are rejected.
pub fn parse_conversation_deep_link(url: &str) -> Option<PushLaunchTarget> {
    let conversation_id = url.strip_prefix(CHAT_DEEP_LINK_PREFIX)?;
    if !is_valid_conversation_id(conversation_id) {
        return None;
    }
    Some(PushLaunchTarget {
        route: "chat".to_string(),
        conversation_id: conversation_id.to_string(),
    })
}

/// Parses generic notification data `{route:"chat", conversationId, event?}`.
pub fn parse_notification_target(value: &Value) -> Option<PushNotificationTarget> {
    let record = value.as_object()?;
    if record.get("route")?.as_str()? != "chat" {
        return None;
    }
    let conversation_id = record.get("conversationId")?.as_str()?;
    if !is_valid_conversation_id(conversation_id) {
        return None;
    }
    let event = match record.get("event") {
        None | Some(Value::Null) => None,
        Some(Value::String(event)) if PUSH_EVENTS.contains(&event.as_str()) => Some(event.clone()),
        Some(_) => return None,
    };
    Some(PushNotificationTarget {
        route: "chat".to_string(),
        conversation_id: conversation_id.to_string(),
        event,
    })
}

/// In-memory push state shared across commands in one app process.
pub struct PushState {
    foreground: AtomicBool,
    /// Set once the webview has attached and drained any cold-start target.
    /// Warm links arriving after that are delivered live and never stored, so
    /// they cannot replay on the next cold start.
    attached: AtomicBool,
    launch_target: Mutex<Option<PushLaunchTarget>>,
}

impl Default for PushState {
    fn default() -> Self {
        Self::new()
    }
}

impl PushState {
    pub fn new() -> Self {
        Self {
            // The app is active when the webview starts. Focus events update
            // this once the service subscribes.
            foreground: AtomicBool::new(true),
            attached: AtomicBool::new(false),
            launch_target: Mutex::new(None),
        }
    }

    pub fn is_foreground(&self) -> bool {
        self.foreground.load(Ordering::SeqCst)
    }

    pub fn set_foreground(&self, foreground: bool) {
        self.foreground.store(foreground, Ordering::SeqCst);
    }

    pub fn is_attached(&self) -> bool {
        self.attached.load(Ordering::SeqCst)
    }

    /// Stores a cold-start chat target only until the webview attaches. A warm
    /// link arriving after attach is delivered through the live event and is
    /// deliberately not stored.
    pub fn note_launch_target(&self, conversation_id: &str) {
        if !is_valid_conversation_id(conversation_id) || self.is_attached() {
            return;
        }
        let mut slot = self
            .launch_target
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        *slot = Some(PushLaunchTarget {
            route: "chat".to_string(),
            conversation_id: conversation_id.to_string(),
        });
    }

    /// Marks the webview attached and drains any cold-start target once.
    pub fn take_launch_target(&self) -> Option<PushLaunchTarget> {
        self.attached.store(true, Ordering::SeqCst);
        let mut slot = self
            .launch_target
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        slot.take()
    }
}

fn platform_permission_response() -> PushPermissionResponse {
    #[cfg(mobile)]
    {
        PushPermissionResponse {
            status: "unavailable",
            reason: Some(NATIVE_PUSH_UNAVAILABLE_REASON),
        }
    }
    #[cfg(not(mobile))]
    {
        PushPermissionResponse {
            status: "unsupported",
            reason: Some("mobile_only"),
        }
    }
}

fn platform_token_response() -> PushTokenResponse {
    #[cfg(mobile)]
    {
        PushTokenResponse {
            status: "unavailable",
            token: None,
            reason: Some(NATIVE_PUSH_UNAVAILABLE_REASON),
        }
    }
    #[cfg(not(mobile))]
    {
        PushTokenResponse {
            status: "unsupported",
            token: None,
            reason: Some("mobile_only"),
        }
    }
}

fn notification_decision(state: &PushState, data: &Value) -> PushNotificationDecision {
    let foreground = state.is_foreground();
    let conversation_id = parse_notification_target(data).map(|target| target.conversation_id);
    PushNotificationDecision {
        foreground,
        suppress_banner: foreground,
        conversation_id,
    }
}

/// Requests notification permission. Native mobile builds not yet wired to
/// APNs/FCM return `unavailable`; desktop returns `unsupported`.
#[tauri::command]
pub fn push_request_permission() -> PushPermissionResponse {
    platform_permission_response()
}

/// Returns the OS device push token. Never fabricates a token.
#[tauri::command]
pub fn push_get_token(_platform: Option<String>) -> PushTokenResponse {
    platform_token_response()
}

/// Updates whether the app is foreground; native delegates suppress banners
/// while foreground.
#[tauri::command]
pub fn push_set_foreground(
    state: tauri::State<'_, PushState>,
    foreground: bool,
) -> PushForegroundResponse {
    state.set_foreground(foreground);
    PushForegroundResponse { foreground }
}

/// Decides whether an incoming notification is suppressed while foreground and
/// extracts a validated chat target. Foreground deliveries still return the
/// conversation id so the webview can update in-app state without routing.
#[tauri::command]
pub fn push_handle_notification(
    state: tauri::State<'_, PushState>,
    data: Value,
) -> PushNotificationDecision {
    notification_decision(&state, &data)
}

/// Drains a cold-start chat link target captured by the deep-link gate.
#[tauri::command]
pub fn push_take_launch_target(state: tauri::State<'_, PushState>) -> Option<PushLaunchTarget> {
    state.take_launch_target()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn deep_link_parser_accepts_only_exact_chat_links() {
        for (url, expected) in [
            ("ai.cottage.app://chat/conv-1", "conv-1"),
            ("ai.cottage.app://chat/AbC_123.xyz:9+-=", "AbC_123.xyz:9+-="),
        ] {
            let target = parse_conversation_deep_link(url).expect(url);
            assert_eq!(target.route, "chat");
            assert_eq!(target.conversation_id, expected);
        }
        let too_long = format!("ai.cottage.app://chat/{}", "a".repeat(201));
        for url in [
            "",
            "ai.cottage.app://chat/",
            "ai.cottage.app://chat/conv?x=1",
            "ai.cottage.app://chat/conv#frag",
            "ai.cottage.app://chat/a/b",
            "ai.cottage.app://chat/conv%20id",
            "ai.cottage.app://chat/con v",
            "ai.cottage.app://auth/callback?grant=opaque",
            "cottage://chat/conv-1",
            "https://app.cottage.abhigya.ai/chat/conv-1",
            too_long.as_str(),
        ] {
            assert!(parse_conversation_deep_link(url).is_none(), "{url}");
        }
    }

    #[test]
    fn notification_parser_validates_route_event_and_conversation_id() {
        let target = parse_notification_target(&json!({
            "route": "chat",
            "conversationId": "conv-1",
            "event": "reply_done"
        }))
        .expect("valid target");
        assert_eq!(target.conversation_id, "conv-1");
        assert_eq!(target.event.as_deref(), Some("reply_done"));

        let without_event = parse_notification_target(&json!({
            "route": "chat",
            "conversationId": "conv-2"
        }))
        .expect("event optional");
        assert!(without_event.event.is_none());

        for data in [
            json!(null),
            json!("conv-1"),
            json!({ "route": "settings", "conversationId": "conv-1" }),
            json!({ "route": "chat", "conversationId": "" }),
            json!({ "route": "chat", "conversationId": "bad/id" }),
            json!({ "route": "chat", "conversationId": "conv-1", "event": "chat_text" }),
            json!({ "route": "chat", "conversationId": "conv-1", "event": 7 }),
        ] {
            assert!(parse_notification_target(&data).is_none(), "{data}");
        }
    }

    #[test]
    fn foreground_notifications_suppress_banner_and_extract_target_only() {
        let state = PushState::new();
        assert!(state.is_foreground());
        let data = json!({
            "route": "chat",
            "conversationId": "conv-9",
            "event": "approval_needed"
        });
        let active = notification_decision(&state, &data);
        assert!(active.foreground);
        assert!(active.suppress_banner);
        assert_eq!(active.conversation_id.as_deref(), Some("conv-9"));

        state.set_foreground(false);
        let background = notification_decision(&state, &data);
        assert!(!background.foreground);
        assert!(!background.suppress_banner);
        assert_eq!(background.conversation_id.as_deref(), Some("conv-9"));

        let invalid = notification_decision(&state, &json!({ "route": "other" }));
        assert!(invalid.conversation_id.is_none());
    }

    #[test]
    fn launch_target_is_validated_and_drained_once() {
        let state = PushState::new();
        state.note_launch_target("bad/id");
        assert!(state.take_launch_target().is_none());
        assert!(state.is_attached());

        let cold_state = PushState::new();
        assert!(!cold_state.is_attached());
        cold_state.note_launch_target("conv-3");
        let target = cold_state.take_launch_target().expect("stored target");
        assert_eq!(target.route, "chat");
        assert_eq!(target.conversation_id, "conv-3");
        assert!(cold_state.take_launch_target().is_none());
    }

    #[test]
    fn warm_chat_links_after_attach_do_not_replay_on_next_cold_start() {
        let running = PushState::new();
        // Cold-start link arrives before the webview attaches and is drained.
        running.note_launch_target("cold-1");
        assert_eq!(
            running.take_launch_target().map(|t| t.conversation_id),
            Some("cold-1".to_string())
        );
        // Warm links arrive after attach: delivered live, never stored.
        running.note_launch_target("warm-1");
        assert!(running.take_launch_target().is_none());

        // Next process restart: a fresh state has no stale warm target.
        let restarted = PushState::new();
        assert!(!restarted.is_attached());
        assert!(restarted.take_launch_target().is_none());

        // A new cold link on the restarted process is stored and drained once.
        let next_cold = PushState::new();
        next_cold.note_launch_target("cold-2");
        next_cold.take_launch_target();
        assert!(next_cold.is_attached());
    }

    #[test]
    fn platform_stubs_never_return_a_token() {
        let permission = push_request_permission();
        let token = push_get_token(Some("ios".to_string()));
        assert!(token.token.is_none());
        if cfg!(mobile) {
            assert_eq!(permission.status, "unavailable");
            assert_eq!(permission.reason, Some(NATIVE_PUSH_UNAVAILABLE_REASON));
            assert_eq!(token.status, "unavailable");
            assert_eq!(token.reason, Some(NATIVE_PUSH_UNAVAILABLE_REASON));
        } else {
            assert_eq!(permission.status, "unsupported");
            assert_eq!(token.status, "unsupported");
        }
    }
}
