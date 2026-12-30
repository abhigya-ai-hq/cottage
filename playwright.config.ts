import { defineConfig } from "@playwright/test";
import { UI_PORT } from "./scripts/ui-capture";

const PORT = UI_PORT;

/**
 * Visual regression against the committed reference set.
 *
 * The fixture is the static Storybook build, so there is no authentication and
 * no backend. Snapshots are platform-specific: generate and verify them on the
 * machine you develop on. CI runs `ui:check` (deterministic) but not this
 * suite, to avoid a permanently red pipeline from font rasterisation
 * differences across operating systems.
 */
export default defineConfig({
  testDir: "./scripts/ui-tests",
  testMatch: "**/*.pw.ts",
  // Proves a server this config reuses is serving the build in this checkout.
  // A stale server from another build fails the run instead of answering it.
  globalSetup: "./scripts/ui-build-stamp.ts",
  fullyParallel: true,
  // One worker, not speed. At four workers the same commit produced 29 failed /
  // 380 passed on one run and 409 passed on the immediate rerun; the two
  // failure sets had no frame in common, and 27 of the 29 failures were frames
  // this branch never touched. The suite is under two minutes at one worker,
  // and a reference set that fails at random is not a reference set.
  workers: 1,
  retries: 0,
  reporter: [["list"]],
  timeout: 60_000,

  expect: {
    toHaveScreenshot: {
      maxDiffPixelRatio: 0.002,
      threshold: 0.2,
      animations: "disabled",
      caret: "hide",
      scale: "css"
    }
  },

  snapshotPathTemplate: "docs/design/reference/{arg}{ext}",

  use: {
    baseURL: `http://127.0.0.1:${PORT}`,
    deviceScaleFactor: 1,
    locale: "en-US",
    timezoneId: "UTC",
    reducedMotion: "reduce"
  },

  webServer: {
    command: `bun scripts/serve-static.ts storybook-static ${PORT}`,
    url: `http://127.0.0.1:${PORT}/index.html`,
    reuseExistingServer: true,
    timeout: 30_000
  }
});
