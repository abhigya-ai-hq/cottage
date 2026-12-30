import type { Meta, StoryObj } from "@storybook/react";
import { useEffect } from "react";
import type { ComponentProps, ReactNode } from "react";

import { AgentPermissionCard } from "../chat/AgentTrace";
import { spokenHighlight } from "../spoken/highlight";
import { M1VoicePhone } from "./M1VoicePhone";

/**
 * The phone's voice surface in its two views: the centred orb with the chat
 * hidden, and the docked paper deck that opens when the orb is dragged down.
 * Every frame is captured with reduced motion, so state stays readable as a
 * sentence, the orb's name and the controls before it is a movement.
 */

const meta = {
  title: "M1/Voice Phone",
  component: M1VoicePhone,
  parameters: { layout: "fullscreen" },
  args: {
    state: "listening",
    error: null,
    muted: false,
    level: null,
    onStop: () => {},
    onInterrupt: () => {},
    onToggleMute: () => {},
    initialOpen: false
  }
} satisfies Meta<typeof M1VoicePhone>;

export default meta;
type Story = StoryObj<typeof meta>;

/** The `data-m1-app` scope is what resolves the Quiet Instrument tokens. */
function Frame({ children }: { children: ReactNode }) {
  return (
    <div data-m1-app className="min-h-dvh bg-m1-canvas">
      {children}
    </div>
  );
}

function DeckFrame({ children }: { children: ReactNode }) {
  return (
    <Frame>
      <div className="flex min-h-dvh flex-col justify-end">{children}</div>
    </Frame>
  );
}

export const Listening: Story = {
  name: "Centre stage · Listening",
  args: { state: "listening", level: 0.62 },
  render: (args) => (
    <Frame>
      <M1VoicePhone {...args} />
    </Frame>
  )
};

export const Transcribing: Story = {
  name: "Centre stage · Transcribing",
  args: { state: "transcribing" },
  render: (args) => (
    <Frame>
      <M1VoicePhone {...args} />
    </Frame>
  )
};

export const Thinking: Story = {
  name: "Centre stage · Thinking",
  args: { state: "thinking" },
  render: (args) => (
    <Frame>
      <M1VoicePhone {...args} />
    </Frame>
  )
};

export const Speaking: Story = {
  name: "Centre stage · Speaking",
  args: { state: "speaking" },
  render: (args) => (
    <Frame>
      <M1VoicePhone {...args} />
    </Frame>
  )
};

const SPOKEN_REPLY = `The table is booked for **seven o'clock** on Friday.

- Ask for the quiet corner by the window.
- Bring the printed menu so we can note \`allergies\`.`;

function SpeakingReplyPhone(args: ComponentProps<typeof M1VoicePhone>) {
  useEffect(() => {
    spokenHighlight.begin("voice");
    spokenHighlight.setWord("voice", 6);
    return () => {
      spokenHighlight.end("voice");
    };
  }, []);
  return <M1VoicePhone {...args} />;
}

export const SpeakingReply: Story = {
  name: "Centre stage · Speaking with reply",
  args: { state: "speaking", speakingReply: SPOKEN_REPLY },
  render: (args) => (
    <Frame>
      <SpeakingReplyPhone {...args} />
    </Frame>
  )
};

export const Muted: Story = {
  name: "Centre stage · Muted",
  args: { state: "listening", muted: true },
  render: (args) => (
    <Frame>
      <M1VoicePhone {...args} />
    </Frame>
  )
};

function pendingPermission() {
  return (
    <AgentPermissionCard
      toolName="bash"
      summary="Run npm install in the project folder."
      secondsLeft={12}
      deviceTool={true}
      rememberable={true}
      countdownLive={false}
      onApprove={() => {}}
      onDeny={() => {}}
    />
  );
}

export const PermissionPending: Story = {
  name: "Centre stage · Permission needed",
  args: { state: "thinking", permission: pendingPermission() },
  render: (args) => (
    <Frame>
      <M1VoicePhone {...args} />
    </Frame>
  )
};

export const Stopped: Story = {
  name: "Centre stage · Stopped with error",
  args: {
    state: "off",
    error: "Voice mode can't recognise speech on this device right now."
  },
  render: (args) => (
    <Frame>
      <M1VoicePhone {...args} />
    </Frame>
  )
};

export const DeckListening: Story = {
  name: "Deck · Listening",
  args: { state: "listening", level: 0.62, initialOpen: true },
  render: (args) => (
    <DeckFrame>
      <M1VoicePhone {...args} />
    </DeckFrame>
  )
};

export const DeckSpeaking: Story = {
  name: "Deck · Speaking",
  args: { state: "speaking", initialOpen: true },
  render: (args) => (
    <DeckFrame>
      <M1VoicePhone {...args} />
    </DeckFrame>
  )
};

export const DeckThinking: Story = {
  name: "Deck · Thinking",
  args: { state: "thinking", initialOpen: true },
  render: (args) => (
    <DeckFrame>
      <M1VoicePhone {...args} />
    </DeckFrame>
  )
};

export const DeckPermissionPending: Story = {
  name: "Deck · Permission needed",
  args: {
    state: "thinking",
    initialOpen: true,
    permission: pendingPermission()
  },
  render: (args) => (
    <DeckFrame>
      <M1VoicePhone {...args} />
    </DeckFrame>
  )
};

export const DeckMuted: Story = {
  name: "Deck · Muted",
  args: { state: "listening", muted: true, initialOpen: true },
  render: (args) => (
    <DeckFrame>
      <M1VoicePhone {...args} />
    </DeckFrame>
  )
};
