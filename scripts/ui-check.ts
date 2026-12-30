#!/usr/bin/env bun
/**
 * Static enforcement of the design contract in DESIGN.md.
 *
 * The repository already violates most of these rules; that is expected. The
 * baseline records the current state per file so this check fails only when a
 * violation is *added*. Over time the baseline shrinks to zero.
 *
 * Spacing is measured by value, not by count. A file's entry records how many
 * margin utilities it uses and which distinct spacing values those uses resolve
 * to. A new value fails even when the total count is unchanged, so replacing
 * `mt-2` with `mt-[13px]` cannot pass as "one margin, same as before".
 *
 * `layout-spacing` is the same test for the container side of the contract:
 * `gap-*`, `p*` and `space-*`, plus the two bypasses that carry spacing
 * without a utility name (arbitrary properties and inline declarations). It is
 * scoped to the files this delivery brings onto the scale, because the rest of
 * `src/m1` is a documented follow-up. Only off-scale utility values are
 * charged, so a file stays clean while it uses the six steps.
 *
 * The scan is static: it reads source text, not the rendered tree. A utility on
 * an element that `opacity-0` hides, or in a branch that never runs, still
 * counts; a class assembled at runtime is missed. Rendered visibility is
 * `ui:shot`'s job, not this gate's.
 *
 *   bun scripts/ui-check.ts                  compare against the baseline
 *   bun scripts/ui-check.ts --report         print the report, never fail
 *   bun scripts/ui-check.ts --update-baseline [--allow-growth]
 *
 * The rendered counterpart is `ui:rhythm`. It is a separate gate, not part of
 * this script, because it needs a Storybook build and a Chromium binary.
 */

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

const ROOT = process.cwd();
const BASELINE_PATH = resolve(ROOT, "scripts/ui-check-baseline.json");
const SRC = "src/m1";

/** DESIGN.md → Spacing. Six steps; the per-file budget is their cardinality. */
const SPACING_SCALE_PX = [4, 8, 12, 16, 24, 32];
const SPACING_BUDGET = SPACING_SCALE_PX.length;

type SpacingUse = { token: string; px: number | null; key: string; uses: number };
type FileRecord = { count: number; values: Map<string, SpacingUse> };
export type Violations = Map<string, Map<string, FileRecord>>;
type BaselineEntry = { count: number; values?: string[] };
type Baseline = Record<string, BaselineEntry>;
type CountGrowth = { key: string; rule: string; file: string; before: number; after: number };
type NewValue = { file: string; value: SpacingUse };

const TYPE_SIZES = new Set([11, 13, 15, 17, 22, 26, 30]);
const RADII = new Set([0, 9, 14, 18, 999]);
const TYPE_UTILITIES = /\btext-(xs|sm|base|lg|xl|2xl|3xl|4xl)\b/g;
const MARGIN_UTILITIES =
  /(?<![\w-])(-?(?:mt|mb|my|ms|me|space-[xy])-(?:\d+(?:\.\d+)?|px|\[[^\]]+\]))/g;

/**
 * Container spacing: `gap-*`, every `p*` side, and `space-*`. The alternation
 * lists the longest prefixes first so `px-4` is not read as `p` plus `x-4`.
 */
const LAYOUT_UTILITIES =
  /(?<![\w-])(-?(?:gap-x|gap-y|gap|space-x|space-y|px|py|pt|pr|pb|pl|ps|pe|p)-(?:\d+(?:\.\d+)?|px|\[[^\]]+\]))/g;

/**
 * Arbitrary CSS properties that carry spacing: `[gap:10px]`, `[padding:13px]`,
 * `[row-gap:9px]`, `[margin-left:7px]`, the logical longhands
 * (`[padding-inline-start:13px]`, `[margin-block:10px]`) and the trailing
 * important forms (`[gap:10px]!`, `[gap:10px!important]`). The arbitrary form
 * bypasses the named step, so an absolute value is charged; `calc()`, `env()`,
 * percentages and variables have no literal px meaning and stay geometry.
 *
 * `inset-*` is not in the list: it positions a surface (a layout constant)
 * rather than spacing its children.
 */
const ARBITRARY_SPACING_PROPERTY =
  /(?<![\w-])\[(?:gap|row-gap|column-gap|padding(?:-(?:inline-start|inline-end|block-start|block-end|top|right|bottom|left|inline|block))?|margin(?:-(?:inline-start|inline-end|block-start|block-end|top|right|bottom|left|inline|block))?)\s*:\s*([^\]]+)\]!?/g;

/**
 * Inline `style={{ ... }}` blocks. Inline spacing is a bypass of both the scale
 * and the container-owns-spacing rule: an absolute value is charged wherever it
 * appears, including one that happens to equal a step. `calc()`, `env()`,
 * percentages and variables stay geometry.
 */
const INLINE_STYLE_BLOCK = /\bstyle=\{\{([\s\S]*?)\}\}/g;
const INLINE_SPACING_DECLARATION =
  /(?<![\w-])(?:"|')?(gap|rowGap|columnGap|padding(?:InlineStart|InlineEnd|BlockStart|BlockEnd|Top|Right|Bottom|Left|Inline|Block)?|margin(?:InlineStart|InlineEnd|BlockStart|BlockEnd|Top|Right|Bottom|Left|Inline|Block)?)(?:"|')?\s*:\s*("[^"]*"|'[^']*'|`[^`]*`|[^,}]+)/g;

/**
 * The surfaces this delivery fixes. Everything else in `src/m1` keeps its
 * current state and is named as a follow-up in DESIGN.md; a rule scoped away
 * from a surface must not be read as proof that the surface is fixed.
 */
const LAYOUT_SPACING_FILES = new Set([
  "src/m1/M1Chat.tsx",
  "src/m1/M1Composer.tsx",
  "src/m1/M1Sidebar.tsx"
]);
const LAYOUT_SPACING_DIRS = ["src/m1/chat/"];

function isLayoutSpacingFile(relPath: string): boolean {
  if (LAYOUT_SPACING_FILES.has(relPath)) return true;
  return LAYOUT_SPACING_DIRS.some((dir) => relPath.startsWith(dir));
}

const WEIGHT_UTILITIES = /\bfont-(thin|extralight|light|bold|extrabold|black)\b/g;
const CSS_WEIGHT = /font-weight:\s*(\d{3})\b/g;
const RADIUS_UTILITIES = /\brounded-(xl|2xl|3xl)(?![-\w])/g;
const COLOR_UTILITIES =
  /\b(bg|text|border|ring|from|to|via)-(red|blue|green|purple|pink|indigo|violet|orange|amber|yellow|lime|emerald|teal|cyan|sky|rose|fuchsia|slate|gray|zinc|neutral|stone)-(\d{2,3})\b/g;
const ARBITRARY_TYPE = /text-\[(\d*\.?\d+)(rem|px)\]/g;
const ARBITRARY_RADIUS = /rounded-\[([^\]]+)\]/g;
const HEX = /#[0-9a-fA-F]{3,8}\b/g;
const CSS_FONT_SIZE = /font-size:\s*([\d.]+)(rem|px)/g;
const CSS_RADIUS = /border-radius:\s*([^;]+);/g;

/**
 * `--m1-ink-4` is a disabled-mark ink, never a text ink: 2.57:1 on canvas in
 * light and 4.2:1 on surface-2 in dark, under WCAG AA's 4.5:1 for normal text.
 * A colour scoped to a descendant svg (`[&_svg]:text-m1-ink-4`) is a
 * mark and is allowed. A colour on the element itself is presumed to land on
 * text, which is the default an icon-only control also has to opt out of.
 */
const INK_4_AS_TEXT = /(?<!\[&_svg\]:)\btext-m1-ink-4\b/g;

function toPx(value: string, unit: string): number {
  return unit === "rem" ? Number(value) * 16 : Number(value);
}

/**
 * The one off-scale size that is allowed, and only where it is a platform
 * floor: iOS Safari zooms the page when a focused form control's font-size is
 * under 16px, and does not zoom back out. `m1.css` raises controls to 16px
 * inside a `(pointer: coarse)` block; DESIGN.md records it as a floor, not a
 * step. Allowing it by position and selector — not by adding 16 to the scale —
 * keeps every other off-scale size, and 16px anywhere else, a violation.
 */
const FOCUS_ZOOM_FLOOR_PX = 16;

/** Source ranges covered by a `(pointer: coarse)` media block. */
function coarsePointerRanges(text: string): Array<{ start: number; end: number }> {
  const ranges: Array<{ start: number; end: number }> = [];

  for (const match of text.matchAll(/@media[^{]*\(pointer:\s*coarse\)[^{]*\{/g)) {
    const start = (match.index ?? 0) + match[0].length - 1;
    let depth = 0;

    for (let index = start; index < text.length; index += 1) {
      if (text[index] === "{") depth += 1;
      if (text[index] !== "}") continue;
      depth -= 1;
      if (depth === 0) {
        ranges.push({ start, end: index });
        break;
      }
    }
  }

  return ranges;
}

/** The selector of the rule that owns the declaration at `index`. */
function enclosingSelector(text: string, index: number, floor: number): string {
  const open = text.lastIndexOf("{", index);
  if (open <= floor) return "";
  const previous = text.lastIndexOf("}", open);
  const start = previous < floor ? floor : previous + 1;
  return text.slice(start, open);
}

function isFocusZoomFloor(
  text: string,
  index: number,
  px: number,
  ranges: Array<{ start: number; end: number }>
): boolean {
  if (Math.abs(px - FOCUS_ZOOM_FLOOR_PX) > 0.01) return false;

  for (const range of ranges) {
    if (index <= range.start || index >= range.end) continue;
    const selector = enclosingSelector(text, index, range.start);
    return /(^|[\s,>+~])(input|textarea|select)\b|\bm1-field-input\b/.test(selector);
  }

  return false;
}

/**
 * 700 is the display face's weight: three structural heading levels, markdown
 * headings and the wordmark. It is allowed by selector, not added to the scale,
 * so 700 anywhere else stays a violation. The `:is(h1, h2, h3)` group needs the
 * lookbehind class of boundary rather than a selector split: a comma inside the
 * parentheses is still the same rule.
 */
function isDisplayWeight(text: string, index: number): boolean {
  // The rule's own comment sits between the previous rule and the selector
  // brace; it may discuss h4–h6, so it must not decide the answer.
  const selector = enclosingSelector(text, index, 0).replace(/\/\*[\s\S]*?\*\//g, "");
  if (!selector.trim()) return false;
  const display = /(^|[\s,>+~(])h[1-3](?![\w-])|\.m1-wordmark\b/.test(selector);
  const nonDisplay = /(^|[\s,>+~(])h[4-6](?![\w-])/.test(selector);
  return display && !nonDisplay;
}

/** Three radii plus a pill. Percentages and anything >= 999px are pills. */
function radiusValueIsAllowed(raw: string): boolean {
  const value = raw.trim();
  if (!value) return true;
  if (value.endsWith("%")) return true;

  const px = value.endsWith("rem")
    ? Number.parseFloat(value) * 16
    : value.endsWith("px")
      ? Number.parseFloat(value)
      : Number.NaN;

  if (!Number.isFinite(px)) return true;
  if (px >= 999) return true;
  return [...RADII].some((radius) => Math.abs(radius - px) < 0.01);
}

/**
 * Remove JS/TS comments before scanning class strings. A comment is not a use:
 * `chat/M1DayDivider.tsx` discusses `first:mt-0` in prose and must not be
 * charged for it. String literals are copied verbatim, so `//` inside a URL
 * survives.
 *
 * The failure direction is deliberate. JSX prose such as "Don't" can open a
 * false string state, which keeps a later comment instead of stripping it. That
 * over-counts, which is visible; stripping real code would hide a violation.
 */
function stripComments(text: string): string {
  let output = "";
  let index = 0;

  while (index < text.length) {
    const character = text[index];
    const next = text[index + 1];

    if (character === '"' || character === "'" || character === "`") {
      const quote = character;
      output += character;
      index += 1;

      while (index < text.length) {
        const inside = text[index];
        output += inside;
        index += 1;

        if (inside === "\\") {
          if (index < text.length) {
            output += text[index];
            index += 1;
          }
          continue;
        }
        if (inside === quote) break;
      }
      continue;
    }

    if (character === "/" && next === "/") {
      while (index < text.length && text[index] !== "\n") index += 1;
      continue;
    }

    if (character === "/" && next === "*") {
      index += 2;
      while (index < text.length && !(text[index] === "*" && text[index + 1] === "/")) {
        if (text[index] === "\n") output += "\n";
        index += 1;
      }
      index += 2;
      continue;
    }

    output += character;
    index += 1;
  }

  return output;
}

function pxUse(px: number): { px: number; key: string } {
  const rounded = Math.round(px * 1000) / 1000;
  return { px: rounded, key: `${rounded}px` };
}

/**
 * Resolve a margin/space utility to the value it sets, in px. Numeric Tailwind
 * steps are 0.25rem = 4px each. Arbitrary values are parsed where they are
 * absolute; viewport, percentage and calc values have no px meaning and keep
 * their literal key (`18vh`) as geometry, not as a spacing step.
 */
function spacingUse(token: string): { px: number | null; key: string } {
  const arbitrary = /\[([^\]]+)\]$/.exec(token);
  if (arbitrary) {
    const inner = arbitrary[1].trim();
    const px = /^(\d*\.?\d+)px$/.exec(inner);
    if (px) return pxUse(Number(px[1]));
    const rem = /^(\d*\.?\d+)rem$/.exec(inner);
    if (rem) return pxUse(Number(rem[1]) * 16);
    return { px: null, key: inner };
  }

  const step = /-(\d+(?:\.\d+)?|px)$/.exec(token);
  if (!step) return { px: null, key: token };
  if (step[1] === "px") return pxUse(1);
  return pxUse(Number(step[1]) * 4);
}

function isScaleValue(px: number): boolean {
  return SPACING_SCALE_PX.some((step) => Math.abs(step - px) < 0.01);
}

function sortValues<T extends { px: number | null; key: string }>(values: T[]): T[] {
  return [...values].sort((a, b) => {
    if (a.px !== null && b.px !== null) return a.px - b.px;
    if (a.px !== null) return -1;
    if (b.px !== null) return 1;
    return a.key.localeCompare(b.key);
  });
}

/**
 * `outline-none` is only a violation when it removes focus without a
 * replacement on the same element. Programmatic focus targets (`tabIndex={-1}`)
 * do not need a ring, and a focus ring, border, outline, or shadow counts as a
 * replacement. An outline only counts when it has an explicit non-zero width;
 * a bare `outline` utility sets the style but draws nothing.
 *
 * Two cases need an explicit, per-line opt-out rather than a heuristic:
 * Radix focuses dialogs and draws focus inside them, and a composer textarea
 * shows focus on its container. Both carry `ui-focus: <reason>` on the line or
 * the line above. A file-level exemption was removed because one incidental
 * `focus-within:` used to forgive every `outline-none` in a 700-line file.
 */
function countUnreplacedOutlineNone(text: string): number {
  const lines = text.split("\n");
  const REPLACEMENT =
    /(focus|focus-visible|focus-within):(ring-(?!0\b)\d|ring-\[(?!0)|border-(?!0\b|transparent)|outline-(?!offset-|none\b|0\b)(?:\d|\[(?!0(?:px)?\])))|ring-\[(?!0)/;
  let count = 0;

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (!/outline-none|outline:\s*none/.test(line)) continue;
    if (REPLACEMENT.test(line)) continue;

    const pragma =
      /ui-focus:\s*(.+)$/.exec(line) ?? /ui-focus:\s*(.+)$/.exec(index > 0 ? lines[index - 1] : "");
    if (pragma && pragma[1].trim().length >= 8) continue;

    const context = lines.slice(Math.max(0, index - 3), index + 1).join("\n");
    if (/tabIndex=\{-1\}/.test(context)) continue;

    count += 1;
  }

  return count;
}

function recordFor(store: Violations, rule: string, file: string): FileRecord {
  if (!store.has(rule)) store.set(rule, new Map());
  const files = store.get(rule)!;
  if (!files.has(file)) files.set(file, { count: 0, values: new Map() });
  return files.get(file)!;
}

function bump(store: Violations, rule: string, file: string, count = 1): void {
  if (count === 0) return;
  recordFor(store, rule, file).count += count;
}

function bumpSpacing(store: Violations, file: string, token: string): void {
  const record = recordFor(store, "margin-spacing", file);
  record.count += 1;

  const { px, key } = spacingUse(token);
  // A zero margin is a reset, not a spacing step: it is counted (the utility is
  // still a margin) but it carries no value and cannot affect rhythm.
  if (px === 0) return;

  const existing = record.values.get(key) ?? { token, px, key, uses: 0 };
  existing.uses += 1;
  record.values.set(key, existing);
}

/**
 * Resolve a literal CSS/JSX length to px. Numeric JSX values are px; `px` and
 * `rem` are absolute. Anything else — `calc()`, `env()`, percentages, `var()`,
 * a variable name — has no literal px meaning and returns null (geometry).
 */
function literalPx(raw: string): number | null {
  const value = raw
    .trim()
    .replace(/^["'`]|["'`]$/g, "")
    .replace(/\s*!\s*important\s*$/i, "")
    .replace(/!$/, "")
    .trim();
  if (value === "") return null;

  const px = /^(-?\d*\.?\d+)px$/.exec(value);
  if (px) return pxUse(Number(px[1])).px;

  const rem = /^(-?\d*\.?\d+)rem$/.exec(value);
  if (rem) return pxUse(Number(rem[1]) * 16).px;

  if (/^-?\d*\.?\d+$/.test(value)) return pxUse(Number(value)).px;
  return null;
}

function chargeLayoutSpacing(
  store: Violations,
  file: string,
  token: string,
  px: number
): void {
  // A zero length is a reset, not a spacing step.
  if (px === 0) return;

  const { key } = pxUse(px);
  const record = recordFor(store, "layout-spacing", file);
  record.count += 1;
  const existing = record.values.get(key) ?? { token, px, key, uses: 0 };
  existing.uses += 1;
  record.values.set(key, existing);
}

/**
 * Charge container spacing only when it leaves the scale.
 *
 * Standard utilities resolve through the same 4px steps as margins; an
 * off-scale one is charged. The arbitrary forms — `p-[13px]`, `[gap:13px]`,
 * `style={{ gap: 13 }}` — are bypasses of the named step, so an absolute value
 * is charged even when it equals one (`gap-[16px]` is not `gap-4`). Values with
 * no px meaning are geometry rather than steps.
 */
function bumpLayoutSpacing(store: Violations, file: string, token: string): void {
  const arbitrary = /\[([^\]]+)\]$/.exec(token);
  const { px } = spacingUse(token);

  if (arbitrary) {
    if (px === null) return;
  } else if (px === null || px === 0 || isScaleValue(px)) {
    return;
  }

  chargeLayoutSpacing(store, file, token, px);
}

/** Surfaces M1 renders that live outside `src/m1`, plus the reference stories. */
const TYPE_ROOTS = ["src/components", "src/stories"];

/**
 * The type contract is repo-wide, not M1-only: a legacy primitive or a story
 * fixture can put an off-scale size on an M1 screen. Only the type rules run
 * against these roots; the other rules keep their M1 baseline.
 */
function scanTypeOnly(store: Violations, relPath: string, text: string): void {
  if (relPath.endsWith(".css")) {
    const coarseRanges = coarsePointerRanges(text);
    for (const match of text.matchAll(CSS_FONT_SIZE)) {
      const px = toPx(match[1], match[2]);
      if ([...TYPE_SIZES].some((size) => Math.abs(size - px) < 0.01)) continue;
      if (isFocusZoomFloor(text, match.index ?? 0, px, coarseRanges)) continue;
      bump(store, "type-size", relPath, 1);
    }
    return;
  }

  for (const _ of text.matchAll(TYPE_UTILITIES)) bump(store, "type-size", relPath, 1);
  for (const _ of text.matchAll(ARBITRARY_TYPE)) bump(store, "type-size", relPath, 1);
}

export function scanFile(store: Violations, relPath: string, text: string): void {
  const isTsx = relPath.endsWith(".tsx");
  const isCss = relPath.endsWith(".css");
  const source = isTsx ? stripComments(text) : text;

  if (isTsx) {
    for (const _ of text.matchAll(TYPE_UTILITIES)) {
      bump(store, "type-size", relPath, 1);
    }

    // No arbitrary type sizes: the scale lives in tailwind.config.cjs.
    for (const _ of text.matchAll(ARBITRARY_TYPE)) bump(store, "type-size", relPath, 1);

    // Disabled marks may use the mark ink; text may not.
    for (const _ of text.matchAll(INK_4_AS_TEXT)) bump(store, "ink-4-as-text", relPath, 1);

    for (const match of source.matchAll(MARGIN_UTILITIES)) {
      bumpSpacing(store, relPath, match[1]);
    }

    if (isLayoutSpacingFile(relPath)) {
      for (const match of source.matchAll(LAYOUT_UTILITIES)) {
        bumpLayoutSpacing(store, relPath, match[1]);
      }

      // Arbitrary properties and inline styles are the two class-token holes:
      // they carry spacing without a utility name for the scan above to see.
      for (const match of source.matchAll(ARBITRARY_SPACING_PROPERTY)) {
        const px = literalPx(match[1]);
        if (px === null) continue;
        chargeLayoutSpacing(store, relPath, match[0], px);
      }

      for (const block of source.matchAll(INLINE_STYLE_BLOCK)) {
        for (const declaration of block[1].matchAll(INLINE_SPACING_DECLARATION)) {
          const px = literalPx(declaration[2]);
          if (px === null) continue;
          chargeLayoutSpacing(
            store,
            relPath,
            `style ${declaration[1]}: ${declaration[2].trim()}`,
            px
          );
        }
      }
    }
    for (const _ of text.matchAll(WEIGHT_UTILITIES)) bump(store, "font-weight", relPath, 1);
    for (const _ of text.matchAll(RADIUS_UTILITIES)) bump(store, "radius", relPath, 1);
    for (const _ of text.matchAll(COLOR_UTILITIES)) bump(store, "colour-utility", relPath, 1);

    // QR codes need literal black and white to stay scannable; not a token.
    if (!relPath.endsWith("link/qr.tsx")) {
      for (const _ of text.matchAll(HEX)) bump(store, "raw-hex", relPath, 1);
    }

    const arbitraryRadius = [...text.matchAll(ARBITRARY_RADIUS)];
    for (const match of arbitraryRadius) {
      for (const value of match[1].split(/[\s_/]+/)) {
        if (!radiusValueIsAllowed(value)) bump(store, "radius", relPath, 1);
      }
    }

    const outlineCount = countUnreplacedOutlineNone(text);
    if (outlineCount > 0) bump(store, "focus-removed", relPath, outlineCount);
  }

  if (isCss) {
    const coarseRanges = coarsePointerRanges(text);
    for (const match of text.matchAll(CSS_FONT_SIZE)) {
      const px = toPx(match[1], match[2]);
      if ([...TYPE_SIZES].some((size) => Math.abs(size - px) < 0.01)) continue;
      if (isFocusZoomFloor(text, match.index ?? 0, px, coarseRanges)) continue;
      bump(store, "type-size", relPath, 1);
    }

    for (const match of text.matchAll(CSS_RADIUS)) {
      for (const value of match[1].split(/[\s/]+/)) {
        if (!radiusValueIsAllowed(value)) bump(store, "radius", relPath, 1);
      }
    }

    for (const match of text.matchAll(CSS_WEIGHT)) {
      if (["400", "500", "600"].includes(match[1])) continue;
      if (match[1] === "700" && isDisplayWeight(text, match.index ?? 0)) continue;
      bump(store, "font-weight", relPath, 1);
    }

    // `outline: none` in CSS needs a replacement in the same rule: a visible
    // box-shadow, a non-transparent border colour, or a real outline. A fixed
    // line window would read a neighbouring rule, so stop at the closing brace.
    const lines = text.split("\n");
    for (let index = 0; index < lines.length; index += 1) {
      if (!/outline:\s*(none|0)\b|outline-style:\s*none/.test(lines[index])) continue;

      const previous = index > 0 ? lines[index - 1] : "";
      const pragma = /ui-focus:\s*(.+)$/.exec(lines[index]) ?? /ui-focus:\s*(.+)$/.exec(previous);
      if (pragma && pragma[1].trim().length >= 8) continue;

      const block: string[] = [];
      for (let cursor = index; cursor < Math.min(lines.length, index + 12); cursor += 1) {
        block.push(lines[cursor]);
        if (lines[cursor].includes("}")) break;
      }
      const rule = block.join("\n");

      const replaced =
        /box-shadow:\s*(?!none\b)/.test(rule) ||
        /border-color:\s*(?!transparent\b)/.test(rule) ||
        /border:\s*\d+(?:\.\d+)?(?:px|rem)/.test(rule) ||
        /outline:\s*(?!none\b|0\b)/.test(rule);

      if (replaced) continue;
      bump(store, "focus-removed", relPath, 1);
    }
  }

  if (text.includes("--src-app")) bump(store, "legacy-token", relPath, 1);
}

/**
 * The design contract as one text. A compacted `DESIGN.md` is a map; its full
 * text lives beside it, and the token index and prose assertions still read
 * from there. Without this, compaction would silently delete the contract the
 * gate checks.
 */
function readDesignContract(): string | null {
  const compactedPath = resolve(ROOT, "docs/design/design-full.md");
  const designPath = resolve(ROOT, "DESIGN.md");
  const source = existsSync(compactedPath) ? compactedPath : designPath;
  return existsSync(source) ? readFileSync(source, "utf8") : null;
}

function scanUndocumentedTokens(store: Violations): void {
  const cssPath = resolve(ROOT, "src/m1/m1.css");
  const designText = readDesignContract();
  if (!existsSync(cssPath) || designText === null) return;

  const cssText = readFileSync(cssPath, "utf8");

  const tokens = new Set<string>();
  for (const match of cssText.matchAll(/(--m1-[a-z0-9-]+)\s*:/g)) tokens.add(match[1]);

  for (const token of tokens) {
    // Exact name, not a substring: --m1-ink must not be satisfied by --m1-ink-2.
    const pattern = new RegExp(`(?<![\\w-])${token}(?![\\w-])`);
    if (!pattern.test(designText)) bump(store, "undocumented-token", "src/m1/m1.css");
  }
}

function scanPrimitives(store: Violations): void {
  const dir = resolve(ROOT, "src/m1/ui");
  const inventoryPath = resolve(ROOT, "docs/design/agent-ui-composition.md");
  if (!existsSync(inventoryPath)) return;

  const inventoryText = readFileSync(inventoryPath, "utf8");

  for (const entry of new Bun.Glob("*.tsx").scanSync({ cwd: dir })) {
    if (entry.endsWith(".stories.tsx") || entry.endsWith(".test.tsx")) continue;
    const name = entry.replace(/\.tsx$/, "");
    if (!inventoryText.includes(name)) bump(store, "undocumented-primitive", `src/m1/ui/${entry}`);
  }
}

function collect(): Violations {
  const store: Violations = new Map();

  for (const relPath of new Bun.Glob("**/*.{tsx,css}").scanSync({ cwd: resolve(ROOT, SRC) })) {
    if (relPath.endsWith(".test.tsx") || relPath.endsWith(".stories.tsx")) continue;
    const absolute = resolve(ROOT, SRC, relPath);
    const text = readFileSync(absolute, "utf8");
    scanFile(store, `${SRC}/${relPath}`, text);
  }

  for (const root of TYPE_ROOTS) {
    for (const relPath of new Bun.Glob("**/*.{tsx,css}").scanSync({ cwd: resolve(ROOT, root) })) {
      if (root === "src/components" && /\.(test|stories)\.tsx$/.test(relPath)) continue;
      const absolute = resolve(ROOT, root, relPath);
      scanTypeOnly(store, `${root}/${relPath}`, readFileSync(absolute, "utf8"));
    }
  }

  // The global sheet sets inherited text. `body { font-size: 14px }` used to be
  // the off-scale default every screen inherited.
  const globalCss = resolve(ROOT, "src/index.css");
  if (existsSync(globalCss)) scanTypeOnly(store, "src/index.css", readFileSync(globalCss, "utf8"));

  scanUndocumentedTokens(store);
  scanPrimitives(store);

  return store;
}

function flatten(store: Violations): Baseline {
  const flat: Baseline = {};
  for (const [rule, files] of store) {
    for (const [file, record] of files) {
      const entry: BaselineEntry = { count: record.count };
      if (record.values.size > 0) {
        entry.values = sortValues([...record.values.values()]).map((value) => value.key);
      }
      flat[`${rule}|${file}`] = entry;
    }
  }
  return Object.fromEntries(Object.entries(flat).sort(([a], [b]) => a.localeCompare(b)));
}

function normaliseEntry(raw: unknown): BaselineEntry {
  if (typeof raw === "number") return { count: raw };
  if (typeof raw === "object" && raw !== null) {
    const entry = raw as { count?: unknown; values?: unknown };
    const count = typeof entry.count === "number" ? entry.count : 0;
    const values = Array.isArray(entry.values)
      ? entry.values.filter((value): value is string => typeof value === "string")
      : [];
    return values.length > 0 ? { count, values } : { count };
  }
  return { count: 0 };
}

function readBaseline(): Baseline {
  if (!existsSync(BASELINE_PATH)) return {};
  const raw = JSON.parse(readFileSync(BASELINE_PATH, "utf8")) as Record<string, unknown>;
  return Object.fromEntries(
    Object.entries(raw).map(([key, value]) => [key, normaliseEntry(value)])
  );
}

function serialiseBaseline(baseline: Baseline): string {
  const entries = Object.entries(baseline).map(([key, entry]) => {
    const values = entry.values?.length
      ? `,\n    "values": [${entry.values.map((value) => JSON.stringify(value)).join(", ")}]`
      : "";
    return `  ${JSON.stringify(key)}: {\n    "count": ${entry.count}${values}\n  }`;
  });
  return `{\n${entries.join(",\n")}\n}\n`;
}

function compare(
  store: Violations,
  baseline: Baseline
): { growth: CountGrowth[]; newValues: NewValue[] } {
  const growth: CountGrowth[] = [];
  const newValues: NewValue[] = [];

  for (const [rule, files] of store) {
    for (const [file, record] of files) {
      const key = `${rule}|${file}`;
      const before = baseline[key] ?? { count: 0 };
      if (record.count > before.count) {
        growth.push({ key, rule, file, before: before.count, after: record.count });
      }

      if (rule !== "margin-spacing" && rule !== "layout-spacing") continue;
      const known = new Set(before.values ?? []);
      for (const value of record.values.values()) {
        if (!known.has(value.key)) newValues.push({ file, value });
      }
    }
  }

  return { growth, newValues };
}

/** Baseline entries that no longer describe the tree, and can be tightened. */
function decreases(baseline: Baseline, current: Baseline): string[] {
  const decreased: string[] = [];
  for (const [key, before] of Object.entries(baseline)) {
    const after = current[key];
    if (!after) {
      if (before.count > 0) decreased.push(key);
      continue;
    }
    if (after.count < before.count) {
      decreased.push(key);
      continue;
    }
    if ((before.values ?? []).some((value) => !(after.values ?? []).includes(value))) {
      decreased.push(key);
    }
  }
  return decreased;
}

function printHeader(): void {
  console.log("ui:check — current state\n");
  console.log("  static scan of src/m1/**/*.{tsx,css}; tests and stories excluded");
  console.log("  type sizes also scan src/components, src/stories and src/index.css");
  console.log("  margins are read from source, not the rendered tree: hidden or");
  console.log("  never-rendered classes still count, runtime-built ones are missed");
  console.log("  comments are stripped from the margin and layout scans");
  console.log("  layout-spacing charges off-scale gap/padding utilities and any");
  console.log("  absolute arbitrary property or inline declaration in the scoped");
  console.log("  files, not every surface in src/m1\n");
}

function summarise(store: Violations): void {
  const rows = [...store.entries()].map(([rule, files]) => ({
    rule,
    files: files.size,
    total: [...files.values()].reduce((sum, record) => sum + record.count, 0)
  }));
  rows.sort((a, b) => b.total - a.total);

  if (rows.length === 0) {
    console.log("  clean — no violations");
    return;
  }

  const width = Math.max(...rows.map((row) => row.rule.length));
  for (const row of rows) {
    console.log(
      `  ${row.rule.padEnd(width)}  ${String(row.total).padStart(5)} occurrences  ${row.files} file(s)`
    );
  }
}

function printSpacing(store: Violations): void {
  const files = store.get("margin-spacing");
  if (!files || files.size === 0) return;

  const rows = [...files.entries()]
    .map(([file, record]) => ({
      file,
      count: record.count,
      values: sortValues([...record.values.values()])
    }))
    .sort((a, b) => b.count - a.count || a.file.localeCompare(b.file));

  const total = rows.reduce((sum, row) => sum + row.count, 0);
  const resets = rows.reduce(
    (sum, row) => sum + row.count - row.values.reduce((inner, value) => inner + value.uses, 0),
    0
  );
  const width = Math.max(...rows.map((row) => row.file.length));

  console.log(
    `\nmargin-spacing — ${total} uses in ${rows.length} files` +
      (resets > 0 ? ` (${resets} zero resets)` : "") +
      "\n"
  );
  console.log(`  ${"file".padEnd(width)}  uses  values  resolved values (px × uses)\n`);

  for (const row of rows) {
    const distinct = row.values.filter((value) => value.px !== null).length;
    const budget = distinct > SPACING_BUDGET ? " over" : "";
    const valueUses = row.values.reduce((inner, value) => inner + value.uses, 0);
    const resets = row.count - valueUses;
    const resetNote = resets > 0 ? `  (+${resets} reset${resets === 1 ? "" : "s"})` : "";
    const values = row.values
      .map((value) => `${value.px === null ? value.key : `${value.px}px`}×${value.uses}`)
      .join("  ");
    console.log(
      `  ${row.file.padEnd(width)}  ${String(row.count).padStart(4)}  ` +
        `${String(distinct).padStart(2)}/${SPACING_BUDGET}${budget.padEnd(9)}  ${values}${resetNote}`
    );
  }

  const aggregate = new Map<
    string,
    { px: number | null; key: string; uses: number; files: Set<string> }
  >();
  for (const [file, record] of files) {
    for (const value of record.values.values()) {
      const existing = aggregate.get(value.key) ?? {
        px: value.px,
        key: value.key,
        uses: 0,
        files: new Set<string>()
      };
      existing.uses += value.uses;
      existing.files.add(file);
      aggregate.set(value.key, existing);
    }
  }

  const all = sortValues([...aggregate.values()]);
  const offScale = all.filter((value) => value.px !== null && !isScaleValue(value.px));
  const geometry = all.filter((value) => value.px === null);

  const describe = (value: { key: string; uses: number; files: Set<string> }): string =>
    `${value.key} (${value.uses} use${value.uses === 1 ? "" : "s"}, ${value.files.size} file${
      value.files.size === 1 ? "" : "s"
    })`;

  console.log(`\n  scale        ${SPACING_SCALE_PX.join(" ")} px`);
  if (offScale.length > 0) {
    console.log(`  off-scale    ${offScale.map(describe).join(" · ")}`);
  }
  if (geometry.length > 0) {
    console.log(`  geometry     ${geometry.map(describe).join(" · ")} — not spacing steps`);
  }

  const over = rows.filter(
    (row) => row.values.filter((value) => value.px !== null).length > SPACING_BUDGET
  );
  if (over.length > 0) {
    console.log(
      `  over budget  ${over
        .map(
          (row) =>
            `${row.file} ${row.values.filter((value) => value.px !== null).length}/${SPACING_BUDGET}`
        )
        .join(", ")}`
    );
  }
}

function printLayoutSpacing(store: Violations): void {
  const files = store.get("layout-spacing");
  if (!files || files.size === 0) return;

  const rows = [...files.entries()]
    .map(([file, record]) => ({
      file,
      count: record.count,
      values: sortValues([...record.values.values()])
    }))
    .sort((a, b) => b.count - a.count || a.file.localeCompare(b.file));

  const total = rows.reduce((sum, row) => sum + row.count, 0);
  const width = Math.max(...rows.map((row) => row.file.length));

  console.log(
    `\nlayout-spacing — ${total} off-scale gap/padding use(s) in ${rows.length} file(s)` +
      "\n  scope: M1Chat.tsx, chat/**, M1Composer.tsx, M1Sidebar.tsx\n"
  );

  for (const row of rows) {
    const values = row.values.map((value) => `${value.key}×${value.uses}`).join("  ");
    console.log(`  ${row.file.padEnd(width)}  ${String(row.count).padStart(4)}  ${values}`);
  }
}

function printFailures(growth: CountGrowth[], newValues: NewValue[]): void {
  if (newValues.length > 0) {
    const ordered = [...newValues].sort(
      (a, b) => a.file.localeCompare(b.file) || a.value.key.localeCompare(b.value.key)
    );
    console.log(`\n${newValues.length} new spacing value(s) — not in the baseline:\n`);
    const allowed = `${SPACING_SCALE_PX.join("/")} px`;
    for (const { file, value } of ordered) {
      // On-scale values only ever reach here through an arbitrary or inline
      // form, so "on scale" would read like a pass. State the value, the
      // allowed set, and the form that made it a violation.
      const kind =
        value.px === null
          ? "geometry, not a spacing step"
          : isScaleValue(value.px)
            ? `arbitrary form of a step: ${value.px}px; allowed values are ${allowed}, but only as a named utility`
            : `off-scale: ${value.px}px; allowed values are ${allowed}`;
      console.log(`  +${value.key.padEnd(8)} ${file}  ${kind}  ${value.token}`);
    }
    console.log("\nA value fails even when the file's use count is unchanged.");
  }

  if (growth.length > 0) {
    const ordered = [...growth].sort(
      (a, b) => b.after - b.before - (a.after - a.before) || a.key.localeCompare(b.key)
    );
    console.log(`\n${growth.length} baseline entry(ies) grew:\n`);
    for (const item of ordered) {
      console.log(
        `  +${item.after - item.before}  ${item.rule}  ${item.file}  (${item.before} → ${item.after})`
      );
    }
  }
}

function main(): void {
  const args = process.argv.slice(2);
  const reportOnly = args.includes("--report");
  const updateBaseline = args.includes("--update-baseline");
  const allowGrowth = args.includes("--allow-growth");

  const store = collect();
  const current = flatten(store);
  const baseline = readBaseline();
  const { growth, newValues } = compare(store, baseline);

  if (updateBaseline) {
    // The baseline is a ratchet. Recording an increase is allowed, but only
    // deliberately: without this guard, `--update-baseline` silently legalises
    // any new violation in one command.
    if ((growth.length > 0 || newValues.length > 0) && !allowGrowth) {
      console.error(
        `refusing to record ${growth.length} increase(s) and ${newValues.length} new value(s) ` +
          "without --allow-growth:\n"
      );
      printFailures(growth, newValues);
      console.error("\nFix the violation, or pass --allow-growth to accept it.");
      process.exit(1);
    }

    writeFileSync(BASELINE_PATH, serialiseBaseline(current));
    console.log(`baseline written: ${Object.keys(current).length} entries\n`);
    printHeader();
    summarise(store);
    printSpacing(store);
    printLayoutSpacing(store);
    return;
  }

  printHeader();
  summarise(store);
  printSpacing(store);
  printLayoutSpacing(store);

  const decreased = decreases(baseline, current);
  if (decreased.length > 0) {
    console.log(
      `\n${decreased.length} baseline entry(ies) shrank — headroom banks silently.` +
        "\nRun --update-baseline to tighten the ratchet."
    );
  }

  if (growth.length === 0 && newValues.length === 0) {
    console.log("\nNo new violations.");
    return;
  }

  printFailures(growth, newValues);

  if (reportOnly) {
    console.log("\n(report mode: not failing)");
    return;
  }

  console.log("\nFix, or update the baseline deliberately with --update-baseline.");
  process.exit(1);
}

if (import.meta.main) main();
