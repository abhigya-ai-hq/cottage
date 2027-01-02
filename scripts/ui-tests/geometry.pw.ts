import { expect, test, type Page } from "@playwright/test";
import { prepareStoryPage, storyUrl } from "../ui-capture";
import { guardStorybookServer } from "./setup";

test.beforeAll(async () => {
  await guardStorybookServer();
});

/**
 * Geometry the static rules and the pixel references cannot state.
 *
 * The reference set captures 390 and 1280 only, so the claims this change makes
 * — the composer clears the fold, a starter label stays on one line, and the
 * first send keeps the field's width and left edge — have nowhere else to fail.
 * They are measured here rather than asserted as class names or character
 * counts.
 *
 *   bun run ui:test
 */

async function openStory(page: Page, storyId: string, width: number, height: number) {
  await page.setViewportSize({ width, height });
  await page.goto(storyUrl("", storyId), { waitUntil: "networkidle" });
  await prepareStoryPage(page, "light");
  await page.waitForSelector('[data-testid="m1-composer"]');
}

function composerBottom(page: Page): Promise<number> {
  return page.evaluate(() => {
    const composer = document.querySelector('[data-testid="m1-composer"]');
    if (composer === null) return Number.POSITIVE_INFINITY;
    return Math.round(composer.getBoundingClientRect().bottom);
  });
}

type Box = {
  left: number;
  width: number;
  viewport: number;
  docScrollWidth: number;
  docClientWidth: number;
};

function boxOf(page: Page, selector: string): Promise<Box | null> {
  return page.evaluate((query: string) => {
    const element = document.querySelector<HTMLElement>(query);
    if (element === null) return null;
    const rect = element.getBoundingClientRect();
    return {
      left: Math.round(rect.left),
      width: Math.round(rect.width),
      viewport: window.innerWidth,
      docScrollWidth: document.documentElement.scrollWidth,
      docClientWidth: document.documentElement.clientWidth
    };
  }, selector);
}

/** The field's box. Its width and left edge are what a first send changes. */
function composerBox(page: Page): Promise<Box | null> {
  return boxOf(page, '[data-testid="m1-composer"]');
}

test("the composer clears the fold at 320x568 without a recent conversation", async ({ page }) => {
  await openStory(page, "m1-chat--empty", 320, 568);

  const { bottom, viewport, scrolled } = await page.evaluate(() => {
    const composer = document.querySelector('[data-testid="m1-composer"]');
    const sheet = document.querySelector('[data-testid="m1-start-sheet"]');
    // The sidebar is also an `.m1-scroll`; find the sheet's own scroll port.
    let port = sheet?.parentElement ?? null;
    while (port !== null && !/(auto|scroll)/.test(getComputedStyle(port).overflowY)) {
      port = port.parentElement;
    }
    return {
      bottom:
        composer === null ? Number.POSITIVE_INFINITY : composer.getBoundingClientRect().bottom,
      viewport: window.innerHeight,
      scrolled: port?.scrollTop ?? 0
    };
  });

  expect(Math.round(bottom)).toBeLessThanOrEqual(viewport);
  // Reaching it must not require scrolling inside the sheet.
  expect(scrolled).toBe(0);
});

test("the composer clears the fold at 768x500 landscape", async ({ page }) => {
  await openStory(page, "m1-chat--empty", 768, 500);

  expect(await composerBottom(page)).toBeLessThanOrEqual(500);
});

test("the first send keeps the composer's width and left edge", async ({ page }) => {
  await openStory(page, "m1-chat--empty", 1280, 800);
  const empty = await composerBox(page);
  const consoleBox = await page.locator('[data-testid="m1-start-console"]').boundingBox();

  await openStory(page, "m1-chat--conversation", 1280, 800);
  const active = await composerBox(page);

  expect(empty).not.toBeNull();
  expect(active).not.toBeNull();
  // One column at both ends of the send: the field is 768px wide and 391px from
  // the left at 1280x800. Before this it was 640px at 460 in the empty state and
  // 768px at 391 in a thread, so the column jumped 128px on the first prompt —
  // a 5px difference is enough to fail here.
  expect(Math.abs((empty?.width ?? 0) - (active?.width ?? 0))).toBeLessThanOrEqual(1);
  expect(Math.abs((empty?.left ?? 0) - (active?.left ?? 0))).toBeLessThanOrEqual(1);

  // The start console wraps the field with the shared 2px ink border, so its
  // outer edge sits 2px outside the field on every side.
  expect(consoleBox).not.toBeNull();
  expect(consoleBox!.width).toBe((empty?.width ?? 0) + 4);
  expect(Math.abs(consoleBox!.x - ((empty?.left ?? 0) - 2))).toBeLessThanOrEqual(1);
});

test("the first send keeps one column at an 18px root", async ({ page }) => {
  await openStory(page, "m1-chat--empty", 1280, 800);
  await page.addStyleTag({ content: "html { font-size: 18px; }" });
  const empty = await composerBox(page);

  await openStory(page, "m1-chat--conversation", 1280, 800);
  await page.addStyleTag({ content: "html { font-size: 18px; }" });
  const active = await composerBox(page);

  expect(empty).not.toBeNull();
  expect(active).not.toBeNull();
  // Both caps are rem-based, so the dock's inner width still decides the field
  // when the reader raises the root font size.
  expect(Math.abs((empty?.width ?? 0) - (active?.width ?? 0))).toBeLessThanOrEqual(1);
  expect(Math.abs((empty?.left ?? 0) - (active?.left ?? 0))).toBeLessThanOrEqual(1);
});

test("the first send keeps the composer's width and left edge at 1024", async ({ page }) => {
  await openStory(page, "m1-chat--empty", 1024, 800);
  const empty = await composerBox(page);

  await openStory(page, "m1-chat--conversation", 1024, 800);
  const active = await composerBox(page);

  expect(empty).not.toBeNull();
  expect(active).not.toBeNull();
  // 1024 is below `m1-wide`, so neither state carries the gutter. The caps are
  // rem-based, so the two stories share a column here at every root size.
  expect(Math.abs((empty?.width ?? 0) - (active?.width ?? 0))).toBeLessThanOrEqual(1);
  expect(Math.abs((empty?.left ?? 0) - (active?.left ?? 0))).toBeLessThanOrEqual(1);
});

test.describe("the composer on a phone", () => {
  test.use({ hasTouch: true });

  test("is the viewport minus its gutters in both states", async ({ page }) => {
    await openStory(page, "m1-chat--empty", 390, 844);
    const empty = await composerBox(page);

    await openStory(page, "m1-chat--conversation", 390, 844);
    const active = await composerBox(page);

    for (const [state, measured] of [
      ["empty", empty],
      ["conversation", active]
    ] as const) {
      expect(measured, `no composer in ${state}`).not.toBeNull();
      // 32px is the phone gutter: 16px either side, in both states.
      expect(measured?.width, state).toBe((measured?.viewport ?? 0) - 32);
      expect(measured?.left, state).toBe(16);
      // A column that changes width on send would scroll the page sideways.
      expect(measured?.docScrollWidth, state).toBeLessThanOrEqual(measured?.docClientWidth ?? 0);
    }

    expect(empty?.width).toBe(active?.width);
    expect(empty?.left).toBe(active?.left);
  });
});

test("the start screen offers no starter shortcuts at 320px", async ({ page }) => {
  await openStory(page, "m1-chat--empty", 320, 568);

  const rows = await page.evaluate(() => ({
    starters: document.querySelectorAll("[data-starter-id]").length,
    prompts: document.querySelectorAll('[role="group"][aria-label="Example prompts"]').length
  }));

  expect(rows.starters).toBe(0);
  expect(rows.prompts).toBe(0);
});

/**
 * The phone's width is the reading width: the header, the transcript and the
 * composer share one pair of 16px gutters and the reading column between them is
 * as wide as what is left. The caps in the chat surfaces are the desktop measure
 * (`max-w-[896px]` outer, `max-w-[644px]` reading); a phone must never see them
 * bind, or the column centres with margins on both sides and the screen is no
 * longer full.
 */
test.describe("the transcript on a phone", () => {
  test.use({ hasTouch: true });

  test("fills the viewport between the composer's gutters", async ({ page }) => {
    await openStory(page, "m1-chat--conversation", 390, 844);

    const measured = await page.evaluate(() => {
      const band = (selector: string) => {
        const element = document.querySelector<HTMLElement>(selector);
        if (element === null) return null;
        const rect = element.getBoundingClientRect();
        const style = getComputedStyle(element);
        return {
          left: Math.round(rect.left),
          right: Math.round(rect.right),
          width: Math.round(rect.width),
          padLeft: Math.round(Number.parseFloat(style.paddingLeft)),
          padRight: Math.round(Number.parseFloat(style.paddingRight))
        };
      };
      return {
        viewport: window.innerWidth,
        header: band('[data-testid="m1-chat-column"] > header > div'),
        log: band('[data-testid="m1-message-log"] > div'),
        reading: band('[data-testid="m1-message-log"] div[class*="max-w-[644px]"]')
      };
    });

    const bands = [
      ["header", measured.header],
      ["log", measured.log]
    ] as const;

    for (const [name, band] of bands) {
      expect(band, `no ${name} band`).not.toBeNull();
      expect(band?.left, name).toBe(0);
      expect(band?.right, name).toBe(measured.viewport);
      expect(band?.padLeft, name).toBe(16);
      expect(band?.padRight, name).toBe(16);
    }

    // The reading column takes everything the gutters leave at this width.
    expect(measured.reading?.width).toBe(measured.viewport - 32);
    expect(measured.reading?.left).toBe(16);
  });
});

test("a day boundary is 32px above and below, whichever speaker opens the day", async ({
  page
}) => {
  await openStory(page, "m1-chat--two-days", 1280, 800);

  const measured = await page.evaluate(() => {
    const dividers = [...document.querySelectorAll<HTMLElement>('[data-testid="m1-day-divider"]')];
    return dividers.map((divider) => {
      const previous = divider.previousElementSibling as HTMLElement | null;
      const body = divider.nextElementSibling as HTMLElement | null;
      const label = divider.children[1] as HTMLElement | undefined;
      const firstTurn = (body?.firstElementChild ?? null) as HTMLElement | null;
      const labelBox = label?.getBoundingClientRect() ?? null;

      return {
        height: Math.round(divider.getBoundingClientRect().height),
        above:
          labelBox === null
            ? null
            : Math.round(labelBox.top - (previous?.getBoundingClientRect().bottom ?? 0)),
        below:
          labelBox === null || body === null
            ? null
            : Math.round(body.getBoundingClientRect().top - labelBox.bottom),
        firstTurnMargin: firstTurn === null ? null : getComputedStyle(firstTurn).marginTop
      };
    });
  });

  // Two days: one opened by a prompt, one opened by the answer that crossed
  // midnight.
  expect(measured.length).toBe(2);

  for (const divider of measured) {
    // 32px of padding above and below a 16px label row.
    expect(divider.height).toBe(80);
    // The first turn of a day carries no top margin of its own.
    expect(divider.firstTurnMargin).toBe("0px");
  }

  // The boundary between the two days is symmetric.
  expect(measured[1]?.above).toBe(32);
  expect(measured[1]?.below).toBe(32);
});

test("a reply regenerated on a later day stays in its prompt's day", async ({ page }) => {
  await openStory(page, "m1-chat--regenerated-later", 1280, 800);

  const labels = await page.evaluate(() =>
    [...document.querySelectorAll('[data-testid="m1-day-divider"]')].map((divider) =>
      (divider.textContent ?? "").trim()
    )
  );

  // One folio above the exchange. A second one between the prompt and its new
  // answer would say the prompt waited days for the reply it already has.
  expect(labels).toEqual(["27 Nov"]);
});

test("a short prompt keeps its controls beside the bubble, not across the column", async ({
  page
}) => {
  await openStory(page, "m1-chat--short-exchanges", 1280, 800);

  const measured = await page.evaluate(() => {
    const bubbles = [...document.querySelectorAll<HTMLElement>("div.rounded-m1-bubble")];
    if (bubbles.length === 0) return null;
    const narrowest = bubbles.reduce((shortest, bubble) =>
      bubble.getBoundingClientRect().width < shortest.getBoundingClientRect().width
        ? bubble
        : shortest
    );
    const wrapper = narrowest.parentElement as HTMLElement | null;
    // The row carries edit, copy and read aloud. Measure every control in it,
    // so the rightmost one defines the edge regardless of how many there are.
    const controls = [...(wrapper?.querySelectorAll<HTMLElement>("button") ?? [])];
    const copy = wrapper?.querySelector<HTMLElement>('[data-testid="m1-copy-message"]') ?? null;
    const pencil = wrapper?.querySelector<HTMLElement>('[data-testid="m1-edit-message"]') ?? null;
    const wrapperBox = wrapper?.getBoundingClientRect() ?? null;
    const bubbleBox = narrowest.getBoundingClientRect();
    const copyBox = copy?.getBoundingClientRect() ?? null;
    const pencilBox = pencil?.getBoundingClientRect() ?? null;
    const rowRight =
      controls.length === 0
        ? null
        : Math.max(...controls.map((control) => control.getBoundingClientRect().right));
    return {
      bubbleWidth: Math.round(bubbleBox.width),
      wrapperWidth: wrapperBox === null ? null : Math.round(wrapperBox.width),
      // The visible gap between the bubble's left edge and the row's rightmost
      // control.
      gap: rowRight === null ? null : Math.round(bubbleBox.left - rowRight),
      // 28px boxes at a 16px gap put the two 44px hit areas 44px apart: they
      // touch but do not overlap.
      controlGap:
        copyBox === null || pencilBox === null ? null : Math.round(copyBox.left - pencilBox.right),
      controlCentres:
        copyBox === null || pencilBox === null
          ? null
          : Math.round(copyBox.left + copyBox.width / 2 - (pencilBox.left + pencilBox.width / 2))
    };
  });

  expect(measured).not.toBeNull();
  // "Hello" is about 40px wide. The three controls (edit, copy, read aloud) sit
  // in the 8px strip to its left, measured from the bubble, not from the
  // 520px/82% column the turn fills. This measures the row's rightmost control
  // rather than a named one: a fourth control added at the end of the row moves
  // the copy control, not the row.
  expect(measured?.bubbleWidth).toBeLessThan(80);
  expect(measured?.wrapperWidth).toBeLessThan(120);
  expect(measured?.gap).toBeGreaterThanOrEqual(4);
  expect(measured?.gap).toBeLessThanOrEqual(16);
  expect(measured?.controlGap).toBeGreaterThanOrEqual(16);
  expect(measured?.controlCentres).toBeGreaterThanOrEqual(44);
});

/**
 * The reply footer in the regenerated fixture. Both groups paint 28px controls
 * with 44px hit areas, so the check is on the hit areas, not the pictures: two
 * targets that overlap is the bug this exists for.
 */
function replyFooter(page: Page) {
  return page.evaluate(() => {
    type Box = { left: number; right: number; top: number; bottom: number; size: number };
    const turns = [...document.querySelectorAll<HTMLElement>(".group\\/turn")];
    const turn = turns[turns.length - 1] ?? null;
    const nav = turn?.querySelector<HTMLElement>('[data-testid="m1-branch-nav"]') ?? null;
    const actions = turn?.querySelector<HTMLElement>('[data-testid="m1-message-actions"]') ?? null;
    const composer = document.querySelector<HTMLElement>('[data-testid="m1-composer"]');

    if (turn === null || nav === null || actions === null) return null;

    const hitArea = (button: HTMLButtonElement): Box => {
      const box = button.getBoundingClientRect();
      const after = getComputedStyle(button, "::after");
      const width = Number.parseFloat(after.width) || 0;
      const height = Number.parseFloat(after.height) || 0;
      return {
        left: box.left + box.width / 2 - width / 2,
        right: box.left + box.width / 2 + width / 2,
        top: box.top + box.height / 2 - height / 2,
        bottom: box.top + box.height / 2 + height / 2,
        size: Math.min(width, height)
      };
    };
    const crosses = (a: Box, b: Box): boolean =>
      a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;

    const navBox = nav.getBoundingClientRect();
    const actionsBox = actions.getBoundingClientRect();
    const navTargets = [...nav.querySelectorAll("button")].map(hitArea);
    const actionTargets = [...actions.querySelectorAll("button")].map(hitArea);

    return {
      sameRow: nav.parentElement === actions.parentElement,
      navCentre: Math.round(navBox.top + navBox.height / 2),
      actionsCentre: Math.round(actionsBox.top + actionsBox.height / 2),
      gap: Math.round(actionsBox.left - navBox.right),
      actionsPosition: getComputedStyle(actions).position,
      targetOverlaps: navTargets.reduce(
        (count, target) => count + actionTargets.filter((other) => crosses(target, other)).length,
        0
      ),
      // Adjacent action controls are 16px apart for the same reason. A tighter
      // gap would let one target steal a strip of its neighbour's.
      actionOverlaps: actionTargets.reduce(
        (count, target, index) =>
          count + actionTargets.slice(index + 1).filter((other) => crosses(target, other)).length,
        0
      ),
      minTarget: Math.min(...[...navTargets, ...actionTargets].map((target) => target.size)),
      actionsBottom: Math.round(actionsBox.bottom),
      composerTop: composer === null ? null : Math.round(composer.getBoundingClientRect().top)
    };
  });
}

/**
 * Every 44px target in one turn. A prompt's actions and its version nav are
 * two groups in the same turn, so checking only the action row would miss the
 * pair that overlapped below the phone breakpoint.
 */
function turnTargets(page: Page, index: number) {
  return page.evaluate((turnIndex: number) => {
    type Box = { left: number; right: number; top: number; bottom: number; size: number };
    const turn = [...document.querySelectorAll<HTMLElement>(".group\\/turn")][turnIndex];
    if (turn === undefined) return null;

    const hitArea = (button: HTMLButtonElement): Box => {
      const box = button.getBoundingClientRect();
      const after = getComputedStyle(button, "::after");
      const width = Number.parseFloat(after.width) || 0;
      const height = Number.parseFloat(after.height) || 0;
      return {
        left: box.left + box.width / 2 - width / 2,
        right: box.left + box.width / 2 + width / 2,
        top: box.top + box.height / 2 - height / 2,
        bottom: box.top + box.height / 2 + height / 2,
        size: Math.min(width, height)
      };
    };
    const crosses = (a: Box, b: Box): boolean =>
      a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;

    const buttons = [...turn.querySelectorAll("button")];
    const targets = buttons.map(hitArea);
    let overlaps = 0;
    for (let left = 0; left < targets.length; left += 1) {
      for (let right = left + 1; right < targets.length; right += 1) {
        if (crosses(targets[left]!, targets[right]!)) overlaps += 1;
      }
    }

    return {
      count: targets.length,
      overlaps,
      // A missing `::after` yields 0 here, so the size assertion cannot pass
      // vacuously when a control loses its 44px target.
      minTarget: targets.length === 0 ? 0 : Math.min(...targets.map((target) => target.size)),
      labels: buttons.map((button) => button.getAttribute("aria-label"))
    };
  }, index);
}

test("a prompt's actions and version row keep their targets apart", async ({ page }) => {
  await openStory(page, "m1-chat--branched", 1280, 800);

  const measured = await turnTargets(page, 0);
  expect(measured).not.toBeNull();
  // Edit, copy, read aloud, previous version, next version, branch.
  expect(measured?.count).toBe(6);
  expect(measured?.overlaps).toBe(0);
  expect(measured?.minTarget).toBeGreaterThanOrEqual(43.5);
});

test.describe("a prompt's controls on a touch screen", () => {
  test.use({ hasTouch: true });

  test("keep their targets apart below the bubble", async ({ page }) => {
    await openStory(page, "m1-chat--branched", 390, 844);

    const measured = await turnTargets(page, 0);
    expect(measured).not.toBeNull();
    // Edit, copy, read aloud, previous version, next version, branch.
    expect(measured?.count).toBe(6);
    // The actions are a row under the bubble here, so the branch row needs the
    // 16px group gap; a 4px stack gap made the 44px targets overlap by 8px.
    expect(measured?.overlaps).toBe(0);
    expect(measured?.minTarget).toBeGreaterThanOrEqual(43.5);
  });
});

test("a prompt's controls stay apart at 700px where the strip is in flow", async ({ page }) => {
  await openStory(page, "m1-chat--branched", 700, 844);

  const measured = await turnTargets(page, 0);
  expect(measured).not.toBeNull();
  // Edit, copy, read aloud, previous version, next version, branch.
  expect(measured?.count).toBe(6);
  // The strip moves in flow below 768px, so the group gap has to switch there
  // too; at the old 640px switch the two rows overlapped by 8px.
  expect(measured?.overlaps).toBe(0);
  expect(measured?.minTarget).toBeGreaterThanOrEqual(43.5);
});

test("a fork commit does not take focus from the composer", async ({ page }) => {
  await openStory(page, "m1-chat--streaming", 1280, 800);
  const composer = page.locator('[data-testid="m1-composer"] textarea');

  // A reply first, so there is a turn to ask again.
  await composer.fill("What does the seal mean?");
  await composer.press("Enter");
  await expect(page.getByTestId("m1-regenerate-reply")).toHaveCount(1, { timeout: 15_000 });

  await page.locator(".markdown-body").last().hover();
  await page.getByTestId("m1-regenerate-reply").last().click();

  // The reader queues a follow-up while the fork streams. The version row may
  // only take focus when it is free, so this focus stays put through the
  // commit and the queue drain.
  await composer.fill("A queued follow-up");
  await composer.press("Enter");
  await expect(page.getByTestId("m1-queue-item")).toHaveCount(1);
  await expect(page.getByTestId("m1-branch-nav")).toHaveCount(1, { timeout: 15_000 });

  // The queue must actually drain after the version lands, not sit stuck. The
  // queued text becomes a user turn, and focus stays in the composer.
  await expect(page.getByTestId("m1-queue-item")).toHaveCount(0, { timeout: 15_000 });
  await expect(page.getByText("A queued follow-up", { exact: true })).toBeVisible();
  await expect(composer).toBeFocused();
});

test("regenerating from the keyboard lands focus on the new version row", async ({ page }) => {
  await openStory(page, "m1-chat--branched", 1280, 800);
  await expect(page.getByTestId("m1-branch-nav")).toHaveCount(1);

  const regenerate = page.getByTestId("m1-regenerate-reply").last();
  await regenerate.focus();
  await page.keyboard.press("Enter");

  // The fork adds a second version row under the reply. The Regenerate button
  // unmounted with the turn it belonged to, so focus belongs on that row.
  await expect(page.getByTestId("m1-branch-nav")).toHaveCount(2);
  await expect(page.getByTestId("m1-branch-nav").last()).toBeFocused();
});

test("a reply with versions puts its nav and actions in one row", async ({ page }) => {
  await openStory(page, "m1-chat--regenerated", 1280, 800);
  await page.waitForSelector('[data-testid="m1-reply-footer"]');

  const measured = await replyFooter(page);
  expect(measured).not.toBeNull();
  // The nav and the actions share one in-flow footer, not two stacked rows.
  expect(measured?.sameRow).toBe(true);
  expect(measured?.actionsPosition).toBe("static");
  expect(Math.abs((measured?.navCentre ?? 0) - (measured?.actionsCentre ?? 0))).toBeLessThanOrEqual(
    1
  );
  // 28px boxes with 44px hit areas need 16px between them: they touch but do
  // not take any part of each other's target.
  expect(measured?.gap).toBeGreaterThanOrEqual(16);
  expect(measured?.targetOverlaps).toBe(0);
  expect(measured?.actionOverlaps).toBe(0);
  expect(measured?.minTarget).toBeGreaterThanOrEqual(43.5);
  // The footer lives under the reply and above the composer, not inside it.
  expect(measured?.composerTop).not.toBeNull();
  expect(measured?.actionsBottom ?? 0).toBeLessThanOrEqual(measured?.composerTop ?? 0);
});

test.describe("a reply with versions on a touch screen", () => {
  test.use({ hasTouch: true });

  test("still keeps one footer row", async ({ page }) => {
    await openStory(page, "m1-chat--regenerated", 390, 844);
    await page.waitForSelector('[data-testid="m1-reply-footer"]');

    const measured = await replyFooter(page);
    expect(measured).not.toBeNull();
    expect(measured?.sameRow).toBe(true);
    expect(measured?.actionsPosition).toBe("static");
    expect(
      Math.abs((measured?.navCentre ?? 0) - (measured?.actionsCentre ?? 0))
    ).toBeLessThanOrEqual(1);
    expect(measured?.targetOverlaps).toBe(0);
    expect(measured?.actionOverlaps).toBe(0);
    expect(measured?.minTarget).toBeGreaterThanOrEqual(43.5);
    expect(measured?.actionsBottom ?? 0).toBeLessThanOrEqual(measured?.composerTop ?? 0);
  });
});

/** The gap between the reply's 44px action targets and the anchored note. */
function failureNoteClearance(page: Page) {
  return page.evaluate(() => {
    const turns = [...document.querySelectorAll<HTMLElement>(".group\\/turn")];
    const turn = turns[turns.length - 1];
    const actions = turn?.querySelector<HTMLElement>('[data-testid="m1-message-actions"]');
    const notice = document.querySelector<HTMLElement>('[data-testid="m1-turn-error"]');
    if (turns.length === 0 || actions === null || notice === null) return null;

    const hitBottom = Math.max(
      ...[...actions.querySelectorAll("button")].map((button) => {
        const box = button.getBoundingClientRect();
        const after = getComputedStyle(button, "::after");
        const height = Number.parseFloat(after.height) || 0;
        return box.top + box.height / 2 + height / 2;
      })
    );

    return {
      noteTop: Math.round(notice.getBoundingClientRect().top),
      hitBottom: Math.round(hitBottom)
    };
  });
}

test("an anchored failure note clears the reply's action targets", async ({ page }) => {
  await openStory(page, "m1-chat--regenerate-failed", 1280, 800);

  const measured = await failureNoteClearance(page);
  expect(measured).not.toBeNull();
  // The actions are in flow and shown while the note is present, so the note
  // must start below their 44px targets rather than painting through them.
  expect((measured?.noteTop ?? 0) - (measured?.hitBottom ?? 0)).toBeGreaterThanOrEqual(8);
});

test.describe("an anchored failure note on a touch screen", () => {
  test.use({ hasTouch: true });

  test("clears the reply's action targets", async ({ page }) => {
    await openStory(page, "m1-chat--regenerate-failed", 390, 844);

    const measured = await failureNoteClearance(page);
    expect(measured).not.toBeNull();
    expect((measured?.noteTop ?? 0) - (measured?.hitBottom ?? 0)).toBeGreaterThanOrEqual(8);
  });
});

test("focus stays in the branch row after switching versions", async ({ page }) => {
  await openStory(page, "m1-chat--branched", 1280, 800);

  // The version row is a hover reveal on a fine pointer, so the pointer enters
  // the turn before it can press an arrow; a keyboard reader tabs to the row.
  await page.locator('[data-m1-turn="user"]').first().hover();
  // The default branch is the newest version. Switching to the first disables
  // the arrow that was pressed, which would otherwise drop focus to the body.
  await page.getByTestId("m1-branch-previous").click();
  await expect(page.getByTestId("m1-branch-count")).toHaveText("1 of 2");

  const focused = await page.evaluate(() => {
    const active = document.activeElement;
    const nav = document.querySelector('[data-testid="m1-branch-nav"]');
    return {
      testId: active instanceof HTMLElement ? active.getAttribute("data-testid") : null,
      inNav: nav !== null && active !== null && nav.contains(active)
    };
  });

  expect(focused.inNav).toBe(true);
  // The count's live region is still mounted, so the change can be announced.
  expect(focused.testId).toBe("m1-branch-nav");
});

/**
 * The devices screen is the other dense row surface, and its action group used
 * to sit beside a nowrap name: at 320 the runbook trigger landed past the right
 * edge while the page itself still measured 320 because the fixed shell clips
 * horizontal overflow. A document-scrollWidth check alone cannot see that, so
 * this measures every interactive control in the section.
 */
test("every device control stays inside a 320px viewport", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 568 });
  await page.goto(storyUrl("", "m1-auth--devices-and-sessions"), { waitUntil: "networkidle" });
  await prepareStoryPage(page, "light");
  await page.waitForSelector('[data-testid="sessions-active-device"]');

  const measured = await page.evaluate(() => {
    const doc = document.documentElement;
    const pageSection = document.querySelector<HTMLElement>('[data-testid="sessions-page"]');
    const devices = document.querySelector<HTMLElement>('[data-testid="sessions-devices"]');
    const rows = [
      ...document.querySelectorAll<HTMLElement>('[data-testid="sessions-active-device"]')
    ];
    const selector = [
      "button",
      "a[href]",
      "input",
      "select",
      "textarea",
      '[role="button"]',
      '[tabindex]:not([tabindex="-1"])'
    ].join(",");
    const controls = devices === null ? [] : [...devices.querySelectorAll<HTMLElement>(selector)];
    const visible = controls.filter((control) => control.getClientRects().length > 0);

    return {
      documentScrollWidth: doc.scrollWidth,
      documentClientWidth: doc.clientWidth,
      viewport: window.innerWidth,
      pageRight:
        pageSection === null ? null : Math.round(pageSection.getBoundingClientRect().right),
      rowCount: rows.length,
      controls: visible.map((control) => {
        const rect = control.getBoundingClientRect();
        return {
          tag: control.tagName.toLowerCase(),
          label: (control.getAttribute("aria-label") ?? control.textContent ?? "").trim(),
          left: Math.round(rect.left),
          right: Math.round(rect.right),
          width: Math.round(rect.width)
        };
      }),
      // The local row has no action group; measure only rows that offer Remove.
      actionRows: rows.flatMap((row) => {
        const actions = row.querySelector<HTMLElement>('[data-testid="sessions-device-actions"]');
        if (actions === null) return [];
        const name = (actions.previousElementSibling ?? null) as HTMLElement | null;
        return [
          {
            actionsTop: Math.round(actions.getBoundingClientRect().top),
            nameBottom: name === null ? null : Math.round(name.getBoundingClientRect().bottom)
          }
        ];
      })
    };
  });

  // The story must actually carry the rows and every device action, or the
  // check is empty. Refresh lives in the section header; the other two are in
  // the non-local row.
  expect(measured.rowCount).toBeGreaterThanOrEqual(2);
  expect(measured.controls.length).toBeGreaterThanOrEqual(3);
  expect(measured.controls.some((control) => control.label === "Refresh devices")).toBe(true);
  expect(
    measured.controls.some((control) => control.label.startsWith("I don't recognize device ending"))
  ).toBe(true);
  expect(
    measured.controls.some((control) => control.label.startsWith("Remove device ending"))
  ).toBe(true);

  expect(measured.documentScrollWidth).toBeLessThanOrEqual(measured.documentClientWidth);
  expect(measured.pageRight ?? Number.POSITIVE_INFINITY).toBeLessThanOrEqual(measured.viewport);

  // A fixed, overflow-clipped shell keeps document.scrollWidth at the viewport
  // even when a child paints outside it. Every control must be wholly inside.
  for (const control of measured.controls) {
    expect(control.width, `${control.label} has no box at 320px`).toBeGreaterThan(0);
    expect(control.left, `${control.label} starts off-screen at 320px`).toBeGreaterThanOrEqual(0);
    expect(control.right, `${control.label} overflows at 320px`).toBeLessThanOrEqual(
      measured.viewport
    );
  }

  // The actions take their own line under the name instead of squeezing it.
  expect(measured.actionRows.length).toBeGreaterThanOrEqual(1);
  for (const row of measured.actionRows) {
    expect(row.nameBottom).not.toBeNull();
    expect(row.actionsTop).toBeGreaterThanOrEqual((row.nameBottom ?? 0) - 1);
  }
});

/**
 * The 44px floor the audit asked for on Settings, auth and the transcript.
 *
 * A halo's size is not its box's size, and the box is not the target: this
 * measures the target the way a finger meets it — `elementFromPoint` from the
 * control's centre outward — so a fixed inset that yields 42px on a 22px row
 * fails here even though the class looks right. The visible box is asserted
 * alongside it, so a control cannot reach 44 by growing, except the two native
 * `<select>`s, which cannot carry a pseudo-element and are expected to be 44
 * tall on a touch pointer.
 */
async function openAny(page: Page, storyId: string, width: number, height: number) {
  await page.setViewportSize({ width, height });
  await page.goto(storyUrl("", storyId), { waitUntil: "networkidle" });
  await prepareStoryPage(page, "light");
  await page.waitForSelector("[data-m1-app]");
}

type Measured = { width: number; height: number; hit: number } | null;

function measureTarget(page: Page, selector: string): Promise<Measured> {
  return page.evaluate((query: string) => {
    const element = document.querySelector<HTMLElement>(query);
    if (element === null) return null;
    element.scrollIntoView({ block: "center" });

    const box = element.getBoundingClientRect();
    const x = Math.round(box.left + Math.min(box.width / 2, 24));
    const centre = box.top + box.height / 2;
    const owns = (y: number): boolean => {
      const hit = document.elementFromPoint(x, y);
      return hit !== null && (hit === element || element.contains(hit));
    };
    if (!owns(centre)) return null;

    let top = centre;
    let bottom = centre;
    while (top - 1 >= 0 && owns(top - 1)) top -= 1;
    while (bottom + 1 <= window.innerHeight && owns(bottom + 1)) bottom += 1;

    return {
      width: Math.round(box.width),
      height: Math.round(box.height),
      // Rows the control owns, inclusive of both ends.
      hit: Math.round(bottom - top) + 1
    };
  }, selector);
}

test.describe("phone controls reach a 44px target", () => {
  test.use({ hasTouch: true });

  test("the theme and text-size segments keep their 28px box", async ({ page }) => {
    await openAny(page, "m1-settings--default", 390, 844);

    // Appearance holds the theme, text-size and tool-detail groups. Waiting for
    // each group catches a row that stopped rendering.
    await expect(page.getByTestId("m1-settings-text-size-group")).toBeVisible();
    await expect(page.getByTestId("m1-settings-tool-detail-group")).toBeVisible();
    await expect(
      page.locator('[role="radiogroup"][aria-labelledby="m1-settings-theme"]')
    ).toBeVisible();

    const segments = await page.evaluate(
      () => [...document.querySelectorAll<HTMLElement>('[role="radiogroup"] button')].length
    );
    expect(segments).toBe(8);

    const boxes = await page.evaluate(() =>
      [...document.querySelectorAll<HTMLElement>('[role="radiogroup"] button')].map((button) => {
        const rect = button.getBoundingClientRect();
        const after = getComputedStyle(button, "::after");
        return {
          height: Math.round(rect.height),
          target: Math.round(Number.parseFloat(after.height) || 0)
        };
      })
    );

    for (const box of boxes) {
      // The segment is still 28px tall: the target is the halo, not the box.
      expect(box.height).toBe(28);
      expect(box.target).toBeGreaterThanOrEqual(44);
    }
  });

  test("the export picker is a 44px box on touch", async ({ page }) => {
    await openAny(page, "m1-settings--export", 390, 844);

    const select = await measureTarget(page, '[data-testid="m1-settings-export-conversation"]');
    expect(select).not.toBeNull();
    expect(select?.height).toBe(44);
    expect(select?.hit).toBeGreaterThanOrEqual(43.5);
  });

  test("the allowed-tools Advanced halo stays in its row when expanded", async ({ page }) => {
    for (const [width, height] of [
      [320, 760],
      [390, 844],
      [1280, 900]
    ] as const) {
      await openAny(page, "m1-settings--allowed-tools", width, height);
      await page.evaluate(() => {
        const items = [
          ...document.querySelectorAll<HTMLDetailsElement>(
            '[data-testid="m1-settings-allowed-tools"] details'
          )
        ];
        items.forEach((item, index) => {
          item.open = index === 1;
        });
        items[1]?.parentElement?.parentElement?.scrollIntoView({ block: "center" });
      });
      // Let the open state settle before reading the computed halo offset.
      await page.waitForTimeout(100);

      const { row0, row1 } = await page.evaluate(() => {
        const root = document.querySelector('[data-testid="m1-settings-allowed-tools"]');
        if (root === null) throw new Error("missing allowed tools");
        const rows = [...root.querySelectorAll<HTMLElement>("ul > li")].map((row) => {
          const summary = row.querySelector<HTMLElement>("summary");
          if (summary === null) throw new Error("missing Advanced summary");
          const box = summary.getBoundingClientRect();
          const after = getComputedStyle(summary, "::after");
          const haloHeight = Number.parseFloat(after.height);
          // The open row grows by the revealed label, so the summary's bottom
          // alone would place a bottom-anchored halo above the row.
          const haloTop = box.bottom - Number.parseFloat(after.bottom) - haloHeight;
          const rowBox = row.getBoundingClientRect();
          return {
            row: { top: rowBox.top, bottom: rowBox.bottom },
            box: { left: box.left, bottom: box.bottom, width: box.width },
            halo: { top: haloTop, bottom: haloTop + haloHeight, height: haloHeight }
          };
        });
        if (rows.length < 2) throw new Error("expected two allowed tools");
        return { row0: rows[0]!, row1: rows[1]! };
      });

      expect(row1.halo.height, `${width}px halo height`).toBeGreaterThanOrEqual(44);
      expect(row1.halo.top, `${width}px halo clears row 0`).toBeGreaterThanOrEqual(
        row0.row.bottom - 0.5
      );
      expect(row1.halo.bottom, `${width}px halo stays inside row 1`).toBeLessThanOrEqual(
        row1.row.bottom + 0.5
      );
      expect(row1.halo.top, `${width}px halo starts within row 1`).toBeGreaterThanOrEqual(
        row1.row.top - 0.5
      );

      const x = row0.box.left + row0.box.width / 2;
      const y = row0.row.bottom - 2;
      await page.touchscreen.tap(x, y);
      await expect
        .poll(() =>
          page.evaluate(() =>
            [
              ...document.querySelectorAll<HTMLDetailsElement>(
                '[data-testid="m1-settings-allowed-tools"] details'
              )
            ].map((details) => details.open)
          )
        )
        .toEqual([true, true]);
    }
  });

  test("both disclosure lines keep their one-line height", async ({ page }) => {
    await openAny(page, "m1-settings--devices", 390, 844);
    await page.waitForSelector('[data-testid="sessions-removed-devices"]');

    const summaries = await page.evaluate(() =>
      [...document.querySelectorAll<HTMLElement>("summary")].map((summary) => {
        const rect = summary.getBoundingClientRect();
        return { text: (summary.textContent ?? "").trim(), height: Math.round(rect.height) };
      })
    );

    const removal = summaries.find((summary) => summary.text.startsWith("What removal does"));
    const removed = summaries.find((summary) => summary.text.startsWith("Removed devices"));
    expect(removal?.height).toBe(20);
    expect(removed?.height).toBe(24);

    expect((await measureTarget(page, "details summary"))?.hit).toBeGreaterThanOrEqual(43.5);
    const row = await measureTarget(page, '[data-testid="sessions-removed-devices"] summary');
    expect(row?.height).toBe(24);
    expect(row?.hit).toBeGreaterThanOrEqual(43.5);
  });

  test("the devices page's 22px disclosure row is a 44px target too", async ({ page }) => {
    // The embedded page runs the same `DISCLOSURE_ROW` on a 22px row: a fixed
    // vertical inset gave it 42px, which is the reason this check exists.
    await openAny(page, "m1-auth--devices-and-sessions", 390, 844);
    await page.waitForSelector('[data-testid="sessions-removed-devices"]');
    await prepareStoryPage(page, "light");

    const row = await measureTarget(page, '[data-testid="sessions-removed-devices"] summary');
    expect(row).not.toBeNull();
    expect(row?.height).toBe(22);
    expect(row?.hit).toBeGreaterThanOrEqual(43.5);
  });

  test("the auth text actions are 44px targets", async ({ page }) => {
    // The sign-in gate is one question per screen; the reset link lives on the
    // password question, which the signed-out intake reaches.
    await openAny(page, "m1-auth--signed-out", 390, 844);

    const forgot = await measureTarget(page, 'button[aria-label="Trouble signing in?"]');
    expect(forgot).not.toBeNull();
    expect(forgot?.hit).toBeGreaterThanOrEqual(43.5);

    for (const href of ["terms", "privacy"]) {
      const link = await measureTarget(page, `a[href*="${href}"]`);
      expect(link, `${href} link is missing`).not.toBeNull();
      // The link is a 24px line; the halo is the target.
      expect(link?.height).toBe(24);
      expect(link?.hit).toBeGreaterThanOrEqual(43.5);
    }
  });

  test("a sent document's header is a 44px target", async ({ page }) => {
    await openAny(page, "m1-turn--user-document", 390, 844);

    const toggle = await measureTarget(page, '[data-testid="m1-user-document-toggle"]');
    expect(toggle).not.toBeNull();
    // One 20px line inside the bubble, with the halo doing the work.
    expect(toggle?.height).toBe(20);
    expect(toggle?.hit).toBeGreaterThanOrEqual(43.5);
  });
});

/**
 * The header at the title limit. `TITLE_MAX` in `session.ts` is 48 characters,
 * and on a phone the row has a 36px drawer trigger on one side and up to three
 * controls on the other. A title that long has to truncate inside its own cell:
 * if the side cells can collapse, the title runs under them. 320 is the
 * narrowest phone the layout claims, so it is measured with 390.
 */
type TitleRow = {
  left: number;
  right: number;
  centre: number;
  drawerRight: number;
  controls: ReadonlyArray<{ label: string; left: number; right: number }>;
  composerCentre: number;
  truncates: boolean;
  docScrollWidth: number;
  docClientWidth: number;
};

function titleRow(page: Page): Promise<TitleRow | null> {
  return page.evaluate(() => {
    const header = document.querySelector("header");
    if (header === null) return null;
    const title = header.querySelector<HTMLElement>("h1");
    const drawer = header.querySelector<HTMLElement>('button[aria-label="Open sidebar"]');
    const composer = document.querySelector<HTMLElement>('[data-testid="m1-composer"]');
    if (title === null || drawer === null || composer === null) return null;

    const controlBox = (control: HTMLElement) => control.getBoundingClientRect();

    const titleBox = title.getBoundingClientRect();
    const composerBox = composer.getBoundingClientRect();

    return {
      left: titleBox.left,
      right: titleBox.right,
      centre: titleBox.left + titleBox.width / 2,
      drawerRight: controlBox(drawer).right,
      controls: Array.from(header.querySelectorAll<HTMLElement>("button"))
        .filter((control) => control !== drawer)
        .map((control) => {
          const box = controlBox(control);
          return {
            label: control.getAttribute("aria-label") ?? "",
            left: box.left,
            right: box.right,
            width: box.width,
            height: box.height
          };
        })
        .filter((control) => control.width > 0 && control.height > 0),
      composerCentre: composerBox.left + composerBox.width / 2,
      // `truncate` keeps the text on one line and hides the tail.
      truncates: title.scrollWidth > title.clientWidth + 1,
      docScrollWidth: document.documentElement.scrollWidth,
      docClientWidth: document.documentElement.clientWidth
    };
  });
}

const PHONES = [
  [390, 844],
  [320, 568]
] as const;

test("a title at the limit truncates between the drawer and the controls", async ({ page }) => {
  for (const [width, height] of PHONES) {
    await openStory(page, "m1-chat--long-title", width, height);
    const measured = await titleRow(page);
    if (measured === null) throw new Error(`${width}px header was not measured`);

    const firstControl = Math.min(...measured.controls.map((control) => control.left));

    // The title's box sits between the two clusters, so neither is drawn over
    // it: the failure this pins is a collapsible side cell.
    expect(measured.left, `${width}px title clears the drawer`).toBeGreaterThanOrEqual(
      measured.drawerRight - 0.5
    );
    expect(measured.right, `${width}px title clears the controls`).toBeLessThanOrEqual(
      firstControl + 0.5
    );
    // It keeps a real width, truncates, and sits on the left of the header
    // rather than on the composer's axis.
    expect(measured.right - measured.left, `${width}px title width`).toBeGreaterThan(0);
    expect(measured.truncates, `${width}px title truncates`).toBe(true);
    expect(measured.left, `${width}px title is left-aligned`).toBeLessThan(measured.composerCentre);
    // Nothing is pushed sideways.
    expect(measured.docScrollWidth, `${width}px no overflow`).toBeLessThanOrEqual(
      measured.docClientWidth
    );
  }
});

/**
 * The widest right-hand cluster the header can draw: Files, Branches and New
 * chat at 36 + 28 + 36 with two 8px gaps, 116px. The drawer row's floor has to
 * match it, or the title sits half the difference off the composer's axis.
 */
test("a branched chat keeps the title left-aligned beside the thread actions", async ({
  page
}) => {
  for (const [width, height] of PHONES) {
    await openStory(page, "m1-chat--branched-files", width, height);
    const measured = await titleRow(page);
    if (measured === null) throw new Error(`${width}px header was not measured`);

    const named = (label: string) => measured.controls.find((control) => control.label === label);

    expect(measured.left, `${width}px title clears the drawer`).toBeGreaterThanOrEqual(
      measured.drawerRight - 0.5
    );
    // The visible header actions are the thread menu and New thread. Files and
    // Versions live inside the menu and must not appear as loose controls.
    for (const label of ["More actions", "New thread"]) {
      const control = named(label);
      expect(control, `${width}px ${label} control is missing`).not.toBeUndefined();
      expect(measured.right, `${width}px title clears ${label}`).toBeLessThanOrEqual(
        (control?.left ?? Number.NEGATIVE_INFINITY) + 0.5
      );
    }
    expect(named("Files from this thread"), `${width}px loose Files control`).toBeUndefined();
    expect(named("Versions"), `${width}px loose Versions control`).toBeUndefined();
    expect(measured.right - measured.left, `${width}px title width`).toBeGreaterThan(0);
    expect(measured.truncates, `${width}px title truncates`).toBe(true);
    expect(measured.left, `${width}px title is left-aligned`).toBeLessThan(measured.composerCentre);
    expect(measured.docScrollWidth, `${width}px no overflow`).toBeLessThanOrEqual(
      measured.docClientWidth
    );
  }
});

test("the project disclosure keeps its full touch target above the name", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(storyUrl("", "m1-sidebar--projects"), { waitUntil: "networkidle" });
  await prepareStoryPage(page, "light");
  await page.waitForSelector('[data-testid="m1-sidebar-project-toggle"]');

  const hits = await page.evaluate(() => {
    const toggle = document.querySelector<HTMLElement>(
      '[data-testid="m1-sidebar-project-toggle"]'
    );
    if (toggle === null) throw new Error("missing project disclosure");
    const rect = toggle.getBoundingClientRect();
    const cx = rect.left + rect.width / 2;
    const cy = rect.top + rect.height / 2;
    return [
      [-18, 0],
      [18, 0],
      [0, -18],
      [0, 18]
    ].map(([dx, dy]) => {
      const hit = document.elementFromPoint(cx + (dx ?? 0), cy + (dy ?? 0));
      return hit === toggle;
    });
  });

  expect(hits).toEqual([true, true, true, true]);
});

test("the desktop project disclosure does not cover the project name control", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto(storyUrl("", "m1-sidebar--projects"), { waitUntil: "networkidle" });
  await prepareStoryPage(page, "light");
  await page.waitForSelector('[data-testid="m1-sidebar-project-open"]');

  const hitsName = await page.evaluate(() => {
    const open = document.querySelector<HTMLElement>('[data-testid="m1-sidebar-project-open"]');
    if (open === null) throw new Error("missing project name control");
    const rect = open.getBoundingClientRect();
    const hit = document.elementFromPoint(rect.left + 12, rect.top + rect.height / 2);
    return hit === open || (open.contains(hit) && hit !== null);
  });

  expect(hitsName).toBe(true);
});

/**
 * The centre orb is positioned from measured anchors. When the spoken reply
 * card arrives it re-centres the column; the orb must re-measure with it, or
 * the orb lands on top of the state caption and pull-down hint.
 */
test("the phone orb clears the state caption and pull-down hint above a reply", async ({
  page
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(storyUrl("", "m1-voice-phone--speaking-reply"), { waitUntil: "networkidle" });
  await prepareStoryPage(page, "light");
  await page.waitForSelector('[data-testid="m1-voice-phone-reply"]');

  const gaps = await page.evaluate(() => {
    const rect = (selector: string) => {
      const element = document.querySelector(selector);
      if (element === null) throw new Error(`missing ${selector}`);
      return element.getBoundingClientRect();
    };
    const orb = rect('[data-testid="m1-voice-phone"] button[aria-label="Stop the reply"]');
    const caption = rect('[data-testid="m1-voice-phone-pill"]');
    const hint = rect('[data-testid="m1-voice-phone-hint"]');
    const reply = rect('[data-testid="m1-voice-phone-reply"]');
    const controls = rect('[data-testid="m1-voice-phone"] button[aria-label="Mute microphone"]');
    return {
      orbToCaption: caption.top - orb.bottom,
      captionToHint: hint.top - caption.bottom,
      hintToReply: reply.top - hint.bottom,
      replyToControls: controls.top - reply.bottom
    };
  });

  expect(gaps.orbToCaption).toBeGreaterThanOrEqual(0);
  expect(gaps.captionToHint).toBeGreaterThanOrEqual(0);
  expect(gaps.hintToReply).toBeGreaterThan(0);
  expect(gaps.replyToControls).toBeGreaterThan(0);
});
