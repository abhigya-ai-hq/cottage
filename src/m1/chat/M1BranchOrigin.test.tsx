import { expect, test } from "bun:test";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { M1BranchOrigin } from "./M1BranchOrigin";

function textOf(node: import("react-test-renderer").ReactTestInstance): string {
  return node.children.map((child) => (typeof child === "string" ? child : textOf(child))).join("");
}

test("a live origin is one button whose name is the whole sentence", () => {
  let opened = 0;
  const renderer: ReactTestRenderer = create(
    <M1BranchOrigin
      state="live"
      title="Invoice subject"
      onOpen={() => {
        opened += 1;
      }}
    />
  );

  const caption = renderer.root.findByProps({ "data-testid": "m1-branch-origin" });
  expect(caption.props["data-state"]).toBe("live");
  expect(textOf(caption)).toContain("Continued from");
  expect(textOf(caption)).toContain("\u201cInvoice subject\u201d");

  const button = renderer.root.findByType("button");
  expect(button.props["aria-label"]).toBe(
    "Open the thread this version came from: Invoice subject"
  );
  expect(button.props.title).toBe("Invoice subject");
  act(() => button.props.onClick());
  expect(opened).toBe(1);

  renderer.unmount();
});

test("a deleted origin is plain text, not a button", () => {
  const renderer = create(<M1BranchOrigin state="deleted" />);

  expect(renderer.root.findAllByType("button")).toHaveLength(0);
  const caption = renderer.root.findByProps({ "data-testid": "m1-branch-origin" });
  expect(caption.props["data-state"]).toBe("deleted");
  expect(textOf(caption)).toContain("Continued from a deleted thread");

  renderer.unmount();
});

test("an archived origin has its own sentence and is not a button", () => {
  const renderer = create(<M1BranchOrigin state="archived" />);

  expect(renderer.root.findAllByType("button")).toHaveLength(0);
  const caption = renderer.root.findByProps({ "data-testid": "m1-branch-origin" });
  expect(caption.props["data-state"]).toBe("archived");
  expect(textOf(caption)).toBe("Continued from an archived thread");

  renderer.unmount();
});

test("an origin that is not here yet is plain text too", () => {
  const renderer = create(<M1BranchOrigin state="absent" />);

  expect(renderer.root.findAllByType("button")).toHaveLength(0);
  const caption = renderer.root.findByProps({ "data-testid": "m1-branch-origin" });
  expect(caption.props["data-state"]).toBe("absent");
  expect(textOf(caption)).toBe("Continued from a thread that isn't here yet");

  renderer.unmount();
});
