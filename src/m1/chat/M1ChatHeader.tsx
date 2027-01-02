/**
 * Thread header for the Quiet Instrument shell.
 *
 * One left-aligned title row: the sidebar trigger on compact screens, the
 * thread name, then one quiet context capsule (device + location) and an
 * overflow menu for thread actions. The title is never squeezed between two
 * clusters of icons, and the location no longer sits under it as a subtitle.
 */

import { useEffect, useId, useRef, useState, type RefObject } from "react";
import {
  Check,
  Copy,
  FileInput,
  Folder,
  FolderOpen,
  GitBranch,
  Menu,
  MoreHorizontal,
  ShieldCheck,
  SquarePen
} from "lucide-react";
import { cn } from "@/utils/utils";
import { M1IconButton } from "../ui/M1IconButton";
import { M1Wordmark } from "../ui/M1Wordmark";
import { useM1Copy } from "./useM1Copy";
import {
  ExecutionDeviceControl,
  type ExecutionDeviceControlProps
} from "../remoteControl/DevicePicker";
import { RemoteRunStatusLine, type RemoteRunHeaderState } from "../remoteControl/RemoteRunStatus";

export interface M1ChatHeaderProps {
  /** Conversation title shown at the left of the header, or "" for a new thread. */
  readonly title: string;
  /** Full conversation text used by the Copy action. */
  readonly transcript: string;
  readonly onOpenSidebar: () => void;
  readonly onNewChat: () => void;
  readonly busy: boolean;
  readonly compact: boolean;
  /** Whether the new-thread button belongs in this header. */
  readonly showNewChat: boolean;
  readonly sidebarTriggerRef: RefObject<HTMLButtonElement>;
  readonly filesAvailable?: boolean;
  /** Current folder or app-managed folder, or null when there is none to open. */
  readonly location?: string | null;
  /** Host alias when the thread is a remote run. */
  readonly remote?: string | null;
  readonly onOpenRules?: () => void;
  readonly rulesTriggerRef?: RefObject<HTMLButtonElement>;
  readonly onOpenLocation?: () => void;
  readonly onOpenFiles?: () => void;
  readonly filesTriggerRef?: RefObject<HTMLButtonElement>;
  /** Android document picker action; omitted where the realm has no picker. */
  readonly onOpenDeviceFile?: () => void;
  readonly branchesAvailable?: boolean;
  readonly onOpenBranches?: () => void;
  readonly branchesOpen?: boolean;
  /** The device picker that drives the chat's run target, when the shell wires one. */
  readonly executionDevice?: ExecutionDeviceControlProps | null;
  /** Live status for a run on another host, when this thread is remote-backed. */
  readonly remoteRun?: RemoteRunHeaderState | null;
  readonly writeText?: (text: string) => Promise<void>;
}

const M1_DOCUMENT_TITLE = "Cottage";
export const APP_FOLDER_LOCATION = "Cottage app folder";

function documentTitleFor(title: string): string {
  const clean = title.trim();
  return clean === "" ? M1_DOCUMENT_TITLE : `${clean} · ${M1_DOCUMENT_TITLE}`;
}

const MENU_ITEM_CLASS =
  "m1-press flex min-h-11 w-full min-w-0 items-center gap-2 rounded-m1-sm px-3 py-2 text-left text-m1-sm font-medium text-m1-ink-2 hover:bg-m1-surface-2 hover:text-m1-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-m1-signal-text focus-visible:ring-inset";

/** Fixes one quiet icon for the compact drawer trigger and menu button. */
const HEADER_ICON_BUTTON =
  "m1-press-icon relative inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-m1-sm text-m1-ink-3 transition-colors duration-120 ease-m1-out hover:bg-m1-surface-2 hover:text-m1-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-m1-signal-text focus-visible:ring-offset-2 focus-visible:ring-offset-m1-canvas disabled:cursor-not-allowed disabled:opacity-60 md:h-8 md:w-8";

export function M1ChatHeader({
  title,
  transcript,
  onOpenSidebar,
  onNewChat,
  busy,
  compact,
  showNewChat,
  sidebarTriggerRef,
  filesAvailable = false,
  location = null,
  remote = null,
  onOpenRules,
  rulesTriggerRef,
  onOpenLocation,
  onOpenFiles,
  filesTriggerRef,
  onOpenDeviceFile,
  branchesAvailable = false,
  onOpenBranches,
  branchesOpen = false,
  executionDevice = null,
  remoteRun = null,
  writeText
}: M1ChatHeaderProps) {
  const { state, copy } = useM1Copy({ writeText });
  const [moreOpen, setMoreOpen] = useState(false);
  const moreRef = useRef<HTMLDivElement>(null);
  const moreButtonRef = useRef<HTMLButtonElement>(null);
  const menuId = useId();

  const showCopy = title !== "" && !busy;
  const showBranches = branchesAvailable && onOpenBranches !== undefined && title !== "";
  const showFiles = filesAvailable && onOpenFiles !== undefined && title !== "";
  const showDeviceFile = onOpenDeviceFile !== undefined;
  const remoteAlias = remote === null ? "" : remote.trim();
  const showRules = remoteAlias !== "" && onOpenRules !== undefined;
  const showLocation =
    title !== "" && location !== null && location !== "" && onOpenLocation !== undefined;
  const appFolderLocation = showLocation && location === APP_FOLDER_LOCATION;
  const showCapsuleLocation = showLocation && !appFolderLocation;

  const deviceNotice = executionDevice?.notice ?? null;
  const showExecutionDevice =
    executionDevice !== null &&
    !(
      executionDevice.entries.length <= 1 &&
      executionDevice.currentTarget.kind === "local" &&
      deviceNotice === null
    );
  const showDeviceNotice = showExecutionDevice && deviceNotice !== null && deviceNotice !== "";
  const hasMenu = showCopy || showBranches || showFiles || showDeviceFile || showRules;
  const hasVisibleContent =
    compact ||
    title !== "" ||
    remoteRun !== null ||
    showExecutionDevice ||
    showCapsuleLocation ||
    (appFolderLocation && onOpenLocation !== undefined) ||
    hasMenu ||
    showNewChat ||
    showDeviceNotice;

  useEffect(() => {
    if (typeof document === "undefined") return;
    const previous = document.title;
    document.title = documentTitleFor(title);
    return () => {
      document.title = previous;
    };
  }, [title]);

  useEffect(() => {
    if (!moreOpen || typeof document === "undefined") return;
    const onPointerDown = (event: PointerEvent) => {
      if (moreRef.current?.contains(event.target as Node) === true) return;
      setMoreOpen(false);
    };
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      setMoreOpen(false);
      moreButtonRef.current?.focus();
    };
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [moreOpen]);

  function closeMenu(): void {
    setMoreOpen(false);
  }

  if (!hasVisibleContent) return null;

  return (
    <header className={cn("shrink-0 m1-wide:pr-2.5", title !== "" && "border-b border-m1-line")}>
      <div className="mx-auto w-full max-w-[896px] px-4 md:px-6">
        <div className="relative mx-auto flex h-14 w-full max-w-[644px] min-w-0 items-center gap-2 landscape-phone:h-12">
          {compact ? (
            <button
              ref={sidebarTriggerRef}
              type="button"
              aria-label="Open sidebar"
              onClick={onOpenSidebar}
              className={HEADER_ICON_BUTTON}
            >
              <Menu className="h-5 w-5 md:h-4 md:w-4" aria-hidden="true" />
            </button>
          ) : null}

          <div className="flex min-w-0 flex-1 flex-col gap-1">
            {title !== "" ? (
              <>
                <h1
                  title={title}
                  className="min-w-0 truncate text-left text-m1-title font-semibold leading-[1.375rem] text-m1-ink"
                >
                  {title}
                </h1>
                {remoteRun !== null ? <RemoteRunStatusLine state={remoteRun} align="left" /> : null}
              </>
            ) : (
              <>
                <M1Wordmark size="sm" className={compact ? undefined : "md:hidden"} />
                {remoteRun !== null ? <RemoteRunStatusLine state={remoteRun} align="left" /> : null}
              </>
            )}
          </div>

          <div className="flex shrink-0 items-center gap-2">
            {showExecutionDevice || showCapsuleLocation ? (
              <div
                data-testid="m1-header-capsule"
                className="flex h-11 min-w-0 items-center rounded-full border border-m1-ink bg-m1-rail text-m1-ink-2 md:h-8"
              >
                {showExecutionDevice && executionDevice !== null ? (
                  <ExecutionDeviceControl
                    {...executionDevice}
                    variant="header"
                    headerCompact={compact}
                    inlineNotice={false}
                    className="h-full min-w-0"
                  />
                ) : null}
                {showCapsuleLocation && location !== null && onOpenLocation !== undefined ? (
                  <button
                    type="button"
                    data-testid="m1-chat-location"
                    title={location}
                    aria-label={`Open files in ${location}`}
                    onClick={onOpenLocation}
                    className={cn(
                      "m1-press relative inline-flex h-full min-w-0 items-center gap-2 rounded-full px-3 text-m1-xs font-medium text-m1-ink-2 hover:bg-m1-surface hover:text-m1-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-m1-signal-text focus-visible:ring-offset-2 focus-visible:ring-offset-m1-canvas",
                      showExecutionDevice && "border-l border-m1-line"
                    )}
                  >
                    <Folder className="h-3.5 w-3.5 shrink-0 text-m1-ink-3" aria-hidden="true" />
                    <span className="hidden min-w-0 overflow-hidden text-ellipsis whitespace-nowrap [direction:rtl] lg:inline">
                      <bdi dir="ltr">{location}</bdi>
                    </span>
                  </button>
                ) : null}
              </div>
            ) : null}

            {appFolderLocation && onOpenLocation !== undefined ? (
              <button
                type="button"
                data-testid="m1-chat-location"
                title={location}
                aria-label={`Open files in ${location}`}
                onClick={onOpenLocation}
                className={HEADER_ICON_BUTTON}
              >
                <Folder className="h-5 w-5 md:h-4 md:w-4" aria-hidden="true" />
              </button>
            ) : null}

            {hasMenu ? (
              <div ref={moreRef} className="relative flex shrink-0 items-center">
                {showCopy ? (
                  <span
                    role="status"
                    aria-live="polite"
                    aria-atomic="true"
                    className={cn(
                      "absolute right-full mr-2 whitespace-nowrap text-m1-2xs leading-4 text-m1-ink-3",
                      state === "idle" && "m1-sr-only"
                    )}
                  >
                    {state === "copied" ? "Copied" : state === "error" ? "Could not copy" : ""}
                  </span>
                ) : null}
                <button
                  ref={moreButtonRef}
                  type="button"
                  data-testid="m1-open-more"
                  aria-label="More actions"
                  aria-haspopup="menu"
                  aria-expanded={moreOpen}
                  aria-controls={moreOpen ? menuId : undefined}
                  onClick={() => setMoreOpen((open) => !open)}
                  className={cn(HEADER_ICON_BUTTON, moreOpen && "bg-m1-surface-2 text-m1-ink")}
                >
                  {state === "copied" ? (
                    <Check className="m1-confirm h-5 w-5 md:h-4 md:w-4" aria-hidden="true" />
                  ) : (
                    <MoreHorizontal className="h-5 w-5 md:h-4 md:w-4" aria-hidden="true" />
                  )}
                </button>
                <div
                  id={menuId}
                  role="menu"
                  aria-label="Thread actions"
                  data-testid="m1-chat-more-menu"
                  hidden={!moreOpen}
                  aria-hidden={!moreOpen || undefined}
                  {...(!moreOpen ? { inert: "" } : {})}
                  className={cn(
                    "absolute right-0 top-[calc(100%+0.375rem)] z-50 w-60 flex-col gap-1 rounded-m1-md border-2 border-m1-ink bg-m1-surface p-2 dark:border-m1-line-strong",
                    moreOpen ? "flex" : "hidden"
                  )}
                >
                  {showCopy ? (
                    <button
                      type="button"
                      role="menuitem"
                      data-testid="m1-copy-conversation"
                      aria-label="Copy conversation"
                      onClick={() => {
                        closeMenu();
                        void copy(transcript);
                      }}
                      className={MENU_ITEM_CLASS}
                    >
                      {state === "copied" ? (
                        <Check className="m1-confirm h-4 w-4 shrink-0" aria-hidden="true" />
                      ) : (
                        <Copy className="h-4 w-4 shrink-0 text-m1-ink-3" aria-hidden="true" />
                      )}
                      <span className="min-w-0 flex-1 truncate">Copy conversation</span>
                    </button>
                  ) : null}
                  {showFiles ? (
                    <button
                      ref={filesTriggerRef}
                      type="button"
                      role="menuitem"
                      data-testid="m1-open-files"
                      aria-label="Files from this thread"
                      aria-haspopup="dialog"
                      onClick={() => {
                        closeMenu();
                        onOpenFiles?.();
                      }}
                      className={MENU_ITEM_CLASS}
                    >
                      <FolderOpen className="h-4 w-4 shrink-0 text-m1-ink-3" aria-hidden="true" />
                      <span className="min-w-0 flex-1 truncate">Open files</span>
                    </button>
                  ) : null}
                  {showDeviceFile ? (
                    <button
                      type="button"
                      role="menuitem"
                      data-testid="m1-open-device-file"
                      aria-label="Open a file from this device"
                      onClick={() => {
                        closeMenu();
                        onOpenDeviceFile?.();
                      }}
                      className={MENU_ITEM_CLASS}
                    >
                      <FileInput className="h-4 w-4 shrink-0 text-m1-ink-3" aria-hidden="true" />
                      <span className="min-w-0 flex-1 truncate">Open from device</span>
                    </button>
                  ) : null}
                  {showBranches ? (
                    <button
                      type="button"
                      role="menuitem"
                      data-testid="m1-open-branches"
                      aria-label="Versions"
                      aria-haspopup="dialog"
                      aria-expanded={branchesOpen}
                      onClick={() => {
                        closeMenu();
                        onOpenBranches?.();
                      }}
                      className={MENU_ITEM_CLASS}
                    >
                      <GitBranch className="h-4 w-4 shrink-0 text-m1-ink-3" aria-hidden="true" />
                      <span className="min-w-0 flex-1 truncate">Versions</span>
                    </button>
                  ) : null}
                  {showRules ? (
                    <button
                      ref={rulesTriggerRef}
                      type="button"
                      role="menuitem"
                      data-testid="m1-open-rules"
                      aria-label="Remote command rules"
                      aria-haspopup="dialog"
                      onClick={() => {
                        closeMenu();
                        onOpenRules?.();
                      }}
                      className={MENU_ITEM_CLASS}
                    >
                      <ShieldCheck className="h-4 w-4 shrink-0 text-m1-ink-3" aria-hidden="true" />
                      <span className="min-w-0 flex-1 truncate">Remote command rules</span>
                    </button>
                  ) : null}
                </div>
              </div>
            ) : null}

            {showNewChat ? (
              <button
                type="button"
                aria-label="New thread"
                onClick={onNewChat}
                disabled={busy}
                className={HEADER_ICON_BUTTON}
              >
                <SquarePen className="h-5 w-5 md:h-4 md:w-4" aria-hidden="true" />
              </button>
            ) : null}
          </div>
        </div>

        {showDeviceNotice ? (
          <p
            role="status"
            data-testid="m1-device-picker-notice"
            className="mx-auto w-full max-w-[644px] pb-2 text-left text-m1-2xs leading-4 text-m1-ink-3 md:pr-1"
          >
            {deviceNotice}
          </p>
        ) : null}
      </div>
    </header>
  );
}

/** Unused re-export kept for callers that still import the button wrapper. */
export { M1IconButton };
