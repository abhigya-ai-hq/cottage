#!/usr/bin/env bun
/**
 * Capture screenshots of Storybook fixtures and report the rendered design
 * metrics for each.
 *
 *   bun run ui:shot                          reference stories, 2 widths, 2 themes
 *   bun run ui:shot -- --story m1-chat--verified-fixture --widths 1280
 *   bun run ui:shot -- --all --widths 390,834,1280
 *   bun run ui:shot -- --widths 320,844 --both (ad hoc phones, touch emulated)
 *   bun run ui:shot -- --list
 *
 * Output goes to `.ui-shots/`. The committed reference set is owned by
 * `bun run ui:update` (Playwright snapshots), so there is exactly one source
 * of truth for docs/design/reference.
 */

import { chromium } from "@playwright/test";
import { existsSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import {
  REFERENCE_STORIES,
  REFERENCE_VIEWPORTS,
  THEMES,
  VIEWPORTS,
  assertStoriesExist,
  assertStorybookServer,
  budgetViolations,
  captureStory,
  parsePortEnv,
  type Theme,
  type Viewport
} from "./ui-capture";

// Deliberately distinct from the Playwright suite's port (6106) so the two
// tools can run at the same time without racing for the same server.
/** Storybook port for the ad-hoc shot tool. See `UI_PORT` for the reason. */
const PORT = parsePortEnv("COTTAGE_UI_SHOT_PORT", 6107);
const BASE = `http://127.0.0.1:${PORT}`;

type Options = {
  stories: string[];
  themes: Theme[];
  viewports: Viewport[];
  outDir: string;
  metrics: boolean;
  checks: boolean;
  baseUrl: string | null;
  list: boolean;
  failOnBudget: boolean;
};

function parseArgs(argv: string[]): Options {
  const options: Options = {
    stories: [...REFERENCE_STORIES],
    themes: [...THEMES],
    viewports: [...REFERENCE_VIEWPORTS],
    outDir: ".ui-shots",
    metrics: true,
    checks: false,
    baseUrl: null,
    list: false,
    failOnBudget: false
  };

  const stories: string[] = [];
  let pickedWidths: string[] | null = null;
  let pickedThemes: Theme[] | null = null;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    switch (arg) {
      case "--story":
        stories.push(argv[++i]);
        break;
      case "--all":
        break;
      case "--widths":
        pickedWidths = (argv[++i] ?? "").split(",").map((value) => value.trim());
        break;
      case "--quick":
        pickedWidths = ["1280"];
        break;
      case "--both":
        pickedThemes = [...THEMES];
        break;
      case "--light":
        pickedThemes = ["light"];
        break;
      case "--dark":
        pickedThemes = ["dark"];
        break;
      case "--base-url":
        options.baseUrl = argv[++i] ?? null;
        break;
      case "--no-metrics":
        options.metrics = false;
        break;
      case "--checks":
        options.checks = true;
        break;
      case "--fail-on-budget":
        options.failOnBudget = true;
        break;
      case "--list":
        options.list = true;
        break;
      case "--help":
        console.log(usage());
        process.exit(0);
        break;
      default:
        if (arg.startsWith("--")) {
          console.error(`unknown flag: ${arg}\n`);
          console.error(usage());
          process.exit(2);
        }
    }
  }

  if (stories.length > 0) options.stories = stories;
  if (pickedThemes) options.themes = pickedThemes;
  if (pickedWidths) {
    // A frame narrower than any supported phone cannot hold a readable layout;
    // shooting it produces a picture that proves nothing and hides a typo. The
    // same applies upward: a mistyped 12800 is not a breakpoint audit.
    const outOfRange = pickedWidths.filter((width) => {
      if (VIEWPORTS.some((viewport) => viewport.name === width)) return false;
      const pixels = Number(width);
      return Number.isInteger(pixels) && pixels > 0 && (pixels < 240 || pixels > 3840);
    });
    if (outOfRange.length > 0) {
      console.error(`width out of range: ${outOfRange.join(", ")} (240–3840)`);
      process.exit(2);
    }
    const chosen = pickedWidths.map((width) => {
      const known = VIEWPORTS.find((viewport) => viewport.name === width);
      if (known !== undefined) return known;
      // A breakpoint audit asks for a width the reference set does not carry
      // (640 and 700 around `md`). Height is the phone height below the tablet
      // width and the desktop height above it, so the frame matches the layout
      // the width belongs to.
      const pixels = Number(width);
      if (!Number.isInteger(pixels) || pixels <= 0) return null;
      return { name: width, width: pixels, height: pixels < 834 ? 844 : 800 };
    });
    if (chosen.some((viewport) => viewport === null)) {
      console.error(`no matching width in: ${pickedWidths.join(", ")}`);
      process.exit(2);
    }
    options.viewports = chosen.filter(
      (viewport): viewport is (typeof VIEWPORTS)[number] => viewport !== null
    );
  }

  return options;
}

function usage(): string {
  return [
    "ui:shot — capture Storybook fixtures",
    "",
    "  --story <id>        capture one story (repeatable)",
    "  --all               capture the reference set (default)",
    "  --widths 390,1280   restrict viewports (any of 320, 390, 844, 834, 1280)",
    "  --quick             shorthand for --widths 1280",
    "  --light | --dark    restrict themes (default both)",
    "  --base-url <url>    use an already-running server",
    "  --no-metrics        skip the metric tally",
    "  --checks            also write blurred and grayscale frames",
    "  --fail-on-budget     exit non-zero when a screen exceeds a design budget",
    "  --list              print the reference story ids",
    "",
    `  stories: ${REFERENCE_STORIES.join(", ")}`
  ].join("\n");
}

async function waitForServer(url: string): Promise<void> {
  for (let attempt = 0; attempt < 60; attempt += 1) {
    try {
      const response = await fetch(`${url}/index.html`);
      if (response.ok) return;
    } catch {
      // not up yet
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`server did not start at ${url}`);
}

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2));

  if (options.list) {
    for (const story of REFERENCE_STORIES) console.log(story);
    return;
  }

  const outDir = resolve(options.outDir);
  await mkdir(outDir, { recursive: true });

  let server: ReturnType<typeof Bun.spawn> | null = null;
  let baseUrl = options.baseUrl;

  if (!baseUrl) {
    if (!existsSync("storybook-static/index.html")) {
      console.error(
        "storybook-static/ is missing. Build it first:\n\n  bun run build-storybook\n\n" +
          "The visual suite needs the same build, and a Chromium browser:\n\n  bunx playwright install chromium"
      );
      process.exit(1);
    }

    server = Bun.spawn(["bun", "scripts/serve-static.ts", "storybook-static", String(PORT)], {
      stdout: "ignore",
      stderr: "inherit"
    });
    baseUrl = BASE;
    await waitForServer(baseUrl);
  }

  const browser = await chromium.launch();
  const rows: { file: string; metrics?: unknown; violations: string[] }[] = [];

  try {
    await assertStorybookServer(baseUrl);
    await assertStoriesExist(baseUrl, options.stories);

    for (const storyId of options.stories) {
      for (const theme of options.themes) {
        for (const viewport of options.viewports) {
          const name = `${storyId}__${theme}__${viewport.name}.png`;
          const outPath = join(outDir, name);

          process.stdout.write(`  ${name}\n`);

          const metrics = await captureStory(browser, {
            baseUrl,
            storyId,
            viewport,
            theme,
            outPath,
            checks: options.checks
          });

          rows.push({
            file: name,
            metrics: options.metrics ? metrics : undefined,
            violations: options.metrics ? budgetViolations(metrics) : []
          });
        }
      }
    }
  } finally {
    await browser.close();
    server?.kill();
  }

  if (options.metrics) {
    console.log("\nPerceptual metrics (lower is better; budget in brackets)\n");
    for (const row of rows) {
      const metrics = row.metrics as Record<string, string[]>;
      const summary = [
        `sizes ${metrics.fontSizes.length}/6`,
        `weights ${metrics.fontWeights.length}/3`,
        `gaps ${metrics.gaps.length}/6`,
        `pads ${metrics.paddings.length}/6`,
        `radii ${metrics.radii.length}/3`,
        `shadows ${metrics.shadows.length}/2`
      ].join("  ");
      console.log(`  ${row.file}`);
      console.log(`    ${summary}`);
      console.log(
        `    values: ${metrics.fontSizes.join(" ")} · w ${metrics.fontWeights.join("/")} · r ${[...new Set(metrics.radii)].join(" ")}`
      );
      if (row.violations.length > 0) console.log(`    over budget: ${row.violations.join(", ")}`);
    }
  }

  console.log(`\n${rows.length} capture(s) in ${outDir}`);

  const overBudget = rows.filter((row) => row.violations.length > 0);
  if (options.failOnBudget && overBudget.length > 0) {
    console.error(`\n${overBudget.length} screen(s) over a design budget.`);
    process.exit(1);
  }
}

await main();
