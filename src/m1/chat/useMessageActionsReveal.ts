import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useSyncExternalStore,
  type PointerEvent as ReactPointerEvent,
  type RefObject
} from "react";

/**
 * Which turn's controls are open. A phone has no hover to hide copy, read
 * aloud, regenerate, edit and branch behind, so they used to paint permanently
 * and the transcript read as a column of buttons. One open turn at a time is
 * the fix: opening another closes the first, and an outside press, a scroll or
 * leaving the turn closes it.
 */
let revealedId: string | null = null;
const listeners = new Set<() => void>();
function emit(): void {
  for (const listener of [...listeners]) listener();
}
/** Opens `id`, closing whichever turn was open before. */
export function revealMessageActions(id: string): void {
  if (revealedId === id) return;
  revealedId = id;
  emit();
}
/** Closes `id`, or whichever turn is open when `id` is omitted. */
export function hideMessageActions(id?: string): void {
  if (revealedId === null) return;
  if (id !== undefined && id !== revealedId) return;
  revealedId = null;
  emit();
}
export function revealedMessageActionsId(): string | null {
  return revealedId;
}
export function subscribeToMessageActions(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
const TAP_SLOP_PX = 10;
/** A tap on one of these acts on what it landed on, not on the turn. */
const INTERACTIVE_SELECTOR =
  'a,button,input,textarea,select,summary,label,[contenteditable],[role="button"],[role="link"]';
interface Gesture {
  readonly pointerId: number;
  readonly x: number;
  readonly y: number;
  /** The press started on a control or a selection, so it must not toggle. */
  readonly ignored: boolean;
}
/** A stylus on a hover-less tablet behaves like a finger. */
function isTapPointer(pointerType: string): boolean {
  return pointerType === "touch" || pointerType === "pen";
}
function selectionInside(root: HTMLElement | null): boolean {
  if (typeof window === "undefined" || typeof window.getSelection !== "function") return false;
  const selection = window.getSelection();
  if (selection === null || selection.isCollapsed) return false;
  const anchor = selection.anchorNode;
  return root !== null && anchor !== null && root.contains(anchor);
}
function isInteractive(target: EventTarget | null): boolean {
  const candidate = target as EventTarget & { closest?: (selector: string) => unknown };
  return (
    typeof candidate?.closest === "function" && candidate.closest(INTERACTIVE_SELECTOR) !== null
  );
}
export interface MessageActionsRevealBind<T extends HTMLElement = HTMLElement> {
  readonly ref: RefObject<T>;
  readonly onPointerDown: (event: ReactPointerEvent<T>) => void;
  readonly onPointerUp: (event: ReactPointerEvent<T>) => void;
  readonly onPointerCancel: () => void;
}
/**
 * The shared statement every action surface reads from the turn root. Keyboard
 * focus uses `:focus-visible`, not `:focus-within`: a pointer click on Copy
 * moves focus into the turn but must not keep the row painted after the
 * pointer leaves.
 */
export const REVEALED_ON_TURN =
  "group-data-[revealed=true]/turn:pointer-events-auto group-data-[revealed=true]/turn:opacity-100 group-has-[:focus-visible]/turn:pointer-events-auto group-has-[:focus-visible]/turn:opacity-100";
export interface MessageActionsReveal<T extends HTMLElement = HTMLElement> {
  readonly revealed: boolean;
  readonly bind: MessageActionsRevealBind<T>;
}
/**
 * Binds one turn to the store. A fine pointer is left to hover and keyboard
 * focus; a finger or pen toggles on a short tap that did not start on a
 * control, land inside this turn's selection, or travel more than
 * {@link TAP_SLOP_PX}.
 */
export function useMessageActionsReveal<T extends HTMLElement = HTMLElement>(
  id: string
): MessageActionsReveal<T> {
  const revealed = useSyncExternalStore(
    subscribeToMessageActions,
    () => revealedId === id,
    () => false
  );
  const rootRef = useRef<T>(null);
  const gesture = useRef<Gesture | null>(null);
  const onPointerDown = useCallback((event: ReactPointerEvent<HTMLElement>) => {
    gesture.current = isTapPointer(event.pointerType)
      ? {
          pointerId: event.pointerId,
          x: event.clientX,
          y: event.clientY,
          ignored:
            isInteractive(event.target) || selectionInside(rootRef.current as HTMLElement | null)
        }
      : null;
  }, []);
  const onPointerUp = useCallback(
    (event: ReactPointerEvent<HTMLElement>) => {
      const start = gesture.current;
      gesture.current = null;
      if (start === null || start.ignored || !isTapPointer(event.pointerType)) return;
      if (event.pointerId !== start.pointerId) return;
      if (isInteractive(event.target) || selectionInside(rootRef.current as HTMLElement | null)) {
        return;
      }
      const dx = event.clientX - start.x;
      const dy = event.clientY - start.y;
      if (dx * dx + dy * dy > TAP_SLOP_PX * TAP_SLOP_PX) return;
      if (revealedId === id) hideMessageActions(id);
      else revealMessageActions(id);
    },
    [id]
  );
  const onPointerCancel = useCallback(() => {
    gesture.current = null;
  }, []);
  useEffect(() => {
    if (typeof document === "undefined") return;
    // Capture, so a stopped scroll still closes and the outside press is seen
    // before any component's own tap handling.
    const dismissOutside = (event: Event): void => {
      const root = rootRef.current;
      if (root !== null && event.target !== null && root.contains(event.target as Node)) return;
      hideMessageActions(id);
    };
    const dismissOnScroll = (): void => hideMessageActions(id);
    document.addEventListener("pointerdown", dismissOutside, true);
    document.addEventListener("scroll", dismissOnScroll, true);
    return () => {
      document.removeEventListener("pointerdown", dismissOutside, true);
      document.removeEventListener("scroll", dismissOnScroll, true);
    };
  }, [id]);
  // A turn that leaves the transcript must not leave a stale open id behind.
  useEffect(() => () => hideMessageActions(id), [id]);
  const bind = useMemo<MessageActionsRevealBind<T>>(
    () => ({ ref: rootRef, onPointerDown, onPointerUp, onPointerCancel }),
    [onPointerCancel, onPointerDown, onPointerUp]
  );
  return { revealed, bind };
}
