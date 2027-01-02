/**
 * The settings page is six tabs, not one long form. The order is the order a
 * person looks for them: what the app looks like, what it is told, what it
 * remembers, what it holds, what it may do and use, and what it trusts. Plan
 * and usage live on their own page. Devices live on their own front-page
 * destination, not in Settings.
 *
 * Permissions is hidden where the build exposes none of its surfaces (`what it
 * may do and use`), and an anchor that names it lands on Appearance.
 *
 * A tab is also the page's deep link (`/settings#data`). The default tab has
 * no anchor, so the plain route stays short and a cold load lands on Appearance.
 */

export const SETTINGS_TABS = [
  "appearance",
  "instructions",
  "memory",
  "data",
  "permissions",
  "trust"
] as const;

export type SettingsTab = (typeof SETTINGS_TABS)[number];

export const DEFAULT_SETTINGS_TAB: SettingsTab = "appearance";

export const SETTINGS_TAB_LABELS: Readonly<Record<SettingsTab, string>> = {
  appearance: "Appearance",
  instructions: "Instructions",
  memory: "Memory",
  data: "Data",
  permissions: "Permissions",
  trust: "Trust"
};

export function isSettingsTab(value: string | null | undefined): value is SettingsTab {
  return value != null && (SETTINGS_TABS as readonly string[]).includes(value);
}

/** The tab an address names, or the default for an unknown or empty anchor. */
export function settingsTabFromAnchor(anchor: string | null | undefined): SettingsTab {
  return isSettingsTab(anchor) ? anchor : DEFAULT_SETTINGS_TAB;
}

/** The anchor a tab writes. The default tab keeps the route unadorned. */
export function settingsAnchorForTab(tab: SettingsTab): string | null {
  return tab === DEFAULT_SETTINGS_TAB ? null : tab;
}

/** The tabs this build shows, in order: Permissions only where it has surfaces. */
export function settingsTabsFor(permissionsAvailable: boolean): readonly SettingsTab[] {
  return permissionsAvailable
    ? SETTINGS_TABS
    : SETTINGS_TABS.filter((tab) => tab !== "permissions");
}

/** The tab the page shows for a route tab when Permissions is unavailable. */
export function visibleSettingsTab(tab: SettingsTab, permissionsAvailable: boolean): SettingsTab {
  return tab === "permissions" && !permissionsAvailable ? DEFAULT_SETTINGS_TAB : tab;
}
