# Phone remote control

Cottage lets a linked phone, web tab, or desktop act as a **controller** for a
conversation, while an online **desktop host** runs the agent turn. The
transcript and conversation context sync through Evolu. Workspace files, the
shell, SSH keys, and model credentials stay on the desktop host.

This page describes the client product behavior, the end-to-end protocol, push
notices, privacy limits, and the local test harness. Hosted relay and push
services and their deployment are outside this repository; only the client
behavior and protocol shape the client relies on are documented here.

## Architecture

```text
Controller (phone, web tab, or desktop)          Desktop host (Cottage app open)
        |                                                     |
        | outbound HTTPS/WSS                                  | outbound HTTPS/WSS
        |  /control/v1                                        |  /control/v1
        +--------------------------+--------------------------+
                                   |
                                   v
                    Control relay (account-scoped, opaque frames)
                                   |
                                   +--> routes frames only between
                                        devices of the same account

Desktop host ---> local agent runtime
             ---> SSH targets reachable from the desktop

Push service ---> APNs / FCM ---> phone notification (generic copy, chat route)
```

- Every connection is outbound from the device to the relay. No inbound port
  is opened on the desktop, and devices do not connect to each other directly.
- The relay routes opaque payloads only between devices owned by the same
  account. It does not receive the encryption keys or read inner requests.
- The push service stores device push tokens per account and sends fixed,
  generic notifications through APNs or FCM. It is independent of the relay
  and never receives chat content.
- The desktop host owns execution: the local runtime, project folders, shell,
  SSH keys, and model credentials. A controller sends encrypted requests and
  renders replies and events.

## Product behavior

### Chats, devices, and execution targets

- **All chats sync through Evolu.** Conversation metadata, messages, and
  execution-target selection sync across linked account devices. A turn run on
  a desktop host writes its user and assistant messages to the synced
  conversation, so every linked device sees the same transcript and context.
- **Every conversation chooses an execution device.** The chosen device is
  stored on the conversation as `executionDeviceId`. NULL or a blank value, or
  this device's own device id, selects the local current-device target; local
  selections are stored as NULL. The literal string `local` is not a reserved
  value: it decodes as a host device id. An SSH target is encoded as
  `ssh:<desktopId>:<alias>` and is nested under that desktop host. The
  execution-device pill sits in the top-right chat header controls on phone and
  desktop, keeping the composer toolbar for model, thinking, and send actions;
  it opens a right-anchored list below the header.
- **Hosts and controllers are roles, not separate accounts.** A native desktop
  or phone shell can host turns while the app is active. A controller can be
  the phone app, a linked desktop, or the web tab. The web tab is
  **chat-only locally**: it can be selected as the conversation's execution
  target for local chat, but it cannot run an agent turn without an online
  host.
- **Linked account devices have names.** The device picker lists active,
  non-revoked linked devices. A device label can be renamed (up to 100
  characters); a missing or blank label falls back to a short device id.
- **Offline devices stay visible but disabled.** The picker lists them with
  their stored names and rejects selection until they reconnect. Exact state
  copy:
  - Web local target: row shows `Chat only`; selecting it chats locally
    without agent turns.
  - Offline device: row shows `Offline`; its title and accessible label carry
    `Offline. Open Cottage on this device to run turns here.`
  - SSH alias under an offline desktop: row shows `Offline`; its title and
    accessible label carry `Offline. Its desktop host is offline.`
- **Mid-chat switches do not move workspace state.** Changing the execution
  device during a conversation leaves the synced transcript and context
  available to the next turn, but workspace files, shell state, and project
  folders stay on the previous device. The header notice shows: `Workspace state
  stays on the previous device. The next prompt runs on the new one.` A
  malformed or unreachable SSH target blocks sends rather than running locally.
- **A blocked target greys the console.** When the selected device is offline
  or unavailable, the composer disables its field and tools while the tray
  pickers stay live. The tray shows the state in the controls: the device pill
  adds `Offline` or `Unavailable`. Titles and accessibility labels carry the
  full reason.
- **Project folders are per device.** A project's workspace folder is stored
  in local device storage for that device and is not synced. The same project
  can point at a different folder on each device.
- **Conversations can run without a project.** Every valid execution target
  offers `No project`. A conversation without a project runs in the host's
  per-conversation app-managed folder: the host's local data folder keyed by
  conversation id on a linked desktop or phone host, or
  `$HOME/.cottage/workspaces/<conversationId>` created by the SSH helper. The
  same conversation reuses its folder on later turns and reconnect; different
  conversations stay isolated. An explicit project folder is used unchanged.
  Invalid, offline, or unavailable targets still block the send and never fall
  back to a local run.
- **SSH targets are listed by the desktop host.** `ssh.list` returns aliases,
  hostnames, users, and ports known to the host. SSH keys and model
  credentials never leave the desktop host; a controller never receives them.
- **A controller can manage SSH hosts on an online desktop host.** `ssh.add`
  validates `alias`, `hostname`, optional `user`, and optional `port` (default
  22), refuses an alias already present case-insensitively, and appends one
  fixed `Host` block to the desktop's `~/.ssh/config`. It never accepts
  arbitrary SSH options, runs shell commands, resolves host keys, or returns
  keys. `ssh.setup` confirms the alias exists in that config, installs or
  refreshes the bundled remote helper on it, and starts the helper daemon. No
  conversation is required and sessions or transcripts are left untouched.
  Both requests travel encrypted over the existing control channel, so the
  relay contract is unchanged.
- **Older desktop hosts reject unknown request kinds.** A desktop build that
  predates `ssh.add` or `ssh.setup` answers with error code `unsupported`. The
  controller should tell the user to update the desktop app rather than retry
  or fabricate success.
- **Host availability matters.** A desktop host must stay awake with the
  Cottage app running to serve turns. A phone host serves only while the app is
  in the foreground; background hosting is not provided.

### Approvals

- An agent tool that needs confirmation raises an approval request from the
  host to the controller. The prompt includes the conversation id, approval
  request id, tool name, summary, and options.
- The first reply wins, whether it comes from the controller or from the
  desktop host's own UI. A later reply returns an error with code
  `already_resolved`; the host UI remains the fallback when no controller
  answers.
- A resolved approval is broadcast to connected controllers with
  `session.approval_resolved`, and pending approvals are included in
  `session.snapshot` after a reconnect.

## End-to-end control protocol (v1)

### Keys and handshake

- Each device has a static X25519 key pair. The 32-byte raw public key is
  stored base64url-encoded (43 characters, unpadded) in the synced Evolu
  `device.controlKey` field. The private key is local to the device and is
  never synced or sent to the relay.
- A controller starts a secure session with `hs1` and the host answers with
  `hs2`. Both are JSON objects carried base64url-encoded inside relay frame
  payloads:
  - `hs1`: `{ "t": "hs1", "v": 1, "from": "<controller>", "to": "<host>", "ephemeral": "<43-char X25519 public key>" }`
  - `hs2`: the reverse direction, with the host's ephemeral public key.
- The four Diffie-Hellman outputs are combined in contract order:
  `es = X25519(initiator ephemeral, responder static)`,
  `ss = X25519(initiator static, responder static)`,
  `ee = X25519(initiator ephemeral, responder ephemeral)`,
  `se = X25519(responder ephemeral, initiator static)`.
  `ikm = es || ss || ee || se` (128 bytes).
- `salt = SHA256(UTF8("confide-control-v1|" + initiator + "|" + responder))`
  and `info = UTF8("confide-control/session/v1")`. HKDF-SHA256 expands to 64
  bytes: `key_i2r` is the first 32 bytes and `key_r2i` is the last 32 bytes.
  Low-order and all-zero X25519 outputs are rejected.
- Application messages are sealed as
  `{ "t": "msg", "v": 1, "n": "<12-byte nonce>", "c": "<ciphertext||tag>" }`
  using AES-256-GCM. The authenticated data is
  `UTF8("confide-control-v1|" + sender + "|" + receiver + "|" + decimal(seq))`.
- Sequence numbers start at 1 in each direction and increase strictly by one.
  The first inner message in each direction is
  `{ "v": 1, "seq": 1, "kind": "ready" }`. Malformed messages, replayed or
  skipped sequence numbers, and AEAD failures are rejected.
- `ready` is exchanged before application traffic. A new handshake resets the
  sequence counters and derives fresh keys. On reconnect the controller starts
  a new `hs1`/`hs2` handshake, sends `ready` again with `seq = 1`, and then
  re-requests `sessions.list` and `session.snapshot`. No application messages
  are queued while offline; a send while disconnected fails and can be retried
  on the next send.
- Relay frame payloads are limited to 262144 characters, a relay frame to
  524288 bytes, and an unfinished handshake times out after 10 seconds.

### Inner messages

Controllers send encrypted requests with a `requestId`; hosts answer with a
`reply` carrying `ok: true` and a `result`, or `ok: false` and an error code and
message. Requests and results:

| Request | Result |
| --- | --- |
| `sessions.list` | `{ sessions: HostSessionSummary[] }` |
| `session.snapshot { conversationId }` | `SessionSnapshot` with bounded events (at most 200) and pending approvals |
| `session.prompt { conversationId, text, images? }` | `{ accepted: true }` |
| `session.cancel { conversationId }` | `{ cancelled: true }` |
| `session.approval_reply { conversationId, approvalRequestId, confirmed, remember }` | `{ ok: true }`, or an error such as `already_resolved` |
| `ssh.list` | `{ hosts: [{ alias, hostname, user, port }] }` |
| `ssh.add { alias, hostname, user?, port? }` | `{ host: { alias, hostname, user, port } }` |
| `ssh.setup { alias }` | `{ ready: true }` |
| `session.start { conversationId, workspaceRoot?, sshAlias?, instructions?, model?, reasoningEffort? }` | `{ started: true, hostKind, hostAlias }` |

`workspaceRoot` is optional and is never treated as a chosen project when it is
blank. Omitted, `null`, or whitespace-only `workspaceRoot` makes the host open
its per-conversation app-managed folder: the linked host's local data folder,
or, for an SSH target, `$HOME/.cottage/workspaces/<conversationId>` created and
validated by the helper. A non-blank string selects that explicit project folder
unchanged. A non-string `workspaceRoot` is rejected: the linked-host adapter
returns `invalid_payload`, while the SSH adapter returns `invalid_input`. A
no-project SSH `session.start` against an older peer desktop host may fail with
the existing host error; that failure never runs the turn locally.

`ssh.add` errors use `host-exists`, `host-alias-invalid`,
`host-hostname-invalid`, `host-user-invalid`, `host-port-invalid`,
`host-config-read`, or `host-config-write`. `ssh.setup` errors use
`host-not-found`, `host-alias-invalid`, `host-config-read`, or
`host-install-failed`, each with a short message and no secrets.

`HostSessionSummary` contains `conversationId`, `title`, `status`
(`idle`, `running`, `needs_approval`, `failed`, or `stopped`), `hostKind`
(`local` or `ssh`), `hostAlias`, and `projectId`.

Hosts send unsolicited encrypted messages for live updates: `session.event`
(with `conversationId`, an event, and a per-conversation `eventSeq`),
`session.approval_request`, `session.approval_resolved`, and `session.state`.
A controller persists the user prompt once; the host persists assistant
output, so live events and synced history reconcile without duplicating rows.

### Relay transport

- The client connects over WSS to the control relay, sends a first `hello`
  message with its device id, account bearer token, and capability flags, and
  receives a `welcome` listing other online devices of the same account.
- Connect and disconnect presence updates reach the account's other devices.
  A frame carries an opaque base64url payload addressed to another device of
  the same account; the relay forwards it and acknowledges the sender. An
  offline target, or a target owned by another account, is rejected as
  `offline`.
- Invalid or expired tokens close the connection; the client signs in again
  and reconnects.
- The relay sees handshake public values, sealed envelopes, device ids,
  routing metadata, frame sizes, and timing. It cannot derive session keys or
  read inner plaintext.

## Push notifications

### Events and copy

Notifications describe remote-control events and carry only fixed generic copy
and no chat text, prompt, model output, or tool content:

| Event | Title | Body |
| --- | --- | --- |
| `reply_done` | `Cottage` | `A reply is ready.` |
| `approval_needed` | `Cottage` | `An agent is waiting for approval.` |
| `run_failed` | `Cottage` | `A run failed on your device.` |
| `device_offline` | `Cottage` | `A device went offline.` |

`device_offline` is reserved: v1 clients and adapters do not emit it.

Each alert carries data `{ "route": "chat", "conversationId": "...", "event": "..." }`.
Tapping the notification opens that conversation through the app scheme
`ai.cottage.app://chat/<conversationId>`. A tap that arrives before sign-in is
stashed and opened after authentication.

### Registration and lifecycle

- The client registers a device push token by calling `POST {pushOrigin}/push/token`
  with bearer auth and `{ deviceId, platform: "ios" | "android", token }`.
  `DELETE {pushOrigin}/push/token` with `{ deviceId, token, platform? }`
  removes it.
- On mobile, sign-in and device readiness request permission and a native push
  token, then register it. An unchanged token is not re-submitted on restart.
  Token rotation deletes the old registration before posting the new one.
- Sign-out, device unlinking, and device revocation delete the stored
  registration. A cold-start auth-loading state never deletes it; only an
  observed sign-in followed by sign-out (or revocation) deletes it.
- While the app is in the foreground, an incoming notification is suppressed:
  no banner and no navigation. A validated target is still handed to the
  in-app handler so state can update.

### Native delivery status

- The TypeScript push service, token API client, foreground suppression, and
  deep-link parsing are implemented and tested.
- Native token acquisition and OS notification delegates are **not wired in
  this tree yet**. In `src-tauri/src/push.rs`, `push_request_permission` and
  `push_get_token` return status `unavailable` with reason
  `native_push_not_configured` on mobile builds and status `unsupported` with
  reason `mobile_only` on non-mobile builds (desktop). No push token is
  fabricated. The foreground state and notification decision commands
  (`push_set_foreground`, `push_handle_notification`), the cold-start
  launch-target drain, and the chat deep-link and notification-target parsers
  are implemented and unit-tested. On web, the TypeScript push service skips
  registration with reason `unsupported_platform`.
- Live APNs and FCM delivery is not verified here; no platform credentials are
  present in this repository. The local smoke harness uses only the `log`
  provider and never contacts Apple or Google.
- The client's push registration sends the short-lived entitlement token from
  its `TokenProvider`. No live provider is verified in this tree.

## Linking and naming devices

1. Link a new device from a device that already holds the account, or recover
   the account on a fresh device. Linked devices share the Evolu device table
   and receive each other's public control key in `device.controlKey`.
2. Rename a linked device in the device list (up to 100 characters). The
   execution-device picker uses that label.
3. In a conversation, choose an online device (or an SSH alias under a linked
   desktop) as the execution device. The web tab can select itself as a
   chat-only target; agent turns still need an online host.
4. Keep the host app awake and in the foreground on phones. If the host
   disconnects, the picker marks it offline and a pending send fails rather
   than queueing.

## Security, privacy, and limits

- **Account-scoped routing.** The relay binds every socket to one account
  owner. Presence and frames only reach online devices with the same owner; a
  request aimed at another owner's device is rejected as `offline` and never
  routed. There is no cross-owner discovery or forwarding.
- **Relay visibility.** The relay can see device ids, account claims, online
  presence, frame routing, sizes, and timing, plus handshake public values and
  sealed envelopes. It cannot read inner requests, prompts, replies, events,
  or workspace data, and it never receives static private keys or session keys.
- **No sensitive logs.** The relay and push services never log tokens, payloads,
  or frame JSON; logs contain only event metadata such as an owner hash prefix,
  device id, platform, and outcome. They never log bearer tokens, push tokens,
  notification titles, bodies, data, conversation ids, or sender device ids.
- **Revocation and token deletion caveat.** v1 has no separate server-side
  "revoked device" state. A revoked or signed-out client deletes its push
  registration when it can reach the push service; a device that is revoked
  while offline cannot delete its row until it reconnects with valid
  credentials. Account tokens are short-lived and invalidated when a device is
  revoked, so a revoked client must sign in again.
- **Offline delivery.** The relay is not a queue. Frames to offline devices
  are rejected as `offline` and dropped. After reconnect the controller
  re-requests a fresh session snapshot; no encrypted messages are buffered by
  the relay.
- **Push content.** Notifications contain only fixed generic copy and a chat
  route with conversation id and event. Chat text and prompts never pass
  through the push service to APNs or FCM. A lock screen therefore shows only
  generic wording such as "A reply is ready."
- **Host and platform limits.** Desktop hosts must stay awake with the app
  running. Phone hosts work only while the app is foreground. Web tabs cannot
  run agent turns locally. Mid-conversation execution-device switches sync the
  transcript but not workspace files, shell state, or folders. SSH keys and
  model credentials stay on the desktop host. A no-project SSH workspace grant
  covers only `$HOME/.cottage/workspaces/<conversationId>`, and the conversation
  id is validated before any directory is created.
- **Native push is unverified here.** Live APNs/FCM delivery and
  physical-device notification behavior are not proven by the local smoke
  harness.

## Tests and local smoke harness

Run commands from the repository root. The harness needs no production
credentials and binds localhost only.

```bash
bun install
bun run phone-control:smoke
bun run phone-control:smoke:test
bun test src/m1/control
bun test src/m1/push
bun run typecheck
bash scripts/check-boundaries.sh
```

`bun run phone-control:smoke` starts local in-process stubs for the relay and
push endpoints, then runs real WebSocket peers over localhost: the real
`ControlRelayClient` as the controller, a small protocol host peer in the
harness, and a second host peer owned by another account. It checks:

- hello authentication, welcome and same-account presence, and invisibility of
  another owner's device,
- `hs1`/`hs2` handshake, `ready`, encrypted `sessions.list` and
  `session.prompt` request/reply, and host decryption of the prompt,
- relay wire opacity: captured payloads decode only to `hs1`, `hs2`, or sealed
  `{t:"msg",v,n,c}` envelopes, and never contain the prompt or request kind,
- cross-owner isolation: a request to another owner's device fails `offline`
  and the other host receives no application request,
- push stub contract checks: bearer auth, sender exclusion, owner scoping,
  fixed generic copy, chat-route data, and registration deletion,
- push log privacy: log entries contain only `event`, an 8-character owner
  hash, `deviceId`, and `platform`, with no tokens, chat text, conversation
  ids, or copy.

The push portion of the harness exercises only the local stub in
`scripts/phone-control-smoke/pushStub.ts` over HTTP; it does not run the
`src/m1/push` registration service or token API client. Those are covered by
`bun test src/m1/push`.

The harness uses harness-owned stubs only; it does not run a deployed relay or
push service, APNs, FCM, a Tauri desktop host, or a real phone. It proves the
client protocol and the contract subset encoded in those stubs over real
localhost HTTP and WebSocket transport. It does not prove a live deployment,
TLS, native push wiring, OS notification behavior, or real-device host
lifecycles.
