#!/usr/bin/env bun
/**
 * Contrast check for the M1 palette.
 *
 * WCAG 2.2 is the legal floor; APCA is the house rule for dark surfaces, where
 * the WCAG ratio overstates contrast for light-on-dark text. Every pair is
 * measured against the surface the text actually sits on, because identical
 * colours do not look identical on different grounds.
 *
 *   bun run ui:contrast
 *
 * Exits non-zero when a pair misses its threshold.
 */

import { readFileSync } from "node:fs";

type RGB = [number, number, number];
type Tokens = Map<string, { h: number; s: number; l: number }>;

const SURFACES = ["canvas", "rail", "surface", "surface-2", "user"] as const;

/** APCA minimum |Lc| by use. The floors are per role, not per token name:
 * secondary and tertiary copy is read at 11–13 px, where a 15 px body floor
 * lets a label fade into the plane. */
const THRESHOLDS = {
  ink: 75, // body copy, 15 px
  "ink-2": 75, // secondary labels, 13 px
  "ink-3": 60, // timestamps and micro labels; dark holds 70 (see DARK_FLOORS)
  "signal-text": 65, // accent text, links, focus, 13 px
  danger: 65 // error text, 13 px
} as const;

/** The dark ramp holds a higher tertiary floor: it was rebuilt so an 11–13 px
 * timestamp is not a guess. Light stays on the original 60 floor for now. */
const DARK_FLOORS: Partial<Record<keyof typeof THRESHOLDS, number>> = { "ink-3": 70 };

/** Pairs that are not "ink on a plane": a state colour on its own soft tint,
 * or the foreground chosen for a filled control. They are the pairs a user
 * reads in a badge, a banner and a primary button, so they are checked too. */
const PAIRS = [
  { fg: "verify", bg: "verify-soft", min: 65 },
  { fg: "success", bg: "success-soft", min: 65 },
  { fg: "warning", bg: "warning-soft", min: 65 },
  { fg: "danger", bg: "danger-soft", min: 65 },
  { fg: "signal-text", bg: "signal-soft", min: 65 },
  { fg: "on-danger", bg: "danger", min: 65 },
  // Dark on #FF8A5C tops out near 58 Lc; the button label is semibold 15 px.
  { fg: "on-signal", bg: "signal", min: 55 }
] as const;

const MIN_NON_TEXT_RATIO = 3; // WCAG 1.4.11, control boundaries
const MIN_TEXT_RATIO = 4.5; // WCAG 1.4.3 AA, normal text — the legal floor

function hslToRgb(h: number, s: number, l: number): RGB {
  const sat = s / 100;
  const lig = l / 100;
  const c = (1 - Math.abs(2 * lig - 1)) * sat;
  const hp = h / 60;
  const x = c * (1 - Math.abs((hp % 2) - 1));
  let r = 0;
  let g = 0;
  let b = 0;

  if (hp < 1) [r, g, b] = [c, x, 0];
  else if (hp < 2) [r, g, b] = [x, c, 0];
  else if (hp < 3) [r, g, b] = [0, c, x];
  else if (hp < 4) [r, g, b] = [0, x, c];
  else if (hp < 5) [r, g, b] = [x, 0, c];
  else [r, g, b] = [c, 0, x];

  const m = lig - c / 2;
  return [Math.round((r + m) * 255), Math.round((g + m) * 255), Math.round((b + m) * 255)];
}

const srgbToLinear = (v: number): number => {
  const s = v / 255;
  return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
};

function wcagRatio(a: RGB, b: RGB): number {
  const la =
    0.2126 * srgbToLinear(a[0]) + 0.7152 * srgbToLinear(a[1]) + 0.0722 * srgbToLinear(a[2]);
  const lb =
    0.2126 * srgbToLinear(b[0]) + 0.7152 * srgbToLinear(b[1]) + 0.0722 * srgbToLinear(b[2]);
  const [hi, lo] = la > lb ? [la, lb] : [lb, la];
  return (hi + 0.05) / (lo + 0.05);
}

function apcaY([r, g, b]: RGB): number {
  const y =
    0.2126729 * (r / 255) ** 2.4 + 0.7151522 * (g / 255) ** 2.4 + 0.072175 * (b / 255) ** 2.4;
  const blkThrs = 0.022;
  const blkClmp = 1.414;
  return y > blkThrs ? y : y + (blkThrs - y) ** blkClmp;
}

/** APCA 0.0.98G. Positive Lc = dark text on light, negative = light on dark. */
export function apca(text: RGB, bg: RGB): number {
  const txtY = apcaY(text);
  const bgY = apcaY(bg);
  if (Math.abs(bgY - txtY) < 0.0005) return 0;

  const normBG = 0.56;
  const normTXT = 0.57;
  const revBG = 0.65;
  const revTXT = 0.62;
  const scale = 1.14;
  const offset = 0.027;
  const loClip = 0.1;

  if (bgY > txtY) {
    const sapc = (bgY ** normBG - txtY ** normTXT) * scale;
    return (sapc < loClip ? 0 : sapc - offset) * 100;
  }

  const sapc = (bgY ** revBG - txtY ** revTXT) * scale;
  return (sapc > -loClip ? 0 : sapc + offset) * 100;
}

function parseTokens(block: string): Tokens {
  const tokens: Tokens = new Map();
  const pattern = /--m1-([a-z0-9-]+):\s*([\d.]+)\s+([\d.]+)%\s+([\d.]+)%/g;
  for (const match of block.matchAll(pattern)) {
    tokens.set(match[1], { h: Number(match[2]), s: Number(match[3]), l: Number(match[4]) });
  }
  return tokens;
}

function rgbOf(tokens: Tokens, name: string): RGB | null {
  const token = tokens.get(name);
  return token ? hslToRgb(token.h, token.s, token.l) : null;
}

function main(): void {
  const css = readFileSync(new URL("../src/m1/m1.css", import.meta.url), "utf8");

  const darkStart = css.indexOf(":is([data-m1-app], [data-m1-portal]).dark");
  if (darkStart < 0) throw new Error("could not locate the dark token block in m1.css");

  // The always-dark auth panel repeats part of the dark ramp later in the file.
  // Stop the dark slice at its selector: `parseTokens` keeps the last write, so
  // reading past it would measure the panel's copy and let the two drift apart
  // without the gate noticing.
  const panelStart = css.indexOf("\n.m1-auth-panel {", darkStart);
  if (panelStart < 0) throw new Error("could not locate the .m1-auth-panel block in m1.css");

  const lightBlock = css.slice(0, darkStart);
  const darkBlock = css.slice(darkStart, panelStart);
  const light = parseTokens(lightBlock);
  const dark = parseTokens(darkBlock);

  const failures: string[] = [];

  // The panel sits outside both theme slices because it is always dark; a
  // missing override there silently inherits a light token on #0F0D0B. Every
  // token it repeats has to hold the dark-ramp value, not a second opinion.
  const panel = parseTokens(css.slice(panelStart));

  // Every token the panel touches, not just the ones it happens to repeat:
  // a state minted in the ramp but never mirrored here would inherit the light
  // value on the panel's near-black ground. `--m1-disabled` is a `var()` in the
  // ramp, so it resolves to surface-2 instead of parsing as a literal.
  const PANEL_MIRRORS = [
    "ink",
    "ink-2",
    "ink-3",
    "ink-4",
    "signal",
    "signal-hover",
    "signal-soft",
    "signal-text",
    "on-signal",
    "verify",
    "verify-soft",
    "success",
    "success-soft",
    "danger",
    "danger-hover",
    "danger-soft",
    "on-danger",
    "warning",
    "warning-soft",
    "disabled",
    "disabled-ink"
  ] as const;

  const rampValue = (name: string) =>
    dark.get(name) ?? (name === "disabled" ? dark.get("surface-2") : undefined);

  // The panel's ink is `var(--m1-auth-ink)`; resolve the alias before comparing.
  const panelValue = (name: string) =>
    panel.get(name) ?? (name === "ink" ? dark.get("auth-ink") : undefined);

  for (const [name, value] of panel) {
    const ramp = rampValue(name);
    if (!ramp) continue;
    if (ramp.h !== value.h || ramp.s !== value.s || ramp.l !== value.l) {
      failures.push(
        `auth panel: --m1-${name} is ${value.h} ${value.s}% ${value.l}%, ` +
          `but the dark ramp is ${ramp.h} ${ramp.s}% ${ramp.l}%`
      );
    }
  }

  for (const name of PANEL_MIRRORS) {
    if (!panelValue(name)) {
      failures.push(`auth panel: --m1-${name} is not mirrored from the dark ramp`);
    }
  }
  let checked = 0;

  for (const [theme, tokens] of [
    ["light", light],
    ["dark", dark]
  ] as const) {
    console.log(`\n${theme}`);

    for (const [tokenName, baseMinimum] of Object.entries(THRESHOLDS)) {
      const minimum =
        theme === "dark"
          ? (DARK_FLOORS[tokenName as keyof typeof THRESHOLDS] ?? baseMinimum)
          : baseMinimum;
      const fg = rgbOf(tokens, tokenName);
      if (!fg) {
        failures.push(`${theme}: --m1-${tokenName} is not defined`);
        continue;
      }

      let worst = { surface: "", lc: Number.POSITIVE_INFINITY };
      let worstRatioPair = { surface: "", ratio: Number.POSITIVE_INFINITY };
      for (const surface of SURFACES) {
        const bg = rgbOf(tokens, surface);
        if (!bg) {
          failures.push(
            `${theme}: surface --m1-${surface} is not defined; the pair was not checked`
          );
          continue;
        }
        const lc = Math.abs(apca(fg, bg));
        if (lc < worst.lc) worst = { surface, lc };
        const ratio = wcagRatio(fg, bg);
        if (ratio < worstRatioPair.ratio) worstRatioPair = { surface, ratio };
        checked += 1;
      }

      const passApca = worst.lc >= minimum;
      const passWcag = worstRatioPair.ratio >= MIN_TEXT_RATIO;
      console.log(
        `  ${tokenName.padEnd(12)} Lc ${worst.lc.toFixed(1).padStart(5)} on ${worst.surface.padEnd(9)} (min ${minimum}) ${passApca ? "ok" : "FAIL"}` +
          `   WCAG ${worstRatioPair.ratio.toFixed(2).padStart(5)}:1 (min 4.5) ${passWcag ? "ok" : "FAIL"}`
      );
      if (!passApca)
        failures.push(
          `${theme}: --m1-${tokenName} is ${worst.lc.toFixed(1)} Lc on ${worst.surface}, needs ${minimum}`
        );
      if (!passWcag)
        failures.push(
          `${theme}: --m1-${tokenName} is ${worstRatioPair.ratio.toFixed(2)}:1 on ${worstRatioPair.surface}, needs 4.5:1`
        );
    }

    const lineStrong = rgbOf(tokens, "line-strong");
    if (lineStrong) {
      let worst = { surface: "", ratio: Number.POSITIVE_INFINITY };
      for (const surface of SURFACES) {
        const bg = rgbOf(tokens, surface);
        if (!bg) {
          failures.push(
            `${theme}: surface --m1-${surface} is not defined; line-strong was not checked`
          );
          continue;
        }
        const ratio = wcagRatio(lineStrong, bg);
        if (ratio < worst.ratio) worst = { surface, ratio };
        checked += 1;
      }
      const pass = worst.ratio >= MIN_NON_TEXT_RATIO;
      console.log(
        `  ${"line-strong".padEnd(12)} worst ${worst.ratio.toFixed(2).padStart(5)}:1 on ${worst.surface.padEnd(9)} (min 3) ${pass ? "ok" : "FAIL"}`
      );
      if (!pass)
        failures.push(
          `${theme}: --m1-line-strong is ${worst.ratio.toFixed(2)}:1 on ${worst.surface}, needs 3:1`
        );
    }

    for (const pair of PAIRS) {
      const fg = rgbOf(tokens, pair.fg);
      const bg = rgbOf(tokens, pair.bg);
      if (!fg) {
        failures.push(`${theme}: --m1-${pair.fg} is not defined`);
        continue;
      }
      if (!bg) {
        failures.push(`${theme}: --m1-${pair.bg} is not defined; the pair was not checked`);
        continue;
      }
      const lc = Math.abs(apca(fg, bg));
      const ratio = wcagRatio(fg, bg);
      const passApca = lc >= pair.min;
      const passWcag = ratio >= MIN_TEXT_RATIO;
      checked += 1;
      console.log(
        `  ${`${pair.fg}/${pair.bg}`.padEnd(26)} Lc ${lc.toFixed(1).padStart(5)} (min ${pair.min}) ${passApca ? "ok" : "FAIL"}` +
          `   WCAG ${ratio.toFixed(2).padStart(5)}:1 (min 4.5) ${passWcag ? "ok" : "FAIL"}`
      );
      if (!passApca)
        failures.push(
          `${theme}: --m1-${pair.fg} on --m1-${pair.bg} is ${lc.toFixed(1)} Lc, needs ${pair.min}`
        );
      if (!passWcag)
        failures.push(
          `${theme}: --m1-${pair.fg} on --m1-${pair.bg} is ${ratio.toFixed(2)}:1, needs 4.5:1`
        );
    }
  }

  const expectedPairs = ((Object.keys(THRESHOLDS).length + 1) * SURFACES.length + PAIRS.length) * 2;
  console.log(`\n${checked} pairs checked (expected ${expectedPairs})`);
  if (checked !== expectedPairs) {
    failures.push(
      `checked ${checked} pairs, expected ${expectedPairs} — a token or surface is missing`
    );
  }

  if (failures.length > 0) {
    console.error(`\n${failures.length} contrast failure(s):`);
    for (const failure of failures) console.error(`  ${failure}`);
    process.exit(1);
  }

  console.log("All pairs pass.");
}

if (import.meta.main) main();
