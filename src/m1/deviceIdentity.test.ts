import { expect, test } from "bun:test";
import {
  DEVICE_IDENTITY_COMMAND,
  DEVICE_MACHINE_ID_MAX_LENGTH,
  NO_NATIVE_DEVICE_IDENTITY,
  deriveAccountMachineId,
  isNativeDeviceIdentityShell,
  normalizeNativeDeviceIdentity,
  readNativeDeviceIdentity
} from "./deviceIdentity";

const SECRET_A = new Uint8Array(32).fill(0x11);
const SECRET_B = new Uint8Array(32).fill(0x22);
const RAW_ID = "FIXTURE-RAW-MACHINE-ID";

test("derives a stable opaque id from the same account secret and raw id", () => {
  const first = deriveAccountMachineId(SECRET_A, RAW_ID);
  const second = deriveAccountMachineId(SECRET_A, `  ${RAW_ID}  `);
  expect(first).not.toBeNull();
  expect(second).toBe(first);
  expect(first).toMatch(/^m_[A-Za-z0-9_-]+$/);
  expect(first).not.toContain(RAW_ID);
  expect(first!.length).toBeLessThanOrEqual(DEVICE_MACHINE_ID_MAX_LENGTH);
});

test("scopes the opaque id to the account secret", () => {
  const accountA = deriveAccountMachineId(SECRET_A, RAW_ID);
  const accountB = deriveAccountMachineId(SECRET_B, RAW_ID);
  expect(accountA).not.toBeNull();
  expect(accountB).not.toBeNull();
  expect(accountA).not.toBe(accountB);
});

test("different raw machine ids derive different opaque ids", () => {
  const one = deriveAccountMachineId(SECRET_A, "FIXTURE-RAW-MACHINE-ID-1");
  const two = deriveAccountMachineId(SECRET_A, "FIXTURE-RAW-MACHINE-ID-2");
  expect(one).not.toBeNull();
  expect(two).not.toBeNull();
  expect(one).not.toBe(two);
});

test("blank or absent inputs derive no machine id", () => {
  expect(deriveAccountMachineId(SECRET_A, "")).toBeNull();
  expect(deriveAccountMachineId(SECRET_A, "   ")).toBeNull();
  expect(deriveAccountMachineId(SECRET_A, null)).toBeNull();
  expect(deriveAccountMachineId(SECRET_A, undefined)).toBeNull();
  expect(deriveAccountMachineId(null, RAW_ID)).toBeNull();
  expect(deriveAccountMachineId(undefined, RAW_ID)).toBeNull();
  expect(deriveAccountMachineId(new Uint8Array(), RAW_ID)).toBeNull();
});

test("normalizes a native response and bounds its fields", () => {
  expect(normalizeNativeDeviceIdentity(null)).toEqual(NO_NATIVE_DEVICE_IDENTITY);
  expect(normalizeNativeDeviceIdentity("garbage")).toEqual(NO_NATIVE_DEVICE_IDENTITY);
  expect(
    normalizeNativeDeviceIdentity({ model: "  MacBook Pro  ", machineId: "  FIXTURE-ID  " })
  ).toEqual({ model: "MacBook Pro", machineId: "FIXTURE-ID" });
  expect(normalizeNativeDeviceIdentity({ model: "   ", machineId: 3 })).toEqual(
    NO_NATIVE_DEVICE_IDENTITY
  );
  const longModel = "x".repeat(200);
  const longId = "y".repeat(200);
  expect(normalizeNativeDeviceIdentity({ model: longModel, machineId: longId })).toEqual({
    model: "x".repeat(100),
    machineId: "y".repeat(128)
  });
});

test("web shells never call the native identity command", async () => {
  let calls = 0;
  const invoke = async () => {
    calls += 1;
    return { model: "MacBook Pro", machineId: "FIXTURE-ID" };
  };
  expect(isNativeDeviceIdentityShell("web")).toBe(false);
  expect(isNativeDeviceIdentityShell("macos")).toBe(true);
  const identity = await readNativeDeviceIdentity({ invoke, isNative: false });
  expect(identity).toEqual(NO_NATIVE_DEVICE_IDENTITY);
  expect(calls).toBe(0);
});

test("native shells read and normalize the identity command", async () => {
  const calls: Array<{ command: string; args: unknown }> = [];
  const identity = await readNativeDeviceIdentity({
    isNative: true,
    invoke: async (command, args) => {
      calls.push({ command, args });
      return { model: " MacBook Pro ", machineId: " FIXTURE-ID " };
    }
  });
  expect(identity).toEqual({ model: "MacBook Pro", machineId: "FIXTURE-ID" });
  expect(calls).toEqual([{ command: DEVICE_IDENTITY_COMMAND, args: {} }]);
});

test("a failed native identity read falls back to no identity", async () => {
  const identity = await readNativeDeviceIdentity({
    isNative: true,
    invoke: async () => {
      throw new Error("command missing");
    }
  });
  expect(identity).toEqual(NO_NATIVE_DEVICE_IDENTITY);
});
