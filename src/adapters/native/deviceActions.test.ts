import { describe, expect, test } from "bun:test";
import type { Invoke } from "@/platform/invoke";
import { DEVICE_ACTION_IDS } from "@/ports/deviceActions";
import { createDeviceActionsPort } from "./deviceActions";

/** A recorder that answers every command with the payload the test returned. */
function recorder(answer: unknown = {}) {
  const calls: { command: string; args: Record<string, unknown> }[] = [];
  const invoke: Invoke = async (command, args) => {
    calls.push({ command, args });
    return answer;
  };
  return { calls, invoke };
}

describe("device action adapter", () => {
  test("every port method reaches its own action and every action is reachable", async () => {
    const { calls, invoke } = recorder();
    const port = createDeviceActionsPort({ invoke });

    await port.setAlarm({ hour: 17, minute: 0 });
    await port.startTimer({ seconds: 600 });
    await port.placeCall({ number: "+14155550100" });
    await port.composeMessage({ channel: "sms", body: "On my way" });
    await port.composeEmail({ to: ["sam@example.test"] });
    await port.findContacts({ query: "sam" });
    await port.createEvent({ title: "Dentist", start: "2026-12-08T10:00:00Z" });
    await port.readAgenda({ days: 7 });
    await port.navigate({ destination: "SFO" });
    await port.shareText({ text: "hello" });
    await port.readClipboard();
    await port.writeClipboard("hello");
    await port.setFlashlight({ on: true });
    await port.setVolume({ percent: 40 });
    await port.setBrightness({ percent: 60 });
    await port.readStatus();
    await port.readTime({ zone: "Asia/Kolkata" });
    await port.readLocation();
    await port.saveNote({ text: "milk" });
    await port.listNotes();
    await port.payWithUpi({ vpa: "sam@bank" });

    const actions = calls.map((call) => call.args.action as string);
    expect(actions).toHaveLength(DEVICE_ACTION_IDS.length);
    expect(new Set(actions).size).toBe(DEVICE_ACTION_IDS.length);
    expect([...actions].sort()).toEqual([...DEVICE_ACTION_IDS].sort());
    expect(calls.every((call) => call.command === "device_action")).toBe(true);
  });

  test("a payload is forwarded as given, and a no-argument action sends null", async () => {
    const { calls, invoke } = recorder({ scheduled: true });
    const port = createDeviceActionsPort({ invoke });

    await port.setAlarm({ hour: 6, minute: 30, label: "Run", days: [1, 3, 5] });
    await port.readClipboard();

    expect(calls[0].args).toEqual({
      action: "alarm_set",
      args: { hour: 6, minute: 30, label: "Run", days: [1, 3, 5] }
    });
    expect(calls[1].args).toEqual({ action: "clipboard_read", args: null });
  });

  test("the plugin's code survives the bridge", async () => {
    const invoke: Invoke = async () => {
      throw { code: "permission-denied", message: "Contacts access is off." };
    };
    const port = createDeviceActionsPort({ invoke });

    await expect(port.findContacts({ query: "sam" })).rejects.toMatchObject({
      name: "DeviceActionError",
      code: "permission-denied",
      message: "Contacts access is off."
    });
  });

  test("a missing command is unavailable, not failed", async () => {
    const invoke: Invoke = async () => {
      throw new Error("Command device_action not found");
    };
    const port = createDeviceActionsPort({ invoke });

    await expect(port.setAlarm({ hour: 17, minute: 0 })).rejects.toMatchObject({
      code: "unavailable"
    });
  });

  test("an unknown rejection shape never loses the action's failure", async () => {
    const invoke: Invoke = async () => {
      throw { code: "not-a-code", message: "boom" };
    };
    const port = createDeviceActionsPort({ invoke });

    await expect(port.readStatus()).rejects.toMatchObject({ code: "unavailable" });
  });
});
