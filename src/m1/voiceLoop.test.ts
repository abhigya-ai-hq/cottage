import { describe, expect, test } from "bun:test";

import { VOICE_FILLERS } from "./voiceFillers";
import {
  VOICE_CHECK_IN_DELAY_MS,
  VOICE_CHECK_IN_SPEAK_DELAY_MS,
  VoiceLoopDeviceLost,
  VoiceLoopSilentReply,
  VoiceLoopTranscriptionFailed,
  createVoiceLoop,
  type TranscriptEvent,
  type VoiceLoopDictation,
  type VoiceLoopHandlers,
  type VoiceLoopState,
  type VoiceLoopTurnContext
} from "./voiceLoop";
import {
  continuationCutNote,
  createVoiceCheckpointStore,
  isContinuationRequest,
  withCutNote
} from "./voice/continuation";

/** Lets every settled promise in the loop run. */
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
    timers: () => timers.size
  };
}

function fakeDictation(options: { pausable?: boolean } = {}) {
  const calls: string[] = [];
  const listeners = new Set<(event: TranscriptEvent) => void>();
  const turnListeners = new Set<(code: string) => void>();
  let startError: unknown = null;
  /** Whether a capture is open, as the engine would report it. */
  let open = false;
  /** When set, the next start waits for it before the capture opens. */
  let gate: Promise<void> | null = null;
  let releaseGate: (() => void) | null = null;

  const dictation: VoiceLoopDictation = {
    async start(): Promise<void> {
      calls.push("start");
      const held = gate;
      if (held !== null) await held;
      if (startError !== null) throw startError;
      open = true;
    },
    async cancel(): Promise<void> {
      calls.push("cancel");
      open = false;
    },
    capture: () => open,
    subscribe(listener: (event: TranscriptEvent) => void): () => void {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    subscribeTurnError(listener: (code: string) => void): () => void {
      turnListeners.add(listener);
      return () => {
        turnListeners.delete(listener);
      };
    }
  };

  if (options.pausable === true) {
    // A shell that keeps one session: the privacy pause closes the capture and
    // the same session resumes it. Nothing is started or cancelled for it.
    dictation.pause = async (): Promise<void> => {
      calls.push("pause");
      open = false;
    };
    dictation.resume = async (): Promise<void> => {
      calls.push("resume");
      open = true;
    };
  }

  return {
    dictation,
    calls,
    failsToStart(error: unknown) {
      startError = error;
    },
    /** Holds the next start until {@link releaseStart}, as a slow shell would. */
    holdStart() {
      gate = new Promise<void>((resolve) => {
        releaseGate = resolve;
      });
    },
    releaseStart() {
      const done = releaseGate;
      gate = null;
      releaseGate = null;
      done?.();
    },
    captureOpen: () => open,
    emit(event: TranscriptEvent) {
      for (const listener of [...listeners]) listener(event);
    },
    /** The capture disappears without a fatal live-error, as a failed turn can. */
    closeCapture() {
      open = false;
    },
    turnError(code: string) {
      for (const listener of [...turnListeners]) listener(code);
    },
    listening: () => listeners.size,
    turnListening: () => turnListeners.size
  };
}

function fakeSpeech(
  options: {
    interruptible?: boolean;
    streaming?: boolean;
    silent?: boolean;
    /** The shell reports a reply closed with nothing heard as a failed turn. */
    reportSilent?: boolean;
    /** The reply's close rejects, as a push failure reports itself. */
    closeThrows?: boolean;
    /** The reply's close rejects with this shell failure reason. */
    closeError?: string;
    /** A batch reply rejects with this shell failure reason. */
    speakError?: string;
    /** The shell reports the reply's real audio start via `subscribeStarted`. */
    startSignal?: boolean;
    /** The reply stream reports started segment indexes via `subscribeSegment`. */
    segmentSignal?: boolean;
  } = {}
) {
  const spoken: string[][] = [];
  const fillersSpoken: string[][] = [];
  const interruptibleSpoken: string[][] = [];
  const stops: number[] = [];
  /** Warm-ups the loop asked for before a reply needed one. */
  const warmups: number[] = [];
  interface PendingUtterance {
    readonly kind: "filler" | "reply";
    readonly finish: () => void;
  }
  const waiting: PendingUtterance[] = [];
  const barges: Array<(barged: boolean) => void> = [];
  const startWaiters = new Set<() => void>();
  let speaking = false;

  const play = (segments: readonly string[], kind: "filler" | "reply" = "reply"): Promise<void> => {
    spoken.push([...segments]);
    speaking = true;
    if (options.speakError !== undefined) {
      speaking = false;
      return Promise.reject(new Error(options.speakError));
    }
    return new Promise<void>((resolve) => {
      const entry: PendingUtterance = {
        kind,
        finish: () => {
          const index = waiting.indexOf(entry);
          if (index >= 0) waiting.splice(index, 1);
          speaking =
            waiting.length > 0 || streams.some((stream) => !stream.stopped && !stream.settled);
          resolve();
        }
      };
      waiting.push(entry);
    });
  };

  const stop = (): void => {
    stops.push(1);
    speaking = false;
    // The port contract: a stop settles whatever was still speaking.
    const entries = waiting.splice(0);
    for (const entry of entries) entry.finish();
    // An interruptible reply is settled by its own path, not by the fake's
    // `speak` queue.
    const barge = barges.shift();
    barge?.(false);
    // An open streaming job is settled by the same stop.
    for (const stream of streams) stream.stop();
    speaking = false;
  };

  /**
   * The filler path's own stop: it silences the filler phrase without cutting
   * an open reply stream or settling the reply's batch.
   */
  const stopFiller = (): void => {
    stops.push(1);
    const fillers = waiting.filter((entry) => entry.kind === "filler");
    for (let index = waiting.length - 1; index >= 0; index -= 1) {
      if (waiting[index]?.kind === "filler") waiting.splice(index, 1);
    }
    for (const entry of fillers) entry.finish();
    speaking = waiting.length > 0 || streams.some((stream) => !stream.stopped && !stream.settled);
  };

  /** One reply opened through the streaming path, as the fake saw it. */
  interface FakeStream {
    readonly pushed: string[][];
    /** Whether any of this reply reached the device. */
    heard: boolean;
    closed: boolean;
    stopped: boolean;
    settled: boolean;
    readonly segmentListeners: Set<(segment: number) => void>;
    readonly settle: (barged: boolean) => void;
    stop: () => void;
  }
  const streams: FakeStream[] = [];
  /** Resolves the next open stream, as a reply playing out does. */
  const settleStream = (barged: boolean): void => {
    const stream = streams.find((entry) => !entry.settled && !entry.stopped);
    stream?.settle(barged);
    speaking = waiting.length > 0 || streams.some((entry) => !entry.stopped && !entry.settled);
  };

  const openStream = async (
    first: readonly string[]
  ): Promise<{
    push: (segments: readonly string[]) => void;
    close: () => Promise<boolean>;
    stop: () => void;
    heard: () => boolean;
    subscribeSegment?: (listener: (segment: number) => void) => () => void;
  }> => {
    let resolve: (barged: boolean) => void = () => {};
    const done = new Promise<boolean>((settle) => {
      resolve = settle;
    });
    const entry: FakeStream = {
      pushed: [[...first]],
      // A stream that never reaches the speaker is what a silent reply is: the
      // words arrive, the close settles, and no segment ever played.
      heard: options.silent !== true,
      closed: false,
      stopped: false,
      settled: false,
      segmentListeners: new Set<(segment: number) => void>(),
      settle: (barged) => {
        entry.settled = true;
        speaking = waiting.length > 0 || streams.some((item) => !item.stopped && !item.settled);
        resolve(barged);
      },
      // The recorded entry and the handle the caller holds are one stream, so
      // the port's stop settles it exactly as the handle's stop does.
      stop: () => {}
    };
    entry.stop = () => {
      if (entry.stopped) return;
      entry.stopped = true;
      // Stopping settles a close that was already waiting on playback, as the
      // port contract requires.
      if (!entry.settled) entry.settle(false);
    };
    streams.push(entry);
    speaking = true;
    return {
      push(segments) {
        if (entry.closed || entry.stopped) return;
        entry.pushed.push([...segments]);
      },
      close() {
        if (!entry.closed) entry.closed = true;
        // A failed push is reported by the close it settles, after the words
        // that did play: the fake makes the failure possible without deciding
        // whether that makes the reply silent.
        if (options.closeThrows === true) return Promise.reject(new Error("push failed"));
        if (options.closeError !== undefined) return Promise.reject(new Error(options.closeError));
        return done;
      },
      heard: () => entry.heard,
      ...(options.segmentSignal === true
        ? {
            subscribeSegment(listener: (segment: number) => void): () => void {
              entry.segmentListeners.add(listener);
              return () => {
                entry.segmentListeners.delete(listener);
              };
            }
          }
        : {}),
      stop: entry.stop
    };
  };

  const speech = {
    async availability() {
      return { available: true, reason: null };
    },
    speak: play,
    /**
     * The filler path. It says the phrase through the same fake playback, but a
     * test can see that the loop marked it as a filler rather than a reply.
     */
    speakFiller(segments: readonly string[]): Promise<void> {
      fillersSpoken.push([...segments]);
      return play(segments, "filler");
    },
    stopFiller,
    interruptible: () => options.interruptible === true,
    speakInterruptible(segments: readonly string[]): Promise<boolean> {
      interruptibleSpoken.push([...segments]);
      speaking = true;
      return new Promise<boolean>((resolve) => {
        barges.push((barged) => {
          speaking = false;
          resolve(barged);
        });
      });
    },
    stop,
    isSpeaking(): boolean {
      return speaking;
    }
  };

  if (options.startSignal === true) {
    (speech as { subscribeStarted?: (listener: () => void) => () => void }).subscribeStarted = (
      listener
    ) => {
      startWaiters.add(listener);
      return () => {
        startWaiters.delete(listener);
      };
    };
  }

  if (options.streaming === true) {
    const streaming = speech as unknown as {
      openReply?: (first: readonly string[]) => ReturnType<typeof openStream>;
      openInterruptibleReply?: (first: readonly string[]) => ReturnType<typeof openStream>;
      /** Loads the voice ahead of a reply; the loop never waits on it. */
      prewarm: () => void;
      /** Whether the closed reply with nothing heard is a reported failure. */
      reportSilentReply: boolean;
    };
    streaming.openReply = openStream;
    if (options.interruptible === true) streaming.openInterruptibleReply = openStream;
    streaming.prewarm = () => warmups.push(1);
    streaming.reportSilentReply = options.reportSilent === true;
  }

  return {
    speech,
    spoken,
    fillersSpoken,
    interruptibleSpoken,
    warmups,
    stops,
    streams,
    /** Ends the open streaming reply, as playback finishing does. */
    settleStream,
    /** Reports that the shell's device consumed the first audio frame. */
    emitStart(): void {
      for (const listener of [...startWaiters]) listener();
    },
    /** Reports that the device started playing segment `index` of the live stream. */
    emitSegment(index: number): void {
      for (const stream of streams) {
        if (stream.stopped || stream.settled) continue;
        for (const listener of [...stream.segmentListeners]) listener(index);
      }
    },
    startWatchers: () => startWaiters.size,
    /** Ends the next utterance, as the speaker finishing would. */
    finish(): void {
      const next = waiting.shift();
      next?.finish();
    },
    /** The shell heard the user over the reply and cut it. */
    bargeIn(): void {
      const next = barges.shift();
      next?.(true);
    },
    /** The interruptible reply played to its end. */
    playOut(): void {
      const next = barges.shift();
      next?.(false);
    }
  };
}

function fakeSend() {
  const calls: Array<{
    text: string;
    handlers: VoiceLoopHandlers;
    context?: VoiceLoopTurnContext;
  }> = [];
  let outcome: "ok" | "reject" | "report-then-reject" | "report-twice-then-reject" = "ok";

  const send = async (
    text: string,
    handlers: VoiceLoopHandlers,
    context?: VoiceLoopTurnContext
  ): Promise<void> => {
    calls.push({ text, handlers, context });
    if (outcome === "report-then-reject" || outcome === "report-twice-then-reject") {
      handlers.onError(new Error("stream failed"));
      if (outcome === "report-twice-then-reject")
        handlers.onError(new Error("stream failed again"));
      throw new Error("send failed");
    }
    if (outcome === "reject") throw new Error("send failed");
  };

  return {
    calls,
    send,
    reject() {
      outcome = "reject";
    },
    reportThenReject() {
      outcome = "report-then-reject";
    },
    reportTwiceThenReject() {
      outcome = "report-twice-then-reject";
    },
    accept() {
      outcome = "ok";
    }
  };
}

function harness(
  options: {
    interruptible?: boolean;
    pausable?: boolean;
    streaming?: boolean;
    silent?: boolean;
    reportSilent?: boolean;
    closeThrows?: boolean;
    closeError?: string;
    speakError?: string;
    startSignal?: boolean;
    segmentSignal?: boolean;
    conversationId?: () => string | null;
    checkIn?: (signal: AbortSignal) => Promise<string>;
  } = {}
) {
  const clock = fakeClock();
  const dictation = fakeDictation({ pausable: options.pausable });
  const speech = fakeSpeech({
    interruptible: options.interruptible,
    streaming: options.streaming,
    silent: options.silent,
    reportSilent: options.reportSilent,
    closeThrows: options.closeThrows,
    closeError: options.closeError,
    speakError: options.speakError,
    startSignal: options.startSignal,
    segmentSignal: options.segmentSignal
  });
  const send = fakeSend();
  const errors: unknown[] = [];
  const heard: TranscriptEvent[] = [];
  const deltas: string[] = [];
  const spokenWords: number[] = [];
  let spokenEnds = 0;
  const checkpoints = createVoiceCheckpointStore();
  const loop = createVoiceLoop({
    dictation: dictation.dictation,
    speech: speech.speech,
    send: send.send,
    conversationId: options.conversationId ?? (() => "chat-1"),
    checkpoints,
    onHeard: (event) => heard.push(event),
    onReplyDelta: (delta) => deltas.push(delta),
    onSpoken: (word) => spokenWords.push(word),
    onSpokenEnd: () => {
      spokenEnds += 1;
    },
    onError: (error) => errors.push(error),
    ...(options.checkIn === undefined ? {} : { checkIn: options.checkIn }),
    now: clock.now,
    setTimer: clock.setTimer
  });
  return {
    clock,
    dictation,
    speech,
    send,
    errors,
    heard,
    deltas,
    spokenWords,
    spokenEnds: () => spokenEnds,
    checkpoints,
    loop
  };
}

/** The one turn a test sent, as the loop handed its handlers over. */
function turn(send: ReturnType<typeof fakeSend>, index = 0): VoiceLoopHandlers {
  const call = send.calls[index];
  if (call === undefined) throw new Error("no turn was sent");
  return call.handlers;
}

const FINAL = (committed: string): TranscriptEvent => ({
  committed,
  tentative: "",
  phase: "final"
});

/** Starts a turn and leaves it in `thinking`, with its handlers available. */
async function thinking(h: ReturnType<typeof harness>): Promise<VoiceLoopHandlers> {
  await h.loop.start();
  h.dictation.emit(FINAL("Tell me"));
  await tick();
  return turn(h.send);
}

describe("createVoiceLoop", () => {
  test("a failed transcription reports the reason, reopens the capture, and leaves the loop listening", async () => {
    const h = harness();
    await h.loop.start();
    h.dictation.emit({ committed: "Tell me the weather", tentative: "", phase: "final" });
    await tick();
    await tick();
    expect(h.loop.state()).toBe("thinking");
    const startsBefore = h.dictation.calls.filter((call) => call === "start").length;

    // The engine closed the capture without a fatal live-error and reported
    // that the turn itself could not be transcribed. The loop must reopen the
    // microphone rather than end the mode.
    h.dictation.closeCapture();
    h.dictation.turnError("service-unavailable");
    await tick();
    await tick();

    expect(h.loop.state()).toBe("listening");
    expect(h.dictation.captureOpen()).toBe(true);
    expect(h.dictation.calls.filter((call) => call === "start")).toHaveLength(startsBefore + 1);
    expect(h.errors).toHaveLength(1);
    const reported = h.errors[0];
    expect(reported).toBeInstanceOf(VoiceLoopTranscriptionFailed);
    expect((reported as VoiceLoopTranscriptionFailed).code).toBe("service-unavailable");
    // A failed turn is not a mode exit: the speaker was stopped, but nothing
    // was cancelled.
    expect(h.dictation.calls).not.toContain("cancel");

    // The next turn can be sent on the reopened capture.
    h.dictation.emit({ committed: "What is two plus two?", tentative: "", phase: "final" });
    await tick();
    await tick();
    expect(h.send.calls.map((call) => call.text)).toEqual([
      "Tell me the weather",
      "What is two plus two?"
    ]);

    // A real exit still closes the microphone and cancels timers.
    const pending = h.speech.finish();
    await h.loop.stop();
    await pending;
    expect(h.dictation.captureOpen()).toBe(false);
    expect(h.dictation.calls).toContain("cancel");
    expect(h.dictation.listening()).toBe(0);
    expect(h.dictation.turnListening()).toBe(0);
    expect(h.clock.timers()).toBe(0);
    await h.loop.stop();
    expect(h.dictation.calls.filter((call) => call === "cancel")).toHaveLength(1);
  });

  test("start opens the loop and a second start is a no-op", async () => {
    const { dictation, loop } = harness();
    expect(loop.state()).toBe("off");

    await loop.start();
    expect(loop.state()).toBe("listening");
    expect(dictation.calls).toEqual(["start"]);

    await loop.start();
    expect(dictation.calls).toEqual(["start"]);
  });

  test("a final transcript is sent as the turn", async () => {
    const { dictation, send, loop } = harness();
    await loop.start();

    dictation.emit(FINAL("Hello there"));
    await tick();

    expect(send.calls).toHaveLength(1);
    expect(send.calls[0]?.text).toBe("Hello there");
    expect(loop.state()).toBe("thinking");
  });

  test("streaming partials and a final drive the loop without a new event shape", async () => {
    // A shell that streams dictation speaks the same contract as every other
    // shell: partial events are heard and shown, the final sends one turn, and
    // the open capture is never closed between them.
    const seen: TranscriptEvent[] = [];
    const h = harness();
    await h.loop.start();
    h.loop.subscribe?.(() => {});

    h.dictation.emit({ committed: "", tentative: "what is two", phase: "transcribing" });
    await tick();
    expect(h.send.calls).toHaveLength(0);
    expect(h.loop.state()).toBe("listening");
    expect(h.dictation.captureOpen()).toBe(true);
    seen.push({ committed: "", tentative: "what is two", phase: "transcribing" });

    h.dictation.emit({ committed: "what is two plus two", tentative: "", phase: "final" });
    await tick();
    expect(h.send.calls.map((call) => call.text)).toEqual(["what is two plus two"]);
    expect(seen[0]?.phase).toBe("transcribing");
    expect(h.dictation.calls).toEqual(["start"]);
    expect(h.errors).toEqual([]);
  });

  test("an empty transcript returns to listening without sending", async () => {
    const { dictation, send, loop } = harness();
    await loop.start();

    dictation.emit(FINAL("   \n"));
    await tick();

    expect(send.calls).toHaveLength(0);
    expect(loop.state()).toBe("listening");
    // The session was never closed to collect the words, so there is nothing to
    // reopen: the mode keeps listening on the microphone it started with.
    expect(dictation.calls).toEqual(["start"]);
  });

  test("silence on a shell that keeps its session open never ends the mode", async () => {
    const { dictation, errors, loop } = harness();
    await loop.start();

    // The keep-open shape: a final ends the utterance but not the session, so
    // the capture its words arrived on is still open. Silence there is an
    // ordinary turn of the mode's own call, not a run against a microphone the
    // shell tore down, so the bound and its error belong to another shape.
    dictation.emit(FINAL(""));
    dictation.emit(FINAL(""));
    dictation.emit(FINAL(""));
    await tick();

    expect(loop.state()).toBe("listening");
    expect(dictation.captureOpen()).toBe(true);
    expect(errors).toHaveLength(0);
    // The session that heard the silence is the one still listening.
    expect(dictation.calls).toEqual(["start"]);
  });

  test("thinking becomes speaking on the first complete sentence", async () => {
    const { dictation, send, speech, loop } = harness();
    await loop.start();
    dictation.emit(FINAL("Tell me"));
    await tick();

    turn(send).onDelta("Here is");
    expect(loop.state()).toBe("thinking");

    turn(send).onDelta(" the answer. ");
    expect(loop.state()).toBe("speaking");
    expect(speech.spoken).toEqual([["Here is the answer."]]);
  });

  test("a shell that reports playback stays thinking until audio starts", async () => {
    const h = harness({ startSignal: true });
    await h.loop.start();
    h.dictation.emit(FINAL("Tell me"));
    await tick();

    turn(h.send).onDelta("Here is the answer. ");
    await tick();

    // The segment is queued, but the shell has not reported a first frame yet.
    expect(h.speech.spoken).toEqual([["Here is the answer."]]);
    expect(h.loop.state()).toBe("thinking");

    h.speech.emitStart();
    expect(h.loop.state()).toBe("speaking");

    turn(h.send).onDone();
    h.speech.finish();
    await tick();
    expect(h.loop.state()).toBe("listening");
  });

  test("a streaming reply waits for the shell's start report on the stream path", async () => {
    const h = harness({ streaming: true, startSignal: true });
    await h.loop.start();
    h.dictation.emit(FINAL("Tell me"));
    await tick();

    turn(h.send).onDelta("Here is the answer. ");
    await tick();
    expect(h.speech.streams[0]?.pushed).toEqual([["Here is the answer."]]);
    expect(h.loop.state()).toBe("thinking");

    h.speech.emitStart();
    expect(h.loop.state()).toBe("speaking");

    turn(h.send).onDone();
    h.speech.settleStream(false);
    await tick();
    expect(h.loop.state()).toBe("listening");
  });

  test("interrupt and stop work while the reply is queued but not started", async () => {
    const h = harness({ startSignal: true });
    await h.loop.start();
    h.dictation.emit(FINAL("Tell me"));
    await tick();

    turn(h.send).onDelta("One sentence. ");
    await tick();
    expect(h.loop.state()).toBe("thinking");

    await h.loop.interrupt();
    expect(h.loop.state()).toBe("listening");
    expect(h.speech.stops.length).toBeGreaterThanOrEqual(1);
    // A late start report from the cut reply must not reopen speaking.
    h.speech.emitStart();
    expect(h.loop.state()).toBe("listening");
    expect(h.speech.startWatchers()).toBe(0);

    h.dictation.emit(FINAL("Again"));
    await tick();
    turn(h.send, 1).onDelta("Second reply. ");
    await tick();
    expect(h.loop.state()).toBe("thinking");

    await h.loop.stop();
    expect(h.loop.state()).toBe("off");
    h.speech.emitStart();
    expect(h.loop.state()).toBe("off");
  });

  test("the last segment finishing returns the loop to listening", async () => {
    const { dictation, send, speech, loop } = harness();
    await loop.start();
    dictation.emit(FINAL("Tell me"));
    await tick();

    turn(send).onDelta("One sentence. ");
    turn(send).onDone();
    expect(loop.state()).toBe("speaking");

    speech.finish();
    await tick();

    expect(loop.state()).toBe("listening");
    // The reply ends on the same session: the mode is a call, so the
    // microphone was never closed to speak and is not reopened afterwards.
    expect(dictation.calls.filter((call) => call === "start")).toHaveLength(1);
  });

  test("mute closes the capture and unmute reopens exactly one", async () => {
    const h = harness();
    await h.loop.start();
    expect(h.dictation.captureOpen()).toBe(true);
    const starts = h.dictation.calls.filter((call) => call === "start").length;

    await h.loop.mute();
    // The pause is a fact about the session, not only about the surface: the
    // capture the loop was listening on is closed.
    expect(h.dictation.captureOpen()).toBe(false);
    expect(h.dictation.calls.filter((call) => call === "cancel")).toHaveLength(1);

    await h.loop.unmute();
    expect(h.dictation.captureOpen()).toBe(true);
    expect(h.loop.state()).toBe("listening");
    expect(h.dictation.calls.filter((call) => call === "start")).toHaveLength(starts + 1);

    // Clearing a mute that is already clear opens nothing a second time.
    await h.loop.unmute();
    expect(h.dictation.calls.filter((call) => call === "start")).toHaveLength(starts + 1);
  });

  test("a reply that ends opens the capture before it announces listening", async () => {
    const h = harness();
    await h.loop.start();
    h.dictation.emit(FINAL("Tell me"));
    await tick();

    // The reader muting mid-turn closes the microphone the turn was heard on.
    await h.loop.mute();
    expect(h.dictation.captureOpen()).toBe(false);
    expect(h.loop.state()).toBe("thinking");

    // The reply is one-way, so nothing holds a capture for it either.
    turn(h.send).onDelta("One sentence. ");
    expect(h.loop.state()).toBe("speaking");

    // The shell is slow to open the microphone the unmute asks for. Until it
    // does, the mode must not claim to be listening: that is the state with a
    // capture behind it.
    h.dictation.holdStart();
    const starts = h.dictation.calls.filter((call) => call === "start").length;
    const unmuting = h.loop.unmute();
    await tick();

    expect(h.loop.state()).toBe("speaking");
    expect(h.dictation.captureOpen()).toBe(false);

    // The reply ends while the open is still in flight. The end of a reply is
    // not the proof of a microphone, so nothing is announced yet.
    turn(h.send).onDone();
    h.speech.finish();
    await tick();

    expect(h.loop.state()).toBe("speaking");
    expect(h.dictation.captureOpen()).toBe(false);

    h.dictation.releaseStart();
    await unmuting;
    await tick();

    // The capture is open, and only now does the mode say it is listening.
    expect(h.dictation.captureOpen()).toBe(true);
    expect(h.loop.state()).toBe("listening");
    expect(h.dictation.calls.filter((call) => call === "start")).toHaveLength(starts + 1);
  });

  test("a pausable shell pauses on mute and resumes the same session", async () => {
    const h = harness({ pausable: true });
    await h.loop.start();
    expect(h.dictation.captureOpen()).toBe(true);
    const starts = h.dictation.calls.filter((call) => call === "start").length;

    await h.loop.mute();
    expect(h.dictation.captureOpen()).toBe(false);
    expect(h.dictation.calls.filter((call) => call === "pause")).toHaveLength(1);
    // The session and its capture are the mode's; a mute is not a stop.
    expect(h.dictation.calls).not.toContain("cancel");

    await h.loop.unmute();
    expect(h.dictation.captureOpen()).toBe(true);
    expect(h.loop.state()).toBe("listening");
    expect(h.dictation.calls.filter((call) => call === "resume")).toHaveLength(1);
    // Unmuting resumed the open session: no second microphone was opened.
    expect(h.dictation.calls.filter((call) => call === "start")).toHaveLength(starts);
  });

  test("a trailing fragment is spoken by the flush when the reply ends", async () => {
    const { dictation, send, speech, loop } = harness();
    await loop.start();
    dictation.emit(FINAL("Tell me"));
    await tick();

    turn(send).onDelta("No final stop");
    turn(send).onDone();
    expect(speech.spoken).toEqual([["No final stop"]]);

    speech.finish();
    await tick();
    expect(loop.state()).toBe("listening");
  });

  test("barge-in stops the second sentence and returns to the open microphone", async () => {
    const { dictation, send, speech, loop } = harness();
    await loop.start();
    dictation.emit(FINAL("Tell me"));
    await tick();

    turn(send).onDelta("The first sentence. ");
    expect(loop.state()).toBe("speaking");
    turn(send).onDelta("The second sentence. ");

    await loop.interrupt();

    expect(loop.state()).toBe("listening");
    expect(speech.stops).toHaveLength(1);
    // The microphone stayed open through the reply, so an interruption returns
    // to it rather than opening a second session.
    expect(dictation.calls.filter((call) => call === "start")).toHaveLength(1);

    speech.finish();
    await tick();

    // The first sentence was already heard; the second was never started.
    expect(speech.spoken).toEqual([["The first sentence."]]);
  });

  test("words that settle while a reply plays cut it and become the next turn", async () => {
    const { dictation, send, speech, loop } = harness();
    await loop.start();
    dictation.emit(FINAL("Tell me"));
    await tick();
    turn(send).onDelta("The first sentence. ");
    expect(loop.state()).toBe("speaking");

    // The microphone is open, so the recogniser settles the interruption while
    // the reply is still playing. That is the barge-in a call makes possible.
    dictation.emit(FINAL("Wait, not that"));
    await tick();

    expect(loop.state()).toBe("thinking");
    expect(speech.stops.length).toBeGreaterThanOrEqual(1);
    expect(send.calls.map((call) => call.text)).toEqual(["Tell me", "Wait, not that"]);
    // Same session throughout: the words were heard on the microphone the
    // reply was already playing over.
    expect(dictation.calls.filter((call) => call === "start")).toHaveLength(1);

    turn(send, 1).onDelta("Then this instead. ");
    turn(send, 1).onDone();
    speech.finish();
    await tick();
    expect(loop.state()).toBe("listening");
  });

  test("a barge-in does not block the next turn's audio", async () => {
    const { dictation, send, speech, loop } = harness();
    await loop.start();
    dictation.emit(FINAL("Tell me"));
    await tick();
    turn(send).onDelta("The first sentence. ");

    await loop.interrupt();

    dictation.emit(FINAL("Again"));
    await tick();
    turn(send, 1).onDelta("The new answer. ");

    expect(loop.state()).toBe("speaking");
    expect(speech.spoken[speech.spoken.length - 1]).toEqual(["The new answer."]);
  });

  test("interrupt while listening changes nothing", async () => {
    const { dictation, speech, loop } = harness();
    await loop.start();

    await loop.interrupt();

    expect(loop.state()).toBe("listening");
    expect(speech.stops).toHaveLength(0);
    expect(dictation.calls).toEqual(["start"]);
  });

  test("an interruptible reply speaks over the capture the mode already holds", async () => {
    const h = harness({ interruptible: true });
    await h.loop.start();
    h.dictation.emit(FINAL("Tell me"));
    await tick();
    expect(h.loop.state()).toBe("thinking");

    turn(h.send).onDelta("The first sentence. ");
    await tick();

    // The reply goes through the talk-over path, and nothing is paused,
    // stopped, or opened for it: the capture the mode opened is the one the
    // shell gates.
    expect(h.speech.interruptibleSpoken).toHaveLength(1);
    expect(h.speech.spoken).toHaveLength(0);
    expect(h.dictation.calls).not.toContain("pause");
    expect(h.dictation.captureOpen()).toBe(true);

    turn(h.send).onDone();
    h.speech.playOut();
    await tick();

    expect(h.loop.state()).toBe("listening");
    // A reply that plays out ends nothing: the same capture is still open and
    // no second start was paid.
    expect(h.dictation.calls.filter((call) => call === "start")).toHaveLength(1);
    expect(h.dictation.calls).not.toContain("resume");
    expect(h.dictation.captureOpen()).toBe(true);
  });

  test("the shell's barge-in keeps the capture and the sentence is sent", async () => {
    const h = harness({ interruptible: true });
    await h.loop.start();
    h.dictation.emit(FINAL("Tell me"));
    await tick();

    turn(h.send).onDelta("The first sentence. ");
    await tick();
    expect(h.loop.state()).toBe("speaking");

    h.speech.bargeIn();
    await tick();

    // The shell kept the microphone open as the user's turn, so there is
    // nothing to reopen and nothing to hand back: the mode listens where it
    // already is, on the capture the shell is still holding.
    expect(h.loop.state()).toBe("listening");
    expect(h.dictation.calls.filter((call) => call === "start")).toHaveLength(1);
    expect(h.dictation.calls).not.toContain("resume");
    expect(h.speech.spoken).toHaveLength(0);

    // The words that talked over the reply arrive on the same session and are
    // the next turn: the interruption is heard, not just the speaker stopped.
    h.dictation.emit(FINAL("No, the other one"));
    await tick();
    expect(h.send.calls.map((call) => call.text)).toEqual(["Tell me", "No, the other one"]);
    expect(h.loop.state()).toBe("thinking");
    // Still the one capture: hearing the interruption opened nothing.
    expect(h.dictation.calls.filter((call) => call === "start")).toHaveLength(1);
  });

  test("stop shuts everything down and is idempotent", async () => {
    const { dictation, send, speech, loop } = harness();
    await loop.start();
    dictation.emit(FINAL("Tell me"));
    await tick();
    turn(send).onDelta("Speaking now. ");

    await loop.stop();
    expect(loop.state()).toBe("off");
    expect(speech.stops).toHaveLength(1);
    expect(dictation.calls.filter((call) => call === "cancel")).toHaveLength(1);
    expect(dictation.listening()).toBe(0);

    await loop.stop();
    expect(loop.state()).toBe("off");
    expect(dictation.calls.filter((call) => call === "cancel")).toHaveLength(1);
  });

  test("stop returns off from every state", async () => {
    const reachable: readonly VoiceLoopState[] = [
      "off",
      "listening",
      "transcribing",
      "thinking",
      "speaking"
    ];

    for (const target of reachable) {
      const h = harness();
      if (target !== "off") await h.loop.start();
      if (target === "transcribing") {
        // The sentence is in hand from the final event, so `transcribing` is a
        // frame rather than a wait: emit synchronously and read it before the
        // microtask that sends the turn runs.
        h.dictation.emit(FINAL("hello"));
      }
      if (target === "thinking" || target === "speaking") {
        h.dictation.emit(FINAL("hello"));
        await tick();
      }
      if (target === "speaking") turn(h.send).onDelta("Speaking now. ");

      expect(h.loop.state()).toBe(target);
      await h.loop.stop();

      expect(h.loop.state()).toBe("off");
      if (target === "off") {
        expect(h.dictation.calls).toEqual([]);
      } else {
        expect(h.dictation.calls.filter((call) => call === "cancel")).toHaveLength(1);
        expect(h.speech.stops.length).toBeGreaterThanOrEqual(1);
      }
    }
  });

  test("a send failure returns to listening and reports once", async () => {
    const { dictation, send, errors, loop } = harness();
    await loop.start();
    send.reject();

    dictation.emit(FINAL("First try"));
    await tick();

    expect(loop.state()).toBe("listening");
    expect(errors).toHaveLength(1);
    // The failed turn never closed the microphone, so "listening" is the same
    // session still open, not a reopen.
    expect(dictation.calls.filter((call) => call === "start")).toHaveLength(1);
  });

  test("a send that reports and then rejects is not reported twice", async () => {
    const { dictation, send, errors, loop } = harness();
    await loop.start();
    send.reportThenReject();

    dictation.emit(FINAL("First try"));
    await tick();

    expect(loop.state()).toBe("listening");
    expect(errors).toHaveLength(1);
  });

  test("a send that reports twice is still reported once", async () => {
    const { dictation, send, errors, loop } = harness();
    await loop.start();
    send.reportTwiceThenReject();

    dictation.emit(FINAL("First try"));
    await tick();

    expect(loop.state()).toBe("listening");
    expect(errors).toHaveLength(1);
  });

  test("the loop is usable after a send failure", async () => {
    const { dictation, send, loop } = harness();
    await loop.start();
    send.reject();
    dictation.emit(FINAL("First try"));
    await tick();

    send.accept();
    dictation.emit(FINAL("Second try"));
    await tick();

    expect(send.calls.map((call) => call.text)).toEqual(["First try", "Second try"]);
    expect(loop.state()).toBe("thinking");
  });

  test("a refusal to open the mic leaves the loop off", async () => {
    const { dictation, loop } = harness();
    dictation.failsToStart(new Error("permission denied"));

    await loop.start();

    expect(loop.state()).toBe("off");
    expect(dictation.listening()).toBe(0);
  });

  test("subscribers hear every state change and can leave", async () => {
    const { dictation, send, loop } = harness();
    const seen: VoiceLoopState[] = [];
    const leave = loop.subscribe((state) => seen.push(state));

    await loop.start();
    dictation.emit(FINAL("Tell me"));
    await tick();

    expect(seen).toEqual(["listening", "transcribing", "thinking"]);

    leave();
    turn(send).onDelta("An answer. ");
    expect(seen).toEqual(["listening", "transcribing", "thinking"]);
  });

  test("a late delta after the reply ends is not spoken", async () => {
    const h = harness();
    const handlers = await thinking(h);
    handlers.onDelta("One sentence. ");
    handlers.onDone();
    h.speech.finish();
    await tick();

    handlers.onDelta("Ghost sentence. ");
    await tick();

    expect(h.loop.state()).toBe("listening");
    expect(h.speech.spoken).toEqual([["One sentence."]]);
  });

  test("a late done after the reply ends does not reopen the mic again", async () => {
    const h = harness();
    const handlers = await thinking(h);
    handlers.onDelta("One sentence. ");
    handlers.onDone();
    h.speech.finish();
    await tick();
    const starts = h.dictation.calls.filter((call) => call === "start").length;

    handlers.onDone();
    await tick();

    expect(h.dictation.calls.filter((call) => call === "start")).toHaveLength(starts);
  });

  test("two error reports from one turn act once", async () => {
    const h = harness();
    const handlers = await thinking(h);

    handlers.onError(new Error("first"));
    handlers.onError(new Error("second"));
    await tick();

    expect(h.loop.state()).toBe("listening");
    expect(h.errors).toHaveLength(1);
    expect(h.dictation.calls.filter((call) => call === "start")).toHaveLength(1);
  });

  test("a late delta after an error is not spoken", async () => {
    const h = harness();
    const handlers = await thinking(h);

    handlers.onError(new Error("stream failed"));
    handlers.onDelta("Text after the error. ");
    await tick();

    expect(h.loop.state()).toBe("listening");
    expect(h.speech.spoken).toEqual([]);
  });

  test("the final transcript carries its own words, so no listening filler is scheduled", async () => {
    const h = harness();
    await h.loop.start();
    h.dictation.emit(FINAL("hello"));
    // The sentence is in the event: `transcribing` is the frame the settled
    // words paint in, not a wait on a microphone that has to be closed first.
    expect(h.loop.state()).toBe("transcribing");

    h.clock.advance(10_000);
    expect(h.speech.spoken).toEqual([]);

    await tick();
    expect(h.loop.state()).toBe("thinking");
    expect(h.send.calls.map((call) => call.text)).toEqual(["hello"]);
  });

  test("the thinking filler speaks only after its delay", async () => {
    const h = harness();
    await thinking(h);

    h.clock.advance(799);
    expect(h.speech.spoken).toEqual([]);

    h.clock.advance(1);
    expect(h.speech.spoken).toHaveLength(1);
    expect(VOICE_FILLERS).toContain(h.speech.spoken[0]?.[0] as string);
  });

  test("a filler takes the filler path, never the reply's speak", async () => {
    const h = harness();
    await thinking(h);
    h.clock.advance(800);

    // A filler is marked as one: a shell that chooses an engine per reply must
    // be able to see that this utterance is not the reply.
    expect(h.speech.fillersSpoken).toEqual([[VOICE_FILLERS[0] as string]]);

    turn(h.send).onDelta("The real reply. ");

    // The reply's own path is untouched by the filler.
    expect(h.speech.fillersSpoken).toHaveLength(1);
    expect(h.speech.spoken).toEqual([[VOICE_FILLERS[0] as string], ["The real reply."]]);
  });

  test("a filler is cancelled by the first token, even before a segment exists", async () => {
    const h = harness();
    const handlers = await thinking(h);

    handlers.onDelta("A long opening clause with no ending yet");
    expect(h.loop.state()).toBe("thinking");

    h.clock.advance(10_000);

    expect(h.speech.spoken).toEqual([]);
    expect(h.loop.state()).toBe("thinking");
  });

  test("a filler is cancelled when a transcript word arrives", async () => {
    const h = harness();
    await thinking(h);

    // The microphone is still open, so a word can arrive while the reply is
    // awaited. It ends the wait, including a filler that has not spoken yet.
    h.dictation.emit({ committed: "hello", tentative: "", phase: "listening" });

    h.clock.advance(10_000);

    expect(h.speech.spoken).toEqual([]);
  });

  test("a filler that already started is stopped by the reply's first segment", async () => {
    const h = harness();
    await thinking(h);
    h.clock.advance(800);
    expect(h.speech.spoken).toEqual([[VOICE_FILLERS[0] as string]]);

    turn(h.send).onDelta("Real reply. ");

    expect(h.speech.stops).toHaveLength(1);
    expect(h.speech.spoken).toEqual([[VOICE_FILLERS[0] as string], ["Real reply."]]);
  });

  test("a filler that settled on its own is not replayed or re-silenced", async () => {
    const h = harness();
    await thinking(h);
    h.clock.advance(800);
    expect(h.speech.spoken).toHaveLength(1);
    // The filler ends on its own, as a completed utterance does. Its run is
    // retired when the promise settles, one microtask later.
    h.speech.finish();
    await tick();
    expect(h.speech.speech.isSpeaking()).toBe(false);

    turn(h.send).onDelta("The real reply is still going and has no ending");

    // No sentence has ended yet, so the reply says nothing and there is nothing
    // to stop; the stale filler settle wrote nothing over the new turn.
    expect(h.speech.speech.isSpeaking()).toBe(false);
    expect(h.speech.stops).toHaveLength(0);

    turn(h.send).onDelta(" And it ends. ");
    expect(h.speech.spoken).toEqual([
      [VOICE_FILLERS[0] as string],
      ["The real reply is still going and has no ending And it ends."]
    ]);
  });

  test("the first token keeps a playing filler until the reply's audio starts", async () => {
    const h = harness();
    const handlers = await thinking(h);
    h.clock.advance(800);
    expect(h.speech.spoken).toHaveLength(1);
    expect(h.speech.speech.isSpeaking()).toBe(true);

    handlers.onDelta("A long opening clause with no ending yet");

    // No reply audio has started, so the filler keeps covering the wait.
    expect(h.speech.stops).toHaveLength(0);
    expect(h.speech.speech.isSpeaking()).toBe(true);
    expect(h.loop.state()).toBe("thinking");
  });

  test("a thinking filler stays audible through the TTS header wait and stops at the first frame", async () => {
    const h = harness({ startSignal: true });
    const handlers = await thinking(h);
    h.clock.advance(800);
    expect(h.speech.fillersSpoken).toEqual([[VOICE_FILLERS[0] as string]]);
    expect(h.speech.speech.isSpeaking()).toBe(true);

    // The reply's first sentence is queued and its cloud job is opening, but
    // the device has not consumed a reply frame yet: keep thinking and keep the
    // filler audible until the reply's own first frame is reported.
    handlers.onDelta("Here is the answer. ");
    await tick();
    expect(h.speech.spoken).toEqual([[VOICE_FILLERS[0] as string], ["Here is the answer."]]);
    expect(h.loop.state()).toBe("thinking");
    expect(h.speech.stops).toHaveLength(0);
    expect(h.speech.startWatchers()).toBe(1);

    // The reply's first frame is the instant both change: the filler is
    // stopped and state becomes speaking.
    h.speech.emitStart();
    expect(h.speech.stops).toHaveLength(1);
    expect(h.loop.state()).toBe("speaking");
    expect(h.speech.startWatchers()).toBe(0);

    // A second delta/segment never resurrects the filler.
    handlers.onDelta("And a second sentence. ");
    h.speech.finish();
    await tick();
    expect(h.speech.fillersSpoken).toHaveLength(1);
  });

  test("a streaming reply keeps the filler through the header wait and stops it at first frame", async () => {
    const h = harness({ streaming: true, startSignal: true });
    const handlers = await thinking(h);
    h.clock.advance(800);
    expect(h.speech.fillersSpoken).toHaveLength(1);

    handlers.onDelta("First sentence. ");
    await tick();
    expect(h.loop.state()).toBe("thinking");
    expect(h.speech.stops).toHaveLength(0);
    expect(h.speech.streams[0]?.pushed).toEqual([["First sentence."]]);

    h.speech.emitStart();
    expect(h.speech.stops).toHaveLength(1);
    expect(h.loop.state()).toBe("speaking");
    // Stopping the filler did not cut the open reply stream.
    expect(h.speech.streams[0]?.stopped).toBe(false);

    handlers.onDone();
    h.speech.settleStream(false);
    await tick();
    expect(h.loop.state()).toBe("listening");
  });

  test("stop during the header wait cuts both the filler and the opening reply", async () => {
    const h = harness({ startSignal: true });
    const handlers = await thinking(h);
    h.clock.advance(800);
    handlers.onDelta("One sentence. ");
    await tick();
    expect(h.loop.state()).toBe("thinking");
    expect(h.speech.stops).toHaveLength(0);

    await h.loop.stop();
    expect(h.loop.state()).toBe("off");
    expect(h.speech.stops.length).toBeGreaterThanOrEqual(1);
    expect(h.speech.speech.isSpeaking()).toBe(false);
    expect(h.speech.startWatchers()).toBe(0);
    // Late start or delta after stop cannot talk or flip the state.
    h.speech.emitStart();
    expect(h.loop.state()).toBe("off");
    handlers.onDelta("Late text. ");
    h.clock.advance(10_000);
    expect(h.speech.fillersSpoken).toHaveLength(1);
  });

  test("an empty reply stops the playing filler cleanly when the turn ends", async () => {
    const h = harness({ startSignal: true });
    const handlers = await thinking(h);
    h.clock.advance(800);
    expect(h.speech.speech.isSpeaking()).toBe(true);

    handlers.onDone();
    await tick();
    expect(h.speech.stops.length).toBeGreaterThanOrEqual(1);
    expect(h.speech.speech.isSpeaking()).toBe(false);
    await tick();
    expect(h.loop.state()).toBe("listening");
    h.clock.advance(10_000);
    expect(h.speech.fillersSpoken).toHaveLength(1);
  });

  test("a failed turn stops the playing filler and cancels its timers", async () => {
    const h = harness({ startSignal: true });
    const handlers = await thinking(h);
    h.clock.advance(800);
    expect(h.speech.speech.isSpeaking()).toBe(true);

    handlers.onError(new Error("stream failed"));
    await tick();
    expect(h.errors).toHaveLength(1);
    expect(h.speech.speech.isSpeaking()).toBe(false);
    expect(h.clock.timers()).toBe(0);
    h.clock.advance(10_000);
    expect(h.speech.fillersSpoken).toHaveLength(1);
  });

  test("fillers never reach the send call", async () => {
    const h = harness();
    const handlers = await thinking(h);
    h.clock.advance(800);
    expect(h.speech.spoken).toHaveLength(1);

    handlers.onDelta("An answer. ");
    handlers.onDone();
    h.speech.finish();
    await tick();

    expect(h.send.calls.map((call) => call.text)).toEqual(["Tell me"]);
  });

  test("a listener that stops the loop keeps the microphone shut", async () => {
    const h = harness();
    const leave = h.loop.subscribe((state) => {
      if (state === "listening") void h.loop.stop();
    });

    await h.loop.start();
    leave();
    await tick();

    expect(h.loop.state()).toBe("off");
    expect(h.dictation.calls).toEqual(["cancel"]);
  });

  test("one streaming job carries the whole reply", async () => {
    const h = harness({ streaming: true, interruptible: true });
    const handlers = await thinking(h);

    handlers.onDelta("First sentence. ");
    await tick();

    // One job, opened with the segment already in hand.
    expect(h.speech.streams).toHaveLength(1);
    const stream = h.speech.streams[0];
    if (stream === undefined) throw new Error("the reply opened no stream");
    expect(stream.pushed).toEqual([["First sentence."]]);

    handlers.onDelta("Second sentence. ");
    await tick();
    expect(stream.pushed).toEqual([["First sentence."], ["Second sentence."]]);
    // No segment went through the per-sentence path: the job carried them all.
    expect(h.speech.spoken).toHaveLength(0);
    expect(h.speech.interruptibleSpoken).toHaveLength(0);

    handlers.onDone();
    await tick();
    expect(stream.closed).toBe(true);
    expect(h.loop.state()).toBe("speaking");

    h.speech.settleStream(false);
    await tick();
    expect(h.loop.state()).toBe("listening");
  });

  test("a segment that settles while the job opens is not lost", async () => {
    const h = harness({ streaming: true });
    const handlers = await thinking(h);
    const port = h.speech.speech as unknown as {
      openReply: (first: readonly string[]) => Promise<unknown>;
    };
    const open = port.openReply.bind(port);
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let snapshotted: readonly string[] = [];
    port.openReply = async (first) => {
      // A transport that follows the port contract literally: the segments in
      // hand at call time, not a mutable array the caller may grow.
      snapshotted = [...first];
      await gate;
      return open(snapshotted);
    };

    handlers.onDelta("First sentence. ");
    await tick();
    handlers.onDelta("Second sentence. ");
    await tick();
    release();
    await tick();
    await tick();

    const stream = h.speech.streams[0];
    if (stream === undefined) throw new Error("the reply opened no stream");
    expect(snapshotted).toEqual(["First sentence."]);
    expect(stream.pushed).toEqual([["First sentence."], ["Second sentence."]]);

    handlers.onDone();
    h.speech.settleStream(false);
    await tick();
  });

  test("a retired turn's failed open does not seed the next reply", async () => {
    const h = harness({ streaming: true });
    const handlers = await thinking(h);
    const port = h.speech.speech as unknown as {
      openReply: (first: readonly string[]) => Promise<unknown>;
    };
    const open = port.openReply.bind(port);
    let rejectOpen: (error: unknown) => void = () => {};
    const gate = new Promise<never>((_, reject) => {
      rejectOpen = reject;
    });
    port.openReply = async (first) => {
      // The segments are snapshotted as the port contract reads them, and the
      // open is held so a retirement can land while it is pending.
      const seed = [...first];
      await gate;
      return open(seed);
    };

    handlers.onDelta("First sentence. ");
    await tick();

    // A second final retires the turn while its open is still pending, and
    // every retirement path clears the queue before this rejection lands.
    h.dictation.emit(FINAL("Second question"));
    await tick();

    port.openReply = open;
    rejectOpen(new Error("open failed"));
    await tick();
    await tick();

    const second = turn(h.send, 1);
    second.onDelta("Second answer. ");
    await tick();
    second.onDelta("Third answer. ");
    await tick();

    const stream = h.speech.streams[0];
    if (stream === undefined) throw new Error("the reply opened no stream");
    // The retired reply's words are dropped, not spoken again as the prefix of
    // the next one.
    expect(stream.pushed).toEqual([["Second answer."], ["Third answer."]]);
    expect(h.speech.streams).toHaveLength(1);

    second.onDone();
    h.speech.settleStream(false);
    await tick();
  });

  test("the port's own stop settles an open stream", async () => {
    const h = harness({ streaming: true });
    const handlers = await thinking(h);
    handlers.onDelta("One. ");
    await tick();
    const stream = h.speech.streams[0];
    if (stream === undefined) throw new Error("the reply opened no stream");

    // The loop is not the only caller of the port: its stop must settle the
    // stream by itself, exactly as it settles a batch reply.
    h.speech.speech.stop();
    expect(stream.stopped).toBe(true);
    expect(stream.settled).toBe(true);
    expect(h.speech.speech.isSpeaking()).toBe(false);

    await h.loop.stop();
  });

  test("a reply that never reached the device is reported, not passed off as heard", async () => {
    // The reply is on the sheet and its job closed, but no segment ever
    // started: the whole turn produced no sound. A loop that settles here and
    // draws `Listening` tells the reader it spoke when nobody heard it. This is
    // the phone shell, the one that asks for the report.
    const h = harness({ streaming: true, silent: true, reportSilent: true });
    const handlers = await thinking(h);

    handlers.onDelta("The answer you did not hear. ");
    await tick();
    handlers.onDone();
    h.speech.settleStream(false);
    await tick();

    expect(h.errors).toHaveLength(1);
    expect(h.errors[0]).toBeInstanceOf(VoiceLoopSilentReply);
    // The mode is off, not quietly listening over a line nobody heard.
    expect(h.loop.state()).toBe("off");
  });

  test("a reply that lost its output device is reported as device loss, not silence", async () => {
    // The shell rejected the stream's close with "no-output-device: ..." when
    // the audio route went away. Whether a segment was heard or not, this is a
    // device loss and must be reported as that, not swallowed or misnamed.
    const h = harness({
      streaming: true,
      reportSilent: true,
      closeError: "no-output-device: Disconnected"
    });
    const handlers = await thinking(h);

    handlers.onDelta("The answer that lost its output. ");
    await tick();
    handlers.onDone();
    await tick();
    await tick();

    expect(h.errors).toHaveLength(1);
    expect(h.errors[0]).toBeInstanceOf(VoiceLoopDeviceLost);
    expect(h.loop.state()).toBe("off");
  });

  test("a batch reply that lost its output device is reported as device loss, not swallowed", async () => {
    // A shell without the streaming reply path rejects `speak` with the same
    // "no-output-device: ..." reason. The generic catch settles a failed batch
    // silently, but a lost output route is reported so the reader hears why the
    // mode ended.
    const h = harness({ speakError: "no-output-device: Disconnected" });
    const handlers = await thinking(h);

    handlers.onDelta("The answer that lost its output. ");
    await tick();
    await tick();

    expect(h.errors).toHaveLength(1);
    expect(h.errors[0]).toBeInstanceOf(VoiceLoopDeviceLost);
    expect(h.loop.state()).toBe("off");
  });

  test("a reply that played is not reported as silent", async () => {
    // The same turn with the device reached: nothing is reported, and the mode
    // keeps listening for the next question.
    const h = harness({ streaming: true, reportSilent: true });
    const handlers = await thinking(h);

    handlers.onDelta("The answer you did hear. ");
    await tick();
    handlers.onDone();
    h.speech.settleStream(false);
    await tick();

    expect(h.errors).toEqual([]);
    expect(h.loop.state()).toBe("listening");
  });

  test("a silent reply is not a failure on a shell that does not report one", async () => {
    // Desktop streams can answer `heard()` too, but the desktop surface has
    // never ended a mode over a reply it could not play. Only the shell that
    // asks for the report gets it; the others settle on the close, as before.
    const h = harness({ streaming: true, silent: true });
    const handlers = await thinking(h);

    handlers.onDelta("The answer you did not hear. ");
    await tick();
    handlers.onDone();
    h.speech.settleStream(false);
    await tick();

    expect(h.errors).toEqual([]);
    expect(h.loop.state()).toBe("listening");
  });

  test("a push failure after the reply was heard is not reported as silence", async () => {
    // The close rejects because the last push failed, but the first sentences
    // did play. The turn was mostly heard: ending the mode with "couldn't play
    // it aloud" would be false, and the reader would lose a mode that worked.
    const h = harness({ streaming: true, reportSilent: true, closeThrows: true });
    const handlers = await thinking(h);

    handlers.onDelta("The answer you did hear. ");
    await tick();
    handlers.onDone();
    await tick();

    expect(h.errors).toEqual([]);
    expect(h.loop.state()).toBe("listening");
  });

  test("a reply with no speakable text never reaches the silent guard", async () => {
    // A code-only answer opens no stream, so there is no playback to miss. The
    // guard must not turn an empty reply into "couldn't play it aloud".
    const h = harness({ streaming: true, silent: true, reportSilent: true });
    const handlers = await thinking(h);

    handlers.onDelta("```ts\nconst answer = 1;\n```\n");
    await tick();
    handlers.onDone();
    await tick();

    expect(h.speech.streams).toHaveLength(0);
    expect(h.errors).toEqual([]);
  });

  test("a non-streaming reply is taken on its close, as it always was", async () => {
    // A platform voice has no job to keep open and no playback evidence to
    // offer, so a reply it might not have played still settles on the close.
    // This is the edge of the guarantee, pinned rather than implied.
    const h = harness({ silent: true, reportSilent: true });
    const handlers = await thinking(h);

    handlers.onDelta("A reply with no stream. ");
    await tick();
    handlers.onDone();
    h.speech.finish();
    await tick();

    expect(h.speech.spoken).toHaveLength(1);
    expect(h.errors).toEqual([]);
    expect(h.loop.state()).toBe("listening");
  });

  test("starting the mode warms the voice before the first reply", async () => {
    // The engine is seconds of silence on a phone when it is cold, and that
    // silence lands between the reply's words and its first sound. The mode
    // pays for it at start, where nobody is waiting on an answer.
    const h = harness({ streaming: true });
    await h.loop.start();
    expect(h.speech.warmups).toHaveLength(1);
    await h.loop.stop();
  });

  test("the voice is not warmed until the microphone is open", async () => {
    // Warming before the capture opened read a fresh set of weights into
    // memory while the recogniser was loading its own and the first decode
    // ran; that overlap is the first-turn stall this mode exists to avoid.
    // The warm waits for `dictation.start()` to resolve, so the ordering is
    // asserted while the start is still held, not after the mode is up.
    const h = harness({ streaming: true });
    h.dictation.holdStart();
    const starting = h.loop.start();
    await tick();
    expect(h.speech.warmups).toHaveLength(0);
    expect(h.dictation.captureOpen()).toBe(false);

    h.dictation.releaseStart();
    await starting;
    expect(h.speech.warmups).toHaveLength(1);
    expect(h.dictation.captureOpen()).toBe(true);
    await h.loop.stop();
  });

  test("a barge settles the open stream and drops what was queued", async () => {
    const h = harness({ streaming: true, interruptible: true });
    const handlers = await thinking(h);

    handlers.onDelta("First sentence. ");
    await tick();
    const stream = h.speech.streams[0];
    if (stream === undefined) throw new Error("the reply opened no stream");

    await h.loop.interrupt();
    await tick();

    expect(stream.stopped).toBe(true);
    expect(h.loop.state()).toBe("listening");

    // The interrupted turn's handlers are retired: a late segment is not
    // pushed into the job that was already silenced.
    handlers.onDelta("Too late. ");
    await tick();
    expect(stream.pushed).toEqual([["First sentence."]]);
    expect(h.speech.streams).toHaveLength(1);
  });

  test("a reply whose stream cannot open keeps the per-segment path", async () => {
    const h = harness();
    const port = h.speech.speech as unknown as {
      openReply?: () => Promise<never>;
    };
    port.openReply = async () => {
      throw new Error("unsupported");
    };

    const handlers = await thinking(h);
    handlers.onDelta("One. ");
    await tick();
    await tick();

    // The failed open is not a lost reply: the settled segment is spoken as a
    // batch, exactly as a shell with no stream at all does.
    expect(h.speech.spoken).toEqual([["One."]]);

    await h.loop.stop();
  });

  test("a listener that stops the loop as a reply ends keeps the microphone shut", async () => {
    const h = harness();
    await h.loop.start();
    h.dictation.emit(FINAL("hello"));
    await tick();

    let stopped = false;
    const leave = h.loop.subscribe((state) => {
      if (state !== "listening" || stopped) return;
      stopped = true;
      void h.loop.stop();
    });
    turn(h.send).onDelta("An answer. ");
    turn(h.send).onDone();
    h.speech.finish();
    await tick();
    leave();

    expect(h.loop.state()).toBe("off");
    expect(h.dictation.calls.filter((call) => call === "start")).toHaveLength(1);
  });

  describe("remembering where a reply stopped", () => {
    /** Starts a streaming reply with three segments and opens its job. */
    async function threeSegmentReply(h: ReturnType<typeof harness>) {
      const handlers = await thinking(h);
      handlers.onDelta("One. ");
      await tick();
      handlers.onDelta("Two. ");
      await tick();
      handlers.onDelta("Three. ");
      await tick();
      return handlers;
    }

    test("a cut at segment k records the heard prefix and exact remainder", async () => {
      const h = harness({ streaming: true, segmentSignal: true });
      const handlers = await threeSegmentReply(h);
      h.speech.emitSegment(0);
      h.speech.emitSegment(1);
      handlers.onDone();
      await tick();
      await h.loop.interrupt();
      await tick();

      const checkpoint = h.checkpoints.get("chat-1");
      expect(checkpoint).not.toBeNull();
      expect(checkpoint?.conversationId).toBe("chat-1");
      expect(checkpoint?.heardCount).toBe(2);
      expect(checkpoint?.heardText).toBe("One. Two.");
      expect(checkpoint?.replyText).toBe("One. Two. Three.");
      expect(checkpoint?.remainder).toBe("Three.");
      expect(checkpoint?.remainderSegments).toEqual(["Three."]);
      expect(checkpoint?.streaming).toBe(false);
    });

    test("a fully played streaming reply records no checkpoint", async () => {
      const h = harness({ streaming: true, segmentSignal: true });
      const handlers = await threeSegmentReply(h);
      h.speech.emitSegment(0);
      h.speech.emitSegment(1);
      h.speech.emitSegment(2);
      handlers.onDone();
      await tick();
      h.speech.settleStream(false);
      await tick();

      expect(h.loop.state()).toBe("listening");
      expect(h.checkpoints.get("chat-1")).toBeNull();
    });

    test("a fully played batch reply records no checkpoint", async () => {
      const h = harness();
      const handlers = await thinking(h);
      handlers.onDelta("Only sentence. ");
      await tick();
      expect(h.speech.spoken).toEqual([["Only sentence."]]);
      h.speech.finish();
      await tick();
      handlers.onDone();
      await tick();

      expect(h.loop.state()).toBe("listening");
      expect(h.checkpoints.get("chat-1")).toBeNull();
    });

    test("a batch shell approximates heard as completed batches only", async () => {
      const h = harness();
      const handlers = await thinking(h);
      handlers.onDelta("First. ");
      await tick();
      handlers.onDelta("Second. ");
      await tick();
      handlers.onDone();
      await tick();
      // The first batch finished; the second is still playing when cut.
      h.speech.finish();
      await tick();
      expect(h.speech.spoken).toEqual([["First."], ["Second."]]);

      await h.loop.interrupt();
      await tick();

      const checkpoint = h.checkpoints.get("chat-1");
      expect(checkpoint?.heardText).toBe("First.");
      expect(checkpoint?.remainder).toBe("Second.");
      expect(checkpoint?.remainderSegments).toEqual(["Second."]);
    });

    test("bare continuation variants speak the exact remainder without a model turn", async () => {
      const variants = [
        "continue",
        "Continue!",
        " go on. ",
        "Keep going",
        "carry on, please",
        "Can you resume?",
        "okay continue thanks"
      ];
      for (const variant of variants) {
        expect(isContinuationRequest(variant)).toBe(true);
        const h = harness({ streaming: true, segmentSignal: true });
        const handlers = await threeSegmentReply(h);
        h.speech.emitSegment(0);
        handlers.onDone();
        await tick();
        await h.loop.interrupt();
        await tick();
        expect(h.checkpoints.get("chat-1")?.remainderSegments).toEqual(["Two.", "Three."]);
        const sentBefore = h.send.calls.length;
        const heardBefore = h.heard.length;
        const deltasBefore = h.deltas.length;
        const streamsBefore = h.speech.streams.length;

        h.dictation.emit(FINAL(variant));
        await tick();
        await tick();

        expect(h.send.calls).toHaveLength(sentBefore);
        expect(h.heard).toHaveLength(heardBefore);
        expect(h.deltas).toHaveLength(deltasBefore);
        expect(h.checkpoints.get("chat-1")).toBeNull();
        expect(h.speech.streams).toHaveLength(streamsBefore + 1);
        expect(h.speech.streams[streamsBefore]?.pushed).toEqual([["Two.", "Three."]]);
      }
    });

    test("resumed speech can be cut again and updates the checkpoint", async () => {
      const h = harness({ streaming: true, segmentSignal: true });
      const handlers = await threeSegmentReply(h);
      h.speech.emitSegment(0);
      handlers.onDone();
      await tick();
      await h.loop.interrupt();
      await tick();

      h.dictation.emit(FINAL("continue"));
      await tick();
      await tick();
      expect(h.speech.streams).toHaveLength(2);
      // The resumed reply is playing segment 0 ("Two.") when cut again.
      h.speech.emitSegment(0);
      await h.loop.interrupt();
      await tick();

      const checkpoint = h.checkpoints.get("chat-1");
      expect(checkpoint?.replyText).toBe("Two. Three.");
      expect(checkpoint?.heardText).toBe("Two.");
      expect(checkpoint?.remainder).toBe("Three.");
      expect(checkpoint?.remainderSegments).toEqual(["Three."]);
    });

    test("continue during playback is a talk-over and resumes from the cut point", async () => {
      const h = harness({ streaming: true, segmentSignal: true });
      const handlers = await threeSegmentReply(h);
      h.speech.emitSegment(0);
      handlers.onDone();
      await tick();
      // The reply is fully generated and still playing when "continue" arrives.
      expect(h.loop.state()).toBe("speaking");

      h.dictation.emit(FINAL("continue"));
      await tick();
      await tick();

      expect(h.send.calls).toHaveLength(1);
      expect(h.checkpoints.get("chat-1")).toBeNull();
      expect(h.speech.streams).toHaveLength(2);
      expect(h.speech.streams[1]?.pushed).toEqual([["Two.", "Three."]]);
    });

    test("closing the mode mid-reply records the checkpoint", async () => {
      const h = harness({ streaming: true, segmentSignal: true });
      const handlers = await threeSegmentReply(h);
      h.speech.emitSegment(0);
      handlers.onDone();
      await tick();
      expect(h.loop.state()).toBe("speaking");

      await h.loop.stop();
      await tick();

      expect(h.loop.state()).toBe("off");
      const checkpoint = h.checkpoints.get("chat-1");
      expect(checkpoint?.heardText).toBe("One.");
      expect(checkpoint?.remainder).toBe("Two. Three.");
      expect(checkpoint?.remainderSegments).toEqual(["Two.", "Three."]);
    });

    test("a playback failure after the first segment records what was heard and left", async () => {
      const h = harness({ streaming: true, segmentSignal: true, closeThrows: true });
      const handlers = await threeSegmentReply(h);
      h.speech.emitSegment(0);
      handlers.onDone();
      await tick();
      await tick();
      await tick();

      const checkpoint = h.checkpoints.get("chat-1");
      expect(checkpoint?.heardText).toBe("One.");
      expect(checkpoint?.remainder).toBe("Two. Three.");
      expect(h.loop.state()).toBe("listening");
    });

    test("a second continue after the resumed reply finished is an ordinary turn", async () => {
      const h = harness({ streaming: true, segmentSignal: true });
      const handlers = await threeSegmentReply(h);
      h.speech.emitSegment(0);
      handlers.onDone();
      await tick();
      await h.loop.interrupt();
      await tick();

      h.dictation.emit(FINAL("continue"));
      await tick();
      await tick();
      expect(h.speech.streams).toHaveLength(2);
      expect(h.checkpoints.get("chat-1")).toBeNull();

      // Play out the resumed reply fully: no checkpoint remains.
      h.speech.emitSegment(0);
      h.speech.emitSegment(1);
      h.speech.settleStream(false);
      await tick();
      expect(h.loop.state()).toBe("listening");

      h.dictation.emit(FINAL("continue"));
      await tick();
      await tick();
      expect(h.send.calls.map((call) => call.text)).toEqual(["Tell me", "continue"]);
      expect(h.speech.streams).toHaveLength(2);
    });

    test("continue after a complete reply is sent normally", async () => {
      const h = harness();
      const handlers = await thinking(h);
      handlers.onDelta("Done. ");
      await tick();
      h.speech.finish();
      await tick();
      handlers.onDone();
      await tick();
      expect(h.loop.state()).toBe("listening");

      h.dictation.emit(FINAL("continue"));
      await tick();
      await tick();

      expect(h.send.calls.map((call) => call.text)).toEqual(["Tell me", "continue"]);
      expect(h.send.calls[1]?.context).toBeUndefined();
    });

    test("a non-continue follow-up gets the cut context once and clears it", async () => {
      const h = harness({ streaming: true, segmentSignal: true });
      const handlers = await threeSegmentReply(h);
      h.speech.emitSegment(0);
      handlers.onDone();
      await tick();
      await h.loop.interrupt();
      await tick();

      h.dictation.emit(FINAL("What did you mean?"));
      await tick();
      await tick();

      expect(h.send.calls).toHaveLength(2);
      const cut = h.send.calls[1]?.context?.cutShort;
      expect(cut?.heardText).toBe("One.");
      expect(cut?.remainder).toBe("Two. Three.");
      expect(h.checkpoints.get("chat-1")).toBeNull();
      const note = continuationCutNote(cut!);
      expect(note).toContain("cut off");
      expect(note).toContain("One.");
      expect(note).toContain("Two. Three.");
      // The note is request-only context, never a transcript message.
      expect(h.speech.streams).toHaveLength(1);

      h.dictation.emit(FINAL("One more question"));
      await tick();
      await tick();
      expect(h.send.calls).toHaveLength(3);
      expect(h.send.calls[2]?.context).toBeUndefined();
    });

    test("switching conversations does not continue the wrong chat", async () => {
      let conversation = "chat-a";
      const h = harness({
        streaming: true,
        segmentSignal: true,
        conversationId: () => conversation
      });
      const handlers = await threeSegmentReply(h);
      h.speech.emitSegment(0);
      handlers.onDone();
      await tick();
      await h.loop.interrupt();
      await tick();
      expect(h.checkpoints.get("chat-a")?.remainder).toBe("Two. Three.");

      conversation = "chat-b";
      h.dictation.emit(FINAL("continue"));
      await tick();
      await tick();

      // chat-b has no checkpoint: its "continue" is an ordinary model turn.
      expect(h.send.calls.map((call) => call.text)).toEqual(["Tell me", "continue"]);
      expect(h.speech.streams).toHaveLength(1);
      expect(h.checkpoints.get("chat-a")?.remainder).toBe("Two. Three.");
    });

    test("starting a new reply supersedes the old checkpoint", async () => {
      const h = harness({ streaming: true, segmentSignal: true });
      const handlers = await threeSegmentReply(h);
      h.speech.emitSegment(0);
      handlers.onDone();
      await tick();
      await h.loop.interrupt();
      await tick();

      h.dictation.emit(FINAL("Different question"));
      await tick();
      await tick();
      expect(h.send.calls[1]?.context?.cutShort?.remainder).toBe("Two. Three.");
      expect(h.checkpoints.get("chat-1")).toBeNull();

      const next = turn(h.send, 1);
      next.onDelta("New answer. ");
      await tick();
      next.onDone();
      await tick();
      h.speech.settleStream(false);
      await tick();
      expect(h.loop.state()).toBe("listening");

      h.dictation.emit(FINAL("continue"));
      await tick();
      await tick();
      expect(h.send.calls.map((call) => call.text)).toEqual([
        "Tell me",
        "Different question",
        "continue"
      ]);
    });

    test("a cut while the model is still streaming records the heard prefix only", async () => {
      const h = harness({ streaming: true, segmentSignal: true });
      await threeSegmentReply(h);
      h.speech.emitSegment(0);
      await h.loop.interrupt();
      await tick();

      const checkpoint = h.checkpoints.get("chat-1");
      expect(checkpoint?.streaming).toBe(true);
      expect(checkpoint?.heardText).toBe("One.");
      expect(checkpoint?.replyText).toBe("One. Two. Three.");
      expect(checkpoint?.remainder).toBeNull();
      expect(checkpoint?.remainderSegments).toBeUndefined();

      h.dictation.emit(FINAL("continue"));
      await tick();
      await tick();
      // The tail is unknown, so the model is asked to continue from the prefix.
      expect(h.send.calls).toHaveLength(2);
      expect(h.send.calls[1]?.text).toBe("continue");
      const cut = h.send.calls[1]?.context?.cutShort;
      expect(cut?.streaming).toBe(true);
      expect(h.checkpoints.get("chat-1")).toBeNull();
      if (cut === undefined) throw new Error("no cut context on the continuation");
      const note = continuationCutNote(cut);
      expect(note).toContain("still being generated");
      expect(note).toContain("One.");
    });

    test("request context carries the cut note ephemerally before the last user turn", () => {
      const context = [
        { role: "system" as const, content: "system" },
        { role: "user" as const, content: "first" },
        { role: "assistant" as const, content: "partial reply" },
        { role: "user" as const, content: "next" }
      ];
      const noted = withCutNote(context, "cut note");
      expect(noted).toEqual([
        context[0],
        context[1],
        context[2],
        { role: "system", content: "cut note" },
        context[3]
      ]);
      // The original context (what the transcript stores) is untouched.
      expect(context).toHaveLength(4);
    });
  });

  describe("spoken word progress", () => {
    test("a batch reply emits its first word and advances on the estimated clock", async () => {
      const h = harness({ interruptible: true });
      const handlers = await thinking(h);
      handlers.onDelta("One two. ");
      await tick();

      expect(h.speech.interruptibleSpoken).toEqual([["One two."]]);
      expect(h.spokenWords).toEqual([0]);
      for (let step = 0; step < 8; step += 1) h.clock.advance(80);
      expect(h.spokenWords).toContain(1);

      await h.loop.interrupt();
      await tick();
      expect(h.spokenEnds()).toBeGreaterThan(0);
      expect(h.clock.timers()).toBe(0);
    });

    test("a streaming reply estimates from the first segment and restarts at reported segments", async () => {
      const h = harness({ streaming: true, segmentSignal: true });
      const handlers = await thinking(h);
      handlers.onDelta("First words. ");
      await tick();
      expect(h.speech.spoken).toEqual([]);
      expect(h.spokenWords).toEqual([0]);

      handlers.onDelta("Second words. ");
      await tick();
      h.speech.emitSegment(1);
      expect(h.spokenWords.at(-1)).toBe(2);
      for (let step = 0; step < 8; step += 1) h.clock.advance(80);
      expect(h.spokenWords.at(-1)).toBe(3);

      handlers.onDone();
      await tick();
      h.speech.settleStream(false);
      await tick();
      expect(h.clock.timers()).toBe(0);
      expect(h.spokenEnds()).toBeGreaterThan(0);
    });

    test("continuation starts the highlight at the first remaining heard word", async () => {
      const h = harness({ streaming: true, segmentSignal: true });
      const handlers = await thinking(h);
      handlers.onDelta("One two. ");
      await tick();
      handlers.onDelta("Three four. ");
      await tick();
      handlers.onDelta("Five six. ");
      await tick();
      h.speech.emitSegment(0);
      h.speech.emitSegment(1);
      handlers.onDone();
      await tick();
      await h.loop.interrupt();
      await tick();

      expect(h.checkpoints.get("chat-1")?.heardText).toBe("One two. Three four.");
      h.dictation.emit(FINAL("continue"));
      await tick();
      await tick();
      expect(h.speech.streams).toHaveLength(2);
      expect(h.spokenWords.at(-1)).toBe(4);
    });

    test("a batch reply shows no highlight until the shell reports playback start", async () => {
      const h = harness({ interruptible: true, startSignal: true });
      const handlers = await thinking(h);
      handlers.onDelta("One two. ");
      await tick();

      expect(h.speech.interruptibleSpoken).toEqual([["One two."]]);
      expect(h.spokenWords).toEqual([]);
      expect(h.clock.timers()).toBe(0);

      h.speech.emitStart();
      expect(h.spokenWords).toEqual([0]);
    });

    test("a streaming reply shows no highlight until the shell reports playback start", async () => {
      const h = harness({ streaming: true, startSignal: true, segmentSignal: true });
      const handlers = await thinking(h);
      handlers.onDelta("First words. ");
      await tick();

      expect(h.speech.spoken).toEqual([]);
      expect(h.spokenWords).toEqual([]);
      expect(h.clock.timers()).toBe(0);

      h.speech.emitStart();
      expect(h.spokenWords).toEqual([0]);
    });

    test("a second continuation keeps the cumulative word offset after another cut", async () => {
      const h = harness({ streaming: true, segmentSignal: true });
      const handlers = await thinking(h);
      handlers.onDelta("One two. ");
      await tick();
      handlers.onDelta("Three four. ");
      await tick();
      handlers.onDelta("Five six. ");
      await tick();
      handlers.onDelta("Seven eight. ");
      await tick();
      handlers.onDone();
      await tick();
      h.speech.emitSegment(0);
      h.speech.emitSegment(1);
      await h.loop.interrupt();
      await tick();

      h.dictation.emit(FINAL("continue"));
      await tick();
      await tick();
      expect(h.speech.streams).toHaveLength(2);
      expect(h.spokenWords.at(-1)).toBe(4);

      h.speech.emitSegment(0);
      await h.loop.interrupt();
      await tick();

      h.dictation.emit(FINAL("continue"));
      await tick();
      await tick();
      expect(h.speech.streams).toHaveLength(3);
      expect(h.spokenWords.at(-1)).toBe(6);
    });

    test("a shell barge-in on an interruptible batch clears the highlight", async () => {
      const h = harness({ interruptible: true });
      const handlers = await thinking(h);
      handlers.onDelta("One two. ");
      await tick();
      expect(h.spokenWords).toEqual([0]);
      expect(h.clock.timers()).toBeGreaterThan(0);

      h.speech.bargeIn();
      await tick();
      const count = h.spokenWords.length;
      expect(h.spokenEnds()).toBeGreaterThan(0);
      expect(h.clock.timers()).toBe(0);
      h.clock.advance(5000);
      expect(h.spokenWords).toHaveLength(count);
    });

    test("a shell barge-in on a streaming reply clears the highlight", async () => {
      const h = harness({ streaming: true, interruptible: true, segmentSignal: true });
      const handlers = await thinking(h);
      handlers.onDelta("First words. ");
      await tick();
      handlers.onDelta("Second words. ");
      await tick();
      handlers.onDone();
      await tick();
      expect(h.spokenWords).toEqual([0]);
      expect(h.clock.timers()).toBeGreaterThan(0);

      h.speech.settleStream(true);
      await tick();
      const count = h.spokenWords.length;
      expect(h.spokenEnds()).toBeGreaterThan(0);
      expect(h.clock.timers()).toBe(0);
      h.clock.advance(5000);
      expect(h.spokenWords).toHaveLength(count);
    });

    test("stop clears the highlight and no timer fires afterwards", async () => {
      const h = harness();
      const handlers = await thinking(h);
      handlers.onDelta("One two. ");
      await tick();
      expect(h.spokenWords).toEqual([0]);
      await h.loop.stop();
      await tick();
      const count = h.spokenWords.length;
      const ends = h.spokenEnds();
      h.clock.advance(5000);
      expect(h.spokenWords).toHaveLength(count);
      expect(h.spokenEnds()).toBeGreaterThanOrEqual(ends);
      expect(h.clock.timers()).toBe(0);
    });
  });

  describe("idle check-in", () => {
    test("asks once after a long silence, speaks the reply, and never sends a chat turn", async () => {
      let calls = 0;
      const h = harness({
        checkIn: async () => {
          calls += 1;
          return "Still there? Need anything?";
        }
      });
      await h.loop.start();
      await tick();

      h.clock.advance(VOICE_CHECK_IN_DELAY_MS - 1);
      await tick();
      expect(calls).toBe(0);

      h.clock.advance(1);
      await tick();
      await tick();
      await tick();
      expect(calls).toBe(1);
      expect(h.send.calls).toHaveLength(0);
      // The capture closes before the check-in speaks so the reply cannot be
      // transcribed back into a turn.
      expect(h.dictation.captureOpen()).toBe(false);
      expect(h.deltas).toEqual([]);
      expect(h.speech.spoken).toEqual([]);

      // The shell gets its restore window after teardown before speech starts.
      h.clock.advance(VOICE_CHECK_IN_SPEAK_DELAY_MS);
      await tick();
      await tick();
      expect(h.deltas).toEqual(["Still there? Need anything?"]);
      expect(h.speech.spoken).toEqual([["Still there? Need anything?"]]);

      h.speech.finish();
      await tick();
      await tick();
      await tick();
      await tick();
      expect(h.loop.state()).toBe("listening");
      expect(h.dictation.captureOpen()).toBe(true);

      // A silent stretch gets one check-in, not a repeating timer.
      h.clock.advance(VOICE_CHECK_IN_DELAY_MS * 2);
      await tick();
      expect(calls).toBe(1);
    });

    test("muting aborts an in-flight check-in before it speaks", async () => {
      const seen: { signal: AbortSignal | null } = { signal: null };
      const request: { resolve: ((text: string) => void) | null } = { resolve: null };
      const h = harness({
        checkIn: (signal) => {
          seen.signal = signal;
          return new Promise<string>((resolve) => {
            request.resolve = resolve;
          });
        }
      });
      await h.loop.start();
      await tick();
      h.clock.advance(VOICE_CHECK_IN_DELAY_MS);
      await tick();
      expect(seen.signal).not.toBeNull();
      expect(seen.signal?.aborted).toBe(false);

      await h.loop.mute();
      expect(seen.signal?.aborted).toBe(true);
      request.resolve?.("Still there?");
      await tick();
      await tick();
      await tick();
      expect(h.deltas).toEqual([]);
      expect(h.speech.spoken).toEqual([]);
      expect(h.send.calls).toHaveLength(0);
    });

    test("a spoken word aborts a pending check-in before it speaks", async () => {
      const seen: { signal: AbortSignal | null } = { signal: null };
      const request: { resolve: ((text: string) => void) | null } = { resolve: null };
      const h = harness({
        checkIn: (signal) => {
          seen.signal = signal;
          return new Promise<string>((resolve) => {
            request.resolve = resolve;
          });
        }
      });
      await h.loop.start();
      await tick();
      h.clock.advance(VOICE_CHECK_IN_DELAY_MS);
      await tick();
      expect(seen.signal).not.toBeNull();

      h.dictation.emit({ committed: "", tentative: "hello", phase: "listening" });
      expect(seen.signal?.aborted).toBe(true);
      request.resolve?.("Still there?");
      await tick();
      await tick();
      await tick();
      expect(h.deltas).toEqual([]);
      expect(h.speech.spoken).toEqual([]);
      expect(h.loop.state()).toBe("listening");
      expect(h.dictation.captureOpen()).toBe(true);
      expect(h.send.calls).toHaveLength(0);
    });

    test("muting during the speak pause returns to listening without speaking", async () => {
      const h = harness({
        checkIn: async () => "Still there? Need anything?"
      });
      await h.loop.start();
      await tick();
      h.clock.advance(VOICE_CHECK_IN_DELAY_MS);
      await tick();
      await tick();
      await tick();
      // The 350 ms restore wait is pending and the capture is closed.
      expect(h.dictation.captureOpen()).toBe(false);
      expect(h.speech.spoken).toEqual([]);

      await h.loop.mute();
      await tick();
      await tick();
      await tick();
      expect(h.deltas).toEqual([]);
      expect(h.speech.spoken).toEqual([]);
      expect(h.loop.state()).toBe("listening");
      expect(h.dictation.captureOpen()).toBe(false);
    });
  });
});
