import { useCallback, useEffect, useRef, useState } from "react";

export interface M1Confirm {
  /** True while the small-win confirmation is showing. */
  readonly confirmed: boolean;
  /** Show the confirmation and restart its settle timer. */
  readonly confirm: () => void;
  /** Clear the confirmation now and cancel its timer. */
  readonly reset: () => void;
}

/**
 * A small win — copied, saved, connected, approved — holds its confirmation
 * mark for one short beat, then settles back. Confirming again restarts the
 * beat; unmounting cancels it.
 */
export function useM1Confirm(durationMs = 1500): M1Confirm {
  const [confirmed, setConfirmed] = useState(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const clear = useCallback(() => {
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  const confirm = useCallback(() => {
    clear();
    setConfirmed(true);
    timerRef.current = setTimeout(() => {
      timerRef.current = null;
      setConfirmed(false);
    }, durationMs);
  }, [clear, durationMs]);

  const reset = useCallback(() => {
    clear();
    setConfirmed(false);
  }, [clear]);

  useEffect(() => clear, [clear]);

  return { confirmed, confirm, reset };
}
