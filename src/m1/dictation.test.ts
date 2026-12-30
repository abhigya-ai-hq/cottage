import { describe, expect, jest, test } from "bun:test";
import { readFileSync } from "node:fs";

import {
  DICTATION_MAX_SECONDS,
  DICTATION_TRANSCRIPT_EVENT,
  DictationNotStarted,
  TRANSCRIPT_PARTIAL_INTERVAL_MS,
  createDictation,
  createTranscriptThrottle,
  dictationAnnouncement,
  dictationErrorCode,
  insertDictationText,
  isSilenceTranscript,
  spokenText,
  nativeDictationPort,
  parseLevel,
  parseStreamEvent,
  type DictationPort,
  type DictationStatus,
  type DictationStreamEvent,
  type DictationTranscript,
  type PluginListenerPort
} from "./dictation";

/** A shell double: every command is a promise a test settles by hand. */
function fakePort(options: { status?: DictationStatus } = {}) {
  const calls: string[] = [];
  let stopResult: DictationTranscript = { text: "", capped: false };
  let stopError: unknown = null;

  const port: DictationPort = {
    status: async () => {
      calls.push("status");
      return options.status ?? { available: true };
    },
    start: async () => {
      calls.push("start");
    },
    stop: async () => {
      calls.push("stop");
      if (stopError !== null) throw stopError;
      return stopResult;
    },
    cancel: async () => {
      calls.push("cancel");
    }
  };

  return {
    port,
    calls,
    answers(text: string, capped = false) {
      stopResult = { text, capped };
    },
    fails(error: unknown) {
      stopError = error;
    }
  };
}

/** Lets every resolved promise in the engine run. */
async function settle(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
}

/**
 * A shell that streams: the test drives its events and settles its stop.
 *
 * `endsOnFinal` marks the phone shells, whose recogniser tears its own session
 * down as it delivers the final result; without it the port behaves like the
 * desktop, whose window survives a final.
 */
function fakeStreamPort(options: { status?: DictationStatus; endsOnFinal?: boolean } = {}) {
  const calls: string[] = [];
  let listener: ((event: DictationStreamEvent) => void) | null = null;
  let unsubscribes = 0;
  let stopResult = "";
  let startError: unknown = null;
  let stopError: unknown = null;
  let liveError: ((code: string) => void) | null = null;

  const port: DictationPort = {
    status: async () => options.status ?? { available: true },
    start: async () => {
      calls.push("start");
    },
    stop: async () => ({ text: "", capped: false }),
    cancel: async () => {
      calls.push("cancel");
    },
    startStream: async () => {
      calls.push("startStream");
      if (startError !== null) throw startError;
    },
    stopStream: async () => {
      calls.push("stopStream");
      if (stopError !== null) throw stopError;
      return stopResult;
    },
    cancelStream: async () => {
      calls.push("cancelStream");
    },
    startLive: async () => {
      calls.push("startLive");
      if (startError !== null) throw startError;
    },
    stopLive: async () => {
      calls.push("stopLive");
    },
    pauseLive: async () => {
      calls.push("pauseLive");
    },
    resumeLive: async () => {
      calls.push("resumeLive");
    },
    onLiveError: (listener) => {
      calls.push("subscribeLive");
      liveError = listener as (code: string) => void;
      return () => {
        liveError = null;
        calls.push("unsubscribeLive");
      };
    },
    onTranscript: (next) => {
      listener = next;
      calls.push("subscribe");
      return () => {
        unsubscribes += 1;
        listener = null;
        calls.push("unsubscribe");
      };
    }
  };

  if (options.endsOnFinal === true) port.endsOnFinal = true;

  return {
    port,
    calls,
    get unsubscribes() {
      return unsubscribes;
    },
    /** Sends one event as the shell would. */
    event(event: DictationStreamEvent) {
      listener?.(event);
    },
    answers(text: string) {
      stopResult = text;
    },
    failsStart(error: unknown) {
      startError = error;
    },
    failsStop(error: unknown) {
      stopError = error;
    },
    /** Reports a live capture that could not stay open. */
    failLive(code: string) {
      liveError?.(code);
    }
  };
}

describe("createDictation", () => {
  test("reports unsupported when the build has no shell", () => {
    const engine = createDictation(() => null);
    engine.refresh();
    expect(engine.snapshot().availability).toBe("unsupported");
    expect(engine.snapshot().unsupportedReason).toBe("unsupported");
    // No shell means no control at all, not a disabled one.
    expect(engine.snapshot().supported).toBe(false);
  });

  test("marks a build with a shell as supported", () => {
    const shell = fakePort();
    const engine = createDictation(() => shell.port);
    expect(engine.snapshot().supported).toBe(true);
  });

  test("adopts the shell's availability answer", async () => {
    const shell = fakePort({ status: { available: true } });
    const engine = createDictation(() => shell.port);
    engine.refresh();
    await settle();
    expect(engine.snapshot().availability).toBe("available");
    expect(shell.calls).toEqual(["status"]);
  });

  test("keeps the reason the shell refused", async () => {
    const shell = fakePort({ status: { available: false, code: "model-invalid" } });
    const engine = createDictation(() => shell.port);
    engine.refresh();
    await settle();
    expect(engine.snapshot().availability).toBe("unsupported");
    expect(engine.snapshot().unsupportedReason).toBe("model-invalid");
  });

  test("moves idle to recording and back with the transcript", async () => {
    const shell = fakePort();
    shell.answers("remind me to call Sam");
    const engine = createDictation(() => shell.port);

    await engine.start();
    expect(engine.snapshot().phase).toBe("recording");
    expect(engine.snapshot().outcome).toBe("started");
    expect(dictationAnnouncement(engine.snapshot())).toBe("Listening.");

    const transcript = await engine.stop();
    expect(shell.calls).toEqual(["start", "stop"]);
    expect(transcript?.text).toBe("remind me to call Sam");
    expect(engine.snapshot().phase).toBe("idle");
    expect(engine.snapshot().outcome).toBe("inserted");
    expect(dictationAnnouncement(engine.snapshot())).toBe("Added your words to the message.");
  });

  test("says the cap was hit while keeping the words", async () => {
    const shell = fakePort();
    shell.answers("a very long prompt", true);
    const engine = createDictation(() => shell.port);

    await engine.start();
    await engine.stop();
    expect(engine.snapshot().outcome).toBe("capped");
    expect(dictationAnnouncement(engine.snapshot())).toBe(
      `Dictation stopped at ${DICTATION_MAX_SECONDS} seconds. Your words were kept.`
    );
  });

  test("refuses a second start while one is running", async () => {
    const shell = fakePort();
    const engine = createDictation(() => shell.port);
    await engine.start();
    // A start that opens nothing is not a start that succeeded.
    await expect(engine.start()).rejects.toBeInstanceOf(DictationNotStarted);
    expect(shell.calls).toEqual(["start"]);
  });

  test("turns a shell rejection into a code and copy", async () => {
    const shell = fakePort();
    shell.fails({ code: "permission-denied", message: "denied" });
    const engine = createDictation(() => shell.port);

    await engine.start();
    const transcript = await engine.stop();
    expect(transcript).toBeNull();
    expect(engine.snapshot().phase).toBe("idle");
    expect(engine.snapshot().error).toBe("permission-denied");
    expect(dictationAnnouncement(engine.snapshot())).toBe(
      "Cottage needs microphone access to take dictation."
    );
  });

  test("announces two identical failures twice", async () => {
    const shell = fakePort();
    shell.fails({ code: "no-speech" });
    const engine = createDictation(() => shell.port);

    await engine.start();
    await engine.stop();
    const first = engine.snapshot().sequence;
    await engine.start();
    await engine.stop();
    expect(engine.snapshot().sequence).toBeGreaterThan(first);
    expect(engine.snapshot().error).toBe("no-speech");
  });

  test("treats a blank transcript as no speech", async () => {
    const shell = fakePort();
    shell.answers("   ");
    const engine = createDictation(() => shell.port);

    await engine.start();
    const transcript = await engine.stop();
    expect(transcript).toBeNull();
    expect(engine.snapshot().error).toBe("no-speech");
  });

  test("cancel returns to idle without a transcript", async () => {
    const shell = fakePort();
    const engine = createDictation(() => shell.port);
    await engine.start();
    engine.cancel();
    await settle();
    expect(shell.calls).toEqual(["start", "cancel"]);
    expect(engine.snapshot().phase).toBe("idle");
  });
});

describe("dictationErrorCode", () => {
  test("passes the contract's codes through", () => {
    expect(dictationErrorCode({ code: "too-short" })).toBe("too-short");
  });

  test("maps anything else to decode-failed", () => {
    expect(dictationErrorCode(new Error("boom"))).toBe("decode-failed");
    expect(dictationErrorCode({ code: "not-a-code" })).toBe("decode-failed");
  });
});

test("a cancel during start closes the stream and announces nothing", async () => {
  const calls: string[] = [];
  let release = () => {};
  const port: DictationPort = {
    status: async () => ({ available: true }),
    start: () =>
      new Promise<void>((resolve) => {
        calls.push("start");
        release = () => resolve();
      }),
    stop: async () => ({ text: "", capped: false }),
    cancel: async () => {
      calls.push("cancel");
    }
  };
  const engine = createDictation(() => port);
  engine.refresh();
  await settle();

  const started = engine.start().catch(() => {});
  expect(engine.snapshot().phase).toBe("starting");
  engine.cancel();
  release();
  await started;

  // The engine asks now, and the start path asks again once the stream
  // exists; both are idempotent by contract.
  expect(calls[0]).toBe("start");
  expect(calls).toContain("cancel");
  expect(engine.snapshot().phase).toBe("idle");
  expect(engine.snapshot().outcome).toBe("idle");
});

test("a cancel during stop discards the late transcript", async () => {
  const port = fakePort();
  const engine = createDictation(() => port.port);
  engine.refresh();
  await settle();
  await engine.start();
  expect(engine.snapshot().phase).toBe("recording");

  let release: (value: DictationTranscript) => void = () => {};
  port.port.stop = () =>
    new Promise<DictationTranscript>((resolve) => {
      release = resolve;
    });

  const stopped = engine.stop();
  expect(engine.snapshot().phase).toBe("transcribing");
  engine.cancel();
  release({ text: "words for a closed draft", capped: false });

  expect(await stopped).toBeNull();
  expect(engine.snapshot().outcome).toBe("idle");
  expect(engine.snapshot().phase).toBe("idle");
});

describe("streaming dictation", () => {
  test("a shell with the stream calls is the one that streams", () => {
    const shell = fakeStreamPort();
    const engine = createDictation(() => shell.port);
    expect(engine.streaming).toBe(true);

    // A phone shell hands capture to the OS and offers no stream calls.
    const oneShot = createDictation(() => fakePort().port);
    expect(oneShot.streaming).toBe(false);
  });

  test("committed words reach the draft while the session runs", async () => {
    const shell = fakeStreamPort();
    const engine = createDictation(() => shell.port);
    engine.refresh();
    await settle();
    const seen: DictationStreamEvent[] = [];
    engine.subscribeTranscript((event) => seen.push(event));

    await engine.startStreaming();
    expect(shell.calls).toEqual(["subscribe", "startStream"]);
    expect(engine.snapshot().phase).toBe("recording");
    expect(dictationAnnouncement(engine.snapshot())).toBe("Listening.");

    shell.event({ committed: "remind me", tentative: "to call", phase: "listening" });

    // Partial text is text, not an announcement: reading it back per word would
    // talk over the speaker.
    expect(seen).toEqual([{ committed: "remind me", tentative: "to call", phase: "listening" }]);
    expect(dictationAnnouncement(engine.snapshot())).toBe("Listening.");
  });

  test("stop resolves the final transcript and removes the subscription", async () => {
    const shell = fakeStreamPort();
    const engine = createDictation(() => shell.port);
    engine.refresh();
    await settle();
    await engine.startStreaming();
    shell.answers("remind me to call Sam");

    const transcript = await engine.stopStreaming();

    expect(transcript).toEqual({ text: "remind me to call Sam", capped: false });
    expect(shell.calls).toEqual(["subscribe", "startStream", "stopStream", "unsubscribe"]);
    expect(engine.snapshot().outcome).toBe("inserted");
    expect(dictationAnnouncement(engine.snapshot())).toBe("Added your words to the message.");
  });

  test("a late event after stop reaches nobody", async () => {
    const shell = fakeStreamPort();
    const engine = createDictation(() => shell.port);
    engine.refresh();
    await settle();
    const seen: DictationStreamEvent[] = [];
    engine.subscribeTranscript((event) => seen.push(event));
    await engine.startStreaming();
    shell.event({ committed: "one", tentative: "", phase: "listening" });
    await engine.stopStreaming();

    // The shell's event channel is closed by the unsubscribe; a session that
    // outlives its stop must not write into a draft that has moved on.
    expect(shell.unsubscribes).toBe(1);
    expect(seen).toHaveLength(1);
  });

  test("cancel removes the subscription and keeps nothing", async () => {
    const shell = fakeStreamPort();
    const engine = createDictation(() => shell.port);
    engine.refresh();
    await settle();
    await engine.startStreaming();

    engine.cancelStreaming();
    await settle();

    expect(shell.calls).toContain("cancelStream");
    expect(shell.unsubscribes).toBe(1);
    expect(engine.snapshot().phase).toBe("idle");
  });

  test("a refused session surfaces the contract's error", async () => {
    const shell = fakeStreamPort();
    shell.failsStart({ code: "permission-denied", message: "denied" });
    const engine = createDictation(() => shell.port);
    engine.refresh();
    await settle();

    await expect(engine.startStreaming()).rejects.toBeInstanceOf(DictationNotStarted);

    expect(engine.snapshot().phase).toBe("idle");
    expect(engine.snapshot().error).toBe("permission-denied");
    expect(dictationAnnouncement(engine.snapshot())).toBe(
      "Cottage needs microphone access to take dictation."
    );
    // A start that never opened a session has nothing to keep listening to.
    expect(shell.unsubscribes).toBe(1);
  });

  test("a start that opens no session rejects instead of resolving", async () => {
    const shell = fakeStreamPort({ status: { available: false, code: "unsupported" } });
    const engine = createDictation(() => shell.port);
    engine.refresh();
    await settle();

    // The shell says it cannot open a microphone. A resolved start would let
    // the caller report Listening over a closed one.
    await expect(engine.startStreaming()).rejects.toBeDefined();

    expect(shell.calls).not.toContain("startStream");
    expect(engine.snapshot().phase).toBe("idle");
    expect(engine.snapshot().error).toBe("unsupported");
  });

  test("a resolved start always leaves a session open", async () => {
    const shell = fakeStreamPort();
    const engine = createDictation(() => shell.port);
    engine.refresh();
    await settle();

    await engine.startStreaming();
    expect(engine.snapshot().phase).toBe("recording");

    // A second start cannot open a second session either, and it must not
    // resolve as if it had: the first session is still the open one.
    await expect(engine.startStreaming()).rejects.toBeDefined();
    expect(engine.snapshot().phase).toBe("recording");
    expect(shell.calls.filter((call) => call === "startStream")).toHaveLength(1);
  });

  test("a live session keeps capturing after each turn's final", async () => {
    const shell = fakeStreamPort();
    const engine = createDictation(() => shell.port);
    engine.refresh();
    await settle();
    const seen: DictationStreamEvent[] = [];
    engine.claim("voice");
    engine.subscribeTranscript((event) => seen.push(event), "voice");
    await engine.startLive!("voice");

    shell.event({ committed: "Tell me", tentative: "", phase: "final" });

    // A final is a delivered sentence, not the end of the session: the client
    // must not stop the capture to collect it, so the phase stays recording.
    expect(engine.snapshot().phase).toBe("recording");
    expect(shell.calls).not.toContain("stopLive");
    expect(shell.calls).not.toContain("stopStream");
    expect(shell.calls.filter((call) => call === "startLive")).toHaveLength(1);

    shell.event({ committed: "Again", tentative: "", phase: "final" });

    // The second sentence arrived on the same open capture; nothing reopened.
    expect(seen.map((event) => event.committed)).toEqual(["Tell me", "Again"]);
    expect(shell.calls.filter((call) => call === "startLive")).toHaveLength(1);

    await engine.stopLive!("voice");
    expect(shell.calls.filter((call) => call === "stopLive")).toHaveLength(1);
    expect(engine.snapshot().phase).toBe("idle");
    expect(shell.unsubscribes).toBe(1);
  });

  test("a live pause closes the capture and resumes the same session", async () => {
    const shell = fakeStreamPort();
    const engine = createDictation(() => shell.port);
    engine.refresh();
    await settle();
    engine.claim("voice");
    await engine.startLive!("voice");

    await engine.pauseLive!("voice");
    expect(shell.calls.filter((call) => call === "pauseLive")).toHaveLength(1);
    expect(engine.snapshot().phase).toBe("idle");

    await engine.resumeLive!("voice");
    expect(shell.calls.filter((call) => call === "resumeLive")).toHaveLength(1);
    expect(engine.snapshot().phase).toBe("recording");
    // Unmuting resumed the one session; it opened nothing and closed nothing.
    expect(shell.calls.filter((call) => call === "startLive")).toHaveLength(1);
    expect(shell.calls).not.toContain("stopLive");
    expect(shell.unsubscribes).toBe(0);
  });

  test("a live capture that cannot stay open ends the session and releases the slot", async () => {
    const shell = fakeStreamPort();
    const engine = createDictation(() => shell.port);
    engine.refresh();
    await settle();
    const codes: string[] = [];
    engine.claim("voice");
    engine.subscribeLiveError?.((code) => codes.push(code), "voice");
    await engine.startLive!("voice");

    shell.failLive("no-input-device");
    await settle();

    expect(codes).toEqual(["no-input-device"]);
    expect(engine.snapshot().phase).toBe("idle");
    expect(engine.snapshot().error).toBe("no-input-device");
    // It is not reopened behind the mode's back, one turn at a time.
    expect(shell.calls.filter((call) => call === "startLive")).toHaveLength(1);
    // The failure returns the microphone slot: Rust holds it until this stop
    // arrives, and every later path is refused while it does.
    expect(shell.calls.filter((call) => call === "stopLive")).toHaveLength(1);
    expect(shell.unsubscribes).toBe(1);
  });

  test("a live failure reaches only the surface that opened the session", async () => {
    const shell = fakeStreamPort();
    const engine = createDictation(() => shell.port);
    engine.refresh();
    await settle();
    const composer: string[] = [];
    const voice: string[] = [];
    engine.claim("voice");
    engine.subscribeLiveError?.((code) => composer.push(code));
    engine.subscribeLiveError?.((code) => voice.push(code), "voice");
    await engine.startLive!("voice");

    shell.failLive("no-input-device");
    await settle();

    expect(voice).toEqual(["no-input-device"]);
    expect(composer).toEqual([]);
  });

  test("every exit from a live session sends the one stop", async () => {
    // Each exit releases the same slot, so each one is the same assertion: a
    // path that forgets the stop freezes every microphone for the process.
    const exits: Array<[string, (engine: ReturnType<typeof createDictation>) => Promise<void>]> = [
      ["the mode's stop", (engine) => engine.stopLive!("voice")],
      ["the owner's cancel", async (engine) => engine.cancelStreaming("voice")],
      [
        "a conversation switch",
        async (engine) => {
          engine.claim("composer");
        }
      ]
    ];

    for (const [name, exit] of exits) {
      const shell = fakeStreamPort();
      const engine = createDictation(() => shell.port);
      engine.refresh();
      await settle();
      engine.claim("voice");
      await engine.startLive!("voice");

      await exit(engine);
      await settle();

      expect({ name, stops: shell.calls.filter((call) => call === "stopLive").length }).toEqual({
        name,
        stops: 1
      });
      expect({ name, phase: engine.snapshot().phase }).toEqual({ name, phase: "idle" });
    }
  });

  test("a live failure that lands while the start is opening releases the slot", async () => {
    const shell = fakeStreamPort();
    let open = (): void => {};
    const engine = createDictation(() => ({
      ...shell.port,
      startLive: async () => {
        shell.calls.push("startLive");
        await new Promise<void>((resolve) => {
          open = resolve;
        });
      }
    }));
    engine.refresh();
    await settle();
    engine.claim("voice");
    const started = engine.startLive!("voice");
    // The shell fails its device before the start call has even resolved. A
    // session recorded only after the await would announce `recording` over a
    // capture that is already closed, and would hold Rust's slot.
    shell.failLive("no-input-device");
    open();

    await expect(started).rejects.toBeInstanceOf(DictationNotStarted);
    await settle();

    expect(engine.snapshot().phase).toBe("idle");
    expect(engine.snapshot().error).toBe("no-input-device");
    expect(shell.calls.filter((call) => call === "stopLive")).toHaveLength(1);
  });

  test("a rejected stop surfaces as a decode failure", async () => {
    const shell = fakeStreamPort();
    shell.failsStop({ code: "decode-failed" });
    const engine = createDictation(() => shell.port);
    engine.refresh();
    await settle();
    await engine.startStreaming();

    expect(await engine.stopStreaming()).toBeNull();
    expect(engine.snapshot().error).toBe("decode-failed");
    expect(dictationAnnouncement(engine.snapshot())).toBe("Cottage couldn't turn that into text.");
  });

  test("a cancelled one-shot session is closed with the one-shot command", async () => {
    const shell = fakeStreamPort();
    const engine = createDictation(() => shell.port);
    engine.refresh();
    await settle();

    // This shell can stream, but this run used the one-shot call, so the cancel
    // must close the recorder it actually opened.
    await engine.start();
    engine.cancel();
    await settle();

    expect(shell.calls).toContain("start");
    expect(shell.calls).toContain("cancel");
    expect(shell.calls).not.toContain("cancelStream");
  });

  test("a live session is a call, so the dictation cap does not end it", async () => {
    jest.useFakeTimers();
    try {
      const shell = fakeStreamPort();
      const engine = createDictation(() => shell.port);
      engine.refresh();
      await settle();
      engine.claim("voice");
      await engine.startLive!("voice");

      jest.advanceTimersByTime(DICTATION_MAX_SECONDS * 1000 + 5_000);

      // No timer closes the mode and nothing was stopped: the cap bounds one
      // recorded utterance, not a conversation. Each turn ends on its own
      // endpoint, and retention is bounded in the worker instead.
      expect(engine.snapshot().phase).toBe("recording");
      expect(shell.calls.filter((call) => call === "stopLive")).toHaveLength(0);
      expect(shell.calls.filter((call) => call === "pauseLive")).toHaveLength(0);
    } finally {
      jest.useRealTimers();
    }
  });

  test("a shell stop at the cap is announced as capped", async () => {
    jest.useFakeTimers();
    try {
      const shell = fakeStreamPort();
      const engine = createDictation(() => shell.port);
      engine.refresh();
      await settle();
      await engine.startStreaming();
      jest.advanceTimersByTime(DICTATION_MAX_SECONDS * 1000);
      shell.answers("words kept at the cap");

      const transcript = await engine.stopStreaming();

      expect(transcript).toEqual({ text: "words kept at the cap", capped: true });
      expect(engine.snapshot().outcome).toBe("capped");
      expect(dictationAnnouncement(engine.snapshot())).toBe(
        "Dictation stopped at 60 seconds. Your words were kept."
      );
    } finally {
      jest.useRealTimers();
    }
  });

  test("a capped session that heard nothing is still no speech", async () => {
    const shell = fakeStreamPort();
    const engine = createDictation(() => shell.port);
    engine.refresh();
    await settle();
    await engine.startStreaming();
    shell.answers("   ");

    expect(await engine.stopStreaming()).toBeNull();
    expect(engine.snapshot().error).toBe("no-speech");
    expect(dictationAnnouncement(engine.snapshot())).toBe("Cottage didn't hear anything.");
  });

  test("a second session never sees the first session's words", async () => {
    const shell = fakeStreamPort();
    const engine = createDictation(() => shell.port);
    engine.refresh();
    await settle();

    const first: DictationStreamEvent[] = [];
    const detachFirst = engine.subscribeTranscript((event) => first.push(event));
    await engine.startStreaming();
    shell.event({ committed: "first document", tentative: "", phase: "listening" });
    engine.cancelStreaming();
    await settle();
    // The first document's composer unmounts; its subscription goes with it.
    detachFirst();

    const second: DictationStreamEvent[] = [];
    engine.subscribeTranscript((event) => second.push(event));
    await engine.startStreaming();
    shell.event({ committed: "second document", tentative: "", phase: "listening" });

    expect(first.map((event) => event.committed)).toEqual(["first document"]);
    expect(second.map((event) => event.committed)).toEqual(["second document"]);
  });
});

describe("a shell whose recogniser ends its own session", () => {
  test("a final reports no open capture, and the next turn opens a second session", async () => {
    const shell = fakeStreamPort({ endsOnFinal: true });
    const engine = createDictation(() => shell.port);
    engine.refresh();
    await settle();
    engine.claim("voice");
    await engine.startStreaming("voice");
    expect(engine.snapshot().phase).toBe("recording");

    // The phone's recogniser tears its session down as it delivers the final,
    // so the engine must stop reporting a capture it no longer holds: the next
    // listen has to open a session rather than speak into a recogniser that is
    // gone. This is the second turn the phone never heard.
    shell.event({ committed: "remind me to call Sam", tentative: "", phase: "final" });
    expect(engine.snapshot().phase).toBe("idle");

    await engine.startStreaming("voice");
    expect(shell.calls.filter((call) => call === "startStream")).toHaveLength(2);
    expect(engine.snapshot().phase).toBe("recording");
  });

  test("a desktop shell's final keeps its rolling session open", async () => {
    // The desktop decodes a window that outlives the final: the same session
    // hears the next utterance, so nothing is reopened and nothing is refused.
    const shell = fakeStreamPort();
    const engine = createDictation(() => shell.port);
    engine.refresh();
    await settle();
    engine.claim("voice");
    await engine.startStreaming("voice");
    shell.event({ committed: "remind me", tentative: "", phase: "final" });

    expect(engine.snapshot().phase).toBe("recording");
    await expect(engine.startStreaming("voice")).rejects.toBeInstanceOf(DictationNotStarted);
    expect(shell.calls.filter((call) => call === "startStream")).toHaveLength(1);
  });

  test("an owner that stops on the final settles through the shell's kept text", async () => {
    const shell = fakeStreamPort({ endsOnFinal: true });
    shell.answers("words the shell kept");
    const engine = createDictation(() => shell.port);
    engine.refresh();
    await settle();
    // The composer's own final is a stop: it hears the terminal phase while the
    // session still reads as open and asks the shell to settle it, which the
    // plugin answers with the text it kept for exactly that stop.
    engine.subscribeTranscript((event) => {
      if (event.phase === "final") void engine.stopStreaming();
    });
    await engine.startStreaming();
    shell.event({ committed: "words the shell kept", tentative: "", phase: "final" });
    await settle();

    expect(shell.calls).toContain("stopStream");
    expect(engine.snapshot().phase).toBe("idle");
    expect(engine.snapshot().outcome).toBe("inserted");
  });

  test("a stop after the session ended resolves the words its final settled", async () => {
    const shell = fakeStreamPort({ endsOnFinal: true });
    const engine = createDictation(() => shell.port);
    engine.refresh();
    await settle();
    engine.claim("voice");
    await engine.startStreaming("voice");
    shell.event({ committed: "remind me to call Sam", tentative: "", phase: "final" });

    // The plugin keeps the final text for the stop that follows its final, and
    // the engine has the same words from the event, so the stop answers them
    // instead of throwing or asking a recogniser that is gone.
    expect(await engine.stopStreaming("voice")).toEqual({
      text: "remind me to call Sam",
      capped: false
    });
    expect(engine.snapshot().phase).toBe("idle");

    // One session, one answer: a second stop has nothing left to settle.
    expect(await engine.stopStreaming("voice")).toBeNull();
  });

  test("a final that heard nothing is a clean no-session stop", async () => {
    const shell = fakeStreamPort({ endsOnFinal: true });
    const engine = createDictation(() => shell.port);
    engine.refresh();
    await settle();
    engine.claim("voice");
    await engine.startStreaming("voice");
    shell.event({ committed: "", tentative: "", phase: "final" });

    expect(engine.snapshot().phase).toBe("idle");
    expect(await engine.stopStreaming("voice")).toBeNull();
    expect(engine.snapshot().error).toBe("no-speech");
  });

  test("a cancel after the session ended closes it without throwing", async () => {
    const shell = fakeStreamPort({ endsOnFinal: true });
    const engine = createDictation(() => shell.port);
    engine.refresh();
    await settle();
    engine.claim("voice");
    await engine.startStreaming("voice");
    shell.event({ committed: "words", tentative: "", phase: "final" });

    engine.cancelStreaming("voice");
    await settle();

    expect(shell.calls).toContain("cancelStream");
    expect(engine.snapshot().phase).toBe("idle");
    // The shell's cancel is idempotent, so the mode can open its next session.
    await engine.startStreaming("voice");
    expect(engine.snapshot().phase).toBe("recording");
  });
});

describe("one session, one owner", () => {
  test("only the owner hears the words, and only the owner settles them", async () => {
    const shell = fakeStreamPort();
    const engine = createDictation(() => shell.port);
    engine.refresh();
    await settle();

    const drafted: DictationStreamEvent[] = [];
    const spoken: DictationStreamEvent[] = [];
    engine.subscribeTranscript((event) => drafted.push(event));
    const release = engine.claim("voice");
    engine.subscribeTranscript((event) => spoken.push(event), "voice");
    expect(engine.claimedBy()).toBe("voice");

    // A start from the composer while the loop owns the session is not a second
    // session: the microphone stays where the loop put it, and the refusal is
    // reported rather than resolved.
    await expect(engine.startStreaming()).rejects.toBeInstanceOf(DictationNotStarted);
    expect(shell.calls).not.toContain("startStream");
    await engine.startStreaming("voice");
    shell.answers("Book a table for two.");
    shell.event({ committed: "Book a table for two.", tentative: "", phase: "listening" });

    expect(drafted).toEqual([]);
    expect(spoken.map((event) => event.committed)).toEqual(["Book a table for two."]);

    // The composer's stop is not this session's stop. It answers with nothing
    // and leaves the shell alone, so the words stay with the loop.
    expect(await engine.stopStreaming()).toBeNull();
    expect(shell.calls).not.toContain("stopStream");
    expect(await engine.stopStreaming("voice")).toEqual({
      text: "Book a table for two.",
      capped: false
    });

    release();
    expect(engine.claimedBy()).toBe("composer");
  });

  test("announcements belong to the surface that made them", async () => {
    const shell = fakeStreamPort();
    const engine = createDictation(() => shell.port);
    engine.refresh();
    await settle();

    const release = engine.claim("voice");
    await engine.startStreaming("voice");
    // The composer's live region reads only the composer's announcements, so
    // the mode's opening is the orb's alone.
    expect(dictationAnnouncement(engine.snapshot())).toBeNull();
    expect(dictationAnnouncement(engine.snapshot(), "voice")).toBe("Listening.");

    shell.answers("book a table for two");
    shell.event({ committed: "book a table for two", tentative: "", phase: "final" });
    await engine.stopStreaming("voice");
    expect(dictationAnnouncement(engine.snapshot(), "voice")).toBe(
      "Added your words to the message."
    );

    release();
    expect(engine.claimedBy()).toBe("composer");
    // Handing the microphone back does not replay the mode's last sentence in
    // the composer's voice: that sentence described words no draft received.
    expect(dictationAnnouncement(engine.snapshot())).toBeNull();
  });

  test("a released session belongs to the composer again", async () => {
    const shell = fakeStreamPort();
    const engine = createDictation(() => shell.port);
    engine.refresh();
    await settle();

    const release = engine.claim("voice");
    release();
    const drafted: DictationStreamEvent[] = [];
    engine.subscribeTranscript((event) => drafted.push(event));

    await engine.startStreaming();
    shell.answers("typing this instead");
    shell.event({ committed: "typing this", tentative: "", phase: "listening" });
    expect(drafted.map((event) => event.committed)).toEqual(["typing this"]);
    expect(await engine.stopStreaming()).toEqual({ text: "typing this instead", capped: false });
  });

  test("a claim ends a session someone else opened instead of adopting it", async () => {
    const shell = fakeStreamPort();
    const engine = createDictation(() => shell.port);
    engine.refresh();
    await settle();
    const drafted: DictationStreamEvent[] = [];
    engine.subscribeTranscript((event) => drafted.push(event));

    // The reader is dictating into the draft when voice mode starts.
    await engine.startStreaming();
    shell.event({ committed: "book a table", tentative: "", phase: "listening" });
    expect(drafted.map((event) => event.committed)).toEqual(["book a table"]);

    const spoken: DictationStreamEvent[] = [];
    engine.subscribeTranscript((event) => spoken.push(event), "voice");
    const release = engine.claim("voice");

    // A session belongs to the surface that opened it. The claim cannot adopt
    // the composer's session: it closes that microphone and drops its words, so
    // nothing here is the mode's turn.
    expect(engine.snapshot().phase).toBe("idle");
    expect(shell.calls).toContain("cancelStream");
    expect(spoken).toEqual([]);

    // The loop opens the microphone itself and owns it end to end.
    await engine.startStreaming("voice");
    expect(shell.calls.filter((call) => call === "startStream")).toHaveLength(2);
    shell.answers("book a table for two");
    shell.event({ committed: "book a table for two", tentative: "", phase: "listening" });

    expect(spoken.map((event) => event.committed)).toEqual(["book a table for two"]);
    // The draft's words are the composer's; the mode's turn is its own session.
    expect(drafted.map((event) => event.committed)).toEqual(["book a table"]);
    expect(await engine.stopStreaming("voice")).toEqual({
      text: "book a table for two",
      capped: false
    });

    release();
  });
});

describe("a marker committed on its own", () => {
  test("is dropped where it was committed, so the next words do not carry it", async () => {
    const shell = fakeStreamPort();
    const engine = createDictation(() => shell.port);
    engine.refresh();
    await settle();
    const seen: DictationStreamEvent[] = [];
    engine.subscribeTranscript((event) => seen.push(event));
    await engine.startStreaming();

    // Whisper's real sequence: the marker alone, then the words that follow it
    // in the same session. The shell's settled transcript keeps the marker at
    // the front, exactly as its commits did.
    shell.event({ committed: "[BLANK_AUDIO]", tentative: "", phase: "listening" });
    shell.event({ committed: "[BLANK_AUDIO] hello", tentative: "", phase: "listening" });
    shell.answers("[BLANK_AUDIO] hello");

    expect(seen.map((event) => event.committed)).toEqual(["", "hello"]);
    expect(await engine.stopStreaming()).toEqual({ text: "hello", capped: false });
  });

  test("real speech that holds a bracketed word survives untouched", async () => {
    const shell = fakeStreamPort();
    const engine = createDictation(() => shell.port);
    engine.refresh();
    await settle();
    const seen: DictationStreamEvent[] = [];
    engine.subscribeTranscript((event) => seen.push(event));
    await engine.startStreaming();

    shell.event({ committed: "Play [music] now.", tentative: "", phase: "listening" });
    shell.answers("Play [music] now.");

    expect(seen.map((event) => event.committed)).toEqual(["Play [music] now."]);
    expect(await engine.stopStreaming()).toEqual({ text: "Play [music] now.", capped: false });
  });

  test("a marker at the front of the very first commit is dropped with the words", async () => {
    const shell = fakeStreamPort();
    const engine = createDictation(() => shell.port);
    engine.refresh();
    await settle();
    const seen: DictationStreamEvent[] = [];
    engine.subscribeTranscript((event) => seen.push(event));
    await engine.startStreaming();

    // The shell's first commit already carries the marker and the words, so
    // there is no earlier marker-only chunk to drop.
    shell.event({ committed: "[BLANK_AUDIO] hello", tentative: "", phase: "listening" });
    shell.answers("[BLANK_AUDIO] hello");

    expect(seen.map((event) => event.committed)).toEqual(["hello"]);
    expect(await engine.stopStreaming()).toEqual({ text: "hello", capped: false });
  });

  test("a leading marker with its punctuation goes, the sentence stays", async () => {
    const shell = fakeStreamPort();
    const engine = createDictation(() => shell.port);
    engine.refresh();
    await settle();
    const seen: DictationStreamEvent[] = [];
    engine.subscribeTranscript((event) => seen.push(event));
    await engine.startStreaming();

    shell.event({ committed: "  (silence), [MUSIC] ", tentative: "", phase: "listening" });
    shell.event({
      committed: "  (silence), [MUSIC] the band plays.",
      tentative: "",
      phase: "listening"
    });
    shell.answers("  (silence), [MUSIC] the band plays.");

    expect(seen.map((event) => event.committed)).toEqual(["", "the band plays."]);
    expect(await engine.stopStreaming()).toEqual({ text: "the band plays.", capped: false });
  });
});

describe("parseStreamEvent", () => {
  test("reads the shell's payload", () => {
    expect(
      parseStreamEvent({ committed: "hello", tentative: "there", phase: "listening" })
    ).toEqual({ committed: "hello", tentative: "there", phase: "listening" });
  });

  test("refuses anything that is not the contract", () => {
    expect(parseStreamEvent(null)).toBeNull();
    expect(parseStreamEvent("hello")).toBeNull();
    expect(parseStreamEvent({ committed: 1, tentative: "", phase: "final" })).toBeNull();
    expect(parseStreamEvent({ committed: "", tentative: "", phase: "thinking" })).toBeNull();
  });
});

describe("microphone level", () => {
  /** A streaming shell that also publishes a level, as the desktop one does. */
  function levelShell() {
    let onLevel: ((level: number) => void) | null = null;
    let unsubscribes = 0;
    const port: DictationPort = {
      status: async () => ({ available: true }),
      start: async () => undefined,
      stop: async () => ({ text: "", capped: false }),
      cancel: async () => undefined,
      startStream: async () => undefined,
      stopStream: async () => "",
      cancelStream: async () => undefined,
      onTranscript: () => () => undefined,
      onLevel: (next) => {
        onLevel = next;
        return () => {
          unsubscribes += 1;
          onLevel = null;
        };
      }
    };
    return {
      port,
      get unsubscribes() {
        return unsubscribes;
      },
      send(level: number) {
        onLevel?.(level);
      }
    };
  }

  test("a level reaches the subscriber only while the session runs", async () => {
    const shell = levelShell();
    const engine = createDictation(() => shell.port);
    engine.refresh();
    await settle();
    const seen: number[] = [];
    engine.subscribeLevel((level) => seen.push(level));

    await engine.startStreaming();
    shell.send(0.4);
    shell.send(0.7);
    expect(seen).toEqual([0.4, 0.7]);

    // A stop closes the shell's channel: a session that outlives it must not
    // keep the orb moving on a microphone that is no longer recording.
    await engine.stopStreaming();
    expect(shell.unsubscribes).toBe(1);
    shell.send(0.9);
    expect(seen).toEqual([0.4, 0.7]);
  });

  test("a shell with no level source reports absence, not a fake", async () => {
    const shell = fakeStreamPort();
    const engine = createDictation(() => shell.port);
    engine.refresh();
    await settle();
    const seen: number[] = [];
    const unsubscribe = engine.subscribeLevel((level) => seen.push(level));

    await engine.startStreaming();
    shell.event({ committed: "", tentative: "", phase: "listening" });
    await engine.stopStreaming();

    // A port with no level channel stays silent: the subscription is real
    // and never invents a measurement.
    expect(seen).toEqual([]);
    expect(() => unsubscribe()).not.toThrow();
  });
});

describe("parseLevel", () => {
  test("keeps a level inside the unit interval and drops what cannot be one", () => {
    expect(parseLevel({ level: 0.42 })).toBe(0.42);
    expect(parseLevel({ level: 3 })).toBe(1);
    expect(parseLevel({ level: -2 })).toBe(0);
    expect(parseLevel({ level: Number.NaN })).toBeNull();
    expect(parseLevel({ level: Number.POSITIVE_INFINITY })).toBeNull();
    expect(parseLevel({ level: "0.4" })).toBeNull();
    expect(parseLevel({})).toBeNull();
    expect(parseLevel(null)).toBeNull();
    expect(parseLevel(0.4)).toBeNull();
  });
});

describe("nativeDictationPort streaming", () => {
  test("the desktop port calls the stream commands", async () => {
    const seen: string[] = [];
    const port = nativeDictationPort(async (command) => {
      seen.push(command);
      if (command === "dictation_stream_stop") return "the final words";
      return undefined;
    });

    await port.startStream?.();
    expect(await port.stopStream?.()).toBe("the final words");
    await port.cancelStream?.();

    expect(seen).toEqual([
      "dictation_stream_start",
      "dictation_stream_stop",
      "dictation_stream_cancel"
    ]);
  });

  test("the phone port calls the plugin's stream commands", async () => {
    const seen: string[] = [];
    const port = nativeDictationPort(async (command) => {
      seen.push(command);
      if (command === "plugin:dictation|stream_stop") return "the final words";
      return undefined;
    }, "mobile");

    await port.startStream?.();
    expect(await port.stopStream?.()).toBe("the final words");
    await port.cancelStream?.();

    expect(seen).toEqual([
      "plugin:dictation|stream_start",
      "plugin:dictation|stream_stop",
      "plugin:dictation|stream_cancel"
    ]);
  });
});

describe("the phone voice-mode port", () => {
  test("uses the OS recogniser stream and never opens the app service or call path", async () => {
    const seen: string[] = [];
    const port = nativeDictationPort(async (command) => {
      seen.push(command);
      return undefined;
    }, "mobile");

    expect(port.endsOnFinal).toBe(true);
    expect(port.startLive).toBeUndefined();
    expect(port.stopLive).toBeUndefined();
    expect(port.pauseLive).toBeUndefined();
    expect(port.resumeLive).toBeUndefined();
    await port.startStream?.();
    await port.stopStream?.();
    await port.cancelStream?.();

    expect(seen).toEqual([
      "plugin:dictation|stream_start",
      "plugin:dictation|stream_stop",
      "plugin:dictation|stream_cancel"
    ]);
    expect(seen.some((command) => command.includes("dictation_live_start"))).toBe(false);
    expect(seen.some((command) => command.includes("phone-call"))).toBe(false);
    expect(seen.some((command) => command.includes("transcribe"))).toBe(false);
  });

  test("refuses when the OS recogniser is unavailable without falling back", async () => {
    const seen: string[] = [];
    const port = nativeDictationPort(async (command) => {
      seen.push(command);
      if (command === "plugin:dictation|status") {
        return { available: false, code: "unsupported" };
      }
      throw new Error("unsupported");
    }, "mobile");

    expect(await port.status()).toEqual({ available: false, code: "unsupported" });
    await expect(port.startStream?.()).rejects.toThrow("unsupported");
    expect(seen).toEqual(["plugin:dictation|status", "plugin:dictation|stream_start"]);
    expect(seen.some((command) => command.includes("dictation_live_start"))).toBe(false);
    expect(seen.some((command) => command.includes("phone-call"))).toBe(false);
  });

  test("android keeps the plugin's transcript and level channels", async () => {
    const plugin = fakePluginEvents();
    const port = nativeDictationPort(async () => undefined, "mobile", plugin.listen);
    const seen: DictationStreamEvent[] = [];
    const detach = port.onTranscript?.((event) => seen.push(event));
    await settle();

    expect(plugin.registeredFor("dictation://transcript")?.plugin).toBe("dictation");
    plugin.registeredFor("dictation://transcript")?.send({
      committed: "call Sam",
      tentative: "",
      phase: "final"
    });
    expect(seen).toEqual([{ committed: "call Sam", tentative: "", phase: "final" }]);
    detach?.();
  });
});

/** A plugin event listener the test drives, as the mobile shell registers one. */
function fakePluginEvents() {
  const registrations = new Map<
    string,
    { plugin: string; event: string; send: (payload: unknown) => void }
  >();
  let registered: { plugin: string; event: string; send: (payload: unknown) => void } | null = null;
  let unregisters = 0;
  const listen: PluginListenerPort = async (plugin, event, listener) => {
    registered = { plugin, event, send: listener };
    registrations.set(event, registered);
    return () => {
      unregisters += 1;
    };
  };
  return {
    listen,
    get registered() {
      return registered;
    },
    registeredFor(event: string) {
      return registrations.get(event);
    },
    get unregisters() {
      return unregisters;
    }
  };
}

describe("transcript event shape", () => {
  test("the shell event is exactly committed, tentative and phase", () => {
    // Every shell that streams dictation reuses the existing contract. A new
    // field in the Rust payload fails this guard until the client and its tests
    // are updated deliberately.
    const source = readFileSync(
      new URL("../../src-tauri/src/dictation.rs", import.meta.url),
      "utf8"
    );
    const body = /pub struct StreamTranscriptEvent \{([\s\S]*?)\n\}/.exec(source)?.[1];
    if (body === undefined) throw new Error("StreamTranscriptEvent not found");
    const fields = [...body.matchAll(/pub (\w+):/g)].map((match) => match[1]);
    expect(fields).toEqual(["committed", "tentative", "phase"]);

    const parsed = parseStreamEvent({
      committed: "what is two",
      tentative: "",
      phase: "final"
    });
    expect(parsed).toEqual({
      committed: "what is two",
      tentative: "",
      phase: "final"
    });
    expect(Object.keys(parsed ?? {})).toEqual(["committed", "tentative", "phase"]);
  });
});

describe("mobile transcript events", () => {
  test("reads the plugin's event and keeps the phases in order", async () => {
    const plugin = fakePluginEvents();
    const port = nativeDictationPort(async () => undefined, "mobile", plugin.listen);
    const seen: DictationStreamEvent[] = [];
    const detach = port.onTranscript?.((event) => seen.push(event));
    await settle();

    expect(plugin.registered?.plugin).toBe("dictation");
    expect(plugin.registered?.event).toBe("dictation://transcript");

    plugin.registered?.send({ committed: "", tentative: "", phase: "listening" });
    plugin.registered?.send({ committed: "remind me", tentative: "to", phase: "transcribing" });
    plugin.registered?.send({ committed: "remind me to call Sam", tentative: "", phase: "final" });
    // A session that heard nothing ends with an empty final, not with silence.
    plugin.registered?.send({ committed: "", tentative: "", phase: "final" });

    expect(seen).toEqual([
      { committed: "", tentative: "", phase: "listening" },
      { committed: "remind me", tentative: "to", phase: "transcribing" },
      { committed: "remind me to call Sam", tentative: "", phase: "final" },
      { committed: "", tentative: "", phase: "final" }
    ]);
    detach?.();
  });

  test("drops a payload that is not the contract", async () => {
    const plugin = fakePluginEvents();
    const port = nativeDictationPort(async () => undefined, "mobile", plugin.listen);
    const seen: DictationStreamEvent[] = [];
    const detach = port.onTranscript?.((event) => seen.push(event));
    await settle();

    plugin.registered?.send(null);
    plugin.registered?.send("hello");
    plugin.registered?.send({ committed: 1, tentative: "", phase: "final" });
    plugin.registered?.send({ committed: "", tentative: "", phase: "thinking" });

    expect(seen).toEqual([]);
    detach?.();
  });

  test("unsubscribing releases the plugin listener", async () => {
    const plugin = fakePluginEvents();
    const port = nativeDictationPort(async () => undefined, "mobile", plugin.listen);
    const detach = port.onTranscript?.(() => {});
    await settle();

    detach?.();
    expect(plugin.unregisters).toBe(1);
  });

  test("an unsubscribe that arrives before registration still releases it", async () => {
    const plugin = fakePluginEvents();
    const port = nativeDictationPort(async () => undefined, "mobile", plugin.listen);
    const detach = port.onTranscript?.(() => {});

    // The engine can close the session while the registration is in flight.
    detach?.();
    await settle();

    expect(plugin.unregisters).toBe(1);
  });

  test("a final event reaches the draft's subscriber, including an empty one", async () => {
    const plugin = fakePluginEvents();
    const port = nativeDictationPort(async () => undefined, "mobile", plugin.listen);
    const seen: DictationStreamEvent[] = [];
    const detach = port.onTranscript?.((event) => seen.push(event));
    await settle();

    plugin.registered?.send({ committed: "", tentative: "", phase: "listening" });
    plugin.registered?.send({ committed: "remind me to call Sam", tentative: "", phase: "final" });
    // A session that heard nothing still ends with a final event.
    plugin.registered?.send({ committed: "", tentative: "", phase: "final" });

    expect(seen).toEqual([
      { committed: "", tentative: "", phase: "listening" },
      { committed: "remind me to call Sam", tentative: "", phase: "final" },
      { committed: "", tentative: "", phase: "final" }
    ]);
    detach?.();
  });

  test("the phone port registers a level listener and parses its payload", async () => {
    const plugin = fakePluginEvents();
    const port = nativeDictationPort(async () => undefined, "mobile", plugin.listen);
    const seen: number[] = [];
    const detach = port.onLevel?.((level) => seen.push(level));
    await settle();

    expect(plugin.registeredFor("dictation://level")?.plugin).toBe("dictation");
    plugin.registeredFor("dictation://level")?.send({ level: 0.4 });
    plugin.registeredFor("dictation://level")?.send({ level: 7 });
    plugin.registeredFor("dictation://level")?.send(0.9);
    expect(seen).toEqual([0.4, 1]);

    detach?.();
    expect(plugin.unregisters).toBe(1);
  });
});

describe("createTranscriptThrottle", () => {
  test("delivers the first partial at once and the last one when the interval elapses", () => {
    // The JS layer throttles too, so its value is part of the contract.
    expect(TRANSCRIPT_PARTIAL_INTERVAL_MS).toBe(150);
    jest.useFakeTimers();
    try {
      const seen: DictationStreamEvent[] = [];
      const throttle = createTranscriptThrottle((event) => seen.push(event));

      throttle.push({ committed: "one", tentative: "", phase: "transcribing" });
      throttle.push({ committed: "one two", tentative: "", phase: "transcribing" });
      throttle.push({ committed: "one two three", tentative: "", phase: "transcribing" });

      expect(seen.map((event) => event.committed)).toEqual(["one"]);
      jest.advanceTimersByTime(TRANSCRIPT_PARTIAL_INTERVAL_MS - 1);
      expect(seen.map((event) => event.committed)).toEqual(["one"]);

      // The newest revision of the burst is the one that ships.
      jest.advanceTimersByTime(1);
      expect(seen.map((event) => event.committed)).toEqual(["one", "one two three"]);
    } finally {
      jest.useRealTimers();
    }
  });

  test("a phase change is never held behind a partial", () => {
    const seen: DictationStreamEvent[] = [];
    let now = 0;
    const throttle = createTranscriptThrottle((event) => seen.push(event), { now: () => now });

    throttle.push({ committed: "", tentative: "", phase: "listening" });
    throttle.push({ committed: "one", tentative: "", phase: "transcribing" });
    now = 20;
    throttle.push({ committed: "one two", tentative: "", phase: "transcribing" });
    now = 30;
    throttle.push({ committed: "one two", tentative: "", phase: "final" });

    expect(seen).toEqual([
      { committed: "", tentative: "", phase: "listening" },
      { committed: "one", tentative: "", phase: "transcribing" },
      { committed: "one two", tentative: "", phase: "final" }
    ]);
  });

  test("cancel drops the partial it was holding", () => {
    const seen: DictationStreamEvent[] = [];
    let now = 0;
    const throttle = createTranscriptThrottle((event) => seen.push(event), { now: () => now });

    throttle.push({ committed: "one", tentative: "", phase: "transcribing" });
    now = 10;
    throttle.push({ committed: "one two", tentative: "", phase: "transcribing" });
    throttle.cancel();

    expect(seen.map((event) => event.committed)).toEqual(["one"]);
  });
});

describe("streaming from the phone shell", () => {
  function mobileShell(
    options: { stopText?: string; startError?: unknown; stopError?: unknown } = {}
  ) {
    const calls: string[] = [];
    const listeners = new Map<string, (payload: unknown) => void>();
    let unregisters = 0;
    const invoke = async (command: string) => {
      calls.push(command);
      if (command === "plugin:dictation|status") return { available: true };
      if (command === "plugin:dictation|stream_start") {
        if (options.startError !== undefined) throw options.startError;
        return undefined;
      }
      if (command === "plugin:dictation|stream_stop") {
        if (options.stopError !== undefined) throw options.stopError;
        return options.stopText ?? "";
      }
      return undefined;
    };
    const listen: PluginListenerPort = async (_plugin, event, next) => {
      listeners.set(event, next);
      return () => {
        unregisters += 1;
      };
    };
    return {
      port: nativeDictationPort(invoke, "mobile", listen),
      calls,
      get unregisters() {
        return unregisters;
      },
      send(payload: unknown) {
        listeners.get(DICTATION_TRANSCRIPT_EVENT)?.(payload);
      }
    };
  }

  test("a phone session streams and settles its transcript", async () => {
    const shell = mobileShell({ stopText: "remind me to call Sam" });
    const engine = createDictation(() => shell.port);
    engine.refresh();
    await settle();
    const seen: DictationStreamEvent[] = [];
    engine.subscribeTranscript((event) => seen.push(event));

    expect(engine.streaming).toBe(true);
    await engine.startStreaming();
    shell.send({ committed: "remind me", tentative: "to", phase: "listening" });
    const transcript = await engine.stopStreaming();

    expect(transcript).toEqual({ text: "remind me to call Sam", capped: false });
    expect(seen.map((event) => event.phase)).toEqual(["listening"]);
    expect(shell.calls).toEqual([
      "plugin:dictation|status",
      "plugin:dictation|stream_start",
      "plugin:dictation|stream_stop"
    ]);
    expect(shell.unregisters).toBe(2);
    expect(engine.snapshot().outcome).toBe("inserted");
  });

  test("a second start while one session runs opens nothing", async () => {
    const shell = mobileShell({ stopText: "words" });
    const engine = createDictation(() => shell.port);
    engine.refresh();
    await settle();

    await engine.startStreaming();
    await expect(engine.startStreaming()).rejects.toBeInstanceOf(DictationNotStarted);

    expect(
      shell.calls.filter((command) => command === "plugin:dictation|stream_start")
    ).toHaveLength(1);
    await engine.stopStreaming();
  });

  test("stopping when idle is a no-op", async () => {
    const shell = mobileShell();
    const engine = createDictation(() => shell.port);
    engine.refresh();
    await settle();

    expect(await engine.stopStreaming()).toBeNull();
    expect(shell.calls).toEqual(["plugin:dictation|status"]);
  });

  test("cancel mid-session closes the stream and stops delivering", async () => {
    const shell = mobileShell({ stopText: "words" });
    const engine = createDictation(() => shell.port);
    engine.refresh();
    await settle();
    const seen: DictationStreamEvent[] = [];
    engine.subscribeTranscript((event) => seen.push(event));
    await engine.startStreaming();
    shell.send({ committed: "one", tentative: "", phase: "listening" });

    engine.cancelStreaming();
    await settle();
    shell.send({ committed: "one two", tentative: "", phase: "listening" });

    expect(shell.calls).toContain("plugin:dictation|stream_cancel");
    expect(shell.unregisters).toBe(2);
    expect(seen.map((event) => event.committed)).toEqual(["one"]);
    expect(engine.snapshot().phase).toBe("idle");
  });

  test("unsubscribing stops the draft's events while the session runs", async () => {
    const shell = mobileShell({ stopText: "words" });
    const engine = createDictation(() => shell.port);
    engine.refresh();
    await settle();
    const seen: DictationStreamEvent[] = [];
    const detach = engine.subscribeTranscript((event) => seen.push(event));
    await engine.startStreaming();
    shell.send({ committed: "one", tentative: "", phase: "listening" });
    detach();
    shell.send({ committed: "one two", tentative: "", phase: "listening" });

    expect(seen.map((event) => event.committed)).toEqual(["one"]);
    await engine.stopStreaming();
  });

  test("a refused permission keeps its code", async () => {
    const shell = mobileShell({
      startError: {
        code: "permission-denied",
        message: "Microphone access is not allowed for Cottage."
      }
    });
    const engine = createDictation(() => shell.port);
    engine.refresh();
    await settle();

    await expect(engine.startStreaming()).rejects.toBeInstanceOf(DictationNotStarted);

    expect(engine.snapshot().phase).toBe("idle");
    expect(engine.snapshot().error).toBe("permission-denied");
    expect(dictationAnnouncement(engine.snapshot())).toBe(
      "Cottage needs microphone access to take dictation."
    );
  });

  test("a device with no on-device recogniser says so", async () => {
    const shell = mobileShell({ startError: { code: "on-device-unavailable" } });
    const engine = createDictation(() => shell.port);
    engine.refresh();
    await settle();

    await expect(engine.startStreaming()).rejects.toBeInstanceOf(DictationNotStarted);

    expect(engine.snapshot().error).toBe("on-device-unavailable");
    expect(dictationAnnouncement(engine.snapshot())).toBe(
      "This device can't dictate that language offline."
    );
  });

  test("an empty final is no speech, not an empty insertion", async () => {
    const shell = mobileShell({ stopText: "" });
    const engine = createDictation(() => shell.port);
    engine.refresh();
    await settle();
    await engine.startStreaming();

    const transcript = await engine.stopStreaming();

    expect(transcript).toBeNull();
    expect(engine.snapshot().error).toBe("no-speech");
    expect(dictationAnnouncement(engine.snapshot())).toBe("Cottage didn't hear anything.");
  });

  test("a phone transcript event is a partial, so the draft waits for the final", async () => {
    // The phone recogniser reports a revision of the whole utterance on every
    // partial. Committed text reaching the draft on every revision would fight
    // the reader's typing, so the composer inserts the final only.
    const shell = mobileShell({ stopText: "final words" });
    const engine = createDictation(() => shell.port);
    engine.refresh();
    await settle();
    await engine.startStreaming();
    shell.send({ committed: "final", tentative: "words", phase: "transcribing" });

    expect(await engine.stopStreaming()).toEqual({ text: "final words", capped: false });
  });
});

describe("nativeDictationPort", () => {
  test("calls the four commands by name", async () => {
    const seen: string[] = [];
    const port = nativeDictationPort(async (command) => {
      seen.push(command);
      if (command === "dictation_status") return { available: true };
      if (command === "dictation_stop") return { text: "hi", capped: false };
      return undefined;
    });

    await port.status();
    await port.start();
    await port.stop();
    await port.cancel();

    expect(seen).toEqual([
      "dictation_status",
      "dictation_start",
      "dictation_stop",
      "dictation_cancel"
    ]);
  });

  test("desktop dictation commands send no transcription service choice or proxy", async () => {
    const calls: { command: string; args: Record<string, unknown> }[] = [];
    const port = nativeDictationPort(async (command, args) => {
      calls.push({ command, args: args ?? {} });
      return undefined;
    });

    await port.start();
    await port.startStream?.();
    await port.startLive?.();

    expect(calls).toEqual([
      { command: "dictation_start", args: {} },
      { command: "dictation_stream_start", args: {} },
      { command: "dictation_live_start", args: {} }
    ]);
    expect(JSON.stringify(calls)).not.toContain("transcription");
    expect(JSON.stringify(calls)).not.toContain("proxyUrl");
  });

  test("calls the plugin namespace on the phone shells", async () => {
    const seen: string[] = [];
    const port = nativeDictationPort(async (command) => {
      seen.push(command);
      if (command === "plugin:dictation|status") return { available: true };
      if (command === "plugin:dictation|stop") return { text: "hi", capped: true };
      return undefined;
    }, "mobile");

    expect(await port.status()).toEqual({ available: true, code: null });
    await port.start();
    expect(await port.stop()).toEqual({ text: "hi", capped: true });
    await port.cancel();

    expect(seen).toEqual([
      "plugin:dictation|status",
      "plugin:dictation|start",
      "plugin:dictation|stop",
      "plugin:dictation|cancel"
    ]);
  });
});

describe("insertDictationText", () => {
  test("inserts into an empty draft", () => {
    expect(insertDictationText("", 0, 0, "hello")).toEqual({ value: "hello", caret: 5 });
  });

  test("inserts at the start, the middle, and the end of the draft", () => {
    expect(insertDictationText("world", 0, 0, "hello ")).toEqual({
      value: "hello world",
      caret: 6
    });
    expect(insertDictationText("hello world", 5, 5, " there")).toEqual({
      value: "hello there world",
      caret: 11
    });
    expect(insertDictationText("hello", 5, 5, " there")).toEqual({
      value: "hello there",
      caret: 11
    });
  });

  test("replaces the selected span", () => {
    expect(insertDictationText("hello world", 6, 11, "Sam")).toEqual({
      value: "hello Sam",
      caret: 9
    });
  });

  test("a reversed selection is the same span, not an empty one", () => {
    expect(insertDictationText("hello world", 11, 6, "Sam")).toEqual({
      value: "hello Sam",
      caret: 9
    });
  });

  test("keeps a transcript's newlines", () => {
    expect(insertDictationText("one two", 4, 4, "and\nthree ")).toEqual({
      value: "one and\nthree two",
      caret: 14
    });
  });
});

describe("a transcript of silence", () => {
  const markers = [
    "[BLANK_AUDIO]",
    "[ Silence ]",
    "[silence]",
    "(silence)",
    "[MUSIC]",
    "[BLANK_AUDIO][MUSIC]",
    " [ Silence ] ",
    "Thank you.",
    "Thanks for watching."
  ];

  for (const marker of markers) {
    test(`${JSON.stringify(marker)} is not a message`, () => {
      expect(isSilenceTranscript(marker)).toBe(true);
      expect(spokenText(marker)).toBe("");
    });
  }

  test("empty text is silence too", () => {
    expect(isSilenceTranscript("")).toBe(true);
    expect(spokenText("   ")).toBe("");
  });

  test("real speech survives, brackets and all", () => {
    const sentences = [
      "I said [quietly] that I would be late.",
      "[MUSIC] is too loud in this café.",
      "Put the value in (parentheses).",
      "Thank you for the invoice.",
      "Thanks — I will send it today.",
      "The sign says [silence] on the door."
    ];
    for (const sentence of sentences) {
      expect(isSilenceTranscript(sentence)).toBe(false);
      expect(spokenText(sentence)).toBe(sentence);
    }
  });

  test("a marker attached to real speech leaves the speech alone", () => {
    // Deleting the tag out of a real sentence would edit what the reader said.
    // The rule is narrow: only a transcript that holds nothing else is silence.
    expect(spokenText("Remind me at [BLANK_AUDIO] noon.")).toBe("Remind me at [BLANK_AUDIO] noon.");
  });

  test("the conversion is the turn boundary, so it is a pure function", () => {
    const said = "Book a table for two.";
    expect(spokenText(said)).toBe(said);
    expect(spokenText("[BLANK_AUDIO]")).toBe("");
  });
});
