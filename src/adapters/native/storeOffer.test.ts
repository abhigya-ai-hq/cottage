import { describe, expect, test } from "bun:test";
import { createNativeBillingClient, type NativeBillingInvoke } from "./billing";

type Call = { readonly command: string; readonly args: unknown };

function failingClient(platform: "ios" | "android") {
  const calls: Call[] = [];
  const invoke = (async <T>(command: string, args?: Record<string, unknown>): Promise<T> => {
    calls.push({ command, args });
    throw { code: "unavailable" };
  }) as NativeBillingInvoke;
  return { client: createNativeBillingClient({ platform, invoke }), calls };
}

describe("createNativeBillingClient getStoreOffer", () => {
  for (const platform of ["ios", "android"] as const) {
    test(`${platform} returns null locally without calling a plugin or backend`, async () => {
      const { client, calls } = failingClient(platform);
      expect(typeof client.getStoreOffer).toBe("function");

      for (const plan of ["pro", "max", "ultra"] as const) {
        for (const cycle of ["monthly", "yearly"] as const) {
          await expect(client.getStoreOffer?.(plan, cycle)).resolves.toBeNull();
        }
      }
      expect(calls).toEqual([]);
    });

    test(`${platform} tolerates a throwing native transport and still returns null`, async () => {
      const calls: Call[] = [];
      const invoke = (async <T>(command: string, args?: Record<string, unknown>): Promise<T> => {
        calls.push({ command, args });
        throw new Error("plugin failure");
      }) as NativeBillingInvoke;
      const client = createNativeBillingClient({ platform, invoke });

      await expect(client.getStoreOffer?.("pro", "monthly")).resolves.toBeNull();
      expect(calls).toEqual([]);
    });
  }
});
