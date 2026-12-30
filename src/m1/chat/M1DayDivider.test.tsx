import { expect, test } from "bun:test";
import { create, type ReactTestInstance } from "react-test-renderer";
import { M1DayDivider } from "./M1DayDivider";

function textOf(node: ReactTestInstance): string {
  return node.children.map((child) => (typeof child === "string" ? child : textOf(child))).join("");
}

test("an empty label renders no divider", () => {
  const renderer = create(<M1DayDivider label="" />);

  expect(renderer.toJSON()).toBeNull();
});

test("the day divider is a labelled, unfocusable separator", () => {
  const renderer = create(<M1DayDivider label="Today" />);
  const divider = renderer.root.findByProps({ "data-testid": "m1-day-divider" });

  expect(divider.props.role).toBe("separator");
  expect(divider.props["aria-label"]).toBe("Messages from Today");
  expect(divider.props.tabIndex).toBeUndefined();
  expect(divider.props["aria-hidden"]).toBeUndefined();
  expect(textOf(divider).trim()).toBe("Today");

  const hairlines = divider.findAll(
    (node) => node.props["aria-hidden"] === "true" && node.props.className?.includes("bg-m1-line")
  );
  expect(hairlines).toHaveLength(2);
});

test("the label is a micro stamp, not a heading", () => {
  const renderer = create(<M1DayDivider label="Today" />);
  const divider = renderer.root.findByProps({ "data-testid": "m1-day-divider" });
  const label = divider.findAll(
    (node) => node.type === "span" && typeof node.props.className === "string"
  )[1];

  expect(divider.findAllByType("h1")).toHaveLength(0);
  expect(divider.findAllByType("h2")).toHaveLength(0);
  expect(divider.findAllByType("h3")).toHaveLength(0);
  expect(divider.findAllByType("p")).toHaveLength(0);
  expect(label.props.className).toContain("text-m1-2xs");
  expect(label.props.className).toContain("uppercase");
});

test("the folio owns the day boundary on both sides", () => {
  const renderer = create(<M1DayDivider label="Today" />);
  const divider = renderer.root.findByProps({ "data-testid": "m1-day-divider" });

  // 32px above and below — the same value as an ordinary exchange, because a
  // day boundary is a larger break, not a smaller one. Padding does not
  // collapse with the next turn's margin, and the transcript gives the first
  // turn of a day no top margin of its own.
  expect(divider.props.className).toContain("py-8");
  expect(divider.props.className).not.toMatch(/(?:^|\s)-?m[tbyse]-/);
  // The gap belongs to the folio and to the day container; nothing reaches
  // into a sibling's margin.
  expect(divider.props.className).not.toContain("[&+*]");
});
