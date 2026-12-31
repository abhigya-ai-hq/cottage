/**
 * Strict UTF-8 JSON parsing shared by release certificate, policy, and bundle
 * verification. Duplicate keys, unknown syntax, and trailing data fail closed.
 */
import { parseStrictJson } from "../coreProxy/strictJson";

export { parseStrictJson };

export class StrictJsonError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "StrictJsonError";
  }
}

/** Decode exact UTF-8 bytes and parse strict JSON. */
export function parseStrictJsonBytes(bytes: Uint8Array): unknown {
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new StrictJsonError("input is not valid UTF-8");
  }
  if (!new TextEncoder().encode(text).every((value, index) => value === bytes[index])) {
    throw new StrictJsonError("input is not canonical UTF-8");
  }
  try {
    return parseStrictJson(text);
  } catch (error) {
    throw new StrictJsonError(error instanceof Error ? error.message : String(error));
  }
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function hasExactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  const own = Object.keys(value);
  if (own.length !== keys.length) return false;
  for (const key of keys) if (!Object.prototype.hasOwnProperty.call(value, key)) return false;
  return true;
}
