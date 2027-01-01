import { expect, test, type Browser, type Page } from "@playwright/test";
import { prepareStoryPage, storyUrl } from "../ui-capture";
import { guardStorybookServer } from "./setup";

test.beforeAll(async () => {
  await guardStorybookServer();
});

/**
 * Geometry at the widths the reference set does not cover.
 *
 * The golden set captures 390 and 1280 only, so the tablet band (768–900) and
 * the narrow phone (320) have nowhere to fail. These checks measure the shell
 * there: the start screen shares the transcript's gutter, the model picker
 * keeps its floor (measured at its trigger, not its wrapper), the trust line
 * keeps its name and its 44px target, the toolbar may wrap
 * below 370px rather than letting a painted control cross a neighbour, and a
 * touch tablet can reach the row kebabs that a fine pointer reveals on hover.
 *
 *   bun run ui:test
 */

async function openStory(page: Page, storyId: string, width: number, height = 900) {
  await page.setViewportSize({ width, height });
  await page.goto(storyUrl("", storyId), { waitUntil: "networkidle" });
  await prepareStoryPage(page, "light");
  await page.waitForSelector('[data-testid="m1-composer"]');
}

async function openEmpty(page: Page, width: number, height = 900) {
  await openStory(page, "m1-chat--empty", width, height);
}

async function openConversation(page: Page, width: number, height = 900) {
  await openStory(page, "m1-chat--conversation", width, height);
}

/** The composer's distance from each edge of the viewport, in whole pixels. */
function composerEdges(page: Page) {
  return page.evaluate(() => {
    const composer = document.querySelector<HTMLElement>('[data-testid="m1-composer"]');
    if (composer === null) return null;
    const box = composer.getBoundingClientRect();
    return {
      left: Math.round(box.left),
      right: Math.round(window.innerWidth - box.right),
      width: Math.round(box.width)
    };
  });
}

/**
 * The toolbar as laid out: the row's overflow, the content box its children
 * must stay inside, each group's edges, and the controls that are not allowed
 * to shrink below their own floor.
 */
function toolbarMetrics(page: Page) {
  return page.evaluate(() => {
    const toolbar = document.querySelector<HTMLElement>('[data-testid="m1-composer-toolbar"]');
    if (toolbar === null) return null;

    const style = getComputedStyle(toolbar);
    const rect = toolbar.getBoundingClientRect();
    const children = Array.from(toolbar.children) as HTMLElement[];
    const box = (node: Element | null) => {
      if (node === null) return null;
      const measured = node.getBoundingClientRect();
      return {
        left: measured.left,
        right: measured.right,
        top: measured.top,
        bottom: measured.bottom,
        width: measured.width,
        height: measured.height
      };
    };
    return {
      // The start composer keeps its field and actions in the pill and only
      // its choices in the toolbar, so the old two-group row does not apply.
      start:
        toolbar.closest('[data-testid="m1-composer"]')?.getAttribute("data-variant") === "start",
      controls: children.map(box),
      overflow: toolbar.scrollWidth - toolbar.clientWidth,
      contentLeft: rect.left + (Number.parseFloat(style.paddingLeft) || 0),
      contentRight: rect.right - (Number.parseFloat(style.paddingRight) || 0),
      leftGroup: box(children[0] ?? null),
      rightGroup: box(children[children.length - 1] ?? null),
      picker: box(document.querySelector('[data-testid="m1-model-picker"]')),
      // The trigger is the control that paints; the wrapper is only its box.
      trigger: box(document.querySelector('[data-testid="m1-model-picker-trigger"]')),
      send: box(document.querySelector('[aria-label="Send message"]')),
      attach: box(document.querySelector('[aria-label="Attach document or photo"]')),
      // The trust line is a control, so measure the button itself: it carries
      // the 44px target directly and no longer paints one with a pseudo-element.
      trust: box(document.querySelector('[data-testid="m1-trust"]'))
    };
  });
}

type ToolbarMetrics = NonNullable<Awaited<ReturnType<typeof toolbarMetrics>>>;

/**
 * The row's layout contract, shared by the default and the 112.5% pass.
 *
 * No child crosses the content box, and the two groups are either side by side
 * without overlapping or stacked, with the action pair below the choices. The
 * wrap band is below 370px; `noWrapFrom` is 360 for the default row (a 360px
 * row fits at 16px root) and 370 at 112.5% (the same floors need about 10px
 * more), so the boundary is asserted at the scale it belongs to. The picker is
 * measured by its trigger: #127's zero-width wrapper passed a wrapper-only
 * check while the 44px trigger painted 16px into its neighbour, so the wrapper
 * is not evidence of anything.
 */
function expectRowLayout(
  width: number,
  measured: ToolbarMetrics,
  { suffix = "", noWrapFrom = 360 }: { suffix?: string; noWrapFrom?: number } = {}
): void {
  const { leftGroup, rightGroup, trigger } = measured;

  // The start sheet is a pill plus a choices row, not a two-group toolbar.
  // Its controls share one row until the row wraps, so the invariant is
  // containment and non-overlap rather than trigger-before-actions.
  if (measured.start) {
    expect(measured.overflow, `${width}px toolbar overflow${suffix}`).toBeLessThanOrEqual(1);
    const controls = measured.controls.filter(
      (control): control is NonNullable<typeof control> => control !== null
    );
    for (const control of controls) {
      expect(control.left, `${width}px control left${suffix}`).toBeGreaterThanOrEqual(
        measured.contentLeft - 1
      );
      expect(control.right, `${width}px control right${suffix}`).toBeLessThanOrEqual(
        measured.contentRight + 1
      );
    }
    for (let i = 0; i < controls.length; i += 1) {
      for (let j = i + 1; j < controls.length; j += 1) {
        const a = controls[i]!;
        const b = controls[j]!;
        const sameRow = a.top < b.bottom - 1 && b.top < a.bottom - 1;
        if (!sameRow) continue;
        expect(
          a.right <= b.left + 1 || b.right <= a.left + 1,
          `${width}px controls overlap${suffix}`
        ).toBe(true);
      }
    }

    // Send and Attach moved into the pill. Their 44px hit areas must still
    // clear each other, or a tap can land on the wrong one.
    const send = measured.send;
    const attach = measured.attach;
    if (send !== null && attach !== null) {
      const first = attach.left <= send.left ? attach : send;
      const second = first === attach ? send : attach;
      expect(first.right, `${width}px pill actions overlap${suffix}`).toBeLessThanOrEqual(
        second.left + 1
      );
    }
    return;
  }

  if (leftGroup === null || rightGroup === null || trigger === null) {
    throw new Error(`${width}px toolbar is missing a measured control${suffix}`);
  }

  expect(measured.overflow, `${width}px toolbar overflow${suffix}`).toBeLessThanOrEqual(1);
  expect(leftGroup.left, `${width}px left group${suffix}`).toBeGreaterThanOrEqual(
    measured.contentLeft - 1
  );
  expect(leftGroup.right, `${width}px left group right${suffix}`).toBeLessThanOrEqual(
    measured.contentRight + 1
  );
  expect(rightGroup.left, `${width}px right group left${suffix}`).toBeGreaterThanOrEqual(
    measured.contentLeft - 1
  );
  expect(rightGroup.right, `${width}px right group right${suffix}`).toBeLessThanOrEqual(
    measured.contentRight + 1
  );

  // The wrap band is below 370px. At 16px root a 360px row fits, so 360 is the
  // boundary there; at 112.5% the same floors need about 10px more, so the
  // content-fits boundary moves to 370. Below it the row may wrap (320 always
  // can); from it up the page must not gain a second line.
  const wrapped = rightGroup.top >= leftGroup.bottom - 1;
  if (width >= noWrapFrom) {
    expect(wrapped, `${width}px toolbar wrapped${suffix}`).toBe(false);
  }
  if (!wrapped) {
    expect(leftGroup.right, `${width}px groups overlap${suffix}`).toBeLessThanOrEqual(
      rightGroup.left + 1
    );
    // The group box is not the evidence: a trigger that overflows its group
    // still paints. The painted trigger must clear the actions.
    expect(trigger.right, `${width}px trigger/actions overlap${suffix}`).toBeLessThanOrEqual(
      rightGroup.left + 1
    );
  }

  // The wrapper is never narrower than the trigger it holds.
  expect(measured.picker?.width ?? 0, `${width}px picker box${suffix}`).toBeGreaterThanOrEqual(
    trigger.width - 1
  );
  // From `md` the picker keeps a 5.5rem floor.
  if (width >= 768) {
    expect(trigger.width, `${width}px picker floor${suffix}`).toBeGreaterThanOrEqual(88);
  }
}

test("the start screen keeps the transcript's gutter at tablet widths", async ({ page }) => {
  for (const width of [800, 834]) {
    await openConversation(page, width);
    const thread = await composerEdges(page);
    await openEmpty(page, width);
    const empty = await composerEdges(page);

    if (thread === null || empty === null) throw new Error(`${width}px composer not found`);

    // The failure this pins: the sidebar is docked at 280px, and the start
    // screen's wrapper had no `md` padding, so the composer began flush against
    // the rail at 800, 834 and every width up to `m1-wide`.
    expect(empty.left, `${width}px left gutter`).toBeGreaterThanOrEqual(20);
    expect(empty.right, `${width}px right gutter`).toBeGreaterThanOrEqual(20);
    // The thread is the control: the first send must not move the composer.
    expect(empty.left, `${width}px matches thread left`).toBe(thread.left);
    expect(empty.width, `${width}px matches thread width`).toBe(thread.width);
  }
});

test("the start screen composer is centred at 1280 as well", async ({ page }) => {
  await openConversation(page, 1280, 800);
  const thread = await composerEdges(page);
  await openEmpty(page, 1280, 800);
  const empty = await composerEdges(page);

  if (thread === null || empty === null) throw new Error("1280px composer not found");

  // The start sheet and the thread share one composer column: 768px on the
  // transcript's axis, so the first send does not move the composer at all.
  expect(thread.width).toBe(768);
  expect(empty.width).toBe(768);
  expect(empty.left).toBe(thread.left);
  expect(empty.left).toBeGreaterThan(20);
});

test("the composer carries no trust seal at any width", async ({ page }) => {
  // Trust stays reachable under Account and settings > Security details. The
  // composer keeps only the prompt, the model, and the actions.
  for (const width of [320, 414, 768, 834, 1023, 1024]) {
    await openEmpty(page, width);
    await expect(page.getByTestId("m1-trust"), `${width}px seal`).toHaveCount(0);
    await expect(page.getByTestId("m1-trust-note"), `${width}px note`).toHaveCount(0);
  }
});

test("the composer toolbar keeps its invariant from phone to tablet", async ({ browser }) => {
  const baseURL = test.info().project.use.baseURL;

  // The phone rows are measured with a coarse pointer, which widens the icon
  // controls; 768/834 keep a fine pointer. With the seal gone the toolbar keeps
  // one line from 320 up, at both the 16px root and the 112.5% stress root.
  for (const width of [320, 340, 360, 370, 390, 768, 834]) {
    const touch = width < 768;
    const context = await browser.newContext({
      baseURL,
      viewport: { width, height: 900 },
      hasTouch: touch,
      deviceScaleFactor: 1,
      locale: "en-US",
      timezoneId: "UTC",
      reducedMotion: "reduce"
    });
    const phoneOrTablet = await context.newPage();

    try {
      await openEmpty(phoneOrTablet, width);
      const measured = await toolbarMetrics(phoneOrTablet);
      if (measured === null) throw new Error(`${width}px toolbar missing`);

      expectRowLayout(width, measured);

      // Non-shrinkable children keep their floor: 32px for Send, and the icon
      // button's 28px desktop box.
      expect(measured.send?.width ?? 0, `${width}px send`).toBeGreaterThanOrEqual(31);
      expect(measured.attach?.width ?? 0, `${width}px attach`).toBeGreaterThanOrEqual(27);
      expect(measured.trust, `${width}px seal`).toBeNull();

      // 112.5% root text: the row still must not overflow or overlap. 320, 340
      // and 360 may wrap here; from 370 up the row must stay on one line.
      if (width <= 390 || width === 768) {
        await phoneOrTablet.evaluate(() => {
          document.documentElement.style.fontSize = "18px";
        });
        await phoneOrTablet.waitForTimeout(150);

        const large = await toolbarMetrics(phoneOrTablet);
        if (large === null) throw new Error(`${width}px toolbar missing at 112.5%`);
        expectRowLayout(width, large, { suffix: " at 112.5%", noWrapFrom: 370 });
      }
    } finally {
      await context.close();
    }
  }
});

test("a short landscape phone uses the compact drawer, not the rail", async ({ browser }) => {
  const baseURL = test.info().project.use.baseURL;
  // The hook test proves the query; this proves the CSS half. The drawer host
  // used to carry `md:hidden`, so 844×390 would take the compact branch, mount
  // the drawer and then hide it — the hook and the stylesheet disagreeing is
  // exactly what a unit test cannot see.
  const context = await browser.newContext({
    baseURL,
    viewport: { width: 844, height: 390 },
    hasTouch: true,
    deviceScaleFactor: 1,
    locale: "en-US",
    timezoneId: "UTC",
    reducedMotion: "reduce"
  });
  const phone = await context.newPage();

  try {
    await openStory(phone, "m1-chat--conversation", 844, 390);

    // The rail does not render at this shape; the header trigger is the way in.
    expect(await phone.locator("#m1-sidebar").count(), "844x390 rail").toBe(0);
    const trigger = phone.getByRole("button", { name: "Open sidebar" });
    await expect(trigger).toBeVisible();

    await trigger.click();

    const drawer = phone.getByTestId("m1-sidebar");
    await expect(drawer).toBeVisible();

    const host = await phone.evaluate(() => {
      const host = document.querySelector<HTMLElement>(".m1-compact-drawer");
      const aside = document.querySelector<HTMLElement>("#m1-sidebar");
      if (host === null || aside === null) return null;
      const box = aside.getBoundingClientRect();
      return {
        display: getComputedStyle(host).display,
        width: Math.round(box.width),
        left: Math.round(box.left)
      };
    });

    expect(host, "the drawer host is the CSS half of the compact rule").not.toBeNull();
    expect(host!.display, "844x390 drawer host display").toBe("block");
    expect(host!.width, "844x390 drawer width").toBe(280);
    expect(host!.left, "844x390 drawer left").toBe(0);

    // Reachable, not just painted: the close control takes focus and closes.
    const close = phone.getByRole("button", { name: "Close sidebar" });
    await expect(close).toBeVisible();
    await close.focus();
    await expect(close).toBeFocused();
    await close.click();
    // Reduced motion removes the exit animation but not the exit itself: the
    // drawer unmounts on the next React commit, so the host is still present
    // for one frame after the click. Retry instead of reading the count once.
    await expect(phone.locator("#m1-sidebar"), "844x390 drawer closed").toHaveCount(0);
  } finally {
    await context.close();
  }
});

test("a short desktop window keeps the rail", async ({ browser }) => {
  const baseURL = test.info().project.use.baseURL;

  // The height leg is gated on a coarse pointer: losing 320px of height is a
  // phone's keyboard problem, not a desktop window's. 500px is the boundary,
  // and it only applies to touch.
  for (const { width, height, touch, drawer } of [
    { width: 1280, height: 480, touch: false, drawer: false },
    { width: 768, height: 430, touch: false, drawer: false },
    { width: 600, height: 430, touch: false, drawer: true },
    { width: 844, height: 500, touch: true, drawer: true },
    { width: 844, height: 501, touch: true, drawer: false }
  ]) {
    const context = await browser.newContext({
      baseURL,
      viewport: { width, height },
      hasTouch: touch,
      deviceScaleFactor: 1,
      locale: "en-US",
      timezoneId: "UTC",
      reducedMotion: "reduce"
    });
    const page = await context.newPage();

    try {
      await openStory(page, "m1-chat--conversation", width, height);
      const shape = await page.evaluate(() => {
        const sidebar = document.querySelector<HTMLElement>("#m1-sidebar");
        return {
          rail: sidebar === null ? 0 : Math.round(sidebar.getBoundingClientRect().width),
          trigger: document.querySelector('[aria-label="Open sidebar"]') !== null
        };
      });

      if (drawer) {
        expect(shape.rail, `${width}x${height} rail`).toBe(0);
        expect(shape.trigger, `${width}x${height} drawer trigger`).toBe(true);
      } else {
        expect(shape.rail, `${width}x${height} rail width`).toBe(280);
        expect(shape.trigger, `${width}x${height} trigger hidden`).toBe(false);
      }
    } finally {
      await context.close();
    }
  }
});

test("a short desktop window keeps the full start sheet", async ({ browser }) => {
  const baseURL = test.info().project.use.baseURL;
  const context = await browser.newContext({
    baseURL,
    viewport: { width: 1280, height: 480 },
    hasTouch: false,
    deviceScaleFactor: 1,
    locale: "en-US",
    timezoneId: "UTC",
    reducedMotion: "reduce"
  });
  const page = await context.newPage();

  try {
    await openStory(page, "m1-chat--empty", 1280, 480);
    const measured = await page.evaluate(() => {
      const header = document.querySelector("header");
      const sheet = document.querySelector<HTMLElement>('[data-testid="m1-start-sheet"]');
      const consoleBox = document.querySelector<HTMLElement>('[data-testid="m1-start-console"]');
      const starters = [...document.querySelectorAll<HTMLElement>('[data-testid="m1-starter"]')];
      if (header === null || sheet === null || consoleBox === null) return null;
      return {
        header: Math.round(header.getBoundingClientRect().height),
        sheetBottom: Math.round(sheet.getBoundingClientRect().bottom),
        consoleBottom: Math.round(consoleBox.getBoundingClientRect().bottom),
        starters: starters.length
      };
    });

    expect(measured, "the start sheet renders").not.toBeNull();
    // A mouse window keeps the desktop chrome: a 56px header, no starter
    // chips, and the whole start console still clears a 480px edge.
    expect(measured!.header).toBe(56);
    expect(measured!.starters).toBe(0);
    expect(measured!.sheetBottom).toBeLessThanOrEqual(480);
    expect(measured!.consoleBottom).toBeLessThanOrEqual(480);
  } finally {
    await context.close();
  }
});

test("a coarse 768 keeps the tablet row on one line", async ({ browser }) => {
  const baseURL = test.info().project.use.baseURL;
  // An iPad at 768 in portrait is a touch device, not a narrow desktop: the
  // trigger keeps its coarse target and the picker its floor, the rail still
  // docks, and the trust sentence still yields. This pass pins the tablet band
  // with a coarse pointer.
  const context = await browser.newContext({
    baseURL,
    viewport: { width: 768, height: 1024 },
    hasTouch: true,
    deviceScaleFactor: 1,
    locale: "en-US",
    timezoneId: "UTC",
    reducedMotion: "reduce"
  });
  const tablet = await context.newPage();

  try {
    await openEmpty(tablet, 768);
    const measured = await toolbarMetrics(tablet);
    if (measured === null) throw new Error("768px coarse toolbar missing");

    expectRowLayout(768, measured);
    expect(measured.trigger?.width ?? 0, "768px coarse picker floor").toBeGreaterThanOrEqual(88);
    expect(measured.trust, "768px seal").toBeNull();
    await expect(tablet.getByTestId("m1-trust")).toHaveCount(0);
  } finally {
    await context.close();
  }
});

test("the overflowing start screen keeps the composer centred", async ({ page }) => {
  // The short 320×320 phone overflows. A classic 10–17px scrollbar would make
  // the right gutter larger than the left and the composer would jump when the
  // sheet scrolled.
  for (const { story, width, height } of [{ story: "m1-chat--empty", width: 320, height: 320 }]) {
    await page.setViewportSize({ width, height });
    await page.goto(storyUrl("", story), { waitUntil: "networkidle" });
    await prepareStoryPage(page, "light");
    await page.waitForSelector('[data-testid="m1-composer"]');

    const measured = await page.evaluate(() => {
      const composer = document.querySelector<HTMLElement>('[data-testid="m1-composer"]');
      const sheet = document.querySelector<HTMLElement>('[data-testid="m1-start-sheet"]');
      // The sidebar is also an `.m1-scroll`; walk up to the sheet's own port.
      let port = sheet?.parentElement ?? null;
      while (port !== null && !/(auto|scroll)/.test(getComputedStyle(port).overflowY)) {
        port = port.parentElement;
      }
      if (composer === null || port === null) return null;

      // The start screen no longer carries a footer tray, so at 320×320 it can
      // fit without scrolling. Add content inside the stage wrapper to
      // exercise the overflow path.
      const stage = port.firstElementChild;
      if (stage instanceof HTMLElement) {
        const extra = document.createElement("div");
        extra.style.height = "80px";
        extra.style.flex = "none";
        stage.append(extra);
      }

      const box = composer.getBoundingClientRect();
      const rect = port.getBoundingClientRect();
      return {
        left: box.left - rect.left,
        right: rect.right - box.right,
        overflows: port.scrollHeight > port.clientHeight,
        scrollbarWidth: getComputedStyle(port).scrollbarWidth,
        scrollbarPseudo: getComputedStyle(port, "::-webkit-scrollbar").display
      };
    });

    if (measured === null) throw new Error(`${story} did not render a composer`);

    // The extra content has to overflow, or the check is vacuous.
    expect(measured.overflows, `${story} overflows`).toBe(true);
    // The start screen hides its own scrollbar so the overflow is invisible to
    // layout; the transcript keeps its thin, reserved one.
    expect(measured.scrollbarWidth, `${story} scrollbar-width`).toBe("none");
    expect(measured.scrollbarPseudo, `${story} webkit scrollbar`).toBe("none");
    expect(Math.round(measured.left), `${story} left`).toBe(Math.round(measured.right));
  }
});

test.describe("a touch tablet", () => {
  test.use({ hasTouch: true });

  test("gives both kebabs a 44px target at 834", async ({ page }) => {
    await page.setViewportSize({ width: 834, height: 1112 });
    await page.goto(storyUrl("", "m1-sidebar--projects"), { waitUntil: "networkidle" });
    await prepareStoryPage(page, "light");

    const rowKebab = page.locator("[data-conversation-id]").first();
    const projectKebab = page.locator("[data-project-actions]").first();
    await expect(rowKebab).toBeVisible();
    await expect(projectKebab).toBeVisible();

    const coarse = await page.evaluate(() => matchMedia("(hover: none)").matches);
    // Without a real coarse pointer the assertion below would be vacuous.
    expect(coarse).toBe(true);

    // The `md` rules hide the row kebab and shrink the project kebab; touch has
    // no hover, so at the same breakpoint both must stay struck and sized for a
    // finger.
    const measured = await page.evaluate(() => {
      const read = (node: Element | null) => {
        if (node === null) return null;
        const computed = getComputedStyle(node);
        const box = node.getBoundingClientRect();
        return {
          width: Math.round(box.width),
          height: Math.round(box.height),
          opacity: computed.opacity,
          pointerEvents: computed.pointerEvents
        };
      };
      return {
        row: read(document.querySelector("[data-conversation-id]")),
        project: read(document.querySelector("[data-project-actions]"))
      };
    });

    expect(measured.row).toMatchObject({ opacity: "1", pointerEvents: "auto" });
    expect(measured.project).toMatchObject({ opacity: "1", pointerEvents: "auto" });
    // `.m1` sizes both controls for touch: a 44px square, not the 28px the
    // desktop rail shows.
    expect(measured.row?.width).toBeGreaterThanOrEqual(44);
    expect(measured.row?.height).toBeGreaterThanOrEqual(44);
    expect(measured.project?.width).toBeGreaterThanOrEqual(44);
    expect(measured.project?.height).toBeGreaterThanOrEqual(44);

    await rowKebab.click({ trial: true });
    await projectKebab.click({ trial: true });
  });

  test("a busy row's disabled kebab does not eat the tap at 834", async ({ page }) => {
    await page.setViewportSize({ width: 834, height: 1112 });
    await page.goto(storyUrl("", "m1-chat--streaming"), { waitUntil: "networkidle" });
    await prepareStoryPage(page, "light");

    // Sending starts the slow fixture stream. The sidebar row and its kebab go
    // disabled while it runs, which is the real busy state the rule protects.
    await page.getByLabel("Message Cottage").fill("stream a reply");
    await page.getByLabel("Message Cottage").press("Enter");

    const kebab = page.locator("[data-conversation-id]").first();
    await expect(kebab).toBeDisabled();
    await expect(kebab).toHaveCSS("pointer-events", "none");

    const measured = await page.evaluate(() => {
      const node = document.querySelector<HTMLButtonElement>("[data-conversation-id]");
      if (node === null) return null;

      (window as unknown as { __taps: { id: string | null; tag: string }[] }).__taps = [];
      document.addEventListener(
        "click",
        (event) => {
          const target = event.target as HTMLElement | null;
          (window as unknown as { __taps: { id: string | null; tag: string }[] }).__taps.push({
            id: target?.getAttribute("data-testid") ?? null,
            tag: target?.tagName ?? "?"
          });
        },
        true
      );

      const box = node.getBoundingClientRect();
      const point = { x: box.left + box.width / 2, y: box.top + box.height / 2 };
      const hit = document.elementFromPoint(point.x, point.y);
      return {
        point,
        width: Math.round(box.width),
        height: Math.round(box.height),
        hitIsKebab: hit !== null && hit.closest("[data-conversation-id]") !== null
      };
    });

    if (measured === null) throw new Error("busy row did not render");
    // The disabled control keeps its 44px footprint and stays out of hit
    // testing; it is not what a finger lands on.
    expect(measured.width).toBeGreaterThanOrEqual(44);
    expect(measured.height).toBeGreaterThanOrEqual(44);
    expect(measured.hitIsKebab).toBe(false);

    await page.touchscreen.tap(measured.point.x, measured.point.y);
    const taps = await page.evaluate(
      () => (window as unknown as { __taps: { id: string | null; tag: string }[] }).__taps
    );
    // A tap at the row edge reaches the row's own stack, never the kebab, so
    // no menu can open from a dead control. The busy row itself is disabled by
    // the app, so selecting is not this test's claim.
    expect(taps.length).toBeGreaterThan(0);
    await expect(kebab).toHaveAttribute("aria-expanded", "false");
    await expect(page.locator('[role="menu"]')).toHaveCount(0);
  });
});

test.describe("a phone in either orientation", () => {
  async function openPhone(browser: Browser, story: string, width: number, height: number) {
    const baseURL = test.info().project.use.baseURL;
    const context = await browser.newContext({
      baseURL,
      viewport: { width, height },
      hasTouch: true,
      deviceScaleFactor: 1,
      locale: "en-US",
      timezoneId: "UTC",
      reducedMotion: "reduce"
    });
    const page = await context.newPage();
    await openStory(page, story, width, height);
    return { context, page };
  }

  test("centres the start content with the sheet on a phone", async ({ browser }) => {
    // The start sheet is part of the greeting, not a docked control: the whole
    // stack is centred in the pane below the header.
    for (const [width, height] of [
      [375, 667],
      [390, 844]
    ] as const) {
      const { context, page } = await openPhone(browser, "m1-chat--empty", width, height);
      try {
        const measured = await page.evaluate(() => {
          const sheet = document.querySelector<HTMLElement>('[data-testid="m1-start-sheet"]');
          const header = document.querySelector<HTMLElement>("header");
          const consoleBox = document.querySelector<HTMLElement>(
            '[data-testid="m1-start-console"]'
          );
          if (sheet === null || header === null || consoleBox === null) return null;
          const sheetBox = sheet.getBoundingClientRect();
          const headerBox = header.getBoundingClientRect();
          const startConsoleBox = consoleBox.getBoundingClientRect();
          return {
            groupCenter: (sheetBox.top + startConsoleBox.bottom) / 2,
            paneCenter: (headerBox.bottom + window.innerHeight) / 2,
            composerInset: window.innerHeight - startConsoleBox.bottom
          };
        });

        expect(measured, "the start screen renders").not.toBeNull();
        // The header takes the top 56px, so the pane centre is below the
        // viewport centre. The stack's own 24/32px insets leave a small offset.
        expect(Math.abs(measured!.groupCenter - measured!.paneCenter)).toBeLessThanOrEqual(12);
        expect(measured!.composerInset).toBeGreaterThanOrEqual(24);
      } finally {
        await context.close();
      }
    }
  });

  test("gives the message field a thumb-sized target", async ({ browser }) => {
    const { context, page } = await openPhone(browser, "m1-chat--conversation", 390, 844);
    try {
      const height = await page
        .getByRole("textbox", { name: "Message Cottage" })
        .evaluate((field) => Math.round(field.getBoundingClientRect().height));
      expect(height).toBeGreaterThanOrEqual(44);
    } finally {
      await context.close();
    }
  });

  test("fits a short iPhone on its side", async ({ browser }) => {
    const { context, page } = await openPhone(browser, "m1-chat--empty", 667, 375);
    try {
      const measured = await page.evaluate(() => {
        const sheet = document.querySelector<HTMLElement>('[data-testid="m1-start-sheet"]');
        if (sheet === null) return null;
        return {
          sheetBottom: Math.round(sheet.getBoundingClientRect().bottom),
          viewport: window.innerHeight
        };
      });

      expect(measured, "the start sheet renders").not.toBeNull();
      // A 375px height is the smallest phone landscape the layout serves.
      // Starters may take two rows here; the sheet still has to clear the edge.
      expect(measured!.sheetBottom).toBeLessThanOrEqual(measured!.viewport);
    } finally {
      await context.close();
    }
  });

  test("fits the start sheet and keeps the mark on a landscape phone", async ({ browser }) => {
    const { context, page } = await openPhone(browser, "m1-chat--empty", 844, 390);
    try {
      const measured = await page.evaluate(() => {
        const sheet = document.querySelector<HTMLElement>('[data-testid="m1-start-sheet"]');
        const consoleBox = document.querySelector<HTMLElement>('[data-testid="m1-start-console"]');
        const starters = [...document.querySelectorAll<HTMLElement>('[data-testid="m1-starter"]')];
        if (sheet === null || consoleBox === null) return null;
        return {
          sheetBottom: Math.round(sheet.getBoundingClientRect().bottom),
          consoleBottom: Math.round(consoleBox.getBoundingClientRect().bottom),
          viewport: window.innerHeight,
          starters: starters.length
        };
      });

      expect(measured, "the start sheet renders").not.toBeNull();
      expect(measured!.sheetBottom).toBeLessThanOrEqual(measured!.viewport);
      expect(measured!.consoleBottom).toBeLessThanOrEqual(measured!.viewport);
      // Starter chips are gone; the console is the only control block.
      expect(measured!.starters).toBe(0);
      // The rail, and its wordmark, are in the drawer at this shape.
      await expect(page.getByRole("img", { name: "Cottage" })).toBeVisible();
    } finally {
      await context.close();
    }
  });
});

test.describe("a fine pointer", () => {
  test("still reveals the kebabs on hover, not before", async ({ page }) => {
    await page.setViewportSize({ width: 834, height: 1112 });
    await page.goto(storyUrl("", "m1-sidebar--projects"), { waitUntil: "networkidle" });
    await prepareStoryPage(page, "light");

    const fine = await page.evaluate(() => matchMedia("(hover: hover)").matches);
    expect(fine).toBe(true);

    const rowKebab = page.locator("[data-conversation-id]").first();
    await expect(rowKebab).toHaveCSS("opacity", "0");
    await expect(rowKebab).toHaveCSS("pointer-events", "none");

    // Hovering the row brings it back, exactly as before.
    await page.locator("[data-conversation-id]").first().locator("xpath=..").hover();
    await expect(rowKebab).toHaveCSS("opacity", "1");
  });
});
