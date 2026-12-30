import { describe, expect, test } from "bun:test";
import type { Invoke } from "./invoke";
import { createNativeSessionPort } from "./sessionPorts";

const row = {
  id: "session-1",
  createdAt: "2026-12-01T10:00:00.000Z",
  updatedAt: "2026-12-02T10:00:00.000Z",
  expiresAt: "2026-12-09T10:00:00.000Z",
  ipAddress: "203.0.113.4",
  userAgent: "Mozilla/5.0 (Macintosh)",
  current: true
};

function port(invoke: Invoke) {
  return createNativeSessionPort({ invoke });
}

describe("native session port", () => {
  test("lists the allowlisted rows", async () => {
    const seen: Array<{ command: string; args: Record<string, unknown> }> = [];
    const sessions = port(async (command, args) => {
      seen.push({ command, args });
      return { sessions: [row] };
    });

    await expect(sessions.list()).resolves.toEqual({ kind: "ok", sessions: [row] });
    expect(seen).toEqual([{ command: "m1_device_sessions", args: {} }]);
  });

  test("a malformed row is invalid, not partially rendered", async () => {
    const sessions = port(async () => ({ sessions: [{ ...row, current: "yes" }] }));
    await expect(sessions.list()).resolves.toEqual({ kind: "invalid" });
  });

  test("fixed error codes map to fixed kinds", async () => {
    const signedOut = port(async () => {
      throw "signed-out";
    });
    await expect(signedOut.list()).resolves.toEqual({ kind: "signed-out" });

    const unauthorized = port(async () => {
      throw { code: "unauthorized" };
    });
    await expect(unauthorized.list()).resolves.toEqual({ kind: "unauthorized" });

    const network = port(async () => {
      throw "network";
    });
    await expect(network.list()).resolves.toEqual({ kind: "network" });
  });

  test("revoking sends only the opaque id and reports the current flag", async () => {
    const seen: Array<{ command: string; args: Record<string, unknown> }> = [];
    const sessions = port(async (command, args) => {
      seen.push({ command, args });
      return { current: true };
    });

    await expect(sessions.revoke(" session-1 ")).resolves.toEqual({
      kind: "revoked",
      current: true
    });
    expect(seen).toEqual([
      { command: "m1_device_sessions_revoke", args: { sessionId: "session-1" } }
    ]);
  });

  test("an empty or oversized id never reaches IPC", async () => {
    let calls = 0;
    const sessions = port(async () => {
      calls += 1;
      return { current: false };
    });

    await expect(sessions.revoke("   ")).resolves.toEqual({ kind: "invalid" });
    await expect(sessions.revoke("x".repeat(256))).resolves.toEqual({ kind: "invalid" });
    expect(calls).toBe(0);
  });

  test("a revoked row with a non-boolean current is invalid", async () => {
    const sessions = port(async () => ({ current: "yes" }));
    await expect(sessions.revoke("session-1")).resolves.toEqual({ kind: "invalid" });
  });
});
