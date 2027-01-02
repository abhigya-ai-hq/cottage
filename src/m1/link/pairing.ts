/**
 * Pairing decisions for the link screens: who shows, who looks, and the exact
 * copy for each role and mode.
 *
 * This module is pure data and pure functions. It has no React, no networking,
 * and no knowledge of the peer's device class. Roles are locked: the new
 * device always presents, and the current device always joins. Only the
 * current device's own ability to scan changes its default and switches.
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

export const CODE_ALTERNATIVE_LABEL = "Or type this code on your other device.";

const SWITCH_ENTER_CODE_LABEL = "Enter code instead";
const SWITCH_SCAN_LABEL = "Scan QR code instead";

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
 * The mode this device starts in. The new device always presents. The current
 * device scans when it can, otherwise it types the code.
 */
export function defaultPairMode(role: PairRole, scanCapable: boolean): PairMode {
  if (role === "new") return "present";
  return scanCapable ? "scan" : "type";
}

/** Words are compared only when the code was typed; the QR path shows none. */
export function canUseWords(mode: PairMode): boolean {
  return mode === "type";
}

export function pairInstructions(input: { role: PairRole; mode: PairMode }): PairInstructions {
  return INSTRUCTIONS[input.role][input.mode];
}

/**
 * The other modes this device can switch to, in display order. New devices
 * never switch. Current devices only switch between joining by scan and
 * joining by code, and only when their own class supports the other join mode.
 */
export function pairSwitchOptions(input: {
  role: PairRole;
  mode: PairMode;
  scanCapable: boolean;
}): readonly PairSwitch[] {
  const { role, mode, scanCapable } = input;
  if (role === "new") return [];

  switch (mode) {
    case "scan":
      return [{ mode: "type", label: SWITCH_ENTER_CODE_LABEL }];
    case "type":
      return scanCapable ? [{ mode: "scan", label: SWITCH_SCAN_LABEL }] : [];
    case "present":
      return [];
  }
}
