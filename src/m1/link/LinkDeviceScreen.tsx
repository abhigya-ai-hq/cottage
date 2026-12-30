/**
 * New-device screen: this device has no Account Secret yet.
 *
 * It runs the shared v2 pairing hook, so it can show or look. A device that
 * can scan looks first; otherwise it shows. The current device
 * seals and sends the Account Secret after mutual confirmation; this screen
 * stores it after the typed five-word check, or automatically on the QR path.
 * It never runs the old session-first flow and never shows a second phrase.
 */

import { useEffect, useRef, useState } from "react";
import {
  AlertTriangle,
  CheckCircle2,
  KeyRound,
  Loader2,
  RefreshCw
} from "lucide-react";
import { M1Button } from "../ui/M1Button";
import type { LinkClient } from "./client";
import { isScanCapableDevice } from "./deviceClass";
import { LookForCode } from "./LookForCode";
import { defaultPairMode, pairInstructions, pairSwitchOptions } from "./pairing";
import type { LinkMode } from "./protocol";
import { PresentCode } from "./PresentCode";
import { usePairing, type PairStep } from "./usePairing";

export interface LinkDeviceScreenProps {
  readonly client: LinkClient;
  readonly onLinked: (accountSecret: Uint8Array) => Promise<void> | void;
  readonly onCancel: () => void;
  readonly onUseRecoveryKey?: () => void;
  readonly scanCapable?: boolean;
  readonly now?: () => number;
}

const SWITCHABLE = ["idle", "creating", "present", "scan", "type"];
const PRESENT_STEPS = ["creating", "present", "waiting"];

/**
 * The five-word check belongs to the typed path only, and only while the
 * handshake is confirming. Exported so the gate is unit-tested directly.
 */
// eslint-disable-next-line react-refresh/only-export-components
export function wordsVisible(
  sessionMode: LinkMode | null,
  words: string | null,
  step: PairStep
): boolean {
  return sessionMode === "code" && words !== null && (step === "verify" || step === "storing");
}

function linkFailure(error: unknown): string {
  const code =
    typeof error === "object" && error !== null && "code" in error
      ? (error as { code?: unknown }).code
      : null;
  return code === "exists"
    ? "This device is already set up for your account. Reload the page to continue."
    : "This device couldn't finish the link. Try again.";
}

function Status(props: { readonly children: string }) {
  return (
    <p role="status" className="flex items-center gap-2 text-m1-body text-m1-ink">
      <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
      {props.children}
    </p>
  );
}

export function LinkDeviceScreen(props: LinkDeviceScreenProps) {
  const scanCapable = props.scanCapable ?? isScanCapableDevice();
  const [linkError, setLinkError] = useState<string | null>(null);
  const pairing = usePairing({
    role: "new",
    client: props.client,
    scanCapable,
    now: props.now,
    onGuestLinked: async (secret) => {
      try {
        await props.onLinked(secret);
      } catch (error) {
        setLinkError(linkFailure(error));
        throw error;
      }
    }
  });
  const started = useRef(false);
  useEffect(() => {
    if (started.current) return;
    started.current = true;
    pairing.start(defaultPairMode("new", scanCapable));
  }, [pairing, scanCapable]);

  const { mode, step, handshake, words } = pairing;
  const instructions = pairInstructions({ role: "new", mode });
  const switches = pairSwitchOptions({ role: "new", mode, scanCapable });
  const canSwitch = !handshake.peerJoined && SWITCHABLE.includes(step);
  const restart = (): void => {
    setLinkError(null);
    pairing.start(mode);
  };
  const cancelAndClose = (): void => {
    setLinkError(null);
    pairing.cancel();
    props.onCancel();
  };
  const linkFailed =
    step === "error" || (step === "storing" && (linkError !== null || pairing.error !== null));
  const showWords = wordsVisible(handshake.sessionMode, words, step) && !linkFailed;
  const panelStep = mode === "present" ? PRESENT_STEPS.includes(step) : step === mode;
  const showPanel = panelStep && !linkFailed;

  return (
    <section
      aria-labelledby="m1-link-device-title"
      data-testid="m1-link-device"
      className="mx-auto flex w-full max-w-2xl flex-col gap-6 rounded-m1-lg border border-m1-line bg-m1-surface p-4 text-m1-ink sm:p-6"
    >
      <div className="flex flex-col gap-2">
        <h2
          id="m1-link-device-title"
          className="text-m1-title font-semibold leading-[1.375rem] text-m1-ink"
        >
          {instructions.title}
        </h2>
        <p className="text-m1-body leading-relaxed text-m1-ink">{instructions.line}</p>
      </div>

      {step === "joining" || step === "waiting" ? (
        <Status>Waiting for your other device…</Status>
      ) : null}
      {step === "creating" ? <Status>Creating a link code…</Status> : null}
      {step === "sending" ? <Status>Sending your threads…</Status> : null}

      {showPanel ? (
        mode === "present" ? (
          <PresentCode
            qrValue={pairing.qrValue}
            code={pairing.code}
            expiresAt={pairing.expiresAt}
            role="new"
            revealed={pairing.revealed}
            canSwitch={canSwitch}
            switches={switches}
            onReveal={() => void pairing.revealQr()}
            onHide={pairing.hideQr}
            pending={step === "creating"}
            onSwitch={pairing.setMode}
            onCancel={cancelAndClose}
          />
        ) : (
          <LookForCode
            role="new"
            cameraError={null}
            switches={switches}
            canSwitch={canSwitch}
            scan={mode === "scan"}
            onScan={(payload) => void pairing.acceptScan(payload)}
            onCode={(digits) => void pairing.submitCode(digits)}
            onSwitch={pairing.setMode}
            onCancel={cancelAndClose}
          />
        )
      ) : null}

      {showWords ? (
        <div className="flex flex-col gap-3 rounded-m1-md border border-m1-line bg-m1-surface-2 p-4">
          <h3 className="text-m1-title font-semibold text-m1-ink">Do these words match?</h3>
          <p
            data-testid="m1-link-words"
            className="m1-mono break-words text-m1-body font-semibold leading-7 tracking-wide text-m1-ink"
          >
            {words}
          </p>
          {handshake.host ? (
            <M1Button size="lg" onClick={pairing.confirmSend}>
              They match
            </M1Button>
          ) : step === "storing" ? (
            <M1Button size="lg" onClick={pairing.confirmStore}>
              They match
            </M1Button>
          ) : (
            <Status>Waiting for your threads…</Status>
          )}
          <div className="flex flex-wrap gap-2">
            <M1Button variant="ghost" size="default" onClick={cancelAndClose}>
              They don't match
            </M1Button>
          </div>
        </div>
      ) : null}

      {step === "sent" || step === "doneHost" ? (
        <div
          role="status"
          className="flex flex-col gap-2 rounded-m1-md border border-m1-line bg-m1-surface-2 p-4"
        >
          <p className="flex items-center gap-2 text-m1-body font-semibold text-m1-ink">
            <CheckCircle2 className="h-4 w-4 text-m1-success" aria-hidden="true" />
            Linked.
          </p>
        </div>
      ) : null}

      {step === "doneGuest" ? (
        <div
          role="status"
          className="flex flex-col gap-2 rounded-m1-md border border-m1-line bg-m1-surface-2 p-4"
        >
          <p className="flex items-center gap-2 text-m1-body font-semibold text-m1-ink">
            <CheckCircle2 className="h-4 w-4 text-m1-success" aria-hidden="true" />
            You're in. Your threads will appear in a moment.
          </p>
        </div>
      ) : null}

      {step === "expired" ? (
        <div
          role="alert"
          className="flex flex-col gap-4 rounded-m1-md border border-m1-line bg-m1-surface-2 p-4"
        >
          <p className="flex items-center gap-2 text-m1-body font-semibold text-m1-ink">
            <AlertTriangle className="h-4 w-4 text-m1-warning" aria-hidden="true" />
            That code expired.
          </p>
          <div className="flex flex-wrap items-center gap-2">
            <M1Button size="lg" onClick={restart}>
              <RefreshCw className="h-4 w-4" aria-hidden="true" />
              Try again
            </M1Button>
            {props.onUseRecoveryKey === undefined ? null : (
              <M1Button variant="ghost" size="default" onClick={props.onUseRecoveryKey}>
                <KeyRound className="h-4 w-4" aria-hidden="true" />
                Use recovery key
              </M1Button>
            )}
            <M1Button variant="ghost" size="default" onClick={cancelAndClose}>
              Cancel
            </M1Button>
          </div>
        </div>
      ) : null}

      {linkFailed ? (
        <div
          role="alert"
          className="flex flex-col gap-4 rounded-m1-md border border-m1-danger bg-m1-danger-soft p-4"
        >
          <p className="flex items-center gap-2 text-m1-body font-semibold text-m1-danger">
            <AlertTriangle className="h-4 w-4" aria-hidden="true" />
            {linkError ?? pairing.error ?? "We couldn't confirm the link. Try again."}
          </p>
          <div className="flex flex-wrap items-center gap-2">
            <M1Button size="lg" onClick={restart}>
              <RefreshCw className="h-4 w-4" aria-hidden="true" />
              Try again
            </M1Button>
            <M1Button variant="ghost" size="default" onClick={cancelAndClose}>
              Cancel
            </M1Button>
            {props.onUseRecoveryKey === undefined ? null : (
              <M1Button variant="ghost" size="default" onClick={props.onUseRecoveryKey}>
                <KeyRound className="h-4 w-4" aria-hidden="true" />
                Use recovery key
              </M1Button>
            )}
          </div>
        </div>
      ) : null}
    </section>
  );
}
