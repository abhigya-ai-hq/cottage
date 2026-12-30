/**
 * Current-device screen: the device that already holds the Account Secret.
 *
 * It runs the shared v2 pairing hook as the host, so it can show a QR/code,
 * scan, or type. The QR path sends automatically after both confirmations and
 * shows no words. The typed path shows exactly five words and waits for
 * "They match"; that click is the only key gate before the Account Secret is
 * sealed.
 */

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent
} from "react";
import { AlertTriangle, CheckCircle2, Loader2, RefreshCw } from "lucide-react";
import { cn } from "@/utils/utils";
import { M1Button } from "../ui/M1Button";
import type { LinkClient } from "./client";
import { isScanCapableDevice } from "./deviceClass";
import { wordsVisible } from "./LinkDeviceScreen";
import { LookForCode } from "./LookForCode";
import { defaultPairMode, pairInstructions, pairSwitchOptions } from "./pairing";
import { PresentCode } from "./PresentCode";
import { usePairing } from "./usePairing";

export interface AddDeviceScreenProps {
  readonly accountSecret: Uint8Array;
  readonly client: LinkClient;
  /** Validated device credential ids currently known to this workspace. */
  readonly devices?: readonly string[];
  /**
   * True only once `devices` is a complete, verified snapshot. The revoke
   * affordance stays hidden until then: an empty baseline captured while the
   * list is still loading would make every pre-existing device look new.
   */
  readonly devicesReady?: boolean;
  readonly localDeviceId?: string | null;
  /** Revokes a device credential. Attribution only: access is not revoked. */
  readonly onRevokeDevice?: (deviceId: string) => Promise<unknown> | unknown;
  readonly onClose: () => void;
  /** Test seam. Production computes the device class at render time. */
  readonly scanCapable?: boolean;
  readonly now?: () => number;
}

const SWITCHABLE = ["idle", "creating", "present", "scan", "type"];
const PRESENT_STEPS = ["creating", "present", "waiting"];

const FOCUSABLE_SELECTOR = [
  "a[href]",
  "button:not([disabled])",
  "input:not([disabled])",
  "select:not([disabled])",
  "textarea:not([disabled])",
  "[tabindex]:not([tabindex='-1'])"
].join(",");

function focusableWithin(root: HTMLElement): HTMLElement[] {
  if (typeof root.querySelectorAll !== "function") return [];
  return Array.from(root.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter((element) => {
    if (element.getAttribute("aria-hidden") === "true") return false;
    if (typeof element.hasAttribute === "function" && element.hasAttribute("hidden")) return false;
    if (typeof element.getClientRects === "function" && element.getClientRects().length === 0) {
      return false;
    }
    return true;
  });
}

function Status(props: { readonly children: string }) {
  return (
    <p
      role="status"
      aria-live="polite"
      className="flex items-center gap-2 text-m1-body leading-relaxed text-m1-ink"
    >
      <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
      {props.children}
    </p>
  );
}

export function AddDeviceScreen(props: AddDeviceScreenProps) {
  const canScan = props.scanCapable ?? isScanCapableDevice();
  const pairing = usePairing({
    role: "existing",
    client: props.client,
    scanCapable: canScan,
    accountSecret: props.accountSecret,
    now: props.now
  });
  const started = useRef(false);
  useEffect(() => {
    if (started.current) return;
    started.current = true;
    pairing.start(defaultPairMode("existing", canScan));
  }, [pairing, canScan]);

  const { mode, step, handshake, words } = pairing;
  const instructions = pairInstructions({ role: "existing", mode });
  const switches = pairSwitchOptions({ role: "existing", mode, scanCapable: canScan });
  const canSwitch = !handshake.peerJoined && SWITCHABLE.includes(step);
  const confirming = wordsVisible(handshake.sessionMode, words, step);
  const sentWords = handshake.sessionMode === "code" && words !== null;
  const panelStep = mode === "present" ? PRESENT_STEPS.includes(step) : step === mode;
  const showPanel = panelStep;
  const sendingRef = useRef(false);
  sendingRef.current = step === "sending";

  const cancelAndClose = useCallback((): void => {
    if (sendingRef.current) return;
    pairing.cancel();
    props.onClose();
  }, [pairing, props]);

  const restart = (): void => {
    sendStarted.current = false;
    pairing.start(mode);
  };
  const sendOnce = (): void => {
    if (!handshake.confirmed || sendStarted.current) return;
    sendStarted.current = true;
    pairing.confirmSend();
  };

  const sectionRef = useRef<HTMLElement | null>(null);
  const sendStarted = useRef(false);
  const [revoking, setRevoking] = useState(false);
  const [revokeMessage, setRevokeMessage] = useState<string | null>(null);
  const [credentialRemoved, setCredentialRemoved] = useState(false);
  const [baseline, setBaseline] = useState<readonly string[] | null>(null);

  // Freeze the first complete, verified device snapshot. A baseline captured
  // while verification is still loading is empty, which would make every
  // pre-existing device look like the device that just joined. If the real new
  // device synced before verification finished it is in the baseline and no
  // revoke is offered: a false negative, never the wrong target.
  useEffect(() => {
    if (baseline !== null || !props.devicesReady) return;
    setBaseline([...(props.devices ?? [])]);
  }, [baseline, props.devices, props.devicesReady]);

  const newDeviceIds = useMemo(() => {
    if (baseline === null) return [];
    const initial = new Set(baseline);
    return (props.devices ?? []).filter(
      (deviceId) => deviceId !== props.localDeviceId && !initial.has(deviceId)
    );
  }, [baseline, props.devices, props.localDeviceId]);

  const revoke = useCallback(async () => {
    if (props.onRevokeDevice === undefined || revoking) return;
    if (baseline === null) return;
    if (newDeviceIds.length === 0) {
      setRevokeMessage("No new device yet. Try again in a moment.");
      return;
    }
    if (newDeviceIds.length > 1) {
      // Never revoke a batch. A device list that changed under us could include
      // a pre-existing device, and revocation is not reversible in this UI.
      setRevokeMessage("More than one new device appeared. Review them in Devices.");
      return;
    }
    const deviceId = newDeviceIds[0]!;
    setRevoking(true);
    setRevokeMessage(null);
    try {
      const result = await props.onRevokeDevice(deviceId);
      if (result === false) {
        setRevokeMessage("No new device yet. Try again in a moment.");
      } else {
        setCredentialRemoved(true);
        setRevokeMessage("Removed. It's signed out, but it keeps threads it already has.");
      }
    } catch {
      setRevokeMessage("Couldn't remove the device. Try again.");
    } finally {
      setRevoking(false);
    }
  }, [baseline, newDeviceIds, props, revoking]);

  // The parent renders this screen inside a modal overlay it owns, so the
  // screen takes the M1Sheet contract for the page behind it: hold the
  // document still while it is open, and give focus back to the control that
  // opened it on close.
  useEffect(() => {
    if (typeof document === "undefined") return;
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      document.body.style.overflow = previousOverflow;
      opener?.focus();
    };
  }, []);

  useEffect(() => {
    const target = sectionRef.current;
    if (target !== null && typeof target.focus === "function") target.focus();
  }, []);

  useEffect(() => {
    if (typeof document === "undefined") return;
    const handleEscape = (event: globalThis.KeyboardEvent): void => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      cancelAndClose();
    };
    document.addEventListener("keydown", handleEscape);
    return () => document.removeEventListener("keydown", handleEscape);
  }, [cancelAndClose]);

  const handleSectionKeyDown = (event: ReactKeyboardEvent<HTMLElement>): void => {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      if (sendingRef.current) return;
      cancelAndClose();
      return;
    }
    if (event.key !== "Tab") return;
    const root = sectionRef.current;
    if (root === null) return;
    const focusable = focusableWithin(root);
    if (focusable.length === 0) {
      event.preventDefault();
      root.focus();
      return;
    }
    const first = focusable[0]!;
    const last = focusable[focusable.length - 1]!;
    const active = typeof document === "undefined" ? null : document.activeElement;
    const outside = active === null || !root.contains(active);
    if (event.shiftKey && (active === first || outside)) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && (active === last || outside)) {
      event.preventDefault();
      first.focus();
    }
  };

  return (
    <section
      ref={sectionRef}
      aria-labelledby="m1-add-device-title"
      data-testid="m1-add-device"
      tabIndex={-1}
      onKeyDown={handleSectionKeyDown}
      className="mx-auto flex w-full max-w-2xl flex-col gap-6 rounded-m1-lg border border-m1-line bg-m1-surface p-4 text-m1-ink focus:!outline-none sm:p-6"
    >
      <div className="flex flex-col gap-2">
        <h2
          id="m1-add-device-title"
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
            role="existing"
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
            role="existing"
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

      {confirming && step === "verify" && handshake.confirmed ? (
        <div className="flex flex-col gap-3 rounded-m1-md border border-m1-line bg-m1-surface-2 p-4">
          <h3 className="text-m1-title font-semibold text-m1-ink">Do these words match?</h3>
          <p
            data-testid="m1-link-words"
            className="m1-mono break-words text-m1-body font-semibold leading-7 tracking-wide text-m1-ink"
          >
            {words}
          </p>
          <M1Button size="lg" onClick={sendOnce}>
            They match
          </M1Button>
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
          className="flex flex-col gap-4 rounded-m1-md border border-m1-line bg-m1-surface-2 p-4"
        >
          <div className="flex flex-col gap-2">
            <p className="flex items-center gap-2 text-m1-body font-semibold text-m1-ink">
              <CheckCircle2 className="h-4 w-4 text-m1-success" aria-hidden="true" />
              Linked.
            </p>
            <p className="text-m1-body leading-relaxed text-m1-ink-2">
              Keep both devices online.
            </p>
          </div>

          {sentWords ? (
            <div className="flex flex-col gap-2 rounded-m1-sm border border-m1-line bg-m1-surface p-3">
              <p className="text-m1-sm font-medium uppercase tracking-wide text-m1-ink-2">
                Same words on your new device
              </p>
              <p
                data-testid="m1-link-words"
                className="m1-mono break-words text-m1-body font-semibold leading-6 text-m1-ink"
              >
                {words}
              </p>
            </div>
          ) : null}

          {props.onRevokeDevice !== undefined &&
          baseline !== null &&
          newDeviceIds.length > 0 ? (
            <div className="flex flex-col gap-2">
              <M1Button
                variant="ghost"
                size="default"
                className="self-start"
                onClick={() => void revoke()}
                disabled={revoking || credentialRemoved}
              >
                {revoking ? (
                  <>
                    <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
                    Removing
                  </>
                ) : credentialRemoved ? (
                  <>
                    <CheckCircle2 className="h-4 w-4" aria-hidden="true" />
                    Removed from list
                  </>
                ) : (
                  "This wasn't me"
                )}
              </M1Button>
              {revokeMessage === null ? null : (
                <p
                  role="status"
                  className={cn(
                    "rounded-m1-sm border p-3 text-m1-sm leading-relaxed",
                    credentialRemoved
                      ? "border-m1-line bg-m1-surface text-m1-ink-2"
                      : "border-m1-danger bg-m1-danger-soft text-m1-danger"
                  )}
                >
                  {revokeMessage}
                </p>
              )}
            </div>
          ) : null}

          <M1Button size="lg" className="self-start" onClick={cancelAndClose}>
            Done
          </M1Button>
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
            <M1Button variant="ghost" size="default" onClick={cancelAndClose}>
              Cancel
            </M1Button>
          </div>
        </div>
      ) : null}

      {step === "error" ? (
        <div
          role="alert"
          className="flex flex-col gap-4 rounded-m1-md border border-m1-danger bg-m1-danger-soft p-4"
        >
          <p className="flex items-center gap-2 text-m1-body font-semibold text-m1-danger">
            <AlertTriangle className="h-4 w-4" aria-hidden="true" />
            {pairing.error ?? "We couldn't confirm the link. Try again."}
          </p>
          <div className="flex flex-wrap items-center gap-2">
            <M1Button size="lg" onClick={restart}>
              <RefreshCw className="h-4 w-4" aria-hidden="true" />
              Try again
            </M1Button>
            <M1Button variant="ghost" size="default" onClick={cancelAndClose}>
              Cancel
            </M1Button>
          </div>
        </div>
      ) : null}
    </section>
  );
}
