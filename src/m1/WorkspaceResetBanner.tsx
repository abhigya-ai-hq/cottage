/**
 * Read-only notice for a device whose workspace was reset elsewhere.
 *
 * The banner is the only live region for this state; it stays mounted for the
 * life of the read-only view so the notice is announced once.
 */

import { M1Button } from "./ui/M1Button";

export function WorkspaceResetBanner({
  onSignOutAndClear
}: {
  readonly onSignOutAndClear?: () => void;
}) {
  return (
    <div
      role="status"
      data-testid="m1-workspace-reset-banner"
      className="flex shrink-0 flex-wrap items-center justify-between gap-3 border-b border-m1-line bg-m1-surface-2 px-4 py-3 text-m1-sm md:px-6"
    >
      <div className="flex min-w-0 flex-col gap-0.5">
        <p className="font-medium text-m1-ink">Your workspace was reset on another device.</p>
        <p className="text-m1-ink-2">This device is read-only.</p>
      </div>
      {onSignOutAndClear === undefined ? null : (
        <M1Button type="button" variant="secondary" size="sm" onClick={onSignOutAndClear}>
          Sign out and clear
        </M1Button>
      )}
    </div>
  );
}
