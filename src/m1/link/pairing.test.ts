import { describe, expect, test } from "bun:test";
import * as pairingModule from "./pairing";
import {
  canUseWords,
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

interface TableRow {
  readonly adding: string;
  readonly newScanCapable: boolean;
  readonly existingScanCapable: boolean;
  readonly shows: PairRole;
  readonly looks: PairRole;
}

/** The mixed rows of the product table; defaults alone resolve them. */
const MIXED_PAIRS: readonly TableRow[] = [
  {
    adding: "new phone to old laptop",
    newScanCapable: true,
    existingScanCapable: false,
    shows: "existing",
    looks: "new"
  },
  {
    adding: "new laptop to old phone",
    newScanCapable: false,
    existingScanCapable: true,
    shows: "new",
    looks: "existing"
  }
];

describe("defaultPairMode", () => {
  test("a device that can scan looks first, for both roles", () => {
    expect(defaultPairMode("new", true)).toBe("scan");
    expect(defaultPairMode("existing", true)).toBe("scan");
  });

  test("a device that cannot scan shows, for both roles", () => {
    expect(defaultPairMode("new", false)).toBe("present");
    expect(defaultPairMode("existing", false)).toBe("present");
  });
});

describe("the product table", () => {
  for (const row of MIXED_PAIRS) {
    test(`${row.adding} resolves from the defaults`, () => {
      const modeFor = (role: PairRole): PairMode =>
        defaultPairMode(role, role === "new" ? row.newScanCapable : row.existingScanCapable);

      expect(modeFor(row.shows)).toBe("present");
      expect(modeFor(row.looks)).toBe("scan");
    });
  }

  test("two phones agree on the default and both can switch", () => {
    expect(defaultPairMode("new", true)).toBe(defaultPairMode("existing", true));
    for (const role of ROLES) {
      const options = pairSwitchOptions({ role, mode: "scan", scanCapable: true });
      expect(options.length).toBeGreaterThanOrEqual(1);
    }
    expect(
      pairSwitchOptions({ role: "existing", mode: "scan", scanCapable: true }).map(
        (option) => option.mode
      )
    ).toContain("present");
  });

  test("two laptops agree on the default and both can switch", () => {
    expect(defaultPairMode("new", false)).toBe(defaultPairMode("existing", false));
    for (const role of ROLES) {
      const options = pairSwitchOptions({ role, mode: "present", scanCapable: false });
      expect(options.length).toBeGreaterThanOrEqual(1);
    }
    expect(
      pairSwitchOptions({ role: "new", mode: "present", scanCapable: false }).map(
        (option) => option.mode
      )
    ).toContain("type");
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

  test("the new device carries no account-holder warning", () => {
    expect(pairInstructions({ role: "new", mode: "scan" }).line).toBe(
      "Scan the QR code on your other device."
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
  test("present offers typing, plus the camera when available", () => {
    expect(pairSwitchOptions({ role: "new", mode: "present", scanCapable: true })).toEqual([
      { mode: "type", label: "Type the code instead" },
      { mode: "scan", label: "Scan instead" }
    ]);
    expect(pairSwitchOptions({ role: "existing", mode: "present", scanCapable: false })).toEqual([
      { mode: "type", label: "Type the code instead" }
    ]);
  });

  test("scan offers showing and typing", () => {
    expect(pairSwitchOptions({ role: "new", mode: "scan", scanCapable: true })).toEqual([
      { mode: "present", label: "Show QR code instead" },
      { mode: "type", label: "Type the code instead" }
    ]);
    expect(pairSwitchOptions({ role: "existing", mode: "scan", scanCapable: false })).toEqual([
      { mode: "present", label: "Show QR code instead" },
      { mode: "type", label: "Type the code instead" }
    ]);
  });

  test("type offers showing, plus the camera when available", () => {
    expect(pairSwitchOptions({ role: "new", mode: "type", scanCapable: true })).toEqual([
      { mode: "present", label: "Show QR code instead" },
      { mode: "scan", label: "Scan instead" }
    ]);
    expect(pairSwitchOptions({ role: "existing", mode: "type", scanCapable: false })).toEqual([
      { mode: "present", label: "Show QR code instead" }
    ]);
  });

  test("every mode has a way out, for every role and device class", () => {
    for (const role of ROLES) {
      for (const mode of MODES) {
        for (const scanCapable of [true, false]) {
          const options = pairSwitchOptions({ role, mode, scanCapable });
          expect(options.length).toBeGreaterThanOrEqual(1);
          for (const option of options) {
            expect(option.mode).not.toBe(mode);
            expect(option.label.length).toBeGreaterThan(0);
          }
        }
      }
    }
  });

  test("the switch never depends on the peer's device class", () => {
    for (const mode of MODES) {
      for (const scanCapable of [true, false]) {
        expect(pairSwitchOptions({ role: "new", mode, scanCapable })).toEqual(
          pairSwitchOptions({ role: "existing", mode, scanCapable })
        );
      }
    }
  });

  test("the switch returns a fresh array each call", () => {
    const first = pairSwitchOptions({ role: "new", mode: "present", scanCapable: true });
    const second = pairSwitchOptions({ role: "new", mode: "present", scanCapable: true });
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

describe("QR exposure copy", () => {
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
