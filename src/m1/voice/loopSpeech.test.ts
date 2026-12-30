/**
 * The hands-free loop's speaker, per shell.
 *
 * The loop, the routing port and the native transports are the shipped ones;
 * only the Tauri bridge is a double, and it answers what each shell promises:
 * the app's own `speech_*` commands on desktop and Android, and the platform
 * plugin's names on the phones.
 *
 * The claim these tests make is the bug they were written for: on an Android
 * shell whose bundle reports itself available, a reply is spoken by the bundled
 * engine and never by `plugin:android-tts|speech_speak`, which is the platform
 * `TextToSpeech` voice the reader heard instead of Kokoro. Everything else is
 * pinned unchanged: the bundle is the fallback when it refuses, the platform
 * transport answers when it does, a page in another language still reaches the
 * platform voice, and desktop and iOS speak through exactly the commands they
 * spoke through before.
 */

import { describe, expect, test } from "bun:test";

import { createLoopSpeechOutput, type LoopSpeechOptions } from "./loopSpeech";
import type { Listen } from "@/adapters/native/speech";
import type { Invoke } from "@/platform/invoke";

/** The app commands the bundled engine answers, as desktop and Android register them. */
const BUNDLED = {
  available: "speech_available",
  speak: "speech_speak",
  stop: "speech_stop",
  interruptible: "speech_speak_interruptible",
  open: "speech_open",
  push: "speech_push",
  close: "speech_close"
} as const;

/** The platform plugin namespaces, as each shell registers them. */
const PLUGIN = {
  ios: "plugin:ios-speech",
  android: "plugin:android-tts"
} as const;

interface Bridge {
  readonly calls: Array<{ command: string; args: Record<string, unknown> }>;
  readonly invoke: Invoke;
  readonly listen: Listen;
  /** Delivers a shell event to every live subscription, as the shell does. */
  readonly emit: (event: string, payload: unknown) => void;
  /** Commands reached, in order. */
  commands(): string[];
  /** How many times one command was reached. */
  count(command: string): number;
  /** The segments one command was handed, or `null` when it was never called. */
  segments(command: string): string[] | null;
  /** Every segment handed to a command, in call order. */
  spoken(command: string): string[][];
  /** The shell events a transport subscribed to. */
  events(): string[];
}

/**
 * The Tauri bridge, as the two engines answer.
 *
 * `bundled` is the app's `speech_available` answer, `platform` the plugin's,
 * and `speak` a promise a test settles or leaves pending to model a reply still
 * playing. A `speech_speak` or a plugin `speech_speak` resolves once the test
 * lets it, exactly as the shells resolve them when the last segment has played.
 */
function fakeBridge(input: {
  readonly bundled: {
    available: boolean;
    reason: string | null;
    voices?: unknown;
    defaultSpeaker?: number;
    interruptible?: boolean;
  };
  readonly platform?: { available: boolean; reason: string | null };
  readonly bundledAvailable?: () => Promise<unknown>;
  /** The bundle's `speech_speak`, when a test makes it fail. */
  readonly bundledSpeak?: () => Promise<unknown>;
}): Bridge {
  const calls: Array<{ command: string; args: Record<string, unknown> }> = [];
  const events: string[] = [];
  const handlers = new Map<string, Set<(payload: unknown) => void>>();
  const invoke: Invoke = async (command, args) => {
    calls.push({ command, args });
    if (command === BUNDLED.available) {
      return input.bundledAvailable === undefined ? input.bundled : await input.bundledAvailable();
    }
    if (command === BUNDLED.speak || command === BUNDLED.interruptible) {
      return input.bundledSpeak === undefined ? null : await input.bundledSpeak();
    }
    if (command === BUNDLED.open) return 1;
    if (command === BUNDLED.push) return null;
    if (command === BUNDLED.close) return { bargedIn: false };
    if (command === "speech_open_interruptible") return 7;
    if (command === "speech_close_interruptible") return { bargedIn: true, atMs: 500 };
    if (command === BUNDLED.stop) return null;
    for (const namespace of Object.values(PLUGIN)) {
      if (command === `${namespace}|speech_available`) {
        return input.platform ?? { available: true, reason: null };
      }
      if (command === `${namespace}|speech_speak`) return null;
      if (command === `${namespace}|speech_stop`) return null;
    }
    return null;
  };
  const listen: Listen = async (event, handler) => {
    events.push(event);
    const set = handlers.get(event) ?? new Set<(payload: unknown) => void>();
    set.add(handler);
    handlers.set(event, set);
    return () => {
      set.delete(handler);
    };
  };
  return {
    calls,
    invoke,
    listen,
    emit(event, payload) {
      for (const handler of [...(handlers.get(event) ?? [])]) handler(payload);
    },
    commands: () => calls.map((call) => call.command),
    count: (command) => calls.filter((call) => call.command === command).length,
    segments: (command) => {
      const call = calls.find((entry) => entry.command === command);
      return call === undefined ? null : [...(call.args["segments"] as string[])];
    },
    spoken: (command) =>
      calls
        .filter((call) => call.command === command)
        .map((call) => [...(call.args["segments"] as string[])]),
    events: () => events
  };
}

/** The port a shell builds, over this bridge. */
function loopSpeech(
  shell: "desktop" | "ios" | "android",
  bridge: Bridge,
  extra: Omit<LoopSpeechOptions, "shell" | "invoke" | "listen"> = {}
) {
  return createLoopSpeechOutput({
    shell: () => shell,
    invoke: bridge.invoke,
    listen: bridge.listen,
    ...extra
  });
}

/** One English reply, as the loop hands it over. */
const REPLY = ["It is mild and clear today.", "Bring a jacket."];

describe("an Android shell with a bundled engine", () => {
  test("speaks the reply through the bundle and never through the platform plugin", async () => {
    const bridge = fakeBridge({
      bundled: {
        available: true,
        reason: null,
        voices: [
          { index: 0, name: "af_heart" },
          { index: 1, name: "am_michael" }
        ],
        defaultSpeaker: 0
      }
    });
    const speech = loopSpeech("android", bridge, { language: () => "en-US" });

    const answer = await speech.availability();
    expect(answer.available).toBe(true);

    await speech.speak(REPLY, { speaker: 1 });

    // The engine the reader asked for: the app's own commands, with the stored
    // voice, spoken as one reply rather than sentence by sentence.
    expect(bridge.spoken(BUNDLED.speak)).toEqual([[...REPLY]]);
    expect(bridge.calls.find((call) => call.command === BUNDLED.speak)?.args["speaker"]).toBe(1);
    // The bug this test exists for: the phone's own voice is never the speaker.
    expect(bridge.count(`${PLUGIN.android}|speech_speak`)).toBe(0);
    // The bundle reports progress, so its state event is subscribed to.
    expect(bridge.events()).toEqual(["speech://state"]);
  });

  test("forwards the bundle's playing segment to loop subscribers", async () => {
    const bridge = fakeBridge({
      bundled: { available: true, reason: null },
      bundledSpeak: () => new Promise(() => undefined)
    });
    const speech = loopSpeech("android", bridge, { language: () => "en-US" });

    expect(speech.subscribeSegment).toBeDefined();
    const seen: number[] = [];
    speech.subscribeSegment!((segment) => {
      seen.push(segment);
    });
    await speech.availability();
    void speech.speak(REPLY);
    await new Promise((resolve) => setTimeout(resolve, 0));
    await new Promise((resolve) => setTimeout(resolve, 0));

    bridge.emit("speech://state", { speaking: true, segment: 1 });
    expect(seen).toEqual([1]);
  });

  test("asks the bundle once for the whole mode", async () => {
    const bridge = fakeBridge({ bundled: { available: true, reason: null } });
    const speech = loopSpeech("android", bridge, { language: () => "en-US" });

    await speech.availability();
    await speech.speak(REPLY);
    await speech.speak(["A second reply."]);

    // One question, one answer: a probe per reply would be a round trip on the
    // path that has to answer the reader.
    expect(bridge.count(BUNDLED.available)).toBe(1);
    expect(bridge.spoken(BUNDLED.speak)).toEqual([[...REPLY], ["A second reply."]]);
  });

  test("offers the interruptible path on Android's own voice, not on platform TTS", async () => {
    const bridge = fakeBridge({ bundled: { available: true, reason: null, interruptible: true } });
    const speech = loopSpeech("android", bridge, { language: () => "en-US" });

    // The app's Android voice plays through cpal on the device, so the shell
    // has a render reference and the app commands reach the talk-over path.
    expect(typeof speech.speakInterruptible).toBe("function");
    await expect(speech.speakInterruptible?.(REPLY)).resolves.toBe(false);
    expect(bridge.count(BUNDLED.interruptible)).toBe(1);
    expect(bridge.count(`${PLUGIN.android}|speech_speak`)).toBe(0);

    // The platform TextToSpeech fallback still has no render reference: it
    // speaks one-way and reports no barge-in.
    const fallbackBridge = fakeBridge({ bundled: { available: false, reason: "no-voice" } });
    const fallback = loopSpeech("android", fallbackBridge, { language: () => "en-US" });
    await expect(fallback.speakInterruptible?.(REPLY)).resolves.toBe(false);
    expect(fallback.interruptible?.()).toBe(false);
    expect(fallback.speakInterruptible).toBeUndefined();
    expect(fallback.openInterruptibleReply).toBeUndefined();
    expect(fallbackBridge.count(BUNDLED.interruptible)).toBe(0);
    expect(fallbackBridge.spoken(`${PLUGIN.android}|speech_speak`)).toEqual([[...REPLY]]);

    // The streaming talk-over opens and closes the interruptible stream.
    const streamed = await speech.openInterruptibleReply?.(REPLY);
    expect(streamed).toBeDefined();
    await expect(streamed?.close()).resolves.toBe(true);
    expect(bridge.count("speech_open_interruptible")).toBe(1);
    expect(bridge.count("speech_close_interruptible")).toBe(1);
  });

  test("a bundle with no render reference is not offered the interruptible path", async () => {
    const bridge = fakeBridge({
      bundled: { available: true, reason: null, interruptible: false }
    });
    const speech = loopSpeech("android", bridge, { language: () => "en-US" });

    expect(await speech.availability()).toEqual({
      available: true,
      reason: null,
      interruptible: false
    });
    expect(speech.interruptible?.()).toBe(false);
    expect(speech.speakInterruptible).toBeUndefined();
    expect(speech.openInterruptibleReply).toBeUndefined();

    // The bundle still speaks, one-way, exactly as before the talk-over path.
    await speech.speak(REPLY);
    expect(bridge.spoken(BUNDLED.speak)).toEqual([[...REPLY]]);
    expect(bridge.count(BUNDLED.interruptible)).toBe(0);
  });

  test("a reply waits for the cold answer instead of inheriting the press's timeout", async () => {
    // The cold start this is about: `speech_available` hashes the shipped model,
    // so the press can expire its bound before the answer lands. The reply's own
    // decision waits the bound again, so the first mode still reads in the
    // bundled voice rather than falling back only because the press gave up.
    let release: (value: unknown) => void = () => undefined;
    const answer = new Promise<unknown>((resolve) => {
      release = resolve;
    });
    const bridge = fakeBridge({
      bundled: { available: true, reason: null },
      bundledAvailable: () => answer
    });
    const speech = loopSpeech("android", bridge, { language: () => "en-US", waitMs: 50 });

    // The press asks: the probe has not answered, so the mode opens on the
    // platform transport's own answer.
    expect(await speech.availability()).toEqual({ available: true, reason: null });

    // The first reply waits for the same probe. The answer lands while it waits,
    // so the mode is the bundle's from its first batch.
    const spoken = speech.speak(["It is mild and clear today."]);
    release({ available: true, reason: null, voices: [{ index: 0, name: "af_heart" }] });
    await spoken;

    expect(bridge.spoken(BUNDLED.speak)).toEqual([["It is mild and clear today."]]);
    expect(bridge.count(`${PLUGIN.android}|speech_speak`)).toBe(0);
  });

  test("a reply that cannot wait for the answer falls back to the platform voice", async () => {
    // A probe that never settles must not strand the reply: the bound expires
    // and the transport that can speak now is the platform one.
    const bridge = fakeBridge({
      bundled: { available: true, reason: null },
      bundledAvailable: () => new Promise(() => undefined),
      platform: { available: true, reason: null }
    });
    const speech = loopSpeech("android", bridge, { language: () => "en-US", waitMs: 5 });

    await speech.speak(["It is mild and clear today."]);

    expect(bridge.spoken(`${PLUGIN.android}|speech_speak`)).toEqual([
      ["It is mild and clear today."]
    ]);
    expect(bridge.count(BUNDLED.speak)).toBe(0);
  });
});

describe("one engine for a mode", () => {
  test("a reply split across three batches all goes to one transport", async () => {
    const bridge = fakeBridge({ bundled: { available: true, reason: null } });
    const speech = loopSpeech("android", bridge, { language: () => "en-US" });

    // The loop hands a streamed reply over as several batches, not one call.
    const first = "It is mild and clear today.";
    const second = "The word is 你好, which means hello.";
    const third = "Bring a jacket.";
    await speech.speak([first]);
    await speech.speak([second]);
    await speech.speak([third]);

    // The engine chosen on the first batch speaks every batch: the reader never
    // hears the reply change voice halfway through.
    expect(bridge.spoken(BUNDLED.speak)).toEqual([[first], [second], [third]]);
    expect(bridge.count(`${PLUGIN.android}|speech_speak`)).toBe(0);
  });

  test("a page in another language keeps the platform voice to the reply's last batch", async () => {
    const bridge = fakeBridge({ bundled: { available: true, reason: null } });
    const speech = loopSpeech("android", bridge, { language: () => "de-DE" });

    await speech.speak(["Es ist mild."]);
    await speech.speak(["Nimm eine Jacke mit."]);

    expect(bridge.count(`${PLUGIN.android}|speech_speak`)).toBe(2);
    expect(bridge.count(BUNDLED.speak)).toBe(0);
  });

  test("the stored bundled voice reaches no platform call", async () => {
    const bridge = fakeBridge({ bundled: { available: true, reason: null } });
    const speech = loopSpeech("android", bridge, { language: () => "de-DE" });

    await speech.speak(REPLY, { speaker: 1 });

    // The index belongs to the bundle's table; the platform plugin takes no
    // speaker and must not be handed one.
    const call = bridge.calls.find((entry) => entry.command === `${PLUGIN.android}|speech_speak`);
    expect(call?.args["speaker"]).toBeUndefined();
  });
});

describe("a filler is not a reply", () => {
  test("a filler followed by a reply never writes the bundle decision", async () => {
    const bridge = fakeBridge({ bundled: { available: true, reason: null } });
    const speech = loopSpeech("android", bridge, { language: () => "en-US" });

    // The mode has asked, as the press does, so the answer is known: the
    // canned phrase itself can use the bundle.
    expect((await speech.availability()).available).toBe(true);

    // The canned phrase is English and suits the bundle, but it is not a reply:
    // the reply's own first batch is what decides the mode's engine.
    await speech.speakFiller?.(["One moment."]);
    await speech.speak(["The word is 你好, which means hello."]);

    // The filler was said by the bundle; the Han reply did not inherit it.
    expect(bridge.spoken(BUNDLED.speak)).toEqual([["One moment."]]);
    expect(bridge.spoken(`${PLUGIN.android}|speech_speak`)).toEqual([
      ["The word is 你好, which means hello."]
    ]);
  });

  test("a Han-script reply after an English filler is spoken by the platform path with its reason", async () => {
    const bridge = fakeBridge({
      bundled: { available: true, reason: null },
      platform: { available: true, reason: null }
    });
    const speech = loopSpeech("android", bridge, { language: () => "en-GB" });

    // The mode has asked, so the answer is known: the filler is the bundle's.
    expect((await speech.availability()).available).toBe(true);

    await speech.speakFiller?.(["One moment."]);
    await speech.speak(["The word is 你好, which means hello."]);

    // The reply reaches the platform transport. The answer the port reports is
    // that transport's own — a reply routed by script never borrows the
    // bundle's answer for the mode.
    expect(bridge.spoken(`${PLUGIN.android}|speech_speak`)).toEqual([
      ["The word is 你好, which means hello."]
    ]);
    expect(await speech.availability()).toEqual({ available: true, reason: null });
  });
});

describe("a bundled reply whose audio cannot play", () => {
  test("finishes on the platform voice instead of losing the reply", async () => {
    let attempts = 0;
    const bridge = fakeBridge({
      bundled: { available: true, reason: null },
      bundledSpeak: async () => {
        attempts += 1;
        throw new Error("no-output-device");
      }
    });
    const speech = loopSpeech("android", bridge, { language: () => "en-US" });

    // The bundle answered yes and then failed the first batch: the reply is not
    // dropped, it finishes on the transport read-aloud falls back to.
    await speech.speak(["It is mild and clear today."]);
    expect(bridge.spoken(`${PLUGIN.android}|speech_speak`)).toEqual([
      ["It is mild and clear today."]
    ]);

    // And the mode keeps that transport: no second failure, no second report.
    await speech.speak(["Bring a jacket."]);
    expect(bridge.count(`${PLUGIN.android}|speech_speak`)).toBe(2);
    expect(attempts).toBe(1);
  });
});

describe("an Android shell whose bundle refuses", () => {
  test("speaks through the platform transport and reports its reason", async () => {
    const bridge = fakeBridge({
      bundled: { available: false, reason: "model-invalid" },
      platform: { available: true, reason: null }
    });
    const speech = loopSpeech("android", bridge, { language: () => "en-US" });

    expect(await speech.availability()).toEqual({ available: true, reason: null });

    await speech.speak(REPLY);

    // The fallback is the shell's own transport, exactly as before the bundle.
    expect(bridge.spoken(`${PLUGIN.android}|speech_speak`)).toEqual([[...REPLY]]);
    expect(bridge.count(BUNDLED.speak)).toBe(0);
  });

  test("reports the platform's own refusal when neither engine can speak", async () => {
    const bridge = fakeBridge({
      bundled: { available: false, reason: "no-output-device" },
      platform: { available: false, reason: "no-local-voice" }
    });
    const speech = loopSpeech("android", bridge, { language: () => "en-US" });

    // The reason the loop shows is the transport that would have spoken, not a
    // code about a model the reader never asked for.
    expect(await speech.availability()).toEqual({
      available: false,
      reason: "no-local-voice"
    });
  });
});

describe("the language boundary, as read-aloud draws it", () => {
  test("a page in another language is spoken by the platform voice", async () => {
    const bridge = fakeBridge({ bundled: { available: true, reason: null } });
    const speech = loopSpeech("android", bridge, { language: () => "de-DE" });

    await speech.speak(REPLY);

    // The bundle carries an English lexicon and nothing else.
    expect(bridge.spoken(`${PLUGIN.android}|speech_speak`)).toEqual([[...REPLY]]);
    expect(bridge.count(BUNDLED.speak)).toBe(0);
  });

  test("a reply in a script the English lexicon cannot read is spoken by the platform voice", async () => {
    const bridge = fakeBridge({ bundled: { available: true, reason: null } });
    const speech = loopSpeech("android", bridge, { language: () => "en-GB" });

    await speech.speak(["The word is 你好, which means hello."]);

    expect(bridge.spoken(`${PLUGIN.android}|speech_speak`)).toEqual([
      ["The word is 你好, which means hello."]
    ]);
    expect(bridge.count(BUNDLED.speak)).toBe(0);
  });
});

describe("the shells the bundle already spoke for", () => {
  test("desktop speaks through the bundled engine and keeps its interruptible path", async () => {
    const bridge = fakeBridge({ bundled: { available: true, reason: null } });
    const speech = loopSpeech("desktop", bridge);

    await speech.speak(REPLY);

    expect(bridge.spoken(BUNDLED.speak)).toEqual([[...REPLY]]);
    // The loop asks for this path on desktop to keep the microphone open while
    // the reply plays, so it must survive the routing unchanged.
    expect(typeof speech.speakInterruptible).toBe("function");
    await speech.speakInterruptible?.(REPLY);
    expect(bridge.count(BUNDLED.interruptible)).toBe(1);
  });

  test("iOS speaks through its own plugin and never asks the bundle", async () => {
    const bridge = fakeBridge({ bundled: { available: true, reason: null } });
    const speech = loopSpeech("ios", bridge);

    expect(await speech.availability()).toEqual({ available: true, reason: null });
    await speech.speak(REPLY);

    expect(bridge.spoken(`${PLUGIN.ios}|speech_speak`)).toEqual([[...REPLY]]);
    // iOS ships no bundle, so the question is never put to it.
    expect(bridge.count(BUNDLED.available)).toBe(0);
    expect(bridge.count(BUNDLED.speak)).toBe(0);
    expect(speech.speakInterruptible).toBeUndefined();
  });

  test("the web reports unsupported without reaching a command", async () => {
    const bridge = fakeBridge({ bundled: { available: true, reason: null } });
    const speech = createLoopSpeechOutput({ shell: () => "web", invoke: bridge.invoke });

    expect(await speech.availability()).toEqual({ available: false, reason: "unsupported" });
    await expect(speech.speak(REPLY)).rejects.toThrow("unsupported");
    expect(bridge.commands()).toEqual([]);
  });
});

describe("stopping", () => {
  test("silences both transports, whichever of them spoke", async () => {
    const bridge = fakeBridge({ bundled: { available: true, reason: null } });
    const speech = loopSpeech("android", bridge, { language: () => "de-DE" });

    await speech.speak(REPLY);
    expect(bridge.count(`${PLUGIN.android}|speech_speak`)).toBe(1);

    speech.stop();

    // A mode can quote another language and then speak English, so a stop must
    // not have to guess which engine is playing.
    expect(bridge.count(BUNDLED.stop)).toBe(1);
    expect(bridge.count(`${PLUGIN.android}|speech_stop`)).toBe(1);
  });

  test("a stop during the wait leaves the reply unspoken", async () => {
    let release: (value: unknown) => void = () => undefined;
    const answer = new Promise<unknown>((resolve) => {
      release = resolve;
    });
    const bridge = fakeBridge({
      bundled: { available: true, reason: null },
      bundledAvailable: () => answer
    });
    const speech = loopSpeech("android", bridge, { language: () => "en-US", waitMs: 50 });

    const spoken = speech.speak(REPLY);
    await new Promise((resolve) => setTimeout(resolve, 5));
    speech.stop();
    release({ available: true, reason: null, voices: [] });
    await spoken;

    // The reply belonged to a mode that had already stopped.
    expect(bridge.count(BUNDLED.speak)).toBe(0);
    expect(bridge.count(`${PLUGIN.android}|speech_speak`)).toBe(0);
  });

  test("one streaming job carries the reply while it streams", async () => {
    const bridge = fakeBridge({
      bundled: { available: true, reason: null, voices: [{ index: 0, name: "af_heart" }] }
    });
    const speech = loopSpeech("android", bridge, { language: () => "en-US" });
    if (speech.openReply === undefined) throw new Error("the bundle streams");

    const stream = await speech.openReply([REPLY[0] as string], { speaker: 0 });
    stream.push([REPLY[1] as string]);
    expect(await stream.close()).toBe(false);

    expect(bridge.count(BUNDLED.open)).toBe(1);
    // The first segment travelled with the open; the second is a push into the
    // same job.
    expect(bridge.spoken(BUNDLED.push)).toEqual([[REPLY[0]], [REPLY[1]]]);
    expect(bridge.count(BUNDLED.speak)).toBe(0);
    expect(bridge.count(`${PLUGIN.android}|speech_speak`)).toBe(0);
  });

  test("the bundle's playback announcement is what the reply reports as heard", async () => {
    // The one fact the phone's silent-reply guard reads crosses this wrapper
    // unchanged: the open job is not playback, an announced segment is.
    const bridge = fakeBridge({
      bundled: { available: true, reason: null, voices: [{ index: 0, name: "af_heart" }] }
    });
    const speech = loopSpeech("android", bridge, { language: () => "en-US" });
    if (speech.openReply === undefined) throw new Error("the bundle streams");

    const stream = await speech.openReply([REPLY[0] as string]);
    expect(stream.heard?.()).toBe(false);

    bridge.emit("speech://state", { speaking: true, segment: 0 });
    expect(stream.heard?.()).toBe(true);

    await stream.close();
  });

  test("forwards the bundle's first-frame report once per reply", async () => {
    const bridge = fakeBridge({
      bundled: { available: true, reason: null, voices: [{ index: 0, name: "af_heart" }] }
    });
    const speech = loopSpeech("android", bridge, { language: () => "en-US" });
    if (speech.openReply === undefined || speech.subscribeStarted === undefined) {
      throw new Error("the bundle streams and reports playback");
    }

    let starts = 0;
    const release = speech.subscribeStarted(() => {
      starts += 1;
    });
    const stream = await speech.openReply([REPLY[0] as string]);
    expect(starts).toBe(0);
    bridge.emit("speech://state", { speaking: true, segment: 0 });
    expect(starts).toBe(1);
    bridge.emit("speech://state", { speaking: true, segment: 1 });
    expect(starts).toBe(1);
    stream.stop();
    bridge.emit("speech://state", { speaking: true, segment: 0 });
    expect(starts).toBe(1);
    release();
  });

  test("a filler's playback report is not forwarded as the reply's start", async () => {
    const bridge = fakeBridge({
      bundled: { available: true, reason: null, voices: [{ index: 0, name: "af_heart" }] },
      bundledSpeak: () => new Promise(() => undefined)
    });
    const speech = loopSpeech("android", bridge, { language: () => "en-US" });
    if (speech.openReply === undefined || speech.subscribeStarted === undefined) {
      throw new Error("the bundle streams and reports playback");
    }

    let starts = 0;
    const release = speech.subscribeStarted(() => {
      starts += 1;
    });
    await speech.availability();
    const filler = speech.speakFiller?.(["One moment."]);
    await new Promise((resolve) => setTimeout(resolve, 0));

    // The filler plays through the same bundle's `speech_speak`; its state
    // event is the filler's start, never the reply's.
    bridge.emit("speech://state", { speaking: true, segment: 0 });
    expect(starts).toBe(0);

    const stream = await speech.openReply([REPLY[0] as string]);
    expect(starts).toBe(0);
    bridge.emit("speech://state", { speaking: true, segment: 0 });
    expect(starts).toBe(1);

    // Silencing the old filler after the reply owns the bundle must not stop
    // the reply stream or send a stray stop command.
    speech.stopFiller?.();
    expect(bridge.count(BUNDLED.stop)).toBe(0);

    await stream.close();
    await filler;
    release();
  });

  test("a platform fallback reports its start when the platform speaks", async () => {
    const bridge = fakeBridge({
      bundled: { available: false, reason: "no-local-voice" },
      platform: { available: true, reason: null }
    });
    const speech = loopSpeech("android", bridge, { language: () => "en-US" });
    if (speech.subscribeStarted === undefined) throw new Error("the phone loop reports start");

    let starts = 0;
    speech.subscribeStarted(() => {
      starts += 1;
    });
    await speech.speak(REPLY);
    expect(starts).toBe(1);
    expect(bridge.count(`${PLUGIN.android}|speech_speak`)).toBe(1);
  });

  test("only the phone call asks for a silent reply to be reported", () => {
    // Desktop exposes the same `heard()` evidence, but its surface keeps its
    // own outcome: the report is the phone loop's, set where the bundle is
    // chosen, not by the transport both shells share.
    const bridge = fakeBridge({ bundled: { available: true, reason: null } });

    expect(loopSpeech("android", bridge).reportSilentReply).toBe(true);
    for (const shell of ["desktop", "ios"] as const) {
      expect(loopSpeech(shell, bridge).reportSilentReply, shell).toBeUndefined();
    }
  });

  test("a reply the bundle cannot read opens no streaming job", async () => {
    const bridge = fakeBridge({ bundled: { available: true, reason: null } });
    const speech = loopSpeech("android", bridge, { language: () => "en-US" });
    if (speech.openReply === undefined) throw new Error("the bundle streams");

    // The loop falls back to its per-segment path on the refusal; the point is
    // that an English lexicon never gets handed text it cannot pronounce.
    await expect(speech.openReply(["你好。"])).rejects.toThrow("unsupported");
    expect(bridge.count(BUNDLED.open)).toBe(0);
  });
});
