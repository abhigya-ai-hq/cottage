import { expect, test } from "bun:test";
import { applyEvoluNativeBootstrap } from "./evoluNativeBootstrap";

class FakeSharedWorker {}

test("native webview clears SharedWorker for Evolu's polyfill", () => {
  const scope = { SharedWorker: FakeSharedWorker, __TAURI_INTERNALS__: {} };
  expect(applyEvoluNativeBootstrap(scope)).toBe(true);
  expect(scope.SharedWorker).toBeUndefined();
});

test("both Tauri webview origins count as native", () => {
  for (const location of [
    { protocol: "tauri:", hostname: "localhost" },
    { protocol: "http:", hostname: "tauri.localhost" }
  ]) {
    const scope = { SharedWorker: FakeSharedWorker, location };
    expect(applyEvoluNativeBootstrap(scope)).toBe(true);
    expect(scope.SharedWorker).toBeUndefined();
  }
});

test("web keeps the multi-tab SharedWorker transport", () => {
  const scope = {
    SharedWorker: FakeSharedWorker,
    location: { protocol: "https:", hostname: "app.cottage.abhigya.ai" }
  };
  expect(applyEvoluNativeBootstrap(scope)).toBe(false);
  expect(scope.SharedWorker).toBe(FakeSharedWorker);
});

test("the native flag is an explicit seam and still respects the scope", () => {
  const webScope = { SharedWorker: FakeSharedWorker };
  expect(applyEvoluNativeBootstrap(webScope, false)).toBe(false);
  expect(webScope.SharedWorker).toBe(FakeSharedWorker);

  const nativeScope = { SharedWorker: FakeSharedWorker };
  expect(applyEvoluNativeBootstrap(nativeScope, true)).toBe(true);
  expect(nativeScope.SharedWorker).toBeUndefined();
});

test("a read-only global does not throw and reports failure", () => {
  interface ReadOnlyScope {
    SharedWorker?: unknown;
    __TAURI_INTERNALS__?: unknown;
  }
  const scope: ReadOnlyScope = Object.defineProperty({ __TAURI_INTERNALS__: {} }, "SharedWorker", {
    configurable: false,
    get: () => FakeSharedWorker
  });
  expect(applyEvoluNativeBootstrap(scope)).toBe(false);
  expect(scope.SharedWorker).toBe(FakeSharedWorker);
});
