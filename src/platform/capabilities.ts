/**
 * The parity contract.
 *
 * Product parity belongs to the whole client, not to a platform branch inside
 * a feature. A feature is **baseline**, **limited** or **absent** on a realm:
 *
 * - `baseline` ships the whole capability.
 * - `limited` ships with a declared shortfall, and the gap explains it.
 * - `absent` is not reachable.
 *
 * The states a feature can be in are the same everywhere; a platform mechanism
 * is an adapter behind the feature, never a second product.
 *
 * The matrix records what this tree ships today. It is deliberately not a wish
 * list: a cell that says `baseline` must be reachable from that realm's entry
 * path, and a non-baseline cell must have a gap entry with the reason and,
 * where the missing piece is a product choice, the decision it needs.
 *
 * `parity.test.ts` deep-compares the whole contract, not just the gap list,
 * against `parity-baseline.json`. Moving a cell, adding a gap or deleting a
 * feature is a deliberate edit to both the matrix and the baseline.
 */

/** Every realm the client can be built for. `desktop` covers macOS, Windows and Linux. */
export const REALMS = ["web", "desktop", "ios", "android"] as const;

export type Realm = (typeof REALMS)[number];

/**
 * Realms this tree offers.
 *
 * Android ships the product except the device registry (`devices.manage`, with
 * the derived `canManageDevices`). The secure session-token store is
 * `AndroidTokenStore` in Rust over the Android Keystore, export saves through
 * the system document picker, read-aloud runs through the platform
 * `TextToSpeech` engine, and the native session sheet uses the same Rust
 * commands as desktop and iOS. Every absent cell carries its reason and
 * decision in `REALM_GAPS`; no degraded cell is presented as baseline.
 */
export const SUPPORTED_REALMS = ["web", "desktop", "ios", "android"] as const;

export type SupportedRealm = (typeof SUPPORTED_REALMS)[number];

/**
 * The product features this contract covers. Names are stable: a capability
 * row, a gap entry and the baseline all use the same string.
 *
 * Photos are deliberately not a feature row. They are stored only on the
 * device and sent only when the selected model is vision-capable, so photo
 * input is a model capability rather than a realm baseline.
 */
export const FEATURES = [
  "chat",
  "history",
  "search",
  "model.select",
  "settings",
  "connections",
  "trust",
  "auth.signIn",
  "export",
  "recoveryKey.save",
  "attachments.documentPreview",
  "attachments.documentSend",
  "speech.readAloud",
  "speech.voiceChat",
  "devices.manage",
  "canManageDevices",
  "sessions.manage",
  "device.remind",
  "device.reach",
  "device.agenda",
  "device.navigate",
  "device.share",
  "device.control",
  "device.status",
  "device.location",
  "device.pay",
  "agent"
] as const;

export type Feature = (typeof FEATURES)[number];

/** The three product states a capability may have. */
export type CapabilityState = "baseline" | "limited" | "absent";

export interface Capability {
  readonly state: CapabilityState;
  /** How this realm delivers the feature. A mechanism never changes the state model. */
  readonly mechanism: string;
  /** A caveat that is not itself a gap. */
  readonly note?: string;
}

export type CapabilityMatrix = Readonly<Record<Feature, Readonly<Record<Realm, Capability>>>>;

function capability(state: CapabilityState, mechanism: string, note?: string): Capability {
  return Object.freeze(note === undefined ? { state, mechanism } : { state, mechanism, note });
}

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === "object") {
    Object.freeze(value);
    for (const child of Object.values(value as Record<string, unknown>)) deepFreeze(child);
  }
  return value;
}

const VOICE_LIMIT = "Uses only a platform voice reported as local; refuses every other voice.";
const DESKTOP_READ_ALOUD_MECHANISM =
  "Bundled on-device voice, hash-checked at load, with the platform speechSynthesis as the fallback.";
const DESKTOP_READ_ALOUD_NOTE =
  "The bundled voice reads English, on an English page, for a reply in a script its lexicon can read. Other page languages, replies in another script, and a build without it, use a platform voice reported as local.";
const VOICE_CHAT_MECHANISM =
  "The hands-free loop over the streaming dictation session and the bundled voice: one turn sends the dictation transcript, the reply is spoken as it streams from the chat stream or from the agent run, and the microphone the mode already holds stays open. The reply is spoken through speech_speak_interruptible, which keeps the capture open and cancels the app's own playback out against the device render reference in aec.rs.";
const VOICE_CHAT_NOTE =
  "A call with one open microphone: a reply is cut by a tap or by talk-over barge-in, and both keep what was already heard. The interruptible reply path is wired and its echo gate is unmeasured on hardware; a machine with no render reference falls back to one-way speech.";
const VOICE_CHAT_ABSENT =
  "Hands-free voice needs streaming dictation and a voice that speaks a reply as it arrives; the browser has neither, and no sealed route carries its audio.";
const VOICE_CHAT_DECISION =
  "Ship a browser mechanism only if the product asks for one: it needs a sealed route for audio, continuous recognition, and an on-device voice that can be interrupted.";
const PHONE_VOICE_CHAT_MECHANISM =
  "The hands-free loop over the OS on-device recogniser — SFSpeechRecognizer with requiresOnDeviceRecognition — and the platform speech engine, AVSpeechSynthesizer: the mode opens one recogniser session per turn because the OS ends its session at the final result, and the reply is spoken as it streams.";
const PHONE_VOICE_CHAT_NOTE =
  "Each turn opens a fresh recogniser session and closes it at the OS final result, so the microphone blinks between turns. A device without an on-device model for the language refuses rather than using a network recogniser. The platform engine has no device render reference and no echo canceller, so talk-over is not cancelled and the stop control is the interruption that always works. No bundled voice ships on iOS, and the end-of-turn to first-word latency is unmeasured.";
const PHONE_VOICE_CHAT_DECISION =
  "Three things would move this cell: a bundled voice on the phone, mobile echo cancellation for talk-over, and a measured end-of-turn to first-word latency. None is in this build.";
const ANDROID_VOICE_CHAT_MECHANISM =
  "The hands-free loop over the OS on-device recognizer exposed by tauri-plugin-dictation: createOnDeviceSpeechRecognizer with on-device mode required, opened per turn through stream_start/stream_stop, and the reply spoken by the platform TextToSpeech engine or, when chosen, the cloud voice. When the cloud voice plays through cpal with a real render reference, and Android 13+ reports the platform AcousticEchoCanceler available, the loop may open an echo-cancelled talk-over stream during the reply: the plugin verifies the AEC is created and enabled, runs a speech-energy gate that caps its initial floor, learns stationary ambient and requires modulated speech above the relative threshold, tracks a speech peak while open and releases steady ambient after speech, forwards live gate-approved PCM plus a 300 ms AEC-cleaned raw pre-roll into the OS recognizer through EXTRA_AUDIO_SOURCE, and cuts the reply through the shell when sustained speech starts. Availability is conditional and fail-closed: older APIs or a missing/disabled AEC advertise interruptible false, an explicit start is refused (unsupported or aec-unavailable), and the loop stays one-way instead of recording an un-cancelled microphone. The talk-over capture is closed and handed back to an ordinary listening session when the reply ends, including when its close reports barge-in, and the plugin stops it in activity lifecycle callbacks. The APK ships no bundled voice, recogniser, or voice model. An OS recogniser whose session ends at the final result is reopened for each turn; no audio is uploaded by the app for transcription.";
const ANDROID_VOICE_CHAT_NOTE =
  "The recognizer's session ends at each final result, so the microphone opens per turn and blinks between turns instead of staying open across the call. A device without an on-device model for the language refuses with on-device-unavailable and does not fall back to a network recognizer. The cloud voice plays through a device render-referenced cpal output, but talk-over is interruptible only on Android 13+ when the plugin reports and verifies the platform echo canceller: it caps the initial floor, learns stationary ambient, requires modulated speech above the relative threshold, tracks the speech peak and releases steady ambient after speech, forwards live gate-approved speech plus a 300 ms AEC-cleaned raw pre-roll, and cuts the reply on sustained speech. A missing or disabled AEC refuses talk-over (aec-unavailable or unsupported), and the loop stays one-way. The capture closes and returns to ordinary listening at reply end, including a barge-in close, and on activity lifecycle stop; no talk-over capture is left as the listening session. The platform TextToSpeech engine has no device render reference, so that fallback speaks one-way and the stop control is its interruption. The end-of-turn to first-word latency and the phone talk-over false-cut rate are unmeasured.";
const ANDROID_VOICE_CHAT_DECISION =
  "A measured end-of-turn to first-word latency, and a measured phone talk-over false-cut rate, would move this cell.";
const TRUST_LIMIT = "Fail-closed: chat stays unavailable when attestation does not verify.";
const SETTINGS_MECHANISM =
  "Settings page; the devices row reads canManageDevices or sessions.manage from the matrix.";
const DEVICES_MANAGEMENT_MECHANISM =
  "Device linking and sign-in session management exist; the server device registry (list/remove) is cookie-only on the web.";
const CAN_MANAGE_DEVICES_MECHANISM =
  "The web device-registry entry; native manages sessions via sessions.manage and does not remove registry entries.";
const MODEL_SELECT_MECHANISM =
  "Composer sheet over the router's model catalog; a choice is saved before the sheet closes.";
const MODEL_SELECT_NOTE =
  "The default for a new conversation is one per-device record, not an account setting; a conversation keeps the model it was created with.";
const DOCUMENT_PREVIEW_WEB_MECHANISM =
  "PDF, DOCX, CSV, JSON and text decoded in the page; nothing is uploaded.";
const DOCUMENT_PREVIEW_NATIVE_MECHANISM =
  "Native extractor on the device; PDF, DOCX and local OCR.";
const DOCUMENT_SEND_MECHANISM =
  "The extracted text and the file's name are appended to the outgoing message behind a marker; the request stays text only.";
const DOCUMENT_SEND_NOTE = "Sends only with a typed prompt; a document alone is not a message.";
const DOCUMENT_SEND_WEB_NOTE =
  "Sends only with a typed prompt; the browser reads the same formats in the page.";
const SESSION_SHEET_MECHANISM =
  "Native sheet over the stored session bearer; Rust calls /api/auth/device/sessions.";
const ANDROID_SAVE_MECHANISM =
  "Android system document picker; resolves only after the bytes are written.";
const ANDROID_SAVE_NOTE =
  "Not yet exercised on a physical device; the device checklist is in the pull request.";
const ANDROID_AUTH_MECHANISM =
  "Google via the OS auth tab; email and password; device code fallback; session token in the Android Keystore.";
const ANDROID_READ_ALOUD_MECHANISM =
  "The sealed model service's voxtral-tts voice over the network, with Android TextToSpeech behind the local-voice gate as the fallback. The APK ships no voice model and no lexicon, so the phone reports one voice, the service's; the eight curated presets are desktop-only.";
const ANDROID_READ_ALOUD_NOTE =
  "Each sentence is one request to the sealed service; nothing is synthesised on the device. When the service cannot be named, an engine voice that reports it does not need the network may read instead; with neither, read aloud reports that it needs the network and refuses.";
const CONNECTIONS_NATIVE_MECHANISM =
  "Device-local connector runtime; OAuth in the system browser and tokens in the OS keychain.";
const CONNECTIONS_WEB_ABSENT =
  "Connectors run in the native shell with the OS keychain; a browser tab has neither the keychain nor the native commands.";
const DEVICE_WEB_ABSENT =
  "Device actions are a phone surface; the browser tab has no dialer, alarm or calendar writer.";
const DEVICE_DESKTOP_ABSENT =
  "The desktop shell ships no device-action adapter; the phone is the surface this feature was built for.";
const DEVICE_ABSENT_DECISION =
  "Ship a desktop or browser mechanism only if the product asks for one.";
const DEVICE_IOS_REMIND_MECHANISM =
  "AlarmKit schedules the app's own alarm and countdown; an app cannot edit the Clock app's alarms.";
const DEVICE_IOS_REMIND_NOTE = "A note reminder is a local notification, not a Clock app alarm.";
const DEVICE_ANDROID_REMIND_MECHANISM =
  "AlarmClock.ACTION_SET_ALARM and ACTION_SET_TIMER, which the system clock app confirms; a note is app-private with a local reminder.";
const DEVICE_IOS_REACH_MECHANISM =
  "Message and mail composers are prefilled; iOS has no silent send and no in-app dialing.";
const DEVICE_ANDROID_REACH_MECHANISM =
  "ACTION_SENDTO and ACTION_DIAL open the composer or the dialer; the user presses send or call.";
const DEVICE_IOS_AGENDA_MECHANISM =
  "CNContactStore search and EventKit read and write, each behind its system prompt.";
const DEVICE_ANDROID_AGENDA_MECHANISM =
  "ContactsContract search behind READ_CONTACTS, calendar reads behind READ_CALENDAR, and writes through the system insert intent, which needs no permission.";
const DEVICE_IOS_NAVIGATE_MECHANISM = "maps.apple.com/?daddr= with the travel mode.";
const DEVICE_ANDROID_NAVIGATE_MECHANISM = "google.navigation:q= intent with the travel mode.";
const DEVICE_IOS_SHARE_MECHANISM = "UIActivityViewController over the text and the link.";
const DEVICE_ANDROID_SHARE_MECHANISM =
  "Intent.ACTION_SEND text/plain through the system share sheet.";
const DEVICE_IOS_CONTROL_MECHANISM =
  "Torch and screen brightness while the app is in front; iOS has no public system-volume API.";
const DEVICE_ANDROID_CONTROL_MECHANISM =
  "Torch, media volume and a window brightness override; the override ends when the app leaves the screen.";
const DEVICE_STATUS_MECHANISM =
  "Platform battery, network and model read through the OS without a new permission.";
const DEVICE_ANDROID_LOCATION_MECHANISM =
  "Location is read only when the agent asks, with the system prompt.";
const DEVICE_IOS_LOCATION_REASON = "The iOS shell has no location adapter in this build.";
const AGENT_DESKTOP_MECHANISM =
  "Rust agent runtime in the desktop shell; its own Tauri channels write assistant text and tool cards into Evolu history.";
const AGENT_WEB_ABSENT =
  "The agent runtime and its tool sandbox run in the native shells; a browser tab has neither.";
const AGENT_MOBILE_MECHANISM =
  "Rust agent runtime in the phone shell; the composer starts the turn and passes the reachable device tools.";
const AGENT_ABSENT_DECISION =
  "Add a web runtime only if the product asks for one; it needs a reviewed surface and tool policy.";

/**
 * What this tree ships, by feature and realm.
 *
 * Edit a cell only together with the code that makes it true. A non-baseline
 * cell without a matching gap entry fails `parity.test.ts`.
 */
export const CAPABILITY_MATRIX = deepFreeze({
  chat: {
    web: capability(
      "baseline",
      "Browser tab; same-origin cookie session; sealed stream through the proxy."
    ),
    desktop: capability(
      "baseline",
      "Tauri desktop; device authorization; sealed stream through the proxy."
    ),
    ios: capability(
      "baseline",
      "Tauri iOS; device authorization; sealed stream through the proxy."
    ),
    android: capability(
      "baseline",
      "Tauri Android; device authorization; sealed stream through the proxy."
    )
  },
  history: {
    web: capability("baseline", "Evolu over a SharedWorker; encrypted relay sync."),
    desktop: capability("baseline", "Evolu single-tab worker; encrypted relay sync."),
    ios: capability("baseline", "Evolu single-tab worker; encrypted relay sync."),
    android: capability("baseline", "Evolu single-tab worker; encrypted relay sync.")
  },
  search: {
    web: capability(
      "baseline",
      "Local in-memory index over decrypted history; nothing leaves the device."
    ),
    desktop: capability(
      "baseline",
      "Local in-memory index over decrypted history; nothing leaves the device."
    ),
    ios: capability(
      "baseline",
      "Local in-memory index over decrypted history; nothing leaves the device."
    ),
    android: capability(
      "baseline",
      "Local in-memory index over decrypted history; nothing leaves the device."
    )
  },
  /**
   * The model a conversation asks. The catalog is the router's; the choice is
   * the reader's. The sheet, its states and its copy are one surface on every
   * realm, and nothing about the per-device default is a shortfall.
   */
  "model.select": {
    web: capability("baseline", MODEL_SELECT_MECHANISM, MODEL_SELECT_NOTE),
    desktop: capability("baseline", MODEL_SELECT_MECHANISM, MODEL_SELECT_NOTE),
    ios: capability("baseline", MODEL_SELECT_MECHANISM, MODEL_SELECT_NOTE),
    android: capability("baseline", MODEL_SELECT_MECHANISM, MODEL_SELECT_NOTE)
  },
  /**
   * Settings ships whole on every supported realm. Device management is its
   * own capability: the page consumes it for the row instead of inferring the
   * row from how the account signed in.
   */
  settings: {
    web: capability("baseline", SETTINGS_MECHANISM),
    desktop: capability("baseline", SETTINGS_MECHANISM),
    ios: capability("baseline", SETTINGS_MECHANISM),
    android: capability("baseline", SETTINGS_MECHANISM)
  },
  /**
   * Device-local connectors. Tokens stay in the OS keychain and the system
   * browser completes OAuth; a browser tab has neither the keychain nor the
   * native command surface, so the destination is absent there rather than
   * mocked.
   */
  connections: {
    web: capability("absent", CONNECTIONS_WEB_ABSENT),
    desktop: capability("baseline", CONNECTIONS_NATIVE_MECHANISM),
    ios: capability("baseline", CONNECTIONS_NATIVE_MECHANISM),
    android: capability("baseline", CONNECTIONS_NATIVE_MECHANISM)
  },
  trust: {
    web: capability("baseline", "Tinfoil attestation verified in the browser.", TRUST_LIMIT),
    desktop: capability("baseline", "Tinfoil attestation verified in the webview.", TRUST_LIMIT),
    ios: capability("baseline", "Tinfoil attestation verified in the webview.", TRUST_LIMIT),
    android: capability("baseline", "Tinfoil attestation verified in the webview.", TRUST_LIMIT)
  },
  "auth.signIn": {
    web: capability("baseline", "Same-origin cookie session."),
    desktop: capability(
      "baseline",
      "Google via a browser handoff; email and password; device code fallback; session token in the OS credential store."
    ),
    ios: capability(
      "baseline",
      "Google via a browser handoff; email and password; device code fallback; session token in the OS credential store."
    ),
    android: capability("baseline", ANDROID_AUTH_MECHANISM)
  },
  export: {
    web: capability(
      "baseline",
      "Browser download; reported as requested, never as saved.",
      "The browser owns the download after the click."
    ),
    desktop: capability(
      "baseline",
      "Native save dialog; resolves only after the bytes are on disk."
    ),
    ios: capability(
      "baseline",
      "System share sheet; reports shared only when an activity completes.",
      "Not yet exercised on a physical device; the device checklist is in the pull request."
    ),
    android: capability("baseline", ANDROID_SAVE_MECHANISM, ANDROID_SAVE_NOTE)
  },
  "recoveryKey.save": {
    web: capability(
      "baseline",
      "Browser download of a plaintext recovery-key file.",
      "Copy remains the fallback when the browser blocks the download."
    ),
    desktop: capability("baseline", "Native save dialog of a plaintext recovery-key file."),
    ios: capability(
      "baseline",
      "System share sheet of a plaintext recovery-key file.",
      "Copy remains the fallback. Not yet exercised on a physical device; the device checklist is in the pull request."
    ),
    android: capability(
      "baseline",
      "Android system document picker of a plaintext recovery-key file.",
      "Copy remains the fallback. Not yet exercised on a physical device; the device checklist is in the pull request."
    )
  },
  "attachments.documentPreview": {
    web: capability("baseline", DOCUMENT_PREVIEW_WEB_MECHANISM),
    desktop: capability("baseline", DOCUMENT_PREVIEW_NATIVE_MECHANISM),
    ios: capability("baseline", DOCUMENT_PREVIEW_NATIVE_MECHANISM),
    android: capability("baseline", DOCUMENT_PREVIEW_NATIVE_MECHANISM)
  },
  "attachments.documentSend": {
    web: capability("baseline", DOCUMENT_SEND_MECHANISM, DOCUMENT_SEND_WEB_NOTE),
    desktop: capability("baseline", DOCUMENT_SEND_MECHANISM, DOCUMENT_SEND_NOTE),
    ios: capability("baseline", DOCUMENT_SEND_MECHANISM, DOCUMENT_SEND_NOTE),
    android: capability("baseline", DOCUMENT_SEND_MECHANISM, DOCUMENT_SEND_NOTE)
  },
  "speech.readAloud": {
    web: capability("baseline", "Platform speechSynthesis with the local-voice gate.", VOICE_LIMIT),
    desktop: capability("baseline", DESKTOP_READ_ALOUD_MECHANISM, DESKTOP_READ_ALOUD_NOTE),
    ios: capability(
      "baseline",
      "Platform speechSynthesis in the webview with the local-voice gate.",
      VOICE_LIMIT
    ),
    android: capability("baseline", ANDROID_READ_ALOUD_MECHANISM, ANDROID_READ_ALOUD_NOTE)
  },
  /**
   * The hands-free conversation. Every realm with both halves has it: streaming
   * dictation to hear the turn, and a voice that can speak the reply while it
   * is still arriving. Desktop uses local Whisper and the bundled voice; the
   * phones use the OS on-device recogniser and the platform engine, with the
   * cloud voice available on Android when chosen. Desktop runs the loop over
   * the live dictation session, while iOS and Android open one OS recogniser
   * session per turn.
   */
  "speech.voiceChat": {
    web: capability("absent", VOICE_CHAT_ABSENT),
    desktop: capability("limited", VOICE_CHAT_MECHANISM, VOICE_CHAT_NOTE),
    ios: capability("limited", PHONE_VOICE_CHAT_MECHANISM, PHONE_VOICE_CHAT_NOTE),
    android: capability("limited", ANDROID_VOICE_CHAT_MECHANISM, ANDROID_VOICE_CHAT_NOTE)
  },
  "devices.manage": {
    web: capability("baseline", "Devices destination over the same-origin session."),
    desktop: capability("absent", DEVICES_MANAGEMENT_MECHANISM),
    ios: capability("absent", DEVICES_MANAGEMENT_MECHANISM),
    android: capability("absent", DEVICES_MANAGEMENT_MECHANISM)
  },
  /**
   * Derived product capability: baseline only where `devices.manage` and
   * `auth.signIn` are baseline. Keep it in sync deliberately; do not let the
   * row and its source capabilities drift.
   */
  canManageDevices: {
    web: capability("baseline", "Devices destination over the same-origin session."),
    desktop: capability("absent", CAN_MANAGE_DEVICES_MECHANISM),
    ios: capability("absent", CAN_MANAGE_DEVICES_MECHANISM),
    android: capability("absent", CAN_MANAGE_DEVICES_MECHANISM)
  },
  /**
   * Sign-in sessions, not the device registry. The native list reads the
   * `/api/auth/device/sessions` rows; the keychain bearer never crosses IPC.
   * Revoking the current row signs the client out. The web uses the Devices
   * destination instead of a separate session list.
   */
  "sessions.manage": {
    web: capability("baseline", "Web session management through the Devices destination."),
    desktop: capability(
      "baseline",
      "Native sheet over the keychain bearer; Rust calls /api/auth/device/sessions."
    ),
    ios: capability(
      "baseline",
      "Native sheet over the keychain bearer; Rust calls /api/auth/device/sessions."
    ),
    android: capability("baseline", SESSION_SHEET_MECHANISM)
  },
  /**
   * Phone-only device actions. The rows group the commands a person says ("set
   * an alarm", "text Sam", "what's on my calendar tomorrow"), not the OS
   * intents behind them; `docs/device-actions.md` maps every command to its
   * row, payload and mechanism.
   *
   * A `limited` cell here is a platform rule, not a missing feature: an app can
   * open a composer but cannot send, and iOS has no public system-volume API.
   */
  "device.remind": {
    web: capability("absent", DEVICE_WEB_ABSENT),
    desktop: capability("absent", DEVICE_DESKTOP_ABSENT),
    ios: capability("limited", DEVICE_IOS_REMIND_MECHANISM, DEVICE_IOS_REMIND_NOTE),
    android: capability("baseline", DEVICE_ANDROID_REMIND_MECHANISM)
  },
  "device.reach": {
    web: capability("absent", DEVICE_WEB_ABSENT),
    desktop: capability("absent", DEVICE_DESKTOP_ABSENT),
    ios: capability("limited", DEVICE_IOS_REACH_MECHANISM),
    android: capability("limited", DEVICE_ANDROID_REACH_MECHANISM)
  },
  "device.agenda": {
    web: capability("absent", DEVICE_WEB_ABSENT),
    desktop: capability("absent", DEVICE_DESKTOP_ABSENT),
    ios: capability("baseline", DEVICE_IOS_AGENDA_MECHANISM),
    android: capability("baseline", DEVICE_ANDROID_AGENDA_MECHANISM)
  },
  "device.navigate": {
    web: capability("absent", DEVICE_WEB_ABSENT),
    desktop: capability("absent", DEVICE_DESKTOP_ABSENT),
    ios: capability("baseline", DEVICE_IOS_NAVIGATE_MECHANISM),
    android: capability("baseline", DEVICE_ANDROID_NAVIGATE_MECHANISM)
  },
  "device.share": {
    web: capability("absent", DEVICE_WEB_ABSENT),
    desktop: capability("absent", DEVICE_DESKTOP_ABSENT),
    ios: capability("baseline", DEVICE_IOS_SHARE_MECHANISM),
    android: capability("baseline", DEVICE_ANDROID_SHARE_MECHANISM)
  },
  "device.control": {
    web: capability("absent", DEVICE_WEB_ABSENT),
    desktop: capability("absent", DEVICE_DESKTOP_ABSENT),
    ios: capability("limited", DEVICE_IOS_CONTROL_MECHANISM),
    android: capability("limited", DEVICE_ANDROID_CONTROL_MECHANISM)
  },
  "device.status": {
    web: capability("absent", DEVICE_WEB_ABSENT),
    desktop: capability("absent", DEVICE_DESKTOP_ABSENT),
    ios: capability("baseline", DEVICE_STATUS_MECHANISM),
    android: capability("baseline", DEVICE_STATUS_MECHANISM)
  },
  /**
   * Where the phone is. A fix is read on request, never tracked in the
   * background; the system prompt is the decision point on Android, and the
   * iOS shell ships no adapter in this build.
   */
  "device.location": {
    web: capability("absent", DEVICE_WEB_ABSENT),
    desktop: capability("absent", DEVICE_DESKTOP_ABSENT),
    ios: capability("absent", DEVICE_IOS_LOCATION_REASON),
    android: capability("limited", DEVICE_ANDROID_LOCATION_MECHANISM)
  },
  "device.pay": {
    web: capability("absent", DEVICE_WEB_ABSENT),
    desktop: capability("absent", DEVICE_DESKTOP_ABSENT),
    ios: capability(
      "absent",
      "UPI is an India-only Android payment rail; iOS needs a payment-provider SDK."
    ),
    android: capability(
      "limited",
      "A upi:// intent opens the user's payment app; Cottage never sees a credential and never moves money."
    )
  },
  /**
   * The on-device agent. The runtime, its provider and its tool policy compile
   * into every native shell, and each one has the composer that starts a turn,
   * so the phone cells ship whole. Only a browser tab has no runtime.
   */
  agent: {
    web: capability("absent", AGENT_WEB_ABSENT),
    desktop: capability("baseline", AGENT_DESKTOP_MECHANISM),
    ios: capability("baseline", AGENT_MOBILE_MECHANISM),
    android: capability("baseline", AGENT_MOBILE_MECHANISM)
  }
} satisfies CapabilityMatrix) as CapabilityMatrix;

export type GapKind = "limited" | "absent";

export interface GlobalGap {
  readonly scope: "global";
  readonly feature: Feature;
  readonly kind: GapKind;
  /** One line: what is missing or limited today. */
  readonly reason: string;
  /** The product call this gap needs, where one is needed. */
  readonly decision?: string;
}

export interface RealmGap {
  readonly scope: Realm;
  readonly feature: Feature;
  readonly kind: GapKind;
  /** One line: what is missing or limited on this realm today. */
  readonly reason: string;
  /** The product call this gap needs, where one is needed. */
  readonly decision?: string;
}

export type ParityGap = GlobalGap | RealmGap;

/**
 * Limits and absences that apply to every supported realm. A `limited` gap
 * ships a smaller surface; an `absent` gap does not ship it at all.
 *
 * Empty today: settings ships whole, and documents ship on every supported
 * realm. Photos are not a feature row at all, so there is no global photo gap
 * to declare.
 */
export const GLOBAL_GAPS: readonly GlobalGap[] = deepFreeze([]);

const NATIVE_DEVICES_REASON =
  "Device linking and native session management exist; the server device registry's list/remove is cookie-only on the web.";
const NATIVE_DEVICES_DECISION =
  "Add a bearer/device-key list/remove endpoint for the server device registry if native device removal is required; sessions are already native via sessions.manage.";

/** The eight phone-only rows, in `FEATURES` order. */
const DEVICE_ABSENT_FEATURES: readonly Feature[] = [
  "device.remind",
  "device.reach",
  "device.agenda",
  "device.navigate",
  "device.share",
  "device.control",
  "device.status",
  "device.location",
  "device.pay"
];

/**
 * Every device-action row on a realm with no adapter.
 *
 * The browser tab and the desktop shell share one reason shape and one product
 * decision: device actions are a phone surface, and neither realm has an
 * adapter. One declaration keeps the sixteen cells from drifting apart.
 */
function deviceAbsences(scope: "web" | "desktop"): readonly RealmGap[] {
  const reason = scope === "web" ? DEVICE_WEB_ABSENT : DEVICE_DESKTOP_ABSENT;

  return DEVICE_ABSENT_FEATURES.map((feature) => ({
    scope,
    feature,
    kind: "absent" as const,
    reason,
    decision: DEVICE_ABSENT_DECISION
  }));
}

const DEVICE_IOS_REACH_DECISION =
  "Keep the user's tap: a silent send would need a restricted permission Apple does not grant to a third-party app.";
const DEVICE_IOS_CONTROL_DECISION =
  "Keep brightness and torch only; a system-volume write would need a private API.";
const DEVICE_IOS_PAY_REASON =
  "UPI is an India-only Android payment rail; iOS needs a payment-provider SDK.";
const DEVICE_IOS_PAY_DECISION =
  "Add a payment-provider SDK on iOS only if the product takes payments there; UPI stays Android-only.";
const DEVICE_IOS_LOCATION_DECISION =
  "Add a Core Location adapter only if the product asks for one; the read stays on demand.";
const DEVICE_ANDROID_LOCATION_DECISION =
  "Keep the prompt at the first call; background or continuous location would be a separate feature and a Play declaration.";
const DEVICE_ANDROID_REACH_DECISION =
  "Keep the user's tap on every reach action; a silent send would need SEND_SMS and a Play declaration the product does not make.";
const DEVICE_ANDROID_CONTROL_DECISION =
  "Keep brightness as a window override; writing the system level would need the settings special access and a second prompt.";
const DEVICE_ANDROID_PAY_DECISION =
  "Keep UPI as an intent; taking the payment in-app would need a provider SDK and a new store review.";

/**
 * Per-realm gaps. Every non-baseline cell has an entry here; the reason is one
 * line, and the decision is present where the gap needs a product call rather
 * than more engineering.
 */
export const REALM_GAPS: Readonly<Record<Realm, readonly RealmGap[]>> = deepFreeze({
  web: [
    ...deviceAbsences("web"),
    {
      scope: "web",
      feature: "connections",
      kind: "absent",
      reason: CONNECTIONS_WEB_ABSENT,
      decision:
        "Add a browser connector runtime only if the product asks for one; it needs a reviewed token store and redirect surface."
    },
    {
      scope: "web",
      feature: "agent",
      kind: "absent",
      reason: AGENT_WEB_ABSENT,
      decision: AGENT_ABSENT_DECISION
    },
    {
      scope: "web",
      feature: "speech.voiceChat",
      kind: "absent",
      reason: VOICE_CHAT_ABSENT,
      decision: VOICE_CHAT_DECISION
    }
  ],
  desktop: [
    ...deviceAbsences("desktop"),
    {
      scope: "desktop",
      feature: "devices.manage",
      kind: "absent",
      reason: NATIVE_DEVICES_REASON,
      decision: NATIVE_DEVICES_DECISION
    },
    {
      scope: "desktop",
      feature: "canManageDevices",
      kind: "absent",
      reason: CAN_MANAGE_DEVICES_MECHANISM,
      decision: NATIVE_DEVICES_DECISION
    },
    {
      scope: "desktop",
      feature: "speech.voiceChat",
      kind: "limited",
      reason: VOICE_CHAT_NOTE,
      decision:
        "The loop asks for the interruptible reply; its echo behaviour on hardware is still unmeasured, which is what keeps the cell limited."
    }
  ],
  ios: [
    {
      scope: "ios",
      feature: "devices.manage",
      kind: "absent",
      reason: NATIVE_DEVICES_REASON,
      decision: NATIVE_DEVICES_DECISION
    },
    {
      scope: "ios",
      feature: "canManageDevices",
      kind: "absent",
      reason: CAN_MANAGE_DEVICES_MECHANISM,
      decision: NATIVE_DEVICES_DECISION
    },
    {
      scope: "ios",
      feature: "device.remind",
      kind: "limited",
      reason: DEVICE_IOS_REMIND_MECHANISM
    },
    {
      scope: "ios",
      feature: "device.reach",
      kind: "limited",
      reason: DEVICE_IOS_REACH_MECHANISM,
      decision: DEVICE_IOS_REACH_DECISION
    },
    {
      scope: "ios",
      feature: "device.control",
      kind: "limited",
      reason: DEVICE_IOS_CONTROL_MECHANISM,
      decision: DEVICE_IOS_CONTROL_DECISION
    },
    {
      scope: "ios",
      feature: "device.location",
      kind: "absent",
      reason: DEVICE_IOS_LOCATION_REASON,
      decision: DEVICE_IOS_LOCATION_DECISION
    },
    {
      scope: "ios",
      feature: "device.pay",
      kind: "absent",
      reason: DEVICE_IOS_PAY_REASON,
      decision: DEVICE_IOS_PAY_DECISION
    },
    {
      scope: "ios",
      feature: "speech.voiceChat",
      kind: "limited",
      reason: PHONE_VOICE_CHAT_NOTE,
      decision: PHONE_VOICE_CHAT_DECISION
    }
  ],
  android: [
    {
      scope: "android",
      feature: "devices.manage",
      kind: "absent",
      reason: NATIVE_DEVICES_REASON,
      decision: NATIVE_DEVICES_DECISION
    },
    {
      scope: "android",
      feature: "canManageDevices",
      kind: "absent",
      reason: CAN_MANAGE_DEVICES_MECHANISM,
      decision: NATIVE_DEVICES_DECISION
    },
    {
      scope: "android",
      feature: "device.reach",
      kind: "limited",
      reason: DEVICE_ANDROID_REACH_MECHANISM,
      decision: DEVICE_ANDROID_REACH_DECISION
    },
    {
      scope: "android",
      feature: "device.control",
      kind: "limited",
      reason: DEVICE_ANDROID_CONTROL_MECHANISM,
      decision: DEVICE_ANDROID_CONTROL_DECISION
    },
    {
      scope: "android",
      feature: "device.location",
      kind: "limited",
      reason: DEVICE_ANDROID_LOCATION_MECHANISM,
      decision: DEVICE_ANDROID_LOCATION_DECISION
    },
    {
      scope: "android",
      feature: "device.pay",
      kind: "limited",
      reason:
        "A upi:// intent opens the user's payment app; Cottage never sees a credential and never moves money.",
      decision: DEVICE_ANDROID_PAY_DECISION
    },
    {
      scope: "android",
      feature: "speech.voiceChat",
      kind: "limited",
      reason: ANDROID_VOICE_CHAT_NOTE,
      decision: ANDROID_VOICE_CHAT_DECISION
    }
  ]
});

/** The identity of a gap. Reasons and decisions live in the matrix, not here. */
export interface GapIdentity {
  readonly scope: "global" | Realm;
  readonly feature: Feature;
  readonly kind: GapKind;
}

export type CapabilityCells = Readonly<Record<Realm, Readonly<Record<Feature, CapabilityState>>>>;

/** The full committed contract: realms, features, every cell, and gap identities. */
export interface ParitySnapshot {
  readonly realms: readonly Realm[];
  readonly features: readonly Feature[];
  readonly cells: CapabilityCells;
  readonly gaps: readonly GapIdentity[];
}

function allGaps(): ParityGap[] {
  return [...GLOBAL_GAPS, ...REALMS.flatMap((realm) => REALM_GAPS[realm])];
}

function gapIdentity(gap: ParityGap): GapIdentity {
  return { scope: gap.scope, feature: gap.feature, kind: gap.kind };
}

/**
 * The current contract as a plain snapshot.
 *
 * Pure: it returns new objects, shares only frozen values, and reads no global
 * state. The test deep-compares it against the committed baseline; production
 * code should read {@link capabilityFor} instead of copying the matrix.
 */
export function parityMatrix(): ParitySnapshot {
  const cells = {} as Record<Realm, Record<Feature, CapabilityState>>;
  for (const realm of REALMS) {
    cells[realm] = {} as Record<Feature, CapabilityState>;
    for (const feature of FEATURES) {
      cells[realm][feature] = CAPABILITY_MATRIX[feature][realm].state;
    }
  }

  return {
    realms: [...REALMS],
    features: [...FEATURES],
    cells,
    gaps: allGaps().map(gapIdentity)
  };
}

export function isSupportedRealm(realm: Realm): realm is SupportedRealm {
  return (SUPPORTED_REALMS as readonly Realm[]).includes(realm);
}

export function capabilityFor(feature: Feature, realm: Realm): Capability {
  return CAPABILITY_MATRIX[feature][realm];
}

/** Only `baseline` counts as baseline; `limited` is a declared shortfall. */
export function isBaseline(feature: Feature, realm: Realm): boolean {
  return CAPABILITY_MATRIX[feature][realm].state === "baseline";
}

export function isLimited(feature: Feature, realm: Realm): boolean {
  return CAPABILITY_MATRIX[feature][realm].state === "limited";
}

/** A stable gap identity, used by the committed baseline. */
export function gapKey(gap: Pick<GapIdentity, "scope" | "feature">): string {
  return `${gap.scope}:${gap.feature}`;
}

export type GapInput = string | Pick<GapIdentity, "scope" | "feature">;

export type ParityBaseline = { readonly gaps: readonly GapInput[] } | readonly GapInput[];

function baselineKeys(previous: ParityBaseline): ReadonlySet<string> {
  const gaps: readonly GapInput[] = Array.isArray(previous)
    ? (previous as readonly GapInput[])
    : (previous as { readonly gaps: readonly GapInput[] }).gaps;

  return new Set(gaps.map((gap) => (typeof gap === "string" ? gap : gapKey(gap))));
}

/**
 * Fail when the current matrix has a gap the baseline does not know about.
 *
 * The full matrix comparison is in `parity.test.ts`: this helper only catches
 * an added identity early, before the deeper diff is read. Reasons and
 * decisions live in `GLOBAL_GAPS` and `REALM_GAPS`; the baseline records only
 * the scope, feature and kind.
 */
export function assertNoNewGaps(previous: ParityBaseline): void {
  const known = baselineKeys(previous);
  const added = allGaps().filter((gap) => !known.has(gapKey(gap)));

  if (added.length > 0) {
    const lines = added.map((gap) => `  ${gapKey(gap)} — ${gap.reason}`);
    throw new Error(
      `New parity gap(s) are not in the committed snapshot:\n${lines.join("\n")}\n\n` +
        "Add the reason and decision in src/platform/capabilities.ts, then update " +
        "src/platform/parity-baseline.json with the full matrix. The baseline records " +
        "identities only; it does not carry reasons or decisions."
    );
  }
}
