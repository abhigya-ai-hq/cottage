/**
 * Web feedback transport: same-origin, cookie-authenticated submission.
 *
 * Only the HTTP status picks a result variant. The response body is never read
 * or exposed, so a server error message cannot reach visible UI copy.
 */

import type { FeedbackInput, FeedbackPort, FeedbackSubmitResult } from "@/ports/feedback";

const FEEDBACK_PATH = "/api/feedback";

export function resultForFeedbackStatus(status: number): FeedbackSubmitResult {
  switch (status) {
    case 201:
      return { kind: "ok" };
    case 400:
    case 413:
      return { kind: "invalid" };
    case 401:
      return { kind: "unauthenticated" };
    case 403:
    case 503:
      return { kind: "unavailable" };
    case 429:
      return { kind: "rate_limited" };
    default:
      return { kind: "unknown" };
  }
}

export function createWebFeedbackClient(fetchImpl: typeof fetch = fetch): FeedbackPort {
  return {
    async submit(input: FeedbackInput): Promise<FeedbackSubmitResult> {
      let response: Response;
      try {
        response = await fetchImpl(FEEDBACK_PATH, {
          method: "POST",
          credentials: "same-origin",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(input)
        });
      } catch {
        return { kind: "network" };
      }
      return resultForFeedbackStatus(response.status);
    }
  };
}
