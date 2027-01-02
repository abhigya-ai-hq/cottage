import { expect, test } from "bun:test";
import type { ReactElement } from "react";
import { act, create, type ReactTestInstance, type ReactTestRenderer } from "react-test-renderer";
import { TRUST_PIN_KEY_PREFIX } from "../trustPin";
import type { ConversationRecord } from "../conversationStore";
import { M1ExportSourceContext, exportText, type ExportFile } from "../export";
import type { FileSaveOutcome } from "@/ports/file";
import { M1_INSTRUCTIONS_MAX, M1_INSTRUCTIONS_STORAGE_KEY } from "../instructions";
import {
  M1_PREFERENCES_STORAGE_KEY,
  type M1PreferenceRoot,
  type M1PreferenceStorage
} from "../preferences";
import {
  M1SettingsPage,
  type AccountDataPort,
  type DeviceGrantsPort,
  type M1SettingsPageProps,
  type M1SettingsTheme
} from "./M1SettingsPage";
import {
  SETTINGS_TABS,
  SETTINGS_TAB_LABELS,
  settingsTabFromAnchor,
  type SettingsTab
} from "./settingsTabs";
import type { MemoryRepository } from "../evoluMemory";
import { MEMORY_ENABLED_STORAGE_KEY, type MemoryEnabledStorage } from "../memory/memoryEnabled";
import type { MemoryRecord } from "../memory/types";
import { registerSyncRegistrationOpener } from "../syncRegistrationEntry";

function props(overrides: Partial<M1SettingsPageProps> = {}): M1SettingsPageProps {
  return {
    onBack: () => {},
    email: "person@example.test",
    historyMode: "local",
    theme: "system",
    onThemeChange: () => {},
    conversationCount: 3,
    storageLabel: "Saved on this device",
    ...overrides
  };
}

function renderSettings(
  overrides: Partial<M1SettingsPageProps> = {},
  conversations: readonly ConversationRecord[] | null = null,
  options?: { readonly createNodeMock?: (element: ReactElement) => unknown }
): ReactTestRenderer {
  const page = <M1SettingsPage {...props(overrides)} />;
  const element =
    conversations === null ? (
      page
    ) : (
      <M1ExportSourceContext.Provider value={{ signedIn: true, authMode: "native", conversations }}>
        {page}
      </M1ExportSourceContext.Provider>
    );
  let root!: ReactTestRenderer;
  act(() => {
    root = create(
      element,
      options?.createNodeMock === undefined ? undefined : { createNodeMock: options.createNodeMock }
    );
  });
  return root;
}

function textContent(node: ReactTestInstance): string {
  return node.children
    .map((child) => (typeof child === "string" ? child : textContent(child)))
    .join("");
}

function button(root: ReactTestRenderer, label: string): ReactTestInstance | undefined {
  return root.root.findAllByType("button").find((node) => textContent(node).trim() === label);
}

function buttonContaining(root: ReactTestRenderer, label: string): ReactTestInstance | undefined {
  return root.root.findAllByType("button").find((node) => textContent(node).includes(label));
}

function sectionHeadings(root: ReactTestRenderer): string[] {
  return root.root.findAllByType("h2").map((node) => textContent(node));
}

interface MemoryPreferenceStorage extends M1PreferenceStorage {
  readonly values: Map<string, string>;
}

function memoryPreferenceStorage(initial: Record<string, string> = {}): MemoryPreferenceStorage {
  const values = new Map<string, string>(Object.entries(initial));
  return {
    values,
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => {
      values.set(key, value);
    }
  };
}

interface MemoryPreferenceRoot extends M1PreferenceRoot {
  readonly style: { fontSize: string };
}

function memoryPreferenceRoot(): MemoryPreferenceRoot {
  return {
    style: { fontSize: "" }
  };
}

function grantsPort(): DeviceGrantsPort {
  return {
    grants: async () => [],
    grantRemove: async () => {},
    grantsClear: async () => {}
  };
}

function preferenceGroup(root: ReactTestRenderer): ReactTestInstance {
  return root.root.findByProps({ "data-testid": "m1-settings-text-size-group" });
}

test("shows one tab at a time and keeps the page chrome around it", () => {
  const appearance = renderSettings({ theme: null });

  // The theme row disappears with the provider; text size and tool detail do
  // not depend on it, so the tab stays with the controls it can offer.
  expect(
    appearance.root
      .findAllByProps({ role: "radiogroup" })
      .map((node) => node.props["aria-labelledby"])
  ).toEqual(["m1-settings-text-size", "m1-settings-tool-detail"]);
  expect(appearance.root.findByType("h1").props.children).toBe("Settings");
  expect(
    appearance.root.findByProps({ children: "Preferences for this account and device." })
  ).toBeDefined();
  // The other tabs are not rendered beside it.
  expect(appearance.root.findAllByProps({ id: "m1-settings-trust" })).toHaveLength(0);
  appearance.unmount();

  const trust = renderSettings({ tab: "trust" });
  expect(trust.root.findByProps({ id: "m1-settings-trust" })).toBeDefined();
  trust.unmount();

  const permissions = renderSettings({ tab: "permissions", deviceGrants: grantsPort() });
  expect(permissions.root.findByProps({ id: "m1-settings-permissions" })).toBeDefined();
  permissions.unmount();

  const data = renderSettings({ tab: "data" });
  expect(data.root.findByProps({ children: "Threads" })).toBeDefined();
  expect(data.root.findByProps({ children: 3 })).toBeDefined();
  data.unmount();
});

test("Permissions reads one Apps row that opens the page", async () => {
  let opened = 0;
  const root = renderSettings({
    tab: "permissions",
    onOpenConnectors: () => (opened += 1)
  });

  const row = root.root.findByProps({ "data-testid": "m1-settings-connectors" });
  expect(textContent(row)).toContain("Apps");
  expect(textContent(row)).toContain("Apps Cottage can use for you on this device");
  await act(async () => row.props.onClick());
  expect(opened).toBe(1);

  root.unmount();
});

test("Data no longer carries the Apps row", () => {
  const root = renderSettings({ tab: "data", onOpenConnectors: () => {} });

  expect(root.root.findAllByProps({ "data-testid": "m1-settings-connectors" })).toHaveLength(0);

  root.unmount();
});

test("Permissions keeps only remembered actions and Apps; the composer owns capability controls", () => {
  const root = renderSettings({
    tab: "permissions",
    deviceGrants: grantsPort(),
    onOpenConnectors: () => {}
  });

  expect(textContent(root.root)).toContain("Choose what Cottage can do or use for you.");
  expect(root.root.findByProps({ id: "m1-settings-permissions-can-do" })).toBeDefined();
  expect(root.root.findByProps({ id: "m1-settings-permissions-can-use" })).toBeDefined();
  expect(root.root.findByProps({ "data-testid": "m1-settings-allowed-tools" })).toBeDefined();
  expect(root.root.findByProps({ "data-testid": "m1-settings-connectors" })).toBeDefined();
  expect(root.root.findAllByProps({ "data-testid": "m1-settings-local-bash" })).toHaveLength(0);
  expect(root.root.findAllByProps({ "data-testid": "m1-settings-web-search" })).toHaveLength(0);
  expect(root.root.findAllByProps({ children: "Run shell commands on this device" })).toHaveLength(
    0
  );
  expect(root.root.findAllByProps({ children: "Web search" })).toHaveLength(0);

  root.unmount();
});

test("Permissions falls back to Appearance where this build offers no permission surfaces", () => {
  const root = renderSettings({ tab: "permissions" });

  expect(root.root.findByProps({ id: "m1-settings-appearance" })).toBeDefined();
  expect(root.root.findAllByProps({ id: "m1-settings-permissions" })).toHaveLength(0);

  root.unmount();
});

test("Permissions on compact keeps only Apps; capability controls stay in the composer", () => {
  const root = renderSettings({
    tab: "permissions",
    compact: true,
    onOpenConnectors: () => {}
  });

  expect(root.root.findByProps({ "data-testid": "m1-settings-connectors" })).toBeDefined();
  expect(root.root.findAllByProps({ "data-testid": "m1-settings-local-bash" })).toHaveLength(0);
  expect(root.root.findAllByProps({ "data-testid": "m1-settings-web-search" })).toHaveLength(0);
  expect(root.root.findAllByProps({ id: "m1-settings-permissions-can-do" })).toHaveLength(0);

  root.unmount();
});

test("Trust carries the report without permission controls or a separate mechanism note", () => {
  const root = renderSettings({
    tab: "trust",
    trustDetails: <div data-testid="trust-report">Full report</div>,
    deviceGrants: grantsPort(),
    onOpenConnectors: () => {}
  });

  expect(root.root.findByProps({ "data-testid": "trust-report" })).toBeDefined();
  expect(root.root.findAllByProps({ "data-testid": "m1-settings-allowed-tools" })).toHaveLength(0);
  expect(root.root.findAllByProps({ "data-testid": "m1-settings-local-bash" })).toHaveLength(0);
  expect(root.root.findAllByProps({ "data-testid": "m1-settings-web-search" })).toHaveLength(0);
  expect(root.root.findAllByProps({ "data-testid": "m1-settings-connectors" })).toHaveLength(0);
  expect(
    root.root.findAllByProps({ "data-testid": "m1-settings-trust-controls-note" })
  ).toHaveLength(0);
  expect(root.root.findAll((node) => node.props.role === "switch")).toHaveLength(0);
  expect(root.root.findAllByType("input")).toHaveLength(0);

  root.unmount();
});

test("the Memory tab forwards repository, storage, and event target seams", async () => {
  const record: MemoryRecord = {
    id: "memory-1",
    text: "You prefer concise replies.",
    createdAt: "2026-12-01T10:00:00.000Z",
    updatedAt: null,
    lastUsedAt: null,
    sourceConversationId: null,
    sourceMessageId: null
  };
  const records: readonly MemoryRecord[] = [record];
  const repository: MemoryRepository = {
    load: async () => records,
    getSnapshot: () => records,
    subscribe: () => () => {},
    create: async () => "memory-2",
    update: async () => {},
    remove: async () => {},
    clear: async () => {},
    replaceProfile: async () => {},
    markUsed: async () => {},
    dispose: () => {}
  };
  const values = new Map<string, string>([
    [MEMORY_ENABLED_STORAGE_KEY, JSON.stringify({ schema: 1, enabled: false })]
  ]);
  const storage: MemoryEnabledStorage = {
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => {
      values.set(key, value);
    }
  };
  const target = new EventTarget();
  const root = renderSettings({
    tab: "memory",
    memoryRepository: repository,
    memoryStorage: storage,
    memoryEventTarget: target
  });
  await act(async () => {
    await Promise.resolve();
  });

  expect(root.root.findAllByProps({ id: "m1-settings-memory" }).length).toBeGreaterThan(0);
  const toggle = () =>
    root.root.find(
      (node) => node.type === "button" && node.props["data-testid"] === "m1-settings-memory-toggle"
    );
  expect(toggle().props["aria-checked"]).toBe(false);
  expect(
    textContent(root.root.findByProps({ "data-testid": "m1-settings-memory-paragraph" }))
  ).toContain("You prefer concise replies.");

  act(() => {
    values.set(MEMORY_ENABLED_STORAGE_KEY, JSON.stringify({ schema: 1, enabled: true }));
    target.dispatchEvent(new Event("cottage:memory-enabled"));
  });
  expect(toggle().props["aria-checked"]).toBe(true);
  root.unmount();
});

test("the memory deep link lands on its tab and compact focus follows to it", () => {
  const globalWithDocument = globalThis as { document?: unknown };
  const hadDocument = Object.prototype.hasOwnProperty.call(globalThis, "document");
  const original = globalWithDocument.document;
  const focused: string[] = [];
  const targets = new Map(
    SETTINGS_TABS.map((tab) => [
      `m1-settings-${tab}`,
      {
        focus: () => {
          focused.push(tab);
        }
      }
    ])
  );
  Object.defineProperty(globalThis, "document", {
    configurable: true,
    value: {
      getElementById: (id: string) => targets.get(id) ?? null,
      addEventListener: () => {},
      removeEventListener: () => {},
      visibilityState: "visible"
    }
  });
  try {
    const tab = settingsTabFromAnchor("memory");
    expect(tab).toBe("memory");
    const element = (next: SettingsTab) => (
      <M1SettingsPage {...props({ compact: true, tab: next })} />
    );
    let root!: ReactTestRenderer;
    act(() => {
      root = create(element("appearance"));
    });
    act(() => {
      root.update(element(tab));
    });
    expect(
      root.root.find((node) => node.type === "h2" && node.props.id === "m1-settings-memory").props
        .children
    ).toBe("Memory");
    expect(focused).toEqual(["memory"]);
    root.unmount();
  } finally {
    if (hadDocument) {
      Object.defineProperty(globalThis, "document", { configurable: true, value: original });
    } else {
      delete globalWithDocument.document;
    }
  }
});

test("the Connectors row is absent where the connector runtime is absent", () => {
  const root = renderSettings({ tab: "data" });

  expect(root.root.findAllByProps({ "data-testid": "m1-settings-connectors" })).toHaveLength(0);
  // The old settings section is gone, not duplicated.
  expect(root.root.findAllByProps({ "data-testid": "m1-settings-connections" })).toHaveLength(0);

  root.unmount();
});

test("names the surface without claiming a platform", () => {
  // The native build ships to macOS, Windows, Linux, iOS and Android, and the
  // web build is not macOS either. One neutral line serves every shell.
  const root = renderSettings();
  expect(
    root.root.findByProps({ children: "Preferences for this account and device." })
  ).toBeDefined();
  expect(textContent(root.root)).not.toContain("macOS");
  root.unmount();
});

test("says the instruction lives on this device only and when it is cleared", () => {
  // The value is device-scoped, not account-scoped, and sign-out clears it.
  // "Saved ... for every account" claimed the opposite of the next clause.
  const root = renderSettings({ tab: "instructions" });

  expect(
    root.root.findByProps({
      children: "Stays on this device. We don't keep a copy. Cleared when you sign out."
    })
  ).toBeDefined();

  root.unmount();
});

test("each tab renders its own section, in the documented order", () => {
  for (const tab of SETTINGS_TABS) {
    const root = renderSettings({
      tab,
      deviceGrants: tab === "permissions" ? grantsPort() : undefined
    });
    expect(sectionHeadings(root)).toEqual([SETTINGS_TAB_LABELS[tab]]);
    root.unmount();
  }

  // Appearance keeps its heading without a theme provider, because text size
  // is still a real control there. Only the theme row is absent.
  const withoutTheme = renderSettings({ theme: null });
  expect(sectionHeadings(withoutTheme)).toEqual(["Appearance"]);
  withoutTheme.unmount();
});

test("applies theme changes without leaving the page", () => {
  const changes: M1SettingsTheme[] = [];
  const root = renderSettings({
    theme: "system",
    onThemeChange: (theme) => changes.push(theme)
  });

  const group = root.root
    .findAllByProps({ role: "radiogroup" })
    .find((node) => node.props["aria-labelledby"] === "m1-settings-theme");
  expect(group).toBeDefined();
  const radios = group?.findAllByProps({ role: "radio" }) ?? [];
  expect(group?.props["aria-labelledby"]).toBe("m1-settings-theme");
  expect(group?.props["aria-describedby"]).toBeUndefined();
  expect(radios).toHaveLength(3);
  expect(radios[0]?.props["aria-checked"]).toBe(true);
  expect(radios[1]?.props["aria-checked"]).toBe(false);
  expect(root.root.findAllByProps({ children: "System follows your device." })).toHaveLength(0);

  act(() => button(root, "Light")?.props.onClick());
  expect(changes).toEqual(["light"]);

  let prevented = 0;
  act(() =>
    button(root, "Light")?.props.onKeyDown({
      key: "ArrowRight",
      preventDefault: () => {
        prevented += 1;
      }
    })
  );
  expect(changes).toEqual(["light", "dark"]);
  expect(prevented).toBe(1);

  root.unmount();
});

test("the selected segment carries the signal fill while unselected segments do not", () => {
  const root = renderSettings();

  for (const labelId of ["m1-settings-theme", "m1-settings-text-size", "m1-settings-tool-detail"]) {
    const group = root.root
      .findAllByProps({ role: "radiogroup" })
      .find((node) => node.props["aria-labelledby"] === labelId);
    expect(group).toBeDefined();
    const radios = group?.findAllByProps({ role: "radio" }) ?? [];
    const selected = radios.filter((radio) => radio.props["aria-checked"] === true);
    expect(selected).toHaveLength(1);

    const selectedClass: string = selected[0]?.props.className ?? "";
    expect(selectedClass).toContain("bg-m1-signal");
    expect(selectedClass).toContain("text-m1-on-signal");

    for (const radio of radios.filter((node) => node.props["aria-checked"] !== true)) {
      const className: string = radio.props.className ?? "";
      expect(className).not.toContain("bg-m1-signal");
      expect(className).not.toContain("text-m1-on-signal");
    }
  }

  root.unmount();
});

test("text size is stored per device and scales the document root", () => {
  const storage = memoryPreferenceStorage();
  const target = memoryPreferenceRoot();
  const root = renderSettings({ preferenceStorage: storage, preferenceRoot: target });

  const group = preferenceGroup(root);
  expect(group.props["role"]).toBe("radiogroup");
  expect(group.props["aria-labelledby"]).toBe("m1-settings-text-size");
  // The per-device note is part of the group's accessible description.
  expect(group.props["aria-describedby"]).toBe("m1-settings-text-size-note");

  const radios = group.findAllByProps({ role: "radio" });
  expect(radios.map((radio) => textContent(radio).trim())).toEqual(["Standard", "Large", "Larger"]);
  expect(radios.map((radio) => radio.props["aria-checked"])).toEqual([true, false, false]);

  // At rest the line describes the scope. A blocked store must not be reported
  // as saved before the first write.
  expect(
    textContent(root.root.findByProps({ "data-testid": "m1-settings-text-size-status" }))
  ).toBe("");

  act(() => button(root, "Larger")?.props.onClick());

  // The visible result: every rem type step now resolves against a 112.5% root.
  expect(target.style.fontSize).toBe("112.5%");
  expect(JSON.parse(storage.values.get(M1_PREFERENCES_STORAGE_KEY) ?? "")).toEqual({
    schema: 1,
    textSize: "larger",
    readAloudVoice: null,
    showToolDetail: false
  });
  expect([...storage.values.keys()]).toEqual([M1_PREFERENCES_STORAGE_KEY]);
  expect(button(root, "Larger")?.props["aria-checked"]).toBe(true);
  expect(
    textContent(root.root.findByProps({ "data-testid": "m1-settings-text-size-status" }))
  ).toBe("Saved.");

  root.unmount();
});

function switchGroup(root: ReactTestRenderer, testId: string): ReactTestInstance {
  return root.root.findByProps({ "data-testid": testId });
}

function switchRadio(group: ReactTestInstance, label: string): ReactTestInstance | undefined {
  return group
    .findAllByProps({ role: "radio" })
    .find((radio) => textContent(radio).trim() === label);
}

test("the verbosity switch starts off and persists per device", () => {
  const storage = memoryPreferenceStorage();
  const root = renderSettings({ preferenceStorage: storage });

  const toolDetail = switchGroup(root, "m1-settings-tool-detail-group");
  expect(
    toolDetail.findAllByProps({ role: "radio" }).map((radio) => textContent(radio).trim())
  ).toEqual(["Off", "On"]);
  expect(switchRadio(toolDetail, "Off")?.props["aria-checked"]).toBe(true);

  act(() => switchRadio(toolDetail, "On")?.props.onClick());

  // The record holds every preference, so turning this one on must leave the
  // text size and the voice exactly where they were.
  expect(JSON.parse(storage.values.get(M1_PREFERENCES_STORAGE_KEY) ?? "")).toEqual({
    schema: 1,
    textSize: "standard",
    readAloudVoice: null,
    showToolDetail: true
  });
  expect(switchRadio(toolDetail, "On")?.props["aria-checked"]).toBe(true);
  root.unmount();

  // Reopening the page reads the stored switch, not the shipped default.
  const reopened = renderSettings({ preferenceStorage: storage });
  expect(
    switchRadio(switchGroup(reopened, "m1-settings-tool-detail-group"), "On")?.props["aria-checked"]
  ).toBe(true);
  reopened.unmount();
});

test("a record stored before the switch reads it as off", () => {
  const storage = memoryPreferenceStorage({
    [M1_PREFERENCES_STORAGE_KEY]: JSON.stringify({ schema: 1, textSize: "large" })
  });
  const root = renderSettings({ preferenceStorage: storage });

  const group = switchGroup(root, "m1-settings-tool-detail-group");
  expect(switchRadio(group, "Off")?.props["aria-checked"]).toBe(true);
  expect(switchRadio(group, "On")?.props["aria-checked"]).toBe(false);
  root.unmount();
});

test("text size starts on the stored step and moves by keyboard", () => {
  const storage = memoryPreferenceStorage({
    [M1_PREFERENCES_STORAGE_KEY]: JSON.stringify({ schema: 1, textSize: "large" })
  });
  const target = memoryPreferenceRoot();
  const root = renderSettings({ preferenceStorage: storage, preferenceRoot: target });

  // Reading a stored step applies it, so the sheet opens at the saved size.
  expect(target.style.fontSize).toBe("106.25%");
  expect(button(root, "Large")?.props["aria-checked"]).toBe(true);

  let prevented = 0;
  act(() =>
    button(root, "Large")?.props.onKeyDown({
      key: "ArrowRight",
      preventDefault: () => {
        prevented += 1;
      }
    })
  );

  expect(prevented).toBe(1);
  expect(target.style.fontSize).toBe("112.5%");
  expect(button(root, "Larger")?.props["aria-checked"]).toBe(true);
  expect(JSON.parse(storage.values.get(M1_PREFERENCES_STORAGE_KEY) ?? "")).toEqual({
    schema: 1,
    textSize: "larger",
    readAloudVoice: null,
    showToolDetail: false
  });

  root.unmount();
});

test("changing the text size keeps the voice the reader chose", () => {
  const storage = memoryPreferenceStorage({
    [M1_PREFERENCES_STORAGE_KEY]: JSON.stringify({
      schema: 1,
      textSize: "standard",
      readAloudVoice: "Daniel"
    })
  });
  const root = renderSettings({ preferenceStorage: storage });

  act(() => button(root, "Larger")?.props.onClick());

  // One record holds both preferences, so a size change must carry the voice
  // rather than write a record that only knows about size.
  expect(JSON.parse(storage.values.get(M1_PREFERENCES_STORAGE_KEY) ?? "")).toEqual({
    schema: 1,
    textSize: "larger",
    readAloudVoice: "Daniel",
    showToolDetail: false
  });

  root.unmount();
});

test("a refused save still applies the size and says it will not survive a restart", () => {
  const blocked: M1PreferenceStorage = {
    getItem: () => null,
    setItem: () => {
      throw new Error("quota");
    }
  };
  const target = memoryPreferenceRoot();
  const root = renderSettings({ preferenceStorage: blocked, preferenceRoot: target });

  act(() => button(root, "Large")?.props.onClick());

  expect(target.style.fontSize).toBe("106.25%");
  expect(
    textContent(root.root.findByProps({ "data-testid": "m1-settings-text-size-status" }))
  ).toBe("Couldn't save on this device, so this size lasts until you close the app.");

  root.unmount();
});

test("describes what is stored in the mode the history actually uses", () => {
  const synced = renderSettings({
    tab: "data",
    historyMode: "synced",
    storageLabel: "Saved to your account"
  });
  expect(
    synced.root.findByProps({ children: "What this account keeps on our servers." })
  ).toBeDefined();
  // The state itself has one name and the row below carries it: the section
  // description says where the data is, so "Saved to your account" appears exactly once.
  expect(textContent(synced.root).match(/Saved to your account/g) ?? []).toHaveLength(1);
  synced.unmount();

  // Local mode says "Saved on this device" a few lines below, so the section
  // must not claim the history belongs to the account.
  const local = renderSettings({ tab: "data", historyMode: "local" });
  expect(
    local.root.findByProps({ children: "What this device holds for this account." })
  ).toBeDefined();
  local.unmount();
});

test("renders the trust report in place", () => {
  const root = renderSettings({
    tab: "trust",
    trustDetails: <div data-testid="trust-report">Full report</div>
  });

  expect(root.root.findByProps({ "data-testid": "trust-report" })).toBeDefined();
  expect(root.root.findAllByProps({ children: "Details" })).toHaveLength(0);
  expect(root.root.findAllByProps({ children: "Devices" })).toHaveLength(0);

  root.unmount();
});

test("the permissions tab lists the tools allowed on this device and revokes one", async () => {
  const calls: string[] = [];
  const deviceGrants = {
    grants: async () => ["payment_upi", "message_compose"],
    grantRemove: async (tool: string) => {
      calls.push(`remove:${tool}`);
    },
    grantsClear: async () => {
      calls.push("clear");
    }
  };
  const root = renderSettings({ tab: "permissions", deviceGrants });
  await act(async () => {});

  expect(textContent(root.root)).toContain("Turn one off and Cottage asks again before using it.");

  // Name order, not the order the commands returned.
  const names = root.root
    .findByProps({ "data-testid": "m1-settings-allowed-tools" })
    .findAll(
      (node) =>
        node.type === "span" && ["Send a message", "Make a payment"].includes(node.props.children)
    )
    .map((node) => node.props.children);
  expect(names).toEqual(["Send a message", "Make a payment"]);

  await act(async () =>
    root.root.findByProps({ "aria-label": "Turn off Send a message" }).props.onClick()
  );
  expect(calls).toEqual(["remove:message_compose"]);
  // The row goes when the command answers.
  expect(root.root.findAllByProps({ children: "Send a message" })).toHaveLength(0);
  expect(root.root.findAllByProps({ children: "Make a payment" }).length).toBeGreaterThan(0);

  root.unmount();
});

test("each allowed-tools Advanced summary carries a row-aligned hit halo and keeps its native marker", async () => {
  // The halo stays inside its own row when the disclosure is open, where the
  // summary moves up by the first line of the revealed label.

  const root = renderSettings({
    tab: "permissions",
    deviceGrants: {
      grants: async () => ["payment_upi", "message_compose"],
      grantRemove: async () => {},
      grantsClear: async () => {}
    }
  });
  await act(async () => {});

  const summaries = root.root.findAllByType("summary");
  expect(summaries.length).toBeGreaterThan(0);
  for (const summary of summaries) {
    const className: string = summary.props.className;
    expect(className).toContain("relative");
    expect(className).toContain("after:h-11");
    expect(className).toContain("after:-bottom-1");
    expect(className).toContain("md:after:h-9");
    expect(className).toContain("md:after:bottom-0");
    expect(className).toContain("[@media(hover:none)]:after:h-11");
    expect(className).toContain("[@media(hover:none)]:after:-bottom-1");
    expect(className).toContain("[@media(hover:none)]:group-open:after:-bottom-2");
    expect(className).toContain("[@media(max-width:767px)]:group-open:after:-bottom-2");
    expect(className).not.toContain("md:group-open:after:-bottom-2");
    expect(className).toContain("after:w-full");
    expect(className).toContain("after:content-['']");
    expect(className).not.toContain("after:top-1/2");
    expect(className).not.toContain("list-none");
    expect(className).not.toContain("details-marker");
    expect(className).toContain("cursor-pointer");

    const details = summary.parent;
    expect(details?.type).toBe("details");
    expect(details?.props.className).toContain("group");

    const row = details?.parent?.parent;
    expect(row?.props.className).toContain("[@media(hover:none)]:min-h-11");
  }

  root.unmount();
});

test("revoke all asks first, then clears the list and the empty state says so", async () => {
  const calls: string[] = [];
  const root = renderSettings({
    tab: "permissions",
    deviceGrants: {
      grants: async () => ["message_compose"],
      grantRemove: async () => {},
      grantsClear: async () => {
        calls.push("clear");
      }
    }
  });
  await act(async () => {});
  expect(root.root.findAllByProps({ children: "No actions allowed yet." })).toHaveLength(0);

  // The first press only asks; clearing every allowance takes a second one.
  await act(async () => root.root.findByProps({ children: "Turn off all" }).props.onClick());
  expect(calls).toEqual([]);
  expect(
    root.root.findByProps({ children: "Turn off every action this device has allowed?" })
  ).toBeDefined();

  await act(async () => root.root.findByProps({ children: "Turn off all" }).props.onClick());

  expect(calls).toEqual(["clear"]);
  expect(root.root.findByProps({ children: "No actions allowed yet." })).toBeDefined();

  root.unmount();
});

test("revoke all can be called off without clearing anything", async () => {
  const calls: string[] = [];
  const root = renderSettings({
    tab: "permissions",
    deviceGrants: {
      grants: async () => ["message_compose"],
      grantRemove: async () => {},
      grantsClear: async () => {
        calls.push("clear");
      }
    }
  });
  await act(async () => {});
  await act(async () => root.root.findByProps({ children: "Turn off all" }).props.onClick());
  await act(async () => root.root.findByProps({ children: "Cancel" }).props.onClick());

  expect(calls).toEqual([]);
  expect(root.root.findByProps({ children: "message_compose" })).toBeDefined();
  expect(
    root.root.findAllByProps({ children: "Turn off every action this device has allowed?" })
  ).toHaveLength(0);

  root.unmount();
});

test("a failed revoke keeps the rows and says the update failed", async () => {
  const root = renderSettings({
    tab: "permissions",
    deviceGrants: {
      grants: async () => ["message_compose"],
      grantRemove: async () => {
        throw new Error("revoke refused");
      },
      grantsClear: async () => {}
    }
  });
  await act(async () => {});

  await act(async () =>
    root.root.findByProps({ "aria-label": "Turn off Send a message" }).props.onClick()
  );

  expect(root.root.findByProps({ children: "message_compose" })).toBeDefined();
  expect(root.root.findByProps({ children: "Couldn't update the allowed actions." })).toBeDefined();
  expect(root.root.findAllByProps({ children: "No actions allowed yet." })).toHaveLength(0);

  root.unmount();
});

test("revoking the last row from its own button ends the clear prompt with it", async () => {
  const root = renderSettings({
    tab: "permissions",
    deviceGrants: {
      grants: async () => ["message_compose"],
      grantRemove: async () => {},
      grantsClear: async () => {}
    }
  });
  await act(async () => {});

  await act(async () => root.root.findByProps({ children: "Turn off all" }).props.onClick());
  expect(
    root.root.findByProps({ children: "Turn off every action this device has allowed?" })
  ).toBeDefined();

  // The row goes, so the question about the rows goes with it: no prompt, no
  // button pair, and the empty state is what the panel says.
  await act(async () =>
    root.root.findByProps({ "aria-label": "Turn off Send a message" }).props.onClick()
  );

  expect(
    root.root.findAllByProps({ children: "Turn off every action this device has allowed?" })
  ).toHaveLength(0);
  expect(root.root.findAllByProps({ children: "Cancel" })).toHaveLength(0);
  expect(root.root.findAllByProps({ children: "Turn off all" })).toHaveLength(0);
  expect(root.root.findByProps({ children: "No actions allowed yet." })).toBeDefined();

  root.unmount();
});

test("a failed clear keeps the rows and says the update failed", async () => {
  const root = renderSettings({
    tab: "permissions",
    deviceGrants: {
      grants: async () => ["message_compose"],
      grantRemove: async () => {},
      grantsClear: async () => {
        throw new Error("clear refused");
      }
    }
  });
  await act(async () => {});
  await act(async () => root.root.findByProps({ children: "Turn off all" }).props.onClick());
  await act(async () => root.root.findByProps({ children: "Turn off all" }).props.onClick());

  expect(root.root.findByProps({ children: "message_compose" })).toBeDefined();
  expect(root.root.findByProps({ children: "Couldn't update the allowed actions." })).toBeDefined();
  expect(root.root.findAllByProps({ children: "No actions allowed yet." })).toHaveLength(0);

  root.unmount();
});

test("Trust leaves mechanism facts to the report rather than a separate note", () => {
  const root = renderSettings({
    tab: "trust",
    deviceGrants: grantsPort(),
    trustDetails: <div data-testid="trust-report">Full report</div>
  });

  expect(root.root.findByProps({ "data-testid": "trust-report" })).toBeDefined();
  expect(
    root.root.findAllByProps({ "data-testid": "m1-settings-trust-controls-note" })
  ).toHaveLength(0);
  expect(textContent(root.root)).not.toContain("Kagi");

  root.unmount();
});

test("renders the supplied manager on Devices", () => {
  const panel = <div data-testid="devices-panel">Manager</div>;

  const devices = renderSettings({ tab: "devices", devicesPanel: panel });
  expect(devices.root.findByProps({ "data-testid": "devices-panel" })).toBeDefined();
  devices.unmount();
});

test("offers Manage devices on Devices only when the shell can open Devices", () => {
  const closed = renderSettings({ tab: "devices" });
  expect(closed.root.findAllByProps({ "data-testid": "m1-settings-hosts-row" })).toHaveLength(0);
  closed.unmount();

  const opened: number[] = [];
  const root = renderSettings({ tab: "devices", onOpenHosts: () => opened.push(1) });
  const row = root.root.findByProps({ "data-testid": "m1-settings-hosts-row" });
  expect(textContent(row)).toContain("Manage devices");
  expect(textContent(row)).toContain("Linked devices and SSH hosts");
  act(() => row.props.onClick());
  expect(opened).toEqual([1]);
  root.unmount();
});

test("offers Link a device and SSH setup only from Devices, not from Settings", () => {
  const onOpenHosts = () => {};
  const root = renderSettings({ tab: "devices", onOpenHosts });
  expect(root.root.findAllByProps({ children: "Link a device" })).toHaveLength(0);
  const row = buttonContaining(root, "Manage devices");
  expect(row).toBeDefined();
  root.unmount();
});

test("offers Save to your account only while the composition root can open it and names when it is needed", () => {
  const withoutRoot = renderSettings({ tab: "devices" });
  expect(
    withoutRoot.root.findAllByProps({ "data-testid": "m1-sync-registration-row" })
  ).toHaveLength(0);
  withoutRoot.unmount();

  const opened: Array<HTMLElement | null> = [];
  const unregister = registerSyncRegistrationOpener((target) => opened.push(target), true);
  const root = renderSettings({ tab: "devices" });

  expect(root.root.findAllByProps({ "data-testid": "m1-sync-registration-row" })).toHaveLength(1);
  expect(textContent(root.root)).toContain("Save to your account");
  expect(textContent(root.root)).toContain("This device isn't saving to your account");

  const row = root.root.findByProps({ "data-testid": "m1-sync-registration-row" });
  expect(row.props["aria-haspopup"]).toBe("dialog");
  const target = { isConnected: true } as unknown as HTMLElement;
  act(() => row.props.onClick({ currentTarget: target }));
  expect(opened).toEqual([target]);

  act(() => unregister());
  expect(root.root.findAllByProps({ "data-testid": "m1-sync-registration-row" })).toHaveLength(0);
  root.unmount();
});

test("Save to your account row reads as healthy when this device is already registered", () => {
  const unregister = registerSyncRegistrationOpener(() => {}, false);
  const root = renderSettings({ tab: "devices" });
  expect(textContent(root.root)).toContain("Save to your account");
  expect(textContent(root.root)).toContain("This device saves threads to your account");
  expect(textContent(root.root)).not.toContain("isn't saving to your account");
  unregister();
  root.unmount();
});

test("every aria-labelledby and aria-describedby points at a rendered element", () => {
  for (const tab of SETTINGS_TABS) {
    const root = renderSettings({ tab, initialExportOpen: true }, exportRecords());

    const ids = new Set(
      root.root
        .findAll((node) => typeof node.type === "string")
        .map((node) => node.props.id)
        .filter((id): id is string => typeof id === "string")
    );

    const references: string[] = [];
    for (const node of root.root.findAll(() => true)) {
      for (const attribute of ["aria-labelledby", "aria-describedby"]) {
        const value = node.props[attribute];
        if (typeof value === "string") references.push(...value.split(/\s+/));
      }
    }

    expect(references.length).toBeGreaterThan(0);
    expect(references.filter((id) => !ids.has(id))).toEqual([]);

    root.unmount();
  }
});

test("is a page, not a dialog; the rail owns Back above and the page below", () => {
  let backs = 0;
  const desktop = renderSettings({ onBack: () => (backs += 1) });

  const page = desktop.root.findByProps({ "data-testid": "m1-settings-page" });
  // The surface is a route. A dialog role would trap focus and hide the
  // sidebar, which stay reachable while the page is open.
  expect(page.props.role).toBeUndefined();
  expect(page.props["aria-modal"]).toBeUndefined();
  expect(desktop.root.findAllByProps({ role: "dialog" })).toHaveLength(0);
  expect(desktop.root.findByType("h1").props.children).toBe("Settings");
  // Above `md` the rail carries "Back to chat", so the page header does not
  // repeat it.
  expect(desktop.root.findAllByProps({ "data-testid": "m1-settings-back" })).toHaveLength(0);
  // There is no close X to focus on open any more.
  expect(
    desktop.root.findAllByType("button").find((node) => node.props["aria-label"] === "Close")
  ).toBeUndefined();
  desktop.unmount();

  const compact = renderSettings({
    compact: true,
    onOpenSections: () => {},
    onBack: () => (backs += 1)
  });
  expect(button(compact, "Sections")).toBeDefined();
  act(() => button(compact, "Done")?.props.onClick());
  expect(backs).toBe(1);
  compact.unmount();
});

interface MemoryStorage {
  readonly values: Map<string, string>;
  getItem: (key: string) => string | null;
  setItem: (key: string, value: string) => void;
  removeItem: (key: string) => void;
}

function memoryStorage(initial: Record<string, string> = {}): MemoryStorage {
  const values = new Map<string, string>(Object.entries(initial));
  return {
    values,
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => {
      values.set(key, value);
    },
    removeItem: (key) => {
      values.delete(key);
    }
  };
}

/** Bun has no `localStorage`; the sheet reads whatever is on `globalThis`. */
function withinStorage<T>(storage: MemoryStorage, run: () => T): T {
  const target = globalThis as { localStorage?: unknown };
  const hadStorage = Object.prototype.hasOwnProperty.call(globalThis, "localStorage");
  const original = target.localStorage;

  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: storage });
  try {
    return run();
  } finally {
    if (hadStorage) {
      Object.defineProperty(globalThis, "localStorage", { configurable: true, value: original });
    } else {
      delete target.localStorage;
    }
  }
}

function instructionTextArea(root: ReactTestRenderer): ReactTestInstance {
  const textareas = root.root.findAllByType("textarea");
  expect(textareas).toHaveLength(1);
  return textareas[0] as ReactTestInstance;
}

function instructionsHint(root: ReactTestRenderer): string {
  return textContent(root.root.findByProps({ id: "m1-settings-instructions-input-hint" }));
}

function instructionsCount(root: ReactTestRenderer): string {
  return textContent(root.root.findByProps({ id: "m1-settings-instructions-count" }));
}

function instructionsButton(root: ReactTestRenderer, testId: string): ReactTestInstance {
  return root.root.find((node) => node.type === "button" && node.props["data-testid"] === testId);
}

test("labels the instruction field, describes it, and counts characters as text", () => {
  withinStorage(memoryStorage(), () => {
    const root = renderSettings({ tab: "instructions" });

    const textarea = instructionTextArea(root);
    expect(textarea.type).toBe("textarea");
    expect(textarea.props.id).toBe("m1-settings-instructions-input");
    expect(textarea.props.maxLength).toBe(M1_INSTRUCTIONS_MAX);
    expect(textarea.props.value).toBe("");
    expect(textarea.props.placeholder).toBeUndefined();

    const labels = root.root.findAllByType("label");
    expect(labels).toHaveLength(1);
    expect(labels[0]?.props.htmlFor).toBe(textarea.props.id);
    expect(textContent(labels[0] as ReactTestInstance)).toBe("Custom instructions");

    expect(String(textarea.props["aria-describedby"]).split(" ")).toEqual([
      "m1-settings-instructions-count",
      "m1-settings-instructions-input-hint"
    ]);
    expect(instructionsHint(root)).toBe("The default instructions are sent with every message.");
    expect(instructionsCount(root)).toBe("0 of 2,000 characters");

    // Only the limit message is a live region; the counter itself is text.
    const hint = root.root.findByProps({ id: "m1-settings-instructions-input-hint" });
    expect(hint.findAllByProps({ "aria-live": "polite" }).length).toBe(1);
    expect(
      root.root.findByProps({ id: "m1-settings-instructions-count" }).props["aria-live"]
    ).toBeUndefined();

    expect(instructionsButton(root, "m1-settings-instructions-save").props.disabled).toBe(true);
    expect(instructionsButton(root, "m1-settings-instructions-reset").props.disabled).toBe(true);
    expect(instructionsButton(root, "m1-settings-instructions-off").props.disabled).toBe(false);

    root.unmount();
  });
});

test("turns instructions off from the default and restores them on reset", () => {
  const storage = memoryStorage();

  withinStorage(storage, () => {
    const root = renderSettings({ tab: "instructions" });

    // Default active and the field empty: Save has nothing to store, but the
    // explicit off control does. This is the state that used to be a dead end.
    expect(instructionTextArea(root).props.value).toBe("");
    expect(instructionsButton(root, "m1-settings-instructions-save").props.disabled).toBe(true);

    act(() => instructionsButton(root, "m1-settings-instructions-off").props.onClick());

    expect(JSON.parse(storage.values.get(M1_INSTRUCTIONS_STORAGE_KEY) ?? "null")).toEqual({
      kind: "none"
    });
    expect(instructionsHint(root)).toBe("Saved. No instructions are sent.");
    expect(instructionTextArea(root).props.value).toBe("");
    expect(instructionsButton(root, "m1-settings-instructions-off").props.disabled).toBe(true);
    expect(instructionsButton(root, "m1-settings-instructions-save").props.disabled).toBe(true);

    act(() => instructionsButton(root, "m1-settings-instructions-reset").props.onClick());

    expect(storage.values.size).toBe(0);
    expect(instructionTextArea(root).props.value).toBe("");
    expect(instructionsHint(root)).toBe(
      "Saved. The default instructions are sent with every message."
    );
    expect(instructionsButton(root, "m1-settings-instructions-save").props.disabled).toBe(true);
    expect(instructionsButton(root, "m1-settings-instructions-reset").props.disabled).toBe(true);
    expect(instructionsButton(root, "m1-settings-instructions-off").props.disabled).toBe(false);

    root.unmount();
  });
});

test("saves an override and resets to the default", () => {
  const storage = memoryStorage();

  withinStorage(storage, () => {
    const root = renderSettings({ tab: "instructions" });

    act(() =>
      instructionTextArea(root).props.onChange({ target: { value: "  Answer in French.  " } })
    );
    expect(instructionsCount(root)).toBe("21 of 2,000 characters");

    act(() => instructionsButton(root, "m1-settings-instructions-save").props.onClick());

    expect(JSON.parse(storage.values.get(M1_INSTRUCTIONS_STORAGE_KEY) ?? "null")).toEqual({
      kind: "custom",
      text: "Answer in French."
    });
    expect(instructionTextArea(root).props.value).toBe("Answer in French.");
    expect(instructionsHint(root)).toBe("Saved. Your instructions replace the default.");
    expect(instructionsButton(root, "m1-settings-instructions-save").props.disabled).toBe(true);

    act(() => instructionsButton(root, "m1-settings-instructions-reset").props.onClick());

    expect(storage.values.size).toBe(0);
    expect(instructionTextArea(root).props.value).toBe("");
    expect(instructionsHint(root)).toBe(
      "Saved. The default instructions are sent with every message."
    );
    expect(instructionsButton(root, "m1-settings-instructions-reset").props.disabled).toBe(true);

    root.unmount();
  });
});

test("a cleared field saves nothing, and off is the explicit way to send none", () => {
  const storage = memoryStorage();

  withinStorage(storage, () => {
    const root = renderSettings({ tab: "instructions" });

    act(() => instructionTextArea(root).props.onChange({ target: { value: "Be terse." } }));
    act(() => instructionsButton(root, "m1-settings-instructions-save").props.onClick());
    act(() => instructionTextArea(root).props.onChange({ target: { value: "   " } }));

    // An empty draft is not a hidden "off": Save has no text to store.
    expect(instructionsButton(root, "m1-settings-instructions-save").props.disabled).toBe(true);

    act(() => instructionsButton(root, "m1-settings-instructions-off").props.onClick());

    expect(JSON.parse(storage.values.get(M1_INSTRUCTIONS_STORAGE_KEY) ?? "null")).toEqual({
      kind: "none"
    });
    expect(instructionsHint(root)).toBe("Saved. No instructions are sent.");

    root.unmount();
  });
});

test("opens on a saved override and ignores a malformed stored value", () => {
  withinStorage(
    memoryStorage({
      [M1_INSTRUCTIONS_STORAGE_KEY]: JSON.stringify({ kind: "custom", text: "Be brief." })
    }),
    () => {
      const root = renderSettings({ tab: "instructions" });
      expect(instructionTextArea(root).props.value).toBe("Be brief.");
      expect(instructionsHint(root)).toBe("Your instructions replace the default.");
      expect(instructionsButton(root, "m1-settings-instructions-save").props.disabled).toBe(true);
      expect(instructionsButton(root, "m1-settings-instructions-reset").props.disabled).toBe(false);
      root.unmount();
    }
  );

  withinStorage(memoryStorage({ [M1_INSTRUCTIONS_STORAGE_KEY]: "{" }), () => {
    const root = renderSettings({ tab: "instructions" });
    expect(instructionTextArea(root).props.value).toBe("");
    expect(instructionsHint(root)).toBe("The default instructions are sent with every message.");
    root.unmount();
  });
});

test("says a save did not reach the device instead of claiming it did", () => {
  const blocked: MemoryStorage = {
    values: new Map(),
    getItem: () => null,
    setItem: () => {
      throw new Error("blocked");
    },
    removeItem: () => {
      throw new Error("blocked");
    }
  };

  withinStorage(blocked, () => {
    const root = renderSettings({ tab: "instructions" });

    act(() => instructionTextArea(root).props.onChange({ target: { value: "Be terse." } }));
    act(() => instructionsButton(root, "m1-settings-instructions-save").props.onClick());

    expect(instructionsHint(root)).toBe(
      "Couldn't save on this device. The default instructions are sent with every message."
    );
    expect(instructionTextArea(root).props.value).toBe("Be terse.");
    expect(instructionsButton(root, "m1-settings-instructions-save").props.disabled).toBe(false);

    act(() => instructionsButton(root, "m1-settings-instructions-reset").props.onClick());

    expect(instructionsHint(root)).toBe(
      "Couldn't reset to the default on this device. The default instructions are sent with every message."
    );

    root.unmount();
  });
});

/**
 * A trust pin that is genuinely present in local storage while an export is
 * written. The account archive must not carry it: the pin is browser-profile
 * state shared across accounts and router hosts.
 */
const TRUST_PIN = "b".repeat(64);

function exportRecords(): ConversationRecord[] {
  return [
    {
      id: "chat-renewal",
      title: "Pilot renewal terms",
      model: "gpt-oss-120b",
      createdAt: "2026-11-30T09:12:00.000Z",
      messages: [
        {
          id: "message-renewal",
          conversationId: "chat-renewal",
          role: "user",
          text: "Draft a short summary of the renewal terms.",
          createdAt: "2026-11-30T09:13:00.000Z",
          deviceId: "device-1",
          status: "complete"
        }
      ]
    },
    {
      id: "chat-router",
      title: "Router attestation notes",
      model: "gpt-oss-120b",
      createdAt: "2026-11-29T16:40:00.000Z",
      messages: [
        {
          id: "message-router",
          conversationId: "chat-router",
          role: "assistant",
          text: "The router attestation is fresh.",
          createdAt: "2026-11-29T16:41:00.000Z",
          deviceId: "device-1",
          status: "complete"
        }
      ]
    }
  ];
}

function saveSpy(
  files: ExportFile[],
  result: FileSaveOutcome = { status: "requested" }
): (file: ExportFile) => Promise<FileSaveOutcome> {
  return async (file) => {
    files.push(file);
    return result;
  };
}

function exportButton(root: ReactTestRenderer, testId: string): ReactTestInstance {
  return root.root.find((node) => node.props["data-testid"] === testId);
}

/** The Data row opens the export dialog; every export control lives inside it. */
function openExport(root: ReactTestRenderer): void {
  act(() => {
    root.root.findByProps({ "data-testid": "m1-settings-export-open" }).props.onClick();
  });
}

function exportNotice(root: ReactTestRenderer): string {
  return textContent(root.root.findByProps({ "data-testid": "m1-settings-export-notice" }));
}

function warningCopy(root: ReactTestRenderer): string {
  return (
    root.root
      .findAllByType("p")
      .map((node) => textContent(node))
      .find((text) => text.includes("aren't protected")) ?? ""
  );
}

const WARNING_COPY =
  "These files aren't protected. Anyone who opens one can read it, including your email address. " +
  "Save it somewhere you trust.";

test("names what the account export holds instead of pointing at the controls above", () => {
  const root = renderSettings({ tab: "data" }, exportRecords());
  openExport(root);

  // "Everything above" read as the two export files; the account archive holds
  // the conversations themselves, which is the fact a person needs before
  // writing an unencrypted file.
  expect(
    root.root.findByProps({
      children: "Every thread, plus your email, instructions, and preferences."
    })
  ).toBeDefined();

  root.unmount();
});

test("warns that an export is unencrypted and names the email before every control", () => {
  const root = renderSettings({ tab: "data" }, exportRecords());
  openExport(root);

  expect(warningCopy(root)).toBe(WARNING_COPY);

  // Reading order is the contract: the warning block precedes every export
  // control inside the dialog, not only the last one, so it cannot drift below
  // the picker.
  const dialog = root.root.findByProps({ "data-testid": "m1-settings-export-dialog" });
  const rendered = textContent(dialog);
  const warning = rendered.indexOf("aren't protected");
  expect(warning).toBeGreaterThan(-1);

  for (const block of [
    "A text file with the time and text of every message.",
    "Export all threads",
    "Export account data"
  ]) {
    expect(rendered.indexOf(block)).toBeGreaterThan(warning);
  }

  root.unmount();
});

test("exports the selected conversation as Markdown", async () => {
  const files: ExportFile[] = [];
  const root = renderSettings({ tab: "data", save: saveSpy(files) }, exportRecords());
  openExport(root);

  await act(async () =>
    exportButton(root, "m1-settings-export-conversation-button").props.onClick()
  );

  expect(files).toHaveLength(1);
  const [file] = files;
  expect(file?.fileName).toMatch(/^cottage-pilot-renewal-terms-\d{4}-\d{2}-\d{2}\.md$/);
  expect(file?.mime).toContain("text/markdown");
  const text = exportText(file!);
  expect(text).toContain("## You · 2026-11-30T09:13:00.000Z");
  expect(text).toContain("Draft a short summary of the renewal terms.");
  expect(exportNotice(root)).toBe(
    `Downloading ${file?.fileName}. If nothing appears, check your browser's download settings.`
  );

  root.unmount();
});

test("exports the conversation chosen in the picker", async () => {
  const files: ExportFile[] = [];
  const root = renderSettings({ tab: "data", save: saveSpy(files) }, exportRecords());
  openExport(root);

  const select = exportButton(root, "m1-settings-export-conversation");
  expect(select.type).toBe("select");
  act(() => select.props.onChange({ target: { value: "chat-router" } }));
  await act(async () =>
    exportButton(root, "m1-settings-export-conversation-button").props.onClick()
  );

  const [file] = files;
  expect(file?.fileName).toMatch(/^cottage-router-attestation-notes-/);
  expect(exportText(file!)).toContain("The router attestation is fresh.");

  root.unmount();
});

test("exports every conversation as one JSON archive", async () => {
  const files: ExportFile[] = [];
  const root = renderSettings({ tab: "data", save: saveSpy(files) }, exportRecords());
  openExport(root);

  await act(async () => exportButton(root, "m1-settings-export-all").props.onClick());

  const [file] = files;
  expect(file?.fileName).toMatch(/^cottage-conversations-\d{4}-\d{2}-\d{2}\.json$/);
  const archive = JSON.parse(exportText(file!));
  expect(archive.kind).toBe("cottage.conversations.export");
  expect(archive.schemaVersion).toBe(1);
  expect(archive.conversations).toHaveLength(2);

  root.unmount();
});

test("exports the account data without the trust pin, even when one is stored", async () => {
  withinStorage(
    memoryStorage({
      [M1_INSTRUCTIONS_STORAGE_KEY]: JSON.stringify({ kind: "custom", text: "Answer in French." }),
      [M1_PREFERENCES_STORAGE_KEY]: JSON.stringify({ schema: 1, textSize: "large" }),
      [`${TRUST_PIN_KEY_PREFIX}router.example`]: JSON.stringify({
        version: 1,
        host: "router.example",
        codeDigest: TRUST_PIN,
        acceptedAt: "2026-11-30T00:00:00.000Z"
      })
    }),
    async () => {
      const files: ExportFile[] = [];
      const root = renderSettings(
        { tab: "data", save: saveSpy(files), theme: "dark" },
        exportRecords()
      );
      openExport(root);

      await act(async () => exportButton(root, "m1-settings-export-account").props.onClick());

      const [file] = files;
      expect(file?.fileName).toMatch(/^cottage-export-\d{4}-\d{2}-\d{2}\.json$/);
      const text = exportText(file!);
      const data = JSON.parse(text);

      expect(data.kind).toBe("cottage.account.export");
      expect(data.plaintext).toBe(true);
      expect(data.account.email).toBe("person@example.test");
      expect(data.account.signedIn).toBe(true);
      expect(data.account.authMode).toBe("native");
      expect(data.preferences.theme).toBe("dark");
      // The display step is browser-profile state; the archive names the
      // value rather than leaving it out as if it were account data.
      expect(data.preferences.textSize).toBe("large");
      expect(data.preferences.instructions).toEqual({
        kind: "custom",
        text: "Answer in French.",
        scope: "this browser profile"
      });
      expect(data.conversations).toHaveLength(2);

      // The pin is in local storage in this test, and still must not appear.
      expect(text).not.toContain(TRUST_PIN);
      expect(text).not.toContain("trustPin");
      expect(text).not.toContain("codeDigest");
      expect(data).not.toHaveProperty("trustPin");
      expect(Object.keys(data).sort()).toEqual([
        "account",
        "conversations",
        "exportedAt",
        "kind",
        "plaintext",
        "preferences",
        "schemaVersion"
      ]);
      expect(text).not.toContain("device-1");

      root.unmount();
    }
  );
});

test("takes signed-in state from the composition root, not from the address", async () => {
  // Native sign-in never learns the address, so an email-derived guess would
  // write signedIn: false for a signed-in person.
  const files: ExportFile[] = [];
  const root = renderSettings({ tab: "data", save: saveSpy(files), email: null }, exportRecords());
  openExport(root);

  await act(async () => exportButton(root, "m1-settings-export-account").props.onClick());

  const data = JSON.parse(exportText(files[0]!));
  expect(data.account).toMatchObject({ email: null, signedIn: true });

  root.unmount();
});

test("hides conversation export and says so when the chat cannot hand over records", async () => {
  const files: ExportFile[] = [];
  const root = renderSettings({ tab: "data", save: saveSpy(files) });
  openExport(root);

  expect(
    root.root.findAllByProps({ "data-testid": "m1-settings-export-conversation" })
  ).toHaveLength(0);
  expect(root.root.findAllByProps({ "data-testid": "m1-settings-export-all" })).toHaveLength(0);

  await act(async () => exportButton(root, "m1-settings-export-account").props.onClick());

  const data = JSON.parse(exportText(files[0]!));
  expect(data.conversations).toBeNull();
  expect(
    root.root.findByProps({
      children:
        "Your email, instructions, and preferences. We couldn't open your threads, so it has none."
    })
  ).toBeDefined();

  root.unmount();
});

test("reports a save the platform refused instead of claiming one", async () => {
  const files: ExportFile[] = [];
  const root = renderSettings({
    tab: "data",
    save: saveSpy(files, { status: "failed", reason: "The file couldn't be written." })
  });
  openExport(root);

  await act(async () => exportButton(root, "m1-settings-export-account").props.onClick());

  expect(exportNotice(root)).toBe("Couldn't save the file. Try again.");

  root.unmount();
});

test("reports a dismissed native dialog as cancelled", async () => {
  const files: ExportFile[] = [];
  const root = renderSettings({ tab: "data", save: saveSpy(files, { status: "cancelled" }) });
  openExport(root);

  await act(async () => exportButton(root, "m1-settings-export-account").props.onClick());

  expect(exportNotice(root)).toBe("Save cancelled. Nothing was written.");

  root.unmount();
});

test("a saved native file says saved, not requested", async () => {
  const files: ExportFile[] = [];
  const root = renderSettings({ tab: "data", save: saveSpy(files, { status: "saved" }) }, []);
  openExport(root);

  await act(async () => exportButton(root, "m1-settings-export-account").props.onClick());

  expect(exportNotice(root)).toBe(`Saved ${files[0]?.fileName}.`);

  root.unmount();
});

test("a completed share says shared", async () => {
  const files: ExportFile[] = [];
  const root = renderSettings({ tab: "data", save: saveSpy(files, { status: "shared" }) }, []);
  openExport(root);

  await act(async () => exportButton(root, "m1-settings-export-account").props.onClick());

  expect(exportNotice(root)).toBe(`Shared ${files[0]?.fileName}.`);

  root.unmount();
});

test("a second export click while one is in flight starts nothing", async () => {
  const files: ExportFile[] = [];
  let settle!: (outcome: FileSaveOutcome) => void;
  const pending = new Promise<FileSaveOutcome>((resolve) => {
    settle = resolve;
  });
  const root = renderSettings({
    tab: "data",
    save: async (file) => {
      files.push(file);
      return pending;
    }
  });
  openExport(root);

  const accountButton = () => exportButton(root, "m1-settings-export-account");

  await act(async () => accountButton().props.onClick());
  expect(accountButton().props["aria-busy"]).toBe(true);
  expect(accountButton().props.disabled).toBe(true);

  await act(async () => accountButton().props.onClick());
  expect(files).toHaveLength(1);

  await act(async () => settle({ status: "saved" }));
  root.unmount();
});

/**
 * The save control is the same control on every realm. Only the mechanism
 * differs, so the page renders the same buttons and names the same three
 * outcomes; a realm-specific unavailable state no longer exists.
 */
test("the same save control renders and reports on web, desktop and ios", async () => {
  const outcomes: ReadonlyArray<{
    readonly realm: string;
    readonly result: FileSaveOutcome;
    readonly notice: (fileName: string) => string;
  }> = [
    {
      realm: "web",
      result: { status: "requested" },
      notice: (fileName) =>
        `Downloading ${fileName}. If nothing appears, check your browser's download settings.`
    },
    { realm: "desktop", result: { status: "saved" }, notice: (fileName) => `Saved ${fileName}.` },
    { realm: "ios", result: { status: "shared" }, notice: (fileName) => `Shared ${fileName}.` }
  ];

  for (const { result, notice } of outcomes) {
    const files: ExportFile[] = [];
    const root = renderSettings({ tab: "data", save: saveSpy(files, result) }, exportRecords());
    openExport(root);

    expect(exportButton(root, "m1-settings-export-all")).toBeDefined();
    expect(exportButton(root, "m1-settings-export-account")).toBeDefined();
    expect(
      textContent(root.root.findByProps({ "data-testid": "m1-settings-export-dialog" }))
    ).not.toContain("isn't available on this device yet");

    await act(async () => exportButton(root, "m1-settings-export-account").props.onClick());

    expect(exportNotice(root)).toBe(notice(files[0]?.fileName ?? ""));
    root.unmount();
  }
});

test("Settings carries a real support entry with a mailto link", () => {
  const root = renderSettings();
  const support = root.root.findByProps({ "data-testid": "m1-settings-support" });
  const link = support.findByType("a");
  expect(textContent(link)).toBe("Contact support");
  expect(link.props.href).toBe("mailto:support@cottage.ai");
});

const ACCOUNT_EXPORT_FILE: ExportFile = {
  fileName: "cottage-account-data-2026-12-01.json",
  mime: "application/json;charset=utf-8",
  parts: ['{"kind":"cottage.account.export","plaintext":true}']
};

function accountPort(overrides: Partial<AccountDataPort> = {}): AccountDataPort {
  return {
    exportAccountData: async () => ({ kind: "ok", file: ACCOUNT_EXPORT_FILE }),
    deleteAccount: async () => ({ kind: "deleted" }),
    ...overrides
  };
}

function accountNotice(root: ReactTestRenderer): string {
  return textContent(root.root.findByProps({ "data-testid": "m1-settings-account-notice" }));
}

function accountNoticeText(root: ReactTestRenderer): string {
  return textContent(root.root.findByProps({ "data-testid": "m1-settings-account-notice-text" }));
}

function openDeleteDialog(root: ReactTestRenderer): void {
  act(() => {
    root.root.findByProps({ "data-testid": "m1-settings-account-delete" }).props.onClick();
  });
}

type FocusMockNode = {
  focus: () => void;
  getAttribute: (name: string) => string | null;
  hasAttribute: (name: string) => boolean;
  querySelectorAll: (selector: string) => readonly FocusMockNode[];
  contains: (node: unknown) => boolean;
  removeAttribute: (name: string) => void;
  setAttribute: (name: string, value: string) => void;
};

function accountFocusMock(focused: string[]) {
  const nodes = new Map<string, FocusMockNode>();
  const nodeFor = (id: string): FocusMockNode => {
    const existing = nodes.get(id);
    if (existing !== undefined) return existing;
    const node: FocusMockNode = {
      focus: () => focused.push(id),
      getAttribute: () => null,
      hasAttribute: () => false,
      querySelectorAll: (selector) =>
        id === "m1-settings-delete-dialog"
          ? [nodeFor("m1-settings-delete-cancel"), nodeFor("m1-settings-delete-confirm")].filter(
              (candidate) =>
                selector.includes("button") && candidate.getAttribute("disabled") === null
            )
          : [],
      contains: () => false,
      removeAttribute: () => {},
      setAttribute: () => {}
    };
    nodes.set(id, node);
    return node;
  };

  return {
    createNodeMock: (element: ReactElement): FocusMockNode | null => {
      const props = element.props as Record<string, unknown>;
      const id = props["data-testid"];
      if (typeof id !== "string") return null;
      return nodeFor(id);
    }
  };
}

test("keeps account controls out of Data until the account-data port is supplied", () => {
  const root = renderSettings({ tab: "data" });

  expect(root.root.findAllByProps({ "data-testid": "m1-settings-account-export" })).toHaveLength(0);
  expect(root.root.findAllByProps({ "data-testid": "m1-settings-account-delete" })).toHaveLength(0);
  expect(root.root.findAllByProps({ "data-testid": "m1-settings-account-notice" })).toHaveLength(0);
  expect(textContent(root.root)).not.toContain("Export your data");
  expect(textContent(root.root)).not.toContain("Delete account");

  // The existing local plaintext export stays intact.
  expect(exportButton(root, "m1-settings-export-open")).toBeDefined();
  openExport(root);
  expect(root.root.findByProps({ "data-testid": "m1-settings-export-dialog" })).toBeDefined();

  root.unmount();
});

test("account export hands the server file to the save port and reports success", async () => {
  const files: ExportFile[] = [];
  const filesSaved: ExportFile[] = [];
  const root = renderSettings({
    tab: "data",
    accountData: accountPort({
      exportAccountData: async () => {
        filesSaved.push(ACCOUNT_EXPORT_FILE);
        return { kind: "ok", file: ACCOUNT_EXPORT_FILE };
      }
    }),
    save: saveSpy(files, { status: "saved" })
  });

  await act(async () =>
    root.root.findByProps({ "data-testid": "m1-settings-account-export" }).props.onClick()
  );

  expect(filesSaved).toEqual([ACCOUNT_EXPORT_FILE]);
  expect(files).toEqual([ACCOUNT_EXPORT_FILE]);
  expect(accountNoticeText(root)).toBe("Saved cottage-account-data-2026-12-01.json.");

  root.unmount();
});

test("account export reports a server failure without claiming success and retries", async () => {
  let calls = 0;
  const files: ExportFile[] = [];
  const root = renderSettings({
    tab: "data",
    accountData: accountPort({
      exportAccountData: async () => {
        calls += 1;
        return calls === 1 ? { kind: "failed" } : { kind: "ok", file: ACCOUNT_EXPORT_FILE };
      }
    }),
    save: saveSpy(files, { status: "requested" })
  });
  const exportEntry = () => root.root.findByProps({ "data-testid": "m1-settings-account-export" });

  await act(async () => exportEntry().props.onClick());

  expect(calls).toBe(1);
  expect(files).toHaveLength(0);
  expect(accountNoticeText(root)).toBe("Couldn't export your data. Try again.");
  expect(accountNotice(root)).not.toContain("Saved");
  expect(accountNotice(root)).not.toContain("Downloading");

  // The same entry retries after a failure.
  await act(async () => exportEntry().props.onClick());

  expect(calls).toBe(2);
  expect(files).toHaveLength(1);
  expect(accountNoticeText(root)).toBe(
    `Downloading ${ACCOUNT_EXPORT_FILE.fileName}. If nothing appears, check your browser's download settings.`
  );

  root.unmount();
});

test("account export hides server details and reports a save failure without success", async () => {
  const failedRoot = renderSettings({
    tab: "data",
    accountData: accountPort({
      exportAccountData: async () => {
        throw new Error("account_export_code=secret-503");
      }
    })
  });

  await act(async () =>
    failedRoot.root.findByProps({ "data-testid": "m1-settings-account-export" }).props.onClick()
  );

  expect(accountNoticeText(failedRoot)).toBe("Couldn't export your data. Try again.");
  expect(textContent(failedRoot.root)).not.toContain("secret-503");
  expect(accountNotice(failedRoot)).not.toContain("Saved");
  failedRoot.unmount();

  const unsavedRoot = renderSettings({
    tab: "data",
    accountData: accountPort(),
    save: async () => ({ status: "failed", reason: "raw_save_error=secret-409" })
  });

  await act(async () =>
    unsavedRoot.root.findByProps({ "data-testid": "m1-settings-account-export" }).props.onClick()
  );

  expect(accountNoticeText(unsavedRoot)).toBe("Couldn't save the file. Try again.");
  expect(textContent(unsavedRoot.root)).not.toContain("secret-409");
  expect(accountNotice(unsavedRoot)).not.toContain("Saved");

  unsavedRoot.unmount();
});

test("deleting an account reports success after an explicit confirmation", async () => {
  let deleteCalls = 0;
  const root = renderSettings({
    tab: "data",
    accountData: accountPort({
      deleteAccount: async () => {
        deleteCalls += 1;
        return { kind: "deleted" };
      }
    })
  });

  openDeleteDialog(root);
  expect(root.root.findByProps({ "data-testid": "m1-settings-delete-dialog" })).toBeDefined();

  await act(async () =>
    root.root.findByProps({ "data-testid": "m1-settings-delete-confirm" }).props.onClick()
  );

  expect(deleteCalls).toBe(1);
  expect(accountNoticeText(root)).toBe("Your account has been deleted.");
  expect(textContent(root.root)).not.toContain(
    "Your paid plan is still active. Cancel it first, then delete your account"
  );

  root.unmount();
});

test("a failed account deletion says so and does not pretend the account is gone", async () => {
  const root = renderSettings({
    tab: "data",
    accountData: accountPort({ deleteAccount: async () => ({ kind: "failed" }) })
  });

  openDeleteDialog(root);
  await act(async () =>
    root.root.findByProps({ "data-testid": "m1-settings-delete-confirm" }).props.onClick()
  );

  expect(accountNoticeText(root)).toBe("Couldn't delete your account. Try again.");
  expect(accountNotice(root)).not.toContain("Your account has been deleted.");

  root.unmount();
});

test("an active paid plan blocks deletion and offers the Plan link", async () => {
  let planOpened = 0;
  const root = renderSettings({
    tab: "data",
    accountData: accountPort({ deleteAccount: async () => ({ kind: "action_required" }) }),
    onOpenPlan: () => {
      planOpened += 1;
    }
  });

  openDeleteDialog(root);
  await act(async () =>
    root.root.findByProps({ "data-testid": "m1-settings-delete-confirm" }).props.onClick()
  );

  expect(accountNoticeText(root)).toBe(
    "Your paid plan is still active. Cancel it first, then delete your account"
  );
  expect(accountNotice(root)).not.toContain("Your account has been deleted.");

  const planLink = root.root.findByProps({ "data-testid": "m1-settings-account-plan-link" });
  expect(textContent(planLink)).toBe("Plan");
  act(() => planLink.props.onClick());
  expect(planOpened).toBe(1);

  root.unmount();
});

test("delete confirmation focuses neutral Cancel, traps Tab, and returns focus on close", async () => {
  const focused: string[] = [];
  const focusNodes = accountFocusMock(focused);
  const root = renderSettings({ tab: "data", accountData: accountPort() }, null, {
    createNodeMock: focusNodes.createNodeMock
  });

  openDeleteDialog(root);

  const dialog = root.root.findByProps({ "data-testid": "m1-settings-delete-dialog" });
  expect(dialog.props.role).toBe("dialog");
  expect(dialog.props["aria-modal"]).toBe("true");
  expect(dialog.findAllByType("input")).toHaveLength(0);
  expect(focused[focused.length - 1]).toBe("m1-settings-delete-cancel");

  const cancel = root.root
    .findAllByType("button")
    .find((node) => node.props["data-testid"] === "m1-settings-delete-cancel");
  const confirm = root.root
    .findAllByType("button")
    .find((node) => node.props["data-testid"] === "m1-settings-delete-confirm");
  expect(cancel?.props.className).not.toContain("bg-m1-danger");
  expect(confirm?.props.className).toContain("bg-m1-danger");
  expect(textContent(confirm!)).toBe("Delete account");

  const overlay = root.root.findByProps({ "data-testid": "m1-settings-delete-dialog-overlay" });
  let prevented = 0;
  act(() => {
    overlay.props.onKeyDown({
      key: "Tab",
      shiftKey: true,
      preventDefault: () => {
        prevented += 1;
      },
      stopPropagation: () => {}
    });
  });
  expect(prevented).toBe(1);
  expect(focused[focused.length - 1]).toBe("m1-settings-delete-confirm");

  act(() => {
    overlay.props.onKeyDown({
      key: "Escape",
      shiftKey: false,
      preventDefault: () => {},
      stopPropagation: () => {}
    });
  });
  expect(focused[focused.length - 1]).toBe("m1-settings-account-delete");

  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 250));
  });

  openDeleteDialog(root);
  expect(focused[focused.length - 1]).toBe("m1-settings-delete-cancel");
  const reopenedCancel = root.root
    .findAllByType("button")
    .find((node) => node.props["data-testid"] === "m1-settings-delete-cancel");
  act(() => {
    reopenedCancel?.props.onClick();
  });
  expect(focused[focused.length - 1]).toBe("m1-settings-account-delete");

  root.unmount();
});

test("compact phone settings expose both account entry points in-app", async () => {
  const files: ExportFile[] = [];
  const root = renderSettings({
    compact: true,
    tab: "data",
    accountData: accountPort(),
    save: saveSpy(files, { status: "saved" })
  });

  const exportEntry = root.root
    .findAllByType("button")
    .find((node) => node.props["data-testid"] === "m1-settings-account-export");
  const deleteEntry = root.root
    .findAllByType("button")
    .find((node) => node.props["data-testid"] === "m1-settings-account-delete");
  expect(exportEntry).toBeDefined();
  expect(deleteEntry).toBeDefined();
  expect(textContent(exportEntry!)).toBe("Export your data");
  expect(textContent(deleteEntry!)).toBe("Delete account");

  // Both entries are in-app buttons, not links to a web-only surface.
  const accountAnchors = root.root
    .findAllByType("a")
    .filter((node) => node.props.href !== "mailto:support@cottage.ai");
  expect(accountAnchors).toHaveLength(0);

  await act(async () =>
    root.root.findByProps({ "data-testid": "m1-settings-account-export" }).props.onClick()
  );
  expect(files).toEqual([ACCOUNT_EXPORT_FILE]);
  expect(accountNoticeText(root)).toBe("Saved cottage-account-data-2026-12-01.json.");

  root.unmount();
});
