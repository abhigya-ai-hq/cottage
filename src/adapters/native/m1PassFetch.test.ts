import { expect, test } from "bun:test";
import { createNativePassFetch } from "./m1PassFetch";
import type { NativeInvoke } from "./m1Session";

function fakeInvoke(
  calls: Array<{ command: string; args: unknown }>,
  reply: { status: number; body: string } = { status: 200, body: '{"nonceId":"n"}' }
): NativeInvoke {
  return (async (command: string, args?: Record<string, unknown>) => {
    calls.push({ command, args });
    return reply;
  }) as unknown as NativeInvoke;
}

test("forwards the two pass paths and returns a real Response", async () => {
  const calls: Array<{ command: string; args: unknown }> = [];
  const fetchImpl = createNativePassFetch(fakeInvoke(calls));

  const challenge = await fetchImpl("/api/relay/pass/challenge", { method: "GET" });
  expect(challenge.status).toBe(200);
  expect(await challenge.json()).toEqual({ nonceId: "n" });

  const minted = await fetchImpl("/api/relay/pass", {
    method: "POST",
    body: '{"nonceId":"n"}'
  });
  expect(minted.status).toBe(200);
  expect(calls).toEqual([
    {
      command: "m1_pass_fetch",
      args: { request: { method: "GET", path: "/api/relay/pass/challenge", body: null } }
    },
    {
      command: "m1_pass_fetch",
      args: { request: { method: "POST", path: "/api/relay/pass", body: '{"nonceId":"n"}' } }
    }
  ]);
});

test("rejects any other path, query, method, or non-text body", async () => {
  let called = 0;
  const fetchImpl = createNativePassFetch(
    (async () => {
      called += 1;
      return { status: 200, body: "{}" };
    }) as unknown as NativeInvoke
  );

  await expect(fetchImpl("/api/auth/get-session")).rejects.toThrow();
  await expect(fetchImpl("/api/relay/pass?x=1")).rejects.toThrow();
  await expect(fetchImpl("/api/relay/pass", { method: "DELETE" })).rejects.toThrow();
  await expect(
    fetchImpl("/api/relay/pass", { method: "POST", body: new URLSearchParams("a=b") })
  ).rejects.toThrow();
  expect(called).toBe(0);
});
