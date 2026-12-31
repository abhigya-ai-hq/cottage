import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { ReactElement } from "react";
import { act, create, type ReactTestInstance, type ReactTestRenderer } from "react-test-renderer";
import { AuthFailure, type AuthPort, type AuthSession } from "@/ports/auth";
import { DeviceApproval } from "./DeviceApproval";
import { clearToken } from "./token";
import {
  isDeviceApprovalEntry,
  normalizeDeviceCode,
  stripDeviceApprovalQuery
} from "./deviceApprovalEntry";

const realFetch = globalThis.fetch;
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

type FetchCall = { readonly url: string; readonly init: RequestInit };

beforeEach(() => {
  clearToken();
});

afterEach(() => {
  globalThis.fetch = realFetch;
  clearToken();
});

function entitlementToken(_entitled: boolean, marker = "user-1"): string {
  const encode = (value: unknown): string =>
    Buffer.from(JSON.stringify(value)).toString("base64url");
  return `${encode({
    exp: Math.floor(Date.now() / 1000) + 900,
    sub: marker,
    scope: "chat"
  })}.c2lnbmF0dXJl`;
}

/** A cookie-session double; it never touches the network. */
function fakeAuth(initial: AuthSession | null): AuthPort {
  let current = initial;

  return {
    getSession: async () => current,
    mintToken: async () => {
      if (current === null) throw new AuthFailure("INVALID_EMAIL_OR_PASSWORD", 401);
      return entitlementToken(current.entitled, current.userId);
    },
    signIn: async (input) => {
      current = { userId: "user-1", entitled: true, email: input.email };
    },
    signUp: async (input) => {
      current = { userId: "user-1", entitled: true, email: input.email };
      return { sessionCreated: true };
    },
    sendVerificationEmail: async () => {},
    signOut: async () => {
      current = null;
    }
  };
}

function stubFetch(handler: (url: string, init: RequestInit) => Response | Promise<Response>): {
  readonly calls: FetchCall[];
} {
  const calls: FetchCall[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url =
      typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const requestInit = init ?? {};
    calls.push({ url, init: requestInit });
    return handler(url, requestInit);
  }) as typeof fetch;
  return { calls };
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" }
  });
}

async function flush(ms = 20): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, ms));
  });
}

async function renderDevice(auth: AuthPort, slowLoadMs?: number): Promise<ReactTestRenderer> {
  let root!: ReactTestRenderer;
  await act(async () => {
    root = create(<DeviceApproval auth={auth} slowLoadMs={slowLoadMs} />);
  });
  await flush();
  return root;
}

function text(root: ReactTestRenderer): string {
  return JSON.stringify(root.toJSON());
}

function renderedText(instance: ReactTestInstance): string {
  return instance.children
    .map((child) => (typeof child === "string" ? child : renderedText(child)))
    .join(" ");
}

function testId(root: ReactTestRenderer, id: string) {
  return root.root.findAllByProps({ "data-testid": id })[0];
}

async function typeCode(root: ReactTestRenderer, value: string): Promise<void> {
  const input = root.root
    .findAllByType("input")
    .find((node) => node.props.id === "device-approval-code");
  expect(input).toBeDefined();
  await act(async () => {
    input?.props.onChange({ target: { value } });
  });
}

async function click(root: ReactTestRenderer, label: string): Promise<void> {
  const button = root.root
    .findAllByType("button")
    .find((node) => node.props["aria-label"] === label);
  expect(button).toBeDefined();
  await act(async () => {
    button?.props.onClick();
  });
  await flush();
}

async function submitAuth(root: ReactTestRenderer): Promise<void> {
  const form = root.root
    .findAllByType("form")
    .find((node) => node.props["data-testid"] === "m1-auth-form");
  expect(form).toBeDefined();
  await act(async () => {
    form?.props.onSubmit({ preventDefault() {} });
  });
  await flush();
}

async function signIn(root: ReactTestRenderer, email: string): Promise<void> {
  const emailInput = root.root
    .findAllByType("input")
    .find((node) => node.props.id === "m1-auth-email");
  expect(emailInput).toBeDefined();

  await act(async () => {
    emailInput?.props.onChange({ target: { value: email } });
  });
  await submitAuth(root);

  const passwordInput = root.root
    .findAllByType("input")
    .find((node) => node.props.id === "m1-auth-password");
  expect(passwordInput).toBeDefined();

  await act(async () => {
    passwordInput?.props.onChange({ target: { value: "a-long-enough-password" } });
  });
  await submitAuth(root);
}

type FocusTarget = { readonly label: string; focus: () => void };

/**
 * `react-test-renderer` has no DOM, so focus targets are explicit mocks keyed
 * by test id (then id). `focus()` records itself as the active element, which
 * is what the page reads back.
 */
function focusMock(): {
  active: { current: FocusTarget | null };
  focused: string[];
  createNodeMock: (element: ReactElement) => FocusTarget | null;
} {
  const active: { current: FocusTarget | null } = { current: null };
  const focused: string[] = [];
  const nodes = new Map<string, FocusTarget>();

  const createNodeMock = (element: ReactElement): FocusTarget | null => {
    const props = element.props as Record<string, unknown>;
    const label =
      typeof props["data-testid"] === "string"
        ? (props["data-testid"] as string)
        : typeof props.id === "string"
          ? (props.id as string)
          : null;
    if (label === null) return null;

    const existing = nodes.get(label);
    if (existing) return existing;
    const node: FocusTarget = {
      label,
      focus: () => {
        active.current = node;
        focused.push(label);
      }
    };
    nodes.set(label, node);
    return node;
  };

  return { active, focused, createNodeMock };
}

/** Replaces the missing DOM for `document.activeElement` and `document.title`. */
function useFakeDocument(active: { current: FocusTarget | null }): () => void {
  const globals = globalThis as { document?: unknown };
  const previous = globals.document;
  globals.document = {
    title: "",
    get activeElement() {
      return active.current;
    }
  };
  return () => {
    if (previous === undefined) delete globals.document;
    else globals.document = previous;
  };
}

/** A window that only records listeners, so a `pageshow` can be delivered. */
function useFakeWindow(): { dispatch: (type: string) => void; restore: () => void } {
  const globals = globalThis as { window?: unknown };
  const previous = globals.window;
  const listeners = new Map<string, Array<() => void>>();

  globals.window = {
    location: { href: "http://localhost/device", pathname: "/device", search: "", hash: "" },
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

describe("/device entry", () => {
  test("matches /device with an optional trailing slash only", () => {
    expect(isDeviceApprovalEntry({ pathname: "/device" })).toBe(true);
    expect(isDeviceApprovalEntry({ pathname: "/device/" })).toBe(true);
    expect(isDeviceApprovalEntry({ pathname: "/device/approve" })).toBe(false);
    expect(isDeviceApprovalEntry({ pathname: "/devices" })).toBe(false);
    expect(isDeviceApprovalEntry({ pathname: "/" })).toBe(false);
  });

  test("strips every query parameter from the address bar", () => {
    const replaced: string[] = [];
    stripDeviceApprovalQuery(
      {
        href: "https://app.cottage.abhigya.ai/device?user_code=abcd-efgh&next=%2Fchat",
        pathname: "/device",
        hash: ""
      },
      {
        state: null,
        replaceState: (_state, _title, url) => {
          replaced.push(String(url));
        }
      }
    );

    expect(replaced).toEqual(["/device"]);
  });

  test("leaves an already clean address alone", () => {
    const replaced: string[] = [];
    stripDeviceApprovalQuery(
      { href: "https://app.cottage.abhigya.ai/device", pathname: "/device", hash: "" },
      {
        state: null,
        replaceState: (_state, _title, url) => {
          replaced.push(String(url));
        }
      }
    );

    expect(replaced).toEqual([]);
  });

  test("normalizes separators and caps the code length", () => {
    expect(normalizeDeviceCode(" abcd-efgh ")).toBe("ABCDEFGH");
    expect(normalizeDeviceCode("abcd efgh extra")).toBe("ABCDEFGH");
    expect(normalizeDeviceCode("ab")).toBe("AB");
  });
});

describe("DeviceApproval", () => {
  test("shows the auth gate while signed out and the card after sign-in", async () => {
    const { calls } = stubFetch(() => json({ status: "pending", clientId: "cottage-app" }));

    const root = await renderDevice(fakeAuth(null));

    expect(testId(root, "m1-auth-state-signed-out")).toBeDefined();
    expect(testId(root, "device-approval-card")).toBeUndefined();
    expect(text(root)).not.toContain("approve the device sign-in");
    expect(calls).toHaveLength(0);

    await signIn(root, "person@example.test");

    expect(testId(root, "device-approval-card")).toBeDefined();
    expect(testId(root, "device-approval-email")).toBeDefined();
    expect(text(root)).toContain("person@example.test");
    expect(text(root)).toContain("Approve sign-in");
    root.unmount();
  });

  test("starts with an empty code even when the URL carries a user_code", async () => {
    const { calls } = stubFetch(() => json({ status: "pending", clientId: "cottage-app" }));
    const replaced: string[] = [];
    const location = {
      href: "https://app.cottage.abhigya.ai/device?user_code=ZXCV-BNMQ",
      pathname: "/device",
      hash: ""
    };
    const fakeWindow = {
      location,
      history: {
        state: null,
        replaceState(_state: unknown, _title: string, url?: string | URL | null) {
          const next = String(url);
          replaced.push(next);
          location.href = `https://app.cottage.abhigya.ai${next}`;
        }
      }
    };

    Object.defineProperty(globalThis, "window", {
      configurable: true,
      writable: true,
      value: fakeWindow
    });

    let root: ReactTestRenderer | null = null;
    try {
      root = await renderDevice(fakeAuth(SESSION));

      const input = root.root
        .findAllByType("input")
        .find((node) => node.props.id === "device-approval-code");
      expect(input).toBeDefined();
      expect(input?.props.value).toBe("");
      expect(text(root)).not.toContain("ZXCV");
      expect(replaced).toEqual(["/device"]);
      expect(calls).toHaveLength(0);
      expect(testId(root, "device-approval-request")).toBeUndefined();
    } finally {
      root?.unmount();
      Reflect.deleteProperty(globalThis, "window");
    }
  });

  test("checks a code and approves the device", async () => {
    const { calls } = stubFetch((url) => {
      if (url === "/api/auth/device?user_code=ABCDEFGH") {
        return json({ status: "pending", clientId: "cottage-app" });
      }
      if (url === "/api/auth/device/approve") return json({ status: "approved" });
      return new Response(null, { status: 500 });
    });

    const root = await renderDevice(fakeAuth(SESSION));

    await typeCode(root, "abcd-efgh");
    expect(calls).toHaveLength(0);

    await click(root, "Continue");
    const request = testId(root, "device-approval-request");
    expect(request).toBeDefined();
    expect(text(root)).toContain("Approve this sign-in?");
    // The confirm step repeats the code and the account so the decision has
    // context; the email is no longer only in the form.
    expect(renderedText(request!)).toContain("person@example.test");
    expect(renderedText(request!)).toContain("ABCD-EFGH");
    expect(renderedText(request!)).toContain(
      "Only approve if you started this sign-in on that device."
    );
    // Safety: the destructive choice holds focus; Enter must not approve.
    const approve = root.root
      .findAllByType("button")
      .find((node) => node.props["aria-label"] === "Approve device sign-in");
    expect(approve?.props.autoFocus).toBeUndefined();
    const deny = root.root
      .findAllByType("button")
      .find((node) => node.props["aria-label"] === "Deny device sign-in");
    expect(deny?.props.autoFocus).toBe(true);

    await click(root, "Approve device sign-in");

    expect(text(root)).toContain("Approved");
    expect(text(root)).toContain("You can close this window.");
    expect(testId(root, "device-approval-result")).toBeDefined();
    expect(root.root.findAllByType("button")).toHaveLength(0);
    // A result closes the flow: no legal links remain to click.
    expect(root.root.findAllByType("a")).toHaveLength(0);
    // The result carries the 40px seal, not a filled icon badge.
    expect(testId(root, "device-approval-result")!.findAllByType("svg")).toHaveLength(1);

    expect(calls).toHaveLength(2);
    expect(calls[0]?.url).toBe("/api/auth/device?user_code=ABCDEFGH");
    expect(calls[0]?.init.method).toBe("GET");
    expect(calls[0]?.init.credentials).toBe("include");
    expect(calls[0]?.init.cache).toBe("no-store");
    expect(calls[0]?.init.referrerPolicy).toBe("no-referrer");
    expect(calls[1]?.url).toBe("/api/auth/device/approve");
    expect(calls[1]?.init.method).toBe("POST");
    expect(calls[1]?.init.credentials).toBe("include");
    expect(calls[1]?.init.cache).toBe("no-store");
    expect(JSON.parse(String(calls[1]?.init.body))).toEqual({ userCode: "ABCDEFGH" });
    root.unmount();
  });

  test("denies the device with the checked code", async () => {
    const { calls } = stubFetch((url) => {
      if (url.startsWith("/api/auth/device?")) {
        return json({ status: "pending", clientId: "cottage-app" });
      }
      if (url === "/api/auth/device/deny") return json({ status: "denied" });
      return new Response(null, { status: 500 });
    });

    const root = await renderDevice(fakeAuth(SESSION));

    await typeCode(root, "ABCDEFGH");
    await click(root, "Continue");
    await click(root, "Deny device sign-in");

    expect(text(root)).toContain("Denied");
    expect(text(root)).toContain("You can close this window.");
    expect(root.root.findAllByType("button")).toHaveLength(0);
    expect(calls).toHaveLength(2);
    expect(calls[1]?.url).toBe("/api/auth/device/deny");
    expect(calls[1]?.init.method).toBe("POST");
    expect(JSON.parse(String(calls[1]?.init.body))).toEqual({ userCode: "ABCDEFGH" });
    root.unmount();
  });

  test("validates the code length before making a request", async () => {
    const { calls } = stubFetch(() => json({ status: "pending" }));

    const root = await renderDevice(fakeAuth(SESSION));

    const continueButton = () =>
      root.root.findAllByType("button").find((node) => node.props["aria-label"] === "Continue");

    expect(continueButton()?.props.disabled).toBe(true);

    await typeCode(root, "ABC");
    expect(continueButton()?.props.disabled).toBe(true);

    await typeCode(root, "ABCDEFGH");
    expect(continueButton()?.props.disabled).toBe(false);

    await typeCode(root, "ABC");
    await click(root, "Continue");

    expect(text(root)).toContain("Enter the code shown in Cottage");
    const input = root.root
      .findAllByType("input")
      .find((node) => node.props.id === "device-approval-code");
    expect(input?.props["aria-invalid"]).toBe(true);
    expect(input?.props["aria-describedby"]).toBe("device-approval-error");
    const alert = testId(root, "device-approval-error");
    expect(alert.props.tabIndex).toBe(-1);
    expect(calls).toHaveLength(0);
    root.unmount();
  });

  test("maps invalid, expired, decided, rate-limited, and network failures to fixed copy", async () => {
    const cases: ReadonlyArray<{
      readonly label: string;
      readonly respond: () => Response;
      readonly copy: string;
    }> = [
      { label: "invalid", respond: () => new Response(null, { status: 404 }), copy: "isn't valid" },
      { label: "expired", respond: () => new Response(null, { status: 410 }), copy: "expired" },
      {
        label: "decided",
        respond: () => new Response(null, { status: 409 }),
        copy: "already approved or denied"
      },
      {
        label: "rate limited",
        respond: () => new Response(null, { status: 429 }),
        copy: "Too many attempts"
      },
      {
        label: "network",
        respond: () => {
          throw new TypeError("offline");
        },
        copy: "Could not reach the sign-in service"
      }
    ];

    for (const entry of cases) {
      stubFetch(entry.respond);
      const root = await renderDevice(fakeAuth(SESSION));
      await typeCode(root, "ABCDEFGH");
      await click(root, "Continue");

      const rendered = text(root);
      expect(rendered).toContain(entry.copy);
      expect(testId(root, "device-approval-error")).toBeDefined();
      expect(testId(root, "device-approval-request")).toBeUndefined();
      root.unmount();
    }
  });

  test("never renders backend text and treats an unknown failure as generic", async () => {
    stubFetch(() => new Response("internal database exploded", { status: 500 }));

    const root = await renderDevice(fakeAuth(SESSION));
    await typeCode(root, "ABCDEFGH");
    await click(root, "Continue");

    const rendered = text(root);
    expect(rendered).not.toContain("database exploded");
    expect(rendered).toContain("Could not complete that request.");
    root.unmount();
  });

  test("lets an unentitled account approve a device sign-in", async () => {
    const { calls } = stubFetch((url) => {
      if (url.startsWith("/api/auth/device?")) {
        return json({ status: "pending", clientId: "cottage-app" });
      }
      if (url === "/api/auth/device/approve") return json({ status: "approved" });
      return new Response(null, { status: 500 });
    });

    const root = await renderDevice(fakeAuth(UNENTITLED_SESSION));

    expect(testId(root, "device-approval-card")).toBeDefined();
    expect(text(root)).toContain("person@example.test");
    expect(text(root)).not.toContain("cannot run inference yet");

    await typeCode(root, "ABCDEFGH");
    await click(root, "Continue");
    await click(root, "Approve device sign-in");

    expect(text(root)).toContain("Approved");
    expect(calls).toHaveLength(2);
    expect(calls[1]?.url).toBe("/api/auth/device/approve");
    root.unmount();
  });

  test("announces the sign-in code one character at a time", async () => {
    stubFetch(() => json({ status: "pending", clientId: "cottage-app" }));
    const root = await renderDevice(fakeAuth(SESSION));

    await typeCode(root, "ABCDEFGH");
    await click(root, "Continue");

    const request = testId(root, "device-approval-request");
    expect(request).toBeDefined();

    // The visual form is decorative for assistive technology: `ABCD-EFGH` read
    // as a word is ambiguous, so the spaced form is what gets announced.
    const code = request!.findAllByType("code")[0];
    expect(code?.props["aria-hidden"]).toBe("true");
    expect(renderedText(code!)).toBe("ABCD-EFGH");

    const spoken = request!.findAll(
      (node) => node.type === "p" && node.props.className === "m1-sr-only"
    );
    expect(spoken).toHaveLength(1);
    expect(renderedText(spoken[0]!)).toBe("Sign-in code: A, B, C, D, E, F, G, H.");
    root.unmount();
  });

  test("names both decisions and says what each one does", async () => {
    stubFetch(() => json({ status: "pending", clientId: "cottage-app" }));
    const root = await renderDevice(fakeAuth(SESSION));

    await typeCode(root, "ABCDEFGH");
    await click(root, "Continue");

    expect(renderedText(testId(root, "device-approval-request")!)).toContain(
      "Approving signs the device in to this account; denying keeps it signed out."
    );

    const approve = root.root
      .findAllByType("button")
      .find((node) => node.props["aria-label"] === "Approve device sign-in");
    const deny = root.root
      .findAllByType("button")
      .find((node) => node.props["aria-label"] === "Deny device sign-in");

    // The accessible name keeps the visible label (Label in Name), and adds the
    // object so "Approve" alone is not ambiguous next to its sibling.
    expect(renderedText(approve!)).toBe("Approve");
    expect(renderedText(deny!)).toBe("Deny");
    expect(String(approve?.props["aria-label"])).toContain("Approve");
    expect(String(deny?.props["aria-label"])).toContain("Deny");
    // The safe choice holds focus; Enter must not approve.
    expect(deny?.props.autoFocus).toBe(true);
    expect(approve?.props.autoFocus).toBeUndefined();
    root.unmount();
  });

  test("a wrong code is announced, keeps focus in the input, and points at the error", async () => {
    stubFetch(() => new Response(null, { status: 404 }));
    const mock = focusMock();
    let root!: ReactTestRenderer;
    let mounted = false;

    try {
      await act(async () => {
        root = create(<DeviceApproval auth={fakeAuth(SESSION)} />, {
          createNodeMock: mock.createNodeMock
        });
      });
      mounted = true;
      await flush();

      await typeCode(root, "ABCDEFGH");
      await click(root, "Continue");

      const error = testId(root, "device-approval-error");
      expect(error).toBeDefined();
      expect(error.props.role).toBe("alert");
      expect(renderedText(error)).toContain("That code isn't valid.");

      const input = root.root
        .findAllByType("input")
        .find((node) => node.props.id === "device-approval-code");
      expect(input?.props["aria-invalid"]).toBe(true);
      expect(input?.props["aria-describedby"]).toBe("device-approval-error");

      // The correction happens in the input, so the page does not move focus
      // away from it to a paragraph the user would have to leave.
      expect(mock.focused.at(-1)).toBe("device-approval-code");
    } finally {
      if (mounted) act(() => root.unmount());
    }
  });

  test("an expired code says the code expired and what to do next", async () => {
    stubFetch(() => new Response(null, { status: 410 }));
    const root = await renderDevice(fakeAuth(SESSION));

    await typeCode(root, "ABCDEFGH");
    await click(root, "Continue");

    expect(renderedText(testId(root, "device-approval-error")!)).toContain(
      "That code expired. Start a new sign-in from Cottage."
    );
    expect(testId(root, "device-approval-request")).toBeUndefined();
    root.unmount();
  });

  test("a stalled code check admits it and offers a way out", async () => {
    stubFetch(() => new Promise(() => {}));
    const root = await renderDevice(fakeAuth(SESSION), 60);

    await typeCode(root, "ABCDEFGH");
    await click(root, "Continue");
    expect(testId(root, "device-approval-slow")).toBeUndefined();

    await flush(80);
    const slow = testId(root, "device-approval-slow");
    expect(slow).toBeDefined();
    expect(slow.props.role).toBe("status");
    expect(renderedText(slow)).toContain(
      "This is taking longer than usual. The code has not been checked yet."
    );
    expect(
      root.root.findAllByType("button").some((node) => renderedText(node).trim() === "Reload")
    ).toBe(true);
    root.unmount();
  });

  test("a stalled decision admits it and offers a way out", async () => {
    stubFetch((url) => {
      if (url.startsWith("/api/auth/device?")) {
        return json({ status: "pending", clientId: "cottage-app" });
      }
      return new Promise(() => {});
    });
    const root = await renderDevice(fakeAuth(SESSION), 60);

    await typeCode(root, "ABCDEFGH");
    await click(root, "Continue");
    await click(root, "Approve device sign-in");
    expect(testId(root, "device-approval-slow")).toBeUndefined();

    await flush(80);
    const slow = testId(root, "device-approval-slow");
    expect(slow.props.role).toBe("status");
    expect(renderedText(slow)).toContain(
      "This is taking longer than usual. The sign-in service has not answered yet."
    );
    expect(
      root.root.findAllByType("button").some((node) => renderedText(node).trim() === "Reload")
    ).toBe(true);
    root.unmount();
  });

  test("says it is still checking the signed-in account instead of inventing one", async () => {
    stubFetch(() => json({ status: "pending", clientId: "cottage-app" }));
    const base = fakeAuth(SESSION);
    let reads = 0;
    const auth: AuthPort = {
      ...base,
      getSession: () => {
        reads += 1;
        if (reads === 1) return Promise.resolve(SESSION);
        return new Promise(() => {});
      }
    };

    const root = await renderDevice(auth);

    expect(renderedText(testId(root, "device-approval-email")!)).toBe(
      "Checking the signed-in account…"
    );
    root.unmount();
  });

  test("an unreadable account says 'your account' rather than showing nothing", async () => {
    stubFetch(() => json({ status: "pending", clientId: "cottage-app" }));
    const base = fakeAuth(SESSION);
    let reads = 0;
    const auth: AuthPort = {
      ...base,
      getSession: () => {
        reads += 1;
        if (reads === 1) return Promise.resolve(SESSION);
        return Promise.reject(new Error("session read failed"));
      }
    };

    const root = await renderDevice(auth);

    expect(renderedText(testId(root, "device-approval-email")!)).toBe("your account");
    expect(text(root)).not.toContain("session read failed");
    root.unmount();
  });

  test("the result takes focus and says what it means for the device", async () => {
    stubFetch((url) => {
      if (url.startsWith("/api/auth/device?")) {
        return json({ status: "pending", clientId: "cottage-app" });
      }
      return json({ status: "approved" });
    });
    const mock = focusMock();
    const restoreDocument = useFakeDocument(mock.active);
    let root!: ReactTestRenderer;
    let mounted = false;

    try {
      await act(async () => {
        root = create(<DeviceApproval auth={fakeAuth(SESSION)} />, {
          createNodeMock: mock.createNodeMock
        });
      });
      mounted = true;
      await flush();

      await typeCode(root, "ABCDEFGH");
      await click(root, "Continue");
      await click(root, "Approve device sign-in");

      const outcome = testId(root, "device-approval-outcome");
      expect(outcome).toBeDefined();
      expect(outcome.props["aria-label"]).toBe("Sign-in approved");
      expect(renderedText(outcome)).toContain("This device can now open Cottage.");
      expect(renderedText(outcome)).toContain("You can close this window.");
      expect(mock.focused.at(-1)).toBe("device-approval-outcome");
    } finally {
      if (mounted) act(() => root.unmount());
      restoreDocument();
    }
  });

  test("focus lands on the page, and returns to it when the document comes back", async () => {
    stubFetch(() => json({ status: "pending", clientId: "cottage-app" }));
    const mock = focusMock();
    const restoreDocument = useFakeDocument(mock.active);
    const fakeWindow = useFakeWindow();
    const focusedLabel = (): string | undefined => mock.active.current?.label;
    let root!: ReactTestRenderer;
    let mounted = false;

    try {
      await act(async () => {
        root = create(<DeviceApproval auth={fakeAuth(SESSION)} />, {
          createNodeMock: mock.createNodeMock
        });
      });
      mounted = true;
      await flush();

      // The page, not the document, holds focus on arrival.
      expect(focusedLabel()).toBe("device-approval-page");

      // Back from the back/forward cache with focus on the document.
      mock.active.current = null;
      act(() => fakeWindow.dispatch("pageshow"));
      expect(focusedLabel()).toBe("device-approval-page");

      // A control the user is already on is never pulled away.
      mock.active.current = { label: "device-approval-code", focus: () => {} };
      act(() => fakeWindow.dispatch("pageshow"));
      expect(focusedLabel()).toBe("device-approval-code");
    } finally {
      if (mounted) act(() => root.unmount());
      fakeWindow.restore();
      restoreDocument();
    }
  });
});
