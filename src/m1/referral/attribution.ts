import type { BillingClaimReferralResult, BillingPort } from "@/ports/billing";

export const REFERRAL_PARAM = "ref";
const REFERRAL_CODE = /^[A-Za-z0-9_-]{1,64}$/;

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) return true;
  }
  return false;
}

/** URL-safe, bounded, trimmed, and case-sensitive. */
export function parseReferralCode(raw: unknown): string | null {
  if (typeof raw !== "string" || hasControlChar(raw)) return null;
  const trimmed = raw.trim();
  return REFERRAL_CODE.test(trimmed) ? trimmed : null;
}

let pending: string | null = null;

/**
 * Memory-only pending referral code. It is never written to storage, logs, or
 * analytics; a reload drops it on purpose.
 */
export const pendingReferralCode = {
  store(raw: unknown): string | null {
    const code = parseReferralCode(raw);
    if (code !== null) pending = code;
    return code;
  },
  peek(): string | null {
    return pending;
  },
  clear(): void {
    pending = null;
  },
  consume(): string | null {
    const code = pending;
    pending = null;
    return code;
  }
};

function fragmentParams(hash: string): URLSearchParams | null {
  if (!hash.startsWith("#")) return null;
  const body = hash.slice(1);
  if (!body.includes("=")) return null;
  return new URLSearchParams(body);
}

/**
 * Reads a referral code from `?ref=` or `#ref=`, stores it in memory, and
 * removes the parameter from the address bar without adding a history entry.
 */
export function captureReferralCodeFromUrl(
  search: string,
  pathname: string,
  hash?: string
): string | null {
  const windowHash =
    typeof window !== "undefined" && typeof window.location?.hash === "string"
      ? window.location.hash
      : "";
  const locationHash = typeof (hash ?? windowHash) === "string" ? (hash ?? windowHash) : "";
  const searchText = typeof search === "string" ? search : "";
  const path = typeof pathname === "string" && pathname !== "" ? pathname : "/";
  const query = new URLSearchParams(searchText);
  const fragment = fragmentParams(locationHash);
  const queryHasRef = query.has(REFERRAL_PARAM);
  const fragmentHasRef = fragment?.has(REFERRAL_PARAM) ?? false;
  const captured =
    (queryHasRef ? parseReferralCode(query.get(REFERRAL_PARAM)) : null) ??
    (fragmentHasRef ? parseReferralCode(fragment?.get(REFERRAL_PARAM) ?? null) : null);

  if (queryHasRef || fragmentHasRef) {
    query.delete(REFERRAL_PARAM);
    let cleanHash = locationHash;
    if (fragmentHasRef && fragment !== null) {
      fragment.delete(REFERRAL_PARAM);
      const rest = fragment.toString();
      cleanHash = rest === "" ? "" : `#${rest}`;
    }
    const cleanQuery = queryHasRef ? query.toString() : searchText.replace(/^\?/, "");
    const cleanSearch = cleanQuery === "" ? "" : `?${cleanQuery}`;
    if (typeof window !== "undefined" && typeof window.history?.replaceState === "function") {
      try {
        window.history.replaceState(window.history.state, "", `${path}${cleanSearch}${cleanHash}`);
      } catch {
        // A sandboxed frame can refuse the rewrite; the code is already in memory.
      }
    }
  }

  if (captured !== null) pendingReferralCode.store(captured);
  return captured;
}

export type ReferralClaimOutcome =
  | { readonly kind: "none" }
  | { readonly kind: "invalid" }
  | { readonly kind: "applied" }
  | { readonly kind: "not_applied" }
  | { readonly kind: "unauthenticated" }
  | { readonly kind: "unavailable" };

export type ReferralClaimPort = Pick<BillingPort, "claimReferral"> | null | undefined;

async function claimCode(port: ReferralClaimPort, code: string): Promise<ReferralClaimOutcome> {
  if (typeof port?.claimReferral !== "function") return { kind: "unavailable" };
  let result: BillingClaimReferralResult;
  try {
    result = await port.claimReferral(code);
  } catch {
    return { kind: "unavailable" };
  }
  switch (result?.kind) {
    case "applied":
      return { kind: "applied" };
    case "not_applied":
      return { kind: "not_applied" };
    case "unauthenticated":
      return { kind: "unauthenticated" };
    case "unavailable":
      return { kind: "unavailable" };
    default:
      return { kind: "unavailable" };
  }
}

let inFlight: Promise<ReferralClaimOutcome> | null = null;

/**
 * Claims the pending code once. Terminal answers clear the pending code; a
 * network or unavailable answer preserves it for one manual retry.
 */
export function applyPendingReferral(port: ReferralClaimPort): Promise<ReferralClaimOutcome> {
  const code = pendingReferralCode.peek();
  if (code === null) return Promise.resolve({ kind: "none" });
  if (inFlight !== null) return inFlight;

  const run = claimCode(port, code).then((outcome) => {
    if (
      (outcome.kind === "applied" || outcome.kind === "not_applied") &&
      pendingReferralCode.peek() === code
    ) {
      pendingReferralCode.clear();
    }
    return outcome;
  });
  inFlight = run;
  run.then(
    () => {
      if (inFlight === run) inFlight = null;
    },
    () => {
      if (inFlight === run) inFlight = null;
    }
  );
  return run;
}

/** Claims a pasted code from the Plan page or a form; never blocks on parsing. */
export async function claimReferralFromInput(
  port: ReferralClaimPort,
  raw: unknown
): Promise<ReferralClaimOutcome> {
  const code = parseReferralCode(raw);
  if (code === null) return { kind: "invalid" };
  const outcome = await claimCode(port, code);
  if (outcome.kind === "applied" && pendingReferralCode.peek() === code) {
    pendingReferralCode.clear();
  }
  return outcome;
}
