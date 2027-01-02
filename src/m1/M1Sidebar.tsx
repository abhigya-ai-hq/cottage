import {
  forwardRef,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type DragEvent,
  type FocusEvent,
  type KeyboardEvent,
  type ReactNode,
  type RefObject
} from "react";
import {
  Archive,
  ArchiveRestore,
  ArrowLeft,
  Brain,
  Cable,
  Check,
  ChevronLeft,
  ChevronRight,
  Database,
  Folder,
  FolderInput,
  FolderMinus,
  FolderOpen,
  GitBranch,
  MessageSquare,
  Server,
  MoreHorizontal,
  Palette,
  PanelLeft,
  Pencil,
  Pin,
  PinOff,
  Plus,
  ScrollText,
  Search,
  ShieldCheck,
  SlidersHorizontal,
  Sparkles,
  SquarePen,
  Trash2,
  X,
  type LucideIcon
} from "lucide-react";
import { cn } from "@/utils/utils";
import type { RemoteTargets } from "./remote/remoteTarget";
import { useBackDismiss } from "./backLayers";
import type { ConversationRecord, ProjectRecord } from "./conversationStore";
import {
  conversationRepositoryFor,
  type ConversationHistoryRepository,
  type ProjectRepository
} from "./evoluConversations";
import { PROJECT_NAME_MAX_LENGTH } from "./evoluSchema";
import { titleFromPrompt } from "./session";
import { SETTINGS_TABS, SETTINGS_TAB_LABELS, type SettingsTab } from "./settings/settingsTabs";
import {
  partitionConversationsByArchive,
  partitionConversationsByPin,
  partitionConversationsByProject,
  type ConversationProjectGroup
} from "./sidebar/dateGroups";
import { useM1Presence } from "./motion/useM1Presence";
import { M1AccountMenu } from "./shell/AccountMenu";
import { moveMenuFocus } from "./shell/menuFocus";
import { SIDEBAR_SURFACE_CLASS, SidebarRail } from "./sidebar/SidebarRail";
import { useCompactDrawerSwipe } from "./sidebar/useCompactDrawerSwipe";
import { M1IconButton } from "./ui/M1IconButton";
import { M1Wordmark } from "./ui/M1Wordmark";

export type M1SidebarSettings = {
  /** The tab the page is showing. */
  readonly active: SettingsTab;
  readonly onSelect: (tab: SettingsTab) => void;
  readonly onBack: () => void;
  /**
   * Tabs this surface offers. Omitted keeps every tab, including Permissions;
   * a realm without any permission surfaces passes the filtered list.
   */
  readonly tabs?: readonly SettingsTab[];
};

export type M1SidebarProps = {
  records: readonly ConversationRecord[];
  activeId: string | null;
  loading: boolean;
  /**
   * History readiness. The empty state is only true for `ready`; an error has
   * its own notice and an empty list is not evidence that nothing exists.
   */
  historyStatus?: "loading" | "ready" | "error";
  /** Viewport contract: drawer under `md`, static column at `md` and up. */
  compact: boolean;
  /** Mobile drawer state. Ignored on desktop. */
  open: boolean;
  /** Desktop collapse state; the column renders at 0px when true. */
  collapsed: boolean;
  /**
   * Story and test seed for the desktop rail width. The product leaves this
   * out; the rail then restores the reader's stored width.
   */
  initialWidth?: number;
  busy: boolean;
  /** Threads with a reply still arriving, including background threads. */
  readonly runningIds?: ReadonlySet<string>;
  onToggleCollapsed: () => void;
  /** Opens the compact drawer. The edge swipe hands off to this on commit. */
  onOpenDrawer: () => void;
  onCloseDrawer: () => void;
  onNewChat: () => void;
  /**
   * Starts a new conversation filed into the given project. When absent, a
   * project offers no new-chat action; the rail's global New chat still works.
   */
  onNewChatInProject?: (projectId: string) => void;
  /**
   * Opens the project's own page in the main column. The name is the control;
   * the chevron still expands the list. The trigger travels with the call so
   * closing the page can return focus to it. When absent, the name keeps the
   * disclosure's behaviour so a surface without a page stays usable.
   */
  onOpenProject?: (projectId: string, trigger: HTMLButtonElement | null) => void;
  /**
   * The Connectors destination. Omitted when the realm has no connector
   * runtime, which keeps the browser rail unchanged.
   */
  connectors?: {
    /** Whether the Connectors page is the surface on screen. */
    readonly open: boolean;
    /** Opens the page; the trigger travels so closing can return focus. */
    readonly onOpen: (trigger: HTMLButtonElement | null) => void;
  };
  /**
   * The Hosts destination: a top-level home for this device, linked devices
   * and their SSH aliases. Always offered; Chat supplies the handlers.
   */
  hosts?: {
    /** Whether the Hosts page is the surface on screen. */
    readonly open: boolean;
    /** Opens the page; the trigger travels so closing can return focus. */
    readonly onOpen: (trigger: HTMLButtonElement | null) => void;
  };
  /**
   * The Plan destination: a quiet footer row above the account menu. Omitted
   * when the build has no billing port.
   */
  plan?: {
    /** Whether the Plan page is the surface on screen. */
    readonly open: boolean;
    /** Opens the page; the trigger travels so closing can return focus. */
    readonly onOpen: (trigger: HTMLButtonElement | null) => void;
    readonly label: string;
    readonly actionLabel: string;
    /** Draws attention to the row when usage needs action. */
    readonly attention?: boolean;
  };
  /** Opens the Plan page from the account menu. */
  onOpenPlan?: (trigger: HTMLButtonElement | null) => void;
  /** Current plan name shown at the end of the account menu's Plan row. */
  planLabel?: string | null;
  /** Whether the blank New thread surface is the surface on screen. */
  newChatActive?: boolean;
  /** The project page currently on screen, if any. */
  activeProjectId?: string | null;
  onSelectConversation: (id: string) => void;
  onDeleteConversation: (id: string) => Promise<void> | void;
  /**
   * Optional write handlers. When absent, the row uses the Evolu repository
   * that produced it; records with no repository do not offer the action.
   */
  onRenameConversation?: (id: string, title: string) => Promise<void> | void;
  onSetConversationPinned?: (id: string, pinnedAt: string | null) => Promise<void> | void;
  onSetConversationArchived?: (id: string, archivedAt: string | null) => Promise<void> | void;
  /** Files a conversation into a project, or clears it with null. */
  onAssignConversationProject?: (id: string, projectId: string | null) => Promise<void> | void;
  /**
   * Live projects, newest first. When omitted, the rail reads them from the
   * repository that produced the records, so the feature works without the
   * shell republishing them; a story or test can pass fixtures instead.
   */
  projects?: readonly ProjectRecord[];
  /**
   * Saved remote target per project on this device. A project whose id maps to
   * an alias runs on that host; every other row runs on this device. Passed by
   * the shell because the rail does not read remote targets itself.
   */
  remoteTargets?: RemoteTargets;
  /**
   * The shell's Evolu-backed project repository. A record names the repository
   * that owns it, but an empty record list names nothing, so projects would
   * disappear exactly when the last conversation is deleted. When supplied,
   * this is the repository the rail subscribes to and writes through; the
   * explicit `projects` list still wins for rendering when both are present.
   */
  repository?: ProjectRepository;
  /**
   * Project writes. As with the conversation handlers, an absent handler falls
   * back to the repository. `onCreateProject` may return the new id so the rail
   * can open and focus it.
   */
  onCreateProject?: (name: string) => Promise<string | void> | string | void;
  onRenameProject?: (id: string, name: string) => Promise<void> | void;
  onDeleteProject?: (id: string) => Promise<void> | void;
  accountEmail: string | null;
  /** The provider's avatar URL, when the session carried one. */
  accountImage?: string | null;
  /** Trust + sync tone for the collapsed rail status mark and menu header. */
  statusTone: "ok" | "pending" | "error";
  /** Trust + sync state for the rail mark/menu and footer accessible description. */
  statusLabel: string;
  /** Full diagnostic for the accessible name and tooltip; defaults to the label. */
  statusDetail?: string;
  onOpenSettings: (tab?: SettingsTab) => void;
  /** Opens the trust dialog. Omitted in surfaces that cannot show it. */
  onOpenSecurity?: () => void;
  /** Opens the in-app help sheet. */
  onOpenHelp?: () => void;
  onSignOut?: () => void;
  /** Whether sign-out keeps the synced history or removes this device's copy. */
  historyMode?: "local" | "synced";
  /** Story and test seam: the account menu is open on the first paint. */
  initialAccountMenuOpen?: boolean;
  onOpenCommandPalette: () => void;
  /** "⌘K" on Apple platforms, "Ctrl K" elsewhere. */
  shortcutLabel: string;
  /** Stops the in-flight reply from the busy strip. */
  onStop: () => void;
  accountTriggerRef?: RefObject<HTMLButtonElement>;
  /**
   * Settings navigation. When present the rail lists settings tabs instead of
   * the chat history, and its footer returns to the chat.
   */
  settings?: M1SidebarSettings;
  /** Storage and truncation notices, shown only when something needs action. */
  noticeSlot?: ReactNode;
};

const railRowClass =
  "m1-press flex min-h-11 w-full min-w-0 items-center gap-2 rounded-m1-sm px-2 text-left text-m1-sm font-medium hover:bg-m1-rail-hover disabled:pointer-events-none disabled:text-m1-ink-3 disabled:[&_svg]:text-m1-ink-4 md:min-h-8";

/**
 * A section header's creation shortcut: hover and keyboard focus reveal it at
 * a fine pointer, while touch keeps it visible and large enough to tap.
 */
const sectionActionClass =
  "m1-press-icon absolute right-2 top-1/2 flex h-11 w-11 -translate-y-1/2 items-center justify-center rounded-m1-xs text-m1-ink-3 opacity-100 hover:bg-m1-rail-hover hover:text-m1-ink focus-visible:opacity-100 disabled:pointer-events-none disabled:text-m1-disabled-ink md:h-7 md:w-7 md:pointer-events-none md:opacity-0 md:group-hover/section:pointer-events-auto md:group-hover/section:opacity-100 md:group-focus-within/section:pointer-events-auto md:group-focus-within/section:opacity-100 [@media(hover:none)]:pointer-events-auto [@media(hover:none)]:opacity-100";

/** Section labels: one case, one tracking, one ink, at both widths. */
const sectionLabelClass = "text-m1-2xs font-semibold leading-4 tracking-normal text-m1-ink-3";

/**
 * The private drag type for a conversation row. A custom type keeps a row from
 * being dropped into any text field the way `text/plain` would, and lets a
 * project tell a conversation drag apart from a file or text drag. Browsers
 * lowercase custom types, so the constant is lowercase too.
 */
/**
 * The device a thread runs on. A local thread is the default, so it carries
 * no mark; only a remote target is named, with a Server glyph and the SSH
 * alias. The tag yields to the row actions on hover, so the row never reflows.
 */
function SidebarDeviceTag({
  alias,
  owner,
  active = false
}: {
  alias: string | null;
  owner: "row" | "project";
  active?: boolean;
}) {
  // A thread runs on this device by default, so it carries no mark. Only a
  // remote target is an exception worth naming: Server glyph plus alias.
  const label = alias === null ? "" : alias.trim();
  if (label === "") return null;
  const hoverHide =
    owner === "row"
      ? "md:group-hover/row:opacity-0 md:group-focus-within/row:opacity-0"
      : "md:group-hover/project:opacity-0 md:group-focus-within/project:opacity-0";
  return (
    <span
      role="img"
      data-testid="m1-sidebar-device-tag"
      data-device-kind="remote"
      title={`Runs on ${label}`}
      aria-label={`Runs on ${label}`}
      className={cn(
        "flex shrink-0 items-center gap-1 text-m1-2xs leading-[14px] font-semibold text-m1-signal-text transition-opacity duration-120 ease-m1-out",
        active && "text-m1-signal-text",
        hoverHide,
        "[@media(hover:none)]:md:opacity-100"
      )}
    >
      <Server className="h-[11px] w-[11px] shrink-0" aria-hidden="true" strokeWidth={1.75} />
      <span className="max-w-[5.5rem] truncate">{label}</span>
    </span>
  );
}

/**
 * The private drag type for a conversation row. A custom type keeps a row from
 * being dropped into any text field the way `text/plain` would, and lets a
 * project tell a conversation drag apart from a file or text drag. Browsers
 * lowercase custom types, so the constant is lowercase too.
 */
export const CONVERSATION_DRAG_TYPE = "application/x-cottage-conversation";

/** True when a drag carries a conversation row, as opposed to files or text. */
function carriesConversation(dataTransfer: DataTransfer | null): boolean {
  if (dataTransfer === null) return false;
  return Array.from(dataTransfer.types).includes(CONVERSATION_DRAG_TYPE);
}

/** One mark per settings tab, so the rail and the page agree on the sections. */
const SETTINGS_TAB_ICONS: Readonly<Record<SettingsTab, LucideIcon>> = {
  appearance: Palette,
  instructions: ScrollText,
  memory: Brain,
  data: Database,
  permissions: SlidersHorizontal,
  trust: ShieldCheck
};

/** The nearest scrolling ancestor of `element`, or null when there is none. */
function scrollPortFor(element: HTMLElement): HTMLElement | null {
  let node = element.parentElement;
  while (node !== null) {
    if (/(auto|scroll)/.test(getComputedStyle(node).overflowY)) return node;
    node = node.parentElement;
  }
  return null;
}

/** Height the project step can need, in px. It flips above the row when short. */
const PROJECT_STEP_MAX_HEIGHT = 240;

/**
 * The folded column. Collapsing leaves a rail instead of an empty gap: search
 * and the expand control stay on screen, and the history itself opens over the
 * chat when the pointer or the keyboard asks for it.
 */
const PEEK_CLOSE_MS = 220;
const RAIL_WIDTH_CLASS = "w-16";
const PEEK_PANEL_ID = "m1-sidebar-peek";

/**
 * Why a project write is refused while a reply streams. The field keeps the
 * typed name and says so rather than closing over it in silence.
 */
const PROJECT_NAME_BUSY = "A reply is still arriving. Stop it or wait before saving this name.";

/** The same refusal for a move requested from a conversation's menu. */
const PROJECT_MOVE_BUSY = "A reply is still arriving. Stop it or wait before moving this thread.";

/** The empty project list, shared so its identity never changes. */
const NO_PROJECTS: readonly ProjectRecord[] = [];

function noProjectSubscription(): () => void {
  return () => {};
}

function noProjects(): readonly ProjectRecord[] {
  return NO_PROJECTS;
}

/** The first repository among `records`, which also owns the project list. */
function repositoryForRecords(
  records: readonly ConversationRecord[]
): ConversationHistoryRepository | null {
  for (const record of records) {
    const repository = conversationRepositoryFor(record);
    if (repository !== null) return repository;
  }
  return null;
}

/**
 * The repository that owns projects. The shell supplies it directly because a
 * record names its owner and an empty record list names nothing; the records
 * remain the fallback for a caller that only has them.
 */
function resolveProjectRepository(
  repository: ProjectRepository | undefined,
  records: readonly ConversationRecord[]
): ProjectRepository | null {
  return repository ?? repositoryForRecords(records);
}

function ConversationRow({
  record,
  active,
  busy,
  remoteAlias = null,
  hideDeviceTag = false,
  compact,
  projects,
  origin,
  stopButtonRef,
  onSelect,
  onDelete,
  onOpenOrigin,
  onRename,
  onSetPinned,
  onSetArchived,
  onSetProject,
  onDraggingChange
}: {
  record: ConversationRecord;
  active: boolean;
  busy: boolean;
  /** SSH alias of the project this chat belongs to, or null on this device. */
  remoteAlias?: string | null;
  /** Nested project rows inherit the project's tag and do not repeat it. */
  hideDeviceTag?: boolean;
  /** Drawer layout: drag is pointer-only, so it is offered on desktop alone. */
  compact: boolean;
  /** Live projects the row can be moved into. */
  projects: readonly ProjectRecord[];
  /** The live, unarchived chat this one branched from, when there is one. */
  origin: ConversationRecord | null;
  stopButtonRef: RefObject<HTMLButtonElement>;
  onSelect: () => void;
  onDelete: () => Promise<void> | void;
  onOpenOrigin: (id: string) => void;
  onRename?: (id: string, title: string) => Promise<void> | void;
  onSetPinned?: (id: string, pinnedAt: string | null) => Promise<void> | void;
  onSetArchived?: (id: string, archivedAt: string | null) => Promise<void> | void;
  onSetProject?: (id: string, projectId: string | null) => Promise<void> | void;
  /** Reports the row in the air, so the rail can offer the way out of a project. */
  onDraggingChange?: (id: string | null) => void;
}) {
  const canRename = onRename != null;
  const canPin = onSetPinned != null;
  const canArchive = onSetArchived != null;
  const canOpenOrigin = origin !== null;
  const pinned = record.pinnedAt != null;
  const archived = record.archivedAt != null;
  // A projectId that names no live project is not a project: the row renders in
  // the flat conversation list, so it has nothing to leave.
  const project =
    record.projectId == null
      ? null
      : (projects.find((candidate) => candidate.id === record.projectId) ?? null);
  const canAssign = onSetProject != null && (projects.length > 0 || project !== null);
  // Drag files a conversation into a project, so it needs a writer, somewhere
  // to drop, and a pointer. The menu stays the keyboard and touch path.
  const canDrag = canAssign && projects.length > 0 && !busy && !compact;
  const [dragging, setDragging] = useState(false);

  const [menuOpen, setMenuOpen] = useState(false);
  const [menuSuppressed, setMenuSuppressed] = useState(false);
  const {
    mounted: menuMounted,
    exiting: menuExiting,
    reopened: menuReopened
  } = useM1Presence(menuOpen, 120);
  const menuRef = useRef<HTMLDivElement>(null);
  const [choosingProject, setChoosingProject] = useState(false);
  // The rail's scroll port clips absolutely positioned menus, so the taller
  // project step opens upward when the row is near the bottom of it.
  const [projectStepAbove, setProjectStepAbove] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState("");
  const [actionError, setActionError] = useState<string | null>(null);
  const [actionNotice, setActionNotice] = useState<string | null>(null);
  const busyHintId = useId();
  // Back backs out of the confirmation, then the row menu, then the drawer.
  useBackDismiss(confirming, cancelDelete);
  useBackDismiss(menuOpen, () => closeMenu(true));
  const rowRef = useRef<HTMLLIElement>(null);
  const kebabRef = useRef<HTMLButtonElement>(null);
  const confirmRef = useRef<HTMLDivElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const renameRef = useRef<HTMLInputElement>(null);
  const renameItemRef = useRef<HTMLButtonElement>(null);
  const originItemRef = useRef<HTMLButtonElement>(null);
  const pinItemRef = useRef<HTMLButtonElement>(null);
  const archiveItemRef = useRef<HTMLButtonElement>(null);
  const moveItemRef = useRef<HTMLButtonElement>(null);
  const firstProjectItemRef = useRef<HTMLButtonElement>(null);
  const deleteItemRef = useRef<HTMLButtonElement>(null);
  const restoreKebabRef = useRef(false);
  const finishingRenameRef = useRef(false);

  useEffect(() => {
    if (!menuOpen || typeof document === "undefined") return;
    const close = (event: MouseEvent) => {
      if (!rowRef.current?.contains(event.target as Node)) setMenuOpen(false);
    };
    document.addEventListener("mousedown", close);
    return () => document.removeEventListener("mousedown", close);
  }, [menuOpen]);

  // An exiting menu is a ghost: focus that is still inside it is dropped to
  // the page rather than left on a control the reader can no longer reach.
  useEffect(() => {
    if (!menuExiting || typeof document === "undefined") return;
    const active = document.activeElement;
    if (active instanceof HTMLElement && menuRef.current?.contains(active)) active.blur();
  }, [menuExiting]);

  // An open menu cannot outlive the start of a reply: every item in it is
  // refused. A reader who was already choosing a project gets the reason
  // instead of the menu closing over their action. The kebab is disabled now,
  // so hand focus to the one control that still works instead of dropping it to
  // BODY. A confirmation stays open with its destructive button disabled, so
  // its focus is never pulled away.
  useEffect(() => {
    if (!busy || !menuOpen) return;
    if (choosingProject) setActionNotice(PROJECT_MOVE_BUSY);
    setMenuOpen(false);
    setChoosingProject(false);
    stopButtonRef.current?.focus();
  }, [busy, choosingProject, menuOpen, stopButtonRef]);

  // The busy refusal explains a move that did not happen. It is only true while
  // the reply is in flight, so clear it when the reply ends instead of leaving
  // a stale claim on the row.
  useEffect(() => {
    if (!busy) setActionNotice(null);
  }, [busy]);

  // The menu opens on its first available action, so keyboard users do not
  // have to tab into it from the kebab. Opening the origin is navigation, so it
  // leads when there is one; the edit actions keep their existing order.
  useEffect(() => {
    if (!menuOpen || !menuMounted) return;
    if (choosingProject) {
      firstProjectItemRef.current?.focus();
      return;
    }
    const first = canOpenOrigin
      ? originItemRef
      : canRename
        ? renameItemRef
        : canPin
          ? pinItemRef
          : canArchive
            ? archiveItemRef
            : canAssign
              ? moveItemRef
              : deleteItemRef;
    first.current?.focus();
  }, [
    canArchive,
    canAssign,
    canOpenOrigin,
    canPin,
    canRename,
    choosingProject,
    menuMounted,
    menuOpen
  ]);

  // The confirm and rename states move focus themselves: Cancel is the safe
  // default for delete, the title field for rename, and finishing either
  // returns focus to the kebab that opened the menu.
  useEffect(() => {
    if (editing) {
      renameRef.current?.focus();
      renameRef.current?.select?.();
      return;
    }
    if (confirming) {
      cancelRef.current?.focus();
      return;
    }
    if (restoreKebabRef.current) {
      restoreKebabRef.current = false;
      kebabRef.current?.focus();
    }
  }, [confirming, editing]);

  function cancelDelete(): void {
    setConfirming(false);
    // The kebab cannot take focus while the reply is streaming.
    if (busy) {
      stopButtonRef.current?.focus();
      return;
    }
    restoreKebabRef.current = true;
  }

  function closeMenu(restoreFocus: boolean): void {
    setMenuOpen(false);
    setChoosingProject(false);
    if (restoreFocus) kebabRef.current?.focus();
  }

  function beginRename(): void {
    setDraft(record.title);
    setMenuSuppressed(true);
    setMenuOpen(false);
    setChoosingProject(false);
    finishingRenameRef.current = false;
    setEditing(true);
  }

  function finishRename(commit: boolean, restoreFocus: boolean): void {
    if (finishingRenameRef.current) return;
    finishingRenameRef.current = true;
    if (restoreFocus) restoreKebabRef.current = true;
    setEditing(false);
    if (!commit) return;

    const trimmed = draft.trim();
    // An empty title cancels without a write; there is nothing useful to store.
    if (trimmed === "") return;
    const next = titleFromPrompt(trimmed);
    if (next === record.title) return;
    void Promise.resolve(onRename?.(record.id, next)).catch(() => {
      // The stored title is still the old one, so the row stays truthful.
    });
  }

  function handleRenameKeyDown(event: KeyboardEvent<HTMLInputElement>): void {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      finishRename(false, true);
      return;
    }
    if (event.key === "Enter") {
      event.preventDefault();
      finishRename(true, true);
    }
  }

  function togglePin(): void {
    closeMenu(true);
    // The render clock can be hours old in an idle tab, so stamp the click.
    const pinnedAt = pinned ? null : new Date().toISOString();
    void Promise.resolve(onSetPinned?.(record.id, pinnedAt)).catch(() => {
      // A refused pin leaves the row in its current section.
    });
  }

  function toggleArchive(): void {
    closeMenu(true);
    setActionError(null);
    const archivedAt = archived ? null : new Date().toISOString();
    void Promise.resolve(onSetArchived?.(record.id, archivedAt)).catch(() => {
      // The write was refused, so the row is still in its current section. Say
      // so instead of leaving the menu as the only trace of the attempt.
      setActionError(
        archived
          ? "Couldn't unarchive. The thread is still archived."
          : "Couldn't archive. The thread is still in the list."
      );
    });
  }

  function assignProject(projectId: string | null): void {
    // Every item is disabled and the menu closes when a reply starts, so this
    // only catches a click in the same tick. Explain it instead of dropping it,
    // and hand focus to the one control that still works.
    if (busy) {
      closeMenu(false);
      setActionNotice(PROJECT_MOVE_BUSY);
      stopButtonRef.current?.focus();
      return;
    }
    closeMenu(true);
    setActionError(null);
    setActionNotice(null);
    if (projectId === (project?.id ?? null)) return;
    void Promise.resolve(onSetProject?.(record.id, projectId)).catch(() => {
      // The row is still where it was, so say that instead of moving it.
      setActionError(
        projectId === null
          ? "Couldn't remove it from the project. The thread has not moved."
          : "Couldn't move it. The thread is still where it was."
      );
    });
  }

  /**
   * Drag is the pointer shortcut for the same write the menu performs. The id
   * travels in a private type so only a project row will accept it; the row
   * dims while it is in the air and the drop target decides where it lands.
   */
  function handleDragStart(event: DragEvent<HTMLLIElement>): void {
    if (!canDrag) {
      event.preventDefault();
      return;
    }
    event.dataTransfer.effectAllowed = "move";
    event.dataTransfer.setData(CONVERSATION_DRAG_TYPE, record.id);
    setDragging(true);
    onDraggingChange?.(record.id);
  }

  function handleDragEnd(): void {
    setDragging(false);
    onDraggingChange?.(null);
  }

  function handleMenuKeyDown(event: KeyboardEvent<HTMLDivElement>): void {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      closeMenu(true);
      return;
    }
    moveMenuFocus(event);
  }

  if (editing) {
    return (
      <li ref={rowRef}>
        <input
          ref={renameRef}
          type="text"
          data-testid="m1-sidebar-rename-input"
          aria-label={`Rename ${record.title}`}
          value={draft}
          autoComplete="off"
          spellCheck={false}
          onChange={(event) => setDraft(event.target.value)}
          onBlur={() => finishRename(true, false)}
          onKeyDown={handleRenameKeyDown}
          className="h-11 w-full min-w-0 rounded-m1-xs border border-m1-line-strong bg-m1-surface px-2 text-m1-sm font-medium text-m1-ink outline-none focus-visible:ring-2 focus-visible:ring-m1-signal-text md:h-8"
        />
      </li>
    );
  }

  if (confirming) {
    return (
      <li ref={rowRef} className="py-0.5">
        <div
          ref={confirmRef}
          role="alertdialog"
          aria-label={`Delete ${record.title}`}
          aria-describedby={`m1-delete-${record.id}-description`}
          className="rounded-m1-md border border-m1-line bg-m1-surface p-2"
          onKeyDown={(event) => {
            if (event.key === "Escape") {
              event.stopPropagation();
              cancelDelete();
              return;
            }
            if (event.key !== "Tab") return;

            const container = confirmRef.current;
            if (container === null) return;
            const focusable = container.querySelectorAll<HTMLElement>("button:not([disabled])");
            if (focusable.length === 0) return;
            const first = focusable[0]!;
            const last = focusable[focusable.length - 1]!;
            const current = typeof document === "undefined" ? null : document.activeElement;
            const outside = current === null || !container.contains(current);
            if (event.shiftKey && (current === first || outside)) {
              event.preventDefault();
              last.focus();
            } else if (!event.shiftKey && (current === last || outside)) {
              event.preventDefault();
              first.focus();
            }
          }}
        >
          <div className="flex flex-col gap-1">
            <p
              id={`m1-delete-${record.id}-description`}
              className="text-m1-xs leading-5 text-m1-ink"
            >
              Delete this thread? An encrypted copy stays on our servers.
            </p>
            {busy ? (
              <p
                id={`m1-delete-${record.id}-busy`}
                role="status"
                className="text-m1-xs leading-5 text-m1-ink-3"
              >
                A reply is still arriving. Stop it or wait before deleting.
              </p>
            ) : null}
          </div>
          <div className="mt-2 flex items-center gap-1">
            <button
              type="button"
              data-testid="m1-delete-confirm"
              aria-label="Confirm delete thread"
              aria-describedby={
                busy ? `m1-delete-${record.id}-description m1-delete-${record.id}-busy` : undefined
              }
              disabled={busy}
              onClick={() => {
                if (busy) return;
                setConfirming(false);
                void onDelete();
              }}
              className="flex h-11 items-center justify-center rounded-m1-xs m1-press bg-m1-danger px-3 text-m1-sm font-semibold text-m1-on-danger hover:bg-m1-danger-hover disabled:pointer-events-none disabled:bg-m1-disabled disabled:text-m1-disabled-ink md:h-7"
            >
              Delete
            </button>
            <button
              ref={cancelRef}
              type="button"
              data-testid="m1-delete-confirm-cancel"
              onClick={cancelDelete}
              className="flex h-11 items-center justify-center rounded-m1-xs border border-m1-line-strong m1-press bg-m1-surface px-3 text-m1-sm font-medium text-m1-ink hover:bg-m1-surface-2 md:h-7"
            >
              Cancel
            </button>
          </div>
        </div>
      </li>
    );
  }

  return (
    <li
      ref={rowRef}
      draggable={canDrag}
      onDragStart={handleDragStart}
      onDragEnd={handleDragEnd}
      className={cn("group/row relative", dragging && "opacity-60")}
    >
      <button
        type="button"
        data-testid="m1-sidebar-row"
        data-active={active ? "true" : undefined}
        aria-current={active ? "true" : undefined}
        aria-label={`Open thread ${record.title}`}
        title={record.title}
        onClick={() => {
          setActionError(null);
          onSelect();
        }}
        className={cn(
          railRowClass,
          active
            ? "bg-m1-signal-soft text-m1-signal-text hover:bg-m1-signal-soft active:bg-m1-signal-soft"
            : "bg-transparent text-m1-ink-2 hover:bg-m1-rail-hover active:bg-m1-rail-hover"
        )}
      >
        {/* The phone keeps the kebab's 44px rail out of the title; only a
            fine-pointer desktop releases the cap because only there does the
            kebab wait for hover. */}
        <span className="flex min-w-0 flex-1 items-center gap-2 max-w-[calc(100%-2.5rem)] [@media(hover:hover)]:md:max-w-none">
          {record.forkedFromConversationId == null ? (
            <MessageSquare
              data-testid="m1-sidebar-chat-glyph"
              className={cn(
                "h-3.5 w-3.5 shrink-0",
                active ? "text-m1-signal-text" : "text-m1-ink-3"
              )}
              aria-hidden="true"
              strokeWidth={1.75}
            />
          ) : (
            <GitBranch
              data-testid="m1-sidebar-branch-glyph"
              className={cn(
                "h-3.5 w-3.5 shrink-0",
                active ? "text-m1-signal-text" : "text-m1-ink-3"
              )}
              aria-hidden="true"
              strokeWidth={1.75}
            />
          )}
          <span data-testid="m1-sidebar-row-title" className="min-w-0 flex-1 truncate">
            {record.title}
          </span>
          {hideDeviceTag ? null : (
            <SidebarDeviceTag alias={remoteAlias ?? null} owner="row" active={active} />
          )}
        </span>
      </button>
      {busy ? (
        <span
          data-testid="m1-sidebar-running-ring"
          aria-hidden="true"
          className="m1-sidebar-running-ring"
        />
      ) : null}
      <button
        ref={kebabRef}
        type="button"
        data-testid="m1-sidebar-row-kebab"
        data-conversation-id={record.id}
        aria-label={`Thread actions for ${record.title}`}
        aria-haspopup="menu"
        aria-expanded={menuOpen}
        aria-describedby={busy ? busyHintId : undefined}
        disabled={busy}
        onClick={() => {
          if (busy) return;
          setActionError(null);
          setActionNotice(null);
          setMenuSuppressed(false);
          setMenuOpen((current) => !current);
        }}
        className={cn(
          "m1-press-icon group/kebab absolute right-0 top-1/2 flex h-11 w-11 -translate-y-1/2 items-center justify-center text-m1-ink-3 hover:text-m1-ink focus-visible:opacity-100 disabled:pointer-events-none disabled:text-m1-disabled-ink md:pointer-events-none md:opacity-0 md:group-focus-within/row:opacity-100 md:group-hover/row:opacity-100 md:aria-expanded:opacity-100 [@media(hover:none)]:enabled:pointer-events-auto [@media(hover:none)]:opacity-100",
          !busy &&
            "md:group-focus-within/row:pointer-events-auto md:group-hover/row:pointer-events-auto md:aria-expanded:pointer-events-auto",
          menuOpen && "md:pointer-events-auto md:opacity-100"
        )}
      >
        {busy ? (
          <span id={busyHintId} className="sr-only">
            A reply is still arriving. Stop it or wait before changing or deleting this
            conversation.
          </span>
        ) : null}
        <span
          className={cn(
            "flex h-6 w-6 items-center justify-center rounded-m1-xs transition-colors duration-120 ease-m1-out",
            !busy && "group-hover/kebab:bg-m1-surface-2 group-focus-visible/kebab:bg-m1-surface-2"
          )}
        >
          <MoreHorizontal className="h-3.5 w-3.5" aria-hidden="true" strokeWidth={1.75} />
        </span>
      </button>
      {menuMounted && !menuSuppressed ? (
        <div
          ref={menuRef}
          role="menu"
          data-state={menuOpen ? "open" : "closed"}
          aria-hidden={menuExiting || undefined}
          {...(menuExiting ? { inert: "" } : {})}
          aria-label={
            choosingProject
              ? `Move ${record.title} to a project`
              : `Thread actions for ${record.title}`
          }
          onKeyDown={handleMenuKeyDown}
          className={cn(
            // The menu scrolls inside its own padding, so a long project list
            // cannot run under the footer and a focused item's outline is
            // never clipped.
            "m1-popover absolute right-0 z-20 max-h-[min(24rem,70vh)] w-40 overflow-y-auto rounded-m1-lg border border-m1-line bg-m1-surface p-1",
            choosingProject && projectStepAbove
              ? "bottom-[calc(100%+0.125rem)] origin-bottom-right"
              : "top-[calc(100%+0.125rem)] origin-top-right",
            menuOpen
              ? !menuReopened &&
                  "animate-in fade-in-0 zoom-in-95 duration-180 ease-m1-out motion-reduce:animate-none"
              : "pointer-events-none animate-out fade-out-0 zoom-out-95 fill-mode-forwards duration-120 ease-m1-out motion-reduce:animate-none"
          )}
        >
          {choosingProject ? (
            <>
              <button
                type="button"
                role="menuitem"
                aria-label={`Back to thread actions for ${record.title}`}
                onClick={() => setChoosingProject(false)}
                className="flex min-h-11 w-full items-center gap-2 rounded-m1-xs px-2 text-left text-m1-sm font-medium text-m1-ink-2 m1-press hover:bg-m1-surface-2 hover:text-m1-ink md:min-h-8"
              >
                <ChevronLeft className="h-3.5 w-3.5" aria-hidden="true" strokeWidth={1.75} />
                <span>Back</span>
              </button>
              <div
                role="group"
                aria-label="Projects"
                className="flex flex-col gap-0.5 border-t border-m1-line pt-1"
              >
                <button
                  ref={project === null ? firstProjectItemRef : undefined}
                  type="button"
                  role="menuitemradio"
                  aria-checked={project === null}
                  disabled={busy}
                  onClick={() => assignProject(null)}
                  className="flex min-h-11 w-full items-center justify-between gap-2 rounded-m1-xs px-2 text-left text-m1-sm m1-press font-medium text-m1-ink-2 hover:bg-m1-surface-2 hover:text-m1-ink disabled:pointer-events-none disabled:text-m1-disabled-ink md:min-h-8"
                >
                  <span className="min-w-0 flex-1 truncate">No project</span>
                  {project === null ? (
                    <Check className="h-3.5 w-3.5 shrink-0" aria-hidden="true" strokeWidth={2} />
                  ) : null}
                </button>
                {projects.map((option) => (
                  <button
                    key={option.id}
                    ref={project?.id === option.id ? firstProjectItemRef : undefined}
                    type="button"
                    role="menuitemradio"
                    aria-checked={project?.id === option.id}
                    disabled={busy}
                    onClick={() => assignProject(option.id)}
                    className="flex min-h-11 w-full items-center justify-between gap-2 rounded-m1-xs px-2 text-left text-m1-sm m1-press font-medium text-m1-ink-2 hover:bg-m1-surface-2 hover:text-m1-ink disabled:pointer-events-none disabled:text-m1-disabled-ink md:min-h-8"
                  >
                    <span className="min-w-0 flex-1 truncate">{option.name}</span>
                    {project?.id === option.id ? (
                      <Check className="h-3.5 w-3.5 shrink-0" aria-hidden="true" strokeWidth={2} />
                    ) : null}
                  </button>
                ))}
              </div>
            </>
          ) : (
            <>
              {canOpenOrigin ? (
                <button
                  ref={originItemRef}
                  type="button"
                  role="menuitem"
                  aria-label="Open the thread this was copied from"
                  disabled={busy}
                  onClick={() => {
                    if (busy || origin === null) return;
                    // Return focus to the kebab before the row's active state
                    // changes, so the menu never closes onto the body.
                    closeMenu(true);
                    onOpenOrigin(origin.id);
                  }}
                  className="flex min-h-11 w-full items-center gap-2 rounded-m1-xs px-2 text-left text-m1-sm m1-press font-medium text-m1-ink-2 hover:bg-m1-surface-2 hover:text-m1-ink disabled:pointer-events-none disabled:text-m1-disabled-ink md:min-h-8"
                >
                  <GitBranch className="h-3.5 w-3.5" aria-hidden="true" strokeWidth={1.75} />
                  <span className="min-w-0 truncate">Open the thread this was copied from</span>
                </button>
              ) : null}
              {canRename ? (
                <button
                  ref={renameItemRef}
                  type="button"
                  role="menuitem"
                  aria-label={`Rename ${record.title}`}
                  disabled={busy}
                  onClick={beginRename}
                  className="flex min-h-11 w-full items-center gap-2 rounded-m1-xs px-2 text-left text-m1-sm m1-press font-medium text-m1-ink-2 hover:bg-m1-surface-2 hover:text-m1-ink disabled:pointer-events-none disabled:text-m1-disabled-ink md:min-h-8"
                >
                  <Pencil className="h-3.5 w-3.5" aria-hidden="true" strokeWidth={1.75} />
                  <span>Rename</span>
                </button>
              ) : null}
              {canPin ? (
                <button
                  ref={!canOpenOrigin && !canRename ? pinItemRef : undefined}
                  type="button"
                  role="menuitem"
                  aria-label={`${pinned ? "Unpin" : "Pin"} ${record.title}`}
                  disabled={busy}
                  onClick={togglePin}
                  className="flex min-h-11 w-full items-center gap-2 rounded-m1-xs px-2 text-left text-m1-sm m1-press font-medium text-m1-ink-2 hover:bg-m1-surface-2 hover:text-m1-ink disabled:pointer-events-none disabled:text-m1-disabled-ink md:min-h-8"
                >
                  {pinned ? (
                    <PinOff className="h-3.5 w-3.5" aria-hidden="true" strokeWidth={1.75} />
                  ) : (
                    <Pin className="h-3.5 w-3.5" aria-hidden="true" strokeWidth={1.75} />
                  )}
                  <span>{pinned ? "Unpin" : "Pin"}</span>
                </button>
              ) : null}
              {canArchive ? (
                <button
                  ref={!canOpenOrigin && !canRename && !canPin ? archiveItemRef : undefined}
                  type="button"
                  role="menuitem"
                  aria-label={`${archived ? "Unarchive" : "Archive"} ${record.title}`}
                  disabled={busy}
                  onClick={toggleArchive}
                  className="flex min-h-11 w-full items-center gap-2 rounded-m1-xs px-2 text-left text-m1-sm m1-press font-medium text-m1-ink-2 hover:bg-m1-surface-2 hover:text-m1-ink disabled:pointer-events-none disabled:text-m1-disabled-ink md:min-h-8"
                >
                  {archived ? (
                    <ArchiveRestore className="h-3.5 w-3.5" aria-hidden="true" strokeWidth={1.75} />
                  ) : (
                    <Archive className="h-3.5 w-3.5" aria-hidden="true" strokeWidth={1.75} />
                  )}
                  <span>{archived ? "Unarchive" : "Archive"}</span>
                </button>
              ) : null}
              {canAssign ? (
                <button
                  ref={
                    !canOpenOrigin && !canRename && !canPin && !canArchive ? moveItemRef : undefined
                  }
                  type="button"
                  role="menuitem"
                  aria-label={`Move ${record.title} to a project`}
                  aria-haspopup="menu"
                  disabled={busy}
                  onClick={() => {
                    const row = rowRef.current;
                    if (typeof window !== "undefined" && row !== null) {
                      const port = scrollPortFor(row) ?? document.documentElement;
                      const room =
                        port.getBoundingClientRect().bottom - row.getBoundingClientRect().bottom;
                      setProjectStepAbove(room < PROJECT_STEP_MAX_HEIGHT);
                    }
                    setChoosingProject(true);
                  }}
                  className="flex min-h-11 w-full items-center gap-2 rounded-m1-xs px-2 text-left text-m1-sm m1-press font-medium text-m1-ink-2 hover:bg-m1-surface-2 hover:text-m1-ink disabled:pointer-events-none disabled:text-m1-disabled-ink md:min-h-8"
                >
                  <FolderInput className="h-3.5 w-3.5" aria-hidden="true" strokeWidth={1.75} />
                  <span className="min-w-0 truncate">Move to project</span>
                </button>
              ) : null}
              <button
                ref={
                  !canOpenOrigin && !canRename && !canPin && !canArchive && !canAssign
                    ? deleteItemRef
                    : undefined
                }
                type="button"
                role="menuitem"
                aria-label={`Delete ${record.title}`}
                disabled={busy}
                onClick={() => {
                  if (busy) return;
                  setMenuSuppressed(true);
                  setMenuOpen(false);
                  setChoosingProject(false);
                  setConfirming(true);
                }}
                className="flex min-h-11 w-full items-center gap-2 rounded-m1-xs px-2 text-left text-m1-sm m1-press font-medium text-m1-danger hover:bg-m1-danger-soft disabled:pointer-events-none disabled:text-m1-disabled-ink md:min-h-8"
              >
                <Trash2 className="h-3.5 w-3.5" aria-hidden="true" strokeWidth={1.75} />
                <span>Delete</span>
              </button>
            </>
          )}
        </div>
      ) : null}
      {actionError !== null ? (
        <p
          role="status"
          data-testid="m1-sidebar-row-error"
          className="px-2 pb-1 text-m1-xs leading-5 text-m1-danger"
        >
          {actionError}
        </p>
      ) : null}
      {actionNotice !== null ? (
        <p
          role="status"
          data-testid="m1-sidebar-row-notice"
          className="px-2 pb-1 text-m1-xs leading-5 text-m1-ink-2"
        >
          {actionNotice}
        </p>
      ) : null}
    </li>
  );
}

/**
 * One control for search and the command palette, the way ChatGPT's rail does
 * it: the magnifier is the resting face and the shortcut replaces it on hover
 * or keyboard focus. The keycap stays in the layout while hidden, so the
 * control keeps one width and the actions beside it never move. At a fine
 * pointer the 44px touch overlay would cover the 2px gap and steal clicks from
 * the collapse control; the 35px button is the target there.
 */
const SidebarSearchButton = forwardRef<
  HTMLButtonElement,
  { shortcutLabel?: string; onClick: () => void; className?: string }
>(function SidebarSearchButton({ shortcutLabel, onClick, className }, ref) {
  const buttonLabel = "Search threads and commands";

  return (
    <button
      ref={ref}
      type="button"
      data-testid="m1-sidebar-search"
      aria-label={buttonLabel}
      aria-haspopup="dialog"
      aria-keyshortcuts={shortcutLabel ? "Meta+K Control+K" : undefined}
      title={shortcutLabel ? `${buttonLabel} (${shortcutLabel})` : buttonLabel}
      onClick={onClick}
      className={cn(
        "m1-press flex h-11 w-full min-w-0 items-center gap-2 rounded-m1-sm bg-m1-surface-2 px-2 text-left text-m1-sm font-medium text-m1-ink-3 hover:bg-m1-rail-hover hover:text-m1-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-m1-signal-text md:h-8",
        className
      )}
    >
      <Search className="h-3.5 w-3.5 shrink-0" aria-hidden="true" strokeWidth={1.75} />
      <span className="min-w-0 flex-1 truncate">Search</span>
      {shortcutLabel ? (
        <kbd
          aria-hidden="true"
          className="shrink-0 rounded-m1-xs border border-m1-line bg-m1-surface px-2 py-1 text-m1-2xs font-medium leading-4 text-m1-ink-3"
        >
          {shortcutLabel}
        </kbd>
      ) : null}
    </button>
  );
});

/**
 * The collapsed rail's search: the same control as the full row, reduced to
 * its glyph with the shortcut on hover and focus.
 */
const SidebarRailSearchButton = forwardRef<
  HTMLButtonElement,
  { shortcutLabel: string; onClick: () => void }
>(function SidebarRailSearchButton({ shortcutLabel, onClick }, ref) {
  return (
    <M1IconButton
      ref={ref}
      data-testid="m1-sidebar-search"
      aria-label="Search threads and commands"
      aria-haspopup="dialog"
      aria-keyshortcuts="Meta+K Control+K"
      title={`Search threads and commands (${shortcutLabel})`}
      onClick={onClick}
      className="group/search grid w-auto min-w-7 place-items-center px-1 hover:bg-m1-rail-hover hover:text-m1-ink md:w-auto [@media(pointer:fine)]:after:hidden"
    >
      <Search
        aria-hidden="true"
        strokeWidth={1.75}
        className="col-start-1 row-start-1 transition-opacity duration-120 ease-m1-out group-hover/search:opacity-0 group-focus-visible/search:opacity-0"
      />
      <kbd
        aria-hidden="true"
        className="col-start-1 row-start-1 rounded-m1-xs bg-m1-surface px-1.5 py-0.5 text-m1-2xs font-medium leading-4 text-m1-ink-3 opacity-0 transition-opacity duration-120 ease-m1-out group-hover/search:opacity-100 group-focus-visible/search:opacity-100"
      >
        {shortcutLabel}
      </kbd>
    </M1IconButton>
  );
});

function SidebarSection({
  groupKey,
  labelId,
  label,
  labelAction,
  listId,
  children
}: {
  groupKey: string;
  labelId: string;
  label: string;
  /** Optional disclosure control rendered in place of the plain label. */
  labelAction?: ReactNode;
  listId?: string;
  children: ReactNode;
}) {
  // A section with an action is still one heading; the action sits inside it so
  // the heading names the group and the disclosure does the revealing. The gap
  // between two 32/44px rows is 4, narrower than the 20px line box: the row's
  // pill is the common region, so the list reads as bounded rows, not loose text.
  const Label = labelAction === undefined ? "p" : "h2";
  return (
    <div data-testid="m1-sidebar-group" data-group={groupKey} className="flex flex-col gap-3">
      <Label
        id={labelId}
        className={labelAction === undefined ? cn(sectionLabelClass, "px-4") : undefined}
      >
        {labelAction ?? label}
      </Label>
      <ul id={listId} aria-labelledby={labelId} className="flex flex-col gap-1 px-2">
        {children}
      </ul>
    </div>
  );
}

/**
 * The way out of a project by pointer. It appears only while a conversation
 * that belongs to a project is in the air, so the rail does not carry a
 * permanent empty target. Dropping here performs the same write as the menu's
 * "No project" item; the menu stays the keyboard and touch path.
 */
function NoProjectDropTarget({
  onDropConversation
}: {
  onDropConversation: (conversationId: string) => Promise<void> | void;
}) {
  // A dragenter/leave pair count, so crossing the label does not clear the
  // highlight the way a bare dragleave would.
  const [dropDepth, setDropDepth] = useState(0);
  const dropActive = dropDepth > 0;

  function drop(conversationId: string): void {
    setDropDepth(0);
    void Promise.resolve(onDropConversation(conversationId)).catch(() => {
      // The rail reports a refused write under Projects; the target leaves
      // with the drag either way.
    });
  }

  return (
    <div
      data-testid="m1-sidebar-no-project-drop"
      onDragEnter={(event) => {
        if (!carriesConversation(event.dataTransfer)) return;
        event.preventDefault();
        setDropDepth((depth) => depth + 1);
      }}
      onDragOver={(event) => {
        if (!carriesConversation(event.dataTransfer)) return;
        event.preventDefault();
        event.dataTransfer.dropEffect = "move";
      }}
      onDragLeave={() => {
        setDropDepth((depth) => Math.max(0, depth - 1));
      }}
      onDrop={(event) => {
        if (!carriesConversation(event.dataTransfer)) return;
        event.preventDefault();
        const conversationId = event.dataTransfer.getData(CONVERSATION_DRAG_TYPE);
        if (conversationId !== "") drop(conversationId);
        else setDropDepth(0);
      }}
      className={cn(
        "flex min-h-11 w-full items-center gap-2 rounded-m1-md border border-dashed border-m1-line-strong px-2 text-left text-m1-sm font-medium text-m1-ink-2 transition-colors duration-120 ease-m1-out md:min-h-8",
        dropActive && "border-solid border-m1-signal-text bg-m1-signal-soft text-m1-ink"
      )}
    >
      <FolderMinus className="h-3.5 w-3.5 shrink-0" aria-hidden="true" strokeWidth={1.75} />
      <span className="min-w-0 truncate">Remove from project</span>
    </div>
  );
}

/**
 * One inline project name field, used to create a project and to rename one.
 * Enter commits, Escape cancels, and a blur commits a rename without pulling
 * focus back: an empty or unchanged name writes nothing, and a name that
 * cannot be written yet is kept on screen instead of being dropped. A create
 * field passes `commitOnBlur={false}`: leaving it is a cancellation, because a
 * project is only created by naming it.
 */
function ProjectNameField({
  label,
  initial,
  busy,
  commitOnBlur = true,
  onCommit,
  onCancel
}: {
  label: string;
  initial: string;
  /** A reply in flight refuses the write but never discards the draft. */
  busy: boolean;
  /** A rename commits when the field loses focus; a create must not. */
  commitOnBlur?: boolean;
  /** `restoreFocus` is false for a blur, which must not steal focus back. */
  onCommit: (name: string, restoreFocus: boolean) => void;
  onCancel: (restoreFocus: boolean) => void;
}) {
  const [draft, setDraft] = useState(initial);
  const inputRef = useRef<HTMLInputElement>(null);
  const limitHintId = useId();
  const busyHintId = useId();
  const finishing = useRef(false);

  useEffect(() => {
    inputRef.current?.focus();
    inputRef.current?.select?.();
  }, []);

  function finish(commit: boolean, restoreFocus: boolean): void {
    if (finishing.current) return;
    const trimmed = draft.trim();
    // An empty or unchanged name writes nothing: there is nothing useful to
    // store, and a blur on a field the reader did not edit is not a rename.
    if (!commit || trimmed === "" || trimmed === initial.trim()) {
      finishing.current = true;
      onCancel(restoreFocus);
      return;
    }
    // Keep the field, the name, and the explanation. The repository, not this
    // field, decides what a valid name is.
    if (busy) return;
    finishing.current = true;
    // The name is committed as typed. `titleFromPrompt` shortens conversation
    // titles; a project name is user-authored and the column accepts all 100.
    onCommit(trimmed, restoreFocus);
  }

  return (
    <div className="m1-enter flex flex-col gap-1">
      <input
        ref={inputRef}
        type="text"
        data-testid="m1-sidebar-project-name"
        aria-label={label}
        aria-describedby={`${limitHintId}${busy ? ` ${busyHintId}` : ""}`}
        // The column is `NonEmptyTrimmedString100`; cap the field at the same
        // number so the stored name is never a shortened version of this one.
        maxLength={PROJECT_NAME_MAX_LENGTH}
        value={draft}
        autoComplete="off"
        spellCheck={false}
        onChange={(event) => setDraft(event.target.value)}
        onBlur={() => finish(commitOnBlur, false)}
        onKeyDown={(event) => {
          if (event.key === "Escape") {
            event.preventDefault();
            event.stopPropagation();
            finish(false, true);
            return;
          }
          if (event.key === "Enter") {
            event.preventDefault();
            finish(true, true);
          }
        }}
        className="h-11 w-full min-w-0 rounded-m1-xs border border-m1-line-strong bg-m1-surface px-2 text-m1-sm font-medium text-m1-ink outline-none focus-visible:ring-2 focus-visible:ring-m1-signal-text md:h-8"
      />
      <p id={limitHintId} className="text-m1-xs leading-5 text-m1-ink-3">
        {`Up to ${PROJECT_NAME_MAX_LENGTH} characters.`}
      </p>
      {busy ? (
        <p id={busyHintId} role="status" className="text-m1-xs leading-5 text-m1-ink-3">
          {PROJECT_NAME_BUSY}
        </p>
      ) : null}
    </div>
  );
}

/**
 * What an opened project says when none of its own rows are here. Pinned and
 * archived conversations belong to the project but render in the sections that
 * outrank it, so a bare "no conversations yet" would be false.
 */
function projectEmptyNote(elsewhere: { pinned: number; archived: number } | undefined): string {
  const pinned = elsewhere?.pinned ?? 0;
  const archived = elsewhere?.archived ?? 0;
  if (pinned === 0 && archived === 0) return "No threads in this project yet.";

  const places: string[] = [];
  if (pinned > 0) places.push(`${pinned} ${pinned === 1 ? "is" : "are"} pinned above`);
  if (archived > 0) places.push(`${archived} ${archived === 1 ? "is" : "are"} archived below`);
  return `No threads here. ${places.join(" and ")}.`;
}

/**
 * One project: a disclosure heading, its conversation count, and the rows
 * inside it. The count is part of the disclosure's accessible name, so it is
 * announced once rather than twice.
 */
function ProjectRow({
  group,
  busy,
  expanded,
  elsewhere,
  stopButtonRef,
  registerToggle,
  onToggle,
  renderRow,
  onRename,
  onDelete,
  onDeleted,
  onNewChat,
  onOpen,
  onDropConversation,
  deviceAlias = null,
  hasActive = false,
  active = false,
  enter = false
}: {
  group: ConversationProjectGroup;
  busy: boolean;
  expanded: boolean;
  /** Whether this project's page is the surface on screen. */
  active?: boolean;
  /** Rows of this project that render in Pinned or Archived instead of here. */
  elsewhere?: { pinned: number; archived: number };
  stopButtonRef: RefObject<HTMLButtonElement>;
  /** Registers the disclosure so the rail can focus it after a move. */
  registerToggle: (id: string, node: HTMLButtonElement | null) => void;
  onToggle: () => void;
  renderRow: (record: ConversationRecord) => ReactNode;
  onRename?: (id: string, name: string) => Promise<void> | void;
  onDelete?: (id: string) => Promise<void> | void;
  /** Called after a delete is submitted, to move focus off the removed row. */
  onDeleted: () => void;
  /** Starts a new conversation filed into this project. */
  onNewChat?: () => void;
  /** Opens this project's page; absent keeps the name on the disclosure. */
  onOpen?: (trigger: HTMLButtonElement | null) => void;
  /** Files a conversation dropped on this row. Absent when the rail cannot write. */
  onDropConversation?: (conversationId: string) => Promise<void> | void;
  /** Saved SSH alias of this project, or null when it runs on this device. */
  deviceAlias?: string | null;
  /** True when the selected conversation belongs to this project. */
  hasActive?: boolean;
  /** True only for a project created in this session's latest confirmation. */
  enter?: boolean;
}) {
  const { project, records } = group;
  const [menuOpen, setMenuOpen] = useState(false);
  const [menuSuppressed, setMenuSuppressed] = useState(false);
  const {
    mounted: menuMounted,
    exiting: menuExiting,
    reopened: menuReopened
  } = useM1Presence(menuOpen, 120);
  const menuRef = useRef<HTMLDivElement>(null);
  const [renaming, setRenaming] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  // A dragenter/leave pair count, so moving over a child row does not clear the
  // highlight the way a bare dragleave would.
  const [dropDepth, setDropDepth] = useState(0);
  const dropActive = dropDepth > 0;
  useBackDismiss(confirming, cancelDelete);
  useBackDismiss(menuOpen, () => closeMenu(true));
  const rowRef = useRef<HTMLLIElement>(null);
  const kebabRef = useRef<HTMLButtonElement>(null);
  const confirmRef = useRef<HTMLDivElement>(null);
  const renameItemRef = useRef<HTMLButtonElement>(null);
  const deleteItemRef = useRef<HTMLButtonElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const restoreKebabRef = useRef(false);
  const idBase = useId();
  const toggleId = `${idBase}-toggle`;
  const listId = `${idBase}-list`;
  const busyHintId = `${idBase}-busy`;
  const busyDeleteHintId = `${idBase}-delete-busy`;
  const count = records.length;
  const countLabel = `${count} ${count === 1 ? "thread" : "threads"}`;
  const canRename = onRename != null;
  const canDelete = onDelete != null;

  useEffect(() => {
    if (!menuOpen || typeof document === "undefined") return;
    const close = (event: MouseEvent) => {
      if (!rowRef.current?.contains(event.target as Node)) setMenuOpen(false);
    };
    document.addEventListener("mousedown", close);
    return () => document.removeEventListener("mousedown", close);
  }, [menuOpen]);

  // An exiting menu is a ghost: focus that is still inside it is dropped to
  // the page rather than left on a control the reader can no longer reach.
  useEffect(() => {
    if (!menuExiting || typeof document === "undefined") return;
    const active = document.activeElement;
    if (active instanceof HTMLElement && menuRef.current?.contains(active)) active.blur();
  }, [menuExiting]);

  // Project edits are refused while a reply streams, like every other sidebar
  // write, and the disabled kebab cannot hold focus.
  useEffect(() => {
    if (!busy || !menuOpen) return;
    setMenuOpen(false);
    stopButtonRef.current?.focus();
  }, [busy, menuOpen, stopButtonRef]);

  useEffect(() => {
    if (!menuOpen || !menuMounted) return;
    (canRename ? renameItemRef : deleteItemRef).current?.focus();
  }, [canRename, menuMounted, menuOpen]);

  // Rename and delete move focus themselves; finishing either returns it to the
  // kebab that opened the menu.
  useEffect(() => {
    if (confirming) {
      cancelRef.current?.focus();
      return;
    }
    if (restoreKebabRef.current) {
      restoreKebabRef.current = false;
      kebabRef.current?.focus();
    }
  }, [confirming, renaming]);

  function closeMenu(restoreFocus: boolean): void {
    setMenuOpen(false);
    if (restoreFocus) kebabRef.current?.focus();
  }

  function beginRename(): void {
    setMenuSuppressed(true);
    closeMenu(false);
    setActionError(null);
    setRenaming(true);
  }

  function finishRename(name: string | null, restoreFocus: boolean): void {
    setRenaming(false);
    // The kebab cannot take focus while the reply is streaming. Only a
    // deliberate finish (Enter or Escape) hands focus to Stop; a blur leaves
    // focus where the reader tabbed to.
    if (busy) {
      if (restoreFocus) stopButtonRef.current?.focus();
      return;
    }
    if (restoreFocus) restoreKebabRef.current = true;
    if (name === null) return;
    void Promise.resolve(onRename?.(project.id, name)).catch(() => {
      setActionError("Couldn't rename the project.");
    });
  }

  function cancelDelete(): void {
    setConfirming(false);
    if (busy) {
      stopButtonRef.current?.focus();
      return;
    }
    restoreKebabRef.current = true;
  }

  function deleteProject(): void {
    setConfirming(false);
    setActionError(null);
    // The row is about to disappear, so focus a stable control first rather
    // than dropping it to BODY when the write lands.
    onDeleted();
    void Promise.resolve(onDelete?.(project.id)).catch(() => {
      setActionError("Couldn't delete the project.");
      kebabRef.current?.focus();
    });
  }

  /**
   * A dropped conversation is filed through the same write the kebab uses, so
   * a drop and a menu choice cannot disagree. A refused write leaves the row
   * where it was and says so on the project.
   */
  function dropConversation(conversationId: string): void {
    setDropDepth(0);
    setActionError(null);
    void Promise.resolve(onDropConversation?.(conversationId)).catch(() => {
      setActionError("Couldn't move it. The thread is still where it was.");
    });
  }

  function handleDragEnter(event: DragEvent<HTMLLIElement>): void {
    if (!carriesConversation(event.dataTransfer)) return;
    event.preventDefault();
    setDropDepth((depth) => depth + 1);
  }

  function handleDragOver(event: DragEvent<HTMLLIElement>): void {
    if (!carriesConversation(event.dataTransfer)) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = "move";
  }

  function handleDragLeave(): void {
    setDropDepth((depth) => Math.max(0, depth - 1));
  }

  function handleDrop(event: DragEvent<HTMLLIElement>): void {
    if (!carriesConversation(event.dataTransfer)) return;
    event.preventDefault();
    const conversationId = event.dataTransfer.getData(CONVERSATION_DRAG_TYPE);
    if (conversationId !== "") dropConversation(conversationId);
    else setDropDepth(0);
  }

  if (renaming) {
    return (
      <li ref={rowRef} data-testid="m1-sidebar-project" data-project-id={project.id}>
        <ProjectNameField
          label={`Rename project ${project.name}`}
          initial={project.name}
          busy={busy}
          onCommit={(name, restoreFocus) => finishRename(name, restoreFocus)}
          onCancel={(restoreFocus) => finishRename(null, restoreFocus)}
        />
      </li>
    );
  }

  return (
    <li
      ref={rowRef}
      data-testid="m1-sidebar-project"
      data-project-id={project.id}
      onDragEnter={handleDragEnter}
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
      className={cn(
        "group/project relative flex flex-col gap-0.5 rounded-m1-md transition-colors duration-120 ease-m1-out",
        enter && "m1-enter",
        dropActive && "bg-m1-signal-soft outline outline-2 -outline-offset-2 outline-m1-signal-text"
      )}
    >
      <div
        className={cn(
          "relative flex min-w-0 items-center gap-2 rounded-m1-md transition-colors duration-120 ease-m1-out",
          active && "bg-m1-signal-soft"
        )}
      >
        {active ? (
          <span
            aria-hidden="true"
            className="pointer-events-none absolute bottom-1 left-0 top-1 w-[2.5px] rounded-r-[2px] bg-m1-signal"
          />
        ) : null}
        {/* Two controls, never nested: the chevron is the disclosure, the name
            opens the project. Space keeps the disclosure key; Enter opens. The
            disclosure sits in the list's 8 px rail padding so the project name
            starts on the same 32 px text rail as section labels and chats. Its
            44 px hit area paints above the name control so a touch around the
            chevron expands instead of being caught by the name. */}
        <div className="relative flex min-w-0 flex-1 items-center">
          <button
            ref={(node) => registerToggle(project.id, node)}
            id={toggleId}
            type="button"
            data-testid="m1-sidebar-project-toggle"
            aria-expanded={expanded}
            aria-controls={listId}
            aria-label={`${project.name}, ${countLabel}`}
            onClick={onToggle}
            className="absolute -left-2 top-1/2 z-10 flex w-3 -translate-y-1/2 items-center justify-center m1-press rounded-m1-xs text-m1-ink-3 after:absolute after:left-1/2 after:top-1/2 after:h-11 after:w-11 after:-translate-x-1/2 after:-translate-y-1/2 after:content-[''] md:after:w-4 hover:text-m1-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-m1-signal-text"
          >
            <ChevronRight
              className={cn(
                "h-3 w-3 shrink-0 transition-transform duration-180 ease-m1-out",
                expanded && "rotate-90"
              )}
              aria-hidden="true"
              strokeWidth={2}
            />
          </button>
          <button
            type="button"
            data-testid="m1-sidebar-project-open"
            data-active={active ? "true" : undefined}
            aria-current={active ? "page" : undefined}
            aria-label={`Open project ${project.name}`}
            onClick={(event) => {
              if (onOpen === undefined) onToggle();
              else onOpen(event.currentTarget);
            }}
            onKeyDown={(event) => {
              // Space expands, Enter opens: the disclosure's key stays with the
              // chevron without a second, hidden control for the same action.
              if (event.key !== " ") return;
              event.preventDefault();
              onToggle();
            }}
            className={cn(
              "relative flex min-w-0 flex-1 items-center gap-1 rounded-m1-xs pl-2 text-left text-m1-sm font-medium m1-press after:absolute after:left-0 after:right-0 after:top-1/2 after:h-11 after:-translate-y-1/2 after:content-[''] hover:text-m1-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-m1-signal-text",
              active ? "text-m1-ink" : "text-m1-ink-2"
            )}
          >
            {expanded ? (
              <FolderOpen
                className={cn(
                  "h-[15px] w-[15px] shrink-0",
                  hasActive ? "text-m1-signal-text" : "text-m1-ink-3"
                )}
                aria-hidden="true"
                strokeWidth={1.75}
              />
            ) : (
              <Folder
                className={cn(
                  "h-[15px] w-[15px] shrink-0",
                  hasActive ? "text-m1-signal-text" : "text-m1-ink-3"
                )}
                aria-hidden="true"
                strokeWidth={1.75}
              />
            )}
            <span className="min-w-0 truncate">{project.name}</span>
            <span className="ml-auto flex shrink-0 items-center">
              <SidebarDeviceTag alias={deviceAlias} owner="project" active={hasActive} />
            </span>
          </button>
        </div>
        {/* On a fine-pointer desktop the actions overlay the trailing slot and
            fade in as the device tag fades out, so the tag ends on the row's
            right edge like a chat row's does. On touch both stay in flow. */}
        <div className="flex shrink-0 items-center md:absolute md:right-0 md:top-1/2 md:-translate-y-1/2">
          {onNewChat !== undefined ? (
            <button
              type="button"
              data-project-new-chat={project.id}
              aria-label={`New thread in ${project.name}`}
              onClick={() => {
                onNewChat();
              }}
              className={cn(
                // The new-chat action fades in with the kebab: a project is a
                // place, and starting a conversation there is its own affordance.
                "m1-press-icon flex h-11 w-11 shrink-0 items-center justify-center text-m1-ink-3 opacity-100 hover:text-m1-ink focus-visible:opacity-100 disabled:pointer-events-none disabled:text-m1-disabled-ink md:h-7 md:w-7 md:opacity-0 md:group-focus-within/project:opacity-100 md:group-hover/project:opacity-100 [@media(hover:none)]:opacity-100"
              )}
            >
              <Plus className="h-3.5 w-3.5" aria-hidden="true" strokeWidth={1.75} />
            </button>
          ) : null}
          {canRename || canDelete ? (
            <button
              ref={kebabRef}
              type="button"
              data-project-actions={project.id}
              aria-label={`Project actions for ${project.name}`}
              aria-haspopup="menu"
              aria-expanded={menuOpen}
              aria-describedby={busy ? busyHintId : undefined}
              disabled={busy}
              onClick={() => {
                if (busy) return;
                setActionError(null);
                setMenuSuppressed(false);
                setMenuOpen((current) => !current);
              }}
              className={cn(
                // The project kebab sits in its own slot, so it only fades: it
                // never covers the row and needs no pointer-events dance.
                "m1-press-icon flex h-11 w-11 shrink-0 items-center justify-center text-m1-ink-3 opacity-100 hover:text-m1-ink focus-visible:opacity-100 disabled:pointer-events-none disabled:text-m1-disabled-ink md:h-7 md:w-7 md:opacity-0 md:group-focus-within/project:opacity-100 md:group-hover/project:opacity-100 md:aria-expanded:opacity-100 [@media(hover:none)]:enabled:pointer-events-auto [@media(hover:none)]:opacity-100 [@media(hover:none)]:h-11 [@media(hover:none)]:w-11",
                menuOpen && "md:opacity-100"
              )}
            >
              {busy ? (
                <span id={busyHintId} className="sr-only">
                  A reply is still arriving. Stop it or wait before changing this project.
                </span>
              ) : null}
              <MoreHorizontal className="h-3.5 w-3.5" aria-hidden="true" strokeWidth={1.75} />
            </button>
          ) : null}
        </div>
        {menuMounted && !menuSuppressed ? (
          <div
            ref={menuRef}
            role="menu"
            data-state={menuOpen ? "open" : "closed"}
            aria-hidden={menuExiting || undefined}
            {...(menuExiting ? { inert: "" } : {})}
            aria-label={`Project actions for ${project.name}`}
            onKeyDown={(event) => {
              if (event.key === "Escape") {
                event.preventDefault();
                event.stopPropagation();
                closeMenu(true);
                return;
              }
              moveMenuFocus(event);
            }}
            className={cn(
              "m1-popover absolute right-0 top-[calc(100%+0.125rem)] z-20 w-40 origin-top-right rounded-m1-lg border border-m1-line bg-m1-surface p-1",
              menuOpen
                ? !menuReopened &&
                    "animate-in fade-in-0 zoom-in-95 duration-180 ease-m1-out motion-reduce:animate-none"
                : "pointer-events-none animate-out fade-out-0 zoom-out-95 fill-mode-forwards duration-120 ease-m1-out motion-reduce:animate-none"
            )}
          >
            {canRename ? (
              <button
                ref={renameItemRef}
                type="button"
                role="menuitem"
                aria-label={`Rename project ${project.name}`}
                disabled={busy}
                onClick={beginRename}
                className="flex min-h-11 w-full items-center gap-2 rounded-m1-xs px-2 text-left text-m1-sm m1-press font-medium text-m1-ink-2 hover:bg-m1-surface-2 hover:text-m1-ink disabled:pointer-events-none disabled:text-m1-disabled-ink md:min-h-8"
              >
                <Pencil className="h-3.5 w-3.5" aria-hidden="true" strokeWidth={1.75} />
                <span>Rename</span>
              </button>
            ) : null}
            {canDelete ? (
              <button
                ref={canRename ? undefined : deleteItemRef}
                type="button"
                role="menuitem"
                aria-label={`Delete project ${project.name}`}
                disabled={busy}
                onClick={() => {
                  if (busy) return;
                  setMenuSuppressed(true);
                  setMenuOpen(false);
                  setConfirming(true);
                }}
                className="flex min-h-11 w-full items-center gap-2 rounded-m1-xs px-2 text-left text-m1-sm m1-press font-medium text-m1-danger hover:bg-m1-danger-soft disabled:pointer-events-none disabled:text-m1-disabled-ink md:min-h-8"
              >
                <Trash2 className="h-3.5 w-3.5" aria-hidden="true" strokeWidth={1.75} />
                <span>Delete</span>
              </button>
            ) : null}
          </div>
        ) : null}
      </div>
      {confirming ? (
        <div
          ref={confirmRef}
          role="alertdialog"
          aria-label={`Delete project ${project.name}`}
          aria-describedby={
            busy
              ? `${idBase}-delete-description ${busyDeleteHintId}`
              : `${idBase}-delete-description`
          }
          className="rounded-m1-md border border-m1-line bg-m1-surface p-2"
          onKeyDown={(event) => {
            if (event.key === "Escape") {
              event.stopPropagation();
              cancelDelete();
              return;
            }
            if (event.key !== "Tab") return;

            // Tab stays inside the dialog, exactly as the conversation
            // confirmation does: it must not walk out of an open alertdialog.
            const container = confirmRef.current;
            if (container === null) return;
            const focusable = container.querySelectorAll<HTMLElement>("button:not([disabled])");
            if (focusable.length === 0) return;
            const first = focusable[0]!;
            const last = focusable[focusable.length - 1]!;
            const current = typeof document === "undefined" ? null : document.activeElement;
            const outside = current === null || !container.contains(current);
            if (event.shiftKey && (current === first || outside)) {
              event.preventDefault();
              last.focus();
            } else if (!event.shiftKey && (current === last || outside)) {
              event.preventDefault();
              first.focus();
            }
          }}
        >
          <div className="flex flex-col gap-1">
            <p id={`${idBase}-delete-description`} className="text-m1-xs leading-5 text-m1-ink">
              Delete this project? Its threads are kept and return to the thread list.
            </p>
            {busy ? (
              <p id={busyDeleteHintId} role="status" className="text-m1-xs leading-5 text-m1-ink-3">
                A reply is still arriving. Stop it or wait before deleting.
              </p>
            ) : null}
          </div>
          <div className="flex items-center gap-1 pt-2">
            <button
              type="button"
              data-testid="m1-sidebar-project-delete-confirm"
              aria-label="Confirm delete project"
              aria-describedby={
                busy ? `${idBase}-delete-description ${busyDeleteHintId}` : undefined
              }
              disabled={busy}
              onClick={deleteProject}
              className="flex h-11 items-center justify-center rounded-m1-xs m1-press bg-m1-danger px-3 text-m1-sm font-semibold text-m1-on-danger hover:bg-m1-danger-hover disabled:pointer-events-none disabled:bg-m1-disabled disabled:text-m1-disabled-ink md:h-7"
            >
              Delete
            </button>
            <button
              ref={cancelRef}
              type="button"
              data-testid="m1-sidebar-project-delete-cancel"
              onClick={cancelDelete}
              className="flex h-11 items-center justify-center rounded-m1-xs border border-m1-line-strong m1-press bg-m1-surface px-3 text-m1-sm font-medium text-m1-ink hover:bg-m1-surface-2 md:h-7"
            >
              Cancel
            </button>
          </div>
        </div>
      ) : null}
      <ul id={listId} aria-labelledby={toggleId} className="flex flex-col gap-2 pl-4">
        {expanded && records.length === 0 ? (
          <li
            data-testid="m1-sidebar-project-empty"
            className="px-2 py-1 text-m1-xs leading-5 text-m1-ink-3"
          >
            {projectEmptyNote(elsewhere)}
          </li>
        ) : expanded ? (
          records.map(renderRow)
        ) : null}
      </ul>
      {actionError !== null ? (
        <p
          role="status"
          data-testid="m1-sidebar-project-error"
          className="px-2 pb-1 text-m1-xs leading-5 text-m1-danger"
        >
          {actionError}
        </p>
      ) : null}
    </li>
  );
}

export function M1Sidebar({
  records,
  activeId,
  loading,
  historyStatus = "ready",
  compact,
  open,
  collapsed,
  initialWidth,
  busy,
  runningIds,
  onToggleCollapsed,
  onOpenDrawer,
  onCloseDrawer,
  onNewChat,
  onNewChatInProject,
  onOpenProject,
  connectors,
  hosts,
  plan,
  onOpenPlan,
  planLabel,
  newChatActive = false,
  activeProjectId = null,
  onSelectConversation,
  onDeleteConversation,
  onRenameConversation,
  onSetConversationPinned,
  onSetConversationArchived,
  onAssignConversationProject,
  projects,
  remoteTargets = {},
  repository,
  onCreateProject,
  onRenameProject,
  onDeleteProject,
  accountEmail,
  accountImage,
  statusTone,
  statusLabel,
  statusDetail,
  onOpenSettings,
  onOpenSecurity,
  onOpenHelp,
  onSignOut,
  historyMode = "synced",
  initialAccountMenuOpen = false,
  onOpenCommandPalette,
  shortcutLabel,
  onStop,
  accountTriggerRef,
  settings,
  noticeSlot
}: M1SidebarProps) {
  const accountTriggerFallbackRef = useRef<HTMLButtonElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  const newChatRef = useRef<HTMLButtonElement>(null);
  const newProjectRef = useRef<HTMLButtonElement>(null);
  const freshProjectTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [freshProjectId, setFreshProjectId] = useState<string | null>(null);
  const busyStopRef = useRef<HTMLButtonElement>(null);
  const navRef = useRef<HTMLElement>(null);
  const archivedToggleRef = useRef<HTMLButtonElement>(null);
  const searchTriggerRef = useRef<HTMLButtonElement>(null);
  const railRef = useRef<HTMLDivElement>(null);
  const peekCloseTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingDeleteFocusRef = useRef(false);
  const pendingRowFocusRef = useRef<string | null>(null);
  const pendingProjectFocusRef = useRef<string | null>(null);
  const pendingCreateActionFocusRef = useRef(false);
  const projectToggleRefs = useRef(new Map<string, HTMLButtonElement>());
  const groupId = useId();
  const [archivedOpen, setArchivedOpen] = useState(false);
  const [accountMenuOpen, setAccountMenuOpen] = useState(initialAccountMenuOpen);
  const [expandedProjects, setExpandedProjects] = useState<ReadonlySet<string>>(
    () => new Set<string>()
  );
  const [creatingProject, setCreatingProject] = useState(false);
  const [projectError, setProjectError] = useState<string | null>(null);
  const [peekOpen, setPeekOpen] = useState(false);
  // Back closes the phone drawer, and the account menu it carries first.
  useBackDismiss(compact && open, onCloseDrawer);
  // The row in the air. It decides whether the rail offers the way out of a
  // project; a drag of a conversation that belongs to none has nowhere to leave.
  const [draggingConversationId, setDraggingConversationId] = useState<string | null>(null);

  // The account menu sits over the conversation list. Make the list inert while
  // it is open so a covered row is not a tab stop or a click target; the menu
  // closes on Tab, an outside click, or Escape and hands focus back.
  useEffect(() => {
    const nav = navRef.current;
    if (nav === null) return;
    if (typeof nav.setAttribute !== "function" || typeof nav.removeAttribute !== "function") {
      // react-test-renderer's host refs are plain focus mocks.
      return;
    }
    if (accountMenuOpen) nav.setAttribute("inert", "");
    else nav.removeAttribute("inert");
  }, [accountMenuOpen]);

  // The compact drawer's presence, entrance/exit animation, and swipe
  // gestures share one state machine.
  const drawer = useCompactDrawerSwipe({
    compact,
    open,
    onOpen: onOpenDrawer,
    onClose: onCloseDrawer
  });
  const drawerRef = useRef<HTMLElement>(null);
  const drawerRootRef = drawer.rootRef;

  // A closing drawer is a ghost: no focus, no clicks, no announcement.
  useEffect(() => {
    const root = drawerRootRef.current;
    if (root === null) return;
    if (typeof root.setAttribute !== "function" || typeof root.removeAttribute !== "function") {
      // react-test-renderer's host refs are plain focus mocks.
      return;
    }
    if (drawer.motion === "exit") root.setAttribute("inert", "");
    else root.removeAttribute("inert");
  }, [drawer.motion, drawerRootRef]);

  // The project list lives with the history: the repository the shell passes
  // owns it, and the records name the same repository when the shell passes
  // none. Deriving it from records alone would lose every project as soon as
  // the last conversation is deleted. A story or a test supplies `projects`
  // instead.
  const projectRepository = useMemo(
    () => resolveProjectRepository(repository, records),
    [records, repository]
  );
  const repositoryProjects = useSyncExternalStore(
    projectRepository?.subscribe ?? noProjectSubscription,
    projectRepository?.getProjects ?? noProjects
  );
  const liveProjects = projects ?? repositoryProjects;

  /**
   * The live rows by id, for a branch's provenance. An archived origin is not
   * here: its branch keeps its glyph and caption, but there is nowhere for the
   * menu item to go.
   */
  const liveRecordsById = useMemo(
    () =>
      new Map(
        records.filter((item) => item.archivedAt == null).map((item) => [item.id, item] as const)
      ),
    [records]
  );

  const { active, archived } = useMemo(() => partitionConversationsByArchive(records), [records]);

  // Precedence, top to bottom: archived leaves the rail's live list entirely,
  // pin wins over a project, and a project wins over the main list. The rows
  // that name no live project keep the repository's activity order as one flat
  // list, with no date headings. Each step consumes rows, so a conversation
  // renders in exactly one place.
  const sections = useMemo(() => {
    const { pinned, unpinned } = partitionConversationsByPin(active);
    const { projects: projectGroups, ungrouped } = partitionConversationsByProject(
      unpinned,
      liveProjects
    );
    return { pinned, projectGroups, list: ungrouped };
  }, [active, liveProjects]);

  // Pinned and archived rows belong to their project but render in the sections
  // that outrank it, so an open project needs to know where the rest went
  // before it can say it is empty without lying.
  const projectElsewhere = useMemo(() => {
    const counts = new Map<string, { pinned: number; archived: number }>();
    const add = (projectId: string | null | undefined, place: "pinned" | "archived") => {
      if (projectId == null) return;
      const entry = counts.get(projectId) ?? { pinned: 0, archived: 0 };
      entry[place] += 1;
      counts.set(projectId, entry);
    };
    for (const row of sections.pinned) add(row.projectId, "pinned");
    for (const row of archived) add(row.projectId, "archived");
    return counts;
  }, [archived, sections.pinned]);

  // A deleted project's id must not stay in the disclosure set: reusing the id
  // for a new project would otherwise open it before the reader asked.
  const liveProjectIds = useMemo(
    () => new Set(liveProjects.map((project) => project.id)),
    [liveProjects]
  );
  useEffect(() => {
    setExpandedProjects((current) => {
      if (current.size === 0) return current;
      const next = new Set([...current].filter((id) => liveProjectIds.has(id)));
      return next.size === current.size ? current : next;
    });
  }, [liveProjectIds]);

  // An archived conversation can be opened from the palette, a reload, or the
  // row itself. Expanding is the only way the rail can show where it went, so
  // do it once per active id. A reader who collapses the section afterwards is
  // not overridden by later record changes.
  const autoExpandedRef = useRef<string | null>(null);
  useEffect(() => {
    if (activeId === null || autoExpandedRef.current === activeId) return;
    if (!archived.some((record) => record.id === activeId)) return;
    autoExpandedRef.current = activeId;
    setArchivedOpen(true);
  }, [activeId, archived]);

  // The same rule for a project: opening a conversation inside a collapsed one
  // reveals it once, and the reader's later collapse is respected.
  const autoExpandedProjectRef = useRef<string | null>(null);
  useEffect(() => {
    if (activeId === null || autoExpandedProjectRef.current === activeId) return;
    const group = sections.projectGroups.find((candidate) =>
      candidate.records.some((record) => record.id === activeId)
    );
    if (group === undefined) return;
    autoExpandedProjectRef.current = activeId;
    setExpandedProjects((current) => {
      if (current.has(group.project.id)) return current;
      const next = new Set(current);
      next.add(group.project.id);
      return next;
    });
  }, [activeId, sections.projectGroups]);

  // Opening the drawer moves focus inside it; the trigger that opened it gets
  // focus back on close (handled by the shell).
  useEffect(() => {
    if (compact && open) closeRef.current?.focus();
  }, [compact, open]);

  // Deleting a row removes the focused element. Keep keyboard focus in the
  // sidebar on desktop instead of dropping it to BODY.
  useEffect(() => {
    if (!pendingDeleteFocusRef.current) return;
    pendingDeleteFocusRef.current = false;
    if (compact || typeof document === "undefined") return;
    const current = document.activeElement;
    if (current !== null && current !== document.body) return;
    const firstRow = navRef.current?.querySelector<HTMLButtonElement>(
      '[data-testid="m1-sidebar-row"]'
    );
    (firstRow ?? newChatRef.current)?.focus();
  }, [compact, records]);

  // Pinning, archiving, or moving a conversation moves it into another section,
  // which remounts it. Once the new records arrive, return focus to that
  // conversation's kebab instead of dropping it to BODY. A row that moved into
  // a collapsed section has no kebab to focus, so its disclosure takes focus
  // and the reader can reveal it.
  useEffect(() => {
    const id = pendingRowFocusRef.current;
    if (id === null) return;
    const kebabs = navRef.current?.querySelectorAll<HTMLButtonElement>("[data-conversation-id]");
    if (kebabs === undefined) return;
    for (const kebab of Array.from(kebabs)) {
      if (kebab.dataset.conversationId !== id) continue;
      pendingRowFocusRef.current = null;
      kebab.focus();
      return;
    }
    const group = sections.projectGroups.find((candidate) =>
      candidate.records.some((record) => record.id === id)
    );
    if (group !== undefined) {
      pendingRowFocusRef.current = null;
      pendingProjectFocusRef.current = group.project.id;
      setExpandedProjects((current) => {
        if (current.has(group.project.id)) return current;
        const next = new Set(current);
        next.add(group.project.id);
        return next;
      });
      return;
    }
    if (!archived.some((record) => record.id === id)) return;
    pendingRowFocusRef.current = null;
    archivedToggleRef.current?.focus();
  }, [archived, records, sections.projectGroups]);

  // Focus a project's disclosure once it exists, after a move or a create
  // focused it. The toggle is always rendered, even when collapsed, so this is
  // also where a newly created project is revealed.
  useEffect(() => {
    const id = pendingProjectFocusRef.current;
    if (id === null) return;
    const toggle = projectToggleRefs.current.get(id);
    if (toggle === undefined) return;
    pendingProjectFocusRef.current = null;
    toggle.focus();
  }, [expandedProjects, sections.projectGroups]);

  // Cancelling a new project unmounts the field and remounts the action, so the
  // action can only take focus after that render.
  useEffect(() => {
    if (!pendingCreateActionFocusRef.current || creatingProject) return;
    pendingCreateActionFocusRef.current = false;
    newProjectRef.current?.focus();
  }, [creatingProject]);

  useEffect(
    () => () => {
      if (freshProjectTimerRef.current !== null) clearTimeout(freshProjectTimerRef.current);
    },
    []
  );

  // A chat opened from the palette or a new one from the header should be
  // visible in the rail without moving the reader's scroll position elsewhere.
  useEffect(() => {
    if (activeId === null) return;
    navRef.current
      ?.querySelector<HTMLElement>('[data-testid="m1-sidebar-row"][data-active="true"]')
      ?.scrollIntoView?.({ block: "nearest" });
  }, [activeId]);

  /**
   * The collapsed rail does not hold the history: it holds the controls that
   * need it. Search opens over the chat from the rail, so closing the column
   * never makes the history unreachable — the behaviour a reader knows from
   * ChatGPT's rail. Nothing here runs while the rail is expanded, because the
   * rail is unmounted then.
   */
  function clearPeekClose(): void {
    if (peekCloseTimer.current === null) return;
    clearTimeout(peekCloseTimer.current);
    peekCloseTimer.current = null;
  }

  /** Keyboard focus holds the panel open. */
  function focusIsInRail(): boolean {
    if (typeof document === "undefined") return false;
    const active = document.activeElement;
    return active !== null && railRef.current?.contains(active) === true;
  }

  function openPeek(event?: FocusEvent<HTMLDivElement>): void {
    const target = event?.target as Element | null | undefined;
    if (
      target !== null &&
      target !== undefined &&
      typeof target.closest === "function" &&
      target.closest('[data-testid="m1-sidebar-rail-footer"]') !== null
    ) {
      return;
    }
    clearPeekClose();
    setPeekOpen(true);
  }

  function schedulePeekClose(delay = PEEK_CLOSE_MS): void {
    clearPeekClose();
    peekCloseTimer.current = setTimeout(() => {
      peekCloseTimer.current = null;
      if (focusIsInRail()) return;
      setPeekOpen(false);
    }, delay);
  }

  function closePeek(restoreFocus: boolean): void {
    clearPeekClose();
    setPeekOpen(false);
    // The panel holds the focused control, so it has to be gone from the DOM
    // after this render; the rail's search control is the nearest surviving one.
    if (restoreFocus && typeof document !== "undefined") {
      const active = document.activeElement;
      if (active === null || !railRef.current?.contains(active)) return;
      searchTriggerRef.current?.focus();
    }
  }

  function handleRailBlur(event: FocusEvent<HTMLDivElement>): void {
    const next = event.relatedTarget;
    if (next !== null && railRef.current?.contains(next)) return;
    schedulePeekClose(0);
  }

  function handleRailKeyDown(event: KeyboardEvent<HTMLDivElement>): void {
    if (event.key !== "Escape" || !peekOpen) return;
    event.preventDefault();
    event.stopPropagation();
    closePeek(true);
  }

  // A click on the chat is a request for the chat, so the peeked panel yields.
  useEffect(() => {
    if (!peekOpen || typeof document === "undefined") return;
    const close = (event: MouseEvent) => {
      if (railRef.current?.contains(event.target as Node)) return;
      setPeekOpen(false);
    };
    document.addEventListener("mousedown", close);
    return () => document.removeEventListener("mousedown", close);
  }, [peekOpen]);

  // Expanding pins the panel in the layout; a peek that outlived it would open
  // a second copy of the same history beside a column that already shows it.
  useEffect(() => {
    if (!collapsed) setPeekOpen(false);
  }, [collapsed]);

  useEffect(() => () => clearPeekClose(), []);

  async function deleteConversation(id: string): Promise<void> {
    pendingDeleteFocusRef.current = true;
    await onDeleteConversation(id);
  }

  function toggleProject(projectId: string): void {
    setExpandedProjects((current) => {
      const next = new Set(current);
      if (next.has(projectId)) {
        next.delete(projectId);
      } else {
        next.add(projectId);
      }
      return next;
    });
  }

  function registerProjectToggle(projectId: string, node: HTMLButtonElement | null): void {
    if (node === null) {
      projectToggleRefs.current.delete(projectId);
    } else {
      projectToggleRefs.current.set(projectId, node);
    }
  }

  function renameHandlerFor(record: ConversationRecord) {
    if (onRenameConversation) return onRenameConversation;
    const repository = conversationRepositoryFor(record);
    return repository
      ? (id: string, title: string) => repository.renameConversation(id, title)
      : undefined;
  }

  function pinHandlerFor(record: ConversationRecord) {
    const repository = conversationRepositoryFor(record);
    const write = onSetConversationPinned
      ? (id: string, pinnedAt: string | null) => onSetConversationPinned(id, pinnedAt)
      : repository
        ? (id: string, pinnedAt: string | null) => repository.setConversationPinned(id, pinnedAt)
        : null;
    if (write === null) return undefined;
    return (id: string, pinnedAt: string | null) => {
      pendingRowFocusRef.current = id;
      return Promise.resolve(write(id, pinnedAt)).catch((error) => {
        if (pendingRowFocusRef.current === id) pendingRowFocusRef.current = null;
        throw error;
      });
    };
  }

  function archiveHandlerFor(record: ConversationRecord) {
    const repository = conversationRepositoryFor(record);
    const write = onSetConversationArchived
      ? (id: string, archivedAt: string | null) => onSetConversationArchived(id, archivedAt)
      : repository
        ? (id: string, archivedAt: string | null) =>
            repository.setConversationArchived(id, archivedAt)
        : null;
    if (write === null) return undefined;
    return (id: string, archivedAt: string | null) => {
      pendingRowFocusRef.current = id;
      return Promise.resolve(write(id, archivedAt)).catch((error) => {
        if (pendingRowFocusRef.current === id) pendingRowFocusRef.current = null;
        throw error;
      });
    };
  }

  function projectHandlerFor(record: ConversationRecord) {
    const repository = conversationRepositoryFor(record);
    const write = onAssignConversationProject
      ? (id: string, projectId: string | null) => onAssignConversationProject(id, projectId)
      : repository
        ? (id: string, projectId: string | null) => repository.setConversationProject(id, projectId)
        : null;
    if (write === null) return undefined;
    return (id: string, projectId: string | null) => {
      pendingRowFocusRef.current = id;
      return Promise.resolve(write(id, projectId)).catch((error) => {
        if (pendingRowFocusRef.current === id) pendingRowFocusRef.current = null;
        throw error;
      });
    };
  }

  /**
   * Files a conversation dropped on a project through the same write the kebab
   * uses. The project is expanded first so the row is visible where it landed,
   * and the shared focus follow-through puts the reader on it. A drop onto the
   * project it already belongs to is a no-op, not a write.
   */
  function dropIntoProject(projectId: string, conversationId: string): Promise<void> | void {
    const record = records.find((candidate) => candidate.id === conversationId);
    if (record === undefined) return;
    const handler = projectHandlerFor(record);
    if (handler === undefined) return;
    if (projectId === record.projectId) return;
    setExpandedProjects((current) =>
      current.has(projectId) ? current : new Set(current).add(projectId)
    );
    return handler(conversationId, projectId);
  }

  /**
   * Files a conversation dropped on the way out through the same write the
   * menu's "No project" item uses. A row that already names no project has
   * nowhere to leave, so the drop is a no-op rather than a write.
   */
  function dropOutOfProject(conversationId: string): Promise<void> | void {
    const record = records.find((candidate) => candidate.id === conversationId);
    if (record === undefined || record.projectId == null) return;
    const handler = projectHandlerFor(record);
    if (handler === undefined) return;
    // The target only exists while a row is in the air, so the drop ends it.
    setDraggingConversationId(null);
    setProjectError(null);
    return Promise.resolve(handler(conversationId, null)).catch(() => {
      // The row is still in its project, so say that where the projects live.
      setProjectError("Couldn't remove it from the project. The thread has not moved.");
    });
  }

  /**
   * Whether any conversation can be filed into a project — the shell supplied a
   * writer, or a record names the repository that owns it. This is the same
   * condition a row needs before it offers a drag, so a drop target only lights
   * up when a drop could actually be saved.
   */
  const canWriteProjectAssignment =
    onAssignConversationProject != null ||
    records.some((record) => conversationRepositoryFor(record) !== null);

  const createProjectHandler: M1SidebarProps["onCreateProject"] =
    onCreateProject ??
    (projectRepository === null
      ? undefined
      : (name: string) => projectRepository.createProject(name));
  const renameProjectHandler =
    onRenameProject ??
    (projectRepository === null
      ? undefined
      : (id: string, name: string) => projectRepository.renameProject(id, name));
  const deleteProjectHandler =
    onDeleteProject ??
    (projectRepository === null ? undefined : (id: string) => projectRepository.deleteProject(id));

  function createProject(name: string, restoreFocus: boolean): void {
    setCreatingProject(false);
    setProjectError(null);
    void Promise.resolve(createProjectHandler?.(name))
      .then((id) => {
        if (typeof id !== "string" || id === "") {
          if (restoreFocus) newProjectRef.current?.focus();
          return;
        }
        // The new project is always expanded, so the reader can see where it
        // went. Focus follows only a deliberate commit: a blur that created it
        // leaves the reader where they clicked.
        if (restoreFocus) pendingProjectFocusRef.current = id;
        setFreshProjectId(id);
        if (freshProjectTimerRef.current !== null) clearTimeout(freshProjectTimerRef.current);
        freshProjectTimerRef.current = setTimeout(() => {
          freshProjectTimerRef.current = null;
          setFreshProjectId((current) => (current === id ? null : current));
        }, 260);
        setExpandedProjects((current) => new Set(current).add(id));
      })
      .catch(() => {
        setProjectError("Couldn't create the project.");
        if (restoreFocus) newProjectRef.current?.focus();
      });
  }

  /**
   * A deleted project row takes its kebab with it. Land on the Projects header
   * action while the rail can still create, and otherwise fall back to New
   * chat instead of dropping focus to BODY.
   */
  function focusAfterProjectDelete(): void {
    (newProjectRef.current ?? newChatRef.current)?.focus();
  }

  // A destination page owns the surface in the main column, so the thread that
  // was open before it is not selected while the reader is away. Closing the
  // page restores the row because the shell keeps the conversation active.
  // A selected project row is a destination too, so it replaces any thread row.
  const visibleActiveId =
    connectors?.open || hosts?.open || activeProjectId !== null ? null : activeId;

  const effectiveRunningIds =
    runningIds ?? (busy ? new Set(records.map((record) => record.id)) : new Set<string>());

  function renderConversationRow(record: ConversationRecord, nested = false) {
    return (
      <ConversationRow
        key={record.id}
        record={record}
        active={record.id === visibleActiveId}
        busy={effectiveRunningIds.has(record.id)}
        remoteAlias={
          record.projectId == null ? null : (remoteTargets[record.projectId]?.alias ?? null)
        }
        hideDeviceTag={nested}
        compact={compact}
        projects={liveProjects}
        origin={
          record.forkedFromConversationId == null
            ? null
            : (liveRecordsById.get(record.forkedFromConversationId) ?? null)
        }
        stopButtonRef={busyStopRef}
        onSelect={() => {
          setPeekOpen(false);
          onSelectConversation(record.id);
        }}
        onDelete={() => deleteConversation(record.id)}
        onOpenOrigin={(id) => onSelectConversation(id)}
        onRename={renameHandlerFor(record)}
        onSetPinned={pinHandlerFor(record)}
        onSetArchived={archiveHandlerFor(record)}
        onSetProject={projectHandlerFor(record)}
        onDraggingChange={setDraggingConversationId}
      />
    );
  }

  function trapDrawerTab(event: KeyboardEvent<HTMLElement>): void {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      onCloseDrawer();
      return;
    }

    if (event.key !== "Tab") return;
    const root = drawerRef.current;
    if (root === null) return;
    const focusable = root.querySelectorAll<HTMLElement>(
      'button:not([disabled]), a[href], input:not([disabled]), textarea:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])'
    );
    if (focusable.length === 0) return;
    const first = focusable[0]!;
    const last = focusable[focusable.length - 1]!;
    const current = typeof document === "undefined" ? null : document.activeElement;
    const outside = current === null || !root.contains(current);
    if (event.shiftKey && (current === first || outside)) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && (current === last || outside)) {
      event.preventDefault();
      first.focus();
    }
  }

  // A project is a place the reader made, so the section survives the last
  // conversation being deleted. With a writer it also shows when empty, so the
  // header's create action can make the first project.
  const showProjectsSection = liveProjects.length > 0 || createProjectHandler !== undefined;

  // A conversation in the air can leave its project only when it names a live
  // one. An orphaned id already renders in the flat list, so it has nothing to
  // leave, and a read-only rail has nowhere to write the move.
  const draggedConversation =
    draggingConversationId === null
      ? null
      : (records.find((record) => record.id === draggingConversationId) ?? null);
  const showNoProjectDrop =
    draggedConversation !== null &&
    draggedConversation.projectId != null &&
    liveProjectIds.has(draggedConversation.projectId) &&
    canWriteProjectAssignment;

  /**
   * History is opening. The shell's owner gate keeps this rail unmounted until
   * the Evolu database has opened, so this branch is never a visible state: the
   * rail reports the wait through `aria-busy` and renders nothing rather than
   * placeholder rows at a height the real rows do not use.
   */
  const historyOpening = records.length === 0 && (loading || historyStatus === "loading");

  // The wordmark heads the rail, so it sits on the rail's text line: the 16 px
  // column inset plus the row's 8 px pill inset plus its 8 px internal pad.
  // The controls on the right take the same right edge as the row pills, so
  // the header and the list end together. DESIGN.md, sidebar rhythm.
  const headerInset = "pl-8 pr-6";

  const wordmarkButton = (
    <button
      type="button"
      data-testid="m1-sidebar-wordmark"
      aria-label="Cottage, new thread"
      onClick={() => {
        setPeekOpen(false);
        onNewChat();
      }}
      className="m1-press inline-flex min-h-11 min-w-0 items-center rounded-m1-sm hover:opacity-80 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-m1-signal-text md:min-h-8"
    >
      <M1Wordmark size="md" />
    </button>
  );

  const header = (
    <div className={cn("flex h-14 shrink-0 items-center gap-2 landscape-phone:h-12", headerInset)}>
      <div className="flex min-w-0 flex-1 items-center">{wordmarkButton}</div>
      {compact ? (
        <M1IconButton
          ref={closeRef}
          aria-label="Close sidebar"
          onClick={onCloseDrawer}
          className="shrink-0 hover:bg-m1-rail-hover hover:text-m1-ink md:h-6 md:w-6"
        >
          <X className="h-4 w-4" aria-hidden="true" strokeWidth={1.75} />
        </M1IconButton>
      ) : settings === undefined ? (
        <M1IconButton
          ref={closeRef}
          aria-label="Collapse sidebar"
          onClick={onToggleCollapsed}
          className="shrink-0 hover:bg-m1-rail-hover hover:text-m1-ink md:h-6 md:w-6"
        >
          <PanelLeft className="h-4 w-4" aria-hidden="true" strokeWidth={1.75} />
        </M1IconButton>
      ) : null}
    </div>
  );

  /**
   * The rail in settings mode: the sections the page is divided into, and the
   * way back to the chat. The chat list is replaced rather than added to, so a
   * settings tab never sits beside a conversation that looks like a sibling.
   */
  // The desktop column owns the edge and the fill, so the panel inside draws
  // neither. The phone drawer carries its own hairline because the scrim sits
  // outside it. Both take the same 16px content inset, so the row pill lands
  // 8px inside it and the text rail reads at 32px in both frames: this is a
  // prop-driven branch rather than a width query because a phone held sideways
  // is wider than `md`. DESIGN.md, sidebar rhythm.
  const settingsChrome = compact ? "border-r border-m1-line bg-m1-rail" : "bg-transparent";
  const settingsInset = "px-4";

  const settingsContent =
    settings === undefined ? null : (
      <div
        className={cn(
          "flex h-full min-h-0 min-w-0 flex-col items-stretch overflow-x-hidden pt-[var(--m1-safe-t)] pb-[var(--m1-safe-b)]",
          settingsChrome
        )}
      >
        {header}
        <nav
          aria-label="Settings"
          data-testid="m1-settings-nav"
          className={cn(
            // The header's controls share the rail's right edge. `stable` would
            // reserve a blank scrollbar column even when the history does not
            // scroll, pulling every row inboard of the header; `auto` reserves
            // it only while the scrollbar is actually there.
            // DESIGN.md, sidebar rhythm.
            "m1-scroll flex min-h-0 min-w-0 flex-1 flex-col gap-3 overflow-y-auto overflow-x-clip pb-2 pt-6 ![scrollbar-gutter:auto]",
            settingsInset
          )}
        >
          <p className={cn(sectionLabelClass, "px-4")}>Settings</p>
          <ul className="flex flex-col gap-1 px-2">
            {(settings.tabs ?? SETTINGS_TABS).map((tab) => {
              const Icon = SETTINGS_TAB_ICONS[tab];
              const active = settings.active === tab;
              return (
                <li key={tab}>
                  <button
                    type="button"
                    data-testid={`m1-settings-tab-${tab}`}
                    aria-current={active ? "page" : undefined}
                    onClick={() => {
                      if (compact) onCloseDrawer();
                      settings.onSelect(tab);
                    }}
                    className={cn(
                      railRowClass,
                      active
                        ? "bg-m1-signal-soft text-m1-ink hover:bg-m1-signal-soft active:bg-m1-signal-soft"
                        : "bg-transparent text-m1-ink-2 hover:bg-m1-rail-hover active:bg-m1-rail-hover"
                    )}
                  >
                    <Icon
                      className="h-3.5 w-3.5 shrink-0"
                      aria-hidden="true"
                      strokeWidth={active ? 2 : 1.75}
                    />
                    <span className="min-w-0 truncate">{SETTINGS_TAB_LABELS[tab]}</span>
                  </button>
                </li>
              );
            })}
          </ul>
        </nav>
        <footer className="flex w-full shrink-0 flex-col gap-1 px-6 pb-2 pt-1">
          {accountEmail === null || accountEmail === "" ? null : (
            <p
              data-testid="m1-settings-nav-email"
              className="min-w-0 truncate px-2 text-m1-xs leading-5 text-m1-ink-3"
            >
              {accountEmail}
            </p>
          )}
          <button
            type="button"
            data-testid="m1-settings-nav-back"
            onClick={() => {
              if (compact) onCloseDrawer();
              settings.onBack();
            }}
            className="flex h-11 w-full min-w-0 items-center gap-2 m1-press rounded-m1-sm px-2 text-left text-m1-sm font-medium text-m1-ink-2 hover:bg-m1-rail-hover hover:text-m1-ink active:bg-m1-rail-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-m1-signal-text md:h-9"
          >
            <ArrowLeft className="h-3.5 w-3.5 shrink-0" aria-hidden="true" strokeWidth={1.75} />
            <span className="min-w-0 truncate">Back to chat</span>
          </button>
        </footer>
      </div>
    );

  /**
   * The panel body, shared by the pinned column, the mobile drawer, and the
   * peeked overlay. `inPeek` only changes what the rail already provides: the
   * overlay is opened by the rail's search, so it does not repeat that control.
   */
  function renderPanel(inPeek = false) {
    // The desktop column owns the edge and the fill; the phone drawer carries
    // its own hairline because the scrim sits outside it. Both use the same
    // 16 px content inset, so the row pill lands 8 px inside it.
    const chrome = compact ? "border-r border-m1-line bg-m1-rail" : "bg-transparent";
    const inset = "px-4";

    // The panel runs to the window's top edge, so the status bar overlaps its
    // own header. The inset sits here rather than on the chat list, which would
    // leave the wordmark under the bar and add a second gap above the rows.
    return (
      <div
        className={cn(
          "flex h-full min-h-0 min-w-0 flex-col items-stretch overflow-x-hidden pt-[var(--m1-safe-t)] pb-[var(--m1-safe-b)]",
          chrome
        )}
      >
        <div
          className={cn("flex h-14 shrink-0 items-center gap-2 landscape-phone:h-12", headerInset)}
        >
          <div className="flex min-w-0 flex-1 items-center">{wordmarkButton}</div>
          {/* The header carries the wordmark and one window control. Search
              lives as a full row below it, where its label and keycap read
              without a hover. */}
          <div
            data-testid="m1-sidebar-header-actions"
            className="flex shrink-0 items-center gap-0.5"
          >
            <M1IconButton
              ref={inPeek ? undefined : closeRef}
              aria-label={
                compact ? "Close sidebar" : inPeek ? "Expand sidebar" : "Collapse sidebar"
              }
              aria-expanded={inPeek ? true : undefined}
              onClick={compact ? onCloseDrawer : onToggleCollapsed}
              className="hover:bg-m1-rail-hover hover:text-m1-ink md:h-6 md:w-6"
            >
              {compact ? (
                <X aria-hidden="true" strokeWidth={1.75} />
              ) : (
                <PanelLeft aria-hidden="true" strokeWidth={1.75} />
              )}
            </M1IconButton>
          </div>
        </div>

        <div className="flex shrink-0 flex-col gap-2 px-6 pt-2">
          {inPeek ? null : (
            <SidebarSearchButton
              ref={searchTriggerRef}
              shortcutLabel={compact ? undefined : shortcutLabel}
              onClick={onOpenCommandPalette}
            />
          )}
          <button
            ref={newChatRef}
            type="button"
            data-testid="m1-new-chat"
            data-active={newChatActive ? "true" : undefined}
            aria-current={newChatActive ? "page" : undefined}
            className={cn(
              "flex h-11 w-full min-w-0 items-center gap-2 m1-press rounded-m1-sm px-2 text-left text-m1-sm disabled:pointer-events-none disabled:bg-m1-disabled disabled:text-m1-disabled-ink disabled:[&_svg]:text-m1-disabled-ink md:h-8",
              newChatActive
                ? "bg-m1-signal-soft font-medium text-m1-ink hover:bg-m1-signal-soft active:bg-m1-signal-soft"
                : "bg-transparent font-medium text-m1-ink-2 hover:bg-m1-rail-hover active:bg-m1-rail-hover"
            )}
            onClick={() => {
              setPeekOpen(false);
              onNewChat();
            }}
          >
            <SquarePen
              className="h-4 w-4 shrink-0 text-m1-signal-text"
              aria-hidden="true"
              strokeWidth={2}
            />
            <span className="truncate">New thread</span>
          </button>
        </div>

        {connectors === undefined ? null : (
          // A top-level destination, not history: it sits above the scroll
          // area so a long transcript list never scrolls it away.
          <div data-testid="m1-sidebar-connectors-group" className="shrink-0 px-6 pt-2">
            <button
              type="button"
              data-testid="m1-sidebar-connectors"
              data-active={connectors.open ? "true" : undefined}
              aria-current={connectors.open ? "page" : undefined}
              onClick={(event) => {
                if (compact) onCloseDrawer();
                setPeekOpen(false);
                connectors.onOpen(event.currentTarget);
              }}
              className={cn(
                railRowClass,
                connectors.open
                  ? "bg-m1-signal-soft text-m1-ink hover:bg-m1-signal-soft active:bg-m1-signal-soft"
                  : "bg-transparent text-m1-ink-2 hover:bg-m1-rail-hover active:bg-m1-rail-hover"
              )}
            >
              <Cable
                className="h-3.5 w-3.5 shrink-0"
                aria-hidden="true"
                strokeWidth={connectors.open ? 2 : 1.75}
              />
              <span className="min-w-0 truncate">Connectors</span>
            </button>
          </div>
        )}

        {hosts === undefined ? null : (
          // Hosts is a destination, not history: setup and reachability live
          // here, while a thread only lists the targets already configured.
          <div data-testid="m1-sidebar-hosts-group" className="shrink-0 px-6 pt-2">
            <button
              type="button"
              data-testid="m1-sidebar-hosts"
              data-active={hosts.open ? "true" : undefined}
              aria-current={hosts.open ? "page" : undefined}
              onClick={(event) => {
                if (compact) onCloseDrawer();
                setPeekOpen(false);
                hosts.onOpen(event.currentTarget);
              }}
              className={cn(
                railRowClass,
                hosts.open
                  ? "bg-m1-signal-soft text-m1-ink hover:bg-m1-signal-soft active:bg-m1-signal-soft"
                  : "bg-transparent text-m1-ink-2 hover:bg-m1-rail-hover active:bg-m1-rail-hover"
              )}
            >
              <Server
                className="h-3.5 w-3.5 shrink-0"
                aria-hidden="true"
                strokeWidth={hosts.open ? 2 : 1.75}
              />
              <span className="min-w-0 truncate">Devices</span>
            </button>
          </div>
        )}

        <nav
          ref={navRef}
          aria-label="Threads"
          // The wait is reported here rather than with placeholder rows: either
          // flag means the history has not been read yet.
          aria-busy={loading || historyStatus === "loading" || undefined}
          aria-hidden={accountMenuOpen || undefined}
          className={cn(
            // Same edge as the header: no blank scrollbar column when the list
            // is short, so the rows and the header's controls end together.
            "m1-scroll flex min-h-0 min-w-0 flex-1 flex-col overflow-y-auto overflow-x-clip pb-2 pt-6 ![scrollbar-gutter:auto]",
            inset
          )}
        >
          {historyOpening ? null : (
            <div className="flex flex-col gap-6">
              {sections.pinned.length > 0 ? (
                <SidebarSection groupKey="pinned" labelId={`${groupId}-pinned`} label="Pinned">
                  {sections.pinned.map((record) => renderConversationRow(record))}
                </SidebarSection>
              ) : null}
              {showProjectsSection ? (
                <div
                  data-testid="m1-sidebar-group"
                  data-group="projects"
                  className="flex flex-col gap-3"
                >
                  <div className="group/section relative flex min-h-4 items-center">
                    <h2 id={`${groupId}-projects`} className={cn(sectionLabelClass, "px-4")}>
                      Projects
                    </h2>
                    {createProjectHandler !== undefined ? (
                      <button
                        ref={newProjectRef}
                        type="button"
                        data-testid="m1-sidebar-new-project"
                        aria-label="New project"
                        aria-describedby={busy ? `${groupId}-new-project-busy` : undefined}
                        disabled={busy}
                        onClick={() => {
                          if (busy) return;
                          setProjectError(null);
                          setCreatingProject(true);
                        }}
                        className={sectionActionClass}
                      >
                        {busy ? (
                          <span id={`${groupId}-new-project-busy`} className="sr-only">
                            A reply is still arriving. Stop it or wait before creating a project.
                          </span>
                        ) : null}
                        <Plus className="h-3.5 w-3.5" aria-hidden="true" strokeWidth={1.75} />
                      </button>
                    ) : null}
                  </div>
                  {sections.projectGroups.length > 0 || creatingProject ? (
                    <ul
                      aria-labelledby={`${groupId}-projects`}
                      className="flex flex-col gap-1 px-2"
                    >
                      {sections.projectGroups.map((group) => (
                        <ProjectRow
                          key={group.project.id}
                          group={group}
                          busy={busy}
                          expanded={expandedProjects.has(group.project.id)}
                          elsewhere={projectElsewhere.get(group.project.id)}
                          stopButtonRef={busyStopRef}
                          registerToggle={registerProjectToggle}
                          onToggle={() => toggleProject(group.project.id)}
                          renderRow={(record) => renderConversationRow(record, true)}
                          deviceAlias={remoteTargets[group.project.id]?.alias ?? null}
                          hasActive={group.records.some((record) => record.id === visibleActiveId)}
                          onRename={renameProjectHandler}
                          onDelete={deleteProjectHandler}
                          onDeleted={focusAfterProjectDelete}
                          onNewChat={
                            onNewChatInProject === undefined
                              ? undefined
                              : () => onNewChatInProject(group.project.id)
                          }
                          onOpen={
                            onOpenProject === undefined
                              ? undefined
                              : (trigger) => onOpenProject(group.project.id, trigger)
                          }
                          onDropConversation={
                            canWriteProjectAssignment
                              ? (conversationId) =>
                                  dropIntoProject(group.project.id, conversationId)
                              : undefined
                          }
                          active={activeProjectId === group.project.id}
                          enter={freshProjectId === group.project.id}
                        />
                      ))}
                      {creatingProject ? (
                        <li>
                          <ProjectNameField
                            label="New project name"
                            initial=""
                            busy={busy}
                            commitOnBlur={false}
                            onCommit={createProject}
                            onCancel={(restoreFocus) => {
                              if (restoreFocus) pendingCreateActionFocusRef.current = true;
                              setCreatingProject(false);
                            }}
                          />
                        </li>
                      ) : null}
                    </ul>
                  ) : null}
                  {projectError !== null ? (
                    <p
                      role="status"
                      data-testid="m1-sidebar-project-error"
                      className="px-2 text-m1-xs leading-5 text-m1-danger"
                    >
                      {projectError}
                    </p>
                  ) : null}
                </div>
              ) : null}
              {showNoProjectDrop ? (
                <NoProjectDropTarget onDropConversation={dropOutOfProject} />
              ) : null}
              <div
                data-testid="m1-sidebar-group"
                data-group="chats"
                className="flex flex-col gap-3"
              >
                <div className="group/section relative flex min-h-4 items-center">
                  <h2 id={`${groupId}-chats-label`} className={cn(sectionLabelClass, "px-4")}>
                    Threads
                  </h2>
                  <button
                    type="button"
                    data-testid="m1-sidebar-new-chat"
                    aria-label="New thread"
                    onClick={() => {
                      setPeekOpen(false);
                      onNewChat();
                    }}
                    className={sectionActionClass}
                  >
                    <Plus className="h-3.5 w-3.5" aria-hidden="true" strokeWidth={1.75} />
                  </button>
                </div>
                {sections.list.length > 0 ? (
                  <ul
                    id={`${groupId}-chats-list`}
                    aria-labelledby={`${groupId}-chats-label`}
                    data-testid="m1-sidebar-list"
                    className="flex flex-col gap-1 px-2"
                  >
                    {sections.list.map((record) => renderConversationRow(record))}
                  </ul>
                ) : null}
                {records.length === 0 && historyStatus === "ready" ? (
                  <div role="status" data-testid="m1-sidebar-empty" className="flex flex-col gap-1">
                    <p className="px-4 text-m1-sm font-medium text-m1-ink-2">No threads yet</p>
                  </div>
                ) : null}
              </div>
              {archived.length > 0 ? (
                <SidebarSection
                  groupKey="archived"
                  labelId={`${groupId}-archived-label`}
                  label="Archived"
                  listId={`${groupId}-archived-list`}
                  labelAction={
                    <button
                      ref={archivedToggleRef}
                      type="button"
                      data-testid="m1-sidebar-archived-toggle"
                      aria-expanded={archivedOpen}
                      aria-controls={`${groupId}-archived-list`}
                      aria-label={`Archived, ${archived.length} ${
                        archived.length === 1 ? "thread" : "threads"
                      }`}
                      onClick={() => setArchivedOpen((current) => !current)}
                      className="m1-press relative flex w-full items-center gap-1 pl-4 pr-2 text-left after:absolute after:left-0 after:right-0 after:top-1/2 after:h-11 after:-translate-y-1/2 after:content-[''] hover:text-m1-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-m1-signal-text"
                    >
                      <span className={sectionLabelClass}>Archived</span>
                      <ChevronRight
                        className={cn(
                          "ml-auto h-3 w-3 shrink-0 transition-transform duration-180 ease-m1-out",
                          archivedOpen && "rotate-90"
                        )}
                        aria-hidden="true"
                        strokeWidth={2}
                      />
                    </button>
                  }
                >
                  {archivedOpen ? archived.map((record) => renderConversationRow(record)) : null}
                </SidebarSection>
              ) : null}
            </div>
          )}
        </nav>

        {busy ? (
          <div
            data-testid="m1-sidebar-busy"
            className="mx-6 mb-2 flex min-h-11 shrink-0 items-center gap-2 rounded-m1-md border border-m1-line bg-m1-surface px-2.5 md:min-h-8"
          >
            <span className="min-w-0 flex-1 truncate text-m1-sm font-medium leading-4 text-m1-ink-2">
              Replying…
            </span>
            <button
              ref={busyStopRef}
              type="button"
              data-testid="m1-sidebar-stop"
              onClick={onStop}
              className="flex min-h-11 shrink-0 items-center m1-press rounded-m1-xs px-2 text-m1-sm font-medium leading-4 text-m1-ink-2 hover:text-m1-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-m1-signal-text md:min-h-8"
            >
              Stop
            </button>
          </div>
        ) : null}

        {noticeSlot ? <div className="shrink-0">{noticeSlot}</div> : null}

        <footer className="flex w-full shrink-0 flex-col gap-1 px-6 pb-4">
          {plan === undefined ? null : (
            <button
              type="button"
              data-testid="m1-sidebar-plan"
              aria-current={plan.open ? "page" : undefined}
              onClick={(event) => plan.onOpen(event.currentTarget)}
              className={cn(
                "m1-press flex min-h-11 w-full min-w-0 items-center justify-between gap-2 rounded-m1-sm px-2 text-left text-m1-sm font-medium transition-colors duration-120 ease-m1-out focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-m1-signal-text md:min-h-8",
                plan.open
                  ? "bg-m1-signal-soft text-m1-ink"
                  : "text-m1-ink-2 hover:bg-m1-rail-hover hover:text-m1-ink"
              )}
            >
              <span className="flex max-w-[60%] min-w-0 shrink-0 items-center gap-2">
                <Sparkles
                  className={cn(
                    "h-3.5 w-3.5 shrink-0",
                    plan.attention ? "text-m1-signal-text" : "text-m1-ink-3"
                  )}
                  aria-hidden="true"
                  strokeWidth={1.75}
                />
                <span className={cn("min-w-0 truncate", plan.attention && "text-m1-signal-text")}>
                  {plan.label}
                </span>
              </span>
              <span
                className={cn(
                  "min-w-0 flex-1 whitespace-normal break-words text-right text-m1-xs font-medium",
                  plan.attention || plan.actionLabel === "Upgrade"
                    ? "text-m1-signal-text"
                    : "text-m1-ink-3"
                )}
              >
                {plan.actionLabel}
              </span>
            </button>
          )}
          <M1AccountMenu
            email={accountEmail}
            image={accountImage}
            statusTone={statusTone}
            statusLabel={statusLabel}
            statusDetail={statusDetail}
            historyMode={historyMode}
            onOpenSettings={(tab) => {
              setPeekOpen(false);
              onOpenSettings(tab);
            }}
            onOpenPlan={
              onOpenPlan === undefined
                ? undefined
                : () => {
                    setPeekOpen(false);
                    onOpenPlan(accountTriggerRef?.current ?? accountTriggerFallbackRef.current);
                  }
            }
            planLabel={planLabel}
            onOpenSecurity={
              onOpenSecurity === undefined
                ? undefined
                : () => {
                    setPeekOpen(false);
                    onOpenSecurity();
                  }
            }
            onOpenHelp={
              onOpenHelp === undefined
                ? undefined
                : () => {
                    setPeekOpen(false);
                    onOpenHelp();
                  }
            }
            onSignOut={
              onSignOut === undefined
                ? undefined
                : () => {
                    setPeekOpen(false);
                    onSignOut();
                  }
            }
            triggerRef={accountTriggerRef ?? accountTriggerFallbackRef}
            onOpenChange={setAccountMenuOpen}
            initialOpen={initialAccountMenuOpen}
          />
        </footer>
      </div>
    );
  }

  const content = settings === undefined ? renderPanel() : settingsContent;

  if (compact) {
    if (!drawer.present) return null;
    const exiting = drawer.motion === "exit";
    const entering = drawer.motion === "enter";
    return (
      <div ref={drawerRootRef} className="m1-compact-drawer fixed inset-0 z-40" {...drawer.bind}>
        <div
          role="presentation"
          onClick={onCloseDrawer}
          className={cn(
            "absolute inset-0",
            exiting
              ? "animate-out fade-out-0 fill-mode-forwards duration-180 ease-m1-drawer"
              : entering
                ? "animate-in fade-in duration-260 ease-m1-drawer"
                : undefined
          )}
          // The token carries its own alpha; a Tailwind colour would have to
          // repeat the channel triple, which is the copy DESIGN.md forbids.
          style={{ backgroundColor: "hsl(var(--m1-scrim))" }}
        />
        <aside
          ref={drawerRef}
          id="m1-sidebar"
          role="dialog"
          aria-modal="true"
          aria-label={settings === undefined ? "Thread history" : "Settings"}
          data-testid="m1-sidebar"
          data-m1-app
          onKeyDown={trapDrawerTab}
          className={cn(
            "m1-drawer absolute inset-y-0 left-0 z-10 w-[var(--m1-sidebar-w)] max-w-[calc(100vw-44px)] bg-m1-rail",
            exiting
              ? "animate-out slide-out-to-left-full fill-mode-forwards duration-180 ease-m1-drawer"
              : entering
                ? "animate-in slide-in-from-left-full duration-260 ease-m1-drawer"
                : undefined
          )}
        >
          {content}
        </aside>
      </div>
    );
  }

  // Settings needs its sections; a collapsed rail would hide the only way to
  // change tab on desktop, so the page keeps the rail open for its lifetime.
  if (collapsed && settings === undefined) {
    return (
      <div
        ref={railRef}
        id="m1-sidebar"
        data-testid="m1-sidebar"
        data-m1-app
        className={cn(
          "relative z-20 hidden h-full shrink-0 md:block",
          RAIL_WIDTH_CLASS,
          SIDEBAR_SURFACE_CLASS
        )}
        onFocusCapture={openPeek}
        onBlurCapture={handleRailBlur}
        onKeyDown={handleRailKeyDown}
      >
        <div
          data-testid="m1-sidebar-rail"
          className="flex h-full w-full flex-col items-center gap-1 pb-[var(--m1-safe-b)] pt-2"
        >
          <SidebarRailSearchButton
            ref={searchTriggerRef}
            shortcutLabel={shortcutLabel}
            onClick={() => {
              setPeekOpen(false);
              onOpenCommandPalette();
            }}
          />
          <M1IconButton
            aria-label="Open sidebar"
            aria-expanded={peekOpen}
            aria-controls={peekOpen ? PEEK_PANEL_ID : undefined}
            onClick={() => {
              setPeekOpen(false);
              onToggleCollapsed();
            }}
            className="hover:bg-m1-rail-hover hover:text-m1-ink"
          >
            <PanelLeft aria-hidden="true" strokeWidth={1.75} />
          </M1IconButton>
          <div
            data-testid="m1-sidebar-rail-footer"
            className="mt-auto flex w-full flex-col items-center gap-1"
          >
            {plan === undefined ? null : (
              <M1IconButton
                data-testid="m1-sidebar-plan"
                aria-label={`${plan.label}: ${plan.actionLabel}`}
                aria-current={plan.open ? "page" : undefined}
                title={`${plan.label} · ${plan.actionLabel}`}
                onClick={(event) => {
                  setPeekOpen(false);
                  plan.onOpen(event.currentTarget);
                }}
                className={cn(
                  "hover:bg-m1-rail-hover hover:text-m1-ink",
                  plan.attention && "text-m1-signal-text hover:text-m1-signal-text",
                  plan.open && "bg-m1-signal-soft text-m1-ink"
                )}
              >
                <Sparkles aria-hidden="true" strokeWidth={1.75} />
              </M1IconButton>
            )}
            <M1AccountMenu
              email={accountEmail}
              image={accountImage}
              statusTone={statusTone}
              statusLabel={statusLabel}
              statusDetail={statusDetail}
              historyMode={historyMode}
              rail
              onOpenSettings={(tab) => {
                setPeekOpen(false);
                onOpenSettings(tab);
              }}
              onOpenPlan={
                onOpenPlan === undefined
                  ? undefined
                  : () => {
                      setPeekOpen(false);
                      onOpenPlan(accountTriggerRef?.current ?? accountTriggerFallbackRef.current);
                    }
              }
              planLabel={planLabel}
              onOpenSecurity={
                onOpenSecurity === undefined
                  ? undefined
                  : () => {
                      setPeekOpen(false);
                      onOpenSecurity();
                    }
              }
              onOpenHelp={
                onOpenHelp === undefined
                  ? undefined
                  : () => {
                      setPeekOpen(false);
                      onOpenHelp();
                    }
              }
              onSignOut={
                onSignOut === undefined
                  ? undefined
                  : () => {
                      setPeekOpen(false);
                      onSignOut();
                    }
              }
              triggerRef={accountTriggerRef ?? accountTriggerFallbackRef}
              onOpenChange={(open) => {
                setAccountMenuOpen(open);
                if (open) setPeekOpen(false);
              }}
              initialOpen={initialAccountMenuOpen}
            />
          </div>
        </div>

        {peekOpen ? (
          // The peek is the column's second face, not a second sheet: it starts
          // flush at the collapsed rail's right hairline, spans the full
          // height, and keeps the same edge and fill ladder. The hit target
          // stays outside the rail, so opening it never moves the rail.
          <aside
            id={PEEK_PANEL_ID}
            aria-label="Thread history"
            data-testid="m1-sidebar-peek"
            className={cn(
              "m1-drawer absolute inset-y-0 left-[calc(100%_+_1px)] z-30 w-[var(--m1-sidebar-w)] max-w-[calc(100vw-44px)]",
              SIDEBAR_SURFACE_CLASS
            )}
          >
            {renderPanel(true)}
          </aside>
        ) : null}
      </div>
    );
  }

  return <SidebarRail initialWidth={initialWidth}>{content}</SidebarRail>;
}
