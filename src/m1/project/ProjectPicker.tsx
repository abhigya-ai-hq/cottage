/**
 * Where a new thread runs: its project, for the target already chosen in the
 * chat header.
 *
 * Projects are account-level rows, but a project only resolves to a folder on
 * a run target through that target's own local folder or remote target. The
 * project menu therefore lists only projects saved for the draft's current
 * target: a project saved on a host is not silently run here.
 *
 * `No project` is a real choice on every valid target, never a label for it:
 * the run uses that target's app-managed folder. Invalid targets hide it.
 */

import {
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type MutableRefObject
} from "react";
import { Check, ChevronDown, Folder, FolderPlus, Plus } from "lucide-react";
import { cn } from "@/utils/utils";
import type { ProjectRecord } from "../conversationStore";
import { useBackDismiss } from "../backLayers";
import { useM1Presence } from "../motion/useM1Presence";
import { moveMenuFocus } from "../shell/menuFocus";
import { CreateProjectDialog } from "./CreateProjectDialog";

/**
 * Canonical run target in the picker's vocabulary: local, a linked host, or
 * one SSH alias (with its folder). It lets a host-targeted project stay
 * remote instead of being mistaken for a local project.
 */
export interface ProjectPickerRunTarget {
  readonly kind: "local" | "host" | "ssh" | "invalid";
  readonly key: string;
  readonly alias: string | null;
  readonly path: string | null;
  readonly label: string | null;
}

export interface ProjectPickerProps {
  /** Live projects, newest first. */
  projects: readonly ProjectRecord[];
  /** The draft's project, or null for an unfiled conversation. */
  currentProjectId: string | null;
  /** Canonical targets per project, including linked hosts and this device. */
  projectTargets?: Readonly<Record<string, ProjectPickerRunTarget>>;
  /** Canonical effective target for the draft, when known. */
  draftTarget?: ProjectPickerRunTarget | null;
  /** Per-project local folders saved on this device. */
  projectRoots?: Readonly<Record<string, string>>;
  /** True where the shell can open a native folder dialog. */
  canChooseFolder: boolean;
  /** True where the shell can create a project; absent hides the create row. */
  canCreateProject?: boolean;
  onSelectProject: (projectId: string | null) => void;
  onChooseFolder: () => void;
  /** Asks for a folder for the create dialog. */
  onPickFolder?: () => Promise<string | null>;
  /** Creates a project from the dialog; resolves to an error message or null. */
  onCreateProject?: (name: string, folder: string | null) => Promise<string | null>;
  /** A refused folder or project action, said where the choice was made. */
  notice?: string | null;
  /**
   * The selected remote target has no project yet. The tray trigger names the
   * fix (`Choose project`) instead of showing a bare `No project`.
   */
  needsProject?: boolean;
  /** The project trigger element, when a surface opened from this menu returns focus to it. */
  triggerRef?: MutableRefObject<HTMLButtonElement | null>;
  /** Story and test seam: the project menu is open on the first paint. */
  initialOpen?: boolean;
  /**
   * Where the picker lives: the default field, the tray under the composer, or
   * the compact project control in the composer toolbar. Both tray and compact
   * menus open upward from the console.
   */
  variant?: "default" | "tray" | "compact";
}

const MENU_ITEM_CLASS =
  "m1-press flex min-h-11 w-full min-w-0 items-center gap-2 rounded-m1-xs px-2.5 py-2 text-left text-m1-sm font-medium text-m1-ink-2 hover:bg-m1-surface-2 hover:text-m1-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-m1-signal-text md:min-h-8";

const SELECTED_ITEM_CLASS =
  "bg-m1-signal-soft text-m1-ink hover:bg-m1-signal-soft active:bg-m1-signal-soft";

const PILL_CLASS =
  "m1-press relative inline-flex h-8 max-w-full items-center gap-1.5 rounded-full border border-m1-line bg-m1-surface px-3 text-m1-sm font-medium text-m1-ink-2 after:absolute after:inset-x-0 after:-inset-y-1.5 after:content-[''] hover:bg-m1-surface-2 hover:text-m1-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-m1-signal-text";

// Follows the toolbar row's scale: a 44px touch target on coarse pointers and
// narrow widths, shrinking to the 28px visual row on a fine pointer with the
// same vertical hit slop as the model picker.
const COMPACT_TRIGGER_CLASS =
  "m1-press relative inline-flex h-11 min-w-11 max-w-full shrink items-center justify-center gap-1 rounded-m1-sm bg-transparent px-1 text-m1-sm font-medium text-m1-ink-3 transition-[background-color,color,transform] duration-120 ease-m1-out hover:bg-m1-surface-2 hover:text-m1-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-m1-signal-text focus-visible:ring-offset-2 focus-visible:ring-offset-m1-surface active:scale-[0.98] [@media(pointer:fine)]:h-7 [@media(pointer:fine)]:min-w-7 [@media(pointer:fine)]:after:absolute [@media(pointer:fine)]:after:inset-x-0 [@media(pointer:fine)]:after:-inset-y-2 [@media(pointer:fine)]:after:content-['']";

const MENU_CLASS =
  "m1-popover m1-scroll absolute bottom-[calc(100%+0.5rem)] left-0 z-30 max-h-[min(24rem,70vh)] min-w-[15rem] max-w-[min(22rem,calc(100vw-2rem))] origin-bottom-left overflow-y-auto rounded-m1-lg border border-m1-line bg-m1-surface p-1";

const TRAY_TRIGGER_CLASS =
  "m1-press relative inline-flex h-11 min-w-0 flex-1 items-center gap-2 rounded-m1-sm px-2.5 text-m1-xs font-semibold text-m1-ink-2 after:absolute after:inset-0 after:content-[''] hover:bg-m1-surface hover:text-m1-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-m1-signal-text focus-visible:ring-offset-2 focus-visible:ring-offset-m1-surface-2 md:h-8";

const TRAY_MENU_CLASS =
  "m1-popover m1-scroll absolute bottom-[calc(100%+0.5rem)] left-0 z-30 w-[min(18.75rem,calc(100vw-2rem))] origin-bottom-left overflow-y-auto rounded-m1-lg border-2 border-m1-ink bg-m1-surface p-2 dark:border-m1-line-strong";

const TRAY_ITEM_CLASS =
  "m1-press flex min-h-12 w-full min-w-0 items-center gap-2.5 rounded-m1-sm px-2 py-2 text-left text-m1-sm font-medium text-m1-ink-2 hover:bg-m1-surface-2 hover:text-m1-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-m1-signal-text md:min-h-12";

const TRAY_SELECTED_ITEM_CLASS = "bg-m1-user text-m1-ink hover:bg-m1-user active:bg-m1-user";

const TRAY_ACTION_CLASS =
  "m1-press flex min-h-11 w-full min-w-0 items-center gap-2.5 rounded-m1-sm px-2 py-1.5 text-left text-m1-xs font-semibold text-m1-warning hover:bg-m1-user focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-m1-signal-text md:min-h-10";

const QUIET = "px-2 py-1.5 text-m1-xs leading-5 text-m1-ink-3";

function focusSelectedRow(menu: HTMLDivElement | null): void {
  if (menu === null) return;
  const target =
    menu.querySelector<HTMLButtonElement>('button[aria-checked="true"]') ??
    menu.querySelector<HTMLButtonElement>("button");
  target?.focus();
}

export function ProjectPicker({
  projects,
  currentProjectId,
  projectTargets,
  draftTarget = null,
  projectRoots = {},
  canChooseFolder,
  canCreateProject = false,
  onSelectProject,
  onChooseFolder,
  onPickFolder,
  onCreateProject,
  notice = null,
  needsProject = false,
  triggerRef,
  initialOpen = false,
  variant = "default"
}: ProjectPickerProps) {
  const tray = variant === "tray";
  const compact = variant === "compact";
  const [menu, setMenu] = useState<"project" | null>(initialOpen ? "project" : null);
  const {
    mounted: menuMounted,
    exiting: menuExiting,
    reopened: menuReopened
  } = useM1Presence(menu !== null, 120);
  const [creating, setCreating] = useState(false);
  const [trayLeft, setTrayLeft] = useState(0);
  const rootRef = useRef<HTMLDivElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const ownTriggerRef = useRef<HTMLButtonElement | null>(null);
  const trigger = triggerRef ?? ownTriggerRef;
  const menuId = useId();

  const current = projects.find((project) => project.id === currentProjectId) ?? null;
  const draftKind = draftTarget?.kind ?? "local";
  const draftIsLocal = draftKind === "local";
  const needsProjectActive = needsProject && current === null && !draftIsLocal;
  const projectLabel = current?.name ?? (needsProjectActive ? "Choose project" : "No project");
  const targetName =
    draftTarget === null
      ? "this device"
      : draftTarget.kind === "local"
        ? "this device"
        : draftTarget.kind === "invalid"
          ? "unavailable device"
          : (draftTarget.label ?? draftTarget.alias ?? "remote host");

  const availableProjects = projects.filter((project) => {
    const target = projectTargets?.[project.id];
    if (draftKind === "invalid") return false;
    if (draftKind === "local") {
      return target === undefined ? true : target.kind === "local";
    }
    if (target === undefined) return false;
    if (draftKind === "host") {
      return target.kind === "host" && target.key === draftTarget?.key;
    }
    return (
      target.kind === "ssh" &&
      (target.key === draftTarget?.key ||
        (draftTarget?.alias !== null &&
          draftTarget?.alias !== undefined &&
          target.alias === draftTarget.alias))
    );
  });

  useEffect(() => {
    if (menu !== "project" || !menuMounted) return;
    focusSelectedRow(menuRef.current);
  }, [current?.id, menu, menuMounted]);

  useEffect(() => {
    if (!menuExiting || typeof document === "undefined") return;
    const active = document.activeElement;
    if (active instanceof HTMLElement && menuRef.current?.contains(active)) active.blur();
  }, [menuExiting]);

  useLayoutEffect(() => {
    if ((!tray && !compact) || menu === null || typeof window === "undefined") return;
    function placeMenu(): void {
      const anchor = rootRef.current?.closest<HTMLElement>(
        '[data-testid="m1-start-console"], [data-testid="m1-thread-console"]'
      );
      const triggerEl = trigger.current;
      const menuEl = menuRef.current;
      if (!anchor || !triggerEl || !menuEl) return;
      const anchorRect = anchor.getBoundingClientRect();
      const triggerRect = triggerEl.getBoundingClientRect();
      const menuWidth = menuEl.getBoundingClientRect().width;
      const maxLeft = compact
        ? Math.max(0, anchorRect.width - menuWidth)
        : window.innerWidth - menuWidth - 8 - anchorRect.left;
      const next = Math.max(0, Math.min(triggerRect.left - anchorRect.left, maxLeft));
      setTrayLeft(Math.round(next));
    }
    placeMenu();
    window.addEventListener("resize", placeMenu);
    return () => window.removeEventListener("resize", placeMenu);
  }, [menu, tray, compact]);

  function close(restoreFocus = true): void {
    setMenu(null);
    if (restoreFocus) trigger.current?.focus();
  }

  function chooseProject(projectId: string | null): void {
    if (menu === null) return;
    setMenu(null);
    onSelectProject(projectId);
    trigger.current?.focus();
  }

  function chooseFolder(): void {
    if (menu === null) return;
    setMenu(null);
    onChooseFolder();
  }

  useBackDismiss(menu !== null, () => close());

  useEffect(() => {
    if (menu === null || typeof document === "undefined") return;
    const onPointerDown = (event: MouseEvent) => {
      if (rootRef.current?.contains(event.target as Node) === true) return;
      setMenu(null);
    };
    document.addEventListener("mousedown", onPointerDown);
    return () => document.removeEventListener("mousedown", onPointerDown);
  }, [menu]);

  function onMenuKeyDown(event: KeyboardEvent<HTMLDivElement>): void {
    if (menu === null) return;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      close();
      return;
    }
    if (event.key === "Tab") {
      close();
      return;
    }
    moveMenuFocus(event);
  }

  function onTriggerKeyDown(event: KeyboardEvent<HTMLButtonElement>): void {
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    event.preventDefault();
    if (menu !== "project") setMenu("project");
  }

  const menuMotion =
    menu !== null
      ? !menuReopened &&
        "animate-in fade-in-0 zoom-in-95 duration-180 ease-m1-out motion-reduce:animate-none"
      : "pointer-events-none animate-out fade-out-0 zoom-out-95 fill-mode-forwards duration-120 ease-m1-out motion-reduce:animate-none";

  const hasCreateActions =
    (canCreateProject && onCreateProject !== undefined) || (draftIsLocal && canChooseFolder);

  return (
    <div
      ref={rootRef}
      data-testid="m1-project-picker"
      data-variant={variant}
      className={
        tray
          ? "flex min-w-0 flex-1 items-center"
          : compact
            ? "flex min-w-0 max-w-full flex-col gap-1"
            : "flex flex-col gap-2"
      }
    >
      {notice === null ? null : (
        <p
          role="status"
          data-testid="m1-project-picker-notice"
          className="text-m1-sm leading-5 text-m1-ink-3"
        >
          {notice}
        </p>
      )}

      <div
        className={
          tray
            ? "flex min-w-0 flex-1 items-center"
            : compact
              ? "flex min-w-0 max-w-full items-center"
              : "relative flex flex-wrap items-center gap-2"
        }
      >
        <button
          ref={trigger}
          type="button"
          data-testid="m1-project-picker-trigger"
          data-needs-project={needsProjectActive ? "true" : undefined}
          aria-haspopup="menu"
          aria-expanded={menu === "project"}
          aria-controls={menu === "project" ? menuId : undefined}
          aria-label={
            needsProjectActive
              ? `Choose a project to run on ${targetName}.`
              : `Project for this thread: ${projectLabel}`
          }
          title={needsProjectActive ? `Choose a project to run on ${targetName}.` : projectLabel}
          onClick={() => (menu === "project" ? close() : setMenu("project"))}
          onKeyDown={onTriggerKeyDown}
          className={cn(
            tray ? TRAY_TRIGGER_CLASS : compact ? COMPACT_TRIGGER_CLASS : PILL_CLASS,
            needsProjectActive && "text-m1-warning hover:text-m1-warning"
          )}
        >
          <Folder
            className={tray ? "h-4 w-4 shrink-0" : "h-3.5 w-3.5 shrink-0"}
            aria-hidden="true"
            strokeWidth={tray ? 1.5 : 1.75}
          />
          {tray || compact ? null : (
            <span className="shrink-0 text-m1-2xs font-semibold uppercase tracking-wide text-m1-ink-3">
              Project
            </span>
          )}
          {compact && !needsProjectActive && current === null ? null : (
            <span
              className={
                tray
                  ? "min-w-0 flex-1 truncate text-left"
                  : compact
                    ? "min-w-0 max-w-[7rem] truncate"
                    : "min-w-0 max-w-[12rem] truncate"
              }
            >
              {projectLabel}
            </span>
          )}
          {compact && !needsProjectActive && current === null ? null : (
            <ChevronDown
              className={cn(
                "shrink-0 transition-transform duration-120 ease-m1-out",
                tray ? "h-3 w-3" : "h-3.5 w-3.5",
                needsProjectActive && "text-m1-ink-3",
                menu === "project" && "rotate-180"
              )}
              aria-hidden="true"
              strokeWidth={tray ? 2 : 1.75}
            />
          )}
        </button>

        {menuMounted ? (
          <div
            ref={menuRef}
            id={menuId}
            role="menu"
            aria-label="Project for this thread"
            data-testid="m1-project-picker-menu"
            data-state={menu !== null ? "open" : "closed"}
            aria-hidden={menuExiting || undefined}
            {...(menuExiting ? { inert: "" } : {})}
            onKeyDown={onMenuKeyDown}
            style={tray || compact ? { left: trayLeft } : undefined}
            className={cn(tray ? TRAY_MENU_CLASS : MENU_CLASS, menuMotion)}
          >
            {tray ? (
              <p className="flex items-center gap-1.5 px-2 pb-1.5 pt-0.5 text-m1-2xs font-semibold uppercase tracking-wide text-m1-warning">
                <span
                  aria-hidden="true"
                  className="h-1.5 w-1.5 shrink-0 rounded-full bg-m1-warning"
                />
                Work in
              </p>
            ) : null}
            {draftKind !== "invalid" ? (
              <button
                type="button"
                role="menuitemradio"
                aria-checked={current === null}
                onClick={() => chooseProject(null)}
                className={cn(
                  tray ? TRAY_ITEM_CLASS : MENU_ITEM_CLASS,
                  current === null && (tray ? TRAY_SELECTED_ITEM_CLASS : SELECTED_ITEM_CLASS)
                )}
              >
                <span
                  aria-hidden="true"
                  className={cn(
                    "flex shrink-0 items-center justify-center",
                    tray
                      ? cn(
                          "h-8 w-8 rounded-m1-sm bg-m1-user text-m1-warning",
                          current === null && "bg-m1-surface"
                        )
                      : "contents"
                  )}
                >
                  <Folder
                    className={tray ? "h-4 w-4" : "h-3.5 w-3.5"}
                    aria-hidden="true"
                    strokeWidth={tray ? 1.5 : 1.75}
                  />
                </span>
                <span className="flex min-w-0 flex-1 flex-col">
                  <span className={cn("truncate", tray && "text-m1-ink")}>No project</span>
                  <span
                    className={cn(
                      "truncate font-normal text-m1-ink-3",
                      tray ? "text-m1-2xs leading-4" : "text-m1-xs leading-5"
                    )}
                  >
                    {draftIsLocal ? "App-managed folder" : `App-managed folder on ${targetName}`}
                  </span>
                </span>
                {tray ? (
                  <span
                    aria-hidden="true"
                    className={cn(
                      "flex h-5 w-5 shrink-0 items-center justify-center rounded-full border",
                      current === null
                        ? "border-m1-warning bg-m1-warning text-m1-on-signal"
                        : "border-m1-line bg-m1-surface"
                    )}
                  >
                    {current === null ? <Check className="h-3 w-3" strokeWidth={2.2} /> : null}
                  </span>
                ) : current === null ? (
                  <Check className="h-3.5 w-3.5 shrink-0" aria-hidden="true" strokeWidth={2} />
                ) : null}
              </button>
            ) : null}

            {draftKind !== "invalid" && availableProjects.length > 0 ? (
              <div className="py-1" aria-hidden="true">
                <div role="separator" className="h-px bg-m1-line" />
              </div>
            ) : null}

            {availableProjects.length === 0 ? (
              <p className={QUIET}>
                {draftIsLocal
                  ? "No projects on this device yet."
                  : `No projects on ${targetName} yet.`}
              </p>
            ) : (
              availableProjects.map((project) => {
                const selected = project.id === current?.id;
                const canonicalTarget = projectTargets?.[project.id];
                const meta =
                  canonicalTarget !== undefined
                    ? canonicalTarget.kind === "ssh"
                      ? (canonicalTarget.path ?? "")
                      : canonicalTarget.kind === "host"
                        ? (canonicalTarget.label ?? "Remote host")
                        : canonicalTarget.kind === "invalid"
                          ? "Unavailable device"
                          : (projectRoots[project.id] ?? "App-managed folder")
                    : (projectRoots[project.id] ?? "App-managed folder");
                return (
                  <button
                    key={project.id}
                    type="button"
                    role="menuitemradio"
                    aria-checked={selected}
                    onClick={() => chooseProject(project.id)}
                    title={project.name}
                    className={cn(
                      tray ? TRAY_ITEM_CLASS : MENU_ITEM_CLASS,
                      selected && (tray ? TRAY_SELECTED_ITEM_CLASS : SELECTED_ITEM_CLASS)
                    )}
                  >
                    <span
                      aria-hidden="true"
                      className={cn(
                        "flex shrink-0 items-center justify-center",
                        tray
                          ? cn(
                              "h-8 w-8 rounded-m1-sm bg-m1-user text-m1-warning",
                              selected && "bg-m1-surface"
                            )
                          : "contents"
                      )}
                    >
                      <Folder
                        className={tray ? "h-4 w-4" : "h-3.5 w-3.5"}
                        aria-hidden="true"
                        strokeWidth={tray ? 1.5 : 1.75}
                      />
                    </span>
                    <span className="flex min-w-0 flex-1 flex-col">
                      <span className={cn("truncate", tray && "text-m1-ink")}>{project.name}</span>
                      <span
                        className={cn(
                          "truncate font-normal text-m1-ink-3",
                          tray ? "text-m1-2xs leading-4" : "text-m1-xs leading-5"
                        )}
                        title={meta}
                      >
                        {meta}
                      </span>
                    </span>
                    {tray ? (
                      <span
                        aria-hidden="true"
                        className={cn(
                          "flex h-5 w-5 shrink-0 items-center justify-center rounded-full border",
                          selected
                            ? "border-m1-warning bg-m1-warning text-m1-on-signal"
                            : "border-m1-line bg-m1-surface"
                        )}
                      >
                        {selected ? <Check className="h-3 w-3" strokeWidth={2.2} /> : null}
                      </span>
                    ) : selected ? (
                      <Check className="h-3.5 w-3.5 shrink-0" aria-hidden="true" strokeWidth={2} />
                    ) : null}
                  </button>
                );
              })
            )}

            {hasCreateActions ? (
              <div
                className={
                  tray
                    ? "mt-1 flex flex-col gap-0.5 border-t border-m1-line pt-1.5"
                    : "mt-1 border-t border-m1-line pt-1"
                }
              >
                {canCreateProject && onCreateProject !== undefined ? (
                  <button
                    type="button"
                    role="menuitem"
                    data-testid="m1-project-picker-create"
                    onClick={() => {
                      if (menu === null) return;
                      setMenu(null);
                      setCreating(true);
                    }}
                    className={tray ? TRAY_ACTION_CLASS : MENU_ITEM_CLASS}
                  >
                    {tray ? (
                      <span
                        aria-hidden="true"
                        className="flex h-8 w-8 shrink-0 items-center justify-center"
                      >
                        <Plus className="h-4 w-4" strokeWidth={1.8} />
                      </span>
                    ) : (
                      <Plus
                        className="h-3.5 w-3.5 shrink-0"
                        aria-hidden="true"
                        strokeWidth={1.75}
                      />
                    )}
                    <span className="flex min-w-0 flex-1 flex-col">
                      <span className="truncate">New project…</span>
                      <span
                        className={cn(
                          "truncate font-normal text-m1-ink-3",
                          tray ? "text-m1-2xs leading-4" : "text-m1-xs leading-5"
                        )}
                      >
                        On {targetName}
                      </span>
                    </span>
                  </button>
                ) : null}

                {draftIsLocal && canChooseFolder ? (
                  <button
                    type="button"
                    role="menuitem"
                    data-testid="m1-project-picker-open-folder"
                    onClick={chooseFolder}
                    className={tray ? TRAY_ACTION_CLASS : MENU_ITEM_CLASS}
                  >
                    {tray ? (
                      <span
                        aria-hidden="true"
                        className="flex h-8 w-8 shrink-0 items-center justify-center"
                      >
                        <FolderPlus className="h-4 w-4" strokeWidth={1.7} />
                      </span>
                    ) : (
                      <FolderPlus
                        className="h-3.5 w-3.5 shrink-0"
                        aria-hidden="true"
                        strokeWidth={1.75}
                      />
                    )}
                    <span className="min-w-0 flex-1 truncate">Open folder as project…</span>
                  </button>
                ) : null}
              </div>
            ) : null}
          </div>
        ) : null}
      </div>

      {canCreateProject && onCreateProject !== undefined ? (
        <CreateProjectDialog
          open={creating}
          onOpenChange={setCreating}
          canChooseFolder={canChooseFolder}
          onPickFolder={onPickFolder}
          remoteAlias={draftKind === "ssh" ? (draftTarget?.alias ?? null) : null}
          remoteHostName={draftKind === "host" ? targetName : null}
          onCreate={onCreateProject}
          returnFocusRef={trigger}
        />
      ) : null}
    </div>
  );
}
