import { expect, test } from "bun:test";
import { act, create, type ReactTestInstance, type ReactTestRenderer } from "react-test-renderer";
import { FilesBreadcrumb, type FilesCrumb } from "./FilesBreadcrumb";

const TRAIL: readonly FilesCrumb[] = [
  { name: "drafts", path: "/workspace/chat/drafts" },
  { name: "2026", path: "/workspace/chat/drafts/2026" }
];

function textOf(node: ReactTestInstance): string {
  return node.children.map((child) => (typeof child === "string" ? child : textOf(child))).join("");
}

function renderBreadcrumb(trail: readonly FilesCrumb[] = TRAIL) {
  const opened: number[] = [];
  let back = 0;
  let root!: ReactTestRenderer;
  act(() => {
    root = create(
      <FilesBreadcrumb
        trail={trail}
        onOpen={(index) => opened.push(index)}
        onBack={() => {
          back += 1;
        }}
        testId="trail"
      />
    );
  });
  return { root, opened, back: () => back };
}

test("names the trail, marks the current folder, and returns through it", () => {
  const { root, opened, back } = renderBreadcrumb();

  expect(textOf(root.root.findByProps({ "data-testid": "trail" }))).toContain("Files");
  expect(textOf(root.root.findByProps({ "data-testid": "trail" }))).toContain("drafts");
  expect(textOf(root.root.findByProps({ "data-testid": "trail" }))).toContain("2026");

  const current = root.root.findByProps({ "aria-current": "page" });
  expect(textOf(current)).toBe("2026");

  act(() => root.root.findByProps({ "data-testid": "trail-crumb-0" }).props.onClick());
  expect(opened).toEqual([0]);

  act(() => root.root.findByProps({ "data-testid": "trail-root" }).props.onClick());
  expect(opened).toEqual([0, -1]);

  act(() => root.root.findByProps({ "data-testid": "trail-back" }).props.onClick());
  expect(back()).toBe(1);

  root.unmount();
});

test("the root has no Back control", () => {
  const { root } = renderBreadcrumb([]);

  expect(root.root.findAllByProps({ "data-testid": "trail-back" })).toHaveLength(0);
  expect(root.root.findByProps({ "aria-current": "page" })).toBeDefined();

  root.unmount();
});
