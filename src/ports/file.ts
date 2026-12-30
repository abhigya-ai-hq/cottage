/**
 * The file surface. A feature builds a file and asks the realm to deliver it;
 * the realm chooses the mechanism.
 *
 * Every supported realm can reach this port: a browser download, a native save
 * dialog, or an iOS share sheet. The states are the same everywhere, and the
 * copy that names them lives in the feature, not in an adapter.
 */

/** One file the user asked to keep. Chunks are joined only by the adapter. */
export interface FilePayload {
  readonly fileName: string;
  readonly mime: string;
  readonly parts: readonly string[];
}

/**
 * What the platform actually did.
 *
 * - `saved` — the bytes are on disk; a native dialog confirmed the write.
 * - `shared` — the user completed a share activity (including Copy to the
 *   pasteboard); a share sheet confirmed the hand-off. The app's own temporary
 *   copy may outlive the sheet and is cleaned up later.
 * - `requested` — a browser download was dispatched. No browser reports
 *   completion, so this is never presented as a save.
 * - `cancelled` — the user dismissed the save or share surface.
 * - `failed` — the save or share did not finish. `reason` is fixed,
 *   user-facing copy. A failure after a share sheet was presented may leave
 *   partial bytes at a destination, so callers must not claim that nothing was
 *   written in that case.
 */
export type FileSaveOutcome =
  | { readonly status: "saved" }
  | { readonly status: "shared" }
  | { readonly status: "requested" }
  | { readonly status: "cancelled" }
  | { readonly status: "failed"; readonly reason: string };

/**
 * The save/share port. One method: a feature never asks which realm it is on,
 * and an adapter never changes the state model.
 */
export interface FilePort {
  save(file: FilePayload): Promise<FileSaveOutcome>;
}
