import { cn } from "@/utils/utils";

export type M1SealState = "verified" | "checking" | "failed" | "neutral";

export type M1SealSize = 14 | 16 | 24 | 40;

export interface M1SealProps {
  state: M1SealState;
  size?: M1SealSize;
  /**
   * Accessible name for status contexts, e.g. "Verified". When omitted the
   * seal is decorative and hidden from assistive technology.
   */
  label?: string;
  className?: string;
}

const toneClasses: Record<M1SealState, string> = {
  verified: "text-m1-verify",
  checking: "text-m1-ink-3",
  failed: "text-m1-danger",
  neutral: "text-m1-ink-3"
};

/**
 * The seal is Cottage's state mark, not a logo: an outer ring, a centre dot,
 * and a short tail. Verified is verdigris, checking is a static dashed ring,
 * failed is danger with a slash, and neutral is ink-3. Colour always comes from
 * `currentColor`, so the mark inherits the surrounding tone if needed.
 */
export function M1Seal({ state, size = 16, label, className }: M1SealProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 20 20"
      fill="none"
      focusable="false"
      role={label ? "img" : undefined}
      aria-label={label}
      aria-hidden={label ? undefined : true}
      className={cn("shrink-0", toneClasses[state], className)}
    >
      <circle
        cx="10"
        cy="10"
        r="7.15"
        stroke="currentColor"
        strokeWidth="1.25"
        strokeDasharray={state === "checking" ? "2.1 2.1" : undefined}
      />

      {state === "failed" ? (
        <path
          d="M6.2 13.8 13.8 6.2"
          stroke="currentColor"
          strokeWidth="1.25"
          strokeLinecap="round"
        />
      ) : (
        <>
          <circle cx="10" cy="10" r="1.6" fill="currentColor" />
          <path
            d="M10 17.15 10.9 19.1"
            stroke="currentColor"
            strokeWidth="1.25"
            strokeLinecap="round"
          />
        </>
      )}
    </svg>
  );
}
