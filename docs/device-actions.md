# Device actions

Cottage can do a few things with the phone itself: set an alarm, place a call,
compose a message, look up a contact, write a calendar event, navigate, share,
use the clipboard and the torch, read the device status, the time and the
location, keep a note, and open a payment app. This document is the contract between the WebView,
the plugin's Rust crate, and the two native implementations.

The product rules come first, because they decide what the code is allowed to
do:

1. **The user always taps once.** A call opens the dialer, a message opens the
   composer. Nothing is sent or dialed from the app. That is the only design
   that survives store review, and it is also the design that never calls the
   wrong person.
2. **No restricted permissions.** The plugin never requests `CALL_PHONE`,
   `SEND_SMS`, `READ_SMS` or `PROCESS_OUTGOING_CALLS`. `ACTION_DIAL` and
   `ACTION_SENDTO` need no permission, and asking for the restricted ones would
   require a Google Play declaration for a capability the product does not use.
3. **Phone-only.** Device actions exist on Android and iOS. The web build and
   the desktop shell have no adapter; every call fails with `unavailable` and the
   capability matrix says so.
4. **No new network.** Every action is handled by the OS on the device. Nothing
   here uploads a contact, a message, a calendar row or a note.

## Transport

One Rust command carries every action:

```text
device_action { action: string, args: object | null } -> object
```

`action` is one of the identifiers in the table below. `args` is the action's
payload. The result is the action's result object, or a rejection shaped
`{ code, message }` where `code` is one of:

| Code                | Meaning                                                            |
| ------------------- | ------------------------------------------------------------------ |
| `unavailable`       | This realm or OS has no implementation, or the plugin did not load |
| `permission-denied` | The user refused the OS permission the action needs                |
| `invalid`           | The payload failed validation, or the action is not known          |
| `failed`            | The OS call failed                                                 |
| `cancelled`         | The user dismissed a surface the action opened                     |

The adapter in `src/adapters/native/deviceActions.ts` turns a rejection into a
`DeviceActionError` with the same code. Feature code switches on the code and
never on a message: copy lives in the feature.

## Actions

| Action            | Android                                                                     | iOS                                                          |
| ----------------- | --------------------------------------------------------------------------- | ------------------------------------------------------------ |
| `alarm_set`       | `AlarmClock.ACTION_SET_ALARM` with hour, minutes, skip-UI, label, days      | `AlarmKit` schedule (the app's own alarm; not the Clock app) |
| `timer_start`     | `AlarmClock.ACTION_SET_TIMER` with seconds and label                        | `AlarmKit` countdown                                         |
| `call_place`      | `Intent.ACTION_DIAL` with `tel:`                                            | `tel:` URL                                                   |
| `message_compose` | `Intent.ACTION_SENDTO` with `smsto:` or the app's deep link, body prefilled | `MFMessageComposeViewController`, or the app's URL scheme    |
| `email_compose`   | `Intent.ACTION_SENDTO` with `mailto:`                                       | `mailto:` URL                                                |
| `contact_find`    | `ContactsContract` search behind `READ_CONTACTS`                            | `CNContactStore` behind the contacts prompt                  |
| `calendar_create` | `Intent.ACTION_INSERT` on `CalendarContract.Events` (no permission)         | `EKEventStore` write behind the calendar prompt              |
| `calendar_agenda` | `CalendarContract.Instances` query behind `READ_CALENDAR`; `id` identifies the occurrence, so a recurring event repeats with distinct ids | `EKEventStore` read behind the calendar prompt               |
| `navigate`        | `google.navigation:q=` intent                                               | `maps.apple.com/?daddr=` URL                                 |
| `share_text`      | `Intent.ACTION_SEND` with `text/plain`                                      | `UIActivityViewController`                                   |
| `clipboard_read`  | `ClipboardManager`                                                          | `UIPasteboard`                                               |
| `clipboard_write` | `ClipboardManager`                                                          | `UIPasteboard`                                               |
| `flashlight_set`  | `CameraManager.setTorchMode`                                                | `AVCaptureDevice` torch                                      |
| `volume_set`      | `AudioManager` stream volume, no `MODIFY_AUDIO_SETTINGS` needed             | not implemented: iOS has no public system-volume API         |
| `brightness_set`  | Window override (`screenBrightness`); no permission, restored on close    | `UIScreen.main.brightness` while the app is in front         |
| `device_status`   | `Build`, battery, network through the OS                                    | `UIDevice`, battery, network through the OS                  |
| `time_now`        | `java.time.ZonedDateTime` in the requested zone, the device zone when unknown | `Date` and the device zone                                  |
| `location_current` | `LocationManager` fix behind the runtime location prompt, 20 s timeout     | not implemented: no location adapter in this build          |
| `note_save`       | App-private JSON store in the app's files directory                         | App-private JSON store in Application Support                |
| `note_list`       | Same store                                                                  | Same store                                                   |
| `payment_upi`     | `upi://pay` intent; a phone-only request opens the bare chooser and copies the amount | not implemented: no UPI on iOS                        |

An action the realm cannot perform rejects with `unavailable`. That is a
declared absence, not an error the user caused.

## Agent tools

On iOS and Android the agent may call the same actions as tools. There is one
tool per entry in `src/ports/deviceActionTools.ts`; the webview sends that
manifest into `agent_start`, and Rust validates every id against the plugin's
known actions, rejects a duplicate, a name the file tools already use, or a
malformed parameter, then builds one Pi tool per entry.

Each entry carries an `approval`: `silent` or `ask`. Fifteen actions are
`silent`, because they are local, reversible, or end on a surface the person
completes: alarm, timer, the call, message, mail, navigation and share
handoffs, clipboard write, torch, volume, brightness, device status, time, and
notes. Six are `ask`: contacts, calendar write, agenda, clipboard read,
location, and payment.

The native side owns the floor. `minimum_approval` in
`src-tauri/src/agent/device.rs` keeps the six `ask` whatever the manifest says,
so a modified webview cannot make a private action silent. A manifest may be
stricter than the floor, never weaker.

An `ask` action is confirmed once per tool: the card names the action's label
and its required arguments, and a denial ends it as `denied` without a plugin
call. A yes may be remembered for the device, and Settings lists and revokes
that answer. There is no session-wide approval step before the chat starts. A
plugin rejection reaches the model as one of the codes above with a fixed
sentence; the plugin's own message is dropped rather than repeated, so no
platform detail leaves the device.

Desktop accepts no manifest and gains no device tools.

## Payloads

Only the fields a platform actually writes are listed. The `required:` line on
each action names the fields `src/ports/deviceActionTools.ts` marks
`required: true`, which is what the planner reads; every other field is
optional. Unknown keys are ignored, and `null` means "absent".

```jsonc
// alarm_set -> { "scheduled": true }
// required: hour, minute
{ "hour": 17, "minute": 0, "label": "Tea", "days": [1, 2, 3, 4, 5] }

// timer_start -> { "scheduled": true }
// required: seconds
{ "seconds": 600, "label": "Pasta" }

// call_place -> { "opened": true }
// required: none
{ "number": "+14155550100", "name": "Sam" }

// message_compose -> { "opened": true }
// required: channel
{ "channel": "sms" | "whatsapp" | "telegram", "recipient": "+14155550100", "body": "On my way" }

// email_compose -> { "opened": true }
// required: none
{ "to": ["sam@example.com"], "subject": "Hello", "body": "..." }

// contact_find -> { "contacts": [{ "id", "name", "numbers": [], "emails": [] }] }
// required: query
{ "query": "sam", "limit": 5 }

// calendar_create -> { "created": true }
// required: title, start
{ "title": "Dentist", "start": "2026-12-08T10:00:00Z", "end": "2026-12-08T11:00:00Z",
  "location": "...", "notes": "...", "allDay": false }

// calendar_agenda -> { "events": [{ "id", "title", "start", "end", "allDay", "location" }] }
// `id` identifies the occurrence: a recurring event returns one row per occurrence.
// required: days
{ "days": 7 }

// navigate -> { "opened": true }
// required: destination
{ "destination": "SFO", "mode": "drive" | "walk" | "transit" }

// share_text -> { "opened": true }
// required: text
{ "text": "...", "url": "https://..." }

// clipboard_read -> { "text": "..." }
// required: none
{}

// clipboard_write -> { "written": true }
// required: text
{ "text": "..." }

// flashlight_set -> { "on": true }
// required: on
{ "on": true }

// volume_set -> { "percent": 40 }
// required: percent
{ "percent": 0..100 }

// brightness_set -> { "applied": "window" }
// required: percent
// A window override while Cottage is open; the system level is untouched.
{ "percent": 0..100 }

// device_status -> { "platform", "osVersion", "model", "battery", "charging", "network" }
// required: none
{}

// time_now -> { "iso", "zone", "epochMillis" }
// required: none
// An unknown zone falls back to the device zone; the read never fails for it.
{ "zone": "Asia/Kolkata" }

// location_current -> { "latitude", "longitude", "accuracyMeters", "fetchedAtIso" }
// required: none
// The phone's runtime prompt decides; a refusal is permission-denied.
{}

// note_save -> { "saved": true, "id": "..." }
// required: text
{ "text": "...", "remindAt": "2026-12-08T09:00:00Z" }

// note_list -> { "notes": [{ "id", "text", "createdAt", "remindAt" }] }
// required: none
{}

// payment_upi -> { "opened": true }
// With a phone and no UPI address -> { "opened": true, "handedOff": true, "moneySent": false }
// required: none
// A phone number is not a UPI ID: the payment app asks the payer to pick the
// contact, and Cottage never sends money.
{ "phone": "9876543210", "vpa": "sam@bank", "name": "Sam", "amount": "250.00", "note": "Dinner" }
```

Timestamps are ISO 8601 with an offset. A platform that cannot honour a field
ignores it rather than failing the whole action: an alarm without a label is
still an alarm. A payload that cannot work at all rejects `invalid`: `call_place`
has no required field, because either a number or a name is enough, and a
payload with neither is the one case that fails.

## Permissions

| Platform | Declared                                                                 |
| -------- | ------------------------------------------------------------------------ |
| Android  | `READ_CONTACTS`, `READ_CALENDAR`, `POST_NOTIFICATIONS`, `SET_ALARM`, `ACCESS_NETWORK_STATE`, `ACCESS_COARSE_LOCATION`, `ACCESS_FINE_LOCATION` |
| iOS      | `NSContactsUsageDescription`, `NSCalendarsFullAccessUsageDescription`    |

`com.android.alarm.permission.SET_ALARM` is normal: granted at install, no
runtime prompt, no Play declaration. AOSP documents it as the requirement for
`ACTION_SET_ALARM` and `ACTION_SET_TIMER`; without it the OS refuses both
intents, so the alarm and the timer cannot be set at all.

`ACCESS_NETWORK_STATE` is normal: granted at install, no runtime prompt, no Play
declaration. It lets `device_status` report `wifi`, `cellular` or `offline`;
without it the OS refuses the query and the field can only answer `unknown`.

Runtime permissions are requested at the first action that needs them, never at
launch. A refusal is `permission-denied`, and the feature offers the system
settings route rather than asking again in a loop.

An OS runtime grant and an agent confirmation answer different questions. The
OS grant says the app may reach contacts, the calendar, or the location at all;
it does not say the agent may put that data in a chat. The agent asks once, and
the OS remains the hard gate afterwards: revoking the runtime permission makes
the tool fail `permission-denied` even when the device remembers the answer.
Actions with no runtime permission, such as the torch or the alarm, rely on the
agent approval alone.

A note reminder is a doze-safe inexact alarm. The app does not ask for the
exact-alarm special access, so a reminder can arrive late.

## Verifying on Android

The device checklist in the pull request for the Android lane uses:

```bash
adb shell dumpsys alarm                       # alarm_set, timer_start
adb shell dumpsys activity activities         # call_place, navigate, share_text, payment_upi
adb exec-out screencap -p > composer.png      # message_compose, email_compose
adb shell content query --uri content://com.android.calendar/events
adb shell dumpsys camera                      # flashlight_set
adb shell dumpsys audio                       # volume_set
adb shell dumpsys clipboard                   # clipboard_read, clipboard_write
adb logcat -s CottageDeviceActions             # plugin failures only
```
