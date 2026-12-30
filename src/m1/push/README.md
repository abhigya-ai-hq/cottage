# Mobile push registration and deep links

This directory holds the framework-free push service used by the app shell on
mobile, plus its Tauri bridge adapter.

## Flow

- On sign-in and device readiness, the service requests notification permission
  and a device push token from the native bridge, then calls
  `POST {pushOrigin}/push/token` with the account bearer token:
  `{ "deviceId", "platform": "ios" | "android", "token" }`.
- The last acknowledged registration is stored locally under
  `cottage.push.registration.v1`. An unchanged token is not resubmitted on
  restart.
- Sign-out, device revocation, and token rotation call
  `DELETE {pushOrigin}/push/token` for the stored registration. Rotation also
  posts the replacement token.
- While the app is foreground, incoming notifications are suppressed: no banner
  and no navigation. A validated target is passed to the in-app handler so
  state can still update.
- Notification taps and chat deep links route to the conversation through
  `conversationEntry`. The app scheme is `ai.cottage.app`, so chat links are
  `ai.cottage.app://chat/<conversationId>`. Notification data is
  `{ "route": "chat", "conversationId": "...", "event": "reply_done" | "approval_needed" | "run_failed" | "device_offline" }`.
- A tap arriving before sign-in is stashed and opened once auth is signed in.
  Auth loading never deletes a stored registration; only an observed sign-in
  followed by sign-out, or revocation, deletes it.

## Configuration

`VITE_PUSH_URL` sets the push service origin. When absent, the client uses the
same-origin path `/push/token`; on native webviews a relative path is anchored
at the app origin via `resolveServiceUrl`.

## Native bridge and platform requirements

The Tauri commands live in `src-tauri/src/push.rs` and are registered in every
shell in `src-tauri/src/lib.rs`:

- `push_request_permission`
- `push_get_token`
- `push_set_foreground`
- `push_handle_notification`
- `push_take_launch_target`

Events: `push://notification`, `push://notification-tapped`,
`push://token-refresh` (payload string token or `{ token }`), and the existing
`deep-link-received`. The first launch-target take marks the webview attached;
warm chat links after that are delivered live and never stored for the next
cold start.

Desktop and web are no-ops. Mobile builds currently compile the same commands
as clean stubs that return `unavailable` (`native_push_not_configured`). No
token is ever fabricated; live APNs/FCM delivery is **not** wired or verified
in this tree yet. Native delivery still needs the platform notification
integration:

- **iOS**: a Push Notifications entitlement (`aps-environment`),
  `UIBackgroundModes` containing `remote-notification`, and a native
  notification delegate that requests authorization, calls
  `registerForRemoteNotifications`, forwards
  `didRegisterForRemoteNotificationsWithDeviceToken` through the command/event
  bridge, and reports notification taps with their data.
- **Android**: a Firebase project and `google-services.json`, the Firebase
  Messaging SDK, the `POST_NOTIFICATIONS` runtime permission, a notification
  channel, and a `FirebaseMessagingService` that forwards refreshed tokens and
  tap extras through the command/event bridge.
