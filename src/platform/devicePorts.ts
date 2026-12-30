/**
 * Device-action mechanisms, one per realm.
 *
 * The phone shells call the one `device_action` command; a realm without that
 * command gets a port that rejects every method with `unavailable`. That is the
 * same answer the capability matrix gives — every `device.*` row is `absent` on
 * web and desktop — so a surface renders one unavailable state instead of two
 * that drift apart.
 */

import { createDeviceActionsPort } from "@/adapters/native/deviceActions";
import { DeviceActionError, type DeviceActionsPort } from "@/ports/deviceActions";

/** The one line a fail-closed port carries. Diagnostics only; never shown. */
export const DEVICE_ACTIONS_UNAVAILABLE = "Device actions aren't available on this device.";

/**
 * A realm with no device-action mechanism. It never resolves: a silent `false`
 * would let a feature report an action the phone never took.
 */
export function createUnavailableDeviceActionsPort(): DeviceActionsPort {
  const fail = () =>
    Promise.reject(new DeviceActionError("unavailable", DEVICE_ACTIONS_UNAVAILABLE));

  return {
    setAlarm: fail,
    startTimer: fail,
    placeCall: fail,
    composeMessage: fail,
    composeEmail: fail,
    findContacts: fail,
    createEvent: fail,
    readAgenda: fail,
    navigate: fail,
    shareText: fail,
    readClipboard: fail,
    writeClipboard: fail,
    setFlashlight: fail,
    setVolume: fail,
    setBrightness: fail,
    readStatus: fail,
    readTime: fail,
    readLocation: fail,
    saveNote: fail,
    listNotes: fail,
    payWithUpi: fail
  };
}

/** The command exists only on the two phone shells. */
export const nativeDeviceActionsPort: DeviceActionsPort = createDeviceActionsPort();

/** Web, desktop, and an unresolved shell all fail closed. */
export const unavailableDeviceActionsPort: DeviceActionsPort = createUnavailableDeviceActionsPort();
