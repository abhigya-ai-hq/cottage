import { useCallback, useEffect, useRef, useState } from "react";

export type M1CopyState = "idle" | "copied" | "error";

export interface UseM1CopyOptions {
  /** How long `copied` / `error` stays visible. Defaults to 1500ms. */
  timeoutMs?: number;
  /** Test seam; defaults to `navigator.clipboard.writeText` when available. */
  writeText?: (text: string) => Promise<void>;
}

export interface UseM1CopyResult {
  state: M1CopyState;
  copy(text: string): Promise<void>;
}

function defaultWriteText(text: string): Promise<void> {
  const clipboard = typeof navigator === "undefined" ? undefined : navigator.clipboard;
  if (clipboard === undefined || typeof clipboard.writeText !== "function") {
    return Promise.reject(new Error("Clipboard unavailable"));
  }
  return clipboard.writeText(text);
}

/**
 * One clipboard action with a short, self-clearing status. The hook never
 * throws and never logs the copied text; a missing clipboard is an ordinary
 * `error` state, so callers can render `Couldn't copy` instead of a dead
 * button.
 */
export function useM1Copy(options: UseM1CopyOptions = {}): UseM1CopyResult {
  const { timeoutMs = 1500, writeText } = options;
  const [state, setState] = useState<M1CopyState>("idle");
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const mountedRef = useRef(true);
  const requestRef = useRef(0);

  const clearTimer = useCallback(() => {
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      clearTimer();
    };
  }, [clearTimer]);

  const copy = useCallback(
    async (text: string) => {
      clearTimer();
      const request = requestRef.current + 1;
      requestRef.current = request;

      try {
        const write = writeText ?? defaultWriteText;
        await write(text);
        if (!mountedRef.current || request !== requestRef.current) return;
        setState("copied");
      } catch {
        if (!mountedRef.current || request !== requestRef.current) return;
        setState("error");
      }

      if (!mountedRef.current || request !== requestRef.current) return;
      timerRef.current = setTimeout(() => {
        timerRef.current = null;
        if (mountedRef.current && request === requestRef.current) setState("idle");
      }, timeoutMs);
    },
    [clearTimer, timeoutMs, writeText]
  );

  return { state, copy };
}
