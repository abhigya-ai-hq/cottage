import { describe, expect, test } from "bun:test";

import { VOICE_FILLERS, createFillers } from "./voiceFillers";

interface Scheduled {
  readonly due: number;
  readonly run: () => void;
  cancelled: boolean;
}

/** A clock a test advances by hand; nothing fires until it says so. */
function fakeClock() {
  let time = 0;
  const timers: Scheduled[] = [];

  const clock = {
    now: () => time,
    setTimer(ms: number, run: () => void): () => void {
      const entry: Scheduled = { due: time + ms, run, cancelled: false };
      timers.push(entry);
      return () => {
        entry.cancelled = true;
      };
    },
    /** Moves time forward, running every timer that comes due on the way. */
    advance(ms: number): void {
      const target = time + ms;
      for (;;) {
        const due = timers
          .filter((entry) => !entry.cancelled && entry.due <= target)
          .sort((a, b) => a.due - b.due)[0];
        if (due === undefined) break;
        timers.splice(timers.indexOf(due), 1);
        time = due.due;
        due.run();
      }
      time = target;
    },
    /** Runs the newest live timer before its delay, as a hostile clock would. */
    fireEarly(at: number): void {
      time = at;
      const live = timers.filter((entry) => !entry.cancelled);
      const last = live[live.length - 1];
      if (last === undefined) throw new Error("no live timer");
      timers.splice(timers.indexOf(last), 1);
      last.run();
    },
    live: () => timers.filter((entry) => !entry.cancelled).length
  };

  return clock;
}

describe("createFillers", () => {
  test("a thinking filler waits its full delay", () => {
    const clock = fakeClock();
    const fillers = createFillers(clock);
    const spoken: string[] = [];
    fillers.schedule("thinking", (text) => spoken.push(text));

    clock.advance(799);
    expect(spoken).toEqual([]);

    clock.advance(1);
    expect(spoken).toEqual([VOICE_FILLERS[0] as string]);
  });

  test("a listening filler waits its full delay", () => {
    const clock = fakeClock();
    const fillers = createFillers(clock);
    const spoken: string[] = [];
    fillers.schedule("listening", (text) => spoken.push(text));

    clock.advance(399);
    expect(spoken).toEqual([]);

    clock.advance(1);
    expect(spoken).toHaveLength(1);
  });

  test("a filler cancelled at 399 ms never speaks", () => {
    const clock = fakeClock();
    const fillers = createFillers(clock);
    const spoken: string[] = [];
    fillers.schedule("listening", (text) => spoken.push(text));

    clock.advance(399);
    fillers.cancel();
    clock.advance(10_000);

    expect(spoken).toEqual([]);
  });

  test("cancel with nothing scheduled is a no-op", () => {
    const clock = fakeClock();
    const fillers = createFillers(clock);

    expect(() => fillers.cancel()).not.toThrow();
    expect(clock.live()).toBe(0);
  });

  test("a second schedule replaces the first", () => {
    const clock = fakeClock();
    const fillers = createFillers(clock);
    const spoken: string[] = [];
    fillers.schedule("listening", (text) => spoken.push(text));
    fillers.schedule("thinking", (text) => spoken.push(text));

    clock.advance(400);
    expect(spoken).toEqual([]);

    clock.advance(400);
    expect(spoken).toHaveLength(1);
  });

  test("never says the same phrase twice in a row", () => {
    const clock = fakeClock();
    const fillers = createFillers(clock);
    const spoken: string[] = [];

    for (let run = 0; run < 4; run += 1) {
      fillers.schedule("thinking", (text) => spoken.push(text));
      clock.advance(800);
    }

    expect(spoken).toHaveLength(4);
    for (let i = 1; i < spoken.length; i += 1) expect(spoken[i]).not.toBe(spoken[i - 1]);
    for (const phrase of spoken) expect(VOICE_FILLERS).toContain(phrase);
  });

  test("an early timer waits out the rest of the delay", () => {
    const clock = fakeClock();
    const fillers = createFillers(clock);
    const spoken: string[] = [];
    fillers.schedule("thinking", (text) => spoken.push(text));

    clock.fireEarly(100);
    expect(spoken).toEqual([]);

    clock.advance(700);
    expect(spoken).toHaveLength(1);
  });

  test("uses the phrase list it is given", () => {
    const clock = fakeClock();
    const fillers = createFillers({ ...clock, phrases: ["Hang on."] });
    const spoken: string[] = [];
    fillers.schedule("listening", (text) => spoken.push(text));

    clock.advance(400);
    expect(spoken).toEqual(["Hang on."]);
  });
});
