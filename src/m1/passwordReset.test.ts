import { expect, test } from "bun:test";
import {
  currentPasswordResetToken,
  readPasswordResetToken,
  stripPasswordResetToken,
  takeResetToken
} from "./passwordReset";

test("reads the reset token from the query string", () => {
  expect(readPasswordResetToken("?reset-password=abc123")).toBe("abc123");
  expect(readPasswordResetToken("?reset-password=a%20token%2Fwith%3Fchars")).toBe(
    "a token/with?chars"
  );
  expect(readPasswordResetToken("?other=1&reset-password=abc")).toBe("abc");
});

test("ignores an absent or empty token", () => {
  expect(readPasswordResetToken("")).toBeNull();
  expect(readPasswordResetToken("?reset-password=")).toBeNull();
  expect(readPasswordResetToken("?email-verified=1")).toBeNull();
});

test("there is no token and no throw without a window", () => {
  const originalWindow = (globalThis as { window?: unknown }).window;
  delete (globalThis as { window?: unknown }).window;

  try {
    expect(currentPasswordResetToken()).toBeNull();
    expect(() => stripPasswordResetToken()).not.toThrow();
  } finally {
    (globalThis as { window?: unknown }).window = originalWindow;
  }
});

test("stripping removes only the token and keeps the rest of the address", () => {
  const originalWindow = (globalThis as { window?: unknown }).window;
  const replaced: unknown[][] = [];
  (globalThis as { window?: unknown }).window = {
    location: { href: "https://app.test/inbox?reset-password=abc&email-verified=1#top" },
    history: {
      state: null,
      replaceState: (...args: unknown[]) => {
        replaced.push(args);
      }
    }
  };

  try {
    stripPasswordResetToken();
    expect(replaced).toHaveLength(1);
    expect(replaced[0]?.[2]).toBe("/inbox?email-verified=1#top");
  } finally {
    (globalThis as { window?: unknown }).window = originalWindow;
  }
});

test("taking the token returns it and removes it in one step", () => {
  const originalWindow = (globalThis as { window?: unknown }).window;
  const replaced: unknown[][] = [];
  const location = {
    href: "https://app.test/?reset-password=abc&keep=1",
    search: "?reset-password=abc&keep=1"
  };
  (globalThis as { window?: unknown }).window = {
    location,
    history: {
      state: null,
      replaceState: (_state: unknown, _title: string, url: string) => {
        replaced.push([url]);
        location.href = `https://app.test${url}`;
        location.search = url.includes("?") ? `?${url.split("?")[1]}` : "";
      }
    }
  };

  try {
    expect(takeResetToken()).toBe("abc");
    expect(replaced[0]?.[0]).toBe("/?keep=1");
    expect(takeResetToken()).toBeNull();
  } finally {
    (globalThis as { window?: unknown }).window = originalWindow;
  }
});

test("a refused address rewrite is not fatal", () => {
  const originalWindow = (globalThis as { window?: unknown }).window;
  (globalThis as { window?: unknown }).window = {
    location: { href: "https://app.test/?reset-password=abc" },
    history: {
      state: null,
      replaceState: () => {
        throw new DOMException("blocked", "SecurityError");
      }
    }
  };

  try {
    expect(() => stripPasswordResetToken()).not.toThrow();
    expect(() => takeResetToken()).not.toThrow();
  } finally {
    (globalThis as { window?: unknown }).window = originalWindow;
  }
});

test("stripping without a token leaves the history alone", () => {
  const originalWindow = (globalThis as { window?: unknown }).window;
  const replaced: unknown[][] = [];
  (globalThis as { window?: unknown }).window = {
    location: { href: "https://app.test/" },
    history: {
      state: null,
      replaceState: (...args: unknown[]) => {
        replaced.push(args);
      }
    }
  };

  try {
    stripPasswordResetToken();
    expect(replaced).toHaveLength(0);
  } finally {
    (globalThis as { window?: unknown }).window = originalWindow;
  }
});
