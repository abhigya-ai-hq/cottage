import { cn } from "@/utils/utils";
import { connectorMarkAsset, connectorMonogram } from "./connectorMarks";

export interface ConnectorMarkProps {
  /** The catalog id. An unknown id falls back to the name's first letter. */
  readonly id: string;
  /** The display name, used for the monogram only. */
  readonly name: string;
  readonly className?: string;
  /**
   * `housing` seats the mark on the tile's 44 px bordered box. `inline` is the
   * 20 px mark the sheets use beside a title.
   */
  readonly variant?: "inline" | "housing";
}

/**
 * One provider logo. Each visible catalog id resolves to a local full-colour
 * logo asset; a monochrome dark mark is inverted in dark mode so it stays
 * visible on the dark housing. The mark is decorative: the tile always writes
 * the provider's name beside it, so the image carries no accessible name.
 */
export function ConnectorMark({ id, name, className, variant = "inline" }: ConnectorMarkProps) {
  const asset = connectorMarkAsset(id);
  const housing = variant === "housing";
  const box = cn(
    "flex shrink-0 items-center justify-center",
    housing ? "h-11 w-11 rounded-m1-xs border border-m1-line bg-m1-surface" : "h-6 w-6",
    className
  );

  if (asset === null) {
    return (
      <span
        aria-hidden="true"
        data-testid={`m1-connector-monogram-${id}`}
        className={cn(
          box,
          "text-m1-2xs font-semibold uppercase leading-4 text-m1-ink-2",
          housing ? null : "rounded-m1-xs bg-m1-surface-2"
        )}
      >
        {connectorMonogram(name)}
      </span>
    );
  }

  return (
    <span aria-hidden="true" className={box}>
      <img
        src={asset.src}
        alt=""
        aria-hidden="true"
        draggable={false}
        className={cn(
          asset.wide ? (housing ? "h-auto w-8" : "h-auto w-6") : housing ? "h-6 w-6" : "h-5 w-5",
          "object-contain",
          asset.invertInDark ? "dark:brightness-0 dark:invert" : null
        )}
      />
    </span>
  );
}
