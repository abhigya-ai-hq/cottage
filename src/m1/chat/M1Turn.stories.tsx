import { useEffect, useRef } from "react";
import type { Meta, StoryObj } from "@storybook/react";
import { M1_DOCUMENT_CLOSE_MARKER, documentOpenMarker } from "../attachments";
import { spokenHighlight } from "../spoken/highlight";
import { M1AssistantMessage, M1AssistantStreaming, M1UserMessage } from "./M1Turn";

/**
 * A sent prompt that carried a document. The block is folded, and its one line
 * is a disclosure: the target a thumb has to find is the 20px header, so this
 * story exists for the geometry check that measures it rather than for the
 * reference set.
 */
const meta = {
  title: "M1/Turn",
  component: M1UserMessage,
  parameters: { layout: "fullscreen" }
} satisfies Meta<typeof M1UserMessage>;

export default meta;
type Story = StoryObj<typeof meta>;

const DOCUMENT = `${documentOpenMarker("board-pack.md")}
Quarterly numbers and the plan for the next one.
${M1_DOCUMENT_CLOSE_MARKER}`;

export const UserDocument: Story = {
  name: "Prompt with a sent document",
  args: {
    text: `Summarise the board pack and list what needs a decision\n\n${DOCUMENT}`,
    writeText: async () => {}
  },
  render: (args) => (
    <div data-m1-app className="flex min-h-dvh w-full flex-col bg-m1-canvas text-m1-ink">
      <div className="mx-auto flex w-full max-w-[720px] flex-col px-4 py-6">
        <div className="max-w-[640px]">
          <M1UserMessage {...args} />
          <M1AssistantMessage text="The plan adds two hires and keeps the current runway." />
        </div>
      </div>
    </div>
  )
};

/**
 * The phone state the reveal exists for: the prompt's row is open, the reply's
 * row is closed. A touch tap is the only way to reach this state, so the story
 * dispatches the same pointer pair the hook listens for.
 */
function RevealedTurns() {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const turn = ref.current?.querySelector('[data-m1-turn="user"]');
    if (turn === null || turn === undefined) return;
    for (const type of ["pointerdown", "pointerup"]) {
      turn.dispatchEvent(
        new PointerEvent(type, {
          bubbles: true,
          pointerType: "touch",
          pointerId: 1,
          clientX: 0,
          clientY: 0
        })
      );
    }
  }, []);
  return (
    <div ref={ref}>
      <M1UserMessage
        text="Give me a subject line for the chase email instead."
        writeText={async () => {}}
      />
      <M1AssistantMessage text="Chasing invoice INV-2481 — second reminder" />
    </div>
  );
}

export const ActionsRevealed: Story = {
  name: "Tap-revealed prompt row",
  args: { text: "Give me a subject line for the chase email instead." },
  render: () => (
    <div data-m1-app className="flex min-h-dvh w-full flex-col bg-m1-canvas text-m1-ink">
      <div className="mx-auto flex w-full max-w-[720px] flex-col gap-8 px-4 py-6">
        <RevealedTurns />
      </div>
    </div>
  )
};

/**
 * A reply that used tools. The trace sits in the reading column above the
 * text, 8px away, and shares the text's left edge, which is the turn's own edge.
 */
export const ReplyWithToolTrace: Story = {
  name: "Reply with a tool trace",
  args: { text: "The board pack is in the folder and the budget sheet still needs a second look." },
  render: () => (
    <div data-m1-app className="flex min-h-dvh w-full flex-col bg-m1-canvas text-m1-ink">
      <div className="mx-auto flex w-full max-w-[720px] flex-col px-4 py-6">
        <div className="max-w-[640px]">
          <M1AssistantMessage
            text="The board pack is in the folder and the budget sheet still needs a second look."
            steps={[
              {
                id: "step-1",
                name: "bash",
                status: "completed",
                input: { command: "ls board-pack" },
                output: "board-pack.md\nbudget.csv",
                startedAt: "2026-12-07T09:14:02.000Z"
              },
              {
                id: "step-2",
                name: "read",
                status: "completed",
                input: { path: "board-pack.md" },
                output: "# Board pack",
                startedAt: "2026-12-07T09:14:03.000Z"
              }
            ]}
          />
        </div>
      </div>
    </div>
  )
};

/**
 * A reply that reasoned twice: once before it read the board pack, once after,
 * before it answered. Each stretch is its own collapsed line, and the tool
 * trace it ran between stays between them.
 */
export const ReplyWithThinking: Story = {
  name: "Reply with thinking",
  args: { text: "The board pack is in the folder and the budget sheet still needs a second look." },
  render: () => (
    <div data-m1-app className="flex min-h-dvh w-full flex-col bg-m1-canvas text-m1-ink">
      <div className="mx-auto flex w-full max-w-[720px] flex-col px-4 py-6">
        <div className="max-w-[640px]">
          <M1AssistantMessage
            text="The board pack is in the folder and the budget sheet still needs a second look."
            thinking={[
              {
                text: "They want the board pack summarised. Find the file first.",
                startedAt: "2026-12-07T09:14:00.000Z",
                endedAt: "2026-12-07T09:14:02.000Z"
              },
              {
                text: "The budget sheet has one column the pack does not agree with. Say so rather than smoothing it over.",
                startedAt: "2026-12-07T09:14:04.000Z",
                endedAt: "2026-12-07T09:14:11.000Z"
              }
            ]}
            steps={[
              {
                id: "step-1",
                name: "read",
                status: "completed",
                input: { path: "board-pack.md" },
                output: "# Board pack",
                startedAt: "2026-12-07T09:14:03.000Z"
              }
            ]}
          />
        </div>
      </div>
    </div>
  )
};

/**
 * The same reply with the first stretch open. The text sits in a quiet well
 * that is part of the turn, not a panel: the ruling and the tint are the same
 * as a tool's detail.
 */
function RevealedThinking() {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    ref.current?.querySelector<HTMLButtonElement>('[data-testid="m1-thinking-toggle"]')?.click();
  }, []);
  return (
    <div ref={ref}>
      <M1AssistantMessage
        text="The board pack is in the folder and the budget sheet still needs a second look."
        thinking={[
          {
            text: "They want the board pack summarised. Find the file first.",
            startedAt: "2026-12-07T09:14:00.000Z",
            endedAt: "2026-12-07T09:14:02.000Z"
          },
          {
            text: "The budget sheet has one column the pack does not agree with. Say so rather than smoothing it over.",
            startedAt: "2026-12-07T09:14:04.000Z",
            endedAt: "2026-12-07T09:14:11.000Z"
          }
        ]}
      />
    </div>
  );
}

export const ExpandedThinking: Story = {
  name: "Reply with thinking, first stretch open",
  args: { text: "" },
  render: () => (
    <div data-m1-app className="flex min-h-dvh w-full flex-col bg-m1-canvas text-m1-ink">
      <div className="mx-auto flex w-full max-w-[720px] flex-col px-4 py-6">
        <div className="max-w-[640px]">
          <RevealedThinking />
        </div>
      </div>
    </div>
  )
};

const SPOKEN_ANSWER = `## Friday dinner

The table is booked for **seven o'clock** on Friday. Ask for the quiet corner by the window, and bring the printed menu so we can note \`allergies\`.

- Arrive ten minutes early.
- The booking is under the family name.`;

const STREAMING_ANSWER = `The table is booked for **seven o'clock** on Friday.

Ask for the quiet corner by the window, and bring the printed menu so we can note \`allergies\`.`;

function StoredReplyPreview() {
  useEffect(() => {
    spokenHighlight.begin("voice");
    spokenHighlight.setWord("voice", 8);
    return () => {
      spokenHighlight.end("voice");
    };
  }, []);
  return <M1AssistantMessage text={SPOKEN_ANSWER} messageId="turn-story" spokenTarget="voice" />;
}

function StreamingReplyPreview() {
  useEffect(() => {
    spokenHighlight.begin("voice");
    spokenHighlight.setWord("voice", 5);
    return () => {
      spokenHighlight.end("voice");
    };
  }, []);
  return (
    <M1AssistantStreaming text={STREAMING_ANSWER} messageId="turn-streaming" spokenTarget="voice" />
  );
}

export const SpokenReply: Story = {
  name: "Stored reply highlighted while read aloud",
  args: { text: "" },
  render: () => (
    <div data-m1-app className="flex min-h-dvh w-full flex-col bg-m1-canvas text-m1-ink">
      <div className="mx-auto flex w-full max-w-[720px] flex-col px-4 py-6">
        <div className="max-w-[640px]">
          <StoredReplyPreview />
        </div>
      </div>
    </div>
  )
};

export const SpokenStreamingReply: Story = {
  name: "Streaming reply highlighted while read aloud",
  args: { text: "" },
  render: () => (
    <div data-m1-app className="flex min-h-dvh w-full flex-col bg-m1-canvas text-m1-ink">
      <div className="mx-auto flex w-full max-w-[720px] flex-col px-4 py-6">
        <div className="max-w-[640px]">
          <StreamingReplyPreview />
        </div>
      </div>
    </div>
  )
};
