import { expect, test } from "bun:test";
import { DeviceCredentialError } from "./device";
import { DEVICE_RENAME_MAX_LENGTH, renameDevice, validateDeviceLabel } from "./deviceRename";
import type { M1Evolu } from "./evoluSchema";

type UpdateOptions = {
  readonly onSuccess?: () => void;
  readonly onError?: (error: unknown) => void;
};

function fakeEvolu(
  rows: readonly Record<string, unknown>[],
  behavior: "success" | "error" | "throw" = "success"
): {
  evolu: Pick<M1Evolu, "loadQuery" | "update">;
  updates: Array<{ table: string; value: unknown }>;
} {
  const updates: Array<{ table: string; value: unknown }> = [];
  const evolu = {
    loadQuery: async () => rows,
    update: (table: string, value: unknown, options?: UpdateOptions) => {
      updates.push({ table, value });
      if (behavior === "throw") throw new Error("boom");
      if (behavior === "error") {
        options?.onError?.(new Error("failed"));
        return;
      }
      options?.onSuccess?.();
    }
  } as unknown as Pick<M1Evolu, "loadQuery" | "update">;
  return { evolu, updates };
}

test("validates and trims device labels", () => {
  expect(validateDeviceLabel("  Desk Mac  ")).toEqual({ ok: true, label: "Desk Mac" });
  expect(validateDeviceLabel("")).toEqual({ ok: false, reason: "empty" });
  expect(validateDeviceLabel("   \t\n ")).toEqual({ ok: false, reason: "empty" });
});

test("counts the label limit in Unicode code points", () => {
  const asciiLongest = "a".repeat(DEVICE_RENAME_MAX_LENGTH);
  expect(validateDeviceLabel(asciiLongest)).toEqual({ ok: true, label: asciiLongest });
  expect(validateDeviceLabel(`${asciiLongest}b`)).toEqual({ ok: false, reason: "too_long" });

  // 100 emoji are 100 code points though 200 UTF-16 code units.
  const emojiLongest = "😀".repeat(DEVICE_RENAME_MAX_LENGTH);
  expect(validateDeviceLabel(emojiLongest)).toEqual({ ok: true, label: emojiLongest });
  expect(validateDeviceLabel("😀".repeat(DEVICE_RENAME_MAX_LENGTH + 1))).toEqual({
    ok: false,
    reason: "too_long"
  });
});

test("renames the live device row and trims the stored label", async () => {
  const { evolu, updates } = fakeEvolu([
    { id: "row-1", deviceId: "device-a", label: "Old name", isDeleted: null }
  ]);

  await renameDevice(evolu, "device-a", "  Desk Mac  ");

  expect(updates).toEqual([{ table: "device", value: { id: "row-1", label: "Desk Mac" } }]);
});

test("refuses an invalid label before reading or writing", async () => {
  const { evolu, updates } = fakeEvolu([
    { id: "row-1", deviceId: "device-a", label: "Old name", isDeleted: null }
  ]);

  await expect(renameDevice(evolu, "device-a", "   ")).rejects.toThrow();
  await expect(renameDevice(evolu, "device-a", "x".repeat(101))).rejects.toThrow();
  expect(updates).toHaveLength(0);
});

test("a missing or deleted row rejects with unavailable", async () => {
  const missing = fakeEvolu([
    { id: "row-1", deviceId: "device-b", label: "Other", isDeleted: null }
  ]);
  await expect(renameDevice(missing.evolu, "device-a", "Desk Mac")).rejects.toMatchObject({
    name: "DeviceCredentialError",
    code: "unavailable"
  });
  expect(missing.updates).toHaveLength(0);

  const deleted = fakeEvolu([
    { id: "row-1", deviceId: "device-a", label: "Old name", isDeleted: 1 }
  ]);
  await expect(renameDevice(deleted.evolu, "device-a", "Desk Mac")).rejects.toBeInstanceOf(
    DeviceCredentialError
  );
  expect(deleted.updates).toHaveLength(0);
});

test("a failed write rejects with unavailable", async () => {
  const failed = fakeEvolu(
    [{ id: "row-1", deviceId: "device-a", label: "Old name", isDeleted: null }],
    "error"
  );
  await expect(renameDevice(failed.evolu, "device-a", "Desk Mac")).rejects.toMatchObject({
    name: "DeviceCredentialError",
    code: "unavailable"
  });

  const thrown = fakeEvolu(
    [{ id: "row-1", deviceId: "device-a", label: "Old name", isDeleted: null }],
    "throw"
  );
  await expect(renameDevice(thrown.evolu, "device-a", "Desk Mac")).rejects.toBeInstanceOf(
    DeviceCredentialError
  );
});
