/**
 * Execution-device picker for a chat.
 *
 * Shows the current target and opens a listbox of linked devices, nesting each
 * desktop host's SSH aliases beneath it. Offline or incapable entries stay in
 * the list with a visible reason and cannot be chosen. The control follows the
 * existing model picker's interaction model: one trigger, arrows/Home/End
 * roving focus, Escape and outside pointer close, and a notice when a save
 * fails. The header variant is a compact pill with a right-anchored list below
 * the header; the original toolbar variant remains available upward.
 */

import {
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type KeyboardEvent
} from "react";
import { Check, ChevronDown, ChevronRight, Server } from "lucide-react";
import { cn } from "@/utils/utils";
import { getPlatformType } from "@/utils/platform";
import { DeviceIcon } from "../DeviceIcon";
import { deviceFormFactorFor, type DeviceFormFactor } from "../deviceFormFactor";
import { getSshReadyKeys, subscribeSshReadiness } from "../hosts/sshReadiness";
import { useM1Presence } from "../motion/useM1Presence";
import {
  currentExecutionEntry,
  executionEntryBlocker,
  executionTargetKey,
  type ExecutionDeviceEntry,
  type ExecutionTarget
} from "./deviceModel";

export const DEVICE_LIST_LABEL = "Execution devices";
export const DEVICE_SWITCH_FAILED =
  "Couldn't switch devices. The thread still targets the previous device.";

export interface ExecutionDeviceControlProps {
  readonly entries: readonly ExecutionDeviceEntry[];
  readonly currentTarget: ExecutionTarget;
  /** Saves the selection; rejects when persistence fails. */
  readonly onSelect: (entry: ExecutionDeviceEntry) => Promise<void> | void;
  readonly disabled?: boolean;
  readonly disabledReason?: string;
  /** Controls the whole picker while a reply is in flight, independent of entries. */
  readonly busy?: boolean;
  /** Shown under the trigger after a mid-chat switch. */
  readonly notice?: string | null;
  /** Fixture seam: open the list on first render. */
  readonly defaultOpen?: boolean;
  readonly className?: string;
  /**
   * `toolbar` is the original upward-opening control. `header` draws a compact
   * pill for the chat header and opens a right-anchored list below the header.
   */
  readonly variant?: "toolbar" | "header" | "tray";
  /** Header variant only: keep the pill narrower in the compact header. */
  readonly headerCompact?: boolean;
  /** The header places the switch/blocker notice beneath its own row. */
  readonly inlineNotice?: boolean;
  /** Opens the Hosts destination from the bottom of the list. */
  readonly onOpenHosts?: () => void;
}

function entryStatusLabel(entry: ExecutionDeviceEntry): string | null {
  if (entry.chatOnly) return "Chat only";
  if (!entry.online) return "Offline";
  if (!entry.available) return "Unavailable";
  return null;
}

function entryTitle(entry: ExecutionDeviceEntry): string {
  if (entry.disabledReason !== null) return `${entry.label} — ${entry.disabledReason}`;
  if (entry.kind === "ssh") return `${entry.label} — SSH host`;
  return entry.label;
}

function entryFormFactor(entry: ExecutionDeviceEntry | null): DeviceFormFactor {
  if (entry === null) return "desktop";
  return deviceFormFactorFor({
    kind: entry.kind,
    label: entry.label,
    platform: entry.kind === "local" ? getPlatformType() : entry.platform
  });
}

function statusDotClass(entry: ExecutionDeviceEntry | null, available: boolean): string {
  if (entry === null || !available) return "bg-m1-ink-3/60";
  if (entry.chatOnly) return "bg-m1-warning";
  if (!entry.online) return "bg-m1-ink-3/60";
  return entry.available ? "bg-m1-success" : "bg-m1-warning";
}

function entryAriaLabel(entry: ExecutionDeviceEntry, isCurrent: boolean): string {
  const parts = [entry.label];
  if (entry.local) parts.push("this device");
  if (entry.kind === "ssh") parts.push("SSH target");
  if (!entry.online) parts.push("offline");
  if (entry.chatOnly) parts.push("chat only");
  if (entry.disabledReason !== null) parts.push(entry.disabledReason);
  if (isCurrent) parts.push("current execution device");
  return parts.join(", ");
}

export function DevicePicker({
  entries,
  currentTarget,
  onSelect,
  disabled = false,
  disabledReason,
  busy = false,
  notice = null,
  defaultOpen = false,
  className,
  variant = "toolbar",
  headerCompact = false,
  inlineNotice = true,
  onOpenHosts
}: ExecutionDeviceControlProps) {
  const header = variant === "header";
  const tray = variant === "tray";
  const capsule = header || tray;
  const [open, setOpen] = useState(defaultOpen);
  const { mounted, exiting } = useM1Presence(open, 120);
  const [pendingKey, setPendingKey] = useState<string | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const [activeIndex, setActiveIndex] = useState(0);
  const [panelLeft, setPanelLeft] = useState(0);
  const [panelShift, setPanelShift] = useState(0);
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const optionRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const listId = useId();

  const targetKey = executionTargetKey(currentTarget);
  const readyKeys = useSyncExternalStore(subscribeSshReadiness, getSshReadyKeys, getSshReadyKeys);
  // Only hosts that have been set up belong in the picker. Public SSH config
  // aliases stay on the Hosts page until their helper is installed; the current
  // target stays visible so the trigger can still name it.
  const visibleEntries = entries.filter(
    (entry) => entry.kind !== "ssh" || readyKeys.has(entry.key) || entry.key === targetKey
  );
  const current = currentExecutionEntry(entries, currentTarget);
  const currentLabel =
    current?.label ??
    (currentTarget.kind === "local"
      ? "This device"
      : currentTarget.kind === "invalid"
        ? "Unavailable device"
        : targetKey);
  const selectedIndex = visibleEntries.findIndex((entry) => entry.key === targetKey);
  const selectable = visibleEntries.map((entry, index) => (entry.available ? index : -1));
  const selectableIndices = selectable.filter((index) => index >= 0);
  const firstSelectable = selectableIndices[0] ?? 0;
  const locked = disabled || busy || pendingKey !== null;
  // The tray pill carries the current target's state itself, so the console can
  // stay free of prose lines. Only the tray variant changes shape.
  const trayStatus = tray
    ? current === null
      ? currentTarget.kind === "local"
        ? null
        : "Unavailable"
      : entryStatusLabel(current)
    : null;
  const trayReason = tray ? (notice ?? executionEntryBlocker(current, currentTarget)) : null;
  const trayStatusDetail =
    trayStatus === null
      ? null
      : `${trayStatus.toLowerCase()}${
          trayReason === null || trayReason.toLowerCase().startsWith(trayStatus.toLowerCase())
            ? ""
            : `. ${trayReason.endsWith(".") ? trayReason : `${trayReason}.`}`
        }`;
  const triggerAriaLabel =
    trayStatusDetail === null
      ? `Run on ${currentLabel}. Change device.`
      : `Run on ${currentLabel}, ${trayStatusDetail}${trayStatusDetail.endsWith(".") ? "" : "."} Change device.`;
  const triggerTitle =
    disabled && disabledReason !== undefined
      ? disabledReason
      : tray && trayStatus !== null && trayReason !== null
        ? trayReason
        : `Run on ${currentLabel}`;

  useEffect(() => {
    if (!open || typeof document === "undefined") return;

    function closeOnOutsidePointer(event: PointerEvent): void {
      if (rootRef.current?.contains(event.target as Node)) return;
      setFailure(null);
      setOpen(false);
    }

    document.addEventListener("pointerdown", closeOnOutsidePointer);
    return () => document.removeEventListener("pointerdown", closeOnOutsidePointer);
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const entry = visibleEntries[activeIndex];
    if (entry !== undefined && entry.available) optionRefs.current[activeIndex]?.focus();
  }, [activeIndex, open, visibleEntries]);

  useLayoutEffect(() => {
    if (!open || typeof document === "undefined" || typeof window === "undefined") return;

    function placeList(): void {
      const root = rootRef.current;
      const trigger = triggerRef.current;
      const panel = panelRef.current;
      if (root === null || trigger === null) return;

      if (header) {
        if (panel === null) return;
        const rootRect = root.getBoundingClientRect();
        const panelWidth = panel.getBoundingClientRect().width;
        // Align to the chip's right edge, then nudge right when the list would
        // cross the viewport's left gutter on a narrow phone.
        const alignedLeft = rootRect.right - panelWidth;
        const shift = Math.max(0, 8 - alignedLeft);
        setPanelShift(shift);
        return;
      }

      if (tray) {
        const anchor = root.closest<HTMLElement>(
          '[data-testid="m1-start-console"], [data-testid="m1-thread-console"]'
        );
        if (!anchor || panel === null) return;
        const anchorRect = anchor.getBoundingClientRect();
        const triggerRect = trigger.getBoundingClientRect();
        const panelWidth = panel.getBoundingClientRect().width;
        const maxLeft = window.innerWidth - panelWidth - 8 - anchorRect.left;
        const next = Math.max(0, Math.min(triggerRect.left - anchorRect.left, maxLeft));
        setPanelShift(Math.round(next));
        return;
      }

      const form = trigger.closest("form");
      if (!form) return;
      const triggerRect = trigger.getBoundingClientRect();
      const formRect = form.getBoundingClientRect();
      const listWidth = panel?.getBoundingClientRect().width ?? formRect.width;
      const offset = triggerRect.left - formRect.left;
      setPanelLeft(Math.max(0, Math.min(offset, formRect.width - listWidth)));
    }

    placeList();
    window.addEventListener("resize", placeList);
    return () => window.removeEventListener("resize", placeList);
  }, [header, tray, mounted, open]);

  // An exiting panel is a visual ghost and leaves the accessibility tree.
  useEffect(() => {
    const panel = panelRef.current;
    if (panel === null) return;
    if (open) {
      panel.removeAttribute("inert");
      return;
    }
    panel.setAttribute("inert", "");
  }, [mounted, open]);

  function closeAndFocus(): void {
    setFailure(null);
    setOpen(false);
    triggerRef.current?.focus();
  }

  function openChanged(next: boolean): void {
    if (!next) {
      closeAndFocus();
      return;
    }
    setFailure(null);
    setActiveIndex(selectedIndex >= 0 ? selectedIndex : firstSelectable);
    setOpen(true);
  }

  async function choose(entry: ExecutionDeviceEntry): Promise<void> {
    if (!open || locked) return;
    if (!entry.available) return;
    if (entry.key === targetKey) {
      closeAndFocus();
      return;
    }
    setPendingKey(entry.key);
    setFailure(null);
    try {
      await onSelect(entry);
      setOpen(false);
      triggerRef.current?.focus();
    } catch {
      setFailure(DEVICE_SWITCH_FAILED);
    } finally {
      setPendingKey(null);
    }
  }

  function moveActive(currentIndex: number, direction: 1 | -1): number {
    if (selectableIndices.length === 0) return currentIndex;
    const position = selectableIndices.indexOf(currentIndex);
    if (position === -1)
      return direction === 1
        ? selectableIndices[0]!
        : selectableIndices[selectableIndices.length - 1]!;
    const nextPosition =
      (position + direction + selectableIndices.length) % selectableIndices.length;
    return selectableIndices[nextPosition]!;
  }

  function onListKeyDown(event: KeyboardEvent<HTMLDivElement>): void {
    if (!open) return;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      closeAndFocus();
      return;
    }
    if (event.key === "Tab") {
      closeAndFocus();
      return;
    }
    if (
      event.key !== "ArrowDown" &&
      event.key !== "ArrowUp" &&
      event.key !== "Home" &&
      event.key !== "End"
    ) {
      return;
    }
    if (visibleEntries.length === 0) return;
    event.preventDefault();
    if (event.key === "Home") {
      setActiveIndex(firstSelectable);
      return;
    }
    if (event.key === "End") {
      setActiveIndex(selectableIndices[selectableIndices.length - 1] ?? 0);
      return;
    }
    setActiveIndex((index) => moveActive(index, event.key === "ArrowDown" ? 1 : -1));
  }

  return (
    <div
      ref={rootRef}
      data-testid="m1-device-picker"
      data-variant={variant}
      className={cn(
        header
          ? "relative inline-flex min-w-0 items-center"
          : tray
            ? "flex min-w-0 flex-1 items-center"
            : "inline-flex flex-col items-start",
        className
      )}
    >
      <div
        className={cn(
          capsule
            ? "flex h-[calc(100%+2px)] min-w-0 items-center"
            : "inline-flex shrink-0 items-center",
          tray && "flex-1",
          !capsule && "h-11 min-w-11 [@media(pointer:fine)]:h-7"
        )}
      >
        <button
          ref={triggerRef}
          type="button"
          data-testid="m1-device-picker-trigger"
          data-current-key={targetKey}
          data-status={tray && trayStatus !== null ? trayStatus.toLowerCase() : undefined}
          aria-label={triggerAriaLabel}
          aria-haspopup="listbox"
          aria-expanded={open}
          aria-controls={open ? listId : undefined}
          aria-busy={pendingKey !== null}
          title={triggerTitle}
          disabled={disabled}
          onClick={() => openChanged(!open)}
          onKeyDown={(event) => {
            if (event.key === "Escape" && open) {
              event.preventDefault();
              event.stopPropagation();
              closeAndFocus();
              return;
            }
            if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
            event.preventDefault();
            if (!open) openChanged(true);
            setActiveIndex(
              event.key === "ArrowDown"
                ? firstSelectable
                : (selectableIndices[selectableIndices.length - 1] ?? 0)
            );
          }}
          className={cn(
            header
              ? cn(
                  "m1-press relative inline-flex h-full min-w-0 items-center gap-1.5 rounded-full border-y border-transparent bg-clip-padding px-2.5 text-m1-xs font-medium transition-colors duration-120 ease-m1-out after:absolute after:inset-0 after:content-[''] hover:bg-m1-surface hover:text-m1-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-m1-signal-text focus-visible:ring-offset-2 focus-visible:ring-offset-m1-surface disabled:cursor-not-allowed disabled:opacity-60",
                  headerCompact ? "max-w-[11rem]" : "max-w-[13rem]",
                  "text-m1-ink-2",
                  open && "bg-m1-surface text-m1-ink"
                )
              : tray
                ? cn(
                    "m1-press relative inline-flex h-11 min-w-0 flex-1 items-center gap-2 rounded-m1-sm px-2.5 text-m1-xs font-semibold transition-colors duration-120 ease-m1-out after:absolute after:inset-0 after:content-[''] hover:bg-m1-surface hover:text-m1-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-m1-signal-text focus-visible:ring-offset-2 focus-visible:ring-offset-m1-surface-2 disabled:cursor-not-allowed disabled:opacity-60 md:h-8",
                    "text-m1-ink-2",
                    open && "bg-m1-surface text-m1-ink"
                  )
                : "relative inline-flex h-full min-w-11 items-center gap-2 rounded-m1-sm bg-transparent px-2 text-m1-sm font-medium text-m1-ink-2 transition-[background-color,color,transform] duration-120 ease-m1-out hover:bg-m1-surface-2 hover:text-m1-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-m1-signal-text focus-visible:ring-offset-2 focus-visible:ring-offset-m1-surface disabled:cursor-not-allowed disabled:text-m1-disabled-ink"
          )}
        >
          <DeviceIcon
            formFactor={entryFormFactor(current)}
            className={cn(
              "shrink-0 text-m1-ink-3",
              tray ? "h-4 w-4" : header ? "h-3.5 w-3.5 md:h-3 md:w-3" : "h-3.5 w-3.5"
            )}
          />
          {tray ? (
            <span className="flex min-w-0 flex-1 flex-col items-start text-left font-semibold text-m1-ink">
              <span
                data-testid="m1-device-picker-label"
                className="max-w-full min-w-0 truncate leading-4"
              >
                {currentLabel}
              </span>
              {trayStatus === null ? null : (
                <span
                  data-testid="m1-device-picker-current-status"
                  className="text-m1-2xs font-semibold uppercase leading-3 tracking-wide text-m1-ink-3"
                >
                  {trayStatus}
                </span>
              )}
            </span>
          ) : (
            <span
              data-testid="m1-device-picker-label"
              className={cn(
                "min-w-0 truncate text-left",
                capsule ? "flex-1 font-semibold text-m1-ink" : "max-w-44"
              )}
            >
              {currentLabel}
            </span>
          )}
          <ChevronDown
            className={cn(
              "shrink-0 transition-transform duration-120 ease-m1-out",
              "h-3 w-3",
              open && "rotate-180"
            )}
            aria-hidden="true"
          />
        </button>
      </div>

      {inlineNotice && notice !== null && notice !== "" ? (
        <p
          role="status"
          data-testid="m1-device-picker-notice"
          className="max-w-[22rem] text-m1-xs leading-5 text-m1-ink-3"
        >
          {notice}
        </p>
      ) : null}

      {mounted ? (
        capsule ? (
          <div
            ref={panelRef}
            data-testid="m1-device-picker-panel"
            className={cn(
              "z-50 w-[min(18.75rem,calc(100vw-2rem))]",
              header
                ? "absolute right-0 top-full pt-2"
                : "absolute bottom-[calc(100%+0.5rem)] left-0"
            )}
            style={header ? { right: -panelShift } : { left: panelShift }}
          >
            <div
              id={listId}
              data-testid="m1-device-picker-list"
              className={cn(
                "m1-scroll max-h-[min(20rem,50dvh)] overflow-y-auto overscroll-contain rounded-m1-lg border-2 border-m1-ink bg-m1-surface p-2 dark:border-m1-line-strong",
                header ? "origin-top-right" : "origin-bottom-left",
                open &&
                  "animate-in fade-in-0 zoom-in-95 duration-180 ease-m1-out motion-reduce:animate-none",
                exiting &&
                  "animate-out fade-out-0 zoom-out-95 fill-mode-forwards duration-120 ease-m1-out motion-reduce:animate-none pointer-events-none"
              )}
              onKeyDown={onListKeyDown}
            >
              {deviceListContent()}
            </div>
          </div>
        ) : (
          <div ref={panelRef} className="relative w-full">
            <div
              data-testid="m1-device-picker-panel"
              className="absolute bottom-full left-0 z-30 w-max min-w-[18rem] max-w-full pb-2"
              style={{ left: panelLeft }}
            >
              <div
                id={listId}
                data-testid="m1-device-picker-list"
                className={cn(
                  "m1-scroll max-h-[min(22rem,55dvh)] overflow-y-auto overscroll-contain rounded-m1-lg border border-m1-line bg-m1-surface p-2 origin-bottom-left",
                  open &&
                    "animate-in fade-in-0 zoom-in-95 duration-180 ease-m1-out motion-reduce:animate-none",
                  exiting &&
                    "animate-out fade-out-0 zoom-out-95 fill-mode-forwards duration-120 ease-m1-out motion-reduce:animate-none pointer-events-none"
                )}
                onKeyDown={onListKeyDown}
              >
                {deviceListContent()}
              </div>
            </div>
          </div>
        )
      ) : null}
    </div>
  );

  function deviceListContent() {
    return (
      <>
        {capsule ? (
          <p className="flex items-center gap-1.5 px-2 pb-1.5 pt-0.5 text-m1-2xs font-semibold uppercase tracking-wide text-m1-signal-text">
            <span aria-hidden="true" className="h-1.5 w-1.5 shrink-0 rounded-full bg-m1-signal" />
            Run on
          </p>
        ) : null}
        {failure === null ? null : (
          <p
            role="alert"
            data-testid="m1-device-picker-error"
            className="max-w-[18rem] px-2.5 py-1.5 text-m1-sm font-normal leading-5 text-m1-danger"
          >
            {failure}
          </p>
        )}
        {pendingKey === null ? null : (
          <p
            role="status"
            className="max-w-[18rem] px-2.5 py-1.5 text-m1-sm font-normal leading-5 text-m1-ink-2"
          >
            Switching device…
          </p>
        )}
        <div
          role="listbox"
          aria-label={DEVICE_LIST_LABEL}
          aria-busy={pendingKey !== null}
          className="flex flex-col gap-0.5"
        >
          {visibleEntries.length === 0 ? (
            <p className="px-2.5 py-2 text-m1-sm leading-5 text-m1-ink-2">
              No run targets available.
            </p>
          ) : null}
          {visibleEntries.map((entry, index) => {
            const selected = entry.key === targetKey;
            const status = entryStatusLabel(entry);
            const isActive = index === activeIndex && entry.available;
            // Offline rows keep just the compact status; the recovery hint
            // stays in the title and accessible label instead of wrapping.
            const reason = status === "Offline" ? null : entry.disabledReason;
            const detail = status ?? reason;
            return (
              <button
                key={entry.key}
                ref={(node) => {
                  optionRefs.current[index] = node;
                }}
                type="button"
                role="option"
                aria-selected={selected}
                aria-disabled={!entry.available || locked}
                aria-label={entryAriaLabel(entry, selected)}
                disabled={!entry.available || locked}
                tabIndex={open && isActive ? 0 : -1}
                title={entryTitle(entry)}
                data-testid="m1-device-picker-option"
                data-device-key={entry.key}
                data-depth={entry.depth}
                data-kind={entry.kind}
                data-online={entry.online ? "true" : "false"}
                data-chat-only={entry.chatOnly ? "true" : "false"}
                onClick={() => void choose(entry)}
                onFocus={() => setActiveIndex(index)}
                className={cn(
                  "m1-press flex min-h-11 w-full gap-2.5 rounded-m1-sm px-2.5 py-2 text-left transition-colors duration-120 ease-m1-out focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-m1-signal-text md:min-h-10",
                  capsule ? "min-h-12 items-center px-2 py-2 md:min-h-12" : "items-center",
                  selected ? "bg-m1-signal-soft" : "hover:bg-m1-surface-2",
                  !entry.available && "cursor-not-allowed opacity-60 hover:bg-transparent",
                  entry.depth > 0 && "ml-4 w-[calc(100%-1rem)] border-l border-m1-line pl-3",
                  locked && entry.available && "cursor-default"
                )}
              >
                <span
                  data-kind-icon={entry.kind}
                  className={cn(
                    "flex shrink-0 items-center justify-center",
                    capsule
                      ? cn(
                          "h-8 w-8 rounded-m1-sm bg-m1-signal-soft text-m1-signal-text",
                          selected && "bg-m1-surface"
                        )
                      : "h-5 w-5 text-m1-ink-3"
                  )}
                >
                  <DeviceIcon formFactor={entryFormFactor(entry)} className="shrink-0 h-4 w-4" />
                </span>
                <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                  <span className="truncate text-m1-sm font-medium leading-5 text-m1-ink">
                    {entry.label}
                  </span>
                  {detail === null ? null : (
                    <span className="flex min-w-0 items-center gap-1 text-m1-2xs leading-4 text-m1-ink-3">
                      {status === null ? null : (
                        <>
                          <span
                            aria-hidden="true"
                            className={cn(
                              "h-1.5 w-1.5 shrink-0 rounded-full",
                              statusDotClass(entry, true)
                            )}
                          />
                          <span data-testid="m1-device-picker-status" className="shrink-0">
                            {status}
                          </span>
                          {reason === null ? null : <span aria-hidden="true">·</span>}
                        </>
                      )}
                      {reason === null ? null : (
                        <span data-testid="m1-device-picker-reason" className="min-w-0 break-words">
                          {reason}
                        </span>
                      )}
                    </span>
                  )}
                </span>
                {capsule ? (
                  <span
                    aria-hidden="true"
                    className={cn(
                      "flex h-5 w-5 shrink-0 items-center justify-center rounded-full border",
                      selected
                        ? "border-m1-signal bg-m1-signal text-m1-on-signal"
                        : "border-m1-line bg-m1-surface"
                    )}
                  >
                    {selected ? <Check className="h-3 w-3" strokeWidth={2.2} /> : null}
                  </span>
                ) : (
                  <Check
                    aria-hidden="true"
                    className={cn(
                      "h-3.5 w-3.5 shrink-0 self-center text-m1-signal-text",
                      selected ? "opacity-100" : "opacity-0"
                    )}
                  />
                )}
              </button>
            );
          })}
        </div>
        {onOpenHosts === undefined ? null : (
          <div
            className={capsule ? "border-t border-m1-line pt-2" : "border-t border-m1-line pt-1"}
          >
            <button
              type="button"
              data-testid="m1-device-picker-manage-hosts"
              onClick={() => {
                setFailure(null);
                setOpen(false);
                onOpenHosts();
              }}
              className={cn(
                "m1-press flex w-full items-center gap-2.5 rounded-m1-sm text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-m1-signal-text",
                capsule
                  ? "min-h-10 px-2 py-1.5 text-m1-xs font-semibold text-m1-signal-text hover:bg-m1-signal-soft md:min-h-9"
                  : "min-h-11 px-2.5 py-2 text-m1-sm font-medium text-m1-ink-2 hover:bg-m1-surface-2 hover:text-m1-ink md:min-h-10"
              )}
            >
              {capsule ? (
                <span
                  aria-hidden="true"
                  className="flex h-8 w-8 shrink-0 items-center justify-center text-m1-signal"
                >
                  <Server className="h-4 w-4" strokeWidth={1.8} />
                </span>
              ) : (
                <Server className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
              )}
              <span className="min-w-0 flex-1 truncate">Manage devices</span>
              <ChevronRight
                className={capsule ? "hidden" : "h-3.5 w-3.5 shrink-0"}
                aria-hidden="true"
              />
            </button>
          </div>
        )}
      </>
    );
  }
}

/** Alias kept for callers that name the control by its role. */
export const ExecutionDeviceControl = DevicePicker;
