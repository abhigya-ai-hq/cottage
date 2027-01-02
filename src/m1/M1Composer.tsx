import { useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { ArrowUp, AudioLines, Globe, Mic, MicOff, Paperclip, Square, X } from "lucide-react";
import { cn } from "@/utils/utils";
import { TrustNote } from "./TrustNote";
import type { TrustSurface } from "./trustStatus";
import {
  M1_DOCUMENT_FAILURE_MESSAGE,
  M1_DOCUMENT_LIMITS,
  M1_UNSUPPORTED_FILE_MESSAGE,
  attachmentAnnouncement,
  attachmentDisplayName,
  attachmentSizeLabel,
  capDocumentText,
  characterCountLabel,
  checkDocument,
  checkDocumentTextTotal,
  composeMessageText,
  createDocumentDraft,
  documentTypeForFile,
  documentTypeLabel,
  extractDocumentText,
  splitComposedMessage,
  type M1AttachmentFile,
  type M1DocumentDraft,
  type M1DocumentExtraction
} from "./attachments";
import {
  M1_ATTACHMENT_ACCEPT,
  M1_PHOTO_LIMITS,
  M1_UNSUPPORTED_PHOTO_MESSAGE,
  checkPhoto,
  checkPhotoTotal,
  isPhotoFile,
  normalizePhotoFile,
  photoAnnouncement,
  type M1PhotoDraft
} from "./photos";
import { localPhotoDataUrl } from "./photoStore";
import { MediaExpandBadge, MediaViewer } from "./chat/MediaViewer";
import {
  queueAnnouncement,
  queueCaption,
  type M1QueueControls,
  type M1QueuedMessage
} from "./queue";
import { M1_FALLBACK_MODELS, modelFor, type M1Model, type M1ModelListState } from "./models";
import { M1ModelPicker } from "./ModelPicker";
import type { BillingModelPolicyEntry } from "@/ports/billing";
import { VOICE_PLAN_HINT, type ModelTier } from "./plan/modelPolicy";
import { M1ThinkingPicker } from "./ThinkingPicker";
import { thinkingOptions, type M1ThinkingChoice } from "./thinking";
import { M1Button } from "./ui/M1Button";
import { M1IconButton } from "./ui/M1IconButton";
import { stopReadAloud } from "./voice";
import { M1DictationWave } from "./voice/M1DictationWave";
import { M1QuoteChip } from "./chat/M1QuoteChip";
import type { M1Quote } from "./chat/quote";
import {
  dictationAnnouncement,
  insertDictationText,
  spokenText,
  useDictation,
  type DictationEngine
} from "./dictation";

export type M1ComposerVariant = "start" | "thread";

/** Where focus goes after a row that had it unmounts. */
type PendingFocus =
  | { readonly kind: "queue"; readonly id: string }
  | { readonly kind: "attachment"; readonly id: string }
  | { readonly kind: "read"; readonly id: number }
  | { readonly kind: "field" };

/** Match the stylesheet's reduced-motion block before holding a chip for its exit. */
function composerPrefersReducedMotion(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false;
  return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

/**
 * The line under the shelf. A refusal names every limit a batch broke; the
 * reading line stops a send that would otherwise leave before the files it is
 * waiting on appear.
 */
type AttachmentError =
  | { readonly kind: "refused"; readonly messages: readonly string[] }
  | { readonly kind: "reading"; readonly names: readonly string[] };

/**
 * One document the extractor has not answered yet. The id identifies the batch
 * it belongs to, so two reads of the same file name finish independently.
 */
interface M1DocumentRead {
  readonly id: number;
  readonly name: string;
  readonly label: string;
}

/**
 * Every file a drop or paste carries, in order. The type check is deliberately
 * not applied here: {@link checkDocument} is what refuses an unsupported file
 * with the line the user reads, and filtering at this layer would drop a file
 * before it could be reported. The `transferHasFiles` guard on the handlers is
 * what scopes a drop or paste to an event that carries files at all.
 */
function attachmentFiles(data: DataTransfer | null): File[] {
  if (data === null) return [];

  const files: File[] = [];
  for (const item of Array.from(data.items ?? [])) {
    if (item.kind !== "file") continue;
    const file = item.getAsFile?.() ?? null;
    if (file !== null) files.push(file);
  }
  if (files.length > 0) return files;

  return Array.from(data.files ?? []);
}

function transferHasFiles(data: DataTransfer | null): boolean {
  if (data === null) return false;
  return Array.from(data.types ?? []).includes("Files");
}

/**
 * The second line of a document card: the format, and how much text survived
 * the cap. A truncated document says so here, because the chip is the only
 * place the reader can see that the file was longer than what was kept.
 *
 * A phone draws the compact form: the chip's text column is about 206px at 390
 * and 116px at 320, and `PDF · 100,000 of 136,000 characters` needs about
 * 250px. The compact counts keep the whole fact on one line at 390 and let it
 * take two at 320, split between the counts rather than inside one, and the
 * exact string stays as the title.
 */
function documentDetailLabel(document: M1DocumentDraft): string {
  const label = documentTypeLabel(document.type);
  if (document.extractedCharacters <= document.characters) {
    return `${label} · ${characterCountLabel(document.characters)} characters`;
  }
  return `${label} · ${characterCountLabel(document.characters)} of ${characterCountLabel(
    document.extractedCharacters
  )} characters`;
}

/**
 * The phone form, in two parts so the wrap happens where a reader expects it:
 * `PDF · 100k` and `of 136k chars` each stay one token when a 320px chip has
 * to break the line.
 */
function documentDetailParts(document: M1DocumentDraft): {
  readonly head: string;
  readonly tail: string | null;
} {
  const label = documentTypeLabel(document.type);
  const kept = `${label} · ${compactCharacterCount(document.characters)}`;
  if (document.extractedCharacters <= document.characters) {
    return { head: kept, tail: null };
  }
  return {
    head: kept,
    tail: `of ${compactCharacterCount(document.extractedCharacters)} chars`
  };
}

/**
 * `100,000` → `100k`, for the phone chip. Below a thousand the count is exact.
 * The thousands round down: the chip is the only place a reader learns that the
 * text was capped, so a count must never claim more was kept than was.
 */
function compactCharacterCount(characters: number): string {
  if (!Number.isFinite(characters) || characters <= 0) return "0";
  if (characters < 1000) return String(Math.round(characters));
  return `${Math.floor(characters / 1000)}k`;
}

/** The phone detail line: two unbreakable parts, so only the space breaks. */
function PhoneDocumentDetail({ document }: { document: M1DocumentDraft }) {
  const { head, tail } = documentDetailParts(document);
  return (
    <>
      <span className="whitespace-nowrap">{head}</span>
      {tail === null ? null : (
        <>
          {" "}
          <span className="whitespace-nowrap">{tail}</span>
        </>
      )}
    </>
  );
}

/**
 * The line under the shelf for each kind of refusal. A refusal states every
 * distinct limit the batch broke, in the order it was checked; the reading line
 * names the files, because the wait is not a failure.
 */
function attachmentErrorCopy(error: AttachmentError): string {
  if (error.kind === "refused") return error.messages.join(" ");
  return error.names.length === 1
    ? `Wait for Cottage to finish reading ${error.names[0]} before sending.`
    : `Wait for Cottage to finish reading ${error.names.length} files before sending.`;
}

/**
 * The progress line: the files the extractor is reading. It stays until the
 * last one lands, and the names are the same capped names the chips carry.
 */
/**
 * The title a queued row carries. A queued message can now include a
 * document's text, which is far longer than a tooltip; the row itself is
 * truncated either way, so the title names the start and stops.
 */
function queuedRowTitle(text: string): string {
  return text.length <= 200 ? text : `${text.slice(0, 200)}…`;
}

/**
 * What a queued row shows. The visible line is the typed prompt, with the
 * document count carried by its own mark; a 100,000-character document must not
 * become a 100,000-character DOM text node behind a one-line row. The full
 * composed text stays in the title, where it is capped.
 */
function queuedPreview(text: string): string {
  const { prompt } = splitComposedMessage(text);
  return prompt.replace(/\s+/g, " ").trim() || "Document text";
}

/**
 * The composer is one object in every state: a paper surface with a single
 * hairline, a message field, and the send/stop control. `start` is a compact
 * pill with the trust fact and model choice on a quiet line beneath it;
 * `thread` is the 112px sticky sheet under a transcript.
 *
 * A message typed while a reply streams is queued above the sheet instead of
 * being dropped. The queue is a numbered list, not a second transcript: it is
 * left-aligned, 13px, muted, and every row carries its own remove control. The
 * caption under the list says when the text will actually leave, so nothing
 * queued can be mistaken for something sent.
 *
 * Files are staged the same way: a shelf above the sheet, never a bubble. It is
 * a draft, not a message, and it says so. A document is read to text the moment
 * it is dropped, on this device — the shelf keeps the text, not the file — and
 * the text is appended to the message behind a marker and the file's name when
 * the reader sends it. A photo is resized and compressed in the page, kept in
 * memory while staged, and sent to a vision-capable model; when the message is
 * sent, its normalized photos are stored in synced rows so linked
 * devices can show and use them.
 */
export function M1Composer({
  value,
  onChange,
  onSubmit,
  onStop,
  inFlight,
  canSend,
  verifying,
  blocked = false,
  blockedReason = null,
  trustSurface,
  trustOpen,
  onToggleTrust,
  onRetryTrust,
  onAcceptTrust,
  onOpenTrustDetails,
  now,
  focusRequest = 0,
  variant = "thread",
  queue,
  initialAttachments,
  conversationId,
  extractDocument,
  model = M1_FALLBACK_MODELS[0]!.id,
  models = M1_FALLBACK_MODELS,
  modelsState = "ready",
  onSelectModel,
  onRequestModels,
  onOpenPlans,
  proModelHint = null,
  maxModelHint,
  modelPolicy,
  modelTier,
  policyNotice = null,
  defaultModelPickerOpen = false,
  thinking = "default",
  onSelectThinking,
  defaultThinkingPickerOpen = false,
  projectControl,
  webSearchEnabled = false,
  onToggleWebSearch,
  verifyingReason,
  dictationFixture,
  dictationPreview,
  dictationEngine,
  voiceChat = false,
  voiceActive = false,
  voiceMuted = false,
  voiceLocked = false,
  voiceLockedHint = VOICE_PLAN_HINT,
  onToggleVoice,
  onToggleVoiceMute,
  onVoiceTyping,
  agentMode = false,
  agentAvailable = false,
  photoInput,
  processPhoto,
  initialPhotos,
  quote = null,
  onClearQuote
}: {
  value: string;
  onChange: (value: string) => void;
  /**
   * Hands the finished message off, with every staged document's text already
   * inside it. `accepted` is called by the shell as soon as the message is
   * stored or queued — before any reply streams — and is what clears the
   * documents captured at hand-off. A literal `false` says the message was not
   * stored or sent, so the shelf stays where it is. A fixture that returns
   * anything else is read as a successful hand-off.
   */
  onSubmit: (
    message: string,
    accepted: () => void,
    photos?: readonly M1PhotoDraft[]
  ) => unknown | Promise<unknown>;
  onStop: () => void;
  inFlight: boolean;
  canSend: boolean;
  verifying: boolean;
  /**
   * The selected run target cannot take a turn right now: an offline or
   * unavailable device, or a remote device with no project. The composer greys
   * out and stops taking input while the tray pickers stay live.
   */
  blocked?: boolean;
  /** Why the composer is blocked, for titles and the field's description. */
  blockedReason?: string | null;
  trustSurface: TrustSurface;
  trustOpen: boolean;
  onToggleTrust: () => void;
  onRetryTrust: () => void;
  onAcceptTrust: () => void;
  onOpenTrustDetails: () => void;
  now: Date;
  /** Increment to move focus into the field after a starter fills it. */
  focusRequest?: number;
  variant?: M1ComposerVariant;
  /** Absent when the surface has no queue (a fixture or a preview). */
  queue?: M1QueueControls;
  /**
   * Documents the shelf starts with. A fixture and preview seam, like `queue`:
   * the live composer starts empty.
   */
  initialAttachments?: readonly M1DocumentDraft[];
  /**
   * The conversation the draft belongs to. A staged file is never carried into
   * another conversation, so a change here drops the shelf. Absent on surfaces
   * with no conversation, such as a fixture or a preview.
   */
  conversationId?: string;
  /**
   * Test and story seam: replace the document extractor. The live composer uses
   * `extractDocumentText`, which reads the file on this device. A fixture can
   * stand in for a read that is slow, fails, or returns more text than a real
   * file would.
   */
  extractDocument?: (file: File) => Promise<M1DocumentExtraction>;
  /**
   * The model this conversation uses, or the one a new conversation will use.
   * Absent on a fixture, which shows the build's reviewed default.
   */
  model?: string;
  /** The catalog the model control offers; absent on a fixture. */
  models?: readonly M1Model[];
  modelsState?: M1ModelListState;
  /** Saves the choice and rejects when it could not be saved. */
  onSelectModel?: (modelId: string) => Promise<void>;
  /** Asks the shell to fetch the catalog when the list opens. */
  onRequestModels?: (force?: boolean) => void;
  /** Opens the Plan page from the model list. */
  onOpenPlans?: (trigger?: HTMLButtonElement | null) => void;
  /** Quiet inline note for Pro-only models in the model list. */
  proModelHint?: string | null;
  /** Quiet inline note for Max-only models in the model list. */
  maxModelHint?: string | null;
  /** Server-owned model policy for picker gating; absent keeps the legacy list. */
  modelPolicy?: readonly BillingModelPolicyEntry[] | null;
  /** Effective account tier used with `modelPolicy`. */
  modelTier?: ModelTier;
  /** Non-blocking model-policy notice while the plan loads. */
  policyNotice?: string | null;
  /** Fixture seam: open the model list on first render. */
  defaultModelPickerOpen?: boolean;
  /** The thinking level this conversation will send with its next turn. */
  thinking?: M1ThinkingChoice;
  /** Saves the thinking level for this browser profile. */
  onSelectThinking?: (choice: M1ThinkingChoice) => void;
  /** Fixture seam: open the thinking list on first render. */
  defaultThinkingPickerOpen?: boolean;
  /** Optional project control for the toolbar's choices row. */
  projectControl?: ReactNode;
  /** Whether web search is on for this device. */
  webSearchEnabled?: boolean;
  /** Persists the web search switch. Absent hides the globe toggle. */
  onToggleWebSearch?: (enabled: boolean) => Promise<void>;
  /** Why the composer is paused, for the model picker's title. */
  verifyingReason?: string;
  /**
   * Fixture seam: draws the dictation control in a given state without a shell.
   * Storybook is a browser, and a browser has no dictation, so this is the only
   * way to review the idle state, the recording state, and the unavailable state in
   * the reference set. The control is inert when set.
   */
  dictationFixture?: "available" | "recording" | "transcribing" | "unavailable";
  /**
   * Fixture seam: the words and levels the card draws without a shell. The
   * recording state is the only way to review the transcript and wave in
   * Storybook, where there is no microphone.
   */
  dictationPreview?: {
    committed?: string;
    tentative?: string;
    levels?: readonly number[];
  };
  /**
   * Test seam: the engine to drive. The live composer uses the app's one engine,
   * which is the only thing that knows whether this build has a shell; a test
   * passes its own so it can answer with a transcript it holds.
   */
  dictationEngine?: DictationEngine;
  /**
   * Whether this build ships voice mode. False draws no control at all, which
   * is how a realm the contract calls `absent` stays unreachable rather than
   * merely hidden: there is nothing to press and nothing to start.
   */
  voiceChat?: boolean;
  /** Whether voice mode is on right now; carries the control's pressed state. */
  voiceActive?: boolean;
  /** Whether voice mode is on with its microphone off. */
  voiceMuted?: boolean;
  /** Whether the plan/loading state locks voice mode; the control stays visible but inert. */
  voiceLocked?: boolean;
  /** Pro plan hint shown on the locked voice control. */
  voiceLockedHint?: string | null;
  /** Starts voice mode, or ends it when it is on. */
  onToggleVoice?: () => void;
  /** Turns voice mode's microphone off, or back on. An absent control draws none. */
  onToggleVoiceMute?: () => void;
  /**
   * The reader used the field. While voice mode is on this is leaving it: the
   * draft they typed stays exactly where they typed it.
   */
  onVoiceTyping?: () => void;
  /**
   * This build sends its prompts to the native agent instead of the chat
   * stream. The agent is the chat on every native shell, so there is no
   * control for it in the toolbar.
   */
  agentMode?: boolean;
  /**
   * True where the native agent runs. The phone row uses it to move the
   * thinking level into the model list below 400px, where the actions leave no
   * room for a second trigger.
   */
  agentAvailable?: boolean;
  /**
   * Whether the selected model can read photos. The composer still lets a
   * photo stage so the reader can switch models without losing it, and says
   * why sending waits.
   */
  photoInput?: {
    readonly supported: boolean;
    readonly modelName: string;
    readonly reason?: string;
  };
  /** Test and story seam: replace the browser photo normalizer. */
  processPhoto?: (file: File) => Promise<M1PhotoDraft>;
  /** Fixture seam for a shelf that starts with photos. */
  initialPhotos?: readonly M1PhotoDraft[];
  /**
   * The message this draft answers, quoted above the field. It is serialized
   * into the outgoing text by the shell, so the field keeps showing only what
   * the reader typed. Null draws no chip.
   */
  quote?: M1Quote | null;
  /** Drops the quote, leaving the typed text alone. */
  onClearQuote?: () => void;
}) {
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  /**
   * Where the caret belongs after a transcript is inserted. The field is
   * controlled, so the value round-trips through the parent before the caret
   * can be placed; this carries the position across that render.
   */
  const pendingCaretRef = useRef<number | null>(null);
  /**
   * Where the current streaming dictation sits in the draft, and the text it has
   * already put there. A final transcript replaces this span, so the words the
   * reader watched arrive do not appear a second time.
   */
  const streamSpanRef = useRef<{ start: number; length: number } | null>(null);
  const streamedTextRef = useRef("");
  /**
   * Whether the field had focus. A streaming commit updates the draft either
   * way, but only a focused field gets a caret request: pulling focus and the
   * caret into the dictated span every ~700 ms would drag a reader out of what
   * they were typing.
   */
  const fieldFocusedRef = useRef(false);
  /** The insert path reads the current handler even from a long-lived effect. */
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;
  /**
   * The draft and selection at the moment the microphone opened. A phone
   * session revises the whole utterance and puts nothing into the draft until
   * it settles, so this is where the settled text lands. A cancel uses the same
   * point to return the reader's caret.
   */
  const sessionBaseRef = useRef<{ value: string; start: number; end: number } | null>(null);
  /** The caret a closing card should restore after a cancel. */
  const returnFocusRef = useRef<number | null>(null);
  const [liveTranscript, setLiveTranscript] = useState({ committed: "", tentative: "" });
  const { engine: dictation, snapshot: dictationSnapshot } = useDictation(dictationEngine);
  const isStart = variant === "start";
  const blockedReasonId = useId();
  const paused = verifying || blocked;
  const queueItems: readonly M1QueuedMessage[] = queue?.items ?? [];
  const reasoning = modelFor(models, model).reasoning;
  /**
   * The phone row carries the model trigger plus five actions, and below 400px
   * that is not enough room for the model's name and a second trigger. There
   * the thinking level moves into the model list, which is the sheet the row
   * already opens; from 400px up the row has room and the trigger stays.
   */
  const thinkingFolded =
    agentAvailable && onSelectThinking !== undefined && thinkingOptions(reasoning).length > 1;
  const [webPending, setWebPending] = useState(false);
  const webPendingRef = useRef(false);
  const removeRefs = useRef(new Map<string, HTMLButtonElement | null>());
  const [attachments, setAttachments] = useState<M1DocumentDraft[]>(() => [
    ...(initialAttachments ?? [])
  ]);
  /**
   * The list is mirrored here because staging a document waits on the
   * extractor, and a check must run against what is staged *now*, not against
   * the render that started the batch. Every mutation writes both, so the ref is
   * never a stale second copy.
   */
  const attachmentsRef = useRef<M1DocumentDraft[]>(attachments);
  const [photos, setPhotos] = useState<M1PhotoDraft[]>(() => [...(initialPhotos ?? [])]);
  const [photoViewerIndex, setPhotoViewerIndex] = useState<number | null>(null);
  const photosRef = useRef<M1PhotoDraft[]>(photos);
  useEffect(() => {
    setPhotoViewerIndex((current) =>
      current !== null && current >= photos.length ? null : current
    );
  }, [photos.length]);
  const commitPhotos = (next: M1PhotoDraft[]) => {
    photosRef.current = next;
    setPhotos(next);
  };
  const removePhoto = (id: string) => {
    const current = photosRef.current;
    const index = current.findIndex((photo) => photo.id === id);
    const next = current[index + 1] ?? current[index - 1];
    pendingFocusRef.current =
      next === undefined ? { kind: "field" } : { kind: "attachment", id: next.id };
    commitPhotos(current.filter((photo) => photo.id !== id));
  };
  const attachRemoveRefs = useRef(new Map<string, HTMLButtonElement | null>());
  /** The cancel controls on reading chips, keyed by read id. */
  const readCancelRefs = useRef(new Map<number, HTMLButtonElement | null>());
  const [attachmentError, setAttachmentError] = useState<AttachmentError | null>(null);
  const [freshAttachmentIds, setFreshAttachmentIds] = useState<ReadonlySet<string>>(
    () => new Set()
  );
  const [removingAttachmentIds, setRemovingAttachmentIds] = useState<ReadonlySet<string>>(
    () => new Set()
  );
  const freshAttachmentTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const removalTimersRef = useRef(new Map<string, ReturnType<typeof setTimeout>>());
  useEffect(
    () => () => {
      if (freshAttachmentTimerRef.current !== null) {
        clearTimeout(freshAttachmentTimerRef.current);
        freshAttachmentTimerRef.current = null;
      }
      for (const timer of removalTimersRef.current.values()) clearTimeout(timer);
      removalTimersRef.current.clear();
    },
    []
  );
  /**
   * The documents the extractor is reading, in the order their batches asked. A
   * second pick can arrive while the first is still decoding, so this is a list
   * and not one name: the shelf cannot be sent until every one of them is a
   * chip, and `readsInFlight` is what the send gate counts.
   */
  const [reads, setReads] = useState<readonly M1DocumentRead[]>([]);
  /**
   * The same list, synchronously, for the checks inside a running batch: state
   * read after an `await` is the render that started it, not the shelf now.
   */
  const readsRef = useRef<readonly M1DocumentRead[]>([]);
  const readIdRef = useRef(0);
  /** Reads the user cancelled while the extractor was still working. */
  const cancelledReadIds = useRef(new Set<number>());
  /**
   * How many `stageFiles` calls have not finished. A batch that starts while
   * another is in flight joins its refusal line instead of replacing it.
   */
  const batchesInFlight = useRef(0);
  /** Every refusal currently on screen, so overlapping batches can merge theirs. */
  const refusalLines = useRef(new Set<string>());
  const readsInFlight = reads.length;
  /**
   * Bumped by a conversation switch and by unmount. A file read that finishes
   * afterwards must not write into a draft it no longer belongs to.
   */
  const epochRef = useRef(0);
  const readDocument = extractDocument ?? extractDocumentText;
  const [dragging, setDragging] = useState(false);
  /** Counts dragenter/dragleave pairs so a child does not clear the drop state. */
  const dragDepth = useRef(0);
  /**
   * Removing a row unmounts the control that had focus. Focus moves to the next
   * row's control, or back to the field when the list is now empty, so the
   * keyboard never lands on `body`.
   */
  const pendingFocusRef = useRef<PendingFocus | null>(null);
  /**
   * A message is being handed off. One hand-off owns the staged documents until
   * the shell accepts or refuses it, so a second Enter or click cannot compose
   * the same document twice or clear a shelf it does not own.
   */
  const submittingRef = useRef(false);
  const [submitting, setSubmitting] = useState(false);
  /** The current hand-off's id, so a late resolve cannot release a newer one. */
  const submitIdRef = useRef(0);
  /** The last hand-off was refused by the shell; the shelf is still here. */
  const [sendFailure, setSendFailure] = useState(false);

  useEffect(
    () => () => {
      // A read that lands after unmount has no draft to belong to.
      epochRef.current += 1;
      // The composer goes with the chat, so unmounting is a sign-out, a trust
      // loss, or a reload: none of them may leave a reply being read aloud or a
      // microphone open.
      stopReadAloud();
      dictation.cancelStreaming();
    },
    [dictation]
  );

  /**
   * A staged file belongs to the conversation it was staged in. The text draft
   * and the queue are reset by the chat shell on a switch, but the shelf is this
   * component's state, so it has to watch the id itself. The first render only
   * records the id: a seeded fixture is not a switch.
   */
  const previousConversationIdRef = useRef(conversationId);
  useEffect(() => {
    if (previousConversationIdRef.current === conversationId) return;
    previousConversationIdRef.current = conversationId;

    epochRef.current += 1;
    // Read-aloud belongs to the reply it started on, so it does not follow the
    // reader into another conversation; neither does a live microphone.
    stopReadAloud();
    dictation.cancelStreaming();
    pendingFocusRef.current = null;
    dragDepth.current = 0;
    setDragging(false);
    // A read that belonged to the old conversation cannot finish into the new
    // one; the counter starts empty and its late `endRead` matches no id.
    readsRef.current = [];
    setReads([]);
    refusalLines.current.clear();
    attachmentsRef.current = [];
    setAttachments([]);
    photosRef.current = [];
    setPhotos([]);
    setAttachmentError(null);
  }, [conversationId, dictation]);

  /**
   * A drag that ends outside this form — Esc, another window, a drop on the page
   * — never delivers the matching `dragleave` here, and Safari's `dragleave`
   * can arrive with an empty `types` list. These listeners reset the hint so it
   * cannot stick; the form handles the drags it does see.
   */
  useEffect(() => {
    if (typeof window === "undefined") return;
    const reset = () => {
      dragDepth.current = 0;
      setDragging(false);
    };
    window.addEventListener("dragend", reset, true);
    window.addEventListener("drop", reset, true);
    window.addEventListener("blur", reset);
    return () => {
      window.removeEventListener("dragend", reset, true);
      window.removeEventListener("drop", reset, true);
      window.removeEventListener("blur", reset);
    };
  }, []);

  useEffect(() => {
    const element = textareaRef.current;
    if (element === null) return;
    element.style.height = "auto";
    const height = typeof element.scrollHeight === "number" ? element.scrollHeight : 0;
    const maxHeight = isStart ? 200 : 160;
    element.style.height = `${Math.min(Math.max(height, 24), maxHeight)}px`;
  }, [value, isStart]);

  useEffect(() => {
    if (focusRequest <= 0) return;
    textareaRef.current?.focus();
  }, [focusRequest]);

  useLayoutEffect(() => {
    const pending = pendingFocusRef.current;
    if (pending === null) return;
    pendingFocusRef.current = null;
    if (pending.kind === "field") {
      textareaRef.current?.focus();
      return;
    }
    if (pending.kind === "read") {
      const next = readCancelRefs.current.get(pending.id);
      if (next) next.focus();
      else textareaRef.current?.focus();
      return;
    }
    const refs = pending.kind === "queue" ? removeRefs : attachRemoveRefs;
    const next = refs.current.get(pending.id);
    if (next) next.focus();
    else textareaRef.current?.focus();
  });

  useLayoutEffect(() => {
    const caret = pendingCaretRef.current;
    if (caret === null) return;
    const element = textareaRef.current;
    if (element === null) return;
    pendingCaretRef.current = null;
    element.focus();
    element.setSelectionRange(caret, caret);
  }, [value]);

  useEffect(() => {
    dictation.refresh();
  }, [dictation]);

  /**
   * The message this hand-off would send: the typed text, then one block per
   * staged document. Composing at the hand-off is what keeps the shelf and the
   * request in agreement — the chip shows the file, and the file's text is in
   * the string that leaves.
   */
  const outgoingMessage = () =>
    composeMessageText(
      value,
      attachments.filter((attachment) => !removingAttachmentIds.has(attachment.id))
    );

  /** The shelf is spent once its text is in the message that left. */
  const clearShelf = () => {
    attachmentsRef.current = [];
    setAttachments([]);
    photosRef.current = [];
    setPhotos([]);
  };

  const queueText = () => {
    // Photos cannot wait in the localStorage queue: their bytes belong to the
    // sent message's synced `messageAttachment` rows, which a queued item does not have.
    if (photosRef.current.length > 0) {
      setAttachmentError({
        kind: "refused",
        messages: ["Wait for this reply to finish before sending photos."]
      });
      return;
    }
    // A document still being read is not in the queued message, and clearing
    // the shelf here would leave a chip on an empty prompt. The queue waits for
    // the same last chip the send does.
    if (readsInFlight > 0) {
      setAttachmentError({ kind: "reading", names: reads.map((read) => read.name) });
      return;
    }
    const message = outgoingMessage();
    if (queue === undefined || message === "") return;
    queue.onQueue(message);
    // The queue stores synchronously, so this is acceptance: silence the
    // speaker only now, after the message is queued.
    stopReadAloud();
    clearShelf();
    setSendFailure(false);
  };

  const removeQueuedAt = (id: string) => {
    const index = queueItems.findIndex((item) => item.id === id);
    const next = queueItems[index + 1] ?? queueItems[index - 1];
    pendingFocusRef.current =
      next === undefined ? { kind: "field" } : { kind: "queue", id: next.id };
    queue?.onRemove(id);
  };

  /** The single writer for the shelf, so the ref and the state never disagree. */
  const commitAttachments = (next: M1DocumentDraft[]) => {
    attachmentsRef.current = next;
    setAttachments(next);
  };

  /** Holds the entrance class on just-staged chips, then lets every later render settle. */
  const markFreshAttachments = (ids: readonly string[]) => {
    setFreshAttachmentIds((current) => new Set([...current, ...ids]));
    if (freshAttachmentTimerRef.current !== null) clearTimeout(freshAttachmentTimerRef.current);
    freshAttachmentTimerRef.current = setTimeout(() => {
      freshAttachmentTimerRef.current = null;
      setFreshAttachmentIds(new Set());
    }, 260);
  };

  /** Marks one document as being read, and returns the handle that ends it. */
  const beginRead = (file: M1AttachmentFile): M1DocumentRead => {
    readIdRef.current += 1;
    const type = documentTypeForFile(file);
    const read: M1DocumentRead = {
      id: readIdRef.current,
      // The same name the chip will carry: a 200-character cap, not a path.
      name: attachmentDisplayName(file.name, "document"),
      label: type === null ? "IMG" : documentTypeLabel(type)
    };
    readsRef.current = [...readsRef.current, read];
    setReads(readsRef.current);
    return read;
  };

  const endRead = (id: number) => {
    readsRef.current = readsRef.current.filter((read) => read.id !== id);
    setReads(readsRef.current);
  };

  /** Drops a reading chip and makes its extractor result land nowhere. */
  const cancelRead = (id: number) => {
    const current = readsRef.current;
    const index = current.findIndex((read) => read.id === id);
    if (index === -1) return;
    const next = current[index + 1] ?? current[index - 1];
    pendingFocusRef.current =
      next === undefined ? { kind: "field" } : { kind: "read", id: next.id };
    cancelledReadIds.current.add(id);
    readsRef.current = current.filter((read) => read.id !== id);
    setReads(readsRef.current);
    if (readsRef.current.length === 0) {
      setAttachmentError((error) => (error?.kind === "reading" ? null : error));
    }
  };

  /**
   * Stages the files a paste, a drop, or the picker produced.
   *
   * Every refusal is reported — one line per distinct limit, so two different
   * refusals are two sentences and a batch that breaks one limit is one —
   * accepted files are staged in the order they arrived, and a refused file does
   * not discard the ones beside it.
   *
   * A document is read first, one at a time *within a batch*: the extractor's
   * own PDF job is serialised for the same reason, and four 10 MB files decoded
   * at once is how a phone runs out of memory. A second pick can still arrive
   * while the first batch is decoding, so the batch is one unit of refusal and
   * the shelf's gate counts every read in flight, not one name. The limits a
   * document can only break after extraction — the count and the text budget —
   * are checked again after the wait, against the shelf as it is then.
   */
  const stageFiles = async (files: readonly File[]) => {
    // The picker can return after verification starts; the shelf is local and
    // sending stays locked, so a picked file must still be staged.
    if (files.length === 0) return;

    const epoch = epochRef.current;
    const refusals = new Set<string>();
    // A batch that starts while another is in flight joins the line rather than
    // replacing it, so neither batch can erase what the other refused.
    const startsBatch = batchesInFlight.current === 0;
    batchesInFlight.current += 1;
    if (startsBatch) {
      refusalLines.current.clear();
      setAttachmentError((error) => (error?.kind === "refused" ? null : error));
    }

    /** Reports one refusal, on this batch's line and on the merged one. */
    const refuse = (message: string) => {
      refusals.add(message);
      refusalLines.current.add(message);
    };

    const readPhoto = processPhoto ?? normalizePhotoFile;
    for (const file of files) {
      if (epochRef.current !== epoch) break;

      if (isPhotoFile(file)) {
        const admitted = checkPhoto(file, photosRef.current);
        if (!admitted.ok) {
          refuse(admitted.message);
          continue;
        }
        const read = beginRead(file);
        let draft: M1PhotoDraft;
        try {
          draft = await readPhoto(file);
        } catch (error) {
          refuse(
            error instanceof Error && error.message !== ""
              ? error.message
              : M1_UNSUPPORTED_PHOTO_MESSAGE
          );
          continue;
        } finally {
          endRead(read.id);
        }
        if (epochRef.current !== epoch) break;
        if (cancelledReadIds.current.delete(read.id)) continue;
        const counted = checkPhoto(file, photosRef.current);
        const budgeted = checkPhotoTotal(photosRef.current, draft);
        if (!counted.ok) {
          refuse(counted.message);
          continue;
        }
        if (!budgeted.ok) {
          refuse(budgeted.message);
          continue;
        }
        commitPhotos([...photosRef.current, draft]);
        markFreshAttachments([draft.id]);
        continue;
      }

      if (documentTypeForFile(file) === null) {
        refuse(M1_UNSUPPORTED_FILE_MESSAGE);
        continue;
      }

      const admitted = checkDocument(file, attachmentsRef.current);
      if (!admitted.ok) {
        refuse(admitted.message);
        continue;
      }

      const read = beginRead(file);
      let extraction: M1DocumentExtraction;
      try {
        extraction = await readDocument(file);
      } catch {
        // The real extractor answers with a refusal; a seam that throws is the
        // same thing to the shelf, and the batch must still settle.
        extraction = { ok: false, message: M1_DOCUMENT_FAILURE_MESSAGE };
      } finally {
        // The read is over whether it succeeded, failed, or lost its epoch.
        endRead(read.id);
      }
      if (epochRef.current !== epoch) break;
      if (cancelledReadIds.current.delete(read.id)) continue;

      if (!extraction.ok) {
        refuse(extraction.message);
        continue;
      }

      const capped = capDocumentText(extraction.text);
      const staged = attachmentsRef.current;
      const counted = checkDocument(file, staged);
      const budgeted = checkDocumentTextTotal(staged, capped.characters);
      if (!counted.ok) {
        refuse(counted.message);
        continue;
      }
      if (!budgeted.ok) {
        refuse(budgeted.message);
        continue;
      }

      const draft = createDocumentDraft(file, capped);
      commitAttachments([...attachmentsRef.current, draft]);
      markFreshAttachments([draft.id]);
    }

    batchesInFlight.current -= 1;
    if (epochRef.current !== epoch) return;

    if (refusals.size > 0) {
      setAttachmentError({ kind: "refused", messages: [...refusalLines.current] });
      return;
    }
    // A clean batch clears only the line about a wait that is now over. A
    // refusal from another batch is not this batch's to clear.
    if (readsRef.current.length === 0) {
      setAttachmentError((error) => (error?.kind === "reading" ? null : error));
    }
  };

  const removeAttachment = (id: string, moveFocus = true) => {
    const current = attachmentsRef.current;
    const index = current.findIndex((attachment) => attachment.id === id);
    const next = current[index + 1] ?? current[index - 1];
    pendingFocusRef.current = moveFocus
      ? next === undefined
        ? { kind: "field" }
        : { kind: "attachment", id: next.id }
      : null;
    commitAttachments(current.filter((attachment) => attachment.id !== id));
  };

  /**
   * Lets the chip play its exit before the shelf reflows around its absence.
   * The stored shelf is the source of truth: a chip already cleared by a
   * conversation switch or a send has nothing left to remove when the frame
   * ends.
   */
  const requestRemoveAttachment = (id: string) => {
    if (composerPrefersReducedMotion()) {
      removeAttachment(id);
      return;
    }
    if (removalTimersRef.current.has(id)) return;
    setRemovingAttachmentIds((current) => new Set(current).add(id));
    const timer = setTimeout(() => {
      removalTimersRef.current.delete(id);
      setRemovingAttachmentIds((current) => {
        const next = new Set(current);
        next.delete(id);
        return next;
      });
      if (!attachmentsRef.current.some((attachment) => attachment.id === id)) return;
      const button = attachRemoveRefs.current.get(id) ?? null;
      const ownsFocus =
        typeof document === "undefined" ||
        (button !== null &&
          (document.activeElement === button || button.contains(document.activeElement)));
      removeAttachment(id, ownsFocus);
    }, 120);
    removalTimersRef.current.set(id, timer);
  };

  const dictationRecording =
    dictationFixture !== undefined
      ? dictationFixture === "recording"
      : dictationSnapshot.phase === "recording";
  const dictationTranscribing =
    dictationFixture !== undefined
      ? dictationFixture === "transcribing"
      : dictationSnapshot.phase === "transcribing";
  /**
   * The card owns the sheet while the microphone is open and while the tail is
   * settling. The field underneath stays mounted so its value, selection, and
   * height survive the exchange.
   */
  // A hands-free turn uses the same engine under the `voice` claim. The card
  // belongs to the composer's own session only, so the mode's microphone never
  // takes over the sheet.
  const dictationCardOpen =
    (dictationRecording || dictationTranscribing) && dictation.claimedBy() === "composer";
  const dictationBusy =
    dictationFixture !== undefined
      ? dictationFixture === "transcribing"
      : dictationSnapshot.phase === "starting" || dictationSnapshot.phase === "transcribing";
  const dictationBlocked =
    dictationFixture !== undefined
      ? dictationFixture === "unavailable"
      : dictationSnapshot.availability === "unsupported";
  const dictationTitle = dictationRecording
    ? "Stop dictating"
    : dictationTranscribing
      ? "Transcribing"
      : "Dictate a message";
  // No shell, no control: the browser build offers no microphone at all, not a
  // disabled one that advertises a feature it will never have.
  const showDictation = dictationFixture !== undefined || dictationSnapshot.supported;

  /**
   * A cancel closes the card and hands the field back. The caret returns to the
   * point the words were taken from, so the reader can keep typing where they
   * were rather than at the end of the draft.
   */
  useLayoutEffect(() => {
    if (dictationCardOpen) return;
    const caret = returnFocusRef.current;
    if (caret === null) return;
    returnFocusRef.current = null;
    const element = textareaRef.current;
    if (element === null) return;
    element.focus();
    element.setSelectionRange(caret, caret);
  }, [dictationCardOpen]);

  /** The send control's state: no send while verifying or while any read is out. */
  const canHandOff =
    canSend && !verifying && !blocked && readsInFlight === 0 && !submitting && !dictationCardOpen;

  /**
   * Whether a finished message can wait in the queue: the shell says the draft
   * has text and a reply is streaming. A staged document rides along inside
   * that message; a document on its own is not a queued or sent message.
   */
  const canQueueMessage = inFlight && queue?.canQueue === true;

  /** The stage that makes a document wait: the prompt is still empty. */
  const needsPrompt = (attachments.length > 0 || photos.length > 0) && value.trim() === "";

  /**
   * Hands the finished message to the shell and clears only what it captured.
   *
   * `accepted` arrives when the shell has stored or queued the message, which
   * is before the reply streams. A document staged while that reply arrives
   * therefore survives, because the clear is keyed to the ids captured here
   * rather than to the shelf's state at the end of the request. A refused
   * hand-off leaves every captured document where it is and says so.
   *
   * One hand-off at a time: the ref is checked synchronously so a second Enter
   * or click cannot compose the same document twice.
   */
  const submitMessage = async (message: string) => {
    if (submittingRef.current) return;
    submittingRef.current = true;
    setSubmitting(true);
    setSendFailure(false);

    submitIdRef.current += 1;
    const id = submitIdRef.current;
    const captured = new Set(attachmentsRef.current.map((attachment) => attachment.id));
    const capturedPhotos = new Set(photosRef.current.map((photo) => photo.id));
    const submittedPhotos = photosRef.current.filter(
      (photo) => !removingAttachmentIds.has(photo.id)
    );
    let acceptedOnce = false;
    const finishSubmitting = () => {
      if (submitIdRef.current !== id) return;
      submittingRef.current = false;
      setSubmitting(false);
    };
    const clearCaptured = () => {
      const current = attachmentsRef.current;
      const next = current.filter((attachment) => !captured.has(attachment.id));
      if (next.length !== current.length) {
        attachmentsRef.current = next;
        setAttachments(next);
      }
      const currentPhotos = photosRef.current;
      const nextPhotos = currentPhotos.filter((photo) => !capturedPhotos.has(photo.id));
      if (nextPhotos.length !== currentPhotos.length) {
        photosRef.current = nextPhotos;
        setPhotos(nextPhotos);
      }
    };
    const accepted = () => {
      if (acceptedOnce) return;
      acceptedOnce = true;
      clearCaptured();
      // The shell has the message, so the next hand-off may start: a document
      // staged while this reply streams is queueable and sendable. Only an
      // accepted hand-off silences the speaker; a refusal does not.
      finishSubmitting();
      stopReadAloud();
    };

    try {
      const result = await onSubmit(message, accepted, submittedPhotos);
      if (result === false) {
        setSendFailure(true);
        return;
      }
      // A fixture that returns a value instead of calling `accepted` still
      // counts as a successful hand-off; the live shell calls it early.
      accepted();
    } finally {
      finishSubmitting();
    }
  };

  /**
   * One hand-off for Enter and the send button. The message it hands off already
   * carries every staged document's text, so nothing on the shelf is dropped in
   * silence.
   *
   * A file still being read is the one refusal. Sending or queueing now would
   * put a message in the transcript or the queue without the document it is
   * waiting on, so the hand-off waits instead — for every read, not just the one
   * that happened to start first.
   *
   * The queue's own button routes here too, so it cannot bypass the read gate.
   */
  const handOff = () => {
    // A blocked target cannot take the message, and an Enter while a reply is
    // streaming must not queue it for later either.
    if (blocked) return;
    // A card owns the draft until it settles. A send, an Enter, or a queued
    // message now would take half a transcript, so every path refuses here
    // before the in-flight branch can queue it.
    if (dictationCardOpen) return;
    if (submittingRef.current) return;
    if (readsInFlight > 0) {
      setAttachmentError({ kind: "reading", names: reads.map((read) => read.name) });
      return;
    }
    if (photosRef.current.length > 0 && photoInput?.supported === false) {
      setAttachmentError({
        kind: "refused",
        messages: [
          photoInput.reason ??
            `${photoInput.modelName} can't read photos. Choose a vision model to send this one.`
        ]
      });
      return;
    }
    const message = outgoingMessage();
    if (message === "") return;
    if (inFlight) {
      // Enter during a stream does nothing when there is no queue to put the
      // text in, so it must not silence a reply the reader is listening to.
      if (!canQueueMessage) return;
      if (photosRef.current.length > 0) {
        setAttachmentError({
          kind: "refused",
          messages: ["Wait for this reply to finish before sending photos."]
        });
        return;
      }
      dictation.cancelStreaming();
      queueText();
      return;
    }
    if (!canHandOff) return;
    // Only a hand-off that is actually taken stops the microphone. Cancelling
    // before the gates would discard a recording for a send that never happens,
    // and stopping here also means a late transcript cannot land in the draft
    // this send just cleared.
    dictation.cancelStreaming();
    void submitMessage(message);
  };

  /**
   * A transcript is a draft, never a message: it goes in at the caret,
   * replacing the selection, and the send stays the user's decision. The DOM
   * value is read at insertion time because a transcription can finish after
   * the user typed again.
   */
  const insertDictation = (text: string) => {
    const element = textareaRef.current;
    const current = element?.value ?? value;
    const start = element?.selectionStart ?? current.length;
    const end = element?.selectionEnd ?? start;
    const next = insertDictationText(current, start, end, text);
    onChange(next.value);
    // A parent that ignores the change leaves the caret request pending, so it
    // would fire on some later edit at the wrong offset.
    pendingCaretRef.current = next.value === current ? null : next.caret;
  };

  /**
   * Cancels the live session and takes back only the words it put in the draft.
   * The span is the exact inverse of streaming insertion; a moved span falls
   * back to one unique occurrence, and an ambiguous match leaves the draft
   * alone rather than deleting text the session did not write.
   */
  const cancelDictation = () => {
    const element = textareaRef.current;
    const current = element?.value ?? value;
    const span = streamSpanRef.current;
    const streamed = streamedTextRef.current;
    const base = sessionBaseRef.current;
    let next = current;
    let caret: number | null = base?.start ?? null;

    if (span !== null && streamed !== "") {
      const candidate = Math.min(span.start, current.length);
      if (current.slice(candidate, candidate + streamed.length) === streamed) {
        next = current.slice(0, candidate) + current.slice(candidate + streamed.length);
        caret = candidate;
      } else {
        const found = current.indexOf(streamed);
        if (found !== -1 && current.indexOf(streamed, found + 1) === -1) {
          next = current.slice(0, found) + current.slice(found + streamed.length);
          caret = found;
        }
      }
    }

    dictation.cancelStreaming();
    streamSpanRef.current = null;
    streamedTextRef.current = "";
    sessionBaseRef.current = null;
    setLiveTranscript({ committed: "", tentative: "" });
    if (next !== current) onChangeRef.current(next);
    returnFocusRef.current = caret;
  };

  const finishStreaming = async () => {
    const transcript = await dictation.stopStreaming();
    if (transcript !== null) applyFinalTranscript(transcript.text);
  };

  const toggleDictation = async () => {
    const phase = dictation.snapshot().phase;
    if (phase === "recording") {
      await finishStreaming();
      return;
    }
    if (phase !== "idle") return;
    // One document has one audio conversation: the mic stops read-aloud rather
    // than talking over it.
    stopReadAloud();
    // A new session starts a new span; the last one's words stay where they are.
    const element = textareaRef.current;
    const current = element?.value ?? value;
    const start = element?.selectionStart ?? current.length;
    const end = element?.selectionEnd ?? start;
    sessionBaseRef.current = { value: current, start, end };
    returnFocusRef.current = null;
    setLiveTranscript({ committed: "", tentative: "" });
    streamSpanRef.current = null;
    streamedTextRef.current = "";
    try {
      await dictation.startStreaming();
    } catch {
      // The engine says why in its own live region, and nothing opened, so the
      // control reads Dictate again. There is no draft to change.
    }
  };

  /**
   * Puts the words a streaming session has committed into the draft.
   *
   * Committed text only grows, so the part this draft does not already hold is
   * appended at the end of the dictated span. A revision that shortens the
   * text is ignored: the words are already in the draft the reader may have
   * started editing, and pulling them back would undo their typing.
   */
  const appendCommitted = (committed: string) => {
    const already = streamedTextRef.current;
    if (!committed.startsWith(already)) return;
    // The engine delivers only to the session's owner, so a commit that reaches
    // the composer is this draft's. A decode of silence is not a draft either:
    // the span keeps nothing, so a real sentence that arrives after it starts
    // clean at the caret.
    if (spokenText(committed) === "") {
      streamedTextRef.current = "";
      return;
    }
    const delta = committed.slice(already.length);
    if (delta === "") return;

    const element = textareaRef.current;
    const current = element?.value ?? value;
    const span = streamSpanRef.current;
    const selectionStart = element?.selectionStart ?? current.length;
    const selectionEnd = element?.selectionEnd ?? selectionStart;
    // The first words go where the caret was — replacing whatever it had
    // selected, as a typed insertion would; the rest continue the span the
    // first ones created, even if the reader has moved the caret since.
    const first = span === null;
    const start = first ? Math.min(selectionStart, selectionEnd) : span.start;
    const end = first ? Math.max(selectionStart, selectionEnd) : span.start + span.length;
    const at = first ? start : end;

    const next = insertDictationText(current, at, first ? end : at, delta);
    onChangeRef.current(next.value);
    pendingCaretRef.current = fieldFocusedRef.current && next.value !== current ? next.caret : null;
    streamSpanRef.current = { start, length: (first ? 0 : end - start) + delta.length };
    streamedTextRef.current = committed;
  };

  /**
   * Replaces the dictated span with the settled transcript. A session that put
   * nothing in the draft yet inserts the text as a one-shot transcript would.
   */
  const applyFinalTranscript = (text: string) => {
    // The settled transcript is the last chance for a silence marker to reach
    // the draft: the session was opened and closed over no speech, so there is
    // nothing to insert and nothing to keep.
    const spoken = spokenText(text);
    const span = streamSpanRef.current;
    const streamed = streamedTextRef.current;
    const base = sessionBaseRef.current;
    streamSpanRef.current = null;
    streamedTextRef.current = "";
    sessionBaseRef.current = null;
    setLiveTranscript({ committed: "", tentative: "" });
    const element = textareaRef.current;
    const current = element?.value ?? value;

    // The span is the fast path. If the reader typed above it in the meantime
    // its offsets have moved, so the words themselves are the fallback; a single
    // match is the span, two are ambiguous and the span's end wins.
    let start: number | null = null;
    if (span !== null && streamed !== "") {
      const candidate = Math.min(span.start, current.length);
      if (current.slice(candidate, candidate + streamed.length) === streamed) start = candidate;
    }
    if (start === null && streamed !== "") {
      const found = current.indexOf(streamed);
      if (found !== -1 && current.indexOf(streamed, found + 1) === -1) start = found;
    }
    if (start === null && span !== null) {
      start = Math.min(span.start, current.length);
    }
    if (start === null) {
      if (spoken === "") return;
      // A phone session revises the whole utterance and leaves the draft alone
      // until this point. Put the settled text where the microphone opened,
      // replacing the selection it opened over, and only while the draft still
      // has the text on both sides of that point.
      if (base !== null) {
        const before = base.value.slice(0, base.start);
        const after = base.value.slice(base.end);
        if (current.startsWith(before) && current.endsWith(after)) {
          const at = Math.min(base.start, current.length);
          const end = Math.min(base.end, current.length);
          const next = {
            value: `${current.slice(0, at)}${spoken}${current.slice(end)}`,
            caret: at + spoken.length
          };
          onChangeRef.current(next.value);
          // A one-shot session has no span to replace; the settled words are
          // the insertion, so the caret follows them even though the field was
          // not focused while the microphone was open.
          pendingCaretRef.current = next.value !== current ? next.caret : null;
          return;
        }
      }
      insertDictation(spoken);
      return;
    }

    const replaced =
      streamed !== "" && current.slice(start, start + streamed.length) === streamed
        ? streamed.length
        : 0;
    const next = {
      value: `${current.slice(0, start)}${spoken}${current.slice(start + replaced)}`,
      caret: start + spoken.length
    };
    onChangeRef.current(next.value);
    pendingCaretRef.current = fieldFocusedRef.current && next.value !== current ? next.caret : null;
  };

  useEffect(() => {
    if (!dictation.streaming) return;
    return dictation.subscribeTranscript((event) => {
      // The card shows both parts of every revision. Only listening commits
      // reach the draft; a phone's transcribing revision replaces the whole
      // utterance and is settled once, on stop.
      setLiveTranscript({ committed: event.committed, tentative: event.tentative });
      if (event.phase === "final") {
        // The shell can end a session on its own: a decode failure closes the
        // microphone and emits the terminal phase. Settle it here so the control
        // reads Dictate again and any words the shell still holds are inserted.
        // A normal stop has already moved the engine to transcribing, so this is
        // a no-op on that path.
        if (dictation.snapshot().phase === "recording") void finishStreaming();
        return;
      }
      // Only committed words reach the draft. The tentative tail changes on
      // every decode, and rewriting the draft per decode would fight the
      // reader's typing.
      if (event.phase !== "listening") return;
      appendCommitted(event.committed);
    });
    // The subscription is per engine; the callbacks read live refs.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [dictation]);

  // The form is the containing block for the model popover: the list floats
  // above the whole composer instead of covering the field the toolbar sits
  // under.
  const preview = dictationPreview;
  const shownTranscript = preview
    ? { committed: preview.committed ?? "", tentative: preview.tentative ?? "" }
    : liveTranscript;
  const currentDraft = value;
  const activeSpan = streamSpanRef.current;
  const sessionBase = sessionBaseRef.current;
  const beforeDictation =
    activeSpan !== null
      ? currentDraft.slice(0, activeSpan.start)
      : sessionBase !== null
        ? currentDraft.slice(0, sessionBase.start)
        : currentDraft;
  const afterDictation =
    activeSpan !== null
      ? currentDraft.slice(activeSpan.start + activeSpan.length)
      : sessionBase !== null
        ? currentDraft.slice(sessionBase.end)
        : "";
  const hasTranscript = shownTranscript.committed !== "" || shownTranscript.tentative !== "";

  const dictationCard = dictationCardOpen ? (
    <div data-testid="m1-dictation-card" className="flex min-w-0 flex-1 flex-col gap-1">
      <div
        data-testid="m1-dictation-transcript"
        aria-hidden="true"
        className={cn(
          "whitespace-pre-wrap break-words overflow-y-auto text-m1-ink",
          isStart
            ? "min-h-9 max-h-40 py-2 text-m1-body leading-6 md:text-m1-title md:leading-[1.625rem] [@media(hover:none)]:min-h-11"
            : "min-h-6 max-h-40 text-m1-body leading-6 [@media(hover:none)]:min-h-11"
        )}
      >
        {hasTranscript ? (
          <>
            <span>{beforeDictation}</span>
            <span data-testid="m1-dictation-committed" className="text-m1-ink">
              {shownTranscript.committed}
            </span>
            {shownTranscript.tentative !== "" &&
            shownTranscript.committed !== "" &&
            !/\s$/.test(shownTranscript.committed) &&
            !/^\s/.test(shownTranscript.tentative)
              ? " "
              : null}
            <span data-testid="m1-dictation-tentative" className="text-m1-ink-2">
              {shownTranscript.tentative}
            </span>
            <span>{afterDictation}</span>
          </>
        ) : (
          <span className="text-m1-ink-2">
            {dictationTranscribing ? "Transcribing…" : "Listening…"}
          </span>
        )}
      </div>
      <M1DictationWave
        active={dictationRecording && preview === undefined}
        levels={preview?.levels}
        subscribe={dictation.subscribeLevel}
      />
    </div>
  ) : null;

  const field = (
    <>
      <textarea
        ref={textareaRef}
        value={value}
        onChange={(event) => {
          // The draft first, so leaving the mode never eats a keystroke. While
          // voice mode is on, touching the field is how the reader takes the
          // conversation back.
          onChange(event.target.value);
          if (voiceActive) onVoiceTyping?.();
        }}
        onFocus={() => {
          fieldFocusedRef.current = true;
        }}
        onBlur={() => {
          fieldFocusedRef.current = false;
        }}
        onKeyDown={(event) => {
          if (event.nativeEvent.isComposing || event.keyCode === 229) return;
          if (event.key === "Escape" && inFlight) {
            event.preventDefault();
            event.stopPropagation?.();
            onStop();
            return;
          }
          if (event.key === "Enter" && !event.shiftKey) {
            event.preventDefault();
            // Enter while a reply streams is not a no-op: the text is
            // queued and sends in order once the reply finishes.
            handOff();
          }
        }}
        onPaste={(event) => {
          const files = attachmentFiles(event.clipboardData);
          if (files.length === 0) return;
          void stageFiles(files);
          // A copied document usually carries no text. When the clipboard
          // also carries text, it still pastes: the file is an addition,
          // not a replacement for what the user copied.
          const text = event.clipboardData?.getData?.("text/plain") ?? "";
          if (text.trim() === "") event.preventDefault();
        }}
        placeholder={
          needsPrompt
            ? photos.length > 0
              ? "Type a message to send this photo."
              : "Type a message to send this document."
            : "Message Cottage"
        }
        aria-label="Message Cottage"
        rows={1}
        autoComplete="off"
        enterKeyHint="send"
        disabled={paused}
        title={blocked && blockedReason !== null ? blockedReason : undefined}
        aria-describedby={blocked && blockedReason !== null ? blockedReasonId : undefined}
        readOnly={dictationCardOpen ? true : undefined}
        tabIndex={dictationCardOpen ? -1 : undefined}
        aria-hidden={dictationCardOpen ? true : undefined}
        className={cn(
          "m1-composer-input block w-full resize-none overflow-y-auto bg-transparent text-m1-ink placeholder:text-m1-ink-3 focus-visible:outline-none disabled:cursor-default disabled:text-m1-ink-3",
          isStart
            ? "min-h-9 max-h-40 py-2 text-m1-body leading-6 md:text-m1-title md:leading-[1.625rem] [@media(hover:none)]:min-h-11"
            : "min-h-6 max-h-40 text-m1-body leading-6 [@media(hover:none)]:min-h-11",
          dictationCardOpen && "m1-sr-only"
        )}
      />
      {dictationCard}
    </>
  );

  const cancelControl = dictationCardOpen ? (
    <M1IconButton
      aria-label="Cancel dictation"
      title="Cancel dictation"
      onClick={() => {
        if (dictationFixture !== undefined) return;
        cancelDictation();
      }}
      className="md:h-9 md:w-9"
    >
      <X aria-hidden="true" />
    </M1IconButton>
  ) : null;

  const actions = (
    <>
      <div className="flex items-center gap-2 [@media(max-width:520px)]:gap-1">
        {/*
         * Voice mode is a mode, not a press: one press starts a hands-free
         * conversation, the same control ends it. The name never changes and
         * `aria-pressed` carries the state, the contract read-aloud and
         * dictation both use. It sits beside the dictation mic rather than
         * replacing it: dictation types a draft, voice mode holds a turn.
         */}
        {voiceChat ? (
          <M1IconButton
            data-testid="m1-voice-mode-toggle"
            aria-label="Voice mode"
            aria-pressed={voiceActive}
            aria-disabled={voiceLocked && !voiceActive ? true : undefined}
            data-locked={voiceLocked && !voiceActive ? "true" : undefined}
            disabled={(paused && !voiceActive) || (voiceLocked && !voiceActive)}
            title={
              voiceActive
                ? "End voice mode"
                : voiceLocked
                  ? (voiceLockedHint ?? VOICE_PLAN_HINT)
                  : blocked && blockedReason !== null
                    ? blockedReason
                    : "Talk hands-free"
            }
            onClick={() => {
              if (voiceLocked && !voiceActive) return;
              onToggleVoice?.();
            }}
            className={cn("md:h-9 md:w-9 aria-pressed:bg-m1-surface-2 aria-pressed:text-m1-ink")}
          >
            <AudioLines aria-hidden="true" />
            {/*
             * The name is also a hidden text node, not only `aria-label`. On
             * Android the accessibility tree drops `aria-label` on a control
             * that carries `aria-pressed`, leaving the node unnamed; text
             * content still reaches it, so the button keeps its name there
             * while `aria-label` stays the label browsers and screen readers
             * use.
             */}
            <span className="m1-sr-only">Voice mode</span>
          </M1IconButton>
        ) : null}
        {/*
         * While voice mode is on, this slot is the mode's microphone: it mutes
         * the input without ending the mode, and the orb keeps the state. The
         * name changes because the action does — a control that said `Dictate`
         * and muted the mode would be a control that lies.
         */}
        {voiceActive && !dictationCardOpen ? (
          <M1IconButton
            aria-label={voiceMuted ? "Unmute microphone" : "Mute microphone"}
            aria-pressed={voiceMuted}
            title={
              voiceMuted
                ? "Turn voice mode's microphone back on"
                : "Turn voice mode's microphone off"
            }
            onClick={() => onToggleVoiceMute?.()}
            className={cn("md:h-9 md:w-9", voiceMuted && "text-m1-danger")}
          >
            {voiceMuted ? <MicOff aria-hidden="true" /> : <Mic aria-hidden="true" />}
            {/* Text content names the control where `aria-label` is dropped. */}
            <span className="m1-sr-only">
              {voiceMuted ? "Unmute microphone" : "Mute microphone"}
            </span>
          </M1IconButton>
        ) : showDictation ? (
          /*
           * Dictation is a toggle, not a press-and-hold: holding is unusable
           * with a screen reader and forces a finger to stay on the target
           * through a sentence. The name stays `Dictate` in both states and
           * `aria-pressed` carries the state, the same contract read-aloud
           * uses. An unavailable shell keeps the control pressable so it can
           * say why instead of silently doing nothing.
           */
          <M1IconButton
            aria-label="Dictate"
            aria-pressed={dictationRecording}
            aria-disabled={dictationBlocked || dictationBusy || undefined}
            disabled={dictationBusy || (paused && !dictationRecording)}
            title={
              blocked && blockedReason !== null
                ? blockedReason
                : dictationBlocked
                  ? "On-device dictation is unavailable on this device."
                  : dictationTitle
            }
            onClick={() => {
              if (dictationFixture !== undefined) return;
              void toggleDictation();
            }}
            className={cn("md:h-9 md:w-9", dictationRecording && "text-m1-danger")}
          >
            {dictationCardOpen ? <Square aria-hidden="true" /> : <Mic aria-hidden="true" />}
            {/* Text content names the control where `aria-label` is dropped. */}
            <span className="m1-sr-only">Dictate</span>
          </M1IconButton>
        ) : null}
        {/*
         * The picker is the pointer and keyboard affordance for the same
         * staging path as paste and drop. The input itself is not a tab
         * stop: the button carries the name, the keyboard operation, and
         * the 44px target.
         */}
        <input
          ref={fileInputRef}
          type="file"
          multiple
          accept={M1_ATTACHMENT_ACCEPT}
          tabIndex={-1}
          aria-hidden="true"
          data-testid="m1-attachment-input"
          className="m1-sr-only"
          onChange={(event) => {
            const files = Array.from(event.target.files ?? []);
            // Clear the picker so choosing the same file twice still
            // reports a change.
            event.target.value = "";
            void stageFiles(files);
          }}
        />
        {dictationCardOpen ? null : (
          <M1IconButton
            aria-label="Attach document or photo"
            title={
              blocked && blockedReason !== null
                ? blockedReason
                : `Attach a document or photo · ${M1_DOCUMENT_LIMITS} · ${M1_PHOTO_LIMITS}`
            }
            disabled={paused}
            className="md:h-9 md:w-9"
            onClick={() => fileInputRef.current?.click()}
          >
            <Paperclip aria-hidden="true" />
          </M1IconButton>
        )}
        {onToggleWebSearch === undefined ? null : (
          <M1IconButton
            data-testid="m1-web-search-toggle"
            aria-label="Web search"
            aria-pressed={webSearchEnabled}
            aria-busy={webPending || undefined}
            title="Web search"
            onClick={() => {
              if (webPendingRef.current) return;
              webPendingRef.current = true;
              setWebPending(true);
              void onToggleWebSearch(!webSearchEnabled)
                .catch(() => {})
                .finally(() => {
                  webPendingRef.current = false;
                  setWebPending(false);
                });
            }}
            className={cn(
              "group md:h-9 md:w-9",
              webSearchEnabled && "text-m1-on-signal hover:bg-transparent hover:text-m1-on-signal"
            )}
          >
            {/*
             * On is a filled signal plane, off is the bare ghost globe: shape
             * and icon tone carry the state, not hue alone. The plane grows
             * and fades in on transform and opacity, so the toggle never
             * passes through a disabled-looking intermediate fill.
             */}
            <span
              aria-hidden="true"
              className={cn(
                "pointer-events-none absolute inset-0 rounded-m1-xs bg-m1-signal transition-[transform,opacity] duration-120 ease-m1-out group-hover:bg-m1-signal-hover",
                webSearchEnabled ? "scale-100 opacity-100" : "scale-75 opacity-0"
              )}
            />
            <Globe aria-hidden="true" strokeWidth={1.75} className="relative" />
          </M1IconButton>
        )}
        {inFlight ? (
          <>
            {canQueueMessage ? (
              // The button is a pointer affordance for wide layouts; Enter
              // queues at every width, and the toolbar is too tight below
              // `md` to add a third control. The `↵ queue` hint names it
              // on a fine pointer.
              <M1Button
                type="button"
                variant="secondary"
                size="sm"
                // Routed through the hand-off so the queue cannot bypass
                // the read gate or clear a shelf whose document has not
                // been read yet.
                onClick={handOff}
                disabled={readsInFlight > 0}
                className="hidden h-8 md:inline-flex"
              >
                Queue
              </M1Button>
            ) : null}
            <button
              type="button"
              aria-label="Stop generating"
              onClick={onStop}
              className="m1-press-icon m1-swap relative inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-m1-ink text-m1-surface transition-[background-color,transform] duration-120 ease-m1-out after:absolute after:-inset-1 after:content-[''] hover:bg-m1-ink-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-m1-signal-text focus-visible:ring-offset-2 focus-visible:ring-offset-m1-surface"
            >
              <span className="h-2 w-2 bg-m1-surface" aria-hidden="true" />
            </button>
          </>
        ) : (
          <button
            type="submit"
            aria-label="Send message"
            disabled={!canHandOff}
            className={cn(
              "m1-press-icon m1-swap relative inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-full transition-[background-color,color,transform] duration-120 ease-m1-out after:absolute after:-inset-1 after:content-[''] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-m1-signal-text focus-visible:ring-offset-2 focus-visible:ring-offset-m1-surface",
              canHandOff
                ? "bg-m1-signal text-m1-on-signal hover:bg-m1-signal-hover"
                : "cursor-default bg-m1-disabled text-m1-disabled-ink"
            )}
          >
            <ArrowUp className="h-4 w-4" aria-hidden="true" />
          </button>
        )}
      </div>
    </>
  );

  const choices = (
    <>
      {/*
       * The model is the one choice a send carries. It sits at the start of
       * the row, where the seal used to be, and the send button keeps the end.
       */}
      <M1ModelPicker
        models={models}
        model={model}
        state={modelsState}
        // A phone row has room for the model's name from 360px up; below that
        // the name gives way to the mark, and above `md` the full name returns.
        // Below 400px the row cannot hold a second trigger, so the list this
        // control opens carries the thinking level too. The name never yields;
        // the second choice does.
        reasoning={thinkingFolded ? reasoning : null}
        thinking={thinking}
        onSelectThinking={thinkingFolded ? onSelectThinking : undefined}
        disabled={paused || inFlight}
        disabledReason={
          verifying
            ? (verifyingReason ?? "You can change the model once the security check finishes.")
            : blocked
              ? (blockedReason ?? "Model selection resumes when this device can run turns.")
              : inFlight
                ? "Model selection is available after this reply finishes."
                : undefined
        }
        onSelect={onSelectModel ?? (async () => {})}
        onRequestModels={onRequestModels}
        onOpenPlans={onOpenPlans}
        proModelHint={proModelHint}
        maxModelHint={maxModelHint}
        modelPolicy={modelPolicy}
        modelTier={modelTier}
        policyNotice={policyNotice}
        defaultOpen={defaultModelPickerOpen}
      />
      {/*
       * Thinking is the second choice a send carries. It draws nothing
       * when the selected model publishes no reasoning metadata: an
       * empty control would promise a setting the enclave does not take.
       */}
      <div
        data-testid="m1-thinking-slot"
        className={cn("flex items-center", thinkingFolded && "[@media(max-width:399px)]:hidden")}
      >
        <M1ThinkingPicker
          reasoning={reasoning}
          choice={thinking}
          // A recording mark takes the name's place in the same trigger, so the
          // level reads as a mark while dictation is live. The model's name is
          // never the choice that yields.
          markOnly={dictationRecording}
          disabled={paused || inFlight}
          disabledReason={
            verifying
              ? "Thinking level is available once the security check finishes."
              : blocked
                ? (blockedReason ?? "Thinking level is available once this device can run turns.")
                : inFlight
                  ? "Thinking level is available after this reply finishes."
                  : undefined
          }
          onSelect={onSelectThinking ?? (() => {})}
          defaultOpen={defaultThinkingPickerOpen}
        />
      </div>
      {projectControl === undefined || projectControl === null ? null : (
        <div data-testid="m1-project-slot" className="flex min-w-0 shrink items-center">
          {projectControl}
        </div>
      )}
    </>
  );

  /** The staged documents, rendered inside the composer sheet in a thread. */
  const attachmentShelf =
    attachments.length > 0 || photos.length > 0 || reads.length > 0 ? (
      <div data-testid="m1-attachment-shelf" className="flex flex-col gap-2">
        <ul
          role="list"
          aria-label="Attached files"
          data-testid="m1-attachment-list"
          className="m1-attachment-row flex max-h-64 flex-wrap gap-3 overflow-y-auto overscroll-contain"
        >
          {attachments.map((attachment) => {
            const label = documentTypeLabel(attachment.type);
            return (
              <li
                key={attachment.id}
                data-testid="m1-attachment"
                data-kind={attachment.kind}
                aria-hidden={removingAttachmentIds.has(attachment.id) ? true : undefined}
                className={cn(
                  "m1-attachment-chip flex min-w-0 shrink-0 items-center gap-2 rounded-m1-sm border border-m1-line bg-m1-surface-2 p-1",
                  freshAttachmentIds.has(attachment.id) && "m1-enter",
                  removingAttachmentIds.has(attachment.id) &&
                    "animate-out fade-out-0 zoom-out-95 duration-120 fill-mode-forwards pointer-events-none"
                )}
              >
                {/* A document has no thumbnail: the label is the chip's mark. */}
                <span
                  aria-hidden="true"
                  className="m1-attachment-tile flex h-11 w-11 shrink-0 items-center justify-center rounded-m1-sm border border-m1-line bg-m1-surface text-m1-2xs font-semibold uppercase tracking-normal text-m1-ink-3"
                >
                  {label}
                </span>
                <div className="flex min-w-0 flex-col gap-1">
                  <span
                    // The chip carries the one fact the removed copy spelled
                    // out: the file is read here, and only its text is sent.
                    title={`${attachment.name} — read here; only its text and name are sent.`}
                    className="m1-attachment-name min-w-0 truncate text-m1-sm leading-4 font-medium text-m1-ink"
                  >
                    {attachment.name}
                  </span>
                  {/*
                    One line at 390, two at 320, and never a count cut in half:
                    each part of the phone form is unbreakable, so the line
                    falls between `PDF · 100k` and `of 136k chars`. The full
                    string is the title and the desktop line.
                  */}
                  <span
                    title={documentDetailLabel(attachment)}
                    className="m1-attachment-meta m1-tabular min-w-0 truncate text-m1-2xs tracking-normal text-m1-ink-3"
                  >
                    <span className="sm:hidden">
                      <PhoneDocumentDetail document={attachment} />
                    </span>
                    <span className="hidden truncate sm:block">
                      {documentDetailLabel(attachment)}
                    </span>
                  </span>
                </div>
                <M1IconButton
                  ref={(node) => {
                    if (node === null) attachRemoveRefs.current.delete(attachment.id);
                    else attachRemoveRefs.current.set(attachment.id, node);
                  }}
                  // Named for the file, not its position: removing a middle
                  // card must not rename every control after it.
                  aria-label={`Remove ${attachment.name}`}
                  title={`Remove ${attachment.name}`}
                  tabIndex={removingAttachmentIds.has(attachment.id) ? -1 : undefined}
                  onClick={() => {
                    setSendFailure(false);
                    requestRemoveAttachment(attachment.id);
                  }}
                >
                  <X aria-hidden="true" />
                </M1IconButton>
              </li>
            );
          })}
          {photos.map((photo, index) => (
            <li
              key={photo.id}
              data-testid="m1-attachment"
              data-kind="photo"
              className={cn(
                "m1-attachment-chip flex min-w-0 shrink-0 items-center gap-2 rounded-m1-sm border border-m1-line bg-m1-surface-2 p-1",
                freshAttachmentIds.has(photo.id) && "m1-enter"
              )}
            >
              <button
                type="button"
                aria-label={`View ${photo.name} larger`}
                title="View larger"
                onClick={() => setPhotoViewerIndex(index)}
                className="relative block h-11 w-11 shrink-0 cursor-zoom-in overflow-hidden rounded-m1-sm border border-m1-line focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-m1-signal-text focus-visible:ring-offset-2 focus-visible:ring-offset-m1-surface-2"
              >
                <img
                  src={localPhotoDataUrl(photo)}
                  alt={photo.name}
                  className="block h-full w-full object-cover"
                />
                <MediaExpandBadge className="right-1 bottom-1 h-5 w-5 [&_svg]:h-3 [&_svg]:w-3" />
              </button>
              <div className="flex min-w-0 flex-col gap-1">
                <span
                  title={`${photo.name} — synced with your devices; sent only in the encrypted request.`}
                  className="m1-attachment-name min-w-0 max-w-36 truncate text-m1-sm leading-4 font-medium text-m1-ink"
                >
                  {photo.name}
                </span>
                <span className="m1-attachment-meta text-m1-2xs tracking-normal text-m1-ink-3">
                  Photo · {attachmentSizeLabel(photo.size)}
                </span>
              </div>
              <M1IconButton
                ref={(node) => {
                  if (node === null) attachRemoveRefs.current.delete(photo.id);
                  else attachRemoveRefs.current.set(photo.id, node);
                }}
                aria-label={`Remove ${photo.name}`}
                title={`Remove ${photo.name}`}
                onClick={() => {
                  setSendFailure(false);
                  removePhoto(photo.id);
                }}
              >
                <X aria-hidden="true" />
              </M1IconButton>
            </li>
          ))}
          {reads.map((read) => (
            <li
              key={`read-${read.id}`}
              data-testid="m1-attachment-reading"
              data-kind="reading"
              className="m1-attachment-chip m1-enter flex min-w-0 shrink-0 items-center gap-2 rounded-m1-sm border border-m1-line bg-m1-surface-2 p-1"
            >
              {/* The ring sits on the format tile, so the chip keeps the
                  exact geometry it has once reading finishes. */}
              <span
                aria-hidden="true"
                className="relative flex h-11 w-11 shrink-0 items-center justify-center rounded-m1-sm border border-m1-line bg-m1-surface text-m1-2xs font-semibold uppercase tracking-normal text-m1-ink-3"
              >
                <svg className="m1-attachment-ring" viewBox="0 0 52 52" aria-hidden="true">
                  <circle className="m1-attachment-ring-track" cx="26" cy="26" r="23" />
                  <circle className="m1-attachment-ring-arc" cx="26" cy="26" r="23" />
                </svg>
                {read.label}
              </span>
              <div className="flex min-w-0 flex-col gap-1">
                <span
                  title={read.name}
                  className="m1-attachment-name min-w-0 truncate text-m1-sm leading-4 font-medium text-m1-ink"
                >
                  {read.name}
                </span>
                <span className="m1-attachment-meta text-m1-2xs tracking-normal text-m1-ink-3">
                  Reading {read.label}…
                </span>
              </div>
              <M1IconButton
                ref={(node) => {
                  if (node === null) readCancelRefs.current.delete(read.id);
                  else readCancelRefs.current.set(read.id, node);
                }}
                aria-label={`Cancel reading ${read.name}`}
                title={`Cancel reading ${read.name}`}
                onClick={() => cancelRead(read.id)}
              >
                <X aria-hidden="true" />
              </M1IconButton>
            </li>
          ))}
        </ul>
        {sendFailure ? (
          <p
            role="alert"
            data-testid="m1-attachment-send-failure"
            className="text-m1-xs leading-5 text-m1-danger"
          >
            Not sent. Your attachment is still here.
          </p>
        ) : null}
      </div>
    ) : null;

  return (
    <form
      data-testid="m1-composer"
      data-variant={variant}
      data-blocked={blocked ? "true" : undefined}
      onSubmit={(event) => {
        event.preventDefault();
        handOff();
      }}
      onDragEnter={(event) => {
        if (!transferHasFiles(event.dataTransfer)) return;
        event.preventDefault();
        dragDepth.current += 1;
        setDragging(true);
      }}
      onDragOver={(event) => {
        if (!transferHasFiles(event.dataTransfer)) return;
        event.preventDefault();
        if (event.dataTransfer) event.dataTransfer.dropEffect = "copy";
      }}
      onDragLeave={() => {
        // Not gated on `transferHasFiles`: Safari can deliver this with an empty
        // `types` list, and a skipped decrement leaves the hint stuck on screen.
        if (dragDepth.current === 0) return;
        dragDepth.current = Math.max(0, dragDepth.current - 1);
        if (dragDepth.current === 0) setDragging(false);
      }}
      onDragEnd={() => {
        dragDepth.current = 0;
        setDragging(false);
      }}
      onDrop={(event) => {
        if (!transferHasFiles(event.dataTransfer)) return;
        event.preventDefault();
        dragDepth.current = 0;
        setDragging(false);
        void stageFiles(attachmentFiles(event.dataTransfer));
      }}
      onKeyDown={(event) => {
        // Escape is scoped to the composer: only a key event that reaches this
        // form (focus inside it) can stop a reply. There is no document listener.
        if (event.key !== "Escape" || !inFlight) return;
        event.preventDefault();
        event.stopPropagation?.();
        onStop();
      }}
      className="group relative flex w-full max-w-[768px] flex-col gap-4"
    >
      {/*
       * Always mounted, so a count change is a change inside a live region
       * rather than the arrival of one. Only the queue's length reaches it:
       * typing in the field never does.
       */}
      <p role="status" data-testid="m1-queue-announcement" className="m1-sr-only">
        {queueAnnouncement(queueItems.length)}
      </p>
      <p role="status" data-testid="m1-attachment-announcement" className="m1-sr-only">
        {reads.length > 0
          ? attachmentAnnouncement(
              { documents: 0 },
              reads.map((read) => read.name)
            )
          : attachments.length > 0 && photos.length > 0
            ? `${attachments.length} ${attachments.length === 1 ? "document" : "documents"} and ${photos.length} ${photos.length === 1 ? "photo" : "photos"} attached, will be sent with your message`
            : photos.length > 0
              ? photoAnnouncement(photos.length)
              : attachmentAnnouncement({ documents: attachments.length })}
      </p>
      {blocked && blockedReason !== null ? (
        <p
          id={blockedReasonId}
          role="status"
          data-testid="m1-composer-blocked-reason"
          className="m1-sr-only"
        >
          {blockedReason}
        </p>
      ) : null}
      {/*
       * In a thread the shelf sits inside the composer sheet, above the field;
       * the start pill has no room for it, so it stays above. Either way it is
       * draft state, never part of a bubble: a staged file is not in the
       * transcript until the hand-off.
       */}
      {variant === "start" ? attachmentShelf : null}
      {/*
       * Outside the shelf on purpose: a refused file stages nothing, so its
       * message has to render when the shelf is empty. `role="alert"` because
       * the drop, paste, or picker that produced it may not have moved focus.
       */}
      {attachmentError === null ? null : (
        <p
          role="alert"
          data-testid="m1-attachment-error"
          className="text-m1-xs leading-5 text-m1-danger"
        >
          {attachmentErrorCopy(attachmentError)}
        </p>
      )}
      {photos.length > 0 && photoInput?.supported === false ? (
        <p
          role="alert"
          data-testid="m1-photo-model-notice"
          className="text-m1-xs leading-5 text-m1-danger"
        >
          {photoInput.reason ??
            `${photoInput.modelName} can't read photos. Choose a vision model to send this one.`}
        </p>
      ) : null}
      {dragging ? (
        <p role="status" data-testid="m1-drop-hint" className="text-m1-xs leading-5 text-m1-ink-2">
          Drop a document or photo to attach it. {M1_DOCUMENT_LIMITS}.
        </p>
      ) : null}
      {queue !== undefined && queueItems.length > 0 ? (
        <div data-testid="m1-queue" className="flex flex-col gap-4">
          <ul
            // Tailwind's reset removes the list marker, which drops the implicit
            // list role in some screen readers; name the role explicitly.
            role="list"
            aria-label="Queued messages"
            data-testid="m1-queue-list"
            className="flex max-h-40 flex-col gap-2 overflow-y-auto overscroll-contain"
          >
            {queueItems.map((item, index) => {
              const documents = splitComposedMessage(item.text).documents.length;
              return (
                <li
                  key={item.id}
                  data-testid="m1-queue-item"
                  data-documents={documents}
                  className="flex min-h-9 items-center gap-2 rounded-m1-sm bg-m1-surface-2 pl-3 pr-1"
                >
                  <span
                    aria-hidden="true"
                    className="m1-tabular w-3 shrink-0 text-m1-2xs leading-4 text-m1-ink-3"
                  >
                    {index + 1}
                  </span>
                  {documents === 0 ? null : (
                    <span
                      data-testid="m1-queue-document-mark"
                      className="shrink-0 text-m1-2xs uppercase leading-4 text-m1-ink-3"
                    >
                      Document · {documents}
                    </span>
                  )}
                  <span
                    title={queuedRowTitle(item.text)}
                    className="min-w-0 flex-1 truncate text-m1-sm leading-5 text-m1-ink-2"
                  >
                    {queuedPreview(item.text)}
                  </span>
                  <M1IconButton
                    ref={(node) => {
                      if (node === null) removeRefs.current.delete(item.id);
                      else removeRefs.current.set(item.id, node);
                    }}
                    aria-label={`Remove queued message ${index + 1}`}
                    title="Remove queued message"
                    onClick={() => removeQueuedAt(item.id)}
                  >
                    <X aria-hidden="true" />
                  </M1IconButton>
                </li>
              );
            })}
          </ul>
          <div className="flex flex-col gap-2">
            <div className="flex items-center justify-between gap-2">
              <p
                data-testid="m1-queue-caption"
                className="min-w-0 text-m1-sm leading-5 text-m1-ink-3"
              >
                {queueCaption(queueItems.length, queue.state)}
              </p>
              {/* The agent has no queue drain: a queued turn would go through
                  the chat stream. The text stays paused until the mode is off. */}
              {queue.state === "paused" && !agentMode ? (
                <M1Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  aria-label="Send queued messages"
                  onClick={queue.onResume}
                >
                  Resume
                </M1Button>
              ) : null}
            </div>
            {queue.error === null ? null : (
              <p
                role="alert"
                data-testid="m1-queue-error"
                className="text-m1-sm leading-5 text-m1-danger"
              >
                {queue.error}
              </p>
            )}
          </div>
        </div>
      ) : null}
      {isStart ? (
        <>
          <div
            data-testid="m1-composer-sheet"
            className={cn(
              "flex w-full flex-col rounded-m1-2xl border border-m1-line-strong bg-m1-surface p-2 transition-[border-color] duration-120 ease-m1-out focus-within:border-m1-signal-text",
              (verifying || blocked) && "border-m1-line",
              blocked && "bg-m1-surface-2",
              dragging && "border-m1-signal-text"
            )}
          >
            <div className="flex min-w-0 items-center gap-2 pl-2">
              <div className="flex min-w-0 flex-1 items-center">{field}</div>
            </div>
            {trustOpen ? (
              <TrustNote
                key={trustSurface.label}
                surface={trustSurface}
                now={now}
                onRetry={onRetryTrust}
                onAccept={onAcceptTrust}
                onClose={onToggleTrust}
                onDetails={onOpenTrustDetails}
              />
            ) : null}
            <div
              data-testid="m1-composer-toolbar"
              className={cn("flex flex-nowrap items-center justify-between gap-2 pt-1 pr-2")}
            >
              <div className={cn("flex min-w-0 flex-1 items-center gap-1 pl-1 md:gap-2")}>
                {dictationCardOpen ? cancelControl : choices}
              </div>
              <div className="ml-auto flex shrink-0 items-center gap-2">{actions}</div>
            </div>
          </div>
        </>
      ) : (
        <div
          data-testid="m1-composer-sheet"
          className={cn(
            "flex w-full flex-col rounded-m1-2xl border border-m1-line-strong bg-m1-surface transition-[border-color] duration-120 ease-m1-out focus-within:border-m1-signal-text",
            // 16 top + 24 field + 52 toolbar + 2 border is 94; the floor keeps
            // the sheet from collapsing on an empty draft.
            "min-h-[96px] landscape-phone:min-h-[88px]",
            (verifying || blocked) && "border-m1-line",
            blocked && "bg-m1-surface-2",
            dragging && "border-m1-signal-text"
          )}
        >
          {quote === null && attachmentShelf === null ? null : (
            <div className="flex flex-col gap-2 px-4 pt-4">
              {quote === null ? null : (
                <M1QuoteChip quote={quote} onRemove={() => onClearQuote?.()} />
              )}
              {attachmentShelf}
            </div>
          )}
          <div className="flex flex-1 items-start px-4 pt-4">{field}</div>
          {trustOpen ? (
            <TrustNote
              key={trustSurface.label}
              surface={trustSurface}
              now={now}
              onRetry={onRetryTrust}
              onAccept={onAcceptTrust}
              onClose={onToggleTrust}
              onDetails={onOpenTrustDetails}
            />
          ) : null}
          <div
            data-testid="m1-composer-toolbar"
            className={cn("flex flex-nowrap items-center justify-between gap-2 px-4 pt-2 pb-3")}
          >
            <div className={cn("-ml-1 flex min-w-0 flex-1 items-center gap-1 md:gap-2")}>
              {dictationCardOpen ? cancelControl : choices}
            </div>
            <div className="ml-auto flex shrink-0 items-center gap-2 [@media(max-width:520px)]:gap-1">
              {actions}
            </div>
          </div>
        </div>
      )}
      <MediaViewer
        open={photoViewerIndex !== null}
        onOpenChange={(open) => {
          if (!open) setPhotoViewerIndex(null);
        }}
        items={photos.map((photo) => ({
          id: photo.id,
          src: localPhotoDataUrl(photo),
          alt: photo.name,
          title: photo.name
        }))}
        startIndex={photoViewerIndex ?? 0}
        noun="Photo"
      />
      <p role="status" data-testid="m1-dictation-status" className="m1-sr-only">
        {dictationAnnouncement(dictationSnapshot) ?? ""}
        {dictationAnnouncement(dictationSnapshot) !== null && dictationSnapshot.sequence % 2 === 1
          ? "\u200B"
          : ""}
      </p>
    </form>
  );
}
