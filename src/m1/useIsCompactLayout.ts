import { useEffect, useState } from "react";
import { MD_BREAKPOINT } from "@/utils/utils";

/**
 * Below `md` the shell is a drawer; a phone held sideways is wider than that
 * (844×390 is the common iPhone band), but it is still a phone: the rail plus a
 * 468px transcript floor does not fit in 390px of height, and the desktop rail
 * would leave the header and composer fighting it.
 *
 * The height leg is gated on a coarse pointer on purpose. A short desktop
 * window — 1280×480 with a mouse — has nothing to do with a phone's keyboard
 * and keeps its rail; only a touch viewport gets the drawer from its shape.
 *
 * The second query is the CSS counterpart of `.m1-compact-drawer` in `m1.css`;
 * the two must change together or the drawer is rendered but hidden.
 */
const COMPACT_QUERIES = [
  `(max-width: ${MD_BREAKPOINT - 1}px)`,
  "(pointer: coarse) and (orientation: landscape) and (max-height: 500px)"
] as const;

/**
 * Test- and SSR-safe viewport query. `window.matchMedia` is absent in the Bun
 * renderer, so the effect no-ops instead of throwing; the CSS breakpoints still
 * drive the visual layout.
 */
export function useIsCompactLayout(): boolean {
  const [compact, setCompact] = useState(false);

  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
    const queries = COMPACT_QUERIES.map((query) => window.matchMedia(query));
    const update = () => setCompact(queries.some((query) => query.matches));

    update();
    for (const query of queries) query.addEventListener("change", update);
    return () => {
      for (const query of queries) query.removeEventListener("change", update);
    };
  }, []);

  return compact;
}
