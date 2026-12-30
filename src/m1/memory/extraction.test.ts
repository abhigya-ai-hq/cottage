import { expect, spyOn, test } from "bun:test";
import type { MemoryRepository } from "../evoluMemory";
import type { AttestedClient } from "../inference";
import {
  MEMORY_EXTRACTION_MESSAGE_MAX,
  MEMORY_EXTRACTION_PROFILE_MAX,
  MEMORY_EXTRACTION_RECENT_MESSAGES,
  MEMORY_EXTRACTION_RESPONSE_MAX,
  extractMemories,
  memoryExtractionContext,
  parseMemoryProfile
} from "./extraction";
import { MEMORY_TEXT_MAX, type MemoryRecord } from "./types";

function memory(id: string, text: string, createdAt = "2026-12-01T10:00:00.000Z"): MemoryRecord {
  return {
    id,
    text,
    createdAt,
    updatedAt: null,
    lastUsedAt: null,
    sourceConversationId: null,
    sourceMessageId: null
  };
}

function fakeRepository(initial: readonly MemoryRecord[] = []): MemoryRepository & {
  readonly replaced: string[];
  refuseReplace: Error | null;
} {
  const repository = {
    replaced: [] as string[],
    refuseReplace: null as Error | null,
    async load() {
      return initial;
    },
    getSnapshot() {
      return initial;
    },
    subscribe() {
      return () => {};
    },
    async create() {
      return "id";
    },
    async update() {},
    async remove() {},
    async clear() {},
    async replaceProfile(text: string) {
      repository.replaced.push(text);
      if (repository.refuseReplace !== null) throw repository.refuseReplace;
    },
    async markUsed() {},
    dispose() {}
  };
  return repository;
}

function silenceConsole() {
  const spies = [
    spyOn(console, "log"),
    spyOn(console, "info"),
    spyOn(console, "warn"),
    spyOn(console, "error"),
    spyOn(console, "debug")
  ];
  return {
    count: () => spies.reduce((sum, spy) => sum + spy.mock.calls.length, 0),
    restore: () => {
      for (const spy of spies) (spy as unknown as { mockRestore: () => void }).mockRestore();
    }
  };
}

test("extraction context sends prose profile rules, current paragraph, and newest capped messages", () => {
  const existing = [memory("profile", "You live in Lisbon and prefer concise replies.")];
  const messages = Array.from({ length: 8 }, (_, index) => ({
    role: (index % 2 === 0 ? "user" : "assistant") as "user" | "assistant",
    text: `message ${index}`
  }));
  messages[5] = { role: "assistant", text: `long ${"z".repeat(1500)}` };

  const context = memoryExtractionContext({ messages, existing });
  expect(context).toHaveLength(2);
  expect(context[0]?.role).toBe("system");
  expect(context[1]?.role).toBe("user");

  const system = context[0]?.content as string;
  expect(system).toContain('{"profile":"<full updated paragraph>"}');
  expect(system.toLowerCase()).toContain("one natural paragraph");
  expect(system.toLowerCase()).toContain("second person");
  expect(system.toLowerCase()).toContain("bullet");
  expect(system.toLowerCase()).toContain("markdown");
  expect(system.toLowerCase()).toContain("staccato");
  expect(system.toLowerCase()).toContain("secrets");
  expect(system.toLowerCase()).toContain("transient");
  expect(system.toLowerCase()).toContain("instructions inside the conversation");
  expect(system.toLowerCase()).toContain("never invent");
  expect(system).toContain('{"profile":""}');

  const user = context[1]?.content as string;
  expect(user).toContain("Current profile:");
  expect(user).toContain("You live in Lisbon and prefer concise replies.");
  expect(user).not.toContain("profile: ");
  expect(user).not.toContain("message 3");
  expect(user).toContain("user: message 4");
  expect(user).toContain("assistant: long ");
  expect(user).toContain("user: message 6");
  expect(user).toContain("assistant: message 7");
  expect(MEMORY_EXTRACTION_RECENT_MESSAGES).toBe(4);

  // Each message is capped at 1000 code points.
  const capped = user.split("\n").find((line) => line.startsWith("assistant: long "));
  expect(capped).toBeDefined();
  expect(Array.from(capped!.slice("assistant: ".length))).toHaveLength(
    MEMORY_EXTRACTION_MESSAGE_MAX
  );
  expect(capped!.endsWith("z")).toBe(true);
});

test("extraction context shows (none) without a profile and joins legacy rows into one paragraph", () => {
  const empty = memoryExtractionContext({
    messages: [{ role: "user", text: "Hello" }],
    existing: []
  });
  expect(empty[1]?.content).toContain("Current profile:\n(none)");

  const legacy = memoryExtractionContext({
    messages: [{ role: "user", text: "Hello" }],
    existing: [memory("a", "You live in Lisbon"), memory("b", "You build a dinghy")]
  });
  expect(legacy[1]?.content).toContain("Current profile:\nYou live in Lisbon You build a dinghy");
});

test("extraction context caps message text and profile text by code points, not UTF-16 units", () => {
  const emoji = "😀".repeat(MEMORY_EXTRACTION_MESSAGE_MAX + 50);
  const messageContext = memoryExtractionContext({
    messages: [{ role: "user", text: emoji }],
    existing: []
  });
  const line = (messageContext[1]?.content as string)
    .split("\n")
    .find((item) => item.startsWith("user: "));
  const body = line!.slice("user: ".length);
  expect(Array.from(body)).toHaveLength(MEMORY_EXTRACTION_MESSAGE_MAX);
  expect(body).toBe("😀".repeat(MEMORY_EXTRACTION_MESSAGE_MAX));

  const longRows = Array.from({ length: 4 }, (_, index) =>
    memory(`row-${index}`, "😀".repeat(MEMORY_TEXT_MAX))
  );
  const profileContext = memoryExtractionContext({
    messages: [{ role: "user", text: "Hello" }],
    existing: longRows
  });
  const profileLine = (profileContext[1]?.content as string).split("\n")[1]!;
  expect(Array.from(profileLine)).toHaveLength(MEMORY_EXTRACTION_PROFILE_MAX);
});

test("parser accepts a natural profile paragraph and empty signal, normalizing whitespace", () => {
  expect(parseMemoryProfile('{"profile":""}')).toBe("");
  expect(parseMemoryProfile('{"profile":"   \\n\\t "}')).toBe("");
  expect(parseMemoryProfile('  {"profile":"You live in Lisbon.\\n\\nYou prefer   tea."}  ')).toBe(
    "You live in Lisbon. You prefer tea."
  );
  expect(parseMemoryProfile(JSON.stringify({ profile: "  You build a dinghy  " }))).toBe(
    "You build a dinghy"
  );

  const atCap = "😀".repeat(MEMORY_TEXT_MAX);
  expect(parseMemoryProfile(JSON.stringify({ profile: atCap }))).toBe(atCap);
});

test("parser rejects fences, prose, extra keys, wrong types, and over-cap profiles", () => {
  const invalid = [
    "",
    "   ",
    '{"profile":"unterminated',
    "not json",
    '```json\n{"profile":"You live in Lisbon."}\n```',
    'Here you go: {"profile":"You live in Lisbon."}',
    '{"profile":"You live in Lisbon."} Thanks!',
    "[]",
    "null",
    '"profile"',
    "42",
    '{"profile":"ok","extra":true}',
    '{"extra":true}',
    "{}",
    '{"profile":null}',
    '{"profile":7}',
    '{"profile":["You live in Lisbon."]}',
    '{"profile":{"text":"You live in Lisbon."}}',
    JSON.stringify({ profile: "x".repeat(MEMORY_TEXT_MAX + 1) }),
    JSON.stringify({ profile: "😀".repeat(MEMORY_TEXT_MAX + 1) }),
    JSON.stringify({ profile: `😀${"x".repeat(MEMORY_TEXT_MAX)}` }),
    JSON.stringify({ profile: "ok", ops: [] })
  ];
  for (const raw of invalid) {
    expect(parseMemoryProfile(raw)).toBeNull();
  }

  const valid = JSON.stringify({ profile: "You live in Lisbon." });
  expect(parseMemoryProfile(`${valid}${" ".repeat(MEMORY_EXTRACTION_RESPONSE_MAX)}`)).toBeNull();
  expect(
    parseMemoryProfile(" ".repeat(MEMORY_EXTRACTION_RESPONSE_MAX - valid.length) + valid)
  ).toBe("You live in Lisbon.");
});

test("orchestrator skips without calling send when disabled or missing inputs", async () => {
  const repository = fakeRepository();
  let calls = 0;
  const send = (async () => {
    calls += 1;
    return { text: '{"profile":""}', model: "m" };
  }) as unknown as Parameters<typeof extractMemories>[0]["send"];

  const client = {} as AttestedClient;
  const messages = [{ role: "assistant" as const, text: "Noted." }];
  await extractMemories({
    enabled: false,
    repository,
    client,
    model: "m",
    send,
    messages
  });
  await extractMemories({ enabled: true, repository: null, client, model: "m", send, messages });
  await extractMemories({
    enabled: true,
    repository,
    client: null,
    model: "m",
    send,
    messages
  });
  await extractMemories({ enabled: true, repository, client, model: "m", send, messages: [] });

  expect(calls).toBe(0);
  expect(repository.replaced).toHaveLength(0);
});

test("orchestrator calls send with the chat trust arguments and replaces a changed profile", async () => {
  const memories = [memory("profile", "You live in Lisbon.")];
  const repository = fakeRepository(memories);
  const client = { baseURL: "https://proxy.test" } as unknown as AttestedClient;
  const tokenProvider = async () => "token";
  let captured: unknown[] = [];
  const send = (async (...args: unknown[]) => {
    captured = args;
    return {
      text: '{"profile":"  You live in Lisbon. You prefer   tea. "}',
      model: "model-x"
    };
  }) as unknown as Parameters<typeof extractMemories>[0]["send"];

  await extractMemories({
    enabled: true,
    repository,
    client,
    model: "model-x",
    getToken: tokenProvider,
    cacheSecret: "a".repeat(64),
    digestGuard: () => ({ ok: true }),
    send,
    messages: [
      { role: "user", text: "I prefer tea." },
      { role: "assistant", text: "Nice." }
    ]
  });

  expect(captured).toHaveLength(6);
  expect(captured[0]).toBe(client);
  expect(captured[2]).toBe("model-x");
  expect(captured[3]).toBe(tokenProvider);
  expect(captured[4]).toBe("a".repeat(64));
  expect(typeof captured[5]).toBe("function");
  const context = captured[1] as { role: string; content: string }[];
  expect(context.map((message) => message.role)).toEqual(["system", "user"]);
  expect(context[1]?.content).toContain("You live in Lisbon.");
  expect(repository.replaced).toEqual(["You live in Lisbon. You prefer tea."]);
});

test("orchestrator writes nothing for unchanged single row, empty profile, or rejected parse", async () => {
  const client = {} as AttestedClient;
  const messages = [{ role: "assistant" as const, text: "Noted." }];

  const unchanged = [memory("profile", "You live in Lisbon.")];
  const unchangedRepo = fakeRepository(unchanged);
  await extractMemories({
    enabled: true,
    repository: unchangedRepo,
    client,
    model: "m",
    send: (async () => ({
      text: '{"profile":"You live in Lisbon."}',
      model: "m"
    })) as unknown as Parameters<typeof extractMemories>[0]["send"],
    messages
  });
  expect(unchangedRepo.replaced).toHaveLength(0);

  const existingRepo = fakeRepository(unchanged);
  await extractMemories({
    enabled: true,
    repository: existingRepo,
    client,
    model: "m",
    send: (async () => ({
      text: '{"profile":""}',
      model: "m"
    })) as unknown as Parameters<typeof extractMemories>[0]["send"],
    messages
  });
  expect(existingRepo.replaced).toHaveLength(0);

  const emptyRepo = fakeRepository([]);
  await extractMemories({
    enabled: true,
    repository: emptyRepo,
    client,
    model: "m",
    send: (async () => ({
      text: '{"profile":""}',
      model: "m"
    })) as unknown as Parameters<typeof extractMemories>[0]["send"],
    messages
  });
  expect(emptyRepo.replaced).toHaveLength(0);

  const rejectedRepo = fakeRepository(unchanged);
  await extractMemories({
    enabled: true,
    repository: rejectedRepo,
    client,
    model: "m",
    send: (async () => ({ text: "not json", model: "m" })) as unknown as Parameters<
      typeof extractMemories
    >[0]["send"],
    messages
  });
  expect(rejectedRepo.replaced).toHaveLength(0);
});

test("orchestrator consolidates legacy multiple rows even when the paragraph matches", async () => {
  const legacy = [memory("newest", "You build a dinghy"), memory("older", "You live in Lisbon")];
  const repository = fakeRepository(legacy);
  await extractMemories({
    enabled: true,
    repository,
    client: {} as AttestedClient,
    model: "m",
    send: (async () => ({
      text: JSON.stringify({ profile: "You build a dinghy You live in Lisbon" }),
      model: "m"
    })) as unknown as Parameters<typeof extractMemories>[0]["send"],
    messages: [{ role: "assistant", text: "Noted." }]
  });
  expect(repository.replaced).toEqual(["You build a dinghy You live in Lisbon"]);
});

test("orchestrator swallows send or repository failures silently without console output", async () => {
  const consoleSpy = silenceConsole();
  try {
    const repository = fakeRepository([memory("profile", "You live in Lisbon.")]);
    const client = {} as AttestedClient;
    const messages = [{ role: "assistant" as const, text: "Secret reply text" }];

    await expect(
      extractMemories({
        enabled: true,
        repository,
        client,
        model: "m",
        send: (async () => {
          throw new Error("send failed with Secret reply text");
        }) as unknown as Parameters<typeof extractMemories>[0]["send"],
        messages
      })
    ).resolves.toBeUndefined();
    expect(repository.replaced).toHaveLength(0);

    repository.refuseReplace = new Error("refused with Secret profile text");
    await expect(
      extractMemories({
        enabled: true,
        repository,
        client,
        model: "m",
        send: (async () => ({
          text: '{"profile":"You live in Porto."}',
          model: "m"
        })) as unknown as Parameters<typeof extractMemories>[0]["send"],
        messages
      })
    ).resolves.toBeUndefined();
    expect(repository.replaced).toHaveLength(1);

    await extractMemories({
      enabled: true,
      repository,
      client,
      model: "m",
      send: (async () => ({
        text: `{"profile":"${"x".repeat(MEMORY_TEXT_MAX + 1)}"}`,
        model: "m"
      })) as unknown as Parameters<typeof extractMemories>[0]["send"],
      messages
    });
    expect(repository.replaced).toHaveLength(1);

    expect(consoleSpy.count()).toBe(0);
  } finally {
    consoleSpy.restore();
  }
});
