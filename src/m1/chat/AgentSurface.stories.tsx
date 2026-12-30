import { useEffect, useRef, type ReactNode } from "react";
import type { Meta, StoryObj } from "@storybook/react";
import { M1Composer } from "../M1Composer";
import { initialTrustState, trustSurface } from "../trustStatus";
import { AgentPermissionCard, type AgentTraceStep } from "./AgentTrace";
import { M1AssistantMessage, M1AssistantStreaming, M1UserMessage } from "./M1Turn";

/**
 * The agent surface as one transcript: what a real exchange looks like when a
 * reply carries tool calls. The trace sits in the reply's own column, 8px above
 * the prose, and the permission card sits in the composer's column when a call
 * waits for the reader.
 *
 * These stories exist because the tool states were only ever shown as parts:
 * `AgentTrace` aligned to a `pl-11` guess, the permission card without the
 * transcript it interrupts, the turn without a following exchange. Here every
 * frame is the production stack — the transcript column, the day stack's 32px
 * exchange gap, and the composer dock — so the alignment and the rhythm can be
 * measured instead of inferred.
 */
const meta = {
  title: "M1/Agent surface",
  component: M1AssistantMessage,
  parameters: { layout: "fullscreen" }
} satisfies Meta<typeof M1AssistantMessage>;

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

const VERIFIED_SURFACE = trustSurface({
  ...initialTrustState,
  status: "verified",
  digestTrust: "match"
});

/**
 * The production shell around the log: the 896px transcript frame, the 644px
 * reading column, the day stack's 32px between exchanges, and the composer dock
 * under it. Copied from `M1Chat`'s render rather than from another story,
 * because a story frame that drifts from the shell measures a layout no reader
 * ever sees.
 */
function Transcript({ children, footer }: { children: ReactNode; footer?: ReactNode }) {
  return (
    <div data-m1-app className="flex h-dvh w-full flex-col bg-m1-canvas text-m1-ink">
      <div className="m1-scroll min-h-0 flex-1 overflow-y-auto overscroll-contain [@media(max-width:767px)]:![scrollbar-gutter:auto] [@media(max-width:767px)]:![scrollbar-width:none] [@media(max-width:767px)]:[&::-webkit-scrollbar]:hidden">
        <div className="mx-auto flex min-h-full w-full max-w-[896px] flex-col overflow-clip px-4 pt-6 pb-8 md:px-6">
          <div className="mx-auto w-full max-w-[644px]">
            <div data-m1-day-stack className="flex flex-col gap-8">
              {children}
            </div>
          </div>
        </div>
      </div>
      {footer === undefined ? null : (
        <div className="shrink-0">
          <div className="mx-auto flex w-full max-w-[816px] flex-col gap-2 px-4 pb-[calc(var(--m1-safe-b)+16px)] md:px-6 md:pb-[calc(var(--m1-safe-b)+24px)]">
            {footer}
          </div>
        </div>
      )}
    </div>
  );
}

/**
 * The phone has no hover, so a turn's controls open on a tap. Dispatching the
 * same pointer pair the reveal hook listens for is how the transcript's own
 * story reaches this state, and it is the only way a screenshot can show a
 * control that the product only paints while a turn is open.
 */
function useTapReveal<T extends HTMLElement>(selector: string) {
  const ref = useRef<T>(null);
  useEffect(() => {
    const turn = ref.current?.querySelector(selector);
    if (turn === null || turn === undefined) return;
    for (const type of ["pointerdown", "pointerup"]) {
      turn.dispatchEvent(
        new PointerEvent(type, {
          bubbles: true,
          pointerType: "touch",
          pointerId: 1,
          clientX: 0,
          clientY: 0
        })
      );
    }
  }, [selector]);
  return ref;
}

const COMPOSER = {
  onChange: () => {},
  onSubmit: () => {},
  onStop: () => {},
  inFlight: false,
  canSend: true,
  verifying: false,
  trustSurface: VERIFIED_SURFACE,
  trustOpen: false,
  onToggleTrust: () => {},
  onRetryTrust: () => {},
  onAcceptTrust: () => {},
  onOpenTrustDetails: () => {},
  now: new Date("2026-12-07T09:20:00Z"),
  variant: "thread" as const
};

const READ_PACK = step({
  id: "s1",
  name: "read",
  input: { path: "board-pack.md" },
  output: "# Board pack\nRevenue held at plan. Two roles stay open."
});

const ASSISTANT_PROSE =
  "The pack moved one item forward: the second site is deferred, and the hiring plan is unchanged.\n\n" +
  "- Revenue held at plan.\n" +
  "- Two roles stay open.\n" +
  "- The second site moved to `Q2`.\n\n" +
  "The only new spend is the survey, which the budget already covers.";

/**
 * A settled run and the exchange after it. The reply's row is open, because a
 * reader who just read an answer is the one who wants its controls; the next
 * prompt is what the 32px boundary is measured against.
 */
function Settled() {
  const ref = useTapReveal<HTMLDivElement>('[data-m1-turn="assistant"]');
  return (
    <Transcript>
      <div data-m1-exchange className="flex flex-col gap-4">
        <M1UserMessage
          text="What changed in the board pack this week?"
          writeText={async () => {}}
        />
        <div ref={ref}>
          <M1AssistantMessage
            text={ASSISTANT_PROSE}
            steps={[READ_PACK]}
            writeText={async () => {}}
            onRegenerate={() => {}}
            onBranch={() => {}}
          />
        </div>
      </div>
      <div data-m1-exchange className="flex flex-col gap-4">
        <M1UserMessage
          text="Keep the second site on hold until the survey lands."
          writeText={async () => {}}
        />
      </div>
    </Transcript>
  );
}

export const SettledTranscript: Story = {
  name: "Settled trace, prose, actions, next prompt",
  args: { text: ASSISTANT_PROSE },
  render: () => <Settled />
};

/**
 * A call that failed, folded to one chip that counts it: `Used 1 tool,
 * 1 failed`. Opening the chip shows the rows, and `verbose` opens the failed
 * one, which is what the `showToolDetail` preference does; the panel is the
 * only surface in the trace and it starts on the prose's own left edge.
 *
 * The composer is part of the frame because this is the state its absence would
 * misreport: the folded chip adds one line above the prose, and the sheet under
 * the transcript must stay where it is at 390 while the log scrolls behind it.
 */
export const FailedTool: Story = {
  name: "Failed tool, folded to one chip, with prose",
  args: { text: "" },
  render: () => (
    <Transcript footer={<M1Composer {...COMPOSER} value="" canSend={false} />}>
      <div data-m1-exchange className="flex flex-col gap-4">
        <M1UserMessage text="Save the summary into the notes folder." writeText={async () => {}} />
        <M1AssistantMessage
          text="I could not save the summary: the notes folder is read-only, so nothing was written."
          writeText={async () => {}}
          verbose
          steps={[
            step({
              id: "s1",
              name: "write",
              status: "failed",
              input: { path: "notes/summary.md", content: "Two hires, same runway." },
              output: [
                "Error: EACCES: permission denied, open 'notes/summary.md'",
                "    at Object.writeFileSync (node:fs:2405:20)",
                "    at writeNote (agent/tools/write.ts:88:14)",
                "    at runTool (agent/tools/run.ts:41:22)",
                "    at async handleToolCall (agent/runtime.ts:212:9)",
                "    at async AgentSession.dispatch (agent/session.ts:376:11)",
                "    at async AgentLoop.step (agent/loop.ts:154:7)",
                "    at async AgentLoop.run (agent/loop.ts:98:5)",
                "    at async runTurn (agent/runtime.ts:301:3)",
                "    at async onSend (src/m1/agent.ts:47:19)",
                "    at async emit (agent/events.ts:64:11)",
                "    at async flush (agent/queue.ts:118:7)",
                "    at async drain (agent/queue.ts:91:9)",
                "    at async tick (agent/scheduler.ts:53:5)",
                "    at async loop (agent/scheduler.ts:31:3)",
                "    at async frame (agent/loop.ts:212:7)",
                "    at async commit (store/write.ts:142:9)",
                "    at async apply (store/apply.ts:77:13)",
                "    at async settle (store/settle.ts:39:5)",
                "    at async close (store/settle.ts:88:3)"
              ].join("\n")
            })
          ]}
        />
      </div>
    </Transcript>
  )
};

/**
 * The reader's own decision, not a fault. The denied row keeps its place in
 * the run and stays open, but it steps down to tertiary ink with Ban as its
 * only mark: a refusal is quieter than a failure because nothing broke.
 */
export const DeniedTool: Story = {
  name: "Denied device action, expanded",
  args: { text: "" },
  render: () => (
    <Transcript>
      <div data-m1-exchange className="flex flex-col gap-4">
        <M1UserMessage text="Turn the flashlight on." writeText={async () => {}} />
        <M1AssistantMessage
          text="I did not turn the flashlight on, so the setting is unchanged."
          writeText={async () => {}}
          steps={[
            step({
              id: "s1",
              name: "device_action",
              status: "denied",
              input: { action: "flashlight_set" },
              output: "Denied by the reader."
            })
          ]}
        />
      </div>
    </Transcript>
  )
};

/**
 * Six calls behind one answer: the run folds to a single summary row so it
 * cannot push the answer off the screen. The row is a 44px target on a phone
 * and opens the list under it. Only a settled, all-completed run folds; a
 * failure keeps its rows on screen.
 */
export const LongTrace: Story = {
  name: "Six tools folded to Used 6 tools",
  args: { text: "" },
  render: () => (
    <Transcript>
      <div data-m1-exchange className="flex flex-col gap-4">
        <M1UserMessage text="Get the pack ready for Monday." writeText={async () => {}} />
        <M1AssistantMessage
          text="The pack is updated and the lint pass is clean."
          writeText={async () => {}}
          steps={[
            step({
              id: "s1",
              name: "read",
              input: { path: "board-pack.md" },
              output: "# Board pack"
            }),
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
              name: "write",
              input: { path: "notes/agenda.md" },
              output: "15 lines"
            })
          ]}
        />
      </div>
    </Transcript>
  )
};

/**
 * The same six-call run with one failure: the trace keeps its rows instead of
 * folding, and the failed call is open, so the reason is on screen without a
 * tap. The result is long enough to prove the panel scrolls inside its cap
 * rather than growing with the error text.
 */
export const LongTraceFailed: Story = {
  name: "Six tools, one failed and expanded",
  args: { text: "" },
  render: () => (
    <Transcript>
      <div data-m1-exchange className="flex flex-col gap-4">
        <M1UserMessage text="Get the pack ready for Monday." writeText={async () => {}} />
        <M1AssistantMessage
          text="The pack is updated, but the lint pass found two problems it could not fix."
          writeText={async () => {}}
          steps={[
            step({
              id: "s1",
              name: "read",
              input: { path: "board-pack.md" },
              output: "# Board pack"
            }),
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
              status: "failed",
              input: { command: "npm run lint" },
              output: [
                "> lint",
                "> eslint './src/**/*.{ts,tsx}'",
                "",
                "/src/m1/chat/AgentSurface.stories.tsx",
                "  241:3  error  A folded run hid a failed call before the rewrite  (test-rule/one)",
                "  242:3  error  A folded run hid a failed call before the rewrite  (test-rule/two)",
                "",
                "✖ 2 problems (2 errors, 0 warnings)",
                "",
                "elapsed: 1.24s",
                "exit code: 1"
              ].join("\n")
            }),
            step({
              id: "s6",
              name: "bash",
              input: { command: "npm run lint -- --fix" },
              output: "0 problems"
            })
          ]}
        />
      </div>
    </Transcript>
  )
};

/**
 * The live edge: one call is running, the answer is halfway through its first
 * sentence, and nothing follows the last glyph. The trace row and the prose
 * keep the settled frame's geometry, so nothing moves when the run lands.
 */
export const LiveRun: Story = {
  name: "Running trace above streaming prose",
  args: { text: "" },
  render: () => (
    <Transcript>
      <div data-m1-exchange className="flex flex-col gap-4">
        <M1UserMessage
          text="What changed in the board pack this week?"
          writeText={async () => {}}
        />
        <M1AssistantStreaming
          steps={[
            step({
              id: "s1",
              name: "read",
              status: "running",
              input: { path: "board-pack.md" }
            })
          ]}
          text="The pack moved one item forward: the second site is deferred"
        />
      </div>
    </Transcript>
  )
};

/**
 * The moment the agent asks: the call interrupted a run, so the trace is above
 * it, the draft the reader already typed is still in the composer, and the
 * sheet carries Stop rather than Send because a reply is still open. The
 * answer bar tints this request only, so the frame carries no second coral
 * fill besides the running dot.
 */
export const PermissionDraft: Story = {
  name: "Permission card above a composer with a draft",
  args: { text: "" },
  render: () => (
    <Transcript
      footer={
        <div className="flex w-full flex-col gap-3">
          <AgentPermissionCard
            toolName="bash"
            summary="Run npm run build in the project folder. It writes to dist and can take a minute."
            secondsLeft={12}
            deviceTool={false}
            onApprove={() => {}}
            onDeny={() => {}}
          />
          <M1Composer
            {...COMPOSER}
            value="Then run the lint pass as well."
            inFlight
            canSend={false}
            agentMode
            agentAvailable
          />
        </div>
      }
    >
      <div data-m1-exchange className="flex flex-col gap-4">
        <M1UserMessage text="Get the pack ready for Monday." writeText={async () => {}} />
        <M1AssistantMessage
          text="The pack needs one build before it is ready."
          writeText={async () => {}}
          steps={[
            step({
              id: "s1",
              name: "read",
              input: { path: "board-pack.md" },
              output: "# Board pack"
            }),
            step({
              id: "s2",
              name: "bash",
              status: "running",
              input: { command: "npm run build" }
            })
          ]}
        />
      </div>
    </Transcript>
  )
};

/**
 * A turn that is only its calls: a device action ran and there is no sentence
 * to add. The trace is the answer, so it carries no empty Markdown block and
 * the actions sit directly under the last row.
 */
function ToolOnlyTurn() {
  const ref = useTapReveal<HTMLDivElement>('[data-m1-turn="assistant"]');
  return (
    <Transcript>
      <div data-m1-exchange className="flex flex-col gap-4">
        <M1UserMessage
          text="Put the flashlight on and tell me the battery."
          writeText={async () => {}}
        />
        <div ref={ref}>
          <M1AssistantMessage
            text=""
            writeText={async () => {}}
            onRegenerate={() => {}}
            steps={[
              step({
                id: "s1",
                name: "device_action",
                input: { action: "flashlight_set" },
                output: "on"
              }),
              step({
                id: "s2",
                name: "device_action",
                input: { action: "device_status" },
                output: "battery 82%"
              })
            ]}
          />
        </div>
      </div>
    </Transcript>
  );
}

export const ToolOnly: Story = {
  name: "Tool-only turn with actions",
  args: { text: "" },
  render: () => <ToolOnlyTurn />
};
