import { expect, test } from "bun:test";
import {
  isAddDeviceAvailable,
  registerAddDeviceOpener,
  requestAddDevice,
  subscribeAddDeviceAvailability
} from "./addDeviceEntry";

test("the approving screen is available only while a composition root registers it", () => {
  const opened: Array<HTMLElement | null> = [];
  const availability: boolean[] = [];
  const unsubscribe = subscribeAddDeviceAvailability(() =>
    availability.push(isAddDeviceAvailable())
  );

  expect(isAddDeviceAvailable()).toBe(false);
  requestAddDevice();
  expect(opened).toEqual([]);

  const unregister = registerAddDeviceOpener((target) => opened.push(target));
  expect(isAddDeviceAvailable()).toBe(true);
  expect(availability).toEqual([true]);

  const returnTarget = { isConnected: true } as unknown as HTMLElement;
  requestAddDevice(returnTarget);
  expect(opened).toEqual([returnTarget]);

  unregister();
  expect(isAddDeviceAvailable()).toBe(false);
  expect(availability).toEqual([true, false]);

  requestAddDevice(returnTarget);
  expect(opened).toEqual([returnTarget]);

  unsubscribe();
});
