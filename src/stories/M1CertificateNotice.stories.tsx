import type { Meta, StoryObj } from "@storybook/react";
import { DeviceCertificateNotice } from "@/m1/DeviceCertificateNotice";
import type { DeviceCertificateNoticeCopy } from "@/m1/deviceCertificateCopy";

const OWNER_MISMATCH: DeviceCertificateNoticeCopy = {
  title: "This device isn't linked",
  body: "Link this device again from a device you still control. Local chats stay readable here.",
  action: "relink",
  actionLabel: "Link again"
};

const DEVICE_LIMIT: DeviceCertificateNoticeCopy = {
  title: "This account has reached its device limit",
  body: "Remove a device you no longer use, then retry. This device can be used again after that.",
  action: "manage-devices",
  actionLabel: "Manage devices",
  secondaryAction: "retry",
  secondaryActionLabel: "Retry"
};

const meta = {
  title: "M1/Certificate notice",
  parameters: {
    layout: "fullscreen"
  }
} satisfies Meta;

export default meta;
type Story = StoryObj<typeof meta>;

/**
 * The notice is the top strip of the app shell, above both the rail and the
 * chat. The fixture column is decorative only: it shows that the strip spans
 * the whole window rather than starting inside the chat column.
 */
function Frame({ copy }: { readonly copy: DeviceCertificateNoticeCopy }) {
  return (
    <div className="flex h-dvh w-full flex-col overflow-hidden bg-m1-canvas text-m1-ink">
      <DeviceCertificateNotice copy={copy} onAction={() => {}} onDismiss={() => {}} />
      <div className="flex min-h-0 flex-1">
        <div className="hidden w-[280px] shrink-0 border-r border-m1-line bg-m1-rail md:block">
          <div className="flex h-14 items-center pl-8">
            <span className="font-m1 text-m1-sm font-semibold text-m1-ink">Cottage</span>
          </div>
        </div>
        <div className="flex min-w-0 flex-1 flex-col">
          <div className="flex min-h-14 items-center border-b border-m1-line px-4">
            <span className="font-m1 text-m1-sm font-semibold">Planning a quiet week</span>
          </div>
          <div className="flex-1" />
        </div>
      </div>
    </div>
  );
}

export const OwnerMismatch: Story = {
  name: "Owner mismatch",
  render: () => <Frame copy={OWNER_MISMATCH} />
};

export const DeviceLimit: Story = {
  name: "Device limit",
  render: () => <Frame copy={DEVICE_LIMIT} />
};
