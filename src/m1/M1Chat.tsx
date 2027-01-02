import {
  Fragment,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ComponentProps,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode
} from "react";
import {
  ArrowDown,
  ChevronRight,
  CreditCard,
  LogOut,
  Monitor,
  MonitorSmartphone,
  Moon,
  RefreshCw,
  Settings,
  ShieldCheck,
  SquarePen,
  Sun
} from "lucide-react";
import { useOptionalTheme } from "@/contexts/ThemeContext";
import type { AuthPort, TokenProvider } from "@/ports/auth";
import type { FilePort } from "@/ports/file";
import type { OwnerSyncStatus } from "@evolu/common/local-first";
import type { NativeDeviceSignIn } from "@/adapters/native/m1DeviceSignIn";
import type { NativePasswordSignIn } from "@/adapters/native/m1PasswordSignIn";
import type { NativeOAuthSignIn } from "@/adapters/native/m1OAuthSignIn";
import { M1AuthGate } from "./M1AuthGate";
import {
  DeviceCertificateNotice,
  type DeviceCertificateNoticeConfig
} from "./DeviceCertificateNotice";
import { useM1Auth } from "./useM1Auth";
import {
  applyPendingReferral,
  captureReferralCodeFromUrl,
  claimReferralFromInput,
  pendingReferralCode,
  type ReferralClaimOutcome
} from "./referral/attribution";
import { ConnectorsPage } from "./connectors/ConnectorsPage";
import { HostsPage } from "./hosts/HostsPage";
import { markSshHostReady, sshHostReadinessKey } from "./hosts/sshReadiness";
import { currentDeviceLabel } from "./deviceLabel";
import { hasTauriRuntime } from "@/utils/platform";
import { summarizeVerificationReport, type DigestStorage } from "./attestation";
import { M1_CHAT_TIMEOUT_MS, M1_MODEL, M1_PROXY_URL } from "./config";
import {
  M1_MAX_STORED_CONVERSATIONS,
  M1_MAX_STORED_MESSAGES,
  clearConversationStore,
  conversationActivityAt,
  hasQuarantinedConversations,
  quarantineConversationDocument,
  readConversationStore,
  writeConversations,
  type ConversationRecord,
  type ConversationStorage,
  type ConversationStoreRead,
  type ProjectRecord
} from "./conversationStore";
import {
  ChatFailure,
  connectM1,
  fetchM1Models,
  streamM1Chat,
  type M1Connection,
  type sendM1Chat
} from "./inference";
import { disposeM1WorkspaceForUser } from "./evoluRuntime";
import type { AppendMessageOptions, ProjectRepository } from "./evoluConversations";
import type { MemoryRepository } from "./evoluMemory";
import { getMemoryEnabledSnapshot, subscribeMemoryEnabled } from "./memory/memoryEnabled";
import { memoryBlockForQuery, scheduleMemoryExtraction } from "./memory/chatMemory";
import {
  contextWindowFor,
  fallbackModels,
  modelFor,
  readModelPreference,
  writeModelPreference,
  type M1Model,
  type M1ModelListState
} from "./models";
import { redactForDisplay } from "./redact";
import {
  M1_QUEUE_SAVE_FAILURE,
  M1_QUEUE_SWITCH_NOTICE,
  appendQueued,
  removeQueued as removeQueuedFrom,
  type M1QueueState,
  type M1QueuedMessage
} from "./queue";
import {
  readThinkingPreference,
  thinkingRequest,
  writeThinkingPreference,
  type M1ThinkingChoice
} from "./thinking";
import { agentStartChoice, type AgentModelChoice } from "./agentStartChoice";
import {
  buildContextWithPhotos,
  branchConversation,
  createFork,
  createMessage,
  newConversation,
  newDeviceId,
  titleFromPrompt,
  type ContextMessage,
  type ContextPhoto,
  type Conversation,
  type Message
} from "./session";
import { describeCoreVerificationError, type CoreVerificationFailure } from "./coreProxy/errors";
import { buildReleaseFailureReport } from "./coreProxy/attestation";
import type { DigestAssertion } from "./coreProxy/client";
import { cachedMessagePhotos, loadMessagePhotos, type LocalPhoto } from "./photoStore";
import type { MessageAttachment } from "./attachments";
import type { M1PhotoDraft } from "./photos";
import {
  initialTrustState,
  trustBlockedByDigest,
  trustSurface,
  trustUnreachable,
  type TrustState,
  type TrustStatus,
  type TrustSurface
} from "./trustStatus";
import type { M1AdmissionLink } from "./connectivity";
import type { OfflineSessionStore } from "./offlineSession";
import {
  acceptObservedDigest,
  assertReportDigest,
  evaluateObservedDigest,
  readTrustPin,
  reportRelease
} from "./trustPin";
import { ExternalLinkPrompt } from "./ExternalLinkPrompt";
import type { DeviceSessionsPort } from "@/ports/sessions";
import { M1Composer } from "./M1Composer";
import { M1PermissionPicker } from "./M1PermissionPicker";
import {
  ExecutionDeviceControl,
  type ExecutionDeviceControlProps
} from "./remoteControl/DevicePicker";
import {
  combineAgentEventSources,
  parseSshHostList,
  RemoteControlPromptError,
  useChatControl,
  type ChatControlRuntime,
  type M1ChatControl
} from "./remoteControl";
import {
  RemoteRunNotice,
  RemoteRunSkeleton,
  remoteRunHeaderState,
  remoteRunNeedsStop,
  type RemoteRunHeaderState
} from "./remoteControl/RemoteRunStatus";
export type { M1ChatControl } from "./remoteControl";

/**
 * The event source for the live agent turn.
 *
 * A native shell reads Tauri's channels unless a test supplies its own source;
 * the control hub is an additional source, never a replacement. Combining
 * only the control source dropped local events (deltas, message, settled), so
 * the stored reply arrived from history while the live turn kept waiting for
 * a settle it never heard.
 */
export function chatLiveEventSource(
  native: boolean,
  nativeSource: AgentEventSource | undefined,
  controlSource: AgentEventSource | null,
  defaultNativeSource: () => AgentEventSource = tauriAgentEventSource
): AgentEventSource | undefined {
  const local = native ? (nativeSource ?? defaultNativeSource()) : null;
  if (local === null) return controlSource ?? undefined;
  return controlSource === null ? local : combineAgentEventSources(local, controlSource);
}

import { M1VoiceMode } from "./voice/M1VoiceMode";
import { M1VoicePhone } from "./voice/M1VoicePhone";
import {
  useM1VoiceLoop,
  voiceChatAvailable,
  VoiceTurnRefused,
  VOICE_TURN_PENDING,
  type M1VoiceDevices
} from "./voice/useM1VoiceLoop";
import type { VoiceLoopHandlers } from "./voiceLoop";
import {
  continuationCutNote,
  createVoiceCheckpointStore,
  withAgentCutNote,
  withCutNote,
  type VoiceSpeechCheckpoint
} from "./voice/continuation";
import { DeviceSessionsPanel } from "./DeviceSessionsSheet";
import { Sessions } from "./Sessions";
import { M1Sidebar } from "./M1Sidebar";
import {
  M1CommandPalette,
  type M1CommandAction,
  type ProjectSummary
} from "./overlays/M1CommandPalette";
import { M1HelpSheet } from "./overlays/M1HelpSheet";
import { M1SettingsPage } from "./settings/M1SettingsPage";
import {
  localBashPort,
  permissionModePort,
  webSearchPort,
  type PermissionMode
} from "./permissionMode";
import { M1PlanPage } from "./plan/M1PlanPage";
import {
  planNavigationState,
  proModelOffer,
  referralEntryEnabled,
  trialChannelFor,
  trialOfferEligible,
  usageNoticeState,
  type UsageNoticeState
} from "./plan/planFeatures";
import { useBillingOverview } from "./plan/useBillingOverview";
import type { BillingPort } from "@/ports/billing";
import {
  MAX_MODEL_HINT,
  MODEL_POLICY_MODEL_CHANGED,
  VOICE_PLAN_HINT,
  effectiveModelPolicy,
  modelsForPolicy,
  resolveEffectiveModel,
  type EffectiveModelPolicy
} from "./plan/modelPolicy";
import { readPreferences } from "./preferences";
import {
  settingsAnchorForTab,
  settingsTabFromAnchor,
  settingsTabsFor,
  visibleSettingsTab,
  type SettingsTab
} from "./settings/settingsTabs";
import {
  ensureSettingsEntry,
  leaveSettingsEntry,
  pushSettingsEntry,
  readSettingsEntry,
  registerSettingsOpener,
  replaceSettingsEntry,
  subscribeToSettingsRoute
} from "./settingsRoute";
import {
  ensurePlanEntry,
  leavePlanEntry,
  pushPlanEntry,
  readPlanEntry,
  replacePlanEntry,
  subscribeToPlanRoute
} from "./planRoute";
import { registerConversationOpener } from "./push/conversationEntry";
import { commandShortcutLabel, useM1CommandShortcut } from "./overlays/useM1CommandShortcut";
import { TrustReport } from "./TrustReport";
import { useAppViewportHeight, APP_HEIGHT_STYLE } from "./useAppViewportHeight";
import { useIsCompactLayout } from "./useIsCompactLayout";
import { APP_FOLDER_LOCATION, M1ChatHeader } from "./chat/M1ChatHeader";
import { ChatFilesSheet } from "./chat/ChatFilesSheet";
import { readFilesPanelWidth, writeFilesPanelWidth } from "./chat/filesPanelWidth";
import type { FilesCrumb } from "./chat/FilesBreadcrumb";
import { AgentPermissionCard, type AgentTraceStep } from "./chat/AgentTrace";
import { assignOrphanRows, mergeTraceRows, traceSteps } from "./chat/agentSteps";
import {
  AGENT_WORKSPACE_APPROVAL_REQUIRED,
  agentFailureCode,
  agentFailureMessage
} from "./agentFailure";
import {
  remoteHistory,
  type AgentRemoteCommands,
  type RemoteConnectOptions,
  type RemoteHistoryMessage
} from "./agentRemote";
import { RemoteRulesSheet } from "./RemoteRulesSheet";
import {
  clearRemoteTarget,
  type NativeRemoteTarget,
  type RemoteTarget,
  type RemoteTargets
} from "./remote/remoteTarget";
import {
  clearProjectRunTarget,
  effectiveRunTarget,
  migrateLegacyProjectRunTargets,
  projectRunTargetOf,
  readPendingLegacyProjectTargets,
  readProjectRunTargets,
  remoteTargetOf,
  resolveProjectRunTarget,
  setProjectRunTarget,
  type ProjectRunTargetRead,
  type ResolvedProjectRunTarget
} from "./remoteControl/projectRunTarget";
import { agentInstructionText } from "./agentInstructions";
import { systemInstruction } from "./instructions";
import { useAgentLiveRun } from "./agentLiveRun";
import { useAgentNotice } from "./agentNotice";
import { useAgentReceipts, type ShellReceipt } from "./agentReceipts";
import type { ThinkingPart } from "./messageThinking";
import { useToolCalls } from "./useToolCalls";
import type { AgentCommands } from "./agentCommands";
import type { AgentRealm } from "./agentSurface";
import type { M1Evolu, ToolCallRow } from "./evoluSchema";
import { tauriAgentEventSource, type AgentEventSource } from "./useAgentHistory";
import type { DeviceToolSpec } from "@/ports/deviceActionTools";
import { M1BranchOrigin, type M1BranchOriginProps } from "./chat/M1BranchOrigin";
import {
  M1BranchesSheet,
  type M1BranchesAncestor,
  type M1BranchesChat,
  type M1BranchesVersionGroup
} from "./chat/M1BranchesSheet";
import { M1DayDivider } from "./chat/M1DayDivider";
import { groupMessagesByDay } from "./chat/dayDivider";
import { M1EmptyState } from "./chat/M1EmptyState";
import { advanceStreamReveal } from "./streamReveal";
import { createStreamTextStore, type StreamTextStore } from "./streamTextStore";
import { ProjectHome, type ProjectFile, type ProjectFilesState } from "./project/ProjectHome";
import { ProjectPicker, type ProjectPickerRunTarget } from "./project/ProjectPicker";
import { shortDeviceId } from "./device";
import { projectNameFromFolder } from "./project/folderName";
import {
  clearProjectRoot,
  readProjectRoots,
  setProjectRoot,
  type ProjectRoots
} from "./projectWorkspace";
import type { FolderPickerPort } from "@/ports/folderPicker";
import {
  WORKSPACE_PREVIEW_TOO_LARGE,
  type WorkspaceEntry,
  type WorkspacePort,
  type WorkspacePreview
} from "@/ports/workspace";
import type { WorkspaceOpenPort } from "@/ports/workspaceOpen";
import { M1FailureNotice, M1TurnRecovery } from "./chat/M1Notice";
import { M1ReadAloudAnnouncer } from "./chat/M1ReadAloudAnnouncer";
import { serializeQuote, type M1Quote } from "./chat/quote";
import {
  M1AssistantMessage,
  M1AssistantPending,
  M1AssistantStreaming,
  M1UserMessage,
  type M1BranchControl
} from "./chat/M1Turn";
import { M1Button } from "./ui/M1Button";
import { WorkspaceResetBanner } from "./WorkspaceResetBanner";
import { useBackDismiss } from "./backLayers";
import { revealBranchNotice, revealBranchPoint } from "./chat/branchReveal";
import {
  BRANCH_ROOT,
  branchPath,
  chooseBranch,
  firstLine,
  hasBranchPoint,
  type BranchChoice,
  type BranchTurn
} from "./chat/branches";

const SIDEBAR_COLLAPSED_KEY = "cottage.m1.sidebar-collapsed";

/** Canonical run target in the project picker's shape, including host targets. */
function pickerTargetFromRun(
  run: ResolvedProjectRunTarget,
  localDeviceId: string
): ProjectPickerRunTarget {
  if (run.kind === "pending") {
    return {
      kind: "ssh",
      key:
        localDeviceId === "" ? `pending:${run.sshAlias}` : `ssh:${localDeviceId}:${run.sshAlias}`,
      alias: run.sshAlias,
      path: run.path,
      label: run.sshAlias
    };
  }
  const target = run.target;
  if (target.kind === "local") {
    return { kind: "local", key: "local", alias: null, path: null, label: "This device" };
  }
  if (target.kind === "host") {
    return {
      kind: "host",
      key: `host:${target.deviceId}`,
      alias: null,
      path: null,
      label: shortDeviceId(target.deviceId)
    };
  }
  if (target.kind === "ssh") {
    return {
      kind: "ssh",
      key: `ssh:${target.desktopDeviceId}:${target.sshAlias}`,
      alias: target.sshAlias,
      path: run.path,
      label: target.sshAlias
    };
  }
  return {
    kind: "invalid",
    key: `invalid:${target.stored}`,
    alias: null,
    path: null,
    label: "Unavailable device"
  };
}

/**
 * Whether a draft target can carry a project saved for another target. The
 * project menu filters with the same rule; a target switch that leaves the
 * chosen project behind clears it instead of sending it to a folder it does
 * not have.
 */
function draftTargetSupportsProject(
  draft: ProjectPickerRunTarget,
  target: ProjectPickerRunTarget | undefined
): boolean {
  if (draft.kind === "invalid") return false;
  if (draft.kind === "local") return target === undefined || target.kind === "local";
  if (target === undefined) return false;
  if (draft.kind === "host") return target.kind === "host" && target.key === draft.key;
  return (
    target.kind === "ssh" &&
    (target.key === draft.key ||
      (draft.alias !== null && draft.alias !== undefined && target.alias === draft.alias))
  );
}

const BUSY_ACTION_NOTICE =
  "A reply is still arriving. Stop it or wait before changing conversations.";
/**
 * Agent copy. A rejection reuses the transcript's failure note, so there is no
 * second error system here; these only name what happened.
 */
const AGENT_STOPPED = "The reply is saved as far as it got.";
const AGENT_PERMISSION_FAILED = "The answer didn't reach Cottage. Try again.";
/**
 * The device list refused one more name. The answer still reached the agent,
 * so the card closes and the note says what the device did instead.
 */
const AGENT_PERMISSION_GRANTS_FULL = "agent-grants-full";
const AGENT_PERMISSION_ONCE_ONLY = "Approved once";
/** A run that reported a code this build does not know had already started. */
const AGENT_RUN_STOPPED = "Cottage stopped before it could finish. Try again.";
/**
 * The remote helper lost the session it was running. One reconnect with the
 * same history gets the turn back; a second loss is a failure like any other.
 */
const AGENT_REMOTE_SESSION_GONE = "agent-remote-session-gone";
/** The helper has no entry for this conversation at all, so it is just as stale. */
const AGENT_NOT_STARTED = "agent-not-started";
/**
 * The helper refused a prompt it already had a session for. It is a rejection
 * like a local refusal, so it shows the same note and leaves the transcript.
 */
const AGENT_REMOTE_PROMPT_REFUSED = "agent-remote-prompt";

/**
 * Whether a refusal means the session this device holds is gone: the helper
 * dropped it (`agent-remote-session-gone`) or never had that entry
 * (`agent-not-started`). Either way the map entry is stale, and the next send
 * must open a new session instead of asking the same dead one again.
 */
function isStaleRemoteSession(error: unknown): boolean {
  const code = agentFailureCode(error);
  return code === AGENT_REMOTE_SESSION_GONE || code === AGENT_NOT_STARTED;
}
/** How long a freshly synced prompt waits before it can be called unanswered. */
const HOST_TURN_RECOVERY_GRACE_MS = 1_500;
/** How often a host rechecks whether the runtime already picked up the prompt. */
const HOST_TURN_STATUS_POLL_MS = 250;
/** A prompt older than this is restored history, not one arriving from sync. */
const HOST_TURN_RECENT_PROMPT_MS = 15_000;
/** How long a stopped run may go without settling before the panel lets go. */
const AGENT_STOP_WATCHDOG_MS = 10_000;
/**
 * A changed model ends the session the last reply came from, so a run that was
 * still answering is stopped with it. That is said once, plainly: the reply the
 * person watched stop is saved as far as it got, and the next one is answered
 * by the model the composer now names.
 */
const AGENT_MODEL_CHANGED =
  "The model changed, so that reply stopped where it was. This one answers with the model shown.";
/** Stable empties, so a trace-free turn does not allocate on every render. */
const NO_TRACE_ROWS: readonly ToolCallRow[] = [];
const NO_TRACE_STEPS: readonly AgentTraceStep[] = [];
/** Refusals before a branch is written; nothing is written and nothing moves. */
const BRANCH_CHAT_CAP_NOTICE = `You have ${M1_MAX_STORED_CONVERSATIONS} threads, the most this version keeps. Delete one to branch.`;
const BRANCH_MESSAGE_CAP_NOTICE = `This thread is too long to branch. The limit is ${M1_MAX_STORED_MESSAGES} messages.`;
const BRANCH_STORE_FAILURE = "The branch couldn't be created.";
const BRANCH_ANNOUNCEMENT = "Branched to a new thread";
/** The failure note's label; the sentence above is the reason. */
const BRANCH_FAILURE_TITLE = "Not branched";
const systemNow = () => new Date();

/** How one shell receipt reads in its compact row. */
const RECEIPT_DECISION_LABELS: Record<ShellReceipt["decision"], string> = {
  allow: "allowed",
  modeApproved: "auto-approved",
  askApproved: "approved",
  askRejected: "not approved",
  denied: "denied",
  error: "error"
};

/** A command, flattened and cut so the row stays one line. The cut counts
 * code points, so a surrogate pair or emoji is never split. */
function receiptCommandLabel(command: string): string {
  const flat = command.replace(/\s+/g, " ").trim();
  const points = Array.from(flat);
  return points.length <= 80 ? flat : `${points.slice(0, 79).join("")}…`;
}

function receiptLine(receipt: ShellReceipt): string {
  const parts = [
    ...(receipt.remoteAlias === undefined ? [] : [`remote ${receipt.remoteAlias}`]),
    receiptCommandLabel(receipt.command),
    RECEIPT_DECISION_LABELS[receipt.decision],
    receipt.matchedRule ?? "no rule",
    receipt.sandboxKind,
    receipt.exitCode === null ? "no exit" : `exit ${receipt.exitCode}`,
    `${Math.round(receipt.durationMs)} ms`
  ];
  if (receipt.truncated) parts.push("truncated");
  if (receipt.cancelled) parts.push("cancelled");
  return parts.join(" · ");
}

/**
 * How many conversations may hold a draft at once.
 *
 * A draft is free text held in memory, so it needs a bound the way the stored
 * transcript does: without one, every conversation the account opens in a
 * session would keep its half-written message forever. The least recently
 * typed draft is the one dropped at the cap, and dropping it is reported —
 * losing someone's words in silence is the defect this replaces.
 */
export const M1_MAX_KEPT_DRAFTS = 10;

/** The draft key for a chat that has no stored conversation yet. */
const NEW_CHAT_DRAFT_KEY = "new-chat";

function draftKeyOf(conversationId: string | null | undefined): string {
  return conversationId ?? NEW_CHAT_DRAFT_KEY;
}

/**
 * What to call the conversation a discarded draft belonged to, resolved from
 * the records the shell already holds. An id is never shown.
 */
function draftOwnerLabel(key: string, records: readonly ConversationRecord[]): string {
  if (key === NEW_CHAT_DRAFT_KEY) return "the new thread";
  const record = records.find((item) => item.id === key);
  const title = record?.title.trim() ?? "";
  return title === "" ? "another conversation" : `“${title}”`;
}

/** Names the bound and what it cost, so the loss is never silent. */
function draftDiscardedNotice(
  dropped: readonly string[],
  records: readonly ConversationRecord[]
): string {
  const labels = dropped.map((key) => draftOwnerLabel(key, records));
  const kept = `Drafts are kept for the ${M1_MAX_KEPT_DRAFTS} most recently used conversations`;
  return labels.length === 1
    ? `${kept}, so the draft in ${labels[0]} was discarded.`
    : `${kept}, so the drafts in ${labels.join(", ")} were discarded.`;
}

/**
 * Draft text per conversation, in memory only.
 *
 * A draft is not a message: nothing here touches Evolu or storage, and nothing
 * survives a reload. Writes are ordered, so the map's bound follows the
 * conversations that are actually being written in rather than the order they
 * happen to have been opened.
 */
class M1DraftStore {
  private readonly texts = new Map<string, string>();
  private readonly listeners = new Set<() => void>();

  /** The `useSyncExternalStore` subscription; stable for the store's lifetime. */
  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  read(key: string): string {
    return this.texts.get(key) ?? "";
  }

  /** Records the text and returns the keys this write pushed out of the map. */
  write(key: string, text: string): readonly string[] {
    this.texts.delete(key);
    if (text !== "") this.texts.set(key, text);
    const dropped: string[] = [];
    while (this.texts.size > M1_MAX_KEPT_DRAFTS) {
      const oldest = this.texts.keys().next();
      if (oldest.done === true) break;
      this.texts.delete(oldest.value);
      dropped.push(oldest.value);
    }
    this.emit();
    return dropped;
  }

  /** Removes one draft and returns its text, so the caller can report the loss. */
  take(key: string): string {
    const text = this.read(key);
    this.texts.delete(key);
    this.emit();
    return text;
  }

  /**
   * Removes every draft that belongs to a stored conversation. A draft in a chat
   * that was never saved belongs to no conversation, so clearing the transcript
   * leaves it alone.
   */
  clearStored(): readonly string[] {
    const held: string[] = [];
    for (const key of [...this.texts.keys()]) {
      if (key === NEW_CHAT_DRAFT_KEY) continue;
      held.push(key);
      this.texts.delete(key);
    }
    this.emit();
    return held;
  }

  /** Removes every draft, including the one in a chat that was never saved. */
  clear(): void {
    this.texts.clear();
    this.emit();
  }

  private emit(): void {
    for (const listener of [...this.listeners]) listener();
  }
}

/**
 * What `commitReply` did with the text it was given: `saved` carries the
 * committed message so the caller can keep building the next turn's context
 * without waiting for a re-render.
 */
type ReplyCommit =
  | { readonly outcome: "saved"; readonly message: Message }
  | { readonly outcome: "empty" | "failed"; readonly message: null };

/**
 * The note under the transcript: the label and the reason, written together
 * where the failure happens.
 *
 * They are one value on purpose. The label used to be derived from the last
 * attempt `dispatch` started, held in a flag of its own, so a failure raised
 * outside an attempt — a store that would not save the prompt, fork the edit,
 * save the reply, or remove the interrupted turn — inherited the label of
 * whatever had run before it: after one failed regenerate, an unrelated edit
 * failure was titled "Regenerate failed". A Stop was mislabelled for the same
 * reason, because the title came from the attempt rather than from what
 * happened. A note cannot inherit a label it does not carry.
 */
interface M1FailureNote {
  /** The 11px label above the reason. */
  readonly title: string;
  /** The reason, at the body step. */
  readonly message: string;
  /**
   * A local saved-project start refused because this process has not approved
   * that folder yet. Recovery opens the native picker instead of retrying the
   * same unapproved folder.
   */
  readonly workspaceApprovalRequired?: boolean;
}

/**
 * How one turn is dispatched. The defaults are the ordinary send; a regenerate
 * is the same request with its reply stored as a sibling.
 */
interface M1DispatchOptions {
  /**
   * Store the reply as a fork of the answer it replaces rather than as the
   * continuation of its prompt: same parent, so the two answers share one
   * branch point and the older one is kept. Regenerate is the only caller.
   */
  readonly fork?: boolean;
  /** The reply as stored, before the turn settles. */
  readonly onCommitted?: (message: Message) => void;
  /**
   * The thinking level this attempt carries. A queued turn supplies the choice
   * it was queued with; every direct send, retry, edit, and regenerate uses the
   * control's current choice.
   */
  readonly thinking?: M1ThinkingChoice;
  /**
   * Receives each delta as it arrives, beside the screen. A hands-free turn
   * speaks the reply while it streams; every other caller omits this, and the
   * stream is exactly what it was.
   */
  readonly onDelta?: (delta: string) => void;
  /**
   * Ephemeral system note for this request only: the previous reply was cut
   * short and the user heard only its prefix. Never stored in the transcript.
   */
  readonly cutNote?: string;
}

/** Longest frame step the pacer will integrate after a hidden/stalled tab. */
const STREAM_REVEAL_MAX_FRAME_MS = 64;
/** Keep in step with the word entrance animation in `m1.css`. */
const STREAM_WORD_FADE_MS = 120;

/** The same check the stylesheet's reduced-motion block makes. */
function streamRevealReducedMotion(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches
  );
}

/**
 * The composer column's gutter, shared by a thread's dock and the start screen.
 *
 * At `m1-wide` both fields carry a 0.625rem right inset, so they sit 5px left of
 * the reading text at a 16px root. That is a deliberate optical inset, not a
 * scrollbar correction: the overlay build has no scrollbar width. The caps are
 * rem-based too — `calc(816px - 3rem)` at `md` — so the field keeps the dock's
 * inner width at every root size, not only at 16px. The start screen carries the
 * same offset, so the first send changes what sits above the field, not where
 * the field is.
 */
const M1_COMPOSER_GUTTER = "m1-wide:pr-2.5";

/** Coalesce to the next paint; a timer stands in when there is no DOM. */
function nextFrame(callback: () => void): () => void {
  if (typeof requestAnimationFrame === "function") {
    const id = requestAnimationFrame(callback);
    return () => cancelAnimationFrame(id);
  }
  const id = setTimeout(callback, 16);
  return () => clearTimeout(id);
}

type LiveStreamingReplyProps = Omit<ComponentProps<typeof M1AssistantStreaming>, "text"> & {
  store: StreamTextStore;
};

/**
 * The only subscriber that repaints on every paced frame. It renders the live
 * Markdown leaf alone, so the transcript, header and composer behind it stay
 * put while the reply reveals.
 */
function M1LiveStreamingReply({ store, ...props }: LiveStreamingReplyProps) {
  const text = useSyncExternalStore(store.subscribe, store.getText, store.getText);
  return <M1AssistantStreaming {...props} text={text} />;
}

/** The two transient overlays. Settings is a route, not a sheet. */
type M1Overlay = "palette" | "help" | null;

function readSidebarCollapsed(): boolean {
  try {
    if (typeof window === "undefined") return false;
    return window.localStorage.getItem(SIDEBAR_COLLAPSED_KEY) === "true";
  } catch {
    return false;
  }
}

function persistSidebarCollapsed(collapsed: boolean): void {
  try {
    if (typeof window === "undefined") return;
    window.localStorage.setItem(SIDEBAR_COLLAPSED_KEY, String(collapsed));
  } catch {
    // A blocked localStorage must not break the shell.
  }
}

function closeConnection(connection: M1Connection | null): void {
  if (connection) void connection.client.close();
}

function browserStorage(): Storage | null {
  try {
    return typeof window === "undefined" ? null : window.localStorage;
  } catch {
    return null;
  }
}

/** Shown above the composer when no pin can be stored, so it is never silent. */
const DIGEST_UNSTORED_NOTICE =
  "This browser can't remember the security fingerprint of the AI service, so a change to its software can't be detected here. Allow site storage to turn this check on.";

/**
 * The host a pin is scoped to: the router the client verified, else the host
 * the report names. Empty means neither is known, which fails closed.
 */
function pinHostOf(trust: TrustState): string {
  const host = trust.connection?.host ?? trust.summary?.host ?? "";
  return host.trim();
}

function formatTimeout(ms: number): string {
  if (ms < 1_000) return "less than a second";
  const seconds = Math.round(ms / 1_000);
  return seconds === 1 ? "1 second" : `${seconds} seconds`;
}

/** A conversation's name as the surfaces print it. */
function conversationName(record: ConversationRecord): string {
  return record.title.trim() === "" ? "Untitled" : record.title;
}

/**
 * The text the header's copy control writes: the conversation as the reader
 * is looking at it, which is one path through the branch tree, never every
 * sibling woven together.
 */
function conversationTranscript(
  conversation: Conversation | null,
  messages: readonly Message[]
): string {
  if (conversation === null) return "";
  const text = messages.map((message) => message.text).filter((part) => part.trim() !== "");
  return [conversation.title.trim(), ...text]
    .filter((part) => part !== "")
    .join("\n\n")
    .trim();
}

/**
 * The day folio was previously pulled into the desktop margin so it could lean
 * on the transcript's vertical rule. That rule is gone, so the divider keeps its
 * own rules and spans the column at every width.
 */
function TranscriptDayDivider({ label }: { label: string }) {
  return <M1DayDivider label={label} />;
}

/**
 * One exchange is a prompt and the reply it received. Grouping the transcript
 * before it is drawn is what lets one container gap state the rhythm once: the
 * exchange stacks its two turns 16px apart, and the day stacks its exchanges
 * 32px apart. A turn that spaced itself would need an exception at the first
 * position of every day, which is exactly what made the old margins disagree.
 *
 * A prompt always opens a new exchange, and an exchange holds at most two
 * turns. Two replies in a row are two exchanges even when no prompt separates
 * them (a stored or damaged chain, or a reply whose prompt was removed), so a
 * reply is never glued to another reply. A reply with no prompt above it is
 * simply the first turn of its own exchange.
 */
export function groupIntoExchanges(messages: readonly Message[]): readonly (readonly Message[])[] {
  const exchanges: Message[][] = [];
  for (const message of messages) {
    const current = exchanges[exchanges.length - 1];
    const opensExchange =
      current === undefined ||
      current.length > 1 ||
      message.role === "user" ||
      current[0]?.role === "assistant";
    if (opensExchange) {
      exchanges.push([message]);
    } else {
      current.push(message);
    }
  }
  return exchanges;
}

function hydrationNoticeFor(hydration: ConversationStoreRead): string | null {
  if (hydration.status === "unavailable") {
    return "Browser storage is unavailable. New messages stay in memory and will be lost on reload.";
  }
  if (hydration.status === "unreadable" && hydration.reason === "storage") {
    return "Your saved threads couldn't be opened. New messages stay in memory and will be lost on reload.";
  }
  if (hydration.status === "unreadable") {
    return "Your saved threads couldn't be opened. The existing document was left untouched.";
  }
  if (hydration.status === "unsupported") {
    return "Stored conversations use an unsupported version. The existing document was left untouched.";
  }
  if (hydration.status === "partial") {
    return "Stored conversations contain invalid or oversized entries. The existing document was left untouched.";
  }
  return null;
}

function quarantineNoticeFor(
  hydration: Extract<ConversationStoreRead, { status: "unreadable" | "unsupported" | "partial" }>
): string {
  if (hydration.status === "partial") {
    return "Stored conversations contained invalid or oversized entries. A copy was set aside; only valid, most recent data was loaded.";
  }
  if (hydration.status === "unsupported") {
    return "Stored conversations use an unsupported version. A copy was set aside; this view starts empty.";
  }
  return "Your saved threads couldn't be opened. A copy was set aside; this view starts empty.";
}

function hydrationTruncation(hydration: ConversationStoreRead): {
  conversations: boolean;
  messages: boolean;
} {
  const issues = hydration.status === "partial" ? hydration.issues : null;
  return {
    conversations: issues?.truncatedConversations ?? false,
    messages: issues?.truncatedMessages ?? false
  };
}

type AppendMessage = (
  conversation: Conversation,
  message: Message,
  options?: AppendMessageOptions
) => Promise<void> | void;
type RemoveMessage = (conversationId: string, messageId: string) => Promise<void> | void;

/** One mounted chat panel. Background slots keep a reply streaming across a switch. */
type ChatSlot = {
  readonly key: number;
  readonly conversationId: string | null;
  readonly foreground: boolean;
  readonly busy: boolean;
  readonly queued: number;
};

/**
 * Active-view values captured while a panel is on screen. A panel moved to the
 * background keeps the runtime and target it started with, so its stream keeps
 * committing to the conversation that began it.
 */
type ChatSlotEnvironment = {
  readonly controlRuntime: ChatControlRuntime | null;
  readonly runTargetBlocker: string | null;
  readonly runTargetActive: boolean;
  readonly draftTarget: ProjectPickerRunTarget | null;
  readonly workspaceRoot: string | null;
  readonly remoteTarget: NativeRemoteTarget | null;
  readonly projectInstructions: string | null;
};

const IGNORE_EXTERNAL_ERROR = (): void => {};
const IGNORE_BRANCHES_OPEN_CHANGE = (_open: boolean): void => {
  void _open;
};

type ChatSlotController = {
  readonly onBusyChange: (busy: boolean) => void;
  readonly onQueueChange: (count: number) => void;
  readonly onAppend: AppendMessage;
  readonly onDraftChange: (text: string) => void;
  readonly onStopReady: (stop: (() => void) | null) => void;
  readonly onStopReadyBackground: (stop: (() => void) | null) => void;
  readonly onTranscriptChange: (transcript: string) => void;
  readonly onTranscriptChangeBackground: (transcript: string) => void;
};

/**
 * The native agent this chat can drive. Present only where the runtime runs, so
 * the browser keeps the ordinary chat path with no branch to miss.
 */
export interface M1ChatAgent {
  readonly commands: AgentCommands;
  readonly realm: AgentRealm;
  /** The phone's tool manifest; a desktop start passes none. */
  readonly deviceTools?: readonly DeviceToolSpec[];
  /** The store the trace reads. */
  readonly evolu: M1Evolu;
  /**
   * The commands that drive an agent on another host. Absent where this shell
   * cannot reach one, so the chat keeps the local path with no branch to miss.
   */
  readonly remote?: AgentRemoteCommands;
  /**
   * Test seam: the live event source. Production reads the Tauri channels.
   */
  readonly source?: AgentEventSource;
}

/**
 * One open remote session for a conversation.
 *
 * A remote helper has no status call, so this map is the only record of which
 * conversations already run somewhere. It is owned above the panel because the
 * panel remounts on every re-verification. The history a reconnect needs is
 * read from the transcript at that moment, never kept here: a snapshot from the
 * first connect would drop every turn since.
 */
export interface RemoteLiveSession {
  readonly sessionId: string;
}

/** The map the shell owns and the panel reads, one live session per conversation. */
export interface RemoteSessionMap {
  current: Map<string, RemoteLiveSession>;
}

/**
 * One hands-free turn listening to the agent run it started.
 *
 * The run has no stream the `send` call returns with: its text arrives as
 * `agent://delta` events and its end as `agent://settled`. This is the only
 * handle those events have on the voice loop.
 */
interface AgentVoiceTurn {
  readonly handlers: VoiceLoopHandlers;
  /**
   * Set when this turn's prompt is dispatched. An event that arrived before it
   * belongs to the run before this one, and is dropped.
   */
  started: boolean;
  /** Set when the turn ended, so a late event writes nothing. */
  ended: boolean;
}

/** The taps one streamed reply reports through, for a queued spoken turn. */
interface VoiceReplyTap {
  readonly onDelta: (delta: string) => void;
  readonly onDone: () => void;
  /** The previous reply's cut checkpoint, when this turn follows a cut. */
  readonly cutShort?: VoiceSpeechCheckpoint;
}

/**
 * Why a spoken turn was refused before anything was sent. A prompt still
 * waiting for its reply is the common one, and it is not a failure.
 */
function voiceRefusal(unanswered: boolean): Error {
  if (unanswered) return new VoiceTurnRefused(VOICE_TURN_PENDING);
  return new Error("the thread did not accept the spoken turn");
}

function ChatPanel({
  connection,
  agent: nativeAgent,
  controlRuntime,
  executionDevice = null,
  runTargetBlocker = null,
  runTargetActive = false,
  projectTargets,
  draftTarget = null,
  memoryRepository,
  memorySend,
  model,
  models,
  modelsState,
  onSelectModel,
  onRequestModels,
  onOpenPlans,
  proModelHint,
  modelPolicy,
  modelNotice,
  modelError,
  voiceLocked,
  voiceLockedHint,
  onUsageDenied,
  streamChat,
  getToken,
  cacheSecret,
  digestGuard,
  digestNotice,
  onTrustLost,
  onDigestBlocked,
  onVerified,
  onUnauthenticated,
  onEntitlementRequired,
  conversation,
  workspaceRoot,
  remoteTarget,
  localDeviceId,
  remoteSessions,
  projectInstructions,
  messages,
  drafts,
  draftKey,
  onDraftChange,
  draftNotice,
  trustStatus,
  trustSurface: surface,
  trustBlocked,
  trustOpen,
  notice,
  liveSession,
  offline,
  voiceChat,
  voiceDevices,
  externalError,
  timeoutMs,
  now,
  writeText,
  processPhoto,
  onAppendMessage,
  onRemoveMessage,
  onToggleTrust,
  onRetryTrust,
  onAcceptTrust,
  onOpenTrustDetails,
  onBusyChange,
  onQueueChange,
  onStopReady,
  onTranscriptChange,
  onDismissExternalError,
  records,
  missingOrigin,
  branchesOpen,
  onBranchesOpenChange,
  onWriteBranch,
  onNavigateBranch,
  onOpenConversation,
  chatCapApplies,
  projects,
  canChooseFolder,
  canCreateProject,
  pickerNotice,
  projectRoots,
  onSelectNewChatProject,
  onAssignConversationProject,
  onChooseProjectFolder,
  onPickProjectFolder,
  onReapproveProjectFolder,
  onCreateNewChatProject,
  newChatProject,
  compact,
  background = false,
  readOnly = false
}: {
  connection: M1Connection | null;
  /** The native agent, or null in the browser. Null keeps every path unchanged. */
  agent: M1ChatAgent | null;
  /** Remote-control picker and prompt runtime, or null when no control shell is wired. */
  controlRuntime: ChatControlRuntime | null;
  /** Header execution device control, reused by the new-chat tray below the composer. */
  executionDevice?: ExecutionDeviceControlProps | null;
  /** Why the canonical run target cannot run a turn here, or null. Blocks local fallback. */
  runTargetBlocker?: string | null;
  /** True when the view's effective run target is not this device. */
  runTargetActive?: boolean;
  /** Canonical targets per project for the new-chat project picker. */
  projectTargets?: Readonly<Record<string, ProjectPickerRunTarget>>;
  /** Canonical effective target for the draft, including host targets. */
  draftTarget?: ProjectPickerRunTarget | null;
  /** Runtime memory repository, or null when history is local-only. */
  memoryRepository: MemoryRepository | null;
  /** Test seam for the memory extraction request; defaults to `sendM1Chat`. */
  memorySend?: typeof sendM1Chat;
  /** The model a new conversation is created with. */
  model: string;
  /** The catalog the composer offers, and the state of its last read. */
  models: readonly M1Model[];
  modelsState: M1ModelListState;
  /** Saves a choice for this conversation and the next new one; rejects when it cannot. */
  onSelectModel: (modelId: string) => Promise<void>;
  /** Reads the catalog when the picker opens, or again when it is asked to retry. */
  onRequestModels: (force?: boolean) => void;
  /** Opens the Plan page from the model list. */
  onOpenPlans?: (trigger?: HTMLButtonElement | null) => void;
  /** Quiet inline note for Pro-only models in the model list. */
  proModelHint?: string | null;
  /** Effective model policy for this account. */
  modelPolicy: EffectiveModelPolicy;
  /** Non-blocking model notice when the policy loads or the model changed. */
  modelNotice: string | null;
  /** Blocking configuration error when no allowed model exists. */
  modelError: string | null;
  /** Whether voice mode and read-aloud are locked by plan or loading state. */
  voiceLocked: boolean;
  /** Pro plan hint shown on locked voice controls. */
  voiceLockedHint: string | null;
  /** Refreshes billing and raises the usage notice after a usage denial. */
  onUsageDenied: () => void;
  streamChat: typeof streamM1Chat;
  getToken: TokenProvider;
  /** Tinfoil prompt-cache namespace. Absent falls back to the SDK default. */
  cacheSecret?: string;
  /** Checked against the report each send verifies under. */
  digestGuard: DigestAssertion;
  /** Shown above the composer when this browser cannot store the pin. */
  digestNotice: string | null;
  onTrustLost: (error: unknown, requestStarted: boolean) => void;
  onDigestBlocked: (failure: ChatFailure) => void;
  /** Refreshes the verified-at facts from the report a successful send used. */
  onVerified: () => void;
  onUnauthenticated: () => void;
  onEntitlementRequired: () => void;
  conversation: ConversationRecord | null;
  /**
   * The folder a new session for this conversation's project runs in, or null
   * for the app-managed workspace. An already-running session keeps its own.
   */
  workspaceRoot: string | null;
  /**
   * The host this view's project runs its agent sessions on, or null when they
   * run here. A remote target changes the send path, never the chat stream.
   */
  remoteTarget: NativeRemoteTarget | null;
  /** This install's device id, used to record an SSH host whose helper connected. */
  localDeviceId: string;
  /**
   * The open remote session per conversation. The shell owns it because this
   * panel remounts on every re-verification, and a session outlives that.
   */
  remoteSessions: RemoteSessionMap;
  /**
   * Saves the host and folder picked for this view's project. False means the
   * device refused the write, and the picker stays open to say so.
   */
  /** Forgets the saved target, so the next session runs on this device. */
  /**
   * This conversation's project instructions, or null when it has none or no
   * project. A new session appends them under the app's own instruction; an
   * already-running session keeps the prompt it started with.
   */
  projectInstructions: string | null;
  messages: readonly Message[];
  /**
   * The shell's draft store. It lives above the panel because the panel is
   * keyed on the verified connection and remounts on every re-verification: a
   * draft must not be part of what goes with it.
   */
  drafts: M1DraftStore;
  /** The conversation the draft belongs to, or the new-chat key. */
  draftKey: string;
  onDraftChange: (text: string) => void;
  /** Set when the draft bound discarded another conversation's text. */
  draftNotice: string | null;
  trustStatus: TrustStatus;
  /** The one line's copy, derived by the shell from the whole trust state. */
  trustSurface: TrustSurface;
  /** A changed or unreadable digest: sending is off even though the report passed. */
  trustBlocked: boolean;
  trustOpen: boolean;
  /**
   * The one composer notice. It is presentational: the send's disabled state
   * comes from `trustStatus` and `liveSession`, never from this node.
   */
  notice: ReactNode;
  /** False when the identity was restored from cache; sending needs a live session. */
  liveSession: boolean;
  /** The platform reports no network. Sending needs a reachable router. */
  offline: boolean;
  /** Whether this build ships voice mode; the composer's entry control follows it. */
  voiceChat: boolean;
  /** Test seam: the devices voice mode listens and speaks through. */
  voiceDevices?: M1VoiceDevices;
  externalError: string | null;
  timeoutMs: number;
  now: Date;
  /** Test seam for message and conversation copy. */
  writeText?: (text: string) => Promise<void>;
  /** Test seam for browser photo normalization. */
  processPhoto?: (file: File) => Promise<M1PhotoDraft>;
  onAppendMessage: AppendMessage;
  onRemoveMessage: RemoveMessage;
  onToggleTrust: () => void;
  onRetryTrust: () => void;
  onAcceptTrust: () => void;
  onOpenTrustDetails: () => void;
  onBusyChange: (busy: boolean) => void;
  /** Lets the shell refuse a conversation change that would drop the queue. */
  onQueueChange: (count: number) => void;
  /** Lets the shell's sidebar stop the same request the composer stops. */
  onStopReady: (stop: (() => void) | null) => void;
  /**
   * The transcript on screen, for the header's copy control. It travels up
   * because the active branch is the panel's view state, and copying the whole
   * tree would interleave every sibling into one file.
   */
  onTranscriptChange: (transcript: string) => void;
  onDismissExternalError: () => void;
  /** Every live conversation, for branch counts, the caption, and the panel. */
  records: readonly ConversationRecord[];
  /**
   * Why a fork origin is not on screen. A local-only store has no sync, so a
   * missing row there was deleted; a synced store may simply not have it yet.
   */
  missingOrigin: "deleted" | "absent";
  /** The Branches panel is open. The shell owns the header trigger. */
  branchesOpen: boolean;
  onBranchesOpenChange: (open: boolean) => void;
  /** Writes a whole branch, conversation and copied turns. */
  onWriteBranch: (branch: ConversationRecord) => Promise<void>;
  /** Opens a new chat after its write resolved. False when the shell refused. */
  onNavigateBranch: (conversationId: string) => boolean;
  /** Opens another conversation from a caption or the panel. False when refused. */
  onOpenConversation: (conversationId: string) => boolean;
  /**
   * True only where the store truncates conversations. The legacy document
   * keeps the newest 50 rows, so a branch could be written and then dropped;
   * Evolu does not truncate, so the cap is not a reason to refuse there.
   */
  chatCapApplies: boolean;
  /**
   * The project a new conversation will be filed into, or null for an
   * ungrouped draft. Only meaningful while `conversation` is null; the shell
   * clears it once the first turn creates the row.
   */
  newChatProject: ProjectRecord | null;
  /** Live projects, newest first, for the picker above the start composer. */
  projects: readonly ProjectRecord[];
  /** True where the shell can open a native folder dialog. */
  canChooseFolder: boolean;
  /** True where the shell can create a project from the picker. */
  canCreateProject: boolean;
  /** A refused folder action, said under the picker. */
  pickerNotice: string | null;
  /** Saved local folder per project on this device. */
  projectRoots: Readonly<Record<string, string>>;
  /** Files the draft into a project, or clears it with null. */
  onSelectNewChatProject: (projectId: string | null) => void;
  /** Files an existing thread into a project, or clears its filing with null. */
  onAssignConversationProject: (conversationId: string, projectId: string | null) => void;
  /** Asks for a folder and creates the project that will run in it. */
  onChooseProjectFolder: () => void;
  /** Asks for a folder for the create dialog, without creating anything yet. */
  onPickProjectFolder?: () => Promise<string | null>;
  /**
   * Re-picks the active project's folder after this process refused its saved
   * root, saves the canonical choice, and returns it for the retried start.
   */
  onReapproveProjectFolder?: () => Promise<string | null>;
  /** Creates a named project, optionally rooted in a folder, and selects it. */
  onCreateNewChatProject: (name: string, folder: string | null) => Promise<string | null>;
  /**
   * The viewport is a phone's. Voice mode is a full screen there and an orb
   * above the composer everywhere else, and the panel is where the mode already
   * lives, so the shape arrives as a prop rather than a second matchMedia.
   */
  compact: boolean;
  /** Hidden slot kept alive while another thread is on screen. */
  background?: boolean;
  /** Workspace reset elsewhere: block all writing while keeping history readable. */
  readOnly?: boolean;
}) {
  /**
   * The draft comes straight from the shell's store, so a conversation switch,
   * a re-verification remount, and a keystroke all resolve to the same text for
   * this key. Subscribing here rather than in the shell keeps a keystroke's
   * repaint inside the composer and its conversation.
   */
  const draft = useSyncExternalStore(drafts.subscribe, () => drafts.read(draftKey));
  const draftRef = useRef(draft);
  draftRef.current = draft;
  /**
   * The model this screen is about: the conversation's own model once it
   * exists, and the shell's default for the next new conversation before that.
   * A send reads `active.model` from the same conversation, so the colophon and
   * the model control cannot name a different model than the request carries.
   */
  const activeModel =
    conversation?.model !== undefined &&
    modelPolicy.isAllowed(conversation.model) &&
    (modelsState !== "ready" || models.some((entry) => entry.id === conversation.model))
      ? conversation.model
      : model;
  const conversationModelChanged =
    conversation?.model !== undefined && conversation.model !== activeModel;
  const modelNoticeText =
    modelNotice ??
    (conversationModelChanged
      ? `${MODEL_POLICY_MODEL_CHANGED} Using ${modelFor(models, activeModel).name}.`
      : null);
  const maxModelHint =
    modelPolicy.status === "ready" &&
    modelPolicy.entries.some((entry) => entry.minPlan === "max" && modelPolicy.isLocked(entry.id))
      ? MAX_MODEL_HINT
      : null;
  /**
   * The local memory toggle as render state, so a change refreshes the send
   * context callback. Retrieval still reads the live flag at call time, so a
   * stale closure can never serve the previous value.
   */
  const subscribeMemory = useCallback(
    (listener: () => void) => subscribeMemoryEnabled(listener),
    []
  );
  const memoryEnabled = useSyncExternalStore(subscribeMemory, () => getMemoryEnabledSnapshot());
  /**
   * Retrieval for an agent prompt: the headed block for the current memories,
   * or "" when off or there are no memories. Selected ids are marked used best effort.
   */
  const memoryInstructionFor = useCallback(
    (query: string): string => {
      if (memoryRepository === null || !getMemoryEnabledSnapshot()) return "";
      const memories = memoryRepository.getSnapshot();
      if (memories.length === 0) return "";
      const picked = memoryBlockForQuery(query, memories);
      if (picked.ids.length > 0) {
        void memoryRepository.markUsed(picked.ids).catch(() => {});
      }
      return picked.block;
    },
    [memoryRepository]
  );
  /**
   * The remote side of this view: the commands the shell built, and the host
   * this project was saved on. Both are needed before a turn can run elsewhere;
   * either missing keeps the local path exactly as it was.
   */
  const remoteCommands = nativeAgent?.remote ?? null;
  /** True when the picker points this turn at another device over control. */
  const controlRemoteActive = controlRuntime?.remoteActive ?? false;
  const commands = nativeAgent?.commands;
  const permissionPort = useMemo(() => permissionModePort(commands), [commands]);
  const bashPort = useMemo(() => localBashPort(commands), [commands]);
  const webPort = useMemo(() => webSearchPort(commands), [commands]);
  const localControls = nativeAgent !== null && remoteTarget === null && !controlRemoteActive;
  const controlRun = controlRuntime?.currentRun;
  const remoteHostControls =
    controlRemoteActive &&
    nativeAgent !== null &&
    controlRun !== undefined &&
    controlRun.kind === "resolved" &&
    (controlRun.target.kind === "host" || controlRun.target.kind === "ssh");
  const controlsAvailable = localControls || remoteHostControls;
  const conversationId = conversation?.id;
  const [permissionMode, setPermissionMode] = useState<PermissionMode>("ask");
  const [webEnabled, setWebEnabled] = useState(false);
  const [shellEnabled, setShellEnabled] = useState(false);
  const modeRequestRef = useRef(0);
  const pendingModeRef = useRef<PermissionMode | null>(null);
  /** The conversation this draft's first send just created, if any. */
  const createdConversationRef = useRef<string | null>(null);

  // The active conversation's mode is loaded on every conversation change; a
  // late reply for an earlier conversation is ignored. A mode picked on a
  // new chat is saved only for the conversation its first send creates; if
  // the reader opens an existing chat instead, the pick is dropped so it
  // cannot overwrite that chat's saved mode. The chosen mode also rides
  // session.start/configure so a remote host applies the same policy.
  useEffect(() => {
    const request = ++modeRequestRef.current;
    let cancelled = false;
    setPermissionMode("ask");
    if (!controlsAvailable || permissionPort === undefined || conversationId === undefined) {
      pendingModeRef.current = null;
      createdConversationRef.current = null;
      return () => {
        cancelled = true;
      };
    }
    const pending = pendingModeRef.current;
    const createdHere = conversationId === createdConversationRef.current;
    pendingModeRef.current = null;
    createdConversationRef.current = null;
    const read =
      pending === null || pending === "ask" || !createdHere
        ? permissionPort.get(conversationId)
        : permissionPort.set(conversationId, pending);
    read
      .then((saved) => {
        if (!cancelled && modeRequestRef.current === request) setPermissionMode(saved);
      })
      .catch(() => {
        // Keep the default Ask; the picker reports a save failure itself.
      });
    return () => {
      cancelled = true;
    };
  }, [conversationId, controlsAvailable, permissionPort]);

  // Device-wide capabilities are read once per command set and updated only
  // after the desktop agent confirms the save.
  useEffect(() => {
    let live = true;
    webPort
      ?.get()
      .then((value) => {
        if (live) setWebEnabled(value);
      })
      .catch(() => {});
    bashPort
      ?.get()
      .then((value) => {
        if (live) setShellEnabled(value);
      })
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [webPort, bashPort]);

  const changePermissionMode = useCallback(
    async (next: PermissionMode) => {
      if (conversationId === undefined || permissionPort === undefined) {
        pendingModeRef.current = next;
        setPermissionMode(next);
        return;
      }
      const saved = await permissionPort.set(conversationId, next);
      if (remoteHostControls) {
        await controlRuntime?.configureRemote({
          conversationId,
          permissionMode: saved
        });
      }
      setPermissionMode(saved);
    },
    [conversationId, permissionPort, controlRuntime, remoteHostControls]
  );

  const changeWebSearch = useCallback(
    async (enabled: boolean) => {
      if (webPort === undefined) return;
      const saved = await webPort.set(enabled);
      if (remoteHostControls && conversationId !== undefined) {
        await controlRuntime?.configureRemote({
          conversationId,
          webSearchEnabled: saved
        });
      }
      setWebEnabled(saved);
    },
    [webPort, conversationId, controlRuntime, remoteHostControls]
  );

  const changeShell = useCallback(
    async (enabled: boolean) => {
      if (bashPort === undefined) return;
      setShellEnabled(await bashPort.set(enabled));
    },
    [bashPort]
  );
  /** Approval mode sits in the composer tray, beside the run target. */
  const trayPermissionPicker =
    controlsAvailable && permissionPort !== undefined ? (
      <M1PermissionPicker
        variant="tray"
        mode={permissionMode}
        onSelect={changePermissionMode}
        {...(bashPort === undefined ? {} : { shellEnabled, onToggleShell: changeShell })}
      />
    ) : null;
  /**
   * The host controller is only a run surface when a real conversation is on
   * screen. Loading, offline and failure details live in the transcript; Stop
   * and approvals keep using the ordinary composer and permission card.
   */
  const remoteHostController =
    controlRuntime !== null && controlRuntime.remoteActive && conversation !== null
      ? controlRuntime.controller
      : null;
  const remoteHostStopping =
    remoteHostController !== null &&
    remoteHostController.online &&
    remoteRunNeedsStop(remoteHostController);
  const showRemoteHostNotice =
    remoteHostController !== null &&
    (!remoteHostController.online ||
      remoteHostController.snapshotError !== null ||
      remoteHostController.truncated ||
      remoteHostController.status === "failed");
  /** Why the selected remote target cannot run right now, or null. */
  const controlBlocker = controlRuntime?.blocker ?? runTargetBlocker ?? null;
  /**
   * The composer greys out when the selected target cannot take a turn, while
   * the tray pickers stay live so the fix is one click away.
   */
  const composerBlocked = readOnly || controlBlocker !== null || modelError !== null;
  const composerBlockedReason = readOnly ? null : (modelError ?? controlBlocker);
  /**
   * The project picker's trigger. The menu item that opens the host sheet is
   * gone by the time it closes, so the sheet is handed the control that is
   * still there to return focus to.
   */
  /**
   * The prompt this turn sent, so a lost remote session can be handed the same
   * one after it is opened again. `outgoing` is the saved user text used to
   * drop that row from the replay history; `prompt` carries any per-turn cut
   * note. Null on every local turn.
   */
  const remotePromptRef = useRef<{ readonly outgoing: string; readonly prompt: string } | null>(
    null
  );
  /** One reconnect per turn: a second lost session is a failure, not a loop. */
  const remoteRetriedRef = useRef(false);
  /** Latest reconnect function, for prompt rejections declared before it. */
  const reconnectRemoteSessionRef = useRef<
    ((conversationId: string, outgoing: string, prompt: string) => Promise<void>) | null
  >(null);
  const [inFlight, setInFlight] = useState(false);
  /**
   * A remote turn is waiting for its first connection: the helper may be
   * installed and the daemon started before the prompt can be accepted. The
   * pending turn says so, and the composer stays locked while it happens.
   */
  const [remoteSetup, setRemoteSetup] = useState(false);
  /**
   * A branch is being written. The write is asynchronous on both stores, so a
   * second press before it resolves must be a no-op; the control is disabled
   * while this is true and the ref stops a press that lands in the same tick.
   */
  const [writingBranch, setWritingBranch] = useState(false);
  const writingBranchRef = useRef(false);
  /**
   * The conversation on screen as of the latest render. Captured before a
   * branch's await so the shell is only asked to navigate while the reader is
   * still where the press happened.
   */
  const activeConversationIdRef = useRef<string | undefined>(conversation?.id);
  activeConversationIdRef.current = conversation?.id;
  /**
   * A queue is being drained. `inFlight` dips between turns, so anything that
   * would race the drain (a branch switch, a fork) reads this too.
   */
  const [draining, setDraining] = useState(false);
  const streamTextStoreRef = useRef<StreamTextStore | null>(null);
  if (streamTextStoreRef.current === null) {
    streamTextStoreRef.current = createStreamTextStore();
  }
  const streamTextStore = streamTextStoreRef.current;
  const setStreamingText = useCallback(
    (text: string) => {
      streamTextStore.setText(text);
    },
    [streamTextStore]
  );
  /**
   * The live turn mounts once the first visible glyph paints. The shell reads
   * only this boolean from the store, so per-frame text never rerenders it.
   */
  const hasVisibleStreamText = useSyncExternalStore(
    streamTextStore.subscribe,
    streamTextStore.hasVisibleText,
    () => false
  );
  /**
   * Reasoning that has streamed on the browser path. One entry per stretch:
   * a content delta closes the open one, so thinking before and after the
   * answer is never concatenated.
   */
  const [streamingThinking, setStreamingThinking] = useState<readonly ThinkingPart[]>([]);
  /**
   * Every prompt on a native shell goes to the agent; a browser stays on the
   * ordinary chat stream until the picker selects another online host.
   */
  const agentMode = nativeAgent !== null || controlRemoteActive;
  /**
   * The live run this panel started. `useAgentLiveRun` keeps the last text
   * after settling, so this flag is what says the mounting chat owns it: a
   * stored turn and its live copy must never both paint.
   */
  const agentRunRef = useRef(false);
  const [agentRun, setAgentRun] = useState(false);
  /**
   * The hands-free turn listening to the agent run it started, or null. The tap
   * is armed for one turn, released when that run ends, and hears nothing it
   * did not start.
   */
  const agentVoiceRef = useRef<AgentVoiceTurn | null>(null);

  /**
   * Ends the armed hands-free turn exactly once. A settle, an error, a failed
   * start, and the run's watchdog all end here, so the loop returns to
   * listening with the run rather than with the promise that dispatched it.
   */
  const endAgentVoice = useCallback((error?: unknown) => {
    const turn = agentVoiceRef.current;
    if (turn === null) return;
    agentVoiceRef.current = null;
    turn.ended = true;
    if (error === undefined) turn.handlers.onDone();
    else turn.handlers.onError(error);
  }, []);

  const controlSource = controlRuntime?.eventSource ?? null;
  const nativeLive = nativeAgent !== null;
  const nativeSource = nativeAgent?.source;
  // Remote-control events belong to this chat only while a remote target is
  // active. Entering or leaving one changes the source identity below, which
  // reattaches the live hook for the fresh listener generation the snapshot
  // handshake expects.
  const controlLiveSource = controlRemoteActive ? controlSource : null;
  const rawLiveSource = useMemo(
    () => chatLiveEventSource(nativeLive, nativeSource, controlLiveSource),
    [controlLiveSource, nativeLive, nativeSource]
  );
  const expectLiveReplay = controlRuntime?.expectLiveReplay;
  const failOpenLiveReplay = controlRuntime?.failOpenLiveReplay;
  const liveSource = useMemo(() => {
    if (rawLiveSource === undefined) return undefined;
    if (failOpenLiveReplay === undefined) return rawLiveSource;
    return {
      async listen(channel, handler) {
        try {
          return await rawLiveSource.listen(channel, handler);
        } catch (error) {
          failOpenLiveReplay();
          throw error;
        }
      }
    };
  }, [rawLiveSource, failOpenLiveReplay]);
  const liveEnabled = nativeAgent !== null || controlRemoteActive;
  // Arm a fresh live-listener generation before the live hook attaches its
  // channels; a cleanup or attach error fails open so replay never stalls.
  // Declared before the live hook so the generation is armed before its
  // subscription effect runs.
  useEffect(() => {
    if (
      !controlRemoteActive ||
      expectLiveReplay === undefined ||
      failOpenLiveReplay === undefined
    ) {
      return;
    }
    expectLiveReplay();
    return () => {
      failOpenLiveReplay();
    };
  }, [controlRemoteActive, expectLiveReplay, failOpenLiveReplay, conversation?.id, liveSource]);
  const live = useAgentLiveRun({
    conversationId: conversation?.id ?? null,
    native: liveEnabled,
    ...(liveEnabled && liveSource !== undefined ? { source: liveSource } : {}),
    // A voice turn hears the same events the screen paints from. The ref is
    // null for every turn nobody spoke, so the agent path is unchanged.
    onEvent: (event) => {
      const turn = agentVoiceRef.current;
      if (turn === null || !turn.started || turn.ended) return;
      if (event.kind === "delta") {
        turn.handlers.onDelta(event.text);
        return;
      }
      if (event.kind === "settled") endAgentVoice();
      else if (event.kind === "error") endAgentVoice(new Error(event.message));
    }
  });
  const agentNotice = useAgentNotice({
    conversationId: conversation?.id ?? null,
    native: nativeAgent !== null,
    ...(nativeAgent?.source === undefined ? {} : { source: nativeAgent.source })
  });
  const agentReceipt = useAgentReceipts({
    conversationId: conversation?.id ?? null,
    native: nativeAgent !== null,
    ...(nativeAgent?.source === undefined ? {} : { source: nativeAgent.source })
  });
  const tools = useToolCalls({
    evolu: nativeAgent?.evolu ?? controlRuntime?.evolu ?? null,
    conversationId: conversation?.id ?? null
  });
  const [answeredPermission, setAnsweredPermission] = useState<string | null>(null);
  const [permissionBusy, setPermissionBusy] = useState(false);
  /** Ticks once a second only while a permission request is open. */
  const [permissionNow, setPermissionNow] = useState(() => Date.now());
  /**
   * Counts Stop presses during an agent run. The watchdog effect arms on each count
   * and disarms when the run settles, so a normal long run never has a timer.
   */
  const [agentStopRequest, setAgentStopRequest] = useState(0);
  const resetLiveRun = live.reset;
  /**
   * Bind the live turn to the session that answers it. Written from the start
   * before the reply is prompted, so a settle or a failure the replaced session
   * still has in flight is not taken for this turn's end.
   */
  const watchAgentSession = live.watchSession;
  /** The settled stored reply already used to schedule memory extraction. */
  const agentExtractionRef = useRef<string | null>(null);
  /**
   * The reply a regenerate is replacing. While it streams, the live turn is
   * painted in that reply's place instead of after the whole log, so the
   * reader never sees the old answer and its replacement side by side.
   */
  const [forkingId, setForkingId] = useState<string | null>(null);
  /**
   * The reply a fork just stored. Its version row takes focus once, so a
   * keyboard user is not dropped on the body when the Regenerate button
   * unmounts with the turn it belonged to.
   */
  const [forkedId, setForkedId] = useState<string | null>(null);
  /**
   * The note under the transcript. One value holds the label and the reason,
   * so the two cannot drift apart the way a separate "last attempt" flag did.
   */
  const [failure, setFailure] = useState<M1FailureNote | null>(null);
  /**
   * The reply a failed regenerate belongs to. Anchoring the note under that
   * turn matters for a middle reply, where the end of the transcript can be
   * several exchanges away from the attempt the reader just made.
   */
  const [failureTurnId, setFailureTurnId] = useState<string | null>(null);
  /**
   * The note's recovery control. Focus on it is lost when the note unmounts, so
   * the retry reads it before the note clears and hands the keyboard back to
   * the composer.
   */
  const retryButtonRef = useRef<HTMLButtonElement | null>(null);
  /** Latches one folder re-approval while its native picker is open. */
  const reapprovePendingRef = useRef(false);
  /**
   * One-shot request to put the keyboard back on a failed regenerate. The note
   * consumes it; it is cleared even when focus is not free so a later remount
   * cannot take the composer's place.
   */
  const [failureFocus, setFailureFocus] = useState(false);
  /**
   * What a finished regenerate adds out loud.
   *
   * The log may announce the committed reply as it would a sent one; that is
   * the answer itself. This status is the reliable part, and it adds what the
   * log cannot say: the answer it replaced is still stored one arrow away. Only
   * a fork sets it.
   */
  const [announcement, setAnnouncement] = useState<{
    readonly seq: number;
    readonly text: string;
  } | null>(null);
  const announcementSeqRef = useRef(0);
  const [focusRequest, setFocusRequest] = useState(0);
  /**
   * The message the next hand-off answers, quoted above the field. Draft state
   * like the typed text: it belongs to one conversation, and it leaves with
   * the message it was attached to.
   */
  const [quote, setQuote] = useState<M1Quote | null>(null);
  /** Follow-ups typed while a reply streams. Draft state, never transcript. */
  const [queue, setQueue] = useState<readonly M1QueuedMessage[]>([]);
  /**
   * The thinking level for the next turn. A browser-profile preference, like
   * the model default: it survives sign-out and never syncs. A stored level the
   * current model does not accept reads as Auto and sends no effort.
   */
  const [thinkingChoice, setThinkingChoice] = useState<M1ThinkingChoice>(
    () => readThinkingPreference() ?? "default"
  );
  /**
   * The pending line says "Thinking" while the current attempt is expected to
   * reason before its first visible delta. It is derived from the catalog and
   * the choice, not from a reasoning field in the stream.
   */
  const [willThink, setWillThink] = useState(false);
  const [queuePaused, setQueuePaused] = useState(false);
  const [queueError, setQueueError] = useState<string | null>(null);
  const queueRef = useRef<readonly M1QueuedMessage[]>([]);
  const queuePausedRef = useRef(false);
  const queueSeqRef = useRef(0);
  const drainingRef = useRef(false);
  /**
   * The hands-free turns waiting in the queue, keyed by the queued item's id.
   *
   * The queue itself is persisted, and a function cannot be written to storage:
   * a turn drained after a reload has no loop to speak to, and is spoken by
   * nothing, which is correct because the mode is off by then. A turn queued
   * while the mode is on keeps its tap here so the drain speaks its reply too.
   */
  const queueVoiceRef = useRef(new Map<string, VoiceReplyTap>());
  /** Replies this session that stopped before the stream completed. */
  const [interruptedIds, setInterruptedIds] = useState<ReadonlySet<string>>(() => new Set());
  /**
   * Which sibling the reader is following at each branch point. View state
   * only: it is never written to Evolu, and a reload starts from the default
   * (the newest branch at every point), which is why it can stay here.
   */
  const [branchChoices, setBranchChoices] = useState<BranchChoice>({});
  const [atBottom, setAtBottom] = useState(true);
  const deviceIdRef = useRef(newDeviceId());
  const mountedRef = useRef(true);
  const inFlightRef = useRef(false);
  const requestStartedRef = useRef(false);
  const sendAbortRef = useRef<AbortController | null>(null);
  const logRef = useRef<HTMLDivElement>(null);
  const atBottomRef = useRef(true);
  const streamChunksRef = useRef<string[]>([]);
  /**
   * Mirrors `streamingThinking` for the repaint loop, which runs on an animation
   * frame and must read the newest parts without re-subscribing every delta.
   */
  const streamThinkingRef = useRef<ThinkingPart[]>([]);
  const openThinkingRef = useRef(false);
  const streamRepaintCancelRef = useRef<(() => void) | null>(null);
  /** Characters of the received answer the pacer has revealed so far. */
  const streamRevealShownRef = useRef(0);
  /** Fractional characters carried into the next animation frame. */
  const streamRevealCarryRef = useRef(0);
  /** Timestamp of the last pacing step; 0 while the loop is idle. */
  const streamRevealAtRef = useRef(0);
  /** Last string painted so carry-only frames do not schedule a render. */
  const streamPaintedTextRef = useRef("");
  /** When the live turn last mounted a new word, for the fade-out handoff. */
  const streamRevealPaintedAtRef = useRef(0);
  /** True while the reasoning copy differs from the rendered copy. */
  const streamThinkingDirtyRef = useRef(false);
  /** Resolves the finish wait once the pacer reaches the end of the buffer. */
  const streamCaughtUpRef = useRef<(() => void) | null>(null);
  /** The user bubble just sent, briefly flagged so its enter reveal plays once. */
  const [freshUserTurnId, setFreshUserTurnId] = useState<string | null>(null);
  const freshUserTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  /** Turns sent in this session, so a recovery note on stored history stays still. */
  const liveTurnIdsRef = useRef(new Set<string>());
  const markFreshUserTurn = useCallback((id: string) => {
    liveTurnIdsRef.current.add(id);
    if (freshUserTimerRef.current !== null) clearTimeout(freshUserTimerRef.current);
    setFreshUserTurnId(id);
    freshUserTimerRef.current = setTimeout(() => {
      freshUserTimerRef.current = null;
      if (mountedRef.current) setFreshUserTurnId(null);
    }, 260);
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (freshUserTimerRef.current !== null) {
        clearTimeout(freshUserTimerRef.current);
        freshUserTimerRef.current = null;
      }
      streamRepaintCancelRef.current?.();
      streamRepaintCancelRef.current = null;
      sendAbortRef.current?.abort(new DOMException("chat panel unmounted", "AbortError"));
    };
  }, []);

  useEffect(() => {
    // A drain is busy too: between turns the stream is briefly idle, but the
    // queue is still appending to the conversation the reader is looking at.
    onBusyChange(inFlight || draining);
    return () => onBusyChange(false);
  }, [draining, inFlight, onBusyChange]);

  useEffect(() => {
    onQueueChange(queue.length);
    return () => onQueueChange(0);
  }, [onQueueChange, queue.length]);

  /**
   * The ref is the source of truth inside the drain loop and the event
   * handlers: both run between renders, and a state read would be one queue
   * behind. The state exists only to paint.
   */
  const writeQueue = useCallback((next: readonly M1QueuedMessage[]) => {
    queueRef.current = next;
    setQueue(next);
  }, []);

  const writeQueuePaused = useCallback((next: boolean) => {
    queuePausedRef.current = next;
    setQueuePaused(next);
  }, []);

  /**
   * Stop, a timeout, or a failed queued send stops the drain. The queue keeps
   * its order and its text; nothing is sent until the user resumes.
   */
  const pauseQueue = useCallback(() => {
    if (queueRef.current.length > 0) writeQueuePaused(true);
  }, [writeQueuePaused]);

  const updateAtBottom = useCallback(() => {
    const log = logRef.current;
    if (log === null) return;
    const next = log.scrollHeight - log.scrollTop - log.clientHeight <= 80;
    atBottomRef.current = next;
    setAtBottom(next);
  }, []);

  // Auto-scroll only while the reader is at the live edge. Someone reading
  // above keeps their position and gets the "Jump to latest" control instead.
  useEffect(() => {
    const log = logRef.current;
    if (log === null || !atBottomRef.current) return;
    const reduceMotion =
      typeof window !== "undefined" &&
      typeof window.matchMedia === "function" &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    log.scrollTo({
      top: log.scrollHeight,
      behavior: inFlight || reduceMotion ? "auto" : "smooth"
    });
  }, [messages, inFlight]);

  // Switching, creating, deleting, or clearing a conversation resets the
  // transient notice, the branch choices, and the scroll position, as the old
  // header-level actions did. The typed text is not reset here: it is a draft,
  // and the shell keeps it against the conversation it was typed into.
  const previousConversationIdRef = useRef<string | undefined>(conversation?.id);
  /**
   * The branch whose write just resolved. The shell selects it in the same
   * tick, and the conversation-change effect below clears the transient note;
   * this says the sentence and moves focus once the new chat is on screen.
   */
  const pendingBranchRef = useRef<string | null>(null);
  /** A child chat opened from the panel; focus lands in its composer. */
  const pendingComposerFocusRef = useRef<string | null>(null);
  useEffect(() => {
    const previousId = previousConversationIdRef.current;
    previousConversationIdRef.current = conversation?.id;
    setFailure(null);
    setFailureTurnId(null);
    setFailureFocus(false);
    liveTurnIdsRef.current.clear();
    setForkedId(null);
    setAnnouncement(null);
    // A quote belongs to the message it was pulled from, so it cannot follow
    // the reader into another conversation.
    setQuote(null);
    // The agent is not a mode: every prompt on a native shell goes to it.
    // A watchdog belongs to the run it was armed for, so a new conversation id
    // disarms it.
    setAgentStopRequest(0);
    // The focus counter is monotonic on purpose: branching and the starter both
    // increment it, and resetting to 0 here made the next increment a no-op when
    // it was already 1, so focus never moved. The consuming effect is one-shot.
    atBottomRef.current = true;
    setAtBottom(true);
    // A branch choice belongs to one conversation's tree, so it is dropped with
    // it. The next conversation opens on its newest branch.
    setBranchChoices((current) => (Object.keys(current).length === 0 ? current : {}));
    const log = logRef.current;
    if (log !== null) log.scrollTop = log.scrollHeight;
    // A queued message belongs to the conversation it was typed into. Moving
    // to another conversation (which the shell refuses while the queue is
    // non-empty) cannot carry it, so it is cleared. A conversation that simply
    // disappears — a discarded last turn, or a confirmed clear — keeps the
    // text: the queue is a draft, not transcript, and the same draft survives
    // the same actions.
    if (
      previousId !== undefined &&
      conversation?.id !== undefined &&
      previousId !== conversation.id
    ) {
      writeQueue([]);
      writeQueuePaused(false);
      queueVoiceRef.current.clear();
      setQueueError(null);
    }
  }, [conversation?.id, writeQueue, writeQueuePaused]);

  const scrollToLatest = useCallback(() => {
    const log = logRef.current;
    if (log === null) return;
    const reduceMotion =
      typeof window !== "undefined" &&
      typeof window.matchMedia === "function" &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    log.scrollTo({ top: log.scrollHeight, behavior: reduceMotion ? "auto" : "smooth" });
    atBottomRef.current = true;
    setAtBottom(true);
  }, []);

  /**
   * The one path this transcript shows, and the only order it sends.
   *
   * Each branch point follows the reader's choice, or its newest sibling when
   * they have not chosen: the fork just made is the one on screen, and the
   * direction it replaced is one control away rather than gone. Everything
   * below — the day folios, the last-turn checks, the request context — reads
   * this path, so a sibling can never leak into what is drawn or asked.
   */
  const activePath = useMemo(() => branchPath(messages, branchChoices), [branchChoices, messages]);
  const branchTurns = useMemo(() => {
    const turns = new Map<string, BranchTurn>();
    for (const turn of activePath) turns.set(turn.message.id, turn);
    return turns;
  }, [activePath]);
  /**
   * How many live chats start from each turn of this one. Archived and deleted
   * conversations are not live, so they do not appear as a destination the
   * reader can reach from here.
   */
  const branchCounts = useMemo(() => {
    const counts = new Map<string, number>();
    if (conversation === null) return counts;
    for (const record of records) {
      if (record.archivedAt != null) continue;
      if (record.forkedFromConversationId !== conversation.id) continue;
      const messageId = record.forkedFromMessageId;
      if (messageId == null) continue;
      counts.set(messageId, (counts.get(messageId) ?? 0) + 1);
    }
    return counts;
  }, [conversation, records]);
  const ordered = useMemo(() => activePath.map((turn) => turn.message), [activePath]);
  /**
   * A keyboard opening, or the composer growing a line, changes the log's
   * height without adding a message. A reader at the live edge should keep it:
   * otherwise the last reply slides under the composer and the auto-scroll
   * effect above has nothing to react to. The observer also runs when the
   * empty state swaps for the log, which is the only time the node is new.
   */
  const logMounted = ordered.length > 0;
  useEffect(() => {
    const log = logRef.current;
    if (log === null || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => {
      if (atBottomRef.current) log.scrollTop = log.scrollHeight;
    });
    observer.observe(log);
    return () => observer.disconnect();
  }, [logMounted]);
  /**
   * The replies that can be asked again: one per prompt. A tree can hold an
   * assistant turn with no prompt above it — a conversation stored without one,
   * or a damaged parent chain — and the regenerate control is not drawn there
   * rather than pressed and ignored.
   */
  const regenerableReplies = useMemo(() => {
    const ids = new Set<string>();
    activePath.forEach((turn, index) => {
      if (turn.message.role !== "assistant") return;
      if (activePath[index - 1]?.message.role === "user") ids.add(turn.message.id);
    });
    return ids;
  }, [activePath]);
  const copyableTranscript = useMemo(
    () => conversationTranscript(conversation, ordered),
    [conversation, ordered]
  );
  useEffect(() => {
    onTranscriptChange(copyableTranscript);
  }, [copyableTranscript, onTranscriptChange]);
  const dayGroups = useMemo(() => groupMessagesByDay(ordered, now), [now, ordered]);
  const lastMessage = ordered[ordered.length - 1];
  const unansweredTurn =
    !inFlight && ordered.length > 0 && ordered[ordered.length - 1]?.role === "user"
      ? (ordered[ordered.length - 1] as Message)
      : null;

  /**
   * A prompt can arrive through sync before the host that runs it says a word:
   * the sending device stores it first, then asks this device to run it. On a
   * host with remote control configured, the row is therefore not "Not sent"
   * until the runtime has stayed idle through the dispatch grace. A controller
   * whose remote target is already running holds the recovery the same way.
   */
  const [hostRecoveryAllowedId, setHostRecoveryAllowedId] = useState<string | null>(null);
  const observedUnansweredRef = useRef<{ id: string; at: number } | null>(null);
  const remoteControllerRunning =
    controlRemoteActive &&
    (remoteHostController?.status === "running" ||
      remoteHostController?.status === "needs_approval" ||
      (remoteHostController?.online === true &&
        (remoteHostController.loading ||
          !remoteHostController.snapshotLoaded ||
          remoteHostController.status === null)));
  const liveHostStreaming =
    live.error === null &&
    !live.settled &&
    (live.liveText.trim() !== "" || live.thinking.length > 0 || live.permission !== null);
  const hostObservedUnanswered =
    controlRuntime !== null &&
    (nativeAgent !== null || controlRemoteActive) &&
    unansweredTurn !== null &&
    !inFlight &&
    !agentRun &&
    failure === null;
  const hostTurnInProgress = remoteControllerRunning || liveHostStreaming;
  const unansweredId = unansweredTurn?.id ?? null;
  const unansweredConversationId = unansweredTurn?.conversationId ?? null;
  useEffect(() => {
    if (!hostObservedUnanswered || unansweredId === null || unansweredConversationId === null) {
      observedUnansweredRef.current = null;
      setHostRecoveryAllowedId(null);
      return;
    }
    const id = unansweredId;
    const observedAt = Date.now();
    if (observedUnansweredRef.current?.id !== id) {
      observedUnansweredRef.current = { id, at: observedAt };
    }
    const recent =
      observedAt - (observedUnansweredRef.current?.at ?? observedAt) < HOST_TURN_RECENT_PROMPT_MS;
    if (hostTurnInProgress) {
      setHostRecoveryAllowedId(null);
      return;
    }
    const conversationId = unansweredConversationId;
    let alive = true;
    let running = false;
    let poll: ReturnType<typeof setInterval> | null = null;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const clearTimer = () => {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
    };
    const stopPoll = () => {
      if (poll !== null) {
        clearInterval(poll);
        poll = null;
      }
    };
    const allow = () => {
      if (!alive) return;
      clearTimer();
      stopPoll();
      setHostRecoveryAllowedId(id);
    };
    const armGrace = () => {
      if (!alive || timer !== null) return;
      timer = setTimeout(() => {
        timer = null;
        allow();
      }, HOST_TURN_RECOVERY_GRACE_MS);
    };
    const check = async () => {
      if (controlRemoteActive) {
        // A controller's recovery is gated by the remote host status above and
        // its snapshot loading state; the local runtime has no say over it.
        if (recent) armGrace();
        else allow();
        return;
      }
      let status: Awaited<ReturnType<AgentCommands["status"]>> | null = null;
      try {
        status = await nativeAgent!.commands.status(conversationId);
      } catch {
        status = null;
      }
      if (!alive) return;
      const active = status !== null && (status.running || status.queued || status.consentRequired);
      if (active) {
        running = true;
        clearTimer();
        setHostRecoveryAllowedId(null);
        return;
      }
      if (running) {
        running = false;
        if (recent) armGrace();
        else allow();
        return;
      }
      if (recent) armGrace();
      else allow();
    };
    void check();
    if (!controlRemoteActive) {
      poll = setInterval(() => {
        void check();
      }, HOST_TURN_STATUS_POLL_MS);
    }
    return () => {
      alive = false;
      clearTimer();
      stopPoll();
    };
  }, [
    controlRemoteActive,
    hostObservedUnanswered,
    hostTurnInProgress,
    nativeAgent,
    unansweredConversationId,
    unansweredId
  ]);
  const turnRecoveryAllowed =
    !hostObservedUnanswered ||
    (hostRecoveryAllowedId === unansweredTurn?.id && !hostTurnInProgress);

  /**
   * The sibling controls for one turn, or nothing when it is the only version
   * of itself. Switching is a view change: it picks another sibling at the same
   * branch point and the transcript re-derives, so no message is written,
   * copied, or reordered.
   */
  const branchControlOf = useCallback(
    (turn: BranchTurn | undefined, subject: "prompt" | "reply"): M1BranchControl | undefined => {
      if (turn === undefined || turn.count < 2) return undefined;
      const { parentKey, siblings } = turn;
      return {
        index: turn.index,
        count: turn.count,
        subject,
        parentKey: turn.parentKey,
        disabled: inFlight || draining,
        onSelect: (target) => {
          const sibling = siblings[target - 1];
          if (sibling === undefined) return;
          setBranchChoices((current) => chooseBranch(current, parentKey, sibling));
        }
      };
    },
    [draining, inFlight]
  );

  /**
   * Clears the note and the last completion announcement. A new attempt, a
   * retry, a discard, or a fork takes ownership of both, so what stays on
   * screen always describes the thing that just happened.
   */
  const resetTransient = useCallback(() => {
    setFailure(null);
    setFailureTurnId(null);
    setFailureFocus(false);
    setAnnouncement(null);
  }, []);

  // The version row and the failure note consume their focus requests on
  // mount. `forkedId` is deliberately not cleared here: a queue drain calls
  // `resetTransient` in the same tick as the commit, and clearing it there
  // would drop the focus before the new row mounts.
  const clearForkedFocus = useCallback(() => setForkedId(null), []);
  const clearFailureFocus = useCallback(() => setFailureFocus(false), []);

  // A no-commit result that produced no note (for example a connection that
  // disappeared) must not leave a focus request waiting for a note that will
  // never render.
  useEffect(() => {
    if (failureFocus && failure === null) setFailureFocus(false);
  }, [failure, failureFocus]);

  /**
   * Publishes one sentence to the completion region. The sequence number is
   * what makes a second identical sentence a new node, so a second regenerate
   * is announced too instead of comparing equal and staying silent.
   */
  const announce = useCallback((text: string) => {
    announcementSeqRef.current += 1;
    setAnnouncement({ seq: announcementSeqRef.current, text });
  }, []);

  // Runs after the conversation-change effect, so its reset cannot swallow the
  // announcement or the composer focus the branch exists to produce.
  useEffect(() => {
    const pending = pendingBranchRef.current;
    if (pending === null || pending !== conversation?.id) return;
    pendingBranchRef.current = null;
    announce(BRANCH_ANNOUNCEMENT);
    setFocusRequest((current) => current + 1);
  }, [announce, conversation?.id]);

  // A child chat opened from the panel is a destination, so focus goes where
  // the reader would type rather than staying on the closed surface's trigger.
  useEffect(() => {
    const pending = pendingComposerFocusRef.current;
    if (pending === null || pending !== conversation?.id) return;
    pendingComposerFocusRef.current = null;
    setFocusRequest((current) => current + 1);
  }, [conversation?.id]);

  const stop = useCallback(() => {
    // Stop is a stop, not a "next": the queue is kept, in order, and waits for
    // an explicit Resume. Draining after an abort would answer the stop with a
    // new send, which is the opposite of what was asked.
    pauseQueue();
    sendAbortRef.current?.abort(new DOMException("stopped by user", "AbortError"));
    // The local abort covers the chat stream; the agent runs in Rust and has to
    // be told separately. A refusal has no second place to surface, so it is
    // swallowed: the run still settles through its own event.
    if (
      agentMode &&
      conversation?.id !== undefined &&
      (nativeAgent !== null || controlRuntime !== null)
    ) {
      if (agentRunRef.current) setAgentStopRequest((current) => current + 1);
      // A stop is the reader's decision. Whatever the host says next, this turn
      // is not answered again: a late `session-gone` must not resend the prompt
      // that was just cancelled, so the stored prompt goes with the stop.
      remotePromptRef.current = null;
      if (controlRuntime?.remoteActive) {
        // A control-remote turn is cancelled on the host that is running it.
        void controlRuntime.cancelRemote(conversation.id).catch(() => {});
        return;
      }
      if (nativeAgent === null) return;
      if (remoteCommands !== null && remoteTarget !== null) {
        // A remote turn is cancelled on the host. A session the helper already
        // dropped has nothing to cancel, so this device forgets it: the next
        // send opens a fresh one instead of promising a stop to nobody.
        const conversationId = conversation.id;
        void remoteCommands.cancel(conversationId).catch((error: unknown) => {
          if (!isStaleRemoteSession(error)) return;
          remoteSessions.current.delete(conversationId);
          void remoteCommands.disconnect(conversationId).catch(() => {});
        });
        return;
      }
      void nativeAgent.commands.cancel(conversation.id).catch(() => {});
    }
  }, [
    agentMode,
    controlRuntime,
    conversation?.id,
    nativeAgent,
    pauseQueue,
    remoteCommands,
    remoteSessions,
    remoteTarget
  ]);

  // The sidebar's busy strip owns a Stop control too; both call the same abort.
  useEffect(() => {
    onStopReady(stop);
    return () => onStopReady(null);
  }, [onStopReady, stop]);

  const cancelStreamRepaint = useCallback(() => {
    streamRepaintCancelRef.current?.();
    streamRepaintCancelRef.current = null;
    const caughtUp = streamCaughtUpRef.current;
    streamCaughtUpRef.current = null;
    caughtUp?.();
  }, []);

  /**
   * Repaints the live turn once per animation frame. The elapsed clock starts
   * when a delta wakes an idle loop, so idle time between chunks never turns
   * into a burst when the next chunk arrives. While the display is behind the
   * received text the loop keeps ticking on its own until it catches up.
   */
  const scheduleStreamRepaint = useCallback(() => {
    if (streamRepaintCancelRef.current !== null) return;
    streamRevealAtRef.current = performance.now();
    const repaint = () => {
      streamRepaintCancelRef.current = null;
      const stamp = performance.now();
      const elapsed = Math.min(
        STREAM_REVEAL_MAX_FRAME_MS,
        Math.max(0, stamp - streamRevealAtRef.current)
      );
      streamRevealAtRef.current = stamp;
      const full = streamChunksRef.current.join("");
      const step = advanceStreamReveal(
        full,
        streamRevealShownRef.current,
        elapsed,
        streamRevealReducedMotion(),
        streamRevealCarryRef.current
      );
      streamRevealShownRef.current = step.shown;
      streamRevealCarryRef.current = step.carry;
      if (!mountedRef.current) return;
      const text = full.slice(0, step.shown);
      if (text !== streamPaintedTextRef.current) {
        streamPaintedTextRef.current = text;
        streamRevealPaintedAtRef.current = stamp;
        setStreamingText(text);
      }
      if (streamThinkingDirtyRef.current) {
        streamThinkingDirtyRef.current = false;
        setStreamingThinking(streamThinkingRef.current.map((part) => ({ ...part })));
      }
      // The network can stop sending while revealed text still waits behind
      // the pacer; keep ticking every frame until the display catches up.
      if (step.shown < full.length) {
        streamRepaintCancelRef.current = nextFrame(repaint);
      } else {
        streamRevealAtRef.current = 0;
        const caughtUp = streamCaughtUpRef.current;
        streamCaughtUpRef.current = null;
        caughtUp?.();
      }
    };
    streamRepaintCancelRef.current = nextFrame(repaint);
  }, []);

  const readStreamedText = useCallback(() => streamChunksRef.current.join(""), []);

  /**
   * Appends one reasoning delta. A delta that arrives after content closes the
   * previous part by starting a new one, so two stretches of thinking around a
   * tool call or an answer never read as one block.
   */
  const appendStreamThinking = useCallback((delta: string) => {
    if (delta === "") return;
    streamThinkingDirtyRef.current = true;
    const parts = streamThinkingRef.current;
    if (!openThinkingRef.current || parts.length === 0) {
      parts.push({ text: delta, startedAt: new Date().toISOString(), endedAt: null });
      openThinkingRef.current = true;
      return;
    }
    const last = parts[parts.length - 1] as ThinkingPart;
    parts[parts.length - 1] = { ...last, text: last.text + delta };
  }, []);

  /** Seals the part in progress, if any, at the current moment. */
  const closeStreamThinking = useCallback(() => {
    if (!openThinkingRef.current) return;
    openThinkingRef.current = false;
    const parts = streamThinkingRef.current;
    const last = parts[parts.length - 1];
    if (last === undefined) return;
    streamThinkingDirtyRef.current = true;
    parts[parts.length - 1] = { ...last, endedAt: new Date().toISOString() };
  }, []);

  const readStreamedThinking = useCallback(
    () => streamThinkingRef.current.map((part) => ({ ...part })),
    []
  );

  /**
   * Commits one assistant turn. `interrupted` marks a reply that Stop or the
   * send timeout cut short; it is a session marker, not part of the stored
   * message, so a reload shows the same text without it.
   *
   * `fork` stores the reply as a sibling of the answer it replaces instead of
   * as a continuation of its prompt: a regenerate asks the same question again
   * and keeps both answers, so nothing the reader had is deleted.
   *
   * `empty` says there was nothing received to keep; `failed` says the store
   * refused it and the reason is already on screen. `saved` carries the
   * message so a caller can build the next turn without waiting for a render.
   */
  const commitReply = useCallback(
    async (
      active: Conversation,
      baseMessages: readonly Message[],
      text: string,
      thinking: readonly ThinkingPart[],
      interrupted: boolean,
      fork: boolean
    ): Promise<ReplyCommit> => {
      // A stream that produced nothing commits nothing, even when it stopped
      // or timed out; the Retry/Discard note covers that case.
      if (text.trim() === "") return { outcome: "empty", message: null };
      const input = {
        role: "assistant" as const,
        text,
        thinking,
        deviceId: deviceIdRef.current,
        // The reply hangs off the turn it answers, so a branch that was edited
        // keeps its own answer instead of collecting the newest one.
        parentId: baseMessages[baseMessages.length - 1]?.id ?? null
      };
      // A fork is timed against the whole tree, not just the branch on screen:
      // the answer it replaces may carry a timestamp from a device whose clock
      // is ahead, and the new sibling still has to sort after it.
      const assistant = fork
        ? createFork(active, messages, input)
        : createMessage(active, baseMessages, input);
      try {
        await onAppendMessage(active, assistant);
      } catch {
        // Under a reply the note reads as a statement about that reply, so the
        // fork's failure names the new attempt instead.
        setFailure({
          title: "Not saved",
          message: fork
            ? "The new version couldn't be saved. The earlier answer is still here."
            : "The reply couldn't be saved, so it wasn't added here."
        });
        return { outcome: "failed", message: null };
      }
      if (interrupted) {
        setInterruptedIds((current) => {
          const next = new Set(current);
          next.add(assistant.id);
          return next;
        });
      }
      return { outcome: "saved", message: assistant };
    },
    [messages, onAppendMessage]
  );

  /** Per-conversation playback checkpoints shared by the voice bar and typed sends. */
  const voiceCheckpoints = useMemo(() => createVoiceCheckpointStore(), []);

  const dispatch = useCallback(
    async (
      active: Conversation,
      nextContext: readonly ContextMessage[],
      baseMessages: readonly Message[],
      options: M1DispatchOptions = {}
    ): Promise<readonly Message[]> => {
      if (connection === null) return baseMessages;
      // A new reply supersedes any cut checkpoint left in this conversation.
      voiceCheckpoints.clear(active.id);
      // The transcript after this turn. A caller that sends another turn
      // immediately (the queue drain) builds its context from this instead of
      // the `messages` prop, which has not re-rendered yet.
      let settled: readonly Message[] = baseMessages;
      const fork = options.fork === true;
      const thinking = thinkingRequest(
        options.thinking ?? "default",
        modelFor(models, active.model).reasoning
      );
      /**
       * The label a failed attempt carries. A regenerate keeps the reply it
       * replaces, so its note says the attempt failed rather than that no
       * reply exists.
       */
      const attemptTitle = fork ? "Regenerate failed" : "No reply";
      /**
       * What a turn that produced nothing says. A regenerate keeps the answer
       * it replaced, so its note never offers to retry or discard a turn.
       */
      const noReplyHint = fork
        ? "The earlier answer is still here."
        : "Retry the last turn or discard it below.";
      /**
       * A stop is the reader's own decision, not a failure. For a send, the
       * saved turn is waiting to be retried or discarded; a regenerate has no
       * such turn, and the answer it replaced is still on screen. The label is
       * `Stopped` on both paths, so Escape with nothing received reads the same
       * whether a prompt or a regenerate was interrupted.
       */
      const stoppedNote: M1FailureNote = fork
        ? { title: "Stopped", message: "The earlier answer is still here." }
        : { title: "Stopped", message: "Retry the last turn or discard it below." };
      const timeoutNote: M1FailureNote = {
        title: attemptTitle,
        message: `The request timed out after ${formatTimeout(timeoutMs)}. ${noReplyHint}`
      };
      const commit = async (
        text: string,
        thinking: readonly ThinkingPart[],
        interrupted: boolean
      ): Promise<ReplyCommit> => {
        const result = await commitReply(active, baseMessages, text, thinking, interrupted, fork);
        if (result.outcome === "saved") {
          settled = [...baseMessages, result.message];
          options.onCommitted?.(result.message);
          // Extraction runs only after a saved, non-empty assistant reply is
          // stored. It is scheduled synchronously and never awaited, so it
          // cannot delay the reply, the queue drain, or the idle UI.
          scheduleMemoryExtraction({
            enabled: getMemoryEnabledSnapshot(),
            repository: memoryRepository,
            client: connection?.client ?? null,
            model: active.model,
            getToken,
            ...(cacheSecret === undefined ? {} : { cacheSecret }),
            digestGuard,
            ...(memorySend === undefined ? {} : { send: memorySend }),
            messages: [...baseMessages, result.message].map((message) => ({
              role: message.role,
              text: message.text
            }))
          });
          // The log may announce the committed reply as a new answer. A fork
          // also has to say that the version it replaced is still here.
          if (fork) {
            announce(
              interrupted
                ? "The new version stopped early and is saved beside the earlier answer."
                : "New version ready. The earlier answer is still here."
            );
          }
        }
        return result;
      };

      /**
       * Seals the reasoning before reading it, so the stored part has an end
       * time even when the stream never sent a thinking-end event.
       */
      /** Shows the whole received reply before it is stored, so completion never truncates. */
      const flushStreamReveal = (full?: string) => {
        const text = full ?? readStreamedText();
        streamRevealShownRef.current = text.length;
        streamRevealCarryRef.current = 0;
        streamRevealAtRef.current = 0;
        streamRevealPaintedAtRef.current = 0;
        cancelStreamRepaint();
        if (mountedRef.current) {
          streamPaintedTextRef.current = text;
          setStreamingText(text);
        }
      };

      /** Lets the last mounted words finish their entrance before the commit. */
      const waitForStreamFade = (signal: AbortSignal): Promise<void> => {
        const paintedAt = streamRevealPaintedAtRef.current;
        const remaining =
          paintedAt === 0 ? 0 : STREAM_WORD_FADE_MS - (performance.now() - paintedAt);
        if (remaining <= 0) return Promise.resolve();
        return new Promise<void>((resolve) => {
          let finished = false;
          const finish = () => {
            if (finished) return;
            finished = true;
            signal.removeEventListener("abort", onAbort);
            clearTimeout(timer);
            resolve();
          };
          const onAbort = () => finish();
          const timer = setTimeout(finish, remaining);
          signal.addEventListener("abort", onAbort, { once: true });
          if (signal.aborted) onAbort();
        });
      };

      /**
       * Adds any final suffix the stream did not deliver as deltas, waits for
       * the pacer to paint the whole reply, then lets its last word finish
       * fading so the handoff to the stored turn never jumps.
       */
      const waitForStreamReveal = async (fullText: string, signal: AbortSignal): Promise<void> => {
        const received = readStreamedText();
        if (fullText !== received) {
          if (fullText.startsWith(received)) {
            const extra = fullText.slice(received.length);
            if (extra !== "") streamChunksRef.current.push(extra);
          } else {
            streamChunksRef.current = [fullText];
            streamRevealShownRef.current = 0;
            streamRevealCarryRef.current = 0;
          }
        }
        if (fullText.length === 0) return;
        if (streamRevealReducedMotion()) {
          flushStreamReveal(fullText);
          return;
        }
        if (streamRevealShownRef.current === 0) {
          flushStreamReveal(fullText);
          return;
        }
        if (streamRevealShownRef.current < fullText.length) {
          await new Promise<void>((resolve) => {
            let finished = false;
            const finish = () => {
              if (finished) return;
              finished = true;
              signal.removeEventListener("abort", onAbort);
              resolve();
            };
            const onAbort = () => {
              if (streamCaughtUpRef.current === finish) streamCaughtUpRef.current = null;
              finish();
            };
            streamCaughtUpRef.current = finish;
            signal.addEventListener("abort", onAbort, { once: true });
            if (signal.aborted) {
              onAbort();
              return;
            }
            scheduleStreamRepaint();
          });
        }
        if (signal.aborted) return;
        await waitForStreamFade(signal);
      };

      const commitStreamed = async (interrupted: boolean): Promise<ReplyCommit> => {
        closeStreamThinking();
        const parts = readStreamedThinking();
        flushStreamReveal();
        return commit(readStreamedText(), parts, interrupted);
      };

      inFlightRef.current = true;
      requestStartedRef.current = false;
      cancelStreamRepaint();
      streamChunksRef.current = [];
      streamThinkingRef.current = [];
      openThinkingRef.current = false;
      streamRevealShownRef.current = 0;
      streamRevealCarryRef.current = 0;
      streamRevealAtRef.current = 0;
      streamPaintedTextRef.current = "";
      streamRevealPaintedAtRef.current = 0;
      streamThinkingDirtyRef.current = false;
      setStreamingText("");
      setStreamingThinking([]);
      setWillThink(thinking.willReason);
      setInFlight(true);
      resetTransient();

      const controller = new AbortController();
      sendAbortRef.current = controller;
      let timeout: ReturnType<typeof setTimeout> | undefined;

      try {
        timeout = setTimeout(
          () => {
            controller.abort(new DOMException("chat completion timed out", "TimeoutError"));
          },
          Math.max(1, timeoutMs)
        );

        const requestContext =
          options.cutNote === undefined ? nextContext : withCutNote(nextContext, options.cutNote);
        const reply = await streamChat(connection.client, requestContext, active.model, {
          signal: controller.signal,
          getToken,
          ...(cacheSecret === undefined ? {} : { cacheSecret }),
          digestGuard,
          // The prompt budget follows the model this send names, not the build
          // default: a model with a smaller window must drop older turns sooner.
          contextWindow: contextWindowFor(models, active.model),
          // Auto adds no field at all; Off sends `none`; a level sends its
          // effort. The server only ever sees one of these when the reader
          // chose it.
          ...(thinking.effort === undefined ? {} : { reasoningEffort: thinking.effort }),
          onRequestStarted: () => {
            requestStartedRef.current = true;
          },
          onDelta: (delta) => {
            if (!mountedRef.current || controller.signal.aborted) return;
            // Content ends the reasoning stretch: a later delta starts a new
            // part rather than extending the one before the answer.
            closeStreamThinking();
            streamChunksRef.current.push(delta);
            if (streamRevealAtRef.current === 0) streamRevealAtRef.current = performance.now();
            scheduleStreamRepaint();
            // The tap hears the same delta the screen draws, after the repaint
            // is scheduled, so a slow speaker never delays a frame.
            options.onDelta?.(delta);
          },
          onReasoningDelta: (delta) => {
            if (!mountedRef.current || controller.signal.aborted) return;
            appendStreamThinking(delta);
            scheduleStreamRepaint();
          }
        });

        if (!mountedRef.current) return settled;
        if (controller.signal.aborted) {
          // The stream can resolve after the abort lands. What was received is
          // still a reply the reader watched arrive, so it is kept.
          const outcome = await commitStreamed(true);
          if (outcome.outcome !== "empty") return settled;
          const reason = controller.signal.reason as { name?: unknown } | undefined;
          if (reason?.name === "TimeoutError") {
            pauseQueue();
            setFailure(timeoutNote);
          } else {
            setFailure(stoppedNote);
          }
          return settled;
        }

        // The send verified the router again; keep "Verified at" honest.
        onVerified();

        closeStreamThinking();
        await waitForStreamReveal(reply.text, controller.signal);
        if (!mountedRef.current) return settled;
        const abortedDuringReveal = controller.signal.aborted;
        if (abortedDuringReveal) flushStreamReveal(reply.text);
        // The whole reply arrived before the reveal ended; Stop or a timeout
        // here only ends the visual drain, so the stored turn is not partial.
        const outcome = await commit(reply.text, readStreamedThinking(), false);
        // A stream that resolves with whitespace commits nothing. A send leaves
        // a saved prompt behind, which the unanswered note covers; a fork has
        // no such turn, so without this the attempt would be silent.
        if (outcome.outcome === "empty" && fork) {
          setFailure({
            title: attemptTitle,
            message: `The attempt produced no reply. ${noReplyHint}`
          });
        }
      } catch (error) {
        if (!mountedRef.current) return settled;

        // A verification or configuration failure is a trust failure, even when
        // it arrives inside the chat transport's error wrapper.
        if (!(error instanceof ChatFailure)) {
          onTrustLost(error, requestStartedRef.current);
          return settled;
        }
        if (error.category === "digest") {
          // The send verified under a digest this browser has not accepted.
          // This is its own blocked state, not a generic attestation failure.
          resetTransient();
          onDigestBlocked(error);
          return settled;
        }
        if (error.category === "attestation" || error.category === "configuration") {
          onTrustLost(error, requestStartedRef.current);
          return settled;
        }
        if (error.category === "unauthenticated") {
          resetTransient();
          onUnauthenticated();
          return settled;
        }
        if (error.category === "entitlement") {
          resetTransient();
          onEntitlementRequired();
          return settled;
        }
        if (error.category === "usage") {
          onUsageDenied();
          setFailure({
            title: attemptTitle,
            message: "Usage is not allowed for this request. Check your plan to continue."
          });
          return settled;
        }
        if (error.category === "auth_unavailable") {
          setFailure({ title: attemptTitle, message: "Authentication unavailable. Try again." });
          return settled;
        }
        if (error.category === "aborted" || error.category === "timeout") {
          // Keep the partial reply; only a stream that produced nothing falls
          // back to the Retry/Discard note.
          const outcome = await commitStreamed(true);
          if (outcome.outcome !== "empty") return settled;
          if (error.category === "aborted") {
            setFailure(stoppedNote);
          } else {
            pauseQueue();
            setFailure(timeoutNote);
          }
          return settled;
        }

        setFailure({ title: attemptTitle, message: redactForDisplay(error.message) });
      } finally {
        if (timeout !== undefined) clearTimeout(timeout);
        if (sendAbortRef.current === controller) sendAbortRef.current = null;
        cancelStreamRepaint();
        streamChunksRef.current = [];
        streamThinkingRef.current = [];
        openThinkingRef.current = false;
        streamRevealShownRef.current = 0;
        streamRevealCarryRef.current = 0;
        streamRevealAtRef.current = 0;
        streamPaintedTextRef.current = "";
        streamRevealPaintedAtRef.current = 0;
        streamThinkingDirtyRef.current = false;
        inFlightRef.current = false;
        if (mountedRef.current) {
          setInFlight(false);
          setStreamingText("");
          setStreamingThinking([]);
          setWillThink(false);
        }
      }
      return settled;
    },
    [
      announce,
      appendStreamThinking,
      cacheSecret,
      cancelStreamRepaint,
      closeStreamThinking,
      commitReply,
      connection,
      digestGuard,
      getToken,
      memoryRepository,
      memorySend,
      models,
      onAppendMessage,
      onDigestBlocked,
      onEntitlementRequired,
      onTrustLost,
      onUnauthenticated,
      onUsageDenied,
      onVerified,
      pauseQueue,
      readStreamedText,
      readStreamedThinking,
      resetTransient,
      scheduleStreamRepaint,
      streamChat,
      timeoutMs,
      voiceCheckpoints
    ]
  );

  /**
   * The chat-stream context with each user turn's photos attached. Synced
   * message attachments win; turns written before photo sync fall back to
   * this device's IndexedDB record.
   *
   * This is also the single memory retrieval point for every browser send
   * path. When memory is on and the repository has memories, the headed block
   * (relevant first, then recency, capped by retrieval) is passed as
   * `buildContextWithPhotos`'s separate memory slot, so the user instruction cap
   * is untouched; selected ids are marked used fire-and-forget. Off or no
   * memories sends exactly the old context.
   */
  const contextWithPhotos = useCallback(
    async (source: readonly Message[]) => {
      const photos = new Map<string, readonly ContextPhoto[]>();
      if (modelFor(models, activeModel).supportsImages === true) {
        const userTurns = source.filter((message) => message.role === "user");
        await Promise.all(
          userTurns.map(async (message) => {
            const synced = message.attachments ?? [];
            if (synced.length > 0) {
              photos.set(message.id, synced);
              return;
            }
            const local = cachedMessagePhotos(message.id);
            let loaded: readonly LocalPhoto[] = local;
            if (loaded.length === 0) {
              try {
                loaded = await loadMessagePhotos(message.id);
              } catch {
                loaded = [];
              }
            }
            if (loaded.length > 0) photos.set(message.id, loaded);
          })
        );
      }

      let memoryBlock = "";
      if (getMemoryEnabledSnapshot() && memoryRepository !== null) {
        const memories = memoryRepository.getSnapshot();
        if (memories.length > 0) {
          let query = "";
          for (let index = source.length - 1; index >= 0; index -= 1) {
            const message = source[index];
            if (message?.role === "user") {
              query = message.text;
              break;
            }
          }
          const picked = memoryBlockForQuery(query, memories);
          memoryBlock = picked.block;
          if (picked.ids.length > 0) {
            void memoryRepository.markUsed(picked.ids).catch(() => {});
          }
        }
      }
      return buildContextWithPhotos(source, photos, systemInstruction(), memoryBlock);
    },
    [activeModel, memoryEnabled, memoryRepository, models]
  );

  /**
   * The text a hand-off actually sends: the reader's body under the quote they
   * pulled in, if any. One place applies it, so the transcript, the queue, and
   * the stored message cannot disagree about what left.
   */
  const withQuote = useCallback(
    (body: string): string => (quote === null ? body : serializeQuote(quote, body)),
    [quote]
  );

  /**
   * Adds the draft to the queue. The text is not a message: it is not stored,
   * not timestamped, and not in the transcript until it is sent.
   *
   * `clearDraft` is false for a spoken turn: its text is the transcript, not
   * the draft in the composer, so the reader keeps what they were typing.
   */
  const enqueue = useCallback(
    (text: string, clearDraft = true): string | null => {
      const trimmed = text.trim();
      if (trimmed === "") return null;
      queueSeqRef.current += 1;
      const id = `queued-${queueSeqRef.current}`;
      writeQueue(
        appendQueued(queueRef.current, {
          id,
          text: withQuote(trimmed),
          thinking: thinkingChoice
        })
      );
      // The quote has been serialized into the queued text, so it is spent even
      // when the draft stays: leaving it set would attach it to the next turn.
      setQuote(null);
      if (clearDraft) {
        // The text is in the queue now, so the draft that held it is cleared,
        // and the quote has been serialized into it.
        onDraftChange("");
        setQuote(null);
        // Focus stays in the field: the next thought is typed, not clicked for.
        setFocusRequest((current) => current + 1);
      }
      return id;
    },
    [onDraftChange, thinkingChoice, withQuote, writeQueue]
  );

  const removeQueued = useCallback(
    (id: string) => {
      writeQueue(removeQueuedFrom(queueRef.current, id));
      // A spoken turn dropped with its queued text never gets a reply to speak.
      // Hand the turn back rather than leave the mode waiting on nothing.
      const tap = queueVoiceRef.current.get(id);
      if (tap !== undefined) {
        queueVoiceRef.current.delete(id);
        tap.onDone();
      }
      setQueueError(null);
      if (queueRef.current.length === 0) writeQueuePaused(false);
    },
    [writeQueue, writeQueuePaused]
  );

  /**
   * Sends the queue in order, one turn at a time, through the same dispatch the
   * composer uses. It stops — without discarding anything — on a pause, on a
   * turn that ended with no reply, and when the panel goes away.
   *
   * `seed` is the transcript after the turn that just finished. It is passed in
   * rather than read from the `messages` prop because this runs in the same
   * tick as that turn's commit, before the re-render.
   */
  const runQueue = useCallback(
    async (seed: readonly Message[], seedConversation: Conversation | null) => {
      // The agent has no queue drain: every queued turn here would go through
      // the chat stream. The queue waits, paused, until the mode is off.
      if (agentMode || drainingRef.current || connection === null) return;
      drainingRef.current = true;
      setDraining(true);
      let working = seed;
      let active = seedConversation;

      try {
        while (queueRef.current.length > 0) {
          if (!mountedRef.current || queuePausedRef.current || inFlightRef.current) return;
          // A turn with no reply blocks the queue: sending now would append a
          // second prompt to a question that was never answered. Retry or
          // discard resolves it, and the queue is still there afterwards.
          const last = working[working.length - 1];
          if (last !== undefined && last.role === "user") return;

          const head = queueRef.current[0];
          if (head === undefined) return;

          const created = active === null;
          const target = active ?? newConversation(model, titleFromPrompt(head.text));
          const userMessage = createMessage(target, working, {
            role: "user",
            text: head.text,
            deviceId: deviceIdRef.current,
            // Each queued turn continues the branch it is sent from.
            parentId: working[working.length - 1]?.id ?? null
          });

          try {
            // A turn that births the conversation carries the draft's project;
            // a turn continuing an existing one leaves its filing alone.
            await onAppendMessage(
              target,
              userMessage,
              created && newChatProject !== null ? { projectId: newChatProject.id } : undefined
            );
          } catch {
            // The text never left the queue, so nothing the user typed is lost.
            writeQueuePaused(true);
            setQueueError(M1_QUEUE_SAVE_FAILURE);
            return;
          }
          markFreshUserTurn(userMessage.id);

          active = target;
          writeQueue(queueRef.current.filter((item) => item.id !== head.id));
          setQueueError(null);

          // A spoken turn queued behind another reply keeps its tap with the
          // item. This drain is what dispatches it, so this is where its reply
          // is spoken; the tap is dropped whether or not the turn speaks.
          const tap = queueVoiceRef.current.get(head.id);
          queueVoiceRef.current.delete(head.id);

          const nextMessages = [...working, userMessage];
          // A queued typed turn still hears that the previous reply was cut;
          // a queued spoken turn carries its own checkpoint on the tap.
          const cut =
            tap?.cutShort ?? (tap === undefined ? voiceCheckpoints.take(target.id) : null);
          working = await dispatch(target, await contextWithPhotos(nextMessages), nextMessages, {
            thinking: head.thinking,
            ...(tap === undefined ? {} : { onDelta: tap.onDelta }),
            ...(cut === null || cut === undefined ? {} : { cutNote: continuationCutNote(cut) })
          });
          tap?.onDone();
        }
      } finally {
        drainingRef.current = false;
        if (mountedRef.current) setDraining(false);
      }
    },
    [
      agentMode,
      connection,
      contextWithPhotos,
      dispatch,
      markFreshUserTurn,
      model,
      newChatProject,
      onAppendMessage,
      voiceCheckpoints,
      writeQueue,
      writeQueuePaused
    ]
  );

  const resumeQueue = useCallback(() => {
    if (agentMode || queueRef.current.length === 0) return;
    writeQueuePaused(false);
    setQueueError(null);
    // The queue continues the branch on screen, not another branch's tail.
    void runQueue(ordered, conversation);
  }, [agentMode, conversation, ordered, runQueue, writeQueuePaused]);

  /**
   * Ends the live phase without touching the live hook. The stored row is the
   * record from here on, so the transient text goes and the composer unlocks.
   */
  const finishAgentRun = useCallback(() => {
    // A hands-free turn ends with the run it was listening to. A reply that
    // stopped early is still over, so the loop hears the end and listens again.
    endAgentVoice();
    agentRunRef.current = false;
    inFlightRef.current = false;
    setAgentRun(false);
    setInFlight(false);
    setStreamingText("");
    setStreamingThinking([]);
    setWillThink(false);
    setRemoteSetup(false);
    // Reasoning survives the settle only until the stored row lands. Once the
    // run is finished here, an empty reply or a failed write has no stored row
    // to take it over, so the live state must not leave orphaned reasoning on
    // screen.
    resetLiveRun();
  }, [endAgentVoice, resetLiveRun]);

  const failAgentStart = useCallback(
    (error?: unknown) => {
      // Report the failure to the turn before it is retired, so the loop ends
      // the mode with the same sentence the note carries.
      endAgentVoice(error);
      finishAgentRun();
      // The prompt is stored and answered by nothing: the same text can be
      // handed to the runtime again. A remote-control refusal already carries
      // fixed user copy, so it is not flattened into the local start sentence.
      const workspaceApprovalRequired =
        !(error instanceof RemoteControlPromptError) &&
        agentFailureCode(error) === AGENT_WORKSPACE_APPROVAL_REQUIRED;
      setFailure({
        title: "No reply",
        message:
          error instanceof RemoteControlPromptError ? error.message : agentFailureMessage(error),
        ...(workspaceApprovalRequired ? { workspaceApprovalRequired: true } : {})
      });
    },
    [endAgentVoice, finishAgentRun]
  );

  /**
   * Hands one stored prompt to a consented run. The live hook is cleared first
   * because it keeps the previous turn's text until it is told otherwise, and
   * that text would prefix this reply.
   */
  const promptAgent = useCallback(
    async (conversationId: string, text: string, photos: readonly LocalPhoto[] = []) => {
      const controlTarget = controlRuntime?.remoteActive ?? false;
      if (nativeAgent === null && !controlTarget) return;
      resetLiveRun();
      resetTransient();
      agentRunRef.current = true;
      inFlightRef.current = true;
      setAgentRun(true);
      setStreamingText("");
      setWillThink(false);
      setInFlight(true);
      // A hands-free turn waiting for this prompt starts hearing the run now.
      // Every event before it belongs to the run before this one.
      if (agentVoiceRef.current !== null) agentVoiceRef.current.started = true;
      try {
        if (controlTarget && controlRuntime !== null) {
          const choice = agentStartChoice(
            activeModel,
            modelFor(models, activeModel).reasoning,
            thinkingChoice
          );
          await controlRuntime.promptRemote({
            conversationId,
            text,
            workspaceRoot: remoteTarget?.path ?? workspaceRoot,
            // Remote-control prompts are computed per prompt so each one can use
            // the memories current at that send.
            instructions: agentInstructionText(
              systemInstruction(),
              projectInstructions,
              memoryInstructionFor(text)
            ),
            model: choice.model,
            permissionMode,
            webSearchEnabled: webEnabled,
            ...(choice.reasoningEffort === undefined
              ? {}
              : { reasoningEffort: choice.reasoningEffort })
          });
        } else if (remoteCommands !== null && remoteTarget !== null && nativeAgent !== null) {
          if (photos.length > 0) throw new Error("Photos are not available in a remote session.");
          const reply = await remoteCommands.prompt(conversationId, text);
          if (!reply.accepted) throw new Error(AGENT_REMOTE_PROMPT_REFUSED);
        } else if (runTargetActive) {
          // Never let a non-local target fall through to the local runtime.
          throw new Error(runTargetBlocker ?? "This device can't run on that host from here.");
        } else if (nativeAgent !== null) {
          await nativeAgent.commands.prompt(
            conversationId,
            text,
            photos.map((photo) => ({ data: photo.data, mimeType: photo.type }))
          );
        }
      } catch (error) {
        if (controlTarget) {
          // Never fall back to local execution. The stored prompt can be
          // retried, and an emptied draft gets the text back so typing is not
          // lost when the host refused, timed out, or went offline.
          failAgentStart(error);
          if (draftRef.current.trim() === "") onDraftChange(text);
          return;
        }
        // A prompt the helper refused because its session is gone leaves the
        // map pointing at nothing. One reconnect with the same prompt gets the
        // turn back; a second loss is a failure, and forgetting the entry lets
        // the next send open a session again instead of failing forever.
        if (remoteCommands !== null && remoteTarget !== null && isStaleRemoteSession(error)) {
          remoteSessions.current.delete(conversationId);
          const pending = remotePromptRef.current;
          const reconnect = reconnectRemoteSessionRef.current;
          if (pending !== null && !remoteRetriedRef.current && reconnect !== null) {
            remoteRetriedRef.current = true;
            void reconnect(conversationId, pending.outgoing, pending.prompt);
            return;
          }
          void remoteCommands.disconnect(conversationId).catch(() => {});
        }
        failAgentStart(error);
      }
    },
    [
      activeModel,
      controlRuntime,
      failAgentStart,
      memoryInstructionFor,
      models,
      nativeAgent,
      onDraftChange,
      permissionMode,
      projectInstructions,
      remoteCommands,
      remoteSessions,
      remoteTarget,
      resetLiveRun,
      resetTransient,
      runTargetActive,
      runTargetBlocker,
      thinkingChoice,
      webEnabled,
      workspaceRoot
    ]
  );

  /**
   * What one agent turn asks the runtime to run: the conversation's own model,
   * the effort tiers that model's catalog entry advertises, and the level this
   * turn wants.
   *
   * The chat stream sends the conversation's model, so the agent does too, and
   * the level is the same visible choice on both paths: Off is `none`, Auto is
   * the entry's default or its lowest tier, and a listed tier stays itself. A
   * model that reasons without publishing tiers still honors Off and On,
   * because `reasoning` says its effort is the switch. See
   * `agentStartChoice.ts` for the whole mapping.
   */
  const agentModelChoice = useCallback(
    (modelId: string): AgentModelChoice =>
      agentStartChoice(modelId, modelFor(models, modelId).reasoning, thinkingChoice),
    [models, thinkingChoice]
  );

  /**
   * The connect arguments for one remote turn: the host and folder this device
   * saved for the project, the model the composer names, and the transcript the
   * helper should start from.
   *
   * The helper takes no effort level; the model's own default answers. An empty
   * history is left out rather than sent as an empty list. Null when this view
   * has no saved target, which is the signal to keep the local path.
   */
  const remoteConnectOptions = useCallback(
    (history: readonly RemoteHistoryMessage[]): RemoteConnectOptions | null => {
      if (remoteTarget === null) return null;
      const choice = agentModelChoice(activeModel);
      return {
        alias: remoteTarget.alias,
        ...(remoteTarget.path === null ? {} : { workspace: remoteTarget.path }),
        proxyUrl: M1_PROXY_URL,
        model: choice.model,
        ...(choice.reasoning === undefined ? {} : { reasoning: choice.reasoning }),
        ...(choice.reasoningEfforts === undefined
          ? {}
          : { reasoningEfforts: choice.reasoningEfforts }),
        ...(history.length === 0 ? {} : { history })
      };
    },
    [activeModel, agentModelChoice, remoteTarget]
  );

  /**
   * The session this remote turn runs in: the open one for the conversation, or
   * a new one. Reconnecting on every send would install the helper and open a
   * session each time, so the map is consulted first and kept until it is lost.
   */
  const openRemoteSession = useCallback(
    async (conversationId: string, text: string): Promise<RemoteLiveSession | null> => {
      if (remoteCommands === null) return null;
      const open = remoteSessions.current.get(conversationId);
      if (open !== undefined) return open;
      const history = remoteHistory(messages, text);
      const options = remoteConnectOptions(history);
      if (options === null) return null;
      const info = await remoteCommands.connect(conversationId, options);
      markSshHostReady(sshHostReadinessKey(localDeviceId, options.alias));
      const session: RemoteLiveSession = { sessionId: info.sessionId };
      remoteSessions.current.set(conversationId, session);
      return session;
    },
    [localDeviceId, messages, remoteCommands, remoteConnectOptions, remoteSessions]
  );

  /**
   * Sends this turn to the agent: start the session when it is not running,
   * when consent is still owed, or when the live session answers on another
   * model or level; then consent to its tools and prompt.
   *
   * There is no setup step of its own. Every write outside the workspace, and
   * every device action, is still confirmed per call in the trace, so each
   * hand-off is approved where it happens instead of once, up front, before
   * the person has seen what it is for.
   */
  const runAgentTurn = useCallback(
    async (
      conversationId: string,
      text: string,
      cutShort?: VoiceSpeechCheckpoint,
      photos: readonly LocalPhoto[] = [],
      workspaceRootOverride?: string
    ) => {
      if (nativeAgent === null && !(controlRuntime?.remoteActive ?? false)) return;
      const startWorkspaceRoot = workspaceRootOverride ?? workspaceRoot;
      // The runtime takes one prompt string and no system channel. The cut
      // note, when there is one, rides this turn's prompt only; `text` is still
      // the saved user message and the visible bubble.
      const prompt = withAgentCutNote(text, cutShort);
      if (controlRuntime?.remoteActive) {
        // A remote-control turn goes through the control port: host owns the
        // session and stored transcript; this device mirrors live events only.
        // Clear any locally watched session id first: the host identifies its
        // settle/error by conversation, not the local runtime's session.
        watchAgentSession(null);
        remotePromptRef.current = null;
        remoteRetriedRef.current = false;
        await promptAgent(conversationId, prompt, photos);
        return;
      }
      if (
        runTargetActive &&
        !(remoteCommands !== null && remoteTarget !== null && nativeAgent !== null)
      ) {
        failAgentStart(
          new Error(runTargetBlocker ?? "This device can't run on that host from here.")
        );
        return;
      }
      if (nativeAgent === null) return;
      if (remoteCommands !== null && remoteTarget !== null) {
        // Nothing local runs for a remote turn: no status to read, no consent
        // to record, and no session for this device to start. The helper on the
        // host owns the run, and the map is the only record of it.
        remotePromptRef.current = { outgoing: text, prompt };
        remoteRetriedRef.current = false;
        const opening = !remoteSessions.current.has(conversationId);
        if (opening) {
          // Setting up a host is real work before the prompt can leave: hold
          // the composer and let the pending turn say what is happening.
          inFlightRef.current = true;
          setInFlight(true);
          setRemoteSetup(true);
        }
        try {
          // The replay history drops the saved row by its own text; the prompt
          // sent to the helper carries the note separately.
          const session = await openRemoteSession(conversationId, text);
          setRemoteSetup(false);
          if (session === null) {
            if (opening) {
              inFlightRef.current = false;
              setInFlight(false);
            }
            return;
          }
          watchAgentSession(session.sessionId);
          await promptAgent(conversationId, prompt, photos);
        } catch (error) {
          setRemoteSetup(false);
          failAgentStart(error);
        }
        return;
      }
      remotePromptRef.current = null;
      remoteRetriedRef.current = false;
      try {
        const status = await nativeAgent.commands.status(conversationId);
        // A session keeps the model and the level it started with. The status
        // reports the session's own pair, so this compares what would answer
        // with what the composer says, instead of with a copy of the last call.
        const choice = agentModelChoice(activeModel);
        const staleModel =
          status.model !== null &&
          (status.model !== choice.model || status.effort !== (choice.reasoningEffort ?? null));
        if (!status.running || status.consentRequired || staleModel) {
          // A running session keeps the instructions it started with, so a
          // memory added mid-session applies on the next start: the next
          // conversation, a model/level change, or a consent restart.
          const info = await nativeAgent.commands.start(conversationId, {
            deviceTools: nativeAgent.deviceTools,
            workspaceRoot: startWorkspaceRoot,
            instructions: agentInstructionText(
              systemInstruction(),
              projectInstructions,
              memoryInstructionFor(text)
            ),
            // The session runs the model the composer names, for the same
            // reason the chat stream does: the two paths must not disagree
            // about which model answered. A start whose model or level differs
            // ends the old session first, so nothing carries the old request.
            ...choice,
            imageInput: modelFor(models, activeModel).supportsImages === true
          });
          // The start may have replaced the session that was answering. Bind
          // the live turn to the one it made, before the reply is prompted: the
          // ended run's settle or failure can arrive at any point after this,
          // and it must not close the turn the replacement answers.
          watchAgentSession(info.sessionId);
        }
        await nativeAgent.commands.consent(conversationId, true);
        await promptAgent(conversationId, prompt, photos);
        // The start ended a session that was still answering: say so once, as
        // the run's own note rather than letting the reply vanish.
        if (staleModel && status.running) {
          setFailure({ title: "Stopped", message: AGENT_MODEL_CHANGED });
        }
      } catch (error) {
        failAgentStart(error);
      }
    },
    [
      activeModel,
      agentModelChoice,
      controlRuntime,
      nativeAgent,
      failAgentStart,
      memoryInstructionFor,
      models,
      openRemoteSession,
      promptAgent,
      remoteCommands,
      remoteSessions,
      remoteTarget,
      runTargetActive,
      runTargetBlocker,
      watchAgentSession,
      workspaceRoot,
      projectInstructions
    ]
  );

  /**
   * Opens a lost remote session again and hands it the prompt that nothing
   * answered. The history is read from the transcript now, not replayed from
   * the first connect: every turn since then is part of what the next session
   * has to know, and `remoteHistory` drops the prompt being resent. The caller
   * allows one attempt per turn: a second loss is a failure, not another
   * install.
   */
  const reconnectRemoteSession = useCallback(
    async (conversationId: string, outgoing: string, prompt: string): Promise<void> => {
      const history = remoteHistory(messages, outgoing);
      const options = remoteConnectOptions(history);
      if (remoteCommands === null || options === null) {
        failAgentStart();
        return;
      }
      try {
        const info = await remoteCommands.connect(conversationId, options);
        markSshHostReady(sshHostReadinessKey(localDeviceId, options.alias));
        remoteSessions.current.set(conversationId, { sessionId: info.sessionId });
        watchAgentSession(info.sessionId);
        await promptAgent(conversationId, prompt);
      } catch (error) {
        failAgentStart(error);
      }
    },
    [
      failAgentStart,
      localDeviceId,
      messages,
      promptAgent,
      remoteCommands,
      remoteConnectOptions,
      remoteSessions,
      watchAgentSession
    ]
  );

  useEffect(() => {
    reconnectRemoteSessionRef.current = reconnectRemoteSession;
  }, [reconnectRemoteSession]);

  const respondPermission = useCallback(
    async (confirmed: boolean, remember: boolean) => {
      const request = live.permission;
      if (request === null || conversation === null) return;
      const controlHost =
        request.remote && controlRuntime !== null
          ? controlRuntime.approvalHostFor(request.requestId)
          : null;
      if (controlHost === null && nativeAgent === null) return;
      setPermissionBusy(true);
      try {
        if (controlHost !== null && controlRuntime !== null) {
          await controlRuntime.respondApproval(
            conversation.id,
            request.requestId,
            confirmed,
            remember
          );
        } else if (request.remote) {
          // The card names where it came from. A remote card is never answered
          // through the local pending map, even if the target has since
          // changed or cleared.
          if (remoteCommands === null) {
            setAnsweredPermission(request.requestId);
            setFailure({ title: "No reply", message: AGENT_PERMISSION_FAILED });
            return;
          }
          await remoteCommands.permissionReply(
            conversation.id,
            request.requestId,
            confirmed,
            confirmed && remember
          );
        } else if (nativeAgent !== null) {
          await nativeAgent.commands.permissionReply(
            conversation.id,
            request.requestId,
            confirmed,
            confirmed && remember
          );
        }
        setAnsweredPermission(request.requestId);
      } catch (error) {
        if (controlHost !== null) {
          // The host is the source of truth: a reply that lost the race is
          // cleared, and any other failure ends the card with a note.
          setAnsweredPermission(request.requestId);
          const errorCode =
            typeof error === "object" && error !== null && "code" in error
              ? (error as { code?: unknown }).code
              : null;
          if (agentFailureCode(error) !== "already_resolved" && errorCode !== "already_resolved") {
            setFailure({ title: "No reply", message: AGENT_PERMISSION_FAILED });
          }
        } else if (request.remote) {
          // The daemon holds the request, not this app: a reply that failed
          // still ends the card, and there is no retry. The note says the
          // answer never arrived.
          setAnsweredPermission(request.requestId);
          setFailure({ title: "No reply", message: AGENT_PERMISSION_FAILED });
        } else if (agentFailureCode(error) === AGENT_PERMISSION_GRANTS_FULL) {
          // The tool ran: the card goes, and the note says why the device list
          // did not grow.
          setAnsweredPermission(request.requestId);
          setFailure({
            title: AGENT_PERMISSION_ONCE_ONLY,
            message: agentFailureMessage(error, AGENT_PERMISSION_FAILED)
          });
        } else {
          setFailure({ title: "No reply", message: AGENT_PERMISSION_FAILED });
        }
      } finally {
        setPermissionBusy(false);
      }
    },
    [controlRuntime, conversation, nativeAgent, live.permission, remoteCommands]
  );

  // A control host (or another controller) may answer or cancel an approval
  // while this card is open. Clear the card when that exact request resolves.
  useEffect(() => {
    if (controlRuntime === null) return;
    return controlRuntime.subscribeApprovalResolved((resolved) => {
      if (conversation?.id !== undefined && resolved.conversationId !== conversation.id) return;
      setAnsweredPermission(resolved.approvalRequestId);
    });
  }, [controlRuntime, conversation?.id]);

  // A snapshot replay starts the live reducer clean so reconnecting or filling
  // an event-seq gap never concatenates duplicated response text.
  useEffect(() => {
    if (controlRuntime === null) return;
    return controlRuntime.subscribeControllerReset(() => {
      resetLiveRun();
      setStreamingText("");
      setAnsweredPermission(null);
    });
  }, [controlRuntime, resetLiveRun]);

  // The live text is the reply while the run is ours. Clearing the stored text
  // is handled below, once Evolu has the row it belongs to.
  useEffect(() => {
    if (controlRemoteActive) {
      // A host turn may already be streaming or recovered from a snapshot
      // before this controller sent a prompt, so mirror it without agentRun.
      setStreamingText(live.liveText);
      return;
    }
    if (!agentRun || live.liveText === "") return;
    setStreamingText(live.liveText);
  }, [agentRun, controlRemoteActive, live.liveText]);

  // One tick a second, only while a question is open and unanswered. Answering
  // it clears the timer, so a hidden card cannot keep repainting the panel.
  useEffect(() => {
    if (live.permission === null || live.permission.requestId === answeredPermission) return;
    setPermissionNow(Date.now());
    const timer = setInterval(() => setPermissionNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [answeredPermission, live.permission]);

  /**
   * The live turn gives way to the stored one, not to an empty column: the text
   * stays until Evolu holds the row, with a 2s fallback for a write that never
   * arrives. Once the stored assistant reply is present and the run settled
   * without an error, memory extraction is scheduled off the reply path.
   */
  useEffect(() => {
    if (!agentRun || !live.settled) return;
    const stored =
      live.activeMessageId !== null &&
      ordered.some((message) => message.id === live.activeMessageId);
    if (stored) {
      const reply = ordered.find((message) => message.id === live.activeMessageId);
      if (
        live.error === null &&
        reply !== undefined &&
        reply.role === "assistant" &&
        reply.text.trim() !== "" &&
        agentExtractionRef.current !== live.activeMessageId
      ) {
        agentExtractionRef.current = live.activeMessageId;
        scheduleMemoryExtraction({
          enabled: getMemoryEnabledSnapshot(),
          repository: memoryRepository,
          client: connection?.client ?? null,
          model: activeModel,
          getToken,
          ...(cacheSecret === undefined ? {} : { cacheSecret }),
          digestGuard,
          ...(memorySend === undefined ? {} : { send: memorySend }),
          messages: ordered.map((message) => ({ role: message.role, text: message.text }))
        });
      }
      finishAgentRun();
      return;
    }
    const timer = setTimeout(() => {
      finishAgentRun();
      // A run that produced no text and settled with neither a stored reply
      // nor an error would otherwise leave the bare "Not sent" recovery and no
      // cause. Say what happened so the saved prompt can be retried or
      // discarded knowingly. A reply that did stream is left alone: its stored
      // row can still land from sync after the fallback, and a false failure
      // would outlive it.
      if (live.error === null && !live.aborted && live.liveText.trim() === "") {
        setFailure({ title: "No reply", message: AGENT_RUN_STOPPED });
      }
    }, 2000);
    return () => clearTimeout(timer);
  }, [
    activeModel,
    agentRun,
    cacheSecret,
    connection,
    digestGuard,
    finishAgentRun,
    getToken,
    live.aborted,
    live.activeMessageId,
    live.error,
    live.liveText,
    live.settled,
    memoryRepository,
    memorySend,
    ordered
  ]);

  /**
   * A runtime failure is the run's own note, and it ends the run: a truncated
   * reply with no way forward is worse than a closed one. The code decides the
   * sentence; a code this build has not learned reads as a stopped run, not as
   * a start that never happened.
   */
  useEffect(() => {
    if (!agentRunRef.current || live.error === null) return;
    const conversationId = conversation?.id;
    if (
      live.error.code === AGENT_REMOTE_SESSION_GONE &&
      remoteCommands !== null &&
      remoteTarget !== null &&
      conversationId !== undefined &&
      remotePromptRef.current !== null &&
      !remoteRetriedRef.current
    ) {
      // The helper lost the session under the turn. One reconnect with the
      // current transcript gets the same prompt back; the guard keeps a second
      // loss from installing the helper again in a loop.
      const pending = remotePromptRef.current;
      remoteRetriedRef.current = true;
      remoteSessions.current.delete(conversationId);
      void reconnectRemoteSession(conversationId, pending.outgoing, pending.prompt);
      return;
    }
    finishAgentRun();
    // The run ended before it could answer. The prompt is still in the
    // transcript, so it can be sent again as it stands.
    setFailure({
      title: "No reply",
      message: agentFailureMessage(live.error.code, AGENT_RUN_STOPPED)
    });
  }, [
    conversation?.id,
    finishAgentRun,
    live.error,
    reconnectRemoteSession,
    remoteCommands,
    remoteSessions,
    remoteTarget
  ]);

  // A stop is the reader's decision, not a failure, and it is said once.
  useEffect(() => {
    if (!agentRunRef.current || !live.settled || !live.aborted) return;
    setFailure({ title: "Stopped", message: AGENT_STOPPED });
  }, [live.aborted, live.settled]);

  /**
   * Stop's last resort. The runtime is the only thing that settles a run, so a
   * lost `settled` event would leave the composer in flight until reload. The
   * timer arms on the Stop press alone, never on a long-running turn, and is
   * cleared the moment the run settles or the panel goes away.
   */
  useEffect(() => {
    if (agentStopRequest === 0 || !agentRun || live.settled) return;
    const timer = setTimeout(() => {
      finishAgentRun();
      setFailure({ title: "Stopped", message: AGENT_STOPPED });
    }, AGENT_STOP_WATCHDOG_MS);
    return () => clearTimeout(timer);
  }, [agentRun, agentStopRequest, finishAgentRun, live.settled]);

  const send = useCallback(
    async (
      message?: string,
      accepted?: () => void,
      /**
       * The hands-free tap. Omitted by every existing caller: the stream and
       * the reply are then exactly what they were. A queued turn keeps the tap
       * with the item, so its reply is spoken by the drain.
       */
      tap?: VoiceReplyTap,
      /**
       * Whether `message` is the composer's own draft. A spoken turn passes its
       * transcript instead, so the draft the reader is typing survives it.
       */
      fromDraft?: boolean,
      /**
       * One-turn cut context handed directly by a spoken agent turn, whose
       * runtime has no stream tap to carry it. Omitted by every typed send,
       * which consumes the conversation's checkpoint instead.
       */
      cutShort?: VoiceSpeechCheckpoint,
      /**
       * Photos staged with this message. Their bytes travel on the stored
       * message's synced attachments, so linked devices can render and send
       * them too.
       */
      photos: readonly M1PhotoDraft[] = []
    ): Promise<boolean> => {
      if (readOnly) return false;
      if (modelError !== null || !modelPolicy.isAllowed(activeModel)) {
        setFailureTurnId(null);
        setFailureFocus(false);
        setFailure({
          title: "Not sent",
          message: modelError ?? "No model is available on this plan right now."
        });
        return false;
      }
      const typed = draft.trim();
      // The composer hands off one finished message: the typed text plus the
      // text of every document staged beside it. A caller with no message
      // (a retry path, a test) sends the draft as typed.
      const text = (message ?? typed).trim();
      if (text === "") return false;
      if (photos.length > 0) {
        const chosen = modelFor(models, activeModel);
        if (!chosen.supportsImages) return false;
        if (agentMode && (remoteTarget !== null || controlRemoteActive)) return false;
      }
      // A send that carries the draft spends it; a spoken turn does not.
      const usesDraft = fromDraft === true || message === undefined;
      // A reply is arriving. The busy guard still refuses to dispatch; the text
      // waits in order instead of being dropped on the floor.
      if (inFlightRef.current) {
        const queued = enqueue(text, usesDraft);
        // The reply to a queued spoken turn is spoken too: the tap waits with
        // the item, in memory, because the drain is what dispatches it.
        if (tap !== undefined && queued !== null) queueVoiceRef.current.set(queued, tap);
        accepted?.();
        return true;
      }
      if (connection === null) return false;
      if (controlBlocker !== null) {
        // The selected host is offline or incapable. The draft stays in the
        // field and the inline note says why nothing was sent.
        setFailureTurnId(null);
        setFailureFocus(false);
        setFailure({ title: "Not sent", message: controlBlocker });
        return false;
      }
      // A spoken turn has no bubble of its own and no way to hear that the
      // message became another version of the same prompt, so it waits for the
      // saved reply instead of racing it. The refusal sentence is spoken.
      if (unansweredTurn !== null && tap !== undefined) return false;
      onDismissExternalError();

      // The quote is part of what the reader is sending, so it is prepended
      // once, here, and every downstream reader (the turn, the model, the
      // stored message) sees the same string. The title stays the reader's own
      // words.
      const outgoing = withQuote(text);
      const created = conversation === null;
      // The title is the reader's own words, not the appended document.
      const active = conversation ?? newConversation(activeModel, titleFromPrompt(typed || text));
      if (created) createdConversationRef.current = active.id;
      // A prompt that continues nothing has no parent id to point at, so the
      // store would read the new row as a legacy message stacked under the old
      // one. The fork timestamp is what marks it as a genuine second opening
      // prompt: a sibling of the saved turn, not a child of it.
      const replyParent = unansweredTurn?.parentId ?? null;
      // Photos are attachments on the stored user turn, so Evolu syncs them
      // with the message row and every linked device has the bytes. Keep the
      // same id order the composer staged.
      const storedPhotos: readonly MessageAttachment[] = photos.map((photo) => ({
        id: photo.id,
        type: photo.type,
        name: photo.name,
        size: photo.size,
        description: "",
        data: photo.data
      }));
      const input = {
        role: "user" as const,
        text: outgoing,
        deviceId: deviceIdRef.current,
        // The prompt continues the branch on screen, which after a switch is not
        // necessarily the newest message in the tree. A saved prompt with no
        // reply is answered by nothing, so the new text is its sibling: the send
        // goes out now and the unanswered prompt stays as another version of
        // this turn rather than being deleted or stacked above one answer.
        parentId: unansweredTurn === null ? (ordered[ordered.length - 1]?.id ?? null) : replyParent,
        ...(storedPhotos.length === 0 ? {} : { attachments: storedPhotos })
      };
      const userMessage =
        unansweredTurn !== null && replyParent === null
          ? createFork(active, messages, input)
          : createMessage(active, messages, input);

      if (created && controlRuntime !== null) {
        // Bind a target picked in this new chat to the conversation it is
        // creating, so hydration keeps the selection instead of reading NULL.
        controlRuntime.bindNewConversation(active.id);
      }

      // The user turn is committed before the request leaves. A failure, stop,
      // timeout, or trust loss never removes it; retry reuses it in place.
      try {
        // A turn that births the conversation carries the draft's project; a
        // turn continuing an existing one leaves its filing alone.
        await onAppendMessage(
          active,
          userMessage,
          created && newChatProject !== null ? { projectId: newChatProject.id } : undefined
        );
      } catch {
        // Nothing was dispatched, so this note names what actually failed: the
        // prompt never left. It must not inherit a label, an anchor, or a focus
        // request from an earlier attempt.
        setFailureTurnId(null);
        setFailureFocus(false);
        setFailure({
          title: "Not sent",
          message: "This message couldn't be saved, so it wasn't sent. Try again."
        });
        return false;
      }

      markFreshUserTurn(userMessage.id);
      // Store a new chat's selected execution target once its conversation row
      // exists. The first turn already routes with the in-memory target; this
      // write makes the choice survive a remount or another device.
      if (controlRuntime !== null) {
        try {
          await controlRuntime.persistTarget(active.id);
        } catch {
          // The selection remains active for this turn; a later switch rewrites it.
        }
      }
      // The message is stored. The composer's shelf is spent now, not when the
      // reply finishes: a document staged while the reply streams belongs to
      // the next message and must survive this one.
      accepted?.();

      // The text is now a message. Only a send that used the draft clears it: a
      // sent draft is never restored, and a spoken turn never deletes one. The
      // quote was serialized into that message, so it is spent too.
      if (usesDraft) {
        onDraftChange("");
        setQuote(null);
      }
      resetTransient();
      // A deliberate send is a "go": a queue paused by Stop or a timeout resumes
      // once this turn finishes.
      writeQueuePaused(false);

      const nextMessages = [...ordered, userMessage];
      // Non-continue spoken turns arrive with the checkpoint on the tap (or as
      // the spoken agent context); typed sends consume the active
      // conversation's checkpoint here. The note goes into this request only
      // and never into the stored message or its bubble.
      const cut =
        tap?.cutShort ??
        cutShort ??
        (tap === undefined ? voiceCheckpoints.take(conversation?.id ?? null) : null);
      if (agentMode && (nativeAgent !== null || controlRemoteActive)) {
        // The stored turn is the record; the agent answers it through its own
        // runtime, so neither the chat stream nor a queue drain belongs to it.
        // A spoken turn hears that run through the live-run tap instead. The
        // run reads the same string the stored turn holds, quote included,
        // with any cut note prepended to the agent prompt only.
        voiceCheckpoints.clear(active.id);
        voiceCheckpoints.clear(conversation?.id ?? null);
        await runAgentTurn(active.id, outgoing, cut ?? undefined, storedPhotos);
        return true;
      }
      const settled = await dispatch(active, await contextWithPhotos(nextMessages), nextMessages, {
        thinking: thinkingChoice,
        ...(tap === undefined ? {} : { onDelta: tap.onDelta }),
        ...(cut === null || cut === undefined ? {} : { cutNote: continuationCutNote(cut) })
      });
      // The reply this send started has ended. A spoken turn hears it here, not
      // when this promise resolves after the queue drain.
      tap?.onDone();
      await runQueue(settled, active);
      return true;
    },
    [
      connection,
      conversation,
      dispatch,
      draft,
      thinkingChoice,
      enqueue,
      messages,
      activeModel,
      modelError,
      modelPolicy,
      newChatProject,
      onAppendMessage,
      markFreshUserTurn,
      onDismissExternalError,
      onDraftChange,
      ordered,
      resetTransient,
      runQueue,
      unansweredTurn,
      withQuote,
      writeQueuePaused,
      agentMode,
      controlBlocker,
      controlRemoteActive,
      readOnly,
      controlRuntime,
      nativeAgent,
      runAgentTurn,
      voiceCheckpoints,
      contextWithPhotos,
      models,
      remoteTarget
    ]
  );

  const retryTurn = useCallback(async () => {
    if (readOnly || !conversation || !unansweredTurn || inFlightRef.current) return;
    onDismissExternalError();
    const settled = await dispatch(conversation, await contextWithPhotos(ordered), ordered, {
      thinking: thinkingChoice
    });
    await runQueue(settled, conversation);
  }, [
    conversation,
    contextWithPhotos,
    dispatch,
    ordered,
    onDismissExternalError,
    readOnly,
    runQueue,
    thinkingChoice,
    unansweredTurn
  ]);

  /**
   * Runs a failed agent turn's saved prompt again.
   *
   * The prompt is already a stored row, so its text is handed to the runtime
   * from the transcript: writing it again would put two identical questions
   * above one answer. The run is latched here, before the first await, because
   * the note only unmounts once `promptAgent` runs: `status`, `start` and
   * `consent` each leave a window in which a second press would start a second
   * run. A refusal releases the latch through `failAgentStart`, the same
   * one-note path a first attempt takes.
   */
  const retryAgentTurn = useCallback(
    async (workspaceRootOverride?: string) => {
      if (
        readOnly ||
        !conversation ||
        !unansweredTurn ||
        inFlightRef.current ||
        (nativeAgent === null && !(controlRuntime?.remoteActive ?? false))
      ) {
        return;
      }
      // The pressed control unmounts with the note. If it held the keyboard, hand
      // it back to the composer through the request a new chat already uses.
      const button = retryButtonRef.current;
      const focusWasOnButton =
        typeof document !== "undefined" && button !== null && document.activeElement === button;
      onDismissExternalError();
      agentRunRef.current = true;
      inFlightRef.current = true;
      setAgentRun(true);
      setStreamingText("");
      setWillThink(false);
      setInFlight(true);
      resetTransient();
      if (focusWasOnButton) setFocusRequest((current) => current + 1);
      let photos: readonly LocalPhoto[] = [];
      if (modelFor(models, activeModel).supportsImages === true) {
        if (unansweredTurn.attachments !== undefined && unansweredTurn.attachments.length > 0) {
          photos = unansweredTurn.attachments;
        } else {
          try {
            photos = await loadMessagePhotos(unansweredTurn.id);
          } catch {
            photos = [];
          }
        }
      }
      await runAgentTurn(
        conversation.id,
        unansweredTurn.text,
        undefined,
        photos,
        workspaceRootOverride
      );
    },
    [
      activeModel,
      controlRuntime,
      conversation,
      models,
      nativeAgent,
      onDismissExternalError,
      readOnly,
      resetTransient,
      runAgentTurn,
      unansweredTurn
    ]
  );

  /**
   * Opens the native picker only after the person presses Re-approve folder.
   * The host approves the chosen root in this process; if it changed, the
   * project's saved root is updated before the same start is retried.
   */
  const retryWorkspaceApproval = useCallback(async () => {
    if (
      !conversation ||
      !unansweredTurn ||
      inFlightRef.current ||
      reapprovePendingRef.current ||
      nativeAgent === null ||
      onReapproveProjectFolder === undefined
    ) {
      return;
    }
    reapprovePendingRef.current = true;
    let chosen: string | null = null;
    try {
      chosen = await onReapproveProjectFolder();
    } catch {
      chosen = null;
    } finally {
      reapprovePendingRef.current = false;
    }
    if (chosen === null) return;
    await retryAgentTurn(chosen);
  }, [conversation, nativeAgent, onReapproveProjectFolder, retryAgentTurn, unansweredTurn]);

  const discardTurn = useCallback(async () => {
    if (!conversation || !unansweredTurn || inFlightRef.current) return;
    // Discarding a sent turn says nothing about what is being typed now: the
    // draft stays where it is.
    resetTransient();
    onDismissExternalError();
    try {
      await onRemoveMessage(conversation.id, unansweredTurn.id);
    } catch {
      setFailure({ title: "Not removed", message: "The message couldn't be removed. Try again." });
    }
  }, [conversation, onDismissExternalError, onRemoveMessage, resetTransient, unansweredTurn]);

  /**
   * Retry on a partial reply replaces it: the interrupted message is removed
   * for real, then the same context is sent again through `dispatch`. Without
   * this the reader keeps a wrong-direction partial and has to retype.
   */
  const retryInterrupted = useCallback(async () => {
    if (conversation === null || connection === null || inFlightRef.current) return;
    const last = ordered[ordered.length - 1];
    if (last === undefined || last.role !== "assistant" || !interruptedIds.has(last.id)) return;

    onDismissExternalError();
    resetTransient();
    const kept = ordered.slice(0, -1);
    try {
      await onRemoveMessage(conversation.id, last.id);
    } catch {
      setFailure({
        title: "Not removed",
        message: "The interrupted reply couldn't be removed. Try again."
      });
      return;
    }
    setInterruptedIds((current) => {
      if (!current.has(last.id)) return current;
      const next = new Set(current);
      next.delete(last.id);
      return next;
    });
    const settled = await dispatch(conversation, await contextWithPhotos(kept), kept, {
      thinking: thinkingChoice
    });
    await runQueue(settled, conversation);
  }, [
    connection,
    contextWithPhotos,
    conversation,
    dispatch,
    interruptedIds,
    onDismissExternalError,
    onRemoveMessage,
    ordered,
    resetTransient,
    runQueue,
    thinkingChoice
  ]);

  /**
   * Editing a user turn forks; it never overwrites.
   *
   * The stored turn keeps its place and its whole continuation, and the new
   * text starts a sibling branch that becomes the one on screen. Nothing is
   * deleted, so the direction the reader abandoned is one control away. The
   * fork is committed before the request leaves and then answered, exactly like
   * a new prompt: an edited prompt with no reply would leave the composer
   * blocked on a turn the reader never meant to send.
   *
   * The boolean says whether the fork was stored. The editor closes only on
   * `true`, so a refused save (a reply started, or the store failed) keeps the
   * typed text instead of dropping it.
   */
  const editFork = useCallback(
    async (source: BranchTurn, text: string): Promise<boolean> => {
      if (conversation === null || inFlightRef.current || drainingRef.current) return false;
      const trimmed = text.trim();
      if (trimmed === "") return false;
      // Nothing changed, so there is nothing to fork and nothing to keep open.
      if (trimmed === source.message.text.trim()) return true;
      const at = activePath.findIndex((turn) => turn.message.id === source.message.id);
      if (at < 0) return false;

      onDismissExternalError();
      resetTransient();

      const fork = createFork(conversation, messages, {
        role: "user",
        text: trimmed,
        deviceId: deviceIdRef.current,
        // The edited turn's own parent is what makes the two siblings. A chain
        // would answer the old prompt instead of the new one.
        parentId: source.parentKey === BRANCH_ROOT ? null : source.parentKey,
        // The edited prompt is still about the photos that came with it.
        ...(source.message.attachments === undefined
          ? {}
          : { attachments: source.message.attachments })
      });

      try {
        await onAppendMessage(conversation, fork);
      } catch {
        setFailure({
          title: "Not saved",
          message: "The edited message couldn't be saved, so the original was kept."
        });
        return false;
      }

      setBranchChoices((current) => chooseBranch(current, source.parentKey, fork.id));

      const above = activePath.slice(0, at);
      const nextMessages = [...above.map((turn) => turn.message), fork];
      const settled = await dispatch(
        conversation,
        await contextWithPhotos(nextMessages),
        nextMessages,
        {
          thinking: thinkingChoice
        }
      );
      await runQueue(settled, conversation);
      return true;
    },
    [
      activePath,
      contextWithPhotos,
      conversation,
      dispatch,
      messages,
      onAppendMessage,
      onDismissExternalError,
      resetTransient,
      runQueue,
      thinkingChoice
    ]
  );

  /**
   * Regenerating a reply forks it, exactly like editing a prompt.
   *
   * The stored answer keeps its place and its text, and the new attempt is a
   * sibling at the same branch point: the reply names the prompt it already
   * answered, so both answers hang off one turn instead of the new one
   * continuing the old one. Nothing is deleted, so the answer the reader had is
   * one arrow away rather than gone.
   *
   * A reply in the middle of the transcript can be asked again too, and that is
   * deliberate: the branch point moves to the new version, so the turns below it
   * still belong to the answer it replaced and the visible path ends here until
   * the reader steps back with "previous". Every later turn stays stored and
   * reachable, and this is the same branch behaviour as editing a middle
   * prompt — the alternative, refusing the control on every reply but the last,
   * would make an older answer impossible to ask again.
   *
   * The request is the same `dispatch` a prompt uses — one abort controller,
   * one timeout, one trust check, one queue guard — and the context ends at the
   * prompt, so this is the same question asked again. Nothing is committed
   * until the stream produces text: a failure of any kind leaves the active
   * path exactly where it was and reports itself in the transcript's note.
   *
   * The reply is painted at its turn's position while it streams, and the
   * committed version replaces the live turn. The log may announce the new
   * answer as it would a sent one; the panel's status region is the reliable
   * part, and it also says the earlier answer is still here.
   *
   * A message queued while the new version streams drains afterwards, the same
   * way it does after a send, because that is what the queue caption promises
   * while the reply arrives. A queue paused by Stop stays paused: a regenerate
   * is a second attempt at an answer, not a "go" for text set aside earlier.
   */
  const regenerateReply = useCallback(
    async (turn: BranchTurn): Promise<void> => {
      if (conversation === null || connection === null) return;
      // A reply is arriving, a drain is appending turns, or a prompt is waiting
      // to be retried: forking now would race the first two and hide the third.
      if (inFlightRef.current || drainingRef.current || unansweredTurn !== null) return;

      const at = activePath.findIndex((item) => item.message.id === turn.message.id);
      const prompt = activePath[at - 1];
      // The control is not drawn on a reply with no prompt above it; this is
      // the same rule, kept where the request is made.
      if (at < 1 || prompt === undefined || prompt.message.role !== "user") return;

      onDismissExternalError();
      resetTransient();
      // The live turn takes this reply's place while the fork streams. The
      // stored answer is still there; it is simply not painted under the new
      // partial, which is what made a first attempt look like two answers.
      setForkingId(turn.message.id);

      const above = activePath.slice(0, at).map((item) => item.message);
      try {
        const settled = await dispatch(conversation, await contextWithPhotos(above), above, {
          fork: true,
          thinking: thinkingChoice,
          // The new attempt is the one on screen the moment it is stored, even
          // when the reader had switched to an older sibling of this reply.
          onCommitted: (message) => {
            setBranchChoices((current) => chooseBranch(current, prompt.message.id, message.id));
            // Select the new sibling and drop the live turn in one update, so
            // the committed reply never flashes the old one back first.
            setForkingId(null);
            setForkedId(message.id);
          }
        });
        // A failure or an empty attempt returns the path above the prompt, so
        // the note belongs to the reply the attempt left alone. Pin it there:
        // the end of the transcript may be several exchanges below a middle
        // reply, where a sighted reader would never see it.
        if (settled.length === above.length) {
          setFailureTurnId(turn.message.id);
          setFailureFocus(true);
        }
        // Only a turn that produced a reply leaves a tail to continue from: a
        // failed or empty attempt returns the path above the prompt, which
        // `runQueue` refuses as an unanswered question. A paused queue stays
        // paused either way.
        await runQueue(settled, conversation);
      } finally {
        // A failed or empty attempt committed nothing, so the answer it
        // replaced returns to the transcript.
        setForkingId(null);
      }
    },
    [
      activePath,
      connection,
      contextWithPhotos,
      conversation,
      dispatch,
      onDismissExternalError,
      resetTransient,
      runQueue,
      thinkingChoice,
      unansweredTurn
    ]
  );

  /**
   * Branches this chat from a completed turn.
   *
   * Everything is checked before the write: a reply in flight, a drain, a
   * paused or sending queue, the chat cap where the store truncates, the
   * message cap, and the store itself. A queue refuses the branch because the
   * branch navigates away and the queue belongs to the chat it was typed into
   * — the same policy `handleSelectConversation` applies. The new chat is
   * opened only after the write resolves, so a failed branch never looks like a
   * success.
   */
  const branchFromTurn = useCallback(
    async (turn: BranchTurn): Promise<void> => {
      if (conversation === null) return;
      if (writingBranchRef.current) return;
      if (inFlightRef.current || drainingRef.current) return;
      onDismissExternalError();

      const refuse = (message: string): void => {
        if (!mountedRef.current) return;
        setFailure({ title: BRANCH_FAILURE_TITLE, message });
        // The pressed turn can be far above the note. Put the sentence in view
        // where the refusal happened instead of writing it off screen.
        revealBranchNotice();
      };

      if (queueRef.current.length > 0) {
        refuse(M1_QUEUE_SWITCH_NOTICE);
        return;
      }

      const at = activePath.findIndex((item) => item.message.id === turn.message.id);
      if (at < 0) return;
      const path = activePath.slice(0, at + 1).map((item) => item.message);

      if (chatCapApplies && records.length + 1 > M1_MAX_STORED_CONVERSATIONS) {
        refuse(BRANCH_CHAT_CAP_NOTICE);
        return;
      }
      if (path.length > M1_MAX_STORED_MESSAGES) {
        refuse(BRANCH_MESSAGE_CAP_NOTICE);
        return;
      }

      let branch: ConversationRecord;
      try {
        branch = branchConversation(conversation, path, new Date());
      } catch {
        refuse(BRANCH_STORE_FAILURE);
        return;
      }

      const sourceId = conversation.id;
      writingBranchRef.current = true;
      setWritingBranch(true);
      try {
        await onWriteBranch(branch);
      } catch {
        writingBranchRef.current = false;
        if (!mountedRef.current) return;
        setWritingBranch(false);
        // Nothing moved, so the reader stays where the press happened.
        refuse(BRANCH_STORE_FAILURE);
        return;
      }
      writingBranchRef.current = false;
      if (!mountedRef.current) return;
      setWritingBranch(false);

      // The reader may have moved on while the write was in flight. Opening the
      // branch then would yank them back out of the chat they chose.
      if (activeConversationIdRef.current !== sourceId) return;
      // Mark the destination before the switch: the shell can commit and run
      // the conversation-change effect synchronously during the navigation.
      pendingBranchRef.current = branch.id;
      if (!onNavigateBranch(branch.id)) {
        pendingBranchRef.current = null;
        return;
      }
    },
    [
      activePath,
      chatCapApplies,
      conversation,
      onDismissExternalError,
      onNavigateBranch,
      onWriteBranch,
      records
    ]
  );

  /** One group per branch point on the path, oldest first. */
  const versionGroups = useMemo<M1BranchesVersionGroup[]>(() => {
    if (conversation === null) return [];
    const byId = new Map(messages.map((message) => [message.id, message] as const));
    const groups: M1BranchesVersionGroup[] = [];
    for (const turn of activePath) {
      if (turn.count < 2) continue;
      const parent = turn.parentKey === BRANCH_ROOT ? undefined : byId.get(turn.parentKey);
      groups.push({
        key: turn.parentKey,
        // The prompt a reply answers is the shared label; an edited prompt
        // shares the turn above it instead, which is the context it forks from.
        label: firstLine(parent?.text ?? conversation.title),
        currentId: turn.message.id,
        versions: turn.siblings.map((id) => ({
          id,
          excerpt: firstLine(byId.get(id)?.text ?? "")
        }))
      });
    }
    return groups;
  }, [activePath, conversation, messages]);

  /** Chats that start from this one, newest first, as the panel lists them. */
  const branchChats = useMemo<M1BranchesChat[]>(() => {
    if (conversation === null) return [];
    return records
      .filter(
        (record) => record.archivedAt == null && record.forkedFromConversationId === conversation.id
      )
      .sort(
        (a, b) =>
          conversationActivityAt(b) - conversationActivityAt(a) ||
          b.createdAt.localeCompare(a.createdAt) ||
          b.id.localeCompare(a.id)
      )
      .map((record) => ({
        id: record.id,
        title: conversationName(record),
        messageCount: record.messages.length,
        activityAt: new Date(conversationActivityAt(record)).toISOString()
      }));
  }, [conversation, records]);

  /**
   * One hop at a time, gathered from live rows and bounded by a visited set.
   * An archived or missing ancestor stops the walk: the panel shows what it can
   * prove, and the caption explains the rest.
   */
  const ancestry = useMemo<M1BranchesAncestor[]>(() => {
    if (conversation === null || conversation.forkedFromConversationId == null) return [];
    const seen = new Set<string>([conversation.id]);
    const chain: M1BranchesAncestor[] = [];
    let cursor = records.find(
      (record) => record.id === conversation.forkedFromConversationId && record.archivedAt == null
    );
    while (cursor !== undefined && !seen.has(cursor.id)) {
      seen.add(cursor.id);
      chain.unshift({ id: cursor.id, title: conversationName(cursor) });
      const parentId = cursor.forkedFromConversationId;
      cursor =
        parentId == null
          ? undefined
          : records.find((record) => record.id === parentId && record.archivedAt == null);
    }
    if (chain.length === 0) return [];
    return [
      ...chain,
      { id: conversation.id, title: conversationName(conversation), current: true }
    ];
  }, [conversation, records]);

  /**
   * The caption's truth, resolved from live rows. A title is never stored, so a
   * rename follows and a deleted origin can be named as gone. An archived row
   * resolves to `{ state: "archived" }`; on the synced path a missing row may
   * only be unsynced, which is why the shell says which absence this is.
   */
  const originCaption = useMemo<M1BranchOriginProps | null>(() => {
    if (conversation === null || conversation.forkedFromConversationId == null) return null;
    const originId = conversation.forkedFromConversationId;
    const origin = records.find((record) => record.id === originId && record.archivedAt == null);
    if (origin !== undefined) {
      return {
        state: "live",
        title: conversationName(origin),
        onOpen: () => onOpenConversation(origin.id)
      };
    }
    const archived = records.some((record) => record.id === originId && record.archivedAt != null);
    if (archived) return { state: "archived" };
    return { state: missingOrigin };
  }, [conversation, missingOrigin, onOpenConversation, records]);

  const openBranchChat = useCallback(
    (id: string) => {
      onBranchesOpenChange(false);
      // Only hold the destination's focus request when the shell actually
      // navigated. A refused switch leaves nothing pending to fire later.
      if (onOpenConversation(id)) pendingComposerFocusRef.current = id;
    },
    [onBranchesOpenChange, onOpenConversation]
  );

  const selectVersion = useCallback(
    (branchPoint: string, messageId: string) => {
      setBranchChoices((current) => chooseBranch(current, branchPoint, messageId));
      onBranchesOpenChange(false);
      // The sheet is still leaving; find the row after the next paint.
      revealBranchPoint(branchPoint);
    },
    [onBranchesOpenChange]
  );

  const verifying =
    trustStatus !== "verified" || connection === null || !liveSession || offline || trustBlocked;
  const verifyingReason = offline
    ? "Model selection resumes when you're back online."
    : !liveSession
      ? "Model selection resumes after sign-in is confirmed."
      : trustStatus === "unreachable"
        ? "Model selection is available after the security check."
        : undefined;
  // A saved prompt with no reply does not lock the field. A send while one is
  // waiting continues the branch the saved prompt hangs from, so the two are
  // versions of the same turn: the new text goes out now, and the old prompt
  // stays reachable through the version control instead of blocking the bar.
  const canSend =
    !readOnly &&
    draft.trim() !== "" &&
    !inFlight &&
    !verifying &&
    controlBlocker === null &&
    modelError === null;
  // Native shells have no chat-model queue: a turn typed during an agent run
  // would have no drain. The draft stays in the field until the run settles,
  // and the send control is simply unavailable in the meantime.
  const canQueue = inFlight && !verifying && !composerBlocked && !agentMode && draft.trim() !== "";
  /**
   * Regenerate is a send, so it is refused wherever a send would race or hide
   * something: the router is not verified, a reply is arriving, a queue is
   * draining, a prompt is waiting for a retry that a new branch would hide, or
   * this conversation is on the agent and has no agent retry yet.
   */
  const regenerateBlocked =
    readOnly || verifying || inFlight || draining || unansweredTurn !== null || agentMode;
  // A saved prompt no longer stops a queued turn: the queue is only paused by
  // the reader (Stop, a timeout) or the arrival of a reply.
  const queueState: M1QueueState = queuePaused || !inFlight ? "paused" : "sending";

  const failureNote = failure;
  /**
   * A note that names a reply is drawn with that reply. If the branch moved
   * away and the reply is no longer on the path, the note returns to the end
   * of the transcript instead of disappearing with it.
   */
  const anchoredFailure =
    failure !== null &&
    failureTurnId !== null &&
    ordered.some((message) => message.id === failureTurnId);
  const externalNotice = externalError !== null && failureNote === null ? externalError : null;
  const emptyNotice = failure?.message ?? externalNotice;

  /**
   * A thinking change applies to this session even when the profile cannot
   * store it; only the next launch loses it. Queued text keeps the level it
   * was queued with.
   */
  const changeThinking = (choice: M1ThinkingChoice) => {
    writeThinkingPreference(choice);
    setThinkingChoice(choice);
  };

  /**
   * One permission at a time. The answered id is dropped locally the moment the
   * reply resolves, so the card cannot linger under a new request.
   */
  const permission =
    live.permission !== null && live.permission.requestId !== answeredPermission
      ? live.permission
      : null;
  const permissionSeconds =
    permission === null ? 0 : Math.max(0, Math.ceil((permission.expiresAt - permissionNow) / 1000));

  const voiceCheckIn = useCallback(
    async (signal: AbortSignal): Promise<string> => {
      if (connection === null) return "";
      const context = await contextWithPhotos(ordered);
      const prompt =
        "The user has been silent for a while during a hands-free voice conversation. " +
        "Say one short, natural spoken check-in, such as asking whether they need anything. " +
        "Use at most 12 words, plain text only, and reply with only that sentence.";
      const messages: ContextMessage[] = [...context, { role: "user", content: prompt }];
      const reply = await streamChat(connection.client, messages, activeModel, {
        signal,
        getToken,
        ...(cacheSecret === undefined ? {} : { cacheSecret }),
        digestGuard,
        contextWindow: contextWindowFor(models, activeModel)
      });
      return reply.text.replace(/\s+/g, " ").trim().slice(0, 240);
    },
    [
      connection,
      contextWithPhotos,
      ordered,
      streamChat,
      activeModel,
      getToken,
      cacheSecret,
      digestGuard,
      models
    ]
  );

  /**
   * Hands-free voice, wired to this chat's own send. The loop owns the turn and
   * this hook owns the mode's exits; the composer below only carries the entry
   * control, and the bar above it says where the turn is.
   */
  const voice = useM1VoiceLoop({
    enabled: voiceChat && !background && !voiceLocked,
    // The reply's deltas reach the loop after the screen has them. A chat turn
    // ends with the stream this send awaited; an agent turn with the run's own
    // settle. A refusal is not a failure: it carries its own sentence.
    send: async (text, handlers, context) => {
      if (agentMode && nativeAgent !== null) {
        // The runtime answers one prompt at a time and has no queue drain, so a
        // second spoken turn has nowhere to go while this one is live. Refusing
        // is honest; queueing it would leave the loop waiting on a reply no one
        // will dispatch.
        if (inFlightRef.current) throw new VoiceTurnRefused(VOICE_TURN_PENDING);
        // An agent conversation has no stream this call returns with: the reply
        // arrives as run events. Arm the tap, dispatch, and let the run's own
        // settle end the turn, so the loop listens again only when the agent has
        // finished answering.
        const turn: AgentVoiceTurn = { handlers, started: false, ended: false };
        agentVoiceRef.current = turn;
        let stored: boolean;
        try {
          stored = await send(text, undefined, undefined, undefined, context?.cutShort);
        } catch (error) {
          if (agentVoiceRef.current === turn) agentVoiceRef.current = null;
          throw error;
        }
        if (!stored) {
          if (agentVoiceRef.current === turn) agentVoiceRef.current = null;
          throw voiceRefusal(unansweredTurn !== null);
        }
        return;
      }
      const stored = await send(text, undefined, {
        onDelta: handlers.onDelta,
        onDone: handlers.onDone,
        ...(context?.cutShort === undefined ? {} : { cutShort: context.cutShort })
      });
      if (!stored) throw voiceRefusal(unansweredTurn !== null);
    },
    checkIn: voiceCheckIn,
    checkpoints: voiceCheckpoints,
    conversationId: conversation?.id ?? null,
    signedIn: liveSession,
    // The explicit failure note, not the unanswered one: a saved prompt whose
    // reply is still streaming is the normal middle of a turn, not a failure.
    failed: failure !== null,
    ...(voiceDevices ?? {})
  });

  /**
   * The microphone's level while the mode listens. The loop subscribes to the
   * engine's level for the session it holds, so both the desktop and phone
   * captures — which publish samples while the mode listens — are what each
   * orb waves from. The device seam can stand in for a level in a test.
   *
   * The orb reads this function directly on each animation frame and paints its
   * bars outside React, so a sample never re-renders the chat around it.
   */
  useEffect(() => {
    if (voiceLocked && voice.active) void voice.stop();
  }, [voiceLocked, voice.active, voice.stop]);

  const voiceLevelActive = voice.active && voice.state === "listening" && !voice.muted;
  const voiceLevelRead = voiceDevices?.level ?? voice.level;

  /**
   * Whether the phone's deck is open. The mode starts centred with the chat
   * hidden; dragging the orb down (or pressing the hint) opens the real chat
   * with the deck docked at the bottom. Leaving the mode resets it so the next
   * call starts at centre stage again.
   */
  const [voicePhoneOpen, setVoicePhoneOpen] = useState(false);
  useEffect(() => {
    if (!voice.active || !compact) setVoicePhoneOpen(false);
  }, [voice.active, compact]);
  useEffect(() => {
    if (!compact || !voice.active || !voicePhoneOpen) return;
    const log = logRef.current;
    if (log !== null) log.scrollTop = log.scrollHeight;
  }, [compact, voice.active, voicePhoneOpen]);

  /**
   * The orb above the composer. An error keeps it up without a mode so the
   * reason has somewhere to be said: a mode that could not start must not look
   * like it did nothing. It is a row in the composer's column, never a surface
   * over the conversation.
   */
  const voiceOrb =
    // On a phone the mode is the screen below, not a row above the composer.
    // The row is kept only for a mode that could not start, which has no
    // screen of its own and must still say why.
    (!compact || !voice.active) && (voice.active || voice.error !== null) ? (
      <M1VoiceMode
        state={voice.state}
        error={voice.error}
        levelActive={voiceLevelActive}
        levelRead={voiceLevelRead}
        muted={voice.muted}
        permissionPending={permission !== null}
        onStop={() => void voice.stop()}
        onInterrupt={() => void voice.interrupt()}
      />
    ) : null;

  /**
   * The phone's voice screen. A 390 px window has no room for the conversation
   * and a large orb at once, so the mode starts centred on the orb with the chat
   * hidden. Dragging the orb down docks it into a bottom deck and reveals the
   * real conversation above, read from the same stream and transcript as typed
   * chat. The desktop keeps the orb above the composer. A phone keeps that orb
   * row for the state it still owns — a mode that could not start — because a
   * failed start must say why without covering the chat.
   */
  const speakingReply =
    voice.active && voice.state === "speaking"
      ? (() => {
          const reply = voice.transcript.reply;
          if (reply !== null && reply.trim() !== "") return reply;
          const lines = voice.transcript.lines;
          for (let index = lines.length - 1; index >= 0; index -= 1) {
            const line = lines[index];
            if (line?.speaker === "agent") return line.committed;
          }
          return null;
        })()
      : null;
  // The phone's composer is hidden while the voice screen runs, so the pending
  // permission card travels with the screen instead. The screen owns the one
  // live region, so the countdown is not announced a second time.
  const voicePhonePermission =
    permission === null ? null : (
      <AgentPermissionCard
        key={permission.requestId}
        toolName={permission.toolName}
        summary={permission.summary}
        secondsLeft={permissionSeconds}
        busy={permissionBusy}
        deviceTool={permission.deviceTool}
        rememberable={permission.canRemember}
        remoteAlias={permission.remoteAlias}
        countdownLive={false}
        onApprove={(remember) => void respondPermission(true, remember)}
        onDeny={() => void respondPermission(false, false)}
      />
    );
  const voicePhone =
    compact && voice.active ? (
      <M1VoicePhone
        state={voice.state}
        error={voice.error}
        muted={voice.muted}
        levelActive={voiceLevelActive}
        levelRead={voiceLevelRead}
        speakingReply={speakingReply}
        permission={voicePhonePermission}
        onStop={() => void voice.stop()}
        onInterrupt={() => void voice.interrupt()}
        onToggleMute={() => void voice.toggleMute()}
        open={voicePhoneOpen}
        onOpenChange={setVoicePhoneOpen}
      />
    ) : null;
  const voicePhoneCentred = voicePhone !== null && !voicePhoneOpen;
  const phoneVoiceActive = voicePhone !== null;

  const composer = (
    <M1Composer
      value={draft}
      onChange={onDraftChange}
      conversationId={conversation?.id}
      onSubmit={(message, accepted, photos) =>
        send(message, accepted, undefined, true, undefined, photos)
      }
      onStop={stop}
      inFlight={inFlight || remoteHostStopping}
      canSend={canSend}
      verifying={verifying}
      verifyingReason={verifyingReason}
      blocked={composerBlocked}
      blockedReason={composerBlockedReason}
      trustSurface={surface}
      trustOpen={trustOpen}
      onToggleTrust={onToggleTrust}
      onRetryTrust={onRetryTrust}
      onAcceptTrust={onAcceptTrust}
      onOpenTrustDetails={onOpenTrustDetails}
      now={now}
      focusRequest={focusRequest}
      quote={quote}
      onClearQuote={() => setQuote(null)}
      variant={ordered.length === 0 ? "start" : "thread"}
      projectControl={
        <ProjectPicker
          variant="compact"
          projects={projects}
          currentProjectId={
            conversation === null ? (newChatProject?.id ?? null) : (conversation.projectId ?? null)
          }
          projectTargets={projectTargets}
          draftTarget={draftTarget}
          projectRoots={projectRoots}
          canChooseFolder={canChooseFolder}
          canCreateProject={canCreateProject}
          onSelectProject={(projectId) => {
            if (conversation === null) onSelectNewChatProject(projectId);
            else onAssignConversationProject(conversation.id, projectId);
          }}
          onChooseFolder={onChooseProjectFolder}
          onPickFolder={onPickProjectFolder}
          onCreateProject={onCreateNewChatProject}
          notice={null}
        />
      }
      model={activeModel}
      models={models}
      modelsState={modelsState}
      onSelectModel={onSelectModel}
      onRequestModels={onRequestModels}
      onOpenPlans={onOpenPlans}
      proModelHint={proModelHint}
      maxModelHint={maxModelHint}
      modelPolicy={modelPolicy.status === "ready" ? modelPolicy.entries : null}
      modelTier={modelPolicy.tier}
      policyNotice={modelPolicy.notice}
      thinking={thinkingChoice}
      onSelectThinking={changeThinking}
      {...(controlsAvailable && webPort !== undefined
        ? { webSearchEnabled: webEnabled, onToggleWebSearch: changeWebSearch }
        : {})}
      agentMode={agentMode}
      agentAvailable={nativeAgent !== null || controlRemoteActive}
      photoInput={{
        supported: modelFor(models, activeModel).supportsImages === true,
        modelName: modelFor(models, activeModel).name,
        ...(agentMode && (remoteTarget !== null || controlRemoteActive)
          ? { reason: "Photos aren't available when Cottage runs on another device." }
          : {})
      }}
      {...(processPhoto === undefined ? {} : { processPhoto })}
      queue={{
        items: queue,
        state: queueState,
        error: queueError,
        canQueue,
        onQueue: (message) => enqueue(message),
        onRemove: removeQueued,
        onResume: resumeQueue
      }}
      voiceChat={voiceChat}
      voiceActive={voice.active}
      voiceMuted={voice.muted}
      voiceLocked={voiceLocked}
      voiceLockedHint={voiceLockedHint}
      {...(voiceDevices?.dictation === undefined
        ? {}
        : { dictationEngine: voiceDevices.dictation })}
      onToggleVoice={() => {
        if (voice.active) void voice.stop();
        else if (!voiceLocked) void voice.start();
      }}
      onToggleVoiceMute={() => void voice.toggleMute()}
      // Typing is leaving: the field belongs to the reader again, and the
      // words they typed stay where they typed them.
      onVoiceTyping={() => {
        if (voice.active) void voice.stop();
      }}
    />
  );

  const trayHasControls = executionDevice !== null || trayPermissionPicker !== null;
  const trayHasContent = trayHasControls || pickerNotice !== null;
  // The start screen's attached tray continues under the composer once the
  // first prompt lands. It exists only when it still carries a control or notice.
  const threadTray =
    ordered.length > 0 && trayHasContent ? (
      <div className="m1-start-tray" data-testid="m1-thread-tray">
        {pickerNotice ? (
          <div className="m1-start-tray-notices">
            <p
              role="status"
              data-testid="m1-project-picker-notice"
              className="text-m1-xs leading-5 text-m1-ink-3"
            >
              {pickerNotice}
            </p>
          </div>
        ) : null}
        {trayHasControls ? (
          <div className="m1-start-tray-row">
            {executionDevice === null ? null : (
              <ExecutionDeviceControl
                {...executionDevice}
                variant="tray"
                inlineNotice={false}
                className="min-w-0 flex-1"
              />
            )}
            {trayPermissionPicker}
          </div>
        ) : null}
      </div>
    ) : null;
  const composerSurface =
    ordered.length > 0 ? (
      <div
        className="m1-thread-console"
        data-testid="m1-thread-console"
        data-state={composerBlocked ? "blocked" : undefined}
      >
        {composer}
        {threadTray}
      </div>
    ) : (
      composer
    );

  // Two disclosures live where the user writes: a discarded draft, and a
  // browser that cannot store the pin, so it has no change detection at all.
  const composerSlot = (
    <div className="flex w-full flex-col gap-3">
      {notice}
      {modelError === null ? null : (
        <div
          role="alert"
          data-testid="m1-model-policy-error"
          className="flex flex-wrap items-center justify-between gap-2 text-m1-sm leading-5 text-m1-danger"
        >
          <span>{modelError}</span>
          {onOpenPlans === undefined ? null : (
            <M1Button
              type="button"
              variant="secondary"
              size="sm"
              onClick={(event) => onOpenPlans(event.currentTarget)}
            >
              See plans
            </M1Button>
          )}
        </div>
      )}
      {modelNoticeText === null ? null : (
        <p
          role="status"
          data-testid="m1-model-policy-notice"
          className="text-m1-sm leading-5 text-m1-ink-3"
        >
          {modelNoticeText}
        </p>
      )}
      {draftNotice === null ? null : (
        <p
          role="status"
          data-testid="m1-draft-notice"
          className="text-m1-sm leading-5 text-m1-ink-3"
        >
          {draftNotice}
        </p>
      )}
      {digestNotice === null ? null : (
        <p
          role="status"
          data-testid="m1-digest-unstored"
          className="text-m1-sm leading-5 text-m1-ink-3"
        >
          {digestNotice}
        </p>
      )}
      {/* The question sits in the composer's column, 12px above the sheet: it
          is about the next action, not about the transcript. */}
      {permission === null ? null : (
        <AgentPermissionCard
          key={permission.requestId}
          toolName={permission.toolName}
          summary={permission.summary}
          secondsLeft={permissionSeconds}
          busy={permissionBusy}
          deviceTool={permission.deviceTool}
          rememberable={permission.canRemember}
          remoteAlias={permission.remoteAlias}
          onApprove={(remember) => void respondPermission(true, remember)}
          onDeny={() => void respondPermission(false, false)}
        />
      )}
      {composerSurface}
    </div>
  );

  /**
   * The bottom stack, and the one place it is described. Both states end the
   * same way: the sheet, then the viewport edge — 24px on the desktop, 16px on a
   * phone, each plus the bottom inset the activity publishes as `--m1-safe-b`,
   * so a landscape phone or a tablet with an indicator keeps its bar above the
   * chrome instead of losing the inset at the `md` breakpoint. Android reports
   * the browser inset as 0; the variable is where the gesture bar's height
   * actually arrives.
   *
   * The space above the sheet differs by state on purpose. A live thread fills
   * the log, so the log's own 32px bottom padding is the real distance from its
   * last element to the sheet. The start screen has nothing to scroll: its
   * headline and seeds are centred in the whole space above the dock (185px at
   * 1280x800), and that column's 32px bottom padding is only the floor that
   * keeps them from reaching the sheet when the window is short.
   *
   * The dock is shared; the field inside it is not yet identical. The start
   * variant centres a 42px field in its sheet and the thread variant top-aligns
   * a 24px one, so the textarea sits 16px lower on the start screen than in a
   * thread. That geometry belongs to the composer surface, not to this stack.
   *
   * Below the sheet the column keeps one 12px gap for whatever closes the
   * stack. Nothing renders there today, so the sheet's own bottom is the last
   * measurement; the gap is defined here rather than at the closing block's
   * call site so a line under the sheet can never sit in the scrolling log and
   * drift a state away from the composer.
   *
   * Every value is a container gap or the dock's own padding. Nothing here is a
   * margin, so no value has to be cancelled by the first or last child.
   */
  const composerDock = (jump: ReactNode) => (
    <div
      className={`relative shrink-0 ${M1_COMPOSER_GUTTER} before:pointer-events-none before:absolute before:inset-x-0 before:-top-8 before:h-8 before:bg-gradient-to-t before:from-m1-canvas before:to-transparent before:content-['']`}
    >
      <div className="mx-auto flex w-full max-w-[816px] flex-col gap-2 px-4 pb-[calc(var(--m1-safe-b)+16px)] md:px-6 md:pb-[calc(var(--m1-safe-b)+24px)]">
        {jump}
        {/* The orb is a row above the sheet, in this column: the conversation
            above it and the composer below it keep their places. */}
        {voiceOrb}
        {/* The sheet and whatever closes the stack: 12px apart. */}
        <div className="flex flex-col gap-3">{composerSlot}</div>
      </div>
    </div>
  );

  /**
   * Cards a tool-only turn left without a reply id, placed in the turn they
   * ran in. A live run's cards belong to the turn it is still writing, so no
   * stored reply claims them until that reply lands.
   */
  const adoptedByMessage = useMemo(
    () => assignOrphanRows(tools.orphans, ordered),
    [ordered, tools.orphans]
  );

  /**
   * The trace of every stored reply: its own cards plus the ownerless cards its
   * turn produced. Placement is per turn, so a card can never move to another
   * reply.
   */
  const traceByMessage = useMemo(() => {
    const map = new Map<string, readonly AgentTraceStep[]>();
    for (const message of ordered) {
      if (message.role !== "assistant") continue;
      const own = tools.stepsByMessage.get(message.id) ?? NO_TRACE_ROWS;
      const adopted = adoptedByMessage.get(message.id) ?? NO_TRACE_ROWS;
      if (own.length === 0 && adopted.length === 0) continue;
      map.set(message.id, traceSteps(mergeTraceRows(own, adopted)));
    }
    return map;
  }, [adoptedByMessage, ordered, tools.stepsByMessage]);

  /**
   * The live trace: the cards its stored row already names, plus the calls that
   * are running before that row exists. Orphans belong to this run while it is
   * live; the stored map leaves them alone until the run settles, so a card is
   * never painted twice.
   */
  const liveSteps = useMemo<readonly AgentTraceStep[]>(() => {
    if (!agentRun) return NO_TRACE_STEPS;
    const own =
      live.activeMessageId === null
        ? NO_TRACE_ROWS
        : (tools.stepsByMessage.get(live.activeMessageId) ?? NO_TRACE_ROWS);
    const running = tools.orphans.filter((row) => row.status === "running");
    if (own.length === 0 && running.length === 0) return NO_TRACE_STEPS;
    return traceSteps(mergeTraceRows(own, running));
  }, [agentRun, live.activeMessageId, tools.orphans, tools.stepsByMessage]);

  if (background) return null;

  /**
   * Reasoning for the turn still in flight. The native agent keeps its own
   * ordered parts; the browser path mirrors what streamed into the turn.
   */
  const liveThinking = agentMode ? live.thinking : streamingThinking;

  /** The stored row for the live turn has landed: the live copy gives way. */
  const liveStored =
    live.activeMessageId !== null && ordered.some((message) => message.id === live.activeMessageId);

  /**
   * Tool detail is a device preference, not part of the conversation. It is
   * read on each render: the settings page writes it, and returning to the
   * transcript is a render, so the switch takes effect without a reload.
   */
  const verboseTrace = readPreferences().showToolDetail;

  /**
   * The turn that has not been stored yet. It belongs to the exchange above it,
   * so it renders inside that exchange and inherits the 16px gap — a reply that
   * moved 32px away from its own prompt while it streamed would jump when it
   * landed.
   */
  const voiceTarget = voice.active ? "voice" : undefined;
  const liveTurn =
    (hasVisibleStreamText || liveThinking.length > 0) && forkingId === null && !liveStored ? (
      // Markdown can render focusable links and code-block copy controls.
      // `inert` keeps the live region out of the tab order and the
      // accessibility tree until it is committed.
      <div
        key="live-turn"
        data-testid="m1-streaming-turn"
        aria-hidden="true"
        aria-live="off"
        {...({ inert: "" } as Record<string, string>)}
      >
        <M1LiveStreamingReply
          store={streamTextStore}
          thinking={liveThinking}
          steps={liveSteps}
          verbose={verboseTrace}
          spokenTarget={voiceTarget}
        />
      </div>
    ) : inFlight &&
      !hasVisibleStreamText &&
      liveThinking.length === 0 &&
      forkingId === null &&
      !liveStored ? (
      <M1AssistantPending
        key="live-turn"
        thinking={willThink && !remoteSetup}
        {...(remoteSetup ? { label: "Setting up this machine…" } : {})}
      />
    ) : null;

  /**
   * One stored message, with its failure note when the note is anchored to it.
   * The turn keeps its identity at its branch point, not on the message id:
   * switching siblings swaps the text in place, so the pressed arrow keeps
   * focus and its count's live region is not remounted (which would drop the
   * announcement).
   */
  const renderTurn = (message: Message): ReactNode => {
    const turn = branchTurns.get(message.id);
    const key = turn?.parentKey ?? message.id;

    // A fork repaints the reply it is replacing, in that reply's place. Painting
    // the live turn after the log instead put two answers on screen and then
    // moved the new one up when it was stored.
    if (message.role === "assistant" && message.id === forkingId) {
      return (
        <div key={key} data-testid="m1-regenerating-turn">
          {!hasVisibleStreamText && liveThinking.length === 0 ? (
            <M1AssistantPending thinking={willThink} />
          ) : (
            <div
              data-testid="m1-streaming-turn"
              aria-hidden="true"
              aria-live="off"
              {...({ inert: "" } as Record<string, string>)}
            >
              <M1LiveStreamingReply
                store={streamTextStore}
                thinking={liveThinking}
                messageId={message.id}
                spokenTarget={voiceTarget}
                reservedActionRow="versions"
              />
            </div>
          )}
        </div>
      );
    }

    // The failed attempt leaves this turn alone, so the note is painted with
    // it. The reply's actions join the turn's layout while that note is
    // present, which is what keeps the note out of their hit boxes.
    const anchoredNote = failure !== null && failureTurnId === message.id ? failure : null;

    const node =
      message.role === "user" ? (
        <M1UserMessage
          key={key}
          text={message.text}
          writeText={writeText}
          messageId={message.id}
          attachments={message.attachments}
          // A stored turn can always be rewritten; the rewrite forks, so the
          // answer it already has is kept. The editor stays open unless the
          // fork was actually stored.
          onEdit={
            agentMode || conversation === null || turn === undefined
              ? undefined
              : (text) => editFork(turn, text)
          }
          editDisabled={inFlight || draining || connection === null}
          onBranch={
            conversation === null || turn === undefined
              ? undefined
              : () => void branchFromTurn(turn)
          }
          branchingDisabled={inFlight || draining || writingBranch}
          branchCount={branchCounts.get(message.id) ?? 0}
          branch={branchControlOf(turn, "prompt")}
          readAloudLocked={voiceLocked}
          readAloudHint={voiceLockedHint}
          onQuote={(text) => setQuote({ text, role: "user" })}
          enter={message.id === freshUserTurnId}
          // The saved prompt owns its own recovery: the note is for a failure
          // with a reason, and this is the turn that failed. With no note, the
          // row still says it is unanswered and still offers both ways out.
          status={
            failure === null &&
            turnRecoveryAllowed &&
            unansweredTurn !== null &&
            message.id === unansweredTurn.id ? (
              <M1TurnRecovery
                enter={liveTurnIdsRef.current.has(message.id)}
                retryLabel={agentMode ? "Try again" : "Retry"}
                retryAriaLabel={agentMode ? "Try again" : "Retry last turn"}
                onRetry={() => void (agentMode ? retryAgentTurn() : retryTurn())}
                onDiscard={() => void discardTurn()}
              />
            ) : undefined
          }
        />
      ) : (
        <M1AssistantMessage
          key={key}
          text={message.text}
          writeText={writeText}
          messageId={message.id}
          spokenTarget={
            voiceTarget !== undefined &&
            liveTurn === null &&
            forkingId === null &&
            message.id === lastMessage?.id
              ? "voice"
              : undefined
          }
          thinking={message.thinking}
          steps={traceByMessage.get(message.id)}
          verbose={verboseTrace}
          interrupted={interruptedIds.has(message.id)}
          onRetry={
            !agentMode && message.id === lastMessage?.id && interruptedIds.has(message.id)
              ? () => void retryInterrupted()
              : undefined
          }
          retryDisabled={inFlight || draining}
          // Every completed reply can be asked for again. The fork keeps this
          // answer as its sibling, so the control is a second version, not a
          // delete. A reply with no prompt above it has nothing to ask again,
          // so the control is not drawn at all.
          onRegenerate={
            agentMode ||
            conversation === null ||
            turn === undefined ||
            !regenerableReplies.has(message.id)
              ? undefined
              : () => void regenerateReply(turn)
          }
          regenerateDisabled={regenerateBlocked}
          onBranch={
            conversation === null || turn === undefined
              ? undefined
              : () => void branchFromTurn(turn)
          }
          branchingDisabled={inFlight || draining || writingBranch}
          branchCount={branchCounts.get(message.id) ?? 0}
          branch={branchControlOf(turn, "reply")}
          branchFocus={message.id === forkedId}
          onBranchFocus={clearForkedFocus}
          // The live edge is the one row a reader can act on without looking
          // for it, and it must clear the composer. Every older reply, and the
          // recovery states above, own their own rows.
          actionsInFlow={anchoredNote !== null || message.id === lastMessage?.id}
          revealed={message.id === lastMessage?.id}
          readAloudLocked={voiceLocked}
          readAloudHint={voiceLockedHint}
          onQuote={(text) => setQuote({ text, role: "assistant" })}
        />
      );

    // Always wrapped, so the reply keeps its identity when the note appears or
    // clears. The wrapper also keeps the note inside the turn's own slot: the
    // exchange's 16px gap runs between turns, not between a reply and the note
    // that explains it, so this column's own `gap-4` is what spaces the two.
    return (
      <div key={key} className="flex flex-col gap-4">
        {node}
        {anchoredNote === null ? null : (
          <M1FailureNotice
            title={anchoredNote.title}
            message={anchoredNote.message}
            focusOnMount={failureFocus}
            onFocusConsumed={clearFailureFocus}
          />
        )}
      </div>
    );
  };

  /**
   * The transcript's closing notices. They are alternatives — a failure note, or
   * the external error that replaces it — so the column owns the 16px above
   * whichever renders and the 12px between them if both ever appear. Neither
   * child carries a margin: the note is a block with no outer spacing, and the
   * error line has none either.
   */
  const transcriptNotices: ReactNode[] = [];
  if (failureNote !== null && !anchoredFailure) {
    // One recovery action per mode, and the note never offers a turn to retry
    // that is not there. An agent run retries the stored prompt; chat retries
    // the request. A saved prompt is enough on its own: whether the run failed
    // in this session or was reloaded with no answer, the same stored text can
    // be handed to the runtime again. A saved project root this process has not
    // approved needs a fresh picker choice before that retry can succeed.
    const agentRetry = agentMode && unansweredTurn !== null;
    const needsWorkspaceApproval =
      agentRetry &&
      failureNote.workspaceApprovalRequired === true &&
      onReapproveProjectFolder !== undefined;
    transcriptNotices.push(
      <M1FailureNotice
        key="failure"
        title={failureNote.title}
        message={failureNote.message}
        onRetry={
          needsWorkspaceApproval
            ? () => void retryWorkspaceApproval()
            : agentRetry
              ? () => void retryAgentTurn()
              : unansweredTurn !== null && !agentMode
                ? () => void retryTurn()
                : undefined
        }
        retryLabel={
          needsWorkspaceApproval ? "Re-approve folder" : agentRetry ? "Try again" : undefined
        }
        retryRef={retryButtonRef}
        onDiscard={unansweredTurn ? () => void discardTurn() : undefined}
      />
    );
  }
  if (externalNotice !== null) {
    transcriptNotices.push(
      <p key="external" role="alert" className="text-m1-sm leading-[1.1875rem] text-m1-danger">
        {externalNotice}
      </p>
    );
  }

  const remoteHostActivity =
    remoteHostController !== null && (remoteHostController.loading || showRemoteHostNotice) ? (
      <div data-testid="m1-remote-run-activity" className="mx-auto w-full max-w-[644px] pb-8">
        <div className="flex flex-col gap-3">
          {remoteHostController.loading ? <RemoteRunSkeleton /> : null}
          <RemoteRunNotice
            controller={remoteHostController}
            onRetry={controlRuntime?.retryController}
          />
        </div>
      </div>
    ) : null;

  return (
    <div className="relative flex min-h-0 flex-1 flex-col">
      {/* One read-aloud live region for the transcript. The per-turn controls
          publish state through `aria-pressed`; only this line speaks. On a
          phone the voice screen owns the one live region for the call, so these
          chat regions leave the tree with the chat behind it: a second polite
          region would announce over the mode's state line. */}
      {voicePhone === null ? <M1ReadAloudAnnouncer /> : null}
      {/* One completion region, outside the log and always mounted. The log
          may speak the committed reply; this line is the reliable context, and
          it adds what the log cannot say — that the earlier answer is still
          here. The child is keyed by the announcement's sequence so an
          identical second sentence is a new node and is spoken too. */}
      {voicePhone === null ? (
        <p
          data-testid="m1-turn-announcement"
          role="status"
          aria-live="polite"
          aria-atomic="true"
          className="m1-sr-only pointer-events-none"
        >
          {announcement === null ? null : <span key={announcement.seq}>{announcement.text}</span>}
        </p>
      ) : null}
      {/*
        The chat, the transcript and the composer are the screen voice mode
        runs on, not something it hides: a spoken turn is read in the same log
        as a typed one, and every control keeps working. On the desktop only the
        orb above the composer is added while the mode is on. A phone shows
        `voicePhone` instead: centred it covers the chat, and docked it leaves
        the real conversation above the deck. The row below stays for a mode
        that could not start.
      */}
      <div
        data-testid="m1-chat-body"
        className="flex min-h-0 flex-1 flex-col"
        // The phone's centred voice screen covers the chat, so the chat behind
        // it is inert while it is centred: nothing focused in the covered
        // composer can take a keystroke, and the screen reader has one screen,
        // not two. When the deck is open the chat is the normal conversation
        // again and stays reachable.
        {...(voicePhoneCentred ? ({ inert: "" } as Record<string, string>) : {})}
      >
        {agentNotice.notice === null ? null : (
          <div
            data-testid="m1-agent-notice"
            role="status"
            className="mx-auto flex w-full max-w-[896px] items-start gap-3 px-4 pt-3 md:px-6"
          >
            <p className="min-w-0 flex-1 break-words text-m1-sm leading-[1.1875rem] text-m1-ink-2">
              {agentNotice.notice.message}
            </p>
            <M1Button
              type="button"
              variant="ghost"
              size="sm"
              aria-label="Dismiss notice"
              onClick={agentNotice.dismiss}
            >
              Dismiss
            </M1Button>
          </div>
        )}
        {agentReceipt.receipt === null ? null : (
          <div
            data-testid="m1-agent-receipt"
            role="status"
            className="mx-auto flex w-full max-w-[896px] items-start gap-3 px-4 pt-2 md:px-6"
          >
            <p
              className={`min-w-0 flex-1 break-words text-m1-sm leading-[1.1875rem] ${
                agentReceipt.receipt.decision === "allow" ||
                agentReceipt.receipt.decision === "modeApproved" ||
                agentReceipt.receipt.decision === "askApproved"
                  ? "text-m1-ink-2"
                  : "text-m1-danger"
              }`}
            >
              {receiptLine(agentReceipt.receipt)}
            </p>
            <M1Button
              type="button"
              variant="ghost"
              size="sm"
              aria-label="Dismiss receipt"
              onClick={agentReceipt.dismiss}
            >
              Dismiss
            </M1Button>
          </div>
        )}
        {ordered.length === 0 ? (
          <>
            {/* The composer sits inside this scroller on the start screen, so a
              one-sided reserved gutter would pull it 5.5px left of the thread's
              axis — the first send would move the field. Below `m1-wide` the
              bar is hidden; from `m1-wide` up the reserve is symmetric, so the
              column stays on the axis with the bar drawn. */}
            <div className="m1-scroll flex min-h-0 flex-1 overflow-y-auto ![scrollbar-gutter:auto] ![scrollbar-width:none] [&::-webkit-scrollbar]:hidden m1-wide:![scrollbar-gutter:stable_both-edges] m1-wide:![scrollbar-width:thin] m1-wide:[&::-webkit-scrollbar]:block">
              <div className="mx-auto flex min-h-full w-full max-w-[896px] flex-col justify-center gap-8 px-4 pt-6 pb-[calc(var(--m1-safe-b)+24px)] md:px-6 landscape-short:justify-start">
                {/* The new-chat stage: one quiet headline above one attached console. */}
                <div className={`m1-start-stage w-full ${M1_COMPOSER_GUTTER}`}>
                  {remoteHostActivity}
                  <M1EmptyState />
                  {emptyNotice ? (
                    <p role="alert" className="text-m1-sm leading-[1.1875rem] text-m1-danger">
                      {emptyNotice}
                    </p>
                  ) : null}
                  {phoneVoiceActive ? (
                    <div className="mx-auto w-full md:max-w-[calc(816px-3rem)]">
                      <div className="flex flex-col gap-3">
                        {voiceOrb}
                        {composerSlot}
                      </div>
                    </div>
                  ) : (
                    <div
                      className="m1-start-console"
                      data-testid="m1-start-console"
                      data-state={composerBlocked ? "blocked" : undefined}
                    >
                      <div className="flex flex-col gap-3">
                        {voiceOrb}
                        {composerSlot}
                      </div>
                      {conversation === null && trayHasContent ? (
                        <div className="m1-start-tray" data-testid="m1-start-tray">
                          {pickerNotice ? (
                            <div className="m1-start-tray-notices">
                              <p
                                role="status"
                                data-testid="m1-project-picker-notice"
                                className="text-m1-xs leading-5 text-m1-ink-3"
                              >
                                {pickerNotice}
                              </p>
                            </div>
                          ) : null}
                          {trayHasControls ? (
                            <div className="m1-start-tray-row">
                              {executionDevice === null ? null : (
                                <ExecutionDeviceControl
                                  {...executionDevice}
                                  variant="tray"
                                  inlineNotice={false}
                                  className="min-w-0 flex-1"
                                />
                              )}
                              {trayPermissionPicker}
                            </div>
                          ) : null}
                        </div>
                      ) : null}
                    </div>
                  )}
                </div>
              </div>
            </div>
          </>
        ) : (
          <>
            <div
              ref={logRef}
              data-testid="m1-message-log"
              onScroll={updateAtBottom}
              // Below `md` the viewport is a phone's, and the log owns the same
              // 16px gutter on both sides: a reserved scrollbar gutter would take
              // 11px off the right edge alone and leave the bubbles short of the
              // composer's line. The start screen already reads that way; from
              // `md` up the shell's 429px measure is unchanged.
              className="m1-scroll min-h-0 flex-1 overflow-y-auto overscroll-contain [@media(max-width:767px)]:![scrollbar-gutter:auto] [@media(max-width:767px)]:![scrollbar-width:none] [@media(max-width:767px)]:[&::-webkit-scrollbar]:hidden"
              role="log"
              tabIndex={-1}
              aria-live="polite"
              aria-relevant="additions"
              aria-busy={inFlight}
            >
              {/* `overflow-clip` is a guard, not an active constraint: the
                newest reply's rail is in flow, so the padding below it is real
                clearance and a control's 44px hit halo stays inside it. The
                column fills the log and bottom-anchors its content, so a short
                transcript sits 32px above the composer top edge (the visible
                sheet/console border) and a long one scrolls with that same 32px
                at the live edge. The clip only keeps the scroll range equal to
                the padding box if a future control grows past it. */}
              <div className="mx-auto flex min-h-full w-full max-w-[896px] flex-col justify-end overflow-clip px-4 pt-6 pb-8 md:px-6">
                <div>
                  {remoteHostActivity}
                  <div className="mx-auto w-full max-w-[644px]">
                    <div className="relative">
                      {originCaption === null ? null : (
                        // The transcript container owns the caption's space; the
                        // caption itself carries no margins. The first day folio
                        // supplies the gap beneath it.
                        <M1BranchOrigin {...originCaption} />
                      )}
                      {dayGroups.map((group, dayIndex) => {
                        const exchanges = groupIntoExchanges(group.messages);
                        const isLastDay = dayIndex === dayGroups.length - 1;
                        return (
                          <Fragment key={group.key}>
                            <TranscriptDayDivider label={group.label} />
                            {/* The folio sits outside this stack on purpose: its
                              own 32px of padding is the whole boundary, so the
                              stack's 32px gap cannot double it. */}
                            <div data-m1-day-stack className="flex flex-col gap-8">
                              {exchanges.map((exchange, exchangeIndex) => {
                                const first = exchange[0];
                                const exchangeKey =
                                  first === undefined
                                    ? group.key
                                    : (branchTurns.get(first.id)?.parentKey ?? first.id);
                                // The live turn joins the exchange it answers, so
                                // a reply arrives 16px from its prompt and does
                                // not move when it is stored.
                                const live =
                                  isLastDay && exchangeIndex === exchanges.length - 1
                                    ? liveTurn
                                    : null;
                                return (
                                  <div
                                    key={exchangeKey}
                                    data-m1-exchange
                                    className="flex flex-col gap-4"
                                  >
                                    {exchange.map(renderTurn)}
                                    {live}
                                  </div>
                                );
                              })}
                            </div>
                          </Fragment>
                        );
                      })}
                      {transcriptNotices.length === 0 ? null : (
                        <div data-m1-transcript-notices className="flex flex-col gap-3 pt-4">
                          {transcriptNotices}
                        </div>
                      )}
                    </div>
                  </div>
                </div>
                {phoneVoiceActive ? (
                  // The fixed voice deck and its straddling orb cover the bottom
                  // of the viewport; this reserves real scroll clearance so the
                  // newest turn can clear the orb.
                  <div
                    data-testid="m1-voice-deck-clearance"
                    aria-hidden="true"
                    className="h-64 shrink-0"
                  />
                ) : null}
              </div>
            </div>
            {phoneVoiceActive
              ? null
              : composerDock(
                  !atBottom && ordered.length > 0 ? (
                    <div className="flex justify-center">
                      <button
                        type="button"
                        aria-label="Jump to latest"
                        onClick={scrollToLatest}
                        className="m1-press-icon relative inline-flex h-[30px] w-[30px] items-center justify-center rounded-full border border-m1-line bg-m1-surface text-m1-ink-3 shadow-m1-pop transition-[background-color,color,transform] duration-120 ease-m1-out after:absolute after:-inset-[7px] after:content-[''] hover:bg-m1-surface-2 hover:text-m1-ink"
                      >
                        <ArrowDown className="h-4 w-4" aria-hidden="true" />
                      </button>
                    </div>
                  ) : null
                )}
          </>
        )}
      </div>
      {/* The phone's voice screen covers the chat while it runs; it is the one
          realm where the mode is a screen. */}
      {voicePhone}
      <M1BranchesSheet
        open={branchesOpen}
        onOpenChange={onBranchesOpenChange}
        conversationTitle={conversation === null ? "" : conversationName(conversation)}
        ancestry={ancestry}
        versionGroups={versionGroups}
        branches={branchChats}
        onSelectVersion={selectVersion}
        onSelectBranch={openBranchChat}
        versionsDisabled={inFlight || draining || writingBranch}
        now={now}
      />
    </div>
  );
}

/**
 * The two histories read the same action differently: one soft-deletes rows
 * that sync, the other removes a plaintext document from this browser. The
 * copy names the consequence of the mode that is actually running, so the row
 * never claims a sync or an encryption the local path does not have.
 */
/** The resting control is text, not a filled bar: the confirmation owns the weight. */
const CLEAR_ALL_ACTION =
  "relative inline-flex min-h-7 shrink-0 items-center rounded-m1-xs px-1 text-m1-sm font-medium leading-4 text-m1-danger transition-colors duration-120 ease-m1-out after:absolute after:-inset-x-1 after:-inset-y-2 after:content-[''] hover:bg-m1-danger-soft focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-m1-signal-text disabled:pointer-events-none disabled:text-m1-disabled-ink";

/**
 * The two histories read the same action differently: one soft-deletes rows
 * that sync, the other removes a plaintext document from this browser. The
 * copy names the consequence of the mode that is actually running, so the row
 * never claims a sync or an encryption the local path does not have.
 */
const CLEAR_ALL_COPY = {
  synced: {
    label: "Clear all threads",
    hint: "Removes every thread from every device you're signed in on. An encrypted copy stays on our servers.",
    question:
      "They'll disappear from every device you're signed in on. An encrypted copy stays on our servers, so nothing is erased there. The only way back is to restore them from a device that still has these threads.",
    failure: "Couldn't clear every thread. Try again."
  },
  local: {
    label: "Clear local data",
    hint: "Removes this browser's stored copy for this account, including an unreadable copy set aside.",
    question:
      "Clear current and set-aside local data? This removes the stored copy on this device. It can't be undone.",
    failure: "The stored copy could not be removed. Storage is unavailable or blocked."
  }
} as const;

/**
 * Clear all is destructive and its consequence outlives this browser, so it is
 * a row in Settings → Data rather than a control inside a storage notice. The
 * row states what the action does before it can be pressed; the confirmation
 * repeats it, and the second press is the deliberate one.
 *
 * The confirmation is an alertdialog with its own Tab trap: the sheet's trap
 * only holds focus somewhere in the panel, so without this Tab would reach the
 * export controls while the question is open. Escape backs out of the
 * confirmation and leaves Settings open; focus returns to the row.
 */
function ClearAllDataAction({
  mode,
  disabled,
  suspended,
  onClear
}: {
  readonly mode: "synced" | "local";
  readonly disabled: boolean;
  /** A dialog or confirmation above the page owns Escape while it is open. */
  readonly suspended: boolean;
  readonly onClear: () => Promise<boolean>;
}) {
  const copy = CLEAR_ALL_COPY[mode];
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const confirmRef = useRef<HTMLButtonElement>(null);
  const regionRef = useRef<HTMLDivElement>(null);
  /** Where focus lands when the confirmation closes; null while it is open. */
  const restoreRef = useRef<"trigger" | "region" | null>(null);
  const titleId = useId();
  const questionId = useId();

  useEffect(() => {
    if (confirming) {
      cancelRef.current?.focus();
      return;
    }
    const target = restoreRef.current;
    restoreRef.current = null;
    if (target === "trigger") triggerRef.current?.focus();
    else if (target === "region") regionRef.current?.focus();
  }, [confirming]);

  function openConfirm(): void {
    setFailed(false);
    restoreRef.current = "trigger";
    setConfirming(true);
  }

  const cancel = useCallback((): void => {
    restoreRef.current = "trigger";
    setConfirming(false);
  }, []);

  // Back backs out of the question and leaves Settings open, as Escape does.
  useBackDismiss(confirming && !suspended, cancel);

  // A pointer can move focus out of the confirmation while it is open. Escape
  // still belongs to the question, not to the sheet behind it, so the handler
  // runs before the sheet's own and stops there.
  useEffect(() => {
    if (!confirming || suspended || typeof document === "undefined") return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      cancel();
    };
    const doc = document;
    doc.addEventListener("keydown", onKeyDown, true);
    return () => doc.removeEventListener("keydown", onKeyDown, true);
  }, [cancel, confirming, suspended]);

  async function confirm(): Promise<void> {
    if (busy) return;
    setBusy(true);
    const cleared = await onClear();
    setBusy(false);
    setFailed(!cleared);
    if (!cleared) return;
    // Nothing is left to clear, so the trigger is disabled; the region takes
    // focus instead of dropping it to the document body.
    restoreRef.current = "region";
    setConfirming(false);
  }

  function handleKeyDown(event: ReactKeyboardEvent<HTMLDivElement>): void {
    if (event.key === "Escape") {
      // The sheet closes on Escape. The confirmation is the topmost surface,
      // so Escape backs out of it and leaves Settings open.
      event.preventDefault();
      event.stopPropagation();
      cancel();
      return;
    }
    if (event.key !== "Tab") return;

    const focusable = [cancelRef.current, confirmRef.current].filter(
      (node): node is HTMLButtonElement => node !== null && !node.disabled
    );
    const first = focusable[0];
    const last = focusable[focusable.length - 1];
    if (first === undefined || last === undefined) {
      event.preventDefault();
      return;
    }

    const active = typeof document === "undefined" ? null : document.activeElement;
    const index = focusable.findIndex((node) => node === active);
    if (event.shiftKey) {
      if (index <= 0) {
        event.preventDefault();
        last.focus();
      }
      return;
    }
    if (index === -1 || index === focusable.length - 1) {
      event.preventDefault();
      first.focus();
    }
  }

  return (
    <div
      ref={regionRef}
      data-testid="m1-clear-all"
      tabIndex={-1}
      className="flex flex-col gap-1 focus:outline-none"
    >
      {confirming ? (
        <div
          role="alertdialog"
          aria-modal="true"
          aria-busy={busy}
          aria-labelledby={titleId}
          aria-describedby={questionId}
          tabIndex={-1}
          onKeyDown={handleKeyDown}
          data-testid="m1-clear-all-confirm"
          className="flex flex-col gap-3 rounded-m1-md border border-m1-line bg-m1-surface-2 p-3 focus:outline-none"
        >
          <p id={titleId} className="text-m1-sm font-medium leading-5 text-m1-ink">
            {`${copy.label}?`}
          </p>
          <p id={questionId} className="text-m1-sm leading-5 text-m1-ink-2">
            {copy.question}
          </p>
          {failed ? (
            <p role="alert" className="text-m1-sm leading-5 text-m1-danger">
              {copy.failure}
            </p>
          ) : null}
          <div className="flex items-center justify-end gap-3">
            <M1Button
              ref={cancelRef}
              type="button"
              variant="secondary"
              size="md"
              data-testid="m1-clear-all-cancel"
              onClick={cancel}
            >
              Cancel
            </M1Button>
            <M1Button
              ref={confirmRef}
              type="button"
              variant="danger"
              size="md"
              data-testid="m1-clear-all-confirm-button"
              disabled={busy}
              onClick={() => void confirm()}
            >
              {copy.label}
            </M1Button>
          </div>
        </div>
      ) : (
        <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between sm:gap-6">
          <p className="text-m1-sm leading-5 text-m1-ink-3">{copy.hint}</p>
          <button
            ref={triggerRef}
            type="button"
            className={CLEAR_ALL_ACTION}
            data-testid="m1-clear-all-trigger"
            disabled={disabled}
            onClick={openConfirm}
          >
            {copy.label}
          </button>
        </div>
      )}
    </div>
  );
}

export type M1ChatProps = {
  /** The build default for a new conversation when this browser has no choice. */
  model?: string;
  connect?: typeof connectM1;
  streamChat?: typeof streamM1Chat;
  auth?: AuthPort;
  /** The realm's file mechanism; the settings sheet passes it to the save control. */
  file?: FilePort;
  /** Billing port for Settings → Plan; omitted outside the web composition root. */
  billing?: BillingPort | null;
  /** Native store platform for Settings → Plan; null on web and desktop. */
  storePlatform?: "android" | "ios" | null;
  /**
   * From `capabilityFor("canManageDevices", realm)`. Defaults to false so a
   * surface rendered without the contract fails closed instead of claiming
   * devices management.
   */
  canManageDevices?: boolean;
  /**
   * Whether this build ships the hands-free voice mode. Defaults to how this
   * build answers it: this realm's contract row and the shell's own engines —
   * the bundled voice on desktop, the streaming OS recogniser and the platform
   * speech engine on the phones. A build without any of them draws no entry
   * control, so the mode is unreachable rather than hidden.
   */
  voiceChat?: boolean;
  /** Test seam: the devices voice mode listens and speaks through. */
  voiceDevices?: M1VoiceDevices;
  /**
   * The native agent, or null in the browser. Null keeps every chat path on the
   * ordinary stream, so the web is unchanged by construction.
   */
  agent?: M1ChatAgent | null;
  /**
   * Remote-control transport and Evolu store for the execution-device picker.
   * Omitted keeps every existing chat path and toolbar unchanged.
   */
  control?: M1ChatControl | null;
  /**
   * This device's id from the shell, even when the control transport is not
   * wired. Canonical local SSH targets and legacy migration need it to tell
   * this desktop's aliases from peers' aliases.
   */
  localDeviceId?: string | null;
  /** From `capabilityFor("sessions.manage", realm)`. */
  canManageSessions?: boolean;
  /**
   * Story and test seam for the connector runtime. Production leaves it out:
   * the native shell is detected from the platform, and a browser build has no
   * keychain or native commands to offer Connectors.
   */
  connectorsAvailable?: boolean;
  /** The realm's session list; web keeps `/sessions`, native renders devices in Settings. */
  sessions?: DeviceSessionsPort;
  /** Native device sign-in; the shell's fallback sign-in path. */
  nativeSignIn?: NativeDeviceSignIn;
  /** Native email and password; the shell's primary sign-in path. */
  nativePassword?: NativePasswordSignIn;
  /** Native Google handoff; the shell keeps the PKCE verifier. */
  nativeOAuth?: NativeOAuthSignIn;
  storage?: DigestStorage | null;
  conversationStorage?: ConversationStorage | null;
  /** Reports the signed-in account id (or null) to the owner/admission shell. */
  onAuthChange?: (userId: string | null, liveSession: boolean) => void;
  /** Owner/admission UI. When present, the composer is not rendered. */
  ownerGate?: ReactNode;
  /** Evolu-backed history. When present, the legacy localStorage path is unused. */
  history?: M1ChatHistory | null;
  /** Test seam for the memory extraction request; defaults to `sendM1Chat`. */
  memorySend?: typeof sendM1Chat;
  /**
   * Native folder picker for a project root. Null in a browser and on a phone,
   * so the project page hides the folder controls it cannot honour.
   */
  folderPicker?: FolderPickerPort | null;
  /** Native listing of a conversation's workspace, for the project page. */
  workspace?: WorkspacePort | null;
  /** Native open/reveal for workspace paths, plus the Android document picker. */
  workspaceOpen?: WorkspaceOpenPort | null;
  /** Security or storage warning carried by the account status dot only. */
  accountNotice?: string | null;
  /**
  /**
   * One-time bar above the transcript, for example a new device that linked to
   * this account. Rendered by the shell, not by this component's own state.
   */
  deviceNotice?: ReactNode;
  /**
   * A certificate refusal that leaves the app local-only. The shell owns the
   * copy; the chat owns the way out, because signing in again starts with this
   * session ending. Kept separate from `deviceNotice`, a one-time link bar.
   */
  certificateNotice?: DeviceCertificateNoticeConfig | null;
  /**
   * The quiet line from the connectivity model: a lost sync path or a
   * local-only workspace, already worded and toned. Null while the connection
   * is fine or unknown, so the sync status keeps its own wording.
   */
  connectivity?: { label: string; detail: string; tone: "ok" | "pending" } | null;
  /** Admission for the local owner; informational only, never disables input. */
  admission?: M1AdmissionLink | null;
  /** The platform reports no network. Drives the read-only composer notice. */
  offline?: boolean;
  /**
   * True only on a device that was just linked. Its first sync downloads the
   * encrypted backup, which the sync status alone cannot distinguish from an
   * ordinary wait.
   */
  linkedWorkspace?: boolean;
  /** The workspace was reset elsewhere: keep local history readable, never write. */
  readOnly?: boolean;
  /** Opens the sign-out-and-clear confirmation for a read-only reset device. */
  onSignOutAndClear?: () => void;
  /** Retries admission and the encrypted backup now. */
  onRetrySync?: () => void;
  /**
   * Starts the device-link flow with a fresh device identity. A linked install
   * has no recovery key, so this is its only way to recover a registration that
   * moved to another device; signing in again would reload the same secret.
   */
  onRelinkDevice?: () => void;
  /**
   * Opens the destructive confirmation for a `replace-required` admission. The
   * composition root owns the dialog; a missing callback hides the action.
   */
  onUseThisDevice?: () => void;
  /** Test seam for the last-verified identity cache. */
  offlineSession?: OfflineSessionStore;
  /**
   * Tinfoil prompt-cache namespace derived from the Account Secret, bound to
   * the account that owns it. It is forwarded only when `userId` matches the
   * signed-in session; otherwise the request omits the field and the SDK uses
   * its page-lifetime fallback.
   */
  cacheSecret?: { readonly userId: string; readonly secret: string };
  chatTimeoutMs?: number;
  now?: () => Date;
  /** Test seam for message and conversation copy. */
  writeText?: (text: string) => Promise<void>;
  /** Test seam for browser photo normalization. */
  processPhoto?: (file: File) => Promise<M1PhotoDraft>;
};

/**
 * External history contract for the Evolu layer. M1Chat renders the rows and
 * forwards writes; the repository owns loading, subscriptions, and persistence.
 * `userId` binds the rows to the authenticated account so a stale prop can
 * never render the previous account after a switch.
 */
export interface M1ChatHistory {
  readonly userId: string;
  readonly records: readonly ConversationRecord[];
  /**
   * Live projects, newest first. Passed to the rail so the section survives an
   * account with no conversations; the records cannot carry that list because
   * an empty list names no repository.
   */
  readonly projects: readonly ProjectRecord[];
  /**
   * The Evolu-backed repository that owns projects. The rail subscribes to it
   * directly, so projects stay reachable with zero records.
   */
  readonly repository?: ProjectRepository;
  /**
   * The encrypted memory repository from the same runtime. Optional so a
   * local-only history without Evolu keeps working with memory disabled.
   */
  readonly memory?: MemoryRepository;
  readonly status: "loading" | "ready" | "error";
  readonly error: string | null;
  readonly notices: readonly string[];
  readonly syncStatus: OwnerSyncStatus | null;
  appendMessage(
    conversation: Conversation,
    message: Message,
    options?: AppendMessageOptions
  ): Promise<void>;
  /** Writes a whole branch: the conversation and every copied turn. */
  branchConversation(conversation: ConversationRecord): Promise<void>;
  removeMessage(conversationId: string, messageId: string): Promise<void>;
  deleteConversation(conversationId: string): Promise<void>;
  /**
   * Switches the model later turns use. Optional so a history provider written
   * before model choice still satisfies this shape; the shell refuses a switch
   * rather than pretending it saved one.
   */
  setConversationModel?(conversationId: string, model: string): Promise<void>;
  /** Files a conversation into a project, or returns it to the ungrouped list. */
  setConversationProject?(conversationId: string, projectId: string | null): Promise<void>;
  createProject(name: string): Promise<string>;
  renameProject(projectId: string, name: string): Promise<void>;
  deleteProject(projectId: string): Promise<void>;
  /**
   * Saves a project's own instructions, or clears them with null. Optional so
   * a provider written before the column existed still satisfies this shape;
   * the page refuses to save rather than pretending it did.
   */
  setProjectInstructions?(projectId: string, text: string | null): Promise<void>;
  clearAll(): Promise<void>;
}

/** One conversation's workspace listing, as the Files panel shows it. */
type ChatFiles = {
  /** The conversation the entries belong to; null before the first read. */
  readonly conversationId: string | null;
  readonly status: ProjectFilesState;
  readonly entries: readonly WorkspaceEntry[];
};

/**
 * One file the Files panel is showing. The entry is the listing's row, so the
 * path drawn is the path the read asked for.
 */
type ChatFilePreviewState = {
  readonly entry: WorkspaceEntry;
  readonly state: "loading" | "ready" | "unavailable";
  readonly file: WorkspacePreview | null;
  readonly notice: string | null;
};

type ConversationState = {
  /** The user id whose records are in this state; null before hydration. */
  ownerId: string | null;
  records: ConversationRecord[];
  activeId: string | null;
};

export function M1Chat({
  model = M1_MODEL,
  connect = connectM1,
  streamChat = streamM1Chat,
  auth: authPort,
  file: filePort,
  billing = null,
  storePlatform = null,
  canManageDevices = false,
  voiceChat = voiceChatAvailable(),
  voiceDevices,
  agent = null,
  control = null,
  localDeviceId: localDeviceIdProp = null,
  canManageSessions = false,
  connectorsAvailable: connectorsRuntime,
  sessions: sessionsPort,
  nativeSignIn,
  nativePassword,
  nativeOAuth,
  storage,
  conversationStorage,
  onAuthChange,
  ownerGate,
  history: historyProp = null,
  memorySend,
  folderPicker = null,
  workspace = null,
  workspaceOpen = null,
  accountNotice = null,
  deviceNotice,
  certificateNotice,
  connectivity = null,
  admission = null,
  offline = false,
  linkedWorkspace = false,
  readOnly = false,
  onSignOutAndClear,
  onRetrySync,
  onRelinkDevice,
  onUseThisDevice,
  offlineSession,
  cacheSecret,
  chatTimeoutMs = M1_CHAT_TIMEOUT_MS,
  now = systemNow,
  writeText,
  processPhoto
}: M1ChatProps) {
  const nowDate = now();
  // Read inside the long-lived trust callbacks, so a connectivity change does
  // not re-create `verify` and tear down a working connection.
  const offlineRef = useRef(offline);
  offlineRef.current = offline;
  const auth = useM1Auth(authPort, {
    nativeSignIn,
    nativePassword,
    nativeOAuth,
    ...(offlineSession ? { offlineSession } : {})
  });
  const sessionUserId = auth.status === "signed-in" ? auth.userId : null;
  // A cached identity restored from disk is signed in for reading, not for
  // sending. The composer is paused until the auth service answers again.
  const liveSession = auth.status === "signed-in" && auth.liveSession !== false;
  const history = historyProp !== null && historyProp.userId === sessionUserId ? historyProp : null;
  const sessionCacheSecret =
    cacheSecret !== undefined && cacheSecret.userId === sessionUserId
      ? cacheSecret.secret
      : undefined;
  const syncGateActive = history !== null || ownerGate != null;
  // A caller that injects no storage gets a memory-only transcript. There is
  // deliberately no implicit `window.localStorage` default: production is
  // Evolu-backed, so the only way a plaintext conversation document appears in
  // a browser profile is a caller that asked for one by name.
  const resolvedConversationStorage = useMemo(
    () => (syncGateActive ? null : (conversationStorage ?? null)),
    [conversationStorage, syncGateActive]
  );
  const [conversationState, setConversationState] = useState<ConversationState>({
    ownerId: null,
    records: [],
    activeId: null
  });
  const [externalActiveId, setExternalActiveId] = useState<string | null>(null);
  const externalInitializedRef = useRef(false);
  const [persistenceOkState, setPersistenceOk] = useState(false);
  const [hydrationNotice, setHydrationNotice] = useState<string | null>(null);
  const [writeNotice, setWriteNotice] = useState<string | null>(null);
  const [truncation, setTruncation] = useState({
    conversations: false,
    messages: false
  });
  const [quarantinePresent, setQuarantinePresent] = useState(false);
  const hydratedUserIdRef = useRef<string | null>(null);
  const hydrationWritableRef = useRef(false);
  const mutatedRef = useRef(false);
  const [trust, setTrust] = useState<TrustState>(initialTrustState);
  /**
   * The model catalog is read after the router verifies, through that same
   * connection, so a returning reader's window and names are right before the
   * first send even if the sheet is never opened. A failed read leaves the
   * stored choice usable and lets the sheet retry.
   */
  const initialModelChoice = useMemo(() => readModelPreference() ?? model, [model]);
  const [catalogModels, setCatalogModels] = useState<readonly M1Model[]>(() =>
    fallbackModels(initialModelChoice)
  );
  const [modelsState, setModelsState] = useState<M1ModelListState>("idle");
  /**
   * The model the next new conversation starts with. The stored choice and the
   * one-entry fallback come from the same read, so a failed catalog never
   * reports one model and sends another.
   */
  const [selectedModel, setSelectedModel] = useState<string>(initialModelChoice);
  const modelsRequestRef = useRef<AbortController | null>(null);
  /**
   * Whether a session is live right now. A catalog read captures the auth at
   * start; this ref lets its failure tell a real expiry from a sign-out that
   * happened while the request was in flight.
   */
  const sessionRef = useRef(false);
  useEffect(() => {
    sessionRef.current = auth.status === "signed-in" && auth.userId !== null;
  }, [auth.status, auth.userId]);
  const selectedModelRef = useRef(selectedModel);
  /**
   * Writes the default and its ref together. The catalog reconciliation reads
   * the ref, and a choice made while a fetch is in flight must be visible to
   * that read before the next render, or the late catalog could overwrite it.
   */
  const setDefaultModel = useCallback((nextModel: string) => {
    selectedModelRef.current = nextModel;
    setSelectedModel(nextModel);
  }, []);
  const connectionRef = useRef<M1Connection | null>(null);
  const runIdRef = useRef(0);
  const abortRef = useRef<AbortController | null>(null);
  const [trustOpen, setTrustOpen] = useState(false);
  const digestStorage = useMemo(
    () => (storage === undefined ? browserStorage() : storage),
    [storage]
  );
  // A caller that injects `null` opts out of persistence in a test or story.
  // That is not a browser refusing to store, so it raises no notice.
  const digestStorageUnavailable = storage === undefined && digestStorage === null;
  const digestGuard = useCallback<DigestAssertion>(
    (report) => (reportRelease(report) ? { ok: true } : assertReportDigest(digestStorage, report)),
    [digestStorage]
  );
  const [overlay, setOverlay] = useState<M1Overlay>(null);
  /** The Branches panel is a side surface of the chat, not an app overlay. */
  const [branchesOpen, setBranchesOpen] = useState(false);
  /** The exact-command rules of a remote chat, a side surface like Branches. */
  const [rulesOpen, setRulesOpen] = useState(false);
  /**
   * The Files panel for the active chat. Entries are tagged with the
   * conversation they were read for, so a reply that lands after a switch is
   * dropped instead of showing one chat's folder under another chat's title.
   */
  const [filesOpen, setFilesOpen] = useState(false);
  const [filesPanelWidth, setFilesPanelWidth] = useState(readFilesPanelWidth);
  const changeFilesPanelWidth = useCallback((width: number): void => {
    setFilesPanelWidth(width);
    writeFilesPanelWidth(width);
  }, []);
  const [chatFiles, setChatFiles] = useState<ChatFiles>({
    conversationId: null,
    status: "idle",
    entries: []
  });
  /** The folders opened from the chat's workspace root. Empty is the root. */
  const [chatTrail, setChatTrail] = useState<readonly FilesCrumb[]>([]);
  const chatTrailRef = useRef<readonly FilesCrumb[]>([]);
  chatTrailRef.current = chatTrail;
  const [filesNotice, setFilesNotice] = useState<string | null>(null);
  /**
   * The one file the panel is showing, if any. The sheet closes back to the
   * listing by clearing this, so there is never a second surface.
   */
  const [chatPreview, setChatPreview] = useState<ChatFilePreviewState | null>(null);
  /** The live preview, read inside a reply before the next commit. */
  const chatPreviewRef = useRef<ChatFilePreviewState | null>(null);
  /** One counter for every preview read: only the newest read may land. */
  const chatPreviewReadRef = useRef(0);
  /** The header control the Files panel returns focus to. */
  const filesTriggerRef = useRef<HTMLButtonElement>(null);
  /** The header control the rules sheet returns focus to. */
  const rulesTriggerRef = useRef<HTMLButtonElement>(null);
  /** One counter for every read: only the newest read may land. */
  const chatFilesReadRef = useRef(0);
  /** The conversation whose state `chatFiles` holds, read inside callbacks. */
  const chatFilesActiveRef = useRef<string | null>(null);
  /** A settle read waits one task, so the busy signal can finish flapping. */
  const chatFilesSettleTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  /** The open flag inside a timer callback, which reads no render scope. */
  const filesOpenRef = useRef(filesOpen);
  filesOpenRef.current = filesOpen;
  /**
   * `/settings` is a route, not an overlay. The address bar is the entry
   * point; this state mirrors it so a cold load, Back, and the in-page Back
   * control all land on the same surface.
   */
  const [settingsEntry, setSettingsEntry] = useState(readSettingsEntry);
  /** The Plan page route. Mirrors `/plan` and follows the same history rules. */
  const [planEntry, setPlanEntry] = useState(readPlanEntry);
  const planOpen = planEntry.open;
  const planOpenRef = useRef(planOpen);
  /** The rail control that opened Plan: focus returns there on close. */
  const planTriggerRef = useRef<HTMLButtonElement | null>(null);
  const planCloseFocusRef = useRef<"trigger" | "main" | null>(null);
  /** Shared billing read for the Plan page, the rail row, and usage notices. */
  const billingOverview = useBillingOverview(billing, {
    enabled: auth.status === "signed-in" || auth.status === "unentitled"
  });
  const offerOverview =
    billingOverview.state.status === "ready" ? billingOverview.state.overview : null;
  const trialChannel = trialChannelFor(storePlatform);
  const chatProModelHint =
    offerOverview === null ? null : proModelOffer(offerOverview, { trialChannel }).hint;
  const modelPolicy = useMemo(
    () => effectiveModelPolicy(offerOverview, { trialChannel }),
    [offerOverview, trialChannel]
  );
  const modelPolicyRef = useRef(modelPolicy);
  modelPolicyRef.current = modelPolicy;
  const models = useMemo(
    () => modelsForPolicy(catalogModels, modelPolicy),
    [catalogModels, modelPolicy]
  );
  const modelResolution = useMemo(
    () => resolveEffectiveModel(models, selectedModel, modelPolicy),
    [models, selectedModel, modelPolicy]
  );
  const effectiveModel = modelResolution.modelId ?? selectedModel;
  const chatModelError = modelResolution.error;
  const chatModelNotice =
    chatModelError !== null
      ? null
      : modelPolicy.notice !== null
        ? modelPolicy.notice
        : modelResolution.changed
          ? `${MODEL_POLICY_MODEL_CHANGED} Using ${modelFor(models, effectiveModel).name}.`
          : null;
  const voiceLocked = !modelPolicy.voiceAllowed;
  const voiceLockedHint = modelPolicy.voiceHint ?? VOICE_PLAN_HINT;
  const [usageDeniedNotice, setUsageDeniedNotice] = useState(false);
  const authTrialEligible =
    offerOverview !== null && trialOfferEligible(offerOverview, { trialChannel });
  const authReferralEnabled = offerOverview !== null && referralEntryEnabled(offerOverview);
  /** A dialog or confirmation inside the page owns Escape while it is open. */
  const [settingsModalOpen, setSettingsModalOpen] = useState(false);
  /**
   * The committed route. `popstate` runs before the next commit, so it needs
   * the previous value to know whether the browser just left the page.
   */
  const settingsOpenRef = useRef(settingsEntry.open);
  /** Set when leaving Settings, so focus returns once the chat rail is back. */
  const restoreSettingsFocusRef = useRef(false);
  /** The tab the route names; the default when the address has no anchor. */
  const settingsTab = settingsTabFromAnchor(settingsEntry.anchor);
  const chatColumnRef = useRef<HTMLDivElement>(null);
  const accountTriggerRef = useRef<HTMLButtonElement>(null);
  /**
   * The visible panel's key and every slot's stop control. A background panel
   * keeps streaming, but only the thread on screen owns the sidebar and
   * composer stop control.
   */
  const foregroundSlotKeyRef = useRef(0);
  const slotStopsRef = useRef(new Map<number, () => void>());
  const slotAppendRef = useRef<
    (
      slotKey: number,
      conversation: Conversation,
      message: Message,
      options?: AppendMessageOptions
    ) => Promise<void> | void
  >(() => {});
  const slotWriteDraftRef = useRef<(slotKey: number, text: string) => void>(() => {});
  const theme = useOptionalTheme();
  const shortcutLabel = useMemo(commandShortcutLabel, []);
  const [sidebarCollapsed, setSidebarCollapsed] = useState(readSidebarCollapsed);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [actionNotice, setActionNotice] = useState<string | null>(null);
  const [capturedReferralCode, setCapturedReferralCode] = useState<string | null>(null);
  const referralCaptureDoneRef = useRef(false);
  const [referralNotice, setReferralNotice] = useState<string | null>(null);
  const [referralRetry, setReferralRetry] = useState(false);
  const referralAttemptedRef = useRef<string | null>(null);
  const referralAliveRef = useRef(true);
  const refreshBilling = billingOverview.refresh;
  const billingStatus = billingOverview.state.status;
  const handleUsageDenied = useCallback(() => {
    setUsageDeniedNotice(true);
    void refreshBilling();
  }, [refreshBilling]);
  useEffect(() => {
    referralAliveRef.current = true;
    return () => {
      referralAliveRef.current = false;
    };
  }, []);
  // Capture after mount, not during render: StrictMode invokes render twice
  // and must not rewrite history or store twice. The gate receives the code as
  // a prop so its optional field prefills on the next commit.
  useEffect(() => {
    if (referralCaptureDoneRef.current) return;
    referralCaptureDoneRef.current = true;
    if (typeof window === "undefined" || !window.location) return;
    const code = captureReferralCodeFromUrl(
      typeof window.location.search === "string" ? window.location.search : "",
      typeof window.location.pathname === "string" ? window.location.pathname : "/",
      typeof window.location.hash === "string" ? window.location.hash : ""
    );
    if (code !== null) setCapturedReferralCode(code);
  }, []);
  const handleReferralOutcome = useCallback(
    (outcome: ReferralClaimOutcome) => {
      if (!referralAliveRef.current) return;
      if (outcome.kind === "applied") {
        setReferralNotice(null);
        setReferralRetry(false);
        void refreshBilling();
      } else if (outcome.kind === "not_applied") {
        setReferralNotice("Code not applied.");
        setReferralRetry(false);
      } else if (outcome.kind === "unauthenticated") {
        setReferralNotice("Sign in again to apply your code.");
        setReferralRetry(false);
      } else if (outcome.kind === "unavailable") {
        setReferralNotice("We couldn't apply that code right now.");
        setReferralRetry(true);
      }
    },
    [refreshBilling]
  );
  const applyGateReferralCode = useCallback(
    async (code: string): Promise<ReferralClaimOutcome> => {
      if (billing === null) return { kind: "unavailable" };
      let outcome: ReferralClaimOutcome;
      try {
        outcome = await claimReferralFromInput(billing, code);
      } catch {
        outcome = { kind: "unavailable" };
      } finally {
        pendingReferralCode.clear();
      }
      if (outcome.kind === "applied") {
        if (referralAliveRef.current) {
          setReferralNotice(null);
          setReferralRetry(false);
        }
        void refreshBilling();
      }
      return outcome;
    },
    [billing, refreshBilling]
  );
  useEffect(() => {
    if (!liveSession) {
      referralAttemptedRef.current = null;
      return;
    }
    if (billingStatus !== "ready") return;
    const code = pendingReferralCode.peek();
    if (code === null || referralAttemptedRef.current === code) return;
    referralAttemptedRef.current = code;
    void applyPendingReferral(billing).then(handleReferralOutcome);
  }, [liveSession, billingStatus, billing, handleReferralOutcome]);
  function retryPendingReferral(): void {
    if (pendingReferralCode.peek() === null) return;
    setReferralRetry(false);
    void applyPendingReferral(billing).then(handleReferralOutcome);
  }
  const [deviceFileNotice, setDeviceFileNotice] = useState<string | null>(null);
  const [dismissedCertificateKey, setDismissedCertificateKey] = useState<string | null>(null);
  const certificateNoticeKey =
    certificateNotice === undefined || certificateNotice === null
      ? null
      : [
          certificateNotice.copy.title,
          certificateNotice.copy.body,
          certificateNotice.copy.action,
          certificateNotice.copy.actionLabel
        ].join("|");
  useEffect(() => {
    if (certificateNoticeKey === null) setDismissedCertificateKey(null);
  }, [certificateNoticeKey]);
  const compact = useIsCompactLayout();
  // The keyboard is a viewport the `dvh` unit does not see on iOS. A drag on
  // the transcript keeps it open: only the back gesture closes it.
  useAppViewportHeight();
  const mainRef = useRef<HTMLElement>(null);
  const sidebarTriggerRef = useRef<HTMLButtonElement>(null);
  const drawerCloseFocusRef = useRef<"trigger" | "main" | null>(null);
  /**
   * The project page drawn over the chat column. The transcript stays mounted
   * underneath, the way Settings does, so reading a project never aborts a
   * streaming reply or drops a queue.
   */
  const [openProjectId, setOpenProjectId] = useState<string | null>(null);
  /** This device's folder for each project, read once and updated on a choice. */
  const [projectRoots, setProjectRoots] = useState<ProjectRoots>(() =>
    readProjectRoots(digestStorage)
  );
  /**
   * The canonical host each project runs its agent sessions on, when it is not
   * this device. Device facts like the folder above, so they live in the same
   * store and never travel with the project row.
   */
  const [projectRunTargets, setProjectRunTargets] = useState<ProjectRunTargetRead>(() =>
    readProjectRunTargets(digestStorage)
  );
  /**
   * This device's id, once the control shell knows it. A legacy SSH alias can
   * only become a canonical target under this desktop's id; until then the
   * legacy record stays pending instead of turning into a local run.
   */
  const localDeviceId = (localDeviceIdProp?.trim() ?? "") || (control?.localDeviceId.trim() ?? "");
  /** The legacy per-project host document, kept only while its migration defers. */
  const [legacyRemoteTargets, setLegacyRemoteTargets] = useState<RemoteTargets>(() =>
    readPendingLegacyProjectTargets(digestStorage)
  );

  /**
   * Moves the legacy per-project hosts into the canonical default once this
   * device's id is known. A deferred or failed migration leaves the legacy
   * record readable, so no saved host silently becomes a local run.
   */
  useEffect(() => {
    if (localDeviceId === "") return;
    migrateLegacyProjectRunTargets(digestStorage, localDeviceId);
    setProjectRunTargets(readProjectRunTargets(digestStorage));
    setLegacyRemoteTargets(readPendingLegacyProjectTargets(digestStorage));
  }, [digestStorage, localDeviceId]);

  /**
   * Every project's saved host and folder in the shape the pickers and the
   * native agent already read. Canonical targets win; a legacy entry shows
   * only while its migration is still pending.
   */
  const remoteTargets = useMemo<RemoteTargets>(() => {
    const result: Record<string, RemoteTarget> = {};
    if (!projectRunTargets.ok) return result;
    for (const [projectId, stored] of Object.entries(projectRunTargets.targets)) {
      const saved = remoteTargetOf(resolveProjectRunTarget(stored, localDeviceId));
      if (saved !== null && saved.path !== null) {
        result[projectId] = { alias: saved.alias, path: saved.path };
      }
    }
    for (const [projectId, target] of Object.entries(legacyRemoteTargets)) {
      if (projectRunTargets.targets[projectId] === undefined) result[projectId] = target;
    }
    return result;
  }, [legacyRemoteTargets, localDeviceId, projectRunTargets]);

  /**
   * Canonical targets per project for the project picker, including linked
   * host defaults that have no legacy `{alias, path}` shape.
   */
  const projectPickerTargets = useMemo<Readonly<Record<string, ProjectPickerRunTarget>>>(() => {
    const result: Record<string, ProjectPickerRunTarget> = {};
    if (!projectRunTargets.ok) return result;
    for (const [projectId, stored] of Object.entries(projectRunTargets.targets)) {
      result[projectId] = pickerTargetFromRun(
        resolveProjectRunTarget(stored, localDeviceId),
        localDeviceId
      );
    }
    for (const [projectId, target] of Object.entries(legacyRemoteTargets)) {
      if (projectRunTargets.targets[projectId] !== undefined) continue;
      result[projectId] = {
        kind: "ssh",
        key:
          localDeviceId === "" ? `pending:${target.alias}` : `ssh:${localDeviceId}:${target.alias}`,
        alias: target.alias,
        path: target.path,
        label: target.alias
      };
    }
    return result;
  }, [legacyRemoteTargets, localDeviceId, projectRunTargets]);

  const refreshProjectRunTargets = useCallback(() => {
    setProjectRunTargets(readProjectRunTargets(digestStorage));
    setLegacyRemoteTargets(readPendingLegacyProjectTargets(digestStorage));
  }, [digestStorage]);

  /**
   * Every open remote session, by conversation. It lives here, above the panel,
   * because the panel is keyed on the verified connection and remounts: a
   * session outlives one verification and must not be opened again after it.
   */
  const remoteSessionsRef = useRef<Map<string, RemoteLiveSession>>(new Map());
  /**
   * Bumped whenever a project stops running where its session was opened. The
   * panel is keyed on it, so the run that belonged to the old host is unmounted
   * with its listeners: a late `delta` from there can never land in a local
   * turn that follows.
   */
  const [remoteEpoch, setRemoteEpoch] = useState(0);
  /** The project page's file listing, or why it has none. */
  const [projectFiles, setProjectFiles] = useState<{
    readonly status: ProjectFilesState;
    readonly entries: readonly WorkspaceEntry[];
  }>({ status: "idle", entries: [] });
  /** The folders opened from the project's workspace root. Empty is the root. */
  const [projectTrail, setProjectTrail] = useState<readonly FilesCrumb[]>([]);
  /** One counter for project listing reads: only the newest may land. */
  const projectFilesReadRef = useRef(0);
  /** One quiet line for a folder, file, or picker action that was refused. */
  const [projectNotice, setProjectNotice] = useState<string | null>(null);
  /** The project file the preview sheet is showing. */
  const [projectPreview, setProjectPreview] = useState<ChatFilePreviewState | null>(null);
  const projectPreviewReadRef = useRef(0);
  /** The rail control that opened the page: focus returns there on Back. */
  const projectTriggerRef = useRef<HTMLButtonElement | null>(null);
  /** Where focus goes once the page closes. */
  const projectCloseFocusRef = useRef<"trigger" | "main" | null>(null);
  /**
   * Connectors is a destination beside the history, not a settings tab. It is
   * only offered when this build has the native connector runtime.
   */
  const connectorsAvailable = useMemo(
    () => connectorsRuntime ?? hasTauriRuntime(),
    [connectorsRuntime]
  );
  // Permissions exists only where this build can actually grant or refuse
  // something. A browser with no agent and no connector runtime has no
  // surfaces to put there, so the tab is hidden instead of left empty.
  const permissionsAvailable = agent?.commands !== undefined || connectorsAvailable;
  const settingsTabs = useMemo(() => settingsTabsFor(permissionsAvailable), [permissionsAvailable]);
  const shownSettingsTab = visibleSettingsTab(settingsTab, permissionsAvailable);
  const [connectorsOpen, setConnectorsOpen] = useState(false);
  const connectorsTriggerRef = useRef<HTMLButtonElement | null>(null);
  const connectorsCloseFocusRef = useRef<"trigger" | "main" | null>(null);
  const [hostsOpen, setHostsOpen] = useState(false);
  const hostsTriggerRef = useRef<HTMLButtonElement | null>(null);
  const hostsCloseFocusRef = useRef<"trigger" | "main" | null>(null);

  const stop = useCallback(() => {
    slotStopsRef.current.get(foregroundSlotKeyRef.current)?.();
  }, []);

  useEffect(() => {
    onAuthChange?.(sessionUserId, liveSession);
  }, [liveSession, onAuthChange, sessionUserId]);

  useEffect(() => {
    if (!compact) setDrawerOpen(false);
  }, [compact]);

  // The drawer is modal on touch: the chat column leaves the accessibility
  // tree and the tab order until it closes. The child drawer moves focus first,
  // so aria-hidden never lands on an ancestor of the focused element.
  useEffect(() => {
    const main = mainRef.current;
    if (main === null) return;
    if (compact && drawerOpen) {
      main.setAttribute("inert", "");
      main.setAttribute("aria-hidden", "true");
    } else {
      main.removeAttribute("inert");
      main.removeAttribute("aria-hidden");
    }
  }, [compact, drawerOpen]);

  // Return focus where the close came from; a row selection moves it into the
  // chat instead of leaving it on BODY. On the settings page the header's menu
  // button lives inside the covered chat column, so the drawer hands focus to
  // the tab that is now on screen instead.
  useEffect(() => {
    if (drawerOpen) return;
    const target = drawerCloseFocusRef.current;
    drawerCloseFocusRef.current = null;
    if (target === "trigger") {
      const heading =
        settingsEntry.open && typeof document !== "undefined"
          ? document.getElementById(`m1-settings-${shownSettingsTab}`)
          : null;
      if (heading !== null) heading.focus();
      else sidebarTriggerRef.current?.focus();
    } else if (target === "main") mainRef.current?.focus();
  }, [drawerOpen, settingsEntry.open, shownSettingsTab]);

  useEffect(() => {
    if (!compact || !drawerOpen || typeof document === "undefined") return;
    const doc = document;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        drawerCloseFocusRef.current = "trigger";
        setDrawerOpen(false);
      }
    };
    doc.addEventListener("keydown", onKeyDown);
    return () => doc.removeEventListener("keydown", onKeyDown);
  }, [compact, drawerOpen]);

  // A cold load at /settings needs a chat entry beneath it so Back returns to
  // the chat instead of leaving the app.
  useEffect(() => {
    ensureSettingsEntry();
    ensurePlanEntry();
  }, []);

  // Settings covers the chat instead of unmounting it: a streaming reply keeps
  // running and the transcript keeps its scroll position. `inert` removes the
  // covered column from focus and the accessibility tree without a layout
  // change, which `display: none` would cost.
  useEffect(() => {
    const column = chatColumnRef.current;
    if (column === null) return;

    if (settingsEntry.open || planOpen || openProjectId !== null || connectorsOpen || hostsOpen) {
      column.setAttribute("inert", "");
      column.setAttribute("aria-hidden", "true");
    } else {
      column.removeAttribute("inert");
      column.removeAttribute("aria-hidden");
    }
  }, [connectorsOpen, hostsOpen, openProjectId, planOpen, settingsEntry.open]);

  useEffect(() => {
    settingsOpenRef.current = settingsEntry.open;
  }, [settingsEntry.open]);

  useEffect(() => {
    planOpenRef.current = planOpen;
  }, [planOpen]);

  // A hidden Permissions deep link still opens Settings, but the address
  // should name the tab that is actually on screen.
  useEffect(() => {
    if (!settingsEntry.open || settingsEntry.anchor !== "permissions" || permissionsAvailable) {
      return;
    }
    setSettingsEntry({ open: true, anchor: null });
    pushSettingsEntry(null);
  }, [settingsEntry.open, settingsEntry.anchor, permissionsAvailable]);

  // Move focus to the active section heading once the page is reachable. This
  // also repeats the focus after a compact entry removes the closing drawer's
  // `inert`, which would otherwise drop it on BODY.
  useEffect(() => {
    if (!settingsEntry.open || typeof document === "undefined") return;
    document.getElementById(`m1-settings-${shownSettingsTab}`)?.focus();
  }, [settingsEntry.open, shownSettingsTab]);

  // The account button lives in the rail's chat footer, so it does not exist
  // while the rail is showing settings tabs. Focus therefore moves after the
  // page has closed and the chat rail is back, not in the click handler.
  useEffect(() => {
    if (settingsEntry.open || !restoreSettingsFocusRef.current) return;
    restoreSettingsFocusRef.current = false;
    if (compact) sidebarTriggerRef.current?.focus();
    else accountTriggerRef.current?.focus();
  }, [compact, settingsEntry.open]);

  useEffect(() => {
    if (sessionUserId === hydratedUserIdRef.current) return;

    if (syncGateActive) {
      // Evolu owns history for the signed-in account. While the owner/admission
      // gate is up, do not read or write the legacy localStorage transcript.
      hydratedUserIdRef.current = sessionUserId;
      mutatedRef.current = false;
      setConversationState({ ownerId: sessionUserId, records: [], activeId: null });
      setPersistenceOk(false);
      setHydrationNotice(null);
      setWriteNotice(null);
      setTruncation({ conversations: false, messages: false });
      setQuarantinePresent(false);
      return;
    }

    // Account change: never let the previous account's in-memory transcript
    // survive into the next account's view, and never write it to the new key.
    hydratedUserIdRef.current = sessionUserId;
    mutatedRef.current = false;
    setWriteNotice(null);

    if (sessionUserId === null) {
      hydrationWritableRef.current = false;
      setConversationState({ ownerId: null, records: [], activeId: null });
      setPersistenceOk(false);
      setHydrationNotice(null);
      setTruncation({ conversations: false, messages: false });
      setQuarantinePresent(false);
      return;
    }

    const hydration = readConversationStore(resolvedConversationStorage, sessionUserId);
    const records = hydration.conversations;
    setConversationState({ ownerId: sessionUserId, records, activeId: records[0]?.id ?? null });
    setPersistenceOk(
      resolvedConversationStorage !== null &&
        (hydration.status === "ok" || hydration.status === "empty")
    );
    setHydrationNotice(hydrationNoticeFor(hydration));
    setTruncation(hydrationTruncation(hydration));
    setQuarantinePresent(hasQuarantinedConversations(resolvedConversationStorage, sessionUserId));
    hydrationWritableRef.current = hydration.status === "ok" || hydration.status === "empty";

    if (
      (hydration.status !== "unreadable" &&
        hydration.status !== "unsupported" &&
        hydration.status !== "partial") ||
      !("raw" in hydration) ||
      hydration.raw === undefined
    ) {
      return;
    }

    const quarantined = quarantineConversationDocument(
      resolvedConversationStorage,
      sessionUserId,
      hydration.raw,
      hydration.status
    );

    if (quarantined) {
      hydrationWritableRef.current = true;
      setPersistenceOk(true);
      setQuarantinePresent(true);
      setHydrationNotice(quarantineNoticeFor(hydration));
      return;
    }

    hydrationWritableRef.current = false;
    setPersistenceOk(false);
    setHydrationNotice(
      "Your saved threads couldn't be opened, and a backup copy couldn't be set aside. New messages stay in memory and will be lost on reload."
    );
  }, [resolvedConversationStorage, sessionUserId, syncGateActive]);

  useEffect(() => {
    if (syncGateActive) return;
    if (sessionUserId === null || conversationState.ownerId !== sessionUserId) return;
    if (hydratedUserIdRef.current !== sessionUserId) return;
    if (!mutatedRef.current) return;

    if (!hydrationWritableRef.current) {
      setPersistenceOk(false);
      return;
    }

    const result = writeConversations(
      resolvedConversationStorage,
      sessionUserId,
      conversationState.records
    );
    setPersistenceOk(result.saved);
    setTruncation({
      conversations: result.truncatedConversations,
      messages: result.truncatedMessages
    });
    setWriteNotice(
      result.saved
        ? null
        : conversationState.records.length === 0
          ? "Local data could not be cleared completely. Storage is unavailable or blocked; the in-memory view was cleared."
          : "Conversation storage is full or unavailable. New messages stay in memory and will be lost on reload."
    );

    if (result.saved && conversationState.records.length === 0) {
      setQuarantinePresent(false);
      setHydrationNotice(null);
      setTruncation({ conversations: false, messages: false });
    }
  }, [
    conversationState.ownerId,
    conversationState.records,
    resolvedConversationStorage,
    sessionUserId,
    syncGateActive
  ]);

  const conversationScopeReady =
    sessionUserId !== null && conversationState.ownerId === sessionUserId;
  const currentRecords = useMemo(
    () =>
      history !== null ? history.records : conversationScopeReady ? conversationState.records : [],
    [conversationScopeReady, conversationState.records, history]
  );
  const activeId = history !== null ? externalActiveId : conversationState.activeId;

  /**
   * One mounted panel per live slot. The foreground panel follows `activeId`;
   * a panel that leaves the screen while it still has a reply or queue stays
   * mounted in the background, so leaving a running thread no longer cancels
   * it or locks the rail. Keyed callbacks below keep each panel's busy edge
   * attached to its own slot.
   */
  const [chatSlots, setChatSlots] = useState<ChatSlot[]>(() => [
    { key: 0, conversationId: activeId, foreground: true, busy: false, queued: 0 }
  ]);
  const nextChatSlotKeyRef = useRef(1);
  const chatSlotsRef = useRef(chatSlots);
  chatSlotsRef.current = chatSlots;
  const slotControllersRef = useRef(new Map<number, ChatSlotController>());
  const slotEnvironmentsRef = useRef(new Map<number, ChatSlotEnvironment>());

  useLayoutEffect(() => {
    setChatSlots((previous) => {
      const foreground = previous.find((slot) => slot.foreground);
      if (foreground !== undefined && foreground.conversationId === activeId) {
        foregroundSlotKeyRef.current = foreground.key;
        return previous;
      }
      const targetBackground =
        activeId === null
          ? undefined
          : previous.find((slot) => !slot.foreground && slot.conversationId === activeId);
      if (targetBackground !== undefined) {
        foregroundSlotKeyRef.current = targetBackground.key;
        const next: ChatSlot[] = [];
        for (const slot of previous) {
          if (slot.key === targetBackground.key) {
            next.push({ ...slot, foreground: true });
          } else if (slot.foreground) {
            if (slot.busy || slot.queued > 0) next.push({ ...slot, foreground: false });
          } else {
            next.push(slot);
          }
        }
        return next;
      }
      if (foreground === undefined) {
        const key = nextChatSlotKeyRef.current++;
        foregroundSlotKeyRef.current = key;
        return [
          { key, conversationId: activeId, foreground: true, busy: false, queued: 0 },
          ...previous.filter((slot) => !slot.foreground)
        ];
      }
      // A reply that starts on the new-thread draft moves into its created
      // conversation without remounting: the panel on screen keeps its stream.
      const foregroundConversationStillExists =
        foreground.conversationId === null ||
        currentRecords.some((record) => record.id === foreground.conversationId);
      if (
        foregroundConversationStillExists &&
        foreground.conversationId !== null &&
        foreground.conversationId !== activeId &&
        (foreground.busy || foreground.queued > 0)
      ) {
        const key = nextChatSlotKeyRef.current++;
        foregroundSlotKeyRef.current = key;
        return [
          ...previous.map((slot) =>
            slot.key === foreground.key ? { ...slot, foreground: false } : slot
          ),
          { key, conversationId: activeId, foreground: true, busy: false, queued: 0 }
        ];
      }
      foregroundSlotKeyRef.current = foreground.key;
      return previous.map((slot) =>
        slot.key === foreground.key ? { ...slot, conversationId: activeId } : slot
      );
    });
  }, [activeId, currentRecords]);

  const foregroundSlot = chatSlots.find((slot) => slot.foreground) ?? chatSlots[0]!;
  foregroundSlotKeyRef.current = foregroundSlot.key;
  const activeBusy = foregroundSlot.busy;
  const activeBusyRef = useRef(activeBusy);
  const anyBusy = chatSlots.some((slot) => slot.busy || slot.queued > 0);
  const runningIds = useMemo(
    () =>
      new Set(
        chatSlots
          .filter((slot) => slot.busy && slot.conversationId !== null)
          .map((slot) => slot.conversationId as string)
      ),
    [chatSlots]
  );

  // An idle background panel has nothing left to keep alive. The foreground
  // panel always stays mounted, including an empty new-thread draft.
  useEffect(() => {
    const kept = new Set(
      chatSlots
        .filter((slot) => slot.foreground || slot.busy || slot.queued > 0)
        .map((slot) => slot.key)
    );
    if (kept.size === chatSlots.length) return;
    for (const key of [...slotStopsRef.current.keys()]) {
      if (!kept.has(key)) slotStopsRef.current.delete(key);
    }
    for (const key of [...slotControllersRef.current.keys()]) {
      if (!kept.has(key)) slotControllersRef.current.delete(key);
    }
    for (const key of [...slotEnvironmentsRef.current.keys()]) {
      if (!kept.has(key)) slotEnvironmentsRef.current.delete(key);
    }
    setChatSlots((previous) => {
      const next = previous.filter((slot) => slot.foreground || slot.busy || slot.queued > 0);
      return next.length === previous.length ? previous : next;
    });
  }, [chatSlots]);

  // A busy notice describes the foreground panel's live state, so it clears
  // when that reply ends rather than lingering over an idle transcript.
  useEffect(() => {
    if (!activeBusy) setActionNotice(null);
  }, [activeBusy]);

  const slotControllerFor = (slotKey: number): ChatSlotController => {
    const existing = slotControllersRef.current.get(slotKey);
    if (existing !== undefined) return existing;
    const updateBusy = (busy: boolean) => {
      setChatSlots((previous) => {
        const index = previous.findIndex((slot) => slot.key === slotKey);
        if (index < 0) return previous;
        const slot = previous[index]!;
        if (slot.busy === busy) return previous;
        const next = previous.slice();
        next[index] = { ...slot, busy };
        return next;
      });
    };
    const updateQueued = (count: number) => {
      setChatSlots((previous) => {
        const index = previous.findIndex((slot) => slot.key === slotKey);
        if (index < 0) return previous;
        const slot = previous[index]!;
        if (slot.queued === count) return previous;
        const next = previous.slice();
        next[index] = { ...slot, queued: count };
        return next;
      });
    };
    const registerStop = (next: (() => void) | null) => {
      if (next === null) slotStopsRef.current.delete(slotKey);
      else slotStopsRef.current.set(slotKey, next);
    };
    const ignoreStop = (_next: (() => void) | null) => {
      void _next;
    };
    const setTranscript = (text: string) => setTranscriptForCopy(text);
    const ignoreTranscript = (_text: string) => {
      void _text;
    };
    const controller: ChatSlotController = {
      onBusyChange: updateBusy,
      onQueueChange: updateQueued,
      onAppend: (conversation, message, options) =>
        slotAppendRef.current(slotKey, conversation, message, options),
      onDraftChange: (text) => slotWriteDraftRef.current(slotKey, text),
      onStopReady: registerStop,
      onStopReadyBackground: ignoreStop,
      onTranscriptChange: setTranscript,
      onTranscriptChangeBackground: ignoreTranscript
    };
    slotControllersRef.current.set(slotKey, controller);
    return controller;
  };

  /**
   * What the palette lists under Projects. The count is live chats only, which
   * is also what the project page shows: an archived chat is history, not work
   * waiting in the folder.
   */
  const paletteProjects = useMemo<readonly ProjectSummary[]>(() => {
    const counts = new Map<string, number>();
    for (const record of currentRecords) {
      if (record.archivedAt != null || record.projectId == null) continue;
      counts.set(record.projectId, (counts.get(record.projectId) ?? 0) + 1);
    }

    return (history?.projects ?? []).map((project) => ({
      id: project.id,
      name: project.name,
      chatCount: counts.get(project.id) ?? 0
    }));
  }, [currentRecords, history]);

  /**
   * The project a new conversation will be filed into. It belongs to the
   * draft, not to a conversation: a project's new-chat action sets it, the
   * first saved turn spends it, and opening any conversation clears it. It is
   * resolved against the live project list, so deleting the project while the
   * draft is open drops the association instead of writing a dead id.
   */
  const [newChatProjectId, setNewChatProjectId] = useState<string | null>(null);
  const newChatProject = useMemo(() => {
    if (newChatProjectId === null || history === null) return null;
    return history.projects.find((project) => project.id === newChatProjectId) ?? null;
  }, [history, newChatProjectId]);

  /** A refused folder action, said under the picker above the composer. */
  const [pickerNotice, setPickerNotice] = useState<string | null>(null);
  /** Lets the draft project choice clear a target picked before chatControl exists. */
  const chatControlRef = useRef<{
    runtime: {
      clearDraftTarget: () => void;
      pinDraftTarget: () => void;
    } | null;
  } | null>(null);

  /** Picks a project for the draft and follows its canonical default target. */
  const selectNewChatProject = useCallback((projectId: string | null): void => {
    setPickerNotice(null);
    if (projectId === null) {
      // Clearing the project keeps the draft on its current remote target
      // instead of silently falling back to This device.
      chatControlRef.current?.runtime?.pinDraftTarget();
    } else {
      chatControlRef.current?.runtime?.clearDraftTarget();
    }
    setNewChatProjectId(projectId);
  }, []);

  /** Moves an existing thread to another project, matching the sidebar write. */
  const assignConversationProject = useCallback(
    (conversationId: string, projectId: string | null): void => {
      const write = history?.setConversationProject;
      if (write === undefined) return;
      setPickerNotice(null);
      void write(conversationId, projectId).catch(() => {
        setPickerNotice("Couldn't save that project change.");
      });
    },
    [history]
  );

  // Once a conversation exists — the first turn was saved, or the reader
  // opened another — the draft's project and device are spent.
  useEffect(() => {
    if (activeId !== null) {
      setNewChatProjectId(null);
      setPickerNotice(null);
    }
  }, [activeId]);

  useEffect(() => {
    if (history === null) {
      externalInitializedRef.current = false;
      setExternalActiveId(null);
      return;
    }
    if (!externalInitializedRef.current && history.status === "ready") {
      externalInitializedRef.current = true;
      setExternalActiveId(history.records[0]?.id ?? null);
      return;
    }
    setExternalActiveId((current) =>
      current !== null && history.records.some((record) => record.id === current) ? current : null
    );
  }, [history]);

  /**
   * The composer's text is a draft, not a message, so it lives here rather than
   * in the panel. The panel is keyed on the verified connection and remounts on
   * every re-verification; a draft must not be part of what goes with it. It is
   * keyed by conversation, so leaving one and coming back returns the same
   * words, and bounded, so a long session cannot keep a draft for every
   * conversation it has ever opened.
   *
   * The store is read through `useSyncExternalStore` inside the panel, so a
   * keystroke repaints the composer and its conversation, not the whole shell.
   */
  const [drafts] = useState(() => new M1DraftStore());
  const [draftNotice, setDraftNotice] = useState<string | null>(null);

  /** Writes a slot's composer text against the conversation it belongs to. */
  slotWriteDraftRef.current = (slotKey, text) => {
    const slot = chatSlotsRef.current.find((candidate) => candidate.key === slotKey);
    const key = draftKeyOf(slot?.conversationId);
    const dropped = drafts.write(key, text);
    if (slot?.foreground && dropped.length > 0) {
      setDraftNotice(draftDiscardedNotice(dropped, currentRecords));
    }
  };

  /**
   * A draft belongs to the account that typed it. Signing out already removes
   * the transcript; the drafts go with it rather than waiting in memory for
   * whoever signs in next.
   */
  const draftOwnerRef = useRef<string | null>(sessionUserId);
  useEffect(() => {
    if (draftOwnerRef.current === sessionUserId) return;
    draftOwnerRef.current = sessionUserId;
    drafts.clear();
    setDraftNotice(null);
  }, [drafts, sessionUserId]);

  const storageNotices = useMemo(() => {
    if (history !== null) {
      const items = history.notices.slice();
      if (history.error) items.unshift(history.error);
      return items;
    }
    const items: string[] = [];
    if (hydrationNotice) items.push(hydrationNotice);
    if (quarantinePresent && !hydrationNotice) {
      items.push(
        "Some saved data on this device couldn't be read and isn't protected by encryption. Clear it from Settings → Data."
      );
    }
    if (writeNotice) items.push(writeNotice);
    return items;
  }, [history, hydrationNotice, quarantinePresent, writeNotice]);

  const truncationNotices = useMemo(() => {
    if (history !== null) return history.notices;
    const items: string[] = [];
    if (truncation.conversations && truncation.messages) {
      items.push(
        `Older threads and messages are not being saved. Only the ${M1_MAX_STORED_CONVERSATIONS} most recently active threads and the latest ${M1_MAX_STORED_MESSAGES} messages per thread are restored on reload.`
      );
    } else if (truncation.conversations) {
      items.push(
        `Older threads are not being saved. Only the ${M1_MAX_STORED_CONVERSATIONS} most recently active threads are restored on reload.`
      );
    } else if (truncation.messages) {
      items.push(
        `Older messages are not being saved. Only the latest ${M1_MAX_STORED_MESSAGES} messages per conversation are restored on reload.`
      );
    }
    return items;
  }, [history, truncation]);

  const persistenceOk = history !== null ? history.status === "ready" : persistenceOkState;
  const scopeReady = history !== null || conversationScopeReady;

  const showLocalDataNotice =
    trust.status === "verified" && scopeReady && (storageNotices.length > 0 || !persistenceOk);

  const activeConversation = useMemo(
    () => currentRecords.find((record) => record.id === activeId) ?? null,
    [activeId, currentRecords]
  );

  /** The blank New thread surface owns the main column, with no destination open. */
  const newChatActive =
    activeId === null &&
    newChatProjectId === null &&
    openProjectId === null &&
    !connectorsOpen &&
    !hostsOpen &&
    !settingsEntry.open;

  /**
   * The project the page is showing. A deleted project resolves to null, so
   * the page leaves the moment its row is gone.
   */
  const openProject = useMemo(
    () =>
      openProjectId === null
        ? null
        : (history?.projects.find((p) => p.id === openProjectId) ?? null),
    [history, openProjectId]
  );

  /** This project's live chats, newest first: the page's list and its handle. */
  const projectConversations = useMemo(() => {
    if (openProject === null) return [];
    return currentRecords
      .filter((record) => record.projectId === openProject.id && record.archivedAt == null)
      .sort((a, b) => conversationActivityAt(b) - conversationActivityAt(a));
  }, [currentRecords, openProject]);

  /** The newest conversation is the workspace handle: sessions are per chat. */
  const projectWorkspaceConversationId = projectConversations[0]?.id ?? null;

  /** The root new sessions in this project will use, or null for the default. */
  const projectRootOf = useCallback(
    (projectId: string | null | undefined): string | null =>
      projectId == null ? null : (projectRoots[projectId] ?? null),
    [projectRoots]
  );

  /**
   * The project this view belongs to: the draft's before the first turn is
   * saved, then the open conversation's. Resolved against the live list, so a
   * deleted project is null instead of a dead id.
   */
  const activeProjectId =
    activeConversation === null ? newChatProject?.id : activeConversation.projectId;
  const activeProject = useMemo(
    () =>
      activeProjectId == null
        ? null
        : (history?.projects.find((project) => project.id === activeProjectId) ?? null),
    [activeProjectId, history]
  );

  /**
   * The folder new sessions here run in. Read from the raw project id through
   * this device's store, not from the resolved project: a chat keeps the folder
   * it was given even after its project row is gone.
   */
  const activeWorkspaceRoot = projectRootOf(activeProjectId);

  /**
   * The host this view's sessions run on, or null for this device. A
   * conversation's own execution-device choice wins; otherwise it follows the
   * project's canonical default; otherwise this device. Read from the raw
   * project id for the same reason as the folder: a chat keeps the target it
   * was given even after its project row is gone.
   */
  const activeProjectTarget =
    activeProjectId == null ? null : projectRunTargetOf(projectRunTargets, activeProjectId);
  const activeLegacyTarget =
    activeProjectId != null && activeProjectTarget === null
      ? (legacyRemoteTargets[activeProjectId] ?? null)
      : null;

  /** The shell's remote commands, or null where this build has none. */
  const remoteCommands = agent?.remote ?? null;
  /**
   * This desktop's own SSH aliases come from its helper, not the relay: a
   * control peer cannot ask itself for `ssh.list`. Supplying them here keeps
   * canonical `ssh:<localId>:<alias>` project defaults and overrides listed
   * and runnable instead of failing as missing entries.
   */
  const loadLocalSshHosts = useCallback(async () => {
    if (remoteCommands === null) return [];
    try {
      return parseSshHostList({ hosts: await remoteCommands.hosts() });
    } catch {
      return [];
    }
  }, [remoteCommands]);

  /**
   * Remote-control picker state lives above the panel because the panel
   * remounts on re-verification, just like the draft store. Without a control
   * shell it returns null and every existing path stays unchanged.
   */
  const chatControl = useChatControl({
    control,
    isWeb: control?.isWeb ?? agent === null,
    conversationId: activeConversation?.id ?? null,
    midChat: (activeConversation?.messages.length ?? 0) > 0,
    projectTarget: activeProjectTarget,
    pendingLegacyTarget: activeLegacyTarget,
    targetStorage: digestStorage,
    loadLocalSshHosts
  });

  chatControlRef.current = chatControl;

  /**
   * The target this view runs on. With a control shell, its resolved effective
   * target already applies the conversation override, explicit local choice,
   * and project default (host or SSH with folder). Without one, only the
   * project default can move native remote sessions.
   */
  const fallbackRunTarget = useMemo(
    () => effectiveRunTarget(null, activeProjectTarget, localDeviceId, activeLegacyTarget),
    [activeLegacyTarget, activeProjectTarget, localDeviceId]
  );
  const activeRunTarget = chatControl.runtime !== null ? chatControl.currentRun : fallbackRunTarget;
  /** The effective draft target in picker form, including host defaults. */
  const draftPickerTarget = useMemo<ProjectPickerRunTarget>(() => {
    const target = pickerTargetFromRun(activeRunTarget, localDeviceId);
    if (target.kind === "host") {
      const entry = chatControl.runtime?.entries.find((candidate) => candidate.key === target.key);
      if (entry !== undefined) return { ...target, label: entry.label };
    }
    return target;
  }, [activeRunTarget, chatControl.runtime, localDeviceId]);
  const activeRemoteTarget = useMemo(() => remoteTargetOf(activeRunTarget), [activeRunTarget]);
  // A target chosen after a project must still be able to open that project.
  // Switching a draft to This device from a host project clears the project
  // with a visible reason instead of keeping a folder that is not here.
  useEffect(() => {
    if (activeConversation !== null || newChatProjectId === null) return;
    if (draftTargetSupportsProject(draftPickerTarget, projectPickerTargets[newChatProjectId])) {
      return;
    }
    const name = newChatProject?.name ?? "This project";
    const targetName =
      draftPickerTarget.kind === "local"
        ? "this device"
        : (draftPickerTarget.label ?? draftPickerTarget.alias ?? "that device");
    setNewChatProjectId(null);
    setPickerNotice(`${name} isn't on ${targetName}. Choose a project.`);
  }, [
    activeConversation,
    draftPickerTarget,
    newChatProject,
    newChatProjectId,
    projectPickerTargets
  ]);

  /**
   * Fail closed: an invalid or corrupt saved target blocks the turn instead
   * of resolving to this device. A host target needs the control transport;
   * native SSH needs the local remote helper.
   */
  const activeRunTargetBlocker = useMemo(() => {
    if (activeRunTarget.kind === "pending") {
      if (remoteCommands === null || agent === null || activeRemoteTarget === null) {
        return "This device can't run on that SSH host from here.";
      }
      return null;
    }
    if (activeRunTarget.kind !== "resolved") return null;
    const target = activeRunTarget.target;
    if (target.kind === "invalid") return target.reason;
    if (target.kind === "local") return null;
    if (target.kind === "ssh") {
      const localSsh = target.desktopDeviceId === localDeviceId;
      if (localSsh) {
        return remoteCommands === null || agent === null
          ? "This device can't run on that host from here."
          : null;
      }
      if (chatControl.runtime === null) {
        return "This device can't run on that host from here.";
      }
      return null;
    }
    if (chatControl.runtime === null) {
      return "This device can't run on that host from here.";
    }
    return null;
  }, [
    activeRemoteTarget,
    activeRunTarget,
    agent,
    chatControl.runtime,
    localDeviceId,
    remoteCommands
  ]);
  const activeRunTargetRemote =
    activeRunTarget.kind === "pending" ||
    (activeRunTarget.kind === "resolved" && activeRunTarget.target.kind !== "local");

  // The sheet belongs to one chat on one host, so a switch closes it instead of
  // leaving the previous chat's rules open over a different conversation.
  useEffect(() => {
    setRulesOpen(false);
  }, [activeId, activeRemoteTarget]);

  /** The instructions a new session appends after the app's own, or null. */
  const activeProjectInstructions = activeProject?.instructions ?? null;

  useEffect(() => {
    setProjectNotice(null);
    projectPreviewReadRef.current += 1;
    setProjectPreview(null);
  }, [openProjectId]);

  const loadProjectFiles = useCallback(
    (conversationId: string, trail: readonly FilesCrumb[]): void => {
      const read = projectFilesReadRef.current + 1;
      projectFilesReadRef.current = read;
      setProjectNotice(null);
      setProjectFiles({ status: "loading", entries: [] });
      workspace?.list(conversationId, trail.at(-1)?.path ?? null).then(
        (entries) => {
          if (projectFilesReadRef.current !== read) return;
          setProjectFiles({ status: "ready", entries });
        },
        () => {
          if (projectFilesReadRef.current !== read) return;
          setProjectFiles({ status: "unavailable", entries: [] });
        }
      );
    },
    [workspace]
  );

  /**
   * The project folder, read when the page opens and again when its newest
   * conversation changes. A missing session and a refused command are the same
   * quiet empty state: there is nothing to list yet.
   */
  useEffect(() => {
    setProjectTrail([]);
    if (openProject === null || workspace === null) {
      setProjectFiles({ status: "idle", entries: [] });
      return;
    }
    if (projectWorkspaceConversationId === null) {
      setProjectFiles({ status: "unavailable", entries: [] });
      return;
    }
    loadProjectFiles(projectWorkspaceConversationId, []);
  }, [loadProjectFiles, openProject, projectWorkspaceConversationId, workspace]);

  /** A project folder row lists in place; the trail stays on the page. */
  const openProjectFolder = useCallback(
    (folder: ProjectFile): void => {
      if (!folder.isDir || projectWorkspaceConversationId === null) return;
      const trail = [...projectTrail, { name: folder.name, path: folder.path }];
      setProjectTrail(trail);
      loadProjectFiles(projectWorkspaceConversationId, trail);
    },
    [loadProjectFiles, projectTrail, projectWorkspaceConversationId]
  );

  const backProjectFolder = useCallback((): void => {
    if (projectWorkspaceConversationId === null) return;
    const trail = projectTrail.slice(0, -1);
    setProjectTrail(trail);
    loadProjectFiles(projectWorkspaceConversationId, trail);
  }, [loadProjectFiles, projectTrail, projectWorkspaceConversationId]);

  const openProjectCrumb = useCallback(
    (index: number): void => {
      if (projectWorkspaceConversationId === null) return;
      const trail = index < 0 ? [] : projectTrail.slice(0, index + 1);
      setProjectTrail(trail);
      loadProjectFiles(projectWorkspaceConversationId, trail);
    },
    [loadProjectFiles, projectTrail, projectWorkspaceConversationId]
  );

  /**
   * The header's Files control exists only where the surface has an agent
   * workspace for this chat: the port comes from the native shell, and the
   * conversation must have run, because a draft has no session folder yet.
   */
  const filesAvailable = workspace !== null && (activeConversation?.messages.length ?? 0) > 0;
  /** Where the chat runs, once it has a workspace; the app-managed root has no useful path. */
  const chatLocation =
    workspace !== null && (activeConversation?.messages.length ?? 0) > 0
      ? (activeWorkspaceRoot ?? APP_FOLDER_LOCATION)
      : null;
  chatFilesActiveRef.current = activeId;

  /**
   * Reads one level of the active chat's workspace.
   *
   * One global counter orders every read, and a reply only lands while it is
   * both the newest read and still for the conversation on screen. Without
   * both checks a slow read could replace a newer one for the same chat, or a
   * read for the chat we just left could land while its replacement is open
   * and wipe the sheet it does not describe.
   */
  const loadChatFiles = useCallback(
    (trail: readonly FilesCrumb[]): void => {
      const conversationId = activeId;
      const path = trail.at(-1)?.path ?? null;
      setFilesNotice(null);
      setChatTrail([...trail]);
      chatTrailRef.current = trail;
      if (workspace === null || conversationId === null) {
        setChatFiles({ conversationId, status: "unavailable", entries: [] });
        return;
      }
      const read = chatFilesReadRef.current + 1;
      chatFilesReadRef.current = read;
      const ownsRead = (): boolean =>
        chatFilesReadRef.current === read && chatFilesActiveRef.current === conversationId;
      setChatFiles({ conversationId, status: "loading", entries: [] });
      workspace.list(conversationId, path).then(
        (entries) => {
          if (!ownsRead()) return;
          setChatFiles({ conversationId, status: "ready", entries });
        },
        () => {
          if (!ownsRead()) return;
          setChatFiles({ conversationId, status: "unavailable", entries: [] });
        }
      );
    },
    [activeId, workspace]
  );

  const refreshChatFiles = useCallback((): void => {
    loadChatFiles(chatTrailRef.current);
  }, [loadChatFiles]);

  const cancelChatFilesSettle = useCallback((): void => {
    if (chatFilesSettleTimerRef.current === null) return;
    clearTimeout(chatFilesSettleTimerRef.current);
    chatFilesSettleTimerRef.current = null;
  }, []);

  // A read asked for by name: the panel opening, or Refresh. Either covers the
  // folder as it is now, so a pending settle read is no longer needed.
  const refreshChatFilesNow = useCallback((): void => {
    cancelChatFilesSettle();
    refreshChatFiles();
  }, [cancelChatFilesSettle, refreshChatFiles]);

  /**
   * Writes the preview and its ref together. A read can answer before the next
   * commit, and the commit check reads the ref rather than the frame's snapshot.
   */
  const commitChatPreview = useCallback((next: ChatFilePreviewState | null): void => {
    chatPreviewRef.current = next;
    setChatPreview(next);
  }, []);

  /** Back to the listing. The read for the file just left is retired here. */
  const closeChatPreview = useCallback((): void => {
    chatPreviewReadRef.current += 1;
    commitChatPreview(null);
  }, [commitChatPreview]);

  /** One folder row: list it in place, keeping the trail above it. */
  const openChatFolder = useCallback(
    (entry: WorkspaceEntry): void => {
      if (!entry.isDir) return;
      closeChatPreview();
      loadChatFiles([...chatTrailRef.current, { name: entry.name, path: entry.path }]);
    },
    [closeChatPreview, loadChatFiles]
  );

  const backChatFolder = useCallback((): void => {
    closeChatPreview();
    loadChatFiles(chatTrailRef.current.slice(0, -1));
  }, [closeChatPreview, loadChatFiles]);

  const openChatCrumb = useCallback(
    (index: number): void => {
      closeChatPreview();
      loadChatFiles(index < 0 ? [] : chatTrailRef.current.slice(0, index + 1));
    },
    [closeChatPreview, loadChatFiles]
  );

  /** The header's location opens the panel at the chat root, not the folder last read. */
  const openChatFilesAtRoot = useCallback((): void => {
    closeChatPreview();
    chatTrailRef.current = [];
    setChatTrail([]);
    if (filesOpenRef.current) {
      loadChatFiles([]);
      return;
    }
    setFilesOpen(true);
  }, [closeChatPreview, loadChatFiles]);

  // Read once each time the panel opens.
  const refreshChatFilesRef = useRef(refreshChatFiles);
  refreshChatFilesRef.current = refreshChatFiles;
  useEffect(() => {
    if (!filesOpen) return;
    cancelChatFilesSettle();
    refreshChatFilesRef.current();
  }, [filesOpen, cancelChatFilesSettle]);

  /**
   * A run emits more than one busy edge: the turn ends, then the queue drain
   * starts and finishes. Coalesce those settles into one read by waiting one
   * task and cancelling as soon as the run is busy again. Closed means no read
   * at all: the next open reads the folder anyway.
   */
  useEffect(() => {
    const wasBusy = activeBusyRef.current;
    activeBusyRef.current = activeBusy;
    if (activeBusy) {
      cancelChatFilesSettle();
      return;
    }
    if (!wasBusy || !filesOpen) return;
    cancelChatFilesSettle();
    chatFilesSettleTimerRef.current = setTimeout(() => {
      chatFilesSettleTimerRef.current = null;
      if (filesOpenRef.current) refreshChatFilesRef.current();
    }, 0);
  }, [activeBusy, filesOpen, cancelChatFilesSettle]);

  useEffect(() => cancelChatFilesSettle, [cancelChatFilesSettle]);

  // The panel describes one conversation, so a switch closes it instead of
  // leaving the previous chat's folder under the new chat's header. Any read
  // still in flight for the chat we left is retired here as well, the preview
  // read included.
  useEffect(() => {
    chatFilesReadRef.current += 1;
    closeChatPreview();
    cancelChatFilesSettle();
    setFilesOpen(false);
    setFilesNotice(null);
    setChatTrail([]);
    chatTrailRef.current = [];
    setChatFiles({ conversationId: activeId, status: "idle", entries: [] });
  }, [activeId, cancelChatFilesSettle, closeChatPreview]);

  /**
   * One folder choice. A cancelled chooser changes nothing; a choice this
   * device cannot store is refused rather than applied for one session only.
   */
  const chooseProjectFolder = useCallback(
    async (projectId: string): Promise<void> => {
      if (folderPicker === null) return;
      setProjectNotice(null);
      try {
        const chosen = await folderPicker.pick();
        if (chosen === null) return;
        if (!setProjectRoot(digestStorage, projectId, chosen)) {
          setProjectNotice("That folder was not saved.");
          return;
        }
        setProjectRoots(readProjectRoots(digestStorage));
      } catch {
        setProjectNotice("The folder chooser could not open.");
      }
    },
    [digestStorage, folderPicker]
  );

  /**
   * Closes every open remote session, and says so to the host.
   *
   * The entries go first, so no send can pick one up while the disconnects are
   * in flight; the helper is then told one by one. A helper that is already
   * gone refused nothing this device can use, so a failed disconnect is spent,
   * not reported: the session is closed here either way.
   */
  const closeRemoteSessions = useCallback(async (): Promise<void> => {
    const commands = agent?.remote ?? null;
    const conversationIds = [...remoteSessionsRef.current.keys()];
    remoteSessionsRef.current.clear();
    if (commands === null) return;
    for (const conversationId of conversationIds) {
      try {
        await commands.disconnect(conversationId);
      } catch {
        // The session is gone already, or the host is: nothing left to close.
      }
    }
  }, [agent]);

  /**
   * One folder choice that also creates its project. The folder is a device
   * fact, so a project whose root this device cannot store is removed again:
   * a project that silently runs somewhere else is worse than no project.
   */
  const createProjectFromFolder = useCallback(async (): Promise<void> => {
    if (folderPicker === null || history === null) return;
    setPickerNotice(null);

    let chosen: string | null;
    try {
      chosen = await folderPicker.pick();
    } catch {
      setPickerNotice("The folder chooser could not open.");
      return;
    }
    if (chosen === null) return;

    let projectId: string;
    try {
      projectId = await history.createProject(projectNameFromFolder(chosen));
    } catch {
      setPickerNotice("Couldn't create the project.");
      return;
    }
    if (projectId === "") {
      setPickerNotice("Couldn't create the project.");
      return;
    }

    if (!setProjectRoot(digestStorage, projectId, chosen)) {
      try {
        await history.deleteProject(projectId);
      } catch {
        // The project stays, but the reader is told the folder did not.
      }
      setPickerNotice("That folder was not saved.");
      return;
    }

    setProjectRoots(readProjectRoots(digestStorage));
    setNewChatProjectId(projectId);
  }, [digestStorage, folderPicker, history]);

  /**
   * A named project from the picker's create dialog, optionally rooted in a
   * folder the reader chose there. A folder this device cannot store removes
   * the project again, so it never runs somewhere the reader did not choose.
   * The returned message belongs in the dialog; null means it was created.
   */
  const createProjectFromPicker = useCallback(
    async (name: string, folder: string | null): Promise<string | null> => {
      if (history === null) return "Couldn't create the project.";
      const target = draftPickerTarget;
      if (target.kind === "ssh") {
        if (folder === null || !folder.startsWith("/")) {
          return "Enter an absolute path, starting with /.";
        }
        if (!target.key.startsWith("ssh:")) {
          return "Wait for this device to finish loading, then try again.";
        }
      } else if (target.kind === "host") {
        if (!target.key.startsWith("host:")) {
          return "Wait for this device to finish loading, then try again.";
        }
      }

      let projectId: string;
      try {
        projectId = await history.createProject(name);
      } catch {
        return "Couldn't create the project.";
      }
      if (projectId === "") return "Couldn't create the project.";

      if (target.kind === "ssh") {
        if (
          !setProjectRunTarget(digestStorage, projectId, {
            deviceId: target.key,
            path: folder!
          })
        ) {
          try {
            await history.deleteProject(projectId);
          } catch {
            // The project stays, but the reader is told the target was not saved.
          }
          return "That folder was not saved.";
        }
        refreshProjectRunTargets();
      } else if (target.kind === "host") {
        if (
          !setProjectRunTarget(digestStorage, projectId, {
            deviceId: target.key.slice("host:".length),
            path: null
          })
        ) {
          try {
            await history.deleteProject(projectId);
          } catch {
            // The project stays, but the reader is told the target was not saved.
          }
          return "That host was not saved.";
        }
        refreshProjectRunTargets();
      } else if (target.kind === "invalid") {
        try {
          await history.deleteProject(projectId);
        } catch {
          // Nothing else to do; the notice names the refusal.
        }
        return "Choose an available device first.";
      } else if (folder !== null) {
        if (!setProjectRoot(digestStorage, projectId, folder)) {
          try {
            await history.deleteProject(projectId);
          } catch {
            // The project stays, but the reader is told the folder was not saved.
          }
          return "That folder was not saved.";
        }
        setProjectRoots(readProjectRoots(digestStorage));
      }

      setPickerNotice(null);
      setNewChatProjectId(projectId);
      return null;
    },
    [digestStorage, draftPickerTarget, history, refreshProjectRunTargets]
  );

  /** The create dialog asks for a folder before it writes anything. */
  const pickProjectFolder = useCallback(async (): Promise<string | null> => {
    if (folderPicker === null) return null;
    return folderPicker.pick();
  }, [folderPicker]);

  /**
   * Re-approves the active project's saved folder after this process refused
   * it. The picker opens only when the reader presses Re-approve folder, and
   * its canonical result replaces the saved root before the start retries.
   */
  const reapproveProjectFolder = useCallback(async (): Promise<string | null> => {
    if (folderPicker === null) return null;
    setPickerNotice(null);
    let chosen: string | null;
    try {
      chosen = await folderPicker.pick();
    } catch {
      setPickerNotice("The folder chooser could not open.");
      return null;
    }
    if (chosen === null) return null;
    const canonical = chosen.trim();
    if (canonical === "") return null;
    if (activeProjectId != null && canonical !== activeWorkspaceRoot) {
      if (!setProjectRoot(digestStorage, activeProjectId, canonical)) {
        setPickerNotice("That folder was not saved.");
        return null;
      }
      setProjectRoots(readProjectRoots(digestStorage));
    }
    return canonical;
  }, [activeProjectId, activeWorkspaceRoot, digestStorage, folderPicker]);

  /**
   * One open request. The surface that asked owns the refusal notice, so the
   * project page and the chat's Files panel each say it where the reader is.
   */
  /**
   * Android's device picker hands one URI to the host, then opens only that
   * picker-granted URI. Cancelling leaves the chat unchanged; a refusal lands
   * beside the header as a notice.
   */
  const openDeviceFile = useCallback(async (): Promise<void> => {
    const pickDocument = workspaceOpen?.pickDocument;
    if (workspaceOpen === null || workspaceOpen === undefined || pickDocument === undefined) return;
    setDeviceFileNotice(null);
    try {
      const uri = await pickDocument.call(workspaceOpen);
      if (uri === null) return;
      await workspaceOpen.open(uri);
    } catch {
      setDeviceFileNotice("That file could not be opened.");
    }
  }, [workspaceOpen]);

  const openWorkspacePath = useCallback(
    async (path: string, report?: (notice: string | null) => void): Promise<void> => {
      if (workspaceOpen === null) return;
      const setNotice = report ?? setProjectNotice;
      setNotice(null);
      try {
        await workspaceOpen.open(path);
      } catch (error) {
        setNotice(
          agentFailureCode(error) === AGENT_WORKSPACE_APPROVAL_REQUIRED
            ? agentFailureMessage(error, "That could not be opened.")
            : "That could not be opened."
        );
      }
    },
    [workspaceOpen]
  );

  const revealWorkspacePath = useCallback(
    async (path: string, report?: (notice: string | null) => void): Promise<void> => {
      if (workspaceOpen === null) return;
      const setNotice = report ?? setProjectNotice;
      setNotice(null);
      try {
        await workspaceOpen.reveal(path);
      } catch (error) {
        setNotice(
          agentFailureCode(error) === AGENT_WORKSPACE_APPROVAL_REQUIRED
            ? agentFailureMessage(error, "That file could not be shown in its folder.")
            : "That file could not be shown in its folder."
        );
      }
    },
    [workspaceOpen]
  );

  /** A project file previews in the same sheet the chat Files panel uses. */
  const previewProjectFile = useCallback(
    (entry: ProjectFile): void => {
      if (entry.isDir) return;
      const conversationId = projectWorkspaceConversationId;
      const read = projectPreviewReadRef.current + 1;
      projectPreviewReadRef.current = read;
      if (workspace === null || conversationId === null) {
        setProjectPreview({ entry, state: "unavailable", file: null, notice: null });
        return;
      }
      setProjectPreview({ entry, state: "loading", file: null, notice: null });
      workspace.preview(conversationId, entry.path).then(
        (file) => {
          if (projectPreviewReadRef.current !== read) return;
          setProjectPreview({ entry, state: "ready", file, notice: null });
        },
        (error: unknown) => {
          if (projectPreviewReadRef.current !== read) return;
          setProjectPreview({
            entry,
            state: "unavailable",
            file: null,
            notice:
              error === WORKSPACE_PREVIEW_TOO_LARGE
                ? "This file is too large to preview. Open it instead."
                : null
          });
        }
      );
    },
    [projectWorkspaceConversationId, workspace]
  );

  const openProjectPreviewExternally = useCallback((): void => {
    if (projectPreview === null) return;
    void openWorkspacePath(projectPreview.entry.path, (notice) => {
      setProjectNotice(notice);
      if (notice !== null) setProjectPreview(null);
    });
  }, [openWorkspacePath, projectPreview]);

  /** A refused open in the Files panel is reported in the panel, not the page. */
  const revealChatFile = useCallback(
    (entry: WorkspaceEntry): void => {
      void revealWorkspacePath(entry.path, setFilesNotice);
    },
    [revealWorkspacePath]
  );

  /**
   * Reads one file for the panel. One counter orders every preview read, and a
   * reply lands only while it is the newest read, still for the chat on screen,
   * and still for the file the panel is showing. A folder is never previewed;
   * a rejection is the unavailable state, which keeps Open in reach.
   */
  const previewChatFile = useCallback(
    (entry: WorkspaceEntry): void => {
      if (entry.isDir) return;
      const conversationId = activeId;
      setFilesNotice(null);
      if (workspace === null || conversationId === null) {
        commitChatPreview({ entry, state: "unavailable", file: null, notice: null });
        return;
      }
      const read = chatPreviewReadRef.current + 1;
      chatPreviewReadRef.current = read;
      const ownsRead = (): boolean =>
        chatPreviewReadRef.current === read &&
        chatFilesActiveRef.current === conversationId &&
        chatPreviewRef.current?.entry.path === entry.path;
      commitChatPreview({ entry, state: "loading", file: null, notice: null });
      workspace.preview(conversationId, entry.path).then(
        (file) => {
          if (!ownsRead()) return;
          commitChatPreview({ entry, state: "ready", file, notice: null });
        },
        (error: unknown) => {
          if (!ownsRead()) return;
          commitChatPreview({
            entry,
            state: "unavailable",
            file: null,
            notice:
              error === WORKSPACE_PREVIEW_TOO_LARGE
                ? "This file is too large to preview. Open it instead."
                : null
          });
        }
      );
    },
    [activeId, workspace, commitChatPreview]
  );

  /**
   * Open draws the file in its own application. A refusal lands back on the
   * listing with the notice the list already knows how to show.
   */
  const reportPreviewOpen = useCallback(
    (notice: string | null): void => {
      setFilesNotice(notice);
      if (notice !== null) closeChatPreview();
    },
    [closeChatPreview]
  );

  const openPreviewExternally = useCallback((): void => {
    const current = chatPreviewRef.current;
    if (current === null) return;
    void openWorkspacePath(current.entry.path, reportPreviewOpen);
  }, [openWorkspacePath, reportPreviewOpen]);

  /** Closing the panel clears the preview; the next open starts on the list. */
  const handleFilesOpenChange = useCallback(
    (open: boolean): void => {
      if (!open) closeChatPreview();
      setFilesOpen(open);
    },
    [closeChatPreview]
  );

  const saveProjectInstructions = useCallback(
    async (projectId: string, text: string | null): Promise<void> => {
      if (history?.setProjectInstructions === undefined) {
        throw new Error("this history cannot save project instructions");
      }
      await history.setProjectInstructions(projectId, text);
    },
    [history]
  );

  /**
   * Deletes a project and forgets this device's folder for it. The rail and the
   * page both go through here, so a deleted project cannot leave a path behind
   * in the workspace document.
   */
  const deleteProjectEverywhere = useCallback(
    async (projectId: string): Promise<void> => {
      if (history === null) return;
      await history.deleteProject(projectId);
      clearProjectRoot(digestStorage, projectId);
      clearProjectRunTarget(digestStorage, projectId);
      clearRemoteTarget(digestStorage, projectId);
      void closeRemoteSessions();
      setProjectRoots(readProjectRoots(digestStorage));
      refreshProjectRunTargets();
      setRemoteEpoch((count) => count + 1);
    },
    [closeRemoteSessions, digestStorage, history, refreshProjectRunTargets]
  );

  const deleteProjectFromPage = useCallback(
    async (projectId: string): Promise<void> => {
      await deleteProjectEverywhere(projectId);
      projectCloseFocusRef.current = "main";
      setOpenProjectId(null);
    },
    [deleteProjectEverywhere]
  );

  /**
   * A project deleted elsewhere (or on another device) unmounts the page and
   * must not keep its folder on this device.
   */
  useEffect(() => {
    if (openProjectId === null || openProject !== null) return;
    if (history === null || history.status !== "ready") return;
    clearProjectRoot(digestStorage, openProjectId);
    clearProjectRunTarget(digestStorage, openProjectId);
    clearRemoteTarget(digestStorage, openProjectId);
    void closeRemoteSessions();
    setProjectRoots(readProjectRoots(digestStorage));
    refreshProjectRunTargets();
    setRemoteEpoch((count) => count + 1);
    projectCloseFocusRef.current = "main";
    setOpenProjectId(null);
  }, [
    closeRemoteSessions,
    digestStorage,
    history,
    openProject,
    openProjectId,
    refreshProjectRunTargets
  ]);

  /**
   * Returns focus once the page is gone: the rail name for Back, the main
   * column after a chat or a new chat. The control is recorded when the page
   * opens, because the control that closes it is unmounted with the page.
   */
  useEffect(() => {
    if (openProjectId !== null) return;
    const target = projectCloseFocusRef.current;
    if (target === null) return;
    projectCloseFocusRef.current = null;
    if (target === "trigger") {
      const trigger = projectTriggerRef.current;
      projectTriggerRef.current = null;
      if (trigger !== null && trigger.isConnected !== false) trigger.focus();
      else mainRef.current?.focus();
      return;
    }
    mainRef.current?.focus();
  }, [openProjectId]);

  /**
   * The local (non-Evolu) store has no repository to write through, so a model
   * switch rewrites the record in memory; the persistence effect then saves the
   * document, marking it mutated so a later reload keeps the choice.
   */
  const setLocalConversationModel = useCallback((conversationId: string, nextModel: string) => {
    mutatedRef.current = true;
    setConversationState((current) => ({
      ...current,
      records: current.records.map((record) =>
        record.id === conversationId && record.model !== nextModel
          ? { ...record, model: nextModel }
          : record
      )
    }));
  }, []);

  /**
   * Saves one model choice for this conversation and for the next new one.
   *
   * The conversation write happens first: if it fails, the sheet keeps the old
   * model and says so, rather than changing the default behind a conversation
   * that did not move. The browser preference may still fail after the
   * conversation succeeds; the choice then holds for this session and the next
   * launch simply starts from the build default.
   */
  const changeModel = useCallback(
    async (nextModelId: string): Promise<void> => {
      if (
        !models.some((entry) => entry.id === nextModelId) ||
        !modelPolicy.isAllowed(nextModelId)
      ) {
        throw new Error("model is not available on this plan");
      }

      if (activeConversation !== null) {
        if (history !== null) {
          if (history.setConversationModel === undefined) {
            throw new Error("this history cannot change a conversation's model");
          }
          await history.setConversationModel(activeConversation.id, nextModelId);
        } else {
          setLocalConversationModel(activeConversation.id, nextModelId);
        }
      }

      writeModelPreference(nextModelId);
      setDefaultModel(nextModelId);
    },
    [activeConversation, history, modelPolicy, models, setDefaultModel, setLocalConversationModel]
  );

  /**
   * What the header's copy control writes. The panel owns the branch choice
   * that decides it, so it reports the string up rather than the shell
   * re-deriving the whole tree (which would copy every sibling at once).
   */
  const [transcriptForCopy, setTranscriptForCopy] = useState("");

  const appendMessageForSlot = useCallback(
    (
      slotKey: number,
      conversation: Conversation,
      message: Message,
      options?: AppendMessageOptions
    ) => {
      if (sessionUserId === null) return;
      const ownsForeground = () => {
        if (foregroundSlotKeyRef.current !== slotKey) return false;
        const slot = chatSlotsRef.current.find((candidate) => candidate.key === slotKey);
        return (
          slot !== undefined &&
          (slot.conversationId === null || slot.conversationId === conversation.id)
        );
      };
      const activate = ownsForeground();
      if (history !== null) {
        return history.appendMessage(conversation, message, options).then(() => {
          if (activate && ownsForeground()) setExternalActiveId(conversation.id);
        });
      }
      mutatedRef.current = true;
      setConversationState((current) => {
        const baseRecords = current.ownerId === sessionUserId ? current.records : [];
        const existing = baseRecords.find((record) => record.id === conversation.id);
        const nextActiveId =
          activate && ownsForeground()
            ? conversation.id
            : current.ownerId === sessionUserId
              ? current.activeId
              : null;
        if (!existing) {
          return {
            ownerId: sessionUserId,
            records: [
              { ...conversation, projectId: options?.projectId ?? null, messages: [message] },
              ...baseRecords
            ],
            activeId: nextActiveId
          };
        }
        if (existing.messages.some((item) => item.id === message.id)) return current;

        // Last activity orders the conversation list and the persisted cap.
        return {
          ownerId: sessionUserId,
          records: [
            { ...existing, messages: [...existing.messages, message] },
            ...baseRecords.filter((record) => record.id !== conversation.id)
          ],
          activeId: nextActiveId
        };
      });
    },
    [history, sessionUserId]
  );
  slotAppendRef.current = (slotKey, conversation, message, options) =>
    appendMessageForSlot(slotKey, conversation, message, options);

  /**
   * Writes the branch whole, then lets the caller navigate.
   *
   * Evolu's repository resolves only after every row is stored. The legacy
   * document has no such promise, so this path writes synchronously and reads
   * the store's result: a refused write throws, and the panel keeps the reader
   * where the press happened instead of opening a branch that was never saved.
   * Nothing is optimistically added first, because a failure must not leave a
   * row in memory that the store does not have.
   */
  const writeBranch = useCallback(
    async (branch: ConversationRecord) => {
      if (sessionUserId === null) throw new Error("No signed-in account to branch into.");
      if (history !== null) {
        await history.branchConversation(branch);
        return;
      }

      if (resolvedConversationStorage === null || !hydrationWritableRef.current) {
        throw new Error("Conversation storage is unavailable.");
      }
      const baseRecords =
        conversationState.ownerId === sessionUserId ? conversationState.records : [];
      // Newest first, as the rail and the persisted cap expect.
      const records = [branch, ...baseRecords.filter((record) => record.id !== branch.id)];
      const result = writeConversations(resolvedConversationStorage, sessionUserId, records);
      setPersistenceOk(result.saved);
      if (!result.saved) throw new Error("The branch couldn't be created.");
      setTruncation({
        conversations: result.truncatedConversations,
        messages: result.truncatedMessages
      });
      setConversationState({
        ownerId: sessionUserId,
        records,
        activeId: conversationState.activeId
      });
    },
    [
      conversationState.activeId,
      conversationState.ownerId,
      conversationState.records,
      history,
      resolvedConversationStorage,
      sessionUserId
    ]
  );

  const removeMessageFromConversation = useCallback(
    (conversationId: string, messageId: string) => {
      if (sessionUserId === null) return;
      if (history !== null) {
        return history.removeMessage(conversationId, messageId);
      }
      mutatedRef.current = true;
      setConversationState((current) => {
        const baseRecords = current.ownerId === sessionUserId ? current.records : [];
        const activeId = current.ownerId === sessionUserId ? current.activeId : null;
        const records = baseRecords.flatMap((record) => {
          if (record.id !== conversationId) return [record];
          const messages = record.messages.filter((message) => message.id !== messageId);
          return messages.length === 0 ? [] : [{ ...record, messages }];
        });

        return {
          ownerId: sessionUserId,
          records,
          activeId: records.some((record) => record.id === activeId) ? activeId : null
        };
      });
    },
    [history, sessionUserId]
  );

  const startNewConversation = useCallback(() => {
    if (history !== null) {
      setExternalActiveId(null);
      return;
    }
    setConversationState((current) =>
      current.ownerId === sessionUserId ? { ...current, activeId: null } : current
    );
  }, [history, sessionUserId]);

  const selectConversation = useCallback(
    (id: string): boolean => {
      if (history !== null) {
        setExternalActiveId(id);
        return true;
      }
      setConversationState((current) =>
        current.ownerId === sessionUserId ? { ...current, activeId: id } : current
      );
      return true;
    },
    [history, sessionUserId]
  );

  const deleteConversation = useCallback(
    async (id: string) => {
      if (sessionUserId === null) return;
      if (history !== null) {
        await history.deleteConversation(id);
        setExternalActiveId((current) => (current === id ? null : current));
        return;
      }
      mutatedRef.current = true;
      setConversationState((current) => {
        const baseRecords = current.ownerId === sessionUserId ? current.records : [];
        const activeId = current.ownerId === sessionUserId ? current.activeId : null;
        const records = baseRecords.filter((record) => record.id !== id);
        return {
          ownerId: sessionUserId,
          records,
          activeId: activeId === id ? null : activeId
        };
      });
    },
    [history, sessionUserId]
  );

  /**
   * The one clear-all action. Returns whether the store accepted it, so the
   * Settings row can report a failure where the button was pressed instead of
   * only in the sidebar notice the sheet covers.
   */
  const clearConversations = useCallback(async (): Promise<boolean> => {
    if (sessionUserId === null) return false;
    if (history !== null) {
      try {
        await history.clearAll();
      } catch {
        return false;
      }
      setExternalActiveId(null);
      drafts.clearStored();
      return true;
    }
    mutatedRef.current = true;
    const cleared = clearConversationStore(resolvedConversationStorage, sessionUserId);
    setConversationState({ ownerId: sessionUserId, records: [], activeId: null });

    if (!cleared) {
      setPersistenceOk(false);
      setWriteNotice(
        "Local data could not be cleared completely. Storage is unavailable or blocked; the in-memory view was cleared."
      );
      drafts.clearStored();
      return false;
    }

    if (resolvedConversationStorage !== null) {
      hydrationWritableRef.current = true;
    }
    setPersistenceOk(resolvedConversationStorage !== null);
    setQuarantinePresent(false);
    setHydrationNotice(null);
    setWriteNotice(null);
    setTruncation({ conversations: false, messages: false });
    drafts.clearStored();
    return true;
  }, [drafts, history, resolvedConversationStorage, sessionUserId]);

  /**
   * User-initiated sign-out. The plaintext transcript of the account being
   * signed out is removed before the session call, so it does not survive on a
   * shared browser profile. A proxy 401 or transient session expiry uses
   * `auth.invalidateSession` instead and leaves local history intact.
   */
  const authSignOut = auth.signOut;
  const authUserId = auth.userId;
  const handleSignOut = useCallback(() => {
    if (authUserId !== null) {
      mutatedRef.current = false;
      // Production uses Evolu, but a legacy transcript from an older build may
      // still exist under the account-scoped key. Remove it on explicit sign-out.
      // `null` disables the legacy read/write path but must not prevent cleanup
      // of an account-scoped document left by an older build.
      const legacyStorage = conversationStorage ?? browserStorage();
      clearConversationStore(legacyStorage, authUserId);
      hydrationWritableRef.current = false;
      setConversationState({ ownerId: null, records: [], activeId: null });
      setExternalActiveId(null);
      setPersistenceOk(false);
      setHydrationNotice(null);
      setWriteNotice(null);
      setTruncation({ conversations: false, messages: false });
      setQuarantinePresent(false);
      // The owner runtime is account-scoped. Dispose it now, not after a grace
      // period, so no synced history keeps running or rendering after sign-out.
      disposeM1WorkspaceForUser(authUserId);
    }
    setTrustOpen(false);
    setOverlay(null);
    setDrawerOpen(false);
    void authSignOut();
  }, [authSignOut, authUserId, conversationStorage]);

  const verify = useCallback(async () => {
    abortRef.current?.abort();
    // A catalog read belongs to the connection it started on. Drop it before
    // that connection is replaced, so a late answer cannot name a router this
    // screen no longer trusts.
    modelsRequestRef.current?.abort();
    modelsRequestRef.current = null;
    // The catalog belonged to the old connection. Start the new session from
    // the stored choice's one-entry fallback; the verified effect below loads
    // the new router's list.
    setModelsState("idle");
    setCatalogModels(fallbackModels(selectedModelRef.current));
    runIdRef.current += 1;
    const runId = runIdRef.current;

    closeConnection(connectionRef.current);
    connectionRef.current = null;

    const controller = new AbortController();
    abortRef.current = controller;
    setTrust({ ...initialTrustState, status: "connecting" });

    try {
      const connection = await connect({
        proxyUrl: M1_PROXY_URL,
        signal: controller.signal,
        // The transport checks every sealed request against the same pin.
        assertDigest: digestGuard
      });

      if (controller.signal.aborted || runId !== runIdRef.current) {
        closeConnection(connection);
        return;
      }

      const report = connection.report.toJSON();
      const summary = summarizeVerificationReport(report, now());
      const codeDigest = summary.codeDigest;
      if (!summary.verified || !codeDigest) {
        closeConnection(connection);
        setTrust({
          ...initialTrustState,
          status: "failed",
          summary,
          report,
          error: {
            category: "attestation",
            message:
              "The security check came back incomplete, so we can't confirm the AI service is safe to use."
          }
        });
        return;
      }

      // A verified release identity is admitted by the build's sole owner
      // (native floor or browser IndexedDB), so it does not use the legacy
      // per-host digest pin. Unrelated hosts keep the legacy pin behavior.
      const released = reportRelease(connection.report);
      const pinHost = connection.host.trim() !== "" ? connection.host : (summary.host ?? "");
      const digest = released
        ? { trust: "match" as const, previousDigest: null, pinned: false }
        : evaluateObservedDigest(digestStorage, pinHost, codeDigest, now());
      connectionRef.current = connection;
      setTrust({
        status: "verified",
        digestTrust: digest.trust,
        connection,
        summary,
        report,
        error: null,
        previousDigest: digest.previousDigest,
        digestAcceptFailed: false,
        requestStarted: false
      });
    } catch (error) {
      if (controller.signal.aborted || runId !== runIdRef.current) return;

      const failure = describeCoreVerificationError(error);
      // A check that never reached the router is a lost path, not a rejected
      // document. Keep the transcript readable; a genuine attestation failure
      // keeps the blocking screen.
      const status: TrustStatus =
        failure.category === "network" || (offlineRef.current && failure.category === "unknown")
          ? "unreachable"
          : "failed";
      setTrust({
        ...initialTrustState,
        status,
        error: failure,
        report: failure.report ?? null,
        summary:
          failure.report === undefined ? null : summarizeVerificationReport(failure.report, now())
      });
    }
  }, [connect, digestGuard, digestStorage, now]);

  useEffect(() => {
    void verify();
    return () => {
      abortRef.current?.abort();
      runIdRef.current += 1;
      closeConnection(connectionRef.current);
      connectionRef.current = null;
    };
  }, [verify]);

  const verifiedConnection = trust.status === "verified" ? trust.connection : null;

  useEffect(
    () => () => {
      modelsRequestRef.current?.abort();
      modelsRequestRef.current = null;
    },
    []
  );

  // A check that was "not checked" because the network was down retries by
  // itself when the platform reports a network again.
  useEffect(() => {
    if (typeof window === "undefined") return;
    const retry = () => {
      if (trust.status !== "verified") void verify();
    };
    window.addEventListener("online", retry);
    return () => window.removeEventListener("online", retry);
  }, [trust.status, verify]);

  const onTrustLost = useCallback(
    (error: unknown, requestStarted: boolean) => {
      const host = connectionRef.current?.host ?? "";
      closeConnection(connectionRef.current);
      connectionRef.current = null;
      let failure: CoreVerificationFailure;
      if (
        error instanceof ChatFailure &&
        (error.category === "attestation" || error.category === "configuration")
      ) {
        const report =
          error.releaseReport ??
          (error.releaseError === undefined
            ? undefined
            : buildReleaseFailureReport(error.releaseError, {
                host,
                nowMs: now().getTime()
              }).toJSON());
        failure = {
          category: error.category,
          reason: error.category === "attestation" ? "rejected" : "invalid",
          message: error.message,
          ...(error.releaseError === undefined ? {} : { releaseError: error.releaseError }),
          ...(report === undefined ? {} : { report })
        };
      } else {
        failure = describeCoreVerificationError(error);
      }
      setTrust({
        ...initialTrustState,
        status:
          failure.category === "network" || (offlineRef.current && failure.category === "unknown")
            ? "unreachable"
            : "failed",
        requestStarted,
        error: failure,
        report: failure.report ?? null,
        summary:
          failure.report === undefined ? null : summarizeVerificationReport(failure.report, now())
      });
    },
    [now]
  );

  /**
   * A send verified under a digest this browser has not accepted. The digest
   * block is its own state: the conversation, the connection, and the report
   * that failed the check are kept, so acceptance re-enables the retry instead
   * of forcing a fresh discovery.
   */
  const onDigestBlocked = useCallback(
    (failure: ChatFailure) => {
      const block = failure.digest;
      const connection = connectionRef.current;
      if (connection === null || block?.report === undefined) {
        // Nothing to show from the failure itself; re-verify so the screen
        // reflects the router as it is now.
        void verify();
        return;
      }

      setTrust({
        status: "verified",
        digestTrust: block.trust,
        connection,
        summary: summarizeVerificationReport(block.report, now()),
        report: block.report,
        error: null,
        previousDigest: block.previousDigest,
        digestAcceptFailed: false,
        requestStarted: false
      });
    },
    [now, verify]
  );

  /**
   * Reads the router's catalog through the verified connection. The verified
   * effect calls it once per connection; the picker calls it again only after a
   * failed read.
   *
   * A list that arrives without the model this browser chose is a retired
   * model: the shell falls back to the build's default when that model is still
   * served, else to the first served chat model. The replacement is for this
   * session only; the stored preference is the reader's choice, and a transient
   * catalog gap must not erase it.
   */
  const loadModels = useCallback(
    (force = false) => {
      // The shell renders under the auth gate. Before a session restores there
      // is no credential to mint, so asking would answer 401 and turn a plain
      // signed-out visit into a spurious "your session expired". Read the
      // catalog only for a signed-in account.
      if (auth.status !== "signed-in" || auth.userId === null) return;
      if (verifiedConnection === null) return;
      if (modelsRequestRef.current !== null) return;
      if (!force && modelsState === "ready") return;

      const controller = new AbortController();
      modelsRequestRef.current = controller;
      setModelsState("loading");

      fetchM1Models(verifiedConnection.client, auth.tokenProvider, controller.signal)
        .then((loaded) => {
          if (controller.signal.aborted) return;
          setCatalogModels(loaded);
          setModelsState("ready");

          const current = selectedModelRef.current;
          const policy = modelPolicyRef.current;
          const visible = modelsForPolicy(loaded, policy);
          if (visible.some((entry) => entry.id === current)) return;
          const resolved = resolveEffectiveModel(visible, current, policy);
          if (resolved.modelId !== null && resolved.modelId !== current) {
            setDefaultModel(resolved.modelId);
          }
        })
        .catch((error: unknown) => {
          if (controller.signal.aborted) return;
          if (error instanceof ChatFailure) {
            if (error.category === "unauthenticated") {
              // A sign-out during the read is not an expiry; the gate already
              // says what happened, and this would overwrite it.
              if (sessionRef.current)
                auth.invalidateSession("Your session expired. Sign in again.");
              return;
            }
            if (error.category === "entitlement") {
              auth.requireEntitlement("Your plan doesn't include AI replies.");
              return;
            }
            if (error.category === "usage") {
              handleUsageDenied();
              setModelsState("fallback");
              return;
            }
            if (error.category === "digest") {
              onDigestBlocked(error);
              return;
            }
            if (error.category === "attestation" || error.category === "configuration") {
              onTrustLost(error, false);
              return;
            }
          }
          setModelsState("fallback");
        })
        .finally(() => {
          if (modelsRequestRef.current === controller) modelsRequestRef.current = null;
        });
    },
    [
      auth.invalidateSession,
      auth.requireEntitlement,
      auth.status,
      auth.tokenProvider,
      auth.userId,
      handleUsageDenied,
      modelsState,
      onDigestBlocked,
      onTrustLost,
      setDefaultModel,
      verifiedConnection
    ]
  );

  /**
   * A verified connection reads its catalog once. The picker retries a failed
   * read; a successful one is not fetched again on every open.
   */
  useEffect(() => {
    if (verifiedConnection === null) return;
    if (modelsState !== "idle") return;
    loadModels();
  }, [loadModels, modelsState, verifiedConnection]);

  /** The send verified again; refresh the facts the dialog prints. */
  const refreshVerified = useCallback(() => {
    const report = connectionRef.current?.client.currentVerification?.();
    if (report === undefined) return;
    const json = report.toJSON();
    setTrust((current) =>
      current.status === "verified" && !trustBlockedByDigest(current)
        ? {
            ...current,
            summary: summarizeVerificationReport(json, now()),
            report: json
          }
        : current
    );
  }, [now]);

  /**
   * The line opens the note in place; it closes again without changing what was
   * sent. Opening re-reads the pin because storage is shared across tabs.
   */
  const toggleTrustNote = useCallback(() => {
    if (trustOpen) {
      setTrustOpen(false);
      setTrust((current) =>
        current.digestAcceptFailed ? { ...current, digestAcceptFailed: false } : current
      );
      return;
    }

    setTrust((current) => {
      if (current.digestTrust !== "changed") return current;
      const host = pinHostOf(current);
      if (host === "") return current;
      const read = readTrustPin(digestStorage, host);
      return read.kind === "pinned" && read.pin.digest !== current.summary?.codeDigest
        ? { ...current, previousDigest: read.pin.digest }
        : current;
    });
    setTrustOpen(true);
  }, [digestStorage, trustOpen]);

  /**
   * Explicit acceptance of the digest this session attested. Only the trust
   * dialog calls this: nothing accepts on a timeout, a retry, or a reload, and
   * a failed write keeps the block instead of pretending the pin moved.
   */
  const acceptDigest = useCallback(() => {
    const observed = trust.summary?.codeDigest;
    const host = pinHostOf(trust);
    if (
      trust.summary?.release !== undefined ||
      !trustBlockedByDigest(trust) ||
      observed === undefined ||
      host === ""
    )
      return;

    // Re-read at click time: another tab may have accepted a digest, or the
    // record may have changed, since this screen rendered.
    const read = readTrustPin(digestStorage, host);
    const previous = read.kind === "pinned" ? read.pin.digest : null;

    const apply = (accepted: boolean) => {
      setTrust((current) => {
        if (
          !trustBlockedByDigest(current) ||
          pinHostOf(current) !== host ||
          current.summary?.codeDigest !== observed
        ) {
          return current;
        }
        return accepted
          ? {
              ...current,
              digestTrust: "match",
              previousDigest: previous,
              digestAcceptFailed: false
            }
          : { ...current, previousDigest: previous, digestAcceptFailed: true };
      });
      if (accepted) setTrustOpen(false);
    };

    // Another tab already recorded this digest: no write is needed.
    if (previous === observed) {
      apply(true);
      return;
    }

    apply(acceptObservedDigest(digestStorage, host, observed, now()));
  }, [digestStorage, now, trust]);

  /**
   * A failed check or an unaccepted digest is not a hidden state: the note
   * opens when the state arrives, and send stays off until it clears.
   */
  useEffect(() => {
    if (trust.status === "failed" || trustBlockedByDigest(trust)) setTrustOpen(true);
  }, [trust.status, trust.digestTrust]);

  /**
   * Expiry, wake, and reconnect are the three ways a "checked" label can go
   * stale. Re-verify only after the deadline and never while a reply streams:
   * `verify` aborts the open request, so a busy panel waits for idle.
   */
  useEffect(() => {
    if (trust.status !== "verified") return;
    if (
      typeof window === "undefined" ||
      typeof document === "undefined" ||
      typeof window.setTimeout !== "function" ||
      typeof window.addEventListener !== "function" ||
      typeof document.addEventListener !== "function"
    ) {
      return;
    }
    const expiresAt = trust.summary?.freshness.expiresAt;
    if (!expiresAt) return;
    const deadline = new Date(expiresAt).getTime();
    if (!Number.isFinite(deadline)) return;

    const doc = document;
    const recheck = () => {
      // A background reply keeps its connection; re-verifying would remount
      // the panels and cancel the run.
      if (anyBusy) return;
      if (Date.now() >= deadline) void verify();
    };
    const timer = window.setTimeout(recheck, Math.max(0, deadline - Date.now()) + 1000);
    window.addEventListener("online", recheck);
    const onVisibility = () => {
      if (doc.visibilityState === "visible") recheck();
    };
    doc.addEventListener("visibilitychange", onVisibility);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener("online", recheck);
      doc.removeEventListener("visibilitychange", onVisibility);
    };
  }, [trust.status, trust.summary?.freshness.expiresAt, anyBusy, verify]);

  const dismissActionError = useCallback(() => setActionError(null), []);

  const toggleSidebar = useCallback(() => {
    if (compact) {
      setDrawerOpen((current) => !current);
      return;
    }
    setSidebarCollapsed((current) => {
      const next = !current;
      persistSidebarCollapsed(next);
      return next;
    });
  }, [compact]);

  const openSidebar = useCallback(() => {
    if (compact) {
      setDrawerOpen(true);
      return;
    }
    persistSidebarCollapsed(false);
    setSidebarCollapsed(false);
  }, [compact]);

  const closeDrawer = useCallback(() => {
    drawerCloseFocusRef.current = "trigger";
    setDrawerOpen(false);
  }, []);

  /**
   * The palette is modal. On compact the drawer is modal too, so it closes
   * before the palette mounts; focus is handed to the new surface instead of
   * bouncing back to the header trigger.
   */
  const openOverlay = useCallback(
    (next: Exclude<M1Overlay, null>) => {
      if (compact && drawerOpen) {
        drawerCloseFocusRef.current = null;
        setDrawerOpen(false);
      }
      setOverlay(next);
    },
    [compact, drawerOpen]
  );

  /**
   * Settings is a page. Opening it writes `/settings`, closes the palette, and
   * leaves the chat mounted underneath so a reply can keep streaming.
   */
  const openSettings = useCallback(
    (anchor: string | null = null) => {
      if (settingsEntry.open) {
        // A registered opener may name a section while the page is already up:
        // treat it as choosing that tab rather than as a no-op.
        if (anchor === null || anchor === settingsEntry.anchor) return;
        setSettingsEntry({ open: true, anchor });
        pushSettingsEntry(anchor);
        return;
      }
      const fromPlan = planOpen;
      if (fromPlan) {
        planCloseFocusRef.current = null;
        setPlanEntry({ open: false });
      }
      if (compact && drawerOpen) {
        drawerCloseFocusRef.current = null;
        setDrawerOpen(false);
      }
      if (connectorsOpen) {
        connectorsCloseFocusRef.current = null;
        setConnectorsOpen(false);
      }
      if (hostsOpen) {
        hostsCloseFocusRef.current = null;
        setHostsOpen(false);
      }
      setOverlay(null);
      setSettingsEntry({ open: true, anchor });
      if (fromPlan) replaceSettingsEntry(anchor);
      else pushSettingsEntry(anchor);
    },
    [
      compact,
      connectorsOpen,
      drawerOpen,
      hostsOpen,
      planOpen,
      settingsEntry.open,
      settingsEntry.anchor
    ]
  );

  // The composition root owns states that are resolved on this page — signing
  // in again after an account refusal, for one — and it cannot reach the menu
  // that opens it. Register while mounted so that action is never a dead
  // control.
  useEffect(() => registerSettingsOpener((anchor) => openSettings(anchor)), [openSettings]);

  /** The full report lives in Settings, never in an overlay over the chat. */
  const openTrustDetails = useCallback(() => openSettings("trust"), [openSettings]);

  /**
   * Focus returns to the control that opened the page, once the chat rail is
   * back. The account button is not mounted while the rail shows settings
   * tabs, so this is recorded here and consumed by the effect above.
   */
  const restoreSettingsTriggerFocus = useCallback(() => {
    restoreSettingsFocusRef.current = true;
  }, []);

  /**
   * Back and Escape return to the chat. Focus goes to the control that opened
   * the page, unless a conversation selection is taking over the surface.
   */
  const closeSettings = useCallback(
    (restoreFocus = true) => {
      setSettingsEntry({ open: false, anchor: null });
      leaveSettingsEntry();
      if (restoreFocus) restoreSettingsTriggerFocus();
    },
    [restoreSettingsTriggerFocus]
  );

  /** Leave Settings for a destination that owns its own focus. */
  const leaveSettings = useCallback(() => {
    if (!settingsEntry.open) return;
    setSettingsEntry({ open: false, anchor: null });
    leaveSettingsEntry();
  }, [settingsEntry.open]);

  /** Back, Escape, and the page's Back control all return to the chat. */
  const closePlan = useCallback(() => {
    planCloseFocusRef.current = "trigger";
    setPlanEntry({ open: false });
    leavePlanEntry();
  }, []);

  /**
   * Plan is a page like Settings: opening it writes `/plan`, closes the
   * palette and any other destination, and leaves the chat mounted beneath.
   */
  const openPlan = useCallback(
    (trigger: HTMLButtonElement | null = null) => {
      if (planOpen) return;
      if (compact && drawerOpen) {
        drawerCloseFocusRef.current = null;
        setDrawerOpen(false);
      }
      const fromSettings = settingsEntry.open;
      if (fromSettings) setSettingsEntry({ open: false, anchor: null });
      if (connectorsOpen) {
        connectorsCloseFocusRef.current = null;
        setConnectorsOpen(false);
      }
      if (hostsOpen) {
        hostsCloseFocusRef.current = null;
        setHostsOpen(false);
      }
      if (openProjectId !== null) {
        projectCloseFocusRef.current = "main";
        setOpenProjectId(null);
      }
      planTriggerRef.current = trigger;
      setPlanEntry({ open: true });
      if (fromSettings) replacePlanEntry();
      else pushPlanEntry();
      setActionError(null);
      setOverlay(null);
    },
    [compact, connectorsOpen, drawerOpen, hostsOpen, openProjectId, planOpen, settingsEntry.open]
  );

  /** Leave Plan for a destination that owns its own focus. */
  const leavePlan = useCallback(() => {
    if (!planOpen) return;
    planCloseFocusRef.current = null;
    setPlanEntry({ open: false });
    leavePlanEntry();
  }, [planOpen]);

  const handleOpenPlanSidebar = useCallback(
    (trigger: HTMLButtonElement | null) => {
      if (planOpen) closePlan();
      else openPlan(trigger);
    },
    [closePlan, openPlan, planOpen]
  );

  useEffect(() => {
    if (planOpen) return;
    const target = planCloseFocusRef.current;
    if (target === null) return;
    planCloseFocusRef.current = null;
    if (target === "trigger") {
      const trigger = planTriggerRef.current;
      planTriggerRef.current = null;
      if (trigger !== null && trigger.isConnected !== false) trigger.focus();
      else mainRef.current?.focus();
      return;
    }
    mainRef.current?.focus();
  }, [planOpen]);

  // Push taps and `ai.cottage.app://chat/<id>` links dispatch through this
  // seam while the chat shell is mounted. Selecting the conversation leaves
  // Settings and the compact drawer so the target chat is actually visible.
  useEffect(
    () =>
      registerConversationOpener((conversationId) => {
        leaveSettings();
        leavePlan();
        if (compact && drawerOpen) {
          drawerCloseFocusRef.current = null;
          setDrawerOpen(false);
        }
        selectConversation(conversationId);
      }),
    [compact, drawerOpen, leavePlan, leaveSettings, selectConversation]
  );

  /**
   * A tab is a place in the page, so choosing one replaces the current route
   * entry instead of stacking a new one: Back still leaves Settings rather
   * than walking through every tab the reader looked at.
   */
  const selectSettingsTab = useCallback((tab: SettingsTab) => {
    const anchor = settingsAnchorForTab(tab);
    setSettingsEntry({ open: true, anchor });
    pushSettingsEntry(anchor);
  }, []);

  // The browser can leave the page without the Back control. Keep the route
  // subscription here so both exits restore the same focus.
  useEffect(() => {
    if (typeof window === "undefined") return;

    const onPopState = (): void => {
      const next = readSettingsEntry();
      setSettingsEntry(next);
      if (next.open || !settingsOpenRef.current) return;
      restoreSettingsTriggerFocus();
    };

    return subscribeToSettingsRoute(onPopState);
  }, [restoreSettingsTriggerFocus]);

  // Browser Back and Forward for `/plan` share the same focus restoration.
  useEffect(() => {
    if (typeof window === "undefined") return;

    const onPopState = (): void => {
      const next = readPlanEntry();
      setPlanEntry(next);
      if (next.open || !planOpenRef.current) return;
      planCloseFocusRef.current = "trigger";
    };

    return subscribeToPlanRoute(onPopState);
  }, []);

  // Escape returns to the chat. The export dialog and every inline confirmation
  // prevent the default action and stop the event when they own Escape, so an
  // event that reaches here is the page's own.
  useEffect(() => {
    // A modal above the page owns Escape first: the palette and the trust
    // dialog close themselves, the compact drawer closes itself, and the page
    // stays where it was.
    if (!settingsEntry.open || drawerOpen || overlay !== null || trustOpen || settingsModalOpen) {
      return;
    }
    if (typeof document === "undefined") return;

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      closeSettings();
    };

    const doc = document;
    doc.addEventListener("keydown", onKeyDown);
    return () => doc.removeEventListener("keydown", onKeyDown);
  }, [closeSettings, drawerOpen, overlay, settingsEntry.open, settingsModalOpen, trustOpen]);

  // Escape returns from Plan to the chat unless a sheet above it owns Escape.
  useEffect(() => {
    if (!planOpen || drawerOpen || overlay !== null || trustOpen) return;
    if (typeof document === "undefined") return;

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      closePlan();
    };

    const doc = document;
    doc.addEventListener("keydown", onKeyDown);
    return () => doc.removeEventListener("keydown", onKeyDown);
  }, [closePlan, drawerOpen, overlay, planOpen, trustOpen]);

  useM1CommandShortcut(
    () => openOverlay("palette"),
    auth.status === "signed-in" &&
      overlay === null &&
      !trustOpen &&
      !settingsEntry.open &&
      !planOpen
  );

  /**
   * Starts a new conversation, optionally filed into a project. The guards are
   * shared: a new chat is a new chat, whatever it will belong to. The project
   * belongs to the draft and is spent by the first saved turn.
   */
  const beginNewChat = useCallback(
    (projectId: string | null) => {
      // The sidebar stays usable on the settings page. A new chat is a move back
      // to the chat, so the page leaves first and any refusal is visible there.
      leaveSettings();
      leavePlan();
      if (openProjectId !== null) {
        projectCloseFocusRef.current = "main";
        setOpenProjectId(null);
      }
      if (connectorsOpen) {
        connectorsCloseFocusRef.current = null;
        setConnectorsOpen(false);
      }
      if (hostsOpen) {
        hostsCloseFocusRef.current = null;
        setHostsOpen(false);
      }
      setActionError(null);
      startNewConversation();
      setNewChatProjectId(projectId);
      if (compact && drawerOpen) {
        drawerCloseFocusRef.current = "main";
        setDrawerOpen(false);
      }
      setOverlay(null);
      setTrustOpen(false);
    },
    [
      compact,
      connectorsOpen,
      drawerOpen,
      hostsOpen,
      leavePlan,
      leaveSettings,
      openProjectId,
      startNewConversation
    ]
  );

  const handleNewChat = useCallback(() => beginNewChat(null), [beginNewChat]);
  const handleNewChatInProject = useCallback(
    (projectId: string) => beginNewChat(projectId),
    [beginNewChat]
  );

  /**
   * Opens a project's page in the main column. The rail stays; on a phone the
   * drawer closes so the page is on screen, and the closed drawer hands focus
   * to `main` the way a row selection does.
   */
  const handleOpenProject = useCallback(
    (projectId: string, trigger: HTMLButtonElement | null) => {
      leaveSettings();
      if (connectorsOpen) {
        connectorsCloseFocusRef.current = null;
        setConnectorsOpen(false);
      }
      if (hostsOpen) {
        hostsCloseFocusRef.current = null;
        setHostsOpen(false);
      }
      projectTriggerRef.current = trigger;
      setOpenProjectId(projectId);
      setActionError(null);
      setOverlay(null);
      if (compact && drawerOpen) {
        drawerCloseFocusRef.current = "main";
        setDrawerOpen(false);
      }
    },
    [compact, connectorsOpen, drawerOpen, hostsOpen, leavePlan, leaveSettings]
  );

  /**
   * Closes the project page and returns focus to the rail row that opened it.
   * The page's Back control and the system Back gesture share it.
   */
  const closeProject = useCallback(() => {
    projectCloseFocusRef.current = "trigger";
    setOpenProjectId(null);
  }, []);

  /**
   * Closes the Connectors page and returns focus to the rail row that opened
   * it. The page's Back control, the active-row toggle, and the system Back
   * gesture share it.
   */
  const closeConnectors = useCallback(() => {
    connectorsCloseFocusRef.current = "trigger";
    setConnectorsOpen(false);
  }, []);

  /**
   * Opens the Connectors page in the main column. The rail stays; on a phone
   * the drawer closes so the page is on screen, and the closed drawer hands
   * focus to `main` the way a row selection does.
   */
  const handleOpenConnectors = useCallback(
    (trigger: HTMLButtonElement | null) => {
      // The active destination is the way back on a desktop, where the page
      // draws no Back control: a second press closes it and returns focus.
      if (connectorsOpen) {
        closeConnectors();
        return;
      }
      leaveSettings();
      leavePlan();
      if (openProjectId !== null) {
        projectCloseFocusRef.current = "main";
        setOpenProjectId(null);
      }
      if (hostsOpen) {
        hostsCloseFocusRef.current = null;
        setHostsOpen(false);
      }
      connectorsTriggerRef.current = trigger;
      setConnectorsOpen(true);
      setActionError(null);
      setOverlay(null);
      if (compact && drawerOpen) {
        drawerCloseFocusRef.current = "main";
        setDrawerOpen(false);
      }
    },
    [
      closeConnectors,
      compact,
      connectorsOpen,
      drawerOpen,
      hostsOpen,
      leavePlan,
      leaveSettings,
      openProjectId
    ]
  );

  // The page focuses itself when it opens and restores the rail control when it
  // closes. The trigger is recorded at open time because the page's Back
  // control is unmounted with the page.
  useEffect(() => {
    if (connectorsOpen) return;
    const target = connectorsCloseFocusRef.current;
    if (target === null) return;
    connectorsCloseFocusRef.current = null;
    if (target === "trigger") {
      const trigger = connectorsTriggerRef.current;
      connectorsTriggerRef.current = null;
      if (trigger !== null && trigger.isConnected !== false) trigger.focus();
      else mainRef.current?.focus();
      return;
    }
    mainRef.current?.focus();
  }, [connectorsOpen]);

  /**
   * Closes the Hosts page and returns focus to the rail row that opened it.
   * The Back control, the active-row toggle and system Back share it.
   */
  const listHostsRemote = useMemo(
    () => (remoteCommands === null ? null : () => remoteCommands.hosts()),
    [remoteCommands]
  );

  const closeHosts = useCallback(() => {
    hostsCloseFocusRef.current = "trigger";
    setHostsOpen(false);
  }, []);

  /**
   * Opens Hosts in the main column. Like Connectors, a second press on the
   * active rail row closes it; opening another destination closes Hosts.
   */
  const handleOpenHosts = useCallback(
    (trigger: HTMLButtonElement | null) => {
      if (hostsOpen) {
        closeHosts();
        return;
      }
      leaveSettings();
      leavePlan();
      if (openProjectId !== null) {
        projectCloseFocusRef.current = "main";
        setOpenProjectId(null);
      }
      if (connectorsOpen) {
        connectorsCloseFocusRef.current = null;
        setConnectorsOpen(false);
      }
      hostsTriggerRef.current = trigger;
      setHostsOpen(true);
      setActionError(null);
      setOverlay(null);
      if (compact && drawerOpen) {
        drawerCloseFocusRef.current = "main";
        setDrawerOpen(false);
      }
    },
    [
      closeHosts,
      compact,
      connectorsOpen,
      drawerOpen,
      hostsOpen,
      leavePlan,
      leaveSettings,
      openProjectId
    ]
  );

  useEffect(() => {
    if (hostsOpen) return;
    const target = hostsCloseFocusRef.current;
    if (target === null) return;
    hostsCloseFocusRef.current = null;
    if (target === "trigger") {
      const trigger = hostsTriggerRef.current;
      hostsTriggerRef.current = null;
      if (trigger !== null && trigger.isConnected !== false) trigger.focus();
      else mainRef.current?.focus();
      return;
    }
    mainRef.current?.focus();
  }, [hostsOpen]);

  /**
   * A project chosen in the palette is the rail's own move: the palette closes,
   * then the page opens, and the page takes focus the way it does from a rail
   * row. There is no rail trigger to return to, so Back lands on the main
   * column instead.
   */
  const handleSelectProjectFromPalette = useCallback(
    (projectId: string) => handleOpenProject(projectId, null),
    [handleOpenProject]
  );

  const handleSelectConversation = useCallback(
    (id: string): boolean => {
      // Choosing a conversation is a move back to the chat, including when the
      // switch is refused: the notice belongs on the surface it is about.
      leaveSettings();
      leavePlan();
      if (openProjectId !== null) {
        projectCloseFocusRef.current = "main";
        setOpenProjectId(null);
      }
      if (connectorsOpen) {
        connectorsCloseFocusRef.current = null;
        setConnectorsOpen(false);
      }
      if (hostsOpen) {
        hostsCloseFocusRef.current = null;
        setHostsOpen(false);
      }
      setActionError(null);
      selectConversation(id);
      if (compact && drawerOpen) {
        drawerCloseFocusRef.current = "main";
        setDrawerOpen(false);
      }
      return true;
    },
    [
      compact,
      connectorsOpen,
      drawerOpen,
      hostsOpen,
      leavePlan,
      leaveSettings,
      openProjectId,
      selectConversation
    ]
  );

  // System Back closes the top destination and returns to the chat. Each
  // layer exists only while its place is open; a drawer or sheet above it
  // registers later and closes first.
  useBackDismiss(planOpen, closePlan);
  useBackDismiss(settingsEntry.open, closeSettings);
  useBackDismiss(connectorsOpen, closeConnectors);
  useBackDismiss(hostsOpen, closeHosts);
  useBackDismiss(openProjectId !== null, closeProject);

  const handleDeleteConversation = useCallback(
    async (id: string) => {
      const target = chatSlotsRef.current.find((slot) => slot.conversationId === id);
      if (target !== undefined && (target.busy || target.queued > 0)) {
        setActionNotice(target.busy ? BUSY_ACTION_NOTICE : M1_QUEUE_SWITCH_NOTICE);
        if (compact && drawerOpen) closeDrawer();
        return;
      }
      setActionError(null);
      try {
        await deleteConversation(id);
        // A draft belongs to its conversation: the conversation is gone, so the
        // draft goes with it, and that is said rather than discovered later.
        if (drafts.take(id) !== "") {
          setDraftNotice("The draft for the deleted conversation was discarded with it.");
        }
        if (compact && drawerOpen) {
          drawerCloseFocusRef.current = "main";
          setDrawerOpen(false);
        }
      } catch {
        setActionError("The conversation couldn't be deleted. Try again.");
      }
    },
    [closeDrawer, compact, deleteConversation, drafts, drawerOpen]
  );

  const authScreen = (
    <div
      style={APP_HEIGHT_STYLE}
      className="flex h-dvh min-h-dvh w-full flex-col overflow-y-auto bg-m1-canvas px-4 pb-[calc(var(--m1-safe-b)+24px)] pt-[calc(var(--m1-safe-t)+24px)] text-m1-ink"
    >
      <div className="m-auto w-full max-w-md">
        <M1AuthGate
          status={auth.status}
          message={auth.message}
          pendingEmail={auth.pendingEmail}
          onSignIn={auth.signIn}
          onSignUp={auth.signUp}
          onResend={auth.resendVerification}
          onSignOut={handleSignOut}
          onOpenPlans={billing === null ? undefined : () => openPlan()}
          onRetry={auth.retry}
          capturedReferralCode={capturedReferralCode}
          storePlatform={storePlatform}
          trialEligible={authTrialEligible}
          referralEnabled={authReferralEnabled}
          onApplyReferralCode={billing === null ? undefined : applyGateReferralCode}
          nativeSignIn={
            auth.authMode === "native"
              ? {
                  state: auth.nativeState,
                  userCode: auth.nativeUserCode,
                  verificationUri: auth.nativeVerificationUri,
                  onBegin: auth.beginNativeSignIn,
                  onCancel: auth.cancelNativeSignIn,
                  onSignInWithPassword: auth.signInWithPassword,
                  onSignUpWithPassword: auth.signUpWithPassword,
                  onSignInWithGoogle: auth.signInWithGoogle,
                  onCancelGoogle: auth.cancelGoogleSignIn,
                  onRequestPasswordReset: auth.requestPasswordReset
                }
              : undefined
          }
        />
      </div>
    </div>
  );

  const planScreen = (
    <div
      style={APP_HEIGHT_STYLE}
      data-m1-app
      className="flex h-dvh min-h-dvh w-full flex-col overflow-hidden bg-m1-canvas text-m1-ink"
    >
      <div
        data-testid="m1-plan-slot"
        className="flex min-h-0 min-w-0 flex-1 flex-col bg-m1-canvas pb-[var(--m1-safe-b)] pt-[var(--m1-safe-t)]"
      >
        <M1PlanPage
          billing={billing}
          storePlatform={storePlatform}
          controller={billingOverview}
          onBack={closePlan}
          onOpenSettings={() => openSettings()}
        />
      </div>
    </div>
  );

  const remoteRunHeader = useMemo<RemoteRunHeaderState | null>(() => {
    const runtime = chatControl.runtime;
    if (
      activeConversation === null ||
      runtime === null ||
      !runtime.remoteActive ||
      runtime.hostLabel === null
    ) {
      return null;
    }
    return remoteRunHeaderState(runtime.controller, runtime.hostLabel, activeProject?.name ?? null);
  }, [activeConversation, activeProject?.name, chatControl.runtime]);

  if (auth.status !== "signed-in") {
    if (auth.status === "unentitled" && planOpen) return planScreen;
    return authScreen;
  }

  if (ownerGate) {
    return (
      <main
        data-m1-app
        data-testid="m1-owner-gate"
        style={APP_HEIGHT_STYLE}
        className="flex h-dvh min-h-dvh w-full flex-col overflow-y-auto bg-m1-canvas pb-[var(--m1-safe-b)] pt-[var(--m1-safe-t)] text-m1-ink"
      >
        <div className="mx-auto flex w-full max-w-2xl items-center justify-end px-4 pt-4">
          <M1Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={handleSignOut}
            aria-label="Sign out"
          >
            <LogOut className="h-4 w-4" aria-hidden="true" />
            Sign out
          </M1Button>
        </div>
        <div className="mx-auto flex w-full max-w-2xl flex-1 flex-col justify-center gap-4 px-4 py-6">
          {ownerGate}
        </div>
      </main>
    );
  }

  const hasMessages = (activeConversation?.messages.length ?? 0) > 0;
  const digestBlocked = trustBlockedByDigest(trust);
  /**
   * The header's execution-device picker follows the same lock as the rest of
   * the shell: a router check or a running turn keeps the current target until
   * it settles. The panel's old composer picker used the same two conditions.
   */
  const deviceControlVerifying =
    trust.status !== "verified" ||
    verifiedConnection === null ||
    !liveSession ||
    offline ||
    digestBlocked;
  const headerExecutionDevice =
    chatControl.runtime === null
      ? null
      : {
          entries: chatControl.runtime.entries,
          currentTarget: chatControl.runtime.currentTarget,
          onSelect: chatControl.runtime.selectEntry,
          disabled: deviceControlVerifying || activeBusy,
          ...(deviceControlVerifying
            ? { disabledReason: "Device selection resumes after the security check." }
            : activeBusy
              ? { disabledReason: "Wait for this reply to finish before switching devices." }
              : {}),
          notice: chatControl.runtime.blocker,
          onOpenHosts: () => {
            handleOpenHosts(null);
          }
        };
  // One owner for "the composer is paused": a lost path (offline), a router
  // that could not be checked, or a cached identity. Admission never enters
  // this decision; it only supplies an informational sync notice.
  const sendBlock: "offline" | "session" | "router" | null = !liveSession
    ? "session"
    : offline
      ? "offline"
      : trustUnreachable(trust)
        ? "router"
        : null;
  // A relay that refused this owner while another one admitted it. Only the
  // label and the fixed reason text are rendered; the raw message stays out.
  const admissionBlockedRelays =
    admission !== null && admission.status === "admitted" ? (admission.blocked ?? []) : [];
  const replaceRequiredRelay = admissionBlockedRelays.some(
    (entry) => entry.reason === "replace-required"
  );
  const replaceRequiredAdmission =
    admission !== null && admission.status === "blocked" && admission.reason === "replace-required";
  // The certificate bar above the transcript already names a refused
  // workspace. Repeating its refusal under the composer would say the same
  // thing twice, so the bar owns the pause.
  const certificateBarOwnsPause = certificateNotice !== undefined && certificateNotice !== null;
  const notice: ReactNode =
    sendBlock === "offline" ? (
      <div
        role="status"
        data-testid="m1-composer-notice"
        className="flex flex-wrap items-center justify-between gap-2 text-m1-sm leading-5 text-m1-ink-3"
      >
        <span>
          Offline — you can read your chats. Sending resumes when you&apos;re back online.
        </span>
      </div>
    ) : sendBlock === "session" ? (
      <p
        role="status"
        data-testid="m1-composer-notice"
        className="text-m1-sm leading-5 text-m1-ink-3"
      >
        Sign-in couldn&apos;t be confirmed. Your chats stay readable; sending resumes when the
        connection is back.
      </p>
    ) : sendBlock === "router" ? (
      <div
        role="status"
        data-testid="m1-composer-notice"
        className="flex flex-wrap items-center justify-between gap-2 text-m1-sm leading-5 text-m1-ink-3"
      >
        <span>
          Can&apos;t reach the AI service. Your chats stay readable; sending resumes when it&apos;s
          reachable.
        </span>
        <M1Button
          type="button"
          variant="secondary"
          size="sm"
          className="shrink-0"
          onClick={() => void verify()}
        >
          Try again
        </M1Button>
      </div>
    ) : admissionBlockedRelays.length > 0 ? (
      replaceRequiredRelay && !linkedWorkspace && onUseThisDevice !== undefined ? (
        <div
          role="status"
          data-testid="m1-composer-notice"
          className="flex flex-wrap items-center justify-between gap-2 text-m1-sm leading-5 text-m1-ink-3"
        >
          <span>Saving paused. This device isn&apos;t saving to your account.</span>
          <M1Button
            type="button"
            variant="secondary"
            size="sm"
            className="shrink-0"
            onClick={onUseThisDevice}
          >
            Use this device for your account
          </M1Button>
        </div>
      ) : null
    ) : replaceRequiredAdmission &&
      !linkedWorkspace &&
      !certificateBarOwnsPause &&
      onUseThisDevice !== undefined ? (
      <div
        role="status"
        data-testid="m1-composer-notice"
        className="flex flex-wrap items-center justify-between gap-2 text-m1-sm leading-5 text-m1-ink-3"
      >
        <span>Saving paused. This device isn&apos;t saving to your account.</span>
        <M1Button
          type="button"
          variant="secondary"
          size="sm"
          className="shrink-0"
          onClick={onUseThisDevice}
        >
          Use this device for your account
        </M1Button>
      </div>
    ) : activeRunTargetBlocker !== null ? (
      <p
        role="alert"
        data-testid="m1-run-target-blocker"
        className="text-m1-sm leading-5 text-m1-danger"
      >
        {activeRunTargetBlocker}
      </p>
    ) : null;
  const linkedNotAdmitted =
    linkedWorkspace && admission !== null && admission.status !== "admitted" && history !== null;
  const admitted = admission === null || admission.status === "admitted";
  const syncedViaRelay = admitted && history !== null && history.syncStatus?.type === "Synced";
  const syncTone: "ok" | "pending" | "error" =
    history === null
      ? persistenceOk
        ? "ok"
        : "error"
      : history.status !== "ready"
        ? "pending"
        : syncedViaRelay
          ? "ok"
          : history.syncStatus?.type === "Error"
            ? "error"
            : "pending";
  // The account footer prints this line. Precedence is the connectivity
  // model's: a real failure, then the quiet connection or local-only line,
  // then the trust check, then sync.
  const statusTone: "ok" | "pending" | "error" =
    accountNotice !== null
      ? "error"
      : trust.status === "failed"
        ? "error"
        : digestBlocked
          ? "error"
          : connectivity !== null
            ? connectivity.tone
            : trust.status === "connecting" || trust.status === "unreachable"
              ? "pending"
              : syncTone;
  const statusLabel =
    accountNotice !== null
      ? "Check failed"
      : trust.status === "failed"
        ? "Security check failed"
        : digestBlocked
          ? "Security check changed - review"
          : connectivity !== null
            ? connectivity.label
            : trust.status === "connecting"
              ? "Checking security"
              : trust.status === "unreachable"
                ? "Security not checked yet"
                : history === null
                  ? persistenceOk
                    ? "Saved on this device"
                    : "Not saved"
                  : history.status !== "ready"
                    ? "Loading history"
                    : syncedViaRelay
                      ? "Saved to your account"
                      : "Saving to your account";
  // The footer prints the short label; the full diagnostic stays in the
  // accessible name and tooltip so the notice slot remains its only visible home.
  const statusDetail =
    accountNotice ??
    connectivity?.detail ??
    (trust.status === "unreachable"
      ? "We couldn't reach the AI service, so we couldn't confirm it's running the software we expect."
      : statusLabel);

  // One view model for the line and the note: two copies of the same labels is
  // how they drift.
  const surface = trustSurface(trust);

  // Storage wording is the same state the footer shows, without the trust line.
  const storageLabel =
    connectivity?.label ??
    (history === null
      ? persistenceOk
        ? "Saved on this device"
        : "Not saved"
      : history.status !== "ready"
        ? "Loading history"
        : syncedViaRelay
          ? "Saved to your account"
          : "Saving to your account");

  const handleOpenHelp = (): void => {
    openOverlay("help");
  };

  const handleSettingsSignOut = (): void => {
    // Sign-out unmounts the shell; do not pull focus back to a trigger that is
    // about to leave the document.
    closeSettings(false);
    handleSignOut();
  };

  // Only actions with a real destination are listed. Sign out stays in the
  // account menu, where the confirmation names the account and the history
  // consequence.
  const commandActions: M1CommandAction[] = [
    {
      id: "new-chat",
      label: "New thread",
      keywords: "create compose start",
      icon: SquarePen,
      onSelect: handleNewChat
    },
    ...(billing === null
      ? []
      : ([
          {
            id: "plan",
            label: "Plan & usage",
            keywords: "billing subscription upgrade plan usage",
            icon: CreditCard,
            onSelect: () => openPlan()
          }
        ] satisfies M1CommandAction[])),
    {
      id: "settings",
      label: "Settings",
      keywords: "preferences appearance account",
      icon: Settings,
      onSelect: () => openSettings()
    },
    ...(theme === null
      ? []
      : ([
          {
            id: "theme-light",
            label: "Use light appearance",
            keywords: "theme light mode",
            icon: Sun,
            onSelect: () => theme.setTheme("light")
          },
          {
            id: "theme-dark",
            label: "Use dark appearance",
            keywords: "theme dark mode",
            icon: Moon,
            onSelect: () => theme.setTheme("dark")
          },
          {
            id: "theme-system",
            label: "Use system appearance",
            keywords: "theme system auto",
            icon: Monitor,
            onSelect: () => theme.setTheme("system")
          }
        ] satisfies M1CommandAction[])),
    {
      id: "security",
      label: "Security details",
      keywords: "security check AI service verification",
      icon: ShieldCheck,
      onSelect: openTrustDetails
    },
    ...(canManageDevices || (canManageSessions && sessionsPort !== undefined)
      ? ([
          {
            id: "devices",
            label: "Devices",
            keywords: "manage devices signed in",
            icon: MonitorSmartphone,
            onSelect: () => openSettings("devices")
          }
        ] satisfies M1CommandAction[])
      : [])
  ];

  let planRow:
    | {
        readonly open: boolean;
        readonly onOpen: (trigger: HTMLButtonElement | null) => void;
        readonly label: string;
        readonly actionLabel: string;
        readonly attention?: boolean;
      }
    | undefined;
  let accountPlanLabel: string | null | undefined;
  let usageNotice: UsageNoticeState | null = null;
  if (billing !== null) {
    const state = billingOverview.state;
    if (state.status === "ready") {
      const { overview } = state;
      const navigation = planNavigationState(overview);
      accountPlanLabel = navigation.accountLabel;
      usageNotice = usageNoticeState(overview);
      planRow = {
        open: planOpen,
        onOpen: handleOpenPlanSidebar,
        label: navigation.label,
        actionLabel: navigation.actionLabel,
        attention: navigation.attention
      };
    } else if (state.status !== "unauthenticated" && state.status !== "unavailable") {
      planRow = {
        open: planOpen,
        onOpen: handleOpenPlanSidebar,
        label: "Plan & usage",
        actionLabel: "View",
        attention: false
      };
    }
  }

  const noticeSlot =
    trust.status === "verified" && (truncationNotices.length > 0 || showLocalDataNotice) ? (
      <details
        data-testid={showLocalDataNotice ? "m1-local-data-notice" : undefined}
        className="group px-4 pb-2"
      >
        <summary className="flex min-h-11 cursor-pointer select-none list-none items-center gap-1.5 py-1 text-m1-sm text-m1-ink-3 [&::-webkit-details-marker]:hidden md:min-h-8">
          <ChevronRight
            className="h-3 w-3 shrink-0 transition-transform duration-120 ease-m1-out group-open:rotate-90"
            aria-hidden="true"
          />
          {showLocalDataNotice ? "Local data notice" : "Storage limit"}
        </summary>
        <div className="pb-1 pl-[1.125rem] text-m1-2xs leading-[1.125rem] text-m1-ink-3">
          {truncationNotices.map((notice) => (
            <p key={notice} className="mb-1.5">
              {notice}
            </p>
          ))}
          {showLocalDataNotice ? (
            <>
              {storageNotices.map((notice) => (
                <p key={notice} className="mb-1.5">
                  {notice}
                </p>
              ))}
              {storageNotices.length === 0 ? (
                <p className="mb-1.5">
                  {currentRecords.length > 0
                    ? history === null
                      ? "Your local threads are saved in this browser and are not encrypted at rest. Clear them from Settings → Data."
                      : admitted && history.syncStatus?.type === "Synced"
                        ? "Your threads are saved to your account and encrypted. Clear them from Settings → Data to remove them from every device."
                        : "Your threads are saved on this device and encrypted. They'll save to your account when you're online. Clear them from Settings → Data to remove them from this device."
                    : "Conversation storage is unavailable or blocked. Settings → Data can remove any stored copy."}
                </p>
              ) : null}
            </>
          ) : null}
        </div>
      </details>
    ) : null;

  // Settings → Data always offers the action, disabled only when this account
  // has nothing this browser can clear. Attestation does not gate a local data
  // operation, so a blocked router never hides the only way out of a copy that
  // is not encrypted at rest.
  const canClearAll =
    currentRecords.length > 0 ||
    quarantinePresent ||
    (history === null && storageNotices.length > 0);

  const clearAllAction = scopeReady ? (
    <ClearAllDataAction
      mode={history === null ? "local" : "synced"}
      disabled={!canClearAll}
      suspended={settingsModalOpen || trustOpen || overlay !== null}
      onClear={async () => {
        // Clearing unmounts every panel, so a live reply or queue must settle
        // first; background threads are still running even when the screen is
        // showing another conversation.
        if (anyBusy) {
          setActionNotice(BUSY_ACTION_NOTICE);
          return false;
        }
        return clearConversations();
      }}
    />
  ) : null;

  const showHeaderNewChat = (compact || sidebarCollapsed) && (hasMessages || !compact);

  /**
   * The header's Branches control is shown only when there is a map to open:
   * a version group in this transcript, a live chat branched from it, or a
   * live origin of its own (so a leaf branch can still reach its ancestry). A
   * deleted or archived origin has no ancestry row to show, so it does not
   * qualify; a linear chat with no origin keeps its header unchanged.
   */
  const activeHasVersion =
    activeConversation !== null && hasBranchPoint(activeConversation.messages);
  const activeHasBranch =
    activeId !== null &&
    currentRecords.some(
      (record) => record.forkedFromConversationId === activeId && record.archivedAt == null
    );
  const activeHasOrigin =
    activeConversation?.forkedFromConversationId != null &&
    currentRecords.some(
      (record) =>
        record.id === activeConversation.forkedFromConversationId && record.archivedAt == null
    );
  const branchesAvailable =
    activeConversation !== null && (activeHasVersion || activeHasBranch || activeHasOrigin);

  /**
   * The certificate strip is an app-level band: it spans the rail and the canvas
   * and the workspace starts below its bottom hairline. It is also the surface at
   * the window's top edge, so it carries the status-bar inset when it is there.
   */
  const showsCertificateNotice =
    certificateNoticeKey !== null && dismissedCertificateKey !== certificateNoticeKey;

  return (
    <ExternalLinkPrompt>
      <div
        data-m1-app
        data-testid="m1-chat-shell"
        style={APP_HEIGHT_STYLE}
        className="flex h-dvh min-h-dvh w-full flex-col overflow-hidden bg-m1-canvas text-m1-ink"
      >
        {/* First tab stop. Without it the sidebar's rows and kebabs sit between
          the top of the page and the surface. */}
        {planOpen ? (
          <a
            href="#m1-plan-title"
            data-testid="m1-skip-link"
            onClick={(event) => {
              event.preventDefault();
              if (typeof document !== "undefined") {
                document.getElementById("m1-plan-title")?.focus();
              }
            }}
            className="absolute left-4 top-4 z-50 inline-flex -translate-y-[200%] items-center whitespace-nowrap rounded-m1-sm border border-m1-line bg-m1-surface px-3 py-2 text-m1-sm font-medium text-m1-ink shadow-m1-pop transition-transform duration-120 ease-m1-out focus-visible:translate-y-0"
          >
            Skip to plan
          </a>
        ) : settingsEntry.open ? (
          <a
            href={`#m1-settings-${shownSettingsTab}`}
            data-testid="m1-skip-link"
            onClick={(event) => {
              // The hash names the tab, so a navigation here would leave the
              // current tab for a section anchor only one tab owns.
              event.preventDefault();
              if (typeof document !== "undefined") {
                document.getElementById(`m1-settings-${shownSettingsTab}`)?.focus();
              }
            }}
            className="absolute left-4 top-4 z-50 inline-flex -translate-y-[200%] items-center whitespace-nowrap rounded-m1-sm border border-m1-line bg-m1-surface px-3 py-2 text-m1-sm font-medium text-m1-ink shadow-m1-pop transition-transform duration-120 ease-m1-out focus-visible:translate-y-0"
          >
            Skip to settings
          </a>
        ) : (
          <a
            href={
              connectorsOpen
                ? "#m1-connectors-title"
                : hostsOpen
                  ? "#m1-hosts-title"
                  : openProject === null
                    ? "#m1-chat-main"
                    : "#m1-project-home"
            }
            data-testid="m1-skip-link"
            className="absolute left-4 top-4 z-50 inline-flex -translate-y-[200%] items-center whitespace-nowrap rounded-m1-sm border border-m1-line bg-m1-surface px-3 py-2 text-m1-sm font-medium text-m1-ink shadow-m1-pop transition-transform duration-120 ease-m1-out focus-visible:translate-y-0"
          >
            {connectorsOpen
              ? "Skip to connectors"
              : hostsOpen
                ? "Skip to devices"
                : openProject === null
                  ? "Skip to thread"
                  : "Skip to project"}
          </a>
        )}

        {showsCertificateNotice && certificateNotice !== undefined && certificateNotice !== null ? (
          <div className="shrink-0 pt-[var(--m1-safe-t)]">
            <DeviceCertificateNotice
              copy={certificateNotice.copy}
              busy={certificateNotice.busy === true}
              onDismiss={() => {
                setDismissedCertificateKey(certificateNoticeKey);
                if (typeof document !== "undefined") {
                  document.getElementById("m1-chat-main")?.focus();
                }
              }}
              onAction={(action) => {
                // Signing in again is a different session. Opening Settings
                // cannot change who is signed in; it only hides the notice.
                if (action === "sign-in") {
                  handleSettingsSignOut();
                  return;
                }
                certificateNotice.onAction(action);
              }}
            />
          </div>
        ) : null}

        <div className="flex min-h-0 min-w-0 flex-1 overflow-hidden">
          <M1Sidebar
            records={currentRecords}
            activeId={activeId}
            loading={history?.status === "loading"}
            historyStatus={history?.status ?? "ready"}
            compact={compact}
            open={drawerOpen}
            collapsed={sidebarCollapsed}
            busy={activeBusy}
            runningIds={runningIds}
            onToggleCollapsed={toggleSidebar}
            onOpenDrawer={openSidebar}
            onCloseDrawer={closeDrawer}
            onNewChat={handleNewChat}
            onNewChatInProject={handleNewChatInProject}
            onOpenProject={history === null ? undefined : handleOpenProject}
            connectors={
              connectorsAvailable
                ? { open: connectorsOpen, onOpen: handleOpenConnectors }
                : undefined
            }
            hosts={{ open: hostsOpen, onOpen: handleOpenHosts }}
            plan={planRow}
            onOpenPlan={
              billing === null
                ? undefined
                : (trigger) => (planOpen ? closePlan() : openPlan(trigger))
            }
            planLabel={accountPlanLabel}
            newChatActive={newChatActive}
            activeProjectId={
              openProjectId ?? (activeConversation === null ? (newChatProject?.id ?? null) : null)
            }
            onSelectConversation={handleSelectConversation}
            onDeleteConversation={handleDeleteConversation}
            repository={history?.repository}
            projects={history?.projects}
            remoteTargets={remoteTargets}
            onCreateProject={history?.createProject}
            onRenameProject={history?.renameProject}
            onDeleteProject={history === null ? undefined : deleteProjectEverywhere}
            accountEmail={auth.email}
            accountImage={auth.image}
            statusTone={statusTone}
            statusLabel={statusLabel}
            statusDetail={statusDetail}
            onOpenSettings={(tab) =>
              openSettings(tab === undefined ? null : settingsAnchorForTab(tab))
            }
            onOpenSecurity={openTrustDetails}
            onOpenHelp={handleOpenHelp}
            onSignOut={handleSignOut}
            historyMode={history !== null ? "synced" : "local"}
            onOpenCommandPalette={() => openOverlay("palette")}
            shortcutLabel={shortcutLabel}
            onStop={stop}
            accountTriggerRef={accountTriggerRef}
            noticeSlot={noticeSlot}
            settings={
              settingsEntry.open
                ? {
                    active: shownSettingsTab,
                    tabs: settingsTabs,
                    onSelect: selectSettingsTab,
                    onBack: () => closeSettings()
                  }
                : undefined
            }
          />

          <main
            ref={mainRef}
            id="m1-chat-main"
            tabIndex={-1}
            data-m1-edge-swipe={compact ? "" : undefined}
            className="relative flex min-h-0 min-w-0 flex-1 flex-col bg-m1-canvas focus:outline-none"
          >
            {usageDeniedNotice && !planOpen ? (
              <div
                role="alert"
                data-testid="m1-usage-denied-notice"
                className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-m1-line bg-m1-surface px-4 py-2 md:px-6"
              >
                <p className="text-m1-sm leading-5 text-m1-ink-2">
                  Usage is not allowed for this request. Check your plan to continue.
                </p>
                <M1Button
                  variant="secondary"
                  size="sm"
                  onClick={(event) => {
                    setUsageDeniedNotice(false);
                    openPlan(event.currentTarget);
                  }}
                >
                  See plans
                </M1Button>
              </div>
            ) : null}
            {usageNotice !== null && !planOpen ? (
              <div
                role="note"
                data-testid="m1-usage-notice"
                className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-m1-line bg-m1-surface px-4 py-2 md:px-6"
              >
                <p className="text-m1-sm leading-5 text-m1-ink-2">{usageNotice.message}</p>
                <M1Button
                  variant="secondary"
                  size="sm"
                  onClick={(event) => openPlan(event.currentTarget)}
                >
                  {usageNotice.actionLabel}
                </M1Button>
              </div>
            ) : null}
            {/* The top inset sits on the column rather than the header, and only
                when the strip is absent: a rendered strip is the band at the
                window's top edge and carries the inset itself. */}
            <div
              ref={chatColumnRef}
              data-testid="m1-chat-column"
              className={`flex min-h-0 min-w-0 flex-1 flex-col${
                showsCertificateNotice ? "" : " pt-[var(--m1-safe-t)]"
              }`}
            >
              <M1ChatHeader
                title={
                  openProject !== null ? "" : hasMessages ? (activeConversation?.title ?? "") : ""
                }
                transcript={transcriptForCopy}
                onOpenSidebar={openSidebar}
                onNewChat={handleNewChat}
                busy={activeBusy}
                compact={compact}
                showNewChat={showHeaderNewChat && openProject === null}
                sidebarTriggerRef={sidebarTriggerRef}
                filesAvailable={filesAvailable && activeRemoteTarget === null}
                location={
                  activeRemoteTarget === null && remoteRunHeader === null ? chatLocation : null
                }
                remote={activeRemoteTarget?.alias ?? null}
                onOpenRules={
                  activeRemoteTarget !== null && activeId !== null && remoteCommands !== null
                    ? () => setRulesOpen(true)
                    : undefined
                }
                rulesTriggerRef={rulesTriggerRef}
                onOpenLocation={openChatFilesAtRoot}
                onOpenFiles={() => setFilesOpen(true)}
                filesTriggerRef={filesTriggerRef}
                onOpenDeviceFile={
                  workspaceOpen?.pickDocument === undefined
                    ? undefined
                    : () => {
                        void openDeviceFile();
                      }
                }
                branchesAvailable={branchesAvailable}
                branchesOpen={branchesOpen}
                onOpenBranches={() => setBranchesOpen(true)}
                remoteRun={remoteRunHeader}
                writeText={writeText}
              />

              {readOnly ? <WorkspaceResetBanner onSignOutAndClear={onSignOutAndClear} /> : null}

              {readOnly ? null : deviceNotice}

              {referralNotice ? (
                <div
                  role="status"
                  data-testid="m1-referral-notice"
                  className="flex shrink-0 items-center justify-between gap-3 border-b border-m1-line bg-m1-surface px-4 py-2 text-m1-sm text-m1-ink-2"
                >
                  <p>{referralNotice}</p>
                  {referralRetry ? (
                    <M1Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      data-testid="m1-referral-retry"
                      onClick={retryPendingReferral}
                    >
                      Try again
                    </M1Button>
                  ) : null}
                </div>
              ) : null}

              {actionNotice ? (
                <p
                  role="status"
                  data-testid="m1-busy-notice"
                  className="shrink-0 border-b border-m1-line bg-m1-surface px-4 py-2 text-m1-sm text-m1-ink-2"
                >
                  {actionNotice}
                </p>
              ) : null}

              {deviceFileNotice ? (
                <p
                  role="status"
                  data-testid="m1-device-file-notice"
                  className="shrink-0 border-b border-m1-line bg-m1-surface px-4 py-2 text-m1-sm text-m1-ink-2"
                >
                  {deviceFileNotice}
                </p>
              ) : null}

              {linkedNotAdmitted ? (
                <div
                  role="status"
                  data-testid="m1-linked-not-admitted"
                  className="flex shrink-0 items-start gap-3 border-b border-m1-line bg-m1-surface-2 p-3 text-m1-sm"
                >
                  <RefreshCw className="h-4 w-4 shrink-0 text-m1-ink-3" aria-hidden="true" />
                  <div className="flex min-w-0 flex-col gap-1">
                    <p className="font-medium text-m1-ink">
                      {replaceRequiredAdmission
                        ? "This account moved to another device"
                        : "Getting your threads"}
                    </p>
                    {replaceRequiredAdmission ? (
                      <p className="text-m1-ink-2">
                        This device&apos;s account key is not the current one. Link this device
                        again from a device you still control. If the current Account Secret is
                        different, export and clear this device first.
                      </p>
                    ) : (
                      <p className="text-m1-ink-2">
                        This device is linked. Your chats can&apos;t download until it is approved.
                        Retry, or export and clear this device from Settings → Data.
                      </p>
                    )}
                    {onRelinkDevice === undefined && onRetrySync === undefined ? null : (
                      <div className="flex flex-wrap items-center gap-2 pt-1">
                        {replaceRequiredAdmission && onRelinkDevice !== undefined ? (
                          <M1Button type="button" size="sm" onClick={onRelinkDevice}>
                            Link this device again
                          </M1Button>
                        ) : null}
                        {!replaceRequiredAdmission && onRetrySync !== undefined ? (
                          <M1Button
                            type="button"
                            variant="secondary"
                            size="sm"
                            onClick={onRetrySync}
                          >
                            Retry
                          </M1Button>
                        ) : null}
                      </div>
                    )}
                  </div>
                </div>
              ) : null}

              {chatSlots.map((slot) => {
                const isForeground = slot.foreground;
                const liveEnvironment: ChatSlotEnvironment = {
                  controlRuntime: chatControl.runtime,
                  runTargetBlocker: activeRunTargetBlocker,
                  runTargetActive: activeRunTargetRemote,
                  draftTarget: draftPickerTarget,
                  workspaceRoot: activeWorkspaceRoot,
                  remoteTarget: activeRemoteTarget,
                  projectInstructions: activeProjectInstructions
                };
                if (isForeground && slot.conversationId === activeId) {
                  slotEnvironmentsRef.current.set(slot.key, liveEnvironment);
                }
                const slotConversation =
                  slot.conversationId === null
                    ? null
                    : (currentRecords.find((record) => record.id === slot.conversationId) ?? null);
                const slotEnvironment = isForeground
                  ? liveEnvironment
                  : (slotEnvironmentsRef.current.get(slot.key) ?? liveEnvironment);
                const controller = slotControllerFor(slot.key);
                return (
                  <ChatPanel
                    key={`${sessionUserId}-${trust.connection?.report.metadata.verifiedAt ?? "pending"}-${trust.connection?.host ?? "pending"}-${remoteEpoch}:${slot.key}`}
                    background={!isForeground}
                    connection={trust.connection}
                    agent={agent}
                    controlRuntime={slotEnvironment.controlRuntime}
                    executionDevice={headerExecutionDevice}
                    runTargetBlocker={slotEnvironment.runTargetBlocker}
                    runTargetActive={slotEnvironment.runTargetActive}
                    projectTargets={projectPickerTargets}
                    draftTarget={slotEnvironment.draftTarget}
                    memoryRepository={history?.memory ?? null}
                    memorySend={memorySend}
                    model={effectiveModel}
                    models={models}
                    modelsState={modelsState}
                    onSelectModel={changeModel}
                    onRequestModels={loadModels}
                    onOpenPlans={
                      billing === null ? undefined : (trigger) => openPlan(trigger ?? null)
                    }
                    proModelHint={chatProModelHint}
                    modelPolicy={modelPolicy}
                    modelNotice={chatModelNotice}
                    modelError={chatModelError}
                    voiceLocked={voiceLocked}
                    voiceLockedHint={voiceLockedHint}
                    onUsageDenied={handleUsageDenied}
                    streamChat={streamChat}
                    getToken={auth.tokenProvider}
                    cacheSecret={sessionCacheSecret}
                    onTrustLost={onTrustLost}
                    onUnauthenticated={() =>
                      auth.invalidateSession("Your session expired. Sign in again.")
                    }
                    onEntitlementRequired={() =>
                      auth.requireEntitlement("Your plan doesn't include AI replies.")
                    }
                    conversation={slotConversation}
                    workspaceRoot={slotEnvironment.workspaceRoot}
                    remoteTarget={slotEnvironment.remoteTarget}
                    localDeviceId={localDeviceId}
                    remoteSessions={remoteSessionsRef}
                    projectInstructions={slotEnvironment.projectInstructions}
                    messages={slotConversation?.messages ?? []}
                    drafts={drafts}
                    draftKey={draftKeyOf(slot.conversationId)}
                    onDraftChange={controller.onDraftChange}
                    draftNotice={isForeground ? draftNotice : null}
                    trustStatus={trust.status}
                    trustSurface={surface}
                    trustBlocked={digestBlocked}
                    trustOpen={isForeground ? trustOpen : false}
                    notice={isForeground && !readOnly ? notice : null}
                    liveSession={liveSession}
                    offline={readOnly ? false : offline}
                    readOnly={readOnly && isForeground}
                    voiceChat={voiceChat && isForeground}
                    voiceDevices={voiceDevices}
                    externalError={isForeground ? actionError : null}
                    timeoutMs={chatTimeoutMs}
                    digestGuard={digestGuard}
                    digestNotice={digestStorageUnavailable ? DIGEST_UNSTORED_NOTICE : null}
                    now={nowDate}
                    writeText={writeText}
                    processPhoto={processPhoto}
                    onAppendMessage={controller.onAppend}
                    onRemoveMessage={removeMessageFromConversation}
                    onToggleTrust={toggleTrustNote}
                    onRetryTrust={() => void verify()}
                    onAcceptTrust={acceptDigest}
                    onOpenTrustDetails={openTrustDetails}
                    onDigestBlocked={onDigestBlocked}
                    onVerified={refreshVerified}
                    onBusyChange={controller.onBusyChange}
                    onQueueChange={controller.onQueueChange}
                    onStopReady={
                      isForeground ? controller.onStopReady : controller.onStopReadyBackground
                    }
                    onTranscriptChange={
                      isForeground
                        ? controller.onTranscriptChange
                        : controller.onTranscriptChangeBackground
                    }
                    onDismissExternalError={
                      isForeground ? dismissActionError : IGNORE_EXTERNAL_ERROR
                    }
                    records={currentRecords}
                    missingOrigin={history === null ? "deleted" : "absent"}
                    branchesOpen={isForeground ? branchesOpen : false}
                    onBranchesOpenChange={
                      isForeground ? setBranchesOpen : IGNORE_BRANCHES_OPEN_CHANGE
                    }
                    onWriteBranch={writeBranch}
                    onNavigateBranch={selectConversation}
                    onOpenConversation={handleSelectConversation}
                    chatCapApplies={history === null}
                    newChatProject={isForeground ? newChatProject : null}
                    projectRoots={projectRoots}
                    projects={history?.projects ?? []}
                    canChooseFolder={folderPicker !== null && history !== null}
                    canCreateProject={history !== null}
                    pickerNotice={isForeground ? pickerNotice : null}
                    onSelectNewChatProject={selectNewChatProject}
                    onAssignConversationProject={assignConversationProject}
                    onChooseProjectFolder={() => {
                      void createProjectFromFolder();
                    }}
                    onPickProjectFolder={pickProjectFolder}
                    onReapproveProjectFolder={reapproveProjectFolder}
                    onCreateNewChatProject={createProjectFromPicker}
                    compact={compact}
                  />
                );
              })}
            </div>

            {/* The project slot fills `main`, not the padded column, so it
                reaches the screen edges and owns both bars itself. */}
            {openProject === null ? null : (
              <div
                data-testid="m1-project-page-slot"
                className="absolute inset-0 z-10 flex flex-col bg-m1-canvas pb-[var(--m1-safe-b)] pt-[var(--m1-safe-t)]"
              >
                <ProjectHome
                  key={openProject.id}
                  project={openProject}
                  conversations={projectConversations}
                  files={projectFiles.status === "ready" ? projectFiles.entries : null}
                  filesState={projectFiles.status}
                  filesTrail={projectTrail}
                  onOpenFolder={openProjectFolder}
                  onFilesBack={backProjectFolder}
                  onFilesCrumb={openProjectCrumb}
                  folder={
                    folderPicker === null
                      ? null
                      : {
                          root: projectRootOf(openProject.id),
                          appliesToNewChats: projectConversations.length > 0,
                          onChoose: () => {
                            void chooseProjectFolder(openProject.id);
                          },
                          onChange: () => {
                            void chooseProjectFolder(openProject.id);
                          },
                          onOpen: () => {
                            const root = projectRootOf(openProject.id);
                            if (root !== null) void openWorkspacePath(root);
                          }
                        }
                  }
                  notice={projectNotice}
                  showBack={compact || sidebarCollapsed}
                  onBack={closeProject}
                  onNewChat={() => handleNewChatInProject(openProject.id)}
                  onOpenConversation={handleSelectConversation}
                  onOpenFile={(file: ProjectFile) => {
                    void openWorkspacePath(file.path);
                  }}
                  onPreviewFile={previewProjectFile}
                  onRevealFile={(file: ProjectFile) => {
                    void revealWorkspacePath(file.path);
                  }}
                  onRename={async (name) => {
                    if (history === null) return;
                    await history.renameProject(openProject.id, name);
                  }}
                  onDelete={() => deleteProjectFromPage(openProject.id)}
                  onSaveInstructions={(text) => saveProjectInstructions(openProject.id, text)}
                />
              </div>
            )}

            {connectorsOpen ? (
              <div
                data-testid="m1-connectors-slot"
                className="absolute inset-0 z-10 flex flex-col bg-m1-canvas pb-[var(--m1-safe-b)] pt-[var(--m1-safe-t)]"
              >
                <ConnectorsPage showBack={compact || sidebarCollapsed} onBack={closeConnectors} />
              </div>
            ) : null}

            {hostsOpen ? (
              <div
                data-testid="m1-hosts-slot"
                className="absolute inset-0 z-10 flex flex-col bg-m1-canvas pb-[var(--m1-safe-b)] pt-[var(--m1-safe-t)]"
              >
                <HostsPage
                  showBack={compact || sidebarCollapsed}
                  onBack={closeHosts}
                  entries={chatControl.runtime?.entries ?? chatControl.entries}
                  localDeviceId={localDeviceId}
                  currentLabel={currentDeviceLabel()}
                  listRemoteHosts={listHostsRemote}
                  onRefresh={chatControl.refreshSshHosts}
                  onAddSshHost={
                    remoteCommands?.addHost === undefined
                      ? null
                      : (input) => remoteCommands.addHost!(input)
                  }
                  onSetupSshHost={
                    remoteCommands?.setupHost === undefined
                      ? null
                      : (alias) => remoteCommands.setupHost!(alias)
                  }
                  onAddRemoteSshHost={(deviceId, input) =>
                    chatControl.addRemoteSshHost(deviceId, input)
                  }
                  onSetupRemoteSshHost={(deviceId, alias) =>
                    chatControl.setupRemoteSshHost(deviceId, alias)
                  }
                />
              </div>
            ) : null}

            {planOpen ? (
              <div
                data-testid="m1-plan-slot"
                className="absolute inset-0 z-10 flex flex-col bg-m1-canvas pb-[var(--m1-safe-b)] pt-[var(--m1-safe-t)]"
              >
                <M1PlanPage
                  billing={billing}
                  storePlatform={storePlatform}
                  controller={billingOverview}
                  onBack={closePlan}
                  onOpenSettings={() => openSettings()}
                />
              </div>
            ) : null}

            {settingsEntry.open ? (
              <M1SettingsPage
                onBack={() => closeSettings()}
                onOpenHosts={canManageDevices ? () => handleOpenHosts(null) : undefined}
                email={auth.email}
                historyMode={history !== null ? "synced" : "local"}
                memoryRepository={history?.memory ?? null}
                theme={theme?.theme ?? null}
                onThemeChange={theme?.setTheme}
                deviceGrants={agent?.commands}
                trustDetails={
                  <TrustReport
                    trust={trust}
                    onRetry={() => void verify()}
                    onAcceptDigest={acceptDigest}
                  />
                }
                onOpenConnectors={
                  connectorsAvailable ? () => handleOpenConnectors(null) : undefined
                }
                devicesPanel={
                  canManageDevices ? (
                    <Sessions embedded showSessions={false} auth={authPort} />
                  ) : canManageSessions && sessionsPort !== undefined ? (
                    <DeviceSessionsPanel
                      embedded
                      showSessions={false}
                      sessions={sessionsPort}
                      userId={auth.userId}
                    />
                  ) : undefined
                }
                conversationCount={currentRecords.length}
                storageLabel={storageLabel}
                dataActions={clearAllAction}
                onOpenPlan={billing === null ? undefined : () => openPlan()}
                voiceLocked={voiceLocked}
                voiceLockedHint={voiceLockedHint}
                save={filePort?.save}
                tab={shownSettingsTab}
                compact={compact}
                onOpenSections={compact ? () => setDrawerOpen(true) : undefined}
                onModalOpenChange={setSettingsModalOpen}
              />
            ) : null}
          </main>
        </div>

        <ChatFilesSheet
          open={filesOpen}
          onOpenChange={handleFilesOpenChange}
          entries={chatFiles.conversationId === activeId ? chatFiles.entries : null}
          state={chatFiles.conversationId === activeId ? chatFiles.status : "idle"}
          preview={
            chatPreview === null
              ? null
              : {
                  name: chatPreview.entry.name,
                  path: chatPreview.entry.path,
                  size: chatPreview.entry.size,
                  file: chatPreview.file,
                  state: chatPreview.state,
                  notice: chatPreview.notice,
                  onBack: closeChatPreview,
                  onOpenExternally: openPreviewExternally
                }
          }
          notice={filesNotice}
          trail={chatTrail}
          onFilesBack={backChatFolder}
          onFilesCrumb={openChatCrumb}
          onPreview={previewChatFile}
          onOpen={openChatFolder}
          onReveal={revealChatFile}
          onRefresh={refreshChatFilesNow}
          width={filesPanelWidth}
          onWidthChange={changeFilesPanelWidth}
          returnFocusRef={filesTriggerRef}
        />

        <ChatFilesSheet
          open={projectPreview !== null}
          onOpenChange={(open) => {
            if (!open) setProjectPreview(null);
          }}
          entries={null}
          state="ready"
          preview={
            projectPreview === null
              ? null
              : {
                  name: projectPreview.entry.name,
                  path: projectPreview.entry.path,
                  size: projectPreview.entry.size,
                  file: projectPreview.file,
                  state: projectPreview.state,
                  notice: projectPreview.notice,
                  onBack: () => setProjectPreview(null),
                  onOpenExternally: openProjectPreviewExternally
                }
          }
          onOpen={() => {}}
          onReveal={() => {}}
          onRefresh={() => {}}
          width={filesPanelWidth}
          onWidthChange={changeFilesPanelWidth}
          testId="m1-project-file-preview"
        />

        {activeRemoteTarget === null || activeId === null || remoteCommands === null ? null : (
          <RemoteRulesSheet
            commands={remoteCommands}
            conversationId={activeId}
            open={rulesOpen}
            onClose={() => setRulesOpen(false)}
            returnFocusRef={rulesTriggerRef}
          />
        )}

        <M1CommandPalette
          open={overlay === "palette"}
          onOpenChange={(open) => setOverlay(open ? "palette" : null)}
          actions={commandActions}
          projects={paletteProjects}
          records={currentRecords}
          onSelectConversation={handleSelectConversation}
          onSelectProject={handleSelectProjectFromPalette}
          now={nowDate}
        />

        <M1HelpSheet
          open={overlay === "help"}
          onOpenChange={(open) => setOverlay(open ? "help" : null)}
          onOpenSecurity={openTrustDetails}
          save={filePort?.save}
          returnFocusRef={compact ? sidebarTriggerRef : accountTriggerRef}
        />
      </div>
    </ExternalLinkPrompt>
  );
}
