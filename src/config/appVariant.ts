import { APP_ORIGIN } from "./domains";

export type AppVariant = "production" | "dev";

export function parseAppVariant(value: unknown): AppVariant {
  if (value === undefined || value === "production") return "production";
  throw new Error("Unsupported app variant");
}

export function currentAppVariant(): AppVariant {
  return parseAppVariant(import.meta.env.VITE_APP_VARIANT);
}

export function nativeCallbackScheme(_variant?: AppVariant): string {
  void _variant;
  return "ai.cottage.app";
}

export function nativeAuthOrigin(_variant?: AppVariant, _devOrigin?: unknown): string {
  void _variant;
  void _devOrigin;
  return APP_ORIGIN;
}

/**
 * Dev variants were an upstream distribution mechanism. Cottage ships a single
 * production identity, so only the production variant is accepted.
 */
export function hostedNativeAppVariant(
  value: unknown,
  _origin: string,
  _apiOrigin: string
): AppVariant {
  void _origin;
  void _apiOrigin;
  return parseAppVariant(value);
}
