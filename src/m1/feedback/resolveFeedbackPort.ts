/**
 * Chooses the feedback transport for the running realm.
 *
 * A supplied port always wins so tests and previews can inject a fake. An
 * unsupported realm or a build with no window gets no port, which keeps the
 * feedback entry points hidden rather than offering a dead form.
 */

import { createNativeFeedbackClient } from "@/adapters/native/feedback";
import { createWebFeedbackClient } from "@/adapters/web/feedback";
import type { PlatformRealm } from "@/platform/platform";
import type { FeedbackPort } from "@/ports/feedback";

export interface ResolveFeedbackPortOptions {
  readonly supplied?: FeedbackPort;
  readonly realm: PlatformRealm;
  readonly nativeWebview: boolean;
  readonly hasWindow: boolean;
}

export function resolveFeedbackPort({
  supplied,
  realm,
  nativeWebview,
  hasWindow
}: ResolveFeedbackPortOptions): FeedbackPort | null {
  if (supplied) return supplied;
  if (realm === "unsupported") return null;
  if (nativeWebview) return createNativeFeedbackClient();
  if (!hasWindow) return null;
  return createWebFeedbackClient();
}
