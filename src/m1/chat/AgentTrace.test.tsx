import { expect, test } from "bun:test";
import { act, create, type ReactTestInstance, type ReactTestRenderer } from "react-test-renderer";
import {
  AgentPermissionCard,
  AgentTrace,
  agentStepHint,
  agentStepLabel,
  foldedTraceLabel,
  type AgentTraceStep,
  type AgentTraceStepStatus
} from "./AgentTrace";

function textOf(node: ReactTestInstance): string {
  return node.children.map((child) => (typeof child === "string" ? child : textOf(child))).join("");
}

function step(overrides: Partial<AgentTraceStep> = {}): AgentTraceStep {
  return {
    id: "step-1",
    name: "bash",
    status: "completed",
    input: { command: "ls" },
    output: "ok",
    startedAt: "2026-12-07T09:14:02.000Z",
    ...overrides
  };
}

function hintOf(input: unknown, name = "bash"): string {
  return agentStepHint(step({ name, input }));
}

function rows(renderer: ReactTestRenderer): ReactTestInstance[] {
  return renderer.root.findAllByType("li");
}

function rowButton(renderer: ReactTestRenderer, index: number): ReactTestInstance {
  return rows(renderer)[index].findByType("button");
}

function panelOf(button: ReactTestInstance): ReactTestInstance {
  const panel = button.parent?.findAll(
    (node) => node.type === "div" && node.props.id === button.props["aria-controls"]
  )[0];
  if (panel === undefined) throw new Error("panel not found");
  return panel;
}

function isHidden(node: ReactTestInstance): boolean {
  return String(node.props.className ?? "").includes("hidden");
}

function summaryButton(renderer: ReactTestRenderer): ReactTestInstance | undefined {
  return renderer.root.findAll(
    (node) =>
      node.type === "button" &&
      /^(Used|Using) \d+ actions?(, \d+ failed)?$/.test(textOf(node).trim())
  )[0];
}

function namedSteps(count: number, status: AgentTraceStepStatus = "completed"): AgentTraceStep[] {
  return Array.from({ length: count }, (_, index) =>
    step({ id: `s${index}`, name: "bash", status, input: { command: `cmd ${index}` } })
  );
}

test("the label names the status in the tense a log reads in", () => {
  const cases: Array<[AgentTraceStepStatus, string]> = [
    ["running", "Running a command"],
    ["completed", "Ran a command"],
    ["failed", "Failed to run a command"],
    ["denied", "Blocked a command"]
  ];

  for (const [status, label] of cases) {
    expect(agentStepLabel(step({ status }))).toBe(label);
  }
  // Internal tool ids never reach the reader; each has plain wording.
  expect(agentStepLabel(step({ name: "device_action", status: "denied" }))).toBe(
    "Blocked a device action"
  );
  expect(agentStepLabel(step({ name: "read", status: "completed" }))).toBe("Opened a file");
  expect(agentStepLabel(step({ name: "custom_tool", status: "completed" }))).toBe("Ran an action");
});

test("the hint is the command for bash and the path for file tools", () => {
  expect(hintOf({ command: "npm test" }, "bash")).toBe("npm test");
  expect(hintOf({ path: "notes/a.md" }, "read")).toBe("notes/a.md");
  expect(hintOf({ file_path: "notes/b.md" }, "write")).toBe("notes/b.md");
  expect(hintOf({ path: "notes/c.md" }, "edit")).toBe("notes/c.md");
});

test("the hint is the query for search and the action for device_action", () => {
  expect(hintOf({ query: "invoice INV-2481" }, "search")).toBe("invoice INV-2481");
  expect(hintOf({ action: "open_settings" }, "device_action")).toBe("open_settings");
});

test("web search and open_url label every state in plain words", () => {
  const webSearch: Array<[AgentTraceStepStatus, string]> = [
    ["running", "Searching the web"],
    ["completed", "Searched the web"],
    ["failed", "Failed to search the web"],
    ["denied", "Blocked a web search"]
  ];
  for (const [status, label] of webSearch) {
    expect(agentStepLabel(step({ name: "web_search", status }))).toBe(label);
  }

  const openUrl: Array<[AgentTraceStepStatus, string]> = [
    ["running", "Opening a web page"],
    ["completed", "Opened a web page"],
    ["failed", "Failed to open a web page"],
    ["denied", "Blocked opening a web page"]
  ];
  for (const [status, label] of openUrl) {
    expect(agentStepLabel(step({ name: "open_url", status }))).toBe(label);
  }
});

test("web search asks with read-only wording and hints the query", () => {
  expect(hintOf({ query: "kagi api pricing" }, "web_search")).toBe("kagi api pricing");
  expect(hintOf({ query: "  " }, "web_search")).toBe("");
  expect(
    textOf(
      create(
        <AgentPermissionCard
          {...permission({ toolName: "web_search", summary: "Search the web for kagi api." })}
        />
      ).root.findByProps({ role: "group" })
    )
  ).toContain("Allow Cottage to search the web?");
});

test("open_url hints the url first and the purpose when the url is absent", () => {
  expect(hintOf({ url: "https://example.test/page", purpose: "read pricing" }, "open_url")).toBe(
    "https://example.test/page"
  );
  expect(hintOf({ url: "  ", purpose: "read pricing" }, "open_url")).toBe("read pricing");
  expect(hintOf({ purpose: "read pricing" }, "open_url")).toBe("read pricing");
  expect(hintOf({}, "open_url")).toBe("");
  expect(
    textOf(
      create(
        <AgentPermissionCard
          {...permission({ toolName: "open_url", summary: "Open example.test/page." })}
        />
      ).root.findByProps({ role: "group" })
    )
  ).toContain("Allow Cottage to open a web page?");
});

test("a tool without a known key falls back to its first string value", () => {
  expect(hintOf({ count: 3, label: "quarterly pack" }, "custom_tool")).toBe("quarterly pack");
  // A known tool whose preferred key is missing falls back the same way.
  expect(hintOf({ path: 7, note: "only string" }, "read")).toBe("only string");
});

test("a truncated input shows its preview on one line", () => {
  expect(hintOf({ truncated: true, preview: '{"command":\n  "cat big.log"' }, "bash")).toBe(
    '{"command": "cat big.log"'
  );

  const long = hintOf({ truncated: true, preview: "x".repeat(400) }, "bash");
  expect(long.endsWith("…")).toBe(true);
  expect(long.length).toBeLessThanOrEqual(160);
});

test("odd input shapes produce an empty hint and never throw", () => {
  const cyclic: Record<string, unknown> = {};
  cyclic.self = cyclic;

  expect(hintOf(null)).toBe("");
  expect(hintOf(undefined)).toBe("");
  expect(hintOf(42)).toBe("");
  expect(hintOf(true)).toBe("");
  expect(hintOf([])).toBe("");
  expect(hintOf(["a", "b"])).toBe("");
  expect(hintOf({})).toBe("");
  expect(hintOf({ command: "   " })).toBe("");
  expect(hintOf(cyclic)).toBe("");
  expect(hintOf({ truncated: true })).toBe("");
  expect(hintOf("plain text input")).toBe("plain text input");
  // A name that is also an Object prototype key must not reach the prototype.
  expect(hintOf({ path: "x" }, "constructor")).toBe("x");
});

test("an empty trace renders nothing", () => {
  const renderer = create(<AgentTrace steps={[]} />);

  expect(renderer.toJSON()).toBeNull();
});

test("steps render as an ordered list of buttons with aria-controls panels", () => {
  const renderer = create(
    <AgentTrace
      steps={[
        step({ id: "a", status: "completed" }),
        step({ id: "b", name: "read", status: "failed", input: { path: "x.md" } })
      ]}
    />
  );

  expect(renderer.root.findAllByType("ol")).toHaveLength(1);
  expect(rows(renderer)).toHaveLength(2);

  for (const index of [0, 1]) {
    const button = rowButton(renderer, index);
    expect(button.props.type).toBe("button");
    expect(typeof button.props["aria-controls"]).toBe("string");
    expect(panelOf(button)).toBeDefined();
  }
});

test("a failed step waits behind the chip and still carries its error", () => {
  const renderer = create(
    <AgentTrace
      steps={[
        step({
          status: "failed",
          name: "write",
          input: { path: "notes/summary.md", content: "draft" },
          output: "EACCES: permission denied"
        })
      ]}
    />
  );

  // The failure is counted on the chip, so the run is one line until asked.
  expect(textOf(summaryButton(renderer)!)).toBe("Used 1 action, 1 failed");
  expect(isHidden(renderer.root.findByType("ol"))).toBe(true);

  act(() => summaryButton(renderer)!.props.onClick());
  const button = rowButton(renderer, 0);
  expect(button.props["aria-expanded"]).toBe(false);
  expect(textOf(button)).toContain("Failed to write a file");

  act(() => button.props.onClick());
  expect(button.props["aria-expanded"]).toBe(true);
  expect(textOf(panelOf(button))).toContain("EACCES: permission denied");
});

test("a denied step waits behind the chip too", () => {
  const renderer = create(
    <AgentTrace
      steps={[
        step({
          status: "denied",
          name: "device_action",
          input: { action: "open_settings" },
          output: "Denied by the user."
        })
      ]}
    />
  );

  expect(textOf(summaryButton(renderer)!)).toBe("Used 1 action, 1 failed");
  act(() => summaryButton(renderer)!.props.onClick());
  expect(rowButton(renderer, 0).props["aria-expanded"]).toBe(false);
});

test("a completed step starts collapsed and keeps its detail out of view", () => {
  const renderer = create(<AgentTrace steps={[step({ output: "total 24\nboard-pack.md" })]} />);
  act(() => summaryButton(renderer)!.props.onClick());
  const button = rowButton(renderer, 0);

  expect(button.props["aria-expanded"]).toBe(false);
  expect(isHidden(panelOf(button))).toBe(true);
});

test("a row toggles on each press", () => {
  const renderer = create(<AgentTrace steps={[step({ status: "failed", output: "boom" })]} />);
  act(() => summaryButton(renderer)!.props.onClick());
  const button = () => rowButton(renderer, 0);

  expect(button().props["aria-expanded"]).toBe(false);
  act(() => button().props.onClick());
  expect(button().props["aria-expanded"]).toBe(true);
  expect(isHidden(panelOf(button()))).toBe(false);

  act(() => button().props.onClick());
  expect(button().props["aria-expanded"]).toBe(false);
  expect(isHidden(panelOf(button()))).toBe(true);
});

test("the detail shows arguments and result in labelled sections", () => {
  const renderer = create(
    <AgentTrace
      steps={[
        step({
          status: "failed",
          input: { command: "npm test" },
          output: { exitCode: 1, stderr: "2 failing" }
        })
      ]}
    />
  );
  const panel = textOf(panelOf(rowButton(renderer, 0)));

  expect(panel).toContain("Sent");
  expect(panel).toContain('"command": "npm test"');
  expect(panel).toContain("Got back");
  expect(panel).toContain('"exitCode": 1');
});

test("a string result is shown as plain text, not as JSON", () => {
  const renderer = create(<AgentTrace steps={[step({ status: "failed", output: 'say "hi"' })]} />);

  expect(textOf(panelOf(rowButton(renderer, 0)))).toContain('say "hi"');
});

test("a running step with no output shows arguments but no result", () => {
  const renderer = create(
    <AgentTrace
      steps={[
        step({ status: "running", name: "search", input: { query: "invoice" }, output: null })
      ]}
    />
  );
  const button = rowButton(renderer, 0);
  const panel = textOf(panelOf(button));

  expect(button.props["aria-expanded"]).toBe(false);
  expect(panel).toContain("Sent");
  expect(panel).not.toContain("Got back");
});

test("a truncated input shows its preview and a truncated note", () => {
  const renderer = create(
    <AgentTrace
      steps={[
        step({
          status: "failed",
          input: { truncated: true, preview: '{"content": "first half' },
          output: "too large"
        })
      ]}
    />
  );
  const panel = textOf(panelOf(rowButton(renderer, 0)));

  expect(panel).toContain('{"content": "first half');
  expect(panel).toContain("Preview cut short");
});

test("the detail body never throws on a cycle", () => {
  const cyclic: Record<string, unknown> = { name: "loop" };
  cyclic.self = cyclic;
  const renderer = create(
    <AgentTrace steps={[step({ status: "failed", input: { command: "x" }, output: cyclic })]} />
  );

  expect(textOf(panelOf(rowButton(renderer, 0)))).toContain("[object Object]");
});

test("the fold rule is one helper: every run folds, and failures are counted", () => {
  expect(foldedTraceLabel([])).toBeNull();
  expect(foldedTraceLabel(namedSteps(1))).toBe("Used 1 action");
  expect(foldedTraceLabel(namedSteps(2))).toBe("Used 2 actions");
  expect(foldedTraceLabel(namedSteps(6))).toBe("Used 6 actions");

  const oneFailed = namedSteps(2);
  oneFailed[1] = step({ id: "s1", name: "bash", status: "failed" });
  expect(foldedTraceLabel(oneFailed)).toBe("Used 2 actions, 1 failed");

  // Denied is a failure the run has to report: the reply is not what was asked
  // for, and the chip is the only trace line a folded run shows.
  const denied = namedSteps(3);
  denied[0] = step({ id: "s0", name: "device_action", status: "denied" });
  expect(foldedTraceLabel(denied)).toBe("Used 3 actions, 1 failed");

  const both = namedSteps(4);
  both[1] = step({ id: "s1", name: "bash", status: "failed" });
  both[3] = step({ id: "s3", name: "read", status: "denied" });
  expect(foldedTraceLabel(both)).toBe("Used 4 actions, 2 failed");

  // A call still in flight is a line too: the chip is visible while the run is
  // live, and its count moves as calls land. The tense says the run has not
  // finished, and a failure already counted does not change that: nothing is
  // settled until every call is.
  const running = namedSteps(6);
  running[3] = step({ id: "s3", name: "bash", status: "running" });
  expect(foldedTraceLabel(running)).toBe("Using 6 actions");

  const runningWithFailure = namedSteps(2);
  runningWithFailure[0] = step({ id: "s0", name: "bash", status: "failed" });
  runningWithFailure[1] = step({ id: "s1", name: "read", status: "running" });
  expect(foldedTraceLabel(runningWithFailure)).toBe("Using 2 actions");
});

test("a single finished call folds to Used 1 action and expands into its row", () => {
  const renderer = create(<AgentTrace steps={[step({ output: "board-pack.md" })]} />);

  const summary = summaryButton(renderer);
  expect(summary).toBeDefined();
  expect(textOf(summary!)).toBe("Used 1 action");
  expect(summary!.props["aria-expanded"]).toBe(false);
  expect(isHidden(renderer.root.findByType("ol"))).toBe(true);

  act(() => summary!.props.onClick());
  expect(summaryButton(renderer)!.props["aria-expanded"]).toBe(true);
  expect(isHidden(renderer.root.findByType("ol"))).toBe(false);
  expect(rows(renderer)).toHaveLength(1);
  expect(textOf(rowButton(renderer, 0))).toContain("Ran a command");
});

test("a settled run of many calls folds behind one summary row that expands", () => {
  const renderer = create(<AgentTrace steps={namedSteps(6)} />);

  const summary = summaryButton(renderer);
  expect(summary).toBeDefined();
  expect(textOf(summary!)).toBe("Used 6 actions");
  expect(summary!.props["aria-expanded"]).toBe(false);
  expect(isHidden(renderer.root.findByType("ol"))).toBe(true);

  act(() => summary!.props.onClick());
  expect(summaryButton(renderer)!.props["aria-expanded"]).toBe(true);
  expect(isHidden(renderer.root.findByType("ol"))).toBe(false);
  expect(rows(renderer)).toHaveLength(6);
});

test("every completed run folds, not only a long one", () => {
  for (const count of [1, 2, 3, 4]) {
    const renderer = create(<AgentTrace steps={namedSteps(count)} />);
    expect(textOf(summaryButton(renderer)!)).toBe(`Used ${count} action${count === 1 ? "" : "s"}`);
    expect(isHidden(renderer.root.findByType("ol"))).toBe(true);
  }
});

test("a failed run folds to one chip and keeps its rows closed", () => {
  const steps = namedSteps(2);
  steps[1] = step({
    id: "s1",
    name: "bash",
    status: "failed",
    output: "EACCES: permission denied"
  });
  const renderer = create(<AgentTrace steps={steps} />);

  const summary = summaryButton(renderer);
  expect(summary).toBeDefined();
  expect(textOf(summary!)).toBe("Used 2 actions, 1 failed");
  expect(summary!.props["aria-expanded"]).toBe(false);
  // The list is closed, so no row is on the page until the chip is opened.
  expect(isHidden(renderer.root.findByType("ol"))).toBe(true);

  act(() => summary!.props.onClick());
  expect(isHidden(renderer.root.findByType("ol"))).toBe(false);
  expect(rows(renderer)).toHaveLength(2);

  const failed = rowButton(renderer, 1);
  expect(textOf(failed)).toContain("Failed to run a command");
  expect(failed.props["aria-expanded"]).toBe(false);
  act(() => failed.props.onClick());
  expect(textOf(panelOf(failed))).toContain("EACCES: permission denied");
});

test("a running run folds too, and its count moves as calls land", () => {
  const steps = namedSteps(6);
  steps[5] = step({ id: "s5", name: "bash", status: "running" });
  const renderer = create(<AgentTrace steps={steps} />);

  expect(textOf(summaryButton(renderer)!)).toBe("Using 6 actions");
  expect(isHidden(renderer.root.findByType("ol"))).toBe(true);
});

test("a denied run folds and reads Denied in quiet ink when opened", () => {
  const steps = namedSteps(3);
  steps[1] = step({ id: "s1", name: "device_action", status: "denied", output: "Denied." });
  const renderer = create(<AgentTrace steps={steps} />);

  expect(textOf(summaryButton(renderer)!)).toBe("Used 3 actions, 1 failed");
  act(() => summaryButton(renderer)!.props.onClick());
  expect(rows(renderer)).toHaveLength(3);

  const denied = rowButton(renderer, 1);
  const label = denied.findAll(
    (node) => node.type === "span" && textOf(node) === "Blocked a device action"
  )[0];
  expect(label.props.className).toContain("text-m1-ink-3");
  expect(denied.props["aria-expanded"]).toBe(false);
});

test("failed and denied rows also start closed and open on tap", () => {
  const steps = namedSteps(3);
  steps[0] = step({ id: "s0", name: "bash", status: "completed" });
  steps[1] = step({ id: "s1", name: "write", status: "failed", output: "read-only" });
  steps[2] = step({ id: "s2", name: "device_action", status: "denied", output: "Denied." });
  const renderer = create(<AgentTrace steps={steps} />);

  expect(textOf(summaryButton(renderer)!)).toBe("Used 3 actions, 2 failed");
  act(() => summaryButton(renderer)!.props.onClick());

  for (const index of [0, 1, 2]) {
    expect(rowButton(renderer, index).props["aria-expanded"]).toBe(false);
    expect(isHidden(panelOf(rowButton(renderer, index)))).toBe(true);
  }

  act(() => rowButton(renderer, 1).props.onClick());
  expect(rowButton(renderer, 1).props["aria-expanded"]).toBe(true);
  expect(textOf(panelOf(rowButton(renderer, 1)))).toContain("read-only");

  act(() => rowButton(renderer, 2).props.onClick());
  expect(rowButton(renderer, 2).props["aria-expanded"]).toBe(true);
  expect(textOf(panelOf(rowButton(renderer, 2)))).toContain("Denied.");
});

test("a row carries one label weight and a tertiary hint", () => {
  const renderer = create(
    <AgentTrace steps={[step({ status: "failed", input: { command: "npm test" } })]} />
  );
  const button = rowButton(renderer, 0);
  const spans = button.findAll((node) => node.type === "span");

  const label = spans.find((node) => textOf(node) === "Failed to run a command")!;
  expect(label.props.className).toContain("font-medium");
  expect(label.props.className).toContain("text-m1-ink");
  expect(label.props.className).toContain("text-m1-sm");

  const hint = spans.find((node) => textOf(node) === "npm test")!;
  expect(hint.props.className).toContain("text-m1-xs");
  expect(hint.props.className).toContain("text-m1-ink-3");
  expect(hint.props.className).toContain("truncate");
  expect(hint.props.className).not.toContain("font-medium");
});

test("rows sit 2px apart in 36/44px targets with no inner padding", () => {
  const renderer = create(<AgentTrace steps={namedSteps(2)} />);

  const stack = renderer.root.findByType("ol");
  expect(stack.props.className).toContain("gap-0.5");
  for (const node of renderer.root.findAllByType("li")) {
    expect(node.props.className).toContain("gap-0.5");
  }

  const button = rowButton(renderer, 1);
  expect(button.props.className).toContain("min-h-11");
  expect(button.props.className).toContain("md:min-h-9");
  expect(button.props.className).not.toMatch(/\bp[xy]?-/);
});

test("a long hint is capped to one line and truncated in the row", () => {
  const renderer = create(
    <AgentTrace steps={[step({ status: "completed", input: { command: "x".repeat(300) } })]} />
  );
  act(() => summaryButton(renderer)!.props.onClick());
  const hint = rowButton(renderer, 0).findAll(
    (node) => node.type === "span" && node.props.className?.includes("truncate")
  )[0];

  expect(hint.props.className).toContain("min-w-0");
  expect(textOf(hint).length).toBeLessThanOrEqual(160);
});

function permission(overrides: Partial<Parameters<typeof AgentPermissionCard>[0]> = {}) {
  return {
    toolName: "bash",
    summary: "Run npm install in the project folder.",
    secondsLeft: 12,
    deviceTool: false,
    onApprove: () => {},
    onDeny: () => {},
    ...overrides
  };
}

/** Every answer a device request offers, in the order it renders them. */
const DEVICE_ANSWERS = ["Deny", "Once", "Always"] as const;
/** A file or connector write offers this request only. */
const ONCE_ANSWERS = ["Deny", "Once"] as const;

function permissionButton(renderer: ReactTestRenderer, label: string): ReactTestInstance {
  return renderer.root.findAll(
    (node) => node.type === "button" && textOf(node).trim() === label
  )[0];
}

function answerLabels(renderer: ReactTestRenderer): string[] {
  return renderer.root.findAll((node) => node.type === "button").map(textOf);
}

test("the permission card names the tool and shows the summary and countdown", () => {
  const renderer = create(<AgentPermissionCard {...permission()} />);
  const card = renderer.root.findByProps({ role: "group" });

  expect(textOf(card)).toContain("Allow Cottage to run a command?");
  expect(textOf(card)).toContain("Run npm install in the project folder.");
  expect(textOf(card)).toContain("12s");
  for (const label of ONCE_ANSWERS) {
    expect(permissionButton(renderer, label).props.disabled).toBe(false);
  }
});

test("the countdown is the only live region on the card", () => {
  const renderer = create(<AgentPermissionCard {...permission()} />);
  const live = renderer.root.findAll((node) => node.props["aria-live"] !== undefined);

  expect(live).toHaveLength(1);
  expect(live[0].props["aria-live"]).toBe("polite");
  expect(textOf(live[0])).toBe("12s");
});

test("the countdown can leave the live region to a surrounding voice surface", () => {
  const renderer = create(
    <AgentPermissionCard {...permission({ countdownLive: false, deviceTool: true })} />
  );
  expect(renderer.root.findAll((node) => node.props["aria-live"] !== undefined)).toHaveLength(0);
  expect(textOf(renderer.root)).toContain("12s");
});

test("a device request offers both answers and no checkbox", () => {
  const renderer = create(<AgentPermissionCard {...permission({ deviceTool: true })} />);

  expect(answerLabels(renderer)).toEqual([...DEVICE_ANSWERS]);
  expect(renderer.root.findAll((node) => node.type === "input")).toHaveLength(0);
});

test("a write or connector request offers this request only", () => {
  const renderer = create(<AgentPermissionCard {...permission({ deviceTool: false })} />);

  expect(answerLabels(renderer)).toEqual([...ONCE_ANSWERS]);
  expect(permissionButton(renderer, "Always")).toBeUndefined();
});

test("the short answer labels keep their full names for assistive tech", () => {
  const renderer = create(<AgentPermissionCard {...permission({ deviceTool: true })} />);
  const names = renderer.root
    .findAll((node) => node.type === "button")
    .map((node) => node.props["aria-label"] ?? textOf(node));

  expect(names).toEqual(["Deny", "Allow just this once", "Always allow on this device"]);
});

test("a rememberable shell command names the rule it keeps", () => {
  const renderer = create(
    <AgentPermissionCard {...permission({ deviceTool: false, rememberable: true })} />
  );
  const names = renderer.root
    .findAll((node) => node.type === "button")
    .map((node) => node.props["aria-label"] ?? textOf(node));

  expect(answerLabels(renderer)).toEqual([...DEVICE_ANSWERS]);
  expect(names).toEqual(["Deny", "Allow just this once", "Always allow this command"]);
});

test("an explicit rememberable false hides Always even for a device tool", () => {
  const renderer = create(
    <AgentPermissionCard {...permission({ deviceTool: true, rememberable: false })} />
  );

  expect(answerLabels(renderer)).toEqual([...ONCE_ANSWERS]);
});

test("a remote shell remember answer sends true", () => {
  const calls: boolean[] = [];
  const renderer = create(
    <AgentPermissionCard
      {...permission({
        deviceTool: false,
        rememberable: true,
        onApprove: (remember) => calls.push(remember)
      })}
    />
  );

  act(() => permissionButton(renderer, "Always").props.onClick());

  expect(calls).toEqual([true]);
});

test("each answer sends its own remember value", () => {
  const calls: boolean[] = [];
  const renderer = create(
    <AgentPermissionCard
      {...permission({ deviceTool: true, onApprove: (remember) => calls.push(remember) })}
    />
  );

  act(() => permissionButton(renderer, "Once").props.onClick());
  act(() => permissionButton(renderer, "Always").props.onClick());

  expect(calls).toEqual([false, true]);
});

test("this request is the tinted answer and the device grant stays quiet", () => {
  const renderer = create(<AgentPermissionCard {...permission({ deviceTool: true })} />);
  const once = permissionButton(renderer, "Once").props.className;
  const device = permissionButton(renderer, "Always").props.className;

  expect(once).toContain("bg-m1-signal-soft");
  expect(device).not.toContain("bg-m1-signal");
});

test("zero seconds left or a busy card disables every answer and reads Expired", () => {
  for (const overrides of [{ secondsLeft: 0 }, { busy: true }]) {
    const renderer = create(
      <AgentPermissionCard {...permission({ ...overrides, deviceTool: true })} />
    );
    for (const label of DEVICE_ANSWERS) {
      expect(permissionButton(renderer, label).props.disabled).toBe(true);
    }
    if (overrides.secondsLeft === 0) {
      expect(textOf(renderer.root.findByProps({ "aria-live": "polite" }))).toBe("Expired");
    }
  }
});

test("a pending card keeps active ink and a disabled one dims the summary", () => {
  const pending = create(<AgentPermissionCard {...permission()} />);
  expect(summaryOf(pending).props.className).toContain("text-m1-ink-2");

  for (const overrides of [{ secondsLeft: 0 }, { busy: true }]) {
    const renderer = create(<AgentPermissionCard {...permission(overrides)} />);
    expect(summaryOf(renderer).props.className).toContain("text-m1-disabled-ink");
  }
});

function summaryOf(renderer: ReactTestRenderer): ReactTestInstance {
  return renderer.root
    .findAll((node) => node.type === "p")
    .find((node) => textOf(node) === "Run npm install in the project folder.")!;
}

test("a negative or non-finite countdown reads as expired", () => {
  const negative = create(
    <AgentPermissionCard {...permission({ secondsLeft: -3, deviceTool: true })} />
  );
  const notANumber = create(
    <AgentPermissionCard {...permission({ secondsLeft: Number.NaN, deviceTool: true })} />
  );

  expect(textOf(negative.root.findByProps({ "aria-live": "polite" }))).toBe("Expired");
  expect(permissionButton(notANumber, "Always").props.disabled).toBe(true);
});

test("each answer fires exactly once per press", () => {
  const calls: string[] = [];
  const renderer = create(
    <AgentPermissionCard
      {...permission({
        deviceTool: true,
        onApprove: (remember) => calls.push(remember ? "device" : "once"),
        onDeny: () => calls.push("deny")
      })}
    />
  );

  act(() => permissionButton(renderer, "Once").props.onClick());
  act(() => permissionButton(renderer, "Always").props.onClick());
  act(() => permissionButton(renderer, "Deny").props.onClick());

  expect(calls).toEqual(["once", "device", "deny"]);
});

test("a disabled answer does not fire", () => {
  const calls: string[] = [];
  const renderer = create(
    <AgentPermissionCard
      {...permission({
        secondsLeft: 0,
        deviceTool: true,
        onApprove: () => calls.push("approve"),
        onDeny: () => calls.push("deny")
      })}
    />
  );

  for (const label of DEVICE_ANSWERS) {
    expect(permissionButton(renderer, label).props.disabled).toBe(true);
  }
  expect(calls).toEqual([]);
});

test("a step's status mark swaps with the motion kit when the status changes", () => {
  const statusSlot = (renderer: ReactTestRenderer) =>
    rows(renderer)[0].findAll(
      (node) => typeof node.props.className === "string" && node.props.className.includes("m1-swap")
    )[0];

  const iconSlot = (renderer: ReactTestRenderer) =>
    rows(renderer)[0].findAll(
      (node) =>
        typeof node.props.className === "string" &&
        node.props.className.includes("flex h-4 w-4 shrink-0")
    )[0];

  const renderer = create(<AgentTrace steps={[step({ status: "running" })]} />);
  const before = statusSlot(renderer);
  // Mounting a stored trace from history must not replay the swap.
  expect(before).toBeUndefined();
  expect(iconSlot(renderer)).toBeDefined();

  act(() => {
    renderer.update(<AgentTrace steps={[step({ status: "completed" })]} />);
  });
  const after = statusSlot(renderer);
  expect(after).toBeDefined();
  expect(after).not.toBe(before);
  renderer.unmount();
});

test("expanding a trace row plays the reveal and closing keeps it hidden", () => {
  const renderer = create(<AgentTrace steps={[step({ status: "completed" })]} />);
  const button = rowButton(renderer, 0);
  expect(isHidden(panelOf(button))).toBe(true);
  expect(String(panelOf(button).props.className)).not.toContain("m1-enter");

  act(() => {
    button.props.onClick();
  });
  const expandedButton = rowButton(renderer, 0);
  expect(isHidden(panelOf(expandedButton))).toBe(false);
  expect(String(panelOf(expandedButton).props.className)).toContain("m1-enter");
  renderer.unmount();
});

test("opening the folded trace list plays the reveal", () => {
  const renderer = create(<AgentTrace steps={namedSteps(2, "running")} />);
  const list = renderer.root.findByType("ol");
  expect(isHidden(list)).toBe(true);
  expect(String(list.props.className)).not.toContain("m1-enter");

  const summary = summaryButton(renderer) as ReactTestInstance;
  act(() => {
    summary.props.onClick();
  });
  const opened = renderer.root.findByType("ol");
  expect(isHidden(opened)).toBe(false);
  expect(String(opened.props.className)).toContain("m1-enter");
  renderer.unmount();
});
