import { expect, test } from "bun:test";
import { useCallback } from "react";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { useDeviceCredentials } from "./useDeviceCredentials";
import { currentDeviceLabel, setNativeDeviceModel } from "./deviceLabel";
import type { M1Evolu, DeviceRow } from "./evoluSchema";
import {
  createDeviceKeyRecord,
  deviceVerificationWarning,
  type DeviceKeyRecord,
  type DeviceRowIdentity
} from "./device";
import {
  DEVICE_BASELINE_GRACE_MS,
  deviceBaselineStorageKey,
  loadDeviceBaseline
} from "./deviceBaseline";

const USER = "account-a";
const SECRET = new Uint8Array(32).fill(3);
const NOW = () => new Date("2026-11-28T12:00:00.000Z");
const AFTER_GRACE = () => new Date(NOW().getTime() + DEVICE_BASELINE_GRACE_MS + 60_000);

function memoryValues() {
  const values = new Map<string, unknown>();
  return {
    values,
    async get(key: string) {
      return values.get(key);
    },
    async set(key: string, value: unknown) {
      values.set(key, value);
    }
  };
}

function fakeEvolu(initialRows: DeviceRow[] = []): {
  readonly evolu: M1Evolu;
  readonly rows: DeviceRow[];
  readonly loadQueries: () => number;
  readonly emit: () => void;
} {
  const rows = [...initialRows];
  const listeners = new Set<() => void>();
  let loadQueryCount = 0;
  const evolu = {
    async loadQuery() {
      loadQueryCount += 1;
      return rows;
    },
    subscribeQuery() {
      return (listener: () => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      };
    },
    insert(_table: string, values: Record<string, unknown>, options?: { onSuccess?: () => void }) {
      rows.push({
        ...values,
        id: "row",
        createdAt: values.signedAt,
        updatedAt: null,
        isDeleted: null,
        ownerId: "owner"
      } as unknown as DeviceRow);
      options?.onSuccess?.();
      return { id: "row" };
    },
    update(_table: string, values: Record<string, unknown>, options?: { onSuccess?: () => void }) {
      const existing = rows.find((row) => row.id === values.id);
      if (existing !== undefined) Object.assign(existing, values);
      options?.onSuccess?.();
      return { id: values.id };
    }
  } as unknown as M1Evolu;
  return {
    evolu,
    rows,
    loadQueries: () => loadQueryCount,
    emit: () => {
      for (const listener of listeners) listener();
    }
  };
}

function Harness({
  evolu,
  values,
  user = USER,
  now = NOW,
  refreshLabelVersion = 0,
  identity = null
}: {
  readonly evolu: M1Evolu;
  readonly values: ReturnType<typeof memoryValues>;
  readonly user?: string;
  readonly now?: () => Date;
  readonly refreshLabelVersion?: number;
  readonly identity?: DeviceRowIdentity | null;
}) {
  const createStore = useCallback(() => values, [values]);
  const state = useDeviceCredentials({
    evolu,
    authUserId: user,
    accountSecret: SECRET,
    createStore,
    now,
    refreshLabelVersion,
    identity
  });
  return <pre data-testid="device-state">{JSON.stringify(state)}</pre>;
}

async function render(
  evolu: M1Evolu,
  values: ReturnType<typeof memoryValues>,
  now: () => Date = NOW
) {
  let root!: ReactTestRenderer;
  await act(async () => {
    root = create(<Harness evolu={evolu} values={values} now={now} />);
  });
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 20));
  });
  return root;
}

function stateOf(root: ReactTestRenderer) {
  return JSON.parse(
    (root.root.findByProps({ "data-testid": "device-state" }).props.children as string) ?? "{}"
  );
}

function rowFor(record: DeviceKeyRecord, overrides: Record<string, unknown> = {}): DeviceRow {
  return {
    deviceId: record.deviceId,
    publicKey: record.publicKey,
    credential: record.credential,
    signedAt: record.createdAt,
    label: record.label,
    revokedAt: null,
    id: `row-${record.deviceId}`,
    createdAt: record.createdAt,
    updatedAt: null,
    isDeleted: null,
    ownerId: "owner",
    ...overrides
  } as unknown as DeviceRow;
}

test("the hook appends this device exactly once and verifies it", async () => {
  const { evolu, rows } = fakeEvolu();
  const values = memoryValues();
  const root = await render(evolu, values);
  const state = JSON.parse(
    (root.root.findByProps({ "data-testid": "device-state" }).props.children as string) ?? "{}"
  );
  expect(state.status).toBe("ready");
  expect(state.verification.validDeviceIds).toHaveLength(1);
  expect(rows).toHaveLength(1);

  const second = await render(evolu, values);
  expect(rows).toHaveLength(1);
  second.unmount();
  root.unmount();
});

test("a tampered device row is surfaced by id and gains nothing", async () => {
  const record = createDeviceKeyRecord(USER, SECRET, NOW);
  const row = {
    deviceId: record.deviceId,
    publicKey: record.publicKey,
    credential: "tampered",
    signedAt: record.createdAt,
    revokedAt: null,
    id: "bad-row",
    createdAt: record.createdAt,
    updatedAt: null,
    isDeleted: null,
    ownerId: "owner"
  } as unknown as DeviceRow;
  const { evolu } = fakeEvolu([row]);
  const values = memoryValues();
  const root = await render(evolu, values);
  const state = JSON.parse(
    (root.root.findByProps({ "data-testid": "device-state" }).props.children as string) ?? "{}"
  );
  expect(state.status).toBe("ready");
  expect(state.verification.invalidDeviceIds).toContain(record.deviceId);
  expect(deviceVerificationWarning(state.verification)).toContain(record.deviceId);
  root.unmount();
});

test("the first run establishes the ledger without notifying", async () => {
  const existing = createDeviceKeyRecord(USER, SECRET, () => new Date("2026-11-01T09:00:00.000Z"));
  const { evolu } = fakeEvolu([rowFor(existing)]);
  const values = memoryValues();
  const root = await render(evolu, values);
  const state = stateOf(root);

  expect(state.status).toBe("ready");
  expect(state.userId).toBe(USER);
  expect(state.newDevices).toEqual([]);
  const stored = await loadDeviceBaseline(values, USER);
  expect(stored?.deviceIds).toContain(existing.deviceId);
  root.unmount();
});

test("a device that links after the first run is announced once", async () => {
  const { evolu, rows, emit } = fakeEvolu();
  const values = memoryValues();
  const root = await render(evolu, values);
  expect(stateOf(root).newDevices).toEqual([]);

  const linked = createDeviceKeyRecord(USER, SECRET, () => new Date("2026-11-29T09:00:00.000Z"));
  rows.push(rowFor(linked));
  await act(async () => {
    emit();
    await new Promise((resolve) => setTimeout(resolve, 20));
  });

  const state = stateOf(root);
  expect(state.newDevices).toEqual([
    {
      deviceId: linked.deviceId,
      label: linked.label,
      signedAt: linked.createdAt
    }
  ]);
  const stored = await loadDeviceBaseline(values, USER);
  expect(stored?.deviceIds).toContain(linked.deviceId);

  // A reload sees the persisted ledger and must not announce it again.
  root.unmount();
  const reloaded = await render(evolu, values);
  expect(stateOf(reloaded).newDevices).toEqual([]);
  reloaded.unmount();
});

test("a slow first sync does not present pre-existing devices as new", async () => {
  const { evolu, rows, emit } = fakeEvolu();
  const values = memoryValues();
  const root = await render(evolu, values);

  const preexisting = createDeviceKeyRecord(
    USER,
    SECRET,
    () => new Date("2026-11-02T09:00:00.000Z")
  );
  rows.push(rowFor(preexisting));
  await act(async () => {
    emit();
    await new Promise((resolve) => setTimeout(resolve, 20));
  });

  expect(stateOf(root).newDevices).toEqual([]);
  const stored = await loadDeviceBaseline(values, USER);
  expect(stored?.deviceIds).toContain(preexisting.deviceId);
  root.unmount();
});

test("a backdated row is announced after the initial-sync window", async () => {
  const { evolu, rows, emit } = fakeEvolu();
  const values = memoryValues();
  const root = await render(evolu, values);

  // Re-run the hook eleven minutes after the ledger was created. The persisted
  // baseline still says NOW, but the silent window has closed.
  await act(async () => {
    root.update(<Harness evolu={evolu} values={values} now={AFTER_GRACE} />);
  });
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 20));
  });

  const backdated = createDeviceKeyRecord(USER, SECRET, () => new Date("2026-11-01T09:00:00.000Z"));
  rows.push(rowFor(backdated));
  await act(async () => {
    emit();
    await new Promise((resolve) => setTimeout(resolve, 20));
  });

  expect(stateOf(root).newDevices.map((device: { deviceId: string }) => device.deviceId)).toContain(
    backdated.deviceId
  );
  root.unmount();
});

test("an unverified row is reported separately and stays out of the ledger", async () => {
  const record = createDeviceKeyRecord(USER, SECRET, NOW);
  const { evolu } = fakeEvolu([rowFor(record, { credential: "tampered" })]);
  const values = memoryValues();
  const root = await render(evolu, values);
  const state = stateOf(root);

  expect(state.unverifiedDeviceIds).toContain(record.deviceId);
  expect(state.newDevices).toEqual([]);
  const stored = await loadDeviceBaseline(values, USER);
  expect(stored?.deviceIds).not.toContain(record.deviceId);
  expect(values.values.has(deviceBaselineStorageKey(USER))).toBe(true);
  root.unmount();
});

test("concurrent refreshes share one device append", async () => {
  const { evolu, rows, emit } = fakeEvolu();
  let releaseGet!: () => void;
  const gate = new Promise<void>((resolve) => {
    releaseGet = resolve;
  });
  let deviceKeyReads = 0;
  const values = {
    values: new Map<string, unknown>(),
    async get(key: string) {
      if (key.startsWith("deviceKey:")) {
        deviceKeyReads += 1;
        await gate;
      }
      return undefined;
    },
    async set(key: string, value: unknown) {
      values.values.set(key, value);
    }
  };

  await act(async () => {
    create(<Harness evolu={evolu} values={values} />);
  });

  await act(async () => {
    emit();
    emit();
  });
  await act(async () => {
    releaseGet();
    await new Promise((resolve) => setTimeout(resolve, 30));
  });

  expect(deviceKeyReads).toBe(1);
  expect(rows).toHaveLength(1);
});

test("native identity is written on the first device append", async () => {
  const { evolu, rows } = fakeEvolu();
  const values = memoryValues();
  let root!: ReactTestRenderer;
  await act(async () => {
    root = create(
      <Harness
        evolu={evolu}
        values={values}
        identity={{ machineId: "m_fixture-machine", platform: "macos" }}
      />
    );
  });
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 20));
  });
  expect(rows).toHaveLength(1);
  expect(String(rows[0]!.machineId)).toBe("m_fixture-machine");
  expect(String(rows[0]!.platform)).toBe("macos");
  root.unmount();
});

test("an identity already present on launch is written once without a second append", async () => {
  const { evolu, rows, loadQueries } = fakeEvolu();
  const values = memoryValues();
  let root!: ReactTestRenderer;
  await act(async () => {
    root = create(
      <Harness
        evolu={evolu}
        values={values}
        identity={{ machineId: "m_fixture-machine", platform: "macos" }}
      />
    );
  });
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 30));
  });
  expect(rows).toHaveLength(1);
  // One query for the initial append's row check and one for the list read.
  expect(loadQueries()).toBe(2);
  root.unmount();
});

test("identity resolving after the first append refreshes the own row and generated label", async () => {
  const { evolu, rows } = fakeEvolu();
  const values = memoryValues();
  const root = await render(evolu, values);
  expect(rows).toHaveLength(1);
  expect(rows[0]!.machineId).toBeNull();
  (rows[0] as unknown as { label: string }).label = "Cottage on macOS";

  setNativeDeviceModel("MacBook Pro");
  try {
    await act(async () => {
      root.update(
        <Harness
          evolu={evolu}
          values={values}
          identity={{ machineId: "m_fixture-machine", platform: "macos" }}
        />
      );
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(rows).toHaveLength(1);
    expect(String(rows[0]!.machineId)).toBe("m_fixture-machine");
    expect(String(rows[0]!.platform)).toBe("macos");
    expect(String(rows[0]!.label)).toBe(currentDeviceLabel());
    expect(String(rows[0]!.label)).not.toBe("Cottage on macOS");
  } finally {
    setNativeDeviceModel(null);
  }
  root.unmount();
});

test("a fresher self-label refreshes the existing device row", async () => {
  const { evolu, rows } = fakeEvolu();
  const values = memoryValues();
  const root = await render(evolu, values);
  expect(rows).toHaveLength(1);
  (rows[0] as unknown as { label: string }).label = "Cottage on Android";

  await act(async () => {
    root.update(<Harness evolu={evolu} values={values} refreshLabelVersion={1} />);
  });
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 20));
  });
  expect(rows).toHaveLength(1);
  expect(String(rows[0]!.label)).toBe(currentDeviceLabel());
  expect(String(rows[0]!.label)).not.toBe("Cottage on Android");
  root.unmount();
});
