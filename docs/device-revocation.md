# Device revocation

Status: client contract for real revocation. Any change to the bytes, fields,
or flags the client depends on requires a new version, not an edit.

## Goal

A device removed from the device list stops syncing and writing once every
configured relay requires a device certificate (`enforced: true`). Before
enforcement, removal deletes the device's sign-in sessions and records the
removal in the synced device list; the device can keep syncing with the Account
Secret, and removal does not take back chats it already has. Other devices keep
syncing, no history is lost, and re-linking works. Already-downloaded chats stay
on the removed device, the same way a WhatsApp logout keeps local messages.

Non-goals: rotating the Evolu owner, re-encrypting history, or taking back the
Account Secret. Removal is **per device credential**. A device that still holds
the Account Secret can restore with the recovery key or enroll a new device key.
The copy must say that plainly.

## Why connection gating

Every device shares one Account Secret, so one OwnerId, encryption key, write
key, and relay auth key. The relay only sees the OwnerId and the write key.
Rotating the Evolu owner changes the OwnerId and breaks sync identity. The only
per-device identity that already exists is the install's Ed25519 device keypair.

The relay admits a connection only when the device presents a signed certificate
for its device key, and binds the connection to one OwnerId captured at
handshake. The broadcast path only sends. A socket that was already subscribed
can receive changes for at most one heartbeat after its device is revoked:
revocation is applied by the one-heartbeat revalidation (and when the connection
serves a request), not by the broadcast itself. An idle revoked subscriber
therefore stops receiving new changes within one heartbeat.

## Device certificate

The device receives an opaque `dc1.` certificate for its device key. It puts the
certificate in the relay URL path and never signs or verifies it. The
certificate carries the key id, an `issuedAt` and a `notAfter` lifetime, and a
bound OwnerId; the client treats the signed bytes as opaque.

## Client behavior

- Store `{ cert, notAfter, kid }` in IndexedDB under `deviceCert:<userId>`, in
  the same account-scoped store as the device key.
- Before creating the Evolu runtime, load the device key and mint or refresh the
  certificate. Refresh when `notAfter - now < 10 min`.
- Build the relay URL with `new URL(cert, base)` semantics, not string
  concatenation: the normalized base ends in `/`, so `<base>/<cert>` would
  produce `//dc1...`.
- On a revoked response from certificate refresh, or a revoked status result,
  show "This device was removed" and dispose the runtime.
- Check device status on app open **and** after any relay WebSocket failure,
  because the browser cannot read the relay's 401 reason.
- A clock-skew response retries once with the corrected server time.
- Removal writes the Evolu `revokedAt` row as a display cache. The server
  registry is the authority; a removed device still holding the write key can
  rewrite the synced row.
- Re-linking a removed install must mint a **new** device key. Reusing the
  stored key keeps the tombstoned `deviceId`; the old row stays revoked and the
  new row is appended.
- The native Sessions sheet lists sign-in sessions and can revoke every
  non-current row.
- The native shell holds the session token, but the device key lives in the
  webview. The webview prepares the authenticated request; the shell only
  forwards the HTTP call with the bearer token.

## Flags

- The client always presents a certificate; an `off` or `optional` relay
  accepts it. There is no client opt-out.
- Client copy flips only when the certificate response says `enforced: true`.
- `optional` is audit-only. It must never be described as enforcement.
- The certificate TTL is 24 h at most; the relay rejects a longer lifetime.

## What the client can expect from a relay

| Certificate | Device  | Owner   | OwnerId match | Relay mode   | Result              |
| ----------- | ------- | ------- | ------------- | ------------ | ------------------- |
| valid       | active  | active  | yes           | any          | admit, bind         |
| valid       | active  | active  | no            | any          | reject frame, close |
| valid       | revoked | active  | yes           | any          | reject              |
| valid       | active  | blocked | —             | any          | reject              |
| invalid     | —       | —       | —             | required     | reject              |
| missing     | —       | —       | —             | required     | reject              |
| missing     | —       | —       | —             | optional/off | admit (legacy)      |

## Copy

Before enforcement (`enforced: false`):

> Removing a device deletes its sign-in sessions and records the removal in the
> device list. It does not stop the device syncing on this account or take back
> chats it already has; until its Account Secret is deleted, the device can keep
> syncing and sign in again. Only deleting the Account Secret on that device
> stops it.

After enforcement (`enforced: true`):

> Removing a device stops it syncing and sending. It keeps the chats already
> downloaded on it. It does not change your Account Secret or recovery key, so
> someone who has those can still restore the account on a new device.

Removed-device screen:

> This device was removed. This device stopped syncing. Chats already here
> stay readable. Your Account Secret and recovery key are unchanged.

## Residual limits

- Removal is per device credential, not per account. A device that holds the
  Account Secret can enroll a new device key and return.
- Removal does not invalidate the Account Secret or recovery key.
- Local chats on the removed device remain until that device deletes them.
- The certificate is a low-sensitivity bearer capability: it grants ciphertext
  sync, the same class as the OwnerId. Keep it out of logs.
- A desktop app left open past `notAfter` loses sync until it refreshes; the
  client refreshes and recreates the runtime on a relay 401/403.
- In `off`/`optional`, a certificate-less connection keeps today's behavior and
  can still name any owner; `required` is what closes the cross-owner read hole.
