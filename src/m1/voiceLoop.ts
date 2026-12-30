/**
 * The hands-free conversation loop.
 *
 * ## What this is
 *
 * One mode of a spoken conversation, without a screen: the microphone opens
 * once and stays open, the words settle into turns, and the reply is spoken as
 * it streams. {@link createVoiceLoop} is the state machine that holds those
 * steps together. Everything it touches is injected — dictation, speech,
 * sending, and the clock — so the loop can be tested, and wired up, without a
 * microphone, a speaker, or a network.
 *
 * ## Why it is a state machine and not a chain of callbacks
 *
 * A turn has real races. The user can stop the app while the shell is still
 * decoding; the model can fail after two sentences have been spoken; a filler
 * scheduled while thinking must not fire after the answer has started. Each
 * step therefore carries a turn number, and a callback from an older turn
 * writes nothing. That is what keeps a late `onDone` from reopening a
 * microphone the user closed, and a late `onDelta` from restarting a reply they
 * interrupted.
 *
 * ## What a turn promises
 *
 * This mode is a call, not a walkie-talkie. The microphone session is opened
 * once by `start()` and belongs to the mode: it is not closed to send a turn
 * and it is not closed to speak a reply. A final transcript is the sentence,
 * read from the event itself, so the capture is never stopped to collect it.
 *
 * - `start()` opens the microphone and stops there. A second start is a no-op.
 * - A final transcript with no words is not a message. The mode stays
 *   listening, and when the shell ended the session at that final it opens the
 *   next one after a short pace, so `Listening` is never drawn over a closed
 *   microphone. Silence never ends the mode: the paced reopen repeats for as
 *   long as the reader stays in voice mode.
 * - The turn is sent once. On a shell that reports the first audible frame
 *   (`speech://state` speaking:true), `thinking` stays until that report and
 *   only then becomes `speaking`; a shell with no such report keeps the old
 *   rule of becoming `speaking` on the first segment the reply holds. The last
 *   segment finishing returns to listening on the same session.
 * - Words that settle while a reply is playing are a barge-in: the speaker is
 *   cut at once, everything already heard stays heard, and the new sentence is
 *   the next turn. The session stays open through the cut, and the transcript
 *   channel is never dropped, so the sentence that interrupted is heard.
 * - `interrupt()` is the manual barge-in: it stops the speaker at once, keeps
 *   what was already heard, and returns to the microphone instead of opening a
 *   second one.
 * - A send failure returns to listening and reports the error once, through the
 *   injected `onError`, so a failure has an observer whether it arrived as a
 *   rejected promise or through the turn's handlers.
 * - `stop()` cancels dictation, silences the speaker, and returns to `off` from
 *   any state. It is idempotent.
 * - `mute()` pauses the capture the mode holds, without ending the session when
 *   the shell can keep one (`pause`); a shell that cannot close it through that
 *   path closes the recogniser instead. `unmute()` clears the pause and resumes
 *   the same session, one open, never a new session per turn.
 *
 * The state the loop announces is derived from the capture the engine reports
 * ({@link VoiceLoopDictation.capture}), never from a flag the loop remembers. A
 * loop that believes it holds a microphone the shell already closed is a
 * `Listening` that hears nothing; every return to listening opens the
 * capture (or finds one open) before it announces the state.
 *
 * On a desktop shell the reply plays with the microphone the mode opened, and
 * that capture does not change hands: the shell's interruptible playback gates
 * the same capture for a talk-over and the mode's subscription stays attached
 * throughout. On Android's app cloud voice the shell has a real render
 * reference but its OS recogniser ends every session at a final, so when a
 * reply starts speaking the loop opens an echo-cancelled talk-over stream
 * without leaving `speaking`. The plugin captures with the platform echo
 * canceller and a speech-energy gate, injects only gated PCM into the OS
 * recogniser, and cuts the reply through the shell when sustained speech
 * starts; its final words become the next turn, and a wordless final while the
 * reply still plays reopens it, paced. A shell without a render reference — a
 * platform voice engine — opens no talk-over capture at all and the stop
 * control is its interruption. The one capture is the mode's for as long as
 * it runs; a reply is not a reason to stop it.
 *
 * Fillers are the loop's only spontaneous speech: a canned phrase, scheduled
 * while waiting. A pending phrase is cancelled when a real word or the reply's
 * first token arrives. A phrase already playing is kept until the reply's real
 * first audio frame starts, then stopped in the same step that moves the orb to
 * `speaking`, so the voice does not cut out before the reply is audible. They
 * never enter the transcript and are never sent anywhere.
 *
 * ## What this module does not do
 *
 * It does not render, does not know where a message goes on screen, and does not
 * import React. The UI lane binds {@link VoiceLoop.state} to its own live
 * region.
 */

import { spokenText, type DictationStreamEvent } from "./dictation";
import { VOICE_FILLERS, createFillers } from "./voiceFillers";
import { VoiceTurnRefused } from "./voice/refusal";
import { createSpeechFlusher } from "./voiceStream";
import { createWordClock } from "./spoken/clock";
import { countSpokenWords, wordsBeforeSegment } from "./spoken/highlight";
import {
  createVoiceCheckpointStore,
  isContinuationRequest,
  type VoiceCheckpointStore,
  type VoiceSpeechCheckpoint
} from "./voice/continuation";

/**
 * The pause before reopening a capture after a wordless final. It is on that
 * path only, and that path exists only where a final ends the session: a spoken
 * final reopens at once through its own turn, and a shell that keeps its
 * session open has nothing to reopen. The pause keeps the reopen cadence paced
 * instead of a hot loop.
 */
export const WORDLESS_REOPEN_DELAY_MS = 250;

/**
 * How long a listening mode stays silent before asking the model for one short
 * spoken check-in. Only a shell that provides {@link VoiceLoopDeps.checkIn}
 * schedules it; a shell without a model path never speaks unprompted.
 */
export const VOICE_CHECK_IN_DELAY_MS = 30_000;

/**
 * The pause after closing the listening capture before a check-in speaks. The
 * Android tone mute restores roughly 300 ms after stream teardown; waiting that
 * window keeps the first synthesized words from being swallowed by it.
 */
export const VOICE_CHECK_IN_SPEAK_DELAY_MS = 350;

/**
 * The reply was shown but never played: a streaming reply whose shell has
 * playback evidence (`heard`), on a shell that asked for a silent turn to be
 * reported (`reportSilentReply`), closed without a segment ever reaching the
 * device. The surface maps it to the sentence that says the answer could not be
 * read aloud, because a turn that produced no sound is a failure — not a quiet
 * return to listening over a line nobody heard.
 *
 * The scope is the evidence: a per-segment reply, or a shell that never opted
 * in, still settles on its close as it always has. The two are the same rule —
 * report only what the shell can prove — and there is no sentence here for a
 * silence nobody measured.
 */
export class VoiceLoopSilentReply extends Error {
  constructor() {
    super("voice: the reply produced no audible audio");
    this.name = "VoiceLoopSilentReply";
  }
}

/**
 * The output device went away while the reply was playing and the shell could
 * not bring it back. The words are on the sheet, but the reader lost the
 * audio route, not the volume: the surface maps this to the sentence that
 * names the output change instead of blaming the media volume.
 */
export class VoiceLoopDeviceLost extends Error {
  constructor() {
    super("voice: the audio output device was lost");
    this.name = "VoiceLoopDeviceLost";
  }
}

/**
 * One turn could not be transcribed while the capture stayed open. The mode is
 * not over: the surface shows the reason for the turn and the loop returns to
 * listening on the capture it already holds (or reopens one if the engine
 * closed it without a fatal error).
 */
export class VoiceLoopTranscriptionFailed extends Error {
  readonly code: string;
  constructor(code: string) {
    super(`voice: transcription failed: ${code}`);
    this.name = "VoiceLoopTranscriptionFailed";
    this.code = code;
  }
}

/** The shell's failure reasons for the output path start with this prefix. */
const OUTPUT_DEVICE_REASON = "no-output-device:";

function isOutputDeviceLost(error: unknown): boolean {
  const text =
    typeof error === "string"
      ? error
      : error !== null &&
          typeof error === "object" &&
          "message" in error &&
          typeof (error as { message: unknown }).message === "string"
        ? (error as { message: string }).message
        : "";
  return text.trimStart().startsWith(OUTPUT_DEVICE_REASON);
}

/**
 * One dictation event, as this module reads it. The shape is the dictation
 * engine's; the name is local so the loop's contract does not depend on the
 * transport that produced it.
 */
export type TranscriptEvent = DictationStreamEvent;

/** Where the loop is in a turn. */
export type VoiceLoopState = "off" | "listening" | "transcribing" | "thinking" | "speaking";

export interface VoiceLoopDictation {
  start(): Promise<void>;
  /**
   * Opens the echo-cancelled talk-over session over a playing reply. Optional:
   * a shell without it refuses talk-over rather than opening its ordinary
   * recogniser over its own speaker output.
   */
  startTalkOver?(): Promise<void>;
  cancel(): Promise<void>;
  /**
   * Pauses the capture without ending the session, for a shell that can keep
   * one open across the mode: the privacy pause closes the microphone and the
   * same session resumes on {@link resume}. Optional: a phone recogniser owns
   * its session and has no pause, so its mute closes the recogniser instead.
   */
  pause?(): Promise<void>;
  /**
   * Clears the pause on the session the mode already holds. Optional with
   * {@link pause}: a shell whose mute closed its recogniser opens a new one.
   */
  resume?(): Promise<void>;
  /**
   * Whether a capture is open right now, read from the engine rather than
   * remembered by the loop. This is the truth the announced state is derived
   * from: a flag the loop set can outlive the microphone it describes.
   */
  capture(): boolean;
  /**
   * Whether the shell's recogniser ends its own session when it delivers the
   * final result. Only such a shell can lose its capture to a final that heard
   * nothing: a session that keeps running past its finals, as a desktop window
   * does, is still listening on the capture it started with. Omitted reads as
   * `false` — the session outlives its finals — so a shell that keeps the
   * microphone open needs no reopen and is never counted by the bound.
   */
  endsOnFinal?(): boolean;
  subscribe(listener: (event: TranscriptEvent) => void): () => void;
  /**
   * One turn failed to transcribe while the capture stayed open. The mode
   * reports the reason and keeps listening; the capture is not a new mode.
   */
  subscribeTurnError?(listener: (code: string) => void): () => void;
}

export interface VoiceReplyStream {
  /** Queues complete segments, in reply order. */
  push(segments: readonly string[]): void;
  /** No more segments; resolves when the last word has played or was cut. */
  close(): Promise<boolean>;
  /** Stops this reply now. */
  stop(): void;
  /**
   * Whether any of this reply reached the device. Only a streaming transport
   * that reports playback state offers it; one that cannot answer omits it,
   * and a reply is then taken on its close.
   */
  heard?(): boolean;
  /**
   * Subscribes to the 0-based segment index, across the whole reply feed, that
   * the device just started playing. Optional: present only where the shell
   * reports playback state with a segment index, and absent on shells that
   * only report per-batch completion.
   */
  subscribeSegment?(listener: (segment: number) => void): () => void;
}

/** Extra context attached to one outgoing turn; never stored in the transcript. */
export interface VoiceLoopTurnContext {
  /** The previous reply was cut short and the user only heard its prefix. */
  readonly cutShort?: VoiceSpeechCheckpoint;
}

export interface VoiceLoopSpeech {
  availability(): Promise<{ available: boolean; reason: string | null }>;
  /**
   * Subscribes to the shell's report that the current reply's audio actually
   * started (first frame consumed by the device). Present only on a shell that
   * reports playback state; the loop then stays `thinking` until it fires. A
   * shell that omits it keeps the old rule: `speaking` on the first queued
   * segment.
   */
  subscribeStarted?(listener: () => void): () => void;
  /** Speaks the segments in order, resolving when the last one ends. */
  speak(segments: readonly string[]): Promise<void>;
  /**
   * Opens one speech job for a reply fed as its text arrives. `first` is the
   * complete segment(s) already in hand: they are queued as part of the open,
   * so the caller must not push them again. Optional, and offered only by a
   * shell that keeps a synthesis job open across a reply; a transport that
   * speaks one batch per call omits it and the caller keeps its per-segment
   * {@link speak} path.
   */
  openReply?(first: readonly string[]): Promise<VoiceReplyStream>;
  /**
   * Opens one streaming reply with the microphone open. Optional for the same
   * reason as {@link openReply}; a shell without a render reference omits it
   * and the loop keeps the per-batch {@link speakInterruptible} path.
   */
  openInterruptibleReply?(first: readonly string[]): Promise<VoiceReplyStream>;
  /**
   * Says one canned filler phrase. Optional: a shell that picks its reply's
   * engine marks this path so a filler can never decide it. The loop falls back
   * to {@link speak} where a shell does not separate them.
   */
  speakFiller?(segments: readonly string[]): Promise<void>;
  /**
   * Silences a filler still playing, without ending the mode or changing the
   * engine its reply would use. Paired with {@link speakFiller}.
   */
  stopFiller?(): void;
  /**
   * Loads the shell's voice before a reply needs it. Fire and forget: the mode
   * starts it and never waits, because a warm-up that fails must not stop a
   * turn that has not been asked for yet.
   */
  prewarm?(): void;
  /**
   * Whether a reply closed with no segment announced as playing is a failed
   * turn, reported through {@link VoiceLoopHandlers.onError}. Read only where
   * the shell has playback evidence for the reply (its stream's `heard`), and
   * set only by a shell that wants the outcome — the phone call. A shell that
   * omits it settles a closed reply as heard, exactly as every shell did before
   * this evidence existed.
   */
  reportSilentReply?: boolean;
  /**
   * Whether this shell can hear the user over its own playback. True only
   * where the speaker cancels its echo against a render reference; a platform
   * voice engine answers false and never fakes an interruption.
   */
  interruptible?(): boolean;
  /**
   * Speaks with the microphone open, resolving `true` when the user talked over
   * the reply. Read only when {@link interruptible} answers true.
   */
  speakInterruptible?(segments: readonly string[]): Promise<boolean>;
  /**
   * Stops now and settles any pending `speak` promise. The loop relies on that:
   * a barge-in or a stop hands the speaker back immediately, and the next turn's
   * audio must not wait for an utterance that has already been cut.
   */
  stop(): void;
  isSpeaking(): boolean;
}

export interface VoiceLoopDeps {
  dictation: VoiceLoopDictation;
  speech: VoiceLoopSpeech;
  /**
   * Send the user's turn; the reply arrives through the handlers. `context`
   * carries an ephemeral note for this request only (a previously cut reply),
   * never content for the visible transcript.
   */
  send(text: string, handlers: VoiceLoopHandlers, context?: VoiceLoopTurnContext): Promise<void>;
  /**
   * Generates one short spoken check-in after a long listening silence. Optional:
   * a shell without a model path never speaks unprompted. The signal aborts if
   * the reader speaks, mutes, or ends the mode. The reply is spoken and shown
   * in the voice transcript; the loop never stores it as a chat turn.
   */
  checkIn?(signal: AbortSignal): Promise<string>;
  /** The conversation the active turn belongs to; `null` before a chat exists. */
  conversationId?(): string | null;
  /**
   * Per-conversation storage for cut-reply checkpoints. Optional: the loop
   * creates its own in-memory store when omitted, and a surface that also
   * sends typed turns shares one store so both paths consume the same cut.
   */
  checkpoints?: VoiceCheckpointStore;
  /**
   * One dictation event, in the order the loop read it. A surface that draws
   * the spoken words reads them here rather than subscribing a second time:
   * the loop is the only place that knows when a final has already been cut by
   * a reply, so the order of the two speakers' lines is this call order.
   */
  onHeard?(event: TranscriptEvent): void;
  /** One reply delta, after the spoken words that caused it. */
  onReplyDelta?(delta: string): void;
  /**
   * The reply ended; its text is now final and stays in the transcript. Called
   * exactly once per turn, on every exit: the stream finishing, a cut or
   * barge-in, a speaker that failed, a stop. A reply left unsettled would take
   * the next turn's first delta and settle two turns as one line.
   */
  onReplyDone?(): void;
  /** The reply failed; nothing from it belongs in the transcript. */
  onReplyFailed?(): void;
  /**
   * Reports a failed turn, exactly once. This is the loop's only outward error
   * channel: the handlers belong to `send`, so a failure that arrives as a
   * rejected promise has nowhere else to go. A missing member makes the failure
   * silent, which a test would only notice if it passed one.
   */
  onError?(error: unknown): void;
  /** The word ordinal of the reply currently being spoken. */
  onSpoken?(word: number): void;
  /** Playback stopped; the spoken-word highlight no longer applies. */
  onSpokenEnd?(): void;
  now(): number;
  setTimer(ms: number, run: () => void): () => void;
}

export interface VoiceLoopHandlers {
  onDelta(delta: string): void;
  onDone(): void;
  onError(error: unknown): void;
}

export interface VoiceLoop {
  start(): Promise<void>;
  stop(): Promise<void>;
  state(): VoiceLoopState;
  subscribe(listener: (state: VoiceLoopState) => void): () => void;
  /** A held interrupt control: stops speech now and returns to the microphone. */
  interrupt(): Promise<void>;
  /** The reader's privacy pause: closes the capture without ending the mode. */
  mute(): Promise<void>;
  /** Clears the pause; reopens the capture once, when the mode can hear. */
  unmute(): Promise<void>;
}

export function createVoiceLoop(deps: VoiceLoopDeps): VoiceLoop {
  const checkpoints = deps.checkpoints ?? createVoiceCheckpointStore();
  const conversation = (): string | null => deps.conversationId?.() ?? null;
  const listeners = new Set<(state: VoiceLoopState) => void>();
  const fillers = createFillers({
    now: deps.now,
    setTimer: deps.setTimer,
    phrases: VOICE_FILLERS
  });

  let state: VoiceLoopState = "off";
  /**
   * Bumped by every step that supersedes the one before it: a new turn, an
   * interrupt, a stop. An asynchronous continuation carries the number it
   * started under and returns when it no longer matches.
   */
  let turn = 0;
  let detach: (() => void) | null = null;
  let detachTurnError: (() => void) | null = null;
  /**
   * Whether the reader turned the microphone off for this call. It is a fact
   * about the session, not a rendering detail: a muted loop does not open a
   * capture and does not hand one to a reply, and clearing it reopens the
   * capture exactly once.
   */
  let muted = false;
  /**
   * The paced reopen scheduled after a wordless final. Only that path has a
   * timer: a spoken final reopens at once through its own turn.
   */
  let reopen: (() => void) | null = null;
  /**
   * Whether the capture the engine holds right now was opened for a reply's
   * talk-over gate. It must be handed back to an ordinary listening session
   * when the reply ends, rather than left as the mode's microphone.
   */
  let talkOverCapture = false;
  /**
   * Set when the shell refused the talk-over capture (an old Android API, no
   * platform echo canceller, or a failed start). The mode then speaks one-way
   * for the rest of this run instead of retrying or faking an interruption.
   */
  let talkOverRefused = false;
  /** The pending idle check-in timer, if any. */
  let checkInTimer: (() => void) | null = null;
  /** The in-flight check-in request; aborted when this listening stretch ends. */
  let checkInController: AbortController | null = null;
  /** Whether a check-in already ran in this silent stretch. */
  let checkInDone = false;

  /** Segments the reply has produced that have not been handed to the speaker. */
  let queue: string[] = [];
  /** Every segment queued for this reply, in playback order. */
  let replySegments: string[] = [];
  /**
   * How many leading segments of this reply the device is known to have
   * reached. Updated from `subscribeSegment` where the shell reports it, and
   * otherwise approximated by completed `speak`/`speakInterruptible` batches
   * (see the batch path in `pump`); a shell with neither leaves it at zero.
   */
  let replyHeardCount = 0;
  /** Word ordinal where the active continuation's remaining reply starts. */
  let replyWordOffset = 0;
  /** Next batch segment index the batch-path word clock starts from. */
  let batchSegmentCursor = 0;
  /** Whether this reply's word clock has started for the current playback. */
  let clockStarted = false;
  /** Whether the shell has reported real playback start for this reply. */
  let playbackStarted = false;
  /** First clock arguments held until the shell reports real playback start. */
  let pendingClock: { readonly segments: readonly string[]; readonly base: number } | null = null;
  /** Releases the segment progress listener for the current reply, if any. */
  let detachSegment: (() => void) | null = null;
  let pumping = false;
  const wordClock = createWordClock({
    now: deps.now,
    setTimer: deps.setTimer,
    onWord: (word) => {
      deps.onSpoken?.(word);
    }
  });
  /** Whether the reply has finished streaming; the queue may still be playing. */
  let replyDone = false;
  /**
   * The one speech job this reply is fed into, when the shell keeps one open
   * across the reply. `null` means the reply is on the per-segment path: either
   * the shell has no streaming speaker, or opening one failed for this reply.
   */
  let stream: VoiceReplyStream | null = null;
  /**
   * Set when this reply could not open a streaming job. It stays on the
   * per-segment path until the turn ends rather than retrying an open at every
   * sentence, which would add a failed round trip to each one. The next reply
   * starts from a clean decision.
   */
  let streamingUnavailable = false;
  /**
   * The filler utterances still playing, keyed by run. Two waits can overlap —
   * a slow transcript followed by a slow first token — so "a filler is playing"
   * cannot be one flag: each utterance is tracked, and a late settle removes
   * only its own.
   */
  const fillersPlaying = new Set<number>();
  /** Identifies a filler utterance, so a settle removes only its own run. */
  let fillerRun = 0;

  /** Stops any filler that is still speaking. */
  const silenceFiller = (): void => {
    if (fillersPlaying.size === 0) return;
    fillersPlaying.clear();
    fillerRun += 1;
    try {
      // A filler has its own stop: it silences the phrase without ending the
      // mode or changing the engine the reply's first batch will choose.
      if (deps.speech.stopFiller !== undefined) deps.speech.stopFiller();
      else deps.speech.stop();
    } catch {
      // A speaker that refuses to stop is already silent.
    }
  };

  const nextTurn = (): number => {
    turn += 1;
    return turn;
  };

  /** Cancels a paced reopen still waiting. */
  const clearReopen = (): void => {
    reopen?.();
    reopen = null;
  };

  const clearCheckIn = (): void => {
    checkInTimer?.();
    checkInTimer = null;
    checkInController?.abort();
    checkInController = null;
  };

  const armCheckIn = (): void => {
    checkInTimer?.();
    checkInTimer = null;
    if (state !== "listening" || muted || checkInDone || deps.checkIn === undefined) return;
    const current = turn;
    checkInTimer = deps.setTimer(VOICE_CHECK_IN_DELAY_MS, () => {
      checkInTimer = null;
      if (state !== "listening" || muted || checkInDone || current !== turn) return;
      void runCheckIn(current);
    });
  };

  const waitCheckIn = (ms: number, signal: AbortSignal): Promise<void> =>
    new Promise((resolve) => {
      let settled = false;
      let cancel: (() => void) | null = null;
      const finish = (): void => {
        if (settled) return;
        settled = true;
        cancel?.();
        cancel = null;
        signal.removeEventListener("abort", finish);
        resolve();
      };
      signal.addEventListener("abort", finish, { once: true });
      cancel = deps.setTimer(ms, finish);
      if (signal.aborted) finish();
    });

  const runCheckIn = async (current: number): Promise<void> => {
    const checkIn = deps.checkIn;
    if (checkIn === undefined || state !== "listening" || muted || current !== turn) return;
    checkInDone = true;
    const controller = new AbortController();
    checkInController = controller;
    let text = "";
    try {
      text = (await checkIn(controller.signal)).trim();
    } catch {
      text = "";
    }
    if (checkInController === controller) checkInController = null;
    if (controller.signal.aborted || state !== "listening" || muted || current !== turn) return;
    if (text === "") return;
    // Leave `listening` and retire the opening turn before closing the capture:
    // the recogniser's own closing events must neither reopen it nor count as
    // a reader turn while the check-in is being turned into speech. The
    // check-in gets a new turn id, checked after every await below.
    clearReopen();
    const id = nextTurn();
    setState("thinking");
    // The controller was detached so leaving `listening` would not abort this
    // request; it is attached again now so speech, mute, or stop can abort the
    // check-in before it speaks.
    checkInController = controller;
    resetReply();
    // Close the listening capture before the check-in speaks: a voice engine
    // playing through this device's mic would otherwise transcribe itself.
    if (hasCapture()) {
      try {
        await closeCapture();
      } catch {
        // A capture that already closed is closed.
      }
    }
    if (id !== turn || isOff()) return;
    if (controller.signal.aborted || muted) {
      if (checkInController === controller) checkInController = null;
      void handoffToListening();
      return;
    }
    // Let the shell restore its brief listening mute before synthesized words
    // reach the speaker.
    await waitCheckIn(VOICE_CHECK_IN_SPEAK_DELAY_MS, controller.signal);
    if (id !== turn || isOff()) return;
    if (controller.signal.aborted || muted) {
      if (checkInController === controller) checkInController = null;
      void handoffToListening();
      return;
    }
    if (checkInController === controller) checkInController = null;
    // A spoken assistant line, not a stored chat turn: show it in the voice
    // transcript, speak it, and let the ordinary reply teardown reopen
    // listening afterwards.
    replySettled = false;
    deps.onReplyDelta?.(text);
    replyDone = true;
    queueSegments([text], id);
  };

  const setState = (next: VoiceLoopState): void => {
    if (state === next) return;
    const previous = state;
    state = next;
    if (next === "listening") armCheckIn();
    else if (previous === "listening") clearCheckIn();
    for (const listener of [...listeners]) listener(state);
  };

  /**
   * Whether the mode has ended, read through a call so a check after an await
   * sees a stop a listener may have run in the meantime.
   */
  const isOff = (): boolean => state === "off";

  /**
   * Whether the loop is still listening. Read through a call so the check sees
   * a listener's change: narrowing after `setState` would assume no listener
   * ran, and a listener may stop the loop from inside the notification.
   */
  const stillListening = (): boolean => state === "listening";

  const subscribe = (listener: (state: VoiceLoopState) => void): (() => void) => {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  };

  /**
   * Stops and drops the reply's streaming job, if it has one.
   *
   * Called from every path that ends a reply — a turned-over turn, a barge, a
   * failure, a mode stop — so a new reply can never push into an old job. The
   * speech port's own `stop` is called by those paths too; a stream stop is
   * idempotent and settles the close the reply was awaiting.
   */
  const stopStream = (): void => {
    const active = stream;
    stream = null;
    streamingUnavailable = false;
    if (active === null) return;
    try {
      active.stop();
    } catch {
      // A stream that refuses to stop is already silent.
    }
  };

  const resetReply = (): void => {
    queue = [];
    replyDone = false;
    replySegments = [];
    replyHeardCount = 0;
    wordClock.stop();
    deps.onSpokenEnd?.();
    replyWordOffset = 0;
    batchSegmentCursor = 0;
    clockStarted = false;
    playbackStarted = false;
    pendingClock = null;
    releaseSegmentWatch();
    releaseStartWatch();
    stopStream();
  };

  /** Starts the estimated clock now that playback is known to be running. */
  const startClock = (segments: readonly string[], base: number): void => {
    clockStarted = true;
    playbackStarted = true;
    pendingClock = null;
    wordClock.start(segments, base);
  };

  /**
   * Holds the first clock until the shell reports a real first frame. A shell
   * with no start report cannot tell us, so its clock starts with the job.
   */
  const holdClockUntilStart = (segments: readonly string[], base: number): void => {
    if (clockStarted || playbackStarted || deps.speech.subscribeStarted === undefined) {
      startClock(segments, base);
      return;
    }
    pendingClock = { segments, base };
  };

  /**
   * Starts (or restarts) the estimated word clock at one segment of the reply.
   * The ordinal base is the reply offset (for continuations) plus every word
   * heard before that segment.
   */
  const startSpokenSegment = (index: number): void => {
    if (index < 0 || index >= replySegments.length) return;
    const base = replyWordOffset + wordsBeforeSegment(replySegments, index);
    startClock([replySegments[index]!], base);
  };

  /** Drops the segment progress listener for the reply that just ended. */
  const releaseSegmentWatch = (): void => {
    const release = detachSegment;
    detachSegment = null;
    try {
      release?.();
    } catch {
      // A listener that refused to detach is already gone.
    }
  };

  /**
   * Starts following segment playback for a streaming reply. The listener is
   * ignored once the turn retires; progress clamps to the segments queued for
   * this reply, so a replay or stale index cannot overstate what was heard.
   */
  const watchSegments = (opened: VoiceReplyStream, current: number): void => {
    releaseSegmentWatch();
    if (opened.subscribeSegment === undefined) return;
    let released = false;
    const release = opened.subscribeSegment((segment) => {
      if (released || current !== turn) return;
      if (!Number.isInteger(segment) || segment < 0) return;
      replyHeardCount = Math.max(replyHeardCount, Math.min(replySegments.length, segment + 1));
      startSpokenSegment(segment);
    });
    if (released) {
      try {
        release();
      } catch {
        // Already released.
      }
      return;
    }
    detachSegment = () => {
      released = true;
      release();
    };
  };

  /**
   * Saves how far the active reply was heard before the reply is torn down.
   * Called on every cut path (talk-over, Stop, `interrupt()`, mode stop, a
   * playback failure) but never on a reply that played to the end.
   *
   * When the model was still streaming the rest is unknown: the checkpoint
   * records the heard prefix and `remainder: null` so the continuation rules
   * ask the model to continue from that prefix instead of inventing a tail.
   */
  const recordCutCheckpoint = (): void => {
    if (replySegments.length === 0 || replyHeardCount <= 0) return;
    const heardCount = Math.max(0, Math.min(replySegments.length, replyHeardCount));
    if (heardCount === 0) return;
    const streaming = !replyDone;
    const remainderSegments = streaming ? undefined : replySegments.slice(heardCount);
    if (!streaming && (remainderSegments === undefined || remainderSegments.length === 0)) {
      // Everything queued was heard: there is nothing to continue.
      return;
    }
    const remainder =
      remainderSegments === undefined || remainderSegments.length === 0
        ? null
        : remainderSegments.join(" ");
    if (!streaming && (remainder === null || remainder.trim() === "")) return;
    const checkpoint: VoiceSpeechCheckpoint = {
      conversationId: conversation(),
      segments: [...replySegments],
      heardCount,
      streaming,
      replyText: replySegments.join(" "),
      heardText: replySegments.slice(0, heardCount).join(" "),
      heardWordOffset:
        replyWordOffset + countSpokenWords(replySegments.slice(0, heardCount).join(" ")),
      remainder,
      ...(remainderSegments === undefined ? {} : { remainderSegments: [...remainderSegments] })
    };
    checkpoints.set(checkpoint);
  };

  /**
   * Releases the listener waiting for this reply's real playback start. Set
   * only while the reply is queued on a shell that reports playback state.
   */
  let detachStarted: (() => void) | null = null;
  /** Whether this reply is still waiting for its start report. */
  let awaitingStart = false;

  /** Drops the start wait, if any, so a late report cannot change the state. */
  const releaseStartWatch = (): void => {
    awaitingStart = false;
    const release = detachStarted;
    detachStarted = null;
    try {
      release?.();
    } catch {
      // A listener that refused to detach is already gone.
    }
  };

  /**
   * Whether the sheet has already been told this turn's reply is over.
   * Every exit from a turn settles the reply line exactly once; the flag is
   * what makes the settling idempotent, so two paths that both end a turn
   * cannot split one reply into two lines.
   */
  let replySettled = true;

  /**
   * Ends the reply line wherever the turn stops: the stream finishing, a cut,
   * a barge-in, a failed speaker, a stop. A reply left unsettled would absorb
   * the next turn's first token and settle two turns as one line.
   */
  const settleReply = (): void => {
    if (replySettled) return;
    replySettled = true;
    deps.onReplyDone?.();
  };

  /** Whether this shell can hear the user while the reply plays. */
  const canSpeakInterruptible = (): boolean =>
    !muted &&
    !talkOverRefused &&
    deps.speech.interruptible?.() === true &&
    deps.speech.speakInterruptible !== undefined;

  /** Whether a capture is open, as the engine reports it. */
  const hasCapture = (): boolean => deps.dictation.capture();

  /**
   * Whether this shell's recogniser ends its own session at a final. The
   * wordless-final bound belongs to that shape only: a session that keeps
   * running still holds the capture its finals arrived on, so a silent turn
   * there is not a run against the microphone and must never end the mode.
   */
  const endsOnFinal = (): boolean => deps.dictation.endsOnFinal?.() === true;

  /** Closes whatever capture is open, including one the playback holds. */
  const closeCapture = async (): Promise<void> => {
    try {
      await deps.dictation.cancel();
    } catch {
      // A shell that refuses to cancel owns a closed microphone too.
    }
  };

  /**
   * Opens the capture if the mode does not hold one. `true` only when the
   * engine reports a capture afterwards: a start that resolves without one is
   * the shell taking the call and doing nothing. Concurrent callers share one
   * open, so an unmute racing the next listen asks the shell once.
   */
  let opening: { readonly talkOver: boolean; readonly promise: Promise<boolean> } | null = null;
  const openCapture = (talkOver = false): Promise<boolean> => {
    if (hasCapture()) return Promise.resolve(true);
    if (talkOver && deps.dictation.startTalkOver === undefined) return Promise.resolve(false);
    if (opening !== null) return opening.promise;
    const promise: Promise<boolean> = Promise.resolve()
      .then(() =>
        talkOver ? deps.dictation.startTalkOver!() : deps.dictation.start()
      )
      .then(
        () => hasCapture(),
        () => false
      );
    const current = { talkOver, promise };
    opening = current;
    void promise.then(() => {
      if (opening === current) opening = null;
    });
    return promise;
  };

  /**
   * Opens the echo-cancelled talk-over capture for a reply that has just
   * started playing on a shell whose recogniser ends its own session at every
   * final. The desktop keeps its live capture open across the reply, a
   * platform voice with no render reference is not interruptible, and a shell
   * without the AEC-gated stream is left alone: its ordinary recogniser would
   * hear the reply's own speaker output. The capture is opened without
   * announcing `listening`: the state stays `speaking` while the gated stream
   * hears the interruption.
   */
  const armTalkOverCapture = (current: number): void => {
    if (current !== turn || state !== "speaking" || muted || talkOverRefused) return;
    if (!canSpeakInterruptible() || !endsOnFinal() || hasCapture()) return;
    if (deps.dictation.startTalkOver === undefined) {
      talkOverRefused = true;
      return;
    }
    void openCapture(true).then((opened) => {
      if (current !== turn || state !== "speaking" || muted) {
        if (opened) void closeCapture();
        return;
      }
      if (opened) {
        talkOverCapture = true;
        return;
      }
      // The capture was refused (old API, no echo canceller, or a failed
      // open). Stay one-way for this run rather than faking a talk-over.
      talkOverRefused = true;
    });
  };

  /**
   * Returns to listening. The mode is a call, so the session it already holds
   * is not reopened: a new one is opened only when there is none (the first
   * listen, or the one after a mute on a shell whose recogniser cannot pause).
   *
   * `listening` is announced only once the capture is open, because the surface
   * derives what it says from that state: an announcement that got ahead of the
   * microphone would be a mode that listens with nothing behind it.
   */
  const listen = async (): Promise<void> => {
    if (state === "off") return;
    if (muted) {
      // The reader turned the input off. There is no capture to open; the
      // surface says `Microphone muted` rather than announcing a microphone.
      setState("listening");
      return;
    }
    // The turn this step is arming for. Opening a capture spans a real session
    // start, and a turn can begin inside it — a trailing final settles and is
    // sent. That turn owns the state from then on, so this older step must
    // write nothing. Checking `off` alone would announce `listening` over a
    // turn that is already thinking, and its reply would be dropped.
    const current = turn;
    if (!hasCapture()) {
      const opened = await openCapture();
      // A listener may have stopped the loop while the shell was opening; the
      // microphone must not stay open behind its back.
      if (isOff()) {
        if (opened) await closeCapture();
        return;
      }
      if (current !== turn) return;
      if (!opened) {
        // A microphone that cannot open is a loop that cannot listen. The
        // caller starts again; the loop does not pretend to be listening.
        detach?.();
        detach = null;
        detachTurnError?.();
        detachTurnError = null;
        setState("off");
        return;
      }
    }
    if (current !== turn) return;
    setState("listening");
  };

  /**
   * Speaks one canned phrase. A filler is scheduled while waiting and cancelled
   * when a real word arrives or the reply's audio starts, so this only runs
   * while the turn is still waiting for that.
   */
  const speakFiller = (text: string): void => {
    if (state !== "transcribing" && state !== "thinking") return;
    // At most one filler is audible: a later wait replaces the one it follows.
    silenceFiller();
    const run = (fillerRun += 1);
    fillersPlaying.add(run);
    // A filler has no place in the reply, so a failure to speak it is silence.
    // It goes through the shell's filler path when there is one: a canned phrase
    // must never decide the engine the reply is spoken by.
    const spoken =
      deps.speech.speakFiller !== undefined
        ? deps.speech.speakFiller([text])
        : deps.speech.speak([text]);
    void Promise.resolve(spoken)
      .catch(() => {})
      .then(() => {
        // Only this utterance ends here; a later one keeps its own run.
        fillersPlaying.delete(run);
      });
  };

  /**
   * Returns to an ordinary listening session once a reply is over. If the
   * reply's talk-over capture is still open, it is cancelled first so a normal
   * recogniser session owns the microphone rather than leaving the AEC gate,
   * its silence and its unmuted music stream behind as the listening capture.
   */
  const handoffToListening = async (): Promise<void> => {
    const stopped = (): boolean => state === "off";
    if (stopped()) return;
    const current = turn;
    const pendingTalkOver = opening?.talkOver === true;
    if (talkOverCapture || pendingTalkOver) {
      talkOverCapture = false;
      if (opening !== null) await opening.promise;
      if (stopped() || current !== turn) return;
      if (hasCapture()) {
        await closeCapture();
        if (stopped() || current !== turn) return;
      }
    }
    void listen();
  };

  /** Ends the turn when the reply is done and the last segment has played. */
  const finishIfIdle = (current: number): void => {
    // An open stream is still speaking: its close is what says the last word
    // played, so the turn is not idle yet.
    if (current !== turn || !replyDone || pumping || queue.length > 0 || stream !== null) return;
    // A reply that ended without ever playing audio (empty, code-only, or a
    // cancelled start) must not leave a filler talking into listening.
    fillers.cancel();
    silenceFiller();
    // A delta that landed after the stream reported itself done still belongs to
    // this turn: it settles here rather than riding into the next one.
    settleReply();
    resetReply();
    // The turn is over. Retiring it is what stops a late handler, written for a
    // reply that has already ended, from speaking over the listening mode.
    nextTurn();
    // Hand any talk-over capture back and open the ordinary listening session
    // (or keep the one a desktop reply already held).
    void handoffToListening();
  };

  /**
   * Cuts the reply now, keeping every word already heard. Used by both
   * interruptions: a manual press, and the user talking over the reply.
   */
  const cutReply = (): void => {
    // Save where playback actually got before tearing the reply down.
    recordCutCheckpoint();
    // Whatever the reply managed to say before the cut is final text: it keeps
    // its line, and the words that interrupted it follow it.
    settleReply();
    fillers.cancel();
    resetReply();
    fillersPlaying.clear();
    fillerRun += 1;
    try {
      deps.speech.stop();
    } catch {
      // Nothing is playing.
    }
  };

  /** Whether this reply may be opened as one streaming job. */
  const canStreamReply = (): boolean =>
    deps.speech.openReply !== undefined ||
    (canSpeakInterruptible() && deps.speech.openInterruptibleReply !== undefined);

  /**
   * Opens this reply's one speech job.
   *
   * The talk-over path wins when the mode can hear one: it is the same
   * microphone-handed-over shape the batch path uses. Where a shell has
   * streaming without a render reference (Android's bundle), the one-way stream
   * is used. A shell with neither is never asked: {@link canStreamReply} is
   * false and the per-segment path runs, which is what a platform engine has
   * always done.
   */
  const openReplyStream = (first: readonly string[]): Promise<VoiceReplyStream> => {
    if (canSpeakInterruptible() && deps.speech.openInterruptibleReply !== undefined) {
      return deps.speech.openInterruptibleReply(first);
    }
    if (deps.speech.openReply !== undefined) return deps.speech.openReply(first);
    return Promise.reject(new Error("voice: this shell has no streaming speaker"));
  };

  /**
   * Plays the queue in order.
   *
   * With a streaming speaker the reply is one job: the first call opens it,
   * later calls push whatever has settled, and the close — the reply's last
   * segment queued — resolves when the last word has played. The shell
   * synthesises ahead inside that job, so no sentence pays a cold start.
   *
   * Without one, each call takes whatever is waiting as one batch and `speak`
   * resolves when the last segment of that batch ends, exactly as before.
   */
  const pump = async (current: number): Promise<void> => {
    if (pumping) return;
    pumping = true;
    try {
      if (stream === null && !streamingUnavailable && queue.length > 0 && canStreamReply()) {
        try {
          // The queue in hand is what lets the shell choose its engine: an
          // Android bundle reads the first segment's script before it opens,
          // exactly as the batch path does with its first batch. It is copied
          // because the port may hold it across awaits; the queue itself is
          // emptied now, so a segment that settles meanwhile waits for the
          // next push instead of riding along in a snapshot.
          const seed = [...queue];
          queue = [];
          let opened: VoiceReplyStream;
          try {
            opened = await openReplyStream(seed);
          } catch (error) {
            // Put the seed back in front of anything that settled while the
            // open was failing: the batch path below speaks it. Only for a live
            // turn: a retirement empties the queue on purpose, and a rejected
            // open must not hand a retired reply's words to the next one.
            if (current === turn) queue = [...seed, ...queue];
            throw error;
          }
          if (current !== turn || state === "off") {
            // The turn was retired while the shell was opening the job: it must
            // not speak a reply nobody is listening to.
            opened.stop();
            return;
          }
          stream = opened;
          // Follow actual segment playback where the shell reports it. A shell
          // without a segment event gets no segment precision on the streaming
          // path and never pretends to have it.
          watchSegments(opened, current);
          // A shell without segment events still advances across the first
          // batch: later batches wait for the shell's segment reports. Hold
          // the clock until the shell reports that audio actually started.
          if (!clockStarted) holdClockUntilStart(seed, replyWordOffset);
        } catch {
          // A shell that offered streaming but could not open this reply keeps
          // the per-segment path for the rest of the turn. The reply is not
          // dropped: the queue is still here, and the next branch speaks it.
          // Only the live turn decides that; a rejection that lands after the
          // turn was retired must not change the next turn's speaker.
          if (current === turn) streamingUnavailable = true;
        }
      }

      if (stream !== null) {
        if (queue.length > 0) {
          const batch = queue;
          queue = [];
          stream.push(batch);
        }
        if (replyDone) {
          // The reply's text is complete: closing is what asks the shell to
          // settle, and its answer says whether the user talked over it.
          const finished = stream;
          stream = null;
          let barged = false;
          try {
            barged = await finished.close();
          } catch (error) {
            if (current !== turn) return;
            if (isOutputDeviceLost(error)) {
              // The output route changed or disconnected and the shell could
              // not reopen it. That is not a silent stream: say the output was
              // lost instead of sending the reader to the volume control.
              failDeviceLost();
              return;
            }
            // The close reported a failed push. Whether a word was heard is not
            // this catch's to decide: the stream's own evidence below is what
            // tells a reply that never played from one whose last sentence
            // failed after the rest was heard.
            recordCutCheckpoint();
            queue = [];
            replyDone = true;
          }
          if (current !== turn) return;
          if (barged) {
            // The reply is over here, so its line settles before the next
            // listen; hand the talk-over capture back instead of leaving its
            // AEC gate attached as the listening session.
            recordCutCheckpoint();
            settleReply();
            resetReply();
            void handoffToListening();
            return;
          }
          if (
            deps.speech.reportSilentReply === true &&
            finished.heard !== undefined &&
            !finished.heard()
          ) {
            // The whole reply was pushed and closed, and no segment ever
            // reached the device. The words are on the sheet, so the turn must
            // not settle as if it had been heard. Only a shell that asked for
            // this report is checked: a stream that can answer `heard()` still
            // settles on its close elsewhere, exactly as before.
            failSilent();
            return;
          }
        }
      } else {
        while (current === turn && queue.length > 0) {
          const batch = queue;
          queue = [];
          const batchBase = replyWordOffset + wordsBeforeSegment(replySegments, batchSegmentCursor);
          holdClockUntilStart(batch, batchBase);
          batchSegmentCursor += batch.length;
          if (canSpeakInterruptible() && deps.speech.speakInterruptible !== undefined) {
            // The interruptible playback speaks over the capture the mode already
            // holds: on desktop the shell gates that same microphone for a
            // talk-over, so nothing is stopped, opened, or handed between owners
            // for the reply.
            let barged = false;
            let batchCompleted = false;
            try {
              barged = await deps.speech.speakInterruptible(batch);
              batchCompleted = !barged;
            } catch {
              // No render reference on this machine, or a canceller that would
              // not build: the reply is still spoken, one-way, as before. The
              // mode's capture was never closed for it.
              await deps.speech.speak(batch);
              batchCompleted = true;
            }
            if (current !== turn) return;
            // Batch shells have no per-segment event: a completed batch is the
            // stated approximation of what was heard, never a mid-batch guess.
            if (batchCompleted) replyHeardCount += batch.length;
            if (barged) {
              // The reply is over here, so its line settles before the next
              // listen; hand the talk-over capture back instead of leaving its
              // AEC gate attached as the listening session.
              recordCutCheckpoint();
              settleReply();
              resetReply();
              void handoffToListening();
              return;
            }
          } else {
            await deps.speech.speak(batch);
            if (current !== turn) return;
            // Completed-batch approximation for shells without segment events.
            replyHeardCount += batch.length;
          }
        }
      }
    } catch (error) {
      // The speaker failing is not a reason to strand the conversation: the
      // turn is over, and the next one can still be heard. What was heard is
      // settled as this turn's line, never as a prefix of the next reply.
      if (current !== turn) return;
      if (isOutputDeviceLost(error)) {
        // A batch reply whose output route went away is reported the same way
        // as a stream that lost it: the reader is told the output changed, not
        // sent to the volume control and left on Listening over a silent line.
        failDeviceLost();
        return;
      }
      // A speaker failure mid-reply cuts whatever had not been heard yet.
      recordCutCheckpoint();
      settleReply();
      queue = [];
      replyDone = true;
    } finally {
      pumping = false;
      // A retired pump may unwind after the next turn (for example a local
      // continuation of a cut reply) has already queued its first segments.
      // Those belonged to the new turn, so hand them to a fresh pump.
      if (current !== turn && queue.length > 0 && state !== "off") void pump(turn);
    }
    if (queue.length > 0 && state !== "off") {
      // A batch arrived while an older turn's pump was finishing. The queue is
      // shared, but every segment in it belongs to the current turn.
      void pump(turn);
      return;
    }
    finishIfIdle(current);
  };

  const queueSegments = (segments: readonly string[], current: number): void => {
    // Real audio is arriving: a filler not yet spoken must never fire late.
    fillers.cancel();
    if (current !== turn || segments.length === 0) return;
    replySegments.push(...segments);
    queue.push(...segments);
    if (state === "thinking") {
      if (deps.speech.subscribeStarted === undefined) {
        // A shell that reports no playback state keeps the old rule: the
        // first queued segment is taken as the start of speech, and any filler
        // still playing stops at that same instant.
        silenceFiller();
        setState("speaking");
        armTalkOverCapture(current);
      } else if (!awaitingStart) {
        // A shell that can report the first frame is the truth: stay
        // `thinking`, with any filler still audible, until it says audio
        // actually started. The filler is stopped in the same step that moves
        // the state to `speaking`, so the two voices never overlap and there is
        // no silence gap before the reply plays.
        awaitingStart = true;
        let earlyRelease: (() => void) | null = null;
        const release = deps.speech.subscribeStarted(() => {
          if (current !== turn || !awaitingStart || state !== "thinking") return;
          fillers.cancel();
          silenceFiller();
          releaseStartWatch();
          playbackStarted = true;
          const pending = pendingClock;
          if (pending !== null) startClock(pending.segments, pending.base);
          setState("speaking");
          armTalkOverCapture(current);
        });
        if (!awaitingStart) {
          // The report arrived synchronously inside the subscription.
          earlyRelease = release;
        } else {
          detachStarted = release;
        }
        if (earlyRelease !== null) {
          try {
            earlyRelease();
          } catch {
            // Already released.
          }
        }
      }
    }
    void pump(current);
  };

  /**
   * Speaks the unsaid remainder of a cut reply as pure playback: no model
   * request, no `send`, no filler, and no reply delta for the transcript. The
   * same reply voice path (stream or batches, whichever the loop chooses) is
   * used, so a second talk-over cuts it and records a new checkpoint for what
   * is left of that remainder.
   */
  const resumeContinuation = (current: number, checkpoint: VoiceSpeechCheckpoint): void => {
    if (current !== turn || state === "off") return;
    const remainder = checkpoint.remainderSegments ?? [];
    if (remainder.length === 0) return;
    settleReply();
    resetReply();
    replyWordOffset = checkpoint.heardWordOffset ?? countSpokenWords(checkpoint.heardText);
    checkpoints.clear(conversation());
    setState("thinking");
    replyDone = true;
    queueSegments(remainder, current);
  };

  /** The words one event carries: the settled text and the recogniser's guess. */
  const wordsIn = (event: TranscriptEvent): string => {
    const left = event.committed.trimEnd();
    const right = event.tentative.trimStart();
    if (left === "") return right;
    if (right === "") return left;
    return `${left} ${right}`;
  };

  /**
   * Sends the sentence the final event carried. The capture is never stopped to
   * collect it: the words are the event's, and the session stays open so the
   * next turn can start from the microphone this one is using. An empty or
   * whitespace-only transcript is not a message.
   */
  const sendAfterTranscript = async (current: number, said: string): Promise<void> => {
    setState("transcribing");
    fillers.cancel();
    const text = spokenText(said).trim();
    if (text === "") {
      // Silence is not a message. The session never closed, so there is nothing
      // to reopen: the mode is still listening where it was.
      if (current === turn) void listen();
      return;
    }
    // The settled words paint once as `transcribing` before the turn leaves.
    // The sentence is already in hand, so this is a frame, not a wait.
    await Promise.resolve();
    if (current !== turn) return;

    // Any non-local turn consumes the active conversation's cut checkpoint:
    // the model is told where the last reply stopped, once, for this request.
    const cut = checkpoints.take(conversation());
    await sendTurn(text, current, cut === null ? undefined : { cutShort: cut });
  };

  const sendTurn = async (
    text: string,
    current: number,
    context?: VoiceLoopTurnContext
  ): Promise<void> => {
    setState("thinking");
    fillers.schedule("thinking", speakFiller);
    // A new turn never appends to a line the last one left open: whatever the
    // previous turn streamed is settled before this turn's first delta arrives.
    settleReply();
    resetReply();

    const flusher = createSpeechFlusher();
    /** Whether this turn has already reported a failure. */
    let failed = false;

    /**
     * Ends a failed turn exactly once. `send` may call `onError` and reject, so
     * the flag covers both paths; the turn is retired before the mode returns
     * to listening, so a late delta cannot speak while the loop listens.
     */
    const failTurn = (error: unknown): void => {
      if (current !== turn || failed) return;
      failed = true;
      fillers.cancel();
      // A failed reply is not a line: what streamed before the failure is
      // dropped, and the mode's error state is the only account of it.
      deps.onReplyFailed?.();
      replySettled = true;
      resetReply();
      fillersPlaying.clear();
      try {
        deps.speech.stop();
      } catch {
        // Nothing is playing.
      }
      // Retire the turn before reporting: nothing else from it may act.
      nextTurn();
      try {
        deps.onError?.(error);
      } catch {
        // The report is the caller's; a throw from it must not break the loop.
      }
      // Return to an ordinary listening session; a talk-over capture left
      // open for the failed reply is handed back first.
      void handoffToListening();
    };

    /** A handler may only act while its turn is the live, unfinished turn. */
    const live = (): boolean => current === turn && (state === "thinking" || state === "speaking");

    const handlers: VoiceLoopHandlers = {
      onDelta(delta) {
        if (!live()) return;
        // A delta after the stream reported itself done belongs to no turn: its
        // line is already settled, and reopening it would split one reply in two.
        if (replyDone) return;
        // The first token cancels a filler that has not spoken yet, but a
        // filler already playing keeps covering the wait for the reply's first
        // audio frame: cutting it here would leave dead air while the cloud
        // voice synthesises.
        deps.onReplyDelta?.(delta);
        // The reply line is open from this turn's first token until one of the
        // exits settles it.
        replySettled = false;
        fillers.cancel();
        queueSegments(flusher.push(delta), current);
      },
      onDone() {
        if (!live()) return;
        settleReply();
        fillers.cancel();
        // The reply may end without a final full stop; the tail is still said.
        queueSegments(flusher.flush(), current);
        replyDone = true;
        // A streaming reply is closed only once its text is complete: this is
        // the call that sees `replyDone` and awaits the job's end.
        void pump(current);
        finishIfIdle(current);
      },
      onError(error) {
        failTurn(error);
      }
    };

    try {
      await deps.send(text, handlers, context);
    } catch (error) {
      failTurn(error);
    }
  };

  const start = async (): Promise<void> => {
    if (state !== "off") return;
    clearReopen();
    checkInDone = false;
    talkOverCapture = false;
    talkOverRefused = false;
    const current = nextTurn();
    detach ??= deps.dictation.subscribe(onTranscript);
    detachTurnError ??= deps.dictation.subscribeTurnError?.(onTurnError) ?? null;
    setState("listening");
    // A listener may have stopped the loop from inside the notification; the
    // microphone must not open behind its back.
    if (!stillListening() || current !== turn) return;
    try {
      await deps.dictation.start();
    } catch (error) {
      if (current !== turn) return;
      detach?.();
      detach = null;
      detachTurnError?.();
      detachTurnError = null;
      setState("off");
      // A shell can refuse with a sentence the reader can act on — a call whose
      // notification would not be shown cannot offer Mute or Hang up in the
      // background. That is not a silent no-op: it goes out through the loop's
      // one error channel, so the surface says why the mode is off instead of
      // appearing inert. A refusal without its own sentence stays the start
      // path's to describe, as it was.
      if (error instanceof VoiceTurnRefused) {
        try {
          deps.onError?.(error);
        } catch {
          // The report is the caller's; a throw from it must not break the loop.
        }
      }
      return;
    }
    // The voice is warmed once the microphone is open, not before it.
    //
    // Warming first read a fresh set of weights into memory while the
    // recogniser was loading its own and while the first decode ran: on the
    // phone the first decode of a call then took several seconds instead of
    // under one, and the first reply's audio started late. The order here is
    // the fix. It still lands while the reader is talking, which is when
    // nobody is waiting on an answer.
    try {
      deps.speech.prewarm?.();
    } catch {
      // A warm-up that fails changes nothing: the reply reports its own failure.
    }
  };

  const stop = async (): Promise<void> => {
    if (state === "off") return;
    clearReopen();
    clearCheckIn();
    // Stopping mid-reply is a cut like any other: remember where audio stopped
    // for the active conversation before the reply is torn down.
    recordCutCheckpoint();
    nextTurn();
    // A mode that ends mid-reply keeps the words already spoken: the sheet is a
    // reading surface, and a settled line survives the mode.
    settleReply();
    fillers.cancel();
    resetReply();
    fillersPlaying.clear();
    fillerRun += 1;
    // A new run starts with its microphone on: mute belongs to the run that
    // set it, not to the mode.
    muted = false;
    talkOverCapture = false;
    talkOverRefused = false;
    detach?.();
    detach = null;
    detachTurnError?.();
    detachTurnError = null;
    try {
      deps.speech.stop();
    } catch {
      // A speaker that refuses to stop is already silent.
    }
    // The session is cancelled before `off` is announced. The surface releases
    // its claim on `off`, and a claim released first would leave the loop
    // cancelling a session it no longer owns.
    let closing: Promise<void>;
    try {
      closing = Promise.resolve(deps.dictation.cancel());
    } catch {
      // A shell that refuses to cancel owns a closed microphone too.
      closing = Promise.resolve();
    }
    setState("off");
    await closing.catch(() => {
      // The microphone is already closed; the stop still ends the mode.
    });
  };

  /**
   * Manual barge-in. Speech stops at once; the sentences already heard stay
   * heard and nothing queued is played. The microphone belongs to the mode and
   * was never closed for the reply, so listening resumes where it is.
   */
  const interrupt = async (): Promise<void> => {
    // While the words are still settling there is no reply to speak over; the
    // turn is already being ended.
    if (state === "off" || state === "listening" || state === "transcribing") return;
    // A held control is a user action that starts the next turn.
    clearReopen();
    clearCheckIn();
    nextTurn();
    cutReply();
    void handoffToListening();
  };

  /**
   * The reader's privacy pause, recorded as a fact about this call. The capture
   * is paused — a shell that can keep one session pauses it, a phone recogniser
   * closes instead — and every later listen stays silent until {@link unmute}.
   * It does not end the mode: the conversation, the orb and the composer stay.
   */
  const mute = async (): Promise<void> => {
    if (state === "off" || muted) return;
    muted = true;
    // A paced reopen cannot contradict the pause.
    clearReopen();
    clearCheckIn();
    if (deps.dictation.pause !== undefined) {
      try {
        await deps.dictation.pause();
      } catch {
        // A pause the shell cannot honour is a capture it has already closed;
        // the mode's mute still holds.
      }
      talkOverCapture = false;
      return;
    }
    await closeCapture();
    talkOverCapture = false;
  };

  /**
   * Clears the pause. A shell whose session can stay open resumes the same one;
   * a shell whose recogniser closed opens one session again. Nothing is
   * announced before the engine reports the capture, and a shell that refuses
   * the open while the mode is listening ends the mode instead of leaving a
   * `Listening` over silence.
   */
  const unmute = async (): Promise<void> => {
    if (state === "off" || !muted) return;
    muted = false;
    clearReopen();
    checkInDone = false;
    if (state === "listening") armCheckIn();
    if (hasCapture()) return;
    if (deps.dictation.resume !== undefined) {
      try {
        await deps.dictation.resume();
      } catch {
        // The reopen's failure is the engine's to report; the capture check
        // below is still the truth about the microphone.
      }
      if (isOff()) return;
      if (hasCapture()) return;
      // A session that could not reopen is not a mode that is listening.
      detach?.();
      detach = null;
      detachTurnError?.();
      detachTurnError = null;
      setState("off");
      throw new Error("voice: microphone did not open");
    }
    // A desktop reply is one-way or handed over, and either way the reply's
    // playback can own the capture: the next listen is where the mode takes the
    // microphone back. A platform engine has no such path, so its recogniser is
    // still available and reopens at once.
    if (state === "speaking" && deps.speech.interruptible?.() === true) {
      // A per-turn recogniser reopens its talk-over capture while the reply
      // still plays; the desktop's live capture is already reopened by its
      // pause/resume and needs nothing here.
      if (endsOnFinal()) armTalkOverCapture(turn);
      return;
    }
    const opened = await openCapture();
    if (isOff()) {
      // A stop retired this open while the shell was answering; close it now
      // rather than leave a microphone with no mode around it.
      if (opened) await closeCapture();
      return;
    }
    if (!opened && state === "listening") {
      // A mode that cannot hear is not a mode that is listening.
      detach?.();
      detach = null;
      detachTurnError?.();
      detachTurnError = null;
      setState("off");
      throw new Error("voice: microphone did not open");
    }
  };


  /**
   * Ends the mode when a reply produced no audible audio: the job closed, the
   * words are on the sheet, and nothing reached the device. The microphone is
   * closed before the report: the surface must never show the sentence over a
   * live capture, and a reader who cannot hear the answer must not be left on
   * a screen that says it spoke.
   */
  const failSilent = (): void => {
    if (state === "off") return;
    clearReopen();
    void stop();
    try {
      deps.onError?.(new VoiceLoopSilentReply());
    } catch {
      // The report is the caller's; a throw from it must not break the loop.
    }
  };

  /**
   * Ends the mode when the reply lost its audio output device. Same contract
   * as {@link failSilent}: close the microphone first, then report the
   * device-loss error so the surface says the output changed or disconnected.
   */
  const failDeviceLost = (): void => {
    if (state === "off") return;
    clearReopen();
    void stop();
    try {
      deps.onError?.(new VoiceLoopDeviceLost());
    } catch {
      // The report is the caller's; a throw from it must not break the loop.
    }
  };

  /**
   * One turn could not be transcribed. The capture is still the mode's; the
   * turn is retired, the reason reported, and the loop returns to listening
   * without closing the mode. If the engine lost the capture without a fatal
   * error, `listen()` opens it again.
   */
  const onTurnError = (code: string): void => {
    if (state === "off") return;
    clearReopen();
    clearCheckIn();
    nextTurn();
    fillers.cancel();
    silenceFiller();
    if (state === "thinking" || state === "speaking") {
      deps.onReplyFailed?.();
      settleReply();
      resetReply();
      fillersPlaying.clear();
      fillerRun += 1;
      try {
        deps.speech.stop();
      } catch {
        // Nothing is playing.
      }
    }
    try {
      deps.onError?.(new VoiceLoopTranscriptionFailed(code));
    } catch {
      // The report is the caller's; a throw from it must not break the loop.
    }
    void handoffToListening();
  };

  const onTranscript = (event: TranscriptEvent): void => {
    if (state === "off") return;
    const words = wordsIn(event);
    if (words.trim() !== "") {
      // A real word ends the wait, including a filler already playing.
      fillers.cancel();
      silenceFiller();
        clearReopen();
      checkInDone = false;
      clearCheckIn();
      if (state === "listening") armCheckIn();
    }
    if (event.phase !== "final") {
      // Partial words are the live line. They are forwarded here, before any
      // turn work, so the sheet moves with the microphone.
      deps.onHeard?.(event);
      return;
    }
    // A final is one spoken sentence that is complete, not the end of the
    // session: the capture the mode opened is still listening behind it.
    // The sentence already in hand is leaving: a second final is the same turn,
    // not a second message.
    if (state === "transcribing") return;
    if (spokenText(words).trim() === "") {
      // Silence, a no-match, or a recogniser error is not a message. On a shell
      // whose recogniser ends its own session at every final, though, the mode
      // no longer holds a capture, and `listening` over nothing is the one state
      // it must never report. The engine records that end after it hands the
      // event to its listeners, so the reopen is paced: asking now would read
      // the capture that is about to close, and a recogniser that ends every
      // session at once would then restart in a hot loop. A shell that kept its
      // session open (a desktop window) finds the capture still there, so it
      // neither reopens nor counts silence: silence on a live
      // capture is an ordinary turn of the mode's own call.
      if (state !== "listening") {
        // A recogniser opened to hear a talk-over can settle on silence while
        // the reply is still playing. The reply has not ended and the reader
        // may still speak over it, so reopen the talk-over capture, paced like
        // the listening reopen but without counting silence against the mode.
        if (state === "speaking" && endsOnFinal() && canSpeakInterruptible()) {
          const current = turn;
          clearReopen();
          reopen = deps.setTimer(WORDLESS_REOPEN_DELAY_MS, () => {
            reopen = null;
            if (state !== "speaking" || current !== turn) return;
            armTalkOverCapture(current);
          });
        }
        return;
      }
      if (!endsOnFinal()) return;
      const current = turn;
      clearReopen();
      reopen = deps.setTimer(WORDLESS_REOPEN_DELAY_MS, () => {
        reopen = null;
        if (state === "off" || current !== turn) return;
        void listen();
      });
      return;
    }

    const current = nextTurn();
    if (state !== "listening") {
      // The mode is a call: words that settle while a reply is playing are the
      // next turn. The speaker is cut now and what was heard stays heard. The
      // cut settles the reply's line first, so the sheet reads: the reply, then
      // the words that interrupted it.
      cutReply();
    }
    const said = spokenText(words).trim();
    if (said !== "" && isContinuationRequest(said)) {
      const checkpoint = checkpoints.get(conversation());
      if (
        checkpoint !== null &&
        !checkpoint.streaming &&
        checkpoint.remainder !== null &&
        checkpoint.remainder.trim() !== "" &&
        checkpoint.remainderSegments !== undefined &&
        checkpoint.remainderSegments.length > 0
      ) {
        // Bare "continue" with a known remainder: speak the unsaid text from
        // the cut point, without a model turn, a user bubble, or a duplicate
        // assistant message.
        checkpoints.clear(conversation());
        resumeContinuation(current, checkpoint);
        return;
      }
    }
    deps.onHeard?.(event);
    void sendAfterTranscript(current, words);
  };

  return {
    start,
    stop,
    state: () => state,
    subscribe,
    interrupt,
    mute,
    unmute
  };
}
