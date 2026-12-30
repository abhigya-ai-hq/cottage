import { afterEach, expect, test } from "bun:test";
import { act, create, type ReactTestInstance, type ReactTestRenderer } from "react-test-renderer";
import { capDocumentText, composeMessageText, createDocumentDraft } from "@/m1/attachments";
import { spokenHighlight } from "@/m1/spoken/highlight";
import { M1MessageActions } from "./M1MessageActions";
import {
  M1AssistantMessage,
  M1AssistantPending,
  M1AssistantStreaming,
  M1UserMessage,
  type M1BranchControl
} from "./M1Turn";
import { hideMessageActions } from "./useMessageActionsReveal";

afterEach(() => {
  spokenHighlight.end("msg-1");
  spokenHighlight.end("voice");
  hideMessageActions();
});

function textOf(node: ReactTestInstance): string {
  return node.children.map((child) => (typeof child === "string" ? child : textOf(child))).join("");
}

/** Text a sighted reader sees: skips the visually hidden speaker labels. */
function visibleTextOf(node: ReactTestInstance): string {
  if (typeof node.props.className === "string" && node.props.className.includes("m1-sr-only")) {
    return "";
  }
  return node.children
    .map((child) => (typeof child === "string" ? child : visibleTextOf(child)))
    .join("");
}

function copyButton(renderer: ReactTestRenderer): ReactTestInstance {
  return renderer.root.findByProps({ "data-testid": "m1-copy-message" });
}

test("a user turn is plain sans text with no Markdown rendering", () => {
  const renderer = create(<M1UserMessage text={"**not bold** and `not code`"} />);
  const rendered = textOf(renderer.root);

  expect(rendered).toContain("**not bold**");
  expect(rendered).toContain("`not code`");
  expect(renderer.root.findAllByType("strong")).toHaveLength(0);
  expect(renderer.root.findAllByType("code")).toHaveLength(0);
});

test("an assistant turn renders Markdown without a name or an avatar", () => {
  const renderer = create(
    <M1AssistantMessage text={"**Bold answer**\n\n- one\n- two\n\nUse `code` here."} />
  );
  const rendered = visibleTextOf(renderer.root);

  expect(renderer.root.findAllByType("strong").length).toBeGreaterThan(0);
  expect(renderer.root.findAllByType("li")).toHaveLength(2);
  expect(renderer.root.findAllByType("code").length).toBeGreaterThan(0);
  expect(rendered).toContain("Bold answer");
  expect(rendered).not.toContain("**Bold answer**");
  // The shape of the reply identifies its author: the reading column is where
  // only Cottage speaks. A repeated name and avatar on every turn was noise.
  expect(rendered).not.toContain("Cottage");
  expect(renderer.root.findAllByType("img")).toHaveLength(0);
  // The hidden speaker label stays for screen readers, which the next test
  // pins.
});

test("a live reply carries no name or avatar either", () => {
  const renderer = create(<M1AssistantStreaming text="Half a thought" />);

  expect(visibleTextOf(renderer.root)).not.toContain("Cottage");
  expect(renderer.root.findAllByType("img")).toHaveLength(0);
});

test("each turn names its speaker for screen readers", () => {
  const user = create(<M1UserMessage text="A note" />);
  const assistant = create(<M1AssistantMessage text="A reply" />);

  expect(textOf(user.root)).toContain("You said");
  expect(textOf(assistant.root)).toContain("Cottage said");
  expect(visibleTextOf(user.root)).not.toContain("You said");
  expect(visibleTextOf(assistant.root)).not.toContain("Cottage said");

  const hiddenLabel = (renderer: ReactTestRenderer, label: string) =>
    renderer.root.findAll(
      (node) =>
        typeof node.props.className === "string" &&
        node.props.className.includes("m1-sr-only") &&
        textOf(node) === label
    );
  expect(hiddenLabel(user, "You said")).toHaveLength(1);
  expect(hiddenLabel(assistant, "Cottage said")).toHaveLength(1);
});

test("completed turns expose one copy action with the stable label", () => {
  const user = create(<M1UserMessage text="A note" />);
  const assistant = create(<M1AssistantMessage text="A reply" />);

  expect(user.root.findAllByProps({ "data-testid": "m1-copy-message" })).toHaveLength(1);
  expect(assistant.root.findAllByProps({ "data-testid": "m1-copy-message" })).toHaveLength(1);
  expect(copyButton(user).props["aria-label"]).toBe("Copy message");
  expect(copyButton(assistant).props["aria-label"]).toBe("Copy message");
});

test("copy actions stay out of flow so a turn keeps its content height", () => {
  const user = create(<M1UserMessage text="A note" />);
  const assistant = create(<M1AssistantMessage text="A reply" />);

  const row = (renderer: ReactTestRenderer): ReactTestInstance =>
    renderer.root.find(
      (node) => node.type === "div" && node.props["data-testid"] === "m1-message-actions"
    );

  // The copy row sits in a strip whose placement depends on the width: out of
  // flow beside the bubble from 768px up, and a row under it on a phone, where
  // the column beside the bubble is too narrow for two 44px targets. Either
  // way `h-7`/`h-8` sizes the row; the desktop strip is `absolute`, so a hidden
  // action never reserves 32px under every message.
  const hostClassName = (instance: ReactTestInstance | null): string => {
    let node = instance;
    while (node !== null && typeof node.type !== "string") node = node.parent;
    return node?.props.className ?? "";
  };

  const strip = (renderer: ReactTestRenderer): string => {
    const target = row(renderer);
    return `${target.props.className} ${hostClassName(target.parent ?? null)}`;
  };

  expect(row(user).props.className).toContain("h-7");
  // The reply's row is 32px so its `pt-1` offset stays inside the row.
  expect(row(assistant).props.className).toContain("h-8");
  // Both placements are out of flow: beside the bubble from 768px up, and
  // under it on a phone. A hidden row therefore paints no band and reserves
  // no height at either width.
  expect(strip(user)).toContain("absolute");
  expect(strip(user)).toContain("md:right-full");
  expect(strip(assistant)).toContain("absolute");
  expect(strip(user)).not.toContain("[&_button]:opacity-100");
});

test("an ordinary reply keeps its row out of flow; only a recovery row takes height", () => {
  const ordinary = create(<M1AssistantMessage text="A reply" />);
  const recovery = create(<M1AssistantMessage text="A reply" actionsInFlow />);

  const row = (renderer: ReactTestRenderer): ReactTestInstance =>
    renderer.root.find(
      (node) => node.type === "div" && node.props["data-testid"] === "m1-message-actions"
    );
  const hostClassName = (instance: ReactTestInstance | null): string => {
    let node = instance;
    while (node !== null && typeof node.type !== "string") node = node.parent;
    return (node?.props.className as string | undefined) ?? "";
  };

  // The newest reply is not special: its row floats under the text like every
  // other quiet row. Only a failure note or an interrupted Retry makes the row
  // real content, and then the turn's height includes it.
  expect(row(ordinary).props.className).toContain("absolute");
  expect(row(recovery).props.className).not.toContain("absolute");
  expect(row(recovery).props.className).toContain("h-7");
  expect(hostClassName(row(recovery).parent)).not.toContain("absolute");
});

test("a turn carries no outer spacing of its own", () => {
  const user = create(<M1UserMessage text="A note" />);
  const assistant = create(<M1AssistantMessage text="A reply" />);
  const pending = create(<M1AssistantPending />);
  const streaming = create(<M1AssistantStreaming text="Half a thou" />);

  const outerClassName = (renderer: ReactTestRenderer): string => {
    const root = renderer.toJSON();
    if (root === null || Array.isArray(root)) return "";
    return (root.props as { className?: string }).className ?? "";
  };

  // The transcript's containers own the rhythm: 16 inside an exchange, 32
  // between exchanges, and the day folio's own 32px padding at a boundary.
  // A turn that spaced itself would need an exception at the first position of
  // every day, which is how the two rules drifted apart before.
  for (const renderer of [user, assistant, pending, streaming]) {
    const className = outerClassName(renderer);
    expect(className).not.toMatch(/(?:^|\s)-?(?:m[tbyse]|space-[xy])-/);
    expect(className).not.toContain("first:");
  }
});

test("turns name their role for measurement and for tests", () => {
  const user = create(<M1UserMessage text="A note" />);
  const assistant = create(<M1AssistantMessage text="A reply" />);

  const turn = (renderer: ReactTestRenderer): Record<string, unknown> => {
    const root = renderer.toJSON();
    if (root === null || Array.isArray(root)) throw new Error("missing root");
    return root.props as Record<string, unknown>;
  };

  expect(turn(user)["data-m1-turn"]).toBe("user");
  expect(turn(assistant)["data-m1-turn"]).toBe("assistant");
  expect(user.root.findAll((node) => node.props["data-m1-bubble"] !== undefined)).toHaveLength(1);
  // The reply is one column at every width: no avatar column to step around.
  expect(String(turn(assistant).className)).not.toContain("lg:flex-row");
});

test("copying an assistant turn uses the raw Markdown", async () => {
  let copied = "";
  const raw = "**Bold**\n\n- one";
  let renderer!: ReactTestRenderer;

  await act(async () => {
    renderer = create(
      <M1AssistantMessage
        text={raw}
        writeText={async (text) => {
          copied = text;
        }}
      />
    );
  });

  await act(async () => {
    copyButton(renderer).props.onClick();
    await Promise.resolve();
  });

  expect(copied).toBe(raw);
  renderer.unmount();
});

test("streaming and pending turns have no copy action", () => {
  const streaming = create(<M1AssistantStreaming text="Half a thou" />);
  const pending = create(<M1AssistantPending />);

  expect(streaming.root.findAllByProps({ "data-testid": "m1-copy-message" })).toHaveLength(0);
  expect(pending.root.findAllByProps({ "data-testid": "m1-copy-message" })).toHaveLength(0);
  expect(streaming.root.findAll((node) => node.props.className?.includes("m1-caret"))).toHaveLength(
    0
  );
});

test("a reasoning attempt says it is thinking before its first token", () => {
  const pending = create(<M1AssistantPending thinking />);
  const status = pending.root.findByProps({ role: "status" });

  expect(status.props["aria-label"]).toBe("Cottage is thinking");
  expect(visibleTextOf(status)).toContain("Thinking…");
});

test("a pending turn can name what it is waiting for", () => {
  const pending = create(<M1AssistantPending label="Setting up this machine…" />);
  const status = pending.root.findByProps({ role: "status" });

  expect(status.props["aria-label"]).toBe("Setting up this machine…");
  expect(visibleTextOf(status)).toContain("Setting up this machine…");
});

test("the streaming turn renders Markdown and no cursor", () => {
  const streaming = create(<M1AssistantStreaming text={"**Bold answer**\n\n- one\n- two"} />);
  const carets = streaming.root.findAll(
    (node) => typeof node.props.className === "string" && node.props.className.includes("m1-caret")
  );

  expect(streaming.root.findAllByType("strong").length).toBeGreaterThan(0);
  expect(streaming.root.findAllByType("li")).toHaveLength(2);
  expect(textOf(streaming.root)).not.toContain("**Bold answer**");
  expect(carets).toHaveLength(0);
});

test("an interrupted reply keeps its text and adds one quiet marker", () => {
  const renderer = create(<M1AssistantMessage text="Half a thou" interrupted />);
  const marker = renderer.root.findByProps({ "data-testid": "m1-turn-interrupted" });

  expect(textOf(marker)).toBe("Reply interrupted.");
  expect(renderer.root.findAllByProps({ "data-testid": "m1-turn-interrupted" })).toHaveLength(1);
  expect(marker.props.className).toContain("text-m1-xs");
  expect(marker.props.className).not.toContain("text-m1-2xs");
  expect(textOf(renderer.root)).toContain("Half a thou");
  // The partial text is still a normal turn: it keeps its copy action.
  expect(copyButton(renderer).props["aria-label"]).toBe("Copy message");
});

test("an interrupted reply can be retried from its marker", () => {
  let retried = 0;
  const renderer = create(
    <M1AssistantMessage
      text="Half a thou"
      interrupted
      onRetry={() => {
        retried += 1;
      }}
    />
  );

  const retry = renderer.root.findByProps({ "data-testid": "m1-retry-interrupted" });
  expect(retry.props["aria-label"]).toBe("Retry interrupted reply");
  act(() => retry.props.onClick());
  expect(retried).toBe(1);

  const disabled = create(
    <M1AssistantMessage text="Half a thou" interrupted retryDisabled onRetry={() => {}} />
  );
  expect(disabled.root.findByProps({ "data-testid": "m1-retry-interrupted" }).props.disabled).toBe(
    true
  );
  expect(
    disabled.root.findByProps({ "data-testid": "m1-retry-interrupted" }).props.className
  ).toContain("disabled:text-m1-disabled-ink");

  const plain = create(<M1AssistantMessage text="A whole answer" />);
  expect(plain.root.findAllByProps({ "data-testid": "m1-retry-interrupted" })).toHaveLength(0);
});

test("the streaming turn keeps its Markdown blocks last-child with nothing after them", () => {
  const streaming = create(<M1AssistantStreaming text={"Here are the steps:\n\n1. one\n2. two"} />);
  const body = streaming.root.findAll(
    (node) =>
      typeof node.type === "string" &&
      typeof node.props.className === "string" &&
      node.props.className.split(/\s+/).includes("markdown-body")
  );
  expect(body).toHaveLength(1);
  expect(
    streaming.root.findAll(
      (node) =>
        typeof node.props.className === "string" && node.props.className.includes("m1-caret")
    )
  ).toHaveLength(0);
  // Nothing trails the Markdown body, so its last block keeps the zero margin.
  const siblings = body[0]?.parent?.children;
  expect(siblings?.[siblings.length - 1]).toBe(body[0]);
});

test("a complete reply carries no interruption marker", () => {
  const renderer = create(<M1AssistantMessage text="A whole answer" />);

  expect(renderer.root.findAllByProps({ "data-testid": "m1-turn-interrupted" })).toHaveLength(0);
  expect(textOf(renderer.root)).not.toContain("Reply interrupted");
});

function branch(overrides: Partial<M1BranchControl> = {}): M1BranchControl {
  return { index: 1, count: 2, subject: "prompt", onSelect: () => {}, ...overrides };
}

test("a turn with no siblings carries no branch control", () => {
  const user = create(<M1UserMessage text="A note" />);
  const assistant = create(<M1AssistantMessage text="A reply" />);

  expect(user.root.findAllByProps({ "data-testid": "m1-branch-nav" })).toHaveLength(0);
  expect(assistant.root.findAllByProps({ "data-testid": "m1-branch-nav" })).toHaveLength(0);
  // A count of one is not a branch point either, even if a caller passes one.
  const single = create(<M1UserMessage text="A note" branch={branch({ count: 1 })} />);
  expect(single.root.findAllByProps({ "data-testid": "m1-branch-nav" })).toHaveLength(0);
});

test("a branched turn shows the count and switches with the arrows", () => {
  const calls: number[] = [];
  const renderer = create(
    <M1UserMessage
      text="Edited prompt"
      branch={branch({ index: 2, count: 3, onSelect: (target) => calls.push(target) })}
    />
  );

  const nav = renderer.root.findByProps({ "data-testid": "m1-branch-nav" });
  expect(nav.props["aria-label"]).toBe("3 versions of this prompt");
  expect(textOf(renderer.root.findByProps({ "data-testid": "m1-branch-count" }))).toBe("2 of 3");

  const previous = renderer.root.findByProps({ "data-testid": "m1-branch-previous" });
  const next = renderer.root.findByProps({ "data-testid": "m1-branch-next" });
  expect(previous.props["aria-label"]).toBe("Previous version of this prompt");
  expect(next.props["aria-label"]).toBe("Next version of this prompt");

  act(() => previous.props.onClick());
  act(() => next.props.onClick());
  expect(calls).toEqual([1, 3]);
});

test("the ends of a branch are a made disabled state, not a wrap", () => {
  const calls: number[] = [];
  const renderer = create(
    <M1UserMessage text="First version" branch={branch({ onSelect: (t) => calls.push(t) })} />
  );

  const previous = renderer.root.findByProps({ "data-testid": "m1-branch-previous" });
  const next = renderer.root.findByProps({ "data-testid": "m1-branch-next" });
  expect(previous.props.disabled).toBe(true);
  expect(next.props.disabled).toBe(false);
  act(() => previous.props.onClick());
  expect(calls).toEqual([]);

  const last = create(
    <M1UserMessage
      text="Last version"
      branch={branch({ index: 2, count: 2, onSelect: (t) => calls.push(t) })}
    />
  );
  expect(last.root.findByProps({ "data-testid": "m1-branch-next" }).props.disabled).toBe(true);
});

test("the branch arrows answer ArrowLeft and ArrowRight", () => {
  const calls: number[] = [];
  const renderer = create(
    <M1UserMessage
      text="Middle version"
      branch={branch({ index: 2, count: 3, onSelect: (t) => calls.push(t) })}
    />
  );
  const nav = renderer.root.findByProps({ "data-testid": "m1-branch-nav" });

  const key = (name: string) =>
    act(() => nav.props.onKeyDown({ key: name, preventDefault() {} } as KeyboardEvent));

  key("ArrowLeft");
  key("ArrowRight");
  expect(calls).toEqual([1, 3]);
});

test("a reply that has versions switches between them too", () => {
  const renderer = create(
    <M1AssistantMessage text="Second answer" branch={branch({ subject: "reply" })} />
  );

  expect(renderer.root.findByProps({ "data-testid": "m1-branch-nav" }).props["aria-label"]).toBe(
    "2 versions of this reply"
  );
});

test("a reply with versions shares one footer row with its actions", () => {
  const renderer = create(
    <M1AssistantMessage
      text="Second answer"
      onRegenerate={() => {}}
      branch={branch({ subject: "reply" })}
    />
  );

  const footer = renderer.root.find(
    (node) => node.type === "div" && node.props["data-testid"] === "m1-reply-footer"
  );
  const nav = footer.findAllByProps({ "data-testid": "m1-branch-nav" });
  const actions = footer.findAll(
    (node) => node.type === "div" && node.props["data-testid"] === "m1-message-actions"
  );

  // Both controls are inside the one footer row, not one under the other. The
  // footer itself is out of flow, so a hidden nav reserves no height.
  expect(nav).toHaveLength(1);
  expect(actions).toHaveLength(1);
  expect(footer.props.className).toContain("absolute");
  expect(footer.props.className).toContain("top-full");
  expect(actions[0]?.props.className).not.toContain("absolute");

  // The arrows take the row's quiet 28px treatment and keep the primitive's
  // 44px hit area, so the row still meets the touch target.
  const previous = renderer.root.findAll(
    (node) => node.type === "button" && node.props["data-testid"] === "m1-branch-previous"
  )[0];
  expect(previous?.props.className).toContain("h-7");
  expect(previous?.props.className).toContain("after:h-11");
});

/** The host `<button>`, not the `M1IconButton` wrapper that carries the props. */
function regenerateControl(renderer: ReactTestRenderer): ReactTestInstance | undefined {
  return renderer.root.findAll(
    (node) => node.type === "button" && node.props["data-testid"] === "m1-regenerate-reply"
  )[0];
}

test("a reply offers regenerate after copy and read aloud", () => {
  const presses: number[] = [];
  const renderer = create(
    <M1AssistantMessage text="A first answer" onRegenerate={() => presses.push(1)} />
  );

  const row = renderer.root.findByProps({ "data-testid": "m1-message-actions" });
  expect(row.findAllByType("button").map((node) => node.props["data-testid"])).toEqual([
    "m1-copy-message",
    "m1-read-aloud",
    "m1-regenerate-reply"
  ]);

  const control = regenerateControl(renderer);
  expect(control?.props["aria-label"]).toBe("Regenerate reply");
  expect(control?.props.disabled).toBe(false);
  expect(control?.props.className).toContain("after:h-11");

  act(() => control?.props.onClick());
  expect(presses).toHaveLength(1);
});

test("a reply with no regenerate handler carries no regenerate control", () => {
  const renderer = create(<M1AssistantMessage text="A reply" />);
  expect(regenerateControl(renderer)).toBeUndefined();
});

test("regenerate is disabled while a reply is arriving", () => {
  const presses: number[] = [];
  const renderer = create(
    <M1AssistantMessage
      text="A first answer"
      onRegenerate={() => presses.push(1)}
      regenerateDisabled
    />
  );

  const control = regenerateControl(renderer);
  expect(control?.props.disabled).toBe(true);
  expect(control?.props["aria-label"]).toBe("Regenerate reply");
  expect(presses).toHaveLength(0);
});

test("a prompt has nothing to regenerate", () => {
  const renderer = create(<M1UserMessage text="A prompt" onEdit={() => true} />);
  expect(regenerateControl(renderer)).toBeUndefined();
});

test("a user turn offers an edit control that opens the stored text", () => {
  const renderer = create(<M1UserMessage text="A note" onEdit={() => true} />);
  const edit = renderer.root.findByProps({ "data-testid": "m1-edit-message" });

  expect(edit.props["aria-label"]).toBe("Edit message");
  expect(renderer.root.findAllByProps({ "data-testid": "m1-edit-field" })).toHaveLength(0);

  act(() => edit.props.onClick());
  const field = renderer.root.findByProps({ "data-testid": "m1-edit-field" });
  expect(field.props.value).toBe("A note");
  // The bubble is replaced, not duplicated: the transcript shows one version.
  expect(textOf(renderer.root)).not.toContain("A note");
});

test("saving an edit reports the new text once and leaves the original to the fork", async () => {
  const edited: string[] = [];
  const renderer = create(
    <M1UserMessage
      text="A note"
      onEdit={(text) => {
        edited.push(text);
        return true;
      }}
    />
  );

  act(() => renderer.root.findByProps({ "data-testid": "m1-edit-message" }).props.onClick());
  const field = renderer.root.findByProps({ "data-testid": "m1-edit-field" });
  act(() => field.props.onChange({ target: { value: "  A better note  " } }));
  await act(async () => {
    renderer.root.findByProps({ "data-testid": "m1-edit-save" }).props.onClick();
    await Promise.resolve();
  });

  expect(edited).toEqual(["A better note"]);
  // The editor closes; the text on screen comes back from the transcript, which
  // the caller only changes by branching.
  expect(renderer.root.findAllByProps({ "data-testid": "m1-edit-field" })).toHaveLength(0);
  expect(textOf(renderer.root)).toContain("A note");
});

test("a refused save keeps the editor open with the typed text", async () => {
  const renderer = create(<M1UserMessage text="A note" onEdit={() => false} />);

  act(() => renderer.root.findByProps({ "data-testid": "m1-edit-message" }).props.onClick());
  act(() =>
    renderer.root.findByProps({ "data-testid": "m1-edit-field" }).props.onChange({
      target: { value: "The text that must not be lost" }
    })
  );
  await act(async () => {
    renderer.root.findByProps({ "data-testid": "m1-edit-save" }).props.onClick();
    await Promise.resolve();
  });

  // A reply started, or the store refused the fork: the editor stays where the
  // reader was, with the rewrite intact instead of silently dropped.
  expect(renderer.root.findByProps({ "data-testid": "m1-edit-field" }).props.value).toBe(
    "The text that must not be lost"
  );
  expect(renderer.root.findByProps({ "data-testid": "m1-edit-save" }).props.disabled).toBe(false);
});

test("a save that throws is treated as refused", async () => {
  const renderer = create(
    <M1UserMessage
      text="A note"
      onEdit={() => {
        throw new Error("store unavailable");
      }}
    />
  );

  act(() => renderer.root.findByProps({ "data-testid": "m1-edit-message" }).props.onClick());
  act(() =>
    renderer.root.findByProps({ "data-testid": "m1-edit-field" }).props.onChange({
      target: { value: "Still here" }
    })
  );
  await act(async () => {
    renderer.root.findByProps({ "data-testid": "m1-edit-save" }).props.onClick();
    await Promise.resolve();
  });

  expect(renderer.root.findByProps({ "data-testid": "m1-edit-field" }).props.value).toBe(
    "Still here"
  );
});

test("Save is disabled while a reply is arriving", () => {
  const renderer = create(<M1UserMessage text="A note" onEdit={() => true} />);

  act(() => renderer.root.findByProps({ "data-testid": "m1-edit-message" }).props.onClick());
  act(() =>
    renderer.root.findByProps({ "data-testid": "m1-edit-field" }).props.onChange({
      target: { value: "A better note" }
    })
  );
  expect(renderer.root.findByProps({ "data-testid": "m1-edit-save" }).props.disabled).toBe(false);

  act(() => {
    renderer.update(<M1UserMessage text="A note" onEdit={() => true} editDisabled />);
  });
  expect(renderer.root.findByProps({ "data-testid": "m1-edit-save" }).props.disabled).toBe(true);
});

test("cancelling an edit keeps the stored text", () => {
  let called = 0;
  const renderer = create(
    <M1UserMessage
      text="A note"
      onEdit={() => {
        called += 1;
        return true;
      }}
    />
  );

  act(() => renderer.root.findByProps({ "data-testid": "m1-edit-message" }).props.onClick());
  act(() =>
    renderer.root.findByProps({ "data-testid": "m1-edit-field" }).props.onChange({
      target: { value: "Discarded" }
    })
  );
  act(() => renderer.root.findByProps({ "data-testid": "m1-edit-cancel" }).props.onClick());

  expect(called).toBe(0);
  expect(textOf(renderer.root)).toContain("A note");
  expect(textOf(renderer.root)).not.toContain("Discarded");
});

test("an empty edit cannot be saved, and Enter saves a real one", async () => {
  const edited: string[] = [];
  const renderer = create(
    <M1UserMessage
      text="A note"
      onEdit={(text) => {
        edited.push(text);
        return true;
      }}
    />
  );

  act(() => renderer.root.findByProps({ "data-testid": "m1-edit-message" }).props.onClick());
  const save = () => renderer.root.findByProps({ "data-testid": "m1-edit-save" });

  act(() =>
    renderer.root.findByProps({ "data-testid": "m1-edit-field" }).props.onChange({
      target: { value: "   " }
    })
  );
  expect(save().props.disabled).toBe(true);

  act(() =>
    renderer.root.findByProps({ "data-testid": "m1-edit-field" }).props.onChange({
      target: { value: "A better note" }
    })
  );
  await act(async () => {
    renderer.root
      .findByProps({ "data-testid": "m1-edit-field" })
      .props.onKeyDown({ key: "Enter", shiftKey: false, preventDefault() {} });
    await Promise.resolve();
  });
  expect(edited).toEqual(["A better note"]);
});

test("Escape closes the editor without saving", () => {
  const edited: string[] = [];
  const renderer = create(
    <M1UserMessage
      text="A note"
      onEdit={(text) => {
        edited.push(text);
        return true;
      }}
    />
  );

  act(() => renderer.root.findByProps({ "data-testid": "m1-edit-message" }).props.onClick());
  act(() =>
    renderer.root
      .findByProps({ "data-testid": "m1-edit-field" })
      .props.onKeyDown({ key: "Escape", preventDefault() {}, stopPropagation() {} })
  );

  expect(edited).toEqual([]);
  expect(renderer.root.findAllByProps({ "data-testid": "m1-edit-field" })).toHaveLength(0);
});

/* -------------------------------------------------------------------------- */
/* Branch from a turn                                                        */
/* -------------------------------------------------------------------------- */

function branchButton(renderer: ReactTestRenderer): ReactTestInstance {
  return renderer.root.findByProps({ "data-testid": "m1-branch-message" });
}

test("both completed speakers offer a branch control with the same name", () => {
  const user = create(<M1UserMessage text="A prompt" onBranch={() => {}} />);
  const assistant = create(<M1AssistantMessage text="A reply" onBranch={() => {}} />);

  expect(branchButton(user).props["aria-label"]).toBe("Continue in a new thread");
  expect(branchButton(assistant).props["aria-label"]).toBe("Continue in a new thread");
  // Streaming and pending turns keep their own anatomy and never expose it.
  const streaming = create(<M1AssistantStreaming text="Partial" />);
  expect(streaming.root.findAllByProps({ "data-testid": "m1-branch-message" })).toHaveLength(0);
  const pending = create(<M1AssistantPending />);
  expect(pending.root.findAllByProps({ "data-testid": "m1-branch-message" })).toHaveLength(0);

  user.unmount();
  assistant.unmount();
  streaming.unmount();
  pending.unmount();
});

test("the count rides in the title and the disabled state is made, not faded", () => {
  const user = create(
    <M1UserMessage text="A prompt" onBranch={() => {}} branchingDisabled branchCount={1} />
  );
  const assistant = create(
    <M1AssistantMessage text="A reply" onBranch={() => {}} branchCount={3} />
  );

  expect(branchButton(user).props.title).toBe(
    "Continue in a new thread (1 version from this message)"
  );
  expect(branchButton(user).props.disabled).toBe(true);
  expect(branchButton(user).props.className).toContain("disabled:text-m1-disabled-ink");
  expect(branchButton(assistant).props.title).toBe(
    "Continue in a new thread (3 versions from this message)"
  );
  expect(branchButton(assistant).props["aria-label"]).toBe("Continue in a new thread");

  user.unmount();
  assistant.unmount();
});

test("a version row carries its branch point for the panel to find", () => {
  const control: M1BranchControl = {
    index: 2,
    count: 2,
    subject: "reply",
    parentKey: "message-1",
    onSelect: () => {}
  };
  const renderer = create(<M1AssistantMessage text="A reply" branch={control} />);

  const nav = renderer.root.findByProps({ "data-testid": "m1-branch-nav" });
  expect(nav.props["data-branch-parent-key"]).toBe("message-1");
  renderer.unmount();
});

test("a composed message folds its document behind the file name", () => {
  const text = composeMessageText("Summarise this", [
    createDocumentDraft(
      new File(["body"], "board-pack.pdf", { type: "application/pdf" }),
      capDocumentText("FIRST PARAGRAPH\n[End of document]\nSECOND PARAGRAPH"),
      "story-doc"
    )
  ]);
  const renderer = create(<M1UserMessage text={text} />);

  // The prompt is the bubble; the document is a named block, closed by default.
  const visible = visibleTextOf(renderer.root);
  expect(visible).toContain("Summarise this");
  expect(visible).toContain("board-pack.pdf");
  expect(visible).not.toContain("FIRST PARAGRAPH");
  const toggle = renderer.root.findByProps({ "data-testid": "m1-user-document-toggle" });
  expect(toggle.props["aria-expanded"]).toBe(false);

  act(() => toggle.props.onClick());
  const open = visibleTextOf(renderer.root);
  expect(open).toContain("FIRST PARAGRAPH");
  expect(open).toContain("SECOND PARAGRAPH");
  // The body's own closing marker was escaped on the way in, so it reads as
  // text rather than closing the block.
  expect(open).toContain("\\[End of document]");
  expect(renderer.root.findAllByProps({ "data-testid": "m1-user-document" })).toHaveLength(1);
});

test("prose that only mentions a marker stays in the prompt", () => {
  const renderer = create(
    <M1UserMessage text={"[Document: not a block]\nno closing line follows this"} />
  );

  expect(visibleTextOf(renderer.root)).toContain("[Document: not a block]");
  expect(renderer.root.findAllByProps({ "data-testid": "m1-user-document" })).toHaveLength(0);
});

test("a composed message still copies the whole text", async () => {
  const copied: string[] = [];
  const text = composeMessageText("Summarise this", [
    createDocumentDraft(
      new File(["body"], "board-pack.pdf", { type: "application/pdf" }),
      capDocumentText("BODY THAT IS FOLDED"),
      "story-doc"
    )
  ]);
  const renderer = create(
    <M1UserMessage text={text} writeText={async (value) => void copied.push(value)} />
  );

  await act(async () => {
    await renderer.root.findByProps({ "data-testid": "m1-copy-message" }).props.onClick();
  });

  expect(copied[0]).toContain("BODY THAT IS FOLDED");
  expect(copied[0]).toBe(text);
});

function touchEvent() {
  return {
    pointerType: "touch",
    clientX: 12,
    clientY: 24,
    target: { closest: () => null }
  } as unknown as import("react").PointerEvent<HTMLElement>;
}
function turnRoot(renderer: ReactTestRenderer, speaker: "user" | "assistant"): ReactTestInstance {
  return renderer.root.find((node) => node.props["data-m1-turn"] === speaker);
}
function tapTurn(renderer: ReactTestRenderer, speaker: "user" | "assistant"): void {
  const turn = turnRoot(renderer, speaker);
  act(() => turn.props.onPointerDown(touchEvent()));
  act(() => turn.props.onPointerUp(touchEvent()));
}
test("a tap opens one turn at a time on both speakers, and closes it again", () => {
  let user!: ReactTestRenderer;
  let assistant!: ReactTestRenderer;
  act(() => {
    user = create(<M1UserMessage text="A prompt" />);
    assistant = create(<M1AssistantMessage text="A reply" />);
  });
  expect(turnRoot(user, "user").props["data-revealed"]).toBeUndefined();
  expect(turnRoot(assistant, "assistant").props["data-revealed"]).toBeUndefined();
  tapTurn(user, "user");
  expect(turnRoot(user, "user").props["data-revealed"]).toBe("true");
  expect(turnRoot(assistant, "assistant").props["data-revealed"]).toBeUndefined();
  tapTurn(user, "user");
  expect(turnRoot(user, "user").props["data-revealed"]).toBeUndefined();
  tapTurn(user, "user");
  tapTurn(assistant, "assistant");
  expect(turnRoot(assistant, "assistant").props["data-revealed"]).toBe("true");
  expect(turnRoot(user, "user").props["data-revealed"]).toBeUndefined();
  user.unmount();
  assistant.unmount();
});
test("branch arrows are hidden until revealed, but stay buttons", () => {
  const renderer = create(<M1UserMessage text="A prompt" branch={branch()} />);
  const nav = renderer.root.findByProps({ "data-testid": "m1-branch-nav" });
  const className = nav.props.className;
  // Opacity and pointer events only: Tab still reaches the arrows, and focus
  // opens the row. A fine pointer opens it on hover, with no tap.
  expect(className).toContain("opacity-0");
  expect(className).toContain("group-data-[revealed=true]/turn:opacity-100");
  expect(className).toContain("group-has-[:focus-visible]/turn:opacity-100");
  expect(className).toContain("group-hover/turn:opacity-100");
  expect(className).toContain("absolute");
  expect(className).toContain("top-full");
  const arrows = renderer.root.findAll(
    (node) =>
      node.type === "button" &&
      ["m1-branch-previous", "m1-branch-next"].includes(node.props["data-testid"])
  );
  expect(arrows.map((arrow) => arrow.props.type)).toEqual(["button", "button"]);
  renderer.unmount();
});

const TRACE_STEPS = [
  {
    id: "step-1",
    name: "bash",
    status: "completed" as const,
    input: { command: "ls board-pack" },
    output: "board-pack.md",
    startedAt: "2026-12-07T09:14:02.000Z"
  },
  {
    id: "step-2",
    name: "read",
    status: "completed" as const,
    input: { path: "board-pack.md" },
    output: "# Board pack",
    startedAt: "2026-12-07T09:14:03.000Z"
  }
];

test("a reply with tool calls puts the trace above its text, 8px away", () => {
  const renderer = create(
    <M1AssistantMessage text="The board pack is in the folder." steps={TRACE_STEPS} />
  );

  // Document order is the requirement: the trace list precedes the text, and
  // both sit inside one column. Only the 8px gap is read from a class.
  const trace = renderer.root.findByType("ol");
  const body = renderer.root.findAll(
    (node) =>
      typeof node.props.className === "string" &&
      node.props.className.split(/\s+/).includes("markdown-body")
  )[0];
  expect(body).toBeDefined();

  const nodes = renderer.root.findAll(() => true);
  expect(nodes.indexOf(trace)).toBeGreaterThanOrEqual(0);
  expect(nodes.indexOf(body!)).toBeGreaterThan(nodes.indexOf(trace));

  // The column holds both and owns the 8px gap.
  const column = renderer.root.findAll(
    (node) =>
      typeof node.props.className === "string" &&
      node.props.className.includes("max-w-[600px]") &&
      node.props.className.includes("flex-col")
  )[0];
  expect(column?.props.className).toContain("gap-2");

  const firstRow = trace.findAll(
    (node) => node.type === "button" && node.props["aria-expanded"] === false
  )[0];
  expect(visibleTextOf(firstRow!)).toContain("Ran a command");
  expect(visibleTextOf(body!)).toContain("The board pack is in the folder.");
  renderer.unmount();
});

test("empty steps render no trace and keep the plain body", () => {
  const renderer = create(<M1AssistantMessage text="Just an answer." steps={[]} />);

  expect(renderer.root.findAllByType("ol")).toHaveLength(0);
  const bodies = renderer.root.findAll(
    (node) =>
      typeof node.type === "string" &&
      typeof node.props.className === "string" &&
      node.props.className.includes("markdown-body")
  );
  expect(bodies).toHaveLength(1);
  expect(bodies[0]?.props.className).toContain("max-w-[600px]");
  expect(visibleTextOf(renderer.root)).not.toContain("Ran a command");
  renderer.unmount();
});

test("a tool-only turn draws the trace without an empty paragraph", () => {
  const renderer = create(<M1AssistantMessage text="  " steps={TRACE_STEPS} />);

  expect(renderer.root.findAllByType("ol")).toHaveLength(1);
  expect(
    renderer.root.findAll(
      (node) =>
        typeof node.props.className === "string" &&
        node.props.className.split(/\s+/).includes("markdown-body")
    )
  ).toHaveLength(0);
  expect(visibleTextOf(renderer.root)).toContain("Ran a command");
  // The turn's own controls stay reachable.
  expect(renderer.root.findAllByProps({ "data-testid": "m1-copy-message" })).toHaveLength(1);
  renderer.unmount();
});

const FIRST_THOUGHT = {
  text: "Read the notes first.",
  startedAt: "2026-12-01T10:00:00.000Z",
  endedAt: "2026-12-01T10:00:02.000Z"
};
const SECOND_THOUGHT = {
  text: "Then write the answer.",
  startedAt: "2026-12-01T10:00:09.000Z",
  endedAt: "2026-12-01T10:00:16.000Z"
};

function thinkingToggles(renderer: ReactTestRenderer): ReactTestInstance[] {
  return renderer.root.findAllByProps({ "data-testid": "m1-thinking-toggle" });
}

function thinkingBody(renderer: ReactTestRenderer): ReactTestInstance {
  return renderer.root.findByProps({ "data-testid": "m1-thinking-text" });
}

test("thinking starts collapsed and opens on request", () => {
  const renderer = create(<M1AssistantMessage text="A reply" thinking={[FIRST_THOUGHT]} />);
  const toggle = thinkingToggles(renderer)[0] as ReactTestInstance;

  expect(toggle.props["aria-expanded"]).toBe(false);
  expect(thinkingBody(renderer).parent?.props.className).toContain("hidden");
  expect(visibleTextOf(renderer.root)).toContain("Thought for 2 seconds");

  act(() => {
    toggle.props.onClick();
  });

  expect(thinkingToggles(renderer)[0]?.props["aria-expanded"]).toBe(true);
  expect(thinkingBody(renderer).parent?.props.className ?? "").not.toContain("hidden");
  expect(visibleTextOf(renderer.root)).toContain("Read the notes first.");
  renderer.unmount();
});

test("a streaming thought shimmers until it ends", () => {
  const open = create(
    <M1AssistantStreaming
      text=""
      thinking={[{ text: "Half.", startedAt: FIRST_THOUGHT.startedAt, endedAt: null }]}
    />
  );
  const done = create(<M1AssistantMessage text="A reply" thinking={[FIRST_THOUGHT]} />);

  expect(open.root.findAllByProps({ className: "thinking-shimmer" }).length).toBeGreaterThan(0);
  expect(done.root.findAllByProps({ className: "thinking-shimmer" })).toHaveLength(0);
  expect(visibleTextOf(done.root)).toContain("Thought for 2 seconds");
  open.unmount();
  done.unmount();
});

test("two stretches of thinking stay two separate blocks", () => {
  const renderer = create(
    <M1AssistantMessage text="A reply" thinking={[FIRST_THOUGHT, SECOND_THOUGHT]} />
  );

  expect(thinkingToggles(renderer)).toHaveLength(2);
  const seen = visibleTextOf(renderer.root);
  expect(seen).toContain("Thought for 2 seconds");
  expect(seen).toContain("Thought for 7 seconds");
  renderer.unmount();
});

test("thinking and tool calls keep the order they arrived in", () => {
  const step = {
    id: "call-1",
    name: "read",
    status: "completed" as const,
    input: { path: "notes.md" },
    output: "ok",
    startedAt: "2026-12-01T10:00:05.000Z"
  };
  const renderer = create(
    <M1AssistantMessage text="A reply" thinking={[FIRST_THOUGHT, SECOND_THOUGHT]} steps={[step]} />
  );

  const seen = visibleTextOf(renderer.root);
  const first = seen.indexOf("Thought for 2 seconds");
  const trace = seen.indexOf("Used 1 action");
  const second = seen.indexOf("Thought for 7 seconds");

  expect(first).toBeGreaterThanOrEqual(0);
  expect(trace).toBeGreaterThan(first);
  expect(second).toBeGreaterThan(trace);
  renderer.unmount();
});

test("the live streaming turn reserves the newest reply's action row", () => {
  const streaming = create(<M1AssistantStreaming text="Answer" />);
  const reserved = streaming.root.findByProps({ "data-testid": "m1-streaming-actions-space" });
  expect(reserved.props["aria-hidden"]).toBe("true");
  expect(String(reserved.props.className)).toContain("h-7");
  const bodies = streaming.root.findAll(
    (node) =>
      typeof node.type === "string" &&
      typeof node.props.className === "string" &&
      node.props.className.includes("markdown-body")
  );
  expect(bodies).toHaveLength(1);
  // The block-enter rule that hid each streamed top-level block on mount is
  // gone, so no live body carries a streaming-only class or animation hook.
  expect(String(bodies[0]?.props.className)).not.toContain("m1-streaming");

  // The stored newest reply's in-flow action row is the height this reserves.
  const stored = create(<M1AssistantMessage text="Answer" actionsInFlow />);
  const actions = stored.root.findByProps({ "data-testid": "m1-message-actions" });
  expect(actions).toBeDefined();
  streaming.unmount();
  stored.unmount();
});

test("the live streaming turn reserves only the phone row when the reply will have versions", () => {
  const streaming = create(<M1AssistantStreaming text="Answer" reservedActionRow="versions" />);
  const reserved = streaming.root.findByProps({ "data-testid": "m1-streaming-actions-space" });
  expect(String(reserved.props.className)).toContain("h-7");
  expect(String(reserved.props.className)).toContain("md:hidden");
  streaming.unmount();
});

test("thinking plays its reveal on open and swaps its label when the stretch settles", () => {
  const active = { text: "Half.", startedAt: FIRST_THOUGHT.startedAt, endedAt: null };
  const renderer = create(<M1AssistantStreaming text="" thinking={[active]} />);
  const toggle = thinkingToggles(renderer)[0] as ReactTestInstance;

  const labelOf = (tree: ReactTestRenderer) =>
    tree.root.findAll(
      (node) => typeof node.props.className === "string" && node.props.className.includes("m1-swap")
    )[0];

  expect(labelOf(renderer)).toBeDefined();
  const before = labelOf(renderer);

  act(() => {
    toggle.props.onClick();
  });
  expect(thinkingBody(renderer).parent?.props.className).toContain("m1-enter");

  act(() => {
    renderer.update(<M1AssistantStreaming text="" thinking={[FIRST_THOUGHT]} />);
  });
  const after = labelOf(renderer);
  expect(after).toBeDefined();
  expect(after).not.toBe(before);

  // A stored turn opening from history never plays the swap on mount.
  const stored = create(<M1AssistantMessage text="A reply" thinking={[FIRST_THOUGHT]} />);
  expect(labelOf(stored)).toBeUndefined();
  stored.unmount();
  renderer.unmount();
});

test("only a newly sent bubble carries the enter class", () => {
  const fresh = create(<M1UserMessage text="Just sent" enter />);
  const stored = create(<M1UserMessage text="From history" />);
  expect(fresh.root.findByProps({ "data-m1-bubble": true }).props.className).toContain("m1-enter");
  expect(stored.root.findByProps({ "data-m1-bubble": true }).props.className).not.toContain(
    "m1-enter"
  );
  fresh.unmount();
  stored.unmount();
});

test("assistant turns wrap spoken words only while their own target is active", () => {
  let tree!: ReactTestRenderer;
  act(() => {
    tree = create(
      <M1AssistantMessage text="One two three." messageId="msg-1" spokenTarget="voice" />
    );
  });
  const wordSpans = (renderer: ReactTestRenderer) =>
    renderer.root.findAll(
      (node) => typeof node.type === "string" && node.props["data-spoken-word"] !== undefined
    );

  expect(wordSpans(tree)).toHaveLength(0);
  expect(tree.root.findAllByType(M1MessageActions)[0]?.props.messageId).toBe("msg-1");

  act(() => {
    spokenHighlight.begin("someone-else");
  });
  expect(wordSpans(tree)).toHaveLength(0);

  act(() => {
    spokenHighlight.begin("msg-1");
    spokenHighlight.setWord("msg-1", 1);
  });
  expect(wordSpans(tree).map((node) => node.props["data-spoken-word"])).toEqual(["0", "1", "2"]);
  expect(wordSpans(tree).map((node) => textOf(node))).toEqual(["One", "two", "three"]);

  act(() => {
    spokenHighlight.end("msg-1");
  });
  expect(wordSpans(tree)).toHaveLength(0);

  act(() => {
    spokenHighlight.begin("voice");
  });
  expect(wordSpans(tree)).toHaveLength(3);

  act(() => {
    spokenHighlight.end("voice");
  });
  expect(wordSpans(tree)).toHaveLength(0);
  tree.unmount();
});

test("streaming turns accept the voice target and the stored message id", () => {
  let tree!: ReactTestRenderer;
  act(() => {
    tree = create(
      <M1AssistantStreaming text="Streaming reply" messageId="msg-1" spokenTarget="voice" />
    );
  });
  const wordSpans = () =>
    tree.root.findAll(
      (node) => typeof node.type === "string" && node.props["data-spoken-word"] !== undefined
    );

  expect(wordSpans()).toHaveLength(0);
  act(() => {
    spokenHighlight.begin("voice");
  });
  expect(wordSpans().map((node) => textOf(node))).toEqual(["Streaming", "reply"]);
  act(() => {
    spokenHighlight.end("voice");
  });
  expect(wordSpans()).toHaveLength(0);
  tree.unmount();
});

test("user turns pass their message id to the actions", () => {
  const tree = create(<M1UserMessage text="Question" messageId="user-1" />);
  expect(tree.root.findAllByType(M1MessageActions)[0]?.props.messageId).toBe("user-1");
  tree.unmount();
});

test("a user turn renders photos synced on its message row", () => {
  const attachment = {
    id: "attachment-1",
    type: "image/png" as const,
    name: "invoice.png",
    size: 8,
    description: "",
    data: "iVBORw0KGgo="
  };
  const tree = create(<M1UserMessage text="What is this?" attachments={[attachment]} />);
  const photos = tree.root.findAllByProps({ "data-testid": "m1-user-photo" });

  expect(photos).toHaveLength(1);
  expect(photos[0]?.props.src).toBe("data:image/png;base64,iVBORw0KGgo=");
  expect(photos[0]?.props.alt).toBe("invoice.png");
  tree.unmount();
});

const PHOTO_PNG =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgYGD4DwABBAEAX+XDSwAAAABJRU5ErkJggg==";

test("a sent photo is a button that opens its full-size viewer", async () => {
  const { indexedDB } = await import("fake-indexeddb");
  const { deleteMessagePhotos, resetPhotoCacheForTests, saveMessagePhotos } =
    await import("@/m1/photoStore");
  const photos = [
    {
      id: "photo-1",
      name: "invoice.png",
      type: "image/png" as const,
      size: 70,
      data: PHOTO_PNG
    },
    {
      id: "photo-2",
      name: "receipt.png",
      type: "image/png" as const,
      size: 70,
      data: PHOTO_PNG
    }
  ];
  resetPhotoCacheForTests();
  await saveMessagePhotos("msg-photo", photos, indexedDB);

  let renderer!: ReactTestRenderer;
  act(() => {
    renderer = create(<M1UserMessage text="Look at these" messageId="msg-photo" />);
  });
  const triggers = renderer.root.findAllByProps({ "data-testid": "m1-user-photo-button" });
  expect(triggers).toHaveLength(2);
  expect(triggers[0]!.type).toBe("button");
  expect(triggers[0]!.props["aria-label"]).toBe("View invoice.png larger");
  expect(renderer.root.findAllByProps({ "data-testid": "m1-media-viewer" })).toHaveLength(0);

  act(() => triggers[1]!.props.onClick());
  const viewer = renderer.root.findByProps({ "data-testid": "m1-media-viewer" });
  expect(viewer.props.role).toBe("dialog");
  const image = viewer.findByProps({ "data-testid": "m1-media-viewer-image" });
  expect(image.props.src).toBe(`data:image/png;base64,${PHOTO_PNG}`);
  expect(image.props.alt).toBe("receipt.png");
  expect(textOf(viewer)).toContain("Photo 2 of 2");

  await deleteMessagePhotos(["msg-photo"], indexedDB);
  act(() => renderer.unmount());
});
