import type { ReactElement } from "react";
import type { Meta, StoryObj } from "@storybook/react";
import { EMPTY_REMOTE_CONTROLLER_STATE, type RemoteControllerState } from "./controllerModel";
import {
  RemoteRunNotice,
  RemoteRunSkeleton,
  RemoteRunStatusLine,
  remoteRunHeaderState
} from "./RemoteRunStatus";

function surface(controller: RemoteControllerState, dark = false): ReactElement {
  return (
    <div className={dark ? "contents dark" : undefined}>
      <div data-m1-app className="min-h-[14rem] bg-m1-canvas p-4">
        <div className="mx-auto flex w-full max-w-[644px] flex-col gap-4">
          <div className="flex flex-col items-center gap-1">
            <p className="text-m1-body font-medium text-m1-ink">Pilot renewal terms</p>
            <RemoteRunStatusLine
              state={remoteRunHeaderState(controller, "Studio Mac", "Pilot renewal")}
            />
          </div>
          <div className="flex flex-col gap-3">
            {controller.loading ? <RemoteRunSkeleton /> : null}
            <RemoteRunNotice controller={controller} onRetry={() => {}} />
          </div>
        </div>
      </div>
    </div>
  );
}

function state(overrides: Partial<RemoteControllerState>): RemoteControllerState {
  return {
    ...EMPTY_REMOTE_CONTROLLER_STATE,
    hostDeviceId: "desktop-device",
    conversationId: "conversation-agent",
    online: true,
    snapshotLoaded: true,
    ...overrides
  };
}

const meta = {
  title: "M1/Remote control",
  parameters: {
    layout: "fullscreen"
  }
} satisfies Meta;

export default meta;
type Story = StoryObj<typeof meta>;

export const Running: Story = {
  render: () => surface(state({ status: "running" }))
};

export const RunningDark: Story = {
  name: "Running (dark)",
  render: () => surface(state({ status: "running" }), true)
};

export const PendingApproval: Story = {
  name: "Pending approval",
  render: () => surface(state({ status: "needs_approval" }))
};

export const Offline: Story = {
  name: "Host offline",
  render: () =>
    surface(
      state({
        online: false,
        snapshotLoaded: false,
        offlineReason: "Offline. Open Cottage on this device to run turns here."
      })
    )
};

export const Loading: Story = {
  render: () =>
    surface(
      state({
        loading: true,
        snapshotLoaded: false,
        status: null
      })
    )
};

export const Truncated: Story = {
  render: () => surface(state({ status: "idle", truncated: true }))
};

export const Failed: Story = {
  render: () =>
    surface(
      state({
        status: "failed",
        lastFailure: { code: "provider_error", message: "The host could not reach the model." }
      })
    )
};

export const Stopped: Story = {
  render: () => surface(state({ status: "stopped" }))
};
