import { cn } from "@/utils/utils";

export type M1WordmarkSize = "sm" | "md" | "lg";

export interface M1WordmarkProps {
  className?: string;
  /**
   * `sm` is the 17 px rail lockup; `md` is the 24 px auth and onboarding
   * lockup; `lg` is the 30 px auth brand panel lockup.
   */
  size?: M1WordmarkSize;
  /**
   * @deprecated The official horizontal lockup always includes the mark. Kept
   * so existing call sites keep compiling; it has no effect.
   */
  mark?: boolean;
  /** Element used for the lockup. Defaults to a `div`. */
  as?: "div" | "span";
}

const sizeClasses: Record<M1WordmarkSize, string> = {
  sm: "h-[17px]",
  md: "h-6",
  lg: "h-[30px]"
};

/**
 * The Cottage horizontal lockup: the fingerprint C mark followed by the
 * ExtraLight wordmark, from the official brand set. The light and dark SVGs
 * are separate assets, swapped by the `.dark` root class. The accessible name
 * is always "Cottage"; the artwork is decorative to assistive tech.
 */
export function M1Wordmark({ className, size = "md", as: Component = "div" }: M1WordmarkProps) {
  const imageClasses = cn("block w-auto select-none", sizeClasses[size]);

  return (
    <Component
      role="img"
      aria-label="Cottage"
      className={cn("m1-wordmark inline-flex shrink-0 items-center select-none", className)}
    >
      <img
        src="/brand/cottage-wordmark-light.svg"
        alt=""
        aria-hidden="true"
        draggable={false}
        className={cn(imageClasses, "dark:hidden")}
      />
      <img
        src="/brand/cottage-wordmark-dark.svg"
        alt=""
        aria-hidden="true"
        draggable={false}
        className={cn(imageClasses, "hidden dark:block")}
      />
    </Component>
  );
}
