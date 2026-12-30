import { test, expect } from "bun:test";
import { act, create } from "react-test-renderer";
import { MediaViewer, type MediaViewerItem } from "./MediaViewer";

const ITEMS: readonly MediaViewerItem[] = [
  {
    id: "one",
    src: "data:image/png;base64,AAAA",
    alt: "one.png",
    title: "one.png"
  },
  {
    id: "two",
    src: "data:image/png;base64,BBBB",
    alt: "two.png",
    title: "two.png",
    caption: "Page 2"
  }
];

test("a viewer image toggles between fit and actual size", () => {
  const tree = create(<MediaViewer open onOpenChange={() => {}} items={ITEMS} noun="Photo" />);
  const zoom = () => tree.root.findByProps({ "data-testid": "m1-media-viewer-zoom" });
  const image = () => tree.root.findByProps({ "data-testid": "m1-media-viewer-image" });

  expect(zoom().props.children).toBe("Actual size");
  expect(zoom().props["aria-pressed"]).toBe(false);
  expect(image().props.className).toContain("max-h-full");
  expect(image().props.className).toContain("cursor-zoom-in");

  act(() => zoom().props.onClick());
  expect(zoom().props.children).toBe("Fit to screen");
  expect(zoom().props["aria-pressed"]).toBe(true);
  expect(image().props.className).toContain("max-h-none");
  expect(image().props.className).toContain("cursor-zoom-out");

  act(() => image().props.onClick());
  expect(zoom().props.children).toBe("Actual size");
  expect(image().props.className).toContain("max-h-full");

  tree.unmount();
});

test("moving to the next item leaves actual size", () => {
  const tree = create(<MediaViewer open onOpenChange={() => {}} items={ITEMS} noun="Photo" />);
  const zoom = () => tree.root.findByProps({ "data-testid": "m1-media-viewer-zoom" });
  const image = () => tree.root.findByProps({ "data-testid": "m1-media-viewer-image" });

  act(() => zoom().props.onClick());
  expect(image().props.className).toContain("max-h-none");

  act(() => tree.root.findByProps({ "data-testid": "m1-media-viewer-next" }).props.onClick());
  expect(image().props.src).toBe(ITEMS[1]!.src);
  expect(zoom().props.children).toBe("Actual size");
  expect(image().props.className).toContain("max-h-full");

  tree.unmount();
});
