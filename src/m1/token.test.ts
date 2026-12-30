import { afterEach, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import {
  TokenError,
  cachedEntitled,
  clearToken,
  getToken,
  parseToken,
  tokenIsFresh,
  type TokenClaims
} from "./token";

function encode(value: unknown): string {
  return Buffer.from(JSON.stringify(value)).toString("base64url");
}

function makeToken(payload: unknown, signature = "c2lnbmF0dXJl"): string {
  return `${encode(payload)}.${signature}`;
}

function nowSeconds(): number {
  return Math.floor(Date.now() / 1000);
}

function claims(expOffsetSeconds: number, now: number): TokenClaims {
  return {
    exp: Math.floor(now / 1000) + expOffsetSeconds,
    sub: "user-id",
    scope: "chat",
    entitled: true
  };
}

afterEach(() => {
  clearToken();
});

test("parseToken reads exp, iat, sub and chat scope from a two-part token", () => {
  const parsed = parseToken(
    makeToken({ exp: 1_800_000_000, iat: 1_799_999_100, sub: "user-1", scope: "chat" })
  );
  expect(parsed).toEqual({
    exp: 1_800_000_000,
    iat: 1_799_999_100,
    sub: "user-1",
    scope: "chat",
    entitled: true
  });
});

test("parseToken accepts the published entitlement vector and rejects its negative cases", () => {
  const vectors = JSON.parse(
    readFileSync(
      new URL("../../services/core-proxy/spec/vectors/entitlement.json", import.meta.url),
      "utf8"
    )
  ) as Record<string, { token: string }>;
  expect(parseToken(vectors.valid!.token)).toEqual({
    exp: 4102444800,
    sub: "user-test-1",
    scope: "chat",
    entitled: true
  });
  expect(parseToken(vectors.wrong_scope!.token)).toBeNull();
  expect(parseToken(vectors.missing_sub!.token)).toBeNull();
  // Expiry policy is enforced by the core and by token freshness, not parsing.
  expect(parseToken(vectors.expired!.token)?.sub).toBe("user-test-1");
});

test("parseToken rejects malformed and legacy three-part tokens", () => {
  expect(parseToken("")).toBeNull();
  expect(parseToken("not-a-token")).toBeNull();
  expect(parseToken("header.payload.signature")).toBeNull();
  expect(parseToken(`${encode({ exp: 1, sub: "u", scope: "chat" })}.`)).toBeNull();
  expect(parseToken(`.${encode({ exp: 1, sub: "u", scope: "chat" })}`)).toBeNull();
  expect(parseToken(`${encode("a string")}.c2ln`)).toBeNull();
  expect(parseToken(`${encode([1, 2, 3])}.c2ln`)).toBeNull();
  expect(parseToken("e30.c2ln")).toBeNull();
});

test("parseToken rejects missing or wrong-typed required claims", () => {
  expect(parseToken(makeToken({ sub: "user-1", scope: "chat" }))).toBeNull();
  expect(parseToken(makeToken({ exp: "1800000000", sub: "user-1", scope: "chat" }))).toBeNull();
  expect(parseToken(makeToken({ exp: 1_800_000_000, scope: "chat" }))).toBeNull();
  expect(parseToken(makeToken({ exp: 1_800_000_000, sub: "", scope: "chat" }))).toBeNull();
  expect(parseToken(makeToken({ exp: 1_800_000_000, sub: 42, scope: "chat" }))).toBeNull();
  expect(parseToken(makeToken({ exp: 1_800_000_000, sub: "user-1" }))).toBeNull();
  expect(parseToken(makeToken({ exp: 1_800_000_000, sub: "user-1", scope: "admin" }))).toBeNull();
});

test("tokenIsFresh keeps a one-minute margin", () => {
  const now = 1_800_000_000_000;

  expect(tokenIsFresh(claims(-1, now), now)).toBe(false);
  expect(tokenIsFresh(claims(30, now), now)).toBe(false);
  expect(tokenIsFresh(claims(60, now), now)).toBe(false);
  expect(tokenIsFresh(claims(61, now), now)).toBe(true);
  expect(tokenIsFresh(claims(900, now), now)).toBe(true);
});

test("getToken reuses a fresh token and shares one in-flight mint", async () => {
  let calls = 0;
  const mint = async (): Promise<string> => {
    calls += 1;
    return makeToken({ exp: nowSeconds() + 900, sub: "user-1", scope: "chat" });
  };

  expect(cachedEntitled()).toBeNull();
  const first = getToken(mint);
  const second = getToken(mint);
  expect(calls).toBe(1);

  const [a, b] = await Promise.all([first, second]);
  expect(a).toBe(b);
  expect(calls).toBe(1);

  expect(await getToken(mint)).toBe(a);
  expect(calls).toBe(1);
  expect(cachedEntitled()).toBe(true);

  await getToken(mint, true);
  expect(calls).toBe(2);
});

test("an unreadable minted token throws and leaves no cache or stuck mint", async () => {
  let calls = 0;
  const mint = async (): Promise<string> => {
    calls += 1;
    return "header.payload.signature";
  };

  await expect(getToken(mint)).rejects.toBeInstanceOf(TokenError);
  expect(cachedEntitled()).toBeNull();

  await expect(getToken(mint)).rejects.toBeInstanceOf(TokenError);
  expect(calls).toBe(2);
});

test("getToken mints again once the cached token is inside the margin", async () => {
  let calls = 0;
  const mint = async (): Promise<string> => {
    calls += 1;
    return makeToken({ exp: nowSeconds() + 10, sub: "user-1", scope: "chat" });
  };

  await getToken(mint);
  await getToken(mint);
  expect(calls).toBe(2);
  expect(cachedEntitled()).toBe(true);
});

test("clearToken drops the cache and a later mint still works", async () => {
  let calls = 0;
  const mint = async (): Promise<string> => {
    calls += 1;
    return makeToken({ exp: nowSeconds() + 900, sub: "user-1", scope: "chat" });
  };

  await getToken(mint);
  clearToken();
  expect(cachedEntitled()).toBeNull();

  await getToken(mint);
  expect(calls).toBe(2);
  expect(cachedEntitled()).toBe(true);
});

test("clearToken during an in-flight mint does not repopulate the cache", async () => {
  let resolveMint!: (token: string) => void;
  const pending = new Promise<string>((resolve) => {
    resolveMint = resolve;
  });
  const token = makeToken({ exp: nowSeconds() + 900, sub: "user-1", scope: "chat" });

  const first = getToken(() => pending);
  clearToken();
  resolveMint(token);

  expect(await first).toBe(token);
  expect(cachedEntitled()).toBeNull();

  let calls = 0;
  await getToken(async () => {
    calls += 1;
    return token;
  });
  expect(calls).toBe(1);
});

test("the token is never written to localStorage, sessionStorage, or a console", async () => {
  const token = makeToken({ exp: nowSeconds() + 900, sub: "user-1", scope: "chat" });
  const writes: string[] = [];
  const storage = {
    getItem: () => null,
    setItem: (_key: string, value: string) => writes.push(value),
    removeItem: () => {}
  };

  const originalLocal = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  const originalSession = Object.getOwnPropertyDescriptor(globalThis, "sessionStorage");
  const logged: unknown[][] = [];
  const original = {
    log: console.log,
    debug: console.debug,
    info: console.info,
    warn: console.warn,
    error: console.error
  };

  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: storage });
  Object.defineProperty(globalThis, "sessionStorage", { configurable: true, value: storage });
  console.log = (...args: unknown[]) => logged.push(args);
  console.debug = (...args: unknown[]) => logged.push(args);
  console.info = (...args: unknown[]) => logged.push(args);
  console.warn = (...args: unknown[]) => logged.push(args);
  console.error = (...args: unknown[]) => logged.push(args);

  try {
    await getToken(async () => token);
  } finally {
    console.log = original.log;
    console.debug = original.debug;
    console.info = original.info;
    console.warn = original.warn;
    console.error = original.error;
    if (originalLocal) {
      Object.defineProperty(globalThis, "localStorage", originalLocal);
    } else {
      delete (globalThis as { localStorage?: Storage }).localStorage;
    }
    if (originalSession) {
      Object.defineProperty(globalThis, "sessionStorage", originalSession);
    } else {
      delete (globalThis as { sessionStorage?: Storage }).sessionStorage;
    }
  }

  expect(writes.join("")).not.toContain(token);
  expect(writes.join("")).not.toContain("eyJ");
  expect(JSON.stringify(logged)).not.toContain(token);
});
