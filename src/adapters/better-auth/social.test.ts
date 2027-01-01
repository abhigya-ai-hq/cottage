import { afterEach, expect, test } from "bun:test";
import type { AuthFetch } from "./http";
import {
  createGoogleSignInClient,
  GOOGLE_STATE_STORAGE_KEY,
  OAUTH_ERROR_PARAM,
  OAUTH_RETURN_PARAM,
  readGoogleReturn,
  SOCIAL_FAILED_MESSAGE,
  SOCIAL_UNAVAILABLE_MESSAGE,
  SocialSignInFailure,
  SocialUnavailableFailure
} from "./social";

const originalWindow = (globalThis as { window?: unknown }).window;

afterEach(() => {
  (globalThis as { window?: unknown }).window = originalWindow;
});

interface FetchCall {
  readonly url: string;
  readonly init: RequestInit;
}

function stubFetch(handler: (call: FetchCall) => Response | Promise<Response>): {
  calls: FetchCall[];
  fetch: AuthFetch;
} {
  const calls: FetchCall[] = [];
  return {
    calls,
    fetch: async (url, init = {}) => {
      const call = { url, init };
      calls.push(call);
      return handler(call);
    }
  };
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" }
  });
}

interface StorageFaults {
  /** Every access throws, like a sandboxed or blocked store. */
  readonly throws?: boolean;
  /** Writes appear to succeed and are then dropped, like a full store. */
  readonly dropsWrites?: boolean;
}

function fakeStorage(faults: StorageFaults = {}, initial: Record<string, string> = {}): Storage {
  const data = new Map<string, string>(Object.entries(initial));
  const storage = {
    getItem(key: string): string | null {
      if (faults.throws) throw new DOMException("blocked");
      return data.get(key) ?? null;
    },
    setItem(key: string, value: string): void {
      if (faults.throws) throw new DOMException("blocked");
      if (faults.dropsWrites) return;
      data.set(key, value);
    },
    removeItem(key: string): void {
      if (faults.throws) throw new DOMException("blocked");
      data.delete(key);
    }
  };
  return storage as unknown as Storage;
}

interface InstalledWindow {
  readonly replaced: unknown[][];
  readonly assigned: string[];
  readonly storage: Storage;
}

function installWindow(href: string, storage: Storage = fakeStorage()): InstalledWindow {
  const replaced: unknown[][] = [];
  const assigned: string[] = [];
  const url = new URL(href);

  // The fake address bar follows `replaceState` so a second read sees the
  // stripped URL, exactly as a browser would.
  const location = {
    href,
    origin: url.origin,
    pathname: url.pathname,
    search: url.search,
    assign(next: string): void {
      assigned.push(next);
    }
  };

  (globalThis as { window?: unknown }).window = {
    location,
    history: {
      state: null,
      replaceState: (...args: unknown[]) => {
        replaced.push(args);
        const next = args[2];
        if (typeof next === "string") location.href = new URL(next, url.origin).href;
      }
    },
    sessionStorage: storage
  };

  return { replaced, assigned, storage };
}

/** A page load that carries a Google return leg, with `expected` already stored. */
function installReturn(
  returned: string | null,
  expected: string | null,
  options: { readonly error?: string; readonly faults?: StorageFaults } = {}
): InstalledWindow {
  const params = new URLSearchParams();
  if (returned !== null) params.set(OAUTH_RETURN_PARAM, returned);
  if (options.error !== undefined) params.set(OAUTH_ERROR_PARAM, options.error);
  const query = params.toString();

  const initial: Record<string, string> =
    expected === null ? {} : { [GOOGLE_STATE_STORAGE_KEY]: expected };

  return installWindow(
    `https://app.test/${query === "" ? "" : `?${query}`}`,
    fakeStorage(options.faults ?? {}, initial)
  );
}

async function expectStartFailure(promise: Promise<unknown>): Promise<void> {
  let caught: unknown;
  try {
    await promise;
  } catch (error) {
    caught = error;
  }

  expect(caught).toBeInstanceOf(SocialSignInFailure);
  expect((caught as SocialSignInFailure).message).toBe(SOCIAL_FAILED_MESSAGE);
}

test("begin asks for a Google authorization URL and navigates to it", async () => {
  const installed = installWindow("https://app.test/device?user_code=ABCD-EFGH");
  const { calls, fetch } = stubFetch(() =>
    json({ url: "https://accounts.google.test/o/oauth2/v2/auth?client_id=x", redirect: true })
  );

  await createGoogleSignInClient({ baseUrl: "/api/auth", fetch }).begin();

  expect(calls).toHaveLength(1);
  expect(calls[0]?.url).toBe("/api/auth/sign-in/social");
  expect(calls[0]?.init.method).toBe("POST");
  expect(calls[0]?.init.credentials).toBe("include");
  expect(calls[0]?.init.cache).toBe("no-store");
  expect(calls[0]?.init.redirect).toBe("error");

  const body = JSON.parse(String(calls[0]?.init.body)) as {
    provider: string;
    callbackURL: string;
    errorCallbackURL: string;
  };
  expect(body.provider).toBe("google");

  // The redirect target is this origin and this path, never a configured host,
  // so the cookie stays first-party and a preview deployment returns to itself.
  const callback = new URL(body.callbackURL);
  expect(callback.origin).toBe("https://app.test");
  expect(callback.pathname).toBe("/device");
  expect(callback.searchParams.get("user_code")).toBe("ABCD-EFGH");

  const nonce = callback.searchParams.get(OAUTH_RETURN_PARAM);
  expect(nonce).not.toBeNull();
  expect((nonce ?? "").length).toBeGreaterThanOrEqual(32);

  // The error leg carries the same nonce, so a cancel is verified too.
  expect(body.errorCallbackURL).toBe(body.callbackURL);
  expect(installed.storage.getItem(GOOGLE_STATE_STORAGE_KEY)).toBe(nonce);
  expect(installed.assigned).toEqual(["https://accounts.google.test/o/oauth2/v2/auth?client_id=x"]);
});

test("begin carries a referral code on the return leg through the provider round trip", async () => {
  const installed = installWindow("https://app.test/?utm=x");
  const { calls, fetch } = stubFetch(() =>
    json({ url: "https://accounts.google.test/o/oauth2/v2/auth" })
  );

  await createGoogleSignInClient({ baseUrl: "/api/auth", fetch }).begin({
    referralCode: "FRIEND_42"
  });

  const body = JSON.parse(String(calls[0]?.init.body)) as { callbackURL: string };
  const callback = new URL(body.callbackURL);
  expect(callback.searchParams.get("ref")).toBe("FRIEND_42");
  expect(callback.searchParams.get("utm")).toBe("x");
  expect(installed.assigned).toEqual(["https://accounts.google.test/o/oauth2/v2/auth"]);
});

test("begin drops an invalid referral code from the return leg", async () => {
  installWindow("https://app.test/?ref=STALE");
  const { calls, fetch } = stubFetch(() =>
    json({ url: "https://accounts.google.test/o/oauth2/v2/auth" })
  );

  await createGoogleSignInClient({ baseUrl: "/api/auth", fetch }).begin({
    referralCode: "bad code!"
  });

  const body = JSON.parse(String(calls[0]?.init.body)) as { callbackURL: string };
  expect(new URL(body.callbackURL).searchParams.has("ref")).toBe(false);
});

test("begin drops an existing return-leg ref when no valid code is supplied", async () => {
  installWindow("https://app.test/?ref=STALE");
  const { calls, fetch } = stubFetch(() =>
    json({ url: "https://accounts.google.test/o/oauth2/v2/auth" })
  );

  await createGoogleSignInClient({ baseUrl: "/api/auth", fetch }).begin();

  const body = JSON.parse(String(calls[0]?.init.body)) as { callbackURL: string };
  expect(new URL(body.callbackURL).searchParams.has("ref")).toBe(false);
});

test("each start in one tab mints a new nonce", async () => {
  // One window, so this proves freshness within a tab rather than across tabs:
  // an existing stored nonce must not be reused by a second start.
  const installed = installWindow("https://app.test/");
  const nonces: string[] = [];
  const stored: (string | null)[] = [];
  const fetch: AuthFetch = async (_url, init = {}) => {
    const body = JSON.parse(String(init.body)) as { readonly callbackURL: string };
    const nonce = new URL(body.callbackURL).searchParams.get(OAUTH_RETURN_PARAM);
    if (nonce !== null) nonces.push(nonce);
    stored.push(installed.storage.getItem(GOOGLE_STATE_STORAGE_KEY));
    return json({ url: "https://accounts.google.test/auth" });
  };

  for (let attempt = 0; attempt < 4; attempt += 1) {
    await createGoogleSignInClient({ baseUrl: "/api/auth", fetch }).begin();
  }

  expect(nonces).toHaveLength(4);
  expect(new Set(nonces).size).toBe(4);
  // The store always holds the nonce of the start that just ran.
  expect(stored).toEqual(nonces);
});

test("refuses to start when the nonce cannot be stored", async () => {
  const installed = installWindow("https://app.test/", fakeStorage({ throws: true }));
  const { calls, fetch } = stubFetch(() => json({ url: "https://accounts.google.test/auth" }));

  await expectStartFailure(createGoogleSignInClient({ baseUrl: "/api/auth", fetch }).begin());

  expect(calls).toHaveLength(0);
  expect(installed.assigned).toHaveLength(0);
});

test("refuses to start when the store silently drops the write", async () => {
  installWindow("https://app.test/", fakeStorage({ dropsWrites: true }));
  const { calls, fetch } = stubFetch(() => json({ url: "https://accounts.google.test/auth" }));

  await expectStartFailure(createGoogleSignInClient({ baseUrl: "/api/auth", fetch }).begin());

  expect(calls).toHaveLength(0);
});

test("refuses to start from an origin that cannot present the cookie", async () => {
  installWindow("tauri://localhost/");
  const { calls, fetch } = stubFetch(() => json({ url: "https://accounts.google.test/auth" }));

  await expectStartFailure(createGoogleSignInClient({ baseUrl: "/api/auth", fetch }).begin());

  expect(calls).toHaveLength(0);
});

test("refuses a failed start without carrying the service's text", async () => {
  installWindow("https://app.test/");
  const { fetch } = stubFetch(() => json({ message: "Google is not configured here" }, 500));

  await expectStartFailure(createGoogleSignInClient({ baseUrl: "/api/auth", fetch }).begin());
});

test("a 404 provider-not-found is its own failure, not a retry", async () => {
  installWindow("https://app.test/");
  const { fetch } = stubFetch(() => json({ code: "PROVIDER_NOT_FOUND" }, 404));

  let caught: unknown;
  try {
    await createGoogleSignInClient({ baseUrl: "/api/auth", fetch }).begin();
  } catch (error) {
    caught = error;
  }

  expect(caught).toBeInstanceOf(SocialUnavailableFailure);
  expect((caught as SocialUnavailableFailure).message).toBe(SOCIAL_UNAVAILABLE_MESSAGE);
});

test("refuses a response with no authorization URL", async () => {
  installWindow("https://app.test/");
  const { fetch } = stubFetch(() => json({ redirect: true }));

  await expectStartFailure(createGoogleSignInClient({ baseUrl: "/api/auth", fetch }).begin());
});

test("refuses an authorization URL that is not an http(s) navigation target", async () => {
  installWindow("https://app.test/");
  const { fetch } = stubFetch(() => json({ url: "javascript:alert(1)" }));

  await expectStartFailure(createGoogleSignInClient({ baseUrl: "/api/auth", fetch }).begin());
});

test("an https page is never sent to a plaintext authorization endpoint", async () => {
  installWindow("https://app.test/");
  const { calls, fetch } = stubFetch(() =>
    json({ url: "http://accounts.google.test/o/oauth2/v2/auth" })
  );

  await expectStartFailure(createGoogleSignInClient({ baseUrl: "/api/auth", fetch }).begin());

  expect(calls).toHaveLength(1);
});

test("an http page may still use a plaintext authorization endpoint in development", async () => {
  const installed = installWindow("http://localhost:5173/");
  const { fetch } = stubFetch(() => json({ url: "http://accounts.google.test/o/oauth2/v2/auth" }));

  await createGoogleSignInClient({ baseUrl: "/api/auth", fetch }).begin();

  expect(installed.assigned).toEqual(["http://accounts.google.test/o/oauth2/v2/auth"]);
});

test("a network failure is the neutral message and clears the nonce", async () => {
  const installed = installWindow("https://app.test/");
  const fetch: AuthFetch = async () => {
    throw new TypeError("Failed to fetch");
  };

  await expectStartFailure(createGoogleSignInClient({ baseUrl: "/api/auth", fetch }).begin());

  expect(installed.storage.getItem(GOOGLE_STATE_STORAGE_KEY)).toBeNull();
  expect(installed.assigned).toHaveLength(0);
});

test("a matching return leg completes and leaves nothing behind", () => {
  const installed = installReturn("nonce-1", "nonce-1");

  expect(readGoogleReturn()).toEqual({ kind: "completed" });

  expect(installed.storage.getItem(GOOGLE_STATE_STORAGE_KEY)).toBeNull();
  expect(installed.replaced).toHaveLength(1);
  expect(installed.replaced[0]?.[2]).toBe("/");
  // The leg is single-use: a reload cannot replay it.
  expect(readGoogleReturn()).toEqual({ kind: "none" });
});

test("a declined consent screen is its own outcome", () => {
  installReturn("nonce-1", "nonce-1", { error: "access_denied" });

  expect(readGoogleReturn()).toEqual({ kind: "cancelled" });
});

test("the decline code is matched case-insensitively", () => {
  installReturn("nonce-1", "nonce-1", { error: "ACCESS_DENIED" });

  expect(readGoogleReturn()).toEqual({ kind: "cancelled" });
});

test("any other service error is the neutral outcome", () => {
  installReturn("nonce-1", "nonce-1", { error: "signup_disabled" });

  expect(readGoogleReturn()).toEqual({ kind: "failed" });
});

test("a missing stored nonce rejects the return leg", () => {
  const installed = installReturn("nonce-1", null);

  expect(readGoogleReturn()).toEqual({ kind: "rejected" });
  // A refused leg leaves the address bar immediately; a refresh cannot retry it.
  expect(installed.replaced).toHaveLength(1);
});

test("a mismatched nonce rejects the return leg", () => {
  installReturn("nonce-1", "nonce-2");

  expect(readGoogleReturn()).toEqual({ kind: "rejected" });
});

test("an empty nonce rejects the return leg", () => {
  installReturn("", "");

  expect(readGoogleReturn()).toEqual({ kind: "rejected" });
});

test("a state check failure outranks the reported error", () => {
  installReturn("nonce-1", "nonce-2", { error: "access_denied" });

  expect(readGoogleReturn()).toEqual({ kind: "rejected" });
});

test("an unreadable store rejects the return leg", () => {
  installReturn("nonce-1", "nonce-1", { faults: { throws: true } });

  expect(readGoogleReturn()).toEqual({ kind: "rejected" });
});

test("a page load with no return leg is left alone", () => {
  const installed = installWindow("https://app.test/?reset-password=abc");

  expect(readGoogleReturn()).toEqual({ kind: "none" });
  expect(installed.replaced).toHaveLength(0);
});

test("stripping the return leg keeps the query it arrived with", () => {
  const installed = installWindow(
    "https://app.test/device?user_code=ABCD-EFGH&oauth=nonce-1",
    fakeStorage({}, { [GOOGLE_STATE_STORAGE_KEY]: "nonce-1" })
  );

  expect(readGoogleReturn()).toEqual({ kind: "completed" });
  expect(installed.replaced[0]?.[2]).toBe("/device?user_code=ABCD-EFGH");
});

test("a page with no window reports no return leg", () => {
  (globalThis as { window?: unknown }).window = undefined;

  expect(readGoogleReturn()).toEqual({ kind: "none" });
});
