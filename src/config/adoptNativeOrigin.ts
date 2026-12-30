import { adoptAppOrigin } from "./domains";

/** Reads the origin Rust compiled into the native shell. */
export type NativeOriginInvoke = (command: "m1_web_origin") => Promise<string>;

/**
 * Adopts the service origin the native shell reports, so the webview's M1
 * clients and the Rust auth client cannot point at different deployments.
 *
 * A rejected invoke or an unusable value returns false; the caller must fail
 * closed. Rust pins a bare origin, but this stays defensive because the value
 * crosses IPC.
 */
export async function resolveNativeAppOrigin(invoke: NativeOriginInvoke): Promise<boolean> {
  let origin: unknown = null;
  try {
    origin = await invoke("m1_web_origin");
  } catch {
    origin = null;
  }
  return adoptAppOrigin(origin);
}
