import { type ClassValue, clsx } from "clsx";
import { useEffect, useState } from "react";
import { extendTailwindMerge } from "tailwind-merge";

// Tailwind breakpoint for md: (consistent with Tailwind's default)
export const MD_BREAKPOINT = 768;

/**
 * `tailwind-merge` only knows Tailwind's stock type scale, so it reads the M1
 * steps (`text-m1-sm`, `text-m1-2xs`, …) as text *colours* and drops whichever
 * of size and colour comes first. Declaring the custom sizes restores the
 * distinction: a size and a colour now survive together, while two sizes still
 * resolve to the last one.
 */
const twMerge = extendTailwindMerge({
  extend: {
    classGroups: {
      "font-size": [
        {
          text: [
            "m1-2xs",
            "m1-xs",
            "m1-sm",
            "m1-body",
            "m1-title",
            "m1-heading",
            "m1-display",
            "m1-hero",
            "m1-hero-lg",
            "m1-code",
            "m1-brand",
            "m1-brand-lg"
          ]
        }
      ]
    }
  }
});

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs));
}

/**
 * Hook to detect if the viewport is mobile size
 * Uses Tailwind's md breakpoint (768px) for consistency
 */
export function useIsMobile() {
  // Initialize with correct value to prevent flash of incorrect content
  // Also handle server-side rendering with typeof window check
  const [isMobile, setIsMobile] = useState(() =>
    typeof window !== "undefined"
      ? window.matchMedia(`(max-width: ${MD_BREAKPOINT - 1}px)`).matches
      : false
  );

  useEffect(() => {
    // Create media query list
    const mediaQuery = window.matchMedia(`(max-width: ${MD_BREAKPOINT - 1}px)`);

    // Function to handle media query changes
    const handleMediaChange = (e: MediaQueryListEvent) => {
      setIsMobile(e.matches);
    };

    // Use addListener for broader browser support
    if ("addEventListener" in mediaQuery) {
      mediaQuery.addEventListener("change", handleMediaChange);
    } else {
      // For older browsers - using type assertion for deprecated method
      (mediaQuery as MediaQueryList).addListener(handleMediaChange);
    }

    // Cleanup
    return () => {
      if ("removeEventListener" in mediaQuery) {
        mediaQuery.removeEventListener("change", handleMediaChange);
      } else {
        // For older browsers - using type assertion for deprecated method
        (mediaQuery as MediaQueryList).removeListener(handleMediaChange);
      }
    };
  }, []);

  return isMobile;
}

/**
 * Hook to detect landscape orientation on short screens (e.g. phones in landscape).
 * These viewports are wider than the md breakpoint but too short for desktop layouts.
 */
export function useIsLandscapeMobile() {
  const QUERY = "(orientation: landscape) and (max-height: 500px)";

  const [matches, setMatches] = useState(() =>
    typeof window !== "undefined" ? window.matchMedia(QUERY).matches : false
  );

  useEffect(() => {
    const mediaQuery = window.matchMedia(QUERY);

    const handleMediaChange = (e: MediaQueryListEvent) => {
      setMatches(e.matches);
    };

    if ("addEventListener" in mediaQuery) {
      mediaQuery.addEventListener("change", handleMediaChange);
    } else {
      (mediaQuery as MediaQueryList).addListener(handleMediaChange);
    }

    return () => {
      if ("removeEventListener" in mediaQuery) {
        mediaQuery.removeEventListener("change", handleMediaChange);
      } else {
        (mediaQuery as MediaQueryList).removeListener(handleMediaChange);
      }
    };
  }, []);

  return matches;
}

export function useClickOutside(
  ref: React.RefObject<HTMLElement>,
  callback: (event: MouseEvent | TouchEvent) => void
) {
  useEffect(() => {
    function handleClickOutside(event: MouseEvent | TouchEvent) {
      if (ref.current && !ref.current.contains(event.target as Node)) {
        callback(event);
      }
    }

    document.addEventListener("mousedown", handleClickOutside);
    document.addEventListener("touchstart", handleClickOutside);

    return () => {
      document.removeEventListener("mousedown", handleClickOutside);
      document.removeEventListener("touchstart", handleClickOutside);
    };
  }, [ref, callback]);
}

export const QUICK_MODEL_ALIAS = "auto:quick";
export const POWERFUL_MODEL_ALIAS = "auto:powerful";

const MODEL_NAME_ALIASES: Record<string, string> = {
  quick: QUICK_MODEL_ALIAS,
  powerful: POWERFUL_MODEL_ALIAS
};

export function aliasModelName(modelName: string | undefined): string {
  if (!modelName) return "";

  return MODEL_NAME_ALIASES[modelName] ?? modelName;
}

export function migrateStickyModelName(modelName: string | undefined): string {
  if (!modelName) return "";

  return aliasModelName(modelName);
}
