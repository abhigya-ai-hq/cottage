import type { Meta, StoryObj } from "@storybook/react";
import type { ReactNode } from "react";

import { M1VoiceMode } from "./M1VoiceMode";

/**
 * The orb in each state it can be in.
 *
 * The orb ships above the composer, in the composer's own column; these frames
 * put it in that column at the bottom of the canvas, which is where it sits
 * while the conversation stays readable above it. `M1/Chat` → "Voice mode over
 * the chat" is the same surface in its real place, over a stored conversation.
 *
 * The frames are captured with reduced motion, so they are also the proof that
 * the mode stays readable with the rings held still: every state is a sentence
 * and a button name before it is a movement. `Level` is the one frame with a
 * measured input level, and `Listening` is the same state without one — the
 * difference between them is exactly the difference between a measurement and
 * an invented waveform. `Muted` is the listening state with its microphone off,
 * which is a mode that is on and is not listening.
 */

const meta = {
  title: "M1/Voice",
  component: M1VoiceMode,
  parameters: { layout: "fullscreen" },
  args: {
    state: "listening",
    error: null,
    level: null,
    muted: false,
    onStop: () => {},
    onInterrupt: () => {}
  }
} satisfies Meta<typeof M1VoiceMode>;

export default meta;
type Story = StoryObj<typeof meta>;

/**
 * The composer's column, with the orb where the sheet's stack begins. The
 * `data-m1-app` attribute is what carries the Paper Desk token scope; the
 * surface itself never leaves this column.
 */
function Frame({ children }: { children: ReactNode }) {
  return (
    <div data-m1-app className="flex min-h-dvh flex-col bg-m1-canvas">
      <div className="flex min-h-0 flex-1 flex-col justify-end">
        <div className="mx-auto flex w-full max-w-[816px] flex-col gap-2 px-4 pb-[calc(var(--m1-safe-b)+16px)] md:px-6 md:pb-[calc(var(--m1-safe-b)+24px)]">
          {children}
        </div>
      </div>
    </div>
  );
}

export const Listening: Story = {
  name: "Listening",
  args: { state: "listening", error: null, level: null, muted: false },
  render: (args) => (
    <Frame>
      <M1VoiceMode {...args} />
    </Frame>
  )
};

export const Level: Story = {
  name: "Listening with a measured level",
  args: { state: "listening", error: null, level: 0.62, muted: false },
  render: (args) => (
    <Frame>
      <M1VoiceMode {...args} />
    </Frame>
  )
};

export const Muted: Story = {
  name: "Muted",
  args: { state: "listening", error: null, level: null, muted: true },
  render: (args) => (
    <Frame>
      <M1VoiceMode {...args} />
    </Frame>
  )
};

export const Transcribing: Story = {
  name: "Transcribing",
  args: { state: "transcribing", error: null, level: null, muted: false },
  render: (args) => (
    <Frame>
      <M1VoiceMode {...args} />
    </Frame>
  )
};

export const Thinking: Story = {
  name: "Thinking",
  args: { state: "thinking", error: null, level: null, muted: false },
  render: (args) => (
    <Frame>
      <M1VoiceMode {...args} />
    </Frame>
  )
};

export const Speaking: Story = {
  name: "Speaking",
  args: { state: "speaking", error: null, level: null, muted: false },
  render: (args) => (
    <Frame>
      <M1VoiceMode {...args} />
    </Frame>
  )
};

export const PermissionPending: Story = {
  name: "Permission needed",
  args: {
    state: "thinking",
    error: null,
    level: null,
    muted: false,
    permissionPending: true
  },
  render: (args) => (
    <Frame>
      <M1VoiceMode {...args} />
    </Frame>
  )
};

export const Error: Story = {
  name: "Could not start",
  args: {
    state: "off",
    error: "Voice mode needs the on-device voice, and this device doesn't have it.",
    level: null,
    muted: false
  },
  render: (args) => (
    <Frame>
      <M1VoiceMode {...args} />
    </Frame>
  )
};
