import { useEffect, useRef } from "react";
import { M1Button } from "../ui/M1Button";
import { formatCountdown } from "./format";
import {
  CODE_ALTERNATIVE_LABEL,
  QR_REVEAL_WARNING,
  QR_SHOW_LABEL,
  type PairMode,
  type PairRole
} from "./pairing";
import { QrCode } from "./qr";

const ACTION_CLASS =
  "rounded-m1-md border border-m1-line [background-color:hsl(var(--m1-surface-2))] px-3 text-m1-ink-2 hover:border-m1-line-strong hover:[background-color:hsl(var(--m1-surface))] hover:text-m1-ink";

export interface PresentCodeProps {
  readonly qrValue: string | null;
  readonly code: string | null;
  readonly expiresAt: string | null;
  readonly role: PairRole;
  readonly revealed: boolean;
  readonly pending?: boolean;
  readonly canSwitch: boolean;
  readonly switches: readonly { readonly mode: PairMode; readonly label: string }[];
  onReveal(): void;
  onHide(): void;
  onSwitch(mode: PairMode): void;
  onCancel(): void;
  readonly testId?: string;
}
export function PresentCode(props: PresentCodeProps) {
  const shown = props.revealed && props.qrValue !== null;
  const raw = props.code?.replace(/\D/g, "") ?? null;
  const code = raw !== null && raw.length === 6 ? `${raw.slice(0, 3)} ${raw.slice(3)}` : props.code;
  const hide = useRef(props.onHide);
  hide.current = props.onHide;
  const hidden = useRef(false);
  useEffect(() => {
    if (!shown || typeof document === "undefined") return;
    const doc = document;
    hidden.current = false;
    const onVisibility = (): void => {
      if (doc.visibilityState !== "hidden" || hidden.current) return;
      hidden.current = true;
      hide.current();
    };
    doc.addEventListener("visibilitychange", onVisibility);
    return () => doc.removeEventListener("visibilitychange", onVisibility);
  }, [shown]);
  const expiry =
    props.expiresAt === null
      ? null
      : `Expires in ${formatCountdown(Date.parse(props.expiresAt) - Date.now())}`;
  return (
    <section
      aria-label={props.role === "new" ? "Link this device" : "Link a device"}
      data-testid={props.testId ?? "m1-present-code"}
      className="flex flex-col items-center gap-3"
    >
      {shown ? (
        <>
          <p role="note" className="text-center text-m1-sm text-m1-warning">
            {QR_REVEAL_WARNING}
          </p>
          <QrCode
            value={props.qrValue as string}
            label="Link QR code"
            className="mx-auto h-56 w-56 bg-white p-2"
          />
          {code === null ? null : (
            <>
              <p className="m1-mono text-center text-m1-display tracking-[0.18em]">{code}</p>
              <p className="text-center text-m1-sm text-m1-ink-2">{CODE_ALTERNATIVE_LABEL}</p>
            </>
          )}
          {expiry === null ? null : <p className="text-center text-m1-sm">{expiry}</p>}
        </>
      ) : props.pending ? null : (
        <M1Button size="lg" className="w-full" onClick={props.onReveal}>
          {QR_SHOW_LABEL}
        </M1Button>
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
