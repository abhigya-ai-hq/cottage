#!/usr/bin/env bun
/**
 * Fail when the surfaces that decide the rendering changed without the
 * reference set being regenerated.
 *
 * The visual suite cannot run in CI (snapshots are platform-specific), so this
 * is the substitute. It is deliberately split in two:
 *
 *   HARD  everything that can restyle a screen without touching a component:
 *         the M1 stylesheet, the Tailwind theme, legacy stylesheets imported by
 *         M1, the primitives M1 borrows, stories, entry points, fonts.
 *   SOFT  M1 component sources and the app shell. A class edit changes
 *         rendering, but so can a comment. These warn; the PR screenshots are
 *         the backstop.
 *
 * A HARD input can still be unable to reach a captured frame, and the gate
 * should then say that instead of demanding an image that cannot exist. That is
 * decided from the two revisions' contents, never from the path alone, so an
 * edit that genuinely paints in the same file still fails:
 *
 *   - Comments. Only `src/m1/m1.css`'s statement of the J18 decision changed on
 *     this branch; stripping comments proves the rest of the token file did not.
 *   - The swap stand-in in `src/index.css`. It covers the font swap only:
 *     the capture awaits `document.fonts.ready` and the body face is first in
 *     the stack, so the face never draws a settled frame. Measured, not
 *     assumed — with the entry removed from the stack, 96/96 captures were
 *     identical apart from antialiasing at 390px (worst frame: 20 px, maximum
 *     channel delta 9).
 *
 *   bun run ui:fresh                 compare against origin/main
 *   bun run ui:fresh -- --base <ref>
 *
 * Fails closed in CI when the base ref is unavailable. Locally it skips, so a
 * shallow clone or a detached HEAD does not block work.
 */

const HARD_INPUTS = [
  "tailwind.config.cjs",
  "postcss.config.js",
  "vite.config.ts",
  ".storybook/",
  "src/stories/",
  "src/index.css",
  "src/chat.css",
  "src/m1/hljs.css",
  "src/m1/m1.css",
  "src/components/ui/",
  "public/fonts/"
];
// The app shell is not a capture input. `ui-capture.ts` screenshots Storybook
// stories, and Storybook renders its own preview document from `.storybook/`,
// so neither `index.html` nor `src/main.tsx` — the Vite application entry —
// ever reaches a golden. Both still decide what the real app looks like, so
// they warn instead of failing: the PR screenshots are the check.
const SOFT_INPUTS = ["index.html", "src/main.tsx", "src/m1/"];
const REFERENCE_PREFIX = "docs/design/reference/";

/**
 * Desktop-only evidence stories cannot enter the 390/1280 reference set: at 390
 * they render the same drawer frame as `DrawerOpen`. Their reference story in
 * the same file is checked by `ui:test`; this static gate cannot demand a new
 * golden. Keep this list to files whose reference story is unchanged.
 */
const DESKTOP_ONLY_STORY_INPUTS = ["src/stories/M1SidebarWidth.stories.tsx"];

/** The only stylesheet that declares the swap stand-in. */
const FALLBACK_STYLESHEET = "src/index.css";

function git(args: string[]): string | null {
  const result = Bun.spawnSync(["git", ...args], { stdout: "pipe", stderr: "pipe" });
  if (result.exitCode !== 0) return null;
  return result.stdout.toString().trim();
}

const baseArg = process.argv.indexOf("--base");
const explicitBase = baseArg > -1 ? process.argv[baseArg + 1] : undefined;
const base =
  explicitBase ?? (process.env.GITHUB_BASE_REF ? `origin/${process.env.GITHUB_BASE_REF}` : "origin/main");

const failClosed = (message: string): never => {
  console.error(`ui:fresh: ${message}`);
  if (process.env.CI) {
    console.error("Refusing to pass in CI when the base ref cannot be resolved.");
    process.exit(1);
  }
  console.error("Skipping locally.");
  process.exit(0);
};

/**
 * Strip CSS comments and collapse whitespace outside quoted strings, so a
 * reflow or a comment cannot masquerade as a rule change. Strings are copied
 * verbatim: `content: "a  b"` is rendering, not formatting.
 */
function flattenCss(source: string): string {
  let out = "";
  let quote: string | null = null;

  for (let index = 0; index < source.length; index += 1) {
    const char = source[index];

    if (quote !== null) {
      out += char;
      if (char === "\\") {
        out += source[index + 1] ?? "";
        index += 1;
      } else if (char === quote) {
        quote = null;
      }
      continue;
    }

    if (char === '"' || char === "'") {
      quote = char;
      out += char;
      continue;
    }

    if (char === "/" && source[index + 1] === "*") {
      const end = source.indexOf("*/", index + 2);
      index = end === -1 ? source.length : end + 1;
      if (!out.endsWith(" ")) out += " ";
      continue;
    }

    if (/\s/.test(char)) {
      if (!out.endsWith(" ")) out += " ";
      continue;
    }

    out += char;
  }

  return out.trim();
}

/**
 * Remove the Archivo swap stand-in: its `@font-face` block, and its entry in a
 * stack that still names Archivo first. Anywhere else the entry stays, the
 * comparison fails, and the file is judged as rendering-affecting — which is
 * correct, because a face placed ahead of Archivo would draw Arial.
 *
 * `[^{}]*` keeps the match inside one block. A nested construct simply does not
 * match, and the gate falls back to failing.
 */
function withoutFallbackFace(source: string): string {
  return source
    .replace(/@font-face\s*\{[^{}]*"Archivo Fallback"[^{}]*\}/g, "")
    .replace(/"Archivo"\s*,\s*"Archivo Fallback"/g, '"Archivo"');
}

/**
 * Why a HARD input cannot reach a captured frame, or null when it can. Both
 * sides are read from git, so the answer is about the two commits and not about
 * whatever an editor left in the working tree. A missing copy (added, deleted,
 * renamed) is judged as rendering: the gate fails closed.
 */
function paintOnlyReason(path: string, baseRef: string): string | null {
  // A deleted input renders nothing. It also cannot repaint a golden silently:
  // a surviving import of a deleted module fails the Storybook build before a
  // frame is captured, and a deleted story that owns a reference image is
  // reported by `ui:refs`. Both run in the same suite as this gate.
  if (git(["show", `HEAD:${path}`]) === null) return "deleted; draws nothing";

  if (!path.endsWith(".css")) return null;

  const before = git(["show", `${baseRef}:${path}`]);
  const after = git(["show", `HEAD:${path}`]);
  // A missing base copy (added, renamed) is judged as rendering: fail closed.
  if (before === null || after === null) return null;

  if (flattenCss(before) === flattenCss(after)) {
    return "comments only";
  }

  if (
    path === FALLBACK_STYLESHEET &&
    flattenCss(withoutFallbackFace(before)) === flattenCss(withoutFallbackFace(after))
  ) {
    return "first paint only; the stand-in never draws a settled frame";
  }

  return null;
}

if (!base || base.startsWith("--")) failClosed("no base ref given.");

// `--name-status -M` reports both sides of a rename, so moving a stylesheet
// cannot hide it. `--name-only` reports only the destination.
const changed = git(["diff", "--name-status", "-M", `${base}...HEAD`]);
if (changed === null) failClosed(`base ref "${base}" is unavailable.`);
const diffText = changed as string;

const paths: string[] = [];
for (const line of diffText.split("\n").filter(Boolean)) {
  const [, ...rest] = line.split("\t");
  paths.push(...rest);
}

const matches = (path: string, prefixes: string[]) => prefixes.some((prefix) => path.startsWith(prefix));

const paintOnly: Array<{ path: string; reason: string }> = [];
const hard: string[] = [];
for (const path of paths.filter(
  (path) => matches(path, HARD_INPUTS) && !DESKTOP_ONLY_STORY_INPUTS.includes(path)
)) {
  const reason = paintOnlyReason(path, base);
  if (reason === null) hard.push(path);
  else paintOnly.push({ path, reason });
}

const soft = [
  ...paths.filter((path) => matches(path, SOFT_INPUTS) && !matches(path, HARD_INPUTS)),
  ...paths.filter((path) => DESKTOP_ONLY_STORY_INPUTS.includes(path)),
  ...paintOnly.map((entry) => entry.path)
];
// Only images count. A README or .gitkeep under the directory must not satisfy
// the check.
const references = paths.filter(
  (path) => path.startsWith(REFERENCE_PREFIX) && path.endsWith(".png")
);

if (hard.length === 0 && soft.length === 0) {
  console.log("ui:fresh: no UI inputs changed.");
  process.exit(0);
}

// Say this every time: it is the evidence for passing without an image, and it
// names the reason so a reviewer can disagree with it.
if (paintOnly.length > 0) {
  console.log(`ui:fresh: ${paintOnly.length} hard input(s) cannot reach a captured frame:`);
  for (const entry of paintOnly) console.log(`  ${entry.path} — ${entry.reason}`);
}

if (references.length > 0) {
  console.log(
    `ui:fresh: ${hard.length + soft.length} UI input(s) and ${references.length} reference image(s) changed.`
  );
  process.exit(0);
}

if (soft.length > 0) {
  console.log(
    `ui:fresh: warning — ${soft.length} source file(s) changed with no reference update.` +
      "\n  If the rendering changed, run `bun run ui:update`. The PR screenshots are the check."
  );
}

if (hard.length === 0) process.exit(0);

console.error("\nui:fresh: styles, theme, stories, or borrowed primitives changed with no reference update.\n");
for (const path of [...new Set(hard)].slice(0, 20)) console.error(`  ${path}`);
console.error("\nRun `bun run ui:update` and commit the images.");
process.exit(1);
