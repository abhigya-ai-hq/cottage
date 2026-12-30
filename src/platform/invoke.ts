/**
 * The one way a realm adapter reaches a Tauri command.
 *
 * Adapters own their command and their result; this module only keeps the
 * call shape in one place so two mechanisms cannot drift into two copies.
 */

/** How an adapter reaches a Tauri command. Tests pass a deterministic double. */
export type Invoke = (command: string, args: Record<string, unknown>) => Promise<unknown>;

export const defaultInvoke: Invoke = async (command, args) => {
  // Loaded only in a native build: the web bundle never ships the Tauri API.
  const api = await import("@tauri-apps/api/core");
  return api.invoke(command, args);
};
