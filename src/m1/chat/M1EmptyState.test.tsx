import { expect, test } from "bun:test";
import { act, create } from "react-test-renderer";
import {
  M1_ENTRANCE,
  M1_ENTRANCE_TOTAL_MS,
  M1_STARTERS,
  M1_START_COPY,
  M1EmptyState,
  m1EntranceStyle,
  prefersReducedMotion
} from "./M1EmptyState";

function textOf(node: { children: Array<unknown> }): string {
  return node.children
    .map((child) =>
      typeof child === "string" ? child : textOf(child as { children: Array<unknown> })
    )
    .join("")
    .replace(/\s+/g, " ")
    .trim();
}

function classNames(node: { props: { className?: string } }): string {
  return node.props.className ?? "";
}

test("the start sheet centres the seal above an all-ink headline", () => {
  let root!: ReturnType<typeof create>;
  act(() => {
    root = create(<M1EmptyState reduceMotion />);
  });

  const sheet = root.root.findByProps({ "data-testid": "m1-start-sheet" });
  expect(sheet.props["aria-labelledby"]).toBe("m1-start-title");
  expect(classNames(sheet)).toContain("items-center");
  expect(classNames(sheet)).toContain("text-center");
  expect(classNames(sheet)).not.toContain("md:max-w");
  expect(classNames(sheet)).not.toContain("mt-");
  expect(classNames(sheet)).not.toContain("mb-");

  const seal = root.root.findByProps({ "data-testid": "m1-start-seal" });
  expect(seal.props["aria-hidden"]).toBe("true");
  expect(classNames(seal)).toContain("h-10");
  expect(classNames(seal)).toContain("w-10");
  const marks = seal.findAllByType("img");
  expect(marks).toHaveLength(2);
  expect(marks.map((mark) => mark.props.src)).toEqual([
    "/brand/cottage-mark-light.svg",
    "/brand/cottage-mark-dark.svg"
  ]);
  expect(marks.map((mark) => mark.props.alt)).toEqual(["", ""]);
  expect(classNames(marks[0])).toContain("dark:hidden");
  expect(classNames(marks[1])).toContain("dark:block");

  const heading = root.root.findByType("h1");
  expect(heading.props.id).toBe("m1-start-title");
  expect(textOf(heading)).toBe("What are we working on?");
  expect(textOf(heading)).toBe(M1_START_COPY.hero);
  expect(classNames(heading)).toContain("text-m1-display");
  expect(classNames(heading)).toContain("md:text-m1-hero");
  expect(classNames(heading)).toContain("text-m1-ink");
  expect(classNames(heading)).toContain("font-semibold");
  expect(heading.findAllByType("span")).toHaveLength(0);

  root.unmount();
});

test("the start sheet renders no starter chips or example prompt group", () => {
  let root!: ReturnType<typeof create>;
  act(() => {
    root = create(<M1EmptyState reduceMotion />);
  });

  expect(root.root.findAllByProps({ "data-testid": "m1-starter" })).toHaveLength(0);
  const groups = root.root.findAll((node) => node.type === "div" && node.props.role === "group");
  expect(groups).toHaveLength(0);
  const text = textOf(root.root.findByProps({ "data-testid": "m1-start-sheet" }));
  expect(text).not.toContain("Pressure-test a decision");
  expect(text).not.toContain("Draft a difficult message");
  expect(text).not.toContain("Explain a tricky clause");
  expect(text).not.toContain("Start with a thought");

  root.unmount();
});

test("the starter seeds remain exported for older callers", () => {
  expect(M1_STARTERS.map((starter) => starter.label)).toEqual([
    "Pressure-test a decision",
    "Draft a difficult message",
    "Explain a tricky clause"
  ]);
  for (const starter of M1_STARTERS) {
    expect(starter.prompt.length).toBeGreaterThan(0);
  }
});

test("the start sheet uses gap spacing and contains no composer or creator controls", () => {
  let root!: ReturnType<typeof create>;
  act(() => {
    root = create(<M1EmptyState reduceMotion />);
  });

  const sheet = root.root.findByProps({ "data-testid": "m1-start-sheet" });
  expect(classNames(sheet)).toContain("gap-4");
  const all = root.root.findAll((node) => typeof node.type === "string");
  for (const node of all) {
    const classes = classNames(node).split(/\s+/);
    expect(classes.some((name) => /^(?:m[trblxy]?|ms|me)-/.test(name))).toBe(false);
  }
  expect(root.root.findAllByType("textarea")).toHaveLength(0);
  expect(root.root.findAllByType("form")).toHaveLength(0);
  expect(textOf(sheet)).not.toContain("recent");
  expect(textOf(sheet)).not.toContain("colophon");

  root.unmount();
});

test("the entrance is one short token step with no scale", () => {
  expect(M1_ENTRANCE.rise).toBe(6);
  expect(M1_ENTRANCE.duration).toBe("var(--m1-dur-3)");
  expect(M1_ENTRANCE.durationMs + M1_ENTRANCE.stepMs).toBe(M1_ENTRANCE_TOTAL_MS);
  expect(M1_ENTRANCE_TOTAL_MS).toBeLessThan(400);

  const before = m1EntranceStyle(0, false) as Record<string, string>;
  expect(String(before.opacity)).toBe("0");
  expect(before.transform).toBe("translateY(6px)");
  expect(before.transition).toContain("var(--m1-dur-3)");
  expect(before.transition).toContain("var(--m1-ease-out)");
  expect(before.transition).toContain("0ms");
  expect(JSON.stringify(before)).not.toContain("scale");

  const after = m1EntranceStyle(0, true) as Record<string, string>;
  expect(String(after.opacity)).toBe("1");
  expect(after.transform).toBe("none");
});

test("reduced motion renders the hero in its final frame", () => {
  let root!: ReturnType<typeof create>;
  act(() => {
    root = create(<M1EmptyState reduceMotion />);
  });
  const hero = root.root.findByProps({ "data-m1-entrance": "hero" });
  expect(hero.props.style).toBeUndefined();
  expect(root.root.findAll((node) => node.props["data-m1-entrance"] === "starters")).toHaveLength(
    0
  );
  root.unmount();
});

test("prefersReducedMotion fails closed when the media query is unavailable", () => {
  const globals = globalThis as { window?: unknown };
  const previous = globals.window;
  try {
    delete globals.window;
    expect(prefersReducedMotion()).toBe(true);

    globals.window = { matchMedia: () => ({ matches: true }) };
    expect(prefersReducedMotion()).toBe(true);

    globals.window = { matchMedia: () => ({ matches: false }) };
    expect(prefersReducedMotion()).toBe(false);

    globals.window = {
      matchMedia: () => {
        throw new Error("blocked");
      }
    };
    expect(prefersReducedMotion()).toBe(true);
  } finally {
    if (previous === undefined) delete globals.window;
    else globals.window = previous;
  }
});
