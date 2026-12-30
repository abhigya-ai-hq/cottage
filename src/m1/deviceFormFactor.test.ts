import { expect, test } from "bun:test";
import { deviceFormFactorFor, type DeviceFormFactor } from "./deviceFormFactor";

const cases: ReadonlyArray<[Parameters<typeof deviceFormFactorFor>[0], DeviceFormFactor]> = [
  [{ kind: "ssh", label: "iPad", platform: "ios" }, "server"],
  [{ label: "iPad" }, "tablet"],
  [{ label: "Galaxy Tab" }, "tablet"],
  [{ label: "Pixel Tablet" }, "tablet"],
  [{ label: "Cloud Tablet" }, "tablet"],
  [{ label: "MacBook Pro", platform: "macos" }, "laptop"],
  [{ label: "iMac", platform: "macos" }, "desktop"],
  [{ label: "Mac mini" }, "desktop"],
  [{ label: "Mac Studio" }, "desktop"],
  [{ label: "Studio desktop" }, "desktop"],
  [
    {
      userAgent:
        "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148"
    },
    "phone"
  ],
  [
    {
      userAgent:
        "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36"
    },
    "phone"
  ],
  [
    {
      userAgent:
        "Mozilla/5.0 (Linux; Android 14; Pixel Tablet) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
    },
    "tablet"
  ],
  [
    {
      userAgent:
        "Mozilla/5.0 (iPad; CPU OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148"
    },
    "tablet"
  ],
  [{ userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)" }, "laptop"],
  [{ userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64)" }, "laptop"],
  [{ platform: "android", label: "Pixel 9" }, "phone"],
  [{ platform: "android", label: "Cloud Tab" }, "tablet"],
  [{ platform: "ios", label: "Safari on iOS" }, "phone"],
  [{ platform: "macos", label: "Firefox on macOS" }, "laptop"],
  [{ label: "Cottage on Android" }, "phone"],
  [{ label: "Chrome on Windows" }, "laptop"],
  [{ kind: "host", label: "Studio" }, "desktop"],
  [{ kind: "local", label: "This device" }, "unknown"],
  [{}, "unknown"],
  [{ userAgent: "   ", platform: "", label: null }, "unknown"]
];

for (const [input, expected] of cases) {
  test(`classifies ${JSON.stringify(input)} as ${expected}`, () => {
    expect(deviceFormFactorFor(input)).toBe(expected);
  });
}
