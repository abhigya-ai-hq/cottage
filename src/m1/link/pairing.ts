/**
 * Pairing decisions for the link screens: who shows, who looks, and the exact
 * copy for each role and mode.
 *
 * This module is pure data and pure functions. It has no React, no networking,
 * and no knowledge of the peer's device class. Defaults depend only on this
 * device: a device that can scan looks first, otherwise it shows. Same-class
 * pairs therefore land on the same default on both screens, and the switch
 * options resolve it in one tap.
 *
 * The copy is pinned here so tests can guard it; the screens only render it.
 */

export type PairRole = "new" | "existing";

/** `present` shows a QR and a 6-digit code, `scan` uses the camera, `type` enters a code. */
export type PairMode = "present" | "scan" | "type";

export interface PairSwitch {
  readonly mode: PairMode;
  readonly label: string;
}

export interface PairInstructions {
  readonly title: string;
  readonly line: string;
}

/** How long a revealed QR token stays valid before it rotates. */
export const LINK_QR_ROTATE_MS = 30_000;

/** Extra window that keeps the previous token scannable across a rotation. */
export const LINK_QR_GRACE_MS = 5_000;

export const QR_REVEAL_WARNING = "Only show this to your other device.";

export const QR_SHOW_LABEL = "Show QR code";

const SWITCH_SHOW_LABEL = "Show QR code instead";
const SWITCH_CAMERA_LABEL = "Scan instead";
const SWITCH_TYPE_LABEL = "Type the code instead";

const INSTRUCTIONS: Record<PairRole, Record<PairMode, PairInstructions>> = {
  new: {
    present: { title: "Link this device", line: "Scan this on your other device." },
    scan: { title: "Link this device", line: "Scan the QR code on your other device." },
    type: { title: "Link this device", line: "Enter the 6-digit code from your other device." }
  },
  existing: {
    present: { title: "Link a device", line: "Scan this on your new device." },
    scan: { title: "Link a device", line: "Only scan the QR code on your new device." },
    type: { title: "Link a device", line: "Enter the 6-digit code from your new device." }
  }
};

/**
 * The mode this device starts in. The role never changes the default; only
 * this device's ability to scan does.
 */
export function defaultPairMode(_role: PairRole, scanCapable: boolean): PairMode {
  return scanCapable ? "scan" : "present";
}

/** Words are compared only when the code was typed; the QR path shows none. */
export function canUseWords(mode: PairMode): boolean {
  return mode === "type";
}

export function pairInstructions(input: { role: PairRole; mode: PairMode }): PairInstructions {
  return INSTRUCTIONS[input.role][input.mode];
}

/**
 * The other modes this device can switch to, in display order. Only this
 * device's class matters: the peer's class is never known here.
 */
export function pairSwitchOptions(input: {
  role: PairRole;
  mode: PairMode;
  scanCapable: boolean;
}): readonly PairSwitch[] {
  const { mode, scanCapable } = input;

  switch (mode) {
    case "present": {
      const options: PairSwitch[] = [{ mode: "type", label: SWITCH_TYPE_LABEL }];
      if (scanCapable) {
        options.push({ mode: "scan", label: SWITCH_CAMERA_LABEL });
      }
      return options;
    }
    case "scan":
      return [
        { mode: "present", label: SWITCH_SHOW_LABEL },
        { mode: "type", label: SWITCH_TYPE_LABEL }
      ];
    case "type": {
      const options: PairSwitch[] = [{ mode: "present", label: SWITCH_SHOW_LABEL }];
      if (scanCapable) {
        options.push({ mode: "scan", label: SWITCH_CAMERA_LABEL });
      }
      return options;
    }
  }
}
