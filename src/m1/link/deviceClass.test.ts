import { describe, expect, test } from "bun:test";
import { isScanCapableDevice } from "./deviceClass";

const IPHONE_UA =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1";
const IPAD_UA =
  "Mozilla/5.0 (iPad; CPU OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1";
const MACBOOK_UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const WINDOWS_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

describe("device class", () => {
  test("a phone with a coarse pointer may scan", () => {
    expect(isScanCapableDevice({ coarsePointer: true, userAgent: IPHONE_UA })).toBe(true);
  });

  test("a tablet with a coarse pointer may scan", () => {
    expect(isScanCapableDevice({ coarsePointer: true, userAgent: IPAD_UA })).toBe(true);
  });

  test("a laptop never scans, even with a touchscreen coarse pointer", () => {
    expect(isScanCapableDevice({ coarsePointer: true, userAgent: MACBOOK_UA })).toBe(false);
    expect(isScanCapableDevice({ coarsePointer: true, userAgent: WINDOWS_UA })).toBe(false);
  });

  test("iPadOS desktop mode with touch is still a tablet", () => {
    expect(
      isScanCapableDevice({
        coarsePointer: true,
        userAgent: MACBOOK_UA,
        platform: "MacIntel",
        maxTouchPoints: 5
      })
    ).toBe(true);
    expect(
      isScanCapableDevice({
        coarsePointer: true,
        userAgent: MACBOOK_UA,
        platform: "MacIntel",
        maxTouchPoints: 0
      })
    ).toBe(false);
  });

  test("a mobile user agent without a coarse pointer does not scan", () => {
    expect(isScanCapableDevice({ coarsePointer: false, userAgent: IPHONE_UA })).toBe(false);
  });

  test("a missing user agent and a missing pointer never scan", () => {
    expect(isScanCapableDevice({ coarsePointer: false, userAgent: "" })).toBe(false);
    expect(isScanCapableDevice({})).toBe(false);
  });
});
