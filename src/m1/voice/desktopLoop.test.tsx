/**
 * The hands-free loop across the desktop boundary.
 *
 * The loop, the dictation engine and the speech adapter are the shipped ones.
 * Only the Tauri bridge is a double, and it answers what the Rust shell
 * promises: one mode-level capture (`dictation_live_*`), a reply pushed into
 * that capture through `speech_speak_interruptible`, and a capture that closes
 * only when the mode ends or the reader pauses it.
 *
 * The point of this file is the call shape the fakes beside the loop cannot
 * show: the microphone opens once for the mode, the second spoken turn arrives
 * on that same capture, a talk-over keeps it, and the exit closes it once.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { act, create, type ReactTestRenderer } from "react-test-renderer";

import { createSpeechOutput, type Listen } from "@/adapters/native/speech";
import type { Invoke } from "@/platform/invoke";
import { createDictation, type DictationPort, type DictationStreamEvent } from "../dictation";
import type { VoiceLoopHandlers } from "../voiceLoop";
import {
  VOICE_CAPTURE_LOST,
  VOICE_NO_RENDER_REFERENCE,
  useM1VoiceLoop,
  type M1VoiceLoopHandle,
  type M1VoiceLoopOptions
} from "./useM1VoiceLoop";
import { voiceTurnFailure } from "./voiceCopy";

/** Lets every settled promise run. */
function tick(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

/** Who holds the shell's one microphone, or `null` when it is closed. */
type Capture = "live" | null;

/**
 * The desktop shell, as Rust answers.
 *
 * `capture` is the whole contract: one microphone for the mode. A start while
 * it is held is refused exactly as `claim_microphone` refuses it, so a test
 * that opens a second capture fails where the app would. The reply is pushed
 * into the capture that is already open rather than being given one of its own.
 */
function fakeDesktop(options: { noRenderReference?: boolean } = {}) {
  const calls: string[] = [];
  let capture: Capture = null;
  let paused = false;
  let reply: ((outcome: { bargedIn: boolean; atMs: number }) => void) | null = null;
  let oneWay: (() => void) | null = null;
  /** The streaming job this shell keeps open across the reply, if any. */
  let stream: number | null = null;
  /** Every segment the streaming job was fed, in order. */
  const streamed: string[][] = [];
  const listeners = new Set<(event: DictationStreamEvent) => void>();
  const events = new Map<string, Set<(payload: unknown) => void>>();

  const emitShell = (event: string, payload: unknown): void => {
    for (const handler of [...(events.get(event) ?? [])]) handler(payload);
  };

  const invoke: Invoke = async (command, args): Promise<unknown> => {
    calls.push(command);
    const busy = (): never => {
      throw { code: "decode-failed", message: "a dictation is already running" };
    };
    switch (command) {
      case "dictation_live_start":
        if (capture !== null) busy();
        // `interruptible_render()` runs before the claim, so a shell with no
        // playback reference refuses without taking the microphone.
        if (options.noRenderReference === true) {
          throw { code: "no-render-reference", message: "no output device" };
        }
        capture = "live";
        paused = false;
        return null;
      case "dictation_live_stop":
        capture = null;
        paused = false;
        return null;
      case "dictation_live_pause":
        paused = true;
        return null;
      case "dictation_live_resume":
        paused = false;
        return null;
      case "speech_available":
        return { available: true, reason: null };
      case "speech_speak_interruptible": {
        // The mode's capture is the only one there is: the reply is played
        // into it, and a missing one is the shell's one-capture refusal.
        if (capture !== "live" || paused) busy();
        return await new Promise<{ bargedIn: boolean; atMs: number }>((resolve) => {
          reply = resolve;
        });
      }
      case "speech_open_interruptible": {
        // One job for the whole reply, fed as its sentences settle.
        if (capture !== "live" || paused) busy();
        stream = (stream ?? 0) + 1;
        return stream;
      }
      case "speech_push": {
        if (stream === null) throw { code: "failed", message: "no stream" };
        const segments = Array.isArray(args["segments"]) ? (args["segments"] as string[]) : [];
        streamed.push([...segments]);
        return null;
      }
      case "speech_close_interruptible": {
        return await new Promise<{ bargedIn: boolean; atMs: number }>((resolve) => {
          reply = resolve;
        });
      }
      case "speech_speak":
        await new Promise<void>((resolve) => {
          oneWay = resolve;
        });
        return null;
      case "speech_stop": {
        const answer = reply;
        reply = null;
        answer?.({ bargedIn: false, atMs: 0 });
        oneWay?.();
        oneWay = null;
        // A stop ends the streaming job too: it is the same one reply.
        stream = null;
        return null;
      }
      default:
        return null;
    }
  };

  const listen: Listen = async (event, handler) => {
    const handlers = events.get(event) ?? new Set<(payload: unknown) => void>();
    handlers.add(handler);
    events.set(event, handlers);
    return () => {
      handlers.delete(handler);
    };
  };

  const port: DictationPort = {
    status: async () => ({ available: true, code: null }),
    start: async () => {
      // `claim_microphone` refuses a one-shot while the live slot is held, so
      // the double does too: a test can prove the slot really came back.
      if (capture !== null) {
        throw { code: "decode-failed", message: "a dictation is already running" };
      }
      calls.push("dictation_start");
    },
    stop: async () => ({ text: "", capped: false }),
    cancel: async () => {
      calls.push("dictation_cancel");
    },
    startLive: async () => {
      await invoke("dictation_live_start", {});
    },
    stopLive: async () => {
      await invoke("dictation_live_stop", {});
    },
    pauseLive: async () => {
      await invoke("dictation_live_pause", {});
    },
    resumeLive: async () => {
      await invoke("dictation_live_resume", {});
    },
    onLiveError: (listener) => {
      const handlers = events.get("dictation://live-error") ?? new Set();
      handlers.add((payload: unknown) => {
        const code = (payload as { code?: unknown } | null)?.code;
        if (typeof code === "string") listener(code as never);
      });
      events.set("dictation://live-error", handlers);
      return () => {
        handlers.clear();
      };
    },
    onTurnError: (listener) => {
      const handlers = events.get("dictation://turn-error") ?? new Set();
      handlers.add((payload: unknown) => {
        const code = (payload as { code?: unknown } | null)?.code;
        if (typeof code === "string") listener(code as never);
      });
      events.set("dictation://turn-error", handlers);
      return () => {
        handlers.clear();
      };
    },
    onTranscript: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    }
  };

  return {
    port,
    speech: () => createSpeechOutput({ invoke, listen, shell: () => "desktop" }),
    calls,
    capture: () => capture,
    paused: () => paused,
    /** One `dictation://transcript` event, as the capture worker emits it. */
    says(event: DictationStreamEvent): void {
      for (const listener of [...listeners]) listener(event);
    },
    /** The user talks over the reply: the shell reports it and keeps hearing. */
    bargeIn(text: string): void {
      emitShell("speech://barge-in", { at_ms: 500 });
      const answer = reply;
      reply = null;
      answer?.({ bargedIn: true, atMs: 500 });
      for (const listener of [...listeners]) {
        listener({ committed: text, tentative: "", phase: "final" });
      }
    },
    /** The shell's first audible frame report for the reply being played. */
    playbackStarted(): void {
      emitShell("speech://state", { speaking: true, segment: 0 });
    },
    /** The reply played to its end. The capture is untouched. */
    playOut(): void {
      const answer = reply;
      reply = null;
      answer?.({ bargedIn: false, atMs: 0 });
    },
    /**
     * The one-way reply played to its end. A shell asked to speak without the
     * talk-over command holds no capture of its own, so ending it is all that
     * happens.
     */
    finishOneWay(): void {
      const done = oneWay;
      oneWay = null;
      done?.();
    },
    /**
     * The live session's capture could not stay open. Rust's worker exits but
     * keeps `slots.live` until `dictation_live_stop` takes it, so the slot is
     * deliberately left held here: that is the state the client must release.
     */
    loseCapture(code: string): void {
      emitShell("dictation://live-error", { code });
    },
    /** One turn failed to transcribe; the live capture stayed open. */
    turnFailed(code: string): void {
      emitShell("dictation://turn-error", { code });
    },
    count(command: string): number {
      return calls.filter((call) => call === command).length;
    },
    /** The segments the one streaming job was fed, in order. */
    streamed: (): string[][] => streamed.map((batch) => [...batch])
  };
}

function mount(options: M1VoiceLoopOptions): {
  renderer: ReactTestRenderer;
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
    handle: () => {
      if (current === null) throw new Error("the hook did not run");
      return current;
    }
  };
}

function fakeSend() {
  const calls: Array<{ text: string; handlers: VoiceLoopHandlers }> = [];
  const send = async (text: string, handlers: VoiceLoopHandlers): Promise<void> => {
    calls.push({ text, handlers });
  };
  return { send, calls };
}

/** The mode on the desktop shell, with everything but the bridge real. */
function desktopMode(options: { noRenderReference?: boolean } = {}) {
  const shell = fakeDesktop(options);
  const send = fakeSend();
  const engine = createDictation(() => shell.port);
  const view = mount({
    enabled: true,
    conversationId: "conversation-1",
    signedIn: true,
    dictation: engine,
    speech: shell.speech(),
    send: send.send
  });
  return { shell, send, engine, view };
}

/** Starts the mode and says one sentence, ending in `thinking`. */
async function speakOnce(mode: ReturnType<typeof desktopMode>, said: string): Promise<void> {
  await act(async () => {
    await mode.view.handle().start();
  });
  await act(async () => {
    mode.shell.says({ committed: said, tentative: "", phase: "final" });
    await tick();
    await tick();
  });
}

/** Brings the mode to `speaking`, with the reply playing into the capture. */
async function reachSpeaking(mode: ReturnType<typeof desktopMode>): Promise<void> {
  await speakOnce(mode, "Tell me the weather.");
  await act(async () => {
    mode.send.calls[0]?.handlers.onDelta("It is mild and clear today. ");
    await tick();
    await tick();
    mode.shell.playbackStarted();
    await tick();
  });
}

/** Ends the current reply and lets the mode settle back into listening. */
async function playOut(mode: ReturnType<typeof desktopMode>): Promise<void> {
  await act(async () => {
    mode.send.calls[mode.send.calls.length - 1]?.handlers.onDone();
    await tick();
    mode.shell.playOut();
    await tick();
    await tick();
  });
}

let restores: Array<() => void> = [];

beforeEach(() => {
  restores = [];
});

afterEach(() => {
  for (const restore of restores) restore();
});

describe("the desktop call", () => {
  test("one capture hears two spoken turns, and only one start opened it", async () => {
    const mode = desktopMode();
    await act(async () => {
      await mode.view.handle().start();
    });
    expect(mode.shell.count("dictation_live_start")).toBe(1);
    expect(mode.shell.count("dictation_stream_start")).toBe(0);

    await act(async () => {
      mode.shell.says({ committed: "Tell me the weather.", tentative: "", phase: "final" });
      await tick();
      await tick();
    });

    // The mode is a call: the sentence was heard on the capture the entry
    // opened, and nothing was stopped to collect it.
    expect(mode.send.calls.map((call) => call.text)).toEqual(["Tell me the weather."]);
    expect(mode.shell.count("dictation_live_start")).toBe(1);
    expect(mode.shell.count("dictation_stream_start")).toBe(0);
    expect(mode.shell.count("dictation_live_stop")).toBe(0);
    expect(mode.shell.capture()).toBe("live");
    expect(mode.view.handle().state).toBe("thinking");

    await act(async () => {
      mode.send.calls[0]?.handlers.onDelta("It is mild and clear today. ");
      await tick();
    });
    await playOut(mode);
    expect(mode.view.handle().state).toBe("listening");
    expect(mode.shell.capture()).toBe("live");

    // The second sentence is heard through the same open capture.
    await act(async () => {
      mode.shell.says({ committed: "No, tomorrow instead.", tentative: "", phase: "final" });
      await tick();
      await tick();
    });

    expect(mode.send.calls.map((call) => call.text)).toEqual([
      "Tell me the weather.",
      "No, tomorrow instead."
    ]);
    expect(mode.shell.count("dictation_live_start")).toBe(1);
    expect(mode.shell.count("dictation_stream_start")).toBe(0);
    expect(mode.shell.count("dictation_live_stop")).toBe(0);
    expect(mode.shell.capture()).toBe("live");

    await act(async () => {
      await mode.view.handle().stop();
    });
    mode.view.renderer.unmount();
  });

  test("a mute pauses the one capture and unmute resumes without a new start", async () => {
    const mode = desktopMode();
    await act(async () => {
      await mode.view.handle().start();
    });
    expect(mode.shell.capture()).toBe("live");

    await act(async () => {
      await mode.view.handle().toggleMute();
      await tick();
    });

    // The privacy pause reached the capture itself, not only the orb.
    expect(mode.view.handle().muted).toBe(true);
    expect(mode.shell.paused()).toBe(true);
    expect(mode.shell.count("dictation_live_pause")).toBe(1);
    const starts = mode.shell.count("dictation_live_start");

    await act(async () => {
      await mode.view.handle().toggleMute();
      await tick();
    });

    expect(mode.view.handle().muted).toBe(false);
    expect(mode.shell.paused()).toBe(false);
    expect(mode.shell.count("dictation_live_resume")).toBe(1);
    // Unmuting resumed the session the mode holds: no new start, no stop.
    expect(mode.shell.count("dictation_live_start")).toBe(starts);
    expect(mode.shell.count("dictation_live_stop")).toBe(0);
    expect(mode.view.handle().state).toBe("listening");
    expect(mode.engine.snapshot().phase).toBe("recording");

    await act(async () => {
      await mode.view.handle().stop();
    });
    mode.view.renderer.unmount();
  });

  test("a sentence over the reply keeps the capture and is sent", async () => {
    const mode = desktopMode();
    await reachSpeaking(mode);

    // The reply plays into the mode's capture; no second capture exists.
    expect(mode.shell.count("speech_open_interruptible")).toBe(1);
    expect(mode.shell.capture()).toBe("live");
    expect(mode.view.handle().state).toBe("speaking");

    await act(async () => {
      mode.shell.bargeIn("No, tomorrow instead.");
      await tick();
      await tick();
    });

    // The interrupting sentence is the next turn, heard on the capture that
    // was already open, and the capture was never paused or reopened.
    expect(mode.send.calls.map((call) => call.text)).toEqual([
      "Tell me the weather.",
      "No, tomorrow instead."
    ]);
    expect(mode.shell.count("dictation_live_start")).toBe(1);
    expect(mode.shell.count("dictation_stream_start")).toBe(0);
    expect(mode.shell.count("dictation_live_pause")).toBe(0);
    expect(mode.shell.capture()).toBe("live");
    expect(mode.engine.snapshot().phase).toBe("recording");

    await act(async () => {
      await mode.view.handle().stop();
    });
    mode.view.renderer.unmount();
  });

  test("a reply that plays out leaves the capture open", async () => {
    const mode = desktopMode();
    await reachSpeaking(mode);
    const starts = mode.shell.count("dictation_live_start");
    const stops = mode.shell.count("dictation_live_stop");

    await playOut(mode);

    expect(mode.shell.count("dictation_live_start")).toBe(starts);
    expect(mode.shell.count("dictation_live_stop")).toBe(stops);
    expect(mode.shell.count("dictation_stream_cancel")).toBe(0);
    expect(mode.view.handle().state).toBe("listening");
    expect(mode.shell.capture()).toBe("live");

    await act(async () => {
      await mode.view.handle().stop();
    });
    mode.view.renderer.unmount();
  });

  test("one streaming job carries every sentence of the reply", async () => {
    const mode = desktopMode();
    await reachSpeaking(mode);
    await tick();

    // The first sentence opened the job; it travelled with the open.
    expect(mode.shell.count("speech_open_interruptible")).toBe(1);
    expect(mode.shell.streamed()).toEqual([["It is mild and clear today."]]);

    await act(async () => {
      mode.send.calls[0]?.handlers.onDelta("The evening is cooler. ");
      await tick();
    });

    // The second sentence is a push into the same job, not a second call.
    expect(mode.shell.count("speech_open_interruptible")).toBe(1);
    expect(mode.shell.streamed()).toEqual([
      ["It is mild and clear today."],
      ["The evening is cooler."]
    ]);

    await playOut(mode);
    expect(mode.shell.count("speech_speak_interruptible")).toBe(0);
    expect(mode.view.handle().state).toBe("listening");

    await act(async () => {
      await mode.view.handle().stop();
    });
    mode.view.renderer.unmount();
  });

  test("a reply that announced no playback still settles on desktop", async () => {
    // Desktop streams expose `heard()`, but the desktop surface has never
    // ended a mode over a reply it could not play. The silent-reply report is
    // the phone call's, where an unheard reply used to leave the sheet saying
    // it spoke; changing this path would be a new desktop outcome under a
    // phone fix.
    const mode = desktopMode();
    await reachSpeaking(mode);
    await act(async () => {
      mode.send.calls[0]?.handlers.onDone();
      await tick();
    });
    await playOut(mode);

    expect(mode.view.handle().error).toBeNull();
    expect(mode.view.handle().state).toBe("listening");
    expect(mode.shell.capture()).toBe("live");

    await act(async () => {
      await mode.view.handle().stop();
    });
    mode.view.renderer.unmount();
  });

  test("the exit closes the capture once", async () => {
    const mode = desktopMode();
    await act(async () => {
      await mode.view.handle().start();
    });
    expect(mode.shell.capture()).toBe("live");

    await act(async () => {
      await mode.view.handle().stop();
    });
    expect(mode.shell.count("dictation_live_stop")).toBe(1);
    expect(mode.shell.capture()).toBeNull();
    expect(mode.engine.snapshot().phase).toBe("idle");
    expect(mode.view.handle().state).toBe("off");

    // A second stop has nothing to close.
    await act(async () => {
      await mode.view.handle().stop();
    });
    expect(mode.shell.count("dictation_live_stop")).toBe(1);
    mode.view.renderer.unmount();
  });

  test("unmounting the surface closes the capture", async () => {
    const mode = desktopMode();
    await act(async () => {
      await mode.view.handle().start();
    });
    expect(mode.shell.capture()).toBe("live");

    // Navigation is an exit with no stop button: the mode is never a
    // background task, and the one release path still runs.
    await act(async () => {
      mode.view.renderer.unmount();
      await tick();
      await tick();
    });

    expect(mode.shell.count("dictation_live_stop")).toBe(1);
    expect(mode.shell.capture()).toBeNull();
  });

  test("a capture that cannot stay open ends the mode with an error and releases the slot", async () => {
    const mode = desktopMode();
    await act(async () => {
      await mode.view.handle().start();
    });
    expect(mode.view.handle().state).toBe("listening");

    await act(async () => {
      mode.shell.loseCapture("no-input-device");
      await tick();
      await tick();
    });

    // The mode says why instead of claiming to listen, and never falls back to
    // a capture per turn.
    expect(mode.view.handle().state).toBe("off");
    expect(mode.view.handle().error).toBe(VOICE_CAPTURE_LOST);
    expect(mode.shell.count("dictation_live_start")).toBe(1);
    expect(mode.shell.count("dictation_stream_start")).toBe(0);
    // The failure is an exit like any other: Rust's slot comes back, so the
    // next microphone path in the app is not refused until a restart.
    expect(mode.shell.count("dictation_live_stop")).toBe(1);
    expect(mode.shell.capture()).toBeNull();
    // A composer dictation now opens on the same process.
    await expect(mode.engine.start()).resolves.toBeUndefined();
    mode.engine.cancel();
    mode.view.renderer.unmount();
  });

  test("a failed transcription keeps the mode listening on the same capture and lets the next turn be sent", async () => {
    const mode = desktopMode();
    await act(async () => {
      await mode.view.handle().start();
    });
    expect(mode.shell.capture()).toBe("live");

    await act(async () => {
      mode.shell.says({ committed: "", tentative: "", phase: "transcribing" });
      mode.shell.turnFailed("service-unavailable");
      await tick();
      await tick();
    });

    // The mode stays on: the capture is the one the mode opened, the surface
    // says the real reason, and nothing claims the microphone stopped.
    expect(mode.view.handle().state).toBe("listening");
    expect(mode.view.handle().error).toBe(voiceTurnFailure("service-unavailable"));
    expect(mode.view.handle().error).not.toBe(VOICE_CAPTURE_LOST);
    expect(mode.view.handle().error).not.toContain("microphone stopped");
    expect(mode.shell.capture()).toBe("live");
    expect(mode.shell.count("dictation_live_start")).toBe(1);
    expect(mode.shell.count("dictation_live_stop")).toBe(0);
    expect(mode.engine.claimedBy()).toBe("voice");

    // The next turn arrives on the same capture and reaches send.
    await act(async () => {
      mode.shell.says({ committed: "What is two plus two?", tentative: "", phase: "final" });
      await tick();
      await tick();
    });
    expect(mode.send.calls.map((call) => call.text)).toEqual(["What is two plus two?"]);
    expect(mode.view.handle().state).toBe("thinking");
    expect(mode.view.handle().error).toBeNull();

    // A real exit still closes the one capture once.
    await act(async () => {
      await mode.view.handle().stop();
    });
    expect(mode.view.handle().state).toBe("off");
    expect(mode.view.handle().error).toBeNull();
    expect(mode.shell.count("dictation_live_start")).toBe(1);
    expect(mode.shell.count("dictation_live_stop")).toBe(1);
    expect(mode.shell.capture()).toBeNull();
    mode.view.renderer.unmount();
  });

  test("a desktop local decode failure keeps listening and says the turn was not read on this device", async () => {
    const mode = desktopMode();
    await act(async () => {
      await mode.view.handle().start();
    });

    await act(async () => {
      mode.shell.says({ committed: "", tentative: "", phase: "transcribing" });
      mode.shell.turnFailed("decode-failed");
      await tick();
      await tick();
    });

    expect(mode.view.handle().state).toBe("listening");
    expect(mode.view.handle().error).toBe(voiceTurnFailure("decode-failed"));
    expect(mode.view.handle().error).toContain("on this device");
    expect(mode.view.handle().error).not.toBe(VOICE_CAPTURE_LOST);
    expect(mode.shell.capture()).toBe("live");
    expect(mode.shell.count("dictation_live_start")).toBe(1);
    expect(mode.shell.count("dictation_live_stop")).toBe(0);

    await act(async () => {
      await mode.view.handle().stop();
    });
    expect(mode.shell.count("dictation_live_stop")).toBe(1);
    expect(mode.shell.capture()).toBeNull();
    mode.view.renderer.unmount();
  });

  test("a shell with no render reference refuses the mode instead of starting one-way", async () => {
    const mode = desktopMode({ noRenderReference: true });

    await act(async () => {
      await mode.view.handle().start();
    });

    // The refusal is the shell's own sentence, not a generic microphone one:
    // the microphone exists, what is missing is the ability to hear over the
    // reply. The mode is off, and no capture was opened by a fallback.
    expect(mode.view.handle().state).toBe("off");
    expect(mode.view.handle().error).toBe(VOICE_NO_RENDER_REFERENCE);
    expect(mode.shell.count("dictation_live_start")).toBe(1);
    expect(mode.shell.count("dictation_stream_start")).toBe(0);
    expect(mode.shell.capture()).toBeNull();
    mode.view.renderer.unmount();
  });

  test("the exit after a talk-over closes the capture it kept", async () => {
    const mode = desktopMode();
    await reachSpeaking(mode);
    await act(async () => {
      mode.shell.bargeIn("No, tomorrow instead.");
      await tick();
      await tick();
    });
    expect(mode.shell.capture()).toBe("live");

    await act(async () => {
      await mode.view.handle().stop();
    });

    expect(mode.shell.count("dictation_live_stop")).toBe(1);
    expect(mode.shell.capture()).toBeNull();
    expect(mode.engine.snapshot().phase).toBe("idle");
    expect(mode.view.handle().state).toBe("off");
    mode.view.renderer.unmount();
  });

  test("mute during the reply pauses the capture and unmute resumes it", async () => {
    const mode = desktopMode();
    await reachSpeaking(mode);

    await act(async () => {
      await mode.view.handle().toggleMute();
      await tick();
    });
    expect(mode.view.handle().muted).toBe(true);
    expect(mode.shell.paused()).toBe(true);
    expect(mode.shell.count("dictation_live_pause")).toBe(1);

    await act(async () => {
      await mode.view.handle().toggleMute();
      await tick();
    });
    expect(mode.view.handle().muted).toBe(false);
    expect(mode.shell.paused()).toBe(false);
    expect(mode.shell.count("dictation_live_resume")).toBe(1);
    // One session for the whole mode, mute or not.
    expect(mode.shell.count("dictation_live_start")).toBe(1);
    expect(mode.shell.count("dictation_live_stop")).toBe(0);

    await act(async () => {
      await mode.view.handle().stop();
    });
    mode.view.renderer.unmount();
  });
});
