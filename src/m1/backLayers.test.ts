import { beforeEach, expect, test } from "bun:test";
import { createElement } from "react";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { appBackStack } from "./backStack";
import { useBackDismiss } from "./backLayers";

/** The singleton is shared by the app; no test starts with another's layers. */
beforeEach(() => {
  while (appBackStack.back()) {
    // Close every surface a previous test left open.
  }
});

function Surface({ open, onClose }: { open: boolean; onClose: () => void }) {
  useBackDismiss(open, onClose);
  return null;
}

async function mount(open: boolean, onClose: () => void): Promise<ReactTestRenderer> {
  let root!: ReactTestRenderer;
  await act(async () => {
    root = create(createElement(Surface, { open, onClose }));
  });
  return root;
}

test("a closed surface registers nothing", async () => {
  const root = await mount(false, () => {});
  expect(appBackStack.size()).toBe(0);
  root.unmount();
});

test("the layer exists exactly while the surface is open", async () => {
  const root = await mount(true, () => {});
  expect(appBackStack.size()).toBe(1);

  await act(async () => {
    root.update(createElement(Surface, { open: false, onClose: () => {} }));
  });
  expect(appBackStack.size()).toBe(0);

  await act(async () => {
    root.update(createElement(Surface, { open: true, onClose: () => {} }));
  });
  expect(appBackStack.size()).toBe(1);
  await act(async () => root.unmount());
  expect(appBackStack.size()).toBe(0);
});

test("a system Back closes the surface", async () => {
  const closed: string[] = [];
  const root = await mount(true, () => closed.push("surface"));

  let handled = false;
  await act(async () => {
    handled = appBackStack.back();
  });

  expect(handled).toBe(true);
  expect(closed).toEqual(["surface"]);
  expect(appBackStack.size()).toBe(0);
  root.unmount();
});
