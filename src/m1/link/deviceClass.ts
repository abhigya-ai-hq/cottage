/**
 * Device-class gate for the link joiner.
 *
 * The camera scanner is offered only when the device reports a coarse pointer
 * AND a mobile user agent (or the iPadOS desktop-mode signal). The two checks
 * must both pass; either one alone is not enough. This is a UX gate, not a
 * security boundary: a browser that reports both signals can render it.
 */

export interface DeviceClassInput {
  /** `matchMedia("(pointer: coarse)").matches`, when available. */
  readonly coarsePointer?: boolean;
  /** `navigator.userAgent`. */
  readonly userAgent?: string;
  /** `navigator.platform`; iPadOS reports `MacIntel` in desktop mode. */
  readonly platform?: string;
  /** `navigator.maxTouchPoints`; iPadOS desktop mode reports more than one. */
  readonly maxTouchPoints?: number;
}

const MOBILE_USER_AGENT =
  /\b(Android|iPhone|iPad|iPod|Windows Phone|IEMobile|Opera Mini|Mobile)\b/i;

function readCoarsePointer(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false;
  try {
    return window.matchMedia("(pointer: coarse)").matches;
  } catch {
    return false;
  }
}

function readUserAgent(): string {
  return typeof navigator === "undefined" ? "" : navigator.userAgent;
}

function readPlatform(): string {
  return typeof navigator === "undefined" ? "" : (navigator.platform ?? "");
}

function readMaxTouchPoints(): number {
  return typeof navigator === "undefined" ? 0 : (navigator.maxTouchPoints ?? 0);
}

/**
 * True only for a phone or tablet: coarse pointer and a mobile user agent.
 *
 * iPadOS 13+ can request the desktop site and reports a Macintosh user agent.
 * `MacIntel` plus multi-touch is the documented iPadOS signal, so it counts as
 * mobile. A MacBook reports zero touch points and still never scans.
 */
export function isScanCapableDevice(input: DeviceClassInput = {}): boolean {
  const coarsePointer = input.coarsePointer ?? readCoarsePointer();
  if (!coarsePointer) return false;
  const userAgent = input.userAgent ?? readUserAgent();
  const platform = input.platform ?? readPlatform();
  const maxTouchPoints = input.maxTouchPoints ?? readMaxTouchPoints();
  const ipadDesktopMode = platform === "MacIntel" && maxTouchPoints > 1;
  return MOBILE_USER_AGENT.test(userAgent) || ipadDesktopMode;
}

/** Snapshot used by the UI; the result never changes during one render pass. */
export function currentDeviceIsScanCapable(): boolean {
  return isScanCapableDevice();
}
