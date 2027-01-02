import { afterEach, expect, test } from "bun:test";
import { Check } from "lucide-react";
import { act, create, type ReactTestInstance, type ReactTestRenderer } from "react-test-renderer";
import {
  createReadAloud as createEngine,
  type ReadAloudSynth,
  type ReadAloudUtteranceLike,
  type ReadAloudVoiceLike
} from "../voice";
import { spokenHighlight } from "../spoken/highlight";
import { M1MessageActions } from "./M1MessageActions";
import { M1ReadAloudAnnouncer } from "./M1ReadAloudAnnouncer";

const engines: { stop(): void }[] = [];

function createReadAloud(
  ...args: Parameters<typeof createEngine>
): ReturnType<typeof createEngine> {
  const engine = createEngine(...args);
  engines.push(engine);
  return engine;
}

afterEach(() => {
  for (const engine of engines.splice(0)) engine.stop();
});

function textOf(node: ReactTestInstance): string {
  return node.children.map((child) => (typeof child === "string" ? child : textOf(child))).join("");
}

const LOCAL_VOICE: ReadAloudVoiceLike = { name: "Local voice", lang: "en-US", localService: true };

/**
 * A stand-in for the platform speech queue. Utterances never finish on their
 * own, so a test holds read-aloud open and looks at what the control does to it.
 */
function fakeSpeech(voices: readonly ReadAloudVoiceLike[] = [LOCAL_VOICE]) {
  const spoken: ReadAloudUtteranceLike[] = [];
  let cancels = 0;

  const synth: ReadAloudSynth = {
    createUtterance(text) {
      return { text, lang: "", voice: null, rate: 0, onend: null, onerror: null };
    },
    speak(utterance) {
      spoken.push(utterance);
      // A real synthesiser reports playback start; the engine begins its
      // highlight and word clock from that event.
      utterance.onstart?.();
    },
    cancel() {
      cancels += 1;
    },
    getVoices() {
      return voices;
    }
  };

  return { synth, spoken, cancels: () => cancels };
}

function statusText(renderer: ReactTestRenderer): string {
  return textOf(renderer.root.findByProps({ role: "status" }));
}

test("copying reports Copied, keeps the accessible name, and clears after the timeout", async () => {
  let copied = "";
  let renderer!: ReactTestRenderer;

  await act(async () => {
    renderer = create(
      <M1MessageActions
        text={"raw **markdown**"}
        writeText={async (text) => {
          copied = text;
        }}
        timeoutMs={10}
      />
    );
  });

  const button = renderer.root.findByProps({ "data-testid": "m1-copy-message" });
  expect(button.props["aria-label"]).toBe("Copy message");

  await act(async () => {
    button.props.onClick();
    await Promise.resolve();
  });

  expect(copied).toBe("raw **markdown**");
  expect(statusText(renderer)).toBe("Copied");

  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 30));
  });

  expect(statusText(renderer)).toBe("");
  renderer.unmount();
});

test("a rejected write reports Couldn't copy without throwing", async () => {
  let renderer!: ReactTestRenderer;

  await act(async () => {
    renderer = create(
      <M1MessageActions
        text="private words"
        writeText={async () => Promise.reject(new Error("no"))}
      />
    );
  });

  await act(async () => {
    renderer.root.findByProps({ "data-testid": "m1-copy-message" }).props.onClick();
    await Promise.resolve();
  });

  expect(statusText(renderer)).toBe("Couldn't copy");
  expect(renderer.root.findByProps({ "data-testid": "m1-copy-message" }).props["aria-label"]).toBe(
    "Copy message"
  );
  renderer.unmount();
});

test("a coarse pointer opens the actions from the turn's reveal state, not a media rule", () => {
  const renderer = create(<M1MessageActions text="touch" />);
  const row = renderer.root.findByProps({ "data-testid": "m1-message-actions" });
  const button = renderer.root.findByProps({ "data-testid": "m1-copy-message" });

  // A phone has no hover, so the row used to paint permanently. The turn root
  // now writes `data-revealed` on a tap; nothing falls back to a media rule.
  expect(row.props.className).not.toContain("[@media(hover:none)]");
  expect(button.props.className).not.toContain("[@media(hover:none)]");
  expect(row.props.className).toContain("pointer-events-none");
  expect(row.props.className).toContain("group-data-[revealed=true]/turn:pointer-events-auto");
  expect(button.props.className).toContain("opacity-0");
  expect(button.props.className).toContain("group-data-[revealed=true]/turn:opacity-100");
  // Hidden is opacity and pointer-events only: the control stays a button.
  expect(button.props.type).toBe("button");
  expect(button.props.className).not.toContain("hidden");
  renderer.unmount();
});

test("hovering the turn makes the painted row clickable on a fine pointer", () => {
  const renderer = create(<M1MessageActions text="A prompt" />);
  const row = renderer.root.findByProps({ "data-testid": "m1-message-actions" });
  expect(row.props.className).toContain("group-hover/turn:pointer-events-auto");
  expect(row.props.className).toContain("group-hover/turn:translate-y-0");
  renderer.unmount();
});

test("keyboard focus into the turn paints the row, pointer focus does not", () => {
  const renderer = create(<M1MessageActions text="A reply" />);
  const row = renderer.root.findByProps({ "data-testid": "m1-message-actions" });
  expect(row.props.className).toContain("group-has-[:focus-visible]/turn:opacity-100");
  expect(row.props.className).toContain("group-has-[:focus-visible]/turn:pointer-events-auto");
  expect(row.props.className).not.toContain("group-focus-within/turn:opacity-100");
  renderer.unmount();
});

/* -------------------------------------------------------------------------- */
/* Regenerate — a second version of the same answer                           */
/* -------------------------------------------------------------------------- */

/** The host `<button>`, not the `M1IconButton` wrapper that carries the props. */
const regenerators = (renderer: ReactTestRenderer): ReactTestInstance[] =>
  renderer.root.findAll(
    (node) => node.type === "button" && node.props["data-testid"] === "m1-regenerate-reply"
  );

test("a reply offers a named, keyboard-reachable regenerate control", () => {
  const presses: number[] = [];
  const renderer = create(
    <M1MessageActions text="A first answer" onRegenerate={() => presses.push(1)} />
  );

  expect(regenerators(renderer)).toHaveLength(1);
  const control = regenerators(renderer)[0]!;
  expect(control.props["aria-label"]).toBe("Regenerate reply");
  // A real button: Tab reaches it and Enter or Space presses it.
  expect(control.props.type).toBe("button");
  expect(control.props.disabled).toBe(false);
  // M1IconButton's 44px hit area, independent of the 28px picture.
  expect(control.props.className).toContain("after:h-11");
  expect(control.props.className).toContain("after:w-11");

  act(() => control.props.onClick());
  expect(presses).toHaveLength(1);
  renderer.unmount();
});

test("a turn with nothing to regenerate carries no control", () => {
  const renderer = create(<M1MessageActions text="A prompt" />);
  expect(regenerators(renderer)).toHaveLength(0);
  renderer.unmount();
});

test("revealed keeps every action painted and clickable for a failure note", () => {
  const renderer = create(<M1MessageActions text="A reply" onRegenerate={() => {}} revealed />);

  const row = renderer.root.findByProps({ "data-testid": "m1-message-actions" });
  expect(row.props.className).toContain("pointer-events-auto");

  const buttons = renderer.root.findAll(
    (node) =>
      node.type === "button" &&
      ["m1-copy-message", "m1-read-aloud", "m1-regenerate-reply"].includes(
        node.props["data-testid"]
      )
  );
  expect(buttons).toHaveLength(3);
  for (const button of buttons) expect(button.props.className).toContain("opacity-100");

  renderer.unmount();
});

test("regenerate is a made disabled state while a reply is in the way", () => {
  const presses: number[] = [];
  const renderer = create(
    <M1MessageActions
      text="A first answer"
      onRegenerate={() => presses.push(1)}
      regenerateDisabled
    />
  );

  const control = regenerators(renderer)[0]!;
  expect(control.props.disabled).toBe(true);
  // The name does not change with the state, and the control keeps its place:
  // an absent control would read as a layout bug, not as a refusal.
  expect(control.props["aria-label"]).toBe("Regenerate reply");
  expect(presses).toHaveLength(0);
  renderer.unmount();
});

test("a missing clipboard is an error state, not a crash", async () => {
  let renderer!: ReactTestRenderer;

  await act(async () => {
    renderer = create(<M1MessageActions text="no clipboard" />);
  });

  await act(async () => {
    renderer.root.findByProps({ "data-testid": "m1-copy-message" }).props.onClick();
    await Promise.resolve();
    await Promise.resolve();
  });

  expect(statusText(renderer)).toBe("Couldn't copy");
  renderer.unmount();
});

/* -------------------------------------------------------------------------- */
/* Read aloud — the control and the chat's one live region                    */
/* -------------------------------------------------------------------------- */

/** The host `<button>`, not the `M1IconButton` wrapper that carries the props. */
const speakers = (renderer: ReactTestRenderer): ReactTestInstance[] =>
  renderer.root.findAll(
    (node) => node.type === "button" && node.props["data-testid"] === "m1-read-aloud"
  );

const speaker = (renderer: ReactTestRenderer): ReactTestInstance => speakers(renderer)[0]!;

test("the speaker is a pressed toggle whose name never changes", () => {
  const platform = fakeSpeech();
  const engine = createReadAloud(() => platform.synth);
  let renderer!: ReactTestRenderer;
  act(() => {
    renderer = create(<M1MessageActions text="One. Two." engine={engine} />);
  });

  expect(speaker(renderer).props["aria-label"]).toBe("Read aloud");
  expect(speaker(renderer).props["aria-pressed"]).toBe(false);
  // The name is text inside the button, not only `aria-label`: Android's
  // accessibility tree drops `aria-label` on a pressed toggle, and text
  // content is what reaches it. This fails if the hidden span is removed.
  expect(textOf(speaker(renderer))).toBe("Read aloud");
  // M1IconButton's 44px hit area, independent of the 28px picture.
  expect(speaker(renderer).props.className).toContain("after:h-11");

  act(() => speaker(renderer).props.onClick());

  expect(platform.spoken[0]?.text).toBe("One.");
  expect(speaker(renderer).props["aria-pressed"]).toBe(true);
  expect(speaker(renderer).props["aria-label"]).toBe("Read aloud");
  expect(textOf(speaker(renderer))).toBe("Read aloud");
  expect(speaker(renderer).props.disabled).toBe(false);

  act(() => speaker(renderer).props.onClick());

  expect(platform.cancels()).toBeGreaterThan(0);
  expect(speaker(renderer).props["aria-pressed"]).toBe(false);
  expect(speaker(renderer).props["aria-label"]).toBe("Read aloud");
  expect(textOf(speaker(renderer))).toBe("Read aloud");
  renderer.unmount();
});

test("starting another message moves the speaker and stops the first", () => {
  const platform = fakeSpeech();
  const engine = createReadAloud(() => platform.synth);
  let renderer!: ReactTestRenderer;
  act(() => {
    renderer = create(
      <>
        <M1MessageActions text="First reply." engine={engine} />
        <M1MessageActions text="Second reply." engine={engine} />
      </>
    );
  });

  expect(speakers(renderer)).toHaveLength(2);

  act(() => speakers(renderer)[0]?.props.onClick());
  expect(speakers(renderer)[0]?.props["aria-pressed"]).toBe(true);
  expect(speakers(renderer)[1]?.props["aria-pressed"]).toBe(false);

  act(() => speakers(renderer)[1]?.props.onClick());
  expect(speakers(renderer)[0]?.props["aria-pressed"]).toBe(false);
  expect(speakers(renderer)[1]?.props["aria-pressed"]).toBe(true);
  expect(platform.spoken.map((utterance) => utterance.text)).toEqual([
    "First reply.",
    "Second reply."
  ]);
  renderer.unmount();
});

test("a message with nothing speakable disables the speaker", () => {
  const platform = fakeSpeech();
  const engine = createReadAloud(() => platform.synth);

  let codeOnly!: ReactTestRenderer;
  act(() => {
    codeOnly = create(<M1MessageActions text={"```\nonly code\n```"} engine={engine} />);
  });
  expect(speaker(codeOnly).props.disabled).toBe(true);
  expect(speaker(codeOnly).props["aria-label"]).toBe("Read aloud");
  // Disabling the control must not take its name with it.
  expect(textOf(speaker(codeOnly))).toBe("Read aloud");
  codeOnly.unmount();

  let prose!: ReactTestRenderer;
  act(() => {
    prose = create(<M1MessageActions text="A spoken sentence." engine={engine} />);
  });
  expect(speaker(prose).props.disabled).toBe(false);
  prose.unmount();
});

test("unmounting the row that is speaking stops it", () => {
  const platform = fakeSpeech();
  const engine = createReadAloud(() => platform.synth);
  let renderer!: ReactTestRenderer;
  act(() => {
    renderer = create(<M1MessageActions text="A reply worth hearing." engine={engine} />);
  });

  act(() => speaker(renderer).props.onClick());
  expect(engine.snapshot().state).toBe("speaking");

  act(() => renderer.unmount());
  expect(engine.snapshot()).toMatchObject({ state: "idle", messageId: null, status: "stopped" });
});

test("a supplied message id is the read-aloud and highlight target", () => {
  const platform = fakeSpeech();
  const engine = createReadAloud(() => platform.synth);
  let renderer!: ReactTestRenderer;
  act(() => {
    renderer = create(
      <M1MessageActions text="A reply worth hearing." engine={engine} messageId="turn-7" />
    );
  });

  act(() => speaker(renderer).props.onClick());
  expect(engine.snapshot().messageId).toBe("turn-7");
  expect(spokenHighlight.snapshot()).toEqual({ targetId: "turn-7", word: 0 });
  expect(speaker(renderer).props["aria-pressed"]).toBe(true);

  act(() => speaker(renderer).props.onClick());
  expect(spokenHighlight.snapshot().targetId).toBeNull();
  renderer.unmount();
});

test("one live region announces what started and changes with the message", () => {
  const platform = fakeSpeech();
  const engine = createReadAloud(() => platform.synth);
  let renderer!: ReactTestRenderer;
  act(() => {
    renderer = create(<M1ReadAloudAnnouncer engine={engine} />);
  });
  const region = renderer.root.findByProps({ "data-testid": "m1-read-aloud-announcement" });

  expect(region.props.role).toBe("status");
  expect(region.props.className).toContain("m1-sr-only");
  expect(textOf(region)).toBe("");

  act(() => engine.speak({ messageId: "reply-1", text: "First reply." }));
  const first = textOf(renderer.root.findByProps({ "data-testid": "m1-read-aloud-announcement" }));
  expect(first).toContain("First reply.");

  act(() => engine.speak({ messageId: "reply-2", text: "Second reply." }));
  const second = textOf(renderer.root.findByProps({ "data-testid": "m1-read-aloud-announcement" }));
  expect(second).toContain("Second reply.");
  expect(second).not.toBe(first);

  renderer.unmount();
});

/* -------------------------------------------------------------------------- */
/* Branch — a new chat from this turn                                        */
/* -------------------------------------------------------------------------- */

const branchers = (renderer: ReactTestRenderer): ReactTestInstance[] =>
  renderer.root.findAll(
    (node) => node.type === "button" && node.props["data-testid"] === "m1-branch-message"
  );

test("the branch control is a named button with a stable accessible name", () => {
  const presses: number[] = [];
  const renderer = create(<M1MessageActions text="A prompt" onBranch={() => presses.push(1)} />);

  expect(branchers(renderer)).toHaveLength(1);
  const control = branchers(renderer)[0]!;
  expect(control.props["aria-label"]).toBe("Continue in a new thread");
  expect(control.props.title).toBe("Continue in a new thread");
  expect(control.props.type).toBe("button");
  expect(control.props.disabled).toBe(false);
  // The 28px picture keeps its 44px target through the after pseudo-element.
  expect(control.props.className).toContain("h-7");
  expect(control.props.className).toContain("after:-inset-2");

  act(() => control.props.onClick());
  expect(presses).toHaveLength(1);
  renderer.unmount();
});

test("an existing branch count is in the title, the name, and reveals with the row", () => {
  const renderer = create(<M1MessageActions text="A prompt" onBranch={() => {}} branchCount={2} />);

  const control = branchers(renderer)[0]!;
  expect(control.props["aria-label"]).toBe("Continue in a new thread");
  expect(control.props.title).toBe("Continue in a new thread (2 versions from this message)");
  // The count is not painted at rest: it shares the row's reveal, so one turn
  // can be open without a second control left on screen.
  expect(control.props.className).toContain("opacity-0");
  expect(control.props.className).toContain("group-data-[revealed=true]/turn:opacity-100");
  expect(textOf(renderer.root.findByProps({ "data-testid": "m1-branch-message-count" }))).toBe("2");

  renderer.unmount();
});

test("branching is refused as a made disabled state while a reply is in the way", () => {
  const presses: number[] = [];
  const renderer = create(
    <M1MessageActions text="A prompt" onBranch={() => presses.push(1)} branchingDisabled />
  );

  const control = branchers(renderer)[0]!;
  expect(control.props.disabled).toBe(true);
  expect(control.props.className).toContain("disabled:text-m1-disabled-ink");
  expect(presses).toHaveLength(0);
  renderer.unmount();
});

test("a turn with no branch action carries no branch control", () => {
  const renderer = create(<M1MessageActions text="A prompt" />);
  expect(branchers(renderer)).toHaveLength(0);
  renderer.unmount();
});

test("copy presses, confirms, and the branch control presses", async () => {
  let renderer!: ReactTestRenderer;
  await act(async () => {
    renderer = create(
      <M1MessageActions
        text="A prompt"
        writeText={async () => {}}
        onBranch={() => {}}
        branchCount={1}
      />
    );
  });

  const copy = renderer.root.findByProps({ "data-testid": "m1-copy-message" });
  expect(copy.props.className).toContain("m1-press-icon");
  expect(copy.props.className).not.toContain("active:scale-");

  await act(async () => {
    copy.props.onClick();
    await Promise.resolve();
  });
  expect(renderer.root.findByType(Check).props.className).toContain("m1-confirm");

  const branch = renderer.root.findByProps({ "data-testid": "m1-branch-message" });
  expect(branch.props.className).toContain("m1-press");
  expect(branch.props.className).not.toContain("active:scale-");
  renderer.unmount();
});

test("a locked read-aloud control is inert and shows the Pro hint", () => {
  const platform = fakeSpeech();
  const engine = createReadAloud(() => platform.synth);
  let renderer!: ReactTestRenderer;
  act(() => {
    renderer = create(
      <M1MessageActions
        text="A reply worth hearing."
        engine={engine}
        readAloudLocked
        readAloudHint="Voice comes with Pro"
      />
    );
  });
  const control = speaker(renderer);
  expect(control.props.disabled).toBe(true);
  expect(control.props["aria-disabled"]).toBe(true);
  expect(control.props.title).toBe("Voice comes with Pro");
  act(() => control.props.onClick());
  expect(platform.spoken).toHaveLength(0);
  expect(engine.snapshot().state).toBe("idle");
  renderer.unmount();
});

test("a downgrade stops read-aloud already in flight", () => {
  const platform = fakeSpeech();
  const engine = createReadAloud(() => platform.synth);
  let renderer!: ReactTestRenderer;
  act(() => {
    renderer = create(<M1MessageActions text="A reply worth hearing." engine={engine} />);
  });
  act(() => speaker(renderer).props.onClick());
  expect(engine.snapshot().state).toBe("speaking");
  act(() => {
    renderer.update(
      <M1MessageActions
        text="A reply worth hearing."
        engine={engine}
        readAloudLocked
        readAloudHint="Voice comes with Pro"
      />
    );
  });
  expect(engine.snapshot().state).toBe("idle");
  renderer.unmount();
});

test("a read-aloud usage denial maps to the Pro hint, not a sign-out", () => {
  const platform = fakeSpeech();
  const engine = createReadAloud(() => platform.synth);
  let renderer!: ReactTestRenderer;
  act(() => {
    renderer = create(<M1MessageActions text="A reply worth hearing." engine={engine} />);
  });
  act(() => speaker(renderer).props.onClick());
  act(() => {
    platform.spoken[0]?.onerror?.({ error: "usage_denied" });
  });
  expect(engine.snapshot().status).toBe("plan-required");
  expect(engine.snapshot().state).toBe("idle");
  expect(speaker(renderer).props["aria-pressed"]).toBe(false);
  renderer.unmount();
});

test("a native read-aloud plan code maps to the Pro hint", () => {
  for (const code of ["tts-plan-required", "plan-required"]) {
    const platform = fakeSpeech();
    const engine = createReadAloud(() => platform.synth);
    let renderer!: ReactTestRenderer;
    act(() => {
      renderer = create(<M1MessageActions text="A reply worth hearing." engine={engine} />);
    });
    act(() => speaker(renderer).props.onClick());
    act(() => {
      platform.spoken[0]?.onerror?.({ error: code });
    });
    expect(engine.snapshot().status).toBe("plan-required");
    expect(engine.snapshot().state).toBe("idle");
    renderer.unmount();
  }
});

test("a read-aloud auth denial maps to entitlement, not the Pro plan hint", () => {
  const platform = fakeSpeech();
  const engine = createReadAloud(() => platform.synth);
  let renderer!: ReactTestRenderer;
  act(() => {
    renderer = create(<M1MessageActions text="A reply worth hearing." engine={engine} />);
  });
  act(() => speaker(renderer).props.onClick());
  act(() => {
    platform.spoken[0]?.onerror?.({ error: "entitlement_required" });
  });
  expect(engine.snapshot().status).toBe("entitlement");
  expect(engine.snapshot().state).toBe("idle");
  expect(speaker(renderer).props["aria-pressed"]).toBe(false);
  renderer.unmount();
});

test("a read-aloud sink outage maps to a retryable unavailable state", () => {
  const platform = fakeSpeech();
  const engine = createReadAloud(() => platform.synth);
  let renderer!: ReactTestRenderer;
  act(() => {
    renderer = create(<M1MessageActions text="A reply worth hearing." engine={engine} />);
  });
  act(() => speaker(renderer).props.onClick());
  act(() => {
    platform.spoken[0]?.onerror?.({ error: "usage_sink_unavailable" });
  });
  expect(engine.snapshot().status).toBe("unavailable");
  expect(engine.snapshot().state).toBe("idle");
  renderer.unmount();
});
