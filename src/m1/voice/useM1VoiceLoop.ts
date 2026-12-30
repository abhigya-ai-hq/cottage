/**
 * Giving the hands-free loop a place in the chat.
 *
 * ## What this is
 *
 * {@link createVoiceLoop} is the state machine of one spoken mode: dictation
 * opens once, the words settle into turns, the reply is spoken as it streams,
 * and the microphone the mode holds stays open across all of it. It knows
 * nothing about React, Tauri, or where a message goes. {@link useM1VoiceLoop} is the piece that supplies those: the
 * app's one dictation engine, the shell's voice — the bundled engine on desktop,
 * the cloud voice or platform engine on Android, the platform engine on iOS — the chat's send, a clock, and the
 * lifecycle that ends the mode whenever the conversation it belongs to is over.
 *
 * ## Why the surface owns the exits
 *
 * The loop ends a turn; it does not end a mode. A mode is a promise that the
 * microphone is open only while the reader asked for it, so this hook closes it
 * on every exit the loop cannot see: the stop control, a conversation switch,
 * sign-out, a hidden page (Android pauses the capture and returns to it), a
 * failed turn, and the component going away. Each one is idempotent, because
 * `stop()` on a mode that is already off does nothing.
 *
 * ## Why the speaker is wrapped
 *
 * The loop awaits `speak` and relies on a stop settling it — `voiceLoop.ts`
 * says so. The speech port promises a stop that silences the voice, not one
 * that settles a pending `speak`: the native adapter resolves its call when the
 * shell answers, and a stop need not make the shell answer. Rather than widen
 * the port, {@link settlingSpeech} is the surface's side of the bargain, so the
 * loop's pump cannot wait forever on an utterance that was already cut.
 *
 * ## Privacy
 *
 * Everything here is on the device: the bundled voice produces the audio and
 * the dictation shell decodes the microphone locally. This module never opens a
 * socket. It also never invents speech of its own: fillers come from
 * `voiceFillers.ts` and the loop speaks them through the shell's filler path, so
 * a canned phrase can neither overlap the reply nor decide the engine it uses.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { capabilityFor, type Realm } from "@/platform/capabilities";
import { contractRealm, createPlatform } from "@/platform/platform";
import type { SpeechOutput, SpeechSpeakOptions } from "@/ports/speech";
import { hasTauriRuntime, supportsBundledSpeech } from "@/utils/platform";
import { useDictation, dictationEngine, type DictationEngine } from "../dictation";
import { stopReadAloud } from "../voice";
import { spokenHighlight } from "../spoken/highlight";
import { createBundledSpeakerOptions, storedBundledVoice } from "./bundledSpeaker";
import { createLoopSpeechOutput } from "./loopSpeech";
import { VoiceTurnRefused } from "./refusal";
import { VOICE_START_REFUSALS, voiceStartRefusal, voiceTurnFailure } from "./voiceCopy";
import {
  appendReplyDelta,
  discardReply,
  EMPTY_VOICE_TRANSCRIPT,
  nextVoiceTranscript,
  settleReply,
  type M1VoiceTranscriptState
} from "./useM1VoiceTranscript";
import {
  createVoiceLoop,
  VoiceLoopSilentReply,
  VoiceLoopDeviceLost,
  VoiceLoopTranscriptionFailed,
  type VoiceLoop,
  type VoiceLoopHandlers,
  type VoiceLoopSpeech,
  type VoiceLoopState,
  type VoiceLoopTurnContext
} from "../voiceLoop";
import type { VoiceCheckpointStore } from "./continuation";

/** Why voice mode did not start, or why it ended without the reader asking. */
export const VOICE_SPEECH_MISSING =
  "Voice mode needs the on-device voice, and this device doesn't have it.";
export const VOICE_MIC_MISSING =
  "Voice mode needs the microphone, and this device doesn't have it.";
export const VOICE_TURN_FAILED = "Cottage couldn't finish that turn. Voice mode is off.";
/**
 * The mode's one capture could not stay open. Voice mode cannot fall back to a
 * capture per turn without pretending the call is still listening, so it ends
 * and says why.
 */
export const VOICE_CAPTURE_LOST = "The microphone stopped, so voice mode is off.";
/**
 * The shell has no render reference, so it cannot hear the reader while it
 * speaks: `dictation_live_start` refuses rather than opening a microphone its
 * own reply would deafen. Voice mode cannot be the two-way call it is without
 * that reference, so it says so instead of starting a one-way mode.
 */
export const VOICE_NO_RENDER_REFERENCE: string = VOICE_START_REFUSALS["no-render-reference"];
/**
 * The reply was on the sheet and nothing was audible: the voice never started
 * on this device, or the shell could not play it. Saying so beats drawing
 * `Listening` over a line nobody heard.
 */
export const VOICE_SILENT =
  "Cottage wrote the reply but couldn't play it aloud. Check the media volume, then start voice mode again.";
/**
 * The reply lost its audio output route (Bluetooth disconnected, headphones
 * unplugged, speaker switch) before or while it played. Volume was not the
 * cause, so the sentence names the output change instead of the volume.
 */
export const VOICE_DEVICE_LOST =
  "The audio output changed or disconnected, so the reply couldn't finish playing. Check the connection, then start voice mode again.";
/**
 * A spoken turn refused because the previous prompt is still unanswered. The
 * turn was never attempted, so it must not borrow the failure sentence.
 */
export const VOICE_TURN_PENDING =
  "The last reply is still on its way. Voice mode is off until it arrives.";

/** Re-exported for the surfaces that already import it from here. */
export { VoiceTurnRefused } from "./refusal";

/**
 * The contract realm this build is running on, or `null` for a shell this tree
 * does not ship.
 *
 * Resolved through the composition root's own platform picker rather than a
 * second set of detectors, so the gate cannot disagree with the realm whose
 * adapters the app actually built. A shell whose platform has not settled
 * answers `null`; the gate below reads that as "no cell, no control" instead of
 * borrowing another realm's answer.
 */
export function voiceChatRealm(): Realm | null {
  return contractRealm(createPlatform().realm);
}

/**
 * The two facts the phone gate reads, injectable so a test can answer them
 * without a Tauri webview or a real recogniser. Production reads both from the
 * running shell: the runtime marker, and the dictation engine's own flag.
 */
export interface VoiceChatPhoneShell {
  /** Whether this build is a Tauri webview. Defaults to the runtime marker. */
  readonly tauriRuntime?: () => boolean;
  /** Whether the app's dictation engine streams. Defaults to the shared engine. */
  readonly streaming?: () => boolean;
  /**
   * Whether the app's dictation engine holds one capture for the whole mode.
   * Desktop does; both phones keep the OS recogniser, which streams per turn.
   * Defaults to the shared engine.
   */
  readonly live?: () => boolean;
}

/**
 * Whether this build's shell has both halves of the loop, asked synchronously
 * because the entry control is drawn or not drawn, never probed.
 *
 * Desktop needs the bundled voice: a loop that hears you but cannot answer is
 * not a conversation. A phone shell either streams per turn (iOS, through the OS
 * recogniser) or holds one capture for the whole mode (Android, through the
 * microphone foreground service), and speaks through the platform engine or
 * cloud voice on Android and `AVSpeechSynthesizer` on iOS. Both transports ship
 * with the phone webview, so the dictation engine's
 * own answer is the report. Reading it builds the app's one engine, which the
 * composer builds anyway; a build whose platform has not settled answers `null`
 * and draws nothing. A phone realm with no Tauri runtime is not a shell at all,
 * so it draws nothing either. A phone with no on-device voice is not a broken
 * build: `start` asks the speaker at the press and the bar says why, exactly as
 * the desktop gate does for a missing bundle.
 */
export function voiceChatShell(realm: Realm, phone: VoiceChatPhoneShell = {}): boolean | null {
  try {
    if (realm === "desktop") return supportsBundledSpeech();
    if (realm === "ios" || realm === "android") {
      const runtime = phone.tauriRuntime ?? hasTauriRuntime;
      // Short-circuited on purpose: a build with no runtime has no engine to
      // ask, so the shared engine is not built just to answer this.
      if (!runtime()) return false;
      const streaming = phone.streaming ?? (() => dictationEngine().streaming);
      if (streaming()) return true;
      // Android holds one capture for the whole call rather than streaming a
      // session per turn; that engine has no `startStream` to report.
      const live = phone.live ?? (() => dictationEngine().live);
      return live();
    }
  } catch {
    return null;
  }
  return false;
}

/**
 * Whether this build offers voice chat at all.
 *
 * The contract row is the product answer; the shell is the mechanism the mode
 * runs on. The surface reads this realm's cell and this shell's own engines, so
 * a realm the matrix calls absent never reaches the mode, and neither does a
 * build without the voice, because a loop that can listen but not answer is not
 * a conversation.
 */
export function voiceChatAvailable(
  realm: Realm | null = voiceChatRealm(),
  shell: (realm: Realm) => boolean | null = voiceChatShell
): boolean {
  if (realm === null) return false;
  if (capabilityFor("speech.voiceChat", realm).state === "absent") return false;
  try {
    return shell(realm) === true;
  } catch {
    return false;
  }
}

/**
 * Whether a hidden page keeps voice mode on instead of ending it.
 *
 * Android does: its voice mode opens one OS recogniser session per turn, and
 * launching another app — a device action such as setting an alarm, the
 * dialer, maps — hides the webview while the reader is still in the call.
 * Hiding pauses only the active capture and returning to the page reopens it;
 * ending the mode there would quit hands-free mode for an action that was
 * part of the conversation. Desktop windows and iOS still end on a hidden
 * surface.
 */
export function voiceModeKeepsBackground(realm?: Realm | null): boolean {
  try {
    return (realm === undefined ? voiceChatRealm() : realm) === "android";
  } catch {
    return false;
  }
}

/**
 * The loop's view of the speaker, with the settle the port does not promise.
 *
 * A `stop` silences the voice and settles whatever the loop is still awaiting.
 * The port's own promise keeps running underneath; its result is ignored
 * because the utterance it belonged to is no longer the current one, and its
 * rejection is caught so a stopped reply cannot surface as an unhandled one.
 *
 * The port is read through `readPort` on every call rather than captured, so a
 * caller that supplies a fresh port object on each render keeps one wrapper,
 * one loop, and one live mode. `canHear` is the shell's own answer to whether a
 * talk-over can be detected at all; when it is false the interruptible path is
 * not offered, so a muted mode or a platform voice engine never pretends to
 * hear one. `speakOptions` is resolved on every call too: it is where the
 * stored bundled voice is read, so a choice made while the mode runs applies to
 * the next reply without rebuilding the loop, and both `speak` and
 * `speakInterruptible` carry it to the port.
 */
export function settlingSpeech(
  readPort: () => SpeechOutput,
  canHear: () => boolean = () => true,
  speakOptions: () => Promise<SpeechSpeakOptions> = async () => ({})
): VoiceLoopSpeech {
  /** Bumped by a stop, so a result from a cut utterance writes nothing. */
  let generation = 0;
  /**
   * Bumped by every call. Resolving the speaker is an await, and a stop or a
   * newer batch during it retires the utterance before it reaches the port.
   */
  let calls = 0;
  /**
   * The one utterance the loop is waiting on. The loop speaks one batch at a
   * time, so a single slot mirrors the port's own "a second reply replaces the
   * first" rule.
   */
  let pending: {
    readonly generation: number;
    /** Whether this slot is a filler, which a silence retires on its own. */
    readonly filler: boolean;
    /** Settles one utterance: `true` only when the user talked over it. */
    readonly resolve: (barged: boolean) => void;
    readonly reject: (error: unknown) => void;
  } | null = null;
  /**
   * Whether a filler phrase may still be sounding on the port. A port that
   * shares one transport between fillers and replies reports playback state
   * without saying which utterance it belongs to, so its start report is
   * suppressed while a filler owns the speaker: the reply's start must be the
   * reply's, never the filler's own.
   */
  let fillerActive = false;
  /**
   * Identifies the filler phrase that may still be sounding on the port, or
   * zero when none is. Unlike `fillerActive` this survives a reply taking the
   * transport, so the first-frame stop can still silence a separate filler
   * path; a port without one is stopped before the reply takes the shared one.
   */
  let soundingFiller = 0;
  let nextFiller = 0;

  /** Reports one utterance's real result, if it is still the current one. */
  const settle = (current: number, barged: boolean, error?: unknown): void => {
    if (pending === null || pending.generation !== current) return;
    const utterance = pending;
    pending = null;
    if (error === undefined) utterance.resolve(barged);
    else utterance.reject(error);
  };

  /** Stops a filler on a port that has no separate filler stop method. */
  const stopSharedFiller = (port: SpeechOutput): void => {
    if (soundingFiller === 0) return;
    soundingFiller = 0;
    try {
      port.stop();
    } catch {
      // A speaker that refuses to stop is already silent.
    }
    // The shared stop already ended the filler: retire its pending slot so a
    // later first-frame stop cannot call the shared stop on the reply.
    if (pending !== null && pending.filler) {
      calls += 1;
      settle(pending.generation, false);
    }
  };

  const speech: VoiceLoopSpeech = {
    availability: () => readPort().availability(),

    /**
     * A silent reply is a reported failure only where the port says so. This is
     * read from the port when the loop asks, not copied when the wrapper is
     * built, so the phone's answer survives the one place the loop and the
     * shell's speaker are joined.
     */
    get reportSilentReply(): boolean {
      return readPort().reportSilentReply === true;
    },

    /**
     * Warms the shell's voice before the mode's first reply. The port's own
     * fire-and-forget rule is kept: a warm-up that fails is the reply's failure
     * to report, not a start failure.
     */
    prewarm() {
      try {
        readPort().prewarm?.();
      } catch {
        // Nothing to report: the reply that needs the voice reports itself.
      }
    },

    /**
     * Only a shell that cancels its own playback against a render reference can
     * hear the user over the reply. A port that reports its capability answers
     * directly: a shell whose availability says no render reference is one-way
     * even before its methods are retracted. Ports that predate the report fall
     * back to whether `speakInterruptible` exists, so their behaviour is
     * unchanged. A muted mode answers false too: its microphone is off, and a
     * talk-over path would open the one capture a privacy pause exists to close.
     */
    interruptible() {
      if (!canHear()) return false;
      const port = readPort();
      if (port.interruptible !== undefined) return port.interruptible();
      return typeof port.speakInterruptible === "function";
    },

    speak(segments) {
      const port = readPort();
      // A second utterance replaces the first, as the port itself does.
      if (pending !== null) settle(pending.generation, false);

      const current = generation;
      const token = ++calls;
      /** Writes only while this call still owns the slot. */
      const settleOurs = (error?: unknown): void => {
        if (token !== calls || current !== generation) return;
        fillerActive = false;
        settle(current, false, error);
      };
      return new Promise<void>((resolve, reject) => {
        pending = { generation: current, filler: false, resolve: () => resolve(), reject };
        void speakOptions().then(
          (options) => {
            // A stop, or a newer batch, retired this utterance while the
            // speaker was being resolved: it must never reach the port.
            if (token !== calls || current !== generation) return;
            // The reply takes the speaker from any playing filler. From here
            // the port's start report is the reply's own. A port with no
            // separate filler stop shares one transport, so silence the old
            // phrase before the reply starts rather than let them overlap.
            fillerActive = false;
            if (soundingFiller !== 0 && port.stopFiller === undefined) stopSharedFiller(port);
            let started: Promise<void>;
            try {
              started = Promise.resolve(port.speak(segments, options));
            } catch (error) {
              settleOurs(error);
              return;
            }
            started.then(
              () => settleOurs(),
              (error: unknown) => settleOurs(error ?? new Error("speech failed"))
            );
          },
          (error: unknown) => settleOurs(error)
        );
      });
    },

    /**
     * A filler speaks on the shell's own filler path, when it has one. The
     * stored voice is resolved exactly as it is for a reply, because the phrase
     * should sound like the reply it covers — but it still never decides the
     * reply's engine.
     */
    speakFiller(segments) {
      const port = readPort();
      if (pending !== null) settle(pending.generation, false);

      const current = generation;
      const token = ++calls;
      /** Writes only while this call still owns the slot. */
      const settleOurs = (error?: unknown): void => {
        if (token !== calls || current !== generation) return;
        fillerActive = false;
        settle(current, false, error);
      };
      return new Promise<void>((resolve, reject) => {
        pending = { generation: current, filler: true, resolve: () => resolve(), reject };
        void speakOptions().then(
          (options) => {
            if (token !== calls || current !== generation) return;
            // The filler owns the speaker until a reply starts or it stops.
            const sounding = (nextFiller += 1);
            soundingFiller = sounding;
            fillerActive = true;
            const clearSounding = (): void => {
              if (soundingFiller === sounding) soundingFiller = 0;
            };
            let started: Promise<void>;
            try {
              started =
                port.speakFiller !== undefined
                  ? port.speakFiller(segments, options)
                  : port.speak(segments, options);
            } catch (error) {
              clearSounding();
              settleOurs(error);
              return;
            }
            started.then(
              () => {
                clearSounding();
                settleOurs();
              },
              (error: unknown) => {
                clearSounding();
                settleOurs(error ?? new Error("speech failed"));
              }
            );
          },
          (error: unknown) => settleOurs(error)
        );
      });
    },

    stopFiller() {
      const hadFiller =
        fillerActive || soundingFiller !== 0 || (pending !== null && pending.filler);
      const sounding = soundingFiller !== 0;
      fillerActive = false;
      soundingFiller = 0;
      const port = readPort();
      if (hadFiller) {
        try {
          // Ending the phrase must not bump the generation the mode uses: a
          // filler is retired by its own run, not by the mode's stop.
          if (port.stopFiller !== undefined) port.stopFiller();
          // A shared transport's stop would cut the reply that already owns
          // it. Such a port was silenced before the reply took the transport;
          // only a still-pending filler has no reply to protect here.
          else if (sounding || pending === null || pending.filler) port.stop();
        } catch {
          // A speaker that refuses to stop is already silent.
        }
      }
      // Retire a filler that is still resolving its voice, so a silenced phrase
      // cannot start after the reply it was covering. Only a filler is retired:
      // the loop silences fillers before it asks for a reply's first batch.
      if (pending !== null && pending.filler) {
        calls += 1;
        settle(pending.generation, false);
      }
    },

    speakInterruptible(segments) {
      const port = readPort();
      const run = port.speakInterruptible;
      if (run === undefined) return Promise.resolve(false);
      if (pending !== null) settle(pending.generation, false);

      const current = generation;
      const token = ++calls;
      /** Writes only while this call still owns the slot. */
      const settleOurs = (barged: boolean, error?: unknown): void => {
        if (token !== calls || current !== generation) return;
        fillerActive = false;
        settle(current, barged, error);
      };
      return new Promise<boolean>((resolve, reject) => {
        pending = { generation: current, filler: false, resolve, reject };
        void speakOptions().then(
          (options) => {
            // A stop, or a newer batch, retired this utterance while the
            // speaker was being resolved: it must never reach the port.
            if (token !== calls || current !== generation) return;
            fillerActive = false;
            if (soundingFiller !== 0 && port.stopFiller === undefined) stopSharedFiller(port);
            let started: Promise<boolean>;
            try {
              started = Promise.resolve(run.call(port, segments, options));
            } catch (error) {
              settleOurs(false, error);
              return;
            }
            started.then(
              (barged) => settleOurs(barged === true),
              (error: unknown) => settleOurs(false, error ?? new Error("speech failed"))
            );
          },
          (error: unknown) => settleOurs(false, error)
        );
      });
    },

    stop() {
      generation += 1;
      fillerActive = false;
      soundingFiller = 0;
      try {
        readPort().stop();
      } catch {
        // A speaker that refuses to stop is already silent.
      }
      // The port was told to stop; whether it answers is its business. The
      // loop's wait ends here. A stop is a cut, not the user talking over it.
      if (pending !== null) settle(pending.generation, false);
    },

    isSpeaking() {
      return readPort().isSpeaking();
    }
  };

  /**
   * Streaming is offered only where the port offers it. The method is absent
   * otherwise, so the loop keeps its per-segment path there instead of meeting
   * an unsupported call at the first sentence. The stored voice is resolved
   * before the job opens, exactly as it is for a batch, and a stop during that
   * resolution retires the open so no job is created for a reply that ended.
   */
  if (typeof readPort().subscribeStarted === "function") {
    // The shell's real playback start is forwarded through the wrapper, so the
    // loop hears the first frame on the same port it speaks through. A filler
    // sounds on that same port on shells without a separate filler path, and
    // its playback state is not the reply's start: only a reply's report passes.
    speech.subscribeStarted = (listener) => {
      const port = readPort();
      if (port.subscribeStarted === undefined) return () => {};
      return port.subscribeStarted(() => {
        if (fillerActive) return;
        listener();
      });
    };
  }
  if (typeof readPort().openReply === "function") {
    speech.openReply = async (first: readonly string[], options?: SpeechSpeakOptions) => {
      const port = readPort();
      if (port.openReply === undefined) throw new Error("unsupported");
      const current = generation;
      const resolved = await speakOptions();
      if (current !== generation) throw new Error("speech-stream-cancelled");
      // The reply opens its own job, replacing any playing filler on this port.
      fillerActive = false;
      if (soundingFiller !== 0 && port.stopFiller === undefined) stopSharedFiller(port);
      return port.openReply(first, { ...resolved, ...options });
    };
  }
  if (typeof readPort().openInterruptibleReply === "function") {
    speech.openInterruptibleReply = async (
      first: readonly string[],
      options?: SpeechSpeakOptions
    ) => {
      const port = readPort();
      if (port.openInterruptibleReply === undefined) throw new Error("unsupported");
      const current = generation;
      const resolved = await speakOptions();
      if (current !== generation) throw new Error("speech-stream-cancelled");
      fillerActive = false;
      if (soundingFiller !== 0 && port.stopFiller === undefined) stopSharedFiller(port);
      return port.openInterruptibleReply(first, { ...resolved, ...options });
    };
  }

  return speech;
}

/** The devices voice mode listens and speaks through. */
export interface M1VoiceDevices {
  /** Test seam: the dictation engine. The live app uses its one engine. */
  readonly dictation?: DictationEngine;
  /** Test seam: the speaker. The live app uses the shell's speech adapter. */
  readonly speech?: SpeechOutput | null;
  /**
   * Test seam: the shell's own speaker, built when no `speech` is handed over.
   * The live app builds {@link createLoopSpeechOutput}, which is the bundle on
   * desktop and Android and the platform plugin on iOS; this stands in for a
   * shell a test cannot detect.
   */
  readonly shellSpeech?: () => SpeechOutput;
  /**
   * Test seam: the stored bundled voice name. The live app reads the
   * preference, so the reply and its fillers speak with the chosen voice.
   */
  readonly readSpeaker?: () => string | null;
  /**
   * Test seam: a level reader that overrides the engine's own subscription.
   * The live app reads the level from the engine the loop holds the microphone
   * on; this stands in for a shell the test cannot build.
   */
  readonly level?: (() => number | null) | undefined;
}

export interface M1VoiceLoopOptions extends M1VoiceDevices {
  /** Whether this build ships voice chat. False makes every control inert. */
  readonly enabled: boolean;
  /** The chat's send, with the loop's handlers and optional one-turn context. */
  readonly send: (
    text: string,
    handlers: VoiceLoopHandlers,
    context?: VoiceLoopTurnContext
  ) => Promise<void>;
  /**
   * Generates one short spoken check-in after a long listening silence. The
   * loop asks only after a continuous silent stretch, aborts the request when
   * the reader speaks, mutes, or ends the mode, and shows and speaks the reply
   * without sending or storing a chat turn. Absent means the mode never speaks
   * unprompted.
   */
  readonly checkIn?: (signal: AbortSignal) => Promise<string>;
  /** The conversation the mode belongs to; a switch to another ends it. */
  readonly conversationId?: string | null;
  /**
   * Shared per-conversation cut-reply checkpoints. Optional: the loop creates
   * its own store when omitted; the chat passes one so typed sends and the
   * voice bar consume the same checkpoints.
   */
  readonly checkpoints?: VoiceCheckpointStore;
  /** The session is live. Signing out ends the mode. */
  readonly signedIn?: boolean;
  /** The chat reported a failed turn. A failure ends the mode. */
  readonly failed?: boolean;
  /** Test seam: the clock the fillers wait on. */
  readonly now?: () => number;
  /** Test seam: schedules a filler and returns its canceller. */
  readonly setTimer?: (ms: number, run: () => void) => () => void;
  /**
   * Test seam: whether a hidden page keeps the mode on and pauses only the
   * capture. Defaults to {@link voiceModeKeepsBackground}.
   */
  readonly keepInBackground?: boolean;
}

/** What the composer's bar needs, and nothing it does not. */
export interface M1VoiceLoopHandle {
  readonly state: VoiceLoopState;
  readonly active: boolean;
  /** Why voice mode is not running, or `null`. */
  readonly error: string | null;
  /** Whether the mode is on with its microphone off. */
  readonly muted: boolean;
  /**
   * The microphone's last measured level in `0..1` while this mode holds a
   * session, or `null` when the shell has measured nothing. The surface draws
   * a wave only from a number here, so a shell that cannot measure keeps the
   * resting ring rather than a wave on a timer.
   */
  readonly level: () => number | null;
  /**
   * What the sheet reads: the words the microphone heard and the reply they
   * caused, in the order those things happened. It is cleared when a mode
   * starts, and the settled lines stay after the reply and the mode end.
   */
  readonly transcript: M1VoiceTranscriptState;
  readonly start: () => Promise<void>;
  readonly stop: () => Promise<void>;
  readonly interrupt: () => Promise<void>;
  /** Turns the microphone off without ending the mode, or back on. */
  readonly toggleMute: () => Promise<void>;
}

/** The browser's timer, as the loop's `setTimer`. */
function defaultSetTimer(ms: number, run: () => void): () => void {
  const timer = setTimeout(run, ms);
  return () => {
    clearTimeout(timer);
  };
}

export function useM1VoiceLoop(options: M1VoiceLoopOptions): M1VoiceLoopHandle {
  const { engine } = useDictation(options.dictation ?? dictationEngine());
  const [state, setState] = useState<VoiceLoopState>("off");
  const [error, setError] = useState<string | null>(null);
  /**
   * Whether the mode is on with its microphone off. A muted mode keeps the
   * conversation, the orb and the composer: only the capture stops, and the
   * loop's next listen is held closed until the reader turns it back on.
   */
  const [muted, setMuted] = useState(false);
  const mutedRef = useRef(false);
  /**
   * The sheet's two speakers. The loop is the only writer: it forwards the
   * dictation events and the reply deltas in the order it reads them, so an
   * interruption cannot draw the reply above the words that caused it.
   */
  const [transcript, setTranscript] = useState<M1VoiceTranscriptState>(EMPTY_VOICE_TRANSCRIPT);

  const sendRef = useRef(options.send);
  sendRef.current = options.send;
  const checkInRef = useRef(options.checkIn);
  checkInRef.current = options.checkIn;
  const hasCheckIn = options.checkIn !== undefined;
  /**
   * The conversation the loop's cut checkpoints belong to. Updated in the
   * switch effect below, after the stop has captured the chat being left, so
   * a mid-reply cut is never keyed to the chat the user switched to.
   */
  const conversationRef = useRef(options.conversationId ?? null);
  const engineRef = useRef(engine);
  engineRef.current = engine;
  const loopRef = useRef<VoiceLoop | null>(null);
  /**
   * Whether the loop's own start already said why it ended. A refusal that
   * carries its own sentence — a call without its notification — sets the bar
   * from `onError`, and the start path's fallback for a microphone that never
   * opened must not replace it with a sentence about hardware the reader has.
   */
  const startReported = useRef(false);
  /**
   * Whether this hook paused the capture because the page was hidden, so a
   * return to the page reopens it without touching a mute the reader chose.
   */
  const autoPausedRef = useRef(false);
  /** Serializes a hide and the return that can land before the mute settles. */
  const backgroundTaskRef = useRef<Promise<void>>(Promise.resolve());
  /**
   * The release for the dictation session this mode holds. Voice mode is one
   * taker of the one machine: while it runs, the composer hears nothing it could
   * type into the draft, and it is handed back when the mode ends. Without this
   * the composer's listener runs first on the shell's final event and takes the
   * words, so the loop is sent silence.
   */
  const claimRef = useRef<(() => void) | null>(null);
  /**
   * The microphone's last measured level, held for as long as the claim is.
   * The engine publishes up to about sixty samples a second on the desktop;
   * holding the last one in a ref keeps that rate off React's render path, and
   * the surface's own spring reads it once a frame.
   */
  const levelRef = useRef<number | null>(null);
  /** The engine's level subscription, dropped with the claim that opened it. */
  const levelUnsubRef = useRef<(() => void) | null>(null);

  /**
   * Takes the microphone for the mode, once per run. Held through every await a
   * start can be cancelled inside, so a composer press cannot steal it back
   * mid-start.
   *
   * The level is subscribed here, at the same moment, because it belongs to the
   * session: the engine tells the surface holding the microphone and nobody
   * else. A shell with no level member is never subscribed to, and its orb keeps
   * the resting ring; a port whose subscription never fires keeps the resting
   * ring too.
   */
  const takeDictation = useCallback((): void => {
    if (claimRef.current !== null) return;
    claimRef.current = engineRef.current.claim("voice");
    levelRef.current = null;
    levelUnsubRef.current =
      engineRef.current.subscribeLevel?.((level) => {
        // A muted mode has no open microphone, so a sample that still arrives
        // is not a measurement of anything the reader can see.
        levelRef.current =
          mutedRef.current || !Number.isFinite(level) ? null : Math.min(1, Math.max(0, level));
      }, "voice") ?? null;
  }, []);

  /** Hands the microphone back; the composer is the taker again. */
  const releaseDictation = useCallback((): void => {
    const release = claimRef.current;
    claimRef.current = null;
    // The wave goes with the microphone: a level left behind would draw sound
    // over a session this surface no longer holds.
    levelUnsubRef.current?.();
    levelUnsubRef.current = null;
    levelRef.current = null;
    release?.();
  }, []);

  /**
   * The sentence for the engine's own refusal, read from the one record the
   * engine keeps of why it opened nothing.
   *
   * A start that fails without a code — the loop's own `microphone did not
   * open` guard, a surface that never asked — is the one case the microphone
   * sentence describes, because at that point nothing named a cause.
   */
  const refusalSentence = useCallback((): string => {
    const code = engineRef.current.snapshot().error;
    return code === null ? VOICE_MIC_MISSING : voiceStartRefusal(code);
  }, []);

  /** The level the orb draws from, stable so a render cannot restart the frame. */
  const readLevel = useCallback((): number | null => levelRef.current, []);

  /**
   * Bumped by every start attempt and every exit. An await inside `start()`
   * reads it again before it opens a microphone, so a press that outlives its
   * surface cannot leave one open with no control to close it.
   */
  const startGeneration = useRef(0);

  /**
   * One speaker, whichever the loop and its fillers use. Read-aloud owns the
   * platform voice on its own path, so this is created only where the mode can
   * actually run; a build without the capability resolves `null` and never
   * touches the speaker.
   *
   * The wrapper is keyed to the capability alone: the port it reads is looked
   * up on every call, so a caller that hands over a fresh port object on each
   * render cannot recreate the loop and stop the mode underneath itself.
   */
  const speechPort = useRef(options.speech);
  speechPort.current = options.speech;
  /**
   * The shell's own speaker, built once on first use: the bundled engine on
   * desktop and Android, the platform engine on iOS, and a refusal on a build
   * with no synthesiser. {@link createLoopSpeechOutput} is where a phone's
   * bundle is chosen over its `TextToSpeech` plugin.
   */
  const shellSpeech = useRef<SpeechOutput | null>(null);
  /**
   * The stored bundled voice name, read through a ref so a caller that hands
   * over a fresh reader on each render does not rebuild the wrapper.
   */
  const speakerName = useRef(options.readSpeaker ?? storedBundledVoice);
  speakerName.current = options.readSpeaker ?? storedBundledVoice;
  /** The shell's speaker, built once: the live app's own router, or a test's. */
  const buildShellSpeech = useRef(options.shellSpeech ?? createLoopSpeechOutput);
  const speech = useMemo(() => {
    if (!options.enabled) return null;
    const readPort = (): SpeechOutput => {
      const given = speechPort.current;
      if (given !== undefined && given !== null) return given;
      shellSpeech.current ??= buildShellSpeech.current();
      return shellSpeech.current;
    };
    // The same choice read-aloud honours: one stored name, resolved against the
    // table the speaking port reports, so a chosen voice speaks the reply and
    // the fillers that cover it rather than only the read-aloud surface.
    return settlingSpeech(
      readPort,
      // A muted mode has no microphone to talk over, whatever the shell can do.
      () => !mutedRef.current,
      createBundledSpeakerOptions(readPort, () => speakerName.current())
    );
  }, [options.enabled]);

  const loop = useMemo(() => {
    if (!options.enabled || speech === null) return null;

    return createVoiceLoop({
      dictation: {
        start: async () => {
          const engine = engineRef.current;
          // A muted mode does not open a microphone. The surface says so in
          // words, so this is not the fake `Listening` the phase check below
          // exists to catch: it is a mode whose input the reader turned off.
          if (mutedRef.current) return;
          // Desktop holds one capture for the whole mode. A phone recogniser
          // ends its own session at the final result, so there the capture is
          // opened per turn by design.
          if (engine.live) await engine.startLive?.("voice");
          else await engine.startStreaming("voice");
          // Belt and braces for an engine that answers without opening: the
          // phase is the only visible proof of a session, and a surface that
          // says `Listening` over a closed microphone is the one state this
          // mode must never report.
          if (engine.snapshot().phase !== "recording") {
            throw new Error("voice: microphone did not open");
          }
        },
        // The engine answers `null` when it heard nothing; the loop reads that
        // as an empty transcript and listens again rather than sending silence.
        // A decode of silence is not nothing — Whisper returns a marker such as
        // `[BLANK_AUDIO]` — so the transcript becomes a turn here, at the one
        // boundary that can hand words to the model, and a marker becomes the
        // empty answer the loop already knows how to handle.
        startTalkOver: async () => {
          const engine = engineRef.current;
          if (mutedRef.current) return;
          if (engine.startTalkOver === undefined) {
            throw new Error("voice: talk-over capture is unavailable");
          }
          await engine.startTalkOver("voice");
          if (engine.snapshot().phase !== "recording") {
            throw new Error("voice: microphone did not open");
          }
        },
        cancel: async () => {
          const engine = engineRef.current;
          if (engine.live) await engine.stopLive?.("voice");
          else engine.cancelStreaming("voice");
        },
        // The privacy pause. A live session pauses its capture and resumes the
        // same one; a phone recogniser closes.
        pause: engineRef.current.live
          ? async () => {
              await engineRef.current.pauseLive?.("voice");
            }
          : undefined,
        resume: engineRef.current.live
          ? async () => {
              await engineRef.current.resumeLive?.("voice");
            }
          : undefined,
        // The capture the engine actually holds, asked rather than remembered.
        // The loop announces `listening` only from this answer, so a mute that
        // closed the session cannot be papered over by a flag the loop set.
        capture: () => engineRef.current.snapshot().phase === "recording",
        // The phone recognisers end their session at the final, so a final that
        // heard nothing leaves no capture behind and the mode reopens, paced.
        // The desktop window survives its finals; there the mode keeps the
        // capture it started with and silence never counts against it.
        endsOnFinal: () => engineRef.current.endsOnFinal === true,
        subscribe: (listener) => engineRef.current.subscribeTranscript(listener, "voice"),
        subscribeTurnError: (listener) =>
          engineRef.current.subscribeTurnError?.(listener, "voice") ?? (() => {})
      },
      speech,
      send: (text, handlers, context) => sendRef.current(text, handlers, context),
      ...(hasCheckIn
        ? {
            checkIn: (signal: AbortSignal) => checkInRef.current?.(signal) ?? Promise.resolve("")
          }
        : {}),
      conversationId: () => conversationRef.current,
      checkpoints: options.checkpoints,
      // The sheet is fed here, not by a second subscription: the loop has just
      // decided whether a final is a new turn (and may have cut a reply), so
      // this call order is the order the two speakers' lines must keep.
      onHeard: (event) => {
        // The next turn's events are the reader back in the call: the prior
        // turn's transcription error is no longer the current sentence.
        setError(null);
        setTranscript((previous) => nextVoiceTranscript(previous, event));
      },
      onReplyDelta: (delta) => {
        setTranscript((previous) => appendReplyDelta(previous, delta));
      },
      onReplyDone: () => {
        setTranscript((previous) => settleReply(previous));
      },
      onReplyFailed: () => {
        setTranscript((previous) => discardReply(previous));
      },
      onSpoken: (word) => {
        spokenHighlight.setWord("voice", word);
      },
      onSpokenEnd: () => {
        spokenHighlight.end("voice");
      },
      onError: (error) => {
        // One turn could not be transcribed while the capture stayed open. The
        // mode is still listening: show the real reason and let the reader try
        // again instead of tearing voice mode down.
        if (error instanceof VoiceLoopTranscriptionFailed) {
          setError(voiceTurnFailure(error.code));
          return;
        }
        // The turn failed, or the reply could not be spoken. Voice mode is not
        // something the reader should have to notice is still listening, so the
        // mode ends and says why. A refusal that never sent anything carries its
        // own sentence: it did not fail.
        startReported.current = true;
        setError(
          error instanceof VoiceTurnRefused
            ? error.message
            : error instanceof VoiceLoopDeviceLost
              ? VOICE_DEVICE_LOST
              : error instanceof VoiceLoopSilentReply
                ? VOICE_SILENT
                : VOICE_TURN_FAILED
        );
        void loopRef.current?.stop();
        // The loop stopped itself rather than through the hook's exit, so the
        // claim is released here: the microphone is free the moment the mode is,
        // whatever path ended it.
        releaseDictation();
      },
      now: options.now ?? Date.now,
      setTimer: options.setTimer ?? defaultSetTimer
    });
  }, [
    options.enabled,
    options.now,
    options.setTimer,
    options.checkpoints,
    hasCheckIn,
    speech,
    releaseDictation
  ]);

  /** Ends the mode from the surface's own exits; idempotent when already off. */
  const stop = useCallback(async (): Promise<void> => {
    // Every exit retires a start that is still in flight. Without this, a press
    // followed by a switch or an unmount lets the probe answer afterwards and
    // open a microphone nobody owns.
    startGeneration.current += 1;
    setError(null);
    autoPausedRef.current = false;
    // A new mode always starts with its microphone on: mute is a state of this
    // run, not a preference that outlives it.
    mutedRef.current = false;
    setMuted(false);
    await loopRef.current?.stop();
    // The mode is over, so the microphone goes back to the composer.
    releaseDictation();
  }, [releaseDictation]);

  useEffect(() => {
    if (loop === null) return;
    loopRef.current = loop;
    // The mode's one capture can fail while the call runs — the device is
    // unplugged, the engine refuses to reopen after a pause. Reopening per turn
    // would be a `Listening` over nothing, so the mode ends and says why.
    const release = engineRef.current.subscribeLiveError?.(() => {
      setError(VOICE_CAPTURE_LOST);
      void loopRef.current?.stop();
      releaseDictation();
    }, "voice");
    const detach = loop.subscribe((next) => {
      setState(next);
      // Every way to `off` is one way: a stop the reader asked for, a stop the
      // hook took, and the loop's own ends (a microphone that would not open
      // when the mode took over a capture from the speaker). The loop's own
      // ends never reach `onError`, so the claim is released here rather than
      // on one callback: a claim left behind mutes the composer's Dictate for
      // the rest of the session.
      if (next === "off") {
        spokenHighlight.end("voice");
        releaseDictation();
        // The mode is over, so its microphone is not off-with-the-mode: the
        // next press starts with an open one.
        mutedRef.current = false;
        setMuted(false);
      }
    });
    setState(loop.state());
    return () => {
      release?.();
      detach();
      // The surface going away is the mode's last exit: a mode is never a
      // background task, so the microphone closes with it. The bump retires any
      // start still waiting on the shell, before the loop can be told to stop.
      startGeneration.current += 1;
      void loop.stop();
      spokenHighlight.end("voice");
      // The engine outlives this hook; a claim left behind would mute the
      // composer's dictation for the rest of the session, and a level left
      // behind would wave over a session nobody holds.
      releaseDictation();
      loopRef.current = null;
    };
  }, [loop, releaseDictation]);

  const start = useCallback(async (): Promise<void> => {
    const running = loopRef.current;
    // No capability, no mode. This is the whole gate: nothing is drawn and
    // nothing can start on a realm the contract calls absent.
    if (running === null) return;

    // This start owns the loop until another start, a stop, or the surface
    // going away retires it. Each await below is a window in which that can
    // happen, so each one is followed by a check.
    const generation = (startGeneration.current += 1);
    const cancelled = (): boolean => startGeneration.current !== generation;

    setError(null);
    // This start owns the reason until it answers: a refusal reported from
    // inside the loop's start is the one the bar shows.
    startReported.current = false;
    // Read aloud owns the speaker too. The mode takes it rather than reading a
    // reply twice through two paths.
    stopReadAloud();

    // Availability is asked at the press, not at mount: a device can gain or
    // lose its voice between turns, and a stale answer would start a silent
    // conversation.
    let answer: { available: boolean; reason: string | null };
    try {
      answer = await speechAvailability(speech);
    } catch {
      answer = { available: false, reason: null };
    }
    if (cancelled()) {
      // A newer start, a stop, or the unmount retired this run before the mode
      // took anything: there is no claim to hand back.
      return;
    }
    if (!answer.available) {
      // No voice, no mode, and the microphone was never taken: a dictation
      // running in the composer keeps running.
      setError(VOICE_SPEECH_MISSING);
      return;
    }

    // The mode takes the microphone only once it knows it can answer. The claim
    // is what keeps the composer from hearing the words of this turn; it is
    // held through the awaits below so a cancelled start cannot leave the
    // composer half-owning a session the loop opened. Claiming ends a session
    // the composer opened, because a session belongs to the surface that
    // opened it — the words it already typed stay in the draft.
    takeDictation();

    // A new mode reads from its own first word. The previous call's settled
    // lines are not this call's conversation.
    setTranscript(EMPTY_VOICE_TRANSCRIPT);

    await running.start();
    if (cancelled()) {
      // The surface that asked is gone, and its cleanup ran while the loop was
      // still `off`, which made its own stop a no-op. The microphone may have
      // opened after that, so it is closed here.
      if (running.state() !== "off") await running.stop();
      return;
    }

    // The loop asks the dictation engine to open; a shell that refuses answers
    // without throwing, so the only proof the microphone is live is the
    // engine's own phase. Claiming to listen with nothing behind it is the one
    // outcome a hands-free mode must not have.
    if (running.state() === "off") {
      // The loop gave up before the engine could report: the press did nothing
      // and the reader is owed a reason rather than a silent control. A refusal
      // that carries its own sentence already said why (the notification the
      // phone call needs), so only an unreported start reaches this fallback,
      // and it names the refusal the engine recorded — never the microphone the
      // reader does have.
      if (!startReported.current) setError(refusalSentence());
      startReported.current = false;
      releaseDictation();
      return;
    }
    if (engineRef.current.snapshot().phase !== "recording") {
      // The engine refused the one capture. The refusal is the reason the mode
      // is off, so the sentence is the engine's own code, not a guess about the
      // hardware.
      setError(refusalSentence());
      await running.stop();
      releaseDictation();
    }
  }, [speech, takeDictation, releaseDictation, refusalSentence]);

  const interrupt = useCallback(async (): Promise<void> => {
    setError(null);
    await loopRef.current?.interrupt();
  }, []);

  /**
   * Turns the microphone off without ending the mode, or back on.
   *
   * The pause is one fact about this call, held by the loop rather than by the
   * control: muting closes whichever capture is open — on the desktop that
   * includes the one the reply's playback holds — and unmuting opens one
   * exactly once. While a reply owns the floor the capture comes back on the
   * mode's next listen, and only then does the mode say it is listening. A
   * shell that refuses that open ends the mode with the microphone sentence
   * rather than leaving a `Listening` orb over nothing.
   */
  const toggleMute = useCallback(async (): Promise<void> => {
    const running = loopRef.current;
    if (running === null) return;

    if (mutedRef.current) {
      mutedRef.current = false;
      setMuted(false);
      try {
        await running.unmute();
      } catch {
        // No session opened, so the loop has already ended. The surface says
        // why, using the same engine refusal the start path reads.
        await stop();
        setError(refusalSentence());
      }
      return;
    }

    mutedRef.current = true;
    setMuted(true);
    // A closed microphone has no level: the wave stops with the capture rather
    // than on the last sample before the press.
    levelRef.current = null;
    await running.mute();
  }, [stop, refusalSentence]);

  // A switch to another conversation ends the mode. Creating one from the first
  // hands-free send is not a switch: the turn that made it is still arriving.
  const conversation = options.conversationId ?? null;
  const previousConversation = useRef(conversation);
  useEffect(() => {
    const from = previousConversation.current;
    previousConversation.current = conversation;
    if (from === conversation) return;
    if (from === null) {
      // The first hands-free send created this chat; the reply is still coming.
      conversationRef.current = conversation;
      return;
    }
    // Stop while the ref still names the chat being left: the loop runs its
    // synchronous cut capture before its first await, so the checkpoint lands
    // under the old conversation and the new chat never offers to continue it.
    const pending = stop();
    conversationRef.current = conversation;
    void pending;
  }, [conversation, stop]);

  // A failed turn already has its own note in the transcript. The mode ends so
  // nothing reopens the microphone behind that note.
  const failed = options.failed === true;
  useEffect(() => {
    if (!failed) return;
    void stop();
  }, [failed, stop]);

  // Signing out is not a conversation any more. The chat surface unmounts, but
  // the hook lives above that branch, so the exit is explicit here.
  const signedIn = options.signedIn !== false;
  useEffect(() => {
    if (signedIn) return;
    void stop();
  }, [signedIn, stop]);

  // Android keeps the mode across a hidden page: hiding pauses the capture
  // and returning reopens it, so a device action that launches another app
  // (setting an alarm, the dialer, maps) does not quit hands-free mode. A mute
  // the reader chose stays muted on return. Every other shell still ends the
  // mode when the page is hidden.
  const keepsBackground = options.keepInBackground ?? voiceModeKeepsBackground();
  useEffect(() => {
    // Read through the global, not the bare name: a test or a shell without a
    // document asks this hook the same question.
    const view = (globalThis as { readonly document?: Document }).document;
    if (view === undefined) return;
    const queue = (task: () => Promise<void> | void): void => {
      backgroundTaskRef.current = backgroundTaskRef.current.then(task).catch(() => {});
    };
    const onVisibility = (): void => {
      if (view.visibilityState === "hidden") {
        if (!keepsBackground) {
          void stop();
          return;
        }
        const running = loopRef.current;
        if (
          autoPausedRef.current ||
          mutedRef.current ||
          running === null ||
          running.state() === "off"
        ) {
          return;
        }
        // A system permission prompt hides the page while the microphone is
        // still opening. Pausing there would cancel the very start the prompt
        // belongs to, leaving the refusal to be reported as missing hardware.
        // The start is allowed to finish or report its own refusal.
        if (engineRef.current.snapshot().phase === "starting") return;
        autoPausedRef.current = true;
        // A closed microphone has no level: the wave stops with the capture.
        levelRef.current = null;
        queue(() => loopRef.current?.mute());
        return;
      }
      if (view.visibilityState !== "visible" || !keepsBackground || !autoPausedRef.current) {
        return;
      }
      autoPausedRef.current = false;
      queue(async () => {
        const running = loopRef.current;
        if (running === null || running.state() === "off") return;
        try {
          await running.unmute();
        } catch {
          await stop();
          setError(refusalSentence());
        }
      });
    };
    view.addEventListener("visibilitychange", onVisibility);
    return () => {
      view.removeEventListener("visibilitychange", onVisibility);
      autoPausedRef.current = false;
    };
  }, [keepsBackground, refusalSentence, stop]);

  return {
    state,
    active: state !== "off",
    error,
    muted,
    level: readLevel,
    transcript,
    start,
    stop,
    interrupt,
    toggleMute
  };
}

/** The speaker's answer, read through the port without a second copy of it. */
function speechAvailability(
  speech: VoiceLoopSpeech | null
): Promise<{ available: boolean; reason: string | null }> {
  return speech === null
    ? Promise.resolve({ available: false, reason: null })
    : speech.availability();
}
