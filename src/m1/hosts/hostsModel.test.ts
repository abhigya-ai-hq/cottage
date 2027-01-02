import { describe, expect, test } from "bun:test";
import type { RemoteHostInfo } from "../agentRemote";
import type { ExecutionDeviceEntry } from "../remoteControl/deviceModel";
import { buildHostsInventory, indexRemoteHosts } from "./hostsModel";

type Capabilities = ExecutionDeviceEntry["capabilities"];

const NONE: Capabilities = { host: false, agent: false, ssh: false, push: false };

function entry(overrides: Partial<ExecutionDeviceEntry> & { key: string }): ExecutionDeviceEntry {
  return {
    persistedId: null,
    target: { kind: "local" } as ExecutionDeviceEntry["target"],
    deviceId: "device-a-0123456789",
    label: "Studio Mac",
    kind: "host",
    depth: 0,
    local: false,
    chatOnly: false,
    online: true,
    capabilities: NONE,
    available: true,
    disabledReason: null,
    ...overrides
  };
}

describe("buildHostsInventory", () => {
  test("splits this device, linked devices, and SSH aliases grouped by desktop", () => {
    const entries: ExecutionDeviceEntry[] = [
      entry({
        key: "local",
        kind: "local",
        deviceId: "local-device-1234567890",
        label: "This device",
        local: true
      }),
      entry({
        key: "ssh:local:build",
        kind: "ssh",
        sshAlias: "build",
        parentKey: "local",
        depth: 1,
        deviceId: "local-device-1234567890",
        label: "build",
        disabledReason: "The SSH host is offline."
      }),
      entry({
        key: "host:peer-1",
        deviceId: "peer-1",
        label: "Studio Mac",
        capabilities: { host: true, agent: true, ssh: true, push: false }
      }),
      entry({
        key: "ssh:peer-1:gpu",
        kind: "ssh",
        sshAlias: "gpu",
        parentKey: "host:peer-1",
        depth: 1,
        deviceId: "peer-1",
        label: "gpu"
      }),
      entry({
        key: "host:peer-2",
        deviceId: "peer-2",
        label: "Offline Mac",
        online: false,
        available: false,
        disabledReason: "Offline.",
        capabilities: { host: true, agent: false, ssh: true, push: false }
      })
    ];
    const remoteHosts = new Map<string, RemoteHostInfo>([
      ["gpu", { alias: "gpu", user: "dev", hostname: "gpu.local", port: 22 }],
      ["build", { alias: "build", user: "ci", hostname: null, port: 2222 }]
    ]);

    const inventory = buildHostsInventory({
      entries,
      localDeviceId: "local-device-1234567890",
      currentLabel: "Cottage on macOS",
      remoteHosts
    });

    expect(inventory.thisDevice.label).toBe("Cottage on macOS");
    expect(inventory.thisDevice.shortId).toContain("…");
    expect(inventory.thisDevice.available).toBe(true);

    expect(inventory.linked.map((group) => group.label)).toEqual(["Studio Mac", "Offline Mac"]);
    expect(inventory.linked[0]).toMatchObject({
      online: true,
      available: true,
      canSsh: true,
      canAddSsh: true
    });
    expect(inventory.linked[1]).toMatchObject({
      online: false,
      available: false,
      disabledReason: "Offline.",
      canSsh: true,
      canAddSsh: false
    });

    expect(inventory.sshGroups.map((group) => group.label)).toEqual([
      "Cottage on macOS",
      "Studio Mac"
    ]);
    expect(inventory.sshGroups[0]?.sshHosts).toEqual([
      {
        alias: "build",
        address: "ci:2222",
        available: true,
        disabledReason: "The SSH host is offline.",
        ready: false
      }
    ]);
    expect(inventory.sshGroups[1]?.sshHosts[0]).toEqual({
      alias: "gpu",
      address: "dev@gpu.local:22",
      available: true,
      disabledReason: null,
      ready: false
    });
    expect(inventory.hasSshHosts).toBe(true);
  });

  test("an SSH host is ready only after a successful connect recorded its helper", () => {
    const entries = [
      entry({ key: "local" }),
      entry({
        key: "host:peer-1",
        kind: "host",
        deviceId: "peer-1",
        label: "Studio Mac",
        local: false,
        capabilities: { host: true, agent: true, ssh: true, push: false }
      }),
      entry({
        key: "ssh:peer-1:gpu",
        kind: "ssh",
        sshAlias: "gpu",
        parentKey: "host:peer-1",
        depth: 1,
        deviceId: "peer-1",
        label: "gpu"
      })
    ];
    const fresh = buildHostsInventory({ entries, localDeviceId: "local-device-1234567890" });
    expect(fresh.sshGroups[0]?.sshHosts[0]?.ready).toBe(false);
    const ready = buildHostsInventory({
      entries,
      localDeviceId: "local-device-1234567890",
      readyKeys: new Set(["ssh:peer-1:gpu"])
    });
    expect(ready.sshGroups[0]?.sshHosts[0]?.ready).toBe(true);
  });

  test("carries platform onto host groups and the local group", () => {
    const entries: ExecutionDeviceEntry[] = [
      entry({
        key: "local",
        kind: "local",
        deviceId: "local-device-1234567890",
        label: "This device",
        local: true,
        platform: "android"
      }),
      entry({
        key: "ssh:local:build",
        kind: "ssh",
        sshAlias: "build",
        parentKey: "local",
        depth: 1,
        deviceId: "local-device-1234567890",
        label: "build"
      }),
      entry({
        key: "host:peer-1",
        deviceId: "peer-1",
        label: "Studio Mac",
        platform: "android",
        capabilities: { host: true, agent: true, ssh: true, push: false }
      })
    ];

    const inventory = buildHostsInventory({ entries, localDeviceId: "local-device-1234567890" });

    expect(inventory.linked[0]?.platform).toBe("android");
    expect(inventory.sshGroups.find((group) => group.local)?.platform).toBe("android");
  });

  test("carries the local chat-only flag onto thisDevice", () => {
    const inventory = buildHostsInventory({
      entries: [
        entry({
          key: "local",
          kind: "local",
          deviceId: "local-device-1234567890",
          label: "This device",
          local: true,
          chatOnly: true
        })
      ],
      localDeviceId: "local-device-1234567890"
    });

    expect(inventory.thisDevice).toMatchObject({
      chatOnly: true,
      available: true,
      disabledReason: null
    });
  });

  test("reports no SSH hosts and no linked devices for a fresh account", () => {
    const inventory = buildHostsInventory({
      entries: [
        entry({
          key: "local",
          kind: "local",
          deviceId: "local-device-1234567890",
          label: "This device",
          local: true
        })
      ],
      localDeviceId: "local-device-1234567890",
      currentLabel: "Cottage on Android"
    });

    expect(inventory.thisDevice.label).toBe("Cottage on Android");
    expect(inventory.linked).toEqual([]);
    expect(inventory.sshGroups).toEqual([]);
    expect(inventory.hasSshHosts).toBe(false);
  });
});

describe("indexRemoteHosts", () => {
  test("keeps the first report per alias and drops blank aliases", () => {
    const first: RemoteHostInfo = { alias: "gpu", user: "a", hostname: "one", port: 22 };
    const second: RemoteHostInfo = { alias: "gpu", user: "b", hostname: "two", port: 22 };
    const blank: RemoteHostInfo = { alias: "  ", user: null, hostname: null, port: 22 };
    const indexed = indexRemoteHosts([first, second, blank]);
    expect([...indexed.entries()]).toEqual([["gpu", first]]);
  });
});
