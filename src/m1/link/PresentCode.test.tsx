import { afterEach, expect, jest, test } from "bun:test";
import { act, create, type ReactTestInstance, type ReactTestRenderer } from "react-test-renderer";
import { PresentCode, type PresentCodeProps } from "./PresentCode";
import { CODE_ALTERNATIVE_LABEL, QR_REVEAL_WARNING, QR_SHOW_LABEL } from "./pairing";
const NOW = 1_800_000_000_000;
const QR = "cottage://link#panel-fixture";
const SWITCHES = [{ mode: "type", label: "Type the code instead" }] as const;
function text(node: ReactTestInstance): string {
  return node.children.map((child) => (typeof child === "string" ? child : text(child))).join("");
}
function button(tree: ReactTestRenderer, label: string): ReactTestInstance | undefined {
  return tree.root.findAllByType("button").find((node) => text(node).includes(label));
}
function mount(overrides: Partial<PresentCodeProps> = {}) {
  const calls = { reveal: 0, hide: 0, cancel: 0, switches: [] as string[] };
  const props: PresentCodeProps = {
    qrValue: null,
    code: null,
    expiresAt: null,
    role: "new",
    revealed: false,
    canSwitch: true,
    switches: SWITCHES,
    onReveal: () => void (calls.reveal += 1),
    onHide: () => void (calls.hide += 1),
    onSwitch: (mode) => void calls.switches.push(mode),
    onCancel: () => void (calls.cancel += 1),
    ...overrides
  };
  let tree: ReactTestRenderer | null = null;
  act(() => {
    tree = create(<PresentCode {...props} />);
  });
  const rerender = (patch: Partial<PresentCodeProps>): void => {
    Object.assign(props, patch);
    act(() => tree?.update(<PresentCode {...props} />));
  };
  return { tree: tree as unknown as ReactTestRenderer, calls, rerender };
}
const mounted: ReactTestRenderer[] = [];
afterEach(() => mounted.splice(0).forEach((tree) => tree.unmount()));
test("covered shows only Show, no QR, no code, and no warning", () => {
  const { tree, calls, rerender } = mount();
  mounted.push(tree);
  expect(tree.root.findAllByType("svg")).toHaveLength(0);
  const body = text(tree.root);
  expect(body).toContain(QR_SHOW_LABEL);
  expect(body).not.toContain(QR_REVEAL_WARNING);
  expect(body).not.toContain("123 456");
  const show = button(tree, QR_SHOW_LABEL);
  act(() => show?.props.onClick());
  expect(calls.reveal).toBe(1);
  // Revealing without a QR value stays covered: nothing to show yet.
  rerender({ revealed: true });
  expect(tree.root.findAllByType("svg")).toHaveLength(0);
  expect(text(tree.root)).not.toContain("123 456");
  expect(text(tree.root)).not.toContain("Hide code");
  expect(button(tree, QR_SHOW_LABEL)).toBeDefined();
  expect(button(tree, "Type the code instead")).toBeDefined();
  expect(button(tree, "Cancel")).toBeDefined();
});

test("pending hides the reveal button but keeps the quiet actions", () => {
  const { tree, rerender } = mount({ pending: true });
  mounted.push(tree);
  expect(button(tree, QR_SHOW_LABEL)).toBeUndefined();
  expect(button(tree, "Type the code instead")).toBeDefined();
  expect(button(tree, "Cancel")).toBeDefined();
  rerender({ pending: false });
  expect(button(tree, QR_SHOW_LABEL)).toBeDefined();
});

test("reveal shows the QR, code, warning, and one expiry line; hiding removes them", () => {
  jest.useFakeTimers();
  jest.setSystemTime(NOW);
  try {
    const { tree, rerender } = mount({
      revealed: true,
      qrValue: QR,
      code: "123456",
      expiresAt: new Date(NOW + 120_000).toISOString(),
      canSwitch: false
    });
    mounted.push(tree);
    expect(tree.root.findAllByType("svg").length).toBeGreaterThan(0);
    const body = text(tree.root);
    expect(body).toContain(QR_REVEAL_WARNING);
    expect(body).toContain("123 456");
    expect(body).toContain("Expires in 2:00");
    expect(body).not.toContain("New code in");
    expect(body).not.toContain("Hide code");
    rerender({ revealed: false });
    expect(tree.root.findAllByType("svg")).toHaveLength(0);
    expect(text(tree.root)).not.toContain("123 456");
  } finally {
    jest.useRealTimers();
  }
});
test("revealed presenter panel labels the code as the alternative for the other device", () => {
  jest.useFakeTimers();
  jest.setSystemTime(NOW);
  try {
    const { tree } = mount({
      revealed: true,
      qrValue: QR,
      code: "123456",
      expiresAt: new Date(NOW + 120_000).toISOString(),
      canSwitch: false
    });
    mounted.push(tree);
    const body = text(tree.root);
    expect(tree.root.findAllByType("svg").length).toBeGreaterThan(0);
    expect(body).toContain(QR_REVEAL_WARNING);
    expect(body).toContain("123 456");
    expect(body).toContain(CODE_ALTERNATIVE_LABEL);
    expect(body).toContain("Expires in 2:00");
  } finally {
    jest.useRealTimers();
  }
});

test("hiding the document calls onHide once and returning visible does not reveal", () => {
  const fake = new EventTarget() as EventTarget & { visibilityState: string };
  fake.visibilityState = "visible";
  const previous = globalThis.document;
  globalThis.document = fake as unknown as Document;
  try {
    const { tree, calls } = mount({ revealed: true, qrValue: QR, code: "123456" });
    mounted.push(tree);
    act(() => {
      fake.visibilityState = "hidden";
      fake.dispatchEvent(new Event("visibilitychange"));
      fake.dispatchEvent(new Event("visibilitychange"));
    });
    expect(calls.hide).toBe(1);
    act(() => {
      fake.visibilityState = "visible";
      fake.dispatchEvent(new Event("visibilitychange"));
    });
    expect(calls.hide).toBe(1);
    expect(calls.reveal).toBe(0);
  } finally {
    if (previous === undefined) delete (globalThis as { document?: Document }).document;
    else globalThis.document = previous;
  }
});
test("switch buttons call onSwitch, hide when canSwitch is false, and Cancel always works", () => {
  const { tree, calls, rerender } = mount();
  mounted.push(tree);
  act(() => button(tree, "Type the code instead")?.props.onClick());
  expect(calls.switches).toEqual(["type"]);
  rerender({ canSwitch: false });
  expect(button(tree, "Type the code instead")).toBeUndefined();
  act(() => button(tree, "Cancel")?.props.onClick());
  expect(calls.cancel).toBe(1);
});
