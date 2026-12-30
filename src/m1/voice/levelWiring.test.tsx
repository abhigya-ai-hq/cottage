import { describe, expect, test } from "bun:test";
import { act, create, type ReactTestRenderer } from "react-test-renderer";

import type { SpeechOutput } from "@/ports/speech";
import {
  createDictation,
  type DictationEngine,
  type DictationPort,
  type DictationSnapshot,
  type DictationStreamEvent
} from "../dictation";
import { M1VoiceMode } from "./M1VoiceMode";
import { useM1VoiceLevel, type VoiceLevelFrame } from "./useM1VoiceLevel";
import { useM1VoiceLoop, type M1VoiceLoopHandle } from "./useM1VoiceLoop";

/**
 * The microphone level as the reader sees it.
 *
 * These tests mount the loop, the level hook and the orb the way the chat does:
 * the loop takes the microphone, subscribes to the engine's level for the
 * session it holds, and the orb draws what that measurement says. Nothing here
 * passes a level in by hand, so a shell that stops reporting one is proved to
 * stop the wave rather than to fall back on a waved test double.
 */

/** A clock the test steps by hand; the hook schedules one frame at a time. */
function manualFrame() {
  let queued: (() => void) | null = null;
  const schedule: VoiceLevelFrame = (run) => {
    queued = run;
    return () => {
      if (queued === run) queued = null;
    };
  };
  return {
    schedule,
    async step(): Promise<void> {
      const run = queued;
      queued = null;
      await act(async () => {
        run?.();
      });
    }
  };
}

/**
 * A desktop shell port: it streams words, and it reports the microphone's
 * level for as long as a session runs. `withLevel: false` is a port with no
 * level channel, whose subscription stays silent.
 */
function levelPort(options: { withLevel?: boolean } = {}) {
  const words = new Set<(event: DictationStreamEvent) => void>();
  const levels = new Set<(level: number) => void>();
  const calls: string[] = [];
  const port: DictationPort = {
    status: async () => ({ available: true, code: null }),
    start: async () => {},
    stop: async () => ({ text: "", capped: false }),
    cancel: async () => {},
    startStream: async () => {
      calls.push("startStream");
    },
    stopStream: async () => "",
    cancelStream: async () => {
      calls.push("cancelStream");
    },
    onTranscript: (listener) => {
      words.add(listener);
      return () => {
        words.delete(listener);
      };
    },
    ...(options.withLevel === false
      ? {}
      : {
          onLevel: (listener: (level: number) => void) => {
            levels.add(listener);
            return () => {
              levels.delete(listener);
            };
          }
        })
  };
  return {
    port,
    calls,
    emitLevel(level: number): void {
      for (const listener of [...levels]) listener(level);
    },
    levelListeners: () => levels.size
  };
}

/**
 * An engine with no level member at all: a double that stands in for a shell
 * the engine cannot measure. It opens a session like the real one, so the only
 * difference from `createDictation` is the missing subscription.
 */
function engineWithoutLevel(): DictationEngine {
  let phase: DictationSnapshot["phase"] = "idle";
  let cached: DictationSnapshot | null = null;
  return {
    subscribe: () => () => {},
    snapshot: () => {
      if (cached === null || cached.phase !== phase) {
        cached = {
          phase,
          supported: true,
          availability: "available",
          outcome: "idle",
          error: null,
          unsupportedReason: null,
          announcedBy: "composer",
          sequence: 0
        };
      }
      return cached;
    },
    refresh: () => {},
    start: async () => {},
    stop: async () => null,
    cancel: () => {},
    streaming: true,
    live: false,
    startStreaming: async () => {
      phase = "recording";
    },
    stopStreaming: async () => null,
    cancelStreaming: () => {},
    subscribeTranscript: () => () => {},
    claim: () => () => {},
    claimedBy: () => "composer"
  };
}

/** A speaker that answers and plays nothing. */
function silentSpeech(): SpeechOutput {
  return {
    availability: async () => ({ available: true, reason: null }),
    speak: async () => {},
    stop: () => {},
    isSpeaking: () => false
  };
}

let current: M1VoiceLoopHandle | null = null;

/**
 * The chat's own wiring, reduced to the part that hands the level to the orb:
 * the loop's subscription is the source, the smoothing hook is the frame, the
 * orb is the surface. No level is passed in from the test.
 */
function Probe(props: {
  readonly engine: DictationEngine;
  readonly clock: ReturnType<typeof manualFrame>;
}) {
  const voice = useM1VoiceLoop({
    enabled: true,
    dictation: props.engine,
    speech: silentSpeech(),
    send: async () => {},
    conversationId: "conversation-1",
    signedIn: true
  });
  const level = useM1VoiceLevel({
    active: voice.active && voice.state === "listening" && !voice.muted,
    read: voice.level,
    scheduleFrame: props.clock.schedule
  });
  current = voice;
  return (
    <M1VoiceMode
      state={voice.state}
      error={voice.error}
      level={level}
      muted={voice.muted}
      onStop={() => void voice.stop()}
      onInterrupt={() => void voice.interrupt()}
    />
  );
}

async function mount(engine: DictationEngine): Promise<{
  tree: ReactTestRenderer;
  clock: ReturnType<typeof manualFrame>;
  handle: () => M1VoiceLoopHandle;
}> {
  const clock = manualFrame();
  current = null;
  let tree!: ReactTestRenderer;
  await act(async () => {
    tree = create(<Probe engine={engine} clock={clock} />);
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  return {
    tree,
    clock,
    handle: () => {
      if (current === null) throw new Error("the loop did not run");
      return current;
    }
  };
}

/** Starts the mode the way the composer's entry control does. */
async function start(handle: () => M1VoiceLoopHandle): Promise<void> {
  await act(async () => {
    await handle().start();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

function wave(tree: ReactTestRenderer): { level: string } | null {
  const found = tree.root.findAllByProps({ "data-testid": "m1-voice-mode-wave" })[0];
  return found === undefined ? null : { level: found.props["data-level"] as string };
}

function listeningRing(tree: ReactTestRenderer): boolean {
  // The ring is the orb's state motion, wherever its size classes land in the
  // class string: match on the motion and the inset, not on one exact order.
  return (
    tree.root.findAll((node) => {
      const classes = String(node.props.className ?? "");
      return classes.includes("m1-voice-breathe") && classes.includes("inset-2");
    }).length > 0
  );
}

describe("the orb draws the level the shell measures", () => {
  test("a quiet sample then a loud one moves the wave", async () => {
    const shell = levelPort();
    const view = await mount(createDictation(() => shell.port));
    await start(view.handle);

    expect(view.handle().state).toBe("listening");
    // No measurement yet: the orb holds the ring and draws no wave.
    expect(wave(view.tree)).toBeNull();

    shell.emitLevel(0.02);
    await view.clock.step();
    const quiet = wave(view.tree);
    expect(quiet).not.toBeNull();
    expect(Number(quiet!.level)).toBeGreaterThan(0);
    expect(Number(quiet!.level)).toBeLessThan(0.02);

    shell.emitLevel(0.9);
    await view.clock.step();
    // A syllable rises smoothly instead of snapping to its peak.
    const rising = Number(wave(view.tree)!.level);
    expect(rising).toBeGreaterThan(Number(quiet!.level));
    expect(rising).toBeLessThan(0.9);
    for (let frame = 0; frame < 30; frame += 1) {
      await view.clock.step();
    }
    expect(Number(wave(view.tree)!.level)).toBeCloseTo(0.9, 2);

    // The level came through the session the loop holds, not a second one.
    expect(shell.levelListeners()).toBe(1);
    await act(async () => {
      view.tree.unmount();
    });
  });

  test("a shell with no level source keeps the resting ring, not a wave", async () => {
    const shell = levelPort({ withLevel: false });
    const view = await mount(createDictation(() => shell.port));
    await start(view.handle);

    expect(view.handle().state).toBe("listening");
    expect(view.handle().level()).toBeNull();
    await view.clock.step();
    expect(wave(view.tree)).toBeNull();
    // The mode's own motion still says it is listening, so the orb is alive
    // without a wave to invent.
    expect(listeningRing(view.tree)).toBe(true);

    await act(async () => {
      view.tree.unmount();
    });
  });

  test("an engine with no level member is not subscribed to, and still rests", async () => {
    const view = await mount(engineWithoutLevel());
    await start(view.handle);

    expect(view.handle().state).toBe("listening");
    expect(view.handle().level()).toBeNull();
    await view.clock.step();
    expect(wave(view.tree)).toBeNull();
    expect(listeningRing(view.tree)).toBe(true);

    await act(async () => {
      view.tree.unmount();
    });
  });

  test("the wave stops when the mode stops, and when the claim is released", async () => {
    const shell = levelPort();
    const view = await mount(createDictation(() => shell.port));
    await start(view.handle);

    shell.emitLevel(0.7);
    await view.clock.step();
    const shown = Number(wave(view.tree)?.level);
    expect(shown).toBeGreaterThan(0);
    expect(shown).toBeLessThan(0.7);

    // Releasing the claim is the loop's own handback, not the reader's press:
    // the wave goes with the microphone.
    await act(async () => {
      view.handle().stop();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(view.handle().level()).toBeNull();
    await view.clock.step();
    expect(wave(view.tree)).toBeNull();
    expect(shell.levelListeners()).toBe(0);

    // A later sample cannot revive a wave nobody holds the microphone for.
    shell.emitLevel(0.9);
    await view.clock.step();
    expect(wave(view.tree)).toBeNull();

    await act(async () => {
      view.tree.unmount();
    });
  });
});
