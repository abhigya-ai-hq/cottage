import type { Meta, StoryObj } from "@storybook/react";
import { EXTERNAL_LINK_COPY } from "@/utils/externalLink";
import { ExternalLinkDialog } from "./ExternalLinkPrompt";

/**
 * The one surface that stands between a reply and the open web. The host is the
 * line that decides, so it is the line that is set in ink; the address beneath
 * it is the whole string the browser will dial.
 *
 * The dialog is portalled, so `data-m1-portal` on the sheet is what resolves
 * the tokens; the `data-m1-app` wrapper is only the desk the scrim falls on.
 */
const meta = {
  title: "M1/External link",
  component: ExternalLinkDialog,
  parameters: { layout: "fullscreen" }
} satisfies Meta<typeof ExternalLinkDialog>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Confirmation: Story = {
  args: {
    url: "https://cottage.ai@evil.test/guide?q=1",
    onOpenChange: () => {},
    onConfirm: () => {}
  },
  render: (args) => (
    <div data-m1-app className="relative min-h-dvh w-full bg-m1-canvas text-m1-ink">
      <ExternalLinkDialog {...args} />
    </div>
  )
};

export const NoHostToName: Story = {
  name: "No host to name",
  args: {
    url: "mailto:support@cottage.ai",
    onOpenChange: () => {},
    onConfirm: () => {}
  },
  render: (args) => (
    <div data-m1-app className="relative min-h-dvh w-full bg-m1-canvas text-m1-ink">
      <ExternalLinkDialog {...args} />
    </div>
  )
};

export const BlockedByBrowser: Story = {
  name: "Blocked by browser",
  args: {
    url: "https://cottage.ai@evil.test/guide?q=1",
    status: EXTERNAL_LINK_COPY.blocked,
    onOpenChange: () => {},
    onConfirm: () => {}
  },
  render: (args) => (
    <div data-m1-app className="relative min-h-dvh w-full bg-m1-canvas text-m1-ink">
      <ExternalLinkDialog {...args} />
    </div>
  )
};
