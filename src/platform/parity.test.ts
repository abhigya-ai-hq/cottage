/**
 * The parity ratchet.
 *
 * `parity-baseline.json` is a full snapshot, not a gap list to regenerate when
 * a test fails. It pins the realms, the feature inventory, every cell and every
 * gap identity. Moving a cell, adding a gap or deleting a feature is a
 * deliberate edit to both the matrix and this baseline.
 *
 * Reasons and decisions live in `capabilities.ts`; the baseline records only
 * the contract shape.
 */

import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import {
  CAPABILITY_MATRIX,
  FEATURES,
  GLOBAL_GAPS,
  REALM_GAPS,
  REALMS,
  SUPPORTED_REALMS,
  assertNoNewGaps,
  capabilityFor,
  gapKey,
  isBaseline,
  isLimited,
  parityMatrix,
  type Feature,
  type ParitySnapshot,
  type Realm
} from "./capabilities";

interface CommittedBaseline extends ParitySnapshot {
  readonly _warning: string;
}

const baseline = JSON.parse(
  readFileSync(new URL("./parity-baseline.json", import.meta.url), "utf8")
) as CommittedBaseline;

const matrix = parityMatrix();

/**
 * Hardcoded on purpose. Deleting a feature from `FEATURES`, the matrix or the
 * baseline cannot pass: this list and the full snapshot have to agree.
 */
const EXPECTED_REALMS = ["web", "desktop", "ios", "android"] as const;
const EXPECTED_FEATURES = [
  "chat",
  "history",
  "search",
  "model.select",
  "settings",
  "connections",
  "trust",
  "auth.signIn",
  "export",
  "recoveryKey.save",
  "attachments.documentPreview",
  "attachments.documentSend",
  "speech.readAloud",
  "speech.voiceChat",
  "devices.manage",
  "canManageDevices",
  "sessions.manage",
  "device.remind",
  "device.reach",
  "device.agenda",
  "device.navigate",
  "device.share",
  "device.control",
  "device.status",
  "device.location",
  "device.pay",
  "agent"
] as const;

const baselineSnapshot: ParitySnapshot = {
  realms: baseline.realms,
  features: baseline.features,
  cells: baseline.cells,
  gaps: baseline.gaps
};

/** True when the contract has a gap for this realm/feature pair. */
function documented(realm: Realm, feature: Feature): boolean {
  return matrix.gaps.some(
    (gap) => gap.feature === feature && (gap.scope === realm || gap.scope === "global")
  );
}

test("the hardcoded realm and feature inventory is intact", () => {
  expect(REALMS).toEqual(EXPECTED_REALMS);
  expect(FEATURES).toEqual(EXPECTED_FEATURES);
  expect(SUPPORTED_REALMS).toEqual(["web", "desktop", "ios", "android"]);

  for (const realm of EXPECTED_REALMS) {
    for (const feature of EXPECTED_FEATURES) {
      expect(CAPABILITY_MATRIX[feature][realm]).toBeDefined();
      expect(matrix.cells[realm][feature]).toBeDefined();
    }
  }
});

test("the full matrix matches the committed snapshot", () => {
  expect(matrix).toEqual(baselineSnapshot);
  expect(baseline._warning).toContain("hand-maintained");
});

test("every cell uses a declared state", () => {
  for (const feature of FEATURES) {
    for (const realm of REALMS) {
      expect(["baseline", "limited", "absent"]).toContain(CAPABILITY_MATRIX[feature][realm].state);
    }
  }
});

test("every non-baseline cell is documented", () => {
  const missing: string[] = [];

  for (const realm of REALMS) {
    for (const feature of FEATURES) {
      if (CAPABILITY_MATRIX[feature][realm].state !== "baseline" && !documented(realm, feature)) {
        missing.push(gapKey({ scope: realm, feature }));
      }
    }
  }

  expect(missing).toEqual([]);
});

test("every gap kind matches its cell", () => {
  for (const gap of matrix.gaps) {
    const realms = gap.scope === "global" ? SUPPORTED_REALMS : [gap.scope];
    for (const realm of realms) {
      expect(CAPABILITY_MATRIX[gap.feature][realm].state).toBe(gap.kind);
    }
  }
});

test("the state predicates read the matrix, and the three states never overlap", () => {
  for (const feature of FEATURES) {
    for (const realm of REALMS) {
      const state = CAPABILITY_MATRIX[feature][realm].state;
      expect(isBaseline(feature, realm)).toBe(state === "baseline");
      expect(isLimited(feature, realm)).toBe(state === "limited");
    }
  }

  // Document preview ships in full on both realms that have it: the browser
  // parses in the page, the shells hand the bytes to the device extractor.
  expect(capabilityFor("attachments.documentPreview", "web").state).toBe("baseline");
  expect(isBaseline("attachments.documentPreview", "web")).toBe(true);
  expect(isBaseline("attachments.documentPreview", "desktop")).toBe(true);
  expect(isBaseline("attachments.documentPreview", "android")).toBe(true);
});

test("settings is baseline everywhere it ships and reads the devices capability", () => {
  for (const realm of SUPPORTED_REALMS) {
    expect(capabilityFor("settings", realm).state).toBe("baseline");
    expect(isBaseline("settings", realm)).toBe(true);
    // The surface consumes the contract instead of branching on authMode.
    expect(CAPABILITY_MATRIX.settings[realm].mechanism).toContain("canManageDevices");
  }

  // Settings is not a gap on any realm now.
  expect(matrix.gaps.filter((gap) => gap.feature === "settings")).toEqual([]);
});

test("canManageDevices stays derived from devices.manage and auth.signIn", () => {
  for (const realm of REALMS) {
    const expected = isBaseline("devices.manage", realm) && isBaseline("auth.signIn", realm);
    expect(isBaseline("canManageDevices", realm)).toBe(expected);
  }
});

test("today's exceptions are explicit, not flattened into the baseline", () => {
  expect(CAPABILITY_MATRIX["attachments.documentPreview"].web.state).toBe("baseline");
  expect(CAPABILITY_MATRIX["attachments.documentPreview"].desktop.state).toBe("baseline");
  // Both documents halves ship on every supported realm now that the extracted
  // text travels with the message.
  for (const realm of SUPPORTED_REALMS) {
    expect(CAPABILITY_MATRIX["attachments.documentSend"][realm].state).toBe("baseline");
  }

  expect(CAPABILITY_MATRIX["auth.signIn"].web.state).toBe("baseline");
  expect(CAPABILITY_MATRIX.export.ios.state).toBe("baseline");
  expect(CAPABILITY_MATRIX["recoveryKey.save"].ios.state).toBe("baseline");
  expect(CAPABILITY_MATRIX["devices.manage"].web.state).toBe("baseline");
  expect(CAPABILITY_MATRIX["devices.manage"].desktop.state).toBe("absent");
  expect(CAPABILITY_MATRIX.canManageDevices.web.state).toBe("baseline");
  expect(CAPABILITY_MATRIX.canManageDevices.desktop.state).toBe("absent");
});

test("iOS reaches both save capabilities", () => {
  expect(capabilityFor("export", "ios").state).toBe("baseline");
  expect(capabilityFor("recoveryKey.save", "ios").state).toBe("baseline");

  const savedGaps = matrix.gaps.filter(
    (gap) => gap.scope === "ios" && (gap.feature === "export" || gap.feature === "recoveryKey.save")
  );
  expect(savedGaps).toEqual([]);
});

test("Android reaches both save capabilities and the native session list", () => {
  for (const feature of ["export", "recoveryKey.save", "sessions.manage"] as const) {
    expect(capabilityFor(feature, "android").state).toBe("baseline");
  }

  const gaps = matrix.gaps.filter(
    (gap) =>
      gap.scope === "android" &&
      (gap.feature === "export" ||
        gap.feature === "recoveryKey.save" ||
        gap.feature === "sessions.manage")
  );
  expect(gaps).toEqual([]);
});

test("Android reads aloud through the sealed service, with no bundled voice", () => {
  const cell = capabilityFor("speech.readAloud", "android");
  expect(cell.state).toBe("baseline");
  expect(cell.mechanism).toContain("sealed model service");
  expect(cell.mechanism).toContain("voxtral-tts");
  // The APK carries no voice model. A row that names a bundled engine, a
  // hash-checked load, or the old lexicon boundary is describing the build this
  // change replaced.
  expect(cell.mechanism.toLowerCase()).not.toContain("bundled");
  expect(cell.mechanism).not.toContain("hash-checked");
  // The platform engine is still the fallback the cell names, not the only path.
  expect(cell.mechanism).toContain("TextToSpeech");
  // An install that cannot reach the service has no voice to fall back to on the
  // device, and the row says so instead of promising a local read.
  expect(cell.note).toContain("needs the network");
  // A baseline cell has no shortfall to declare, on this realm or globally.
  // Asserted here, beside the cell it describes, rather than from another
  // feature's test: a regression names the realm it broke, and a global gap
  // cannot slip past an android-scoped filter.
  expect(matrix.cells.android["speech.readAloud"]).toBe("baseline");
  expect(documented("android", "speech.readAloud")).toBe(false);
});

test("voice chat ships on desktop and the phones with its shortfall declared", () => {
  expect(capabilityFor("speech.voiceChat", "desktop").state).toBe("limited");
  expect(capabilityFor("speech.voiceChat", "desktop").note).toContain("barge-in");
  expect(capabilityFor("speech.voiceChat", "desktop").mechanism).toContain("loop");

  // The phones run the same loop over the engines they have. Both cells stay
  // limited because no end-of-turn to first-word latency has been measured;
  // iOS has no device render reference, while Android's cloud voice plays on a
  // render-referenced cpal output and opens an echo-cancelled, gated talk-over
  // stream during its reply (the platform fallback stays one-way).
  for (const realm of ["ios", "android"] as const) {
    const cell = capabilityFor("speech.voiceChat", realm);
    expect(cell.state).toBe("limited");

    // The gap names what would move the cell, not just that it is short.
    const gap = REALM_GAPS[realm].find((entry) => entry.feature === "speech.voiceChat");
    expect(gap?.kind).toBe("limited");
    expect(gap?.decision).toContain("latency");
  }
  expect(capabilityFor("speech.voiceChat", "ios").note).toContain("no device render reference");
  expect(capabilityFor("speech.voiceChat", "ios").note).toContain("no echo canceller");
  expect(REALM_GAPS.ios.find((entry) => entry.feature === "speech.voiceChat")?.decision).toContain(
    "echo cancellation"
  );

  // Android runs Voice Mode over the OS on-device recognizer, opened per turn,
  // and the cloud voice or platform TextToSpeech engine for replies. Talk-over
  // is conditional on Android 13+ and a plugin-reported, verified platform
  // AEC; missing capability refuses talk-over and stays one-way, and the
  // capture returns to ordinary listening at reply end or on a barge-in close.
  const android = capabilityFor("speech.voiceChat", "android");
  expect(android.mechanism).toContain("OS on-device recognizer");
  expect(android.mechanism).toContain("createOnDeviceSpeechRecognizer");
  expect(android.mechanism).toContain("TextToSpeech");
  expect(android.mechanism).toContain("real render reference");
  expect(android.mechanism).toContain("echo-cancelled talk-over stream");
  expect(android.mechanism).toContain("EXTRA_AUDIO_SOURCE");
  expect(android.mechanism).toContain("speech-energy gate");
  expect(android.mechanism).toContain("fail-closed");
  expect(android.mechanism).toContain("300 ms AEC-cleaned raw pre-roll");
  expect(android.mechanism).toContain("refused (unsupported or aec-unavailable)");
  expect(android.mechanism).toContain("ordinary listening session");
  expect(android.mechanism).toContain("activity lifecycle");
  expect(android.mechanism).toContain("no bundled voice");
  expect(android.mechanism).not.toContain("only gated PCM");
  expect(android.mechanism).not.toContain("sealed model service");
  expect(android.mechanism).not.toContain("voxtral-small-24b");
  expect(android.note).toContain("per turn");
  expect(android.note).toContain("device render reference");
  expect(android.note).toContain("interruptible only on Android 13+");
  expect(android.note).toContain("aec-unavailable or unsupported");
  expect(android.note).toContain("stays one-way");
  expect(android.note).toContain("ordinary listening");
  expect(android.mechanism).toContain("barge-in");
  expect(android.note).toContain("barge-in close");
  expect(android.note).toContain("false-cut rate are unmeasured");
  expect(android.note).not.toContain("first batch");
  const androidGap = REALM_GAPS.android.find((entry) => entry.feature === "speech.voiceChat");
  expect(androidGap?.decision).toContain("latency");
  expect(androidGap?.decision?.toLowerCase()).not.toContain("bundled");

  // iOS runs the loop over its OS recogniser and ships no voice: the platform
  // engine is its only voice, and the cell says so.
  expect(capabilityFor("speech.voiceChat", "ios").mechanism).toContain("recogniser");
  expect(capabilityFor("speech.voiceChat", "ios").mechanism).toContain("AVSpeechSynthesizer");
  expect(capabilityFor("speech.voiceChat", "ios").note).toContain("No bundled voice");
  const iosGap = REALM_GAPS.ios.find((entry) => entry.feature === "speech.voiceChat");
  expect(iosGap?.decision).toContain("bundled voice");

  // The browser is the one realm the mode is unreachable on, and it says why.
  expect(capabilityFor("speech.voiceChat", "web").state).toBe("absent");
  expect(
    matrix.gaps.some(
      (gap) => gap.feature === "speech.voiceChat" && gap.scope === "web" && gap.kind === "absent"
    )
  ).toBe(true);
});

test("model selection ships on every supported realm and stays a device preference", () => {
  for (const realm of SUPPORTED_REALMS) {
    expect(CAPABILITY_MATRIX["model.select"][realm].state).toBe("baseline");
    expect(isBaseline("model.select", realm)).toBe(true);
    // The per-browser default is a mechanism detail, not a shortfall: the same
    // sheet, states and copy ship everywhere, and the record names the device.
    expect(CAPABILITY_MATRIX["model.select"][realm].note).toContain("per-device");
  }

  expect(matrix.gaps.filter((gap) => gap.feature === "model.select")).toEqual([]);
});

test("Android ships the product with its declared gaps, not a fail-closed copy", () => {
  for (const feature of FEATURES) {
    const state = CAPABILITY_MATRIX[feature].android.state;
    expect(["baseline", "limited", "absent"]).toContain(state);
  }

  // Two different shortfalls: the registry rows do not ship at all, and the
  // device-action rows ship with the platform's rule (the user's tap, the
  // settings grant, the UPI intent). The agent is baseline: the runtime, the
  // channels and the composer all ship on the phone. Hands-free voice is
  // limited, not absent: the sealed service streams the turn and speaks the
  // reply, and the platform engine has no render reference for talk-over.
  const absent = REALM_GAPS.android
    .filter((gap) => gap.kind === "absent")
    .map((gap) => gap.feature)
    .sort();
  expect(absent).toEqual(["canManageDevices", "devices.manage"]);

  const limited = REALM_GAPS.android
    .filter((gap) => gap.kind === "limited")
    .map((gap) => gap.feature)
    .sort();
  expect(limited).toEqual([
    "device.control",
    "device.location",
    "device.pay",
    "device.reach",
    "speech.voiceChat"
  ]);

  // Every capability with no Android-specific gap is baseline.
  for (const feature of FEATURES) {
    if (!absent.includes(feature) && !limited.includes(feature)) {
      expect(isBaseline(feature, "android")).toBe(true);
    }
  }

  expect(GLOBAL_GAPS.every((gap) => gap.scope === "global")).toBe(true);
});

test("the location row is limited on Android and absent on iOS", () => {
  // Android reads the fix through the system LocationManager behind its own
  // prompt; iOS ships no location adapter in this build.
  expect(capabilityFor("device.location", "android").state).toBe("limited");
  expect(capabilityFor("device.location", "ios").state).toBe("absent");
  expect(capabilityFor("device.location", "android").mechanism).toContain(
    "Location is read only when the agent asks, with the system prompt."
  );
  expect(capabilityFor("device.location", "web").state).toBe("absent");
  expect(capabilityFor("device.location", "desktop").state).toBe("absent");
});

test("every gap carries a reason and every product call carries a decision", () => {
  for (const gap of matrix.gaps) {
    expect(gap.kind === "absent" || gap.kind === "limited").toBe(true);
  }

  const needsDecision = matrix.gaps.filter(
    (gap) =>
      gap.feature.startsWith("attachments.") ||
      gap.feature === "devices.manage" ||
      gap.feature === "canManageDevices" ||
      gap.scope === "android"
  );

  expect(needsDecision.length).toBeGreaterThan(0);
  expect(
    needsDecision.some((gap) => gap.scope === "android" && gap.feature === "devices.manage")
  ).toBe(true);

  for (const gap of matrix.gaps) {
    const definition = [...GLOBAL_GAPS, ...REALMS.flatMap((realm) => REALM_GAPS[realm])].find(
      (candidate) => gapKey(candidate) === gapKey(gap)
    );

    expect(definition?.reason.trim().length ?? 0).toBeGreaterThan(0);

    if (needsDecision.some((candidate) => gapKey(candidate) === gapKey(gap))) {
      expect(definition?.decision?.trim().length ?? 0).toBeGreaterThan(0);
    }
  }
});

test("the committed baseline passes", () => {
  expect(() => assertNoNewGaps(baseline.gaps)).not.toThrow();
});

test("the baseline has no entries for gaps that no longer exist", () => {
  const current = new Set(matrix.gaps.map((gap) => gapKey(gap)));
  const stale = baseline.gaps.filter((gap) => !current.has(gapKey(gap)));

  expect(stale).toEqual([]);
});

test("the helper accepts the full snapshot and an identity list", () => {
  expect(() => assertNoNewGaps(matrix)).not.toThrow();
  expect(() => assertNoNewGaps({ gaps: baseline.gaps })).not.toThrow();
  expect(gapKey({ scope: "web", feature: "export" })).toBe("web:export");
});

test("a gap not in the baseline fails", () => {
  const previous = baseline.gaps.filter((gap) => gapKey(gap) !== "android:devices.manage");

  expect(previous).toHaveLength(baseline.gaps.length - 1);
  expect(() => assertNoNewGaps(previous)).toThrow(/android:devices.manage/);
});
