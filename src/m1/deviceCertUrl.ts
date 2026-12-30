/**
 * Relay URL for a device certificate. The base is normalized to end in `/`,
 * and `new URL(cert, base)` appends one segment. A double slash in the base
 * path, a query, or a fragment is a configuration error.
 */

import { DeviceCertError, isWellFormedDeviceCert } from "@/ports/deviceCert";

export function buildRelayUrl(base: string, cert: string): string {
  const trimmed = base.trim();
  if (trimmed === "" || /[\s?#]/.test(trimmed) || !isWellFormedDeviceCert(cert)) {
    throw new DeviceCertError("invalid");
  }
  let url: URL;
  try {
    url = new URL(cert, trimmed.endsWith("/") ? trimmed : `${trimmed}/`);
  } catch {
    throw new DeviceCertError("invalid");
  }
  if (url.search !== "" || url.hash !== "" || url.pathname.includes("//")) {
    throw new DeviceCertError("invalid");
  }
  if (!url.pathname.endsWith(`/${cert}`)) throw new DeviceCertError("invalid");
  return url.toString();
}
