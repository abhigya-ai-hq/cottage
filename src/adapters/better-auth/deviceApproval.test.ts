import { describe, expect, test } from "bun:test";
import { createDeviceApprovalClient } from "./deviceApproval";

function clientFor(body: unknown, status = 200) {
  return createDeviceApprovalClient({
    baseUrl: "/api/auth",
    fetch: async () => new Response(JSON.stringify(body), { status })
  });
}

describe("device approval error mapping", () => {
  test("maps the real better-auth error codes before the HTTP status", async () => {
    expect(await clientFor({ error: "invalid_request" }, 400).check("ABCD1234")).toEqual({
      kind: "invalid"
    });
    expect(await clientFor({ error: "expired_token" }, 400).check("ABCD1234")).toEqual({
      kind: "expired"
    });
    expect(
      await clientFor({ error: "device_code_already_processed" }, 400).approve("ABCD1234")
    ).toEqual({ kind: "decided" });
    expect(await clientFor({ error: "expired_token" }, 400).approve("ABCD1234")).toEqual({
      kind: "expired"
    });
    expect(await clientFor({ error: "access_denied" }, 400).check("ABCD1234")).toEqual({
      kind: "decided"
    });
    expect(await clientFor({ error: "access_denied" }, 400).deny("ABCD1234")).toEqual({
      kind: "denied"
    });
  });

  test("keeps the successful and pending paths", async () => {
    expect(await clientFor({ status: "pending", client_id: "cottage-app" }).check("ABCD1234")).toEqual(
      { kind: "pending", clientName: "Cottage app" }
    );
    expect(await clientFor({ success: true }).approve("ABCD1234")).toEqual({ kind: "approved" });
    expect(await clientFor({ success: true }).deny("ABCD1234")).toEqual({ kind: "denied" });
  });

  test("rejects a code minted for another client", async () => {
    expect(
      await clientFor({ status: "pending", client_id: "someone-else" }).check("ABCD1234")
    ).toEqual({ kind: "unknown" });
  });

  test("maps auth, rate limit, and transport failures to fixed kinds", async () => {
    expect(await clientFor({ error: "unauthorized" }, 401).check("ABCD1234")).toEqual({
      kind: "unauthenticated"
    });
    expect(await clientFor({ error: "too_many_requests" }, 429).check("ABCD1234")).toEqual({
      kind: "rate-limited"
    });
    const network = createDeviceApprovalClient({
      baseUrl: "/api/auth",
      fetch: async () => {
        throw new TypeError("offline");
      }
    });
    expect(await network.check("ABCD1234")).toEqual({ kind: "network" });
  });
});
