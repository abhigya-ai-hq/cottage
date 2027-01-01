#!/usr/bin/env bun
/**
 * Rendered rhythm check for the spacing contract in DESIGN.md.
 *
 * `ui:check` reads source text. It cannot see that a bubble and the answer
 * below it are 8px apart because the class list says `mt-2`, or that the gaps
 * on an element are correct while its container still carries a margin. This
 * script renders the committed Storybook fixtures and measures the boundaries
 * the contract names, with a ±1px tolerance for subpixel layout.
 *
 *   bun run build-storybook && bun run ui:rhythm
 *   bun run ui:rhythm -- --report      print the table, never fail
 *
 * The values are the contract in DESIGN.md, not today's rendering. Do not
 * lower a number to make the check pass; change the contract first.
 *
 * Selectors are test ids and data attributes owned by the components. A missing
 * one is reported as a failure with the file that must render it, rather than
 * skipped: the check must not go green because a surface lost its test seam.
 */

import { chromium, type Browser, type Page } from "@playwright/test";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { assertStoriesExist, prepareStoryPage, storyUrl } from "./ui-capture";

const ROOT = process.cwd();
const STATIC_DIR = resolve(ROOT, "storybook-static");
const PORT = Number(process.env.UI_RHYTHM_PORT ?? 6108);
const BASE = `http://127.0.0.1:${PORT}`;

/** Subpixel layout rounds to whole pixels, but not always to the same one. */
const TOLERANCE_PX = 1;

const CHAT_EXCHANGES = "m1-chat--short-exchanges";
const CHAT_DAYS = "m1-chat--two-days";
const CHAT_THREAD = "m1-chat--conversation";
const SIDEBAR = "m1-sidebar--pinned-and-archived";
const SIDEBAR_RAIL = "m1-sidebar--rail";

/**
 * Where each test id has to live. A stale selector is the failure this check
 * exists to catch, so the error names the owner instead of the id alone.
 */
const SELECTOR_OWNERS: Record<string, string> = {
  'data-testid="m1-message-log" > *': "src/m1/M1Chat.tsx",
  'data-testid="m1-day-divider"': "src/m1/chat/M1DayDivider.tsx",
  'data-testid="m1-composer-sheet"': "src/m1/M1Composer.tsx",
  'data-testid="m1-sidebar-group"': "src/m1/M1Sidebar.tsx",
  'data-testid="m1-sidebar-list"': "src/m1/M1Sidebar.tsx",
  'data-testid="m1-sidebar-row"': "src/m1/M1Sidebar.tsx",
  'data-testid="m1-sidebar-row-title"': "src/m1/M1Sidebar.tsx",
  'data-testid="m1-sidebar-row-kebab"': "src/m1/M1Sidebar.tsx",
  "#m1-sidebar": "src/m1/sidebar/SidebarRail.tsx or src/m1/M1Sidebar.tsx",
  'nav[aria-label="Threads"]': "src/m1/M1Sidebar.tsx",
  "[data-m1-turn]": "src/m1/chat/M1Turn.tsx",
  '[data-m1-turn="user"]': "src/m1/chat/M1Turn.tsx",
  '[data-m1-turn="assistant"]': "src/m1/chat/M1Turn.tsx",
  "[data-m1-bubble]": "src/m1/chat/M1Turn.tsx"
};

type Viewport = { name: string; width: number; height: number; touch: boolean };

const VIEWPORTS: readonly Viewport[] = [
  { name: "1280x800", width: 1280, height: 800, touch: false },
  { name: "390x800", width: 390, height: 800, touch: true }
];

type Sample = { actual: number | null; note?: string };
type Check = { name: string; expected: number; actual: number | null; note?: string };

function missing(selector: string, storyId: string): Sample {
  const owner = SELECTOR_OWNERS[selector] ?? "an M1 component";
  return {
    actual: null,
    note: `${selector} not found in ${storyId}; ${owner} must render it`
  };
}

async function openStory(
  browser: Browser,
  viewport: Viewport,
  storyId: string
): Promise<{ page: Page; close: () => Promise<void> }> {
  const context = await browser.newContext({
    viewport: { width: viewport.width, height: viewport.height },
    deviceScaleFactor: 1,
    colorScheme: "light",
    reducedMotion: "reduce",
    locale: "en-US",
    timezoneId: "UTC",
    hasTouch: viewport.touch
  });

  const page = await context.newPage();
  await page.goto(storyUrl(BASE, storyId), { waitUntil: "networkidle", timeout: 30_000 });
  await prepareStoryPage(page, "light");
  await page.waitForSelector('[data-m1-app], [data-testid="m1-sidebar-group"]', {
    timeout: 15_000
  });

  return { page, close: () => context.close() };
}

/**
 * Measure the exchange boundaries. Turns are identified by their data
 * attribute, never by a grouping or bubble class: a cosmetic rename must not
 * turn the gate red. The gap is measured from the user turn's own bottom edge.
 */
async function measureExchanges(page: Page, storyId: string): Promise<Record<string, Sample>> {
  const measured = await page.evaluate(() => {
    const turns = [
      ...document.querySelectorAll<HTMLElement>('[data-testid="m1-message-log"] [data-m1-turn]')
    ];
    const roleOf = (turn: HTMLElement): string => turn.getAttribute("data-m1-turn") ?? "";
    const bubbleOf = (turn: HTMLElement): HTMLElement | null =>
      turn.querySelector<HTMLElement>("[data-m1-bubble]");
    // The assistant turn's first element child is its answer body; the author
    // label before it is an absolutely positioned span and has no box.
    const answerOf = (turn: HTMLElement): HTMLElement | null =>
      turn.querySelector<HTMLElement>(":scope > div");

    const firstUserIndex = turns.findIndex((turn) => roleOf(turn) === "user");
    const firstUser = turns[firstUserIndex] ?? null;

    let firstAnswerIndex = -1;
    for (let index = firstUserIndex + 1; index < turns.length; index += 1) {
      if (roleOf(turns[index]) === "assistant") {
        firstAnswerIndex = index;
        break;
      }
    }
    const firstAnswer = firstAnswerIndex === -1 ? null : answerOf(turns[firstAnswerIndex]);

    let nextBubble: HTMLElement | null = null;
    for (let index = firstAnswerIndex + 1; index < turns.length; index += 1) {
      const bubble = bubbleOf(turns[index]);
      if (bubble !== null) {
        nextBubble = bubble;
        break;
      }
    }

    const round = (value: number): number => Math.round(value * 10) / 10;

    return {
      hasUserTurn: firstUser !== null,
      hasAnswer: firstAnswer !== null,
      hasNextBubble: nextBubble !== null,
      userTurnToAnswer:
        firstUser === null || firstAnswer === null
          ? null
          : round(
              firstAnswer.getBoundingClientRect().top - firstUser.getBoundingClientRect().bottom
            ),
      answerToNextBubble:
        firstAnswer === null || nextBubble === null
          ? null
          : round(
              nextBubble.getBoundingClientRect().top - firstAnswer.getBoundingClientRect().bottom
            )
    };
  });

  // The user turn's bottom edge, not the bubble's. On a phone the edit/branch
  // strip is in flow under the bubble and belongs to the turn, so the exchange
  // gap starts after it. On a desktop the strip is absolute and the two edges
  // coincide.
  const userTurnToAnswer: Sample =
    measured.userTurnToAnswer === null
      ? missing(
          measured.hasUserTurn ? '[data-m1-turn="assistant"]' : '[data-m1-turn="user"]',
          storyId
        )
      : { actual: measured.userTurnToAnswer };

  const answerToNextBubble: Sample =
    measured.answerToNextBubble === null
      ? missing(
          measured.hasNextBubble ? '[data-m1-turn="assistant"]' : "[data-m1-bubble]",
          `${storyId} (second exchange)`
        )
      : { actual: measured.answerToNextBubble };

  return {
    "user turn bottom to answer top": userTurnToAnswer,
    "answer bottom to next bubble top": answerToNextBubble
  };
}

async function measureDayDivider(page: Page, storyId: string): Promise<Record<string, Sample>> {
  const height = await page.evaluate(() => {
    const divider = document.querySelector<HTMLElement>('[data-testid="m1-day-divider"]');
    return divider === null ? null : divider.getBoundingClientRect().height;
  });

  return {
    "day divider block":
      height === null ? missing('data-testid="m1-day-divider"', storyId) : { actual: height }
  };
}

/**
 * The bottom stack, measured where the contract ends: the composer top edge
 * (the visible sheet/console border). In a thread the sheet sits inside the
 * 2px-bordered thread console, which draws the visible top edge and removes the
 * sheet's own border; the console is therefore the boundary when present. The
 * form is not used, because it can wrap the sheet with a notice or a toolbar
 * and would move the boundary silently. The inset below the composer is a shell
 * constant owned by the shell, not part of this contract.
 *
 * The reply's turn is the unit, not its Markdown. The newest reply keeps its
 * action rail in flow inside `[data-m1-turn="assistant"]`, so the turn's bottom
 * edge includes the 28px rail that belongs to the reply; measuring the answer
 * body would report that rail as gap.
 */
async function measureBottomStack(page: Page, storyId: string): Promise<Record<string, Sample>> {
  const measured = await page.evaluate(() => {
    const log = document.querySelector<HTMLElement>('[data-testid="m1-message-log"]');
    const turns = log === null ? [] : [...log.querySelectorAll<HTMLElement>("[data-m1-turn]")];
    const lastTurn = turns[turns.length - 1] ?? null;
    const sheet = document.querySelector<HTMLElement>('[data-testid="m1-composer-sheet"]');
    const shell = sheet?.closest<HTMLElement>('[data-testid="m1-thread-console"]') ?? sheet;
    const round = (value: number): number => Math.round(value * 10) / 10;

    const turnBox = lastTurn?.getBoundingClientRect() ?? null;
    const sheetBox = shell?.getBoundingClientRect() ?? null;

    return {
      hasTurn: lastTurn !== null,
      turnToComposer:
        turnBox === null || sheetBox === null ? null : round(sheetBox.top - turnBox.bottom)
    };
  });

  return {
    "last reply to composer top":
      measured.turnToComposer === null
        ? missing(measured.hasTurn ? 'data-testid="m1-composer-sheet"' : "[data-m1-turn]", storyId)
        : { actual: measured.turnToComposer }
  };
}

/**
 * Transcript top padding: the scroll port's content column owns it, not the
 * scroll port itself (a scroll container's padding scrolls with the content).
 */
async function measureTranscriptPadding(
  page: Page,
  storyId: string
): Promise<Record<string, Sample>> {
  const padding = await page.evaluate(() => {
    const log = document.querySelector<HTMLElement>('[data-testid="m1-message-log"]');
    const column = log?.firstElementChild;
    if (!(column instanceof HTMLElement)) return null;
    return Number.parseFloat(getComputedStyle(column).paddingTop);
  });

  return {
    "transcript top padding":
      padding === null || Number.isNaN(padding)
        ? missing('[data-testid="m1-message-log"] > *', storyId)
        : { actual: padding }
  };
}

/** The last user bubble's own padding, all four sides. */
async function measureBubblePadding(page: Page, storyId: string): Promise<Record<string, Sample>> {
  const padding = await page.evaluate(() => {
    const turns = [
      ...document.querySelectorAll<HTMLElement>(
        '[data-testid="m1-message-log"] [data-m1-turn="user"]'
      )
    ];
    const bubble = turns[turns.length - 1]?.querySelector<HTMLElement>("[data-m1-bubble]") ?? null;
    if (bubble === null) return null;
    const style = getComputedStyle(bubble);
    return {
      top: Number.parseFloat(style.paddingTop),
      right: Number.parseFloat(style.paddingRight),
      bottom: Number.parseFloat(style.paddingBottom),
      left: Number.parseFloat(style.paddingLeft)
    };
  });

  const fallback = (): Sample => missing("[data-m1-bubble]", storyId);

  return {
    "user bubble padding top":
      padding === null || Number.isNaN(padding.top) ? fallback() : { actual: padding.top },
    "user bubble padding right":
      padding === null || Number.isNaN(padding.right) ? fallback() : { actual: padding.right },
    "user bubble padding bottom":
      padding === null || Number.isNaN(padding.bottom) ? fallback() : { actual: padding.bottom },
    "user bubble padding left":
      padding === null || Number.isNaN(padding.left) ? fallback() : { actual: padding.left }
  };
}

/** Nav top padding: the section groups live inside the conversations nav. */
async function measureNavPadding(page: Page, storyId: string): Promise<Record<string, Sample>> {
  const selector = 'nav[aria-label="Threads"]';
  const padding = await page.evaluate((navSelector) => {
    const nav = document.querySelector<HTMLElement>(navSelector);
    if (nav === null) return null;
    return Number.parseFloat(getComputedStyle(nav).paddingTop);
  }, selector);

  return {
    "sidebar nav top padding":
      padding === null || Number.isNaN(padding) ? missing(selector, storyId) : { actual: padding }
  };
}

/**
 * The rail shell: one flush column in both frames. On a desktop it is attached
 * to the window's top and left edges and divided from the chat by one hairline;
 * in the phone drawer it is the same full-bleed surface over the scrim. There
 * is no card and no gutter at either width.
 */
async function measureSidebarShell(page: Page, storyId: string): Promise<Record<string, Sample>> {
  const measured = await page.evaluate(() => {
    const rail = document.querySelector<HTMLElement>("#m1-sidebar");
    const round = (value: number): number => Math.round(value * 10) / 10;
    const railBox = rail?.getBoundingClientRect() ?? null;
    return {
      railLeft: railBox === null ? null : round(railBox.left),
      railTop: railBox === null ? null : round(railBox.top),
      railBottom: railBox === null ? null : round(railBox.bottom),
      railWidth: railBox === null ? null : round(railBox.width)
    };
  });

  const noRail = (): Sample => missing("#m1-sidebar", storyId);

  return {
    "sidebar column left": measured.railLeft === null ? noRail() : { actual: measured.railLeft },
    "sidebar column top": measured.railTop === null ? noRail() : { actual: measured.railTop },
    "sidebar column bottom":
      measured.railBottom === null ? noRail() : { actual: measured.railBottom },
    "sidebar column width": measured.railWidth === null ? noRail() : { actual: measured.railWidth }
  };
}

/**
 * The sidebar's rail and gap hierarchy. Text left is measured from the first
 * non-empty text node inside the label, not from the label's contents as a
 * whole: an inline chevron before the text puts the element's union rect at
 * the container's padding edge, while the contract is where the text starts.
 */
async function measureSidebar(
  page: Page,
  storyId: string,
  railLeft: number
): Promise<Record<string, Sample>> {
  const measured = await page.evaluate(() => {
    const groups = [...document.querySelectorAll<HTMLElement>('[data-testid="m1-sidebar-group"]')];
    // The flat conversation list is a block at the same level as the named
    // sections, so the 24 px section gap is measured across every block rather
    // than between two headings that may sit either side of it.
    const blocks = [
      ...document.querySelectorAll<HTMLElement>(
        '[data-testid="m1-sidebar-group"], [data-testid="m1-sidebar-list"]'
      )
    ];
    const round = (value: number): number => Math.round(value * 10) / 10;

    const labelOf = (group: HTMLElement): HTMLElement | null =>
      group.firstElementChild instanceof HTMLElement ? group.firstElementChild : null;
    const textLeft = (label: HTMLElement): number | null => {
      const walker = document.createTreeWalker(label, NodeFilter.SHOW_TEXT);
      for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
        if ((node.nodeValue ?? "").trim() === "") continue;
        const range = document.createRange();
        range.selectNodeContents(node);
        const box = range.getBoundingClientRect();
        if (box.width === 0 && box.height === 0) continue;
        return box.left;
      }
      // An image-only role="img" mark (the wordmark) has an accessible label
      // but no text node; its own box left is the rail it occupies.
      if (label.getAttribute("role") === "img" && label.getAttribute("aria-label") !== null) {
        const box = label.getBoundingClientRect();
        if (box.width > 0 || box.height > 0) return box.left;
      }
      return null;
    };
    const rowsOf = (group: HTMLElement): HTMLElement[] => [
      ...group.querySelectorAll<HTMLElement>('[data-testid="m1-sidebar-row"]')
    ];

    const firstGroup = groups[0] ?? null;
    const firstRow = firstGroup === null ? null : (rowsOf(firstGroup)[0] ?? null);
    const firstLabel = firstGroup === null ? null : labelOf(firstGroup);
    const firstTitle =
      firstRow?.querySelector<HTMLElement>('[data-testid="m1-sidebar-row-title"]') ?? null;

    // The kebab reserve is measured on the row that actually reaches it: a
    // short title sizes to its text and proves nothing. The longest title is
    // the one the cap constrains, so it is the row that must clear the kebab.
    const longestTitle = [
      ...document.querySelectorAll<HTMLElement>('[data-testid="m1-sidebar-row-title"]')
    ].reduce<HTMLElement | null>(
      (longest, title) =>
        longest === null || (title.textContent ?? "").length > (longest.textContent ?? "").length
          ? title
          : longest,
      null
    );
    const longestRow = longestTitle?.closest<HTMLElement>('[data-testid="m1-sidebar-row"]') ?? null;
    // The kebab is a sibling of the row button, inside the same `li`.
    const longestKebab =
      longestRow?.parentElement?.querySelector<HTMLElement>(
        '[data-testid="m1-sidebar-row-kebab"]'
      ) ?? null;
    const longestHost = longestTitle?.parentElement ?? null;

    const pitchBlock = blocks.find((block) => rowsOf(block).length >= 2) ?? null;
    const pitchRows = pitchBlock === null ? [] : rowsOf(pitchBlock);

    // The wordmark heads the same text rail as the sections below it.
    const rail = document.querySelector<HTMLElement>("#m1-sidebar");
    const wordmark = rail?.querySelector<HTMLElement>('[role="img"][aria-label="Cottage"]') ?? null;
    // The header's controls and the rows must share one right edge; a reserved
    // scrollbar gutter is invisible and still pulls the rows inboard of it.
    const headerActions =
      rail?.querySelector<HTMLElement>('[data-testid="m1-sidebar-header-actions"]') ?? null;

    const labelRails = groups.map((group) => {
      const label = labelOf(group);
      return {
        label: (label?.textContent ?? "").trim(),
        left: label === null ? null : textLeft(label)
      };
    });

    return {
      labelRails,
      wordmarkLeft: wordmark === null ? null : textLeft(wordmark),
      headerToRowRight:
        headerActions === null || firstRow === null
          ? null
          : round(
              headerActions.getBoundingClientRect().right - firstRow.getBoundingClientRect().right
            ),
      titleLeft: firstTitle?.getBoundingClientRect().left ?? null,
      titleToKebab:
        longestHost === null || longestKebab === null
          ? null
          : round(
              longestKebab.getBoundingClientRect().left - longestHost.getBoundingClientRect().right
            ),
      labelToRow:
        firstLabel === null || firstRow === null
          ? null
          : round(firstRow.getBoundingClientRect().top - firstLabel.getBoundingClientRect().bottom),
      rowPitch:
        pitchRows.length < 2
          ? null
          : round(
              pitchRows[1].getBoundingClientRect().top - pitchRows[0].getBoundingClientRect().top
            ),
      sectionGap:
        blocks.length < 2
          ? null
          : round(blocks[1].getBoundingClientRect().top - blocks[0].getBoundingClientRect().bottom)
    };
  });

  // Every section label must sit on the same rail. The worst deviation is the
  // reported value, not the first label: a section that keeps its own rail —
  // the archived header with its chevron was one — must fail even when the
  // label above it is correct.
  const rails = measured.labelRails.filter(
    (rail): rail is { label: string; left: number } => rail.left !== null
  );
  const worstRail = rails.reduce<{ label: string; left: number } | null>(
    (worst, rail) =>
      worst === null || Math.abs(rail.left - railLeft) > Math.abs(worst.left - railLeft)
        ? rail
        : worst,
    null
  );

  const labelScope: Sample =
    measured.labelRails.length === 0
      ? missing('data-testid="m1-sidebar-group"', storyId)
      : worstRail === null
        ? missing('data-testid="m1-sidebar-group"', storyId)
        : {
            actual: worstRail.left,
            note:
              Math.abs(worstRail.left - railLeft) <= TOLERANCE_PX
                ? undefined
                : `section "${worstRail.label}" is the furthest from the ${railLeft}px rail`
          };

  return {
    "sidebar wordmark left":
      measured.wordmarkLeft === null
        ? missing('the rail wordmark ([role="img"][aria-label="Cottage"])', storyId)
        : { actual: measured.wordmarkLeft },
    "sidebar label left": labelScope,
    "sidebar row title left":
      measured.titleLeft === null
        ? missing('data-testid="m1-sidebar-row-title"', storyId)
        : { actual: measured.titleLeft },
    "sidebar header actions to row right":
      measured.headerToRowRight === null
        ? missing(
            'data-testid="m1-sidebar-header-actions" and data-testid="m1-sidebar-row"',
            storyId
          )
        : { actual: measured.headerToRowRight },
    "sidebar label bottom to first row top":
      measured.labelToRow === null
        ? missing('data-testid="m1-sidebar-row"', storyId)
        : { actual: measured.labelToRow },
    "sidebar title to kebab":
      measured.titleToKebab === null
        ? missing('data-testid="m1-sidebar-row-kebab"', storyId)
        : { actual: measured.titleToKebab },
    "sidebar row pitch":
      measured.rowPitch === null
        ? missing('data-testid="m1-sidebar-row"', storyId)
        : { actual: measured.rowPitch },
    "sidebar section gap":
      measured.sectionGap === null
        ? missing('data-testid="m1-sidebar-group"', storyId)
        : { actual: measured.sectionGap }
  };
}

async function runViewport(browser: Browser, viewport: Viewport): Promise<Check[]> {
  const checks: Check[] = [];

  const add = (samples: Record<string, Sample>, expected: Record<string, number>): void => {
    for (const [name, value] of Object.entries(expected)) {
      const sample = samples[name] ?? {
        actual: null,
        note: `no measurement named "${name}"`
      };
      checks.push({ name, expected: value, actual: sample.actual, note: sample.note });
    }
  };

  {
    const { page, close } = await openStory(browser, viewport, CHAT_EXCHANGES);
    try {
      add(await measureExchanges(page, CHAT_EXCHANGES), {
        "user turn bottom to answer top": 16,
        "answer bottom to next bubble top": 32
      });
      add(await measureBubblePadding(page, CHAT_EXCHANGES), {
        "user bubble padding top": 8,
        "user bubble padding right": 12,
        "user bubble padding bottom": 8,
        "user bubble padding left": 12
      });
      add(await measureBottomStack(page, CHAT_EXCHANGES), {
        "last reply to composer top": 32
      });
    } finally {
      await close();
    }
  }

  {
    const { page, close } = await openStory(browser, viewport, CHAT_DAYS);
    try {
      add(await measureDayDivider(page, CHAT_DAYS), { "day divider block": 80 });
    } finally {
      await close();
    }
  }

  {
    const { page, close } = await openStory(browser, viewport, CHAT_THREAD);
    try {
      add(await measureBottomStack(page, CHAT_THREAD), {
        "last reply to composer top": 32
      });
      add(await measureTranscriptPadding(page, CHAT_THREAD), {
        "transcript top padding": 24
      });
    } finally {
      await close();
    }
  }

  {
    const { page, close } = await openStory(browser, viewport, SIDEBAR);
    try {
      // Row height is 32 on a desktop and 44 on a phone, so the 4px row gap
      // gives a 36px pitch on a desktop and 48px on a phone. The rail, label
      // and section gaps are the same at both widths and are asserted at both.
      // Content sits 16px from the window edge, the row pill 8px inside it and
      // the text 8px inside the pill: one 32px text rail in both frames.
      const textRail = 32;
      // A chat row starts its 14px leading glyph on the 32px rail and steps
      // its title one 8px gap past it; labels and the wordmark stay on the rail.
      const rowTitleRail = textRail + 14 + 8;
      const expected: Record<string, number> = {
        "sidebar wordmark left": textRail,
        "sidebar label left": textRail,
        "sidebar row title left": rowTitleRail,
        "sidebar header actions to row right": 0,
        "sidebar label bottom to first row top": 12,
        "sidebar section gap": 24,
        "sidebar row pitch": viewport.width >= 768 ? 36 : 48
      };

      const sidebarSamples = await measureSidebar(page, SIDEBAR, textRail);
      add(sidebarSamples, expected);
      // The phone and the tablet hold the kebab on the row, so the title must
      // stop clear of its hit box; only a hover-capable desktop lets the title
      // run the full width. The phone viewport is the one with touch: true, and
      // it is where this boundary is asserted: title host right + 4 <= kebab
      // left. A desktop would measure a negative value by design, so asserting
      // it there would encode the overlay rather than the reserve.
      if (viewport.touch) {
        add(sidebarSamples, { "sidebar title to kebab": 4 });
      }
      add(await measureNavPadding(page, SIDEBAR), {
        "sidebar nav top padding": 24
      });

      const shellSamples = await measureSidebarShell(page, SIDEBAR);
      // One flush column at both widths: attached to the top and left window
      // edges and full height, with no gutter or card.
      add(shellSamples, {
        "sidebar column left": 0,
        "sidebar column top": 0,
        "sidebar column bottom": 800,
        "sidebar column width": 280
      });
    } finally {
      await close();
    }
  }

  {
    const { page, close } = await openStory(browser, viewport, SIDEBAR_RAIL);
    try {
      const shellSamples = await measureSidebarShell(page, SIDEBAR_RAIL);
      if (viewport.width >= 768) {
        // Collapsed: the same flush column at 64px, no gutter or card. The
        // icon column stays centred on x = 32.
        add(shellSamples, {
          "sidebar column left": 0,
          "sidebar column top": 0,
          "sidebar column bottom": 800,
          "sidebar column width": 64
        });
      } else {
        // A sideways phone is a drawer too; the collapsed branch never renders.
        add(shellSamples, {
          "sidebar column left": 0,
          "sidebar column top": 0,
          "sidebar column bottom": 800,
          "sidebar column width": 280
        });
      }
    } finally {
      await close();
    }
  }

  return checks;
}

function report(viewport: Viewport, checks: Check[]): number {
  console.log(`\n${viewport.name} — chat rhythm and sidebar rail\n`);
  const width = Math.max(...checks.map((check) => check.name.length));

  let failures = 0;
  for (const check of checks) {
    const delta =
      check.actual === null ? null : Math.round((check.actual - check.expected) * 10) / 10;
    const pass = delta !== null && Math.abs(delta) <= TOLERANCE_PX;
    if (!pass) failures += 1;

    const actual = check.actual === null ? "missing" : `${check.actual}`;
    const deltaText = delta === null ? "—" : `${delta > 0 ? "+" : ""}${delta}`;
    console.log(
      `  ${pass ? "ok  " : "FAIL"}  ${check.name.padEnd(width)}  ` +
        `expected ${String(check.expected).padStart(4)}  actual ${actual.padStart(7)}  ` +
        `delta ${deltaText.padStart(4)}`
    );
    if (check.note !== undefined) console.log(`        ${check.note}`);
  }

  return failures;
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const reportOnly = args.includes("--report");

  if (!existsSync(resolve(STATIC_DIR, "index.html"))) {
    throw new Error(
      "storybook-static is missing. Build the fixture first:\n  bun run build-storybook"
    );
  }

  // A foreign process on the same port answers `/index.json`, and the run would
  // silently measure another build. Refuse before spawning.
  let occupied = false;
  try {
    await fetch(`${BASE}/index.json`, { signal: AbortSignal.timeout(750) });
    occupied = true;
  } catch {
    // Connection refused: the port is free.
  }
  if (occupied) {
    throw new Error(
      `port ${PORT} is already in use. Stop the other server, or set UI_RHYTHM_PORT ` +
        "to a free port."
    );
  }

  const server = Bun.spawn(["bun", "scripts/serve-static.ts", STATIC_DIR, String(PORT)], {
    cwd: ROOT,
    stdout: "pipe",
    stderr: "inherit"
  });

  // Second guard: if the child fails for another reason, do not let the poll
  // accept a foreign listener that appeared after the probe.
  let serverExit: number | null = null;
  void server.exited.then((code) => {
    serverExit = code;
  });

  const stop = (): void => {
    server.kill();
  };

  try {
    let ready = false;
    for (let attempt = 0; attempt < 100; attempt += 1) {
      if (serverExit !== null) {
        throw new Error(
          `static server exited (${serverExit}). Port ${PORT} is probably in use; ` +
            "set UI_RHYTHM_PORT to a free port."
        );
      }
      try {
        const response = await fetch(`${BASE}/index.json`);
        if (response.ok) {
          ready = true;
          break;
        }
      } catch {
        // The server has not bound the port yet.
      }
      await Bun.sleep(100);
    }
    if (!ready) throw new Error(`static server did not start at ${BASE}`);

    const storyIds = [CHAT_EXCHANGES, CHAT_DAYS, CHAT_THREAD, SIDEBAR, SIDEBAR_RAIL];
    await assertStoriesExist(BASE, storyIds);

    const browser = await chromium.launch();
    const results: { viewport: Viewport; checks: Check[] }[] = [];
    try {
      for (const viewport of VIEWPORTS) {
        results.push({ viewport, checks: await runViewport(browser, viewport) });
      }
    } finally {
      await browser.close();
    }

    // Derived from the assertion maps, so the summary cannot drift from what
    // actually ran.
    const targets = [...new Set(results.flatMap((result) => result.checks.map((c) => c.expected)))];
    const total = results.reduce((sum, result) => sum + result.checks.length, 0);

    console.log("ui:rhythm — rendered spacing contract (±1px)\n");
    console.log("  story  " + storyIds.join(", "));
    console.log(`  ${total} assertions, targets ${targets.join(", ")} px`);

    let failures = 0;
    for (const result of results) failures += report(result.viewport, result.checks);

    if (failures === 0) {
      console.log("\nAll rhythm assertions passed.");
      return;
    }

    console.log(`\n${failures} rhythm assertion(s) failed.`);
    if (reportOnly) {
      console.log("(report mode: not failing)");
      return;
    }
    process.exitCode = 1;
  } finally {
    stop();
  }
}

if (import.meta.main) {
  await main();
}
