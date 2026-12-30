import { expect, test } from "bun:test";
import { act, create, type ReactTestInstance, type ReactTestRenderer } from "react-test-renderer";
import type {
  AgentRemoteCommands,
  RemoteCancelInfo,
  RemoteHostInfo,
  RemotePromptInfo,
  RemoteRuleEffect,
  RemoteRuleRevocation,
  RemoteRuleView,
  RemoteStartInfo,
  RemoteStopInfo
} from "./agentRemote";
import { RemoteRulesSheet } from "./RemoteRulesSheet";

const CONVERSATION = "conv_rules";

const RULES: readonly RemoteRuleView[] = [
  {
    id: "rule-1",
    pattern: "git status",
    effect: "allow",
    note: null,
    createdAt: "2026-12-01T10:00:00.000Z"
  },
  {
    id: "rule-2",
    pattern: "rm -rf build",
    effect: "deny",
    note: null,
    createdAt: "2026-12-02T10:00:00.000Z"
  }
];

interface RuleCalls {
  list: string[];
  add: Array<{ conversationId: string; command: string; effect: RemoteRuleEffect }>;
  revoke: Array<{ conversationId: string; id: string }>;
}

function fakeCommands(
  options: {
    readonly list?: (conversationId: string) => Promise<readonly RemoteRuleView[]>;
    readonly add?: (
      command: string,
      effect: RemoteRuleEffect
    ) => Promise<readonly RemoteRuleView[]>;
    readonly revoke?: (id: string) => Promise<RemoteRuleRevocation>;
  } = {}
): { commands: AgentRemoteCommands; calls: RuleCalls } {
  const calls: RuleCalls = { list: [], add: [], revoke: [] };
  const commands: AgentRemoteCommands = {
    async hosts(): Promise<RemoteHostInfo[]> {
      throw new Error("not used");
    },
    async connect(): Promise<RemoteStartInfo> {
      throw new Error("not used");
    },
    async disconnect(): Promise<void> {
      throw new Error("not used");
    },
    async fsList() {
      throw new Error("not used");
    },
    async prompt(): Promise<RemotePromptInfo> {
      throw new Error("not used");
    },
    async cancel(): Promise<RemoteCancelInfo> {
      throw new Error("not used");
    },
    async stop(): Promise<RemoteStopInfo> {
      throw new Error("not used");
    },
    async rulesList(conversationId) {
      calls.list.push(conversationId);
      return options.list === undefined ? [...RULES] : [...(await options.list(conversationId))];
    },
    async ruleAdd(conversationId, command, effect) {
      calls.add.push({ conversationId, command, effect });
      if (options.add === undefined) return [...RULES];
      return [...(await options.add(command, effect))];
    },
    async ruleRevoke(conversationId, id) {
      calls.revoke.push({ conversationId, id });
      if (options.revoke === undefined) return { removed: true, rules: [] };
      return options.revoke(id);
    },
    async permissionReply(): Promise<boolean> {
      throw new Error("not used");
    }
  };
  return { commands, calls };
}

function textContent(node: ReactTestInstance): string {
  return node.children
    .map((child) => (typeof child === "string" ? child : textContent(child)))
    .join("");
}

function textOf(root: ReactTestRenderer, testId: string): string {
  const found = root.root.findAllByProps({ "data-testid": testId });
  return found.length === 0 ? "" : textContent(found[0]!);
}

function text(root: ReactTestRenderer): string {
  return textContent(root.root);
}

async function renderSheet(
  options: {
    readonly commands?: AgentRemoteCommands;
    readonly open?: boolean;
    readonly conversationId?: string;
    readonly returnFocusRef?: { current: HTMLElement | null };
  } = {}
): Promise<{ root: ReactTestRenderer; closed: number[] }> {
  const commands = options.commands ?? fakeCommands().commands;
  const closed: number[] = [];
  let root!: ReactTestRenderer;
  await act(async () => {
    root = create(
      <RemoteRulesSheet
        commands={commands}
        conversationId={options.conversationId ?? CONVERSATION}
        open={options.open ?? true}
        onClose={() => closed.push(1)}
        returnFocusRef={options.returnFocusRef}
      />
    );
  });
  return { root, closed };
}

async function typeCommand(root: ReactTestRenderer, value: string): Promise<void> {
  const field = root.root.findByProps({ id: "m1-remote-rule-command" });
  act(() => {
    field.props.onChange({ target: { value } });
  });
}

async function chooseEffect(root: ReactTestRenderer, value: RemoteRuleEffect): Promise<void> {
  const select = root.root.findByProps({ "data-testid": "m1-remote-rule-effect-select" });
  act(() => {
    select.props.onChange({ target: { value } });
  });
}

async function submitForm(root: ReactTestRenderer): Promise<void> {
  const form = root.root.findByType("form");
  await act(async () => {
    form.props.onSubmit({ preventDefault: () => {} });
  });
}

test("opening reads the rules once and every row names its pattern and effect", async () => {
  const { commands, calls } = fakeCommands();
  const { root } = await renderSheet({ commands });

  expect(calls.list).toEqual([CONVERSATION]);

  const rows = root.root.findAllByProps({ "data-testid": "m1-remote-rule" });
  expect(rows).toHaveLength(2);
  const patterns = root.root.findAllByProps({ "data-testid": "m1-remote-rule-pattern" });
  const effects = root.root.findAllByProps({ "data-testid": "m1-remote-rule-effect" });
  expect(textContent(patterns[0]!)).toBe("git status");
  expect(textContent(effects[0]!)).toBe("Allow");
  expect(textContent(rows[1]!)).toContain("rm -rf build");
  expect(textContent(rows[1]!)).toContain("Deny");
  // The exact command is one monospace line, not a wrapped sentence.
  expect(patterns[0]!.props.className).toContain("m1-mono");

  root.unmount();
});

test("a host with no rules says so, and the sandbox boundary stays visible", async () => {
  const { commands } = fakeCommands({ list: async () => [] });
  const { root } = await renderSheet({ commands });

  expect(textOf(root, "m1-remote-rules-empty")).toBe(
    "No rules yet. Commands outside the built-in floor ask first."
  );
  expect(root.root.findAllByProps({ "data-testid": "m1-remote-rule" })).toHaveLength(0);
  expect(textOf(root, "m1-remote-rules-explain")).toBe(
    "Rules match the start of a command. Allowing python3 also allows python3 -c. The sandbox still applies."
  );

  root.unmount();
});

test("a failed read is one fixed sentence, with no daemon text", async () => {
  const { commands } = fakeCommands({
    list: async () => {
      throw new Error("agent-remote-rules-failed");
    }
  });
  const { root } = await renderSheet({ commands });

  expect(textOf(root, "m1-remote-rules-unavailable")).toBe(
    "The rules couldn't be read. Close this and try again."
  );
  expect(text(root)).not.toContain("agent-remote-rules-failed");

  root.unmount();
});

test("adding sends the exact command and effect, replaces the list, and clears the field", async () => {
  const added: RemoteRuleView[] = [
    ...RULES,
    {
      id: "rule-3",
      pattern: "bun test",
      effect: "ask",
      note: null,
      createdAt: "2026-12-03T10:00:00.000Z"
    }
  ];
  const { commands, calls } = fakeCommands({ add: async () => added });
  const { root } = await renderSheet({ commands });

  const add = root.root.findByType("form").findByType("button");
  expect(add.props.disabled).toBe(true);

  await typeCommand(root, "bun test");
  await chooseEffect(root, "ask");
  expect(root.root.findByType("form").findByType("button").props.disabled).toBe(false);

  await submitForm(root);

  expect(calls.add).toEqual([{ conversationId: CONVERSATION, command: "bun test", effect: "ask" }]);
  expect(root.root.findAllByProps({ "data-testid": "m1-remote-rule" })).toHaveLength(3);
  expect(root.root.findByProps({ id: "m1-remote-rule-command" }).props.value).toBe("");
  expect(root.root.findByProps({ "data-testid": "m1-remote-rule-effect-select" }).props.value).toBe(
    "allow"
  );

  root.unmount();
});

test("a refused add keeps the form open with its text and one fixed sentence", async () => {
  const { commands } = fakeCommands({
    add: async () => {
      throw new Error("agent-remote-rule-command");
    }
  });
  const { root, closed } = await renderSheet({ commands });

  await typeCommand(root, "git push");
  await submitForm(root);

  expect(closed).toEqual([]);
  expect(textOf(root, "m1-remote-rules-error")).toBe("The rule wasn't added. Try again.");
  expect(root.root.findByProps({ id: "m1-remote-rule-command" }).props.value).toBe("git push");
  expect(text(root)).not.toContain("agent-remote-rule-command");

  root.unmount();
});

test("revoking names the rule id and replaces the list with what remains", async () => {
  const remaining = [RULES[1]!];
  const { commands, calls } = fakeCommands({
    revoke: async () => ({ removed: true, rules: remaining })
  });
  const { root } = await renderSheet({ commands });

  const revoke = root.root.findAllByProps({ "data-testid": "m1-remote-rule-revoke" })[0]!;
  expect(revoke.props["aria-label"]).toBe("Revoke rule for git status");
  await act(async () => {
    revoke.props.onClick();
  });

  expect(calls.revoke).toEqual([{ conversationId: CONVERSATION, id: "rule-1" }]);
  const rows = root.root.findAllByProps({ "data-testid": "m1-remote-rule" });
  expect(rows).toHaveLength(1);
  expect(textContent(rows[0]!)).toContain("rm -rf build");

  root.unmount();
});

test("a rule the daemon will not remove stays on the list and says why", async () => {
  const { commands } = fakeCommands({
    revoke: async () => ({ removed: false, rules: [...RULES] })
  });
  const { root } = await renderSheet({ commands });

  await act(async () => {
    root.root.findAllByProps({ "data-testid": "m1-remote-rule-revoke" })[0]!.props.onClick();
  });

  expect(root.root.findAllByProps({ "data-testid": "m1-remote-rule" })).toHaveLength(2);
  expect(textOf(root, "m1-remote-rules-notice")).toBe("That rule can't be removed.");

  root.unmount();
});

test("add waits for the first read, so a pending list cannot land after it", async () => {
  let release!: (value: readonly RemoteRuleView[]) => void;
  const pending = new Promise<readonly RemoteRuleView[]>((resolve) => {
    release = resolve;
  });
  const { commands } = fakeCommands({ list: async () => pending });
  const { root } = await renderSheet({ commands });

  await typeCommand(root, "bun test");
  const addButton = () => root.root.findByType("form").findByType("button");
  expect(addButton().props.disabled).toBe(true);

  await act(async () => {
    release([...RULES]);
  });
  expect(addButton().props.disabled).toBe(false);

  root.unmount();
});

test("a read for the chat we left never lands over the one we are in", async () => {
  let release!: (value: readonly RemoteRuleView[]) => void;
  const pending = new Promise<readonly RemoteRuleView[]>((resolve) => {
    release = resolve;
  });
  const { commands } = fakeCommands({
    list: (conversationId) => (conversationId === CONVERSATION ? pending : Promise.resolve([]))
  });
  const { root } = await renderSheet({ commands });

  await act(async () => {
    root.update(
      <RemoteRulesSheet commands={commands} conversationId="conv_other" open onClose={() => {}} />
    );
  });
  await act(async () => {
    release([...RULES]);
  });

  // The old chat's answer is stale: the current chat has no rules.
  expect(root.root.findAllByProps({ "data-testid": "m1-remote-rule" })).toHaveLength(0);
  expect(textOf(root, "m1-remote-rules-empty")).toBe(
    "No rules yet. Commands outside the built-in floor ask first."
  );

  root.unmount();
});

test("typing clears the refusal that named the last attempt", async () => {
  const { commands } = fakeCommands({
    add: async () => {
      throw new Error("agent-remote-rule-command");
    }
  });
  const { root } = await renderSheet({ commands });

  await typeCommand(root, "git push");
  await submitForm(root);
  expect(textOf(root, "m1-remote-rules-error")).toBe("The rule wasn't added. Try again.");

  await typeCommand(root, "git push --force");
  expect(root.root.findAllByProps({ "data-testid": "m1-remote-rules-error" })).toHaveLength(0);

  root.unmount();
});

test("a closed sheet restores focus to the header control", async () => {
  const focused: string[] = [];
  const trigger = {
    focus: () => focused.push("rules")
  } as unknown as HTMLElement;
  const { commands } = fakeCommands();

  let root!: ReactTestRenderer;
  await act(async () => {
    root = create(
      <RemoteRulesSheet
        commands={commands}
        conversationId={CONVERSATION}
        open
        onClose={() => {}}
        returnFocusRef={{ current: trigger }}
      />
    );
  });

  await act(async () => {
    root.update(
      <RemoteRulesSheet
        commands={commands}
        conversationId={CONVERSATION}
        open={false}
        onClose={() => {}}
        returnFocusRef={{ current: trigger }}
      />
    );
  });

  expect(focused).toEqual(["rules"]);
  act(() => root.unmount());
});

test("a conversation change rereads in place", async () => {
  const { commands, calls } = fakeCommands();
  const { root } = await renderSheet({ commands });

  await act(async () => {
    root.update(
      <RemoteRulesSheet commands={commands} conversationId="conv_other" open onClose={() => {}} />
    );
  });

  expect(calls.list).toEqual([CONVERSATION, "conv_other"]);

  root.unmount();
});
