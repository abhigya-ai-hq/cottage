#!/usr/bin/env bun
/**
 * Geometry checks the static rules cannot see.
 *
 * Two failures this exists for, both real:
 *   1. A turn that reserves invisible height. The copy actions used to sit in
 *      normal flow below 1200px, so a one-line message was 72px tall and a
 *      short conversation looked like a list. Counting classes cannot see it.
 *   2. A control that is painted under something else. The user copy button
 *      was positioned in the 8px answer gap, under the reply text, and could
 *      not be clicked. No rule in DESIGN.md could have caught that.
 *
 *   bun run ui:hit
 *
 * Requires `storybook-static` and a Chromium browser:
 *   bun run build-storybook && bunx playwright install chromium
 */

import { chromium } from "@playwright/test";
import { existsSync } from "node:fs";
import {
  REFERENCE_STORIES,
  REFERENCE_VIEWPORTS,
  THEMES,
  prepareStoryPage,
  storyUrl,
  type Theme,
  type Viewport
} from "./ui-capture";

const PORT = 6108;
const BASE = `http://127.0.0.1:${PORT}`;

/** Invisible gap a turn may carry beyond its content, in px. */
const TURN_SLACK = 12;

type Issue = { story: string; theme: Theme; width: string; kind: string; detail: string };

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

async function inspect(
  browser: Awaited<ReturnType<typeof chromium.launch>>,
  story: string,
  theme: Theme,
  viewport: Viewport
): Promise<Omit<Issue, "story" | "theme" | "width">[]> {
  const context = await browser.newContext({
    viewport: { width: viewport.width, height: viewport.height },
    deviceScaleFactor: 1,
    colorScheme: theme,
    reducedMotion: "reduce",
    hasTouch: viewport.name === "390",
    locale: "en-US",
    timezoneId: "UTC"
  });

  try {
    const page = await context.newPage();
    await page.goto(storyUrl(BASE, story), { waitUntil: "networkidle" });
    await prepareStoryPage(page, theme);

    return await page.evaluate((slackLimit: number) => {
      const issues: { kind: string; detail: string }[] = [];

      // 1. Turns must not reserve invisible height.
      const log = document.querySelector('[data-testid="m1-message-log"]');
      /**
       * Opacity compounds down the tree, and the turn actions apply it to the
       * buttons rather than to the row that holds them. Multiplying the chain
       * to the document catches a transparent wrapper and a transparent control
       * inside a visible wrapper.
       */
      const effectiveOpacity = (el: Element): number => {
        let value = 1;
        for (let node: Element | null = el; node !== null; node = node.parentElement) {
          value *= Number(getComputedStyle(node).opacity);
          if (value <= 0.1) return value;
        }
        return value;
      };

      if (log) {
        /**
         * The row earns a place in the content box only while a reader can see
         * it. On the phone it is out of flow and transparent until the turn is
         * tapped; on desktop it is out of flow and transparent until hover.
         */
        const actionsAreVisible = (row: Element): boolean =>
          effectiveOpacity(row) > 0.1 &&
          Array.from(
            row.querySelectorAll("button, a[href], input, textarea, select, [role='button']")
          ).some((control) => effectiveOpacity(control) > 0.1);

        for (const turn of log.querySelectorAll(".group\\/turn")) {
          const turnRect = turn.getBoundingClientRect();
          const actions = turn.querySelector('[data-testid="m1-message-actions"]');
          let top = Number.POSITIVE_INFINITY;
          let bottom = Number.NEGATIVE_INFINITY;

          for (const el of turn.querySelectorAll("*")) {
            // The row itself, everything inside it, and every ancestor of it.
            // Descendants belong to the row, which is measured separately. An
            // ancestor's box contains the row, so measuring it puts the row's
            // height back into the union and launders the exact slack this
            // check looks for.
            if (actions && (actions.contains(el) || el.contains(actions))) continue;
            // An invisible box is not content. Counting it would make reserved
            // space look occupied.
            if (effectiveOpacity(el) <= 0.1) continue;
            const rect = el.getBoundingClientRect();
            if (rect.width === 0 || rect.height === 0) continue;
            top = Math.min(top, rect.top);
            bottom = Math.max(bottom, rect.bottom);
          }

          // The row was excluded with its ancestors; add it back only when it
          // is actually painted.
          if (actions && actionsAreVisible(actions)) {
            const rect = actions.getBoundingClientRect();
            if (rect.width > 0 && rect.height > 0) {
              top = Math.min(top, rect.top);
              bottom = Math.max(bottom, rect.bottom);
            }
          }

          if (!Number.isFinite(top)) continue;
          const slack = Math.round(turnRect.height - (bottom - top));
          if (slack > slackLimit) {
            const text = (turn.textContent ?? "").trim().slice(0, 28);
            issues.push({ kind: "turn-slack", detail: `${slack}px slack around "${text}"` });
          }
        }
      }

      // 2. Controls must not be painted under something else. Hover is
      //    simulated so the result does not depend on the device: the bug was
      //    invisible on desktop precisely because the button was opacity 0
      //    until pointer entry.
      const visibleInScrollPort = (el: Element, x: number, y: number): boolean => {
        let node = el.parentElement;
        while (node) {
          const style = getComputedStyle(node);
          if (/(auto|scroll)/.test(`${style.overflowY} ${style.overflowX}`)) {
            const rect = node.getBoundingClientRect();
            if (x < rect.left || x > rect.right || y < rect.top || y > rect.bottom) return false;
          }
          node = node.parentElement;
        }
        return true;
      };

      for (const row of document.querySelectorAll<HTMLElement>(
        '[data-testid="m1-message-actions"]'
      )) {
        row.style.pointerEvents = "auto";
        for (const button of row.querySelectorAll<HTMLElement>("button")) {
          button.style.opacity = "1";
        }
      }
      for (const el of document.querySelectorAll<HTMLElement>(
        'button, a[href], input, textarea, select, [role="button"]'
      )) {
        const style = getComputedStyle(el);
        if (style.display === "none" || style.visibility === "hidden") continue;
        if (effectiveOpacity(el) < 0.5) continue;
        if (el.closest('[aria-hidden="true"]')) continue;
        // Controls inside a closed <details> are not painted or interactive.
        if (el.closest("details:not([open])") && !el.closest("summary")) continue;

        const rect = el.getBoundingClientRect();
        if (rect.width < 8 || rect.height < 8) continue;

        const x = rect.left + rect.width / 2;
        const y = rect.top + rect.height / 2;
        if (x < 0 || y < 0 || x > window.innerWidth || y > window.innerHeight) continue;
        if (!visibleInScrollPort(el, x, y)) continue;

        // A modal makes the page behind it inert by design.
        const modal = document.querySelector<HTMLElement>(
          '[role="dialog"][data-state="open"], [data-testid="m1-sheet"]'
        );
        if (modal && !modal.contains(el)) continue;

        const hit = document.elementFromPoint(x, y);
        if (!hit) continue;
        if (hit === el || el.contains(hit) || hit.contains(el)) continue;

        const name = el.getAttribute("aria-label") ?? (el.textContent ?? "").trim().slice(0, 20);
        const hitClass = (hit.getAttribute("class") ?? "").slice(0, 48);
        issues.push({
          kind: "covered",
          detail: `"${name}" at ${Math.round(rect.left)},${Math.round(rect.top)} ${Math.round(rect.width)}x${Math.round(rect.height)} covered by <${hit.tagName.toLowerCase()} class="${hitClass}">`
        });
      }

      return issues;
    }, TURN_SLACK);
  } finally {
    await context.close();
  }
}

async function main(): Promise<void> {
  if (!existsSync("storybook-static/index.html")) {
    console.error("storybook-static/ is missing. Run `bun run build-storybook` first.");
    process.exit(1);
  }

  const server = Bun.spawn(["bun", "scripts/serve-static.ts", "storybook-static", String(PORT)], {
    stdout: "ignore",
    stderr: "inherit"
  });
  await waitForServer(BASE);

  const browser = await chromium.launch();
  const issues: Issue[] = [];

  try {
    for (const story of REFERENCE_STORIES) {
      for (const theme of THEMES) {
        for (const viewport of REFERENCE_VIEWPORTS) {
          const found = await inspect(browser, story, theme, viewport);
          for (const issue of found) issues.push({ story, theme, width: viewport.name, ...issue });
        }
      }
    }
  } finally {
    await browser.close();
    server.kill();
  }

  const checked = REFERENCE_STORIES.length * THEMES.length * REFERENCE_VIEWPORTS.length;
  console.log(`${checked} screen(s) inspected`);

  if (issues.length === 0) {
    console.log("No geometry problems.");
    return;
  }

  console.error(`\n${issues.length} geometry problem(s):\n`);
  for (const issue of issues) {
    console.error(`  ${issue.kind}  ${issue.story} ${issue.width}/${issue.theme} — ${issue.detail}`);
  }
  process.exit(1);
}

await main();
