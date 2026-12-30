/**
 * Opening a workspace file, or showing it in the system file manager.
 *
 * The shell hands a path to the operating system; the webview never runs a
 * command, builds a shell string, or reads the file. Both actions take the
 * exact path the workspace listing reported, so a name with spaces or quotes
 * cannot become something else on the way.
 *
 * A browser has no workspace to open, so no realm other than native implements
 * this port. On Android the opener also asks the system document picker for
 * one URI, which is the only content URI the host will open.
 */

export interface WorkspaceOpenPort {
  /** Opens a file or directory with its default application. */
  open(path: string): Promise<void>;
  /** Shows the item in the platform's file manager. */
  reveal(path: string): Promise<void>;
  /**
   * Asks the system document picker for one file, returning its URI or null
   * when the person cancels. Present only where the realm has a picker path.
   */
  pickDocument?(): Promise<string | null>;
}
