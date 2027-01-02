/**
 * Provider logos for the connector catalog.
 *
 * Each visible catalog id maps to one local image under `public/connectors/`.
 * The catalog is closed, so the map is explicit: an id either names one logo
 * asset or falls back to a monogram, and no id or URL is resolved at runtime
 * from a provider name. The logos identify the services; they remain their
 * owners' trademarks (`THIRD_PARTY_NOTICES.md`).
 */

export interface ConnectorMarkAsset {
  /** Path under `public/`, served from the app root. */
  readonly src: string;
  /** A monochrome dark mark that needs to turn light on a dark surface. */
  readonly invertInDark?: boolean;
  /** A wordmark whose width should lead, keeping its own aspect ratio. */
  readonly wide?: boolean;
}

/**
 * The 39 visible catalog ids the native side publishes (Vana and Home
 * Assistant are hidden address entries). Every visible brand has a local logo
 * asset. Hidden `vana` has no mark and renders a monogram. Adding an id here
 * without a mark is allowed: the tile still names the provider.
 */
const MARK_ASSETS: Readonly<Record<string, ConnectorMarkAsset>> = {
  airtable: { src: "/connectors/airtable.svg" },
  atlassian: { src: "/connectors/atlassian.svg" },
  azure: { src: "/connectors/azure.svg" },
  clickup: { src: "/connectors/clickup.svg" },
  cloudflare: { src: "/connectors/cloudflare.svg" },
  dropbox: { src: "/connectors/dropbox.svg" },
  evernote: { src: "/connectors/evernote.svg" },
  github: { src: "/connectors/github.svg", invertInDark: true },
  gitlab: { src: "/connectors/gitlab.svg" },
  gmail: { src: "/connectors/gmail.svg" },
  google_calendar: { src: "/connectors/google_calendar.svg" },
  google_cloud: { src: "/connectors/google_cloud.svg" },
  google_docs: { src: "/connectors/google_docs.svg" },
  google_drive: { src: "/connectors/google_drive.svg" },
  google_meet: { src: "/connectors/google_meet.svg" },
  google_sheets: { src: "/connectors/google_sheets.svg" },
  intercom: { src: "/connectors/intercom.svg", invertInDark: true },
  linear: { src: "/connectors/linear.svg" },
  loom: { src: "/connectors/loom.svg" },
  microsoft_teams: { src: "/connectors/microsoft_teams.svg" },
  miro: { src: "/connectors/miro.svg" },
  monday: { src: "/connectors/monday.svg" },
  notion: { src: "/connectors/notion.svg" },
  onedrive: { src: "/connectors/onedrive.svg" },
  outlook: { src: "/connectors/outlook.svg" },
  paypal: { src: "/connectors/paypal.svg" },
  privacy: { src: "/connectors/privacy.png" },
  sentry: { src: "/connectors/sentry.svg", invertInDark: true },
  slack: { src: "/connectors/slack.svg" },
  square: { src: "/connectors/square.svg", invertInDark: true },
  stripe: { src: "/connectors/stripe.svg" },
  supabase: { src: "/connectors/supabase.svg" },
  todoist: { src: "/connectors/todoist.svg" },
  vercel: { src: "/connectors/vercel.svg", invertInDark: true },
  wix: { src: "/connectors/wix.svg", invertInDark: true, wide: true },
  wordpress: { src: "/connectors/wordpress.svg" },
  ynab: { src: "/connectors/ynab.svg" },
  zapier: { src: "/connectors/zapier.png" },
  zoom: { src: "/connectors/zoom.svg" }
};

/** The local logo asset for a catalog id, or null when the brand has none. */
export function connectorMarkAsset(id: string): ConnectorMarkAsset | null {
  return MARK_ASSETS[id] ?? null;
}

/** The letter a mark-less provider is drawn with. */
export function connectorMonogram(name: string): string {
  const first = Array.from(name.trim())[0];
  return first === undefined ? "?" : first.toUpperCase();
}
