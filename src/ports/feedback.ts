/**
 * Feedback port: one sheet collects bug reports, feature requests, and connector
 * requests, and a realm adapter sends them to `POST /api/feedback`.
 *
 * Adapters never throw for expected transport or HTTP failures; they return one
 * of the fixed result variants so the sheet can render fixed copy and never
 * echo a server body or transport message.
 */

export type FeedbackKind = "bug" | "feature" | "connector";
export type FeedbackPlatform = "web" | "desktop" | "ios" | "android";

export interface FeedbackInput {
  readonly kind: FeedbackKind;
  readonly title: string;
  readonly details: string;
  readonly platform: FeedbackPlatform;
  readonly appVersion: string;
}

export type FeedbackSubmitResult =
  | { readonly kind: "ok" }
  | { readonly kind: "unauthenticated" }
  | { readonly kind: "invalid" }
  | { readonly kind: "rate_limited" }
  | { readonly kind: "unavailable" }
  | { readonly kind: "network" }
  | { readonly kind: "unknown" };

export interface FeedbackPort {
  submit(input: FeedbackInput): Promise<FeedbackSubmitResult>;
}
