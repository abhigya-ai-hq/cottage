import { expect, test, type Page } from "@playwright/test";
import {
  REFERENCE_STORIES,
  REFERENCE_VIEWPORTS,
  THEMES,
  UI_PORT,
  assertStoriesExist,
  prepareStoryPage,
  settleStoryPage,
  storyUrl,
  type Theme,
  type Viewport
} from "../ui-capture";
import { guardStorybookServer } from "./setup";

/**
 * One test per story × theme × width. The snapshot name is explicit so the
 * files in docs/design/reference stay stable and readable.
 *
 * The phone set is a touch device. The copy and read-aloud controls are
 * always visible where hover does not exist, so a mouse capture at 390 would
 * review a state no phone user ever sees.
 *
 *   bun run ui:test                       build Storybook, then verify
 *   bun run ui:test -- --update-snapshots accept the current rendering
 */

test.beforeAll(async () => {
  await guardStorybookServer();
  await assertStoriesExist(`http://127.0.0.1:${UI_PORT}`, REFERENCE_STORIES);
});

function referenceViewport(name: string): Viewport {
  const viewport = REFERENCE_VIEWPORTS.find((entry) => entry.name === name);
  if (viewport === undefined) throw new Error(`Reference viewport ${name} is missing.`);
  return viewport;
}

const DESKTOP = referenceViewport("1280");
const PHONE = referenceViewport("390");

async function capture(page: Page, storyId: string, theme: Theme, viewport: Viewport) {
  await page.setViewportSize({ width: viewport.width, height: viewport.height });
  await page.emulateMedia({ colorScheme: theme });

  await page.goto(storyUrl("", storyId), { waitUntil: "networkidle" });
  await prepareStoryPage(page, theme);
  await settleStoryPage(page);

  await expect(page).toHaveScreenshot(`${storyId}__${theme}__${viewport.name}.png`);
}

for (const storyId of REFERENCE_STORIES) {
  for (const theme of THEMES) {
    test(`${storyId}__${theme}__${DESKTOP.name}`, async ({ page }) => {
      await capture(page, storyId, theme, DESKTOP);
    });
  }
}

test.describe("phone (touch)", () => {
  test.use({ hasTouch: true });

  for (const storyId of REFERENCE_STORIES) {
    for (const theme of THEMES) {
      test(`${storyId}__${theme}__${PHONE.name}`, async ({ page }) => {
        await capture(page, storyId, theme, PHONE);
      });
    }
  }
});
