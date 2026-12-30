import { expect, test } from "bun:test";
import { act, create, type ReactTestInstance, type ReactTestRenderer } from "react-test-renderer";
import { DeviceActionError } from "@/ports/deviceActions";
import { DEVICE_TOOLS } from "@/ports/deviceActionTools";
import { unavailableDeviceActionsPort } from "@/platform/devicePorts";
import { DeviceActionSheet } from "./DeviceActionSheet";
import type { DeviceActionArguments } from "./deviceActionPresentation";

const ALARM = DEVICE_TOOLS.find((tool) => tool.id === "alarm_set")!;
const CLIPBOARD_READ = DEVICE_TOOLS.find((tool) => tool.id === "clipboard_read")!;
const CONTACT_FIND = DEVICE_TOOLS.find((tool) => tool.id === "contact_find")!;
const ALARM_ARGS: DeviceActionArguments = { hour: 18, minute: 30, label: "Gym" };

function textContent(node: ReactTestInstance): string {
  return node.children
    .map((child) => (typeof child === "string" ? child : textContent(child)))
    .join("");
}

function hasText(root: ReactTestRenderer, value: string): boolean {
  return root.root.findAll((node) => textContent(node).includes(value)).length > 0;
}

function button(root: ReactTestRenderer, label: string): ReactTestInstance | undefined {
  return root.root.findAllByType("button").find((node) => textContent(node).trim() === label);
}

function render(
  overrides: Partial<Parameters<typeof DeviceActionSheet>[0]> = {}
): ReactTestRenderer {
  let root!: ReactTestRenderer;
  act(() => {
    root = create(
      <DeviceActionSheet
        open
        onOpenChange={() => {}}
        tool={ALARM}
        args={ALARM_ARGS}
        port={unavailableDeviceActionsPort}
        realm="android"
        {...overrides}
      />
    );
  });
  return root;
}

test("nothing runs until the confirm control is pressed", async () => {
  const calls: Array<{ id: string; args: DeviceActionArguments }> = [];
  const root = render({
    run: async (_port, id, args) => {
      calls.push({ id, args });
      return { title: undefined, detail: undefined };
    }
  });

  expect(calls).toHaveLength(0);
  expect(hasText(root, "6:30 pm · Gym")).toBe(true);

  await act(async () => {
    button(root, "Set an alarm")?.props.onClick();
  });

  expect(calls).toEqual([{ id: "alarm_set", args: ALARM_ARGS }]);
});

test("cancel closes the sheet without asking the phone anything", () => {
  const calls: string[] = [];
  const closed: boolean[] = [];
  const root = render({
    onOpenChange: (next) => closed.push(next),
    run: async (_port, id) => {
      calls.push(id);
      return {};
    }
  });

  act(() => {
    button(root, "Cancel")?.props.onClick();
  });

  expect(calls).toEqual([]);
  expect(closed).toEqual([false]);
});

test("a done state says what the phone confirmed", async () => {
  const root = render({ run: async () => ({}) });

  await act(async () => {
    button(root, "Set an alarm")?.props.onClick();
  });

  expect(hasText(root, "Alarm set")).toBe(true);
  expect(hasText(root, "The clock app holds it.")).toBe(true);
  expect(button(root, "Done")).toBeDefined();
});

test("the done line follows the realm: iOS keeps the alarm in the app", async () => {
  const root = render({ realm: "ios", run: async () => ({}) });

  await act(async () => {
    button(root, "Set an alarm")?.props.onClick();
  });

  expect(hasText(root, "Cottage keeps the alarm. The Clock app is not used.")).toBe(true);
  expect(hasText(root, "The clock app holds it.")).toBe(false);
});

test("a percent the phone reported is the percent the sheet shows", async () => {
  const root = render({
    tool: DEVICE_TOOLS.find((tool) => tool.id === "volume_set")!,
    args: { percent: 40 },
    run: async () => ({ detail: "Media volume is at 35%." })
  });

  await act(async () => {
    button(root, "Set the volume")?.props.onClick();
  });

  expect(hasText(root, "Media volume is at 35%.")).toBe(true);
  expect(hasText(root, "Media volume is at 40%.")).toBe(false);
});

test("a run that settles after the sheet closed writes nothing", async () => {
  let settle: (value: { detail?: string }) => void = () => {};
  const pendingRun = () =>
    new Promise<{ detail?: string }>((resolve) => {
      settle = resolve;
    });
  const root = render({ run: pendingRun });

  await act(async () => {
    button(root, "Set an alarm")?.props.onClick();
  });

  act(() => {
    root.unmount();
  });

  // The late answer must not throw or touch a dead tree.
  await act(async () => {
    settle({ detail: "too late" });
  });

  expect(root.toJSON()).toBeNull();
});

test("a result the phone returned is the detail line", async () => {
  const root = render({
    tool: CONTACT_FIND,
    args: { query: "Sam" },
    run: async () => ({ detail: "3 contacts found." })
  });

  await act(async () => {
    button(root, "Find a contact")?.props.onClick();
  });

  expect(hasText(root, "Contacts read")).toBe(true);
  expect(hasText(root, "3 contacts found.")).toBe(true);
});

test("a permission refusal names Settings and offers no retry", async () => {
  const root = render({
    run: async () => {
      throw new DeviceActionError("permission-denied", "ACCESS_DENIED");
    }
  });

  await act(async () => {
    button(root, "Set an alarm")?.props.onClick();
  });

  expect(hasText(root, "Cottage needs permission")).toBe(true);
  expect(hasText(root, "Settings")).toBe(true);
  expect(button(root, "Try again")).toBeUndefined();
  expect(button(root, "Close")).toBeDefined();
});

test("an unavailable refusal blames the device, not the reader", async () => {
  const root = render({
    tool: CLIPBOARD_READ,
    args: {},
    run: async () => {
      throw new DeviceActionError("unavailable", "NO_PLUGIN");
    }
  });

  await act(async () => {
    button(root, "Read the clipboard")?.props.onClick();
  });

  expect(hasText(root, "Not available on this device")).toBe(true);
  expect(hasText(root, "This phone doesn't offer that to Cottage.")).toBe(true);
  expect(hasText(root, "Nothing was changed.")).toBe(true);
  expect(button(root, "Try again")).toBeUndefined();
});

test("a failure can be tried again", async () => {
  let attempts = 0;
  const root = render({
    run: async () => {
      attempts += 1;
      if (attempts === 1) throw new DeviceActionError("failed", "SHELL_ERROR");
      return {};
    }
  });

  await act(async () => {
    button(root, "Set an alarm")?.props.onClick();
  });
  expect(hasText(root, "That didn't finish")).toBe(true);

  await act(async () => {
    button(root, "Try again")?.props.onClick();
  });

  expect(attempts).toBe(2);
  expect(hasText(root, "Alarm set")).toBe(true);
});

test("a cancellation reads as quiet, not as a fault", async () => {
  const root = render({
    run: async () => {
      throw new DeviceActionError("cancelled", "USER_CANCELLED");
    }
  });

  await act(async () => {
    button(root, "Set an alarm")?.props.onClick();
  });

  expect(hasText(root, "Cancelled")).toBe(true);
  expect(button(root, "Try again")).toBeUndefined();
  expect(button(root, "Close")).toBeDefined();
});

test("a non-port rejection is a failure, never a crash", async () => {
  const root = render({
    run: async () => {
      throw new Error("bridge torn down");
    }
  });

  await act(async () => {
    button(root, "Set an alarm")?.props.onClick();
  });

  expect(hasText(root, "That didn't finish")).toBe(true);
  expect(hasText(root, "bridge torn down")).toBe(false);
});
