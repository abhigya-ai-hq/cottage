import { useEffect, useId, useRef, useState, type KeyboardEvent, type RefObject } from "react";
import {
  CircleHelp,
  CreditCard,
  LogOut,
  Settings as SettingsIcon,
  ShieldCheck
} from "lucide-react";
import { cn } from "@/utils/utils";
import { useBackDismiss } from "../backLayers";
import { useM1Presence } from "../motion/useM1Presence";
import type { SettingsTab } from "../settings/settingsTabs";
import { M1Button } from "../ui/M1Button";
import { M1AccountButton, accountStatusToneClass, type M1AccountStatusTone } from "./AccountButton";
import { moveMenuFocus } from "./menuFocus";

export interface M1AccountMenuProps {
  email: string | null;
  /** The provider's avatar URL, when the session carried one. */
  image?: string | null;
  statusTone: M1AccountStatusTone;
  statusLabel: string;
  statusDetail?: string;
  /** Whether a sign-out would keep the synced history or remove this device's copy. */
  historyMode?: "local" | "synced";
  /** `undefined` is the plain Settings page, which lands on Appearance. */
  onOpenSettings: (tab?: SettingsTab) => void;
  /** Opens the Plan page. Omitted in surfaces without billing. */
  onOpenPlan?: () => void;
  /** Current plan name shown at the end of the Plan row. */
  planLabel?: string | null;
  onOpenSecurity?: () => void;
  onOpenHelp?: () => void;
  onSignOut?: () => void;
  triggerRef?: RefObject<HTMLButtonElement>;
  /** Reports open state so the rail can make the list inert while a menu covers it. */
  onOpenChange?: (open: boolean) => void;
  /** Story and test seam: the menu is open on the first paint. */
  initialOpen?: boolean;
  /** Collapsed rail: avatar trigger, identity header, and menu beside the rail. */
  rail?: boolean;
  className?: string;
}

const menuRowClass =
  "m1-press flex min-h-11 w-full min-w-0 items-center gap-2 rounded-m1-xs px-2 text-left text-m1-sm font-medium text-m1-ink-2 hover:bg-m1-rail-hover hover:text-m1-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-m1-signal-text md:min-h-8";

const dangerRowClass = cn(
  menuRowClass,
  "text-m1-danger hover:bg-m1-danger-soft hover:text-m1-danger"
);

/**
 * The account menu above the footer. It is the one place the account-scoped
 * destinations live: the settings page a reader reaches for most, the trust
 * dialog, help, and sign-out.
 *
 * The expanded menu has no identity row: the trigger above it already names the
 * account and its accessible description carries the ambient state, so
 * repeating them would duplicate content. The collapsed rail trigger is an
 * avatar and tone mark, so its menu carries the identity and status header
 * outside `role="menu"` and opens beside the rail. Opening focuses the first
 * destination: Plan when a plan callback exists, otherwise Settings.
 *
 * The trigger is the same footer button as before, so the email never moves and
 * the expanded footer prints no ambient sync line. The menu is a sibling of
 * that trigger, anchored to the footer's top edge, which keeps it out of the
 * conversation list's scroll port.
 */
export function M1AccountMenu({
  email,
  image,
  statusTone,
  statusLabel,
  statusDetail,
  historyMode = "synced",
  onOpenSettings,
  onOpenPlan,
  planLabel,
  onOpenSecurity,
  onOpenHelp,
  onSignOut,
  triggerRef,
  onOpenChange,
  initialOpen = false,
  rail = false,
  className
}: M1AccountMenuProps) {
  const [open, setOpen] = useState(initialOpen);
  const [confirming, setConfirming] = useState(false);
  const { mounted, exiting, reopened } = useM1Presence(open, 120);
  const rootRef = useRef<HTMLDivElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const firstItemRef = useRef<HTMLButtonElement>(null);
  const signOutRef = useRef<HTMLButtonElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const confirmRef = useRef<HTMLButtonElement>(null);
  // Which control the next commit should focus. Opening lands on the first
  // item; backing out of the confirmation lands back on Sign out, not the top.
  const focusAfterRender = useRef<"first" | "signout" | "cancel">("first");
  const menuId = useId();
  const signOutTitleId = useId();
  const signOutCopyId = useId();

  const accountName = email?.trim() ? email.trim() : "this account";
  const signOutTitle = `Sign out of ${accountName}?`;
  const signOutCopy =
    historyMode === "synced"
      ? "Your chats stay encrypted in your account."
      : "Chats saved on this device will be removed.";

  function close(restoreFocus = true): void {
    setOpen(false);
    onOpenChange?.(false);
    if (restoreFocus) triggerRef?.current?.focus();
  }

  function choose(action: () => void): void {
    // The destination owns focus: Settings puts it on the page heading, the
    // trust dialog on its own first control, and sign-out unmounts the shell.
    setOpen(false);
    setConfirming(false);
    onOpenChange?.(false);
    action();
  }

  function openMenu(): void {
    focusAfterRender.current = "first";
    setConfirming(false);
    setOpen(true);
    onOpenChange?.(true);
  }

  useEffect(() => {
    if (!open || !mounted) return;
    const target = focusAfterRender.current;
    focusAfterRender.current = "first";
    if (target === "cancel") cancelRef.current?.focus();
    else if (target === "signout") signOutRef.current?.focus();
    else firstItemRef.current?.focus();
  }, [confirming, mounted, open]);

  useEffect(() => {
    if (!exiting || typeof document === "undefined") return;
    const active = document.activeElement;
    if (active instanceof HTMLElement && menuRef.current?.contains(active)) active.blur();
  }, [exiting]);

  // Back backs out of the sign-out confirmation before the menu, as Escape does.
  useBackDismiss(open, () => {
    if (confirming) {
      focusAfterRender.current = "signout";
      setConfirming(false);
      return;
    }
    close();
  });

  useEffect(() => {
    if (!open || typeof document === "undefined") return;

    const onPointerDown = (event: MouseEvent) => {
      const target = event.target as Node;
      if (rootRef.current?.contains(target) === true) return;
      setOpen(false);
      onOpenChange?.(false);
    };

    document.addEventListener("mousedown", onPointerDown);
    return () => document.removeEventListener("mousedown", onPointerDown);
  }, [open]);

  function onMenuKeyDown(event: KeyboardEvent<HTMLDivElement>): void {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      if (confirming) {
        focusAfterRender.current = "signout";
        setConfirming(false);
        return;
      }
      close();
      return;
    }

    if (event.key === "Tab") {
      event.preventDefault();
      event.stopPropagation();
      if (confirming) {
        const active = typeof document === "undefined" ? null : document.activeElement;
        const next = event.shiftKey
          ? active === cancelRef.current
            ? confirmRef
            : cancelRef
          : active === confirmRef.current
            ? cancelRef
            : confirmRef;
        next.current?.focus();
        return;
      }
      close();
      return;
    }

    // The command menu may open above this one. Close first and let the
    // document-level shortcut do its work; it must not be swallowed here.
    if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
      close(false);
      return;
    }

    if (confirming) return;
    moveMenuFocus(event);
  }

  function onTriggerKeyDown(event: KeyboardEvent<HTMLButtonElement>): void {
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    event.preventDefault();
    if (!open) {
      openMenu();
      return;
    }
    if (confirming) {
      cancelRef.current?.focus();
      return;
    }
    firstItemRef.current?.focus();
  }

  return (
    <div ref={rootRef} className={cn("relative w-full", rail && "flex justify-center", className)}>
      <div className={cn("relative flex w-full flex-col gap-1", rail && "items-center")}>
        <M1AccountButton
          email={email}
          image={image}
          statusTone={statusTone}
          statusLabel={statusLabel}
          statusDetail={statusDetail}
          onClick={() => (open && !confirming ? close() : openMenu())}
          onKeyDown={onTriggerKeyDown}
          expanded={open}
          menuId={menuId}
          triggerRef={triggerRef}
          rail={rail}
        />

        {mounted ? (
          <div
            ref={menuRef}
            id={menuId}
            data-testid="m1-account-menu"
            data-state={open ? "open" : "closed"}
            aria-hidden={exiting || undefined}
            {...(exiting ? { inert: "" } : {})}
            className={cn(
              "m1-popover m1-scroll absolute z-30 max-h-[min(24rem,70vh)] origin-bottom-left overflow-y-auto rounded-m1-lg border border-m1-line bg-m1-surface p-1",
              rail
                ? "bottom-0 left-[calc(100%_+_0.5rem)] w-60"
                : "bottom-[calc(100%+0.5rem)] left-0 right-0",
              open
                ? !reopened &&
                    "animate-in fade-in-0 zoom-in-95 duration-180 ease-m1-out motion-reduce:animate-none"
                : "pointer-events-none animate-out fade-out-0 zoom-out-95 fill-mode-forwards duration-120 ease-m1-out motion-reduce:animate-none"
            )}
          >
            {!confirming && rail ? (
              <div
                data-testid="m1-account-menu-identity"
                className="flex flex-col gap-1 px-2 py-1.5"
              >
                <span
                  data-testid="m1-account-menu-account"
                  className="truncate text-m1-sm font-medium leading-4 text-m1-ink"
                >
                  {accountName}
                </span>
                <span
                  data-testid="m1-account-menu-status"
                  aria-label={statusDetail?.trim() ? statusDetail : statusLabel}
                  title={statusDetail?.trim() ? statusDetail : statusLabel}
                  className={cn(
                    "truncate text-m1-2xs leading-4",
                    accountStatusToneClass(statusTone)
                  )}
                >
                  {statusLabel}
                </span>
              </div>
            ) : null}
            {confirming ? (
              <div
                role="alertdialog"
                aria-labelledby={signOutTitleId}
                aria-describedby={signOutCopyId}
                data-testid="m1-account-signout-confirm"
                className="flex flex-col gap-3 p-2"
                onKeyDown={onMenuKeyDown}
              >
                <div className="flex flex-col gap-1">
                  <p id={signOutTitleId} className="text-m1-sm font-semibold leading-5 text-m1-ink">
                    {signOutTitle}
                  </p>
                  <p id={signOutCopyId} className="text-m1-xs leading-5 text-m1-ink-2">
                    {signOutCopy}
                  </p>
                </div>
                <div className="flex items-center justify-end gap-2">
                  <M1Button
                    ref={cancelRef}
                    data-testid="m1-account-signout-cancel"
                    variant="secondary"
                    size="md"
                    onClick={() => {
                      focusAfterRender.current = "signout";
                      setConfirming(false);
                    }}
                  >
                    Cancel
                  </M1Button>
                  <M1Button
                    ref={confirmRef}
                    data-testid="m1-account-signout-confirm-button"
                    variant="danger"
                    size="md"
                    onClick={() => {
                      // The shell may unmount this menu; the next open resets
                      // any confirmation left behind by a slow sign-out.
                      setOpen(false);
                      onOpenChange?.(false);
                      onSignOut?.();
                    }}
                  >
                    Sign out
                  </M1Button>
                </div>
              </div>
            ) : (
              <div
                role="menu"
                aria-label="Account menu"
                className="flex flex-col gap-1"
                onKeyDown={onMenuKeyDown}
              >
                {onOpenPlan === undefined ? null : (
                  <button
                    ref={firstItemRef}
                    type="button"
                    role="menuitem"
                    data-testid="m1-account-menu-plan"
                    onClick={() => choose(onOpenPlan)}
                    className={menuRowClass}
                  >
                    <CreditCard
                      className="h-3.5 w-3.5 shrink-0"
                      aria-hidden="true"
                      strokeWidth={1.75}
                    />
                    <span className="min-w-0 truncate">Plan &amp; usage</span>
                    {planLabel === undefined || planLabel === null || planLabel === "" ? null : (
                      <span className="ml-auto shrink-0 text-m1-xs font-medium text-m1-ink-3">
                        {planLabel}
                      </span>
                    )}
                  </button>
                )}
                <button
                  ref={onOpenPlan === undefined ? firstItemRef : undefined}
                  type="button"
                  role="menuitem"
                  data-testid="m1-account-menu-settings"
                  onClick={() => choose(() => onOpenSettings())}
                  className={menuRowClass}
                >
                  <SettingsIcon
                    className="h-3.5 w-3.5 shrink-0"
                    aria-hidden="true"
                    strokeWidth={1.75}
                  />
                  <span className="min-w-0 truncate">Settings</span>
                </button>

                {onOpenSecurity === undefined && onOpenHelp === undefined ? null : (
                  <div role="separator" className="h-px bg-m1-line" />
                )}

                {onOpenSecurity === undefined ? null : (
                  <button
                    type="button"
                    role="menuitem"
                    data-testid="m1-account-menu-security"
                    onClick={() => choose(onOpenSecurity)}
                    className={menuRowClass}
                  >
                    <ShieldCheck
                      className="h-3.5 w-3.5 shrink-0"
                      aria-hidden="true"
                      strokeWidth={1.75}
                    />
                    <span className="min-w-0 truncate">Security details</span>
                  </button>
                )}
                {onOpenHelp === undefined ? null : (
                  <button
                    type="button"
                    role="menuitem"
                    data-testid="m1-account-menu-help"
                    onClick={() => choose(onOpenHelp)}
                    className={menuRowClass}
                  >
                    <CircleHelp
                      className="h-3.5 w-3.5 shrink-0"
                      aria-hidden="true"
                      strokeWidth={1.75}
                    />
                    <span className="min-w-0 truncate">Help &amp; about</span>
                  </button>
                )}

                {onSignOut === undefined ? null : (
                  <>
                    <div role="separator" className="h-px bg-m1-line" />
                    <button
                      ref={signOutRef}
                      type="button"
                      role="menuitem"
                      data-testid="m1-account-menu-signout"
                      onClick={() => {
                        focusAfterRender.current = "cancel";
                        setConfirming(true);
                      }}
                      className={dangerRowClass}
                    >
                      <LogOut
                        className="h-3.5 w-3.5 shrink-0"
                        aria-hidden="true"
                        strokeWidth={1.75}
                      />
                      <span className="min-w-0 truncate">Sign out</span>
                    </button>
                  </>
                )}
              </div>
            )}
          </div>
        ) : null}
      </div>
    </div>
  );
}
