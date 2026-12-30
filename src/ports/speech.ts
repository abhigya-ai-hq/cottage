/** Speaking a reply, on this device. Never contacts a service. */
export type SpeechAvailability = "available" | "unsupported" | "failed";

/**
 * One named voice the shell can speak with. `index` is what
 * {@link SpeechOutput.speak} takes; the name is for the picker.
 */
export interface SpeechVoice {
  readonly index: number;
  readonly name: string;
}

export interface SpeechAvailabilityAnswer {
  readonly available: boolean;
  readonly reason: string | null;
  /**
   * The bundled voices this shell ships, in index order. Absent when the shell
   * reports no list — the phones speak with whatever the platform installed.
   */
  readonly voices?: readonly SpeechVoice[];
  /** The index a reply uses when no speaker is chosen. */
  readonly defaultSpeaker?: number;
  /**
   * Whether the shell can currently offer the interruptible path: it has a
   * playback render reference to cancel against. Absent on shells that do not
   * report the capability; those keep the old rule based on whether
   * {@link SpeechOutput.speakInterruptible} exists.
   */
  readonly interruptible?: boolean;
}

export interface SpeechSpeakOptions {
  /** Which bundled voice, by index. Omitted keeps the shell's default. */
  readonly speaker?: number;
  /**
   * Which voice speaks this reply. Omitted or `bundled` is the voice on the
   * device; `cloud` is the sealed service, with the bundled voice behind it for
   * a sentence the service cannot speak. The shell resolves it once per reply,
   * so a reply never changes voice between sentences.
   */
  readonly engine?: "bundled" | "cloud";
  /**
   * The proxy the cloud voice is sent through, as the chat surface named it.
   * Omitted lets the shell use the one it was built with.
   */
  readonly proxyUrl?: string;
}

/**
 * One reply opened once and fed as it streams.
 *
 * A reply is one speech job, not one job per sentence: the first sentence is
 * already synthesised when the second arrives, so the listener never waits for
 * a cold start at a sentence boundary. Only a shell that keeps the audio job
 * open between segments can offer this; a platform voice engine that speaks a
 * batch per call does not implement {@link SpeechOutput.openReply} at all.
 */
export interface SpeechReplyStream {
  /**
   * Queues complete segments, in reply order. Pushes are serialised on the
   * wire, so a fast stream cannot overtake a slow one. A push after the reply
   * was stopped or closed is dropped: it belongs to a job no longer playing.
   */
  push(segments: readonly string[]): void;
  /**
   * No more segments. Resolves when the last queued word has played, or when
   * the reply was stopped. `true` only when the user talked over it, which
   * requires {@link SpeechOutput.openInterruptibleReply}.
   */
  close(): Promise<boolean>;
  /** Stops this reply now. Idempotent; a later `close` settles at once. */
  stop(): void;
  /**
   * Whether any of this reply reached the device: the shell announced that a
   * queued segment started playing, not merely that the job opened. A shell
   * that cannot tell the difference omits it, and the caller then takes the
   * reply on its close.
   *
   * This is evidence only. Whether a reply that produced none is a reported
   * failure is {@link SpeechOutput.reportSilentReply}'s decision. Desktop
   * streams offer this and do not set that flag, so their surface keeps the
   * outcome it has always had; a shell that cannot see the state omits this and
   * the caller takes the reply on its close.
   */
  heard?(): boolean;
  /**
   * Subscribes to the 0-based segment index, across this whole reply's feed,
   * that the device has just started playing. Present only where the shell
   * reports playback state with a segment index (`speech://state`); absent on
   * shells that cannot report it, and the caller then uses its stated coarser
   * approximation instead of pretending segment precision.
   */
  subscribeSegment?(listener: (segment: number) => void): () => void;
}

export interface SpeechOutput {
  /** Whether this build can speak, and why not when it cannot. */
  availability(): Promise<SpeechAvailabilityAnswer>;
  /**
   * Subscribes to the shell's report that audio has actually started for the
   * current reply: the device consumed its first frame. Optional, and present
   * only where the shell reports playback state (the bundled and sealed-service
   * engines via `speech://state`). The listener fires once per reply and never
   * after a stop. A shell that cannot report playback omits this, and the
   * caller keeps its previous behaviour of assuming playback at queue time.
   */
  subscribeStarted?(listener: () => void): () => void;
  /**
   * Subscribes to the 0-based segment index the device has started playing in
   * the current batch reply. Present only where the shell reports playback
   * state with a segment index (`speech://state`); absent on platform voice
   * engines and shells that cannot report it.
   */
  subscribeSegment?(listener: (segment: number) => void): () => void;
  /** Speak these segments in order, resolving when the last one ends. */
  speak(segments: readonly string[], options?: SpeechSpeakOptions): Promise<void>;
  /**
   * Open one speech job for a reply fed as its text arrives. `first` is the
   * complete segment(s) already in hand; the open queues them, so the caller
   * does not push them again.
   *
   * Optional, and offered only by the bundled engine: the desktop and Android
   * adapters keep one synthesis job open across a whole reply. A platform
   * transport that speaks one batch per call omits it, and the caller falls
   * back to {@link speak} per settled segment, which is what that shell has
   * always done. A transport must not emulate this by opening and closing a
   * batch per push: that is the per-sentence cold start this exists to remove.
   */
  openReply?(first: readonly string[], options?: SpeechSpeakOptions): Promise<SpeechReplyStream>;
  /**
   * Open one streaming reply with the microphone open, cancelling the app's own
   * playback out of what it hears against a device render reference. `close`
   * resolves `true` when the user talked over it.
   *
   * Desktop and Android's cloud voice implement it when they report a render
   * reference. On desktop the Rust gate reports the barge-in; on Android the
   * plugin requires Android 13+ and a verified enabled platform AEC, forwards
   * gate-approved live speech plus a 300 ms AEC-cleaned raw pre-roll, and cuts
   * the reply on sustained speech. Missing AEC refuses talk-over and the loop
   * stays one-way. A shell without a render reference omits it.
   */
  openInterruptibleReply?(
    first: readonly string[],
    options?: SpeechSpeakOptions
  ): Promise<SpeechReplyStream>;
  /**
   * Say one canned filler phrase.
   *
   * A filler is not a reply: it is spoken while the reader waits, and it must
   * never decide which engine the reply uses. A transport that chooses an
   * engine per reply implements this so the filler can take its own path; a
   * transport that has one voice omits it and the caller falls back to
   * {@link speak}. `options` carries the same chosen speaker as a reply, so a
   * canned phrase is said in the voice the reader picked.
   */
  speakFiller?(segments: readonly string[], options?: SpeechSpeakOptions): Promise<void>;
  /**
   * Silence a filler that is still playing, without ending the mode or the
   * reply's own transport choice. Paired with {@link speakFiller}; a transport
   * that has no separate filler path omits it.
   */
  stopFiller?(): void;
  /**
   * Loads the voice engine before a reply needs it, so the first sentence of a
   * mode is not the one that pays for the cold load. Fire and forget: a warm-up
   * that fails is not a reason to refuse to speak, and the reply that follows
   * reports its own failure. A platform engine has nothing to load and omits it.
   */
  prewarm?(): void;
  /**
   * Whether a reply this shell closed without a single segment reaching the
   * device is a failure the caller must report, instead of settling the turn as
   * if it had been heard. Read together with {@link SpeechReplyStream.heard}.
   *
   * Offered only where an unheard reply is a bug the caller has to speak to:
   * the phone call's bundle, whose playback monitor announces the first frame
   * and where a reply nobody heard used to leave the mode drawing `Listening`.
   * A shell that cannot tell a silent reply from a played one omits it, and its
   * replies settle on `close` exactly as before. Desktop streams also expose
   * `heard()`, but the desktop surface reports its own failures and has never
   * ended a mode on a reply it could not play, so they do not set this.
   */
  reportSilentReply?: boolean;
  /**
   * Speak these segments with the microphone open, cancelling the app's own
   * playback out of what it hears against a device render reference.
   *
   * Resolves `true` when the user talked over the reply. Only a shell that has
   * a render reference implements it: a platform voice engine has none, so it
   * omits the method rather than pretending to hear an interruption it cannot
   * detect. Android's cloud voice has a real render reference when availability
   * reports interruptible; its plugin fails closed on the AEC, gates the
   * capture, cuts the reply through the shell, and reports that interruption.
   *
   * `options` carries the same chosen speaker as {@link speak}, so a reply that
   * resumes after a barge-in keeps the voice this mode chose rather than
   * falling back to the shell's default.
   */
  speakInterruptible?(segments: readonly string[], options?: SpeechSpeakOptions): Promise<boolean>;
  /**
   * Whether this shell can hear a talk-over right now.
   *
   * A port whose availability answer reports {@link SpeechAvailabilityAnswer.interruptible}
   * reports it here. Ports that do not implement this method fall back to
   * whether {@link speakInterruptible} exists, so the old shells keep their
   * behaviour.
   */
  interruptible?(): boolean;
  /** Stop now. Idempotent and safe when idle. */
  stop(): void;
  isSpeaking(): boolean;
}
