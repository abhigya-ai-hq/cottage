import { createRef, type ReactElement } from "react";
import type { Meta, StoryObj } from "@storybook/react";
import { M1ChatHeader } from "./M1ChatHeader";
import { buildExecutionDevices } from "../remoteControl/deviceModel";
import { normalizeCapabilities } from "../control/protocol";

function frame(children: ReactElement): ReactElement {
  return <div className="min-h-[12rem] w-full bg-m1-canvas pt-6 text-m1-ink">{children}</div>;
}

const meta = {
  title: "M1/Chat header",
  parameters: {
    layout: "fullscreen"
  }
} satisfies Meta;

export default meta;
type Story = StoryObj<typeof meta>;

const base = {
  title: "Renewal terms",
  transcript: "",
  onOpenSidebar: () => {},
  onNewChat: () => {},
  busy: false,
  compact: false,
  showNewChat: false,
  sidebarTriggerRef: createRef<HTMLButtonElement>(),
  filesAvailable: true,
  onOpenFiles: () => {}
};

/** A project folder under the title: the path is the working directory. */
export const WithLocation: Story = {
  name: "With location",
  render: () =>
    frame(
      <M1ChatHeader
        {...base}
        location="/Users/reader/Projects/pilot-renewal"
        onOpenLocation={() => {}}
      />
    )
};

/** A remote chat names its host in the header pill instead of the title line. */
export const RemoteHost: Story = {
  name: "Remote host",
  render: () =>
    frame(<M1ChatHeader {...base} remote="studio" onOpenRules={() => {}} filesAvailable={false} />)
};

/** An app-managed workspace is just a folder icon. */
export const AppFolder: Story = {
  name: "App folder",
  render: () =>
    frame(<M1ChatHeader {...base} location="Cottage app folder" onOpenLocation={() => {}} />)
};

const deviceEntries = buildExecutionDevices({
  localDeviceId: "local",
  isWeb: false,
  devices: [
    { deviceId: "local", label: "Laptop" },
    { deviceId: "desktop", label: "Studio Mac" }
  ],
  presence: {
    online: [
      { deviceId: "desktop", capabilities: normalizeCapabilities({ host: true, agent: true }) }
    ]
  }
});

const executionDevice = {
  entries: deviceEntries,
  currentTarget: { kind: "local" as const },
  onSelect: () => {}
};

/** The execution-device pill lives with the right-hand header controls. */
export const WithExecutionDevice: Story = {
  name: "With execution device",
  render: () =>
    frame(
      <M1ChatHeader
        {...base}
        branchesAvailable
        onOpenBranches={() => {}}
        showNewChat
        executionDevice={executionDevice}
      />
    )
};

/** Compact phone header with the device pill and New chat. */
export const ExecutionDeviceCompact: Story = {
  name: "Execution device — compact",
  render: () =>
    frame(
      <div className="mx-auto w-full max-w-[390px]">
        <M1ChatHeader
          {...base}
          title="Hello"
          compact
          filesAvailable={false}
          showNewChat
          executionDevice={executionDevice}
        />
      </div>
    )
};

const offlineDeviceEntries = buildExecutionDevices({
  localDeviceId: "local",
  isWeb: false,
  devices: [
    { deviceId: "local", label: "Laptop" },
    { deviceId: "desktop", label: "Studio Mac" }
  ],
  presence: { online: [] }
});

/** Offline rows show a compact status; the full recovery hint stays in the tooltip. */
export const ExecutionDeviceOffline: Story = {
  name: "Execution device — offline",
  render: () => (
    <div className="min-h-[24rem] w-full bg-m1-canvas pt-6 text-m1-ink">
      <M1ChatHeader
        {...base}
        executionDevice={{
          entries: offlineDeviceEntries,
          currentTarget: { kind: "local" },
          onSelect: () => {},
          defaultOpen: true
        }}
      />
    </div>
  )
};

/** A remote target carries the signal tint so the reader sees the chat runs elsewhere. */
export const ExecutionDeviceRemote: Story = {
  name: "Execution device — remote",
  render: () =>
    frame(
      <M1ChatHeader
        {...base}
        branchesAvailable
        onOpenBranches={() => {}}
        executionDevice={{
          ...executionDevice,
          currentTarget: { kind: "host", deviceId: "desktop" }
        }}
      />
    )
};
