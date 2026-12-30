import { describe, expect, test } from "bun:test";
import { act, create, type ReactTestInstance, type ReactTestRenderer } from "react-test-renderer";

import { M1VoiceMode } from "./M1VoiceMode";
import type { VoiceLoopState } from "../voiceLoop";

const ERROR = "Voice mode needs the on-device voice, and this device doesn't have it.";

function surface(overrides: Partial<Parameters<typeof M1VoiceMode>[0]> = {}): ReactTestRenderer {
  return create(
    <M1VoiceMode
      state="listening"
      error={null}
      level={null}
      onStop={() => {}}
      onInterrupt={() => {}}
      {...overrides}
    />
  );
}

function text(instance: ReactTestInstance): string {
  return instance.children
    .map((child) => (typeof child === "string" ? child : text(child)))
    .join(" ")
    .replace(/\s+/g, " ")
    .trim();
}

function button(tree: ReactTestRenderer, label: string): ReactTestInstance | undefined {
  return tree.root.findAllByType("button").find((node) => node.props["aria-label"] === label);
}

function byTestId(tree: ReactTestRenderer, id: string): ReactTestInstance {
  return tree.root.findByProps({ "data-testid": id });
}

/** Every state the surface can be in, and the sentence it says in each. */
const STATES = [
  ["listening", "Listening", "End voice mode"],
  ["transcribing", "Hearing you", "End voice mode"],
  ["thinking", "Thinking", "End voice mode"],
  ["speaking", "Speaking", "Stop the reply"]
] as const;

describe("the surface states where the turn is", () => {
  for (const [state, copy, label] of STATES) {
    test(`${state} is one sentence and one named control`, () => {
      const tree = surface({ state });
      expect(byTestId(tree, "m1-voice-mode").props["data-state"]).toBe(state);
      expect(text(byTestId(tree, "m1-voice-mode-copy"))).toBe(copy);
      // The public-name contract: what the circle does, not what the state is.
      expect(button(tree, label)).toBeDefined();
      tree.unmount();
    });
  }

  test("off with nothing to report draws nothing", () => {
    // Every exit lands here. The mode ending is the screen returning to the
    // chat, not a surface that says the mode is over.
    const tree = surface({ state: "off" });
    expect(tree.toJSON()).toBeNull();
    tree.unmount();
  });

  test("off with an error holds still and says what happened", () => {
    const tree = surface({ state: "off", error: ERROR });
    expect(text(byTestId(tree, "m1-voice-mode-copy"))).toBe("Voice mode stopped");
    expect(text(byTestId(tree, "m1-voice-mode-error"))).toBe(ERROR);
    // There is no mode to end any more, so the same circle closes the surface.
    expect(button(tree, "Close voice mode")).toBeDefined();
    // The ring is still drawn, and it is the one state that does not move: the
    // failure is a held shape rather than a pulse.
    const ring = byTestId(tree, "m1-voice-mode-ring");
    // Named explicitly, so a future ring that carried a motion class would fail
    // here rather than pass because no class is called `m1-voice…`.
    expect(String(ring.props.className)).toContain("border-m1-line-strong");
    expect(String(ring.props.className)).not.toMatch(/animate-|m1-voice-(?:breathe|turn|speak)/);
    tree.unmount();
  });

  test("the orb sits in the column and never covers the window", () => {
    const tree = surface({ state: "listening" });
    const root = byTestId(tree, "m1-voice-mode");
    const layout = String(root.props.className);
    // No fixed geometry and no full-window inset: the orb is a row above the
    // composer, so the conversation, the sidebar and the composer stay visible
    // and usable underneath it.
    expect(layout).not.toContain("fixed");
    expect(layout).not.toContain("inset-0");
    expect(layout).not.toContain("absolute");
    // And it is not portalled, so it cannot escape the column it was placed in.
    expect(root.props["data-m1-portal"]).toBeUndefined();
    tree.unmount();
  });

  test("the orb is phone-sized, so it cannot reach the composer's controls", () => {
    const tree = surface({ state: "listening" });
    // 56px on a phone, 64px from `md` up: a mark above the sheet, not a screen.
    const orb = button(tree, "End voice mode");
    expect(String(orb?.props.className)).toContain("h-14");
    expect(String(orb?.props.className)).toContain("md:h-16");
    tree.unmount();
  });

  test("a muted microphone is said, and is not Listening", () => {
    const tree = surface({ state: "listening", muted: true });
    expect(byTestId(tree, "m1-voice-mode").props["data-muted"]).toBe("");
    expect(text(byTestId(tree, "m1-voice-mode-copy"))).toBe("Microphone muted");
    expect(text(byTestId(tree, "m1-voice-mode-announcement"))).toBe(
      "Voice mode. Microphone muted."
    );
    // The orb still ends the mode; muting is the composer's control, not this.
    expect(button(tree, "End voice mode")).toBeDefined();
    tree.unmount();
  });
  test("a pending permission overrides Thinking and mute", () => {
    const tree = surface({ state: "thinking", muted: true, permissionPending: true });
    expect(byTestId(tree, "m1-voice-mode").props["data-state"]).toBe("thinking");
    expect(text(byTestId(tree, "m1-voice-mode-copy"))).toBe("Permission needed");
    expect(text(byTestId(tree, "m1-voice-mode-announcement"))).toBe(
      "Voice mode. Permission needed."
    );
    expect(tree.root.findAllByType("button")).toHaveLength(1);
    const live = tree.root.findAll(
      (node) => node.props.role === "status" || node.props["aria-live"] !== undefined
    );
    expect(live).toHaveLength(1);
    tree.unmount();
  });

  test("a pending permission keeps its error sentence after the state", () => {
    const tree = surface({ state: "thinking", error: ERROR, permissionPending: true });
    expect(text(byTestId(tree, "m1-voice-mode-copy"))).toBe("Permission needed");
    expect(text(byTestId(tree, "m1-voice-mode-announcement"))).toBe(
      `Voice mode. Permission needed. ${ERROR}`
    );
    expect(text(byTestId(tree, "m1-voice-mode-error"))).toBe(ERROR);
    tree.unmount();
  });
});

describe("exactly one control, and it is the circle", () => {
  const every: Array<{ state: VoiceLoopState; error?: string }> = [
    { state: "listening" },
    { state: "transcribing" },
    { state: "thinking" },
    { state: "speaking" },
    { state: "off", error: ERROR }
  ];

  for (const entry of every) {
    test(`${entry.state} has no second stop`, () => {
      const tree = surface({ state: entry.state, error: entry.error ?? null });
      expect(tree.root.findAllByType("button")).toHaveLength(1);
      expect(tree.root.findAllByType("input")).toHaveLength(0);
      expect(tree.root.findAllByType("textarea")).toHaveLength(0);
      tree.unmount();
    });
  }

  test("the circle interrupts while speaking and ends the mode otherwise", () => {
    let stops = 0;
    let interrupts = 0;

    const speaking = surface({
      state: "speaking",
      onStop: () => (stops += 1),
      onInterrupt: () => (interrupts += 1)
    });
    button(speaking, "Stop the reply")?.props.onClick();
    expect(interrupts).toBe(1);
    expect(stops).toBe(0);
    speaking.unmount();

    const listening = surface({
      state: "listening",
      onStop: () => (stops += 1),
      onInterrupt: () => (interrupts += 1)
    });
    button(listening, "End voice mode")?.props.onClick();
    expect(stops).toBe(1);
    expect(interrupts).toBe(1);
    listening.unmount();
  });
});

describe("the waves are a measurement", () => {
  test("no level means no waveform", () => {
    const tree = surface({ state: "listening", level: null });
    expect(
      byTestId(tree, "m1-voice-mode").findAllByProps({ "data-testid": "m1-voice-mode-wave" })
    ).toHaveLength(0);
    tree.unmount();
  });

  test("a measured zero draws no waveform either", () => {
    const tree = surface({ state: "listening", level: 0 });
    expect(tree.root.findAllByProps({ "data-testid": "m1-voice-mode-bar" })).toHaveLength(0);
    tree.unmount();
  });

  test("a measured level draws bars from that number", () => {
    const quiet = surface({ state: "listening", level: 0.2 });
    const loud = surface({ state: "listening", level: 0.9 });
    const heights = (tree: ReactTestRenderer): number[] =>
      tree.root
        .findAllByProps({ "data-testid": "m1-voice-mode-bar" })
        .map((bar) => Number(/scaleY\(([\d.]+)\)/.exec(String(bar.props.style.transform))?.[1]));

    const quietHeights = heights(quiet);
    const loudHeights = heights(loud);
    expect(quietHeights).toHaveLength(5);
    expect(loudHeights).toHaveLength(5);
    // Every bar of a louder measurement is taller than the same bar of a
    // quieter one, and the row is shaped by the weights rather than flat.
    for (let index = 0; index < 5; index += 1) {
      expect(loudHeights[index]!).toBeGreaterThan(quietHeights[index]!);
    }
    expect(loudHeights[2]).toBeGreaterThan(loudHeights[0]!);
    quiet.unmount();
    loud.unmount();
  });

  test("the bars do not animate on their own", () => {
    const tree = surface({ state: "listening", level: 0.5 });
    for (const bar of tree.root.findAllByProps({ "data-testid": "m1-voice-mode-bar" })) {
      // A class-driven loop would move this bar in a silent room. The only
      // thing that may move it is the level, so it carries no animation class.
      expect(String(bar.props.className)).not.toContain("m1-voice");
      expect(bar.props.style.animation).toBeUndefined();
    }
    tree.unmount();
  });

  test("a level is not drawn when the mode is not listening", () => {
    for (const state of ["thinking", "speaking", "transcribing"] as const) {
      const tree = surface({ state, level: 0.7 });
      expect(tree.root.findAllByProps({ "data-testid": "m1-voice-mode-bar" })).toHaveLength(0);
      tree.unmount();
    }
  });
});

describe("the measured wave is driven outside React", () => {
  type FakeNode = {
    readonly style: Record<string, string>;
    readonly dataset: Record<string, string>;
  };

  function manualClock() {
    let queued: (() => void) | null = null;
    let scheduled = 0;
    return {
      schedule: (run: () => void): (() => void) => {
        queued = run;
        scheduled += 1;
        return () => {
          if (queued === run) queued = null;
        };
      },
      scheduled: () => scheduled,
      step: async (): Promise<void> => {
        const run = queued;
        queued = null;
        await act(async () => {
          run?.();
        });
      }
    };
  }

  test("a live source paints the bars directly and mounts them only at sound", async () => {
    const clock = manualClock();
    const nodes: FakeNode[] = [];
    let sample: number | null = null;
    let tree!: ReactTestRenderer;
    await act(async () => {
      tree = create(
        <M1VoiceMode
          state="listening"
          error={null}
          level={null}
          levelActive
          levelRead={() => sample}
          scheduleFrame={clock.schedule}
          onStop={() => {}}
          onInterrupt={() => {}}
        />,
        {
          createNodeMock: () => {
            const node = { style: {}, dataset: {} };
            nodes.push(node);
            return node;
          }
        }
      );
    });

    expect(tree.root.findAllByProps({ "data-testid": "m1-voice-mode-wave" })).toHaveLength(0);

    sample = 0.4;
    await clock.step();
    const wave = tree.root.findByProps({ "data-testid": "m1-voice-mode-wave" });
    const mounted = Number(wave.props["data-level"]);
    expect(mounted).toBeGreaterThan(0);
    expect(mounted).toBeLessThan(0.4);
    expect(tree.root.findAllByProps({ "data-testid": "m1-voice-mode-bar" })).toHaveLength(5);
    const waveNode = nodes.filter((node) => node.dataset.level !== undefined)[0];
    expect(Number(waveNode?.dataset.level)).toBeCloseTo(mounted, 2);
    const heights = (): number[] =>
      nodes
        .filter((node) => typeof node.style.transform === "string")
        .map((node) => Number(/scaleY\(([\d.]+)\)/.exec(node.style.transform ?? "")?.[1]));
    const before = heights();
    expect(before).toHaveLength(5);

    // A louder frame moves the real nodes without a React render: the element
    // props stay at the value they mounted with while the DOM style advances.
    sample = 0.8;
    await clock.step();
    const stepped = Number(waveNode?.dataset.level);
    expect(stepped).toBeGreaterThan(mounted);
    expect(stepped).toBeLessThan(0.8);
    const after = heights();
    for (let index = 0; index < 5; index += 1) {
      expect(after[index]!).toBeGreaterThan(before[index]!);
    }
    expect(wave.props["data-level"]).toBe(mounted.toFixed(2));

    sample = null;
    await clock.step();
    expect(tree.root.findAllByProps({ "data-testid": "m1-voice-mode-wave" })).toHaveLength(0);

    tree.unmount();
    const count = clock.scheduled();
    expect(count).toBeGreaterThan(0);
  });
});

describe("the state is readable without motion", () => {
  for (const [state, copy, label] of STATES) {
    test(`${state} says itself in words`, () => {
      const tree = surface({ state });
      // The movement is decorative: no ring is announced, and the state is a
      // sentence plus the button's name. Reduced motion removes the pulse; it
      // cannot remove this.
      for (const ring of tree.root.findAll((node) => node.props["aria-hidden"] === "true")) {
        expect(["button", "span", "svg"]).toContain(
          typeof ring.type === "string" ? ring.type : "button"
        );
      }
      expect(text(tree.root)).toContain(copy);
      expect(button(tree, label)).toBeDefined();
      tree.unmount();
    });
  }

  test("one live region announces the state, once", () => {
    const tree = surface({ state: "thinking" });
    const live = tree.root.findAll(
      (node) => node.props.role === "status" || node.props["aria-live"] !== undefined
    );
    expect(live).toHaveLength(1);
    expect(live[0]?.props.role).toBe("status");
    expect(live[0]?.props["aria-live"]).toBe("polite");
    expect(text(live[0]!)).toBe("Voice mode. Thinking.");
    tree.unmount();
  });
});

describe("the surface never shows the conversation", () => {
  test("there is no transcript, field, or message text", () => {
    const tree = surface({ state: "thinking" });
    expect(tree.root.findAll((node) => node.props.role === "log")).toHaveLength(0);
    expect(tree.root.findAllByType("textarea")).toHaveLength(0);
    expect(byTestId(tree, "m1-voice-mode").findAllByProps({ role: "textbox" })).toHaveLength(0);
    // Its whole text is the state line: no turn, no draft, nothing quoted.
    expect(text(tree.root).replace(/^Voice mode\.[^.]*\.\s*/, "")).toBe("Thinking");
    tree.unmount();
  });
});

describe("Escape leaves the mode", () => {
  test("the key closes the surface once", async () => {
    const listeners = new Set<(event: KeyboardEvent) => void>();
    const stub = {
      activeElement: null,
      addEventListener: (type: string, listener: (event: KeyboardEvent) => void) => {
        if (type === "keydown") listeners.add(listener);
      },
      removeEventListener: (type: string, listener: (event: KeyboardEvent) => void) => {
        if (type === "keydown") listeners.delete(listener);
      }
    };
    const previous = Object.getOwnPropertyDescriptor(globalThis, "document");
    Object.defineProperty(globalThis, "document", { configurable: true, value: stub });
    try {
      let stops = 0;
      let prevented = 0;
      let tree!: ReactTestRenderer;
      await act(async () => {
        tree = surface({ onStop: () => (stops += 1) });
      });
      expect(listeners.size).toBe(1);
      await act(async () => {
        for (const listener of [...listeners]) {
          listener({
            key: "Escape",
            preventDefault: () => (prevented += 1)
          } as unknown as KeyboardEvent);
        }
      });
      expect(stops).toBe(1);
      expect(prevented).toBe(1);
      await act(async () => {
        tree.unmount();
      });
      // The surface takes its listener with it: a closed mode cannot answer a
      // key that is meant for the chat.
      expect(listeners.size).toBe(0);
    } finally {
      if (previous === undefined) delete (globalThis as { document?: unknown }).document;
      else Object.defineProperty(globalThis, "document", previous);
    }
  });
});
