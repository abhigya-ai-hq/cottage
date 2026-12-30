import { afterEach, describe, expect, test } from "bun:test";
import type { SpeechOutput } from "@/ports/speech";
import {
  createReadAloud as createEngine,
  type ReadAloudSynth,
  type ReadAloudUtteranceLike
} from "../voice";
import { spokenHighlight } from "./highlight";

const engines: { stop(): void }[] = [];

function createReadAloud(
  ...args: Parameters<typeof createEngine>
): ReturnType<typeof createEngine> {
  const engine = createEngine(...args);
  engines.push(engine);
  return engine;
}

const LOCAL_EN = { name: "Local English", lang: "en-US", localService: true };

const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

function fakeClock() {
  let now = 0;
  let nextId = 0;
  const timers = new Map<number, { at: number; run: () => void }>();
  return {
    now: () => now,
    setTimer(ms: number, run: () => void): () => void {
      const id = (nextId += 1);
      timers.set(id, { at: now + ms, run });
      return () => {
        timers.delete(id);
      };
    },
    advance(ms: number): void {
      const target = now + ms;
      for (;;) {
        let best: { id: number; at: number; run: () => void } | null = null;
        for (const [id, timer] of timers) {
          if (timer.at > target) continue;
          if (best === null || timer.at < best.at) best = { id, at: timer.at, run: timer.run };
        }
        if (best === null) break;
        timers.delete(best.id);
        now = best.at;
        best.run();
      }
      now = target;
    },
    pending: () => timers.size
  };
}

function platformSynth(voices = [LOCAL_EN]) {
  const spoken: ReadAloudUtteranceLike[] = [];
  let cancels = 0;
  const synth: ReadAloudSynth = {
    createUtterance(text) {
      return { text, lang: "", voice: null, rate: 0, onend: null, onerror: null };
    },
    speak(utterance) {
      spoken.push(utterance);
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

function bundledSynth() {
  const listeners = new Set<(segment: number) => void>();
  const startListeners = new Set<() => void>();
  let finish: (() => void) | null = null;
  const output: SpeechOutput = {
    availability: async () => ({ available: true, reason: null }),
    speak: () =>
      new Promise<void>((resolve) => {
        finish = resolve;
      }),
    stop: () => {},
    isSpeaking: () => false,
    subscribeStarted(listener) {
      startListeners.add(listener);
      return () => {
        startListeners.delete(listener);
      };
    },
    subscribeSegment(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    }
  };
  return {
    output,
    emitStart() {
      for (const listener of [...startListeners]) listener();
    },
    emitSegment(segment: number) {
      for (const listener of [...listeners]) listener(segment);
    },
    listeners: () => listeners.size + startListeners.size,
    end() {
      finish?.();
    }
  };
}

afterEach(() => {
  for (const engine of engines.splice(0)) engine.stop();
  for (const target of ["m1", "m2", "voice", "reply-1"]) spokenHighlight.end(target);
});

describe("read-aloud spoken highlight", () => {
  test("platform boundaries move the highlight to the exact spoken word", () => {
    const platform = platformSynth();
    const engine = createReadAloud(
      () => platform.synth,
      () => null,
      { language: () => "en-US" }
    );

    engine.speak({ messageId: "m1", text: "Hello bright world." });
    expect(spokenHighlight.snapshot()).toEqual({ targetId: null, word: 0 });

    const utterance = platform.spoken[0];
    utterance.onstart?.();
    expect(spokenHighlight.snapshot()).toEqual({ targetId: "m1", word: 0 });
    utterance.onboundary?.({ charIndex: 6 });
    expect(spokenHighlight.snapshot()).toEqual({ targetId: "m1", word: 1 });

    utterance.onboundary?.({ charIndex: 13 });
    expect(spokenHighlight.snapshot()).toEqual({ targetId: "m1", word: 2 });

    utterance.onend?.();
    expect(spokenHighlight.snapshot()).toEqual({ targetId: null, word: 0 });
  });

  test("chained platform segments restart at the next segment's base word", () => {
    const platform = platformSynth();
    const engine = createReadAloud(
      () => platform.synth,
      () => null,
      { language: () => "en-US" }
    );

    engine.speak({ messageId: "m1", text: "One two. Three four." });
    expect(platform.spoken).toHaveLength(1);
    platform.spoken[0].onstart?.();
    platform.spoken[0].onend?.();

    expect(platform.spoken).toHaveLength(2);
    expect(spokenHighlight.snapshot()).toEqual({ targetId: null, word: 0 });

    platform.spoken[1].onstart?.();
    expect(spokenHighlight.snapshot()).toEqual({ targetId: "m1", word: 2 });
    platform.spoken[1].onboundary?.({ charIndex: 6 });
    expect(spokenHighlight.snapshot()).toEqual({ targetId: "m1", word: 3 });

    platform.spoken[1].onend?.();
    expect(spokenHighlight.snapshot()).toEqual({ targetId: null, word: 0 });
  });

  test("a platform utterance shows no highlight or timer until onstart", () => {
    const clock = fakeClock();
    const platform = platformSynth();
    const engine = createReadAloud(
      () => platform.synth,
      () => null,
      { language: () => "en-US", now: clock.now, setTimer: clock.setTimer }
    );

    engine.speak({ messageId: "m1", text: "One two three four." });
    clock.advance(640);
    expect(spokenHighlight.snapshot()).toEqual({ targetId: null, word: 0 });
    expect(clock.pending()).toBe(0);

    platform.spoken[0].onstart?.();
    expect(spokenHighlight.snapshot()).toEqual({ targetId: "m1", word: 0 });
    clock.advance(640);
    expect(spokenHighlight.snapshot()).toEqual({ targetId: "m1", word: 2 });

    engine.stop();
    expect(spokenHighlight.snapshot()).toEqual({ targetId: null, word: 0 });
    expect(clock.pending()).toBe(0);
  });

  test("whole-reply platform utterances start each segment at its base word", () => {
    const clock = fakeClock();
    const spoken: ReadAloudUtteranceLike[] = [];
    const synth: ReadAloudSynth = {
      createUtterance(text) {
        return { text, lang: "", voice: null, rate: 0, onend: null, onerror: null };
      },
      speak: () => {},
      speakReply(utterances) {
        for (const utterance of utterances) spoken.push(utterance);
      },
      cancel: () => {},
      getVoices: () => [LOCAL_EN]
    };
    const engine = createReadAloud(
      () => synth,
      () => null,
      { language: () => "en-US", now: clock.now, setTimer: clock.setTimer }
    );

    engine.speak({ messageId: "m1", text: "First sentence. Second sentence." });
    expect(spoken).toHaveLength(2);
    expect(spokenHighlight.snapshot()).toEqual({ targetId: null, word: 0 });

    spoken[0].onstart?.();
    expect(spokenHighlight.snapshot()).toEqual({ targetId: "m1", word: 0 });
    spoken[1].onstart?.();
    expect(spokenHighlight.snapshot()).toEqual({ targetId: "m1", word: 2 });

    spoken[1].onboundary?.({ charIndex: 7 });
    expect(spokenHighlight.snapshot()).toEqual({ targetId: "m1", word: 3 });

    spoken[1].onend?.();
    expect(spokenHighlight.snapshot()).toEqual({ targetId: null, word: 0 });
    expect(clock.pending()).toBe(0);
  });

  test("bundled replies estimate, follow real segment events, and clear on stop", async () => {
    const clock = fakeClock();
    const platform = platformSynth();
    const bundled = bundledSynth();
    const engine = createReadAloud(
      () => platform.synth,
      () => null,
      {
        speech: () => bundled.output,
        readEngine: () => "bundled",
        language: () => "en-US",
        now: clock.now,
        setTimer: clock.setTimer
      }
    );
    engine.refresh();
    await settle();

    engine.speak({ messageId: "m1", text: "Alpha beta. Gamma delta." });
    expect(spokenHighlight.snapshot()).toEqual({ targetId: null, word: 0 });
    expect(bundled.listeners()).toBe(2);
    clock.advance(640);
    expect(spokenHighlight.snapshot()).toEqual({ targetId: null, word: 0 });

    bundled.emitStart();
    expect(spokenHighlight.snapshot()).toEqual({ targetId: "m1", word: 0 });

    clock.advance(640);
    expect(spokenHighlight.snapshot()).toEqual({ targetId: "m1", word: 1 });

    bundled.emitSegment(1);
    expect(spokenHighlight.snapshot()).toEqual({ targetId: "m1", word: 2 });

    clock.advance(640);
    expect(spokenHighlight.snapshot()).toEqual({ targetId: "m1", word: 3 });

    engine.stop();
    expect(spokenHighlight.snapshot()).toEqual({ targetId: null, word: 0 });
    expect(bundled.listeners()).toBe(0);
    expect(clock.pending()).toBe(0);

    const after = spokenHighlight.snapshot();
    clock.advance(10_000);
    bundled.emitSegment(1);
    expect(spokenHighlight.snapshot()).toEqual(after);
  });

  test("a finished bundled reply clears the highlight and detaches its listener", async () => {
    const clock = fakeClock();
    const platform = platformSynth();
    const bundled = bundledSynth();
    const engine = createReadAloud(
      () => platform.synth,
      () => null,
      {
        speech: () => bundled.output,
        readEngine: () => "bundled",
        language: () => "en-US",
        now: clock.now,
        setTimer: clock.setTimer
      }
    );
    engine.refresh();
    await settle();

    engine.speak({ messageId: "m1", text: "Alpha beta." });
    expect(spokenHighlight.snapshot()).toEqual({ targetId: null, word: 0 });
    bundled.emitStart();
    expect(spokenHighlight.snapshot()).toEqual({ targetId: "m1", word: 0 });

    bundled.end();
    await settle();

    expect(spokenHighlight.snapshot()).toEqual({ targetId: null, word: 0 });
    expect(bundled.listeners()).toBe(0);
    expect(clock.pending()).toBe(0);
  });

  test("a new press replaces the previous highlight target", async () => {
    const platform = platformSynth();
    const engine = createReadAloud(
      () => platform.synth,
      () => null,
      { language: () => "en-US" }
    );

    engine.speak({ messageId: "m1", text: "First reply." });
    expect(spokenHighlight.snapshot()).toEqual({ targetId: null, word: 0 });
    platform.spoken[0].onstart?.();
    expect(spokenHighlight.snapshot()).toEqual({ targetId: "m1", word: 0 });

    engine.speak({ messageId: "m2", text: "Second reply." });
    expect(spokenHighlight.snapshot()).toEqual({ targetId: null, word: 0 });
    platform.spoken[1].onstart?.();
    expect(spokenHighlight.snapshot()).toEqual({ targetId: "m2", word: 0 });
    engine.stop();
  });
});
