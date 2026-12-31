import { expect, test } from "bun:test";
import { WorkspaceAccessError } from "./workspaceAccess";
import {
  RESET_DID_NOT_FINISH_COPY,
  RESET_LEGACY_COPY,
  RESET_SUCCEEDED_CREATE_FAILED_COPY,
  resetErrorMessage,
  resetQuotaMessage
} from "./workspaceResetCopy";

test("quota reset copy uses valid retry hints for tomorrow and another local date", () => {
  const now = new Date(2026, 11, 31, 10, 0, 0).getTime();
  const tomorrow = new Date(2027, 0, 1, 15, 40, 0).toISOString();
  expect(resetQuotaMessage(tomorrow, now)).toBe(
    "You can reset only once every 24 hours. Try again tomorrow after 3:40 PM."
  );
  const dec30 = new Date(2026, 11, 30, 10, 0, 0).getTime();
  const future = new Date(2027, 0, 1, 15, 40, 0).toISOString();
  expect(resetQuotaMessage(future, dec30)).toBe(
    "You can reset only once every 24 hours. Try again on 1 Jan after 3:40 PM."
  );
  const early = new Date(2027, 0, 1, 9, 5, 0).toISOString();
  expect(resetQuotaMessage(early, now)).toBe(
    "You can reset only once every 24 hours. Try again tomorrow after 9:05 AM."
  );
});

test("invalid or missing quota retry hints fall back without inventing a time", () => {
  expect(resetQuotaMessage(null)).toBe("You can reset only once every 24 hours. Try again later.");
  expect(resetQuotaMessage("")).toBe("You can reset only once every 24 hours. Try again later.");
  expect(resetQuotaMessage("not-a-date")).toBe(
    "You can reset only once every 24 hours. Try again later."
  );
});

test("reset error mapping is single and never claims the old workspace stayed intact", () => {
  expect(
    resetErrorMessage(
      new WorkspaceAccessError(
        "quota_reset_limited",
        "limited",
        new Date(2027, 0, 1, 15, 40, 0).toISOString()
      ),
      new Date(2026, 11, 31, 10, 0).getTime()
    )
  ).toBe("You can reset only once every 24 hours. Try again tomorrow after 3:40 PM.");
  expect(resetErrorMessage(new WorkspaceAccessError("reset_unsupported_legacy", "old"))).toBe(
    RESET_LEGACY_COPY
  );
  for (const code of [
    "reset_in_progress",
    "reset_incomplete",
    "unavailable",
    "expired",
    "malformed",
    "scope_deleted",
    "workspace_reset",
    "setup_incomplete",
    "workspace_exists"
  ] as const) {
    expect(resetErrorMessage(new WorkspaceAccessError(code, "x"))).toBe(RESET_DID_NOT_FINISH_COPY);
  }
  expect(resetErrorMessage(new Error("boom"))).toBe(RESET_DID_NOT_FINISH_COPY);
  expect(RESET_SUCCEEDED_CREATE_FAILED_COPY).toBe(
    "Your old workspace was reset, but the new one couldn't be created. Try again."
  );
});
