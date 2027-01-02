import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { createPortal } from "react-dom";
import { Command, Folder, MessageSquare, Search, type LucideIcon } from "lucide-react";
import { cn } from "@/utils/utils";
import { useBackDismiss } from "../backLayers";
import { useM1Presence } from "../motion/useM1Presence";
import { conversationActivityAt, type ConversationRecord } from "../conversationStore";

export type M1CommandAction = {
  id: string;
  label: string;
  /** Shortcut or secondary fact, visual only. */
  hint?: string;
  /** Extra lowercase match text. */
  keywords?: string;
  icon?: LucideIcon;
  onSelect: () => void;
};

/**
 * What the palette needs to know about a project: enough to find it, label it,
 * and say how much is filed inside it. The shell owns the record; the palette
 * never imports one, so a project row cannot grow a second source of truth.
 */
export interface ProjectSummary {
  readonly id: string;
  readonly name: string;
  readonly chatCount: number;
}

export interface M1CommandPaletteProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  actions: readonly M1CommandAction[];
  projects: readonly ProjectSummary[];
  records: readonly ConversationRecord[];
  onSelectConversation: (id: string) => void;
  onSelectProject: (id: string) => void;
  now?: Date;
  /**
   * Fixture seam: the search the palette opens with. The app never opens a
   * palette that is already searched — the reader's first keystroke is the
   * search — so this exists only so the searched frame can be captured and
   * reviewed, the same way `defaultOpen` seams do for the pickers.
   */
  initialQuery?: string;
}

type PaletteRow =
  | { kind: "command"; key: string; action: M1CommandAction }
  | { kind: "project"; key: string; project: ProjectSummary }
  | { kind: "chat"; key: string; record: ConversationRecord; snippet?: string };

type PaletteGroup = {
  kind: PaletteRow["kind"];
  label: string;
  entries: Array<{ row: PaletteRow; index: number }>;
};

const GROUP_LABELS: Record<PaletteRow["kind"], string> = {
  command: "Commands",
  project: "Projects",
  chat: "Threads"
};

const SCRIM = "hsl(24 10% 10% / 0.55)";

const SNIPPET_LENGTH = 60;
/** A finder, not an archive: every matching conversation, up to this many. */
const MAX_CHATS = 20;
/** Below the commands, the default view offers only recent conversations. */
const EMPTY_QUERY_CHATS = 5;
/** Where the palette remembers which commands are actually used. */
const COMMAND_USAGE_KEY = "cottage.m1.command-usage";
/** A cap, so a corrupted or hand-edited count cannot overflow the order. */
const MAX_COMMAND_USES = 999;

function messageSnippet(text: string, query: string): string {
  const flat = text.replace(/\s+/g, " ").trim();
  const index = flat.toLowerCase().indexOf(query);
  if (index < 0) return flat.slice(0, SNIPPET_LENGTH);

  let start = Math.max(0, index - Math.floor(SNIPPET_LENGTH / 3));
  const end = Math.min(flat.length, start + SNIPPET_LENGTH);
  start = Math.max(0, end - SNIPPET_LENGTH);

  return `${start > 0 ? "…" : ""}${flat.slice(start, end)}${end < flat.length ? "…" : ""}`;
}

function formatRelative(value: string | number, now: Date): string {
  const then = typeof value === "number" ? value : Date.parse(value);
  if (Number.isNaN(then)) return "";

  const minute = 60_000;
  const hour = 60 * minute;
  const day = 24 * hour;
  const diff = Math.max(0, now.getTime() - then);

  if (diff < minute) return "now";
  if (diff < hour) return `${Math.floor(diff / minute)}m`;
  if (diff < day) return `${Math.floor(diff / hour)}h`;
  if (diff < 7 * day) return `${Math.floor(diff / day)}d`;
  if (diff < 30 * day) return `${Math.floor(diff / (7 * day))}w`;
  if (diff < 365 * day) return `${Math.floor(diff / (30 * day))}mo`;
  return `${Math.floor(diff / (365 * day))}y`;
}

/**
 * The palette ranks by how a query leads, not only whether it appears: a name
 * that starts with the query beats one that merely contains it, and a command
 * always beats a conversation at the same tier. Keywords are secondary match
 * text, so they count as a contain, never as a lead.
 */
type Lead = 0 | 1;

const LEADS: Lead = 0;
const CONTAINS: Lead = 1;

function commandLead(action: M1CommandAction, query: string): Lead | null {
  if (query === "") return CONTAINS;

  const label = action.label.toLowerCase();
  const keywords = (action.keywords ?? "").toLowerCase();

  if (label.startsWith(query)) return LEADS;
  if (label.includes(query) || keywords.includes(query)) return CONTAINS;
  return null;
}

/**
 * Commands, most-used first. The usage ledger is written by the palette alone
 * and read back every time it opens, so a command used yesterday still leads
 * the group today; ties keep the order the shell passed in. A search re-sorts
 * by lead first, because relevance outranks habit while the reader types.
 */
function rankCommands(
  actions: readonly M1CommandAction[],
  query: string,
  usage: Readonly<Record<string, number>>
): M1CommandAction[] {
  const normalized = query.trim().toLowerCase();

  return actions
    .map((action, index) => ({
      action,
      index,
      lead: commandLead(action, normalized)
    }))
    .filter(
      (entry): entry is { action: M1CommandAction; index: number; lead: Lead } =>
        entry.lead !== null
    )
    .sort((a, b) => {
      if (a.lead !== b.lead) return a.lead - b.lead;

      const used = (usage[b.action.id] ?? 0) - (usage[a.action.id] ?? 0);
      if (used !== 0) return used;

      return a.index - b.index;
    })
    .map((entry) => entry.action);
}

/**
 * Projects rank the same way conversations do — a name that leads beats a name
 * that merely contains — and then by how recently the project was used. A
 * project record has no activity time of its own, so the newest live chat filed
 * into it is that time. Projects never appear for an empty query: the default
 * view stays a short list of recent chats.
 */
function rankProjects(
  projects: readonly ProjectSummary[],
  records: readonly ConversationRecord[],
  query: string
): ProjectSummary[] {
  const normalized = query.trim().toLowerCase();
  if (normalized === "") return [];

  const activity = new Map<string, number>();
  for (const record of records) {
    const projectId = record.projectId;
    if (projectId == null || record.archivedAt != null) continue;
    const at = conversationActivityAt(record);
    if (at > (activity.get(projectId) ?? 0)) activity.set(projectId, at);
  }

  return projects
    .map((project, index) => {
      const name = project.name.toLowerCase();
      const lead: Lead | null = name.startsWith(normalized)
        ? LEADS
        : name.includes(normalized)
          ? CONTAINS
          : null;
      return { project, index, lead };
    })
    .filter(
      (entry): entry is { project: ProjectSummary; index: number; lead: Lead } =>
        entry.lead !== null
    )
    .sort((a, b) => {
      if (a.lead !== b.lead) return a.lead - b.lead;

      const recent = (activity.get(b.project.id) ?? 0) - (activity.get(a.project.id) ?? 0);
      if (recent !== 0) return recent;

      return a.index - b.index;
    })
    .map((entry) => entry.project);
}

type RankedChat = { record: ConversationRecord; snippet?: string };

function rankChats(
  records: readonly ConversationRecord[],
  query: string,
  limit: number
): RankedChat[] {
  const normalized = query.trim().toLowerCase();
  const byActivity = [...records].sort(
    (a, b) => conversationActivityAt(b) - conversationActivityAt(a)
  );

  if (normalized === "") {
    return byActivity.slice(0, limit).map((record) => ({ record }));
  }

  const matches: Array<{ record: ConversationRecord; snippet?: string; lead: Lead }> = [];

  for (const record of byActivity) {
    const title = record.title.toLowerCase();
    const message = record.messages.find((candidate) =>
      candidate.text.toLowerCase().includes(normalized)
    );
    const titleMatch = title.includes(normalized);

    if (!titleMatch && message === undefined) continue;

    matches.push({
      record,
      snippet: message ? messageSnippet(message.text, normalized) : undefined,
      lead: title.startsWith(normalized) ? LEADS : CONTAINS
    });
  }

  return matches
    .sort((a, b) => a.lead - b.lead)
    .slice(0, limit)
    .map(({ record, snippet }) => ({ record, snippet }));
}

/** A malformed or hostile store reads as "no usage"; ranking still works. */
function readCommandUsage(): Readonly<Record<string, number>> {
  try {
    if (typeof window === "undefined") return {};
    const raw = window.localStorage.getItem(COMMAND_USAGE_KEY);
    if (raw === null) return {};

    const parsed: unknown = JSON.parse(raw);
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return {};

    const usage: Record<string, number> = {};
    for (const [id, count] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof count === "number" && Number.isFinite(count) && count > 0) {
        usage[id] = Math.min(MAX_COMMAND_USES, Math.round(count));
      }
    }
    return usage;
  } catch {
    return {};
  }
}

function recordCommandUse(id: string): void {
  try {
    if (typeof window === "undefined") return;
    const usage = { ...readCommandUsage() };
    usage[id] = Math.min(MAX_COMMAND_USES, (usage[id] ?? 0) + 1);
    window.localStorage.setItem(COMMAND_USAGE_KEY, JSON.stringify(usage));
  } catch {
    // A blocked localStorage must not break the palette or its command.
  }
}

function HighlightedText({ text, query }: { text: string; query: string }) {
  if (query === "") return <>{text}</>;

  const index = text.toLowerCase().indexOf(query);
  if (index < 0) return <>{text}</>;

  return (
    <>
      {text.slice(0, index)}
      <mark className="rounded-none bg-m1-signal-soft px-0.5 text-m1-ink">
        {text.slice(index, index + query.length)}
      </mark>
      {text.slice(index + query.length)}
    </>
  );
}

/**
 * The command palette is keyboard-first: it keeps focus in the input and uses
 * `aria-activedescendant` so arrows move the active option without moving
 * focus. Commands and conversations share one flat list, so an arrow crosses
 * the group boundary instead of stopping at it. It enters with the shared
 * 180ms fade/zoom and closing fades the whole overlay for 120ms, then unmounts
 * it. Radix cannot mount in `react-test-renderer`, so the same markup renders
 * inline when there is no `document`.
 *
 * The action catalogue is the shell's: this file decides where an action sits,
 * how it is found, and what the keyboard does, not which callbacks exist.
 */
export function M1CommandPalette({
  open,
  onOpenChange,
  actions,
  projects,
  records,
  onSelectConversation,
  onSelectProject,
  now = new Date(),
  initialQuery = ""
}: M1CommandPaletteProps) {
  const [query, setQuery] = useState(initialQuery);
  const [selectedIndex, setSelectedIndex] = useState(0);
  const [usage, setUsage] = useState<Readonly<Record<string, number>>>(readCommandUsage);
  // The palette exists only while it is open: a keyboard surface leaves in the
  // same render pass it is dismissed, so nothing covers the chat after it.
  const rootRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const optionRefs = useRef<Array<HTMLDivElement | null>>([]);
  // A list taller than its box ends mid-row with no sign that it continues.
  const [moreBelow, setMoreBelow] = useState(false);
  const restoreFocusRef = useRef<HTMLElement | null>(null);
  const listId = useId();
  const hintId = useId();
  const baseId = useId();
  const { mounted, exiting, reopened } = useM1Presence(open, 120);

  const normalizedQuery = query.trim().toLowerCase();

  const filteredCommands = useMemo(
    () => rankCommands(actions, normalizedQuery, usage),
    [actions, normalizedQuery, usage]
  );

  const filteredProjects = useMemo(
    () => rankProjects(projects, records, normalizedQuery),
    [normalizedQuery, projects, records]
  );

  const filteredChats = useMemo(
    () =>
      rankChats(records, normalizedQuery, normalizedQuery === "" ? EMPTY_QUERY_CHATS : MAX_CHATS),
    [normalizedQuery, records]
  );

  const rows = useMemo<PaletteRow[]>(
    () => [
      ...filteredCommands.map((action) => ({
        kind: "command" as const,
        key: `command-${action.id}`,
        action
      })),
      ...filteredProjects.map((project) => ({
        kind: "project" as const,
        key: `project-${project.id}`,
        project
      })),
      ...filteredChats.map(({ record, snippet }) => ({
        kind: "chat" as const,
        key: `chat-${record.id}`,
        record,
        snippet
      }))
    ],
    [filteredChats, filteredCommands, filteredProjects]
  );

  // Groups are cut from the flat list, so an option's rendered position and its
  // keyboard position cannot drift apart.
  const groups = useMemo<PaletteGroup[]>(() => {
    const built: PaletteGroup[] = [];

    rows.forEach((row, index) => {
      const current = built[built.length - 1];
      if (current !== undefined && current.kind === row.kind) {
        current.entries.push({ row, index });
        return;
      }

      built.push({
        kind: row.kind,
        label: GROUP_LABELS[row.kind],
        entries: [{ row, index }]
      });
    });

    return built;
  }, [rows]);

  useEffect(() => {
    if (!open) return;

    if (typeof document !== "undefined") {
      restoreFocusRef.current =
        document.activeElement instanceof HTMLElement ? document.activeElement : null;
    }

    // Usage is re-read on every open: a command run in an earlier visit has to
    // move before the first render of this one.
    setUsage(readCommandUsage());
    setQuery(initialQuery);
    setSelectedIndex(0);

    // Focus follows the request, not the animation: closing hands focus back to
    // the trigger at once, so a keyboard reader never waits on the fade.
    return () => {
      restoreFocusRef.current?.focus();
      restoreFocusRef.current = null;
    };
  }, [initialQuery, open]);

  // The scroll lock lives only while the palette is open: a scrollbar that
  // reappears under it would be a layout shift behind the scrim.
  useEffect(() => {
    if (!mounted || typeof document === "undefined") return;

    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";

    return () => {
      document.body.style.overflow = previousOverflow;
    };
  }, [mounted]);

  // An exiting palette is a ghost: it must not take focus, swallow a click, or
  // be announced. `inert` does all three. React 18 does not type the attribute,
  // so it is set on the node rather than in JSX.
  useEffect(() => {
    const root = rootRef.current;
    if (root === null) return;

    if (open) {
      root.removeAttribute("inert");
      return;
    }

    root.setAttribute("inert", "");
    // Closing restored focus to the trigger. When there was no trigger to
    // restore, focus is still on the input that is now unreachable, so drop it
    // to the page instead of leaving a ghost focused.
    const active = typeof document === "undefined" ? null : document.activeElement;
    if (
      typeof HTMLElement !== "undefined" &&
      active instanceof HTMLElement &&
      root.contains(active)
    ) {
      active.blur();
    }
  }, [open]);

  // The palette mounts only after presence catches up with `open`, so a first
  // open has no combobox when `open` changes. Move focus once it exists, after
  // the inert effect above has made a reopening palette reachable; otherwise
  // typing, the arrow keys, and Escape all go to the app behind it.
  useEffect(() => {
    if (!open || !mounted) return;
    inputRef.current?.focus();
  }, [mounted, open]);

  useEffect(() => {
    setSelectedIndex((current) => Math.min(current, Math.max(0, rows.length - 1)));
  }, [rows.length]);

  // Say when the list continues below the fold: the palette caps its height, so
  // a phone can end on a half-drawn row with no scrollbar on touch.
  useEffect(() => {
    if (!open) return;
    const list = listRef.current;
    if (list === null) return;

    const update = () => {
      setMoreBelow(list.scrollHeight - list.scrollTop - list.clientHeight > 4);
    };
    update();
    list.addEventListener("scroll", update, { passive: true });
    const observer = typeof ResizeObserver === "function" ? new ResizeObserver(update) : null;
    observer?.observe(list);
    return () => {
      list.removeEventListener("scroll", update);
      observer?.disconnect();
    };
  }, [open, rows.length]);

  // Keep the active option visible when arrows walk past the fold.
  useEffect(() => {
    optionRefs.current[selectedIndex]?.scrollIntoView?.({ block: "nearest" });
  }, [selectedIndex]);

  // Back closes the palette before it reaches the app.
  useBackDismiss(open, close);

  if (!mounted) return null;

  function close(): void {
    onOpenChange(false);
  }

  function selectRow(row: PaletteRow): void {
    close();
    if (row.kind === "command") {
      // The ledger is written before the callback runs: the shell's action may
      // unmount this palette, and the next open still has the new order.
      recordCommandUse(row.action.id);
      row.action.onSelect();
      return;
    }
    if (row.kind === "project") {
      onSelectProject(row.project.id);
      return;
    }
    onSelectConversation(row.record.id);
  }

  function moveSelection(delta: number): void {
    if (rows.length === 0) return;
    setSelectedIndex((current) => (current + delta + rows.length) % rows.length);
  }

  function handleKeyDown(event: KeyboardEvent<HTMLDivElement>): void {
    switch (event.key) {
      case "Escape":
        // Keep the chat's global stop-stream shortcut out of a keyboard-close.
        event.preventDefault();
        event.stopPropagation();
        close();
        return;
      case "Tab":
        // The combobox owns focus; options are not tab stops.
        event.preventDefault();
        inputRef.current?.focus();
        return;
      case "ArrowDown":
        event.preventDefault();
        moveSelection(1);
        return;
      case "ArrowUp":
        event.preventDefault();
        moveSelection(-1);
        return;
      case "Home":
        if (rows.length === 0) return;
        event.preventDefault();
        setSelectedIndex(0);
        return;
      case "End":
        if (rows.length === 0) return;
        event.preventDefault();
        setSelectedIndex(rows.length - 1);
        return;
      case "Enter": {
        const row = rows[selectedIndex];
        if (!row) return;
        event.preventDefault();
        event.stopPropagation();
        selectRow(row);
        return;
      }
      default:
        return;
    }
  }

  const activeRow = rows[selectedIndex];
  const activeId = activeRow ? `${baseId}-${activeRow.key}` : undefined;
  // The count belongs to a search, not to the resting view: no query means no
  // count, and a query that only matches commands is not a finder result. It is
  // a plain line, not a live region, so typing does not chatter.
  const countLabel = rows.length === 1 ? "1 result" : `${rows.length} results`;
  const showCount =
    normalizedQuery !== "" &&
    rows.length > 0 &&
    (filteredProjects.length > 0 || filteredChats.length > 0);

  function renderRow(row: PaletteRow, index: number) {
    const active = index === selectedIndex;
    const Icon =
      row.kind === "command"
        ? (row.action.icon ?? Command)
        : row.kind === "project"
          ? Folder
          : MessageSquare;

    return (
      <div
        key={row.key}
        ref={(node) => {
          optionRefs.current[index] = node;
        }}
        id={`${baseId}-${row.key}`}
        role="option"
        aria-selected={active}
        data-testid="m1-command-item"
        data-id={
          row.kind === "command"
            ? row.action.id
            : row.kind === "project"
              ? row.project.id
              : row.record.id
        }
        onMouseDown={(event) => event.preventDefault()}
        onMouseEnter={() => setSelectedIndex(index)}
        onClick={() => selectRow(row)}
        className={cn(
          "flex min-h-11 cursor-default items-center gap-2 rounded-m1-xs px-2 py-1 transition-colors duration-120 ease-m1-out md:min-h-9",
          active ? "bg-m1-surface-2 text-m1-ink" : "text-m1-ink-2"
        )}
      >
        <Icon
          className={cn("h-3.5 w-3.5 shrink-0", active ? "text-m1-ink" : "text-m1-ink-3")}
          aria-hidden="true"
          strokeWidth={1.5}
        />
        <span className="flex min-w-0 flex-1 flex-col gap-1">
          <span
            className={cn(
              "block truncate text-m1-sm leading-5",
              active ? "font-semibold" : "font-medium"
            )}
          >
            {row.kind === "command" ? (
              <HighlightedText text={row.action.label} query={normalizedQuery} />
            ) : row.kind === "project" ? (
              <HighlightedText text={row.project.name} query={normalizedQuery} />
            ) : (
              <HighlightedText text={row.record.title} query={normalizedQuery} />
            )}
          </span>
          {/* No `block` on the snippet: it would override the clamp's own
              display and let the line wrap again on a phone. */}
          {row.kind === "chat" && row.snippet ? (
            <span className="line-clamp-1 text-m1-2xs leading-4 text-m1-ink-3">
              <HighlightedText text={row.snippet} query={normalizedQuery} />
            </span>
          ) : null}
        </span>
        <span className="shrink-0 text-m1-2xs leading-4 tabular-nums text-m1-ink-3">
          {row.kind === "command"
            ? row.action.hint
            : row.kind === "project"
              ? `${row.project.chatCount} ${row.project.chatCount === 1 ? "thread" : "threads"}`
              : formatRelative(conversationActivityAt(row.record), now)}
        </span>
      </div>
    );
  }

  const state = open ? "open" : "closed";
  const emptyHeading = normalizedQuery
    ? `No matches for “${query.trim()}”.`
    : "Nothing to search yet.";
  const emptyHint = normalizedQuery
    ? "Search a word you remember from a thread, or a project name — titles, message text, and projects are all searched."
    : "Start a thread and it will appear here, below the commands.";

  const body = (
    <div
      ref={rootRef}
      data-m1-portal
      data-state={state}
      aria-hidden={exiting || undefined}
      className={cn(
        "fixed inset-0 z-50 flex justify-center px-4",
        open
          ? !reopened && "animate-in fade-in-0 duration-180 ease-m1-out motion-reduce:animate-none"
          : "animate-out fade-out-0 fill-mode-forwards duration-120 ease-m1-out motion-reduce:animate-none"
      )}
      onClick={(event) => {
        if (event.target === event.currentTarget) close();
      }}
      style={{ backgroundColor: SCRIM }}
    >
      <div
        data-m1-portal
        data-testid="m1-command-palette"
        data-state={state}
        aria-hidden={exiting || undefined}
        role="dialog"
        aria-modal="true"
        aria-label="Command menu"
        onKeyDown={handleKeyDown}
        className={cn(
          "m1-palette relative mt-[18vh] flex h-fit max-h-[min(70dvh,32rem)] w-full max-w-[35rem] flex-col overflow-hidden rounded-m1-md border border-m1-line bg-m1-surface text-m1-ink shadow-m1-dialog dark:shadow-none",
          open
            ? !reopened &&
                "animate-in fade-in-0 zoom-in-95 duration-180 ease-m1-out motion-reduce:animate-none"
            : "pointer-events-none animate-out fade-out-0 zoom-out-95 fill-mode-forwards duration-120 ease-m1-out motion-reduce:animate-none"
        )}
      >
        {/* The field's focus frame draws on the header, not the input: the input
            spans the surface edge, so an inset ring on it squared off the
            palette's rounded top corners and drew a second rule under the
            header's own. The frame reaches one pixel out so it covers the
            surface border and the header rule it meets. */}
        <div className="relative shrink-0 rounded-t-m1-md border-b border-m1-line focus-within:after:pointer-events-none focus-within:after:absolute focus-within:after:-inset-px focus-within:after:rounded-t-m1-md focus-within:after:border-2 focus-within:after:border-m1-signal-text focus-within:after:content-['']">
          <div className="relative h-12">
            <Search
              className="pointer-events-none absolute left-4 top-1/2 h-4 w-4 -translate-y-1/2 text-m1-ink-3"
              aria-hidden="true"
              strokeWidth={1.5}
            />
            <input
              ref={inputRef}
              role="combobox"
              // The list is a list of results, so it is only expanded when there
              // is something in it. A combobox that stays expanded over an empty
              // list tells a screen reader an option set is available when it is
              // not.
              aria-expanded={rows.length > 0 ? "true" : "false"}
              aria-haspopup="listbox"
              aria-controls={listId}
              aria-autocomplete="list"
              aria-activedescendant={activeId}
              aria-label="Search threads, projects, and commands"
              aria-describedby={hintId}
              placeholder="Search threads, projects, or commands…"
              autoComplete="off"
              spellCheck={false}
              value={query}
              onChange={(event) => {
                setQuery(event.target.value);
                setSelectedIndex(0);
              }}
              className={cn(
                // The input spans the palette's edge, so its own outline would
                // double the header frame that is drawn from that edge.
                // ui-focus: the header frame is the indicator; see its ::after.
                "m1-palette-input h-12 w-full bg-transparent pl-11 pr-4 text-m1-body font-normal leading-6 text-m1-ink placeholder:text-m1-ink-3 focus-visible:outline-none sm:pr-14"
              )}
            />
            <p id={hintId} className="sr-only">
              Type to filter commands, projects, and conversations. Arrow keys move through the
              list, Enter selects, and Escape closes.
            </p>
            <kbd
              aria-hidden="true"
              className="pointer-events-none absolute right-4 top-1/2 hidden -translate-y-1/2 rounded-m1-xs bg-m1-surface-2 px-1 py-1 font-sans text-m1-2xs font-medium leading-4 text-m1-ink-3 sm:block"
            >
              esc
            </kbd>
          </div>
          {showCount ? (
            // What the search found, once, close to the field that asked. The
            // 4px above and below centre the line between the field's focus
            // ring and the header's rule; a bottom-only pad read as a clipped
            // second row.
            <p
              data-testid="m1-command-count"
              aria-live="off"
              className="px-4 py-1 text-m1-2xs leading-4 tabular-nums text-m1-ink-3"
            >
              {countLabel}
            </p>
          ) : null}
        </div>

        <div
          ref={listRef}
          data-testid="m1-command-palette-list"
          className="m1-scroll min-h-0 flex-1 overflow-y-auto overscroll-contain p-2"
          style={
            moreBelow
              ? {
                  maskImage: "linear-gradient(to bottom, black calc(100% - 24px), transparent)",
                  WebkitMaskImage:
                    "linear-gradient(to bottom, black calc(100% - 24px), transparent)"
                }
              : undefined
          }
        >
          <div id={listId} role="listbox" aria-label="Commands, projects, and conversations">
            {groups.map((group) => {
              const labelId = `${baseId}-${group.kind}-label`;

              return (
                <div
                  key={group.kind}
                  role="group"
                  aria-labelledby={labelId}
                  className="flex flex-col"
                >
                  <p
                    id={labelId}
                    className="px-2 pb-1 pt-2 text-m1-2xs font-medium uppercase leading-4 text-m1-ink-3"
                  >
                    {group.label}
                  </p>
                  {group.entries.map(({ row, index }) => renderRow(row, index))}
                </div>
              );
            })}
          </div>

          {rows.length === 0 ? (
            // Deliberately not a live region: a screen reader should not read a
            // fresh sentence on every keystroke that matches nothing.
            <div
              data-testid="m1-command-empty"
              aria-live="off"
              className="flex flex-col gap-2 px-4 py-8 text-center"
            >
              <p className="text-m1-sm font-medium leading-5 text-m1-ink-2">{emptyHeading}</p>
              <p className="mx-auto max-w-[46ch] text-m1-2xs leading-4 text-m1-ink-3">
                {emptyHint}
              </p>
            </div>
          ) : null}
        </div>

        <div
          aria-hidden="true"
          className="hidden shrink-0 items-center justify-end gap-4 border-t border-m1-line px-4 py-2 text-m1-2xs leading-4 text-m1-ink-3 [@media(hover:hover)_and_(pointer:fine)]:flex"
        >
          <span className="flex items-center gap-4">
            <span>↑↓ move</span>
            <span>↵ open</span>
            <span>esc close</span>
          </span>
        </div>
      </div>
    </div>
  );

  if (typeof document === "undefined") return body;
  return createPortal(body, document.body);
}
