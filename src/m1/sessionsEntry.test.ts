import { describe, expect, test } from "bun:test";
import { isSessionsEntry } from "./sessionsEntry";

describe("/sessions entry", () => {
  test("matches /sessions with an optional trailing slash only", () => {
    expect(isSessionsEntry({ pathname: "/sessions" })).toBe(true);
    expect(isSessionsEntry({ pathname: "/sessions/" })).toBe(true);
    expect(isSessionsEntry({ pathname: "/sessions/revoke" })).toBe(false);
    expect(isSessionsEntry({ pathname: "/session" })).toBe(false);
    expect(isSessionsEntry({ pathname: "/" })).toBe(false);
  });
});
