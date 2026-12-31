import { cn } from "@/utils/utils";
import {
  connectorBrand,
  connectorLocalMark,
  connectorMark,
  connectorMonogram
} from "./connectorMarks";

export interface ConnectorMarkProps {
  /** The catalog id. An unknown id falls back to the name's first letter. */
  readonly id: string;
  /** The display name, used for the monogram only. */
  readonly name: string;
  readonly className?: string;
  /**
   * `housing` seats the mark on the tile's 44 px bordered box. `inline` is the
   * 24 px mark the sheets use beside a title.
   */
  readonly variant?: "inline" | "housing";
}

/**
 * One provider mark. A brand with a published colour is drawn in it; a
 * near-black mark inherits the surrounding ink so it survives dark. The mark is
 * decorative: the tile always writes the provider's name beside it, so the svg
 * carries no accessible name of its own.
 */
export function ConnectorMark({ id, name, className, variant = "inline" }: ConnectorMarkProps) {
  const icon = connectorMark(id);
  const local = connectorLocalMark(id);
  const brand = connectorBrand(id);
  const housing = variant === "housing";
  const box = cn(
    "flex shrink-0 items-center justify-center",
    housing ? "h-11 w-11 rounded-m1-xs border border-m1-line bg-m1-surface" : "h-6 w-6",
    className
  );

  if (local !== null) {
    return (
      <span
        aria-hidden="true"
        className={box}
        style={brand === null ? undefined : { color: brand }}
      >
        <svg
          viewBox={local.viewBox}
          role="presentation"
          focusable="false"
          fill="currentColor"
          className={housing ? "h-6 w-6" : "h-5 w-5"}
        >
          {local.image === undefined ? (
            local.paths.map((path) => (
              <path key={path.d} d={path.d} fill={path.fill} fillRule={path.fillRule} />
            ))
          ) : (
            <image href={local.image.href} width={local.image.width} height={local.image.height} />
          )}
        </svg>
      </span>
    );
  }

  if (icon === null) {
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
    <span aria-hidden="true" className={box} style={brand === null ? undefined : { color: brand }}>
      <svg
        viewBox="0 0 24 24"
        role="presentation"
        focusable="false"
        className={cn("fill-current", housing ? "h-6 w-6" : "h-5 w-5")}
      >
        <path d={icon.path} />
      </svg>
    </span>
  );
}
