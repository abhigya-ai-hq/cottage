import { createRef, useState, type ReactNode } from "react";
import type { Meta, StoryObj } from "@storybook/react";
import type { WorkspaceEntry } from "@/ports/workspace";
import { ChatFilesSheet, type ChatFilePreview } from "@/m1/chat/ChatFilesSheet";
import { M1ChatHeader } from "@/m1/chat/M1ChatHeader";

/**
 * The files one chat produced, one level deep. The panel is the subject, so
 * the backdrop is only the desk plane the sheet opens over.
 */
function Desk({ children }: { children?: ReactNode }) {
  return (
    <div data-m1-app className="relative min-h-dvh w-full overflow-hidden bg-m1-canvas text-m1-ink">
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

const ENTRIES: readonly WorkspaceEntry[] = [
  {
    name: "renewal-notes.md",
    path: "/workspace/chat-renewal/renewal-notes.md",
    isDir: false,
    size: 5120,
    modifiedMs: null
  },
  {
    name: "pilot-terms.txt",
    path: "/workspace/chat-renewal/pilot-terms.txt",
    isDir: false,
    size: 284_672,
    modifiedMs: null
  },
  {
    name: "drafts",
    path: "/workspace/chat-renewal/drafts",
    isDir: true,
    size: 0,
    modifiedMs: null
  },
  {
    name: "summary.txt",
    path: "/workspace/chat-renewal/summary.txt",
    isDir: false,
    size: 1204,
    modifiedMs: null
  }
];

const NESTED: readonly WorkspaceEntry[] = [
  {
    name: "2026.md",
    path: "/workspace/chat-renewal/drafts/2026.md",
    isDir: false,
    size: 8192,
    modifiedMs: null
  }
];

function FilesStage({
  state,
  entries,
  trail = []
}: {
  state: "loading" | "ready" | "unavailable";
  entries: readonly WorkspaceEntry[] | null;
  trail?: readonly { name: string; path: string }[];
}) {
  const [open, setOpen] = useState(true);

  return (
    <Desk>
      <ChatFilesSheet
        open={open}
        onOpenChange={setOpen}
        entries={entries}
        state={state}
        trail={trail}
        onFilesBack={() => {}}
        onFilesCrumb={() => {}}
        notice={null}
        onOpen={() => {}}
        onReveal={() => {}}
        onRefresh={() => {}}
        width={480}
        onWidthChange={() => {}}
      />
    </Desk>
  );
}

/**
 * A realistic renewal note: enough paragraphs that the preview's scroll port
 * earns its `max-h` on a phone, and no markup the preview would need to read.
 */
const PREVIEW_TEXT = [
  "# Renewal notes",
  "",
  "## Clause 4.2",
  "",
  "The pilot term runs twelve months from the signature date. Either party may",
  "renew for one further term by written notice at least 60 days before the end",
  "of the current term.",
  "",
  "## Data handling",
  "",
  "Workspace files stay on this device. The agent may read the folder for the",
  "active conversation and may write new files into it. Nothing in the folder is",
  "uploaded, and nothing outside it is opened.",
  "",
  "## Pricing",
  "",
  "The first twelve months are billed at the pilot rate. Renewal moves to the",
  "standard rate unless the volume commitment is at least 250 seats, in which",
  "case the renewal discount applies for the first quarter.",
  "",
  "## Termination",
  "",
  "Either party may terminate for material breach after 30 days' written notice",
  "and a chance to cure. Termination does not affect files already written to",
  "the workspace.",
  "",
  "## Open items",
  "",
  "- Confirm the renewal notice window with legal.",
  "- Ask finance whether the pilot rate carries a floor.",
  "- Keep the drafts folder read-only for the next run."
].join("\n");

/**
 * The same sheet, showing one file instead of the listing. Back returns to the
 * list, so the frame can prove both views live in one surface.
 */
function PreviewStage({
  text = PREVIEW_TEXT,
  truncated = false,
  state = "ready",
  notice = null
}: {
  text?: string | null;
  truncated?: boolean;
  state?: ChatFilePreview["state"];
  notice?: string | null;
}) {
  const [previewing, setPreviewing] = useState(true);
  const preview: ChatFilePreview | null = previewing
    ? {
        name: "renewal-notes.md",
        path: "/workspace/chat-renewal/renewal-notes.md",
        size: 5120,
        file:
          text === null
            ? null
            : {
                kind: "text",
                name: "renewal-notes.md",
                path: "/workspace/chat-renewal/renewal-notes.md",
                size: 5120,
                text,
                truncated
              },
        state,
        notice,
        onBack: () => setPreviewing(false),
        onOpenExternally: () => {}
      }
    : null;

  return (
    <Desk>
      <ChatFilesSheet
        open
        onOpenChange={() => {}}
        entries={ENTRIES}
        state="ready"
        preview={preview}
        notice={null}
        onPreview={() => setPreviewing(true)}
        onOpen={() => {}}
        onReveal={() => {}}
        onRefresh={() => {}}
        width={480}
        onWidthChange={() => {}}
      />
    </Desk>
  );
}

/** The header's cluster at rest, with the Files control before Branches. */
function HeaderStage() {
  return (
    <Desk>
      <div className="mx-auto max-w-[896px] pt-6">
        <M1ChatHeader
          title="Renewal notes"
          transcript=""
          onOpenSidebar={() => {}}
          onNewChat={() => {}}
          busy={false}
          compact={false}
          showNewChat={false}
          sidebarTriggerRef={createRef<HTMLButtonElement>()}
          filesAvailable
          onOpenFiles={() => {}}
          branchesAvailable
          onOpenBranches={() => {}}
        />
      </div>
    </Desk>
  );
}

const meta = {
  title: "M1/Chat Files",
  parameters: {
    layout: "fullscreen"
  }
} satisfies Meta;
export default meta;
type Story = StoryObj<typeof meta>;

export const Ready: Story = {
  name: "Ready",
  render: () => <FilesStage state="ready" entries={ENTRIES} />
};

export const Empty: Story = {
  name: "Empty",
  render: () => <FilesStage state="ready" entries={[]} />
};

export const Unavailable: Story = {
  name: "Unavailable",
  render: () => <FilesStage state="unavailable" entries={null} />
};

/** One folder down: the trail names it and Back returns to the root. */
export const Nested: Story = {
  name: "Nested",
  render: () => (
    <FilesStage
      state="ready"
      entries={NESTED}
      trail={[{ name: "drafts", path: "/workspace/chat-renewal/drafts" }]}
    />
  )
};

/** A folder with nothing in it yet. */
export const NestedEmpty: Story = {
  name: "Nested empty",
  render: () => (
    <FilesStage
      state="ready"
      entries={[]}
      trail={[{ name: "drafts", path: "/workspace/chat-renewal/drafts" }]}
    />
  )
};

export const Preview: Story = {
  name: "Preview",
  render: () => <PreviewStage />
};

export const PreviewTruncated: Story = {
  name: "Preview truncated",
  // Keep the file short enough that the truncation note stays in the sheet's
  // viewport at both capture widths.
  render: () => <PreviewStage truncated text={PREVIEW_TEXT.split("\n").slice(0, 8).join("\n")} />
};

export const PreviewUnavailable: Story = {
  name: "Preview unavailable",
  render: () => <PreviewStage text={null} state="unavailable" />
};

export const PreviewEmpty: Story = {
  name: "Preview empty",
  render: () => <PreviewStage text="" />
};

function previewPage(title: string, accent: string): string {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="900" height="1200" viewBox="0 0 900 1200">
    <rect width="900" height="1200" fill="hsl(40 30% 96%)"/>
    <rect x="64" y="72" width="772" height="96" rx="10" fill="${accent}"/>
    <text x="96" y="136" font-family="system-ui, sans-serif" font-size="44" font-weight="600" fill="hsl(0 0% 100%)">${title}</text>
    <rect x="64" y="224" width="480" height="26" rx="6" fill="hsl(220 10% 30%)"/>
    <rect x="64" y="278" width="772" height="14" rx="4" fill="hsl(220 8% 76%)"/>
    <rect x="64" y="310" width="680" height="14" rx="4" fill="hsl(220 8% 76%)"/>
    <rect x="64" y="430" width="772" height="170" rx="10" fill="hsl(200 55% 88%)"/>
    <rect x="248" y="500" width="110" height="76" rx="3" fill="hsl(205 60% 55%)"/>
    <rect x="400" y="452" width="110" height="124" rx="3" fill="hsl(205 60% 62%)"/>
    <rect x="552" y="482" width="110" height="94" rx="3" fill="hsl(205 60% 50%)"/>
    <rect x="64" y="664" width="560" height="14" rx="4" fill="hsl(220 8% 76%)"/>
    <rect x="64" y="696" width="720" height="14" rx="4" fill="hsl(220 8% 76%)"/>
  </svg>`;
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
}

function PreviewMediaStage({ preview }: { preview: ChatFilePreview }) {
  return (
    <Desk>
      <ChatFilesSheet
        open
        onOpenChange={() => {}}
        entries={ENTRIES}
        state="ready"
        preview={preview}
        notice={null}
        onPreview={() => {}}
        onOpen={() => {}}
        onReveal={() => {}}
        onRefresh={() => {}}
        width={480}
        onWidthChange={() => {}}
      />
    </Desk>
  );
}

export const PreviewImage: Story = {
  name: "Preview image",
  render: () => (
    <PreviewMediaStage
      preview={{
        name: "chart.png",
        path: "/workspace/chat-renewal/chart.png",
        size: 4,
        file: {
          kind: "image",
          name: "chart.png",
          path: "/workspace/chat-renewal/chart.png",
          size: 4,
          mimeType: "image/png",
          dataUrl: previewPage("Invoice 2481", "hsl(212 58% 44%)")
        },
        state: "ready",
        notice: null,
        onBack: () => {},
        onOpenExternally: () => {}
      }}
    />
  )
};

export const PreviewPdf: Story = {
  name: "Preview PDF pages",
  render: () => (
    <PreviewMediaStage
      preview={{
        name: "contract.pdf",
        path: "/workspace/chat-renewal/contract.pdf",
        size: 1200,
        file: {
          kind: "pdf",
          name: "contract.pdf",
          path: "/workspace/chat-renewal/contract.pdf",
          size: 1200,
          pages: [
            { dataUrl: previewPage("Contract · 1", "hsl(24 72% 48%)"), width: 900, height: 1200 },
            { dataUrl: previewPage("Contract · 2", "hsl(24 72% 48%)"), width: 900, height: 1200 }
          ],
          pageCount: 2,
          truncatedPages: false
        },
        state: "ready",
        notice: null,
        onBack: () => {},
        onOpenExternally: () => {}
      }}
    />
  )
};

export const HeaderControl: Story = {
  name: "Header control",
  render: () => <HeaderStage />
};
