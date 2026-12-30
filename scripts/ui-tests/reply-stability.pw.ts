import { expect, test, type Page } from "@playwright/test";
import { prepareStoryPage, storyUrl } from "../ui-capture";
import { guardStorybookServer } from "./setup";

test.beforeAll(async () => {
  await guardStorybookServer();
});

/**
 * A reply arrives without a visible flash or layout jump.
 *
 * The animation check runs without the capture reset and with motion enabled:
 * the reset shortens every animation to 0.01ms, which would hide the defect
 * that only exists while motion is allowed. The geometry checks use the
 * deterministic capture page like the rest of the suite.
 *
 *   bun run ui:test
 */

async function openChat(page: Page, storyId: string, width: number, height: number) {
  await page.setViewportSize({ width, height });
  await page.goto(storyUrl("", storyId), { waitUntil: "networkidle" });
  await page.waitForSelector('[data-testid="m1-composer"] textarea');
}

async function openMotionChat(page: Page, storyId: string, width: number, height: number) {
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await page.setViewportSize({ width, height });
  await page.goto(storyUrl("", storyId), { waitUntil: "networkidle" });
  await page.addStyleTag({
    content:
      "html, body { margin: 0 !important; padding: 0 !important; } .sb-show-main { padding: 0 !important; }"
  });
  await page.evaluate(async () => {
    await document.fonts.ready;
  });
  await page.waitForSelector('[data-testid="m1-composer"] textarea');
}

async function openVoice(page: Page, storyId: string, width: number, height: number) {
  await page.setViewportSize({ width, height });
  await page.goto(storyUrl("", storyId), { waitUntil: "networkidle" });
  await prepareStoryPage(page, "light");
  await page.waitForSelector('[data-testid="m1-voice-phone"]');
}

test("the live reply's Markdown blocks mount visible with no entrance animation", async ({
  page
}) => {
  await openMotionChat(page, "m1-chat--streaming", 390, 844);
  const composer = page.locator('[data-testid="m1-composer"] textarea');
  await composer.fill("What does the seal mean?");
  await composer.press("Enter");

  const body = page.locator('[data-testid="m1-streaming-turn"] .markdown-body');
  await expect(body).toBeVisible({ timeout: 10_000 });
  const blocks = await body.evaluate((element) =>
    [...element.children].map((child) => {
      const style = getComputedStyle(child);
      return {
        tag: child.tagName,
        animationName: style.animationName,
        opacity: style.opacity,
        animations: child.getAnimations().length
      };
    })
  );

  expect(blocks.length).toBeGreaterThan(0);
  for (const block of blocks) {
    expect(block.animationName, block.tag).toBe("none");
    expect(block.animations, block.tag).toBe(0);
    expect(Number(block.opacity), block.tag).toBe(1);
  }
});

test("streamed words appear inline with a faint opacity-only settle, no fade lift", async ({
  page
}) => {
  await openMotionChat(page, "m1-chat--streaming", 390, 844);
  const composer = page.locator('[data-testid="m1-composer"] textarea');
  await composer.fill("What does the seal mean?");
  await composer.press("Enter");

  const word = page.locator('[data-testid="m1-streaming-turn"] .m1-stream-word').first();
  await expect(word).toBeVisible({ timeout: 10_000 });
  const reveal = await word.evaluate((element) => {
    const style = getComputedStyle(element);
    let frames: CSSKeyframeRule[] = [];
    for (const sheet of [...document.styleSheets]) {
      let rules: CSSRuleList;
      try {
        rules = sheet.cssRules;
      } catch {
        continue;
      }
      for (const rule of [...rules]) {
        if (rule instanceof CSSKeyframesRule && rule.name === "m1-stream-word-in") {
          frames = [...rule.cssRules] as CSSKeyframeRule[];
        }
      }
    }
    return {
      display: style.display,
      transform: style.transform,
      animationName: style.animationName,
      animationDuration: style.animationDuration,
      frames: frames.map((frame) => ({
        opacity: frame.style.opacity,
        transform: frame.style.transform
      }))
    };
  });

  expect(reveal.display).toBe("inline");
  expect(reveal.transform).toBe("none");
  expect(reveal.animationName).toBe("m1-stream-word-in");
  expect(reveal.animationDuration).toBe("0.12s");
  expect(reveal.frames).toHaveLength(2);
  expect(Number(reveal.frames[0]?.opacity)).toBeGreaterThanOrEqual(0.8);
  expect(reveal.frames[1]?.opacity).toBe("1");
  // No transform in either keyframe: the word never lifts or drops in.
  expect(reveal.frames.every((frame) => frame.transform === "")).toBe(true);
});

test("the live turn reserves the newest reply's action row so completion keeps the log height", async ({
  page
}) => {
  await openChat(page, "m1-chat--streaming", 390, 844);
  await page.evaluate(() => {
    const store = window as unknown as {
      __replyHeights: { live: number[]; stored: number[] };
    };
    store.__replyHeights = { live: [], stored: [] };
    const sample = () => {
      const live = document.querySelector<HTMLElement>('[data-testid="m1-streaming-turn"]');
      if (live !== null) {
        store.__replyHeights.live.push(Math.round(live.getBoundingClientRect().height));
      }
      const stored = [
        ...document.querySelectorAll<HTMLElement>('.group\\/turn[data-m1-turn="assistant"]')
      ].pop();
      if (stored !== undefined && live === null) {
        store.__replyHeights.stored.push(Math.round(stored.getBoundingClientRect().height));
      }
      requestAnimationFrame(sample);
    };
    requestAnimationFrame(sample);
  });

  const composer = page.locator('[data-testid="m1-composer"] textarea');
  await composer.fill("What does the seal mean?");
  await composer.press("Enter");
  await expect(page.getByTestId("m1-regenerate-reply")).toHaveCount(1, { timeout: 15_000 });

  const heights = await page.evaluate(
    () =>
      (
        window as unknown as { __replyHeights: { live: number[]; stored: number[] } }
      ).__replyHeights
  );
  expect(heights.live.length).toBeGreaterThan(0);
  expect(heights.stored.length).toBeGreaterThan(0);
  const liveEnd = heights.live[heights.live.length - 1] ?? 0;
  const storedStart = heights.stored[0] ?? 0;
  expect(Math.abs(storedStart - liveEnd)).toBeLessThanOrEqual(1);
});

test("the phone voice reply never moves the orb, controls or safe area", async ({ page }) => {
  for (const [width, height] of [
    [390, 844],
    [320, 568],
    [1280, 800]
  ] as const) {
    const read = async (storyId: string) => {
      await openVoice(page, storyId, width, height);
      return page.evaluate(() => {
        const root = document.querySelector<HTMLElement>('[data-testid="m1-voice-phone"]');
        if (root === null) return null;
        const topOf = (selector: string) => {
          const element = root.querySelector<HTMLElement>(selector);
          if (element === null) return null;
          return Math.round(element.getBoundingClientRect().top);
        };
        const orb =
          root.querySelector<HTMLElement>('button[aria-label="End voice mode"]') ??
          root.querySelector<HTMLElement>('button[aria-label="Stop the reply"]');
        const reply = root.querySelector<HTMLElement>('[data-testid="m1-voice-phone-reply"]');
        const hint = root.querySelector<HTMLElement>('[data-testid="m1-voice-phone-hint"]');
        const controls = [
          ...root.querySelectorAll<HTMLElement>(
            'button[aria-label="Mute microphone"], button[aria-label="Unmute microphone"], button[aria-label="Close voice mode"]'
          )
        ];
        const replyRect = reply?.getBoundingClientRect();
        const hintRect = hint?.getBoundingClientRect();
        const controlsBottom =
          controls.length === 0
            ? null
            : Math.round(Math.max(...controls.map((button) => button.getBoundingClientRect().bottom)));
        const controlsTop =
          controls.length === 0
            ? null
            : Math.round(Math.min(...controls.map((button) => button.getBoundingClientRect().top)));
        return {
          orb: orb === null ? null : Math.round(orb.getBoundingClientRect().top),
          pill: topOf('[data-testid="m1-voice-phone-pill"]'),
          mute: topOf('button[aria-label="Mute microphone"]'),
          hint: topOf('[data-testid="m1-voice-phone-hint"]'),
          controlsBottom,
          controlsTop,
          reply: replyRect === undefined ? null : Math.round(replyRect.top),
          replyBottom: replyRect === undefined ? null : Math.round(replyRect.bottom),
          replyWidth: replyRect === undefined ? null : Math.round(replyRect.width),
          replyClass: reply?.className ?? "",
          replyAnimation: reply === null ? null : getComputedStyle(reply).animationName,
          hintBottom: hintRect === undefined ? null : Math.round(hintRect.bottom)
        };
      });
    };

    const before = await read("m1-voice-phone--thinking");
    const after = await read("m1-voice-phone--speaking-reply");
    expect(before, `no voice surface at ${width}x${height}`).not.toBeNull();
    expect(after, `no reply voice surface at ${width}x${height}`).not.toBeNull();
    expect(before?.reply, "reply shown before it exists").toBeNull();
    expect(after?.reply, "reply missing while speaking").not.toBeNull();
    expect(after?.replyWidth, `reply width at ${width}x${height}`).toBeLessThanOrEqual(544);
    expect(
      after?.replyClass,
      "the voice reply carries no entrance animation class"
    ).not.toContain("m1-enter");
    expect(
      after?.replyAnimation,
      "the voice reply carries no entrance animation"
    ).toBe("none");
    // The reply sits between the hint and the controls; it must not paint into
    // the hint or the mute/Close row, or steal their taps.
    expect(
      after?.controlsTop,
      `mute/Close controls missing at ${width}x${height}`
    ).not.toBeNull();
    expect(
      after?.reply ?? 0,
      `reply overlaps the hint at ${width}x${height}`
    ).toBeGreaterThanOrEqual((after?.hintBottom ?? 0) + 8);
    expect(
      (after?.controlsTop ?? 0) - (after?.replyBottom ?? 0),
      `reply overlaps mute/Close controls at ${width}x${height}`
    ).toBeGreaterThanOrEqual(8);
    expect(
      after?.replyBottom ?? 0,
      `reply leaves the safe area at ${width}x${height}`
    ).toBeLessThanOrEqual(height - 24);
    for (const key of ["orb", "pill", "mute", "hint"] as const) {
      expect(
        Math.abs((before?.[key] ?? 0) - (after?.[key] ?? 0)),
        `${key} at ${width}x${height}`
      ).toBeLessThanOrEqual(1);
    }
  }
});

test("regenerating a reply reserves the right action row for replies with versions", async ({
  page
}) => {
  for (const [width, height] of [
    [1280, 800],
    [390, 844]
  ] as const) {
    await openChat(page, "m1-chat--streaming", width, height);
    const composer = page.locator('[data-testid="m1-composer"] textarea');
    await composer.fill("What does the seal mean?");
    await composer.press("Enter");
    await expect(page.getByTestId("m1-regenerate-reply")).toHaveCount(1, { timeout: 15_000 });

    await page.evaluate(() => {
      const store = window as unknown as {
        __versionHeights: { live: number[]; stored: number[]; seenLive: boolean };
      };
      store.__versionHeights = { live: [], stored: [], seenLive: false };
      const sample = () => {
        const live = document.querySelector<HTMLElement>('[data-testid="m1-streaming-turn"]');
        if (live !== null) {
          store.__versionHeights.seenLive = true;
          store.__versionHeights.live.push(Math.round(live.getBoundingClientRect().height));
        } else if (store.__versionHeights.seenLive) {
          const stored = [
            ...document.querySelectorAll<HTMLElement>('.group\\/turn[data-m1-turn="assistant"]')
          ].pop();
          if (stored !== undefined) {
            store.__versionHeights.stored.push(Math.round(stored.getBoundingClientRect().height));
          }
        }
        requestAnimationFrame(sample);
      };
      requestAnimationFrame(sample);
    });

    await page.locator(".markdown-body").last().hover();
    await page.getByTestId("m1-regenerate-reply").last().click();
    await expect(page.getByTestId("m1-branch-nav")).toHaveCount(1, { timeout: 15_000 });
    await expect
      .poll(() =>
        page.evaluate(
          () =>
            (
              window as unknown as {
                __versionHeights: { stored: number[] };
              }
            ).__versionHeights.stored.length
        )
      )
      .toBeGreaterThan(0);

    const heights = await page.evaluate(
      () =>
        (
          window as unknown as {
            __versionHeights: { live: number[]; stored: number[] };
          }
        ).__versionHeights
    );
    expect(heights.live.length, `no live fork frames at ${width}x${height}`).toBeGreaterThan(0);
    const liveEnd = heights.live[heights.live.length - 1] ?? 0;
    const storedStart = heights.stored[0] ?? 0;
    expect(
      Math.abs(storedStart - liveEnd),
      `version handoff height delta at ${width}x${height}`
    ).toBeLessThanOrEqual(1);
  }
});
