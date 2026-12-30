/// Every action the native side implements.
///
/// The list is the contract: `src/ports/deviceActions.ts` names the same
/// actions and `docs/device-actions.md` documents each payload. An unknown name
/// is rejected before it reaches the OS, so a stale planner cannot probe the
/// native layer.
pub const KNOWN_ACTIONS: &[&str] = &[
    "alarm_set",
    "timer_start",
    "call_place",
    "message_compose",
    "email_compose",
    "contact_find",
    "calendar_create",
    "calendar_agenda",
    "navigate",
    "share_text",
    "clipboard_read",
    "clipboard_write",
    "flashlight_set",
    "volume_set",
    "brightness_set",
    "device_status",
    "time_now",
    "location_current",
    "note_save",
    "note_list",
    "payment_upi",
];

pub fn is_known_action(action: &str) -> bool {
    KNOWN_ACTIONS.contains(&action)
}
