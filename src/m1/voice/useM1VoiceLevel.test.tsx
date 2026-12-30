import { describe, expect, test } from "bun:test";
import { act, create, type ReactTestRenderer } from "react-test-renderer";

import { useM1VoiceLevel, type VoiceLevelFrame } from "./useM1VoiceLevel";

/**
 * A frame clock the test steps by hand. `useM1VoiceLevel` schedules its next
 * frame from inside the current one, so a synchronous scheduler would recurse;
 * here each step runs exactly one frame.
 */
function manualFrame() {
  let queued: ((time?: number) => void) | null = null;
  let scheduled = 0;
  const schedule: VoiceLevelFrame = (run) => {
    scheduled += 1;
    queued = run;
    return () => {
      if (queued === run) queued = null;
    };
  };
  return {
    schedule,
    get scheduled() {
      return scheduled;
    },
    async step(time?: number): Promise<void> {
      const run = queued;
      queued = null;
      await act(async () => {
        run?.(time);
      });
    }
  };
}

function mount(options: {
  active?: boolean;
  read?: () => number | null;
  clock: ReturnType<typeof manualFrame>;
}): { tree: ReactTestRenderer; level: () => number | null } {
  const seen: { value: number | null } = { value: null };
  function Probe(): null {
    seen.value = useM1VoiceLevel({
      active: options.active ?? true,
      read: options.read,
      scheduleFrame: options.clock.schedule
    });
    return null;
  }
  let tree!: ReactTestRenderer;
  act(() => {
    tree = create(<Probe />);
  });
  return { tree, level: () => seen.value };
}

describe("the level comes from a measurement", () => {
  test("a shell that cannot measure reports nothing", async () => {
    const clock = manualFrame();
    const view = mount({ clock });
    expect(view.level()).toBeNull();
    expect(clock.scheduled).toBe(0);
    await act(async () => {
      view.tree.unmount();
    });
  });

  test("an inactive mode takes no frames", async () => {
    const clock = manualFrame();
    const view = mount({ clock, active: false, read: () => 0.5 });
    expect(view.level()).toBeNull();
    expect(clock.scheduled).toBe(0);
    await act(async () => {
      view.tree.unmount();
    });
  });

  test("a measured peak eases in instead of snapping on its first frame", async () => {
    const clock = manualFrame();
    const view = mount({ clock, read: () => 0.4 });
    // The mount frame already carries motion: a listening surface does not
    // spend a frame at rest, and the spring does not jump to the sample.
    const first = view.level();
    expect(first).not.toBeNull();
    expect(first!).toBeGreaterThan(0);
    expect(first!).toBeLessThan(0.4);

    let previous = first!;
    for (let frame = 0; frame < 4; frame += 1) {
      await clock.step();
      const next = view.level()!;
      expect(next).toBeGreaterThan(previous);
      previous = next;
    }
    for (let frame = 0; frame < 30; frame += 1) {
      await clock.step();
    }
    expect(view.level()!).toBeCloseTo(0.4, 3);
    await act(async () => {
      view.tree.unmount();
    });
  });

  test("the spring is time based, so 120 Hz follows the same curve as 60 Hz", async () => {
    const slow = manualFrame();
    const fast = manualFrame();
    const at60 = mount({ clock: slow, read: () => 0.6 });
    const at120 = mount({ clock: fast, read: () => 0.6 });
    await slow.step(0);
    await fast.step(0);
    await slow.step(1000 / 60);
    await fast.step(1000 / 120);
    await fast.step(1000 / 60);
    expect(at120.level()!).toBeCloseTo(at60.level()!, 4);
    await act(async () => {
      at60.tree.unmount();
      at120.tree.unmount();
    });
  });

  test("it falls slower than it rises, so a syllable stays visible", async () => {
    const clock = manualFrame();
    let peak = 0.8;
    const view = mount({ clock, read: () => peak });
    for (let frame = 0; frame < 30; frame += 1) {
      await clock.step();
    }
    expect(view.level()!).toBeCloseTo(0.8, 3);

    peak = 0;
    await clock.step();
    const first = view.level();
    expect(first).not.toBeNull();
    expect(first!).toBeGreaterThan(0.5);
    expect(first!).toBeLessThan(0.8);

    await clock.step();
    expect(view.level()!).toBeLessThan(first!);
    // Five frames (about 83 ms) is the gap most phone reports leave between
    // syllables; a slow tail would hold the previous syllable through it.
    for (let frame = 0; frame < 4; frame += 1) {
      await clock.step();
    }
    expect(view.level()!).toBeLessThan(0.1);
    await act(async () => {
      view.tree.unmount();
    });
  });

  test("a frame with no measurement is not a silent microphone", async () => {
    const clock = manualFrame();
    let sample: number | null = 0.3;
    const view = mount({ clock, read: () => sample });
    expect(view.level()).toBeGreaterThan(0);
    expect(view.level()).toBeLessThan(0.3);

    sample = null;
    await clock.step();
    expect(view.level()).toBeNull();
    await act(async () => {
      view.tree.unmount();
    });
  });

  test("a level outside 0..1 is clamped, and a broken reading is no reading", async () => {
    const clock = manualFrame();
    let sample = 4;
    const view = mount({ clock, read: () => sample });
    expect(view.level()).toBeGreaterThan(0);
    expect(view.level()).toBeLessThanOrEqual(1);
    for (let frame = 0; frame < 30; frame += 1) {
      await clock.step();
    }
    expect(view.level()).toBeCloseTo(1, 3);

    sample = Number.NaN;
    await clock.step();
    expect(view.level()).toBeNull();
    await act(async () => {
      view.tree.unmount();
    });
  });

  test("unmounting stops the clock", async () => {
    const clock = manualFrame();
    const view = mount({ clock, read: () => 0.5 });
    await clock.step();
    const scheduled = clock.scheduled;
    await act(async () => {
      view.tree.unmount();
    });
    // The canceller cleared the queued frame; nothing schedules another.
    expect(clock.scheduled).toBe(scheduled);
  });
});
