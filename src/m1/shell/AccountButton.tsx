import * as React from "react";
import { ChevronUp, UserRound } from "lucide-react";
import { cn } from "@/utils/utils";

export type M1AccountStatusTone = "ok" | "pending" | "error";

/** The one colour rule for sync and trust, shared by the trigger and the menu. */
export function accountStatusToneClass(tone: M1AccountStatusTone): string {
  return tone === "error"
    ? "text-m1-danger"
    : tone === "pending"
      ? "text-m1-warning"
      : "text-m1-ink-3";
}

/** The compact status mark uses the same tone ladder as the text line. */
function accountStatusDotClass(tone: M1AccountStatusTone): string {
  return tone === "error" ? "bg-m1-danger" : tone === "pending" ? "bg-m1-warning" : "bg-m1-ink-3";
}

export interface M1AccountAvatarProps {
  email: string | null;
  /** The provider's avatar URL; the monogram stands in when absent or broken. */
  image?: string | null;
  className?: string;
  /** The footer keeps the test id; the menu's copy is decoration, not a hook. */
  testId?: string | null;
}

/** The monogram, or a person mark when the native flow never learned an email. */
export function M1AccountAvatar({
  email,
  image,
  className,
  testId = "m1-account-avatar"
}: M1AccountAvatarProps) {
  const initial = (email?.trim() ?? "").charAt(0).toUpperCase();
  // A broken URL must not leave an empty circle behind, so the fallback is
  // remembered per URL: a later account's avatar still gets its chance.
  const [brokenImage, setBrokenImage] = React.useState<string | null>(null);
  const avatarUrl = image?.trim() ?? "";
  const showImage = avatarUrl !== "" && avatarUrl !== brokenImage;

  return (
    <span
      {...(testId === null ? {} : { "data-testid": testId })}
      aria-hidden="true"
      className={cn(
        "flex h-7 w-7 shrink-0 items-center justify-center overflow-hidden rounded-full bg-m1-signal-soft font-sans text-m1-sm font-semibold leading-none text-m1-signal-text",
        className
      )}
    >
      {showImage ? (
        <img
          src={avatarUrl}
          alt=""
          draggable={false}
          referrerPolicy="no-referrer"
          onError={() => setBrokenImage(avatarUrl)}
          className="h-full w-full object-cover"
        />
      ) : initial === "" ? (
        <UserRound className="h-3.5 w-3.5" strokeWidth={1.75} />
      ) : (
        <span>{initial}</span>
      )}
    </span>
  );
}

export interface M1AccountButtonProps {
  email: string | null;
  /** The provider's avatar URL, when the session carried one. */
  image?: string | null;
  statusTone: M1AccountStatusTone;
  /** Trust and sync state for the rail mark, menu header, and accessible description. */
  statusLabel: string;
  /** Full diagnostic for the accessible name and tooltip; defaults to the label. */
  statusDetail?: string;
  onClick: () => void;
  /** Opens the menu from the keyboard without a pointer. */
  onKeyDown?: React.KeyboardEventHandler<HTMLButtonElement>;
  /** True while the account menu above this trigger is open. */
  expanded?: boolean;
  /** The menu the trigger controls, for assistive technology. */
  menuId?: string;
  triggerRef?: React.RefObject<HTMLButtonElement>;
  /** The collapsed rail keeps the avatar and status mark; details move to the menu and tooltip. */
  rail?: boolean;
  className?: string;
}

/**
 * The account footer trigger. It opens the account menu, which owns the
 * destinations. The expanded footer shows the avatar, email, and chevron only;
 * status stays in the trigger's accessible description. The collapsed rail adds
 * a compact tone mark. `aria-describedby` keeps the email and status in the
 * description because the accessible name is the fixed "Account and settings"
 * action label.
 */
export function M1AccountButton({
  email,
  image,
  statusTone,
  statusLabel,
  statusDetail,
  onClick,
  onKeyDown,
  expanded = false,
  menuId,
  triggerRef,
  rail = false,
  className
}: M1AccountButtonProps) {
  const id = React.useId();
  const trimmedEmail = email?.trim() ?? "";
  const accountName = trimmedEmail === "" ? "Signed in" : trimmedEmail;
  const detail = statusDetail?.trim() ? statusDetail : statusLabel;

  if (rail) {
    return (
      <button
        ref={triggerRef}
        type="button"
        aria-label="Account and settings"
        aria-haspopup="menu"
        aria-expanded={expanded}
        aria-controls={expanded ? menuId : undefined}
        aria-describedby={`${id}-email ${id}-status`}
        title={`${accountName} · ${statusLabel}`}
        onClick={onClick}
        onKeyDown={onKeyDown}
        className={cn(
          "m1-press m1-icon-button relative inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-m1-xs after:absolute after:left-1/2 after:top-1/2 after:h-11 after:w-11 after:-translate-x-1/2 after:-translate-y-1/2 after:content-[''] hover:bg-m1-rail-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-m1-signal-text md:h-7 md:w-7",
          className
        )}
      >
        <span className="relative inline-flex" aria-hidden="true">
          <M1AccountAvatar email={email} image={image} />
          <span
            data-testid="m1-account-status"
            aria-label={detail}
            title={detail}
            className={cn(
              "absolute -bottom-0.5 -right-0.5 h-2.5 w-2.5 rounded-full border-2 border-m1-rail dark:border-m1-surface",
              accountStatusDotClass(statusTone)
            )}
          />
        </span>
        <span id={`${id}-email`} className="sr-only">
          {accountName}
        </span>
        <span id={`${id}-status`} className={cn("sr-only", accountStatusToneClass(statusTone))}>
          {statusLabel}
        </span>
      </button>
    );
  }

  return (
    <button
      ref={triggerRef}
      type="button"
      aria-label="Account and settings"
      aria-haspopup="menu"
      aria-expanded={expanded}
      aria-controls={expanded ? menuId : undefined}
      aria-describedby={`${id}-email ${id}-status`}
      onClick={onClick}
      onKeyDown={onKeyDown}
      className={cn(
        "m1-press flex h-11 w-full min-w-0 items-center gap-3 rounded-m1-sm px-2 text-left hover:bg-m1-rail-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-m1-signal-text md:h-9",
        className
      )}
    >
      <M1AccountAvatar email={email} image={image} />

      <span className="flex min-w-0 flex-1 items-center">
        <span id={`${id}-email`} className="truncate text-m1-sm font-medium leading-4 text-m1-ink">
          {accountName}
        </span>
      </span>

      <span
        id={`${id}-status`}
        data-testid="m1-account-status"
        aria-label={detail}
        title={detail}
        className="sr-only"
      >
        {statusLabel}
      </span>

      <ChevronUp
        aria-hidden="true"
        strokeWidth={1.75}
        className={cn(
          "h-3 w-3 shrink-0 text-m1-ink-3 transition-transform duration-120 ease-m1-out",
          expanded && "rotate-180"
        )}
      />
    </button>
  );
}
