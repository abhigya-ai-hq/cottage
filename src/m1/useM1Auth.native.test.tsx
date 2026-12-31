import { expect, test } from "bun:test";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { NativeDeviceFailure, type NativeDeviceSignIn } from "@/adapters/native/m1DeviceSignIn";
import {
  NativePasswordFailure,
  type NativePasswordSignIn,
  type NativePasswordSignUp
} from "@/adapters/native/m1PasswordSignIn";
import { type NativeOAuthCallbackSource } from "@/adapters/native/m1OAuthCallback";
import {
  mergedAppFocusSource,
  type AppFocusSource,
  visibilityAppFocusSource
} from "@/adapters/native/m1AppFocus";
import { NativeOAuthFailure, type NativeOAuthSignIn } from "@/adapters/native/m1OAuthSignIn";
import type { AuthPort, AuthSession } from "@/ports/auth";
import { cachedSubject, clearToken } from "./token";
import { OAUTH_WAIT_TIMEOUT_MS, useM1Auth, type M1Auth } from "./useM1Auth";

function entitlementToken(_entitled: boolean, marker = "user-1"): string {
  const encode = (value: unknown): string =>
    Buffer.from(JSON.stringify(value)).toString("base64url");
  return `${encode({
    exp: Math.floor(Date.now() / 1000) + 900,
    sub: marker,
    scope: "chat"
  })}.c2lnbmF0dXJl`;
}

function signedOutAuth(): AuthPort {
  return {
    getSession: async () => null,
    mintToken: async () => entitlementToken(true),
    signIn: async () => {},
    signUp: async () => ({ sessionCreated: true }),
    sendVerificationEmail: async () => {},
    signOut: async () => {}
  };
}

let latest: M1Auth | null = null;

type ExtraOptions = {
  nativeOAuth?: NativeOAuthSignIn;
  oauthCallbackSource?: NativeOAuthCallbackSource;
  appFocus?: AppFocusSource;
  openExternal?: (url: string) => Promise<boolean>;
  oauthWaitMs?: number;
  oauthAbandonGraceMs?: number;
};

function Probe({
  auth,
  nativeSignIn,
  nativePassword,
  nativeOAuth,
  oauthCallbackSource,
  appFocus,
  openExternal,
  oauthWaitMs,
  oauthAbandonGraceMs
}: {
  auth: AuthPort;
  nativeSignIn: NativeDeviceSignIn;
  nativePassword?: NativePasswordSignIn;
  nativeOAuth?: NativeOAuthSignIn;
  oauthCallbackSource?: NativeOAuthCallbackSource;
  appFocus?: AppFocusSource;
  openExternal?: (url: string) => Promise<boolean>;
  oauthWaitMs?: number;
  oauthAbandonGraceMs?: number;
}) {
  latest = useM1Auth(auth, {
    nativeSignIn,
    nativePassword,
    ...(nativeOAuth === undefined ? {} : { nativeOAuth }),
    ...(oauthCallbackSource === undefined ? {} : { oauthCallbackSource }),
    ...(appFocus === undefined ? {} : { appFocus }),
    ...(openExternal === undefined ? {} : { openExternal }),
    ...(oauthWaitMs === undefined ? {} : { oauthWaitMs }),
    ...(oauthAbandonGraceMs === undefined ? {} : { oauthAbandonGraceMs })
  });
  return null;
}

async function flush(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
}

/** Waits real time inside act so timer-driven state settles. */
async function settle(ms: number): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, ms));
    await flush();
  });
}

async function mount(
  nativeSignIn: NativeDeviceSignIn,
  nativePassword?: NativePasswordSignIn,
  auth: AuthPort = signedOutAuth(),
  extra: ExtraOptions = {}
): Promise<ReactTestRenderer> {
  latest = null;
  let tree!: ReactTestRenderer;
  await act(async () => {
    tree = create(
      <Probe
        auth={auth}
        nativeSignIn={nativeSignIn}
        nativePassword={nativePassword}
        nativeOAuth={extra.nativeOAuth}
        oauthCallbackSource={extra.oauthCallbackSource}
        appFocus={extra.appFocus ?? silentFocus}
        openExternal={extra.openExternal}
        oauthWaitMs={extra.oauthWaitMs}
        oauthAbandonGraceMs={extra.oauthAbandonGraceMs}
      />
    );
    await flush();
  });
  return tree;
}

/** The device port is present but unused in the password tests. */
const idleDevice: NativeDeviceSignIn = {
  begin: async () => ({
    userCode: "ABCD-EFGH",
    verificationUri: "https://app.cottage.abhigya.ai/device",
    expiresIn: 600,
    interval: 5
  }),
  open: async () => {},
  wait: () => new Promise<AuthSession>(() => {}),
  cancel: async () => {}
};

function passwordPort(overrides: Partial<NativePasswordSignIn> = {}): NativePasswordSignIn {
  let epoch = 0;
  return {
    beginAttempt: async () => {
      epoch += 1;
      return epoch;
    },
    signIn: async () => ({ userId: "user-1", entitled: true }),
    signUp: async () => ({ kind: "session", session: { userId: "user-1", entitled: true } }),
    requestPasswordReset: async () => {},
    ...overrides
  };
}

test("native sign-in waits for approval, then enters the session from the entitlement token", async () => {
  clearToken();
  let approve: ((session: AuthSession) => void) | null = null;
  const nativeSignIn: NativeDeviceSignIn = {
    begin: async () => ({
      userCode: "ABCD-EFGH",
      verificationUri: "https://app.cottage.abhigya.ai/device",
      expiresIn: 600,
      interval: 5
    }),
    open: async () => {},
    wait: () =>
      new Promise<AuthSession>((resolve) => {
        approve = resolve;
      }),
    cancel: async () => {}
  };

  const tree = await mount(nativeSignIn);
  expect(latest?.authMode).toBe("native");
  expect(latest?.status).toBe("signed-out");
  expect(latest?.nativeState).toBe("idle");

  await act(async () => {
    void latest?.beginNativeSignIn();
    await flush();
    await flush();
  });
  expect(latest?.nativeState).toBe("waiting");
  expect(latest?.nativeUserCode).toBe("ABCD-EFGH");
  expect(latest?.nativeVerificationUri).toBe("https://app.cottage.abhigya.ai/device");

  await act(async () => {
    approve?.({ userId: "user-1", entitled: true });
    await flush();
    await flush();
  });
  expect(latest?.nativeState).toBe("idle");
  expect(latest?.status).toBe("signed-in");
  expect(latest?.userId).toBe("user-1");

  await act(async () => {
    tree.unmount();
  });
});

test("approval before the handoff timer does not open the browser", async () => {
  clearToken();
  let opened = 0;
  const nativeSignIn: NativeDeviceSignIn = {
    begin: async () => ({
      userCode: "ABCD-EFGH",
      verificationUri: "https://app.cottage.abhigya.ai/device",
      expiresIn: 600,
      interval: 5
    }),
    open: async () => {
      opened += 1;
    },
    wait: async () => ({ userId: "user-1", entitled: true }),
    cancel: async () => {}
  };

  const tree = await mount(nativeSignIn);
  await act(async () => {
    void latest?.beginNativeSignIn();
    await flush();
    await flush();
  });

  expect(opened).toBe(0);
  expect(latest?.status).toBe("signed-in");

  await act(async () => {
    tree.unmount();
  });
});

test("a stalled browser handoff does not block the code or the poll", async () => {
  clearToken();
  let opened = 0;
  let waited = 0;
  const nativeSignIn: NativeDeviceSignIn = {
    begin: async () => ({
      userCode: "ABCD-EFGH",
      verificationUri: "https://app.cottage.abhigya.ai/device",
      expiresIn: 600,
      interval: 5
    }),
    open: () => {
      opened += 1;
      return new Promise<void>(() => {});
    },
    wait: () => {
      waited += 1;
      return new Promise<AuthSession>(() => {});
    },
    cancel: async () => {}
  };

  const tree = await mount(nativeSignIn);
  await act(async () => {
    void latest?.beginNativeSignIn();
    await flush();
    await flush();
  });

  expect(latest?.nativeState).toBe("waiting");
  expect(latest?.nativeUserCode).toBe("ABCD-EFGH");
  expect(opened).toBe(1);
  expect(waited).toBe(1);

  await act(async () => {
    tree.unmount();
  });
});

test("a rejected browser handoff leaves the code waiting", async () => {
  clearToken();
  const nativeSignIn: NativeDeviceSignIn = {
    begin: async () => ({
      userCode: "ABCD-EFGH",
      verificationUri: "https://app.cottage.abhigya.ai/device",
      expiresIn: 600,
      interval: 5
    }),
    open: async () => {
      throw new Error("no browser");
    },
    wait: () => new Promise<AuthSession>(() => {}),
    cancel: async () => {}
  };

  const tree = await mount(nativeSignIn);
  await act(async () => {
    void latest?.beginNativeSignIn();
    await flush();
    await flush();
  });

  expect(latest?.nativeState).toBe("waiting");
  expect(latest?.nativeUserCode).toBe("ABCD-EFGH");

  await act(async () => {
    tree.unmount();
  });
});

test("cancelling the flow returns to idle without signing in", async () => {
  clearToken();
  let cancelled = 0;
  const nativeSignIn: NativeDeviceSignIn = {
    begin: async () => ({
      userCode: "ABCD-EFGH",
      verificationUri: "https://app.cottage.abhigya.ai/device",
      expiresIn: 600,
      interval: 5
    }),
    open: async () => {},
    wait: () => new Promise<AuthSession>(() => {}),
    cancel: async () => {
      cancelled += 1;
    }
  };

  const tree = await mount(nativeSignIn);
  await act(async () => {
    void latest?.beginNativeSignIn();
    await flush();
    await flush();
  });
  expect(latest?.nativeState).toBe("waiting");

  await act(async () => {
    await latest?.cancelNativeSignIn();
    await flush();
  });
  expect(cancelled).toBeGreaterThanOrEqual(1);
  expect(latest?.nativeState).toBe("idle");
  expect(latest?.status).toBe("signed-out");

  await act(async () => {
    tree.unmount();
  });
});

test("denied device sign-in shows fixed copy and no account", async () => {
  clearToken();
  const nativeSignIn: NativeDeviceSignIn = {
    begin: async () => ({
      userCode: "ABCD-EFGH",
      verificationUri: "https://app.cottage.abhigya.ai/device",
      expiresIn: 600,
      interval: 5
    }),
    open: async () => {},
    wait: () => Promise.reject(new NativeDeviceFailure("denied")),
    cancel: async () => {}
  };

  const tree = await mount(nativeSignIn);
  await act(async () => {
    void latest?.beginNativeSignIn();
    await flush();
    await flush();
  });

  expect(latest?.nativeState).toBe("error");
  expect(latest?.status).toBe("signed-out");
  expect(latest?.userId).toBeNull();
  expect(latest?.message).toBe("Device sign-in was denied in the browser.");

  await act(async () => {
    tree.unmount();
  });
});

function SessionOnlyProbe({ auth }: { auth: AuthPort }) {
  latest = useM1Auth(auth, { sessionOnly: true });
  return null;
}

test("device approval session mode never mints an entitlement token", async () => {
  clearToken();
  let mints = 0;
  const auth: AuthPort = {
    getSession: async () => ({ userId: "user-1", entitled: true }),
    mintToken: async () => {
      mints += 1;
      return entitlementToken(true);
    },
    signIn: async () => {},
    signUp: async () => ({ sessionCreated: true }),
    sendVerificationEmail: async () => {},
    signOut: async () => {}
  };

  let tree!: ReactTestRenderer;
  await act(async () => {
    tree = create(<SessionOnlyProbe auth={auth} />);
    await flush();
  });

  expect(latest?.status).toBe("signed-in");
  expect(latest?.userId).toBe("user-1");
  expect(mints).toBe(0);

  await act(async () => {
    tree.unmount();
  });
});

test("device approval session mode still allows an unentitled account", async () => {
  clearToken();
  let mints = 0;
  const auth: AuthPort = {
    getSession: async () => ({ userId: "user-2", entitled: false }),
    mintToken: async () => {
      mints += 1;
      return entitlementToken(false, "user-2");
    },
    signIn: async () => {},
    signUp: async () => ({ sessionCreated: true }),
    sendVerificationEmail: async () => {},
    signOut: async () => {}
  };

  let tree!: ReactTestRenderer;
  await act(async () => {
    tree = create(<SessionOnlyProbe auth={auth} />);
    await flush();
  });

  expect(latest?.status).toBe("unentitled");
  expect(latest?.userId).toBe("user-2");
  expect(mints).toBe(0);

  await act(async () => {
    tree.unmount();
  });
});

test("password sign-in enters the session from the shell's account id", async () => {
  clearToken();
  let calls: [string, string][] = [];
  const tree = await mount(
    idleDevice,
    passwordPort({
      signIn: async (email, password, attempt) => {
        calls = [...calls, [email, password]];
        expect(attempt).toBe(1);
        return { userId: "user-1", entitled: true };
      }
    })
  );

  expect(latest?.authMode).toBe("native");
  await act(async () => {
    await latest?.signInWithPassword("person@example.test", "correct horse battery");
    await flush();
  });

  expect(calls).toEqual([["person@example.test", "correct horse battery"]]);
  expect(latest?.status).toBe("signed-in");
  expect(latest?.userId).toBe("user-1");
  expect(latest?.email).toBe("person@example.test");
  expect(latest?.message).toBeNull();

  await act(async () => {
    tree.unmount();
  });
});

test("password sign-in failure keeps the gate signed out and rethrows fixed copy", async () => {
  clearToken();
  const tree = await mount(
    idleDevice,
    passwordPort({
      signIn: async () => {
        throw new NativePasswordFailure("invalid-credentials");
      }
    })
  );

  let thrown: unknown = null;
  await act(async () => {
    try {
      await latest?.signInWithPassword("person@example.test", "wrong password");
    } catch (error) {
      thrown = error;
    }
    await flush();
  });

  expect(thrown).toBeInstanceOf(NativePasswordFailure);
  expect((thrown as NativePasswordFailure).code).toBe("invalid-credentials");
  expect(latest?.status).toBe("signed-out");
  expect(latest?.userId).toBeNull();
  expect(latest?.message).toBeNull();

  await act(async () => {
    tree.unmount();
  });
});

test("an unverified password sign-in opens the inbox state instead of a dead end", async () => {
  clearToken();
  const tree = await mount(
    idleDevice,
    passwordPort({
      signIn: async () => {
        throw new NativePasswordFailure("email-unverified");
      }
    })
  );

  let thrown: unknown = null;
  await act(async () => {
    try {
      await latest?.signInWithPassword("person@example.test", "correct horse battery");
    } catch (error) {
      thrown = error;
    }
    await flush();
  });

  // Not a form failure: the address is known and the only next step is mail.
  expect(thrown).toBeNull();
  expect(latest?.status).toBe("verify-email");
  expect(latest?.pendingEmail).toBe("person@example.test");
  expect(latest?.email).toBeNull();
  expect(latest?.userId).toBeNull();

  await act(async () => {
    tree.unmount();
  });
});

test("resending verification calls the native auth port with the pending address", async () => {
  clearToken();
  const sent: string[] = [];
  const auth: AuthPort = {
    ...signedOutAuth(),
    sendVerificationEmail: async (input) => {
      sent.push(input.email);
    }
  };
  const tree = await mount(
    idleDevice,
    passwordPort({
      signIn: async () => {
        throw new NativePasswordFailure("email-unverified");
      }
    }),
    auth
  );

  await act(async () => {
    await latest?.signInWithPassword("person@example.test", "correct horse battery");
    await flush();
  });

  await act(async () => {
    await latest?.resendVerification();
    await flush();
  });

  expect(sent).toEqual(["person@example.test"]);

  await act(async () => {
    tree.unmount();
  });
});

test("a sign-up awaiting verification stores nothing and asks for the inbox", async () => {
  clearToken();
  let mints = 0;
  const auth: AuthPort = {
    ...signedOutAuth(),
    mintToken: async () => {
      mints += 1;
      return entitlementToken(true);
    }
  };
  const tree = await mount(
    idleDevice,
    passwordPort({
      signUp: async (): Promise<NativePasswordSignUp> => ({ kind: "verification-required" })
    }),
    auth
  );

  await act(async () => {
    await latest?.signUpWithPassword("person@example.test", "correct horse battery", "Person");
    await flush();
  });

  expect(mints).toBe(0);
  expect(latest?.status).toBe("verify-email");
  expect(latest?.pendingEmail).toBe("person@example.test");
  expect(latest?.userId).toBeNull();
  expect(latest?.email).toBeNull();

  await act(async () => {
    tree.unmount();
  });
});

test("a verified sign-up enters the session like the device grant does", async () => {
  clearToken();
  const tree = await mount(
    idleDevice,
    passwordPort({
      signUp: async () => ({
        kind: "session",
        session: { userId: "user-1", entitled: true }
      })
    })
  );

  await act(async () => {
    await latest?.signUpWithPassword("person@example.test", "correct horse battery", "Person");
    await flush();
  });

  expect(latest?.status).toBe("signed-in");
  expect(latest?.userId).toBe("user-1");
  expect(latest?.pendingEmail).toBeNull();

  await act(async () => {
    tree.unmount();
  });
});

test("a throttled password sign-in rethrows rate-limited copy", async () => {
  clearToken();
  const tree = await mount(
    idleDevice,
    passwordPort({
      signIn: async () => {
        throw new NativePasswordFailure("rate-limited");
      }
    })
  );

  let thrown: unknown = null;
  await act(async () => {
    try {
      await latest?.signInWithPassword("person@example.test", "correct horse battery");
    } catch (error) {
      thrown = error;
    }
    await flush();
  });

  expect((thrown as NativePasswordFailure).code).toBe("rate-limited");
  expect(latest?.status).toBe("signed-out");

  await act(async () => {
    tree.unmount();
  });
});

test("unmounting and remounting keeps a stored native session", async () => {
  clearToken();
  let stored = true;
  let begins = 0;
  let cancels = 0;
  const auth: AuthPort = {
    ...signedOutAuth(),
    getSession: async () =>
      stored ? { userId: "user-1", entitled: true, email: "person@example.test" } : null
  };
  const password = passwordPort({
    beginAttempt: async () => {
      begins += 1;
      stored = false;
      return begins;
    }
  });
  const nativeOAuth = oauthPort({
    cancel: async () => {
      cancels += 1;
      stored = false;
    }
  });
  const first = await mount(idleDevice, password, auth, { nativeOAuth });

  expect(latest?.status).toBe("signed-in");
  await act(async () => {
    first.unmount();
  });
  // An idle hook has no attempt to abandon, so unmount must not touch the store.
  expect(begins).toBe(0);
  expect(cancels).toBe(0);
  expect(stored).toBe(true);

  const second = await mount(idleDevice, password, auth, { nativeOAuth });
  expect(latest?.status).toBe("signed-in");
  expect(latest?.userId).toBe("user-1");

  await act(async () => {
    second.unmount();
  });
  expect(begins).toBe(0);
  expect(cancels).toBe(0);
});

test("retry keeps the stored native session", async () => {
  clearToken();
  let stored = true;
  let begins = 0;
  let cancels = 0;
  const auth: AuthPort = {
    ...signedOutAuth(),
    getSession: async () => (stored ? { userId: "user-1", entitled: true } : null)
  };
  const tree = await mount(
    idleDevice,
    passwordPort({
      beginAttempt: async () => {
        begins += 1;
        stored = false;
        return begins;
      }
    }),
    auth,
    {
      nativeOAuth: oauthPort({
        cancel: async () => {
          cancels += 1;
          stored = false;
        }
      })
    }
  );

  expect(latest?.status).toBe("signed-in");
  await act(async () => {
    latest?.retry();
    await flush();
  });

  expect(begins).toBe(0);
  expect(cancels).toBe(0);
  expect(stored).toBe(true);
  expect(latest?.status).toBe("signed-in");

  await act(async () => {
    tree.unmount();
  });
});

test("an unmounted gate never mints or enters a late password result", async () => {
  clearToken();
  let mints = 0;
  let begins = 0;
  let resolve!: (session: AuthSession) => void;
  const auth: AuthPort = {
    ...signedOutAuth(),
    mintToken: async () => {
      mints += 1;
      return entitlementToken(true);
    }
  };
  const tree = await mount(
    idleDevice,
    passwordPort({
      beginAttempt: async () => {
        begins += 1;
        return begins;
      },
      signIn: () =>
        new Promise<AuthSession>((done) => {
          resolve = done;
        })
    }),
    auth
  );

  await act(async () => {
    void latest?.signInWithPassword("person@example.test", "correct horse battery");
    await flush();
  });
  // The attempt epoch was taken before the request.
  expect(latest?.status).toBe("signed-out");

  await act(async () => {
    tree.unmount();
  });
  // Unmount takes another epoch, so the in-flight command is stale in Rust.
  expect(begins).toBe(2);
  await act(async () => {
    resolve({ userId: "user-1", entitled: true });
    await flush();
    await flush();
  });

  expect(mints).toBe(0);
  expect(latest?.status).toBe("signed-out");
});

test("a per-render port identity does not cancel an in-flight sign-in", async () => {
  clearToken();
  let resolve!: (session: AuthSession) => void;
  const first = passwordPort({
    signIn: () =>
      new Promise<AuthSession>((done) => {
        resolve = done;
      })
  });
  const tree = await mount(idleDevice, first);

  await act(async () => {
    void latest?.signInWithPassword("person@example.test", "correct horse battery");
    await flush();
  });

  // A new port object arrives while the request is pending.
  await act(async () => {
    tree.update(
      <Probe auth={signedOutAuth()} nativeSignIn={idleDevice} nativePassword={passwordPort()} />
    );
    await flush();
  });

  await act(async () => {
    resolve({ userId: "user-1", entitled: true });
    await flush();
    await flush();
  });

  expect(latest?.status).toBe("signed-in");
  expect(latest?.userId).toBe("user-1");

  await act(async () => {
    tree.unmount();
  });
});

test("a per-render OAuth port identity does not abandon an in-flight Google sign-in", async () => {
  clearToken();
  let cancels = 0;
  const harness = oauthSource();
  const claim = async (): Promise<AuthSession> => ({ userId: "user-1", entitled: true });
  const port = (): NativeOAuthSignIn =>
    oauthPort({
      claim,
      cancel: async () => {
        cancels += 1;
      }
    });
  const open = async (): Promise<boolean> => true;
  const tree = await mount(idleDevice, undefined, signedOutAuth(), {
    nativeOAuth: port(),
    oauthCallbackSource: harness.source,
    openExternal: open
  });

  const flow = latest!.signInWithGoogle();
  await act(async () => {
    await flush();
    await flush();
  });

  // A new port object arrives while the browser leg is open.
  await act(async () => {
    tree.update(
      <Probe
        auth={signedOutAuth()}
        nativeSignIn={idleDevice}
        nativeOAuth={port()}
        oauthCallbackSource={harness.source}
        openExternal={open}
      />
    );
    await flush();
  });

  await act(async () => {
    harness.deliver(`${OAUTH_CALLBACK}?grant=g`);
    await flow;
    await flush();
  });

  // A per-render port must not run the unmount cleanup: no cancel, no dropped
  // commit, and the flow still enters the session.
  expect(cancels).toBe(0);
  expect(latest?.status).toBe("signed-in");
  expect(latest?.userId).toBe("user-1");

  await act(async () => {
    tree.unmount();
  });
});

test("a cancelled attempt is silent, not an error row", async () => {
  clearToken();
  const tree = await mount(
    idleDevice,
    passwordPort({
      signIn: async () => {
        throw new NativePasswordFailure("cancelled");
      }
    })
  );

  await act(async () => {
    await latest?.signInWithPassword("person@example.test", "correct horse battery");
    await flush();
  });

  expect(latest?.status).toBe("signed-out");
  expect(latest?.message).toBeNull();

  await act(async () => {
    tree.unmount();
  });
});

const OAUTH_CALLBACK = "ai.cottage.app://auth/callback";
const APP_LINK = "https://app.cottage.abhigya.ai/api/auth/native/callback";
const OAUTH_URL =
  "https://app.cottage.abhigya.ai/api/auth/native/start?challenge=c&client=cottage-app";

/** No foreground bridge; the platform timeout is the only backstop. */
const silentFocus: AppFocusSource = { watch: async () => () => {} };

/**
 * A document the test controls. The hook only sees the source, so passing this
 * in exercises the same visibility path the shell uses on Android.
 */
function fakeDocument(initial: "visible" | "hidden") {
  const listeners = new Set<() => void>();
  const doc = {
    visibilityState: initial as string,
    addEventListener: (_type: "visibilitychange", listener: () => void) => {
      listeners.add(listener);
    },
    removeEventListener: (_type: "visibilitychange", listener: () => void) => {
      listeners.delete(listener);
    }
  };
  return {
    source: visibilityAppFocusSource(doc),
    set(state: "visible" | "hidden"): void {
      doc.visibilityState = state;
      for (const listener of [...listeners]) listener();
    },
    watching: (): number => listeners.size
  };
}

/** Mounts the Google wait with counters and a controllable document. */
async function mountGoogleFlow(
  options: Omit<
    ExtraOptions,
    "appFocus" | "nativeOAuth" | "oauthCallbackSource" | "openExternal"
  > = {},
  decorate: (source: AppFocusSource) => AppFocusSource = (source) => source
) {
  const claimed: string[] = [];
  let cancels = 0;
  const harness = oauthSource();
  const page = fakeDocument("visible");
  const tree = await mount(idleDevice, undefined, signedOutAuth(), {
    nativeOAuth: oauthPort({
      claim: async (url) => {
        claimed.push(url);
        return { userId: "user-1", entitled: true };
      },
      cancel: async () => {
        cancels += 1;
      }
    }),
    oauthCallbackSource: harness.source,
    appFocus: decorate(page.source),
    openExternal: async () => true,
    ...options
  });
  let thrown: unknown;
  const flow = latest!.signInWithGoogle().catch((error: unknown) => {
    thrown = error;
  });
  await flush();
  await flush();
  return {
    tree,
    page,
    harness,
    claimed,
    flow,
    thrown: () => thrown,
    cancels: () => cancels,
    unmount: () =>
      act(async () => {
        tree.unmount();
      })
  };
}

function focusSource() {
  let handler: ((focused: boolean) => void) | null = null;
  let stops = 0;
  return {
    source: {
      watch: async (next: (focused: boolean) => void) => {
        handler = next;
        return () => {
          handler = null;
          stops += 1;
        };
      }
    } satisfies AppFocusSource,
    blur: () => handler?.(false),
    regain: () => handler?.(true),
    armed: () => handler !== null,
    stops: () => stops
  };
}

function oauthPort(overrides: Partial<NativeOAuthSignIn> = {}): NativeOAuthSignIn {
  return {
    begin: async () => OAUTH_URL,
    // No native auth surface by default; the tests below opt in.
    open: async () => false,
    claim: async () => ({ userId: "user-1", entitled: true }),
    cancel: async () => {},
    ...overrides
  };
}

function oauthSource(launch: string | null = null) {
  let handler: ((url: string) => void) | null = null;
  return {
    source: {
      listen: async (next: (url: string) => void) => {
        handler = next;
        return () => {
          handler = null;
        };
      },
      launchCallback: async () => launch
    } satisfies NativeOAuthCallbackSource,
    deliver: (url: string) => handler?.(url),
    armed: () => handler !== null
  };
}

test("Google prefers the native auth surface and skips the system browser", async () => {
  clearToken();
  const native: string[] = [];
  const opened: string[] = [];
  const harness = oauthSource();
  const tree = await mount(idleDevice, undefined, signedOutAuth(), {
    nativeOAuth: oauthPort({
      begin: async () => OAUTH_URL,
      open: async () => {
        native.push("opened");
        return true;
      }
    }),
    oauthCallbackSource: harness.source,
    openExternal: async (url) => {
      opened.push(url);
      return true;
    }
  });

  const flow = latest!.signInWithGoogle();
  await act(async () => {
    await flush();
    await flush();
  });
  expect(native).toEqual(["opened"]);
  expect(opened).toEqual([]);

  await act(async () => {
    harness.deliver(`${OAUTH_CALLBACK}?grant=opaque-grant`);
    await flow;
    await flush();
  });
  expect(latest?.status).toBe("signed-in");

  await act(async () => {
    tree.unmount();
  });
});

test("Google falls back to the system browser when the platform has no auth surface", async () => {
  clearToken();
  const opened: string[] = [];
  const tree = await mount(idleDevice, undefined, signedOutAuth(), {
    nativeOAuth: oauthPort({ begin: async () => OAUTH_URL, open: async () => false }),
    oauthCallbackSource: oauthSource().source,
    openExternal: async (url) => {
      opened.push(url);
      return true;
    }
  });

  void latest!.signInWithGoogle();
  await act(async () => {
    await flush();
    await flush();
  });
  expect(opened).toEqual([OAUTH_URL]);

  await act(async () => {
    tree.unmount();
  });
});

test("Google begins, opens the URL, claims the callback, then enters the session", async () => {
  clearToken();
  const opened: string[] = [];
  const claimed: string[] = [];
  const harness = oauthSource();
  const tree = await mount(idleDevice, undefined, signedOutAuth(), {
    nativeOAuth: oauthPort({
      begin: async () => OAUTH_URL,
      claim: async (url) => {
        claimed.push(url);
        return { userId: "user-1", entitled: true };
      }
    }),
    oauthCallbackSource: harness.source,
    openExternal: async (url) => {
      opened.push(url);
      return true;
    }
  });

  const flow = latest!.signInWithGoogle();
  await act(async () => {
    await flush();
    await flush();
  });
  expect(opened).toEqual([OAUTH_URL]);
  expect(harness.armed()).toBe(true);
  expect(latest?.status).toBe("signed-out");

  await act(async () => {
    harness.deliver(`${OAUTH_CALLBACK}?grant=opaque-grant`);
    await flow;
    await flush();
  });

  expect(claimed).toEqual([`${OAUTH_CALLBACK}?grant=opaque-grant`]);
  expect(latest?.status).toBe("signed-in");
  expect(latest?.userId).toBe("user-1");
  expect(latest?.message).toBeNull();

  await act(async () => {
    tree.unmount();
  });
});

test("a denied Google callback rethrows the port copy and stays signed out", async () => {
  clearToken();
  let mints = 0;
  const auth: AuthPort = {
    ...signedOutAuth(),
    mintToken: async () => {
      mints += 1;
      return entitlementToken(true);
    }
  };
  const harness = oauthSource();
  const tree = await mount(idleDevice, undefined, auth, {
    nativeOAuth: oauthPort({
      claim: async () => {
        throw new NativeOAuthFailure("denied");
      }
    }),
    oauthCallbackSource: harness.source,
    openExternal: async () => true
  });

  const flow = latest!.signInWithGoogle();
  await act(async () => {
    await flush();
    await flush();
  });

  let thrown: unknown = null;
  await act(async () => {
    harness.deliver(`${OAUTH_CALLBACK}?error=denied`);
    try {
      await flow;
    } catch (error) {
      thrown = error;
    }
    await flush();
  });

  expect(thrown).toBeInstanceOf(NativeOAuthFailure);
  expect((thrown as NativeOAuthFailure).code).toBe("denied");
  expect((thrown as NativeOAuthFailure).message).toBe("Google sign-in was cancelled.");
  expect(mints).toBe(0);
  expect(latest?.status).toBe("signed-out");
  expect(latest?.userId).toBeNull();

  await act(async () => {
    tree.unmount();
  });
});

test("a callback for another scheme never settles a Google flow", async () => {
  clearToken();
  const claimed: string[] = [];
  const harness = oauthSource();
  const tree = await mount(idleDevice, undefined, signedOutAuth(), {
    nativeOAuth: oauthPort({
      claim: async (url) => {
        claimed.push(url);
        return { userId: "user-1", entitled: true };
      }
    }),
    oauthCallbackSource: harness.source,
    openExternal: async () => true
  });

  const flow = latest!.signInWithGoogle();
  await act(async () => {
    await flush();
    await flush();
  });

  await act(async () => {
    harness.deliver("https://evil.example/auth/callback?grant=stolen");
    harness.deliver("ai.cottage.app://other/callback?grant=stolen");
    await flush();
  });
  expect(claimed).toEqual([]);
  expect(latest?.status).toBe("signed-out");

  await act(async () => {
    harness.deliver(`${OAUTH_CALLBACK}?grant=real`);
    await flow;
    await flush();
  });
  expect(claimed).toEqual([`${OAUTH_CALLBACK}?grant=real`]);
  expect(latest?.status).toBe("signed-in");

  await act(async () => {
    tree.unmount();
  });
});

test("the https App Link callback is claimed like the custom scheme", async () => {
  clearToken();
  const claimed: string[] = [];
  const harness = oauthSource();
  const focus = focusSource();
  const tree = await mount(idleDevice, undefined, signedOutAuth(), {
    nativeOAuth: oauthPort({
      claim: async (url) => {
        claimed.push(url);
        return { userId: "user-1", entitled: true };
      }
    }),
    oauthCallbackSource: harness.source,
    appFocus: focus.source,
    openExternal: async () => true
  });

  const flow = latest!.signInWithGoogle();
  await act(async () => {
    await flush();
    await flush();
  });

  await act(async () => {
    harness.deliver(`${APP_LINK}?grant=app-link-grant`);
    await flow;
    await flush();
  });

  expect(claimed).toEqual([`${APP_LINK}?grant=app-link-grant`]);
  expect(focus.stops()).toBe(1);
  expect(latest?.status).toBe("signed-in");
  expect(latest?.userId).toBe("user-1");

  await act(async () => {
    tree.unmount();
  });
});

test("coming back to the foreground without a callback abandons the Google wait", async () => {
  clearToken();
  let cancels = 0;
  let claims = 0;
  const harness = oauthSource();
  const focus = focusSource();
  const tree = await mount(idleDevice, undefined, signedOutAuth(), {
    nativeOAuth: oauthPort({
      claim: async () => {
        claims += 1;
        return { userId: "user-1", entitled: true };
      },
      cancel: async () => {
        cancels += 1;
      }
    }),
    oauthCallbackSource: harness.source,
    appFocus: focus.source,
    oauthAbandonGraceMs: 20,
    openExternal: async () => true
  });

  let thrown: unknown;
  const flow = latest!.signInWithGoogle().catch((error: unknown) => {
    thrown = error;
  });
  await act(async () => {
    await flush();
    await flush();
  });
  expect(focus.armed()).toBe(true);

  await act(async () => {
    focus.blur();
    focus.regain();
    await new Promise((resolve) => setTimeout(resolve, 60));
    await flow;
    await flush();
  });

  expect(claims).toBe(0);
  expect(cancels).toBe(1);
  expect(thrown).toBeInstanceOf(NativeOAuthFailure);
  expect((thrown as NativeOAuthFailure).code).toBe("abandoned");
  expect((thrown as NativeOAuthFailure).message).toBe(
    "The browser closed before sign-in completed. Nothing was saved."
  );
  // The abandon path never claims, so nothing was minted or stored.
  expect(cachedSubject()).toBeNull();
  expect(latest?.status).toBe("signed-out");

  await act(async () => {
    tree.unmount();
  });
});

test("a callback inside the foreground grace window still signs in", async () => {
  clearToken();
  let cancels = 0;
  const claimed: string[] = [];
  const harness = oauthSource();
  const focus = focusSource();
  const tree = await mount(idleDevice, undefined, signedOutAuth(), {
    nativeOAuth: oauthPort({
      claim: async (url) => {
        claimed.push(url);
        return { userId: "user-1", entitled: true };
      },
      cancel: async () => {
        cancels += 1;
      }
    }),
    oauthCallbackSource: harness.source,
    appFocus: focus.source,
    oauthAbandonGraceMs: 60,
    openExternal: async () => true
  });

  const flow = latest!.signInWithGoogle();
  await act(async () => {
    await flush();
    await flush();
  });

  await act(async () => {
    focus.blur();
    focus.regain();
    await new Promise((resolve) => setTimeout(resolve, 10));
    harness.deliver(`${APP_LINK}?grant=within-grace`);
    await flow;
    await flush();
  });

  // Wait past the grace window: the delivered callback must disarm it.
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 90));
    await flush();
  });

  expect(cancels).toBe(0);
  expect(claimed).toEqual([`${APP_LINK}?grant=within-grace`]);
  expect(latest?.status).toBe("signed-in");

  await act(async () => {
    tree.unmount();
  });
});

test("a focus gain with no observed blur does not abandon the wait", async () => {
  clearToken();
  let cancels = 0;
  const claimed: string[] = [];
  const harness = oauthSource();
  const focus = focusSource();
  const tree = await mount(idleDevice, undefined, signedOutAuth(), {
    nativeOAuth: oauthPort({
      claim: async (url) => {
        claimed.push(url);
        return { userId: "user-1", entitled: true };
      },
      cancel: async () => {
        cancels += 1;
      }
    }),
    oauthCallbackSource: harness.source,
    appFocus: focus.source,
    oauthAbandonGraceMs: 20,
    openExternal: async () => true
  });

  const flow = latest!.signInWithGoogle();
  await act(async () => {
    await flush();
    await flush();
  });

  // Focus churn while the browser is up: no blur was observed first.
  await act(async () => {
    focus.regain();
    await new Promise((resolve) => setTimeout(resolve, 60));
    await flush();
  });
  expect(cancels).toBe(0);

  await act(async () => {
    harness.deliver(`${APP_LINK}?grant=after-churn`);
    await flow;
    await flush();
  });
  expect(cancels).toBe(0);
  expect(claimed).toEqual([`${APP_LINK}?grant=after-churn`]);
  expect(latest?.status).toBe("signed-in");

  await act(async () => {
    tree.unmount();
  });
});

test("a hidden then visible document abandons the Google wait", async () => {
  clearToken();
  const run = await mountGoogleFlow({ oauthAbandonGraceMs: 20 });
  expect(run.page.watching()).toBe(1);

  // The Custom Tab hides the WebView behind it; Back shows it again. Awaiting
  // the flow proves the grace ran, since its own timer ends the wait.
  await act(async () => {
    run.page.set("hidden");
    run.page.set("visible");
    await run.flow;
  });

  expect(run.cancels()).toBe(1);
  const failure = run.thrown() as NativeOAuthFailure;
  expect(failure).toBeInstanceOf(NativeOAuthFailure);
  expect(failure.code).toBe("abandoned");
  expect(failure.message).toBe("The browser closed before sign-in completed. Nothing was saved.");
  expect(cachedSubject()).toBeNull();
  expect(latest?.status).toBe("signed-out");
  // The flow ended, so the visibility listener is gone.
  expect(run.page.watching()).toBe(0);

  await run.unmount();
});

test("a visible document with no hidden edge does not abandon the wait", async () => {
  clearToken();
  const run = await mountGoogleFlow({ oauthAbandonGraceMs: 20 });

  // The app never left the foreground: a stray visible edge is not a return.
  await act(async () => {
    run.page.set("visible");
  });
  await settle(50);
  expect(run.cancels()).toBe(0);

  await act(async () => {
    run.harness.deliver(`${APP_LINK}?grant=stayed-foreground`);
    await run.flow;
  });
  expect(run.cancels()).toBe(0);
  expect(run.claimed).toEqual([`${APP_LINK}?grant=stayed-foreground`]);
  expect(latest?.status).toBe("signed-in");

  await run.unmount();
});

test("leaving again inside the grace window keeps the wait alive", async () => {
  clearToken();
  const run = await mountGoogleFlow({ oauthAbandonGraceMs: 40 });

  // Back to the app, then straight back to the browser.
  await act(async () => {
    run.page.set("hidden");
    run.page.set("visible");
    run.page.set("hidden");
  });
  await settle(100);
  expect(run.cancels()).toBe(0);

  // The second, real return starts a fresh grace window.
  await act(async () => {
    run.page.set("visible");
  });
  expect(run.cancels()).toBe(0);

  await act(async () => {
    run.harness.deliver(`${APP_LINK}?grant=second-return`);
    await run.flow;
  });
  expect(run.cancels()).toBe(0);
  expect(run.claimed).toEqual([`${APP_LINK}?grant=second-return`]);
  expect(latest?.status).toBe("signed-in");

  await run.unmount();
});

test("a hung window source still stops the visibility listener", async () => {
  clearToken();
  const run = await mountGoogleFlow({ oauthWaitMs: 20 }, (source) =>
    mergedAppFocusSource({ watch: () => new Promise<() => void>(() => {}) }, source)
  );

  await act(async () => {
    await run.flow;
  });

  const failure = run.thrown() as NativeOAuthFailure;
  expect(failure.code).toBe("expired");
  // The flow is over; the visibility listener must not survive it.
  expect(run.page.watching()).toBe(0);

  await run.unmount();
});

test("a callback inside the visibility grace window still signs in", async () => {
  clearToken();
  // Wide against a slow event loop: the callback lands well inside it.
  const run = await mountGoogleFlow({ oauthAbandonGraceMs: 300 });

  await act(async () => {
    run.page.set("hidden");
    run.page.set("visible");
  });
  await settle(50);
  await act(async () => {
    run.harness.deliver(`${APP_LINK}?grant=visible-grace`);
    await run.flow;
  });

  // Wait past the grace window: the delivered callback must disarm it.
  await settle(350);

  expect(run.cancels()).toBe(0);
  expect(run.claimed).toEqual([`${APP_LINK}?grant=visible-grace`]);
  expect(latest?.status).toBe("signed-in");

  await run.unmount();
});

test("window focus and document visibility together cancel once", async () => {
  clearToken();
  let cancels = 0;
  const harness = oauthSource();
  const focus = focusSource();
  const page = fakeDocument("visible");
  const tree = await mount(idleDevice, undefined, signedOutAuth(), {
    nativeOAuth: oauthPort({
      cancel: async () => {
        cancels += 1;
      }
    }),
    oauthCallbackSource: harness.source,
    appFocus: mergedAppFocusSource(focus.source, page.source),
    oauthAbandonGraceMs: 20,
    openExternal: async () => true
  });

  const flow = latest!.signInWithGoogle().catch(() => {});
  await act(async () => {
    await flush();
    await flush();
  });

  // A desktop return can report both edges: the second `true` must not arm
  // another timer, and a full second return pair must cancel only once.
  await act(async () => {
    focus.blur();
    page.set("hidden");
    focus.regain();
    page.set("visible");
    focus.blur();
    focus.regain();
    await new Promise((resolve) => setTimeout(resolve, 60));
    await flow;
    await flush();
  });

  expect(cancels).toBe(1);
  expect(latest?.status).toBe("signed-out");

  await act(async () => {
    tree.unmount();
  });
});

test("a hung focus bridge cannot remove the timeout", async () => {
  clearToken();
  let cancels = 0;
  let claims = 0;
  const harness = oauthSource();
  const tree = await mount(idleDevice, undefined, signedOutAuth(), {
    nativeOAuth: oauthPort({
      claim: async () => {
        claims += 1;
        return { userId: "user-1", entitled: true };
      },
      cancel: async () => {
        cancels += 1;
      }
    }),
    oauthCallbackSource: harness.source,
    appFocus: { watch: () => new Promise<() => void>(() => {}) },
    oauthWaitMs: 20,
    openExternal: async () => true
  });

  let thrown: unknown;
  await act(async () => {
    await latest!.signInWithGoogle().catch((error: unknown) => {
      thrown = error;
    });
    await flush();
  });

  expect(thrown).toBeInstanceOf(NativeOAuthFailure);
  expect((thrown as NativeOAuthFailure).code).toBe("expired");
  expect(claims).toBe(0);
  expect(cancels).toBe(0);
  expect(latest?.status).toBe("signed-out");

  await act(async () => {
    tree.unmount();
  });
});

test("the default Google wait ceiling is two minutes", () => {
  expect(OAUTH_WAIT_TIMEOUT_MS).toBe(120_000);
});

test("cancelling a Google flow commits nothing from a late callback", async () => {
  clearToken();
  let mints = 0;
  let claims = 0;
  const auth: AuthPort = {
    ...signedOutAuth(),
    mintToken: async () => {
      mints += 1;
      return entitlementToken(true);
    }
  };
  const harness = oauthSource();
  const tree = await mount(idleDevice, undefined, auth, {
    nativeOAuth: oauthPort({
      claim: async () => {
        claims += 1;
        return { userId: "user-1", entitled: true };
      }
    }),
    oauthCallbackSource: harness.source,
    openExternal: async () => true
  });

  const flow = latest!.signInWithGoogle();
  await act(async () => {
    await flush();
    await flush();
  });

  await act(async () => {
    await latest?.signOut();
    harness.deliver(`${OAUTH_CALLBACK}?grant=late`);
    await flow;
    await flush();
  });

  expect(claims).toBe(0);
  expect(mints).toBe(0);
  expect(latest?.status).toBe("signed-out");

  await act(async () => {
    tree.unmount();
  });
});

test("an unmounted gate never claims or enters a late Google callback", async () => {
  clearToken();
  let mints = 0;
  let claims = 0;
  const auth: AuthPort = {
    ...signedOutAuth(),
    mintToken: async () => {
      mints += 1;
      return entitlementToken(true);
    }
  };
  const harness = oauthSource();
  const tree = await mount(idleDevice, undefined, auth, {
    nativeOAuth: oauthPort({
      claim: async () => {
        claims += 1;
        return { userId: "user-1", entitled: true };
      }
    }),
    oauthCallbackSource: harness.source,
    openExternal: async () => true
  });

  const flow = latest!.signInWithGoogle();
  await act(async () => {
    await flush();
    await flush();
  });

  await act(async () => {
    tree.unmount();
  });
  await act(async () => {
    harness.deliver(`${OAUTH_CALLBACK}?grant=late`);
    await flow;
    await flush();
  });

  expect(claims).toBe(0);
  expect(mints).toBe(0);
  expect(latest?.status).toBe("signed-out");
});

test("a launch callback is claimed against the attempt the shell still holds", async () => {
  clearToken();
  const launched = `${OAUTH_CALLBACK}?grant=from-launch`;
  const claimed: string[] = [];
  const tree = await mount(idleDevice, undefined, signedOutAuth(), {
    nativeOAuth: oauthPort({
      claim: async (url) => {
        claimed.push(url);
        return { userId: "user-1", entitled: true };
      }
    }),
    oauthCallbackSource: oauthSource(launched).source
  });

  await act(async () => {
    await flush();
    await flush();
  });

  expect(claimed).toEqual([launched]);
  expect(latest?.status).toBe("signed-in");
  expect(latest?.userId).toBe("user-1");

  await act(async () => {
    tree.unmount();
  });
});

test("a launch callback that cannot be claimed falls back to the signed-out gate", async () => {
  clearToken();
  const tree = await mount(idleDevice, undefined, signedOutAuth(), {
    nativeOAuth: oauthPort({
      claim: async () => {
        throw new NativeOAuthFailure("expired");
      }
    }),
    oauthCallbackSource: oauthSource(`${OAUTH_CALLBACK}?grant=stale`).source
  });

  await act(async () => {
    await flush();
    await flush();
  });

  expect(latest?.status).toBe("signed-out");
  expect(latest?.message).toBeNull();

  await act(async () => {
    tree.unmount();
  });
});

test("a Google wait that outlives the attempt TTL reports expired", async () => {
  clearToken();
  let claims = 0;
  const harness = oauthSource();
  const tree = await mount(idleDevice, undefined, signedOutAuth(), {
    nativeOAuth: oauthPort({
      claim: async () => {
        claims += 1;
        return { userId: "user-1", entitled: true };
      }
    }),
    oauthCallbackSource: harness.source,
    openExternal: async () => true,
    oauthWaitMs: 10
  });

  let thrown: unknown = null;
  await act(async () => {
    try {
      await latest!.signInWithGoogle();
    } catch (error) {
      thrown = error;
    }
    await new Promise((resolve) => setTimeout(resolve, 40));
    await flush();
  });

  expect(thrown).toBeInstanceOf(NativeOAuthFailure);
  expect((thrown as NativeOAuthFailure).code).toBe("expired");
  expect((thrown as NativeOAuthFailure).message).toBe("That sign-in link expired. Try again.");
  expect(claims).toBe(0);
  expect(latest?.status).toBe("signed-out");

  await act(async () => {
    harness.deliver(`${OAUTH_CALLBACK}?grant=late`);
    await flush();
  });
  expect(claims).toBe(0);

  await act(async () => {
    tree.unmount();
  });
});

test("cancelling the Google wait drops the attempt and commits nothing", async () => {
  clearToken();
  let claims = 0;
  let cancels = 0;
  const harness = oauthSource();
  const tree = await mount(idleDevice, undefined, signedOutAuth(), {
    nativeOAuth: oauthPort({
      claim: async () => {
        claims += 1;
        return { userId: "user-1", entitled: true };
      },
      cancel: async () => {
        cancels += 1;
      }
    }),
    oauthCallbackSource: harness.source,
    openExternal: async () => true
  });

  const flow = latest!.signInWithGoogle();
  await act(async () => {
    await flush();
    await flush();
  });

  await act(async () => {
    await latest?.cancelGoogleSignIn();
    await flow;
    await flush();
  });
  expect(cancels).toBe(1);
  expect(latest?.status).toBe("signed-out");
  expect(latest?.message).toBeNull();

  await act(async () => {
    harness.deliver(`${OAUTH_CALLBACK}?grant=late`);
    await flush();
  });
  expect(claims).toBe(0);
  expect(latest?.status).toBe("signed-out");

  await act(async () => {
    tree.unmount();
  });
});
