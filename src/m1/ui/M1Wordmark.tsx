import { cn } from "@/utils/utils";

export type M1WordmarkSize = "sm" | "md" | "lg";

export interface M1WordmarkProps {
  className?: string;
  /**
   * `sm` is the 17/22 rail lockup; `md` is the 24/30 auth and onboarding
   * lockup; `lg` is the 30/38 auth brand panel lockup.
   */
  size?: M1WordmarkSize;
  /**
   * @deprecated The v2 imprint has no arc mark. Kept so existing call sites
   * keep compiling; it renders nothing.
   */
  mark?: boolean;
  /** Element used for the lockup. Defaults to a `div`. */
  as?: "div" | "span";
}

const sizeClasses: Record<M1WordmarkSize, string> = {
  sm: "text-m1-title leading-[1.375rem]",
  md: "text-m1-brand leading-[1.875rem]",
  lg: "text-m1-brand-lg leading-[2.375rem]"
};

/**
 * The M1 imprint: `cottage` in the display face at 700, with tight tracking and
 * a coral full stop as its own span. It is a publisher's mark, not an app icon,
 * so there is no arc and nothing to draw. The accessible name is always
 * "Cottage"; the visible text and period are decorative to assistive tech.
 * On the ink auth brand panel, pass `className="text-m1-auth-ink"`.
 */
export function M1Wordmark({ className, size = "md", as: Component = "div" }: M1WordmarkProps) {
  return (
    <Component
      role="img"
      aria-label="Cottage"
      className={cn(
        "inline-flex select-none items-baseline whitespace-nowrap m1-wordmark tracking-[-0.04em] text-m1-ink",
        sizeClasses[size],
        className
      )}
    >
      <span aria-hidden="true">cottage</span>
      <span aria-hidden="true" className="text-m1-signal">
        .
      </span>
    </Component>
  );
}
