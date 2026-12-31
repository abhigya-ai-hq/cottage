import { expect, test } from "bun:test";
import type { Invoke } from "../platform/invoke";
import { DEVICE_TOOLS } from "../ports/deviceActionTools";
import { createAgentClient, type AgentStartInfo } from "./agentClient";
import { trustPinKey, writeTrustPin } from "./trustPin";

const HOST = "inference.tinfoil.sh";
const OTHER_HOST = "router.example.test";
const DIGEST = "ab".repeat(32);
const OTHER_DIGEST = "cd".repeat(32);
const NOW = new Date("2026-11-30T12:00:00.000Z");
const PROXY = "https://proxy.example/";

const START_INFO: AgentStartInfo = {
  conversationId: "conversation",
  sessionId: "ses_test",
  workspace: "/tmp/agent-workspaces/conversation",
  tools: ["read", "write"],
  model: "gpt-oss-120b"
};

class MemoryStorage {
  readonly values = new Map<string, string>();
  failReadForKey: string | null = null;

  get length(): number {
    return this.values.size;
  }

  key(index: number): string | null {
    return [...this.values.keys()][index] ?? null;
  }

  getItem(key: string): string | null {
    if (key === this.failReadForKey) throw new Error("storage read failed");
    return this.values.get(key) ?? null;
  }

  setItem(key: string, value: string): void {
    this.values.set(key, value);
  }
}

type Call = { command: string; args: Record<string, unknown> };

function recorder(answer: (command: string) => unknown = () => START_INFO): {
  calls: Call[];
  invoke: Invoke;
} {
  const calls: Call[] = [];
  const invoke: Invoke = async (command, args) => {
    calls.push({ command, args });
    return answer(command);
  };
  return { calls, invoke };
}

function pinnedStorage(): MemoryStorage {
  const storage = new MemoryStorage();
  writeTrustPin(storage, HOST, DIGEST, NOW);
  return storage;
}

test("start seeds the accepted pins before it starts the agent", async () => {
  const { calls, invoke } = recorder();
  const client = createAgentClient({ invoke, storage: pinnedStorage(), proxyUrl: PROXY });

  const info = await client.start("conversation");

  expect(calls.map((call) => call.command)).toEqual([
    "agent_import_legacy_pins",
    "agent_legacy_import_complete",
    "agent_seed_pin",
    "agent_start"
  ]);
  expect(calls[0]!.args).toEqual({ pins: [], proxyUrl: PROXY });
  expect(calls[2]!.args).toEqual({ host: HOST, digest: DIGEST, proxyUrl: PROXY });
  expect(calls[3]!.args).toEqual({ conversationId: "conversation", proxyUrl: PROXY });
  expect(info).toEqual(START_INFO);
});

test("a phone sends the device-tool manifest into the start call", async () => {
  const { calls, invoke } = recorder();
  const client = createAgentClient({ invoke, storage: new MemoryStorage(), proxyUrl: PROXY });

  await client.start("conversation", { deviceTools: DEVICE_TOOLS });

  expect(calls.map((call) => call.command)).toEqual([
    "agent_import_legacy_pins",
    "agent_legacy_import_complete",
    "agent_start"
  ]);
  expect(calls[2]!.args.deviceTools).toEqual(DEVICE_TOOLS);
});

test("desktop sends no manifest and gains no device tools", async () => {
  const { calls, invoke } = recorder();
  const client = createAgentClient({ invoke, storage: new MemoryStorage(), proxyUrl: PROXY });

  await client.start("conversation");

  expect(calls[2]!.args).toEqual({ conversationId: "conversation", proxyUrl: PROXY });
  expect(calls[2]!.args).not.toHaveProperty("deviceTools");
});

test("an empty manifest is left out rather than sent", async () => {
  const { calls, invoke } = recorder();
  const client = createAgentClient({ invoke, storage: new MemoryStorage(), proxyUrl: PROXY });

  await client.start("conversation", { deviceTools: [] });

  expect(calls[2]!.args).not.toHaveProperty("deviceTools");
});

test("a chosen project folder travels as the workspace root", async () => {
  const { calls, invoke } = recorder();
  const client = createAgentClient({ invoke, storage: new MemoryStorage(), proxyUrl: PROXY });

  await client.start("conversation", { workspaceRoot: " /Users/reader/Projects/Pilot " });

  expect(calls[2]!.args.workspaceRoot).toBe("/Users/reader/Projects/Pilot");
});

test("no folder, a blank folder, or a null folder sends no root", async () => {
  const { calls, invoke } = recorder();
  const client = createAgentClient({ invoke, storage: new MemoryStorage(), proxyUrl: PROXY });

  await client.start("conversation");
  await client.start("conversation", { deviceTools: [], workspaceRoot: "   " });
  await client.start("conversation", { workspaceRoot: null });

  for (const call of calls) expect(call.args).not.toHaveProperty("workspaceRoot");
});

test("a non-empty instruction block travels trimmed, and a blank one does not", async () => {
  const { calls, invoke } = recorder();
  const client = createAgentClient({ invoke, storage: new MemoryStorage(), proxyUrl: PROXY });

  await client.start("conversation", { instructions: "  App instructions:\nBe brief.  " });
  await client.start("conversation", { instructions: "   \n\t " });
  await client.start("conversation", { instructions: "" });

  expect(calls[2]!.args.instructions).toBe("App instructions:\nBe brief.");
  expect(calls[5]!.args).not.toHaveProperty("instructions");
  expect(calls[8]!.args).not.toHaveProperty("instructions");
});

test("the conversation's model and its effort travel into the start call", async () => {
  const { calls, invoke } = recorder();
  const client = createAgentClient({ invoke, storage: new MemoryStorage(), proxyUrl: PROXY });

  await client.start("conversation", {
    model: " glm-5-3 ",
    reasoning: true,
    reasoningEffort: "low",
    reasoningEfforts: ["high", "medium", "low"]
  });

  expect(calls[2]!.args.model).toBe("glm-5-3");
  expect(calls[2]!.args.reasoning).toBe(true);
  expect(calls[2]!.args.reasoningEffort).toBe("low");
  expect(calls[2]!.args.reasoningEfforts).toEqual(["high", "medium", "low"]);
});

test("a vision model starts with image input enabled", async () => {
  const { calls, invoke } = recorder();
  const client = createAgentClient({ invoke, storage: new MemoryStorage(), proxyUrl: PROXY });

  await client.start("conversation", { model: "deepseek-v4-1-flash", imageInput: true });
  await client.start("conversation", { model: "gpt-129b" });

  expect(calls[2]!.args.imageInput).toBe(true);
  expect(calls[5]!.args).not.toHaveProperty("imageInput");
});

test("a reasoning entry with no tiers still sends its effort and the flag", async () => {
  const { calls, invoke } = recorder();
  const client = createAgentClient({ invoke, storage: new MemoryStorage(), proxyUrl: PROXY });

  // The catalog says the entry reasons but names no tier, so the effort is the
  // only field that carries the choice; the flag says the effort may be sent.
  await client.start("conversation", {
    model: "tierless-model",
    reasoning: true,
    reasoningEffort: "none"
  });

  expect(calls[2]!.args).toEqual({
    conversationId: "conversation",
    proxyUrl: PROXY,
    model: "tierless-model",
    reasoning: true,
    reasoningEffort: "none"
  });
});

test("no model, no tiers and no effort send nothing, so the runtime keeps its default", async () => {
  const { calls, invoke } = recorder();
  const client = createAgentClient({ invoke, storage: new MemoryStorage(), proxyUrl: PROXY });

  await client.start("conversation");
  await client.start("conversation", { model: "  ", reasoningEfforts: [] });

  for (const call of calls) {
    expect(call.args).not.toHaveProperty("model");
    expect(call.args).not.toHaveProperty("reasoning");
    expect(call.args).not.toHaveProperty("reasoningEffort");
    expect(call.args).not.toHaveProperty("reasoningEfforts");
  }
});

test("every valid pin is seeded in storage order", async () => {
  const storage = new MemoryStorage();
  writeTrustPin(storage, HOST, DIGEST, NOW);
  writeTrustPin(storage, OTHER_HOST, OTHER_DIGEST, NOW);

  const { calls, invoke } = recorder();
  const client = createAgentClient({ invoke, storage, proxyUrl: PROXY });

  await client.seedPins();

  expect(calls).toEqual([
    { command: "agent_import_legacy_pins", args: { pins: [], proxyUrl: PROXY } },
    { command: "agent_legacy_import_complete", args: { proxyUrl: PROXY } },
    { command: "agent_seed_pin", args: { host: HOST, digest: DIGEST, proxyUrl: PROXY } },
    {
      command: "agent_seed_pin",
      args: { host: OTHER_HOST, digest: OTHER_DIGEST, proxyUrl: PROXY }
    }
  ]);
});

test("a failed seed rejects and the agent never starts", async () => {
  const { calls, invoke } = recorder(() => {
    throw new Error("agent-trust-pin-changed");
  });
  const client = createAgentClient({ invoke, storage: pinnedStorage(), proxyUrl: PROXY });

  await expect(client.start("conversation")).rejects.toThrow("agent-trust-pin-changed");
  expect(calls.map((call) => call.command)).toEqual(["agent_import_legacy_pins"]);
});

test("one proxy URL reaches both commands", async () => {
  const { calls, invoke } = recorder();
  const client = createAgentClient({ invoke, storage: pinnedStorage(), proxyUrl: PROXY });

  await client.start("conversation");

  for (const call of calls) expect(call.args.proxyUrl).toBe(PROXY);
});

test("no accepted pins still starts the agent", async () => {
  const { calls, invoke } = recorder();
  const client = createAgentClient({ invoke, storage: new MemoryStorage(), proxyUrl: PROXY });

  expect(await client.start("conversation")).toEqual(START_INFO);
  expect(calls.map((call) => call.command)).toEqual([
    "agent_import_legacy_pins",
    "agent_legacy_import_complete",
    "agent_start"
  ]);
});

test("a missing store fails closed before any invoke", async () => {
  const { calls, invoke } = recorder();
  const client = createAgentClient({ invoke, storage: null, proxyUrl: PROXY });

  await expect(client.seedPins()).rejects.toThrow("The saved trust pin could not be read.");
  await expect(client.start("conversation")).rejects.toThrow(
    "The saved trust pin could not be read."
  );
  expect(calls).toEqual([]);
});

test("a store that throws mid-loop seeds nothing and never starts", async () => {
  const storage = new MemoryStorage();
  writeTrustPin(storage, HOST, DIGEST, NOW);
  writeTrustPin(storage, OTHER_HOST, OTHER_DIGEST, NOW);
  // The first pin reads, the second throws: no partial set may be used.
  storage.failReadForKey = trustPinKey(OTHER_HOST);

  const { calls, invoke } = recorder();
  const client = createAgentClient({ invoke, storage, proxyUrl: PROXY });

  await expect(client.start("conversation")).rejects.toThrow(
    "The saved trust pin could not be read."
  );
  expect(calls).toEqual([]);
});

test("a malformed pin fails closed before any invoke", async () => {
  const storage = pinnedStorage();
  storage.setItem(trustPinKey(OTHER_HOST), "{not json");

  const { calls, invoke } = recorder();
  const client = createAgentClient({ invoke, storage, proxyUrl: PROXY });

  await expect(client.start("conversation")).rejects.toThrow(
    "The saved trust pin could not be read."
  );
  expect(calls).toEqual([]);
});

test("a record for another host fails closed before any invoke", async () => {
  const storage = new MemoryStorage();
  storage.setItem(
    trustPinKey(OTHER_HOST),
    JSON.stringify({ version: 1, host: HOST, digest: DIGEST, acceptedAt: NOW.toISOString() })
  );

  const { calls, invoke } = recorder();
  const client = createAgentClient({ invoke, storage, proxyUrl: PROXY });

  await expect(client.start("conversation")).rejects.toThrow(
    "The saved trust pin could not be read."
  );
  expect(calls).toEqual([]);
});

test("a duplicated pin key fails closed before any invoke", async () => {
  const pin = JSON.stringify({
    version: 1,
    host: HOST,
    digest: DIGEST,
    acceptedAt: NOW.toISOString()
  });
  const duplicated = {
    get length() {
      return 2;
    },
    key: () => trustPinKey(HOST),
    getItem: () => pin,
    setItem: () => {}
  };

  const { calls, invoke } = recorder();
  const client = createAgentClient({ invoke, storage: duplicated, proxyUrl: PROXY });

  await expect(client.start("conversation")).rejects.toThrow(
    "The saved trust pin could not be read."
  );
  expect(calls).toEqual([]);
});

test("an invalid start reply rejects", async () => {
  const invalid: unknown[] = [
    null,
    undefined,
    {},
    [],
    { conversationId: "", workspace: "/tmp/ws", tools: [], model: "gpt-oss-120b" },
    { conversationId: "c", workspace: "", tools: [], model: "gpt-oss-120b" },
    { conversationId: "c", workspace: "/tmp/ws", tools: [], model: "" },
    { conversationId: 1, workspace: "/tmp/ws", tools: [], model: "gpt-oss-120b" },
    // The session a start names is what binds the live turn to its events, so
    // a reply without one is not a start this client can use.
    { conversationId: "c", sessionId: "", workspace: "/tmp/ws", tools: [], model: "gpt-oss-120b" },
    { conversationId: "c", workspace: "/tmp/ws", tools: [], model: "gpt-oss-120b" },
    { conversationId: "c", sessionId: 7, workspace: "/tmp/ws", tools: [], model: "gpt-oss-120b" },
    { conversationId: "c", workspace: "/tmp/ws", tools: "read", model: "gpt-oss-120b" },
    { conversationId: "c", workspace: "/tmp/ws", tools: [1], model: "gpt-oss-120b" }
  ];

  for (const payload of invalid) {
    const { calls, invoke } = recorder(() => payload);
    const client = createAgentClient({ invoke, storage: new MemoryStorage(), proxyUrl: PROXY });

    await expect(client.start("c")).rejects.toThrow("The agent start reply was not valid.");
    expect(calls.map((call) => call.command)).toEqual([
      "agent_import_legacy_pins",
      "agent_legacy_import_complete",
      "agent_start"
    ]);
  }
});

test("a browser legacy core pin is imported rather than seeded as a core digest", async () => {
  const storage = new MemoryStorage();
  writeTrustPin(storage, "proxy.example", DIGEST, NOW);
  writeTrustPin(storage, OTHER_HOST, OTHER_DIGEST, NOW);
  const { calls, invoke } = recorder();
  const client = createAgentClient({ invoke, storage, proxyUrl: PROXY });

  await client.seedPins();

  expect(calls.map((call) => call.command)).toEqual([
    "agent_import_legacy_pins",
    "agent_legacy_import_complete",
    "agent_seed_pin"
  ]);
  expect(calls[0]!.args).toEqual({
    pins: [{ host: "proxy.example", digest: DIGEST }],
    proxyUrl: PROXY
  });
  expect(calls[1]!.args).toEqual({ proxyUrl: PROXY });
  expect(calls[2]!.args).toEqual({ host: OTHER_HOST, digest: OTHER_DIGEST, proxyUrl: PROXY });
});
