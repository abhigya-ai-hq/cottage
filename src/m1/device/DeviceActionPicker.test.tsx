import { expect, test } from "bun:test";
import { act, create, type ReactTestInstance, type ReactTestRenderer } from "react-test-renderer";
import type { DeviceToolSpec } from "@/ports/deviceActionTools";
import { DeviceActionPicker } from "./DeviceActionPicker";
import type { DeviceActionArguments } from "./deviceActionPresentation";

function textContent(node: ReactTestInstance): string {
  return node.children
    .map((child) => (typeof child === "string" ? child : textContent(child)))
    .join("");
}

function hasText(root: ReactTestRenderer, value: string): boolean {
  return root.root.findAll((node) => textContent(node).includes(value)).length > 0;
}

function button(root: ReactTestRenderer, label: string): ReactTestInstance | undefined {
  return root.root
    .findAllByType("button")
    .find((node) => textContent(node).trim().startsWith(label));
}

function render(overrides: Partial<Parameters<typeof DeviceActionPicker>[0]> = {}): {
  root: ReactTestRenderer;
  chosen: Array<{ tool: DeviceToolSpec; args: DeviceActionArguments }>;
} {
  const chosen: Array<{ tool: DeviceToolSpec; args: DeviceActionArguments }> = [];
  let root!: ReactTestRenderer;
  act(() => {
    root = create(
      <DeviceActionPicker
        open
        onOpenChange={() => {}}
        realm="android"
        onChoose={(tool, args) => chosen.push({ tool, args })}
        {...overrides}
      />
    );
  });
  return { root, chosen };
}

function type(root: ReactTestRenderer, label: string, value: string): void {
  const field = root.root
    .findAllByType("input")
    .find((node) => node.props.id === `m1-device-action-${label}`);
  if (field === undefined) throw new Error(`no field ${label}`);
  act(() => {
    field.props.onChange({ target: { value } });
  });
}

test("the list reads as groups of actions, not as tool ids", () => {
  const { root } = render();
  for (const title of ["Reminders", "Calls and messages", "Calendar", "Controls", "Payments"]) {
    expect(hasText(root, title)).toBe(true);
  }
  expect(hasText(root, "Set an alarm")).toBe(true);
  expect(hasText(root, "alarm_set")).toBe(false);
  expect(hasText(root, "device.remind")).toBe(false);
});

test("an iPhone is not offered the payment rail", () => {
  const { root } = render({ realm: "ios" });
  expect(hasText(root, "Open a payment")).toBe(false);
  expect(hasText(root, "Payments")).toBe(false);
  // iOS has no public system-volume API, so the row is absent rather than a
  // control whose only outcome is "not available". The rest of the row stays.
  expect(hasText(root, "Set the volume")).toBe(false);
  expect(hasText(root, "Turn the torch on or off")).toBe(true);
  expect(hasText(root, "Set the brightness")).toBe(true);
});

test("a tool that needs details asks for them before anything is confirmed", () => {
  const { root, chosen } = render();
  act(() => {
    button(root, "Set an alarm")?.props.onClick();
  });

  expect(chosen).toHaveLength(0);
  expect(hasText(root, "Hour")).toBe(true);
  expect(hasText(root, "Minute")).toBe(true);
  // The optional ones stay behind the affordance.
  expect(hasText(root, "Label")).toBe(false);
  expect(hasText(root, "Repeat")).toBe(false);
  expect(hasText(root, "More options")).toBe(true);
});

test("an empty required field is refused on its own field", () => {
  const { root, chosen } = render();
  act(() => {
    button(root, "Set an alarm")?.props.onClick();
  });
  act(() => {
    button(root, "Review")?.props.onClick();
  });

  expect(chosen).toHaveLength(0);
  expect(hasText(root, "Hour is needed.")).toBe(true);
  expect(hasText(root, "Minute is needed.")).toBe(true);
});

test("the details are read with their types and handed to the host", () => {
  const { root, chosen } = render();
  act(() => {
    button(root, "Set an alarm")?.props.onClick();
  });
  type(root, "alarm_set-hour", "18");
  type(root, "alarm_set-minute", "30");
  act(() => {
    button(root, "Review")?.props.onClick();
  });

  expect(chosen).toHaveLength(1);
  expect(chosen[0]!.tool.id).toBe("alarm_set");
  expect(chosen[0]!.args).toEqual({ hour: 18, minute: 30 });
});

test("optional details appear only when asked for", () => {
  const { root } = render({ defaultToolId: "message_compose" });
  expect(hasText(root, "Message (optional)")).toBe(false);

  act(() => {
    button(root, "More options")?.props.onClick();
  });

  expect(hasText(root, "Message (optional)")).toBe(true);
  expect(hasText(root, "Recipient (optional)")).toBe(true);
});

test("a closed set is a choice, not free text", () => {
  const { root, chosen } = render({ defaultToolId: "message_compose" });
  const select = root.root.findAllByType("select")[0]!;
  act(() => {
    select.props.onChange({ target: { value: "whatsapp" } });
  });
  act(() => {
    button(root, "Review")?.props.onClick();
  });

  expect(chosen[0]!.args).toEqual({ channel: "whatsapp" });
});

test("a tool with no parameters goes straight to the confirmation", () => {
  const { root, chosen } = render();
  act(() => {
    button(root, "Read the clipboard")?.props.onClick();
  });

  expect(chosen).toHaveLength(1);
  expect(chosen[0]!.tool.id).toBe("clipboard_read");
  expect(chosen[0]!.args).toEqual({});
});

test("a tool whose fields are all optional still opens its form", () => {
  const { root, chosen } = render();
  act(() => {
    button(root, "Write an email")?.props.onClick();
  });

  expect(chosen).toHaveLength(0);
  expect(hasText(root, "Nothing to fill in.")).toBe(true);
  expect(hasText(root, "More options")).toBe(true);
});

test("a refused number is an error on the field, not a coerced zero", () => {
  const { root, chosen } = render({ defaultToolId: "volume_set" });
  type(root, "volume_set-percent", "140");
  act(() => {
    button(root, "Review")?.props.onClick();
  });

  expect(chosen).toHaveLength(0);
  expect(hasText(root, "Use a number from 0 to 100.")).toBe(true);
});
