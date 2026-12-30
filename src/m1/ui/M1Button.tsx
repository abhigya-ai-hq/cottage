import * as React from "react";
import { Slot } from "@radix-ui/react-slot";

import { cn } from "@/utils/utils";

export type M1ButtonVariant = "primary" | "secondary" | "ghost" | "danger";

/**
 * `sm` 28px · `md` 32px · `default` 36px · `lg` 44px, then 40px from 640px.
 * When omitted, the variant picks its own resting height. Every size carries a
 * 44px minimum hit area. `lg` needs it above 640px, where `sm:h-10` makes the
 * control 40px; that breakpoint is width, not pointer capability, so a tablet
 * gets the same target as a phone.
 */
export type M1ButtonSize = "sm" | "md" | "default" | "lg";

export interface M1ButtonProps extends React.ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: M1ButtonVariant;
  size?: M1ButtonSize;
  asChild?: boolean;
}

/**
 * A 44px minimum hit area that does not change the visual footprint. This is
 * the `M1IconButton` pseudo-element technique, sized from the button instead of
 * a fixed square: `w-full`/`h-full` keep the area aligned to the control, so a
 * wide button does not grow sideways into its neighbour, and
 * `min-w-11`/`min-h-11` raise it to 44px where the control is smaller.
 *
 * The inverse also holds: a control under 44px grows by (44 - size) / 2 per
 * side, so an 8px gap is not enough. Keep a stacked or wrapped pair at 12px or
 * more, and give two `sm` buttons 16px. The narrowest button today is about
 * 59px, so `min-w-11` never engages; a short new label would make it grow.
 */
const hitAreaClasses =
  "relative after:absolute after:left-1/2 after:top-1/2 after:h-full after:w-full after:min-h-11 after:min-w-11 after:-translate-x-1/2 after:-translate-y-1/2 after:content-['']";

const sizeClasses: Record<M1ButtonSize, string> = {
  sm: `h-7 px-2.5 ${hitAreaClasses}`,
  md: `h-8 px-3 ${hitAreaClasses}`,
  default: `h-9 px-4 ${hitAreaClasses}`,
  lg: `h-11 px-4 sm:h-10 ${hitAreaClasses}`
};

const variantClasses: Record<M1ButtonVariant, string> = {
  primary: "bg-m1-signal font-semibold text-m1-on-signal hover:bg-m1-signal-hover",
  secondary:
    "border border-m1-line-strong bg-m1-surface font-medium text-m1-ink hover:bg-m1-surface-2",
  ghost: "bg-transparent font-medium text-m1-ink-3 hover:bg-m1-surface-2 hover:text-m1-ink",
  danger: "bg-m1-danger font-semibold text-m1-on-danger hover:bg-m1-danger-hover"
};

const defaultSizeForVariant: Record<M1ButtonVariant, M1ButtonSize> = {
  primary: "default",
  secondary: "md",
  ghost: "sm",
  danger: "default"
};

export const M1Button = React.forwardRef<HTMLButtonElement, M1ButtonProps>(
  ({ className, variant = "primary", size, type = "button", asChild = false, ...props }, ref) => {
    const Comp = asChild ? Slot : "button";
    const resolvedSize = size ?? defaultSizeForVariant[variant];

    return (
      <Comp
        ref={ref}
        type={asChild ? undefined : type}
        className={cn(
          "m1-button m1-press inline-flex select-none items-center justify-center gap-2 whitespace-nowrap rounded-m1-sm font-sans text-m1-sm",
          variantClasses[variant],
          sizeClasses[resolvedSize],
          className
        )}
        {...props}
      />
    );
  }
);

M1Button.displayName = "M1Button";
