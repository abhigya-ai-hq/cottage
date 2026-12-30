/**
 * Test fixtures for the device-certificate lifecycle. Not imported by app code:
 * these build cert-shaped values whose claims are all `parseDeviceCertClaims`
 * reads, so tests exercise the real parser without a signing service.
 */

import { base64UrlEncode } from "@/m1/relayAuth";

/** A cert-shaped value for the given device and expiry; only claims are parsed. */
export function fakeDeviceCert(ownerId: string, deviceId: string, notAfter: number): string {
  const u32 = (value: number): Uint8Array => {
    const bytes = new Uint8Array(4);
    new DataView(bytes.buffer).setUint32(0, value, false);
    return bytes;
  };
  const field = (value: string): Uint8Array => {
    const bytes = new TextEncoder().encode(value);
    const out = new Uint8Array(4 + bytes.length);
    out.set(u32(bytes.length));
    out.set(bytes, 4);
    return out;
  };
  const parts = [
    Uint8Array.of(1),
    field("cottage-auth"),
    field(ownerId),
    field(deviceId),
    new Uint8Array(32),
    u32(notAfter - 86_400),
    u32(notAfter)
  ];
  const payload = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    payload.set(part, offset);
    offset += part.length;
  }
  return `dc1.${base64UrlEncode(payload)}.${base64UrlEncode(new Uint8Array(64))}`;
}
