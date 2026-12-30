/**
 * The reading order of the closed catalog.
 *
 * The native side publishes categories, not sections: a category keeps its
 * catalog order, and the five categories always read in this order so the page
 * does not reshuffle when an entry is added. Provider names are text; the mark
 * beside them comes from `connectorMarks.ts`.
 */

import type { ConnectorCatalogEntry, ConnectorCategory } from "./useConnectors";

export const CATEGORY_ORDER: readonly ConnectorCategory[] = [
  "productivity",
  "communication",
  "teams",
  "business",
  "developer"
];

export const CATEGORY_HEADINGS: Readonly<Record<ConnectorCategory, string>> = {
  productivity: "Productivity",
  communication: "Communication",
  teams: "Teams",
  business: "Business",
  developer: "Developer"
};

/** One category as the page renders it. Never empty. */
export interface ConnectorGroup {
  readonly category: ConnectorCategory;
  readonly heading: string;
  readonly entries: readonly ConnectorCatalogEntry[];
}

/** Groups entries by category in the fixed order, dropping empty categories. */
export function connectorGroups(
  entries: readonly ConnectorCatalogEntry[]
): readonly ConnectorGroup[] {
  return CATEGORY_ORDER.map((category) => ({
    category,
    heading: CATEGORY_HEADINGS[category],
    entries: entries.filter((entry) => entry.category === category)
  })).filter((group) => group.entries.length > 0);
}

/** The display name for a provider id. An unknown id is shown as itself. */
export function providerName(provider: string, catalog: readonly ConnectorCatalogEntry[]): string {
  return catalog.find((entry) => entry.id === provider)?.name ?? provider;
}

/**
 * An entry that needs a user-supplied address cannot be started from this
 * build, so its tile says so instead of offering a Connect that cannot finish.
 */
export function needsAddress(entry: ConnectorCatalogEntry): boolean {
  return entry.kind === "address";
}
