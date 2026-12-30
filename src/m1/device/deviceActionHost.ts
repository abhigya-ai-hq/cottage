/**
 * What a surface needs to offer device actions, and which of them this phone
 * can actually reach.
 *
 * The capability matrix is the contract: a row that is `absent` on this realm
 * is not listed, so an iPhone does not offer a UPI payment it has no mechanism
 * for. A `limited` row is listed and may still refuse at run time — iOS has no
 * public volume control — and the sheet says so without blaming the reader.
 */

import { capabilityFor, type Realm } from "@/platform/capabilities";
import { DEVICE_TOOLS, type DeviceToolSpec } from "@/ports/deviceActionTools";
import type { DeviceActionsPort } from "@/ports/deviceActions";
import { DEVICE_TOOL_GROUPS } from "./deviceActionPresentation";

/** The port plus the realm it was resolved for. */
export interface M1DeviceActions {
  readonly port: DeviceActionsPort;
  readonly realm: Realm;
}

/** One group of the picker, resolved to tools this realm can reach. */
export interface DeviceActionGroup {
  readonly title: string;
  readonly tools: readonly DeviceToolSpec[];
}

const BY_ID = new Map(DEVICE_TOOLS.map((tool) => [tool.id, tool]));

/**
 * Tools whose capability row allows them but whose OS mechanism does not exist.
 * `device.control` is `limited` on iOS: the torch and the screen brightness are
 * there, the system volume is not (`docs/device-actions.md`). A row that can
 * only end in "not available" is not offered.
 */
const TOOL_EXCLUSIONS: Readonly<Partial<Record<string, readonly Realm[]>>> = {
  volume_set: ["ios"]
};

function toolIsReachable(tool: DeviceToolSpec, realm: Realm): boolean {
  const excluded = TOOL_EXCLUSIONS[tool.id];
  return excluded === undefined || !excluded.includes(realm);
}

/**
 * The groups this realm lists, in the order the presentation fixes. A capability
 * row that is `absent` removes its group; a tool the OS has no mechanism for is
 * removed on its own, and a group left empty goes with it.
 */
export function deviceActionGroupsFor(realm: Realm): readonly DeviceActionGroup[] {
  return DEVICE_TOOL_GROUPS.flatMap((group) => {
    if (capabilityFor(group.feature, realm).state === "absent") return [];
    const tools = group.toolIds.flatMap((id) => {
      const tool = BY_ID.get(id);
      return tool === undefined || !toolIsReachable(tool, realm) ? [] : [tool];
    });
    return tools.length === 0 ? [] : [{ title: group.title, tools }];
  });
}

/** The tool with this id, or undefined for an id that is not in the manifest. */
export function deviceToolById(id: string): DeviceToolSpec | undefined {
  return BY_ID.get(id as DeviceToolSpec["id"]);
}
