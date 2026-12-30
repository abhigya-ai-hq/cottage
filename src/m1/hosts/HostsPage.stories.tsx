import type { Meta, StoryObj } from "@storybook/react";
import { useEffect, type ReactNode } from "react";
import type { RemoteHostInfo } from "../agentRemote";
import type { ExecutionDeviceEntry } from "../remoteControl/deviceModel";
import { registerAddDeviceOpener } from "../link/addDeviceEntry";
import { HostsPage } from "./HostsPage";

/**
 * Demonstrates the link control as it appears with the composition root
 * mounted. The opener itself is a no-op outside the app shell.
 */
function WithLinkOpener({ children }: { children: ReactNode }) {
  useEffect(() => registerAddDeviceOpener(() => {}), []);
  return <>{children}</>;
}

const LOCAL_ID = "xoT06XHD-mB0vJxL4kts";

const EMPTY_ENTRIES: readonly ExecutionDeviceEntry[] = [
  {
    key: "local",
    persistedId: null,
    target: { kind: "local" },
    deviceId: LOCAL_ID,
    label: "This device",
    kind: "local",
    depth: 0,
    local: true,
    chatOnly: false,
    online: true,
    capabilities: { host: false, agent: false, ssh: false, push: false },
    available: true,
    disabledReason: null
  }
];

const LINKED_ENTRIES: readonly ExecutionDeviceEntry[] = [
  ...EMPTY_ENTRIES,
  {
    key: "ssh:local:build",
    persistedId: `ssh:${LOCAL_ID}:build`,
    target: { kind: "ssh", desktopDeviceId: LOCAL_ID, sshAlias: "build" },
    deviceId: LOCAL_ID,
    label: "build",
    kind: "ssh",
    sshAlias: "build",
    parentKey: "local",
    depth: 1,
    local: false,
    chatOnly: false,
    online: true,
    capabilities: { host: false, agent: false, ssh: false, push: false },
    available: true,
    disabledReason: null
  },
  {
    key: "host:studio-mac",
    persistedId: "studio-mac",
    target: { kind: "host", deviceId: "studio-mac" },
    deviceId: "studio-mac",
    label: "Studio Mac",
    kind: "host",
    depth: 0,
    local: false,
    chatOnly: false,
    online: true,
    capabilities: { host: true, agent: true, ssh: true, push: false },
    available: true,
    disabledReason: null
  },
  {
    key: "ssh:studio-mac:gpu-1",
    persistedId: "ssh:studio-mac:gpu-1",
    target: { kind: "ssh", desktopDeviceId: "studio-mac", sshAlias: "gpu-1" },
    deviceId: "studio-mac",
    label: "gpu-1",
    kind: "ssh",
    sshAlias: "gpu-1",
    parentKey: "host:studio-mac",
    depth: 1,
    local: false,
    chatOnly: false,
    online: true,
    capabilities: { host: true, agent: true, ssh: true, push: false },
    available: true,
    disabledReason: null
  },
  {
    key: "host:work-phone",
    persistedId: "work-phone",
    target: { kind: "host", deviceId: "work-phone" },
    deviceId: "work-phone",
    label: "Work phone",
    kind: "host",
    depth: 0,
    local: false,
    chatOnly: false,
    online: false,
    capabilities: { host: true, agent: false, ssh: false, push: true },
    available: false,
    disabledReason: "Connect this device and keep Cottage open to use it."
  }
];

const REMOTE_HOSTS: readonly RemoteHostInfo[] = [
  { alias: "build", user: "ci", hostname: "build.internal", port: 22 },
  { alias: "gpu-1", user: "dev", hostname: "gpu-1.local", port: 2222 }
];

const meta = {
  title: "M1/Devices",
  component: HostsPage,
  args: {
    onBack: () => {},
    showBack: false,
    entries: EMPTY_ENTRIES,
    localDeviceId: LOCAL_ID,
    currentLabel: "Cottage on macOS",
    listRemoteHosts: async (): Promise<readonly RemoteHostInfo[]> => [],
    onRefresh: async (): Promise<void> => {}
  },
  render: (args) => (
    <WithLinkOpener>
      <div className="flex h-[720px] w-full bg-m1-canvas">
        <HostsPage {...args} />
      </div>
    </WithLinkOpener>
  )
} satisfies Meta<typeof HostsPage>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Empty: Story = {};

export const LinkedDevicesAndSshHosts: Story = {
  args: {
    entries: LINKED_ENTRIES,
    listRemoteHosts: async () => REMOTE_HOSTS
  }
};

export const PhoneBackControl: Story = {
  args: {
    showBack: true,
    entries: LINKED_ENTRIES,
    currentLabel: "Cottage on Android",
    listRemoteHosts: async () => REMOTE_HOSTS
  }
};

/** Phone view: no native helper, so no local SSH host rows or local add action. */
const PHONE_ENTRIES = LINKED_ENTRIES.filter(
  (entry) => !(entry.kind === "ssh" && entry.parentKey === "local")
);

export const PhoneSshActions: Story = {
  args: {
    showBack: true,
    entries: PHONE_ENTRIES,
    currentLabel: "Cottage on Android",
    listRemoteHosts: undefined,
    onAddRemoteSshHost: async (_deviceId, input) => ({
      alias: input.alias,
      hostname: input.hostname,
      user: input.user,
      port: input.port
    }),
    onSetupRemoteSshHost: async () => {}
  }
};

/** Phone view with a Setup-needed host expanded to show what setup does. */
export const SetupStepsOpen: Story = {
  args: {
    showBack: true,
    entries: PHONE_ENTRIES,
    currentLabel: "Cottage on Android",
    listRemoteHosts: undefined,
    onAddRemoteSshHost: async (_deviceId, input) => ({
      alias: input.alias,
      hostname: input.hostname,
      user: input.user,
      port: input.port
    }),
    onSetupRemoteSshHost: async () => {}
  },
  play: async ({ canvasElement }) => {
    await new Promise((resolve) => setTimeout(resolve, 0));
    canvasElement
      .querySelector<HTMLButtonElement>('[data-testid="m1-hosts-ssh-row-gpu-1"]')
      ?.click();
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
};
