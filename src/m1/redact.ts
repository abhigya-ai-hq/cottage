/**
 * Turns an unknown error value into text that is safe to put in the DOM or a
 * console line. It is deliberately blunt: anything that looks like a
 * credential or a long opaque blob is replaced, and the result is bounded, so
 * a request or response body cannot be pasted into an error by accident.
 *
 * Pure: no network, no storage, no globals beyond string methods.
 */

const REDACTED = "[redacted]";

/** Longest text handed to the DOM; longer messages are truncated, not dumped. */
const MAX_LENGTH = 400;

/** `Bearer <anything>` — quoted or unquoted, including the proxy token. */
const BEARER = /\bBearer\s+(?:"[^"]*"|'[^']*'|[^\s,;"']+)/gi;

/** `Authorization: Basic <anything>` is credential-shaped too. */
const BASIC = /\bAuthorization\s*:\s*Basic\s+(?:"[^"]*"|'[^']*'|[^\s,;"']+)/gi;

/** Common secret assignments, quoted or unquoted, including JSON keys. */
const SECRET_ASSIGNMENT =
  /((?:["']?(?:TINFOIL_API_KEY|api[_-]?key|token|secret|password)["']?)\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;"']*)/gi;

/** Tinfoil API tokens. */
const TK_TOKEN = /\btk_[A-Za-z0-9._~+/=-]+/g;

/**
 * The page's placeholder client token. It is not a credential, but it is
 * credential-shaped and must never reach an error message either.
 */
const PLACEHOLDER_TOKEN = /\blocal-dev\b/g;

/** Hex keys, base64 blobs and other long opaque runs worth hiding. */
const LONG_BLOB = /[A-Za-z0-9+/=_-]{32,}/g;

function asText(value: unknown): string {
  if (typeof value === "string") return value;
  if (value instanceof Error) return value.message;
  if (value === null || value === undefined) return String(value);
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}

export function redactForDisplay(value: unknown): string {
  const text = asText(value)
    .replace(BEARER, `Bearer ${REDACTED}`)
    .replace(BASIC, `Authorization: Basic ${REDACTED}`)
    .replace(SECRET_ASSIGNMENT, `$1${REDACTED}`)
    .replace(TK_TOKEN, `tk_${REDACTED}`)
    .replace(PLACEHOLDER_TOKEN, REDACTED)
    .replace(LONG_BLOB, REDACTED)
    // Keep the result one readable line: control characters become spaces.
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .trim();

  return text.length <= MAX_LENGTH ? text : `${text.slice(0, MAX_LENGTH - 1)}…`;
}
