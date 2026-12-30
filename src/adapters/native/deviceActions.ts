/**
 * The native adapter for device actions.
 *
 * One Tauri command carries every action (`docs/device-actions.md`), so this
 * file is a table, not a mechanism: each method names the action and hands the
 * OS a payload. Nothing here decides what an action means, and nothing here
 * invents a fallback; a realm without the command rejects `unavailable`.
 *
 * The command exists only on the two phone shells. On web and desktop the
 * invoke rejects because there is no such command, which maps to the same
 * `unavailable` code the capability matrix already declares.
 */

import { defaultInvoke, type Invoke } from "@/platform/invoke";
import {
  DeviceActionError,
  type AgendaQuery,
  type AgendaResult,
  type AlarmRequest,
  type BrightnessRequest,
  type BrightnessResult,
  type CalendarEventInput,
  type CalendarWriteResult,
  type CallRequest,
  type ClipboardText,
  type ClipboardWriteResult,
  type ContactQuery,
  type ContactResult,
  type DeviceActionErrorCode,
  type DeviceActionId,
  type DeviceActionsPort,
  type DeviceStatus,
  type DeviceTime,
  type EmailRequest,
  type FlashlightRequest,
  type FlashlightResult,
  type LocationResult,
  type MessageRequest,
  type NoteInput,
  type NoteList,
  type NoteResult,
  type NavigateRequest,
  type OpenedResult,
  type PaymentResult,
  type ScheduledResult,
  type ShareRequest,
  type TimeRequest,
  type TimerRequest,
  type UpiRequest,
  type VolumeRequest,
  type VolumeResult
} from "@/ports/deviceActions";

const CODES: readonly DeviceActionErrorCode[] = [
  "unavailable",
  "permission-denied",
  "invalid",
  "failed",
  "cancelled"
];

function isCode(value: unknown): value is DeviceActionErrorCode {
  return typeof value === "string" && (CODES as readonly string[]).includes(value);
}

/**
 * A rejection is either the plugin's `{ code, message }` or a shell error.
 *
 * A shell error (no such command, plugin not loaded, bridge torn down) is
 * `unavailable`: from the feature's side the mechanism does not exist on this
 * device, which is exactly what that code means.
 */
function toActionError(error: unknown): DeviceActionError {
  if (error && typeof error === "object") {
    const payload = error as { code?: unknown; message?: unknown };
    if (isCode(payload.code)) {
      const message = typeof payload.message === "string" ? payload.message : payload.code;
      return new DeviceActionError(payload.code, message);
    }
  }
  const message = error instanceof Error ? error.message : String(error);
  return new DeviceActionError("unavailable", message);
}

export interface DeviceActionsOptions {
  /** Test seam: stand in for the Tauri command. */
  readonly invoke?: Invoke;
}

export function createDeviceActionsPort(options: DeviceActionsOptions = {}): DeviceActionsPort {
  const invoke = options.invoke ?? defaultInvoke;

  async function call<T>(action: DeviceActionId, args?: Record<string, unknown>): Promise<T> {
    try {
      return (await invoke("device_action", { action, args: args ?? null })) as T;
    } catch (error) {
      throw toActionError(error);
    }
  }

  return {
    setAlarm: (request: AlarmRequest) => call<ScheduledResult>("alarm_set", { ...request }),
    startTimer: (request: TimerRequest) => call<ScheduledResult>("timer_start", { ...request }),
    placeCall: (request: CallRequest) => call<OpenedResult>("call_place", { ...request }),
    composeMessage: (request: MessageRequest) =>
      call<OpenedResult>("message_compose", { ...request }),
    composeEmail: (request: EmailRequest) => call<OpenedResult>("email_compose", { ...request }),
    findContacts: (query: ContactQuery) => call<ContactResult>("contact_find", { ...query }),
    createEvent: (event: CalendarEventInput) =>
      call<CalendarWriteResult>("calendar_create", { ...event }),
    readAgenda: (query: AgendaQuery) => call<AgendaResult>("calendar_agenda", { ...query }),
    navigate: (request: NavigateRequest) => call<OpenedResult>("navigate", { ...request }),
    shareText: (request: ShareRequest) => call<OpenedResult>("share_text", { ...request }),
    readClipboard: () => call<ClipboardText>("clipboard_read"),
    writeClipboard: (text: string) => call<ClipboardWriteResult>("clipboard_write", { text }),
    setFlashlight: (request: FlashlightRequest) =>
      call<FlashlightResult>("flashlight_set", { ...request }),
    setVolume: (request: VolumeRequest) => call<VolumeResult>("volume_set", { ...request }),
    setBrightness: (request: BrightnessRequest) =>
      call<BrightnessResult>("brightness_set", { ...request }),
    readStatus: () => call<DeviceStatus>("device_status"),
    readTime: (request: TimeRequest) => call<DeviceTime>("time_now", { ...request }),
    readLocation: () => call<LocationResult>("location_current"),
    saveNote: (note: NoteInput) => call<NoteResult>("note_save", { ...note }),
    listNotes: () => call<NoteList>("note_list"),
    payWithUpi: (request: UpiRequest) => call<PaymentResult>("payment_upi", { ...request })
  };
}
