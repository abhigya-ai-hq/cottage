import { afterEach, describe, expect, test } from "bun:test";
import type { PointerEvent as ReactPointerEvent } from "react";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import {
  hideMessageActions,
  revealedMessageActionsId,
  revealMessageActions,
  subscribeToMessageActions,
  useMessageActionsReveal
} from "./useMessageActionsReveal";
function Probe({ id }: { readonly id: string }) {
  const { revealed, bind } = useMessageActionsReveal<HTMLDivElement>(id);
  return (
    <div data-testid={`probe-${id}`} data-revealed={revealed ? "true" : undefined} {...bind} />
  );
}
/** A target that is plain text in the turn, not a control. */
function target(closestResult: unknown = null): EventTarget {
  return { closest: () => closestResult } as unknown as EventTarget;
}
function pointer(
  targetValue: EventTarget,
  pointerType = "touch",
  clientX = 40,
  clientY = 60,
  pointerId = 1
) {
  return {
    pointerType,
    pointerId,
    clientX,
    clientY,
    target: targetValue
  } as unknown as ReactPointerEvent<HTMLElement>;
}
let renderer: ReactTestRenderer | null = null;
function mount(id: string, inside: EventTarget): void {
  act(() => {
    renderer = create(<Probe id={id} />, {
      createNodeMock: () => ({ contains: (node: unknown) => node === inside })
    });
  });
}
function tap(id: string, value: EventTarget, pointerType = "touch", pointerId = 1): void {
  const node = renderer!.root.findByProps({ "data-testid": `probe-${id}` });
  act(() => node.props.onPointerDown(pointer(value, pointerType, 40, 60, pointerId)));
  act(() => node.props.onPointerUp(pointer(value, pointerType, 40, 60, pointerId)));
}
afterEach(() => {
  act(() => renderer?.unmount());
  renderer = null;
  hideMessageActions();
});
test("one turn opens at a time, hides are scoped, and subscribers hear both", () => {
  let calls = 0;
  const unsubscribe = subscribeToMessageActions(() => {
    calls += 1;
  });
  revealMessageActions("first");
  hideMessageActions("second");
  expect(revealedMessageActionsId()).toBe("first");
  revealMessageActions("second");
  expect(revealedMessageActionsId()).toBe("second");
  hideMessageActions();
  expect(revealedMessageActionsId()).toBeNull();
  unsubscribe();
  revealMessageActions("third");
  expect(calls).toBe(3);
});
describe("a tap on the turn", () => {
  const inside = target();
  test("toggles the controls open and closed", () => {
    mount("tap", inside);
    tap("tap", inside);
    expect(revealedMessageActionsId()).toBe("tap");
    tap("tap", inside);
    expect(revealedMessageActionsId()).toBeNull();
  });
  test("is ignored on a link, on a selection, and after a drag", () => {
    mount("tap", inside);
    tap("tap", target({ tagName: "A" }));
    expect(revealedMessageActionsId()).toBeNull();
    const globals = globalThis as unknown as { window?: unknown };
    globals.window = {
      getSelection: () => ({ isCollapsed: false, anchorNode: inside })
    };
    try {
      tap("tap", inside);
      expect(revealedMessageActionsId()).toBeNull();
    } finally {
      delete globals.window;
    }
    const node = renderer!.root.findByProps({ "data-testid": "probe-tap" });
    act(() => node.props.onPointerDown(pointer(inside, "touch", 10, 10)));
    act(() => node.props.onPointerUp(pointer(inside, "touch", 10, 30)));
    expect(revealedMessageActionsId()).toBeNull();
  });

  test("a pen taps like a finger, summary and role=button are interactive", () => {
    mount("tap", inside);
    tap("tap", inside, "pen");
    expect(revealedMessageActionsId()).toBe("tap");
    hideMessageActions();

    const interactive = (selectorMatch: string) =>
      ({
        closest: (selector: string) => (selector.includes(selectorMatch) ? {} : null)
      }) as unknown as EventTarget;
    tap("tap", interactive("summary"));
    expect(revealedMessageActionsId()).toBeNull();
    tap("tap", interactive('[role="button"]'));
    expect(revealedMessageActionsId()).toBeNull();
  });

  test("a selection in another turn does not block this one", () => {
    mount("tap", inside);
    const globals = globalThis as unknown as { window?: unknown };
    globals.window = {
      getSelection: () => ({ isCollapsed: false, anchorNode: target() })
    };
    try {
      tap("tap", inside);
      expect(revealedMessageActionsId()).toBe("tap");
    } finally {
      delete globals.window;
    }
  });

  test("a second pointer cannot finish the first gesture", () => {
    mount("tap", inside);
    const node = renderer!.root.findByProps({ "data-testid": "probe-tap" });
    act(() => node.props.onPointerDown(pointer(inside, "touch", 40, 60, 1)));
    act(() => node.props.onPointerUp(pointer(inside, "touch", 40, 60, 2)));
    expect(revealedMessageActionsId()).toBeNull();
  });
});
describe("dismissal", () => {
  const originalDocument = globalThis.document;
  const handlers = new Map<string, Set<(event: Event) => void>>();
  const inside = target();
  function dispatch(type: string, value: EventTarget): void {
    act(() => {
      for (const handler of handlers.get(type) ?? [])
        handler({ target: value } as unknown as Event);
    });
  }
  function mountDismiss(): void {
    handlers.clear();
    (globalThis as unknown as { document: unknown }).document = {
      addEventListener(type: string, handler: (event: Event) => void) {
        handlers.set(type, (handlers.get(type) ?? new Set()).add(handler));
      },
      removeEventListener(type: string, handler: (event: Event) => void) {
        handlers.get(type)?.delete(handler);
      }
    };
    mount("dismiss", inside);
  }
  afterEach(() => {
    // Unmount while the fake document is installed, so the hook can remove its listeners.
    act(() => renderer?.unmount());
    renderer = null;
    (globalThis as unknown as { document: unknown }).document = originalDocument;
    handlers.clear();
  });
  test("an outside press and a scroll close it; a press inside does not", () => {
    mountDismiss();
    revealMessageActions("dismiss");
    dispatch("pointerdown", inside);
    expect(revealedMessageActionsId()).toBe("dismiss");
    dispatch("pointerdown", target());
    expect(revealedMessageActionsId()).toBeNull();
    revealMessageActions("dismiss");
    dispatch("scroll", target());
    expect(revealedMessageActionsId()).toBeNull();
  });
  test("unmounting closes the turn it owned", () => {
    mountDismiss();
    revealMessageActions("dismiss");
    act(() => renderer?.unmount());
    renderer = null;
    expect(revealedMessageActionsId()).toBeNull();
  });
});
