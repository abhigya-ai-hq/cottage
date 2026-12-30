import { describe, expect, test } from "bun:test";
import { DEVICE_TOOLS } from "@/ports/deviceActionTools";
import {
  buildDeviceArguments,
  describeDeviceActionExtras,
  deviceActionDoneCopy,
  deviceActionErrorCopy,
  deviceActionLabel,
  deviceActionPromise,
  deviceParameterHint,
  deviceParameterLabel,
  deviceParameterValueLabel,
  DEVICE_TOOL_GROUPS,
  formatDeviceClock,
  formatDeviceDuration,
  formatDeviceMoment,
  formatWeekdays,
  summariseDeviceAction
} from "./deviceActionPresentation";
import { deviceActionGroupsFor, deviceToolById } from "./deviceActionHost";

const tool = (id: (typeof DEVICE_TOOLS)[number]["id"]) => {
  const found = DEVICE_TOOLS.find((entry) => entry.id === id);
  if (found === undefined) throw new Error(`no tool ${id}`);
  return found;
};

/** A fixed local morning, so "tomorrow" is the same answer in every timezone. */
const NOW = new Date(2026, 11, 7, 9, 0);
const local = (year: number, month: number, day: number, hour: number, minute = 0) =>
  new Date(year, month, day, hour, minute).toISOString();

describe("groups", () => {
  test("every tool is listed exactly once", () => {
    const listed = DEVICE_TOOL_GROUPS.flatMap((group) => group.toolIds);
    expect(new Set(listed).size).toBe(listed.length);
    expect([...listed].sort()).toEqual(DEVICE_TOOLS.map((entry) => entry.id).sort());
  });

  test("the groups are the nine capability rows and read as a person's list", () => {
    expect(DEVICE_TOOL_GROUPS.map((group) => group.feature)).toEqual([
      "device.remind",
      "device.reach",
      "device.agenda",
      "device.navigate",
      "device.share",
      "device.control",
      "device.status",
      "device.location",
      "device.pay"
    ]);
    for (const group of DEVICE_TOOL_GROUPS) {
      expect(group.title).not.toMatch(/device\.|_|:/);
      expect(group.title.charAt(0)).toBe(group.title.charAt(0).toUpperCase());
    }
  });

  test("a realm is never offered a row it does not have", () => {
    const ids = (realm: "ios" | "android" | "web" | "desktop") =>
      deviceActionGroupsFor(realm).flatMap((group) => group.tools.map((entry) => entry.id));
    expect(ids("android")).toContain("payment_upi");
    expect(ids("ios")).not.toContain("payment_upi");
    expect(ids("web")).toEqual([]);
    expect(ids("desktop")).toEqual([]);
    // The control row is `limited` on both phones: the torch and the screen
    // brightness are there, the system volume is not, so only that row goes.
    expect(ids("android")).toContain("volume_set");
    expect(ids("ios")).not.toContain("volume_set");
    expect(ids("ios")).toContain("flashlight_set");
    expect(ids("ios")).toContain("brightness_set");
  });
});

describe("labels", () => {
  test("the confirm control is the manifest's own label", () => {
    for (const entry of DEVICE_TOOLS) {
      expect(deviceActionLabel(entry)).toBe(entry.label);
      expect(entry.label.endsWith("!")).toBe(false);
    }
  });

  test("every parameter is labelled in words, never as a wire name", () => {
    for (const entry of DEVICE_TOOLS) {
      for (const parameter of entry.parameters) {
        const label = deviceParameterLabel(parameter, entry.id);
        expect(label.trim()).not.toBe("");
        expect(label).not.toContain("_");
        expect(label).not.toMatch(/^[a-z]/);
        // A camel-case wire name is not an interface label.
        expect(label).not.toMatch(/[a-z][A-Z]/);
      }
    }
  });

  test("the odd names are the words a person uses", () => {
    const flashlight = tool("flashlight_set");
    expect(deviceParameterLabel(flashlight.parameters[0]!, flashlight.id)).toBe("Torch");
    const payment = tool("payment_upi");
    const payee = payment.parameters.find((parameter) => parameter.name === "name")!;
    expect(deviceParameterLabel(payee, payment.id)).toBe("Payee");
    const note = tool("note_save");
    expect(deviceParameterLabel(note.parameters[1]!, note.id)).toBe("Remind at");
  });

  test("a closed set is shown with the app's name for the value", () => {
    const message = tool("message_compose");
    const channel = message.parameters[0]!;
    expect(deviceParameterValueLabel(channel, "sms")).toBe("Messages");
    expect(deviceParameterValueLabel(channel, "whatsapp")).toBe("WhatsApp");
    expect(deviceParameterValueLabel(channel, "telegram")).toBe("Telegram");
    const navigate = tool("navigate");
    expect(deviceParameterValueLabel(navigate.parameters[1]!, "transit")).toBe("Transit");
  });

  test("a hint states a range, and a list says how it is written", () => {
    const alarm = tool("alarm_set");
    expect(deviceParameterHint(alarm.parameters[0]!)).toBe("0 to 23.");
    expect(deviceParameterHint(alarm.parameters[3]!)).toBe(
      "Each from 1 to 7. Separate with commas."
    );
    expect(deviceParameterHint(tool("clipboard_write").parameters[0]!)).toBeUndefined();
    expect(deviceParameterHint(tool("flashlight_set").parameters[0]!)).toBeUndefined();
  });

  test("the sheet's sentence speaks to the reader, not about a user", () => {
    for (const entry of DEVICE_TOOLS) {
      const promise = deviceActionPromise(entry);
      expect(promise).not.toMatch(/\bthe user\b/i);
      expect(promise.length).toBeGreaterThan(0);
    }
    expect(deviceActionPromise(tool("call_place"))).toBe(
      "Open a call to a number or a name. You press the call button."
    );
    expect(deviceActionPromise(tool("message_compose"))).toBe(
      "Open a message composer with the text filled in. You send it."
    );
    expect(deviceActionPromise(tool("note_list"))).toBe("List the notes you saved in Cottage.");
    expect(deviceActionPromise(tool("alarm_set"), "android")).toBe(
      "Set an alarm at a time of day. The system clock app confirms it."
    );
    expect(deviceActionPromise(tool("alarm_set"), "ios")).toBe(
      "Set an alarm in Cottage. iOS keeps it in the app; the Clock app is not used."
    );
    expect(deviceActionPromise(tool("payment_upi"))).toBe(
      "Open a UPI payment request. Cottage cannot look up a UPI ID from a phone number, and never sends money; you confirm the amount in your bank app."
    );
  });
});

describe("formatting", () => {
  test("a clock is twelve-hour and lower case", () => {
    expect(formatDeviceClock(17, 0)).toBe("5:00 pm");
    expect(formatDeviceClock(0, 5)).toBe("12:05 am");
    expect(formatDeviceClock(12, 30)).toBe("12:30 pm");
    expect(formatDeviceClock(23, 59)).toBe("11:59 pm");
  });

  test("a duration names its largest two units", () => {
    expect(formatDeviceDuration(300)).toBe("5 minutes");
    expect(formatDeviceDuration(90)).toBe("1 minute 30 seconds");
    expect(formatDeviceDuration(3600)).toBe("1 hour");
    expect(formatDeviceDuration(3660)).toBe("1 hour 1 minute");
    expect(formatDeviceDuration(1)).toBe("1 second");
    expect(formatDeviceDuration(0)).toBe("0 seconds");
  });

  test("weekdays are abbreviated, and all seven are every day", () => {
    expect(formatWeekdays([1, 3])).toBe("Mon, Wed");
    expect(formatWeekdays([7, 1])).toBe("Mon, Sun");
    expect(formatWeekdays([1, 2, 3, 4, 5, 6, 7])).toBe("Every day");
  });

  test("a moment is relative where that is clearer", () => {
    expect(formatDeviceMoment(local(2026, 11, 7, 17, 0), NOW)).toBe("Today at 5:00 pm");
    expect(formatDeviceMoment(local(2026, 11, 8, 17, 0), NOW)).toBe("Tomorrow at 5:00 pm");
    expect(formatDeviceMoment(local(2026, 11, 6, 17, 0), NOW)).toBe("Yesterday at 5:00 pm");
    expect(formatDeviceMoment(local(2026, 11, 10, 17, 0), NOW)).toBe("Thu 10 Dec at 5:00 pm");
    expect(formatDeviceMoment("not a date", NOW)).toBe("not a date");
  });
});

describe("summary", () => {
  test("an alarm names the time, the repeat and what it is for", () => {
    expect(
      summariseDeviceAction(
        tool("alarm_set"),
        { hour: 18, minute: 30, days: [1, 2, 3, 4, 5], label: "Gym" },
        NOW
      )
    ).toBe("6:30 pm · Mon, Tue, Wed, Thu, Fri · Gym");
  });

  test("a timer names its length", () => {
    expect(summariseDeviceAction(tool("timer_start"), { seconds: 300, label: "Tea" }, NOW)).toBe(
      "5 minutes · Tea"
    );
  });

  test("a call and a message name the person, never a sent message", () => {
    expect(summariseDeviceAction(tool("call_place"), { name: "Sam" }, NOW)).toBe("Sam");
    expect(
      summariseDeviceAction(tool("message_compose"), { channel: "sms", recipient: "Sam" }, NOW)
    ).toBe("Messages · Sam");
    expect(
      summariseDeviceAction(
        tool("email_compose"),
        { to: ["ada@example.com"], subject: "Notes" },
        NOW
      )
    ).toBe("ada@example.com · Notes");
  });

  test("a calendar entry names the start in words", () => {
    expect(
      summariseDeviceAction(
        tool("calendar_create"),
        { title: "Dentist", start: local(2026, 11, 8, 9, 30) },
        NOW
      )
    ).toBe("Dentist · Tomorrow at 9:30 am");
    expect(summariseDeviceAction(tool("calendar_agenda"), { days: 7 }, NOW)).toBe("Next 7 days");
    expect(summariseDeviceAction(tool("calendar_agenda"), { days: 1 }, NOW)).toBe("Next 1 day");
  });

  test("a journey, a share and a percentage are one line each", () => {
    expect(
      summariseDeviceAction(tool("navigate"), { destination: "Train station", mode: "walk" }, NOW)
    ).toBe("Train station · Walking");
    expect(summariseDeviceAction(tool("share_text"), { text: "The notes from today" }, NOW)).toBe(
      "The notes from today"
    );
    expect(summariseDeviceAction(tool("volume_set"), { percent: 40 }, NOW)).toBe("40%");
    expect(summariseDeviceAction(tool("brightness_set"), { percent: 15 }, NOW)).toBe("15%");
  });

  test("a torch says which way it goes", () => {
    expect(summariseDeviceAction(tool("flashlight_set"), { on: true }, NOW)).toBe("Torch on");
    expect(summariseDeviceAction(tool("flashlight_set"), { on: false }, NOW)).toBe("Torch off");
  });

  test("a payment names the amount and the payee", () => {
    expect(
      summariseDeviceAction(tool("payment_upi"), { amount: "1250.00", name: "Sam" }, NOW)
    ).toBe("₹1250.00 · Sam");
  });

  test("a note names the reminder, and a long value is shortened", () => {
    expect(
      summariseDeviceAction(
        tool("note_save"),
        { text: "Bring the umbrella", remindAt: local(2026, 11, 8, 8, 0) },
        NOW
      )
    ).toBe("Bring the umbrella · Reminder tomorrow at 8:00 am");
    const long = "A".repeat(200);
    const summary = summariseDeviceAction(tool("clipboard_write"), { text: long }, NOW);
    expect(summary.length).toBeLessThanOrEqual(60);
    expect(summary.endsWith("…")).toBe(true);
  });

  test("a tool with nothing to fill in still says what it acts on", () => {
    expect(summariseDeviceAction(tool("clipboard_read"), {}, NOW)).toBe("The clipboard text");
    expect(summariseDeviceAction(tool("device_status"), {}, NOW)).toBe("This phone");
    expect(summariseDeviceAction(tool("note_list"), {}, NOW)).toBe("Your saved notes");
  });
});

describe("extras", () => {
  test("a message body is shown under the summary, and an empty one is not", () => {
    expect(
      describeDeviceActionExtras(tool("message_compose"), {
        channel: "sms",
        recipient: "Sam",
        body: "See you at five."
      })
    ).toEqual([{ label: "Message", value: "See you at five." }]);
    expect(describeDeviceActionExtras(tool("message_compose"), { channel: "sms" })).toEqual([]);
  });

  test("an alarm has no rows: its summary is the whole statement", () => {
    expect(
      describeDeviceActionExtras(tool("alarm_set"), {
        hour: 18,
        minute: 30,
        days: [1],
        label: "Gym"
      })
    ).toEqual([]);
  });

  test("a payment shows the address and the note", () => {
    expect(
      describeDeviceActionExtras(tool("payment_upi"), {
        amount: "1250.00",
        name: "Sam",
        vpa: "sam@example",
        note: "Rent"
      })
    ).toEqual([
      { label: "UPI address", value: "sam@example" },
      { label: "Note", value: "Rent" }
    ]);
  });

  test("an argument the tool does not declare is never shown", () => {
    for (const entry of DEVICE_TOOLS) {
      expect(describeDeviceActionExtras(entry, { made_up: "value" })).toEqual([]);
    }
  });
});

describe("draft to arguments", () => {
  test("required values are read with their type", () => {
    const result = buildDeviceArguments(tool("alarm_set"), {
      hour: "18",
      minute: "30",
      days: "1, 3, 5",
      label: "Gym"
    });
    expect(result.ok).toBe(true);
    expect(result.arguments).toEqual({ hour: 18, minute: 30, days: [1, 3, 5], label: "Gym" });
  });

  test("a missing required value names its field and nothing runs", () => {
    const result = buildDeviceArguments(tool("alarm_set"), { hour: "18" });
    expect(result.ok).toBe(false);
    expect(result.errors.minute).toBe("Minute is needed.");
  });

  test("an out-of-range number is refused with the range", () => {
    expect(buildDeviceArguments(tool("volume_set"), { percent: "140" }).errors.percent).toBe(
      "Use a number from 0 to 100."
    );
    expect(buildDeviceArguments(tool("volume_set"), { percent: "40" }).ok).toBe(true);
    expect(buildDeviceArguments(tool("timer_start"), { seconds: "0" }).errors.seconds).toBe(
      "Use 1 or more."
    );
  });

  test("a weekday outside the wire range is refused", () => {
    const result = buildDeviceArguments(tool("alarm_set"), {
      hour: "7",
      minute: "0",
      days: "0, 8"
    });
    expect(result.errors.days).toBe("Use the numbers 1 to 7, separated by commas.");
  });

  test("a closed set accepts only its listed values", () => {
    expect(buildDeviceArguments(tool("message_compose"), { channel: "fax" }).errors.channel).toBe(
      "Choose one of the listed options."
    );
    expect(buildDeviceArguments(tool("message_compose"), { channel: "whatsapp" }).ok).toBe(true);
  });

  test("a boolean is on or off, never a guess", () => {
    expect(buildDeviceArguments(tool("flashlight_set"), {}).errors.on).toBe("Torch is needed.");
    expect(buildDeviceArguments(tool("flashlight_set"), { on: "on" }).arguments.on).toBe(true);
    expect(buildDeviceArguments(tool("flashlight_set"), { on: "off" }).arguments.on).toBe(false);
  });

  test("an address list is split on commas, not on a single entry", () => {
    expect(
      buildDeviceArguments(tool("email_compose"), { to: "ada@example.com, sam@example.com" })
        .arguments.to
    ).toEqual(["ada@example.com", "sam@example.com"]);
  });

  test("an unset optional value is omitted, not sent as empty text", () => {
    const result = buildDeviceArguments(tool("timer_start"), { seconds: "60", label: "  " });
    expect(result.ok).toBe(true);
    expect(result.arguments).toEqual({ seconds: 60 });
  });

  test("a number that is not a number is an error on its field", () => {
    expect(buildDeviceArguments(tool("timer_start"), { seconds: "soon" }).errors.seconds).toBe(
      "Use 1 or more."
    );
  });
});

describe("outcome copy", () => {
  test("a done state says what the phone confirmed", () => {
    expect(deviceActionDoneCopy("alarm_set").title).toBe("Alarm set");
    expect(deviceActionDoneCopy("clipboard_write").title).toBe("Copied");
    expect(deviceActionDoneCopy("message_compose", { channel: "sms" }).title).toBe(
      "Opened in Messages"
    );
    expect(deviceActionDoneCopy("message_compose", { channel: "whatsapp" }).title).toBe(
      "Opened in WhatsApp"
    );
  });

  test("nothing claims a message was sent or a call was placed", () => {
    expect(deviceActionDoneCopy("message_compose", { channel: "sms" }).detail).toContain(
      "hasn't been sent"
    );
    expect(deviceActionDoneCopy("call_place").detail).toContain("hasn't been placed");
    expect(deviceActionDoneCopy("share_text").detail).toContain("Nothing has been shared");
    expect(deviceActionDoneCopy("payment_upi").detail).toContain("Nothing has been paid");
    expect(deviceActionDoneCopy("navigate").detail).toContain("hasn't started");
  });

  test("every failure code has its own sentence, and only a failure retries", () => {
    const codes = ["unavailable", "permission-denied", "invalid", "failed", "cancelled"] as const;
    const titles = codes.map((code) => deviceActionErrorCopy(code).title);
    expect(new Set(titles).size).toBe(codes.length);
    expect(codes.filter((code) => deviceActionErrorCopy(code).canRetry)).toEqual(["failed"]);
  });

  test("the unavailable state blames the device, and permission names Settings", () => {
    const unavailable = deviceActionErrorCopy("unavailable");
    expect(unavailable.detail).toContain("This phone doesn't offer that");
    expect(unavailable.detail).toContain("Nothing was changed");
    const permission = deviceActionErrorCopy("permission-denied");
    expect(permission.detail).toContain("Settings");
    expect(permission.canRetry).toBe(false);
  });

  test("no house-rule copy: no exclamation, no apology, no emoji", () => {
    const sentences = [
      ...DEVICE_TOOLS.flatMap((entry) => {
        const copy = deviceActionDoneCopy(entry.id, { channel: "sms", on: false, percent: 1 });
        return [copy.title, copy.detail, entry.label, entry.description];
      }),
      ...(["unavailable", "permission-denied", "invalid", "failed", "cancelled"] as const).flatMap(
        (code) => {
          const copy = deviceActionErrorCopy(code);
          return [copy.title, copy.detail];
        }
      )
    ];
    for (const sentence of sentences) {
      expect(sentence).not.toContain("!");
      expect(sentence).not.toMatch(/oops|sorry|unfortunately/i);
      expect(sentence).not.toMatch(/[\u{1F300}-\u{1FAFF}]/u);
    }
  });
});

describe("host wiring", () => {
  test("an id that is not in the manifest resolves to nothing", () => {
    expect(deviceToolById("alarm_set")).toBe(tool("alarm_set"));
    expect(deviceToolById("not_a_tool")).toBeUndefined();
  });
});

describe("realm copy", () => {
  test("the done line names the mechanism this phone actually used", () => {
    expect(deviceActionDoneCopy("alarm_set", {}, "android").detail).toBe("The clock app holds it.");
    expect(deviceActionDoneCopy("alarm_set", {}, "ios").detail).toBe(
      "Cottage keeps the alarm. The Clock app is not used."
    );
    expect(deviceActionDoneCopy("timer_start", {}, "ios").detail).toBe(
      "Cottage is counting down. The Clock app is not used."
    );
    expect(deviceActionDoneCopy("timer_start", {}, "android").detail).toBe(
      "The clock app is counting down."
    );
  });

  test("no iPhone sentence claims the Clock app", () => {
    for (const entry of DEVICE_TOOLS) {
      const copy = deviceActionDoneCopy(entry.id, { channel: "sms", on: true, percent: 40 }, "ios");
      const sentence = `${copy.title} ${copy.detail} ${deviceActionPromise(entry, "ios")}`;
      if (sentence.includes("Clock app")) {
        expect(sentence).toContain("not used");
      }
    }
  });

  test("a read's done copy never points at a reply that does not exist", () => {
    for (const entry of DEVICE_TOOLS) {
      const copy = deviceActionDoneCopy(entry.id, {});
      expect(copy.detail).not.toContain("in the reply");
    }
  });
});
