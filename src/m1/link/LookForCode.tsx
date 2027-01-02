import { useEffect, useId, useRef, useState } from "react";
import { M1Button } from "../ui/M1Button";
import type { CameraErrorCode } from "./camera";
import { formatSpokenCode } from "./format";
import type { PairMode, PairRole } from "./pairing";
export interface ScannerModule {
  readonly startQrScanner: (options: {
    readonly video: HTMLVideoElement;
    readonly onCode: (payload: string) => void;
  }) => Promise<{ stop(): void }>;
  readonly cameraErrorMessage: (code: CameraErrorCode) => string;
}
/**
 * Link action buttons fill softly on the paper plane: no dark outline, no
 * weight competing with the QR or the primary action.
 */
const ACTION_CLASS =
  "rounded-m1-md border border-m1-line [background-color:hsl(var(--m1-surface-2))] px-3 text-m1-ink-2 hover:border-m1-line-strong hover:[background-color:hsl(var(--m1-surface))] hover:text-m1-ink";

export type LoadScanner = () => Promise<ScannerModule>;
const loadCamera: LoadScanner = () => import("./camera");
export interface LookForCodeProps {
  readonly role: PairRole;
  readonly cameraError: string | null;
  readonly switches: readonly { readonly mode: PairMode; readonly label: string }[];
  readonly canSwitch: boolean;
  onScan(payload: string): void;
  onCode(code: string): void;
  onSwitch(mode: PairMode): void;
  onCancel(): void;
  readonly testId?: string;
  /** Type-only mode: no camera, a focused input, and a spoken-code hint. */
  readonly scan?: boolean;
  /** Test seam; production uses the dynamic import. */
  readonly loadScanner?: LoadScanner;
}
function cameraCode(error: unknown): CameraErrorCode {
  const code =
    typeof error === "object" && error !== null ? (error as { code?: unknown }).code : null;
  return code === "denied" || code === "unsupported" ? code : "unavailable";
}
function spaced(digits: string): string {
  return digits.length > 3 ? `${digits.slice(0, 3)} ${digits.slice(3)}` : digits;
}
export function LookForCode(props: LookForCodeProps) {
  const scan = props.scan ?? true;
  const [video, setVideo] = useState<HTMLVideoElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [digits, setDigits] = useState("");
  const id = useId();
  const scanRef = useRef(props.onScan);
  scanRef.current = props.onScan;
  const handled = useRef(false);
  const submitted = useRef<string | null>(null);
  const load = props.loadScanner ?? loadCamera;
  const submit = (next: string): void => {
    if (next.length !== 6 || submitted.current === next) return;
    submitted.current = next;
    props.onCode(next);
  };
  const change = (value: string): void => {
    const next = value.replace(/\D/g, "").slice(0, 6);
    setDigits(next);
    if (next.length < 6) submitted.current = null;
    else submit(next);
  };
  useEffect(() => {
    if (!scan) return;
    let cancelled = false;
    let stop: (() => void) | null = null;
    handled.current = false;
    void (async () => {
      let module: ScannerModule | null = null;
      try {
        if (cancelled || video === null) return;
        module = await load();
        const handle = await module.startQrScanner({
          video,
          onCode: (payload) => {
            if (handled.current) return;
            handled.current = true;
            stop?.();
            scanRef.current(payload);
          }
        });
        stop = handle.stop;
        if (cancelled || handled.current) handle.stop();
      } catch (error) {
        if (cancelled) return;
        setMessage(
          module === null
            ? "The camera could not be started. Type the 6-digit code instead."
            : module.cameraErrorMessage(cameraCode(error))
        );
      }
    })();
    return () => {
      cancelled = true;
      stop?.();
    };
  }, [load, scan, video]);
  useEffect(() => {
    if (scan) return;
    inputRef.current?.focus();
  }, [scan]);
  const error = scan ? (props.cameraError ?? message) : null;
  const hint =
    digits.length > 0
      ? formatSpokenCode("Link code", digits)
      : "Enter the 6-digit code shown on the other device.";
  return (
    <section
      aria-label={
        scan
          ? props.role === "new"
            ? "Scan to link this device"
            : "Scan to link a device"
          : "Type the code"
      }
      data-testid={props.testId ?? "m1-look-for-code"}
      className="flex flex-col gap-3"
    >
      {scan ? (
        <>
          <video
            ref={setVideo}
            muted
            playsInline
            aria-label="Camera preview"
            className="mx-auto h-56 w-56 rounded-m1-lg border border-m1-line-strong bg-black"
          />
          {error === null ? null : (
            <p id={`${id}-error`} role="alert" className="text-m1-sm text-m1-warning">
              {error}
            </p>
          )}
        </>
      ) : (
        <form
          className="flex flex-col gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            submit(digits);
          }}
        >
          <label htmlFor={`${id}-code`} className="text-m1-sm text-m1-ink">
            6-digit code
          </label>
          <input
            ref={inputRef}
            autoFocus
            id={`${id}-code`}
            value={spaced(digits)}
            inputMode="numeric"
            autoComplete="one-time-code"
            pattern="[0-9 ]*"
            aria-describedby={`${id}-hint`}
            className="m1-mono h-11 rounded-m1-md border border-m1-line-strong px-3 text-m1-title"
            onChange={(event) => change(event.target.value)}
          />
          <p id={`${id}-hint`} className="m1-sr-only">
            {hint}
          </p>
          <p className="text-m1-sm text-m1-ink-2">The code submits automatically at 6 digits.</p>
        </form>
      )}
      <div className="flex flex-wrap items-center justify-center gap-2">
        {props.canSwitch
          ? props.switches.map((option) => (
              <M1Button
                key={option.mode}
                variant="ghost"
                size="default"
                className={ACTION_CLASS}
                onClick={() => props.onSwitch(option.mode)}
              >
                {option.label}
              </M1Button>
            ))
          : null}
        <M1Button variant="ghost" size="default" className={ACTION_CLASS} onClick={props.onCancel}>
          Cancel
        </M1Button>
      </div>
    </section>
  );
}
