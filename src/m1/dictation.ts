/**
 * Dictation.
 *
 * ## What this is
 *
 * The input half of voice. {@link createDictation} drives the desktop shell's
 * capture and recognition commands; the words come back as text and the
 * composer inserts them as a draft. The phone shells reach the OS recogniser
 * through the dictation plugin, which exposes the same four calls one namespace
 * over. The browser build has no dictation — its remaining routes are recorded
 * in `docs/voice.md`.
 *
 * ## Privacy
 *
 * Desktop voice mode and composer dictation read every settled utterance with
 * the bundled Whisper model on this device, exactly as `docs/voice-input.md`
 * describes. Audio is never written to disk and never leaves the machine. Both
 * phone plugins use the OS recogniser with on-device mode required; there is no
 * service fallback. The composer's engine gate is the shell's own answer — the
 * bundle's model on desktop and the OS recognition support on phones — so a
 * build with none offers no mic rather than a remote one.
 *
 * ## State
 *
 * One document has one dictation, so there is one engine: a second start while
 * one is running is refused, and a send stops both dictation and read-aloud
 * before it hands a message off.
 *
 * ## Streaming
 *
 * Every shell streams: committed words arrive through
 * {@link DictationEngine.subscribeTranscript} while the user speaks, and the
 * final transcript settles the tail when they stop. The shell owns the audio and
 * sends only words over `dictation://transcript`. The phone shells pass the OS
 * recogniser's partial revisions through the same event and let the OS decide
 * when speech ended. Desktop emits settled words when a turn ends.
 *
 * A shell can end its session before the client does: the phone recognisers do,
 * at their final result. The port says so with
 * {@link DictationPort.endsOnFinal}; the engine then reports no open capture
 * and keeps the settled words for a stop that follows, so the next listen opens
 * a new session instead of speaking into a recogniser that is already gone.
 */

import { useSyncExternalStore } from "react";

import { defaultInvoke, type Invoke } from "../platform/invoke";
import { isTauriDesktop, isTauriMobile } from "../utils/platform";
import { isNativeWebview } from "./nativeUrls";
import { VoiceTurnRefused } from "./voice/refusal";

/** The 60-second cap the desktop shell enforces; the copy names it. */
export const DICTATION_MAX_SECONDS = 60;

/**
 * The failure contract from `docs/voice-input.md`. Client-owned: every one of
 * these has copy the control can say, and an unknown code is a decode failure
 * rather than a generic error.
 */
export type DictationErrorCode =
  | "unsupported"
  | "permission-denied"
  | "no-input-device"
  | "aec-unavailable"
  | "on-device-unavailable"
  | "too-long"
  | "too-short"
  | "no-speech"
  | "model-invalid"
  | "no-render-reference"
  | "service-unavailable"
  | "decode-failed";

const ERROR_CODES: readonly DictationErrorCode[] = [
  "unsupported",
  "permission-denied",
  "no-input-device",
  "aec-unavailable",
  "on-device-unavailable",
  "too-long",
  "too-short",
  "no-speech",
  "model-invalid",
  "no-render-reference",
  "service-unavailable",
  "decode-failed"
];

/** Whether the control can be offered at all. */
export type DictationAvailability = "unknown" | "available" | "unsupported";

/** What the engine is doing right now. */
export type DictationPhase = "idle" | "starting" | "recording" | "transcribing";

/** The last result, for the live region. */
export type DictationOutcome = "idle" | "started" | "inserted" | "capped" | "refused";

export interface DictationStatus {
  readonly available: boolean;
  readonly code?: DictationErrorCode | null;
}

export interface DictationTranscript {
  readonly text: string;
  readonly capped: boolean;
}

/** What a streaming session says it is doing. */
export type DictationStreamPhase = "listening" | "transcribing" | "final";

/**
 * Who may take a session's words.
 *
 * One document has one dictation session, and two surfaces want it: the
 * composer, which types the words into a draft, and the hands-free loop, which
 * sends them as a turn. A session with two takers is a session where the first
 * listener wins and the second hears nothing, so the engine has one owner at a
 * time. The composer registers as {@link DictationOwner} `"composer"`; voice
 * mode claims `"voice"` for the length of the mode and releases it when the
 * mode ends.
 */
export type DictationOwner = "composer" | "voice";

/**
 * A start that opened no session.
 *
 * `begin` resolves only when the microphone is actually recording, so a caller
 * can take the resolution as proof. Every refusal rejects instead: a shell that
 * says it cannot dictate, a session that belongs to another surface, an
 * operation already in flight. Resolving on those would let a caller report
 * `Listening` over a microphone nobody opened — the one claim a dictation
 * control must never make.
 *
 * A refusal that already carries the surface's own sentence — a call whose
 * notification cannot be shown — rejects as that refusal rather than being
 * flattened to a code, because a code would replace the one sentence the reader
 * can act on.
 */
export class DictationNotStarted extends Error {
  /** The contract's code for why nothing opened, when there is one. */
  readonly code: DictationErrorCode;

  constructor(
    code: DictationErrorCode = "decode-failed",
    message = "dictation: no session opened"
  ) {
    super(message);
    this.name = "DictationNotStarted";
    this.code = code;
  }
}

/**
 * One `dictation://transcript` event. `committed` is stable text, `tentative` is
 * the decoder's current guess for what follows it. Audio never crosses this
 * event: the shell keeps the samples and sends words.
 */
export interface DictationStreamEvent {
  readonly committed: string;
  readonly tentative: string;
  readonly phase: DictationStreamPhase;
}

const STREAM_PHASES: readonly DictationStreamPhase[] = ["listening", "transcribing", "final"];

/** The event name both shells emit their transcript on. */
export const DICTATION_TRANSCRIPT_EVENT = "dictation://transcript";

/**
 * The event a live voice-mode session emits when its capture cannot stay open.
 * The mode ends and reports it instead of reopening a capture per turn.
 */
export const DICTATION_LIVE_ERROR_EVENT = "dictation://live-error";

/**
 * The event a live voice-mode session emits when one turn could not be
 * transcribed while the capture stayed open. The mode keeps listening and the
 * next turn arrives on the same capture.
 */
export const DICTATION_TURN_ERROR_EVENT = "dictation://turn-error";

/**
 * The event a streaming session emits its microphone level on. Desktop capture
 * publishes it directly; the phone plugins derive it from the samples their
 * recognisers already read. An Android recogniser that never calls
 * `onRmsChanged` simply emits none, and the surface stays at its baseline.
 */
export const DICTATION_LEVEL_EVENT = "dictation://level";

/**
 * How often a partial transcript may repaint the draft. The OS recognisers
 * revise the whole utterance several times a second; the composer only needs to
 * see a revision it can hold for a frame.
 */
export const TRANSCRIPT_PARTIAL_INTERVAL_MS = 150;

/**
 * The subset of the native dictation commands this module needs. A port rather
 * than the Tauri API so a test can stand in for the shell, and so a build with
 * no native shell is an ordinary `null` instead of a feature check at every
 * call.
 *
 * The streaming members are optional: a shell that cannot stream simply omits
 * them, and the engine falls back to the one-shot calls above. Both shipped
 * shells provide them.
 */
export interface DictationPort {
  status(): Promise<DictationStatus>;
  start(): Promise<void>;
  stop(): Promise<DictationTranscript>;
  cancel(): Promise<void>;
  startStream?(): Promise<void>;
  /**
   * Opens the echo-cancelled talk-over session for a reply that is playing:
   * It requires Android 13+ and a verified enabled platform AEC, forwards
   * gate-approved live speech plus a 300 ms AEC-cleaned raw pre-roll, and
   * refuses (`unsupported` / `aec-unavailable`) rather than opening an
   * un-cancelled microphone. Optional: a shell without that capture omits it.
   */
  startTalkOver?(): Promise<void>;
  /** The final transcript, once the tail has settled. */
  stopStream?(): Promise<string>;
  cancelStream?(): Promise<void>;
  /**
   * Whether this shell's streaming session ends when its recogniser delivers
   * the final result. The phone plugins tear the session down at their `final`
   * — the OS recogniser is done and the text is all that is left — while the
   * desktop keeps its window open for the next utterance. A shell that omits
   * this keeps its session open, so a final alone does not end it.
   */
  endsOnFinal?: boolean;
  /**
   * The mode-level capture voice chat holds: one session for the whole call.
   * Each spoken turn arrives as a `final` and the session keeps listening, so
   * the client never stops it to collect a sentence. Desktop and Android offer
   * these; iOS keeps the OS recogniser, which ends its own session at the final
   * result, so there the capture is opened per turn by design.
   */
  startLive?(): Promise<void>;
  stopLive?(): Promise<void>;
  pauseLive?(): Promise<void>;
  resumeLive?(): Promise<void>;
  /** Subscribes to the live session's own failures; returns the unsubscribe. */
  onLiveError?(listener: (code: DictationErrorCode) => void): () => void;
  /**
   * Subscribes to one turn's transcription failure on a live session whose
   * capture stayed open; returns the unsubscribe.
   */
  onTurnError?(listener: (code: DictationErrorCode) => void): () => void;
  /** Subscribes to the session's events; returns the unsubscribe. */
  onTranscript?(listener: (event: DictationStreamEvent) => void): () => void;
  /**
   * Subscribes to the microphone's level while a session runs; returns the
   * unsubscribe. Only a shell that captures the samples itself has a level to
   * report, so a shell without one omits this rather than inventing motion.
   */
  onLevel?(listener: (level: number) => void): () => void;
}

/**
 * Registers one plugin event listener on the mobile shells. A port for the same
 * reason as {@link DictationPort}: the plugin listener API is a Tauri call, and
 * a test needs to drive the events by hand.
 */
export type PluginListenerPort = (
  plugin: string,
  event: string,
  listener: (payload: unknown) => void
) => Promise<() => void>;

export interface DictationSnapshot {
  readonly phase: DictationPhase;
  /**
   * Whether this build has a dictation shell at all. A browser build has none
   * and draws no control; a native build with a refused model draws the
   * control disabled so it can say why.
   */
  readonly supported: boolean;
  readonly availability: DictationAvailability;
  readonly outcome: DictationOutcome;
  /** The failure the live region should explain, if the last run failed. */
  readonly error: DictationErrorCode | null;
  /** Why the control is unavailable, when `availability` is `unsupported`. */
  readonly unsupportedReason: DictationErrorCode | null;
  /**
   * The surface whose session the last announcement belongs to. Announcements
   * are filtered like words and levels: the composer's live region says nothing
   * about a turn voice mode opened, and it does not replay that turn's last
   * sentence when the microphone goes back to it.
   */
  readonly announcedBy: DictationOwner;
  /**
   * Bumped with every announcement. Two failures with the same code must still
   * produce two live-region updates, and React only re-announces changed text.
   */
  readonly sequence: number;
}

/**
 * The words one streaming session actually said, with marker-only commits
 * dropped where they were committed.
 *
 * The decoder's committed text only grows, and a marker it committed on its own
 * stays at the front of everything after it. Tracking the two strings — what the
 * shell sent and what was said — is what lets the next real chunk continue from
 * the words rather than from the marker. A settled transcript is read the same
 * way, so the model receives the words the draft received.
 */
interface SpokenSession {
  /** The committed text as last received, markers included. */
  commit(committed: string): string;
  /** The same words for a settled transcript that may still carry a marker. */
  settle(text: string): string;
}

function createSpokenSession(): SpokenSession {
  let raw = "";
  let spoken = "";
  return {
    commit(committed) {
      if (committed !== raw) {
        if (committed.startsWith(raw)) {
          const chunk = committed.slice(raw.length);
          if (!isMarkerChunk(chunk)) {
            const words = stripLeadingMarkers(chunk);
            // The words open the transcript: a chunk that begins it must not
            // begin with the space that followed a dropped marker.
            spoken += spoken === "" ? words.trimStart() : words;
          }
        } else {
          // The decoder rewrote what it had said. That is a new utterance, so
          // what it holds is what was said.
          spoken = stripLeadingMarkers(committed);
        }
        raw = committed;
      }
      return spoken;
    },
    settle(text) {
      if (text === raw) return spoken;
      if (text.startsWith(raw)) return spoken + stripLeadingMarkers(text.slice(raw.length));
      return stripLeadingMarkers(text);
    }
  };
}

export interface DictationEngine {
  /** Stable identity for `useSyncExternalStore`. */
  readonly subscribe: (listener: () => void) => () => void;
  /** Stable identity, and the same object while nothing has changed. */
  readonly snapshot: () => DictationSnapshot;
  /** Asks the shell whether it can dictate. Safe to call on mount. */
  readonly refresh: () => void;
  /**
   * Opens the one-shot recorder. Resolves only when a session is open; every
   * refusal rejects with {@link DictationNotStarted}.
   */
  readonly start: () => Promise<void>;
  /**
   * Ends the recording and resolves to the text, or `null` when the run failed
   * or was cancelled. The caller owns insertion: the engine does not know where
   * the caret is.
   */
  readonly stop: () => Promise<DictationTranscript | null>;
  readonly cancel: () => void;
  /**
   * The owner's own cancel. A surface that goes away (the composer being
   * replaced, the mode ending) may only close the session it opened; another
   * surface's live microphone is not its to close.
   */
  readonly cancelStreaming: (by?: DictationOwner) => void;
  /**
   * Opens the mode-level session: one capture for a whole voice call, desktop
   * only. Each turn settles as a `final` event and the session keeps listening;
   * the client never stops it at a final. A shell with no live session (a
   * phone) omits these methods, and the mode falls back to one session per
   * turn.
   */
  readonly startLive?: (by?: DictationOwner) => Promise<void>;
  readonly stopLive?: (by?: DictationOwner) => Promise<void>;
  /** The privacy pause: closes the capture and keeps the session. */
  readonly pauseLive?: (by?: DictationOwner) => Promise<void>;
  /** Clears the pause on the same session, never a new one. */
  readonly resumeLive?: (by?: DictationOwner) => Promise<void>;
  /**
   * Subscribes to a live session that could not stay open. The mode ends and
   * says why; it never reopens a capture per turn and calls that listening.
   */
  readonly subscribeLiveError?: (
    listener: (code: DictationErrorCode) => void,
    by?: DictationOwner
  ) => () => void;
  /**
   * Subscribes to one turn's transcription failure while the live session
   * stays open. The mode keeps listening and says the reason; the capture is
   * not released.
   */
  readonly subscribeTurnError?: (
    listener: (code: DictationErrorCode) => void,
    by?: DictationOwner
  ) => () => void;

  /**
   * Whether this shell holds one capture for a whole voice mode. True only for
   * the desktop shell, whose live session keeps capturing after each turn's
   * final; a phone's OS recogniser ends its own session at the final result, so
   * its capture is opened per turn by design.
   */
  readonly live: boolean;
  /**
   * Whether this shell streams partial transcripts. Both shipped shells do;
   * the flag exists for a shell that cannot, which then uses the one-shot calls
   * and emits no transcript events.
   */
  readonly streaming: boolean;
  /**
   * Whether this shell's recogniser ends its own streaming session when it
   * delivers the final result. A caller that reacts to a final with no words —
   * the hands-free mode's reopen — may only do so where the session actually
   * ended; a shell that keeps its window open is still listening. Optional so a
   * test double need not declare a shape it does not have; an engine built by
   * {@link createDictation} always answers it.
   */
  readonly endsOnFinal?: boolean;
  /**
   * Opens a streaming session. Words it commits are delivered through
   * {@link subscribeTranscript} while the user speaks; `stopStreaming` resolves
   * to the final text. Resolves only when the session is open, so a caller can
   * report `Listening` on the resolution; every refusal rejects with
   * {@link DictationNotStarted}.
   */
  readonly startStreaming: (by?: DictationOwner) => Promise<void>;
  /**
   * Opens the echo-cancelled talk-over session for a reply that is playing.
   * Optional so a shell without that capture (or a test double) omits it; the
   * loop never opens its ordinary recogniser in its place and falls back
   * one-way on refusal.
   */
  readonly startTalkOver?: (by?: DictationOwner) => Promise<void>;
  readonly stopStreaming: (by?: DictationOwner) => Promise<DictationTranscript | null>;
  /**
   * Subscribes to committed/tentative text for one owner; returns the
   * unsubscribe. A listener hears only while its owner holds the session, so
   * the composer cannot take the words of a spoken turn.
   */
  readonly subscribeTranscript: (
    listener: (event: DictationStreamEvent) => void,
    owner?: DictationOwner
  ) => () => void;
  /**
   * Takes the session for `owner` until the returned release runs. Only the
   * owner hears the transcript and only the owner can settle the session; a
   * release that arrives after another claim does not take the session back.
   */
  readonly claim: (owner: DictationOwner) => () => void;
  /** The owner holding the session; `composer` when nobody claimed it. */
  readonly claimedBy: () => DictationOwner;
  /**
   * Subscribes to the microphone's level, 0..1, while a session runs. Optional
   * here so a test double need not stand in for a source it does not have; the
   * engine {@link createDictation} builds always provides it. A build with no
   * level source subscribes successfully and never fires.
   *
   * The level obeys the same ownership as the words: a listener hears only
   * while its owner holds the session, so the surface that claimed the
   * microphone sees the wave and every other surface stays still.
   */
  readonly subscribeLevel?: (
    listener: (level: number) => void,
    owner?: DictationOwner
  ) => () => void;
}

/**
 * The engine a real shell builds: every member of {@link DictationEngine}, and
 * the level subscription present rather than optional. Desktop capture publishes
 * a level directly; the phone plugins publish one from the samples their
 * recognisers already read.
 */
export interface DictationEngineWithLevel extends DictationEngine {
  readonly subscribeLevel: (
    listener: (level: number) => void,
    owner?: DictationOwner
  ) => () => void;
}

const IDLE: DictationSnapshot = {
  phase: "idle",
  supported: false,
  availability: "unknown",
  outcome: "idle",
  error: null,
  unsupportedReason: null,
  announcedBy: "composer",
  sequence: 0
};

/** Decodes the shell's rejection into the contract's code. */
export function dictationErrorCode(error: unknown): DictationErrorCode {
  if (typeof error === "object" && error !== null) {
    const code = (error as { code?: unknown }).code;
    if (typeof code === "string" && (ERROR_CODES as readonly string[]).includes(code)) {
      return code as DictationErrorCode;
    }
  }
  return "decode-failed";
}

/** A draft after a transcript lands: the new value and where the caret goes. */
export interface DictationInsertion {
  readonly value: string;
  readonly caret: number;
}

/**
 * The draft after `text` is dictated into it.
 *
 * A transcript is text the reader could have typed: it replaces whatever the
 * selection covered and leaves the caret immediately after the last inserted
 * character, so the next words continue where the last ones stopped. A reversed
 * range — end before start — is the same span as its forward form rather than
 * an empty one; the DOM never reports it, but the arithmetic should not depend
 * on that.
 */
export function insertDictationText(
  value: string,
  selectionStart: number,
  selectionEnd: number,
  text: string
): DictationInsertion {
  const start = Math.min(selectionStart, selectionEnd);
  const end = Math.max(selectionStart, selectionEnd);
  return {
    value: `${value.slice(0, start)}${text}${value.slice(end)}`,
    caret: start + text.length
  };
}

/**
 * The bracketed tags and parentheses Whisper writes into a recording that held
 * no speech. It emits these as if they were words, so a transcript is not
 * automatically something the reader said.
 *
 * The match is deliberately a whole tag: `[quietly]` in a real sentence is not
 * in this list, and a tag beside real words leaves the sentence alone.
 */
const SILENCE_TAG =
  /\[\s*(?:blank[\s_-]*audio|silence|music|noise|inaudible)\s*\]|\(\s*silence\s*\)/gi;

/**
 * The courtesies Whisper adds at the end of a recording with no speech in it —
 * the closing line of its training data, not of this conversation. Matched only
 * as the whole transcript, so "Thank you for the invoice." is real speech.
 */
const COURTESY_CLOSING = /^(?:thank you|thanks|thanks for watching)[.!]?$/i;

/**
 * One marker at the front of a commit, with the spacing and punctuation the
 * decoder puts around it. Built from {@link SILENCE_TAG}'s own source so the
 * two can never name different tags.
 */
const LEADING_MARKER = new RegExp(
  `^[\\s.,;:!?…\\-–—]*(?:${SILENCE_TAG.source})[\\s.,;:!?…\\-–—]*`,
  "i"
);

/**
 * Whether one committed chunk of a session holds nothing the reader said:
 * only a known non-speech marker, with punctuation and spacing around it.
 *
 * This is the commit boundary's question, and it is deliberately narrower than
 * {@link isSilenceTranscript}: the courtesy closings are a whole-utterance
 * judgement, while a chunk is whatever the decoder settled since the last
 * commit. Whisper emits the marker on its own once and then keeps it at the
 * front of every later commit, so a marker has to be dropped where it was
 * committed rather than filtered out of the whole sentence afterwards — a real
 * sentence that holds a bracket, such as `Play [music] now.`, is never a chunk
 * that is only a marker.
 */
export function isMarkerChunk(chunk: string): boolean {
  const withoutTags = chunk.replace(SILENCE_TAG, " ");
  return withoutTags.replace(/[\s.,!?…;:\-–—]+/g, "") === "";
}

/**
 * Strips known non-speech markers from the front of a commit.
 *
 * A marker is only dropped where it stands alone, but the decoder can also put
 * it at the front of the very first commit and continue with the words. Then
 * there is no earlier marker-only chunk to drop, and whatever it writes before
 * the first real word is still the marker. Only the front is touched, so a
 * sentence that holds a bracket mid-way — `Play [music] now.` — is never edited.
 */
function stripLeadingMarkers(text: string): string {
  let value = text;
  while (LEADING_MARKER.test(value)) value = value.replace(LEADING_MARKER, "");
  return value;
}

/**
 * Whether a transcript is Whisper's report of a recording without speech.
 *
 * This is the turn boundary's question, not the draft's: a transcript that is
 * only a marker is not a message, and it must reach neither the draft nor the
 * model. It is never used to edit speech that was actually said — a sentence
 * that happens to contain brackets answers `false` and comes through whole.
 */
export function isSilenceTranscript(text: string): boolean {
  const withoutTags = text.replace(SILENCE_TAG, " ");
  // Punctuation alone is not speech either: the tag can arrive with a full stop
  // attached, and the courtesy can arrive as a question.
  if (withoutTags.replace(/[\s.,!?…;:\-–—]+/g, "") === "") return true;
  return COURTESY_CLOSING.test(withoutTags.trim());
}

/**
 * A transcript as a sendable turn: the text unchanged when it holds speech, and
 * an empty string when the recording held none. This is the one place a
 * transcript becomes a turn, so a marker cannot be sent, spoken, or typed.
 */
export function spokenText(text: string): string {
  return isSilenceTranscript(text) ? "" : text;
}

/** The plugin event bridge, loaded only in a native build. */
const nativePluginListener: PluginListenerPort = async (plugin, event, listener) => {
  const { addPluginListener } = await import("@tauri-apps/api/core");
  const handle = await addPluginListener<unknown>(plugin, event, listener);
  return () => {
    void handle.unregister();
  };
};

export interface TranscriptThrottleOptions {
  /** Minimum gap between partial deliveries. Defaults to the shell's interval. */
  readonly intervalMs?: number;
  /** Clock, for tests. Defaults to `Date.now`. */
  readonly now?: () => number;
}

/** Delivers transcript events at a rate the draft can repaint. */
export interface TranscriptThrottle {
  push(event: DictationStreamEvent): void;
  /** Drops the partial it was holding without delivering it. */
  cancel(): void;
}

/**
 * Bounds how often a partial revision reaches the composer.
 *
 * The first partial of a burst is delivered at once, later revisions collapse
 * into the last one, and a phase change is never held behind them: `listening`
 * and `final` are ordering information, and a `final` that waited for a timer
 * would leave the session looking open. Audio is not involved — events carry
 * words only — so this throttles rendering, not capture.
 */
export function createTranscriptThrottle(
  deliver: (event: DictationStreamEvent) => void,
  options: TranscriptThrottleOptions = {}
): TranscriptThrottle {
  const interval = options.intervalMs ?? TRANSCRIPT_PARTIAL_INTERVAL_MS;
  const now = options.now ?? Date.now;
  let lastPartial = Number.NEGATIVE_INFINITY;
  let pending: DictationStreamEvent | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;

  const stopTimer = (): void => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  };

  const send = (event: DictationStreamEvent): void => {
    pending = null;
    stopTimer();
    if (event.phase === "transcribing") lastPartial = now();
    deliver(event);
  };

  return {
    push(event) {
      if (event.phase !== "transcribing") {
        send(event);
        return;
      }
      const wait = interval - (now() - lastPartial);
      if (wait <= 0) {
        send(event);
        return;
      }
      // Replacing the pending revision is the point: the newest one is the only
      // one worth painting, and the timer already covers the wait.
      pending = event;
      if (timer !== null) return;
      timer = setTimeout(() => {
        timer = null;
        if (pending === null) return;
        const next = pending;
        pending = null;
        lastPartial = now();
        deliver(next);
      }, wait);
    },
    cancel() {
      pending = null;
      stopTimer();
    }
  };
}

/** The Tauri command surface, normalized to the port. */
export type DictationShell = "desktop" | "mobile";

/**
 * The native port. Desktop commands live in the application crate; mobile ones
 * live in the dictation plugin and carry the `plugin:` namespace, so the two
 * shells share one contract without one pretending to be the other.
 *
 * Both shells stream. Desktop reads settled turns with bundled Whisper; the
 * phones pass the OS recogniser's partial revisions through the same event,
 * with the OS deciding when speech ended.
 */
export function nativeDictationPort(
  invoke: Invoke = defaultInvoke,
  shell: DictationShell = "desktop",
  listenPlugin: PluginListenerPort = nativePluginListener
): DictationPort {
  const command = (name: string): string =>
    shell === "mobile" ? `plugin:dictation|${name}` : `dictation_${name}`;

  const port: DictationPort = {
    status: async () => {
      const result = (await invoke(command("status"), {})) as DictationStatus;
      return {
        available: result.available === true,
        code: result.code ?? null
      };
    },
    start: async () => {
      await invoke(command("start"), {});
    },
    stop: async () => {
      const result = (await invoke(command("stop"), {})) as DictationTranscript;
      return { text: result.text, capped: result.capped === true };
    },
    cancel: async () => {
      await invoke(command("cancel"), {});
    }
  };

  if (shell === "mobile") {
    // The OS recogniser ends its session as it delivers the final result; the
    // desktop reads each turn with its chosen engine and stays open after a
    // final.
    port.endsOnFinal = true;
    port.startStream = async () => {
      await invoke(command("stream_start"), {});
    };
    port.startTalkOver = async () => {
      await invoke(command("stream_start"), { talkOver: true });
    };
    port.stopStream = async () => {
      // A stop with no session is the plugin's no-op: it answers with an empty
      // transcript, which the engine reads as nothing heard.
      const text = await invoke(command("stream_stop"), {});
      return typeof text === "string" ? text : "";
    };
    port.cancelStream = async () => {
      await invoke(command("stream_cancel"), {});
    };
    port.onTranscript = (listener) => {
      // The plugin delivers its events through a channel registered per event
      // name, so the phone does not need the app-wide event bus.
      const throttle = createTranscriptThrottle(listener);
      let active = true;
      let detach: (() => void) | null = null;
      void listenPlugin("dictation", DICTATION_TRANSCRIPT_EVENT, (payload) => {
        if (!active) return;
        const parsed = parseStreamEvent(payload);
        if (parsed !== null) throttle.push(parsed);
      })
        .then((unregister) => {
          if (!active) {
            unregister();
            return;
          }
          detach = unregister;
        })
        .catch(() => {
          // A shell without the listener API simply never sends partials; the
          // final transcript still arrives through `stopStream`.
        });
      return () => {
        active = false;
        throttle.cancel();
        detach?.();
        detach = null;
      };
    };
    port.onLevel = (listener) => {
      // Same lifetime rule as the transcript: an unsubscribe that arrives before
      // the listener registers is honoured when it does.
      let active = true;
      let detach: (() => void) | null = null;
      void listenPlugin("dictation", DICTATION_LEVEL_EVENT, (payload) => {
        if (!active) return;
        const level = parseLevel(payload);
        if (level !== null) listener(level);
      })
        .then((unregister) => {
          if (!active) {
            unregister();
            return;
          }
          detach = unregister;
        })
        .catch(() => {
          // A shell without the listener API simply never sends a level; the
          // transcript still arrives through `stopStream`.
        });
      return () => {
        active = false;
        detach?.();
        detach = null;
      };
    };

    return port;
  }

  port.startStream = async () => {
    await invoke("dictation_stream_start", {});
  };
  port.stopStream = async () => {
    // A stop with no session is the shell's no-op: it answers with an empty
    // transcript, which the engine reads as nothing heard.
    const text = await invoke("dictation_stream_stop", {});
    return typeof text === "string" ? text : "";
  };
  port.cancelStream = async () => {
    await invoke("dictation_stream_cancel", {});
  };
  port.startLive = async () => {
    await invoke("dictation_live_start", {});
  };
  port.stopLive = async () => {
    await invoke("dictation_live_stop", {});
  };
  port.pauseLive = async () => {
    await invoke("dictation_live_pause", {});
  };
  port.resumeLive = async () => {
    await invoke("dictation_live_resume", {});
  };
  port.onLiveError = (listener) => {
    // Same lifetime rule as the transcript: a live session that cannot stay
    // open reports it once, and an unsubscribe that arrives before the
    // listener registers is honoured when it does.
    let active = true;
    let detach: (() => void) | null = null;
    void import("@tauri-apps/api/event")
      .then((api) =>
        api.listen<unknown>(DICTATION_LIVE_ERROR_EVENT, (event) => {
          if (!active) return;
          const payload = event.payload;
          const code =
            typeof payload === "object" && payload !== null
              ? (payload as { code?: unknown }).code
              : null;
          if (typeof code === "string") listener(dictationErrorCode({ code }));
        })
      )
      .then((unlisten) => {
        if (!active) {
          unlisten();
          return;
        }
        detach = unlisten;
      })
      .catch(() => {
        // A shell without the event API never reports a lost capture; the next
        // command that needs one still refuses, so the mode is still told.
      });
    return () => {
      active = false;
      detach?.();
      detach = null;
    };
  };
  port.onTurnError = (listener) => {
    let active = true;
    let detach: (() => void) | null = null;
    void import("@tauri-apps/api/event")
      .then((api) =>
        api.listen<unknown>(DICTATION_TURN_ERROR_EVENT, (event) => {
          if (!active) return;
          const payload = event.payload;
          const code =
            typeof payload === "object" && payload !== null
              ? (payload as { code?: unknown }).code
              : null;
          if (typeof code === "string") listener(dictationErrorCode({ code }));
        })
      )
      .then((unlisten) => {
        if (!active) {
          unlisten();
          return;
        }
        detach = unlisten;
      })
      .catch(() => {
        // A shell without the event API never reports a failed turn; the
        // capture-stopped event still covers a session that cannot stay open.
      });
    return () => {
      active = false;
      detach?.();
      detach = null;
    };
  };
  port.onTranscript = (listener) => {
    // Active until the returned function runs; `listen` is asynchronous, so an
    // unsubscribe that arrives first is honoured when the listener registers.
    let active = true;
    let detach: (() => void) | null = null;
    void import("@tauri-apps/api/event")
      .then((api) =>
        api.listen<unknown>(DICTATION_TRANSCRIPT_EVENT, (event) => {
          if (!active) return;
          const parsed = parseStreamEvent(event.payload);
          if (parsed !== null) listener(parsed);
        })
      )
      .then((unlisten) => {
        if (!active) {
          unlisten();
          return;
        }
        detach = unlisten;
      })
      .catch(() => {
        // A shell without the event API simply never sends partials; the final
        // transcript still arrives through `stopStream`.
      });
    return () => {
      active = false;
      detach?.();
      detach = null;
    };
  };
  port.onLevel = (listener) => {
    // Same lifetime rule as the transcript: an unsubscribe that arrives before
    // the listener registers is honoured when it does.
    let active = true;
    let detach: (() => void) | null = null;
    void import("@tauri-apps/api/event")
      .then((api) =>
        api.listen<unknown>(DICTATION_LEVEL_EVENT, (event) => {
          if (!active) return;
          const level = parseLevel(event.payload);
          if (level !== null) listener(level);
        })
      )
      .then((unlisten) => {
        if (!active) {
          unlisten();
          return;
        }
        detach = unlisten;
      })
      .catch(() => {
        // A shell with no event API simply never publishes a level; the orb
        // falls back to state motion.
      });
    return () => {
      active = false;
      detach?.();
      detach = null;
    };
  };
  return port;
}

/** Reads one event payload, or `null` when the shell sent something else. */
export function parseStreamEvent(payload: unknown): DictationStreamEvent | null {
  if (typeof payload !== "object" || payload === null) return null;
  const { committed, tentative, phase } = payload as Record<string, unknown>;
  if (typeof committed !== "string" || typeof tentative !== "string") return null;
  if (typeof phase !== "string" || !(STREAM_PHASES as readonly string[]).includes(phase)) {
    return null;
  }
  return { committed, tentative, phase: phase as DictationStreamPhase };
}

/**
 * Reads one `dictation://level` payload, or `null` when it is not a level.
 *
 * The value is clamped to 0..1, and a non-finite one is dropped rather than
 * forwarded: `NaN` in the orb is a bug, not silence.
 */
export function parseLevel(payload: unknown): number | null {
  if (typeof payload !== "object" || payload === null) return null;
  const { level } = payload as Record<string, unknown>;
  if (typeof level !== "number" || !Number.isFinite(level)) return null;
  return Math.min(1, Math.max(0, level));
}

/**
 * Builds an engine over whatever port `resolvePort` hands back. The resolver is
 * called per operation rather than once, so a test that installs a port after
 * module load is picked up without a stale `null`.
 */
export function createDictation(resolvePort: () => DictationPort | null): DictationEngineWithLevel {
  const listeners = new Set<() => void>();
  /**
   * The composer's and the loop's subscriptions to committed text, each with
   * the owner it belongs to. One session has one taker, so delivery is filtered
   * by owner rather than broadcast.
   */
  const transcriptListeners = new Map<(event: DictationStreamEvent) => void, DictationOwner>();
  /**
   * The surfaces' subscriptions to the microphone level, each with the owner it
   * belongs to. The wave is filtered the same way the words are: only the
   * surface holding the session sees a microphone move.
   */
  const levelListeners = new Map<(level: number) => void, DictationOwner>();
  /**
   * The surfaces' subscriptions to a live session that could not stay open,
   * each with the owner it belongs to. A mode is told once and ends; reopening
   * a capture per turn instead is the failure this session removes. The owner
   * is kept for the same reason the words and the level keep theirs: a failure
   * belongs to the session it ended, not to every surface in the document.
   */
  const liveErrorListeners = new Map<(code: DictationErrorCode) => void, DictationOwner>();
  /**
   * The mode's subscriptions to one turn's transcription failure. The capture
   * stays open, so this belongs to the session's owner just like the fatal
   * error and the words.
   */
  const turnErrorListeners = new Map<(code: DictationErrorCode) => void, DictationOwner>();
  /**
   * The owner holding this session. The composer is the default because
   * dictation types a draft unless something said otherwise.
   */
  let owner: DictationOwner = "composer";
  /**
   * The owner that opened the live session, or `null` when none is running.
   *
   * This is the binding that makes ownership real: `owner` says who may open the
   * next session, and this says whose words the running one is. A claim cannot
   * retitle a session somebody else opened, because the words it already
   * delivered — and the draft it already wrote — would then belong to two
   * surfaces at once.
   */
  let sessionOwner: DictationOwner | null = null;
  /** The words the live session said, marker-only commits dropped. */
  let spokenSession = createSpokenSession();

  // Resolved once: whether a shell exists is a property of the build, not of
  // the last command. The browser build has none, so it never draws a control
  // that could not work.
  const initialPort = resolvePort();
  const supported = initialPort !== null;
  /**
   * Whether this shell streams. Decided by the port's shape rather than by the
   * platform: a shell with no stream commands keeps the one-shot calls.
   */
  const streaming =
    typeof initialPort?.startStream === "function" &&
    typeof initialPort?.onTranscript === "function";
  /** One capture for a whole mode: the desktop live session, and only it. */
  const live = typeof initialPort?.startLive === "function";
  /**
   * Whether this shell's recogniser ends its own streaming session when it
   * delivers the final result. The phone plugins do, so their final is the last
   * thing the session will say; the desktop reads a turn at a time and its
   * session survives one.
   */
  const endsOnFinal = initialPort?.endsOnFinal === true;
  let snapshot: DictationSnapshot = { ...IDLE, supported };
  let cached: DictationSnapshot | null = null;
  /** Whether an operation is in flight; a second press is a no-op. */
  let busy = false;
  /**
   * Bumped by every cancel. An operation that started under an older value has
   * been abandoned by the UI, so it must not announce, insert, or leave the
   * shell holding a microphone the user has navigated away from.
   */
  let generation = 0;
  let capTimer: ReturnType<typeof setTimeout> | null = null;
  /** Set by the cap timer, so the stop that follows can say why it stopped. */
  let capReached = false;
  /** When the session opened, so a shell stop at the cap can say why. */
  let startedAt: number | null = null;
  /**
   * Which session this engine opened. A cancel has to close the path that is
   * actually running: on a shell that can stream, a one-shot recording
   * cancelled with the stream command would leave its recorder open.
   */
  let session: "one-shot" | "stream" | "live" | null = null;
  /** The live event subscription; the mode's channel outlives a turn. */
  let unsubscribeLiveError: (() => void) | null = null;
  let unsubscribeTurnError: (() => void) | null = null;
  /**
   * Whether the live streaming session ended on its own when its recogniser
   * delivered the final result. The phone shell keeps no session after that
   * final, but this engine still holds the bookkeeping — the queue's owner, the
   * stop that follows the final — so the ended session is recorded separately
   * instead of being forgotten mid-turn.
   */
  let endedOnFinal = false;
  /** The words the self-ended session settled on, for the stop that follows. */
  let endedText = "";
  /**
   * Whether a live start is still awaiting the shell. A failure that arrives
   * inside that window belongs to the start, not to nothing, so it is kept and
   * answered when the start resolves.
   */
  let openingLive = false;
  /** The live failure that landed while {@link openingLive} was true. */
  let openingLiveFailure: DictationErrorCode | null = null;
  /** The live event subscription while a streaming session runs. */
  let unsubscribeTranscript: (() => void) | null = null;
  /** The live level subscription, when the shell has a level to report. */
  let unsubscribeLevel: (() => void) | null = null;

  const emit = (next: Partial<DictationSnapshot>): void => {
    snapshot = { ...snapshot, ...next };
    cached = null;
    for (const listener of [...listeners]) listener();
  };

  const announce = (next: Partial<DictationSnapshot>): void => {
    emit({ ...next, announcedBy: owner, sequence: snapshot.sequence + 1 });
  };

  const subscribe = (listener: () => void): (() => void) => {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  };

  const read = (): DictationSnapshot => {
    if (cached === null) cached = snapshot;
    return cached;
  };

  const subscribeTranscript = (
    listener: (event: DictationStreamEvent) => void,
    by: DictationOwner = "composer"
  ): (() => void) => {
    transcriptListeners.set(listener, by);
    return () => {
      transcriptListeners.delete(listener);
    };
  };

  const subscribeLevel = (
    listener: (level: number) => void,
    by: DictationOwner = "composer"
  ): (() => void) => {
    levelListeners.set(listener, by);
    return () => {
      levelListeners.delete(listener);
    };
  };

  /**
   * Delivers one event to the session's owner alone, with the marker-only
   * commits dropped. Both consumers see the same words, and no consumer sees a
   * marker or another surface's session.
   *
   * A shell whose recogniser ends its own session at the final says so by its
   * port's {@link DictationPort.endsOnFinal}. The owner hears the event first,
   * because the composer's own final is a stop it runs through the shell — the
   * plugin answers with the text it kept. Only a final the owner did not stop
   * leaves the session the shell ended, and that is recorded before the engine
   * goes quiet, so the surface asks whether it holds a capture and gets `false`
   * for the next listen to open the session the next turn needs.
   */
  const deliver = (event: DictationStreamEvent): void => {
    const said = spokenSession.commit(event.committed);
    const shaped = said === event.committed ? event : { ...event, committed: said };
    const current = sessionOwner ?? owner;
    for (const [listener, by] of [...transcriptListeners]) {
      if (by !== current) continue;
      listener(shaped);
    }
    // The owner hears the final first. The composer settles a session on its
    // own final by stopping it through the shell, which the plugin answers with
    // the text it kept; only a final nobody stopped here leaves a session the
    // shell has already ended, and that is what is recorded below.
    if (
      endsOnFinal &&
      event.phase === "final" &&
      session === "stream" &&
      sessionOwner !== null &&
      snapshot.phase === "recording"
    ) {
      // The session is over: the cap it was counting toward no longer applies,
      // and the words it settled are kept for a stop that arrives after it.
      endedOnFinal = true;
      endedText = said;
      if (capTimer !== null) {
        clearTimeout(capTimer);
        capTimer = null;
      }
      emit({ phase: "idle", outcome: "idle", error: null });
    }
  };

  const claim = (next: DictationOwner): (() => void) => {
    // A session belongs to the surface that opened it. A claim cannot adopt one
    // that is already running: that microphone is closed and its words are
    // dropped, so the claimant opens its own session with its own first word
    // rather than inheriting half a sentence that is also in a draft.
    if (sessionOwner !== null && sessionOwner !== next) cancelAny();
    owner = next;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      // The level subscription goes with the claim: a surface that has handed
      // the microphone back must not keep a wave moving over a session it no
      // longer holds. The transcript subscription is the surface's own to drop.
      for (const [listener, by] of [...levelListeners]) {
        if (by === next) levelListeners.delete(listener);
      }
      if (owner === next) owner = "composer";
    };
  };

  const claimedBy = (): DictationOwner => owner;

  /** Delivers one level to the session's owner, and to nobody else. */
  const deliverLevel = (level: number): void => {
    const current = sessionOwner ?? owner;
    for (const [listener, by] of [...levelListeners]) {
      if (by !== current) continue;
      listener(level);
    }
  };

  const attachStream = (port: DictationPort): void => {
    if (unsubscribeTranscript === null)
      unsubscribeTranscript = port.onTranscript?.(deliver) ?? null;
    // A shell with no level source leaves this null, and the listeners simply
    // never hear from it.
    if (unsubscribeLevel === null) unsubscribeLevel = port.onLevel?.(deliverLevel) ?? null;
  };

  const releaseStream = (): void => {
    unsubscribeTranscript?.();
    unsubscribeTranscript = null;
    unsubscribeLevel?.();
    unsubscribeLevel = null;
  };

  /** Drops the live session's failure subscriptions with the session. */
  const releaseLiveError = (): void => {
    unsubscribeLiveError?.();
    unsubscribeLiveError = null;
    unsubscribeTurnError?.();
    unsubscribeTurnError = null;
  };

  const refresh = (): void => {
    const port = resolvePort();
    if (port === null) {
      emit({
        availability: "unsupported",
        unsupportedReason: "unsupported"
      });
      return;
    }

    void port
      .status()
      .then((status) => {
        emit({
          availability: status.available ? "available" : "unsupported",
          unsupportedReason: status.available ? null : (status.code ?? "unsupported")
        });
      })
      .catch((error: unknown) => {
        emit({
          availability: "unsupported",
          unsupportedReason: dictationErrorCode(error)
        });
      });
  };

  /**
   * Settles a session the shell ended on its own when its final arrived.
   *
   * The phone plugin keeps the final text for the stop that follows its `final`;
   * the engine already has the same words from the event, so this answers them
   * rather than asking a recogniser that is gone. A final that heard nothing is
   * no speech, exactly as a live stop would report it.
   */
  const settleEndedOnFinal = (): DictationTranscript | null => {
    const text = spokenSession.settle(endedText);
    const capped = capReached;
    endedOnFinal = false;
    endedText = "";
    capReached = false;
    session = null;
    sessionOwner = null;
    releaseStream();
    if (text.trim() === "") {
      announce({ phase: "idle", outcome: "refused", error: "no-speech" });
      return null;
    }
    announce({ phase: "idle", outcome: capped ? "capped" : "inserted", error: null });
    return { text, capped };
  };

  /**
   * Settles the live session. One stop is in flight at a time: the 60-second
   * cap, a press, and the loop's stop are all ways to end the same session, and
   * each of them is owed the same transcript. A second caller joins the stop
   * that is already running instead of being told there was nothing.
   */
  const settleSession = async (wantsStream: boolean): Promise<DictationTranscript | null> => {
    const port = resolvePort();
    if (port === null || busy) return null;
    if (snapshot.phase !== "recording") {
      // A session the shell ended at its final still owes its words to the stop
      // that follows; one that already answered has nothing left to settle.
      if (wantsStream && endedOnFinal) return settleEndedOnFinal();
      return null;
    }

    const streamingRun = wantsStream && streaming && port.stopStream !== undefined;
    busy = true;
    const run = generation;
    if (capTimer !== null) {
      clearTimeout(capTimer);
      capTimer = null;
    }
    const capped =
      capReached || (startedAt !== null && Date.now() - startedAt >= DICTATION_MAX_SECONDS * 1000);
    capReached = false;
    startedAt = null;
    emit({ phase: "transcribing" });
    try {
      const answer: DictationTranscript = streamingRun
        ? { text: await port.stopStream!(), capped }
        : await port.stop();
      // The words the session said, with any marker-only commit dropped: the
      // reader hears them and the model reads them, neither reads the marker.
      const text = spokenSession.settle(answer.text);
      // A send, a switch, or an unmount abandoned this run: the words belong to
      // a draft that no longer exists, so they are dropped rather than inserted
      // and the live region stays quiet.
      if (run !== generation) return null;
      if (text.trim() === "") {
        // The shell reports a capped silent recording as `too-short` or
        // `no-speech`, so a cap that heard nothing is that failure, not a
        // success with no words.
        announce({ phase: "idle", outcome: "refused", error: "no-speech" });
        return null;
      }
      announce({
        phase: "idle",
        outcome: capped || answer.capped ? "capped" : "inserted",
        error: null
      });
      return { text, capped: capped || answer.capped };
    } catch (error) {
      if (run !== generation) return null;
      announce({
        phase: "idle",
        outcome: "refused",
        error: dictationErrorCode(error)
      });
      return null;
    } finally {
      // The session is over either way: nothing should still be listening for
      // words that will not come.
      releaseStream();
      session = null;
      sessionOwner = null;
      endedOnFinal = false;
      endedText = "";
      busy = false;
    }
  };

  /** The stop that is already settling this session, if there is one. */
  let settling: Promise<DictationTranscript | null> | null = null;

  const end = (wantsStream: boolean, by: DictationOwner = "composer") => {
    // Only the owner takes the words, and a live session answers only to the
    // surface that opened it. The composer cannot settle a session the loop
    // opened, and the reverse holds too.
    if (by !== owner) return Promise.resolve(null);
    if (sessionOwner !== null && by !== sessionOwner) return Promise.resolve(null);
    if (settling !== null) return settling;
    const shared: Promise<DictationTranscript | null> = settleSession(wantsStream).finally(() => {
      if (settling === shared) settling = null;
    });
    settling = shared;
    return shared;
  };

  const stop = (): Promise<DictationTranscript | null> => end(false);
  const stopStreaming = (by: DictationOwner = "composer"): Promise<DictationTranscript | null> =>
    end(true, by);

  const begin = async (
    wantsStream: boolean,
    by: DictationOwner = "composer",
    talkOver = false
  ): Promise<void> => {
    // A session belongs to its owner. The composer's control cannot open a
    // microphone the loop believes it owns, and a session someone else opened
    // is never inherited: it is theirs until it ends.
    if (by !== owner) throw new DictationNotStarted();
    // A session someone else opened is never inherited. The exception is a
    // session the shell already ended at its final: it is over, its words are
    // kept for the stop that may follow, and the next turn opens a new one.
    if (sessionOwner !== null && !endedOnFinal) throw new DictationNotStarted();
    const port = resolvePort();
    if (port === null) throw new DictationNotStarted("unsupported");
    if (busy || snapshot.phase !== "idle") throw new DictationNotStarted();

    // An unavailable control stays pressable so it can say why. Starting is
    // what produces that sentence; the shell is not called, and nothing opened,
    // so the caller is told rather than handed a session that does not exist.
    if (snapshot.availability === "unsupported") {
      const reason = snapshot.unsupportedReason ?? "unsupported";
      announce({
        outcome: "refused",
        error: reason
      });
      throw new DictationNotStarted(reason);
    }

    const streamingRun =
      wantsStream &&
      streaming &&
      (talkOver ? port.startTalkOver !== undefined : port.startStream !== undefined);
    // A new session starts from no words: the last one's markers and commits
    // have nothing to do with what this one will hear. A session the shell
    // ended at its final is replaced here, and its kept words stop being a
    // pending answer.
    spokenSession = createSpokenSession();
    endedOnFinal = false;
    endedText = "";
    capReached = false;
    busy = true;
    const run = generation;
    announce({ phase: "starting", error: null, outcome: "idle" });
    try {
      if (streamingRun) {
        // Subscribed before the session opens: the first event can arrive before
        // the start call resolves.
        attachStream(port);
        if (talkOver) await port.startTalkOver!();
        else await port.startStream!();
      } else {
        await port.start();
      }
    } catch (error) {
      busy = false;
      releaseStream();
      // The shell refused, so no session opened. Clear the previous session's
      // owner too: a later ordinary listen must be able to open after a refused
      // talk-over start, rather than being blocked by a session that just ended.
      sessionOwner = null;
      // A refusal the user has already walked away from is not news.
      if (run === generation) {
        announce({
          phase: "idle",
          outcome: "refused",
          error: dictationErrorCode(error)
        });
      }
      // The shell refused, so no session opened. A caller that awaited this
      // resolution would otherwise believe the microphone was live.
      throw new DictationNotStarted(dictationErrorCode(error));
    }
    if (run !== generation) {
      // Cancelled while the shell was still opening the stream. Close whatever
      // it opened; the shell's own cancel is idempotent by contract.
      releaseStream();
      void (
        streamingRun && port.cancelStream !== undefined ? port.cancelStream() : port.cancel()
      ).catch(() => {});
      busy = false;
      // The reader walked away before a session existed, so this start opened
      // nothing either: telling the caller otherwise would be the same lie.
      throw new DictationNotStarted();
    }
    announce({ phase: "recording", outcome: "started", error: null });
    session = streamingRun ? "stream" : "one-shot";
    sessionOwner = by;
    capReached = false;
    startedAt = Date.now();
    capTimer = setTimeout(
      () => {
        capTimer = null;
        capReached = true;
        void end(true, owner);
      },
      DICTATION_MAX_SECONDS * 1000 + 500
    );
    busy = false;
  };

  const start = (): Promise<void> => begin(false);
  const startStreaming = (by: DictationOwner = "composer"): Promise<void> => begin(true, by);
  const startTalkOver = (by: DictationOwner = "composer"): Promise<void> =>
    begin(true, by, true);

  /**
   * Releases the mode's one capture. Rust holds `slots.live` until
   * `dictation_live_stop` arrives, and every later microphone path —
   * one-shot, streaming, a new live session, an interruptible reply's
   * standalone fallback — is refused while it does. A missed stop therefore
   * freezes dictation for the life of the process, not for one turn.
   *
   * Every exit from a live session runs through here: the mode's stop, a lost
   * device, an error state, navigation, a conversation switch, an unlisten.
   * The stop is sent whether or not this engine still believes it holds the
   * session, because the belief is the thing that can be stale: `stopLive` is
   * a no-op in Rust when nothing holds the slot.
   */
  const releaseLive = async (): Promise<void> => {
    const port = resolvePort();
    generation += 1;
    capReached = false;
    startedAt = null;
    if (capTimer !== null) {
      clearTimeout(capTimer);
      capTimer = null;
    }
    releaseStream();
    releaseLiveError();
    session = null;
    sessionOwner = null;
    endedOnFinal = false;
    endedText = "";
    busy = false;
    openingLive = false;
    openingLiveFailure = null;
    try {
      await port?.stopLive?.();
    } catch {
      // A shell that refuses to stop owns a closed microphone too.
    }
  };

  /**
   * Opens the mode-level session for `by`.
   *
   * This is the call shape: one capture for the whole mode, not one per turn.
   * The session emits a `final` at each endpoint and keeps capturing, so a
   * final is a delivered sentence and never a reason to stop the session. A
   * refusal that carries its own sentence rejects as itself; every other
   * refusal rejects with {@link DictationNotStarted}.
   */
  const startLive = async (by: DictationOwner = "composer"): Promise<void> => {
    if (by !== owner) throw new DictationNotStarted();
    if (sessionOwner !== null) throw new DictationNotStarted();
    const port = resolvePort();
    if (port === null || port.startLive === undefined) {
      throw new DictationNotStarted("unsupported");
    }
    if (busy || snapshot.phase !== "idle") throw new DictationNotStarted();
    if (snapshot.availability === "unsupported") {
      const reason = snapshot.unsupportedReason ?? "unsupported";
      announce({ outcome: "refused", error: reason });
      throw new DictationNotStarted(reason);
    }

    spokenSession = createSpokenSession();
    busy = true;
    const run = generation;
    announce({ phase: "starting", error: null, outcome: "idle" });
    try {
      attachStream(port);
      unsubscribeLiveError = port.onLiveError?.(liveFailed) ?? null;
      unsubscribeTurnError = port.onTurnError?.(turnFailed) ?? null;
      openingLiveFailure = null;
      openingLive = true;
      await port.startLive();
    } catch (error) {
      // The open failed, so nothing of this start survives it. The release
      // sends the stop too: a shell that opened its device and then refused
      // must not keep Rust's slot on account of the refusal.
      const current = run === generation;
      // A refusal that carries its own sentence — a call whose notification
      // cannot be shown — is not a decode failure. Flattening it to a code
      // would replace what the reader can act on with a generic one, so the
      // refusal is passed through as itself and the mode can say why.
      const refusal = error instanceof VoiceTurnRefused ? error : null;
      const code = dictationErrorCode(error);
      await releaseLive();
      if (current) {
        announce({ phase: "idle", outcome: "refused", error: code });
      }
      if (refusal !== null) throw refusal;
      throw new DictationNotStarted(code);
    } finally {
      openingLive = false;
    }
    if (run !== generation) {
      // A stop retired this start while the shell was opening: the capture it
      // opened is closed by the same release every other exit uses.
      await releaseLive();
      throw new DictationNotStarted();
    }
    // The capture can fail in the window between the shell opening its device
    // and this call recording the session. Answering it as `recording` would be
    // the one state the mode says must not exist, and would leave the slot held,
    // so the failure is taken here and the release runs.
    if (openingLiveFailure !== null) {
      const code = openingLiveFailure;
      const failedOwner = by;
      await releaseLive();
      announce({ phase: "idle", outcome: "refused", error: code });
      for (const [listener, listenerOwner] of [...liveErrorListeners]) {
        if (listenerOwner === failedOwner) listener(code);
      }
      throw new DictationNotStarted(code);
    }
    announce({ phase: "recording", outcome: "started", error: null });
    session = "live";
    sessionOwner = by;
    endedOnFinal = false;
    endedText = "";
    busy = false;
  };

  /**
   * Ends the live session, once. Each turn already arrived as a `final`, so
   * there is no transcript to collect here and nothing to reopen afterwards.
   * The release is shared with every other exit, so the Rust slot is returned
   * on each of them.
   */
  const stopLive = async (by: DictationOwner = "composer"): Promise<void> => {
    if (by !== owner) return;
    if (sessionOwner !== null && by !== sessionOwner) return;
    // A mode that already released its capture — a failure, an earlier stop —
    // has nothing left to send; the release path already returned the slot.
    if (session !== "live") return;
    await releaseLive();
    emit({ phase: "idle" });
  };

  /**
   * The privacy pause. The capture closes; the session, its owner and its event
   * channel stay, so unmuting reopens the same call rather than starting a new
   * one.
   */
  const pauseLive = async (by: DictationOwner = "composer"): Promise<void> => {
    if (by !== owner || sessionOwner !== by || session !== "live") return;
    try {
      await resolvePort()?.pauseLive?.();
    } catch {
      // The session reports a capture it could not close through the same event
      // a lost device uses; there is nothing to announce here.
    }
    if (session === "live") emit({ phase: "idle" });
  };

  /** Clears the pause on the session the mode already holds. */
  const resumeLive = async (by: DictationOwner = "composer"): Promise<void> => {
    if (by !== owner || sessionOwner !== by || session !== "live") return;
    try {
      await resolvePort()?.resumeLive?.();
    } catch {
      // A failed reopen arrives as `dictation://live-error`; the mode ends
      // there rather than starting a capture per turn.
    }
    if (session === "live") emit({ phase: "recording" });
  };

  const subscribeLiveError = (
    listener: (code: DictationErrorCode) => void,
    by: DictationOwner = "composer"
  ): (() => void) => {
    liveErrorListeners.set(listener, by);
    return () => {
      liveErrorListeners.delete(listener);
    };
  };

  const subscribeTurnError = (
    listener: (code: DictationErrorCode) => void,
    by: DictationOwner = "composer"
  ): (() => void) => {
    turnErrorListeners.set(listener, by);
    return () => {
      turnErrorListeners.delete(listener);
    };
  };

  /**
   * The live capture could not stay open. There is no transcript to settle and
   * no microphone to reopen: the mode ends and says why. Reopening per turn and
   * calling that listening is exactly the bug this session exists to remove.
   *
   * The capture is released through {@link releaseLive} on the way out, so the
   * failure returns Rust's slot instead of leaving every microphone path
   * refused until the app restarts.
   */
  const liveFailed = (code: DictationErrorCode): void => {
    if (session !== "live") {
      // A shell can fail in the window between opening its device and this
      // engine recording the session. That failure belongs to the start that is
      // still waiting, not to nothing: it is kept and the start answers it.
      if (openingLive) openingLiveFailure = code;
      return;
    }
    const failedOwner = sessionOwner ?? owner;
    announce({ phase: "idle", outcome: "refused", error: code });
    // The release clears the session before it awaits the shell, so the ends
    // that a listener may run see no capture to close: the one stop is this
    // call's, not a second one from the mode's own exit.
    void releaseLive();
    for (const [listener, listenerOwner] of [...liveErrorListeners]) {
      if (listenerOwner === failedOwner) listener(code);
    }
  };

  /**
   * One turn could not be transcribed while the live capture stayed open. The
   * session keeps its phase, owner, and capture; only the mode is told so it
   * can say why and keep listening.
   */
  const turnFailed = (code: DictationErrorCode): void => {
    if (session !== "live") return;
    const failedOwner = sessionOwner ?? owner;
    for (const [listener, listenerOwner] of [...turnErrorListeners]) {
      if (listenerOwner === failedOwner) listener(code);
    }
  };

  /** Closes whatever session is open, whoever opened it. Used by `claim`. */
  const cancelAny = (): void => {
    generation += 1;
    capReached = false;
    if (capTimer !== null) {
      clearTimeout(capTimer);
      capTimer = null;
    }
    releaseStream();
    const port = resolvePort();
    const opened = session;
    // A session the shell ended at its final is still the shell's to close: its
    // cancel is the plugin's idempotent no-op, and asking it keeps one shape
    // whether the final arrived or the user pressed stop first.
    const ended = endedOnFinal;
    session = null;
    sessionOwner = null;
    endedOnFinal = false;
    endedText = "";
    if (opened === "live") {
      // The mode's one capture goes back through the single release path: Rust
      // holds `slots.live` until `dictation_live_stop` arrives, and a missed
      // stop refuses every later microphone path for the life of the process.
      void releaseLive();
      announce({ phase: "idle", outcome: "idle", error: null });
      return;
    }
    releaseLiveError();
    if (port === null || (snapshot.phase === "idle" && !ended)) return;
    if (opened === "stream" && port.cancelStream !== undefined) {
      void port.cancelStream().catch(() => {});
    } else if (opened === "one-shot" || port.cancelStream === undefined) {
      void port.cancel().catch(() => {});
    } else {
      // No session recorded but the control says recording: the bookkeeping is
      // wrong, so close by the shell's shape rather than leave a microphone on.
      void port.cancelStream().catch(() => {});
    }
    // The snapshot is already idle when the shell ended the session itself; it
    // has no announcement left to make.
    if (snapshot.phase !== "idle") announce({ phase: "idle", outcome: "idle", error: null });
  };

  /**
   * The owner's cancel. A surface going away may only close its own session:
   * the composer is remounted when the chat moves from the start screen to a
   * thread, and that unmount must not close the microphone the voice mode is
   * speaking over.
   */
  const cancel = (by: DictationOwner = "composer"): void => {
    if (by !== owner) return;
    if (sessionOwner !== null && by !== sessionOwner) return;
    cancelAny();
  };

  const cancelStreaming = cancel;

  return {
    subscribe,
    snapshot: read,
    refresh,
    start,
    stop,
    cancel,
    streaming,
    live,
    endsOnFinal,
    startStreaming,
    startTalkOver,
    stopStreaming,
    cancelStreaming,
    startLive,
    stopLive,
    pauseLive,
    resumeLive,
    subscribeLiveError,
    subscribeTurnError,
    subscribeTranscript,
    claim,
    claimedBy,
    subscribeLevel
  };
}

let shared: DictationEngineWithLevel | null = null;

/**
 * The app's one engine. Resolves a port only in a native shell: the browser
 * build gets `null`, so the control is unavailable rather than silently
 * reaching a platform speech API that may upload audio. The phone shells call
 * the plugin namespace; the desktop shell calls its own commands.
 */
export function dictationEngine(): DictationEngineWithLevel {
  shared ??= createDictation(() => {
    if (!isNativeWebview() || !(isTauriDesktop() || isTauriMobile())) return null;
    return nativeDictationPort(undefined, isTauriMobile() ? "mobile" : "desktop");
  });
  return shared;
}

/** Stops any dictation the app has running. Read-aloud calls this first. */
export function cancelDictation(): void {
  shared?.cancel();
}

/**
 * Binds the engine to React, and returns the snapshot it rendered against. The
 * app's one engine is the default; a test passes its own so it can answer with
 * a transcript it holds.
 */
export function useDictation(engine: DictationEngine = dictationEngine()): {
  engine: DictationEngine;
  snapshot: DictationSnapshot;
} {
  const snapshot = useSyncExternalStore(engine.subscribe, engine.snapshot, engine.snapshot);
  return { engine, snapshot };
}

/**
 * The sentence a live region says, or `null` when there is nothing to say.
 *
 * A surface reads only the announcements its own session made: voice mode's
 * "Listening" and "Added your words" belong to the orb, so the composer's region
 * neither repeats them nor replays the last one after the microphone returns.
 */
export function dictationAnnouncement(
  snapshot: DictationSnapshot,
  by: DictationOwner = "composer"
): string | null {
  if (snapshot.announcedBy !== by) return null;
  if (snapshot.error !== null) {
    switch (snapshot.error) {
      case "permission-denied":
        return "Cottage needs microphone access to take dictation.";
      case "no-input-device":
        return "No microphone was found.";
      case "aec-unavailable":
        return "This device can't cancel echo for voice mode. Use the Stop control to interrupt replies.";
      case "on-device-unavailable":
        return "This device can't dictate that language offline.";
      case "too-short":
      case "no-speech":
        return "Cottage didn't hear anything.";
      case "model-invalid":
        return "Cottage couldn't load its dictation model. Reinstalling the app should fix it.";
      case "no-render-reference":
        return "Cottage can't listen while it speaks on this device.";
      case "unsupported":
        return "This device has no on-device dictation.";
      case "service-unavailable":
        return "Cottage couldn't start voice input on this device. Try again.";
      case "too-long":
        return `Dictation stopped at ${DICTATION_MAX_SECONDS} seconds. Your words were kept.`;
      case "decode-failed":
      default:
        return "Cottage couldn't turn that into text.";
    }
  }

  switch (snapshot.outcome) {
    case "started":
      return "Listening.";
    case "inserted":
      return "Added your words to the message.";
    case "capped":
      return `Dictation stopped at ${DICTATION_MAX_SECONDS} seconds. Your words were kept.`;
    default:
      return null;
  }
}
