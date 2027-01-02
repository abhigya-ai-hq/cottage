/**
 * Read-aloud through the shell's speech engines, with the bundled voice first.
 *
 * The Android System WebView in the shipped shell has no `speechSynthesis`
 * (`typeof speechSynthesis === "undefined"`), so the browser adapter cannot
 * speak there. This adapter stands in for it behind the same
 * {@link ReadAloudSynth} port: the engine still segments a reply, still asks
 * for a voice, and still fires `onend` or `onerror`, while the text goes to a
 * Rust command on the device.
 *
 * Android has no bundled voice: the app's own `speech_*` commands, the ones
 * desktop registers, speak every sentence through the sealed model service on a
 * phone, and `speech_available` answers whether that service can be reached
 * rather than whether a model loaded. The engine is chosen once per reply, on
 * its first sentence, and kept until the reply stops or ends. Everything else
 * uses the platform's `TextToSpeech` engine through the app's `tts_*` commands,
 * exactly as before: a page in another language, a reply in a script the
 * service's voices cannot pronounce, a build that cannot name the service, or
 * a reply that began before the service answered all use the platform voice for
 * the whole reply. A service reply whose audio cannot play (a device with no
 * usable audio output) finishes the rest of that reply on the platform voice
 * rather than switching speaker again.
 *
 * No voice is advertised until an engine verifies one. The app's voice is
 * advertised only when `speech_available` says the sealed service can be
 * reached, and only on an English page. The platform voice is advertised only
 * when the engine reports one whose `isNetworkConnectionRequired` is false. If
 * neither can speak, the voice list stays empty and the engine reports its
 * existing refusal instead of a voice that could send the reply away.
 */

import { createBundledSpeechOutput } from "@/adapters/native/speech";
import { defaultInvoke, type Invoke } from "@/platform/invoke";
import type { SpeechOutput } from "@/ports/speech";
import { isAndroid } from "@/utils/platform";
import { M1_PROXY_URL } from "./config";
import type { ReadAloudSynth, ReadAloudUtteranceLike, ReadAloudVoiceLike } from "./voice";

const VOICE_NAME = "Phone voice";

/**
 * The voice the app's own speech transport is presented as. On Android that
 * transport is the sealed model service, so the voice is not local: every
 * sentence leaves the device. `appVoice` marks it for the read-aloud gate, which
 * admits it because the reply already came from that service.
 */
const APP_VOICE_NAME = "Cottage voice";

/**
 * The one language the app voice reads, mirroring
 * `BUNDLED_READ_ALOUD_LANGUAGE` in `./voice`: the English page is the one the
 * service voice is offered on.
 */
const APP_VOICE_LANGUAGE = "en";

/**
 * Scripts the bundled voice's English text front end cannot pronounce. A page
 * may be English while a reply quotes another script; that reply goes to the
 * platform engine rather than being spelled with English phonemes. This mirrors
 * `bundledSpeechReads` in `./voice`, which is not imported here because that
 * module imports this one.
 */
const NON_LATIN_SCRIPT =
  /[\p{Script=Han}\p{Script=Arabic}\p{Script=Cyrillic}\p{Script=Devanagari}\p{Script=Hangul}\p{Script=Thai}]/u;

const NO_VOICES: readonly ReadAloudVoiceLike[] = Object.freeze([]);

/** Test seams: the detector, the command bridge and the clock. */
export interface NativeTtsDeps {
  readonly android?: () => boolean;
  readonly invoke?: Invoke;
  readonly now?: () => number;
  /**
   * The bundled engine, or `null` for a build without one. Production resolves
   * the app's own `speech_*` commands on Android; a test hands over a fake, and
   * anything else resolves `null`.
   */
  readonly bundled?: () => SpeechOutput | null;
  /** The page's language, as `navigator.language` reports it. */
  readonly language?: () => string;
  /**
   * The proxy the cloud voice is sent through. Production resolves it from the
   * same build value the chat surface uses; a test hands over its own. The
   * shell that reads the command treats it as the origin the webview named.
   */
  readonly proxyUrl?: string;
}

const REPROBE_MS = 5_000;

/** A failed engine is re-probed less and less often, capped at one minute. */
const RETRY_DELAYS_MS = [5_000, 30_000, 60_000] as const;

interface NativeTtsStatus {
  readonly available: boolean;
  readonly language: string | null;
}

interface BundledStatus {
  readonly available: boolean;
  readonly reason: string | null;
}

/** The engine's confirmed state; anything malformed is unavailable. */
function parseStatus(value: unknown): NativeTtsStatus {
  if (typeof value !== "object" || value === null) {
    return { available: false, language: null };
  }
  const record = value as { readonly available?: unknown; readonly language?: unknown };
  return {
    available: record.available === true,
    language: typeof record.language === "string" && record.language !== "" ? record.language : null
  };
}

/**
 * A native rejection is already a stable `tts-*` code; anything else is generic.
 * The speech port wraps shell rejections in an `Error`, so its message is read
 * the same way as a bare code.
 */
function errorCode(error: unknown): string {
  const code = typeof error === "string" ? error : error instanceof Error ? error.message : "";
  // A pause, stop or teardown is this engine's own doing, not a failure to
  // announce, and a resolved speak would chain the next segment in the
  // background.
  if (code === "tts-cancelled" || code === "tts-interrupted") return "interrupted";
  const lower = code.toLowerCase();
  if (
    lower.includes("usage_denied") ||
    lower.includes("plan_required") ||
    lower.includes("plan-required") ||
    lower.includes("entitlement_required")
  ) {
    return "tts-plan-required";
  }
  if (lower.includes("usage_sink_unavailable")) return "tts-unavailable";
  return code.startsWith("tts-") ? code : "tts-failed";
}

/** The browser's own content language, as a voice-matching hint. */
function platformLanguage(): string {
  const navigatorLike = (globalThis as { readonly navigator?: { readonly language?: string } })
    .navigator;
  return navigatorLike?.language ?? "en";
}

/** `en_US` and `EN-us` both read as `en`. */
function primarySubtag(language: string): string {
  return language.trim().toLowerCase().replace(/_/g, "-").split("-")[0] ?? "";
}

/**
 * The platform engine as a synthesiser, or `null` off Android or when the
 * platform probe throws. The engine calls this once through
 * {@link createPlatformSynth}, so `speak` and `cancel` share one generation
 * counter.
 */
export function nativeTtsSynth(deps: NativeTtsDeps = {}): ReadAloudSynth | null {
  let android: boolean;
  try {
    android = (deps.android ?? isAndroid)();
  } catch {
    return null;
  }
  if (!android) return null;

  const invoke = deps.invoke ?? defaultInvoke;
  const now = deps.now ?? Date.now;
  const language = deps.language ?? platformLanguage;
  const listeners = new Set<() => void>();
  let status: NativeTtsStatus | null = null;
  let voices: readonly ReadAloudVoiceLike[] = NO_VOICES;
  /**
   * Bumped by every utterance and by cancel. A late native result carries an
   * older number and fires nothing, which keeps a stopped reply stopped.
   */
  let generation = 0;
  /** A stop in flight; the next speak waits for it so it cannot kill it. */
  let stopping: Promise<void> | null = null;
  let probing = false;
  let lastProbe = 0;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let retryStep = 0;

  /**
   * The app's own speech transport, resolved once. On Android those commands
   * speak through the sealed model service, not a bundle. Off the shipped
   * Android shell there is none: tests and other builds get `null` unless they
   * hand one over, so nothing here reaches for a command a shell does not
   * answer.
   */
  const resolveBundled =
    deps.bundled ??
    (() =>
      isAndroid()
        ? createBundledSpeechOutput({ invoke, proxyUrl: deps.proxyUrl ?? M1_PROXY_URL })
        : null);
  let bundled: SpeechOutput | null = null;
  try {
    bundled = resolveBundled();
  } catch {
    bundled = null;
  }
  /** The bundle's answer, or `null` while it has not given one. */
  let bundledStatus: BundledStatus | null = null;
  let probingBundled = false;
  /**
   * The engine this reply speaks with. Decided when its first sentence starts
   * and kept until the reply ends, so a probe that answers between two
   * sentences, or a bundled sentence that fails to play, cannot change the
   * speaker halfway through. `cancel` ends the reply, so the next one decides
   * again from the answer it has by then.
   */
  let replyEngine: "bundled" | "platform" | null = null;
  /** Whether the utterance now playing went to the bundled engine. */
  let bundledActive = false;
  /** Detaches the whole-reply segment listener when that reply ends or stops. */
  let detachBundledSegments: (() => void) | null = null;

  const bundledAvailable = (): boolean => bundled !== null && bundledStatus?.available === true;

  /** Whether the page is English, the one language the app voice speaks. */
  const englishPage = (): boolean => {
    try {
      return primarySubtag(language()) === APP_VOICE_LANGUAGE;
    } catch {
      return false;
    }
  };

  /** Whether the app voice can read this reply, on this page. */
  const appVoiceSpeaks = (text: string): boolean =>
    bundledAvailable() && englishPage() && text.trim() !== "" && !NON_LATIN_SCRIPT.test(text);

  const clearRetry = (): void => {
    retryStep = 0;
    if (retryTimer !== null) {
      clearTimeout(retryTimer);
      retryTimer = null;
    }
  };

  /**
   * A quiet screen may regain a voice without another render. Retry on a timer
   * instead of waiting for `getVoices()`, and let the listener publish the
   * answer through `onVoicesChanged`. The delay backs off so an Android device
   * with no usable voice is not probed every five seconds forever.
   */
  const scheduleRetry = (): void => {
    if (retryTimer !== null || voices.length > 0) return;
    const delay = RETRY_DELAYS_MS[Math.min(retryStep, RETRY_DELAYS_MS.length - 1)];
    retryStep += 1;
    retryTimer = setTimeout(() => {
      retryTimer = null;
      probe();
    }, delay);
    (retryTimer as unknown as { unref?: () => void }).unref?.();
  };

  /**
   * The one voice list the control reads. The app voice wins on an English page
   * because it is the engine a reply is actually spoken by; every other page
   * keeps the platform's own voice, which is what it uses.
   */
  const publish = (): void => {
    if (bundledAvailable() && englishPage()) {
      voices = Object.freeze([
        Object.freeze({
          name: APP_VOICE_NAME,
          lang: APP_VOICE_LANGUAGE,
          localService: false,
          appVoice: true
        })
      ]);
    } else if (status?.available === true && status.language !== null) {
      voices = Object.freeze([
        Object.freeze({ name: VOICE_NAME, lang: status.language, localService: true })
      ]);
    } else {
      voices = NO_VOICES;
    }
    if (voices.length > 0) clearRetry();
    else scheduleRetry();
    for (const listener of [...listeners]) listener();
  };

  const publishStatus = (next: NativeTtsStatus): void => {
    status = next;
    publish();
  };

  const probe = (): void => {
    if (probing) return;
    probing = true;
    lastProbe = now();
    const settle = (next: NativeTtsStatus): void => {
      probing = false;
      publishStatus(next);
    };
    try {
      invoke("tts_status", {}).then(
        (value) => settle(parseStatus(value)),
        () => settle({ available: false, language: null })
      );
    } catch {
      settle({ available: false, language: null });
    }
  };

  /**
   * Asks the bundle once whether it can speak. A missing model or a refused
   * runtime does not appear halfway through a session, so a negative answer is
   * not retried; a failed call is one the control recovers from on the next
   * reply because `speak` asks for the bundled voice only after this answered.
   */
  const probeBundled = (): void => {
    if (bundled === null || probingBundled) return;
    probingBundled = true;
    const settle = (next: BundledStatus): void => {
      probingBundled = false;
      bundledStatus = next;
      publish();
    };
    try {
      Promise.resolve(bundled.availability()).then(
        (answer) => settle({ available: answer.available === true, reason: answer.reason }),
        () => settle({ available: false, reason: "failed" })
      );
    } catch {
      settle({ available: false, reason: "failed" });
    }
  };

  /** A transient failure is retried when the engine asks for voices again. */
  const maybeProbe = (): void => {
    if (probing || status?.available === true) return;
    if (status === null || now() - lastProbe >= REPROBE_MS) probe();
  };

  const sendStop = (): Promise<void> => {
    try {
      return invoke("tts_stop", {}).then(
        () => undefined,
        () => undefined
      );
    } catch {
      return Promise.resolve();
    }
  };

  probe();
  probeBundled();

  return {
    createUtterance(text) {
      return {
        text,
        lang: status?.language ?? "",
        voice: null,
        rate: 1,
        onstart: null,
        onboundary: null,
        onend: null,
        onerror: null
      };
    },
    speak(utterance: ReadAloudUtteranceLike) {
      detachBundledSegments?.();
      detachBundledSegments = null;
      const current = ++generation;
      if (utterance.text.trim() === "") {
        utterance.onerror?.({ error: "tts-invalid" });
        return;
      }
      const run = async (): Promise<void> => {
        if (stopping !== null) await stopping;
        if (current !== generation) return;

        const engine = bundled;
        if (replyEngine === null) {
          // The one decision for this reply: the answer that has landed, the
          // page, and the first sentence's script. Every later sentence reuses
          // it, so a late `speech_available` cannot switch the voice.
          replyEngine = engine !== null && appVoiceSpeaks(utterance.text) ? "bundled" : "platform";
        }
        let started = false;
        const announceStart = (): void => {
          if (started || current !== generation) return;
          started = true;
          utterance.onstart?.();
        };
        if (replyEngine === "bundled" && engine !== null) {
          try {
            bundledActive = true;
            announceStart();
            await engine.speak([utterance.text]);
            if (current === generation) {
              bundledActive = false;
              utterance.onend?.();
            }
            return;
          } catch {
            if (current === generation) bundledActive = false;
            // A stop replaced this reply: the shell's cancellation is that
            // stop, not a failure to report, and it must not be handed to the
            // platform engine afterwards.
            if (current !== generation) return;
            // The device could not play the bundle's audio (no output, a
            // stream that died). The rest of the reply stays on the platform
            // voice: it fell back once, so it finishes there rather than
            // switching speaker again on the next sentence.
            replyEngine = "platform";
          }
        }

        try {
          announceStart();
          await invoke("tts_speak", { text: utterance.text, rate: utterance.rate });
          if (current === generation) utterance.onend?.();
        } catch (error) {
          if (current === generation) utterance.onerror?.({ error: errorCode(error) });
        }
      };
      void run();
    },
    speakReply(utterances) {
      const first = utterances[0];
      const last = utterances[utterances.length - 1];
      if (first === undefined || last === undefined) return;
      detachBundledSegments?.();
      detachBundledSegments = null;
      const current = ++generation;
      const run = async (): Promise<void> => {
        if (stopping !== null) await stopping;
        if (current !== generation) return;

        const engine = bundled;
        if (replyEngine === null) {
          replyEngine = engine !== null && appVoiceSpeaks(first.text) ? "bundled" : "platform";
        }
        if (replyEngine === "bundled" && engine !== null) {
          const started = new Set<number>();
          const announceStart = (index: number): void => {
            if (current !== generation) return;
            if (!Number.isInteger(index) || index < 0 || index >= utterances.length) return;
            if (started.has(index)) return;
            started.add(index);
            utterances[index].onstart?.();
          };
          let detachSegments: (() => void) | null = null;
          try {
            bundledActive = true;
            detachSegments = engine.subscribeSegment?.((segment) => announceStart(segment)) ?? null;
            detachBundledSegments = detachSegments;
            announceStart(0);
            await engine.speak(utterances.map((utterance) => utterance.text));
            if (current === generation) {
              bundledActive = false;
              last.onend?.();
            }
            detachSegments?.();
            if (detachBundledSegments === detachSegments) detachBundledSegments = null;
            return;
          } catch (error) {
            detachSegments?.();
            if (detachBundledSegments === detachSegments) detachBundledSegments = null;
            if (current === generation) bundledActive = false;
            // A stop replaced this reply: the shell's cancellation is that
            // stop, not a failure to report.
            if (current !== generation) return;
            // One call is the whole reply, so audio may already have played
            // before this failure. Replaying the list on the platform voice
            // would repeat an already-spoken prefix, so report the failure and
            // end the reply. The platform voice is only used when the bundle
            // was absent or refused before the reply started (below).
            last.onerror?.({ error: errorCode(error) });
            return;
          }
        }

        // The reply started on the platform voice: chain tts_speak sentence by
        // sentence, since the platform command speaks one text per call.
        for (const utterance of utterances) {
          if (current !== generation) return;
          utterance.onstart?.();
          if (current !== generation) return;
          try {
            await invoke("tts_speak", { text: utterance.text, rate: utterance.rate });
          } catch (error) {
            if (current === generation) {
              utterance.onerror?.({ error: errorCode(error) });
            }
            return;
          }
          if (current !== generation) return;
        }
        if (current === generation) last.onend?.();
      };
      void run();
    },
    cancel() {
      generation += 1;
      detachBundledSegments?.();
      detachBundledSegments = null;
      // The reply this choice belonged to is over, so the next press decides
      // again instead of inheriting a stale engine.
      replyEngine = null;
      if (bundledActive) {
        bundledActive = false;
        try {
          bundled?.stop();
        } catch {
          // A shell that refuses to stop has nothing left to play.
        }
      }
      const request = sendStop();
      stopping = request;
      void request.finally(() => {
        if (stopping === request) stopping = null;
      });
    },
    getVoices() {
      if (voices.length === 0) maybeProbe();
      return voices;
    },
    onVoicesChanged(listener) {
      listeners.add(listener);
      // A status that landed before the engine attached still settles it, so a
      // negative answer never leaves availability at `pending`.
      if (status !== null || bundledStatus !== null) listener();
      return () => {
        listeners.delete(listener);
      };
    }
  };
}
