import type { ReactNode } from "react";
import type { Meta, StoryObj } from "@storybook/react";
import { AgentPermissionCard, AgentTrace, type AgentTraceStep } from "./AgentTrace";
import { M1AssistantMessage } from "./M1Turn";

/**
 * The tool calls behind one reply. Each story is a transcript state: the trace
 * sits in the reading column above the answer, and the permission card sits
 * where the composer's attention goes while a call waits for the reader.
 *
 * Every run is one line — `Used N tools`, or `Used N tools, M failed` when a
 * call failed or was denied — so these stories show the folded state, which is
 * the default. The rows are the reader's detail, and the `showToolDetail`
 * preference is what opens the failed ones inside the list. These stories
 * render the whole turn rather than a bare trace, because the trace has no
 * inset of its own: it sits in the reply's text column, 8px above the prose,
 * and only the turn knows where that column starts.
 */
const meta = {
  title: "M1/Agent trace",
  component: AgentTrace,
  parameters: { layout: "fullscreen" }
} satisfies Meta<typeof AgentTrace>;

export default meta;
type Story = StoryObj<typeof meta>;

const STARTED = "2026-12-07T09:14:02.000Z";

function step(
  overrides: Partial<AgentTraceStep> & Pick<AgentTraceStep, "id" | "name">
): AgentTraceStep {
  return {
    status: "completed",
    input: null,
    output: null,
    startedAt: STARTED,
    ...overrides
  };
}

function Column({ children }: { children: ReactNode }) {
  return (
    <div data-m1-app className="flex min-h-dvh w-full flex-col bg-m1-canvas text-m1-ink">
      <div className="mx-auto flex w-full max-w-[720px] flex-col px-4 py-6">
        <div className="flex max-w-[640px] flex-col gap-4">{children}</div>
      </div>
    </div>
  );
}

export const SingleTool: Story = {
  name: "Single completed tool, folded to Used 1 tool",
  args: {
    steps: [
      step({
        id: "s1",
        name: "bash",
        status: "completed",
        input: { command: "ls -la board-pack" },
        output:
          "total 16\n-rw-r--r--  1 user staff  2481 Dec  6 09:02 board-pack.md\n-rw-r--r--  1 user staff   912 Dec  6 09:02 budget.csv"
      })
    ]
  },
  render: (args) => (
    <Column>
      <M1AssistantMessage
        text="The folder holds two files: the board pack and the budget sheet."
        steps={args.steps}
      />
    </Column>
  )
};

export const Running: Story = {
  name: "Running tool, folded to one chip",
  args: {
    steps: [
      step({
        id: "s1",
        name: "search",
        status: "running",
        input: { query: "invoice INV-2481" }
      })
    ]
  },
  render: (args) => (
    <Column>
      <M1AssistantMessage text="" steps={args.steps} />
    </Column>
  )
};

export const RunningLongHint: Story = {
  name: "Running tool, hint truncated on one line",
  args: {
    steps: [
      step({
        id: "s1",
        name: "read",
        status: "running",
        input: {
          path: "workspace/board-pack-archive/2026/q4/budget-and-hiring-plan-with-annotations.md"
        }
      })
    ]
  },
  render: (args) => (
    <Column>
      <M1AssistantMessage text="" steps={args.steps} />
    </Column>
  )
};

export const Failed: Story = {
  name: "Failed tool, folded to one chip",
  args: {
    steps: [
      step({
        id: "s1",
        name: "write",
        status: "failed",
        input: { path: "notes/summary.md", content: "Two hires, same runway." },
        output: "EACCES: permission denied, open 'notes/summary.md'"
      })
    ]
  },
  render: (args) => (
    <Column>
      <M1AssistantMessage
        text="I could not save the summary. The folder is read-only."
        steps={args.steps}
      />
    </Column>
  )
};

export const Denied: Story = {
  name: "Denied device action, folded to one chip",
  args: {
    steps: [
      step({
        id: "s1",
        name: "device_action",
        status: "denied",
        input: { action: "open_settings" },
        output: "Denied by the reader."
      })
    ]
  },
  render: (args) => (
    <Column>
      <M1AssistantMessage
        text="I did not open Settings, so the change is not made."
        steps={args.steps}
      />
    </Column>
  )
};

export const ManyTools: Story = {
  name: "Six completed tools, folded to Used 6 tools",
  args: {
    steps: [
      step({ id: "s1", name: "read", input: { path: "board-pack.md" }, output: "# Board pack" }),
      step({ id: "s2", name: "read", input: { path: "budget.csv" }, output: "line,amount" }),
      step({ id: "s3", name: "search", input: { query: "runway" }, output: "3 matches" }),
      step({
        id: "s4",
        name: "edit",
        input: { path: "board-pack.md" },
        output: "Applied 2 edits"
      }),
      step({
        id: "s5",
        name: "bash",
        input: { command: "npm run lint" },
        output: "0 problems"
      }),
      step({
        id: "s6",
        name: "bash",
        input: { command: "npm run lint -- --fix" },
        output: "0 problems"
      })
    ]
  },
  render: (args) => (
    <Column>
      <M1AssistantMessage text="The pack is updated and lint passes." steps={args.steps} />
    </Column>
  )
};

export const ToolOnlyTurn: Story = {
  name: "Tool-only turn",
  args: {
    steps: [
      step({ id: "s1", name: "device_action", input: { action: "flashlight_set" }, output: "on" }),
      step({
        id: "s2",
        name: "device_action",
        input: { action: "device_status" },
        output: "battery 82%"
      })
    ]
  },
  render: (args) => (
    <Column>
      {/* The trace is the whole answer: no empty Markdown block takes the 8px
          gap the prose would have had. */}
      <M1AssistantMessage text="" steps={args.steps} />
    </Column>
  )
};

type PermissionStory = StoryObj<typeof AgentPermissionCard>;

const PERMISSION_ARGS = {
  toolName: "bash",
  summary: "Run npm install in the project folder. This can take a minute.",
  deviceTool: false,
  onApprove: () => {},
  onDeny: () => {}
};

export const Permission: PermissionStory = {
  name: "Permission request",
  args: { ...PERMISSION_ARGS, secondsLeft: 12 },
  render: (args) => (
    <Column>
      <div className="max-w-[520px]">
        <AgentPermissionCard {...args} />
      </div>
    </Column>
  )
};

export const PermissionDevice: PermissionStory = {
  name: "Permission request, device tool",
  args: {
    ...PERMISSION_ARGS,
    toolName: "message_compose",
    summary: "Compose a message to Sam about the pilot.",
    deviceTool: true,
    secondsLeft: 12
  },
  render: (args) => (
    <Column>
      <div className="max-w-[520px]">
        <AgentPermissionCard {...args} />
      </div>
    </Column>
  )
};

export const PermissionExpired: PermissionStory = {
  name: "Permission request, expired",
  args: { ...PERMISSION_ARGS, secondsLeft: 0 },
  render: (args) => (
    <Column>
      <div className="max-w-[520px]">
        <AgentPermissionCard {...args} />
      </div>
    </Column>
  )
};
