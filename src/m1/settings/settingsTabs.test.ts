import { expect, test } from "bun:test";
import {
  DEFAULT_SETTINGS_TAB,
  SETTINGS_TABS,
  SETTINGS_TAB_LABELS,
  isSettingsTab,
  settingsAnchorForTab,
  settingsTabFromAnchor,
  settingsTabsFor,
  visibleSettingsTab
} from "./settingsTabs";

test("the seven tabs are the page's sections, in order", () => {
  expect(SETTINGS_TABS).toEqual([
    "appearance",
    "instructions",
    "memory",
    "data",
    "devices",
    "permissions",
    "trust"
  ]);
  expect(SETTINGS_TABS.map((tab) => SETTINGS_TAB_LABELS[tab])).toEqual([
    "Appearance",
    "Instructions",
    "Memory",
    "Data",
    "Devices",
    "Permissions",
    "Trust"
  ]);
  expect(DEFAULT_SETTINGS_TAB).toBe("appearance");
});

test("memory deep-links through the anchor helpers", () => {
  expect(settingsTabFromAnchor("memory")).toBe("memory");
  expect(isSettingsTab("memory")).toBe(true);
  expect(settingsAnchorForTab("memory")).toBe("memory");
});

test("an anchor names its tab, and anything else lands on the default", () => {
  for (const tab of SETTINGS_TABS) {
    expect(settingsTabFromAnchor(tab)).toBe(tab);
  }
  expect(settingsTabFromAnchor(null)).toBe(DEFAULT_SETTINGS_TAB);
  expect(settingsTabFromAnchor(undefined)).toBe(DEFAULT_SETTINGS_TAB);
  expect(settingsTabFromAnchor("")).toBe(DEFAULT_SETTINGS_TAB);
  expect(settingsTabFromAnchor("missing")).toBe(DEFAULT_SETTINGS_TAB);
  // An anchor is not a prefix match: `#datax` is not `#data`.
  expect(settingsTabFromAnchor("datax")).toBe(DEFAULT_SETTINGS_TAB);
});

test("the default tab keeps the route unadorned", () => {
  expect(settingsAnchorForTab("appearance")).toBeNull();
  expect(settingsAnchorForTab("data")).toBe("data");
  expect(isSettingsTab("account")).toBe(false);
  expect(isSettingsTab("trust")).toBe(true);
  expect(isSettingsTab("permissions")).toBe(true);
  expect(isSettingsTab("Account")).toBe(false);
  expect(isSettingsTab(null)).toBe(false);
});

test("Permissions is shown only where the build has permission surfaces", () => {
  expect(settingsTabsFor(true)).toEqual(SETTINGS_TABS);
  expect(settingsTabsFor(false)).not.toContain("permissions");
  expect(settingsTabsFor(false)).toEqual([
    "appearance",
    "instructions",
    "memory",
    "data",
    "devices",
    "trust"
  ]);
  expect(visibleSettingsTab("permissions", true)).toBe("permissions");
  expect(visibleSettingsTab("permissions", false)).toBe(DEFAULT_SETTINGS_TAB);
  expect(visibleSettingsTab("trust", false)).toBe("trust");
});
