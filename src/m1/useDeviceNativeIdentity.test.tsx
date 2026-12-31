import { expect, test } from "bun:test";
import { useCallback } from "react";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import type { M1Evolu, DeviceRow } from "./evoluSchema";
import { nativeAppDeviceLabel, setNativeDeviceModel } from "./deviceLabel";
import { deriveAccountMachineId } from "./deviceIdentity";
import { useDeviceCredentials } from "./useDeviceCredentials";
import {
  nativeIdentityPlatformFor,
  useDeviceNativeIdentity,
  type DeviceNativeIdentityState,
  type ReadDeviceNativeIdentity,
  type UseDeviceNativeIdentityInput
} from "./useDeviceNativeIdentity";

const SECRET_A = new Uint8Array(32).fill(0x31);
const SECRET_B = new Uint8Array(32).fill(0x32);
const RAW_ID = "FIXTURE-RAW-MACHINE-ID";

let latest: DeviceNativeIdentityState | null = null;

function Harness(props: UseDeviceNativeIdentityInput) {
  latest = useDeviceNativeIdentity(props);
  return null;
}

async function settle(ms = 12): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, ms));
  });
}

test("native platform mapping covers every shell realm", () => {
  expect(nativeIdentityPlatformFor("ios", null)).toBe("ios");
  expect(nativeIdentityPlatformFor("android", null)).toBe("android");
  expect(nativeIdentityPlatformFor("desktop", "macos")).toBe("macos");
  expect(nativeIdentityPlatformFor("desktop", "windows")).toBe("windows");
  expect(nativeIdentityPlatformFor("desktop", "linux")).toBe("linux");
  expect(nativeIdentityPlatformFor("desktop", null)).toBeNull();
  expect(nativeIdentityPlatformFor("desktop", "ios")).toBeNull();
  expect(nativeIdentityPlatformFor("web", "macos")).toBeNull();
  expect(nativeIdentityPlatformFor("unsupported", "macos")).toBeNull();
});

test("web and unsupported shells never read or return native identity", async () => {
  let calls = 0;
  const read: ReadDeviceNativeIdentity = async () => {
    calls += 1;
    return { model: "MacBook Pro", machineId: RAW_ID };
  };
  for (const realm of ["web", "unsupported"] as const) {
    await act(async () => {
      create(<Harness realm={realm} desktopType={null} accountSecret={SECRET_A} read={read} />);
    });
    await settle();
    expect(calls).toBe(0);
    expect(latest).toMatchObject({
      nativeIdentityPlatform: null,
      deviceLabelVersion: 0,
      deviceIdentity: realm === "web" ? { machineId: null, platform: "web" } : null
    });
  }
});

test("a native shell reads once and exposes only the account-scoped machine id", async () => {
  const calls: Array<Parameters<ReadDeviceNativeIdentity>[0]> = [];
  const read: ReadDeviceNativeIdentity = async (options) => {
    calls.push(options);
    return { model: "MacBook Pro", machineId: `  ${RAW_ID}  ` };
  };
  setNativeDeviceModel(null);
  try {
    let tree!: ReactTestRenderer;
    await act(async () => {
      tree = create(
        <Harness realm="desktop" desktopType="macos" accountSecret={SECRET_A} read={read} />
      );
    });
    await settle();

    expect(calls).toEqual([{ isNative: true }]);
    expect(latest?.nativeIdentityPlatform).toBe("macos");
    expect(latest?.deviceLabelVersion).toBe(1);
    expect(latest?.deviceIdentity).toEqual({
      machineId: deriveAccountMachineId(SECRET_A, RAW_ID.trim()),
      platform: "macos"
    });
    expect(JSON.stringify(latest)).not.toContain(RAW_ID);
    expect(nativeAppDeviceLabel("macos", null)).toBe("MacBook Pro");

    await act(async () => {
      tree.update(
        <Harness realm="desktop" desktopType="macos" accountSecret={SECRET_B} read={read} />
      );
    });
    await settle();
    expect(calls).toHaveLength(1);
    expect(latest?.deviceIdentity?.machineId).toBe(deriveAccountMachineId(SECRET_B, RAW_ID.trim()));
    expect(latest?.deviceIdentity?.machineId).not.toBe(
      deriveAccountMachineId(SECRET_A, RAW_ID.trim())
    );
    tree.unmount();
  } finally {
    setNativeDeviceModel(null);
  }
});

test("Android and iOS use their native models with the platform included", async () => {
  for (const [realm, model, platform] of [
    ["android", "moto edge 60 pro", "android"],
    ["ios", "iPhone", "ios"]
  ] as const) {
    const latestForRealm = async () => {
      const read: ReadDeviceNativeIdentity = async () => ({ model, machineId: RAW_ID });
      let tree!: ReactTestRenderer;
      await act(async () => {
        tree = create(
          <Harness realm={realm} desktopType={null} accountSecret={SECRET_A} read={read} />
        );
      });
      await settle();
      const state = latest;
      tree.unmount();
      return state;
    };
    const state = await latestForRealm();
    expect(state?.nativeIdentityPlatform).toBe(platform);
    expect(state?.deviceLabelVersion).toBe(1);
    expect(state?.deviceIdentity).toEqual({
      machineId: deriveAccountMachineId(SECRET_A, RAW_ID),
      platform
    });
  }
  setNativeDeviceModel(null);
});

test("a failed identity read keeps the fallback label and no machine id", async () => {
  setNativeDeviceModel(null);
  try {
    const read: ReadDeviceNativeIdentity = async () => {
      throw new Error("command missing");
    };
    await act(async () => {
      create(<Harness realm="desktop" desktopType="macos" accountSecret={SECRET_A} read={read} />);
    });
    await settle();
    expect(latest?.deviceLabelVersion).toBe(0);
    expect(latest?.deviceIdentity).toEqual({ machineId: null, platform: "macos" });
    expect(nativeAppDeviceLabel("macos", null)).toBe("Cottage on macOS");
  } finally {
    setNativeDeviceModel(null);
  }
});

function memoryValues() {
  const values = new Map<string, unknown>();
  return {
    async get(key: string) {
      return values.get(key);
    },
    async set(key: string, value: unknown) {
      values.set(key, value);
    }
  };
}

function fakeFakeEvolu() {
  const rows: DeviceRow[] = [];
  const evolu = {
    async loadQuery() {
      return rows;
    },
    subscribeQuery() {
      return () => {};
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
  return { evolu, rows };
}

function CredentialHarness({
  evolu,
  values,
  read
}: {
  readonly evolu: M1Evolu;
  readonly values: ReturnType<typeof memoryValues>;
  readonly read: ReadDeviceNativeIdentity;
}) {
  const { deviceLabelVersion, deviceIdentity } = useDeviceNativeIdentity({
    realm: "desktop",
    desktopType: "macos",
    accountSecret: SECRET_A,
    read
  });
  const createStore = useCallback(() => values, [values]);
  const state = useDeviceCredentials({
    evolu,
    authUserId: "account-a",
    accountSecret: SECRET_A,
    createStore,
    refreshLabelVersion: deviceLabelVersion,
    identity: deviceIdentity
  });
  return <pre>{JSON.stringify({ state, deviceIdentity })}</pre>;
}

test("a late native identity refreshes the generated row label and stores the derived id", async () => {
  let resolveRead!: (identity: { model: string; machineId: string }) => void;
  const read: ReadDeviceNativeIdentity = () =>
    new Promise((resolve) => {
      resolveRead = resolve;
    });
  const { evolu, rows } = fakeFakeEvolu();
  const values = memoryValues();
  let tree!: ReactTestRenderer;
  setNativeDeviceModel(null);
  try {
    await act(async () => {
      tree = create(<CredentialHarness evolu={evolu} values={values} read={read} />);
    });
    await settle(25);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.machineId).toBeNull();
    expect(String(rows[0]!.platform)).toBe("macos");
    (rows[0] as unknown as { label: string }).label = "Cottage on macOS";

    await act(async () => {
      resolveRead({ model: "MacBook Pro", machineId: RAW_ID });
    });
    await settle(25);

    const expected = deriveAccountMachineId(SECRET_A, RAW_ID);
    expect(expected).not.toBeNull();
    expect(rows).toHaveLength(1);
    expect(expected).not.toBeNull();
    expect(String(rows[0]!.machineId)).toBe(expected!);
    expect(String(rows[0]!.platform)).toBe("macos");
    expect(String(rows[0]!.label)).not.toBe("Cottage on macOS");
    expect(JSON.stringify(rows)).not.toContain(RAW_ID);
    tree.unmount();
  } finally {
    setNativeDeviceModel(null);
  }
});
