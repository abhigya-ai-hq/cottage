# Parity

Cottage ships one client on four realms:

- **web** — the browser tab.
- **desktop** — the Tauri shell on macOS, Windows and Linux.
- **ios** — the Tauri shell on iPhone and iPad.
- **android** — the Tauri shell on Android phones and tablets.

Android ships the same product as the other native realms, except where a
mechanism is missing; every absent cell carries its reason and decision in
`REALM_GAPS`.

The machine-readable contract is [`src/platform/capabilities.ts`](../src/platform/capabilities.ts).
This file explains the doctrine and the process; the code is the source of
truth for the current matrix.

## Doctrine

Three rules decide every platform question.

1. **Features are baseline, limited or absent.** `baseline` ships the whole
   capability. `limited` ships with a declared shortfall, and `isBaseline()` is
   false for it. `absent` is not reachable. A limit that survives the baseline
   is recorded as a gap with a reason, not hidden in a platform branch.
2. **States are uniform.** Loading, empty, unavailable, error and disabled mean
   the same thing on every realm and use the same copy. A realm may use a
   different mechanism to reach a state; it may not invent a different state
   model, a different label, or a second surface.
3. **Mechanisms are ports and adapters.** A native save dialog, a browser
   download, a keychain token and a cookie session are mechanisms. The feature
   asks for "save" or "sign in" and the adapter supplies the realm's
   implementation. Feature code never asks "am I on desktop?".

The test is simple: delete the platform name from the sentence. If the
sentence still describes the user's experience, it belongs in the feature. If
it only describes how the realm does it, it belongs in an adapter.

A surface enforces the matrix only when it imports `capabilityFor()` or receives
a flag computed from it. Settings now receives `canManageDevices`; the contract
test protects everything else as a declaration until its surface consumes it.

## The matrix

The table is illustrative; `parityMatrix()` and `capabilities.ts` are
authoritative.

`baseline` means the capability ships fully on that realm. `limited` means it
ships with the gap declared below. `absent` means it is not reachable.

| Feature                       | web      | desktop  | iOS      | Android  |
| ----------------------------- | -------- | -------- | -------- | -------- |
| `chat`                        | baseline | baseline | baseline | baseline |
| `history`                     | baseline | baseline | baseline | baseline |
| `search`                      | baseline | baseline | baseline | baseline |
| `model.select`                | baseline | baseline | baseline | baseline |
| `settings`                    | baseline | baseline | baseline | baseline |
| `trust`                       | baseline | baseline | baseline | baseline |
| `auth.signIn`                 | baseline | baseline | baseline | baseline |
| `export`                      | baseline | baseline | baseline | baseline |
| `recoveryKey.save`            | baseline | baseline | baseline | baseline |
| `attachments.documentPreview` | baseline | baseline | baseline | baseline |
| `attachments.documentSend`    | baseline | baseline | baseline | baseline |
| `speech.readAloud`            | baseline | baseline | baseline | baseline |
| `speech.voiceChat`            | absent   | limited  | limited  | limited  |
| `devices.manage`              | baseline | absent   | absent   | absent   |
| `canManageDevices`            | baseline | absent   | absent   | absent   |
| `sessions.manage`             | baseline | baseline | baseline | baseline |
| `device.remind`               | absent   | absent   | limited  | baseline |
| `device.reach`                | absent   | absent   | limited  | limited  |
| `device.agenda`               | absent   | absent   | baseline | baseline |
| `device.navigate`             | absent   | absent   | baseline | baseline |
| `device.share`                | absent   | absent   | baseline | baseline |
| `device.control`              | absent   | absent   | limited  | limited  |
| `device.status`               | absent   | absent   | baseline | baseline |
| `device.location`             | absent   | absent   | absent   | limited  |
| `device.pay`                  | absent   | absent   | absent   | limited  |
| `agent`                       | absent   | baseline | baseline | baseline |

**The agent runs on every native shell.** The runtime, its provider and its
tool policy compile into the desktop and phone shells, and its `agent://message`
and `agent://tool` channels write assistant text and tool cards into the same
Evolu history. The composer starts a turn on each of them: the desk passes no
device tools, and a phone passes the tools it can reach, so the question it asks
names the device abilities that session actually has. A browser tab has no
runtime at all.

**Phone control is a separate remote-execution path.** The `agent` row
describes an agent running on the current realm. A conversation can instead
choose an online desktop host as its execution device from a phone, web tab,
or linked desktop; that path is described in
[`docs/phone-control.md`](phone-control.md) and does not change the capability
cells. Phones act as controllers, desktop hosts expose local and SSH sessions,
and native APNs/FCM delivery is not wired in this tree yet.

**Device actions are a phone surface.** The nine `device.*` rows arrive through
one native command, `device_action`, and
[`docs/device-actions.md`](device-actions.md) is their contract: 21 action ids,
payloads, error codes and the permission table. Web and desktop ship no adapter,
so every `device.*` cell is absent there. iOS is limited where the platform
forbids a silent send or a system-volume write: it opens a composer but cannot
send, and it has no public system-volume API. Android reaches the same rows
through an intent the user confirms.

### What the table does not flatten

- **Attachments cover documents and synced photos.** Documents are read to
  text on the device and appended to the message behind a marker; their bytes
  never leave the device. Photos are resized, stored as one synced
  `messageAttachment` row per photo, and sent only with a typed prompt to a model the
  catalog marks `multimodal`. A linked device renders them and can send them in
  later context. The matrix has no photo row because photo input depends on the
  selected model rather than on the realm, while documents keep their baseline
  rows.
- **`attachments.documentPreview` is baseline on every supported realm.** The
  browser parses PDF and DOCX in the page with modules it loads on demand, and
  decodes text formats with a strict UTF-8 decoder; the shells hand the bytes to
  the on-device extractor. A realm differs in mechanism, not in what the reader
  gets. `attachments.documentSend` is baseline on every supported realm too: the
  text of a document the realm can read is sent with the message, with the typed
  prompt the composer requires.
- **Settings is baseline and consumes the matrix.** The page receives
  `canManageDevices` and `canManageSessions` from `capabilityFor()` in the
  composition root. The devices-and-sessions row and the command-palette entry
  follow either capability; the native session sheet is the sessions half.
  `authMode` still describes the sign-in mechanism (and appears in an exported
  account file), but it never shows or hides a row. Device management remains a
  separate cell with its own native gap.
- **Model choice is a device preference, not a gap.** The composer sheet lists
  what the router serves and saves the choice before it closes. The default for
  a new conversation is one namespaced record on the device — not an account
  setting — and it survives sign-out; it leaves the device only as the model
  name of an inference request. A conversation stores the
  model it was created with, so reopening it elsewhere keeps that
  conversation's choice. The sheet, its states and its copy are the same on
  every supported realm.
- **Read aloud prefers the bundled voice on desktop.** The control ships on
  every supported realm. Desktop reads with a voice model inside the signed
  build, hash-checked at load, on an English page and for a reply in a script the
  bundled English lexicon can read; the picker chooses among eight curated
  English voices. Those eight are desktop-only: a phone's APK carries no voice
  model, so its engine reports one voice — the sealed service's — and its Voice
  row names that voice instead of offering a choice between presets it cannot
  speak; a phone with no service reach names the device voice it uses instead.
  Every other page language, a reply quoting
  another script, and a build without that model, use the webview's
  `speechSynthesis` behind the local-voice gate. iOS uses the webview
  synthesiser. Android's WebView has none and its APK carries no voice model, so
  that realm sends each sentence to the sealed model service, `voxtral-tts`, and
  falls back to the platform `TextToSpeech` engine through a Tauri plugin, using
  only a voice that reports it does not need the network. `voxtral-tts` speaks
  nine languages, and its voice has not been auditioned from an app build yet,
  so how it sounds is unmeasured; the request body, the fallback chain and the
  choice latching are unit-tested. A shell with no usable voice reports why it
  refuses; it never falls back to a voice the platform reports as remote, or to
  the platform default. Android has no offline voice:
  without the service, and with no local engine voice, read aloud reports that it
  needs the network. See [`docs/voice.md`](voice.md).
- **Hands-free voice is a native mode: one call, one open microphone.**
  `speech.voiceChat` holds the mode together: the microphone opens, the words
  settle into a turn, the reply is spoken as it streams, and the session stays
  open across all of it. Every realm with both halves has it. Desktop runs the
  loop over its bundled voice and speaks through `speech_speak_interruptible`,
  the AEC path that keeps the capture open and cancels the app's own playback
  out against the device render reference. Desktop composer dictation and voice
  mode read every turn locally with bundled Whisper; there is no transcription
  choice in Settings and nothing is uploaded. iOS runs the same loop over the
  OS on-device recogniser and its platform speech engine,
  `AVSpeechSynthesizer`. Android runs it over the OS on-device recogniser
  exposed by the dictation plugin (`createOnDeviceSpeechRecognizer` with
  on-device mode required, one session per turn) and speaks through the
  platform `TextToSpeech` engine or the cloud voice when chosen. The APK ships
  no recogniser and no voice. When Android's cloud voice plays, that cpal output
  has a real render reference, and on Android 13+ when the plugin reports the
  platform echo canceller available the loop may open an echo-cancelled
  talk-over stream for the reply. Availability is conditional and fail-closed:
  an older API, a missing canceller, or a capture that cannot verify the AEC
  created and enabled refuses talk-over (`unsupported` or `aec-unavailable`) and
  the loop stays one-way. Only gate-approved speech plus a 300 ms AEC-cleaned
  raw pre-roll captured before the gate opened reach the OS recogniser; the
  capture is cancelled when the reply ends or its close reports barge-in and
  handed back to an ordinary listening session, so the AEC gate is not left as
  the listening capture. A browser tab has neither half and no sealed route
  for audio, so its cell stays absent and nothing is drawn to press.
  All three native cells are `limited` for different reasons: on desktop the
  interruptible reply's echo behaviour is unmeasured on hardware, and a machine
  with no render reference falls back to one-way speech. On iOS and on Android's
  platform `TextToSpeech` fallback the engine has no render reference and no
  echo canceller: the stop control always cuts the reply, and nothing claims an
  echo was cancelled. Android's cloud-voice talk-over requires Android 13+, a
  plugin-reported platform echo canceller, and verified AEC creation/enabled
  state; it forwards gate-approved speech plus AEC-cleaned raw pre-roll and
  hands back to ordinary listening when the reply ends or on a barge-in
  close. Its false-cut rate over a phone speaker is unmeasured. The phones
  reopen the OS recogniser for each turn because the OS ends its session at the
  final result, and the end-of-turn to first-word latency is unmeasured.
  A shell whose availability reports no render reference keeps the one-way path
  and does not advertise an interruptible command. Both phones reopen the OS
  recogniser per turn because the OS ends its session at the final result;
  silence never ends the mode, and a wordless final reopens after the paced
  delay instead of ending hands-free listening. A turn that fails to transcribe reports its
  reason and returns to listening. Desktop's live call keeps its capture open
  across a failed local decode. Neither phone bundles a voice, and no
  end-of-turn to first-word latency has been measured on either phone. The
  loop's phone lifecycle is proven by unit tests over fake ports, not by a
  device. The entry control is drawn only where the contract allows it, so an
  absent realm has nothing to press rather than a disabled control that hints at
  a capability it will never have.
- **Sessions and devices are different surfaces.** A session is a sign-in; the
  native sheet (labelled **Sessions**) lists and revokes the account's sign-ins,
  with the token staying in Rust. The web has no separate session list: device
  management lives in the in-app Devices destination. The native sheet also
  shows the locally synced Evolu device table; it is display-only. Device
  management remains web-only (`devices.manage`), and native device management
  is a separate decision. Native can link a device but cannot remove a
  registered device yet.
- **Export and recovery-key save share one port.** The web build requests a
  download, desktop writes through the native dialog, iOS presents the system
  share sheet, and Android opens the system document picker and writes the file
  off the UI thread. The same labels and result states reach every realm; only
  the mechanism differs.
- **Window chrome is a mechanism, not a capability.** The page paints itself on
  every realm, and `ThemeProvider` hands the chosen light/dark/system mode to
  the realm's `chrome` port. Desktop invokes the existing
  `m1_set_window_theme` command; web, iOS and Android are no-ops. There is
  deliberately no `chrome` matrix row: a realm that cannot theme its frame still
  ships the whole product. On iOS the status bar and native chrome keep
  following the OS while the page follows the stored preference; Android's
  system bars do the same. Both mismatches are known gaps, unverified on a
  physical device.
- **Android is a full realm with two declared absences (two cells).** Device
  management is web-only, so `devices.manage` and the derived
  `canManageDevices` are the absences; settings relabels the row **Sessions**
  while device management stays hidden. Read-aloud sends each
  sentence to the sealed service's `voxtral-tts` (nine languages) and falls back
  to the platform `TextToSpeech` engine. Composer dictation and voice mode both
  run the OS on-device recogniser with on-device mode required, one session per
  turn, and never upload audio for transcription; hands-free voice is `limited`
  there because the phone has no bundled voice, the platform voice fallback
  holds no render reference for talk-over (the cloud voice has one, and opens a
  fail-closed, AEC-verified gated talk-over stream only on Android 13+ when the
  platform canceller is reported and verified, forwarding gate-approved speech
  plus AEC-cleaned pre-roll and handing back to ordinary listening at reply
  end or on a barge-in close), and the end-of-turn to first-word latency is
  unmeasured. The APK carries no recogniser or voice model.

## Contract review

A platform change is reviewed against `src/platform/capabilities.ts` and the
file leases below. Record findings as Blocking, Non-blocking, or Questions.

## File lease

Each contract artifact has one owner. A change edits its owner and the files
the feature leases, not the whole tree.

| Artifact               | Owner                                                               | Lease                                                                                    |
| ---------------------- | ------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| Matrix and gap text    | `src/platform/capabilities.ts`                                      | The only place a capability, reason or decision is authored.                             |
| Capability ratchet     | `src/platform/parity.test.ts` + `src/platform/parity-baseline.json` | Full snapshot, hand-maintained; `ci.yml` runs full `bun test`, which includes this test. |
| Platform-check scanner | `scripts/parity-check.ts` + `scripts/parity-check-baseline.json`    | `--update-baseline`; advisory `parity-advisory` job in `.github/workflows/ci.yml`.      |
| Feature surface        | The feature's own files under `src/m1/**`                           | Owns state copy and layout; reads capabilities, never raw platform flags.                |
| Save mechanism         | `src/ports/file.ts` + `src/platform/filePorts.ts`                   | One port; each realm's adapter supplies download, dialog or share sheet.                 |
| Chrome mechanism       | `src/platform/chromePorts.ts`                                       | One port; each realm supplies native appearance, a no-op, or the fail-closed adapter.    |
| Mechanism              | The realm adapter (for example `src/adapters/native/**`)            | Owns one mechanism; changing it does not change feature states.                          |
| Native command         | The Rust command under `src-tauri/**`                               | Leased by the capability that calls it; no second frontend invents a parallel path.      |

The rule is a lease, not a wall: a feature change may touch its adapter and its
tests in the same pull request. It may not edit a different feature's adapter,
add a platform branch to a shared surface, or move a capability cell without
the gap entry that explains it.

The capability baseline only moves deliberately. A new feature adds its cells
and any documented gap; a closed gap removes both the cell change and the gap
identity. Neither direction is a regeneration step.

## Adding a feature

1. **Capability.** Add the feature name to `FEATURES`, then fill every realm
   cell. If a supported realm cannot reach it, add a `REALM_GAPS` entry. If a
   shipped feature is limited, add a `GLOBAL_GAPS` or `REALM_GAPS` entry with
   `kind: "limited"`. Update the full snapshot in
   `src/platform/parity-baseline.json`: realms, features, every cell and the
   gap identities. Reasons and decisions stay in `capabilities.ts`.
2. **State copy.** Write the loading, empty, unavailable, error and disabled
   copy once. Use the same words on every realm. An absent feature is an
   explicit screen or row state, not a disabled control that hints at a
   capability the realm does not have.
3. **Adapter.** Define the narrow port the feature needs and implement it per
   realm. The surface receives the adapter; it does not import `isTauri`,
   `isIOS`, `isNativeWebview` or `documentExtractionTarget`. The detectors live
   in `src/utils/platform.ts` and `src/m1/nativeUrls.ts`.
4. **Tests.** Test the capability row, every adapter against a fake platform,
   the uniform state copy, and the full-snapshot ratchet. The hardcoded
   feature/realm inventory in `parity.test.ts` must be updated deliberately.
5. **Docs.** Update this file's matrix and, when the gap needs a product call,
   write the decision. Update `docs/voice.md` or `docs/m1.md` if the mechanism
   description changes.
6. **Verify.** `bun run typecheck`, `bun test src/platform`,
   `bun run parity:check --report --fail-on-new`, plus the standard pre-PR
   checks in `AGENTS.md` (`bun test`, `bun run build`,
   `bash scripts/check-boundaries.sh`). The wider list is the complete check;
   `bun test src/platform` alone is not.

Closing a gap is the same process in reverse: change the cell to `baseline`,
delete its gap entry, delete its baseline identity, and add the adapter test
that proves the realm now reaches the feature.

## The scanner and the contract test

The contract ratchet is **hard**. `ci.yml` runs `bun test`, which includes
`src/platform/parity.test.ts`. A changed cell, a new gap, a deleted feature or
a stale baseline fails that job; there is no advisory path around it.

The scanner is **advisory**, and it is not a product gate. It is separate
because the remaining platform checks are still being moved behind ports and
adapters:

```bash
bun run parity:check --report --fail-on-new  # local and CI scan; exit 1 on new
bun run parity:check --report                # print only, exit 0
bun run parity:check                         # summary, exit 0 (advisory)
bun run parity:check --strict                # exit 1 while any occurrence remains
bun run parity:check --update-baseline       # deliberate scanner-baseline rewrite
```

The `parity-advisory` job in `.github/workflows/ci.yml` runs
`bun run parity:check --report --fail-on-new`. A new check makes that step fail,
but `continue-on-error` keeps the job advisory until the integration train
flips it to required. The step also writes the report to
`$GITHUB_STEP_SUMMARY` and emits a `::warning::` annotation. `verify` does not
run the scanner.

The scanner reads production `.ts` and `.tsx` files under `src/m1/**` and
`src/components/**` only. `src/utils/openUrl.ts`, `src/main.tsx`,
`src/adapters/**` and `src/utils/platform.ts` are outside its roots.
`src/m1/nativeUrls.ts` is inside the roots but excluded explicitly because it
is the detector itself; its consumers (`attachments.ts`, `export.ts`,
`M1App.tsx`) stay scanned. Tests, stories, fixtures and `.d.ts` files are
excluded. It parses the TypeScript syntax tree, so identifiers in comments and
string literals are not counted. It records a file → symbol-count baseline in
[`scripts/parity-check-baseline.json`](../scripts/parity-check-baseline.json).
That scanner baseline is generated by `--update-baseline` and is advisory. The
capability baseline, by contrast, is a hand-maintained full snapshot enforced
by the hard test.

`--strict` is the end state, not a check to enable early. It fails on **any**
occurrence, not only on a new one. The scanner's targets are ports and adapters
("behind a port/adapter"), not the platform detector files themselves.

The scanner has a fixed blind spot: its `CHECKS` list is not discovered from
the source. A new platform symbol, for example `isVisionOS`, is invisible until
it is added to `CHECKS` (or the matching pattern is widened). A new spelling of
an existing check that no longer matches a listed name has the same problem.

The scanner does not see:

- checks in Rust under `src-tauri/**` (review those against the native
  capability entries directly);
- a platform chosen from a runtime string or a dynamically built property
  name;
- a surface that behaves differently without naming a check (for example, a
  CSS-only fork). Review those against the platform capability matrix.

## Open decisions

These are product calls, not unfinished refactors. They are recorded in
`GLOBAL_GAPS` or `REALM_GAPS` with a `decision` field.

| Gap                    | Question                                                                                                                                                |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Native device management | Bring device list/remove to desktop, iOS and Android (sessions are already available via `sessions.manage`), or keep it web-only? |

A decision closes the question, not the gap: the code still has to change, and
the matrix and baseline still move together.

The attachment questions are settled, not open. Documents are sent as text
behind a fixed marker, on every realm, with the preview half implemented in the
page and on the device. Photos sync as one `messageAttachment` row per photo
and are sent as content parts to a vision-capable model; they have no parity
row of their own.

The model choice is not on this list. A per-device default is how the feature
works, not a shortfall to decide about; if the default ever needs to follow the
account instead, that is a new capability and a new gap to record.

## What this contract is not

- It is not a claim that every native build was run on a device. The matrix
  records the code paths this tree ships; device and signing verification is
  reported separately in the pull request.
- It is not a roadmap. A planned feature is absent until it ships.
- It is not a backend contract. Hosted services, routes, entitlements and
  deployment are outside this repository.
- It is not yet an enforced consumer contract everywhere. Settings reads
  `canManageDevices`; until the remaining surfaces do the same, the matrix is
  documentation plus a hard declaration test for them.
- It is not a replacement for the boundary check, the UI checks or the design
  direction in [`DESIGN.md`](../DESIGN.md).
