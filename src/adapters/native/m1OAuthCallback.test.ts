import { expect, test } from "bun:test";
import {
  isOAuthCallbackUrl,
  NativeOAuthCallbackCancelled,
  watchOAuthCallback,
  type NativeOAuthCallbackSource
} from "./m1OAuthCallback";

const CALLBACK = "ai.cottage.app://auth/callback";
const APP_LINK = "https://app.cottage.abhigya.ai/api/auth/native/callback";

function fakeSource(launch: string | null = null) {
  const handlers: ((url: string) => void)[] = [];
  let stopped = 0;
  const source: NativeOAuthCallbackSource = {
    listen: async (handler) => {
      handlers.push(handler);
      return () => {
        stopped += 1;
      };
    },
    launchCallback: async () => launch
  };
  return {
    source,
    deliver: (url: string) => handlers.forEach((handler) => handler(url)),
    stops: () => stopped
  };
}

test("only the auth/callback path with a grant or an error is accepted", () => {
  expect(isOAuthCallbackUrl(`${CALLBACK}?grant=abc`)).toBe(true);
  expect(isOAuthCallbackUrl(`${CALLBACK}?error=denied`)).toBe(true);

  // The Android App Link is the same callback under a verified https URL.
  expect(isOAuthCallbackUrl(`${APP_LINK}?grant=abc`)).toBe(true);
  expect(isOAuthCallbackUrl(`${APP_LINK}?error=denied`)).toBe(true);
  expect(isOAuthCallbackUrl("http://127.0.0.1:53211/auth/callback?grant=abc")).toBe(true);
  expect(isOAuthCallbackUrl("http://127.0.0.1:53211/auth/callback?error=denied")).toBe(true);

  for (const rejected of [
    "https://app.cottage.abhigya.ai/auth/callback?grant=abc",
    "https://app.cottage.abhigya.ai/api/auth/native/other?grant=abc",
    "https://evil.example/api/auth/native/callback?grant=abc",
    "http://app.cottage.abhigya.ai/api/auth/native/callback?grant=abc",
    "https://app.cottage.abhigya.ai:8443/api/auth/native/callback?grant=abc",
    "https://user:pass@app.cottage.abhigya.ai/api/auth/native/callback?grant=abc",
    "https://app.cottage.abhigya.ai/api/auth/native/callback?grant=a&grant=b",
    "https://app.cottage.abhigya.ai/api/auth/native/callback?grant=a&error=denied",
    "https://app.cottage.abhigya.ai/api/auth/native/callback?grant=a&next=evil",
    "https://app.cottage.abhigya.ai/api/auth/native/callback?grant=a#fragment",
    "https://app.cottage.abhigya.ai/api/auth/native/callback?grant=a#",
    "https://app.cottage.abhigya.ai/api/auth/native/callback?grant=",
    "ai.cottage.app://other/callback?grant=abc",
    "ai.cottage.app://auth/other?grant=abc",
    "ai.cottage.app://auth:9/callback?grant=abc",
    "ai.cottage.app://auth/callback",
    "ai.cottage.app://auth/callback?grant=",
    "ai.cottage.app://auth/callback?grant=a&grant=b",
    "ai.cottage.app://auth/callback?grant=a&error=denied",
    "ai.cottage.app://auth/callback?grant=a&next=evil",
    "ai.cottage.app://auth/callback?grant=a#fragment",
    "ai.cottage.app://auth/callback?grant=a#",
    "ai.cottage.app://user:pass@auth/callback?grant=a",
    "http://127.0.0.1/auth/callback?grant=a",
    "http://127.0.0.1:80/auth/callback?grant=a",
    "http://127.0.0.1:0/auth/callback?grant=a",
    "http://127.0.0.1:70000/auth/callback?grant=a",
    "http://localhost:53211/auth/callback?grant=a",
    "https://127.0.0.1:53211/auth/callback?grant=a",
    "http://127.0.0.1:53211/auth/other?grant=a",
    "http://127.0.0.1:53211/auth/callback?grant=a&next=evil",
    "http://127.0.0.1:53211/auth/callback?grant=a#fragment",
    "not a url"
  ]) {
    expect(isOAuthCallbackUrl(rejected)).toBe(false);
  }
});

test("the first matching callback settles the wait and unlistens", async () => {
  const harness = fakeSource();
  const watcher = watchOAuthCallback(harness.source);
  await watcher.start();

  const wait = watcher.wait();
  harness.deliver("ai.cottage.app://auth/callback?grant=one");
  expect(await wait).toBe("ai.cottage.app://auth/callback?grant=one");
  expect(harness.stops()).toBe(1);

  // A second delivery is not handed to a claim that already ran.
  harness.deliver("ai.cottage.app://auth/callback?grant=two");
  expect(harness.stops()).toBe(1);
  watcher.stop();
  expect(harness.stops()).toBe(1);
});

test("a callback for another scheme or host is ignored, then the real one wins", async () => {
  const harness = fakeSource();
  const watcher = watchOAuthCallback(harness.source);
  await watcher.start();

  const wait = watcher.wait();
  harness.deliver("https://evil.example/auth/callback?grant=stolen");
  harness.deliver("https://evil.example/api/auth/native/callback?grant=stolen");
  harness.deliver("ai.cottage.app://other/callback?grant=stolen");
  harness.deliver("ai.cottage.app://auth/other?grant=stolen");
  harness.deliver("ai.cottage.app://auth/callback?error=denied");
  expect(await wait).toBe("ai.cottage.app://auth/callback?error=denied");
});

test("stop ends the wait with a cancellation and refuses a late callback", async () => {
  const harness = fakeSource();
  const watcher = watchOAuthCallback(harness.source);
  await watcher.start();

  const wait = watcher.wait();
  watcher.stop();
  await expect(wait).rejects.toBeInstanceOf(NativeOAuthCallbackCancelled);
  expect(harness.stops()).toBe(1);

  // Nothing left listening, so a late URL cannot reach a claim.
  harness.deliver("ai.cottage.app://auth/callback?grant=late");
  await expect(wait).rejects.toBeInstanceOf(NativeOAuthCallbackCancelled);
  expect(harness.stops()).toBe(1);
});

test("stop during listener setup unlistens as soon as the listener exists", async () => {
  const harness = fakeSource();
  const watcher = watchOAuthCallback(harness.source);
  const started = watcher.start();
  watcher.stop();
  await expect(started).resolves.toBeUndefined();
  expect(harness.stops()).toBe(1);
  await expect(watcher.wait()).rejects.toBeInstanceOf(NativeOAuthCallbackCancelled);
});
