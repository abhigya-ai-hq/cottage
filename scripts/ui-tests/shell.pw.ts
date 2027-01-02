import { expect, test, type Page } from "@playwright/test";
import { prepareStoryPage, storyUrl } from "../ui-capture";
import { guardStorybookServer } from "./setup";

test.beforeAll(async () => {
  await guardStorybookServer();
});

/**
 * The shell, measured.
 *
 * The claims the pixel references cannot state: that the font swap does not
 * move the transcript (J8), that the rail joins at `md` and leaves the prose a
 * readable measure at every width (J11), and that collapsing the rail keeps a
 * 44px way back (J18). The reference set captures 390 and 1280 only, so the
 * band where the rail appears has nowhere else to fail.
 *
 * J19 adds the interactions the still frames cannot show: the rail resizes,
 * remembers the choice, does not erase it at a viewport-clamped bound, and
 * resets by keyboard, double-click, and touch. J20 pins the prose measure at
 * the rail's maximum, and J21 pins the default to the text-size step.
 *
 *   bun run ui:test
 */

async function openChat(page: Page, width: number, height = 800): Promise<void> {
  await page.setViewportSize({ width, height });
  await page.goto(storyUrl("", "m1-chat--conversation"), { waitUntil: "networkidle" });
  await prepareStoryPage(page, "light");
}

/** The prose sample. Fixture prose, not a lorem ipsum: the wrap is the point. */
const SAMPLE = [
  "The router attestation is fresh and the prompt is only sent after verification.",
  "Keep it to three short paragraphs and leave the decision to Friday's review.",
  "Draft a short summary of the renewal terms for the pilot. The transcript is the record of what the model actually saw, including the parts that were redacted before they left the device.",
  "A quiet place to think, and a column of paper that does not move when the type arrives.",
  "Which teams join the second pilot, and what has to be true before it starts? The answer should list the conditions, not the dates.",
  "Every message is encrypted on this device before it is queued, so the order of the transcript is the order the reader saw."
].join(" ");

type FontProbe = { ascent: number; descent: number; width: number; lines: number };

/**
 * Measure one family the way the shell uses it: 15px, the transcript's 26px
 * line box, and the column width the transcript actually has.
 */
async function probeFamily(page: Page, family: string, column: number): Promise<FontProbe> {
  return await page.evaluate(
    ({ family, column, sample }) => {
      const canvas = document.createElement("canvas");
      const context = canvas.getContext("2d")!;
      context.font = `100px ${family}`;
      const box = context.measureText("Hg");

      const host = document.createElement("div");
      host.setAttribute("style", "position:fixed;left:-9999px;top:0");
      document.body.append(host);

      const block = document.createElement("p");
      block.style.cssText = `margin:0;width:${column}px;font-family:${family};font-size:15px;line-height:26px`;
      block.textContent = sample;
      host.append(block);

      const measured = block.getBoundingClientRect();
      host.remove();

      return {
        ascent: box.fontBoundingBoxAscent,
        descent: box.fontBoundingBoxDescent,
        width: Math.round(context.measureText(sample).width * 100) / 100,
        lines: Math.round(measured.height / 26)
      };
    },
    { family, column, sample: SAMPLE }
  );
}

/* -------------------------------------------------------------------------- */
/* J8 — the swap does not move the transcript                                 */
/* -------------------------------------------------------------------------- */

test("the fallback carries Archivo's metrics, so the swap does not reflow", async ({ page }) => {
  await openChat(page, 768);

  // The narrowest prose column the shell produces: a 768px viewport with the
  // 280px rail. A reflow here is the one the reader is most likely to see.
  const column = await page.evaluate(() => {
    const prose = document.querySelector<HTMLElement>(".markdown-body");
    return Math.round(prose?.getBoundingClientRect().width ?? 0);
  });
  expect(column).toBe(429);

  // Canvas and inline measurement use whatever is loaded when they run. The
  // stand-in is a `local()` face that nothing on the page asks for by name, so
  // whether a swap has drawn it yet is incidental: `check` can report true
  // while the probe still measures the system sans through the fallback list.
  // Load it explicitly, or this test passes only when the page happened to need
  // the face first.
  const loaded = await page.evaluate(async () => {
    const faces = await document.fonts.load('100px "Archivo Fallback"');
    return faces.length > 0;
  });
  expect(
    loaded,
    'the fallback face is sourced from local("Arial"); without it there is nothing to measure'
  ).toBe(true);

  const archivo = await probeFamily(page, "Archivo, sans-serif", column);
  const fallback = await probeFamily(page, '"Archivo Fallback", sans-serif', column);
  const arial = await probeFamily(page, "Arial, sans-serif", column);

  // The adjusted face reports exactly what the web font reports.
  expect(fallback.ascent).toBe(archivo.ascent);
  expect(fallback.descent).toBe(archivo.descent);

  // And it takes the same width, which is what decides where a line breaks.
  expect(Math.abs(fallback.width - archivo.width) / archivo.width).toBeLessThan(0.005);
  expect(fallback.lines).toBe(archivo.lines);

  // The check above is only worth something if the unadjusted face is wrong.
  // Arial reports its own box and its own advances, so without the overrides
  // the baseline moves and the sample outgrows the measure: Archivo's sample
  // spans 67.4 line-widths of the 429px column, Arial's 68.8, more than one
  // whole line's worth of extra text. The wrapped line count alone would hide
  // this — at this column both faces land on 11 lines — so the assertion is on
  // the width the measure has to hold, which is what decides the breaks.
  expect(Math.abs(arial.width - archivo.width) / archivo.width).toBeGreaterThan(0.02);
  expect(arial.ascent).not.toBe(archivo.ascent);
  expect(arial.width / column - archivo.width / column).toBeGreaterThan(1);
});

/* -------------------------------------------------------------------------- */
/* J11 — where the rail joins                                                 */
/* -------------------------------------------------------------------------- */

/** 15px Archivo at weight 400 advances 8.03px per character on average; see index.css. */
const AVERAGE_ADVANCE = 15 * (535.33 / 1000);

async function layoutAt(page: Page, width: number) {
  await openChat(page, width);
  return await page.evaluate(() => {
    const sidebar = document.querySelector<HTMLElement>("#m1-sidebar");
    const main = document.querySelector<HTMLElement>("#m1-chat-main");
    const prose = document.querySelector<HTMLElement>(".markdown-body");
    const composer = document.querySelector<HTMLElement>('[data-testid="m1-composer"]');

    const box = (element: HTMLElement | null) =>
      element === null
        ? null
        : {
            left: Math.round(element.getBoundingClientRect().left),
            width: Math.round(element.getBoundingClientRect().width)
          };

    return {
      rail: sidebar === null ? 0 : Math.round(sidebar.getBoundingClientRect().width),
      main: box(main),
      prose: box(prose),
      composer: box(composer)
    };
  });
}

test("the rail joins at md and the prose keeps its measure at every width", async ({ page }) => {
  // The rail joins at `md`. Below `lg` the author row stacks above the answer,
  // so the prose keeps the full column; from `lg` the 600px measure is the cap
  // and the 32px avatar returns to the left gutter. At 768 the default rail
  // leaves 429px of prose, 52.6 characters at the standard text size.
  const at767 = await layoutAt(page, 767);
  const at768 = await layoutAt(page, 768);
  const at834 = await layoutAt(page, 834);
  const at1023 = await layoutAt(page, 1023);
  const at1024 = await layoutAt(page, 1024);

  // Below md the rail is a drawer: the transcript owns the viewport.
  expect(at767.rail).toBe(0);
  expect(at767.main?.width).toBe(767);
  expect(at767.prose?.width).toBe(600);

  // At md the rail appears and the transcript gives up exactly its width.
  expect(at768.rail).toBe(280);
  expect(at768.main?.width).toBe(768 - 280);
  expect(at768.prose?.width).toBe(429);
  expect(at767.main!.width - at768.main!.width).toBe(279);

  // The prose reaches its 600px cap again at 1023.
  expect(at834.prose?.width).toBe(495);
  expect(at1023.prose?.width).toBe(600);
  expect(at1024.prose?.width).toBe(600);

  for (const measured of [at767, at768, at834, at1023, at1024]) {
    const characters = measured.prose!.width / AVERAGE_ADVANCE;
    expect(characters, `${measured.main?.width}px main`).toBeGreaterThanOrEqual(50);
    expect(characters, `${measured.main?.width}px main`).toBeLessThanOrEqual(75);
  }

  // The composer and the transcript sit in the same column, so the rail moves
  // both or neither. The start sheet is narrower than the thread sheet, but
  // both stay centred on the same axis.
  expect(at768.composer?.width).toBe(at768.main?.width! - 48);
  expect(at768.composer?.left).toBe(at768.prose?.left);
  expect(at1024.composer?.width).toBe(at1024.main?.width! - 48);
  const composerCenter = at1024.composer!.left + at1024.composer!.width / 2;
  const mainCenter = at1024.main!.left + at1024.main!.width / 2;
  expect(Math.abs(composerCenter - mainCenter)).toBeLessThanOrEqual(1);
});

/* -------------------------------------------------------------------------- */
/* J18 — full hide is the decision                                           */
/* -------------------------------------------------------------------------- */

test("a collapsed rail keeps a 44px way back", async ({ page }) => {
  // Collapsing leaves a slim rail rather than an empty gap: search and the
  // expand trigger stay on screen as 44px targets, the transcript takes the
  // remaining width, and the peeked history opens over it without reflowing.
  for (const width of [768, 1280]) {
    await page.setViewportSize({ width, height: 800 });
    await page.addInitScript(() => {
      window.localStorage.setItem("cottage.m1.sidebar-collapsed", "true");
    });
    await page.goto(storyUrl("", "m1-chat--conversation"), { waitUntil: "networkidle" });
    await prepareStoryPage(page, "light");

    const measured = await page.evaluate(() => {
      const shell = document.querySelector<HTMLElement>("#m1-sidebar");
      const rail = document.querySelector<HTMLElement>('[data-testid="m1-sidebar-rail"]');
      const main = document.querySelector<HTMLElement>("#m1-chat-main");
      const triggers = [...(rail?.querySelectorAll<HTMLElement>("button") ?? [])];
      const open = triggers.find((button) => button.getAttribute("aria-label") === "Open sidebar");
      const account = triggers.find(
        (button) => button.getAttribute("aria-label") === "Account and settings"
      );
      if (shell === null || rail === null || open === undefined || account === undefined) return null;
      const hit = getComputedStyle(open, "::after");
      const accountBox = account.getBoundingClientRect();
      return {
        labels: triggers.map((button) => button.getAttribute("aria-label")),
        rail: Math.round(shell.getBoundingClientRect().width),
        surface: Math.round(rail.getBoundingClientRect().width),
        surfaceLeft: Math.round(rail.getBoundingClientRect().left),
        accountCenter: Math.round(accountBox.left + accountBox.width / 2),
        main: Math.round(main?.getBoundingClientRect().width ?? 0),
        headerTrigger: [...document.querySelectorAll<HTMLElement>("header button")].some(
          (button) => button.getAttribute("aria-label") === "Open sidebar"
        ),
        hitWidth: Math.round(Number.parseFloat(hit.width)),
        hitHeight: Math.round(Number.parseFloat(hit.height))
      };
    });

    expect(measured, `${width}px`).not.toBeNull();
    expect(measured!.labels).toEqual([
      "Search threads and commands",
      "Open sidebar",
      "Account and settings"
    ]);
    // The rail is the 64px column; it is flush, so the icon column still
    // lands on x = 32 without a gutter or a card. The inner surface is 63px
    // because the 1px hairline sits inside the 64px box.
    expect(measured!.rail).toBe(64);
    expect(measured!.surface).toBe(63);
    expect(measured!.surfaceLeft).toBe(0);
    expect(measured!.accountCenter, `${width}px account trigger center`).toBe(32);
    expect(measured!.main).toBe(width - 64);
    // One control owns the way back, and it lives in the rail, not the header.
    expect(measured!.headerTrigger).toBe(false);
    expect(measured!.hitWidth).toBeGreaterThanOrEqual(44);
    expect(measured!.hitHeight).toBeGreaterThanOrEqual(44);

    // The panel is an overlay: opening it must not take width from the chat.
    // Hover is deliberately not an opener (#549); focus is the keyboard way in.
    await page.locator('[data-testid="m1-sidebar-rail"] button').first().focus();
    await page.waitForSelector('[data-testid="m1-sidebar-peek"]');
    const peeked = await page.evaluate(() => {
      const peek = document.querySelector<HTMLElement>('[data-testid="m1-sidebar-peek"]');
      const main = document.querySelector<HTMLElement>("#m1-chat-main");
      return {
        width: Math.round(peek?.getBoundingClientRect().width ?? 0),
        main: Math.round(main?.getBoundingClientRect().width ?? 0),
        label: peek?.getAttribute("aria-label")
      };
    });
    expect(peeked.label).toBe("Thread history");
    expect(peeked.width).toBe(280);
    expect(peeked.main).toBe(width - 64);
  }
});

/* -------------------------------------------------------------------------- */
/* J19 — the rail resizes, and remembers                                      */
/* -------------------------------------------------------------------------- */

async function railWidthExact(page: Page): Promise<number> {
  return await page.evaluate(
    () => document.querySelector<HTMLElement>("#m1-sidebar")?.getBoundingClientRect().width ?? 0
  );
}

async function railWidth(page: Page): Promise<number> {
  return Math.round(await railWidthExact(page));
}

/** The inline override, or "" when the rem token supplies the width. */
async function inlineRailWidth(page: Page): Promise<string> {
  return await page.evaluate(
    () =>
      document
        .querySelector<HTMLElement>("#m1-sidebar")
        ?.style.getPropertyValue("--m1-sidebar-w") ?? ""
  );
}

async function storedWidth(page: Page): Promise<string | null> {
  return await page.evaluate(() => window.localStorage.getItem("cottage.m1.sidebar-width"));
}

async function proseWidth(page: Page): Promise<number> {
  return await page.evaluate(() =>
    Math.round(
      document.querySelector<HTMLElement>(".markdown-body")?.getBoundingClientRect().width ?? 0
    )
  );
}

/** Grab the 12px strip (24px on touch) at the rail's edge and move it. */
async function dragRail(page: Page, by: number): Promise<void> {
  const handle = page.getByTestId("m1-sidebar-resizer");
  const box = await handle.boundingBox();
  if (box === null) throw new Error("the resize handle is not laid out");

  const x = box.x + box.width / 2;
  // Grab near the bottom of the full-height handle: the message actions' hit
  // slop reaches into the seam at the middle of the transcript.
  const y = box.y + box.height - 24;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + by, y, { steps: 8 });
  await page.mouse.up();
}

test("the rail resizes, keeps the prose floor, and remembers the choice", async ({ page }) => {
  await openChat(page, 1280);
  const handle = page.getByTestId("m1-sidebar-resizer");
  await expect(handle).toBeVisible();
  expect(await railWidth(page)).toBe(280);
  // The default is the rem token, not an inline 280px: an inline value would
  // stop the rail following the reader's text-size step.
  expect(await inlineRailWidth(page)).toBe("");
  // The target starts on the column's right hairline, and the drawn line
  // covers that edge exactly.
  const seam = await page.evaluate(() => {
    const handle = document.querySelector<HTMLElement>('[data-testid="m1-sidebar-resizer"]');
    const rail = document.querySelector<HTMLElement>("#m1-sidebar");
    const line = handle?.querySelector<HTMLElement>('span[aria-hidden="true"]');
    if (handle === null || rail === null || line == null) return null;
    return {
      handleWidth: Math.round(handle.getBoundingClientRect().width),
      handleLeft: Math.round(handle.getBoundingClientRect().left),
      railRight: Math.round(rail.getBoundingClientRect().right),
      lineLeft: Math.round(line.getBoundingClientRect().left),
      lineRight: Math.round(line.getBoundingClientRect().right)
    };
  });
  expect(seam).not.toBeNull();
  expect(seam!.handleWidth).toBe(28);
  expect(seam!.handleLeft).toBe(seam!.railRight - 1);
  expect(seam!.lineLeft).toBe(seam!.railRight - 1);
  expect(seam!.lineRight).toBe(seam!.railRight);

  await dragRail(page, 80);
  expect(await railWidth(page)).toBe(360);
  expect(await inlineRailWidth(page)).toBe("360px");
  expect(await storedWidth(page)).toBe("360");

  // The preference belongs to the rail, not the page: a reload restores it.
  await page.reload({ waitUntil: "networkidle" });
  await prepareStoryPage(page, "light");
  expect(await railWidth(page)).toBe(360);

  // The keyboard reaches the same value without a pointer.
  await page.getByTestId("m1-sidebar-resizer").focus();
  await page.keyboard.press("ArrowRight");
  expect(await railWidth(page)).toBe(368);
  await page.keyboard.press("End");
  expect(await railWidth(page)).toBe(420);
  expect(await storedWidth(page)).toBe("420");
  await page.keyboard.press("Home");
  expect(await railWidth(page)).toBe(240);

  // A keypress at the viewport-clamped maximum must not rewrite the wider
  // stored preference: 420 is wider than 768 allows, so the rail shows 292.
  await page.keyboard.press("End");
  expect(await storedWidth(page)).toBe("420");
  await page.setViewportSize({ width: 768, height: 800 });
  await expect.poll(() => railWidth(page)).toBe(292);
  await page.getByTestId("m1-sidebar-resizer").focus();
  await page.keyboard.press("ArrowRight");
  expect(await railWidth(page)).toBe(292);
  expect(await storedWidth(page)).toBe("420");
  // Growing the window restores the choice the clamp was hiding.
  await page.setViewportSize({ width: 1280, height: 800 });
  await expect.poll(() => railWidth(page)).toBe(420);

  // Reset clears the key; the rem default returns instead of a written 280.
  await page.setViewportSize({ width: 768, height: 800 });
  await expect.poll(() => railWidth(page)).toBe(292);
  await page.getByTestId("m1-sidebar-resizer").focus();
  await page.keyboard.press("Enter");
  expect(await railWidth(page)).toBe(280);
  expect(await storedWidth(page)).toBeNull();
  await page.setViewportSize({ width: 1280, height: 800 });
  await expect.poll(() => railWidth(page)).toBe(280);

  // Double-click is the pointer's reset. A drag first gives it something to
  // clear; the assertion is on the real browser event, not a unit handler.
  await dragRail(page, 80);
  expect(await railWidth(page)).toBe(360);
  await page.getByTestId("m1-sidebar-resizer").dblclick();
  await expect.poll(() => railWidth(page)).toBe(280);
  expect(await storedWidth(page)).toBeNull();

  // At `md` the rail yields to the transcript's measure: 768 - 476 = 292, and
  // no drag can take the prose under the 50-character floor.
  await page.setViewportSize({ width: 768, height: 800 });
  await expect.poll(() => railWidth(page)).toBe(280);
  await dragRail(page, 200);
  expect(await railWidth(page)).toBe(292);
  // The transcript re-centres one frame after the rail clamps, so poll rather
  // than reading the width mid-reflow. One pixel of slack: the measure is
  // `68ch`, and `ch` comes from the loaded font's zero advance, which Linux
  // rounds down where macOS rounds that same fraction up. The floor below is
  // the real claim; the pixel only shows which clamp produced it.
  await expect.poll(() => proseWidth(page)).toBeGreaterThanOrEqual(417 - 1);
  const prose = await proseWidth(page);
  expect(prose).toBeLessThanOrEqual(417 + 1);
  expect(prose / AVERAGE_ADVANCE).toBeGreaterThanOrEqual(51);
});

/* -------------------------------------------------------------------------- */
/* J20 — the prose measure at the rail's viewport maximum                     */
/* -------------------------------------------------------------------------- */

test("the prose keeps 50 characters at the rail's viewport maximum", async ({ page }) => {
  // The narrowest prose in the rail band is not the default rail: it is the
  // widest rail the viewport allows. 476px of main column leaves 417px of
  // prose, 51.1 characters — 8.9px above the 50-character floor.
  for (const width of [768, 834]) {
    await openChat(page, width);
    await page.getByTestId("m1-sidebar-resizer").focus();
    await page.keyboard.press("End");

    const expectedRail = width - 476;
    await expect.poll(() => railWidth(page), { message: `${width}px rail` }).toBe(expectedRail);
    expect(
      await page.evaluate(() =>
        Math.round(
          document.querySelector<HTMLElement>("#m1-chat-main")?.getBoundingClientRect().width ?? 0
        )
      )
    ).toBe(476);

    await expect.poll(() => proseWidth(page), { message: `${width}px prose` }).toBe(417);
    expect(428 / AVERAGE_ADVANCE, `${width}px characters`).toBeGreaterThanOrEqual(51);
    expect(428 / AVERAGE_ADVANCE, `${width}px characters`).toBeLessThanOrEqual(75);
  }

  // The larger step grows the type but not the reading column, so the measure
  // tightens to 44.8 characters. The 50-character target is a standard-text
  // claim; DESIGN.md records the reduction instead of pretending it holds.
  await page.addInitScript(() => {
    window.localStorage.setItem(
      "cottage.m1.preferences.v1",
      JSON.stringify({ schema: 1, textSize: "larger" })
    );
    window.localStorage.removeItem("cottage.m1.sidebar-width");
  });
  await openChat(page, 1280);
  expect(await railWidthExact(page)).toBe(315);
  expect(await inlineRailWidth(page)).toBe("");

  await page.setViewportSize({ width: 768, height: 800 });
  await expect.poll(() => railWidth(page)).toBe(292);
  // The transcript re-centres one frame after the rail clamps; poll for the
  // settled measure. A fresh load at this width gives the same 411px.
  await expect.poll(() => proseWidth(page)).toBe(411);
  expect(411 / (AVERAGE_ADVANCE * 1.125)).toBeGreaterThanOrEqual(44);
  expect(411 / (AVERAGE_ADVANCE * 1.125)).toBeLessThan(50);
});

/* -------------------------------------------------------------------------- */
/* J21 — the default rail follows the text-size preference                    */
/* -------------------------------------------------------------------------- */

test("the default rail follows the text size", async ({ page }) => {
  const steps = [
    { size: "standard", root: 16, rail: 280 },
    { size: "large", root: 17, rail: 297.5 },
    { size: "larger", root: 18, rail: 315 }
  ] as const;

  for (const step of steps) {
    await page.addInitScript(
      ({ size }) => {
        window.localStorage.setItem(
          "cottage.m1.preferences.v1",
          JSON.stringify({ schema: 1, textSize: size })
        );
        window.localStorage.removeItem("cottage.m1.sidebar-width");
      },
      { size: step.size }
    );

    await openChat(page, 1280);
    expect(
      await page.evaluate(() =>
        Number.parseFloat(getComputedStyle(document.documentElement).fontSize)
      )
    ).toBe(step.root);
    expect(await railWidthExact(page), `${step.size} rail`).toBe(step.rail);
    // No inline width: the token itself is what carries the rem value.
    expect(await inlineRailWidth(page)).toBe("");
  }

  // At 768 the rem default is wider than the transcript allows, so a derived
  // inline clamp appears; it is not a stored preference and the key is empty.
  await page.setViewportSize({ width: 768, height: 800 });
  await expect.poll(() => railWidth(page)).toBe(292);
  expect(await inlineRailWidth(page)).toBe("292px");
  expect(await storedWidth(page)).toBeNull();
});

/* -------------------------------------------------------------------------- */
/* J22 — the resize target on a touch screen                                  */
/* -------------------------------------------------------------------------- */

test.describe("the rail resize target on a touch screen", () => {
  test.use({ hasTouch: true });

  test("is a 44px hit area around the thin strip", async ({ page }) => {
    await openChat(page, 1280);

    const measured = await page.evaluate(() => {
      const handle = document.querySelector<HTMLElement>('[data-testid="m1-sidebar-resizer"]');
      if (handle === null) return null;
      const box = handle.getBoundingClientRect();
      const hit = getComputedStyle(handle, "::after");
      // A point inside the 44px pseudo but outside the 24px visual strip. The
      // coarse area is anchored at the rail edge, so its extra reach is on the
      // chat side.
      const target = document.elementFromPoint(
        box.left + box.width / 2 + 16,
        box.top + box.height / 2
      );
      return {
        handleWidth: Math.round(box.width),
        hitWidth: Math.round(Number.parseFloat(hit.width)),
        hitHeight: Math.round(Number.parseFloat(hit.height)),
        target: target instanceof Element ? target.getAttribute("data-testid") : null
      };
    });

    expect(measured).not.toBeNull();
    expect(measured!.handleWidth).toBe(24);
    expect(measured!.hitWidth).toBeGreaterThanOrEqual(44);
    expect(measured!.hitHeight).toBeGreaterThanOrEqual(44);
    expect(measured!.target).toBe("m1-sidebar-resizer");
  });

  test("leaves the rail scrollbar draggable and the seam resizable", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto(storyUrl("", "m1-sidebar--pinned-and-archived"), {
      waitUntil: "networkidle"
    });
    await prepareStoryPage(page, "light");

    const geometry = await page.evaluate(() => {
      const nav = document.querySelector<HTMLElement>('nav[aria-label="Threads"]');
      const rail = document.querySelector<HTMLElement>("#m1-sidebar");
      const resizer = document.querySelector<HTMLElement>('[data-testid="m1-sidebar-resizer"]');
      if (nav === null || rail === null || resizer === null) return null;
      const navBox = nav.getBoundingClientRect();
      const railBox = rail.getBoundingClientRect();
      const scrollbar = nav.offsetWidth - nav.clientWidth;
      const scrollbarLeft = Math.round(navBox.right - scrollbar);
      const y = Math.round((railBox.top + railBox.bottom) / 2);
      const resizerAt = (x: number): boolean => {
        const target = document.elementFromPoint(x, y);
        return (
          target instanceof Element && target.closest('[data-testid="m1-sidebar-resizer"]') !== null
        );
      };
      return {
        scrollbar,
        scrollbarLeft,
        railRight: Math.round(railBox.right),
        y,
        onScrollbar: resizerAt(navBox.right - scrollbar + 3),
        onSeam: resizerAt(railBox.right + 3)
      };
    });

    expect(geometry).not.toBeNull();
    expect(geometry!.onSeam).toBe(true);
    // The rail reserves a scrollbar column only while the platform draws one
    // (WebKit gives a thin bar a width; Chromium overlays it). Where the
    // column exists, the resize target must not cover it, so a thumb drag
    // scrolls instead of starting a rail resize.
    if (geometry!.scrollbar > 0) {
      expect(geometry!.onScrollbar).toBe(false);

      const start = await railWidth(page);
      const grabX = geometry!.scrollbarLeft + 3;
      await page.mouse.move(grabX, geometry!.y);
      await page.mouse.down();
      await page.mouse.move(grabX + 60, geometry!.y, { steps: 6 });
      await page.mouse.up();
      expect(await railWidth(page)).toBe(start);
    }

    const start = await railWidth(page);
    const seamX = geometry!.railRight + 3;
    await page.mouse.move(seamX, geometry!.y);
    await page.mouse.down();
    await page.mouse.move(seamX + 60, geometry!.y, { steps: 6 });
    await page.mouse.up();
    expect(await railWidth(page)).toBe(start + 60);
  });
});
