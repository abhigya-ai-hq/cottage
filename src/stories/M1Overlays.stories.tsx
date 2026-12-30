import { useEffect, useState, type ReactNode } from "react";
import type { Meta, StoryObj } from "@storybook/react";
import {
  Monitor,
  MonitorSmartphone,
  Moon,
  Settings,
  ShieldCheck,
  SquarePen,
  Sun
} from "lucide-react";
import type { ConversationRecord } from "@/m1/conversationStore";
import {
  M1BranchesSheet,
  type M1BranchesAncestor,
  type M1BranchesChat,
  type M1BranchesVersionGroup
} from "@/m1/chat/M1BranchesSheet";
import {
  M1CommandPalette,
  type M1CommandAction,
  type ProjectSummary
} from "@/m1/overlays/M1CommandPalette";
import { M1HelpSheet } from "@/m1/overlays/M1HelpSheet";
import { M1Button } from "@/m1/ui/M1Button";
import { M1Sheet, type M1SheetSide } from "@/m1/ui/M1Sheet";

const NOW = new Date("2026-11-30T12:00:00.000Z");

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

const RECORDS: ConversationRecord[] = [
  {
    id: "chat-renewal",
    title: "Pilot renewal terms",
    model: "gpt-oss-120b",
    createdAt: "2026-11-30T09:12:00.000Z",
    messages: [
      message(
        "chat-renewal",
        "message-renewal",
        "Draft a short summary of the renewal terms for the pilot, including the notice period.",
        "2026-11-30T09:13:00.000Z"
      )
    ]
  },
  {
    id: "chat-router",
    title: "Router attestation notes",
    model: "gpt-oss-120b",
    createdAt: "2026-11-29T16:40:00.000Z",
    messages: [
      message(
        "chat-router",
        "message-router",
        "The router attestation is fresh and the prompt is only sent after verification. " +
          "The transcript stays on this device and the colophon records the verification time.",
        "2026-11-29T16:41:00.000Z"
      )
    ]
  },
  {
    id: "chat-draft",
    title: "Draft a note to the team",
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
    messages: []
  },
  {
    id: "chat-earlier",
    title: "Earlier notes",
    model: "gpt-oss-120b",
    createdAt: "2026-11-20T10:30:00.000Z",
    messages: []
  }
];

// Projects the search can find. The resting view never lists them: an empty
// query stays a short list of recent chats.
const PROJECTS: readonly ProjectSummary[] = [
  { id: "project-pilot", name: "Pilot renewal", chatCount: 3 },
  { id: "project-router", name: "Router attestation", chatCount: 1 },
  { id: "project-empty", name: "Reading list", chatCount: 0 }
];

// The same actions the real palette in M1Chat offers, ordered so the default
// view shows the app-level destinations first. Shortcut hints are deliberately
// absent: the app does not bind them, so the story must not advertise them.
const ACTIONS: M1CommandAction[] = [
  {
    id: "new-chat",
    label: "New chat",
    keywords: "create compose start",
    icon: SquarePen,
    onSelect: () => {}
  },
  {
    id: "settings",
    label: "Settings",
    keywords: "preferences appearance account",
    icon: Settings,
    onSelect: () => {}
  },
  {
    id: "security",
    label: "Security details",
    keywords: "attestation trust router verification",
    icon: ShieldCheck,
    onSelect: () => {}
  },
  {
    id: "devices",
    label: "Devices",
    keywords: "manage devices signed in",
    icon: MonitorSmartphone,
    onSelect: () => {}
  },
  {
    id: "theme-light",
    label: "Use light appearance",
    keywords: "theme light mode",
    icon: Sun,
    onSelect: () => {}
  },
  {
    id: "theme-dark",
    label: "Use dark appearance",
    keywords: "theme dark mode",
    icon: Moon,
    onSelect: () => {}
  },
  {
    id: "theme-system",
    label: "Use system appearance",
    keywords: "theme system auto",
    icon: Monitor,
    onSelect: () => {}
  }
];

/**
 * Explicit dark stories must set `.dark` on `<html>`: the palette and sheets
 * portal to `document.body`, so a class on a story wrapper cannot reach them.
 * The requestAnimationFrame lets the preview's theme decorator finish first,
 * then this story wins; cleanup restores whatever the toolbar had.
 */
function useExplicitDark(dark: boolean): void {
  useEffect(() => {
    if (!dark || typeof document === "undefined") return;

    const root = document.documentElement;
    const wasDark = root.classList.contains("dark");
    const previousScheme = root.style.colorScheme;
    const frame = window.requestAnimationFrame(() => {
      root.classList.add("dark");
      root.style.colorScheme = "dark";
    });

    return () => {
      window.cancelAnimationFrame(frame);
      root.classList.toggle("dark", wasDark);
      root.style.colorScheme = previousScheme;
    };
  }, [dark]);
}

/**
 * A quiet, empty desk: the overlay is the subject, so the backdrop is only a
 * warm plane with a soft top light. Nothing here is interactive or pretends to
 * be app chrome.
 */
function DeskRoom({ dark = false, children }: { dark?: boolean; children?: ReactNode }) {
  useExplicitDark(dark);

  return (
    <div
      data-m1-app
      data-m1-desk
      className="relative min-h-dvh w-full overflow-hidden bg-m1-canvas text-m1-ink"
    >
      <div
        aria-hidden="true"
        className="pointer-events-none absolute inset-0"
        style={{
          background:
            "radial-gradient(120% 80% at 50% 0%, hsl(var(--m1-signal-soft)) 0%, hsl(var(--m1-user)) 58%, hsl(var(--m1-rail)) 100%)"
        }}
      />
      {children}
    </div>
  );
}

function PaletteStage({ dark = false, initialQuery }: { dark?: boolean; initialQuery?: string }) {
  const [open, setOpen] = useState(true);

  return (
    <DeskRoom dark={dark}>
      <M1CommandPalette
        open={open}
        onOpenChange={setOpen}
        actions={ACTIONS}
        projects={PROJECTS}
        records={RECORDS}
        onSelectConversation={() => setOpen(false)}
        onSelectProject={() => setOpen(false)}
        now={NOW}
        initialQuery={initialQuery}
      />
    </DeskRoom>
  );
}

function SheetStage({ side }: { side: M1SheetSide }) {
  const [open, setOpen] = useState(true);

  return (
    <DeskRoom>
      <M1Sheet
        open={open}
        onOpenChange={setOpen}
        title="Conversation details"
        description="Facts about this document. Nothing leaves the device."
        side={side}
        width={560}
        testId="story-sheet"
        footer={
          <div className="flex items-center justify-end gap-2">
            <M1Button type="button" variant="secondary" size="md" onClick={() => setOpen(false)}>
              Cancel
            </M1Button>
            <M1Button type="button" size="md" onClick={() => setOpen(false)}>
              Done
            </M1Button>
          </div>
        }
      >
        <dl className="divide-y divide-m1-line">
          <div className="flex items-baseline justify-between gap-4 py-3 first:pt-0">
            <dt className="text-m1-2xs leading-4 text-m1-ink-3">Model</dt>
            <dd className="text-m1-xs font-medium leading-5 text-m1-ink">gpt-oss-120b</dd>
          </div>
          <div className="flex items-baseline justify-between gap-4 py-3">
            <dt className="text-m1-2xs leading-4 text-m1-ink-3">Attested</dt>
            <dd className="text-m1-xs font-medium leading-5 text-m1-ink">Today, 14:32</dd>
          </div>
          <div className="flex items-baseline justify-between gap-4 py-3">
            <dt className="text-m1-2xs leading-4 text-m1-ink-3">Transcript</dt>
            <dd className="text-m1-xs font-medium leading-5 text-m1-ink">Saved on this device</dd>
          </div>
        </dl>
        <p className="mt-5 max-w-[32rem] text-m1-sm leading-5 text-m1-ink-2">
          The sheet is one surface: a title, optional description, content separated by rules, and
          an optional footer. No nested cards.
        </p>
      </M1Sheet>
    </DeskRoom>
  );
}

const ANCESTRY: readonly M1BranchesAncestor[] = [
  { id: "chat-invoice", title: "Invoice subject" },
  { id: "chat-chase", title: "Chase email" },
  { id: "chat-renewal-branch", title: "Pilot renewal terms", current: true }
];

const VERSION_GROUPS: readonly M1BranchesVersionGroup[] = [
  {
    key: "root",
    label: "Draft a short summary of the renewal terms for the pilot.",
    currentId: "v2",
    versions: [
      { id: "v1", excerpt: "Draft a short summary of the notice period for the pilot." },
      { id: "v2", excerpt: "Draft a short summary of the renewal terms for the pilot." }
    ]
  },
  {
    key: "message-renewal",
    label: "Keep it to the notice period and the seat count.",
    currentId: "r1",
    versions: [
      { id: "r1", excerpt: "The pilot renews for twelve months. Either side may give notice." },
      { id: "r2", excerpt: "The pilot runs to September. Notice is sixty days." },
      { id: "r3", excerpt: "Seats are reviewed at renewal; notice is thirty days." }
    ]
  }
];

const BRANCH_CHATS: readonly M1BranchesChat[] = [
  {
    id: "chat-renewal-chase",
    title: "Renewal notice email",
    messageCount: 6,
    activityAt: "2026-11-30T10:20:00.000Z"
  },
  {
    id: "chat-renewal-seats",
    title: "Seat count question",
    messageCount: 3,
    activityAt: "2026-11-29T15:05:00.000Z"
  }
];

function BranchesStage() {
  const [open, setOpen] = useState(true);

  return (
    <DeskRoom>
      <M1BranchesSheet
        open={open}
        onOpenChange={setOpen}
        conversationTitle="Pilot renewal terms"
        ancestry={ANCESTRY}
        versionGroups={VERSION_GROUPS}
        branches={BRANCH_CHATS}
        onSelectVersion={() => setOpen(false)}
        onSelectBranch={() => setOpen(false)}
        now={NOW}
      />
    </DeskRoom>
  );
}

const meta = {
  title: "M1/Overlays",
  parameters: {
    layout: "fullscreen"
  }
} satisfies Meta;
export default meta;
type Story = StoryObj<typeof meta>;

export const CommandPalette: Story = {
  name: "Command palette",
  render: () => <PaletteStage />
};

export const CommandPaletteDark: Story = {
  name: "Command palette — dark",
  render: () => <PaletteStage dark />
};

/**
 * A search with results in every group: one command whose keywords match, the
 * project, and the chat. The count line belongs to this state and to nothing
 * else, so this is the frame that proves it — "att" is the shortest query that
 * hits all three groups at once.
 */
export const CommandPaletteSearch: Story = {
  name: "Command palette — searching",
  render: () => <PaletteStage initialQuery="att" />
};

export const SheetCenter: Story = {
  name: "Sheet — center",
  render: () => <SheetStage side="center" />
};

export const SheetBottom: Story = {
  name: "Sheet — bottom",
  render: () => <SheetStage side="bottom" />
};

/** The branching map: ancestry, version groups, and the chats below this one. */
export const Branches: Story = {
  name: "Branches panel",
  render: () => <BranchesStage />
};

/** Help is a reference sheet, not a settings tab. */
function HelpStage() {
  return (
    <DeskRoom>
      <M1HelpSheet open onOpenChange={() => {}} onOpenSecurity={() => {}} />
    </DeskRoom>
  );
}

export const HelpAbout: Story = {
  name: "Help & about",
  render: () => <HelpStage />
};
