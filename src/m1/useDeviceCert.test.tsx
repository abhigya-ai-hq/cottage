import { afterEach, expect, test } from "bun:test";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { useState } from "react";
import { DeviceCertError, type DeviceCertPort } from "@/ports/deviceCert";
import type { DeviceCertValueStore } from "./deviceCert";
import { useDeviceCert, type UseDeviceCertInput, type UseDeviceCertResult } from "./useDeviceCert";
import { fakeDeviceCert } from "./fixtures/deviceCert";

const OWNER = "AQEBAQEBAQEBAQEBAQEBAQ";
const OTHER_OWNER = "AgICAgICAgICAgICAgICAg";
const SECRET = new Uint8Array(32).fill(7);
const RELAY = "ws://127.0.0.1:4400/";
const RELAYS = [RELAY];
/** 2026-01-01T00:00:00.000Z: a whole second, so the clock math is exact. */
const AT = 1_767_225_600_000;

function memoryValues(): DeviceCertValueStore & { readonly map: Map<string, unknown> } {
  const map = new Map<string, unknown>();
  return {
    map,
    get: async (key) => map.get(key),
    set: async (key, value) => {
      map.set(key, value);
    },
    delete: async (key) => {
      map.delete(key);
    }
  };
}

interface Rig {
  readonly current: () => UseDeviceCertResult;
  readonly update: (patch: Partial<UseDeviceCertInput>) => Promise<void>;
  readonly unmount: () => Promise<void>;
}

async function mount(input: UseDeviceCertInput): Promise<Rig> {
  const holder: { input: UseDeviceCertInput; result: UseDeviceCertResult | null } = {
    input,
    result: null
  };
  let bump: () => void = () => {};
  function Harness() {
    const [, setRevision] = useState(0);
    bump = () => setRevision((revision) => revision + 1);
    holder.result = useDeviceCert(holder.input);
    return null;
  }
  let root!: ReactTestRenderer;
  await act(async () => {
    root = create(<Harness />);
  });
  await settle();
  return {
    current: () => {
      if (holder.result === null) throw new Error("the hook has not rendered");
      return holder.result;
    },
    async update(patch) {
      holder.input = { ...holder.input, ...patch };
      await act(async () => {
        bump();
      });
      await settle();
    },
    async unmount() {
      await act(async () => {
        root.unmount();
      });
    }
  };
}

const settle = (ms = 10) =>
  act(async () => {
    await new Promise((resolve) => setTimeout(resolve, ms));
  });

/** A document whose visibility the test controls; the hook reads `document`. */
function installDocument() {
  const listeners = new Set<() => void>();
  const fake = {
    visibilityState: "visible",
    addEventListener: (_type: string, listener: () => void) => {
      listeners.add(listener);
    },
    removeEventListener: (_type: string, listener: () => void) => {
      listeners.delete(listener);
    }
  };
  (globalThis as { document?: unknown }).document = fake;
  return {
    wake(): void {
      fake.visibilityState = "visible";
      for (const listener of [...listeners]) listener();
    },
    remove(): void {
      delete (globalThis as { document?: unknown }).document;
      listeners.clear();
    }
  };
}

afterEach(() => {
  delete (globalThis as { document?: unknown }).document;
});

function portFor(mint: DeviceCertPort["mint"]): DeviceCertPort {
  return { mint };
}

/** A frozen clock the test can move; the hook and the mint both read it. */
function clock(start: number) {
  let current = start;
  return {
    now: (): Date => new Date(current),
    get ms(): number {
      return current;
    },
    advance(ms: number): void {
      current += ms;
    }
  };
}

test("a fast-failing mint backs off instead of re-arming at 0 ms", async () => {
  const values = memoryValues();
  const time = clock(AT);
  const certs: string[] = [];
  let mints = 0;
  const session = installDocument();
  try {
    const rig = await mount({
      userId: "user-a",
      ownerId: OWNER,
      accountSecret: SECRET,
      relayWsUrls: RELAYS,
      createValues: () => values,
      now: time.now,
      // The certificate is born already inside the refresh window, which is the
      // shape that used to make every failure re-arm at 0 ms.
      refreshSkewMs: 120_000,
      port: portFor(async (request) => {
        mints += 1;
        if (mints > 1) throw new DeviceCertError("network");
        const notAfter = Math.floor(time.ms / 1000) + 60;
        const cert = fakeDeviceCert(request.ownerId, request.deviceId, notAfter);
        certs.push(cert);
        return { cert, notAfter, enforced: true };
      })
    });
    await settle();
    expect(rig.current().status).toBe("ready");
    expect(rig.current().relayUrls).toEqual([`${RELAY}${certs[0]}`]);

    await act(async () => {
      rig.current().refresh();
    });
    // Long enough for a 0 ms loop to run thousands of times.
    await settle(200);

    expect(mints).toBe(2);
    const failed = rig.current();
    expect(failed.status).toBe("ready");
    expect(failed.relayUrls).toEqual([`${RELAY}${certs[0]}`]);
    expect(failed.error).toBeNull();
    expect(failed.lastRefreshError?.code).toBe("network");
    // Bounded: the retry is on a real interval, not at 0 ms.
    expect(failed.nextAttemptAt).not.toBeNull();
    expect(failed.nextAttemptAt!).toBeGreaterThan(time.ms);
    expect(failed.nextAttemptAt! - time.ms).toBeLessThanOrEqual(60_000);

    // A visibility wake is not a way around that backoff.
    session.wake();
    await settle(50);
    expect(mints).toBe(2);
  } finally {
    session.remove();
  }
});

test("a visibility wake during a hung mint keeps the transport and starts no second mint", async () => {
  const values = memoryValues();
  const time = clock(AT);
  const certs: string[] = [];
  let mints = 0;
  let rejectPending: ((error: unknown) => void) | null = null;
  const session = installDocument();
  try {
    const rig = await mount({
      userId: "user-a",
      ownerId: OWNER,
      accountSecret: SECRET,
      relayWsUrls: RELAYS,
      createValues: () => values,
      now: time.now,
      refreshSkewMs: 700_000,
      port: portFor(async (request) => {
        mints += 1;
        if (mints > 1) {
          return new Promise((_resolve, reject) => {
            rejectPending = reject;
          });
        }
        const notAfter = Math.floor(time.ms / 1000) + 600;
        const cert = fakeDeviceCert(request.ownerId, request.deviceId, notAfter);
        certs.push(cert);
        return { cert, notAfter, enforced: true };
      })
    });
    await settle();
    expect(rig.current().status).toBe("ready");
    // Move past the refresh point (and past the backoff) but not past expiry.
    time.advance(120_000);

    await act(async () => {
      rig.current().refresh();
    });
    await settle();
    expect(mints).toBe(2);
    expect(rig.current().status).toBe("refreshing");
    expect(rig.current().relayUrls).toEqual([`${RELAY}${certs[0]}`]);

    session.wake();
    await settle(50);
    // The mint in flight is the only one, and the live URL is still on screen:
    // nulling it here would dispose the runtime and hide local history.
    expect(mints).toBe(2);
    expect(rig.current().status).toBe("refreshing");
    expect(rig.current().relayUrls).toEqual([`${RELAY}${certs[0]}`]);

    await act(async () => {
      rejectPending?.(new DeviceCertError("network"));
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
    // The refresh failed, but the certificate it would replace is still valid.
    expect(rig.current().status).toBe("ready");
    expect(rig.current().relayUrls).toEqual([`${RELAY}${certs[0]}`]);
    expect(rig.current().withheld).toBe(false);
    expect(rig.current().lastRefreshError?.code).toBe("network");
    await rig.unmount();
  } finally {
    session.remove();
  }
});

test("a second refresh during a hung mint cannot withhold a still-valid certificate", async () => {
  const values = memoryValues();
  const time = clock(AT);
  const certs: string[] = [];
  let mints = 0;
  let rejectPending: ((error: unknown) => void) | null = null;
  const rig = await mount({
    userId: "user-a",
    ownerId: OWNER,
    accountSecret: SECRET,
    relayWsUrls: RELAYS,
    createValues: () => values,
    now: time.now,
    port: portFor(async (request) => {
      mints += 1;
      if (mints === 1) {
        const notAfter = Math.floor(time.ms / 1000) + 86_400;
        const cert = fakeDeviceCert(request.ownerId, request.deviceId, notAfter);
        certs.push(cert);
        return { cert, notAfter, enforced: true };
      }
      return new Promise((_resolve, reject) => {
        rejectPending = reject;
      });
    })
  });
  await settle();
  expect(rig.current().status).toBe("ready");

  await act(async () => {
    rig.current().refresh();
  });
  await settle();
  // One mint in flight, and the transport it is replacing is untouched.
  expect(mints).toBe(2);
  expect(rig.current().relayUrls).toEqual([`${RELAY}${certs[0]}`]);

  // A second request while the first mint is hung must not restart the resolve:
  // that would drop the transport before the replacement exists.
  await act(async () => {
    rig.current().refresh();
  });
  await settle();
  expect(mints).toBe(2);
  expect(rig.current().status).toBe("refreshing");

  await act(async () => {
    rejectPending?.(new DeviceCertError("network"));
    await new Promise((resolve) => setTimeout(resolve, 10));
  });
  // An enforced truth comes from the live certificate, not from the failed mint.
  expect(rig.current().status).toBe("ready");
  expect(rig.current().relayUrls).toEqual([`${RELAY}${certs[0]}`]);
  expect(rig.current().enforced).toBe(true);
  expect(rig.current().withheld).toBe(false);
  expect(rig.current().error).toBeNull();
  await rig.unmount();
});

test("a definitive refusal withholds even while the old certificate is valid", async () => {
  const values = memoryValues();
  const time = clock(AT);
  let mints = 0;
  const rig = await mount({
    userId: "user-a",
    ownerId: OWNER,
    accountSecret: SECRET,
    relayWsUrls: RELAYS,
    createValues: () => values,
    now: time.now,
    port: portFor(async (request) => {
      mints += 1;
      if (mints > 1) throw new DeviceCertError("device_revoked", 403);
      const notAfter = Math.floor(time.ms / 1000) + 86_400;
      return {
        cert: fakeDeviceCert(request.ownerId, request.deviceId, notAfter),
        notAfter,
        enforced: true
      };
    })
  });
  await settle();
  expect(rig.current().status).toBe("ready");

  await act(async () => {
    rig.current().refresh();
  });
  await settle();

  const state = rig.current();
  expect(state.status).toBe("error");
  expect(state.withheld).toBe(true);
  expect(state.relayUrls).toEqual([]);
  expect(state.reason).toBe("device_revoked");
  expect(state.error?.code).toBe("device_revoked");
  expect(state.lastRefreshError).toBeNull();
  await rig.unmount();
});

for (const [label, offsetSeconds] of [
  ["ahead of", -3_600],
  ["behind", 3_600]
] as const) {
  test(`a device clock ${label} the service refreshes at the server-anchored deadline`, async () => {
    const values = memoryValues();
    const time = clock(AT);
    const localSeconds = Math.floor(AT / 1000);
    const serverNow = localSeconds + offsetSeconds;
    const lifetime = 86_400;
    const notAfter = serverNow + lifetime;
    const rig = await mount({
      userId: "user-a",
      ownerId: OWNER,
      accountSecret: SECRET,
      relayWsUrls: RELAYS,
      createValues: () => values,
      now: time.now,
      port: portFor(async (request) => ({
        cert: fakeDeviceCert(request.ownerId, request.deviceId, notAfter),
        notAfter,
        enforced: true,
        // The service states its own clock on every mint.
        serverTime: serverNow
      }))
    });
    await settle();

    expect(rig.current().status).toBe("ready");
    // 24 h of certificate on the service's clock, minus the 10 min skew, on this
    // device's clock — whatever the two clocks believe.
    expect(rig.current().nextAttemptAt).toBe(AT + lifetime * 1000 - 600_000);
    await rig.unmount();
  });
}

test("an owner change drops the previous owner's transport", async () => {
  const values = memoryValues();
  const time = clock(AT);
  const certs: string[] = [];
  let mints = 0;
  let releaseSecond: (() => void) | null = null;
  const rig = await mount({
    userId: "user-a",
    ownerId: OWNER,
    accountSecret: SECRET,
    relayWsUrls: RELAYS,
    createValues: () => values,
    now: time.now,
    port: portFor(async (request) => {
      mints += 1;
      if (mints === 2) {
        await new Promise<void>((resolve) => {
          releaseSecond = resolve;
        });
      }
      const notAfter = Math.floor(time.ms / 1000) + 86_400;
      const cert = fakeDeviceCert(request.ownerId, request.deviceId, notAfter);
      certs.push(cert);
      return { cert, notAfter, enforced: true };
    })
  });
  await settle();
  expect(rig.current().relayUrls).toEqual([`${RELAY}${certs[0]}`]);

  await act(async () => {
    void rig.update({ userId: "user-b", ownerId: OTHER_OWNER, accountSecret: SECRET });
    await new Promise((resolve) => setTimeout(resolve, 20));
  });

  // The new owner resolves from scratch: dialing the old certificate would bind
  // the wrong device record to this owner.
  expect(rig.current().status).toBe("resolving");
  expect(rig.current().ownerId).toBe(OTHER_OWNER);
  expect(rig.current().relayUrls).toBeNull();

  await act(async () => {
    releaseSecond?.();
    await new Promise((resolve) => setTimeout(resolve, 20));
  });
  expect(rig.current().status).toBe("ready");
  expect(rig.current().relayUrls).toEqual([`${RELAY}${certs[1]}`]);

  // A refresh for the new owner is a fresh request, not one already consumed
  // under the previous owner's nonce.
  await act(async () => {
    rig.current().refresh();
  });
  await settle();
  expect(mints).toBe(3);
  expect(rig.current().relayUrls).toEqual([`${RELAY}${certs[2]}`]);
  await rig.unmount();
});

test("a completed refresh is not replayed by a later dependency change", async () => {
  const values = memoryValues();
  const time = clock(AT);
  let mints = 0;
  const rig = await mount({
    userId: "user-a",
    ownerId: OWNER,
    accountSecret: SECRET,
    relayWsUrls: RELAYS,
    createValues: () => values,
    now: time.now,
    port: portFor(async (request) => {
      mints += 1;
      const notAfter = Math.floor(time.ms / 1000) + 86_400;
      return {
        cert: fakeDeviceCert(request.ownerId, request.deviceId, notAfter),
        notAfter,
        enforced: true
      };
    })
  });
  await settle();
  expect(mints).toBe(1);

  await act(async () => {
    rig.current().refresh();
  });
  await settle();
  expect(mints).toBe(2);

  // A new (identical) secret object re-runs the effect. The consumed request
  // must not mint again; the cached certificate has a day left.
  await rig.update({ accountSecret: new Uint8Array(32).fill(7) });
  await settle();
  expect(mints).toBe(2);
  expect(rig.current().status).toBe("ready");
  await rig.unmount();
});

test("a failed forced refresh keeps the live transport and does not withhold", async () => {
  const values = memoryValues();
  const time = clock(AT);
  let mints = 0;
  const rig = await mount({
    userId: "user-a",
    ownerId: OWNER,
    accountSecret: SECRET,
    relayWsUrls: RELAYS,
    createValues: () => values,
    now: time.now,
    port: portFor(async (request) => {
      mints += 1;
      if (mints === 2) throw new DeviceCertError("network");
      const notAfter = Math.floor(time.ms / 1000) + 86_400;
      return {
        cert: fakeDeviceCert(request.ownerId, request.deviceId, notAfter),
        notAfter,
        enforced: true
      };
    })
  });
  const transport = rig.current().relayUrls;
  expect(rig.current().status).toBe("ready");

  // A relay close asks for a fresh certificate. The mint fails, but the
  // certificate it replaces still has a day left, so this is not a refusal.
  await act(async () => {
    rig.current().refresh();
  });
  await settle(30);
  const after = rig.current();
  expect(mints).toBe(2);
  expect(after.status).toBe("ready");
  expect(after.error).toBeNull();
  expect(after.lastRefreshError?.code).toBe("network");
  expect(after.withheld).toBe(false);
  // Same array identity: the shell must not recreate its runtime for this.
  expect(after.relayUrls).toBe(transport);
  await rig.unmount();
});

test("a successful re-resolve returning the same certificate keeps the same transport array", async () => {
  const values = memoryValues();
  const time = clock(AT);
  let mints = 0;
  let cert: string | null = null;
  let notAfter = 0;
  const rig = await mount({
    userId: "user-a",
    ownerId: OWNER,
    accountSecret: SECRET,
    relayWsUrls: RELAYS,
    createValues: () => values,
    now: time.now,
    port: portFor(async (request) => {
      mints += 1;
      if (cert === null) {
        notAfter = Math.floor(time.ms / 1000) + 86_400;
        cert = fakeDeviceCert(request.ownerId, request.deviceId, notAfter);
      }
      return { cert, notAfter, enforced: true };
    })
  });
  await settle();
  expect(mints).toBe(1);
  const transport = rig.current().relayUrls;
  expect(transport).toEqual([`${RELAY}${cert}`]);

  // The refresh succeeds, but the service returns the certificate this device
  // already holds. The reuse branch must hand back the same array, or the shell
  // keys a new runtime on a new identity and reopens the database for nothing.
  await act(async () => {
    rig.current().refresh();
  });
  await settle();

  const after = rig.current();
  expect(mints).toBe(2);
  expect(after.status).toBe("ready");
  expect(after.withheld).toBe(false);
  expect(after.error).toBeNull();
  expect(after.relayUrls).toBe(transport);
  await rig.unmount();
});

test("returning to a withheld transport mints again without waiting for a poll", async () => {
  const values = memoryValues();
  const time = clock(AT);
  let mints = 0;
  const session = installDocument();
  try {
    const rig = await mount({
      userId: "user-a",
      ownerId: OWNER,
      accountSecret: SECRET,
      relayWsUrls: RELAYS,
      createValues: () => values,
      now: time.now,
      port: portFor(async () => {
        mints += 1;
        throw new DeviceCertError("device-limit", 409);
      })
    });
    await settle();
    expect(rig.current().withheld).toBe(true);
    expect(mints).toBe(1);

    // The devices screen is another tab; the way back is the visibility event.
    // Without this the cap is a dead end: no relay transport means no close,
    // and a status poll does not mint. It ignores the retry backoff on purpose:
    // a withheld transport has no live session for the wait to protect.
    session.wake();
    await settle(50);
    expect(mints).toBeGreaterThanOrEqual(2);
    await rig.unmount();
  } finally {
    session.remove();
  }
});

test("an admission that settles while an owner refusal is in flight still retries", async () => {
  const values = memoryValues();
  const time = clock(AT);
  let mints = 0;
  let registered = false;
  let rejectFirst: ((error: unknown) => void) | null = null;
  const rig = await mount({
    userId: "user-a",
    ownerId: OWNER,
    accountSecret: SECRET,
    relayWsUrls: RELAYS,
    createValues: () => values,
    now: time.now,
    ownerRegistrationPending: true,
    port: portFor(async (request) => {
      mints += 1;
      if (mints === 1) {
        return new Promise((_resolve, reject) => {
          rejectFirst = reject;
        });
      }
      if (!registered) throw new DeviceCertError("owner-not-registered", 403);
      const notAfter = Math.floor(time.ms / 1000) + 86_400;
      return {
        cert: fakeDeviceCert(request.ownerId, request.deviceId, notAfter),
        notAfter,
        enforced: true
      };
    })
  });
  expect(mints).toBe(1);

  // Admission finishes before the stale refusal from the pre-registration mint
  // reaches the client. It must still heal instead of surfacing a false refusal.
  registered = true;
  await rig.update({ ownerRegistrationPending: false });
  await act(async () => {
    rejectFirst?.(new DeviceCertError("owner-not-registered", 403));
    await new Promise((resolve) => setTimeout(resolve, 20));
  });
  await settle(20);

  expect(mints).toBe(2);
  expect(rig.current().status).toBe("ready");
  expect(rig.current().error).toBeNull();
  expect(rig.current().withheld).toBe(false);
  expect(rig.current().relayUrls).toHaveLength(1);
  await rig.unmount();
});
