import { describe, expect, test } from "bun:test";
import { createBundledSpeechOutput } from "@/adapters/native/speech";
import { nativeTtsSynth } from "./nativeTts";
import { createPlatformSynth, createReadAloud, type ReadAloudSynth } from "./voice";
import type { Invoke } from "@/platform/invoke";
import type { SpeechOutput } from "@/ports/speech";
import type { ReadAloudUtteranceLike } from "./voice";

interface Call {
  readonly command: string;
  readonly args: Record<string, unknown>;
}

interface RecorderOptions {
  readonly status?: unknown | Promise<unknown> | (() => unknown);
  readonly handler?: (command: string, args: Record<string, unknown>) => Promise<unknown>;
}

function recorder(options: RecorderOptions = {}): { invoke: Invoke; calls: Call[] } {
  const calls: Call[] = [];
  const status = options.status ?? { available: true, language: "en-US" };
  return {
    calls,
    invoke: (command, args) => {
      if (command === "tts_status") {
        const value = typeof status === "function" ? (status as () => unknown)() : status;
        return Promise.resolve(value);
      }
      calls.push({ command, args });
      return options.handler?.(command, args) ?? Promise.resolve();
    }
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((next, fail) => {
    resolve = next;
    reject = fail;
  });
  return { promise, resolve, reject };
}

/** Let the adapter's promise callbacks run. */
async function flush(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

/** The bundled engine, as the adapter sees it through the port. */
function bundledEngine(
  availability: { available: boolean; reason: string | null },
  options: { fail?: boolean; pending?: boolean; segments?: boolean } = {}
) {
  const spoken: (readonly string[])[] = [];
  let stopped = 0;
  const segmentListeners = new Set<(segment: number) => void>();
  const output: SpeechOutput = {
    availability: async () => availability,
    speak: (segments) => {
      spoken.push(segments);
      if (options.fail === true) return Promise.reject("no-output-device: the stream stopped");
      if (options.pending === true) return new Promise<void>(() => undefined);
      return Promise.resolve();
    },
    stop: () => {
      stopped += 1;
    },
    isSpeaking: () => false,
    ...(options.segments === true
      ? {
          subscribeSegment: (listener: (segment: number) => void) => {
            segmentListeners.add(listener);
            return () => {
              segmentListeners.delete(listener);
            };
          }
        }
      : {})
  };
  return {
    output,
    spoken,
    stopped: () => stopped,
    emitSegment: (segment: number) => {
      for (const listener of [...segmentListeners]) listener(segment);
    },
    listeners: () => segmentListeners.size
  };
}

function utterance(synth: ReadAloudSynth, text = "Hello there.") {
  const value: ReadAloudUtteranceLike = synth.createUtterance(text);
  value.rate = 0.9;
  return value;
}

/**
 * Speaks one sentence and waits for the adapter to settle it, the way
 * `src/m1/voice.ts` chains a reply: the next utterance is only created once the
 * previous one fired `onend`.
 */
function speakSentence(synth: ReadAloudSynth, text: string): Promise<void> {
  return new Promise<void>((resolve) => {
    const value = utterance(synth, text);
    value.onend = () => resolve();
    value.onerror = () => resolve();
    synth.speak(value);
  });
}

describe("nativeTtsSynth", () => {
  test("speaks one segment and fires onend when the engine finishes", async () => {
    const { invoke, calls } = recorder();
    const synth = nativeTtsSynth({ android: () => true, invoke })!;

    const value = utterance(synth);
    let ended = 0;
    let failed = 0;
    value.onend = () => {
      ended += 1;
    };
    value.onerror = () => {
      failed += 1;
    };
    synth.speak(value);
    await flush();

    expect(calls).toEqual([{ command: "tts_speak", args: { text: "Hello there.", rate: 0.9 } }]);
    expect(ended).toBe(1);
    expect(failed).toBe(0);
  });

  test("fires onerror with the native code when the engine rejects", async () => {
    const { invoke } = recorder({
      handler: async () => {
        throw "tts-too-long";
      }
    });
    const synth = nativeTtsSynth({ android: () => true, invoke })!;

    const value = utterance(synth);
    let ended = 0;
    let error: string | undefined;
    value.onend = () => {
      ended += 1;
    };
    value.onerror = (event) => {
      error = event.error;
    };
    synth.speak(value);
    await flush();

    expect(ended).toBe(0);
    expect(error).toBe("tts-too-long");
  });

  test("maps sealed usage denials and sink outages from the native engine", async () => {
    for (const [raw, expected] of [
      ["usage_denied", "tts-plan-required"],
      ["entitlement_required", "tts-entitlement-required"],
      ["usage_sink_unavailable", "tts-unavailable"]
    ] as const) {
      const { invoke } = recorder({
        handler: async () => {
          throw raw;
        }
      });
      const synth = nativeTtsSynth({ android: () => true, invoke })!;
      const value = utterance(synth);
      let error: string | undefined;
      value.onerror = (event) => {
        error = event.error;
      };
      synth.speak(value);
      await flush();
      expect(error).toBe(expected);
    }
  });

  test("waits for a stop before it starts the next utterance", async () => {
    const stop = deferred<void>();
    const { invoke, calls } = recorder({
      handler: () => stop.promise
    });
    const synth = nativeTtsSynth({ android: () => true, invoke })!;

    const value = utterance(synth);
    synth.cancel();
    synth.speak(value);
    await flush();
    expect(calls.map((call) => call.command)).toEqual(["tts_stop"]);

    stop.resolve();
    await flush();
    expect(calls.map((call) => call.command)).toEqual(["tts_stop", "tts_speak"]);
  });

  test("a late onend after cancel is suppressed", async () => {
    const pending = deferred<void>();
    const { invoke } = recorder({ handler: () => pending.promise });
    const synth = nativeTtsSynth({ android: () => true, invoke })!;

    const value = utterance(synth);
    let ended = 0;
    value.onend = () => {
      ended += 1;
    };

    synth.speak(value);
    synth.cancel();
    pending.resolve();
    await flush();

    expect(ended).toBe(0);
  });

  test("a late failure after cancel is suppressed", async () => {
    const pending = deferred<void>();
    const { invoke } = recorder({ handler: () => pending.promise });
    const synth = nativeTtsSynth({ android: () => true, invoke })!;

    const value = utterance(synth);
    let failed = 0;
    value.onerror = () => {
      failed += 1;
    };

    synth.speak(value);
    synth.cancel();
    pending.reject(new Error("tts-failed"));
    await flush();

    expect(failed).toBe(0);
  });

  test("fires onstart when a platform sentence starts playing", async () => {
    const { invoke } = recorder();
    const synth = nativeTtsSynth({ android: () => true, invoke })!;

    const value = utterance(synth);
    let starts = 0;
    value.onstart = () => {
      starts += 1;
    };
    synth.speak(value);
    await flush();

    expect(starts).toBe(1);
  });

  test("returns null off Android", () => {
    expect(nativeTtsSynth({ android: () => false })).toBeNull();
  });

  test("returns null when the platform probe throws", () => {
    expect(
      nativeTtsSynth({
        android: () => {
          throw new Error("platform not initialized");
        }
      })
    ).toBeNull();
  });

  test("advertises no voice until the engine verifies an on-device one", async () => {
    const status = deferred<unknown>();
    const { invoke } = recorder({ status: status.promise });
    const synth = nativeTtsSynth({ android: () => true, invoke })!;

    expect(synth.getVoices()).toEqual([]);

    status.resolve({ available: true, language: "en-GB" });
    await flush();

    expect(synth.getVoices()).toEqual([{ name: "Phone voice", lang: "en-GB", localService: true }]);
    expect(synth.createUtterance("Hello").lang).toBe("en-GB");
    expect(synth.getVoices()).toBe(synth.getVoices());
  });

  test("advertises no voice when the engine has no on-device voice", async () => {
    const { invoke } = recorder({ status: { available: false, language: null } });
    const synth = nativeTtsSynth({ android: () => true, invoke })!;

    await flush();
    expect(synth.getVoices()).toEqual([]);
  });

  test("notifies an attached listener when the engine reports its voice", async () => {
    const status = deferred<unknown>();
    const { invoke } = recorder({ status: status.promise });
    const synth = nativeTtsSynth({ android: () => true, invoke })!;
    let changes = 0;
    const detach = synth.onVoicesChanged!(() => {
      changes += 1;
    });

    status.resolve({ available: true, language: "en-US" });
    await flush();
    expect(changes).toBe(1);

    detach();
    expect(synth.getVoices()).toEqual([{ name: "Phone voice", lang: "en-US", localService: true }]);
  });

  test("a negative status that landed before the listener still settles it", async () => {
    const { invoke } = recorder({ status: { available: false, language: null } });
    const synth = nativeTtsSynth({ android: () => true, invoke })!;
    await flush();

    let changes = 0;
    synth.onVoicesChanged!(() => {
      changes += 1;
    });

    expect(changes).toBe(1);
    expect(synth.getVoices()).toEqual([]);
  });

  test("retries a negative status when the engine asks for voices again", async () => {
    let clock = 0;
    let probes = 0;
    const { invoke } = recorder({
      status: () => {
        probes += 1;
        return probes === 1
          ? { available: false, language: null }
          : { available: true, language: "en-US" };
      }
    });
    const synth = nativeTtsSynth({ android: () => true, invoke, now: () => clock })!;

    await flush();
    expect(synth.getVoices()).toEqual([]);

    clock += 5_000;
    synth.getVoices();
    await flush();

    expect(probes).toBe(2);
    expect(synth.getVoices()).toEqual([{ name: "Phone voice", lang: "en-US", localService: true }]);
  });

  test("a stopped multi-segment reply makes no further native speak call", async () => {
    const { invoke, calls } = recorder({
      handler: async () => {
        throw "tts-cancelled";
      }
    });
    const synth = nativeTtsSynth({ android: () => true, invoke })!;
    const engine = createReadAloud(
      createPlatformSynth(
        () => synth,
        () => null
      )
    );
    await flush();

    engine.speak({ messageId: "m1", text: "word ".repeat(80) });
    await flush();

    expect(calls.filter((call) => call.command === "tts_speak")).toHaveLength(1);
  });
});

describe("the bundled voice on Android", () => {
  test("an English reply is spoken by the bundle when the model is present", async () => {
    const { invoke, calls } = recorder();
    const bundle = bundledEngine({ available: true, reason: null });
    const synth = nativeTtsSynth({
      android: () => true,
      invoke,
      bundled: () => bundle.output,
      language: () => "en-US"
    })!;
    await flush();

    const value = utterance(synth);
    let ended = 0;
    value.onend = () => {
      ended += 1;
    };
    synth.speak(value);
    await flush();

    expect(bundle.spoken).toEqual([["Hello there."]]);
    expect(calls).toEqual([]);
    expect(ended).toBe(1);
  });

  test("the platform voice reads the reply when the model is missing", async () => {
    const { invoke, calls } = recorder();
    const bundle = bundledEngine({ available: false, reason: "model-missing" });
    const synth = nativeTtsSynth({
      android: () => true,
      invoke,
      bundled: () => bundle.output,
      language: () => "en-GB"
    })!;
    await flush();

    synth.speak(utterance(synth));
    await flush();

    expect(bundle.spoken).toEqual([]);
    expect(calls).toEqual([{ command: "tts_speak", args: { text: "Hello there.", rate: 0.9 } }]);
  });

  test("a page in another language keeps the platform voice", async () => {
    const { invoke, calls } = recorder();
    const bundle = bundledEngine({ available: true, reason: null });
    const synth = nativeTtsSynth({
      android: () => true,
      invoke,
      bundled: () => bundle.output,
      language: () => "fr-FR"
    })!;
    await flush();

    synth.speak(utterance(synth));
    await flush();

    expect(bundle.spoken).toEqual([]);
    expect(calls.map((call) => call.command)).toEqual(["tts_speak"]);
    expect(synth.getVoices()).toEqual([{ name: "Phone voice", lang: "en-US", localService: true }]);
  });

  test("a reply in a script the English lexicon cannot read stays on the platform voice", async () => {
    const { invoke, calls } = recorder();
    const bundle = bundledEngine({ available: true, reason: null });
    const synth = nativeTtsSynth({
      android: () => true,
      invoke,
      bundled: () => bundle.output,
      language: () => "en-US"
    })!;
    await flush();

    synth.speak(utterance(synth, "你好，世界。"));
    await flush();

    expect(bundle.spoken).toEqual([]);
    expect(calls.map((call) => call.command)).toEqual(["tts_speak"]);
  });

  test("advertises the bundled voice on an English page, and only then", async () => {
    const { invoke } = recorder();
    const bundle = bundledEngine({ available: true, reason: null });
    const english = nativeTtsSynth({
      android: () => true,
      invoke,
      bundled: () => bundle.output,
      language: () => "en-US"
    })!;
    await flush();

    expect(english.getVoices()).toEqual([
      { name: "Cottage voice", lang: "en", localService: false, appVoice: true }
    ]);

    const french = nativeTtsSynth({
      android: () => true,
      invoke,
      bundled: () => bundle.output,
      language: () => "fr-FR"
    })!;
    await flush();

    expect(french.getVoices()).toEqual([
      { name: "Phone voice", lang: "en-US", localService: true }
    ]);
  });

  test("a device with no platform voice still speaks when the bundle can", async () => {
    const { invoke } = recorder({ status: { available: false, language: null } });
    const bundle = bundledEngine({ available: true, reason: null });
    const synth = nativeTtsSynth({
      android: () => true,
      invoke,
      bundled: () => bundle.output,
      language: () => "en-US"
    })!;
    await flush();

    expect(synth.getVoices()).toHaveLength(1);
    synth.speak(utterance(synth));
    await flush();

    expect(bundle.spoken).toEqual([["Hello there."]]);
  });

  test("a bundled reply that cannot play falls back to the platform voice", async () => {
    const { invoke, calls } = recorder();
    const bundle = bundledEngine({ available: true, reason: null }, { fail: true });
    const synth = nativeTtsSynth({
      android: () => true,
      invoke,
      bundled: () => bundle.output,
      language: () => "en-US"
    })!;
    await flush();

    const value = utterance(synth);
    let ended = 0;
    let failed = 0;
    value.onend = () => {
      ended += 1;
    };
    value.onerror = () => {
      failed += 1;
    };
    synth.speak(value);
    await flush();

    expect(bundle.spoken).toHaveLength(1);
    expect(calls.map((call) => call.command)).toEqual(["tts_speak"]);
    expect(ended).toBe(1);
    expect(failed).toBe(0);
  });

  test("a stop cancels the bundled engine and fires nothing", async () => {
    const { invoke } = recorder();
    const bundle = bundledEngine({ available: true, reason: null }, { pending: true });
    const synth = nativeTtsSynth({
      android: () => true,
      invoke,
      bundled: () => bundle.output,
      language: () => "en-US"
    })!;
    await flush();

    const value = utterance(synth);
    let ended = 0;
    value.onend = () => {
      ended += 1;
    };
    synth.speak(value);
    await flush();

    synth.cancel();
    await flush();

    expect(bundle.stopped()).toBe(1);
    expect(ended).toBe(0);
  });

  test("a late answer does not switch the voice of a reply already being read", async () => {
    const { invoke, calls } = recorder();
    const answer = deferred<{ available: boolean; reason: string | null }>();
    const spoken: (readonly string[])[] = [];
    const output: SpeechOutput = {
      availability: () => answer.promise,
      speak: (segments) => {
        spoken.push(segments);
        return Promise.resolve();
      },
      stop: () => undefined,
      isSpeaking: () => false
    };
    const synth = nativeTtsSynth({
      android: () => true,
      invoke,
      bundled: () => output,
      language: () => "en-US"
    })!;
    await flush();

    // The press beats the probe: the first sentence starts on the platform
    // voice, and that is the engine this reply keeps.
    const first = speakSentence(synth, "The build passed.");
    await first;

    // The answer lands between two sentences of the same reply.
    answer.resolve({ available: true, reason: null });
    await flush();

    await speakSentence(synth, "Every test is green.");
    await speakSentence(synth, "Nothing was dropped.");

    expect(spoken).toEqual([]);
    expect(calls.map((call) => call.command)).toEqual(["tts_speak", "tts_speak", "tts_speak"]);
  });

  test("fires onstart when a bundled sentence starts playing", async () => {
    const { invoke } = recorder();
    const bundle = bundledEngine({ available: true, reason: null });
    const synth = nativeTtsSynth({
      android: () => true,
      invoke,
      bundled: () => bundle.output,
      language: () => "en-US"
    })!;
    await flush();

    const value = utterance(synth);
    let starts = 0;
    value.onstart = () => {
      starts += 1;
    };
    synth.speak(value);
    await flush();

    expect(starts).toBe(1);
  });

  test("a stop ends the choice, so the next reply asks the bundle again", async () => {
    const { invoke, calls } = recorder();
    const answer = deferred<{ available: boolean; reason: string | null }>();
    const spoken: (readonly string[])[] = [];
    const output: SpeechOutput = {
      availability: () => answer.promise,
      speak: (segments) => {
        spoken.push(segments);
        return Promise.resolve();
      },
      stop: () => undefined,
      isSpeaking: () => false
    };
    const synth = nativeTtsSynth({
      android: () => true,
      invoke,
      bundled: () => output,
      language: () => "en-US"
    })!;
    await flush();

    // A reply read in the platform voice, interrupted before its answer landed.
    await speakSentence(synth, "The build passed.");
    synth.cancel();
    await flush();

    answer.resolve({ available: true, reason: null });
    await flush();

    // The next reply is a new choice, and the bundle has answered by now.
    await speakSentence(synth, "Every test is green.");
    await speakSentence(synth, "Nothing was dropped.");

    expect(spoken).toEqual([["Every test is green."], ["Nothing was dropped."]]);
    expect(calls.filter((call) => call.command === "tts_speak")).toHaveLength(1);
  });

  test("a bundled failure keeps the rest of the reply on one voice", async () => {
    const { invoke, calls } = recorder();
    const bundle = bundledEngine({ available: true, reason: null }, { fail: true });
    const synth = nativeTtsSynth({
      android: () => true,
      invoke,
      bundled: () => bundle.output,
      language: () => "en-US"
    })!;
    await flush();

    await speakSentence(synth, "The build passed.");
    await speakSentence(synth, "Every test is green.");

    // The engine that failed is not tried again mid-reply: the reply finishes
    // in the voice it fell back to, and the bundle is asked again on the next.
    expect(bundle.spoken).toHaveLength(1);
    expect(calls.map((call) => call.command)).toEqual(["tts_speak", "tts_speak"]);
  });
});

describe("a whole reply on Android", () => {
  test("hands every sentence to the bundled engine in one call, in order", async () => {
    const { invoke, calls } = recorder();
    const spoken: (readonly string[])[] = [];
    const answer = deferred<void>();
    const output: SpeechOutput = {
      availability: async () => ({ available: true, reason: null }),
      speak: (segments) => {
        spoken.push([...segments]);
        return answer.promise;
      },
      stop: () => undefined,
      isSpeaking: () => false
    };
    const synth = nativeTtsSynth({
      android: () => true,
      invoke,
      bundled: () => output,
      language: () => "en-US"
    })!;
    await flush();
    const engine = createReadAloud(
      createPlatformSynth(
        () => synth,
        () => null
      )
    );

    engine.speak({
      messageId: "m1",
      text: "First sentence. Second sentence! Third sentence?"
    });
    await flush();

    expect(spoken).toEqual([["First sentence.", "Second sentence!", "Third sentence?"]]);
    expect(calls.filter((call) => call.command === "tts_speak")).toEqual([]);
    expect(engine.snapshot().state).toBe("speaking");

    answer.resolve();
    for (let i = 0; i < 6; i += 1) await flush();

    expect(spoken).toHaveLength(1);
    expect(engine.snapshot()).toMatchObject({ state: "idle", messageId: null, status: "idle" });
  });

  test("a stop mid-reply cuts the bundled reply once and leaves it stopped", async () => {
    const { invoke } = recorder();
    const spoken: (readonly string[])[] = [];
    let stops = 0;
    const answer = deferred<void>();
    const output: SpeechOutput = {
      availability: async () => ({ available: true, reason: null }),
      speak: (segments) => {
        spoken.push([...segments]);
        return answer.promise;
      },
      stop: () => {
        stops += 1;
      },
      isSpeaking: () => false
    };
    const synth = nativeTtsSynth({
      android: () => true,
      invoke,
      bundled: () => output,
      language: () => "en-US"
    })!;
    await flush();
    const engine = createReadAloud(
      createPlatformSynth(
        () => synth,
        () => null
      )
    );

    engine.speak({ messageId: "m1", text: "One. Two. Three." });
    await flush();
    expect(spoken).toEqual([["One.", "Two.", "Three."]]);

    engine.stop();
    await flush();
    expect(stops).toBe(1);
    expect(engine.snapshot()).toMatchObject({
      state: "idle",
      messageId: null,
      status: "stopped"
    });

    answer.resolve();
    for (let i = 0; i < 6; i += 1) await flush();
    expect(spoken).toHaveLength(1);
    expect(stops).toBe(1);
    expect(engine.snapshot()).toMatchObject({ state: "idle", status: "stopped" });
  });

  test("a second press replaces a whole-list reply", async () => {
    const { invoke } = recorder();
    const spoken: (readonly string[])[] = [];
    const first = deferred<void>();
    const second = deferred<void>();
    const output: SpeechOutput = {
      availability: async () => ({ available: true, reason: null }),
      speak: (segments) => {
        spoken.push([...segments]);
        return spoken.length === 1 ? first.promise : second.promise;
      },
      stop: () => undefined,
      isSpeaking: () => false
    };
    const synth = nativeTtsSynth({
      android: () => true,
      invoke,
      bundled: () => output,
      language: () => "en-US"
    })!;
    await flush();
    const engine = createReadAloud(
      createPlatformSynth(
        () => synth,
        () => null
      )
    );

    engine.speak({ messageId: "m1", text: "First reply. More." });
    for (let i = 0; i < 6; i += 1) await flush();
    engine.speak({ messageId: "m2", text: "Second reply. More." });
    for (let i = 0; i < 6; i += 1) await flush();

    expect(spoken).toEqual([
      ["First reply.", "More."],
      ["Second reply.", "More."]
    ]);

    first.resolve();
    for (let i = 0; i < 6; i += 1) await flush();
    expect(engine.snapshot().messageId).toBe("m2");
    expect(engine.snapshot().state).toBe("speaking");

    second.resolve();
    for (let i = 0; i < 6; i += 1) await flush();
    expect(engine.snapshot()).toMatchObject({ state: "idle", messageId: null, status: "idle" });
  });

  test("the platform voice still speaks every sentence in order when the bundle cannot", async () => {
    const { invoke, calls } = recorder();
    const bundle = bundledEngine({ available: false, reason: "model-missing" });
    const synth = nativeTtsSynth({
      android: () => true,
      invoke,
      bundled: () => bundle.output,
      language: () => "en-US"
    })!;
    await flush();
    const engine = createReadAloud(
      createPlatformSynth(
        () => synth,
        () => null
      )
    );

    engine.speak({ messageId: "m1", text: "One. Two. Three." });
    for (let i = 0; i < 12; i += 1) await flush();

    expect(bundle.spoken).toEqual([]);
    expect(calls.filter((call) => call.command === "tts_speak").map((call) => call.args)).toEqual([
      { text: "One.", rate: 1 },
      { text: "Two.", rate: 1 },
      { text: "Three.", rate: 1 }
    ]);
    expect(engine.snapshot()).toMatchObject({ state: "idle", messageId: null, status: "idle" });
  });

  test("a whole platform reply fires onstart for each sentence before it speaks", async () => {
    const order: string[] = [];
    const { invoke } = recorder({
      handler: async (_command, args) => {
        order.push(`speak:${String(args["text"])}`);
        return null;
      }
    });
    const synth = nativeTtsSynth({ android: () => true, invoke })!;
    await flush();

    const first = utterance(synth, "One.");
    const second = utterance(synth, "Two.");
    first.onstart = () => order.push("start:One.");
    second.onstart = () => order.push("start:Two.");
    let ended = 0;
    second.onend = () => {
      ended += 1;
    };
    synth.speakReply?.([first, second]);
    await flush();

    expect(order).toEqual(["start:One.", "speak:One.", "start:Two.", "speak:Two."]);
    expect(ended).toBe(1);
  });

  test("a whole bundled reply starts each sentence from segment events", async () => {
    const { invoke } = recorder();
    const bundle = bundledEngine(
      { available: true, reason: null },
      { pending: true, segments: true }
    );
    const synth = nativeTtsSynth({
      android: () => true,
      invoke,
      bundled: () => bundle.output,
      language: () => "en-US"
    })!;
    await flush();

    const starts: number[] = [];
    const first = utterance(synth, "One.");
    const second = utterance(synth, "Two.");
    first.onstart = () => starts.push(0);
    second.onstart = () => starts.push(1);
    synth.speakReply?.([first, second]);
    await flush();

    expect(starts).toEqual([0]);
    bundle.emitSegment(1);
    expect(starts).toEqual([0, 1]);
    bundle.emitSegment(0);
    expect(starts).toEqual([0, 1]);

    synth.cancel();
    bundle.emitSegment(1);
    expect(starts).toEqual([0, 1]);
    expect(bundle.listeners()).toBe(0);
  });

  test("a whole bundled reply detaches its segment listener when it finishes", async () => {
    const { invoke } = recorder();
    const bundle = bundledEngine({ available: true, reason: null }, { segments: true });
    const synth = nativeTtsSynth({
      android: () => true,
      invoke,
      bundled: () => bundle.output,
      language: () => "en-US"
    })!;
    await flush();

    let starts = 0;
    const first = utterance(synth, "One.");
    first.onstart = () => {
      starts += 1;
    };
    synth.speakReply?.([first]);
    await flush();

    expect(starts).toBe(1);
    expect(bundle.listeners()).toBe(0);
    bundle.emitSegment(0);
    expect(starts).toBe(1);
  });

  test("an older bundled reply settling keeps the newer listener and bundled activity", async () => {
    const { invoke } = recorder();
    const pending: Array<() => void> = [];
    const segmentListeners = new Set<(segment: number) => void>();
    let stops = 0;
    const output: SpeechOutput = {
      availability: async () => ({ available: true, reason: null }),
      speak: () =>
        new Promise<void>((resolve) => {
          pending.push(resolve);
        }),
      stop: () => {
        stops += 1;
      },
      isSpeaking: () => false,
      subscribeSegment: (listener) => {
        segmentListeners.add(listener);
        return () => {
          segmentListeners.delete(listener);
        };
      }
    };
    const synth = nativeTtsSynth({
      android: () => true,
      invoke,
      bundled: () => output,
      language: () => "en-US"
    })!;
    await flush();

    const starts: string[] = [];
    const first = utterance(synth, "One.");
    first.onstart = () => starts.push("One.");
    synth.speakReply?.([first]);
    await flush();

    const second = utterance(synth, "Two.");
    const third = utterance(synth, "Three.");
    second.onstart = () => starts.push("Two.");
    third.onstart = () => starts.push("Three.");
    synth.speakReply?.([second, third]);
    await flush();
    expect(segmentListeners.size).toBe(1);

    pending[0]?.();
    await flush();
    expect(segmentListeners.size).toBe(1);

    for (const listener of [...segmentListeners]) listener(1);
    expect(starts).toEqual(["One.", "Two.", "Three."]);

    synth.cancel();
    await flush();
    expect(stops).toBe(1);
    expect(segmentListeners.size).toBe(0);
  });

  test("a bundled reply that cannot play reports failure instead of replaying on the platform voice", async () => {
    const { invoke, calls } = recorder();
    const bundle = bundledEngine({ available: true, reason: null }, { fail: true });
    const synth = nativeTtsSynth({
      android: () => true,
      invoke,
      bundled: () => bundle.output,
      language: () => "en-US"
    })!;
    await flush();
    const engine = createReadAloud(
      createPlatformSynth(
        () => synth,
        () => null
      )
    );

    engine.speak({ messageId: "m1", text: "One. Two." });
    for (let i = 0; i < 12; i += 1) await flush();

    expect(bundle.spoken).toEqual([["One.", "Two."]]);
    expect(calls.filter((call) => call.command === "tts_speak")).toEqual([]);
    expect(engine.snapshot()).toMatchObject({ state: "idle", messageId: null, status: "failed" });
  });

  test("a bundled reply that fails after audio started does not replay its prefix on the platform voice", async () => {
    const calls: Call[] = [];
    const spoken: (readonly string[])[] = [];
    const answer = deferred<void>();
    let stateHandler: ((payload: unknown) => void) | null = null;
    const invoke: Invoke = (command, args) => {
      if (command === "speech_available") return Promise.resolve({ available: true, reason: null });
      if (command === "speech_speak") {
        spoken.push((args.segments as string[]).slice());
        // The device already took the first frames before a later sentence fails.
        stateHandler?.({ speaking: true, segment: 0 });
        return answer.promise;
      }
      calls.push({ command, args });
      return Promise.resolve();
    };
    const output = createBundledSpeechOutput({
      invoke,
      listen: async (_event, handler) => {
        stateHandler = handler;
        return () => {
          stateHandler = null;
        };
      }
    });
    const synth = nativeTtsSynth({
      android: () => true,
      invoke,
      bundled: () => output,
      language: () => "en-US"
    })!;
    await flush();
    const engine = createReadAloud(
      createPlatformSynth(
        () => synth,
        () => null
      )
    );

    engine.speak({ messageId: "m1", text: "One. Two. Three." });
    await flush();
    expect(spoken).toEqual([["One.", "Two.", "Three."]]);

    answer.reject("failed: the voice service refused the sentence");
    for (let i = 0; i < 12; i += 1) await flush();

    expect(calls.filter((call) => call.command === "tts_speak")).toEqual([]);
    expect(engine.snapshot()).toMatchObject({ state: "idle", messageId: null, status: "failed" });
  });
});

describe("platform synth wiring", () => {
  test("resolves one synth even when the factory would build a new one per call", async () => {
    const { invoke, calls } = recorder();
    const built: ReadAloudSynth[] = [];
    const fresh = () => {
      const synth = nativeTtsSynth({ android: () => true, invoke })!;
      built.push(synth);
      return synth;
    };
    const resolve = createPlatformSynth(fresh, fresh);

    expect(resolve()).toBe(resolve());

    const engine = createReadAloud(resolve);
    await flush();
    engine.speak({ messageId: "m1", text: "Hello there." });
    await flush();
    engine.stop();
    await flush();

    expect(built).toHaveLength(1);
    expect(calls.map((call) => call.command)).toEqual(["tts_stop", "tts_speak", "tts_stop"]);
  });

  test("prefers the native synth on Android and keeps the browser elsewhere", () => {
    const native: ReadAloudSynth = {
      createUtterance: (text) => ({
        text,
        lang: "",
        voice: null,
        rate: 1,
        onend: null,
        onerror: null
      }),
      speak: () => {},
      cancel: () => {},
      getVoices: () => []
    };
    const browser = { ...native };

    expect(
      createPlatformSynth(
        () => native,
        () => browser
      )()
    ).toBe(native);
    expect(
      createPlatformSynth(
        () => null,
        () => browser
      )()
    ).toBe(browser);
  });
});
