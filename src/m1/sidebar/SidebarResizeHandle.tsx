import { useCallback, useEffect, useRef, useState } from "react";
import type { KeyboardEvent as ReactKeyboardEvent, PointerEvent as ReactPointerEvent } from "react";
import { cn } from "@/utils/utils";

export type SidebarResizeHandleProps = {
  /** The rail width in force at this viewport. */
  width: number;
  minWidth: number;
  maxWidth: number;
  /**
   * Reports every width the reader chooses. A pointer drag reports its final
   * value with `commit` true on release; a keypress commits at once.
   */
  onChange: (width: number, commit: boolean) => void;
  /** Clears the stored width and returns to the rem default. */
  onReset: () => void;
};

/** Pointer travel lands on the 4px grid, so the transcript does not reflow per pixel. */
const POINTER_STEP = 4;
const KEY_STEP = 8;
const KEY_COARSE_STEP = 32;

function snapToPointerGrid(value: number): number {
  return Math.round(value / POINTER_STEP) * POINTER_STEP;
}

/**
 * The rail's resize target.
 *
 * The seam is the column's right hairline, so the target starts on that edge
 * and runs 28px from it into the chat. The hover hairline and the grip draw on
 * that edge; the drag target keeps that 28px reach and its 44px coarse-pointer
 * hit area, and the width memory is untouched. The coarse area is anchored on
 * the edge rather than centred on the strip, so it never reaches across the
 * rail's scrollbar. The hairline and the grip run the column's full height,
 * because the column itself does, and the grip's marks sit on the seam instead
 * of beside it.
 *
 * The grip appears on hover, on keyboard focus, and permanently on touch, so
 * the control is never invisible without a pointer.
 *
 * The handle is a window splitter, not a slider: `role="separator"` with
 * orientation and a value range is what assistive technology expects, and it
 * is the only way to resize the rail without a pointer. Left and right move
 * by 8px, Shift moves by 32px, Home and End jump to the bounds, Enter and
 * double-click restore the default.
 *
 * The drag is direct manipulation: no width transition, and the width is read
 * from the rail at pointer-down so a viewport clamp cannot make the handle
 * jump under the cursor.
 */
export function SidebarResizeHandle({
  width,
  minWidth,
  maxWidth,
  onChange,
  onReset
}: SidebarResizeHandleProps) {
  const [dragging, setDragging] = useState(false);
  const viewportWidth = typeof window === "undefined" ? 0 : window.innerWidth;
  const widthPercent =
    viewportWidth > 0 ? Math.max(1, Math.round((width / viewportWidth) * 100)) : null;
  const dragRef = useRef<{ pointerId: number; startX: number; startWidth: number } | null>(null);
  /** The live width of the current gesture; the stored value on release. */
  const liveWidthRef = useRef(width);
  /** The frame that will publish the pending width; null when none is booked. */
  const frameRef = useRef<number | null>(null);
  /** The newest width sampled since the last publish. */
  const pendingRef = useRef<number | null>(null);

  /** Publishes the last sampled width, and only that: one write per frame. */
  const flush = () => {
    frameRef.current = null;
    const pending = pendingRef.current;
    if (pending === null) return;
    pendingRef.current = null;
    onChange(pending, false);
  };

  /** Drops a booked frame and the width it would have published. */
  const cancelPendingFrame = () => {
    if (frameRef.current !== null && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(frameRef.current);
    }
    frameRef.current = null;
    pendingRef.current = null;
  };

  useEffect(
    () => () => {
      if (frameRef.current !== null && typeof cancelAnimationFrame === "function") {
        cancelAnimationFrame(frameRef.current);
      }
      frameRef.current = null;
      pendingRef.current = null;
    },
    []
  );

  const clamp = useCallback(
    (next: number) => Math.min(maxWidth, Math.max(minWidth, next)),
    [maxWidth, minWidth]
  );

  const pointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    const element = event.currentTarget;
    const rail = element.parentElement;
    const startWidth = rail === null ? width : rail.getBoundingClientRect().width;

    dragRef.current = { pointerId: event.pointerId, startX: event.clientX, startWidth };
    liveWidthRef.current = clamp(startWidth);
    setDragging(true);
    // Focus explicitly so the splitter takes the keyboard after the drag. The
    // pointer's default is deliberately not prevented: Chromium still has to
    // produce the click pair that a double-click reset depends on, and
    // `select-none` already stops the drag from selecting text.
    element.focus({ preventScroll: true });
    element.setPointerCapture(event.pointerId);
  };

  const pointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (drag === null || event.pointerId !== drag.pointerId) return;

    const next = clamp(snapToPointerGrid(drag.startWidth + event.clientX - drag.startX));
    if (next === liveWidthRef.current) return;

    liveWidthRef.current = next;
    // One write per frame: a 240 Hz pointer must not resize the rail, reflow the
    // shell and repaint the transcript on every sample. The newest sample wins;
    // when no frame is booked this one is the one that paints.
    pendingRef.current = next;
    if (frameRef.current !== null) return;
    if (typeof requestAnimationFrame === "function") {
      frameRef.current = requestAnimationFrame(flush);
      return;
    }
    flush();
  };

  const endDrag = (event: ReactPointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (drag === null || event.pointerId !== drag.pointerId) return;

    dragRef.current = null;
    // The release commits below, so a frame still booked must not follow it and
    // report the same width as a live change after the gesture ended.
    cancelPendingFrame();
    setDragging(false);
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
    // A click, or a drag that the viewport clamp held at its start, must not
    // rewrite a wider stored preference with the narrow width on screen.
    if (liveWidthRef.current !== drag.startWidth) onChange(liveWidthRef.current, true);
  };

  const reset = () => {
    // A reset during a drag cancels that gesture; the pointer's own release
    // then has nothing to commit, and no booked frame may revive the width the
    // reader just cleared.
    dragRef.current = null;
    cancelPendingFrame();
    setDragging(false);
    onReset();
  };

  const keyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    const step = event.shiftKey ? KEY_COARSE_STEP : KEY_STEP;
    let next: number | null = null;

    switch (event.key) {
      case "ArrowLeft":
        next = width - step;
        break;
      case "ArrowRight":
        next = width + step;
        break;
      case "Home":
        next = minWidth;
        break;
      case "End":
        next = maxWidth;
        break;
      case "Enter":
        event.preventDefault();
        reset();
        return;
      default:
        return;
    }

    event.preventDefault();
    const clamped = clamp(next);
    // At a viewport-clamped bound the visible width is already the maximum. A
    // keypress there is a no-op: committing it would erase a wider preference
    // that the window clamp — not the reader — is hiding.
    if (clamped === width) return;

    liveWidthRef.current = clamped;
    onChange(clamped, true);
  };

  return (
    <>
      {/* A transparent shield owns the cursor and the selection while the rail
          is dragged, because every hover target underneath would otherwise
          fight the resize cursor. It must be a sibling of the handle: the
          handle is transformed, so a `fixed` child would resolve against the
          12px strip instead of the viewport. */}
      {dragging ? (
        <div
          aria-hidden="true"
          data-testid="m1-sidebar-resize-shield"
          className="fixed inset-0 z-50 cursor-col-resize select-none"
        />
      ) : null}
      <div
        role="separator"
        aria-orientation="vertical"
        aria-label="Resize sidebar"
        aria-controls="m1-sidebar"
        aria-valuemin={minWidth}
        aria-valuemax={maxWidth}
        aria-valuenow={width}
        aria-valuetext={
          widthPercent === null ? "Sidebar width" : `Sidebar width, about ${widthPercent} percent`
        }
        title="Drag to resize. Double-click to reset."
        tabIndex={0}
        data-testid="m1-sidebar-resizer"
        data-dragging={dragging ? "true" : undefined}
        onPointerDown={pointerDown}
        onPointerMove={pointerMove}
        onPointerUp={endDrag}
        onPointerCancel={endDrag}
        onLostPointerCapture={endDrag}
        onDoubleClick={reset}
        onKeyDown={keyDown}
        className={cn(
          // ui-focus: the ring is on the full-height target, not the 12×32
          // grip. Focus is instant: the ring is a box-shadow, never faded.
          "group absolute inset-y-0 left-full z-20 w-7 cursor-col-resize touch-none select-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-m1-signal-text [@media(hover:none)]:w-6",
          // The visual strip stays at the seam; coarse pointers get a 44px hit
          // area anchored on the rail edge and reaching into the chat. It is
          // deliberately not centred on the strip: centring would reach into
          // the rail and cover its scrollbar, so a thumb drag on the scrollbar
          // would resize the rail instead of scrolling.
          "[@media(pointer:coarse)]:after:absolute [@media(pointer:coarse)]:after:inset-y-0 [@media(pointer:coarse)]:after:left-0 [@media(pointer:coarse)]:after:w-11 [@media(pointer:coarse)]:after:content-['']"
        )}
      >
        {/* The boundary: the column's own hairline until the reader reaches
          for it. The strip starts at the rail's right side and the line sits
          at its left edge, exactly on the column's 1px border, so hover
          replaces that line instead of drawing a second, two-tone seam. */}
        <span
          aria-hidden="true"
          className={cn(
            "pointer-events-none absolute inset-y-0 left-0 w-px bg-transparent transition-colors duration-120 ease-m1-out group-hover:bg-m1-line-strong group-focus-visible:bg-m1-signal group-focus-visible:transition-none",
            dragging && "w-0.5 bg-m1-signal group-hover:bg-m1-signal"
          )}
        />

        {/* The grip: three ink marks in a paper tab on the seam. It is a
          control boundary, so the border reads at 3:1. `-translate-x-1/2`
          centres the tab on the column hairline, so the marks draw on the seam
          instead of hanging in the chat gutter beside it. */}
        <span
          aria-hidden="true"
          className={cn(
            "pointer-events-none absolute left-0 top-1/2 flex h-8 w-3 -translate-x-1/2 -translate-y-1/2 flex-col items-center justify-center gap-1 rounded-full border border-m1-line-strong bg-m1-surface opacity-0 transition-opacity duration-120 ease-m1-out group-hover:opacity-100 group-focus-visible:opacity-100 [@media(hover:none)]:opacity-100",
            dragging && "border-m1-signal opacity-100"
          )}
        >
          <span className="h-0.5 w-0.5 rounded-full bg-m1-ink-3" />
          <span className="h-0.5 w-0.5 rounded-full bg-m1-ink-3" />
          <span className="h-0.5 w-0.5 rounded-full bg-m1-ink-3" />
        </span>
      </div>
    </>
  );
}
