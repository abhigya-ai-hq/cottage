import { expect, test } from "bun:test";
import type { ReactElement } from "react";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { WorkspaceJoin } from "./WorkspaceJoin";
import { fullLastSeen, relativeLastSeen, sortWorkspaceDevices } from "./workspaceJoinTime";

const NOW = Date.parse("2026-12-31T12:00:00.000Z");

function render(element: ReactElement): ReactTestRenderer {
  let root!: ReactTestRenderer;
  act(() => {
    root = create(element);
  });
  return root;
}

function collect(node: unknown): string {
  if (typeof node === "string") return node;
  if (Array.isArray(node)) return node.map(collect).join("");
  if (typeof node === "object" && node !== null && "children" in node) {
    return collect((node as { readonly children?: unknown }).children);
  }
  return "";
}

function join(overrides: Partial<Parameters<typeof WorkspaceJoin>[0]> = {}) {
  return render(
    <WorkspaceJoin
      email="you@example.com"
      devices={[]}
      busy={false}
      onLink={() => {}}
      onRestored={() => {}}
      nowMs={NOW}
      {...overrides}
    />
  );
}

test("relative times cover minutes through years and invalid values safely", () => {
  expect(relativeLastSeen("2026-12-31T11:59:40.000Z", NOW)).toBe("just now");
  expect(relativeLastSeen("2026-12-31T11:48:00.000Z", NOW)).toBe("12m ago");
  expect(relativeLastSeen("2026-12-31T10:00:00.000Z", NOW)).toBe("2h ago");
  expect(relativeLastSeen("2026-12-28T12:00:00.000Z", NOW)).toBe("3d ago");
  expect(relativeLastSeen("2026-12-10T12:00:00.000Z", NOW)).toBe("3w ago");
  expect(relativeLastSeen("2026-07-31T12:00:00.000Z", NOW)).toBe("5mo ago");
  expect(relativeLastSeen("2025-12-31T12:00:00.000Z", NOW)).toBe("1y ago");
  expect(relativeLastSeen("not-a-date", NOW)).toBe("unknown");
  expect(relativeLastSeen("", NOW)).toBe("unknown");
  expect(fullLastSeen("not-a-date")).toBe("unknown");
});

test("devices sort newest first and unknown timestamps last", () => {
  const sorted = sortWorkspaceDevices([
    { label: "Old", lastSeenAt: "2026-12-10T12:00:00.000Z" },
    { label: "Bad", lastSeenAt: "not-a-date" },
    { label: "New", lastSeenAt: "2026-12-31T10:00:00.000Z" }
  ]);
  expect(sorted.map((device) => device.label)).toEqual(["New", "Old", "Bad"]);
});

test("join shows heading, plain email, all sorted devices, and no create action", () => {
  const root = join({
    email: "you@example.com",
    devices: [
      { label: "Safari on iPhone", lastSeenAt: "2026-12-10T12:00:00.000Z" },
      { label: "Chrome on macOS", lastSeenAt: "2026-12-31T10:00:00.000Z" }
    ]
  });
  const t = collect(root.toJSON());
  expect(t).toContain("Your account is already set up");
  expect(t).toContain("you@example.com");
  expect(t).toContain("Signed in on");
  expect(t.indexOf("Chrome on macOS")).toBeLessThan(t.indexOf("Safari on iPhone"));
  expect(t).toContain("Last active 2h ago");
  expect(t).toContain("Last active 3w ago");
  expect(t).not.toContain("Create workspace");
  expect(t).not.toContain("Create account");
  const rows = root.root.findAllByProps({ "data-testid": "m1-join-device-row" });
  expect(rows.length).toBe(2);
  const list = root.root.findByProps({ "data-testid": "m1-join-devices" });
  expect(list.findAllByType("ul")[0]?.props.className ?? "").not.toContain("overflow");
  for (const time of root.root.findAllByType("time")) {
    expect(time.props.dateTime).toBeTruthy();
    expect(typeof time.props["aria-label"]).toBe("string");
    expect(time.props["aria-label"]).toContain("last active");
  }
});

test("join handles many devices, long labels, invalid timestamps, and hides device ids", () => {
  const devices = Array.from({ length: 7 }, (_, index) => ({
    label:
      index === 0
        ? "A very long generic device description that wraps without hiding its timestamp"
        : `Chrome on macOS ${index}`,
    lastSeenAt: index === 1 ? "not-a-date" : new Date(NOW - index * 86_400_000).toISOString()
  }));
  const root = join({ devices });
  expect(root.root.findAllByProps({ "data-testid": "m1-join-device-row" }).length).toBe(7);
  const t = collect(root.toJSON());
  expect(t).toContain("A very long generic device description");
  expect(t).toContain("Last active unknown");
  expect(t).not.toContain("NaN");
  expect(t).not.toContain("deviceId");
  expect(t).not.toContain("device_id");
});

test("join omits the device list when the legacy workspace has no devices", () => {
  const root = join({ devices: [] });
  expect(root.root.findAllByProps({ "data-testid": "m1-join-devices" })).toHaveLength(0);
  const t = collect(root.toJSON());
  expect(t).toContain("Your account is already set up");
  expect(t).toContain("Link this device");
  expect(t).toContain("Use recovery key");
});

test("recovery expander has accessible state, no helper copy, and busy label", () => {
  let restored = "";
  const root = join({
    devices: [{ label: "Chrome on macOS", lastSeenAt: "2026-12-31T10:00:00.000Z" }],
    onRestored: (key) => {
      restored = key;
    }
  });
  const toggle = root.root
    .findAllByType("button")
    .find((node) => collect(node.props.children).includes("Use recovery key"));
  expect(toggle?.props["aria-expanded"]).toBe(false);
  expect(toggle?.props["aria-controls"]).toBeTruthy();
  act(() => {
    toggle?.props.onClick();
  });
  const textarea = root.root.findByProps({ id: "m1-recovery-key-input" });
  expect(textarea.props.placeholder).toBe("Paste recovery key");
  expect(textarea.props.autoFocus).toBeUndefined();
  const t = collect(root.toJSON());
  expect(t).not.toContain("Use a code from a device");
  expect(t).not.toContain("Restore");
  const useKey = root.root
    .findAllByType("button")
    .find((node) => collect(node.props.children).trim() === "Use key");
  expect(useKey?.props.disabled).toBe(true);
  act(() => {
    textarea.props.onChange({ target: { value: "  pasted-key  " } });
  });
  const enabled = root.root
    .findAllByType("button")
    .find((node) => collect(node.props.children).trim() === "Use key");
  expect(enabled?.props.disabled).toBe(false);
  act(() => {
    enabled?.props.onClick();
  });
  expect(restored).toBe("  pasted-key  ");

  const busyRoot = join({ busy: true, initialRecoveryOpen: true });
  expect(collect(busyRoot.toJSON())).toContain("Checking key…");
  expect(busyRoot.root.findByProps({ id: "m1-recovery-key-input" }).props.disabled).toBe(true);
});

test("join shows the error only under the active action", () => {
  const root = join({ error: "That key didn't work. Check you pasted all of it." });
  expect(root.root.findAllByProps({ "data-testid": "m1-join-error" }).length).toBe(0);
  act(() => {
    root.root
      .findAllByType("button")
      .find((node) => collect(node.props.children).includes("Use recovery key"))
      ?.props.onClick();
  });
  const errors = root.root.findAllByProps({ "data-testid": "m1-join-error" });
  expect(errors.length).toBe(1);
});
