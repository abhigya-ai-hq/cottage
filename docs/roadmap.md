# Roadmap

This is the public roadmap for the Cottage client. It is a direction, not a
commitment: work lands when it is ready and verified, and this file is updated
as it does.

The Cottage client and the public core proxy are open source in this
repository. Hosted services, accounts, billing, and deployment are outside this
repository and appear here only where the client depends on them.

## Where we are

The default build is the M1 chat path:

- Direct client-side attestation of the Tinfoil router, verified in the browser
  and fail-closed.
- Sealed chat through a blind inference proxy that never sees plaintext.
- Conversation history encrypted by Evolu and synced through relays.
- An Account Secret sealed in an opaque envelope, unlocked on a new device with
  a user-held recovery key.
- Device approval for web sign-in, a device and session list, and device
  linking that adds a second device without the recovery key.
- An editable system instruction that stays on this device.
- Model choice from the router's catalog, with a per-conversation model and a
  device default for new chats.
- Voice on desktop: read-aloud through a voice model in the signed bundle;
  dictation and hands-free voice mode that read every turn locally with bundled
  Whisper, never upload audio and have no network transcription path or
  fallback; a hands-free mode that keeps one microphone open across turns and
  replies and speaks the reply as it streams.
- Phone remote control: a conversation can choose an execution device, and a
  phone, web tab, or linked desktop can control an agent session on an online
  desktop host over an end-to-end encrypted relay. The control protocol,
  desktop host adapter, device picker, remote controller view, push
  registration service, and chat deep links are in the tree; native APNs/FCM
  delivery and phone background hosting are not wired yet. See
  [`docs/phone-control.md`](phone-control.md).
- On-device dictation in the composer on iOS and Android through the OS
  recogniser, read-aloud through the sealed model service on Android and each
  platform's own speech engine elsewhere, and the hands-free mode on both
  phones — one OS on-device recogniser session per turn with no network
  recogniser or fallback, with the reply cut by the stop control or by words
  the microphone still reports.

Known limits of this build:

- Text, document, and photo input. A document is read to text on the device;
  photos sync encrypted in Evolu and are sent only to a vision-capable model.
- History is searchable by title only.
- The account surface covers trust, devices, and sessions.
- Voice: the bundled voice is desktop only. It reads English only — Kokoro's
  model is multilingual, but the bundle carries one lexicon
  (`lexicon-us-en.txt`) and per-language lexicons are not shipped, so another
  page language, or a reply in another script, uses a platform voice. Android
  ships no voice at all: its read-aloud and the reply in hands-free mode come
  from the sealed model service, with the platform `TextToSpeech` engine as the
  fallback. The hands-free mode ships on desktop and on both phones. Both phones
  use the OS on-device recogniser for every turn, with on-device mode required
  and no network recogniser or fallback; the APK ships no recogniser or voice
  model, so a device without the language's on-device model or a usable voice
  refuses and reports the reason. On desktop, dictation and voice mode only read
  locally with bundled Whisper; there is no network transcription path, no
  Settings transcription choice and no fallback. The mode is a call with one
  microphone session; on desktop the reply goes through the interruptible
  command, whose echo behaviour is unmeasured on hardware. Android's cloud
  voice plays through a render-referenced cpal output; on Android 13+ when the
  plugin reports the platform echo canceller available, the loop may open an
  echo-cancelled talk-over stream for the reply. The path is conditional and
  fail-closed: a missing or disabled AEC refuses talk-over (`aec-unavailable` or
  `unsupported`) and the loop stays one-way, and a successful capture forwards
  gate-approved speech plus a 300 ms AEC-cleaned raw pre-roll, then hands back
  to ordinary listening at reply end or on a barge-in close. The false-cut
  rate on a phone speaker is unmeasured. The platform voice fallback and iOS
  have no render reference, so their stop control is the interruption that
  always works. There is no wake word, and the browser has neither dictation
  nor hands-free. No phone build ran the loop in this
  environment: its phone lifecycle is proven by unit tests over fake engines,
  and runtime behaviour on a device is unverified.

**Android ships the same client.** The secure session-token store
(`AndroidTokenStore` over the Android Keystore), native auth, the native session
sheet, document attachments, and export/recovery-key saving through the system
document picker all ship on the realm. Read-aloud and the hands-free reply run
through the sealed model service, with the platform `TextToSpeech` engine as the
fallback. The composer's mic and Voice Mode both use the OS on-device
recogniser, with on-device mode required and no network fallback, and the APK
carries no recogniser or voice model. Device
management stays web-only; every gap is declared in
[`docs/parity.md`](parity.md).

## Next

### Conversation basics

- Regenerate a reply, and retry it with a different model.
- Edit a message and resend it, keeping the original turn.
- Branch a conversation and move between branches.
- Copy a message.
- Search across message text.

### Reading and writing

- Document attachments: the text half ships on every realm, parsed in the page
  in the browser; OCR for scanned pages in the browser and a per-message receipt
  for the text that left the enclave are still ahead.
- Dictation in the browser, once an on-device browser recogniser exists.

### Model choice

- Instructions at the conversation and account level.

### Account

- A full settings surface in the M1 build: preferences and data.
- Account deletion and data export.
- Native mobile push registration, notification delegates, and live APNs/FCM
  delivery for phone remote control.

### Trust

- A per-message receipt recording the model, enclave measurement, and
  attestation for that request.
- A per-message record of any data that left the enclave, such as a search query
  or a document chunk.
- Deletion receipts.
- A rebuilt proof page that reflects what the client actually verifies.

## Exploring

Under consideration. These may not ship.

- Projects, and shared context within a project.
- Memory with review, edit, and provenance.
- Read-only share links.
- End-to-end encrypted team workspaces.
- Keypair-based accounts with no email requirement.
- A local index, so document retrieval happens on the device.
- Attestation-aware model selection.

## Not planned

- An in-app updater. Releases are handled outside the client.
- An embedded local proxy.
- Hosted backend, database, or deployment code in this repository. The public
  core proxy is part of this repository.

## Following along

Commits on `main` are the source of truth. This file changes when the work does.
