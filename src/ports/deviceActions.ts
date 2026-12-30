/**
 * The device-action surface. A feature asks the phone to do something and gets
 * back what the OS actually did; the realm chooses the mechanism.
 *
 * Two rules shape every type here, and `docs/device-actions.md` is the native
 * side of both:
 *
 * - The app never sends a message or places a call on its own. A call opens the
 *   dialer and a message opens the composer, so every preview the feature
 *   builds is exactly what the user will see before they tap send.
 * - An action is either `done` by the app or `opened` for the user. A result
 *   never claims more than the OS confirmed, which is why an alarm reports
 *   `scheduled` and a share reports `opened`.
 *
 * A realm without the mechanism throws {@link DeviceActionError} with code
 * `unavailable`. Feature code switches on the code, never on a message.
 */

/** Why a device action did not happen. */
export type DeviceActionErrorCode =
  | "unavailable"
  | "permission-denied"
  | "invalid"
  | "failed"
  | "cancelled";

/** A failed device action. The code is the contract; the message is diagnostic. */
export class DeviceActionError extends Error {
  readonly code: DeviceActionErrorCode;

  constructor(code: DeviceActionErrorCode, message: string) {
    super(message);
    this.name = "DeviceActionError";
    this.code = code;
  }
}

/** Every action the native side implements, in the order the docs list them. */
export const DEVICE_ACTION_IDS = [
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
  "payment_upi"
] as const;

export type DeviceActionId = (typeof DEVICE_ACTION_IDS)[number];

/** Weekdays in the wire format: 1 is Monday, 7 is Sunday (ISO 8601). */
export type Weekday = 1 | 2 | 3 | 4 | 5 | 6 | 7;

/** An alarm time, optionally repeating. */
export interface AlarmRequest {
  readonly hour: number;
  readonly minute: number;
  readonly label?: string;
  readonly days?: readonly Weekday[];
}

/** An alarm or timer the OS accepted. */
export interface ScheduledResult {
  readonly scheduled: boolean;
}

export interface TimerRequest {
  readonly seconds: number;
  readonly label?: string;
}

/**
 * A surface the app handed to the user: the dialer, a composer, a share sheet,
 * a maps app. `opened` is true only after the OS accepted the intent; it never
 * means the user completed the action.
 */
export interface OpenedResult {
  readonly opened: boolean;
}

/** A call target. A number dials directly; a name is resolved by the dialer. */
export interface CallRequest {
  readonly number?: string;
  readonly name?: string;
}

export type MessageChannel = "sms" | "whatsapp" | "telegram";

export interface MessageRequest {
  readonly channel: MessageChannel;
  /** A number for SMS, or the channel's own recipient id. */
  readonly recipient?: string;
  readonly body?: string;
}

export interface EmailRequest {
  readonly to?: readonly string[];
  readonly subject?: string;
  readonly body?: string;
}

/** One contact row, flattened to what a chat reply can show. */
export interface DeviceContact {
  readonly id: string;
  readonly name: string;
  readonly numbers: readonly string[];
  readonly emails: readonly string[];
}

export interface ContactQuery {
  readonly query: string;
  readonly limit?: number;
}

export interface ContactResult {
  readonly contacts: readonly DeviceContact[];
}

/** An event the app writes into the user's calendar. Times are ISO 8601. */
export interface CalendarEventInput {
  readonly title: string;
  readonly start: string;
  readonly end?: string;
  readonly location?: string;
  readonly notes?: string;
  readonly allDay?: boolean;
}

export interface CalendarWriteResult {
  readonly created: boolean;
  readonly id?: string;
}

export interface DeviceCalendarEvent {
  readonly id: string;
  readonly title: string;
  readonly start: string;
  readonly end: string;
  readonly allDay: boolean;
  readonly location?: string;
}

export interface AgendaQuery {
  /** How many days from now to read. The tool manifest caps this at 60. */
  readonly days: number;
}

export interface AgendaResult {
  readonly events: readonly DeviceCalendarEvent[];
}

export type TravelMode = "drive" | "walk" | "transit";

export interface NavigateRequest {
  readonly destination: string;
  readonly mode?: TravelMode;
}

export interface ShareRequest {
  readonly text: string;
  readonly url?: string;
}

export interface ClipboardText {
  readonly text: string;
}

export interface ClipboardWriteResult {
  readonly written: boolean;
}

export interface FlashlightRequest {
  readonly on: boolean;
}

export interface FlashlightResult {
  readonly on: boolean;
}

export interface VolumeRequest {
  /** 0 to 100. The OS owns the actual step. */
  readonly percent: number;
}

export interface VolumeResult {
  readonly percent: number;
}

export interface BrightnessRequest {
  /** 0 to 100. */
  readonly percent: number;
}

export interface BrightnessResult {
  /** The override applies to Cottage's own window, not the system setting. */
  readonly applied: "window";
}

/** What the phone is, as far as the app can see without a new permission. */
export interface DeviceStatus {
  readonly platform: "android" | "ios";
  readonly osVersion: string;
  readonly model: string;
  readonly battery?: number;
  readonly charging?: boolean;
  readonly network?: "wifi" | "cellular" | "offline" | "unknown";
}

/** A clock read. `zone` is an IANA name; one the phone does not know falls back to the device zone. */
export interface TimeRequest {
  readonly zone?: string;
}

export interface DeviceTime {
  /** ISO 8601 with the offset of the zone that answered. */
  readonly iso: string;
  /** The IANA zone the phone used. */
  readonly zone: string;
  readonly epochMillis: number;
}

/** Where the phone is. `accuracyMeters` is the radius the OS reported. */
export interface LocationResult {
  readonly latitude: number;
  readonly longitude: number;
  readonly accuracyMeters: number;
  /** ISO 8601 of the fix itself, not of the answer. */
  readonly fetchedAtIso: string;
}

/** A note kept by the app. `remindAt` is a local notification, not a calendar row. */
export interface NoteInput {
  readonly text: string;
  readonly remindAt?: string;
}

export interface NoteResult {
  readonly saved: boolean;
  readonly id: string;
}

export interface DeviceNote {
  readonly id: string;
  readonly text: string;
  readonly createdAt: string;
  readonly remindAt?: string;
}

export interface NoteList {
  readonly notes: readonly DeviceNote[];
}

/** A UPI intent payload. The payment app confirms the amount, never Cottage. */
export interface UpiRequest {
  /**
   * A payee phone number. Only the payment app can turn it into a UPI ID, so
   * Cottage hands it over and never invents an address.
   */
  readonly phone?: string;
  readonly vpa?: string;
  readonly name?: string;
  readonly amount?: string;
  readonly note?: string;
}

/**
 * A payment handoff. `moneySent` is always false: Cottage opens the payment
 * app and never moves money itself.
 */
export interface PaymentResult extends OpenedResult {
  /** True when the payment app still has to identify the payee. */
  readonly handedOff?: boolean;
  readonly moneySent?: false;
}

/**
 * The device-action port.
 *
 * One method per action so a feature reads like the sentence the user said.
 * Every method rejects with {@link DeviceActionError}; none returns a failure
 * value, because a silent `false` is how "it did nothing" becomes a bug report
 * with no code.
 */
export interface DeviceActionsPort {
  setAlarm(request: AlarmRequest): Promise<ScheduledResult>;
  startTimer(request: TimerRequest): Promise<ScheduledResult>;
  placeCall(request: CallRequest): Promise<OpenedResult>;
  composeMessage(request: MessageRequest): Promise<OpenedResult>;
  composeEmail(request: EmailRequest): Promise<OpenedResult>;
  findContacts(query: ContactQuery): Promise<ContactResult>;
  createEvent(event: CalendarEventInput): Promise<CalendarWriteResult>;
  readAgenda(query: AgendaQuery): Promise<AgendaResult>;
  navigate(request: NavigateRequest): Promise<OpenedResult>;
  shareText(request: ShareRequest): Promise<OpenedResult>;
  readClipboard(): Promise<ClipboardText>;
  writeClipboard(text: string): Promise<ClipboardWriteResult>;
  setFlashlight(request: FlashlightRequest): Promise<FlashlightResult>;
  setVolume(request: VolumeRequest): Promise<VolumeResult>;
  setBrightness(request: BrightnessRequest): Promise<BrightnessResult>;
  readStatus(): Promise<DeviceStatus>;
  readTime(request: TimeRequest): Promise<DeviceTime>;
  readLocation(): Promise<LocationResult>;
  saveNote(note: NoteInput): Promise<NoteResult>;
  listNotes(): Promise<NoteList>;
  payWithUpi(request: UpiRequest): Promise<PaymentResult>;
}
