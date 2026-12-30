/**
 * The Android frame's colours are a copy of the page's Paper Desk tokens: the
 * window background, and the accents Android draws itself (selection handles,
 * carets, native `<select>` popups).
 *
 * `m1.css` is the source. A copy that is not checked is a copy that drifts, so
 * this test reads both resource files and compares them with the token
 * comments in `m1.css` — and requires day and night to declare the same names.
 */

import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const ROOT = resolve(import.meta.dir, "../..");

/** The token comments in `m1.css` are the source of truth for these values. */
function cssTokens(selector: string): Map<string, string> {
  const css = readFileSync(resolve(ROOT, "src/m1/m1.css"), "utf8");
  const start = css.indexOf(selector);
  expect(start).toBeGreaterThan(-1);
  const block = css.slice(start, css.indexOf("}", start));
  const tokens = new Map<string, string>();
  for (const match of block.matchAll(/--m1-([a-z0-9-]+):[^;]+;\s*\/\*\s*(#[0-9A-Fa-f]{6})/g)) {
    tokens.set(match[1], match[2].toUpperCase());
  }
  return tokens;
}

function resourceColors(path: string): Map<string, string> {
  const xml = readFileSync(resolve(ROOT, path), "utf8");
  const colors = new Map<string, string>();
  for (const match of xml.matchAll(/<color name="(m1_[a-z0-9_]+)">#([0-9A-Fa-f]{8})<\/color>/g)) {
    colors.set(match[1], `#${match[2].slice(2).toUpperCase()}`);
  }
  return colors;
}

const LIQUID = ":is([data-m1-app], [data-m1-portal]) {";
const NIGHT = ".dark :is([data-m1-app], [data-m1-portal]) {";

test("the Android frame carries the page's canvas and signal tokens", () => {
  const light = cssTokens(LIQUID);
  const dark = cssTokens(NIGHT);
  const lightRes = resourceColors("src-tauri/gen/android/app/src/main/res/values/colors.xml");
  const nightRes = resourceColors(
    "src-tauri/gen/android/app/src/main/res/values-night/colors.xml"
  );

  expect(light.size).toBeGreaterThan(0);
  expect([...lightRes.keys()].sort()).toEqual([...nightRes.keys()].sort());
  for (const [name, color] of lightRes) {
    expect(light.get(name.replace(/^m1_/, "").replace(/_/g, "-"))).toBe(color);
  }
  for (const [name, color] of nightRes) {
    expect(dark.get(name.replace(/^m1_/, "").replace(/_/g, "-"))).toBe(color);
  }
});

test("the theme paints the window with the canvas and clears both bars", () => {
  for (const path of [
    "src-tauri/gen/android/app/src/main/res/values/themes.xml",
    "src-tauri/gen/android/app/src/main/res/values-night/themes.xml"
  ]) {
    const theme = readFileSync(resolve(ROOT, path), "utf8");
    expect(theme).toContain('<item name="android:windowBackground">@color/m1_canvas</item>');
    // The page draws under the navigation bar, so an opaque colour here would
    // paint a strip across it. The window background is what stays canvas.
    expect(theme).toContain(
      '<item name="android:navigationBarColor">@android:color/transparent</item>'
    );
    expect(theme).toContain('<item name="android:colorAccent">@color/m1_signal_text</item>');
  }
});
