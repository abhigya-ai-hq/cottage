/**
 * The speaker the hands-free loop talks through, per shell.
 *
 * ## Which engine
 *
 * Desktop and Android register the app's own `speech_available` /
 * `speech_speak` / `speech_stop` commands. On desktop those speak with the
 * bundled Kokoro voice; on Android the same commands speak every sentence
 * through the sealed model service, because the APK carries no voice. Every
 * other shell keeps the transport it has always had — `AVSpeechSynthesizer`
 * behind `plugin:ios-speech|…` on iOS, and a build with no synthesiser at all
 * on the web.
 *
 * The phone path is the one this file exists for. The Android *shell* entry
 * (`createSpeechOutput`) is the platform `TextToSpeech` plugin. The loop builds
 * this port instead: the app's own commands when they report themselves
 * available, the platform transport when they do not. On Android "available"
 * means the sealed service can be reached, not that a bundle loaded.
 *
 * ## One question, one engine, per reply, held for the mode
 *
 * `speech_available` is asked once and its answer is kept, so no sentence pays
 * for a round trip. The transport for a mode is then chosen once, on the
 * first batch of its first *reply*, and held until {@link SpeechOutput.stop}
 * ends the mode. That latch is the promise this port exists to keep: the loop
 * does not hand a reply to one `speak`, it hands over each batch the stream has
 * settled, so a decision taken per call would let a single reply change speaker
 * halfway through. Read-aloud makes the same promise per reply
 * (`src/m1/nativeTts.ts`); this port makes it per mode, which is the boundary
 * its caller has.
 *
 * A filler is not a reply. The loop says its canned phrases through
 * {@link bundledOnAndroid}'s `speakFiller`, which never waits for the probe and
 * never writes the mode's choice, so a phrase spoken while the reply is awaited
 * cannot decide the engine the reply is spoken by.
 *
 * The answer is read once, exactly as read-aloud reads it: the bundle speaks
 * only on an English page, and only for a reply its English text front end can
 * pronounce — {@link bundledSpeechSupports} and {@link bundledSpeechReads} are
 * that rule, the same two helpers read-aloud calls. The first batch decides for
 * the mode, so a later batch in another script stays with the engine the reader
 * is already hearing rather than switching voice under them.
 *
 * ## The cold start
 *
 * `speech_available` resolves and caches the voice, so its first call is the
 * expensive one: every file in the bundle is hashed against its pinned hash
 * before the model is allowed to load. The probe starts when the mode asks
 * whether it can speak. The reply's own decision then waits for that answer for
 * {@link READ_ALOUD_ENGINE_WAIT_MS} — read-aloud's own bound — even if the
 * press's earlier wait already expired, so a cold first mode still reads in the
 * bundled voice instead of falling back only because the probe had not resolved.
 * A reply whose bound also expires reads in the platform voice; the answer still
 * lands, and the next mode is the bundle's. The refusal is never hidden: when
 * the bundle says no, the platform transport's own answer — with the reason it
 * reports — is what the loop reads.
 *
 * ## A bundle that cannot play
 *
 * A bundle that answered yes and then rejects the batch it was given is the one
 * case where the mode changes transport: the reply finishes on the platform
 * voice, and so does the rest of the mode, rather than the loop dropping the
 * reply. That is read-aloud's rule for the same failure.
 *
 * ## Talk-over on Android's own voice
 *
 * The app's Android voice (the cloud voice on its cpal playback) speaks
 * through the same output path as desktop, so the cloud voice has a real
 * render reference; the app commands include the interruptible path only when
 * `speech_available` reports it available. On Android 13+ when the plugin
 * reports the platform echo canceller available, the hands-free loop may open
 * an echo-cancelled talk-over stream during the reply: the plugin verifies the
 * AEC created and enabled, runs a speech-energy gate, forwards gate-approved
 * speech plus a 300 ms AEC-cleaned raw pre-roll to the OS on-device recogniser,
 * and cuts the reply through the shell on sustained speech. A missing or
 * disabled AEC refuses talk-over (`aec-unavailable` or `unsupported`) and the
 * loop stays one-way. The capture closes and hands back to ordinary listening
 * at reply end and on lifecycle stop. The platform `TextToSpeech` fallback has
 * no render reference: it speaks one-way and reports no barge-in rather than
 * faking one.
 */

import {
  createBundledSpeechOutput,
  createSpeechOutput,
  detectSpeechShell,
  type Listen,
  type SpeechShell
} from "@/adapters/native/speech";
import type { Invoke } from "@/platform/invoke";
import type {
  SpeechAvailabilityAnswer,
  SpeechOutput,
  SpeechReplyStream,
  SpeechSpeakOptions
} from "@/ports/speech";
import { M1_PROXY_URL } from "../config";
import {
  bundledSpeechReads,
  bundledSpeechSupports,
  READ_ALOUD_ENGINE_WAIT_MS,
  readPageLanguage
} from "../voice";

/**
 * The answer a bundle that missed the bound is given for one reply. Read-aloud
 * records the same word for the same case, so the two surfaces describe a slow
 * build the same way.
 */
const TIMEOUT_REASON = "timeout";

/** A probe that threw is a build this mode cannot ask, not a device without a voice. */
const FAILED_REASON = "failed";

/** Test seams: the shell, the command bridge, the page's language and the bound. */
export interface LoopSpeechOptions {
  /** Which shell's speaker to build. Production detects it once. */
  readonly shell?: () => SpeechShell;
  /** The Tauri commands both transports use. Defaults to the app's bridge. */
  readonly invoke?: Invoke;
  /** The shell event API the bundled transport subscribes to for one reply. */
  readonly listen?: Listen;
  /** The page's language (`navigator.language`). Production reads it live. */
  readonly language?: () => string;
  /** How long a reply waits for the bundle's answer. Defaults to read-aloud's. */
  readonly waitMs?: number;
  /**
   * The proxy the cloud voice is sent through. Production reads the same build
   * value the chat surface uses; a test hands over its own.
   */
  readonly proxyUrl?: string;
}

/**
 * The loop's speaker for this shell.
 *
 * Only Android branches: its shell entry is the platform plugin, so the bundle
 * has to be named explicitly. Desktop's entry already is the bundle (with the
 * interruptible command the loop asks for), and iOS and the web keep the
 * transports they ship.
 */
export function createLoopSpeechOutput(options: LoopSpeechOptions = {}): SpeechOutput {
  const shell = (options.shell ?? detectSpeechShell)();
  const platform = (): SpeechOutput =>
    createSpeechOutput({
      shell: () => shell,
      ...(options.invoke === undefined ? {} : { invoke: options.invoke }),
      ...(options.listen === undefined ? {} : { listen: options.listen }),
      proxyUrl: options.proxyUrl ?? M1_PROXY_URL
    });
  if (shell !== "android") return platform();

  return bundledOnAndroid({
    bundled: createBundledSpeechOutput({
      ...(options.invoke === undefined ? {} : { invoke: options.invoke }),
      ...(options.listen === undefined ? {} : { listen: options.listen }),
      // The cloud voice every Android sentence goes through is the one the chat
      // surface uses. Without it an APK that exports no `COTTAGE_PROXY_URL`
      // asks the shell for a proxy and is refused before the first word.
      proxyUrl: options.proxyUrl ?? M1_PROXY_URL
    }),
    platform: platform(),
    language: options.language ?? readPageLanguage,
    waitMs: options.waitMs ?? READ_ALOUD_ENGINE_WAIT_MS
  });
}

/**
 * The Android speaker: the bundle when it can speak, the platform transport
 * beside it otherwise.
 */
function bundledOnAndroid(input: {
  readonly bundled: SpeechOutput;
  readonly platform: SpeechOutput;
  readonly language: () => string;
  readonly waitMs: number;
}): SpeechOutput {
  /** The one question this binding asked, and the answer once it has landed. */
  let asked: Promise<SpeechAvailabilityAnswer> | null = null;
  let answer: SpeechAvailabilityAnswer | null = null;
  /** Bumped by every stop, so a reply whose answer lands late cannot speak. */
  let generation = 0;
  /**
   * The transport this mode speaks through, latched on its first reply batch.
   * `null` between modes, so every mode makes its own decision from the cached
   * answer and no reply is re-decided batch by batch. A filler never writes it.
   */
  let chosen: SpeechOutput | null = null;
  /** The transport playing the current reply batch, or `null` when nothing is. */
  let playing: SpeechOutput | null = null;
  /** The transport playing the current filler phrase, or `null` when none is. */
  let playingFiller: SpeechOutput | null = null;
  /**
   * The transport that owns the reply's current utterance or open stream. A
   * bundled start event is forwarded only while this is the bundle: the filler
   * speaks through the same bundle on its own path, and its start is never the
   * reply's start.
   */
  let replyActive: SpeechOutput | null = null;
  /**
   * Whether a probe has already missed its bound. Availability then answers with
   * the transport that can speak now instead of making the reader wait the same
   * bound again; the reply's own decision still waits once, which is what lets a
   * cold first mode land on the bundle.
   */
  let expired = false;
  /** The bounded wait in flight, shared by every caller that asks meanwhile. */
  let waiting: Promise<SpeechAvailabilityAnswer> | null = null;
  /** Applies the bundle's landed capability to the wrapper's methods. */
  let applyAvailability: (value: SpeechAvailabilityAnswer) => void = () => undefined;
  /** Listeners waiting for the reply's real start, on either transport. */
  const startListeners = new Set<() => void>();
  const announceStarted = (): void => {
    for (const listener of [...startListeners]) listener();
  };
  // The bundle reports its first audible frame through its state event. The
  // platform plugin cannot report one, and `speak` announces for it at the
  // moment the platform call starts, which keeps the old queue-time rule there.
  // The bundle also plays filler phrases, so its state event forwards only
  // while the reply owns the bundle: a filler's start must never satisfy the
  // reply's start wait.
  input.bundled.subscribeStarted?.(() => {
    if (replyActive !== input.bundled) return;
    announceStarted();
  });

  /** The bundle's answer, asked once and kept for the rest of the binding. */
  const ask = (): Promise<SpeechAvailabilityAnswer> =>
    (asked ??= (async (): Promise<SpeechAvailabilityAnswer> => {
      try {
        return await input.bundled.availability();
      } catch {
        // A bridge that threw has not said the device cannot speak; the
        // platform transport below is still asked, and its answer decides.
        return { available: false, reason: FAILED_REASON };
      }
    })().then((value) => {
      answer = value;
      applyAvailability(value);
      return value;
    }));

  /**
   * The answer, or the platform voice's turn when the check has not finished in
   * time.
   *
   * The bound is paid per decision, as read-aloud pays it per press: a reply
   * whose press already expired still waits once more, so a cold first mode can
   * land on the bundle instead of falling back only because the earlier wait ran
   * out. The probe itself keeps running, so the answer is paid for once however
   * many callers wait on it.
   */
  const probe = (): Promise<SpeechAvailabilityAnswer> => {
    if (answer !== null) return Promise.resolve(answer);
    if (waiting !== null) return waiting;
    const tracked = new Promise<SpeechAvailabilityAnswer>((resolve) => {
      let done = false;
      let timer: ReturnType<typeof setTimeout> | null = null;
      const finish = (value: SpeechAvailabilityAnswer): void => {
        if (done) return;
        done = true;
        if (timer !== null) clearTimeout(timer);
        resolve(value);
      };
      timer = setTimeout(() => {
        expired = true;
        finish({ available: false, reason: TIMEOUT_REASON });
      }, input.waitMs);
      (timer as unknown as { unref?: () => void }).unref?.();
      void ask().then(finish, () => finish({ available: false, reason: FAILED_REASON }));
    });
    waiting = tracked;
    void tracked.then(() => {
      if (waiting === tracked) waiting = null;
    });
    return tracked;
  };

  /** Whether the bundle can read this reply: the page, then the reply's script. */
  const reads = (segments: readonly string[]): boolean => {
    try {
      if (!bundledSpeechSupports(input.language())) return false;
    } catch {
      // A shell that cannot report a language is not a page the English
      // lexicon has been checked against.
      return false;
    }
    return bundledSpeechReads(segments.join(" "));
  };

  /**
   * The transport this mode speaks through, decided once on its first reply
   * batch. Returns `null` when a stop retired the reply while the probe was
   * still answering, so nothing reaches a speaker for a retired mode.
   */
  const chooseTarget = async (
    segments: readonly string[],
    current: number
  ): Promise<SpeechOutput | null> => {
    let target = chosen;
    if (target === null) {
      const mayBeBundled = reads(segments);
      const value: SpeechAvailabilityAnswer = mayBeBundled
        ? await probe()
        : { available: false, reason: null };
      if (current !== generation) return null;
      target = value.available && mayBeBundled ? input.bundled : input.platform;
      chosen = target;
    }
    return target;
  };

  const output: SpeechOutput = {
    /**
     * The Android cloud voice has a render reference, and interruptible is
     * advertised only when the shell reports it; platform TextToSpeech has
     * none and a build without an output device keeps the one-way loop.
     */
    interruptible() {
      if (answer === null || !answer.available || answer.interruptible !== true) return false;
      return chosen !== input.platform;
    },

    // This is the shell that reports a reply nobody heard: the bundle's
    // playback monitor announces the first frame, so a close with none is a
    // fact about the device, not a guess. The desktop loop shares the same
    // transport but keeps its own outcome, so the flag lives here, not on the
    // transport.
    reportSilentReply: true,

    subscribeStarted(listener) {
      startListeners.add(listener);
      return () => {
        startListeners.delete(listener);
      };
    },

    ...(input.bundled.subscribeSegment === undefined
      ? {}
      : {
          subscribeSegment: (listener: (segment: number) => void) =>
            input.bundled.subscribeSegment!(listener)
        }),

    async availability() {
      // The bundle's own answer rides along when it is known and can speak: it
      // carries the voice table a stored bundled voice is resolved against.
      if (answer !== null && answer.available) return answer;
      // A probe that already missed its bound is not made to block the caller a
      // second time: the platform transport can speak now, and the reply's own
      // decision is where the bundle gets one more bounded chance.
      if (answer === null && !expired) {
        const value = await probe();
        if (value.available) return value;
      }
      // The bundle cannot speak, or did not answer in time. The platform
      // transport is the fallback, and the reason the loop reports is the one
      // that transport gives for this device.
      return input.platform.availability();
    },

    async speak(segments: readonly string[], options?: SpeechSpeakOptions) {
      const current = generation;
      let target = chosen;
      if (target === null) {
        // The one decision for this mode, taken on its first reply batch. The
        // bundle is waited for only when it could actually read this batch: a
        // reply in another script, or on a page in another language, goes to
        // the platform voice at once rather than paying the probe's bound.
        const mayBeBundled = reads(segments);
        const value: SpeechAvailabilityAnswer = mayBeBundled
          ? await probe()
          : { available: false, reason: null };
        // A stop arrived while the answer was pending: this reply is no longer
        // the mode's, so it must never reach a speaker. The mode's decision is
        // not made either: the next mode makes its own.
        if (current !== generation) return;
        target = value.available && mayBeBundled ? input.bundled : input.platform;
        chosen = target;
      }
      playing = target;
      replyActive = target;
      try {
        // A platform transport cannot report its first frame; it starts when
        // this call reaches it, which is the old queue-time rule.
        if (target !== input.bundled) announceStarted();
        // The speaker index resolves against the bundle's table; the platform
        // transport takes no voice of its own and must not be handed one.
        await target.speak(segments, target === input.bundled ? options : undefined);
      } catch (error) {
        if (target !== input.bundled) throw error;
        if (current !== generation) return;
        // The bundle answered yes and could not play: the rest of the reply,
        // and the rest of the mode, finish on the platform voice, as read-aloud
        // does, rather than the loop dropping the reply.
        target = input.platform;
        chosen = target;
        playing = target;
        replyActive = target;
        announceStarted();
        await target.speak(segments);
      } finally {
        if (playing === target) playing = null;
        if (replyActive === target) replyActive = null;
      }
    },

    /**
     * The talk-over path on Android's app voice: speaks over the phone call's
     * one capture and reports whether the reader cut the reply. The platform
     * fallback has no render reference, so when it is the chosen speaker this
     * speaks one-way and reports `false` rather than faking an interruption.
     */
    async speakInterruptible(segments: readonly string[], options?: SpeechSpeakOptions) {
      const current = generation;
      const target = await chooseTarget(segments, current);
      if (target === null) return false;
      playing = target;
      replyActive = target;
      try {
        if (
          target !== input.bundled ||
          target.interruptible?.() === false ||
          target.speakInterruptible === undefined
        ) {
          // A platform transport cannot report its first frame; it starts when
          // this call reaches it, and it cannot cancel its own playback. A
          // bundle with no render reference is one-way too.
          announceStarted();
          await target.speak(segments, target === input.bundled ? options : undefined);
          return false;
        }
        return (await target.speakInterruptible(segments, options)) === true;
      } finally {
        if (playing === target) playing = null;
        if (replyActive === target) replyActive = null;
      }
    },

    /**
     * One streaming reply on Android: the bundle opens the job when it can read
     * the reply, and a platform transport — which has no job to keep open — is
     * not asked. The engine decision is the mode's own and is kept, exactly as
     * `speak` keeps it, so the reply cannot change voice halfway through.
     *
     * `first` is the decision's evidence, just as the first batch is on the
     * batch path. A reply the bundle cannot read is refused before a job opens,
     * so the loop falls back to the platform voice for the whole reply rather
     * than letting an English lexicon spell another script.
     */
    async openReply(first: readonly string[], options?: SpeechSpeakOptions) {
      const current = generation;
      let target = chosen;
      if (target === null) {
        const mayBeBundled = reads(first);
        const value: SpeechAvailabilityAnswer = mayBeBundled
          ? await probe()
          : { available: false, reason: null };
        if (current !== generation) throw new Error("speech-stream-cancelled");
        target = value.available && mayBeBundled ? input.bundled : input.platform;
        chosen = target;
      }
      if (target !== input.bundled || target.openReply === undefined) {
        // This transport has no job to keep open. The loop falls back to its
        // per-segment path; nothing here pretends to stream.
        throw new Error("unsupported");
      }
      const open = target.openReply.bind(target);
      // The reply owns the bundle from before the job opens: the first state
      // event on this job is the reply's start, never a filler's.
      replyActive = target;
      let opened: SpeechReplyStream;
      try {
        opened = await open(first, options);
      } catch (error) {
        if (replyActive === target) replyActive = null;
        throw error;
      }
      // Marked playing only once the job exists: an open that throws has no
      // reply to report, and `isSpeaking` must not claim one.
      playing = target;
      return {
        push: (segments: readonly string[]) => opened.push(segments),
        close: async () => {
          try {
            return await opened.close();
          } finally {
            if (playing === target) playing = null;
            if (replyActive === target) replyActive = null;
          }
        },
        // A reply the bundle never played is silent, and this is the only
        // transport that can say so: the platform voice has no state event.
        heard: () => opened.heard?.() === true,
        ...(opened.subscribeSegment === undefined
          ? {}
          : {
              subscribeSegment: (listener: (segment: number) => void) =>
                opened.subscribeSegment!(listener)
            }),
        stop: () => {
          if (playing === target) playing = null;
          if (replyActive === target) replyActive = null;
          opened.stop();
        }
      };
    },

    /**
     * The streaming talk-over reply on Android's app voice. Only the bundle can
     * hold a job open and cancel its own playback; a platform fallback throws
     * `unsupported`, so the loop uses its batch path and speaks one-way.
     */
    async openInterruptibleReply(first: readonly string[], options?: SpeechSpeakOptions) {
      const current = generation;
      const target = await chooseTarget(first, current);
      if (current !== generation) throw new Error("speech-stream-cancelled");
      if (
        target === null ||
        target !== input.bundled ||
        target.interruptible?.() === false ||
        target.openInterruptibleReply === undefined
      ) {
        throw new Error("unsupported");
      }
      replyActive = target;
      let opened: SpeechReplyStream;
      try {
        opened = await target.openInterruptibleReply(first, options);
      } catch (error) {
        if (replyActive === target) replyActive = null;
        throw error;
      }
      playing = target;
      return {
        push: (segments: readonly string[]) => opened.push(segments),
        close: async () => {
          try {
            return await opened.close();
          } finally {
            if (playing === target) playing = null;
            if (replyActive === target) replyActive = null;
          }
        },
        heard: () => opened.heard?.() === true,
        ...(opened.subscribeSegment === undefined
          ? {}
          : {
              subscribeSegment: (listener: (segment: number) => void) =>
                opened.subscribeSegment!(listener)
            }),
        stop: () => {
          if (playing === target) playing = null;
          if (replyActive === target) replyActive = null;
          opened.stop();
        }
      };
    },

    /**
     * Says one canned phrase.
     *
     * A filler is not a reply, so it takes its own path: it never waits for the
     * probe (the reader is already waiting on it) and it never writes `chosen`,
     * so the reply's own first batch is the one that decides the mode's engine.
     * The engine it uses is the one this mode already chose, or one the landed
     * answer allows; an answer that has not landed leaves the phrase on the
     * platform voice rather than making the reply's decision for it.
     */
    async speakFiller(segments: readonly string[], options?: SpeechSpeakOptions) {
      const target =
        chosen ??
        (answer !== null && answer.available && reads(segments) ? input.bundled : input.platform);
      playingFiller = target;
      if (playing === null) playing = target;
      try {
        await target.speak(segments, target === input.bundled ? options : undefined);
      } finally {
        if (playingFiller === target) playingFiller = null;
        // A reply that replaced this filler owns `playing` now; its own close
        // or stop is what clears it.
        if (playing === target && replyActive !== target) playing = null;
      }
    },

    /** Silences a filler without touching the engine the mode chose. */
    stopFiller() {
      const target = playingFiller;
      playingFiller = null;
      if (target === null) return;
      // A reply already took over this transport: opening its job cut the
      // filler, and calling stop here would silence the reply instead.
      if (replyActive === target) return;
      if (playing === target) playing = null;
      try {
        target.stop();
      } catch {
        // The phrase was already over; there is nothing left to silence.
      }
    },

    /**
     * Loads the bundle's voice as the mode starts, so the first reply does not
     * pay for a cold engine while the sheet says it is speaking. Only the
     * bundle is warmed: a platform engine is not ours to prepare, and a mode
     * that ends up on it does not need this.
     */
    prewarm() {
      input.bundled.prewarm?.();
    },

    stop() {
      generation += 1;
      // A stop ends the mode, and with it the engine the mode chose.
      chosen = null;
      playing = null;
      playingFiller = null;
      replyActive = null;
      // The next mode may wait for the probe again.
      expired = false;
      // A mode can have used both transports — a mode that chose the bundle,
      // then met a batch it could not play — so both are silenced. A stop on an
      // idle transport does nothing.
      for (const target of [input.bundled, input.platform]) {
        try {
          target.stop();
        } catch {
          // Already silent; there is nothing left to report.
        }
      }
    },

    isSpeaking() {
      return playing?.isSpeaking() ?? false;
    }
  };

  const savedSpeakInterruptible = output.speakInterruptible;
  const savedOpenInterruptibleReply = output.openInterruptibleReply;
  applyAvailability = (value: SpeechAvailabilityAnswer): void => {
    if (value.available && value.interruptible === true) {
      if (savedSpeakInterruptible !== undefined) {
        output.speakInterruptible = savedSpeakInterruptible;
      }
      if (savedOpenInterruptibleReply !== undefined) {
        output.openInterruptibleReply = savedOpenInterruptibleReply;
      }
    } else {
      // No answer, a refusal, or an explicit one-way answer means this shell
      // cannot be talked over: do not offer methods that would mislead the loop.
      delete output.speakInterruptible;
      delete output.openInterruptibleReply;
    }
  };

  return output;
}
