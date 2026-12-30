/**
 * The confirmation sheet: the one place a device action is allowed to run.
 *
 * It takes a tool id and the arguments already gathered, says exactly what will
 * happen, and waits. Nothing is dispatched until the confirm control is pressed;
 * Cancel closes without asking the phone anything. After the run the sheet shows
 * what the OS confirmed — "Alarm set", "Opened in Messages" — and never claims
 * more, so a composer that opened is never described as a message that was sent.
 *
 * The failure state is per code, not per message: the port's message is
 * diagnostic. A permission refusal names the route through Settings and offers
 * no retry, because pressing the same control again cannot change it.
 */

import { useEffect, useRef, useState } from "react";
import { AlertCircle, AlertTriangle, Ban, CheckCircle2, Lock, XCircle } from "lucide-react";
import { DeviceActionError, type DeviceActionId, type DeviceActionsPort } from "@/ports/deviceActions";
import type { DeviceToolSpec } from "@/ports/deviceActionTools";
import type { Realm } from "@/platform/capabilities";
import { cn } from "@/utils/utils";
import { M1Button } from "@/m1/ui/M1Button";
import { M1Sheet } from "@/m1/ui/M1Sheet";
import {
  deviceActionDoneCopy,
  deviceActionErrorCopy,
  deviceActionLabel,
  deviceActionPromise,
  describeDeviceActionExtras,
  summariseDeviceAction,
  type DeviceActionArguments
} from "./deviceActionPresentation";
import { runDeviceAction, type DeviceActionRunResult } from "./deviceActionRun";

type Phase =
  | { readonly kind: "idle" }
  | { readonly kind: "running" }
  | { readonly kind: "done"; readonly title?: string; readonly detail?: string }
  | { readonly kind: "error"; readonly code: DeviceActionError["code"] };

/** How the sheet was left, for a host that wants to reopen its details. */
export type DeviceActionOutcome =
  | { readonly kind: "done" }
  | { readonly kind: "cancelled" }
  | { readonly kind: "error"; readonly code: DeviceActionError["code"] };

export interface DeviceActionSheetProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  tool: DeviceToolSpec;
  args?: DeviceActionArguments;
  port: DeviceActionsPort;
  /**
   * The realm the action runs on. Two mechanisms change what a sentence may
   * say: the alarm and the timer are the app's own on iOS.
   */
  realm: Realm;
  /** Fixture and test seam: stand in for the port call. */
  run?: (
    port: DeviceActionsPort,
    id: DeviceActionId,
    args: DeviceActionArguments,
    now: Date
  ) => Promise<DeviceActionRunResult>;
  now?: Date;
  /** Called once, however the sheet is closed, with what it left behind. */
  onFinish?: (outcome: DeviceActionOutcome) => void;
  /**
   * Fixture seam: press confirm on the first frame, so a capture shows the
   * state the flow actually produces rather than a hand-set one.
   */
  autoRun?: boolean;
}

/**
 * A detail row stacks its label over the value: these are paragraphs, links and
 * addresses, and a right-aligned value would rag the left edge of every line.
 */
const DETAIL_ROW = "flex flex-col gap-1 py-3";

export function DeviceActionSheet({
  open,
  onOpenChange,
  tool,
  args = {},
  port,
  realm,
  run = runDeviceAction,
  now = new Date(),
  onFinish,
  autoRun = false
}: DeviceActionSheetProps) {
  const [phase, setPhase] = useState<Phase>({ kind: "idle" });
  const wasOpen = useRef(open);
  const autoRan = useRef(false);
  const alive = useRef(true);
  const closeButtonRef = useRef<HTMLButtonElement>(null);
  /** The leading footer control: Cancel, Done or Close, per phase. */
  const footerLeadRef = useRef<HTMLButtonElement>(null);

  // A run can settle after the sheet's last frame was unmounted. Nothing it
  // says then belongs to a surface, so it is dropped rather than written.
  useEffect(
    () => () => {
      alive.current = false;
    },
    []
  );

  // Opening starts clean. The sheet holds its exit for one motion step, so the
  // panel stays mounted while it fades; a state carried into the next open
  // would show the previous action's result over a new one.
  useEffect(() => {
    if (open && !wasOpen.current) setPhase({ kind: "idle" });
    wasOpen.current = open;
  }, [open]);

  useEffect(() => {
    if (open) setPhase({ kind: "idle" });
  }, [open, tool.id]);

  const summary = summariseDeviceAction(tool, args, now);
  const extras = describeDeviceActionExtras(tool, args, now);

  async function confirm(): Promise<void> {
    if (phase.kind === "running") return;
    setPhase({ kind: "running" });
    try {
      const result = await run(port, tool.id, args, now);
      if (!alive.current) return;
      setPhase({ kind: "done", title: result.title, detail: result.detail });
    } catch (error) {
      if (!alive.current) return;
      setPhase({
        kind: "error",
        code: error instanceof DeviceActionError ? error.code : "failed"
      });
    }
  }

  /**
   * The control that had focus is replaced on every phase change — the confirm
   * button during the run, Cancel or Done after it. Focus moves to a real
   * control in the same dialog, so Escape and the Tab trap on the sheet's
   * overlay keep receiving keystrokes and Tab cannot walk into the chat behind
   * the modal. During the run the only enabled control is the header's close.
   */
  const phaseKey = phase.kind === "error" ? `error:${phase.code}` : phase.kind;
  const lastPhaseKey = useRef(phaseKey);
  useEffect(() => {
    if (lastPhaseKey.current === phaseKey) return;
    lastPhaseKey.current = phaseKey;
    if (phase.kind === "running") closeButtonRef.current?.focus();
    else footerLeadRef.current?.focus();
  }, [phase.kind, phaseKey]);

  /** How the sheet was left, reported once, before it closes. */
  function outcome(): DeviceActionOutcome {
    if (phase.kind === "done") return { kind: "done" };
    if (phase.kind === "error") return { kind: "error", code: phase.code };
    return { kind: "cancelled" };
  }

  function close(): void {
    onFinish?.(outcome());
    onOpenChange(false);
  }

  useEffect(() => {
    if (!autoRun || !open || autoRan.current) return;
    autoRan.current = true;
    void confirm();
    // The seam fires once per mount; `confirm` reads the current tool and args.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [autoRun, open]);

  const body = (() => {
    if (phase.kind === "running") {
      return (
        <div className="flex flex-col gap-2" role="status" aria-live="polite" data-testid="m1-device-action-running">
          <p className="text-m1-body font-medium leading-6 text-m1-ink">Asking the phone…</p>
          <p className="text-m1-xs leading-5 text-m1-ink-3">
            {summary === "" ? "The action is with the phone." : summary}
          </p>
        </div>
      );
    }

    if (phase.kind === "done") {
      const copy = deviceActionDoneCopy(tool.id, args, realm);
      const done = { title: phase.title ?? copy.title, detail: phase.detail ?? copy.detail };
      return (
        <div
          className="flex items-start gap-3"
          role="status"
          aria-live="polite"
          data-testid="m1-device-action-done"
          data-outcome="done"
        >
          <span
            aria-hidden="true"
            className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-m1-success-soft text-m1-success"
          >
            <CheckCircle2 className="h-4 w-4" strokeWidth={1.75} />
          </span>
          <div className="flex min-w-0 flex-col gap-1">
            <p className="text-m1-body font-medium leading-6 text-m1-ink">{done.title}</p>
            {done.detail === "" ? null : (
              <p className="text-m1-xs leading-5 text-m1-ink-2">{done.detail}</p>
            )}
          </div>
        </div>
      );
    }

    if (phase.kind === "error") {
      const copy = deviceActionErrorCopy(phase.code);
      const Icon =
        phase.code === "permission-denied"
          ? Lock
          : phase.code === "unavailable"
            ? Ban
            : phase.code === "invalid"
              ? AlertCircle
              : phase.code === "failed"
                ? AlertTriangle
                : XCircle;
      return (
        <div
          className="flex items-start gap-3"
          role="alert"
          data-testid="m1-device-action-error"
          data-code={phase.code}
        >
          <span
            aria-hidden="true"
            className={cn(
              "flex h-9 w-9 shrink-0 items-center justify-center rounded-full",
              copy.tone === "danger"
                ? "bg-m1-danger-soft text-m1-danger"
                : "bg-m1-surface-2 text-m1-ink-3"
            )}
          >
            <Icon className="h-4 w-4" strokeWidth={1.75} />
          </span>
          <div className="flex min-w-0 flex-col gap-1">
            <p className="text-m1-body font-medium leading-6 text-m1-ink">{copy.title}</p>
            <p className="text-m1-xs leading-5 text-m1-ink-2">{copy.detail}</p>
          </div>
        </div>
      );
    }

    return (
      <div className="flex flex-col gap-6" data-testid="m1-device-action-idle">
        {summary === "" ? null : (
          <p className="text-m1-body font-medium leading-6 text-m1-ink">{summary}</p>
        )}
        {extras.length > 0 ? (
          <dl className="flex flex-col divide-y divide-m1-line border-t border-m1-line pt-1">
            {extras.map((row) => (
              <div key={row.label} className={DETAIL_ROW}>
                <dt className="text-m1-xs leading-5 text-m1-ink-3">{row.label}</dt>
                <dd className="min-w-0 whitespace-pre-wrap break-words text-m1-sm font-medium leading-5 text-m1-ink">
                  {row.value}
                </dd>
              </div>
            ))}
          </dl>
        ) : null}
      </div>
    );
  })();

  const footer = (() => {
    if (phase.kind === "running") {
      return (
        <div className="flex items-center justify-end gap-2">
          <M1Button type="button" size="md" disabled aria-busy="true">
            Working…
          </M1Button>
        </div>
      );
    }

    if (phase.kind === "done") {
      return (
        <div className="flex items-center justify-end gap-2">
          <M1Button ref={footerLeadRef} type="button" size="md" onClick={close}>
            Done
          </M1Button>
        </div>
      );
    }

    if (phase.kind === "error") {
      const copy = deviceActionErrorCopy(phase.code);
      return (
        <div className="flex items-center justify-end gap-2">
          <M1Button
            ref={footerLeadRef}
            type="button"
            variant="secondary"
            size="md"
            onClick={close}
          >
            Close
          </M1Button>
          {copy.canRetry ? (
            <M1Button type="button" size="md" onClick={() => void confirm()}>
              Try again
            </M1Button>
          ) : null}
        </div>
      );
    }

    return (
      <div className="flex items-center justify-end gap-2">
        <M1Button ref={footerLeadRef} type="button" variant="secondary" size="md" onClick={close}>
          Cancel
        </M1Button>
        <M1Button type="button" size="md" onClick={() => void confirm()}>
          {deviceActionLabel(tool)}
        </M1Button>
      </div>
    );
  })();

  return (
    <M1Sheet
      open={open}
      onOpenChange={(next) => {
        if (!next) {
          close();
          return;
        }
        onOpenChange(true);
      }}
      side="center"
      width={480}
      title={tool.label}
      // Once the action is done the outcome owns the sheet; the sentence that
      // said what it would do would read as an instruction under a result.
      description={phase.kind === "done" ? undefined : deviceActionPromise(tool, realm)}
      testId="m1-device-action-sheet"
      closeButtonRef={closeButtonRef}
      footer={footer}
    >
      {body}
    </M1Sheet>
  );
}
