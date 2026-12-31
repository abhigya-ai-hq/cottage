import type { ReactElement, ReactNode } from "react";
import type { Meta, StoryObj } from "@storybook/react";
import { WorkspaceResetDialog } from "./WorkspaceResetDialog";
import { RESET_LEGACY_COPY } from "./workspaceResetCopy";

function surface(children: ReactNode, dark = false): ReactElement {
  return (
    <div className={dark ? "contents dark" : undefined}>
      <div data-m1-app className="min-h-[18rem] bg-m1-canvas">
        {children}
      </div>
    </div>
  );
}

const meta = {
  title: "M1/Workspace reset dialog",
  parameters: {
    layout: "fullscreen"
  }
} satisfies Meta;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {
  name: "Delete threads and reset",
  render: () =>
    surface(
      <WorkspaceResetDialog busy={false} error={null} onCancel={() => {}} onConfirm={() => {}} />
    )
};

export const Busy: Story = {
  name: "Resetting",
  render: () =>
    surface(
      <WorkspaceResetDialog busy={true} error={null} onCancel={() => {}} onConfirm={() => {}} />
    )
};

export const QuotaTomorrow: Story = {
  name: "Quota limit tomorrow",
  render: () =>
    surface(
      <WorkspaceResetDialog
        busy={false}
        error="You can reset only once every 24 hours. Try again tomorrow after 3:40 PM."
        onCancel={() => {}}
        onConfirm={() => {}}
      />
    )
};

export const QuotaLater: Story = {
  name: "Quota limit another date",
  render: () =>
    surface(
      <WorkspaceResetDialog
        busy={false}
        error="You can reset only once every 24 hours. Try again on 1 Jan after 3:40 PM."
        onCancel={() => {}}
        onConfirm={() => {}}
      />
    )
};

export const PostPreflightError: Story = {
  name: "Reset didn't finish",
  render: () =>
    surface(
      <WorkspaceResetDialog
        busy={false}
        error="Reset didn't finish. Try again."
        onCancel={() => {}}
        onConfirm={() => {}}
      />
    )
};

export const LegacyError: Story = {
  name: "Legacy reset unsupported",
  render: () =>
    surface(
      <WorkspaceResetDialog
        busy={false}
        error={RESET_LEGACY_COPY}
        onCancel={() => {}}
        onConfirm={() => {}}
      />
    )
};

export const DefaultDark: Story = {
  name: "Delete threads and reset (dark)",
  render: () =>
    surface(
      <WorkspaceResetDialog busy={false} error={null} onCancel={() => {}} onConfirm={() => {}} />,
      true
    )
};
