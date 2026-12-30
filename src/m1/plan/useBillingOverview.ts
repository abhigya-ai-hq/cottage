import { useCallback, useEffect, useRef, useState } from "react";
import type { BillingOverview, BillingOverviewResult, BillingPort } from "@/ports/billing";

export type BillingLoadState =
  | { readonly status: "loading" }
  | { readonly status: "ready"; readonly overview: BillingOverview }
  | { readonly status: "unauthenticated" }
  | { readonly status: "network" }
  | { readonly status: "unknown" }
  | { readonly status: "unavailable" };

export interface BillingOverviewController {
  readonly state: BillingLoadState;
  /** Shows the loading state and fetches again. */
  readonly reload: () => void;
  /** Refetches without replacing the current surface with a loading state. */
  readonly refresh: () => Promise<BillingLoadState | null>;
  /** Applies an overview that is already known to be current. */
  readonly apply: (overview: BillingOverview) => void;
}

export interface BillingOverviewOptions {
  /**
   * Whether the surface can read billing right now. The shell turns this off
   * for signed-out visitors so no overview request is made before sign-in.
   */
  readonly enabled?: boolean;
}

function stateFromResult(result: BillingOverviewResult): BillingLoadState {
  switch (result.kind) {
    case "ok":
      return { status: "ready", overview: result.overview };
    case "unauthenticated":
      return { status: "unauthenticated" };
    case "network":
      return { status: "network" };
    default:
      return { status: "unknown" };
  }
}

/**
 * Loads the billing overview once for a surface and keeps it current across
 * retries and purchase refreshes. Request generations keep a slower earlier
 * response from overwriting a newer apply or refresh, and unmounting drops any
 * late result.
 */
export function useBillingOverview(
  billing?: BillingPort | null,
  options: BillingOverviewOptions = {}
): BillingOverviewController {
  const { enabled = true } = options;
  const active = billing !== null && billing !== undefined && enabled;
  const [state, setState] = useState<BillingLoadState>(
    active ? { status: "loading" } : { status: "unavailable" }
  );
  const [reloadKey, setReloadKey] = useState(0);
  const generationRef = useRef(0);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      generationRef.current += 1;
    };
  }, []);

  useEffect(() => {
    if (!active || billing === null || billing === undefined) {
      generationRef.current += 1;
      setState({ status: "unavailable" });
      return;
    }
    const generation = ++generationRef.current;
    setState({ status: "loading" });
    void billing
      .getOverview()
      .then((result) => {
        if (!mountedRef.current || generationRef.current !== generation) return;
        setState(stateFromResult(result));
      })
      .catch(() => {
        if (!mountedRef.current || generationRef.current !== generation) return;
        setState({ status: "unknown" });
      });
    return () => {
      if (generationRef.current === generation) generationRef.current += 1;
    };
  }, [active, billing, reloadKey]);

  const reload = useCallback(() => {
    setReloadKey((value) => value + 1);
  }, []);

  const refresh = useCallback(async (): Promise<BillingLoadState | null> => {
    if (!active || billing === null || billing === undefined) return null;
    const generation = ++generationRef.current;
    let next: BillingLoadState;
    try {
      const result = await billing.getOverview();
      next = stateFromResult(result);
    } catch {
      next = { status: "unknown" };
    }
    if (!mountedRef.current || generationRef.current !== generation) return null;
    setState(next);
    return next;
  }, [active, billing]);

  const apply = useCallback((overview: BillingOverview) => {
    generationRef.current += 1;
    setState({ status: "ready", overview });
  }, []);

  return { state, reload, refresh, apply };
}
