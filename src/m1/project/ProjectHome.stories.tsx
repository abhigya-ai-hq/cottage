import type { ReactElement } from "react";
import type { Meta, StoryObj } from "@storybook/react";
import type { ConversationRecord, ProjectRecord } from "../conversationStore";
import type { WorkspaceEntry } from "@/ports/workspace";
import { ProjectHome, type ProjectFolderControls } from "./ProjectHome";

const PROJECT: ProjectRecord = {
  id: "pilot-renewal",
  name: "Pilot renewal",
  createdAt: "2026-11-02T09:00:00.000Z",
  instructions: null
};

const WITH_INSTRUCTIONS: ProjectRecord = {
  ...PROJECT,
  instructions:
    "Answer in short paragraphs. Quote the clause before explaining it, and name the document when two of them disagree. Keep every recommendation to one action."
};

function conversationAt(id: string, title: string, day: number): ConversationRecord {
  const createdAt = new Date(2026, 10, day, 10, 0, 0).toISOString();
  return {
    id,
    title,
    model: "gpt-oss-120b",
    createdAt,
    messages: [
      {
        id: `${id}-message`,
        conversationId: id,
        role: "user",
        text: title,
        createdAt,
        deviceId: "storybook",
        status: "complete"
      }
    ]
  };
}

const CHATS: readonly ConversationRecord[] = [
  conversationAt("chat-1", "Renewal clause 4.2", 30),
  conversationAt("chat-2", "Notice periods across the draft", 29),
  conversationAt("chat-3", "What the supplier asked for", 26)
];

const MORE_CHATS: readonly ConversationRecord[] = [
  ...CHATS,
  conversationAt("chat-4", "Compare the two redlines", 24),
  conversationAt("chat-5", "Short summary for the board", 21),
  conversationAt("chat-6", "Open questions before signing", 18)
];

const FOLDER: ProjectFolderControls = {
  root: "/Users/reader/Projects/pilot-renewal",
  appliesToNewChats: true,
  onChoose: () => {},
  onChange: () => {},
  onOpen: () => {}
};

const FILES: readonly WorkspaceEntry[] = [
  {
    name: "drafts",
    path: "/Users/reader/Projects/pilot-renewal/drafts",
    isDir: true,
    size: 0,
    modifiedMs: null
  },
  {
    name: "renewal-notes.md",
    path: "/Users/reader/Projects/pilot-renewal/renewal-notes.md",
    isDir: false,
    size: 5120,
    modifiedMs: null
  },
  {
    name: "clause 4.2 comparison.txt",
    path: "/Users/reader/Projects/pilot-renewal/clause 4.2 comparison.txt",
    isDir: false,
    size: 482304,
    modifiedMs: null
  }
];

const LONG_FILES: readonly WorkspaceEntry[] = [
  {
    name: "supplier-terms-and-conditions-annotated-final-v3.pdf",
    path: "/Users/reader/Projects/pilot-renewal/supplier-terms-and-conditions-annotated-final-v3.pdf",
    isDir: false,
    size: 4_509_715,
    modifiedMs: null
  },
  {
    name: "meeting-transcript-2026-11-28.md",
    path: "/Users/reader/Projects/pilot-renewal/meeting-transcript-2026-11-28.md",
    isDir: false,
    size: 48_128,
    modifiedMs: null
  }
];

const noops = {
  onBack: () => {},
  onNewChat: () => {},
  onOpenConversation: () => {},
  onOpenFile: () => {},
  onRevealFile: () => {},
  onRename: async () => {},
  onDelete: async () => {},
  onSaveInstructions: async () => {}
};

function page(node: ReactElement): ReactElement {
  return (
    <div data-m1-app className="flex min-h-screen flex-col bg-m1-canvas text-m1-ink">
      {node}
    </div>
  );
}

const meta = {
  title: "M1/Project home",
  parameters: {
    layout: "fullscreen"
  }
} satisfies Meta;

export default meta;
type Story = StoryObj<typeof meta>;

/** A new project: nothing written, no folder chosen, no chats, no files. */
export const Empty: Story = {
  name: "Empty project",
  render: () =>
    page(
      <ProjectHome
        project={PROJECT}
        conversations={[]}
        files={[]}
        filesState="unavailable"
        folder={{ ...FOLDER, root: null, appliesToNewChats: false }}
        {...noops}
      />
    )
};

/** Instructions filled in, clamped to three lines with one way to edit them. */
export const Instructions: Story = {
  name: "With instructions",
  render: () =>
    page(
      <ProjectHome
        project={WITH_INSTRUCTIONS}
        conversations={CHATS}
        files={[]}
        filesState="unavailable"
        folder={{ ...FOLDER, root: null, appliesToNewChats: false }}
        {...noops}
      />
    )
};

/** A folder, its chats, and the files the agent produced. */
export const Files: Story = {
  name: "Folder and files",
  render: () =>
    page(
      <ProjectHome
        project={WITH_INSTRUCTIONS}
        conversations={CHATS}
        files={FILES}
        filesState="ready"
        folder={FOLDER}
        showBack
        {...noops}
      />
    )
};

/** A nested folder: the trail names it and Back returns to the project root. */
export const FilesNested: Story = {
  name: "Nested files",
  render: () =>
    page(
      <ProjectHome
        project={WITH_INSTRUCTIONS}
        conversations={CHATS}
        files={[
          {
            name: "2026.md",
            path: "/Projects/pilot-renewal/drafts/2026.md",
            isDir: false,
            size: 8192,
            modifiedMs: null
          }
        ]}
        filesState="ready"
        filesTrail={[{ name: "drafts", path: "/Projects/pilot-renewal/drafts" }]}
        onFilesBack={() => {}}
        onFilesCrumb={() => {}}
        folder={FOLDER}
        {...noops}
      />
    )
};

/** The 390px worst case: a long name, a long path, and long file names. */
export const PhoneEdges: Story = {
  name: "Phone edges",
  render: () =>
    page(
      <ProjectHome
        project={{ ...WITH_INSTRUCTIONS, name: "Pilot renewal and supplier terms" }}
        conversations={MORE_CHATS}
        files={LONG_FILES}
        filesState="ready"
        folder={{
          ...FOLDER,
          root: "/Users/reader/Projects/pilot-renewal-and-supplier-terms-renewal"
        }}
        {...noops}
      />
    )
};
