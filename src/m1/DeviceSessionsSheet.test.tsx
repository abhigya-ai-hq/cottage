import { expect, test } from "bun:test";
import { act, create, type ReactTestInstance, type ReactTestRenderer } from "react-test-renderer";
import type { DeviceSessionRow, DeviceSessionsPort } from "@/ports/sessions";
import { DeviceSessionsPanel, type DeviceTablePort } from "./DeviceSessionsSheet";

const CURRENT: DeviceSessionRow = {
  id: "session-current",
  createdAt: "2026-12-01T10:00:00.000Z",
  updatedAt: "2026-12-02T10:00:00.000Z",
  expiresAt: "2026-12-09T10:00:00.000Z",
  ipAddress: "203.0.113.4",
  userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15",
  current: true
};

const OTHER: DeviceSessionRow = {
  id: "session-other",
  createdAt: "2026-11-01T10:00:00.000Z",
  updatedAt: "2026-11-02T10:00:00.000Z",
  expiresAt: "2026-12-09T10:00:00.000Z",
  ipAddress: null,
  userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15",
  current: false
};

function textContent(node: ReactTestInstance): string {
  return node.children
    .map((child) => (typeof child === "string" ? child : textContent(child)))
    .join("");
}

function hasText(root: ReactTestRenderer, value: string): boolean {
  return root.root.findAll((node) => textContent(node).includes(value)).length > 0;
}

function aria(root: ReactTestRenderer, label: string): ReactTestInstance | undefined {
  return root.root.findAllByType("button").find((node) => node.props["aria-label"] === label);
}

function rowWithText(root: ReactTestRenderer, value: string): ReactTestInstance | undefined {
  return root.root.findAllByType("li").find((node) => textContent(node).includes(value));
}

function deviceIcon(node: ReactTestInstance | undefined): string | null {
  if (node === undefined) return null;
  const icons = node.findAll((child) => typeof child.props["data-device-icon"] === "string");
  return icons.length > 0 ? (icons[0]!.props["data-device-icon"] as string) : null;
}

const DEVICE_LABEL = "Desk Mac";

function renameDevices(
  options: {
    label?: string;
    platform?: string;
    onRename?: (input: {
      readonly userId: string;
      readonly deviceId: string;
      readonly label: string;
    }) => Promise<void>;
  } = {}
): {
  port: DeviceTablePort;
  listCalls: () => number;
  renames: Array<{ userId: string; deviceId: string; label: string }>;
} {
  let label = options.label ?? "Desk Mac";
  let lists = 0;
  const renames: Array<{ userId: string; deviceId: string; label: string }> = [];
  const port: DeviceTablePort = {
    async list({ userId }) {
      lists += 1;
      expect(userId).toBe("user-1");
      return {
        kind: "ok",
        localDeviceId: "local-device-identifier",
        entries: [
          {
            deviceId: "local-device-identifier",
            state: "active",
            label,
            ...(options.platform === undefined ? {} : { platform: options.platform }),
            signedAt: "2026-10-01T10:00:00.000Z",
            revokedAt: null,
            local: true
          }
        ]
      };
    },
    async rename(input) {
      renames.push(input);
      if (options.onRename !== undefined) {
        await options.onRename(input);
        return;
      }
      label = input.label;
    }
  };
  return { port, listCalls: () => lists, renames };
}

const idleSessions: DeviceSessionsPort = {
  async list() {
    return { kind: "ok", sessions: [] };
  },
  async revoke() {
    return { kind: "revoked", current: false };
  }
};

test("shows sessions and the local device table, and refreshes after a revoke", async () => {
  let rows = [CURRENT, OTHER];
  const revoked: string[] = [];
  const sessions: DeviceSessionsPort = {
    async list() {
      return { kind: "ok", sessions: rows };
    },
    async revoke(id) {
      revoked.push(id);
      rows = rows.filter((row) => row.id !== id);
      return { kind: "revoked", current: false };
    }
  };
  const devices: DeviceTablePort = {
    async list({ userId }) {
      expect(userId).toBe("user-1");
      return {
        kind: "ok",
        localDeviceId: null,
        entries: [
          {
            deviceId: "local-device-identifier",
            state: "active",
            label: "Desk Mac",
            signedAt: "2026-10-01T10:00:00.000Z",
            revokedAt: null,
            local: true
          }
        ]
      };
    }
  };

  let root!: ReactTestRenderer;
  await act(async () => {
    root = create(
      <DeviceSessionsPanel
        sessions={sessions}
        userId="user-1"
        localDevices={devices}
        onRevokedCurrent={() => {}}
      />
    );
  });

  expect(hasText(root, "This session")).toBe(true);
  expect(hasText(root, "Desk Mac")).toBe(true);
  expect(hasText(root, "code")).toBe(false);
  expect(hasText(root, "This device")).toBe(true);
  expect(deviceIcon(rowWithText(root, "iPhone"))).toBe("phone");
  expect(deviceIcon(rowWithText(root, "macOS"))).toBe("laptop");

  act(() => aria(root, "Sign out iPhone")?.props.onClick());
  act(() => aria(root, "Confirm signing out iPhone")?.props.onClick());
  await act(async () => {});

  expect(revoked).toEqual(["session-other"]);
  expect(hasText(root, "iPhone")).toBe(false);
  expect(hasText(root, "Desk Mac")).toBe(true);
  root.unmount();
});

test("revoking the current session hands control to the auth gate", async () => {
  let signedOut = 0;
  let closed = 0;
  const sessions: DeviceSessionsPort = {
    async list() {
      return { kind: "ok", sessions: [CURRENT] };
    },
    async revoke() {
      return { kind: "revoked", current: true };
    }
  };

  let root!: ReactTestRenderer;
  await act(async () => {
    root = create(
      <DeviceSessionsPanel
        sessions={sessions}
        userId={null}
        onClose={() => {
          closed += 1;
        }}
        onRevokedCurrent={() => {
          signedOut += 1;
        }}
      />
    );
  });

  act(() => aria(root, "Sign out macOS")?.props.onClick());
  act(() => aria(root, "Confirm signing out macOS")?.props.onClick());
  await act(async () => {});

  expect(signedOut).toBe(1);
  expect(closed).toBe(1);
  root.unmount();
});

test("renames a linked device inline, trims the label, and refreshes the row", async () => {
  const devices = renameDevices();

  let root!: ReactTestRenderer;
  await act(async () => {
    root = create(
      <DeviceSessionsPanel sessions={idleSessions} userId="user-1" localDevices={devices.port} />
    );
  });

  expect(hasText(root, "Desk Mac")).toBe(true);
  act(() => aria(root, `Rename ${DEVICE_LABEL}`)?.props.onClick());

  const input = root.root.findByType("input");
  expect(input.props["aria-label"]).toBe(`New name for ${DEVICE_LABEL}`);
  expect(input.props.value).toBe("Desk Mac");
  expect(input.props.placeholder).toBe("Device name");
  expect(input.props.maxLength).toBe(100);

  act(() => input.props.onChange({ target: { value: "  Studio Mac  " } }));
  await act(async () => {
    aria(root, `Save name for ${DEVICE_LABEL}`)?.props.onClick();
  });

  expect(devices.renames).toEqual([
    { userId: "user-1", deviceId: "local-device-identifier", label: "Studio Mac" }
  ]);
  expect(devices.listCalls()).toBe(2);
  expect(root.root.findAllByType("input")).toHaveLength(0);
  expect(hasText(root, "Studio Mac")).toBe(true);
  expect(hasText(root, "Desk Mac")).toBe(false);
  root.unmount();
});

test("shows a tablet icon for an Android tablet", async () => {
  const devices = renameDevices({ label: "Galaxy Tab", platform: "android" });

  let root!: ReactTestRenderer;
  await act(async () => {
    root = create(
      <DeviceSessionsPanel sessions={idleSessions} userId="user-1" localDevices={devices.port} />
    );
  });

  expect(deviceIcon(rowWithText(root, "Galaxy Tab"))).toBe("tablet");
  root.unmount();
});

test("cancel closes the rename editor without saving", async () => {
  const devices = renameDevices();

  let root!: ReactTestRenderer;
  await act(async () => {
    root = create(
      <DeviceSessionsPanel sessions={idleSessions} userId="user-1" localDevices={devices.port} />
    );
  });

  act(() => aria(root, `Rename ${DEVICE_LABEL}`)?.props.onClick());
  act(() => root.root.findByType("input").props.onChange({ target: { value: "Abandoned name" } }));
  act(() => aria(root, `Cancel renaming ${DEVICE_LABEL}`)?.props.onClick());

  expect(devices.renames).toHaveLength(0);
  expect(devices.listCalls()).toBe(1);
  expect(root.root.findAllByType("input")).toHaveLength(0);
  expect(hasText(root, "Desk Mac")).toBe(true);
  expect(hasText(root, "Abandoned name")).toBe(false);
  root.unmount();
});

test("rename refuses an empty or over-long name before calling the port", async () => {
  const devices = renameDevices();

  let root!: ReactTestRenderer;
  await act(async () => {
    root = create(
      <DeviceSessionsPanel sessions={idleSessions} userId="user-1" localDevices={devices.port} />
    );
  });

  act(() => aria(root, `Rename ${DEVICE_LABEL}`)?.props.onClick());
  const input = root.root.findByType("input");
  act(() => input.props.onChange({ target: { value: "   " } }));
  await act(async () => {
    aria(root, `Save name for ${DEVICE_LABEL}`)?.props.onClick();
  });
  expect(hasText(root, "Enter a device name.")).toBe(true);

  act(() => input.props.onChange({ target: { value: "x".repeat(101) } }));
  await act(async () => {
    aria(root, `Save name for ${DEVICE_LABEL}`)?.props.onClick();
  });
  expect(hasText(root, "Device names can't be longer than 100 characters.")).toBe(true);
  expect(devices.renames).toHaveLength(0);
  expect(hasText(root, "Desk Mac")).toBe(true);
  root.unmount();
});

test("rename shows a disabled saving state and error copy when the write fails", async () => {
  let rejectWrite!: (error: Error) => void;
  const devices = renameDevices({
    onRename: () =>
      new Promise<void>((_resolve, reject) => {
        rejectWrite = reject;
      })
  });

  let root!: ReactTestRenderer;
  await act(async () => {
    root = create(
      <DeviceSessionsPanel sessions={idleSessions} userId="user-1" localDevices={devices.port} />
    );
  });

  act(() => aria(root, `Rename ${DEVICE_LABEL}`)?.props.onClick());
  act(() => {
    aria(root, `Save name for ${DEVICE_LABEL}`)?.props.onClick();
  });

  const saving = aria(root, `Save name for ${DEVICE_LABEL}`);
  expect(saving?.props.disabled).toBe(true);
  expect(saving?.props["aria-busy"]).toBe(true);
  expect(textContent(saving!)).toBe("Saving…");
  expect(aria(root, `Cancel renaming ${DEVICE_LABEL}`)?.props.disabled).toBe(true);

  await act(async () => {
    rejectWrite(new Error("unavailable"));
  });

  expect(hasText(root, "That device name couldn't be saved.")).toBe(true);
  expect(hasText(root, "Desk Mac")).toBe(true);
  expect(root.root.findAllByType("input")).toHaveLength(1);
  expect(aria(root, `Save name for ${DEVICE_LABEL}`)?.props.disabled).toBe(false);
  root.unmount();
});

test("rename works embedded in the Settings devices tab", async () => {
  const devices = renameDevices();

  let root!: ReactTestRenderer;
  await act(async () => {
    root = create(
      <DeviceSessionsPanel
        embedded
        showSessions={false}
        sessions={idleSessions}
        userId="user-1"
        localDevices={devices.port}
      />
    );
  });

  act(() => aria(root, `Rename ${DEVICE_LABEL}`)?.props.onClick());
  act(() => root.root.findByType("input").props.onChange({ target: { value: "Settings Mac" } }));
  await act(async () => {
    aria(root, `Save name for ${DEVICE_LABEL}`)?.props.onClick();
  });

  expect(devices.renames).toEqual([
    { userId: "user-1", deviceId: "local-device-identifier", label: "Settings Mac" }
  ]);
  expect(hasText(root, "Settings Mac")).toBe(true);
  expect(root.root.findAllByType("h3")).toHaveLength(0);
  root.unmount();
});

test("inside Settings the panel is devices-only and names nothing twice", async () => {
  let calls = 0;
  const sessions: DeviceSessionsPort = {
    async list() {
      calls += 1;
      return { kind: "ok", sessions: [CURRENT, OTHER] };
    },
    async revoke() {
      return { kind: "revoked", current: false };
    }
  };

  let root!: ReactTestRenderer;
  await act(async () => {
    root = create(
      <DeviceSessionsPanel
        embedded
        showSessions={false}
        sessions={sessions}
        userId="user-1"
        localDevices={{
          list: async () => ({ kind: "ok", entries: [], localDeviceId: null })
        }}
        onRevokedCurrent={() => {}}
      />
    );
  });

  // The tab's own heading names the group, so the panel draws no h3 of its own
  // and never reads the session list it would have no group to show.
  expect(root.root.findAllByType("h3")).toHaveLength(0);
  expect(calls).toBe(0);
  expect(hasText(root, "This session")).toBe(false);
  expect(hasText(root, "Signed in")).toBe(false);
  // The linked-device table is still the panel's content.
  expect(hasText(root, "Linked to this account")).toBe(true);
  expect(root.root.findAllByType("h1")).toHaveLength(0);
  expect(root.root.findAllByType("h2")).toHaveLength(0);
  root.unmount();
});
