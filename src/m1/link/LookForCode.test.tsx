import { afterEach, expect, test } from "bun:test";
import { act, create, type ReactTestInstance, type ReactTestRenderer } from "react-test-renderer";
import { LookForCode, type LookForCodeProps } from "./LookForCode";
const SWITCHES = [{ mode: "present", label: "Show QR code instead" }] as const;
function text(node: ReactTestInstance): string {
  return node.children.map((child) => (typeof child === "string" ? child : text(child))).join("");
}
function button(tree: ReactTestRenderer, label: string): ReactTestInstance | undefined {
  return tree.root.findAllByType("button").find((node) => text(node).includes(label));
}
function fakeCamera(mode: "ok" | "denied" | "unsupported" = "ok") {
  const state = { starts: 0, stops: 0, code: null as ((payload: string) => void) | null };
  const module = {
    async startQrScanner(options: { video: HTMLVideoElement; onCode: (payload: string) => void }) {
      state.starts += 1;
      if (mode !== "ok") throw Object.assign(new Error("camera failed"), { code: mode });
      state.code = options.onCode;
      return {
        stop: () => {
          state.stops += 1;
        }
      };
    },
    cameraErrorMessage: (code: string) => `camera:${code}`
  };
  return { state, module };
}
function mount(overrides: Partial<LookForCodeProps> = {}, focused: string[] = []) {
  const calls = {
    scans: [] as string[],
    codes: [] as string[],
    switches: [] as string[],
    cancels: 0
  };
  const props: LookForCodeProps = {
    role: "new",
    cameraError: null,
    switches: SWITCHES,
    canSwitch: true,
    onScan: (payload) => void calls.scans.push(payload),
    onCode: (code) => void calls.codes.push(code),
    onSwitch: (mode) => void calls.switches.push(mode),
    onCancel: () => void (calls.cancels += 1),
    ...overrides
  };
  let tree: ReactTestRenderer | null = null;
  act(() => {
    tree = create(<LookForCode {...props} />, {
      createNodeMock: (element) =>
        element.type === "video"
          ? {}
          : element.type === "input"
            ? { focus: () => focused.push("input") }
            : null
    });
  });
  return { tree: tree as unknown as ReactTestRenderer, calls };
}
async function flush(): Promise<void> {
  await act(async () => {
    for (let micro = 0; micro < 8; micro += 1) await Promise.resolve();
  });
}
const mounted: ReactTestRenderer[] = [];
afterEach(() => mounted.splice(0).forEach((tree) => tree.unmount()));
test("scan mode opens the camera, renders no code field, and stops on unmount", async () => {
  const { state, module } = fakeCamera();
  const { tree } = mount({ loadScanner: async () => module });
  await flush();
  expect(state.starts).toBe(1);
  expect(tree.root.findAllByType("input")).toHaveLength(0);
  expect(tree.root.findAllByType("form")).toHaveLength(0);
  expect(button(tree, "Continue")).toBeUndefined();
  act(() => tree.unmount());
  expect(state.stops).toBe(1);
});
test("a camera failure shows the module message and no code field", async () => {
  const denied = fakeCamera("denied");
  const first = mount({ loadScanner: async () => denied.module });
  mounted.push(first.tree);
  await flush();
  expect(text(first.tree.root)).toContain("camera:denied");
  expect(first.tree.root.findAllByType("input")).toHaveLength(0);
  const unsupported = fakeCamera("unsupported");
  const second = mount({ loadScanner: async () => unsupported.module });
  mounted.push(second.tree);
  await flush();
  expect(text(second.tree.root)).toContain("camera:unsupported");
  expect(second.tree.root.findAllByType("input")).toHaveLength(0);
});
test("a decoded payload stops the scanner and reaches onScan once", async () => {
  const { state, module } = fakeCamera();
  const { tree, calls } = mount({ loadScanner: async () => module });
  mounted.push(tree);
  await flush();
  act(() => {
    state.code?.("payload-one");
    state.code?.("payload-two");
  });
  expect(calls.scans).toEqual(["payload-one"]);
  expect(state.stops).toBeGreaterThan(0);
});
test("type mode auto-submits a complete code and has no Continue button", async () => {
  const { tree, calls } = mount({ scan: false });
  mounted.push(tree);
  expect(button(tree, "Continue")).toBeUndefined();
  const input = tree.root.findByType("input");
  act(() => input.props.onChange({ target: { value: "123" } }));
  expect(calls.codes).toEqual([]);
  act(() => tree.root.findByType("input").props.onChange({ target: { value: "123 456" } }));
  expect(tree.root.findByType("input").props.value).toBe("123 456");
  expect(calls.codes).toEqual(["123456"]);
  expect(button(tree, "Continue")).toBeUndefined();
});
test("repeated complete changes and Enter do not submit again; below six re-arms", async () => {
  const { tree, calls } = mount({ scan: false });
  mounted.push(tree);
  act(() => tree.root.findByType("input").props.onChange({ target: { value: "123456" } }));
  act(() => tree.root.findByType("input").props.onChange({ target: { value: "123 456" } }));
  act(() => tree.root.findByType("form").props.onSubmit({ preventDefault() {} }));
  expect(calls.codes).toEqual(["123456"]);
  act(() => tree.root.findByType("input").props.onChange({ target: { value: "12345" } }));
  act(() => tree.root.findByType("input").props.onChange({ target: { value: "654321" } }));
  expect(calls.codes).toEqual(["123456", "654321"]);
});
test("replacing a digit in a complete code submits the corrected code", async () => {
  const { tree, calls } = mount({ scan: false });
  mounted.push(tree);
  act(() => tree.root.findByType("input").props.onChange({ target: { value: "123456" } }));
  act(() => tree.root.findByType("input").props.onChange({ target: { value: "123457" } }));
  expect(calls.codes).toEqual(["123456", "123457"]);
});

test("switch buttons and Cancel call their handlers in scan mode", async () => {
  const { module } = fakeCamera();
  const { tree, calls } = mount({ loadScanner: async () => module });
  mounted.push(tree);
  await flush();
  act(() => button(tree, "Show QR code instead")?.props.onClick());
  expect(calls.switches).toEqual(["present"]);
  act(() => button(tree, "Cancel")?.props.onClick());
  expect(calls.cancels).toBe(1);
});

test("type-only mode starts no camera, hides the video, and focuses the input", async () => {
  const { state, module } = fakeCamera();
  const focused: string[] = [];
  let loads = 0;
  const { tree, calls } = mount(
    {
      scan: false,
      loadScanner: async () => {
        loads += 1;
        return module;
      }
    },
    focused
  );
  mounted.push(tree);
  await flush();
  expect(loads).toBe(0);
  expect(state.starts).toBe(0);
  expect(tree.root.findAllByType("video")).toHaveLength(0);
  expect(focused).toEqual(["input"]);
  expect(tree.root.findByType("section").props["aria-label"]).toBe("Type the code");
  const input = tree.root.findByType("input");
  act(() => input.props.onChange({ target: { value: "482913" } }));
  const describedBy = input.props["aria-describedby"] as string;
  expect(describedBy).toBeTruthy();
  expect(text(tree.root.findByProps({ id: describedBy }))).toContain("4, 8, 2, 9, 1, 3");
  expect(calls.codes).toEqual(["482913"]);
  act(() => tree.root.findByType("form").props.onSubmit({ preventDefault() {} }));
  expect(calls.codes).toEqual(["482913"]);
});
test("type-only mode keeps the switches and Cancel and ignores a camera error", async () => {
  const { module } = fakeCamera();
  const { tree, calls } = mount({
    scan: false,
    cameraError: "camera:denied",
    loadScanner: async () => module
  });
  mounted.push(tree);
  await flush();
  expect(text(tree.root)).not.toContain("camera:denied");
  act(() => button(tree, "Show QR code instead")?.props.onClick());
  expect(calls.switches).toEqual(["present"]);
  act(() => button(tree, "Cancel")?.props.onClick());
  expect(calls.cancels).toBe(1);
});
