import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { DEVICE_ACTION_IDS } from "./deviceActions";
import { DEVICE_TOOLS, type DeviceToolSpec } from "./deviceActionTools";

/** The manifest the Rust validator is tested against, committed beside it. */
const fixture: readonly DeviceToolSpec[] = JSON.parse(
  readFileSync(new URL("./fixtures/deviceTools.json", import.meta.url), "utf8")
);

/** The action names the phone plugin answers, read from its own source. */
const KNOWN_ACTIONS = new Set(
  [
    ...readFileSync(
      new URL("../../src-tauri/plugins/tauri-plugin-device-actions/src/models.rs", import.meta.url),
      "utf8"
    ).matchAll(/"([a-z0-9_]+)"/g)
  ].map((match) => match[1]!)
);

describe("device tool list", () => {
  test("there is exactly one tool per action, in the contract's order", () => {
    expect(DEVICE_TOOLS.map((tool) => tool.id)).toEqual([...DEVICE_ACTION_IDS]);
  });

  test("every label is unique and reads as a button", () => {
    const labels = DEVICE_TOOLS.map((tool) => tool.label);
    expect(new Set(labels).size).toBe(labels.length);
    for (const label of labels) {
      expect(label.length).toBeGreaterThan(0);
      expect(label.length).toBeLessThanOrEqual(40);
    }
  });

  test("the committed fixture is the exact tool list", () => {
    // The Rust host test parses this same file and runs it through the real
    // validator, so the fixture cannot describe a different manifest.
    expect(DEVICE_TOOLS).toEqual(fixture);
  });

  test("the approval floor matches the native silent list", () => {
    // The Rust floor is `SILENT_ACTIONS` in `src-tauri/src/agent/device.rs`.
    // A mismatch would make a manifest the native side refuses, so it fails
    // here first.
    const silent = DEVICE_TOOLS.filter((tool) => tool.approval === "silent").map((tool) => tool.id);
    expect(silent).toEqual([
      "alarm_set",
      "timer_start",
      "call_place",
      "message_compose",
      "email_compose",
      "navigate",
      "share_text",
      "clipboard_write",
      "flashlight_set",
      "volume_set",
      "brightness_set",
      "device_status",
      "time_now",
      "note_save",
      "note_list"
    ]);
    expect(DEVICE_TOOLS.filter((tool) => tool.approval === "ask").map((tool) => tool.id)).toEqual([
      "contact_find",
      "calendar_create",
      "calendar_agenda",
      "clipboard_read",
      "location_current",
      "payment_upi"
    ]);
  });

  test("every tool id is a known plugin action with a snake_case name", () => {
    // The Rust side refuses an unknown action or an id that is not lowercase
    // snake_case, and a rejected manifest stops a phone session from starting.
    for (const tool of DEVICE_TOOLS) {
      expect(KNOWN_ACTIONS.has(tool.id)).toBe(true);
      expect(tool.id).toMatch(/^[a-z][a-z0-9_]*$/);
      expect(tool.id).not.toBe(tool.id.toUpperCase());
    }
    // The list the fixture is checked against has no uppercase entry either.
    expect([...KNOWN_ACTIONS].some((action) => action !== action.toLowerCase())).toBe(false);
  });

  test("every id and parameter name is one the native validator accepts", () => {
    const name = /^[A-Za-z][A-Za-z0-9_]*$/;
    const types = ["string", "number", "boolean", "strings", "numbers"];

    for (const tool of DEVICE_TOOLS) {
      const names = tool.parameters.map((parameter) => parameter.name);
      expect(new Set(names).size).toBe(names.length);
      for (const parameter of tool.parameters) {
        expect(parameter.name).toMatch(name);
        expect(types).toContain(parameter.type);
        if (parameter.values) {
          expect(parameter.values.length).toBeGreaterThan(0);
          expect(new Set(parameter.values).size).toBe(parameter.values.length);
        }
      }
    }
  });

  test("enum values appear only on strings and ranges only on numbers", () => {
    for (const tool of DEVICE_TOOLS) {
      for (const parameter of tool.parameters) {
        if (parameter.values) expect(parameter.type).toBe("string");
        if (parameter.minimum !== undefined || parameter.maximum !== undefined) {
          expect(["number", "numbers"]).toContain(parameter.type);
        }
        if (parameter.type === "boolean" || parameter.type === "strings") {
          expect(parameter.values).toBeUndefined();
          expect(parameter.minimum).toBeUndefined();
          expect(parameter.maximum).toBeUndefined();
        }
      }
    }
  });

  test("numeric ranges are ordered and the tool and parameter caps hold", () => {
    expect(DEVICE_TOOLS.length).toBeLessThanOrEqual(32);
    for (const tool of DEVICE_TOOLS) {
      expect(tool.parameters.length).toBeLessThanOrEqual(16);
      for (const parameter of tool.parameters) {
        if (parameter.minimum !== undefined && parameter.maximum !== undefined) {
          expect(parameter.minimum).toBeLessThanOrEqual(parameter.maximum);
        }
      }
    }
  });

  test("every parameter is described and every closed set has its values", () => {
    for (const tool of DEVICE_TOOLS) {
      expect(tool.description.length).toBeGreaterThan(0);
      for (const parameter of tool.parameters) {
        expect(parameter.description.length).toBeGreaterThan(0);
        if (parameter.type === "number" || parameter.type === "numbers") {
          expect(parameter.minimum).toBeDefined();
        }
      }
    }

    const channel = DEVICE_TOOLS.find((tool) => tool.id === "message_compose")?.parameters.find(
      (parameter) => parameter.name === "channel"
    );
    expect(channel?.values).toEqual(["sms", "whatsapp", "telegram"]);
    expect(channel?.required).toBe(true);
  });

  test("the actions that cannot work without an argument mark it required", () => {
    const required = (id: (typeof DEVICE_ACTION_IDS)[number]) =>
      DEVICE_TOOLS.find((tool) => tool.id === id)
        ?.parameters.filter((parameter) => parameter.required === true)
        .map((parameter) => parameter.name);

    expect(required("alarm_set")).toEqual(["hour", "minute"]);
    expect(required("contact_find")).toEqual(["query"]);
    expect(required("calendar_create")).toEqual(["title", "start"]);
    expect(required("calendar_agenda")).toEqual(["days"]);
    expect(required("navigate")).toEqual(["destination"]);
    expect(required("clipboard_write")).toEqual(["text"]);
    expect(required("flashlight_set")).toEqual(["on"]);
    expect(required("note_save")).toEqual(["text"]);
  });

  test("brightness says the change lasts while the app is open", () => {
    // The plugin overrides the window, not the system setting: it needs no
    // WRITE_SETTINGS grant, and it ends when the app leaves the screen.
    const brightness = DEVICE_TOOLS.find((tool) => tool.id === "brightness_set");
    expect(brightness?.description).toContain("while Cottage is open");
    expect(brightness?.description.toLowerCase()).not.toContain("settings");
  });

  test("the time tool reads the clock without an argument", () => {
    const time = DEVICE_TOOLS.find((tool) => tool.id === "time_now");
    expect(time?.label).toBe("Check the time");
    expect(time?.parameters.filter((parameter) => parameter.required === true)).toEqual([]);
    // A zone is a hint, not something the planner has to know.
    expect(time?.parameters.map((parameter) => parameter.name)).toEqual(["zone"]);
  });

  test("the location tool asks the phone for nothing", () => {
    // The permission prompt is the phone's, not an argument the planner fills.
    const location = DEVICE_TOOLS.find((tool) => tool.id === "location_current");
    expect(location?.label).toBe("Find my location");
    expect(location?.parameters).toEqual([]);
  });

  test("the payment tool hands a number off without inventing an address", () => {
    // A phone number is not a UPI ID: the payment app asks the payer to pick
    // the contact, and Cottage never claims the money moved.
    const payment = DEVICE_TOOLS.find((tool) => tool.id === "payment_upi");
    expect(payment?.description).toContain("cannot look up a UPI ID from a phone number");
    expect(payment?.description).toContain("never sends money");
    const phone = payment?.parameters.find((parameter) => parameter.name === "phone");
    expect(phone?.description).toContain("10 to 15 digits");
    expect(payment?.parameters.map((parameter) => parameter.name)).toEqual([
      "phone",
      "vpa",
      "name",
      "amount",
      "note"
    ]);
  });
});
