/**
 * A device's form factor, the only label we attach to an icon. The value is
 * never shown to the user; it only picks which decorative glyph to draw.
 */
export type DeviceFormFactor =
  | "phone"
  | "tablet"
  | "laptop"
  | "desktop"
  | "server"
  | "unknown";

export type DeviceFormFactorInput = {
  readonly userAgent?: string | null;
  readonly platform?: string | null;
  readonly label?: string | null;
  readonly kind?: "local" | "host" | "ssh";
};

/** Label text trimmed, or null when it is blank or absent. */
function text(value: string | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  const trimmed = value.trim();
  return trimmed.length === 0 ? null : trimmed;
}

/** Case-insensitive match against a value that may be absent. */
function has(haystack: string | null, needle: string): boolean {
  return haystack !== null && haystack.toLowerCase().includes(needle.toLowerCase());
}

const TABLET_LABEL = /ipad|tablet|tab\b/i;
const LAPTOP_LABEL = /macbook|laptop|notebook/i;
const DESKTOP_LABEL = /imac|mac mini|mac studio|mac pro|desktop/i;

/** A label device overrides the platform and user-agent heuristics. */
function classifyLabel(label: string): DeviceFormFactor | null {
  if (DESKTOP_LABEL.test(label)) return "desktop";
  if (LAPTOP_LABEL.test(label)) return "laptop";
  if (TABLET_LABEL.test(label)) return "tablet";
  return null;
}

function classifyUserAgent(userAgent: string): DeviceFormFactor | null {
  const ua = userAgent;

  if (has(ua, "iPad") || /\bTablet\b/i.test(ua)) return "tablet";

  const android = has(ua, "Android");
  if (android) return has(ua, "Mobile") ? "phone" : "tablet";

  if (has(ua, "iPhone") || /\bMobile\b/i.test(ua)) return "phone";

  if (/(Macintosh|Mac OS X|Windows NT|CrOS|Linux)/i.test(ua)) return "laptop";

  return null;
}

/**
 * Resolve a platform name from an explicit `platform`, else from label text.
 * Returns null when no platform can be inferred.
 */
function resolvePlatform(
  platform: string | null | undefined,
  label: string | null
): "android" | "ios" | "desktop" | null {
  const explicit = text(platform)?.toLowerCase() ?? null;
  if (explicit !== null) {
    if (explicit.includes("android")) return "android";
    if (explicit.includes("ios")) return "ios";
    if (/(macos|macintosh|windows|linux|chromeos)/.test(explicit)) return "desktop";
  }

  if (label !== null) {
    if (has(label, "Android")) return "android";
    if (/(iPhone|iOS|iPad)/i.test(label)) return "ios";
    if (/(macOS|Macintosh|Windows|Linux|ChromeOS)/i.test(label)) return "desktop";
  }

  return null;
}

function classifyPlatform(
  platform: "android" | "ios" | "desktop",
  label: string | null
): DeviceFormFactor {
  if (platform === "android") {
    return /\b(Tablet|Tab)\b/i.test(label ?? "") ? "tablet" : "phone";
  }
  if (platform === "ios") {
    return /\biPad\b/i.test(label ?? "") ? "tablet" : "phone";
  }
  return "laptop";
}

/**
 * Classifies a device into a form factor from its kind, label, user agent, and
 * platform. Rules run in order; the first match wins.
 *
 * 1. `ssh` devices are always servers.
 * 2. A label device overrides everything else.
 * 3. The user agent decides when it names a form factor.
 * 4. The platform (explicit or inferred from the label) decides the rest.
 * 5. `host` devices are desktops.
 * 6. Anything left over is unknown.
 */
export function deviceFormFactorFor(input: DeviceFormFactorInput): DeviceFormFactor {
  if (input.kind === "ssh") return "server";

  const label = text(input.label);

  if (label !== null) {
    const fromLabel = classifyLabel(label);
    if (fromLabel !== null) return fromLabel;
  }

  const userAgent = text(input.userAgent);
  if (userAgent !== null) {
    const fromUserAgent = classifyUserAgent(userAgent);
    if (fromUserAgent !== null) return fromUserAgent;
  }

  const platform = resolvePlatform(input.platform, label);
  if (platform !== null) return classifyPlatform(platform, label);

  if (input.kind === "host") return "desktop";

  return "unknown";
}
