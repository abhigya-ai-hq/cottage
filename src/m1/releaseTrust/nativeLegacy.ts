/** Native legacy-pin import contract and trusted bootstrap helper. */
import type { Invoke } from "../../platform/invoke";
import { splitLegacyPinsForProxy, type TrustPinStore } from "../trustPin";

export const AGENT_IMPORT_LEGACY_PINS_COMMAND = "agent_import_legacy_pins";
export const AGENT_LEGACY_IMPORT_COMPLETE_COMMAND = "agent_legacy_import_complete";

export type LegacyPinImport = { readonly host: string; readonly digest: string };

const UNREADABLE_PINS = "The saved trust pin could not be read.";

/** Hands every browser legacy pin to native; native filters and stores core constraints. */
export async function importBrowserLegacyPins(
  invoke: Invoke,
  pins: readonly LegacyPinImport[],
  proxyUrl: string
): Promise<void> {
  await invoke(AGENT_IMPORT_LEGACY_PINS_COMMAND, {
    pins: pins.map(({ host, digest }) => ({ host, digest })),
    proxyUrl
  });
  await invoke(AGENT_LEGACY_IMPORT_COMPLETE_COMMAND, { proxyUrl });
}

/**
 * Trusted app bootstrap on Tauri: import browser legacy records and mark the
 * import complete before any core connection or native floor admission.
 * Unreadable browser legacy storage fails closed before any invoke.
 */
export async function bootstrapNativeLegacyPins(options: {
  readonly invoke: Invoke;
  readonly storage: TrustPinStore | null;
  readonly proxyUrl: string;
}): Promise<void> {
  const split = splitLegacyPinsForProxy(options.storage, options.proxyUrl);
  if (split.kind === "unreadable") throw new Error(UNREADABLE_PINS);
  await importBrowserLegacyPins(
    options.invoke,
    split.core.map(({ host, pin }) => ({ host, digest: pin.digest })),
    options.proxyUrl
  );
}
