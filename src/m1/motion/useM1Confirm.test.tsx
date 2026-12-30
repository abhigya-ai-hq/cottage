import { afterEach, describe, expect, test } from "bun:test";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { useM1Confirm } from "./useM1Confirm";

function Probe({ durationMs }: { readonly durationMs?: number }) {
  const { confirmed, confirm, reset } = useM1Confirm(durationMs);
  return (
    <div>
      <span data-testid="probe">{confirmed ? "true" : "false"}</span>
      <button data-testid="confirm" onClick={confirm} />
      <button data-testid="reset" onClick={reset} />
    </div>
  );
}

let renderer: ReactTestRenderer | null = null;

function mount(durationMs = 30): void {
  act(() => {
    renderer = create(<Probe durationMs={durationMs} />);
  });
}

function read(): boolean {
  const node = renderer!.root.findByProps({ "data-testid": "probe" });
  return node.children.join("") === "true";
}

function press(id: "confirm" | "reset"): void {
  const node = renderer!.root.findByProps({ "data-testid": id });
  act(() => node.props.onClick());
}

async function wait(ms: number): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, ms));
  });
}

afterEach(() => {
  act(() => renderer?.unmount());
  renderer = null;
});

describe("useM1Confirm", () => {
  test("starts unconfirmed", () => {
    mount();
    expect(read()).toBe(false);
  });

  test("confirms, then settles back after the duration", async () => {
    mount(30);
    press("confirm");
    expect(read()).toBe(true);
    await wait(55);
    expect(read()).toBe(false);
  });

  test("reset clears the confirmation immediately and cancels the timer", async () => {
    mount(30);
    press("confirm");
    press("reset");
    expect(read()).toBe(false);
    await wait(55);
    expect(read()).toBe(false);
  });

  test("confirming again restarts the timer", async () => {
    mount(30);
    press("confirm");
    await wait(20);
    press("confirm");
    await wait(20);
    expect(read()).toBe(true);
    await wait(35);
    expect(read()).toBe(false);
  });

  test("unmounting while confirmed clears the timer", async () => {
    mount(20);
    press("confirm");
    act(() => renderer?.unmount());
    renderer = null;
    await new Promise((resolve) => setTimeout(resolve, 50));
  });
});
