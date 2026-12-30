import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { ChevronLeft, ChevronRight, Maximize2 } from "lucide-react";
import { cn } from "@/utils/utils";
import { M1Button } from "@/m1/ui/M1Button";
import { M1IconButton } from "@/m1/ui/M1IconButton";
import { M1Sheet } from "@/m1/ui/M1Sheet";

export interface MediaViewerItem {
  readonly id: string;
  readonly src: string;
  readonly alt: string;
  /** Header title; falls back to the alt text. */
  readonly title?: string;
  /** Extra line shown when there is only one item. */
  readonly caption?: string;
}

export interface MediaViewerProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  items: readonly MediaViewerItem[];
  /** Item shown when the viewer opens. */
  startIndex?: number;
  /** What a multi-item sequence counts, such as "Photo" or "Page". */
  noun?: string;
  testId?: string;
}

function clampIndex(index: number, length: number): number {
  if (length <= 0) return 0;
  return Math.min(Math.max(index, 0), length - 1);
}

/**
 * A full-screen image viewer for chat photos and file previews. It composes
 * `M1Sheet`'s viewer variant, so focus, Escape, Back and body scroll locking
 * stay in one overlay system. The image fits the screen by default; tapping
 * it or the "Actual size" control swaps to its natural pixels in a scrollable
 * well so small PDF text can be read.
 */
export function MediaViewer({
  open,
  onOpenChange,
  items,
  startIndex = 0,
  noun = "Photo",
  testId = "m1-media-viewer"
}: MediaViewerProps) {
  const [index, setIndex] = useState(() => clampIndex(startIndex, items.length));
  const [zoomed, setZoomed] = useState(false);
  const stageRef = useRef<HTMLDivElement>(null);
  const boundedIndex = clampIndex(index, items.length);
  const item = items[boundedIndex];
  const multiple = items.length > 1;

  useLayoutEffect(() => {
    if (!open) return;
    setIndex(clampIndex(startIndex, items.length));
    setZoomed(false);
  }, [open, startIndex, items.length]);

  useLayoutEffect(() => {
    setZoomed(false);
  }, [boundedIndex]);

  const step = useCallback(
    (delta: number) => {
      setIndex((current) => clampIndex(current + delta, items.length));
      setZoomed(false);
    },
    [items.length]
  );

  useEffect(() => {
    if (!open || items.length < 2 || typeof window === "undefined") return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "ArrowLeft") {
        event.preventDefault();
        step(-1);
      } else if (event.key === "ArrowRight") {
        event.preventDefault();
        step(1);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [items.length, open, step]);

  useLayoutEffect(() => {
    const scroller = stageRef.current?.parentElement;
    if (scroller !== null && scroller !== undefined && typeof scroller.scrollTo === "function") {
      scroller.scrollTo(0, 0);
    }
  }, [boundedIndex, zoomed]);

  const title = item?.title ?? item?.alt ?? "";
  const description = multiple ? `${noun} ${boundedIndex + 1} of ${items.length}` : item?.caption;

  const footer =
    item === undefined ? undefined : (
      <div
        className={cn("flex items-center gap-2", multiple ? "justify-between" : "justify-center")}
      >
        {multiple ? (
          <M1IconButton
            data-testid="m1-media-viewer-previous"
            aria-label={`Previous ${noun.toLowerCase()}`}
            disabled={boundedIndex === 0}
            onClick={() => step(-1)}
          >
            <ChevronLeft aria-hidden="true" />
          </M1IconButton>
        ) : null}
        <M1Button
          variant="secondary"
          size="default"
          data-testid="m1-media-viewer-zoom"
          aria-pressed={zoomed}
          onClick={() => setZoomed((current) => !current)}
        >
          {zoomed ? "Fit to screen" : "Actual size"}
        </M1Button>
        {multiple ? (
          <M1IconButton
            data-testid="m1-media-viewer-next"
            aria-label={`Next ${noun.toLowerCase()}`}
            disabled={boundedIndex === items.length - 1}
            onClick={() => step(1)}
          >
            <ChevronRight aria-hidden="true" />
          </M1IconButton>
        ) : null}
      </div>
    );

  return (
    <M1Sheet
      open={open && item !== undefined}
      onOpenChange={onOpenChange}
      title={title}
      description={description}
      side="center"
      variant="viewer"
      testId={testId}
      footer={footer}
    >
      {item === undefined ? null : (
        <div
          ref={stageRef}
          data-testid="m1-media-viewer-stage"
          onClick={(event) => {
            if (event.target === event.currentTarget) onOpenChange(false);
          }}
          className="flex h-full w-full"
        >
          <img
            data-testid="m1-media-viewer-image"
            src={item.src}
            alt={item.alt}
            draggable={false}
            title={zoomed ? "Fit to screen" : "Actual size"}
            onClick={() => setZoomed((current) => !current)}
            className={cn(
              "m-auto block rounded-m1-sm border border-m1-line bg-m1-surface object-contain",
              zoomed
                ? "max-h-none max-w-none cursor-zoom-out"
                : "max-h-full max-w-full cursor-zoom-in"
            )}
          />
        </div>
      )}
    </M1Sheet>
  );
}

/**
 * The small expand mark on a media thumbnail. It stays visible on touch, where
 * there is no hover to reveal that the image is a control.
 */
export function MediaExpandBadge({ className }: { className?: string }) {
  return (
    <span
      aria-hidden="true"
      className={cn(
        "pointer-events-none absolute right-2 bottom-2 flex h-6 w-6 items-center justify-center rounded-m1-xs border border-m1-line bg-m1-surface text-m1-ink-2 shadow-m1-pop [&_svg]:h-3 [&_svg]:w-3",
        className
      )}
    >
      <Maximize2 />
    </span>
  );
}
