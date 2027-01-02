import { expect, test } from "bun:test";
import { useState, type ReactElement } from "react";
import { act, create, type ReactTestInstance, type ReactTestRenderer } from "react-test-renderer";
import { Check, X } from "lucide-react";
import type { ConversationRecord, ProjectRecord } from "./conversationStore";
import { conversationRepositoryFor, createEvoluConversationRepository } from "./evoluConversations";
import { PROJECT_NAME_MAX_LENGTH, type M1Evolu } from "./evoluSchema";
import { CONVERSATION_DRAG_TYPE, M1Sidebar, type M1SidebarProps } from "./M1Sidebar";
import { createMessage, newConversation, titleFromPrompt } from "./session";

function recordAt(id: string, activity: Date, text = id): ConversationRecord {
  return {
    id,
    title: id,
    model: "gpt-oss-120b",
    createdAt: activity.toISOString(),
    messages: [
      {
        id: `${id}-user`,
        conversationId: id,
        role: "user",
        text,
        createdAt: activity.toISOString(),
        deviceId: "device",
        status: "complete"
      }
    ]
  };
}

const record = recordAt("conversation-1", new Date(2026, 10, 30, 9, 0));

/** Fixture data only: a titled record whose messages are the given lines. */
function recordWith(
  id: string,
  title: string,
  activity: Date,
  texts: readonly string[] = []
): ConversationRecord {
  return {
    id,
    title,
    model: "gpt-oss-120b",
    createdAt: activity.toISOString(),
    messages: texts.map((text, index) => ({
      id: `${id}-m${index}`,
      conversationId: id,
      role: "user",
      text,
      createdAt: new Date(activity.getTime() + index * 1000).toISOString(),
      deviceId: "device",
      status: "complete"
    }))
  };
}

type FocusNode = {
  readonly id: string;
  focus: () => void;
  contains: (node: unknown) => boolean;
  querySelector: () => null;
  querySelectorAll: (selector: string) => readonly { focus: () => void }[];
};

/**
 * react-test-renderer has no DOM, so host refs are explicit mocks. Recording
 * `focus()` is enough to assert that the sidebar moves focus itself instead of
 * relying on tab order.
 */
function focusRecorder(focused: string[]) {
  const nodes: FocusNode[] = [];

  return (element: ReactElement): FocusNode => {
    const props = element.props as Record<string, unknown>;
    // `data-testid` wins over the accessible name here, so a control that
    // carries one is recorded by it.
    const id =
      (props["data-testid"] as string | undefined) ??
      (props["aria-label"] as string | undefined) ??
      (typeof element.type === "string" ? element.type : "node");
    const node: FocusNode = {
      id,
      focus: () => focused.push(id),
      contains: (candidate) => candidate === node,
      querySelector: () => null,
      // Only ref-carrying hosts get a mock, so the confirm buttons and the
      // drawer's first/last controls are represented here in DOM order.
      querySelectorAll: (selector) => {
        if (!selector.includes("button")) return [];
        if (props.role === "alertdialog") {
          // Name the buttons the way the dialog itself does, so a project
          // confirmation is distinguishable from a conversation one.
          const label = typeof props["aria-label"] === "string" ? props["aria-label"] : "";
          const forProject = label.startsWith("Delete project");
          const confirm = forProject ? "m1-sidebar-project-delete-confirm" : "m1-delete-confirm";
          const cancel = forProject
            ? "m1-sidebar-project-delete-cancel"
            : "m1-delete-confirm-cancel";
          return [
            { id: confirm, focus: () => focused.push(confirm) },
            { id: cancel, focus: () => focused.push(cancel) }
          ];
        }
        if (props.role === "dialog") {
          return [
            { id: "Close sidebar", focus: () => focused.push("Close sidebar") },
            { id: "Account and settings", focus: () => focused.push("Account and settings") }
          ];
        }
        return [];
      }
    };
    nodes.push(node);
    return node;
  };
}

function props(overrides: Partial<M1SidebarProps> = {}): M1SidebarProps {
  return {
    records: [record],
    activeId: record.id,
    loading: false,
    compact: false,
    open: false,
    collapsed: false,
    busy: false,
    onToggleCollapsed: () => {},
    onOpenDrawer: () => {},
    onCloseDrawer: () => {},
    onNewChat: () => {},
    onSelectConversation: () => {},
    onDeleteConversation: () => {},
    accountEmail: "person@example.test",
    statusTone: "ok",
    statusLabel: "Saved on this device",
    onOpenSettings: () => {},
    onOpenCommandPalette: () => {},
    shortcutLabel: "⌘K",
    onStop: () => {},
    ...overrides
  };
}

function renderSidebar(
  overrides: Partial<M1SidebarProps> = {},
  focused: string[] = []
): ReactTestRenderer {
  let root!: ReactTestRenderer;
  act(() => {
    root = create(<M1Sidebar {...props(overrides)} />, {
      createNodeMock: focusRecorder(focused)
    });
  });
  return root;
}

async function waitForExit(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 250));
  });
}

function button(root: ReactTestRenderer, label: string) {
  return root.root.findAllByType("button").find((node) => node.props["aria-label"] === label);
}

function visibleText(instance: import("react-test-renderer").ReactTestInstance): string {
  return instance.children
    .map((child) => (typeof child === "string" ? child : visibleText(child)))
    .join(" ");
}

/**
 * A minimal Evolu stand-in: three in-memory tables and the query methods the
 * repository uses. Enough to exercise the real repository, including its
 * project list and writes, without a database or a relay.
 */
function repositoryHarness(): {
  evolu: M1Evolu;
  repository: ReturnType<typeof createEvoluConversationRepository>;
} {
  type Row = Record<string, unknown>;
  const tables: { conversation: Row[]; message: Row[]; project: Row[] } = {
    conversation: [],
    message: [],
    project: []
  };
  const rowsFor = (query: unknown): Row[] => {
    const sql = String(query);
    if (sql.includes("project")) return tables.project;
    return sql.includes("message") ? tables.message : tables.conversation;
  };
  const evolu = {
    upsert(table: keyof typeof tables, values: Row, options?: { onSuccess?: () => void }) {
      tables[table].push({
        ...values,
        createdAt: new Date().toISOString(),
        updatedAt: null,
        isDeleted: 0,
        ownerId: "owner"
      });
      options?.onSuccess?.();
      return { id: values.id };
    },
    update(table: keyof typeof tables, values: Row, options?: { onSuccess?: () => void }) {
      Object.assign(tables[table].find((row) => row.id === values.id) ?? {}, values);
      options?.onSuccess?.();
      return { id: values.id };
    },
    async loadQuery(query: unknown) {
      return rowsFor(query);
    },
    getQueryRows(query: unknown) {
      return rowsFor(query);
    },
    subscribeQuery() {
      return () => () => {};
    }
  } as unknown as M1Evolu;
  return { evolu, repository: createEvoluConversationRepository(evolu) };
}

test("renders the mobile drawer as a modal dialog and focuses its close control", () => {
  const focused: string[] = [];
  const root = renderSidebar({ compact: true, open: true }, focused);

  const drawer = root.root.findByProps({ "data-testid": "m1-sidebar" });
  expect(drawer.props.role).toBe("dialog");
  expect(drawer.props["aria-modal"]).toBe("true");
  expect(drawer.props["aria-label"]).toBe("Thread history");
  expect(drawer.props["data-m1-app"]).toBe(true);
  expect(focused).toContain("Close sidebar");

  // The compact header closes with X, not the desktop collapse glyph.
  expect(button(root, "Close sidebar")?.props.children.type).toBe(X);

  root.unmount();

  const closed = renderSidebar({ compact: true, open: false });
  expect(closed.root.findAllByProps({ "data-testid": "m1-sidebar" })).toHaveLength(0);
  closed.unmount();
});

test("plays the compact drawer exit before it unmounts", async () => {
  const root = renderSidebar({ compact: true, open: true });

  const opening = root.root.findByProps({ "data-testid": "m1-sidebar" });
  expect(opening.props.className).toContain("animate-in");
  expect(opening.props.className).toContain("slide-in-from-left-full");

  act(() => {
    root.update(<M1Sidebar {...props({ compact: true, open: false })} />);
  });

  // Still mounted: the exit needs a surface to animate.
  const closing = root.root.findByProps({ "data-testid": "m1-sidebar" });
  expect(closing.props.className).toContain("animate-out");
  expect(closing.props.className).toContain("slide-out-to-left-full");

  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 250));
  });

  expect(root.root.findAllByProps({ "data-testid": "m1-sidebar" })).toHaveLength(0);
  root.unmount();
});

test("does not replay the drawer entrance when reopened mid-exit", () => {
  const root = renderSidebar({ compact: true, open: true });

  act(() => {
    root.update(<M1Sidebar {...props({ compact: true, open: false })} />);
  });
  act(() => {
    root.update(<M1Sidebar {...props({ compact: true, open: true })} />);
  });

  const drawer = root.root.findByProps({ "data-testid": "m1-sidebar" });
  expect(drawer.props.className).not.toContain("animate-in");
  expect(drawer.props.className).not.toContain("animate-out");
  root.unmount();
});

test("an edge swipe in the open zone waits for release, then animates open", () => {
  const originalWindow = Reflect.get(globalThis, "window");
  const listeners = new Map<string, Set<(event: unknown) => void>>();
  const fakeWindow = {
    innerWidth: 390,
    matchMedia: () => ({ matches: false }),
    addEventListener: (type: string, listener: (event: unknown) => void) => {
      const bucket = listeners.get(type) ?? new Set();
      bucket.add(listener);
      listeners.set(type, bucket);
    },
    removeEventListener: (type: string, listener: (event: unknown) => void) => {
      listeners.get(type)?.delete(listener);
    },
    getComputedStyle: () => ({ transform: "none" })
  };
  const dispatch = (type: string, event: Record<string, unknown>) => {
    act(() => {
      for (const listener of [...(listeners.get(type) ?? [])]) listener(event);
    });
  };
  const pointer = (x: number, y: number, timeStamp: number) => ({
    pointerId: 1,
    pointerType: "touch",
    button: 0,
    isPrimary: true,
    clientX: x,
    clientY: y,
    timeStamp,
    target: null,
    defaultPrevented: false,
    cancelable: true,
    preventDefault: () => {}
  });
  let openings = 0;
  function Harness() {
    const [open, setOpen] = useState(false);
    return (
      <M1Sidebar
        {...props({
          compact: true,
          open,
          onOpenDrawer: () => {
            openings += 1;
            setOpen(true);
          }
        })}
      />
    );
  }

  Reflect.set(globalThis, "window", fakeWindow);
  try {
    let root!: ReactTestRenderer;
    act(() => {
      root = create(<Harness />, { createNodeMock: focusRecorder([]) });
    });

    dispatch("pointerdown", pointer(40, 200, 1000));
    dispatch("pointermove", pointer(70, 200, 1030));

    // Threshold then animate: nothing mounts while the finger is still down.
    expect(root.root.findAllByProps({ "data-testid": "m1-sidebar" })).toHaveLength(0);
    expect(openings).toBe(0);

    dispatch("pointerup", pointer(70, 200, 1060));
    expect(openings).toBe(1);
    const committed = root.root.findByProps({ "data-testid": "m1-sidebar" });
    expect(committed.props["aria-modal"]).toBe("true");
    expect(committed.props.className).toContain("animate-in");
    expect(committed.props.className).toContain("slide-in-from-left-full");

    act(() => root.unmount());
  } finally {
    if (originalWindow === undefined) Reflect.deleteProperty(globalThis, "window");
    else Reflect.set(globalThis, "window", originalWindow);
  }
});

test("traps Tab inside the mobile drawer and closes it on Escape", () => {
  const focused: string[] = [];
  let closed = 0;
  const root = renderSidebar(
    { compact: true, open: true, onCloseDrawer: () => (closed += 1) },
    focused
  );
  const drawer = root.root.findByProps({ "data-testid": "m1-sidebar" });
  const keyDown = drawer.props.onKeyDown as (event: {
    key: string;
    shiftKey: boolean;
    preventDefault: () => void;
    stopPropagation: () => void;
  }) => void;

  act(() => {
    keyDown({ key: "Tab", shiftKey: false, preventDefault: () => {}, stopPropagation: () => {} });
  });
  expect(focused.at(-1)).toBe("Close sidebar");

  act(() => {
    keyDown({ key: "Tab", shiftKey: true, preventDefault: () => {}, stopPropagation: () => {} });
  });
  expect(focused.at(-1)).toBe("Account and settings");

  act(() => {
    keyDown({
      key: "Escape",
      shiftKey: false,
      preventDefault: () => {},
      stopPropagation: () => {}
    });
  });
  expect(closed).toBe(1);

  root.unmount();
});

test("keeps 44px hit areas and one width source for the rail and the drawer", () => {
  const root = renderSidebar();

  const aside = root.root.findByProps({ "data-testid": "m1-sidebar" });
  expect(aside.props.className).toContain("w-[var(--m1-sidebar-w)]");
  expect(aside.props["data-m1-app"]).toBe(true);

  const row = root.root.findByProps({ "data-testid": "m1-sidebar-row" });
  expect(row.props.className).toContain("min-h-11");
  expect(row.props.className).toContain("md:min-h-8");

  // The phone keeps the kebab's 44px rail out of the title. The cap is the
  // default; only a hover-capable desktop releases it, because only there does
  // the kebab wait for hover instead of sitting on the row at all times.
  const title = root.root.findByProps({ "data-testid": "m1-sidebar-row-title" });
  expect(title.parent?.props.className).toContain("max-w-[calc(100%-2.5rem)]");
  expect(title.parent?.props.className).toContain("[@media(hover:hover)]:md:max-w-none");

  const kebab = button(root, `Thread actions for ${record.title}`);
  expect(kebab?.props.className).toContain("h-11");
  expect(kebab?.props.className).toContain("w-11");

  const collapse = button(root, "Collapse sidebar");
  expect(collapse?.props.className).toContain("after:h-11");
  expect(collapse?.props.className).toContain("after:w-11");
  expect(collapse?.props.className).toContain("md:h-6");

  const newChat = root.root.findByProps({ "data-testid": "m1-new-chat" });
  expect(newChat.props.className).toContain("h-11");
  expect(newChat.props.className).toContain("md:h-8");

  root.unmount();

  // The drawer is the same surface at the same width. The small-screen guard
  // leaves a 44px strip of scrim, so the tap target that dismisses the drawer
  // never falls under the repository's own minimum.
  const drawer = renderSidebar({ compact: true, open: true });
  const panel = drawer.root.findByProps({ "data-testid": "m1-sidebar" });
  expect(panel.props.className).toContain("w-[var(--m1-sidebar-w)]");
  expect(panel.props.className).toContain("max-w-[calc(100vw-44px)]");
  drawer.unmount();
});

test("New thread uses the quiet selected wash only while its own surface is on screen", () => {
  const inactive = renderSidebar({ activeId: "conversation-1" });
  const inactiveButton = inactive.root.findByProps({ "data-testid": "m1-new-chat" });
  const inactiveTokens = new Set((inactiveButton.props.className as string).split(/\s+/));
  expect(inactiveButton.props["aria-current"]).toBeUndefined();
  expect(inactiveButton.props["data-active"]).toBeUndefined();
  expect(inactiveTokens.has("bg-transparent")).toBe(true);
  expect(inactiveTokens.has("text-m1-ink-2")).toBe(true);
  expect(inactiveTokens.has("bg-m1-signal-soft")).toBe(false);
  expect(inactiveTokens.has("bg-m1-signal")).toBe(false);
  expect(inactiveTokens.has("border")).toBe(false);
  inactive.unmount();

  const active = renderSidebar({ activeId: null, newChatActive: true });
  const activeButton = active.root.findByProps({ "data-testid": "m1-new-chat" });
  const activeTokens = new Set((activeButton.props.className as string).split(/\s+/));
  expect(activeButton.props["aria-current"]).toBe("page");
  expect(activeButton.props["data-active"]).toBe("true");
  expect(activeTokens.has("bg-m1-signal-soft")).toBe(true);
  expect(activeTokens.has("text-m1-ink")).toBe(true);
  expect(activeTokens.has("bg-m1-signal")).toBe(false);
  expect(activeTokens.has("text-m1-on-signal")).toBe(false);
  expect(activeTokens.has("border")).toBe(false);
  active.unmount();
});

test("the sidebar wordmark starts a new thread from chat and settings", () => {
  let newChats = 0;
  const onNewChat = () => {
    newChats += 1;
  };
  const root = renderSidebar({ onNewChat });
  const wordmark = root.root.findByProps({ "data-testid": "m1-sidebar-wordmark" });
  expect(wordmark.findByProps({ "aria-label": "Cottage" })).toBeDefined();
  expect(wordmark.props["aria-label"]).toBe("Cottage, new thread");
  expect(wordmark.props.className).toContain("min-h-11");
  expect(wordmark.props.className).toContain("md:min-h-8");
  act(() => {
    wordmark.props.onClick();
  });
  expect(newChats).toBe(1);
  root.unmount();

  const settings = renderSidebar({
    onNewChat,
    settings: { active: "data", onSelect: () => {}, onBack: () => {} }
  });
  act(() => {
    settings.root.findByProps({ "data-testid": "m1-sidebar-wordmark" }).props.onClick();
  });
  expect(newChats).toBe(2);
  settings.unmount();
});

test("the desktop rail is a flush column and the phone drawer shares its surface", () => {
  const tokensOf = (className: string): Set<string> => new Set(className.split(/\s+/));

  const expanded = renderSidebar();
  const aside = expanded.root.findByProps({ "data-testid": "m1-sidebar" });
  const asideTokens = tokensOf(aside.props.className as string);
  // The aside is the whole column: full height, one right hairline, one fill.
  expect(asideTokens.has("h-full")).toBe(true);
  expect(asideTokens.has("border-r")).toBe(true);
  expect(asideTokens.has("border-m1-line")).toBe(true);
  expect(asideTokens.has("bg-m1-rail")).toBe(true);
  expect(asideTokens.has("dark:bg-m1-surface")).toBe(true);
  // No gutter, radius or shadow: the card is gone.
  expect(asideTokens.has("p-4")).toBe(false);
  expect(asideTokens.has("rounded-m1-md")).toBe(false);
  expect(asideTokens.has("shadow-m1-rail")).toBe(false);
  expect(expanded.root.findAllByProps({ "data-testid": "m1-sidebar-card" })).toHaveLength(0);

  // Content sits 16 px from the window edge; the row pill 8 px inside it.
  const nav = expanded.root.findByProps({ "aria-label": "Threads" });
  expect(tokensOf(nav.props.className as string).has("px-4")).toBe(true);
  const list = expanded.root.findByProps({ "data-testid": "m1-sidebar-list" });
  expect(tokensOf(list.props.className as string).has("px-2")).toBe(true);

  const footer = expanded.root.findAllByType("footer")[0]!;
  const footerTokens = tokensOf(footer.props.className as string);
  expect(footerTokens.has("px-6")).toBe(true);
  expect(footerTokens.has("pb-4")).toBe(true);

  expanded.unmount();

  // Collapsed: the same flush 64 px column, no 8 px gutter or 48 px card.
  const collapsed = renderSidebar({ collapsed: true });
  const railRoot = collapsed.root.findByProps({ "data-testid": "m1-sidebar" });
  const railRootTokens = tokensOf(railRoot.props.className);
  expect(railRootTokens.has("w-16")).toBe(true);
  expect(railRootTokens.has("border-r")).toBe(true);
  expect(railRootTokens.has("bg-m1-rail")).toBe(true);
  expect(railRootTokens.has("p-2")).toBe(false);

  const collapsedRail = collapsed.root.findByProps({ "data-testid": "m1-sidebar-rail" });
  const collapsedTokens = tokensOf(collapsedRail.props.className);
  expect(collapsedTokens.has("rounded-m1-md")).toBe(false);
  expect(collapsedTokens.has("border")).toBe(false);
  expect(collapsedTokens.has("shadow-m1-rail")).toBe(false);
  collapsed.unmount();

  // The peeked history is the column's second face: full height at the rail's
  // right hairline, no radius, the same fill, and no overlay shadow.
  const peeked = renderSidebar({ collapsed: true });
  act(() => {
    peeked.root.findByProps({ "data-testid": "m1-sidebar" }).props.onFocusCapture();
  });
  const peekTokens = tokensOf(
    peeked.root.findByProps({ "data-testid": "m1-sidebar-peek" }).props.className
  );
  expect(peekTokens.has("inset-y-0")).toBe(true);
  expect(peekTokens.has("left-[calc(100%_+_1px)]")).toBe(true);
  expect(peekTokens.has("border-r")).toBe(true);
  expect(peekTokens.has("rounded-m1-md")).toBe(false);
  expect(peekTokens.has("shadow-m1-dialog")).toBe(false);
  expect(peekTokens.has("dark:bg-m1-surface")).toBe(true);
  peeked.unmount();

  // The phone drawer is full-bleed with its own hairline and the same insets.
  const drawer = renderSidebar({ compact: true, open: true });
  expect(drawer.root.findAllByProps({ "data-testid": "m1-sidebar-card" })).toHaveLength(0);
  const drawerNav = drawer.root.findByProps({ "aria-label": "Threads" });
  const drawerPanel = drawerNav.parent!;
  const drawerTokens = tokensOf(drawerPanel.props.className as string);
  expect(drawerTokens.has("border-r")).toBe(true);
  expect(drawerTokens.has("bg-m1-rail")).toBe(true);
  expect(tokensOf(drawerNav.props.className as string).has("px-4")).toBe(true);
  const drawerFooter = drawer.root.findAllByType("footer")[0]!;
  expect(tokensOf(drawerFooter.props.className as string).has("px-6")).toBe(true);
  drawer.unmount();
});

test("the rail leaves the rem default to the token until a width is chosen", () => {
  const root = renderSidebar();

  const aside = root.root.findByProps({ "data-testid": "m1-sidebar" });
  // No inline width: `--m1-sidebar-w` is 17.5rem, so the default follows the
  // reader's text-size step instead of freezing at 280px.
  expect(aside.props.style).toBeUndefined();

  const resizer = root.root.findByProps({ "data-testid": "m1-sidebar-resizer" });
  expect(resizer.props["aria-valuenow"]).toBe(280);
  expect(resizer.props["aria-valuemax"]).toBe(420);

  root.unmount();
});

test("the desktop rail owns its width and the drawer keeps the token width", () => {
  const root = renderSidebar({ initialWidth: 360 });

  const aside = root.root.findByProps({ "data-testid": "m1-sidebar" });
  // One width source: the rail still reads the token, and the rail overrides
  // it on this element rather than forking a second width class.
  expect(aside.props.style).toEqual({ "--m1-sidebar-w": "360px" });

  const resizer = root.root.findByProps({ "data-testid": "m1-sidebar-resizer" });
  expect(resizer.props["aria-valuenow"]).toBe(360);

  // Keyboard resizes the rail itself: the state lives in the rail, so the
  // shell does not re-render the transcript to move a boundary.
  act(() => {
    resizer.props.onKeyDown({
      key: "ArrowLeft",
      shiftKey: false,
      preventDefault: () => {}
    });
  });
  const resized = root.root.findByProps({ "data-testid": "m1-sidebar" });
  expect(resized.props.style).toEqual({ "--m1-sidebar-w": "352px" });

  // Reset clears the stored preference instead of writing 280; the rail goes
  // back to the token, which is the rem default.
  act(() => {
    resizer.props.onKeyDown({
      key: "Enter",
      shiftKey: false,
      preventDefault: () => {}
    });
  });
  const reset = root.root.findByProps({ "data-testid": "m1-sidebar" });
  expect(reset.props.style).toBeUndefined();
  expect(
    root.root.findByProps({ "data-testid": "m1-sidebar-resizer" }).props["aria-valuenow"]
  ).toBe(280);

  root.unmount();

  // The phone drawer is not a column; resizing it is not an operation the
  // reader asked for, and its width is already bounded by the scrim.
  const drawer = renderSidebar({ compact: true, open: true, initialWidth: 360 });
  const panel = drawer.root.findByProps({ "data-testid": "m1-sidebar" });
  expect(panel.props.style).toBeUndefined();
  expect(drawer.root.findAllByProps({ "data-testid": "m1-sidebar-resizer" })).toHaveLength(0);
  drawer.unmount();
});

test("the collapsed rail opens history on focus, not on hover", () => {
  let paletteOpened = 0;
  const events: string[] = [];
  const focused: string[] = [];
  const root = renderSidebar(
    {
      collapsed: true,
      onToggleCollapsed: () => events.push("collapse"),
      onOpenCommandPalette: () => (paletteOpened += 1),
      onSelectConversation: (id) => events.push(`select:${id}`)
    },
    focused
  );

  // Folded, the column carries the rail controls and no headings or rows.
  expect(root.root.findAllByProps({ "data-testid": "m1-sidebar-group" })).toHaveLength(0);
  expect(root.root.findAllByProps({ "data-testid": "m1-sidebar-peek" })).toHaveLength(0);
  const rail = root.root.findByProps({ "data-testid": "m1-sidebar-rail" });
  expect(rail.findAllByType("button").map((node) => node.props["aria-label"])).toEqual([
    "Search threads and commands",
    "Open sidebar",
    "Account and settings"
  ]);

  // Hovering the rail does not open history. Only keyboard focus (and the
  // search control) may reveal the overlay, so a pointer passing over the rail
  // cannot cover the chat.
  expect(root.root.findByProps({ "data-testid": "m1-sidebar" }).props.onMouseEnter).toBeUndefined();
  expect(root.root.findAllByProps({ "data-testid": "m1-sidebar-peek" })).toHaveLength(0);

  // Focus peeks the panel beside the rail rather than in the layout, so the
  // chat keeps its width while the history is in reach.
  act(() => {
    root.root.findByProps({ "data-testid": "m1-sidebar" }).props.onFocusCapture();
  });
  const peek = root.root.findByProps({ "data-testid": "m1-sidebar-peek" });
  expect(peek.props["aria-label"]).toBe("Thread history");
  expect(peek.props.className).toContain("absolute");
  expect(peek.props.className).toContain("left-[calc(100%_+_1px)]");
  expect(peek.findAllByProps({ "data-testid": "m1-sidebar-row" }).length).toBeGreaterThan(0);

  // A conversation chosen inside the peek navigates the chat and dismisses the
  // panel, exactly as the pinned column does.
  act(() => {
    peek.findAllByProps({ "data-testid": "m1-sidebar-row" })[0]!.props.onClick();
  });
  expect(events).toContain(`select:${record.id}`);
  expect(root.root.findAllByProps({ "data-testid": "m1-sidebar-peek" })).toHaveLength(0);

  // Search opens the command palette, so the rail and the header share one
  // search surface rather than growing a second one.
  act(() => {
    root.root.findByProps({ "data-testid": "m1-sidebar-search" }).props.onClick();
  });
  expect(paletteOpened).toBe(1);
  expect(root.root.findAllByType("input")).toHaveLength(0);
  expect(root.root.findAllByProps({ "data-testid": "m1-sidebar-peek" })).toHaveLength(0);

  // Escape returns the rail to its two controls without touching the session.
  const peeked = root.root.findByProps({ "data-testid": "m1-sidebar" });
  act(() => {
    peeked.props.onKeyDown({ key: "Escape", preventDefault: () => {}, stopPropagation: () => {} });
  });
  expect(root.root.findAllByProps({ "data-testid": "m1-sidebar-peek" })).toHaveLength(0);

  act(() => {
    root.root
      .findByProps({ "data-testid": "m1-sidebar-rail" })
      .findAllByType("button")[1]!
      .props.onClick();
  });
  expect(events).toContain("collapse");

  root.unmount();
});

test("the account footer prints the email without a visible status line and opens the account menu", () => {
  const opened: Array<string | undefined> = [];
  const healthy = renderSidebar({
    onOpenSettings: (tab) => opened.push(tab),
    onOpenSecurity: () => {},
    onOpenHelp: () => {},
    onSignOut: () => {}
  });

  const avatar = healthy.root.findByProps({ "data-testid": "m1-account-avatar" });
  expect(avatar.props.className).toContain("h-7");
  expect(avatar.props.className).toContain("w-7");

  const status = healthy.root.findByProps({ "data-testid": "m1-account-status" });
  expect(status.props["aria-label"]).toBe("Saved on this device");
  expect(visibleText(status)).toBe("Saved on this device");
  expect(status.props.className).toBe("sr-only");
  expect(JSON.stringify(healthy.toJSON())).toContain("person@example.test");

  const trigger = button(healthy, "Account and settings");
  expect(trigger?.props["aria-haspopup"]).toBe("menu");
  expect(trigger?.props["aria-expanded"]).toBe(false);
  expect(trigger?.props["aria-describedby"]).toContain(status.props.id);

  act(() => {
    trigger?.props.onClick();
  });
  expect(opened).toEqual([]);
  expect(trigger?.props["aria-expanded"]).toBe(true);
  const menu = healthy.root.findByProps({ role: "menu" });
  expect(menu.props["aria-label"]).toBe("Account menu");
  expect(healthy.root.findAllByProps({ role: "menuitem" }).length).toBeGreaterThanOrEqual(4);
  // No identity row duplicates the trigger: menu content is items only.
  expect(healthy.root.findAllByProps({ "data-testid": "m1-account-menu-account" })).toHaveLength(0);
  expect(healthy.root.findAllByProps({ "data-testid": "m1-account-menu-status" })).toHaveLength(0);
  healthy.unmount();

  const failed = renderSidebar({ statusTone: "error", statusLabel: "Security check failed" });
  const failedStatus = failed.root.findByProps({ "data-testid": "m1-account-status" });
  expect(failedStatus.props["aria-label"]).toBe("Security check failed");
  expect(failedStatus.props.className).toBe("sr-only");
  failed.unmount();
});

test("the account menu is keyboard-driven and returns focus to its trigger", async () => {
  const focused: string[] = [];
  const root = renderSidebar(
    {
      onOpenSecurity: () => {},
      onOpenHelp: () => {},
      onSignOut: () => {}
    },
    focused
  );

  act(() => {
    button(root, "Account and settings")?.props.onClick();
  });
  // Opening focuses the first destination, not the trigger it came from.
  expect(focused.at(-1)).toBe("m1-account-menu-settings");

  const menu = root.root.findByProps({ role: "menu" });
  const items = [{ focus: () => focused.push("item-0") }, { focus: () => focused.push("item-1") }];
  act(() => {
    (menu.props.onKeyDown as (event: Record<string, unknown>) => void)({
      key: "ArrowDown",
      preventDefault: () => {},
      stopPropagation: () => {},
      currentTarget: { querySelectorAll: () => items }
    });
  });
  expect(focused.at(-1)).toBe("item-0");

  act(() => {
    (menu.props.onKeyDown as (event: Record<string, unknown>) => void)({
      key: "Escape",
      preventDefault: () => {},
      stopPropagation: () => {}
    });
  });
  expect(root.root.findByProps({ role: "menu" }).props["data-state"]).toBeUndefined();
  expect(focused.at(-1)).toBe("Account and settings");
  expect(root.root.findAllByProps({ "data-testid": "m1-account-menu" })).toHaveLength(1);
  await waitForExit();
  expect(root.root.findAllByProps({ role: "menu" })).toHaveLength(0);

  root.unmount();
});

test("the account avatar shows the provider photo and falls back to the monogram", () => {
  const root = renderSidebar({ accountImage: "https://lh3.googleusercontent.com/a/photo" });

  const avatar = root.root.findByProps({ "data-testid": "m1-account-avatar" });
  const photo = avatar.findByType("img");
  expect(photo.props.src).toBe("https://lh3.googleusercontent.com/a/photo");
  expect(photo.props.referrerPolicy).toBe("no-referrer");
  expect(photo.props.alt).toBe("");

  act(() => {
    (photo.props.onError as () => void)();
  });
  expect(
    root.root.findByProps({ "data-testid": "m1-account-avatar" }).findAllByType("img")
  ).toHaveLength(0);
  expect(visibleText(root.root.findByProps({ "data-testid": "m1-account-avatar" }))).toBe("P");

  root.unmount();
});

test("the account trigger keeps a full step between the avatar and the address", () => {
  const root = renderSidebar();

  expect(button(root, "Account and settings")?.props.className).toContain("gap-3");

  root.unmount();
});

test("the list is flat, keeps repository order, and invents no date heading", () => {
  const today = recordAt("today", new Date(2026, 10, 30, 9, 0));
  const yesterday = recordAt("yesterday", new Date(2026, 10, 29, 9, 0));
  const week = recordAt("week", new Date(2026, 10, 25, 9, 0));
  const older = recordAt("older", new Date(2026, 9, 1, 9, 0));
  const root = renderSidebar({ records: [older, today, week, yesterday], activeId: today.id });

  const list = root.root.findByProps({ "data-testid": "m1-sidebar-list" });
  expect(
    list.findAllByProps({ "data-testid": "m1-sidebar-row" }).map((row) => row.props["aria-label"])
  ).toEqual([
    `Open thread ${older.title}`,
    `Open thread ${today.title}`,
    `Open thread ${week.title}`,
    `Open thread ${yesterday.title}`
  ]);
  const chatGroups = root.root.findAllByProps({ "data-testid": "m1-sidebar-group" });
  expect(chatGroups.map((group) => group.props["data-group"])).toEqual(["chats"]);
  expect(visibleText(chatGroups[0]!.findByType("h2"))).toBe("Threads");
  const rendered = JSON.stringify(root.toJSON());
  expect(rendered).not.toContain("Recents");
  expect(rendered).not.toContain("Today");
  expect(rendered).not.toContain("Yesterday");
  expect(rendered).not.toContain("Previous 7 days");
  expect(rendered).not.toContain("Older");

  root.unmount();
});

test("keeps the Chats header action reachable when there are no conversations", () => {
  const empty = renderSidebar({ records: [], activeId: null });
  const emptyText = JSON.stringify(empty.toJSON());
  expect(emptyText).not.toContain("Today");
  expect(emptyText).not.toContain("Recents");
  expect(emptyText).not.toContain("No recent chats.");
  const groups = empty.root.findAllByProps({ "data-testid": "m1-sidebar-group" });
  expect(groups.map((group) => group.props["data-group"])).toEqual(["chats"]);
  expect(empty.root.findAllByProps({ "data-testid": "m1-sidebar-row" })).toHaveLength(0);
  expect(empty.root.findByProps({ "data-testid": "m1-sidebar-new-chat" })).toBeDefined();
  empty.unmount();

  const loading = renderSidebar({ records: [], activeId: null, loading: true });
  const nav = loading.root.findByProps({ "aria-label": "Threads" });
  expect(nav.props["aria-busy"]).toBe(true);
  expect(loading.root.findAllByProps({ "data-testid": "m1-sidebar-group" })).toHaveLength(0);
  expect(loading.root.findAllByProps({ "data-testid": "m1-sidebar-empty" })).toHaveLength(0);
  expect(JSON.stringify(loading.toJSON())).not.toContain("Today");
  loading.unmount();
});

test("the rail invents no placeholder rows while history opens", () => {
  // The shell's owner gate keeps this rail unmounted until the Evolu database
  // has opened, so a placeholder is drawn on a surface nobody can see — at
  // `h-7`, a height the real rows (`min-h-8 md:min-h-11`) never use. The wait
  // is reported through `aria-busy`; the rail does not invent rows for it.
  const states = [
    { loading: true, historyStatus: "loading" as const },
    { loading: true, historyStatus: "ready" as const },
    { loading: false, historyStatus: "loading" as const }
  ];

  for (const state of states) {
    const root = renderSidebar({ records: [], activeId: null, ...state });
    const nav = root.root.findByProps({ "aria-label": "Threads" });
    const placeholders = nav.findAll(
      (node) =>
        typeof node.props.className === "string" && node.props.className.includes("animate-pulse")
    );

    expect(nav.props["aria-busy"]).toBe(true);
    expect(placeholders).toHaveLength(0);
    expect(nav.findAllByProps({ "data-testid": "m1-sidebar-row" })).toHaveLength(0);
    expect(nav.findAllByProps({ "data-testid": "m1-sidebar-empty" })).toHaveLength(0);
    expect(visibleText(nav).trim()).toBe("");
    root.unmount();
  }
});

test("does not claim an empty history while it is loading or has failed", () => {
  const loading = renderSidebar({
    records: [],
    activeId: null,
    loading: false,
    historyStatus: "loading"
  });
  expect(loading.root.findAllByProps({ "data-testid": "m1-sidebar-empty" })).toHaveLength(0);
  expect(loading.root.findAllByProps({ "data-testid": "m1-sidebar-group" })).toHaveLength(0);
  loading.unmount();

  const failed = renderSidebar({ records: [], activeId: null, historyStatus: "error" });
  const nav = failed.root.findByProps({ "aria-label": "Threads" });
  expect(nav.findAllByProps({ "data-testid": "m1-sidebar-empty" })).toHaveLength(0);
  expect(nav.findAllByProps({ "data-testid": "m1-sidebar-group" })).toHaveLength(1);
  expect(visibleText(nav).trim()).toBe("Threads");
  expect(nav.findByProps({ "data-testid": "m1-sidebar-new-chat" })).toBeDefined();
  failed.unmount();
});

test("the search row opens the command palette and names its shortcut", () => {
  let paletteOpened = 0;
  const root = renderSidebar({ onOpenCommandPalette: () => (paletteOpened += 1) });

  expect(root.root.findAllByType("input")).toHaveLength(0);

  // Search is a visible row under the header, with its keycap always in view.
  const search = root.root.findByProps({ "data-testid": "m1-sidebar-search" });
  expect(search.props["aria-label"]).toBe("Search threads and commands");
  expect(search.props["aria-haspopup"]).toBe("dialog");
  expect(search.props["aria-keyshortcuts"]).toBe("Meta+K Control+K");
  expect(search.props.className).toContain("bg-m1-surface-2");
  expect(visibleText(search)).toContain("Search");
  expect(visibleText(search)).toContain("⌘K");
  const keycap = search.findByType("kbd");
  expect(keycap.props.className).toContain("border-m1-line");

  // The header keeps only the collapse control.
  const cluster = root.root.findByProps({ "data-testid": "m1-sidebar-header-actions" });
  expect(cluster.findAllByType("button").map((node) => node.props["aria-label"])).toEqual([
    "Collapse sidebar"
  ]);

  act(() => {
    search.props.onClick();
  });
  expect(paletteOpened).toBe(1);
  expect(root.root.findAllByType("input")).toHaveLength(0);
  root.unmount();
});

test("the phone drawer's search row omits the keyboard shortcut", () => {
  let paletteOpened = 0;
  const root = renderSidebar({
    compact: true,
    open: true,
    shortcutLabel: "Ctrl K",
    onOpenCommandPalette: () => (paletteOpened += 1)
  });

  const search = root.root.findByProps({ "data-testid": "m1-sidebar-search" });
  expect(search.props["aria-label"]).toBe("Search threads and commands");
  expect(search.props["aria-haspopup"]).toBe("dialog");
  expect(search.props["aria-keyshortcuts"]).toBeUndefined();
  expect(search.props.title).toBe("Search threads and commands");
  expect(visibleText(search)).toContain("Search");
  expect(visibleText(search)).not.toContain("Ctrl K");
  expect(search.findAllByType("kbd")).toHaveLength(0);

  act(() => {
    search.props.onClick();
  });
  expect(paletteOpened).toBe(1);
  root.unmount();
});

test("the busy strip stops the foreground reply without blocking switching", () => {
  let stopped = 0;
  const other = recordAt("other", new Date(2026, 10, 30, 8, 0));
  const root = renderSidebar(
    { busy: true, records: [record, other], onStop: () => (stopped += 1) },
    []
  );

  const strip = root.root.findByProps({ "data-testid": "m1-sidebar-busy" });
  expect(visibleText(strip).replace(/\s+/g, " ").trim()).toBe("Replying… Stop");

  const stop = root.root
    .findAllByType("button")
    .find((node) => visibleText(node).trim() === "Stop");
  act(() => {
    stop?.props.onClick();
  });
  expect(stopped).toBe(1);

  // Starting a thread and opening another row stay available while a reply
  // streams; the running row's own edits remain refused.
  expect(root.root.findByProps({ "data-testid": "m1-new-chat" }).props.disabled).toBeUndefined();
  const rows = root.root.findAllByProps({ "data-testid": "m1-sidebar-row" });
  expect(rows).toHaveLength(2);
  expect(rows.every((row) => row.props.disabled === undefined)).toBe(true);

  root.unmount();
});

test("disables the kebab while a reply streams and names the reason", () => {
  const root = renderSidebar({ busy: true });

  const kebab = button(root, `Thread actions for ${record.title}`);
  expect(kebab?.props.disabled).toBe(true);
  expect(kebab?.props.className).toContain("disabled:text-m1-disabled-ink");

  const describedBy = kebab?.props["aria-describedby"] as string | undefined;
  expect(describedBy).toBeDefined();
  const description = root.root.findByProps({ id: describedBy });
  expect(visibleText(description)).toContain("A reply is still arriving");
  expect(visibleText(description)).toContain("Stop it or wait");

  root.unmount();
});

test("a disabled kebab cannot open the menu or the delete confirmation", () => {
  const root = renderSidebar({ busy: true });

  const kebab = button(root, `Thread actions for ${record.title}`);
  act(() => {
    kebab?.props.onClick();
  });

  expect(root.root.findAllByProps({ role: "menu" })).toHaveLength(0);
  expect(root.root.findAllByProps({ role: "alertdialog" })).toHaveLength(0);

  root.unmount();
});

test("a reply starting over an open menu closes it and focuses Stop", async () => {
  const focused: string[] = [];
  const root = renderSidebar({}, focused);

  act(() => {
    button(root, `Thread actions for ${record.title}`)?.props.onClick();
  });
  expect(root.root.findAllByProps({ role: "menu" })).toHaveLength(1);

  act(() => {
    root.update(<M1Sidebar {...props({ busy: true })} />);
  });

  expect(focused.at(-1)).toBe("m1-sidebar-stop");
  expect(root.root.findByProps({ role: "menu" }).props["data-state"]).toBe("closed");
  await waitForExit();
  expect(root.root.findAllByProps({ role: "menu" })).toHaveLength(0);

  root.unmount();
});

test("a reply starting over the delete confirmation disables its confirm", () => {
  const focused: string[] = [];
  const root = renderSidebar({}, focused);

  act(() => {
    button(root, `Thread actions for ${record.title}`)?.props.onClick();
  });
  act(() => {
    button(root, `Delete ${record.title}`)?.props.onClick();
  });
  expect(focused.at(-1)).toBe("m1-delete-confirm-cancel");

  act(() => {
    root.update(<M1Sidebar {...props({ busy: true })} />);
  });

  const dialog = root.root.findByProps({ role: "alertdialog" });
  expect(root.root.findByProps({ "data-testid": "m1-delete-confirm" }).props.disabled).toBe(true);
  expect(
    root.root.findByProps({ "data-testid": "m1-delete-confirm-cancel" }).props.disabled
  ).toBeUndefined();
  expect(visibleText(dialog)).toContain("A reply is still arriving");
  // Focus stays on the safe default instead of dropping to BODY.
  expect(focused.at(-1)).toBe("m1-delete-confirm-cancel");

  root.unmount();
});

test("the delete confirmation tells the truth about erasure", () => {
  const root = renderSidebar();

  act(() => {
    button(root, `Thread actions for ${record.title}`)?.props.onClick();
  });
  act(() => {
    button(root, `Delete ${record.title}`)?.props.onClick();
  });

  const dialog = root.root.findByProps({ role: "alertdialog" });
  const describedBy = dialog.props["aria-describedby"] as string;
  const copy = visibleText(dialog.findByProps({ id: describedBy }))
    .replace(/\s+/g, " ")
    .trim();

  expect(copy).toBe("Delete this thread? An encrypted copy stays on our servers.");
  expect(copy).not.toContain("cannot be undone");
  expect(copy).not.toContain("local chat");

  root.unmount();
});

test("section headers expose New thread and New project actions", () => {
  let newChats = 0;
  const root = renderSidebar({
    records: [],
    projects: [],
    activeId: null,
    onNewChat: () => {
      newChats += 1;
    },
    onCreateProject: () => "new-project"
  });

  const newChat = root.root.findByProps({ "data-testid": "m1-sidebar-new-chat" });
  expect(newChat.props["aria-label"]).toBe("New thread");
  expect(newChat.props.className).toContain("h-11");
  expect(newChat.props.className).toContain("md:h-7");
  expect(newChat.props.className).toContain("md:group-hover/section:opacity-100");
  expect(newChat.props.className).toContain("[@media(hover:none)]:opacity-100");
  act(() => {
    newChat.props.onClick();
  });
  expect(newChats).toBe(1);

  // With no projects yet, the Projects header still exists and its action
  // opens the name field.
  const newProject = root.root.findByProps({ "data-testid": "m1-sidebar-new-project" });
  expect(newProject.props["aria-label"]).toBe("New project");
  act(() => {
    newProject.props.onClick();
  });
  expect(root.root.findByProps({ "data-testid": "m1-sidebar-project-name" })).toBeDefined();

  root.unmount();
});

test("project names share the section label rail", () => {
  const pilot = project("pilot", "Pilot");
  const root = renderSidebar({ records: [record], projects: [pilot], activeId: null });

  const toggle = root.root.findByProps({ "data-testid": "m1-sidebar-project-toggle" });
  expect(toggle.props.className).toContain("-left-2");
  expect(toggle.props.className).toContain("z-10");
  expect(toggle.props.className).toContain("after:h-11");
  expect(toggle.props.className).toContain("after:w-11");
  const open = root.root.findByProps({ "data-testid": "m1-sidebar-project-open" });
  expect(open.props.className).toContain("pl-2");

  root.unmount();
});

test("renders a quiet empty state inside the conversation nav", () => {
  const root = renderSidebar({ records: [], activeId: null });
  const nav = root.root.findByProps({ "aria-label": "Threads" });

  const empty = nav.findByProps({ "data-testid": "m1-sidebar-empty" });
  expect(visibleText(empty).replace(/\s+/g, " ").trim()).toBe("No threads yet");
  const groups = nav.findAllByProps({ "data-testid": "m1-sidebar-group" });
  expect(groups.map((group) => group.props["data-group"])).toEqual(["chats"]);

  root.unmount();
});

test("delete confirmation focuses Cancel, traps Tab, and restores the kebab", () => {
  const focused: string[] = [];
  const root = renderSidebar({}, focused);

  act(() => {
    button(root, `Thread actions for ${record.title}`)?.props.onClick();
  });
  act(() => {
    button(root, `Delete ${record.title}`)?.props.onClick();
  });

  const dialog = root.root.findByProps({ role: "alertdialog" });
  expect(dialog.props["aria-describedby"]).toBe("m1-delete-conversation-1-description");
  expect(focused.at(-1)).toBe("m1-delete-confirm-cancel");

  const keyDown = dialog.props.onKeyDown as (event: {
    key: string;
    shiftKey: boolean;
    preventDefault: () => void;
  }) => void;

  act(() => {
    keyDown({ key: "Tab", shiftKey: true, preventDefault: () => {} });
  });
  expect(focused.at(-1)).toBe("m1-delete-confirm-cancel");

  act(() => {
    keyDown({ key: "Tab", shiftKey: false, preventDefault: () => {} });
  });
  expect(focused.at(-1)).toBe("m1-delete-confirm");

  act(() => {
    dialog.props.onKeyDown({
      key: "Escape",
      shiftKey: false,
      preventDefault: () => {},
      stopPropagation: () => {}
    });
  });
  expect(root.root.findAllByProps({ role: "alertdialog" })).toHaveLength(0);
  expect(focused.at(-1)).toBe("m1-sidebar-row-kebab");

  root.unmount();
});

test("compact accounts open the menu without closing the drawer; a destination closes it in the shell", async () => {
  const calls: string[] = [];
  const root = renderSidebar({
    compact: true,
    open: true,
    onCloseDrawer: () => calls.push("close"),
    onOpenSettings: (tab) => calls.push(tab ?? "appearance")
  });

  act(() => {
    button(root, "Account and settings")?.props.onClick();
  });

  // The menu is an overlay inside the open drawer; choosing a destination is
  // what leaves it, and the shell owns that transition.
  expect(calls).toEqual([]);
  expect(root.root.findAllByProps({ role: "menu" })).toHaveLength(1);

  act(() => {
    root.root.findByProps({ "data-testid": "m1-account-menu-settings" }).props.onClick();
  });
  expect(calls).toEqual(["appearance"]);
  expect(root.root.findByProps({ "data-testid": "m1-account-menu" }).props["data-state"]).toBe(
    "closed"
  );
  await waitForExit();
  expect(root.root.findAllByProps({ role: "menu" })).toHaveLength(0);
  expect(root.root.findAllByType("a")).toHaveLength(0);

  root.unmount();
});

test("marks the active row and keeps long titles truncating", () => {
  const second = recordAt("conversation-2", new Date(2026, 10, 30, 10, 0));
  const long: ConversationRecord = {
    ...recordAt("conversation-3", new Date(2026, 10, 30, 11, 0)),
    title: "A very long conversation title that should truncate inside the rail"
  };
  const root = renderSidebar({ records: [record, second, long], activeId: second.id });

  const rows = root.root.findAllByProps({ "data-testid": "m1-sidebar-row" });
  expect(rows).toHaveLength(3);
  expect(rows[0]?.props["aria-current"]).toBeUndefined();
  expect(rows[1]?.props["aria-current"]).toBe("true");
  // Tokenise, so a variant such as `hover:bg-m1-signal-soft` cannot satisfy the
  // assertion for the selected fill. The selected branch must carry the plain
  // token itself, and weight is not part of the state: every row is 500.
  const selectedTokens = (rows[1]?.props.className as string).split(/\s+/);
  const idleTokens = (rows[0]?.props.className as string).split(/\s+/);
  expect(selectedTokens).toContain("bg-m1-signal-soft");
  expect(selectedTokens).toContain("font-medium");
  expect(selectedTokens).not.toContain("font-bold");
  expect(selectedTokens).not.toContain("font-semibold");
  expect(idleTokens).not.toContain("bg-m1-signal-soft");

  const titles = root.root.findAllByProps({ "data-testid": "m1-sidebar-row-title" });
  for (const title of titles) {
    expect(title.props.className).toContain("truncate");
  }
  // A truncated title must still be readable by a mouse user. `title` is set on
  // every row, including a short one whose text is already fully visible: the
  // attribute cannot be made conditional on rendered overflow, and a character
  // heuristic would withhold it from exactly the CJK and emoji titles that
  // truncate first. The accessible name stays "Open thread …".
  for (const row of rows) {
    expect(typeof row.props.title).toBe("string");
    expect(row.props.title.length).toBeGreaterThan(0);
  }
  expect(rows[2]?.props.title).toBe(long.title);
  expect(rows[2]?.props.className).toContain("min-w-0");

  root.unmount();
});

test("renames inline, trims and caps the title, and returns focus to the kebab", () => {
  const calls: Array<[string, string]> = [];
  const focused: string[] = [];
  const root = renderSidebar(
    {
      onRenameConversation: (id, title) => {
        calls.push([id, title]);
      }
    },
    focused
  );

  act(() => {
    button(root, `Thread actions for ${record.title}`)?.props.onClick();
  });
  expect(button(root, `Rename ${record.title}`)).toBeDefined();
  act(() => {
    button(root, `Rename ${record.title}`)?.props.onClick();
  });

  const input = root.root.findByProps({ "data-testid": "m1-sidebar-rename-input" });
  expect(input.props.value).toBe(record.title);
  expect(focused.at(-1)).toBe("m1-sidebar-rename-input");

  act(() => {
    input.props.onChange({ target: { value: "  Quarter   plan  " } });
  });
  act(() => {
    input.props.onKeyDown({
      key: "Enter",
      preventDefault: () => {},
      stopPropagation: () => {}
    });
  });

  expect(calls).toEqual([[record.id, "Quarter plan"]]);
  expect(root.root.findAllByProps({ "data-testid": "m1-sidebar-rename-input" })).toHaveLength(0);
  expect(focused.at(-1)).toBe("m1-sidebar-row-kebab");

  const long = "x".repeat(80);
  act(() => {
    button(root, `Thread actions for ${record.title}`)?.props.onClick();
  });
  act(() => {
    button(root, `Rename ${record.title}`)?.props.onClick();
  });
  const secondInput = root.root.findByProps({ "data-testid": "m1-sidebar-rename-input" });
  act(() => {
    secondInput.props.onChange({ target: { value: long } });
  });
  act(() => {
    secondInput.props.onKeyDown({
      key: "Enter",
      preventDefault: () => {},
      stopPropagation: () => {}
    });
  });
  expect(calls[1]?.[1]).toBe(titleFromPrompt(long));
  expect(calls[1]?.[1].length).toBe(48);
  expect(calls[1]?.[1].endsWith("…")).toBe(true);

  root.unmount();
});

test("Escape and a whitespace-only title cancel a rename without writing", () => {
  const calls: Array<[string, string]> = [];
  const focused: string[] = [];
  const root = renderSidebar(
    {
      onRenameConversation: (id, title) => {
        calls.push([id, title]);
      }
    },
    focused
  );

  act(() => {
    button(root, `Thread actions for ${record.title}`)?.props.onClick();
  });
  act(() => {
    button(root, `Rename ${record.title}`)?.props.onClick();
  });
  let input = root.root.findByProps({ "data-testid": "m1-sidebar-rename-input" });
  act(() => {
    input.props.onChange({ target: { value: "Discarded" } });
  });
  act(() => {
    input.props.onKeyDown({
      key: "Escape",
      preventDefault: () => {},
      stopPropagation: () => {}
    });
  });
  expect(calls).toEqual([]);
  expect(root.root.findAllByProps({ "data-testid": "m1-sidebar-rename-input" })).toHaveLength(0);
  expect(focused.at(-1)).toBe("m1-sidebar-row-kebab");

  act(() => {
    button(root, `Thread actions for ${record.title}`)?.props.onClick();
  });
  act(() => {
    button(root, `Rename ${record.title}`)?.props.onClick();
  });
  input = root.root.findByProps({ "data-testid": "m1-sidebar-rename-input" });
  act(() => {
    input.props.onChange({ target: { value: "   " } });
  });
  act(() => {
    input.props.onKeyDown({
      key: "Enter",
      preventDefault: () => {},
      stopPropagation: () => {}
    });
  });
  expect(calls).toEqual([]);
  expect(root.root.findAllByProps({ "data-testid": "m1-sidebar-rename-input" })).toHaveLength(0);

  root.unmount();
});

test("pin moves a row into its own Pinned section and unpin restores the list", () => {
  const calls: Array<[string, string | null]> = [];
  const focused: string[] = [];
  const pinnedAt = "2026-11-30T10:00:00.000Z";
  const today = recordAt("today", new Date(2026, 10, 30, 9, 0));
  const other = recordAt("other", new Date(2026, 10, 30, 8, 0));
  const onSetConversationPinned = (id: string, value: string | null) => {
    calls.push([id, value]);
  };

  const root = renderSidebar(
    {
      records: [today, other],
      activeId: today.id,
      onSetConversationPinned
    },
    focused
  );

  expect(
    root.root
      .findAllByProps({ "data-testid": "m1-sidebar-group" })
      .map((group) => group.props["data-group"])
  ).toEqual(["chats"]);
  expect(
    root.root
      .findByProps({ "data-testid": "m1-sidebar-list" })
      .findAllByProps({ "data-testid": "m1-sidebar-row" })
      .map((row) => row.props["aria-label"])
  ).toEqual([`Open thread ${today.title}`, `Open thread ${other.title}`]);

  act(() => {
    button(root, `Thread actions for ${today.title}`)?.props.onClick();
  });
  expect(button(root, `Pin ${today.title}`)).toBeDefined();
  act(() => {
    button(root, `Pin ${today.title}`)?.props.onClick();
  });
  expect(calls[0]?.[0]).toBe(today.id);
  expect(Number.isFinite(Date.parse(calls[0]![1]!))).toBe(true);
  expect(focused.at(-1)).toBe("m1-sidebar-row-kebab");

  act(() => {
    root.update(
      <M1Sidebar
        {...props({
          records: [{ ...today, pinnedAt }, other],
          activeId: today.id,
          onSetConversationPinned
        })}
      />
    );
  });

  const groups = root.root.findAllByProps({ "data-testid": "m1-sidebar-group" });
  expect(groups.map((group) => group.props["data-group"])).toEqual(["pinned", "chats"]);
  expect(
    root.root
      .findByProps({ "data-testid": "m1-sidebar-list" })
      .findAllByProps({ "data-testid": "m1-sidebar-row" })
      .map((row) => row.props["aria-label"])
  ).toEqual([`Open thread ${other.title}`]);

  const pinnedSection = groups[0]!;
  const headings = pinnedSection.findAllByType("p");
  expect(headings).toHaveLength(1);
  expect(visibleText(headings[0]!)).toBe("Pinned");
  const list = pinnedSection.findByType("ul");
  expect(list.props["aria-labelledby"]).toBe(headings[0]!.props.id);
  expect(pinnedSection.findAllByProps({ "data-testid": "m1-sidebar-row" })).toHaveLength(1);

  act(() => {
    button(root, `Thread actions for ${today.title}`)?.props.onClick();
  });
  expect(button(root, `Unpin ${today.title}`)).toBeDefined();
  expect(button(root, `Pin ${today.title}`)).toBeUndefined();
  act(() => {
    button(root, `Unpin ${today.title}`)?.props.onClick();
  });
  expect(calls.at(-1)).toEqual([today.id, null]);

  act(() => {
    root.update(
      <M1Sidebar
        {...props({
          records: [today, other],
          activeId: today.id,
          onSetConversationPinned
        })}
      />
    );
  });
  expect(
    root.root
      .findAllByProps({ "data-testid": "m1-sidebar-group" })
      .map((group) => group.props["data-group"])
  ).toEqual(["chats"]);
  expect(
    root.root
      .findByProps({ "data-testid": "m1-sidebar-list" })
      .findAllByProps({ "data-testid": "m1-sidebar-row" })
      .map((row) => row.props["aria-label"])
  ).toEqual([`Open thread ${today.title}`, `Open thread ${other.title}`]);

  root.unmount();
});

test("does not offer rename or pin when the row has no writable repository", () => {
  const root = renderSidebar();

  act(() => {
    button(root, `Thread actions for ${record.title}`)?.props.onClick();
  });

  expect(button(root, `Rename ${record.title}`)).toBeUndefined();
  expect(button(root, `Pin ${record.title}`)).toBeUndefined();
  expect(button(root, `Archive ${record.title}`)).toBeUndefined();
  expect(button(root, `Delete ${record.title}`)).toBeDefined();

  root.unmount();
});

function archivedAt(recordValue: ConversationRecord, at: Date): ConversationRecord {
  return { ...recordValue, archivedAt: at.toISOString() };
}

function project(id: string, name: string, createdAt = "2026-11-30T08:00:00.000Z"): ProjectRecord {
  return { id, name, createdAt, instructions: null };
}

function inProject(recordValue: ConversationRecord, projectId: string): ConversationRecord {
  return { ...recordValue, projectId };
}

function typeInto(input: { props: Record<string, unknown> }, value: string): void {
  act(() => {
    (input.props.onChange as (event: { target: { value: string } }) => void)({
      target: { value }
    });
  });
}

function pressKey(
  input: { props: Record<string, unknown> },
  key: string,
  modifiers: { shiftKey?: boolean } = {}
): void {
  act(() => {
    (input.props.onKeyDown as (event: Record<string, unknown>) => void)({
      key,
      preventDefault: () => {},
      stopPropagation: () => {},
      ...modifiers
    });
  });
}

test("projects render above the flat list and own their chats", () => {
  const pilot = project("pilot", "Pilot");
  const inside = inProject(recordAt("inside", new Date(2026, 10, 30, 9, 0)), "pilot");
  const loose = recordAt("loose", new Date(2026, 10, 30, 8, 0));
  const root = renderSidebar({ records: [inside, loose], projects: [pilot], activeId: null });

  const groups = root.root.findAllByProps({ "data-testid": "m1-sidebar-group" });
  expect(groups.map((group) => group.props["data-group"])).toEqual(["projects", "chats"]);

  const projectsSection = groups[0]!;
  const heading = projectsSection.findByType("h2");
  expect(visibleText(heading)).toBe("Projects");
  // The 11px label rhythm on the shared 32px text rail, with the 12px gap under
  // the heading owned by the section container.
  expect(heading.props.className).toBe(
    "text-m1-2xs font-semibold leading-4 tracking-normal text-m1-ink-3 px-4"
  );
  expect(projectsSection.props.className).toContain("gap-3");
  expect(projectsSection.findByType("ul").props["aria-labelledby"]).toBe(heading.props.id);

  // Collapsed by default: one count, and the row is not rendered at all.
  let toggle = projectsSection.findByProps({ "data-testid": "m1-sidebar-project-toggle" });
  expect(toggle.props["aria-expanded"]).toBe(false);
  expect(toggle.props["aria-label"]).toBe("Pilot, 1 thread");
  // The name is its own control and carries the visible label once: the
  // chevron is the disclosure, the name opens the project.
  const open = projectsSection.findByProps({ "data-testid": "m1-sidebar-project-open" });
  expect(open.props["aria-label"]).toBe("Open project Pilot");
  expect(visibleText(open).replace(/\s+/g, " ").trim()).toBe("Pilot");
  expect(visibleText(toggle).trim()).toBe("");
  expect(
    projectsSection.findAllByProps({ "data-testid": "m1-sidebar-project-count" })
  ).toHaveLength(0);
  expect(projectsSection.findAllByProps({ "data-testid": "m1-sidebar-row" })).toHaveLength(0);

  // The conversation that belongs to the project is not also in the flat list.
  const listRows = root.root
    .findByProps({ "data-testid": "m1-sidebar-list" })
    .findAllByProps({ "data-testid": "m1-sidebar-row" });
  expect(listRows.map((row) => row.props["aria-label"])).toEqual([`Open thread ${loose.title}`]);

  const listId = toggle.props["aria-controls"] as string;
  act(() => {
    toggle.props.onClick();
  });

  toggle = root.root.findByProps({ "data-testid": "m1-sidebar-project-toggle" });
  expect(toggle.props["aria-expanded"]).toBe(true);
  const list = root.root.findByProps({ id: listId });
  expect(list.type).toBe("ul");
  expect(list.props["aria-labelledby"]).toBe(toggle.props.id);
  expect(
    projectsSection
      .findAllByProps({ "data-testid": "m1-sidebar-row" })
      .map((row) => row.props["aria-label"])
  ).toEqual([`Open thread ${inside.title}`]);
  // The row keeps the conversation row style: a project is a place, not a level.
  expect(
    projectsSection.findByProps({ "data-testid": "m1-sidebar-row" }).props.className
  ).toContain("min-h-11");

  root.unmount();
});

test("the project name opens its page while the chevron still expands", () => {
  const pilot = project("pilot", "Pilot");
  const inside = inProject(recordAt("inside", new Date(2026, 10, 30, 9, 0)), "pilot");
  const opened: string[] = [];
  const root = renderSidebar({
    records: [inside],
    projects: [pilot],
    activeId: null,
    onOpenProject: (id) => opened.push(id)
  });

  const open = root.root.findByProps({ "data-testid": "m1-sidebar-project-open" });
  act(() => open.props.onClick({ currentTarget: null }));
  expect(opened).toEqual(["pilot"]);
  // Opening the page is not the disclosure: the list is still collapsed.
  expect(
    root.root.findByProps({ "data-testid": "m1-sidebar-project-toggle" }).props["aria-expanded"]
  ).toBe(false);

  // Space is the disclosure key, even on the name.
  act(() => open.props.onKeyDown({ key: " ", preventDefault: () => {} }));
  expect(
    root.root.findByProps({ "data-testid": "m1-sidebar-project-toggle" }).props["aria-expanded"]
  ).toBe(true);
  expect(opened).toEqual(["pilot"]);

  // Enter is the button's own activation: it opens, it does not expand again.
  act(() =>
    root.root.findByProps({ "data-testid": "m1-sidebar-project-open" }).props.onKeyDown({
      key: "Enter",
      preventDefault: () => {}
    })
  );
  expect(opened).toEqual(["pilot"]);
  expect(
    root.root.findByProps({ "data-testid": "m1-sidebar-project-toggle" }).props["aria-expanded"]
  ).toBe(true);

  root.unmount();
});

test("without a project page the name keeps the disclosure's behaviour", () => {
  const pilot = project("pilot", "Pilot");
  const inside = inProject(recordAt("inside", new Date(2026, 10, 30, 9, 0)), "pilot");
  const root = renderSidebar({ records: [inside], projects: [pilot], activeId: null });

  act(() =>
    root.root
      .findByProps({ "data-testid": "m1-sidebar-project-open" })
      .props.onClick({ currentTarget: null })
  );

  expect(
    root.root.findByProps({ "data-testid": "m1-sidebar-project-toggle" }).props["aria-expanded"]
  ).toBe(true);

  root.unmount();
});

test("the project count is announced in the plural and never twice", () => {
  const pilot = project("pilot", "Pilot");
  const first = inProject(recordAt("first", new Date(2026, 10, 30, 9, 0)), "pilot");
  const second = inProject(recordAt("second", new Date(2026, 10, 30, 8, 0)), "pilot");
  const root = renderSidebar({ records: [first, second], projects: [pilot], activeId: null });

  const toggle = root.root.findByProps({ "data-testid": "m1-sidebar-project-toggle" });
  expect(toggle.props["aria-label"]).toBe("Pilot, 2 threads");
  expect(
    visibleText(root.root.findByProps({ "data-testid": "m1-sidebar-project-open" }))
      .replace(/\s+/g, " ")
      .trim()
  ).toBe("Pilot");
  expect(root.root.findAllByProps({ "data-testid": "m1-sidebar-project-count" })).toHaveLength(0);

  root.unmount();
});

test("a project with no conversations says so when it is opened", () => {
  const empty = project("empty", "Empty");
  const loose = recordAt("loose", new Date(2026, 10, 30, 9, 0));
  const root = renderSidebar({ records: [loose], projects: [empty], activeId: null });

  // An empty project is still listed: it is a place the reader created.
  let toggle = root.root.findByProps({ "data-testid": "m1-sidebar-project-toggle" });
  expect(toggle.props["aria-label"]).toBe("Empty, 0 threads");
  expect(root.root.findAllByProps({ "data-testid": "m1-sidebar-project-empty" })).toHaveLength(0);

  act(() => {
    toggle.props.onClick();
  });

  toggle = root.root.findByProps({ "data-testid": "m1-sidebar-project-toggle" });
  const message = root.root.findByProps({ "data-testid": "m1-sidebar-project-empty" });
  expect(visibleText(message)).toBe("No threads in this project yet.");
  // The message lives inside the list the disclosure controls.
  const list = root.root.findByProps({ id: toggle.props["aria-controls"] });
  expect(list.findAllByProps({ "data-testid": "m1-sidebar-project-empty" })).toHaveLength(1);

  root.unmount();
});

test("archive beats pin, pin beats project, and project beats the flat list", () => {
  const pilot = project("pilot", "Pilot");
  const inside = inProject(recordAt("inside", new Date(2026, 10, 30, 9, 0)), "pilot");
  const pinned = {
    ...inProject(recordAt("pinned", new Date(2026, 10, 30, 8, 0)), "pilot"),
    pinnedAt: new Date(2026, 10, 30, 8, 30).toISOString()
  };
  const archived = archivedAt(
    inProject(recordAt("archived", new Date(2026, 10, 30, 7, 0)), "pilot"),
    new Date(2026, 10, 30, 10, 0)
  );
  const loose = recordAt("loose", new Date(2026, 10, 30, 6, 0));

  const root = renderSidebar({
    records: [inside, pinned, archived, loose],
    projects: [pilot],
    activeId: null
  });

  const groups = root.root.findAllByProps({ "data-testid": "m1-sidebar-group" });
  expect(groups.map((group) => group.props["data-group"])).toEqual([
    "pinned",
    "projects",
    "chats",
    "archived"
  ]);

  // Pin wins over the project: the row is in Pinned, not in the project list.
  expect(
    groups[0]!
      .findAllByProps({ "data-testid": "m1-sidebar-row" })
      .map((row) => row.props["aria-label"])
  ).toEqual([`Open thread ${pinned.title}`]);

  // The project count matches what opening it reveals: the pinned and archived
  // rows belong to stronger sections, so they are not counted twice.
  expect(
    groups[1]!.findByProps({ "data-testid": "m1-sidebar-project-toggle" }).props["aria-label"]
  ).toBe("Pilot, 1 thread");

  act(() => {
    groups[1]!.findByProps({ "data-testid": "m1-sidebar-project-toggle" }).props.onClick();
  });
  expect(
    root.root
      .findByProps({ "data-group": "projects" })
      .findAllByProps({ "data-testid": "m1-sidebar-row" })
      .map((row) => row.props["aria-label"])
  ).toEqual([`Open thread ${inside.title}`]);

  expect(
    root.root
      .findByProps({ "data-testid": "m1-sidebar-list" })
      .findAllByProps({ "data-testid": "m1-sidebar-row" })
      .map((row) => row.props["aria-label"])
  ).toEqual([`Open thread ${loose.title}`]);

  // Archive wins over both, and the section is the only place the row appears.
  expect(groups[3]!.findAllByProps({ "data-testid": "m1-sidebar-row" })).toHaveLength(0);
  act(() => {
    root.root.findByProps({ "data-testid": "m1-sidebar-archived-toggle" }).props.onClick();
  });
  expect(
    root.root
      .findByProps({ "data-group": "archived" })
      .findAllByProps({ "data-testid": "m1-sidebar-row" })
      .map((row) => row.props["aria-label"])
  ).toEqual([`Open thread ${archived.title}`]);

  root.unmount();
});

test("opening a conversation inside a collapsed project reveals it once", () => {
  const pilot = project("pilot", "Pilot");
  const inside = inProject(recordAt("inside", new Date(2026, 10, 30, 9, 0)), "pilot");
  const root = renderSidebar({ records: [inside], projects: [pilot], activeId: inside.id });

  let toggle = root.root.findByProps({ "data-testid": "m1-sidebar-project-toggle" });
  expect(toggle.props["aria-expanded"]).toBe(true);
  expect(root.root.findAllByProps({ "data-testid": "m1-sidebar-row" })).toHaveLength(1);

  // The reader can still close it, and later record changes do not reopen it.
  act(() => {
    toggle.props.onClick();
  });
  act(() => {
    root.update(
      <M1Sidebar {...props({ records: [inside], projects: [pilot], activeId: inside.id })} />
    );
  });
  toggle = root.root.findByProps({ "data-testid": "m1-sidebar-project-toggle" });
  expect(toggle.props["aria-expanded"]).toBe(false);

  root.unmount();
});

test("creates a project from the section action and reveals it", async () => {
  const created: string[] = [];
  const focused: string[] = [];
  const loose = recordAt("loose", new Date(2026, 10, 30, 9, 0));
  const nodeMock = (element: ReactElement): Record<string, unknown> => {
    const elementProps = element.props as Record<string, unknown>;
    if (element.type === "nav") {
      return { querySelector: () => null, querySelectorAll: () => [], focus: () => {} };
    }
    return {
      focus: () =>
        focused.push(
          (elementProps["aria-label"] as string | undefined) ??
            (elementProps["data-testid"] as string | undefined) ??
            "node"
        ),
      contains: () => false,
      querySelector: () => null,
      querySelectorAll: () => []
    };
  };

  let root!: ReactTestRenderer;
  act(() => {
    root = create(
      <M1Sidebar
        {...props({
          records: [loose],
          projects: [],
          activeId: null,
          onCreateProject: (name) => {
            created.push(name);
            return "new-project";
          }
        })}
      />,
      { createNodeMock: nodeMock }
    );
  });

  act(() => {
    root.root.findByProps({ "data-testid": "m1-sidebar-new-project" }).props.onClick();
  });
  let input = root.root.findByProps({ "data-testid": "m1-sidebar-project-name" });
  expect(input.props["aria-label"]).toBe("New project name");

  typeInto(input, "  Renewal planning  ");
  pressKey(input, "Enter");
  await act(async () => {
    await Promise.resolve();
  });
  expect(created).toEqual(["Renewal planning"]);
  expect(root.root.findAllByProps({ "data-testid": "m1-sidebar-project-name" })).toHaveLength(0);

  // The write landed: the project appears, opens, and takes focus.
  act(() => {
    root.update(
      <M1Sidebar
        {...props({
          records: [loose],
          projects: [project("new-project", "Renewal planning")],
          activeId: null,
          onCreateProject: () => "new-project"
        })}
      />
    );
  });
  const toggle = root.root.findByProps({ "data-testid": "m1-sidebar-project-toggle" });
  expect(toggle.props["aria-expanded"]).toBe(true);
  expect(focused.at(-1)).toBe("Renewal planning, 0 threads");

  // Escape cancels without a write and returns focus to the section action.
  act(() => {
    root.root.findByProps({ "data-testid": "m1-sidebar-new-project" }).props.onClick();
  });
  input = root.root.findByProps({ "data-testid": "m1-sidebar-project-name" });
  typeInto(input, "Discarded");
  pressKey(input, "Escape");
  expect(created).toEqual(["Renewal planning"]);
  expect(root.root.findAllByProps({ "data-testid": "m1-sidebar-project-name" })).toHaveLength(0);
  expect(focused.at(-1)).toBe("New project");

  root.unmount();
});

test("a refused create says so and returns focus to the section action", async () => {
  const loose = recordAt("loose", new Date(2026, 10, 30, 9, 0));
  const focused: string[] = [];
  const nodeMock = (element: ReactElement): Record<string, unknown> => {
    const elementProps = element.props as Record<string, unknown>;
    return {
      focus: () =>
        focused.push(
          (elementProps["aria-label"] as string | undefined) ??
            (elementProps["data-testid"] as string | undefined) ??
            "node"
        ),
      contains: () => false,
      querySelector: () => null,
      querySelectorAll: () => []
    };
  };

  let root!: ReactTestRenderer;
  act(() => {
    root = create(
      <M1Sidebar
        {...props({
          records: [loose],
          projects: [],
          activeId: null,
          onCreateProject: () => Promise.reject(new Error("refused"))
        })}
      />,
      { createNodeMock: nodeMock }
    );
  });

  act(() => {
    root.root.findByProps({ "data-testid": "m1-sidebar-new-project" }).props.onClick();
  });
  const input = root.root.findByProps({ "data-testid": "m1-sidebar-project-name" });
  typeInto(input, "Pilot");
  pressKey(input, "Enter");
  await act(async () => {
    await Promise.resolve();
  });

  const error = root.root.findByProps({ "data-testid": "m1-sidebar-project-error" });
  expect(error.props.role).toBe("status");
  expect(visibleText(error)).toBe("Couldn't create the project.");
  expect(focused.at(-1)).toBe("New project");

  root.unmount();
});

test("renames and deletes a project from its own menu", async () => {
  const pilot = project("pilot", "Pilot");
  const loose = recordAt("loose", new Date(2026, 10, 30, 9, 0));
  const renamed: Array<[string, string]> = [];
  const deleted: string[] = [];

  const root = renderSidebar({
    records: [loose],
    projects: [pilot],
    activeId: null,
    onRenameProject: (id, name) => {
      renamed.push([id, name]);
    },
    onDeleteProject: (id) => {
      deleted.push(id);
    }
  });

  // The menu exposes rename and delete, in that order.
  act(() => {
    button(root, "Project actions for Pilot")?.props.onClick();
  });
  const menu = root.root.findByProps({ role: "menu" });
  expect(menu.props["aria-label"]).toBe("Project actions for Pilot");
  expect(menu.findAllByType("button").map((item) => item.props["aria-label"])).toEqual([
    "Rename project Pilot",
    "Delete project Pilot"
  ]);

  act(() => {
    button(root, "Rename project Pilot")?.props.onClick();
  });
  const input = root.root.findByProps({ "data-testid": "m1-sidebar-project-name" });
  expect(input.props["aria-label"]).toBe("Rename project Pilot");
  expect(input.props.value).toBe("Pilot");
  typeInto(input, "Pilot renewal");
  pressKey(input, "Enter");
  await act(async () => {
    await Promise.resolve();
  });
  expect(renamed).toEqual([["pilot", "Pilot renewal"]]);

  // Delete asks first, and says what happens to the conversations.
  act(() => {
    button(root, "Project actions for Pilot")?.props.onClick();
  });
  act(() => {
    button(root, "Delete project Pilot")?.props.onClick();
  });
  const confirm = root.root.findByProps({ role: "alertdialog" });
  expect(confirm.props["aria-label"]).toBe("Delete project Pilot");
  const description = confirm.findByProps({ id: confirm.props["aria-describedby"] });
  expect(visibleText(description)).toContain("Its threads are kept and return to the thread list.");

  // Cancel is the safe default and writes nothing.
  act(() => {
    root.root.findByProps({ "data-testid": "m1-sidebar-project-delete-cancel" }).props.onClick();
  });
  expect(root.root.findAllByProps({ role: "alertdialog" })).toHaveLength(0);
  expect(deleted).toEqual([]);

  act(() => {
    button(root, "Project actions for Pilot")?.props.onClick();
  });
  act(() => {
    button(root, "Delete project Pilot")?.props.onClick();
  });
  await act(async () => {
    root.root.findByProps({ "data-testid": "m1-sidebar-project-delete-confirm" }).props.onClick();
    await Promise.resolve();
  });
  expect(deleted).toEqual(["pilot"]);

  root.unmount();
});

test("a refused project rename says so", async () => {
  const pilot = project("pilot", "Pilot");
  const loose = recordAt("loose", new Date(2026, 10, 30, 9, 0));
  const root = renderSidebar({
    records: [loose],
    projects: [pilot],
    activeId: null,
    onRenameProject: () => Promise.reject(new Error("refused"))
  });

  act(() => {
    button(root, "Project actions for Pilot")?.props.onClick();
  });
  act(() => {
    button(root, "Rename project Pilot")?.props.onClick();
  });
  typeInto(root.root.findByProps({ "data-testid": "m1-sidebar-project-name" }), "Renamed");
  await act(async () => {
    root.root
      .findByProps({ "data-testid": "m1-sidebar-project-name" })
      .props.onKeyDown({ key: "Enter", preventDefault: () => {}, stopPropagation: () => {} });
    await Promise.resolve();
  });

  const error = root.root.findByProps({ "data-testid": "m1-sidebar-project-error" });
  expect(error.props.role).toBe("status");
  expect(visibleText(error)).toBe("Couldn't rename the project.");

  root.unmount();
});

test("a project name is written as typed, up to the column's limit", async () => {
  const loose = recordAt("loose", new Date(2026, 10, 30, 9, 0));
  const created: string[] = [];
  const root = renderSidebar({
    records: [loose],
    projects: [],
    activeId: null,
    onCreateProject: (name) => {
      created.push(name);
      return "new-project";
    }
  });

  act(() => {
    root.root.findByProps({ "data-testid": "m1-sidebar-new-project" }).props.onClick();
  });
  const input = root.root.findByProps({ "data-testid": "m1-sidebar-project-name" });

  // The field is capped where the column is, so nothing has to be shortened.
  expect(input.props.maxLength).toBe(PROJECT_NAME_MAX_LENGTH);
  const described = (input.props["aria-describedby"] as string)
    .split(" ")
    .map((id) => root.root.findByProps({ id }));
  expect(described.map(visibleText)).toContain(`Up to ${PROJECT_NAME_MAX_LENGTH} characters.`);

  // The longest valid name is stored whole. The old `titleFromPrompt` cap
  // turned this into 47 characters and an ellipsis.
  const longest = "n".repeat(PROJECT_NAME_MAX_LENGTH);
  typeInto(input, `  ${longest}  `);
  pressKey(input, "Enter");
  await act(async () => {
    await Promise.resolve();
  });
  expect(created).toEqual([longest]);
  expect(created[0]).not.toContain("…");

  root.unmount();
});

test("a project rename stores the whole name", async () => {
  const pilot = project("pilot", "Pilot");
  const loose = recordAt("loose", new Date(2026, 10, 30, 9, 0));
  const renamed: Array<[string, string]> = [];
  const root = renderSidebar({
    records: [loose],
    projects: [pilot],
    activeId: null,
    onRenameProject: (id, name) => {
      renamed.push([id, name]);
    }
  });

  act(() => {
    button(root, "Project actions for Pilot")?.props.onClick();
  });
  act(() => {
    button(root, "Rename project Pilot")?.props.onClick();
  });
  const name = `${"Renewal ".repeat(7)}notes`;
  expect(name.length).toBeGreaterThan(48);
  const input = root.root.findByProps({ "data-testid": "m1-sidebar-project-name" });
  typeInto(input, name);
  pressKey(input, "Enter");
  await act(async () => {
    await Promise.resolve();
  });
  expect(renamed).toEqual([["pilot", name]]);

  root.unmount();
});

test("a reply in flight refuses a project rename without discarding the name", async () => {
  const pilot = project("pilot", "Pilot");
  const loose = recordAt("loose", new Date(2026, 10, 30, 9, 0));
  const renamed: Array<[string, string]> = [];
  const base = {
    records: [loose],
    projects: [pilot],
    activeId: null,
    onRenameProject: (id: string, name: string) => {
      renamed.push([id, name]);
    }
  };
  const root = renderSidebar(base);

  act(() => {
    button(root, "Project actions for Pilot")?.props.onClick();
  });
  act(() => {
    button(root, "Rename project Pilot")?.props.onClick();
  });
  typeInto(root.root.findByProps({ "data-testid": "m1-sidebar-project-name" }), "Pilot renewal");

  // A reply starts while the field is still open.
  act(() => {
    root.update(<M1Sidebar {...props({ ...base, busy: true })} />);
  });

  const input = root.root.findByProps({ "data-testid": "m1-sidebar-project-name" });
  expect(input.props.value).toBe("Pilot renewal");
  expect(
    (input.props["aria-describedby"] as string)
      .split(" ")
      .map((id) => visibleText(root.root.findByProps({ id })))
      .some((text) => text.includes("A reply is still arriving"))
  ).toBe(true);

  pressKey(input, "Enter");
  await act(async () => {
    await Promise.resolve();
  });
  // Refused, not closed over: the name is still there to commit.
  expect(renamed).toEqual([]);
  expect(root.root.findByProps({ "data-testid": "m1-sidebar-project-name" }).props.value).toBe(
    "Pilot renewal"
  );

  act(() => {
    root.update(<M1Sidebar {...props(base)} />);
  });
  pressKey(root.root.findByProps({ "data-testid": "m1-sidebar-project-name" }), "Enter");
  await act(async () => {
    await Promise.resolve();
  });
  expect(renamed).toEqual([["pilot", "Pilot renewal"]]);

  root.unmount();
});

test("an unedited project rename field does not take focus when a reply starts", () => {
  const pilot = project("pilot", "Pilot");
  const loose = recordAt("loose", new Date(2026, 10, 30, 9, 0));
  const focused: string[] = [];
  const base = {
    records: [loose],
    projects: [pilot],
    activeId: null,
    onRenameProject: () => {}
  };
  const root = renderSidebar(base, focused);

  act(() => {
    button(root, "Project actions for Pilot")?.props.onClick();
  });
  act(() => {
    button(root, "Rename project Pilot")?.props.onClick();
  });
  act(() => {
    root.update(<M1Sidebar {...props({ ...base, busy: true })} />);
  });

  const before = focused.length;
  const input = root.root.findByProps({ "data-testid": "m1-sidebar-project-name" });
  act(() => {
    (input.props.onBlur as () => void)();
  });

  // Nothing was written, and the tab that left the field keeps its focus
  // instead of being pulled to Stop.
  expect(root.root.findAllByProps({ "data-testid": "m1-sidebar-project-name" })).toHaveLength(0);
  expect(focused.slice(before)).toEqual([]);

  root.unmount();
});

test("a reply in flight refuses a new project without discarding the name", async () => {
  const loose = recordAt("loose", new Date(2026, 10, 30, 9, 0));
  const created: string[] = [];
  const base = {
    records: [loose],
    projects: [],
    activeId: null,
    onCreateProject: (name: string) => {
      created.push(name);
      return "new-project";
    }
  };
  const root = renderSidebar(base);

  // The field was opened before the reply started, so only its own guard can
  // stop the write.
  act(() => {
    root.root.findByProps({ "data-testid": "m1-sidebar-new-project" }).props.onClick();
  });
  typeInto(root.root.findByProps({ "data-testid": "m1-sidebar-project-name" }), "Pilot");

  act(() => {
    root.update(<M1Sidebar {...props({ ...base, busy: true })} />);
  });
  pressKey(root.root.findByProps({ "data-testid": "m1-sidebar-project-name" }), "Enter");
  await act(async () => {
    await Promise.resolve();
  });
  expect(created).toEqual([]);
  expect(root.root.findByProps({ "data-testid": "m1-sidebar-project-name" }).props.value).toBe(
    "Pilot"
  );

  act(() => {
    root.update(<M1Sidebar {...props(base)} />);
  });
  pressKey(root.root.findByProps({ "data-testid": "m1-sidebar-project-name" }), "Enter");
  await act(async () => {
    await Promise.resolve();
  });
  expect(created).toEqual(["Pilot"]);

  root.unmount();
});

test("leaving a project rename field does not pull focus back", async () => {
  const pilot = project("pilot", "Pilot");
  const loose = recordAt("loose", new Date(2026, 10, 30, 9, 0));
  const focused: string[] = [];
  const renamed: Array<[string, string]> = [];
  const root = renderSidebar(
    {
      records: [loose],
      projects: [pilot],
      activeId: null,
      onRenameProject: (id, name) => {
        renamed.push([id, name]);
      }
    },
    focused
  );

  act(() => {
    button(root, "Project actions for Pilot")?.props.onClick();
  });
  act(() => {
    button(root, "Rename project Pilot")?.props.onClick();
  });
  const before = focused.length;
  const input = root.root.findByProps({ "data-testid": "m1-sidebar-project-name" });
  typeInto(input, "Pilot renewal");
  act(() => {
    (input.props.onBlur as () => void)();
  });
  await act(async () => {
    await Promise.resolve();
  });

  // The blur commits, but the tab that left the field keeps its focus.
  expect(renamed).toEqual([["pilot", "Pilot renewal"]]);
  expect(focused.slice(before)).toEqual([]);

  root.unmount();
});

test("leaving a new project field writes nothing", async () => {
  const loose = recordAt("loose", new Date(2026, 10, 30, 9, 0));
  const focused: string[] = [];
  const created: string[] = [];
  const root = renderSidebar(
    {
      records: [loose],
      projects: [],
      activeId: null,
      onCreateProject: (name) => {
        created.push(name);
        return "new-project";
      }
    },
    focused
  );

  act(() => {
    root.root.findByProps({ "data-testid": "m1-sidebar-new-project" }).props.onClick();
  });
  const before = focused.length;
  const input = root.root.findByProps({ "data-testid": "m1-sidebar-project-name" });
  typeInto(input, "Pilot");
  act(() => {
    (input.props.onBlur as () => void)();
  });
  await act(async () => {
    await Promise.resolve();
  });

  // A blur is a cancellation: only a name committed with Enter creates.
  expect(created).toEqual([]);
  expect(root.root.findAllByProps({ "data-testid": "m1-sidebar-project-name" })).toHaveLength(0);
  expect(root.root.findByProps({ "data-testid": "m1-sidebar-new-project" })).toBeDefined();
  expect(focused.slice(before)).toEqual([]);

  // The keyboard path still creates, so the field was not made inert.
  act(() => {
    root.root.findByProps({ "data-testid": "m1-sidebar-new-project" }).props.onClick();
  });
  const reopened = root.root.findByProps({ "data-testid": "m1-sidebar-project-name" });
  typeInto(reopened, "Pilot");
  pressKey(reopened, "Enter");
  await act(async () => {
    await Promise.resolve();
  });
  expect(created).toEqual(["Pilot"]);

  root.unmount();
});

test("live projects stay reachable when there are no chats", () => {
  const pilot = project("pilot", "Pilot");
  const empty = project("empty", "Empty");
  const root = renderSidebar({ records: [], projects: [pilot, empty], activeId: null });

  // Clearing the last conversation must not take the projects with it.
  const groups = root.root.findAllByProps({ "data-testid": "m1-sidebar-group" });
  expect(groups.map((group) => group.props["data-group"])).toEqual(["projects", "chats"]);
  expect(
    root.root
      .findAllByProps({ "data-testid": "m1-sidebar-project-toggle" })
      .map((toggle) => toggle.props["aria-label"])
  ).toEqual(["Pilot, 0 threads", "Empty, 0 threads"]);

  // The empty history is still true, and still says so.
  expect(root.root.findAllByProps({ "data-testid": "m1-sidebar-empty" })).toHaveLength(1);

  const toggle = root.root.findAllByProps({ "data-testid": "m1-sidebar-project-toggle" })[0]!;
  act(() => {
    toggle.props.onClick();
  });
  expect(visibleText(root.root.findByProps({ "data-testid": "m1-sidebar-project-empty" }))).toBe(
    "No threads in this project yet."
  );

  root.unmount();
});

test("an emptied project says where its pinned and archived rows went", () => {
  const pilot = project("pilot", "Pilot");
  const pinned = {
    ...inProject(recordAt("pinned", new Date(2026, 10, 30, 9, 0)), "pilot"),
    pinnedAt: new Date(2026, 10, 30, 10, 0).toISOString()
  };
  const archived = {
    ...inProject(recordAt("archived", new Date(2026, 10, 30, 8, 0)), "pilot"),
    archivedAt: new Date(2026, 10, 30, 11, 0).toISOString()
  };
  const root = renderSidebar({ records: [pinned, archived], projects: [pilot], activeId: null });

  const toggle = root.root.findByProps({ "data-testid": "m1-sidebar-project-toggle" });
  expect(toggle.props["aria-label"]).toBe("Pilot, 0 threads");
  act(() => {
    toggle.props.onClick();
  });
  expect(visibleText(root.root.findByProps({ "data-testid": "m1-sidebar-project-empty" }))).toBe(
    "No threads here. 1 is pinned above and 1 is archived below."
  );

  root.unmount();
});

test("the project delete dialog traps Tab and explains a busy refusal", async () => {
  const pilot = project("pilot", "Pilot");
  const loose = recordAt("loose", new Date(2026, 10, 30, 9, 0));
  const focused: string[] = [];
  const base = {
    records: [loose],
    projects: [pilot],
    activeId: null,
    onDeleteProject: () => {}
  };
  const root = renderSidebar(base, focused);

  act(() => {
    button(root, "Project actions for Pilot")?.props.onClick();
  });
  act(() => {
    button(root, "Delete project Pilot")?.props.onClick();
  });

  const dialog = root.root.findByProps({ role: "alertdialog" });
  expect(focused.at(-1)).toBe("m1-sidebar-project-delete-cancel");
  const keyDown = dialog.props.onKeyDown as (event: Record<string, unknown>) => void;

  act(() => {
    keyDown({ key: "Tab", shiftKey: true, preventDefault: () => {} });
  });
  expect(focused.at(-1)).toBe("m1-sidebar-project-delete-cancel");
  act(() => {
    keyDown({ key: "Tab", shiftKey: false, preventDefault: () => {} });
  });
  expect(focused.at(-1)).toBe("m1-sidebar-project-delete-confirm");

  // A reply starting over the open confirmation explains the disabled confirm
  // instead of leaving it inert.
  act(() => {
    root.update(<M1Sidebar {...props({ ...base, busy: true })} />);
  });
  const busyDialog = root.root.findByProps({ role: "alertdialog" });
  expect(
    (busyDialog.props["aria-describedby"] as string)
      .split(" ")
      .map((id) => visibleText(root.root.findByProps({ id })))
      .some((text) => text.includes("A reply is still arriving"))
  ).toBe(true);
  expect(
    root.root.findByProps({ "data-testid": "m1-sidebar-project-delete-confirm" }).props.disabled
  ).toBe(true);

  root.unmount();
});

test("deleting a project keeps focus in the rail without a create action", async () => {
  const pilot = project("pilot", "Pilot");
  const loose = recordAt("loose", new Date(2026, 10, 30, 9, 0));
  const focused: string[] = [];
  const root = renderSidebar(
    { records: [loose], projects: [pilot], activeId: null, onDeleteProject: () => {} },
    focused
  );

  act(() => {
    button(root, "Project actions for Pilot")?.props.onClick();
  });
  act(() => {
    button(root, "Delete project Pilot")?.props.onClick();
  });
  act(() => {
    root.root.findByProps({ "data-testid": "m1-sidebar-project-delete-confirm" }).props.onClick();
  });
  await act(async () => {
    await Promise.resolve();
  });

  // The create action does not exist in this configuration, so focus falls
  // back to a control that does instead of dropping to BODY.
  expect(focused.at(-1)).toBe("m1-new-chat");

  root.unmount();
});

test("deleting the last project with no conversations lands on New thread", async () => {
  const pilot = project("pilot", "Pilot");
  const focused: string[] = [];
  const root = renderSidebar(
    { records: [], projects: [pilot], activeId: null, onDeleteProject: () => {} },
    focused
  );

  act(() => {
    button(root, "Project actions for Pilot")?.props.onClick();
  });
  act(() => {
    button(root, "Delete project Pilot")?.props.onClick();
  });
  act(() => {
    root.root.findByProps({ "data-testid": "m1-sidebar-project-delete-confirm" }).props.onClick();
  });
  await act(async () => {
    await Promise.resolve();
  });

  // The section unmounts with the last project, taking the create action with
  // it, so focus must already be on the control that outlives the section.
  expect(focused.at(-1)).toBe("m1-new-chat");

  act(() => {
    root.update(<M1Sidebar {...props({ records: [], projects: [], activeId: null })} />);
  });
  expect(root.root.findAllByProps({ "data-group": "projects" })).toHaveLength(0);

  root.unmount();
});

test("a deleted project does not stay expanded if its id returns", () => {
  const pilot = project("pilot", "Pilot");
  const loose = recordAt("loose", new Date(2026, 10, 30, 9, 0));
  const root = renderSidebar({ records: [loose], projects: [pilot], activeId: null });

  act(() => {
    root.root.findByProps({ "data-testid": "m1-sidebar-project-toggle" }).props.onClick();
  });
  expect(
    root.root.findByProps({ "data-testid": "m1-sidebar-project-toggle" }).props["aria-expanded"]
  ).toBe(true);

  act(() => {
    root.update(<M1Sidebar {...props({ records: [loose], projects: [], activeId: null })} />);
  });
  act(() => {
    root.update(<M1Sidebar {...props({ records: [loose], projects: [pilot], activeId: null })} />);
  });

  // The disclosure set was pruned while the project was gone.
  expect(
    root.root.findByProps({ "data-testid": "m1-sidebar-project-toggle" }).props["aria-expanded"]
  ).toBe(false);

  root.unmount();
});

test("moves a conversation into a project and back out from the kebab", async () => {
  const pilot = project("pilot", "Pilot");
  const renewal = project("renewal", "Renewal");
  const loose = recordAt("loose", new Date(2026, 10, 30, 9, 0));
  const calls: Array<[string, string | null]> = [];
  const root = renderSidebar({
    records: [loose],
    projects: [pilot, renewal],
    activeId: null,
    onAssignConversationProject: (id, projectId) => {
      calls.push([id, projectId]);
    }
  });

  act(() => {
    button(root, `Thread actions for ${loose.title}`)?.props.onClick();
  });
  act(() => {
    button(root, `Move ${loose.title} to a project`)?.props.onClick();
  });

  // The menu now names what it is asking for, and every option is a radio.
  const menu = root.root.findByProps({ role: "menu" });
  expect(menu.props["aria-label"]).toBe(`Move ${loose.title} to a project`);
  const options = menu.findAllByProps({ role: "menuitemradio" });
  expect(options.map((option) => visibleText(option).trim())).toEqual([
    "No project",
    "Pilot",
    "Renewal"
  ]);
  expect(options.map((option) => option.props["aria-checked"])).toEqual([true, false, false]);
  // The current project is shown, not only announced: state is never colour or
  // ARIA alone.
  expect(options.map((option) => option.findAllByType(Check).length)).toEqual([1, 0, 0]);

  act(() => {
    menu.findAllByProps({ role: "menuitemradio" })[1]!.props.onClick();
  });
  expect(calls).toEqual([[loose.id, "pilot"]]);
  await waitForExit();
  expect(root.root.findAllByProps({ role: "menu" })).toHaveLength(0);

  // Filed: the row reports its project and can be taken back out.
  act(() => {
    root.update(
      <M1Sidebar
        {...props({
          records: [{ ...loose, projectId: "pilot" }],
          projects: [pilot, renewal],
          activeId: null,
          onAssignConversationProject: (id, projectId) => {
            calls.push([id, projectId]);
          }
        })}
      />
    );
  });
  act(() => {
    button(root, `Thread actions for ${loose.title}`)?.props.onClick();
  });
  act(() => {
    button(root, `Move ${loose.title} to a project`)?.props.onClick();
  });
  const filedOptions = root.root.findByProps({ role: "menu" }).findAllByProps({
    role: "menuitemradio"
  });
  expect(filedOptions.map((option) => option.props["aria-checked"])).toEqual([false, true, false]);

  act(() => {
    filedOptions[0]!.props.onClick();
  });
  expect(calls.at(-1)).toEqual([loose.id, null]);

  root.unmount();
});

/** A minimal DataTransfer stand-in for the drag handlers. */
function dragTransfer(id?: string) {
  const data = new Map<string, string>();
  if (id !== undefined) data.set(CONVERSATION_DRAG_TYPE, id);
  return {
    // Live, like a real DataTransfer: a type added by setData shows up here.
    get types() {
      return [...data.keys()];
    },
    effectAllowed: "none",
    dropEffect: "none",
    setData: (type: string, value: string) => data.set(type, value),
    getData: (type: string) => data.get(type) ?? ""
  };
}

/** The draggable `<li>` that wraps a conversation row's open button. */
function conversationRowLi(root: ReactTestRenderer, title: string) {
  return root.root
    .findAllByProps({ "data-testid": "m1-sidebar-row" })
    .find((node) => node.props["aria-label"] === `Open thread ${title}`)!.parent!;
}

test("dragging a conversation onto a project files it through the same write as the menu", () => {
  const pilot = project("pilot", "Pilot");
  const loose = recordAt("loose", new Date(2026, 10, 30, 9, 0));
  const calls: Array<[string, string | null]> = [];
  const root = renderSidebar({
    records: [loose],
    projects: [pilot],
    activeId: null,
    onAssignConversationProject: (id, projectId) => {
      calls.push([id, projectId]);
    }
  });

  const li = conversationRowLi(root, loose.title);
  expect(li.props.draggable).toBe(true);

  // The id travels in the private type, and the drag is a move.
  const transfer = dragTransfer();
  act(() => {
    li.props.onDragStart({ dataTransfer: transfer, preventDefault: () => {} });
  });
  expect(transfer.getData(CONVERSATION_DRAG_TYPE)).toBe(loose.id);
  expect(transfer.effectAllowed).toBe("move");
  // The source dims while it is in the air.
  expect(conversationRowLi(root, loose.title).props.className).toContain("opacity-60");

  const projectLi = root.root.findByProps({ "data-testid": "m1-sidebar-project" });
  act(() => {
    projectLi.props.onDragEnter({ dataTransfer: transfer, preventDefault: () => {} });
    projectLi.props.onDragOver({ dataTransfer: transfer, preventDefault: () => {} });
  });
  expect(transfer.dropEffect).toBe("move");
  // The target lights up while the conversation is over it.
  expect(root.root.findByProps({ "data-testid": "m1-sidebar-project" }).props.className).toContain(
    "bg-m1-signal-soft"
  );

  act(() => {
    root.root
      .findByProps({ "data-testid": "m1-sidebar-project" })
      .props.onDrop({ dataTransfer: transfer, preventDefault: () => {} });
  });
  expect(calls).toEqual([[loose.id, "pilot"]]);

  // The drag ends and the source is no longer dimmed.
  act(() => {
    conversationRowLi(root, loose.title).props.onDragEnd();
  });
  expect(conversationRowLi(root, loose.title).props.className).not.toContain("opacity-60");

  root.unmount();
});

test("a drop onto the project a conversation already belongs to is a no-op", () => {
  const pilot = project("pilot", "Pilot");
  const inside = inProject(recordAt("inside", new Date(2026, 10, 30, 9, 0)), "pilot");
  const calls: Array<[string, string | null]> = [];
  const root = renderSidebar({
    records: [inside],
    projects: [pilot],
    activeId: null,
    onAssignConversationProject: (id, projectId) => {
      calls.push([id, projectId]);
    }
  });

  const transfer = dragTransfer(inside.id);
  const projectLi = root.root.findByProps({ "data-testid": "m1-sidebar-project" });
  act(() => {
    projectLi.props.onDrop({ dataTransfer: transfer, preventDefault: () => {} });
  });
  expect(calls).toEqual([]);

  root.unmount();
});

test("a drag that carries files or text is not accepted by a project", () => {
  const pilot = project("pilot", "Pilot");
  const loose = recordAt("loose", new Date(2026, 10, 30, 9, 0));
  const calls: Array<[string, string | null]> = [];
  const root = renderSidebar({
    records: [loose],
    projects: [pilot],
    activeId: null,
    onAssignConversationProject: (id, projectId) => {
      calls.push([id, projectId]);
    }
  });

  const fileTransfer = { ...dragTransfer(), types: ["Files"] };
  const projectLi = root.root.findByProps({ "data-testid": "m1-sidebar-project" });
  let prevented = 0;
  act(() => {
    projectLi.props.onDragOver({
      dataTransfer: fileTransfer,
      preventDefault: () => {
        prevented += 1;
      }
    });
    projectLi.props.onDrop({
      dataTransfer: fileTransfer,
      preventDefault: () => {
        prevented += 1;
      }
    });
  });
  expect(prevented).toBe(0);
  expect(calls).toEqual([]);

  root.unmount();
});

test("drag is offered only on desktop, with a writer, a target, and no reply", () => {
  const pilot = project("pilot", "Pilot");
  const loose = recordAt("loose", new Date(2026, 10, 30, 9, 0));
  const base = {
    records: [loose],
    activeId: null,
    onAssignConversationProject: () => {}
  };

  // No projects: nowhere to drop, so no drag.
  let root = renderSidebar({ ...base, projects: [] });
  expect(conversationRowLi(root, loose.title).props.draggable).toBe(false);
  root.unmount();

  // Compact (drawer): drag is pointer-only, so the menu stays the path.
  root = renderSidebar({ ...base, projects: [pilot], compact: true, open: true });
  expect(conversationRowLi(root, loose.title).props.draggable).toBe(false);
  root.unmount();

  // A reply is streaming: every write is refused, drag included.
  root = renderSidebar({ ...base, projects: [pilot], busy: true });
  expect(conversationRowLi(root, loose.title).props.draggable).toBe(false);
  root.unmount();

  // No writer: the row cannot be saved, so it does not offer a drag.
  root = renderSidebar({ records: [loose], projects: [pilot], activeId: null });
  expect(conversationRowLi(root, loose.title).props.draggable).toBe(false);
  root.unmount();
});

test("dragging a conversation out of a project offers the no-project target", () => {
  const pilot = project("pilot", "Pilot");
  const inside = inProject(recordAt("inside", new Date(2026, 10, 30, 9, 0)), "pilot");
  const calls: Array<[string, string | null]> = [];
  const root = renderSidebar({
    records: [inside],
    projects: [pilot],
    activeId: null,
    onAssignConversationProject: (id, projectId) => {
      calls.push([id, projectId]);
    }
  });

  // The row inside a collapsed project is not rendered until it is opened.
  act(() => {
    button(root, "Pilot, 1 thread")?.props.onClick();
  });
  const li = conversationRowLi(root, inside.title);
  const transfer = dragTransfer();
  act(() => {
    li.props.onDragStart({ dataTransfer: transfer, preventDefault: () => {} });
  });

  // The way out appears only while the row is in the air.
  const target = root.root.findByProps({ "data-testid": "m1-sidebar-no-project-drop" });
  expect(visibleText(target)).toContain("Remove from project");

  act(() => {
    target.props.onDragEnter({ dataTransfer: transfer, preventDefault: () => {} });
    target.props.onDragOver({ dataTransfer: transfer, preventDefault: () => {} });
  });
  expect(transfer.dropEffect).toBe("move");
  expect(
    root.root.findByProps({ "data-testid": "m1-sidebar-no-project-drop" }).props.className
  ).toContain("bg-m1-signal-soft");

  act(() => {
    root.root
      .findByProps({ "data-testid": "m1-sidebar-no-project-drop" })
      .props.onDrop({ dataTransfer: transfer, preventDefault: () => {} });
  });
  expect(calls).toEqual([[inside.id, null]]);
  // The drop ends the drag, so the target leaves with it.
  expect(root.root.findAllByProps({ "data-testid": "m1-sidebar-no-project-drop" })).toHaveLength(0);

  root.unmount();
});

test("a refused removal keeps the conversation in its project and says so", async () => {
  const pilot = project("pilot", "Pilot");
  const inside = inProject(recordAt("inside", new Date(2026, 10, 30, 9, 0)), "pilot");
  const root = renderSidebar({
    records: [inside],
    projects: [pilot],
    activeId: null,
    onAssignConversationProject: () => Promise.reject(new Error("refused"))
  });

  act(() => {
    button(root, "Pilot, 1 thread")?.props.onClick();
  });
  const transfer = dragTransfer();
  act(() => {
    conversationRowLi(root, inside.title).props.onDragStart({
      dataTransfer: transfer,
      preventDefault: () => {}
    });
  });
  act(() => {
    root.root
      .findByProps({ "data-testid": "m1-sidebar-no-project-drop" })
      .props.onDrop({ dataTransfer: transfer, preventDefault: () => {} });
  });
  await act(async () => {
    await Promise.resolve();
  });

  const error = root.root.findByProps({ "data-testid": "m1-sidebar-project-error" });
  expect(visibleText(error)).toBe("Couldn't remove it from the project. The thread has not moved.");
  // The row is still in the project, not in the flat conversation list.
  expect(conversationRowLi(root, inside.title)).toBeDefined();

  root.unmount();
});

test("a conversation outside a project has no no-project target to drop on", () => {
  const pilot = project("pilot", "Pilot");
  const loose = recordAt("loose", new Date(2026, 10, 30, 9, 0));
  const root = renderSidebar({
    records: [loose],
    projects: [pilot],
    activeId: null,
    onAssignConversationProject: () => {}
  });

  act(() => {
    conversationRowLi(root, loose.title).props.onDragStart({
      dataTransfer: dragTransfer(),
      preventDefault: () => {}
    });
  });
  expect(root.root.findAllByProps({ "data-testid": "m1-sidebar-no-project-drop" })).toHaveLength(0);

  root.unmount();
});

test("the no-project target ignores files and text", () => {
  const pilot = project("pilot", "Pilot");
  const inside = inProject(recordAt("inside", new Date(2026, 10, 30, 9, 0)), "pilot");
  const calls: Array<[string, string | null]> = [];
  const root = renderSidebar({
    records: [inside],
    projects: [pilot],
    activeId: null,
    onAssignConversationProject: (id, projectId) => {
      calls.push([id, projectId]);
    }
  });

  act(() => {
    button(root, "Pilot, 1 thread")?.props.onClick();
  });
  act(() => {
    conversationRowLi(root, inside.title).props.onDragStart({
      dataTransfer: dragTransfer(),
      preventDefault: () => {}
    });
  });

  const fileTransfer = { ...dragTransfer(), types: ["Files"] };
  const target = root.root.findByProps({ "data-testid": "m1-sidebar-no-project-drop" });
  let prevented = 0;
  act(() => {
    target.props.onDragOver({
      dataTransfer: fileTransfer,
      preventDefault: () => {
        prevented += 1;
      }
    });
    target.props.onDrop({
      dataTransfer: fileTransfer,
      preventDefault: () => {
        prevented += 1;
      }
    });
  });
  expect(prevented).toBe(0);
  expect(calls).toEqual([]);

  root.unmount();
});

test("a selected project clears the thread row it replaces", () => {
  const pilot = project("pilot", "Pilot");
  const inside = inProject(recordAt("inside", new Date(2026, 10, 30, 9, 0)), "pilot");
  const root = renderSidebar({
    records: [inside],
    projects: [pilot],
    activeId: inside.id,
    activeProjectId: "pilot"
  });
  const toggle = root.root.findByProps({ "data-testid": "m1-sidebar-project-toggle" });
  if (toggle.props["aria-expanded"] !== true) act(() => toggle.props.onClick());
  const row = root.root.findByProps({ "data-testid": "m1-sidebar-row" });
  expect(row.props["aria-current"]).toBeUndefined();
  const open = root.root.findByProps({ "data-testid": "m1-sidebar-project-open" });
  expect(open.props["aria-current"]).toBe("page");
  expect(open.props["data-active"]).toBe("true");
  root.unmount();
});

test("selecting a project fills only its header, not the threads inside it", () => {
  const pilot = project("pilot", "Pilot");
  const inside = inProject(recordAt("inside", new Date(2026, 10, 30, 9, 0)), "pilot");
  const root = renderSidebar({
    records: [inside],
    projects: [pilot],
    activeId: inside.id,
    activeProjectId: "pilot"
  });
  const toggle = root.root.findByProps({ "data-testid": "m1-sidebar-project-toggle" });
  if (toggle.props["aria-expanded"] !== true) act(() => toggle.props.onClick());

  const li = root.root.findByProps({ "data-testid": "m1-sidebar-project" });
  expect((li.props.className as string).split(/\s+/)).not.toContain("bg-m1-signal-soft");
  const open = root.root.findByProps({ "data-testid": "m1-sidebar-project-open" });
  const header = open.parent?.parent;
  expect((header?.props.className as string).split(/\s+/)).toContain("bg-m1-signal-soft");
  const row = root.root.findByProps({ "data-testid": "m1-sidebar-row" });
  expect((row.props.className as string).split(/\s+/)).not.toContain("bg-m1-signal-soft");
  root.unmount();
});

test("only the project owning the active thread steps its folder to signal ink", () => {
  const pilot = project("pilot", "Pilot");
  const atlas = project("atlas", "Atlas");
  const inside = inProject(recordAt("inside", new Date(2026, 10, 30, 9, 0)), "pilot");
  const root = renderSidebar({
    records: [inside],
    projects: [pilot, atlas],
    activeId: inside.id
  });
  const folderClass = (name: string) => {
    const open = root.root
      .findAllByProps({ "data-testid": "m1-sidebar-project-open" })
      .find((node) => node.props["aria-label"] === `Open project ${name}`);
    return open?.findAllByType("svg").find((node) => node.props.className?.includes?.("h-[15px]"))
      ?.props.className as string | undefined;
  };
  expect(folderClass("Pilot")).toContain("text-m1-signal-text");
  expect(folderClass("Atlas")).toContain("text-m1-ink-3");
  expect(folderClass("Atlas")).not.toContain("text-m1-signal-text");
  root.unmount();
});

test("an open project's page is marked selected in the rail", () => {
  const pilot = project("pilot", "Pilot");
  const loose = recordAt("loose", new Date(2026, 10, 30, 9, 0));
  const idle = renderSidebar({ records: [loose], projects: [pilot], activeId: null });
  const idleOpen = idle.root.findByProps({ "data-testid": "m1-sidebar-project-open" });
  expect(idleOpen.props["data-active"]).toBeUndefined();
  expect(idleOpen.props["aria-current"]).toBeUndefined();
  idle.unmount();

  const root = renderSidebar({
    records: [loose],
    projects: [pilot],
    activeId: null,
    activeProjectId: "pilot"
  });
  const open = root.root.findByProps({ "data-testid": "m1-sidebar-project-open" });
  expect(open.props["data-active"]).toBe("true");
  expect(open.props["aria-current"]).toBe("page");
  expect(open.props.className).toContain("text-m1-ink");
  const header = open.parent?.parent;
  expect((header?.props.className as string).split(/\s+/)).toContain("bg-m1-signal-soft");
  expect(
    (
      root.root.findByProps({ "data-testid": "m1-sidebar-project" }).props.className as string
    ).split(/\s+/)
  ).not.toContain("bg-m1-signal-soft");
  root.unmount();
});

test("a project's new-chat action starts a conversation filed into it", () => {
  const pilot = project("pilot", "Pilot");
  const renewal = project("renewal", "Renewal");
  const loose = recordAt("loose", new Date(2026, 10, 30, 9, 0));
  const calls: string[] = [];
  const root = renderSidebar({
    records: [loose],
    projects: [pilot, renewal],
    activeId: null,
    onNewChatInProject: (projectId) => {
      calls.push(projectId);
    }
  });

  const actions = root.root.findAllByProps({ "data-project-new-chat": "pilot" });
  expect(actions).toHaveLength(1);
  expect(actions[0]!.props["aria-label"]).toBe("New thread in Pilot");
  act(() => {
    actions[0]!.props.onClick();
  });
  expect(calls).toEqual(["pilot"]);

  // Each project names its own action.
  act(() => {
    root.root.findByProps({ "data-project-new-chat": "renewal" }).props.onClick();
  });
  expect(calls).toEqual(["pilot", "renewal"]);

  root.unmount();
});

test("a project offers no new-chat action when the shell supplies none", () => {
  const pilot = project("pilot", "Pilot");
  const loose = recordAt("loose", new Date(2026, 10, 30, 9, 0));
  const root = renderSidebar({ records: [loose], projects: [pilot], activeId: null });
  expect(root.root.findAllByProps({ "data-project-new-chat": "pilot" })).toHaveLength(0);
  root.unmount();
});

test("a move refused during a reply clears its notice when the reply ends", () => {
  const pilot = project("pilot", "Pilot");
  const loose = recordAt("loose", new Date(2026, 10, 30, 9, 0));
  const focused: string[] = [];
  const base = {
    records: [loose],
    projects: [pilot],
    activeId: null,
    onAssignConversationProject: () => {}
  };
  const root = renderSidebar(base, focused);

  act(() => {
    button(root, `Thread actions for ${loose.title}`)?.props.onClick();
  });
  act(() => {
    button(root, `Move ${loose.title} to a project`)?.props.onClick();
  });
  // The project step is open, so the reader is one click from a move.
  expect(root.root.findAllByProps({ role: "menuitemradio" })).toHaveLength(2);

  // A reply starts while they are choosing: the step closes and the row says
  // why the move did not happen instead of leaving them guessing.
  act(() => {
    root.update(<M1Sidebar {...props({ ...base, busy: true })} />);
  });

  expect(visibleText(root.root.findByProps({ "data-testid": "m1-sidebar-row-notice" }))).toBe(
    "A reply is still arriving. Stop it or wait before moving this thread."
  );
  // The refused move still hands focus to the one control that works.
  expect(focused.at(-1)).toBe("m1-sidebar-stop");
  expect(root.root.findAllByProps({ role: "menuitemradio" })).toHaveLength(0);

  // When the reply ends the explanation is stale; the row must not keep it.
  act(() => {
    root.update(<M1Sidebar {...props(base)} />);
  });
  expect(root.root.findAllByProps({ "data-testid": "m1-sidebar-row-notice" })).toHaveLength(0);

  root.unmount();
});

test("a reply in flight disables the project actions and refuses a move", () => {
  const pilot = project("pilot", "Pilot");
  const loose = recordAt("loose", new Date(2026, 10, 30, 9, 0));
  const calls: Array<[string, string | null]> = [];
  const root = renderSidebar({
    busy: true,
    records: [loose],
    projects: [pilot],
    activeId: null,
    onAssignConversationProject: (id, projectId) => {
      calls.push([id, projectId]);
    },
    onCreateProject: () => {},
    onRenameProject: () => {}
  });

  const projectKebab = button(root, "Project actions for Pilot");
  expect(projectKebab?.props.disabled).toBe(true);
  act(() => {
    projectKebab?.props.onClick();
  });
  expect(root.root.findAllByProps({ role: "menu" })).toHaveLength(0);

  const newProject = root.root.findByProps({ "data-testid": "m1-sidebar-new-project" });
  expect(newProject.props.disabled).toBe(true);
  // A new thread is not an edit to the running one, so it stays available.
  const newChat = root.root.findByProps({ "data-testid": "m1-sidebar-new-chat" });
  expect(newChat.props.disabled).toBeUndefined();

  // Even if the conversation menu were reachable, every item refuses.
  const rowKebab = button(root, `Thread actions for ${loose.title}`);
  expect(rowKebab?.props.disabled).toBe(true);
  expect(calls).toEqual([]);

  root.unmount();
});

test("a reply starting over a project menu closes it and focuses Stop", async () => {
  const pilot = project("pilot", "Pilot");
  const loose = recordAt("loose", new Date(2026, 10, 30, 9, 0));
  const focused: string[] = [];
  const root = renderSidebar(
    {
      records: [loose],
      projects: [pilot],
      activeId: null,
      onCreateProject: () => {},
      onRenameProject: () => {}
    },
    focused
  );

  act(() => {
    button(root, "Project actions for Pilot")?.props.onClick();
  });
  expect(root.root.findAllByProps({ role: "menu" })).toHaveLength(1);

  act(() => {
    root.update(
      <M1Sidebar
        {...props({
          records: [loose],
          projects: [pilot],
          activeId: null,
          busy: true,
          onCreateProject: () => {},
          onRenameProject: () => {}
        })}
      />
    );
  });

  expect(focused.at(-1)).toBe("m1-sidebar-stop");
  expect(root.root.findByProps({ role: "menu" }).props["data-state"]).toBe("closed");
  await waitForExit();
  expect(root.root.findAllByProps({ role: "menu" })).toHaveLength(0);

  root.unmount();
});

test("Escape and the arrow keys operate the project menu", async () => {
  const pilot = project("pilot", "Pilot");
  const loose = recordAt("loose", new Date(2026, 10, 30, 9, 0));
  const focused: string[] = [];
  const root = renderSidebar(
    { records: [loose], projects: [pilot], activeId: null, onRenameProject: () => {} },
    focused
  );

  act(() => {
    button(root, "Project actions for Pilot")?.props.onClick();
  });
  const menu = root.root.findByProps({ role: "menu" });
  // The menu opens on its first available action.
  expect(focused.at(-1)).toBe("Rename project Pilot");

  // Arrow, Home and End move between the items. react-test-renderer has no
  // layout, so the menu's own list is supplied directly.
  const items = [{ focus: () => focused.push("item-0") }, { focus: () => focused.push("item-1") }];
  const pressWithItems = (key: string) => {
    act(() => {
      (menu.props.onKeyDown as (event: Record<string, unknown>) => void)({
        key,
        preventDefault: () => {},
        stopPropagation: () => {},
        currentTarget: { querySelectorAll: () => items }
      });
    });
  };
  pressWithItems("ArrowDown");
  expect(focused.at(-1)).toBe("item-0");
  pressWithItems("End");
  expect(focused.at(-1)).toBe("item-1");
  pressWithItems("Home");
  expect(focused.at(-1)).toBe("item-0");

  act(() => {
    (menu.props.onKeyDown as (event: Record<string, unknown>) => void)({
      key: "Escape",
      preventDefault: () => {},
      stopPropagation: () => {}
    });
  });
  await waitForExit();
  expect(root.root.findAllByProps({ role: "menu" })).toHaveLength(0);
  expect(focused.at(-1)).toBe("Project actions for Pilot");

  root.unmount();
});

test("moving a conversation into a collapsed project reveals it and focuses the disclosure", () => {
  const pilot = project("pilot", "Pilot");
  const loose = recordAt("loose", new Date(2026, 10, 30, 9, 0));
  const focused: string[] = [];

  const nodeMock = (element: ReactElement): Record<string, unknown> => {
    const elementProps = element.props as Record<string, unknown>;
    if (element.type === "nav") {
      return { querySelector: () => null, querySelectorAll: () => [], focus: () => {} };
    }
    return {
      focus: () =>
        focused.push(
          (elementProps["aria-label"] as string | undefined) ??
            (elementProps["data-testid"] as string | undefined) ??
            "node"
        ),
      contains: () => false,
      querySelector: () => null,
      querySelectorAll: () => []
    };
  };

  let root!: ReactTestRenderer;
  act(() => {
    root = create(
      <M1Sidebar
        {...props({
          records: [loose],
          projects: [pilot],
          activeId: null,
          onAssignConversationProject: () => {}
        })}
      />,
      { createNodeMock: nodeMock }
    );
  });

  act(() => {
    button(root, `Thread actions for ${loose.title}`)?.props.onClick();
  });
  act(() => {
    button(root, `Move ${loose.title} to a project`)?.props.onClick();
  });
  act(() => {
    root.root
      .findByProps({ role: "menu" })
      .findAllByProps({ role: "menuitemradio" })[1]!
      .props.onClick();
  });

  // The write landed: the row is inside the project, which opens to show it.
  act(() => {
    root.update(
      <M1Sidebar
        {...props({
          records: [{ ...loose, projectId: "pilot" }],
          projects: [pilot],
          activeId: null,
          onAssignConversationProject: () => {}
        })}
      />
    );
  });

  const toggle = root.root.findByProps({ "data-testid": "m1-sidebar-project-toggle" });
  expect(toggle.props["aria-expanded"]).toBe(true);
  expect(focused.at(-1)).toBe("Pilot, 1 thread");
  expect(
    root.root
      .findAllByProps({ "data-testid": "m1-sidebar-row" })
      .map((row) => row.props["aria-label"])
  ).toEqual([`Open thread ${loose.title}`]);

  root.unmount();
});

test("projects come from the history repository when the shell does not pass them", async () => {
  const { repository } = repositoryHarness();
  await repository.load();
  const conversation = newConversation("gpt-oss-120b", "First prompt");
  const message = createMessage(conversation, [], {
    role: "user",
    text: "hello",
    deviceId: "device-a"
  });
  await repository.appendMessage(conversation, message);
  const projectId = await repository.createProject("Pilot");
  await repository.setConversationProject(conversation.id, projectId);

  const records = repository.getSnapshot();
  // The record resolves its repository, which is how the rail finds the
  // projects without a shell prop.
  expect(conversationRepositoryFor(records[0]!)).toBe(repository);

  const root = renderSidebar({ records, activeId: conversation.id });

  const toggle = root.root.findByProps({ "data-testid": "m1-sidebar-project-toggle" });
  expect(toggle.props["aria-label"]).toBe("Pilot, 1 thread");
  expect(toggle.props["aria-expanded"]).toBe(true);

  // Creating from the rail writes through the same repository.
  act(() => {
    root.root.findByProps({ "data-testid": "m1-sidebar-new-project" }).props.onClick();
  });
  const input = root.root.findByProps({ "data-testid": "m1-sidebar-project-name" });
  typeInto(input, "Renewal");
  pressKey(input, "Enter");
  await act(async () => {
    await Promise.resolve();
  });
  expect(repository.getProjects().map((project) => project.name)).toContain("Renewal");

  root.unmount();
  repository.dispose();
});

test("projects resolve from the shell repository with no records at all", async () => {
  const { repository } = repositoryHarness();
  await repository.load();
  await repository.createProject("Pilot");
  // No conversations means no record can name an owner; the shell-supplied
  // repository is the only way the section can exist.
  expect(repository.getSnapshot()).toEqual([]);

  const root = renderSidebar({ records: [], activeId: null, repository });

  const groups = root.root.findAllByProps({ "data-testid": "m1-sidebar-group" });
  expect(groups.map((group) => group.props["data-group"])).toEqual(["projects", "chats"]);
  const toggle = root.root.findByProps({ "data-testid": "m1-sidebar-project-toggle" });
  expect(toggle.props["aria-label"]).toBe("Pilot, 0 threads");
  expect(root.root.findAllByProps({ "data-testid": "m1-sidebar-empty" })).toHaveLength(1);

  // The create action is present and writes through the same repository.
  act(() => {
    root.root.findByProps({ "data-testid": "m1-sidebar-new-project" }).props.onClick();
  });
  const input = root.root.findByProps({ "data-testid": "m1-sidebar-project-name" });
  typeInto(input, "Renewal");
  pressKey(input, "Enter");
  await act(async () => {
    await Promise.resolve();
  });
  expect(repository.getProjects().map((project) => project.name)).toContain("Renewal");

  root.unmount();
  repository.dispose();
});

test("does not offer project actions when nothing can be written", () => {
  const pilot = project("pilot", "Pilot");
  const root = renderSidebar({ records: [record], projects: [pilot], activeId: null });

  // No repository and no handlers: the section is read-only, and it is not a
  // place to create anything.
  expect(root.root.findAllByProps({ "data-testid": "m1-sidebar-new-project" })).toHaveLength(0);
  expect(button(root, "Project actions for Pilot")).toBeUndefined();
  expect(root.root.findByProps({ "data-testid": "m1-sidebar-project-toggle" })).toBeDefined();

  act(() => {
    button(root, `Thread actions for ${record.title}`)?.props.onClick();
  });
  expect(button(root, `Move ${record.title} to a project`)).toBeUndefined();

  root.unmount();
});

test("archived conversations leave the flat list and the pinned section", () => {
  const live = recordAt("live", new Date(2026, 10, 30, 9, 0));
  const pinnedLive = {
    ...recordAt("pinned-live", new Date(2026, 10, 30, 8, 0)),
    pinnedAt: new Date(2026, 10, 30, 8, 30).toISOString()
  };
  const archived = archivedAt(
    recordAt("archived", new Date(2026, 10, 30, 7, 0)),
    new Date(2026, 10, 30, 10, 0)
  );
  const archivedPinned = {
    ...recordAt("archived-pinned", new Date(2026, 10, 30, 6, 0)),
    pinnedAt: new Date(2026, 10, 30, 6, 30).toISOString(),
    archivedAt: new Date(2026, 10, 30, 11, 0).toISOString()
  };

  const root = renderSidebar({
    records: [live, pinnedLive, archived, archivedPinned],
    activeId: live.id
  });

  const groups = root.root.findAllByProps({ "data-testid": "m1-sidebar-group" });
  expect(groups.map((group) => group.props["data-group"])).toEqual(["pinned", "chats", "archived"]);

  const pinnedRows = groups[0]!.findAllByProps({ "data-testid": "m1-sidebar-row" });
  expect(pinnedRows.map((row) => row.props["aria-label"])).toEqual([
    `Open thread ${pinnedLive.title}`
  ]);
  const listRows = root.root
    .findByProps({ "data-testid": "m1-sidebar-list" })
    .findAllByProps({ "data-testid": "m1-sidebar-row" });
  expect(listRows.map((row) => row.props["aria-label"])).toEqual([`Open thread ${live.title}`]);

  // The archived section is last and still collapsed, so its rows are not in
  // the default list at all.
  expect(groups[2]!.findAllByProps({ "data-testid": "m1-sidebar-row" })).toHaveLength(0);
  expect(groups[2]!.findAllByProps({ "data-testid": "m1-sidebar-archived-count" })).toHaveLength(0);
  expect(
    groups[2]!.findByProps({ "data-testid": "m1-sidebar-archived-toggle" }).props["aria-label"]
  ).toBe("Archived, 2 threads");

  root.unmount();
});

test("the archived section is a heading with a disclosure and an announced count", () => {
  const live = recordAt("live", new Date(2026, 10, 30, 9, 0));
  const archived = archivedAt(
    recordAt("archived", new Date(2026, 10, 29, 9, 0)),
    new Date(2026, 10, 30, 10, 0)
  );
  const pinned = {
    ...recordAt("pinned", new Date(2026, 10, 30, 8, 0)),
    pinnedAt: new Date(2026, 10, 30, 8, 30).toISOString()
  };
  const root = renderSidebar({ records: [live, pinned, archived], activeId: null });

  const section = root.root.findByProps({ "data-group": "archived" });
  const heading = section.findByType("h2");
  const headingId = heading.props.id as string;
  expect(headingId).toBeDefined();
  // The disclosure heading follows the same label rhythm as Pinned.
  // The plain label carries the rail padding itself; the button carries it
  // instead so the heading's hit area stays full width. The action case keeps
  // the label style off the heading: Tailwind preflight sets
  // `text-transform: none` on a button, so the style lives on the inner span
  // and has exactly one owner.
  const plainLabel = root.root.findByProps({ "data-group": "pinned" }).findByType("p");
  expect(plainLabel.props.className).toContain("px-4");
  expect(heading.props.className).toBeUndefined();

  let toggle = section.findByProps({ "data-testid": "m1-sidebar-archived-toggle" });
  // The label starts on the 32px text rail and the chevron ends on the row
  // pill's right edge (24px in), so the button pads asymmetrically.
  expect(toggle.props.className).toContain("pl-4");
  expect(toggle.props.className).toContain("pr-2");
  expect(toggle.props.className).not.toContain("uppercase");
  expect(toggle.props.className).not.toContain("tracking-[0.06em]");
  const labelSpan = toggle.findAllByType("span").find((span) => visibleText(span) === "Archived");
  expect(labelSpan?.props.className).toBe(
    "text-m1-2xs font-semibold leading-4 tracking-normal text-m1-ink-3"
  );
  expect(section.findAllByProps({ "data-testid": "m1-sidebar-archived-count" })).toHaveLength(0);
  expect(toggle.props["aria-expanded"]).toBe(false);
  // The count is announced once, as a phrase, and stays out of the visible label.
  expect(toggle.props["aria-label"]).toBe("Archived, 1 thread");
  expect(visibleText(toggle).replace(/\s+/g, " ").trim()).toBe("Archived");
  expect(toggle.props.className).not.toContain("min-h-11");
  expect(toggle.props.className).toContain("after:h-11");
  const listId = toggle.props["aria-controls"] as string;
  expect(listId).toBeDefined();
  const collapsed = root.root.findByProps({ id: listId });
  expect(collapsed.type).toBe("ul");
  expect(collapsed.children).toHaveLength(0);

  act(() => {
    toggle.props.onClick();
  });

  toggle = root.root.findByProps({ "data-testid": "m1-sidebar-archived-toggle" });
  expect(toggle.props["aria-expanded"]).toBe(true);
  const list = root.root.findByProps({ "data-group": "archived" }).findByProps({ id: listId });
  expect(list.type).toBe("ul");
  expect(list.props["aria-labelledby"]).toBe(headingId);
  const rows = root.root.findAllByProps({ "data-testid": "m1-sidebar-row" });
  expect(rows).toHaveLength(3);
  const archivedRow = rows.find(
    (row) => row.props["aria-label"] === `Open thread ${archived.title}`
  );
  expect(archivedRow).toBeDefined();
  // Same row style as the flat list; archived is a place, not a downgrade.
  expect(archivedRow?.props.className).toContain("min-h-11");
  expect(archivedRow?.props.className).toContain("md:min-h-8");

  act(() => {
    toggle.props.onClick();
  });
  expect(
    root.root.findByProps({ "data-testid": "m1-sidebar-archived-toggle" }).props["aria-expanded"]
  ).toBe(false);
  expect(root.root.findAllByProps({ "data-testid": "m1-sidebar-row" })).toHaveLength(2);

  root.unmount();
});

test("the count is announced in the plural when more than one is archived", () => {
  const first = archivedAt(
    recordAt("first", new Date(2026, 10, 30, 9, 0)),
    new Date(2026, 10, 30, 10, 0)
  );
  const second = archivedAt(
    recordAt("second", new Date(2026, 10, 30, 8, 0)),
    new Date(2026, 10, 30, 11, 0)
  );
  const root = renderSidebar({ records: [first, second], activeId: null });

  const toggle = root.root.findByProps({ "data-testid": "m1-sidebar-archived-toggle" });
  expect(toggle.props["aria-label"]).toBe("Archived, 2 threads");
  expect(visibleText(toggle).replace(/\s+/g, " ").trim()).toBe("Archived");

  root.unmount();
});

test("a pinned and archived conversation is only in the archived section when expanded", () => {
  const live = recordAt("live", new Date(2026, 10, 30, 9, 0));
  const pinnedArchived = {
    ...recordAt("pinned-archived", new Date(2026, 10, 29, 9, 0)),
    pinnedAt: new Date(2026, 10, 29, 10, 0).toISOString(),
    archivedAt: new Date(2026, 10, 30, 10, 0).toISOString()
  };

  // Opening it (here: reloading with it active) is what reveals the section.
  const root = renderSidebar({ records: [live, pinnedArchived], activeId: pinnedArchived.id });

  const groups = root.root.findAllByProps({ "data-testid": "m1-sidebar-group" });
  expect(groups.map((group) => group.props["data-group"])).toEqual(["chats", "archived"]);
  const archivedSection = groups[1]!;
  expect(
    archivedSection.findByProps({ "data-testid": "m1-sidebar-archived-toggle" }).props[
      "aria-expanded"
    ]
  ).toBe(true);
  const rows = archivedSection.findAllByProps({ "data-testid": "m1-sidebar-row" });
  expect(rows).toHaveLength(1);
  expect(rows[0]?.props["aria-label"]).toBe(`Open thread ${pinnedArchived.title}`);
  expect(rows[0]?.props["aria-current"]).toBe("true");

  root.unmount();
});

test("an archived active conversation expands the section once and never writes", () => {
  const live = recordAt("live", new Date(2026, 10, 30, 9, 0));
  const archived = archivedAt(
    recordAt("archived", new Date(2026, 10, 29, 9, 0)),
    new Date(2026, 10, 30, 10, 0)
  );
  const writes: Array<[string, string | null]> = [];
  const root = renderSidebar({
    records: [live, archived],
    activeId: archived.id,
    onSetConversationArchived: (id, value) => {
      writes.push([id, value]);
    }
  });

  let toggle = root.root.findByProps({ "data-testid": "m1-sidebar-archived-toggle" });
  expect(toggle.props["aria-expanded"]).toBe(true);
  expect(writes).toEqual([]);

  // The reader can still close it; later record changes must not force it open.
  act(() => {
    toggle.props.onClick();
  });
  expect(
    root.root.findByProps({ "data-testid": "m1-sidebar-archived-toggle" }).props["aria-expanded"]
  ).toBe(false);

  const another = recordAt("another", new Date(2026, 10, 30, 11, 0));
  act(() => {
    root.update(
      <M1Sidebar
        {...props({
          records: [live, archived, another],
          activeId: archived.id,
          onSetConversationArchived: () => {}
        })}
      />
    );
  });
  toggle = root.root.findByProps({ "data-testid": "m1-sidebar-archived-toggle" });
  expect(toggle.props["aria-expanded"]).toBe(false);
  expect(writes).toEqual([]);

  root.unmount();
});

test("archive and unarchive sit next to pin and stamp the click", () => {
  const calls: Array<[string, string | null]> = [];
  const focused: string[] = [];
  const live = recordAt("live", new Date(2026, 10, 30, 9, 0));
  const root = renderSidebar(
    {
      records: [live],
      activeId: null,
      onSetConversationPinned: () => {},
      onSetConversationArchived: (id, value) => {
        calls.push([id, value]);
      }
    },
    focused
  );

  act(() => {
    button(root, `Thread actions for ${live.title}`)?.props.onClick();
  });

  // Pin is still first, Archive follows it, Delete stays last.
  const items = root.root
    .findAllByProps({ role: "menuitem" })
    .map((item) => visibleText(item).trim());
  expect(items).toEqual(["Pin", "Archive", "Delete"]);

  act(() => {
    button(root, `Archive ${live.title}`)?.props.onClick();
  });
  expect(calls).toHaveLength(1);
  expect(calls[0]?.[0]).toBe(live.id);
  expect(Number.isFinite(Date.parse(calls[0]![1]!))).toBe(true);
  expect(focused.at(-1)).toBe("m1-sidebar-row-kebab");

  // The row moves into the collapsed section. Focus follows it to the control
  // that can reveal it instead of dropping to BODY.
  act(() => {
    root.update(
      <M1Sidebar
        {...props({
          records: [{ ...live, archivedAt: calls[0]![1]! }],
          activeId: null,
          onSetConversationArchived: (id, value) => {
            calls.push([id, value]);
          }
        })}
      />
    );
  });
  expect(focused.at(-1)).toBe("m1-sidebar-archived-toggle");

  act(() => {
    root.root.findByProps({ "data-testid": "m1-sidebar-archived-toggle" }).props.onClick();
  });
  act(() => {
    button(root, `Thread actions for ${live.title}`)?.props.onClick();
  });
  expect(button(root, `Unarchive ${live.title}`)).toBeDefined();
  act(() => {
    button(root, `Unarchive ${live.title}`)?.props.onClick();
  });
  expect(calls.at(-1)).toEqual([live.id, null]);

  root.unmount();
});

test("selecting an archived conversation opens it without unarchiving", () => {
  const archived = archivedAt(
    recordAt("archived", new Date(2026, 10, 30, 9, 0)),
    new Date(2026, 10, 30, 10, 0)
  );
  const selected: string[] = [];
  const archiveCalls: Array<[string, string | null]> = [];
  const root = renderSidebar({
    records: [archived],
    activeId: null,
    onSelectConversation: (id) => selected.push(id),
    onSetConversationArchived: (id, value) => {
      archiveCalls.push([id, value]);
    }
  });

  act(() => {
    root.root.findByProps({ "data-testid": "m1-sidebar-archived-toggle" }).props.onClick();
  });

  const row = root.root.findAllByProps({ "data-testid": "m1-sidebar-row" })[0]!;
  expect(row.props["aria-label"]).toBe(`Open thread ${archived.title}`);
  act(() => {
    row.props.onClick();
  });

  expect(selected).toEqual([archived.id]);
  expect(archiveCalls).toEqual([]);
  // Opening is not a state change: the row is still archived and the section
  // is still expanded.
  expect(
    root.root.findByProps({ "data-testid": "m1-sidebar-archived-toggle" }).props["aria-expanded"]
  ).toBe(true);

  root.unmount();
});

test("a refused archive says so and leaves the row live", async () => {
  const live = recordAt("live", new Date(2026, 10, 30, 9, 0));
  const root = renderSidebar({
    records: [live],
    activeId: null,
    onSetConversationArchived: () => Promise.reject(new Error("refused"))
  });

  act(() => {
    button(root, `Thread actions for ${live.title}`)?.props.onClick();
  });
  await act(async () => {
    button(root, `Archive ${live.title}`)?.props.onClick();
    await Promise.resolve();
  });

  expect(root.root.findAllByProps({ "data-group": "archived" })).toHaveLength(0);
  expect(root.root.findAllByProps({ "data-testid": "m1-sidebar-row" })).toHaveLength(1);
  const error = root.root.findByProps({ "data-testid": "m1-sidebar-row-error" });
  expect(error.props.role).toBe("status");
  expect(visibleText(error)).toBe("Couldn't archive. The thread is still in the list.");

  // Opening the menu again clears the stale message.
  act(() => {
    button(root, `Thread actions for ${live.title}`)?.props.onClick();
  });
  expect(root.root.findAllByProps({ "data-testid": "m1-sidebar-row-error" })).toHaveLength(0);
  expect(root.root.findAllByProps({ role: "menu" })).toHaveLength(1);

  root.unmount();
});

test("a refused unarchive says the conversation is still archived", async () => {
  const archived = archivedAt(
    recordAt("archived", new Date(2026, 10, 30, 9, 0)),
    new Date(2026, 10, 30, 10, 0)
  );
  const root = renderSidebar({
    records: [archived],
    activeId: archived.id,
    onSetConversationArchived: () => Promise.reject(new Error("refused"))
  });

  act(() => {
    button(root, `Thread actions for ${archived.title}`)?.props.onClick();
  });
  await act(async () => {
    button(root, `Unarchive ${archived.title}`)?.props.onClick();
    await Promise.resolve();
  });

  const error = root.root.findByProps({ "data-testid": "m1-sidebar-row-error" });
  expect(visibleText(error)).toBe("Couldn't unarchive. The thread is still archived.");
  expect(
    root.root.findByProps({ "data-testid": "m1-sidebar-archived-toggle" }).props["aria-expanded"]
  ).toBe(true);

  root.unmount();
});

test("a reply in flight refuses archiving without calling the writer", () => {
  const calls: Array<[string, string | null]> = [];
  const root = renderSidebar({
    busy: true,
    onSetConversationArchived: (id, value) => {
      calls.push([id, value]);
    }
  });

  const kebab = button(root, `Thread actions for ${record.title}`);
  expect(kebab?.props.disabled).toBe(true);
  act(() => {
    kebab?.props.onClick();
  });

  expect(root.root.findAllByProps({ role: "menu" })).toHaveLength(0);
  expect(calls).toEqual([]);
  // The row itself stays openable so another thread can be read while this
  // one streams.
  expect(root.root.findByProps({ "data-testid": "m1-sidebar-row" }).props.disabled).toBeUndefined();

  root.unmount();
});

test("unarchiving returns focus to the row's kebab in the flat list", () => {
  const focused: string[] = [];
  const archived = archivedAt(
    recordAt("archived", new Date(2026, 10, 30, 9, 0)),
    new Date(2026, 10, 30, 10, 0)
  );
  const live = recordAt("live", new Date(2026, 10, 30, 8, 0));
  let kebabIds: string[] = [];

  // The nav ref is the seam the real row-focus effect uses. This mock reports
  // the kebabs that exist after the unarchive render.
  const nodeMock = (element: ReactElement): Record<string, unknown> => {
    const elementProps = element.props as Record<string, unknown>;
    if (element.type === "nav") {
      return {
        querySelector: () => null,
        querySelectorAll: () =>
          kebabIds.map((id) => ({
            dataset: { conversationId: id },
            focus: () => focused.push(`kebab:${id}`)
          }))
      };
    }
    return {
      focus: () =>
        focused.push(
          (elementProps["data-testid"] as string | undefined) ??
            (elementProps["aria-label"] as string | undefined) ??
            "node"
        ),
      contains: () => false,
      querySelector: () => null,
      querySelectorAll: () => []
    };
  };

  let root!: ReactTestRenderer;
  act(() => {
    root = create(
      <M1Sidebar
        {...props({
          records: [archived, live],
          activeId: archived.id,
          onSetConversationArchived: () => {}
        })}
      />,
      { createNodeMock: nodeMock }
    );
  });

  act(() => {
    button(root, `Thread actions for ${archived.title}`)?.props.onClick();
  });
  act(() => {
    button(root, `Unarchive ${archived.title}`)?.props.onClick();
  });

  kebabIds = [archived.id, live.id];
  act(() => {
    root.update(
      <M1Sidebar
        {...props({
          records: [{ ...archived, archivedAt: null }, live],
          activeId: archived.id,
          onSetConversationArchived: () => {}
        })}
      />
    );
  });

  expect(focused.at(-1)).toBe(`kebab:${archived.id}`);

  root.unmount();
});

/* -------------------------------------------------------------------------- */
/* Branch provenance                                                         */
/* -------------------------------------------------------------------------- */

function branchOf(origin: ConversationRecord, id = "conversation-branch"): ConversationRecord {
  return {
    ...recordWith(id, "Chase email", new Date(2026, 10, 30, 10, 0), ["A copied prompt"]),
    forkedFromConversationId: origin.id,
    forkedFromMessageId: origin.messages[0]?.id ?? null
  };
}

test("only a forked row carries the branch glyph, before its title", () => {
  const origin = recordWith("conversation-origin", "Invoice subject", new Date(2026, 10, 30, 9, 0));
  const branch = branchOf(origin);
  const root = renderSidebar({ records: [origin, branch], activeId: branch.id });

  const glyphs = root.root.findAll(
    (node) => node.type === "svg" && node.props["data-testid"] === "m1-sidebar-branch-glyph"
  );
  expect(glyphs).toHaveLength(1);
  expect(glyphs[0]?.props.className).toContain("text-m1-signal-text");

  const branchRow = button(root, "Open thread Chase email");
  const title = branchRow?.findByProps({ "data-testid": "m1-sidebar-row-title" });
  expect(title?.props.children).toBe("Chase email");
  // The row owns one gap between its glyph, title and trailing tag.
  expect(title?.parent?.props.className).toContain("gap-2");

  root.unmount();
});

test("a remote project names its host while local and nested rows stay unmarked", () => {
  const pilot = project("pilot", "Pilot");
  const inside = inProject(recordAt("inside", new Date(2026, 10, 30, 9, 0)), "pilot");
  const loose = recordAt("loose", new Date(2026, 10, 30, 8, 0));
  const root = renderSidebar({
    records: [inside, loose],
    projects: [pilot],
    activeId: "inside",
    remoteTargets: { pilot: { alias: "studio", path: "/home/reader/pilot" } }
  });

  // Only the remote project row is named. Its nested child inherits the
  // target, and the loose local row is the default: neither repeats a tag.
  const tags = root.root.findAllByProps({ "data-testid": "m1-sidebar-device-tag" });
  expect(tags.map((tag) => tag.props["aria-label"])).toEqual(["Runs on studio"]);
  expect(visibleText(tags[0]!).trim()).toBe("studio");
  expect(tags[0]!.props["data-device-kind"]).toBe("remote");
  expect(
    root.root.findByProps({ "data-testid": "m1-sidebar-project" }).findAllByProps({
      "data-testid": "m1-sidebar-device-tag"
    })
  ).toHaveLength(1);
  const looseRow = root.root
    .findByProps({ "data-testid": "m1-sidebar-list" })
    .findByProps({ "data-testid": "m1-sidebar-row" });
  expect(looseRow.findAllByProps({ "data-testid": "m1-sidebar-device-tag" })).toHaveLength(0);

  // The selected project's open folder steps to signal ink, while the project
  // title keeps its weight and ink.
  const open = root.root.findByProps({ "data-testid": "m1-sidebar-project-open" });
  const folder = open
    .findAllByType("svg")
    .find((node) => node.props.className?.includes?.("h-[15px]"));
  expect(folder?.props.className).toContain("text-m1-signal-text");
  expect(visibleText(open).replace(/\s+/g, " ").trim()).toBe("Pilot studio");

  root.unmount();
});

test("a running chat keeps its own glyph and gains a rotating ring", () => {
  const other = recordAt("other", new Date(2026, 10, 30, 8, 0));
  const busy = recordAt("busy", new Date(2026, 10, 30, 9, 0));
  const root = renderSidebar({
    records: [busy, other],
    activeId: other.id,
    busy: false,
    runningIds: new Set([busy.id])
  });
  // The active row is the other thread; the busy one keeps its normal
  // message glyph (never an activity pulse) and gains one ring around the row.
  const rows = root.root.findAllByProps({ "data-testid": "m1-sidebar-row" });
  expect(rows).toHaveLength(2);
  const glyphIn = (row: ReactTestInstance) =>
    row.findAll(
      (node) => node.type === "svg" && node.props["data-testid"] === "m1-sidebar-chat-glyph"
    )[0]!;
  expect(glyphIn(rows[0]!).props.className).toContain("text-m1-ink-3");
  expect(glyphIn(rows[1]!).props.className).toContain("text-m1-signal-text");
  expect(root.root.findAllByProps({ "data-testid": "m1-sidebar-running-ring" })).toHaveLength(1);
  expect(
    rows[0]!.parent!.findAllByProps({ "data-testid": "m1-sidebar-running-ring" })
  ).toHaveLength(1);
  expect(
    rows[1]!.parent!.findAllByProps({ "data-testid": "m1-sidebar-running-ring" })
  ).toHaveLength(0);
  expect(rows[0]!.props.disabled).toBeUndefined();
  expect(rows[1]!.props.disabled).toBeUndefined();
  root.unmount();
});

test("the row menu opens the original chat when the origin is live", () => {
  const origin = recordWith("conversation-origin", "Invoice subject", new Date(2026, 10, 30, 9, 0));
  const branch = branchOf(origin);
  const selected: string[] = [];
  const focused: string[] = [];
  const root = renderSidebar(
    {
      records: [origin, branch],
      activeId: branch.id,
      onSelectConversation: (id) => selected.push(id)
    },
    focused
  );

  act(() => {
    button(root, "Thread actions for Chase email")?.props.onClick();
  });

  const item = button(root, "Open the thread this was copied from");
  expect(item).toBeDefined();
  // Navigation leads the menu, so keyboard focus lands on it first.
  expect(focused.at(-1)).toBe("Open the thread this was copied from");

  act(() => item?.props.onClick());
  expect(selected).toEqual(["conversation-origin"]);
  expect(button(root, "Thread actions for Chase email")?.props["aria-expanded"]).toBe(false);

  root.unmount();
});

test("settings mode replaces the chat list with the six sections", () => {
  const selected: string[] = [];
  let backs = 0;
  const root = renderSidebar({
    settings: {
      active: "data",
      onSelect: (tab) => selected.push(tab),
      onBack: () => {
        backs += 1;
      }
    }
  });

  // The rail is a settings index while the page is open: no conversations, no
  // new-chat action, and no account footer to reopen what is already open.
  expect(root.root.findAllByProps({ "data-testid": "m1-sidebar-row" })).toHaveLength(0);
  expect(root.root.findAllByProps({ "data-testid": "m1-new-chat" })).toHaveLength(0);
  expect(root.root.findAllByProps({ "data-testid": "m1-account-avatar" })).toHaveLength(0);

  const nav = root.root.findByProps({ "data-testid": "m1-settings-nav" });
  expect(nav.props["aria-label"]).toBe("Settings");
  // The label and the tab rows share one 32 px text rail: nav px-4 + label
  // px-4, with the row pills 8 px inside the content. Tab title text follows
  // each row's icon, the same rule as a glyph row.
  const settingsLabel = nav.findByType("p");
  expect(visibleText(settingsLabel)).toBe("Settings");
  expect(settingsLabel.props.className).toContain("px-4");
  expect(
    root.root.findByProps({ "data-testid": "m1-settings-tab-data" }).props.className
  ).toContain("px-2");
  expect(visibleText(nav)).toContain("Appearance");
  expect(visibleText(nav)).toContain("Instructions");
  expect(visibleText(nav)).toContain("Data");
  expect(visibleText(nav)).not.toContain("Devices");
  expect(visibleText(nav)).toContain("Permissions");
  expect(visibleText(nav)).toContain("Trust");
  expect(visibleText(root.root.findByProps({ "data-testid": "m1-settings-nav-email" }))).toBe(
    "person@example.test"
  );
  expect(visibleText(root.root.findByProps({ "data-testid": "m1-settings-nav-back" }))).toContain(
    "Back to chat"
  );
  // The Account tab was removed; sign-out lives in the account menu.
  expect(visibleText(nav)).not.toContain("Account");
  expect(root.root.findAllByProps({ "data-testid": "m1-settings-tab-account" })).toHaveLength(0);
  expect(
    root.root.findByProps({ "data-testid": "m1-settings-tab-data" }).props["aria-current"]
  ).toBe("page");
  expect(
    root.root.findByProps({ "data-testid": "m1-settings-tab-trust" }).props["aria-current"]
  ).toBeUndefined();

  act(() => root.root.findByProps({ "data-testid": "m1-settings-tab-trust" }).props.onClick());
  expect(selected).toEqual(["trust"]);

  act(() => root.root.findByProps({ "data-testid": "m1-settings-nav-back" }).props.onClick());
  expect(backs).toBe(1);

  root.unmount();
});

test("settings can hide tabs the shell does not offer", () => {
  const root = renderSidebar({
    settings: {
      active: "appearance",
      tabs: ["appearance", "trust"],
      onSelect: () => {},
      onBack: () => {}
    }
  });

  expect(root.root.findAllByProps({ "data-testid": "m1-settings-tab-appearance" })).toHaveLength(1);
  expect(root.root.findAllByProps({ "data-testid": "m1-settings-tab-trust" })).toHaveLength(1);
  expect(root.root.findAllByProps({ "data-testid": "m1-settings-tab-permissions" })).toHaveLength(
    0
  );

  root.unmount();
});

test("the original-chat item is absent when the origin is archived or gone", () => {
  const origin = recordWith("conversation-origin", "Invoice subject", new Date(2026, 10, 30, 9, 0));
  const branch = branchOf(origin);

  const archived = renderSidebar({
    records: [{ ...origin, archivedAt: "2026-11-30T10:00:00.000Z" }, branch],
    activeId: branch.id
  });
  act(() => {
    button(archived, "Thread actions for Chase email")?.props.onClick();
  });
  expect(button(archived, "Open the thread this was copied from")).toBeUndefined();
  // The row still says where it came from, even when the way back is gone.
  expect(
    archived.root.findAll(
      (node) => node.type === "svg" && node.props["data-testid"] === "m1-sidebar-branch-glyph"
    )
  ).toHaveLength(1);
  archived.unmount();

  const missing = renderSidebar({ records: [branch], activeId: branch.id });
  act(() => {
    button(missing, "Thread actions for Chase email")?.props.onClick();
  });
  expect(button(missing, "Open the thread this was copied from")).toBeUndefined();
  missing.unmount();
});

test("a collapsed rail keeps the plan and account details reachable", () => {
  const planOpened: Array<HTMLButtonElement | null> = [];
  const focused: string[] = [];
  const root = renderSidebar(
    {
      collapsed: true,
      plan: {
        open: true,
        onOpen: (trigger) => planOpened.push(trigger),
        label: "Usage limit reached",
        actionLabel: "Upgrade",
        attention: true
      },
      onOpenPlan: () => {},
      planLabel: "Free",
      onOpenSecurity: () => {},
      onOpenHelp: () => {},
      onSignOut: () => {}
    },
    focused
  );

  const plan = root.root.findByProps({ "data-testid": "m1-sidebar-plan" });
  expect(plan.props["aria-label"]).toBe("Usage limit reached: Upgrade");
  expect(plan.props.title).toBe("Usage limit reached · Upgrade");
  expect(plan.props["aria-current"]).toBe("page");
  expect(plan.props.className).toContain("text-m1-signal-text");
  const trigger = { focus: () => focused.push("plan-trigger") } as unknown as HTMLButtonElement;
  act(() => plan.props.onClick({ currentTarget: trigger }));
  expect(planOpened).toEqual([trigger]);

  // Focus entering the footer is not a request for history; the account and
  // plan controls own their own surfaces.
  act(() => {
    root.root.findByProps({ "data-testid": "m1-sidebar" }).props.onFocusCapture({
      target: {
        closest: (selector: string) =>
          selector === '[data-testid="m1-sidebar-rail-footer"]' ? {} : null
      }
    });
  });
  expect(root.root.findAllByProps({ "data-testid": "m1-sidebar-peek" })).toHaveLength(0);

  // The collapsed trigger is the avatar plus a tone mark; the tooltip names
  // both the account and its ambient state, and the menu repeats them.
  const account = button(root, "Account and settings");
  expect(account?.props.title).toBe("person@example.test · Saved on this device");
  const status = root.root.findByProps({ "data-testid": "m1-account-status" });
  expect(status.props.className).toContain("bg-m1-ink-3");
  expect(status.props.className).toContain("absolute");
  expect(JSON.stringify(root.toJSON())).toContain("person@example.test");

  act(() => account?.props.onClick());
  const menu = root.root.findByProps({ "data-testid": "m1-account-menu" });
  expect(menu.props.className).toContain("left-[calc(100%_+_0.5rem)]");
  expect(menu.props.className).toContain("w-60");
  expect(root.root.findByProps({ "data-testid": "m1-account-menu-account" }).props.children).toBe(
    "person@example.test"
  );
  expect(root.root.findByProps({ "data-testid": "m1-account-menu-status" }).props.children).toBe(
    "Saved on this device"
  );
  expect(focused.at(-1)).toBe("m1-account-menu-plan");

  root.unmount();
});

test("a collapsed rail marks a pending account status with its tone", () => {
  const root = renderSidebar({
    collapsed: true,
    statusTone: "pending",
    statusLabel: "Syncing"
  });
  const status = root.root.findByProps({ "data-testid": "m1-account-status" });
  expect(status.props.className).toContain("bg-m1-warning");
  root.unmount();
});

test("a collapsed rail still shows the sections, because they are the only nav", () => {
  const root = renderSidebar({
    collapsed: true,
    settings: { active: "appearance", onSelect: () => {}, onBack: () => {} }
  });

  expect(root.root.findAllByProps({ "data-testid": "m1-settings-nav" })).toHaveLength(1);
  // The collapse control would hide the sections; it is not offered here.
  expect(button(root, "Collapse sidebar")).toBeUndefined();

  root.unmount();
});

test("choosing a tab on compact closes the drawer first", () => {
  const events: string[] = [];
  const root = renderSidebar({
    compact: true,
    open: true,
    onCloseDrawer: () => events.push("close"),
    settings: {
      active: "appearance",
      onSelect: (tab) => events.push(tab),
      onBack: () => events.push("back")
    }
  });

  act(() => root.root.findByProps({ "data-testid": "m1-settings-tab-data" }).props.onClick());
  expect(events).toEqual(["close", "data"]);

  act(() => root.root.findByProps({ "data-testid": "m1-settings-nav-back" }).props.onClick());
  expect(events).toEqual(["close", "data", "close", "back"]);

  root.unmount();
});

test("the Connectors destination is absent without the connector runtime", () => {
  const root = renderSidebar();

  expect(root.root.findAllByProps({ "data-testid": "m1-sidebar-connectors" })).toHaveLength(0);

  root.unmount();
});

test("sidebar rows, kebabs, and header actions carry press feedback", () => {
  const pilot = project("pilot", "Pilot");
  const root = renderSidebar({ projects: [pilot], activeId: null });

  const row = root.root.findByProps({ "data-testid": "m1-sidebar-row" });
  expect(row.props.className).toContain("m1-press");
  const kebab = root.root.findByProps({ "data-testid": "m1-sidebar-row-kebab" });
  expect(kebab.props.className).toContain("m1-press-icon");
  const open = root.root.findByProps({ "data-testid": "m1-sidebar-project-open" });
  expect(open.props.className).toContain("m1-press");
  const newChat = root.root.findByProps({ "data-testid": "m1-sidebar-new-chat" });
  expect(newChat.props.className).toContain("m1-press-icon");

  root.unmount();
});

test("a newly created project row enters softly while existing rows stay still", async () => {
  const fresh = project("fresh", "Fresh project");
  const existing = project("existing", "Existing");
  let root!: ReactTestRenderer;
  act(() => {
    root = create(
      <M1Sidebar
        {...props({
          records: [],
          projects: [],
          activeId: null,
          onCreateProject: () => "fresh"
        })}
      />
    );
  });

  act(() => {
    root.root.findByProps({ "data-testid": "m1-sidebar-new-project" }).props.onClick();
  });
  act(() => {
    typeInto(root.root.findByProps({ "data-testid": "m1-sidebar-project-name" }), "Fresh project");
  });
  act(() => {
    pressKey(root.root.findByProps({ "data-testid": "m1-sidebar-project-name" }), "Enter");
  });
  await act(async () => {
    await Promise.resolve();
  });
  act(() => {
    root.update(
      <M1Sidebar
        {...props({
          records: [],
          projects: [fresh, existing],
          activeId: null,
          onCreateProject: () => "fresh"
        })}
      />
    );
  });

  const rows = root.root.findAllByProps({ "data-testid": "m1-sidebar-project" });
  const freshRow = rows.find((row) => row.props["data-project-id"] === "fresh");
  const existingRow = rows.find((row) => row.props["data-project-id"] === "existing");
  expect(freshRow?.props.className).toContain("m1-enter");
  expect(existingRow?.props.className).not.toContain("m1-enter");

  root.unmount();
});

test("conversation menu holds an inert exit frame before unmounting", async () => {
  const root = renderSidebar();
  act(() => button(root, `Thread actions for ${record.title}`)?.props.onClick());

  const openMenu = root.root.findByProps({ role: "menu" });
  expect(openMenu.props["data-state"]).toBe("open");
  expect(openMenu.props.className).toContain("animate-in");

  act(() => {
    openMenu.props.onKeyDown({
      key: "Escape",
      preventDefault: () => {},
      stopPropagation: () => {}
    });
  });

  const exiting = root.root.findByProps({ role: "menu" });
  expect(exiting.props["data-state"]).toBe("closed");
  expect(exiting.props["aria-hidden"]).toBe(true);
  expect(exiting.props.inert).toBe("");
  expect(exiting.props.className).toContain("animate-out");
  expect(exiting.props.className).toContain("pointer-events-none");

  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 250));
  });
  expect(root.root.findAllByProps({ role: "menu" })).toHaveLength(0);
  root.unmount();
});

test("project menu holds an inert exit frame before unmounting", async () => {
  const root = renderSidebar({
    records: [],
    projects: [project("pilot", "Pilot")],
    activeId: null,
    onRenameProject: () => {},
    onDeleteProject: () => {}
  });
  act(() => button(root, "Project actions for Pilot")?.props.onClick());

  const openMenu = root.root.findByProps({ role: "menu" });
  expect(openMenu.props["data-state"]).toBe("open");

  act(() => {
    openMenu.props.onKeyDown({
      key: "Escape",
      preventDefault: () => {},
      stopPropagation: () => {}
    });
  });

  const exiting = root.root.findByProps({ role: "menu" });
  expect(exiting.props["data-state"]).toBe("closed");
  expect(exiting.props.inert).toBe("");
  expect(exiting.props["aria-hidden"]).toBe(true);
  expect(exiting.props.className).toContain("animate-out");

  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 250));
  });
  expect(root.root.findAllByProps({ role: "menu" })).toHaveLength(0);
  root.unmount();
});

test("a menu action that replaces the row does not leave an exit frame", () => {
  const root = renderSidebar();
  act(() => button(root, `Thread actions for ${record.title}`)?.props.onClick());
  act(() => button(root, `Delete ${record.title}`)?.props.onClick());

  expect(root.root.findAllByProps({ role: "menu" })).toHaveLength(0);
  expect(root.root.findAllByProps({ role: "alertdialog" })).toHaveLength(1);
  root.unmount();
});

test("a destination page clears the selected thread row until it closes", () => {
  const connectors = renderSidebar({
    records: [record],
    activeId: record.id,
    connectors: { open: true, onOpen: () => {} }
  });
  expect(
    connectors.root.findByProps({ "data-testid": "m1-sidebar-row" }).props["data-active"]
  ).toBeUndefined();
  connectors.unmount();

  const hosts = renderSidebar({
    records: [record],
    activeId: record.id,
    hosts: { open: true, onOpen: () => {} }
  });
  expect(
    hosts.root.findByProps({ "data-testid": "m1-sidebar-row" }).props["data-active"]
  ).toBeUndefined();
  hosts.unmount();

  const chat = renderSidebar({
    records: [record],
    activeId: record.id,
    connectors: { open: false, onOpen: () => {} }
  });
  expect(chat.root.findByProps({ "data-testid": "m1-sidebar-row" }).props["data-active"]).toBe(
    "true"
  );
  chat.unmount();
});

test("the Connectors destination is a rail row above Projects and reports its state", () => {
  const opened: Array<HTMLButtonElement | null> = [];
  const root = renderSidebar({
    records: [],
    activeId: null,
    connectors: { open: true, onOpen: (trigger) => opened.push(trigger) }
  });

  const row = root.root.findByProps({ "data-testid": "m1-sidebar-connectors" });
  expect(row.props["aria-current"]).toBe("page");
  // The same row geometry as every other rail row: 44 px phone, 32 px desktop.
  expect(row.props.className).toContain("min-h-11");
  expect(row.props.className).toContain("md:min-h-8");
  expect(row.props.className).toContain("bg-m1-signal-soft");

  act(() => row.props.onClick({ currentTarget: { id: "trigger" } }));
  expect(opened).toHaveLength(1);

  root.unmount();
});

test("the plan footer row and account menu open Plan and show plan state", () => {
  const focused: string[] = [];
  const triggers: Array<HTMLButtonElement | null> = [];
  const opened: string[] = [];
  const root = renderSidebar(
    {
      plan: {
        open: false,
        onOpen: (trigger) => triggers.push(trigger),
        label: "Free plan",
        actionLabel: "Upgrade"
      },
      onOpenPlan: () => opened.push("plan"),
      planLabel: "Free",
      onOpenSecurity: () => {},
      onOpenHelp: () => {},
      onSignOut: () => {}
    },
    focused
  );

  const row = root.root.findByProps({ "data-testid": "m1-sidebar-plan" });
  expect(visibleText(row)).toContain("Free plan");
  expect(visibleText(row)).toContain("Upgrade");
  expect(row.props["aria-current"]).toBeUndefined();
  const trigger = { focus: () => focused.push("plan-trigger") } as unknown as HTMLButtonElement;
  act(() => row.props.onClick({ currentTarget: trigger }));
  expect(triggers).toEqual([trigger]);

  act(() => button(root, "Account and settings")?.props.onClick());
  expect(focused.at(-1)).toBe("m1-account-menu-plan");
  act(() => root.root.findByProps({ "data-testid": "m1-account-menu-plan" }).props.onClick());
  expect(opened).toEqual(["plan"]);
  root.unmount();

  const active = renderSidebar({
    plan: {
      open: true,
      onOpen: () => {},
      label: "Usage limit reached",
      actionLabel: "Upgrade",
      attention: true
    }
  });
  const activeRow = active.root.findByProps({ "data-testid": "m1-sidebar-plan" });
  expect(activeRow.props["aria-current"]).toBe("page");
  expect(visibleText(activeRow)).toContain("Usage limit reached");
  active.unmount();
});
