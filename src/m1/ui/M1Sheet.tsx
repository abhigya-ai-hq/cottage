import {
  useEffect,
  useId,
  useRef,
  type KeyboardEvent,
  type ReactNode,
  type RefObject
} from "react";
import { createPortal } from "react-dom";
import { X } from "lucide-react";
import { cn } from "@/utils/utils";
import { useBackDismiss } from "../backLayers";
import { useM1Presence } from "../motion/useM1Presence";
import { M1IconButton } from "./M1IconButton";

export type M1SheetSide = "right" | "center" | "bottom";
export type M1SheetVariant = "sheet" | "viewer";

export interface M1SheetProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  description?: string;
  /** Id of a sentence elsewhere in the children that describes the surface. */
  describedBy?: string;
  /**
   * The control focus returns to when the surface closes. Defaults to whatever
   * held focus when it opened. A sheet opened from a menu needs this: the menu
   * item that was focused is already gone by the time focus is restored.
   */
  returnFocusRef?: RefObject<HTMLElement | null>;
  /**
   * Stable target when the return control unmounted before the sheet closed.
   * The page root or heading is a safe fallback over dropping focus to body.
   */
  fallbackFocusRef?: RefObject<HTMLElement | null>;
  /**
   * The control focus lands on when the panel mounts. Defaults to the first
   * focusable control, which is the header's close button. A form whose first
   * field is the point of the surface names that field instead.
   */
  initialFocusRef?: RefObject<HTMLElement | null>;
  /** `right` is the settings surface; `center` and `bottom` are general. */
  side?: M1SheetSide;
  /**
   * `viewer` is a full-screen media surface: its body is a scrollable well
   * instead of padded reading paper, and it ignores the panel width and side.
   */
  variant?: M1SheetVariant;
  /** Removes the panel's corner radius. The Files explorer is square by design. */
  square?: boolean;
  /** Drops the dialog cast. Surfaces that open from a tile grid stay flat. */
  noShadow?: boolean;
  /** Panel width in px for `right` and `center`. `bottom` is always full width. */
  width?: number;
  /**
   * The header's close control. A surface that replaces the focused control
   * between states — a run, a step, a view swap — parks focus here so Escape
   * and the Tab trap keep reaching the sheet instead of the page behind it.
   */
  closeButtonRef?: RefObject<HTMLButtonElement>;
  children: ReactNode;
  footer?: ReactNode;
  testId?: string;
}

const FOCUSABLE_SELECTOR = [
  "a[href]",
  "button:not([disabled])",
  "input:not([disabled])",
  "select:not([disabled])",
  "textarea:not([disabled])",
  "[tabindex]:not([tabindex='-1'])"
].join(",");

const SCRIM = "hsl(24 10% 10% / 0.55)";

/**
 * How long the closing surface stays mounted. The side sheets exit on
 * `duration-180`: one step down from the 260 ms entrance, because DESIGN.md
 * asks for an exit that is faster than its entrance and the scale has nothing
 * between the two. The centred sheet exits on the 120 ms step, so this constant
 * is the outer bound for every side: no surface is unmounted mid-slide, and
 * none lingers past its held final frame.
 */
const EXIT_MS = 180;

function focusIfConnected(element: HTMLElement | null | undefined): boolean {
  if (element === null || element === undefined) return false;
  // Test renderer mocks omit isConnected; only an explicit false means gone.
  if (element.isConnected === false) return false;
  if (typeof element.focus !== "function") return false;
  element.focus();
  return true;
}

function focusableWithin(panel: HTMLElement | null): HTMLElement[] {
  if (!panel) return [];
  return Array.from(panel.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter((element) => {
    if (element.getAttribute("aria-hidden") === "true") return false;
    if (typeof element.hasAttribute === "function" && element.hasAttribute("hidden")) {
      return false;
    }
    // A browser reports zero client rects for a CSS-hidden control; test
    // mocks do not implement the method, so they stay focusable.
    if (typeof element.getClientRects === "function" && element.getClientRects().length === 0) {
      return false;
    }
    return true;
  });
}

/**
 * A modal surface with a hand-rolled focus trap. Radix portals cannot mount in
 * `react-test-renderer`, so the same markup renders inline when there is no
 * `document`; tests assert that fallback while the app gets a body portal.
 *
 * Opening captures the previously active element, moves focus to the first
 * control (the close button), traps Tab, and closes on Escape or a scrim click.
 * Closing restores the trigger and plays the exit for one step of the motion
 * scale; the surface is inert while it leaves, so a fading panel is never a tab
 * stop. Escape stops propagating so the chat's global stop-stream shortcut
 * cannot fire behind the sheet.
 */
export function M1Sheet({
  open,
  onOpenChange,
  title,
  description,
  describedBy,
  returnFocusRef,
  fallbackFocusRef,
  initialFocusRef,
  side = "right",
  variant = "sheet",
  square = false,
  noShadow = false,
  width,
  closeButtonRef,
  children,
  footer,
  testId
}: M1SheetProps) {
  const panelRef = useRef<HTMLDivElement>(null);
  const overlayRef = useRef<HTMLDivElement>(null);
  const restoreFocusRef = useRef<HTMLElement | null>(null);
  const fallbackRestoreRef = useRef<HTMLElement | null>(null);
  const titleId = useId();
  const descriptionId = useId();
  // Mounted is not the same as open: a closing surface stays in the tree for
  // the length of its exit so `animate-out` has something to animate.
  const { mounted, exiting, reopened } = useM1Presence(open, EXIT_MS);

  // Focus follows the request, not the animation. Closing hands focus back to
  // the trigger in the same commit, so a keyboard reader never waits on a
  // surface that is only still there to fade out.
  useEffect(() => {
    if (!open) return;

    // An explicit trigger needs no document: a caller that names the control
    // to return to has already answered the question `activeElement` asks.
    restoreFocusRef.current =
      returnFocusRef?.current ??
      (typeof document !== "undefined" && document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null);
    fallbackRestoreRef.current = fallbackFocusRef?.current ?? null;

    return () => {
      const target = restoreFocusRef.current;
      if (!focusIfConnected(target)) focusIfConnected(fallbackRestoreRef.current);
      restoreFocusRef.current = null;
      fallbackRestoreRef.current = null;
    };
  }, [fallbackFocusRef, open, returnFocusRef]);

  // Back closes the sheet before it reaches the app, leaving any draft behind it.
  useBackDismiss(open, () => onOpenChange(false));

  // The panel is not in the tree until `mounted` catches up with `open`, so a
  // first open has nothing to focus in the effect above. Move focus once the
  // panel exists; otherwise Escape and the Tab trap never see the keystrokes.
  useEffect(() => {
    if (!open || !mounted) return;
    const panel = panelRef.current;
    const first = initialFocusRef?.current ?? focusableWithin(panel)[0] ?? panel;
    first?.focus();
  }, [initialFocusRef, mounted, open]);

  // The scroll lock outlives the close by the length of the exit: a scrollbar
  // that reappears behind a fading scrim is a layout shift under the surface.
  useEffect(() => {
    if (!mounted || typeof document === "undefined") return;

    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";

    return () => {
      document.body.style.overflow = previousOverflow;
    };
  }, [mounted]);

  // An exiting surface is a ghost: it must not take focus, swallow a click, or
  // be announced. `inert` does all three, and setting it on the overlay takes
  // the scrim with it. React 18 does not type the attribute, so it is set on
  // the node rather than in JSX.
  useEffect(() => {
    const overlay = overlayRef.current;
    if (overlay === null) return;

    if (open) {
      overlay.removeAttribute("inert");
      return;
    }

    overlay.setAttribute("inert", "");
    // Closing restored focus to the trigger. When there was no trigger to
    // restore, focus is still on a control inside the panel that is now
    // unreachable, so drop it to the page instead of leaving a ghost focused.
    const active = typeof document === "undefined" ? null : document.activeElement;
    if (
      active !== null &&
      typeof HTMLElement !== "undefined" &&
      active instanceof HTMLElement &&
      overlay.contains(active)
    )
      active.blur();
  }, [mounted, open]);

  if (!mounted) return null;

  const surfaceState = open ? "open" : "closed";

  function handleKeyDown(event: KeyboardEvent<HTMLDivElement>): void {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      onOpenChange(false);
      return;
    }

    if (event.key !== "Tab") return;

    const panel = panelRef.current;
    if (!panel) return;
    const focusable = focusableWithin(panel);

    if (focusable.length === 0) {
      event.preventDefault();
      panel.focus();
      return;
    }

    const first = focusable[0];
    const last = focusable[focusable.length - 1];
    const active = typeof document === "undefined" ? null : document.activeElement;

    if (event.shiftKey) {
      if (active === first || !panel.contains(active)) {
        event.preventDefault();
        last.focus();
      }
      return;
    }

    if (active === last) {
      event.preventDefault();
      first.focus();
    }
  }

  const isViewer = variant === "viewer";
  const isRight = side === "right";
  const isCenter = side === "center";
  const radiusClass =
    isViewer || square
      ? ""
      : isRight
        ? "sm:rounded-l-m1-2xl"
        : isCenter
          ? "rounded-m1-2xl"
          : "rounded-t-m1-2xl";
  const panelWidth = width ?? (isCenter ? 512 : 400);
  const panelAnimation = isViewer
    ? exiting
      ? "h-[100dvh] w-full animate-out border-0 fade-out-0 zoom-out-95 fill-mode-forwards duration-120 ease-m1-out motion-reduce:animate-none"
      : reopened
        ? "h-[100dvh] w-full border-0"
        : "h-[100dvh] w-full animate-in border-0 fade-in-0 zoom-in-95 duration-180 ease-m1-out motion-reduce:animate-none"
    : null;

  const panel = (
    <div
      ref={panelRef}
      data-m1-portal
      data-testid={testId}
      data-side={side}
      data-state={surfaceState}
      role="dialog"
      aria-modal="true"
      aria-labelledby={titleId}
      aria-describedby={describedBy ?? (description ? descriptionId : undefined)}
      tabIndex={-1}
      className={cn(
        "m1-dialog m1-sheet relative flex max-h-[100dvh] flex-col overflow-hidden border-m1-line bg-m1-surface text-m1-ink focus:outline-none",
        !noShadow && "shadow-m1-dialog dark:shadow-none",
        // Each side keeps its entrance curve and step on the way out, one
        // duration step faster, and holds its final frame until it unmounts so
        // the surface cannot flash back for a frame before the timer fires.
        panelAnimation,
        !isViewer &&
          isRight &&
          (exiting
            ? "h-full w-full animate-out border-l fade-out-0 slide-out-to-right-2 fill-mode-forwards duration-180 ease-m1-drawer motion-reduce:animate-none"
            : reopened
              ? "h-full w-full border-l border-m1-line bg-m1-surface"
              : "h-full w-full animate-in border-l fade-in-0 slide-in-from-right-2 duration-260 ease-m1-drawer motion-reduce:animate-none"),
        !isViewer &&
          isCenter &&
          (exiting
            ? "max-h-[85dvh] animate-out border fade-out-0 zoom-out-95 fill-mode-forwards duration-120 ease-m1-out motion-reduce:animate-none"
            : reopened
              ? "max-h-[85dvh] border"
              : "max-h-[85dvh] animate-in border fade-in-0 zoom-in-95 duration-180 ease-m1-out motion-reduce:animate-none"),
        !isViewer &&
          side === "bottom" &&
          (exiting
            ? "max-h-[85dvh] w-full animate-out border-t fade-out-0 slide-out-to-bottom-2 fill-mode-forwards duration-180 ease-m1-drawer motion-reduce:animate-none"
            : reopened
              ? "max-h-[85dvh] w-full border-t"
              : "max-h-[85dvh] w-full animate-in border-t fade-in-0 slide-in-from-bottom-2 duration-260 ease-m1-drawer motion-reduce:animate-none"),
        radiusClass
      )}
      style={{
        width: isViewer
          ? "100%"
          : side === "bottom"
            ? "100%"
            : `min(${panelWidth}px, ${isCenter ? "calc(100vw - 2rem)" : "100vw"})`
      }}
    >
      <header
        className={cn(
          "flex shrink-0 items-start gap-4 border-b border-m1-line px-6 pb-4",
          // A full-height side sheet starts at the top edge of the screen, so
          // its title and close control clear the status bar. A bottom or
          // centred dialog does not reach that edge and keeps its own padding.
          isViewer
            ? "px-4 pb-3 pt-[calc(var(--m1-safe-t)+16px)] sm:px-6 sm:pb-4"
            : isRight
              ? "pt-[calc(var(--m1-safe-t)+24px)]"
              : "pt-6"
        )}
      >
        <div className="min-w-0 flex-1">
          <h2
            id={titleId}
            className="font-sans text-m1-title font-semibold leading-[1.375rem] tracking-[-0.01em] text-m1-ink"
          >
            {title}
          </h2>
          {description ? (
            <p id={descriptionId} className="mt-1 text-m1-body font-normal text-m1-ink-2">
              {description}
            </p>
          ) : null}
        </div>
        <M1IconButton
          ref={closeButtonRef}
          aria-label="Close"
          onClick={() => onOpenChange(false)}
          className="-mr-1 -mt-0.5"
        >
          <X aria-hidden="true" />
        </M1IconButton>
      </header>

      {/* The body's rows must end on the header's and footer's 24px line, so
          the scroller does not reserve a scrollbar gutter. A list long enough
          to scroll shows its bar and narrows by its width, which is the
          standard trade; the panels captured here never do. */}
      <div
        className={cn(
          "m1-scroll min-h-0 flex-1 overscroll-contain ![scrollbar-gutter:auto]",
          isViewer ? "overflow-auto bg-m1-surface-2 p-3 sm:p-6" : "overflow-y-auto px-6 py-6"
        )}
      >
        {children}
      </div>

      {footer ? (
        <div
          className={cn(
            "shrink-0 border-t border-m1-line px-6 pt-4",
            // The same edge rule as the header: only a sheet that ends at the
            // bottom of the screen gives the navigation bar its space back.
            isRight || isViewer || side === "bottom" ? "pb-[calc(var(--m1-safe-b)+16px)]" : "pb-4"
          )}
        >
          {footer}
        </div>
      ) : null}
    </div>
  );

  const overlay = (
    <div
      ref={overlayRef}
      data-m1-portal
      data-testid={testId ? `${testId}-overlay` : "m1-sheet-overlay"}
      data-state={surfaceState}
      onKeyDown={handleKeyDown}
      onClick={(event) => {
        if (event.target === event.currentTarget) onOpenChange(false);
      }}
      className={cn(
        "fixed inset-0 z-50 flex",
        exiting
          ? "animate-out fade-out-0 fill-mode-forwards duration-180 ease-m1-drawer"
          : reopened
            ? "opacity-100"
            : "animate-in fade-in-0 duration-180 ease-m1-out",
        isViewer
          ? "items-stretch justify-center"
          : isRight
            ? "justify-end"
            : isCenter
              ? "items-center justify-center p-4"
              : "items-end"
      )}
      style={{ backgroundColor: SCRIM }}
    >
      {panel}
    </div>
  );

  if (typeof document === "undefined") return overlay;
  return createPortal(overlay, document.body);
}
