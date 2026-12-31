import { expect, test } from "bun:test";
import type { Invoke } from "../platform/invoke";
import { DEVICE_TOOLS } from "../ports/deviceActionTools";
import { createAgentCommands } from "./agentCommands";
import type { AgentStartInfo } from "./agentClient";
import { writeTrustPin } from "./trustPin";

const HOST = "inference.tinfoil.sh";
const DIGEST = "ab".repeat(32);
const NOW = new Date("2026-11-30T12:00:00.000Z");
const PROXY = "https://proxy.example/";

const START_INFO: AgentStartInfo = {
  conversationId: "conversation",
  sessionId: "ses_test",
  workspace: "/tmp/agent-workspaces/conversation",
  tools: ["read", "write"],
  model: "gpt-oss-120b"
};

const STATUS = {
  running: true,
  queued: false,
  consentRequired: false,
  model: "glm-5-3",
  effort: "low"
};

class MemoryStorage {
  readonly values = new Map<string, string>();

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

type Call = { command: string; args: Record<string, unknown> };

function recorder(answer: (command: string) => unknown = () => undefined): {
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

function answerWith(payload: Record<string, unknown>): (command: string) => unknown {
  return (command) => (command === "agent_start" ? START_INFO : payload);
}

function commandsFor(invoke: Invoke, storage: MemoryStorage | null = new MemoryStorage()) {
  return createAgentCommands({ invoke, storage, proxyUrl: PROXY });
}

test("prompt, cancel, stop, consent and permission reply send their exact names and keys", async () => {
  const { calls, invoke } = recorder();
  const commands = commandsFor(invoke);

  await commands.prompt("conversation", "list the notes");
  await commands.cancel("conversation");
  await commands.stop("conversation");
  await commands.consent("conversation", true);
  await commands.permissionReply("conversation", "request-1", false, false);

  expect(calls).toEqual([
    { command: "agent_prompt", args: { conversationId: "conversation", text: "list the notes" } },
    { command: "agent_cancel", args: { conversationId: "conversation" } },
    { command: "agent_stop", args: { conversationId: "conversation" } },
    { command: "agent_consent", args: { conversationId: "conversation", accepted: true } },
    {
      command: "agent_permission_reply",
      args: {
        conversationId: "conversation",
        requestId: "request-1",
        confirmed: false,
        remember: false
      }
    }
  ]);
});

test("a remembered permission sends remember true", async () => {
  const { calls, invoke } = recorder();
  const commands = commandsFor(invoke);

  await commands.permissionReply("conversation", "request-2", true, true);

  expect(calls).toEqual([
    {
      command: "agent_permission_reply",
      args: {
        conversationId: "conversation",
        requestId: "request-2",
        confirmed: true,
        remember: true
      }
    }
  ]);
});

test("status sends the conversation and returns the booleans and the session's own model", async () => {
  const { calls, invoke } = recorder(answerWith(STATUS));
  const commands = commandsFor(invoke);

  expect(await commands.status("conversation")).toEqual(STATUS);
  expect(calls).toEqual([{ command: "agent_status", args: { conversationId: "conversation" } }]);
});

test("an idle status names no model and no effort", async () => {
  const status = {
    running: false,
    queued: false,
    consentRequired: true,
    model: null,
    effort: null
  };
  const { invoke } = recorder(answerWith(status));
  const commands = commandsFor(invoke);

  expect(await commands.status("conversation")).toEqual(status);
});

test("a status reply that is not the promised shape throws instead of defaulting", async () => {
  const invalid: unknown[] = [
    null,
    undefined,
    [],
    "running",
    {},
    { running: true, queued: false },
    { running: "true", queued: false, consentRequired: false, model: null, effort: null },
    { running: true, queued: 0, consentRequired: false, model: null, effort: null },
    { running: true, queued: false, consentRequired: null, model: null, effort: null },
    { running: true, queued: false, consent_required: false, model: null, effort: null },
    // The session's own model and level are never guessed from a missing or
    // empty field: an empty name is a refusal, not "no model".
    { running: true, queued: false, consentRequired: false, effort: null },
    { running: true, queued: false, consentRequired: false, model: "", effort: null },
    { running: true, queued: false, consentRequired: false, model: null, effort: "" },
    { running: true, queued: false, consentRequired: false, model: 7, effort: null }
  ];

  for (const payload of invalid) {
    const { calls, invoke } = recorder(() => payload);
    const commands = commandsFor(invoke);

    await expect(commands.status("conversation")).rejects.toThrow(
      "The agent status reply was not valid."
    );
    expect(calls.map((call) => call.command)).toEqual(["agent_status"]);
  }
});

test("a grants reply that is not a list of names throws instead of listing it", async () => {
  const invalid: unknown[] = [
    null,
    undefined,
    "message_compose",
    {},
    [1],
    ["message_compose", null],
    ["message_compose", ["payment_upi"]]
  ];

  for (const payload of invalid) {
    const { calls, invoke } = recorder(() => payload);
    const commands = commandsFor(invoke);

    await expect(commands.grants()).rejects.toThrow("The allowed tools reply was not valid.");
    expect(calls.map((call) => call.command)).toEqual(["agent_grants"]);
  }

  const { invoke } = recorder(() => ["payment_upi", "message_compose"]);
  expect(await commandsFor(invoke).grants()).toEqual(["payment_upi", "message_compose"]);
});

test("start seeds the accepted pins, then starts with the proxy URL", async () => {
  const storage = new MemoryStorage();
  writeTrustPin(storage, HOST, DIGEST, NOW);
  const { calls, invoke } = recorder(answerWith({}));
  const commands = commandsFor(invoke, storage);

  const info = await commands.start("conversation");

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

test("start passes a device-tool manifest through to the start call", async () => {
  const { calls, invoke } = recorder(answerWith({}));
  const commands = commandsFor(invoke);

  await commands.start("conversation", { deviceTools: DEVICE_TOOLS });

  expect(calls.map((call) => call.command)).toEqual([
    "agent_import_legacy_pins",
    "agent_legacy_import_complete",
    "agent_start"
  ]);
  expect(calls[2]!.args.deviceTools).toEqual(DEVICE_TOOLS);
});

test("start passes a project folder through to the start call", async () => {
  const { calls, invoke } = recorder(answerWith({}));
  const commands = commandsFor(invoke);

  await commands.start("conversation", { workspaceRoot: "/Users/reader/Projects/Pilot" });

  expect(calls[2]!.args.workspaceRoot).toBe("/Users/reader/Projects/Pilot");
});

test("start leaves a missing or blank project folder out", async () => {
  const { calls, invoke } = recorder(answerWith({}));
  const commands = commandsFor(invoke);

  await commands.start("conversation");
  await commands.start("conversation", { workspaceRoot: "   " });
  await commands.start("conversation", { workspaceRoot: null });

  for (const call of calls) expect(call.args).not.toHaveProperty("workspaceRoot");
});

test("start passes the instruction block through to the start call", async () => {
  const { calls, invoke } = recorder(answerWith({}));
  const commands = commandsFor(invoke);

  await commands.start("conversation", { instructions: "App instructions:\nBe brief." });
  await commands.start("conversation", { instructions: "   " });

  expect(calls[2]!.args.instructions).toBe("App instructions:\nBe brief.");
  expect(calls[5]!.args).not.toHaveProperty("instructions");
});

test("photo prompts travel as camelCase image objects", async () => {
  const { calls, invoke } = recorder(answerWith({}));
  const commands = commandsFor(invoke);

  await commands.prompt("conversation", "what is this?", [{ data: "AAAA", mimeType: "image/png" }]);
  await commands.prompt("conversation", "plain");

  expect(calls[0]!.args).toEqual({
    conversationId: "conversation",
    text: "what is this?",
    images: [{ data: "AAAA", mimeType: "image/png" }]
  });
  expect(calls[1]!.args).not.toHaveProperty("images");
});

test("a failed seed stops start before agent_start", async () => {
  const storage = new MemoryStorage();
  writeTrustPin(storage, HOST, DIGEST, NOW);
  const { calls, invoke } = recorder(() => {
    throw new Error("agent-trust-pin-changed");
  });
  const commands = commandsFor(invoke, storage);

  await expect(commands.start("conversation")).rejects.toThrow("agent-trust-pin-changed");
  expect(calls.map((call) => call.command)).toEqual(["agent_import_legacy_pins"]);
});

test("an unreadable trust-pin store refuses start before any invoke", async () => {
  const { calls, invoke } = recorder(answerWith({}));
  const commands = commandsFor(invoke, null);

  await expect(commands.start("conversation")).rejects.toThrow(
    "The saved trust pin could not be read."
  );
  expect(calls).toEqual([]);
});

test("an empty conversation id is refused locally on every method", async () => {
  const { calls, invoke } = recorder(answerWith(STATUS));
  const commands = commandsFor(invoke);
  const message = "The agent conversation is missing.";

  await expect(commands.start("")).rejects.toThrow(message);
  await expect(commands.start("   ")).rejects.toThrow(message);
  await expect(commands.prompt("", "hello")).rejects.toThrow(message);
  await expect(commands.cancel(" ")).rejects.toThrow(message);
  await expect(commands.stop("")).rejects.toThrow(message);
  await expect(commands.status("")).rejects.toThrow(message);
  await expect(commands.consent("", true)).rejects.toThrow(message);
  await expect(commands.permissionReply("", "request-1", true, false)).rejects.toThrow(message);

  expect(calls).toEqual([]);
});

test("a blank prompt is refused locally", async () => {
  const { calls, invoke } = recorder();
  const commands = commandsFor(invoke);

  await expect(commands.prompt("conversation", "")).rejects.toThrow("The message is empty.");
  await expect(commands.prompt("conversation", "  \n\t ")).rejects.toThrow("The message is empty.");

  expect(calls).toEqual([]);
});

test("a blank request id is refused locally", async () => {
  const { calls, invoke } = recorder();
  const commands = commandsFor(invoke);

  await expect(commands.permissionReply("conversation", "", true, false)).rejects.toThrow(
    "The permission request is missing."
  );
  await expect(commands.permissionReply("conversation", "  ", false, false)).rejects.toThrow(
    "The permission request is missing."
  );

  expect(calls).toEqual([]);
});

test("a command failure reaches the caller without a retry", async () => {
  const { calls, invoke } = recorder(() => {
    throw new Error("agent is not running");
  });
  const commands = commandsFor(invoke);

  await expect(commands.cancel("conversation")).rejects.toThrow("agent is not running");
  expect(calls).toHaveLength(1);
});

test("the local shell setting uses its exact commands and keys", async () => {
  const { calls, invoke } = recorder((command) =>
    command === "agent_local_bash_get" ? true : false
  );
  const commands = commandsFor(invoke);

  expect(await commands.localBashGet?.()).toBe(true);
  expect(await commands.localBashSet?.(true)).toBe(false);

  expect(calls).toEqual([
    { command: "agent_local_bash_get", args: {} },
    { command: "agent_local_bash_set", args: { enabled: true } }
  ]);
});

test("a local shell reply that is not a boolean is refused", async () => {
  const { invoke } = recorder(() => "yes");
  const commands = commandsFor(invoke);

  await expect(commands.localBashGet?.()).rejects.toThrow(
    "The local shell setting reply was not valid."
  );
  await expect(commands.localBashSet?.(true)).rejects.toThrow(
    "The local shell setting reply was not valid."
  );
});

test("a shell that can never run bash omits the local shell commands", () => {
  const { calls, invoke } = recorder(() => true);
  const commands = createAgentCommands({
    invoke,
    storage: null,
    proxyUrl: "https://proxy.example.test",
    localBash: false
  });

  expect(commands.localBashGet).toBeUndefined();
  expect(commands.localBashSet).toBeUndefined();
  expect(calls).toEqual([]);
});

test("the web search setting uses its exact commands and keys", async () => {
  const { calls, invoke } = recorder((command) =>
    command === "agent_web_search_get" ? false : true
  );
  const commands = commandsFor(invoke);

  expect(await commands.webSearchGet?.()).toBe(false);
  expect(await commands.webSearchSet?.(true)).toBe(true);

  expect(calls).toEqual([
    { command: "agent_web_search_get", args: {} },
    { command: "agent_web_search_set", args: { enabled: true } }
  ]);
});

test("a web search reply that is not a boolean is refused", async () => {
  const { invoke } = recorder(() => "yes");
  const commands = commandsFor(invoke);

  await expect(commands.webSearchGet?.()).rejects.toThrow(
    "The web search setting reply was not valid."
  );
  await expect(commands.webSearchSet?.(true)).rejects.toThrow(
    "The web search setting reply was not valid."
  );
});

test("a shell without the web search commands omits them", () => {
  const { calls, invoke } = recorder(() => true);
  const commands = createAgentCommands({
    invoke,
    storage: null,
    proxyUrl: "https://proxy.example.test",
    webSearch: false
  });

  expect(commands.webSearchGet).toBeUndefined();
  expect(commands.webSearchSet).toBeUndefined();
  expect(calls).toEqual([]);
});

test("permission mode commands use their exact names, keys, and saved mode", async () => {
  const { calls, invoke } = recorder((command) =>
    command === "agent_permission_mode_get" ? "ask" : "auto"
  );
  const commands = commandsFor(invoke);

  expect(await commands.permissionModeGet("conversation")).toBe("ask");
  expect(await commands.permissionModeSet("conversation", "auto")).toBe("auto");

  expect(calls).toEqual([
    { command: "agent_permission_mode_get", args: { conversationId: "conversation" } },
    {
      command: "agent_permission_mode_set",
      args: { conversationId: "conversation", mode: "auto" }
    }
  ]);
});

test("a permission mode reply or argument outside ask/auto/full is refused", async () => {
  const { calls, invoke } = recorder(() => "Auto");
  const commands = commandsFor(invoke);

  await expect(commands.permissionModeGet("conversation")).rejects.toThrow(
    "The permission mode reply was not valid."
  );
  await expect(commands.permissionModeSet("conversation", "auto")).rejects.toThrow(
    "The permission mode reply was not valid."
  );
  expect(calls).toHaveLength(2);

  const { calls: localCalls, invoke: localInvoke } = recorder(() => "auto");
  const refused = commandsFor(localInvoke);
  await expect(refused.permissionModeSet("conversation", "turbo" as never)).rejects.toThrow(
    "The permission mode is not valid."
  );
  await expect(refused.permissionModeGet("  ")).rejects.toThrow(
    "The agent conversation is missing."
  );
  expect(localCalls).toHaveLength(0);
});

test("the phone registers its device-tool manifest with the exact command and key", async () => {
  const { calls, invoke } = recorder();
  const commands = commandsFor(invoke);
  const tools = DEVICE_TOOLS.slice(0, 2);

  await commands.setDeviceTools?.(tools);

  expect(calls).toEqual([{ command: "agent_set_device_tools", args: { deviceTools: [...tools] } }]);
});
