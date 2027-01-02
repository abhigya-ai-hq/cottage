import { expect, test } from "bun:test";
import { openDevices, registerDevicesOpener } from "./devicesEntry";

test("the Devices destination opens only while a shell registers it", () => {
  let opened = 0;

  openDevices();
  expect(opened).toBe(0);

  const unregister = registerDevicesOpener(() => {
    opened += 1;
  });
  openDevices();
  expect(opened).toBe(1);

  unregister();
  openDevices();
  expect(opened).toBe(1);
});

test("the last registered Devices opener wins until it unregisters", () => {
  let first = 0;
  let second = 0;
  const unregisterFirst = registerDevicesOpener(() => {
    first += 1;
  });
  const unregisterSecond = registerDevicesOpener(() => {
    second += 1;
  });

  openDevices();
  expect([first, second]).toEqual([0, 1]);

  // An older registration cleaning up must not clear the active opener.
  unregisterFirst();
  openDevices();
  expect([first, second]).toEqual([0, 2]);

  unregisterSecond();
  openDevices();
  expect([first, second]).toEqual([0, 2]);
});
