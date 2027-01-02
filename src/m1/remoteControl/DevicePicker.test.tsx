import { expect, test } from "bun:test";
import type { ComponentProps } from "react";
import { act, create, type ReactTestInstance, type ReactTestRenderer } from "react-test-renderer";
import {
  buildExecutionDevices,
  DEVICE_OFFLINE_REASON,
  SSH_PARENT_OFFLINE_REASON,
  WEB_LOCAL_CHAT_ONLY_REASON,
  type ExecutionDeviceEntry
} from "./deviceModel";
import { DEVICE_SWITCH_FAILED, DevicePicker } from "./DevicePicker";
import { normalizeCapabilities } from "../control/protocol";
import { markSshHostReady, resetSshReadinessCache } from "../hosts/sshReadiness";

const LOCAL = "local-device";
const SWITCH_NOTICE = "Workspace state stays on the previous device.";
const MAC = "mac-device";
const OFFLINE = "offline-device";

function entriesFor(
  options: { web?: boolean; offlineHost?: boolean } = {}
): readonly ExecutionDeviceEntry[] {
  return buildExecutionDevices({
    localDeviceId: LOCAL,
    isWeb: options.web ?? false,
    devices: [
      { deviceId: LOCAL, label: "My laptop" },
      { deviceId: MAC, label: "Studio Mac" },
      { deviceId: OFFLINE, label: "Old tower" }
    ],
    presence: options.offlineHost
      ? { online: [] }
      : {
          online: [
            {
              deviceId: MAC,
              capabilities: normalizeCapabilities({ host: true, agent: true, ssh: true })
            }
          ]
        },
    sshHosts: new Map([[MAC, [{ alias: "build", hostname: "build.local", user: "ci", port: 22 }]]])
  });
}

function visibleText(instance: ReactTestInstance): string {
  return instance.children
    .map((child) => (typeof child === "string" ? child : visibleText(child)))
    .join(" ")
    .replace(/\s+/g, " ")
    .trim();
}

function renderPicker(
  entries: readonly ExecutionDeviceEntry[],
  props: Partial<ComponentProps<typeof DevicePicker>> = {}
): { tree: ReactTestRenderer; selected: ExecutionDeviceEntry[] } {
  const selected: ExecutionDeviceEntry[] = [];
  let tree!: ReactTestRenderer;
  act(() => {
    tree = create(
      <DevicePicker
        entries={entries}
        currentTarget={{ kind: "local" }}
        onSelect={(entry) => {
          selected.push(entry);
          props.onSelect?.(entry);
        }}
        {...props}
      />
    );
  });
  return { tree, selected };
}

function option(tree: ReactTestRenderer, key: string): ReactTestInstance {
  return tree.root
    .findAllByProps({ "data-testid": "m1-device-picker-option" })
    .find((node) => node.props["data-device-key"] === key)!;
}

function optionIcon(tree: ReactTestRenderer, key: string): string | null {
  const icons = option(tree, key).findAll(
    (child) => typeof child.props["data-device-icon"] === "string"
  );
  return icons.length > 0 ? icons[0]!.props["data-device-icon"] : null;
}

test("DevicePicker shows the current target and opens an accessible list with disabled reasons and SSH nesting", () => {
  resetSshReadinessCache();
  markSshHostReady(`ssh:${MAC}:build`);
  const entries = entriesFor({ offlineHost: true });
  const { tree } = renderPicker(entries, { defaultOpen: true });
  const trigger = tree.root.findByProps({ "data-testid": "m1-device-picker-trigger" });
  expect(trigger.props["aria-label"]).toBe("Run on This device. Change device.");
  expect(trigger.props["aria-expanded"]).toBe(true);
  expect(trigger.props["aria-haspopup"]).toBe("listbox");

  const list = tree.root.findByProps({ "data-testid": "m1-device-picker-list" });
  expect(list.findByProps({ role: "listbox" }).props["aria-label"]).toBe("Execution devices");

  const offline = option(tree, `host:${OFFLINE}`);
  expect(offline.props.disabled).toBe(true);
  expect(offline.props["aria-disabled"]).toBe(true);
  expect(offline.props.title).toContain(DEVICE_OFFLINE_REASON);
  expect(visibleText(offline)).toContain("Offline");
  expect(visibleText(offline)).not.toContain(DEVICE_OFFLINE_REASON);
  expect(offline.findAllByProps({ "data-testid": "m1-device-picker-reason" })).toHaveLength(0);
  expect(offline.props["data-online"]).toBe("false");

  // SSH alias is nested under its desktop host and disabled while host is offline.
  const ssh = option(tree, `ssh:${MAC}:build`);
  expect(ssh.props["data-depth"]).toBe(1);
  expect(ssh.props["data-kind"]).toBe("ssh");
  expect(ssh.props.disabled).toBe(true);
  expect(ssh.props.title).toContain(SSH_PARENT_OFFLINE_REASON);
  expect(visibleText(ssh)).toContain("Offline");
  expect(visibleText(ssh)).not.toContain(SSH_PARENT_OFFLINE_REASON);
  expect(ssh.findAllByProps({ "data-testid": "m1-device-picker-reason" })).toHaveLength(0);

  const local = option(tree, "local");
  expect(local.props["aria-selected"]).toBe(true);
  expect(visibleText(local)).toContain("This device");
  tree.unmount();
});

test("web local is visible, shows only Chat only, and can be chosen back from a host", async () => {
  const entries = entriesFor({ web: true });
  const { tree, selected } = renderPicker(entries, {
    defaultOpen: true,
    currentTarget: { kind: "host", deviceId: MAC }
  });
  const local = option(tree, "local");
  expect(local.props.disabled).toBe(false);
  expect(local.props["aria-disabled"]).toBe(false);
  expect(local.props["data-chat-only"]).toBe("true");
  expect(local.props["aria-label"]).toContain("chat only");
  expect(visibleText(local)).toContain("Chat only");
  expect(visibleText(local)).not.toContain(WEB_LOCAL_CHAT_ONLY_REASON);
  await act(async () => {
    local.props.onClick();
  });
  expect(selected.map((entry) => entry.key)).toEqual(["local"]);
  tree.unmount();
});

test("choosing an online host calls onSelect with the entry and closes the list", async () => {
  const entries = entriesFor();
  const { tree, selected } = renderPicker(entries);
  await act(async () => {
    tree.root.findByProps({ "data-testid": "m1-device-picker-trigger" }).props.onClick();
  });
  expect(tree.root.findByProps({ "data-testid": "m1-device-picker-list" })).toBeDefined();

  const host = option(tree, `host:${MAC}`);
  expect(host.props.disabled).toBe(false);
  await act(async () => {
    host.props.onClick();
  });
  expect(selected.map((entry) => entry.key)).toEqual([`host:${MAC}`]);
  expect(
    tree.root.findByProps({ "data-testid": "m1-device-picker-trigger" }).props["aria-expanded"]
  ).toBe(false);
  tree.unmount();
});

test("keyboard arrows move the active option, Escape closes, and a selected row closes without saving", async () => {
  resetSshReadinessCache();
  markSshHostReady(`ssh:${MAC}:build`);
  const entries = entriesFor();
  const { tree, selected } = renderPicker(entries, { defaultOpen: true });
  const list = tree.root.findByProps({ "data-testid": "m1-device-picker-list" });
  const key = (name: string) => ({
    key: name,
    preventDefault() {},
    stopPropagation() {}
  });

  expect(option(tree, "local").props.tabIndex).toBe(0);
  await act(async () => list.props.onKeyDown(key("End")));
  expect(option(tree, `ssh:${MAC}:build`).props.tabIndex).toBe(0);
  await act(async () => list.props.onKeyDown(key("Home")));
  expect(option(tree, "local").props.tabIndex).toBe(0);
  await act(async () => list.props.onKeyDown(key("ArrowDown")));
  expect(option(tree, `host:${MAC}`).props.tabIndex).toBe(0);

  act(() => option(tree, "local").props.onClick());
  expect(selected).toHaveLength(0);
  expect(
    tree.root.findByProps({ "data-testid": "m1-device-picker-trigger" }).props["aria-expanded"]
  ).toBe(false);

  await act(async () => {
    tree.root.findByProps({ "data-testid": "m1-device-picker-trigger" }).props.onClick();
  });
  const reopened = tree.root.findByProps({ "data-testid": "m1-device-picker-list" });
  await act(async () => reopened.props.onKeyDown(key("Escape")));
  expect(
    tree.root.findByProps({ "data-testid": "m1-device-picker-trigger" }).props["aria-expanded"]
  ).toBe(false);
  tree.unmount();
});

test("a failed save keeps the list open with an alert and a mid-chat notice is visible", async () => {
  const entries = entriesFor();
  const { tree } = renderPicker(entries, {
    defaultOpen: true,
    notice: SWITCH_NOTICE,
    onSelect: async () => {
      throw new Error("save failed");
    }
  });
  expect(
    visibleText(tree.root.findByProps({ "data-testid": "m1-device-picker-notice" }))
  ).toContain(SWITCH_NOTICE);

  await act(async () => {
    option(tree, `host:${MAC}`).props.onClick();
  });
  expect(visibleText(tree.root.findByProps({ "data-testid": "m1-device-picker-error" }))).toContain(
    DEVICE_SWITCH_FAILED
  );
  expect(
    tree.root.findByProps({ "data-testid": "m1-device-picker-trigger" }).props["aria-expanded"]
  ).toBe(true);
  tree.unmount();
});

test("header variant opens a right-anchored downward list and leaves the notice to its host", () => {
  const { tree } = renderPicker(entriesFor(), {
    variant: "header",
    defaultOpen: true,
    inlineNotice: false,
    notice: SWITCH_NOTICE
  });

  const root = tree.root.findByProps({ "data-testid": "m1-device-picker" });
  expect(root.props["data-variant"]).toBe("header");
  expect(root.props.className).toContain("relative");

  const trigger = tree.root.findByProps({ "data-testid": "m1-device-picker-trigger" });
  expect(trigger.props.className).toContain("rounded-full");
  expect(trigger.props.className).toContain("h-full");
  expect(trigger.parent?.props.className).toContain("h-[calc(100%+2px)]");
  expect(trigger.props.className).toContain("bg-clip-padding");

  const panel = tree.root.findByProps({ "data-testid": "m1-device-picker-panel" });
  expect(panel.props.className).toContain("absolute");
  expect(panel.props.className).toContain("right-0");
  expect(panel.props.className).toContain("top-full");

  // The header owns the notice line so it can sit cleanly beneath the header
  // row instead of expanding the trigger cluster.
  expect(tree.root.findAllByProps({ "data-testid": "m1-device-picker-notice" })).toHaveLength(0);
  tree.unmount();
});

test("the compact header shows the device value and narrows the trigger", () => {
  const { tree } = renderPicker(entriesFor(), {
    variant: "header",
    headerCompact: true,
    defaultOpen: true,
    currentTarget: { kind: "host", deviceId: MAC }
  });

  const trigger = tree.root.findByProps({ "data-testid": "m1-device-picker-trigger" });
  expect(trigger.props.className).toContain("h-full");
  expect(trigger.props.className).toContain("max-w-[11rem]");
  expect(trigger.props["aria-label"]).toBe("Run on Studio Mac. Change device.");
  const label = tree.root.findByProps({ "data-testid": "m1-device-picker-label" });
  expect(visibleText(label)).toBe("Studio Mac");
  tree.unmount();
});

test("a header trigger stays neutral for both remote and local targets", () => {
  const entries = entriesFor();
  const remote = renderPicker(entries, {
    variant: "header",
    currentTarget: { kind: "host", deviceId: MAC }
  });
  const remoteTrigger = remote.tree.root.findByProps({
    "data-testid": "m1-device-picker-trigger"
  });
  expect(remoteTrigger.props.className).not.toContain("bg-m1-signal-soft");
  expect(remoteTrigger.props.className).not.toContain("text-m1-signal-text");
  expect(remoteTrigger.props["aria-label"]).toBe("Run on Studio Mac. Change device.");
  remote.tree.unmount();

  const local = renderPicker(entries, { variant: "header" });
  const localTrigger = local.tree.root.findByProps({
    "data-testid": "m1-device-picker-trigger"
  });
  expect(localTrigger.props.className).not.toContain("bg-m1-signal-soft");
  expect(localTrigger.props.className).not.toContain("text-m1-signal-text");
  local.tree.unmount();
});

test("picker entries carry form-factor icons from the shared classifier", () => {
  markSshHostReady("ssh:mac:gpu");
  const entries = buildExecutionDevices({
    localDeviceId: LOCAL,
    isWeb: false,
    devices: [
      { deviceId: "phone", label: "Safari on iPhone", platform: "ios" },
      { deviceId: "tablet", label: "Galaxy Tab", platform: "android" },
      { deviceId: "mac", label: "Studio Mac", platform: "macos" }
    ],
    presence: {
      online: [
        { deviceId: "phone", capabilities: normalizeCapabilities({ host: true, agent: true }) },
        { deviceId: "tablet", capabilities: normalizeCapabilities({ host: true, agent: true }) },
        {
          deviceId: "mac",
          capabilities: normalizeCapabilities({ host: true, agent: true, ssh: true })
        }
      ]
    },
    sshHosts: new Map([["mac", [{ alias: "gpu", hostname: "gpu.local", user: null, port: 22 }]]])
  });
  const { tree } = renderPicker(entries, { defaultOpen: true });

  expect(optionIcon(tree, "host:phone")).toBe("phone");
  expect(optionIcon(tree, "host:tablet")).toBe("tablet");
  expect(optionIcon(tree, "host:mac")).toBe("laptop");
  expect(optionIcon(tree, "ssh:mac:gpu")).toBe("server");
  tree.unmount();
});

test("the trigger shows the device and the list icons distinguish local, host, and SSH targets", () => {
  const { tree } = renderPicker(entriesFor(), {
    variant: "header",
    currentTarget: { kind: "host", deviceId: MAC }
  });
  const trigger = tree.root.findByProps({ "data-testid": "m1-device-picker-trigger" });
  expect(visibleText(trigger)).toBe("Studio Mac");
  expect(tree.root.findAllByProps({ "data-testid": "m1-device-picker-dot" })).toHaveLength(0);

  // The list is opened through the trigger, and each row carries its kind's
  // icon: SSH aliases nest under the desktop host that reaches them.
  act(() => trigger.props.onClick());
  const local = option(tree, "local");
  const host = option(tree, `host:${MAC}`);
  const ssh = option(tree, `ssh:${MAC}:build`);
  expect(local.findAllByProps({ "data-kind-icon": "local" })).toHaveLength(1);
  expect(host.findAllByProps({ "data-kind-icon": "host" })).toHaveLength(1);
  expect(ssh.findAllByProps({ "data-kind-icon": "ssh" })).toHaveLength(1);
  tree.unmount();
});

test("Manage devices closes the list and opens the Devices destination", () => {
  let opened = 0;
  const { tree } = renderPicker(entriesFor(), {
    defaultOpen: true,
    onOpenHosts: () => {
      opened += 1;
    }
  });
  const manage = tree.root.findByProps({ "data-testid": "m1-device-picker-manage-hosts" });
  expect(visibleText(manage)).toBe("Manage devices");
  act(() => manage.props.onClick());
  expect(opened).toBe(1);
  expect(
    tree.root.findByProps({ "data-testid": "m1-device-picker-trigger" }).props["aria-expanded"]
  ).toBe(false);
  tree.unmount();
});

test("unavailable targets explain why and never emit a selection", async () => {
  const { tree, selected } = renderPicker(entriesFor({ offlineHost: true }), {
    defaultOpen: true
  });
  const offline = option(tree, `host:${OFFLINE}`);
  expect(offline.props.disabled).toBe(true);
  expect(offline.props.title).toContain(DEVICE_OFFLINE_REASON);
  await act(async () => offline.props.onClick());
  expect(selected).toHaveLength(0);
  tree.unmount();
});

test("outside pointerdown closes the list and disabled trigger keeps its reason title", async () => {
  const listeners = new Map<string, (event: { target: unknown }) => void>();
  const original = (globalThis as { document?: unknown }).document;
  (globalThis as { document?: unknown }).document = {
    addEventListener(name: string, handler: (event: { target: unknown }) => void) {
      listeners.set(name, handler);
    },
    removeEventListener(name: string) {
      listeners.delete(name);
    }
  };
  try {
    const entries = entriesFor();
    const { tree } = renderPicker(entries, { defaultOpen: true });
    const handler = listeners.get("pointerdown");
    expect(handler).toBeDefined();
    act(() => handler?.({ target: null }));
    expect(
      tree.root.findByProps({ "data-testid": "m1-device-picker-trigger" }).props["aria-expanded"]
    ).toBe(false);
    tree.unmount();

    const disabled = renderPicker(entries, {
      disabled: true,
      disabledReason: "Wait for this reply to finish before switching devices."
    });
    const trigger = disabled.tree.root.findByProps({ "data-testid": "m1-device-picker-trigger" });
    expect(trigger.props.disabled).toBe(true);
    expect(trigger.props.title).toBe("Wait for this reply to finish before switching devices.");
    disabled.tree.unmount();
  } finally {
    if (original === undefined) delete (globalThis as { document?: unknown }).document;
    else (globalThis as { document?: unknown }).document = original;
  }
});

test("unready SSH hosts stay out of the picker, while the current target stays visible", () => {
  resetSshReadinessCache();
  const entries = entriesFor();
  const fresh = renderPicker(entries, { defaultOpen: true });
  expect(
    fresh.tree.root
      .findAllByProps({ "data-testid": "m1-device-picker-option" })
      .map((node) => node.props["data-device-key"])
  ).toEqual(["local", `host:${MAC}`, `host:${OFFLINE}`]);
  fresh.tree.unmount();

  const current = renderPicker(entries, {
    defaultOpen: true,
    currentTarget: { kind: "ssh", desktopDeviceId: MAC, sshAlias: "build" }
  });
  expect(
    current.tree.root
      .findAllByProps({ "data-testid": "m1-device-picker-option" })
      .map((node) => node.props["data-device-key"])
  ).toContain(`ssh:${MAC}:build`);
  current.tree.unmount();
});

test("tray variant carries the target state in the pill and keeps the full reason in title and label", () => {
  const entries = entriesFor({ offlineHost: true });
  const offline = renderPicker(entries, {
    variant: "tray",
    currentTarget: { kind: "host", deviceId: OFFLINE },
    notice: DEVICE_OFFLINE_REASON,
    inlineNotice: false
  });
  const trigger = offline.tree.root.findByProps({ "data-testid": "m1-device-picker-trigger" });
  expect(visibleText(trigger)).toContain("Old tower");
  expect(visibleText(trigger)).toContain("Offline");
  expect(
    visibleText(offline.tree.root.findByProps({ "data-testid": "m1-device-picker-current-status" }))
  ).toBe("Offline");
  expect(trigger.props["data-status"]).toBe("offline");
  expect(trigger.props.title).toBe(DEVICE_OFFLINE_REASON);
  expect(trigger.props["aria-label"]).toBe("Run on Old tower, offline. Change device.");
  expect(trigger.props.disabled).toBe(false);
  expect(
    offline.tree.root.findAllByProps({ "data-testid": "m1-device-picker-notice" })
  ).toHaveLength(0);
  offline.tree.unmount();

  const unavailable = renderPicker(entries, {
    variant: "tray",
    currentTarget: { kind: "invalid", stored: "gone", reason: "That device was removed." },
    inlineNotice: false
  });
  const stale = unavailable.tree.root.findByProps({ "data-testid": "m1-device-picker-trigger" });
  expect(stale.props.title).toBe("That device was removed.");
  expect(stale.props["aria-label"]).toBe(
    "Run on Unavailable device, unavailable. That device was removed. Change device."
  );
  expect(
    visibleText(
      unavailable.tree.root.findByProps({ "data-testid": "m1-device-picker-current-status" })
    )
  ).toBe("Unavailable");
  unavailable.tree.unmount();
});
