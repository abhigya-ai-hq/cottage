import { describe, expect, test } from "bun:test";
import { runPhoneControlSmoke } from "./run.ts";

describe("phone-control E2E smoke harness", () => {
  test(
    "exercises relay auth, presence, E2E RPC, wire opacity, isolation, push and log privacy",
    async () => {
      const result = await runPhoneControlSmoke();
      const names = result.checks.map((entry) => entry.name);
      expect(names).toContain("relay.auth");
      expect(names).toContain("relay.active_expiry");
      expect(names).toContain("relay.hello_presence");
      expect(names).toContain("e2e.handshake_rpc");
      expect(names).toContain("relay.opacity");
      expect(names).toContain("relay.cross_owner");
      expect(names).toContain("push.notify");
      expect(names).toContain("push.delete");
      expect(names).toContain("logs.privacy");
    },
    30_000
  );
});
