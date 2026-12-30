/**
 * Whether the system Back gesture belongs to the app rather than a browser.
 *
 * Android inside Tauri has no browser chrome: `AppPlugin.kt` finishes the
 * activity when no `back-button` listener owns the press. The listener
 * (`src/platform/nativeBack.ts`) closes the top surface from the app's own
 * stack and exits only when nothing is open. Detection throws before
 * `waitForPlatform` has run; a process that cannot answer does not own Back.
 */

import { isAndroid, isTauriMobile } from "@/utils/platform";

export function ownsSystemBackGesture(): boolean {
  try {
    return isTauriMobile() && isAndroid();
  } catch {
    return false;
  }
}
