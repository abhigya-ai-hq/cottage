import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { act, create, type ReactTestRenderer } from "react-test-renderer";

import type { SpeechOutput, SpeechSpeakOptions, SpeechVoice } from "@/ports/speech";
import {
  createDictation,
  type DictationEngine,
  type DictationPort,
  type DictationSnapshot,
  type DictationStatus,
  type DictationStreamEvent
} from "../dictation";
import { VOICE_FILLER_DELAY_MS, VOICE_FILLERS } from "../voiceFillers";
import type { VoiceLoopHandlers } from "../voiceLoop";
import { spokenHighlight } from "../spoken/highlight";
import { createVoiceCheckpointStore } from "./continuation";
import { VoiceTurnRefused } from "./refusal";
import { VOICE_CALL_NEEDS_NOTIFICATIONS, VOICE_START_REFUSALS } from "./voiceCopy";
import {
  settlingSpeech,
  useM1VoiceLoop,
  voiceChatAvailable,
  voiceChatRealm,
  voiceChatShell,
  VOICE_DEVICE_LOST,
  VOICE_MIC_MISSING,
  VOICE_SILENT,
  VOICE_SPEECH_MISSING,
  VOICE_TURN_FAILED,
  type M1VoiceLoopHandle,
  type M1VoiceLoopOptions
} from "./useM1VoiceLoop";

/** Lets every settled promise in the loop run. */
function tick(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

/** A clock the test moves by hand, so a filler fires only when asked. */
function fakeClock() {
  let time = 0;
  const timers = new Map<number, { due: number; run: () => void }>();
  let next = 0;
  return {
    now: () => time,
    setTimer(ms: number, run: () => void): () => void {
      next += 1;
      const id = next;
      timers.set(id, { due: time + ms, run });
      return () => {
        timers.delete(id);
      };
    },
    advance(ms: number): void {
      time += ms;
      for (const [id, entry] of [...timers]) {
        if (entry.due <= time) {
          timers.delete(id);
          entry.run();
        }
      }
    },
    pending: () => timers.size
  };
}

/**
 * The dictation port a desktop shell exposes. The engine on top of it is the
 * real one, so this test drives the same streaming session the app does.
 */
function fakeDictationPort(
  options: {
    available?: boolean;
    startFails?: boolean;
    failAfter?: number;
    /** A live call the shell refuses with a sentence of its own. */
    live?: { refusal: Error };
  } = {}
) {
  const calls: string[] = [];
  let answer = "";
  /** How many times the shell was asked to open a streaming session. */
  let opened = 0;
  /** When set, the shell holds the final transcript while the tail settles. */
  let gate: Promise<void> | null = null;
  let release: (() => void) | null = null;
  const listeners = new Set<(event: DictationStreamEvent) => void>();

  const port: DictationPort = {
    status: async (): Promise<DictationStatus> => ({
      available: options.available !== false,
      code: options.available === false ? "no-input-device" : null
    }),
    start: async () => {
      calls.push("start");
    },
    stop: async () => ({ text: answer, capped: false }),
    cancel: async () => {
      calls.push("cancel");
    },
    startStream: async () => {
      calls.push("startStream");
      opened += 1;
      if (options.startFails === true) throw { code: "permission-denied" };
      // The shell accepts the first session and refuses the next one: the
      // microphone reopen that the loop does not report through `onError`.
      if (options.failAfter !== undefined && opened === options.failAfter + 1) {
        throw { code: "no-input-device" };
      }
    },
    stopStream: async () => {
      calls.push("stopStream");
      const held = gate;
      if (held !== null) await held;
      return answer;
    },
    cancelStream: async () => {
      calls.push("cancelStream");
    },
    // A live port makes the engine the one-capture shape the phone call uses;
    // a test that is not about that shape leaves it out so no existing start
    // path changes.
    ...(options.live === undefined
      ? {}
      : {
          startLive: async () => {
            calls.push("startLive");
            if (options.live?.refusal !== undefined) throw options.live.refusal;
          },
          stopLive: async () => {
            calls.push("stopLive");
          }
        }),
    onTranscript: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    }
  };

  return {
    port,
    calls,
    answers(text: string) {
      answer = text;
    },
    holdStopStream() {
      gate = new Promise<void>((resolve) => {
        release = resolve;
      });
    },
    releaseStopStream() {
      release?.();
      release = null;
      gate = null;
    },
    emit(event: DictationStreamEvent) {
      for (const listener of [...listeners]) listener(event);
    },
    listening: () => listeners.size
  };
}

function engineOver(port: DictationPort): DictationEngine {
  return createDictation(() => port);
}

/**
 * An engine whose start answers without opening a microphone: the shell took
 * the call and did nothing, which is exactly what a resolved start must never
 * be allowed to mean. Its phase stays `idle`.
 */
function silentEngine(): DictationEngine {
  return fakeEngine({
    startStreaming: async () => {},
    phase: "idle"
  });
}

/**
 * The real engine for the session a test opens, and an engine that answers
 * later starts without opening one. Used to drive the loop's own reopen after
 * silence, which is not `start()` and so has no post-start check of its own.
 */
function silentAfterFirstStart(): {
  readonly engine: DictationEngine;
  attach: (port: DictationPort) => void;
  stopOpening: () => void;
} {
  let real: DictationEngine | null = null;
  let opening = true;
  return {
    engine: fakeEngine({
      startStreaming: async (by) => {
        if (!opening) return;
        await real?.startStreaming(by);
      },
      phase: () => real?.snapshot().phase ?? "idle",
      claim: (owner) => real?.claim(owner) ?? (() => {}),
      claimedBy: () => real?.claimedBy() ?? "composer",
      stopStreaming: (by) => real?.stopStreaming(by) ?? Promise.resolve(null),
      cancelStreaming: () => real?.cancelStreaming(),
      subscribe: (listener) => real?.subscribe(listener) ?? (() => {}),
      subscribeTranscript: (listener, owner) =>
        real?.subscribeTranscript(listener, owner) ?? (() => {}),
      refresh: () => real?.refresh()
    }),
    attach: (port) => {
      real = engineOver(port);
    },
    stopOpening: () => {
      opening = false;
    }
  };
}

/**
 * The smallest engine that answers each question, so a test can vary one
 * behaviour without building a shell. `phase` is either a fixed phase or read
 * from the engine a wrapper delegates to.
 */
function fakeEngine(options: {
  startStreaming: (by?: "composer" | "voice") => Promise<void>;
  phase: DictationSnapshot["phase"] | (() => DictationSnapshot["phase"]);
  claim?: (owner: "composer" | "voice") => () => void;
  claimedBy?: () => "composer" | "voice";
  stopStreaming?: (by?: "composer" | "voice") => Promise<{
    readonly text: string;
    readonly capped: boolean;
  } | null>;
  cancelStreaming?: () => void;
  subscribe?: (listener: () => void) => () => void;
  subscribeTranscript?: (
    listener: (event: DictationStreamEvent) => void,
    owner?: "composer" | "voice"
  ) => () => void;
  refresh?: () => void;
}): DictationEngine {
  const phase = (): DictationSnapshot["phase"] =>
    typeof options.phase === "function" ? options.phase() : options.phase;
  /** `useSyncExternalStore` compares snapshots by identity: one per phase. */
  let cachedPhase: DictationSnapshot["phase"] | null = null;
  let cached: DictationSnapshot | null = null;
  const read = (): DictationSnapshot => {
    const next = phase();
    if (cached === null || cachedPhase !== next) {
      cachedPhase = next;
      cached = {
        phase: next,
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
  };
  return {
    subscribe: options.subscribe ?? (() => () => {}),
    snapshot: read,
    refresh: options.refresh ?? (() => {}),
    start: async () => {},
    stop: async () => null,
    cancel: () => {},
    streaming: true,
    live: false,
    startStreaming: options.startStreaming,
    stopStreaming: options.stopStreaming ?? (async () => null),
    cancelStreaming: options.cancelStreaming ?? (() => {}),
    subscribeTranscript: options.subscribeTranscript ?? (() => () => {}),
    claim: options.claim ?? (() => () => {}),
    claimedBy: options.claimedBy ?? (() => "composer")
  };
}

/**
 * An engine whose streaming start rejects, as a shell that refuses without
 * answering the start call would leave it. The real engine swallows a refusal
 * into its snapshot; this one hands the rejection to the loop.
 */
function refusingEngine(): DictationEngine {
  const snapshot: DictationSnapshot = {
    phase: "idle",
    supported: true,
    availability: "available",
    outcome: "idle",
    error: null,
    unsupportedReason: null,
    announcedBy: "composer",
    sequence: 0
  };
  return {
    subscribe: () => () => {},
    snapshot: () => snapshot,
    refresh: () => {},
    start: async () => {},
    stop: async () => null,
    cancel: () => {},
    streaming: true,
    live: false,
    startStreaming: async () => {
      throw new Error("the shell refused the microphone");
    },
    stopStreaming: async () => null,
    cancelStreaming: () => {},
    subscribeTranscript: () => () => {},
    claim: () => () => {},
    claimedBy: () => "composer"
  };
}

/**
 * A speaker with the port's written contract and nothing more: `speak`
 * resolves when the call ends, and `stop` silences the voice. Like a shell that
 * answers `speak` only when playback finishes, a stopped utterance never
 * resolves on its own — the surface has to settle it.
 */
function fakeSpeech(
  options: {
    available?: boolean;
    holdAvailability?: boolean;
    voices?: readonly SpeechVoice[];
    /** A shell with a device render reference, so it owns the reply capture. */
    interruptible?: boolean;
    /** The shell reports no render reference, even though the method exists. */
    noRenderReference?: boolean;
    /** Answers a talk-over with `true`, as a barged reply does. */
    barge?: boolean;
    /** The phone call's bundle: streams the reply and never plays a segment. */
    silentReply?: boolean;
    /** The streaming reply's close rejects with this shell failure reason. */
    closeError?: string;
  } = {}
) {
  const spoken: string[][] = [];
  /** What each spoken batch carried, so a test can see the chosen speaker. */
  const spokenOptions: Array<SpeechSpeakOptions | undefined> = [];
  /** The batches that went down the interruptible path, and what they carried. */
  const interruptibleCalls: string[][] = [];
  const interruptibleOptions: Array<SpeechSpeakOptions | undefined> = [];
  const stops: number[] = [];
  /** Warm-ups the loop asked for before a reply needed one. */
  const warmups: number[] = [];
  const waiting: Array<{ settle: () => void; reject: (error: unknown) => void }> = [];
  let speaking = false;
  /** When held, the availability probe stays in flight until the test answers. */
  let release: (() => void) | null = null;
  const probe =
    options.holdAvailability === true
      ? new Promise<void>((resolve) => {
          release = resolve;
        })
      : null;

  const speech: SpeechOutput = {
    async availability() {
      if (probe !== null) await probe;
      if (options.available === false) return { available: false, reason: "failed" };
      return {
        available: true,
        reason: null,
        ...(options.voices === undefined ? {} : { voices: options.voices }),
        ...(options.noRenderReference === true ? { interruptible: false } : {})
      };
    },
    speak(segments: readonly string[], speakOptions?: SpeechSpeakOptions): Promise<void> {
      spoken.push([...segments]);
      spokenOptions.push(speakOptions);
      speaking = true;
      return new Promise<void>((resolve, reject) => {
        waiting.push({
          settle: () => {
            speaking = false;
            resolve();
          },
          reject
        });
      });
    },
    stop(): void {
      stops.push(1);
      speaking = false;
    },
    prewarm(): void {
      warmups.push(1);
    },
    isSpeaking(): boolean {
      return speaking;
    },
    // Only the desktop shell has one: the phones omit it, which is the fact the
    // loop's fallback turns on.
    ...(options.interruptible === true
      ? {
          speakInterruptible(
            segments: readonly string[],
            speakOptions?: SpeechSpeakOptions
          ): Promise<boolean> {
            interruptibleCalls.push([...segments]);
            interruptibleOptions.push(speakOptions);
            return Promise.resolve(options.barge === true);
          }
        }
      : {}),
    ...(options.noRenderReference === true ? { interruptible: () => false } : {}),
    // The phone call's bundle keeps one job open for the reply and announces a
    // segment only once the device takes it. A reply that never played is what
    // this fake says, and only this shell asks for it to be reported.
    ...(options.silentReply === true || options.closeError !== undefined
      ? {
          reportSilentReply: true,
          openReply: async (first: readonly string[]) => {
            spoken.push([...first]);
            return {
              push(segments: readonly string[]): void {
                spoken.push([...segments]);
              },
              close: async (): Promise<boolean> => {
                if (options.closeError !== undefined) throw new Error(options.closeError);
                return false;
              },
              stop(): void {},
              heard: () => false
            };
          }
        }
      : {})
  };

  const failWith = (message: string): void => {
    const next = waiting.shift();
    next?.reject(new Error(message));
    speaking = waiting.length > 0;
  };

  return {
    speech,
    spoken,
    spokenOptions,
    interruptibleCalls,
    interruptibleOptions,
    stops,
    warmups,
    /** Answers a held probe, as the shell would when it finishes asking. */
    releaseAvailability(): void {
      release?.();
      release = null;
    },
    /** Ends the last utterance, as the shell finishing playback would. */
    finish(): void {
      const next = waiting.shift();
      next?.settle();
      speaking = waiting.length > 0;
    },
    settle(index: number): void {
      const next = waiting.splice(index, 1)[0];
      next?.settle();
    },
    /** The speaker refuses the batch, as a device that cannot play would. */
    fail(): void {
      failWith("the speaker failed");
    },
    /** The speaker refuses the batch with this shell failure reason. */
    failWith
  };
}

function fakeSend(outcome: "ok" | "reject" = "ok") {
  const calls: Array<{ text: string; handlers: VoiceLoopHandlers }> = [];
  const send = async (text: string, handlers: VoiceLoopHandlers): Promise<void> => {
    calls.push({ text, handlers });
    if (outcome === "reject") throw new Error("send failed");
  };
  return { send, calls };
}

/** The hook, mounted on its own so a test can drive it without a chat. */
function mount(options: M1VoiceLoopOptions): {
  renderer: ReactTestRenderer;
  rerender: (next: M1VoiceLoopOptions) => Promise<void>;
  handle: () => M1VoiceLoopHandle;
} {
  let current: M1VoiceLoopHandle | null = null;
  function Probe(props: M1VoiceLoopOptions) {
    current = useM1VoiceLoop(props);
    return null;
  }
  let renderer!: ReactTestRenderer;
  act(() => {
    renderer = create(<Probe {...options} />);
  });
  return {
    renderer,
    rerender: async (next) => {
      await act(async () => {
        renderer.update(<Probe {...next} />);
        await tick();
      });
    },
    handle: () => {
      if (current === null) throw new Error("the hook did not run");
      return current;
    }
  };
}

function baseOptions(
  overrides: Partial<M1VoiceLoopOptions> & { send: M1VoiceLoopOptions["send"] }
): M1VoiceLoopOptions {
  return {
    enabled: true,
    conversationId: "conversation-1",
    signedIn: true,
    ...overrides
  };
}

let restores: Array<() => void> = [];

beforeEach(() => {
  restores = [];
});

afterEach(() => {
  for (const restore of restores) restore();
});

describe("voice mode starts only where it can work", () => {
  test("start opens the streaming microphone and says listening", async () => {
    const dictation = fakeDictationPort();
    const speech = fakeSpeech();
    const send = fakeSend();
    const view = mount(
      baseOptions({
        dictation: engineOver(dictation.port),
        speech: speech.speech,
        send: send.send
      })
    );

    await act(async () => {
      await view.handle().start();
    });

    expect(dictation.calls).toEqual(["startStream"]);
    expect(view.handle().state).toBe("listening");
    expect(view.handle().error).toBeNull();
    expect(dictation.listening()).toBe(1);

    await act(async () => {
      await view.handle().stop();
    });
    view.renderer.unmount();
  });

  test("a device with no voice does not open the microphone", async () => {
    const dictation = fakeDictationPort();
    const speech = fakeSpeech({ available: false });
    const send = fakeSend();
    const engine = engineOver(dictation.port);
    const view = mount(baseOptions({ dictation: engine, speech: speech.speech, send: send.send }));

    // The composer is dictating into the draft when the mode is pressed and has
    // no voice to answer with.
    await act(async () => {
      await engine.startStreaming();
      dictation.emit({ committed: "half a draft", tentative: "", phase: "listening" });
    });

    await act(async () => {
      await view.handle().start();
    });

    expect(view.handle().state).toBe("off");
    expect(view.handle().error).toBe(VOICE_SPEECH_MISSING);
    // A mode that cannot start never takes the microphone, so the dictation in
    // the composer keeps the session it opened.
    expect(engine.claimedBy()).toBe("composer");
    expect(engine.snapshot().phase).toBe("recording");
    expect(dictation.calls).not.toContain("cancelStream");
    view.renderer.unmount();
  });

  test("a device with no microphone does not stay listening", async () => {
    const dictation = fakeDictationPort({ available: false });
    const speech = fakeSpeech();
    const send = fakeSend();
    const engine = engineOver(dictation.port);
    // The composer asks the shell on mount; this is the answer it would hold.
    await act(async () => {
      engine.refresh();
      await tick();
    });
    const view = mount(baseOptions({ dictation: engine, speech: speech.speech, send: send.send }));

    await act(async () => {
      await view.handle().start();
    });

    // The shell refused before it opened anything, so nothing was left on.
    expect(dictation.calls).not.toContain("startStream");
    expect(view.handle().state).toBe("off");
    // The engine named the missing input device, so the bar repeats that
    // refusal: "needs the microphone" would describe hardware the reader has
    // when the shell said something else.
    expect(view.handle().error).toBe(VOICE_START_REFUSALS["no-input-device"]);
    expect(view.handle().error).not.toBe(VOICE_MIC_MISSING);
    view.renderer.unmount();
  });

  test("a start the engine refuses says the engine's reason, not a missing microphone", async () => {
    // The phone's live start verifies the bundled weights before it opens a
    // capture, and a refusal there was flattened into "this device doesn't have
    // [the microphone]" until the surface read the code the engine recorded.
    // The engine that refuses a live start with `model-invalid` must reach the
    // bar as that reason.
    const dictation = fakeDictationPort({
      live: { refusal: Object.assign(new Error("model-invalid"), { code: "model-invalid" }) }
    });
    const speech = fakeSpeech();
    const send = fakeSend();
    const view = mount(
      baseOptions({
        dictation: engineOver(dictation.port),
        speech: speech.speech,
        send: send.send
      })
    );

    await act(async () => {
      await view.handle().start();
    });

    expect(view.handle().state).toBe("off");
    expect(view.handle().error).toBe(VOICE_START_REFUSALS["model-invalid"]);
    expect(view.handle().error).not.toBe(VOICE_MIC_MISSING);
    view.renderer.unmount();
  });

  test("a build without the capability never starts the loop", async () => {
    const dictation = fakeDictationPort();
    const speech = fakeSpeech();
    const send = fakeSend();
    const view = mount(
      baseOptions({
        enabled: false,
        dictation: engineOver(dictation.port),
        speech: speech.speech,
        send: send.send
      })
    );

    await act(async () => {
      await view.handle().start();
    });

    expect(dictation.calls).toEqual([]);
    expect(view.handle().state).toBe("off");
    expect(view.handle().error).toBeNull();
    view.renderer.unmount();
  });

  test("a start the shell refuses without an answer says why", async () => {
    const speech = fakeSpeech();
    const send = fakeSend();
    const view = mount(
      baseOptions({ dictation: refusingEngine(), speech: speech.speech, send: send.send })
    );

    await act(async () => {
      await view.handle().start();
    });

    // The loop went to `off` because the shell rejected, which is not a mode
    // that is on: the press must say what happened rather than appear inert.
    expect(view.handle().state).toBe("off");
    expect(view.handle().error).toBe(VOICE_MIC_MISSING);
    view.renderer.unmount();
  });

  test("a call the notification permission refuses says why in the bar", async () => {
    // The call refuses before it opens a recorder because its notification — the
    // only Mute and Hang up while the app is backgrounded — cannot be shown. The
    // press must say that, not "needs the microphone", which asks for something
    // the reader already has.
    const dictation = fakeDictationPort({
      live: { refusal: new VoiceTurnRefused(VOICE_CALL_NEEDS_NOTIFICATIONS) }
    });
    const speech = fakeSpeech();
    const send = fakeSend();
    const view = mount(
      baseOptions({
        dictation: engineOver(dictation.port),
        speech: speech.speech,
        send: send.send
      })
    );

    await act(async () => {
      await view.handle().start();
    });

    expect(view.handle().state).toBe("off");
    expect(view.handle().error).toBe(VOICE_CALL_NEEDS_NOTIFICATIONS);
    view.renderer.unmount();
  });

  test("a start that opens no session is an error, never Listening", async () => {
    const engine = silentEngine();
    const speech = fakeSpeech();
    const send = fakeSend();
    const view = mount(baseOptions({ dictation: engine, speech: speech.speech, send: send.send }));

    await act(async () => {
      await view.handle().start();
    });

    // The engine answered without opening a microphone. The surface must not
    // say Listening over a closed one; it says why instead, and the microphone
    // goes back so the composer's own control still works.
    expect(view.handle().state).not.toBe("listening");
    expect(view.handle().state).toBe("off");
    expect(view.handle().error).toBe(VOICE_MIC_MISSING);
    expect(engine.claimedBy()).toBe("composer");
    expect(engine.snapshot().phase).toBe("idle");
    view.renderer.unmount();
  });

  test("an empty transcript keeps the open session instead of asking the shell again", async () => {
    const shell = silentAfterFirstStart();
    const dictation = fakeDictationPort();
    const speech = fakeSpeech();
    const send = fakeSend();
    // The first session is the real engine over a port; later starts answer
    // without opening, as a shell that took the call and did nothing would.
    shell.attach(dictation.port);
    const view = mount(
      baseOptions({ dictation: shell.engine, speech: speech.speech, send: send.send })
    );

    await act(async () => {
      await view.handle().start();
    });
    expect(view.handle().state).toBe("listening");

    shell.stopOpening();
    await act(async () => {
      dictation.emit({ committed: "", tentative: "", phase: "final" });
      await tick();
      await tick();
      await tick();
    });

    // Silence is not a message, and it is not a reason to close the call: the
    // session is still open, so the shell is never asked for a second one and
    // the mode stays on the microphone it has.
    expect(view.handle().state).toBe("listening");
    expect(dictation.calls.filter((call) => call === "startStream")).toHaveLength(1);
    expect(view.handle().error).toBeNull();
    view.renderer.unmount();
  });
});

describe("the default gate", () => {
  test("is closed to this browser build even where the shell claims a voice", () => {
    // This test host is a browser: no Tauri runtime, so the realm is the web
    // and the shell has neither half of the loop.
    expect(voiceChatRealm()).toBe("web");
    expect(voiceChatShell("web")).toBe(false);
    expect(voiceChatAvailable()).toBe(false);
    // The contract is what closes it, not the shell's answer: a web build that
    // somehow reported a voice still has no hands-free mode.
    expect(voiceChatAvailable("web", () => true)).toBe(false);
  });

  test("opens on desktop only with the bundled voice", () => {
    expect(voiceChatAvailable("desktop", () => true)).toBe(true);
    expect(voiceChatAvailable("desktop", () => false)).toBe(false);
    expect(voiceChatAvailable("desktop", () => null)).toBe(false);
    expect(
      voiceChatAvailable("desktop", () => {
        throw new Error("the webview has no platform probe");
      })
    ).toBe(false);
  });

  test("opens on a phone only when that shell has both halves", () => {
    for (const realm of ["ios", "android"] as const) {
      expect(voiceChatAvailable(realm, () => true)).toBe(true);
      expect(voiceChatAvailable(realm, () => false)).toBe(false);
      expect(voiceChatAvailable(realm, () => null)).toBe(false);
      expect(
        voiceChatAvailable(realm, () => {
          throw new Error("the shell has not settled");
        })
      ).toBe(false);
    }
  });

  test("a shell this tree does not ship has no realm and no control", () => {
    // `createPlatform` answers `unsupported` there; the gate must not read
    // another realm's cell for it.
    expect(voiceChatAvailable(null, () => true)).toBe(false);
  });

  test("the shell probe is asked about the realm it is drawn on", () => {
    const asked: Array<string | null> = [];
    expect(
      voiceChatAvailable("android", (realm) => {
        asked.push(realm);
        return true;
      })
    ).toBe(true);
    expect(asked).toEqual(["android"]);
  });

  test("a phone shell with the runtime and a streaming recogniser draws the control", () => {
    const phone = { tauriRuntime: () => true, streaming: () => true };
    for (const realm of ["ios", "android"] as const) {
      expect(voiceChatShell(realm, phone)).toBe(true);
      // The whole gate, not just the branch: this realm's cell, then this
      // shell's two halves. True here is the control being drawn at all.
      expect(voiceChatAvailable(realm, (asked) => voiceChatShell(asked, phone))).toBe(true);
    }
  });

  test("a phone realm without the Tauri runtime draws nothing, even when the engine streams", () => {
    // A phone is a Tauri webview. A realm that reports no runtime is a platform
    // that has not settled or a shell this tree does not ship, so the gate fails
    // closed rather than drawing a control nothing can act on.
    for (const realm of ["ios", "android"] as const) {
      expect(voiceChatShell(realm, { tauriRuntime: () => false, streaming: () => true })).toBe(
        false
      );
    }
  });

  test("a phone whose dictation cannot stream draws nothing", () => {
    // No partial transcripts, no loop: a phone without OS streaming must not
    // draw a control that could only fail after the press.
    for (const realm of ["ios", "android"] as const) {
      expect(voiceChatShell(realm, { tauriRuntime: () => true, streaming: () => false })).toBe(
        false
      );
    }
  });

  test("an Android shell that holds one capture draws the control without streaming one", () => {
    // Voice mode on Android owns the microphone for the whole call: there is no
    // per-turn stream to report, so the live engine is the second half of the
    // gate. A shell with neither still draws nothing (the test above).
    const phone = { tauriRuntime: () => true, streaming: () => false, live: () => true };
    expect(voiceChatShell("android", phone)).toBe(true);
  });

  test("the browser realm answers false however the phone facts read", () => {
    expect(voiceChatShell("web", { tauriRuntime: () => true, streaming: () => true })).toBe(false);
  });
});

describe("a start that outlives the surface that asked for it", () => {
  test("unmounting while the availability probe is in flight opens no microphone", async () => {
    const dictation = fakeDictationPort();
    const speech = fakeSpeech({ holdAvailability: true });
    const send = fakeSend();
    const view = mount(
      baseOptions({
        dictation: engineOver(dictation.port),
        speech: speech.speech,
        send: send.send
      })
    );

    let started!: Promise<void>;
    act(() => {
      started = view.handle().start();
    });
    await tick();
    // The press is on `speech_available` and has opened nothing yet.
    expect(dictation.calls).toEqual([]);

    act(() => {
      view.renderer.unmount();
    });
    await act(async () => {
      speech.releaseAvailability();
      await started;
      await tick();
    });

    // The surface is gone: the late answer must not open a microphone with no
    // control left to close it.
    expect(dictation.calls).toEqual([]);
  });

  test("a conversation switch while the probe is in flight opens no microphone", async () => {
    const dictation = fakeDictationPort();
    const speech = fakeSpeech({ holdAvailability: true });
    const send = fakeSend();
    const engine = engineOver(dictation.port);
    const props = { dictation: engine, speech: speech.speech, send: send.send };
    const view = mount(baseOptions(props));

    let started!: Promise<void>;
    act(() => {
      started = view.handle().start();
    });
    await tick();
    expect(dictation.calls).toEqual([]);

    await view.rerender(baseOptions({ ...props, conversationId: "other" }));
    await act(async () => {
      speech.releaseAvailability();
      await started;
      await tick();
    });

    expect(dictation.calls).toEqual([]);
    expect(view.handle().state).toBe("off");
    view.renderer.unmount();
  });
});

describe("the loop survives a caller that builds its devices inline", () => {
  test("a fresh port object on each render does not stop the mode", async () => {
    const dictation = fakeDictationPort();
    const speech = fakeSpeech();
    const send = fakeSend();
    const engine = engineOver(dictation.port);
    // Every render hands over a new wrapper, which is what `voiceDevices={{
    // speech: createSpeechOutput() }}` in a caller produces.
    const inlineSpeech = (): SpeechOutput => ({
      availability: () => speech.speech.availability(),
      speak: (segments) => speech.speech.speak(segments),
      stop: () => speech.speech.stop(),
      isSpeaking: () => speech.speech.isSpeaking()
    });
    const view = mount(baseOptions({ dictation: engine, speech: inlineSpeech(), send: send.send }));

    await act(async () => {
      await view.handle().start();
    });
    await view.rerender(
      baseOptions({ dictation: engine, speech: inlineSpeech(), send: send.send })
    );

    // The mode's effect did not tear down: the microphone was not reopened and
    // the mode was not ended by a parent render.
    expect(view.handle().state).toBe("listening");
    expect(dictation.calls).toEqual(["startStream"]);

    await act(async () => {
      await view.handle().stop();
    });
    view.renderer.unmount();
  });
});

describe("one turn", () => {
  test("a final transcript is sent, spoken back, and returns to listening", async () => {
    const dictation = fakeDictationPort();
    const speech = fakeSpeech();
    const send = fakeSend();
    const view = mount(
      baseOptions({
        dictation: engineOver(dictation.port),
        speech: speech.speech,
        send: send.send
      })
    );

    await act(async () => {
      await view.handle().start();
    });

    dictation.answers("Book a table for two.");
    await act(async () => {
      // The settled sentence and the recogniser's tail arrive in the final
      // event itself. Nothing has to stop the capture to collect them.
      dictation.emit({ committed: "Book a table ", tentative: "for two.", phase: "final" });
      await tick();
    });

    expect(dictation.calls).not.toContain("stopStream");
    expect(send.calls.map((call) => call.text)).toEqual(["Book a table for two."]);
    expect(view.handle().state).toBe("thinking");

    await act(async () => {
      send.calls[0]?.handlers.onDelta("The table is booked ");
      send.calls[0]?.handlers.onDelta("for seven.");
      send.calls[0]?.handlers.onDone();
      await tick();
    });

    expect(view.handle().state).toBe("speaking");
    expect(speech.spoken).toEqual([["The table is booked for seven."]]);

    await act(async () => {
      speech.finish();
      await tick();
    });

    expect(view.handle().state).toBe("listening");
    // One call, one session: the reply played over the microphone that heard
    // the prompt, so returning to listening opens nothing.
    expect(dictation.calls.filter((call) => call === "startStream")).toHaveLength(1);

    await act(async () => {
      await view.handle().stop();
    });
    view.renderer.unmount();
  });

  test("speaking publishes the voice highlight and clears it when the reply ends", async () => {
    const dictation = fakeDictationPort();
    const speech = fakeSpeech();
    const send = fakeSend();
    const view = mount(
      baseOptions({
        dictation: engineOver(dictation.port),
        speech: speech.speech,
        send: send.send
      })
    );

    await act(async () => {
      await view.handle().start();
    });
    dictation.answers("Book a table for two.");
    await act(async () => {
      dictation.emit({ committed: "Book a table for two.", tentative: "", phase: "final" });
      await tick();
    });
    await act(async () => {
      send.calls[0]?.handlers.onDelta("The table is booked ");
      send.calls[0]?.handlers.onDone();
      await tick();
    });

    expect(view.handle().state).toBe("speaking");
    expect(spokenHighlight.snapshot()).toEqual({ targetId: "voice", word: 0 });

    await act(async () => {
      speech.finish();
      await tick();
    });
    expect(view.handle().state).toBe("listening");
    expect(spokenHighlight.snapshot()).toEqual({ targetId: null, word: 0 });

    await act(async () => {
      await view.handle().stop();
    });
    view.renderer.unmount();
  });

  test("read aloud owns the highlight while voice speaks and voice reclaims it after read aloud ends", async () => {
    const clock = fakeClock();
    const dictation = fakeDictationPort();
    const speech = fakeSpeech();
    const send = fakeSend();
    const view = mount(
      baseOptions({
        dictation: engineOver(dictation.port),
        speech: speech.speech,
        send: send.send,
        now: clock.now,
        setTimer: clock.setTimer
      })
    );

    await act(async () => {
      await view.handle().start();
    });
    dictation.answers("Book a table for two.");
    await act(async () => {
      dictation.emit({ committed: "Book a table for two.", tentative: "", phase: "final" });
      await tick();
    });
    await act(async () => {
      send.calls[0]?.handlers.onDelta("The table is booked for seven. ");
      send.calls[0]?.handlers.onDone();
      await tick();
    });

    expect(view.handle().state).toBe("speaking");
    expect(spokenHighlight.snapshot()).toEqual({ targetId: "voice", word: 0 });

    act(() => {
      spokenHighlight.begin("read-aloud");
    });
    expect(spokenHighlight.snapshot()).toEqual({ targetId: "read-aloud", word: 0 });

    // The voice clock keeps ticking, but read aloud owns the highlight.
    await act(async () => {
      clock.advance(500);
      await tick();
    });
    expect(spokenHighlight.snapshot()).toEqual({ targetId: "read-aloud", word: 0 });

    act(() => {
      spokenHighlight.end("read-aloud");
    });
    expect(spokenHighlight.snapshot()).toEqual({ targetId: null, word: 0 });

    // The next voice word update reclaims the idle store.
    await act(async () => {
      clock.advance(500);
      await tick();
    });
    expect(spokenHighlight.snapshot()).toEqual({ targetId: "voice", word: 3 });

    await act(async () => {
      speech.finish();
      await tick();
    });
    expect(spokenHighlight.snapshot()).toEqual({ targetId: null, word: 0 });

    await act(async () => {
      await view.handle().stop();
    });
    view.renderer.unmount();
  });

  test("a streamed reply is a line of its own and settles when the turn ends", async () => {
    const dictation = fakeDictationPort();
    const speech = fakeSpeech();
    const send = fakeSend();
    const view = mount(
      baseOptions({
        dictation: engineOver(dictation.port),
        speech: speech.speech,
        send: send.send
      })
    );

    await act(async () => {
      await view.handle().start();
    });
    dictation.answers("Book a table for two.");
    await act(async () => {
      dictation.emit({ committed: "Book a table for two.", tentative: "", phase: "final" });
      await tick();
    });

    // The spoken turn is on the sheet before the reply exists.
    expect(view.handle().transcript.lines).toEqual([
      { speaker: "you", committed: "Book a table for two.", tentative: "" }
    ]);
    expect(view.handle().transcript.reply).toBeNull();

    await act(async () => {
      send.calls[0]?.handlers.onDelta("The table is ");
      await tick();
    });
    // It grows token by token, as its own line, below the words it answered.
    expect(view.handle().transcript.reply).toBe("The table is ");

    await act(async () => {
      send.calls[0]?.handlers.onDelta("booked.");
      await tick();
    });
    expect(view.handle().transcript.reply).toBe("The table is booked.");

    await act(async () => {
      send.calls[0]?.handlers.onDone();
      await tick();
    });
    // The turn ends and the streamed text becomes the settled line, so it is
    // still readable after the reply stops.
    expect(view.handle().transcript.reply).toBeNull();
    expect(view.handle().transcript.lines).toEqual([
      { speaker: "you", committed: "Book a table for two.", tentative: "" },
      { speaker: "agent", committed: "The table is booked.", tentative: "" }
    ]);

    await act(async () => {
      speech.finish();
      await tick();
    });
    expect(view.handle().state).toBe("listening");
    expect(view.handle().transcript.lines).toHaveLength(2);

    await act(async () => {
      await view.handle().stop();
    });
    // A mode that ends keeps the sheet it read: a settled line is not a draft.
    expect(view.handle().transcript.lines).toHaveLength(2);
    view.renderer.unmount();
  });

  test("words that interrupt the reply settle it first and follow it", async () => {
    const dictation = fakeDictationPort();
    const speech = fakeSpeech();
    const send = fakeSend();
    const view = mount(
      baseOptions({
        dictation: engineOver(dictation.port),
        speech: speech.speech,
        send: send.send
      })
    );

    await act(async () => {
      await view.handle().start();
    });
    dictation.answers("Tell me the weather.");
    await act(async () => {
      dictation.emit({ committed: "Tell me the weather.", tentative: "", phase: "final" });
      await tick();
    });
    await act(async () => {
      send.calls[0]?.handlers.onDelta("It is mild and clear. ");
      await tick();
    });

    // The reader talks over the reply: a final while the reply is playing is
    // the next turn on the same session.
    dictation.answers("Actually, tomorrow.");
    await act(async () => {
      dictation.emit({ committed: "Actually, tomorrow.", tentative: "", phase: "final" });
      await tick();
      await tick();
    });

    expect(view.handle().transcript.reply).toBeNull();
    expect(view.handle().transcript.lines).toEqual([
      { speaker: "you", committed: "Tell me the weather.", tentative: "" },
      { speaker: "agent", committed: "It is mild and clear.", tentative: "" },
      { speaker: "you", committed: "Actually, tomorrow.", tentative: "" }
    ]);

    await act(async () => {
      await view.handle().stop();
    });
    view.renderer.unmount();
  });

  test("a barged reply keeps its own line, and the next turn starts another", async () => {
    const dictation = fakeDictationPort();
    // A talk-over is the barge path: the speaker cuts, and the loop goes back
    // to the microphone without the reply ever reaching its own end.
    const speech = fakeSpeech({ interruptible: true, barge: true });
    const send = fakeSend();
    const view = mount(
      baseOptions({
        dictation: engineOver(dictation.port),
        speech: speech.speech,
        send: send.send
      })
    );

    await act(async () => {
      await view.handle().start();
    });
    dictation.answers("Say something.");
    await act(async () => {
      dictation.emit({ committed: "Say something.", tentative: "", phase: "final" });
      await tick();
    });
    await act(async () => {
      send.calls[0]?.handlers.onDelta("The first reply. ");
      await tick();
      await tick();
    });

    // The talk-over ends the reply where it stands: its line settles, and the
    // sheet holds no line the next turn could append to.
    expect(view.handle().transcript.reply).toBeNull();
    expect(view.handle().transcript.lines).toEqual([
      { speaker: "you", committed: "Say something.", tentative: "" },
      { speaker: "agent", committed: "The first reply.", tentative: "" }
    ]);
    expect(view.handle().state).toBe("listening");

    dictation.answers("Try again.");
    await act(async () => {
      dictation.emit({ committed: "Try again.", tentative: "", phase: "final" });
      await tick();
      await tick();
    });
    await act(async () => {
      send.calls[1]?.handlers.onDelta("The second reply.");
      send.calls[1]?.handlers.onDone();
      await tick();
      await tick();
    });

    // Two turns, two reply lines, in the order they were spoken.
    expect(view.handle().transcript.reply).toBeNull();
    expect(view.handle().transcript.lines).toEqual([
      { speaker: "you", committed: "Say something.", tentative: "" },
      { speaker: "agent", committed: "The first reply.", tentative: "" },
      { speaker: "you", committed: "Try again.", tentative: "" },
      { speaker: "agent", committed: "The second reply.", tentative: "" }
    ]);

    await act(async () => {
      await view.handle().stop();
    });
    view.renderer.unmount();
  });

  test("a speaker that fails mid-reply settles its partial line, and the next reply is its own", async () => {
    const dictation = fakeDictationPort();
    const speech = fakeSpeech();
    const send = fakeSend();
    const view = mount(
      baseOptions({
        dictation: engineOver(dictation.port),
        speech: speech.speech,
        send: send.send
      })
    );

    await act(async () => {
      await view.handle().start();
    });
    dictation.answers("Say something.");
    await act(async () => {
      dictation.emit({ committed: "Say something.", tentative: "", phase: "final" });
      await tick();
    });
    await act(async () => {
      send.calls[0]?.handlers.onDelta("The first reply. ");
      await tick();
    });
    // The device cannot play the batch. The turn is over anyway.
    await act(async () => {
      speech.fail();
      await tick();
      await tick();
    });

    // What was heard before the failure keeps its line instead of becoming a
    // prefix of whatever the next turn says.
    expect(view.handle().transcript.reply).toBeNull();
    expect(view.handle().transcript.lines).toEqual([
      { speaker: "you", committed: "Say something.", tentative: "" },
      { speaker: "agent", committed: "The first reply.", tentative: "" }
    ]);

    dictation.answers("Try again.");
    await act(async () => {
      dictation.emit({ committed: "Try again.", tentative: "", phase: "final" });
      await tick();
      await tick();
    });
    await act(async () => {
      send.calls[1]?.handlers.onDelta("The second reply.");
      send.calls[1]?.handlers.onDone();
      await tick();
    });
    await act(async () => {
      speech.finish();
      await tick();
    });

    expect(view.handle().transcript.reply).toBeNull();
    expect(view.handle().transcript.lines).toEqual([
      { speaker: "you", committed: "Say something.", tentative: "" },
      { speaker: "agent", committed: "The first reply.", tentative: "" },
      { speaker: "you", committed: "Try again.", tentative: "" },
      { speaker: "agent", committed: "The second reply.", tentative: "" }
    ]);

    await act(async () => {
      await view.handle().stop();
    });
    view.renderer.unmount();
  });

  test("an empty, filler-only, or failed reply adds no line", async () => {
    const dictation = fakeDictationPort();
    const speech = fakeSpeech();
    const send = fakeSend();
    const view = mount(
      baseOptions({
        dictation: engineOver(dictation.port),
        speech: speech.speech,
        send: send.send
      })
    );

    await act(async () => {
      await view.handle().start();
    });
    dictation.answers("Anything at all.");
    await act(async () => {
      dictation.emit({ committed: "Anything at all.", tentative: "", phase: "final" });
      await tick();
    });

    // A reply that is only a silence marker or punctuation is not a sentence.
    await act(async () => {
      send.calls[0]?.handlers.onDelta("[BLANK_AUDIO] ...");
      send.calls[0]?.handlers.onDone();
      await tick();
    });
    expect(view.handle().transcript.lines).toEqual([
      { speaker: "you", committed: "Anything at all.", tentative: "" }
    ]);
    expect(view.handle().transcript.reply).toBeNull();

    // A second turn fails after streaming a few words: nothing from it is
    // invented as a line, and the mode keeps its own error state.
    await act(async () => {
      speech.finish();
      await tick();
    });
    dictation.answers("Try again.");
    await act(async () => {
      dictation.emit({ committed: "Try again.", tentative: "", phase: "final" });
      await tick();
    });
    await act(async () => {
      send.calls[1]?.handlers.onDelta("Half a sentence");
      send.calls[1]?.handlers.onError(new Error("the model failed"));
      await tick();
    });

    expect(view.handle().transcript.reply).toBeNull();
    expect(view.handle().transcript.lines).toEqual([
      { speaker: "you", committed: "Anything at all.", tentative: "" },
      { speaker: "you", committed: "Try again.", tentative: "" }
    ]);
    expect(view.handle().error).toBe(VOICE_TURN_FAILED);
    view.renderer.unmount();
  });

  test("starting the mode warms the shell's voice through the wrapper", async () => {
    // The loop asks the wrapper, and the wrapper asks the port. Without the
    // forwarding the phone's prewarm is dead code: the loop never waits on it,
    // so no test that only drives the loop can see the gap.
    const speech = fakeSpeech();
    const view = mount(
      baseOptions({
        dictation: engineOver(fakeDictationPort().port),
        speech: speech.speech,
        send: fakeSend().send
      })
    );

    await act(async () => {
      await view.handle().start();
    });

    expect(speech.warmups).toHaveLength(1);
    await act(async () => {
      await view.handle().stop();
    });
    view.renderer.unmount();
  });

  test("a reply the phone could not play ends the mode with the sentence that says so", async () => {
    // The surface mapping the guard depends on: the loop reports the silent
    // reply once, and the reader is told why the mode ended instead of being
    // left on `Listening` over a line nobody heard.
    const dictation = fakeDictationPort();
    const speech = fakeSpeech({ silentReply: true });
    const send = fakeSend();
    const view = mount(
      baseOptions({
        dictation: engineOver(dictation.port),
        speech: speech.speech,
        send: send.send
      })
    );

    await act(async () => {
      await view.handle().start();
    });
    await act(async () => {
      dictation.emit({ committed: "Tell me the weather.", tentative: "", phase: "final" });
      await tick();
    });
    await act(async () => {
      send.calls[0]?.handlers.onDelta("It is mild and clear. ");
      await tick();
    });
    await act(async () => {
      send.calls[0]?.handlers.onDone();
      await tick();
      await tick();
    });

    expect(view.handle().error).toBe(VOICE_SILENT);
    expect(view.handle().state).toBe("off");
    view.renderer.unmount();
  });

  test("a reply lost with its audio output says so, not to check the media volume", async () => {
    // The phone logged "no-output-device: Disconnected" when the Bluetooth
    // headset went away mid-reply. Volume was not the cause: the surface must
    // name the output change instead of showing the silent-reply sentence.
    const dictation = fakeDictationPort();
    const speech = fakeSpeech({ closeError: "no-output-device: Disconnected" });
    const send = fakeSend();
    const view = mount(
      baseOptions({
        dictation: engineOver(dictation.port),
        speech: speech.speech,
        send: send.send
      })
    );

    await act(async () => {
      await view.handle().start();
    });
    await act(async () => {
      dictation.emit({ committed: "Tell me the weather.", tentative: "", phase: "final" });
      await tick();
    });
    await act(async () => {
      send.calls[0]?.handlers.onDelta("It is mild and clear. ");
      await tick();
    });
    await act(async () => {
      send.calls[0]?.handlers.onDone();
      await tick();
      await tick();
    });

    expect(view.handle().error).toBe(VOICE_DEVICE_LOST);
    expect(view.handle().error).not.toBe(VOICE_SILENT);
    expect(view.handle().error).toContain("audio output");
    expect(view.handle().error).not.toContain("volume");
    expect(view.handle().state).toBe("off");
    view.renderer.unmount();
  });

  test("a batch reply lost with its audio output says so, not to check the media volume", async () => {
    // A shell without the streaming open shows the same "no-output-device: ..."
    // failure from its batch speak call. It must end with the device-loss
    // sentence rather than the silent-reply volume sentence or no sentence.
    const dictation = fakeDictationPort();
    const speech = fakeSpeech();
    const send = fakeSend();
    const view = mount(
      baseOptions({
        dictation: engineOver(dictation.port),
        speech: speech.speech,
        send: send.send
      })
    );

    await act(async () => {
      await view.handle().start();
    });
    await act(async () => {
      dictation.emit({ committed: "Tell me the weather.", tentative: "", phase: "final" });
      await tick();
    });
    await act(async () => {
      send.calls[0]?.handlers.onDelta("It is mild and clear. ");
      await tick();
    });
    await act(async () => {
      speech.failWith("no-output-device: Disconnected");
      await tick();
      await tick();
    });

    expect(view.handle().error).toBe(VOICE_DEVICE_LOST);
    expect(view.handle().error).not.toBe(VOICE_SILENT);
    expect(view.handle().error).not.toContain("volume");
    expect(view.handle().state).toBe("off");
    view.renderer.unmount();
  });

  test("a filler cuts off the moment a transcript brings a word", async () => {
    const clock = fakeClock();
    const dictation = fakeDictationPort();
    const speech = fakeSpeech();
    const send = fakeSend();
    const view = mount(
      baseOptions({
        dictation: engineOver(dictation.port),
        speech: speech.speech,
        send: send.send,
        now: clock.now,
        setTimer: clock.setTimer
      })
    );

    await act(async () => {
      await view.handle().start();
    });

    // The turn is thinking, so the wait gets a phrase of its own.
    dictation.answers("one moment");
    await act(async () => {
      dictation.emit({ committed: "one moment", tentative: "", phase: "final" });
      await tick();
    });
    await act(async () => {
      clock.advance(801);
      await tick();
    });

    expect(view.handle().state).toBe("thinking");
    expect(speech.spoken).toHaveLength(1);
    expect(VOICE_FILLERS).toContain(speech.spoken[0]?.[0]);

    const stopsBefore = speech.stops.length;
    await act(async () => {
      // The microphone is still open, so the reader can keep speaking while
      // the reply is awaited. A word ends the wait.
      dictation.emit({ committed: "about the table", tentative: "", phase: "transcribing" });
      await tick();
    });

    // A word arrives: the waiting phrase is no longer the truth and is cut off.
    expect(speech.stops.length).toBeGreaterThan(stopsBefore);
    expect(clock.pending()).toBe(0);

    await act(async () => {
      await view.handle().stop();
    });
    view.renderer.unmount();
  });
});

describe("the hands-free reply speaks with the chosen bundled voice", () => {
  /** The presets a test bundle reports, in show order. */
  const TABLE: readonly SpeechVoice[] = [
    { index: 3, name: "af_heart" },
    { index: 2, name: "af_bella" },
    { index: 7, name: "af_nova" },
    { index: 9, name: "af_sarah" },
    { index: 16, name: "am_michael" },
    { index: 14, name: "am_fenrir" },
    { index: 26, name: "bm_george" },
    { index: 21, name: "bf_emma" }
  ];

  test("a stored name selects its index for the reply", async () => {
    const dictation = fakeDictationPort();
    const speech = fakeSpeech({ voices: TABLE });
    const send = fakeSend();
    const view = mount(
      baseOptions({
        dictation: engineOver(dictation.port),
        speech: speech.speech,
        readSpeaker: () => "bf_emma",
        send: send.send
      })
    );

    await act(async () => {
      await view.handle().start();
    });

    dictation.answers("Book a table for two.");
    await act(async () => {
      dictation.emit({ committed: "Book a table for two.", tentative: "", phase: "final" });
      await tick();
    });

    await act(async () => {
      send.calls[0]?.handlers.onDelta("The table is booked.");
      send.calls[0]?.handlers.onDone();
      await tick();
    });

    expect(view.handle().state).toBe("speaking");
    expect(speech.spoken).toEqual([["The table is booked."]]);
    // The same choice read-aloud honours, carried by the loop's own call.
    expect(speech.spokenOptions).toEqual([{ speaker: 21 }]);

    await act(async () => {
      speech.finish();
      await view.handle().stop();
    });
    view.renderer.unmount();
  });

  test("a filler carries the same voice as the reply it covers", async () => {
    const clock = fakeClock();
    const dictation = fakeDictationPort();
    const speech = fakeSpeech({ voices: TABLE });
    const send = fakeSend();
    const view = mount(
      baseOptions({
        dictation: engineOver(dictation.port),
        speech: speech.speech,
        readSpeaker: () => "bf_emma",
        send: send.send,
        now: clock.now,
        setTimer: clock.setTimer
      })
    );

    await act(async () => {
      await view.handle().start();
    });

    dictation.answers("one moment");
    await act(async () => {
      dictation.emit({ committed: "one moment", tentative: "", phase: "final" });
      await tick();
    });
    await act(async () => {
      // The merged loop schedules its filler while the turn waits on the model,
      // so the wait is the thinking delay rather than the old listening one.
      clock.advance(VOICE_FILLER_DELAY_MS.thinking + 1);
      await tick();
    });

    expect(VOICE_FILLERS).toContain(speech.spoken[0]?.[0]);
    expect(speech.spokenOptions).toEqual([{ speaker: 21 }]);

    await act(async () => {
      await view.handle().stop();
    });
    view.renderer.unmount();
  });

  test("the default voice asks for no speaker, as the phones always have", async () => {
    const dictation = fakeDictationPort();
    const speech = fakeSpeech({ voices: TABLE });
    const send = fakeSend();
    const view = mount(
      baseOptions({
        dictation: engineOver(dictation.port),
        speech: speech.speech,
        readSpeaker: () => null,
        send: send.send
      })
    );

    await act(async () => {
      await view.handle().start();
    });

    dictation.answers("Hello.");
    await act(async () => {
      dictation.emit({ committed: "Hello.", tentative: "", phase: "final" });
      await tick();
    });
    await act(async () => {
      send.calls[0]?.handlers.onDelta("Hi.");
      send.calls[0]?.handlers.onDone();
      await tick();
    });

    expect(speech.spokenOptions).toEqual([{}]);

    await act(async () => {
      speech.finish();
      await view.handle().stop();
    });
    view.renderer.unmount();
  });
});

describe("the interruptible reply carries the choice and the retirement rule", () => {
  /** The presets a test bundle reports, in show order. */
  const VOICES: readonly SpeechVoice[] = [
    { index: 3, name: "af_heart" },
    { index: 2, name: "af_bella" },
    { index: 7, name: "af_nova" },
    { index: 9, name: "af_sarah" },
    { index: 16, name: "am_michael" },
    { index: 14, name: "am_fenrir" },
    { index: 26, name: "bm_george" },
    { index: 21, name: "bf_emma" }
  ];

  test("the chosen voice rides the interruptible path and a barge resumes with it", async () => {
    const dictation = fakeDictationPort();
    const speech = fakeSpeech({ voices: VOICES, interruptible: true, barge: true });
    const send = fakeSend();
    const view = mount(
      baseOptions({
        dictation: engineOver(dictation.port),
        speech: speech.speech,
        readSpeaker: () => "bf_emma",
        send: send.send
      })
    );

    await act(async () => {
      await view.handle().start();
    });

    dictation.answers("Book a table for two.");
    await act(async () => {
      dictation.emit({ committed: "Book a table for two.", tentative: "", phase: "final" });
      await tick();
    });
    await act(async () => {
      send.calls[0]?.handlers.onDelta("The table is booked.");
      send.calls[0]?.handlers.onDone();
      await tick();
    });
    await tick();

    // The reply went down the interruptible path, not the one-way fallback.
    expect(speech.interruptibleCalls).toEqual([["The table is booked."]]);
    expect(speech.spoken).toEqual([]);
    // The stored choice reached that path: a barge-in resumes with `bf_emma`.
    expect(speech.interruptibleOptions).toEqual([{ speaker: 21 }]);
    // Talking over the reply is a new turn, and the mode is listening again.
    expect(view.handle().state).toBe("listening");

    await act(async () => {
      await view.handle().stop();
    });
    view.renderer.unmount();
  });

  test("a shell that reports no render reference speaks one-way", async () => {
    const dictation = fakeDictationPort();
    // The method exists, but the shell's availability says it has no render
    // reference: the loop must not take the interruptible path.
    const speech = fakeSpeech({ voices: VOICES, interruptible: true, noRenderReference: true });
    const send = fakeSend();
    const view = mount(
      baseOptions({
        dictation: engineOver(dictation.port),
        speech: speech.speech,
        readSpeaker: () => "bf_emma",
        send: send.send
      })
    );

    await act(async () => {
      await view.handle().start();
    });

    dictation.answers("Book a table for two.");
    await act(async () => {
      dictation.emit({ committed: "Book a table for two.", tentative: "", phase: "final" });
      await tick();
    });
    await act(async () => {
      send.calls[0]?.handlers.onDelta("The table is booked.");
      send.calls[0]?.handlers.onDone();
      await tick();
    });

    expect(speech.interruptibleCalls).toEqual([]);
    expect(speech.spoken).toEqual([["The table is booked."]]);
    expect(speech.spokenOptions).toEqual([{ speaker: 21 }]);
    expect(view.handle().state).toBe("speaking");

    await act(async () => {
      speech.finish();
      await tick();
    });
    expect(view.handle().state).toBe("listening");

    await act(async () => {
      await view.handle().stop();
    });
    view.renderer.unmount();
  });

  test("a shell without the method speaks one-way and never fakes a barge-in", async () => {
    const dictation = fakeDictationPort();
    // A platform voice engine omits `speakInterruptible`; the loop must not
    // invent a talk-over it cannot hear.
    const speech = fakeSpeech({ voices: VOICES });
    const send = fakeSend();
    const view = mount(
      baseOptions({
        dictation: engineOver(dictation.port),
        speech: speech.speech,
        readSpeaker: () => "bf_emma",
        send: send.send
      })
    );

    await act(async () => {
      await view.handle().start();
    });

    dictation.answers("Book a table for two.");
    await act(async () => {
      dictation.emit({ committed: "Book a table for two.", tentative: "", phase: "final" });
      await tick();
    });
    await act(async () => {
      send.calls[0]?.handlers.onDelta("The table is booked.");
      send.calls[0]?.handlers.onDone();
      await tick();
    });

    expect(speech.spoken).toEqual([["The table is booked."]]);
    // The old way still carries the choice, and the reply ends as spoken, not
    // as an interruption the shell could not detect.
    expect(speech.spokenOptions).toEqual([{ speaker: 21 }]);
    expect(view.handle().state).toBe("speaking");

    await act(async () => {
      speech.finish();
      await tick();
    });
    expect(view.handle().state).toBe("listening");

    await act(async () => {
      await view.handle().stop();
    });
    view.renderer.unmount();
  });

  test("a muted mode answers that it cannot hear a talk-over", () => {
    const calls: string[][] = [];
    const port: SpeechOutput = {
      availability: async () => ({ available: true, reason: null, voices: VOICES }),
      speak: async () => {},
      speakInterruptible: async (segments) => {
        calls.push([...segments]);
        return false;
      },
      stop: () => {},
      isSpeaking: () => false
    };
    // `false` is the hook's mute answer: the microphone is off, so the capture a
    // talk-over would need is the one a privacy pause just closed.
    const speech = settlingSpeech(
      () => port,
      () => false
    );

    expect(speech.interruptible?.()).toBe(false);
    // The method is still there; it is the mode, not the shell, that refuses.
    expect(typeof port.speakInterruptible).toBe("function");
    expect(calls).toEqual([]);
  });

  test("forwards the shell's playback-start report through the wrapper", () => {
    const listeners: Array<() => void> = [];
    const port: SpeechOutput = {
      availability: async () => ({ available: true, reason: null }),
      speak: async () => {},
      stop: () => {},
      isSpeaking: () => false,
      subscribeStarted(listener) {
        listeners.push(listener);
        return () => {
          listeners.length = 0;
        };
      }
    };
    const speech = settlingSpeech(
      () => port,
      () => true
    );

    let reports = 0;
    const release = speech.subscribeStarted?.(() => {
      reports += 1;
    });
    expect(reports).toBe(0);
    expect(listeners).toHaveLength(1);
    listeners[0]?.();
    expect(reports).toBe(1);
    release?.();
    expect(listeners).toHaveLength(0);
  });

  test("does not forward a filler's playback start as the reply's", async () => {
    const listeners: Array<() => void> = [];
    const spoken: string[][] = [];
    const port: SpeechOutput = {
      availability: async () => ({ available: true, reason: null }),
      speak(segments) {
        spoken.push([...segments]);
        return new Promise<void>(() => undefined);
      },
      stop: () => {},
      isSpeaking: () => false,
      subscribeStarted(listener) {
        listeners.push(listener);
        return () => {
          listeners.length = 0;
        };
      }
    };
    const speech = settlingSpeech(
      () => port,
      () => true
    );

    let reports = 0;
    speech.subscribeStarted?.(() => {
      reports += 1;
    });
    expect(listeners).toHaveLength(1);

    // The fallback filler path speaks through the port's own `speak`; its
    // playback state must not satisfy the reply's start wait.
    void speech.speakFiller?.(["One moment."]);
    await tick();
    expect(spoken).toEqual([["One moment."]]);
    listeners[0]?.();
    expect(reports).toBe(0);

    // The reply takes the port: its own report is forwarded once.
    void speech.speak(["Here is the answer."]);
    await tick();
    listeners[0]?.();
    expect(reports).toBe(1);
    speech.stop();
  });

  test("a reply silences a shared-port filler before taking the transport", async () => {
    const log: string[] = [];
    let endFiller = (): void => {};
    const port: SpeechOutput = {
      availability: async () => ({ available: true, reason: null }),
      speak(segments) {
        if (segments[0] === "One moment.") {
          log.push("speak filler");
          return new Promise<void>((resolve) => {
            endFiller = resolve;
          });
        }
        log.push("speak reply");
        return new Promise<void>(() => undefined);
      },
      stop() {
        log.push("stop");
        endFiller();
      },
      isSpeaking: () => false
    };
    const speech = settlingSpeech(
      () => port,
      () => true
    );

    void speech.speakFiller?.(["One moment."]);
    await tick();
    void speech.speak(["Here is the answer."]);
    await tick();

    expect(log).toEqual(["speak filler", "stop", "speak reply"]);
    speech.stop();
  });

  test("the first-frame filler stop still reaches a port with its own filler path", async () => {
    let fillerStops = 0;
    let stops = 0;
    let replySpoken = false;
    const port: SpeechOutput = {
      availability: async () => ({ available: true, reason: null }),
      speakFiller: () => new Promise<void>(() => undefined),
      stopFiller: () => {
        fillerStops += 1;
      },
      speak: () => {
        replySpoken = true;
        return new Promise<void>(() => undefined);
      },
      stop: () => {
        stops += 1;
      },
      isSpeaking: () => false
    };
    const speech = settlingSpeech(
      () => port,
      () => true
    );

    void speech.speakFiller?.(["One moment."]);
    await tick();
    void speech.speak(["Here is the answer."]);
    await tick();
    expect(replySpoken).toBe(true);

    speech.stopFiller?.();
    expect(fillerStops).toBe(1);
    expect(stops).toBe(0);
    speech.stop();
  });

  test("a stop during the speaker await retires the utterance before the port", async () => {
    let speaking = false;
    let releaseSpeaker = (): void => {};
    const speaker = new Promise<SpeechSpeakOptions>((resolve) => {
      releaseSpeaker = () => resolve({ speaker: 21 });
    });
    const calls: string[][] = [];
    const port: SpeechOutput = {
      availability: async () => ({ available: true, reason: null }),
      speak: async () => {},
      speakInterruptible: async (segments) => {
        calls.push([...segments]);
        speaking = true;
        return false;
      },
      stop: () => {
        speaking = false;
      },
      isSpeaking: () => speaking
    };
    const speech = settlingSpeech(
      () => port,
      () => true,
      () => speaker
    );

    const pending = speech.speakInterruptible?.(["One."]);
    expect(pending).toBeDefined();
    await tick();
    expect(calls).toEqual([]);

    // The stop lands while the speaker is still being resolved.
    speech.stop();
    releaseSpeaker();
    await pending;

    // The utterance the stop cut is not spoken: no batch reached the port.
    expect(calls).toEqual([]);
    expect(speaking).toBe(false);
  });

  test("a newer batch during the speaker await keeps only the newer one", async () => {
    let releaseSpeaker = (): void => {};
    const speaker = new Promise<SpeechSpeakOptions>((resolve) => {
      releaseSpeaker = () => resolve({ speaker: 21 });
    });
    const batches: Array<{ segments: readonly string[]; options?: SpeechSpeakOptions }> = [];
    const port: SpeechOutput = {
      availability: async () => ({ available: true, reason: null }),
      speak: async () => {},
      speakInterruptible: async (segments, options) => {
        batches.push({ segments, options });
        return false;
      },
      stop: () => {},
      isSpeaking: () => false
    };
    const speech = settlingSpeech(
      () => port,
      () => true,
      () => speaker
    );

    const interruptible = speech.speakInterruptible;
    expect(interruptible).toBeDefined();
    if (interruptible === undefined) throw new Error("the wrapper lost its interruptible path");
    const first = interruptible(["One."]);
    await tick();
    const second = interruptible(["Two."]);
    releaseSpeaker();
    await first;
    await second;

    // The replaced batch never reaches the port; the newer one carries the
    // same chosen speaker.
    expect(batches.map((batch) => batch.segments)).toEqual([["Two."]]);
    expect(batches[0]?.options).toEqual({ speaker: 21 });
  });
});

describe("every way out closes the microphone and the speaker", () => {
  test("the stop control cancels dictation, silences the filler, and settles a stuck speak", async () => {
    const clock = fakeClock();
    const dictation = fakeDictationPort();
    // A speaker whose `stop` silences the voice but does not settle `speak`:
    // the port's written contract does not promise that the promise settles.
    const speech = fakeSpeech();
    const send = fakeSend();
    const view = mount(
      baseOptions({
        dictation: engineOver(dictation.port),
        speech: speech.speech,
        send: send.send,
        now: clock.now,
        setTimer: clock.setTimer
      })
    );

    await act(async () => {
      await view.handle().start();
    });

    // Reach speaking: a reply segment is playing and its promise is held.
    dictation.answers("Tell me the weather.");
    await act(async () => {
      dictation.emit({ committed: "Tell me the weather", tentative: "", phase: "final" });
      await tick();
    });
    await act(async () => {
      send.calls[0]?.handlers.onDelta("It is mild and clear today. ");
      await tick();
    });
    expect(view.handle().state).toBe("speaking");
    expect(speech.spoken).toHaveLength(1);
    expect(speech.speech.isSpeaking()).toBe(true);

    await act(async () => {
      await view.handle().stop();
    });

    expect(view.handle().state).toBe("off");
    // The session stayed open through the reply, so the stop is what closes it:
    // it is cancelled, not settled as a finished utterance.
    expect(dictation.calls).toContain("cancelStream");
    expect(dictation.calls).not.toContain("stopStream");
    expect(speech.stops.length).toBeGreaterThan(0);
    // The device is actually quiet and the engine is idle, not merely told to
    // stop: `isSpeaking` still reading true would be a mode that ended on paper.
    expect(speech.speech.isSpeaking()).toBe(false);
    // The filler timer is gone, so a later wait cannot speak into a closed mode.
    expect(clock.pending()).toBe(0);
    clock.advance(10_000);
    await tick();
    expect(speech.spoken).toHaveLength(1);

    // The pump was released: a new turn speaks again instead of waiting on the
    // utterance the stop cut.
    await act(async () => {
      await view.handle().start();
    });
    dictation.answers("And tomorrow?");
    await act(async () => {
      dictation.emit({ committed: "And tomorrow", tentative: "", phase: "final" });
      await tick();
    });
    await act(async () => {
      send.calls[1]?.handlers.onDelta("Rain in the morning. ");
      send.calls[1]?.handlers.onDone();
      await tick();
    });
    expect(speech.spoken).toHaveLength(2);

    await act(async () => {
      await view.handle().stop();
    });
    view.renderer.unmount();
  });

  test("interrupt stops the speaker and opens the microphone", async () => {
    const dictation = fakeDictationPort();
    const speech = fakeSpeech();
    const send = fakeSend();
    const view = mount(
      baseOptions({
        dictation: engineOver(dictation.port),
        speech: speech.speech,
        send: send.send
      })
    );

    await act(async () => {
      await view.handle().start();
    });
    dictation.answers("Read that again.");
    await act(async () => {
      dictation.emit({ committed: "Read that again", tentative: "", phase: "final" });
      await tick();
    });
    await act(async () => {
      send.calls[0]?.handlers.onDelta("The first paragraph says, the answer is yes. ");
      await tick();
    });
    expect(view.handle().state).toBe("speaking");

    const stopsBefore = speech.stops.length;
    await act(async () => {
      await view.handle().interrupt();
    });

    expect(view.handle().state).toBe("listening");
    expect(speech.stops.length).toBeGreaterThan(stopsBefore);
    // The microphone was open during the reply, so a barge-in returns to it
    // instead of opening a second session.
    expect(dictation.calls.filter((call) => call === "startStream")).toHaveLength(1);

    await act(async () => {
      await view.handle().stop();
    });
    view.renderer.unmount();
  });

  test("a failed turn ends the mode with the microphone closed", async () => {
    const dictation = fakeDictationPort();
    const speech = fakeSpeech();
    const send = fakeSend("reject");
    const engine = engineOver(dictation.port);
    const view = mount(
      baseOptions({
        dictation: engine,
        speech: speech.speech,
        send: send.send
      })
    );

    await act(async () => {
      await view.handle().start();
    });
    dictation.answers("Anything at all.");
    await act(async () => {
      dictation.emit({ committed: "Anything at all", tentative: "", phase: "final" });
      await tick();
      await tick();
    });

    expect(view.handle().state).toBe("off");
    expect(view.handle().error).toBe(VOICE_TURN_FAILED);
    // The open session is cancelled with the mode, not settled as a turn.
    expect(dictation.calls).toContain("cancelStream");
    expect(dictation.calls).not.toContain("stopStream");
    expect(speech.stops.length).toBeGreaterThan(0);
    // The loop stopped itself on this path, but the microphone still goes back
    // to the composer the moment the mode is over: a claim left behind would
    // mute the reader's own dictation for the rest of the session.
    expect(engine.claimedBy()).toBe("composer");
    view.renderer.unmount();
  });

  test("silence keeps the open session instead of asking for a second one", async () => {
    // This shell would refuse a second session. The mode must not need one.
    const dictation = fakeDictationPort({ failAfter: 1 });
    const speech = fakeSpeech();
    const send = fakeSend();
    const engine = engineOver(dictation.port);
    const view = mount(baseOptions({ dictation: engine, speech: speech.speech, send: send.send }));

    await act(async () => {
      await view.handle().start();
    });
    // An empty transcript is not a message. The session that heard nothing is
    // still open, so there is nothing to reopen and nothing to refuse.
    await act(async () => {
      dictation.emit({ committed: "", tentative: "", phase: "final" });
      await tick();
      await tick();
      await tick();
    });

    expect(view.handle().state).toBe("listening");
    expect(view.handle().error).toBeNull();
    expect(dictation.calls.filter((call) => call === "startStream")).toHaveLength(1);
    expect(engine.claimedBy()).toBe("voice");

    await act(async () => {
      await view.handle().stop();
    });
    // Ending the mode hands the microphone back to the composer.
    expect(engine.claimedBy()).toBe("composer");
    view.renderer.unmount();
  });

  test("a barge-in returns to the session it was already on", async () => {
    // A shell that refuses every reopen: a barge-in must not need one.
    const dictation = fakeDictationPort({ failAfter: 1 });
    const speech = fakeSpeech();
    const send = fakeSend();
    const engine = engineOver(dictation.port);
    const view = mount(baseOptions({ dictation: engine, speech: speech.speech, send: send.send }));

    await act(async () => {
      await view.handle().start();
    });
    dictation.answers("Tell me the weather.");
    await act(async () => {
      dictation.emit({ committed: "Tell me the weather.", tentative: "", phase: "final" });
      await tick();
      await tick();
    });
    await act(async () => {
      send.calls[0]?.handlers.onDelta("It is mild and clear today. ");
      await tick();
    });
    expect(view.handle().state).toBe("speaking");

    await act(async () => {
      await view.handle().interrupt();
      await tick();
    });

    // The microphone stayed open through the reply, so the interruption lands
    // on it rather than on a session the shell would have to open again.
    expect(view.handle().state).toBe("listening");
    expect(view.handle().error).toBeNull();
    expect(dictation.calls.filter((call) => call === "startStream")).toHaveLength(1);
    expect(engine.claimedBy()).toBe("voice");

    await act(async () => {
      await view.handle().stop();
    });
    expect(engine.claimedBy()).toBe("composer");
    view.renderer.unmount();
  });

  test("ending the mode mid-sentence closes the microphone and sends nothing", async () => {
    const dictation = fakeDictationPort();
    const speech = fakeSpeech();
    const send = fakeSend();
    const view = mount(
      baseOptions({
        dictation: engineOver(dictation.port),
        speech: speech.speech,
        send: send.send
      })
    );

    await act(async () => {
      await view.handle().start();
    });
    // The reader is part-way through a sentence when they press the circle.
    await act(async () => {
      dictation.emit({ committed: "book a table", tentative: "for", phase: "listening" });
      await tick();
    });

    await act(async () => {
      await view.handle().stop();
    });

    // Ending the mode is not a send: the microphone closes and the unfinished
    // sentence goes with it, because nothing would be spoken back.
    expect(view.handle().state).toBe("off");
    expect(dictation.calls).toContain("cancelStream");
    expect(dictation.calls).not.toContain("stopStream");
    expect(send.calls).toEqual([]);
    view.renderer.unmount();
  });

  test("the chat reporting a failed turn ends the mode", async () => {
    const dictation = fakeDictationPort();
    const speech = fakeSpeech();
    const send = fakeSend();
    const engine = engineOver(dictation.port);
    const view = mount(baseOptions({ dictation: engine, speech: speech.speech, send: send.send }));

    await act(async () => {
      await view.handle().start();
    });
    expect(view.handle().state).toBe("listening");

    await view.rerender(
      baseOptions({ dictation: engine, speech: speech.speech, send: send.send, failed: true })
    );

    expect(view.handle().state).toBe("off");
    expect(dictation.calls).toContain("cancelStream");
    // Not just that a cancel was called: the device is quiet and the engine is
    // idle, which is the state a hidden microphone has.
    expect(engine.snapshot().phase).toBe("idle");
    expect(speech.speech.isSpeaking()).toBe(false);
    view.renderer.unmount();
  });

  test("a conversation switch ends the mode, but the first send does not", async () => {
    const dictation = fakeDictationPort();
    const speech = fakeSpeech();
    const send = fakeSend();
    const engine = engineOver(dictation.port);
    const props = {
      dictation: engine,
      speech: speech.speech,
      send: send.send
    };

    // A new chat has no conversation yet. The first send creates one, and that
    // is not a switch: the mode has to survive its own turn.
    const view = mount(baseOptions({ ...props, conversationId: null }));
    await act(async () => {
      await view.handle().start();
    });
    await view.rerender(baseOptions({ ...props, conversationId: null }));
    expect(view.handle().state).toBe("listening");

    await view.rerender(baseOptions({ ...props, conversationId: "new-chat" }));
    expect(view.handle().state).toBe("listening");

    await view.rerender(baseOptions({ ...props, conversationId: "other" }));
    expect(view.handle().state).toBe("off");
    expect(dictation.calls).toContain("cancelStream");
    expect(engine.snapshot().phase).toBe("idle");
    expect(speech.speech.isSpeaking()).toBe(false);
    view.renderer.unmount();
  });

  test("a conversation switch keys the cut checkpoint to the chat being left", async () => {
    const dictation = fakeDictationPort();
    const speech = fakeSpeech();
    const send = fakeSend();
    const checkpoints = createVoiceCheckpointStore();
    const props = {
      dictation: engineOver(dictation.port),
      speech: speech.speech,
      send: send.send,
      checkpoints
    };
    const view = mount(baseOptions({ ...props, conversationId: "chat-a" }));
    await act(async () => {
      await view.handle().start();
    });
    await act(async () => {
      dictation.emit({ committed: "Tell me", tentative: "", phase: "final" });
      await tick();
      await tick();
    });
    const handlers = send.calls[0]?.handlers;
    if (handlers === undefined) throw new Error("no turn was sent");
    await act(async () => {
      handlers.onDelta("First sentence. ");
      await tick();
      handlers.onDelta("Second sentence. ");
      await tick();
      speech.finish();
      await tick();
      handlers.onDone();
      await tick();
    });
    expect(speech.spoken).toEqual([["First sentence."], ["Second sentence."]]);

    // Switching chats stops the mode before the ref names the new chat, so the
    // cut checkpoint belongs to the reply that was actually cut.
    await view.rerender(baseOptions({ ...props, conversationId: "chat-b" }));
    expect(view.handle().state).toBe("off");
    expect(checkpoints.get("chat-a")?.remainder).toBe("Second sentence.");
    expect(checkpoints.get("chat-b")).toBeNull();
    view.renderer.unmount();
  });

  test("signing out ends the mode", async () => {
    const dictation = fakeDictationPort();
    const speech = fakeSpeech();
    const send = fakeSend();
    const engine = engineOver(dictation.port);
    const props = {
      dictation: engine,
      speech: speech.speech,
      send: send.send
    };
    const view = mount(baseOptions(props));

    await act(async () => {
      await view.handle().start();
    });
    await view.rerender(baseOptions({ ...props, signedIn: false }));

    expect(view.handle().state).toBe("off");
    expect(dictation.calls).toContain("cancelStream");
    expect(engine.snapshot().phase).toBe("idle");
    expect(speech.speech.isSpeaking()).toBe(false);
    view.renderer.unmount();
  });

  test("backgrounding the app ends the mode", async () => {
    const listeners = new Set<() => void>();
    const stub = {
      visibilityState: "visible" as DocumentVisibilityState,
      addEventListener: (_type: string, listener: () => void) => {
        listeners.add(listener);
      },
      removeEventListener: (_type: string, listener: () => void) => {
        listeners.delete(listener);
      }
    };
    const previous = Object.getOwnPropertyDescriptor(globalThis, "document");
    Object.defineProperty(globalThis, "document", { configurable: true, value: stub });
    restores.push(() => {
      if (previous === undefined) delete (globalThis as { document?: unknown }).document;
      else Object.defineProperty(globalThis, "document", previous);
    });

    const dictation = fakeDictationPort();
    const speech = fakeSpeech();
    const send = fakeSend();
    const engine = engineOver(dictation.port);
    const view = mount(
      baseOptions({
        dictation: engine,
        speech: speech.speech,
        send: send.send
      })
    );

    await act(async () => {
      await view.handle().start();
    });
    expect(view.handle().state).toBe("listening");

    stub.visibilityState = "hidden";
    await act(async () => {
      for (const listener of [...listeners]) listener();
      await tick();
    });

    expect(view.handle().state).toBe("off");
    expect(dictation.calls).toContain("cancelStream");
    expect(engine.snapshot().phase).toBe("idle");
    expect(speech.speech.isSpeaking()).toBe(false);
    act(() => {
      view.renderer.unmount();
    });
    expect(listeners.size).toBe(0);
  });

  test("leaving the surface ends the mode", async () => {
    const dictation = fakeDictationPort();
    const speech = fakeSpeech();
    const send = fakeSend();
    const engine = engineOver(dictation.port);
    const view = mount(
      baseOptions({
        dictation: engine,
        speech: speech.speech,
        send: send.send
      })
    );

    await act(async () => {
      await view.handle().start();
    });

    act(() => {
      view.renderer.unmount();
    });
    await tick();

    expect(dictation.calls).toContain("cancelStream");
    expect(speech.stops.length).toBeGreaterThan(0);
    expect(engine.snapshot().phase).toBe("idle");
    expect(speech.speech.isSpeaking()).toBe(false);
  });
});

/**
 * A turn waiting on the model, with a filler scheduled and nothing spoken yet,
 * which is the state every exit has to leave clean.
 */
function waitingTurn() {
  const clock = fakeClock();
  const dictation = fakeDictationPort();
  const speech = fakeSpeech();
  const send = fakeSend();
  const engine = engineOver(dictation.port);
  const props = {
    dictation: engine,
    speech: speech.speech,
    send: send.send,
    now: clock.now,
    setTimer: clock.setTimer
  };
  const view = mount(baseOptions(props));
  return { clock, dictation, speech, send, engine, props, view };
}

async function beginWaiting(turn: ReturnType<typeof waitingTurn>): Promise<void> {
  await act(async () => {
    await turn.view.handle().start();
  });
  turn.dictation.answers("What is the weather?");
  await act(async () => {
    turn.dictation.emit({ committed: "What is the weather", tentative: "", phase: "final" });
    await tick();
  });
  expect(turn.view.handle().state).toBe("thinking");
}

/** The filler is gone and nothing is said after the exit. */
async function expectQuiet(turn: ReturnType<typeof waitingTurn>): Promise<void> {
  expect(turn.clock.pending()).toBe(0);
  turn.clock.advance(10_000);
  await tick();
  expect(turn.speech.spoken).toHaveLength(0);
}

describe("every exit cancels a waiting filler", () => {
  test("a conversation switch", async () => {
    const turn = waitingTurn();
    await beginWaiting(turn);
    expect(turn.clock.pending()).toBe(1);

    await turn.view.rerender(baseOptions({ ...turn.props, conversationId: "other" }));

    expect(turn.view.handle().state).toBe("off");
    await expectQuiet(turn);
    turn.view.renderer.unmount();
  });

  test("backgrounding the app", async () => {
    const listeners = new Set<() => void>();
    const stub = {
      visibilityState: "visible" as DocumentVisibilityState,
      addEventListener: (_type: string, listener: () => void) => {
        listeners.add(listener);
      },
      removeEventListener: (_type: string, listener: () => void) => {
        listeners.delete(listener);
      }
    };
    const previous = Object.getOwnPropertyDescriptor(globalThis, "document");
    Object.defineProperty(globalThis, "document", { configurable: true, value: stub });
    restores.push(() => {
      if (previous === undefined) delete (globalThis as { document?: unknown }).document;
      else Object.defineProperty(globalThis, "document", previous);
    });

    const turn = waitingTurn();
    await beginWaiting(turn);
    expect(turn.clock.pending()).toBe(1);

    stub.visibilityState = "hidden";
    await act(async () => {
      for (const listener of [...listeners]) listener();
      await tick();
    });

    expect(turn.view.handle().state).toBe("off");
    await expectQuiet(turn);
    turn.view.renderer.unmount();
  });

  test("signing out", async () => {
    const turn = waitingTurn();
    await beginWaiting(turn);
    expect(turn.clock.pending()).toBe(1);

    await turn.view.rerender(baseOptions({ ...turn.props, signedIn: false }));

    expect(turn.view.handle().state).toBe("off");
    await expectQuiet(turn);
    turn.view.renderer.unmount();
  });
});
