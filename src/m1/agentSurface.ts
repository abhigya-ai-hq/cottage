/**
 * What a realm hands the agent.
 *
 * The runtime, its provider and its tool policy compile into every native
 * shell, so the composer toggle, the trace and the live subscription are the
 * same on a phone as on the desk. Two things still differ by realm, and both
 * are decided once here: whether there is an agent at all, and which device
 * tools the phone passes to `agent_start`.
 */

import type { Realm } from "@/platform/capabilities";
import type { DeviceToolSpec } from "@/ports/deviceActionTools";
import { deviceActionGroupsFor } from "./device/deviceActionHost";

/** The realms that run the agent: every native shell, never the browser. */
export type AgentRealm = Exclude<Realm, "web">;

/** The agent's realm, or null where no runtime runs. */
export function agentRealmFor(realm: Realm | null): AgentRealm | null {
  return realm === null || realm === "web" ? null : realm;
}

/**
 * Whether this shell offers SSH remote hosts. Only the desktop shell has the
 * SSH config, the system `ssh` binary and the bundled remote helper; the
 * browser and phone shells build no remote commands.
 */
export function supportsRemoteHosts(realm: Realm | null): boolean {
  return realm === "desktop";
}

/**
 * The device tools this realm hands `agent_start`. A phone passes the tools it
 * can reach, resolved by the capability matrix; the desk and the browser pass
 * none, because a desktop session gains nothing from the phone's manifest.
 */
export function deviceToolsForAgent(realm: Realm | null): readonly DeviceToolSpec[] | undefined {
  if (realm === null || realm === "web" || realm === "desktop") return undefined;
  return deviceActionGroupsFor(realm).flatMap((group) => group.tools);
}
