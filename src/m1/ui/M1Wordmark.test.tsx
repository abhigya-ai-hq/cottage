import { expect, test } from "bun:test";
import { create } from "react-test-renderer";
import { M1Wordmark } from "./M1Wordmark";

test("the wordmark exposes the official horizontal lockup in both themes", () => {
  const renderer = create(<M1Wordmark />);
  const mark = renderer.root.findByProps({ role: "img", "aria-label": "Cottage" });
  const images = mark.findAllByType("img");

  expect(images.map((image) => image.props.src)).toEqual([
    "/brand/cottage-wordmark-light.svg",
    "/brand/cottage-wordmark-dark.svg"
  ]);
  expect(images.map((image) => image.props.alt)).toEqual(["", ""]);
  expect(images[0].props.className).toContain("dark:hidden");
  expect(images[1].props.className).toContain("hidden");
  expect(images[1].props.className).toContain("dark:block");
});

test("wordmark sizes map to the brand scale heights", () => {
  const sizes = ["sm", "md", "lg"] as const;
  const heights = ["h-[17px]", "h-6", "h-[30px]"];

  for (const [index, size] of sizes.entries()) {
    const renderer = create(<M1Wordmark size={size} />);
    const images = renderer.root.findAllByType("img");
    expect(images[0].props.className).toContain(heights[index]);
  }
});
