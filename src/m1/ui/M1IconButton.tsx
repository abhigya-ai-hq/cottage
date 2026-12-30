import * as React from "react";

import { cn } from "@/utils/utils";

export type M1IconButtonVariant = "ghost" | "surface";

export interface M1IconButtonProps extends Omit<
  React.ButtonHTMLAttributes<HTMLButtonElement>,
  "aria-label"
> {
  /** Icon-only controls must name their action. */
  "aria-label": string;
  variant?: M1IconButtonVariant;
}

const variantClasses: Record<M1IconButtonVariant, string> = {
  ghost: "text-m1-ink-3 hover:bg-m1-surface-2 hover:text-m1-ink",
  surface:
    "border border-m1-line-strong bg-m1-surface text-m1-ink-2 hover:bg-m1-surface-2 hover:text-m1-ink"
};

/**
 * 28px on desktop, 36px on touch layouts, with a 44px hit area that does not
 * change the visual footprint.
 */
export const M1IconButton = React.forwardRef<HTMLButtonElement, M1IconButtonProps>(
  ({ className, variant = "ghost", type = "button", ...props }, ref) => {
    return (
      <button
        ref={ref}
        type={type}
        className={cn(
          "m1-icon-button m1-press-icon relative inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-m1-xs after:absolute after:left-1/2 after:top-1/2 after:h-11 after:w-11 after:-translate-x-1/2 after:-translate-y-1/2 after:content-[''] md:h-7 md:w-7 [&_svg]:h-4 [&_svg]:w-4 [&_svg]:shrink-0",
          variantClasses[variant],
          className
        )}
        {...props}
      />
    );
  }
);

M1IconButton.displayName = "M1IconButton";
