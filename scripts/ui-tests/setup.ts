import { UI_PORT, assertStorybookServer } from "../ui-capture";

/**
 * The one guard every spec runs before its first test.
 *
 * All six specs attach through `reuseExistingServer: true`, so a port held by
 * another worktree would otherwise run a spec against the wrong build and
 * report a pass. Keeping the call here means a new spec cannot forget it while
 * the assertion itself stays in `ui-capture.ts` beside the capture helpers.
 */
export async function guardStorybookServer(): Promise<void> {
  await assertStorybookServer(`http://127.0.0.1:${UI_PORT}`);
}
