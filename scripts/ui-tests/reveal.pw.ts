import { expect, test, type Page } from "@playwright/test";
import { prepareStoryPage, storyUrl } from "../ui-capture";
import { guardStorybookServer } from "./setup";

test.beforeAll(async () => {
  await guardStorybookServer();
});

/**
 * The reveal contract on a touch screen. Playwright's "visible" ignores
 * opacity, so every assertion reads computed opacity or the store marker.
 */

async function openStory(page: Page, storyId: string, width: number, height: number) {
  await page.setViewportSize({ width, height });
  await page.goto(storyUrl("", storyId), { waitUntil: "networkidle" });
  await prepareStoryPage(page, "light");
  await page.waitForSelector('[data-testid="m1-composer"]');
}

function opacity(page: Page, testId: string): Promise<number> {
  return page
    .getByTestId(testId)
    .first()
    .evaluate((element) => Number.parseFloat(getComputedStyle(element).opacity));
}

/**
 * Gives the page a clipboard and a speech synthesiser that resolve in a
 * headless browser, so a real click on Copy and Read aloud can be observed.
 */
async function stubClipboardAndSpeech(page: Page) {
  await page.addInitScript(() => {
    const scope = globalThis as unknown as {
      __copied?: string[];
      speechSynthesis?: {
        last?: { text?: string };
        getVoices: () => Array<Record<string, unknown>>;
        addEventListener: () => void;
        removeEventListener: () => void;
        speak: (utterance: { onstart?: () => void; text?: string }) => void;
        cancel: () => void;
      };
      SpeechSynthesisUtterance?: new (text: string) => { text: string; lang: string };
    };
    scope.__copied = [];
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: {
        writeText: async (text: string) => {
          scope.__copied?.push(text);
        }
      }
    });
    const synth = {
      speaking: false,
      pending: false,
      paused: false,
      last: undefined as { text?: string } | undefined,
      getVoices() {
        return [
          {
            name: "Test Voice",
            lang: "en-US",
            voiceURI: "test",
            localService: true,
            default: true
          }
        ];
      },
      addEventListener() {},
      removeEventListener() {},
      speak(utterance: { onstart?: () => void; text?: string }) {
        synth.last = utterance;
        utterance.onstart?.();
      },
      cancel() {}
    };
    Object.defineProperty(globalThis, "speechSynthesis", { configurable: true, value: synth });
    class TestUtterance {
      lang = "en-US";
      constructor(public text: string) {}
    }
    Object.defineProperty(globalThis, "SpeechSynthesisUtterance", {
      configurable: true,
      value: TestUtterance
    });
  });
}

test.describe("message controls with a mouse", () => {
  test("hovering a prompt lets copy and read aloud take the click", async ({ page }) => {
    await stubClipboardAndSpeech(page);
    await openStory(page, "m1-chat--branched", 1280, 800);

    const turn = page.locator('[data-m1-turn="user"]').first();
    await turn.locator("[data-m1-bubble]").hover();
    await expect.poll(() => opacity(page, "m1-copy-message")).toBe(1);

    await turn.getByTestId("m1-copy-message").click();
    await expect
      .poll(() => page.evaluate(() => (globalThis as unknown as { __copied?: string[] }).__copied))
      .toEqual(["Give me a subject line for the chase email instead."]);
    await expect(turn.locator('[role="status"]')).toHaveText("Copied");

    const speaker = turn.getByTestId("m1-read-aloud");
    await speaker.click();
    await expect(speaker).toHaveAttribute("aria-pressed", "true");
    await expect
      .poll(() =>
        page.evaluate(
          () =>
            (
              globalThis as unknown as {
                speechSynthesis?: { last?: { text?: string } };
              }
            ).speechSynthesis?.last?.text
        )
      )
      .toBe("Give me a subject line for the chase email instead.");
  });
});

test.describe("message controls on a touch screen", () => {
  test.use({ hasTouch: true });

  test("hidden at rest, a bubble tap reveals, an outside tap hides", async ({ page }) => {
    await openStory(page, "m1-chat--branched", 390, 844);

    const turn = page.locator('[data-m1-turn="user"]').first();
    const copy = page.getByTestId("m1-copy-message").first();
    await expect(turn).not.toHaveAttribute("data-revealed", "true");
    await expect.poll(() => opacity(page, "m1-copy-message")).toBe(0);
    await expect.poll(() => opacity(page, "m1-branch-nav")).toBe(0);
    // Hidden is not removed: the controls stay in the DOM for Tab and a reader.
    await expect(copy).toHaveCount(1);
    await expect(page.getByTestId("m1-branch-nav").first()).toHaveCount(1);

    // The empty action band is not hit-testable, so it cannot steal a tap.
    const hit = await page.evaluate(() => {
      const row = document.querySelector<HTMLElement>('[data-testid="m1-message-actions"]');
      if (row === null) return "missing";
      const rect = row.getBoundingClientRect();
      const target = document.elementFromPoint(
        rect.left + rect.width / 2,
        rect.top + rect.height / 2
      );
      if (target === null) return "none";
      return target.closest("button, a, input, textarea, select") === null ? "turn" : "control";
    });
    expect(hit).toBe("turn");

    await turn.locator("[data-m1-bubble]").tap();
    await expect(turn).toHaveAttribute("data-revealed", "true");
    await expect.poll(() => opacity(page, "m1-copy-message")).toBe(1);
    await expect.poll(() => opacity(page, "m1-branch-nav")).toBe(1);

    await page.getByTestId("m1-message-log").tap({ position: { x: 2, y: 2 } });
    await expect(turn).not.toHaveAttribute("data-revealed", "true");
    await expect.poll(() => opacity(page, "m1-copy-message")).toBe(0);
  });

  test("a revealed prompt lets copy and read aloud take the tap", async ({ page }) => {
    await stubClipboardAndSpeech(page);
    await openStory(page, "m1-chat--branched", 390, 844);

    const turn = page.locator('[data-m1-turn="user"]').first();
    await turn.locator("[data-m1-bubble]").tap();
    await expect(turn).toHaveAttribute("data-revealed", "true");

    await turn.getByTestId("m1-copy-message").tap();
    await expect
      .poll(() => page.evaluate(() => (globalThis as unknown as { __copied?: string[] }).__copied))
      .toEqual(["Give me a subject line for the chase email instead."]);
    await expect(turn.locator('[role="status"]')).toHaveText("Copied");

    const speaker = turn.getByTestId("m1-read-aloud");
    await speaker.tap();
    await expect(speaker).toHaveAttribute("aria-pressed", "true");
    await expect
      .poll(() =>
        page.evaluate(
          () =>
            (
              globalThis as unknown as {
                speechSynthesis?: { last?: { text?: string } };
              }
            ).speechSynthesis?.last?.text
        )
      )
      .toBe("Give me a subject line for the chase email instead.");
  });

  test("opening a second turn closes the first", async ({ page }) => {
    await openStory(page, "m1-chat--conversation", 390, 844);

    const user = page.locator('[data-m1-turn="user"]').first();
    const assistant = page.locator('[data-m1-turn="assistant"]').first();
    await user.locator("[data-m1-bubble]").tap();
    await expect(user).toHaveAttribute("data-revealed", "true");

    await assistant.locator(".markdown-body").tap();
    await expect(assistant).toHaveAttribute("data-revealed", "true");
    await expect(user).not.toHaveAttribute("data-revealed", "true");
  });

  test("scrolling the transcript closes the open controls", async ({ page }) => {
    await openStory(page, "m1-chat--long-markdown", 390, 844);

    const turn = page.locator('[data-m1-turn="user"]').first();
    await turn.locator("[data-m1-bubble]").tap();
    await expect(turn).toHaveAttribute("data-revealed", "true");

    await page.getByTestId("m1-message-log").evaluate((log) => {
      log.scrollTop += 40;
    });
    await expect(turn).not.toHaveAttribute("data-revealed", "true");
  });
});
