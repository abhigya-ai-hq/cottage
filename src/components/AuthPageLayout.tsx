import type { MouseEvent, ReactNode } from "react";
import { M1Wordmark } from "@/m1/ui/M1Wordmark";
import { appUrl } from "@/config/domains";
import { openExternalUrl } from "@/utils/openUrl";
import { isTauri } from "@/utils/platform";

function isNativeShell(): boolean {
  try {
    return isTauri();
  } catch {
    return false;
  }
}

function legalHref(path: "/terms" | "/privacy"): string {
  return isNativeShell() ? appUrl(path) : path;
}

function openInSystemBrowser(event: MouseEvent<HTMLAnchorElement>, url: string): void {
  if (!isNativeShell()) return;
  event.preventDefault();
  void openExternalUrl(url);
}

export type AuthPageVariant = "centered" | "split";

export type AuthPageWidth = "auth" | "recovery" | "devices" | "unconfigured";

const columnWidth: Record<AuthPageWidth, string> = {
  /** 360: the sign-in form. */
  auth: "max-w-[22.5rem]",
  /** 480: device approval and the onboarding gates. */
  recovery: "max-w-[30rem]",
  /** 560: the devices deep link. */
  devices: "max-w-[35rem]",
  /** 420: a build that cannot run this app. */
  unconfigured: "max-w-[26.25rem]"
};

export interface AuthPageLayoutProps {
  title: string;
  description?: string;
  /** A mono micro-label above the title (the sign-in threshold). */
  eyebrow?: string;
  children?: ReactNode;
  testId?: string;
  media?: ReactNode;
  /** Rendered 12px above the title (the devices back link). */
  aboveTitle?: ReactNode;
  align?: "left" | "center";
  /** Centered task pages only; the split sheet has its own fixed width. */
  width?: AuthPageWidth;
  /** Device results close the flow; they do not need legal links. */
  footer?: boolean;
  /**
   * `split` is the sign-in threshold: a sand panel and a centered 360px form
   * above 1024px. `centered` is every task page. Below 1024 both are one
   * column.
   */
  variant?: AuthPageVariant;
}

const DEFAULT_TITLE =
  "text-balance font-sans text-m1-display font-semibold leading-[2.125rem] tracking-[-0.022em] text-m1-ink";

const DEFAULT_DESCRIPTION = "mt-2 max-w-[42ch] text-pretty text-m1-body text-m1-ink-2";

/**
 * Router-free auth page shell shared by every pre-chat screen.
 *
 * The M1 entry points (webview sign-in, `/device`, `/sessions`, and Storybook)
 * are mounted before or outside the TanStack router, so this layout uses plain
 * anchors instead of router links. The wordmark is a lockup, not a link: the app
 * is a single document and nothing on this screen may reload the webview. Only
 * the legal links remain interactive, and they open outside the native shell.
 *
 * `split` is a threshold, not a decoration: a sand panel carries the product
 * statement and the form sits on paper beside it. It is used only by sign-in;
 * device approval, devices, and unconfigured builds are tasks, so they stay on
 * the centered column with a top anchor instead of a vertically centered card.
 */
export function AuthPageLayout({
  title,
  description,
  eyebrow,
  children,
  testId,
  media,
  aboveTitle,
  align = "left",
  width = "auth",
  footer = true,
  variant = "centered"
}: AuthPageLayoutProps) {
  const header = (
    <header className="mb-6 flex justify-start lg:mb-8">
      <M1Wordmark size="md" />
    </header>
  );

  const content = (
    <main>
      {media && <div className="mb-5">{media}</div>}
      {aboveTitle && <div className="mb-3">{aboveTitle}</div>}

      <div className={align === "center" ? "text-center" : undefined}>
        {eyebrow && (
          <p className="m1-mono mb-2 text-m1-2xs uppercase leading-4 text-m1-signal-text">
            {eyebrow}
          </p>
        )}
        <h1 className={DEFAULT_TITLE}>{title}</h1>
        {description && (
          <p className={`${DEFAULT_DESCRIPTION}${align === "center" ? " mx-auto" : ""}`}>
            {description}
          </p>
        )}
      </div>

      {children && <div className="mt-6 grid gap-4">{children}</div>}
    </main>
  );

  const legal = footer ? (
    <footer
      className={`flex flex-wrap items-center gap-x-5 gap-y-2 text-m1-2xs leading-4 text-m1-ink-3 ${
        align === "center" ? "justify-center" : ""
      }`}
    >
      {/*
        These are 16px lines with no box of their own. The pseudo-element gives
        each one a 44px square target without widening the footer's 20px gutter
        or moving the text.
      */}
      <a
        href={legalHref("/terms")}
        onClick={(event) => openInSystemBrowser(event, legalHref("/terms"))}
        className="relative transition-colors duration-120 ease-m1-out after:absolute after:left-1/2 after:top-1/2 after:h-11 after:w-11 after:-translate-x-1/2 after:-translate-y-1/2 after:content-[''] hover:text-m1-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-m1-signal-text focus-visible:ring-offset-2"
      >
        Terms
      </a>
      <a
        href={legalHref("/privacy")}
        onClick={(event) => openInSystemBrowser(event, legalHref("/privacy"))}
        className="relative transition-colors duration-120 ease-m1-out after:absolute after:left-1/2 after:top-1/2 after:h-11 after:w-11 after:-translate-x-1/2 after:-translate-y-1/2 after:content-[''] hover:text-m1-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-m1-signal-text focus-visible:ring-offset-2"
      >
        Privacy
      </a>
    </footer>
  ) : null;

  if (variant === "split") {
    return (
      <div
        data-testid={testId}
        data-m1-app
        className="fixed inset-0 z-50 overflow-y-auto overscroll-contain bg-m1-canvas text-m1-ink"
      >
        <div className="flex min-h-full flex-col lg:grid lg:grid-cols-[42%_58%]">
          {/* Below 1024 the panel is gone, so the lockup becomes a sand bar.
              The page draws under the status bar and the display cutout, and
              this surface starts at the window's top edge, so the bar carries
              the inset itself: the sand reaches the edge and the wordmark
              clears the bar the system paints over it. */}
          <div className="m1-auth-sand-mobile flex items-center justify-center px-6 pb-5 pt-[calc(var(--m1-safe-t)+20px)] lg:hidden">
            <M1Wordmark size="md" />
          </div>

          <aside
            data-testid="m1-auth-brand-panel"
            className="m1-auth-sand relative hidden overflow-hidden lg:grid lg:place-items-center lg:p-10"
          >
            <div
              aria-hidden="true"
              className="m1-auth-sand-frame pointer-events-none absolute inset-5"
            />
            <div className="relative flex flex-col items-center gap-6 text-center">
              <div className="flex flex-col items-center gap-4">
                <span aria-hidden="true" className="m1-auth-quote-box select-none">
                  <span className="m1-auth-quote-mark">&ldquo;</span>
                </span>
                <p className="m1-serif max-w-[40ch] text-balance text-m1-title font-semibold">
                  Your words are encrypted before they leave this device. We can't read them, train
                  on them or sell them.
                </p>
              </div>
              <M1Wordmark size="md" />
            </div>
          </aside>

          <div className="flex flex-1 flex-col px-6 pt-10 pb-[calc(var(--m1-safe-b)+40px)] sm:px-10 lg:px-24 lg:py-24">
            <div className="mx-auto my-auto flex w-full max-w-[22.5rem] flex-col">
              {content}
              {legal && <div className="mt-8">{legal}</div>}
            </div>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div
      data-testid={testId}
      data-m1-app
      className="fixed inset-0 z-50 overflow-y-auto overscroll-contain bg-m1-canvas text-m1-ink"
    >
      <div className="flex min-h-full justify-center px-6 pb-[calc(var(--m1-safe-b)+64px)] pt-[calc(var(--m1-safe-t)+96px)]">
        <div className={`flex w-full flex-col ${columnWidth[width]}`}>
          {header}
          {content}
          {legal && <div className="mt-12">{legal}</div>}
        </div>
      </div>
    </div>
  );
}
