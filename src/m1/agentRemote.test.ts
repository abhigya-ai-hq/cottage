import { describe, expect, test } from "bun:test";
import type { Invoke } from "../platform/invoke";
import type { Message, Role } from "./session";
import {
  REMOTE_HISTORY_MAX_CHARS,
  REMOTE_HISTORY_MAX_MESSAGES,
  createAgentRemoteCommands,
  remoteHistory,
  type RemoteHistoryMessage
} from "./agentRemote";

const HOSTS = [
  { alias: "studio", hostname: "studio.example", user: "reader", port: 22 },
  { alias: "box", hostname: null, user: null, port: 2222 }
];

const START = {
  conversationId: "conversation",
  sessionId: "ses_remote",
  alias: "studio",
  workspace: "/home/reader/pilot",
  installed: true
};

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

function answerWith(replies: Readonly<Record<string, unknown>>): (command: string) => unknown {
  return (command) => replies[command];
}

function commandsFor(invoke: Invoke) {
  return createAgentRemoteCommands({ invoke });
}

describe("the remote command seam", () => {
  test("hosts sends its own name and no arguments", async () => {
    const { calls, invoke } = recorder(answerWith({ agent_remote_hosts: HOSTS }));
    const commands = commandsFor(invoke);

    await expect(commands.hosts()).resolves.toEqual(HOSTS);
    expect(calls).toEqual([{ command: "agent_remote_hosts", args: {} }]);
  });

  test("connect sends the conversation, the host, the folder, the model and the history", async () => {
    const { calls, invoke } = recorder(answerWith({ agent_remote_connect: START }));
    const commands = commandsFor(invoke);
    const history: RemoteHistoryMessage[] = [{ role: "user", text: "earlier question" }];

    await expect(
      commands.connect("conversation", {
        alias: "studio",
        workspace: "/home/reader/pilot",
        proxyUrl: "https://proxy.example/",
        model: "gpt-oss-120b",
        reasoningEfforts: ["high", "low"],
        reasoning: true,
        history
      })
    ).resolves.toEqual(START);

    expect(calls).toEqual([
      {
        command: "agent_remote_connect",
        args: {
          conversationId: "conversation",
          alias: "studio",
          workspace: "/home/reader/pilot",
          proxyUrl: "https://proxy.example/",
          model: "gpt-oss-120b",
          reasoningEfforts: ["high", "low"],
          reasoning: true,
          history
        }
      }
    ]);
  });

  test("an omitted option is left out, not sent as undefined", async () => {
    const { calls, invoke } = recorder(answerWith({ agent_remote_connect: START }));
    const commands = commandsFor(invoke);

    await commands.connect("conversation", {
      alias: "studio",
      workspace: "/home/reader/pilot"
    });

    expect(calls).toEqual([
      {
        command: "agent_remote_connect",
        args: {
          conversationId: "conversation",
          alias: "studio",
          workspace: "/home/reader/pilot"
        }
      }
    ]);
  });

  test("a missing or blank workspace is left out of connect arguments", async () => {
    for (const options of [{ alias: "studio" }, { alias: "studio", workspace: "   " }]) {
      const { calls, invoke } = recorder(answerWith({ agent_remote_connect: START }));
      const commands = commandsFor(invoke);

      await commands.connect("conversation", options);

      expect(calls).toEqual([
        {
          command: "agent_remote_connect",
          args: { conversationId: "conversation", alias: "studio" }
        }
      ]);
      expect(calls[0]?.args).not.toHaveProperty("workspace");
    }
  });

  test("an explicit workspace is still sent on connect", async () => {
    const { calls, invoke } = recorder(answerWith({ agent_remote_connect: START }));
    const commands = commandsFor(invoke);

    await commands.connect("conversation", { alias: "studio", workspace: "/srv/site" });

    expect(calls).toEqual([
      {
        command: "agent_remote_connect",
        args: {
          conversationId: "conversation",
          alias: "studio",
          workspace: "/srv/site"
        }
      }
    ]);
  });

  test("an empty history is left out too", async () => {
    const { calls, invoke } = recorder(answerWith({ agent_remote_connect: START }));
    const commands = commandsFor(invoke);

    await commands.connect("conversation", {
      alias: "studio",
      workspace: "/home/reader/pilot",
      history: []
    });

    expect(calls[0]?.args).not.toHaveProperty("history");
  });

  test("disconnect, folder, prompt, cancel and stop send their names and keys", async () => {
    const { calls, invoke } = recorder(
      answerWith({
        agent_remote_fs_list: [{ name: "notes.md", kind: "file" }],
        agent_remote_prompt: { accepted: true },
        agent_remote_cancel: { cancelled: true },
        agent_remote_stop: { stopped: false }
      })
    );
    const commands = commandsFor(invoke);

    await commands.disconnect("conversation");
    await expect(commands.fsList("conversation", "/home/reader/pilot")).resolves.toEqual([
      { name: "notes.md", kind: "file" }
    ]);
    await expect(commands.prompt("conversation", "read the notes")).resolves.toEqual({
      accepted: true
    });
    await expect(commands.cancel("conversation")).resolves.toEqual({ cancelled: true });
    await expect(commands.stop("conversation")).resolves.toEqual({ stopped: false });

    expect(calls).toEqual([
      { command: "agent_remote_disconnect", args: { conversationId: "conversation" } },
      {
        command: "agent_remote_fs_list",
        args: { conversationId: "conversation", path: "/home/reader/pilot" }
      },
      {
        command: "agent_remote_prompt",
        args: { conversationId: "conversation", text: "read the notes" }
      },
      { command: "agent_remote_cancel", args: { conversationId: "conversation" } },
      { command: "agent_remote_stop", args: { conversationId: "conversation" } }
    ]);
  });

  test("browse sends the host and path and parses the folder listing", async () => {
    const listing = {
      path: "/home/reader",
      parent: "/home",
      entries: [{ name: "work", path: "/home/reader/work" }],
      truncated: false,
      selectable: true,
      reason: "home_directory"
    };
    const { calls, invoke } = recorder(answerWith({ agent_remote_browse: listing }));
    const commands = commandsFor(invoke);

    await expect(commands.browse?.("studio", "")).resolves.toEqual(listing);
    await expect(commands.browse?.("studio", "/home/reader/work")).resolves.toEqual(listing);
    await expect(commands.browse?.("studio", "relative")).rejects.toThrow(
      "The remote folder must be an absolute path."
    );
    await expect(commands.browse?.(" ", "")).rejects.toThrow("The remote host is missing.");

    expect(calls).toEqual([
      { command: "agent_remote_browse", args: { alias: "studio", path: "" } },
      {
        command: "agent_remote_browse",
        args: { alias: "studio", path: "/home/reader/work" }
      }
    ]);
  });

  test("an older daemon browse reply keeps the folder selectable", async () => {
    const oldReply = {
      path: "/home/reader/work",
      parent: "/home/reader",
      entries: [],
      truncated: false
    };
    const { invoke } = recorder(answerWith({ agent_remote_browse: oldReply }));
    await expect(commandsFor(invoke).browse?.("studio", "")).resolves.toEqual({
      ...oldReply,
      selectable: true,
      reason: null
    });
  });

  test("a malformed browse reply is refused by name", async () => {
    for (const reply of [
      null,
      { path: "relative", parent: null, entries: [], truncated: false },
      { path: "/home", parent: 4, entries: [], truncated: false },
      { path: "/home", parent: null, entries: [{ name: "x", path: "relative" }], truncated: false },
      { path: "/home", parent: null, entries: [], truncated: "no" },
      { path: "/home", parent: null, entries: [], truncated: false, selectable: "no" },
      { path: "/home", parent: null, entries: [], truncated: false, selectable: false, reason: 4 },
      { path: "/home", parent: null, entries: [], truncated: false, selectable: false, reason: "" },
      {
        path: "/home",
        parent: null,
        entries: [],
        truncated: false,
        selectable: false,
        reason: "x".repeat(65)
      }
    ]) {
      const { invoke } = recorder(answerWith({ agent_remote_browse: reply }));
      await expect(commandsFor(invoke).browse?.("studio", "")).rejects.toThrow(
        "The remote folder browser reply was not valid."
      );
    }
  });

  test("a blank argument is refused before any call leaves", async () => {
    const { calls, invoke } = recorder(answerWith({ agent_remote_connect: START }));
    const commands = commandsFor(invoke);

    await expect(
      commands.connect("", { alias: "studio", workspace: "/home/reader/pilot" })
    ).rejects.toThrow("The agent conversation is missing.");
    await expect(
      commands.connect("conversation", { alias: "  ", workspace: "/home/reader/pilot" })
    ).rejects.toThrow("The remote host is missing.");
    await expect(commands.prompt("conversation", "  ")).rejects.toThrow("The message is empty.");
    await expect(commands.fsList("conversation", " ")).rejects.toThrow(
      "The remote folder is missing."
    );

    expect(calls).toEqual([]);
  });

  test("a reply that is not the promised shape is refused by name", async () => {
    const cases: readonly [string, () => unknown, string][] = [
      ["agent_remote_hosts", () => ({ not: "a list" }), "The remote host list was not valid."],
      [
        "agent_remote_hosts",
        () => [{ alias: "", port: 22 }],
        "The remote host list was not valid."
      ],
      [
        "agent_remote_hosts",
        () => [{ alias: "studio", port: 0 }],
        "The remote host list was not valid."
      ],
      [
        "agent_remote_connect",
        () => ({ conversationId: "conversation" }),
        "The remote session reply was not valid."
      ],
      [
        "agent_remote_fs_list",
        () => [{ name: "notes.md", kind: "socket" }],
        "The remote folder listing was not valid."
      ],
      [
        "agent_remote_fs_list",
        () => [{ name: "x".repeat(256), kind: "file" }],
        "The remote folder listing was not valid."
      ],
      [
        "agent_remote_prompt",
        () => ({ accepted: "yes" }),
        "The remote prompt reply was not valid."
      ],
      ["agent_remote_cancel", () => ({}), "The remote cancel reply was not valid."],
      ["agent_remote_stop", () => ({ stopped: 1 }), "The remote stop reply was not valid."],
      ["agent_remote_permission_reply", () => "yes", "The remote permission reply was not valid."]
    ];

    for (const [command, reply, message] of cases) {
      const { invoke } = recorder(answerWith({ [command]: reply() }));
      const commands = commandsFor(invoke);
      const call =
        command === "agent_remote_hosts"
          ? commands.hosts()
          : command === "agent_remote_connect"
            ? commands.connect("conversation", { alias: "studio", workspace: "/home/reader" })
            : command === "agent_remote_fs_list"
              ? commands.fsList("conversation", "/home/reader")
              : command === "agent_remote_prompt"
                ? commands.prompt("conversation", "read")
                : command === "agent_remote_cancel"
                  ? commands.cancel("conversation")
                  : command === "agent_remote_permission_reply"
                    ? commands.permissionReply("conversation", "ap-1", true, false)
                    : commands.stop("conversation");
      await expect(call).rejects.toThrow(message);
    }
  });

  test("a permission reply sends the answer and reports whether it resolved", async () => {
    const { calls, invoke } = recorder(answerWith({ agent_remote_permission_reply: true }));
    const commands = commandsFor(invoke);

    await expect(commands.permissionReply("conversation", "ap-7", true, true)).resolves.toBe(true);
    await expect(commands.permissionReply("conversation", "ap-8", false, false)).resolves.toBe(
      true
    );

    expect(calls).toEqual([
      {
        command: "agent_remote_permission_reply",
        args: {
          conversationId: "conversation",
          requestId: "ap-7",
          approved: true,
          remember: true
        }
      },
      {
        command: "agent_remote_permission_reply",
        args: {
          conversationId: "conversation",
          requestId: "ap-8",
          approved: false,
          remember: false
        }
      }
    ]);
  });

  test("a permission reply with no request is refused before any call leaves", async () => {
    const { calls, invoke } = recorder(answerWith({ agent_remote_permission_reply: true }));
    const commands = commandsFor(invoke);

    await expect(commands.permissionReply("conversation", " ", true, false)).rejects.toThrow(
      "The permission request is missing."
    );
    expect(calls).toEqual([]);
  });
});

let nextId = 0;

function message(
  role: Role | "system",
  text: string,
  status: "complete" | "failed" = "complete"
): Message {
  nextId += 1;
  return {
    id: `message-${nextId}`,
    conversationId: "conversation",
    // A stored row is always the two roles the transcript has; a row from a
    // system prompt is what this test also has to read past.
    role: role as Role,
    text,
    createdAt: "2026-12-01T12:00:00.000Z",
    deviceId: "device",
    // A partial or failed row is not the stored type's promise; the helper has
    // to read past it, so the test builds one the same way a bad write would.
    status: status as "complete"
  };
}

describe("the history one connect carries", () => {
  test("keeps the transcript order and drops the prompt being sent", () => {
    const history = remoteHistory(
      [message("user", "first"), message("assistant", "answer"), message("user", "second")],
      "second"
    );

    expect(history).toEqual([
      { role: "user", text: "first" },
      { role: "assistant", text: "answer" }
    ]);
  });

  test("drops system rows, empty text, failed and partial replies", () => {
    const history = remoteHistory(
      [
        message("system", "instructions"),
        message("user", "first"),
        message("assistant", "failed answer", "failed"),
        message("assistant", "   "),
        message("user", "second")
      ],
      "second"
    );

    expect(history).toEqual([{ role: "user", text: "first" }]);
  });

  test("keeps a prompt that is not the last stored turn", () => {
    const history = remoteHistory(
      [message("user", "first"), message("assistant", "answer")],
      "next"
    );

    expect(history).toEqual([
      { role: "user", text: "first" },
      { role: "assistant", text: "answer" }
    ]);
  });

  test("caps the turns and drops whole turns from the oldest end", () => {
    const rows: Message[] = [];
    const pairs = REMOTE_HISTORY_MAX_MESSAGES / 2 + 1;
    for (let index = 0; index < pairs; index += 1) {
      rows.push(message("user", `question ${index}`));
      rows.push(message("assistant", `answer ${index}`));
    }

    const history = remoteHistory(rows, "next");

    expect(history.length).toBe(REMOTE_HISTORY_MAX_MESSAGES);
    expect(history[0]).toEqual({ role: "user", text: "question 1" });
    expect(history.at(-1)).toEqual({ role: "assistant", text: `answer ${pairs - 1}` });
  });

  test("caps the characters too", () => {
    const half = "x".repeat(REMOTE_HISTORY_MAX_CHARS / 2);
    const history = remoteHistory(
      [
        message("user", half),
        message("assistant", half),
        message("user", half),
        message("assistant", "last")
      ],
      "next"
    );

    const chars = history.reduce((total, turn) => total + turn.text.length, 0);
    expect(chars).toBeLessThanOrEqual(REMOTE_HISTORY_MAX_CHARS);
    expect(history).toEqual([
      { role: "user", text: half },
      { role: "assistant", text: "last" }
    ]);
  });

  test("counts characters the way the helper does, not UTF-16 units", () => {
    // One code point per emoji here, two UTF-16 units: the helper counts
    // `chars()`, so this pair fits even though `String.length` says twice the
    // cap. Counting units would drop a turn the host would have kept.
    const reply = "😀".repeat(REMOTE_HISTORY_MAX_CHARS - 1);
    const history = remoteHistory([message("user", "q"), message("assistant", reply)], "next");

    expect(history).toHaveLength(2);
    expect(history[1]?.text.length).toBeGreaterThan(REMOTE_HISTORY_MAX_CHARS);
  });

  test("the rule commands send their names and keys and parse camelCase views", async () => {
    const rule = {
      id: "user-shell-ab-0",
      pattern: "git status",
      effect: "allow",
      note: "added from an approved remote command",
      createdAt: "2026-12-12T10:00:00Z"
    } as const;
    const { calls, invoke } = recorder(
      answerWith({
        agent_remote_rules: [rule],
        agent_remote_rule_add: [rule],
        agent_remote_rule_revoke: { removed: true, rules: [] }
      })
    );
    const commands = commandsFor(invoke);

    await expect(commands.rulesList("conversation")).resolves.toEqual([rule]);
    await expect(commands.ruleAdd("conversation", "git status", "allow")).resolves.toEqual([rule]);
    await expect(commands.ruleRevoke("conversation", "user-shell-ab-0")).resolves.toEqual({
      removed: true,
      rules: []
    });

    expect(calls).toEqual([
      { command: "agent_remote_rules", args: { conversationId: "conversation" } },
      {
        command: "agent_remote_rule_add",
        args: { conversationId: "conversation", command: "git status", effect: "allow" }
      },
      {
        command: "agent_remote_rule_revoke",
        args: { conversationId: "conversation", id: "user-shell-ab-0" }
      }
    ]);
  });

  test("oversized host and session metadata is refused", async () => {
    const replies = [
      { agent_remote_connect: { ...START, alias: "a".repeat(129) } },
      { agent_remote_connect: { ...START, workspace: "w".repeat(4097) } },
      { agent_remote_connect: { ...START, conversationId: "c".repeat(65) } },
      { agent_remote_connect: { ...START, sessionId: "s".repeat(65) } }
    ];
    for (const reply of replies) {
      const { invoke } = recorder(answerWith(reply));
      await expect(
        commandsFor(invoke).connect("conversation", {
          alias: "studio",
          workspace: "/home/reader/pilot"
        })
      ).rejects.toThrow("The remote session reply was not valid.");
    }
  });

  test("oversized rule fields are refused", async () => {
    const base = {
      id: "user-shell-ab-0",
      pattern: "ls",
      effect: "allow",
      note: null,
      createdAt: "2026-12-12T10:00:00Z"
    };
    for (const rule of [
      { ...base, id: "i".repeat(65) },
      { ...base, note: "n".repeat(1025) },
      { ...base, createdAt: "t".repeat(65) }
    ]) {
      const { invoke } = recorder(answerWith({ agent_remote_rules: [rule] }));
      await expect(commandsFor(invoke).rulesList("conversation")).rejects.toThrow(
        "The remote rule list was not valid."
      );
    }
  });

  test("an oversized rule reply is refused", async () => {
    const { invoke } = recorder(
      answerWith({
        agent_remote_rules: [
          {
            id: "user-shell-ab-0",
            pattern: "x".repeat(4097),
            effect: "allow",
            note: null,
            createdAt: "2026-12-12T10:00:00Z"
          }
        ]
      })
    );

    await expect(commandsFor(invoke).rulesList("conversation")).rejects.toThrow(
      "The remote rule list was not valid."
    );
  });

  test("a malformed rule reply or argument is refused", async () => {
    const { calls, invoke } = recorder(
      answerWith({
        agent_remote_rules: [
          { id: "x", pattern: "ls", effect: "sometimes", note: null, createdAt: "t" }
        ],
        agent_remote_rule_revoke: { removed: "yes", rules: [] }
      })
    );
    const commands = commandsFor(invoke);

    await expect(commands.rulesList("conversation")).rejects.toThrow(
      "The remote rule list was not valid."
    );
    await expect(commands.ruleAdd("conversation", "  ", "allow")).rejects.toThrow(
      "The rule command is missing."
    );
    await expect(commands.ruleAdd("conversation", "ls", "sometimes" as "allow")).rejects.toThrow(
      "The rule effect was not valid."
    );
    await expect(commands.ruleRevoke("conversation", " ")).rejects.toThrow(
      "The rule id is missing."
    );
    await expect(commands.ruleRevoke("conversation", "x")).rejects.toThrow(
      "The remote rule revocation was not valid."
    );
    expect(calls).toHaveLength(2);
  });
});
