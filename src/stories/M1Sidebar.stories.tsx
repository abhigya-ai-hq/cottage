import type { Meta, StoryObj } from "@storybook/react";
import { useEffect, useRef } from "react";
import type { ConversationRecord, ProjectRecord } from "@/m1/conversationStore";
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

/**
 * Fixture data only. The archived section is the subject: two archived rows,
 * one of them also pinned, so the section can show that archive wins over pin
 * without losing the pin time.
 */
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
  },
  {
    id: "chat-quiet",
    title: "A quiet place to think",
    model: "gpt-oss-120b",
    createdAt: "2026-11-27T14:00:00.000Z",
    archivedAt: "2026-11-30T10:30:00.000Z",
    messages: []
  },
  {
    id: "chat-earlier",
    title: "Earlier notes",
    model: "gpt-oss-120b",
    createdAt: "2026-11-20T10:30:00.000Z",
    pinnedAt: "2026-11-20T11:00:00.000Z",
    archivedAt: "2026-11-29T09:00:00.000Z",
    messages: []
  }
];

/**
 * Fixture data only. The project surface: one project opened by its active
 * conversation, one project with nothing in it, and rows that stay ungrouped.
 * Newest first, which is the order the repository publishes. The pinned row
 * inside the project shows that pin wins over a project, and the archived row
 * shows that archive wins over both.
 */
const PROJECTS: ProjectRecord[] = [
  {
    id: "project-launch",
    name: "Launch notes",
    createdAt: "2026-11-26T15:00:00.000Z",
    instructions: "Keep the launch notes short and dated."
  },
  {
    id: "project-renewal",
    name: "Pilot renewal",
    createdAt: "2026-11-24T09:00:00.000Z",
    instructions: null
  }
];

const PROJECT_RECORDS: ConversationRecord[] = [
  {
    id: "chat-renewal",
    title: "Pilot renewal terms",
    model: "gpt-oss-120b",
    createdAt: "2026-11-30T09:12:00.000Z",
    pinnedAt: "2026-11-30T09:40:00.000Z",
    projectId: "project-renewal",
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
    id: "chat-scoping",
    title: "Scope the second pilot",
    model: "gpt-oss-120b",
    createdAt: "2026-11-30T08:20:00.000Z",
    projectId: "project-renewal",
    messages: [
      message(
        "chat-scoping",
        "message-scoping",
        "Which teams join the second pilot, and what has to be true before it starts?",
        "2026-11-30T08:21:00.000Z"
      )
    ]
  },
  {
    id: "chat-contract",
    title: "Contract questions for legal",
    model: "gpt-oss-120b",
    createdAt: "2026-11-29T16:05:00.000Z",
    projectId: "project-renewal",
    messages: []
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
    messages: []
  },
  {
    id: "chat-quiet",
    title: "A quiet place to think",
    model: "gpt-oss-120b",
    createdAt: "2026-11-27T14:00:00.000Z",
    archivedAt: "2026-11-30T10:30:00.000Z",
    messages: []
  }
];

function SidebarStage({
  activeId,
  accountMenuOpen = false,
  runningIds,
  newChatActive = false
}: {
  activeId: string | null;
  /** Opens the account menu over the footer for the menu story. */
  accountMenuOpen?: boolean;
  /** Threads with a reply still arriving while another is on screen. */
  runningIds?: ReadonlySet<string>;
  /** Whether the blank New thread surface is on screen. */
  newChatActive?: boolean;
}) {
  const compact = useIsCompactLayout();

  return (
    <div data-m1-app className="flex h-dvh w-full overflow-hidden bg-m1-canvas text-m1-ink">
      <M1Sidebar
        records={RECORDS}
        activeId={activeId}
        loading={false}
        historyStatus="ready"
        compact={compact}
        open={compact}
        collapsed={false}
        busy={false}
        runningIds={runningIds}
        newChatActive={newChatActive}
        onToggleCollapsed={() => {}}
        onOpenDrawer={() => {}}
        onCloseDrawer={() => {}}
        onNewChat={() => {}}
        onSelectConversation={() => {}}
        onDeleteConversation={() => {}}
        onRenameConversation={() => {}}
        onSetConversationPinned={() => {}}
        onSetConversationArchived={() => {}}
        accountEmail="person@example.test"
        statusTone="ok"
        statusLabel="Saved to your account"
        onOpenSettings={() => {}}
        onOpenSecurity={() => {}}
        onOpenHelp={() => {}}
        onSignOut={() => {}}
        historyMode="synced"
        initialAccountMenuOpen={accountMenuOpen}
        connectors={{ open: false, onOpen: () => {} }}
        onOpenCommandPalette={() => {}}
        shortcutLabel="⌘K"
        onStop={() => {}}
      />
      <div aria-hidden="true" className="flex-1" />
    </div>
  );
}

/**
 * The rail while Settings is open: the conversation list is replaced by the
 * six sections, and the footer returns to the chat.
 */
function SettingsStage() {
  const compact = useIsCompactLayout();

  return (
    <div data-m1-app className="flex h-dvh w-full overflow-hidden bg-m1-canvas text-m1-ink">
      <M1Sidebar
        records={[]}
        activeId={null}
        loading={false}
        historyStatus="ready"
        compact={compact}
        open={compact}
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
        onSetConversationArchived={() => {}}
        accountEmail="person@example.test"
        statusTone="ok"
        statusLabel="Saved to your account"
        onOpenSettings={() => {}}
        onOpenCommandPalette={() => {}}
        shortcutLabel="⌘K"
        onStop={() => {}}
        settings={{ active: "appearance", onSelect: () => {}, onBack: () => {} }}
      />
      <div aria-hidden="true" className="flex-1" />
    </div>
  );
}

/** The project surface, with the same stage and the same 280px rail. */
function ProjectStage({
  activeId,
  activeProjectId = null,
  records = PROJECT_RECORDS
}: {
  activeId: string | null;
  /** The open project page, marked selected in the rail. */
  activeProjectId?: string | null;
  /** The account's conversations; empty is a state the rail must survive. */
  records?: ConversationRecord[];
}) {
  const compact = useIsCompactLayout();

  return (
    <div data-m1-app className="flex h-dvh w-full overflow-hidden bg-m1-canvas text-m1-ink">
      <M1Sidebar
        records={records}
        activeId={activeId}
        loading={false}
        historyStatus="ready"
        compact={compact}
        open={compact}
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
        onSetConversationArchived={() => {}}
        onAssignConversationProject={() => {}}
        onNewChatInProject={() => {}}
        projects={PROJECTS}
        remoteTargets={{
          "project-renewal": { alias: "studio", path: "/home/reader/pilot-renewal" }
        }}
        onCreateProject={() => "project-new"}
        onRenameProject={() => {}}
        onDeleteProject={() => {}}
        accountEmail="person@example.test"
        statusTone="ok"
        statusLabel="Saved to your account"
        connectors={{ open: false, onOpen: () => {} }}
        activeProjectId={activeProjectId}
        onOpenSettings={() => {}}
        onOpenCommandPalette={() => {}}
        shortcutLabel="⌘K"
        onStop={() => {}}
      />
      <div aria-hidden="true" className="flex-1" />
    </div>
  );
}

/**
 * The folded column. Collapsing leaves a slim rail instead of an empty gap:
 * search and the expand trigger stay on screen, and the history opens over the
 * transcript rather than moving it. `peek` focuses the search control, the
 * state that opens the overlay without a hover, so it can be looked at in a
 * still frame.
 */
function RailStage({ peek = false }: { peek?: boolean }) {
  const compact = useIsCompactLayout();
  const stage = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!peek) return;
    const trigger = stage.current?.querySelector<HTMLElement>('[data-testid="m1-sidebar-search"]');
    trigger?.focus();
  }, [peek]);

  return (
    <div
      ref={stage}
      data-m1-app
      className="flex h-dvh w-full overflow-hidden bg-m1-canvas text-m1-ink"
    >
      <M1Sidebar
        records={RECORDS}
        activeId="chat-router"
        loading={false}
        historyStatus="ready"
        compact={compact}
        open={compact}
        collapsed
        busy={false}
        onToggleCollapsed={() => {}}
        onOpenDrawer={() => {}}
        onCloseDrawer={() => {}}
        onNewChat={() => {}}
        onSelectConversation={() => {}}
        onDeleteConversation={() => {}}
        onRenameConversation={() => {}}
        onSetConversationPinned={() => {}}
        onSetConversationArchived={() => {}}
        accountEmail="person@example.test"
        statusTone="ok"
        statusLabel="Saved to your account"
        plan={{
          open: false,
          onOpen: () => {},
          label: "Free plan",
          actionLabel: "Upgrade"
        }}
        onOpenPlan={() => {}}
        planLabel="Free"
        onOpenSettings={() => {}}
        onOpenSecurity={() => {}}
        onOpenHelp={() => {}}
        onSignOut={() => {}}
        onOpenCommandPalette={() => {}}
        shortcutLabel="⌘K"
        onStop={() => {}}
      />
      <div aria-hidden="true" className="flex-1" />
    </div>
  );
}

const meta = {
  title: "M1/Sidebar",
  parameters: { layout: "fullscreen" }
} satisfies Meta;

export default meta;
type Story = StoryObj<typeof meta>;

/**
 * The folded column at rest: one flush 64px rail carrying search and expand,
 * with the transcript taking the rest.
 */
export const Rail: Story = {
  name: "Rail — collapsed",
  render: () => <RailStage />
};

/** The same rail with the search control focused: history over the chat, no reflow. */
export const RailPeek: Story = {
  name: "Rail — history peeked",
  render: () => <RailStage peek />
};

/** The section closed, as it lands: one count, no archived rows in the list. */
export const Archived: Story = {
  name: "Archived — collapsed",
  render: () => <SidebarStage activeId="chat-router" />
};

/**
 * The account menu over the footer: identity and sync line, the two settings
 * sections, the trust dialog, help, and sign-out. No upgrade row and no
 * Profile row: this client has neither a plan nor editable profile data.
 */
export const AccountMenu: Story = {
  name: "Account menu",
  render: () => <SidebarStage activeId="chat-router" accountMenuOpen />
};

/**
 * The pinned-and-archived row is active, so the section opens to show where the
 * open conversation lives. Nothing about the record is rewritten to do that.
 */
export const PinnedAndArchived: Story = {
  name: "Pinned and archived — open",
  render: () => <SidebarStage activeId="chat-earlier" />
};

/**
 * Projects above the flat list. "Pilot renewal" is open because its second
 * conversation is active — the same rule that opens the archived section — and
 * "Launch notes" has nothing in it. The pinned row sits in Pinned rather than
 * in its project, and the archived row is only in Archived.
 */
export const Projects: Story = {
  name: "Projects — one open, one empty",
  render: () => <ProjectStage activeId="chat-scoping" />
};

/**
 * The last conversation is gone, but both projects are live. The section stays
 * reachable — rename, delete, create — instead of disappearing with the rows,
 * and the empty history still says it is empty.
 */
export const ProjectsWithoutConversations: Story = {
  name: "Projects — no conversations",
  render: () => <ProjectStage activeId={null} records={[]} />
};

/**
 * The blank New thread surface on screen: its control is the one filled
 * signal button. On every other surface the control is secondary, so its
 * fill always means the current surface, never a permanent pressed state.
 */
export const ProjectPageActive: Story = {
  name: "Projects — project page active",
  render: () => <ProjectStage activeId={null} activeProjectId="project-renewal" />
};

/**
 * The blank New thread surface on screen: its control is the one filled
 * signal button. On every other surface the control is secondary, so its
 * fill always means the current surface, never a permanent pressed state.
 */
export const NewThreadActive: Story = {
  name: "New thread — active",
  render: () => <SidebarStage activeId={null} newChatActive />
};

/**
 * A reply still arriving in a background thread: the foreground thread is
 * open, the running row keeps its own message glyph, and one thin signal arc
 * turns around the complete row without disabling it or any other thread.
 */
export const RunningInBackground: Story = {
  name: "Running thread — on another row",
  render: () => <SidebarStage activeId="chat-router" runningIds={new Set(["chat-draft"])} />
};

/** Settings mode: sections instead of conversations, Back to chat in the footer. */
export const Settings: Story = {
  name: "Settings sections",
  render: () => <SettingsStage />
};
