import { expect, test } from "bun:test";
import type { ReactElement } from "react";
import { act, create, type ReactTestInstance, type ReactTestRenderer } from "react-test-renderer";
import { Settings, SquarePen } from "lucide-react";
import type { ConversationRecord } from "../conversationStore";
import { M1CommandPalette, type M1CommandAction, type ProjectSummary } from "./M1CommandPalette";

const NOW = new Date("2026-11-30T12:00:00.000Z");
const USAGE_KEY = "cottage.m1.command-usage";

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

function makeRecord(
  id: string,
  title: string,
  createdAt: string,
  messages: ConversationRecord["messages"] = []
): ConversationRecord {
  return { id, title, model: "gpt-oss-120b", createdAt, messages };
}

const records: ConversationRecord[] = [
  makeRecord("chat-1", "Markdown shapes", "2026-11-30T11:00:00.000Z"),
  makeRecord("chat-2", "Private notes", "2026-11-30T10:00:00.000Z", [
    message(
      "chat-2",
      "message-1",
      "The router attestation is verified and the transcript stays on this device. ".repeat(4),
      "2026-11-30T10:05:00.000Z"
    )
  ]),
  makeRecord("chat-3", "Router report", "2026-11-30T09:00:00.000Z"),
  makeRecord("chat-4", "Draft", "2026-11-29T18:00:00.000Z"),
  makeRecord("chat-5", "Yesterday notes", "2026-11-29T12:00:00.000Z"),
  makeRecord("chat-6", "Older", "2026-11-20T12:00:00.000Z")
];

function makeActions(calls: string[] = []): M1CommandAction[] {
  return [
    {
      id: "new-chat",
      label: "New thread",
      hint: "⌘N",
      icon: SquarePen,
      onSelect: () => calls.push("new-chat")
    },
    {
      id: "settings",
      label: "Settings",
      hint: "⌘,",
      keywords: "preferences theme",
      icon: Settings,
      onSelect: () => calls.push("settings")
    },
    {
      id: "security",
      label: "Security details",
      keywords: "attestation trust",
      onSelect: () => calls.push("security")
    },
    {
      id: "dark",
      label: "Use dark appearance",
      keywords: "theme dark",
      onSelect: () => calls.push("dark")
    },
    {
      id: "sign-out",
      label: "Sign out",
      onSelect: () => calls.push("sign-out")
    },
    {
      id: "devices",
      label: "Devices",
      onSelect: () => calls.push("devices")
    }
  ];
}

function paletteElement(
  overrides: Partial<Parameters<typeof M1CommandPalette>[0]> = {}
): ReactElement {
  return (
    <M1CommandPalette
      open
      onOpenChange={() => {}}
      actions={makeActions()}
      projects={[]}
      records={records}
      onSelectConversation={() => {}}
      onSelectProject={() => {}}
      now={NOW}
      {...overrides}
    />
  );
}

function renderPalette(
  overrides: Partial<Parameters<typeof M1CommandPalette>[0]> = {}
): ReactTestRenderer {
  let root!: ReactTestRenderer;
  act(() => {
    root = create(paletteElement(overrides));
  });
  return root;
}

/**
 * A storage-backed window, because the usage ledger is the one thing the
 * palette remembers between opens. Nothing else in the palette reads `window`.
 */
function withUsageStore(
  initial: Readonly<Record<string, number>>,
  run: (store: Map<string, string>) => void
): void {
  const store = new Map<string, string>();
  if (Object.keys(initial).length > 0) store.set(USAGE_KEY, JSON.stringify(initial));

  const globals = globalThis as { window?: unknown };
  const previous = globals.window;
  globals.window = {
    localStorage: {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => {
        store.set(key, value);
      }
    }
  };

  try {
    run(store);
  } finally {
    if (previous === undefined) delete globals.window;
    else globals.window = previous;
  }
}

function textContent(node: ReactTestInstance): string {
  return node.children
    .map((child) => (typeof child === "string" ? child : textContent(child)))
    .join("");
}

function items(root: ReactTestRenderer): ReactTestInstance[] {
  return root.root.findAllByProps({ "data-testid": "m1-command-item" });
}

function itemIds(root: ReactTestRenderer): string[] {
  return items(root).map((item) => item.props["data-id"] as string);
}

function typeQuery(root: ReactTestRenderer, value: string): void {
  const input = root.root.findByType("input");
  act(() => input.props.onChange({ target: { value } }));
}

function press(root: ReactTestRenderer, key: string): void {
  const dialog = root.root.findByProps({ role: "dialog" });
  act(() =>
    dialog.props.onKeyDown({
      key,
      preventDefault: () => {},
      stopPropagation: () => {}
    })
  );
}

test("opens with combobox semantics, an entrance animation, and an inline portal fallback", () => {
  const root = renderPalette();
  const input = root.root.findByType("input");
  const listbox = root.root.findByProps({ role: "listbox" });
  const dialog = root.root.findByProps({ role: "dialog" });
  const panel = root.root.findByProps({ "data-testid": "m1-command-palette" });
  const hint = root.root.find(
    (node) => typeof node.props.id === "string" && node.props.id === input.props["aria-describedby"]
  );

  expect(input.props.role).toBe("combobox");
  expect(input.props["aria-expanded"]).toBe("true");
  expect(input.props["aria-controls"]).toBe(listbox.props.id);
  expect(input.props["aria-autocomplete"]).toBe("list");
  expect(input.props.placeholder).toBe("Search threads, projects, or commands…");
  expect(input.props["aria-activedescendant"]).toBe(items(root)[0]?.props.id);
  expect(textContent(hint)).toContain("Arrow keys move through the list");

  expect(dialog.props["aria-modal"]).toBe("true");
  expect(dialog.props["aria-label"]).toBe("Command menu");
  expect(dialog.props["data-m1-portal"]).toBe(true);
  // The palette enters: 180ms fade and a small zoom, collapsing to no motion
  // when the reader asks for reduced motion.
  expect(panel.props.className).toContain("animate-in");
  expect(panel.props.className).toContain("duration-180");
  expect(panel.props.className).toContain("motion-reduce:animate-none");
  expect(root.root.findAllByProps({ "data-m1-portal": true }).length).toBe(2);

  // Options are not tab stops; focus stays in the combobox input.
  expect(items(root).every((item) => item.props.tabIndex === undefined)).toBe(true);

  root.unmount();
});

test("groups every command above the recent conversations and labels both groups", () => {
  const root = renderPalette();
  const ids = itemIds(root);
  const groups = root.root.findAllByProps({ role: "group" });

  expect(ids).toEqual([
    "new-chat",
    "settings",
    "security",
    "dark",
    "sign-out",
    "devices",
    "chat-1",
    "chat-2",
    "chat-3",
    "chat-4",
    "chat-5"
  ]);

  // Each group is a labelled region of the listbox, so a screen reader hears
  // "Commands" and "Threads" before the options inside them.
  expect(groups).toHaveLength(2);
  expect(
    groups.map((group) =>
      textContent(root.root.findByProps({ id: group.props["aria-labelledby"] }))
    )
  ).toEqual(["Commands", "Threads"]);

  // The resting view is not a search, so it carries no result count.
  expect(root.root.findAllByProps({ "data-testid": "m1-command-count" })).toHaveLength(0);

  root.unmount();
});

test("leads with a stored usage count when the palette opens", () => {
  withUsageStore({ settings: 4 }, () => {
    const root = renderPalette();
    // The used command moves first; every unused command keeps the shell's
    // order underneath it.
    expect(itemIds(root).slice(0, 7)).toEqual([
      "settings",
      "new-chat",
      "security",
      "dark",
      "sign-out",
      "devices",
      "chat-1"
    ]);
    root.unmount();
  });
});

test("remembers a command run and leads with it on the next open", () => {
  withUsageStore({}, (store) => {
    const root = renderPalette();
    expect(itemIds(root)[0]).toBe("new-chat");

    const devices = items(root).find((item) => item.props["data-id"] === "devices");
    act(() => devices?.props.onClick());

    act(() => root.update(paletteElement({ open: false })));
    act(() => root.update(paletteElement({ open: true })));

    expect(itemIds(root)[0]).toBe("devices");
    expect(JSON.parse(store.get(USAGE_KEY) ?? "{}")).toEqual({ devices: 1 });

    root.unmount();
  });
});

test("filters commands by name and by keyword, leading with a name match", () => {
  const root = renderPalette();

  typeQuery(root, "set");
  expect(itemIds(root)).toEqual(["settings"]);

  typeQuery(root, "theme");
  expect(itemIds(root)).toEqual(["settings", "dark"]);

  root.unmount();
});

test("filters chats by title and by message text with a snippet", () => {
  const root = renderPalette();

  typeQuery(root, "markdown");
  expect(itemIds(root)).toEqual(["chat-1"]);

  typeQuery(root, "attestation");
  expect(itemIds(root)).toEqual(["security", "chat-2"]);

  const chat = items(root).find((item) => item.props["data-id"] === "chat-2");
  expect(chat).toBeDefined();
  const content = textContent(chat!);
  expect(content).toContain("attestation");
  expect(content).toContain("…");

  const snippet = chat!.findAll(
    (node) =>
      node.type === "span" &&
      typeof node.props.className === "string" &&
      node.props.className.includes("text-m1-2xs") &&
      node.props.className.includes("line-clamp-1")
  );
  expect(snippet).toHaveLength(1);
  expect(snippet[0]?.props.className).toContain("text-m1-ink-3");

  const mark = chat!.findAllByType("mark");
  expect(mark).toHaveLength(1);
  expect(textContent(mark[0]!)).toBe("attestation");

  root.unmount();
});

test("keeps commands above a conversation whose title leads, and leads chats by title", () => {
  const ranked = [
    makeRecord("chat-leads", "Note-taking workflow", "2026-11-20T12:00:00.000Z"),
    makeRecord("chat-contains", "Meeting note", "2026-11-30T12:00:00.000Z"),
    makeRecord("chat-new", "New direction", "2026-11-30T13:00:00.000Z")
  ];

  const root = renderPalette({ records: ranked });

  typeQuery(root, "note");
  expect(itemIds(root)).toEqual(["chat-leads", "chat-contains"]);

  typeQuery(root, "new");
  expect(itemIds(root)).toEqual(["new-chat", "chat-new"]);

  root.unmount();
});

test("caps matching chats at twenty", () => {
  const many = Array.from({ length: 25 }, (_, index) =>
    makeRecord(
      `note-${index}`,
      `Note ${index}`,
      `2026-11-${String(30 - index).padStart(2, "0")}T12:00:00.000Z`
    )
  );
  const root = renderPalette({ records: many });
  typeQuery(root, "note");

  const chats = items(root)
    .map((item) => item.props["data-id"] as string)
    .filter((id) => id.startsWith("note-"));

  expect(chats).toHaveLength(20);
  expect(chats[19]).toBe("note-19");
  // The twenty-first match is not rendered at all, so the keyboard cannot reach
  // a chat the list does not show.
  expect(chats).not.toContain("note-20");
  root.unmount();
});

test("moves with arrows across the command and conversation boundary", () => {
  const selected: string[] = [];
  const root = renderPalette({ onSelectConversation: (id) => selected.push(id) });
  const rows = items(root);

  expect(rows).toHaveLength(11);
  expect(rows[5]?.props["data-id"]).toBe("devices");
  expect(rows[6]?.props["data-id"]).toBe("chat-1");

  for (let step = 0; step < 6; step += 1) press(root, "ArrowDown");
  expect(root.root.findByType("input").props["aria-activedescendant"]).toBe(rows[6]?.props.id);

  press(root, "Enter");
  expect(selected).toEqual(["chat-1"]);

  root.unmount();
});

test("moves with arrows, Home, and End, then opens the active row with Enter", () => {
  const calls: string[] = [];
  const changes: boolean[] = [];
  const root = renderPalette({
    actions: makeActions(calls),
    onOpenChange: (open) => changes.push(open)
  });
  const rows = items(root);

  press(root, "ArrowDown");
  expect(root.root.findByType("input").props["aria-activedescendant"]).toBe(rows[1]?.props.id);

  press(root, "End");
  expect(root.root.findByType("input").props["aria-activedescendant"]).toBe(
    rows[rows.length - 1]?.props.id
  );

  press(root, "Home");
  expect(root.root.findByType("input").props["aria-activedescendant"]).toBe(rows[0]?.props.id);

  press(root, "ArrowDown");
  press(root, "Enter");

  expect(calls).toEqual(["settings"]);
  expect(changes).toEqual([false]);
  root.unmount();
});

test("wraps ArrowUp from the first row to the last row", () => {
  const root = renderPalette();
  const rows = items(root);

  press(root, "ArrowUp");
  expect(root.root.findByType("input").props["aria-activedescendant"]).toBe(
    rows[rows.length - 1]?.props.id
  );
  root.unmount();
});

test("Escape closes without selecting or letting the key reach the app", () => {
  const calls: string[] = [];
  const changes: boolean[] = [];
  let prevented = 0;
  let stopped = 0;
  const root = renderPalette({
    actions: makeActions(calls),
    onOpenChange: (open) => changes.push(open)
  });
  const dialog = root.root.findByProps({ role: "dialog" });

  act(() =>
    dialog.props.onKeyDown({
      key: "Escape",
      preventDefault: () => {
        prevented += 1;
      },
      stopPropagation: () => {
        stopped += 1;
      }
    })
  );

  expect(calls).toEqual([]);
  expect(changes).toEqual([false]);
  expect(prevented).toBe(1);
  expect(stopped).toBe(1);
  root.unmount();
});

test("explains no results and suggests a conversation search, without a live region", () => {
  const root = renderPalette();
  typeQuery(root, "zzzz");

  expect(items(root)).toHaveLength(0);
  expect(root.root.findByType("input").props["aria-activedescendant"]).toBeUndefined();

  // Nothing may fire on every keystroke: the empty state is static text and the
  // result count lives in the decorative footer.
  expect(root.root.findAllByProps({ role: "status" })).toHaveLength(0);
  expect(root.root.findAllByProps({ "aria-live": "polite" })).toHaveLength(0);
  expect(root.root.findAllByProps({ "aria-live": "assertive" })).toHaveLength(0);

  const empty = root.root.findByProps({ "data-testid": "m1-command-empty" });
  expect(empty.props["aria-live"]).toBe("off");
  expect(textContent(empty)).toContain("No matches for “zzzz”.");
  // The hint names both sources the search now covers.
  expect(textContent(empty)).toContain("from a thread");
  expect(textContent(empty)).toContain("project name");

  // Nothing was found, so there is no count line either.
  expect(root.root.findAllByProps({ "data-testid": "m1-command-count" })).toHaveLength(0);

  root.unmount();
});

test("the combobox reports collapsed whenever the list holds no results", () => {
  const root = renderPalette();
  const expanded = () => root.root.findByType("input").props["aria-expanded"];

  expect(items(root).length).toBeGreaterThan(0);
  expect(expanded()).toBe("true");

  typeQuery(root, "zzzz");
  expect(items(root)).toHaveLength(0);
  expect(expanded()).toBe("false");

  typeQuery(root, "markdown");
  expect(items(root).length).toBeGreaterThan(0);
  expect(expanded()).toBe("true");

  root.unmount();
});

test("selects a chat by click and closes", () => {
  const selected: string[] = [];
  const changes: boolean[] = [];
  const root = renderPalette({
    onSelectConversation: (id) => selected.push(id),
    onOpenChange: (open) => changes.push(open)
  });

  const chat = items(root).find((item) => item.props["data-id"] === "chat-1");
  act(() => chat?.props.onClick());

  expect(selected).toEqual(["chat-1"]);
  expect(changes).toEqual([false]);
  root.unmount();
});

const projects: ProjectSummary[] = [
  { id: "pilot", name: "Pilot renewal", chatCount: 3 },
  { id: "atlas", name: "Atlas", chatCount: 1 },
  { id: "reading", name: "Reading list", chatCount: 0 }
];

test("keeps projects out of the resting view and searches them by name", () => {
  const root = renderPalette({ projects });

  // No query: five recent chats, no projects, no count line.
  expect(itemIds(root).some((id) => id === "pilot" || id === "atlas")).toBe(false);
  expect(
    root.root
      .findAllByProps({ role: "group" })
      .map((group) => textContent(root.root.findByProps({ id: group.props["aria-labelledby"] })))
  ).toEqual(["Commands", "Threads"]);

  typeQuery(root, "pilot");
  expect(itemIds(root)).toEqual(["pilot"]);

  root.unmount();
});

test("a project row shows its chat count and opens the project", () => {
  const opened: string[] = [];
  const changes: boolean[] = [];
  const root = renderPalette({
    projects,
    onSelectProject: (id) => opened.push(id),
    onOpenChange: (open) => changes.push(open)
  });

  typeQuery(root, "pilot");
  const row = items(root).find((item) => item.props["data-id"] === "pilot");
  expect(row).toBeDefined();
  expect(textContent(row!)).toContain("Pilot renewal");
  expect(textContent(row!)).toContain("3 threads");

  act(() => row?.props.onClick());
  expect(opened).toEqual(["pilot"]);
  expect(changes).toEqual([false]);

  root.unmount();
});

test("a project with one chat says chat, not chats", () => {
  const root = renderPalette({ projects });
  typeQuery(root, "atlas");

  const row = items(root).find((item) => item.props["data-id"] === "atlas");
  expect(textContent(row!)).toContain("1 thread");
  expect(textContent(row!)).not.toContain("1 threadss");

  root.unmount();
});

test("ranks a project whose name leads above one that only contains the query", () => {
  const root = renderPalette({
    projects: [
      { id: "renewal", name: "Renewal notes", chatCount: 0 },
      { id: "notes", name: "Notes archive", chatCount: 0 }
    ]
  });

  typeQuery(root, "note");
  // Projects sit between the commands and the chats, both names in order.
  expect(itemIds(root).slice(0, 2)).toEqual(["notes", "renewal"]);

  root.unmount();
});

test("orders equally-leading projects by their newest live chat", () => {
  const activity: ConversationRecord[] = [
    { ...makeRecord("chat-old", "Handoff plan", "2026-11-20T12:00:00.000Z"), projectId: "old" },
    { ...makeRecord("chat-new", "Handoff review", "2026-11-29T12:00:00.000Z"), projectId: "new" },
    {
      ...makeRecord("chat-archived", "Handoff archive", "2026-11-30T12:00:00.000Z"),
      projectId: "old",
      archivedAt: "2026-11-30T13:00:00.000Z"
    }
  ];

  const root = renderPalette({
    projects: [
      { id: "old", name: "Handoff old", chatCount: 1 },
      { id: "new", name: "Handoff new", chatCount: 1 }
    ],
    records: activity
  });

  typeQuery(root, "handoff");
  // Both names lead; the newer live chat wins. An archived chat is not activity.
  expect(itemIds(root).slice(0, 2)).toEqual(["new", "old"]);

  root.unmount();
});

test("moves with arrows through commands, projects, and conversations", () => {
  const selected: string[] = [];
  const root = renderPalette({
    projects: [
      { id: "nest", name: "Nest", chatCount: 1 },
      { id: "other", name: "Nest two", chatCount: 0 }
    ],
    records: [makeRecord("chat-new", "New direction", "2026-11-30T13:00:00.000Z")],
    onSelectConversation: (id) => selected.push(id)
  });

  typeQuery(root, "ne");
  const ids = itemIds(root);
  expect(ids).toEqual(["new-chat", "nest", "other", "chat-new"]);

  // Commands first, then projects, then conversations: one arrow crosses each
  // group without stopping at a label.
  for (let step = 0; step < 3; step += 1) press(root, "ArrowDown");
  expect(root.root.findByType("input").props["aria-activedescendant"]).toBe(
    items(root)[3]?.props.id
  );

  press(root, "Enter");
  expect(selected).toEqual(["chat-new"]);

  root.unmount();
});

test("counts results under the input only for a search that found chats or projects", () => {
  const root = renderPalette({ projects });
  const count = () => root.root.findAllByProps({ "data-testid": "m1-command-count" });

  expect(count()).toHaveLength(0);

  typeQuery(root, "markdown");
  expect(count()).toHaveLength(1);
  expect(textContent(count()[0]!)).toBe("1 result");

  typeQuery(root, "pilot");
  expect(textContent(count()[0]!)).toBe("1 result");

  // A query that only matches commands is not a finder result.
  typeQuery(root, "settings");
  expect(count()).toHaveLength(0);

  typeQuery(root, "zzzz");
  expect(count()).toHaveLength(0);

  root.unmount();
});

test("renders nothing while closed", () => {
  const root = renderPalette({ open: false });
  expect(root.toJSON()).toBeNull();
  root.unmount();
});

test("focuses the combobox when opened from closed", () => {
  const focused: string[] = [];
  let root!: ReactTestRenderer;
  act(() => {
    root = create(paletteElement({ open: false }), {
      createNodeMock: (element) =>
        element.type === "input"
          ? ({ focus: () => focused.push("input") } as unknown as HTMLElement)
          : null
    });
  });

  act(() => {
    root.update(paletteElement({ open: true }));
  });

  expect(focused).toEqual(["input"]);
  root.unmount();
});

test("restores focus when reopened during exit", () => {
  const focused: string[] = [];
  const inert = new Set<string>();
  const rootNode = {
    setAttribute: (name: string) => inert.add(name),
    removeAttribute: (name: string) => inert.delete(name),
    contains: () => false
  };
  let root!: ReactTestRenderer;
  act(() => {
    root = create(paletteElement({ open: true }), {
      createNodeMock: (element) => {
        if (element.props["data-m1-portal"] !== undefined) {
          return rootNode as unknown as HTMLElement;
        }
        if (element.type === "input") {
          return {
            focus: () => focused.push(inert.has("inert") ? "blocked" : "input")
          } as unknown as HTMLElement;
        }
        return null;
      }
    });
  });
  focused.length = 0;

  act(() => {
    root.update(paletteElement({ open: false }));
  });
  expect(inert.has("inert")).toBe(true);

  act(() => {
    root.update(paletteElement({ open: true }));
  });
  expect(focused).toEqual(["input"]);
  expect(inert.has("inert")).toBe(false);
  root.unmount();
});

test("holds a closing frame then unmounts", async () => {
  const root = renderPalette();
  expect(root.toJSON()).not.toBeNull();

  act(() => {
    root.update(paletteElement({ open: false }));
  });

  const panel = root.root.findByProps({ "data-testid": "m1-command-palette" });
  expect(panel.props["data-state"]).toBe("closed");
  expect(panel.props["aria-hidden"]).toBe(true);
  expect(panel.props.className).toContain("animate-out");
  expect(panel.props.className).toContain("pointer-events-none");
  const scrim = root.root.findAllByProps({ "data-m1-portal": true })[0]!;
  expect(scrim.props["aria-hidden"]).toBe(true);
  expect(scrim.props.className).toContain("animate-out");

  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 250));
  });
  expect(root.toJSON()).toBeNull();
  root.unmount();
});

test("closes and reopens immediately", async () => {
  const root = renderPalette();

  act(() => {
    root.update(paletteElement({ open: false }));
  });
  act(() => {
    root.update(paletteElement({ open: true }));
  });

  const overlay = root.root.findAllByProps({ "data-m1-portal": true })[0]!;
  expect(overlay.props["data-state"]).toBe("open");
  expect(overlay.props.className).not.toContain("animate-in");
  expect(root.root.findAllByProps({ "data-testid": "m1-command-palette" }).length).toBe(1);
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 250));
  });
  expect(root.root.findAllByProps({ "data-testid": "m1-command-palette" }).length).toBe(1);
  root.unmount();
});

test("option rows refine their tint at the press timing", () => {
  const root = renderPalette();
  const item = root.root.findAllByProps({ "data-testid": "m1-command-item" })[0]!;
  expect(item.props.className).toContain("transition-colors");
  expect(item.props.className).toContain("duration-120");
  expect(item.props.className).toContain("ease-m1-out");
  root.unmount();
});
