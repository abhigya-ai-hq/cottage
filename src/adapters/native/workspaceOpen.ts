/**
 * Opening and revealing workspace paths through host-side Rust commands.
 *
 * The renderer never gets a broad opener scope. The Tauri commands canonicalise
 * the path and require it to sit under an app-managed workspace directory or a
 * folder the native picker approved in this process. On mobile, `pickDocument`
 * asks the system document picker and registers its result with the host;
 * `open` passes a content URI to the picker-URI command, which accepts only the
 * URI granted by the current system picker result.
 */

import type { Invoke } from "@/platform/invoke";
import { defaultInvoke } from "@/platform/invoke";
import type { WorkspaceOpenPort } from "@/ports/workspaceOpen";

export const OPEN_EXTERNAL_PATH_COMMAND = "open_external_path";
export const REVEAL_ITEM_COMMAND = "reveal_item";
export const PICK_DOCUMENT_URI_COMMAND = "pick_document_uri";
export const OPEN_PICKED_URI_COMMAND = "open_picked_uri";

export type WorkspaceOpenMode = "desktop" | "mobile";

/** A trimmed, non-empty path, or a refusal before any OS hand-off. */
function requirePath(path: string): string {
  const trimmed = path.trim();
  if (trimmed === "") throw new Error("The workspace path is missing.");
  return trimmed;
}

export function createNativeWorkspaceOpen(
  invoke: Invoke = defaultInvoke,
  mode: WorkspaceOpenMode = "desktop"
): WorkspaceOpenPort {
  const open: WorkspaceOpenPort = {
    async open(path: string): Promise<void> {
      const value = requirePath(path);
      if (mode === "mobile") {
        await invoke(OPEN_PICKED_URI_COMMAND, { uri: value });
        return;
      }
      await invoke(OPEN_EXTERNAL_PATH_COMMAND, { path: value });
    },
    async reveal(path: string): Promise<void> {
      const value = requirePath(path);
      if (mode === "mobile") {
        throw new Error("Showing in folder is not available on this device.");
      }
      await invoke(REVEAL_ITEM_COMMAND, { path: value });
    }
  };
  if (mode === "mobile") {
    open.pickDocument = async (): Promise<string | null> => {
      const selected = await invoke(PICK_DOCUMENT_URI_COMMAND, {});
      if (typeof selected !== "string" || selected.trim() === "") return null;
      return selected;
    };
  }
  return open;
}
