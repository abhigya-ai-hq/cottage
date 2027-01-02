import { useState } from "react";
import type { Meta, StoryObj } from "@storybook/react";
import type { FeedbackPort } from "@/ports/feedback";
import { FeedbackSheet } from "./FeedbackSheet";

/** A port with a fixed answer. Nothing here reaches the network. */
function storyPort(respond: FeedbackPort["submit"]): FeedbackPort {
  return { submit: respond };
}

function Stage({
  port,
  initialKind
}: {
  port: FeedbackPort;
  initialKind?: "bug" | "feature" | "connector";
}) {
  const [open, setOpen] = useState(true);
  return (
    <div data-m1-app className="flex min-h-screen flex-col bg-m1-canvas text-m1-ink">
      <FeedbackSheet
        open={open}
        onOpenChange={setOpen}
        initialKind={initialKind}
        port={port}
        platform="web"
        appVersion="0.1.0"
      />
    </div>
  );
}

function buttonByText(label: string): HTMLButtonElement | undefined {
  return Array.from(document.querySelectorAll<HTMLButtonElement>("button")).find((node) =>
    (node.textContent ?? "").includes(label)
  );
}

function setControlValue(
  element: HTMLInputElement | HTMLTextAreaElement | null,
  value: string
): void {
  if (element === null) return;
  const proto =
    element instanceof HTMLTextAreaElement
      ? window.HTMLTextAreaElement.prototype
      : window.HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
  setter?.call(element, value);
  element.dispatchEvent(new Event("input", { bubbles: true }));
}

async function settle(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 20));
}

async function fillAndSend(): Promise<void> {
  await settle();
  setControlValue(
    document.querySelector<HTMLInputElement>('[data-testid="m1-feedback-title"]'),
    "Add calendar sync"
  );
  setControlValue(
    document.querySelector<HTMLTextAreaElement>('[data-testid="m1-feedback-details"]'),
    "Sync my threads and reminders to Google Calendar."
  );
  await settle();
  buttonByText("Send feedback")?.click();
  await settle();
}

const neverSettles: FeedbackPort["submit"] = () => new Promise(() => {});

const meta = {
  title: "M1/Feedback",
  parameters: {
    layout: "fullscreen"
  }
} satisfies Meta;

export default meta;
type Story = StoryObj<typeof meta>;

/** The default open sheet with Feature request selected. */
export const Default: Story = {
  name: "Feedback — feature request",
  render: () => <Stage port={storyPort(async () => ({ kind: "unavailable" }))} />
};

/** Opened from the Apps page: New app starts selected. */
export const ConnectorKind: Story = {
  name: "Feedback — new app",
  render: () => <Stage initialKind="connector" port={storyPort(async () => ({ kind: "ok" }))} />
};

/** A send that has not answered yet: the button stays disabled. */
export const Sending: Story = {
  name: "Feedback — sending",
  render: () => <Stage port={storyPort(neverSettles)} />,
  play: async () => {
    await fillAndSend();
  }
};

/** A send that failed on the network, leaving the draft in place. */
export const ErrorState: Story = {
  name: "Feedback — network error",
  render: () => <Stage port={storyPort(async () => ({ kind: "network" }))} />,
  play: async () => {
    await fillAndSend();
  }
};

/** A send that succeeded: the confirmation and Done button. */
export const Success: Story = {
  name: "Feedback — sent",
  render: () => <Stage port={storyPort(async () => ({ kind: "ok" }))} />,
  play: async () => {
    await fillAndSend();
  }
};
