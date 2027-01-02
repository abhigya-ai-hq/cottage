import { describe, expect, test } from "bun:test";
import * as pairingModule from "./pairing";
import {
  canUseWords,
  CODE_ALTERNATIVE_LABEL,
  defaultPairMode,
  LINK_QR_GRACE_MS,
  LINK_QR_ROTATE_MS,
  pairInstructions,
  pairSwitchOptions,
  QR_REVEAL_WARNING,
  QR_SHOW_LABEL,
  type PairMode,
  type PairRole
} from "./pairing";

const ROLES: readonly PairRole[] = ["new", "existing"];
const MODES: readonly PairMode[] = ["present", "scan", "type"];

const TITLE: Record<PairRole, string> = {
  new: "Link this device",
  existing: "Link a device"
};

const LINE: Record<PairRole, Record<PairMode, string>> = {
  new: {
    present: "Scan this on your other device.",
    scan: "Scan the QR code on your other device.",
    type: "Enter the 6-digit code from your other device."
  },
  existing: {
    present: "Scan this on your new device.",
    scan: "Only scan the QR code on your new device.",
    type: "Enter the 6-digit code from your new device."
  }
};

describe("defaultPairMode", () => {
  test("the new device always presents, whether or not it can scan", () => {
    expect(defaultPairMode("new", true)).toBe("present");
    expect(defaultPairMode("new", false)).toBe("present");
  });

  test("the current device scans when it can and types otherwise", () => {
    expect(defaultPairMode("existing", true)).toBe("scan");
    expect(defaultPairMode("existing", false)).toBe("type");
  });

  test("every device combination gives the new device present and the current device a join mode", () => {
    for (const newScan of [true, false]) {
      for (const existingScan of [true, false]) {
        expect(defaultPairMode("new", newScan)).toBe("present");
        expect(["scan", "type"]).toContain(defaultPairMode("existing", existingScan));
      }
    }
  });
});

describe("pairInstructions", () => {
  for (const role of ROLES) {
    for (const mode of MODES) {
      test(`${role} + ${mode} renders exactly one title and one line`, () => {
        const copy = pairInstructions({ role, mode });
        expect(copy.title).toBe(TITLE[role]);
        expect(copy.line).toBe(LINE[role][mode]);
        expect(Object.keys(copy).sort()).toEqual(["line", "title"]);
      });
    }
  }

  test("the existing device's scan line warns before scanning", () => {
    // The existing device holds the account secret and auto-sends after the
    // confirmations. Scanning an attacker's QR hands that secret over, so the
    // scan copy must say out loud that the code has to be the user's own.
    expect(pairInstructions({ role: "existing", mode: "scan" }).line).toBe(
      "Only scan the QR code on your new device."
    );
  });

  for (const role of ROLES) {
    test(`${role} type line asks for the 6-digit code`, () => {
      // The code length is owned by protocol.ts: LINK_CODE_DIGITS = 6. This
      // pure module must not import protocol, so the copy is pinned here.
      expect(pairInstructions({ role, mode: "type" }).line).toContain("6-digit code");
    });
  }
});

describe("pairSwitchOptions", () => {
  test("the new device never offers a mode switch", () => {
    for (const mode of MODES) {
      for (const scanCapable of [true, false]) {
        expect(pairSwitchOptions({ role: "new", mode, scanCapable })).toEqual([]);
      }
    }
  });

  test("a scanning current device offers typing only", () => {
    for (const scanCapable of [true, false]) {
      expect(pairSwitchOptions({ role: "existing", mode: "scan", scanCapable })).toEqual([
        { mode: "type", label: "Enter code instead" }
      ]);
    }
  });

  test("a typing current device offers scanning only when it can scan", () => {
    expect(pairSwitchOptions({ role: "existing", mode: "type", scanCapable: true })).toEqual([
      { mode: "scan", label: "Scan QR code instead" }
    ]);
    expect(pairSwitchOptions({ role: "existing", mode: "type", scanCapable: false })).toEqual([]);
  });

  test("a current device never offers to present", () => {
    for (const mode of MODES) {
      for (const scanCapable of [true, false]) {
        const options = pairSwitchOptions({ role: "existing", mode, scanCapable });
        expect(options.map((option) => option.mode)).not.toContain("present");
        for (const option of options) {
          expect(option.mode).not.toBe(mode);
          expect(option.label.length).toBeGreaterThan(0);
        }
      }
    }
  });

  test("the switch returns a fresh array each call", () => {
    const first = pairSwitchOptions({ role: "existing", mode: "scan", scanCapable: true });
    const second = pairSwitchOptions({ role: "existing", mode: "scan", scanCapable: true });
    expect(first).not.toBe(second);
  });
});

describe("canUseWords", () => {
  test("only the typed path compares words", () => {
    expect(canUseWords("type")).toBe(true);
    expect(canUseWords("present")).toBe(false);
    expect(canUseWords("scan")).toBe(false);
  });
});

describe("presenter copy", () => {
  test("the code is labelled as the alternative for the other device", () => {
    expect(CODE_ALTERNATIVE_LABEL).toBe("Or type this code on your other device.");
  });

  test("the timings are pinned", () => {
    expect(LINK_QR_ROTATE_MS).toBe(30_000);
    expect(LINK_QR_GRACE_MS).toBe(5_000);
  });

  test("the reveal warning is shown only after reveal", () => {
    expect(QR_REVEAL_WARNING).toBe("Only show this to your other device.");
  });

  test("the labels are exact", () => {
    expect(QR_SHOW_LABEL).toBe("Show QR code");
  });

  test("the removed copy constants are gone", () => {
    expect("QR_HIDE_LABEL" in pairingModule).toBe(false);
    expect("QR_VISIBLE_WARNING" in pairingModule).toBe(false);
    expect("SESSION_NOTE" in pairingModule).toBe(false);
  });
});
