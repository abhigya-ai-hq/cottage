import { expect, test } from "bun:test";
import {
  CONTROL_KEY_LENGTH,
  ControlTargetError,
  parseControlKey,
  readDeviceControlKeys,
  readExecutionDeviceId,
  resolveExecutionDevice,
  setExecutionDeviceId,
  setOwnDeviceControlKey
} from "./controlTargets";
import type { ConversationRow, DeviceRow, M1Evolu } from "./evoluSchema";

type Row = Record<string, unknown>;
type Tables = { conversation: Row[]; device: Row[] };

const KEY = "A".repeat(43);
const OTHER_KEY = "b".repeat(42) + "_";

function conversationRow(id: string, overrides: Row = {}): ConversationRow {
  return {
    id,
    title: "Chat",
    model: "model",
    startedAt: "2026-11-28T12:00:00.000Z",
    createdAt: "2026-11-28T12:00:00.000Z",
    updatedAt: null,
    isDeleted: 0,
    ownerId: "owner",
    ...overrides
  } as unknown as ConversationRow;
}

function deviceRow(deviceId: string, overrides: Row = {}): DeviceRow {
  return {
    id: `row-${deviceId}`,
    deviceId,
    publicKey: "public-key",
    credential: "credential",
    signedAt: "2026-11-28T12:00:00.000Z",
    revokedAt: null,
    label: "Chrome on macOS",
    controlKey: null,
    createdAt: "2026-11-28T12:00:00.000Z",
    updatedAt: null,
    isDeleted: 0,
    ownerId: "owner",
    ...overrides
  } as unknown as DeviceRow;
}

function createFakeEvolu(initial: { conversations?: Row[]; devices?: Row[] } = {}) {
  const tables: Tables = {
    conversation: [...(initial.conversations ?? [])],
    device: [...(initial.devices ?? [])]
  };
  let failNextUpdate = false;
  let throwNextUpdate = false;
  let failLoad = false;

  function rowsFor(query: unknown): Row[] {
    const sql = String(query);
    return sql.includes("device") ? tables.device : tables.conversation;
  }

  const evolu = {
    async loadQuery(query: unknown) {
      if (failLoad) throw new Error("load failed");
      return rowsFor(query);
    },
    update(
      table: "conversation" | "device",
      values: Row,
      options?: { onSuccess?: () => void; onError?: (error: unknown) => void }
    ) {
      if (throwNextUpdate) {
        throwNextUpdate = false;
        throw new Error("sync throw");
      }
      if (failNextUpdate) {
        failNextUpdate = false;
        options?.onError?.(new Error("refused"));
        return { id: values.id };
      }
      const row = tables[table].find((item) => item.id === values.id);
      if (!row) {
        options?.onError?.(new Error("missing"));
        return { id: values.id };
      }
      Object.assign(row, values);
      options?.onSuccess?.();
      return { id: values.id };
    }
  } as unknown as M1Evolu;

  return {
    evolu,
    tables,
    failNextUpdate: () => {
      failNextUpdate = true;
    },
    throwNextUpdate: () => {
      throwNextUpdate = true;
    },
    failLoad: () => {
      failLoad = true;
    }
  };
}

async function expectControlError(
  promise: Promise<unknown>,
  code: ControlTargetError["code"]
): Promise<void> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(ControlTargetError);
    expect((error as ControlTargetError).code).toBe(code);
    return;
  }
  throw new Error(`Expected ControlTargetError(${code})`);
}

test("parseControlKey accepts only 43-character base64url strings", () => {
  expect(CONTROL_KEY_LENGTH).toBe(43);
  expect(parseControlKey(KEY)).toBe(KEY);
  expect(parseControlKey(OTHER_KEY)).toBe(OTHER_KEY);
  // Every valid base64url character is accepted, including both padding-free
  // alphabet ends and digits.
  const mixed = "AZaz09-_".repeat(5) + "AZa";
  expect(mixed).toHaveLength(43);
  expect(parseControlKey(mixed)).toBe(mixed);

  expect(parseControlKey("A".repeat(42))).toBeNull();
  expect(parseControlKey("A".repeat(44))).toBeNull();
  expect(parseControlKey(`${"A".repeat(42)}=`)).toBeNull();
  expect(parseControlKey(`${"A".repeat(42)}+`)).toBeNull();
  expect(parseControlKey(`${"A".repeat(42)}/`)).toBeNull();
  expect(parseControlKey(` ${"A".repeat(42)}`)).toBeNull();
  expect(parseControlKey("")).toBeNull();
  expect(parseControlKey(null)).toBeNull();
  expect(parseControlKey(undefined)).toBeNull();
  expect(parseControlKey(42)).toBeNull();
});

test("readExecutionDeviceId reads a selected device and treats missing or blank as null", async () => {
  const { evolu } = createFakeEvolu({
    conversations: [
      conversationRow("conv-selected", { executionDeviceId: "device-b" }),
      conversationRow("conv-blank", { executionDeviceId: "   " }),
      conversationRow("conv-deleted", { executionDeviceId: "device-b", isDeleted: 1 })
    ]
  });

  expect(await readExecutionDeviceId(evolu, "conv-selected")).toBe("device-b");
  // A row written before the column existed has no value at all.
  expect(await readExecutionDeviceId(evolu, "conv-old")).toBeNull();
  expect(await readExecutionDeviceId(evolu, "conv-blank")).toBeNull();
  expect(await readExecutionDeviceId(evolu, "conv-deleted")).toBeNull();
  expect(await readExecutionDeviceId(evolu, "")).toBeNull();
});

test("readExecutionDeviceId returns null when the column is NULL", async () => {
  const { evolu } = createFakeEvolu({
    conversations: [conversationRow("conv-null", { executionDeviceId: null })]
  });
  expect(await readExecutionDeviceId(evolu, "conv-null")).toBeNull();
});

test("setExecutionDeviceId trims, writes the column, and clears it with null", async () => {
  const { evolu, tables } = createFakeEvolu({
    conversations: [conversationRow("conv-1", { title: "Keep me" })]
  });

  await setExecutionDeviceId(evolu, "conv-1", "  device-b  ");
  expect(tables.conversation[0]?.executionDeviceId).toBe("device-b");
  expect(tables.conversation[0]?.title).toBe("Keep me");

  await setExecutionDeviceId(evolu, "conv-1", null);
  expect(tables.conversation[0]?.executionDeviceId).toBeNull();
});

test("setExecutionDeviceId rejects blank or over-long device ids and bad conversation ids", async () => {
  const { evolu, tables } = createFakeEvolu({
    conversations: [conversationRow("conv-1")]
  });

  for (const bad of ["", "   ", "d".repeat(101)]) {
    await expectControlError(setExecutionDeviceId(evolu, "conv-1", bad), "invalid-device-id");
  }
  expect(tables.conversation[0]?.executionDeviceId).toBeUndefined();

  await expectControlError(setExecutionDeviceId(evolu, "", "device-b"), "invalid-conversation-id");
});

test("setExecutionDeviceId accepts a 100-character trimmed device id", async () => {
  const { evolu, tables } = createFakeEvolu({
    conversations: [conversationRow("conv-1")]
  });
  const id = "d".repeat(100);
  await setExecutionDeviceId(evolu, "conv-1", ` ${id} `);
  expect(tables.conversation[0]?.executionDeviceId).toBe(id);
});

test("setExecutionDeviceId throws ControlTargetError on a failed write", async () => {
  // A missing row fails the update through onError.
  const missing = createFakeEvolu({ conversations: [] });
  await expectControlError(
    setExecutionDeviceId(missing.evolu, "conv-1", "device-b"),
    "unavailable"
  );

  // A refused update fails the same way.
  const refused = createFakeEvolu({ conversations: [conversationRow("conv-1")] });
  refused.failNextUpdate();
  await expectControlError(
    setExecutionDeviceId(refused.evolu, "conv-1", "device-b"),
    "unavailable"
  );

  // A synchronous throw from the writer is also reported as a failure.
  const throws = createFakeEvolu({ conversations: [conversationRow("conv-1")] });
  throws.throwNextUpdate();
  await expectControlError(setExecutionDeviceId(throws.evolu, "conv-1", "device-b"), "unavailable");
});

test("resolveExecutionDevice returns the target when selected, otherwise the local device", () => {
  expect(resolveExecutionDevice("device-b", "device-a")).toBe("device-b");
  expect(resolveExecutionDevice(null, "device-a")).toBe("device-a");
  expect(resolveExecutionDevice(undefined, "device-a")).toBe("device-a");
  expect(resolveExecutionDevice("", "device-a")).toBe("device-a");
  expect(resolveExecutionDevice("   ", "device-a")).toBe("device-a");
});

test("readDeviceControlKeys returns only active, non-revoked rows with valid keys", async () => {
  const { evolu } = createFakeEvolu({
    devices: [
      deviceRow("device-a", { controlKey: KEY }),
      deviceRow("device-b", { controlKey: OTHER_KEY }),
      deviceRow("device-revoked", {
        controlKey: KEY,
        revokedAt: "2026-11-29T12:00:00.000Z"
      }),
      deviceRow("device-deleted", { controlKey: KEY, isDeleted: 1 }),
      deviceRow("device-no-key", { controlKey: null }),
      deviceRow("device-bad-key", { controlKey: "short" })
    ]
  });

  const keys = await readDeviceControlKeys(evolu);
  expect([...keys.entries()].sort()).toEqual([
    ["device-a", KEY],
    ["device-b", OTHER_KEY]
  ]);
  expect(keys.get("device-revoked")).toBeUndefined();
  expect(keys.get("device-deleted")).toBeUndefined();
  expect(keys.get("device-no-key")).toBeUndefined();
  expect(keys.get("device-bad-key")).toBeUndefined();
});

test("readDeviceControlKeys skips rows with a blank device id and reports read failure", async () => {
  const { evolu } = createFakeEvolu({
    devices: [deviceRow("", { controlKey: KEY })]
  });
  expect((await readDeviceControlKeys(evolu)).size).toBe(0);

  const failing = createFakeEvolu();
  failing.failLoad();
  await expectControlError(readDeviceControlKeys(failing.evolu), "unavailable");
});

test("setOwnDeviceControlKey updates only controlKey on the matching active row", async () => {
  const { evolu, tables } = createFakeEvolu({
    devices: [
      deviceRow("device-a", { label: "Chrome on macOS", credential: "signed-credential" }),
      deviceRow("device-b", { controlKey: OTHER_KEY, label: "Phone" })
    ]
  });

  await setOwnDeviceControlKey(evolu, "  device-a  ", KEY);

  const own = tables.device[0]!;
  expect(own.controlKey).toBe(KEY);
  expect(own.label).toBe("Chrome on macOS");
  expect(own.credential).toBe("signed-credential");
  expect(own.publicKey).toBe("public-key");
  expect(own.deviceId).toBe("device-a");
  expect(own.revokedAt).toBeNull();
  // The other device row is left alone.
  expect(tables.device[1]?.controlKey).toBe(OTHER_KEY);
});

test("setOwnDeviceControlKey refuses invalid keys and device ids", async () => {
  const { evolu, tables } = createFakeEvolu({ devices: [deviceRow("device-a")] });

  await expectControlError(
    setOwnDeviceControlKey(evolu, "device-a", "short"),
    "invalid-control-key"
  );
  await expectControlError(setOwnDeviceControlKey(evolu, "", KEY), "invalid-device-id");
  await expectControlError(
    setOwnDeviceControlKey(evolu, "d".repeat(101), KEY),
    "invalid-device-id"
  );
  expect(tables.device[0]?.controlKey).toBeNull();
});

test("setOwnDeviceControlKey errors when no active row matches", async () => {
  const missing = createFakeEvolu({ devices: [deviceRow("device-a")] });
  await expectControlError(
    setOwnDeviceControlKey(missing.evolu, "device-missing", KEY),
    "device-not-found"
  );

  const revoked = createFakeEvolu({
    devices: [
      deviceRow("device-a", {
        revokedAt: "2026-11-29T12:00:00.000Z"
      })
    ]
  });
  await expectControlError(
    setOwnDeviceControlKey(revoked.evolu, "device-a", KEY),
    "device-not-found"
  );

  const deleted = createFakeEvolu({
    devices: [deviceRow("device-a", { isDeleted: 1 })]
  });
  await expectControlError(
    setOwnDeviceControlKey(deleted.evolu, "device-a", KEY),
    "device-not-found"
  );
});

test("setOwnDeviceControlKey reports failed writes and failed reads", async () => {
  const refused = createFakeEvolu({ devices: [deviceRow("device-a")] });
  refused.failNextUpdate();
  await expectControlError(setOwnDeviceControlKey(refused.evolu, "device-a", KEY), "unavailable");
  expect(refused.tables.device[0]?.controlKey).toBeNull();

  const failing = createFakeEvolu({ devices: [deviceRow("device-a")] });
  failing.failLoad();
  await expectControlError(setOwnDeviceControlKey(failing.evolu, "device-a", KEY), "unavailable");
});
