/**
 * Native folder picking through the Tauri dialog plugin.
 *
 * The webview calls the plugin's own command over the platform invoke seam
 * rather than the plugin's JavaScript wrapper. Both send the same arguments and
 * receive the same reply; the seam is what the rest of this build already uses,
 * and it keeps the native plugin as the only piece that has to be present.
 *
 * The reply is one path, or null when the chooser was cancelled. Anything else
 * — a list, a boolean, a number — reads as no choice rather than becoming a
 * folder no one selected.
 */

import type { Invoke } from "@/platform/invoke";
import type { FolderPickerPort } from "@/ports/folderPicker";

export const NATIVE_FOLDER_PICKER_COMMAND = "plugin:dialog|open";

/** One directory, never multiple: a project has exactly one workspace root. */
const PICK_OPTIONS = { directory: true, multiple: false } as const;

/** The chosen directory, or null for a cancellation and every other reply. */
export function parseFolderChoice(value: unknown): string | null {
  if (typeof value !== "string") return null;
  return value.trim() === "" ? null : value;
}

export function createNativeFolderPicker(invoke: Invoke): FolderPickerPort {
  return {
    async pick(): Promise<string | null> {
      return parseFolderChoice(
        await invoke(NATIVE_FOLDER_PICKER_COMMAND, { options: PICK_OPTIONS })
      );
    }
  };
}
