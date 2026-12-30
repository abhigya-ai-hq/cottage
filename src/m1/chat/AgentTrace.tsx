import { useId, useRef, useState } from "react";
import { Ban, Check, ChevronDown, CircleX, Wrench } from "lucide-react";
import { cn } from "@/utils/utils";

export type AgentTraceStepStatus = "running" | "completed" | "failed" | "denied";

export interface AgentTraceStep {
  readonly id: string;
  readonly name: string;
  readonly status: AgentTraceStepStatus;
  readonly input: unknown;
  readonly output: unknown;
  /** ISO UTC. No duration is shown: the store keeps no end time. */
  readonly startedAt: string;
}

export interface AgentTraceProps {
  readonly steps: readonly AgentTraceStep[];
  readonly className?: string;
  /**
   * Opens a row that did not finish when the list is expanded. Off by default:
   * a list of closed rows is the quiet state, and the row that failed is still
   * named and counted on the chip.
   */
  readonly verbose?: boolean;
}

export interface AgentPermissionCardProps {
  readonly toolName: string;
  readonly summary: string;
  /** Whole seconds left before the request expires; 0 disables every answer. */
  readonly secondsLeft: number;
  readonly busy?: boolean;
  /**
   * True only when the request is for a device tool, the one kind of answer a
   * local session can keep. A file write or a connector write passes false and
   * the card offers this request only.
   */
  readonly deviceTool: boolean;
  /**
   * True when this answer can be kept at all: a device tool, or a shell prefix
   * rule on a remote host. Defaults to `deviceTool`, so a local card keeps its
   * shape without the caller passing anything.
   */
  readonly rememberable?: boolean;
  /** The remote host that asked, so a remote card never reads as local. */
  readonly remoteAlias?: string;
  /**
   * Whether the countdown is its own live region. Surfaces with a surrounding
   * live region pass false so a countdown tick is not announced twice.
   */
  readonly countdownLive?: boolean;
  /** `remember` is the answer: false for this request, true for the kept rule. */
  readonly onApprove: (remember: boolean) => void;
  readonly onDeny: () => void;
}

/**
 * The tool calls behind one reply, as a reader's log rather than a card. The
 * trace has no surface of its own: it sits in the reading column above the
 * prose, and only an open detail panel takes a border and a plane.
 *
 * The agent has the capabilities; the calls are not the answer. Every run
 * therefore reads as one quiet line — `Used N actions` — and the rows appear only
 * when the reader asks for them. A run with anything failed or denied says so on
 * that line, `Used N actions, M failed`, so folding never hides that the reply is
 * missing something; the rows keep their status once opened.
 */

/** One line is enough to recognise a call; longer values end with an ellipsis. */
const HINT_LIMIT = 160;

/** Plain wording for each internal tool id, in every state a row can show. */
interface ToolCopy {
  readonly running: string;
  readonly completed: string;
  readonly failed: string;
  readonly denied: string;
}

const TOOL_COPY = new Map<string, ToolCopy>([
  [
    "bash",
    {
      running: "Running a command",
      completed: "Ran a command",
      failed: "Failed to run a command",
      denied: "Blocked a command"
    }
  ],
  [
    "read",
    {
      running: "Opening a file",
      completed: "Opened a file",
      failed: "Failed to open a file",
      denied: "Blocked opening a file"
    }
  ],
  [
    "write",
    {
      running: "Writing a file",
      completed: "Wrote a file",
      failed: "Failed to write a file",
      denied: "Blocked writing a file"
    }
  ],
  [
    "edit",
    {
      running: "Editing a file",
      completed: "Edited a file",
      failed: "Failed to edit a file",
      denied: "Blocked editing a file"
    }
  ],
  [
    "search",
    {
      running: "Searching",
      completed: "Searched",
      failed: "Failed to search",
      denied: "Blocked a search"
    }
  ],
  [
    "device_action",
    {
      running: "Running a device action",
      completed: "Ran a device action",
      failed: "Failed to run a device action",
      denied: "Blocked a device action"
    }
  ],
  [
    "web_search",
    {
      running: "Searching the web",
      completed: "Searched the web",
      failed: "Failed to search the web",
      denied: "Blocked a web search"
    }
  ],
  [
    "open_url",
    {
      running: "Opening a web page",
      completed: "Opened a web page",
      failed: "Failed to open a web page",
      denied: "Blocked opening a web page"
    }
  ]
]);

const FALLBACK_TOOL_COPY: ToolCopy = {
  running: "Running an action",
  completed: "Ran an action",
  failed: "Failed to run an action",
  denied: "Blocked an action"
};

/** The approval question for each internal tool id. */
const TOOL_PERMISSION = new Map<string, string>([
  ["bash", "Allow Cottage to run a command?"],
  ["read", "Allow Cottage to open a file?"],
  ["write", "Allow Cottage to write a file?"],
  ["edit", "Allow Cottage to edit a file?"],
  ["search", "Allow Cottage to search?"],
  ["device_action", "Allow Cottage to run a device action?"],
  ["web_search", "Allow Cottage to search the web?"],
  ["open_url", "Allow Cottage to open a web page?"]
]);

export function agentPermissionLabel(toolName: string): string {
  return TOOL_PERMISSION.get(toolName) ?? "Allow Cottage to run an action?";
}

/** The value that names a call best, per tool. Anything else falls back to the first string. */
const HINT_KEYS = new Map<string, readonly string[]>([
  ["bash", ["command"]],
  ["read", ["path", "file_path"]],
  ["write", ["path", "file_path"]],
  ["edit", ["path", "file_path"]],
  ["search", ["query"]],
  ["device_action", ["action"]],
  ["web_search", ["query"]],
  ["open_url", ["url", "purpose"]]
]);

/** Shared by every row and the summary: a 44px touch target that drops to 36px with a pointer. */
const ROW_CLASS =
  "group flex min-h-11 min-w-0 items-center gap-2 rounded-m1-sm text-left transition-colors duration-120 ease-m1-out md:min-h-9 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-m1-signal-text focus-visible:ring-offset-2 focus-visible:ring-offset-m1-canvas";

/**
 * 2px between rows: the row's own 36/44px pill is what reads as the stack, so
 * the gap is a hairline, not a step.
 */
const STACK_CLASS = "flex flex-col gap-0.5";

const ICON_SLOT = "flex h-4 w-4 shrink-0 items-center justify-center";

const LABEL_CLASS = "shrink-0 text-m1-sm font-medium";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function truncatedPreview(input: unknown): string | null {
  if (!isRecord(input) || input.truncated !== true || typeof input.preview !== "string") {
    return null;
  }
  return input.preview;
}

function oneLine(text: string): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > HINT_LIMIT ? `${flat.slice(0, HINT_LIMIT - 1)}…` : flat;
}

export function agentStepLabel(step: AgentTraceStep): string {
  return (TOOL_COPY.get(step.name) ?? FALLBACK_TOOL_COPY)[step.status];
}

export function agentStepHint(step: AgentTraceStep): string {
  const { input } = step;
  if (typeof input === "string") return oneLine(input);

  const preview = truncatedPreview(input);
  if (preview !== null) return oneLine(preview);
  if (!isRecord(input)) return "";

  for (const key of HINT_KEYS.get(step.name) ?? []) {
    const value = input[key];
    if (typeof value === "string" && value.trim() !== "") return oneLine(value);
  }
  for (const value of Object.values(input)) {
    if (typeof value === "string" && value.trim() !== "") return oneLine(value);
  }
  return "";
}

/**
 * The one fold rule: every run of at least one call folds to a single line.
 *
 * `Used N actions` is the whole answer when nothing went wrong. Failures and
 * denials are counted on the line — `Used N actions, M failed` — because a folded
 * run must still say that the reply is missing something the reader asked for.
 * A run that still has a call in flight reads `Using N actions`: the count is
 * true, but the run has not finished, and `Used` would claim it had. `null`
 * means there is nothing to fold.
 */
export function foldedTraceLabel(steps: readonly AgentTraceStep[]): string | null {
  if (steps.length === 0) return null;
  const failed = steps.filter(
    (step) => step.status === "failed" || step.status === "denied"
  ).length;
  const count = `${steps.length} ${steps.length === 1 ? "action" : "actions"}`;
  const settled = steps.every(
    (step) => step.status === "completed" || step.status === "failed" || step.status === "denied"
  );
  if (!settled) return `Using ${count}`;
  return failed === 0 ? `Used ${count}` : `Used ${count}, ${failed} failed`;
}

function detailText(value: unknown): string {
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value, null, 2) ?? String(value);
  } catch {
    return String(value);
  }
}

interface DetailSection {
  readonly label: string;
  readonly text: string;
  readonly truncated: boolean;
}

function detailSections(step: AgentTraceStep): DetailSection[] {
  const sections: DetailSection[] = [];
  const preview = truncatedPreview(step.input);
  if (preview !== null) {
    sections.push({ label: "Sent", text: preview, truncated: true });
  } else if (step.input !== null && step.input !== undefined) {
    sections.push({ label: "Sent", text: detailText(step.input), truncated: false });
  }
  if (step.output !== null && step.output !== undefined) {
    sections.push({ label: "Got back", text: detailText(step.output), truncated: false });
  }
  return sections;
}

function StatusIcon({ status }: { readonly status: AgentTraceStepStatus }) {
  // Only a status change plays the swap; mounting a stored trace from history
  // paints its icons in place.
  const previousStatusRef = useRef<AgentTraceStepStatus | null>(null);
  const changed = previousStatusRef.current !== null && previousStatusRef.current !== status;
  previousStatusRef.current = status;

  return (
    <span key={status} className={cn(ICON_SLOT, changed && "m1-swap")} aria-hidden="true">
      {status === "running" ? (
        <span className="m1-thinking-dot h-2 w-2 rounded-full bg-m1-signal" />
      ) : status === "completed" ? (
        <Check className="h-4 w-4 text-m1-ink-3" />
      ) : status === "failed" ? (
        <CircleX className="h-4 w-4 text-m1-danger" />
      ) : (
        // Denied is the reader's own decision, not a fault: it stays on the
        // quiet ink step, and the row's verb is what says what happened.
        <Ban className="h-4 w-4 text-m1-ink-3" />
      )}
    </span>
  );
}

function Chevron({ expanded }: { readonly expanded: boolean }) {
  return (
    <ChevronDown
      aria-hidden="true"
      className={cn(
        "h-4 w-4 shrink-0 text-m1-ink-3 transition-transform duration-180 ease-m1-out group-hover:text-m1-ink",
        expanded && "rotate-180"
      )}
    />
  );
}

function AgentTraceRow({
  step,
  verbose
}: {
  readonly step: AgentTraceStep;
  readonly verbose: boolean;
}) {
  const panelId = useId();
  const [toggled, setToggled] = useState<boolean | null>(null);
  const expanded = toggled ?? (verbose === true && step.status !== "completed");
  const hint = agentStepHint(step);
  const sections = detailSections(step);

  return (
    <li className={STACK_CLASS}>
      <button
        type="button"
        aria-expanded={expanded}
        aria-controls={panelId}
        onClick={() => setToggled(!expanded)}
        className={cn(ROW_CLASS, "w-full")}
      >
        <StatusIcon status={step.status} />
        <span
          className={cn(
            LABEL_CLASS,
            // Denied is the reader's own decision, not a fault: the row steps
            // down to tertiary ink and Ban is the only mark it needs.
            step.status === "denied" ? "text-m1-ink-3" : "text-m1-ink"
          )}
        >
          {agentStepLabel(step)}
        </span>
        <span className="min-w-0 flex-1 truncate text-m1-xs text-m1-ink-3">{hint}</span>
        <Chevron expanded={expanded} />
      </button>
      <div id={panelId} className={cn(!expanded && "hidden", expanded && "m1-enter")}>
        {sections.length > 0 ? (
          <div className="flex flex-col gap-3 rounded-m1-md border border-m1-line bg-m1-surface-2 p-3">
            {sections.map((section) => (
              <div key={section.label} className="flex min-w-0 flex-col gap-1">
                <p className="text-m1-2xs font-medium uppercase text-m1-ink-3">{section.label}</p>
                <pre
                  tabIndex={0}
                  className="m1-mono max-h-64 overflow-auto whitespace-pre-wrap break-words text-m1-xs text-m1-ink-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-m1-signal-text"
                >
                  {section.text}
                </pre>
                {section.truncated ? (
                  <p className="text-m1-2xs text-m1-ink-3">Preview cut short</p>
                ) : null}
              </div>
            ))}
          </div>
        ) : null}
      </div>
    </li>
  );
}

export function AgentTrace({ steps, className, verbose = false }: AgentTraceProps) {
  const listId = useId();
  const [listOpen, setListOpen] = useState(false);

  if (steps.length === 0) return null;

  // One line for every run; the rows are the reader's detail. The label is the
  // whole rule, so there is only one place it can go wrong.
  const summary = foldedTraceLabel(steps);
  const folded = summary !== null;

  return (
    <div className={cn(STACK_CLASS, className)}>
      {summary === null ? null : (
        <button
          type="button"
          aria-expanded={listOpen}
          aria-controls={listId}
          onClick={() => setListOpen(!listOpen)}
          className={cn(ROW_CLASS, "w-fit max-w-full")}
        >
          <span className={ICON_SLOT} aria-hidden="true">
            <Wrench className="h-4 w-4 text-m1-ink-3" />
          </span>
          {/* The same anatomy as a row, one ink step down: a finished run is
              context for the answer, never a second heading above it. The row
              hugs its label, so the chevron closes the line instead of
              floating at the far edge of a wide column. */}
          <span className="truncate text-m1-sm font-medium text-m1-ink-2">{summary}</span>
          <Chevron expanded={listOpen} />
        </button>
      )}
      <ol
        id={listId}
        className={cn(STACK_CLASS, folded && !listOpen && "hidden", listOpen && "m1-enter")}
      >
        {steps.map((step) => (
          <AgentTraceRow key={step.id} step={step} verbose={verbose} />
        ))}
      </ol>
    </div>
  );
}

function safeSeconds(secondsLeft: number): number {
  return Number.isFinite(secondsLeft) ? Math.max(0, Math.floor(secondsLeft)) : 0;
}

/**
 * One segment of the answer bar. The bar is a decision chooser, not a stack of
 * calls to action: every answer carries the same weight and the same 44px row,
 * and only the narrow answer is tinted, so the card never argues for the
 * persistent grant.
 *
 * The tint is the only fill. `Deny` and the device answer stay on the card
 * plane and darken on press, which is the only cue a touch screen can give
 * before the tap lands.
 */
const ANSWER_CLASS =
  "h-11 min-w-0 whitespace-nowrap px-1 text-m1-sm transition-[background-color,color] duration-120 ease-m1-out focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-m1-signal-text disabled:cursor-not-allowed disabled:bg-m1-disabled disabled:text-m1-disabled-ink";

/**
 * The transient question a tool call asks before it runs. It lives above the
 * composer for as long as the request is open and is never saved with the
 * conversation.
 *
 * The countdown sits with the question it belongs to, not in the answer row:
 * the row is the decision, and a timer parked beside the buttons reads as a
 * fourth option. The answers share one bar so the narrow answer is not a
 * floating primary under a ragged second row; a rememberable request adds the
 * third segment rather than a second line: a device grant, or one shell prefix
 * command on a remote host.
 *
 * Nothing is remembered by carrying state: the caller remounts the card for a
 * new request, so a grant is never applied by accident.
 */
export function AgentPermissionCard({
  toolName,
  summary,
  secondsLeft,
  busy = false,
  deviceTool,
  rememberable = deviceTool,
  remoteAlias,
  countdownLive = true,
  onApprove,
  onDeny
}: AgentPermissionCardProps) {
  const titleId = useId();
  const seconds = safeSeconds(secondsLeft);
  const expired = seconds === 0;
  const disabled = expired || busy;
  // The third answer names what it keeps: a shell command becomes one exact
  // user rule, a device tool becomes one device grant.
  const alwaysLabel = deviceTool
    ? "Always allow on this device"
    : "Always allow this command";

  return (
    <div
      role="group"
      aria-labelledby={titleId}
      className="flex flex-col gap-3 rounded-m1-md border border-m1-line bg-m1-surface p-3"
    >
      <div className="flex min-w-0 flex-col gap-1">
        <div className="flex items-start justify-between gap-3">
          <p id={titleId} className="min-w-0 text-m1-sm font-medium text-m1-ink">
            {agentPermissionLabel(toolName)}
          </p>
          <span
            {...(countdownLive ? { "aria-live": "polite" } : {})}
            className="m1-tabular shrink-0 text-m1-2xs tracking-normal text-m1-ink-3"
          >
            {expired ? "Expired" : `${seconds}s`}
          </span>
        </div>
        <p
          className={cn(
            "line-clamp-2 break-words text-m1-sm",
            disabled ? "text-m1-disabled-ink" : "text-m1-ink-2"
          )}
        >
          {summary}
        </p>
        {remoteAlias === undefined ? null : (
          <p className="text-m1-2xs text-m1-ink-3">From remote host · {remoteAlias}</p>
        )}
      </div>
      <div
        className={cn(
          "grid divide-x divide-m1-line overflow-hidden rounded-m1-sm border border-m1-line-strong",
          rememberable ? "grid-cols-3" : "grid-cols-2"
        )}
      >
        <button
          type="button"
          disabled={disabled}
          onClick={onDeny}
          className={cn(ANSWER_CLASS, "font-medium text-m1-ink enabled:hover:bg-m1-surface-2")}
        >
          Deny
        </button>
        <button
          type="button"
          aria-label="Allow just this once"
          disabled={disabled}
          onClick={() => onApprove(false)}
          className={cn(
            ANSWER_CLASS,
            "bg-m1-signal-soft font-semibold text-m1-signal-text enabled:hover:bg-m1-signal-soft"
          )}
        >
          Once
        </button>
        {rememberable ? (
          <button
            type="button"
            disabled={disabled}
            onClick={() => onApprove(true)}
            aria-label={alwaysLabel}
            className={cn(ANSWER_CLASS, "font-medium text-m1-ink enabled:hover:bg-m1-surface-2")}
          >
            Always
          </button>
        ) : null}
      </div>
    </div>
  );
}
