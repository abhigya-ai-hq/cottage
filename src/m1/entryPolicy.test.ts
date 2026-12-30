import { expect, test } from "bun:test";
import { selectEntry } from "./entryPolicy";

const base = {
  m1Enabled: true,
  proxyReady: true,
  retiredOAuth: false,
  native: false,
  nativeSecureStorage: true
};

test("web entry decision matrix", () => {
  expect(selectEntry(base)).toBe("m1");
  expect(selectEntry({ ...base, proxyReady: false })).toBe("m1-proxy-error");
  expect(selectEntry({ ...base, m1Enabled: false })).toBe("unsupported");
  expect(selectEntry({ ...base, m1Enabled: false, proxyReady: false })).toBe("unsupported");
});

test("a retired sign-in marker wins over every other decision", () => {
  expect(selectEntry({ ...base, retiredOAuth: true })).toBe("retired-oauth");
  expect(selectEntry({ ...base, retiredOAuth: true, m1Enabled: false })).toBe("retired-oauth");
  expect(selectEntry({ ...base, retiredOAuth: true, native: true })).toBe("retired-oauth");
});

test("native never selects the web cookie gate", () => {
  expect(selectEntry({ ...base, native: true })).toBe("m1-native");
  expect(selectEntry({ ...base, native: true, proxyReady: false })).toBe("m1-proxy-error");
  expect(selectEntry({ ...base, native: true, nativeSecureStorage: false })).toBe(
    "native-unsupported"
  );
  expect(selectEntry({ ...base, native: true, m1Enabled: false })).toBe("unsupported");
});

test("native M1 is available on every platform with a secure store", () => {
  for (const platform of ["macOS", "iOS", "Windows", "Linux", "Android"]) {
    const decision = selectEntry({ ...base, native: true, nativeSecureStorage: true });
    expect({ platform, decision }).toEqual({ platform, decision: "m1-native" });
  }
});

test("Android native entry requires storage and the proxy", () => {
  const android = { ...base, native: true, nativeSecureStorage: true };
  expect(selectEntry(android)).toBe("m1-native");
  expect(selectEntry({ ...android, proxyReady: false })).toBe("m1-proxy-error");
  expect(selectEntry({ ...android, nativeSecureStorage: false })).toBe("native-unsupported");
  expect(selectEntry({ ...android, m1Enabled: false })).toBe("unsupported");
});

test("secure storage is checked before the proxy", () => {
  expect(
    selectEntry({ ...base, native: true, nativeSecureStorage: false, proxyReady: false })
  ).toBe("native-unsupported");
});
