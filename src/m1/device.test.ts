import { expect, test } from "bun:test";
import { ensureSqliteSchema, evoluSchemaToSqliteSchema } from "@evolu/common/local-first";
import {
  DEVICE_CREDENTIAL_VERSION,
  DeviceCredentialError,
  appendCurrentDevice,
  base64UrlDecode,
  base64UrlEncode,
  createDeviceKeyRecord,
  deviceCredentialPayload,
  deviceKeyStorageKey,
  deviceVerificationWarning,
  ensureDeviceRow,
  loadOrCreateDeviceKey,
  loadStoredDeviceKey,
  loadStoredDeviceIdentity,
  readDeviceTable,
  revokeDeviceRow,
  shortDeviceId,
  signDeviceCredential,
  summarizeDeviceRows,
  verifyDeviceCredential,
  verifyDeviceRows,
  type DeviceKeyRecord,
  type DeviceKeyValueStore
} from "./device";
import { currentDeviceLabel, setNativeDeviceModel } from "./deviceLabel";
import { m1EvoluSchema, type DeviceRow, type M1Evolu } from "./evoluSchema";

const ACCOUNT_SECRET = new Uint8Array(32).fill(1);
const OTHER_SECRET = new Uint8Array(32).fill(2);
const USER = "account-a";
const NOW = () => new Date("2026-11-28T12:00:00.000Z");

function memoryStore(): DeviceKeyValueStore & {
  readonly values: Map<string, unknown>;
} {
  const values = new Map<string, unknown>();
  return {
    values,
    async get(key) {
      return values.get(key);
    },
    async set(key, value) {
      values.set(key, value);
    }
  };
}

test("a device credential signs and verifies with the account signing key", () => {
  const record = createDeviceKeyRecord(USER, ACCOUNT_SECRET, NOW);
  expect(
    verifyDeviceCredential(
      {
        authUserId: USER,
        deviceId: record.deviceId,
        publicKey: record.publicKey,
        createdAt: record.createdAt,
        credential: record.credential
      },
      ACCOUNT_SECRET
    )
  ).toBe(true);
});

test("one-bit tampering and a wrong account key are rejected", () => {
  const record = createDeviceKeyRecord(USER, ACCOUNT_SECRET, NOW);
  const signature = base64UrlDecode(record.credential, 64);
  signature[0] ^= 1;
  const tampered = base64UrlEncode(signature);
  expect(
    verifyDeviceCredential(
      {
        authUserId: USER,
        deviceId: record.deviceId,
        publicKey: record.publicKey,
        createdAt: record.createdAt,
        credential: tampered
      },
      ACCOUNT_SECRET
    )
  ).toBe(false);

  expect(
    verifyDeviceCredential(
      {
        authUserId: USER,
        deviceId: record.deviceId,
        publicKey: record.publicKey,
        createdAt: record.createdAt,
        credential: record.credential
      },
      OTHER_SECRET
    )
  ).toBe(false);
});

test("canonical framing binds version, account, device, public key and timestamp", () => {
  const record = createDeviceKeyRecord(USER, ACCOUNT_SECRET, NOW);
  const payload = deviceCredentialPayload({
    authUserId: USER,
    deviceId: record.deviceId,
    publicKey: record.publicKey,
    createdAt: record.createdAt
  });
  expect(payload[0]).toBe(DEVICE_CREDENTIAL_VERSION);
  expect(() =>
    deviceCredentialPayload({
      authUserId: USER,
      deviceId: record.deviceId,
      publicKey: record.publicKey,
      createdAt: "not-a-date"
    })
  ).toThrow(DeviceCredentialError);
  expect(
    signDeviceCredential(
      {
        authUserId: USER,
        deviceId: record.deviceId,
        publicKey: record.publicKey,
        createdAt: record.createdAt
      },
      ACCOUNT_SECRET
    )
  ).toBe(record.credential);
});

test("device key storage is account-scoped and load is idempotent", async () => {
  const store = memoryStore();
  const first = await loadOrCreateDeviceKey({
    userId: USER,
    accountSecret: ACCOUNT_SECRET,
    store,
    now: NOW
  });
  const second = await loadOrCreateDeviceKey({
    userId: USER,
    accountSecret: ACCOUNT_SECRET,
    store,
    now: NOW
  });
  expect(second).toEqual(first);
  expect(store.values.has(deviceKeyStorageKey(USER))).toBe(true);
  expect(store.values.has(deviceKeyStorageKey("account-b"))).toBe(false);
  expect(store.values.get(deviceKeyStorageKey(USER))).toEqual(first);
});

test("account B cannot read or verify account A's device key material", async () => {
  const store = memoryStore();
  const a = await loadOrCreateDeviceKey({
    userId: "account-a",
    accountSecret: ACCOUNT_SECRET,
    store,
    now: NOW
  });
  const b = await loadOrCreateDeviceKey({
    userId: "account-b",
    accountSecret: OTHER_SECRET,
    store,
    now: NOW
  });
  expect(b.privateKey).not.toBe(a.privateKey);
  expect(b.userId).toBe("account-b");
  expect(store.values.has(deviceKeyStorageKey("account-b"))).toBe(true);
  expect(
    verifyDeviceCredential(
      {
        authUserId: "account-a",
        deviceId: a.deviceId,
        publicKey: a.publicKey,
        createdAt: a.createdAt,
        credential: a.credential
      },
      OTHER_SECRET
    )
  ).toBe(false);
});

test("a stored device key that does not verify is rejected, not replaced", async () => {
  const store = memoryStore();
  const record = createDeviceKeyRecord(USER, ACCOUNT_SECRET, NOW);
  store.values.set(deviceKeyStorageKey(USER), { ...record, credential: "bad" });
  await expect(
    loadOrCreateDeviceKey({ userId: USER, accountSecret: ACCOUNT_SECRET, store, now: NOW })
  ).rejects.toMatchObject({ code: "invalid-credential" });
});

test("ensureDeviceRow appends once and verification lists a tampered row", async () => {
  const record = createDeviceKeyRecord(USER, ACCOUNT_SECRET, NOW);
  let rows: DeviceRow[] = [];
  const evolu = {
    async loadQuery() {
      return rows;
    },
    insert(_table: string, values: Record<string, unknown>, options?: { onSuccess?: () => void }) {
      rows = [
        {
          ...values,
          id: "evolu-row",
          createdAt: values.signedAt,
          updatedAt: null,
          isDeleted: null,
          ownerId: "owner"
        } as unknown as DeviceRow
      ];
      options?.onSuccess?.();
      return { id: "evolu-row" };
    }
  } as unknown as M1Evolu;

  await ensureDeviceRow(evolu, record);
  await ensureDeviceRow(evolu, record);
  expect(rows).toHaveLength(1);

  const good = verifyDeviceRows(rows, USER, ACCOUNT_SECRET);
  expect(good.validDeviceIds).toEqual([record.deviceId]);
  expect(good.invalidDeviceIds).toEqual([]);

  rows = [{ ...rows[0]!, credential: "tampered" } as DeviceRow];
  const bad = verifyDeviceRows(rows, USER, ACCOUNT_SECRET);
  expect(bad.validDeviceIds).toEqual([]);
  expect(bad.invalidDeviceIds).toEqual([record.deviceId]);
  expect(deviceVerificationWarning(bad)).toContain(record.deviceId);
  expect(deviceVerificationWarning(good)).toBeNull();
});

test("an existing own device row refreshes only its stale label", async () => {
  const store = memoryStore();
  const record = createDeviceKeyRecord(USER, ACCOUNT_SECRET, NOW);
  // The stored install record is a stale display cache, not truth.
  store.values.set(deviceKeyStorageKey(USER), { ...record, label: "Chrome on Android" });
  const other = createDeviceKeyRecord(USER, OTHER_SECRET, NOW);
  const updates: Array<{ table: string; values: Record<string, unknown> }> = [];
  let rows: DeviceRow[] = [
    rowFor(record, { label: "Chrome on Android" }),
    rowFor(other, { label: "Chrome on Android" })
  ];
  const evolu = {
    async loadQuery() {
      return rows;
    },
    insert() {
      throw new Error("should not insert");
    },
    update(table: string, values: Record<string, unknown>, options?: { onSuccess?: () => void }) {
      updates.push({ table, values });
      rows = rows.map((row) => (row.id === values.id ? ({ ...row, ...values } as DeviceRow) : row));
      options?.onSuccess?.();
      return { id: String(values.id) };
    }
  } as unknown as M1Evolu;

  await appendCurrentDevice({
    evolu,
    userId: USER,
    accountSecret: ACCOUNT_SECRET,
    store,
    now: NOW
  });

  const fresh = currentDeviceLabel();
  expect(String(rows[0]!.label)).toBe(fresh);
  expect(String(rows[0]!.credential)).toBe(record.credential);
  expect(String(rows[0]!.publicKey)).toBe(record.publicKey);
  expect(String(rows[0]!.signedAt)).toBe(record.createdAt);
  expect(rows[0]!.revokedAt).toBeNull();
  expect(String(rows[1]!.label)).toBe("Chrome on Android");
  expect(updates).toHaveLength(1);
  expect(updates[0]!.table).toBe("device");
  expect(Object.keys(updates[0]!.values).sort()).toEqual(["id", "label"]);
  expect(String(updates[0]!.values.label)).toBe(fresh);
});

test("an existing own device row is not written when its label already matches", async () => {
  const store = memoryStore();
  const record = createDeviceKeyRecord(USER, ACCOUNT_SECRET, NOW);
  store.values.set(deviceKeyStorageKey(USER), record);
  let updates = 0;
  const rows: DeviceRow[] = [rowFor(record, { label: currentDeviceLabel() })];
  const evolu = {
    async loadQuery() {
      return rows;
    },
    insert() {
      throw new Error("should not insert");
    },
    update() {
      updates += 1;
      throw new Error("should not update");
    }
  } as unknown as M1Evolu;

  await appendCurrentDevice({
    evolu,
    userId: USER,
    accountSecret: ACCOUNT_SECRET,
    store,
    now: NOW
  });

  expect(updates).toBe(0);
});

test("ensureDeviceRow never overwrites a name a person chose", async () => {
  const record = {
    ...createDeviceKeyRecord(USER, ACCOUNT_SECRET, NOW),
    label: "Cottage on Android"
  };
  const rows: DeviceRow[] = [rowFor(record, { label: "Reader's phone" })];
  let updates = 0;
  const evolu = {
    async loadQuery() {
      return rows;
    },
    update() {
      updates += 1;
      throw new Error("should not update");
    }
  } as unknown as M1Evolu;

  await ensureDeviceRow(evolu, record, "Cottage on Android");

  expect(updates).toBe(0);
  expect(String(rows[0]!.label)).toBe("Reader's phone");
});

test("ensureDeviceRow refreshes a historical Confide on Android label on launch", async () => {
  const record = {
    ...createDeviceKeyRecord(USER, ACCOUNT_SECRET, NOW),
    label: "Cottage on Android"
  };
  const rows: DeviceRow[] = [rowFor(record, { label: "Confide on Android" })];
  const updates: Array<Record<string, unknown>> = [];
  const evolu = {
    async loadQuery() {
      return rows;
    },
    update(_table: string, values: Record<string, unknown>, options?: { onSuccess?: () => void }) {
      updates.push(values);
      options?.onSuccess?.();
      return { id: String(values.id) };
    }
  } as unknown as M1Evolu;

  await ensureDeviceRow(evolu, record, "Cottage on Android");

  expect(updates).toHaveLength(1);
  expect(String(updates[0]!.id)).toBe(String(rows[0]!.id));
  expect(String(updates[0]!.label)).toBe("Cottage on Android");
});

test("ensureDeviceRow writes the fresh native label even when the row is stale", async () => {
  const record = {
    ...createDeviceKeyRecord(USER, ACCOUNT_SECRET, NOW),
    label: "Cottage on Android"
  };
  const rows: DeviceRow[] = [rowFor(record, { label: "Chrome on Android" })];
  const updates: Array<Record<string, unknown>> = [];
  const evolu = {
    async loadQuery() {
      return rows;
    },
    update(_table: string, values: Record<string, unknown>, options?: { onSuccess?: () => void }) {
      updates.push(values);
      options?.onSuccess?.();
      return { id: String(values.id) };
    }
  } as unknown as M1Evolu;

  await ensureDeviceRow(evolu, record, "Cottage on Android");

  expect(updates).toHaveLength(1);
  expect(String(updates[0]!.id)).toBe(String(rows[0]!.id));
  expect(String(updates[0]!.label)).toBe("Cottage on Android");
});

test("appendCurrentDevice writes machineId and platform when inserting this device", async () => {
  const store = memoryStore();
  const inserted: Array<Record<string, unknown>> = [];
  const evolu = {
    async loadQuery() {
      return [];
    },
    insert(_table: string, values: Record<string, unknown>, options?: { onSuccess?: () => void }) {
      inserted.push(values);
      options?.onSuccess?.();
      return { id: "evolu-row" };
    }
  } as unknown as M1Evolu;

  const record = await appendCurrentDevice({
    evolu,
    userId: USER,
    accountSecret: ACCOUNT_SECRET,
    store,
    now: NOW,
    identity: { machineId: " m_fixture-machine ", platform: "macos" }
  });

  expect(inserted).toHaveLength(1);
  expect(inserted[0]).toMatchObject({
    deviceId: record.deviceId,
    machineId: "m_fixture-machine",
    platform: "macos"
  });
});

test("an existing own row gains trimmed identity fields without rewriting its chosen label", async () => {
  const store = memoryStore();
  const record = createDeviceKeyRecord(USER, ACCOUNT_SECRET, NOW);
  store.values.set(deviceKeyStorageKey(USER), record);
  const updates: Array<Record<string, unknown>> = [];
  const rows: DeviceRow[] = [rowFor(record, { label: "Reader's phone" })];
  const evolu = {
    async loadQuery() {
      return rows;
    },
    insert() {
      throw new Error("should not insert");
    },
    update(_table: string, values: Record<string, unknown>, options?: { onSuccess?: () => void }) {
      updates.push(values);
      Object.assign(rows[0]!, values);
      options?.onSuccess?.();
      return { id: String(values.id) };
    }
  } as unknown as M1Evolu;

  await appendCurrentDevice({
    evolu,
    userId: USER,
    accountSecret: ACCOUNT_SECRET,
    store,
    now: NOW,
    identity: { machineId: "  m_fixture-machine  ", platform: "android" }
  });

  expect(updates).toHaveLength(1);
  expect(Object.keys(updates[0]!).sort()).toEqual(["id", "machineId", "platform"]);
  expect(updates[0]).toMatchObject({ machineId: "m_fixture-machine", platform: "android" });
  expect(String(rows[0]!.label)).toBe("Reader's phone");

  // A blank or missing identity never clears what the row already has.
  await appendCurrentDevice({
    evolu,
    userId: USER,
    accountSecret: ACCOUNT_SECRET,
    store,
    now: NOW,
    identity: { machineId: "   ", platform: null }
  });
  expect(updates).toHaveLength(1);
  expect(String(rows[0]!.machineId)).toBe("m_fixture-machine");
  expect(String(rows[0]!.platform)).toBe("android");
});

test("a model label from a native shell is neither replaced nor overwritten", async () => {
  setNativeDeviceModel("MacBook Pro");
  try {
    const record = { ...createDeviceKeyRecord(USER, ACCOUNT_SECRET, NOW), label: "MacBook Pro" };
    const rows: DeviceRow[] = [
      rowFor(record, { label: "MacBook Pro", machineId: "m_fixture-machine", platform: "macos" })
    ];
    const updates: Array<Record<string, unknown>> = [];
    const evolu = {
      async loadQuery() {
        return rows;
      },
      insert() {
        throw new Error("should not insert");
      },
      update(
        _table: string,
        values: Record<string, unknown>,
        options?: { onSuccess?: () => void }
      ) {
        updates.push(values);
        options?.onSuccess?.();
        return { id: String(values.id) };
      }
    } as unknown as M1Evolu;

    await ensureDeviceRow(evolu, record, undefined, {
      machineId: " m_fixture-machine ",
      platform: "macos"
    });
    expect(updates).toHaveLength(0);
    expect(String(rows[0]!.label)).toBe("MacBook Pro");
  } finally {
    setNativeDeviceModel(null);
  }
});

test("an iOS model label is not overwritten by the generic platform fallback", async () => {
  const record = {
    ...createDeviceKeyRecord(USER, ACCOUNT_SECRET, NOW),
    label: "iPhone"
  };
  const rows: DeviceRow[] = [
    rowFor(record, { label: "iPhone", machineId: "m_fixture-machine", platform: "ios" })
  ];
  const updates: Array<Record<string, unknown>> = [];
  const evolu = {
    async loadQuery() {
      return rows;
    },
    insert() {
      throw new Error("should not insert");
    },
    update(_table: string, values: Record<string, unknown>, options?: { onSuccess?: () => void }) {
      updates.push(values);
      options?.onSuccess?.();
      return { id: String(values.id) };
    }
  } as unknown as M1Evolu;

  await ensureDeviceRow(evolu, record, "Cottage on iPhone", {
    machineId: "m_fixture-machine",
    platform: "ios"
  });
  expect(updates).toHaveLength(0);
  expect(String(rows[0]!.label)).toBe("iPhone");
});

test("a row written before machineId and platform existed stays readable without them", async () => {
  const store = memoryStore();
  const record = {
    ...createDeviceKeyRecord(USER, ACCOUNT_SECRET, NOW),
    label: "Cottage on macOS"
  };
  store.values.set(deviceKeyStorageKey(USER), record);
  const legacyRow = {
    deviceId: record.deviceId,
    publicKey: record.publicKey,
    credential: record.credential,
    signedAt: record.createdAt,
    revokedAt: null,
    label: "Cottage on macOS",
    id: `row-${record.deviceId}`,
    createdAt: record.createdAt,
    updatedAt: null,
    isDeleted: null,
    ownerId: "owner"
  } as unknown as DeviceRow;
  const updates: Array<Record<string, unknown>> = [];
  const evolu = {
    async loadQuery() {
      return [legacyRow];
    },
    insert() {
      throw new Error("should not insert");
    },
    update(_table: string, values: Record<string, unknown>, options?: { onSuccess?: () => void }) {
      updates.push(values);
      options?.onSuccess?.();
      return { id: String(values.id) };
    }
  } as unknown as M1Evolu;

  // The old row reads NULL for the new columns in SQLite; it is upgraded in
  // place once identity arrives and gains a model label.
  await ensureDeviceRow(evolu, record, "MacBook Pro", {
    machineId: "m_fixture-machine",
    platform: "macos"
  });
  expect(updates).toHaveLength(1);
  expect(updates[0]).toMatchObject({
    machineId: "m_fixture-machine",
    platform: "macos",
    label: "MacBook Pro"
  });
});

test("Evolu's additive schema creates the device table without altering conversations", () => {
  const oldSchema = {
    conversation: m1EvoluSchema.conversation,
    message: m1EvoluSchema.message
  };
  const oldSqlite = evoluSchemaToSqliteSchema(oldSchema);
  const newSqlite = evoluSchemaToSqliteSchema(m1EvoluSchema);
  const statements: string[] = [];
  const sqlite = {
    exec(query: { readonly sql: string }) {
      statements.push(query.sql);
      return { rows: [] };
    }
  } as unknown as Parameters<typeof ensureSqliteSchema>[0]["sqlite"];

  ensureSqliteSchema({ sqlite })(newSqlite, oldSqlite);
  expect(statements.some((statement) => statement.includes('create table "device"'))).toBe(true);
  expect(statements.some((statement) => statement.includes('alter table "conversation"'))).toBe(
    false
  );
  expect(statements.some((statement) => statement.includes('alter table "message"'))).toBe(false);
});

test("appendCurrentDevice is idempotent and revocation is metadata-only", async () => {
  const store = memoryStore();
  let rows: DeviceRow[] = [];
  const evolu = {
    async loadQuery() {
      return rows;
    },
    insert(_table: string, values: Record<string, unknown>, options?: { onSuccess?: () => void }) {
      rows = [
        {
          ...values,
          id: "evolu-row",
          createdAt: values.signedAt,
          updatedAt: null,
          isDeleted: null,
          ownerId: "owner"
        } as unknown as DeviceRow
      ];
      options?.onSuccess?.();
      return { id: "evolu-row" };
    },
    update(_table: string, values: Record<string, unknown>, options?: { onSuccess?: () => void }) {
      rows = rows.map((row) => (row.id === values.id ? ({ ...row, ...values } as DeviceRow) : row));
      options?.onSuccess?.();
      return { id: String(values.id) };
    }
  } as unknown as M1Evolu;

  const first = await appendCurrentDevice({
    evolu,
    userId: USER,
    accountSecret: ACCOUNT_SECRET,
    store,
    now: NOW
  });
  const second = await appendCurrentDevice({
    evolu,
    userId: USER,
    accountSecret: ACCOUNT_SECRET,
    store,
    now: NOW
  });
  expect(second.deviceId).toBe(first.deviceId);
  expect(rows).toHaveLength(1);
  expect(String(rows[0]!.deviceId)).toBe(first.deviceId);
  expect(rows[0]!.revokedAt).toBeNull();

  expect(await revokeDeviceRow({ evolu, deviceId: first.deviceId, revokedAt: NOW() })).toBe(true);
  expect(String(rows[0]!.revokedAt)).toBe("2026-11-28T12:00:00.000Z");
  expect(await revokeDeviceRow({ evolu, deviceId: first.deviceId, revokedAt: NOW() })).toBe(true);
  expect(await revokeDeviceRow({ evolu, deviceId: "missing-device", revokedAt: NOW() })).toBe(
    false
  );

  const verification = verifyDeviceRows(rows, USER, ACCOUNT_SECRET);
  expect(verification.validDeviceIds).toEqual([first.deviceId]);
  expect(verification.revokedDeviceIds).toEqual([first.deviceId]);
});

test("adopting a linked secret replaces a stale device key", async () => {
  const store = memoryStore();
  const stale = createDeviceKeyRecord(USER, OTHER_SECRET, NOW);
  store.values.set(deviceKeyStorageKey(USER), stale);

  let rows: DeviceRow[] = [];
  const evolu = {
    async loadQuery() {
      return rows;
    },
    insert(_table: string, values: Record<string, unknown>, options?: { onSuccess?: () => void }) {
      rows = [
        {
          ...values,
          id: "linked-row",
          createdAt: values.signedAt,
          updatedAt: null,
          isDeleted: null,
          ownerId: "owner"
        } as unknown as DeviceRow
      ];
      options?.onSuccess?.();
      return { id: "linked-row" };
    }
  } as unknown as M1Evolu;

  await expect(
    appendCurrentDevice({ evolu, userId: USER, accountSecret: ACCOUNT_SECRET, store, now: NOW })
  ).rejects.toMatchObject({ code: "invalid-credential" });

  const replaced = await appendCurrentDevice({
    evolu,
    userId: USER,
    accountSecret: ACCOUNT_SECRET,
    store,
    now: NOW,
    replaceInvalid: true
  });
  expect(replaced.deviceId).not.toBe(stale.deviceId);
  expect(replaced.credential).not.toBe(stale.credential);
  expect(
    verifyDeviceCredential(
      {
        authUserId: USER,
        deviceId: replaced.deviceId,
        publicKey: replaced.publicKey,
        createdAt: replaced.createdAt,
        credential: replaced.credential
      },
      ACCOUNT_SECRET
    )
  ).toBe(true);
  expect(rows).toHaveLength(1);
  expect(verifyDeviceRows(rows, USER, ACCOUNT_SECRET).validDeviceIds).toEqual([replaced.deviceId]);
});

function rowFor(
  record: DeviceKeyRecord,
  options: {
    readonly revokedAt?: string | null;
    readonly isDeleted?: number | null;
    readonly label?: string | null;
    readonly machineId?: string | null;
    readonly platform?: string | null;
  } = {}
): DeviceRow {
  return {
    deviceId: record.deviceId,
    publicKey: record.publicKey,
    credential: record.credential,
    signedAt: record.createdAt,
    revokedAt: options.revokedAt ?? null,
    label: options.label ?? null,
    machineId: options.machineId ?? null,
    platform: options.platform ?? null,
    id: `row-${record.deviceId}`,
    createdAt: record.createdAt,
    updatedAt: null,
    isDeleted: options.isDeleted ?? null,
    ownerId: "owner"
  } as unknown as DeviceRow;
}

test("the device table reports removal state and time instead of dropping rows", () => {
  const young = createDeviceKeyRecord(
    USER,
    ACCOUNT_SECRET,
    () => new Date("2026-11-20T09:00:00.000Z")
  );
  const old = createDeviceKeyRecord(
    USER,
    ACCOUNT_SECRET,
    () => new Date("2026-11-10T09:00:00.000Z")
  );
  const removed = createDeviceKeyRecord(
    USER,
    ACCOUNT_SECRET,
    () => new Date("2026-11-01T09:00:00.000Z")
  );

  const entries = summarizeDeviceRows(
    [rowFor(young), rowFor(old), rowFor(removed, { revokedAt: "2026-11-28T12:00:00.000Z" })],
    { authUserId: USER, accountSecret: ACCOUNT_SECRET, localDeviceId: young.deviceId }
  );

  // Removed rows come first, then the active rows newest first.
  expect(entries.map((entry) => entry.deviceId)).toEqual([
    removed.deviceId,
    young.deviceId,
    old.deviceId
  ]);
  expect(entries[0]).toMatchObject({
    state: "revoked",
    revokedAt: "2026-11-28T12:00:00.000Z",
    signedAt: removed.createdAt,
    local: false
  });
  expect(entries[1]).toMatchObject({
    state: "active",
    revokedAt: null,
    local: true
  });
});

test("a tampered row keeps its removal claim but is never reported as removed", () => {
  const record = createDeviceKeyRecord(USER, ACCOUNT_SECRET, NOW);
  const row = {
    ...rowFor(record, { revokedAt: "2026-11-28T12:00:00.000Z" }),
    credential: "tampered"
  };

  const [entry] = summarizeDeviceRows([row] as DeviceRow[], {
    authUserId: USER,
    accountSecret: ACCOUNT_SECRET
  });

  expect(entry).toMatchObject({
    deviceId: record.deviceId,
    state: "unverified",
    signedAt: null,
    revokedAt: "2026-11-28T12:00:00.000Z",
    local: false
  });
});

test("a verified device row carries platform and a tampered row drops it", () => {
  const record = createDeviceKeyRecord(USER, ACCOUNT_SECRET, NOW);
  const [verified] = summarizeDeviceRows([rowFor(record, { platform: "android" })], {
    authUserId: USER,
    accountSecret: ACCOUNT_SECRET
  });
  expect(verified).toMatchObject({ state: "active", platform: "android" });

  const tampered = {
    ...rowFor(record, { platform: "android" }),
    credential: "tampered"
  };
  const [unverified] = summarizeDeviceRows([tampered] as DeviceRow[], {
    authUserId: USER,
    accountSecret: ACCOUNT_SECRET
  });
  expect(unverified?.state).toBe("unverified");
  expect(unverified?.platform).toBeUndefined();
});

test("a row signed for another account and a deleted row grant nothing", () => {
  const record = createDeviceKeyRecord(USER, OTHER_SECRET, NOW);
  const deleted = createDeviceKeyRecord(USER, ACCOUNT_SECRET, NOW);

  const entries = summarizeDeviceRows([rowFor(record), rowFor(deleted, { isDeleted: 1 })], {
    authUserId: USER,
    accountSecret: ACCOUNT_SECRET
  });

  expect(entries).toHaveLength(1);
  expect(entries[0]).toMatchObject({ deviceId: record.deviceId, state: "unverified" });
});

test("readDeviceTable loads the device query and summarizes it", async () => {
  const record = createDeviceKeyRecord(USER, ACCOUNT_SECRET, NOW);
  let queries = 0;
  const evolu = {
    async loadQuery() {
      queries += 1;
      return [rowFor(record, { revokedAt: "2026-11-28T12:00:00.000Z" })];
    }
  } as unknown as Pick<M1Evolu, "loadQuery">;

  const entries = await readDeviceTable({
    evolu,
    authUserId: USER,
    accountSecret: ACCOUNT_SECRET,
    localDeviceId: record.deviceId
  });

  expect(queries).toBe(1);
  expect(entries).toEqual([
    {
      deviceId: record.deviceId,
      state: "revoked",
      label: null,
      signedAt: record.createdAt,
      revokedAt: "2026-11-28T12:00:00.000Z",
      local: true
    }
  ]);
});

test("shortDeviceId keeps a short id and abbreviates a public key", () => {
  expect(shortDeviceId("short-id")).toBe("short-id");
  expect(shortDeviceId("")).toBe("Unknown device");
  expect(shortDeviceId("abcdefghijklmnopqrstuvwxyz0123456789")).toBe("abcdefgh…6789");
});

test("the stored device key is readable for display and never created by a read", async () => {
  const record = createDeviceKeyRecord(USER, ACCOUNT_SECRET, NOW);
  const store = memoryStore();
  store.values.set(deviceKeyStorageKey(USER), record);

  const loaded = await loadStoredDeviceKey({
    userId: USER,
    accountSecret: ACCOUNT_SECRET,
    store
  });
  expect(loaded?.deviceId).toBe(record.deviceId);

  // A read never writes: a missing record stays missing.
  const empty = memoryStore();
  expect(
    await loadStoredDeviceKey({ userId: USER, accountSecret: ACCOUNT_SECRET, store: empty })
  ).toBeNull();
  expect(empty.values.size).toBe(0);
});

test("the install id is readable without the Account Secret, from a self-consistent key", async () => {
  const record = createDeviceKeyRecord(USER, ACCOUNT_SECRET, NOW);
  const store = memoryStore();
  store.values.set(deviceKeyStorageKey(USER), record);

  expect(await loadStoredDeviceIdentity({ userId: USER, store })).toBe(record.deviceId);

  // The key's own seed, public key and id must agree; a credential that does
  // not verify does not matter for a display mark.
  const swapped = memoryStore();
  swapped.values.set(deviceKeyStorageKey(USER), {
    ...record,
    deviceId: createDeviceKeyRecord(USER, ACCOUNT_SECRET, NOW).deviceId
  });
  expect(await loadStoredDeviceIdentity({ userId: USER, store: swapped })).toBeNull();

  // A read never writes.
  const empty = memoryStore();
  expect(await loadStoredDeviceIdentity({ userId: USER, store: empty })).toBeNull();
  expect(empty.values.size).toBe(0);
});

test("a foreign, re-signed or tampered install key is not this device", async () => {
  const record = createDeviceKeyRecord(USER, ACCOUNT_SECRET, NOW);

  const cases: readonly unknown[] = [
    createDeviceKeyRecord("account-b", ACCOUNT_SECRET, NOW),
    createDeviceKeyRecord(USER, OTHER_SECRET, NOW),
    { ...record, credential: "tampered" },
    { ...record, userId: "account-b" }
  ];

  for (const value of cases) {
    const store = memoryStore();
    store.values.set(deviceKeyStorageKey(USER), value);
    expect(
      await loadStoredDeviceKey({ userId: USER, accountSecret: ACCOUNT_SECRET, store })
    ).toBeNull();
  }
});

test("an empty device id stays empty for the UI to label", () => {
  const [entry] = summarizeDeviceRows(
    [{ ...rowFor(createDeviceKeyRecord(USER, ACCOUNT_SECRET, NOW)), deviceId: "" }] as DeviceRow[],
    { authUserId: USER, accountSecret: ACCOUNT_SECRET }
  );
  expect(entry?.deviceId).toBe("");
  expect(entry?.state).toBe("unverified");
  expect(shortDeviceId(entry?.deviceId ?? "")).toBe("Unknown device");
});
