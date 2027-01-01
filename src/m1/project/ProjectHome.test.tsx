import { expect, test } from "bun:test";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import type { ConversationRecord, ProjectRecord } from "../conversationStore";
import type { WorkspaceEntry } from "@/ports/workspace";
import { PROJECT_INSTRUCTIONS_TOO_LONG } from "../evoluSchema";
import {
  PROJECT_CHATS_VISIBLE,
  ProjectHome,
  formatFileSize,
  type ProjectHomeProps
} from "./ProjectHome";

const PROJECT: ProjectRecord = {
  id: "pilot-renewal",
  name: "Pilot renewal",
  createdAt: "2026-11-02T09:00:00.000Z",
  instructions: null
};

function conversation(id: string, title: string, day: number): ConversationRecord {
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
        deviceId: "test",
        status: "complete"
      }
    ]
  };
}

const CHATS = [
  conversation("one", "Renewal clause 4.2", 30),
  conversation("two", "Notice periods", 29)
];

const FILE: WorkspaceEntry = {
  name: "renewal-notes.md",
  path: "/Projects/pilot-renewal/renewal-notes.md",
  isDir: false,
  size: 5120,
  modifiedMs: null
};

const DIRECTORY: WorkspaceEntry = {
  name: "drafts",
  path: "/Projects/pilot-renewal/drafts",
  isDir: true,
  size: 0,
  modifiedMs: null
};

const FOLDER = {
  root: "/Projects/pilot-renewal",
  appliesToNewChats: true,
  onChoose: () => {},
  onChange: () => {},
  onOpen: () => {}
} as const;

function visibleText(node: unknown): string {
  if (node === null || node === undefined) return "";
  if (typeof node === "string") return node;
  if (typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map((child) => visibleText(child)).join("");
  if (typeof node !== "object") return "";
  const children = (node as { readonly children?: unknown }).children;
  if (!Array.isArray(children)) return "";
  return children.map((child) => visibleText(child)).join("");
}

function props(overrides: Partial<ProjectHomeProps> = {}): ProjectHomeProps {
  return {
    project: PROJECT,
    conversations: [],
    files: [],
    filesState: "unavailable",
    folder: { ...FOLDER, root: null, appliesToNewChats: false },
    onBack: () => {},
    onNewChat: () => {},
    onOpenConversation: () => {},
    onOpenFile: () => {},
    onRevealFile: () => {},
    onRename: async () => {},
    onDelete: async () => {},
    onSaveInstructions: async () => {},
    ...overrides
  };
}

function render(overrides: Partial<ProjectHomeProps> = {}): ReactTestRenderer {
  let root: ReactTestRenderer | null = null;
  act(() => {
    root = create(<ProjectHome {...props(overrides)} />);
  });
  return root!;
}

function button(root: ReactTestRenderer, label: string) {
  return root.root.findAllByType("button").find((node) => visibleText(node).trim() === label);
}

function occurrences(root: ReactTestRenderer, text: string): number {
  return visibleText(root.root).split(text).length - 1;
}

test("an empty project says what it has none of and offers the first actions", () => {
  const root = render();

  expect(visibleText(root.root.findByProps({ "data-testid": "m1-project-title" }))).toBe(
    "Pilot renewal"
  );
  expect(visibleText(root.root)).toContain("No project instructions yet.");
  expect(button(root, "Add instructions")).toBeDefined();
  expect(visibleText(root.root)).toContain("Cottage uses its own folder until you choose one.");
  expect(button(root, "Choose folder…")).toBeDefined();
  expect(visibleText(root.root)).toContain("No threads in this project yet.");
  expect(visibleText(root.root.findByProps({ "data-testid": "m1-project-files-empty" }))).toBe(
    "Files appear here after you run a thread in this project."
  );
  expect(button(root, "New thread")).toBeDefined();

  root.unmount();
});

test("the files section is absent where no workspace can be listed", () => {
  const root = render({ filesState: "idle", folder: null });

  expect(root.root.findAllByProps({ "data-testid": "m1-project-files-empty" })).toHaveLength(0);
  expect(visibleText(root.root)).not.toContain("Files");

  root.unmount();
});

test("adding instructions types, counts, and stores null when cleared", async () => {
  const saved: Array<string | null> = [];
  const root = render({
    onSaveInstructions: async (text) => {
      saved.push(text);
    }
  });

  act(() => button(root, "Add instructions")!.props.onClick());

  const textarea = root.root.findByType("textarea");
  expect(visibleText(root.root)).toContain(`0 / 8000`);

  act(() => textarea.props.onChange({ target: { value: "   " } }));
  expect(visibleText(root.root)).toContain(`3 / 8000`);

  await act(async () => {
    root.root.findByType("form").props.onSubmit({ preventDefault: () => {} });
  });

  expect(saved).toEqual([null]);
  expect(root.root.findAllByType("textarea")).toHaveLength(0);

  root.unmount();
});

test("an over-cap save refuses with the fixed sentence and stores nothing", async () => {
  const saved: Array<string | null> = [];
  const root = render({
    onSaveInstructions: async (text) => {
      saved.push(text);
    }
  });

  act(() => button(root, "Add instructions")!.props.onClick());
  act(() =>
    root.root.findByType("textarea").props.onChange({ target: { value: "i".repeat(8001) } })
  );

  await act(async () => {
    root.root.findByType("form").props.onSubmit({ preventDefault: () => {} });
  });

  expect(saved).toEqual([]);
  expect(visibleText(root.root)).toContain(PROJECT_INSTRUCTIONS_TOO_LONG);
  expect(root.root.findAllByType("textarea")).toHaveLength(1);

  root.unmount();
});

test("a refused instruction write keeps the editor open and says so once", async () => {
  const root = render({
    onSaveInstructions: async () => {
      throw new Error("save refused");
    }
  });

  act(() => button(root, "Add instructions")!.props.onClick());
  act(() =>
    root.root.findByType("textarea").props.onChange({ target: { value: "Answer in French." } })
  );

  await act(async () => {
    root.root.findByType("form").props.onSubmit({ preventDefault: () => {} });
  });

  expect(visibleText(root.root)).toContain("Couldn't save the instructions.");
  expect(root.root.findAllByType("textarea")).toHaveLength(1);

  root.unmount();
});

test("filled instructions show their text with one Edit action", () => {
  const root = render({ project: { ...PROJECT, instructions: "Answer in French." } });

  expect(visibleText(root.root.findByProps({ "data-testid": "m1-project-instructions" }))).toBe(
    "Answer in French."
  );
  expect(button(root, "Edit")).toBeDefined();
  expect(button(root, "Add instructions")).toBeUndefined();
  expect(
    root.root.findAllByProps({ "data-testid": "m1-project-instructions-disclosure" })
  ).toHaveLength(0);

  root.unmount();
});

test("empty instructions collapse to a Not set disclosure that still adds", () => {
  const root = render();

  const disclosure = root.root.findByProps({
    "data-testid": "m1-project-instructions-disclosure"
  });
  expect(disclosure).toBeDefined();
  // A native disclosure starts closed, so the body is hidden until toggled.
  expect(disclosure.props.open).toBeUndefined();
  expect(root.root.findAllByType("summary").length).toBeGreaterThan(0);
  expect(visibleText(disclosure)).toContain("Instructions");
  expect(visibleText(disclosure)).toContain("Not set");
  expect(visibleText(disclosure)).toContain("No project instructions yet.");
  expect(button(root, "Add instructions")).toBeDefined();

  root.unmount();
});

test("an unchosen folder collapses to a Not set disclosure that still chooses", () => {
  const root = render();

  const disclosure = root.root.findByProps({ "data-testid": "m1-project-folder-disclosure" });
  expect(disclosure).toBeDefined();
  expect(disclosure.props.open).toBeUndefined();
  expect(visibleText(disclosure)).toContain("Project folder");
  expect(visibleText(disclosure)).toContain("Not set");
  expect(visibleText(disclosure)).toContain("Cottage uses its own folder until you choose one.");
  expect(button(root, "Choose folder…")).toBeDefined();

  root.unmount();
});

test("the folder shows its path and a distinct new-threads hint only when chats exist", () => {
  const root = render({ folder: FOLDER, conversations: CHATS });

  const path = root.root.findByProps({ "data-testid": "m1-project-folder-path" });
  expect(path.props.className).toContain("m1-mono");
  expect(visibleText(path)).toBe("/Projects/pilot-renewal");
  expect(root.root.findAllByProps({ "data-testid": "m1-project-folder-disclosure" })).toHaveLength(
    0
  );
  expect(button(root, "Change")).toBeDefined();
  expect(button(root, "Open folder")).toBeDefined();
  // The chosen folder governs only new threads, so it says so in its own words;
  // the Instructions hint is a separate fact and stays once.
  expect(visibleText(root.root)).toContain(
    "New threads use this folder. Existing threads keep their current folder."
  );
  expect(occurrences(root, "Applies to new threads.")).toBe(1);

  root.unmount();
});

test("a fresh project folder stays silent about new threads until chats exist", () => {
  const root = render({ folder: { ...FOLDER, appliesToNewChats: false }, conversations: [] });

  expect(visibleText(root.root)).not.toContain(
    "New threads use this folder. Existing threads keep their current folder."
  );
  // The Instructions hint still appears, alone.
  expect(occurrences(root, "Applies to new threads.")).toBe(1);

  root.unmount();
});

test("the folder action follows whether a root exists", async () => {
  const calls: string[] = [];
  const root = render({
    folder: {
      ...FOLDER,
      root: null,
      appliesToNewChats: false,
      onChoose: () => calls.push("choose")
    }
  });

  act(() => button(root, "Choose folder…")!.props.onClick());
  expect(calls).toEqual(["choose"]);

  root.unmount();
});

test("five chats are visible and Show all lists the rest", () => {
  const many = Array.from({ length: 7 }, (_, index) =>
    conversation(`chat-${index}`, `Chat ${index + 1}`, 30 - index)
  );
  const root = render({ conversations: many });

  expect(root.root.findAllByProps({ "data-testid": "m1-project-chat" })).toHaveLength(
    PROJECT_CHATS_VISIBLE
  );

  act(() => root.root.findByProps({ "data-testid": "m1-project-show-all-chats" }).props.onClick());

  expect(root.root.findAllByProps({ "data-testid": "m1-project-chat" })).toHaveLength(7);
  expect(root.root.findAllByProps({ "data-testid": "m1-project-show-all-chats" })).toHaveLength(0);

  root.unmount();
});

test("a chat row opens that conversation", () => {
  const opened: string[] = [];
  const root = render({
    conversations: CHATS,
    onOpenConversation: (id) => {
      opened.push(id);
    }
  });

  act(() => root.root.findAllByProps({ "data-testid": "m1-project-chat" })[1]!.props.onClick());

  expect(opened).toEqual(["two"]);

  root.unmount();
});

test("file rows carry a size; the name opens or drills, and one icon reveals", () => {
  const opened: string[] = [];
  const folders: string[] = [];
  const revealed: string[] = [];
  const root = render({
    files: [DIRECTORY, FILE],
    filesState: "ready",
    onOpenFile: (file) => {
      opened.push(file.path);
    },
    onOpenFolder: (file) => {
      folders.push(file.path);
    },
    onRevealFile: (file) => {
      revealed.push(file.path);
    }
  });

  expect(root.root.findAllByProps({ "data-testid": "m1-project-file" })).toHaveLength(2);
  expect(visibleText(root.root)).toContain("5 KB");

  const nameButton = (name: string) =>
    root.root
      .findAllByType("button")
      .find((node) => node.findAllByType("span").some((span) => span.props.title === name));

  const reveal = root.root
    .findAllByType("button")
    .find((node) => node.props["aria-label"] === "Show renewal-notes.md in folder");
  expect(reveal?.props.title).toBe("Show in folder");

  act(() => nameButton("renewal-notes.md")!.props.onClick());
  act(() => nameButton("drafts")!.props.onClick());
  act(() => reveal!.props.onClick());

  expect(opened).toEqual([FILE.path]);
  expect(folders).toEqual([DIRECTORY.path]);
  expect(revealed).toEqual([FILE.path]);

  root.unmount();
});

test("a file row button fills the 44px phone row and stays 36px on desktop", () => {
  const opened: string[] = [];
  const root = render({
    files: [FILE],
    filesState: "ready",
    onOpenFile: (file) => {
      opened.push(file.path);
    }
  });

  const row = root.root.findByProps({ "data-testid": "m1-project-file" });
  const rowButton = row.findAllByType("button")[0]!;

  expect(row.props.className).toContain("min-h-11");
  expect(row.props.className).toContain("md:min-h-9");
  expect(rowButton.props.className).toContain("min-h-11");
  expect(rowButton.props.className).toContain("md:min-h-9");

  act(() => rowButton.props.onClick());
  expect(opened).toEqual([FILE.path]);

  root.unmount();
});

test("a project folder drills in, its breadcrumb returns, and the card is square", () => {
  const back: number[] = [];
  const crumbs: number[] = [];
  const root = render({
    files: [],
    filesState: "ready",
    filesTrail: [{ name: "drafts", path: DIRECTORY.path }],
    onFilesBack: () => back.push(1),
    onFilesCrumb: (index) => crumbs.push(index)
  });

  expect(visibleText(root.root.findByProps({ "data-testid": "m1-project-files-empty" }))).toBe(
    "This folder is empty."
  );
  expect(
    root.root.findByProps({ "data-testid": "m1-project-files" }).props.className
  ).not.toContain("rounded");

  act(() =>
    root.root.findByProps({ "data-testid": "m1-project-files-breadcrumb-back" }).props.onClick()
  );
  expect(back).toEqual([1]);

  act(() =>
    root.root.findByProps({ "data-testid": "m1-project-files-breadcrumb-root" }).props.onClick()
  );
  expect(crumbs).toEqual([-1]);

  root.unmount();
});

test("a file size is one short unit", () => {
  expect(formatFileSize(0)).toBe("0 B");
  expect(formatFileSize(999)).toBe("999 B");
  expect(formatFileSize(5120)).toBe("5 KB");
  expect(formatFileSize(4_509_715)).toBe("4.3 MB");
  expect(formatFileSize(Number.NaN)).toBe("");
});

test("rename saves the trimmed name through the shell", async () => {
  const renamed: string[] = [];
  const root = render({
    onRename: async (name) => {
      renamed.push(name);
    }
  });

  act(() =>
    root.root
      .findAllByType("button")
      .find((node) => node.props["aria-haspopup"] === "menu")!
      .props.onClick()
  );
  act(() =>
    root.root
      .findAllByType("button")
      .find((node) => node.props["aria-label"] === "Rename project Pilot renewal")!
      .props.onClick()
  );

  const input = root.root.findByType("input");
  act(() => input.props.onChange({ target: { value: "  Pilot renewal 2027  " } }));

  await act(async () => {
    root.root.findByType("form").props.onSubmit({ preventDefault: () => {} });
  });

  expect(renamed).toEqual(["Pilot renewal 2027"]);

  root.unmount();
});

test("delete asks once and keeps the chats", async () => {
  let deleted = 0;
  const root = render({
    onDelete: async () => {
      deleted += 1;
    }
  });

  act(() =>
    root.root
      .findAllByType("button")
      .find((node) => node.props["aria-haspopup"] === "menu")!
      .props.onClick()
  );
  act(() =>
    root.root
      .findAllByType("button")
      .find((node) => node.props["aria-label"] === "Delete project Pilot renewal")!
      .props.onClick()
  );

  expect(visibleText(root.root)).toContain("Delete this project? Its threads are kept.");
  expect(deleted).toBe(0);

  await act(async () => {
    button(root, "Delete")!.props.onClick();
  });

  expect(deleted).toBe(1);

  root.unmount();
});

test("a back control is drawn only when the rail cannot return", () => {
  const back: string[] = [];
  const plain = render({ onBack: () => back.push("back") });
  expect(
    plain.root.findAllByType("button").find((node) => node.props["aria-label"] === "Back to thread")
  ).toBeUndefined();
  plain.unmount();

  const collapsed = render({ showBack: true, onBack: () => back.push("back") });
  const control = collapsed.root
    .findAllByType("button")
    .find((node) => node.props["aria-label"] === "Back to thread");
  act(() => control!.props.onClick());
  expect(back).toEqual(["back"]);
  collapsed.unmount();
});

type FocusMock = { focus: () => void; isConnected: boolean };

/** react-test-renderer has no DOM: refs become one recorded focus target each. */
function focusRecorder(focused: string[]) {
  return (element: { readonly props: Record<string, unknown> }): FocusMock | null => {
    const label = element.props["aria-label"];
    const testId = element.props["data-testid"];
    const key = typeof label === "string" ? label : typeof testId === "string" ? testId : null;
    if (key === null) return null;
    return {
      focus: () => focused.push(key),
      isConnected: true
    };
  };
}

function renderWithFocus(
  overrides: Partial<ProjectHomeProps>,
  focused: string[]
): ReactTestRenderer {
  let root: ReactTestRenderer | null = null;
  act(() => {
    root = create(<ProjectHome {...props(overrides)} />, {
      createNodeMock: focusRecorder(focused)
    });
  });
  return root!;
}

test("Cancel returns focus to the instructions control", () => {
  const focused: string[] = [];
  const root = renderWithFocus({}, focused);

  act(() =>
    root.root.findByProps({ "data-testid": "m1-project-instructions-edit" }).props.onClick()
  );
  act(() => button(root, "Cancel")!.props.onClick());

  expect(focused).toContain("m1-project-instructions-edit");

  root.unmount();
});

test("the delete confirmation takes focus on Cancel and Escape dismisses it", () => {
  const focused: string[] = [];
  const root = renderWithFocus({}, focused);

  act(() =>
    root.root
      .findAllByType("button")
      .find((node) => node.props["aria-haspopup"] === "menu")!
      .props.onClick()
  );
  act(() =>
    root.root
      .findAllByType("button")
      .find((node) => node.props["aria-label"] === "Delete project Pilot renewal")!
      .props.onClick()
  );

  expect(focused).toContain("m1-project-delete-cancel");

  const dialog = root.root.findByProps({ role: "alertdialog" });
  act(() =>
    dialog.props.onKeyDown({
      key: "Escape",
      stopPropagation: () => {}
    })
  );

  expect(root.root.findAllByProps({ role: "alertdialog" })).toHaveLength(0);
  expect(focused).toContain("Project actions for Pilot renewal");

  root.unmount();
});

test("Escape on the actions menu closes it and returns focus to the kebab", () => {
  const focused: string[] = [];
  const root = renderWithFocus({}, focused);

  const kebab = root.root
    .findAllByType("button")
    .find((node) => node.props["aria-haspopup"] === "menu")!;
  act(() => kebab.props.onClick());

  const menu = root.root.findByProps({ role: "menu" });
  act(() =>
    menu.props.onKeyDown({
      key: "Escape",
      preventDefault: () => {},
      stopPropagation: () => {}
    })
  );

  expect(root.root.findAllByProps({ role: "menu" })).toHaveLength(0);
  expect(focused).toContain("Project actions for Pilot renewal");

  root.unmount();
});

test("Escape while renaming returns focus to the kebab", () => {
  const focused: string[] = [];
  const root = renderWithFocus({}, focused);

  act(() =>
    root.root
      .findAllByType("button")
      .find((node) => node.props["aria-haspopup"] === "menu")!
      .props.onClick()
  );
  act(() =>
    root.root
      .findAllByType("button")
      .find((node) => node.props["aria-label"] === "Rename project Pilot renewal")!
      .props.onClick()
  );

  act(() =>
    root.root.findByType("input").props.onKeyDown({
      key: "Escape",
      preventDefault: () => {}
    })
  );

  expect(focused).toContain("Project actions for Pilot renewal");

  root.unmount();
});
