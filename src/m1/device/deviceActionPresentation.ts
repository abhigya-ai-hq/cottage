/**
 * The words a device action is shown with.
 *
 * The tool manifest (`src/ports/deviceActionTools.ts`) is the machine's copy:
 * it names the parameters a planner fills and the sentence the sheet reuses.
 * This module turns that plus an argument record into what a person reads — the
 * button, one summary line, the row label and value for each argument, the
 * sentence for a finished action, and the sentence for each failure code.
 *
 * It is pure and React-free on purpose: every rule below is asserted in
 * `deviceActionPresentation.test.ts`, and the same words are reused by the
 * picker, the confirmation sheet and the composer's accessible name.
 */

import type { Realm } from "@/platform/capabilities";
import type { DeviceActionErrorCode, DeviceActionId } from "@/ports/deviceActions";
import type { DeviceToolParameter, DeviceToolSpec } from "@/ports/deviceActionTools";

/** A value the picker can hand to the port. Arrays are the list parameter types. */
export type DeviceActionValue = string | number | boolean | readonly string[] | readonly number[];

export type DeviceActionArguments = Readonly<Record<string, DeviceActionValue | undefined>>;

/** The picker's raw control state: one string per parameter, keyed by name. */
export type DeviceArgumentDraft = Readonly<Record<string, string>>;

const WEEKDAY_NAMES = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"] as const;
const MONTH_NAMES = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec"
] as const;

/**
 * Short labels for parameters whose wire name is not a word a person reads in
 * an interface ("vpa", "url"). Every other name is humanised from its camel
 * case; a test walks the manifest so a new parameter cannot land unlabelled.
 */
const PARAMETER_LABELS: Readonly<Record<string, string>> = {
  query: "Search for",
  limit: "How many",
  remindAt: "Remind at",
  vpa: "UPI address",
  url: "Link",
  to: "To",
  on: "On",
  percent: "Percent",
  seconds: "Seconds",
  allDay: "All day",
  days: "Days"
};

/**
 * The few names that mean something different in one tool. A `name` is a
 * person in a call and a payee in a payment; an `on` is a torch, not a switch.
 */
const TOOL_PARAMETER_LABELS: Readonly<
  Partial<Record<DeviceActionId, Readonly<Record<string, string>>>>
> = {
  flashlight_set: { on: "Torch" },
  payment_upi: { name: "Payee" },
  calendar_agenda: { days: "Days ahead" },
  alarm_set: { days: "Repeat" },
  message_compose: { body: "Message" },
  navigate: { mode: "Travel" }
};

/**
 * The words the closed sets are shown with. The wire values stay in the
 * manifest; these are the names a phone's own surfaces use.
 */
const VALUE_LABELS: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  channel: { sms: "Messages", whatsapp: "WhatsApp", telegram: "Telegram" },
  mode: { drive: "Driving", walk: "Walking", transit: "Transit" }
};

/** One group of the picker: a capability row, in a person's words. */
export interface DeviceToolGroup {
  readonly title: string;
  /** The row this group is filtered by; absent rows are not listed. */
  readonly feature:
    | "device.remind"
    | "device.reach"
    | "device.agenda"
    | "device.navigate"
    | "device.share"
    | "device.control"
    | "device.status"
    | "device.location"
    | "device.pay";
  readonly toolIds: readonly DeviceActionId[];
}

/**
 * Every tool, once. The order is the order a person reaches for them: what a
 * phone is for first, what it can report last.
 */
export const DEVICE_TOOL_GROUPS: readonly DeviceToolGroup[] = Object.freeze([
  {
    feature: "device.remind",
    title: "Reminders",
    toolIds: ["alarm_set", "timer_start", "note_save", "note_list"]
  },
  {
    feature: "device.reach",
    title: "Calls and messages",
    toolIds: ["call_place", "message_compose", "email_compose", "contact_find"]
  },
  {
    feature: "device.agenda",
    title: "Calendar",
    toolIds: ["calendar_create", "calendar_agenda"]
  },
  { feature: "device.navigate", title: "Directions", toolIds: ["navigate"] },
  {
    feature: "device.share",
    title: "Share and clipboard",
    toolIds: ["share_text", "clipboard_read", "clipboard_write"]
  },
  {
    feature: "device.control",
    title: "Controls",
    toolIds: ["flashlight_set", "volume_set", "brightness_set"]
  },
  { feature: "device.status", title: "This device", toolIds: ["device_status", "time_now"] },
  { feature: "device.location", title: "Location", toolIds: ["location_current"] },
  { feature: "device.pay", title: "Payments", toolIds: ["payment_upi"] }
]);

// ---------------------------------------------------------------------------
// Labels
// ---------------------------------------------------------------------------

/** The confirm control's words: the manifest's own imperative label. */
export function deviceActionLabel(tool: DeviceToolSpec): string {
  return tool.label;
}

/** "remindAt" → "Remind at", "allDay" → "All day". */
function humaniseName(name: string): string {
  const spaced = name.replace(/([a-z0-9])([A-Z])/g, "$1 $2").toLowerCase();
  return spaced.charAt(0).toUpperCase() + spaced.slice(1);
}

/** The label above one parameter's control. */
export function deviceParameterLabel(
  parameter: DeviceToolParameter,
  toolId?: DeviceActionId
): string {
  const override =
    toolId === undefined ? undefined : TOOL_PARAMETER_LABELS[toolId]?.[parameter.name];
  return override ?? PARAMETER_LABELS[parameter.name] ?? humaniseName(parameter.name);
}

/** The parameters the native side reads as an ISO 8601 timestamp. */
const MOMENT_PARAMETERS = ["start", "end", "remindAt"] as const;

/** One example, both in the hint and as the field's placeholder. */
export const MOMENT_EXAMPLE = "2026-12-08T17:00";

const MOMENT_HINT = "Date and time, like 8 Dec 2026, 5:00 pm";

function isMomentParameter(name: string): boolean {
  return (MOMENT_PARAMETERS as readonly string[]).includes(name);
}

/** Whether this parameter is a timestamp, so a field can show the example. */
export function deviceParameterIsMoment(parameter: DeviceToolParameter): boolean {
  return isMomentParameter(parameter.name);
}

/**
 * The quiet line under a control. A range is stated; a list says how it is
 * written down. A dropdown needs neither, because its options say both.
 */
export function deviceParameterHint(parameter: DeviceToolParameter): string | undefined {
  if (parameter.type === "boolean" || parameter.values !== undefined) return undefined;

  // A date and time is typed, so the shape is stated. A guessed format lands in
  // a refusal from the OS that cannot tell the reader how to correct it.
  if (isMomentParameter(parameter.name)) return MOMENT_HINT;

  if (parameter.type === "strings" || parameter.type === "numbers") {
    const range =
      parameter.minimum !== undefined && parameter.maximum !== undefined
        ? `Each from ${parameter.minimum} to ${parameter.maximum}.`
        : undefined;
    return [range, "Separate with commas."].filter(Boolean).join(" ");
  }

  if (parameter.minimum !== undefined && parameter.maximum !== undefined) {
    return `${parameter.minimum} to ${parameter.maximum}.`;
  }
  if (parameter.minimum !== undefined) return `${parameter.minimum} or more.`;
  if (parameter.maximum !== undefined) return `${parameter.maximum} or less.`;
  return undefined;
}

/** The name a closed set's value is shown with. */
function deviceValueLabel(name: string, value: string): string {
  return VALUE_LABELS[name]?.[value] ?? value;
}

/** The name a closed set's value is shown with. */
export function deviceParameterValueLabel(parameter: DeviceToolParameter, value: string): string {
  return deviceValueLabel(parameter.name, value);
}

// ---------------------------------------------------------------------------
// Draft → arguments
// ---------------------------------------------------------------------------

export interface DeviceArgumentsResult {
  readonly ok: boolean;
  readonly arguments: DeviceActionArguments;
  /** One sentence per field that needs fixing, keyed by parameter name. */
  readonly errors: Readonly<Record<string, string>>;
}

function splitList(draft: string): string[] {
  return draft
    .split(",")
    .map((part) => part.trim())
    .filter((part) => part !== "");
}

function numberError(parameter: DeviceToolParameter): string {
  if (parameter.minimum !== undefined && parameter.maximum !== undefined) {
    return `Use a number from ${parameter.minimum} to ${parameter.maximum}.`;
  }
  if (parameter.minimum !== undefined) return `Use ${parameter.minimum} or more.`;
  return "Use a number.";
}

/**
 * Reads the picker's controls into the values the port takes, and refuses what
 * the manifest says is out of range. Nothing is coerced silently: a number that
 * is not a number is an error on its own field, not a zero.
 */
export function buildDeviceArguments(
  tool: DeviceToolSpec,
  draft: DeviceArgumentDraft
): DeviceArgumentsResult {
  const built: Record<string, DeviceActionValue> = {};
  const errors: Record<string, string> = {};

  for (const parameter of tool.parameters) {
    const raw = (draft[parameter.name] ?? "").trim();
    const required = parameter.required === true;

    if (raw === "") {
      if (required)
        errors[parameter.name] = `${deviceParameterLabel(parameter, tool.id)} is needed.`;
      continue;
    }

    switch (parameter.type) {
      case "string": {
        if (parameter.values !== undefined && !parameter.values.includes(raw)) {
          errors[parameter.name] = "Choose one of the listed options.";
          break;
        }
        built[parameter.name] = raw;
        break;
      }
      case "number": {
        const value = Number(raw);
        if (!Number.isFinite(value)) {
          errors[parameter.name] = numberError(parameter);
          break;
        }
        if (
          (parameter.minimum !== undefined && value < parameter.minimum) ||
          (parameter.maximum !== undefined && value > parameter.maximum)
        ) {
          errors[parameter.name] = numberError(parameter);
          break;
        }
        built[parameter.name] = value;
        break;
      }
      case "boolean": {
        if (raw !== "on" && raw !== "off") {
          errors[parameter.name] = "Choose on or off.";
          break;
        }
        built[parameter.name] = raw === "on";
        break;
      }
      case "strings": {
        built[parameter.name] = splitList(raw);
        break;
      }
      case "numbers": {
        const values = splitList(raw).map((part) => Number(part));
        if (values.some((value) => !Number.isFinite(value))) {
          errors[parameter.name] =
            parameter.maximum === 7 && parameter.minimum === 1
              ? "Use the numbers 1 to 7, separated by commas."
              : "Use numbers, separated by commas.";
          break;
        }
        const outOfRange = values.some(
          (value) =>
            (parameter.minimum !== undefined && value < parameter.minimum) ||
            (parameter.maximum !== undefined && value > parameter.maximum)
        );
        if (outOfRange) {
          errors[parameter.name] =
            parameter.maximum === 7 && parameter.minimum === 1
              ? "Use the numbers 1 to 7, separated by commas."
              : numberError(parameter);
          break;
        }
        built[parameter.name] = values;
        break;
      }
      default: {
        // Every manifest type is handled above; this keeps an added type a
        // compile error rather than a silently ignored field.
        const unreachable: never = parameter.type;
        void unreachable;
      }
    }
  }

  return {
    ok: Object.keys(errors).length === 0,
    arguments: built,
    errors
  };
}

// ---------------------------------------------------------------------------
// Arguments → words
// ---------------------------------------------------------------------------

function asText(args: DeviceActionArguments, name: string): string | null {
  const value = args[name];
  return typeof value === "string" && value.trim() !== "" ? value.trim() : null;
}

function asNumber(args: DeviceActionArguments, name: string): number | null {
  const value = args[name];
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function asFlag(args: DeviceActionArguments, name: string): boolean | null {
  const value = args[name];
  return typeof value === "boolean" ? value : null;
}

function asNumbers(args: DeviceActionArguments, name: string): number[] | null {
  const value = args[name];
  if (!Array.isArray(value)) return null;
  const numbers = value.filter((entry): entry is number => typeof entry === "number");
  return numbers.length === value.length ? numbers : null;
}

function asStrings(args: DeviceActionArguments, name: string): string[] | null {
  const value = args[name];
  if (!Array.isArray(value)) return null;
  const strings = value.filter((entry): entry is string => typeof entry === "string");
  return strings.length === value.length ? strings : null;
}

/** Collapses whitespace and stops a long value taking the whole line. */
function preview(text: string, limit = 60): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length <= limit ? flat : `${flat.slice(0, limit - 1).trimEnd()}…`;
}

/** `300` → "5 minutes", `90` → "1 minute 30 seconds", `45` → "45 seconds". */
export function formatDeviceDuration(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return "0 seconds";
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  const rest = Math.round(seconds % 60);
  const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? "" : "s"}`;

  const parts: string[] = [];
  if (hours > 0) parts.push(plural(hours, "hour"));
  if (minutes > 0) parts.push(plural(minutes, "minute"));
  // A remainder is only worth saying when nothing larger carries the value.
  if (rest > 0 && parts.length < 2) parts.push(plural(rest, "second"));
  return parts.join(" ");
}

/** A 24-hour pair in the phone's clock: `5:00 pm`, `12:05 am`. */
export function formatDeviceClock(hour: number, minute: number): string {
  const safeHour = Math.min(23, Math.max(0, Math.trunc(hour)));
  const safeMinute = Math.min(59, Math.max(0, Math.trunc(minute)));
  const suffix = safeHour < 12 ? "am" : "pm";
  const twelve = safeHour % 12 === 0 ? 12 : safeHour % 12;
  return `${twelve}:${String(safeMinute).padStart(2, "0")} ${suffix}`;
}

/** `[1, 3]` → "Mon, Wed"; all seven days → "Every day". */
export function formatWeekdays(days: readonly number[]): string {
  const unique = [...new Set(days)].filter((day) => day >= 1 && day <= 7).sort((a, b) => a - b);
  if (unique.length === 7) return "Every day";
  return unique.map((day) => WEEKDAY_NAMES[day - 1]).join(", ");
}

function startOfDay(date: Date): number {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
}

/**
 * An ISO time in the phone's own words, relative where that is clearer:
 * "Today at 5:00 pm", "Tomorrow at 5:00 pm", "Thu 11 Dec at 5:00 pm". An
 * unparseable value is returned as written rather than shown as a wrong time.
 */
export function formatDeviceMoment(value: string, now: Date = new Date()): string {
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) return value;

  const clock = formatDeviceClock(parsed.getHours(), parsed.getMinutes());
  const days = Math.round((startOfDay(parsed) - startOfDay(now)) / 86_400_000);

  if (days === 0) return `Today at ${clock}`;
  if (days === 1) return `Tomorrow at ${clock}`;
  if (days === -1) return `Yesterday at ${clock}`;
  const day = `${WEEKDAY_NAMES[(parsed.getDay() + 6) % 7]} ${parsed.getDate()} ${
    MONTH_NAMES[parsed.getMonth()]
  }`;
  return `${day} at ${clock}`;
}

function joinSummary(parts: ReadonlyArray<string | null | undefined>): string {
  return parts.filter((part): part is string => Boolean(part && part.trim() !== "")).join(" · ");
}

/**
 * One line naming what the action will do with these arguments. This is the
 * heading of the confirmation sheet, so it names the object and never a verb
 * that promises the outcome ("Messages · Sam", not "Message sent").
 */
export function summariseDeviceAction(
  tool: DeviceToolSpec,
  args: DeviceActionArguments,
  now: Date = new Date()
): string {
  switch (tool.id) {
    case "alarm_set": {
      const hour = asNumber(args, "hour");
      const minute = asNumber(args, "minute");
      const days = asNumbers(args, "days");
      return joinSummary([
        hour === null || minute === null ? null : formatDeviceClock(hour, minute),
        days === null ? null : formatWeekdays(days),
        asText(args, "label")
      ]);
    }
    case "timer_start": {
      const seconds = asNumber(args, "seconds");
      return joinSummary([
        seconds === null ? null : formatDeviceDuration(seconds),
        asText(args, "label")
      ]);
    }
    case "call_place": {
      return asText(args, "name") ?? asText(args, "number") ?? "";
    }
    case "message_compose": {
      const channel = asText(args, "channel");
      const channelName = channel === null ? null : deviceValueLabel("channel", channel);
      return joinSummary([channelName, asText(args, "recipient")]);
    }
    case "email_compose": {
      const to = asStrings(args, "to");
      return joinSummary([to === null ? null : preview(to.join(", ")), asText(args, "subject")]);
    }
    case "contact_find": {
      const limit = asNumber(args, "limit");
      return joinSummary([asText(args, "query"), limit === null ? null : `first ${limit}`]);
    }
    case "calendar_create": {
      const start = asText(args, "start");
      return joinSummary([
        asText(args, "title"),
        start === null ? null : formatDeviceMoment(start, now)
      ]);
    }
    case "calendar_agenda": {
      const days = asNumber(args, "days");
      return days === null ? "" : `Next ${days} ${days === 1 ? "day" : "days"}`;
    }
    case "navigate": {
      const mode = asText(args, "mode");
      return joinSummary([
        asText(args, "destination"),
        mode === null ? null : deviceValueLabel("mode", mode)
      ]);
    }
    case "share_text": {
      const text = asText(args, "text");
      return text === null ? "" : preview(text);
    }
    case "clipboard_read":
      return "The clipboard text";
    case "clipboard_write": {
      const text = asText(args, "text");
      return text === null ? "" : preview(text);
    }
    case "flashlight_set": {
      const on = asFlag(args, "on");
      return on === false ? "Torch off" : "Torch on";
    }
    case "volume_set":
    case "brightness_set": {
      const percent = asNumber(args, "percent");
      return percent === null ? "" : `${percent}%`;
    }
    case "device_status":
      return "This phone";
    case "time_now":
      return joinSummary(["This phone's time", asText(args, "zone")]);
    case "location_current":
      return "This phone's location";
    case "note_save": {
      const text = asText(args, "text");
      const remindAt = asText(args, "remindAt");
      return joinSummary([
        text === null ? null : preview(text),
        remindAt === null ? null : `Reminder ${formatDeviceMoment(remindAt, now).toLowerCase()}`
      ]);
    }
    case "note_list":
      return "Your saved notes";
    case "payment_upi": {
      const amount = asText(args, "amount");
      return joinSummary([amount === null ? null : `₹${amount}`, asText(args, "name")]);
    }
    default: {
      const unreachable: never = tool.id;
      void unreachable;
      return "";
    }
  }
}

/** One row of the confirmation sheet's detail list. */
export interface DeviceActionDetail {
  readonly label: string;
  readonly value: string;
}

/**
 * Arguments the summary does not already say, per tool. The summary names the
 * object — the time, the recipient, the percentage — so repeating it as a row
 * would be a receipt of one line. What is left is the long form: a message
 * body, an address, a note. Every entry here must name a real parameter; the
 * test walks the manifest so a new one cannot be left invisible.
 */
const EXTRA_PARAMETERS: Readonly<Record<DeviceActionId, readonly string[]>> = {
  alarm_set: [],
  timer_start: [],
  call_place: [],
  message_compose: ["body"],
  email_compose: ["body"],
  contact_find: [],
  calendar_create: ["end", "location", "notes", "allDay"],
  calendar_agenda: [],
  navigate: [],
  share_text: ["url"],
  clipboard_read: [],
  clipboard_write: [],
  flashlight_set: [],
  volume_set: [],
  brightness_set: [],
  device_status: [],
  time_now: [],
  location_current: [],
  note_save: [],
  note_list: [],
  payment_upi: ["phone", "vpa", "note"]
};

/**
 * The arguments the summary leaves out, in manifest order. These are the rows
 * under the summary: a message body, an address, a note. An unset optional
 * parameter is not a row.
 */
export function describeDeviceActionExtras(
  tool: DeviceToolSpec,
  args: DeviceActionArguments,
  now: Date = new Date()
): readonly DeviceActionDetail[] {
  const names = EXTRA_PARAMETERS[tool.id];
  const rows: DeviceActionDetail[] = [];

  for (const parameter of tool.parameters) {
    if (!names.includes(parameter.name)) continue;
    const value = args[parameter.name];
    if (value === undefined) continue;

    if (typeof value === "boolean") {
      rows.push({ label: deviceParameterLabel(parameter, tool.id), value: value ? "On" : "Off" });
      continue;
    }

    if (typeof value === "string") {
      if (value.trim() === "") continue;
      rows.push({
        label: deviceParameterLabel(parameter, tool.id),
        value:
          parameter.name === "end" || parameter.name === "remindAt"
            ? formatDeviceMoment(value, now)
            : value
      });
      continue;
    }

    if (Array.isArray(value)) {
      const entries = value as readonly (string | number)[];
      if (entries.length > 0) {
        rows.push({
          label: deviceParameterLabel(parameter, tool.id),
          value: entries.map((entry) => String(entry)).join(", ")
        });
      }
      continue;
    }

    if (typeof value === "number") {
      rows.push({ label: deviceParameterLabel(parameter, tool.id), value: String(value) });
    }
  }

  return rows;
}

// ---------------------------------------------------------------------------
// Outcome
// ---------------------------------------------------------------------------

export interface DeviceActionOutcomeCopy {
  readonly title: string;
  /** What the app knows happened, in one sentence. */
  readonly detail: string;
}

/**
 * What a finished action says. `opened` never means sent or placed, so the
 * detail names the surface that opened and stops there.
 */
export function deviceActionDoneCopy(
  toolId: DeviceActionId,
  args: DeviceActionArguments = {},
  realm?: Realm
): DeviceActionOutcomeCopy {
  switch (toolId) {
    case "alarm_set":
      // On iOS the alarm is the app's own (AlarmKit); it never reaches the
      // Clock app, and saying it did would be a claim the phone cannot back.
      return realm === "ios"
        ? { title: "Alarm set", detail: "Cottage keeps the alarm. The Clock app is not used." }
        : { title: "Alarm set", detail: "The clock app holds it." };
    case "timer_start":
      return realm === "ios"
        ? { title: "Timer started", detail: "Cottage is counting down. The Clock app is not used." }
        : { title: "Timer started", detail: "The clock app is counting down." };
    case "call_place":
      return {
        title: "Dialer opened",
        detail: "The number is filled in. The call hasn't been placed."
      };
    case "message_compose": {
      const channel = asText(args, "channel");
      const app =
        channel === null ? "the message app" : (VALUE_LABELS.channel[channel] ?? "the message app");
      return {
        title: `Opened in ${app}`,
        detail: "The text is filled in. The message hasn't been sent."
      };
    }
    case "email_compose":
      return {
        title: "Mail composer opened",
        detail: "The fields are filled in. The email hasn't been sent."
      };
    case "contact_find":
      // The run supplies the count. There is no reply behind this sheet, so a
      // fallback naming one would be a sentence that can never be true.
      return { title: "Contacts read", detail: "" };
    case "calendar_create":
      return { title: "Added to the calendar", detail: "The calendar app holds the event." };
    case "calendar_agenda":
      return { title: "Agenda read", detail: "" };
    case "navigate":
      return {
        title: "Maps opened",
        detail: "The route is ready. Navigation hasn't started."
      };
    case "share_text":
      return { title: "Share sheet opened", detail: "Nothing has been shared yet." };
    case "clipboard_read":
      return { title: "Clipboard read", detail: "" };
    case "clipboard_write":
      return { title: "Copied", detail: "The text is on the clipboard." };
    case "flashlight_set":
      return asFlag(args, "on") === false
        ? { title: "Torch off", detail: "The light is off." }
        : { title: "Torch on", detail: "The light is on." };
    case "volume_set": {
      const percent = asNumber(args, "percent");
      return {
        title: "Volume set",
        detail:
          percent === null ? "The phone's media volume changed." : `Media volume is at ${percent}%.`
      };
    }
    case "brightness_set": {
      const percent = asNumber(args, "percent");
      return {
        title: "Brightness set",
        detail:
          percent === null ? "The screen brightness changed." : `Brightness is at ${percent}%.`
      };
    }
    case "device_status":
      return { title: "Phone details checked", detail: "" };
    case "time_now":
      return { title: "Time read", detail: "" };
    case "location_current":
      return { title: "Location read", detail: "" };
    case "note_save":
      return { title: "Note saved", detail: "The note stays in Cottage on this phone." };
    case "note_list":
      return { title: "Notes read", detail: "" };
    case "payment_upi":
      return {
        title: "Payment app opened",
        detail: "The amount is filled in. Nothing has been paid."
      };
    default: {
      const unreachable: never = toolId;
      void unreachable;
      return { title: "Done", detail: "Nothing was changed." };
    }
  }
}

export interface DeviceActionErrorCopy {
  readonly title: string;
  readonly detail: string;
  /** Only a failure the phone reported can be tried again. */
  readonly canRetry: boolean;
  /** The state earns the danger ink; a cancellation does not. */
  readonly tone: "danger" | "quiet";
}

/**
 * The sheet's copy for each code. `unavailable` names the device rather than the
 * user — on iOS the volume control and UPI have no public mechanism, and that
 * is the phone's limit, not a mistake to correct.
 */
export function deviceActionErrorCopy(code: DeviceActionErrorCode): DeviceActionErrorCopy {
  switch (code) {
    case "unavailable":
      return {
        title: "Not available on this device",
        detail: "This phone doesn't offer that to Cottage. Nothing was changed.",
        canRetry: false,
        tone: "quiet"
      };
    case "permission-denied":
      return {
        title: "Cottage needs permission",
        detail: "Allow it in Settings, under Cottage, then come back. Nothing was changed.",
        canRetry: false,
        tone: "danger"
      };
    case "invalid":
      return {
        title: "Some details need fixing",
        detail: "The phone didn't accept them. Nothing was changed.",
        canRetry: false,
        tone: "danger"
      };
    case "failed":
      return {
        title: "That didn't finish",
        detail: "The phone reported a failure. Nothing was changed.",
        canRetry: true,
        tone: "danger"
      };
    case "cancelled":
      return {
        title: "Cancelled",
        detail: "Nothing was changed.",
        canRetry: false,
        tone: "quiet"
      };
  }
}

/**
 * The manifest's sentence with the planner's third person turned into the
 * reader's second: "the user presses the call button" is a note to a model,
 * "you press the call button" is what the sheet says. Only that phrase is
 * rewritten; the rest of the sentence is the manifest's.
 */
export function deviceActionPromise(tool: DeviceToolSpec, realm?: Realm): string {
  // The alarm is the one action whose mechanism changes what a sentence may
  // say: Android hands it to the Clock app, iOS keeps it in the app.
  if (tool.id === "alarm_set") {
    return realm === "ios"
      ? "Set an alarm in Cottage. iOS keeps it in the app; the Clock app is not used."
      : "Set an alarm at a time of day. The system clock app confirms it.";
  }
  return (
    tool.description
      // "The user presses" → "You press": the third-person verb loses its s in
      // the same move. The manifest's verbs are short and pinned by the test.
      .replace(/(^|[.!?]\s+)The user (\w+?)(?:es|s)\b/g, "$1You $2")
      .replace(/(^|[.!?]\s+)The user\b/g, "$1You")
      .replace(/\bthe user (\w+?)(?:es|s)\b/g, "you $1")
      .replace(/\bthe user\b/g, "you")
      .replace(/\btheir\b/g, "your")
  );
}
