import { describe, expect, test } from "bun:test";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import type { ReactElement } from "react";
import type { RemoteHostInfo, RemoteHostInput } from "../agentRemote";
import type { ExecutionDeviceEntry } from "../remoteControl/deviceModel";
import { registerAddDeviceOpener } from "../link/addDeviceEntry";
import { HostsPage, type HostsPageProps } from "./HostsPage";

function entry(overrides: Partial<ExecutionDeviceEntry> & { key: string }): ExecutionDeviceEntry {
  return {
    persistedId: null,
    target: { kind: "local" } as ExecutionDeviceEntry["target"],
    deviceId: "local-device-1234567890",
    label: "This device",
    kind: "local",
    depth: 0,
    local: true,
    chatOnly: false,
    online: true,
    capabilities: { host: false, agent: false, ssh: false, push: false },
    available: true,
    disabledReason: null,
    ...overrides
  };
}

const ENTRIES: readonly ExecutionDeviceEntry[] = [
  entry({ key: "local" }),
  entry({
    key: "ssh:local-device-1234567890:build",
    kind: "ssh",
    sshAlias: "build",
    parentKey: "local",
    depth: 1,
    label: "build",
    deviceId: "local-device-1234567890"
  }),
  entry({
    key: "host:peer-1",
    kind: "host",
    deviceId: "peer-1",
    label: "Studio Mac",
    local: false,
    platform: "macos",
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
    kind: "host",
    deviceId: "peer-2",
    label: "Offline Mac",
    local: false,
    online: false,
    available: false,
    disabledReason: "Offline."
  })
];

function text(node: ReactTestRenderer): string {
  return JSON.stringify(node.toJSON());
}

function hostButton(root: ReactTestRenderer, testId: string) {
  const matches = root.root.findAll(
    (node) => node.type === "button" && node.props["data-testid"] === testId
  );
  expect(matches).toHaveLength(1);
  return matches[0]!;
}

function iconIn(root: ReactTestRenderer, testId: string): string | null {
  const icons = root.root
    .findByProps({ "data-testid": testId })
    .findAll((child) => typeof child.props["data-device-icon"] === "string");
  return icons.length > 0 ? (icons[0]!.props["data-device-icon"] as string) : null;
}

async function render(element: ReactElement): Promise<ReactTestRenderer> {
  let root!: ReactTestRenderer;
  await act(async () => {
    root = create(element);
  });
  await act(async () => {
    await Promise.resolve();
  });
  return root;
}

const BASE: HostsPageProps = {
  onBack: () => {},
  entries: [entry({ key: "local" })],
  localDeviceId: "local-device-1234567890",
  currentLabel: "Cottage on Android"
};

describe("HostsPage", () => {
  test("shows this device, honest empty inventories, and no link action without a shell", async () => {
    const root = await render(<HostsPage {...BASE} />);

    expect(text(root)).toContain("Devices");
    expect(text(root)).toContain("Cottage on Android");
    expect(text(root)).toContain("No linked devices.");
    expect(text(root)).toContain("No SSH hosts.");
    expect(root.root.findAllByProps({ "data-testid": "m1-hosts-link-device" })).toHaveLength(0);
    expect(root.root.findAllByProps({ "data-testid": "m1-hosts-devices-link" })).toHaveLength(0);
    expect(text(root)).not.toContain("Devices & sessions");
    root.unmount();
  });

  test("marks a web local device Chat only without disabling it", async () => {
    const root = await render(
      <HostsPage
        {...BASE}
        entries={[
          entry({
            key: "local",
            kind: "local",
            deviceId: "local-device-1234567890",
            label: "This device",
            local: true,
            chatOnly: true,
            available: true,
            disabledReason: null
          })
        ]}
      />
    );

    expect(text(root)).toContain("Chat only");
    expect(text(root)).not.toContain("Unavailable");
    root.unmount();
  });

  test("lists linked devices, nested SSH aliases with metadata, and starts refresh", async () => {
    const opened: Array<HTMLElement | null> = [];
    const unregister = registerAddDeviceOpener((target) => opened.push(target));
    let refreshes = 0;
    let listings = 0;
    const hosts: RemoteHostInfo[] = [
      { alias: "gpu", user: "dev", hostname: "gpu.local", port: 22 },
      { alias: "build", user: "ci", hostname: null, port: 2222 }
    ];
    try {
      const root = await render(
        <HostsPage
          {...BASE}
          entries={ENTRIES}
          listRemoteHosts={async () => {
            listings += 1;
            return hosts;
          }}
          onRefresh={async () => {
            refreshes += 1;
          }}
        />
      );

      expect(text(root)).toContain("Studio Mac");
      expect(text(root)).toContain("Offline Mac");
      expect(text(root)).toContain("Online");
      expect(text(root)).toContain("Offline");
      expect(text(root)).toContain("dev@gpu.local:22");
      expect(text(root)).toContain("ci:2222");
      expect(text(root)).toContain("Setup needed");
      expect(text(root)).not.toContain("Ready");
      expect(root.root.findAllByProps({ "data-testid": "m1-hosts-ssh-gpu" })).toHaveLength(1);

      const link = root.root.findByProps({ "data-testid": "m1-hosts-link-device" });
      const target = { isConnected: true } as unknown as HTMLElement;
      await act(async () => {
        link.props.onClick({ currentTarget: target });
      });
      expect(opened[0]).toBe(target);

      const before = listings;
      await act(async () => {
        root.root.findByProps({ "data-testid": "m1-hosts-refresh" }).props.onClick();
      });
      expect(refreshes).toBe(1);
      expect(listings).toBe(before + 1);
      expect(text(root)).toContain("Refreshed.");
      expect(root.root.findAllByProps({ "data-testid": "m1-hosts-devices-link" })).toHaveLength(0);
      expect(text(root)).not.toContain("Devices & sessions");

      root.unmount();
    } finally {
      unregister();
    }
  });

  test("an SSH host reads Setup needed until a successful connect marks it Ready", async () => {
    const { markSshHostReady, resetSshReadinessCache } = await import("./sshReadiness");
    resetSshReadinessCache();
    try {
      const before = await render(
        <HostsPage
          {...BASE}
          entries={ENTRIES}
          listRemoteHosts={async () => [
            { alias: "gpu", user: "dev", hostname: "gpu.local", port: 22 }
          ]}
        />
      );
      const row = before.root.findByProps({ "data-testid": "m1-hosts-ssh-gpu" });
      expect(row.props["data-ready"]).toBe("false");
      expect(text(before)).toContain("Setup needed");
      expect(text(before)).not.toContain("Ready");
      before.unmount();

      markSshHostReady("ssh:peer-1:gpu");
      const after = await render(
        <HostsPage
          {...BASE}
          entries={ENTRIES}
          listRemoteHosts={async () => [
            { alias: "gpu", user: "dev", hostname: "gpu.local", port: 22 }
          ]}
        />
      );
      expect(
        after.root.findByProps({ "data-testid": "m1-hosts-ssh-gpu" }).props["data-ready"]
      ).toBe("true");
      expect(text(after)).toContain("Ready");
      after.unmount();
    } finally {
      resetSshReadinessCache();
    }
  });

  test("adds an SSH host from the form and refreshes the list", async () => {
    const added: unknown[] = [];
    const root = await render(
      <HostsPage
        {...BASE}
        onAddSshHost={async (input) => {
          added.push(input);
          return {
            alias: input.alias,
            hostname: input.hostname,
            user: input.user,
            port: input.port
          };
        }}
      />
    );
    await act(async () => {
      root.root.findByProps({ "data-testid": "m1-hosts-add-ssh" }).props.onClick();
    });
    const form = root.root.findByProps({ "data-testid": "m1-hosts-ssh-form" });
    const inputs = form.findAllByType("input");
    await act(async () => {
      inputs[0]!.props.onChange({ target: { value: "prod" } });
      inputs[1]!.props.onChange({ target: { value: "prod.example.com" } });
      inputs[2]!.props.onChange({ target: { value: "deploy" } });
      inputs[3]!.props.onChange({ target: { value: "2222" } });
    });
    await act(async () => {
      await form.props.onSubmit({ preventDefault() {} });
    });
    expect(added).toEqual([
      { alias: "prod", hostname: "prod.example.com", user: "deploy", port: 2222 }
    ]);
    expect(root.root.findAllByProps({ "data-testid": "m1-hosts-ssh-form" })).toHaveLength(0);
    root.unmount();
  });

  test("setting up a local SSH host marks it Ready", async () => {
    const { resetSshReadinessCache } = await import("./sshReadiness");
    resetSshReadinessCache();
    const setup: string[] = [];
    try {
      const root = await render(
        <HostsPage
          {...BASE}
          entries={ENTRIES}
          onSetupSshHost={async (alias) => {
            setup.push(alias);
          }}
        />
      );
      expect(
        root.root.findByProps({ "data-testid": "m1-hosts-ssh-build" }).props["data-ready"]
      ).toBe("false");
      expect(root.root.findAllByProps({ "data-testid": "m1-hosts-ssh-steps-build" })).toHaveLength(
        0
      );
      await act(async () => {
        root.root.findByProps({ "data-testid": "m1-hosts-ssh-row-build" }).props.onClick();
      });
      expect(text(root)).toContain("Cottage installs a small helper on");
      expect(text(root)).toContain("and starts its agent. Nothing is installed on this device.");
      expect(text(root)).toContain("~/.cottage/bin/cottage-agent");
      expect(setup).toEqual([]);
      await act(async () => {
        root.root.findByProps({ "data-testid": "m1-hosts-ssh-row-build" }).props.onClick();
      });
      expect(root.root.findAllByProps({ "data-testid": "m1-hosts-ssh-steps-build" })).toHaveLength(
        0
      );
      await act(async () => {
        root.root.findByProps({ "data-testid": "m1-hosts-ssh-row-build" }).props.onClick();
      });
      await act(async () => {
        await hostButton(root, "m1-hosts-ssh-setup-build").props.onClick();
      });
      expect(setup).toEqual(["build"]);
      expect(
        root.root.findByProps({ "data-testid": "m1-hosts-ssh-build" }).props["data-ready"]
      ).toBe("true");
      expect(text(root)).toContain("Ready");
      expect(root.root.findAllByProps({ "data-testid": "m1-hosts-ssh-steps-build" })).toHaveLength(
        0
      );
      root.unmount();
    } finally {
      resetSshReadinessCache();
    }
  });

  test("reports a failed refresh instead of claiming success", async () => {
    const root = await render(
      <HostsPage
        {...BASE}
        listRemoteHosts={async () => {
          throw new Error("ssh unavailable");
        }}
      />
    );

    await act(async () => {
      await act(async () => {
        root.root.findByProps({ "data-testid": "m1-hosts-refresh" }).props.onClick();
      });
    });
    expect(text(root)).toContain("Couldn't refresh.");
    expect(text(root)).not.toContain("Refreshed.");
    root.unmount();
  });

  test("sets up a remote SSH host over control and marks it Ready", async () => {
    const { resetSshReadinessCache } = await import("./sshReadiness");
    resetSshReadinessCache();
    const setup: Array<[string, string]> = [];
    try {
      const root = await render(
        <HostsPage
          {...BASE}
          entries={ENTRIES}
          listRemoteHosts={async () => [
            { alias: "gpu", user: "dev", hostname: "gpu.local", port: 22 }
          ]}
          onSetupRemoteSshHost={async (deviceId, alias) => {
            setup.push([deviceId, alias]);
          }}
        />
      );
      expect(root.root.findByProps({ "data-testid": "m1-hosts-ssh-gpu" }).props["data-ready"]).toBe(
        "false"
      );
      await act(async () => {
        root.root.findByProps({ "data-testid": "m1-hosts-ssh-row-gpu" }).props.onClick();
      });
      expect(text(root)).toContain("Cottage installs a small helper on");
      expect(text(root)).toContain("and starts its agent. Nothing is installed on this device.");
      await act(async () => {
        await hostButton(root, "m1-hosts-ssh-setup-gpu").props.onClick();
      });
      expect(setup).toEqual([["peer-1", "gpu"]]);
      expect(root.root.findByProps({ "data-testid": "m1-hosts-ssh-gpu" }).props["data-ready"]).toBe(
        "true"
      );
      expect(text(root)).toContain("Ready");
      root.unmount();
    } finally {
      resetSshReadinessCache();
    }
  });

  test("an SSH host on an offline desktop shows Setup needed but no enabled action", async () => {
    const offlineWithSsh: readonly ExecutionDeviceEntry[] = [
      entry({ key: "local" }),
      entry({
        key: "host:peer-2",
        kind: "host",
        deviceId: "peer-2",
        label: "Offline Mac",
        local: false,
        online: false,
        available: false,
        disabledReason: "Offline.",
        capabilities: { host: true, agent: false, ssh: true, push: false }
      }),
      entry({
        key: "ssh:peer-2:gpu",
        kind: "ssh",
        sshAlias: "gpu",
        parentKey: "host:peer-2",
        depth: 1,
        deviceId: "peer-2",
        label: "gpu"
      })
    ];
    const root = await render(
      <HostsPage
        {...BASE}
        entries={offlineWithSsh}
        listRemoteHosts={async () => [
          { alias: "gpu", user: "dev", hostname: "gpu.local", port: 22 }
        ]}
        onSetupRemoteSshHost={async () => {}}
      />
    );
    expect(text(root)).toContain("Offline Mac");
    expect(text(root)).toContain("gpu");
    expect(root.root.findAllByProps({ "data-testid": "m1-hosts-ssh-row-gpu" })).toHaveLength(0);
    expect(root.root.findAllByProps({ "data-testid": "m1-hosts-ssh-row-gpu" })).toHaveLength(0);
    expect(root.root.findAllByProps({ "data-testid": "m1-hosts-ssh-setup-gpu" })).toHaveLength(0);
    root.unmount();
  });

  test("adds an SSH host on an online desktop over control without a local helper", async () => {
    const added: Array<[string, RemoteHostInput]> = [];
    const root = await render(
      <HostsPage
        {...BASE}
        entries={ENTRIES}
        listRemoteHosts={null}
        onAddRemoteSshHost={async (deviceId, input) => {
          added.push([deviceId, input]);
          return {
            alias: input.alias,
            hostname: input.hostname,
            user: input.user,
            port: input.port
          };
        }}
      />
    );
    await act(async () => {
      root.root.findByProps({ "data-testid": "m1-hosts-add-ssh" }).props.onClick();
    });
    const form = root.root.findByProps({ "data-testid": "m1-hosts-ssh-form" });
    expect(form.findAllByType("select")).toHaveLength(0);
    expect(text(root)).toContain("On Studio Mac");
    const inputs = form.findAllByType("input");
    await act(async () => {
      inputs[0]!.props.onChange({ target: { value: "prod" } });
      inputs[1]!.props.onChange({ target: { value: "prod.example.com" } });
      inputs[2]!.props.onChange({ target: { value: "" } });
      inputs[3]!.props.onChange({ target: { value: "22" } });
    });
    await act(async () => {
      await form.props.onSubmit({ preventDefault() {} });
    });
    expect(added).toEqual([
      ["peer-1", { alias: "prod", hostname: "prod.example.com", user: null, port: 22 }]
    ]);
    expect(root.root.findAllByProps({ "data-testid": "m1-hosts-ssh-form" })).toHaveLength(0);
    root.unmount();
  });

  test("shows a target selector when local and remote desktops can both host", async () => {
    const root = await render(
      <HostsPage
        {...BASE}
        entries={ENTRIES}
        onAddSshHost={async () => ({ alias: "x", hostname: "x", user: null, port: 22 })}
        onAddRemoteSshHost={async () => ({ alias: "x", hostname: "x", user: null, port: 22 })}
      />
    );
    await act(async () => {
      root.root.findByProps({ "data-testid": "m1-hosts-add-ssh" }).props.onClick();
    });
    const form = root.root.findByProps({ "data-testid": "m1-hosts-ssh-form" });
    const selects = form.findAllByType("select");
    expect(selects).toHaveLength(1);
    expect(selects[0]!.props.value).toBe("local");
    root.unmount();
  });

  test("maps remote setup failures to friendly copy without marking Ready", async () => {
    const { resetSshReadinessCache } = await import("./sshReadiness");
    resetSshReadinessCache();
    try {
      const root = await render(
        <HostsPage
          {...BASE}
          entries={ENTRIES}
          onSetupRemoteSshHost={async () => {
            throw Object.assign(new Error("offline"), { code: "offline" });
          }}
        />
      );
      await act(async () => {
        root.root.findByProps({ "data-testid": "m1-hosts-ssh-row-gpu" }).props.onClick();
      });
      await act(async () => {
        await hostButton(root, "m1-hosts-ssh-setup-gpu").props.onClick();
      });
      expect(text(root)).toContain("That desktop is offline. Try again when it reconnects.");
      expect(root.root.findByProps({ "data-testid": "m1-hosts-ssh-gpu" }).props["data-ready"]).toBe(
        "false"
      );
      expect(root.root.findAllByProps({ "data-testid": "m1-hosts-ssh-steps-gpu" })).toHaveLength(1);
      root.unmount();
    } finally {
      resetSshReadinessCache();
    }
  });

  test("maps remote add failures to friendly copy", async () => {
    const root = await render(
      <HostsPage
        {...BASE}
        entries={ENTRIES}
        onAddRemoteSshHost={async () => {
          throw Object.assign(new Error("unsupported"), { code: "unsupported" });
        }}
      />
    );
    await act(async () => {
      root.root.findByProps({ "data-testid": "m1-hosts-add-ssh" }).props.onClick();
    });
    const form = root.root.findByProps({ "data-testid": "m1-hosts-ssh-form" });
    const inputs = form.findAllByType("input");
    await act(async () => {
      inputs[0]!.props.onChange({ target: { value: "prod" } });
      inputs[1]!.props.onChange({ target: { value: "prod.example.com" } });
    });
    await act(async () => {
      await form.props.onSubmit({ preventDefault() {} });
    });
    expect(text(root)).toContain("Update Cottage on that desktop to add SSH hosts from here.");
    root.unmount();
  });

  test("adds to the remote desktop chosen in the target selector", async () => {
    const localAdds: RemoteHostInput[] = [];
    const remoteAdds: Array<[string, RemoteHostInput]> = [];
    const root = await render(
      <HostsPage
        {...BASE}
        entries={ENTRIES}
        onAddSshHost={async (input) => {
          localAdds.push(input);
          return {
            alias: input.alias,
            hostname: input.hostname,
            user: input.user,
            port: input.port
          };
        }}
        onAddRemoteSshHost={async (deviceId, input) => {
          remoteAdds.push([deviceId, input]);
          return {
            alias: input.alias,
            hostname: input.hostname,
            user: input.user,
            port: input.port
          };
        }}
      />
    );
    await act(async () => {
      root.root.findByProps({ "data-testid": "m1-hosts-add-ssh" }).props.onClick();
    });
    await act(async () => {
      root.root.findByType("select").props.onChange({ target: { value: "host:peer-1" } });
    });
    const form = root.root.findByProps({ "data-testid": "m1-hosts-ssh-form" });
    const inputs = form.findAllByType("input");
    await act(async () => {
      inputs[0]!.props.onChange({ target: { value: "prod" } });
      inputs[1]!.props.onChange({ target: { value: "prod.example.com" } });
    });
    await act(async () => {
      await form.props.onSubmit({ preventDefault() {} });
    });
    expect(localAdds).toEqual([]);
    expect(remoteAdds).toEqual([
      ["peer-1", { alias: "prod", hostname: "prod.example.com", user: null, port: 22 }]
    ]);
    root.unmount();
  });

  test("keeps a successful add when the follow-up refresh fails", async () => {
    const added: string[] = [];
    const root = await render(
      <HostsPage
        {...BASE}
        entries={ENTRIES}
        onAddRemoteSshHost={async (_deviceId, input) => {
          added.push(input.alias);
          return {
            alias: input.alias,
            hostname: input.hostname,
            user: input.user,
            port: input.port
          };
        }}
        onRefresh={async () => {
          throw new Error("offline");
        }}
      />
    );
    await act(async () => {
      root.root.findByProps({ "data-testid": "m1-hosts-add-ssh" }).props.onClick();
    });
    const form = root.root.findByProps({ "data-testid": "m1-hosts-ssh-form" });
    const inputs = form.findAllByType("input");
    await act(async () => {
      inputs[0]!.props.onChange({ target: { value: "prod" } });
      inputs[1]!.props.onChange({ target: { value: "prod.example.com" } });
    });
    await act(async () => {
      await form.props.onSubmit({ preventDefault() {} });
    });
    expect(added).toEqual(["prod"]);
    expect(root.root.findAllByProps({ "data-testid": "m1-hosts-ssh-form" })).toHaveLength(0);
    expect(text(root)).toContain("Couldn't refresh.");
    expect(text(root)).not.toContain("Couldn't add host.");
    root.unmount();
  });

  test("marks only the chosen desktop while an SSH setup is pending", async () => {
    const { resetSshReadinessCache } = await import("./sshReadiness");
    resetSshReadinessCache();
    let finish: (() => void) | null = null;
    const setupCalls: Array<[string, string]> = [];
    try {
      const sharedEntries: readonly ExecutionDeviceEntry[] = [
        entry({ key: "local" }),
        entry({
          key: "host:peer-1",
          kind: "host",
          deviceId: "peer-1",
          label: "Studio Mac",
          local: false,
          online: true,
          available: true,
          capabilities: { host: true, agent: true, ssh: true, push: false }
        }),
        entry({
          key: "ssh:peer-1:shared",
          kind: "ssh",
          sshAlias: "shared",
          parentKey: "host:peer-1",
          depth: 1,
          deviceId: "peer-1",
          label: "shared"
        }),
        entry({
          key: "host:peer-3",
          kind: "host",
          deviceId: "peer-3",
          label: "Work Mac",
          local: false,
          online: true,
          available: true,
          capabilities: { host: true, agent: true, ssh: true, push: false }
        }),
        entry({
          key: "ssh:peer-3:shared",
          kind: "ssh",
          sshAlias: "shared",
          parentKey: "host:peer-3",
          depth: 1,
          deviceId: "peer-3",
          label: "shared"
        })
      ];
      const root = await render(
        <HostsPage
          {...BASE}
          entries={sharedEntries}
          onSetupRemoteSshHost={async (deviceId, alias) => {
            setupCalls.push([deviceId, alias]);
            await new Promise<void>((resolve) => {
              finish = resolve;
            });
          }}
        />
      );
      expect(text(root).split("Setup needed").length - 1).toBe(2);
      await act(async () => {
        const rows = root.root.findAllByProps({
          "data-testid": "m1-hosts-ssh-row-shared"
        });
        expect(rows).toHaveLength(2);
        rows[0]!.props.onClick();
      });
      expect(text(root).split("Setup needed").length - 1).toBe(2);
      expect(root.root.findAllByProps({ "data-testid": "m1-hosts-ssh-steps-shared" })).toHaveLength(
        1
      );
      await act(async () => {
        await hostButton(root, "m1-hosts-ssh-setup-shared").props.onClick();
      });
      expect(setupCalls).toEqual([["peer-1", "shared"]]);
      const rowsPending = root.root.findAllByProps({
        "data-testid": "m1-hosts-ssh-row-shared"
      });
      expect(rowsPending.every((button) => button.props.disabled === true)).toBe(true);
      expect(hostButton(root, "m1-hosts-ssh-setup-shared").props.disabled).toBe(true);
      expect(text(root).split("Setting up…").length - 1).toBe(2);
      expect(text(root).split("Setup needed").length - 1).toBe(1);
      await act(async () => {
        finish?.();
        await Promise.resolve();
      });
      expect(text(root)).toContain("Ready");
      root.unmount();
    } finally {
      resetSshReadinessCache();
    }
  });

  test("renders form-factor icons for the local device, linked hosts, and SSH rows", async () => {
    const root = await render(<HostsPage {...BASE} entries={ENTRIES} />);

    const localBlock = root.root.find(
      (node) =>
        typeof node.props.className === "string" &&
        node.props.className.includes("bg-m1-signal-soft")
    );
    const localIcons = localBlock.findAll(
      (child) => typeof child.props["data-device-icon"] === "string"
    );
    expect(localIcons[0]?.props["data-device-icon"]).toBe("phone");

    expect(iconIn(root, "m1-hosts-device-peer-1")).toBe("laptop");
    expect(iconIn(root, "m1-hosts-ssh-gpu")).toBe("server");

    root.unmount();
  });
});
