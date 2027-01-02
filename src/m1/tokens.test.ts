import { existsSync, readdirSync, readFileSync } from "node:fs";
import { relative as pathRelative, resolve } from "node:path";
import { describe, expect, test } from "bun:test";

/**
 * The token layer's contract, asserted statically.
 *
 * `scripts/ui-check.ts` owns the design gate and already fails on a token that
 * `DESIGN.md` does not document. What it cannot see is a rule that is true
 * today and drifts tomorrow: a serif pinned without the document, a shadow
 * written as a literal, a fifth copy of the scrim. Each test below locks one
 * decision in `DESIGN.md`, and each is a ratchet. A known violation is listed
 * by file **with a count**: removing it fails until the list is tightened, and
 * adding a second one to a file already on the list fails too.
 *
 * These assertions are static on purpose. `ui:test` needs a browser and a
 * platform-specific snapshot; these rules are about source text and must hold
 * on every machine.
 *
 *   bun test
 */

const M1 = import.meta.dir;
const ROOT = resolve(M1, "..", "..");

const CSS = readFileSync(resolve(M1, "m1.css"), "utf8");

/**
 * `DESIGN.md` can be a compacted map; the full contract then lives in
 * `docs/design/design-full.md`. Read the source that carries the prose.
 */
const FULL_DESIGN = resolve(ROOT, "docs/design/design-full.md");
const DESIGN = readFileSync(
  existsSync(FULL_DESIGN) ? FULL_DESIGN : resolve(ROOT, "DESIGN.md"),
  "utf8"
);

/**
 * Remove JS/TS comments before scanning, the way `scripts/ui-check.ts` does.
 * A comment is not a use: `chat/M1Notice.tsx` writes "no shadow" in prose, and
 * `// box-shadow: none` explains a reset without being one. Strings are copied
 * verbatim, so a class string survives; newlines are kept, so a line number
 * still points at the source.
 *
 * Not imported from the gate: that file is a script, and importing it would run
 * the whole check. The two copies are kept in step by `bun test` failing if
 * they disagree about a real violation.
 *
 * The failure direction is deliberate, as in the gate: JSX prose such as
 * "Don't" can open a false string state, which keeps a later comment instead of
 * stripping it. That over-counts, which is visible; stripping real code would
 * hide a violation.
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

/** Path as the repository prints it: `src/m1/M1App.tsx`, never `../`. */
function repoPath(path: string): string {
  return pathRelative(ROOT, path).split("\\").join("/");
}

/** Component sources, without the tests and stories that quote them. */
function sources(dir: string): string[] {
  const found: string[] = [];

  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = resolve(dir, entry.name);
    if (entry.isDirectory()) {
      found.push(...sources(path));
      continue;
    }
    if (!/\.tsx?$/.test(entry.name)) continue;
    if (/\.(test|stories)\.tsx?$/.test(entry.name)) continue;
    found.push(path);
  }

  return found;
}

const COMPONENTS = [
  ...sources(M1),
  // The auth screen carries `data-m1-app` and wears the M1 tokens, but it lives
  // in the legacy tree. The serif and shadow rules apply to it all the same.
  resolve(ROOT, "src/components/AuthPageLayout.tsx")
];

/** Comment-stripped source, so a comment is never counted as a use. */
const TEXT = new Map(
  COMPONENTS.map((path) => [path, stripComments(readFileSync(path, "utf8"))] as const)
);

/** Occurrences per file: a second copy in a listed file is still a new copy. */
function countPerFile(match: (line: string) => boolean): Record<string, number> {
  const counts = new Map<string, number>();

  for (const path of COMPONENTS) {
    const file = repoPath(path);
    for (const line of TEXT.get(path)!.split("\n")) {
      if (match(line)) counts.set(file, (counts.get(file) ?? 0) + 1);
    }
  }

  return sorted(Object.fromEntries(counts));
}

/** Stable key order, so a failure reads as a list of files rather than noise. */
function sorted(record: Record<string, number>): Record<string, number> {
  return Object.fromEntries(Object.entries(record).sort(([a], [b]) => a.localeCompare(b)));
}

/** The value of a custom property, whitespace collapsed. */
function declaration(name: string): string {
  const match = new RegExp(`${name}:\\s*([^;]+);`).exec(CSS);
  if (match === null) throw new Error(`m1.css does not declare ${name}`);
  return match[1].replace(/\s+/g, " ").trim();
}

/**
 * A `box-shadow` is a reset or exactly one elevation token — nothing appended.
 * `!important` is dropped first: it says how the reset applies, not what it is.
 */
function isShadowValue(raw: string): boolean {
  const value = raw
    .replace(/\s*!important$/i, "")
    .replace(/\s+/g, " ")
    .trim();
  return value === "none" || /^var\(--m1-shadow-[a-z0-9-]+\)$/.test(value);
}

describe("the serif", () => {
  test("the stack is the one DESIGN.md publishes", () => {
    // A pinned face is a decision, and a decision lives in the document. If the
    // stack changes without the sentence changing, the two have parted.
    const stack = declaration("--m1-font-serif");
    const design = DESIGN.replace(/\s+/g, " ");

    expect(design).toContain(stack);
    expect(stack.startsWith("ui-serif")).toBe(true);
    expect(stack.endsWith("serif")).toBe(true);
  });

  test("every serif line sets 600", () => {
    // DESIGN.md: the serif weight is 600 everywhere, on `font-m1` and on
    // `.m1-serif` alike. A serif line with no weight utility inherits 400, so
    // absence is a violation, not a default. The serif has one role — the auth
    // brand statement — and no exception.
    const KNOWN_BELOW_600: Array<[string, number]> = [];

    const SERIF = /\b(?:font-m1|m1-serif)\b/;
    const WEIGHT =
      /\bfont-(?:thin|extralight|light|normal|medium|semibold|bold|extrabold|black)\b|\bfont-\[\d+\]/g;

    const below = new Map<string, number>();
    const unset: string[] = [];

    for (const path of COMPONENTS) {
      const file = repoPath(path);

      TEXT.get(path)!
        .split("\n")
        .forEach((line, index) => {
          if (!SERIF.test(line)) return;

          const weights = line.match(WEIGHT) ?? [];
          if (weights.length !== 1) {
            // Zero is the inherited 400; two is a conflict the cascade resolves
            // silently. Neither states a weight.
            unset.push(
              `${file}:${index + 1} ${
                weights.length === 0 ? "(no weight — inherits 400)" : `(${weights.join(" ")})`
              }`
            );
            return;
          }

          if (weights[0] !== "font-semibold") {
            below.set(file, (below.get(file) ?? 0) + 1);
          }
        });
    }

    expect(unset).toEqual([]);
    expect(sorted(Object.fromEntries(below))).toEqual(sorted(Object.fromEntries(KNOWN_BELOW_600)));
  });
});

describe("the type roles", () => {
  const source = (relPath: string) =>
    TEXT.get(resolve(ROOT, relPath)) ?? stripComments(readFileSync(resolve(ROOT, relPath), "utf8"));

  /** An opening heading tag and its class names, within a small window. */
  function headingTags(text: string): string[] {
    return [...text.matchAll(/<h[1-6]\b[\s\S]{0,300}?>/g)].map((match) => match[0]);
  }

  test("a page title uses the display step, except the documented settings scale", () => {
    // DESIGN.md: a page <h1> is `display`. The auth screen owns the shared
    // constant, and every full-page gate in the shell plus the removed-device
    // screen is a page title too, so all of them are checked, not just one.
    expect(source("src/components/AuthPageLayout.tsx")).toMatch(
      /const DEFAULT_TITLE =[\s\S]{0,200}?text-m1-display/
    );

    for (const file of [
      "src/m1/M1App.tsx",
      "src/m1/RemovedDeviceScreen.tsx",
      "src/m1/project/ProjectHome.tsx"
    ]) {
      const titles = headingTags(source(file)).filter((tag) => /^<h1\b/.test(tag));
      expect(titles.length).toBeGreaterThan(0);
      expect(titles.filter((tag) => !/\btext-m1-display\b/.test(tag))).toEqual([]);
    }

    // Settings is the one documented exception: its own 22/15/13 scale, with
    // the page <h1> at `heading`. A climb back to `display` fails here.
    const settings = source("src/m1/settings/M1SettingsPage.tsx");
    const title = /<h1\b[\s\S]{0,400}?id="m1-settings-title"[\s\S]{0,400}?>/.exec(settings);
    expect(title?.[0]).toContain("text-m1-heading");
    expect(title?.[0]).not.toContain("text-m1-display");
  });

  test("a sheet, dialog or alert title uses the title step", () => {
    // DESIGN.md: a sheet, dialog or alert title is `title`, never `heading`,
    // `body` or a size passed in by the caller.
    expect(
      headingTags(source("src/m1/ui/M1Sheet.tsx")).every((tag) => tag.includes("text-m1-title"))
    ).toBe(true);
    // The shared alert dialog carries the title step in its default class, so
    // a caller does not have to restate it.
    expect(source("src/components/ui/alert-dialog.tsx")).toMatch(
      /<AlertDialogPrimitive\.Title[\s\S]{0,200}?text-m1-title/
    );

    for (const file of ["src/m1/link/LinkDeviceScreen.tsx", "src/m1/link/AddDeviceScreen.tsx"]) {
      const tags = headingTags(source(file));
      expect(tags.length).toBeGreaterThan(0);
      expect(tags.filter((tag) => !tag.includes("text-m1-title"))).toEqual([]);
    }
  });

  test("no heading carries the body or xs step, outside the documented exceptions", () => {
    // A dialog title at `body` was the visible regression outside Settings.
    // Uppercase micro labels are headings too. Settings is documented as
    // running its own 22/15/13 scale: it may use the 15px `body` step, never
    // `xs`. The chat header's conversation title uses the 17px title step.
    // Everywhere else a heading at `body` or `xs` fails here.
    const SETTINGS = "src/m1/settings/M1SettingsPage.tsx";
    const offenders: string[] = [];

    for (const path of COMPONENTS) {
      const file = repoPath(path);
      for (const tag of headingTags(TEXT.get(path)!)) {
        if (!/text-m1-(?:xs|body)\b/.test(tag)) continue;
        if (file === SETTINGS && /text-m1-body\b/.test(tag) && !/text-m1-xs\b/.test(tag)) continue;
        offenders.push(`${file} ${tag}`);
      }
    }

    expect(offenders).toEqual([]);
  });
});

describe("the scrim", () => {
  test("a component repeats the literal in exactly the two known places", () => {
    // The token is the source of truth; these two still hardcode its value.
    // The ratchet has three jobs: no third copy, no second copy in a listed
    // file, and a change to the token fails here until every copy is gone or
    // updated.
    const literal = `hsl(${declaration("--m1-scrim")})`;
    const KNOWN_COPIES: Array<[string, number]> = [
      ["src/m1/overlays/M1CommandPalette.tsx", 1],
      ["src/m1/ui/M1Sheet.tsx", 1]
    ];

    const copies = countPerFile((line) => line.includes(literal));

    expect(copies).toEqual(sorted(Object.fromEntries(KNOWN_COPIES)));
  });

  test("the scrim is declared once, not themed", () => {
    // A dimmed room is dimmed in both themes. A `.dark` override would make the
    // scrim a plane, and a plane is not what a scrim is.
    expect(CSS.match(/--m1-scrim:/g) ?? []).toHaveLength(1);
    expect(declaration("--m1-scrim").endsWith("/ 0.55")).toBe(true);
  });
});

describe("shadows", () => {
  test("no component writes one as a literal or a stock elevation", () => {
    // DESIGN.md: a shadow is a token. `shadow-sm`/`md`/`lg`/`xl`/`2xl`/`inner`
    // are Tailwind's own elevations, not M1's three; an arbitrary utility or an
    // inline boxShadow is a copy that drifts, and the copy written against
    // --m1-ink glows in dark. `shadow-none` is a reset and stays legal.
    const OFFENDERS: Array<[RegExp, string]> = [
      [/shadow-\[/, "shadow-[...]"],
      [/\bboxShadow\b/, "boxShadow"],
      [/box-shadow/, "box-shadow"],
      [/\bshadow-(?:sm|md|lg|xl|2xl|inner)\b/, "a stock elevation"],
      [/\bshadow(?=[\s"'`}])/, "a bare `shadow`"],
      [/\bdrop-shadow-/, "drop-shadow-*"]
    ];

    const found: string[] = [];

    for (const path of COMPONENTS) {
      const file = repoPath(path);

      TEXT.get(path)!
        .split("\n")
        .forEach((line, index) => {
          for (const [pattern, label] of OFFENDERS) {
            if (pattern.test(line)) found.push(`${file}:${index + 1} ${label}`);
          }
        });
    }

    expect(found).toEqual([]);
  });

  test("the stylesheet only resets box-shadow", () => {
    const values = [...CSS.matchAll(/box-shadow:\s*([^;]+);/g)].map((match) => match[1]);

    expect(values.length).toBeGreaterThan(0);
    // The whole value, not a prefix. `var(--m1-shadow-pop), 0 0 0 1px red`
    // starts with a token and is still a literal.
    expect(values.filter((value) => !isShadowValue(value))).toEqual([]);
  });

  test("the shadow value rule is exact at both ends", () => {
    // The predicate is the ratchet, so it is pinned: an appended literal is a
    // copy even when it starts with the token, and the reset survives the
    // importance flag it may legitimately carry.
    expect(isShadowValue("var(--m1-shadow-pop)")).toBe(true);
    expect(isShadowValue("none")).toBe(true);
    expect(isShadowValue("none !important")).toBe(true);
    expect(isShadowValue("var(--m1-shadow-pop), 0 0 0 1px red")).toBe(false);
    expect(isShadowValue("var(--m1-shadow-pop) 0 0 0 1px red")).toBe(false);
    expect(isShadowValue("0 1px 2px hsl(var(--m1-shadow-ink) / 0.06)")).toBe(false);
  });
});

describe("the motion kit", () => {
  // The kit lives in its own commented section between Voice mode and Field.
  // The guard is scoped to that block: finite transition states only, the
  // recorded steps and easings, and no new loop.
  const MOTION_KIT = (() => {
    const start = CSS.indexOf("/* Motion kit");
    const end = CSS.indexOf("/* Field", start);
    return start === -1 || end === -1 ? "" : CSS.slice(start, end);
  })();

  test("the kit block exists between the voice and field sections", () => {
    expect(MOTION_KIT.length).toBeGreaterThan(0);
  });

  test("the kit adds no loop and no linear easing", () => {
    expect(MOTION_KIT).not.toContain("infinite");
    expect(MOTION_KIT).not.toContain("linear");
    expect(MOTION_KIT).not.toContain("cubic-bezier(");
    expect(MOTION_KIT).not.toMatch(/\bease(?:-in|-out)?\s/);
    expect(MOTION_KIT).not.toContain("steps(");
  });

  test("every duration in the kit is a recorded step and every ease is a token", () => {
    const durations = [...MOTION_KIT.matchAll(/(\d+)ms/g)].map((match) => match[1]);
    expect(durations.length).toBeGreaterThan(0);
    expect(durations.filter((value) => !["120", "180", "260"].includes(value))).toEqual([]);

    const declarations = [...MOTION_KIT.matchAll(/(?:animation|transition):\s*([^;]+);/g)].map(
      (match) => match[1]
    );
    expect(declarations.length).toBeGreaterThan(0);
    expect(declarations.filter((value) => !value.includes("var(--m1-ease-"))).toEqual([]);
  });

  test("press feedback excludes disabled controls and never touches focus", () => {
    expect(MOTION_KIT).toContain('.m1-press:active:not(:disabled):not([aria-disabled="true"])');
    expect(MOTION_KIT).toContain(
      '.m1-press-icon:active:not(:disabled):not([aria-disabled="true"])'
    );
    expect(MOTION_KIT).not.toContain("focus");
  });

  test("press transitions keep the opacity reveal of their consumers", () => {
    const press = MOTION_KIT.match(/\.m1-press\s*\{([^}]*)\}/)?.[1] ?? "";
    const icon = MOTION_KIT.match(/\.m1-press-icon\s*\{([^}]*)\}/)?.[1] ?? "";
    expect(press).toContain("opacity 120ms var(--m1-ease-out)");
    expect(icon).toContain("opacity 120ms var(--m1-ease-out)");
  });

  test("press scales with the individual scale property so translated controls stay centered", () => {
    const press = MOTION_KIT.match(/\.m1-press\s*\{([^}]*)\}/)?.[1] ?? "";
    const icon = MOTION_KIT.match(/\.m1-press-icon\s*\{([^}]*)\}/)?.[1] ?? "";
    expect(press).toContain("scale 120ms var(--m1-ease-out)");
    expect(icon).toContain("scale 120ms var(--m1-ease-out)");
    expect(MOTION_KIT).not.toMatch(/\.m1-press:active[^{]*\{[^}]*transform:\s*scale/);
    expect(MOTION_KIT).not.toMatch(/\.m1-press-icon:active[^{]*\{[^}]*transform:\s*scale/);
    expect(MOTION_KIT).toContain("scale: 0.98;");
    expect(MOTION_KIT).toContain("scale: 0.96;");
  });

  test("infinite animations in the stylesheet are only the recorded loops", () => {
    const ALLOWED = new Set([
      ".m1-thinking-dot",
      ".m1-attachment-ring",
      ".m1-sidebar-running-ring",
      ".m1-voice-breathe",
      ".m1-voice-turn",
      ".m1-voice-speak"
    ]);
    const looping = [...CSS.matchAll(/^(\.[a-z0-9-]+)[^{]*\{[^}]*infinite[^}]*\}/gm)].map(
      (match) => match[1]
    );
    expect(looping.length).toBeGreaterThan(0);
    expect(looping.filter((selector) => !ALLOWED.has(selector))).toEqual([]);
  });
});

describe("the dark user bubble", () => {
  test("uses Teal ink and keeps the cream shadow", () => {
    const start = CSS.indexOf(":is([data-m1-app], [data-m1-portal]).dark");
    const end = CSS.indexOf("/* F2 surfaces", start);
    const dark = CSS.slice(start, end);

    expect(dark).toContain("--m1-user: 177 40% 17.5%; /* #1B3E3D */");
    expect(dark).toContain("--m1-shadow-ink: 42 35% 93%; /* #F3F0E7");
  });
});
