import { expect, test } from "bun:test";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import {
  M1BranchesSheet,
  type M1BranchesAncestor,
  type M1BranchesChat,
  type M1BranchesVersionGroup
} from "./M1BranchesSheet";

const NOW = new Date(2026, 10, 30, 12, 0, 0);

const GROUPS: M1BranchesVersionGroup[] = [
  {
    key: "message-1",
    label: "Give me a subject line for the invoice email.",
    currentId: "reply-2",
    versions: [
      { id: "reply-1", excerpt: "Invoice for November — due 15 December" },
      { id: "reply-2", excerpt: "Chasing invoice INV-2481" }
    ]
  }
];

const BRANCHES: M1BranchesChat[] = [
  {
    id: "chat-branch",
    title: "Chase email next steps",
    messageCount: 3,
    activityAt: "2026-11-28T10:00:00.000Z"
  }
];

const ANCESTRY: M1BranchesAncestor[] = [
  { id: "chat-origin", title: "Invoice subject" },
  { id: "chat-branch", title: "Chase email next steps", current: true }
];

function textOf(node: import("react-test-renderer").ReactTestInstance): string {
  return node.children.map((child) => (typeof child === "string" ? child : textOf(child))).join("");
}

function renderSheet(overrides: Partial<Parameters<typeof M1BranchesSheet>[0]> = {}) {
  const calls: string[] = [];
  let root!: ReactTestRenderer;
  act(() => {
    root = create(
      <M1BranchesSheet
        open
        onOpenChange={(open) => calls.push(`open:${open}`)}
        conversationTitle="Chase email next steps"
        ancestry={ANCESTRY}
        versionGroups={GROUPS}
        branches={BRANCHES}
        onSelectVersion={(key, id) => calls.push(`version:${key}:${id}`)}
        onSelectBranch={(id) => calls.push(`branch:${id}`)}
        now={NOW}
        {...overrides}
      />
    );
  });
  return { root, calls };
}

test("the current version is tagged and marked, and selecting one closes the panel", () => {
  const { root, calls } = renderSheet();
  const rows = root.root.findAllByProps({ "data-testid": "m1-branches-version" });
  expect(rows).toHaveLength(2);

  expect(rows[0]?.props["aria-current"]).toBeUndefined();
  expect(rows[1]?.props["aria-current"]).toBe("true");
  expect(textOf(rows[1]!)).toContain("Current");
  expect(textOf(rows[0]!)).not.toContain("Current");

  act(() => rows[0]?.props.onClick());
  expect(calls).toEqual(["open:false", "version:message-1:reply-1"]);
  root.unmount();
});

test("a branched chat navigates and closes", () => {
  const { root, calls } = renderSheet();
  const row = root.root.findByProps({ "data-testid": "m1-branches-chat" });

  expect(textOf(row)).toContain("Chase email next steps");
  expect(textOf(row)).toContain("3 messages");
  expect(textOf(row)).toContain("2 days ago");

  act(() => row.props.onClick());
  expect(calls).toEqual(["open:false", "branch:chat-branch"]);
  root.unmount();
});

test("ancestry is a chain of links ending in the current chat", () => {
  const { root, calls } = renderSheet();
  const ancestry = root.root.findByProps({ "data-testid": "m1-branches-ancestry" });
  const buttons = ancestry.findAllByType("button");

  expect(buttons).toHaveLength(1);
  expect(buttons[0]?.props["aria-label"]).toBe("Open Invoice subject");
  expect(ancestry.findAllByProps({ "aria-current": "true" })).toHaveLength(1);

  act(() => buttons[0]?.props.onClick());
  expect(calls).toEqual(["open:false", "branch:chat-origin"]);
  root.unmount();
});

test("empty sections are omitted, and an empty panel says so", () => {
  const onlyVersions = renderSheet({ ancestry: [], branches: [] });
  expect(
    onlyVersions.root.root.findAllByProps({ "data-testid": "m1-branches-versions" })
  ).toHaveLength(1);
  expect(
    onlyVersions.root.root.findAllByProps({ "data-testid": "m1-branches-chats" })
  ).toHaveLength(0);
  expect(
    onlyVersions.root.root.findAllByProps({ "data-testid": "m1-branches-ancestry" })
  ).toHaveLength(0);
  onlyVersions.root.unmount();

  const empty = renderSheet({ ancestry: [], versionGroups: [], branches: [] });
  expect(textOf(empty.root.root)).toContain("No other versions yet.");
  empty.root.unmount();
});

test("versions are disabled while a reply is arriving", () => {
  const { root } = renderSheet({ versionsDisabled: true });
  const rows = root.root.findAllByProps({ "data-testid": "m1-branches-version" });
  expect(rows.every((row) => row.props.disabled === true)).toBe(true);
  root.unmount();
});

test("version and branch rows press with the motion kit", () => {
  const { root } = renderSheet();
  for (const testId of ["m1-branches-version", "m1-branches-chat"]) {
    const rows = root.root.findAllByProps({ "data-testid": testId });
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.every((row) => String(row.props.className).includes("m1-press"))).toBe(true);
  }
  root.unmount();
});
