import { expect, test } from "bun:test";
import { redactForDisplay } from "./redact";

test("redacts credential-shaped text before display", () => {
  expect(redactForDisplay("Authorization: Bearer local-dev")).toBe(
    "Authorization: Bearer [redacted]"
  );
  expect(redactForDisplay("token tk_abc123def")).toBe("token tk_[redacted]");
  expect(redactForDisplay("TINFOIL_API_KEY=tk_live_secret")).toBe("TINFOIL_API_KEY=[redacted]");
  expect(redactForDisplay('Authorization: Bearer "super-secret-value"')).toBe(
    "Authorization: Bearer [redacted]"
  );
  expect(redactForDisplay('TINFOIL_API_KEY="super-secret-value"')).toBe(
    "TINFOIL_API_KEY=[redacted]"
  );
  expect(redactForDisplay('{"TINFOIL_API_KEY":"super-secret-value"}')).toBe(
    '{"TINFOIL_API_KEY":[redacted]}'
  );
  expect(redactForDisplay("Authorization: Basic dXNlcjpwYXNz")).toBe(
    "Authorization: Basic [redacted]"
  );
  expect(redactForDisplay("client says local-dev")).toBe("client says [redacted]");
  expect(redactForDisplay("HTTP 401 from the enclave")).toBe("HTTP 401 from the enclave");
  expect(redactForDisplay(new Error("Bearer x"))).toBe("Bearer [redacted]");
});

test("hides long opaque blobs and bounds the result", () => {
  const blob = "a1".repeat(20);
  expect(redactForDisplay(`body ${blob} end`)).toBe("body [redacted] end");

  // The prompt-cache namespace is 64 lowercase hex characters.
  const cacheSecret = "0123456789abcdef".repeat(4);
  expect(cacheSecret).toHaveLength(64);
  expect(redactForDisplay(cacheSecret)).toBe("[redacted]");
  expect(redactForDisplay(`cacheSecret ${cacheSecret} end`)).toBe("cacheSecret [redacted] end");
  expect(redactForDisplay(JSON.stringify({ user_cache_secret: cacheSecret }))).toBe(
    '{"user_cache_secret":[redacted]}'
  );

  const truncated = redactForDisplay("word ".repeat(200));
  expect(truncated).toHaveLength(400);
  expect(truncated.endsWith("…")).toBe(true);
});
