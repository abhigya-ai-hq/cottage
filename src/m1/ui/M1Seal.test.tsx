import { expect, test } from "bun:test";
import { create } from "react-test-renderer";
import { M1Seal } from "./M1Seal";

test("the seal is decorative by default", () => {
  const renderer = create(<M1Seal state="verified" />);
  const svg = renderer.root.findByType("svg");

  expect(svg.props["aria-hidden"]).toBe(true);
  expect(svg.props.role).toBeUndefined();
  expect(svg.props.focusable).toBe("false");
});

test("a labelled seal exposes an image role and name", () => {
  const renderer = create(<M1Seal state="checking" label="Checking" />);
  const svg = renderer.root.findByType("svg");

  expect(svg.props.role).toBe("img");
  expect(svg.props["aria-label"]).toBe("Checking");
  expect(svg.props["aria-hidden"]).toBeUndefined();
});

test("the seal renders at the requested size", () => {
  for (const size of [14, 16, 24, 40] as const) {
    const renderer = create(<M1Seal state="neutral" size={size} />);
    const svg = renderer.root.findByType("svg");

    expect(svg.props.width).toBe(size);
    expect(svg.props.height).toBe(size);
  }
});

test("the checking ring is dashed and failed uses a slash", () => {
  const checking = create(<M1Seal state="checking" />).root.findByType("svg");
  const failed = create(<M1Seal state="failed" />).root.findByType("svg");

  expect(
    checking.findAllByType("circle").some((circle) => circle.props.strokeDasharray === "2.1 2.1")
  ).toBe(true);
  expect(failed.findByType("circle").props.strokeDasharray).toBeUndefined();
  expect(failed.findAllByType("path").some((path) => path.props.d === "M6.2 13.8 13.8 6.2")).toBe(
    true
  );
});
