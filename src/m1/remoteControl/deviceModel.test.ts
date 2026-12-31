import { expect, test } from "bun:test";
import {
  buildExecutionDevices,
  currentExecutionEntry,
  decodeExecutionTarget,
  DEVICE_AGENT_CAPABILITY_REASON,
  DEVICE_OFFLINE_REASON,
  encodeExecutionTarget,
  executionEntryBlocker,
  findExecutionEntry,
  INVALID_EXECUTION_TARGET_REASON,
  mergeSshHosts,
  parseSshHostList,
  readLinkedDevices,
  resolveCanonicalExecutionTarget,
  SSH_PARENT_OFFLINE_REASON,
  WEB_LOCAL_CHAT_ONLY_REASON
} from "./deviceModel";
import { canonicalDeviceIdMap } from "./deviceModel";
import { normalizeCapabilities } from "../control/protocol";
import type { M1Evolu } from "../evoluSchema";

const LOCAL = "device-local";
const DESKTOP = "device-desktop";
const PHONE = "device-phone";
const LONG = "0123456789abcdefghij";

const HOST = normalizeCapabilities({ host: true, agent: true });
const HOST_SSH = normalizeCapabilities({ host: true, agent: true, ssh: true });

test("readLinkedDevices keeps rows with trimmed labels and drops deleted", async () => {
  const rows = [
    { deviceId: LOCAL, label: "  My laptop  ", revokedAt: null, isDeleted: 0 },
    { deviceId: DESKTOP, label: null, revokedAt: null, isDeleted: 0 },
    { deviceId: "revoked", label: "Gone", revokedAt: "2026-01-01T00:00:00.000Z", isDeleted: 0 },
    { deviceId: "deleted", label: "Deleted", revokedAt: null, isDeleted: 1 },
    { deviceId: LOCAL, label: "Duplicate", revokedAt: null, isDeleted: 0 }
  ];
  const evolu = {
    async loadQuery() {
      return rows;
    }
  } as unknown as Pick<M1Evolu, "loadQuery">;

  expect(await readLinkedDevices(evolu)).toEqual([
    {
      deviceId: LOCAL,
      label: "My laptop",
      revokedAt: null,
      state: "active",
      machineId: null,
      platform: null,
      signedAt: null
    },
    {
      deviceId: DESKTOP,
      label: null,
      revokedAt: null,
      state: "active",
      machineId: null,
      platform: null,
      signedAt: null
    },
    {
      deviceId: "revoked",
      label: "Gone",
      revokedAt: "2026-01-01T00:00:00.000Z",
      state: "revoked",
      machineId: null,
      platform: null,
      signedAt: null
    }
  ]);
});

test("buildExecutionDevices keeps a revoked row's label for an online presence-only device", () => {
  const entries = buildExecutionDevices({
    localDeviceId: LOCAL,
    isWeb: false,
    devices: [
      {
        deviceId: DESKTOP,
        label: "Mac mini",
        platform: "macos",
        revokedAt: "2026-01-01T00:00:00.000Z",
        state: "revoked"
      }
    ],
    presence: { online: [{ deviceId: DESKTOP, capabilities: HOST }] }
  });

  expect(entries.find((entry) => entry.deviceId === DESKTOP)).toMatchObject({
    key: `host:${DESKTOP}`,
    label: "Mac mini",
    platform: "macos",
    online: true,
    available: true
  });
});

test("buildExecutionDevices still hides an offline revoked device", () => {
  const entries = buildExecutionDevices({
    localDeviceId: LOCAL,
    isWeb: false,
    devices: [
      {
        deviceId: DESKTOP,
        label: "Mac mini",
        revokedAt: "2026-01-01T00:00:00.000Z",
        state: "revoked"
      }
    ]
  });

  expect(entries.some((entry) => entry.deviceId === DESKTOP)).toBe(false);
});

test("readLinkedDevices carries trimmed identity fields and signing order", async () => {
  const rows = [
    {
      deviceId: ` ${DESKTOP} `,
      label: "MacBook Pro",
      machineId: "  m_fixture-machine  ",
      platform: "  macos ",
      signedAt: " 2026-12-01T00:00:00.000Z ",
      revokedAt: null,
      isDeleted: 0
    }
  ];
  const evolu = {
    async loadQuery() {
      return rows;
    }
  } as unknown as Pick<M1Evolu, "loadQuery">;

  expect(await readLinkedDevices(evolu)).toEqual([
    {
      deviceId: DESKTOP,
      label: "MacBook Pro",
      revokedAt: null,
      state: "active",
      machineId: "m_fixture-machine",
      platform: "macos",
      signedAt: "2026-12-01T00:00:00.000Z"
    }
  ]);
});

test("buildExecutionDevices lists local first, labels fall back to short ids, and offline/capability reasons show", () => {
  const entries = buildExecutionDevices({
    localDeviceId: LOCAL,
    isWeb: false,
    devices: [
      { deviceId: DESKTOP, label: "Studio Mac" },
      { deviceId: PHONE, label: null },
      { deviceId: "offline-device", label: "Old tower" },
      { deviceId: LONG, label: "Long id device" }
    ],
    presence: {
      online: [
        { deviceId: DESKTOP, capabilities: HOST_SSH },
        { deviceId: PHONE, capabilities: normalizeCapabilities({ host: true }) }
      ]
    }
  });

  expect(entries[0]).toMatchObject({
    key: "local",
    label: "This device",
    local: true,
    available: true,
    disabledReason: null,
    chatOnly: false
  });
  expect(entries[1]).toMatchObject({
    key: `host:${DESKTOP}`,
    label: "Studio Mac",
    online: true,
    available: true,
    disabledReason: null
  });
  // No label on the row -> the short id is the visible fallback.
  expect(entries[2]).toMatchObject({
    key: `host:${PHONE}`,
    label: PHONE,
    online: true,
    available: false,
    disabledReason: DEVICE_AGENT_CAPABILITY_REASON
  });
  expect(entries[3]).toMatchObject({
    label: "Old tower",
    online: false,
    available: false,
    disabledReason: DEVICE_OFFLINE_REASON
  });
  expect(entries[3]?.capabilities.host).toBe(false);
});

test("an online host carries its platform for the picker icon, while local has none", () => {
  const entries = buildExecutionDevices({
    localDeviceId: LOCAL,
    isWeb: false,
    devices: [{ deviceId: "device-ios", label: "Safari on iPhone", platform: "ios" }],
    presence: {
      online: [
        { deviceId: "device-ios", capabilities: normalizeCapabilities({ host: true, agent: true }) }
      ]
    }
  });

  const host = entries.find((entry) => entry.kind === "host");
  expect(host?.platform).toBe("ios");
  const local = entries.find((entry) => entry.kind === "local");
  expect(local?.platform).toBeUndefined();
});

test("web local is chat-only and disabled with its reason, while an online host stays runnable", () => {
  const entries = buildExecutionDevices({
    localDeviceId: LOCAL,
    isWeb: true,
    devices: [
      { deviceId: LOCAL, label: "My laptop" },
      { deviceId: DESKTOP, label: "Studio Mac" }
    ],
    presence: { online: [{ deviceId: DESKTOP, capabilities: HOST }] }
  });

  expect(entries[0]).toMatchObject({
    kind: "local",
    label: "This device",
    chatOnly: true,
    available: false,
    disabledReason: WEB_LOCAL_CHAT_ONLY_REASON
  });
  const host = entries.find((entry) => entry.key === `host:${DESKTOP}`);
  expect(host).toMatchObject({ available: true, disabledReason: null });
  expect(executionEntryBlocker(entries[1]!, { kind: "host", deviceId: DESKTOP })).toBeNull();
  expect(executionEntryBlocker(entries[0]!, { kind: "local" })).toBe(WEB_LOCAL_CHAT_ONLY_REASON);
});

test("SSH aliases nest under an online desktop with ssh capability and disable when it goes offline", () => {
  const sshHosts = new Map([
    [DESKTOP, [{ alias: "build", hostname: "build.internal", user: "ci", port: 22 }]]
  ]);
  const online = buildExecutionDevices({
    localDeviceId: LOCAL,
    isWeb: false,
    devices: [{ deviceId: DESKTOP, label: "Studio Mac" }],
    presence: { online: [{ deviceId: DESKTOP, capabilities: HOST_SSH }] },
    sshHosts
  });
  const nested = online.find((entry) => entry.kind === "ssh");
  expect(nested).toMatchObject({
    key: `ssh:${DESKTOP}:build`,
    label: "build",
    sshAlias: "build",
    parentKey: `host:${DESKTOP}`,
    depth: 1,
    online: true,
    available: true,
    disabledReason: null,
    target: { kind: "ssh", desktopDeviceId: DESKTOP, sshAlias: "build" }
  });
  // Nested immediately after its parent desktop.
  expect(online.map((entry) => entry.key)).toEqual([
    "local",
    `host:${DESKTOP}`,
    `ssh:${DESKTOP}:build`
  ]);

  const offline = buildExecutionDevices({
    localDeviceId: LOCAL,
    isWeb: false,
    devices: [{ deviceId: DESKTOP, label: "Studio Mac" }],
    presence: { online: [] },
    sshHosts
  });
  const disabled = offline.find((entry) => entry.kind === "ssh");
  expect(disabled).toMatchObject({
    online: false,
    available: false,
    disabledReason: SSH_PARENT_OFFLINE_REASON
  });
  expect(offline.find((entry) => entry.kind === "host")).toMatchObject({
    available: false,
    disabledReason: DEVICE_OFFLINE_REASON
  });

  // A desktop without ssh capability does not list aliases while online.
  const noSsh = buildExecutionDevices({
    localDeviceId: LOCAL,
    isWeb: false,
    devices: [{ deviceId: DESKTOP, label: "Studio Mac" }],
    presence: { online: [{ deviceId: DESKTOP, capabilities: HOST }] },
    sshHosts
  });
  expect(noSsh.some((entry) => entry.kind === "ssh")).toBe(false);
});

test("local desktop SSH aliases list under the local entry and stay chat-only on web", () => {
  const sshHosts = new Map([
    [LOCAL, [{ alias: "studio", hostname: "studio.internal", user: "reader", port: 22 }]]
  ]);
  const desktop = buildExecutionDevices({
    localDeviceId: LOCAL,
    isWeb: false,
    devices: [],
    presence: { online: [] },
    sshHosts
  });
  expect(desktop.map((entry) => entry.key)).toEqual(["local", `ssh:${LOCAL}:studio`]);
  expect(desktop[1]).toMatchObject({
    key: `ssh:${LOCAL}:studio`,
    persistedId: `ssh:${LOCAL}:studio`,
    label: "studio",
    parentKey: "local",
    depth: 1,
    local: false,
    online: true,
    available: true,
    disabledReason: null,
    target: { kind: "ssh", desktopDeviceId: LOCAL, sshAlias: "studio" }
  });

  const web = buildExecutionDevices({
    localDeviceId: LOCAL,
    isWeb: true,
    devices: [],
    presence: { online: [] },
    sshHosts
  });
  expect(web.find((entry) => entry.kind === "ssh")).toMatchObject({
    chatOnly: true,
    available: false,
    disabledReason: WEB_LOCAL_CHAT_ONLY_REASON
  });
});

test("presence-only peers join the list and execution target encoding round-trips", () => {
  const entries = buildExecutionDevices({
    localDeviceId: LOCAL,
    isWeb: false,
    devices: [],
    presence: { online: [{ deviceId: DESKTOP, capabilities: HOST }] }
  });
  expect(entries.map((entry) => entry.label)).toEqual(["This device", DESKTOP]);

  const local = { kind: "local" as const };
  expect(encodeExecutionTarget(local)).toBeNull();
  expect(decodeExecutionTarget(null, LOCAL)).toEqual(local);
  expect(decodeExecutionTarget("", LOCAL)).toEqual(local);
  expect(decodeExecutionTarget(LOCAL, LOCAL)).toEqual(local);

  const host = { kind: "host" as const, deviceId: DESKTOP };
  expect(encodeExecutionTarget(host)).toBe(DESKTOP);
  expect(decodeExecutionTarget(DESKTOP, LOCAL)).toEqual(host);

  const ssh = { kind: "ssh" as const, desktopDeviceId: DESKTOP, sshAlias: "build" };
  expect(encodeExecutionTarget(ssh)).toBe(`ssh:${DESKTOP}:build`);
  expect(decodeExecutionTarget(`ssh:${DESKTOP}:build`, LOCAL)).toEqual(ssh);
  // Malformed/ambiguous SSH selections stay blocked instead of running locally.
  expect(decodeExecutionTarget("ssh:missing-alias", LOCAL)).toMatchObject({
    kind: "invalid",
    stored: "ssh:missing-alias",
    reason: INVALID_EXECUTION_TARGET_REASON
  });
  expect(decodeExecutionTarget("ssh:desk:a:b", LOCAL)).toMatchObject({ kind: "invalid" });
  expect(() =>
    encodeExecutionTarget({ kind: "ssh", desktopDeviceId: "desk:x", sshAlias: "build" })
  ).toThrow();
  expect(() =>
    encodeExecutionTarget({ kind: "ssh", desktopDeviceId: DESKTOP, sshAlias: "a:b" })
  ).toThrow();
  expect(() => encodeExecutionTarget({ kind: "host", deviceId: "ssh:desk:build" })).toThrow();
  expect(executionEntryBlocker(null, decodeExecutionTarget("ssh:missing-alias", LOCAL))).toBe(
    INVALID_EXECUTION_TARGET_REASON
  );
});

test("parseSshHostList keeps valid aliases and rejects malformed entries", () => {
  expect(
    parseSshHostList({
      hosts: [
        { alias: " studio ", hostname: "studio.local", user: "me", port: 2222 },
        { alias: "", hostname: "bad", user: null, port: null },
        { alias: "fallback", hostname: null, user: null, port: null },
        { alias: "studio", hostname: "dup", user: "dup", port: 22 }
      ]
    })
  ).toEqual([
    { alias: "studio", hostname: "studio.local", user: "me", port: 2222 },
    { alias: "fallback", hostname: null, user: null, port: null }
  ]);
  expect(parseSshHostList(null)).toEqual([]);
  expect(parseSshHostList({ hosts: "nope" })).toEqual([]);
});

test("currentExecutionEntry finds the selection and a missing saved host reports unavailable", () => {
  const entries = buildExecutionDevices({
    localDeviceId: LOCAL,
    isWeb: false,
    devices: [{ deviceId: DESKTOP, label: "Studio Mac" }],
    presence: { online: [{ deviceId: DESKTOP, capabilities: HOST }] }
  });
  expect(currentExecutionEntry(entries, { kind: "host", deviceId: DESKTOP })?.label).toBe(
    "Studio Mac"
  );
  expect(currentExecutionEntry(entries, { kind: "host", deviceId: "gone" })).toBeNull();
  expect(executionEntryBlocker(null, { kind: "host", deviceId: "gone" })).toContain(
    "isn't available"
  );
});

const SHARED_MACHINE = "m_fixture-shared-machine";
const ONLINE_OLD = "device-online-old";
const OFFLINE_NEWEST = "device-offline-newest";
const LOCAL_COPY = "device-local-copy";

test("copies of one physical machine collapse into one group keyed by the online representative", () => {
  const devices = [
    {
      deviceId: OFFLINE_NEWEST,
      label: "Cottage on macOS",
      machineId: SHARED_MACHINE,
      platform: "macos",
      signedAt: "2026-12-20T12:00:00.000Z"
    },
    {
      deviceId: ONLINE_OLD,
      label: "MacBook Pro",
      machineId: SHARED_MACHINE,
      platform: "macos",
      signedAt: "2026-12-01T12:00:00.000Z"
    }
  ];
  const sshHosts = new Map([
    [
      ONLINE_OLD,
      [
        { alias: "build", hostname: "old-build", user: null, port: 22 },
        { alias: "shared", hostname: "old-shared", user: null, port: 22 }
      ]
    ],
    [
      OFFLINE_NEWEST,
      [
        { alias: "shared", hostname: "new-shared", user: null, port: 22 },
        { alias: "db", hostname: "new-db", user: null, port: 22 }
      ]
    ]
  ]);
  const entries = buildExecutionDevices({
    localDeviceId: LOCAL,
    isWeb: false,
    devices,
    presence: { online: [{ deviceId: ONLINE_OLD, capabilities: HOST_SSH }] },
    sshHosts
  });

  const hosts = entries.filter((entry) => entry.kind === "host");
  expect(hosts).toHaveLength(1);
  // Online beats newer; the stale generated label on the newest copy never wins.
  expect(hosts[0]).toMatchObject({
    key: `host:${ONLINE_OLD}`,
    persistedId: ONLINE_OLD,
    deviceId: ONLINE_OLD,
    label: "MacBook Pro",
    online: true,
    available: true,
    capabilities: HOST_SSH,
    target: { kind: "host", deviceId: ONLINE_OLD },
    memberDeviceIds: [ONLINE_OLD, OFFLINE_NEWEST]
  });
  expect(encodeExecutionTarget(hosts[0]!.target)).toBe(ONLINE_OLD);
  expect(entries.map((entry) => entry.key)).toEqual([
    "local",
    `host:${ONLINE_OLD}`,
    `ssh:${ONLINE_OLD}:build`,
    `ssh:${ONLINE_OLD}:shared`,
    `ssh:${ONLINE_OLD}:db`
  ]);
  const shared = entries.find((entry) => entry.key === `ssh:${ONLINE_OLD}:shared`);
  expect(shared).toMatchObject({ online: true, available: true });
  expect(shared?.target).toEqual({
    kind: "ssh",
    desktopDeviceId: ONLINE_OLD,
    sshAlias: "shared"
  });
  expect(entries.find((entry) => entry.key === `ssh:${ONLINE_OLD}:db`)?.target).toEqual({
    kind: "ssh",
    desktopDeviceId: ONLINE_OLD,
    sshAlias: "db"
  });
});

test("the local representative hides copies of this machine and merges their SSH aliases locally", () => {
  const entries = buildExecutionDevices({
    localDeviceId: LOCAL,
    isWeb: false,
    devices: [
      { deviceId: LOCAL_COPY, label: "Cottage on macOS", machineId: SHARED_MACHINE },
      { deviceId: LOCAL, label: "MacBook Pro", machineId: SHARED_MACHINE }
    ],
    presence: { online: [{ deviceId: LOCAL_COPY, capabilities: HOST_SSH }] },
    sshHosts: new Map([
      [LOCAL, [{ alias: "studio", hostname: "studio.local", user: null, port: 22 }]],
      [
        LOCAL_COPY,
        [
          { alias: "studio", hostname: "duplicate.local", user: null, port: 22 },
          { alias: "archive", hostname: "archive.local", user: null, port: 22 }
        ]
      ]
    ])
  });

  expect(entries.some((entry) => entry.kind === "host")).toBe(false);
  expect(entries[0]).toMatchObject({
    key: "local",
    deviceId: LOCAL,
    memberDeviceIds: [LOCAL, LOCAL_COPY]
  });
  expect(entries.map((entry) => entry.key)).toEqual([
    "local",
    `ssh:${LOCAL}:studio`,
    `ssh:${LOCAL}:archive`
  ]);
  expect(entries[1]).toMatchObject({
    target: { kind: "ssh", desktopDeviceId: LOCAL, sshAlias: "studio" },
    parentKey: "local"
  });
});

test("newest signedAt breaks representative ties and non-generated labels win among offline copies", () => {
  const entries = buildExecutionDevices({
    localDeviceId: LOCAL,
    isWeb: false,
    devices: [
      {
        deviceId: "device-older",
        label: "Cottage on macOS",
        machineId: SHARED_MACHINE,
        platform: "macos",
        signedAt: "2026-12-01T00:00:00.000Z"
      },
      {
        deviceId: "device-newer",
        label: "Reader's Mac",
        machineId: SHARED_MACHINE,
        platform: "macos",
        signedAt: "2026-12-02T00:00:00.000Z"
      }
    ]
  });
  const host = entries.find((entry) => entry.kind === "host");
  expect(host).toMatchObject({
    key: "host:device-newer",
    deviceId: "device-newer",
    label: "Reader's Mac",
    online: false,
    available: false,
    disabledReason: DEVICE_OFFLINE_REASON
  });
});

test("saved targets naming an old copy resolve to the canonical representative, never silently local", () => {
  const devices = [
    {
      deviceId: ONLINE_OLD,
      label: "MacBook Pro",
      machineId: SHARED_MACHINE,
      platform: "macos",
      signedAt: "2026-12-01T00:00:00.000Z"
    },
    {
      deviceId: OFFLINE_NEWEST,
      label: "MacBook Pro",
      machineId: SHARED_MACHINE,
      platform: "macos",
      signedAt: "2026-12-20T00:00:00.000Z"
    },
    { deviceId: LOCAL, label: "MacBook Pro", machineId: "m_fixture-local" },
    { deviceId: LOCAL_COPY, label: "MacBook Pro", machineId: "m_fixture-local" }
  ];
  const entries = buildExecutionDevices({
    localDeviceId: LOCAL,
    isWeb: false,
    devices,
    presence: { online: [{ deviceId: ONLINE_OLD, capabilities: HOST_SSH }] },
    sshHosts: new Map([
      [OFFLINE_NEWEST, [{ alias: "db", hostname: "db.local", user: null, port: 22 }]],
      [LOCAL_COPY, [{ alias: "archive", hostname: "archive.local", user: null, port: 22 }]]
    ])
  });
  const map = canonicalDeviceIdMap(entries);

  expect(
    resolveCanonicalExecutionTarget({ kind: "host", deviceId: OFFLINE_NEWEST }, LOCAL, map)
  ).toEqual({
    kind: "host",
    deviceId: ONLINE_OLD
  });
  expect(
    resolveCanonicalExecutionTarget(
      { kind: "ssh", desktopDeviceId: OFFLINE_NEWEST, sshAlias: "db" },
      LOCAL,
      map
    )
  ).toEqual({ kind: "ssh", desktopDeviceId: ONLINE_OLD, sshAlias: "db" });
  expect(
    resolveCanonicalExecutionTarget({ kind: "host", deviceId: LOCAL_COPY }, LOCAL, map)
  ).toEqual({
    kind: "local"
  });
  expect(
    resolveCanonicalExecutionTarget(
      { kind: "ssh", desktopDeviceId: LOCAL_COPY, sshAlias: "archive" },
      LOCAL,
      map
    )
  ).toEqual({ kind: "ssh", desktopDeviceId: LOCAL, sshAlias: "archive" });

  expect(decodeExecutionTarget(OFFLINE_NEWEST, LOCAL, map)).toEqual({
    kind: "host",
    deviceId: ONLINE_OLD
  });
  expect(decodeExecutionTarget(`ssh:${OFFLINE_NEWEST}:db`, LOCAL, map)).toEqual({
    kind: "ssh",
    desktopDeviceId: ONLINE_OLD,
    sshAlias: "db"
  });
  expect(decodeExecutionTarget(`ssh:${LOCAL_COPY}:archive`, LOCAL, map)).toEqual({
    kind: "ssh",
    desktopDeviceId: LOCAL,
    sshAlias: "archive"
  });
  expect(decodeExecutionTarget("ssh:missing-alias", LOCAL, map)).toMatchObject({ kind: "invalid" });

  expect(currentExecutionEntry(entries, { kind: "host", deviceId: OFFLINE_NEWEST })?.deviceId).toBe(
    ONLINE_OLD
  );
  expect(
    currentExecutionEntry(entries, {
      kind: "ssh",
      desktopDeviceId: OFFLINE_NEWEST,
      sshAlias: "db"
    })?.key
  ).toBe(`ssh:${ONLINE_OLD}:db`);
  expect(currentExecutionEntry(entries, { kind: "host", deviceId: LOCAL_COPY })?.kind).toBe(
    "local"
  );
  expect(
    currentExecutionEntry(entries, {
      kind: "ssh",
      desktopDeviceId: LOCAL_COPY,
      sshAlias: "archive"
    })?.key
  ).toBe(`ssh:${LOCAL}:archive`);

  // Missing and invalid saved targets stay unavailable; they never land on local.
  expect(currentExecutionEntry(entries, { kind: "host", deviceId: "device-gone" })).toBeNull();
  expect(findExecutionEntry(entries, { kind: "host", deviceId: "device-gone" })).toBeNull();
  expect(findExecutionEntry(entries, { kind: "host", deviceId: OFFLINE_NEWEST })?.deviceId).toBe(
    ONLINE_OLD
  );
  expect(findExecutionEntry(entries, decodeExecutionTarget("ssh:missing", LOCAL, map))).toBeNull();
});

test("legacy cleanup hides only offline generated platform duplicates of an identified machine", () => {
  const entries = buildExecutionDevices({
    localDeviceId: LOCAL,
    isWeb: false,
    devices: [
      {
        deviceId: "device-mac",
        label: "MacBook Pro",
        machineId: "m_fixture-mac",
        platform: "macos",
        signedAt: "2026-12-10T00:00:00.000Z"
      },
      { deviceId: "device-legacy-offline-1", label: "Confide on macOS" },
      { deviceId: "device-legacy-offline-2", label: "Cottage on macOS" },
      { deviceId: "device-legacy-offline-3", label: "Confide on macOS" },
      { deviceId: "device-legacy-online", label: "Confide on macOS" },
      { deviceId: "device-browser", label: "Chrome on macOS" },
      { deviceId: "device-user", label: "Reader's Mac" },
      { deviceId: "device-windows", label: "Cottage on Windows" }
    ],
    presence: { online: [{ deviceId: "device-legacy-online", capabilities: HOST }] }
  });

  expect(entries.map((entry) => entry.key)).toEqual([
    "local",
    "host:device-mac",
    "host:device-legacy-online",
    "host:device-user",
    "host:device-windows"
  ]);
  expect(entries.some((entry) => entry.deviceId === "device-browser")).toBe(false);
  // The identified macOS row groups with nothing else; legacy rows for other
  // platforms and online legacy rows still show until identity arrives.
  expect(entries.find((entry) => entry.key === "host:device-mac")).toMatchObject({
    label: "MacBook Pro",
    online: false
  });
  expect(entries.find((entry) => entry.key === "host:device-legacy-online")).toMatchObject({
    online: true,
    available: true
  });
});

test("web clients are hidden even when renamed or presence-only", () => {
  const entries = buildExecutionDevices({
    localDeviceId: LOCAL,
    isWeb: false,
    devices: [
      { deviceId: "device-web-platform", label: "Chrome on macOS", platform: "web" },
      { deviceId: "device-web-renamed", label: "Work browser", platform: "web" },
      { deviceId: "device-web-legacy", label: "Firefox on Linux" },
      { deviceId: "device-native", label: "MacBook Pro", platform: "macos" }
    ],
    presence: {
      online: [
        { deviceId: "device-web-platform", capabilities: normalizeCapabilities({}) },
        { deviceId: "device-presence-web", capabilities: normalizeCapabilities({}) },
        { deviceId: "device-native", capabilities: HOST }
      ]
    }
  });
  expect(entries.map((entry) => entry.key)).toEqual(["local", "host:device-native"]);
});

test("a group keeps capabilities advertised by any online member", () => {
  const entries = buildExecutionDevices({
    localDeviceId: LOCAL,
    isWeb: false,
    devices: [
      {
        deviceId: "device-newer-host-only",
        label: "MacBook Pro",
        machineId: SHARED_MACHINE,
        platform: "macos",
        signedAt: "2026-12-20T00:00:00.000Z"
      },
      {
        deviceId: "device-older-with-ssh",
        label: "MacBook Pro",
        machineId: SHARED_MACHINE,
        platform: "macos",
        signedAt: "2026-12-01T00:00:00.000Z"
      }
    ],
    presence: {
      online: [
        { deviceId: "device-newer-host-only", capabilities: HOST },
        { deviceId: "device-older-with-ssh", capabilities: HOST_SSH }
      ]
    },
    sshHosts: new Map([
      ["device-older-with-ssh", [{ alias: "build", hostname: "build-host", user: null, port: 22 }]]
    ])
  });

  const host = entries.find((entry) => entry.kind === "host");
  expect(host).toMatchObject({
    key: "host:device-newer-host-only",
    online: true,
    available: true,
    capabilities: HOST_SSH
  });
  const ssh = entries.find((entry) => entry.key === "ssh:device-newer-host-only:build");
  expect(ssh).toMatchObject({ available: true, online: true });
});

test("equal signedAt ties break deterministically by deviceId", () => {
  const entries = buildExecutionDevices({
    localDeviceId: LOCAL,
    isWeb: false,
    devices: [
      {
        deviceId: "device-b",
        label: "B Mac",
        machineId: SHARED_MACHINE,
        platform: "macos",
        signedAt: "2026-12-01T00:00:00.000Z"
      },
      {
        deviceId: "device-a",
        label: "A Mac",
        machineId: SHARED_MACHINE,
        platform: "macos",
        signedAt: "2026-12-01T00:00:00.000Z"
      }
    ]
  });
  const host = entries.find((entry) => entry.kind === "host");
  expect(host).toMatchObject({
    key: "host:device-a",
    deviceId: "device-a",
    label: "A Mac",
    memberDeviceIds: ["device-a", "device-b"]
  });
});

test("SSH aliases merge once in first-seen member order with the first hostname winning", () => {
  const merged = mergeSshHosts(
    ["device-rep", "device-other"],
    new Map([
      [
        "device-rep",
        [
          { alias: "shared", hostname: "rep-host", user: null, port: 22 },
          { alias: "build", hostname: "rep-build", user: null, port: 22 }
        ]
      ],
      [
        "device-other",
        [
          { alias: "shared", hostname: "other-host", user: null, port: 22 },
          { alias: "db", hostname: "other-db", user: null, port: 22 }
        ]
      ]
    ])
  );
  expect(merged).toEqual([
    { alias: "shared", hostname: "rep-host", user: null, port: 22 },
    { alias: "build", hostname: "rep-build", user: null, port: 22 },
    { alias: "db", hostname: "other-db", user: null, port: 22 }
  ]);
});

for (const legacyLabel of ["Confide on iPhone", "Cottage on iPhone"]) {
  test(`an iOS model label beats an old ${legacyLabel} fallback in a group`, () => {
    const entries = buildExecutionDevices({
      localDeviceId: LOCAL,
      isWeb: false,
      devices: [
        {
          deviceId: "device-iphone-legacy",
          label: legacyLabel,
          machineId: "m_fixture-ios",
          platform: "ios",
          signedAt: "2026-12-20T00:00:00.000Z"
        },
        {
          deviceId: "device-iphone-model",
          label: "iPhone",
          machineId: "m_fixture-ios",
          platform: "ios",
          signedAt: "2026-12-01T00:00:00.000Z"
        }
      ]
    });
    const host = entries.find((entry) => entry.kind === "host");
    // The newer legacy copy is representative (both offline), but the label
    // comes from the non-generated iOS model member.
    expect(host).toMatchObject({
      key: "host:device-iphone-legacy",
      label: "iPhone"
    });
  });
}
