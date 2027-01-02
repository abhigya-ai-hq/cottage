/**
 * Native store billing transport for iOS (StoreKit 2) and Android (Play
 * Billing). The platform plugin performs the store purchase and returns a
 * signed transaction (Apple JWS) or purchase token (Google Play). Only the
 * narrow Rust bridge forwards those credentials to the backend with the
 * keychain bearer; the webview never logs, stores, or echoes them.
 *
 * The overview body is parsed through the web adapter's allowlist so an
 * internal accounting field can never reach component state on either
 * transport. Every failure maps to a fixed kind, never backend or plugin text.
 */

import {
  type BillingCheckoutResult,
  type BillingCycle,
  type BillingOverviewResult,
  type BillingPaidPlanId,
  type BillingPort,
  type BillingPurchaseRequest,
  type BillingPurchaseResult,
  type BillingStoreOffer
} from "@/ports/billing";
import { defaultInvoke } from "@/platform/invoke";
import { parseBillingOverviewBody } from "@/adapters/web/billing";
import { createTeamBillingClient } from "./teamBilling";

export type NativeBillingInvoke = <T>(
  command: string,
  args?: Record<string, unknown>
) => Promise<T>;

export interface NativeBillingClientOptions {
  readonly platform: "ios" | "android";
  readonly invoke?: NativeBillingInvoke;
}

const OVERVIEW_COMMAND = "m1_billing_overview";
const STORE_LINK_COMMAND = "m1_billing_store_link";

const IOS_TRANSACTIONS_COMMAND = "plugin:iap|get_signed_transactions";
const IOS_PURCHASE_COMMAND = "plugin:iap|purchase";
const IOS_FINISH_COMMAND = "plugin:iap|finish_transaction";

const ANDROID_QUERY_COMMAND = "plugin:android-iap|query_purchases";
const ANDROID_PURCHASE_COMMAND = "plugin:android-iap|purchase";

const APPLE_PRODUCT_IDS: Readonly<
  Record<BillingPaidPlanId, Readonly<Record<BillingCycle, string>>>
> = {
  pro: {
    monthly: "ai.cottage.app.pro.monthly",
    yearly: "ai.cottage.app.pro.yearly"
  },
  max: {
    monthly: "ai.cottage.app.max.monthly",
    yearly: "ai.cottage.app.max.yearly"
  },
  ultra: {
    monthly: "ai.cottage.app.ultra.monthly",
    yearly: "ai.cottage.app.ultra.yearly"
  }
};

const GOOGLE_PRODUCT_IDS: Readonly<
  Record<BillingPaidPlanId, Readonly<Record<BillingCycle, string>>>
> = {
  pro: { monthly: "cottage_pro_monthly", yearly: "cottage_pro_yearly" },
  max: { monthly: "cottage_max_monthly", yearly: "cottage_max_yearly" },
  ultra: { monthly: "cottage_ultra_monthly", yearly: "cottage_ultra_yearly" }
};

const APPLE_KNOWN_PRODUCTS: ReadonlySet<string> = new Set([
  APPLE_PRODUCT_IDS.pro.monthly,
  APPLE_PRODUCT_IDS.pro.yearly,
  APPLE_PRODUCT_IDS.max.monthly,
  APPLE_PRODUCT_IDS.max.yearly,
  APPLE_PRODUCT_IDS.ultra.monthly,
  APPLE_PRODUCT_IDS.ultra.yearly
]);

const GOOGLE_KNOWN_PRODUCTS: ReadonlySet<string> = new Set([
  GOOGLE_PRODUCT_IDS.pro.monthly,
  GOOGLE_PRODUCT_IDS.pro.yearly,
  GOOGLE_PRODUCT_IDS.max.monthly,
  GOOGLE_PRODUCT_IDS.max.yearly,
  GOOGLE_PRODUCT_IDS.ultra.monthly,
  GOOGLE_PRODUCT_IDS.ultra.yearly
]);

type FailureKind = Exclude<BillingPurchaseResult["kind"], "ok" | "pending" | "cancelled">;

interface FetchReply {
  readonly status: number;
  readonly body: string;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim() !== "" ? value : null;
}

function isPaidPlanId(value: unknown): value is BillingPaidPlanId {
  return value === "pro" || value === "max" || value === "ultra";
}

function isCycle(value: unknown): value is BillingCycle {
  return value === "monthly" || value === "yearly";
}

/**
 * Tauri rejects with a code string, or a plugin may reject with an object that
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

/** Plugin rejection codes. Stored message text is never inspected. */
function pluginErrorKind(error: unknown): FailureKind {
  switch (errorCode(error)) {
    case "network":
      return "network";
    case "signed-out":
    case "unauthorized":
      return "unauthenticated";
    case "product-unavailable":
    case "unavailable":
    case "purchase-failed":
    case "purchase-in-progress":
      return "unavailable";
    case "invalid":
    case "invalid_request":
    case "invalid-request":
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

function storeReplyFailure(status: number): FailureKind {
  if (status === 409) return "already-subscribed";
  if (status === 401) return "unauthenticated";
  if (status === 400) return "invalid";
  if (status === 503 || (status >= 500 && status <= 599)) return "unavailable";
  return "unknown";
}

/** RFC 4122 version 4 UUID, or null when the runtime has no crypto source. */
function uuidV4(): string | null {
  const source = typeof globalThis === "undefined" ? undefined : globalThis.crypto;
  if (source === undefined || source === null) return null;
  if (typeof source.randomUUID === "function") {
    try {
      return source.randomUUID();
    } catch {
      // Fall through to getRandomValues when randomUUID is unavailable here.
    }
  }
  if (typeof source.getRandomValues !== "function") return null;
  const bytes = new Uint8Array(16);
  try {
    source.getRandomValues(bytes);
  } catch {
    return null;
  }
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x40;
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    hex.slice(12, 16),
    hex.slice(16, 20),
    hex.slice(20)
  ].join("-");
}

const lazyDefaultInvoke: NativeBillingInvoke = async <T>(
  command: string,
  args?: Record<string, unknown>
): Promise<T> => (await defaultInvoke(command, args ?? {})) as T;

export function createNativeBillingClient(options: NativeBillingClientOptions): BillingPort {
  const invoke: NativeBillingInvoke = options.invoke ?? lazyDefaultInvoke;
  const platform = options.platform;
  let restoreAttempted = false;

  async function linkStorePurchase(
    channel: "app_store" | "google_play",
    productId: string,
    credential: string
  ): Promise<BillingPurchaseResult> {
    let reply: FetchReply | null;
    try {
      reply = parseFetchReply(
        await invoke<unknown>(STORE_LINK_COMMAND, {
          request: { channel, productId, credential }
        })
      );
    } catch (error) {
      return { kind: rustErrorKind(error) };
    }
    if (reply === null) return { kind: "unknown" };
    if (reply.status === 200) return { kind: "ok" };
    return { kind: storeReplyFailure(reply.status) };
  }

  async function restoreIos(): Promise<void> {
    let response: unknown;
    try {
      response = await invoke<unknown>(IOS_TRANSACTIONS_COMMAND, undefined);
    } catch {
      return;
    }
    const record = asRecord(response);
    if (record === null || !Array.isArray(record.transactions)) return;
    for (const entry of record.transactions) {
      const transaction = asRecord(entry);
      if (transaction === null) continue;
      const productId = nonEmptyString(transaction.productId);
      const jws = nonEmptyString(transaction.jws);
      const transactionId = nonEmptyString(transaction.transactionId);
      if (productId === null || jws === null || transactionId === null) continue;
      if (!APPLE_KNOWN_PRODUCTS.has(productId)) continue;
      const linked = await linkStorePurchase("app_store", productId, jws);
      if (linked.kind !== "ok") continue;
      try {
        await invoke<unknown>(IOS_FINISH_COMMAND, { transactionId });
      } catch {
        // The server acknowledged the purchase; finish can be retried later.
      }
    }
  }

  async function restoreAndroid(): Promise<void> {
    let response: unknown;
    try {
      response = await invoke<unknown>(ANDROID_QUERY_COMMAND, {});
    } catch {
      return;
    }
    const record = asRecord(response);
    if (record === null || !Array.isArray(record.purchases)) return;
    for (const entry of record.purchases) {
      const purchase = asRecord(entry);
      if (purchase === null) continue;
      if (purchase.purchaseState !== "purchased") continue;
      const productId = nonEmptyString(purchase.productId);
      const purchaseToken = nonEmptyString(purchase.purchaseToken);
      if (productId === null || purchaseToken === null) continue;
      if (!GOOGLE_KNOWN_PRODUCTS.has(productId)) continue;
      await linkStorePurchase("google_play", productId, purchaseToken);
    }
  }

  async function purchaseIos(productId: string): Promise<BillingPurchaseResult> {
    const appAccountToken = uuidV4();
    if (appAccountToken === null) return { kind: "invalid" };
    let response: unknown;
    try {
      response = await invoke<unknown>(IOS_PURCHASE_COMMAND, { productId, appAccountToken });
    } catch (error) {
      return { kind: pluginErrorKind(error) };
    }
    const record = asRecord(response);
    if (record === null) return { kind: "unknown" };
    if (record.status === "pending") return { kind: "pending" };
    if (record.status === "cancelled") return { kind: "cancelled" };
    if (record.status !== "success") return { kind: "unknown" };
    const transaction = asRecord(record.transaction);
    if (transaction === null) return { kind: "unknown" };
    const jws = nonEmptyString(transaction.jws);
    const transactionId = nonEmptyString(transaction.transactionId);
    if (jws === null || transactionId === null) return { kind: "unknown" };
    const linkedProductId = nonEmptyString(transaction.productId) ?? productId;
    const linked = await linkStorePurchase("app_store", linkedProductId, jws);
    if (linked.kind !== "ok") return linked;
    try {
      await invoke<unknown>(IOS_FINISH_COMMAND, { transactionId });
    } catch {
      // The purchase is confirmed server-side; the finish retries on restore.
    }
    return { kind: "ok" };
  }

  async function purchaseAndroid(productId: string): Promise<BillingPurchaseResult> {
    let response: unknown;
    try {
      response = await invoke<unknown>(ANDROID_PURCHASE_COMMAND, { productId });
    } catch (error) {
      return { kind: pluginErrorKind(error) };
    }
    const record = asRecord(response);
    if (record === null) return { kind: "unknown" };
    if (record.status === "pending") return { kind: "pending" };
    if (record.status === "cancelled") return { kind: "cancelled" };
    if (record.status !== "success") return { kind: "unknown" };
    const purchaseToken = nonEmptyString(record.purchaseToken);
    if (purchaseToken === null) return { kind: "unknown" };
    const linkedProductId = nonEmptyString(record.productId) ?? productId;
    return linkStorePurchase("google_play", linkedProductId, purchaseToken);
  }

  return {
    team: createTeamBillingClient(invoke),

    async getOverview(): Promise<BillingOverviewResult> {
      if (!restoreAttempted) {
        restoreAttempted = true;
        if (platform === "ios") {
          await restoreIos();
        } else {
          await restoreAndroid();
        }
      }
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

    async checkout(): Promise<BillingCheckoutResult> {
      return { kind: "unavailable" };
    },

    /**
     * The installed iOS plugin's `get_products` command omits intro-offer
     * eligibility, and the Android plugin only exposes purchase/query with no
     * product-detail or offer eligibility command. Keep the phone surface
     * neutral until the native plugins can return local StoreKit/Play offer
     * metadata; never infer trial eligibility from the backend overview.
     */
    async getStoreOffer(): Promise<BillingStoreOffer | null> {
      return null;
    },

    async purchase(request: BillingPurchaseRequest): Promise<BillingPurchaseResult> {
      const candidate: { readonly plan?: unknown; readonly cycle?: unknown } = request ?? {};
      const plan = candidate.plan;
      const cycle = candidate.cycle;
      if (!isPaidPlanId(plan) || !isCycle(cycle)) return { kind: "invalid" };
      if (platform === "ios") {
        return purchaseIos(APPLE_PRODUCT_IDS[plan][cycle]);
      }
      return purchaseAndroid(GOOGLE_PRODUCT_IDS[plan][cycle]);
    }
  };
}
