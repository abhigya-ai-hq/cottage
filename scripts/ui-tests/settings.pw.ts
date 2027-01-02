import { expect, test, type Page } from "@playwright/test";
import { prepareStoryPage, storyUrl } from "../ui-capture";
import { guardStorybookServer } from "./setup";

test.beforeAll(async () => {
  await guardStorybookServer();
});

/**
 * The settings page is a route, not a sheet. These checks are the ones a
 * renderer cannot make: the address bar, the browser's own Back/Forward, what
 * is inert behind the page, and which surface owns Escape.
 *
 *   bun run ui:test -- scripts/ui-tests/settings.pw.ts
 */

const STORY = "m1-chat--conversation";

async function openChat(page: Page, width: number, height: number): Promise<void> {
  await page.setViewportSize({ width, height });
  await page.goto(storyUrl("", STORY), { waitUntil: "networkidle" });
  await prepareStoryPage(page, "light");
  await expect(
    page.getByRole("button", { name: width < 768 ? "Open sidebar" : "Account and settings" })
  ).toBeVisible();
}

async function openSettings(page: Page, width = 1280, height = 800): Promise<void> {
  await openChat(page, width, height);
  await page.getByRole("button", { name: "Account and settings" }).click();
  await page.getByTestId("m1-account-menu-settings").click();
  await expect(page.getByTestId("m1-settings-page")).toBeVisible();
}

function isMac(page: Page): Promise<boolean> {
  return page.evaluate(() => /mac|iphone|ipad/i.test(navigator.platform));
}

test("the rail lists settings sections instead of chats", async ({ page }) => {
  await openSettings(page);

  expect(await page.evaluate(() => location.pathname)).toBe("/settings");
  await expect(page.getByTestId("m1-sidebar")).toBeVisible();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  expect(
    await page.getByTestId("m1-chat-column").evaluate((node) => node.hasAttribute("inert"))
  ).toBe(true);
  expect(
    await page.getByTestId("m1-chat-column").evaluate((node) => node.getAttribute("aria-hidden"))
  ).toBe("true");

  const nav = page.getByRole("navigation", { name: "Settings" });
  await expect(nav).toBeVisible();
  for (const label of [
    "Appearance",
    "Instructions",
    "Memory",
    "Data",
    "Devices",
    "Trust"
  ]) {
    await expect(nav.getByRole("button", { name: label })).toBeVisible();
  }
  // Plan and usage live on their own page, not in the settings rail.
  await expect(nav.getByRole("button", { name: "Plan" })).toHaveCount(0);
  // This browser conversation has no permission surfaces, so the tab stays out.
  await expect(nav.getByRole("button", { name: "Permissions" })).toHaveCount(0);
  await expect(nav.getByRole("button", { name: "Account" })).toHaveCount(0);
  await expect(nav.getByRole("button", { name: "Appearance" })).toHaveAttribute(
    "aria-current",
    "page"
  );
  // The chat list is replaced, not added to.
  await expect(page.getByTestId("m1-sidebar-row")).toHaveCount(0);
  await expect(page.getByTestId("m1-new-chat")).toHaveCount(0);

  // The control labels are real names, not adjacent text.
  await expect(page.getByRole("radiogroup", { name: "Theme" })).toBeVisible();
  await expect(page.getByRole("radiogroup", { name: "Text size" })).toBeVisible();
});

test("a tab is a route the browser can leave in one Back", async ({ page }) => {
  await openSettings(page);

  await page.getByTestId("m1-settings-tab-data").click();
  await expect(page).toHaveURL(/#data$/);
  await expect(page.getByTestId("m1-settings-tab-data")).toHaveAttribute("aria-current", "page");
  await expect(page.getByRole("heading", { name: "Data" })).toBeVisible();
  await expect(page.getByRole("radiogroup", { name: "Theme" })).toHaveCount(0);

  // Switching tabs replaces the entry, so Back leaves Settings rather than
  // walking through every tab that was looked at.
  await page.getByTestId("m1-settings-nav-back").click();
  await expect(page.getByTestId("m1-settings-page")).toHaveCount(0);
  expect(await page.evaluate(() => location.pathname)).toBe("/iframe.html");
});

test("the skip link focuses the section heading without changing the tab", async ({ page }) => {
  await openSettings(page);
  await page.getByTestId("m1-settings-tab-data").click();
  await expect(page).toHaveURL(/#data$/);

  // The hash names the tab, so the skip control must focus the section heading
  // rather than navigate to an anchor no tab owns.
  await page.getByTestId("m1-skip-link").focus();
  await page.keyboard.press("Enter");

  await expect(page).toHaveURL(/#data$/);
  await expect(page.getByTestId("m1-settings-tab-data")).toHaveAttribute("aria-current", "page");
  expect(await page.evaluate(() => document.activeElement?.id)).toBe("m1-settings-data");
});

test("Back returns to the chat, restores focus, and lets Forward reopen", async ({ page }) => {
  await openSettings(page);

  await page.getByTestId("m1-settings-nav-back").click();
  await expect(page.getByTestId("m1-settings-page")).toHaveCount(0);
  expect(await page.evaluate(() => location.pathname)).toBe("/iframe.html");
  expect(
    await page.getByTestId("m1-chat-column").evaluate((node) => node.hasAttribute("inert"))
  ).toBe(false);
  expect(await page.evaluate(() => document.activeElement?.getAttribute("aria-label"))).toBe(
    "Account and settings"
  );

  await page.goForward();
  await expect(page.getByTestId("m1-settings-page")).toBeVisible();

  await page.goBack();
  await expect(page.getByTestId("m1-settings-page")).toHaveCount(0);
});

test("Escape leaves the page unless a dialog owns it", async ({ page }) => {
  await openSettings(page);
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("m1-settings-page")).toHaveCount(0);

  // The export dialog takes Escape first and leaves the page open.
  await page.getByRole("button", { name: "Account and settings" }).click();
  await page.getByTestId("m1-account-menu-settings").click();
  await page.getByTestId("m1-settings-tab-data").click();
  await page.getByTestId("m1-settings-export-open").click();
  await expect(page.getByTestId("m1-settings-export-dialog")).toBeVisible();

  await page.keyboard.press("Escape");
  await expect(page.getByTestId("m1-settings-export-dialog")).toHaveCount(0);
  await expect(page.getByTestId("m1-settings-page")).toBeVisible();
});

test("the page and the export dialog expose accessible names", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto(storyUrl("", "m1-settings--data"), { waitUntil: "networkidle" });
  await prepareStoryPage(page, "light");

  await expect(page.getByRole("heading", { name: "Data" })).toBeVisible();
  await page.getByTestId("m1-settings-export-open").click();
  await expect(page.getByTestId("m1-settings-export-dialog")).toBeVisible();
  await expect(page.getByLabel("This thread")).toBeVisible();
});

test("the command shortcut does not stack a palette over the page", async ({ page }) => {
  await openSettings(page);

  await page.keyboard.press((await isMac(page)) ? "Meta+k" : "Control+k");
  await expect(page.getByTestId("m1-command-palette")).toHaveCount(0);
});

test("compact opens the page full width, switches tabs from the drawer, and returns focus", async ({
  page
}) => {
  await openChat(page, 390, 844);
  await page.getByRole("button", { name: "Open sidebar" }).click();
  await page.getByRole("button", { name: "Account and settings" }).click();
  await page.getByTestId("m1-account-menu-settings").click();

  await expect(page.getByTestId("m1-settings-page")).toBeVisible();
  expect(
    await page
      .getByTestId("m1-settings-page")
      .evaluate((node) => Math.round(node.getBoundingClientRect().width))
  ).toBe(390);

  // The rail is a drawer here, so the page carries Sections on the left and
  // Done as the way back on the right.
  await expect(page.getByTestId("m1-settings-sections")).toContainText("Sections");
  await expect(page.getByTestId("m1-settings-back")).toContainText("Done");
  await page.getByTestId("m1-settings-sections").click();
  await page.getByTestId("m1-settings-tab-trust").click();
  await expect(page.getByTestId("m1-settings-page")).toBeVisible();
  await expect(page).toHaveURL(/#trust$/);
  await expect(page.getByRole("heading", { name: "Trust" })).toBeVisible();

  await page.getByTestId("m1-settings-back").click();
  await expect(page.getByTestId("m1-settings-page")).toHaveCount(0);
  expect(await page.evaluate(() => document.activeElement?.getAttribute("aria-label"))).toBe(
    "Open sidebar"
  );
});
