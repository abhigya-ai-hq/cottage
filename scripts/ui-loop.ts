#!/usr/bin/env bun
/**
 * The frontend loop in one command: build, render, look, gate.
 *
 * A UI change is finished when it has been seen. This script makes the
 * mechanical half one command, so the only thing left to do by hand is the
 * part that cannot be automated: reading the frames.
 *
 *   bun run ui:loop -- --story m1-chat--verified-fixture
 *   bun run ui:loop -- --story <id> --widths 1280 --no-build
 *   bun run ui:loop -- --all
 *
 * It runs, in order:
 *   1. `build-storybook`          (skip with --no-build)
 *   2. `ui-shot` for the story    both themes, reference widths
 *   3. `ui:check`                 static design contract
 *   4. `ui:contrast`              palette contrast
 *   5. `ui:refs`                  reference set integrity
 *   6. `ui:hit`                   geometry the static rules cannot see
 *
 * Gate 5 and 6 cover the committed reference set, not the story passed here.
 * They are the regression backstop; skip them only for a fast inner iteration.
 * Screenshots land in `.ui-shots/` and are never deleted by this script.
 */

import { existsSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { resolve } from "node:path";
import { REFERENCE_STORIES, REFERENCE_VIEWPORTS, THEMES, type Theme } from "./ui-capture";

const OUT_DIR = ".ui-shots";

type Options = {
  stories: string[];
  themes: Theme[];
  widths: string;
  build: boolean;
  check: boolean;
  contrast: boolean;
  refs: boolean;
  hit: boolean;
  failOnBudget: boolean;
};

type Result = { name: string; code: number; ms: number };

function usage(): string {
  return [
    "ui:loop — build, render, and gate a UI change",
    "",
    "  --story <id>        story to capture (repeatable)",
    "  --all               capture the committed reference set",
    "  --widths 390,1280   restrict viewports (default: reference set)",
    "  --light | --dark    restrict themes (default: both)",
    "  --no-build          reuse storybook-static",
    "  --no-check          skip the static design contract",
    "  --no-contrast       skip the palette contrast check",
    "  --no-refs           skip reference-set integrity",
    "  --no-hit            skip rendered geometry checks",
    "  --fail-on-budget    fail when a frame exceeds a design budget",
    "  --list              print the reference story ids",
    "",
    `  stories: ${REFERENCE_STORIES.join(", ")}`
  ].join("\n");
}

function parseArgs(argv: string[]): Options {
  const options: Options = {
    stories: [],
    themes: [...THEMES],
    widths: REFERENCE_VIEWPORTS.map((viewport) => viewport.name).join(","),
    build: true,
    check: true,
    contrast: true,
    refs: true,
    hit: true,
    failOnBudget: false
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    switch (arg) {
      case "--story":
        options.stories.push(argv[++i] ?? "");
        break;
      case "--all":
        options.stories = [...REFERENCE_STORIES];
        break;
      case "--widths":
        options.widths = argv[++i] ?? options.widths;
        break;
      case "--light":
        options.themes = ["light"];
        break;
      case "--dark":
        options.themes = ["dark"];
        break;
      case "--no-build":
        options.build = false;
        break;
      case "--no-check":
        options.check = false;
        break;
      case "--no-contrast":
        options.contrast = false;
        break;
      case "--no-refs":
        options.refs = false;
        break;
      case "--no-hit":
        options.hit = false;
        break;
      case "--fail-on-budget":
        options.failOnBudget = true;
        break;
      case "--list":
        for (const story of REFERENCE_STORIES) console.log(story);
        process.exit(0);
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

  options.stories = options.stories.filter((story) => story.length > 0);
  return options;
}

async function runStep(name: string, argv: string[]): Promise<Result> {
  console.log(`\n▶ ${name}`);
  const started = performance.now();
  const process_ = Bun.spawn(argv, { stdout: "inherit", stderr: "inherit" });
  const code = await process_.exited;
  const ms = Math.round(performance.now() - started);
  console.log(
    `${code === 0 ? "✓" : "✗"} ${name} ${code === 0 ? "ok" : `failed (${code})`} ${ms}ms`
  );
  return { name, code, ms };
}

async function artifacts(stories: string[], themes: Theme[], widths: string[]): Promise<string[]> {
  if (!existsSync(OUT_DIR)) return [];
  const files = await readdir(OUT_DIR);
  return files
    .filter((file) => stories.some((story) => file.startsWith(`${story}__`)))
    .filter((file) => themes.some((theme) => file.includes(`__${theme}__`)))
    .filter((file) => widths.some((width) => file.endsWith(`__${width}.png`)))
    .sort();
}

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2));

  if (options.stories.length === 0) {
    console.error("no story selected. Pass --story <id> or --all.\n");
    console.error(usage());
    process.exit(2);
  }

  if (!options.build && !existsSync("storybook-static/index.html")) {
    console.error("storybook-static/ is missing. Drop --no-build, or run bun run build-storybook.");
    process.exit(2);
  }

  const results: Result[] = [];

  if (options.build) {
    results.push(await runStep("build-storybook", ["bun", "run", "build-storybook"]));
  }

  if (results.every((result) => result.code === 0)) {
    const shot = ["bun", "scripts/ui-shot.ts"];
    for (const story of options.stories) shot.push("--story", story);
    shot.push("--widths", options.widths);
    shot.push(options.themes.length === THEMES.length ? "--both" : `--${options.themes[0]}`);
    if (options.failOnBudget) shot.push("--fail-on-budget");
    results.push(await runStep("ui-shot", shot));
  }

  if (options.check) results.push(await runStep("ui:check", ["bun", "scripts/ui-check.ts"]));
  if (options.contrast) results.push(await runStep("ui:contrast", ["bun", "scripts/apca.ts"]));
  if (options.refs) results.push(await runStep("ui:refs", ["bun", "scripts/ui-refs.ts"]));

  // ui:hit reads the frames the capture just approved. If the build or the
  // capture failed, a running server on 6108 could still answer and report a
  // clean result for a frame that was never rendered. Skip instead.
  const rendered = results.some((result) => result.name === "ui-shot" && result.code === 0);
  if (options.hit && rendered) results.push(await runStep("ui:hit", ["bun", "scripts/ui-hit.ts"]));
  if (options.hit && !rendered) console.log("\n- ui:hit skipped: no fresh capture");

  const widths = options.widths.split(",").map((width) => width.trim());
  const files = await artifacts(options.stories, options.themes, widths);

  console.log("\nSummary");
  for (const result of results) {
    console.log(
      `  ${result.code === 0 ? "ok  " : "FAIL"} ${result.name.padEnd(16)} ${result.ms}ms`
    );
  }
  if (options.hit && !rendered) console.log("  skip ui:hit           no fresh capture");

  if (files.length > 0) {
    console.log(`\nLook at these before reporting done (${resolve(OUT_DIR)}):`);
    for (const file of files) console.log(`  ${OUT_DIR}/${file}`);
  }

  const failed = results.filter((result) => result.code !== 0);
  if (failed.length > 0) {
    console.error(
      `\n${failed.length} step(s) failed: ${failed.map((result) => result.name).join(", ")}`
    );
    process.exit(1);
  }
}

await main();
