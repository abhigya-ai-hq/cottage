import { expect, test } from "bun:test";
import { createRef } from "react";
import { Check } from "lucide-react";
import { act, create, type ReactTestInstance, type ReactTestRenderer } from "react-test-renderer";
import { M1ChatHeader, type M1ChatHeaderProps } from "./M1ChatHeader";
import { buildExecutionDevices } from "../remoteControl/deviceModel";
import { TARGET_LOADING_REASON } from "../remoteControl/useChatControl";
import { normalizeCapabilities } from "../control/protocol";
import type { ExecutionDeviceControlProps } from "../remoteControl/DevicePicker";

function deviceChoice(
  overrides: Partial<ExecutionDeviceControlProps> = {}
): ExecutionDeviceControlProps {
  const entries = buildExecutionDevices({
    localDeviceId: "local",
    isWeb: false,
    devices: [
      { deviceId: "local", label: "Laptop" },
      { deviceId: "desktop", label: "Studio Mac" }
    ],
    presence: {
      online: [
        { deviceId: "desktop", capabilities: normalizeCapabilities({ host: true, agent: true }) }
      ]
    }
  });
  return {
    entries,
    currentTarget: { kind: "local" },
    onSelect: () => {},
    ...overrides
  };
}

function localOnlyChoice(
  overrides: Partial<ExecutionDeviceControlProps> = {}
): ExecutionDeviceControlProps {
  const entries = buildExecutionDevices({
    localDeviceId: "local",
    isWeb: false,
    devices: [{ deviceId: "local", label: "Laptop" }],
    presence: { online: [] }
  });
  return {
    entries,
    currentTarget: { kind: "local" },
    onSelect: () => {},
    ...overrides
  };
}

function props(overrides: Partial<M1ChatHeaderProps> = {}): M1ChatHeaderProps {
  return {
    title: "Pilot renewal terms",
    transcript: "",
    onOpenSidebar: () => {},
    onNewChat: () => {},
    busy: false,
    compact: false,
    showNewChat: false,
    sidebarTriggerRef: createRef<HTMLButtonElement>(),
    writeText: async () => {},
    ...overrides
  };
}

function plainText(node: ReactTestInstance): string {
  return node.children
    .map((child) => (typeof child === "string" ? child : plainText(child)))
    .join(" ")
    .replace(/\s+/g, " ")
    .trim();
}

function renderHeader(overrides: Partial<M1ChatHeaderProps> = {}): ReactTestRenderer {
  let root!: ReactTestRenderer;
  act(() => {
    root = create(<M1ChatHeader {...props(overrides)} />);
  });
  return root;
}

/**
 * Bun's runner has no DOM. The title effect reads and writes exactly one
 * property, so a stub with `title` is the whole surface it needs.
 */
function fakeDocument(initialTitle = "Cottage"): { title: () => string; restore: () => void } {
  const globals = globalThis as { document?: unknown };
  const previous = globals.document;
  const stub = { title: initialTitle };
  globals.document = stub;

  return {
    title: () => stub.title,
    restore: () => {
      if (previous === undefined) delete globals.document;
      else globals.document = previous;
    }
  };
}

test("the running title exposes the full string to a mouse user", () => {
  const title = "Draft a note to the team about the launch window";
  const root = renderHeader({ title });

  const heading = root.root.findByType("h1");
  expect(heading.props.title).toBe(title);
  expect(heading.props.children).toBe(title);
  // The title stays a label, not a second accessible name source: the text is
  // the heading's own content, and `title` is not announced.
  expect(heading.props["aria-label"]).toBeUndefined();

  root.unmount();
});

test("the heading names the folder the chat runs in and opens it", () => {
  let opened = 0;
  const root = renderHeader({
    location: "/Projects/pilot-renewal",
    onOpenLocation: () => {
      opened += 1;
    }
  });

  const location = root.root.findByProps({ "data-testid": "m1-chat-location" });
  expect(location.props.title).toBe("/Projects/pilot-renewal");
  expect(location.findAllByType("svg")).toHaveLength(1);
  expect(location.findAllByType("bdi")[0]!.props.children).toBe("/Projects/pilot-renewal");

  act(() => location.props.onClick());
  expect(opened).toBe(1);

  root.unmount();
});

test("an app-managed folder is a single folder icon", () => {
  let opened = 0;
  const root = renderHeader({
    location: "Cottage app folder",
    onOpenLocation: () => {
      opened += 1;
    }
  });

  const location = root.root.findByProps({ "data-testid": "m1-chat-location" });
  expect(location.props.title).toBe("Cottage app folder");
  expect(location.props["aria-label"]).toBe("Open files in Cottage app folder");
  expect(location.findAllByType("svg")).toHaveLength(1);
  expect(location.findAllByType("bdi")).toHaveLength(0);
  expect(plainText(location)).toBe("");
  expect(root.root.findAllByProps({ "data-testid": "m1-header-capsule" })).toHaveLength(0);

  act(() => location.props.onClick());
  expect(opened).toBe(1);

  root.unmount();
});

test("an app-managed folder sits beside the device capsule without joining it", () => {
  const root = renderHeader({
    location: "Cottage app folder",
    onOpenLocation: () => {},
    executionDevice: deviceChoice()
  });

  const capsule = root.root.findByProps({ "data-testid": "m1-header-capsule" });
  expect(capsule.findAllByProps({ "data-testid": "m1-chat-location" })).toHaveLength(0);
  expect(root.root.findByProps({ "data-testid": "m1-chat-location" })).toBeDefined();

  root.unmount();
});

test("a draft or a surface without a location has no location line", () => {
  const root = renderHeader({ title: "" });
  expect(root.root.findAllByProps({ "data-testid": "m1-chat-location" })).toHaveLength(0);
  root.unmount();

  const noHandler = renderHeader({ location: "/Projects/pilot-renewal" });
  expect(noHandler.root.findAllByProps({ "data-testid": "m1-chat-location" })).toHaveLength(0);
  noHandler.unmount();
});

test("a remote run shows its host, status and project instead of the location line", () => {
  const root = renderHeader({
    remote: "studio",
    remoteRun: {
      hostLabel: "Studio Mac",
      phase: "running",
      text: "Running on Studio Mac",
      projectLabel: "Pilot renewal"
    }
  });

  const status = root.root.findByProps({ "data-testid": "m1-chat-remote-status" });
  expect(plainText(status)).toContain("Running on Studio Mac");
  expect(plainText(status)).toContain("Pilot renewal");
  expect(status.props.role).toBe("status");
  expect(status.props["data-status"]).toBe("running");
  expect(root.root.findAllByProps({ "data-testid": "m1-chat-remote" })).toHaveLength(0);
  expect(root.root.findAllByProps({ "data-testid": "m1-chat-device-local" })).toHaveLength(0);
  // A remote run has no local folder to open, so the location line is gone.
  expect(root.root.findAllByProps({ "data-testid": "m1-chat-location" })).toHaveLength(0);
  root.unmount();

  const local = renderHeader({ location: "/Projects/pilot-renewal", onOpenLocation: () => {} });
  expect(local.root.findAllByProps({ "data-testid": "m1-chat-remote-status" })).toHaveLength(0);
  expect(local.root.findAllByProps({ "data-testid": "m1-chat-device-local" })).toHaveLength(0);
  expect(local.root.findByProps({ "data-testid": "m1-chat-location" })).toBeDefined();
  local.unmount();
});

test("no running title means no heading and no stray tooltip", () => {
  const root = renderHeader({ title: "" });

  expect(root.root.findAllByType("h1")).toHaveLength(0);
  const hostTitles = root.root.findAll(
    (node) => typeof node.type === "string" && node.props.title !== undefined
  );
  expect(hostTitles).toHaveLength(0);

  root.unmount();
});

test("the tab names the open conversation", () => {
  const document = fakeDocument();

  try {
    const root = renderHeader({ title: "Pilot renewal terms" });
    expect(document.title()).toBe("Pilot renewal terms · Cottage");

    // A new conversation renames the tab instead of keeping the old name.
    act(() => {
      root.update(<M1ChatHeader {...props({ title: "Salary band" })} />);
    });
    expect(document.title()).toBe("Salary band · Cottage");

    // Leaving the chat restores whatever the tab said before the header
    // mounted, so a conversation's name never outlives its surface.
    act(() => root.unmount());
    expect(document.title()).toBe("Cottage");
  } finally {
    document.restore();
  }
});

test("an untitled conversation leaves the tab on the product name", () => {
  const document = fakeDocument("Somewhere else");

  try {
    const root = renderHeader({ title: "   " });
    expect(document.title()).toBe("Cottage");

    act(() => root.unmount());
    expect(document.title()).toBe("Somewhere else");
  } finally {
    document.restore();
  }
});

function openMore(root: ReactTestRenderer): void {
  act(() => root.root.findByProps({ "data-testid": "m1-open-more" }).props.onClick());
}

test("the Files control appears only when the chat has a workspace to list", () => {
  let opened = 0;
  const browser = renderHeader();
  openMore(browser);
  expect(browser.root.findAllByProps({ "data-testid": "m1-open-files" })).toHaveLength(0);
  browser.unmount();

  // A flag with no handler is not an affordance.
  const noHandler = renderHeader({ filesAvailable: true });
  openMore(noHandler);
  expect(noHandler.root.findAllByProps({ "data-testid": "m1-open-files" })).toHaveLength(0);
  noHandler.unmount();

  const root = renderHeader({
    filesAvailable: true,
    onOpenFiles: () => {
      opened += 1;
    }
  });
  openMore(root);
  const control = root.root.findByProps({ "data-testid": "m1-open-files" });
  expect(control.props["aria-label"]).toBe("Files from this thread");
  expect(control.props["aria-haspopup"]).toBe("dialog");
  act(() => control.props.onClick());
  expect(opened).toBe(1);
  root.unmount();
});

test("the actions menu orders Copy, Files, Branches and Rules", () => {
  const root = renderHeader({
    filesAvailable: true,
    onOpenFiles: () => {},
    branchesAvailable: true,
    onOpenBranches: () => {},
    remote: "studio",
    onOpenRules: () => {}
  });
  openMore(root);
  const items = root.root
    .findByProps({ "data-testid": "m1-chat-more-menu" })
    .findAllByType("button");
  expect(items.map((node) => node.props["data-testid"])).toEqual([
    "m1-copy-conversation",
    "m1-open-files",
    "m1-open-branches",
    "m1-open-rules"
  ]);
  root.unmount();
});

test("the Open from device action appears only when the realm wires a picker", () => {
  let opened = 0;
  const browser = renderHeader();
  openMore(browser);
  expect(browser.root.findAllByProps({ "data-testid": "m1-open-device-file" })).toHaveLength(0);
  browser.unmount();

  const root = renderHeader({
    title: "",
    onOpenDeviceFile: () => {
      opened += 1;
    }
  });
  openMore(root);
  const control = root.root.findByProps({ "data-testid": "m1-open-device-file" });
  expect(control.props["aria-label"]).toBe("Open a file from this device");
  expect(plainText(control)).toContain("Open from device");
  act(() => control.props.onClick());
  expect(opened).toBe(1);
  expect(root.root.findByProps({ "data-testid": "m1-chat-more-menu" }).props.hidden).toBe(true);
  root.unmount();
});

test("the Branches control appears only when there is a map to open", () => {
  let opened = 0;
  const linear = renderHeader();
  openMore(linear);
  expect(linear.root.findAllByProps({ "data-testid": "m1-open-branches" })).toHaveLength(0);
  linear.unmount();

  const root = renderHeader({
    branchesAvailable: true,
    onOpenBranches: () => {
      opened += 1;
    }
  });
  openMore(root);
  const control = root.root.findByProps({ "data-testid": "m1-open-branches" });
  expect(control.props["aria-label"]).toBe("Versions");
  expect(control.props.className).toContain("m1-press");
  expect(control.props["aria-haspopup"]).toBe("dialog");
  expect(control.props["aria-expanded"]).toBe(false);
  act(() => control.props.onClick());
  expect(opened).toBe(1);
  root.unmount();
});

test("the Branches control reports the panel it opened", () => {
  const root = renderHeader({
    branchesAvailable: true,
    branchesOpen: true,
    onOpenBranches: () => {}
  });
  openMore(root);
  expect(root.root.findByProps({ "data-testid": "m1-open-branches" }).props["aria-expanded"]).toBe(
    true
  );
  root.unmount();
});

test("the rules control appears on a remote chat and never on a local one", () => {
  let opened = 0;
  const local = renderHeader({ onOpenRules: () => {} });
  openMore(local);
  expect(local.root.findAllByProps({ "data-testid": "m1-open-rules" })).toHaveLength(0);
  local.unmount();

  // A handler with no host has nothing to explain, so the control stays away.
  const noHost = renderHeader({ location: "/Projects/pilot-renewal", onOpenRules: () => {} });
  openMore(noHost);
  expect(noHost.root.findAllByProps({ "data-testid": "m1-open-rules" })).toHaveLength(0);
  noHost.unmount();

  const root = renderHeader({
    remote: "studio",
    onOpenRules: () => {
      opened += 1;
    }
  });
  openMore(root);
  const control = root.root.findByProps({ "data-testid": "m1-open-rules" });
  expect(control.props["aria-label"]).toBe("Remote command rules");
  expect(control.props["aria-haspopup"]).toBe("dialog");
  act(() => control.props.onClick());
  expect(opened).toBe(1);
  root.unmount();
});

test("an empty desktop header with no controls is not rendered", () => {
  const root = renderHeader({ title: "" });

  expect(root.toJSON()).toBeNull();

  root.unmount();
});

test("a compact empty header keeps the sidebar trigger and wordmark", () => {
  const root = renderHeader({ title: "", compact: true });

  const header = root.root.findByType("header");
  expect(header.findByProps({ "aria-label": "Open sidebar" })).toBeDefined();
  expect(header.findAllByProps({ "aria-label": "Cottage" }).length).toBeGreaterThan(0);

  root.unmount();
});

test("a draft chat still says which host it runs on", () => {
  const root = renderHeader({
    title: "",
    remote: "studio",
    remoteRun: {
      hostLabel: "Studio Mac",
      phase: "idle",
      text: "Idle on Studio Mac",
      projectLabel: null
    }
  });

  // No heading yet, but the host is a fact before the first word is typed.
  expect(root.root.findAllByType("h1")).toHaveLength(0);
  const status = root.root.findByProps({ "data-testid": "m1-chat-remote-status" });
  expect(plainText(status)).toContain("Idle on Studio Mac");

  root.unmount();
});

test("the header groups the device capsule, one actions menu and New chat", () => {
  const root = renderHeader({
    executionDevice: deviceChoice(),
    filesAvailable: true,
    onOpenFiles: () => {},
    branchesAvailable: true,
    onOpenBranches: () => {},
    showNewChat: true
  });

  const header = root.root.findByType("header");
  const trigger = header.findByProps({ "data-testid": "m1-device-picker-trigger" });
  expect(trigger.props["aria-label"]).toBe("Run on This device. Change device.");
  expect(header.findAllByProps({ "data-testid": "m1-composer-toolbar" })).toHaveLength(0);
  expect(header.findByProps({ "data-testid": "m1-header-capsule" })).toBeDefined();

  const buttons = header.findAll(
    (node) =>
      node.type === "button" &&
      !["m1-copy-conversation", "m1-open-files", "m1-open-branches", "m1-open-rules"].includes(
        node.props["data-testid"] as string
      )
  );
  const deviceAt = buttons.findIndex(
    (node) => node.props["data-testid"] === "m1-device-picker-trigger"
  );
  const moreAt = buttons.findIndex((node) => node.props["data-testid"] === "m1-open-more");
  const newChatAt = buttons.findIndex((node) => node.props["aria-label"] === "New thread");
  expect(deviceAt).toBeGreaterThanOrEqual(0);
  expect(moreAt).toBe(deviceAt + 1);
  expect(newChatAt).toBe(moreAt + 1);

  openMore(root);
  expect(header.findByProps({ "data-testid": "m1-open-files" })).toBeDefined();
  expect(header.findByProps({ "data-testid": "m1-open-branches" })).toBeDefined();
  expect(header.findByProps({ "data-testid": "m1-copy-conversation" })).toBeDefined();
  root.unmount();
});

test("the compact header keeps the device capsule and New chat side by side", () => {
  const root = renderHeader({
    compact: true,
    title: "Hello",
    executionDevice: deviceChoice(),
    showNewChat: true
  });

  const header = root.root.findByType("header");
  const trigger = header.findByProps({ "data-testid": "m1-device-picker-trigger" });
  expect(trigger.props.className).toContain("h-full");
  expect(trigger.props.className).toContain("max-w-[11rem]");
  expect(trigger.props["aria-label"]).toBe("Run on This device. Change device.");
  const label = header.findByProps({ "data-testid": "m1-device-picker-label" });
  expect(plainText(label)).toContain("This device");
  expect(header.findByProps({ "aria-label": "New thread" })).toBeDefined();
  expect(header.findByProps({ "aria-label": "Open sidebar" })).toBeDefined();
  root.unmount();
});

test("a single local device hides the chip, but its blocker notice still shows in the header", () => {
  const hidden = renderHeader({ executionDevice: localOnlyChoice() });
  expect(hidden.root.findAllByProps({ "data-testid": "m1-device-picker" })).toHaveLength(0);
  expect(hidden.root.findAllByProps({ "data-testid": "m1-device-picker-notice" })).toHaveLength(0);
  hidden.unmount();

  const noticed = renderHeader({
    executionDevice: localOnlyChoice({ notice: TARGET_LOADING_REASON })
  });
  expect(noticed.root.findAllByProps({ "data-testid": "m1-device-picker-trigger" })).toHaveLength(
    1
  );
  expect(
    noticed.root.findByProps({ "data-testid": "m1-device-picker-notice" }).props.children
  ).toBe(TARGET_LOADING_REASON);
  noticed.unmount();
});

test("the header controls press and the copied mark confirms", async () => {
  const compact = renderHeader({ compact: true, showNewChat: true });
  for (const label of ["Open sidebar", "New thread"]) {
    const control = compact.root.findByProps({ "aria-label": label });
    expect(control.props.className).toContain("m1-press-icon");
    expect(control.props.className).not.toContain("active:scale-");
  }
  compact.unmount();

  const root = renderHeader({
    showNewChat: true,
    branchesAvailable: true,
    onOpenBranches: () => {},
    transcript: "A transcript"
  });

  expect(root.root.findByProps({ "data-testid": "m1-open-more" }).props.className).toContain(
    "m1-press-icon"
  );
  openMore(root);
  const branchItem = root.root.findByProps({ "data-testid": "m1-open-branches" });
  expect(branchItem.props.className).toContain("m1-press");
  expect(branchItem.props.className).not.toContain("active:scale-");

  await act(async () => {
    root.root.findByProps({ "data-testid": "m1-copy-conversation" }).props.onClick();
    await Promise.resolve();
    await new Promise((resolve) => setTimeout(resolve, 0));
    await Promise.resolve();
  });
  const more = root.root.findByProps({ "data-testid": "m1-open-more" });
  expect(more.findByType(Check).props.className).toContain("m1-confirm");
  root.unmount();
});
