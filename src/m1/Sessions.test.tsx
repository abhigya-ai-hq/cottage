import { describe, expect, test } from "bun:test";
import type { ReactElement } from "react";
import { act, create, type ReactTestInstance, type ReactTestRenderer } from "react-test-renderer";
import type { AuthPort, AuthSession } from "@/ports/auth";
import { createSessionsClient, type SessionsPort } from "@/adapters/better-auth/sessions";
import type { DeviceRemoveResult } from "@/ports/devices";
import { Sessions, type DeviceTablePort } from "./Sessions";
import type { DeviceRegistryPort } from "./deviceRegistry";
import {
  listLocalDeviceTable,
  shortDeviceId,
  type DeviceTableEntry,
  type DeviceTableRead
} from "./device";
import type { DeviceEnforcementPort } from "./deviceEnforcement";
import type { DeviceRemovalPort } from "./deviceRemoval";
import type { DeviceListResult, DeviceSummary } from "@/ports/devices";
import { describeSessionDevice, describeUserAgent, formatSessionDate } from "./sessionsDisplay";

const SESSION: AuthSession = {
  userId: "user-1",
  entitled: true,
  email: "person@example.test"
};
const UNENTITLED_SESSION: AuthSession = {
  userId: "user-1",
  entitled: false,
  email: "person@example.test"
};

const CHROME_MAC_UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const SAFARI_IPHONE_UA =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 17_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.1 Mobile/15E148 Safari/604.1";
const FIREFOX_WINDOWS_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:133.0) Gecko/20100101 Firefox/133.0";

const CURRENT = {
  id: "session-current",
  createdAt: "2026-11-29T09:12:00.000Z",
  updatedAt: "2026-11-29T09:12:00.000Z",
  expiresAt: "2026-12-29T09:12:00.000Z",
  ipAddress: "203.0.113.24",
  userAgent: CHROME_MAC_UA,
  current: true
} as const;

const PHONE = {
  id: "session-phone",
  createdAt: "2026-11-27T18:04:00.000Z",
  updatedAt: "2026-11-28T08:30:00.000Z",
  expiresAt: "2026-12-27T18:04:00.000Z",
  ipAddress: null,
  userAgent: SAFARI_IPHONE_UA,
  current: false
} as const;

const OFFICE = {
  id: "session-office",
  createdAt: "2026-11-20T13:41:00.000Z",
  updatedAt: "2026-11-24T16:08:00.000Z",
  expiresAt: "2026-12-20T13:41:00.000Z",
  ipAddress: "198.51.100.7",
  userAgent: FIREFOX_WINDOWS_UA,
  current: false
} as const;

type FetchCall = { readonly url: string; readonly init: RequestInit };

function fakeAuth(initial: AuthSession | null): {
  readonly port: AuthPort;
  readonly signOutCalls: () => number;
} {
  let current = initial;
  let signOuts = 0;

  return {
    port: {
      getSession: async () => current,
      mintToken: async () => "test-token",
      signIn: async (input) => {
        current = { userId: "user-1", entitled: true, email: input.email };
      },
      signUp: async (input) => {
        current = { userId: "user-1", entitled: true, email: input.email };
        return { sessionCreated: true };
      },
      sendVerificationEmail: async () => {},
      signOut: async () => {
        signOuts += 1;
        current = null;
      }
    },
    signOutCalls: () => signOuts
  };
}

function stubSessions(handler: (url: string, init: RequestInit) => Response | Promise<Response>): {
  readonly port: SessionsPort;
  readonly calls: FetchCall[];
} {
  const calls: FetchCall[] = [];
  const port = createSessionsClient({
    baseUrl: "/api/auth",
    fetch: async (url, init = {}) => {
      calls.push({ url, init });
      return handler(url, init);
    }
  });
  return { port, calls };
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" }
  });
}

async function flush(ms = 25): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, ms));
  });
}

async function renderSessions(
  auth: AuthPort,
  sessions: SessionsPort,
  devices: DeviceRegistryPort = noDevices,
  slowLoadMs?: number,
  enforcement: DeviceEnforcementPort = noEnforcement,
  removal: DeviceRemovalPort = noRemoval,
  deviceCache: DeviceTablePort = noDeviceCache
): Promise<ReactTestRenderer> {
  let root!: ReactTestRenderer;
  await act(async () => {
    root = create(
      <Sessions
        auth={auth}
        sessions={sessions}
        devices={devices}
        deviceCache={deviceCache}
        slowLoadMs={slowLoadMs}
        enforcement={enforcement}
        removal={removal}
      />
    );
  });
  await flush();
  return root;
}

const OWNER_ID = "AQEBAQEBAQEBAQEBAQEBAQ";

const noDevices: DeviceRegistryPort = { list: async () => ({ kind: "ok", devices: [] }) };

const noDeviceCache: DeviceTablePort = {
  list: async () => ({ kind: "ok", entries: [], localDeviceId: null })
};

const noEnforcement: DeviceEnforcementPort = {
  read: async () => ({ enforced: false, revoked: false })
};

const enforced: DeviceEnforcementPort = {
  read: async () => ({ enforced: true, revoked: false })
};

const noRemoval: DeviceRemovalPort = {
  remove: async () => ({ kind: "removed", revokedAt: null, complete: true, pending: [] })
};

/** The server registry, which is the authority for existence and removal. */
function registry(...devices: readonly DeviceSummary[]): DeviceRegistryPort & {
  readonly calls: () => number;
} {
  let calls = 0;
  return {
    calls: () => calls,
    list: async () => {
      calls += 1;
      return { kind: "ok", devices };
    }
  };
}

/** The local cache, which may only label rows the server returned. */
function deviceCache(
  entries: readonly DeviceTableEntry[],
  localDeviceId: string | null = null
): DeviceTablePort & { readonly calls: Array<{ readonly userId: string }> } {
  const calls: Array<{ readonly userId: string }> = [];
  return {
    calls,
    list: async (input) => {
      calls.push(input);
      return { kind: "ok", entries, localDeviceId };
    }
  };
}

const REMOVED_DEVICE: DeviceSummary = {
  deviceId: "mR3vQ2sT7bY1nK8pL5wX0cZ4aH6jF9dG2eS1uV8k",
  ownerId: OWNER_ID,
  createdAt: "2026-11-01T08:00:00.000Z",
  revokedAt: "2026-11-28T10:02:00.000Z"
};

const ACTIVE_DEVICE: DeviceSummary = {
  deviceId: "pK4nV8tY2rW6sD1xF9zC3bH7jM5qL0gA2eU4iO1sT6",
  ownerId: OWNER_ID,
  createdAt: "2026-11-20T08:00:00.000Z",
  revokedAt: null
};

const SERVER_ONLY_DEVICE: DeviceSummary = {
  deviceId: "nS8wT1cV5bN2mK7pL4xZ9aH3jF6dG0eU7iO2rY5tQ1",
  ownerId: OWNER_ID,
  createdAt: "2026-11-30T09:00:00.000Z",
  revokedAt: null
};

const REMOVED_CACHE: DeviceTableEntry = {
  deviceId: REMOVED_DEVICE.deviceId,
  state: "revoked",
  signedAt: REMOVED_DEVICE.createdAt,
  revokedAt: REMOVED_DEVICE.revokedAt,
  local: true
};

const ACTIVE_CACHE: DeviceTableEntry = {
  deviceId: ACTIVE_DEVICE.deviceId,
  state: "active",
  signedAt: ACTIVE_DEVICE.createdAt,
  revokedAt: null,
  label: "Firefox on Windows",
  platform: "windows",
  local: false
};

type FocusNode = {
  readonly label: string;
  focus: () => void;
  contains: (node: unknown) => boolean;
  getAttribute: (name: string) => string | null;
  hasAttribute: (name: string) => boolean;
  querySelectorAll: (selector: string) => readonly FocusNode[];
};

type RowNode = {
  readonly sessionId: string | null;
  readonly deviceId: string | null;
  inert: boolean;
};

const PHONE_REVOKE = "Sign out this device: Safari on iPhone";
const PHONE_CANCEL = "Cancel signing out Safari on iPhone";
const PHONE_CONFIRM = "Confirm sign out on Safari on iPhone";

/**
 * react-test-renderer has no DOM, so the inline confirmation's refs are
 * explicit mocks. `contains` follows real `Node.contains`, including the node
 * itself, because an inverted mock hides the container-focus case entirely.
 * `focus()` records itself as the active element, which is what the trap reads.
 */
function confirmFocusMock(
  focused: string[],
  active: { current: FocusNode | null },
  dialogButtons: readonly string[] = [PHONE_CANCEL, PHONE_CONFIRM]
) {
  const nodes = new Map<string, FocusNode>();
  const rows: RowNode[] = [];

  function nodeFor(label: string): FocusNode {
    const existing = nodes.get(label);
    if (existing) return existing;
    const node: FocusNode = {
      label,
      focus: () => {
        active.current = node;
        focused.push(label);
      },
      contains: (candidate) => candidate === node,
      getAttribute: () => null,
      hasAttribute: () => false,
      querySelectorAll: () => []
    };
    nodes.set(label, node);
    return node;
  }

  const container: FocusNode = {
    label: "confirm",
    focus: () => {
      active.current = container;
      focused.push("confirm");
    },
    contains: (candidate) =>
      candidate === container || dialogButtons.some((label) => candidate === nodeFor(label)),
    getAttribute: () => null,
    hasAttribute: () => false,
    querySelectorAll: (selector) =>
      selector.includes("button") ? dialogButtons.map((label) => nodeFor(label)) : []
  };

  function createNodeMock(element: ReactElement): FocusNode | RowNode | null {
    const props = element.props as Record<string, unknown>;
    if (props.role === "alertdialog") return container;
    if (typeof props["aria-label"] === "string") return nodeFor(props["aria-label"] as string);
    if (element.type === "li") {
      const row: RowNode = {
        sessionId: typeof props["data-session-id"] === "string" ? props["data-session-id"] : null,
        deviceId: typeof props["data-device-id"] === "string" ? props["data-device-id"] : null,
        inert: false
      };
      rows.push(row);
      return row;
    }
    return null;
  }

  return { container, rows, createNodeMock };
}

/** Replaces the missing DOM for the trap's `document.activeElement` lookup. */
function useFakeDocument(active: { current: FocusNode | null }): () => void {
  const globals = globalThis as { document?: unknown };
  const previous = globals.document;
  const fake = {
    title: "",
    get activeElement() {
      return active.current;
    }
  };
  globals.document = fake;
  return () => {
    if (previous === undefined) delete globals.document;
    else globals.document = previous;
  };
}

/**
 * A window that only records listeners. The page restores focus on `pageshow`
 * (a back/forward-cache return); this is how a test delivers that event.
 */
function useFakeWindow(): { dispatch: (type: string) => void; restore: () => void } {
  const globals = globalThis as { window?: unknown };
  const previous = globals.window;
  const listeners = new Map<string, Array<() => void>>();

  globals.window = {
    location: { href: "http://localhost/sessions", pathname: "/sessions", search: "", hash: "" },
    history: { state: null, replaceState: () => {} },
    addEventListener: (type: string, listener: () => void) => {
      const list = listeners.get(type) ?? [];
      list.push(listener);
      listeners.set(type, list);
    },
    removeEventListener: (type: string, listener: () => void) => {
      const list = listeners.get(type) ?? [];
      listeners.set(
        type,
        list.filter((entry) => entry !== listener)
      );
    }
  };

  return {
    dispatch: (type) => {
      for (const listener of listeners.get(type) ?? []) listener();
    },
    restore: () => {
      if (previous === undefined) delete globals.window;
      else globals.window = previous;
    }
  };
}

function testId(root: ReactTestRenderer, id: string) {
  return root.root.findAllByProps({ "data-testid": id })[0];
}

function row(root: ReactTestRenderer, id: string) {
  return root.root
    .findAllByProps({ "data-testid": "sessions-row" })
    .find((node) => node.props["data-session-id"] === id);
}

function deviceIcon(node: ReactTestInstance): string | null {
  const icons = node.findAll((child) => typeof child.props["data-device-icon"] === "string");
  return icons.length > 0 ? (icons[0]!.props["data-device-icon"] as string) : null;
}

function visibleText(node: ReactTestInstance | string): string {
  if (typeof node === "string") return node;
  return node.children
    .map((child) => (typeof child === "string" ? child : visibleText(child)))
    .join(" ");
}

function renderedText(root: ReactTestRenderer): string {
  return visibleText(root.root);
}

async function clickAria(
  scope: ReactTestRenderer | ReactTestInstance,
  label: string
): Promise<void> {
  const instance = "root" in scope ? scope.root : scope;
  const buttons = instance.findAllByType("button");
  const button = buttons.find((node) => node.props["aria-label"] === label);
  expect(button).toBeDefined();
  await act(async () => {
    button?.props.onClick();
  });
  await flush();
}

/** A button identified by its visible label, for actions with no `aria-label`. */
async function clickText(root: ReactTestRenderer, label: string): Promise<void> {
  const button = root.root
    .findAllByType("button")
    .find((node) => visibleText(node).trim() === label);
  expect(button).toBeDefined();
  await act(async () => {
    button?.props.onClick();
  });
  await flush();
}

describe("describeUserAgent", () => {
  test("derives a readable label and never leaks the raw user agent", () => {
    expect(describeUserAgent(CHROME_MAC_UA)).toBe("Chrome on macOS");
    expect(describeUserAgent(SAFARI_IPHONE_UA)).toBe("Safari on iPhone");
    expect(describeUserAgent(FIREFOX_WINDOWS_UA)).toBe("Firefox on Windows");
    expect(
      describeUserAgent(
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0"
      )
    ).toBe("Edge on Windows");
    expect(describeUserAgent("curl/8.0.1")).toBe("Unknown device");
    expect(describeUserAgent(null)).toBe("Unknown device");
  });

  test("a Cottage/<version> User-Agent token names the native app", () => {
    expect(
      describeUserAgent(
        "Cottage/0.1.0 (Linux; Android 14) Mozilla/5.0 (Linux; Android 14) Chrome/131.0.0.0 Mobile Safari/537.36"
      )
    ).toBe("Cottage on Android");
    expect(describeUserAgent("Cottage/0.1.0 (Macintosh; Mac OS X)")).toBe("Cottage on macOS");
  });

  test("the current native session shows the app label, others keep UA parsing", () => {
    const chromeAndroid =
      "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36";
    expect(describeSessionDevice({ current: true, userAgent: chromeAndroid }, "android")).toBe(
      "Cottage on Android"
    );
    expect(describeSessionDevice({ current: false, userAgent: chromeAndroid }, "android")).toBe(
      "Chrome on Android"
    );
    expect(describeSessionDevice({ current: true, userAgent: chromeAndroid }, "web")).toBe(
      "Chrome on Android"
    );
  });
});

describe("Sessions", () => {
  test("shows the auth gate while signed out and never fetches", async () => {
    const { port, calls } = stubSessions(() => json({ sessions: [] }));

    const root = await renderSessions(fakeAuth(null).port, port);

    expect(testId(root, "m1-auth-state-signed-out")).toBeDefined();
    expect(testId(root, "sessions-card")).toBeUndefined();
    expect(calls).toHaveLength(0);
    root.unmount();
  });

  test("lists safe fields, marks the current device, and drops tokens", async () => {
    const { port, calls } = stubSessions(() =>
      json({ sessions: [{ ...CURRENT, token: "secret-session-token" }, PHONE] })
    );

    const root = await renderSessions(fakeAuth(SESSION).port, port);
    const rendered = renderedText(root);

    expect(testId(root, "sessions-card")).toBeDefined();
    expect(rendered).toContain("Chrome on macOS");
    expect(rendered).toContain("Safari on iPhone");
    expect(testId(root, "sessions-current")).toBeDefined();
    expect(rendered).toContain("This device");
    expect(rendered).toContain("203.0.113.24");
    expect(rendered).toContain("Unknown location");
    expect(rendered).toContain("Signed in");
    expect(rendered).toContain("Expires");
    // Metadata is two lines: the IP, then the date pair. No dot-string meta.
    expect(testId(root, "sessions-ip")).toBeDefined();
    expect(visibleText(testId(root, "sessions-meta"))).toContain("Signed in");
    expect(visibleText(testId(root, "sessions-meta"))).toContain("Expires");
    expect(rendered).not.toContain("·");
    expect(rendered).not.toContain("Mozilla/5.0");
    expect(rendered).not.toContain("AppleWebKit");
    expect(rendered).not.toContain("secret-session-token");

    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe("/api/auth/sessions");
    expect(calls[0]?.init.method).toBe("GET");
    expect(calls[0]?.init.credentials).toBe("include");
    expect(calls[0]?.init.cache).toBe("no-store");
    root.unmount();
  });

  test("revokes another session with its id and refetches the list", async () => {
    let active = [CURRENT, PHONE];
    let revokedId = "";
    const { port, calls } = stubSessions((url, init) => {
      if (url === "/api/auth/sessions") return json({ sessions: active });
      if (url === "/api/auth/sessions/revoke") {
        const body = JSON.parse(String(init.body)) as { readonly sessionId: string };
        revokedId = body.sessionId;
        active = active.filter((session) => session.id !== body.sessionId);
        return json({ status: true });
      }
      return new Response(null, { status: 500 });
    });

    const root = await renderSessions(fakeAuth(SESSION).port, port);

    await clickAria(row(root, PHONE.id)!, "Sign out this device: Safari on iPhone");
    await clickAria(row(root, PHONE.id)!, "Confirm sign out on Safari on iPhone");

    expect(revokedId).toBe(PHONE.id);
    expect(row(root, PHONE.id)).toBeUndefined();
    expect(row(root, CURRENT.id)).toBeDefined();

    const post = calls.find((call) => call.url === "/api/auth/sessions/revoke");
    expect(post).toBeDefined();
    expect(post?.init.method).toBe("POST");
    expect(post?.init.credentials).toBe("include");
    expect(post?.init.cache).toBe("no-store");
    expect(JSON.parse(String(post?.init.body))).toEqual({ sessionId: PHONE.id });

    const listCalls = calls.filter((call) => call.url === "/api/auth/sessions");
    expect(listCalls).toHaveLength(2);
    root.unmount();
  });

  test("signs out locally after revoking the current session", async () => {
    let revokedId = "";
    const { port } = stubSessions((url, init) => {
      if (url === "/api/auth/sessions") return json({ sessions: [CURRENT] });
      if (url === "/api/auth/sessions/revoke") {
        revokedId = (JSON.parse(String(init.body)) as { readonly sessionId: string }).sessionId;
        return json({ status: true, current: true });
      }
      return new Response(null, { status: 500 });
    });
    const auth = fakeAuth(SESSION);

    const root = await renderSessions(auth.port, port);

    await clickAria(row(root, CURRENT.id)!, "Sign out this device: Chrome on macOS");
    await clickAria(row(root, CURRENT.id)!, "Confirm sign out on Chrome on macOS");

    expect(revokedId).toBe(CURRENT.id);
    expect(auth.signOutCalls()).toBe(1);
    expect(testId(root, "m1-auth-state-signed-out")).toBeDefined();
    expect(testId(root, "sessions-card")).toBeUndefined();
    root.unmount();
  });

  test("maps 401, 403, 429, 5xx, and network failures to fixed copy", async () => {
    const cases: ReadonlyArray<{
      readonly name: string;
      readonly respond: () => Response;
      readonly testId: string;
      readonly copy: string;
    }> = [
      {
        name: "401",
        respond: () => new Response(null, { status: 401 }),
        testId: "m1-auth-state-signed-out",
        copy: "Your session expired. Sign in again."
      },
      {
        name: "403",
        respond: () => new Response("invalid_origin", { status: 403 }),
        testId: "sessions-error",
        copy: "This request was blocked."
      },
      {
        name: "429",
        respond: () => new Response("rate limited", { status: 429 }),
        testId: "sessions-error",
        copy: "Too many requests."
      },
      {
        name: "5xx",
        respond: () => new Response("internal database exploded", { status: 500 }),
        testId: "sessions-error",
        copy: "The session service is unavailable."
      },
      {
        name: "network",
        respond: () => {
          throw new TypeError("offline");
        },
        testId: "sessions-error",
        copy: "Could not reach the session service."
      }
    ];

    for (const entry of cases) {
      const { port } = stubSessions(entry.respond);
      const root = await renderSessions(fakeAuth(SESSION).port, port);
      const rendered = renderedText(root);

      expect(testId(root, entry.testId)).toBeDefined();
      expect(rendered).toContain(entry.copy);
      expect(rendered).not.toContain("invalid_origin");
      expect(rendered).not.toContain("internal database exploded");
      expect(rendered).not.toContain("rate limited");
      root.unmount();
    }
  });

  test("retries a failed list and shows the rows", async () => {
    let attempt = 0;
    const { port, calls } = stubSessions(() => {
      attempt += 1;
      return attempt === 1 ? new Response(null, { status: 429 }) : json({ sessions: [CURRENT] });
    });

    const root = await renderSessions(fakeAuth(SESSION).port, port);

    expect(testId(root, "sessions-error")).toBeDefined();
    expect(row(root, CURRENT.id)).toBeUndefined();

    await clickAria(root, "Retry");

    expect(testId(root, "sessions-error")).toBeUndefined();
    expect(row(root, CURRENT.id)).toBeDefined();
    expect(calls.filter((call) => call.url === "/api/auth/sessions")).toHaveLength(2);
    root.unmount();
  });

  test("keeps the row and shows fixed copy when a revoke fails", async () => {
    const { port } = stubSessions((url) => {
      if (url === "/api/auth/sessions") return json({ sessions: [PHONE] });
      return new Response("backend revoke failure", { status: 429 });
    });

    const root = await renderSessions(fakeAuth(SESSION).port, port);

    await clickAria(row(root, PHONE.id)!, "Sign out this device: Safari on iPhone");
    await clickAria(row(root, PHONE.id)!, "Confirm sign out on Safari on iPhone");

    const rendered = renderedText(root);
    expect(row(root, PHONE.id)).toBeDefined();
    expect(rendered).toContain("Too many requests.");
    expect(rendered).not.toContain("backend revoke failure");
    root.unmount();
  });

  test("shows the empty state with a way back to chat", async () => {
    const { port } = stubSessions(() => json({ sessions: [] }));

    const root = await renderSessions(fakeAuth(SESSION).port, port);

    expect(testId(root, "sessions-empty")).toBeDefined();
    expect(renderedText(root)).toContain("No active sessions.");

    const back = root.root.findAllByType("a").find((node) => visibleText(node).includes("Back"));
    expect(back?.props.href).toBe("/");
    root.unmount();
  });

  test("reads the device list from the registry and merges cached labels", async () => {
    const { port } = stubSessions(() => json({ sessions: [CURRENT] }));
    const devices = registry(REMOVED_DEVICE, ACTIVE_DEVICE);
    const cache = deviceCache([REMOVED_CACHE, ACTIVE_CACHE], REMOVED_DEVICE.deviceId);

    const root = await renderSessions(
      fakeAuth(SESSION).port,
      port,
      devices,
      undefined,
      noEnforcement,
      noRemoval,
      cache
    );
    const rendered = renderedText(root);

    expect(devices.calls()).toBe(1);
    expect(cache.calls).toEqual([{ userId: "user-1" }]);

    const active = root.root
      .findAllByProps({ "data-testid": "sessions-active-device" })
      .filter((node) => node.type === "li");
    expect(active).toHaveLength(1);
    expect(active[0]?.props["data-device-id"]).toBe(ACTIVE_DEVICE.deviceId);
    expect(visibleText(active[0]!)).toContain("Firefox on Windows");
    expect(deviceIcon(active[0]!)).toBe("laptop");
    // No activity line: the registry contract has no activity field, and a
    // cached row's write time is not evidence a device is online.
    expect(visibleText(active[0]!)).not.toContain("Last seen");

    const removed = root.root
      .findAllByProps({ "data-testid": "sessions-removed-device" })
      .filter((node) => node.type === "li");
    expect(removed).toHaveLength(1);
    expect(removed[0]?.props["data-device-id"]).toBe(REMOVED_DEVICE.deviceId);
    expect(removed[0]?.props["data-state"]).toBe("revoked");
    expect(deviceIcon(removed[0]!)).toBe("unknown");
    expect(visibleText(testId(root, "sessions-removed-device-state"))).toBe("Removed");
    expect(visibleText(testId(root, "sessions-removed-device-id"))).toBe("mR3vQ2sT…uV8k");
    const meta = visibleText(testId(root, "sessions-removed-device-meta"));
    expect(meta).toContain("Removal recorded");
    expect(meta).toContain(formatSessionDate(REMOVED_DEVICE.revokedAt));

    // The registry is the scope, not what this browser happens to have synced.
    expect(rendered).toContain(
      "This list comes from your account's device list, so a removal made on another device appears here too."
    );
    // The row the user is holding is marked, and the section never implies the
    // client blocked the device or that the DELETE left it signed in.
    expect(rendered).toContain("This device");
    expect(rendered).toContain("made on another device appears here too.");
    expect(rendered).toContain("signs it out and lists it as removed");
    expect(rendered).toContain("It keeps the threads it already downloaded");
    expect(rendered).toContain("can still work until you delete Cottage's data on that device");
    expect(rendered).not.toContain("does not sign the device out");
    expect(rendered).toContain("can still work until you delete Cottage's data on that device.");
    // Active device records belong to the workspace, not this page.
    expect(rendered).not.toContain("still-active-device");
    root.unmount();
  });

  test("a server-only device appears and can be removed", async () => {
    const { port } = stubSessions(() => json({ sessions: [CURRENT] }));
    const devices = registry(SERVER_ONLY_DEVICE);
    const removals: Array<{ readonly userId: string; readonly deviceId: string }> = [];
    const removal: DeviceRemovalPort = {
      remove: async (input) => {
        removals.push(input);
        return {
          kind: "removed",
          revokedAt: "2026-11-30T10:02:00.000Z",
          complete: true,
          pending: []
        };
      }
    };
    const ending = SERVER_ONLY_DEVICE.deviceId.slice(-4);

    const root = await renderSessions(
      fakeAuth(SESSION).port,
      port,
      devices,
      undefined,
      noEnforcement,
      removal
    );

    // No synced row exists for this install; the registry still lists it.
    expect(testId(root, "sessions-active-device")).toBeDefined();
    expect(renderedText(root)).toContain("Unnamed device");
    // The name fallback and the mono id line are different strings, so the id
    // is not printed twice.
    const activeText = visibleText(testId(root, "sessions-active-device"));
    expect(activeText.split(shortDeviceId(SERVER_ONLY_DEVICE.deviceId))).toHaveLength(2);

    await clickAria(root, `Remove device ending ${ending}`);
    await clickAria(root, `Confirm removing device ending ${ending}`);

    expect(removals).toEqual([{ userId: "user-1", deviceId: SERVER_ONLY_DEVICE.deviceId }]);
    expect(visibleText(testId(root, "sessions-device-notice"))).toContain("Device removed.");
    root.unmount();
  });

  test("a browser without the account secret still lists and removes a lost device", async () => {
    const { port } = stubSessions(() => json({ sessions: [CURRENT] }));
    const devices = registry(SERVER_ONLY_DEVICE);
    const cache: DeviceTablePort = {
      list: async () => ({ kind: "unavailable", localDeviceId: null })
    };
    const removals: string[] = [];
    const removal: DeviceRemovalPort = {
      remove: async ({ deviceId }) => {
        removals.push(deviceId);
        return { kind: "removed", revokedAt: null, complete: true, pending: [] };
      }
    };
    const ending = SERVER_ONLY_DEVICE.deviceId.slice(-4);

    const root = await renderSessions(
      fakeAuth(SESSION).port,
      port,
      devices,
      undefined,
      noEnforcement,
      removal,
      cache
    );

    expect(testId(root, "sessions-active-device")).toBeDefined();
    expect(renderedText(root)).toContain(shortDeviceId(SERVER_ONLY_DEVICE.deviceId));
    expect(renderedText(root)).toContain("Device names are unavailable in this browser.");

    await clickAria(root, `Remove device ending ${ending}`);
    await clickAria(root, `Confirm removing device ending ${ending}`);

    expect(removals).toEqual([SERVER_ONLY_DEVICE.deviceId]);
    root.unmount();
  });

  test("removed device rows use the cached platform for their icon", async () => {
    const { port } = stubSessions(() => json({ sessions: [CURRENT] }));
    const devices = registry(REMOVED_DEVICE);
    const cache = deviceCache([{ ...REMOVED_CACHE, platform: "android" }], REMOVED_DEVICE.deviceId);

    const root = await renderSessions(
      fakeAuth(SESSION).port,
      port,
      devices,
      undefined,
      noEnforcement,
      noRemoval,
      cache
    );

    const removed = root.root
      .findAllByProps({ "data-testid": "sessions-removed-device" })
      .filter((node) => node.type === "li");
    expect(removed).toHaveLength(1);
    expect(deviceIcon(removed[0]!)).toBe("phone");
    root.unmount();
  });

  test("a stale local cache cannot hide a removal made elsewhere", async () => {
    const { port } = stubSessions(() => json({ sessions: [CURRENT] }));
    // The cache still believes the device is active; the registry says removed.
    const devices = registry(REMOVED_DEVICE);
    const cache = deviceCache(
      [{ ...REMOVED_CACHE, state: "active", revokedAt: null, local: false }],
      null
    );

    const root = await renderSessions(
      fakeAuth(SESSION).port,
      port,
      devices,
      undefined,
      noEnforcement,
      noRemoval,
      cache
    );

    expect(root.root.findAllByProps({ "data-testid": "sessions-active-device" })).toHaveLength(0);
    const removed = root.root
      .findAllByProps({ "data-testid": "sessions-removed-device" })
      .filter((node) => node.type === "li");
    expect(removed).toHaveLength(1);
    expect(removed[0]?.props["data-device-id"]).toBe(REMOVED_DEVICE.deviceId);
    root.unmount();
  });

  test("a stale cache cannot mark a live registry row removed", async () => {
    const { port } = stubSessions(() => json({ sessions: [CURRENT] }));
    const devices = registry(ACTIVE_DEVICE);
    const cache = deviceCache([
      {
        ...ACTIVE_CACHE,
        state: "revoked",
        revokedAt: "2026-11-27T09:00:00.000Z"
      }
    ]);

    const root = await renderSessions(
      fakeAuth(SESSION).port,
      port,
      devices,
      undefined,
      noEnforcement,
      noRemoval,
      cache
    );

    const active = root.root
      .findAllByProps({ "data-testid": "sessions-active-device" })
      .filter((node) => node.type === "li");
    expect(active).toHaveLength(1);
    expect(
      root.root
        .findAllByProps({ "data-testid": "sessions-removed-device" })
        .filter((node) => node.type === "li")
    ).toHaveLength(0);
    root.unmount();
  });

  test("cache-only rows are ignored: they are not the account's device list", async () => {
    const { port } = stubSessions(() => json({ sessions: [CURRENT] }));
    const devices = registry();
    const cache = deviceCache([
      { ...ACTIVE_CACHE, deviceId: "cache-only-device" },
      {
        deviceId: "tampered-device",
        state: "unverified",
        signedAt: null,
        revokedAt: "2026-11-27T09:00:00.000Z",
        local: false
      }
    ]);

    const root = await renderSessions(
      fakeAuth(SESSION).port,
      port,
      devices,
      undefined,
      noEnforcement,
      noRemoval,
      cache
    );

    expect(testId(root, "sessions-devices-empty")).toBeDefined();
    expect(root.root.findAllByProps({ "data-testid": "sessions-active-device" })).toHaveLength(0);
    expect(root.root.findAllByProps({ "data-testid": "sessions-removed-device" })).toHaveLength(0);
    root.unmount();
  });

  test("the cache-unavailable banner waits for the cache to resolve", async () => {
    const { port } = stubSessions(() => json({ sessions: [CURRENT] }));
    const devices = registry(ACTIVE_DEVICE);
    let resolveCache!: (value: DeviceTableRead) => void;
    const cache: DeviceTablePort = {
      list: () =>
        new Promise((resolve) => {
          resolveCache = resolve;
        })
    };

    const root = await renderSessions(
      fakeAuth(SESSION).port,
      port,
      devices,
      undefined,
      noEnforcement,
      noRemoval,
      cache
    );

    // The registry answers first; the cache is still opening. A healthy load
    // must not flash a failure banner while `entries` is merely null.
    expect(testId(root, "sessions-devices-cache-unavailable")).toBeUndefined();
    expect(testId(root, "sessions-active-device")).toBeDefined();

    await act(async () => {
      resolveCache({ kind: "unavailable", localDeviceId: null });
    });
    await flush();

    const banner = testId(root, "sessions-devices-cache-unavailable");
    expect(banner).toBeDefined();
    expect(visibleText(banner)).toContain("Device names are unavailable in this browser.");
    root.unmount();
  });

  test("shows a loading status while the registry list is opening", async () => {
    const { port } = stubSessions(() => json({ sessions: [CURRENT] }));
    const devices: DeviceRegistryPort = { list: () => new Promise(() => {}) };

    const root = await renderSessions(fakeAuth(SESSION).port, port, devices);

    const status = testId(root, "sessions-devices-loading");
    expect(status).toBeDefined();
    expect(status.props.role).toBe("status");
    expect(visibleText(status)).toBe("Loading devices…");
    root.unmount();
  });

  test("a server failure is an error with retry, never an empty local list", async () => {
    const { port } = stubSessions(() => json({ sessions: [CURRENT] }));
    let calls = 0;
    const devices: DeviceRegistryPort = {
      list: async () => {
        calls += 1;
        return calls === 1 ? { kind: "network" } : { kind: "ok", devices: [ACTIVE_DEVICE] };
      }
    };
    // A populated cache must not stand in for the account while the server is
    // unreachable.
    const cache = deviceCache([ACTIVE_CACHE], ACTIVE_DEVICE.deviceId);

    const root = await renderSessions(
      fakeAuth(SESSION).port,
      port,
      devices,
      undefined,
      noEnforcement,
      noRemoval,
      cache
    );

    const error = testId(root, "sessions-devices-error");
    expect(error).toBeDefined();
    expect(error.props.role).toBe("alert");
    expect(visibleText(error)).toContain("The device list could not be loaded.");
    expect(visibleText(error)).toContain("Could not reach the device service.");
    expect(renderedText(root)).not.toContain("Firefox on Windows");
    expect(root.root.findAllByProps({ "data-testid": "sessions-active-device" })).toHaveLength(0);

    await clickAria(root, "Retry loading devices");

    expect(calls).toBe(2);
    expect(testId(root, "sessions-devices-error")).toBeUndefined();
    expect(testId(root, "sessions-active-device")).toBeDefined();
    root.unmount();
  });

  test("the current device is marked and cannot remove itself", async () => {
    const { port } = stubSessions(() => json({ sessions: [CURRENT] }));
    const devices = registry(ACTIVE_DEVICE);
    const cache = deviceCache([ACTIVE_CACHE], ACTIVE_DEVICE.deviceId);
    const ending = ACTIVE_DEVICE.deviceId.slice(-4);

    const root = await renderSessions(
      fakeAuth(SESSION).port,
      port,
      devices,
      undefined,
      noEnforcement,
      noRemoval,
      cache
    );

    expect(renderedText(root)).toContain("This device");
    expect(
      root.root
        .findAllByType("button")
        .some((node) => node.props["aria-label"] === `Remove device ending ${ending}`)
    ).toBe(false);
    root.unmount();
  });

  test("a server current-device refusal is named instead of removed", async () => {
    const { port } = stubSessions(() => json({ sessions: [CURRENT] }));
    const devices = registry(ACTIVE_DEVICE);
    // The client has no local id (for example, the key was cleared), so the
    // server is the one that refuses.
    const removal: DeviceRemovalPort = { remove: async () => ({ kind: "current-device" }) };
    const ending = ACTIVE_DEVICE.deviceId.slice(-4);

    const root = await renderSessions(
      fakeAuth(SESSION).port,
      port,
      devices,
      undefined,
      noEnforcement,
      removal
    );

    await clickAria(root, `Remove device ending ${ending}`);
    await clickAria(root, `Confirm removing device ending ${ending}`);

    expect(visibleText(testId(root, "sessions-device-error"))).toContain(
      "That is the device you are using. Sign out instead."
    );
    const active = root.root
      .findAllByProps({ "data-testid": "sessions-active-device" })
      .filter((node) => node.type === "li");
    expect(active).toHaveLength(1);
    // The refusal is the only proof this row is the current device when the
    // stored key is missing. Remember it for the session: mark the row and
    // stop offering Remove.
    expect(visibleText(active[0]!)).toContain("This device");
    expect(
      root.root
        .findAllByType("button")
        .some((node) => node.props["aria-label"] === `Remove device ending ${ending}`)
    ).toBe(false);
    root.unmount();
  });

  test("the remove confirmation traps Tab, inerts the other rows, and closes on Escape", async () => {
    const { port } = stubSessions(() => json({ sessions: [CURRENT] }));
    // Both rows are active and neither is local, so each offers Remove.
    const devices = registry(ACTIVE_DEVICE, SERVER_ONLY_DEVICE);
    const ending = ACTIVE_DEVICE.deviceId.slice(-4);
    const cancel = `Cancel removing device ending ${ending}`;
    const confirm = `Confirm removing device ending ${ending}`;
    const active: { current: FocusNode | null } = { current: null };
    const focused: string[] = [];
    const mock = confirmFocusMock(focused, active, [cancel, confirm]);
    const restoreDocument = useFakeDocument(active);
    let root!: ReactTestRenderer;
    let mounted = false;

    try {
      await act(async () => {
        root = create(
          <Sessions
            auth={fakeAuth(SESSION).port}
            sessions={port}
            devices={devices}
            deviceCache={noDeviceCache}
          />,
          { createNodeMock: mock.createNodeMock }
        );
      });
      mounted = true;
      await flush();

      await clickAria(root, `Remove device ending ${ending}`);
      expect(active.current?.label).toBe(cancel);

      const dialog = root.root.findByProps({ role: "alertdialog" });
      expect(dialog.props["aria-modal"]).toBe("true");
      expect(dialog.props.tabIndex).toBe(-1);

      const keyDown = dialog.props.onKeyDown as (event: {
        key: string;
        shiftKey: boolean;
        preventDefault: () => void;
        stopPropagation: () => void;
      }) => void;
      const event = (key: string) => ({
        key,
        shiftKey: false,
        preventDefault: () => {},
        stopPropagation: () => {}
      });

      act(() => keyDown(event("Tab")));
      expect(active.current?.label).toBe(confirm);
      act(() => keyDown(event("Tab")));
      expect(active.current?.label).toBe(cancel);

      // aria-modal is honest: the row behind the confirmation is inert.
      expect(mock.rows.find((entry) => entry.deviceId === SERVER_ONLY_DEVICE.deviceId)?.inert).toBe(
        true
      );

      act(() => keyDown(event("Escape")));
      await flush();
      expect(root.root.findAllByProps({ role: "alertdialog" })).toHaveLength(0);
      expect(active.current?.label).toBe(`Remove device ending ${ending}`);
    } finally {
      if (mounted) act(() => root.unmount());
      restoreDocument();
    }
  });

  test("a browser without the account secret reports unavailable, not zero removals", async () => {
    const result = await listLocalDeviceTable("user-1", {
      loadAccountSecret: async () => null,
      loadDeviceKey: async () => {
        throw new Error("must not read the device key without a secret");
      },
      readTable: async () => {
        throw new Error("must not read the table without a secret");
      }
    });

    expect(result).toEqual({ kind: "unavailable", localDeviceId: null });
  });

  test("the install id is read without the account secret", async () => {
    let readTable = false;
    const result = await listLocalDeviceTable("user-1", {
      loadAccountSecret: async () => null,
      loadDeviceKey: async () => null,
      loadDeviceIdentity: async () => ACTIVE_DEVICE.deviceId,
      readTable: async () => {
        readTable = true;
        return [];
      }
    });

    expect(result).toEqual({
      kind: "unavailable",
      localDeviceId: ACTIVE_DEVICE.deviceId
    });
    expect(readTable).toBe(false);
  });

  test("the local device key marks the row for this install", async () => {
    const accountSecret = new Uint8Array(32).fill(7);
    let seen: string | null | undefined;
    const result = await listLocalDeviceTable("user-1", {
      loadAccountSecret: async () => accountSecret,
      loadDeviceKey: async (input) => {
        expect(input.userId).toBe("user-1");
        expect(input.accountSecret).toBe(accountSecret);
        return { deviceId: REMOVED_DEVICE.deviceId };
      },
      readTable: async (input) => {
        seen = input.localDeviceId;
        return [REMOVED_CACHE];
      }
    });

    expect(seen).toBe(REMOVED_DEVICE.deviceId);
    expect(result).toEqual({
      kind: "ok",
      entries: [REMOVED_CACHE],
      localDeviceId: REMOVED_DEVICE.deviceId
    });
  });

  test("a corrupt or missing local key leaves the rows unmarked", async () => {
    const accountSecret = new Uint8Array(32).fill(7);
    const seen: Array<string | null> = [];
    const read = async (input: {
      readonly userId: string;
      readonly accountSecret: Uint8Array;
      readonly localDeviceId: string | null;
    }) => {
      seen.push(input.localDeviceId);
      return [{ ...ACTIVE_CACHE, local: false }];
    };

    for (const loadDeviceKey of [
      async () => null,
      async () => {
        throw new Error("corrupt");
      }
    ]) {
      await listLocalDeviceTable("user-1", {
        loadAccountSecret: async () => accountSecret,
        loadDeviceKey,
        readTable: read
      });
    }

    expect(seen).toEqual([null, null]);
  });

  test("a table read that throws is unavailable", async () => {
    const result = await listLocalDeviceTable("user-1", {
      loadAccountSecret: async () => new Uint8Array(32),
      loadDeviceKey: async () => null,
      readTable: async () => {
        throw new Error("evolu unavailable");
      }
    });

    expect(result).toEqual({ kind: "unavailable", localDeviceId: null });
  });

  test("never asks for device records while signed out", async () => {
    const { port } = stubSessions(() => json({ sessions: [] }));
    const devices = registry(REMOVED_DEVICE);
    const cache = deviceCache([REMOVED_CACHE]);

    const root = await renderSessions(
      fakeAuth(null).port,
      port,
      devices,
      undefined,
      noEnforcement,
      noRemoval,
      cache
    );

    expect(testId(root, "m1-auth-state-signed-out")).toBeDefined();
    expect(devices.calls()).toBe(0);
    expect(cache.calls).toEqual([]);
    root.unmount();
  });

  test("lets an unentitled account manage sessions", async () => {
    const { port } = stubSessions(() => json({ sessions: [CURRENT] }));

    const root = await renderSessions(fakeAuth(UNENTITLED_SESSION).port, port);

    expect(testId(root, "sessions-card")).toBeDefined();
    expect(row(root, CURRENT.id)).toBeDefined();
    root.unmount();
  });

  test("session rows show the phone form factor icon for a phone user agent", async () => {
    const { port } = stubSessions(() => json({ sessions: [PHONE] }));

    const root = await renderSessions(fakeAuth(SESSION).port, port);

    expect(deviceIcon(row(root, PHONE.id)!)).toBe("phone");
    root.unmount();
  });

  test("the inline confirm is a modal alertdialog described by its consequence", async () => {
    const { port } = stubSessions(() => json({ sessions: [PHONE] }));
    const root = await renderSessions(fakeAuth(SESSION).port, port);

    await clickAria(row(root, PHONE.id)!, PHONE_REVOKE);

    const dialog = root.root.findByProps({ role: "alertdialog" });
    expect(dialog.props["aria-modal"]).toBe("true");
    expect(dialog.props["aria-label"]).toBe(`${PHONE_REVOKE}?`);
    expect(dialog.props.tabIndex).toBe(-1);
    expect(dialog.props.onKeyDown).toBeFunction();

    const description = root.root.findByProps({ id: dialog.props["aria-describedby"] });
    expect(visibleText(description)).toBe("Sign this device out? It will need to sign in again.");

    root.unmount();
  });

  test("traps Tab inside the inline confirm, including when the container has focus", async () => {
    const { port } = stubSessions(() => json({ sessions: [PHONE] }));
    const active: { current: FocusNode | null } = { current: null };
    const focused: string[] = [];
    const mock = confirmFocusMock(focused, active);
    const restoreDocument = useFakeDocument(active);
    let root!: ReactTestRenderer;
    let mounted = false;

    try {
      await act(async () => {
        root = create(
          <Sessions
            auth={fakeAuth(SESSION).port}
            sessions={port}
            devices={noDevices}
            deviceCache={noDeviceCache}
          />,
          { createNodeMock: mock.createNodeMock }
        );
      });
      mounted = true;
      await flush();

      await clickAria(row(root, PHONE.id)!, PHONE_REVOKE);
      expect(focused.at(-1)).toBe(PHONE_CANCEL);

      const dialog = root.root.findByProps({ role: "alertdialog" });
      const keyDown = dialog.props.onKeyDown as (event: {
        key: string;
        shiftKey: boolean;
        preventDefault: () => void;
        stopPropagation: () => void;
      }) => void;
      const pressed: string[] = [];
      const event = (key: string, shiftKey: boolean) => ({
        key,
        shiftKey,
        preventDefault: () => pressed.push(`prevent:${key}:${shiftKey}`),
        stopPropagation: () => pressed.push(`stop:${key}`)
      });

      // Tab moves inside the region instead of using the browser's next control.
      act(() => keyDown(event("Tab", false)));
      expect(focused.at(-1)).toBe(PHONE_CONFIRM);
      act(() => keyDown(event("Tab", true)));
      expect(focused.at(-1)).toBe(PHONE_CANCEL);

      // Last control wraps to the first, first wraps to the last.
      act(() => keyDown(event("Tab", false)));
      act(() => keyDown(event("Tab", false)));
      expect(focused.at(-1)).toBe(PHONE_CANCEL);
      act(() => keyDown(event("Tab", true)));
      expect(focused.at(-1)).toBe(PHONE_CONFIRM);
      expect(pressed).toContain("prevent:Tab:false");
      expect(pressed).toContain("prevent:Tab:true");

      // A click on the confirmation text focuses the tabIndex={-1} container.
      act(() => mock.container.focus());
      expect(active.current).toBe(mock.container);
      act(() => keyDown(event("Tab", false)));
      expect(focused.at(-1)).toBe(PHONE_CANCEL);
      act(() => mock.container.focus());
      act(() => keyDown(event("Tab", true)));
      expect(focused.at(-1)).toBe(PHONE_CONFIRM);

      // Focus that is genuinely outside also re-enters the region.
      active.current = null;
      act(() => keyDown(event("Tab", false)));
      expect(focused.at(-1)).toBe(PHONE_CANCEL);
    } finally {
      // The title effect restores `document.title` on unmount, so the fake DOM
      // must outlive the flush.
      if (mounted) act(() => root.unmount());
      restoreDocument();
    }
  });

  test("opening another row's confirmation does not pull focus out of it", async () => {
    const { port } = stubSessions(() => json({ sessions: [CURRENT, PHONE] }));
    const active: { current: FocusNode | null } = { current: null };
    const focused: string[] = [];
    const mock = confirmFocusMock(focused, active);
    const restoreDocument = useFakeDocument(active);
    let root!: ReactTestRenderer;
    let mounted = false;

    try {
      await act(async () => {
        root = create(
          <Sessions
            auth={fakeAuth(SESSION).port}
            sessions={port}
            devices={noDevices}
            deviceCache={noDeviceCache}
          />,
          { createNodeMock: mock.createNodeMock }
        );
      });
      mounted = true;
      await flush();

      const currentRevoke = "Sign out this device: Chrome on macOS";
      const currentCancel = "Cancel signing out Chrome on macOS";

      // Open the phone row, then open the other row while it is still open.
      await clickAria(row(root, PHONE.id)!, PHONE_REVOKE);
      expect(active.current?.label).toBe(PHONE_CANCEL);

      await clickAria(row(root, CURRENT.id)!, currentRevoke);
      expect(active.current?.label).toBe(currentCancel);
      expect(focused.at(-1)).toBe(currentCancel);
      // The row that just closed must not reclaim focus from the new dialog.
      expect(focused).not.toContain(PHONE_REVOKE);

      // While a confirmation is open the background rows are inert.
      expect(mock.rows.find((entry) => entry.sessionId === PHONE.id)?.inert).toBe(true);
      expect(mock.rows.find((entry) => entry.sessionId === CURRENT.id)?.inert).toBe(false);
    } finally {
      if (mounted) act(() => root.unmount());
      restoreDocument();
    }
  });

  test("Cancel closes the confirmation and returns focus to its trigger", async () => {
    const { port } = stubSessions(() => json({ sessions: [PHONE] }));
    const active: { current: FocusNode | null } = { current: null };
    const focused: string[] = [];
    const mock = confirmFocusMock(focused, active);
    const restoreDocument = useFakeDocument(active);
    let root!: ReactTestRenderer;
    let mounted = false;

    try {
      await act(async () => {
        root = create(
          <Sessions
            auth={fakeAuth(SESSION).port}
            sessions={port}
            devices={noDevices}
            deviceCache={noDeviceCache}
          />,
          { createNodeMock: mock.createNodeMock }
        );
      });
      mounted = true;
      await flush();

      await clickAria(row(root, PHONE.id)!, PHONE_REVOKE);
      await clickAria(row(root, PHONE.id)!, PHONE_CANCEL);

      expect(root.root.findAllByProps({ role: "alertdialog" })).toHaveLength(0);
      expect(active.current?.label).toBe(PHONE_REVOKE);
    } finally {
      if (mounted) act(() => root.unmount());
      restoreDocument();
    }
  });

  test("Escape cancels the inline confirm, returns focus, and never revokes", async () => {
    const { port, calls } = stubSessions(() => json({ sessions: [PHONE] }));
    const active: { current: FocusNode | null } = { current: null };
    const focused: string[] = [];
    const mock = confirmFocusMock(focused, active);
    const restoreDocument = useFakeDocument(active);
    let root!: ReactTestRenderer;
    let mounted = false;

    try {
      await act(async () => {
        root = create(<Sessions auth={fakeAuth(SESSION).port} sessions={port} />, {
          createNodeMock: mock.createNodeMock
        });
      });
      mounted = true;
      await flush();

      await clickAria(row(root, PHONE.id)!, PHONE_REVOKE);
      expect(focused.at(-1)).toBe(PHONE_CANCEL);

      const dialog = root.root.findByProps({ role: "alertdialog" });
      let stopped = 0;
      let prevented = 0;
      act(() =>
        dialog.props.onKeyDown({
          key: "Escape",
          shiftKey: false,
          preventDefault: () => (prevented += 1),
          stopPropagation: () => (stopped += 1)
        })
      );
      await flush();

      // The key is consumed, the dialog is gone, and focus is back on Revoke.
      expect(prevented).toBe(1);
      expect(stopped).toBe(1);
      expect(root.root.findAllByProps({ role: "alertdialog" })).toHaveLength(0);
      expect(active.current?.label).toBe(PHONE_REVOKE);
      expect(row(root, PHONE.id)).toBeDefined();
      // Cancelling is not a revoke.
      expect(calls.filter((call) => call.url === "/api/auth/sessions/revoke")).toHaveLength(0);
    } finally {
      if (mounted) act(() => root.unmount());
      restoreDocument();
    }
  });

  test("moves focus into the list after removing another session", async () => {
    let active = [CURRENT, PHONE];
    const { port } = stubSessions((url, init) => {
      if (url === "/api/auth/sessions") return json({ sessions: active });
      const body = JSON.parse(String(init.body)) as { readonly sessionId: string };
      active = active.filter((session) => session.id !== body.sessionId);
      return json({ status: true });
    });
    const focused: string[] = [];
    const activeNode: { current: FocusNode | null } = { current: null };
    const mock = confirmFocusMock(focused, activeNode);
    const restoreDocument = useFakeDocument(activeNode);
    let root!: ReactTestRenderer;
    let mounted = false;

    try {
      await act(async () => {
        root = create(<Sessions auth={fakeAuth(SESSION).port} sessions={port} />, {
          createNodeMock: mock.createNodeMock
        });
      });
      mounted = true;
      await flush();

      await clickAria(row(root, PHONE.id)!, PHONE_REVOKE);
      await clickAria(row(root, PHONE.id)!, PHONE_CONFIRM);
      await flush();

      // The row that owned focus is gone; focus lands on the list, not body.
      expect(row(root, PHONE.id)).toBeUndefined();
      expect(activeNode.current?.label).toBe("Sessions");
    } finally {
      if (mounted) act(() => root.unmount());
      restoreDocument();
    }
  });

  test("a pending list is announced as loading, never as an empty account", async () => {
    const root = await renderSessions(fakeAuth(SESSION).port, {
      list: () => new Promise(() => {}),
      revoke: async () => ({ kind: "unknown" })
    });

    const loading = testId(root, "sessions-loading");
    expect(loading).toBeDefined();
    expect(loading.props.role).toBe("status");
    expect(visibleText(loading)).toContain("Loading sessions…");
    expect(testId(root, "sessions-empty")).toBeUndefined();
    expect(testId(root, "sessions-error")).toBeUndefined();
    root.unmount();
  });

  test("a failed list says what failed and never reads as an empty account", async () => {
    const { port } = stubSessions(() => new Response(null, { status: 500 }));
    const root = await renderSessions(fakeAuth(SESSION).port, port);

    const error = testId(root, "sessions-error");
    expect(error.props.role).toBe("alert");
    expect(visibleText(error)).toContain("The session service is unavailable. Try again.");
    expect(testId(root, "sessions-empty")).toBeUndefined();
    expect(testId(root, "sessions-loading")).toBeUndefined();
    expect(visibleText(testId(root, "sessions-list-unavailable"))).toBe(
      "Sessions could not be loaded."
    );
    root.unmount();
  });

  test("a stalled list admits it, is announced, and retries", async () => {
    let calls = 0;
    const port: SessionsPort = {
      list: () => {
        calls += 1;
        return new Promise(() => {});
      },
      revoke: async () => ({ kind: "unknown" })
    };

    const root = await renderSessions(
      fakeAuth(SESSION).port,
      port,
      noDevices,
      60,
      noEnforcement,
      noRemoval,
      noDeviceCache
    );
    expect(testId(root, "sessions-list-slow")).toBeUndefined();

    await flush(80);
    const slow = testId(root, "sessions-list-slow");
    expect(slow).toBeDefined();
    expect(slow.props.role).toBe("status");
    expect(visibleText(slow)).toContain(
      "This is taking longer than usual. The session list has not loaded yet."
    );
    expect(calls).toBe(1);

    await clickText(root, "Try again");
    expect(calls).toBe(2);
    // A retry starts a fresh clock: the notice does not survive into the attempt.
    expect(testId(root, "sessions-list-slow")).toBeUndefined();
    expect(testId(root, "sessions-loading")).toBeDefined();
    root.unmount();
  });

  test("a stalled device read admits it and retries the port", async () => {
    const { port } = stubSessions(() => json({ sessions: [CURRENT] }));
    let calls = 0;
    const devices: DeviceRegistryPort = {
      list: async () => {
        calls += 1;
        if (calls === 1) return new Promise(() => {});
        return { kind: "ok", devices: [REMOVED_DEVICE] };
      }
    };

    const root = await renderSessions(fakeAuth(SESSION).port, port, devices, 60);
    expect(testId(root, "sessions-devices-slow")).toBeUndefined();

    await flush(80);
    const slow = testId(root, "sessions-devices-slow");
    expect(slow).toBeDefined();
    expect(slow.props.role).toBe("status");
    expect(visibleText(slow)).toContain(
      "This is taking longer than usual. The device list has not loaded yet."
    );

    await clickText(root, "Try again");
    expect(calls).toBe(2);
    expect(testId(root, "sessions-devices-slow")).toBeUndefined();
    expect(testId(root, "sessions-removed-device")).toBeDefined();
    root.unmount();
  });

  test("an unreadable device registry offers a retry that can succeed", async () => {
    const { port } = stubSessions(() => json({ sessions: [CURRENT] }));
    let calls = 0;
    const devices: DeviceRegistryPort = {
      list: async () => {
        calls += 1;
        if (calls === 1) return { kind: "server" };
        return { kind: "ok", devices: [REMOVED_DEVICE] };
      }
    };

    const root = await renderSessions(fakeAuth(SESSION).port, port, devices);
    expect(testId(root, "sessions-devices-error")).toBeDefined();

    await clickText(root, "Retry");

    expect(calls).toBe(2);
    expect(testId(root, "sessions-devices-error")).toBeUndefined();
    expect(testId(root, "sessions-removed-device")).toBeDefined();
    root.unmount();
  });

  test("a failed revoke says which request failed", async () => {
    const { port } = stubSessions((url) => {
      if (url === "/api/auth/sessions") return json({ sessions: [PHONE] });
      return new Response("rate limited", { status: 429 });
    });

    const root = await renderSessions(fakeAuth(SESSION).port, port);
    await clickAria(row(root, PHONE.id)!, PHONE_REVOKE);
    await clickAria(row(root, PHONE.id)!, PHONE_CONFIRM);

    const error = testId(root, "sessions-error");
    expect(visibleText(error)).toContain("That session was not revoked.");
    expect(visibleText(error)).toContain("Too many requests.");
    expect(renderedText(root)).not.toContain("rate limited");
    root.unmount();
  });

  test("a successful retry returns focus to the list instead of the body", async () => {
    let attempt = 0;
    const port: SessionsPort = {
      list: async () => {
        attempt += 1;
        return attempt === 1 ? { kind: "rate-limited" } : { kind: "ok", sessions: [PHONE] };
      },
      revoke: async () => ({ kind: "unknown" })
    };
    const active: { current: FocusNode | null } = { current: null };
    const focused: string[] = [];
    const mock = confirmFocusMock(focused, active);
    const restoreDocument = useFakeDocument(active);
    let root!: ReactTestRenderer;
    let mounted = false;

    try {
      await act(async () => {
        root = create(
          <Sessions
            auth={fakeAuth(SESSION).port}
            sessions={port}
            devices={noDevices}
            deviceCache={noDeviceCache}
          />,
          {
            createNodeMock: mock.createNodeMock
          }
        );
      });
      mounted = true;
      await flush();

      expect(testId(root, "sessions-error")).toBeDefined();
      await clickAria(root, "Retry");
      await flush();

      expect(testId(root, "sessions-error")).toBeUndefined();
      expect(row(root, PHONE.id)).toBeDefined();
      expect(active.current?.label).toBe("Sessions");
    } finally {
      if (mounted) act(() => root.unmount());
      restoreDocument();
    }
  });

  test("names the page and groups sessions apart from device records", async () => {
    const { port } = stubSessions(() => json({ sessions: [CURRENT] }));
    const root = await renderSessions(fakeAuth(SESSION).port, port, registry(REMOVED_DEVICE));

    expect(visibleText(root.root.findByType("h1"))).toBe("Devices and sessions");
    const headings = root.root.findAllByType("h2");
    expect(headings.map((node) => visibleText(node))).toEqual(["Sessions", "Devices"]);
    // Standalone `/sessions` is a page, so its groups keep the `title` step.
    expect(headings.every((node) => String(node.props.className).includes("text-m1-title"))).toBe(
      true
    );
    // The page region carries the page name for the standalone screen.
    expect(testId(root, "sessions-page")?.props["aria-label"]).toBe("Devices and sessions");
    // The removed-devices group opens from its <summary>, so its label is a
    // control, not a third heading for the same group.
    expect(root.root.findAllByType("h3")).toHaveLength(0);
    expect(renderedText(root)).toContain("Removed devices");

    const lists = root.root.findAllByType("ul");
    expect(lists).toHaveLength(2);
    expect(lists[0]?.props["aria-label"]).toBe("Sessions");
    expect(lists[1]?.props["aria-label"]).toBe("Removed devices");
    root.unmount();
  });

  test("embedded keeps the body and drops the page chrome", async () => {
    // Settings hosts this body under its own h2, so the page title, the Back
    // link, the document title and the focus grab all belong to the host.
    const { port } = stubSessions(() => json({ sessions: [CURRENT] }));
    const active: { current: FocusNode | null } = { current: null };
    const restoreDocument = useFakeDocument(active);
    const doc = (globalThis as { document?: { title?: string } }).document;
    if (doc !== undefined) doc.title = "Settings · Cottage";

    let root!: ReactTestRenderer;
    let mounted = false;
    try {
      await act(async () => {
        root = create(
          <Sessions
            embedded
            auth={fakeAuth(SESSION).port}
            sessions={port}
            devices={registry(REMOVED_DEVICE)}
            deviceCache={noDeviceCache}
          />
        );
      });
      mounted = true;
      await flush();

      expect(testId(root, "sessions-card")).toBeUndefined();
      expect(testId(root, "sessions-page")).toBeDefined();
      expect(root.root.findAllByType("h1")).toHaveLength(0);
      expect(root.root.findAllByType("h2")).toHaveLength(0);
      const groups = root.root.findAllByType("h3");
      expect(groups.map((node) => visibleText(node))).toEqual(["Sessions", "Devices"]);
      // Settings runs the documented 22/15/13 scale, so the groups sit at 15.
      expect(groups.every((node) => String(node.props.className).includes("text-m1-body"))).toBe(
        true
      );
      // The Settings section already names this group; a second identical label
      // would announce the same name twice within one tab.
      expect(testId(root, "sessions-page")?.props["aria-label"]).toBeUndefined();
      // The disclosure is a control, not a heading: a heading inside <summary>
      // reads as two headings for one group.
      expect(root.root.findAllByType("h4")).toHaveLength(0);
      expect(renderedText(root)).toContain("Removed devices");
      expect((globalThis as { document?: { title?: string } }).document?.title).toBe(
        "Settings · Cottage"
      );
      // The host owns focus, so mounting must not pull it to the page region.
      expect(active.current).toBeNull();

      // The long consequence copy is still available, behind a disclosure.
      const details = root.root.findAllByType("details");
      expect(details.length).toBeGreaterThan(0);
      expect(renderedText(root)).toContain("What removal does");
      expect(renderedText(root)).toContain(
        "can still work until you delete Cottage's data on that device"
      );
    } finally {
      if (mounted) act(() => root.unmount());
      restoreDocument();
    }
  });

  test("a devices-only surface drops the session group and never reads it", async () => {
    // Settings' Devices tab manages devices only. The session group goes with
    // its heading, list, sign-out-all, load line and read; the runbook goes
    // too, because half of what it promises is signing those sessions out.
    const { port, calls } = stubSessions(() => json({ sessions: [CURRENT] }));
    let root!: ReactTestRenderer;
    await act(async () => {
      root = create(
        <Sessions
          embedded
          showSessions={false}
          auth={fakeAuth(SESSION).port}
          sessions={port}
          devices={registry(ACTIVE_DEVICE)}
          deviceCache={noDeviceCache}
        />
      );
    });
    await flush();

    expect(calls).toHaveLength(0);
    expect(testId(root, "sessions-loading")).toBeUndefined();
    expect(testId(root, "sessions-error")).toBeUndefined();
    expect(root.root.findAllByType("h3")).toHaveLength(0);
    const rendered = renderedText(root);
    expect(rendered).not.toContain("Sessions");
    expect(rendered).not.toContain("Sign out all other sessions");
    expect(rendered).not.toContain("I don't recognize this");

    // The device registry is untouched: the group, its row, and Refresh.
    expect(testId(root, "sessions-devices")).toBeDefined();
    expect(testId(root, "sessions-devices-refresh")).toBeDefined();
    expect(root.root.findAllByProps({ "data-testid": "sessions-active-device" })).toHaveLength(1);
    root.unmount();
  });

  test("embedded waits and signs out in place instead of mounting the auth page", async () => {
    const { port } = stubSessions(() => json({ sessions: [CURRENT] }));
    let root!: ReactTestRenderer;

    // Loading: a quiet status line, not a second page.
    act(() => {
      root = create(<Sessions embedded auth={fakeAuth(null).port} sessions={port} />);
    });
    expect(visibleText(testId(root, "sessions-embedded-gate")!)).toBe("Checking your session…");
    expect(testId(root, "m1-auth-state-signed-out")).toBeUndefined();

    // Resolved signed out: the same quiet line with the way in named, and no
    // page chrome, heading or focus grab.
    await flush();
    const gate = testId(root, "sessions-embedded-gate");
    expect(gate?.props.role).toBe("status");
    expect(visibleText(gate!)).toBe("Sign in to manage sessions and devices.");
    expect(testId(root, "m1-auth-form")).toBeUndefined();
    expect(root.root.findAllByType("h1")).toHaveLength(0);
    expect(root.root.findAllByType("h2")).toHaveLength(0);
    expect(root.root.findAllByType("a")).toHaveLength(0);
    root.unmount();
  });

  test("embedded hands the revoked current session back instead of leaving the app", async () => {
    const { port } = stubSessions((url) => {
      if (url === "/api/auth/sessions") return json({ sessions: [CURRENT] });
      if (url === "/api/auth/sessions/revoke") {
        return json({ status: true, current: true });
      }
      return new Response(null, { status: 500 });
    });
    const globals = globalThis as { window?: unknown };
    const previousWindow = globals.window;
    const assigned: string[] = [];
    globals.window = {
      location: {
        href: "http://localhost/settings",
        pathname: "/settings",
        search: "",
        hash: "",
        assign: (url: string) => assigned.push(url)
      },
      history: { state: null, replaceState: () => {} }
    };
    let revoked = 0;
    let root!: ReactTestRenderer;

    try {
      await act(async () => {
        root = create(
          <Sessions
            embedded
            auth={fakeAuth(SESSION).port}
            sessions={port}
            onCurrentSessionRevoked={() => {
              revoked += 1;
            }}
          />
        );
      });
      await flush();

      await clickAria(row(root, CURRENT.id)!, "Sign out this device: Chrome on macOS");
      await clickAria(row(root, CURRENT.id)!, "Confirm sign out on Chrome on macOS");

      expect(revoked).toBe(1);
      // Embedded is a tab of Settings; loading `/` would throw the page away.
      expect(assigned).toEqual([]);
      // The host closes the surface; the body clears its own signed-in view.
      expect(testId(root, "sessions-page")).toBeUndefined();
      expect(testId(root, "sessions-embedded-gate")).toBeDefined();
    } finally {
      act(() => root.unmount());
      if (previousWindow === undefined) delete globals.window;
      else globals.window = previousWindow;
    }
  });

  test("focus lands on the page, and returns to it when the document comes back", async () => {
    const { port } = stubSessions(() => json({ sessions: [CURRENT] }));
    const active: { current: FocusNode | null } = { current: null };
    const focused: string[] = [];
    const mock = confirmFocusMock(focused, active);
    const restoreDocument = useFakeDocument(active);
    const fakeWindow = useFakeWindow();
    const focusedLabel = (): string | undefined => active.current?.label;
    let root!: ReactTestRenderer;
    let mounted = false;

    try {
      await act(async () => {
        root = create(
          <Sessions
            auth={fakeAuth(SESSION).port}
            sessions={port}
            devices={noDevices}
            deviceCache={noDeviceCache}
          />,
          { createNodeMock: mock.createNodeMock }
        );
      });
      mounted = true;
      await flush();

      // The page, not the document, holds focus on arrival.
      expect(focusedLabel()).toBe("Devices and sessions");
      expect((globalThis as { document?: { title?: string } }).document?.title).toBe(
        "Devices and sessions · Cottage"
      );

      // Back from the back/forward cache with focus on the document.
      active.current = null;
      act(() => fakeWindow.dispatch("pageshow"));
      expect(focusedLabel()).toBe("Devices and sessions");

      // A control the user is already on is never pulled away.
      act(() => mock.container.focus());
      act(() => fakeWindow.dispatch("pageshow"));
      expect(focusedLabel()).toBe("confirm");
    } finally {
      if (mounted) act(() => root.unmount());
      fakeWindow.restore();
      restoreDocument();
    }
  });

  test("removes an active device through the server port and rereads both lists", async () => {
    let sessionsList: readonly unknown[] = [CURRENT, PHONE];
    const { port, calls } = stubSessions(() => json({ sessions: sessionsList }));
    let devicesList: DeviceSummary[] = [ACTIVE_DEVICE];
    let reads = 0;
    const devices: DeviceRegistryPort = {
      list: async () => {
        reads += 1;
        return { kind: "ok", devices: devicesList };
      }
    };
    const removals: Array<{ readonly userId: string; readonly deviceId: string }> = [];
    const removal: DeviceRemovalPort = {
      remove: async (input) => {
        removals.push(input);
        devicesList = [];
        // DELETE also deletes the removed device's sessions.
        sessionsList = [];
        return {
          kind: "removed",
          revokedAt: "2026-11-30T10:02:00.000Z",
          complete: true,
          pending: []
        };
      }
    };
    const ending = ACTIVE_DEVICE.deviceId.slice(-4);

    const root = await renderSessions(
      fakeAuth(SESSION).port,
      port,
      devices,
      undefined,
      noEnforcement,
      removal
    );

    expect(row(root, PHONE.id)).toBeDefined();
    await clickAria(root, `Remove device ending ${ending}`);
    const sessionReadsBefore = calls.filter((call) => call.url.endsWith("/sessions")).length;
    await clickAria(root, `Confirm removing device ending ${ending}`);

    expect(removals).toEqual([{ userId: "user-1", deviceId: ACTIVE_DEVICE.deviceId }]);
    expect(reads).toBe(2);
    expect(root.root.findAllByProps({ "data-testid": "sessions-active-device" })).toHaveLength(0);
    expect(visibleText(testId(root, "sessions-device-notice"))).toContain("Device removed.");
    // The stale session row must go too; the extra read is the mechanism, not
    // the outcome.
    expect(row(root, PHONE.id)).toBeUndefined();
    expect(testId(root, "sessions-empty")).toBeDefined();
    expect(calls.filter((call) => call.url.endsWith("/sessions")).length).toBe(
      sessionReadsBefore + 1
    );
    root.unmount();
  });

  test("an already-removed device still rereads the sessions it deleted", async () => {
    let listed: readonly unknown[] = [PHONE];
    const { port, calls } = stubSessions(() => json({ sessions: listed }));
    const removal: DeviceRemovalPort = {
      remove: async () => {
        // The server deleted this device's sessions on an earlier request.
        listed = [];
        return { kind: "device-revoked" };
      }
    };
    const ending = ACTIVE_DEVICE.deviceId.slice(-4);

    const root = await renderSessions(
      fakeAuth(SESSION).port,
      port,
      registry(ACTIVE_DEVICE),
      undefined,
      noEnforcement,
      removal
    );

    expect(row(root, PHONE.id)).toBeDefined();
    const sessionReadsBefore = calls.filter((call) => call.url.endsWith("/sessions")).length;
    await clickAria(root, `Remove device ending ${ending}`);
    await clickAria(root, `Confirm removing device ending ${ending}`);

    expect(visibleText(testId(root, "sessions-device-notice"))).toBe(
      "That device was already removed."
    );
    expect(row(root, PHONE.id)).toBeUndefined();
    expect(calls.filter((call) => call.url.endsWith("/sessions")).length).toBe(
      sessionReadsBefore + 1
    );
    root.unmount();
  });

  test("a double-click issues one removal and one reread", async () => {
    let listed: readonly unknown[] = [PHONE];
    const { port, calls } = stubSessions(() => json({ sessions: listed }));
    let removeCalls = 0;
    let settle!: (result: DeviceRemoveResult) => void;
    const removal: DeviceRemovalPort = {
      remove: () => {
        removeCalls += 1;
        return new Promise<DeviceRemoveResult>((resolve) => {
          settle = resolve;
        });
      }
    };
    const ending = ACTIVE_DEVICE.deviceId.slice(-4);

    const root = await renderSessions(
      fakeAuth(SESSION).port,
      port,
      registry(ACTIVE_DEVICE),
      undefined,
      noEnforcement,
      removal
    );

    await clickAria(root, `Remove device ending ${ending}`);
    const confirm = root.root
      .findAllByType("button")
      .find((node) => node.props["aria-label"] === `Confirm removing device ending ${ending}`);
    expect(confirm).toBeDefined();
    const sessionReadsBefore = calls.filter((call) => call.url.endsWith("/sessions")).length;

    // Both clicks run against the same render, before `removingDeviceId` has
    // been committed; only the ref guard keeps the second one out.
    await act(async () => {
      confirm?.props.onClick();
      confirm?.props.onClick();
    });
    expect(removeCalls).toBe(1);

    listed = [];
    await act(async () => {
      settle({ kind: "removed", revokedAt: null, complete: true, pending: [] });
    });
    await flush();

    expect(row(root, PHONE.id)).toBeUndefined();
    expect(calls.filter((call) => call.url.endsWith("/sessions")).length).toBe(
      sessionReadsBefore + 1
    );
    root.unmount();
  });

  test("Refresh picks up a removal made on another device", async () => {
    const { port } = stubSessions(() => json({ sessions: [CURRENT] }));
    let listed: readonly DeviceSummary[] = [ACTIVE_DEVICE];
    let calls = 0;
    const devices: DeviceRegistryPort = {
      list: async () => {
        calls += 1;
        return { kind: "ok", devices: listed };
      }
    };

    const root = await renderSessions(fakeAuth(SESSION).port, port, devices);
    expect(testId(root, "sessions-active-device")).toBeDefined();
    expect(calls).toBe(1);

    // The removal happened elsewhere; this client only sees it on a reread.
    listed = [{ ...ACTIVE_DEVICE, revokedAt: "2026-11-30T11:00:00.000Z" }];
    await clickAria(root, "Refresh devices");

    expect(calls).toBe(2);
    expect(root.root.findAllByProps({ "data-testid": "sessions-active-device" })).toHaveLength(0);
    const removed = root.root
      .findAllByProps({ "data-testid": "sessions-removed-device" })
      .filter((node) => node.type === "li");
    expect(removed).toHaveLength(1);
    expect(removed[0]?.props["data-device-id"]).toBe(ACTIVE_DEVICE.deviceId);
    root.unmount();
  });

  test("Refresh keeps the rows on screen while it rereads", async () => {
    const { port } = stubSessions(() => json({ sessions: [CURRENT] }));
    let calls = 0;
    let answerRefresh!: (value: DeviceListResult) => void;
    const devices: DeviceRegistryPort = {
      list: () => {
        calls += 1;
        if (calls === 1) return Promise.resolve({ kind: "ok", devices: [ACTIVE_DEVICE] });
        return new Promise((resolve) => {
          answerRefresh = resolve;
        });
      }
    };

    const root = await renderSessions(fakeAuth(SESSION).port, port, devices);
    await clickAria(root, "Refresh devices");

    // The section keeps its rows and says it is busy instead of blanking.
    expect(testId(root, "sessions-active-device")).toBeDefined();
    expect(testId(root, "sessions-devices-loading")).toBeUndefined();
    const list = root.root
      .findAllByType("ul")
      .find((node) => node.props["aria-label"] === "Devices");
    expect(list?.props["aria-busy"]).toBe(true);

    await act(async () => {
      answerRefresh({
        kind: "ok",
        devices: [{ ...ACTIVE_DEVICE, revokedAt: "2026-11-30T11:00:00.000Z" }]
      });
    });
    await flush();

    expect(root.root.findAllByProps({ "data-testid": "sessions-active-device" })).toHaveLength(0);
    expect(testId(root, "sessions-removed-device")).toBeDefined();
    root.unmount();
  });

  test("a confirmed removal stays Removed while the server lags", async () => {
    const { port } = stubSessions(() => json({ sessions: [CURRENT] }));
    let calls = 0;
    // The follow-up GET still reports active: revokedAt has not caught up.
    const devices: DeviceRegistryPort = {
      list: async () => {
        calls += 1;
        return { kind: "ok", devices: [ACTIVE_DEVICE] };
      }
    };
    const removal: DeviceRemovalPort = {
      remove: async () => ({
        kind: "removed",
        revokedAt: "2026-11-30T10:02:00.000Z",
        complete: true,
        pending: []
      })
    };
    const ending = ACTIVE_DEVICE.deviceId.slice(-4);

    const root = await renderSessions(
      fakeAuth(SESSION).port,
      port,
      devices,
      undefined,
      noEnforcement,
      removal
    );

    await clickAria(root, `Remove device ending ${ending}`);
    await clickAria(root, `Confirm removing device ending ${ending}`);

    expect(calls).toBe(2);
    // A successful DELETE must never flip back to Active on the reread.
    expect(root.root.findAllByProps({ "data-testid": "sessions-active-device" })).toHaveLength(0);
    const removed = root.root
      .findAllByProps({ "data-testid": "sessions-removed-device" })
      .filter((node) => node.type === "li");
    expect(removed).toHaveLength(1);
    expect(removed[0]?.props["data-state"]).toBe("revoked");
    expect(visibleText(testId(root, "sessions-device-notice"))).toContain("Device removed.");
    root.unmount();
  });

  test("a failed removal keeps the row and never claims it was removed", async () => {
    const { port, calls } = stubSessions(() => json({ sessions: [CURRENT] }));
    const devices = registry(ACTIVE_DEVICE);
    const removal: DeviceRemovalPort = {
      remove: async () => ({ kind: "rate-limited" })
    };
    const ending = ACTIVE_DEVICE.deviceId.slice(-4);

    const root = await renderSessions(
      fakeAuth(SESSION).port,
      port,
      devices,
      undefined,
      noEnforcement,
      removal
    );

    await clickAria(root, `Remove device ending ${ending}`);
    const sessionReadsBefore = calls.filter((call) => call.url.endsWith("/sessions")).length;
    await clickAria(root, `Confirm removing device ending ${ending}`);

    expect(root.root.findAllByProps({ "data-testid": "sessions-active-device" })).toHaveLength(1);
    expect(devices.calls()).toBe(1);
    expect(calls.filter((call) => call.url.endsWith("/sessions")).length).toBe(sessionReadsBefore);
    const error = testId(root, "sessions-device-error");
    expect(visibleText(error)).toContain("That device was not removed.");
    expect(visibleText(error)).toContain("Too many requests.");
    expect(testId(root, "sessions-device-notice")).toBeUndefined();
    root.unmount();
  });

  test("the removal copy follows the certificate response, not the client build", async () => {
    const { port } = stubSessions(() => json({ sessions: [CURRENT] }));

    const before = await renderSessions(
      fakeAuth(SESSION).port,
      port,
      registry(ACTIVE_DEVICE),
      undefined,
      noEnforcement
    );
    expect(renderedText(before)).toContain("signs it out and lists it as removed");
    expect(renderedText(before)).toContain("It keeps the threads it already downloaded");
    expect(renderedText(before)).toContain(
      "can still work until you delete Cottage's data on that device"
    );
    expect(renderedText(before)).toContain("delete Cottage's data on that device");
    // DELETE deletes the sessions, so the old "does not sign the device out"
    // claim is false even before enforcement.
    expect(renderedText(before)).not.toContain("does not sign the device out");
    expect(renderedText(before)).not.toContain("stops it working and sending");
    before.unmount();

    const after = await renderSessions(
      fakeAuth(SESSION).port,
      port,
      registry(ACTIVE_DEVICE),
      undefined,
      enforced
    );
    expect(renderedText(after)).toContain("Removing a device stops it working and sending.");
    expect(renderedText(after)).toContain("It keeps the threads already downloaded on it.");
    expect(renderedText(after)).toContain("It doesn't change your recovery key");
    expect(renderedText(after)).not.toContain("signs it out and lists it as removed");
    expect(renderedText(after)).not.toContain("does not stop this device working");
    after.unmount();
  });

  test("an incomplete removal uses fixed copy, not server service names", async () => {
    const { port } = stubSessions(() => json({ sessions: [CURRENT] }));
    const removal: DeviceRemovalPort = {
      remove: async () => ({
        kind: "removed",
        revokedAt: "2026-11-30T10:02:00.000Z",
        complete: false,
        pending: ["relay-a", "relay-b"]
      })
    };
    const ending = ACTIVE_DEVICE.deviceId.slice(-4);

    const root = await renderSessions(
      fakeAuth(SESSION).port,
      port,
      registry(ACTIVE_DEVICE),
      undefined,
      noEnforcement,
      removal
    );

    await clickAria(root, `Remove device ending ${ending}`);
    await clickAria(root, `Confirm removing device ending ${ending}`);

    const notice = visibleText(testId(root, "sessions-device-notice"));
    expect(notice).toContain("Some devices haven't confirmed yet");
    expect(notice).not.toContain("relay-a");
    expect(notice).not.toContain("relay-b");
    root.unmount();
  });

  test("signs out every other session after confirmation and keeps this one", async () => {
    const revoked: string[] = [];
    const { port } = stubSessions((url, init) => {
      if (url === "/api/auth/sessions") return json({ sessions: [CURRENT, PHONE, OFFICE] });
      revoked.push((JSON.parse(String(init.body)) as { sessionId: string }).sessionId);
      return json({ status: true });
    });
    const auth = fakeAuth(SESSION);

    const root = await renderSessions(auth.port, port);
    await clickText(root, "Sign out all other sessions");
    expect(testId(root, "sessions-signout-all-confirm")).toBeDefined();
    await clickText(root, "Sign out all");

    expect(revoked).toEqual([PHONE.id, OFFICE.id]);
    expect(auth.signOutCalls()).toBe(0);
    expect(visibleText(testId(root, "sessions-notice"))).toBe("Signed out 2 other sessions.");
    root.unmount();
  });

  test("a failed sign-out-all names what did not happen and keeps the rows", async () => {
    const { port } = stubSessions((url) => {
      if (url === "/api/auth/sessions") return json({ sessions: [CURRENT, PHONE] });
      return new Response(null, { status: 429 });
    });

    const root = await renderSessions(fakeAuth(SESSION).port, port);
    await clickText(root, "Sign out all other sessions");
    await clickText(root, "Sign out all");

    const error = visibleText(testId(root, "sessions-error"));
    expect(error).toContain("Some sessions were not signed out.");
    expect(error).toContain("Too many requests.");
    expect(testId(root, "sessions-notice")).toBeUndefined();
    expect(row(root, PHONE.id)).toBeDefined();
    root.unmount();
  });

  test("the runbook removes the device, signs out the others, and states the residual", async () => {
    const revokedIds: string[] = [];
    const { port } = stubSessions((url, init) => {
      if (url === "/api/auth/sessions") return json({ sessions: [CURRENT, PHONE] });
      revokedIds.push((JSON.parse(String(init.body)) as { sessionId: string }).sessionId);
      return json({ status: true });
    });
    let listed: DeviceSummary[] = [ACTIVE_DEVICE];
    const removals: string[] = [];
    const removal: DeviceRemovalPort = {
      remove: async (input) => {
        removals.push(input.deviceId);
        listed = [];
        return { kind: "removed", revokedAt: null, complete: true, pending: [] };
      }
    };
    const ending = ACTIVE_DEVICE.deviceId.slice(-4);

    const root = await renderSessions(
      fakeAuth(SESSION).port,
      port,
      { list: async () => ({ kind: "ok", devices: listed }) },
      undefined,
      noEnforcement,
      removal
    );

    await clickAria(root, `I don't recognize device ending ${ending}`);
    const panel = visibleText(testId(root, "sessions-runbook"));
    expect(panel).toContain("the device still has the saved key for your account");
    expect(panel).toContain("Only a brand-new account will");

    await clickText(root, "Remove and sign out everywhere else");

    expect(removals).toEqual([ACTIVE_DEVICE.deviceId]);
    expect(revokedIds).toEqual([PHONE.id]);
    expect(testId(root, "sessions-runbook")).toBeUndefined();
    expect(visibleText(testId(root, "sessions-notice"))).toBe("Signed out 1 other session.");
    root.unmount();
  });

  test("the runbook still signs out sessions when the removal fails", async () => {
    const revoked: string[] = [];
    const { port } = stubSessions((url, init) => {
      if (url === "/api/auth/sessions") return json({ sessions: [CURRENT, PHONE] });
      revoked.push((JSON.parse(String(init.body)) as { sessionId: string }).sessionId);
      return json({ status: true });
    });
    const removal: DeviceRemovalPort = { remove: async () => ({ kind: "network" }) };
    const ending = ACTIVE_DEVICE.deviceId.slice(-4);

    const root = await renderSessions(
      fakeAuth(SESSION).port,
      port,
      registry(ACTIVE_DEVICE),
      undefined,
      noEnforcement,
      removal
    );

    await clickAria(root, `I don't recognize device ending ${ending}`);
    await clickText(root, "Remove and sign out everywhere else");

    expect(revoked).toEqual([PHONE.id]);
    expect(visibleText(testId(root, "sessions-device-error"))).toContain(
      "Could not reach the device service."
    );
    expect(visibleText(testId(root, "sessions-notice"))).toBe("Signed out 1 other session.");
    root.unmount();
  });

  test("the runbook only promises stopping sync when removal is enforced", async () => {
    const { port } = stubSessions(() => json({ sessions: [CURRENT, PHONE] }));
    const ending = ACTIVE_DEVICE.deviceId.slice(-4);

    const before = await renderSessions(
      fakeAuth(SESSION).port,
      port,
      registry(ACTIVE_DEVICE),
      undefined,
      noEnforcement
    );
    await clickAria(before, `I don't recognize device ending ${ending}`);
    const prePanel = visibleText(testId(before, "sessions-runbook"));
    expect(prePanel).toContain("it does not stop this device working");
    expect(prePanel).not.toContain("That stops this device saving to your account");
    before.unmount();

    const after = await renderSessions(
      fakeAuth(SESSION).port,
      port,
      registry(ACTIVE_DEVICE),
      undefined,
      enforced
    );
    await clickAria(after, `I don't recognize device ending ${ending}`);
    const enforcedPanel = visibleText(testId(after, "sessions-runbook"));
    expect(enforcedPanel).toContain(
      "That stops this device saving to your account and makes the others sign in again."
    );
    expect(enforcedPanel).not.toContain("it does not stop this device working");
    after.unmount();
  });
});
