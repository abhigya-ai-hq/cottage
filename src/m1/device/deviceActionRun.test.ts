import { expect, test } from "bun:test";
import { DeviceActionError, type DeviceActionsPort } from "@/ports/deviceActions";
import { runDeviceAction } from "./deviceActionRun";

/** A port that records the one call it received and answers with `answer`. */
function recordingPort(answer: unknown = {}): {
  port: DeviceActionsPort;
  calls: Array<{ method: string; request: unknown }>;
} {
  const calls: Array<{ method: string; request: unknown }> = [];
  const record =
    (method: string) =>
    async (request: unknown): Promise<unknown> => {
      calls.push({ method, request });
      return answer;
    };
  const port = {
    setAlarm: record("setAlarm"),
    startTimer: record("startTimer"),
    placeCall: record("placeCall"),
    composeMessage: record("composeMessage"),
    composeEmail: record("composeEmail"),
    findContacts: record("findContacts"),
    createEvent: record("createEvent"),
    readAgenda: record("readAgenda"),
    navigate: record("navigate"),
    shareText: record("shareText"),
    readClipboard: record("readClipboard"),
    writeClipboard: record("writeClipboard"),
    setFlashlight: record("setFlashlight"),
    setVolume: record("setVolume"),
    setBrightness: record("setBrightness"),
    readStatus: record("readStatus"),
    saveNote: record("saveNote"),
    listNotes: record("listNotes"),
    payWithUpi: record("payWithUpi")
  } as unknown as DeviceActionsPort;
  return { port, calls };
}

test("an alarm is one call, with the values the picker built", async () => {
  const { port, calls } = recordingPort({ scheduled: true });

  await runDeviceAction(port, "alarm_set", {
    hour: 18,
    minute: 30,
    days: [1, 3],
    label: "Gym"
  });

  expect(calls).toEqual([
    { method: "setAlarm", request: { hour: 18, minute: 30, days: [1, 3], label: "Gym" } }
  ]);
});

test("the clipboard write keeps its positional argument", async () => {
  const { port, calls } = recordingPort({ written: true });

  await runDeviceAction(port, "clipboard_write", { text: "Notes" });

  expect(calls).toEqual([{ method: "writeClipboard", request: "Notes" }]);
});

test("a read reports what came back, and the first thing in the window", async () => {
  const now = new Date(2026, 11, 7, 9, 0);
  const at = (day: number, hour: number, minute = 0) =>
    new Date(2026, 11, day, hour, minute).toISOString();
  const { port } = recordingPort({
    events: [
      { id: "e2", title: "Lunch", start: at(8, 12), end: "", allDay: false },
      { id: "e1", title: "Dentist", start: at(8, 9, 30), end: "", allDay: false }
    ]
  });

  const result = await runDeviceAction(port, "calendar_agenda", { days: 7 }, now);

  expect(result.detail).toBe(
    "2 events in the next 7 days. First: Dentist, Tomorrow at 9:30 am."
  );
});

test("a single event names itself without a count", async () => {
  const now = new Date(2026, 11, 7, 9, 0);
  const { port } = recordingPort({
    events: [
      {
        id: "e1",
        title: "Dentist",
        start: new Date(2026, 11, 7, 17, 0).toISOString(),
        end: "",
        allDay: false
      }
    ]
  });

  const result = await runDeviceAction(port, "calendar_agenda", { days: 1 }, now);

  expect(result.detail).toBe("Dentist, Today at 5:00 pm.");
});

test("an empty clipboard is said plainly", async () => {
  const { port } = recordingPort({ text: "   " });
  const result = await runDeviceAction(port, "clipboard_read", {});
  expect(result.detail).toBe("The clipboard is empty.");
});

test("a missing required value is an invalid action, and the port is not called", async () => {
  const { port, calls } = recordingPort();

  let caught: unknown = null;
  try {
    await runDeviceAction(port, "alarm_set", { hour: 18 });
  } catch (error) {
    caught = error;
  }

  expect(caught).toBeInstanceOf(DeviceActionError);
  expect((caught as DeviceActionError).code).toBe("invalid");
  expect(calls).toEqual([]);
});

test("the port's own refusal passes through unchanged", async () => {
  const port = {
    setVolume: async () => {
      throw new DeviceActionError("unavailable", "NO_PUBLIC_API");
    }
  } as unknown as DeviceActionsPort;

  let caught: unknown = null;
  try {
    await runDeviceAction(port, "volume_set", { percent: 40 });
  } catch (error) {
    caught = error;
  }

  expect(caught).toBeInstanceOf(DeviceActionError);
  expect((caught as DeviceActionError).code).toBe("unavailable");
});

test("an unconfirmed schedule is a failure, never a done state", async () => {
  const { port } = recordingPort({ scheduled: false });

  let caught: unknown = null;
  try {
    await runDeviceAction(port, "timer_start", { seconds: 60 });
  } catch (error) {
    caught = error;
  }

  expect(caught).toBeInstanceOf(DeviceActionError);
  expect((caught as DeviceActionError).code).toBe("failed");
});

test("a surface that did not open is a failure, never a done state", async () => {
  const { port } = recordingPort({ opened: false });

  let caught: unknown = null;
  try {
    await runDeviceAction(port, "call_place", { name: "Sam" });
  } catch (error) {
    caught = error;
  }

  expect(caught).toBeInstanceOf(DeviceActionError);
  expect((caught as DeviceActionError).code).toBe("failed");
});

test("a clipboard write the OS refused is a failure", async () => {
  const { port } = recordingPort({ written: false });

  let caught: unknown = null;
  try {
    await runDeviceAction(port, "clipboard_write", { text: "Notes" });
  } catch (error) {
    caught = error;
  }

  expect((caught as DeviceActionError).code).toBe("failed");
});

test("a saved note the app did not keep is a failure", async () => {
  const { port } = recordingPort({ saved: false, id: "" });

  let caught: unknown = null;
  try {
    await runDeviceAction(port, "note_save", { text: "Notes" });
  } catch (error) {
    caught = error;
  }

  expect((caught as DeviceActionError).code).toBe("failed");
});

test("the volume and torch report the state the phone is in", async () => {
  const volume = recordingPort({ percent: 35 });
  expect((await runDeviceAction(volume.port, "volume_set", { percent: 40 })).detail).toBe(
    "Media volume is at 35%."
  );

  const torch = recordingPort({ on: false });
  const result = await runDeviceAction(torch.port, "flashlight_set", { on: true });
  expect(result.title).toBe("Torch off");
  expect(result.detail).toBe("The light is off.");
});
