import { expect, test } from "bun:test";
import { act, create, type ReactTestInstance, type ReactTestRenderer } from "react-test-renderer";
import type { ProjectRecord } from "../conversationStore";
import {
  ProjectPicker,
  type ProjectPickerProps,
  type ProjectPickerRunTarget
} from "./ProjectPicker";

const PILOT: ProjectRecord = {
  id: "pilot",
  name: "Pilot renewal",
  createdAt: "2026-12-01T09:00:00.000Z",
  instructions: null
};

const ATLAS: ProjectRecord = {
  id: "atlas",
  name: "Atlas",
  createdAt: "2026-12-02T09:00:00.000Z",
  instructions: null
};

const LOCAL: ProjectPickerRunTarget = {
  kind: "local",
  key: "local",
  alias: null,
  path: null,
  label: "This device"
};

const STUDIO: ProjectPickerRunTarget = {
  kind: "ssh",
  key: "ssh:desktop-1:studio",
  alias: "studio",
  path: "/home/reader/pilot",
  label: "studio"
};

const HOST: ProjectPickerRunTarget = {
  kind: "host",
  key: "host:device-2",
  alias: null,
  path: null,
  label: "Studio Mac"
};

function visibleText(node: unknown): string {
  if (node === null || node === undefined) return "";
  if (typeof node === "string") return node;
  if (typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map((child) => visibleText(child)).join("");
  if (typeof node !== "object") return "";
  const children = (node as { readonly children?: unknown }).children;
  if (!Array.isArray(children)) return "";
  return children.map((child) => visibleText(child)).join("");
}

function props(overrides: Partial<ProjectPickerProps> = {}): ProjectPickerProps {
  return {
    projects: [PILOT, ATLAS],
    currentProjectId: null,
    draftTarget: LOCAL,
    projectTargets: {
      pilot: STUDIO,
      atlas: LOCAL
    },
    projectRoots: { atlas: "/Projects/atlas" },
    canChooseFolder: true,
    canCreateProject: true,
    onSelectProject: () => {},
    onChooseFolder: () => {},
    onPickFolder: async () => null,
    onCreateProject: async () => null,
    ...overrides
  };
}

async function render(overrides: Partial<ProjectPickerProps> = {}): Promise<ReactTestRenderer> {
  let root!: ReactTestRenderer;
  await act(async () => {
    root = create(<ProjectPicker {...props(overrides)} />);
  });
  return root;
}

function trigger(root: ReactTestRenderer): ReactTestInstance {
  return root.root.findByProps({ "data-testid": "m1-project-picker-trigger" });
}

test("new thread picker has only a project trigger, no device pill", async () => {
  const root = await render();
  expect(() => root.root.findByProps({ "data-testid": "m1-device-picker-trigger" })).toThrow();
  expect(() => root.root.findByProps({ "data-testid": "m1-device-picker-menu" })).toThrow();
  expect(trigger(root).props["aria-label"]).toBe("Project for this thread: No project");
  root.unmount();
});

test("project menu lists only local projects and selects one", async () => {
  let picked: string | null | undefined;
  const root = await render({ onSelectProject: (id) => (picked = id) });
  await act(async () => trigger(root).props.onClick());
  const rows = root.root.findAllByProps({ role: "menuitemradio" });
  expect(rows.map((row) => visibleText(row))).toEqual([
    "No projectApp-managed folder",
    "Atlas/Projects/atlas"
  ]);
  expect(rows[0]!.props["aria-checked"]).toBe(true);
  await act(async () => rows[1]!.props.onClick());
  expect(picked).toBe("atlas");
  root.unmount();
});

test("a host target hides this-device projects and shows only its own", async () => {
  let picked: string | null | undefined;
  const root = await render({
    draftTarget: HOST,
    onSelectProject: (id) => (picked = id)
  });
  await act(async () => trigger(root).props.onClick());
  const rows = root.root.findAllByProps({ role: "menuitemradio" });
  expect(rows.map((row) => visibleText(row))).toEqual([
    "No projectApp-managed folder on Studio Mac"
  ]);
  expect(
    visibleText(root.root.findByProps({ "data-testid": "m1-project-picker-menu" }))
  ).not.toContain("Atlas");
  await act(async () => rows[0]!.props.onClick());
  expect(picked).toBeNull();
  root.unmount();
});

test("a host project leaves No project unchecked and keeps the separator", async () => {
  const root = await render({
    draftTarget: HOST,
    currentProjectId: "atlas",
    projectTargets: { pilot: STUDIO, atlas: HOST }
  });
  await act(async () => trigger(root).props.onClick());
  const rows = root.root.findAllByProps({ role: "menuitemradio" });
  expect(rows).toHaveLength(2);
  expect(visibleText(rows[0])).toBe("No projectApp-managed folder on Studio Mac");
  expect(rows[0]!.props["aria-checked"]).toBe(false);
  expect(rows[1]!.props["aria-checked"]).toBe(true);
  expect(root.root.findAllByProps({ role: "separator" })).toHaveLength(1);
  root.unmount();
});

test("an SSH target lists projects saved on that alias", async () => {
  let picked: string | null | undefined;
  const root = await render({
    draftTarget: STUDIO,
    onSelectProject: (id) => (picked = id)
  });
  await act(async () => trigger(root).props.onClick());
  const rows = root.root.findAllByProps({ role: "menuitemradio" });
  expect(rows).toHaveLength(2);
  expect(visibleText(rows[0])).toBe("No projectApp-managed folder on studio");
  expect(visibleText(rows[1])).toContain("Pilot renewal");
  expect(visibleText(rows[1])).toContain("/home/reader/pilot");
  await act(async () => rows[0]!.props.onClick());
  expect(picked).toBeNull();
  root.unmount();
});

test("invalid draft target hides every project and blocks project creation", async () => {
  const root = await render({
    draftTarget: { kind: "invalid", key: "invalid:x", alias: null, path: null, label: null }
  });
  await act(async () => trigger(root).props.onClick());
  expect(root.root.findAllByProps({ role: "menuitemradio" })).toHaveLength(0);
  expect(visibleText(root.root.findByProps({ "data-testid": "m1-project-picker-menu" }))).toContain(
    "No projects on unavailable device yet."
  );
  root.unmount();
});

test("needsProject names the fix in warning tone on a remote target", async () => {
  const root = await render({ draftTarget: HOST, needsProject: true, variant: "tray" });
  const button = trigger(root);
  expect(visibleText(button)).toContain("Choose project");
  expect(button.props["data-needs-project"]).toBe("true");
  expect(button.props.title).toBe("Choose a project to run on Studio Mac.");
  expect(button.props["aria-label"]).toBe("Choose a project to run on Studio Mac.");
  expect(button.props.className).toContain("text-m1-warning");
  root.unmount();
});

test("needsProject leaves a local target as No project", async () => {
  const root = await render({ draftTarget: LOCAL, needsProject: true, variant: "tray" });
  const button = trigger(root);
  expect(visibleText(button)).toContain("No project");
  expect(button.props["data-needs-project"]).toBeUndefined();
  expect(button.props["aria-label"]).toBe("Project for this thread: No project");
  root.unmount();
});

function keyEvent(key: string) {
  return {
    key,
    preventDefault: () => {},
    stopPropagation: () => {}
  };
}

test("compact with no project shows only the folder icon and keeps a 44px touch target", async () => {
  const root = await render({ variant: "compact" });
  const picker = root.root.findByProps({ "data-testid": "m1-project-picker" });
  const button = trigger(root);
  expect(picker.props["data-variant"]).toBe("compact");
  expect(visibleText(button)).toBe("");
  expect(visibleText(button)).not.toContain("No project");
  expect(button.props["aria-label"]).toBe("Project for this thread: No project");
  expect(button.props.title).toBe("No project");
  expect(button.props["data-needs-project"]).toBeUndefined();
  expect(button.props.className).toContain("h-11");
  expect(button.props.className).toContain("min-w-11");
  expect(button.props.className).toContain("[@media(pointer:fine)]:after:-inset-y-2");
  root.unmount();
});

test("compact shows the selected project name, its full label, and a truncated cap", async () => {
  const root = await render({ variant: "compact", currentProjectId: "pilot" });
  const button = trigger(root);
  expect(visibleText(button)).toContain("Pilot renewal");
  expect(visibleText(button)).not.toContain("Project");
  expect(button.props["aria-label"]).toBe("Project for this thread: Pilot renewal");
  expect(button.props.title).toBe("Pilot renewal");
  const label = button.findAllByType("span").find((node) => visibleText(node) === "Pilot renewal");
  expect(label?.props.className).toContain("max-w-[7rem]");
  expect(label?.props.className).toContain("truncate");
  root.unmount();
});

test("compact needsProject shows the warning label on a remote target", async () => {
  const root = await render({
    variant: "compact",
    draftTarget: HOST,
    needsProject: true
  });
  const button = trigger(root);
  expect(visibleText(button)).toContain("Choose project");
  expect(button.props["data-needs-project"]).toBe("true");
  expect(button.props["aria-label"]).toBe("Choose a project to run on Studio Mac.");
  expect(button.props.title).toBe("Choose a project to run on Studio Mac.");
  expect(button.props.className).toContain("text-m1-warning");
  root.unmount();
});

test("compact needsProject stays icon-only on a local target", async () => {
  const root = await render({
    variant: "compact",
    draftTarget: LOCAL,
    needsProject: true
  });
  const button = trigger(root);
  expect(visibleText(button)).toBe("");
  expect(button.props["data-needs-project"]).toBeUndefined();
  expect(button.props["aria-label"]).toBe("Project for this thread: No project");
  root.unmount();
});

test("compact opens the same menu rows and project actions", async () => {
  let picked: string | null | undefined;
  let openedFolder = 0;
  const root = await render({
    variant: "compact",
    onSelectProject: (id) => (picked = id),
    onChooseFolder: () => {
      openedFolder += 1;
    }
  });
  const button = trigger(root);
  await act(async () => button.props.onClick());
  expect(button.props["aria-expanded"]).toBe(true);
  const menu = root.root.findByProps({ "data-testid": "m1-project-picker-menu" });
  expect(menu.props.role).toBe("menu");
  expect(menu.props["aria-label"]).toBe("Project for this thread");
  expect(menu.props.style).toEqual({ left: 0 });
  expect(menu.props.className).toContain("bottom-[calc(100%+0.5rem)]");
  const rows = root.root.findAllByProps({ role: "menuitemradio" });
  expect(rows.map((row) => visibleText(row))).toEqual([
    "No projectApp-managed folder",
    "Atlas/Projects/atlas"
  ]);
  expect(rows[0]!.props["aria-checked"]).toBe(true);
  await act(async () => rows[1]!.props.onClick());
  expect(picked).toBe("atlas");
  expect(button.props["aria-expanded"]).toBe(false);

  await act(async () => trigger(root).props.onClick());
  expect(root.root.findByProps({ "data-testid": "m1-project-picker-create" })).toBeDefined();
  await act(async () =>
    root.root.findByProps({ "data-testid": "m1-project-picker-open-folder" }).props.onClick()
  );
  expect(openedFolder).toBe(1);
  root.unmount();
});

test("compact opens with the arrow keys and closes on Escape, returning focus to the trigger", async () => {
  const focused: string[] = [];
  let root!: ReactTestRenderer;
  await act(async () => {
    root = create(<ProjectPicker {...props({ variant: "compact" })} />, {
      createNodeMock: (element) => {
        const testId = (element.props as { "data-testid"?: string })["data-testid"];
        return testId === "m1-project-picker-trigger"
          ? { focus: () => focused.push("focus") }
          : null;
      }
    });
  });
  const button = trigger(root);
  await act(async () => button.props.onKeyDown(keyEvent("ArrowDown")));
  expect(button.props["aria-expanded"]).toBe(true);
  const menu = root.root.findByProps({ "data-testid": "m1-project-picker-menu" });
  expect(menu.props.role).toBe("menu");
  await act(async () => menu.props.onKeyDown(keyEvent("Escape")));
  expect(trigger(root).props["aria-expanded"]).toBe(false);
  expect(trigger(root).props["aria-controls"]).toBeUndefined();
  expect(focused).toEqual(["focus"]);
  root.unmount();
});
