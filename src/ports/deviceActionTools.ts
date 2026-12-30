/**
 * The machine-readable tool list for device actions.
 *
 * This is the shape an on-device planner will be given: one tool per action,
 * each with the parameters the native side accepts and the words a person
 * would use for it. It is also what the confirmation sheet reads, so the label
 * on the button and the name in the model's tool list cannot drift apart.
 *
 * The list is deliberately flat: no nesting, no free-form objects, and enums
 * wherever the OS has a closed set (`message_compose.channel`). A small planner
 * on a phone has to fill this in one shot.
 *
 * `deviceActionTools.test.ts` pins the ids to `DEVICE_ACTION_IDS`.
 */

import type { DeviceActionId } from "./deviceActions";

export type DeviceToolParameterType = "string" | "number" | "boolean" | "strings" | "numbers";

/**
 * Whether the agent asks before running the action.
 *
 * `silent` actions are local, reversible, or end on a surface the person
 * completes themselves. `ask` actions read private data, write outside the app,
 * or spend money; the person answers once and may remember the answer for the
 * device.
 */
export type DeviceToolApproval = "silent" | "ask";

export interface DeviceToolParameter {
  readonly name: string;
  readonly type: DeviceToolParameterType;
  /** The action is invalid without it. */
  readonly required?: boolean;
  /** One sentence, phrased for the planner and reused by the sheet. */
  readonly description: string;
  readonly values?: readonly string[];
  readonly minimum?: number;
  readonly maximum?: number;
}

export interface DeviceToolSpec {
  readonly id: DeviceActionId;
  /** The button on the confirmation sheet. Imperative, sentence case. */
  readonly label: string;
  /** Why the planner would pick this tool. */
  readonly description: string;
  /** Whether the agent asks before running it. */
  readonly approval: DeviceToolApproval;
  readonly parameters: readonly DeviceToolParameter[];
}

/** Weekdays, in the wire format the native side reads. */
const WEEKDAYS = { minimum: 1, maximum: 7 } as const;

export const DEVICE_TOOLS: readonly DeviceToolSpec[] = Object.freeze([
  {
    id: "alarm_set",
    label: "Set an alarm",
    description: "Set an alarm at a time of day. The phone's own alarm service sets it.",
    approval: "silent",
    parameters: [
      {
        name: "hour",
        type: "number",
        required: true,
        description: "Hour, 0 to 23.",
        minimum: 0,
        maximum: 23
      },
      {
        name: "minute",
        type: "number",
        required: true,
        description: "Minute, 0 to 59.",
        minimum: 0,
        maximum: 59
      },
      { name: "label", type: "string", description: "What the alarm is for." },
      {
        name: "days",
        type: "numbers",
        description: "Repeat on these weekdays, 1 is Monday.",
        ...WEEKDAYS
      }
    ]
  },
  {
    id: "timer_start",
    label: "Start a timer",
    description: "Start a countdown timer.",
    approval: "silent",
    parameters: [
      {
        name: "seconds",
        type: "number",
        required: true,
        description: "How long, in seconds.",
        minimum: 1
      },
      { name: "label", type: "string", description: "What the timer is for." }
    ]
  },
  {
    id: "call_place",
    label: "Open the dialer",
    description: "Open a call to a number or a name. The user presses the call button.",
    approval: "silent",
    parameters: [
      { name: "number", type: "string", description: "Phone number with country code." },
      { name: "name", type: "string", description: "Contact name, when no number is known." }
    ]
  },
  {
    id: "message_compose",
    label: "Write a message",
    description: "Open a message composer with the text filled in. The user sends it.",
    approval: "silent",
    parameters: [
      {
        name: "channel",
        type: "string",
        required: true,
        description: "Which app the message goes through.",
        values: ["sms", "whatsapp", "telegram"]
      },
      { name: "recipient", type: "string", description: "Phone number or channel handle." },
      { name: "body", type: "string", description: "The message text." }
    ]
  },
  {
    id: "email_compose",
    label: "Write an email",
    description: "Open a mail composer with the fields filled in. The user sends it.",
    approval: "silent",
    parameters: [
      { name: "to", type: "strings", description: "Recipient addresses." },
      { name: "subject", type: "string", description: "Subject line." },
      { name: "body", type: "string", description: "Body text." }
    ]
  },
  {
    id: "contact_find",
    label: "Find a contact",
    description: "Search the address book by name or number.",
    approval: "ask",
    parameters: [
      {
        name: "query",
        type: "string",
        required: true,
        description: "Name or number to search for."
      },
      {
        name: "limit",
        type: "number",
        description: "How many contacts to return.",
        minimum: 1,
        maximum: 20
      }
    ]
  },
  {
    id: "calendar_create",
    label: "Add to the calendar",
    description: "Create a calendar event.",
    approval: "ask",
    parameters: [
      { name: "title", type: "string", required: true, description: "Event title." },
      { name: "start", type: "string", required: true, description: "Start time, ISO 8601." },
      { name: "end", type: "string", description: "End time, ISO 8601." },
      { name: "location", type: "string", description: "Where it happens." },
      { name: "notes", type: "string", description: "Free-form notes." },
      { name: "allDay", type: "boolean", description: "The event takes the whole day." }
    ]
  },
  {
    id: "calendar_agenda",
    label: "Read the agenda",
    description: "Read the next few days of calendar events.",
    approval: "ask",
    parameters: [
      {
        name: "days",
        type: "number",
        required: true,
        description: "How many days ahead to read.",
        minimum: 1,
        maximum: 60
      }
    ]
  },
  {
    id: "navigate",
    label: "Start navigation",
    description: "Open navigation to a destination in the maps app.",
    approval: "silent",
    parameters: [
      {
        name: "destination",
        type: "string",
        required: true,
        description: "Address or place name."
      },
      {
        name: "mode",
        type: "string",
        description: "How the user is travelling.",
        values: ["drive", "walk", "transit"]
      }
    ]
  },
  {
    id: "share_text",
    label: "Share text",
    description: "Open the share sheet with text and an optional link.",
    approval: "silent",
    parameters: [
      { name: "text", type: "string", required: true, description: "What to share." },
      { name: "url", type: "string", description: "A link to share with the text." }
    ]
  },
  {
    id: "clipboard_read",
    label: "Read the clipboard",
    description: "Read the text currently on the clipboard.",
    approval: "ask",
    parameters: []
  },
  {
    id: "clipboard_write",
    label: "Copy to the clipboard",
    description: "Put text on the clipboard.",
    approval: "silent",
    parameters: [{ name: "text", type: "string", required: true, description: "Text to copy." }]
  },
  {
    id: "flashlight_set",
    label: "Turn the torch on or off",
    description: "Switch the phone's torch.",
    approval: "silent",
    parameters: [{ name: "on", type: "boolean", required: true, description: "True turns it on." }]
  },
  {
    id: "volume_set",
    label: "Set the volume",
    description: "Set the media volume as a percentage.",
    approval: "silent",
    parameters: [
      {
        name: "percent",
        type: "number",
        required: true,
        description: "Volume, 0 to 100.",
        minimum: 0,
        maximum: 100
      }
    ]
  },
  {
    id: "brightness_set",
    label: "Set the brightness",
    description: "Set the screen brightness as a percentage while Cottage is open.",
    approval: "silent",
    parameters: [
      {
        name: "percent",
        type: "number",
        required: true,
        description: "Brightness, 0 to 100.",
        minimum: 0,
        maximum: 100
      }
    ]
  },
  {
    id: "device_status",
    label: "Check the device",
    description: "Read the platform, OS version, model, battery and network state.",
    approval: "silent",
    parameters: []
  },
  {
    id: "time_now",
    label: "Check the time",
    description: "Read the current date and time on this phone, with the time zone.",
    approval: "silent",
    parameters: [
      {
        name: "zone",
        type: "string",
        description: "IANA time zone name, for example Asia/Kolkata."
      }
    ]
  },
  {
    id: "location_current",
    label: "Find my location",
    description: "Read where this phone is. The system asks for permission first.",
    approval: "ask",
    parameters: []
  },
  {
    id: "note_save",
    label: "Save a note",
    description: "Keep a short note, optionally with a reminder.",
    approval: "silent",
    parameters: [
      { name: "text", type: "string", required: true, description: "The note." },
      { name: "remindAt", type: "string", description: "When to be reminded, ISO 8601." }
    ]
  },
  {
    id: "note_list",
    label: "Read the notes",
    description: "List the notes the user saved in Cottage.",
    approval: "silent",
    parameters: []
  },
  {
    id: "payment_upi",
    label: "Open a payment",
    description:
      "Open a UPI payment request. Cottage cannot look up a UPI ID from a phone number, and never sends money; the user confirms the amount in their bank app.",
    approval: "ask",
    parameters: [
      {
        name: "phone",
        type: "string",
        description:
          "Payee phone number, 10 to 15 digits. The payment app asks you to pick the contact."
      },
      { name: "vpa", type: "string", description: "Payee UPI address." },
      { name: "name", type: "string", description: "Payee name." },
      { name: "amount", type: "string", description: "Amount in rupees, two decimals." },
      { name: "note", type: "string", description: "What the payment is for." }
    ]
  }
] satisfies readonly DeviceToolSpec[]);
