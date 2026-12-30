/**
 * Refuses a reused static server that is serving a different build.
 *
 * The visual config reuses whatever answers on its port, which keeps the local
 * loop fast, but a server left behind by another checkout renders an older
 * bundle and the references no longer describe this build. The server publishes
 * a stamp, so the reuse can be proved instead of assumed. Playwright starts the
 * configured server before this hook runs, so a healthy run always has one to
 * ask; a server that cannot be reached here is left to Playwright to report.
 */

import { resolve } from "node:path";
import { UI_PORT } from "./ui-capture";
import { BUILD_STAMP_PATH, buildStamp } from "./storybook-build";

export default async function assertServerIsThisBuild(): Promise<void> {
  const local = buildStamp(resolve("storybook-static"));

  let served: string;
  try {
    const response = await fetch(`http://127.0.0.1:${UI_PORT}${BUILD_STAMP_PATH}`);
    served = response.ok ? (await response.text()).trim() : `HTTP ${response.status}`;
  } catch {
    return;
  }

  if (served === local) return;

  throw new Error(
    `127.0.0.1:${UI_PORT} is serving a different Storybook build ` +
      `(served ${served}, this build ${local}). Stop that server and run the suite again; ` +
      `reusing it would capture another checkout's bundle.`
  );
}
