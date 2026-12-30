import { useReadAloud, type ReadAloudEngine } from "../voice";

/**
 * The chat's one read-aloud live region.
 *
 * The speaker control sits on every completed turn, but a live region per turn
 * would make N mounted regions receive the same string: a screen reader would
 * repeat it, or interleave two copies mid-sentence. There is one region for the
 * whole transcript, it is outside the log's own `role="log"` region, and it is
 * always visually hidden so announcing never moves the page.
 */
export function M1ReadAloudAnnouncer({ engine }: { engine?: ReadAloudEngine }) {
  const { announcement } = useReadAloud(engine);

  return (
    <p
      data-testid="m1-read-aloud-announcement"
      role="status"
      aria-live="polite"
      aria-atomic="true"
      className="m1-sr-only pointer-events-none"
    >
      {announcement}
    </p>
  );
}
