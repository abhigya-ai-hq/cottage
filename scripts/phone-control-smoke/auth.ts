/**
 * Local-only auth fixtures for the phone-control smoke harness.
 *
 * Generates an ephemeral Ed25519 signing key, publishes its JWKS from a
 * localhost HTTP server, mints test JWTs, and verifies them the same way the
 * relay and push stubs do (EdDSA, issuer, audience, expiry, JWKS kid lookup).
 * Nothing here talks to a hosted identity provider or uses a real credential.
 */

import {
  createPublicKey,
  generateKeyPairSync,
  sign,
  verify,
  type JsonWebKey as NodeJsonWebKey,
  type KeyObject
} from "node:crypto";

export const DEFAULT_ISSUER = "https://auth.smoke.invalid";
export const DEFAULT_AUDIENCE = "cottage-control-smoke";
export const DEFAULT_KID = "smoke-ed25519-key";

export interface SmokeAuth {
  readonly jwksUrl: string;
  readonly kid: string;
  readonly issuer: string;
  readonly audience: string;
  mintToken(options: {
    readonly sub: string;
    readonly expSeconds?: number;
    readonly issuer?: string;
    readonly audience?: string;
    readonly kid?: string;
    readonly alg?: string;
  }): string;
  stop(): void;
}

function base64Url(value: string | Uint8Array): string {
  return Buffer.from(value).toString("base64url");
}

function jsonPart(value: Record<string, unknown>): string {
  return base64Url(JSON.stringify(value));
}

type JwkWithKid = NodeJsonWebKey & { readonly kid?: string };

export function startSmokeAuth(options: { readonly nowSeconds?: () => number } = {}): SmokeAuth {
  const nowSeconds = options.nowSeconds ?? (() => Math.floor(Date.now() / 1000));
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const publicJwk = publicKey.export({ format: "jwk" }) as JwkWithKid;
  const jwks = {
    keys: [{ ...publicJwk, kid: DEFAULT_KID, use: "sig", alg: "EdDSA" }]
  };
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(request) {
      const url = new URL(request.url);
      if (request.method === "GET" && url.pathname === "/.well-known/jwks.json") {
        return Response.json(jwks);
      }
      return Response.json({ error: "not_found" }, { status: 404 });
    }
  });
  const jwksUrl = `http://127.0.0.1:${server.port}/.well-known/jwks.json`;

  return {
    jwksUrl,
    kid: DEFAULT_KID,
    issuer: DEFAULT_ISSUER,
    audience: DEFAULT_AUDIENCE,
    mintToken(tokenOptions) {
      const header = {
        alg: tokenOptions.alg ?? "EdDSA",
        typ: "JWT",
        kid: tokenOptions.kid ?? DEFAULT_KID
      };
      const issuedAt = nowSeconds();
      const payload = {
        sub: tokenOptions.sub,
        iss: tokenOptions.issuer ?? DEFAULT_ISSUER,
        aud: tokenOptions.audience ?? DEFAULT_AUDIENCE,
        iat: issuedAt,
        exp: tokenOptions.expSeconds ?? issuedAt + 900
      };
      const signingInput = `${jsonPart(header)}.${jsonPart(payload)}`;
      const signature = sign(null, Buffer.from(signingInput), privateKey);
      return `${signingInput}.${base64Url(signature)}`;
    },
    stop() {
      server.stop(true);
    }
  };
}

export interface JwtVerifierConfig {
  readonly jwksUrl: string;
  readonly issuer: string;
  readonly audience: string;
  readonly leewaySeconds?: number;
}

export type JwtVerification =
  | { readonly ok: true; readonly owner: string; readonly expiresAt: number }
  | { readonly ok: false; readonly code: "token_invalid" | "auth_unavailable" };

function decodeJsonPart(part: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(Buffer.from(part, "base64url").toString("utf8"));
    if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
    return value as Record<string, unknown>;
  } catch {
    return null;
  }
}

export function createJwtVerifier(config: JwtVerifierConfig): {
  verify(token: string): Promise<JwtVerification>;
} {
  const leeway = config.leewaySeconds ?? 60;
  let cachedJwks: { readonly fetchedAt: number; readonly keys: readonly JwkWithKid[] } | null = null;
  let inflight: Promise<readonly JwkWithKid[]> | null = null;

  async function loadJwks(force: boolean): Promise<readonly JwkWithKid[] | null> {
    const now = Date.now();
    if (!force && cachedJwks !== null && now - cachedJwks.fetchedAt < 30_000) {
      return cachedJwks.keys;
    }
    if (inflight !== null) return inflight;
    inflight = (async () => {
      const response = await fetch(config.jwksUrl);
      if (!response.ok) throw new Error("jwks_http_error");
      const body = (await response.json()) as { readonly keys?: unknown };
      if (!Array.isArray(body.keys)) throw new Error("jwks_shape_error");
      const keys = body.keys.filter(
        (entry): entry is JwkWithKid =>
          entry !== null && typeof entry === "object" && typeof (entry as JwkWithKid).kid === "string"
      );
      return keys;
    })();
    try {
      const keys = await inflight;
      cachedJwks = { fetchedAt: Date.now(), keys };
      return keys;
    } catch {
      return null;
    } finally {
      inflight = null;
    }
  }

  return {
    async verify(token: string): Promise<JwtVerification> {
      if (typeof token !== "string" || token.length === 0) {
        return { ok: false, code: "token_invalid" };
      }
      const parts = token.split(".");
      if (parts.length !== 3) return { ok: false, code: "token_invalid" };
      const [encodedHeader, encodedPayload, encodedSignature] = parts;
      if (encodedHeader === undefined || encodedPayload === undefined || encodedSignature === undefined) {
        return { ok: false, code: "token_invalid" };
      }
      const header = decodeJsonPart(encodedHeader);
      const payload = decodeJsonPart(encodedPayload);
      if (header === null || payload === null) return { ok: false, code: "token_invalid" };
      if (header.alg !== "EdDSA" || typeof header.kid !== "string" || header.kid.length === 0) {
        return { ok: false, code: "token_invalid" };
      }
      let keys: readonly JwkWithKid[] | null = null;
      try {
        keys = await loadJwks(false);
        if (keys !== null && !keys.some((key) => key.kid === header.kid)) {
          keys = await loadJwks(true);
        }
      } catch {
        keys = null;
      }
      if (keys === null) return { ok: false, code: "auth_unavailable" };
      const jwk = keys.find((key) => key.kid === header.kid);
      if (jwk === undefined) return { ok: false, code: "token_invalid" };
      let publicKey: KeyObject;
      try {
        publicKey = createPublicKey({ key: jwk, format: "jwk" });
      } catch {
        return { ok: false, code: "token_invalid" };
      }
      let signatureOk = false;
      try {
        signatureOk = verify(
          null,
          Buffer.from(`${encodedHeader}.${encodedPayload}`),
          publicKey,
          Buffer.from(encodedSignature, "base64url")
        );
      } catch {
        signatureOk = false;
      }
      if (!signatureOk) return { ok: false, code: "token_invalid" };
      if (payload.iss !== config.issuer) return { ok: false, code: "token_invalid" };
      const audience = payload.aud;
      const audienceOk =
        typeof audience === "string"
          ? audience === config.audience
          : Array.isArray(audience) && audience.includes(config.audience);
      if (!audienceOk) return { ok: false, code: "token_invalid" };
      if (typeof payload.sub !== "string" || payload.sub.length === 0) {
        return { ok: false, code: "token_invalid" };
      }
      if (typeof payload.exp !== "number" || !Number.isFinite(payload.exp)) {
        return { ok: false, code: "token_invalid" };
      }
      const now = Math.floor(Date.now() / 1000);
      // Expired or not-yet-valid tokens are rejected at authentication time
      // with the same token_invalid outcome as any other bad credential.
      if (payload.exp <= now - leeway) return { ok: false, code: "token_invalid" };
      if (typeof payload.nbf === "number" && payload.nbf > now + leeway) {
        return { ok: false, code: "token_invalid" };
      }
      return { ok: true, owner: payload.sub, expiresAt: payload.exp };
    }
  };
}
