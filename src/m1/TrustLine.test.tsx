import { expect, test } from "bun:test";
import { act, create, type ReactTestInstance } from "react-test-renderer";
import { TrustLine } from "./TrustLine";
import { initialTrustState, trustSurface, type TrustState } from "./trustStatus";

function surface(trust: Partial<TrustState> = {}) {
  return trustSurface({ ...initialTrustState, status: "verified", digestTrust: "match", ...trust });
}

function textOf(node: ReactTestInstance): string {
  return node.children.map((child) => (typeof child === "string" ? child : textOf(child))).join("");
}

test("the checked line is the seal alone and opens the note in place", () => {
  let toggled = 0;
  const renderer = create(
    <TrustLine surface={surface()} open={false} onToggle={() => (toggled += 1)} />
  );
  const line = renderer.root.findByProps({ "data-testid": "m1-trust" });

  // A checked router is a stable fact, so the word is not spent on it. The
  // accessible name and the note still carry the state.
  expect(textOf(line).trim()).toBe("");
  expect(line.props["aria-label"]).toBe("Encrypted. Show details.");
  expect(line.props["aria-expanded"]).toBe(false);
  // Closed means closed: the note is absent, so the line claims no control.
  expect(line.props["aria-controls"]).toBeUndefined();
  expect(line.props["aria-haspopup"]).toBeUndefined();

  act(() => line.props.onClick());
  expect(toggled).toBe(1);
});

test("an open line points at the note it actually controls", () => {
  const renderer = create(<TrustLine surface={surface()} open onToggle={() => {}} />);
  const line = renderer.root.findByProps({ "data-testid": "m1-trust" });

  expect(line.props["aria-expanded"]).toBe(true);
  expect(line.props["aria-controls"]).toBe("m1-trust-note");
  expect(line.props["aria-label"]).toBe("Encrypted. Hide details.");
});

test("the mark starts at the 44px target's left edge, with no offset", () => {
  const renderer = create(<TrustLine surface={surface()} open={false} onToggle={() => {}} />);
  const classes = renderer.root.findByProps({ "data-testid": "m1-trust" }).props
    .className as string;

  // The 44px target is the box itself: no negative margin and no centring or
  // padding that would move the mark off the rail the message text uses.
  expect(classes).toContain("min-h-11");
  expect(classes).toContain("min-w-11");
  expect(classes).toContain("justify-start");
  expect(classes).not.toContain("-ml-");
  expect(classes).not.toContain("justify-center");
  expect(classes).not.toContain("px-1");
});

test("a blocked line keeps the seal first and the label after it", () => {
  const renderer = create(
    <TrustLine
      surface={surface({ status: "failed", digestTrust: "unchecked" })}
      open={false}
      onToggle={() => {}}
    />
  );
  const line = renderer.root.findByProps({ "data-testid": "m1-trust" });
  const [mark, label] = line.children as ReactTestInstance[];

  expect(mark).toBeDefined();
  expect(textOf(label!)).toBe("Not sent");
  expect(line.props["aria-label"]).toBe("Not sent. Show details.");
});

test("each state has its own label, tone, and sentence", () => {
  const cases = [
    { status: "failed", digestTrust: "unchecked", label: "Not sent", tone: "bad" },
    {
      status: "failed",
      digestTrust: "unchecked",
      requestStarted: true,
      label: "Not confirmed",
      tone: "warn"
    },
    { status: "verified", digestTrust: "changed", label: "Program changed", tone: "bad" },
    { status: "verified", digestTrust: "unreadable", label: "Can't check", tone: "warn" },
    { status: "verified", digestTrust: "unstored", label: "Encrypted", tone: "warn" },
    { status: "connecting", digestTrust: "unchecked", label: "Checking…", tone: "idle" }
  ] as const;

  for (const item of cases) {
    const view = surface(item);
    const renderer = create(<TrustLine surface={view} open={false} onToggle={() => {}} />);
    const line = renderer.root.findByProps({ "data-testid": "m1-trust" });

    // A state that needs no action is the seal alone; only a blocked state
    // spends a word on itself.
    const blocked = item.label !== "Encrypted";
    expect(textOf(line).trim()).toBe(blocked ? item.label : "");
    expect(line.props["data-tone"]).toBe(item.tone);
    expect(line.props["aria-label"]).toBe(`${item.label}. Show details.`);
  }
});
