import { expect, test } from "bun:test";
import { act, create, type ReactTestInstance } from "react-test-renderer";
import { M1FailureNotice, M1TurnRecovery } from "./M1Notice";

function textOf(node: ReactTestInstance): string {
  return node.children.map((child) => (typeof child === "string" ? child : textOf(child))).join("");
}

test("a failed turn is an alert with the exact reason and recovery actions", () => {
  let retries = 0;
  let discards = 0;
  const renderer = create(
    <M1FailureNotice
      title="No reply"
      message="The request timed out after 60 seconds."
      onRetry={() => (retries += 1)}
      onDiscard={() => (discards += 1)}
    />
  );

  const notice = renderer.root.findByProps({ "data-testid": "m1-turn-error" });
  expect(notice.props.role).toBe("alert");
  expect(notice.props.className).not.toContain("rounded");
  // The note carries no outer spacing: the container that places it owns the
  // distance above it, so no margin can be stranded at the top of a slot.
  expect(notice.props.className).not.toMatch(/(?:^|\s)-?m[tbyse]-/);
  expect(textOf(notice)).toContain("No reply");
  expect(textOf(notice)).toContain("The request timed out after 60 seconds.");

  const retry = renderer.root.findByProps({ "aria-label": "Retry last turn" });
  const discard = renderer.root.findByProps({ "aria-label": "Discard last turn" });
  expect(textOf(retry).trim()).toBe("Retry");
  expect(textOf(discard).trim()).toBe("Discard");

  act(() => {
    retry.props.onClick();
    discard.props.onClick();
  });

  expect(retries).toBe(1);
  expect(discards).toBe(1);
});

test("the note stays programmatically focusable after its request is consumed", () => {
  const renderer = create(
    <M1FailureNotice title="Stopped" message="The reply didn't finish." focusOnMount />
  );
  // The parent clears the one-shot request after the focus. Focusability and
  // the ring are not part of that request, so the note cannot blur itself by
  // dropping tabIndex on the next render.
  act(() => {
    renderer.update(
      <M1FailureNotice title="Stopped" message="The reply didn't finish." focusOnMount={false} />
    );
  });

  const notice = renderer.root.findByProps({ "data-testid": "m1-turn-error" });
  expect(notice.props.tabIndex).toBe(-1);
  expect(notice.props.className).toContain("focus-visible:ring-2");
  renderer.unmount();
});

test("a notice without recovery actions renders no buttons", () => {
  const renderer = create(<M1FailureNotice title="Stopped" message="The reply didn't finish." />);

  expect(renderer.root.findAllByType("button")).toHaveLength(0);
  expect(textOf(renderer.root)).toContain("The reply didn't finish.");
});

test("the label is a status stamp and the reason is the body step", () => {
  const renderer = create(<M1FailureNotice title="Stopped" message="The reply didn't finish." />);
  const notice = renderer.root.findByProps({ "data-testid": "m1-turn-error" });
  const paragraphs = notice.findAllByType("p");

  const [label, reason] = paragraphs;
  expect(textOf(label)).toBe("Stopped");
  expect(label.props.className).toContain("text-m1-2xs");
  expect(label.props.className).toContain("uppercase");

  // 15/24: the body step's own leading, not an invented one.
  expect(reason.props.className).toContain("text-m1-body");
  expect(reason.props.className).toContain("leading-6");
  expect(reason.props.className).not.toContain("leading-[");
  expect(reason.props.className).toContain("text-m1-ink-2");
  expect(textOf(reason)).toBe("The reply didn't finish.");

  // Reading order in the DOM is the hierarchy: status, then reason.
  expect(paragraphs).toHaveLength(2);
  // The seal hangs beside both, so the label and the reason share one edge.
  expect(notice.props.className).toContain("gap-2");
});

test("retry is the bordered action and discard is the quiet one", () => {
  const renderer = create(
    <M1FailureNotice
      title="No reply"
      message="Timed out."
      onRetry={() => {}}
      onDiscard={() => {}}
    />
  );
  const [retry, discard] = renderer.root.findAllByType("button");

  // A real border utility (`border`, `border-m1-line-strong`), not the
  // `border-color` inside a transition property list.
  expect(retry?.props.className).toMatch(/(?:^|\s)border(?:\s|$)/);
  expect(retry?.props.className).toContain("border-m1-line-strong");
  expect(discard?.props.className).not.toMatch(/(?:^|\s)border(?:\s|$)/);
  expect(discard?.props.className).toContain("text-m1-ink-3");
});

test("the two actions sit 16px apart so their 44px hit areas do not overlap", () => {
  const renderer = create(
    <M1FailureNotice
      title="No reply"
      message="Timed out."
      onRetry={() => {}}
      onDiscard={() => {}}
    />
  );
  const [retry, discard] = renderer.root.findAllByType("button");

  // Each `sm` button grows (44 - 28) / 2 = 8px per side, so an 8px gap leaves
  // the two targets overlapping in the middle. Locate the row as the buttons'
  // shared parent, not by the value being asserted.
  const row = retry?.parent?.parent;
  expect(row).toBeDefined();
  expect(row).toBe(discard?.parent?.parent);
  expect(row?.props.className).toContain("flex-wrap");
  expect(row?.props.className).toContain("gap-4");

  for (const button of [retry, discard]) {
    expect(button?.props.className).toContain("after:min-h-11");
  }
});

test("recovery and failure notices enter with the motion kit", () => {
  const failure = create(<M1FailureNotice title="Stopped" message="The reply didn't finish." />);
  expect(
    failure.root.findByProps({ "data-testid": "m1-turn-error" }).props.className
  ).toContain("m1-enter");
  failure.unmount();

  const recovery = create(<M1TurnRecovery onRetry={() => {}} onDiscard={() => {}} />);
  expect(
    recovery.root.findByProps({ "data-testid": "m1-turn-recovery" }).props.className
  ).toContain("m1-enter");
  recovery.unmount();

  const stored = create(<M1TurnRecovery onRetry={() => {}} onDiscard={() => {}} enter={false} />);
  expect(
    stored.root.findByProps({ "data-testid": "m1-turn-recovery" }).props.className
  ).not.toContain("m1-enter");
  stored.unmount();
});
