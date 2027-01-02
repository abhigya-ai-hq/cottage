import { describe, expect, test } from "bun:test";
import { useState, type ComponentProps } from "react";
import { act, create, type ReactTestInstance, type ReactTestRenderer } from "react-test-renderer";
import {
  M1_ATTACHMENT_NAME_MAX,
  M1_DOCUMENT_FAILURE_MESSAGE,
  M1_DOCUMENT_MAX_TEXT_CHARS,
  M1_UNSUPPORTED_FILE_MESSAGE,
  capDocumentText,
  characterCountLabel,
  composeMessageText,
  createDocumentDraft,
  type M1DocumentExtraction
} from "./attachments";
import { M1Composer } from "./M1Composer";
import { M1_UNSUPPORTED_PHOTO_MESSAGE, photoDraftFromResult } from "./photos";
import { M1IconButton } from "./ui/M1IconButton";
import { M1_FALLBACK_MODELS } from "./models";
import { initialTrustState, trustSurface } from "./trustStatus";
import { M1_QUEUE_SAVE_FAILURE, type M1QueueControls, type M1QueuedMessage } from "./queue";
import { readAloud } from "./voice";
import {
  createDictation,
  insertDictationText,
  type DictationEngine,
  type DictationPort,
  type DictationStatus,
  type DictationStreamEvent,
  type DictationTranscript
} from "./dictation";

type ComposerProps = ComponentProps<typeof M1Composer>;

/** Every string under an instance, in render order. */
function visibleText(instance: ReactTestInstance): string {
  return instance.children
    .map((child) => (typeof child === "string" ? child : visibleText(child)))
    .join(" ")
    .replace(/\s+/g, " ")
    .trim();
}

function composerProps(overrides: Partial<ComposerProps> = {}): ComposerProps {
  return {
    value: "",
    onChange: () => {},
    onSubmit: () => {},
    onStop: () => {},
    inFlight: false,
    canSend: false,
    verifying: false,
    trustSurface: trustSurface({ ...initialTrustState, status: "verified", digestTrust: "match" }),
    trustOpen: false,
    onToggleTrust: () => {},
    onRetryTrust: () => {},
    onAcceptTrust: () => {},
    onOpenTrustDetails: () => {},
    now: new Date("2026-12-03T14:32:00Z"),
    ...overrides
  };
}

/** A queue with two items, the state a paused or sending queue would render. */
function queueControls(overrides: Partial<M1QueueControls> = {}): M1QueueControls {
  return {
    items: [],
    state: "sending",
    error: null,
    canQueue: false,
    onQueue: () => {},
    onRemove: () => {},
    onResume: () => {},
    ...overrides
  };
}

const TWO_QUEUED = [
  { id: "queued-1", text: "Then summarise it" },
  { id: "queued-2", text: "And compare the two" }
] as const;

function renderComposer(overrides: Partial<ComposerProps> = {}): ReactTestRenderer {
  return create(<M1Composer {...composerProps(overrides)} />, {
    createNodeMock: (element) =>
      element.type === "textarea" ? { focus: () => {}, style: {} } : null
  });
}

test("the composer is one form with one labeled message field", () => {
  const renderer = renderComposer();

  expect(renderer.root.findAllByType("form")).toHaveLength(1);
  expect(renderer.root.findAllByType("textarea")).toHaveLength(1);

  const form = renderer.root.findByProps({ "data-testid": "m1-composer" });
  expect(form.props["data-variant"]).toBe("thread");

  const textarea = renderer.root.findByType("textarea");
  expect(textarea.props.placeholder).toBe("Message Cottage");
  expect(textarea.props["aria-label"]).toBe("Message Cottage");
  expect(textarea.props.readOnly).toBeUndefined();

  const send = renderer.root.findByProps({ "aria-label": "Send message" });
  expect(send.props.disabled).toBe(true);
});

test("the start variant is a compact 16px sheet and the thread variant the taller sheet", () => {
  const start = renderComposer({ variant: "start" });
  expect(start.root.findByProps({ "data-testid": "m1-composer" }).props["data-variant"]).toBe(
    "start"
  );
  const startSheet = start.root.findByProps({ "data-testid": "m1-composer-sheet" });
  expect(startSheet.props.className).toContain("rounded-m1-2xl");
  expect(startSheet.props.className).not.toContain("rounded-full");
  expect(startSheet.props.className).not.toContain("min-h-[152px]");
  // The trust facts and model choice sit on the sheet's own toolbar, not in a
  // second box outside it.
  expect(startSheet.findAllByProps({ "data-testid": "m1-model-picker" })).toHaveLength(1);
  expect(start.root.findAllByProps({ "data-testid": "m1-model-picker" })).toHaveLength(1);

  const thread = renderComposer({ variant: "thread" });
  expect(thread.root.findByProps({ "data-testid": "m1-composer-sheet" }).props.className).toContain(
    "min-h-[96px]"
  );
});

test("the toolbar renders an optional project control after thinking, only when supplied", () => {
  const bare = renderComposer();
  expect(bare.root.findAllByProps({ "data-testid": "m1-project-slot" })).toHaveLength(0);

  for (const variant of ["start", "thread"] as const) {
    const renderer = renderComposer({
      variant,
      projectControl: <button data-testid="fake-project-control">Pilot renewal</button>
    });
    const toolbar = renderer.root.findByProps({ "data-testid": "m1-composer-toolbar" });
    const left = toolbar.children[0] as ReactTestInstance;
    const slot = left.findByProps({ "data-testid": "m1-project-slot" });
    expect(slot.props.className).toBe("flex min-w-0 shrink items-center");
    expect(slot.props.className).not.toContain("flex-1");
    expect(slot.findByProps({ "data-testid": "fake-project-control" })).toBeDefined();
    const slots = left
      .findAll(
        (node) =>
          ["m1-model-picker", "m1-thinking-slot", "m1-project-slot"].includes(
            node.props["data-testid"]
          ),
        { deep: false }
      )
      .map((node) => node.props["data-testid"]);
    expect(slots).toEqual(["m1-model-picker", "m1-thinking-slot", "m1-project-slot"]);
  }
});

test("the thread sheet keeps one field grid", () => {
  const renderer = renderComposer();

  const textarea = renderer.root.findByType("textarea");
  const textRow = textarea.parent;
  expect(textRow?.props.className).toContain("px-4 pt-4");
  expect(textRow?.props.className).not.toContain("pt-3");

  const footer = renderer.root.findByProps({ "data-testid": "m1-composer-toolbar" });
  expect(footer.props.className).toContain("px-4");
  expect(footer.props.className).toContain("pt-2");
  expect(footer.props.className).toContain("pb-3");
  expect(footer.props.className).not.toContain("px-3");
});

/** The visible author line of the quote chip: the semibold label. */
function quoteAuthor(chip: ReactTestInstance): string {
  const label = chip
    .findAllByType("span")
    .find((span) => String(span.props.className).includes("font-semibold"));
  expect(label?.props["aria-hidden"]).toBe("true");
  return visibleText(label!).trim();
}

test("a quote sits above the field and its remove control drops it", () => {
  let cleared = 0;
  const renderer = renderComposer({
    quote: { text: "  The reply\nunder the pull ", role: "assistant" },
    onClearQuote: () => (cleared += 1)
  });

  // No quote, no chip: the band is the quote's and the shelf's, not a slot.
  expect(renderComposer().root.findAllByProps({ "data-testid": "m1-quote-chip" })).toHaveLength(0);

  const chip = renderer.root.findByProps({ "data-testid": "m1-quote-chip" });
  expect(visibleText(chip)).toContain("The reply under the pull");
  expect(chip.props.className).toContain("m1-enter");

  // The reader can tell whose words these are without relying on the screen
  // reader sentence alone, so the author is painted in the chip.
  expect(chip.props["data-quote-role"]).toBe("assistant");
  expect(quoteAuthor(chip)).toBe("Cottage");
  // It is an annotation on the composer's own sheet, not a card inside it.
  expect(chip.props.className).not.toContain("border-m1-line");

  const userQuote = renderComposer({
    quote: { text: "What did I say?", role: "user" },
    onClearQuote: () => {}
  }).root.findByProps({ "data-testid": "m1-quote-chip" });
  expect(userQuote.props["data-quote-role"]).toBe("user");
  expect(quoteAuthor(userQuote)).toBe("You");

  act(() => renderer.root.findByProps({ "aria-label": "Remove quote" }).props.onClick());
  expect(cleared).toBe(1);
});

test("typing reports the next value", () => {
  let next = "";
  const renderer = renderComposer({ onChange: (value) => (next = value) });

  act(() => {
    renderer.root.findByType("textarea").props.onChange({ target: { value: "Hello" } });
  });

  expect(next).toBe("Hello");
});

test("Enter sends, Shift+Enter keeps a newline, and an IME composition never sends", () => {
  let sends = 0;
  const renderer = renderComposer({
    value: "Hello",
    canSend: true,
    onSubmit: () => (sends += 1)
  });
  const textarea = renderer.root.findByType("textarea");

  act(() => {
    textarea.props.onKeyDown({
      key: "Enter",
      shiftKey: false,
      keyCode: 13,
      preventDefault: () => {},
      nativeEvent: { isComposing: false }
    });
  });
  expect(sends).toBe(1);

  act(() => {
    textarea.props.onKeyDown({
      key: "Enter",
      shiftKey: true,
      keyCode: 13,
      preventDefault: () => {},
      nativeEvent: { isComposing: false }
    });
  });
  expect(sends).toBe(1);

  act(() => {
    textarea.props.onKeyDown({
      key: "Enter",
      shiftKey: false,
      keyCode: 13,
      preventDefault: () => {},
      nativeEvent: { isComposing: true }
    });
  });
  expect(sends).toBe(1);
});

test("Escape stops only when the key event reaches the composer", () => {
  let stops = 0;
  let prevented = 0;
  let propagated = 0;
  const renderer = renderComposer({
    inFlight: true,
    onStop: () => (stops += 1)
  });
  const form = renderer.root.findByProps({ "data-testid": "m1-composer" });

  act(() => {
    form.props.onKeyDown({
      key: "a",
      preventDefault: () => (prevented += 1),
      stopPropagation: () => (propagated += 1)
    });
  });
  expect(stops).toBe(0);

  act(() => {
    form.props.onKeyDown({
      key: "Escape",
      preventDefault: () => (prevented += 1),
      stopPropagation: () => (propagated += 1)
    });
  });

  expect(stops).toBe(1);
  expect(prevented).toBe(1);
  expect(propagated).toBe(1);
});

test("Escape on the message field stops without any global listener", () => {
  let stops = 0;
  let prevented = 0;
  const renderer = renderComposer({
    inFlight: true,
    onStop: () => (stops += 1)
  });

  act(() => {
    renderer.root.findByType("textarea").props.onKeyDown({
      key: "Escape",
      keyCode: 27,
      preventDefault: () => (prevented += 1),
      nativeEvent: { isComposing: false }
    });
  });

  expect(stops).toBe(1);
  expect(prevented).toBe(1);
});

test("drafting stays enabled while a reply streams, and stop replaces send", () => {
  const renderer = renderComposer({ value: "a draft", canSend: false, inFlight: true });

  expect(renderer.root.findByType("textarea").props.disabled).toBe(false);
  expect(renderer.root.findAllByProps({ "aria-label": "Send message" })).toHaveLength(0);

  const stop = renderer.root.findByProps({ "aria-label": "Stop generating" });
  expect(stop).toBeDefined();
  expect(stop.findAllByType("span").some((node) => node.props.className?.includes("h-2"))).toBe(
    true
  );
});

test("verifying disables the field and the send control", () => {
  const renderer = renderComposer({
    canSend: true,
    verifying: true,
    trustSurface: trustSurface({ ...initialTrustState, status: "connecting" })
  });

  expect(renderer.root.findByType("textarea").props.disabled).toBe(true);
  expect(renderer.root.findByProps({ "aria-label": "Send message" }).props.disabled).toBe(true);
});

test("a blocked target greys the field and controls, exposes the reason, and refuses a send", () => {
  const reason = "Choose a project to run on Studio Mac.";
  let sends = 0;
  const renderer = renderComposer({
    value: "Turn on flash",
    canSend: true,
    variant: "start",
    blocked: true,
    blockedReason: reason,
    onSubmit: () => {
      sends += 1;
    }
  });

  const form = renderer.root.findByProps({ "data-testid": "m1-composer" });
  expect(form.props["data-blocked"]).toBe("true");
  const textarea = renderer.root.findByType("textarea");
  const blockedReason = renderer.root.findByProps({ "data-testid": "m1-composer-blocked-reason" });
  expect(textarea.props.disabled).toBe(true);
  expect(textarea.props.title).toBe(reason);
  expect(textarea.props["aria-describedby"]).toBe(blockedReason.props.id);
  expect(visibleText(blockedReason)).toBe(reason);
  expect(renderer.root.findByProps({ "aria-label": "Send message" }).props.disabled).toBe(true);
  expect(
    renderer.root.findByProps({ "aria-label": "Attach document or photo" }).props.disabled
  ).toBe(true);
  act(() => {
    form.props.onSubmit({ preventDefault() {} });
  });
  expect(sends).toBe(0);
  expect(textarea.props.value).toBe("Turn on flash");
});

test("a file picked while verification is running is still staged", async () => {
  // The Android file picker returns after the connection or trust check has
  // started. The hidden input stays enabled while verifying, so the picked
  // file must reach the shelf; sending remains locked until verification ends.
  const renderer = renderComposer({
    canSend: true,
    verifying: true,
    trustSurface: trustSurface({ ...initialTrustState, status: "connecting" }),
    extractDocument: async () => ({ ok: true, text: "the body" })
  });

  await pickAsync(renderer, [documentFile("report.pdf")]);

  expect(staged(renderer)).toHaveLength(1);
  expect(visibleText(staged(renderer)[0]!)).toContain("report.pdf");
  expect(renderer.root.findByType("textarea").props.disabled).toBe(true);
  expect(renderer.root.findByProps({ "aria-label": "Send message" }).props.disabled).toBe(true);
});

test("the composer keeps the trust seal out of the input toolbar", () => {
  const closed = renderComposer();
  const open = renderComposer({ trustOpen: true });

  expect(closed.root.findAllByProps({ "data-testid": "m1-trust" })).toHaveLength(0);
  expect(closed.root.findAllByProps({ "data-testid": "m1-trust-note" })).toHaveLength(0);
  // A blocked state still opens the disclosure in place; only the seal is gone.
  expect(open.root.findAllByProps({ "data-testid": "m1-trust" })).toHaveLength(0);
  expect(open.root.findAllByProps({ "data-testid": "m1-trust-note" })).toHaveLength(1);
});

test("the globe draws only when its capability exists", () => {
  const bare = renderComposer();
  expect(bare.root.findAllByProps({ "data-testid": "m1-web-search-toggle" })).toHaveLength(0);
  expect(bare.root.findAllByProps({ "data-testid": "m1-permission-picker" })).toHaveLength(0);

  const withGlobe = renderComposer({ onToggleWebSearch: async () => {} });
  const globe = withGlobe.root.findByProps({ "aria-label": "Web search" });
  expect(globe.props["aria-pressed"]).toBe(false);
});

test("the globe toggle is icon-only, reports pressed state, and calls its callback", async () => {
  const calls: boolean[] = [];
  const renderer = renderComposer({
    webSearchEnabled: false,
    onToggleWebSearch: async (enabled) => {
      calls.push(enabled);
    }
  });
  const globe = renderer.root
    .findByProps({ "data-testid": "m1-web-search-toggle" })
    .findByType("button");
  expect(visibleText(globe)).toBe("");
  expect(globe.props["aria-label"]).toBe("Web search");
  expect(globe.props["aria-pressed"]).toBe(false);
  expect(globe.props.className).toContain("text-m1-ink-3");
  expect(globe.props.className).toContain("m1-icon-button");
  // The globe sits with the right-hand action icons, not beside the choices.
  const toolbar = renderer.root.findByProps({ "data-testid": "m1-composer-toolbar" });
  const groups = toolbar.children.filter((child) => typeof child !== "string");
  expect(groups[0]?.findAllByProps({ "data-testid": "m1-web-search-toggle" })).toHaveLength(0);
  expect(
    groups[1]
      ?.findAllByType("button")
      .some((button) => button.props["data-testid"] === "m1-web-search-toggle")
  ).toBe(true);

  await act(async () => {
    globe.props.onClick();
  });
  expect(calls).toEqual([true]);

  const on = renderComposer({ webSearchEnabled: true, onToggleWebSearch: async () => {} });
  const pressed = on.root
    .findByProps({ "data-testid": "m1-web-search-toggle" })
    .findByType("button");
  expect(pressed.props["aria-pressed"]).toBe(true);
  expect(pressed.props.className).toContain("text-m1-on-signal");
  expect(pressed.props.className).not.toContain("text-m1-ink-3");
  expect(pressed.props.className).not.toContain("bg-m1-signal-soft");
  const pressedFill = pressed.findAllByType("span")[0];
  expect(pressedFill?.props.className).toContain("bg-m1-signal");
  expect(pressedFill?.props.className).toContain("opacity-100");
  const restingFill = globe.findAllByType("span")[0];
  expect(restingFill?.props.className).toContain("opacity-0");
  expect(restingFill?.props.className).toContain("scale-75");
});

test("the globe keeps its state while a toggle is pending", async () => {
  let release!: () => void;
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  let calls = 0;
  const renderer = renderComposer({
    webSearchEnabled: false,
    onToggleWebSearch: async () => {
      calls += 1;
      await pending;
    }
  });
  const globe = renderer.root
    .findByProps({ "data-testid": "m1-web-search-toggle" })
    .findByType("button");
  await act(async () => {
    globe.props.onClick();
  });
  const waiting = renderer.root
    .findByProps({ "data-testid": "m1-web-search-toggle" })
    .findByType("button");
  // Pending is announced, but the control is not disabled: disabled styling
  // would paint a third, temporary fill between off and on.
  expect(waiting.props["aria-busy"]).toBe(true);
  expect(waiting.props.disabled ?? false).toBe(false);
  expect(waiting.props.className).not.toContain("disabled:");
  await act(async () => {
    waiting.props.onClick();
  });
  expect(calls).toBe(1);
  await act(async () => {
    release();
    await pending;
  });
  expect(
    renderer.root.findByProps({ "data-testid": "m1-web-search-toggle" }).findByType("button").props[
      "aria-busy"
    ]
  ).toBeUndefined();
});

test("a failed globe toggle never looks applied", async () => {
  let applied = false;
  const renderer = create(
    <M1Composer
      {...composerProps({
        webSearchEnabled: false,
        onToggleWebSearch: async () => {
          applied = false;
          throw new Error("refused");
        }
      })}
    />
  );
  const globe = renderer.root
    .findByProps({ "data-testid": "m1-web-search-toggle" })
    .findByType("button");
  await act(async () => {
    globe.props.onClick();
  });
  expect(applied).toBe(false);
  expect(
    renderer.root.findByProps({ "data-testid": "m1-web-search-toggle" }).props["aria-pressed"]
  ).toBe(false);
});

test("the web capability stays live while a turn is in flight", () => {
  const renderer = renderComposer({
    inFlight: true,
    verifying: false,
    webSearchEnabled: true,
    onToggleWebSearch: async () => {}
  });
  const globe = renderer.root
    .findByProps({ "data-testid": "m1-web-search-toggle" })
    .findByType("button");
  expect(globe.props.disabled ?? false).toBe(false);
  expect(globe.props["aria-pressed"]).toBe(true);
  // The model control still waits for the turn to finish.
  expect(
    renderer.root.findByProps({ "data-testid": "m1-model-picker-trigger" }).props.disabled
  ).toBe(true);
});

test("a focus request moves focus into the field", async () => {
  let focused = 0;
  let renderer!: ReactTestRenderer;

  await act(async () => {
    renderer = create(<M1Composer {...composerProps({ focusRequest: 1 })} />, {
      createNodeMock: (element) =>
        element.type === "textarea" ? { focus: () => (focused += 1), style: {} } : null
    });
  });

  expect(focused).toBe(1);
  renderer.unmount();
});

/**
 * The queue is the composer's pending list: it is above the sheet, numbered,
 * removable, and captioned with when the text will actually leave. These tests
 * pin that shape because the failure mode it exists for — a queued item that
 * reads as a sent message — is invisible to a type check.
 */

function queueRegion(renderer: ReactTestRenderer): ReactTestInstance {
  return renderer.root.findByProps({ "data-testid": "m1-queue" });
}

test("Enter while a reply streams queues the draft instead of dropping it", () => {
  let sends = 0;
  let queues = 0;
  const renderer = renderComposer({
    value: "next thought",
    inFlight: true,
    canSend: false,
    queue: queueControls({ canQueue: true, onQueue: () => (queues += 1) }),
    onSubmit: () => (sends += 1)
  });

  act(() => {
    renderer.root.findByType("textarea").props.onKeyDown({
      key: "Enter",
      shiftKey: false,
      keyCode: 13,
      preventDefault: () => {},
      nativeEvent: { isComposing: false }
    });
  });

  expect(queues).toBe(1);
  expect(sends).toBe(0);
  // The same rule holds for the form's submit path, which the Queue control
  // and an Enter on a focused control both reach.
  act(() => {
    renderer.root.findByProps({ "data-testid": "m1-composer" }).props.onSubmit({
      preventDefault() {}
    });
  });
  expect(queues).toBe(2);
  expect(sends).toBe(0);
});

test("Enter while idle still sends, and an empty draft queues nothing", () => {
  let sends = 0;
  let queues = 0;
  const renderer = renderComposer({
    value: "hello",
    canSend: true,
    queue: queueControls({ canQueue: true, onQueue: () => (queues += 1) }),
    onSubmit: () => (sends += 1)
  });

  act(() => {
    renderer.root.findByType("textarea").props.onKeyDown({
      key: "Enter",
      shiftKey: false,
      keyCode: 13,
      preventDefault: () => {},
      nativeEvent: { isComposing: false }
    });
  });
  expect(sends).toBe(1);
  expect(queues).toBe(0);

  const empty = renderComposer({
    value: "",
    inFlight: true,
    queue: queueControls({ canQueue: false, onQueue: () => (queues += 1) })
  });
  act(() => {
    empty.root.findByType("textarea").props.onKeyDown({
      key: "Enter",
      shiftKey: false,
      keyCode: 13,
      preventDefault: () => {},
      nativeEvent: { isComposing: false }
    });
  });
  expect(queues).toBe(0);
});

test("the queue is a labelled list above the composer with one remove control each", () => {
  const removed: string[] = [];
  const renderer = renderComposer({
    inFlight: true,
    queue: queueControls({
      items: TWO_QUEUED,
      canQueue: false,
      onRemove: (id) => removed.push(id)
    })
  });

  const region = queueRegion(renderer);
  const list = region.findByType("ul");
  expect(list.props["aria-label"]).toBe("Queued messages");
  expect(list.findAllByType("li")).toHaveLength(2);
  expect(region.findAllByProps({ "data-testid": "m1-queue-item" })).toHaveLength(2);

  // The list sits above the sheet, not inside it: a queued message is not part
  // of the composer's field and never renders where a sent turn would.
  const form = renderer.root.findByProps({ "data-testid": "m1-composer" });
  const children = form.children.filter(
    (child): child is ReactTestInstance => typeof child !== "string"
  );
  const queueIndex = children.indexOf(region);
  const sheetIndex = children.indexOf(
    renderer.root.findByProps({ "data-testid": "m1-composer-sheet" })
  );
  expect(queueIndex).toBeGreaterThanOrEqual(0);
  expect(queueIndex).toBeLessThan(sheetIndex);

  // Order is visible, so the drain order is not a surprise.
  expect(
    region
      .findAllByProps({ "data-testid": "m1-queue-item" })
      .map((row) => visibleText(row).replace(/\s+/g, " ").trim())
  ).toEqual(["1 Then summarise it", "2 And compare the two"]);

  const remove = region
    .findAllByType("button")
    .filter((node) => node.props["aria-label"] === "Remove queued message 2");
  expect(remove).toHaveLength(1);
  act(() => {
    remove[0]?.props.onClick();
  });
  expect(removed).toEqual(["queued-2"]);
});

test("the caption says the text has not been sent yet", () => {
  const sending = renderComposer({
    inFlight: true,
    queue: queueControls({ items: TWO_QUEUED, state: "sending" })
  });
  expect(visibleText(queueRegion(sending).findByProps({ "data-testid": "m1-queue-caption" }))).toBe(
    "2 messages queued · sends in order after each reply"
  );

  // A queued message never reads as sent: the caption says what is still ahead.
  expect(visibleText(queueRegion(sending))).not.toContain("Sent");
});

test("a paused queue says so and offers Resume", () => {
  let resumes = 0;
  const renderer = renderComposer({
    inFlight: false,
    queue: queueControls({ items: TWO_QUEUED, state: "paused", onResume: () => (resumes += 1) })
  });

  expect(
    visibleText(queueRegion(renderer).findByProps({ "data-testid": "m1-queue-caption" }))
  ).toBe("2 messages queued · paused");
  const resume = renderer.root.findByProps({ "aria-label": "Send queued messages" });
  act(() => {
    resume.props.onClick();
  });
  expect(resumes).toBe(1);
});

test("a paused queue names the way out and offers Resume", () => {
  const renderer = renderComposer({
    inFlight: false,
    queue: queueControls({ items: TWO_QUEUED, state: "paused" })
  });

  expect(
    visibleText(queueRegion(renderer).findByProps({ "data-testid": "m1-queue-caption" }))
  ).toBe("2 messages queued · paused");
  expect(
    renderer.root.findAllByProps({ "aria-label": "Send queued messages" }).length
  ).toBeGreaterThan(0);
});

test("a failed queued send is an alert beside the queue, not a silent drop", () => {
  const renderer = renderComposer({
    inFlight: false,
    queue: queueControls({ items: TWO_QUEUED, state: "paused", error: M1_QUEUE_SAVE_FAILURE })
  });

  const error = renderer.root.findByProps({ "data-testid": "m1-queue-error" });
  expect(error.props.role).toBe("alert");
  expect(visibleText(error)).toBe(M1_QUEUE_SAVE_FAILURE);
  // The queue is still there behind the failure.
  expect(renderer.root.findAllByProps({ "data-testid": "m1-queue-item" })).toHaveLength(2);
});

test("the count is one live region that only changes with the queue", () => {
  let value = "";
  const renderer = renderComposer({
    value: "",
    onChange: (next) => (value = next),
    inFlight: true,
    queue: queueControls({ items: TWO_QUEUED })
  });

  const region = renderer.root.findByProps({ "data-testid": "m1-queue-announcement" });
  expect(region.props.role).toBe("status");
  expect(region.props.className).toContain("m1-sr-only");
  expect(visibleText(region)).toBe("2 messages queued");

  // Typing changes the draft, never the announcement: a live region that fired
  // per keystroke would read the message back as it was typed.
  act(() => {
    renderer.root.findByType("textarea").props.onChange({ target: { value: "a longer draft" } });
  });
  expect(value).toBe("a longer draft");
  expect(visibleText(renderer.root.findByProps({ "data-testid": "m1-queue-announcement" }))).toBe(
    "2 messages queued"
  );

  // The region is mounted before the queue is, so the first item is a change
  // inside it rather than the arrival of one.
  const empty = renderComposer({ inFlight: true, queue: queueControls() });
  const emptyRegion = empty.root.findByProps({ "data-testid": "m1-queue-announcement" });
  expect(emptyRegion.props.role).toBe("status");
  expect(visibleText(emptyRegion)).toBe("");
  expect(empty.root.findAllByProps({ "data-testid": "m1-queue" })).toHaveLength(0);
});

test("a queue without items renders no list at all", () => {
  expect(renderComposer().root.findAllByProps({ "data-testid": "m1-queue" })).toHaveLength(0);
  expect(
    renderComposer({ queue: queueControls({ items: [] }) }).root.findAllByProps({
      "data-testid": "m1-queue"
    })
  ).toHaveLength(0);
});

test("removing a row moves focus to the next control, or back to the field", async () => {
  const focused: string[] = [];

  /** A real queue owner, so a removed row actually leaves the list. */
  function QueueHarness() {
    const [items, setItems] = useState<readonly M1QueuedMessage[]>(TWO_QUEUED);
    return (
      <M1Composer
        {...composerProps({
          inFlight: true,
          queue: queueControls({
            items,
            onRemove: (id) => setItems((current) => current.filter((item) => item.id !== id))
          })
        })}
      />
    );
  }

  let renderer!: ReactTestRenderer;
  await act(async () => {
    renderer = create(<QueueHarness />, {
      createNodeMock: (element) => {
        if (element.type === "textarea") {
          return { focus: () => focused.push("field"), style: {} };
        }
        if (element.type === "button") {
          return { focus: () => focused.push(element.props["aria-label"] ?? "button") };
        }
        return null;
      }
    });
  });

  await act(async () => {
    renderer.root.findByProps({ "aria-label": "Remove queued message 1" }).props.onClick();
  });
  // The control that had focus is gone; focus lands on the row that moved up.
  expect(focused).toEqual(["Remove queued message 1"]);

  await act(async () => {
    renderer.root.findByProps({ "aria-label": "Remove queued message 1" }).props.onClick();
  });
  // The list is empty, so focus returns to the field instead of the body.
  expect(focused).toEqual(["Remove queued message 1", "field"]);
  renderer.unmount();
});

/* -------------------------------------------------------------------------- */
/* Documents — staged as text, sent inside the message                        */
/* -------------------------------------------------------------------------- */

function documentFile(name = "paper.pdf", type = "application/pdf", bytes = 512): File {
  return new File([new Uint8Array(bytes)], name, { type });
}

function pick(renderer: ReactTestRenderer, files: File[]): void {
  const input = renderer.root.findByProps({ "data-testid": "m1-attachment-input" });
  act(() => {
    input.props.onChange({ target: { files, value: "picked" } });
  });
}

/**
 * A pick that also waits for the extractor. A document is read before it is
 * staged, so its assertions belong after the microtask, not after the click.
 */
async function pickAsync(renderer: ReactTestRenderer, files: File[]): Promise<void> {
  const input = renderer.root.findByProps({ "data-testid": "m1-attachment-input" });
  await act(async () => {
    input.props.onChange({ target: { files, value: "picked" } });
  });
}

/** A `DataTransfer`-shaped payload for the drop and paste handlers. */
function transferOf(files: File[], text = "") {
  return {
    items: files.map((file) => ({ kind: "file", getAsFile: () => file })),
    files: [],
    types: ["Files"],
    dropEffect: "none",
    getData: () => text
  };
}

function drop(renderer: ReactTestRenderer, files: File[]): void {
  const form = renderer.root.findByProps({ "data-testid": "m1-composer" });
  act(() => {
    form.props.onDrop({ dataTransfer: transferOf(files), preventDefault: () => {} });
  });
}

function paste(renderer: ReactTestRenderer, files: File[], text = ""): void {
  const textarea = renderer.root.findByType("textarea");
  act(() => {
    textarea.props.onPaste({
      clipboardData: transferOf(files, text),
      preventDefault: () => {}
    });
  });
}

function staged(renderer: ReactTestRenderer): ReactTestInstance[] {
  return renderer.root.findAllByProps({ "data-testid": "m1-attachment" });
}

function alertText(renderer: ReactTestRenderer): string {
  return visibleText(renderer.root.findByProps({ "data-testid": "m1-attachment-error" }));
}

test("the attach control is a named button and the picker offers documents and photos", () => {
  const renderer = renderComposer();

  const attach = renderer.root
    .findAllByType("button")
    .find((node) => node.props["aria-label"] === "Attach document or photo")!;
  expect(attach.props.type).toBe("button");
  // The limits live on the control's own title, so the affordance states them.
  expect(attach.props.title).toContain("PDF, DOCX, text, CSV or JSON");
  expect(attach.props.title).toContain("10 MB each");
  expect(attach.props.title).toContain("PNG, JPEG or WebP");

  const input = renderer.root.findByProps({ "data-testid": "m1-attachment-input" });
  expect(input.props.type).toBe("file");
  expect(input.props.multiple).toBe(true);
  expect(input.props.accept).toContain("application/pdf");
  expect(input.props.accept).toContain("text/markdown");
  expect(input.props.accept).toContain("image/png");
  expect(input.props.accept).toContain("image/jpeg");
  // The button is the keyboard stop; the input is reached through it.
  expect(input.props.tabIndex).toBe(-1);
});

test("a picked document is staged as a draft, not as a sent turn", async () => {
  const renderer = renderComposer({
    value: "summarise",
    canSend: true,
    extractDocument: async () => ({ ok: true, text: "alpha beta gamma" })
  });

  await pickAsync(renderer, [documentFile("notes.md", "text/markdown")]);

  const rows = staged(renderer);
  expect(rows).toHaveLength(1);
  expect(visibleText(rows[0]!)).toContain("notes.md");
  expect(visibleText(rows[0]!)).toContain("MD");
  expect(visibleText(rows[0]!)).toContain("16 characters");
  // A document chip is not a thumbnail and has nothing to describe.
  expect(rows[0]!.findAllByType("img")).toHaveLength(0);
  expect(renderer.root.findAllByProps({ "data-testid": "m1-attachment-description" })).toHaveLength(
    0
  );

  // The shelf is the chip alone: nothing is explained on screen.
  const shelf = visibleText(renderer.root.findByProps({ "data-testid": "m1-attachment-shelf" }));
  expect(shelf).not.toContain("Will be sent with your message");
  expect(renderer.root.findAllByProps({ "data-testid": "m1-attachment-info" })).toHaveLength(0);
  expect(renderer.root.findAllByProps({ "aria-label": "About attached documents" })).toHaveLength(
    0
  );
  expect(
    renderer.root.findByProps({ "data-testid": "m1-attachment-announcement" }).children[0]
  ).toBe("1 document attached, will be sent with your message");
});

const PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgYGD4DwABBAEAX+XDSwAAAABJRU5ErkJggg==";

function photo(renderer: ReactTestRenderer, file: File): Promise<void> {
  return act(async () => {
    await (
      renderer.root.findByProps({ "data-testid": "m1-composer" }) as unknown as {
        props: { onSubmit: unknown };
      }
    ).props;
    // The picker is the same path the live composer uses; call the handler
    // directly through the input so the test needs no DOM file input.
    const input = renderer.root.findByProps({ "data-testid": "m1-attachment-input" });
    await input.props.onChange({ target: { files: [file], value: "" } });
  });
}

test("a photo is normalized, staged with a preview, and can be removed", async () => {
  const renderer = renderComposer({
    processPhoto: async (file) =>
      photoDraftFromResult(file, { type: "image/png", data: PNG_BASE64 })
  });

  await photo(renderer, documentFile("invoice.png", "image/png"));

  const rows = staged(renderer);
  expect(rows).toHaveLength(1);
  expect(rows[0]!.props["data-kind"]).toBe("photo");
  expect(rows[0]!.findAllByType("img")[0]?.props.src).toBe(`data:image/png;base64,${PNG_BASE64}`);
  expect(visibleText(rows[0]!)).toContain("invoice.png");
  expect(
    renderer.root.findByProps({ "data-testid": "m1-attachment-announcement" }).children[0]
  ).toBe("1 photo attached, will be sent with your message");

  act(() => renderer.root.findByProps({ "aria-label": "Remove invoice.png" }).props.onClick());
  expect(staged(renderer)).toHaveLength(0);
});

test("a staged photo thumbnail opens in the media viewer", async () => {
  const renderer = renderComposer({
    processPhoto: async (file) =>
      photoDraftFromResult(file, { type: "image/png", data: PNG_BASE64 })
  });

  await photo(renderer, documentFile("invoice.png", "image/png"));

  const trigger = renderer.root.findByProps({ "aria-label": "View invoice.png larger" });
  expect(trigger.type).toBe("button");
  act(() => trigger.props.onClick());

  const viewer = renderer.root.findByProps({ "data-testid": "m1-media-viewer" });
  expect(viewer.props.role).toBe("dialog");
  const image = viewer.findByProps({ "data-testid": "m1-media-viewer-image" });
  expect(image.props.src).toBe(`data:image/png;base64,${PNG_BASE64}`);
  expect(image.props.alt).toBe("invoice.png");

  act(() => viewer.findByProps({ "aria-label": "Close" }).props.onClick());
  expect(renderer.root.findByProps({ "data-testid": "m1-media-viewer" }).props["data-state"]).toBe(
    "closed"
  );
  renderer.unmount();
});

test("a staged photo is handed off with the message and cleared on acceptance", async () => {
  let received: unknown[] | undefined;
  let acceptedCb: (() => void) | undefined;
  const renderer = renderComposer({
    value: "What is this?",
    canSend: true,
    processPhoto: async (file) =>
      photoDraftFromResult(file, { type: "image/png", data: PNG_BASE64 }),
    onSubmit: (_message, accepted, photos) => {
      received = photos ? [...photos] : [];
      acceptedCb = accepted;
      return true;
    }
  });
  await photo(renderer, documentFile("invoice.png", "image/png"));
  act(() =>
    renderer.root
      .findByProps({ "data-testid": "m1-composer" })
      .props.onSubmit({ preventDefault: () => {} })
  );
  expect(received).toHaveLength(1);
  expect(received?.[0]).toMatchObject({ type: "image/png", data: PNG_BASE64 });
  act(() => acceptedCb?.());
  expect(staged(renderer)).toHaveLength(0);
});

test("a text-only model says why a staged photo cannot be sent", async () => {
  let submitted = 0;
  const renderer = renderComposer({
    value: "What is this?",
    canSend: true,
    photoInput: { supported: false, modelName: "GPT-OSS 120B" },
    processPhoto: async (file) =>
      photoDraftFromResult(file, { type: "image/png", data: PNG_BASE64 }),
    onSubmit: () => {
      submitted += 1;
    }
  });
  await photo(renderer, documentFile("invoice.png", "image/png"));
  expect(
    visibleText(renderer.root.findByProps({ "data-testid": "m1-photo-model-notice" }))
  ).toContain("GPT-OSS 120B can't read photos");
  act(() =>
    renderer.root
      .findByProps({ "data-testid": "m1-composer" })
      .props.onSubmit({ preventDefault: () => {} })
  );
  expect(submitted).toBe(0);
  expect(alertText(renderer)).toContain("Choose a vision model");
});

test("an unsupported image is refused by name and stages nothing", () => {
  const renderer = renderComposer();

  act(() => pick(renderer, [documentFile("loop.gif", "image/gif")]));

  expect(staged(renderer)).toHaveLength(0);
  expect(renderer.root.findByProps({ "data-testid": "m1-attachment-error" }).children[0]).toBe(
    M1_UNSUPPORTED_PHOTO_MESSAGE
  );
});

test("an oversized document is refused with the size, not with a failed send", () => {
  const renderer = renderComposer();

  act(() => pick(renderer, [documentFile("huge.pdf", "application/pdf", 12 * 1024 * 1024)]));

  expect(staged(renderer)).toHaveLength(0);
  const alert = renderer.root.findByProps({ "data-testid": "m1-attachment-error" });
  expect(alert.props.role).toBe("alert");
  expect(visibleText(alert)).toContain("12 MB");
  expect(visibleText(alert)).toContain("The limit is 10 MB per document.");
});

test("a refused file does not discard the document accepted beside it", async () => {
  const renderer = renderComposer({
    extractDocument: async () => ({ ok: true, text: "kept" })
  });

  await pickAsync(renderer, [
    textFile("notes.txt", "kept"),
    documentFile("loop.zip", "application/zip")
  ]);

  expect(staged(renderer)).toHaveLength(1);
  expect(
    visibleText(renderer.root.findByProps({ "data-testid": "m1-attachment-shelf" }))
  ).toContain("notes.txt");
  expect(
    visibleText(renderer.root.findByProps({ "data-testid": "m1-attachment-error" }))
  ).toContain("isn't one Cottage can read");
});

test("a fifth document is refused by the count", async () => {
  const renderer = renderComposer({
    extractDocument: async () => ({ ok: true, text: "body" })
  });

  await pickAsync(
    renderer,
    ["1.pdf", "2.pdf", "3.pdf", "4.pdf"].map((name) => documentFile(name))
  );
  expect(staged(renderer)).toHaveLength(4);

  await pickAsync(renderer, [documentFile("5.pdf")]);
  expect(staged(renderer)).toHaveLength(4);
  expect(alertText(renderer)).toBe("A message can carry 4 documents. Remove one first.");
});

test("a pasted document is staged and does not become a file path", async () => {
  const renderer = renderComposer({
    extractDocument: async () => ({ ok: true, text: "pasted body" })
  });
  const textarea = renderer.root.findByType("textarea");
  let prevented = 0;

  await act(async () => {
    textarea.props.onPaste({
      clipboardData: {
        items: [
          {
            kind: "file",
            getAsFile: () => textFile("notes.txt", "pasted body")
          }
        ],
        files: [],
        types: ["Files"],
        getData: () => ""
      },
      preventDefault: () => (prevented += 1)
    });
  });

  expect(staged(renderer)).toHaveLength(1);
  expect(prevented).toBe(1);
});

test("a paste that also carries text keeps the text", async () => {
  const renderer = renderComposer({
    extractDocument: async () => ({ ok: true, text: "pasted body" })
  });
  const textarea = renderer.root.findByType("textarea");
  let prevented = 0;

  await act(async () => {
    textarea.props.onPaste({
      clipboardData: {
        items: [{ kind: "file", getAsFile: () => textFile("notes.txt", "pasted body") }],
        files: [],
        types: ["Files", "text/plain"],
        getData: () => "and this sentence"
      },
      preventDefault: () => (prevented += 1)
    });
  });

  expect(staged(renderer)).toHaveLength(1);
  expect(prevented).toBe(0);
});

test("a dropped document is staged, and the drop state is announced and cleared", async () => {
  const renderer = renderComposer({
    extractDocument: async () => ({ ok: true, text: "dropped body" })
  });
  const form = renderer.root.findByProps({ "data-testid": "m1-composer" });
  const dataTransfer = {
    items: [{ kind: "file", getAsFile: () => textFile("dropped.txt", "dropped body") }],
    files: [],
    types: ["Files"],
    dropEffect: "none"
  };

  expect(renderer.root.findAllByProps({ "data-testid": "m1-drop-hint" })).toHaveLength(0);

  act(() => {
    form.props.onDragEnter({ dataTransfer, preventDefault: () => {} });
  });
  expect(renderer.root.findByProps({ "data-testid": "m1-drop-hint" })).toBeDefined();
  expect(
    renderer.root.findByProps({ "data-testid": "m1-composer-sheet" }).props.className
  ).toContain("border-m1-signal-text");

  await act(async () => {
    form.props.onDrop({ dataTransfer, preventDefault: () => {} });
  });
  expect(staged(renderer)).toHaveLength(1);
  expect(renderer.root.findAllByProps({ "data-testid": "m1-drop-hint" })).toHaveLength(0);
});

test("a drop that carries no file is left to the browser", () => {
  const renderer = renderComposer();
  const form = renderer.root.findByProps({ "data-testid": "m1-composer" });
  let prevented = 0;

  act(() => {
    form.props.onDrop({
      dataTransfer: { items: [], files: [], types: ["text/plain"], dropEffect: "none" },
      preventDefault: () => (prevented += 1)
    });
  });

  expect(prevented).toBe(0);
  expect(staged(renderer)).toHaveLength(0);
});

test("a dropped file of the wrong type is refused, not silently ignored", () => {
  const renderer = renderComposer();

  drop(renderer, [documentFile("invoice.zip", "application/zip")]);

  expect(staged(renderer)).toHaveLength(0);
  expect(alertText(renderer)).toBe(M1_UNSUPPORTED_FILE_MESSAGE);
});

test("a pasted file of the wrong type is refused, not silently ignored", () => {
  const renderer = renderComposer();

  paste(renderer, [documentFile("invoice.zip", "application/zip")]);

  expect(staged(renderer)).toHaveLength(0);
  expect(alertText(renderer)).toContain("isn't one Cottage can read");
  expect(alertText(renderer)).toContain("PDF, DOCX, text, CSV or JSON");
});

test("a mixed drop stages the document and reports the file beside it", async () => {
  const renderer = renderComposer({
    extractDocument: async () => ({ ok: true, text: "kept" })
  });

  await act(async () => {
    renderer.root.findByProps({ "data-testid": "m1-composer" }).props.onDrop({
      dataTransfer: transferOf([
        textFile("notes.txt", "kept"),
        documentFile("invoice.zip", "application/zip")
      ]),
      preventDefault: () => {}
    });
  });

  expect(staged(renderer)).toHaveLength(1);
  expect(visibleText(staged(renderer)[0]!)).toContain("notes.txt");
  expect(alertText(renderer)).toContain("isn't one Cottage can read");
});

test("every distinct refusal in a batch is reported, not only the last", () => {
  const renderer = renderComposer();

  pick(renderer, [
    documentFile("archive.zip", "application/zip"),
    documentFile("huge.pdf", "application/pdf", 12 * 1024 * 1024)
  ]);

  expect(staged(renderer)).toHaveLength(0);
  // Two different limits, two sentences: a format refusal and a size refusal.
  expect(alertText(renderer)).toContain("isn't one Cottage can read");
  expect(alertText(renderer)).toContain("That document is 12 MB. The limit is 10 MB per document.");
  // The same refusal from several files is one sentence, not one per file.
  pick(renderer, [
    documentFile("a.zip", "application/zip"),
    documentFile("b.zip", "application/zip")
  ]);
  expect(alertText(renderer).match(/isn't one Cottage can read/g)).toHaveLength(1);
});

test("a drag that leaves with an empty type list still clears the hint", () => {
  const renderer = renderComposer();
  const form = renderer.root.findByProps({ "data-testid": "m1-composer" });

  act(() => {
    form.props.onDragEnter({
      dataTransfer: transferOf([documentFile()]),
      preventDefault: () => {}
    });
  });
  expect(renderer.root.findByProps({ "data-testid": "m1-drop-hint" })).toBeDefined();

  // Safari reports no `types` on the matching dragleave; a gate on the file
  // check would leave the hint up until the next drop.
  act(() => {
    form.props.onDragLeave({
      dataTransfer: { items: [], files: [], types: [], dropEffect: "none" },
      preventDefault: () => {}
    });
  });
  expect(renderer.root.findAllByProps({ "data-testid": "m1-drop-hint" })).toHaveLength(0);
});

test("a drag that is cancelled or loses the window clears the hint", () => {
  const renderer = renderComposer();
  const form = renderer.root.findByProps({ "data-testid": "m1-composer" });

  act(() => {
    form.props.onDragEnter({
      dataTransfer: transferOf([documentFile()]),
      preventDefault: () => {}
    });
  });
  expect(renderer.root.findByProps({ "data-testid": "m1-drop-hint" })).toBeDefined();

  act(() => {
    form.props.onDragEnd();
  });
  expect(renderer.root.findAllByProps({ "data-testid": "m1-drop-hint" })).toHaveLength(0);
});

test("a staged document is sent inside the message, then the shelf clears", async () => {
  const sent: string[] = [];
  const renderer = renderComposer({
    value: "look at this",
    canSend: true,
    onSubmit: (message) => {
      sent.push(message);
    },
    extractDocument: async () => ({ ok: true, text: "the body" })
  });

  await pickAsync(renderer, [documentFile("report.pdf")]);

  await act(async () => {
    renderer.root.findByType("textarea").props.onKeyDown({
      key: "Enter",
      shiftKey: false,
      keyCode: 13,
      preventDefault: () => {},
      nativeEvent: { isComposing: false }
    });
  });

  expect(sent).toHaveLength(1);
  // The message is the typed prompt, then the document's text behind its name.
  expect(sent[0]).toBe(
    composeMessageText("look at this", [
      createDocumentDraft(documentFile("report.pdf"), capDocumentText("the body"), "staged-doc")
    ])
  );
  expect(sent[0]).toContain("look at this");
  expect(sent[0]).toContain("[Document: report.pdf]");
  expect(sent[0]).toContain("the body");
  expect(sent[0]).toContain("[End of document]");

  // The shelf is spent: the document's text is in the message that left.
  expect(staged(renderer)).toHaveLength(0);
  expect(renderer.root.findAllByProps({ "data-testid": "m1-attachment-shelf" })).toHaveLength(0);
});

test("a document staged while the reply streams survives the hand-off", async () => {
  let accept!: () => void;
  let release!: () => void;
  const sent: string[] = [];
  const renderer = renderComposer({
    value: "compare",
    canSend: true,
    onSubmit: (message, accepted) => {
      sent.push(message);
      accept = accepted;
      return new Promise<void>((resolve) => {
        release = resolve;
      });
    },
    extractDocument: async (file) => ({
      ok: true,
      text: file.name === "first.pdf" ? "FIRST BODY" : "SECOND BODY"
    })
  });

  await pickAsync(renderer, [documentFile("first.pdf")]);
  await act(async () => {
    renderer.root.findByProps({ "data-testid": "m1-composer" }).props.onSubmit({
      preventDefault: () => {}
    });
  });
  expect(sent).toHaveLength(1);

  // The shell stores the message before the reply finishes. Only the document
  // captured at hand-off clears; the shelf is empty at this point.
  act(() => accept());
  expect(staged(renderer)).toHaveLength(0);

  // A second document is staged while the first reply is still arriving.
  await pickAsync(renderer, [documentFile("second.pdf")]);
  expect(staged(renderer)).toHaveLength(1);

  // The reply finishes late. The new document belongs to the next message and
  // must not be wiped by the previous hand-off's resolve.
  await act(async () => {
    release();
    await Promise.resolve();
  });
  expect(staged(renderer)).toHaveLength(1);
  expect(visibleText(staged(renderer)[0]!)).toContain("second.pdf");

  // The first message carried the first document once, not the second.
  expect(sent[0]).toContain("FIRST BODY");
  expect(sent[0]).not.toContain("SECOND BODY");
});

test("a second submit while the first is pending does not duplicate the document", async () => {
  let release!: () => void;
  const sent: string[] = [];
  const renderer = renderComposer({
    value: "look",
    canSend: true,
    onSubmit: (message) => {
      sent.push(message);
      return new Promise<void>((resolve) => {
        release = resolve;
      });
    },
    extractDocument: async () => ({ ok: true, text: "body" })
  });

  await pickAsync(renderer, [documentFile("report.pdf")]);

  const submit = () =>
    renderer.root.findByProps({ "data-testid": "m1-composer" }).props.onSubmit({
      preventDefault: () => {}
    });

  await act(async () => {
    submit();
    submit();
  });

  // The pending flag holds one hand-off to one message, so the document cannot
  // be sent twice by a double click or a repeat Enter.
  expect(sent).toHaveLength(1);

  await act(async () => {
    release();
    await Promise.resolve();
  });
});

test("a refused hand-off says the document is still attached", async () => {
  const renderer = renderComposer({
    value: "look at this",
    canSend: true,
    onSubmit: async () => false,
    extractDocument: async () => ({ ok: true, text: "the body" })
  });

  await pickAsync(renderer, [documentFile("report.pdf")]);
  await act(async () => {
    renderer.root.findByProps({ "data-testid": "m1-composer" }).props.onSubmit({
      preventDefault: () => {}
    });
  });

  expect(staged(renderer)).toHaveLength(1);
  expect(
    visibleText(renderer.root.findByProps({ "data-testid": "m1-attachment-send-failure" }))
  ).toBe("Not sent. Your attachment is still here.");
});

test("a refused hand-off leaves the document on the shelf", async () => {
  const renderer = renderComposer({
    value: "look at this",
    canSend: true,
    onSubmit: async () => false,
    extractDocument: async () => ({ ok: true, text: "the body" })
  });

  await pickAsync(renderer, [documentFile("report.pdf")]);
  expect(staged(renderer)).toHaveLength(1);

  await act(async () => {
    renderer.root.findByProps({ "data-testid": "m1-composer" }).props.onSubmit({
      preventDefault: () => {}
    });
  });

  // The message was not stored, so the document is still where the reader can
  // send it again.
  expect(staged(renderer)).toHaveLength(1);
});

test("a staged document is queued with its text, then the shelf clears", async () => {
  const queued: string[] = [];
  const renderer = renderComposer({
    value: "next thought",
    inFlight: true,
    queue: queueControls({ canQueue: true, onQueue: (message) => queued.push(message) }),
    extractDocument: async () => ({ ok: true, text: "queued body" })
  });

  await pickAsync(renderer, [documentFile("report.pdf")]);
  expect(staged(renderer)).toHaveLength(1);

  act(() => {
    renderer.root.findByType("textarea").props.onKeyDown({
      key: "Enter",
      shiftKey: false,
      keyCode: 13,
      preventDefault: () => {},
      nativeEvent: { isComposing: false }
    });
  });

  expect(queued).toHaveLength(1);
  expect(queued[0]).toContain("[Document: report.pdf]");
  expect(queued[0]).toContain("queued body");
  // The document travelled into the queue, so it is no longer on the shelf.
  expect(staged(renderer)).toHaveLength(0);
});

test("the queue waits for a document that is still being read", async () => {
  const queued: string[] = [];
  const renderer = renderComposer({
    value: "next thought",
    inFlight: true,
    queue: queueControls({ canQueue: true, onQueue: (message) => queued.push(message) }),
    extractDocument: () => new Promise(() => {})
  });

  pick(renderer, [documentFile("report.pdf")]);

  const queueButton = renderer.root
    .findAllByType("button")
    .find((button) => visibleText(button) === "Queue");
  expect(queueButton?.props.disabled).toBe(true);

  // Enter takes the same gate. Queueing the typed text now would leave the
  // unread chip on an empty prompt, so nothing is queued and the wait is named.
  submit(renderer);
  expect(queued).toEqual([]);
  expect(alertText(renderer)).toBe("Wait for Cottage to finish reading report.pdf before sending.");
  expect(renderer.root.findAllByProps({ "data-testid": "m1-attachment-reading" })).toHaveLength(1);
});

test("a queued document carries its own mark and a prompt-sized line", () => {
  const queuedText = composeMessageText("Compare the two", [
    createDocumentDraft(documentFile("report.pdf"), capDocumentText("a".repeat(5_000)), "queued-1")
  ]);
  const renderer = renderComposer({
    inFlight: true,
    queue: queueControls({
      canQueue: true,
      items: [{ id: "queued-1", text: queuedText }]
    })
  });

  expect(visibleText(renderer.root.findByProps({ "data-testid": "m1-queue-document-mark" }))).toBe(
    "Document · 1"
  );

  const row = renderer.root.findByProps({ "data-testid": "m1-queue-item" });
  expect(row.props["data-documents"]).toBe(1);
  // The visible line is the prompt, not 5,000 characters of document body; the
  // full text stays in the title, capped.
  expect(visibleText(row)).toContain("Compare the two");
  expect(visibleText(row)).not.toContain("aaaaa");
  const titled = row
    .findAllByType("span")
    .find((span) => String(span.props.title).includes("[Document: report.pdf]"));
  expect(titled).toBeDefined();
});

test("a document with no prompt says what it needs", () => {
  const renderer = renderComposer({
    value: "",
    canSend: false,
    initialAttachments: [
      createDocumentDraft(documentFile("report.pdf"), capDocumentText("body"), "seed")
    ]
  });

  // The requirement sits in the field itself, not on a line under the chip.
  expect(renderer.root.findByType("textarea").props.placeholder).toBe(
    "Type a message to send this document."
  );
  expect(renderer.root.findByProps({ "aria-label": "Send message" }).props.disabled).toBe(true);
});

test("removing a document clears nothing it did not cause", () => {
  const renderer = renderComposer({ extractDocument: async () => ({ ok: true, text: "body" }) });

  act(() => pick(renderer, [documentFile("invoice.zip", "application/zip")]));
  expect(alertText(renderer)).toContain("isn't one Cottage can read");
  expect(staged(renderer)).toHaveLength(0);
});

test("removing a staged document does not clear an unrelated refusal", async () => {
  const renderer = renderComposer({ extractDocument: async () => ({ ok: true, text: "body" }) });
  await pickAsync(renderer, [documentFile("kept.pdf")]);
  act(() => pick(renderer, [documentFile("invoice.zip", "application/zip")]));
  expect(alertText(renderer)).toContain("isn't one Cottage can read");

  act(() => {
    renderer.root.findByProps({ "aria-label": "Remove kept.pdf" }).props.onClick();
  });
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 150));
  });

  expect(staged(renderer)).toHaveLength(0);
  expect(alertText(renderer)).toContain("isn't one Cottage can read");
});

test("a conversation switch drops the staged document and its line", async () => {
  const renderer = renderComposer({
    conversationId: "conversation-a",
    extractDocument: async () => ({ ok: true, text: "private body" })
  });
  await pickAsync(renderer, [documentFile("private-doc.pdf")]);
  expect(staged(renderer)).toHaveLength(1);

  // The proof from review: the same draft state with a new id and an empty
  // field. The document belongs to conversation A and cannot follow the user.
  act(() => {
    renderer.update(
      <M1Composer {...composerProps({ conversationId: "conversation-b", value: "" })} />
    );
  });

  expect(staged(renderer)).toHaveLength(0);
  expect(renderer.root.findAllByProps({ "data-testid": "m1-attachment-shelf" })).toHaveLength(0);
  expect(renderer.root.findAllByProps({ "data-testid": "m1-attachment-error" })).toHaveLength(0);

  // An ordinary re-render of the same conversation keeps the draft.
  await pickAsync(renderer, [textFile("keep.txt", "keep body")]);
  act(() => {
    renderer.update(
      <M1Composer {...composerProps({ conversationId: "conversation-b", value: "" })} />
    );
  });
  expect(staged(renderer)).toHaveLength(1);
});

test("removing an attachment moves focus to the next control, or back to the field", async () => {
  const focused: string[] = [];
  let renderer!: ReactTestRenderer;

  await act(async () => {
    renderer = create(
      <M1Composer
        {...composerProps({ extractDocument: async () => ({ ok: true, text: "body" }) })}
      />,
      {
        createNodeMock: (element) => {
          if (element.type === "textarea") {
            return { focus: () => focused.push("field"), style: {} };
          }
          if (element.type === "button") {
            return { focus: () => focused.push(element.props["aria-label"] ?? "button") };
          }
          return null;
        }
      }
    );
  });

  await pickAsync(renderer, [documentFile("a.pdf"), documentFile("b.pdf")]);

  await act(async () => {
    renderer.root.findByProps({ "aria-label": "Remove a.pdf" }).props.onClick();
  });
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 150));
  });
  // The removed control is gone; focus lands on the card that moved up, which
  // keeps its own name instead of being renumbered.
  expect(focused).toEqual(["Remove b.pdf"]);

  await act(async () => {
    renderer.root.findByProps({ "aria-label": "Remove b.pdf" }).props.onClick();
  });
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 150));
  });
  expect(focused).toEqual(["Remove b.pdf", "field"]);
  renderer.unmount();
});

test("a newly staged attachment enters and a removed one exits before leaving", async () => {
  const renderer = renderComposer({
    extractDocument: async () => ({ ok: true, text: "body" })
  });
  await pickAsync(renderer, [documentFile("a.pdf")]);

  const chip = () => renderer.root.findByProps({ "data-testid": "m1-attachment" });
  expect(chip().props.className).toContain("m1-enter");

  await act(async () => {
    renderer.root.findByProps({ "aria-label": "Remove a.pdf" }).props.onClick();
  });
  expect(chip().props.className).toContain("animate-out");
  expect(chip().props.className).toContain("pointer-events-none");
  expect(renderer.root.findByProps({ "aria-label": "Remove a.pdf" }).props.tabIndex).toBe(-1);

  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 150));
  });
  expect(renderer.root.findAllByProps({ "data-testid": "m1-attachment" })).toHaveLength(0);
  renderer.unmount();
});

test("the shelf starts from a seeded fixture for the story and the preview", () => {
  const seeded = [
    createDocumentDraft(documentFile("seed.pdf"), capDocumentText("seed text"), "seed-1")
  ];
  const renderer = renderComposer({ initialAttachments: seeded });

  expect(staged(renderer)).toHaveLength(1);
  expect(visibleText(renderer.root.findByProps({ "data-testid": "m1-attachment" }))).toContain(
    "seed.pdf"
  );
});

/* -------------------------------------------------------------------------- */
/* Documents — read on this device, staged as text                            */
/* -------------------------------------------------------------------------- */

function textFile(name: string, body: string, type = "text/plain"): File {
  return new File([body], name, { type });
}

test("a text document is read on this device and staged as a name and a count", async () => {
  const renderer = renderComposer();
  await pickAsync(renderer, [textFile("notes.md", "alpha beta gamma", "text/markdown")]);

  const row = staged(renderer)[0]!;
  expect(row.props["data-kind"]).toBe("document");
  expect(visibleText(row)).toContain("notes.md");
  expect(visibleText(row)).toContain("MD");
  expect(visibleText(row)).toContain("16 characters");
  // A document chip is not a thumbnail.
  expect(row.findAllByType("img")).toHaveLength(0);
  // There is nothing to describe, so there is no alt-text field.
  expect(renderer.root.findAllByProps({ "data-testid": "m1-attachment-description" })).toHaveLength(
    0
  );
  // The remove control names the file it removes.
  expect(renderer.root.findByProps({ "aria-label": "Remove notes.md" })).toBeDefined();
  expect(
    visibleText(renderer.root.findByProps({ "data-testid": "m1-attachment-announcement" }))
  ).toBe("1 document attached, will be sent with your message");
});

test("the chip says the file is read here and only its text is sent", async () => {
  const renderer = renderComposer();
  await pickAsync(renderer, [textFile("notes.txt", "kept local")]);

  const titled = renderer.root
    .findAllByType("span")
    .find((node) => String(node.props.title).includes("only its text and name are sent."));
  expect(titled).toBeDefined();
  expect(String(titled!.props.title)).toContain("notes.txt");
  expect(String(titled!.props.title)).toContain("read here");
});

test("a PDF the browser cannot parse is refused with the fallback line", async () => {
  const renderer = renderComposer({
    extractDocument: async () => ({ ok: false, message: M1_DOCUMENT_FAILURE_MESSAGE })
  });

  await pickAsync(renderer, [documentFile("report.pdf", "application/pdf", 512)]);

  expect(staged(renderer)).toHaveLength(0);
  expect(alertText(renderer)).toBe(M1_DOCUMENT_FAILURE_MESSAGE);
});

test("a refused document does not discard the text file beside it", async () => {
  const renderer = renderComposer({
    extractDocument: async (file) =>
      file.name.endsWith(".pdf")
        ? { ok: false, message: M1_DOCUMENT_FAILURE_MESSAGE }
        : { ok: true, text: "kept" }
  });

  await pickAsync(renderer, [
    textFile("notes.txt", "kept"),
    documentFile("report.pdf", "application/pdf", 512)
  ]);

  expect(staged(renderer)).toHaveLength(1);
  expect(visibleText(staged(renderer)[0]!)).toContain("notes.txt");
  expect(alertText(renderer)).toContain(M1_DOCUMENT_FAILURE_MESSAGE);
});

test("a document read through the native extractor is staged with the cap it hit", async () => {
  const read: string[] = [];
  const renderer = renderComposer({
    extractDocument: async (file) => {
      read.push(file.name);
      return { ok: true, text: "a".repeat(120_000) };
    }
  });

  await pickAsync(renderer, [documentFile("report.pdf", "application/pdf", 512)]);

  expect(read).toEqual(["report.pdf"]);
  const row = staged(renderer)[0]!;
  expect(row.props["data-kind"]).toBe("document");
  expect(visibleText(row)).toContain("PDF");
  expect(visibleText(row)).toContain(
    `PDF · ${characterCountLabel(M1_DOCUMENT_MAX_TEXT_CHARS)} of 120,000 characters`
  );
});

test("a file being read is a chip on the shelf before its text lands", async () => {
  let release!: (value: M1DocumentExtraction) => void;
  const pending = new Promise<M1DocumentExtraction>((resolve) => {
    release = resolve;
  });
  const renderer = renderComposer({ extractDocument: () => pending });

  const input = renderer.root.findByProps({ "data-testid": "m1-attachment-input" });
  await act(async () => {
    input.props.onChange({
      target: { files: [documentFile("report.pdf", "application/pdf", 512)], value: "picked" }
    });
  });

  expect(renderer.root.findAllByProps({ "data-testid": "m1-attachment-shelf" })).toHaveLength(1);
  const reading = renderer.root.findByProps({ "data-testid": "m1-attachment-reading" });
  expect(visibleText(reading)).toContain("report.pdf");
  expect(visibleText(reading)).toContain("Reading PDF");
  expect(
    visibleText(renderer.root.findByProps({ "data-testid": "m1-attachment-announcement" }))
  ).toBe("Reading report.pdf");

  await act(async () => {
    release({ ok: true, text: "done" });
    await pending;
  });
  expect(renderer.root.findAllByProps({ "data-testid": "m1-attachment-reading" })).toHaveLength(0);
  expect(staged(renderer)).toHaveLength(1);
});

test("cancelling a reading chip drops the file and lets the next send leave", async () => {
  let sends = 0;
  let release!: (value: M1DocumentExtraction) => void;
  const pending = new Promise<M1DocumentExtraction>((resolve) => {
    release = resolve;
  });
  const renderer = renderComposer({
    value: "summarise",
    canSend: true,
    onSubmit: () => (sends += 1),
    extractDocument: () => pending
  });

  pick(renderer, [documentFile("report.pdf", "application/pdf", 512)]);
  expect(renderer.root.findAllByProps({ "data-testid": "m1-attachment-reading" })).toHaveLength(1);

  act(() => {
    renderer.root.findByProps({ "aria-label": "Cancel reading report.pdf" }).props.onClick();
  });
  expect(renderer.root.findAllByProps({ "data-testid": "m1-attachment-reading" })).toHaveLength(0);
  expect(renderer.root.findAllByProps({ "data-testid": "m1-attachment-shelf" })).toHaveLength(0);

  // The send gate no longer counts the cancelled read.
  act(() => {
    renderer.root.findByProps({ "data-testid": "m1-composer" }).props.onSubmit({
      preventDefault: () => {}
    });
  });
  expect(sends).toBe(1);

  // A late extractor answer must not stage the cancelled file.
  await act(async () => {
    release({ ok: true, text: "late text" });
    await pending;
  });
  expect(staged(renderer)).toHaveLength(0);
  expect(renderer.root.findAllByProps({ "data-testid": "m1-attachment-error" })).toHaveLength(0);
});

test("cancelling one read leaves the other reading chip and the send gate", async () => {
  const releases = new Map<string, (value: M1DocumentExtraction) => void>();
  const reads: Promise<M1DocumentExtraction>[] = [];
  const renderer = renderComposer({
    value: "compare",
    canSend: true,
    extractDocument: (file) => {
      const read = new Promise<M1DocumentExtraction>((resolve) => {
        releases.set(file.name, resolve);
      });
      reads.push(read);
      return read;
    }
  });

  pick(renderer, [documentFile("a.pdf", "application/pdf", 512)]);
  pick(renderer, [documentFile("b.pdf", "application/pdf", 512)]);
  const reading = () => renderer.root.findAllByProps({ "data-testid": "m1-attachment-reading" });
  expect(reading()).toHaveLength(2);

  act(() => {
    renderer.root.findByProps({ "aria-label": "Cancel reading a.pdf" }).props.onClick();
  });
  expect(reading()).toHaveLength(1);
  expect(visibleText(reading()[0]!)).toContain("b.pdf");
  expect(renderer.root.findByProps({ "aria-label": "Send message" }).props.disabled).toBe(true);

  await act(async () => {
    releases.get("a.pdf")!({ ok: true, text: "cancelled body" });
    await reads[0]!;
  });
  expect(staged(renderer)).toHaveLength(0);

  await act(async () => {
    releases.get("b.pdf")!({ ok: true, text: "second body" });
    await reads[1]!;
  });
  expect(staged(renderer)).toHaveLength(1);
  expect(visibleText(staged(renderer)[0]!)).toContain("b.pdf");
});

test("a send waits for the file being read instead of leaving it behind", async () => {
  let sends = 0;
  let release!: (value: M1DocumentExtraction) => void;
  const pending = new Promise<M1DocumentExtraction>((resolve) => {
    release = resolve;
  });
  const renderer = renderComposer({
    value: "summarise",
    canSend: true,
    onSubmit: () => (sends += 1),
    extractDocument: () => pending
  });

  const input = renderer.root.findByProps({ "data-testid": "m1-attachment-input" });
  await act(async () => {
    input.props.onChange({
      target: { files: [documentFile("report.pdf", "application/pdf", 512)], value: "picked" }
    });
  });

  // The control says it cannot send, and the hand-off says why.
  expect(renderer.root.findByProps({ "aria-label": "Send message" }).props.disabled).toBe(true);
  act(() => {
    renderer.root.findByProps({ "data-testid": "m1-composer" }).props.onSubmit({
      preventDefault: () => {}
    });
  });
  expect(sends).toBe(0);
  expect(alertText(renderer)).toBe("Wait for Cottage to finish reading report.pdf before sending.");

  await act(async () => {
    release({ ok: true, text: "done" });
    await pending;
  });

  // The line clears itself when the read lands; the chip takes over.
  expect(renderer.root.findAllByProps({ "data-testid": "m1-attachment-error" })).toHaveLength(0);
  expect(staged(renderer)).toHaveLength(1);
});

test("the send gate counts every read in flight, not the one that started first", async () => {
  let sends = 0;
  const releases = new Map<string, (value: M1DocumentExtraction) => void>();
  const reads: Promise<M1DocumentExtraction>[] = [];
  const renderer = renderComposer({
    value: "compare the two",
    canSend: true,
    onSubmit: () => (sends += 1),
    extractDocument: (file) => {
      const read = new Promise<M1DocumentExtraction>((resolve) => {
        releases.set(file.name, resolve);
      });
      reads.push(read);
      return read;
    }
  });

  const send = () => renderer.root.findByProps({ "aria-label": "Send message" });
  const reading = () => renderer.root.findAllByProps({ "data-testid": "m1-attachment-reading" });

  // Two picks while the first read is still decoding: two batches, two reads.
  pick(renderer, [documentFile("a.pdf", "application/pdf", 512)]);
  pick(renderer, [documentFile("b.pdf", "application/pdf", 512)]);
  expect(reading()).toHaveLength(2);
  expect(send().props.disabled).toBe(true);

  await act(async () => {
    releases.get("a.pdf")!({ ok: true, text: "the first body" });
    await reads[0]!;
  });

  // A has landed and B has not. B is still a reading chip, the send control
  // is still disabled, and the shelf cannot be emptied into a send.
  expect(staged(renderer)).toHaveLength(1);
  expect(reading()).toHaveLength(1);
  expect(visibleText(reading()[0]!)).toContain("b.pdf");
  expect(visibleText(reading()[0]!)).toContain("Reading PDF");
  expect(send().props.disabled).toBe(true);

  act(() => {
    renderer.root.findByProps({ "aria-label": "Remove a.pdf" }).props.onClick();
  });
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 150));
  });
  expect(staged(renderer)).toHaveLength(0);
  expect(send().props.disabled).toBe(true);

  act(() => {
    renderer.root.findByProps({ "data-testid": "m1-composer" }).props.onSubmit({
      preventDefault: () => {}
    });
  });
  expect(sends).toBe(0);
  expect(alertText(renderer)).toBe("Wait for Cottage to finish reading b.pdf before sending.");

  await act(async () => {
    releases.get("b.pdf")!({ ok: true, text: "the second body" });
    await reads[1]!;
  });

  // B's chip lands with the draft, not after a message has left without it.
  expect(staged(renderer)).toHaveLength(1);
  expect(visibleText(staged(renderer)[0]!)).toContain("b.pdf");
  expect(reading()).toHaveLength(0);

  act(() => {
    renderer.root.findByProps({ "aria-label": "Remove b.pdf" }).props.onClick();
  });
  act(() => {
    renderer.root.findByProps({ "data-testid": "m1-composer" }).props.onSubmit({
      preventDefault: () => {}
    });
  });
  expect(sends).toBe(1);
});

test("an overlapping batch does not erase another batch's refusal", async () => {
  let sends = 0;
  const release = new Map<string, (value: M1DocumentExtraction) => void>();
  const reads: Promise<M1DocumentExtraction>[] = [];
  const renderer = renderComposer({
    value: "summarise",
    canSend: true,
    onSubmit: () => (sends += 1),
    extractDocument: (file) => {
      const read = new Promise<M1DocumentExtraction>((resolve) => {
        release.set(file.name, resolve);
      });
      reads.push(read);
      return read;
    }
  });

  pick(renderer, [documentFile("locked.pdf", "application/pdf", 512)]);
  pick(renderer, [documentFile("notes.txt", "text/plain", 8)]);

  // A refuses; B has not answered yet.
  await act(async () => {
    release.get("locked.pdf")!({
      ok: false,
      message: "That document is password-protected, so Cottage can't read it yet."
    });
    await reads[0]!;
  });
  expect(alertText(renderer)).toBe(
    "That document is password-protected, so Cottage can't read it yet."
  );

  // B stages cleanly. Its own empty refusal list must not clear A's line.
  await act(async () => {
    release.get("notes.txt")!({ ok: true, text: "kept" });
    await reads[1]!;
  });
  expect(staged(renderer)).toHaveLength(1);
  expect(alertText(renderer)).toBe(
    "That document is password-protected, so Cottage can't read it yet."
  );
});

test("a scanned PDF being read promises no OCR model download", async () => {
  let release!: (value: M1DocumentExtraction) => void;
  const pending = new Promise<M1DocumentExtraction>((resolve) => {
    release = resolve;
  });
  const renderer = renderComposer({ extractDocument: () => pending });

  pick(renderer, [documentFile("scan.pdf", "application/pdf", 512)]);

  // The reading chip appears while the extractor works; the bundled OCR models
  // make no download to announce.
  expect(
    visibleText(renderer.root.findByProps({ "data-testid": "m1-attachment-reading" }))
  ).toContain("scan.pdf");
  expect(renderer.root.findAllByProps({ "data-testid": "m1-attachment-ocr-notice" })).toHaveLength(
    0
  );

  await act(async () => {
    release({ ok: true, text: "scanned page" });
    await pending;
  });
  expect(renderer.root.findAllByProps({ "data-testid": "m1-attachment-ocr-notice" })).toHaveLength(
    0
  );
});

test("a file being read is named no longer than its chip", async () => {
  let release!: (value: M1DocumentExtraction) => void;
  const pending = new Promise<M1DocumentExtraction>((resolve) => {
    release = resolve;
  });
  const renderer = renderComposer({ extractDocument: () => pending });

  pick(renderer, [documentFile(`${"a".repeat(300)}.pdf`, "application/pdf", 512)]);

  const reading = renderer.root.findByProps({ "data-testid": "m1-attachment-reading" });
  const name = reading.findByProps({ title: "a".repeat(M1_ATTACHMENT_NAME_MAX) });
  expect(visibleText(name)).toBe("a".repeat(M1_ATTACHMENT_NAME_MAX));
  expect(visibleText(reading)).toContain("Reading PDF");

  await act(async () => {
    release({ ok: true, text: "done" });
    await pending;
  });
});

test("the shelf's list is named for the documents it holds", async () => {
  const renderer = renderComposer({
    extractDocument: async () => ({ ok: true, text: "the body" })
  });

  expect(renderer.root.findAllByProps({ "data-testid": "m1-attachment-list" })).toHaveLength(0);

  await pickAsync(renderer, [documentFile("report.pdf")]);
  expect(
    renderer.root.findByProps({ "data-testid": "m1-attachment-list" }).props["aria-label"]
  ).toBe("Attached files");
});

test("an extractor refusal is an alert and stages nothing", async () => {
  const renderer = renderComposer({
    extractDocument: async () => ({
      ok: false,
      message: "That document is password-protected, so Cottage can't read it yet."
    })
  });

  await pickAsync(renderer, [documentFile("locked.pdf", "application/pdf", 512)]);

  expect(staged(renderer)).toHaveLength(0);
  expect(alertText(renderer)).toBe(
    "That document is password-protected, so Cottage can't read it yet."
  );
});

test("a staged document sends with the typed message", async () => {
  const sent: string[] = [];
  const renderer = renderComposer({
    value: "",
    canSend: false,
    onSubmit: (message) => {
      sent.push(message);
    },
    extractDocument: async () => ({ ok: true, text: "the body" })
  });

  await pickAsync(renderer, [documentFile("report.pdf")]);
  expect(staged(renderer)).toHaveLength(1);
  // Nothing typed, nothing to send: the document rides along with the message,
  // it is not a message by itself.
  expect(renderer.root.findByProps({ "aria-label": "Send message" }).props.disabled).toBe(true);

  act(() => {
    renderer.root.findByProps({ "data-testid": "m1-composer" }).props.onSubmit({
      preventDefault: () => {}
    });
  });
  expect(sent).toEqual([]);
});

test("the document count is checked again after a read, not only before it", async () => {
  const renderer = renderComposer({
    extractDocument: async () => ({ ok: true, text: "body" })
  });

  const four = Array.from({ length: 4 }, (_, index) =>
    documentFile(`report-${index}.pdf`, "application/pdf", 512)
  );
  await pickAsync(renderer, four);
  expect(staged(renderer)).toHaveLength(4);

  await pickAsync(renderer, [documentFile("fifth.pdf", "application/pdf", 512)]);
  expect(staged(renderer)).toHaveLength(4);
  expect(alertText(renderer)).toBe("A message can carry 4 documents. Remove one first.");
});

test("a conversation switch drops a staged document and cancels a read in flight", async () => {
  let release!: (value: M1DocumentExtraction) => void;
  const pending = new Promise<M1DocumentExtraction>((resolve) => {
    release = resolve;
  });
  const renderer = renderComposer({
    conversationId: "conversation-a",
    initialAttachments: [
      createDocumentDraft(
        documentFile("brief.pdf", "application/pdf", 512),
        capDocumentText("Already read."),
        "seed-document"
      )
    ],
    extractDocument: () => pending
  });

  expect(staged(renderer)).toHaveLength(1);

  const input = renderer.root.findByProps({ "data-testid": "m1-attachment-input" });
  await act(async () => {
    input.props.onChange({
      target: { files: [documentFile("next.pdf", "application/pdf", 512)], value: "picked" }
    });
  });
  expect(
    visibleText(renderer.root.findByProps({ "data-testid": "m1-attachment-reading" }))
  ).toContain("next.pdf");

  // The proof: the read belongs to conversation A and finishes after the
  // switch. Nothing from it may land in conversation B's draft.
  await act(async () => {
    renderer.update(<M1Composer {...composerProps({ conversationId: "conversation-b" })} />);
  });
  expect(staged(renderer)).toHaveLength(0);
  expect(renderer.root.findAllByProps({ "data-testid": "m1-attachment-reading" })).toHaveLength(0);

  await act(async () => {
    release({ ok: true, text: "late text" });
    await pending;
  });
  expect(staged(renderer)).toHaveLength(0);
  expect(renderer.root.findAllByProps({ "data-testid": "m1-attachment-error" })).toHaveLength(0);
});

/* -------------------------------------------------------------------------- */
/* Read-aloud — the composer half                                             */
/* -------------------------------------------------------------------------- */

const LOCAL_VOICE = { name: "Local voice", lang: "en-US", localService: true, default: true };

/**
 * Installs a speech synthesiser that never finishes an utterance, so a test can
 * hold read-aloud open and look at what the composer does to it. Bun has no
 * `speechSynthesis` of its own; the previous globals are restored afterwards.
 */
type FakeSpeech = { spoken: string[]; cancels: () => number };

/** Installs a speech synthesiser that never finishes an utterance. */
function installSpeech(): { speech: FakeSpeech; restore: () => void } {
  const spoken: string[] = [];
  let cancels = 0;
  const synthesis = Object.getOwnPropertyDescriptor(globalThis, "speechSynthesis");
  const utterance = Object.getOwnPropertyDescriptor(globalThis, "SpeechSynthesisUtterance");

  class FakeUtterance {
    text: string;
    lang = "";
    voice: unknown = null;
    rate = 1;
    onend: (() => void) | null = null;
    onerror: ((event: { error: string }) => void) | null = null;
    constructor(text: string) {
      this.text = text;
    }
  }

  Object.defineProperty(globalThis, "speechSynthesis", {
    configurable: true,
    value: {
      speak: (utteranceValue: FakeUtterance) => {
        spoken.push(utteranceValue.text);
      },
      cancel: () => {
        cancels += 1;
      },
      getVoices: () => [LOCAL_VOICE],
      addEventListener: () => {},
      removeEventListener: () => {}
    }
  });
  Object.defineProperty(globalThis, "SpeechSynthesisUtterance", {
    configurable: true,
    value: FakeUtterance
  });

  return {
    speech: { spoken, cancels: () => cancels },
    restore: () => {
      for (const [key, descriptor] of [
        ["speechSynthesis", synthesis],
        ["SpeechSynthesisUtterance", utterance]
      ] as const) {
        if (descriptor === undefined) delete (globalThis as Record<string, unknown>)[key];
        else Object.defineProperty(globalThis, key, descriptor);
      }
    }
  };
}

function withSpeech<T>(run: (speech: FakeSpeech) => T): T {
  const { speech, restore } = installSpeech();
  try {
    return run(speech);
  } finally {
    restore();
  }
}

async function withSpeechAsync<T>(run: (speech: FakeSpeech) => Promise<T>): Promise<T> {
  const { speech, restore } = installSpeech();
  try {
    return await run(speech);
  } finally {
    restore();
  }
}

/** Puts a reply on the speaker, the way a message-row control would. */
function startReading(): void {
  readAloud.speak({ messageId: "reply-1", text: "A reply worth hearing." });
}

function submit(renderer: ReactTestRenderer): void {
  act(() => {
    renderer.root.findByProps({ "data-testid": "m1-composer" }).props.onSubmit({
      preventDefault: () => {}
    });
  });
}

test("a send stops the reply that is being read aloud once the shell accepts", async () => {
  await withSpeechAsync(async (speech) => {
    let sends = 0;
    const renderer = renderComposer({
      value: "A new question",
      canSend: true,
      onSubmit: () => (sends += 1)
    });

    startReading();
    expect(readAloud.snapshot().state).toBe("speaking");
    const cancelsBefore = speech.cancels();

    await act(async () => {
      renderer.root.findByProps({ "data-testid": "m1-composer" }).props.onSubmit({
        preventDefault: () => {}
      });
    });

    expect(sends).toBe(1);
    expect(speech.cancels()).toBeGreaterThan(cancelsBefore);
    expect(readAloud.snapshot().state).toBe("idle");
    renderer.unmount();
  });
});

test("Enter while verifying neither sends nor stops read-aloud", () => {
  withSpeech((speech) => {
    let sends = 0;
    const renderer = renderComposer({
      value: "A question while verifying",
      canSend: true,
      verifying: true,
      trustSurface: trustSurface({ ...initialTrustState, status: "connecting" }),
      onSubmit: () => (sends += 1)
    });

    startReading();
    const cancelsBefore = speech.cancels();
    submit(renderer);

    // The send button is disabled in this state; Enter must not route around it.
    expect(sends).toBe(0);
    expect(speech.cancels()).toBe(cancelsBefore);
    expect(readAloud.snapshot().state).toBe("speaking");
    readAloud.stop();
    renderer.unmount();
  });
});

test("a queued send also stops read-aloud", () => {
  withSpeech((speech) => {
    let queued = 0;
    const renderer = renderComposer({
      value: "While you answer",
      canSend: true,
      inFlight: true,
      queue: queueControls({ canQueue: true, onQueue: () => (queued += 1) })
    });

    startReading();
    const cancelsBefore = speech.cancels();

    submit(renderer);

    expect(queued).toBe(1);
    expect(speech.cancels()).toBeGreaterThan(cancelsBefore);
    expect(readAloud.snapshot().state).toBe("idle");
    renderer.unmount();
  });
});

test("a hand-off that waits for a read leaves read-aloud playing", () => {
  withSpeech(() => {
    let sends = 0;
    const renderer = renderComposer({
      value: "Send me after the read",
      canSend: true,
      extractDocument: () => new Promise(() => {}),
      onSubmit: () => (sends += 1)
    });

    pick(renderer, [documentFile("report.pdf")]);
    startReading();
    submit(renderer);

    // Nothing was sent, so nothing should have been silenced either.
    expect(sends).toBe(0);
    expect(visibleText(renderer.root.findByProps({ "data-testid": "m1-attachment-error" }))).toBe(
      "Wait for Cottage to finish reading report.pdf before sending."
    );
    expect(readAloud.snapshot().state).toBe("speaking");
    readAloud.stop();
    renderer.unmount();
  });
});

test("a refused hand-off leaves read-aloud playing", async () => {
  await withSpeechAsync(async () => {
    const renderer = renderComposer({
      value: "Send me",
      canSend: true,
      initialAttachments: [
        createDocumentDraft(documentFile("report.pdf"), capDocumentText("body"), "seed")
      ],
      onSubmit: async () => false
    });

    startReading();
    expect(readAloud.snapshot().state).toBe("speaking");

    await act(async () => {
      renderer.root.findByProps({ "data-testid": "m1-composer" }).props.onSubmit({
        preventDefault: () => {}
      });
    });

    // The shell refused the message, so the reading it was listening to is
    // still going. Only an accepted hand-off silences the speaker.
    expect(readAloud.snapshot().state).toBe("speaking");
    expect(staged(renderer)).toHaveLength(1);
    readAloud.stop();
    renderer.unmount();
  });
});

test("Enter during a stream with nowhere to queue does not stop read-aloud", () => {
  withSpeech((speech) => {
    const renderer = renderComposer({
      value: "Typed while the reply arrives",
      canSend: true,
      inFlight: true,
      queue: queueControls({ canQueue: false })
    });

    startReading();
    const cancelsBefore = speech.cancels();

    submit(renderer);

    // The hand-off does nothing here, so it must leave the speaker alone too.
    expect(speech.cancels()).toBe(cancelsBefore);
    expect(readAloud.snapshot().state).toBe("speaking");
    readAloud.stop();
    renderer.unmount();
  });
});

test("switching conversation stops read-aloud", () => {
  withSpeech(() => {
    const renderer = renderComposer({ conversationId: "conversation-a" });

    startReading();
    expect(readAloud.snapshot().state).toBe("speaking");

    act(() => {
      renderer.update(<M1Composer {...composerProps({ conversationId: "conversation-b" })} />);
    });

    expect(readAloud.snapshot().state).toBe("idle");
    renderer.unmount();
  });
});

test("unmounting the composer stops read-aloud", () => {
  withSpeech(() => {
    const renderer = renderComposer();

    startReading();
    expect(readAloud.snapshot().state).toBe("speaking");

    act(() => {
      renderer.unmount();
    });

    expect(readAloud.snapshot().state).toBe("idle");
  });
});

test("the model control shares the toolbar and opens a real choice", async () => {
  const selected: string[] = [];
  const models = [
    {
      id: "gpt-oss-120b",
      name: "GPT-OSS 120B",
      shortName: "GPT-OSS",
      description: null,
      contextWindow: 131_072,
      experimental: false,
      reasoning: null
    },
    {
      id: "deepseek-v4-1-flash",
      name: "DeepSeek V4.1 Flash",
      shortName: "DeepSeek",
      description: null,
      contextWindow: 1_048_576,
      experimental: false,
      reasoning: null
    }
  ] as const;

  const renderer = renderComposer({
    models,
    model: "gpt-oss-120b",
    onSelectModel: async (modelId) => {
      selected.push(modelId);
    }
  });

  const sheet = renderer.root.findByProps({ "data-testid": "m1-composer-sheet" });
  const trigger = sheet.findByProps({ "data-testid": "m1-model-picker-trigger" });
  expect(trigger.props["aria-label"]).toBe("Model: GPT-OSS 120B. Change model.");
  expect(trigger.props["aria-haspopup"]).toBe("listbox");
  // The model choice starts the row; the send control remains the last button.
  expect(sheet.findAllByProps({ "data-testid": "m1-model-picker" })).toHaveLength(1);

  await act(async () => {
    trigger.props.onClick();
  });

  expect(renderer.root.findAllByProps({ "data-testid": "m1-model-list" })).toHaveLength(1);
  expect(renderer.root.findAllByProps({ "data-testid": "m1-model-option" })).toHaveLength(2);

  const next = renderer.root.findAllByProps({ "data-testid": "m1-model-option" })[1]!;
  await act(async () => {
    next.props.onClick();
  });
  expect(selected).toEqual(["deepseek-v4-1-flash"]);
});

test("the model control is disabled while verification runs", () => {
  const renderer = renderComposer({ verifying: true });

  expect(
    renderer.root.findByProps({ "data-testid": "m1-model-picker-trigger" }).props.disabled
  ).toBe(true);
});

test("the model control waits for a reply instead of relabelling it", () => {
  const renderer = renderComposer({ inFlight: true });

  const trigger = renderer.root.findByProps({ "data-testid": "m1-model-picker-trigger" });
  expect(trigger.props.disabled).toBe(true);
  expect(trigger.props.title).toBe("Model selection is available after this reply finishes.");
});

test("the thinking control is absent when the model publishes no reasoning", () => {
  const models = [
    {
      id: "gpt-oss-120b",
      name: "GPT-OSS 120B",
      shortName: "GPT-OSS",
      description: null,
      contextWindow: 131_072,
      experimental: false,
      reasoning: null
    }
  ] as const;

  const renderer = renderComposer({ models, model: "gpt-oss-120b" });

  expect(renderer.root.findAllByProps({ "data-testid": "m1-thinking-picker" })).toHaveLength(0);
});

test("the shipped fallback model offers thinking before the catalog arrives", () => {
  const renderer = renderComposer({ models: M1_FALLBACK_MODELS, model: "gpt-oss-120b" });

  const trigger = renderer.root.findByProps({ "data-testid": "m1-thinking-picker-trigger" });
  expect(trigger.props["aria-label"]).toBe("Thinking: Auto. Change thinking level.");
});

test("the thinking control offers the selected model's levels and saves the choice", async () => {
  const selected: string[] = [];
  const models = [
    {
      id: "gpt-oss-120b",
      name: "GPT-OSS 120B",
      shortName: "GPT-OSS",
      description: null,
      contextWindow: 131_072,
      experimental: false,
      reasoning: {
        mandatory: false,
        defaultEnabled: false,
        supportedEfforts: ["high", "medium", "low"] as const,
        defaultEffort: "medium" as const
      }
    }
  ];

  const renderer = renderComposer({
    models,
    model: "gpt-oss-120b",
    thinking: "medium",
    onSelectThinking: (choice) => selected.push(choice)
  });

  const trigger = renderer.root.findByProps({ "data-testid": "m1-thinking-picker-trigger" });
  expect(trigger.props["aria-label"]).toBe("Thinking: Medium. Change thinking level.");

  await act(async () => {
    trigger.props.onClick();
  });

  const rows = renderer.root.findAllByProps({ "data-testid": "m1-thinking-option" });
  expect(rows.map((row) => visibleText(row))).toEqual(["Auto", "Off", "High", "Medium", "Low"]);

  await act(async () => {
    rows[4]!.props.onClick();
  });
  expect(selected).toEqual(["low"]);
});

test("below 400px the model list carries the thinking level on the agent phone", () => {
  const phone = renderComposer({
    agentAvailable: true,
    onSelectThinking: () => {},
    defaultModelPickerOpen: true
  });

  // The row keeps the model and the agent's actions; the level moves into the
  // sheet the model control already opens, so the model's name is never the
  // choice that yields.
  expect(phone.root.findByProps({ "data-testid": "m1-thinking-slot" }).props.className).toContain(
    "[@media(max-width:399px)]:hidden"
  );
  expect(phone.root.findAllByProps({ "data-testid": "m1-model-thinking" })).toHaveLength(1);

  // Off the agent phone the row has room for both triggers, so nothing folds.
  const browser = renderComposer({ onSelectThinking: () => {} });
  expect(
    browser.root.findByProps({ "data-testid": "m1-thinking-slot" }).props.className
  ).not.toContain("max-width:399px");
  expect(browser.root.findAllByProps({ "data-testid": "m1-model-thinking" })).toHaveLength(0);
});

test("a phone that cannot save a level keeps its thinking trigger", () => {
  const renderer = renderComposer({ agentAvailable: true });

  // Folding the level away without a place to put it would hide a setting.
  expect(
    renderer.root.findByProps({ "data-testid": "m1-thinking-slot" }).props.className
  ).not.toContain("max-width:399px");
});

test("the thinking control waits like the model control does", () => {
  const models = [
    {
      id: "gpt-oss-120b",
      name: "GPT-OSS 120B",
      shortName: "GPT-OSS",
      description: null,
      contextWindow: 131_072,
      experimental: false,
      reasoning: {
        mandatory: false,
        defaultEnabled: false,
        supportedEfforts: ["high", "low"] as const,
        defaultEffort: null
      }
    }
  ];
  const renderer = renderComposer({ models, model: "gpt-oss-120b", inFlight: true });

  const trigger = renderer.root.findByProps({ "data-testid": "m1-thinking-picker-trigger" });
  expect(trigger.props.disabled).toBe(true);
  expect(trigger.props.title).toBe("Thinking level is available after this reply finishes.");
});

/* -------------------------------------------------------------------------- */
/* Dictation — the composer half                                              */
/* -------------------------------------------------------------------------- */

interface FakeField {
  value: string;
  selectionStart: number;
  selectionEnd: number;
  style: Record<string, string>;
  /** Every `setSelectionRange` the composer asked for, in order. */
  selections: Array<readonly [number, number]>;
  focusCalls: number;
  focus: () => void;
  setSelectionRange: (start: number, end: number) => void;
}

/**
 * The slice of a real `<textarea>` the composer touches. `react-test-renderer`
 * has no DOM, so the value and the caret are whatever this object reports; the
 * composer reads them exactly as it reads the element's.
 */
function fakeField(value = "", caret = value.length): FakeField {
  const field: FakeField = {
    value,
    selectionStart: caret,
    selectionEnd: caret,
    style: {},
    selections: [],
    focusCalls: 0,
    focus: () => {
      field.focusCalls += 1;
    },
    setSelectionRange: (start, end) => {
      field.selections.push([start, end]);
    }
  };
  return field;
}

/** A dictation shell whose transcript is a promise the test settles by hand. */
function fakeDictationShell(options: { status?: DictationStatus } = {}) {
  const calls: string[] = [];
  let releaseStop: ((transcript: DictationTranscript) => void) | null = null;

  const port: DictationPort = {
    status: async () => {
      calls.push("status");
      return options.status ?? { available: true };
    },
    start: async () => {
      calls.push("start");
    },
    stop: () => {
      calls.push("stop");
      return new Promise<DictationTranscript>((resolve) => {
        releaseStop = resolve;
      });
    },
    cancel: async () => {
      calls.push("cancel");
    }
  };

  return {
    port,
    calls,
    /** Answers the recording that is being stopped, so the transcript lands. */
    answer(text: string) {
      releaseStop?.({ text, capped: false });
    }
  };
}

/** Lets every microtask an engine operation started run, inside `act`. */
async function settleDictation(): Promise<void> {
  for (let tick = 0; tick < 10; tick += 1) await Promise.resolve();
}

/**
 * A streaming dictation shell: the test sends committed text as the shell would
 * and settles the final transcript by hand. `stopFails` makes the tail reject,
 * the way a decode failure does after the microphone is already closed.
 */
function fakeStreamingDictationShell(
  options: { status?: DictationStatus; stopFails?: unknown } = {}
) {
  const calls: string[] = [];
  let listener: ((event: DictationStreamEvent) => void) | null = null;
  let releaseStop: ((text: string) => void) | null = null;

  const port: DictationPort = {
    status: async () => options.status ?? { available: true },
    start: async () => {
      calls.push("start");
    },
    stop: async () => ({ text: "", capped: false }),
    cancel: async () => {
      calls.push("cancel");
    },
    startStream: async () => {
      calls.push("startStream");
    },
    stopStream: () => {
      calls.push("stopStream");
      if (options.stopFails !== undefined) return Promise.reject(options.stopFails);
      return new Promise<string>((resolve) => {
        releaseStop = resolve;
      });
    },
    cancelStream: async () => {
      calls.push("cancelStream");
    },
    onTranscript: (next) => {
      listener = next;
      calls.push("subscribe");
      return () => {
        calls.push("unsubscribe");
        listener = null;
      };
    }
  };

  return {
    port,
    calls,
    /** Sends one committed/tentative event, as the shell does while listening. */
    event(event: DictationStreamEvent) {
      listener?.(event);
    },
    /** Settles the session's tail. */
    answer(text: string) {
      releaseStop?.(text);
    }
  };
}

function dictateControl(renderer: ReactTestRenderer): ReactTestInstance {
  return renderer.root.findByProps({ "aria-label": "Dictate" });
}

/** Presses the mic and waits for the press to be handled. */
async function pressDictate(renderer: ReactTestRenderer): Promise<void> {
  await act(async () => {
    dictateControl(renderer).props.onClick();
    await settleDictation();
  });
}

function renderDictationComposer(options: {
  engine: DictationEngine;
  field: FakeField;
  value?: string;
  canSend?: boolean;
  conversationId?: string;
  onChange?: (value: string) => void;
  onSubmit?: ComposerProps["onSubmit"];
}): ReactTestRenderer {
  return create(
    <M1Composer
      {...composerProps({
        value: options.value ?? "",
        canSend: options.canSend ?? false,
        conversationId: options.conversationId,
        onChange: options.onChange ?? (() => {}),
        onSubmit: options.onSubmit ?? (() => {}),
        dictationEngine: options.engine
      })}
    />,
    { createNodeMock: (element) => (element.type === "textarea" ? options.field : null) }
  );
}

describe("dictation in the composer", () => {
  test("a transcript that lands after unmount is dropped", async () => {
    const shell = fakeDictationShell();
    const engine = createDictation(() => shell.port);
    const field = fakeField("a draft");
    const changes: string[] = [];
    let renderer!: ReactTestRenderer;

    await act(async () => {
      renderer = renderDictationComposer({
        engine,
        field,
        value: "a draft",
        onChange: (value) => changes.push(value)
      });
      await settleDictation();
    });

    await pressDictate(renderer);
    expect(engine.snapshot().phase).toBe("recording");

    await pressDictate(renderer);
    expect(shell.calls).toContain("stop");

    act(() => renderer.unmount());
    await act(async () => {
      shell.answer("words for a closed draft");
      await settleDictation();
    });

    // The composer cancelled on unmount, so the late words went nowhere: no
    // draft was rewritten and the caret never moved.
    expect(changes).toEqual([]);
    expect(field.selections).toEqual([]);
    expect(shell.calls).toContain("cancel");
  });

  test("a transcript that lands after a conversation switch is dropped", async () => {
    const shell = fakeDictationShell();
    const engine = createDictation(() => shell.port);
    const field = fakeField("a draft");
    const changes: string[] = [];
    let renderer!: ReactTestRenderer;

    await act(async () => {
      renderer = renderDictationComposer({
        engine,
        field,
        value: "a draft",
        conversationId: "conversation-a",
        onChange: (value) => changes.push(value)
      });
      await settleDictation();
    });

    await pressDictate(renderer);
    await pressDictate(renderer);
    expect(shell.calls).toContain("stop");

    // The reader moves on while the recogniser is still finishing.
    await act(async () => {
      renderer.update(
        <M1Composer
          {...composerProps({
            value: "a draft",
            conversationId: "conversation-b",
            dictationEngine: engine,
            onChange: (value) => changes.push(value)
          })}
        />
      );
      await settleDictation();
    });

    await act(async () => {
      shell.answer("words for conversation a");
      await settleDictation();
    });

    // The words belonged to a draft the reader left; conversation b's field is
    // untouched and the caret stays where it was.
    expect(changes).toEqual([]);
    expect(field.selections).toEqual([]);
    expect(shell.calls).toContain("cancel");
    renderer.unmount();
  });

  test("a transcript that lands after a cancel is dropped", async () => {
    const shell = fakeDictationShell();
    const engine = createDictation(() => shell.port);
    const field = fakeField("a draft");
    const changes: string[] = [];
    const sent: string[] = [];
    let renderer!: ReactTestRenderer;

    await act(async () => {
      renderer = renderDictationComposer({
        engine,
        field,
        value: "a draft",
        canSend: true,
        onChange: (value) => changes.push(value),
        onSubmit: (message) => sent.push(message)
      });
      await settleDictation();
    });

    await pressDictate(renderer);
    await pressDictate(renderer);
    expect(shell.calls).toContain("stop");

    await act(async () => {
      renderer.root.findByProps({ "data-testid": "m1-composer" }).props.onSubmit({
        preventDefault: () => {}
      });
      await settleDictation();
    });
    // A half-settled transcript is not a message.
    expect(sent).toEqual([]);

    await act(async () => {
      renderer.root.findByProps({ "aria-label": "Cancel dictation" }).props.onClick();
      await settleDictation();
    });
    await act(async () => {
      shell.answer("words appended after the cancel");
      await settleDictation();
    });

    // The cancel dropped the in-flight result, so nothing is appended to a
    // draft the next message will start from.
    expect(changes).toEqual([]);
    // The cancel returns focus to the point it took the words from; it must not
    // also place the late transcript's caret.
    expect(field.selections).toHaveLength(1);
    expect(sent).toEqual([]);
    renderer.unmount();
  });

  test("a transcript goes in at the caret and leaves the caret after it", async () => {
    const shell = fakeDictationShell();
    const engine = createDictation(() => shell.port);
    const field = fakeField("hello world", 5);
    let next = "hello world";
    let renderer!: ReactTestRenderer;

    await act(async () => {
      renderer = renderDictationComposer({
        engine,
        field,
        value: "hello world",
        onChange: (value) => (next = value)
      });
      await settleDictation();
    });

    await pressDictate(renderer);
    await pressDictate(renderer);
    await act(async () => {
      shell.answer(" there");
      await settleDictation();
    });

    const expected = insertDictationText("hello world", 5, 5, " there");
    // Mid-text, not appended: the words land where the caret was.
    expect(expected.value).toBe("hello there world");
    expect(next).toBe(expected.value);
    // The parent has not rendered the new value yet, so the caret has not been
    // placed; a caret request now would fire at some later edit's offset.
    expect(field.selections).toEqual([]);

    await act(async () => {
      renderer.update(
        <M1Composer
          {...composerProps({
            value: next,
            dictationEngine: engine,
            onChange: (value) => (next = value)
          })}
        />
      );
    });

    // The controlled value round-trips, and the caret follows it to immediately
    // after the inserted words rather than to the end of the draft.
    expect(field.selections).toEqual([[expected.caret, expected.caret]]);
    expect(expected.caret).toBe(11);
    expect(field.focusCalls).toBeGreaterThan(0);
    renderer.unmount();
  });

  test("a mic that cannot dictate says why and never opens the microphone", async () => {
    const shell = fakeDictationShell({ status: { available: false, code: "model-invalid" } });
    const engine = createDictation(() => shell.port);
    const field = fakeField();
    let renderer!: ReactTestRenderer;

    await act(async () => {
      renderer = renderDictationComposer({ engine, field });
      await settleDictation();
    });

    const mic = dictateControl(renderer);
    expect(mic.props["aria-disabled"]).toBe(true);
    expect(mic.props.title).toBe("On-device dictation is unavailable on this device.");

    await pressDictate(renderer);

    // The control stays pressable so it can explain itself; the explanation is
    // the sentence the reader hears, and the shell is never asked to record.
    expect(shell.calls).not.toContain("start");
    expect(renderer.root.findByProps({ "data-testid": "m1-dictation-status" }).children[0]).toBe(
      "Cottage couldn't load its dictation model. Reinstalling the app should fix it."
    );
    renderer.unmount();
  });

  test("committed words land at the caret while the session runs", async () => {
    const shell = fakeStreamingDictationShell();
    const engine = createDictation(() => shell.port);
    const field = fakeField("a draft", 0);
    let next = "a draft";
    const sent: string[] = [];
    let renderer!: ReactTestRenderer;

    await act(async () => {
      renderer = renderDictationComposer({
        engine,
        field,
        value: next,
        canSend: true,
        onChange: (value) => {
          next = value;
          field.value = value;
        },
        onSubmit: (message) => sent.push(message)
      });
      await settleDictation();
    });

    await pressDictate(renderer);
    expect(shell.calls).toEqual(["subscribe", "startStream"]);

    await act(async () => {
      shell.event({ committed: "remind me", tentative: "to call", phase: "listening" });
      await settleDictation();
    });
    // Words appear where the caret was, not at the end of the draft.
    expect(next).toBe("remind mea draft");

    await act(async () => {
      shell.event({ committed: "remind me to call Sam", tentative: "", phase: "listening" });
      await settleDictation();
    });
    // The next commit extends the same span instead of starting a new one.
    expect(next).toBe("remind me to call Sama draft");
    // A transcript is a draft: nothing left the composer.
    expect(sent).toEqual([]);
    renderer.unmount();
  });

  test("the final transcript replaces the words that streamed in", async () => {
    const shell = fakeStreamingDictationShell();
    const engine = createDictation(() => shell.port);
    const field = fakeField("", 0);
    let next = "";
    let renderer!: ReactTestRenderer;

    await act(async () => {
      renderer = renderDictationComposer({
        engine,
        field,
        value: next,
        onChange: (value) => {
          next = value;
          field.value = value;
        }
      });
      await settleDictation();
    });

    await pressDictate(renderer);
    await act(async () => {
      shell.event({ committed: "remind me to", tentative: "call Sam", phase: "listening" });
      await settleDictation();
    });
    expect(next).toBe("remind me to");

    await pressDictate(renderer);
    await act(async () => {
      shell.answer("Remind me to call Sam.");
      await settleDictation();
    });

    // Settled punctuation and casing replace the partial span; the words are not
    // inserted twice.
    expect(next).toBe("Remind me to call Sam.");
    expect(shell.calls).toContain("unsubscribe");
    expect(renderer.root.findByProps({ "data-testid": "m1-dictation-status" }).children[0]).toBe(
      "Added your words to the message."
    );
    renderer.unmount();
  });

  test("the first commit replaces the selection without taking focus", async () => {
    const shell = fakeStreamingDictationShell();
    const engine = createDictation(() => shell.port);
    const field = fakeField("hello world", 6);
    field.selectionStart = 6;
    field.selectionEnd = 11;
    let next = "hello world";
    let renderer!: ReactTestRenderer;

    await act(async () => {
      renderer = renderDictationComposer({
        engine,
        field,
        value: next,
        onChange: (value) => {
          next = value;
          field.value = value;
        }
      });
      await settleDictation();
    });

    await pressDictate(renderer);
    await act(async () => {
      shell.event({ committed: "Sam", tentative: "", phase: "listening" });
      await settleDictation();
    });

    // The selected word is replaced, the same as a typed insertion would.
    expect(next).toBe("hello Sam");

    await act(async () => {
      renderer.update(
        <M1Composer
          {...composerProps({
            value: next,
            dictationEngine: engine,
            onChange: (value) => {
              next = value;
              field.value = value;
            }
          })}
        />
      );
      await settleDictation();
    });

    // The field never had focus, so the draft changed and nothing pulled the
    // reader's caret or focus into the dictated words.
    expect(field.selections).toEqual([]);
    expect(field.focusCalls).toBe(0);
    renderer.unmount();
  });

  test("a focused field gets the caret after a streamed commit", async () => {
    const shell = fakeStreamingDictationShell();
    const engine = createDictation(() => shell.port);
    const field = fakeField("hello world", 6);
    field.selectionStart = 6;
    field.selectionEnd = 11;
    let next = "hello world";
    let renderer!: ReactTestRenderer;

    await act(async () => {
      renderer = renderDictationComposer({
        engine,
        field,
        value: next,
        onChange: (value) => {
          next = value;
          field.value = value;
        }
      });
      await settleDictation();
    });

    await act(async () => {
      renderer.root.findByType("textarea").props.onFocus();
    });

    await pressDictate(renderer);
    await act(async () => {
      shell.event({ committed: "Sam", tentative: "", phase: "listening" });
      await settleDictation();
    });
    expect(next).toBe("hello Sam");

    await act(async () => {
      renderer.update(
        <M1Composer
          {...composerProps({
            value: next,
            dictationEngine: engine,
            onChange: (value) => {
              next = value;
              field.value = value;
            }
          })}
        />
      );
      await settleDictation();
    });

    // Focused dictation keeps the caret right after the words that arrived.
    expect(field.selections).toEqual([[9, 9]]);
    expect(field.focusCalls).toBeGreaterThan(0);
    renderer.unmount();
  });

  test("a session the shell ends on its own leaves the mic reading Dictate", async () => {
    const shell = fakeStreamingDictationShell({ stopFails: { code: "decode-failed" } });
    const engine = createDictation(() => shell.port);
    const field = fakeField();
    let renderer!: ReactTestRenderer;

    await act(async () => {
      renderer = renderDictationComposer({ engine, field });
      await settleDictation();
    });

    await pressDictate(renderer);
    expect(dictateControl(renderer).props["aria-pressed"]).toBe(true);

    // A decode failure closes the microphone and the shell emits the terminal
    // phase. The control must stop saying "Stop dictating", or the next press
    // would be the only way to find out the session is gone.
    await act(async () => {
      shell.event({ committed: "one", tentative: "", phase: "final" });
      await settleDictation();
    });

    expect(dictateControl(renderer).props["aria-pressed"]).toBe(false);
    expect(dictateControl(renderer).props.title).toBe("Dictate a message");
    expect(renderer.root.findByProps({ "data-testid": "m1-dictation-status" }).children[0]).toBe(
      "Cottage couldn't turn that into text."
    );
    renderer.unmount();
  });

  test("the live region speaks once on start and once on stop", async () => {
    const shell = fakeStreamingDictationShell();
    const engine = createDictation(() => shell.port);
    const field = fakeField();
    let renderer!: ReactTestRenderer;

    await act(async () => {
      renderer = renderDictationComposer({ engine, field });
      await settleDictation();
    });

    await pressDictate(renderer);
    const listening = renderer.root.findByProps({ "data-testid": "m1-dictation-status" });
    expect(listening.children[0]).toBe("Listening.");
    expect((listening.children.join("").match(/Listening\./g) ?? []).length).toBe(1);

    // Committed words are text in the field, never an announcement: the live
    // region must not read the transcript back while the reader is speaking.
    await act(async () => {
      shell.event({ committed: "one two", tentative: "three", phase: "listening" });
      await settleDictation();
    });
    expect(renderer.root.findByProps({ "data-testid": "m1-dictation-status" }).children[0]).toBe(
      "Listening."
    );

    await pressDictate(renderer);
    await act(async () => {
      shell.answer("one two three");
      await settleDictation();
    });
    const settled = renderer.root.findByProps({ "data-testid": "m1-dictation-status" });
    expect(settled.children[0]).toBe("Added your words to the message.");
    expect(
      (settled.children.join("").match(/Added your words to the message\./g) ?? []).length
    ).toBe(1);
    renderer.unmount();
  });

  test("the card replaces the field while listening", async () => {
    const shell = fakeStreamingDictationShell();
    const engine = createDictation(() => shell.port);
    const field = fakeField("a draft", 0);
    let renderer!: ReactTestRenderer;

    await act(async () => {
      renderer = renderDictationComposer({ engine, field, value: "a draft", canSend: true });
      await settleDictation();
    });
    await pressDictate(renderer);

    expect(renderer.root.findByProps({ "data-testid": "m1-dictation-card" })).toBeDefined();
    const textarea = renderer.root.findByType("textarea");
    expect(textarea.props.readOnly).toBe(true);
    expect(textarea.props.tabIndex).toBe(-1);
    expect(textarea.props["aria-hidden"]).toBe(true);
    expect(textarea.props.className).toContain("m1-sr-only");
    expect(renderer.root.findByProps({ "aria-label": "Send message" }).props.disabled).toBe(true);
    expect(renderer.root.findAllByProps({ "aria-label": "Attach document or photo" })).toHaveLength(
      0
    );
    expect(renderer.root.findAllByProps({ "data-testid": "m1-thinking-slot" })).toHaveLength(0);
    expect(renderer.root.findByProps({ "data-testid": "m1-dictation-wave" })).toBeDefined();
    renderer.unmount();
  });

  test("the card keeps text after the insertion point", async () => {
    const shell = fakeStreamingDictationShell();
    const engine = createDictation(() => shell.port);
    const field = fakeField("hello world", 6);
    function Harness() {
      const [value, setValue] = useState("hello world");
      return (
        <M1Composer
          {...composerProps({
            value,
            canSend: true,
            onChange: (next) => {
              field.value = next;
              setValue(next);
            },
            onSubmit: () => {},
            dictationEngine: engine
          })}
        />
      );
    }
    let renderer!: ReactTestRenderer;

    await act(async () => {
      renderer = create(<Harness />, {
        createNodeMock: (element) => (element.type === "textarea" ? field : null)
      });
      await settleDictation();
    });
    await pressDictate(renderer);
    await act(async () => {
      shell.event({ committed: "there ", tentative: "", phase: "listening" });
      await settleDictation();
    });

    const join = (instance: ReactTestInstance): string =>
      instance.children.map((child) => (typeof child === "string" ? child : join(child))).join("");
    const transcript = renderer.root.findByProps({ "data-testid": "m1-dictation-transcript" });
    expect(join(transcript)).toContain("hello there world");

    renderer.unmount();
  });

  test("the card shows committed words and the tentative tail", async () => {
    const shell = fakeStreamingDictationShell();
    const engine = createDictation(() => shell.port);
    const field = fakeField("a draft", 0);
    let next = "a draft";
    let renderer!: ReactTestRenderer;

    await act(async () => {
      renderer = renderDictationComposer({
        engine,
        field,
        value: next,
        onChange: (value) => {
          next = value;
          field.value = value;
        }
      });
      await settleDictation();
    });
    await pressDictate(renderer);
    await act(async () => {
      shell.event({ committed: "move the meeting", tentative: "to Thursday", phase: "listening" });
      await settleDictation();
    });

    expect(
      visibleText(renderer.root.findByProps({ "data-testid": "m1-dictation-committed" }))
    ).toContain("move the meeting");
    expect(
      visibleText(renderer.root.findByProps({ "data-testid": "m1-dictation-tentative" }))
    ).toContain("to Thursday");
    renderer.unmount();
  });

  test("phone revisions are shown, never appended, and land once on stop", async () => {
    const shell = fakeStreamingDictationShell();
    const engine = createDictation(() => shell.port);
    const field = fakeField("a draft", 0);
    let next = "a draft";
    let renderer!: ReactTestRenderer;

    await act(async () => {
      renderer = renderDictationComposer({
        engine,
        field,
        value: next,
        onChange: (value) => {
          next = value;
          field.value = value;
        }
      });
      await settleDictation();
    });
    await pressDictate(renderer);

    await act(async () => {
      shell.event({ committed: "call Sam", tentative: "tomorrow", phase: "transcribing" });
      await settleDictation();
    });
    expect(next).toBe("a draft");
    await act(async () => {
      shell.event({ committed: "call Sam tomorrow", tentative: "", phase: "transcribing" });
      await settleDictation();
    });
    expect(next).toBe("a draft");

    await pressDictate(renderer);
    await act(async () => {
      shell.answer("Call Sam tomorrow.");
      await settleDictation();
    });
    expect(next).toBe("Call Sam tomorrow.a draft");
    expect(renderer.root.findAllByProps({ "data-testid": "m1-dictation-card" })).toHaveLength(0);
    expect(renderer.root.findByType("textarea").props.readOnly).toBeUndefined();
    renderer.unmount();
  });

  test("cancel removes only the words this session added", async () => {
    const shell = fakeStreamingDictationShell();
    const engine = createDictation(() => shell.port);
    const field = fakeField("typed ", 6);
    let next = "typed ";
    let renderer!: ReactTestRenderer;

    await act(async () => {
      renderer = renderDictationComposer({
        engine,
        field,
        value: next,
        onChange: (value) => {
          next = value;
          field.value = value;
        }
      });
      await settleDictation();
    });
    await pressDictate(renderer);
    await act(async () => {
      shell.event({ committed: "words", tentative: "", phase: "listening" });
      await settleDictation();
    });
    expect(next).toBe("typed words");

    await act(async () => {
      renderer.root.findByProps({ "aria-label": "Cancel dictation" }).props.onClick();
      await settleDictation();
    });
    expect(next).toBe("typed ");
    expect(shell.calls).toContain("cancelStream");
    expect(renderer.root.findAllByProps({ "data-testid": "m1-dictation-card" })).toHaveLength(0);
    expect(renderer.root.findByType("textarea").props.readOnly).toBeUndefined();
    expect(field.selections).toContainEqual([6, 6]);
    renderer.unmount();
  });

  test("cancel while the tail settles drops the late final", async () => {
    const shell = fakeStreamingDictationShell();
    const engine = createDictation(() => shell.port);
    const field = fakeField("", 0);
    let next = "";
    let renderer!: ReactTestRenderer;

    await act(async () => {
      renderer = renderDictationComposer({
        engine,
        field,
        value: next,
        canSend: true,
        onChange: (value) => {
          next = value;
          field.value = value;
        }
      });
      await settleDictation();
    });
    await pressDictate(renderer);
    await act(async () => {
      shell.event({ committed: "words", tentative: "", phase: "listening" });
      await settleDictation();
    });
    expect(next).toBe("words");

    await pressDictate(renderer);
    expect(renderer.root.findByProps({ "data-testid": "m1-dictation-card" })).toBeDefined();
    expect(renderer.root.findByProps({ "aria-label": "Send message" }).props.disabled).toBe(true);

    await act(async () => {
      renderer.root.findByProps({ "aria-label": "Cancel dictation" }).props.onClick();
      await settleDictation();
    });
    expect(next).toBe("");

    await act(async () => {
      shell.answer("Words.");
      await settleDictation();
    });
    expect(next).toBe("");
    renderer.unmount();
  });

  test("a send while the card is open is refused", async () => {
    const shell = fakeStreamingDictationShell();
    const engine = createDictation(() => shell.port);
    const field = fakeField("a draft", 0);
    const sent: string[] = [];
    let renderer!: ReactTestRenderer;

    await act(async () => {
      renderer = renderDictationComposer({
        engine,
        field,
        value: "a draft",
        canSend: true,
        onSubmit: (message) => sent.push(message)
      });
      await settleDictation();
    });
    await pressDictate(renderer);

    await act(async () => {
      renderer.root.findByProps({ "data-testid": "m1-composer" }).props.onSubmit({
        preventDefault: () => {}
      });
      await settleDictation();
    });
    expect(sent).toEqual([]);

    await act(async () => {
      renderer.root.findByProps({ "aria-label": "Cancel dictation" }).props.onClick();
      await settleDictation();
    });
    await act(async () => {
      renderer.root.findByProps({ "data-testid": "m1-composer" }).props.onSubmit({
        preventDefault: () => {}
      });
      await settleDictation();
    });
    expect(sent).toEqual(["a draft"]);
    renderer.unmount();
  });
});

/* -------------------------------------------------------------------------- */
/* The document chip's detail line on a phone                                 */
/* -------------------------------------------------------------------------- */

function draftWithCounts(
  characters: number,
  extractedCharacters: number
): Parameters<typeof M1Composer>[0]["initialAttachments"] {
  return [
    {
      kind: "document",
      id: "doc-1",
      name: "board-pack.pdf",
      type: "application/pdf",
      text: "x".repeat(characters),
      characters,
      extractedCharacters
    }
  ];
}

test("the phone chip names the counts it kept, rounded down", () => {
  const truncated = renderComposer({ initialAttachments: draftWithCounts(100_000, 136_000) });
  const text = visibleText(staged(truncated)[0]!);

  // The compact form is what a 320px chip can hold; the exact string stays in
  // the title and on `sm` and up, so both live in the markup.
  expect(text).toContain("PDF · 100k");
  expect(text).toContain("of 136k chars");
  expect(text).toContain("PDF · 100,000 of 136,000 characters");

  // 1,500 kept characters must not read as `2k`: the chip is the only place a
  // reader learns the text was capped.
  const short = renderComposer({ initialAttachments: draftWithCounts(1_500, 1_500) });
  const shortText = visibleText(staged(short)[0]!);
  expect(shortText).toContain("PDF · 1k");
  expect(shortText).not.toContain("2k");
});

describe("voice mode's entry control", () => {
  function voiceControl(renderer: ReactTestRenderer): ReactTestInstance | undefined {
    return renderer.root
      .findAllByType("button")
      .find((node) => node.props["aria-label"] === "Voice mode");
  }

  test("a build without the capability draws no control at all", () => {
    const renderer = renderComposer();
    expect(voiceControl(renderer)).toBeUndefined();
    renderer.unmount();
  });

  test("the control names the mode once and carries its state in aria-pressed", () => {
    const off = renderComposer({ voiceChat: true, voiceActive: false });
    const idle = voiceControl(off);
    expect(idle).toBeDefined();
    expect(idle?.props["aria-pressed"]).toBe(false);
    off.unmount();

    const on = renderComposer({ voiceChat: true, voiceActive: true });
    const pressed = voiceControl(on);
    expect(pressed).toBeDefined();
    // The name is the same in both states; only `aria-pressed` changes.
    expect(pressed?.props["aria-label"]).toBe("Voice mode");
    expect(pressed?.props["aria-pressed"]).toBe(true);
    on.unmount();
  });

  test("a press starts or ends the mode", () => {
    const presses: boolean[] = [];
    const renderer = renderComposer({
      voiceChat: true,
      voiceActive: false,
      onToggleVoice: () => presses.push(true)
    });
    voiceControl(renderer)?.props.onClick();
    expect(presses).toEqual([true]);
    renderer.unmount();
  });

  test("the control is the shared icon button, whose 44px target ui:hit measures", () => {
    const renderer = renderComposer({ voiceChat: true });
    const control = voiceControl(renderer);
    // The hit area belongs to `M1IconButton`, not to this control: assert the
    // control really renders through it, and leave the pixel geometry to
    // `ui:hit`, the only check that measures the rendered target.
    expect(
      renderer.root
        .findAllByType(M1IconButton)
        .some((node) => node.props["aria-label"] === "Voice mode")
    ).toBe(true);
    expect(control?.props.className).toContain("after:h-11");
    expect(control?.props.className).toContain("after:w-11");
    renderer.unmount();
  });

  test("a locked voice control is disabled with the Pro hint and never starts", () => {
    const presses: boolean[] = [];
    const renderer = renderComposer({
      voiceChat: true,
      voiceActive: false,
      voiceLocked: true,
      voiceLockedHint: "Voice comes with Pro",
      onToggleVoice: () => presses.push(true)
    });
    const control = voiceControl(renderer);
    expect(control?.props.disabled).toBe(true);
    expect(control?.props.title).toBe("Voice comes with Pro");
    expect(control?.props["data-locked"]).toBe("true");
    control?.props.onClick();
    expect(presses).toEqual([]);
    renderer.unmount();
  });

  test("the dictation mic stays exactly as it was, and voice mode is a second control", () => {
    const renderer = renderComposer({
      voiceChat: true,
      dictationFixture: "available"
    });
    const voice = voiceControl(renderer);
    const mic = dictateControl(renderer);
    expect(voice).toBeDefined();
    expect(mic).toBeDefined();
    expect(mic.props["aria-label"]).toBe("Dictate");
    expect(mic.props["aria-pressed"]).toBe(false);
    // Two controls, one field: voice mode never becomes a second input.
    expect(renderer.root.findAllByType("textarea")).toHaveLength(1);
    renderer.unmount();
  });
});

describe("the composer's toggle controls name themselves in text", () => {
  /*
   * A control that carries `aria-pressed` loses its `aria-label` in the
   * Android WebView's accessibility tree: on a phone the voice control and the
   * dictation mic were exposed as toggles with an empty `content-desc`, while
   * the plain buttons beside them kept their names. Text inside the button
   * still reaches that tree, so each toggle keeps a visually hidden copy of
   * its name. These assertions read the name from the button's text, which is
   * what fails if the hidden label is removed.
   */
  function hiddenName(control: ReactTestInstance): string {
    return control
      .findAll(
        (node) => node.type === "span" && String(node.props.className ?? "").includes("m1-sr-only")
      )
      .map((node) => visibleText(node))
      .join(" ")
      .trim();
  }

  function toggle(renderer: ReactTestRenderer, label: string): ReactTestInstance {
    const control = renderer.root
      .findAllByType("button")
      .find((node) => node.props["aria-label"] === label);
    if (control === undefined) throw new Error(`no control named ${label}`);
    expect(control.props["aria-pressed"]).not.toBeUndefined();
    return control;
  }

  test("voice mode is named by its text, not only by its label", () => {
    const renderer = renderComposer({ voiceChat: true });
    const control = toggle(renderer, "Voice mode");
    expect(hiddenName(control)).toBe("Voice mode");
    expect(visibleText(control)).toBe("Voice mode");
    renderer.unmount();
  });

  test("the microphone toggle names the action it performs in text", () => {
    const muted = renderComposer({ voiceChat: true, voiceActive: true, voiceMuted: true });
    const unmute = toggle(muted, "Unmute microphone");
    expect(hiddenName(unmute)).toBe("Unmute microphone");
    expect(visibleText(unmute)).toBe("Unmute microphone");
    muted.unmount();

    const live = renderComposer({ voiceChat: true, voiceActive: true });
    const mute = toggle(live, "Mute microphone");
    expect(hiddenName(mute)).toBe("Mute microphone");
    expect(visibleText(mute)).toBe("Mute microphone");
    live.unmount();
  });

  test("dictation is named by its text, not only by its label", () => {
    const renderer = renderComposer({ dictationFixture: "available" });
    const control = toggle(renderer, "Dictate");
    expect(hiddenName(control)).toBe("Dictate");
    expect(visibleText(control)).toBe("Dictate");
    renderer.unmount();
  });
});

test("the hand-off controls press and swap with the motion kit", () => {
  const idle = renderComposer({ value: "hello", canSend: true });
  const send = idle.root.findByProps({ "aria-label": "Send message" });
  expect(send.props.className).toContain("m1-press-icon");
  expect(send.props.className).toContain("m1-swap");
  expect(send.props.className).not.toContain("active:scale-");

  const busy = renderComposer({ inFlight: true });
  const stop = busy.root.findByProps({ "aria-label": "Stop generating" });
  expect(stop.props.className).toContain("m1-press-icon");
  expect(stop.props.className).toContain("m1-swap");
  expect(stop.props.className).not.toContain("active:scale-");
});
