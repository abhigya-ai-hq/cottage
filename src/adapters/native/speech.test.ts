import { describe, expect, test } from "bun:test";
import type { Invoke } from "@/platform/invoke";
import {
  createBundledSpeechOutput,
  createSpeechOutput,
  type Listen,
  NO_LOCAL_VOICE,
  type SpeechShell
} from "./speech";

/** A recorder that answers each command from a table and keeps the order. */
function recorder(answers: Record<string, unknown> = {}) {
  const calls: { command: string; args: Record<string, unknown> }[] = [];
  const invoke: Invoke = async (command, args) => {
    calls.push({ command, args });
    const answer = answers[command];
    if (answer instanceof Error) throw answer;
    return answer ?? {};
  };
  return { calls, invoke };
}

/** An event seam that records subscriptions and lets a test deliver a payload. */
function events() {
  const handlers: { event: string; handler: (payload: unknown) => void }[] = [];
  let unsubscribed = 0;
  const listen: Listen = async (event, handler) => {
    const entry = { event, handler };
    handlers.push(entry);
    return () => {
      unsubscribed += 1;
      const index = handlers.indexOf(entry);
      if (index >= 0) handlers.splice(index, 1);
    };
  };
  return {
    listen,
    handlers,
    unsubscribed: () => unsubscribed,
    emit(payload: unknown) {
      for (const entry of [...handlers]) entry.handler(payload);
    }
  };
}

/** The adapter for one shell, with both seams handed over. */
function speechOn(shell: SpeechShell, invoke: Invoke, listen: Listen = events().listen) {
  return createSpeechOutput({ invoke, listen, shell: () => shell });
}

describe("speech adapter", () => {
  test("speak forwards the segments as given and resolves when the shell does", async () => {
    const { calls, invoke } = recorder();
    const bus = events();
    const speech = speechOn("desktop", invoke, bus.listen);

    await speech.speak(["First segment.", "Second segment."]);

    expect(calls).toEqual([
      {
        command: "speech_speak",
        args: { segments: ["First segment.", "Second segment."] }
      }
    ]);
    expect(bus.handlers).toHaveLength(0);
    expect(speech.isSpeaking()).toBe(false);
  });

  test("a state event drives isSpeaking and a finished reply releases the listener", async () => {
    const { invoke } = recorder();
    const bus = events();
    const speech = speechOn("desktop", invoke, bus.listen);

    expect(bus.handlers.map((entry) => entry.event)).toEqual([]);
    const pending = speech.speak(["One."]);

    bus.emit({ speaking: true, segment: 0 });
    expect(speech.isSpeaking()).toBe(true);
    bus.emit({ speaking: false, segment: 0 });

    await pending;
    expect(speech.isSpeaking()).toBe(false);
    expect(bus.unsubscribed()).toBe(1);
  });

  test("a bundled reply forwards each playing segment to its subscribers", async () => {
    const pending: (() => void)[] = [];
    const invoke: Invoke = async (command) => {
      if (command === "speech_speak") {
        return new Promise<void>((resolve) => {
          pending.push(resolve);
        });
      }
      return {};
    };
    const bus = events();
    const speech = speechOn("desktop", invoke, bus.listen);
    if (speech.subscribeSegment === undefined) throw new Error("the bundle reports segments");

    const seen: number[] = [];
    const release = speech.subscribeSegment((segment) => {
      seen.push(segment);
    });
    const first = speech.speak(["One.", "Two."]);
    await Promise.resolve();

    bus.emit({ speaking: true, segment: 0 });
    bus.emit({ speaking: true, segment: 1 });
    bus.emit({ speaking: true, segment: -1 });
    bus.emit({ speaking: true, segment: 1.5 });
    bus.emit({ speaking: true, segment: "1" });
    bus.emit({ speaking: false, segment: 0 });
    expect(seen).toEqual([0, 1]);

    speech.stop();
    bus.emit({ speaking: true, segment: 0 });
    expect(seen).toEqual([0, 1]);
    pending[0]?.();
    await first;

    release();
    const second = speech.speak(["Next."]);
    await Promise.resolve();
    bus.emit({ speaking: true, segment: 0 });
    expect(seen).toEqual([0, 1]);
    pending[1]?.();
    await second;
  });

  test("forwards the real start once per reply and never after a stop", async () => {
    const pending: (() => void)[] = [];
    const invoke: Invoke = async (command) => {
      if (command === "speech_speak") {
        return new Promise<void>((resolve) => {
          pending.push(resolve);
        });
      }
      return {};
    };
    const bus = events();
    const speech = speechOn("desktop", invoke, bus.listen);
    if (speech.subscribeStarted === undefined) throw new Error("the bundle reports playback");

    let starts = 0;
    const release = speech.subscribeStarted(() => {
      starts += 1;
    });

    const first = speech.speak(["One.", "Two."]);
    await Promise.resolve();
    expect(starts).toBe(0);
    bus.emit({ speaking: true, segment: 0 });
    expect(starts).toBe(1);
    // A later segment of the same reply is not a second start.
    bus.emit({ speaking: true, segment: 1 });
    expect(starts).toBe(1);

    speech.stop();
    bus.emit({ speaking: true, segment: 0 });
    expect(starts).toBe(1);
    pending[0]?.();
    await first;

    const second = speech.speak(["Next."]);
    await Promise.resolve();
    // A new reply gets its own single start report.
    bus.emit({ speaking: true, segment: 0 });
    expect(starts).toBe(2);
    bus.emit({ speaking: true, segment: 0 });
    expect(starts).toBe(2);
    pending[1]?.();
    await second;

    release();
    const third = speech.speak(["Third."]);
    await Promise.resolve();
    bus.emit({ speaking: true, segment: 0 });
    expect(starts).toBe(2);
    pending[2]?.();
    await third;
  });

  test("a streaming reply forwards its start and a stopped stream does not", async () => {
    const invoke: Invoke = async (command) => {
      if (command === "speech_open") return 7;
      return {};
    };
    const bus = events();
    const speech = speechOn("desktop", invoke, bus.listen);
    if (speech.subscribeStarted === undefined || speech.openReply === undefined) {
      throw new Error("the bundle streams and reports playback");
    }

    let starts = 0;
    const release = speech.subscribeStarted(() => {
      starts += 1;
    });
    const stream = await speech.openReply(["One."]);
    expect(starts).toBe(0);
    bus.emit({ speaking: true, segment: 0 });
    expect(starts).toBe(1);
    bus.emit({ speaking: true, segment: 1 });
    expect(starts).toBe(1);

    stream.stop();
    bus.emit({ speaking: true, segment: 0 });
    expect(starts).toBe(1);
    release();
  });

  test("a platform voice engine does not offer a start report", () => {
    const { invoke } = recorder();
    for (const shell of ["ios", "android", "web"] as const) {
      expect(speechOn(shell, invoke).subscribeStarted, shell).toBeUndefined();
    }
  });

  test("a rejected command becomes a thrown error with the shell's message", async () => {
    const invoke: Invoke = async () => {
      throw "model-missing";
    };
    const bus = events();
    const speech = speechOn("desktop", invoke, bus.listen);

    await expect(speech.speak(["One."])).rejects.toThrow("model-missing");
    // A failed reply does not leave its subscription behind.
    expect(bus.unsubscribed()).toBe(1);
    expect(speech.isSpeaking()).toBe(false);
  });

  test("a lost output device rejects with its reason and detaches", async () => {
    const invoke: Invoke = async (command) => {
      if (command === "speech_speak") throw "no-output-device: the stream stopped calling back";
      return {};
    };
    const bus = events();
    const speech = speechOn("desktop", invoke, bus.listen);

    await expect(speech.speak(["One."])).rejects.toThrow(
      "no-output-device: the stream stopped calling back"
    );
    expect(bus.unsubscribed()).toBe(1);
    expect(speech.isSpeaking()).toBe(false);
  });

  test("stop releases the subscription and silences the local state", async () => {
    // A speak that never resolves: the stop has to clean up on its own.
    const invoke: Invoke = async (command) =>
      command === "speech_speak" ? new Promise(() => undefined) : {};
    const bus = events();
    const speech = speechOn("desktop", invoke, bus.listen);

    void speech.speak(["One.", "Two."]);
    await Promise.resolve();
    expect(bus.handlers).toHaveLength(1);

    speech.stop();
    expect(speech.isSpeaking()).toBe(false);
    expect(bus.unsubscribed()).toBe(1);
    expect(bus.handlers).toHaveLength(0);
  });

  test("a second speak releases the first subscription", async () => {
    // The first speak never resolves until the test releases it; the second
    // resolves immediately.
    const pending: (() => void)[] = [];
    const invoke: Invoke = async (command) => {
      if (command !== "speech_speak") return {};
      return new Promise<void>((resolve) => {
        if (pending.length === 0) pending.push(resolve);
        else resolve();
      });
    };
    const bus = events();
    const speech = speechOn("desktop", invoke, bus.listen);

    void speech.speak(["First."]);
    await Promise.resolve();
    expect(bus.handlers).toHaveLength(1);

    const second = speech.speak(["Second."]);
    await Promise.resolve();
    expect(bus.handlers).toHaveLength(1);
    expect(bus.unsubscribed()).toBe(1);

    pending[0]?.();
    await second;
  });

  test("an event from a stopped reply is ignored", async () => {
    const invoke: Invoke = async (command, args) => {
      void args;
      return command === "speech_speak" ? {} : {};
    };
    const bus = events();
    const speech = speechOn("desktop", invoke, bus.listen);

    const pending = speech.speak(["One."]);
    await pending;
    // The reply finished, so a late event belongs to nobody.
    bus.emit({ speaking: true, segment: 0 });
    expect(speech.isSpeaking()).toBe(false);
  });

  test("availability reads the shell's answer", async () => {
    const { calls, invoke } = recorder({ speech_available: { available: true, reason: null } });
    const speech = speechOn("desktop", invoke);

    expect(await speech.availability()).toEqual({ available: true, reason: null });
    expect(calls[0]).toEqual({ command: "speech_available", args: {} });
  });

  test("availability names the webview's proxy, so a build without a compiled one still reaches the voice", async () => {
    // The Android release shape: nothing exports `COTTAGE_PROXY_URL` for an
    // APK, and the cloud voice is reached through the origin the webview hands
    // the chat. The availability question is about that same service, so it
    // carries the same proxy instead of asking the shell to guess one.
    const { calls, invoke } = recorder({
      speech_available: { available: true, reason: null }
    });
    const speech = createBundledSpeechOutput({
      invoke,
      proxyUrl: "https://app.cottage.abhigya.ai/"
    });

    expect(await speech.availability()).toEqual({ available: true, reason: null });
    expect(calls).toEqual([
      {
        command: "speech_available",
        args: { proxyUrl: "https://app.cottage.abhigya.ai/" }
      }
    ]);
  });

  test("availability reports a missing model as a reason, not a throw", async () => {
    const { invoke } = recorder({
      speech_available: { available: false, reason: "model-missing" }
    });
    const speech = speechOn("desktop", invoke);

    expect(await speech.availability()).toEqual({
      available: false,
      reason: "model-missing"
    });
  });

  test("availability survives a shell that has no such command", async () => {
    const invoke: Invoke = async () => {
      throw new Error("Command speech_available not found");
    };
    const speech = speechOn("desktop", invoke);

    expect(await speech.availability()).toEqual({
      available: false,
      reason: "Command speech_available not found"
    });
  });

  test("availability reports the bundled voice list and its default", async () => {
    const voices = [
      { index: 3, name: "af_heart" },
      { index: 2, name: "af_bella" }
    ];
    const { invoke } = recorder({
      speech_available: { available: true, reason: null, voices, defaultSpeaker: 3 }
    });
    const speech = speechOn("desktop", invoke);

    expect(await speech.availability()).toEqual({
      available: true,
      reason: null,
      voices,
      defaultSpeaker: 3
    });
  });

  test("a malformed voice list is dropped rather than half-rendered", async () => {
    const { invoke } = recorder({
      speech_available: {
        available: true,
        reason: null,
        voices: [{ index: 3, name: "af_heart" }, { index: 2 }],
        defaultSpeaker: 3
      }
    });
    const speech = speechOn("desktop", invoke);

    expect(await speech.availability()).toEqual({ available: true, reason: null });
  });

  test("a default outside the reported list is not passed on", async () => {
    const { invoke } = recorder({
      speech_available: {
        available: true,
        reason: null,
        voices: [{ index: 3, name: "af_heart" }],
        defaultSpeaker: 7
      }
    });
    const speech = speechOn("desktop", invoke);

    expect(await speech.availability()).toEqual({
      available: true,
      reason: null,
      voices: [{ index: 3, name: "af_heart" }]
    });
  });

  test("a chosen speaker rides on the speak command", async () => {
    const { calls, invoke } = recorder();
    const speech = speechOn("desktop", invoke, events().listen);

    await speech.speak(["One."], { speaker: 7 });

    expect(calls).toEqual([{ command: "speech_speak", args: { segments: ["One."], speaker: 7 } }]);
  });

  test("a reply with no chosen speaker keeps the payload it always sent", async () => {
    const { calls, invoke } = recorder();
    const speech = speechOn("ios", invoke);

    await speech.speak(["One."], {});
    await speech.speak(["Two."]);

    expect(calls.map((call) => call.args)).toEqual([
      { segments: ["One."] },
      { segments: ["Two."] }
    ]);
  });

  test("stop is safe when nothing is speaking", () => {
    const { calls, invoke } = recorder();
    const bus = events();
    const speech = speechOn("desktop", invoke, bus.listen);

    speech.stop();
    speech.stop();

    expect(speech.isSpeaking()).toBe(false);
    expect(bus.unsubscribed()).toBe(0);
    return Promise.resolve().then(() => {
      expect(calls.filter((call) => call.command === "speech_stop")).toHaveLength(2);
    });
  });
});

describe("the bundled transport", () => {
  test("reaches the app's own commands from the Android shell", async () => {
    const { calls, invoke } = recorder({
      speech_available: { available: true, reason: null },
      speech_speak: {}
    });
    const bus = events();
    const speech = createBundledSpeechOutput({ invoke, listen: bus.listen });

    expect(await speech.availability()).toEqual({ available: true, reason: null });
    const pending = speech.speak(["One."]);
    expect(bus.handlers.map((entry) => entry.event)).toEqual(["speech://state"]);
    await pending;

    expect(calls).toEqual([
      { command: "speech_available", args: {} },
      { command: "speech_speak", args: { segments: ["One."] } }
    ]);
    expect(bus.unsubscribed()).toBe(1);
  });

  test("reports a missing model as the shell's reason", async () => {
    const { invoke } = recorder({
      speech_available: { available: false, reason: "model-missing" }
    });
    const speech = createBundledSpeechOutput({ invoke });

    expect(await speech.availability()).toEqual({
      available: false,
      reason: "model-missing"
    });
  });

  test("the platform plugin stays the Android shell's transport", () => {
    const { calls, invoke } = recorder();
    const speech = speechOn("android", invoke);
    void speech.availability();
    expect(calls.map((call) => call.command)).toEqual(["plugin:android-tts|speech_available"]);
  });
});

describe("a speak that is cut short", () => {
  test("settles on stop even when the shell never answers", async () => {
    const invoke: Invoke = async (command) =>
      command === "plugin:android-tts|speech_speak" ? new Promise(() => undefined) : {};
    const speech = speechOn("android", invoke);

    const pending = speech.speak(["One.", "Two."]);
    expect(speech.isSpeaking()).toBe(true);

    speech.stop();
    await expect(pending).resolves.toBeUndefined();
    expect(speech.isSpeaking()).toBe(false);
  });

  test("settles on stop through the bundled desktop transport too", async () => {
    const invoke: Invoke = async (command) =>
      command === "speech_speak" ? new Promise(() => undefined) : {};
    const bus = events();
    const speech = speechOn("desktop", invoke, bus.listen);

    const pending = speech.speak(["One."]);
    speech.stop();

    await expect(pending).resolves.toBeUndefined();
    expect(bus.handlers).toHaveLength(0);
  });

  test("a second speak settles the first even when the shell never answers", async () => {
    let releaseFirst: (() => void) | null = null;
    const invoke: Invoke = async (command) => {
      if (!command.endsWith("speech_speak")) return {};
      if (releaseFirst === null) {
        return new Promise<void>((resolve) => {
          releaseFirst = resolve;
        });
      }
      return {};
    };
    const speech = speechOn("ios", invoke);

    const first = speech.speak(["First."]);
    const second = speech.speak(["Second."]);

    await expect(first).resolves.toBeUndefined();
    await second;
    expect(speech.isSpeaking()).toBe(false);
  });
});

describe("the render-reference capability", () => {
  test("availability retracts the interruptible methods when the shell has no render reference", async () => {
    const invoke: Invoke = async (command) => {
      if (command === "speech_available") {
        return {
          available: true,
          reason: null,
          voices: [{ index: 0, name: "af_heart" }],
          defaultSpeaker: 0,
          interruptible: false
        };
      }
      return null;
    };
    const speech = createBundledSpeechOutput({ invoke, listen: events().listen });
    expect(speech.interruptible?.()).toBe(true);

    expect(await speech.availability()).toEqual({
      available: true,
      reason: null,
      voices: [{ index: 0, name: "af_heart" }],
      defaultSpeaker: 0,
      interruptible: false
    });
    expect(speech.interruptible?.()).toBe(false);
    expect(speech.speakInterruptible).toBeUndefined();
    expect(speech.openInterruptibleReply).toBeUndefined();

    await speech.speak(["One."]);
  });
});

describe("the interruptible reply", () => {
  /** Lets the event subscription land before the test delivers an event. */
  function tick(): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, 0));
  }

  test("desktop asks for the talk-over command and its barge-in event cuts the reply", async () => {
    const calls: string[] = [];
    const invoke: Invoke = async (command) => {
      calls.push(command);
      // The shell answers only when the reply ends; the barge-in event is what
      // cuts it first.
      if (command === "speech_speak_interruptible") return new Promise(() => undefined);
      return {};
    };
    const bus = events();
    const speech = speechOn("desktop", invoke, bus.listen);

    const pending = speech.speakInterruptible?.(["One.", "Two."]);
    await tick();

    // The one command that keeps the microphone open while Cottage speaks, on
    // the AEC path in src-tauri/src/aec.rs.
    expect(calls).toEqual(["speech_speak_interruptible"]);
    expect(bus.handlers.map((entry) => entry.event)).toEqual([
      "speech://state",
      "speech://barge-in"
    ]);
    expect(speech.isSpeaking()).toBe(true);

    bus.emit({ atMs: 1_240 });

    await expect(pending).resolves.toBe(true);
    expect(speech.isSpeaking()).toBe(false);
    // The shell cut its own playback; the adapter does not send a second stop.
    expect(calls.filter((command) => command === "speech_stop")).toHaveLength(0);
    expect(bus.unsubscribed()).toBe(2);
  });

  test("a talk-over reply forwards the playing segment as well", async () => {
    const invoke: Invoke = async (command) => {
      if (command === "speech_speak_interruptible") return new Promise(() => undefined);
      return {};
    };
    const bus = events();
    const speech = speechOn("desktop", invoke, bus.listen);
    if (speech.subscribeSegment === undefined) throw new Error("the bundle reports segments");

    const seen: number[] = [];
    speech.subscribeSegment((segment) => {
      seen.push(segment);
    });
    const pending = speech.speakInterruptible?.(["One.", "Two."]);
    await tick();
    bus.emit({ speaking: true, segment: 1 });
    expect(seen).toEqual([1]);
    bus.emit({ atMs: 10 });
    await expect(pending).resolves.toBe(true);
  });

  test("the command's own bargedIn answer settles the call when the event is late", async () => {
    const bus = events();
    const invoke: Invoke = async (command) => {
      if (command === "speech_speak_interruptible") return { bargedIn: true, atMs: 900 };
      return {};
    };
    const speech = speechOn("desktop", invoke, bus.listen);

    await expect(speech.speakInterruptible?.(["One."])).resolves.toBe(true);
    expect(speech.isSpeaking()).toBe(false);
    expect(bus.unsubscribed()).toBe(2);
  });

  test("a reply that plays out answers false", async () => {
    const invoke: Invoke = async (command) => {
      if (command === "speech_speak_interruptible") return { bargedIn: false, atMs: 0 };
      return {};
    };
    const speech = speechOn("desktop", invoke);

    await expect(speech.speakInterruptible?.(["One."])).resolves.toBe(false);
    expect(speech.isSpeaking()).toBe(false);
  });

  test("the chosen speaker rides along with the interruptible reply", async () => {
    const { calls, invoke } = recorder({
      speech_speak_interruptible: { bargedIn: false, atMs: 0 }
    });
    const speech = speechOn("desktop", invoke);

    await expect(speech.speakInterruptible?.(["One."], { speaker: 21 })).resolves.toBe(false);

    expect(calls).toEqual([
      {
        command: "speech_speak_interruptible",
        args: { segments: ["One."], speaker: 21 }
      }
    ]);
  });

  test("no render reference rejects, so the caller can fall back to one-way speech", async () => {
    const invoke: Invoke = async (command) => {
      if (command === "speech_speak_interruptible") throw "no-render-reference: no output device";
      return {};
    };
    const speech = speechOn("desktop", invoke);

    await expect(speech.speakInterruptible?.(["One."])).rejects.toThrow("no-render-reference");
    expect(speech.isSpeaking()).toBe(false);
  });

  test("a stop cuts the interruptible reply and is not reported as a talk-over", async () => {
    const invoke: Invoke = async (command) => {
      if (command === "speech_speak_interruptible") return new Promise(() => undefined);
      return {};
    };
    const speech = speechOn("desktop", invoke);

    const pending = speech.speakInterruptible?.(["One."]);
    await tick();
    speech.stop();

    await expect(pending).resolves.toBe(false);
    expect(speech.isSpeaking()).toBe(false);
  });

  test("a platform voice engine does not offer the method at all", () => {
    const { invoke } = recorder();
    for (const shell of ["ios", "android"] as const) {
      // No render reference means no talk-over. The method is absent, not a
      // stub that answers false: the loop must be able to tell the difference.
      expect(speechOn(shell, invoke).speakInterruptible).toBeUndefined();
    }
  });

  test("only a bundled transport offers segment progress", () => {
    const { invoke } = recorder();
    expect(speechOn("desktop", invoke).subscribeSegment).toBeDefined();
    for (const shell of ["ios", "android"] as const) {
      expect(speechOn(shell, invoke).subscribeSegment).toBeUndefined();
    }
  });
});

describe("one port, one adapter per shell", () => {
  test("desktop uses the bundled engine and its state event", async () => {
    const { calls, invoke } = recorder({ speech_available: { available: true, reason: null } });
    const bus = events();
    const speech = speechOn("desktop", invoke, bus.listen);

    expect(await speech.availability()).toEqual({ available: true, reason: null });
    const pending = speech.speak(["One."]);
    expect(bus.handlers.map((entry) => entry.event)).toEqual(["speech://state"]);
    await pending;

    expect(calls.map((call) => call.command)).toEqual(["speech_available", "speech_speak"]);
  });

  test("iOS uses the speech plugin and subscribes to nothing", async () => {
    const { calls, invoke } = recorder({
      "plugin:ios-speech|speech_available": { available: true, reason: null },
      "plugin:ios-speech|speech_speak": {}
    });
    const bus = events();
    const speech = speechOn("ios", invoke, bus.listen);

    expect(await speech.availability()).toEqual({ available: true, reason: null });
    await speech.speak(["One.", "Two."]);

    expect(calls).toEqual([
      { command: "plugin:ios-speech|speech_available", args: {} },
      {
        command: "plugin:ios-speech|speech_speak",
        args: { segments: ["One.", "Two."] }
      }
    ]);
    expect(bus.handlers).toHaveLength(0);
  });

  test("Android uses the TTS plugin's speech contract and subscribes to nothing", async () => {
    const { calls, invoke } = recorder({
      "plugin:android-tts|speech_available": { available: true, reason: null },
      "plugin:android-tts|speech_speak": {}
    });
    const bus = events();
    const speech = speechOn("android", invoke, bus.listen);

    expect(await speech.availability()).toEqual({ available: true, reason: null });
    await speech.speak(["One."]);

    expect(calls).toEqual([
      { command: "plugin:android-tts|speech_available", args: {} },
      { command: "plugin:android-tts|speech_speak", args: { segments: ["One."] } }
    ]);
    expect(bus.handlers).toHaveLength(0);
  });

  test("a web build reports unsupported without reaching a command", async () => {
    const { calls, invoke } = recorder();
    const bus = events();
    const speech = speechOn("web", invoke, bus.listen);

    expect(await speech.availability()).toEqual({ available: false, reason: "unsupported" });
    await expect(speech.speak(["One."])).rejects.toThrow("unsupported");
    speech.stop();
    await Promise.resolve();

    expect(calls).toEqual([]);
    expect(bus.handlers).toHaveLength(0);
    expect(speech.isSpeaking()).toBe(false);
  });
});

describe("the on-device voice gate", () => {
  test("a voice that needs the network is refused before the shell is asked to speak", async () => {
    const { calls, invoke } = recorder({
      "plugin:android-tts|speech_available": { available: false, reason: NO_LOCAL_VOICE }
    });
    const speech = speechOn("android", invoke);

    expect(await speech.availability()).toEqual({
      available: false,
      reason: NO_LOCAL_VOICE
    });
    // The refusal is the adapter's answer, not an echo of the probe: the reply
    // text never reaches the shell.
    await expect(speech.speak(["One."])).rejects.toThrow(NO_LOCAL_VOICE);
    expect(calls.map((call) => call.command)).toEqual(["plugin:android-tts|speech_available"]);
    expect(speech.isSpeaking()).toBe(false);
  });

  test("a later probe that finds a voice speaks again", async () => {
    let answer: unknown = { available: false, reason: NO_LOCAL_VOICE };
    const calls: string[] = [];
    const invoke: Invoke = async (command, args) => {
      void args;
      calls.push(command);
      if (command === "plugin:ios-speech|speech_available") return answer;
      return {};
    };
    const speech = speechOn("ios", invoke);

    expect(await speech.availability()).toEqual({ available: false, reason: NO_LOCAL_VOICE });
    await expect(speech.speak(["One."])).rejects.toThrow(NO_LOCAL_VOICE);

    answer = { available: true, reason: null };
    expect(await speech.availability()).toEqual({ available: true, reason: null });
    await speech.speak(["One."]);

    expect(calls).toEqual([
      "plugin:ios-speech|speech_available",
      "plugin:ios-speech|speech_available",
      "plugin:ios-speech|speech_speak"
    ]);
    // Both plugin names are pinned: only the second probe and the speak reached
    // the shell, so the refusal ran here rather than bouncing off the plugin.
    expect(calls.filter((command) => command.endsWith("speech_speak"))).toHaveLength(1);
  });

  test("a malformed availability payload is a reason, never a throw", async () => {
    const { invoke } = recorder({ "plugin:ios-speech|speech_available": null });
    const speech = speechOn("ios", invoke);

    expect(await speech.availability()).toEqual({ available: false, reason: "unavailable" });
    // Only the voice gate is durable: this answer is reported, not a refusal.
    await expect(speech.speak(["One."])).resolves.toBeUndefined();
  });

  test("a failed engine is retryable and does not disable speak", async () => {
    const calls: string[] = [];
    const invoke: Invoke = async (command, args) => {
      void args;
      calls.push(command);
      if (command === "plugin:android-tts|speech_available") {
        return { available: false, reason: "engine-unavailable" };
      }
      return {};
    };
    const speech = speechOn("android", invoke);

    expect(await speech.availability()).toEqual({
      available: false,
      reason: "engine-unavailable"
    });
    await expect(speech.speak(["One."])).resolves.toBeUndefined();
    expect(calls).toContain("plugin:android-tts|speech_speak");
  });

  test("a probe that could not answer does not disable speak", async () => {
    const calls: string[] = [];
    const invoke: Invoke = async (command) => {
      calls.push(command);
      if (command === "plugin:ios-speech|speech_available") {
        throw "Command speech_available not found";
      }
      return {};
    };
    const speech = speechOn("ios", invoke);

    expect(await speech.availability()).toEqual({
      available: false,
      reason: "Command speech_available not found"
    });
    await expect(speech.speak(["One."])).resolves.toBeUndefined();
    expect(calls).toContain("plugin:ios-speech|speech_speak");
  });
});

describe("silence", () => {
  test("an empty speak stops the shell and cuts the reply already playing", async () => {
    const calls: { command: string }[] = [];
    const invoke: Invoke = async (command) => {
      calls.push({ command });
      return command === "speech_speak" ? new Promise(() => undefined) : {};
    };
    const speech = speechOn("desktop", invoke);

    const pending = speech.speak(["One."]);
    expect(speech.isSpeaking()).toBe(true);
    // Let the first reply reach the shell, so this test cuts a reply that is
    // really playing.
    await new Promise((resolve) => setTimeout(resolve, 0));

    // A second speak with nothing to say still replaces the first, and the
    // first caller settles.
    await expect(speech.speak([])).resolves.toBeUndefined();
    await expect(pending).resolves.toBeUndefined();
    expect(speech.isSpeaking()).toBe(false);
    // The doc promise is that an empty reply cuts playback: the shell is asked
    // to stop, and the empty reply itself is never forwarded as an utterance.
    expect(calls.map((call) => call.command)).toEqual(["speech_speak", "speech_stop"]);
  });

  test("stop asks the shell before it releases the caller", async () => {
    const order: string[] = [];
    const invoke: Invoke = async (command) => {
      if (command.endsWith("speech_speak")) return new Promise(() => undefined);
      order.push("stop");
      return {};
    };
    const speech = speechOn("ios", invoke);

    const pending = speech.speak(["One."]).then(() => {
      order.push("released");
    });
    await Promise.resolve();

    speech.stop();
    // The stop is on the wire now; the caller resumes on a later microtask, so
    // the microphone cannot reopen ahead of the request.
    expect(order).toEqual(["stop"]);

    await pending;
    expect(order).toEqual(["stop", "released"]);
  });
});

describe("speech streaming", () => {
  test("one job is opened, pushed in order and closed once", async () => {
    const { calls, invoke } = recorder({
      speech_open: 41,
      speech_close: { bargedIn: false }
    });
    const bus = events();
    const speech = speechOn("desktop", invoke, bus.listen);
    if (speech.openReply === undefined) throw new Error("desktop streams");

    const stream = await speech.openReply(["One."], { speaker: 3 });
    stream.push(["Two."]);
    stream.push(["Three."]);
    expect(await stream.close()).toBe(false);

    expect(calls.map((call) => call.command)).toEqual([
      "speech_open",
      "speech_push",
      "speech_push",
      "speech_push",
      "speech_close"
    ]);
    // The first segment travelled with the open; the pushes are the rest.
    expect(calls[0]?.args).toEqual({ speaker: 3 });
    expect(calls[1]?.args).toEqual({ stream: 41, segments: ["One."] });
    expect(calls[2]?.args).toEqual({ stream: 41, segments: ["Two."] });
    expect(calls[3]?.args).toEqual({ stream: 41, segments: ["Three."] });
    expect(calls[4]?.args).toEqual({ stream: 41 });
    expect(speech.isSpeaking()).toBe(false);
    expect(bus.unsubscribed()).toBe(1);
  });

  test("a stop drops later pushes and settles the open stream at once", async () => {
    const { calls, invoke } = recorder({
      speech_open: 9,
      // A shell whose close has not answered yet.
      speech_close: new Promise(() => undefined)
    });
    const speech = speechOn("desktop", invoke);
    if (speech.openReply === undefined) throw new Error("desktop streams");

    const stream = await speech.openReply(["One."]);
    speech.stop();
    stream.push(["Too late."]);

    expect(await stream.close()).toBe(false);
    expect(calls.filter((call) => call.command === "speech_push")).toHaveLength(1);
    expect(calls.some((call) => call.command === "speech_close")).toBe(false);
  });

  test("an interruptible stream reports the talk-over the shell returns", async () => {
    const { calls, invoke } = recorder({
      speech_open_interruptible: 5,
      speech_close_interruptible: { bargedIn: true }
    });
    const speech = speechOn("desktop", invoke);
    if (speech.openInterruptibleReply === undefined) throw new Error("desktop streams");

    const stream = await speech.openInterruptibleReply(["One."]);
    expect(await stream.close()).toBe(true);
    expect(calls.map((call) => call.command)).toEqual([
      "speech_open_interruptible",
      "speech_push",
      "speech_close_interruptible"
    ]);
  });

  test("a failed push still closes the native job", async () => {
    const { calls, invoke } = recorder({
      speech_open: 12,
      speech_push: new Error("ipc failed"),
      speech_close: { bargedIn: false }
    });
    const speech = speechOn("desktop", invoke);
    if (speech.openReply === undefined) throw new Error("desktop streams");

    const stream = await speech.openReply(["One."]);
    stream.push(["Two."]);
    await expect(stream.close()).rejects.toThrow("ipc failed");

    // The job is closed even though the push failed: the shell's worker and
    // its live talk-over gate must not be left open for a reply that is over.
    expect(calls.map((call) => call.command)).toEqual([
      "speech_open",
      "speech_push",
      "speech_push",
      "speech_close"
    ]);
  });

  test("a stream reports heard only once the shell announced playback", async () => {
    // The evidence the phone call's guard reads. The job opening is not
    // playback: only a state event that says a segment is speaking is.
    const { invoke } = recorder({
      speech_open: 7,
      speech_close: { bargedIn: false }
    });
    const bus = events();
    const speech = createBundledSpeechOutput({ invoke, listen: bus.listen });
    if (speech.openReply === undefined) throw new Error("the bundle streams");

    const stream = await speech.openReply(["One."]);
    expect(stream.heard?.()).toBe(false);

    bus.emit({ speaking: false, segment: 0 });
    expect(stream.heard?.(), "a stop is not a played segment").toBe(false);

    bus.emit({ speaking: true, segment: 0 });
    expect(stream.heard?.()).toBe(true);

    // Held for the whole reply: one started segment is enough, and a later
    // stop must not erase the fact that the device played.
    bus.emit({ speaking: false, segment: 0 });
    expect(stream.heard?.()).toBe(true);

    await stream.close();
  });

  test("a platform voice offers no streaming and keeps its batch speak", async () => {
    const { calls, invoke } = recorder({ "plugin:ios-speech|speech_speak": {} });
    const speech = speechOn("ios", invoke);

    expect(speech.openReply).toBeUndefined();
    expect(speech.openInterruptibleReply).toBeUndefined();

    await speech.speak(["One."]);
    expect(calls.map((call) => call.command)).toEqual(["plugin:ios-speech|speech_speak"]);
  });
});
