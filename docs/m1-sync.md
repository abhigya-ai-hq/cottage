# M1 Evolu sync

M1 syncs encrypted conversation history through the Cottage relay. The web
client owns a random **Account Secret**, seals it in an opaque account envelope
on the envelope service, and keeps the Account Secret in IndexedDB for the
signed-in account. The user-held **recovery key** unlocks that envelope on a
fresh device. The relay sees the owner ID and encrypted changes; the envelope
service sees only a locator and sealed bytes. Neither sees the recovery key, the
Account Secret, prompts, or replies.

Email/password sign-in is part of the merged M1 web gate (PR #23). This document
describes the sync layer added on top of it. The Tauri shell uses the native
device flow for auth and the same Evolu runtime for sync; on that origin Evolu
runs its single-tab dedicated-worker polyfill because WKWebView cannot register
a native `SharedWorker` for a custom-scheme origin.

## Key hierarchy

```
recovery key (random 256-bit, user-held)
        │ HKDF "envelope-locator/v1"
        ├──────────────▶ envelope locator (relay lookup only)
        │ Argon2id
        ▼
       KEK ──unlocks──▶ account envelope v1 (opaque, on the envelope service)
                             │ unwraps to
                             ▼
                    Account Secret (random 32 bytes)
                             │ HKDF
              ┌──────────────┼──────────────┐
              ▼              ▼              ▼
     Evolu owner secret  Account signing key  relayAuthKey
     (OwnerId,            (signs device list)  (owner proof)
      EncryptionKey,
      WriteKey via SLIP-21)
```

The recovery key is **not** the Evolu owner secret and is **not** a password.
Rotating it rewraps the same Account Secret, so history is never re-encrypted.
The Account Secret is random and independent of the recovery key.

### Recovery key

- 32 random bytes, displayed once as base58. The payload is
  `32 key bytes || first 4 bytes of SHA-256(0x01 || key)`; decoding rejects a bad
  checksum before any Argon2id work.
- The UI renders it in four-character blocks with a copy action and requires an
  explicit "I saved it" confirmation. It is never stored in IndexedDB,
  localStorage, a cookie, a log, or on any service.
- Losing the recovery key and all devices is unrecoverable. Support cannot
  recover it.

### Locator

```
locatorBytes = HKDF-SHA256(
  salt = 32 zero bytes,
  ikm  = the 32 raw recovery-key bytes,
  info = "envelope-locator/v1",
  L    = 32)
locator = base64url(locatorBytes)  // 43 chars, no padding
```

Only the locator and the sealed envelope bytes leave the device. The locator is
a bearer capability, not the OwnerId and not key material.

### Envelope v1

The envelope is exactly 131 bytes and is stored byte-for-byte by the service:

|  Offset | Size | Field                                                       |
| ------: | ---: | ----------------------------------------------------------- |
|       0 |    1 | `version` u8 = `1`                                          |
|       1 |    1 | `kdfId` u8 = `1` (Argon2id)                                 |
|       2 |   16 | Argon2 salt                                                 |
|      18 |    4 | Argon2 `m` u32 big-endian = `19456`                         |
|      22 |    4 | Argon2 `t` u32 big-endian = `2`                             |
|      26 |    1 | Argon2 `p` = `1`                                            |
|      27 |   32 | locator, raw bytes                                          |
|      59 |   24 | XChaCha20-Poly1305 nonce                                    |
|      83 |   48 | ciphertext of the 32-byte Account Secret (32 + 16-byte tag) |
| **131** |      | **total**                                                   |

Bytes `0..58` (59 bytes: version through locator) are the AEAD associated data.
The nonce follows the header. A one-bit change anywhere in the header makes
decryption fail. Re-wrapping with a new recovery key produces a new salt,
locator, nonce, and ciphertext.

The fixed test vector is in `src/m1/accountSecret.test.ts`:

```text
0101404142434445464748494a4b4c4d4e4f00004c0000000002011c848cf57b12f0af9b11ca29b6c62996252323bc58d7ac3a02d5cc59bf3558ef505152535455565758595a5b5c5d5e5f606162636465666703f25107dde021bb4c09ab79725a113be3a1746b0ac46f44dc2582ae7a0390e3f248c5784caed49bdaa488d7b5887313
```

### Derivations

All HKDF calls use SHA-256 with a 32-zero-byte salt and a 32-byte output:

- `evolu-owner/v1` → Evolu `OwnerSecret` → `createAppOwner` (OwnerId,
  EncryptionKey, WriteKey).
- `account-signing/v1` → Ed25519 seed that signs device credentials.
- `relay-auth/v1` → Ed25519 seed for the relay registration proof
  (`relayAuthKey`).
- `confide/tinfoil-cache-secret/v1` → 64 lowercase hex Tinfoil prompt-cache
  namespace (`deriveTinfoilCacheSecret`); memory only.

`KEK = Argon2id(password = raw 32 recovery-key bytes, salt/m/t/p from the
header)`. The recovery key is never used as a password string.

## Local storage

- The Account Secret is stored in the `cottage-m1-owner` IndexedDB database,
  object store `owner`, under the account-scoped key
  `accountSecret:<authUserId>`. The record is `{ userId, wrappedSecret,
  wrappingKey, locator, envelopeVersion, pinnedEnvelopeVersion, retiredLocator?,
  createdAt, acknowledgedAt }`. `wrappedSecret` is `{ v: 1, iv, ct }`: the 32
  secret bytes sealed with AES-GCM-256, base64url. `wrappingKey` is the
  non-extractable `CryptoKey` that opens them, written in the same record so one
  put stores the key and its ciphertext or neither. A fresh wrapping key is
  generated when the record is first sealed (creation, or the upgrade of a
  plaintext record); later writes reuse it. `pinnedEnvelopeVersion` is the
  highest envelope version this device has successfully stored or opened for
  that account. On a record created by device linking, `locator` and
  `envelopeVersion` are `null` and `pinnedEnvelopeVersion` is `0`, because that
  device has no recovery key or envelope to pin. `retiredLocator` appears only
  while a rotation has moved the record but has not yet confirmed that the
  previous envelope was removed; it is written in the same put as the move, it
  is rejected on a linked record, and it never equals `locator`.
- The stored record no longer contains a plaintext secret **field**. A copy of
  the stored value yields a nonce, a ciphertext and an opaque handle, and
  `crypto.subtle.exportKey` and `wrapKey` fail on the handle because it was
  generated with `extractable: false`. That is the whole guarantee. Whether a
  copy of the browser **profile** can use the handle is up to the user agent:
  WebCrypto leaves key storage to the implementation, and Firefox does not bind a
  non-extractable IndexedDB key to the profile, so a copied profile opened at the
  same origin can use it (Mozilla bug 1556794, still open; reproduced in Chromium
  74). The seal closes the plainly-readable value, not the disk/profile gap.
  Script running in the unlocked origin can also still ask the browser to
  decrypt. At-rest protection against a profile copy needs a user passphrase,
  WebAuthn PRF, or a native keychain-held key; none of those is implemented.
- A record written by an earlier build holds `accountSecret` as plaintext. It is
  upgraded on the next read: the sealed copy is written to the transient
  `accountSecret.upgrading:<authUserId>` key, read back and opened, and only then
  does it replace the plaintext record at the account key. The upgrade is a
  logical overwrite, not a secure erase: IndexedDB keeps superseded values in its
  backing store until compaction, and this database does not enable
  `secure_delete` (the Evolu database does). A browser that cannot create or read
  back a wrapping key **in this session** keeps the plaintext record. A key that
  is accepted but not durable across restarts or profile moves leaves a record
  that will not open; once the upgrade has deleted the plaintext, recovery then
  needs the recovery key or a re-link.
- `create()` seals a new record, writes it, then reads it back, opens it and
  compares the bytes before reporting success. If the handle did not survive the
  write, it replaces the record with the plaintext form and reports the
  downgrade, so a new workspace is not created over a record that cannot open
  later. The same read-back gates the upgrade above.
- `load()` deletes a staging copy beside a sealed record: `upgrade()` always
  writes staging before the primary and removes it after both reads verify, so
  such a copy is provably stale. If the primary no longer opens, `load()` falls
  back to the staging copy an interrupted upgrade left behind and restores the
  primary from it.
- The Ed25519 device key (`deviceKey:<authUserId>`), the envelope locator and
  the instruction preference are not sealed. The locator is a bearer pointer: it
  is both the fetch and the delete capability for that account's envelope, so
  anyone holding it can retrieve or remove the envelope.
- There is no localStorage, cookie, server, or log copy. The recovery key is
  never stored at all after it is shown.
- A record whose `userId` is missing or different, or whose secret/locator is
  malformed, fails closed with "Stored account secret is invalid". It never
  silently creates a new owner. A sealed record that carries a plaintext secret
  as well is rejected rather than resolved.
- If IndexedDB is unavailable, M1 fails closed with a visible error. It does not
  create an ephemeral owner that would lose history.
- Sign-out disposes the in-memory Evolu runtime immediately. The account-scoped
  Account Secret remains so the same account can return; another account cannot
  read it.
- The per-install Ed25519 device private seed is stored under the account-scoped
  key `deviceKey:<authUserId>` in the same IndexedDB store, unsealed. It never
  leaves the device and is not part of any sync or envelope request.

## Enrollment

1. Generate the 32-byte Account Secret and 32-byte recovery key.
2. Derive the locator from the recovery key and seal envelope v1.
3. Store the sealed envelope at its locator. The client retries a retryable
   failure once.
4. Only after the store succeeds, save the Account Secret record
   (unacknowledged) and show the recovery key once.
5. Require the "I saved it" confirmation, then mark the record acknowledged and
   open the local workspace. Relay admission runs in the background and only
   controls sync.

If the store fails, the recovery key stays visible, the screen shows the
distinct service error and a retry action, and confirmation is disabled. No
workspace is opened and no owner is remembered until the envelope is stored. A
reload before
confirmation shows "Recovery key not confirmed"; the key is not shown again, and
the user can continue only if they stored it or start over.

## Restore (no peer online)

1. Decode and checksum the recovery key. A bad checksum fails before any KDF
   work.
2. Derive the locator and read every configured envelope service.
3. Compare the highest available version with this account's persisted pin. If
   only versions below the pin exist, fail closed with a distinct rollback
   error. The client never opens or restores an envelope below the pin.
4. Sort by envelope version descending. Open the highest version at or above
   the pin that unwraps. If a higher version was present but failed, the restore
   still succeeds on the lower valid version, returns a tampering signal, and
   the UI shows a warning naming the failed higher version.
5. Derive the Evolu owner from the Account Secret, save the account-scoped
   record with `pinnedEnvelopeVersion` set to the highest version successfully
   opened (monotonic, never lowered), and continue to relay admission and sync
   from zero.

Distinct fail-closed errors: bad checksum, invalid recovery key, envelope not
found, wrong key (AEAD failure), invalid/tampered header or unsupported
version/KDF, envelope rollback below the pin, service
unavailable/rate-limited/misdirected, and a stale or conflicting version on
write. A failed restore **never** creates a new owner.

If this device's stored record cannot be read — a lost or moved browser key
store, or a sealed record that no longer opens — restore is blocked before any
envelope is opened, because the client will not replace a record it cannot read.
The envelope itself is unaffected. **Start over** on the "Stored account secret
is invalid" screen deletes only this account's local record, after which the same
recovery key restores the account. That reset is the supported workaround until
the client can recover in place.

The envelope path needs no signed-in account session. History sync additionally
needs a durable relay registration record; if every relay has lost it, a new
signed-in registration is required (R9).

## Rotation

Rotation re-wraps the same Account Secret under a new recovery key. The locator
is derived from the key, so a new key is a new locator rather than a new version
at the old one: the new envelope is a version-1 envelope at the new locator, and
the old locator is retired. The Account Secret never changes, so the Evolu
owner, relay registration and running runtime are untouched and history is
never re-encrypted.

1. Generate a 32-byte recovery key and derive its locator.
2. Seal envelope v1 for the same Account Secret and write it to every configured
   service. Replication is decided by the read-back in step 3, not by the write
   response: a service that reports success without storing the envelope is
   reported as missing. `retryReplication` re-writes, re-reads and reports the
   services that remain missing.
3. Read back every stored candidate, open it with the new key, and compare the
   Account Secret byte for byte. A version mismatch, an AEAD failure or a
   different secret removes the unconfirmed envelope and aborts; the old key
   still works.
4. Show the new key once with the onboarding ceremony: display, copy, save to a
   file, and an explicit "I saved it". It is never logged, stored, or placed in
   a URL.
5. Only after confirmation and full replication, move the account record to the
   new locator and version and record the old locator as `retiredLocator` in the
   same write. `pinnedEnvelopeVersion` is scoped to the locator, so it moves to
   the new version; carrying the old pin across would make the new envelope fail
   the rollback check. The move is refused while a service is missing the new
   envelope: a new key that only one replica can open is not a replacement for a
   leaked one.
6. Remove the retired locator and require every configured service to report it
   absent. Success is reported only after that read-back, and the
   `retiredLocator` marker is cleared only then.
7. If the retired locator cannot be confirmed removed, the rotation is
   incomplete, not successful: the new key is live and the old one may be. The
   marker stays on the record and `retryInvalidation` finishes the job. On the
   next start the app calls `resumeRecoveryKeyRotationInvalidation` when it loads
   the record, so a restart does not orphan the old envelope. Starting another
   rotation is refused while the marker is present. Cancelling before
   confirmation removes only the unconfirmed new envelope; the old envelope and
   the local record are never touched.

A device that received its Account Secret by linking has no locator and no
recovery key, so it cannot rotate: it could not know which old envelope to
invalidate. Rotation runs on the device that created or restored the envelope.

The client verifies the service's observable contract (the retired locator is
absent from every configured service). It cannot verify physical erasure, so the
deletion caveat below still applies to retired envelope bytes.

## Pre-release reset

A browser that still has the old mnemonic-only record at `mnemonic:<authUserId>`
cannot be migrated: the phrase derives a different owner, so opening it would
show the wrong (or empty) history. M1 shows a one-time pre-release reset screen
that explains this and requires a confirm. The reset deletes only that account's
old mnemonic key, then starts enrollment again. It does not delete other
accounts or relay data; the new owner replaces this account's relay registration,
and other devices stop syncing until they sign in again with the current Account
Secret or relink. Users who need the old workspace must recover it with the old
phrase on a pre-upgrade build before resetting.

## Evolu schema

One schema holds conversations, messages, and the append-only device list.
`startedAt`, `sentAt`, and `signedAt` are `DateIso`; `id` values are Evolu
`Id`s, not UUIDs.

```ts
conversation {
  id: id("Conversation"),
  title: NonEmptyTrimmedString100,
  model: NonEmptyTrimmedString100,
  startedAt: DateIso,
  pinnedAt: null | DateIso,
  archivedAt: null | DateIso,
  projectId: null | id("Project") // not a foreign key
}

message {
  id: id("Message"),
  conversationId: id("Conversation"), // not a foreign key
  role: "user" | "assistant",
  text: NonEmptyTrimmedString,
  deviceId: NonEmptyTrimmedString100,
  sentAt: DateIso
}

device {
  id: id("Device"),
  deviceId: NonEmptyTrimmedString100,
  publicKey: NonEmptyTrimmedString100,
  credential: NonEmptyTrimmedString,
  signedAt: DateIso, // canonical credential createdAt; Evolu reserves createdAt
  revokedAt: null | DateIso
}

project {
  id: id("Project"),
  name: NonEmptyTrimmedString100
  // its creation time is the system `createdAt` column, so the list order
  // needs no second timestamp
}
```

`message.conversationId` is deliberately not a foreign-key constraint: a
message can arrive before its conversation from another device. Queries use
`createQueryBuilder` and `selectAll`, then filter `isDeleted` rows in JS.
Messages are ordered by `sentAt` with `deviceId` and `id` as deterministic
tie-breakers. A conversation can be renamed from the sidebar, which updates
`title`. Pinning writes `pinnedAt`; pinned conversations sort above the flat
list by pin time descending, and unpinned rows keep last-activity order.
Archiving writes `archivedAt` and removes the row from both the flat list and
the pinned section; archived conversations keep their pin time, so unarchiving
restores the previous order. They live in one collapsed Archived section at the
bottom of the rail, and opening one does not unarchive it. A conversation with
no visible messages is hidden.

Projects are named folders for related conversations, and `projectId` is
deliberately not a foreign key for the same reason as `message.conversationId`:
a conversation can arrive before its project, and deleting a project must not
rewrite every conversation. A `projectId` that names no live project is treated
as no project, so the conversation renders in the flat list.

The rail's order is explicit, top to bottom: **Pinned → Projects → conversations
→ Archived**. Archive wins over everything, pin wins over a project, and a
project wins over the flat list, so each conversation renders in exactly one
place.
A project's count is the number of rows that opening it reveals, so the count
always matches its contents even when a pinned row belongs to the project.
Empty projects say they are empty instead of rendering nothing, and a project
whose conversations are all pinned or archived says where they went. The section
renders whenever live projects exist, even with no conversations left, so
clearing history cannot make a project unreachable. The rail reads that list
from the history repository the shell passes with the chat, not from the
records: an empty record list cannot name the repository that owns projects, so
deriving the list from records would hide every project exactly when the last
conversation is deleted. A story or a test may pass an explicit `projects` list
instead.

Deleting a project writes one soft delete on the `project` row and nothing else.
Its conversations keep their `projectId`, which no longer resolves to a live
project, so they return to the ungrouped list. A per-conversation fan-out could
partially fail and leave rows half-moved; a single write cannot. An update from
another device cannot resurrect the project either, because a mutation never
clears `isDeleted`.

The React 18 binding is small: an Evolu repository loads the queries, subscribes
with `evolu.subscribeQuery(query)(listener)`, reads `evolu.getQueryRows(query)`,
and publishes a stable snapshot through `useSyncExternalStore`. `@evolu/react`
is not used because it requires React 19; this repository is on React 18.3.1.

## Device identity

The device list is attribution and detection, not read control. A device holding
the Account Secret can always read; removing a credential never revokes the
shared Account Secret, Evolu write key, or relay registration (D5/D7).

- Each install generates one Ed25519 keypair. The private seed is stored only in
  IndexedDB under `deviceKey:<authUserId>`; it is not exported to the relay. On
  the web this is IndexedDB rather than Keychain/Keystore, so it is not
  non-exportable. A malformed stored key is rejected, not silently replaced.
- `deviceId = base64url(publicKey)`, so the id is derived from the keypair, not
  from a per-session random value.
- The signed payload is canonical bytes, never JSON:
  `version(u8=1) || u32be(len(authUserId)) || authUserId ||
u32be(len(deviceId)) || deviceId || publicKey(32) ||
u32be(len(createdAt)) || createdAt`.
  The signature is Ed25519 by the `account-signing/v1` key derived from the
  Account Secret. The canonical timestamp is stored in Evolu as `signedAt`
  because Evolu reserves the `createdAt` column name.
- On owner/runtime readiness, the client appends this install's row exactly once
  (idempotent when the row already exists). The add-device screen compares the
  verified device-id set with its baseline to offer a metadata-only revoke for a
  device that appears just after linking. There is no general device-management
  or rotation screen.
- A row may carry an optional coarse `label` such as `Chrome on macOS`, written
  by the install that created it. It is not part of the signed credential, so it
  is a display hint only: a peer can write any label for any row, and the UI
  shows it only after the credential verifies. Rows written before the column
  existed read `null`.
- Each install keeps a local baseline under
  `deviceBaseline:<authUserId>` in the same IndexedDB store as the Account
  Secret. The first complete read adopts every verified id silently, so
  upgrading and a slow initial sync do not present existing devices as new.
  Afterwards, a verified id that was not in the baseline raises one dismissible
  notice naming its label and linking date, and the id is persisted before the
  notice renders, so a reload does not repeat it. For ten minutes after the
  baseline's creation, a row signed at or before it is adopted silently, which
  covers rows a first sync delivers late. After that window, an unseen row is
  announced even when its self-reported timestamp is backdated, so a peer
  cannot hide a new device by signing it with an old date. A cleared profile
  has no baseline and re-baselines silently. An unverified row is never added
  to the baseline and raises a separate, stronger warning while it is present.
- Every device row is verified on load and on query changes. A malformed or
  tampered credential is rejected and left out of the verified device-id set;
  it grants nothing. It is never silently dropped or treated as a valid device.
- `revokedAt` is set by the metadata-only revoke in the add-device flow. It does
  not stop reads or writes; D7 removal is attribution-only. Only destroying the
  Account Secret on a device stops that device from writing.

`conversation.pinnedAt`, `conversation.archivedAt`, `conversation.projectId`,
`device.label`, and the `project` table are additive Evolu schema changes. Evolu's
`ensureSqliteSchema` creates missing tables and nullable columns on an existing
owner database with a NULL default; existing rows are not altered or migrated.
`device.label` follows the same rule: an upgrade emits one
`alter table "device" add column "label" any`, no drops or rewrites, and every
existing row reads NULL. A client that predates it quarantines the column until
it updates. `projectId` was checked against the installed `@evolu/common`
8.30.0: an upgrade from the schema before projects emits exactly one
`alter table "conversation" add column "projectId" any`, one `create table
"project"`, and no drops or rewrites, and every existing row reads NULL, which
means ungrouped. Both conversation timestamps and `projectId` are nullable and
must stay that way. A row with an unknown future schema is quarantined by Evolu
until the schema defines it.

## Sync runtime

- One Evolu instance is created per owner and app name `cottage`, using
  `createRun(createEvoluDeps())` and `await run.ok(createEvolu(...))`. It is
  cached for the app lifetime and disposed on account change/sign-out or tests.
- The runtime opens as soon as the Account Secret is ready, before relay
  admission. The database and the resolved history are local; admission only
  decides whether the transport may sync. A relay that refuses an unregistered
  owner leaves the runtime running and reports `Disconnected` or `Error` while
  local reads and writes continue.
- The client creates one `createOwnerWebSocketTransport` per configured relay
  URL, so sync fans out and one down relay does not remove the runtime.
  Registration is status-first per relay. One admitted relay syncs the
  workspace while the others remain pending and are retried in the background.
  A relay that answers with a blocked verdict is listed in `blockedRelays` and
  surfaced in the composer notice and the account status surfaces (the expanded
  footer's accessible description and the collapsed rail's status mark and menu);
  it is not ignored, but it does not pause sync through an admitted relay. A dead
  admitted relay still reads "Can't reach sync", with the blocked reasons
  appended.
- Vite must exclude `@evolu/web`, `@evolu/common`, and `@evolu/sqlite-wasm`
  from `optimizeDeps`. Excluding only the WASM package leaves the worker URLs
  pointing at `.vite/deps`, where `Shared.worker.js` and `Db.worker.js` are not
  emitted; the browser then logs "Failed to fetch a worker script" and history
  never opens. With all three excluded, a fresh dev server serves
  `/node_modules/@evolu/web/dist/src/local-first/Shared.worker.js?worker_file&type=module`
  and the `Db.worker` equivalent with `200`.
- Sync status comes from the Evolu deps `syncState` through
  `syncStateToOwnerSyncStatus`. It is informational: Connecting, Synced,
  Disconnected, or Error. A sync error shows a non-blocking banner. Admission
  feeds the connectivity model as one more cause: a local-only workspace says
  "Saved here", a blocked one says "Sync paused", and neither hides history or
  disables the composer.

## Relay admission

Admission gates relay registration, sync, and every claim that data is on other
devices. It never gates opening the encrypted database, reading, writing
locally, export, clear/delete, preferences, or sending to the model.

The client checks admission in the background:

1. It asks each configured relay whether this owner is already admitted. An
   admitted owner needs no pass.
2. An unknown owner mints a pass through the configured `PassSource` (a
   development JSON input or the production pass source), proves the owner
   identity derived from the Account Secret to the relay, and registers the
   owner. The client forwards the issuer's pass bytes unchanged.
3. A registration conflict is not success. Retryable failures, rate limits,
   network failures, and timeouts are retried in the background; a configuration
   error stays a configuration error. A non-active record is blocked.
4. Every configured relay is registered independently. Status is checked per
   relay; one admitted relay is enough to sync the workspace. A relay that is
   down stays pending and is retried in the background. A relay that answers
   with a blocked verdict is listed in `blockedRelays` and surfaced in the
   composer notice and the account status surfaces (the expanded footer's
   accessible description and the collapsed rail's status mark and menu): it is
   not ignored, but it does not pause sync through an admitted relay. If every
   admitted transport is dead, the line stays "Can't reach sync" and the blocked
   reasons are appended. Resolve the refusal or remove that relay from `VITE_RELAY_WS_URLS`
   and `VITE_RELAY_HTTP_URLS`. When no relay admits the owner, a blocked verdict
   outranks a retryable or error one. Quota is per relay, so a workspace can be
   over quota on one relay and healthy on another. A development shortcut may be
   tried first per relay, then the pass flow for that relay.
5. A start over (including the pre-release reset) is the only flow that asks for
   a replacement pass. The confirmation arms a one-shot intent, stored in
   `sessionStorage` under the signed-in account and held in a ref. The intent
   applies only to the new owner, so normal onboarding, device linking,
   recovery-key restore, device removal, and a first-ever account send request a
   normal registration pass. The intent is cleared once admission succeeds with
   no pending or blocked relays, so a replace is never followed by an immediate
   registration pass. If the relay requires a replacement, the composer offers a
   separate destructive "Replace relay registration" action; the plain Retry
   only re-checks and never replaces a registration.
6. The relay HTTP paths are `/relay/*` and `/relay-b/*` through the Vite dev
   proxy to the corresponding local relay ports.

The recovery key and Account Secret are never sent to the relay or the pass
source. The write key is sent only in the final registration request because the
relay protocol requires it; it is never in a URL, status or challenge request,
log, or error string.

`m1RelaysReady` refuses the loopback/default relay in a production build. Every
entry in `VITE_RELAY_WS_URLS` must be an explicit `wss://` URL and every paired
`VITE_RELAY_HTTP_URLS` entry must be same-origin or HTTPS. Development defaults
are relay A and relay B. `VITE_RELAY_WS_URL` / `VITE_RELAY_HTTP_URL` remain
single-value fallbacks. The production bundle contains no loopback default.
`M1App` also passes `conversationStorage={null}`, so the production path never
resolves to `browserConversationStorage()` while the owner gate is loading.

### Envelope client configuration

`VITE_PROXY_URLS` is the W7 comma-separated envelope-service list (the name is
historical; it does not change the inference `VITE_PROXY_URL`). Development
defaults to envelope A `http://127.0.0.1:4402` and envelope B
`http://127.0.0.1:4412`. `VITE_ENVELOPE_URLS` and the older single-value
`VITE_ENVELOPE_URL` are accepted fallbacks. Production defaults to same-origin
`/envelope`; every explicit entry must be same-origin or HTTPS without
credentials, query, fragment or loopback.

Reads try every service and choose the highest version that opens. A `404` from
one service is not fatal when another has the envelope. A write
(enrollment/update) is sent to every service and succeeds if at least one
accepts. Failed services are recorded and only those are retried at the same
version on the next enrollment/update; a new version goes to every service.
Partial replication is surfaced in the recovery-key reveal and the account
status detail, with a retry action. The client caps a response at 4096 bytes and
retries a rate-limit, unavailable, or network failure once. A body over the cap
is rejected before it is opened. Stale-version, conflict, misdirected, and
unavailable responses map to distinct client errors.

Removing an envelope is idempotent: a service reports it absent whether the call
removed it or it was already missing. Rotation treats either answer as the
request being accepted, never as proof: it re-reads every configured service and
clears `retiredLocator` only after each reports the envelope absent. A service
that claims success without deleting is therefore reported as
`old-key-not-invalidated`, not as success. This behavior is exercised against
the in-memory test service; it has not been verified against a live envelope
service.

### Dev-token fallback

`VITE_RELAY_DEV_TOKEN` is empty by default. A development build reads it only
when running under the Vite dev server; production builds contain no token
literal, which is checked with a build sentinel. Never commit a real token. The
development shortcut is used only when this token is present; it is not the
production admission path. All other builds use the pass flow above.

### Production pass source

`VITE_RELAY_PASS_URL` configures the production pass source. The client asks it
for a pass for the signed-in account and the owner's public identity. The
Account Secret and recovery key never enter the pass source. A replacement
intent is sent only when an explicit start over is armed; otherwise the request
is for normal registration. Pass-source failures map to distinct client errors,
and a refused replacement gets its own sign-in/current-secret message rather
than the replace action loop. Each request has a 10-second abort timeout. The
URL and body never contain the Account Secret, recovery key, mnemonic, write
key, or OwnerId. The exact pass-source API contract and deployment live outside
this repository.

## Account scoping and sign-out

- `M1Chat` owns the merged auth gate. `M1App` listens through `onAuthChange` and
  starts owner work only for a signed-in user id.
- The owner gate is rendered by `M1Chat` inside the authenticated branch, after
  session and entitlement. Owner onboarding never appears before sign-in.
- `M1ChatHistory.userId` binds rendered rows to the current account. A stale
  history prop from another account is ignored, not rendered.
- Explicit sign-out clears the account's legacy local document, disposes the
  in-memory Evolu runtime immediately, and returns to the auth gate. The
  previous account's synced rows are no longer rendered.
- Production does not write new conversations to localStorage. The legacy
  `conversationStore.ts` path remains only when a caller injects a
  `ConversationStorage` (tests/stories) and may be removed after migration.

## Local proof commands

The local relay and envelope services (or local stubs) must be running at the
endpoints configured above; do not rebuild or recreate them for a client check.

```sh
bun install --frozen-lockfile
bun run typecheck
bun test
VITE_M1_ENABLED=true \
VITE_RELAY_DEV_TOKEN=COTTAGE_SENTINEL_DEV_TOKEN \
VITE_PROXY_URL=http://localhost:8080/ \
bun run build
! grep -R "COTTAGE_SENTINEL_DEV_TOKEN" dist
find dist -name 'sqlite3-*.wasm' -o -name '*.worker-*.js'
bash scripts/check-boundaries.sh
```

Dev server smoke test on a free port. A local auth service may require its
configured web origin, so use the origin it trusts when exercising sign-in, or
keep this port for relay-proxy-only checks:

```sh
VITE_M1_ENABLED=true \
VITE_RELAY_DEV_TOKEN=<dev-token> \
VITE_PROXY_URL=http://localhost:8080/ \
VITE_PROXY_URLS=http://127.0.0.1:4402,http://127.0.0.1:4412 \
bun run dev -- --port 5174
```

Sign in, create a workspace, store the recovery key, wait for relay admission
and `Enclave verified`, then send a message. In DevTools, confirm the recovery
key and Account Secret are absent from every request URL, request body,
WebSocket URL, and IndexedDB value other than the account-scoped record; only
`ownerId` appears in the WebSocket query and only the locator appears in an
envelope request path.

## Still missing for production

- **Envelope rotation recovery visibility.** Rotation persists the retired
  locator on the account record before it invalidates the old envelope, and the
  app resumes the invalidation when it loads that record on the next start. A
  failed resume leaves the marker in place and retries on the next start, but
  there is no UI to surface a retired key that is still valid or to trigger the
  retry on demand while the rotation screen itself is not wired.
- **Device message signatures and general device management.** The per-install
  device credential, the append-only device list, and a metadata-only revoke for
  the device just linked are implemented. D4 signatures on each message and a
  general device list, removal, and rotation screen are not. `revokedAt` is
  metadata with no enforcement.
- **Recovery-key rotation UI.** The rotation core in
  `src/m1/recoveryKeyRotation.ts` seals the same Account Secret under a new
  recovery key at a new locator, verifies the read-back, and invalidates the old
  locator only after the user confirms the new key is saved. The settings entry
  and the reveal screen that reuses the onboarding ceremony are not wired.
- **Relay HTTP same-origin/CORS.** The dev server proxies are local only.
  Production needs same-origin relay and envelope paths (or a reviewed CORS
  policy).
- **Multi-device conflict UX.** Evolu merges rows, but the UI has no conflict
  indicator, per-device presence, or re-sync control beyond the status badge.
- **Deletion semantics.** Deletes are soft deletes in an append-only history.
  They hide rows on every device but do not erase relay bytes. Real deletion
  needs owner deletion or a relay retention policy.
- **Cross-account isolation and the limits of the seal.** The Account Secret
  store is account-keyed and the secret is sealed under a non-extractable
  AES-GCM wrapping key, so the stored value has no plaintext secret field and
  the handle cannot be exported. A copy of the whole browser profile is not
  stopped: whether a non-extractable IndexedDB key can be used from a copied
  profile is user-agent specific, and Firefox allows it (bug 1556794, open). Code
  running in the unlocked profile can also ask WebCrypto to open the record. The
  Ed25519 device key, the envelope locator and the instruction preference are
  plaintext; the locator also carries delete authority over the envelope. A user
  passphrase, WebAuthn PRF, or a keychain-held wrap key on native would close the
  profile-copy gap, and none is implemented. The recovery key is not stored at
  all. Evolu encrypts the conversation database with a separate key derived from
  the Account Secret.
- **Account switch without reload.** The runtime is disposed and rebuilt on
  account change, but a multi-account UI and per-account sync status are not
  designed yet.
