import type { ReactElement, ReactNode } from "react";
import type { Meta, StoryObj } from "@storybook/react";
import { DeviceLinkNotice } from "./DeviceLinkNotice";

const LINKED = {
  deviceId: "hT7kR2mQ9xL4pN8vB3cF6wZ1sJ5dG0yA2eU7iO4rK9",
  label: "Chrome on macOS",
  signedAt: "2026-11-12T10:00:00.000Z"
} as const;

function surface(children: ReactNode, dark = false): ReactElement {
  return (
    <div className={dark ? "contents dark" : undefined}>
      <div data-m1-app className="min-h-[18rem] bg-m1-canvas">
        {children}
        <p className="mx-auto w-full max-w-[720px] px-4 pt-6 text-m1-sm text-m1-ink-3 md:px-6 m1-wide:px-0">
          The transcript continues below the notice.
        </p>
      </div>
    </div>
  );
}

const meta = {
  title: "M1/Device link",
  parameters: {
    layout: "fullscreen"
  }
} satisfies Meta;

export default meta;
type Story = StoryObj<typeof meta>;

/** The bar an already-signed-in device sees when a second device links. */
export const Linked: Story = {
  name: "New device notice",
  render: () =>
    surface(
      <DeviceLinkNotice
        newDevices={[LINKED]}
        unverifiedDeviceIds={[]}
        unverifiedCount={0}
        onReviewDevices={() => {}}
      />
    )
};

export const LinkedDark: Story = {
  name: "New device notice (dark)",
  render: () =>
    surface(
      <DeviceLinkNotice
        newDevices={[LINKED]}
        unverifiedDeviceIds={[]}
        unverifiedCount={0}
        onReviewDevices={() => {}}
      />,
      true
    )
};

/** Fails closed: a row that did not verify is never given the device's name. */
export const Unverified: Story = {
  name: "Device verification failed",
  render: () =>
    surface(
      <DeviceLinkNotice
        newDevices={[]}
        unverifiedDeviceIds={["tampered-device", "pK4nV8tY2rW6sD1xF9zC3bH7jM5qL0gA2eU4iO1sT6"]}
        unverifiedCount={2}
        onReviewDevices={() => {}}
      />
    )
};
