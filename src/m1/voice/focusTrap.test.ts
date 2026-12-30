import { describe, expect, test } from "bun:test";

import { focusableWithin, trapTab } from "./focusTrap";

/** A focusable stand-in that records whether it was focused. */
function focusNode(name: string, attributes: Record<string, string> = {}) {
  return {
    name,
    focused: 0,
    focus() {
      this.focused += 1;
    },
    hasAttribute(attribute: string) {
      return attribute in attributes;
    },
    getAttribute(attribute: string) {
      return attributes[attribute] ?? null;
    }
  };
}

type Node = ReturnType<typeof focusNode>;

/** Three controls in tab order, fresh for each test. */
function controls(): { first: Node; middle: Node; last: Node; items: HTMLElement[] } {
  const first = focusNode("first");
  const middle = focusNode("middle");
  const last = focusNode("last");
  return { first, middle, last, items: [first, middle, last] as unknown as HTMLElement[] };
}

function event(key: string, shiftKey = false) {
  return {
    key,
    shiftKey,
    prevented: 0,
    preventDefault() {
      this.prevented += 1;
    }
  };
}

const asElement = (node: Node): Element => node as unknown as Element;

describe("focusableWithin", () => {
  test("keeps the controls the browser would tab to and drops inert or hidden subtrees", () => {
    const first = focusNode("first");
    const inert = focusNode("inert", { inert: "" });
    const hidden = focusNode("hidden", { "aria-hidden": "true" });
    const last = focusNode("last");
    const root = {
      querySelectorAll: () => [first, inert, hidden, last]
    } as unknown as ParentNode;

    expect(focusableWithin(root).map((node) => (node as unknown as Node).name)).toEqual([
      "first",
      "last"
    ]);
  });
});

describe("trapTab", () => {
  test("a dialog with no controls holds its own focus", () => {
    const dialog = focusNode("dialog");
    const press = event("Tab");

    trapTab(press, [], null, dialog as unknown as HTMLElement);

    expect(press.prevented).toBe(1);
    expect(dialog.focused).toBe(1);
  });

  test("Tab from the last control wraps to the first", () => {
    const { first, last, items } = controls();
    const press = event("Tab");

    trapTab(press, items, asElement(last), null);

    expect(press.prevented).toBe(1);
    expect(first.focused).toBe(1);
    expect(last.focused).toBe(0);
  });

  test("Shift+Tab from the first control wraps to the last", () => {
    const { first, last, items } = controls();
    const press = event("Tab", true);

    trapTab(press, items, asElement(first), null);

    expect(press.prevented).toBe(1);
    expect(last.focused).toBe(1);
    expect(first.focused).toBe(0);
  });

  test("focus outside the dialog is pulled back to the edge it came from", () => {
    const { first, last, items } = controls();
    const outside = focusNode("outside");
    const forward = event("Tab");
    const back = event("Tab", true);

    trapTab(forward, items, asElement(outside), null);
    expect(forward.prevented).toBe(1);
    expect(first.focused).toBe(1);

    trapTab(back, items, asElement(outside), null);
    expect(back.prevented).toBe(1);
    expect(last.focused).toBe(1);
  });

  test("a Tab between two controls is the browser's own move", () => {
    const { first, middle, last, items } = controls();
    const press = event("Tab");

    trapTab(press, items, asElement(middle), null);

    expect(press.prevented).toBe(0);
    expect(first.focused).toBe(0);
    expect(last.focused).toBe(0);
  });

  test("every other key is left alone", () => {
    const { last, items } = controls();
    const press = event("Escape");

    trapTab(press, items, asElement(last), null);

    expect(press.prevented).toBe(0);
    expect(last.focused).toBe(0);
  });
});
