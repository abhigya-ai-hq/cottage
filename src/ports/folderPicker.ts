/**
 * Asking the person for one folder.
 *
 * A project keeps its folder per device, so the value has to come from the
 * device: a browser has no directory chooser and no agent workspace to point
 * it at, and this port is the seam where the native shell answers instead.
 *
 * `pick` resolves to the chosen directory, or null when the chooser was
 * cancelled. A chooser that cannot open rejects, so the caller can say the
 * folder was not chosen rather than read a cancelled dialog as a refusal.
 */

export interface FolderPickerPort {
  pick(): Promise<string | null>;
}
