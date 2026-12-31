import { expect, test } from "bun:test";
import type { ReactElement } from "react";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { WorkspaceResetDialog } from "./WorkspaceResetDialog";

function collect(node: unknown): string {
  if (typeof node === "string") return node;
  if (Array.isArray(node)) return node.map(collect).join("");
  if (typeof node === "object" && node !== null && "children" in node) {
    return collect((node as { readonly children?: unknown }).children);
  }
  return "";
}

class FakeElement {
  focus() {}
}

function render(element: ReactElement): ReactTestRenderer {
  let root!: ReactTestRenderer;
  act(() => {
    root = create(element);
  });
  return root;
}

test("reset dialog renders exact copy, busy lock, and inline error", () => {
  let cancels = 0;
  let confirms = 0;
  const root = render(
    <WorkspaceResetDialog
      busy={false}
      error="Reset didn't finish. Try again."
      onCancel={() => {
        cancels += 1;
      }}
      onConfirm={() => {
        confirms += 1;
      }}
    />
  );
  const dialog = root.root.findByProps({ "data-testid": "m1-workspace-reset-dialog" });
  expect(dialog.props.role).toBe("alertdialog");
  expect(dialog.props["aria-modal"]).toBe("true");
  expect(dialog.props["aria-labelledby"]).toBeTruthy();
  expect(dialog.props["aria-describedby"]).toBeTruthy();
  const t = collect(root.toJSON());
  expect(t).toContain("Delete threads and reset?");
  expect(t).toContain(
    "Threads are deleted from Cottage. Other devices stop syncing and can still read the threads saved on them. This can't be undone."
  );
  expect(t).toContain("Reset didn't finish. Try again.");
  const alert = root.root.findAllByProps({ role: "alert" });
  expect(alert.length).toBe(1);
  const buttons = root.root.findAllByType("button");
  expect(buttons.map((node) => collect(node.props.children))).toEqual([
    "Cancel",
    "Delete and reset"
  ]);
  act(() => {
    buttons[0]!.props.onClick();
    buttons[1]!.props.onClick();
  });
  expect(cancels).toBe(1);
  expect(confirms).toBe(1);

  act(() => {
    dialog.props.onKeyDown({
      key: "Escape",
      preventDefault() {},
      stopPropagation() {}
    });
  });
  expect(cancels).toBe(2);
});

test("busy reset dialog disables both actions and locks escape, backdrop and second submit", () => {
  let cancels = 0;
  let confirms = 0;
  const root = render(
    <WorkspaceResetDialog
      busy={true}
      error={null}
      onCancel={() => {
        cancels += 1;
      }}
      onConfirm={() => {
        confirms += 1;
      }}
    />
  );
  const dialog = root.root.findByProps({ "data-testid": "m1-workspace-reset-dialog" });
  const buttons = root.root.findAllByType("button");
  const t = collect(root.toJSON());
  expect(t).toContain("Resetting…");
  expect(t).not.toContain("Delete and reset");
  expect(buttons.every((node) => node.props.disabled === true)).toBe(true);
  act(() => {
    dialog.props.onKeyDown({
      key: "Escape",
      preventDefault() {},
      stopPropagation() {}
    });
    dialog.props.onClick({ target: dialog, currentTarget: dialog });
  });
  expect(cancels).toBe(0);
  expect(confirms).toBe(0);
});

test("backdrop click cancels only when idle and cancel receives initial focus", () => {
  const globals = globalThis as { document?: unknown; HTMLElement?: unknown };
  const previousDocument = globals.document;
  const previousElement = globals.HTMLElement;
  const focused: string[] = [];
  const active: { current: unknown } = { current: null };
  globals.HTMLElement = FakeElement;
  globals.document = {
    get activeElement() {
      return active.current;
    }
  };
  const makeNode = (label: string) => {
    const node = new FakeElement() as FakeElement & { label: string };
    node.label = label;
    node.focus = () => {
      active.current = node;
      focused.push(label);
    };
    return node;
  };
  const cancelNode = makeNode("cancel");
  const confirmNode = makeNode("confirm");
  try {
    let cancels = 0;
    let root!: ReactTestRenderer;
    act(() => {
      root = create(
        <WorkspaceResetDialog
          busy={false}
          error={null}
          onCancel={() => {
            cancels += 1;
          }}
          onConfirm={() => {}}
        />,
        {
          createNodeMock: (element) => {
            if (element.type !== "button") return null;
            return collect(element.props.children) === "Cancel" ? cancelNode : confirmNode;
          }
        }
      );
    });
    expect(focused).toEqual(["cancel"]);
    const dialog = root.root.findByProps({ "data-testid": "m1-workspace-reset-dialog" });
    act(() => {
      dialog.props.onClick({ target: dialog, currentTarget: dialog });
    });
    expect(cancels).toBe(1);
  } finally {
    if (previousDocument === undefined) delete globals.document;
    else globals.document = previousDocument;
    if (previousElement === undefined) delete globals.HTMLElement;
    else globals.HTMLElement = previousElement;
  }
});
