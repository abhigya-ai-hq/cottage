/**
 * The one place a tool id becomes a port call.
 *
 * The picker builds arguments from the manifest and the confirmation sheet
 * holds the user's yes; neither of them knows which method an id names. Keeping
 * that table here means a manifest id with no method is a type error, and a
 * result the app can show — "3 contacts found" — is produced where the data is.
 */

import {
  DeviceActionError,
  type DeviceActionId,
  type DeviceActionsPort,
  type DeviceContact,
  type DeviceCalendarEvent,
  type DeviceNote
} from "@/ports/deviceActions";
import { formatDeviceMoment, type DeviceActionArguments } from "./deviceActionPresentation";

/**
 * What the sheet adds under the done line. `title` is only set when the phone
 * reported a state that differs from the one asked for — a torch that was
 * already on, a volume the OS stepped to its own level.
 */
export interface DeviceActionRunResult {
  readonly title?: string;
  readonly detail?: string;
}

function invalid(id: DeviceActionId, name: string): DeviceActionError {
  return new DeviceActionError("invalid", `${id} is missing ${name}.`);
}

/**
 * The OS accepted the call but reported it did not happen. That is a failure,
 * not a done state: the sheet says what the phone confirmed and nothing more.
 */
function refused(id: DeviceActionId, field: string): never {
  throw new DeviceActionError("failed", `${id} answered ${field}: false.`);
}

/**
 * Argument readers, closed over the id so a missing required value names the
 * action it belonged to. The picker has already validated; these are the last
 * line against an argument record built by anything else.
 */
function readers(id: DeviceActionId) {
  const text = (args: DeviceActionArguments, name: string): string => {
    const value = args[name];
    if (typeof value !== "string" || value.trim() === "") throw invalid(id, name);
    return value;
  };

  const optionalText = (args: DeviceActionArguments, name: string): string | undefined => {
    const value = args[name];
    return typeof value === "string" && value.trim() !== "" ? value : undefined;
  };

  const number = (args: DeviceActionArguments, name: string): number => {
    const value = args[name];
    if (typeof value !== "number" || !Number.isFinite(value)) throw invalid(id, name);
    return value;
  };

  const optionalNumber = (args: DeviceActionArguments, name: string): number | undefined => {
    const value = args[name];
    return typeof value === "number" && Number.isFinite(value) ? value : undefined;
  };

  const flag = (args: DeviceActionArguments, name: string): boolean => {
    const value = args[name];
    if (typeof value !== "boolean") throw invalid(id, name);
    return value;
  };

  const stringList = (args: DeviceActionArguments, name: string): string[] | undefined => {
    const value = args[name];
    if (value === undefined) return undefined;
    if (!Array.isArray(value) || value.some((entry) => typeof entry !== "string")) {
      throw invalid(id, name);
    }
    return value as readonly string[] as string[];
  };

  const numberList = (args: DeviceActionArguments, name: string): number[] | undefined => {
    const value = args[name];
    if (value === undefined) return undefined;
    if (!Array.isArray(value) || value.some((entry) => typeof entry !== "number")) {
      throw invalid(id, name);
    }
    return value as readonly number[] as number[];
  };

  return { text, optionalText, number, optionalNumber, flag, stringList, numberList };
}

function contactDetail(contacts: readonly DeviceContact[]): string {
  if (contacts.length === 0) return "No contacts matched.";
  if (contacts.length === 1) return "1 contact found.";
  return `${contacts.length} contacts found.`;
}

/**
 * The count and the first thing in the window. An agenda read is only useful if
 * it names what it found, so the earliest event's title and time ride along.
 */
function agendaDetail(
  events: readonly DeviceCalendarEvent[],
  days: number,
  now: Date
): string {
  const window = `${days} ${days === 1 ? "day" : "days"}`;
  if (events.length === 0) return `Nothing in the next ${window}.`;

  const earliest = [...events].sort(
    (left, right) => new Date(left.start).getTime() - new Date(right.start).getTime()
  )[0]!;
  const moment = formatDeviceMoment(earliest.start, now);
  const first = earliest.title.trim() === "" ? moment : `${earliest.title}, ${moment}`;

  if (events.length === 1) return `${first}.`;
  return `${events.length} events in the next ${window}. First: ${first}.`;
}

function notesDetail(notes: readonly DeviceNote[]): string {
  if (notes.length === 0) return "No notes yet.";
  if (notes.length === 1) return "1 note.";
  return `${notes.length} notes.`;
}

function clipboardDetail(text: string): string {
  const flat = text.replace(/\s+/g, " ").trim();
  if (flat === "") return "The clipboard is empty.";
  return flat.length <= 240 ? flat : `${flat.slice(0, 239).trimEnd()}…`;
}

/**
 * Runs one action. Every rejection is a `DeviceActionError`; the sheet switches
 * on its code, never on the message.
 */
export async function runDeviceAction(
  port: DeviceActionsPort,
  id: DeviceActionId,
  args: DeviceActionArguments,
  now: Date = new Date()
): Promise<DeviceActionRunResult> {
  const { text, optionalText, number, optionalNumber, flag, stringList, numberList } = readers(id);

  switch (id) {
    case "alarm_set": {
      const result = await port.setAlarm({
        hour: number(args, "hour"),
        minute: number(args, "minute"),
        label: optionalText(args, "label"),
        days: numberList(args, "days") as
          | readonly (1 | 2 | 3 | 4 | 5 | 6 | 7)[]
          | undefined
      });
      if (!result.scheduled) refused(id, "scheduled");
      return {};
    }
    case "timer_start": {
      const result = await port.startTimer({
        seconds: number(args, "seconds"),
        label: optionalText(args, "label")
      });
      if (!result.scheduled) refused(id, "scheduled");
      return {};
    }
    case "call_place": {
      const result = await port.placeCall({
        number: optionalText(args, "number"),
        name: optionalText(args, "name")
      });
      if (!result.opened) refused(id, "opened");
      return {};
    }
    case "message_compose": {
      const result = await port.composeMessage({
        channel: text(args, "channel") as "sms" | "whatsapp" | "telegram",
        recipient: optionalText(args, "recipient"),
        body: optionalText(args, "body")
      });
      if (!result.opened) refused(id, "opened");
      return {};
    }
    case "email_compose": {
      const result = await port.composeEmail({
        to: stringList(args, "to"),
        subject: optionalText(args, "subject"),
        body: optionalText(args, "body")
      });
      if (!result.opened) refused(id, "opened");
      return {};
    }
    case "contact_find": {
      const result = await port.findContacts({
        query: text(args, "query"),
        limit: optionalNumber(args, "limit")
      });
      return { detail: contactDetail(result.contacts) };
    }
    case "calendar_create": {
      const result = await port.createEvent({
        title: text(args, "title"),
        start: text(args, "start"),
        end: optionalText(args, "end"),
        location: optionalText(args, "location"),
        notes: optionalText(args, "notes"),
        allDay: typeof args.allDay === "boolean" ? args.allDay : undefined
      });
      if (!result.created) refused(id, "created");
      return {};
    }
    case "calendar_agenda": {
      const days = number(args, "days");
      const result = await port.readAgenda({ days });
      return { detail: agendaDetail(result.events, days, now) };
    }
    case "navigate": {
      const result = await port.navigate({
        destination: text(args, "destination"),
        mode: optionalText(args, "mode") as "drive" | "walk" | "transit" | undefined
      });
      if (!result.opened) refused(id, "opened");
      return {};
    }
    case "share_text": {
      const result = await port.shareText({
        text: text(args, "text"),
        url: optionalText(args, "url")
      });
      if (!result.opened) refused(id, "opened");
      return {};
    }
    case "clipboard_read": {
      const result = await port.readClipboard();
      return { detail: clipboardDetail(result.text) };
    }
    case "clipboard_write": {
      const result = await port.writeClipboard(text(args, "text"));
      if (!result.written) refused(id, "written");
      return {};
    }
    case "flashlight_set": {
      const result = await port.setFlashlight({ on: flag(args, "on") });
      // The torch reports the state it is in, which is the only thing the sheet
      // may say, even when it differs from the request.
      return {
        title: result.on ? "Torch on" : "Torch off",
        detail: result.on ? "The light is on." : "The light is off."
      };
    }
    case "volume_set": {
      const result = await port.setVolume({ percent: number(args, "percent") });
      return { detail: `Media volume is at ${result.percent}%.` };
    }
    case "brightness_set": {
      const percent = number(args, "percent");
      await port.setBrightness({ percent });
      // The override lasts while the app is open; the system level is untouched.
      return { detail: `Brightness is at ${percent}% while Cottage is open.` };
    }
    case "device_status": {
      const status = await port.readStatus();
      const parts = [
        status.model,
        status.battery === undefined ? undefined : `${status.battery}%${status.charging ? " and charging" : ""}`,
        status.network === undefined ? undefined : status.network
      ].filter((part): part is string => Boolean(part && part.trim() !== ""));
      return { detail: parts.join(" · ") };
    }
    case "time_now": {
      const result = await port.readTime({ zone: optionalText(args, "zone") });
      return { detail: `${formatDeviceMoment(result.iso, now)} · ${result.zone}` };
    }
    case "location_current": {
      const result = await port.readLocation();
      // The radius the OS reported, rounded to the metre it is worth reading.
      return { detail: `Accurate to ${Math.round(result.accuracyMeters)} m.` };
    }
    case "note_save": {
      const result = await port.saveNote({
        text: text(args, "text"),
        remindAt: optionalText(args, "remindAt")
      });
      if (!result.saved) refused(id, "saved");
      return {};
    }
    case "note_list": {
      const result = await port.listNotes();
      return { detail: notesDetail(result.notes) };
    }
    case "payment_upi": {
      const result = await port.payWithUpi({
        phone: optionalText(args, "phone"),
        vpa: optionalText(args, "vpa"),
        name: optionalText(args, "name"),
        amount: optionalText(args, "amount"),
        note: optionalText(args, "note")
      });
      if (!result.opened) refused(id, "opened");
      return {};
    }
    default: {
      const unreachable: never = id;
      throw new DeviceActionError("invalid", `Unknown device action: ${String(unreachable)}`);
    }
  }
}
