/**
 * Provider marks for the connector catalog.
 *
 * Simple Icons and a small set of local vector marks cover every visible
 * catalog id (local shapes and sources are in `connectorLocalMarks.ts`). The
 * catalog is closed, so the maps are explicit: an id either names one mark or
 * falls back to a monogram, and no id is resolved at runtime from a name or a
 * URL. The marks identify the service; they remain their owners' trademarks
 * (`THIRD_PARTY_NOTICES.md`).
 */

import {
  siAirtable,
  siAtlassian,
  siClickup,
  siCloudflare,
  siDropbox,
  siEvernote,
  siGithub,
  siGitlab,
  siGmail,
  siGooglecalendar,
  siGooglecloud,
  siGoogledocs,
  siGoogledrive,
  siGooglemeet,
  siGooglesheets,
  siHomeassistant,
  siIntercom,
  siLinear,
  siLoom,
  siMiro,
  siNotion,
  siPaypal,
  siSentry,
  siSquare,
  siStripe,
  siSupabase,
  siTodoist,
  siVercel,
  siWix,
  siWordpress,
  siZapier,
  siZoom,
  type SimpleIcon
} from "simple-icons";
import { LOCAL_MARKS, type LocalConnectorMark } from "./connectorLocalMarks";

export type { LocalConnectorMark };

/**
 * The 41 catalog ids the native side publishes (39 visible; Vana and Home
 * Assistant are hidden address entries). These 32 use a Simple Icons path;
 * local marks cover the remaining visible brands. Hidden `vana` has no mark and
 * renders a monogram. Adding an id here without a mark is allowed: the tile
 * still names the provider.
 */
const MARKS: Readonly<Record<string, SimpleIcon>> = {
  airtable: siAirtable,
  atlassian: siAtlassian,
  clickup: siClickup,
  cloudflare: siCloudflare,
  dropbox: siDropbox,
  evernote: siEvernote,
  github: siGithub,
  gitlab: siGitlab,
  gmail: siGmail,
  google_calendar: siGooglecalendar,
  google_cloud: siGooglecloud,
  google_docs: siGoogledocs,
  google_drive: siGoogledrive,
  google_meet: siGooglemeet,
  google_sheets: siGooglesheets,
  home_assistant: siHomeassistant,
  intercom: siIntercom,
  linear: siLinear,
  loom: siLoom,
  miro: siMiro,
  notion: siNotion,
  paypal: siPaypal,
  sentry: siSentry,
  square: siSquare,
  stripe: siStripe,
  supabase: siSupabase,
  todoist: siTodoist,
  vercel: siVercel,
  wix: siWix,
  wordpress: siWordpress,
  zapier: siZapier,
  zoom: siZoom
};

/** The brand mark for a catalog id, or null when the brand publishes none. */
export function connectorMark(id: string): SimpleIcon | null {
  return MARKS[id] ?? null;
}

/** The local brand mark for a catalog id, or null when there is none. */
export function connectorLocalMark(id: string): LocalConnectorMark | null {
  return LOCAL_MARKS[id] ?? null;
}

/** Relative luminance of a six-digit hex value, 0 (black) to 1 (white). */
function luminance(hex: string): number {
  const channels = [0, 2, 4].map((offset) => {
    const channel = parseInt(hex.slice(offset, offset + 2), 16) / 255;
    return channel <= 0.03928 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
  });
  const [r = 0, g = 0, b = 0] = channels;
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

/**
 * The brand colour for a catalog id, or null when the mark should inherit the
 * surrounding ink. A near-black mark (Notion, GitHub, Vercel) returns null: it
 * is drawn in ink so it stays visible in dark, where the brand's black would
 * vanish. The threshold sits below Linear's indigo and above Slack's aubergine.
 */
export function connectorBrand(id: string): string | null {
  const hex = MARKS[id]?.hex ?? LOCAL_MARKS[id]?.hex;
  if (hex === undefined || luminance(hex) < 0.16) return null;
  return `#${hex}`;
}

/** The letter a mark-less provider is drawn with. */
export function connectorMonogram(name: string): string {
  const first = Array.from(name.trim())[0];
  return first === undefined ? "?" : first.toUpperCase();
}
