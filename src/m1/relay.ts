/**
 * Relay admission and transport.
 *
 * Admission is a hard gate. The normal path is status-first: an already-active
 * owner needs no pass. A 404 starts the challenge/register flow with a pass
 * minted outside the client. The `/dev/owners` path is a development-only
 * fallback and is never selected without a dev token.
 */

import {
  RelayUrl,
  createOwnerWebSocketTransport,
  type AppOwner,
  type OwnerWebSocketTransport
} from "@evolu/common";
import { M1_RELAY_HTTP_URL, M1_RELAY_WS_URL, type RelayTarget } from "./config";
import {
  base64UrlDecode,
  base64UrlEncode,
  createTranscript,
  identityFrom,
  sha256Bytes,
  type RelayIdentity
} from "./relayAuth";
import { PassSourceError, type PassSource, type PassPurpose } from "./passSource";

export const M1_DEV_QUOTA_BYTES = 5_000_000;
export const M1_RELAY_REQUEST_TIMEOUT_MS = 10_000;

export function devQuotaId(ownerId: string): string {
  return `cottage-m1-${ownerId}`;
}

export type AdmissionBlockedReason =
  | "registration-required"
  | "inactive"
  | "public-lookup-unconfigured"
  | "pass-issuance-unconfigured"
  | "registration-conflict"
  | "quota-taken"
  /** The control plane holds a current key and will not mint a register pass. */
  | "replace-required"
  /** A pass request was refused with no readable reason; retrying will not help. */
  | "pass-refused"
  /** The workspace was reset on another device; this device is read-only. */
  | "workspace-reset";

/** A relay that answered with a verdict that will not heal by retrying. */
export interface AdmissionBlockedRelay {
  readonly label: string;
  readonly reason: AdmissionBlockedReason;
  readonly message: string;
}

export type AdmissionRetryableReason =
  | "rate-limited"
  | "refresh-required"
  | "pass-source"
  | "network"
  | "timeout";

export type AdmissionResult =
  | {
      readonly status: "admitted";
      readonly mode: "dev" | "pass";
      /** Relays that are active for this owner. */
      readonly registeredRelays?: readonly string[];
      /** Relays still pending; the caller may retry them in the background. */
      readonly pendingRelays?: readonly { readonly label: string; readonly message: string }[];
      /**
       * Relays that refused this owner. Sync continues through the admitted
       * relays, but the refusal is reported and must be resolved or removed.
       */
      readonly blockedRelays?: readonly AdmissionBlockedRelay[];
    }
  | {
      readonly status: "blocked";
      readonly reason: AdmissionBlockedReason;
      readonly message: string;
    }
  | {
      readonly status: "retryable";
      readonly reason: AdmissionRetryableReason;
      readonly message: string;
    }
  | { readonly status: "error"; readonly message: string };

export type RelayFetch = (input: string, init?: RequestInit) => Promise<Response>;

/**
 * The relay never answered: a network fault or a timeout. The server gave no
 * verdict on the owner, and it says nothing about local history, which is read
 * from the encrypted database on this device. So a caller may still open the
 * owner and show the transcript while it waits for the relay.
 *
 * This is deliberately not called "unreachable". A timeout only means the
 * control plane was slow, on a path that may be perfectly good, and naming it
 * unreachable would print "Can't reach sync" for a relay that is merely busy.
 * Unreachability needs a failed request, and even then the connectivity model
 * names it, not admission.
 *
 * A server refusal, a registration conflict, a rate limit, or an unconfigured
 * control plane is not this. Retrying those cannot heal them, and reporting
 * them as a connectivity problem would tell the reader their network is down
 * when it is not.
 */
export function admissionUnanswered(result: AdmissionResult): boolean {
  return (
    result.status === "retryable" && (result.reason === "network" || result.reason === "timeout")
  );
}

interface OwnerStatusBody {
  readonly ownerId?: unknown;
  readonly status?: unknown;
}

function relayUrl(httpBase: string, path: string): string {
  return `${httpBase}${path}`;
}

/**
 * Bounds a relay request so a hung relay cannot hold onboarding forever. The
 * real fetch receives an AbortSignal; the race also covers test doubles that
 * ignore signals.
 */
async function fetchWithTimeout(
  fetchImpl: RelayFetch,
  input: string,
  init: RequestInit | undefined,
  timeoutMs: number
): Promise<Response> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(
      () => {
        controller.abort();
        reject(new Error("relay request timed out"));
      },
      Math.max(1, timeoutMs)
    );
  });

  try {
    return await Promise.race([fetchImpl(input, { ...init, signal: controller.signal }), timeout]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

async function readJson(response: Response): Promise<unknown> {
  try {
    return await response.json();
  } catch {
    return null;
  }
}

function activeOwner(body: unknown): boolean {
  if (typeof body !== "object" || body === null) return false;
  const status = (body as OwnerStatusBody).status;
  return status === "active";
}

function errorBody(body: unknown): string | null {
  if (typeof body !== "object" || body === null) return null;
  const error = (body as { readonly error?: unknown }).error;
  return typeof error === "string" ? error : null;
}

function isTimeout(error: unknown): boolean {
  return error instanceof Error && /timed out|abort/i.test(error.message);
}

function retryable(
  reason: AdmissionRetryableReason,
  message: string
): {
  readonly status: "retryable";
  readonly reason: AdmissionRetryableReason;
  readonly message: string;
} {
  return { status: "retryable", reason, message };
}

export interface PassRegistrationInput {
  readonly fetchImpl: RelayFetch;
  readonly httpBase: string;
  readonly ownerId: string;
  readonly identity: RelayIdentity;
  readonly pass: { readonly pass: string; readonly passSignature: string };
  /** The caller already checked status and received 404. */
  readonly knownMissing?: boolean;
  readonly timeoutMs?: number;
}

export type RelayRegistrationResult =
  | { readonly status: "admitted"; readonly record: unknown }
  | {
      readonly status: "retryable";
      readonly reason: AdmissionRetryableReason;
      readonly message: string;
    }
  | {
      readonly status: "blocked";
      readonly reason: AdmissionBlockedReason;
      readonly message: string;
    }
  | { readonly status: "configuration-error"; readonly message: string }
  | { readonly status: "error"; readonly message: string };

export interface ChallengeResponse {
  readonly challengeId: string;
  readonly challenge: Uint8Array;
  /** The relay's authoritative origin, used verbatim in the transcript. */
  readonly origin: string;
}

function parseChallenge(body: unknown): ChallengeResponse {
  if (typeof body !== "object" || body === null) {
    throw new Error("invalid challenge response");
  }
  const record = body as {
    readonly challengeId?: unknown;
    readonly challenge?: unknown;
    readonly origin?: unknown;
  };
  if (typeof record.challengeId !== "string" || record.challengeId.length === 0) {
    throw new Error("invalid challenge id");
  }
  if (typeof record.origin !== "string" || record.origin.length === 0) {
    throw new Error("invalid challenge origin");
  }
  if (typeof record.challenge !== "string") throw new Error("invalid challenge");
  return {
    challengeId: record.challengeId,
    challenge: base64UrlDecode(record.challenge, 32, "challenge"),
    origin: record.origin
  };
}

async function statusResult(response: Response): Promise<
  | { readonly status: "active"; readonly record: unknown }
  | { readonly status: "missing" }
  | {
      readonly status: "blocked";
      readonly reason: AdmissionBlockedReason;
      readonly message: string;
    }
  | {
      readonly status: "retryable";
      readonly reason: AdmissionRetryableReason;
      readonly message: string;
    }
  | { readonly status: "error"; readonly message: string }
> {
  const body = await readJson(response);
  if (response.status === 404) return { status: "missing" };
  if (response.status === 503 && errorBody(body) === "admission_not_configured") {
    return {
      status: "blocked",
      reason: "public-lookup-unconfigured",
      message:
        "Relay admission keys are not configured on the server, so this workspace cannot be registered."
    };
  }
  if (response.status === 429) {
    return retryable("rate-limited", "The relay is rate limiting admission. Try again shortly.");
  }
  if (!response.ok)
    return { status: "error", message: "The relay owner status could not be read." };
  if (activeOwner(body)) return { status: "active", record: body };
  return {
    status: "blocked",
    reason: "inactive",
    message: "This workspace is not active on the relay."
  };
}

/**
 * Posts the dev registration. Exported for focused tests. The caller must have
 * already applied the development guard; this function never decides to use a
 * token in a production build.
 */
export async function postDevOwner(options: {
  readonly fetchImpl: RelayFetch;
  readonly httpBase: string;
  readonly token: string;
  readonly ownerId: string;
  readonly quotaBytes?: number;
  readonly timeoutMs?: number;
}): Promise<Response> {
  return fetchWithTimeout(
    options.fetchImpl,
    relayUrl(options.httpBase, "/dev/owners"),
    {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${options.token}`
      },
      body: JSON.stringify({
        ownerId: options.ownerId,
        quotaId: devQuotaId(options.ownerId),
        quotaBytes: options.quotaBytes ?? M1_DEV_QUOTA_BYTES
      })
    },
    options.timeoutMs ?? M1_RELAY_REQUEST_TIMEOUT_MS
  );
}

export async function getDevOwner(options: {
  readonly fetchImpl: RelayFetch;
  readonly httpBase: string;
  readonly token: string;
  readonly ownerId: string;
  readonly timeoutMs?: number;
}): Promise<Response> {
  return fetchWithTimeout(
    options.fetchImpl,
    relayUrl(options.httpBase, `/dev/owners/${encodeURIComponent(options.ownerId)}`),
    {
      method: "GET",
      headers: { authorization: `Bearer ${options.token}` }
    },
    options.timeoutMs ?? M1_RELAY_REQUEST_TIMEOUT_MS
  );
}

export async function getPublicOwnerStatus(options: {
  readonly fetchImpl: RelayFetch;
  readonly httpBase: string;
  readonly ownerId: string;
  readonly timeoutMs?: number;
}): Promise<Response> {
  return fetchWithTimeout(
    options.fetchImpl,
    relayUrl(options.httpBase, `/owners/${encodeURIComponent(options.ownerId)}/status`),
    { method: "GET" },
    options.timeoutMs ?? M1_RELAY_REQUEST_TIMEOUT_MS
  );
}

/**
 * Registers an owner through the real challenge/register flow. Status is
 * checked first so an already-active owner never consumes a new pass.
 */
export async function registerRelayOwner(
  input: PassRegistrationInput
): Promise<RelayRegistrationResult> {
  const timeoutMs = input.timeoutMs ?? M1_RELAY_REQUEST_TIMEOUT_MS;
  if (!input.knownMissing) {
    const status = await getPublicOwnerStatus({
      fetchImpl: input.fetchImpl,
      httpBase: input.httpBase,
      ownerId: input.ownerId,
      timeoutMs
    }).catch((error: unknown) => {
      if (isTimeout(error))
        return retryable("timeout", "The relay status check timed out. Try again.");
      return retryable("network", "The relay could not be reached. Check the relay and try again.");
    });
    if (!(status instanceof Response)) return status;

    const statusState = await statusResult(status);
    if (statusState.status === "active") {
      return { status: "admitted", record: statusState.record };
    }
    if (statusState.status !== "missing") return statusState;
  }

  let challengeResponse: Response;
  try {
    challengeResponse = await fetchWithTimeout(
      input.fetchImpl,
      relayUrl(input.httpBase, "/owners/challenge"),
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ ownerId: input.ownerId })
      },
      timeoutMs
    );
  } catch (error) {
    if (isTimeout(error))
      return retryable("timeout", "The relay challenge request timed out. Try again.");
    return retryable("network", "The relay could not be reached for a challenge.");
  }

  const challengeBody = await readJson(challengeResponse);
  if (challengeResponse.status === 429) {
    return retryable("rate-limited", "The relay is rate limiting registration. Try again shortly.");
  }
  if (challengeResponse.status === 503) {
    return {
      status: "configuration-error",
      message: "Relay pass registration is not configured on the server."
    };
  }
  if (!challengeResponse.ok) {
    return { status: "error", message: "The relay refused the registration challenge." };
  }

  let challenge: ChallengeResponse;
  try {
    challenge = parseChallenge(challengeBody);
  } catch {
    return { status: "error", message: "The relay returned an invalid registration challenge." };
  }

  let passBytes: Uint8Array;
  try {
    passBytes = base64UrlDecode(input.pass.pass, undefined, "pass");
    base64UrlDecode(input.pass.passSignature, 64, "pass signature");
  } catch {
    return { status: "error", message: "The relay pass is malformed." };
  }

  let ownerProofSignature: Uint8Array;
  try {
    const transcript = createTranscript({
      origin: challenge.origin,
      ownerId: input.ownerId,
      passHash: sha256Bytes(passBytes),
      ownerAuthPub: input.identity.ownerAuthPub,
      writeKeyHash: input.identity.writeKeyHash,
      challenge: challenge.challenge
    });
    ownerProofSignature = input.identity.signOwnerProof(transcript);
  } catch {
    return { status: "error", message: "The relay challenge or owner identity is malformed." };
  }

  let registrationResponse: Response;
  try {
    registrationResponse = await fetchWithTimeout(
      input.fetchImpl,
      relayUrl(input.httpBase, "/owners/register"),
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          ownerId: input.ownerId,
          challengeId: challenge.challengeId,
          pass: input.pass.pass,
          passSignature: input.pass.passSignature,
          ownerAuthPub: base64UrlEncode(input.identity.ownerAuthPub),
          // The relay contract requires the write key here. It is the only
          // request that carries it; it is never placed in a URL or log.
          writeKey: base64UrlEncode(input.identity.writeKey),
          ownerProofSignature: base64UrlEncode(ownerProofSignature)
        })
      },
      timeoutMs
    );
  } catch (error) {
    if (isTimeout(error))
      return retryable("timeout", "The relay registration request timed out. Try again.");
    return retryable("network", "The relay could not be reached to register this workspace.");
  }

  const registrationBody = await readJson(registrationResponse);
  if (registrationResponse.status === 429) {
    return retryable("rate-limited", "The relay is rate limiting registration. Try again shortly.");
  }
  if (
    registrationResponse.status === 503 &&
    errorBody(registrationBody) === "admission_not_configured"
  ) {
    return {
      status: "configuration-error",
      message: "Relay pass registration is not configured on the server."
    };
  }
  if (registrationResponse.ok) {
    if (activeOwner(registrationBody)) return { status: "admitted", record: registrationBody };
    return { status: "error", message: "The relay registered the owner without an active status." };
  }

  const code = errorBody(registrationBody);
  if (registrationResponse.status === 409 && code === "stale_token") {
    return {
      status: "blocked",
      reason: "workspace-reset",
      message: "This workspace was reset on another device. This device is read-only."
    };
  }
  if (registrationResponse.status === 409 && code === "already_registered") {
    // The relay returns 200, not 409, for an exact same-identity retry. A 409
    // here means quota, token sequence, owner-auth or write-key mismatch; do
    // not report that mismatch as a successful admission.
    return {
      status: "blocked",
      reason: "registration-conflict",
      message:
        "This owner already has a different relay registration. A refreshed admission pass or operator re-registration is required."
    };
  }
  if (registrationResponse.status === 409 && code === "refresh_required") {
    return retryable(
      "refresh-required",
      "The relay requires a refreshed admission pass. Try again."
    );
  }
  if (registrationResponse.status === 409 && code === "quota_taken") {
    return {
      status: "blocked",
      reason: "quota-taken",
      message: "This relay quota belongs to another workspace."
    };
  }
  if (registrationResponse.status === 400) {
    return { status: "error", message: "The relay rejected the registration request." };
  }
  return { status: "error", message: "The relay rejected this workspace registration." };
}

/**
 * Checks admission. A dev token, only in a dev build, keeps the old
 * `/dev/owners` shortcut. Otherwise status-first real pass registration is
 * used; an already-active owner never needs a pass.
 */
export async function checkRelayAdmission(options: {
  readonly fetchImpl: RelayFetch;
  readonly httpBase?: string;
  readonly ownerId?: string;
  readonly appOwner?: AppOwner;
  /** The Account Secret; relayAuthKey is derived from it, never from a mnemonic. */
  readonly accountSecret?: Uint8Array;
  readonly passSource?: PassSource;
  /** `replace` only for an explicit reset the user confirmed; defaults to register. */
  readonly passPurpose?: PassPurpose;
  readonly devToken?: string;
  readonly dev?: boolean;
  readonly timeoutMs?: number;
}): Promise<AdmissionResult> {
  const httpBase = options.httpBase ?? M1_RELAY_HTTP_URL;
  const timeoutMs = options.timeoutMs ?? M1_RELAY_REQUEST_TIMEOUT_MS;
  const ownerId = options.appOwner?.id ?? options.ownerId;
  if (ownerId === undefined || ownerId === "") {
    return { status: "error", message: "The relay owner identity is unavailable." };
  }
  const useDev = options.dev === true && (options.devToken?.trim() ?? "") !== "";

  try {
    if (useDev) {
      const token = options.devToken!.trim();
      let registered: Response;
      try {
        registered = await postDevOwner({
          fetchImpl: options.fetchImpl,
          httpBase,
          token,
          ownerId,
          timeoutMs
        });
      } catch (error) {
        return isTimeout(error)
          ? retryable("timeout", "The relay registration timed out. Try again.")
          : retryable("network", "The relay could not be reached. Check the relay and try again.");
      }
      if (registered.status === 429) {
        return retryable(
          "rate-limited",
          "The relay is rate limiting registration. Try again shortly."
        );
      }
      if (registered.status === 503) {
        return {
          status: "blocked",
          reason: "public-lookup-unconfigured",
          message: "Relay admission is not configured on the server."
        };
      }
      if (!registered.ok) {
        const body = await readJson(registered);
        return errorBody(body) === "quota_taken"
          ? {
              status: "blocked",
              reason: "quota-taken",
              message: "The relay already holds this owner's quota for another workspace."
            }
          : { status: "error", message: "The relay rejected this development registration." };
      }

      const statusResponse = await getDevOwner({
        fetchImpl: options.fetchImpl,
        httpBase,
        token,
        ownerId,
        timeoutMs
      });
      if (statusResponse.status === 404) {
        return {
          status: "blocked",
          reason: "registration-required",
          message: "Relay admission is required before threads can be saved."
        };
      }
      if (statusResponse.status === 429) {
        return retryable(
          "rate-limited",
          "The relay is rate limiting admission checks. Try again shortly."
        );
      }
      if (!statusResponse.ok) {
        return { status: "error", message: "The relay owner status could not be read." };
      }
      const body = await readJson(statusResponse);
      if (activeOwner(body)) return { status: "admitted", mode: "dev" };
      return {
        status: "blocked",
        reason: "inactive",
        message: "This workspace is not active on the relay."
      };
    }

    const statusResponse = await getPublicOwnerStatus({
      fetchImpl: options.fetchImpl,
      httpBase,
      ownerId,
      timeoutMs
    }).catch((error: unknown) => {
      if (isTimeout(error)) {
        return retryable("timeout", "The relay status check timed out. Try again.");
      }
      return retryable("network", "The relay could not be reached. Check the relay and try again.");
    });
    if (!(statusResponse instanceof Response)) return statusResponse;

    const statusState = await statusResult(statusResponse);
    if (statusState.status === "active") return { status: "admitted", mode: "pass" };
    if (statusState.status === "blocked" || statusState.status === "retryable") return statusState;
    if (statusState.status === "error") return statusState;
    if (statusState.status === "missing") {
      if (options.appOwner === undefined) {
        return {
          status: "blocked",
          reason: "registration-required",
          message: "Relay pass registration requires an owner identity."
        };
      }
      if (options.passSource === undefined) {
        return {
          status: "blocked",
          reason: "pass-issuance-unconfigured",
          message:
            "Relay pass issuance is not configured. This workspace needs a pass from the control plane before it can sync."
        };
      }
      if (options.accountSecret === undefined) {
        return {
          status: "blocked",
          reason: "pass-issuance-unconfigured",
          message:
            "The local Account Secret is unavailable, so relay registration cannot be proven."
        };
      }

      const identity = identityFrom(options.appOwner, options.accountSecret);
      let pass: { readonly pass: string; readonly passSignature: string };
      try {
        pass = await options.passSource.mint({
          ownerId,
          ownerAuthPub: base64UrlEncode(identity.ownerAuthPub),
          ownerAuthKeyHash: base64UrlEncode(identity.ownerAuthKeyHash),
          writeKeyHash: base64UrlEncode(identity.writeKeyHash),
          purpose: options.passPurpose ?? "register",
          sign: (message) => identity.signRelayPass(message)
        });
      } catch (error) {
        if (error instanceof PassSourceError) {
          if (error.code === "rate-limited") return retryable("rate-limited", error.message);
          if (error.code === "unavailable") return retryable("pass-source", error.message);
          if (error.code === "workspace_reset") {
            return { status: "blocked", reason: "workspace-reset", message: error.message };
          }
          if (error.code === "replace-required") {
            return { status: "blocked", reason: "replace-required", message: error.message };
          }
          if (error.code === "refused") {
            return { status: "blocked", reason: "pass-refused", message: error.message };
          }
          if (error.code === "unauthorized" || error.code === "forbidden") {
            // A sign-in or entitlement refusal is not a build configuration
            // problem: retrying with a current session is the recovery path.
            return { status: "blocked", reason: "pass-refused", message: error.message };
          }
          // unconfigured/invalid are permanent until configuration or issuer
          // input changes; retrying cannot heal them.
          return {
            status: "blocked",
            reason: "pass-issuance-unconfigured",
            message: error.message
          };
        }
        return retryable(
          "pass-source",
          "Relay pass issuance failed. Try again when the control plane is available."
        );
      }

      const registration = await registerRelayOwner({
        fetchImpl: options.fetchImpl,
        httpBase,
        ownerId,
        identity,
        pass,
        knownMissing: true,
        timeoutMs
      });
      switch (registration.status) {
        case "admitted":
          return { status: "admitted", mode: "pass" };
        case "retryable":
          return retryable(registration.reason, registration.message);
        case "blocked":
          return { status: "blocked", reason: registration.reason, message: registration.message };
        case "configuration-error":
          return {
            status: "blocked",
            reason: "public-lookup-unconfigured",
            message: registration.message
          };
        case "error":
          return registration;
      }
    }
    return { status: "error", message: "The relay owner status could not be read." };
  } catch {
    return retryable("network", "The relay could not be reached. Check the relay and try again.");
  }
}

/**
 * Registers the owner against every configured relay. One admitted relay syncs
 * the workspace, so a blocked or down relay never pauses sync through a working
 * one. It is not ignored, though: retryable and unreachable relays stay pending
 * for the caller to retry, and blocked relays are returned in `blockedRelays`.
 * The caller surfaces them in the composer notice and the "Partly synced"
 * status line; a blocked relay must be resolved or removed from the
 * configuration. When no relay admits the owner, a blocked verdict outranks a
 * retryable or error one, because retrying cannot heal it. A dev shortcut is
 * attempted first when available, then the pass path for that relay.
 */
export async function checkRelayAdmissions(options: {
  readonly fetchImpl: RelayFetch;
  readonly relayTargets: readonly RelayTarget[];
  readonly appOwner?: AppOwner;
  readonly accountSecret?: Uint8Array;
  readonly passSource?: PassSource;
  /** `replace` only for an explicit reset the user confirmed; defaults to register. */
  readonly passPurpose?: PassPurpose;
  readonly devToken?: string;
  readonly dev?: boolean;
  readonly timeoutMs?: number;
}): Promise<AdmissionResult> {
  if (options.relayTargets.length === 0) {
    // A build without a relay is a configuration error, not a lost connection:
    // retrying cannot fix it, and `admissionUnanswered` must not report it as
    // one.
    return { status: "error", message: "No relay is configured. Set VITE_RELAY_WS_URLS." };
  }

  const results = await Promise.all(
    options.relayTargets.map(async (target) => {
      const first = await checkRelayAdmission({
        ...options,
        httpBase: target.httpUrl
      });
      // Relay B may have the local dev shortcut while relay A requires a pass.
      // If the dev path cannot admit this target, try the normal pass path.
      if (
        options.dev === true &&
        options.devToken !== undefined &&
        first.status !== "admitted" &&
        options.appOwner !== undefined &&
        options.accountSecret !== undefined &&
        options.passSource !== undefined
      ) {
        const pass = await checkRelayAdmission({
          ...options,
          dev: false,
          httpBase: target.httpUrl
        });
        return { target, result: pass };
      }
      return { target, result: first };
    })
  );

  const admitted = results.filter(
    (
      entry
    ): entry is { target: RelayTarget; result: Extract<AdmissionResult, { status: "admitted" }> } =>
      entry.result.status === "admitted"
  );
  if (admitted.length > 0) {
    const blocked = results
      .filter(
        (
          entry
        ): entry is {
          target: RelayTarget;
          result: Extract<AdmissionResult, { status: "blocked" }>;
        } => entry.result.status === "blocked"
      )
      .map((entry) => ({
        label: entry.target.label,
        reason: entry.result.reason,
        message: entry.result.message
      }));
    const pending = results
      .filter(
        (
          entry
        ): entry is {
          target: RelayTarget;
          result: Extract<AdmissionResult, { status: "retryable" } | { status: "error" }>;
        } => entry.result.status === "retryable" || entry.result.status === "error"
      )
      .map((entry) => ({
        label: entry.target.label,
        message: entry.result.message
      }));
    const registered = admitted.map((entry) => entry.target.label);
    return {
      status: "admitted",
      mode: admitted.some((entry) => entry.result.mode === "dev") ? "dev" : "pass",
      registeredRelays: registered,
      ...(pending.length > 0 ? { pendingRelays: pending } : {}),
      ...(blocked.length > 0 ? { blockedRelays: blocked } : {})
    };
  }

  // Nothing admitted. A blocked verdict outranks a retryable or an error
  // result: retrying cannot change it, and it is the one the reader must act on.
  const blocked = results.find((entry) => entry.result.status === "blocked");
  if (blocked !== undefined && blocked.result.status === "blocked") return blocked.result;
  const retry = results.find((entry) => entry.result.status === "retryable");
  if (retry !== undefined && retry.result.status === "retryable") return retry.result;
  const error = results.find((entry) => entry.result.status === "error");
  if (error !== undefined && error.result.status === "error") return error.result;
  return retryable("network", "No relay could be reached.");
}

/** Creates the owner-scoped WebSocket transport used by Evolu. */
export function createRelayTransport(
  appOwner: AppOwner,
  wsUrl: string = M1_RELAY_WS_URL
): OwnerWebSocketTransport {
  return createOwnerWebSocketTransport({
    url: RelayUrl.orThrow(wsUrl),
    ownerId: appOwner.id
  });
}
