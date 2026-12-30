import { afterEach, expect, test } from "bun:test";
import { StrictMode } from "react";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { AuthFailure, type AuthPort, type AuthSession } from "@/ports/auth";
import {
  GOOGLE_STATE_STORAGE_KEY,
  OAUTH_ERROR_PARAM,
  OAUTH_RETURN_PARAM,
  SOCIAL_CANCELLED_MESSAGE,
  SOCIAL_FAILED_MESSAGE
} from "@/adapters/better-auth/social";
import { useM1Auth, type M1Auth } from "./useM1Auth";
import type { OfflineSessionStore } from "./offlineSession";

const originalWindow = (globalThis as { window?: unknown }).window;

afterEach(() => {
  (globalThis as { window?: unknown }).window = originalWindow;
});

function auth(session: AuthSession | null): AuthPort {
  return {
    getSession: async () => session,
    mintToken: async () => "not-used-in-session-mode",
    signIn: async () => {},
    signUp: async () => ({ sessionCreated: true }),
    sendVerificationEmail: async () => {},
    signOut: async () => {}
  };
}

async function flush(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
  await new Promise((resolve) => setTimeout(resolve, 0));
}

function installWindow(search: string, storage?: Storage): unknown[][] {
  const replaced: unknown[][] = [];
  (globalThis as { window?: unknown }).window = {
    location: { href: `https://app.test/${search}`, search },
    history: {
      state: null,
      replaceState: (...args: unknown[]) => {
        replaced.push(args);
      }
    },
    ...(storage === undefined ? {} : { sessionStorage: storage })
  };
  return replaced;
}

interface StorageFaults {
  readonly throws?: boolean;
}

function fakeStorage(initial: Record<string, string> = {}, faults: StorageFaults = {}): Storage {
  const data = new Map<string, string>(Object.entries(initial));
  const storage = {
    getItem(key: string): string | null {
      if (faults.throws) throw new DOMException("blocked");
      return data.get(key) ?? null;
    },
    setItem(key: string, value: string): void {
      if (faults.throws) throw new DOMException("blocked");
      data.set(key, value);
    },
    removeItem(key: string): void {
      if (faults.throws) throw new DOMException("blocked");
      data.delete(key);
    }
  };
  return storage as unknown as Storage;
}

/** A Google return leg on the page URL, with the nonce this tab stored. */
function installGoogleReturn(
  returned: string,
  stored: string | null,
  options: { readonly error?: string } = {}
): unknown[][] {
  const params = new URLSearchParams({ [OAUTH_RETURN_PARAM]: returned });
  if (options.error !== undefined) params.set(OAUTH_ERROR_PARAM, options.error);
  return installWindow(
    `?${params}`,
    fakeStorage(stored === null ? {} : { [GOOGLE_STATE_STORAGE_KEY]: stored })
  );
}

/**
 * A port whose session survives until it is signed out, like the cookie the
 * callback sets. `signOutThrows` and `signOutKeepsSession` model the two ways a
 * sign-out can fail to drop it.
 */
function revokingAuth(session: AuthSession | null): {
  port: AuthPort;
  state: {
    session: AuthSession | null;
    signOuts: number;
    signOutThrows: boolean;
    signOutKeepsSession: boolean;
  };
} {
  const state = {
    session,
    signOuts: 0,
    signOutThrows: false,
    signOutKeepsSession: false
  };
  const port: AuthPort = {
    getSession: async () => state.session,
    mintToken: async () => "not-used-in-session-mode",
    signIn: async () => {},
    signUp: async () => ({ sessionCreated: true }),
    sendVerificationEmail: async () => {},
    signOut: async () => {
      state.signOuts += 1;
      if (state.signOutThrows) throw new Error("Failed to fetch");
      if (!state.signOutKeepsSession) state.session = null;
    }
  };
  return { port, state };
}

async function retry(): Promise<void> {
  await act(async () => {
    latest?.retry();
    await flush();
  });
}

let latest: M1Auth | null = null;

function Probe({
  port,
  sessionOnly = true,
  offlineSession
}: {
  port: AuthPort;
  sessionOnly?: boolean;
  offlineSession?: import("./offlineSession").OfflineSessionStore;
}) {
  latest = useM1Auth(port, {
    sessionOnly,
    ...(offlineSession === undefined ? {} : { offlineSession })
  });
  return null;
}

async function mount(
  port: AuthPort,
  options: {
    readonly sessionOnly?: boolean;
    readonly offlineSession?: import("./offlineSession").OfflineSessionStore;
  } = {}
): Promise<ReactTestRenderer> {
  latest = null;
  let tree!: ReactTestRenderer;
  await act(async () => {
    tree = create(<Probe port={port} {...options} />);
    await flush();
  });
  return tree;
}

async function mountStrict(port: AuthPort): Promise<ReactTestRenderer> {
  latest = null;
  let tree!: ReactTestRenderer;
  await act(async () => {
    tree = create(
      <StrictMode>
        <Probe port={port} />
      </StrictMode>
    );
    await flush();
  });
  return tree;
}

test("a reset link opened from a signed-in session leaves the address bar", async () => {
  const replaced = installWindow("?reset-password=abc");
  const tree = await mount(auth({ userId: "user-1", entitled: true }));

  expect(latest?.status).toBe("signed-in");
  expect(replaced).toHaveLength(1);

  await act(async () => {
    tree.unmount();
  });
});

test("a signed-out page keeps the reset token for the gate to read", async () => {
  const replaced = installWindow("?reset-password=abc");
  const tree = await mount(auth(null));

  expect(latest?.status).toBe("signed-out");
  // The gate reads the token during render and holds it; stripping here would
  // make a reload after a transient failure unable to retry.
  expect(replaced).toHaveLength(0);

  await act(async () => {
    tree.unmount();
  });
});

test("a verified Google round trip signs in with nothing to report", async () => {
  installGoogleReturn("nonce-1", "nonce-1");
  const tree = await mount(auth({ userId: "user-1", entitled: true }));

  expect(latest?.status).toBe("signed-in");
  expect(latest?.message).toBeNull();

  await act(async () => {
    tree.unmount();
  });
});

test("a verified round trip that restored no session reports the neutral failure", async () => {
  installGoogleReturn("nonce-1", "nonce-1");
  const tree = await mount(auth(null));

  expect(latest?.status).toBe("signed-out");
  expect(latest?.message).toBe(SOCIAL_FAILED_MESSAGE);

  await act(async () => {
    tree.unmount();
  });
});

test("a declined consent screen has its own line", async () => {
  installGoogleReturn("nonce-1", "nonce-1", { error: "access_denied" });
  const tree = await mount(auth(null));

  expect(latest?.status).toBe("signed-out");
  expect(latest?.message).toBe(SOCIAL_CANCELLED_MESSAGE);

  await act(async () => {
    tree.unmount();
  });
});

test("a service error reads as the neutral failure", async () => {
  installGoogleReturn("nonce-1", "nonce-1", { error: "signup_disabled" });
  const tree = await mount(auth(null));

  expect(latest?.status).toBe("signed-out");
  expect(latest?.message).toBe(SOCIAL_FAILED_MESSAGE);

  await act(async () => {
    tree.unmount();
  });
});

test("a return leg this tab cannot account for drops the session it arrived with", async () => {
  // The callback sets its cookie before this page loads, so a refused leg has
  // to be discarded instead of being presented as a completed sign-in.
  installGoogleReturn("nonce-from-somewhere-else", "nonce-this-tab-stored");
  const { port, state } = revokingAuth({ userId: "user-1", entitled: true });
  const tree = await mount(port);

  expect(state.signOuts).toBe(1);
  expect(state.session).toBeNull();
  expect(latest?.status).toBe("signed-out");
  expect(latest?.message).toBe(SOCIAL_FAILED_MESSAGE);

  await act(async () => {
    tree.unmount();
  });
});

test("a return leg with no stored nonce is refused the same way", async () => {
  installGoogleReturn("nonce-1", null);
  const { port, state } = revokingAuth({ userId: "user-1", entitled: true });
  const tree = await mount(port);

  expect(state.signOuts).toBe(1);
  expect(latest?.status).toBe("signed-out");

  await act(async () => {
    tree.unmount();
  });
});

test("a return leg with an unreadable nonce store is refused", async () => {
  const params = new URLSearchParams({ [OAUTH_RETURN_PARAM]: "nonce-1" });
  installWindow(`?${params}`, fakeStorage({}, { throws: true }));
  const { port, state } = revokingAuth({ userId: "user-1", entitled: true });
  const tree = await mount(port);

  expect(state.signOuts).toBe(1);
  expect(state.session).toBeNull();
  expect(latest?.status).toBe("signed-out");
  expect(latest?.message).toBe(SOCIAL_FAILED_MESSAGE);

  await act(async () => {
    tree.unmount();
  });
});

test("a plain page load carries no Google outcome", async () => {
  installWindow("");
  const tree = await mount(auth(null));

  expect(latest?.status).toBe("signed-out");
  expect(latest?.message).toBeNull();

  await act(async () => {
    tree.unmount();
  });
});

test("StrictMode's second restore reports the same Google outcome", async () => {
  // Reading the return leg takes the nonce out of storage and the query out of
  // the address bar, so the effect's double run must not lose the outcome.
  installGoogleReturn("nonce-1", "nonce-1", { error: "access_denied" });
  const tree = await mountStrict(auth(null));

  expect(latest?.status).toBe("signed-out");
  expect(latest?.message).toBe(SOCIAL_CANCELLED_MESSAGE);

  await act(async () => {
    tree.unmount();
  });
});

test("a refused return leg is applied once, not replayed by a retry", async () => {
  installGoogleReturn("nonce-from-somewhere-else", "nonce-this-tab-stored");
  const { port, state } = revokingAuth({ userId: "user-1", entitled: true });
  const tree = await mount(port);

  expect(state.signOuts).toBe(1);
  expect(latest?.status).toBe("signed-out");

  await retry();

  // `retry` is the same `restore`. A stale refusal must not sign out again:
  // any session recovered in between would be destroyed by the replay.
  expect(state.signOuts).toBe(1);
  expect(latest?.status).toBe("signed-out");
  expect(latest?.message).toBeNull();

  await act(async () => {
    tree.unmount();
  });
});

test("a completed return leg is applied once, not replayed by a retry", async () => {
  installGoogleReturn("nonce-1", "nonce-1");
  const { port, state } = revokingAuth({ userId: "user-1", entitled: true });
  const tree = await mount(port);

  expect(latest?.status).toBe("signed-in");
  expect(latest?.message).toBeNull();

  // The session goes away afterwards, as an expiry would. The next restore
  // must not resurrect the Google copy over the ordinary signed-out gate.
  state.session = null;
  await retry();

  expect(latest?.status).toBe("signed-out");
  expect(latest?.message).not.toBe(SOCIAL_FAILED_MESSAGE);
  expect(latest?.message).toBeNull();

  await act(async () => {
    tree.unmount();
  });
});

test("a sign-out that fails does not claim the callback's session is gone", async () => {
  installGoogleReturn("nonce-1", "nonce-2");
  const { port, state } = revokingAuth({ userId: "user-1", entitled: true });
  state.signOutThrows = true;
  const tree = await mount(port);

  // The cookie is still live, so the gate must not say it was dropped.
  expect(state.signOuts).toBe(1);
  expect(state.session).not.toBeNull();
  expect(latest?.status).toBe("unavailable");
  expect(latest?.message).toBe(SOCIAL_FAILED_MESSAGE);

  await act(async () => {
    tree.unmount();
  });
});

test("a session that outlives a successful sign-out is not dismissed", async () => {
  installGoogleReturn("nonce-1", "nonce-2");
  const { port, state } = revokingAuth({ userId: "user-1", entitled: true });
  state.signOutKeepsSession = true;
  const tree = await mount(port);

  expect(state.signOuts).toBe(1);
  expect(latest?.status).toBe("unavailable");
  expect(latest?.message).toBe(SOCIAL_FAILED_MESSAGE);

  await act(async () => {
    tree.unmount();
  });
});

function cachedIdentity(userId: string, onClear?: () => void): OfflineSessionStore {
  return {
    read: async () => ({
      version: 1,
      userId,
      savedAt: "2026-12-02T12:00:00.000Z"
    }),
    write: async () => {},
    clear: async () => {
      onClear?.();
    }
  };
}

function networkFailurePort(options: { readonly token?: boolean } = {}): AuthPort {
  return {
    getSession: async () => ({ userId: "user-1", entitled: true }),
    mintToken: async () => {
      if (options.token === true) throw new AuthFailure("network");
      return "not-used";
    },
    signIn: async () => {},
    signUp: async () => ({ sessionCreated: true }),
    sendVerificationEmail: async () => {},
    signOut: async () => {}
  };
}

test("a network failure during restore opens the cached identity read-only", async () => {
  const port: AuthPort = {
    ...networkFailurePort(),
    getSession: async () => {
      throw new AuthFailure("network");
    }
  };
  const tree = await mount(port, { offlineSession: cachedIdentity("user-a") });

  expect(latest?.status).toBe("signed-in");
  expect(latest?.userId).toBe("user-a");
  expect(latest?.liveSession).toBe(false);

  await act(async () => {
    tree.unmount();
  });
});

test("a network failure during the token mint opens the cached identity read-only", async () => {
  const tree = await mount(networkFailurePort({ token: true }), {
    sessionOnly: false,
    offlineSession: cachedIdentity("user-1")
  });

  expect(latest?.status).toBe("signed-in");
  expect(latest?.userId).toBe("user-1");
  expect(latest?.liveSession).toBe(false);

  await act(async () => {
    tree.unmount();
  });
});

test("a cached identity for a different account is refused after a live lookup", async () => {
  const tree = await mount(networkFailurePort({ token: true }), {
    sessionOnly: false,
    offlineSession: cachedIdentity("user-a")
  });

  expect(latest?.status).toBe("unavailable");
  expect(latest?.liveSession).not.toBe(false);

  await act(async () => {
    tree.unmount();
  });
});

test("an invalid response or a server error never falls back to the cache", async () => {
  for (const status of [400, 503]) {
    const port: AuthPort = {
      ...networkFailurePort(),
      getSession: async () => {
        throw new AuthFailure("unknown", status);
      }
    };
    const tree = await mount(port, { offlineSession: cachedIdentity("user-a") });
    expect(latest?.status).toBe("unavailable");
    expect(latest?.userId).toBeNull();
    await act(async () => {
      tree.unmount();
    });
  }
});

test("a revoked session signs out and clears the cache", async () => {
  const port: AuthPort = {
    ...networkFailurePort(),
    getSession: async () => {
      throw new AuthFailure("unknown", 401);
    }
  };
  let clears = 0;
  const tree = await mount(port, {
    offlineSession: cachedIdentity("user-a", () => {
      clears += 1;
    })
  });

  expect(latest?.status).toBe("signed-out");
  expect(latest?.userId).toBeNull();
  expect(clears).toBe(1);

  await act(async () => {
    tree.unmount();
  });
});

test("a server-side sign-out clears the cached identity", async () => {
  let clears = 0;
  const tree = await mount(auth(null), {
    offlineSession: cachedIdentity("user-a", () => {
      clears += 1;
    })
  });

  expect(latest?.status).toBe("signed-out");
  expect(clears).toBe(1);

  await act(async () => {
    tree.unmount();
  });
});

test("a live session replaces the cached identity and clears its read-only flag", async () => {
  let online = false;
  const port: AuthPort = {
    ...networkFailurePort(),
    getSession: async () => {
      if (!online) throw new AuthFailure("network");
      return { userId: "user-1", entitled: true };
    }
  };
  const tree = await mount(port, { offlineSession: cachedIdentity("user-a") });
  expect(latest?.liveSession).toBe(false);

  online = true;
  await retry();
  expect(latest?.status).toBe("signed-in");
  expect(latest?.userId).toBe("user-1");
  expect(latest?.liveSession).not.toBe(false);

  await act(async () => {
    tree.unmount();
  });
});

test("sign-out clears the cached identity", async () => {
  const calls: string[] = [];
  const store: OfflineSessionStore = {
    read: async () => null,
    write: async () => {},
    clear: async () => {
      calls.push("clear");
    }
  };
  const tree = await mount(auth({ userId: "user-1", entitled: true }), {
    offlineSession: store
  });

  await act(async () => {
    await latest?.signOut();
    await flush();
  });
  expect(calls).toEqual(["clear"]);

  await act(async () => {
    tree.unmount();
  });
});
