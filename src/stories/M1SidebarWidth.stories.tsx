import type { Meta, StoryObj } from "@storybook/react";
import type { ConversationRecord } from "@/m1/conversationStore";
import { M1Sidebar } from "@/m1/M1Sidebar";
import { useIsCompactLayout } from "@/m1/useIsCompactLayout";

function message(conversationId: string, id: string, text: string, createdAt: string) {
  return {
    id,
    conversationId,
    role: "user" as const,
    text,
    createdAt,
    deviceId: "device-1",
    status: "complete" as const
  };
}

/** Fixture data only. Enough groups to show the rail's rhythm and truncation. */
const RECORDS: ConversationRecord[] = [
  {
    id: "chat-renewal",
    title: "Pilot renewal terms",
    model: "gpt-oss-120b",
    createdAt: "2026-11-30T09:12:00.000Z",
    pinnedAt: "2026-11-30T09:40:00.000Z",
    messages: [
      message(
        "chat-renewal",
        "message-renewal",
        "Draft a short summary of the renewal terms for the pilot.",
        "2026-11-30T09:13:00.000Z"
      )
    ]
  },
  {
    id: "chat-router",
    title: "Router attestation notes",
    model: "gpt-oss-120b",
    createdAt: "2026-11-30T08:40:00.000Z",
    messages: [
      message(
        "chat-router",
        "message-router",
        "The router attestation is fresh and the prompt is only sent after verification.",
        "2026-11-30T08:41:00.000Z"
      )
    ]
  },
  {
    id: "chat-draft",
    title: "Draft a note to the team about the launch window",
    model: "gpt-oss-120b",
    createdAt: "2026-11-29T11:05:00.000Z",
    messages: [
      message(
        "chat-draft",
        "message-draft",
        "Keep it to three short paragraphs and leave the decision to Friday's review.",
        "2026-11-29T11:06:00.000Z"
      )
    ]
  },
  {
    id: "chat-compare",
    title: "Compare two onboarding options",
    model: "gpt-oss-120b",
    createdAt: "2026-11-28T18:22:00.000Z",
    messages: []
  }
];

/**
 * The real viewport contract: the drawer is open on the phone and the static
 * rail is used at desktop width. One story therefore shows the same surface at
 * both sizes, which is what J14 unifies. `initialWidth` seeds the desktop rail
 * only; at 390 the drawer keeps the rem token, so the 240/420 stories are
 * desktop-only evidence and stay out of the 390 reference set.
 */
function SidebarStage({ initialWidth }: { initialWidth?: number }) {
  const compact = useIsCompactLayout();

  return (
    <div data-m1-app className="flex h-dvh w-full overflow-hidden bg-m1-canvas text-m1-ink">
      <M1Sidebar
        records={RECORDS}
        activeId="chat-router"
        loading={false}
        historyStatus="ready"
        compact={compact}
        open={compact}
        initialWidth={initialWidth}
        collapsed={false}
        busy={false}
        onToggleCollapsed={() => {}}
        onOpenDrawer={() => {}}
        onCloseDrawer={() => {}}
        onNewChat={() => {}}
        onSelectConversation={() => {}}
        onDeleteConversation={() => {}}
        onRenameConversation={() => {}}
        onSetConversationPinned={() => {}}
        accountEmail="person@example.test"
        statusTone="ok"
        statusLabel="Saved to your account"
        connectors={{ open: false, onOpen: () => {} }}
        onOpenSettings={() => {}}
        onOpenCommandPalette={() => {}}
        shortcutLabel="⌘K"
        onStop={() => {}}
      />
      <div aria-hidden="true" className="flex-1" />
    </div>
  );
}

const meta = {
  title: "M1/Sidebar width",
  parameters: { layout: "fullscreen" }
} satisfies Meta;

export default meta;
type Story = StoryObj<typeof meta>;

/** Drawer open at 390, static rail at 1280 — both 280px wide. */
export const DrawerOpen: Story = {
  name: "Drawer open",
  render: () => <SidebarStage />
};

/**
 * The narrow end of the reader's range. Desktop-only evidence: at 390 the
 * drawer is the same frame as `DrawerOpen`, so this story is not in
 * `REFERENCE_STORIES`.
 */
export const Rail240: Story = {
  name: "Rail 240",
  render: () => <SidebarStage initialWidth={240} />
};

/**
 * The wide end of the reader's range. Desktop-only evidence for the same
 * reason; capture it at 1280 ad hoc.
 */
export const Rail420: Story = {
  name: "Rail 420",
  render: () => <SidebarStage initialWidth={420} />
};
