/**
 * File-save mechanisms, one per supported realm.
 *
 * These are adapters: they own *how* a file reaches the user, never what the
 * feature says about it. A browser can only request a download, a native save
 * surface (the desktop dialog or the Android document picker) can confirm a
 * write, and the iOS share sheet can confirm a hand-off.
 */

import type { FilePayload, FilePort } from "@/ports/file";
import { defaultInvoke, type Invoke } from "./invoke";

/**
 * Fixed copy for the native commands' stable error codes. The adapters never
 * surface a path, a filename, or an error object from the shell.
 */
const NATIVE_FAILURES: Record<string, string> = {
  "too-large": "The file is too large to save.",
  "dialog-open": "Another save dialog is already open.",
  "share-open": "Another share sheet is already open.",
  "no-window": "There was no window to share from.",
  empty: "There was nothing to write.",
  "invalid-name": "That file name isn't allowed.",
  "write-failed": "The file couldn't be written.",
  "share-failed": "The share didn't finish. Check the destination.",
  "save-unknown": "The save may still finish. Check the destination."
};

const NATIVE_FAILURE_FALLBACK = "The file couldn't be saved.";

function nativeFailure(error: unknown): string {
  const code = typeof error === "string" ? error : "";
  return NATIVE_FAILURES[code] ?? NATIVE_FAILURE_FALLBACK;
}

function fileText(file: FilePayload): string {
  return file.parts.join("");
}

/**
 * Ask the browser for a download. Returns whether the request was dispatched:
 * no browser reports completion, so `true` here is "requested", never "saved".
 */
export function downloadInBrowser(file: FilePayload): boolean {
  if (
    typeof document === "undefined" ||
    typeof URL === "undefined" ||
    typeof URL.createObjectURL !== "function"
  ) {
    return false;
  }

  let url: string;
  try {
    // The parts go straight into the Blob: no joined copy of a large archive.
    url = URL.createObjectURL(new Blob([...file.parts], { type: file.mime }));
  } catch {
    return false;
  }

  const anchor = document.createElement("a");
  try {
    anchor.href = url;
    anchor.download = file.fileName;
    anchor.rel = "noopener";
    document.body.append(anchor);
    anchor.click();
  } catch {
    URL.revokeObjectURL(url);
    return false;
  } finally {
    // A click that throws still takes the node out of the document, so a
    // refused download does not leave an anchor behind. Removing a node that
    // was never appended is a no-op.
    anchor.remove();
  }
  // Let the browser consume the Blob before releasing its URL.
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  return true;
}

export interface WebFilePortOptions {
  /** Test seam: stand in for the browser download. */
  readonly startDownload?: (file: FilePayload) => boolean;
}

/** The browser can only dispatch a download; the browser owns the rest. */
export function createWebFilePort(options: WebFilePortOptions = {}): FilePort {
  const startDownload = options.startDownload ?? downloadInBrowser;

  return {
    async save(file) {
      return startDownload(file)
        ? { status: "requested" }
        : { status: "failed", reason: "The browser blocked the download." };
    }
  };
}

export interface NativeFilePortOptions {
  /** Test seam: stand in for the Tauri command. */
  readonly invoke?: Invoke;
}

/**
 * The desktop save dialog. The command opens the dialog and resolves `true`
 * only after the bytes are on disk, so a dismissed dialog is `cancelled` and an
 * unwritable destination is never presented as a save.
 */
export function createDesktopFilePort(options: NativeFilePortOptions = {}): FilePort {
  const invoke = options.invoke ?? defaultInvoke;

  return {
    async save(file) {
      try {
        const saved = await invoke("save_export", {
          fileName: file.fileName,
          contents: fileText(file)
        });
        return saved === true ? { status: "saved" } : { status: "cancelled" };
      } catch (error) {
        return { status: "failed", reason: nativeFailure(error) };
      }
    }
  };
}

/**
 * The iOS share sheet. The command writes the payload into the app's own cache,
 * presents the system sheet, and resolves `true` only when the user completes
 * an activity. A normal completion (shared or cancelled) leaves the per-share
 * directory for the asynchronous destination; failures before presentation
 * remove it; stale directories are swept after one hour by the next share or
 * app launch.
 */
export function createIosFilePort(options: NativeFilePortOptions = {}): FilePort {
  const invoke = options.invoke ?? defaultInvoke;

  return {
    async save(file) {
      try {
        const shared = await invoke("share_export", {
          fileName: file.fileName,
          contents: fileText(file)
        });
        return shared === true ? { status: "shared" } : { status: "cancelled" };
      } catch (error) {
        return { status: "failed", reason: nativeFailure(error) };
      }
    }
  };
}

/**
 * The Android document picker. It runs the same `save_export` command as the
 * desktop dialog, and resolves `true` only after the bytes are written to the
 * destination the user chose. That is a save, not a share, so the outcome is
 * `saved`.
 */
export function createAndroidFilePort(options: NativeFilePortOptions = {}): FilePort {
  return createDesktopFilePort(options);
}

/**
 * A port for a realm with no save mechanism. It never pretends a file moved;
 * the caller sees the same failed state as any other refusal.
 */
export function createNullFilePort(reason: string): FilePort {
  return {
    async save() {
      return { status: "failed", reason };
    }
  };
}

/** Stateless adapters; one instance is enough per realm. */
export const webFilePort: FilePort = createWebFilePort();
export const desktopFilePort: FilePort = createDesktopFilePort();
export const iosFilePort: FilePort = createIosFilePort();
export const androidFilePort: FilePort = createAndroidFilePort();
export const nullFilePort: FilePort = createNullFilePort("Saving isn't available on this device.");
