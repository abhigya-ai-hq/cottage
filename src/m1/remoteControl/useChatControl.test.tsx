import { expect, test } from "bun:test";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import type { DeviceRow, M1Evolu } from "../evoluSchema";
import { normalizeCapabilities } from "../control/protocol";
import type { M1ChatControl, ControlPort, ControlStatus } from "./types";
import { TARGET_LOADING_REASON, useChatControl, type UseChatControlResult } from "./useChatControl";

const LOCAL = "local-device";
const DESKTOP = "desktop-device";
const PHONE = "phone-device";
const KEY = "A".repeat(43);

function deviceRow(
  deviceId: string,
  label: string,
  controlKey: string | null = null,
  identity: {
    readonly machineId?: string | null;
    readonly platform?: string | null;
    readonly signedAt?: string;
  } = {}
): DeviceRow {
  return {
    id: `row-${deviceId}`,
    deviceId,
    publicKey: "public-key",
    credential: "credential",
    signedAt: identity.signedAt ?? "2026-12-01T00:00:00.000Z",
    revokedAt: null,
    label,
    controlKey,
    machineId: identity.machineId ?? null,
    platform: identity.platform ?? null,
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: null,
    isDeleted: 0,
    ownerId: "owner"
  } as unknown as DeviceRow;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

function fakeEvolu(
  options: {
    executionByConversation?: Record<string, string | null>;
    devices?: DeviceRow[];
    conversationGate?: () => Promise<void>;
    updateGate?: () => Promise<void>;
  } = {}
) {
  const devices = options.devices ?? [
    deviceRow(LOCAL, "My laptop"),
    deviceRow(DESKTOP, "Studio Mac", "b".repeat(42) + "_"),
    deviceRow(PHONE, "Work phone", "c".repeat(42) + "_")
  ];
  const updates: Array<{ table: string; values: Record<string, unknown> }> = [];
  const rows = {
    device: devices,
    conversation: Object.entries(options.executionByConversation ?? { "conv-a": null }).map(
      ([id, executionDeviceId]) => ({ id, executionDeviceId, isDeleted: 0 })
    )
  };
  const evolu = {
    async loadQuery(query: unknown) {
      const text = String(query);
      if (text.includes("device")) return rows.device;
      if (text.includes("toolCall")) return [];
      if (text.includes("conversation")) {
        if (options.conversationGate !== undefined) await options.conversationGate();
        return rows.conversation;
      }
      return [];
    },
    update(
      table: "conversation" | "device",
      values: Record<string, unknown>,
      updateOptions?: { onSuccess?: () => void; onError?: (error: unknown) => void }
    ) {
      const apply = () => {
        updates.push({ table, values });
        if (table === "conversation" && typeof values.id === "string") {
          if ("executionDeviceId" in values) {
            const next = values.executionDeviceId as string | null;
            const existing = rows.conversation.find((row) => row.id === values.id);
            if (existing !== undefined) existing.executionDeviceId = next;
          }
        }
        updateOptions?.onSuccess?.();
      };
      if (options.updateGate !== undefined && table === "conversation") {
        void options.updateGate().then(apply, (error) => updateOptions?.onError?.(error));
      } else {
        apply();
      }
      return { id: values.id };
    }
  } as unknown as M1Evolu & { update: (...args: never[]) => unknown };
  return { evolu, updates, rows };
}

function fakeControlPort(
  options: {
    readonly online?: readonly {
      deviceId: string;
      capabilities: Parameters<typeof normalizeCapabilities>[0];
    }[];
    readonly sshHosts?: Readonly<
      Record<
        string,
        readonly {
          readonly alias: string;
          readonly hostname: string | null;
          readonly user: string | null;
          readonly port: number | null;
        }[]
      >
    >;
    ssh?: boolean;
    handler?: (deviceId: string, kind: string, payload: unknown) => unknown | Promise<unknown>;
  } = {}
) {
  let configured = false;
  let connected = false;
  const online = (
    options.online ?? [
      {
        deviceId: DESKTOP,
        capabilities: { host: true, agent: true, ssh: options.ssh ?? false }
      },
      {
        deviceId: PHONE,
        capabilities: { host: true, agent: true, ssh: options.ssh ?? false }
      }
    ]
  ).map((peer) => ({
    deviceId: peer.deviceId,
    capabilities: normalizeCapabilities(peer.capabilities)
  }));
  const statusListeners = new Set<(status: { connected: boolean; at: number }) => void>();
  const calls = {
    configure: 0,
    identity: 0,
    connect: 0,
    peerKeys: [] as Array<readonly { deviceId: string; controlKey: string }[]>,
    requests: [] as Array<{ deviceId: string; kind: string; payload: unknown }>
  };

  const port: ControlPort = {
    async configure() {
      calls.configure += 1;
      configured = true;
      connected = false;
      return status();
    },
    async identity() {
      calls.identity += 1;
      if (!configured) {
        const error = new Error("control is not configured") as Error & { code?: string };
        error.code = "not_configured";
        throw error;
      }
      return { publicKey: KEY };
    },
    async setPeerKeys(keys) {
      calls.peerKeys.push(keys);
    },
    async connect() {
      calls.connect += 1;
      const epoch = calls.connect;
      setTimeout(() => {
        if (calls.connect !== epoch) return;
        connected = true;
        for (const listener of [...statusListeners]) {
          listener({ connected: true, at: Date.now() });
        }
      }, 1);
      return status();
    },
    async disconnect() {
      connected = false;
      return status();
    },
    async status(): Promise<ControlStatus> {
      return status();
    },
    async request(deviceId, kind, payload) {
      calls.requests.push({ deviceId, kind, payload });
      if (options.handler !== undefined) {
        const result = await options.handler(deviceId, kind, payload);
        if (result !== undefined) return result;
      }
      if (kind === "session.start") return { started: true, hostKind: "local", hostAlias: null };
      if (kind === "session.prompt") return { accepted: true };
      if (kind === "session.cancel") return { cancelled: true };
      if (kind === "ssh.list") return { hosts: options.sshHosts?.[deviceId] ?? [] };
      return {};
    },
    subscribePresence() {
      return () => {};
    },
    subscribeStatus(listener) {
      statusListeners.add(listener);
      return () => statusListeners.delete(listener);
    },
    subscribeEvents() {
      return () => {};
    }
  };
  function status(): ControlStatus {
    return {
      configured,
      connected,
      userId: configured ? "user-1" : null,
      deviceId: configured ? LOCAL : null,
      ownPublicKey: configured ? KEY : null,
      online: connected ? online : []
    };
  }
  return { port, calls };
}

function controlOf(port: ControlPort, evolu: M1Evolu): M1ChatControl {
  return {
    port,
    evolu,
    localDeviceId: LOCAL,
    userId: "user-1",
    relayUrl: "wss://relay.example.test/control/v1",
    token: "jwt-token"
  };
}

let latest: UseChatControlResult | null = null;

function Harness(props: {
  control: M1ChatControl;
  conversationId: string | null;
  midChat?: boolean;
  loadLocalSshHosts?: Parameters<typeof useChatControl>[0]["loadLocalSshHosts"];
  projectTarget?: Parameters<typeof useChatControl>[0]["projectTarget"];
  pendingLegacyTarget?: Parameters<typeof useChatControl>[0]["pendingLegacyTarget"];
  targetStorage?: Parameters<typeof useChatControl>[0]["targetStorage"];
}) {
  latest = useChatControl({
    control: props.control,
    isWeb: false,
    conversationId: props.conversationId,
    midChat: props.midChat ?? false,
    loadLocalSshHosts: props.loadLocalSshHosts,
    projectTarget: props.projectTarget,
    pendingLegacyTarget: props.pendingLegacyTarget,
    targetStorage: props.targetStorage
  });
  return null;
}

async function settle(ms = 8): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, ms));
  });
}

test("target hydration blocks sending while loading and resets on conversation switch", async () => {
  const firstGate = deferred<void>();
  const secondGate = deferred<void>();
  const gates = [firstGate, secondGate];
  const { evolu } = fakeEvolu({
    executionByConversation: { "conv-a": DESKTOP, "conv-b": null },
    conversationGate: () => gates.shift()?.promise ?? Promise.resolve()
  });
  const fake = fakeControlPort();
  const control = controlOf(fake.port, evolu);
  let tree!: ReactTestRenderer;
  await act(async () => {
    tree = create(<Harness control={control} conversationId="conv-a" midChat />);
  });
  await settle();

  // Before the stored target arrives the saved device must not be assumed
  // local, and no send may slip through to the local runtime.
  expect(latest?.blocker).toBe(TARGET_LOADING_REASON);
  expect(latest?.runtime?.remoteActive).toBe(false);
  expect(latest?.currentTarget).toEqual({ kind: "local" });

  await act(async () => {
    firstGate.resolve();
  });
  await settle();
  expect(latest?.currentTarget).toEqual({ kind: "host", deviceId: DESKTOP });
  expect(latest?.blocker).toBeNull();
  expect(latest?.runtime?.remoteActive).toBe(true);

  // Switching conversation drops the previous remote target at once and
  // blocks sends until the new conversation's selection resolves.
  await act(async () => {
    tree.update(<Harness control={control} conversationId="conv-b" midChat />);
  });
  expect(latest?.currentTarget).toEqual({ kind: "local" });
  expect(latest?.blocker).toBe(TARGET_LOADING_REASON);
  await settle();
  expect(latest?.blocker).toBe(TARGET_LOADING_REASON);

  await act(async () => {
    secondGate.resolve();
  });
  await settle();
  expect(latest?.currentTarget).toEqual({ kind: "local" });
  expect(latest?.blocker).toBeNull();
  tree.unmount();
});

test("late device rows refresh own key publication and peer keys", async () => {
  const { evolu, rows, updates } = fakeEvolu({
    devices: [deviceRow(LOCAL, "My laptop"), deviceRow(DESKTOP, "Studio Mac", "b".repeat(42) + "_")]
  });
  let notifyDevices: (() => void) | null = null;
  (
    evolu as unknown as { subscribeQuery: (query: unknown) => (cb: () => void) => () => void }
  ).subscribeQuery = (query) => (callback) => {
    if (String(query).includes("device")) {
      notifyDevices = callback;
      return () => {
        notifyDevices = null;
      };
    }
    return () => {};
  };
  const fake = fakeControlPort();
  const control = controlOf(fake.port, evolu);
  let tree!: ReactTestRenderer;
  await act(async () => {
    tree = create(<Harness control={control} conversationId={null} />);
  });
  await settle();
  expect(fake.calls.peerKeys.at(-1)?.map((key) => key.deviceId)).toEqual([DESKTOP]);

  // The peer logs in later and its row arrives through Evolu sync.
  rows.device.push(deviceRow(PHONE, "Work phone", "c".repeat(42) + "_"));
  await act(async () => {
    notifyDevices?.();
  });
  await settle(20);
  expect(
    fake.calls.peerKeys
      .at(-1)
      ?.map((key) => key.deviceId)
      .sort()
  ).toEqual([DESKTOP, PHONE].sort());
  expect(
    updates.some((entry) => entry.table === "device" && entry.values.id === `row-${LOCAL}`)
  ).toBe(true);
  tree.unmount();
});

test("a synced device label refresh updates picker entries", async () => {
  const { evolu, rows } = fakeEvolu({
    devices: [
      deviceRow(LOCAL, "My laptop"),
      deviceRow(DESKTOP, "Studio Mac", "b".repeat(42) + "_"),
      deviceRow(PHONE, "Cottage on Android", "c".repeat(42) + "_")
    ]
  });
  const listeners: Array<() => void> = [];
  (
    evolu as unknown as { subscribeQuery: (query: unknown) => (cb: () => void) => () => void }
  ).subscribeQuery = () => (callback) => {
    listeners.push(callback);
    return () => {
      const index = listeners.indexOf(callback);
      if (index >= 0) listeners.splice(index, 1);
    };
  };
  const fake = fakeControlPort();
  const control = controlOf(fake.port, evolu);
  let tree!: ReactTestRenderer;
  await act(async () => {
    tree = create(<Harness control={control} conversationId={null} />);
  });
  await settle();
  expect(latest?.entries.find((entry) => entry.key === `host:${PHONE}`)?.label).toBe(
    "Cottage on Android"
  );

  const phone = rows.device.find((row) => row.deviceId === PHONE)!;
  (phone as unknown as { label: string }).label = "moto rola edge 60 prod";
  await act(async () => {
    for (const listener of [...listeners]) listener();
  });
  await settle(20);
  expect(latest?.entries.find((entry) => entry.key === `host:${PHONE}`)?.label).toBe(
    "moto rola edge 60 prod"
  );
  tree.unmount();
});

test("a host picked in an unsent new chat never overwrites an existing conversation's stored target", async () => {
  const { evolu, updates } = fakeEvolu({
    executionByConversation: { "conv-existing": null }
  });
  const fake = fakeControlPort();
  const control = controlOf(fake.port, evolu);
  let tree!: ReactTestRenderer;
  await act(async () => {
    tree = create(<Harness control={control} conversationId={null} />);
  });
  await settle();

  const host = latest?.runtime?.entries.find((entry) => entry.target.kind === "host");
  expect(host?.available).toBe(true);
  await act(async () => {
    await latest?.runtime?.selectEntry(host!);
  });
  expect(latest?.currentTarget).toEqual({ kind: "host", deviceId: DESKTOP });
  expect(updates.filter((entry) => entry.table === "conversation")).toEqual([]);

  // Open an existing conversation instead of sending the new chat.
  await act(async () => {
    tree.update(<Harness control={control} conversationId="conv-existing" />);
  });
  await settle();
  expect(latest?.currentTarget).toEqual({ kind: "local" });
  expect(updates.filter((entry) => entry.table === "conversation")).toEqual([]);
  tree.unmount();
});

test("returning to a created conversation reads its persisted target instead of a later chat's target", async () => {
  const { evolu, rows } = fakeEvolu({
    executionByConversation: { "conv-c": null, "conv-d": null }
  });
  const fake = fakeControlPort();
  const control = controlOf(fake.port, evolu);
  let tree!: ReactTestRenderer;
  await act(async () => {
    tree = create(<Harness control={control} conversationId={null} />);
  });
  await settle();

  const host = latest?.runtime?.entries.find((entry) => entry.target.kind === "host");
  await act(async () => {
    await latest?.runtime?.selectEntry(host!);
  });
  expect(latest?.currentTarget).toEqual({ kind: "host", deviceId: DESKTOP });

  // The first send creates conv-c and binds the chosen target to it.
  await act(async () => {
    latest?.runtime?.bindNewConversation("conv-c");
    tree.update(<Harness control={control} conversationId="conv-c" />);
  });
  await settle();
  expect(latest?.currentTarget).toEqual({ kind: "host", deviceId: DESKTOP });
  await act(async () => {
    await latest?.runtime?.persistTarget("conv-c");
  });
  expect(rows.conversation.find((row) => row.id === "conv-c")?.executionDeviceId).toBe(DESKTOP);

  // Visit another conversation (local), then return to conv-c. The one-shot
  // creation handoff is spent, so conv-c must reload its saved host target.
  await act(async () => {
    tree.update(<Harness control={control} conversationId="conv-d" />);
  });
  await settle();
  expect(latest?.currentTarget).toEqual({ kind: "local" });

  await act(async () => {
    tree.update(<Harness control={control} conversationId="conv-c" />);
  });
  await settle();
  expect(latest?.currentTarget).toEqual({ kind: "host", deviceId: DESKTOP });
  expect(latest?.blocker).toBeNull();
  tree.unmount();
});

test("switching conversations while a device save is pending does not apply stale target or loading state", async () => {
  const saveGate = deferred<void>();
  const { evolu, rows, updates } = fakeEvolu({
    executionByConversation: { "conv-a": null, "conv-b": null },
    updateGate: () => saveGate.promise
  });
  const fake = fakeControlPort();
  const control = controlOf(fake.port, evolu);
  let tree!: ReactTestRenderer;
  await act(async () => {
    tree = create(<Harness control={control} conversationId="conv-a" />);
  });
  await settle();

  const host = latest?.runtime?.entries.find(
    (entry) => entry.target.kind === "host" && entry.target.deviceId === DESKTOP
  );
  expect(host?.available).toBe(true);
  let selection!: Promise<void>;
  await act(async () => {
    selection = latest!.runtime!.selectEntry(host!);
    await Promise.resolve();
  });

  // Switch to conv-b before the conv-a save resolves.
  await act(async () => {
    tree.update(<Harness control={control} conversationId="conv-b" />);
  });
  await settle();
  expect(latest?.currentTarget).toEqual({ kind: "local" });
  expect(latest?.blocker).toBeNull();

  await act(async () => {
    saveGate.resolve();
    await selection;
  });
  await settle();
  // The stale conv-a completion must not overwrite conv-b's target or loaded
  // key (which kept targetLoading stuck at TARGET_LOADING_REASON).
  expect(latest?.currentTarget).toEqual({ kind: "local" });
  expect(latest?.blocker).toBeNull();
  expect(rows.conversation.find((row) => row.id === "conv-a")?.executionDeviceId).toBe(DESKTOP);
  expect(rows.conversation.find((row) => row.id === "conv-b")?.executionDeviceId).toBeNull();
  expect(updates.filter((entry) => entry.values.id === "conv-b")).toEqual([]);
  tree.unmount();
});

test("Stop cancels the host of the active conversation even after prompting another one", async () => {
  const { evolu } = fakeEvolu({
    executionByConversation: { "conv-a": DESKTOP, "conv-b": PHONE }
  });
  const fake = fakeControlPort();
  const control = controlOf(fake.port, evolu);
  let tree!: ReactTestRenderer;
  await act(async () => {
    tree = create(<Harness control={control} conversationId="conv-a" midChat />);
  });
  await settle();
  expect(latest?.currentTarget).toEqual({ kind: "host", deviceId: DESKTOP });

  await act(async () => {
    await latest?.runtime?.promptRemote({ conversationId: "conv-a", text: "Run on desktop" });
  });
  await act(async () => {
    tree.update(<Harness control={control} conversationId="conv-b" midChat />);
  });
  await settle();
  expect(latest?.currentTarget).toEqual({ kind: "host", deviceId: PHONE });

  await act(async () => {
    await latest?.runtime?.cancelRemote("conv-b");
  });
  let cancels = fake.calls.requests.filter((request) => request.kind === "session.cancel");
  expect(cancels).toEqual([
    { deviceId: PHONE, kind: "session.cancel", payload: { conversationId: "conv-b" } }
  ]);

  // Cancelling the earlier conversation still targets that conversation's host.
  await act(async () => {
    await latest?.runtime?.cancelRemote("conv-a");
  });
  cancels = fake.calls.requests.filter((request) => request.kind === "session.cancel");
  expect(cancels[1]).toEqual({
    deviceId: DESKTOP,
    kind: "session.cancel",
    payload: { conversationId: "conv-a" }
  });
  tree.unmount();
});

test("refreshSshHosts asks this desktop for its SSH aliases again", async () => {
  const { evolu } = fakeEvolu({
    executionByConversation: { "conv-a": null },
    devices: [deviceRow(LOCAL, "My laptop")]
  });
  const fake = fakeControlPort();
  const control = controlOf(fake.port, evolu);
  let reads = 0;
  const loadLocalSshHosts = async () => {
    reads += 1;
    return reads === 1 ? [] : [{ alias: "gpu", hostname: "gpu.local", user: "dev", port: 22 }];
  };
  let tree!: ReactTestRenderer;
  await act(async () => {
    tree = create(
      <Harness control={control} conversationId="conv-a" loadLocalSshHosts={loadLocalSshHosts} />
    );
  });
  await settle();
  expect(reads).toBe(1);
  expect(latest?.entries.some((entry) => entry.kind === "ssh")).toBe(false);

  await act(async () => {
    await latest?.refreshSshHosts();
  });
  await settle();
  expect(reads).toBe(2);
  expect(latest?.entries.find((entry) => entry.kind === "ssh")?.label).toBe("gpu");
  tree.unmount();
});

test("addRemoteSshHost sends trimmed input, parses the reply and caches the host", async () => {
  const { evolu } = fakeEvolu({ executionByConversation: { "conv-a": null } });
  const fake = fakeControlPort({
    ssh: true,
    handler: (_deviceId, kind, payload) => {
      if (kind === "ssh.list") {
        return {
          hosts: [{ alias: "web", hostname: "web.example.com", user: null, port: 22 }]
        };
      }
      if (kind === "ssh.add") {
        const input = payload as Record<string, unknown>;
        return {
          host: {
            alias: input.alias,
            hostname: input.hostname,
            user: input.user ?? null,
            port: input.port ?? 22
          }
        };
      }
      return undefined;
    }
  });
  const control = controlOf(fake.port, evolu);
  let tree!: ReactTestRenderer;
  await act(async () => {
    tree = create(<Harness control={control} conversationId="conv-a" />);
  });
  await settle();

  let added: Awaited<ReturnType<UseChatControlResult["addRemoteSshHost"]>> | undefined;
  await act(async () => {
    added = await latest!.addRemoteSshHost(`  ${DESKTOP}  `, {
      alias: " prod ",
      hostname: " prod.example.com ",
      user: " deploy ",
      port: 2222
    });
  });
  expect(added).toEqual({
    alias: "prod",
    hostname: "prod.example.com",
    user: "deploy",
    port: 2222
  });
  expect(fake.calls.requests.filter((entry) => entry.kind === "ssh.add")).toEqual([
    {
      deviceId: DESKTOP,
      kind: "ssh.add",
      payload: {
        alias: "prod",
        hostname: "prod.example.com",
        user: "deploy",
        port: 2222
      }
    }
  ]);
  expect(latest?.entries.find((entry) => entry.key === `ssh:${DESKTOP}:prod`)?.label).toBe("prod");

  let plain: Awaited<ReturnType<UseChatControlResult["addRemoteSshHost"]>> | undefined;
  await act(async () => {
    plain = await latest!.addRemoteSshHost(DESKTOP, {
      alias: "plain",
      hostname: "plain.example.com",
      user: null
    });
  });
  expect(plain).toEqual({
    alias: "plain",
    hostname: "plain.example.com",
    user: null,
    port: 22
  });
  const plainRequest = fake.calls.requests.filter((entry) => entry.kind === "ssh.add")[1];
  expect(plainRequest?.payload).toEqual({ alias: "plain", hostname: "plain.example.com" });
  expect(Object.keys(plainRequest?.payload as object).sort()).toEqual(["alias", "hostname"]);
  expect(latest?.entries.some((entry) => entry.key === `ssh:${DESKTOP}:plain`)).toBe(true);
  tree.unmount();
});

test("addRemoteSshHost replaces a cached alias case-insensitively", async () => {
  const { evolu } = fakeEvolu({ executionByConversation: { "conv-a": null } });
  let adds = 0;
  const fake = fakeControlPort({
    ssh: true,
    handler: (_deviceId, kind, payload) => {
      if (kind !== "ssh.add") return undefined;
      const input = payload as Record<string, unknown>;
      adds += 1;
      return {
        host: {
          alias: adds === 1 ? "prod" : "PROD",
          hostname: input.hostname,
          user: null,
          port: 22
        }
      };
    }
  });
  const control = controlOf(fake.port, evolu);
  let tree!: ReactTestRenderer;
  await act(async () => {
    tree = create(<Harness control={control} conversationId="conv-a" />);
  });
  await settle();
  await act(async () => {
    await latest!.addRemoteSshHost(DESKTOP, { alias: "prod", hostname: "prod.example.com" });
    await latest!.addRemoteSshHost(DESKTOP, { alias: "PROD", hostname: "prod.example.com" });
  });
  const sshEntries = latest?.entries.filter((entry) => entry.kind === "ssh") ?? [];
  expect(sshEntries.map((entry) => entry.sshAlias?.toLowerCase())).toEqual(["prod"]);
  expect(sshEntries[0]?.label).toBe("PROD");
  tree.unmount();
});

test("addRemoteSshHost rejects malformed replies without caching and preserves error codes", async () => {
  const { evolu } = fakeEvolu({ executionByConversation: { "conv-a": null } });
  let mode: "malformed" | "exists" | "unsupported" | "raw" = "malformed";
  const fake = fakeControlPort({
    ssh: true,
    handler: (_deviceId, kind) => {
      if (kind !== "ssh.add") return undefined;
      if (mode === "malformed") {
        return { host: { alias: "prod", hostname: "prod.example.com", user: null } };
      }
      if (mode === "exists") {
        throw Object.assign(new Error("That name is already in SSH config."), {
          code: "host-exists"
        });
      }
      if (mode === "unsupported") {
        throw { code: "unsupported", message: "" };
      }
      throw {};
    }
  });
  const control = controlOf(fake.port, evolu);
  let tree!: ReactTestRenderer;
  await act(async () => {
    tree = create(<Harness control={control} conversationId="conv-a" />);
  });
  await settle();

  await expect(
    latest!.addRemoteSshHost(DESKTOP, { alias: "prod", hostname: "prod.example.com" })
  ).rejects.toThrow("The desktop sent an invalid host reply.");
  expect(latest?.entries.some((entry) => entry.kind === "ssh")).toBe(false);

  mode = "exists";
  try {
    await latest!.addRemoteSshHost(DESKTOP, { alias: "prod", hostname: "prod.example.com" });
    throw new Error("expected rejection");
  } catch (error) {
    expect(error).toMatchObject({
      code: "host-exists",
      message: "That name is already in SSH config."
    });
  }

  mode = "unsupported";
  try {
    await latest!.addRemoteSshHost(DESKTOP, { alias: "prod", hostname: "prod.example.com" });
    throw new Error("expected rejection");
  } catch (error) {
    expect(error).toMatchObject({ code: "unsupported" });
    expect((error as Error).message.trim().length).toBeGreaterThan(0);
  }

  mode = "raw";
  try {
    await latest!.addRemoteSshHost(DESKTOP, { alias: "prod", hostname: "prod.example.com" });
    throw new Error("expected rejection");
  } catch (error) {
    expect((error as { code?: string }).code).toBeUndefined();
    expect((error as Error).message).toBe("Couldn't add the SSH host.");
  }
  expect(latest?.entries.some((entry) => entry.kind === "ssh")).toBe(false);
  tree.unmount();
});

test("setupRemoteSshHost sends ssh.setup and resolves only on ready true", async () => {
  const { evolu } = fakeEvolu({ executionByConversation: { "conv-a": null } });
  let reply: unknown = { ready: true };
  const fake = fakeControlPort({
    ssh: true,
    handler: (_deviceId, kind) => (kind === "ssh.setup" ? reply : undefined)
  });
  const control = controlOf(fake.port, evolu);
  let tree!: ReactTestRenderer;
  await act(async () => {
    tree = create(<Harness control={control} conversationId="conv-a" />);
  });
  await settle();

  await act(async () => {
    await latest!.setupRemoteSshHost(` ${DESKTOP} `, " prod ");
  });
  expect(fake.calls.requests.filter((entry) => entry.kind === "ssh.setup")).toEqual([
    { deviceId: DESKTOP, kind: "ssh.setup", payload: { alias: "prod" } }
  ]);

  for (const malformed of [{}, { ready: false }, { ready: "true" }, "ok", null]) {
    reply = malformed;
    await expect(latest!.setupRemoteSshHost(DESKTOP, "prod")).rejects.toThrow(
      "The desktop did not confirm SSH host setup."
    );
  }
  tree.unmount();
});

test("setupRemoteSshHost preserves protocol error codes and messages", async () => {
  const { evolu } = fakeEvolu({ executionByConversation: { "conv-a": null } });
  let failure: unknown = Object.assign(new Error("The SSH host is not configured."), {
    code: "host-not-found"
  });
  const fake = fakeControlPort({
    ssh: true,
    handler: (_deviceId, kind) => {
      if (kind !== "ssh.setup") return undefined;
      throw failure;
    }
  });
  const control = controlOf(fake.port, evolu);
  let tree!: ReactTestRenderer;
  await act(async () => {
    tree = create(<Harness control={control} conversationId="conv-a" />);
  });
  await settle();

  for (const [error, expectedCode, expectedMessage] of [
    [
      Object.assign(new Error("The SSH host is not configured."), { code: "host-not-found" }),
      "host-not-found",
      "The SSH host is not configured."
    ],
    [
      Object.assign(new Error("SSH is not supported by this desktop."), { code: "unsupported" }),
      "unsupported",
      "SSH is not supported by this desktop."
    ],
    [
      Object.assign(new Error("The desktop disconnected."), { code: "disconnected" }),
      "disconnected",
      "The desktop disconnected."
    ]
  ] as const) {
    failure = error;
    try {
      await latest!.setupRemoteSshHost(DESKTOP, "host");
      throw new Error("expected rejection");
    } catch (caught) {
      expect(caught).toMatchObject({ code: expectedCode, message: expectedMessage });
    }
  }
  tree.unmount();
});

test("SSH host requests refuse self, blank ids and invalid input without calling the port", async () => {
  const { evolu } = fakeEvolu({ executionByConversation: { "conv-a": null } });
  const fake = fakeControlPort({ ssh: true });
  const control = controlOf(fake.port, evolu);
  let tree!: ReactTestRenderer;
  await act(async () => {
    tree = create(<Harness control={control} conversationId="conv-a" />);
  });
  await settle();

  const attempts: Array<() => Promise<unknown>> = [
    () => latest!.addRemoteSshHost(LOCAL, { alias: "prod", hostname: "prod.example.com" }),
    () => latest!.addRemoteSshHost("   ", { alias: "prod", hostname: "prod.example.com" }),
    () => latest!.setupRemoteSshHost(LOCAL, "host"),
    () => latest!.setupRemoteSshHost("", "host"),
    () => latest!.addRemoteSshHost(DESKTOP, { alias: "  ", hostname: "prod.example.com" }),
    () => latest!.addRemoteSshHost(DESKTOP, { alias: "prod", hostname: "  " }),
    () => latest!.addRemoteSshHost(DESKTOP, { alias: "prod", hostname: "x", port: 70000 }),
    () => latest!.addRemoteSshHost(DESKTOP, { alias: "prod", hostname: "x", port: 1.5 }),
    () => latest!.setupRemoteSshHost(DESKTOP, "   ")
  ];
  for (const attempt of attempts) {
    await expect(attempt()).rejects.toThrow();
  }
  expect(
    fake.calls.requests.filter((entry) => entry.kind === "ssh.add" || entry.kind === "ssh.setup")
  ).toEqual([]);
  tree.unmount();
});

const OLD_MAC_COPY = "old-mac-copy";
const LOCAL_COPY = "old-local-copy";
const SHARED_MACHINE_ID = "m_fixture-shared-machine";
const SHARED_LOCAL_MACHINE_ID = "m_fixture-shared-local";
const HOST_CAPS = { host: true, agent: true, ssh: false };
const HOST_SSH_CAPS = { host: true, agent: true, ssh: true };

test("a saved conversation target naming an old host copy routes to the representative", async () => {
  const { evolu, rows } = fakeEvolu({
    executionByConversation: { "conv-old": OLD_MAC_COPY },
    devices: [
      deviceRow(LOCAL, "My laptop"),
      deviceRow(DESKTOP, "MacBook Pro", "b".repeat(42) + "_", {
        machineId: SHARED_MACHINE_ID,
        platform: "macos",
        signedAt: "2026-12-01T00:00:00.000Z"
      }),
      deviceRow(OLD_MAC_COPY, "Cottage on macOS", null, {
        machineId: SHARED_MACHINE_ID,
        platform: "macos",
        signedAt: "2026-12-20T00:00:00.000Z"
      })
    ]
  });
  const fake = fakeControlPort();
  const control = controlOf(fake.port, evolu);
  let tree!: ReactTestRenderer;
  await act(async () => {
    tree = create(<Harness control={control} conversationId="conv-old" midChat />);
  });
  await settle();

  expect(latest?.currentTarget).toEqual({ kind: "host", deviceId: DESKTOP });
  expect(latest?.blocker).toBeNull();
  expect(latest?.entries.some((entry) => entry.key === `host:${OLD_MAC_COPY}`)).toBe(false);
  await act(async () => {
    await latest?.runtime?.promptRemote({ conversationId: "conv-old", text: "Run on the Mac" });
  });
  const prompted = fake.calls.requests.filter(
    (request) => request.kind === "session.start" || request.kind === "session.prompt"
  );
  expect(prompted.map((request) => request.deviceId)).toEqual([DESKTOP, DESKTOP]);
  expect(prompted.some((request) => request.deviceId === OLD_MAC_COPY)).toBe(false);

  // Persisting the resolved target writes the representative id, not the copy.
  await act(async () => {
    await latest?.runtime?.persistTarget("conv-old");
  });
  expect(rows.conversation.find((row) => row.id === "conv-old")?.executionDeviceId).toBe(DESKTOP);
  tree.unmount();
});

test("a saved SSH target naming an old host copy resolves the representative under the same alias", async () => {
  const { evolu } = fakeEvolu({
    executionByConversation: { "conv-ssh": `ssh:${OLD_MAC_COPY}:build` },
    devices: [
      deviceRow(LOCAL, "My laptop"),
      deviceRow(DESKTOP, "MacBook Pro", "b".repeat(42) + "_", {
        machineId: SHARED_MACHINE_ID,
        platform: "macos",
        signedAt: "2026-12-01T00:00:00.000Z"
      }),
      deviceRow(OLD_MAC_COPY, "Cottage on macOS", null, {
        machineId: SHARED_MACHINE_ID,
        platform: "macos",
        signedAt: "2026-12-20T00:00:00.000Z"
      })
    ]
  });
  const fake = fakeControlPort({
    online: [
      { deviceId: DESKTOP, capabilities: HOST_SSH_CAPS },
      { deviceId: PHONE, capabilities: HOST_CAPS }
    ],
    sshHosts: {
      [DESKTOP]: [{ alias: "build", hostname: "build.local", user: "dev", port: 22 }]
    }
  });
  const control = controlOf(fake.port, evolu);
  let tree!: ReactTestRenderer;
  await act(async () => {
    tree = create(<Harness control={control} conversationId="conv-ssh" midChat />);
  });
  await settle(25);

  expect(latest?.currentTarget).toEqual({
    kind: "ssh",
    desktopDeviceId: DESKTOP,
    sshAlias: "build"
  });
  expect(latest?.blocker).toBeNull();
  await act(async () => {
    await latest?.runtime?.promptRemote({ conversationId: "conv-ssh", text: "Run on build" });
  });
  const started = fake.calls.requests.find((request) => request.kind === "session.start");
  expect(started).toMatchObject({
    deviceId: DESKTOP,
    kind: "session.start",
    payload: { conversationId: "conv-ssh", sshAlias: "build" }
  });
  tree.unmount();
});

test("an old id of this machine's collapsed copy resolves local", async () => {
  const { evolu } = fakeEvolu({
    executionByConversation: { "conv-local": LOCAL_COPY },
    devices: [
      deviceRow(LOCAL, "MacBook Pro", null, {
        machineId: SHARED_LOCAL_MACHINE_ID,
        platform: "macos",
        signedAt: "2026-12-01T00:00:00.000Z"
      }),
      deviceRow(LOCAL_COPY, "Cottage on macOS", null, {
        machineId: SHARED_LOCAL_MACHINE_ID,
        platform: "macos",
        signedAt: "2026-12-20T00:00:00.000Z"
      })
    ]
  });
  const fake = fakeControlPort({ online: [] });
  const control = controlOf(fake.port, evolu);
  let tree!: ReactTestRenderer;
  await act(async () => {
    tree = create(<Harness control={control} conversationId="conv-local" midChat />);
  });
  await settle();

  expect(latest?.currentTarget).toEqual({ kind: "local" });
  expect(latest?.blocker).toBeNull();
  expect(latest?.entries.some((entry) => entry.kind === "host")).toBe(false);
  tree.unmount();
});

test("a project default naming an old host or SSH copy resolves through the hook", async () => {
  const { evolu } = fakeEvolu({
    devices: [
      deviceRow(LOCAL, "My laptop"),
      deviceRow(DESKTOP, "MacBook Pro", "b".repeat(42) + "_", {
        machineId: SHARED_MACHINE_ID,
        platform: "macos",
        signedAt: "2026-12-01T00:00:00.000Z"
      }),
      deviceRow(OLD_MAC_COPY, "Cottage on macOS", null, {
        machineId: SHARED_MACHINE_ID,
        platform: "macos",
        signedAt: "2026-12-20T00:00:00.000Z"
      })
    ]
  });
  const fake = fakeControlPort({
    online: [
      { deviceId: DESKTOP, capabilities: HOST_SSH_CAPS },
      { deviceId: PHONE, capabilities: HOST_CAPS }
    ],
    sshHosts: {
      [DESKTOP]: [{ alias: "build", hostname: "build.local", user: "dev", port: 22 }]
    }
  });
  const control = controlOf(fake.port, evolu);
  let tree!: ReactTestRenderer;
  await act(async () => {
    tree = create(
      <Harness
        control={control}
        conversationId={null}
        projectTarget={{ kind: "target", deviceId: OLD_MAC_COPY, path: null }}
      />
    );
  });
  await settle(25);
  expect(latest?.currentTarget).toEqual({ kind: "host", deviceId: DESKTOP });
  expect(latest?.blocker).toBeNull();

  await act(async () => {
    tree.update(
      <Harness
        control={control}
        conversationId={null}
        projectTarget={{
          kind: "target",
          deviceId: `ssh:${OLD_MAC_COPY}:build`,
          path: "/srv/project"
        }}
      />
    );
  });
  await settle(25);
  expect(latest?.currentTarget).toEqual({
    kind: "ssh",
    desktopDeviceId: DESKTOP,
    sshAlias: "build"
  });
  expect(latest?.currentRun).toMatchObject({
    kind: "resolved",
    target: { kind: "ssh", desktopDeviceId: DESKTOP, sshAlias: "build" },
    path: "/srv/project"
  });
  expect(latest?.blocker).toBeNull();
  tree.unmount();
});

test("an unmapped saved target blocks instead of silently running locally", async () => {
  const { evolu } = fakeEvolu({
    executionByConversation: { "conv-gone": "device-gone" }
  });
  const fake = fakeControlPort();
  const control = controlOf(fake.port, evolu);
  let tree!: ReactTestRenderer;
  await act(async () => {
    tree = create(<Harness control={control} conversationId="conv-gone" midChat />);
  });
  await settle();

  expect(latest?.currentTarget).toEqual({ kind: "host", deviceId: "device-gone" });
  expect(latest?.currentTarget).not.toEqual({ kind: "local" });
  expect(latest?.blocker).not.toBeNull();
  expect(latest?.runtime?.entries.some((entry) => entry.key === "device-gone")).toBe(false);

  let failed = false;
  await act(async () => {
    try {
      await latest?.runtime?.promptRemote({ conversationId: "conv-gone", text: "Should block" });
    } catch {
      failed = true;
    }
  });
  expect(failed).toBe(true);
  expect(
    fake.calls.requests.some(
      (request) => request.kind === "session.start" || request.kind === "session.prompt"
    )
  ).toBe(false);
  tree.unmount();
});

test("pinning a draft target keeps a host project default after the project is cleared", async () => {
  const { evolu } = fakeEvolu();
  const fake = fakeControlPort();
  const control = controlOf(fake.port, evolu);
  let tree!: ReactTestRenderer;
  await act(async () => {
    tree = create(
      <Harness
        control={control}
        conversationId={null}
        projectTarget={{ kind: "target", deviceId: DESKTOP, path: null }}
      />
    );
  });
  await settle();
  expect(latest?.currentTarget).toEqual({ kind: "host", deviceId: DESKTOP });

  await act(async () => {
    latest?.runtime?.pinDraftTarget();
  });
  await act(async () => {
    tree.update(<Harness control={control} conversationId={null} projectTarget={null} />);
  });
  await settle();
  expect(latest?.currentTarget).toEqual({ kind: "host", deviceId: DESKTOP });
  tree.unmount();
});

test("pinning a draft target keeps an SSH project default without its project folder", async () => {
  const { evolu } = fakeEvolu();
  const fake = fakeControlPort({
    ssh: true,
    sshHosts: {
      [DESKTOP]: [{ alias: "build", hostname: "build.local", user: "dev", port: 22 }]
    }
  });
  const control = controlOf(fake.port, evolu);
  let tree!: ReactTestRenderer;
  await act(async () => {
    tree = create(
      <Harness
        control={control}
        conversationId={null}
        projectTarget={{
          kind: "target",
          deviceId: `ssh:${DESKTOP}:build`,
          path: "/srv/project"
        }}
      />
    );
  });
  await settle(25);
  expect(latest?.currentRun).toMatchObject({
    kind: "resolved",
    target: { kind: "ssh", desktopDeviceId: DESKTOP, sshAlias: "build" },
    path: "/srv/project"
  });

  await act(async () => {
    latest?.runtime?.pinDraftTarget();
  });
  await act(async () => {
    tree.update(<Harness control={control} conversationId={null} projectTarget={null} />);
  });
  await settle();
  expect(latest?.currentTarget).toEqual({
    kind: "ssh",
    desktopDeviceId: DESKTOP,
    sshAlias: "build"
  });
  expect(latest?.currentRun).toMatchObject({
    kind: "resolved",
    target: { kind: "ssh", desktopDeviceId: DESKTOP, sshAlias: "build" },
    path: null
  });
  tree.unmount();
});

test("pinning keeps an explicit draft target and clearing follows the project default again", async () => {
  const { evolu } = fakeEvolu();
  const fake = fakeControlPort();
  const control = controlOf(fake.port, evolu);
  let tree!: ReactTestRenderer;
  await act(async () => {
    tree = create(<Harness control={control} conversationId={null} />);
  });
  await settle();
  const host = latest?.runtime?.entries.find((entry) => entry.target.kind === "host");
  expect(host?.available).toBe(true);
  await act(async () => {
    await latest?.runtime?.selectEntry(host!);
  });
  await act(async () => {
    latest?.runtime?.pinDraftTarget();
  });
  expect(latest?.currentTarget).toEqual({ kind: "host", deviceId: DESKTOP });

  await act(async () => {
    latest?.runtime?.clearDraftTarget();
  });
  expect(latest?.currentTarget).toEqual({ kind: "local" });
  tree.unmount();
});
