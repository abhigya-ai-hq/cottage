/**
 * The native adapter for read-aloud.
 *
 * One port, one adapter per shell. A shell that owns the voice loads the
 * bundled Kokoro model, turns each segment into PCM and plays it through the
 * audio device, so this file is a transport, not an engine: desktop and Android
 * register the same commands — `speech_available`, `speech_speak(segments)`
 * and `speech_stop` (desktop bundles Kokoro; Android speaks through the sealed
 * cloud service and ships no voice model). iOS and the
 * Android platform engine speak through their own plugins, which implement the
 * same three names — `plugin:ios-speech|…` and `plugin:android-tts|…` — and both
 * resolve `speech_speak` only when the last segment finished or a stop cut it.
 * Nothing here contacts a service, and nothing here synthesises anything
 * itself.
 *
 * Android reaches the cloud voice through {@link createBundledSpeechOutput},
 * not through its shell entry: read-aloud on a phone asks the platform synth to
 * speak (`src/m1/nativeTts.ts`), and that synth prefers the cloud voice for an
 * English reply. The Android shell entry here stays the platform plugin, which
 * is the fallback the hands-free loop builds its speaker from
 * (`src/m1/voice/loopSpeech.ts` picks the cloud voice first).
 *
 * Desktop and Android's app voice also have `speech_speak_interruptible`, the
 * talk-over path while Cottage speaks. The shell plays the reply through its
 * own `cpal` output against the render reference; on desktop the capture path
 * cancels the reply out of what it hears in `src-tauri/src/aec.rs` and reports
 * `speech://barge-in`. On Android the dictation plugin requires Android 13+
 * and a verified enabled platform echo canceller (refusing talk-over with
 * `aec-unavailable` or `unsupported` otherwise), gates capture blocks, forwards
 * gate-approved live speech plus a 300 ms AEC-cleaned raw pre-roll, and stops
 * the reply through the JNI bridge on sustained speech. The talk-over capture
 * closes and hands back to ordinary listening at reply end and on lifecycle
 * stop.
 * {@link SpeechOutput.speakInterruptible} is that path and only that path. A
 * platform voice engine (iOS, Android's `TextToSpeech` fallback) has no render
 * reference, so it omits the method rather than pretending to hear a talk-over
 * it cannot cancel; the loop does not open a talk-over recogniser capture over
 * it, and the stop control is its interruption.
 *
 * A shell with no speech at all — the browser build — reports `unsupported`
 * without reaching a command. {@link SpeechOutput.availability} always answers,
 * and {@link SpeechOutput.speak} always settles: on finish, on stop, on failure.
 * A promise that could hang would strand the hands-free loop with the microphone
 * closed.
 *
 * `speech://state` is subscribed for the length of one `speak` on every shell
 * that emits it: desktop and Android's app voice. The phone platform
 * transports report no progress, so they subscribe to nothing. A second `speak`
 * and a `stop` both release a live subscription and settle the reply it
 * belonged to, so a stopped reply cannot leave a listener behind.
 */

import { defaultInvoke, type Invoke } from "@/platform/invoke";
import type {
  SpeechAvailabilityAnswer,
  SpeechOutput,
  SpeechReplyStream,
  SpeechSpeakOptions,
  SpeechVoice
} from "@/ports/speech";
import { isAndroid, isIOS, isTauriDesktop } from "@/utils/platform";

/** The payload `speech://state` carries. `segment` is 0-based. */
export interface SpeechState {
  readonly speaking: boolean;
  readonly segment: number;
}

/** How an adapter subscribes to and releases a shell event. */
export type Listen = (event: string, handler: (payload: unknown) => void) => Promise<() => void>;

const STATE_EVENT = "speech://state";

/**
 * The shell's report that the user talked over an interruptible reply. The
 * payload carries `at_ms`, the offset from the start of the reply; this adapter
 * only needs that the interruption happened.
 */
const BARGE_IN_EVENT = "speech://barge-in";

/** The event API is loaded only in a native build, like the invoke bridge. */
const defaultListen: Listen = async (event, handler) => {
  const api = await import("@tauri-apps/api/event");
  const unlisten = await api.listen<unknown>(event, (message) => handler(message.payload));
  return () => {
    unlisten();
  };
};

/** A negative answer always carries a reason, so copy never has to invent one. */
const UNREACHABLE = "unavailable";

/** The reason a shell with no synthesiser reports. */
const UNSUPPORTED = "unsupported";

/**
 * The reason both phone plugins report when the device has no on-device voice.
 * It is the documented refusal, so it is pinned here and the tests compare
 * against this name rather than a copy of the string.
 */
export const NO_LOCAL_VOICE = "no-local-voice";

/** The shell the transport is built for. */
export type SpeechShell = "desktop" | "ios" | "android" | "web";

/** The commands one shell answers, and whether it reports segment progress. */
interface ShellCommands {
  readonly available: string;
  readonly speak: string;
  readonly stop: string;
  /**
   * The streaming job: open one reply, push segments into it, close it when the
   * turn ends. Present only where the shell keeps a synthesis job open across a
   * reply — the bundled engine on desktop and Android. A platform transport
   * leaves these `null` and the caller keeps speaking a batch per settled
   * segment.
   */
  readonly open: string | null;
  readonly push: string | null;
  readonly close: string | null;
  /**
   * The streaming talk-over path: opens the reply inside the mode's live
   * capture and reports whether the user cut in. Present on the bundled engine
   * (desktop and Android), which owns its `cpal` playback and its render tap;
   * absent on a platform voice engine.
   */
  readonly openInterruptible: string | null;
  readonly closeInterruptible: string | null;
  /**
   * The talk-over path: speaks with the microphone open and cancels its own
   * playback against the device render reference. Present on the bundled engine
   * (desktop and Android); a platform voice engine has no render reference and
   * offers no such command.
   */
  readonly interruptible: string | null;
  /**
   * Only the bundled engine emits `speech://state` and `speech://barge-in` —
   * desktop, and Android's bundled engine, which both play through `cpal` and
   * hold a render tap. Platform voice transports report neither.
   */
  readonly events: boolean;
}

/**
 * The commands a shell's bundled engine answers. Desktop registers them on the
 * app; Android registers the same ones there beside its platform plugin.
 */

/** The bundled engine's warm-up: builds the voice before a reply needs it. */
const PREWARM_COMMAND = "speech_prewarm";

const BUNDLED_COMMANDS: ShellCommands = {
  available: "speech_available",
  speak: "speech_speak",
  stop: "speech_stop",
  open: "speech_open",
  push: "speech_push",
  close: "speech_close",
  // The bundled engine plays through cpal and holds a render tap on desktop
  // and Android, so both register the talk-over commands and the barge-in
  // event. A platform voice engine still omits them.
  openInterruptible: "speech_open_interruptible",
  closeInterruptible: "speech_close_interruptible",
  interruptible: "speech_speak_interruptible",
  events: true
};

/**
 * The three native speech surfaces. Desktop and Android register the bundled
 * commands on the app; each phone registers the platform names inside its own
 * plugin, so that invoke carries the plugin namespace.
 */
const SHELLS: Record<Exclude<SpeechShell, "web">, ShellCommands> = {
  desktop: {
    ...BUNDLED_COMMANDS,
    openInterruptible: "speech_open_interruptible",
    closeInterruptible: "speech_close_interruptible",
    interruptible: "speech_speak_interruptible"
  },
  ios: {
    available: "plugin:ios-speech|speech_available",
    speak: "plugin:ios-speech|speech_speak",
    stop: "plugin:ios-speech|speech_stop",
    open: null,
    push: null,
    close: null,
    openInterruptible: null,
    closeInterruptible: null,
    interruptible: null,
    events: false
  },
  android: {
    available: "plugin:android-tts|speech_available",
    speak: "plugin:android-tts|speech_speak",
    stop: "plugin:android-tts|speech_stop",
    open: null,
    push: null,
    close: null,
    openInterruptible: null,
    closeInterruptible: null,
    interruptible: null,
    events: false
  }
};

/**
 * The shell this build is running on. Construction must follow
 * `waitForPlatform()`: a build whose platform has not settled has no shell to
 * name, so it reports unsupported instead of guessing one.
 */
export function detectSpeechShell(): SpeechShell {
  try {
    if (isTauriDesktop()) return "desktop";
    if (isIOS()) return "ios";
    if (isAndroid()) return "android";
  } catch {
    // Platform detection has not settled yet; there is no shell to name.
  }
  return "web";
}

export interface SpeechOptions {
  /** Test seam: stand in for the Tauri commands. */
  readonly invoke?: Invoke;
  /** Test seam: stand in for the Tauri event API. */
  readonly listen?: Listen;
  /** Test seam: which shell's transport to build. Production detects it once. */
  readonly shell?: () => SpeechShell;
  /**
   * The proxy the chat surface sends through, as the build resolved it. A
   * command that asks the cloud voice a question rides on it exactly as a
   * reply does, so an install built without a compiled `COTTAGE_PROXY_URL`
   * still names the origin. A shell with one platform voice ignores it.
   */
  readonly proxyUrl?: string;
}

/**
 * The voice fields a speech command carries.
 *
 * Each rides along only when it was asked for: a shell with one platform voice
 * keeps the payload it has always answered, and a reply that named no engine is
 * not told about one. `engine` is the choice for the whole reply, and
 * `proxyUrl` is the proxy the chat surface sends through, so a cloud reply does
 * not fall back to a different one.
 */
function voicePayload(options: SpeechSpeakOptions | undefined): {
  speaker?: number;
  engine?: "bundled" | "cloud";
  proxyUrl?: string;
} {
  const payload: {
    speaker?: number;
    engine?: "bundled" | "cloud";
    proxyUrl?: string;
  } = {};
  if (options?.speaker !== undefined) payload.speaker = options.speaker;
  if (options?.engine !== undefined) payload.engine = options.engine;
  if (options?.proxyUrl !== undefined) payload.proxyUrl = options.proxyUrl;
  return payload;
}

/** The shell's message for a rejection, without trusting its shape. */
function rejectionMessage(error: unknown): string {
  if (typeof error === "string" && error !== "") return error;
  if (error && typeof error === "object") {
    const message = (error as { message?: unknown }).message;
    if (typeof message === "string" && message !== "") return message;
  }
  return "Cottage couldn't speak that reply.";
}

/** The shell's answer, or a negative one when the payload is malformed. */
function parseAvailability(value: unknown): SpeechAvailabilityAnswer {
  if (typeof value !== "object" || value === null) {
    return { available: false, reason: UNREACHABLE };
  }
  const record = value as {
    available?: unknown;
    reason?: unknown;
    voices?: unknown;
    defaultSpeaker?: unknown;
    interruptible?: unknown;
  };
  const voices = parseVoices(record.voices);
  const defaultSpeaker = parseDefaultSpeaker(record.defaultSpeaker, voices);
  const interruptible =
    typeof record.interruptible === "boolean" ? record.interruptible : undefined;
  if (record.available !== true) {
    return {
      available: false,
      reason:
        typeof record.reason === "string" && record.reason !== "" ? record.reason : UNREACHABLE,
      ...(voices === undefined ? {} : { voices }),
      ...(defaultSpeaker === undefined ? {} : { defaultSpeaker }),
      ...(interruptible === undefined ? {} : { interruptible })
    };
  }
  return {
    available: true,
    reason: null,
    ...(voices === undefined ? {} : { voices }),
    ...(defaultSpeaker === undefined ? {} : { defaultSpeaker }),
    ...(interruptible === undefined ? {} : { interruptible })
  };
}

/**
 * The bundled voice list, or `undefined` when the shell reported none. A list
 * with one malformed entry is dropped whole: a picker showing part of a table
 * would be a claim about indices this client cannot check.
 */
function parseVoices(value: unknown): readonly SpeechVoice[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const voices: SpeechVoice[] = [];
  for (const entry of value) {
    if (typeof entry !== "object" || entry === null) return undefined;
    const record = entry as { index?: unknown; name?: unknown };
    const { index, name } = record;
    if (typeof index !== "number" || !Number.isInteger(index) || index < 0) return undefined;
    if (typeof name !== "string" || name.trim() === "") return undefined;
    voices.push({ index, name });
  }
  return voices.length > 0 ? voices : undefined;
}

/** The default index, kept only when the list it points into is known. */
function parseDefaultSpeaker(
  value: unknown,
  voices: readonly SpeechVoice[] | undefined
): number | undefined {
  if (voices === undefined) return undefined;
  if (typeof value !== "number" || !Number.isInteger(value)) return undefined;
  return voices.some((voice) => voice.index === value) ? value : undefined;
}

/** A browser build has no native transport, and says so without calling one. */
function unsupportedOutput(): SpeechOutput {
  return {
    async availability() {
      return { available: false, reason: UNSUPPORTED };
    },
    async speak() {
      throw new Error(UNSUPPORTED);
    },
    stop() {
      // Nothing is playing on a shell with no synthesiser.
    },
    isSpeaking() {
      return false;
    }
  };
}

/**
 * The bundled engine's transport, for a shell that reaches it without being the
 * desktop one.
 *
 * Android ships the same model as desktop and registers the same three commands
 * on the app, but its shell entry below is the platform `TextToSpeech` plugin.
 * Read-aloud builds this transport when it wants the bundle, and so does the
 * hands-free loop's speaker (`src/m1/voice/loopSpeech.ts`).
 */
export function createBundledSpeechOutput(
  options: Omit<SpeechOptions, "shell"> = {}
): SpeechOutput {
  const invoke = options.invoke ?? defaultInvoke;
  const output = createTransport(
    BUNDLED_COMMANDS,
    invoke,
    options.listen ?? defaultListen,
    options.proxyUrl
  );
  // The engine is loaded on demand, so the first reply of a mode pays for the
  // cold load — seconds on a phone, against a turn that has already finished.
  // The mode warms it when it starts; a warm-up that fails is the reply's own
  // failure to report, not something to surface here.
  output.prewarm = () => {
    void Promise.resolve(invoke(PREWARM_COMMAND, {})).catch(() => undefined);
  };
  return output;
}

export function createSpeechOutput(options: SpeechOptions = {}): SpeechOutput {
  const shell = (options.shell ?? detectSpeechShell)();
  if (shell === "web") return unsupportedOutput();
  return createTransport(
    SHELLS[shell],
    options.invoke ?? defaultInvoke,
    options.listen ?? defaultListen,
    options.proxyUrl
  );
}

/** The transport over one shell's commands. */
function createTransport(
  commands: ShellCommands,
  invoke: Invoke,
  listen: Listen,
  /**
   * The proxy the cloud voice is reached through, when this transport was
   * built with one. It rides on every command that can reach the service, so
   * the availability question and the reply name the same origin; an explicit
   * value from the caller still wins.
   */
  proxyUrl?: string
): SpeechOutput {
  let speaking = false;
  /**
   * Bumped by every `speak` and every `stop`. A result or a state event that
   * carries an older number belongs to a reply that is no longer current, so it
   * cannot change the answer or leave a listener attached.
   */
  let generation = 0;
  let release: (() => void) | null = null;
  /**
   * Settles the reply a stop or a newer speak cuts. The shell may still be
   * finishing its own call; a caller waiting on this adapter is released now,
   * because a promise that never resolves would hold the microphone shut. The
   * flag says whether the cut was the user talking over the reply.
   */
  let cut: ((barged: boolean) => void) | null = null;
  /**
   * The voice fields one command carries. This transport's proxy is the
   * default, so a caller that names none still asks the same service the chat
   * does; a proxy the caller names wins.
   */
  const voiceFields = (
    options?: SpeechSpeakOptions
  ): { speaker?: number; engine?: "bundled" | "cloud"; proxyUrl?: string } => {
    if (proxyUrl === undefined || options?.proxyUrl !== undefined) {
      return voicePayload(options);
    }
    return voicePayload({ ...options, proxyUrl });
  };
  /**
   * The availability question is about the same service a reply uses, so it
   * carries the same proxy and nothing else. A shell that has no cloud voice
   * is built without one and keeps the empty payload it has always sent.
   */
  const availabilityFields = (): { proxyUrl?: string } =>
    proxyUrl === undefined ? {} : { proxyUrl };
  /**
   * The reason the last `availability` gave for refusing, or `null` when the
   * shell can speak. Only the voice gate is durable: a failed engine, a timeout
   * or a shell that could not answer is retryable, so it is reported without
   * disabling `speak` for the rest of the session.
   */
  let refusal: string | null = null;
  /**
   * Whether the last availability answer said this shell has a render
   * reference. `null` before any answer, when the command table's own answer
   * stands; false after a refusal or an explicit one-way answer.
   */
  let interruptibleCapability: boolean | null = commands.interruptible === null ? false : null;
  /** Re-applies the render-reference capability once the transport exists. */
  let applyInterruptible: (answer: SpeechAvailabilityAnswer) => void = () => undefined;
  /** Listeners waiting for the current reply's first audible frame. */
  const startListeners = new Set<() => void>();
  /** Listeners following which segment the current batch reply is playing. */
  const segmentListeners = new Set<(segment: number) => void>();
  const announceSegment = (segment: unknown): void => {
    if (typeof segment !== "number" || !Number.isInteger(segment) || segment < 0) return;
    for (const listener of [...segmentListeners]) listener(segment);
  };
  /**
   * The generation whose playback start was already forwarded. A state event
   * fires once per segment; the start report is once per reply.
   */
  let startedGeneration = -1;

  const announceStarted = (current: number): void => {
    if (startedGeneration === current) return;
    startedGeneration = current;
    for (const listener of [...startListeners]) listener();
  };

  const remember = (answer: { available: boolean; reason: string | null }): void => {
    refusal = !answer.available && answer.reason === NO_LOCAL_VOICE ? answer.reason : null;
  };

  const detach = (): void => {
    const current = release;
    release = null;
    current?.();
  };

  const settleCut = (barged: boolean): void => {
    const current = cut;
    cut = null;
    current?.(barged);
  };

  /**
   * Asks the shell to stop. Dispatched before the caller is released, so the
   * stop is on the wire by the time anything waiting on `speak` can reopen the
   * microphone. It is fire-and-forget: a stop with nothing speaking is not a
   * failure, and its rejection is not anybody's problem. A transport that threw
   * synchronously must not escape into the caller.
   */
  const requestStop = (): void => {
    try {
      void invoke(commands.stop, {}).catch(() => undefined);
    } catch {
      // Already silent; there is nothing left to report.
    }
  };

  const output: SpeechOutput = {
    interruptible() {
      return commands.interruptible !== null && interruptibleCapability !== false;
    },

    async availability() {
      try {
        const answer = parseAvailability(await invoke(commands.available, availabilityFields()));
        remember(answer);
        applyInterruptible(answer);
        return answer;
      } catch (error) {
        const reason = rejectionMessage(error);
        const answer = { available: false, reason };
        remember(answer);
        applyInterruptible(answer);
        return answer;
      }
    },

    async speak(segments, options?: SpeechSpeakOptions) {
      const prepared = segments.filter((segment) => segment.trim() !== "");

      // A second reply replaces the first, even when it has nothing to say: the
      // shell stops what it is saying, the previous caller settles, and the old
      // listener must not report into this call.
      detach();
      settleCut(false);
      const current = ++generation;
      speaking = prepared.length > 0;
      if (!speaking) {
        // Nothing to say is still a new reply: it cuts whatever the shell is
        // playing, as the docs promise, rather than leaving it running.
        requestStop();
        return;
      }

      // The probe already refused this device, so the reply stays silent rather
      // than being handed to a shell whose only voice needs the network.
      if (refusal !== null) {
        speaking = false;
        throw new Error(refusal);
      }

      const stopped = new Promise<void>((resolve) => {
        cut = () => resolve();
      });

      try {
        if (commands.events) {
          // Subscribed before the command, so an event that arrives immediately
          // still finds a listener.
          const handle = await listen(STATE_EVENT, (payload) => {
            if (current !== generation) return;
            const state = payload as Partial<SpeechState> | null;
            if (typeof state?.speaking === "boolean") {
              speaking = state.speaking;
              // The first frame reached the device: this is the one report
              // that turns the orb from thinking to speaking.
              if (state.speaking) {
                announceStarted(current);
                announceSegment(state.segment);
              }
            }
          });
          if (current !== generation) {
            handle();
            return;
          }
          release = handle;
        }

        // The rejection is passed through so a stop that won the race can tell
        // this reply apart from a genuine failure. The voice rides along only
        // when one was asked for: a shell with a single platform voice keeps
        // the payload it has always answered.
        const answer = invoke(commands.speak, {
          segments: prepared,
          ...voiceFields(options)
        }).then(
          () => undefined,
          (error: unknown) => {
            throw error;
          }
        );

        try {
          await Promise.race([answer, stopped]);
          // The shell answered this reply, so a gate that was armed no longer
          // describes the shell it was observed on.
          if (current === generation) refusal = null;
        } catch (error) {
          // A stop replaced this reply. The shell's cancellation is that stop,
          // not a failure to report.
          if (current !== generation) return;
          throw new Error(rejectionMessage(error));
        }
      } finally {
        if (current === generation) {
          speaking = false;
          detach();
          cut = null;
        }
      }
    },

    /**
     * The talk-over path. The shell plays the reply, hears the room through the
     * same microphone with its own voice cancelled out, and stops when the user
     * speaks. A `speech://barge-in` event and the command's own `bargedIn`
     * result both mean the same thing; whichever arrives first settles the call.
     */
    async speakInterruptible(segments, options?: SpeechSpeakOptions) {
      const prepared = segments.filter((segment) => segment.trim() !== "");
      detach();
      settleCut(false);
      const current = ++generation;
      speaking = prepared.length > 0;
      if (!speaking || commands.interruptible === null) {
        // Nothing to say, or a shell with no talk-over path: the caller falls
        // back to `speak` rather than pretending the microphone was open.
        requestStop();
        return false;
      }
      if (refusal !== null) {
        speaking = false;
        throw new Error(refusal);
      }

      let barged = false;
      const stopped = new Promise<boolean>((resolve) => {
        cut = (value) => resolve(value);
      });

      /** State report for this reply; released with the barge-in listener. */
      let stateRelease: (() => void) | null = null;
      const releaseBoth =
        (barge: () => void): (() => void) =>
        () => {
          barge();
          const currentRelease = stateRelease;
          stateRelease = null;
          currentRelease?.();
        };

      try {
        if (commands.events) {
          const stateHandle = await listen(STATE_EVENT, (payload) => {
            if (current !== generation) return;
            const state = payload as Partial<SpeechState> | null;
            if (state?.speaking === true) {
              speaking = true;
              announceStarted(current);
              announceSegment(state.segment);
            }
          });
          if (current !== generation) {
            stateHandle();
            return barged;
          }
          stateRelease = stateHandle;
          release = stateHandle;
        }
        const handle = await listen(BARGE_IN_EVENT, () => {
          if (current !== generation) return;
          barged = true;
          speaking = false;
          settleCut(true);
        });
        if (current !== generation) {
          handle();
          const leftover = stateRelease;
          stateRelease = null;
          leftover?.();
          return barged;
        }
        release = releaseBoth(handle);

        // The voice rides along exactly as it does on `speak`, so a reply that
        // is cut and resumed by a barge-in keeps the chosen voice and engine.
        // Every desktop turn decodes locally with bundled Whisper, so the
        // interruptible reply sends no transcription choice or proxy.
        const answer = invoke(commands.interruptible, {
          segments: prepared,
          ...voiceFields(options)
        }).then(
          (value) => value as { bargedIn?: unknown } | null,
          (error: unknown) => {
            throw error;
          }
        );

        const outcome = await Promise.race([
          answer.then((value) => ({ answered: true as const, value })),
          stopped.then((value) => ({ answered: false as const, value }))
        ]);

        if (outcome.answered) {
          if (current === generation) refusal = null;
          return outcome.value?.bargedIn === true;
        }
        // A stop or a second reply cut this one. The cut itself is not a
        // talk-over: only the shell's barge-in event says the user spoke.
        return outcome.value;
      } catch (error) {
        if (current !== generation) return barged;
        throw new Error(rejectionMessage(error));
      } finally {
        if (current === generation) {
          speaking = false;
          detach();
          cut = null;
        }
      }
    },

    stop() {
      generation += 1;
      speaking = false;
      // The stop is put on the wire first; the caller waiting on the cut reply
      // is released after it. Whether the shell answers its own stop is the
      // shell's business.
      requestStop();
      settleCut(false);
      detach();
    },

    isSpeaking() {
      return speaking;
    }
  };

  /**
   * One reply, opened once and fed as its sentences arrive.
   *
   * This is the difference between the shell and a platform engine: the job
   * stays open across the whole reply, so the second sentence is already being
   * synthesised while the first plays. Nothing here batches: a push is put on
   * the wire in order, and `close` is what asks the shell to settle.
   *
   * The transport's own generation guard makes a push after a stop, a newer
   * reply or a close a no-op, so a segment that arrives late can never enter a
   * job that is no longer playing. `close` races the shell's answer against the
   * port's stop, exactly as `speak` does, so a barge-in never waits for audio
   * that has already been cut.
   */
  const openStream = async (
    first: readonly string[],
    options: SpeechSpeakOptions | undefined,
    interruptible: boolean
  ): Promise<SpeechReplyStream> => {
    const openCommand = interruptible ? commands.openInterruptible : commands.open;
    const closeCommand = interruptible ? commands.closeInterruptible : commands.close;
    if (openCommand === null || closeCommand === null || commands.push === null) {
      // A shell that cannot stream is not asked to: the caller falls back to
      // its per-segment `speak`, which is what that shell has always done.
      throw new Error(UNSUPPORTED);
    }
    if (refusal !== null) {
      throw new Error(refusal);
    }

    detach();
    settleCut(false);
    const current = ++generation;
    speaking = true;

    let streamId: number | null = null;
    /** No further pushes: closed by `close`, or retired by a stop. */
    let closed = false;
    /**
     * Whether the shell announced a segment starting to play. Held across the
     * whole reply: one started segment is enough to know the device had it.
     */
    let heard = false;
    /** Segment progress listeners and the latest started segment index. */
    const segmentListeners = new Set<(segment: number) => void>();
    let lastSegment: number | null = null;
    /** The first push that failed, reported when the reply closes. */
    let failure: unknown = null;
    /** Pushes are serialised, so a fast stream cannot overtake a slow one. */
    let chain: Promise<void> = Promise.resolve();
    let releaseClose: (barged: boolean) => void = () => {};
    const stopped = new Promise<boolean>((resolve) => {
      releaseClose = resolve;
    });
    cut = (barged) => releaseClose(barged);

    try {
      if (commands.events) {
        // Subscribed before the open, so a state event that arrives immediately
        // still finds a listener.
        const handle = await listen(STATE_EVENT, (payload) => {
          if (current !== generation) return;
          const state = payload as Partial<SpeechState> | null;
          if (typeof state?.speaking === "boolean") {
            speaking = state.speaking;
            // The shell only announces a segment once the device has taken its
            // first frame, which is the one fact a silent reply lacks.
            if (state.speaking) {
              heard = true;
              announceStarted(current);
              if (typeof state.segment === "number" && Number.isFinite(state.segment)) {
                lastSegment = state.segment;
                for (const listener of [...segmentListeners]) listener(lastSegment);
              }
            }
          }
        });
        if (current !== generation) {
          handle();
          throw new Error("speech-stream-cancelled");
        }
        release = handle;
      }

      const opened = await invoke(openCommand, voiceFields(options));
      if (typeof opened !== "number" || !Number.isFinite(opened)) {
        throw new Error("speech_open returned no stream");
      }
      streamId = opened;

      if (current !== generation) {
        // A stop retired this stream while it was opening. The shell's job is
        // closed at once rather than left waiting for text that never comes.
        void invoke(closeCommand, { stream: streamId }).catch(() => undefined);
        throw new Error("speech-stream-cancelled");
      }
    } catch (error) {
      if (current === generation) {
        speaking = false;
        detach();
        cut = null;
        generation += 1;
      }
      throw new Error(rejectionMessage(error));
    }

    /** Releases the listener and settles the flag once the reply is over. */
    const finish = (): void => {
      if (current !== generation) return;
      speaking = false;
      detach();
      cut = null;
    };

    let closing: Promise<boolean> | null = null;
    const close = (): Promise<boolean> => {
      if (closing !== null) return closing;
      closed = true;
      closing = (async (): Promise<boolean> => {
        // Every queued push reaches the shell before the close does.
        await chain;
        if (current !== generation) return false;
        if (failure !== null) {
          // A push failed, but the native job still exists. Closing it is what
          // releases the shell's worker and, on desktop, tells the live gate
          // the reply is over; skipping it would leave the mode deaf. The
          // original push failure is still the error the caller sees.
          try {
            await invoke(closeCommand, { stream: streamId });
          } catch {
            // The push failure is the report; the shell has no louder one.
          }
          finish();
          throw new Error(rejectionMessage(failure));
        }

        const answer = invoke(closeCommand, { stream: streamId }).then((value) => {
          const outcome = value as { bargedIn?: unknown } | null;
          return interruptible && outcome?.bargedIn === true;
        });
        const outcome = await Promise.race([
          answer.then((value) => ({ answered: true as const, value })),
          stopped.then((value) => ({ answered: false as const, value }))
        ]);
        if (outcome.answered) {
          if (current === generation) refusal = null;
          finish();
          return outcome.value;
        }
        // A stop or a newer reply retired this one. Its cut is not a talk-over
        // unless the shell's own close said so.
        if (current === generation) finish();
        return outcome.value;
      })();
      return closing;
    };

    const stream: SpeechReplyStream = {
      push(segments) {
        const prepared = segments.filter((segment) => segment.trim() !== "");
        if (prepared.length === 0) return;
        if (closed || current !== generation || streamId === null) return;
        const id = streamId;
        chain = chain
          .then(() => invoke(commands.push as string, { stream: id, segments: prepared }))
          .then(
            () => undefined,
            (error: unknown) => {
              // Held for `close`: a push that fails is the reply's failure, but
              // it must not surface as an unhandled rejection mid-reply.
              if (failure === null) failure = error;
            }
          );
      },
      close,
      heard() {
        return heard;
      },
      subscribeSegment(listener) {
        if (current !== generation) return () => {};
        segmentListeners.add(listener);
        if (lastSegment !== null) listener(lastSegment);
        return () => {
          segmentListeners.delete(listener);
        };
      },
      stop() {
        if (closed) return;
        // The port's own stop is what silences the shell and settles `close`.
        output.stop();
      }
    };

    // The segments the caller opened with are the job's first text. They travel
    // through the same serialised push, so they cannot overtake a later one.
    stream.push(first);
    return stream;
  };

  // Only a transport with playback state reports the first frame. A platform
  // voice engine has no event to report it with, so the caller must be able to
  // see that and keep its old queue-time rule rather than waiting forever.
  if (commands.events) {
    output.subscribeStarted = (listener) => {
      startListeners.add(listener);
      return () => {
        startListeners.delete(listener);
      };
    };
    output.subscribeSegment = (listener) => {
      segmentListeners.add(listener);
      return () => {
        segmentListeners.delete(listener);
      };
    };
  }

  // A platform voice engine has no render reference, so the method is not
  // offered at all: a caller must be able to see that this shell cannot hear a
  // talk-over, not discover it by trying and failing.
  if (commands.interruptible === null) delete output.speakInterruptible;

  // Streaming belongs to the shell that keeps a speech job open between
  // segments. A platform transport leaves these undefined, and the loop keeps
  // its per-segment path rather than a transport faking a stream it cannot
  // hold.
  if (commands.open !== null) {
    output.openReply = (first, options) => openStream(first, options, false);
  }
  if (commands.openInterruptible !== null) {
    output.openInterruptibleReply = (first, options) => openStream(first, options, true);
  }

  // Availability decides whether this shell actually has a render reference.
  // A one-way shell must stop advertising the interruptible methods, not leave
  // the caller to discover the refusal by trying them.
  const savedSpeakInterruptible = output.speakInterruptible;
  const savedOpenInterruptible = output.openInterruptibleReply;
  applyInterruptible = (answer: SpeechAvailabilityAnswer): void => {
    if (commands.interruptible === null) return;
    if (!answer.available) {
      interruptibleCapability = false;
    } else if (typeof answer.interruptible === "boolean") {
      interruptibleCapability = answer.interruptible;
    }
    if (interruptibleCapability === false) {
      delete output.speakInterruptible;
      delete output.openInterruptibleReply;
    } else if (answer.available && answer.interruptible === true) {
      if (savedSpeakInterruptible !== undefined) {
        output.speakInterruptible = savedSpeakInterruptible;
      }
      if (savedOpenInterruptible !== undefined) {
        output.openInterruptibleReply = savedOpenInterruptible;
      }
    }
  };

  return output;
}
