import { expect, test } from "bun:test";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import {
  isApplePlatform,
  matchesCommandShortcut,
  useM1CommandShortcut,
  type ShortcutEventLike
} from "./useM1CommandShortcut";

const base: ShortcutEventLike = {
  key: "k",
  metaKey: false,
  ctrlKey: false,
  altKey: false,
  shiftKey: false
};

test("treats Apple platform strings as Command-key keyboards", () => {
  expect(isApplePlatform("MacIntel")).toBe(true);
  expect(isApplePlatform("iPhone")).toBe(true);
  expect(isApplePlatform("iPad")).toBe(true);
  expect(isApplePlatform("Win32")).toBe(false);
  expect(isApplePlatform("Linux x86_64")).toBe(false);
  expect(isApplePlatform("")).toBe(false);
});

test("matches Meta+K on macOS and Ctrl+K elsewhere", () => {
  expect(matchesCommandShortcut({ ...base, metaKey: true }, true)).toBe(true);
  expect(matchesCommandShortcut({ ...base, metaKey: true }, false)).toBe(false);
  expect(matchesCommandShortcut({ ...base, ctrlKey: true }, false)).toBe(true);
  expect(matchesCommandShortcut({ ...base, ctrlKey: true }, true)).toBe(false);
  expect(matchesCommandShortcut({ ...base, key: "K", metaKey: true }, true)).toBe(true);
});

test("ignores modifier combinations, held keys, IME composition, and consumed events", () => {
  const mac = { ...base, metaKey: true };
  expect(matchesCommandShortcut({ ...mac, altKey: true }, true)).toBe(false);
  expect(matchesCommandShortcut({ ...mac, shiftKey: true }, true)).toBe(false);
  expect(matchesCommandShortcut({ ...mac, repeat: true }, true)).toBe(false);
  expect(matchesCommandShortcut({ ...mac, isComposing: true }, true)).toBe(false);
  expect(matchesCommandShortcut({ ...mac, defaultPrevented: true }, true)).toBe(false);
  expect(matchesCommandShortcut({ ...mac, ctrlKey: true }, true)).toBe(false);
  expect(matchesCommandShortcut({ ...base, key: "n", metaKey: true }, true)).toBe(false);
});

type Listener = (event: Record<string, unknown>) => void;

/** A document stand-in that records the binding a hook installs. */
function fakeDocument(): {
  listeners: Array<{ type: string; listener: Listener }>;
  restore: () => void;
} {
  const listeners: Array<{ type: string; listener: Listener }> = [];
  const originalDocument = (globalThis as { document?: unknown }).document;

  (globalThis as { document?: unknown }).document = {
    addEventListener: (type: string, listener: Listener) => {
      listeners.push({ type, listener });
    },
    removeEventListener: (type: string, listener: Listener) => {
      const index = listeners.findIndex(
        (entry) => entry.type === type && entry.listener === listener
      );
      if (index >= 0) listeners.splice(index, 1);
    }
  };

  return {
    listeners,
    restore: () => {
      (globalThis as { document?: unknown }).document = originalDocument;
    }
  };
}

function renderHook(
  onOpen: () => void,
  enabled = true,
  isApple = false
): {
  root: ReactTestRenderer;
  listeners: Array<{ type: string; listener: Listener }>;
  restore: () => void;
} {
  const fake = fakeDocument();

  function Harness() {
    useM1CommandShortcut(onOpen, enabled, isApple);
    return null;
  }

  let root!: ReactTestRenderer;
  act(() => {
    root = create(<Harness />);
  });

  return { root, listeners: fake.listeners, restore: fake.restore };
}

test("binds Ctrl+K on non-mac, prevents the default only on a match, and removes the listener", () => {
  let opened = 0;
  const { root, listeners, restore } = renderHook(() => {
    opened += 1;
  });

  try {
    expect(listeners).toHaveLength(1);
    expect(listeners[0]?.type).toBe("keydown");

    let prevented = 0;
    act(() =>
      listeners[0]?.listener({
        key: "k",
        ctrlKey: true,
        metaKey: false,
        altKey: false,
        shiftKey: false,
        preventDefault: () => {
          prevented += 1;
        }
      })
    );
    expect(opened).toBe(1);
    expect(prevented).toBe(1);

    act(() =>
      listeners[0]?.listener({
        key: "n",
        ctrlKey: true,
        metaKey: false,
        altKey: false,
        shiftKey: false,
        preventDefault: () => {
          prevented += 1;
        }
      })
    );
    expect(opened).toBe(1);
    expect(prevented).toBe(1);

    act(() => root.unmount());
    expect(listeners).toHaveLength(0);
  } finally {
    restore();
  }
});

test("binds Meta+K, not Ctrl+K, when the keyboard is Apple", () => {
  let opened = 0;
  const { root, listeners, restore } = renderHook(
    () => {
      opened += 1;
    },
    true,
    true
  );

  try {
    const press = (event: Record<string, unknown>) => act(() => listeners[0]?.listener(event));

    press({
      key: "k",
      ctrlKey: true,
      metaKey: false,
      altKey: false,
      shiftKey: false,
      preventDefault: () => {}
    });
    expect(opened).toBe(0);

    press({
      key: "k",
      metaKey: true,
      ctrlKey: false,
      altKey: false,
      shiftKey: false,
      preventDefault: () => {}
    });
    expect(opened).toBe(1);

    act(() => root.unmount());
  } finally {
    restore();
  }
});

test("does not bind while disabled", () => {
  const { root, listeners, restore } = renderHook(() => {}, false);

  try {
    expect(listeners).toHaveLength(0);
    act(() => root.unmount());
  } finally {
    restore();
  }
});
