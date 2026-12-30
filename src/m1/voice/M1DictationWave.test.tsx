import { describe, expect, test } from "bun:test";
import { act, create, type ReactTestRenderer } from "react-test-renderer";

import { M1DictationWave } from "./M1DictationWave";

describe("M1DictationWave", () => {
  test("draws the dotted baseline without a level source", () => {
    const renderer = create(<M1DictationWave active={false} />);
    const wave = renderer.root.findByProps({ "data-testid": "m1-dictation-wave" });

    expect(wave.props["aria-hidden"]).toBe("true");
    expect(renderer.root.findAllByProps({ "data-bar": "true" })).toHaveLength(48);

    renderer.unmount();
  });

  test("renders fixture levels as static bar heights", () => {
    const renderer = create(<M1DictationWave active={false} levels={[0, 0.5, 1]} />);
    const bars = renderer.root.findAllByProps({ "data-bar": "true" });

    expect(bars).toHaveLength(48);
    expect(bars[0]?.props.style.transform).toBe(`scaleY(${2 / 24})`);
    expect(bars[1]?.props.style.transform).toBe("scaleY(0.5)");
    expect(bars[2]?.props.style.transform).toBe("scaleY(1)");

    renderer.unmount();
  });

  test("returns every bar to the baseline when the session stops", () => {
    const scope = globalThis as unknown as {
      window?: unknown;
      requestAnimationFrame?: (callback: (time: number) => void) => number;
      cancelAnimationFrame?: (handle: number) => void;
    };
    const originalWindow = scope.window;
    const originalFrame = scope.requestAnimationFrame;
    const originalCancel = scope.cancelAnimationFrame;
    const nodes: Array<{ style: { transform: string } }> = [];
    let frame: ((time: number) => void) | null = null;
    scope.window = globalThis;
    scope.requestAnimationFrame = (callback) => {
      frame = callback;
      return 1;
    };
    scope.cancelAnimationFrame = () => {};

    try {
      let listener: ((level: number) => void) | null = null;
      const subscribe = (next: (level: number) => void) => {
        listener = next;
        return () => {};
      };
      const renderer = create(<M1DictationWave active subscribe={subscribe} />, {
        createNodeMock: () => {
          const node = { style: { transform: "" } };
          nodes.push(node);
          return node;
        }
      });

      act(() => listener?.(0.9));
      act(() => frame?.(100));
      expect(nodes.some((node) => node.style.transform !== `scaleY(${2 / 24})`)).toBe(true);

      renderer.update(<M1DictationWave active={false} subscribe={subscribe} />);
      expect(
        nodes
          .filter((node) => node.style.transform.startsWith("scaleY("))
          .every((node) => node.style.transform === `scaleY(${2 / 24})`)
      ).toBe(true);

      renderer.unmount();
    } finally {
      scope.requestAnimationFrame = originalFrame;
      scope.cancelAnimationFrame = originalCancel;
      scope.window = originalWindow;
    }
  });

  test("subscribes only while active", () => {
    let listeners: Array<(level: number) => void> = [];
    const subscribe = (listener: (level: number) => void) => {
      listeners = [...listeners, listener];
      return () => {
        listeners = listeners.filter((entry) => entry !== listener);
      };
    };

    let renderer!: ReactTestRenderer;
    act(() => {
      renderer = create(<M1DictationWave active subscribe={subscribe} />);
    });
    expect(listeners).toHaveLength(1);

    act(() => listeners[0]?.(0.6));
    act(() => {
      renderer.update(<M1DictationWave active={false} subscribe={subscribe} />);
    });
    expect(listeners).toHaveLength(0);

    renderer.unmount();
  });
});
