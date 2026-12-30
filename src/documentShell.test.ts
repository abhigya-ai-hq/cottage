import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, test } from "bun:test";
import { bootstrapTheme, THEME_STORAGE_KEY } from "./themeBootstrap";

/**
 * The document shell is `index.html`: the theme boot, the browser chrome, and
 * the font hint that has to agree with the stylesheet. Storybook renders its
 * own document, so no story and no reference image can cover any of it — these
 * assertions are static, and `scripts/ui-tests/shell.pw.ts` measures the part
 * that only a browser can answer.
 *
 *   bun test
 */

const ROOT = resolve(import.meta.dir, "..");
const HTML = readFileSync(resolve(ROOT, "index.html"), "utf8");
const CSS = readFileSync(resolve(ROOT, "src/index.css"), "utf8");
const M1_CSS = readFileSync(resolve(ROOT, "src/m1/m1.css"), "utf8");
const FONT = readFileSync(resolve(ROOT, "public/fonts/Archivo-VariableFont_wght.ttf"));
const DISPLAY_FONT = readFileSync(
  resolve(ROOT, "public/fonts/BricolageGrotesque-VariableFont.ttf")
);

/* -------------------------------------------------------------------------- */
/* sfnt reader — only the four tables this file needs                         */
/* -------------------------------------------------------------------------- */

type Tables = Map<string, { offset: number }>;

function tables(bytes: Uint8Array): { view: DataView; tables: Tables } {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const count = view.getUint16(4);
  const found: Tables = new Map();

  for (let index = 0; index < count; index += 1) {
    const record = 12 + index * 16;
    const tag = String.fromCharCode(...bytes.subarray(record, record + 4));
    found.set(tag, { offset: view.getUint32(record + 8) });
  }

  return { view, tables: found };
}

function offsetOf(found: Tables, tag: string): number {
  const table = found.get(tag);
  if (table === undefined) throw new Error(`font has no ${tag} table`);
  return table.offset;
}

/** The codepoints the font can draw, as sorted inclusive ranges. */
function coverage(bytes: Uint8Array): Array<[number, number]> {
  const { view, tables: found } = tables(bytes);
  const cmap = offsetOf(found, "cmap");
  const subtables = view.getUint16(cmap + 2);

  let chosen = -1;
  let format = 0;
  for (let index = 0; index < subtables; index += 1) {
    const record = cmap + 4 + index * 8;
    const offset = cmap + view.getUint32(record + 4);
    const candidate = view.getUint16(offset);
    // Format 12 is the full Unicode map; format 4 covers the BMP only.
    if (candidate === 12) {
      chosen = offset;
      format = 12;
      break;
    }
    if (candidate === 4 && chosen === -1) {
      chosen = offset;
      format = 4;
    }
  }
  if (chosen === -1) throw new Error("font has no usable cmap subtable");

  const points: number[] = [];

  if (format === 12) {
    const groups = view.getUint32(chosen + 12);
    for (let index = 0; index < groups; index += 1) {
      const group = chosen + 16 + index * 12;
      const start = view.getUint32(group);
      const end = view.getUint32(group + 4);
      for (let point = start; point <= end; point += 1) points.push(point);
    }
  } else {
    const segments = view.getUint16(chosen + 6) / 2;
    const ends = chosen + 14;
    const starts = ends + segments * 2 + 2;
    for (let index = 0; index < segments; index += 1) {
      const start = view.getUint16(starts + index * 2);
      const end = view.getUint16(ends + index * 2);
      if (start === 0xffff) continue;
      for (let point = start; point <= end; point += 1) points.push(point);
    }
  }

  points.sort((a, b) => a - b);

  const ranges: Array<[number, number]> = [];
  for (const point of points) {
    const last = ranges[ranges.length - 1];
    if (last !== undefined && point === last[1] + 1) last[1] = point;
    else ranges.push([point, point]);
  }

  return ranges;
}

function hex4(point: number): string {
  return `U+${point.toString(16).toUpperCase().padStart(4, "0")}`;
}

/** The declaration form: one range per run, C0 controls dropped. */
function fontRangeTokens(bytes: Uint8Array): string[] {
  return coverage(bytes)
    .filter(([start]) => start >= 0x20)
    .map(([start, end]) => (start === end ? hex4(start) : `${hex4(start)}-${hex4(end)}`));
}

/** The source form, split into the same tokens. */
function declaredRangeTokens(declaration: string): string[] {
  return declaration
    .split(",")
    .map((token) => token.trim())
    .filter((token) => token !== "");
}

function fallbackFace(): string {
  const match = /@font-face\s*\{[^}]*font-family:\s*"Archivo Fallback"[^}]*\}/.exec(CSS);
  if (match === null) throw new Error("src/index.css declares no Archivo Fallback face");
  return match[0];
}

function faceValue(face: string, property: string): string {
  const match = new RegExp(`${property}:\\s*([^;]+);`).exec(face);
  if (match === null) throw new Error(`Archivo Fallback declares no ${property}`);
  return match[1].trim();
}

function percent(value: string): number {
  const match = /^(-?[\d.]+)%$/.exec(value);
  if (match === null) throw new Error(`${value} is not a percentage`);
  return Number(match[1]);
}

/** `hsl(var(--m1-canvas))` is not in the document; the reference hex is. */
function canvasHexes(): { light: string; dark: string } {
  const found = [
    ...M1_CSS.matchAll(/--m1-canvas:\s*[\d.]+ [\d.]+% [\d.]+%;\s*\/\* (#[0-9a-fA-F]{6})/g)
  ].map((match) => match[1].toUpperCase());
  if (found.length !== 2) throw new Error("m1.css should name the canvas twice (light, dark)");
  return { light: found[0], dark: found[1] };
}

/* -------------------------------------------------------------------------- */
/* The font the surface actually draws with                                   */
/* -------------------------------------------------------------------------- */

describe("Archivo and its swap partner", () => {
  const { view, tables: found } = tables(FONT);
  const unitsPerEm = view.getUint16(offsetOf(found, "head") + 18);
  const hhea = offsetOf(found, "hhea");
  const ascender = view.getInt16(hhea + 4);
  const descender = view.getInt16(hhea + 6);
  const lineGap = view.getInt16(hhea + 8);

  test("the fallback carries Archivo's ascent, descent and line gap", () => {
    const face = fallbackFace();
    const adjust = percent(faceValue(face, "size-adjust")) / 100;

    // The engine multiplies an override by the size adjustment, so the ratio
    // the CSS declares is the font's own ratio divided by that adjustment.
    expect(percent(faceValue(face, "ascent-override")) * adjust).toBeCloseTo(
      (ascender / unitsPerEm) * 100,
      1
    );
    expect(percent(faceValue(face, "descent-override")) * adjust).toBeCloseTo(
      (-descender / unitsPerEm) * 100,
      1
    );
    expect(percent(faceValue(face, "line-gap-override")) * adjust).toBeCloseTo(
      (lineGap / unitsPerEm) * 100,
      1
    );
  });

  test("the fallback only stands in for the characters Archivo draws", () => {
    // A character the web font has no glyph for must keep falling through to
    // the system sans. `⌘` in the command shortcut is the visible case.
    expect(fontRangeTokens(FONT)).not.toContain(hex4(0x2318));
    expect(declaredRangeTokens(faceValue(fallbackFace(), "unicode-range"))).toEqual(
      fontRangeTokens(FONT)
    );
  });

  test("the stack names the fallback right after Archivo", () => {
    expect(CSS).toContain('--app-font-family:\n      "Archivo", "Archivo Fallback",');
  });

  test("the display stack names Bricolage first and Archivo second", () => {
    expect(CSS).toContain('--m1-font-display:\n      "Bricolage Grotesque", "Archivo",');
  });

  test("the face never blocks the first paint", () => {
    expect(CSS).toContain("font-display: swap");
  });
});

/* -------------------------------------------------------------------------- */
/* The two requests the document starts                                       */
/* -------------------------------------------------------------------------- */

describe("the font hints", () => {
  const preloads = [...HTML.matchAll(/<link\b[^>]*rel="preload"[^>]*>/g)].map((match) => match[0]);
  const declared = [...CSS.matchAll(/@font-face\s*\{[^}]*src:\s*url\("([^"]+)"\)/g)].map(
    (match) => match[1]
  );

  test("the document preloads exactly the two faces it draws with", () => {
    expect(preloads).toHaveLength(2);
    for (const preload of preloads) {
      expect(preload).toContain('as="font"');
      expect(preload).toContain('type="font/ttf"');
    }
  });

  test("each hint is the URL the stylesheet asks for, in CORS mode", () => {
    const hrefs = preloads.map((preload) => /href="([^"]+)"/.exec(preload)?.[1]);

    // Both faces ship as TTF and both are declared in `src/index.css`; the
    // preload set is exactly that pair, so one cannot be hinted and the other
    // fetched late.
    expect(FONT.byteLength).toBeGreaterThan(0);
    expect(DISPLAY_FONT.byteLength).toBeGreaterThan(0);
    expect([...declared].sort()).toEqual(
      ["/fonts/Archivo-VariableFont_wght.ttf", "/fonts/BricolageGrotesque-VariableFont.ttf"].sort()
    );
    expect([...hrefs].sort()).toEqual([...declared].sort());

    // A font is fetched in CORS mode; without `crossorigin` the preload is
    // stored under a different key and the stylesheet fetches it again.
    for (const preload of preloads) expect(preload).toContain("crossorigin");
  });

  test("nothing else in the document blocks the first paint", () => {
    expect(HTML).not.toContain('rel="stylesheet"');
    // No inline script: the theme bootstrap is bundled with the module entry,
    // so production CSP can drop `unsafe-inline` from script-src. A module
    // script is fetched in parallel and executed after parsing, so it does not
    // gate a paint the way a stylesheet or a classic blocking script would.
    expect(HTML.match(/<script>/g) ?? []).toHaveLength(0);
    expect(HTML).toContain('<script type="module" src="/src/main.tsx">');
  });
});

/* -------------------------------------------------------------------------- */
/* The browser chrome                                                         */
/* -------------------------------------------------------------------------- */

type Boot = {
  content: () => string;
  colorScheme: string;
  dark: boolean;
  toggle: (dark: boolean) => void;
};

/**
 * Run the bundled theme bootstrap the way the entry does: before React mounts,
 * with the theme-color meta already parsed. This covers the shipped module and
 * storage key rather than a copy of the inline logic.
 */
function boot(options: { stored: string | null; prefersDark: boolean }): Boot {
  const classes = new Set<string>();
  const observers: Array<() => void> = [];
  let content = "unset";

  const meta = {
    setAttribute(name: string, value: string) {
      if (name === "content") content = value;
    }
  };

  const root = {
    style: { colorScheme: "" },
    classList: {
      add: (token: string) => classes.add(token),
      remove: (token: string) => classes.delete(token),
      contains: (token: string) => classes.has(token)
    }
  };

  const document = {
    documentElement: root,
    querySelector: (selector: string) => (selector.includes("theme-color") ? meta : null)
  };

  class MutationObserver {
    constructor(callback: () => void) {
      observers.push(callback);
    }
    observe() {}
  }

  bootstrapTheme({
    window: { matchMedia: () => ({ matches: options.prefersDark }) },
    document,
    localStorage: {
      getItem: (key: string) => (key === THEME_STORAGE_KEY ? options.stored : null)
    },
    MutationObserver
  });

  return {
    content: () => content,
    colorScheme: root.style.colorScheme,
    get dark() {
      return classes.has("dark");
    },
    toggle(dark: boolean) {
      if (dark) classes.add("dark");
      else classes.delete("dark");
      for (const notify of observers) notify();
    }
  };
}

describe("theme-color", () => {
  const canvas = canvasHexes();

  test("the meta is declared in the head before the bundled bootstrap runs", () => {
    expect(HTML.indexOf('name="theme-color"')).toBeGreaterThan(-1);
    expect(HTML).not.toContain("<script>");
    expect(HTML).toContain('<script type="module" src="/src/main.tsx">');
    expect(THEME_STORAGE_KEY).toBe("cottage-theme");
  });

  test("the two values are the canvas of each theme", () => {
    expect(canvas.light).toBe("#FBFBFA");
    expect(canvas.dark).toBe("#0F1514");
    expect(HTML).toContain(`content="${canvas.light}"`);
  });

  test("a stored dark theme paints dark chrome on a light system", () => {
    const run = boot({ stored: "dark", prefersDark: false });
    expect(run.dark).toBe(true);
    expect(run.content()).toBe(canvas.dark);
    expect(run.colorScheme).toBe("dark");
  });

  test("a stored light theme keeps light chrome on a dark system", () => {
    const run = boot({ stored: "light", prefersDark: true });
    expect(run.dark).toBe(false);
    expect(run.content()).toBe(canvas.light);
    expect(run.colorScheme).toBe("light");
  });

  test("with nothing stored the system decides, and chrome follows", () => {
    expect(boot({ stored: null, prefersDark: true }).content()).toBe(canvas.dark);
    expect(boot({ stored: null, prefersDark: false }).content()).toBe(canvas.light);
  });

  test("a theme toggled after the first paint repaints the chrome", () => {
    const run = boot({ stored: "light", prefersDark: false });
    run.toggle(true);
    expect(run.content()).toBe(canvas.dark);
    run.toggle(false);
    expect(run.content()).toBe(canvas.light);
  });
});

/* -------------------------------------------------------------------------- */
/* The launch surface                                                         */
/* -------------------------------------------------------------------------- */

interface ColourAsset {
  colors: Array<{
    appearances?: Array<{ appearance: string; value: string }>;
    color: { "color-space": string; components: Record<string, string> };
  }>;
}

const MANIFEST = JSON.parse(readFileSync(resolve(ROOT, "public/manifest.json"), "utf8")) as {
  background_color: string;
  theme_color: string;
};

const LAUNCH_COLOURS = JSON.parse(
  readFileSync(
    resolve(ROOT, "src-tauri/gen/apple/Assets.xcassets/LaunchBackground.colorset/Contents.json"),
    "utf8"
  )
) as ColourAsset;

/** The asset's sRGB components as the eight-bit hex the design names. */
function launchHex(entry: ColourAsset["colors"][number]): string {
  const { components, ["color-space"]: space } = entry.color;
  if (space !== "srgb") throw new Error(`launch colour is ${space}, not srgb`);

  const channel = (name: string): string => {
    const value = Number(components[name]);
    const byte = Math.round(value * 255);
    if (!Number.isFinite(value) || byte < 0 || byte > 255) {
      throw new Error(`launch colour has no valid ${name} component`);
    }
    return byte.toString(16).padStart(2, "0").toUpperCase();
  };

  return `#${channel("red")}${channel("green")}${channel("blue")}`;
}

describe("the launch surface", () => {
  const canvas = canvasHexes();

  test("the PWA manifest paints the light canvas", () => {
    expect(MANIFEST.background_color.toUpperCase()).toBe(canvas.light);
    expect(MANIFEST.theme_color.toUpperCase()).toBe(canvas.light);
  });

  test("the iOS launch colour is the canvas in both appearances", () => {
    const light = LAUNCH_COLOURS.colors.filter((entry) => entry.appearances === undefined);
    const dark = LAUNCH_COLOURS.colors.filter((entry) => entry.appearances?.[0]?.value === "dark");

    // One asset per appearance, so neither can silently keep a stale colour.
    expect(light).toHaveLength(1);
    expect(dark).toHaveLength(1);
    expect(launchHex(light[0])).toBe(canvas.light);
    expect(launchHex(dark[0])).toBe(canvas.dark);
  });
});
