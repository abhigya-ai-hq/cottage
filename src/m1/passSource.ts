/**
 * Admission pass sources.
 *
 * A pass is minted outside the client by a control plane. The local issuer
 * script from a separate relay checkout is a development stand-in; its JSON is
 * read only in a development build. The HTTP source implements the real
 * challenge/sign/mint contract merged in the auth service.
 */

import { base64UrlDecode, base64UrlEncode } from "./relayAuth";

export type RelayPassSignature = (message: Uint8Array) => Uint8Array;

/**
 * Why a pass is being minted. `register` is the default. `replace` is sent
 * only for an explicit reset the user confirmed; the control plane refuses a
 * `register` pass for an unseen key when the account already has a current key.
 */
export type PassPurpose = "register" | "replace";

export interface PassMintRequest {
  readonly ownerId: string;
  readonly ownerAuthPub: string;
  readonly ownerAuthKeyHash: string;
  readonly writeKeyHash: string;
  /** Defaults to `register` when omitted. */
  readonly purpose?: PassPurpose;
  /** Signs the control plane's relay-pass message with relayAuthKey. */
  readonly sign: RelayPassSignature;
}

export interface RelayPass {
  /** Base64url DAG-CBOR pass bytes. */
  readonly pass: string;
  /** Base64url Ed25519 signature over the relay's pass-signature payload. */
  readonly passSignature: string;
  /** Control-plane metadata returned by the production endpoint. */
  readonly kid?: string;
  readonly quotaId?: string;
  readonly quotaBytes?: number;
  readonly notAfter?: number;
}

export interface PassSource {
  mint(request: PassMintRequest): Promise<RelayPass>;
}

export type PassSourceErrorCode =
  | "unconfigured"
  | "invalid"
  | "unauthorized"
  | "forbidden"
  | "unavailable"
  | "rate-limited"
  /** The account already has a current key; only an explicit replace may proceed. */
  | "replace-required"
  /** The workspace was reset on another device; this local secret is retired. */
  | "workspace_reset"
  /** A 409/403 refusal with no readable reason. Never retried automatically. */
  | "refused";

export class PassSourceError extends Error {
  constructor(
    readonly code: PassSourceErrorCode,
    message: string
  ) {
    super(message);
    this.name = "PassSourceError";
  }
}

const RELAY_PASS_DOMAIN = new TextEncoder().encode("relay-pass/v1");
const RELAY_PASS_VERSION_ZERO = Uint8Array.of(0);

/** Mirrors the control plane's relayPassMessage exactly. */
export function relayPassMessage(nonce: Uint8Array, ownerAuthPub: Uint8Array): Uint8Array {
  if (nonce.length !== 32) throw new PassSourceError("invalid", "Invalid pass challenge nonce.");
  if (ownerAuthPub.length !== 32) throw new PassSourceError("invalid", "Invalid owner auth key.");
  const message = new Uint8Array(RELAY_PASS_DOMAIN.length + 1 + nonce.length + ownerAuthPub.length);
  let offset = 0;
  message.set(RELAY_PASS_DOMAIN, offset);
  offset += RELAY_PASS_DOMAIN.length;
  message.set(RELAY_PASS_VERSION_ZERO, offset);
  offset += 1;
  message.set(nonce, offset);
  offset += nonce.length;
  message.set(ownerAuthPub, offset);
  return message;
}

interface DevPassJson {
  readonly passBytes?: unknown;
  readonly pass?: unknown;
  readonly passSignature?: unknown;
  readonly registration?: {
    readonly ownerId?: unknown;
    readonly ownerAuthKeyHash?: unknown;
    readonly writeKeyHash?: unknown;
  };
}

function parseBase64Url(value: unknown, bytes: number | undefined, label: string): string {
  if (typeof value !== "string") throw new PassSourceError("invalid", `Missing ${label}.`);
  base64UrlDecode(value, bytes, label);
  return value;
}

function parseDevPass(rawJson: string): RelayPass & {
  readonly registration?: DevPassJson["registration"];
} {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    throw new PassSourceError("invalid", "The development pass JSON is not valid JSON.");
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new PassSourceError("invalid", "The development pass JSON has an invalid shape.");
  }
  const body = parsed as DevPassJson;
  const pass =
    typeof body.passBytes === "string"
      ? body.passBytes
      : typeof body.pass === "string"
        ? body.pass
        : undefined;
  if (pass === undefined) {
    throw new PassSourceError(
      "invalid",
      "The development pass JSON needs passBytes (or a base64url pass string)."
    );
  }
  return {
    pass: parseBase64Url(pass, undefined, "pass"),
    passSignature: parseBase64Url(body.passSignature, 64, "pass signature"),
    registration: body.registration
  };
}

export interface DevPassSourceOptions {
  readonly rawJson?: string;
  readonly dev?: boolean;
}

/**
 * DEV-only source for the issuer JSON. It accepts the exact `passBytes` and
 * `passSignature` printed by issue-pass.mjs; the CBOR is never decoded or
 * re-encoded. A missing/invalid file fails only when mint is called, so the
 * owner onboarding screen can still explain what is missing.
 */
export function createDevPassSource(options: DevPassSourceOptions = {}): PassSource {
  const dev = options.dev ?? import.meta.env.DEV === true;
  const rawJson = options.rawJson ?? import.meta.env.VITE_RELAY_DEV_PASS_JSON ?? "";
  let cached: ReturnType<typeof parseDevPass> | null = null;

  return {
    async mint(request) {
      if (!dev) {
        throw new PassSourceError(
          "unconfigured",
          "The development pass source is disabled in production builds."
        );
      }
      if (rawJson.trim() === "") {
        throw new PassSourceError(
          "unconfigured",
          "No development pass is configured. Set VITE_RELAY_DEV_PASS_JSON to the issue-pass.mjs output."
        );
      }
      if (cached === null) cached = parseDevPass(rawJson);

      const registration = cached.registration;
      if (registration?.ownerId !== undefined && registration.ownerId !== request.ownerId) {
        throw new PassSourceError("invalid", "The development pass belongs to another owner.");
      }
      if (
        registration?.ownerAuthKeyHash !== undefined &&
        registration.ownerAuthKeyHash !== request.ownerAuthKeyHash
      ) {
        // ownerAuthKeyHash is checked by the relay; this early check catches a
        // pass issued for a different owner-auth key.
        throw new PassSourceError("invalid", "The development pass belongs to another auth key.");
      }
      if (
        registration?.writeKeyHash !== undefined &&
        registration.writeKeyHash !== request.writeKeyHash
      ) {
        throw new PassSourceError("invalid", "The development pass belongs to another write key.");
      }

      return { pass: cached.pass, passSignature: cached.passSignature };
    }
  };
}

export type PassFetch = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

export interface HttpPassSourceOptions {
  readonly fetchImpl?: PassFetch;
  /** Full pass endpoint, e.g. `/api/relay/pass`. */
  readonly url?: string;
  readonly timeoutMs?: number;
}

interface RelayPassChallenge {
  readonly nonceId: string;
  readonly nonce: Uint8Array;
}

function passErrorForStatus(
  status: number,
  errorCode: string | null,
  purpose: PassPurpose
): PassSourceError {
  // The control plane distinguishes an explicit reset from a stale key with a
  // JSON `{error}` body. A 409/403 whose body cannot be read is refused here,
  // not retried: the status alone cannot say whether the request will ever
  // succeed, and retrying a verdict cannot heal it.
  if (status === 409 && errorCode === "workspace_reset") {
    return new PassSourceError(
      "workspace_reset",
      "This workspace was reset on another device. This device is read-only."
    );
  }
  if (status === 409 && errorCode === "replace_required") {
    if (purpose === "replace") {
      // A replace that is itself refused must not loop back into the action that
      // offers another replace. It is a sign-in/current-secret problem.
      return new PassSourceError(
        "refused",
        "The relay refused to replace this account's registration. Sign in again with the current Account Secret, then retry."
      );
    }
    return new PassSourceError(
      "replace-required",
      "This account already has a workspace on the relay. Replace its relay registration to continue."
    );
  }
  if (status === 401) {
    return new PassSourceError("unauthorized", "Sign in again before requesting a relay pass.");
  }
  if (status === 403) {
    if (errorCode === null) {
      return new PassSourceError(
        "refused",
        "The relay pass service refused this request without a reason. Sign in again, then retry."
      );
    }
    return new PassSourceError(
      "forbidden",
      "This account is not entitled to request a relay pass."
    );
  }
  if (status === 429) {
    return new PassSourceError("rate-limited", "Pass issuance is rate limited. Try again shortly.");
  }
  if (status === 503) {
    return new PassSourceError("unavailable", "The relay pass service is unavailable.");
  }
  if (status === 400) {
    return new PassSourceError("invalid", "The relay pass request was rejected.");
  }
  if (status === 409) {
    return new PassSourceError(
      "refused",
      "The relay pass service refused this request without a reason. Sign in again, then retry."
    );
  }
  return new PassSourceError("unavailable", "The relay pass service refused the request.");
}

/**
 * Reads the control plane's `{error}` code without failing on a body that is
 * absent or not JSON. A refusal with no readable code keeps the status mapping.
 */
async function passErrorCode(response: Response): Promise<string | null> {
  try {
    const body: unknown = await response.json();
    if (typeof body !== "object" || body === null || Array.isArray(body)) return null;
    const error = (body as { readonly error?: unknown }).error;
    return typeof error === "string" ? error : null;
  } catch {
    return null;
  }
}

async function passErrorForResponse(
  response: Response,
  purpose: PassPurpose
): Promise<PassSourceError> {
  return passErrorForStatus(response.status, await passErrorCode(response), purpose);
}

async function readJsonResponse(response: Response): Promise<unknown> {
  try {
    return await response.json();
  } catch {
    throw new PassSourceError("invalid", "The relay pass service returned invalid JSON.");
  }
}

function parseChallenge(body: unknown): RelayPassChallenge {
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    throw new PassSourceError("invalid", "The relay pass challenge has an invalid shape.");
  }
  const record = body as { nonceId?: unknown; nonce?: unknown; expiresAt?: unknown };
  if (typeof record.nonceId !== "string" || record.nonceId.length === 0) {
    throw new PassSourceError("invalid", "The relay pass challenge is missing nonceId.");
  }
  if (typeof record.nonce !== "string") {
    throw new PassSourceError("invalid", "The relay pass challenge is missing nonce.");
  }
  if (record.expiresAt !== undefined && typeof record.expiresAt !== "string") {
    throw new PassSourceError("invalid", "The relay pass challenge has an invalid expiry.");
  }
  try {
    return { nonceId: record.nonceId, nonce: base64UrlDecode(record.nonce, 32, "nonce") };
  } catch {
    throw new PassSourceError("invalid", "The relay pass challenge nonce is malformed.");
  }
}

function parseMintedPass(body: unknown): RelayPass {
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    throw new PassSourceError("invalid", "The relay pass response has an invalid shape.");
  }
  const record = body as {
    readonly pass?: unknown;
    readonly passSignature?: unknown;
    readonly kid?: unknown;
    readonly quotaId?: unknown;
    readonly quotaBytes?: unknown;
    readonly notAfter?: unknown;
  };
  if (typeof record.pass !== "string" || typeof record.passSignature !== "string") {
    throw new PassSourceError("invalid", "The relay pass response is missing pass material.");
  }
  try {
    const passBytes = base64UrlDecode(record.pass, undefined, "pass");
    if (passBytes.length === 0 || passBytes.length > 4096) {
      throw new Error("pass length");
    }
    base64UrlDecode(record.passSignature, 64, "pass signature");
    if (typeof record.kid !== "string" || record.kid.length === 0) {
      throw new Error("kid");
    }
    base64UrlDecode(String(record.quotaId), 16, "quota id");
    if (
      !Number.isSafeInteger(record.quotaBytes) ||
      (record.quotaBytes as number) <= 0 ||
      !Number.isSafeInteger(record.notAfter) ||
      (record.notAfter as number) <= 0
    ) {
      throw new Error("metadata");
    }
  } catch {
    throw new PassSourceError("invalid", "The relay pass response is malformed.");
  }
  return {
    pass: record.pass,
    passSignature: record.passSignature,
    kid: record.kid,
    quotaId: String(record.quotaId),
    quotaBytes: record.quotaBytes as number,
    notAfter: record.notAfter as number
  };
}

/**
 * Production control-plane source:
 *   GET  <url>/challenge -> nonceId + nonce
 *   sign "relay-pass/v1" || 0x00 || nonce || ownerAuthPub
 *   POST <url> { ownerAuthPub, nonceId, signature, purpose? }
 *   `purpose` is `"replace"` only for an explicit reset and omitted for register.
 *
 * The request never carries the Account Secret, mnemonic, recovery key or
 * write key. The session cookie is sent with credentials: include.
 */
export function createHttpPassSource(options: HttpPassSourceOptions = {}): PassSource {
  const fetchImpl = options.fetchImpl ?? fetch;
  const url = options.url?.trim().replace(/\/+$/, "") ?? "";
  const timeoutMs = options.timeoutMs ?? 10_000;

  async function request(path: string, init: RequestInit): Promise<Response> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), Math.max(1, timeoutMs));
    try {
      return await fetchImpl(`${url}${path}`, {
        ...init,
        credentials: "include",
        cache: "no-store",
        signal: controller.signal
      });
    } catch {
      throw new PassSourceError("unavailable", "The relay pass service could not be reached.");
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    async mint(requestInput) {
      if (url === "") {
        throw new PassSourceError(
          "unconfigured",
          "Relay pass issuance is not configured. Set VITE_RELAY_PASS_URL."
        );
      }
      const purpose: PassPurpose = requestInput.purpose ?? "register";

      let ownerAuthPub: Uint8Array;
      try {
        ownerAuthPub = base64UrlDecode(requestInput.ownerAuthPub, 32, "owner auth key");
      } catch {
        throw new PassSourceError("invalid", "The owner auth key is malformed.");
      }

      const challengeResponse = await request("/challenge", {
        method: "GET",
        headers: { accept: "application/json" }
      });
      if (!challengeResponse.ok) throw await passErrorForResponse(challengeResponse, purpose);
      const challenge = parseChallenge(await readJsonResponse(challengeResponse));

      let signature: Uint8Array;
      try {
        signature = requestInput.sign(relayPassMessage(challenge.nonce, ownerAuthPub));
        if (signature.length !== 64) throw new Error("signature length");
      } catch {
        throw new PassSourceError("invalid", "The relay pass challenge could not be signed.");
      }

      const mintResponse = await request("", {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify({
          ownerAuthPub: requestInput.ownerAuthPub,
          nonceId: challenge.nonceId,
          signature: base64UrlEncode(signature),
          // The control plane accepts omitted or "replace"; "register" is
          // refused with 400. Omitting it is how a register pass is requested.
          ...(purpose === "replace" ? { purpose } : {})
        })
      });
      if (!mintResponse.ok) throw await passErrorForResponse(mintResponse, purpose);
      return parseMintedPass(await readJsonResponse(mintResponse));
    }
  };
}

/** Copy-ready public registration inputs for the local issuer script. */
export function devPassRequest(
  ownerId: string,
  identity: {
    readonly ownerAuthPub: Uint8Array;
    readonly writeKey: Uint8Array;
  }
): {
  readonly ownerId: string;
  readonly ownerAuthPub: string;
  readonly writeKey: string;
} {
  return {
    ownerId,
    ownerAuthPub: base64UrlEncode(identity.ownerAuthPub),
    writeKey: base64UrlEncode(identity.writeKey)
  };
}
