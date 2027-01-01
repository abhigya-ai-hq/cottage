import type { ReactElement, ReactNode } from "react";
import type { Meta, StoryObj } from "@storybook/react";
import { WorkspaceGate } from "./WorkspaceGate";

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

const meta = {
  title: "M1/Workspace gate",
  parameters: {
    layout: "fullscreen"
  }
} satisfies Meta;

export default meta;
type Story = StoryObj<typeof meta>;

export const Checking: Story = {
  name: "Checking workspace",
  render: () =>
    surface(
      <WorkspaceGate
        view={{ status: "checking" }}
        onRetryCheck={() => {}}
        onTryAgain={() => {}}
        onDelete={() => {}}
      />
    )
};

export const CheckError: Story = {
  name: "Couldn't open your workspace",
  render: () =>
    surface(
      <WorkspaceGate
        view={{ status: "check-error" }}
        onRetryCheck={() => {}}
        onTryAgain={() => {}}
        onDelete={() => {}}
      />
    )
};

export const SetupIncompleteLocal: Story = {
  name: "Your setup didn't finish (local pending)",
  render: () =>
    surface(
      <WorkspaceGate
        view={{ status: "setup-incomplete", hasLocalPending: true }}
        onRetryCheck={() => {}}
        onTryAgain={() => {}}
        onDelete={() => {}}
      />
    )
};

export const SetupIncompleteRemote: Story = {
  name: "Setup for this account didn't finish",
  render: () =>
    surface(
      <WorkspaceGate
        view={{ status: "setup-incomplete", hasLocalPending: false }}
        onRetryCheck={() => {}}
        onTryAgain={() => {}}
        onDelete={() => {}}
      />
    )
};

export const Resetting: Story = {
  name: "Your workspace is resetting",
  render: () =>
    surface(
      <WorkspaceGate
        view={{ status: "resetting", retryable: true }}
        onRetryCheck={() => {}}
        onTryAgain={() => {}}
        onDelete={() => {}}
      />
    )
};

export const ResettingInProgress: Story = {
  name: "Reset is still in progress",
  render: () =>
    surface(
      <WorkspaceGate
        view={{ status: "resetting", retryable: false }}
        onRetryCheck={() => {}}
        onTryAgain={() => {}}
        onDelete={() => {}}
      />
    )
};

export const CheckErrorExpired: Story = {
  name: "Your session expired",
  render: () =>
    surface(
      <WorkspaceGate
        view={{ status: "check-error", expired: true }}
        onRetryCheck={() => {}}
        onTryAgain={() => {}}
        onDelete={() => {}}
      />
    )
};

export const CheckErrorDark: Story = {
  name: "Couldn't open your workspace (dark)",
  render: () =>
    surface(
      <WorkspaceGate
        view={{ status: "check-error" }}
        onRetryCheck={() => {}}
        onTryAgain={() => {}}
        onDelete={() => {}}
      />,
      true
    )
};

export const ResetCreateFailed: Story = {
  name: "Reset succeeded but create failed",
  render: () =>
    surface(
      <WorkspaceGate
        view={{ status: "reset-create-failed" }}
        onRetryCheck={() => {}}
        onTryAgain={() => {}}
        onDelete={() => {}}
      />
    )
};
