/**
 * Shared capture logic for `ui:shot` and the visual-regression suite.
 *
 * Everything here is deterministic: fixed viewports, fixed themes, animations
 * disabled, fonts awaited. The fixture is the static Storybook build, so no
 * authentication or backend is involved.
 */

import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import type { Browser, Page } from "@playwright/test";

export type Viewport = { name: string; width: number; height: number; touch?: boolean };
export type Theme = "light" | "dark";

/**
 * `touch` emulates a coarse pointer, which is what flips `(hover: none)` and
 * `(pointer: coarse)`. A viewport without it is a mouse.
 *
 * 320×568 (the smallest phone still supported) and 844×390 (a phone sideways)
 * are ad hoc: they are captured on request by `ui:shot --widths`, not committed
 * to the reference set, because the committed set is two widths, not every
 * band. 844×390 exists to prove the short-landscape compact rule.
 */
export const VIEWPORTS: readonly Viewport[] = [
  { name: "390", width: 390, height: 844, touch: true },
  { name: "320", width: 320, height: 568, touch: true },
  { name: "844", width: 844, height: 390, touch: true },
  { name: "834", width: 834, height: 1112 },
  { name: "1280", width: 1280, height: 800 }
];

/** The committed reference set: phone and desktop. Tablet and phones outside
 * the 390 band are ad hoc. */
export const REFERENCE_VIEWPORTS: readonly Viewport[] = VIEWPORTS.filter(
  (viewport) => viewport.name === "390" || viewport.name === "1280"
);

export const THEMES: readonly Theme[] = ["light", "dark"];

/**
 * The approved surfaces. Every entry must exist in the Storybook index; the
 * capture scripts verify this and fail loudly, because a missing story renders
 * a red error page that would otherwise pass as a valid screenshot.
 */
export const REFERENCE_STORIES: readonly string[] = [
  "m1-chat--empty",
  "m1-chat--conversation",
  "m1-chat--two-days",
  "m1-chat--short-exchanges",
  "m1-chat--branched",
  "m1-chat--branched-files",
  "m1-chat--regenerated",
  "m1-chat--regenerated-later",
  "m1-chat--regenerate-failed",
  "m1-chat--failed-turn",
  "m1-chat--agent-failed-turn",
  "m1-chat--unanswered-prompt",
  "m1-chat--long-markdown",
  "m1-chat--interrupted",
  "m1-chat--trust-failure",
  "m1-chat--trust-unreachable",
  "m1-chat--saved-here",
  "m1-chat--certificate-notice",
  "m1-chat-files--ready",
  "m1-chat-files--empty",
  "m1-chat-files--unavailable",
  "m1-chat-files--preview",
  "m1-chat-files--preview-truncated",
  "m1-chat-files--preview-unavailable",
  "m1-chat-files--preview-empty",
  "m1-project-home--empty",
  "m1-project-home--instructions",
  "m1-project-home--files",
  "m1-project-home--phone-edges",
  "m1-connectors--connected",
  "m1-connectors--empty",
  "m1-connectors--consent",
  "m1-connectors--waiting",
  "m1-turn--actions-revealed",
  "m1-agent-surface--settled-transcript",
  "m1-agent-surface--failed-tool",
  "m1-agent-surface--denied-tool",
  "m1-agent-surface--long-trace",
  "m1-agent-surface--long-trace-failed",
  "m1-agent-surface--live-run",
  "m1-agent-surface--permission-draft",
  "m1-agent-surface--tool-only",
  "m1-auth--signed-out",
  "m1-auth--password-step",
  "m1-auth--sign-up",
  "m1-auth--google-pending",
  "m1-auth--google-error",
  "m1-auth--verify-email",
  "m1-auth--native-trouble",
  "m1-auth--native-forgot-password",
  "m1-auth--native-forgot-password-sent",
  "m1-auth--native-waiting",
  "m1-auth--create-account",
  "m1-auth--create-account-error",
  "m1-auth--recovery-key",
  "m1-auth--recovery-key-saved",
  "m1-auth--recovery-key-refused",
  "m1-auth--devices-and-sessions",
  "m1-settings--default",
  "m1-settings--larger-text",
  "m1-settings--local-failure",
  "m1-settings--instructions",
  "m1-settings--data",
  "m1-settings--devices",
  "m1-settings--trust",
  "m1-settings--export",
  "m1-sidebar--settings",
  "m1-overlays--command-palette",
  "m1-overlays--command-palette-search",
  "m1-overlays--sheet-center",
  "m1-overlays--help-about",
  "m1-sidebar--account-menu",
  "m1-composer--document-staged",
  "m1-composer--document-staged-empty-prompt",
  "m1-composer--document-failed-send",
  "m1-composer--document-queued",
  "m1-composer--document-sent",
  "m1-composer--dictation-ready",
  "m1-composer--dictation-recording",
  "m1-composer--dictation-unavailable",
  "m1-composer--voice-ready",
  "m1-chat--voice-over-chat",
  "m1-chat--phone-voice-deck",
  "m1-voice--listening",
  "m1-voice--level",
  "m1-voice--muted",
  "m1-voice--transcribing",
  "m1-voice--thinking",
  "m1-voice--speaking",
  "m1-voice--error",
  "m1-voice-phone--transcribing",
  "m1-voice-phone--thinking",
  "m1-voice-phone--speaking",
  "m1-voice-phone--muted",
  "m1-voice-phone--stopped",
  "m1-voice-phone--deck-listening",
  "m1-voice-phone--deck-speaking",
  "m1-voice-phone--deck-thinking",
  "m1-voice-phone--deck-muted",
  "m1-auth--auth-unavailable",
  "m1-sidebar--archived",
  "m1-sidebar--pinned-and-archived",
  "m1-sidebar--projects",
  "m1-sidebar-width--drawer-open"
];

/**
 * The static Storybook port the rendered suite talks to. Worktrees share one
 * machine, so a lane can move it instead of racing another lane's server.
 */
export function parsePortEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined) return fallback;
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`${name} must be an integer between 1 and 65535, got ${JSON.stringify(raw)}.`);
  }
  return port;
}

export const UI_PORT = parsePortEnv("COTTAGE_UI_PORT", 6106);

/**
 * The build this checkout produced. A served index is compared against it, so
 * a foreign build cannot pass on a shared port.
 */
const localIndexPath = fileURLToPath(new URL("../storybook-static/index.json", import.meta.url));

type StoryIndexEntry = { type?: string; id?: string };
type StoryIndex = ReadonlyMap<string, StoryIndexEntry>;

/** A served index is read once per process: all six specs share the result. */
const servedIndexes = new Map<string, Promise<StoryIndex>>();

async function readStoryIndex(baseUrl: string): Promise<StoryIndex> {
  const key = baseUrl.replace(/\/$/, "");
  const cached = servedIndexes.get(key);
  if (cached !== undefined) return cached;

  const pending = (async (): Promise<StoryIndex> => {
    const response = await fetch(`${key}/index.json`);
    if (!response.ok) {
      throw new Error(
        `Storybook index unavailable (${response.status}). Build it with \`bun run build-storybook\`.`
      );
    }

    const index = (await response.json()) as { entries?: Record<string, StoryIndexEntry> };
    return new Map(Object.entries(index.entries ?? {}));
  })();
  servedIndexes.set(key, pending);
  return pending;
}

/** The ids, sorted, are the build identity: paths and versions may drift. */
function storyIdFingerprint(index: StoryIndex): string {
  const ids = [...index.values()]
    .filter((entry) => entry.type === "story" && typeof entry.id === "string")
    .map((entry) => entry.id as string)
    .sort();
  return createHash("sha256").update(ids.join("\n")).digest("hex");
}

/** The committed build's fingerprint, read and hashed once per process. */
let localFingerprint: Promise<string> | undefined;

function readLocalFingerprint(): Promise<string> {
  localFingerprint ??= (async () => {
    let raw: string;
    try {
      raw = await readFile(localIndexPath, "utf8");
    } catch {
      throw new Error(
        "storybook-static/index.json is missing. Build it with `bun run build-storybook`."
      );
    }
    const parsed = JSON.parse(raw) as { entries?: Record<string, StoryIndexEntry> };
    return storyIdFingerprint(new Map(Object.entries(parsed.entries ?? {})));
  })();
  return localFingerprint;
}

/**
 * Fail before a comparison when the port belongs to a different build. A
 * reused server is another worktree's build often enough that a silent pass
 * against the wrong frames is the failure mode worth guarding. The served ids
 * must match the local `storybook-static/index.json`, not merely contain a
 * story every build carries.
 */
export async function assertStorybookServer(baseUrl: string): Promise<void> {
  const [served, local] = await Promise.all([readStoryIndex(baseUrl), readLocalFingerprint()]);
  if (served.size === 0) {
    throw new Error(`The server at ${baseUrl} served an empty Storybook index.`);
  }
  if (storyIdFingerprint(served) !== local) {
    throw new Error(
      `The server at ${baseUrl} is serving a different Storybook build: its story ids do not match storybook-static/index.json. ` +
        "Another worktree may hold the port; set COTTAGE_UI_PORT to a free one, or rebuild with `bun run build-storybook`."
    );
  }
}

/** Fail fast when a reference story is not in the built Storybook. */
export async function assertStoriesExist(baseUrl: string, ids: readonly string[]): Promise<void> {
  const index = await readStoryIndex(baseUrl);
  const available = new Set(
    [...index.values()]
      .filter((entry) => entry.type === "story" && entry.id)
      .map((entry) => entry.id as string)
  );

  const missing = ids.filter((id) => !available.has(id));
  if (missing.length > 0) {
    throw new Error(
      `Reference stories missing from the Storybook build at ${baseUrl}:\n  ${missing.join(
        "\n  "
      )}\nAnother worktree may hold the port; set COTTAGE_UI_PORT to a free one.`
    );
  }
}

export type Metrics = {
  fontSizes: string[];
  fontWeights: string[];
  gaps: string[];
  paddings: string[];
  radii: string[];
  shadows: string[];
  textColors: string[];
  backgroundColors: string[];
  chromaticBackgrounds: string[];
};

export const STORYBOOK_RESET = `
  html, body { margin: 0 !important; padding: 0 !important; background: transparent !important; }
  .sb-show-main { padding: 0 !important; margin: 0 !important; }
  .sb-main-padded { padding: 0 !important; }
  #storybook-root { min-height: 100vh; }
  *, *::before, *::after {
    animation-duration: 0.01ms !important;
    animation-iteration-count: 1 !important;
    transition-duration: 0.01ms !important;
    caret-color: transparent !important;
  }
  /* A scrollbar thumb belongs to the capture machine, not to the design: an
     overlay bar fades on its own schedule and paints over the hairlines under
     it, so two captures of one story can differ by an 11px thumb. Only the
     painted thumb is hidden; the width and the gutter stay, so nothing moves. */
  ::-webkit-scrollbar-thumb { background: transparent !important; }
`;

export function storyUrl(baseUrl: string, storyId: string): string {
  return `${baseUrl.replace(/\/$/, "")}/iframe.html?id=${storyId}&viewMode=story`;
}

async function applyTheme(page: Page, theme: Theme): Promise<void> {
  await page.evaluate((next) => {
    const root = document.documentElement;
    root.classList.toggle("dark", next === "dark");
    root.style.colorScheme = next;
  }, theme);
}

/** Apply the deterministic capture environment: reset, theme, fonts. */
export async function prepareStoryPage(page: Page, theme: Theme): Promise<void> {
  await page.addStyleTag({ content: STORYBOOK_RESET });
  await applyTheme(page, theme);
  await page.evaluate(async () => {
    await document.fonts.ready;
    await new Promise((resolve) => requestAnimationFrame(() => resolve(null)));
  });
  await page.waitForTimeout(120);
}

/**
 * Bring a story to its settled frame, for a screenshot.
 *
 * A transcript auto-scrolls to its edge when its messages land; a font swap or a
 * late row can change the content height after that, which is what made
 * `m1-chat--short-exchanges@dark/390` fail intermittently. The loop waits for
 * three frames in which neither the heights nor any scroll position moved, so
 * the frame is the one the app itself came to rest in, and it exits on the
 * first frame that stops changing instead of at the frame limit.
 *
 * A port still short of its edge inside the app's own live-edge band is then
 * taken to the bottom: the chat counts itself at the live edge up to 80px from
 * it (`updateAtBottom` in `M1Chat.tsx`), and its mount scroll really does race
 * the last row, landing 33px short about a third of the time. The band here is
 * narrower than that one, so a transcript the app itself would send to "jump to
 * latest" — the case where a reader scrolled up, or a stuck one — is left alone
 * and shows up in the reference.
 *
 * The pass runs twice with the decode wait between them. The original single
 * pass could snap, then take a late reflow that left the port exactly 24px
 * short — the boundary of the window below — and ship that offset as the
 * reference. The second pass is the fix: a reflow that lands after the first
 * snap is still caught before the screenshot.
 *
 * Geometry checks deliberately skip this: they measure the arrival state.
 */
async function settleScrollPass(page: Page): Promise<void> {
  await page.evaluate(async () => {
    const ports = () => [...document.querySelectorAll<HTMLElement>(".m1-scroll")];
    const state = () =>
      [
        document.documentElement.scrollHeight,
        ...ports().map((el) => `${el.scrollTop}/${el.scrollHeight}/${el.clientHeight}`)
      ].join(",");

    // Below the chat's own 80px live-edge band, above the 33px the mount scroll
    // can lose to a late row.
    const EDGE_BAND = 48;

    let previous = "";
    let stable = 0;

    // The app scrolls the transcript to its edge after mount, and a late row
    // can grow the content a frame later. Wait for the heights and the scroll
    // position together, so a half-finished scroll is never the frame.
    for (let frame = 0; frame < 90; frame += 1) {
      await new Promise((resolve) => requestAnimationFrame(() => resolve(null)));
      const current = state();

      if (current !== previous) {
        previous = current;
        stable = 0;
        continue;
      }

      stable += 1;
      if (stable < 3) continue;

      // Only a port already at its edge and merely short of it is taken the
      // rest of the way; a port a reader scrolled up stays where it is.
      let snapped = false;
      for (const el of ports()) {
        if (el.scrollHeight <= el.clientHeight + 1) continue;
        // A port at its top was never taken to the edge: a sheet, or a list the
        // reader is reading from the start, stays there.
        if (el.scrollTop <= 0) continue;
        const short = el.scrollHeight - el.clientHeight - el.scrollTop;
        if (short <= 0 || short > EDGE_BAND) continue;
        el.scrollTop = el.scrollHeight;
        snapped = true;
      }

      if (!snapped) break;

      // Confirm the snap held; a layout effect can put the port back.
      previous = "";
      stable = 0;
    }

    await new Promise((resolve) => requestAnimationFrame(() => resolve(null)));
  });
}

export async function settleStoryPage(page: Page): Promise<void> {
  await settleScrollPass(page);
  await page.waitForTimeout(120);
  await settleScrollPass(page);
  await page.waitForTimeout(40);
}

/** Screenshot one story at one viewport and theme. Returns its metrics. */
export async function captureStory(
  browser: Browser,
  options: {
    baseUrl: string;
    storyId: string;
    viewport: Viewport;
    theme: Theme;
    outPath: string;
    checks?: boolean;
  }
): Promise<Metrics> {
  const { baseUrl, storyId, viewport, theme, outPath, checks = false } = options;

  const context = await browser.newContext({
    viewport: { width: viewport.width, height: viewport.height },
    deviceScaleFactor: 1,
    colorScheme: theme,
    reducedMotion: "reduce",
    locale: "en-US",
    timezoneId: "UTC",
    // A phone is captured as a touch device, so `hover: none` states
    // (always-visible copy actions) and the coarse-pointer rules are actually
    // represented in the references.
    hasTouch: viewport.touch === true
  });

  try {
    const page = await context.newPage();

    await page.goto(storyUrl(baseUrl, storyId), {
      waitUntil: "networkidle",
      timeout: 30_000
    });

    await prepareStoryPage(page, theme);
    await settleStoryPage(page);

    await page.screenshot({ path: outPath, animations: "disabled" });

    // Perceptual checks: the same frame, degraded the way a human eye does it.
    // If hierarchy survives the blur and the grayscale, structure is doing the
    // work rather than detail and colour.
    if (checks) {
      const base = outPath.replace(/\.png$/, "");
      await page.evaluate(() => {
        document.documentElement.style.filter = "blur(8px)";
      });
      await page.screenshot({ path: `${base}__blur.png`, animations: "disabled" });

      await page.evaluate(() => {
        document.documentElement.style.filter = "grayscale(1)";
      });
      await page.screenshot({ path: `${base}__gray.png`, animations: "disabled" });
    }

    return await collectMetrics(page);
  } finally {
    await context.close();
  }
}

/** Tally the distinct design values actually rendered on the page. */
export async function collectMetrics(page: Page): Promise<Metrics> {
  return await page.evaluate(() => {
    // Always measure the whole document: overlays are portalled outside the
    // app root, so scoping to [data-m1-app] silently under-counts them.
    const scope = document.body;
    const elements = Array.from(scope.querySelectorAll<HTMLElement>("*")).filter((el) => {
      const style = getComputedStyle(el);
      if (style.display === "none" || style.visibility === "hidden" || style.opacity === "0") {
        return false;
      }

      const rect = el.getBoundingClientRect();
      if (rect.width === 0 || rect.height === 0) return false;

      // Only what is actually in the frame. Scrolled-away content and
      // `sr-only` utility nodes are not part of what the eye sees.
      if (
        rect.bottom < 0 ||
        rect.right < 0 ||
        rect.top > window.innerHeight ||
        rect.left > window.innerWidth
      ) {
        return false;
      }

      return true;
    });

    const unique = (values: string[]): string[] => [...new Set(values)].sort();

    const fontSizes: string[] = [];
    const fontWeights: string[] = [];
    const gaps: string[] = [];
    const paddings: string[] = [];
    const radii: string[] = [];
    const shadows: string[] = [];
    const textColors: string[] = [];
    const backgroundColors: string[] = [];
    const chromaticBackgrounds: string[] = [];

    for (const el of elements) {
      const style = getComputedStyle(el);

      // A font size belongs to the element that draws the text, not to every
      // container it inherits through. Counting containers made the Storybook
      // canvas's inherited 14px appear on every screen.
      const hasOwnText = Array.from(el.childNodes).some(
        (node) => node.nodeType === Node.TEXT_NODE && (node.textContent ?? "").trim() !== ""
      );
      if (hasOwnText) {
        fontSizes.push(style.fontSize);
        fontWeights.push(style.fontWeight);
      }

      if (style.display.includes("flex") || style.display.includes("grid")) {
        for (const value of [style.rowGap, style.columnGap]) {
          if (value && value !== "normal") gaps.push(value);
        }
      }

      const paddingSides = [
        style.paddingTop,
        style.paddingRight,
        style.paddingBottom,
        style.paddingLeft
      ];
      for (const side of paddingSides) {
        if (side && side !== "0px") paddings.push(side);
      }

      const radiusCorners = [
        style.borderTopLeftRadius,
        style.borderTopRightRadius,
        style.borderBottomRightRadius,
        style.borderBottomLeftRadius
      ];
      for (const corner of radiusCorners) {
        if (corner && corner !== "0px") radii.push(corner);
      }

      if (style.boxShadow && style.boxShadow !== "none") shadows.push(style.boxShadow);

      if (style.color && style.color !== "rgba(0, 0, 0, 0)") textColors.push(style.color);

      const background = style.backgroundColor;
      if (background && background !== "rgba(0, 0, 0, 0)") {
        backgroundColors.push(background);
        const match = background.match(/rgba?\(([^)]+)\)/);
        if (match) {
          const [r, g, b, a = "1"] = match[1].split(",").map((part) => Number(part.trim()));
          const chroma = Math.max(r, g, b) - Math.min(r, g, b);
          if (chroma > 18 && Number(a) > 0.5) chromaticBackgrounds.push(background);
        }
      }
    }

    return {
      fontSizes: unique(fontSizes),
      fontWeights: unique(fontWeights),
      gaps: unique(gaps),
      paddings: unique(paddings),
      radii: unique(radii),
      shadows: unique(shadows),
      textColors: unique(textColors),
      backgroundColors: unique(backgroundColors),
      chromaticBackgrounds: unique(chromaticBackgrounds)
    };
  });
}

/** Budget from DESIGN.md. Excess is the score. */
export const BUDGET = {
  fontSizes: 6,
  fontWeights: 3,
  gaps: 6,
  paddings: 6,
  radii: 3,
  shadows: 2,
  chromaticBackgrounds: 4
} as const;

export function budgetViolations(metrics: Metrics): string[] {
  const violations: string[] = [];
  for (const [key, max] of Object.entries(BUDGET) as [keyof typeof BUDGET, number][]) {
    const actual = metrics[key].length;
    if (actual > max) violations.push(`${key}: ${actual} > ${max}`);
  }
  return violations;
}
