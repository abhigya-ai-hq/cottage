import { expect, test } from "bun:test";
import {
  androidDeviceName,
  currentDeviceLabel,
  describeSessionDevice,
  describeUserAgent,
  isGeneratedDeviceLabel,
  nativeAppDeviceLabel,
  setAndroidDeviceModel,
  setNativeDeviceModel
} from "./deviceLabel";

const CHROME_ANDROID_UA =
  "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36";
const SAFARI_IPHONE_UA =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 17_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.1 Mobile/15E148 Safari/604.1";

test("native app labels name Cottage on every platform", () => {
  expect(currentDeviceLabel("android")).toBe("Cottage on Android");
  expect(currentDeviceLabel("ios")).toBe("Cottage on iPhone");
  expect(currentDeviceLabel("macos")).toBe("Cottage on macOS");
  expect(currentDeviceLabel("windows")).toBe("Cottage on Windows");
  expect(currentDeviceLabel("linux")).toBe("Cottage on Linux");
});

test("Android native labels use the device model from the WebView User-Agent", () => {
  const moto =
    "Mozilla/5.0 (Linux; Android 14; moto rola edge 60 prod Build/U1TQS34.52-21-2) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/131.0.0.0 Mobile Safari/537.36";
  expect(androidDeviceName(moto)).toBe("moto rola edge 60 prod");
  expect(nativeAppDeviceLabel("android", moto)).toBe("moto rola edge 60 prod");
  expect(nativeAppDeviceLabel("android", CHROME_ANDROID_UA)).toBe("Pixel 8");
  // A reduced UA (`Android 10; K`) has no model; the platform label remains.
  expect(
    nativeAppDeviceLabel(
      "android",
      "Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 Chrome/131.0.0.0 Mobile Safari/537.36"
    )
  ).toBe("Cottage on Android");
  expect(nativeAppDeviceLabel("ios", SAFARI_IPHONE_UA)).toBe("Cottage on iPhone");
  expect(describeUserAgent(`Cottage/0.1.0 ${moto}`)).toBe("moto rola edge 60 prod");
});

test("browser user agents keep their parsed labels", () => {
  expect(describeUserAgent(CHROME_ANDROID_UA)).toBe("Chrome on Android");
  expect(describeUserAgent(SAFARI_IPHONE_UA)).toBe("Safari on iPhone");
});

test("a Cottage/<version> User-Agent token wins before browser detection", () => {
  expect(describeUserAgent(`Cottage/0.1.0 (Linux; Android 14) ${CHROME_ANDROID_UA}`)).toBe(
    "Cottage on Android"
  );
  expect(
    describeUserAgent(`Cottage/0.1.0 (iPhone; CPU iPhone OS like Mac OS X) ${SAFARI_IPHONE_UA}`)
  ).toBe("Cottage on iPhone");
  expect(describeUserAgent("Cottage/0.1.0 (Macintosh; Mac OS X)")).toBe("Cottage on macOS");
  expect(describeUserAgent("Cottage/0.1.0 (Windows NT 10.0)")).toBe("Cottage on Windows");
  expect(describeUserAgent("Cottage/0.1.0 (Linux)")).toBe("Cottage on Linux");
  expect(describeUserAgent("Cottage/0.1.0")).toBe("Cottage");
});

test("a historical Confide/<version> User-Agent still resolves to the current native label", () => {
  expect(describeUserAgent(`Confide/0.1.0 (Linux; Android 14) ${CHROME_ANDROID_UA}`)).toBe(
    "Cottage on Android"
  );
  expect(
    describeUserAgent(`Confide/0.1.0 (iPhone; CPU iPhone OS like Mac OS X) ${SAFARI_IPHONE_UA}`)
  ).toBe("Cottage on iPhone");
  expect(describeUserAgent("Confide/0.1.0 (Macintosh; Mac OS X)")).toBe("Cottage on macOS");
  expect(describeUserAgent("Confide/0.1.0")).toBe("Cottage");
});

test("the current session uses the native label but other sessions keep UA parsing", () => {
  const current = { current: true, userAgent: CHROME_ANDROID_UA };
  const other = { current: false, userAgent: CHROME_ANDROID_UA };

  expect(describeSessionDevice(current, "android")).toBe("Cottage on Android");
  expect(describeSessionDevice(other, "android")).toBe("Chrome on Android");
  expect(describeSessionDevice(current, "web")).toBe("Chrome on Android");
});

test("the native model override wins on every native platform and falls back cleanly", () => {
  setNativeDeviceModel(null);
  try {
    expect(nativeAppDeviceLabel("macos", null)).toBe("Cottage on macOS");
    expect(nativeAppDeviceLabel("ios", SAFARI_IPHONE_UA)).toBe("Cottage on iPhone");

    setNativeDeviceModel("  MacBook Pro  ");
    expect(nativeAppDeviceLabel("macos", null)).toBe("MacBook Pro");
    expect(nativeAppDeviceLabel("windows", null)).toBe("MacBook Pro");

    setNativeDeviceModel("moto rola edge 60");
    expect(nativeAppDeviceLabel("android", CHROME_ANDROID_UA)).toBe("moto rola edge 60");

    setAndroidDeviceModel("Pixel 9 Pro");
    expect(nativeAppDeviceLabel("android", CHROME_ANDROID_UA)).toBe("Pixel 9 Pro");

    setNativeDeviceModel("   ");
    expect(nativeAppDeviceLabel("android", CHROME_ANDROID_UA)).toBe("Pixel 8");
    expect(nativeAppDeviceLabel("macos", null)).toBe("Cottage on macOS");
  } finally {
    setNativeDeviceModel(null);
  }
});

test("unsafe model characters fall back to the app composite label", () => {
  setNativeDeviceModel(null);
  try {
    for (const model of [
      "MacBook\nPro",
      "MacBook\tPro",
      "MacBook\u202EPro",
      "MacBook\u200BPro",
      "MacBook\u2028Pro"
    ]) {
      setNativeDeviceModel(model);
      expect(nativeAppDeviceLabel("macos", null)).toBe("Cottage on macOS");
      expect(nativeAppDeviceLabel("ios", SAFARI_IPHONE_UA)).toBe("Cottage on iPhone");
    }
    setNativeDeviceModel("MacBook Pro");
    expect(nativeAppDeviceLabel("macos", null)).toBe("MacBook Pro");
  } finally {
    setNativeDeviceModel(null);
  }
});

test("model labels are not generated while platform and browser labels are", () => {
  expect(isGeneratedDeviceLabel("Cottage on macOS")).toBe(true);
  expect(isGeneratedDeviceLabel("Cottage on Android")).toBe(true);
  expect(isGeneratedDeviceLabel("Confide on macOS")).toBe(true);
  expect(isGeneratedDeviceLabel("Confide on Android")).toBe(true);
  expect(isGeneratedDeviceLabel("Confide")).toBe(true);
  expect(isGeneratedDeviceLabel("Chrome on macOS")).toBe(true);
  expect(isGeneratedDeviceLabel("Unknown device")).toBe(true);
  expect(isGeneratedDeviceLabel("")).toBe(true);

  expect(isGeneratedDeviceLabel("MacBook Pro")).toBe(false);
  expect(isGeneratedDeviceLabel("moto rola edge 60")).toBe(false);
  expect(isGeneratedDeviceLabel("Studio Mac")).toBe(false);
  expect(isGeneratedDeviceLabel("Reader's phone")).toBe(false);
});

test("iOS model names are preserved while the old fallback still refreshes", () => {
  expect(isGeneratedDeviceLabel("iPhone")).toBe(false);
  expect(isGeneratedDeviceLabel("iPad")).toBe(false);
  expect(isGeneratedDeviceLabel("Cottage on iPhone")).toBe(true);
  expect(isGeneratedDeviceLabel("Cottage on iPad")).toBe(true);
  expect(isGeneratedDeviceLabel("Confide on iPhone")).toBe(true);
  expect(isGeneratedDeviceLabel("Confide on iPad")).toBe(true);

  setNativeDeviceModel("iPhone");
  try {
    expect(nativeAppDeviceLabel("ios", SAFARI_IPHONE_UA)).toBe("iPhone");
  } finally {
    setNativeDeviceModel(null);
  }
});
