/**
 * Desktop billing transport for the Tauri shell.
 *
 * Overview and checkout use the narrow Rust bridge with the keychain bearer;
 * the webview never sees the session token. Checkout opens the static
 * checkout page in the user's system browser and listens for the bounded
 * loopback return event. The callback is only a navigation signal: the signed
 * webhook remains the source of entitlement. Every failure maps to a fixed
 * kind, never backend or transport text.
 */

import {
  type BillingCheckoutRequest,
  type BillingCheckoutResult,
  type BillingOverviewResult,
  type BillingPort,
  type BillingRazorpayOpenOptions
} from "@/ports/billing";
import { defaultInvoke } from "@/platform/invoke";
import {
  parseBillingCheckoutReply,
  parseBillingCheckoutRequest,
  parseBillingOverviewBody
} from "@/adapters/web/billing";
import { createTeamBillingClient } from "./teamBilling";

export type DesktopBillingInvoke = <T>(
  command: string,
  args?: Record<string, unknown>
) => Promise<T>;

export interface DesktopBillingEvent {
  readonly payload: unknown;
}

export type DesktopBillingListen = (
  event: string,
  handler: (event: DesktopBillingEvent) => void
) => Promise<() => void>;

export interface DesktopBillingClientOptions {
  readonly invoke?: DesktopBillingInvoke;
  readonly listen?: DesktopBillingListen;
}

const OVERVIEW_COMMAND = "m1_billing_overview";
const CHECKOUT_COMMAND = "m1_billing_checkout";
const OPEN_CHECKOUT_COMMAND = "m1_billing_open_checkout";
export const BILLING_CHECKOUT_RETURN_EVENT = "billing-checkout-return";

const BOUNDED_ID = /^[A-Za-z0-9_-]{1,128}$/;

type FailureKind = Exclude<BillingCheckoutResult["kind"], "ok">;

interface FetchReply {
  readonly status: number;
  readonly body: string;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/**
 * Tauri rejects with a code string, or a bridge may reject with an object that
 * carries one. A message is never used: only a `code` field is trusted.
 */
function errorCode(error: unknown): string | null {
  if (typeof error === "string") return error;
  const record = asRecord(error);
  return record !== null && typeof record.code === "string" ? record.code : null;
}

/** Rust bridge error codes. Anything unlisted is deliberately opaque. */
function rustErrorKind(error: unknown): FailureKind {
  switch (errorCode(error)) {
    case "network":
      return "network";
    case "signed-out":
    case "unauthorized":
      return "unauthenticated";
    case "unavailable":
      return "unavailable";
    case "invalid":
      return "invalid";
    default:
      return "unknown";
  }
}

function overviewFromRustError(error: unknown): BillingOverviewResult {
  switch (rustErrorKind(error)) {
    case "network":
      return { kind: "network" };
    case "unauthenticated":
      return { kind: "unauthenticated" };
    default:
      return { kind: "unknown" };
  }
}

function parseFetchReply(value: unknown): FetchReply | null {
  const record = asRecord(value);
  if (record === null) return null;
  const { status, body } = record;
  if (
    typeof status !== "number" ||
    !Number.isInteger(status) ||
    status < 100 ||
    status > 599 ||
    typeof body !== "string"
  ) {
    return null;
  }
  return { status, body };
}

function statusOnlyCheckoutFailure(status: number): FailureKind | null {
  if (status === 409) return "already-subscribed";
  if (status === 401) return "unauthenticated";
  if (status === 400) return "invalid";
  if (status === 503) return "unavailable";
  return null;
}

const lazyDefaultInvoke: DesktopBillingInvoke = async <T,>(
  command: string,
  args?: Record<string, unknown>
): Promise<T> => (await defaultInvoke(command, args ?? {})) as T;

const lazyDefaultListen: DesktopBillingListen = async (event, handler) => {
  const api = await import("@tauri-apps/api/event");
  return api.listen(event, handler);
};

export function createDesktopBillingClient(
  options: DesktopBillingClientOptions = {}
): BillingPort {
  const invoke: DesktopBillingInvoke = options.invoke ?? lazyDefaultInvoke;
  const listen: DesktopBillingListen = options.listen ?? lazyDefaultListen;

  return {
    externalCheckout: true,
    team: createTeamBillingClient(invoke),

    async getOverview(): Promise<BillingOverviewResult> {
      let reply: FetchReply | null;
      try {
        reply = parseFetchReply(await invoke<unknown>(OVERVIEW_COMMAND));
      } catch (error) {
        return overviewFromRustError(error);
      }
      if (reply === null) return { kind: "unknown" };
      if (reply.status === 200) {
        const overview = parseBillingOverviewBody(reply.body);
        return overview === null ? { kind: "unknown" } : { kind: "ok", overview };
      }
      if (reply.status === 401) return { kind: "unauthenticated" };
      return { kind: "unknown" };
    },

    async checkout(request: BillingCheckoutRequest): Promise<BillingCheckoutResult> {
      const safe = parseBillingCheckoutRequest(request);
      if (safe === null) return { kind: "invalid" };
      let reply: FetchReply | null;
      try {
        reply = parseFetchReply(
          await invoke<unknown>(CHECKOUT_COMMAND, {
            request: { plan: safe.plan, cycle: safe.cycle, currency: safe.currency }
          })
        );
      } catch (error) {
        return { kind: rustErrorKind(error) };
      }
      if (reply === null) return { kind: "unknown" };
      const parsed = parseBillingCheckoutReply(reply.status, reply.body);
      if (parsed.kind !== "unknown") return parsed;
      const fallback = statusOnlyCheckoutFailure(reply.status);
      if (fallback !== null) return { kind: fallback };
      return parsed;
    },

    async openRazorpayCheckout(checkout: BillingRazorpayOpenOptions): Promise<boolean> {
      if (!BOUNDED_ID.test(checkout.keyId) || !BOUNDED_ID.test(checkout.subscriptionId)) {
        return false;
      }

      let unlisten: (() => void) | null = null;
      let cleaned = false;
      let handled = false;

      const cleanup = () => {
        if (cleaned) return;
        cleaned = true;
        if (unlisten !== null) {
          try {
            unlisten();
          } catch {
            // Listener already gone; nothing else to release.
          }
          unlisten = null;
        }
      };

      const settle = (outcome: "success" | "dismissed") => {
        if (handled) return;
        handled = true;
        cleanup();
        if (outcome === "success") {
          checkout.onSuccess();
        } else {
          checkout.onDismiss();
        }
      };

      let registered: (() => void) | null;
      try {
        const raw = await listen(BILLING_CHECKOUT_RETURN_EVENT, (event) => {
          const payload = asRecord(event.payload);
          if (payload === null || payload.subscriptionId !== checkout.subscriptionId) return;
          if (payload.outcome === "success") {
            settle("success");
          } else if (payload.outcome === "dismissed") {
            settle("dismissed");
          }
        });
        registered = typeof raw === "function" ? raw : () => {};
      } catch {
        return false;
      }
      if (handled) {
        try {
          registered();
        } catch {
          // The event already arrived before listen resolved; release it once.
        }
        return true;
      }
      unlisten = registered;

      try {
        await invoke<unknown>(OPEN_CHECKOUT_COMMAND, {
          keyId: checkout.keyId,
          subscriptionId: checkout.subscriptionId,
          description: checkout.description
        });
      } catch {
        if (!handled) {
          handled = true;
          cleanup();
        }
        return false;
      }
      return true;
    }
  };
}
