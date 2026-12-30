/**
 * The hands-free loop on a phone shell.
 *
 * The loop, the phone dictation port and the platform speech adapter are the
 * shipped ones; only the Tauri bridge is a double, and it answers what the
 * plugins promise: `dictation_stream_*` over the OS recogniser, and
 * `speech_available` / `speech_speak` / `speech_stop` from the platform engine
 * with a `speak` that settles on finish or on a stop.
 *
 * No phone build, simulator run or device test exists in this environment, so
 * these tests are the whole claim: with those answers, the mode is one call.
 * The OS recogniser ends its own session at each final result, so a phone's
 * capture is opened per turn and reopened, paced, rather than held
 * for the whole call; the words it reported are the turn. A platform engine has
 * no device render reference, so the loop opens no talk-over capture over it
 * and does not offer `speakInterruptible`. On Android's cloud voice, which has
 * a real render reference on Android 13+ with a verified platform AEC, the loop
 * may open an echo-cancelled talk-over stream during the reply; the plugin
 * forwards gate-approved live speech plus AEC-cleaned raw pre-roll and cuts
 * the reply on sustained speech. Refusal keeps the mode one-way, and the
 * capture returns to ordinary listening at reply end. The platform fallback
 * stays one-way.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { act, create, type ReactTestRenderer } from "react-test-renderer";

import { createSpeechOutput } from "@/adapters/native/speech";
import type { Invoke } from "@/platform/invoke";
import {
  createDictation,
  nativeDictationPort,
  type DictationStreamEvent,
  type PluginListenerPort
} from "../dictation";
import {
  createVoiceLoop,
  WORDLESS_REOPEN_DELAY_MS,
  type VoiceLoopHandlers
} from "../voiceLoop";
import { createLoopSpeechOutput } from "./loopSpeech";
import { VOICE_START_REFUSALS } from "./voiceCopy";
import {
  useM1VoiceLoop,
  voiceChatAvailable,
  voiceModeKeepsBackground,
  type M1VoiceLoopHandle,
  type M1VoiceLoopOptions
} from "./useM1VoiceLoop";

/** Lets every settled promise run. */
function tick(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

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

type PhoneShell = "ios" | "android";

/** The three speech commands each phone plugin registers, in its own namespace. */
function speechCommands(shell: PhoneShell) {
  const namespace = shell === "ios" ? "plugin:ios-speech" : "plugin:android-tts";
  return {
    available: `${namespace}|speech_available`,
    speak: `${namespace}|speech_speak`,
    stop: `${namespace}|speech_stop`
  };
}

/**
 * A phone shell, as the plugins answer.
 *
 * `speech_speak` resolves when the reply finishes or a `speech_stop` cuts it,
 * which is the settle the loop relies on; the test decides when playback ends.
 */
function fakePhone(
  shell: PhoneShell = "ios",
  options: {
    bundled?: boolean;
    talkOverRefusal?: string;
    interruptible?: boolean;
    refuseStartOnce?: { code: string; message: string };
    beforeRefuseStart?: () => void;
    holdStartOnce?: { until: Promise<void>; beforeWait?: () => void };
  } = {}
) {
  const commands = speechCommands(shell);
  /**
   * The app's own commands, which this build registers beside the plugin. They
   * answer only when the fixture says this shell reaches the app cloud voice.
   */
  const bundled = options.bundled === true;
  const calls: string[] = [];
  /** Every stream open, tagged by whether it asked for the talk-over capture. */
  const streamStarts: Array<"listen" | "talk-over"> = [];
  /** The final transcript the recogniser settled on. */
  let heard = "";
  let hasVoice = true;
  const spoken: string[][] = [];
  const replies: Array<() => void> = [];
  let speaking = false;
  let closeBarged = false;
  const channels = new Set<(payload: unknown) => void>();
  const shellEvents = new Map<string, Set<(payload: unknown) => void>>();

  const invoke: Invoke = async (command, args) => {
    calls.push(command);
    switch (command) {
      case "plugin:dictation|status":
        return { available: true, code: null };
      case "plugin:dictation|stream_start": {
        const talkOver = args["talkOver"] === true;
        streamStarts.push(talkOver ? "talk-over" : "listen");
        if (!talkOver && options.refuseStartOnce !== undefined && streamStarts.length === 1) {
          options.beforeRefuseStart?.();
          throw options.refuseStartOnce;
        }
        if (!talkOver && options.holdStartOnce !== undefined && streamStarts.length === 1) {
          options.holdStartOnce.beforeWait?.();
          await options.holdStartOnce.until;
        }
        if (talkOver && options.talkOverRefusal !== undefined) {
          throw new Error(options.talkOverRefusal);
        }
        return null;
      }
      case "plugin:dictation|stream_stop":
        return heard;
      case "plugin:dictation|stream_cancel":
        return null;
      case commands.available:
        return hasVoice
          ? { available: true, reason: null }
          : { available: false, reason: "no-local-voice" };
      // The second name is the app's own command, when this build registers it
      // beside the plugin.
      case commands.speak:
      case "speech_speak": {
        const segments = Array.isArray(args["segments"]) ? (args["segments"] as string[]) : [];
        spoken.push([...segments]);
        if (segments.length === 0) return null;
        speaking = true;
        return new Promise<void>((resolve) => {
          replies.push(() => {
            speaking = false;
            resolve();
          });
        });
      }
      case "speech_speak_interruptible": {
        const segments = Array.isArray(args["segments"]) ? (args["segments"] as string[]) : [];
        spoken.push([...segments]);
        if (segments.length === 0) return { bargedIn: false, atMs: 0 };
        speaking = true;
        return new Promise<{ bargedIn: boolean; atMs: number }>((resolve) => {
          replies.push(() => {
            speaking = false;
            resolve({ bargedIn: false, atMs: 0 });
          });
        });
      }
      case "speech_open_interruptible":
        speaking = true;
        return 11;
      case "speech_open":
        speaking = true;
        return 21;
      case "speech_close":
        return new Promise<null>((resolve) => {
          replies.push(() => {
            speaking = false;
            resolve(null);
          });
        });
      case "speech_push": {
        const segments = Array.isArray(args["segments"]) ? (args["segments"] as string[]) : [];
        if (segments.length > 0) {
          spoken.push([...segments]);
          // Each pushed batch plays; the test ends it with `finishesSpeaking`.
          replies.push(() => {
            speaking = false;
          });
        }
        return null;
      }
      case "speech_close_interruptible": {
        // Closing waits for the queued audio to play out, as the shell does.
        return new Promise<{ bargedIn: boolean; atMs: number }>((resolve) => {
          replies.push(() => {
            speaking = false;
            const bargedIn = closeBarged;
            closeBarged = false;
            resolve({ bargedIn, atMs: bargedIn ? 100 : 0 });
          });
        });
      }
      case commands.stop:
      case "speech_stop": {
        speaking = false;
        // A stop cuts the reply it replaced and settles its caller.
        for (const reply of replies.splice(0)) reply();
        return null;
      }
      case "speech_available":
        return bundled
          ? {
              available: true,
              reason: null,
              voices: [{ index: 0, name: "af_heart" }],
              defaultSpeaker: 0,
              interruptible: options.interruptible ?? true
            }
          : { available: false, reason: "model-missing" };
      default:
        return null;
    }
  };

  const listenPlugin: PluginListenerPort = async (_plugin, _event, listener) => {
    channels.add(listener);
    return () => {
      channels.delete(listener);
    };
  };

  return {
    shell,
    commands,
    calls,
    spoken,
    listenPlugin,
    /** The engine the app builds on this shell, over the plugin namespace. */
    engine: () => createDictation(() => nativeDictationPort(invoke, "mobile", listenPlugin)),
    /** The adapter the loop speaks through on this shell. */
    speech: () =>
      createSpeechOutput({
        invoke,
        shell: () => shell
      }),
    /**
     * The port the live loop builds for itself on this shell: the bundle when
     * this build ships it, the platform plugin otherwise.
     */
    loopSpeech: () =>
      createLoopSpeechOutput({
        invoke,
        shell: () => shell,
        language: () => "en-US",
        listen: async (event, handler) => {
          const handlers = shellEvents.get(event) ?? new Set<(payload: unknown) => void>();
          handlers.add(handler as (payload: unknown) => void);
          shellEvents.set(event, handlers);
          return () => {
            handlers.delete(handler as (payload: unknown) => void);
          };
        }
      }),
    /** The shell's first audible frame report for the reply being played. */
    playbackStarted(): void {
      for (const handler of [...(shellEvents.get("speech://state") ?? [])]) {
        handler({ speaking: true, segment: 0 });
      }
    },
    /** The words the recogniser settles on when the microphone closes. */
    hears(text: string): void {
      heard = text;
    },
    /** One `dictation://transcript` event, as the plugin channel delivers it. */
    says(event: DictationStreamEvent): void {
      for (const channel of [...channels]) channel(event);
    },
    /** Ends the current utterance, as the platform delegate reports it. */
    finishesSpeaking(): void {
      const reply = replies.shift();
      reply?.();
    },
    /** Resolves every queued playback settle for the current reply. */
    finishesAll(): void {
      for (const reply of replies.splice(0)) reply();
      speaking = false;
    },
    /** Makes the next interruptible stream close report a talk-over cut. */
    bargesOnClose(): void {
      closeBarged = true;
    },
    isSpeaking: () => speaking,
    withNoVoice(): void {
      hasVoice = false;
    },
    count: (command: string) => calls.filter((call) => call === command).length,
    starts: () => calls.filter((call) => call === "plugin:dictation|stream_start").length,
    streamStarts,
    stops: () => calls.filter((call) => call === "plugin:dictation|stream_stop").length
  };
}

type Phone = ReturnType<typeof fakePhone>;

function fakeSend(outcome: "ok" | "reject" = "ok") {
  const calls: Array<{ text: string; handlers: VoiceLoopHandlers }> = [];
  const send = async (text: string, handlers: VoiceLoopHandlers): Promise<void> => {
    calls.push({ text, handlers });
    if (outcome === "reject") throw new Error("the turn did not leave");
  };
  return { send, calls };
}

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

/** The devices a phone build would hand the mode, plus a send. */
function phoneOptions(
  phone: Phone,
  options: Partial<M1VoiceLoopOptions> & { send: M1VoiceLoopOptions["send"] }
): M1VoiceLoopOptions {
  return {
    // Reachability is the contract's, not this test's: the phone cell plus the
    // shell's own answer, which the fake here stands in for. If either the row
    // or the shell went away, every test below would open nothing.
    enabled: voiceChatAvailable(phone.shell, () => true),
    conversationId: "conversation-1",
    signedIn: true,
    dictation: phone.engine(),
    speech: phone.speech(),
    ...options
  };
}

/** Starts the mode and says one sentence, ending in `thinking`. */
async function speakOnce(view: ReturnType<typeof mount>, phone: Phone, said: string) {
  await act(async () => {
    await view.handle().start();
  });
  phone.hears(said);
  await act(async () => {
    phone.says({ committed: said, tentative: "", phase: "final" });
    await tick();
    await tick();
  });
}

/** Brings the mode to `speaking`, with one reply segment on the wire. */
async function reachSpeaking(
  view: ReturnType<typeof mount>,
  phone: Phone,
  send: ReturnType<typeof fakeSend>
) {
  await speakOnce(view, phone, "Tell me the weather.");
  await act(async () => {
    send.calls[0]?.handlers.onDelta("It is mild and clear today. ");
    await tick();
    await tick();
    phone.playbackStarted();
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

describe("one hands-free turn on a phone", () => {
  test("starting the loop opens exactly one dictation session", async () => {
    const phone = fakePhone("ios");
    const send = fakeSend();
    const view = mount(phoneOptions(phone, { send: send.send }));

    await act(async () => {
      await view.handle().start();
    });

    // One session, opened once: two starts would mean two recognisers on one
    // microphone, which is the failure this test exists to catch.
    expect(phone.starts()).toBe(1);
    expect(phone.stops()).toBe(0);
    expect(phone.calls).toContain("plugin:dictation|stream_start");
    // The one-capture call shape is desktop-only; a phone recogniser is not
    // given the live session commands at all.
    expect(phone.calls).not.toContain("dictation_live_start");
    expect(phone.calls.some((call) => call.includes("transcribe"))).toBe(false);
    expect(phone.calls.some((call) => call.includes("phone-call"))).toBe(false);
    expect(phone.calls.some((call) => call.includes("/v1/audio/transcriptions"))).toBe(false);
    expect(view.handle().state).toBe("listening");
    expect(view.handle().error).toBeNull();

    await act(async () => {
      await view.handle().stop();
    });
    view.renderer.unmount();
  });

  test("a denied microphone prompt says which permission and the next press works", async () => {
    const phone = fakePhone("android", {
      refuseStartOnce: {
        code: "permission-denied",
        message: "Microphone access is not allowed for Cottage."
      }
    });
    const send = fakeSend();
    const view = mount(phoneOptions(phone, { send: send.send }));

    await act(async () => {
      await view.handle().start();
    });

    expect(phone.starts()).toBe(1);
    expect(view.handle().state).toBe("off");
    expect(view.handle().error).toBe(VOICE_START_REFUSALS["permission-denied"]);

    await act(async () => {
      await view.handle().start();
    });

    expect(phone.starts()).toBe(2);
    expect(view.handle().state).toBe("listening");
    expect(view.handle().error).toBeNull();

    await act(async () => {
      await view.handle().stop();
    });
    view.renderer.unmount();
  });

  test("a denied permission prompt that hides the Android page still says why the first press did not start", async () => {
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

    const hide = (): void => {
      stub.visibilityState = "hidden";
      for (const listener of [...listeners]) listener();
    };
    const phone = fakePhone("android", {
      refuseStartOnce: {
        code: "permission-denied",
        message: "Microphone access is not allowed for Cottage."
      },
      beforeRefuseStart: hide
    });
    const send = fakeSend();
    const view = mount(phoneOptions(phone, { send: send.send, keepInBackground: true }));

    await act(async () => {
      await view.handle().start();
      await tick();
      await tick();
    });

    expect(view.handle().state).toBe("off");
    expect(view.handle().error).toBe(VOICE_START_REFUSALS["permission-denied"]);

    stub.visibilityState = "visible";
    await act(async () => {
      for (const listener of [...listeners]) listener();
      await tick();
    });
    await act(async () => {
      await view.handle().start();
    });

    expect(phone.starts()).toBe(2);
    expect(view.handle().state).toBe("listening");
    expect(view.handle().error).toBeNull();

    await act(async () => {
      await view.handle().stop();
    });
    view.renderer.unmount();
  });

  test("the first press opens listening after the Android microphone prompt hides the page", async () => {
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

    let grant!: () => void;
    const granted = new Promise<void>((resolve) => {
      grant = resolve;
    });
    const phone = fakePhone("android", {
      holdStartOnce: {
        until: granted,
        beforeWait: () => {
          stub.visibilityState = "hidden";
          for (const listener of [...listeners]) listener();
        }
      }
    });
    const send = fakeSend();
    const view = mount(phoneOptions(phone, { send: send.send, keepInBackground: true }));

    let starting!: Promise<void>;
    await act(async () => {
      starting = view.handle().start();
      await tick();
      await tick();
    });
    expect(phone.calls).not.toContain("plugin:dictation|stream_cancel");
    expect(view.handle().state).toBe("listening");

    stub.visibilityState = "visible";
    await act(async () => {
      for (const listener of [...listeners]) listener();
      grant();
      await starting;
      await tick();
    });

    expect(phone.starts()).toBe(1);
    expect(view.handle().state).toBe("listening");
    expect(view.handle().error).toBeNull();

    await act(async () => {
      await view.handle().stop();
    });
    view.renderer.unmount();
  });

  test("the reply is spoken without stopping the recogniser, and listening opens the next session", async () => {
    const phone = fakePhone("ios");
    const send = fakeSend();
    const view = mount(phoneOptions(phone, { send: send.send }));

    await speakOnce(view, phone, "Book a table for two.");

    // The turn left with the words the recogniser reported, and the session
    // that heard them was never stopped: the OS ended it at its own final.
    expect(send.calls.map((call) => call.text)).toEqual(["Book a table for two."]);
    expect(phone.stops()).toBe(0);
    expect(view.handle().state).toBe("thinking");

    await act(async () => {
      send.calls[0]?.handlers.onDelta("The Riverside has a table at seven. ");
      await tick();
    });

    expect(view.handle().state).toBe("speaking");
    expect(phone.spoken).toEqual([["The Riverside has a table at seven."]]);

    // A call, in order: the engine was handed the first word without the
    // recogniser being stopped first, and no second session was opened.
    expect(phone.calls).not.toContain("plugin:dictation|stream_stop");
    expect(phone.calls).toContain(phone.commands.speak);
    expect(phone.starts()).toBe(1);

    await act(async () => {
      send.calls[0]?.handlers.onDone();
      await tick();
      phone.finishesSpeaking();
      await tick();
      await tick();
    });

    expect(view.handle().state).toBe("listening");
    // The OS recogniser ended the session at its final, so returning to
    // listening opens the session the next turn will be heard on. The reply
    // itself was never cut: nothing stopped the recogniser to speak.
    expect(phone.starts()).toBe(2);

    await act(async () => {
      await view.handle().stop();
    });
    view.renderer.unmount();
  });

  test("a reply that plays out does not stop the recogniser", async () => {
    const phone = fakePhone("android");
    const send = fakeSend();
    const view = mount(phoneOptions(phone, { send: send.send }));

    await reachSpeaking(view, phone, send);
    const starts = phone.starts();

    await act(async () => {
      send.calls[0]?.handlers.onDone();
      await tick();
      phone.finishesSpeaking();
      await tick();
      await tick();
    });

    // The reply ending is not the call ending, and it is not the recogniser's
    // ending either: the OS ended the session that heard the turn at its final,
    // and nothing asked it to stop. Only exit, mute and failure close a session.
    expect(view.handle().state).toBe("listening");
    expect(phone.starts()).toBe(starts + 1);
    expect(phone.stops()).toBe(0);
    expect(phone.calls).not.toContain("plugin:dictation|stream_cancel");

    await act(async () => {
      await view.handle().stop();
    });
    view.renderer.unmount();
  });

  test("words that settle while the reply plays are the next turn, on the same session", async () => {
    const phone = fakePhone("ios");
    const send = fakeSend();
    const view = mount(phoneOptions(phone, { send: send.send }));

    await reachSpeaking(view, phone, send);
    expect(view.handle().state).toBe("speaking");
    expect(phone.isSpeaking()).toBe(true);

    // The platform recogniser is still listening. It settles a sentence while
    // the platform engine is speaking; that is a barge-in by the same rule the
    // desktop path applies, even though this engine cannot cancel its own echo.
    phone.hears("No, tomorrow instead.");
    await act(async () => {
      phone.says({ committed: "No, tomorrow instead.", tentative: "", phase: "final" });
      await tick();
      await tick();
    });

    expect(phone.isSpeaking()).toBe(false);
    expect(send.calls.map((call) => call.text)).toEqual([
      "Tell me the weather.",
      "No, tomorrow instead."
    ]);
    expect(view.handle().state).toBe("thinking");
    // The interruption was heard on the session that was already open, and that
    // final ended it: no new session is open yet. The next listen opens the one
    // this turn's reply will be followed on.
    expect(phone.starts()).toBe(1);

    await act(async () => {
      await view.handle().stop();
    });
    view.renderer.unmount();
  });

  test("mute during the reply closes the recogniser and unmute reopens it at once", async () => {
    const phone = fakePhone("ios");
    const send = fakeSend();
    const view = mount(phoneOptions(phone, { send: send.send }));

    await reachSpeaking(view, phone, send);
    expect(phone.isSpeaking()).toBe(true);
    const starts = phone.starts();

    await act(async () => {
      await view.handle().toggleMute();
      await tick();
    });

    // The privacy pause closes the recogniser, not just the orb.
    expect(view.handle().muted).toBe(true);
    expect(phone.calls).toContain("plugin:dictation|stream_cancel");

    await act(async () => {
      await view.handle().toggleMute();
      await tick();
    });

    // This engine has no render reference, so the reply does not own the
    // microphone: unmute reopens the recogniser while it still plays, which is
    // what lets a phone hear the sentence that interrupts.
    expect(view.handle().muted).toBe(false);
    expect(phone.starts()).toBe(starts + 1);

    await act(async () => {
      await view.handle().stop();
    });
    view.renderer.unmount();
  });

  test("a device with no on-device voice opens no microphone and says why", async () => {
    const phone = fakePhone("android");
    phone.withNoVoice();
    const send = fakeSend();
    const view = mount(phoneOptions(phone, { send: send.send }));

    await act(async () => {
      await view.handle().start();
    });

    // The control is drawn on the realm, and the press is what asks the
    // speaker: a phone with no local voice must not listen to a reply it can
    // never say.
    expect(phone.starts()).toBe(0);
    expect(view.handle().state).toBe("off");
    expect(view.handle().error).not.toBeNull();
    view.renderer.unmount();
  });
});

describe("the stop control on a phone", () => {
  test("stops the speech and closes the microphone in one action", async () => {
    const phone = fakePhone("android");
    const send = fakeSend();
    const engine = phone.engine();
    const view = mount(phoneOptions(phone, { dictation: engine, send: send.send }));

    await reachSpeaking(view, phone, send);
    expect(view.handle().state).toBe("speaking");
    expect(phone.isSpeaking()).toBe(true);

    // The bar's stop control is the mode's one stop, so this is that press.
    await act(async () => {
      await view.handle().stop();
    });

    expect(view.handle().state).toBe("off");
    expect(phone.calls).toContain(phone.commands.stop);
    expect(phone.isSpeaking()).toBe(false);
    expect(engine.snapshot().phase).toBe("idle");
    // The pointer never went back to the microphone, and nothing new was said.
    expect(phone.starts()).toBe(1);
    expect(phone.spoken).toHaveLength(1);

    view.renderer.unmount();
  });
});

describe("every way out on a phone", () => {
  test("a conversation switch stops the reply and closes the microphone", async () => {
    const phone = fakePhone("ios");
    const send = fakeSend();
    const engine = phone.engine();
    const options = phoneOptions(phone, { dictation: engine, send: send.send });
    const view = mount(options);

    await reachSpeaking(view, phone, send);
    expect(view.handle().state).toBe("speaking");

    await view.rerender({ ...options, conversationId: "another-conversation" });

    expect(view.handle().state).toBe("off");
    expect(phone.calls).toContain(phone.commands.stop);
    expect(phone.isSpeaking()).toBe(false);
    expect(engine.snapshot().phase).toBe("idle");
    // The mode ends on the turn it belonged to: nothing reopens the microphone.
    expect(phone.starts()).toBe(1);
    view.renderer.unmount();
  });

  test("navigation ends the mode and cancels the recogniser", async () => {
    const phone = fakePhone("ios");
    const send = fakeSend();
    const engine = phone.engine();
    const view = mount(phoneOptions(phone, { dictation: engine, send: send.send }));

    await act(async () => {
      await view.handle().start();
    });
    expect(view.handle().state).toBe("listening");

    act(() => {
      view.renderer.unmount();
    });
    await tick();

    // Leaving the surface is the mode's last exit: the session is cancelled,
    // not merely forgotten.
    expect(phone.calls).toContain("plugin:dictation|stream_cancel");
    expect(engine.snapshot().phase).toBe("idle");
    expect(phone.isSpeaking()).toBe(false);
  });

  test("a failed turn ends the mode and cancels the recogniser", async () => {
    const phone = fakePhone("ios");
    const send = fakeSend("reject");
    const engine = phone.engine();
    const view = mount(phoneOptions(phone, { dictation: engine, send: send.send }));

    await act(async () => {
      await view.handle().start();
    });
    phone.hears("Book a table for two.");
    await act(async () => {
      phone.says({ committed: "Book a table for two.", tentative: "", phase: "final" });
      await tick();
      await tick();
    });

    // A turn that did not leave is not a mode that keeps listening behind an
    // error note: the failure is reported and the microphone closes with it.
    expect(view.handle().state).toBe("off");
    expect(view.handle().error).not.toBeNull();
    expect(phone.calls).toContain("plugin:dictation|stream_cancel");
    expect(engine.snapshot().phase).toBe("idle");
    expect(phone.isSpeaking()).toBe(false);
    view.renderer.unmount();
  });

  test("a recogniser that cannot hold a session keeps the mode listening", async () => {
    const clock = fakeClock();
    const phone = fakePhone("android");
    const send = fakeSend();
    const engine = phone.engine();
    const view = mount(
      phoneOptions(phone, {
        dictation: engine,
        send: send.send,
        now: clock.now,
        setTimer: clock.setTimer
      })
    );

    await act(async () => {
      await view.handle().start();
    });

    // The shell ends every session as soon as it opens. Silence never ends
    // hands-free mode: every empty final reopens on the paced cadence.
    const silentFinals = 5;
    for (let attempt = 0; attempt < silentFinals; attempt += 1) {
      await act(async () => {
        phone.says({ committed: "", tentative: "", phase: "final" });
        await tick();
        clock.advance(WORDLESS_REOPEN_DELAY_MS);
        await tick();
        await tick();
      });
    }

    expect(view.handle().state).toBe("listening");
    expect(view.handle().error).toBe(null);
    expect(phone.starts()).toBe(silentFinals + 1);
    view.renderer.unmount();
  });

  test("signing out ends the mode and cancels the recogniser", async () => {
    const clock = fakeClock();
    const phone = fakePhone("android");
    const send = fakeSend();
    const engine = phone.engine();
    const options = phoneOptions(phone, {
      dictation: engine,
      send: send.send,
      now: clock.now,
      setTimer: clock.setTimer
    });
    const view = mount(options);

    await act(async () => {
      await view.handle().start();
    });
    expect(view.handle().state).toBe("listening");

    await view.rerender({ ...options, signedIn: false });

    expect(view.handle().state).toBe("off");
    expect(phone.calls).toContain("plugin:dictation|stream_cancel");
    expect(engine.snapshot().phase).toBe("idle");
    expect(clock.pending()).toBe(0);
    view.renderer.unmount();
  });

  test("backgrounding ends the mode and cancels a waiting filler", async () => {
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

    const clock = fakeClock();
    const phone = fakePhone("ios");
    const send = fakeSend();
    const view = mount(
      phoneOptions(phone, { send: send.send, now: clock.now, setTimer: clock.setTimer })
    );

    await speakOnce(view, phone, "What is the weather?");

    expect(view.handle().state).toBe("thinking");
    expect(clock.pending()).toBe(1);

    stub.visibilityState = "hidden";
    await act(async () => {
      for (const listener of [...listeners]) listener();
      await tick();
    });

    expect(view.handle().state).toBe("off");
    expect(clock.pending()).toBe(0);
    // A cancelled filler never reaches the speaker, even long after its delay.
    clock.advance(10_000);
    await tick();
    expect(phone.spoken).toHaveLength(0);
    view.renderer.unmount();
  });

  test("only Android keeps voice mode across a hidden page", () => {
    expect(voiceModeKeepsBackground("android")).toBe(true);
    for (const realm of ["desktop", "ios", "web", null] as const) {
      expect(voiceModeKeepsBackground(realm)).toBe(false);
    }
  });

  test("backgrounding keeps an Android mode on and reopens its capture on return", async () => {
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

    const clock = fakeClock();
    const phone = fakePhone("android");
    const send = fakeSend();
    const view = mount(
      phoneOptions(phone, {
        send: send.send,
        keepInBackground: true,
        now: clock.now,
        setTimer: clock.setTimer
      })
    );

    await act(async () => {
      await view.handle().start();
    });
    expect(view.handle().state).toBe("listening");
    expect(phone.starts()).toBe(1);

    // An external app — a device action such as setting an alarm — hides the
    // page. The mode stays on, only its capture closes.
    stub.visibilityState = "hidden";
    await act(async () => {
      for (const listener of [...listeners]) listener();
      await tick();
      await tick();
    });
    expect(view.handle().state).toBe("listening");
    expect(view.handle().error).toBeNull();
    expect(phone.calls).toContain("plugin:dictation|stream_cancel");
    expect(phone.starts()).toBe(1);

    // Returning reopens the capture without asking the reader to start again.
    stub.visibilityState = "visible";
    await act(async () => {
      for (const listener of [...listeners]) listener();
      await tick();
      await tick();
    });
    expect(view.handle().state).toBe("listening");
    expect(view.handle().muted).toBe(false);
    expect(phone.starts()).toBe(2);
    view.renderer.unmount();
  });

  test("a manual mute stays muted when an Android mode returns from background", async () => {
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

    const phone = fakePhone("android");
    const send = fakeSend();
    const view = mount(phoneOptions(phone, { send: send.send, keepInBackground: true }));
    await act(async () => {
      await view.handle().start();
      await view.handle().toggleMute();
    });
    const starts = phone.starts();
    expect(view.handle().muted).toBe(true);

    stub.visibilityState = "hidden";
    await act(async () => {
      for (const listener of [...listeners]) listener();
      await tick();
    });
    stub.visibilityState = "visible";
    await act(async () => {
      for (const listener of [...listeners]) listener();
      await tick();
      await tick();
    });
    expect(view.handle().state).toBe("listening");
    expect(view.handle().muted).toBe(true);
    expect(phone.starts()).toBe(starts);
    view.renderer.unmount();
  });
});

describe("the loop's own answers on a phone", () => {
  /** The loop over the phone engines, wired as the surface wires it. */
  function phoneLoop(
    phone: Phone,
    send: (text: string, handlers: VoiceLoopHandlers) => Promise<void>,
    onError: (error: unknown) => void
  ) {
    const clock = fakeClock();
    const engine = phone.engine();
    const loop = createVoiceLoop({
      dictation: {
        start: () => engine.startStreaming(),
        startTalkOver: () => engine.startTalkOver!(),
        cancel: async () => {
          engine.cancelStreaming();
        },
        capture: () => engine.snapshot().phase === "recording",
        endsOnFinal: () => engine.endsOnFinal === true,
        subscribe: (listener) => engine.subscribeTranscript(listener)
      },
      speech: phone.speech(),
      send,
      onError,
      now: clock.now,
      setTimer: clock.setTimer
    });
    return { loop, engine, clock };
  }

  test("a failed send returns to listening and reports once", async () => {
    const phone = fakePhone("android");
    const errors: unknown[] = [];
    const sent: string[] = [];
    const { loop } = phoneLoop(
      phone,
      async (text) => {
        sent.push(text);
        throw new Error("the turn did not leave");
      },
      (error) => errors.push(error)
    );

    await loop.start();
    phone.hears("Read me the news.");
    phone.says({ committed: "Read me the news.", tentative: "", phase: "final" });
    await tick();
    await tick();

    expect(sent).toEqual(["Read me the news."]);
    // One report for one failure, and the microphone is open again rather than
    // listening behind a note that never cleared.
    expect(errors).toHaveLength(1);
    expect(loop.state()).toBe("listening");
    // The recogniser ended its session at the final, so listening again is a
    // new session rather than the one that heard the turn.
    expect(phone.starts()).toBe(2);

    await loop.stop();
  });

  test("an empty transcript returns to listening without sending", async () => {
    const phone = fakePhone("ios");
    const sent: string[] = [];
    const { loop, engine, clock } = phoneLoop(
      phone,
      async (text) => {
        sent.push(text);
      },
      () => {}
    );

    await loop.start();
    // The OS recogniser heard nothing and settled on nothing. Its final ended
    // the session, so no microphone is open when it arrives.
    phone.hears("");
    phone.says({ committed: "", tentative: "", phase: "final" });
    await tick();
    // The reopen after a wordless final is paced, so a failed recogniser cannot
    // restart the shell in a hot loop.
    clock.advance(WORDLESS_REOPEN_DELAY_MS);
    await tick();
    await tick();

    expect(sent).toEqual([]);
    // Still listening, and over a microphone that is actually open: the mode
    // reopens the session the recogniser ended, so the next turn is heard
    // rather than announced over silence.
    expect(loop.state()).toBe("listening");
    expect(phone.starts()).toBe(2);
    expect(engine.snapshot().phase).toBe("recording");
    expect(phone.spoken).toHaveLength(0);

    await loop.stop();
  });

  test("a recogniser that ends every session without words keeps the mode listening", async () => {
    const phone = fakePhone("android");
    const errors: unknown[] = [];
    const { loop, engine, clock } = phoneLoop(
      phone,
      async () => {},
      (error) => errors.push(error)
    );

    await loop.start();
    expect(phone.starts()).toBe(1);

    // Silence on a shell that ends each session never ends the mode: every
    // empty final reopens one paced session, without a count or a bound.
    const silentFinals = 5;
    for (let attempt = 0; attempt < silentFinals; attempt += 1) {
      phone.says({ committed: "", tentative: "", phase: "final" });
      await tick();
      clock.advance(WORDLESS_REOPEN_DELAY_MS);
      await tick();
      await tick();
    }

    expect(phone.starts()).toBe(silentFinals + 1);
    expect(loop.state()).toBe("listening");
    expect(errors).toHaveLength(0);
    expect(engine.snapshot().phase).toBe("recording");
    expect(phone.stops()).toBe(0);
  });

  test("a word between silent sessions keeps the mode listening", async () => {
    const phone = fakePhone("ios");
    const errors: unknown[] = [];
    const { loop, engine, clock } = phoneLoop(
      phone,
      async () => {},
      (error) => errors.push(error)
    );

    await loop.start();

    // Wordless finals reopen on the paced cadence without a count or a bound.
    for (let attempt = 0; attempt < 2; attempt += 1) {
      phone.says({ committed: "", tentative: "", phase: "final" });
      await tick();
      clock.advance(WORDLESS_REOPEN_DELAY_MS);
      await tick();
      await tick();
    }
    expect(phone.starts()).toBe(3);
    expect(errors).toHaveLength(0);

    // A word, even one not yet settled, is heard; subsequent silent finals
    // still reopen rather than ending the mode.
    phone.says({ committed: "Hold on", tentative: "", phase: "listening" });
    await tick();

    phone.says({ committed: "", tentative: "", phase: "final" });
    await tick();
    clock.advance(WORDLESS_REOPEN_DELAY_MS);
    await tick();
    await tick();
    expect(phone.starts()).toBe(4);
    expect(loop.state()).toBe("listening");
    expect(errors).toHaveLength(0);

    phone.says({ committed: "", tentative: "", phase: "final" });
    await tick();
    clock.advance(WORDLESS_REOPEN_DELAY_MS);
    await tick();
    await tick();
    expect(phone.starts()).toBe(5);
    expect(loop.state()).toBe("listening");
    expect(errors).toHaveLength(0);

    phone.says({ committed: "", tentative: "", phase: "final" });
    await tick();
    clock.advance(WORDLESS_REOPEN_DELAY_MS);
    await tick();
    await tick();
    expect(phone.starts()).toBe(6);
    expect(loop.state()).toBe("listening");
    expect(errors).toHaveLength(0);
    expect(engine.snapshot().phase).toBe("recording");
  });

  test("a normal spoken turn adds exactly one reopen and no paced retry", async () => {
    const phone = fakePhone("ios");
    const errors: unknown[] = [];
    const { loop, clock } = phoneLoop(
      phone,
      async (_text, handlers) => {
        handlers.onDone();
      },
      (error) => errors.push(error)
    );

    await loop.start();
    phone.hears("Book a room.");
    phone.says({ committed: "Book a room.", tentative: "", phase: "final" });
    await tick();
    await tick();

    expect(loop.state()).toBe("listening");
    expect(phone.starts()).toBe(2);
    // A spoken final reopens on its own turn, not on the paced wordless path.
    expect(clock.pending()).toBe(0);
    expect(errors).toHaveLength(0);
  });

  test("the platform speaker's stop settles the turn it cut", async () => {
    const phone = fakePhone("ios");
    const { loop } = phoneLoop(
      phone,
      async (_text, handlers) => {
        handlers.onDelta("The first paragraph says the answer is yes. ");
      },
      () => {}
    );

    await loop.start();
    phone.hears("Read that again.");
    phone.says({ committed: "Read that again.", tentative: "", phase: "final" });
    await tick();
    await tick();
    expect(loop.state()).toBe("speaking");
    expect(phone.isSpeaking()).toBe(true);

    await loop.interrupt();
    // Returning to listening opens the session the OS ended at its final, so
    // the mode reaches the microphone a tick after the cut rather than holding
    // one it no longer has.
    await tick();
    await tick();

    // The adapter's own settle, not a hang: the mode returns to a microphone,
    // even though the shell never answered the cut utterance.
    expect(loop.state()).toBe("listening");
    expect(phone.isSpeaking()).toBe(false);
    expect(phone.starts()).toBe(2);
    // This engine has no render reference, so it was never asked to fake an
    // interruption: no interruptible command, and the only new session is the
    // one the next listen opened.
    expect(phone.calls).not.toContain("speech_speak_interruptible");
    expect(phone.speech().speakInterruptible).toBeUndefined();

    await loop.stop();
  });
});

describe("the loop's speaker on an Android build that ships the voice", () => {
  test("the reply is spoken by the app cloud voice and never by the platform plugin", async () => {
    const phone = fakePhone("android", { bundled: true });
    const send = fakeSend();
    const view = mount(
      phoneOptions(phone, {
        send: send.send,
        // The live app hands the hook no speaker: it builds the shell's own,
        // which on this shell is the bundle before the `TextToSpeech` plugin.
        speech: undefined,
        shellSpeech: () => phone.loopSpeech()
      })
    );

    await reachSpeaking(view, phone, send);

    expect(view.handle().state).toBe("speaking");
    // The claimed sentence reached the app's own voice through the streaming
    // talk-over path: the Android shell plays through cpal and holds a render
    // reference, so the reply is interruptible there too.
    expect(phone.count("speech_open_interruptible")).toBe(1);
    expect(phone.spoken).toEqual([["It is mild and clear today."]]);
    // The bug this test exists for: the phone's own voice was the speaker.
    expect(phone.count(phone.commands.speak)).toBe(0);
    expect(phone.count("speech_speak")).toBe(0);

    await act(async () => {
      await view.handle().stop();
    });
    view.renderer.unmount();
  });

  test("talking over the app cloud voice stops the reply and keeps the interrupting sentence", async () => {
    const phone = fakePhone("android", { bundled: true });
    const send = fakeSend();
    const view = mount(
      phoneOptions(phone, {
        send: send.send,
        speech: undefined,
        shellSpeech: () => phone.loopSpeech()
      })
    );

    await reachSpeaking(view, phone, send);
    await tick();
    await tick();

    // The OS recogniser ended the session that heard the first turn. A reply
    // on the app's own voice has a real render reference, so the loop opens
    // the echo-cancelled talk-over stream while the reply plays; the plugin
    // forwards gate-approved speech plus AEC-cleaned raw pre-roll and cuts the reply through
    // the shell when sustained speech starts.
    expect(view.handle().state).toBe("speaking");
    expect(phone.starts()).toBe(2);
    expect(phone.streamStarts).toEqual(["listen", "talk-over"]);
    expect(phone.count("speech_open_interruptible")).toBe(1);

    phone.hears("No, tomorrow instead.");
    await act(async () => {
      phone.says({ committed: "No, tomorrow instead.", tentative: "", phase: "final" });
      await tick();
      await tick();
    });

    expect(phone.isSpeaking()).toBe(false);
    expect(phone.count("speech_stop")).toBeGreaterThan(0);
    expect(send.calls.map((call) => call.text)).toEqual([
      "Tell me the weather.",
      "No, tomorrow instead."
    ]);
    expect(view.handle().state).toBe("thinking");

    await act(async () => {
      await view.handle().stop();
    });
    view.renderer.unmount();
  });

  test("a barge close while the talk-over capture is open hands back ordinary listening", async () => {
    const phone = fakePhone("android", { bundled: true });
    const send = fakeSend();
    const view = mount(
      phoneOptions(phone, {
        send: send.send,
        speech: undefined,
        shellSpeech: () => phone.loopSpeech()
      })
    );

    await reachSpeaking(view, phone, send);
    await tick();
    await tick();

    expect(view.handle().state).toBe("speaking");
    expect(phone.streamStarts).toEqual(["listen", "talk-over"]);
    expect(phone.count("speech_open_interruptible")).toBe(1);

    // The reply text finished and the stream close reports the talk-over cut
    // before the recogniser has delivered its final: the talk-over capture is
    // still open when the loop hears `bargedIn: true`.
    phone.bargesOnClose();
    await act(async () => {
      send.calls[0]?.handlers.onDone();
      await tick();
      await tick();
      phone.finishesAll();
      await tick();
      await tick();
      await tick();
    });

    expect(view.handle().state).toBe("listening");
    // The AEC-gated talk-over capture must be cancelled rather than left as
    // the listening session, and the next session must be an ordinary one.
    expect(phone.streamStarts).toEqual(["listen", "talk-over", "listen"]);
    expect(phone.count("plugin:dictation|stream_cancel")).toBeGreaterThan(0);

    await act(async () => {
      await view.handle().stop();
    });
    view.renderer.unmount();
  });

  test("a wordless final while the bundled reply plays reopens the talk-over session", async () => {
    const clock = fakeClock();
    const phone = fakePhone("android", { bundled: true });
    const send = fakeSend();
    const view = mount(
      phoneOptions(phone, {
        send: send.send,
        speech: undefined,
        shellSpeech: () => phone.loopSpeech(),
        now: clock.now,
        setTimer: clock.setTimer
      })
    );

    await reachSpeaking(view, phone, send);
    await tick();
    await tick();
    expect(phone.starts()).toBe(2);

    // The recogniser ended its listening window on silence while the reply is
    // still playing. The reply has not ended, so the mode must reopen the
    // echo-cancelled talk-over stream rather than waiting for the reply to
    // finish.
    await act(async () => {
      phone.says({ committed: "", tentative: "", phase: "final" });
      await tick();
      clock.advance(WORDLESS_REOPEN_DELAY_MS);
      await tick();
      await tick();
    });

    expect(view.handle().state).toBe("speaking");
    expect(phone.starts()).toBe(3);
    expect(phone.streamStarts).toEqual(["listen", "talk-over", "talk-over"]);

    await act(async () => {
      await view.handle().stop();
    });
    view.renderer.unmount();
  });

  test("a reply whose talk-over capture is refused stays one-way, then hands listening back to the ordinary session", async () => {
    const phone = fakePhone("android", {
      bundled: true,
      talkOverRefusal: "aec-unavailable"
    });
    const send = fakeSend();
    const view = mount(
      phoneOptions(phone, {
        send: send.send,
        speech: undefined,
        shellSpeech: () => phone.loopSpeech()
      })
    );

    await reachSpeaking(view, phone, send);
    await tick();
    await tick();

    expect(view.handle().state).toBe("speaking");
    // The voice-mode reply asked explicitly for talk-over; the shell refused
    // it, so the loop stays one-way for the rest of this run.
    expect(phone.count("speech_open_interruptible")).toBe(1);
    expect(phone.streamStarts).toEqual(["listen", "talk-over"]);
    expect(phone.count("speech_stop")).toBe(0);

    await act(async () => {
      send.calls[0]?.handlers.onDone();
      await tick();
      await tick();
      phone.finishesAll();
      await tick();
      await tick();
    });

    // The reply is over: the refused talk-over left no capture, so the next
    // listen opens an ordinary recogniser session, not a second talk-over one.
    expect(view.handle().state).toBe("listening");
    expect(phone.streamStarts).toEqual(["listen", "talk-over", "listen"]);
    expect(phone.count("speech_open")).toBe(0);

    // The next reply is one-way: no new interruptible stream and no new
    // talk-over capture attempt.
    phone.hears("What about tomorrow?");
    await act(async () => {
      phone.says({ committed: "What about tomorrow?", tentative: "", phase: "final" });
      await tick();
      await tick();
    });
    expect(send.calls).toHaveLength(2);
    await act(async () => {
      send.calls[1]?.handlers.onDelta("It stays dry. ");
      await tick();
      await tick();
      phone.playbackStarted();
      await tick();
      await tick();
    });
    expect(view.handle().state).toBe("speaking");
    expect(phone.count("speech_open_interruptible")).toBe(1);
    expect(phone.count("speech_open")).toBe(1);
    expect(phone.streamStarts).toEqual(["listen", "talk-over", "listen"]);

    await act(async () => {
      await view.handle().stop();
    });
    view.renderer.unmount();
  });

  test("an old-API or no-AEC shell that answers non-interruptible opens no talk-over capture", async () => {
    const phone = fakePhone("android", { bundled: true, interruptible: false });
    const send = fakeSend();
    const view = mount(
      phoneOptions(phone, {
        send: send.send,
        speech: undefined,
        shellSpeech: () => phone.loopSpeech()
      })
    );

    await reachSpeaking(view, phone, send);
    await tick();
    await tick();

    expect(view.handle().state).toBe("speaking");
    expect(phone.count("speech_open_interruptible")).toBe(0);
    expect(phone.count("speech_open")).toBe(1);
    expect(phone.streamStarts).toEqual(["listen"]);
    expect(phone.count("speech_push")).toBeGreaterThan(0);

    await act(async () => {
      await view.handle().stop();
    });
    view.renderer.unmount();
  });

  test("a finished reply gives its talk-over capture back to ordinary listening", async () => {
    const phone = fakePhone("android", { bundled: true });
    const send = fakeSend();
    const view = mount(
      phoneOptions(phone, {
        send: send.send,
        speech: undefined,
        shellSpeech: () => phone.loopSpeech()
      })
    );

    await reachSpeaking(view, phone, send);
    await tick();
    await tick();
    expect(phone.streamStarts).toEqual(["listen", "talk-over"]);

    await act(async () => {
      send.calls[0]?.handlers.onDone();
      await tick();
      await tick();
      phone.finishesAll();
      await tick();
      await tick();
      await tick();
    });

    expect(view.handle().state).toBe("listening");
    // The talk-over capture is cancelled first; the listening capture is a
    // fresh ordinary stream, not the reply's AEC session left open.
    expect(phone.streamStarts).toEqual(["listen", "talk-over", "listen"]);
    expect(phone.count("plugin:dictation|stream_cancel")).toBeGreaterThan(0);

    await act(async () => {
      await view.handle().stop();
    });
    view.renderer.unmount();
  });

  test("the platform fallback on Android opens no talk-over session during a reply", async () => {
    const phone = fakePhone("android", { bundled: false });
    const send = fakeSend();
    const view = mount(
      phoneOptions(phone, {
        send: send.send,
        speech: undefined,
        shellSpeech: () => phone.loopSpeech()
      })
    );

    await reachSpeaking(view, phone, send);
    await tick();
    await tick();

    // The platform TextToSpeech engine has no render reference: the loop must
    // not fake a talk-over by keeping a recogniser open over it.
    expect(phone.starts()).toBe(1);
    expect(phone.streamStarts).toEqual(["listen"]);
    expect(phone.count(phone.commands.speak)).toBe(1);

    await act(async () => {
      await view.handle().stop();
    });
    view.renderer.unmount();
  });

  test("a build without the bundle speaks through the platform plugin, as before", async () => {
    const phone = fakePhone("android", { bundled: false });
    const send = fakeSend();
    const view = mount(
      phoneOptions(phone, {
        send: send.send,
        speech: undefined,
        shellSpeech: () => phone.loopSpeech()
      })
    );

    await reachSpeaking(view, phone, send);

    expect(phone.count(phone.commands.speak)).toBe(1);
    expect(phone.count("speech_speak")).toBe(0);
    expect(phone.spoken).toEqual([["It is mild and clear today."]]);

    await act(async () => {
      await view.handle().stop();
    });
    view.renderer.unmount();
  });

  test("a reply streamed in several batches keeps one engine", async () => {
    const phone = fakePhone("android", { bundled: true });
    const send = fakeSend();
    const view = mount(
      phoneOptions(phone, {
        send: send.send,
        speech: undefined,
        shellSpeech: () => phone.loopSpeech()
      })
    );

    await speakOnce(view, phone, "Tell me the weather.");
    await act(async () => {
      send.calls[0]?.handlers.onDelta("It is mild and clear today. ");
      await tick();
      await tick();
    });
    // The reader hears the first batch to its end; the rest of the reply arrives
    // afterwards, as a streamed reply does, so the loop speaks it as a second
    // batch of the same reply.
    await act(async () => {
      phone.finishesSpeaking();
      await tick();
      await tick();
    });
    await act(async () => {
      send.calls[0]?.handlers.onDelta("The word is 你好, which means hello. ");
      await tick();
      await tick();
    });

    // Both batches reached the app's own voice on the one open stream: the
    // engine chosen on the reply's first batch speaks the reply's last one too.
    expect(phone.count("speech_push")).toBe(2);
    expect(phone.count("speech_open_interruptible")).toBe(1);
    expect(phone.count(phone.commands.speak)).toBe(0);
    expect(phone.count("speech_speak")).toBe(0);

    await act(async () => {
      send.calls[0]?.handlers.onDone();
      await tick();
      phone.finishesSpeaking();
      await tick();
      await tick();
    });
    await act(async () => {
      await view.handle().stop();
    });
    view.renderer.unmount();
  });
});

describe("a filler never decides the reply's voice", () => {
  test("a reply in Han script after an English filler is spoken by the platform engine", async () => {
    const phone = fakePhone("android", { bundled: true });
    const send = fakeSend();
    const clock = fakeClock();
    const view = mount(
      phoneOptions(phone, {
        send: send.send,
        speech: undefined,
        shellSpeech: () => phone.loopSpeech(),
        // The filler is the loop's own timer, so the test can let it fire
        // without waiting in real time.
        now: clock.now,
        setTimer: clock.setTimer
      })
    );

    await speakOnce(view, phone, "How do you say hello?");

    // The wait is long enough for the canned phrase: the reader hears it while
    // the reply is still on its way.
    await act(async () => {
      clock.advance(800);
      await tick();
      await tick();
    });
    expect(phone.count("speech_speak")).toBe(1);
    // The phrase ends, as a completed utterance does, before the reply's first
    // words arrive: the filler is no longer playing when the reply is decided.
    await act(async () => {
      phone.finishesSpeaking();
      await tick();
    });

    // The reply quotes Han script, which the bundle's English lexicon cannot
    // read. The reply's own first batch decides the engine, not the filler.
    await act(async () => {
      send.calls[0]?.handlers.onDelta("The word is 你好, which means hello. ");
      await tick();
      await tick();
    });

    // The bundle heard only the filler; the reply went to the platform voice.
    expect(phone.count("speech_speak")).toBe(1);
    expect(phone.count(phone.commands.speak)).toBe(1);
    expect(phone.spoken).toEqual([["One moment."], ["The word is 你好, which means hello."]]);

    await act(async () => {
      await view.handle().stop();
    });
    view.renderer.unmount();
  });
});
