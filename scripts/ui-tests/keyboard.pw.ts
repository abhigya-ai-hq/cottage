import { expect, test, type Page } from "@playwright/test";
import { prepareStoryPage, storyUrl } from "../ui-capture";
import { guardStorybookServer } from "./setup";

test.beforeAll(async () => {
  await guardStorybookServer();
});

/**
 * The keyboard is a viewport change, not a message: the log loses height while
 * the reader is at the live edge, and nothing in the message list changes to
 * re-run the auto-scroll. The transcript holds its edge instead, so the last
 * reply does not slide under the composer with no way back except a scroll.
 *
 * 500 is the height a 390x844 phone reports with the keyboard up.
 */
async function openChat(page: Page): Promise<void> {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(storyUrl("", "m1-chat--conversation"), { waitUntil: "networkidle" });
  await prepareStoryPage(page, "light");
}

function gap(page: Page): Promise<number> {
  return page.getByTestId("m1-message-log").evaluate((node) => {
    const log = node as HTMLElement;
    return Math.round(log.scrollHeight - log.scrollTop - log.clientHeight);
  });
}

function logHeight(page: Page): Promise<number> {
  return page.getByTestId("m1-message-log").evaluate((node) => (node as HTMLElement).clientHeight);
}

test("a keyboard-shrunk transcript keeps the live edge", async ({ page }) => {
  await openChat(page);
  await expect.poll(() => gap(page)).toBe(0);

  await page.setViewportSize({ width: 390, height: 500 });
  // SetviewportSize returns before the log has been laid out at the new
  // height, and a poll that ran then would pass on the old geometry.
  await expect.poll(() => logHeight(page)).toBeLessThan(400);
  await expect.poll(() => gap(page)).toBe(0);

  // The composer sits above the keyboard rather than under it, which is what
  // the transcript is shrinking for.
  const composer = await page.getByTestId("m1-composer").boundingBox();
  expect((composer?.y ?? 0) + (composer?.height ?? 0)).toBeLessThanOrEqual(500);
});

/**
 * The transcript is not a dismiss surface. A reader who scrolls back through a
 * long reply keeps the keyboard up; only the back gesture closes it.
 */
test("a drag on the transcript keeps the keyboard open", async ({ page }) => {
  await openChat(page);

  const field = page.locator('[data-testid="m1-composer"] textarea').first();
  await field.focus();

  await page.getByTestId("m1-message-log").evaluate((node) => {
    const touch = (y: number) =>
      new Touch({ identifier: 1, target: node, clientX: 100, clientY: y });
    const fire = (type: string, touches: Touch[]) =>
      node.dispatchEvent(
        new TouchEvent(type, { bubbles: true, cancelable: true, touches, changedTouches: touches })
      );
    fire("touchstart", [touch(400)]);
    fire("touchmove", [touch(300)]);
    fire("touchend", []);
  });

  await expect(field).toBeFocused();
});
