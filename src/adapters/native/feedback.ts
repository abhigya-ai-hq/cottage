/**
 * Native feedback adapter: one narrow Tauri command carries the report, and
 * Rust attaches the keychain bearer token. Only the HTTP status comes back;
 * error codes are mapped to fixed result variants and raw text never reaches
 * UI copy.
 */

import { defaultInvoke, type Invoke } from "@/platform/invoke";
import { resultForFeedbackStatus } from "@/adapters/web/feedback";
import type { FeedbackInput, FeedbackPort, FeedbackSubmitResult } from "@/ports/feedback";

export const FEEDBACK_SUBMIT_COMMAND = "m1_feedback_submit";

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

function errorResult(error: unknown): FeedbackSubmitResult {
  switch (errorCode(error)) {
    case "signed-out":
    case "unauthorized":
      return { kind: "unauthenticated" };
    case "invalid":
      return { kind: "invalid" };
    case "unavailable":
      return { kind: "unavailable" };
    case "network":
      return { kind: "network" };
    default:
      return { kind: "unknown" };
  }
}

export function createNativeFeedbackClient(invoke: Invoke = defaultInvoke): FeedbackPort {
  return {
    async submit(input: FeedbackInput): Promise<FeedbackSubmitResult> {
      let reply: unknown;
      try {
        reply = await invoke(FEEDBACK_SUBMIT_COMMAND, { request: input });
      } catch (error) {
        return errorResult(error);
      }
      if (typeof reply !== "number" || !Number.isFinite(reply)) return { kind: "unknown" };
      return resultForFeedbackStatus(reply);
    }
  };
}
