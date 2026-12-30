import { describe, expect, test } from "bun:test";
import { act, create, type ReactTestInstance, type ReactTestRenderer } from "react-test-renderer";

import { spokenHighlight } from "../spoken/highlight";
import type { VoiceLoopState } from "../voiceLoop";
import { AgentPermissionCard } from "../chat/AgentTrace";
import { M1VoicePhone, type M1VoicePhoneProps } from "./M1VoicePhone";

const ERROR = "Voice mode needs the on-device voice, and this device doesn't have it.";

function surface(overrides: Partial<M1VoicePhoneProps> = {}): ReactTestRenderer {
  return create(
    <M1VoicePhone
      state="listening"
      error={null}
      muted={false}
      onStop={() => {}}
      onInterrupt={() => {}}
      onToggleMute={() => {}}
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

function buttonWithText(tree: ReactTestRenderer, label: string): ReactTestInstance | undefined {
  return tree.root.findAllByType("button").find((node) => text(node) === label);
}

function byTestId(tree: ReactTestRenderer, id: string): ReactTestInstance {
  return tree.root.findByProps({ "data-testid": id });
}

function permissionCard() {
  return (
    <AgentPermissionCard
      toolName="bash"
      summary="Run npm install in the project folder."
      secondsLeft={12}
      deviceTool={true}
      rememberable={true}
      countdownLive={false}
      onApprove={() => {}}
      onDeny={() => {}}
    />
  );
}

function isHidden(instance: ReactTestInstance): boolean {
  let node: ReactTestInstance | null = instance.parent;
  while (node !== null) {
    if (node.props["aria-hidden"] === "true") return true;
    node = node.parent;
  }
  return false;
}

/** A press: the pointer lands and lifts without moving, then the click. */
function tap(target: ReactTestInstance | undefined): void {
  if (target === undefined) throw new Error("tap target is missing");
  const currentTarget = { setPointerCapture: () => {}, releasePointerCapture: () => {} };
  act(() => {
    target.props.onPointerDown({ pointerId: 1, clientY: 0, currentTarget });
  });
  act(() => {
    target.props.onPointerUp({ pointerId: 1, clientY: 0, currentTarget });
  });
  act(() => {
    target.props.onClick();
  });
}

/** The three pointer phases a drag is made of, delivered to one control. */
function drag(target: ReactTestInstance | undefined, dy: number): void {
  if (target === undefined) throw new Error("drag target is missing");
  const currentTarget = { setPointerCapture: () => {}, releasePointerCapture: () => {} };
  const pointerId = 1;
  act(() => {
    target.props.onPointerDown({ pointerId, clientY: 0, currentTarget });
  });
  act(() => {
    target.props.onPointerMove({ pointerId, clientY: dy, currentTarget });
  });
  act(() => {
    target.props.onPointerUp({ pointerId, clientY: dy, currentTarget });
  });
}

const STATES = [
  ["listening", "Listening"],
  ["transcribing", "Hearing you"],
  ["thinking", "Thinking"],
  ["speaking", "Speaking"]
] as const;

describe("centre stage", () => {
  for (const [state, copy] of STATES) {
    test(`${state} is a screen, one orb, and one sentence`, () => {
      const tree = surface({ state });
      const root = byTestId(tree, "m1-voice-phone");
      expect(root.props["data-voice-state"]).toBe(state);
      expect(root.props["data-view"]).toBe("centre");
      expect(text(byTestId(tree, "m1-voice-phone-copy"))).toBe(copy);
      const label = state === "speaking" ? "Stop the reply" : "End voice mode";
      expect(button(tree, label)).toBeDefined();
      tree.unmount();
    });
  }

  test("the surface is full screen and modal, and says so", () => {
    const tree = surface();
    const root = byTestId(tree, "m1-voice-phone");
    const layout = String(root.props.className);
    expect(layout).toContain("fixed");
    expect(layout).toContain("inset-0");
    expect(String(byTestId(tree, "m1-voice-phone-backdrop").props.className)).toContain(
      "bg-m1-canvas"
    );
    expect(root.props.role).toBe("dialog");
    expect(root.props["aria-modal"]).toBe("true");
    expect(root.props["aria-label"]).toBe("Voice mode");
    expect(root.props.tabIndex).toBe(-1);
    expect(typeof root.props.onKeyDown).toBe("function");
    tree.unmount();
  });

  test("there is no copied transcript and no transcription-route copy", () => {
    for (const [state] of STATES) {
      const tree = surface({ state });
      expect(tree.root.findAllByProps({ "data-testid": "m1-voice-phone-transcript" })).toHaveLength(
        0
      );
      expect(
        tree.root.findAllByProps({ "data-testid": "m1-voice-phone-transcription" })
      ).toHaveLength(0);
      const visible = text(tree.root);
      expect(visible).not.toContain("Spoken words");
      expect(visible.toLowerCase()).not.toContain("transcribed");
      tree.unmount();
    }
  });

  test("the chat is not painted behind the centred orb", () => {
    const tree = surface();
    // Nothing in the surface carries a chat turn or a transcript line while the
    // orb holds the centre; only the voice controls exist.
    expect(tree.root.findAllByProps({ "data-testid": "m1-voice-phone-line" })).toHaveLength(0);
    expect(tree.root.findAll((node) => node.props["data-m1-turn"] !== undefined)).toHaveLength(0);
    tree.unmount();
  });

  test("mute reports the pause in every state of the call, not only listening", () => {
    for (const state of ["listening", "thinking", "speaking"] as const) {
      const tree = surface({ state, muted: true });
      expect(button(tree, "Unmute microphone")).toBeDefined();
      expect(button(tree, "Mute microphone")).toBeUndefined();
      expect(text(byTestId(tree, "m1-voice-phone-copy"))).toBe("Microphone muted");
      expect(byTestId(tree, "m1-voice-phone").props["data-muted"]).toBe("");
      tree.unmount();
    }
  });

  test("one live region announces the state", () => {
    const tree = surface({ state: "thinking" });
    const live = tree.root.findAll(
      (node) =>
        node.props.role === "status" ||
        node.props.role === "alert" ||
        node.props["aria-live"] === "polite" ||
        node.props["aria-live"] === "assertive"
    );
    expect(live).toHaveLength(1);
    expect(live[0]?.props.role).toBe("status");
    expect(live[0]?.props["aria-live"]).toBe("polite");
    expect(text(live[0]!)).toBe("Voice mode. Thinking.");
    tree.unmount();
  });

  test("a muted mode says so without ending", () => {
    let stops = 0;
    const tree = surface({ muted: true, onStop: () => (stops += 1) });
    expect(text(byTestId(tree, "m1-voice-phone-copy"))).toBe("Microphone muted");
    expect(byTestId(tree, "m1-voice-phone").props["data-muted"]).toBe("");
    expect(button(tree, "Unmute microphone")).toBeDefined();
    expect(stops).toBe(0);
    tree.unmount();
  });

  test("a mode that ended without the reader keeps the reason and one way out", () => {
    const tree = surface({ state: "off", error: ERROR });
    expect(tree.root.findAllByType("button")).toHaveLength(1);
    expect(buttonWithText(tree, "Close voice mode")).toBeDefined();
    expect(text(byTestId(tree, "m1-voice-phone-error"))).toBe(ERROR);
    expect(text(byTestId(tree, "m1-voice-phone-announcement"))).toBe(ERROR);
    tree.unmount();
  });

  test("a stopped error stays the centre screen even if the deck was open", () => {
    const tree = surface({ state: "off", error: ERROR, open: true });
    expect(byTestId(tree, "m1-voice-phone").props["data-view"]).toBe("centre");
    expect(byTestId(tree, "m1-voice-phone").props["data-state"]).toBe("closed");
    tree.unmount();
  });

  test("a turn that failed to transcribe shows its reason while the mode keeps listening", () => {
    const copy =
      "Cottage couldn't transcribe that turn on this device. Voice mode is still listening: try again.";
    for (const open of [false, true]) {
      const tree = surface({ state: "listening", error: copy, open });
      expect(text(byTestId(tree, "m1-voice-phone-copy"))).toBe("Listening");
      expect(text(byTestId(tree, "m1-voice-phone-error"))).toBe(copy);
      expect(text(byTestId(tree, "m1-voice-phone-announcement"))).toContain(copy);
      expect(byTestId(tree, "m1-voice-phone").props["data-view"]).toBe(open ? "deck" : "centre");
      tree.unmount();
    }
  });
});

describe("a pending permission prompt", () => {
  test("centre stage says Permission needed and shows one live card", () => {
    const tree = surface({ state: "thinking", muted: true, permission: permissionCard() });
    expect(text(byTestId(tree, "m1-voice-phone-copy"))).toBe("Permission needed");
    expect(text(byTestId(tree, "m1-voice-phone-announcement"))).toBe(
      "Voice mode. Permission needed."
    );
    const cards = tree.root.findAll((node) => node.props.role === "group");
    expect(cards).toHaveLength(1);
    expect(isHidden(cards[0]!)).toBe(false);
    expect(text(cards[0]!)).toContain("Run npm install in the project folder.");
    expect(button(tree, "Allow just this once")).toBeDefined();
    expect(buttonWithText(tree, "Deny")).toBeDefined();
    const live = tree.root.findAll(
      (node) =>
        node.props.role === "status" ||
        node.props.role === "alert" ||
        node.props["aria-live"] === "polite" ||
        node.props["aria-live"] === "assertive"
    );
    expect(live).toHaveLength(1);
    tree.unmount();
  });

  test("the docked deck carries the same one card and pending copy", () => {
    const tree = surface({
      state: "thinking",
      initialOpen: true,
      permission: permissionCard()
    });
    expect(byTestId(tree, "m1-voice-phone").props["data-view"]).toBe("deck");
    expect(text(byTestId(tree, "m1-voice-phone-copy"))).toBe("Permission needed");
    expect(text(byTestId(tree, "m1-voice-phone-announcement"))).toBe(
      "Voice mode. Permission needed."
    );
    const cards = tree.root.findAll((node) => node.props.role === "group");
    expect(cards).toHaveLength(1);
    expect(isHidden(cards[0]!)).toBe(false);
    expect(text(cards[0]!)).toContain("Run npm install in the project folder.");
    const live = tree.root.findAll(
      (node) =>
        node.props.role === "status" ||
        node.props.role === "alert" ||
        node.props["aria-live"] === "polite" ||
        node.props["aria-live"] === "assertive"
    );
    expect(live).toHaveLength(1);
    tree.unmount();
  });

  test("moving between centre and deck keeps the card in the active view only", () => {
    const tree = surface({ state: "thinking", permission: permissionCard() });
    expect(tree.root.findAll((node) => node.props.role === "group")).toHaveLength(1);
    act(() => {
      byTestId(tree, "m1-voice-phone-hint").props.onClick();
    });
    expect(byTestId(tree, "m1-voice-phone").props["data-view"]).toBe("deck");
    const cards = tree.root.findAll((node) => node.props.role === "group");
    expect(cards).toHaveLength(1);
    expect(isHidden(cards[0]!)).toBe(false);
    expect(text(byTestId(tree, "m1-voice-phone-copy"))).toBe("Permission needed");
    tree.unmount();
  });
});

describe("the centre controls", () => {
  test("mute mutes and does not end the mode", () => {
    let stops = 0;
    let mutes = 0;
    const tree = surface({ onStop: () => (stops += 1), onToggleMute: () => (mutes += 1) });
    button(tree, "Mute microphone")?.props.onClick();
    expect(mutes).toBe(1);
    expect(stops).toBe(0);
    tree.unmount();
  });

  test("mute carries its name as text, not only as a label", () => {
    // A control with `aria-pressed` loses its `aria-label` in the Android
    // WebView's accessibility tree, so the name has to exist as text too.
    for (const muted of [false, true]) {
      const tree = surface({ muted });
      const control = button(tree, muted ? "Unmute microphone" : "Mute microphone");
      expect(text(control!)).toBe(muted ? "Unmute microphone" : "Mute microphone");
      tree.unmount();
    }
  });

  test("close ends the mode, and the orb ends it too", () => {
    let stops = 0;
    let interrupts = 0;
    const tree = surface({
      onStop: () => (stops += 1),
      onInterrupt: () => (interrupts += 1)
    });
    button(tree, "Close voice mode")?.props.onClick();
    expect(stops).toBe(1);
    button(tree, "End voice mode")?.props.onClick();
    expect(stops).toBe(2);
    expect(interrupts).toBe(0);
    tree.unmount();
  });

  test("the orb interrupts a reply instead of ending the mode", () => {
    let stops = 0;
    let interrupts = 0;
    const tree = surface({
      state: "speaking",
      onStop: () => (stops += 1),
      onInterrupt: () => (interrupts += 1)
    });
    button(tree, "Stop the reply")?.props.onClick();
    expect(interrupts).toBe(1);
    expect(stops).toBe(0);
    tree.unmount();
  });
});

describe("the centre-to-deck pull", () => {
  test("the hint opens the deck, and the deck hint returns to centre", () => {
    const tree = surface();
    expect(byTestId(tree, "m1-voice-phone").props["data-view"]).toBe("centre");
    act(() => {
      byTestId(tree, "m1-voice-phone-hint").props.onClick();
    });
    const deck = byTestId(tree, "m1-voice-phone");
    expect(deck.props["data-view"]).toBe("deck");
    expect(deck.props.role).toBe("region");
    expect(deck.props["aria-modal"]).toBeUndefined();
    expect(text(byTestId(tree, "m1-voice-phone-hint"))).toBe("Drag orb up for centre stage");
    act(() => {
      byTestId(tree, "m1-voice-phone-hint").props.onClick();
    });
    expect(byTestId(tree, "m1-voice-phone").props["data-view"]).toBe("centre");
    tree.unmount();
  });

  test("controlled open reports the pull and follows the prop", () => {
    const changes: boolean[] = [];
    const tree = create(
      <M1VoicePhone
        state="listening"
        onStop={() => {}}
        onInterrupt={() => {}}
        onToggleMute={() => {}}
        open={false}
        onOpenChange={(next) => changes.push(next)}
      />
    );
    act(() => {
      byTestId(tree, "m1-voice-phone-hint").props.onClick();
    });
    expect(changes).toEqual([true]);
    expect(byTestId(tree, "m1-voice-phone").props["data-view"]).toBe("centre");
    act(() => {
      tree.update(
        <M1VoicePhone
          state="listening"
          onStop={() => {}}
          onInterrupt={() => {}}
          onToggleMute={() => {}}
          open
          onOpenChange={(next) => changes.push(next)}
        />
      );
    });
    expect(byTestId(tree, "m1-voice-phone").props["data-view"]).toBe("deck");
    tree.unmount();
  });

  test("dragging the orb down opens the deck, and a tap still ends the mode", () => {
    let stops = 0;
    const tree = surface({ onStop: () => (stops += 1) });
    drag(button(tree, "End voice mode"), 200);
    expect(byTestId(tree, "m1-voice-phone").props["data-view"]).toBe("deck");
    // The release that ended a drag is not a press: the mode stays on.
    expect(stops).toBe(0);
    // A real tap is a pointer down and up before the click; the down is what
    // retires the drag's suppression.
    tap(button(tree, "End voice mode"));
    expect(stops).toBe(1);
    tree.unmount();
  });

  test("dragging the docked orb up returns to centre", () => {
    const tree = surface({ initialOpen: true });
    const orb = button(tree, "End voice mode");
    expect(String(orb?.props.className)).toContain("h-[116px]");
    drag(orb, -200);
    expect(byTestId(tree, "m1-voice-phone").props["data-view"]).toBe("centre");
    expect(String(button(tree, "End voice mode")?.props.className)).toContain("h-[116px]");
    tree.unmount();
  });

  test("the orb follows the finger continuously and stays one element across the view change", () => {
    const tree = surface();
    const before = button(tree, "End voice mode");
    const currentTarget = { setPointerCapture: () => {}, releasePointerCapture: () => {} };
    act(() => {
      before?.props.onPointerDown({ pointerId: 1, clientY: 0, currentTarget });
    });
    act(() => {
      before?.props.onPointerMove({ pointerId: 1, clientY: 120, currentTarget });
    });
    const root = byTestId(tree, "m1-voice-phone");
    const mid = Number(root.props["data-progress"]);
    expect(mid).toBeCloseTo(0.5, 2);
    const midOrb = button(tree, "End voice mode");
    const midTransform = String(
      tree.root.findAll(
        (node) =>
          typeof node.props.style?.transform === "string" &&
          String(node.props.style.transform).includes("translate")
      )[0]?.props.style.transform
    );
    act(() => {
      before?.props.onPointerUp({ pointerId: 1, clientY: 200, currentTarget });
    });
    expect(byTestId(tree, "m1-voice-phone").props["data-view"]).toBe("deck");
    expect(button(tree, "End voice mode")).toBe(midOrb);
    expect(midTransform).not.toBe("");
    expect(Number(byTestId(tree, "m1-voice-phone").props["data-progress"])).toBe(1);
    tree.unmount();
  });

  test("a short pull is not a decision and snaps back", () => {
    const tree = surface();
    drag(button(tree, "End voice mode"), 20);
    expect(byTestId(tree, "m1-voice-phone").props["data-view"]).toBe("centre");
    tree.unmount();

    const deck = surface({ initialOpen: true });
    drag(button(deck, "End voice mode"), -20);
    expect(byTestId(deck, "m1-voice-phone").props["data-view"]).toBe("deck");
    deck.unmount();
  });

  test("the pull animates with the shared motion tokens and not at all in reduced motion", () => {
    const tree = surface();
    const orb = button(tree, "End voice mode");
    const wrapper = tree.root.findAll(
      (node) =>
        typeof node.props.style?.transform === "string" &&
        typeof node.props.className === "string" &&
        String(node.props.className).includes("duration-260")
    );
    expect(orb).toBeDefined();
    expect(wrapper.length).toBeGreaterThan(0);
    expect(String(wrapper[0]!.props.className)).toContain("ease-m1-drawer");
    expect(String(wrapper[0]!.props.className)).toContain("motion-reduce:transition-none");
    tree.unmount();
  });
});

describe("the docked deck", () => {
  test("shows the state, the action hint, and the two labelled controls", () => {
    const hints = [
      ["listening", false, "Drag orb up for centre stage"],
      ["speaking", false, "Tap orb to interrupt"],
      ["thinking", false, "Wait for the reply"],
      ["transcribing", false, "Drag orb up for centre stage"],
      ["listening", true, "Tap Unmute to speak again"]
    ] as const;
    for (const [state, muted, hint] of hints) {
      const tree = surface({ state, muted, initialOpen: true });
      const copy = muted
        ? "Microphone muted"
        : (STATES.find(([name]) => name === state)?.[1] ?? "");
      expect(text(byTestId(tree, "m1-voice-phone-copy"))).toBe(copy);
      expect(text(byTestId(tree, "m1-voice-phone-hint"))).toBe(hint);
      expect(buttonWithText(tree, muted ? "Unmute" : "Mute")).toBeDefined();
      expect(buttonWithText(tree, "End")).toBeDefined();
      expect(byTestId(tree, "m1-voice-phone").props["data-view"]).toBe("deck");
      tree.unmount();
    }
  });

  test("the deck has no separate transcript or heard-words field", () => {
    const tree = surface({ initialOpen: true });
    expect(tree.root.findAllByProps({ "data-testid": "m1-voice-phone-line" })).toHaveLength(0);
    expect(tree.root.findAllByProps({ "data-testid": "m1-voice-phone-field" })).toHaveLength(0);
    expect(tree.root.findAllByProps({ "data-testid": "m1-voice-phone-transcript" })).toHaveLength(
      0
    );
    expect(text(tree.root).toLowerCase()).not.toContain("transcribed");
    tree.unmount();
  });

  test("mute and end controls call their actions", () => {
    let stops = 0;
    let mutes = 0;
    const tree = surface({
      initialOpen: true,
      onStop: () => (stops += 1),
      onToggleMute: () => (mutes += 1)
    });
    buttonWithText(tree, "Mute")?.props.onClick();
    expect(mutes).toBe(1);
    expect(stops).toBe(0);
    buttonWithText(tree, "End")?.props.onClick();
    expect(stops).toBe(1);
    tree.unmount();
  });

  test("the docked orb interrupts a reply instead of ending the mode", () => {
    let stops = 0;
    let interrupts = 0;
    const tree = surface({
      state: "speaking",
      initialOpen: true,
      onStop: () => (stops += 1),
      onInterrupt: () => (interrupts += 1)
    });
    button(tree, "Stop the reply")?.props.onClick();
    expect(interrupts).toBe(1);
    expect(stops).toBe(0);
    tree.unmount();
  });

  test("one live region announces the state in the deck too", () => {
    const tree = surface({ state: "speaking", initialOpen: true });
    const live = tree.root.findAll(
      (node) =>
        node.props.role === "status" ||
        node.props.role === "alert" ||
        node.props["aria-live"] === "polite" ||
        node.props["aria-live"] === "assertive"
    );
    expect(live).toHaveLength(1);
    expect(text(live[0]!)).toBe("Voice mode. Speaking.");
    tree.unmount();
  });
});

describe("the phone orb draws the measured input level", () => {
  test("no level means no waveform", () => {
    const tree = surface({ state: "listening" });
    expect(tree.root.findAllByProps({ "data-testid": "m1-voice-mode-wave" })).toHaveLength(0);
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
    for (let index = 0; index < 5; index += 1) {
      expect(loudHeights[index]!).toBeGreaterThan(quietHeights[index]!);
    }
    expect(loudHeights[2]).toBeGreaterThan(loudHeights[0]!);
    expect(byTestId(quiet, "m1-voice-mode-wave").props["data-level"]).toBe("0.20");
    quiet.unmount();
    loud.unmount();
  });

  test("the bars do not animate on their own", () => {
    const tree = surface({ state: "listening", level: 0.5 });
    for (const bar of tree.root.findAllByProps({ "data-testid": "m1-voice-mode-bar" })) {
      expect(String(bar.props.className)).not.toContain("m1-voice");
      expect(bar.props.style.animation).toBeUndefined();
    }
    tree.unmount();
  });

  test("a level is not drawn when the mode is not listening", () => {
    for (const overrides of [
      { state: "transcribing" as const, level: 0.7 },
      { state: "thinking" as const, level: 0.7 },
      { state: "speaking" as const, level: 0.7 },
      { state: "listening" as const, muted: true, level: 0.7 },
      { state: "off" as const, error: ERROR, level: 0.7 }
    ]) {
      const tree = surface(overrides);
      expect(tree.root.findAllByProps({ "data-testid": "m1-voice-mode-wave" })).toHaveLength(0);
      tree.unmount();
    }
  });

  test("the docked deck carries the same measured wave", () => {
    const tree = surface({ state: "listening", level: 0.62, initialOpen: true });
    const wave = byTestId(tree, "m1-voice-mode-wave");
    expect(wave.props["data-level"]).toBe("0.62");
    expect(tree.root.findAllByProps({ "data-testid": "m1-voice-mode-bar" })).toHaveLength(5);
    tree.unmount();
  });
});

describe("the copy is the same contract as the desktop orb", () => {
  for (const [state, copy] of STATES) {
    test(`${state} is a sentence and a name`, () => {
      const tree = surface({ state });
      const live = byTestId(tree, "m1-voice-phone-announcement");
      expect(text(live)).toBe(`Voice mode. ${copy}.`);
      tree.unmount();
    });
  }
});

/** The state union the loop reports, so a stale `off` cannot slip past typing. */
const everyState: readonly VoiceLoopState[] = [
  "off",
  "listening",
  "transcribing",
  "thinking",
  "speaking"
];
test("every loop state has a definition on this surface", () => {
  for (const state of everyState) {
    const tree = surface({ state, error: state === "off" ? ERROR : null });
    expect(byTestId(tree, "m1-voice-phone").props["data-voice-state"]).toBe(state);
    tree.unmount();
  }
});

describe("the centre view's spoken reply", () => {
  test("shows the highlighted reply only while speaking", () => {
    act(() => {
      spokenHighlight.begin("voice");
      spokenHighlight.setWord("voice", 1);
    });
    try {
      const tree = surface({
        state: "speaking",
        speakingReply: "The table is **booked** for seven."
      });
      const region = byTestId(tree, "m1-voice-phone-reply");
      expect(region.props.role).toBe("region");
      expect(region.props["aria-label"]).toBe("Reply being read aloud");
      expect(text(region)).toContain("Reading aloud");
      expect(text(region)).toContain("The table is booked");
      expect(text(region)).toContain("seven");
      const words = region.findAll(
        (node) => typeof node.type === "string" && node.props["data-spoken-word"] !== undefined
      );
      expect(words).toHaveLength(6);
      expect(tree.root.findAllByProps({ "data-m1-turn": "assistant" })).toHaveLength(0);
      tree.unmount();

      const thinking = surface({ state: "thinking", speakingReply: "Not shown yet." });
      expect(thinking.root.findAllByProps({ "data-testid": "m1-voice-phone-reply" })).toHaveLength(
        0
      );
      thinking.unmount();

      const deck = surface({
        state: "speaking",
        speakingReply: "The deck leaves the real chat visible.",
        initialOpen: true
      });
      expect(deck.root.findAllByProps({ "data-testid": "m1-voice-phone-reply" })).toHaveLength(0);
      deck.unmount();
    } finally {
      act(() => {
        spokenHighlight.end("voice");
      });
    }
  });

  test("omits the reply area without a spoken reply", () => {
    for (const speakingReply of [undefined, null, "   "]) {
      const tree = surface({ state: "speaking", speakingReply });
      expect(tree.root.findAllByProps({ "data-testid": "m1-voice-phone-reply" })).toHaveLength(0);
      tree.unmount();
    }
  });
});

describe("the warm paper wash", () => {
  test("warms the centre stage with the measured level", () => {
    const quiet = surface({ state: "listening", level: 0.2 });
    const quietWash = byTestId(quiet, "m1-voice-wash");
    expect(quietWash.props["aria-hidden"]).toBe("true");
    expect(Number(quietWash.props.style.opacity)).toBeCloseTo(0.19, 2);
    quiet.unmount();

    const loud = surface({ state: "listening", level: 0.8 });
    expect(Number(byTestId(loud, "m1-voice-wash").props.style.opacity)).toBeCloseTo(0.76, 2);
    loud.unmount();
  });

  test("stays clear without a measured listen", () => {
    for (const overrides of [
      { state: "listening" as const },
      { state: "listening" as const, level: 0 },
      { state: "transcribing" as const, level: 0.7 },
      { state: "speaking" as const, level: 0.7 },
      { state: "thinking" as const, level: 0.7 },
      { state: "listening" as const, level: 0.7, muted: true },
      { state: "listening" as const, level: 0.7, initialOpen: true }
    ]) {
      const tree = surface(overrides);
      const wash = byTestId(tree, "m1-voice-wash");
      expect(wash.props["aria-hidden"]).toBe("true");
      expect(Number(wash.props.style.opacity)).toBe(0);
      tree.unmount();
    }
  });

  test("a live source paints the wash directly without a React render", async () => {
    type FakeNode = {
      style: Record<string, string>;
      dataset: Record<string, string>;
      focus: () => void;
    };
    let queued: ((time?: number) => void) | null = null;
    const clock = {
      schedule: (run: (time?: number) => void): (() => void) => {
        queued = run;
        return () => {
          if (queued === run) queued = null;
        };
      },
      async step(): Promise<void> {
        const run = queued;
        queued = null;
        await act(async () => {
          run?.();
        });
      }
    };
    const washNodes: FakeNode[] = [];
    let sample: number | null = null;
    let tree!: ReactTestRenderer;
    await act(async () => {
      tree = create(
        <M1VoicePhone
          state="listening"
          error={null}
          muted={false}
          level={null}
          levelActive
          levelRead={() => sample}
          scheduleFrame={clock.schedule}
          onStop={() => {}}
          onInterrupt={() => {}}
          onToggleMute={() => {}}
        />,
        {
          createNodeMock: (element) => {
            const node: FakeNode = { style: {}, dataset: {}, focus: () => {} };
            if (element.props?.["data-testid"] === "m1-voice-wash") washNodes.push(node);
            return node;
          }
        }
      );
    });

    const washOpacity = (): number => Number(washNodes[0]?.style.opacity ?? "0");
    expect(washOpacity()).toBe(0);
    sample = 0.4;
    await clock.step();
    const first = washOpacity();
    expect(first).toBeGreaterThan(0);
    expect(first).toBeLessThan(0.4);
    expect(byTestId(tree, "m1-voice-wash").props.style.opacity).toBe(0);

    sample = 0.8;
    await clock.step();
    const second = washOpacity();
    expect(second).toBeGreaterThan(first);
    expect(second).toBeLessThan(0.8);
    expect(byTestId(tree, "m1-voice-wash").props.style.opacity).toBe(0);

    sample = null;
    await clock.step();
    expect(washOpacity()).toBe(0);
    await act(async () => {
      tree.unmount();
    });
  });
});
