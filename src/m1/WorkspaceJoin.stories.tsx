import type { ReactElement, ReactNode } from "react";
import type { Meta, StoryObj } from "@storybook/react";
import { WorkspaceJoin } from "./WorkspaceJoin";
import { WorkspaceResetBanner } from "./WorkspaceResetBanner";
import { WorkspaceResetDialog } from "./WorkspaceResetDialog";

const NOW = Date.parse("2026-12-31T12:00:00.000Z");

const DEVICES = [
  { label: "Chrome on macOS", lastSeenAt: "2026-12-31T10:00:00.000Z" },
  { label: "Safari on iPhone", lastSeenAt: "2026-12-10T12:00:00.000Z" }
];

function surface(children: ReactNode, dark = false): ReactElement {
  return (
    <div className={dark ? "contents dark" : undefined}>
      <div data-m1-app className="min-h-[18rem] bg-m1-canvas">
        <div className="mx-auto flex w-full max-w-2xl flex-col justify-center px-4 py-6">
          {children}
        </div>
      </div>
    </div>
  );
}

function join(overrides: Partial<Parameters<typeof WorkspaceJoin>[0]> = {}): ReactElement {
  return (
    <WorkspaceJoin
      email="you@example.com"
      devices={DEVICES}
      busy={false}
      onLink={() => {}}
      onRestored={() => {}}
      onReset={() => {}}
      nowMs={NOW}
      {...overrides}
    />
  );
}

const meta = {
  title: "M1/Workspace join",
  parameters: {
    layout: "fullscreen"
  }
} satisfies Meta;

export default meta;
type Story = StoryObj<typeof meta>;

export const Join: Story = {
  name: "Join with device roster",
  render: () => surface(join())
};

export const JoinRecoveryOpen: Story = {
  name: "Join with recovery key open",
  render: () => surface(join({ initialRecoveryOpen: true }))
};

export const JoinManyDevices: Story = {
  name: "Join with many devices",
  render: () =>
    surface(
      join({
        devices: [
          { label: "Chrome on macOS", lastSeenAt: "2026-12-31T11:58:00.000Z" },
          { label: "Safari on iPhone", lastSeenAt: "2026-12-31T09:00:00.000Z" },
          { label: "Firefox on Linux", lastSeenAt: "2026-12-29T12:00:00.000Z" },
          { label: "Edge on Windows", lastSeenAt: "2026-12-17T12:00:00.000Z" },
          { label: "Cottage on iPad", lastSeenAt: "2026-10-31T12:00:00.000Z" },
          { label: "Cottage on Android", lastSeenAt: "2025-12-31T12:00:00.000Z" }
        ]
      })
    )
};

export const JoinLongLabel: Story = {
  name: "Join with long label and invalid timestamp",
  render: () =>
    surface(
      join({
        devices: [
          {
            label:
              "A very long generic device description that should wrap without pushing the timestamp out of the row",
            lastSeenAt: "2026-12-31T11:30:00.000Z"
          },
          { label: "Safari on iPhone", lastSeenAt: "not-a-date" }
        ]
      })
    )
};

export const JoinNoDevices: Story = {
  name: "Join with no devices",
  render: () => surface(join({ devices: [] }))
};

export const JoinDark: Story = {
  name: "Join dark",
  render: () => surface(join({ initialRecoveryOpen: true }), true)
};

export const ResetBanner: Story = {
  name: "Workspace reset banner",
  render: () =>
    surface(
      <div className="overflow-hidden rounded-m1-xl border border-m1-line bg-m1-canvas">
        <WorkspaceResetBanner onSignOutAndClear={() => {}} />
        <div className="px-4 py-4 text-m1-sm text-m1-ink-2">Local history remains readable.</div>
      </div>
    )
};

export const ResetBannerDark: Story = {
  name: "Workspace reset banner dark",
  render: () =>
    surface(
      <div className="overflow-hidden rounded-m1-xl border border-m1-line bg-m1-canvas">
        <WorkspaceResetBanner onSignOutAndClear={() => {}} />
        <div className="px-4 py-4 text-m1-sm text-m1-ink-2">Local history remains readable.</div>
      </div>,
      true
    )
};

export const JoinResetDialog: Story = {
  name: "Join with reset dialog open",
  render: () =>
    surface(
      <>
        {join()}
        <WorkspaceResetDialog busy={false} error={null} onCancel={() => {}} onConfirm={() => {}} />
      </>
    )
};

export const JoinResetDialogDark: Story = {
  name: "Join with reset dialog open dark",
  render: () =>
    surface(
      <>
        {join()}
        <WorkspaceResetDialog
          busy={false}
          error="Reset didn't finish. Try again."
          onCancel={() => {}}
          onConfirm={() => {}}
        />
      </>,
      true
    )
};
