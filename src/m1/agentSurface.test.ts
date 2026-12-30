/**
 * The realm rule behind the agent prop: which shells run it, and which device
 * tools each one hands `agent_start`.
 *
 * The fake invoke is the same seam `agentClient.test.ts` uses, so the payload
 * asserted here is the one the runtime would receive, not a copy of it.
 */

import { expect, test } from "bun:test";
import type { Invoke } from "../platform/invoke";
import { createAgentCommands } from "./agentCommands";
import type { AgentStartInfo } from "./agentClient";
import { agentRealmFor, deviceToolsForAgent, supportsRemoteHosts } from "./agentSurface";

const PROXY = "https://proxy.example/";

const START_INFO: AgentStartInfo = {
  conversationId: "conversation",
  sessionId: "ses_test",
  workspace: "/tmp/agent-workspaces/conversation",
  tools: ["read", "write"],
  model: "gpt-oss-120b"
};

type Call = { command: string; args: Record<string, unknown> };

/** An empty, readable pin store: seeding has nothing to send. */
class MemoryStorage {
  private readonly values = new Map<string, string>();

  get length(): number {
    return this.values.size;
  }

  key(index: number): string | null {
    return [...this.values.keys()][index] ?? null;
  }

  getItem(key: string): string | null {
    return this.values.get(key) ?? null;
  }

  setItem(key: string, value: string): void {
    this.values.set(key, value);
  }
}

function recorder(): { calls: Call[]; invoke: Invoke } {
  const calls: Call[] = [];
  const invoke: Invoke = async (command, args) => {
    calls.push({ command, args });
    return command === "agent_start" ? START_INFO : undefined;
  };
  return { calls, invoke };
}

function toolIds(realm: "ios" | "android" | "desktop" | "web"): string[] {
  return (deviceToolsForAgent(realm) ?? []).map((tool) => tool.id);
}

test("the browser runs no agent and no shell hands tools without a phone", () => {
  expect(agentRealmFor(null)).toBeNull();
  expect(agentRealmFor("web")).toBeNull();
  expect(agentRealmFor("desktop")).toBe("desktop");
  expect(agentRealmFor("ios")).toBe("ios");
  expect(agentRealmFor("android")).toBe("android");

  // The desktop session gains nothing from the phone's manifest, and the
  // browser has neither a session nor a tool list.
  expect(deviceToolsForAgent(null)).toBeUndefined();
  expect(deviceToolsForAgent("web")).toBeUndefined();
  expect(deviceToolsForAgent("desktop")).toBeUndefined();
});

test("only the desktop shell offers SSH remote hosts", () => {
  expect(supportsRemoteHosts(null)).toBe(false);
  expect(supportsRemoteHosts("web")).toBe(false);
  expect(supportsRemoteHosts("ios")).toBe(false);
  expect(supportsRemoteHosts("android")).toBe(false);
  expect(supportsRemoteHosts("desktop")).toBe(true);
});

test("iOS drops the tool its platform cannot reach, Android keeps it", () => {
  const ios = toolIds("ios");
  expect(ios).not.toContain("volume_set");
  expect(ios).toContain("flashlight_set");
  expect(ios.length).toBeGreaterThan(0);

  expect(toolIds("android")).toContain("volume_set");
});

test("agent_start carries the phone's tools and none from the desk", async () => {
  const { calls, invoke } = recorder();
  const commands = createAgentCommands({
    invoke,
    storage: new MemoryStorage(),
    proxyUrl: PROXY
  });

  // A phone passes no workspace root: the folder is a desktop choice.
  await commands.start("conversation", {
    deviceTools: deviceToolsForAgent("ios"),
    workspaceRoot: null
  });
  await commands.start("conversation", {
    deviceTools: deviceToolsForAgent("android"),
    workspaceRoot: null
  });
  await commands.start("conversation", {
    deviceTools: deviceToolsForAgent("desktop"),
    workspaceRoot: "/Projects/pilot-renewal"
  });

  expect(calls.map((call) => call.command)).toEqual(["agent_start", "agent_start", "agent_start"]);

  const payloadIds = (index: number): string[] => {
    const payload = calls[index]?.args.deviceTools;
    if (!Array.isArray(payload)) throw new Error("agent_start carried no device tools");
    return payload.map((tool: { id: string }) => tool.id);
  };

  expect(payloadIds(0)).not.toContain("volume_set");
  expect(payloadIds(0).length).toBeGreaterThan(0);
  expect(payloadIds(1)).toContain("volume_set");
  expect(calls[0]!.args).not.toHaveProperty("workspaceRoot");
  expect(calls[1]!.args).not.toHaveProperty("workspaceRoot");
  expect(calls[2]!.args).not.toHaveProperty("deviceTools");
  expect(calls[2]!.args.workspaceRoot).toBe("/Projects/pilot-renewal");
});

test("the allow list commands carry only their own arguments", async () => {
  const calls: Call[] = [];
  const invoke: Invoke = async (command, args) => {
    calls.push({ command, args: args ?? {} });
    return command === "agent_grants" ? ["message_compose"] : undefined;
  };
  const commands = createAgentCommands({
    invoke,
    storage: new MemoryStorage(),
    proxyUrl: PROXY
  });

  expect(await commands.grants()).toEqual(["message_compose"]);
  await commands.grantAdd("message_compose");
  await commands.grantRemove("message_compose");
  await commands.grantsClear();

  expect(calls.map((call) => call.command)).toEqual([
    "agent_grants",
    "agent_grant_add",
    "agent_grant_remove",
    "agent_grants_clear"
  ]);
  expect(calls[1]!.args).toEqual({ tool: "message_compose" });
  expect(calls[2]!.args).toEqual({ tool: "message_compose" });
  expect(calls[3]!.args).toEqual({});

  // A blank tool never reaches IPC.
  await expect(commands.grantAdd(" ")).rejects.toThrow("The tool name is missing.");
  await expect(commands.grantRemove("")).rejects.toThrow("The tool name is missing.");
  expect(calls).toHaveLength(4);
});
