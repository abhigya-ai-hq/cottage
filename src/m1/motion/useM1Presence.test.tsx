import { afterEach, describe, expect, test } from "bun:test";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { useM1Presence } from "./useM1Presence";

function Probe({ open, exitMs }: { readonly open: boolean; readonly exitMs?: number }) {
  const { mounted, exiting, reopened } = useM1Presence(open, exitMs);
  return <span data-testid="probe">{JSON.stringify({ mounted, exiting, reopened })}</span>;
}

let renderer: ReactTestRenderer | null = null;

function mount(open: boolean, exitMs?: number): void {
  act(() => {
    renderer = create(<Probe open={open} exitMs={exitMs} />);
  });
}

function update(open: boolean, exitMs?: number): void {
  act(() => {
    renderer!.update(<Probe open={open} exitMs={exitMs} />);
  });
}

function read(): { mounted: boolean; exiting: boolean; reopened: boolean } {
  const node = renderer!.root.findByProps({ "data-testid": "probe" });
  return JSON.parse(node.children.join(""));
}

async function wait(ms: number): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, ms));
  });
}

const originalWindow = (globalThis as { window?: unknown }).window;

afterEach(() => {
  act(() => renderer?.unmount());
  renderer = null;
  if (originalWindow === undefined) {
    delete (globalThis as { window?: unknown }).window;
  } else {
    (globalThis as { window?: unknown }).window = originalWindow;
  }
});

describe("useM1Presence", () => {
  test("mounts open without playing an exit", () => {
    mount(true);
    expect(read()).toEqual({ mounted: true, exiting: false, reopened: false });
  });

  test("stays unmounted when mounted closed", () => {
    mount(false);
    expect(read()).toEqual({ mounted: false, exiting: false, reopened: false });
  });

  test("holds a closing surface for the exit duration, then unmounts it", async () => {
    mount(true, 180);
    update(false, 180);
    expect(read()).toEqual({ mounted: true, exiting: true, reopened: false });
    await wait(250);
    expect(read()).toEqual({ mounted: false, exiting: false, reopened: false });
  });

  test("reopening mid-exit cancels the timer and marks the surface reopened", async () => {
    mount(true, 180);
    update(false, 180);
    update(true, 180);
    expect(read()).toEqual({ mounted: true, exiting: false, reopened: true });
    await wait(250);
    expect(read()).toEqual({ mounted: true, exiting: false, reopened: true });
  });

  test("reduced motion unmounts in the same commit without an exit hold", () => {
    (globalThis as { window?: unknown }).window = {
      matchMedia: (query: string) => ({ matches: query === "(prefers-reduced-motion: reduce)" })
    };
    mount(true, 180);
    update(false, 180);
    expect(read()).toEqual({ mounted: false, exiting: false, reopened: false });
  });

  test("unmounting mid-exit does not leave a timer running", async () => {
    mount(true, 20);
    update(false, 20);
    act(() => renderer?.unmount());
    renderer = null;
    await new Promise((resolve) => setTimeout(resolve, 60));
  });
});
