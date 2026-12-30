import { describe, expect, test } from "bun:test";
import { DeviceActionError } from "@/ports/deviceActions";
import {
  canManageDevicesFor,
  canManageSessionsFor,
  contractRealm,
  createPlatform,
  hasDeviceActionsFor,
  type PlatformDetection
} from "./platform";
import { nativeDeviceActionsPort, unavailableDeviceActionsPort } from "./devicePorts";

describe("contract realm", () => {
  test("maps supported realms to themselves", () => {
    expect(contractRealm("web")).toBe("web");
    expect(contractRealm("desktop")).toBe("desktop");
    expect(contractRealm("ios")).toBe("ios");
    expect(contractRealm("android")).toBe("android");
  });

  test("an unsupported shell has no contract realm", () => {
    expect(contractRealm("unsupported")).toBeNull();
  });
});

describe("devices capability", () => {
  test("web offers devices management", () => {
    expect(canManageDevicesFor("web")).toBe(true);
  });

  test("the native realms do not, and an unresolved shell is fail-closed", () => {
    expect(canManageDevicesFor("desktop")).toBe(false);
    expect(canManageDevicesFor("ios")).toBe(false);
    expect(canManageDevicesFor("android")).toBe(false);
    expect(canManageDevicesFor("unsupported")).toBe(false);
  });
});

describe("sessions capability", () => {
  test("every supported realm offers the session list", () => {
    expect(canManageSessionsFor("web")).toBe(true);
    expect(canManageSessionsFor("desktop")).toBe(true);
    expect(canManageSessionsFor("ios")).toBe(true);
    expect(canManageSessionsFor("android")).toBe(true);
  });

  test("an unresolved shell is fail-closed", () => {
    expect(canManageSessionsFor("unsupported")).toBe(false);
  });
});

function detection(overrides: Partial<PlatformDetection>): PlatformDetection {
  return {
    isTauriMobile: () => false,
    isTauriDesktop: () => false,
    isIOS: () => false,
    isAndroid: () => false,
    isNativeWebview: () => false,
    ...overrides
  };
}

describe("device actions", () => {
  test("the two phone realms get the native port", () => {
    expect(
      createPlatform(detection({ isTauriMobile: () => true, isIOS: () => true })).deviceActions
    ).toBe(nativeDeviceActionsPort);
    expect(
      createPlatform(detection({ isTauriMobile: () => true, isAndroid: () => true })).deviceActions
    ).toBe(nativeDeviceActionsPort);
  });

  test("web, desktop and an unresolved shell fail closed", async () => {
    for (const platform of [
      createPlatform(detection({})),
      createPlatform(detection({ isTauriDesktop: () => true })),
      createPlatform(detection({ isNativeWebview: () => true }))
    ]) {
      expect(platform.deviceActions).toBe(unavailableDeviceActionsPort);
      for (const call of [
        () => platform.deviceActions.readStatus(),
        () => platform.deviceActions.writeClipboard("text"),
        () => platform.deviceActions.setAlarm({ hour: 7, minute: 0 })
      ]) {
        let caught: unknown = null;
        try {
          await call();
        } catch (error) {
          caught = error;
        }
        expect(caught).toBeInstanceOf(DeviceActionError);
        expect((caught as DeviceActionError).code).toBe("unavailable");
      }
    }
  });

  test("only a phone realm offers an entry point", () => {
    expect(hasDeviceActionsFor("ios")).toBe(true);
    expect(hasDeviceActionsFor("android")).toBe(true);
    expect(hasDeviceActionsFor("web")).toBe(false);
    expect(hasDeviceActionsFor("desktop")).toBe(false);
    expect(hasDeviceActionsFor("unsupported")).toBe(false);
  });
});
