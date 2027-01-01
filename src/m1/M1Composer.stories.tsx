import type { Meta, StoryObj } from "@storybook/react";
import type { ReactNode } from "react";
import { capDocumentText, composeMessageText, createDocumentDraft } from "./attachments";
import { M1Composer } from "./M1Composer";
import { M1PermissionPicker } from "./M1PermissionPicker";
import { initialTrustState, trustSurface } from "./trustStatus";
import type { M1Model } from "./models";
import { M1DayDivider } from "./chat/M1DayDivider";
import { AgentPermissionCard } from "./chat/AgentTrace";
import { M1AssistantMessage, M1AssistantPending, M1UserMessage } from "./chat/M1Turn";
import { M1EmptyState } from "./chat/M1EmptyState";
import { DevicePicker } from "./remoteControl/DevicePicker";
import { DEVICE_OFFLINE_REASON, type ExecutionDeviceEntry } from "./remoteControl/deviceModel";
import { ProjectPicker } from "./project/ProjectPicker";

/**
 * The composer's queue, in the state it exists for: a reply is arriving and the
 * next thought is typed. The queued rows sit above the sheet, numbered and
 * muted, and the caption says when the text actually leaves — a queued message
 * is never drawn as a sent one.
 */
const meta = {
  title: "M1/Composer",
  component: M1Composer,
  parameters: { layout: "fullscreen" }
} satisfies Meta<typeof M1Composer>;

export default meta;
type Story = StoryObj<typeof meta>;

const VERIFIED_SURFACE = trustSurface({
  ...initialTrustState,
  status: "verified",
  digestTrust: "match"
});

const QUEUED = [
  { id: "queued-1", text: "Then draft the reply to the recruiter" },
  { id: "queued-2", text: "And keep it to two sentences" }
] as const;

/**
 * The catalog as the router publishes it, shortened for the fixture. The
 * names and windows are the real ones; the descriptions are the router's.
 */
const MODELS: readonly M1Model[] = [
  {
    id: "gpt-oss-120b",
    name: "GPT-OSS 120B",
    shortName: "GPT-OSS",
    description:
      "Open-weight model designed for powerful reasoning, agentic tasks, and versatile developer use cases.",
    contextWindow: 131_072,
    experimental: false,
    reasoning: {
      mandatory: true,
      defaultEnabled: true,
      supportedEfforts: ["high", "medium", "low"],
      defaultEffort: null
    }
  },
  {
    id: "deepseek-v4-1-flash",
    name: "DeepSeek V4.1 Flash",
    shortName: "DeepSeek",
    description: "An efficient mixture-of-experts model with a 1M-token context window.",
    contextWindow: 1_048_576,
    experimental: false,
    reasoning: {
      mandatory: false,
      defaultEnabled: null,
      supportedEfforts: ["max", "xhigh", "high", "low"],
      defaultEffort: null
    }
  },
  {
    id: "glm-5-3",
    name: "GLM-5.3",
    shortName: "GLM-5.3",
    description: "A flagship model for agentic coding and long-horizon tasks.",
    contextWindow: 1_048_576,
    experimental: false,
    reasoning: {
      mandatory: true,
      defaultEnabled: true,
      supportedEfforts: ["max", "high", "low"],
      defaultEffort: null
    }
  },
  {
    id: "kimi-k3-1-pro",
    name: "Kimi K3.1 Pro",
    shortName: "Kimi",
    description: "A multimodal model for long-horizon coding and knowledge work.",
    contextWindow: 262_144,
    experimental: false,
    reasoning: {
      mandatory: true,
      defaultEnabled: true,
      supportedEfforts: ["max", "high", "low"],
      defaultEffort: null
    }
  },
  {
    id: "inkling-2-small",
    name: "Inkling 2 Small",
    shortName: "Inkling",
    description: "A multimodal model with variable reasoning effort.",
    contextWindow: 524_288,
    experimental: true,
    reasoning: {
      mandatory: false,
      defaultEnabled: null,
      supportedEfforts: ["max", "xhigh", "high", "medium", "low", "minimal"],
      defaultEffort: null
    }
  }
];

/** The thread frame from the chat shell, without the shell's state. */
function Thread({
  streaming,
  thinking = false,
  children
}: {
  streaming: boolean;
  thinking?: boolean;
  children: ReactNode;
}) {
  return (
    <div data-m1-app className="flex h-dvh w-full flex-col bg-m1-canvas text-m1-ink">
      <div className="m1-scroll flex min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto flex min-h-full w-full max-w-[720px] flex-col justify-end px-4 pb-10 pt-5 md:px-6 m1-wide:px-0">
          <div className="m1-wide:pl-16 m1-wide:pr-4">
            <div className="max-w-[640px]">
              <M1DayDivider label="Today" />
              <M1UserMessage text="Is this offer a promotion or a lateral move?" />
              <M1AssistantMessage text="A lateral move with a new title. The band is what changed, and the band is what you negotiate against." />
              <M1UserMessage text="Then how do I ask for the title to match?" />
              {streaming ? (
                <M1AssistantPending thinking={thinking} />
              ) : (
                <M1AssistantMessage text="Ask for the band first. A title follows a band, not the other way round." />
              )}
            </div>
          </div>
        </div>
      </div>
      <div className="shrink-0 m1-wide:pr-2.5">
        <div className="mx-auto w-full max-w-[720px] px-4 pb-[calc(var(--m1-safe-b)+12px)] md:px-6 m1-wide:pl-16 m1-wide:pr-4 m1-wide:pb-5">
          {children}
        </div>
      </div>
    </div>
  );
}

export const QueuedWhileReplying: Story = {
  name: "Queued while a reply streams",
  args: {
    value: "Ask for the band first",
    onChange: () => {},
    onSubmit: () => {},
    onStop: () => {},
    inFlight: true,
    canSend: false,
    verifying: false,
    trustSurface: VERIFIED_SURFACE,
    trustOpen: false,
    onToggleTrust: () => {},
    onRetryTrust: () => {},
    onAcceptTrust: () => {},
    onOpenTrustDetails: () => {},
    now: new Date("2026-12-03T14:32:00Z"),
    variant: "thread",
    queue: {
      items: QUEUED,
      state: "sending",
      error: null,
      canQueue: true,
      onQueue: () => {},
      onRemove: () => {},
      onResume: () => {}
    }
  },
  render: (args) => (
    <Thread streaming>
      <M1Composer {...args} />
    </Thread>
  )
};

export const PermissionNearComposer: Story = {
  name: "Permission card above the composer",
  args: {
    value: "Then run it",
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
    now: new Date("2026-12-03T14:32:00Z"),
    variant: "thread",
    agentMode: true,
    agentAvailable: true
  },
  render: (args) => (
    <Thread streaming={false}>
      {/* The transient question is 12px above the sheet, in the composer's own
          column, so approving it never moves the action row underneath. */}
      <div className="flex flex-col gap-3">
        <AgentPermissionCard
          toolName="bash"
          deviceTool={false}
          summary="Run npm install in the project folder. This can take a minute."
          secondsLeft={12}
          onApprove={() => {}}
          onDeny={() => {}}
        />
        <M1Composer {...args} />
      </div>
    </Thread>
  )
};

export const QueuePaused: Story = {
  name: "Queue paused after Stop",
  args: {
    value: "",
    onChange: () => {},
    onSubmit: () => {},
    onStop: () => {},
    inFlight: false,
    canSend: false,
    verifying: false,
    trustSurface: VERIFIED_SURFACE,
    trustOpen: false,
    onToggleTrust: () => {},
    onRetryTrust: () => {},
    onAcceptTrust: () => {},
    onOpenTrustDetails: () => {},
    now: new Date("2026-12-03T14:32:00Z"),
    variant: "thread",
    queue: {
      items: QUEUED,
      state: "paused",
      error: null,
      canQueue: false,
      onQueue: () => {},
      onRemove: () => {},
      onResume: () => {}
    }
  },
  render: (args) => (
    <Thread streaming={false}>
      <M1Composer {...args} />
    </Thread>
  )
};

/**
 * A refused file, in the state a picker leaves behind: one line naming the
 * formats, and no shelf, because nothing was staged. The refusal renders with
 * the shelf empty, which is the case a message inside the shelf would miss. An
 * image is the example because this build cannot send one: the reviewed model
 * reads text only, so the picker takes documents and refuses the rest.
 */
/**
 * A model that publishes reasoning tiers gets the second choice a send carries.
 * The list is open here so the reviewed labels are visible: Auto adds no field
 * and the tiers are exactly the catalog's. A model whose published list
 * includes `none` also gets Off.
 */
export const ThinkingLevel: Story = {
  name: "Thinking level",
  args: {
    value: "Compare the two offers",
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
    now: new Date("2026-12-03T14:32:00Z"),
    variant: "thread",
    models: MODELS,
    model: "gpt-oss-120b",
    thinking: "medium",
    onSelectThinking: () => {},
    defaultThinkingPickerOpen: true
  },
  render: (args) => (
    <Thread streaming={false}>
      <M1Composer {...args} />
    </Thread>
  )
};

/**
 * The pending line while a reasoning model works. The dots keep their cadence,
 * and the label says what is happening instead of the generic response copy.
 */
export const ThinkingPending: Story = {
  name: "Thinking before the first token",
  args: {
    value: "",
    onChange: () => {},
    onSubmit: () => {},
    onStop: () => {},
    inFlight: true,
    canSend: false,
    verifying: false,
    trustSurface: VERIFIED_SURFACE,
    trustOpen: false,
    onToggleTrust: () => {},
    onRetryTrust: () => {},
    onAcceptTrust: () => {},
    onOpenTrustDetails: () => {},
    now: new Date("2026-12-03T14:32:00Z"),
    variant: "thread",
    models: MODELS,
    model: "gpt-oss-120b",
    thinking: "medium"
  },
  render: (args) => (
    <Thread streaming thinking>
      <M1Composer {...args} />
    </Thread>
  )
};

export const ImageRefused: Story = {
  name: "Image refused",
  args: {
    value: "",
    onChange: () => {},
    onSubmit: () => {},
    onStop: () => {},
    inFlight: false,
    canSend: false,
    verifying: false,
    trustSurface: VERIFIED_SURFACE,
    trustOpen: false,
    onToggleTrust: () => {},
    onRetryTrust: () => {},
    onAcceptTrust: () => {},
    onOpenTrustDetails: () => {},
    now: new Date("2026-12-03T14:32:00Z"),
    variant: "thread"
  },
  render: (args) => (
    <Thread streaming={false}>
      <M1Composer {...args} />
    </Thread>
  ),
  play: async ({ canvasElement }) => {
    const input = canvasElement.querySelector<HTMLInputElement>(
      '[data-testid="m1-attachment-input"]'
    );
    if (input === null) return;

    const transfer = new DataTransfer();
    transfer.items.add(new File([new Uint8Array(512)], "invoice.png", { type: "image/png" }));
    Object.defineProperty(input, "files", { value: transfer.files, configurable: true });
    input.dispatchEvent(new Event("change", { bubbles: true }));
  }
};

/**
 * A document as the shelf holds it: the text the extractor returned, named and
 * counted, with no thumbnail. The PDF is over the per-document cap, so its chip
 * says how much was kept — and one capped document is also the whole message
 * text budget, which is why it is alone.
 */
const STAGED_DOCUMENTS = [
  createDocumentDraft(
    new File([new Uint8Array(2048)], "board-pack-march.pdf", { type: "application/pdf" }),
    capDocumentText(
      "Board pack, March 2026. Revenue, hiring plan, and the review notes. ".repeat(2000)
    ),
    "story-document-pdf"
  )
] as const;

export const DocumentStaged: Story = {
  name: "Document staged, sent with the message",
  args: {
    value: "Summarise the board pack and list what needs a decision",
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
    now: new Date("2026-12-03T14:32:00Z"),
    variant: "thread",
    initialAttachments: STAGED_DOCUMENTS
  },
  render: (args) => (
    <Thread streaming={false}>
      <M1Composer {...args} />
    </Thread>
  )
};

/**
 * The same document with no typed prompt. The send control is disabled and the
 * shelf says why: a document rides with a prompt, it is not a message. This is
 * the rule the matrix note records, shown where the reader meets it.
 */
export const DocumentStagedEmptyPrompt: Story = {
  name: "Document staged, empty prompt",
  args: {
    value: "",
    onChange: () => {},
    onSubmit: () => {},
    onStop: () => {},
    inFlight: false,
    canSend: false,
    verifying: false,
    trustSurface: VERIFIED_SURFACE,
    trustOpen: false,
    onToggleTrust: () => {},
    onRetryTrust: () => {},
    onAcceptTrust: () => {},
    onOpenTrustDetails: () => {},
    now: new Date("2026-12-03T14:32:00Z"),
    variant: "thread",
    initialAttachments: STAGED_DOCUMENTS
  },
  render: (args) => (
    <Thread streaming={false}>
      <M1Composer {...args} />
    </Thread>
  )
};

/**
 * A hand-off the shell refused: the message was not stored, so the document
 * stays exactly where it was and the shelf says so. The send control is back,
 * and the retained chip is explicit rather than silent.
 */
export const DocumentFailedSend: Story = {
  name: "Document send failed",
  args: {
    value: "Summarise the board pack and list what needs a decision",
    onChange: () => {},
    onSubmit: async () => false,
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
    now: new Date("2026-12-03T14:32:00Z"),
    variant: "thread",
    initialAttachments: STAGED_DOCUMENTS
  },
  render: (args) => (
    <Thread streaming={false}>
      <M1Composer {...args} />
    </Thread>
  ),
  play: async ({ canvasElement }) => {
    const send = canvasElement.querySelector<HTMLButtonElement>('[aria-label="Send message"]');
    send?.click();
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
};

/**
 * A document waiting in the queue with its text already composed. The row is
 * not pixel-identical to a typed message: the `Document · 1` mark says what is
 * inside, and the visible line is the prompt rather than the document's body.
 */
const QUEUED_DOCUMENT = composeMessageText("Compare the two board packs", STAGED_DOCUMENTS);

export const DocumentQueued: Story = {
  name: "Document queued",
  args: {
    value: "And list the open questions",
    onChange: () => {},
    onSubmit: () => {},
    onStop: () => {},
    inFlight: true,
    canSend: false,
    verifying: false,
    trustSurface: VERIFIED_SURFACE,
    trustOpen: false,
    onToggleTrust: () => {},
    onRetryTrust: () => {},
    onAcceptTrust: () => {},
    onOpenTrustDetails: () => {},
    now: new Date("2026-12-03T14:32:00Z"),
    variant: "thread",
    queue: {
      items: [{ id: "queued-document", text: QUEUED_DOCUMENT }],
      state: "sending",
      error: null,
      canQueue: true,
      onQueue: () => {},
      onRemove: () => {},
      onResume: () => {}
    }
  },
  render: (args) => (
    <Thread streaming>
      <M1Composer {...args} />
    </Thread>
  )
};

/**
 * The same turn after the hand-off, with the real 100,000-character document:
 * the shelf is empty, the prompt is the bubble, and the document block is
 * folded behind its name. The fold is the difference between one readable
 * turn and two thousand lines of extracted text.
 */
export const DocumentSent: Story = {
  name: "Document sent",
  args: {
    value: "",
    onChange: () => {},
    onSubmit: () => {},
    onStop: () => {},
    inFlight: false,
    canSend: false,
    verifying: false,
    trustSurface: VERIFIED_SURFACE,
    trustOpen: false,
    onToggleTrust: () => {},
    onRetryTrust: () => {},
    onAcceptTrust: () => {},
    onOpenTrustDetails: () => {},
    now: new Date("2026-12-03T14:32:00Z"),
    variant: "thread"
  },
  render: (args) => (
    <div data-m1-app className="flex h-dvh w-full flex-col bg-m1-canvas text-m1-ink">
      <div className="m1-scroll flex min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto flex min-h-full w-full max-w-[720px] flex-col justify-end px-4 pb-10 pt-5 md:px-6 m1-wide:px-0">
          <div className="m1-wide:pl-16 m1-wide:pr-4">
            <div className="max-w-[640px]">
              <M1DayDivider label="Today" />
              <M1UserMessage
                text={composeMessageText(
                  "Summarise the board pack and list what needs a decision",
                  STAGED_DOCUMENTS
                )}
              />
              <M1AssistantMessage text="Revenue held at plan. Two decisions are open: the second site, and the two unfilled roles." />
            </div>
          </div>
        </div>
      </div>
      <div className="shrink-0 m1-wide:pr-2.5">
        <div className="mx-auto w-full max-w-[720px] px-4 pb-[calc(var(--m1-safe-b)+12px)] md:px-6 m1-wide:pl-16 m1-wide:pr-4 m1-wide:pb-5">
          <M1Composer {...args} />
        </div>
      </div>
    </div>
  )
};

/**
 * The moment between the drop and the chip: a PDF is being read on the device.
 * The file is already a chip on the shelf, with a ring on its tile and a cancel
 * control, so a slow extraction does not read as a dropped file.
 */
export const DocumentReading: Story = {
  name: "Document being read",
  args: {
    value: "",
    onChange: () => {},
    onSubmit: () => {},
    onStop: () => {},
    inFlight: false,
    canSend: false,
    verifying: false,
    trustSurface: VERIFIED_SURFACE,
    trustOpen: false,
    onToggleTrust: () => {},
    onRetryTrust: () => {},
    onAcceptTrust: () => {},
    onOpenTrustDetails: () => {},
    now: new Date("2026-12-03T14:32:00Z"),
    variant: "thread",
    // A fixture for a real state: the native extractor takes as long as it
    // takes, and Storybook is a browser with no extractor at all.
    extractDocument: () => new Promise(() => {})
  },
  render: (args) => (
    <Thread streaming={false}>
      <M1Composer {...args} />
    </Thread>
  ),
  play: async ({ canvasElement }) => {
    const input = canvasElement.querySelector<HTMLInputElement>(
      '[data-testid="m1-attachment-input"]'
    );
    if (input === null) return;

    const transfer = new DataTransfer();
    transfer.items.add(
      new File([new Uint8Array(512)], "board-pack-march.pdf", { type: "application/pdf" })
    );
    Object.defineProperty(input, "files", { value: transfer.files, configurable: true });
    input.dispatchEvent(new Event("change", { bubbles: true }));
  }
};

/**
 * The web build's answer to a PDF. Storybook runs in a browser, so this is the
 * real path: the extractor refuses, nothing is staged, and the line says the
 * file is not uploaded. It is the state a web user sees, on purpose.
 */
export const DocumentRefusedOnWeb: Story = {
  name: "PDF refused in the browser",
  args: {
    value: "",
    onChange: () => {},
    onSubmit: () => {},
    onStop: () => {},
    inFlight: false,
    canSend: false,
    verifying: false,
    trustSurface: VERIFIED_SURFACE,
    trustOpen: false,
    onToggleTrust: () => {},
    onRetryTrust: () => {},
    onAcceptTrust: () => {},
    onOpenTrustDetails: () => {},
    now: new Date("2026-12-03T14:32:00Z"),
    variant: "thread"
  },
  render: (args) => (
    <Thread streaming={false}>
      <M1Composer {...args} />
    </Thread>
  ),
  play: async ({ canvasElement }) => {
    const input = canvasElement.querySelector<HTMLInputElement>(
      '[data-testid="m1-attachment-input"]'
    );
    if (input === null) return;

    const transfer = new DataTransfer();
    transfer.items.add(
      new File([new Uint8Array(512)], "board-pack-march.pdf", { type: "application/pdf" })
    );
    Object.defineProperty(input, "files", { value: transfer.files, configurable: true });
    input.dispatchEvent(new Event("change", { bubbles: true }));
  }
};

/**
 * Model choice on the toolbar. The trigger carries the active model's name
 * where the row has room for it; on a phone it collapses to the mark, because
 * the row also carries the trust fact.
 */
const MODEL_ARGS = {
  value: "Ask for the band first",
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
  now: new Date("2026-12-03T14:32:00Z"),
  variant: "thread" as const,
  model: "gpt-oss-120b",
  models: MODELS,
  modelsState: "ready" as const,
  onSelectModel: async () => {},
  onRequestModels: () => {}
};

const CAPABILITY_ARGS = {
  ...MODEL_ARGS,
  webSearchEnabled: false,
  onToggleWebSearch: async () => {}
};

function withApprovalTray(
  composer: ReactNode,
  props: {
    readonly mode?: "ask" | "auto" | "full";
    readonly shellEnabled?: boolean;
    readonly defaultOpen?: boolean;
  } = {}
): ReactNode {
  return (
    <div className="m1-start-console" data-testid="m1-start-console">
      {composer}
      <div className="m1-start-tray" data-testid="m1-start-tray">
        <div className="m1-start-tray-row">
          <M1PermissionPicker
            variant="tray"
            mode={props.mode ?? "ask"}
            onSelect={async () => {}}
            shellEnabled={props.shellEnabled ?? false}
            onToggleShell={async () => {}}
            defaultOpen={props.defaultOpen ?? false}
          />
        </div>
      </div>
    </div>
  );
}

/** The composer with the globe off and the approval tray resting. */
export const ApprovalControls: Story = {
  name: "Approval controls",
  args: CAPABILITY_ARGS,
  render: (args) => <Thread streaming={false}>{withApprovalTray(<M1Composer {...args} />)}</Thread>
};

/** Web search on: the globe carries the signal icon color without a chip. */
export const GlobeOn: Story = {
  name: "Web search on",
  args: { ...CAPABILITY_ARGS, webSearchEnabled: true },
  render: (args) => <Thread streaming={false}>{withApprovalTray(<M1Composer {...args} />)}</Thread>
};

/** The approval popover open with Ask selected and the shell switch off. */
export const PermissionPopoverAsk: Story = {
  name: "Approval popover — Ask",
  args: CAPABILITY_ARGS,
  render: (args) => (
    <Thread streaming={false}>
      {withApprovalTray(<M1Composer {...args} />, { defaultOpen: true })}
    </Thread>
  )
};

/** Auto selected with the shell switch on. */
export const PermissionPopoverAuto: Story = {
  name: "Approval popover — Auto",
  args: { ...CAPABILITY_ARGS, webSearchEnabled: true },
  render: (args) => (
    <Thread streaming={false}>
      {withApprovalTray(<M1Composer {...args} />, {
        mode: "auto",
        shellEnabled: true,
        defaultOpen: true
      })}
    </Thread>
  )
};

/** Full selected with the shell switch on. */
export const PermissionPopoverFull: Story = {
  name: "Approval popover — Full",
  args: { ...CAPABILITY_ARGS, webSearchEnabled: true },
  render: (args) => (
    <Thread streaming={false}>
      {withApprovalTray(<M1Composer {...args} />, {
        mode: "full",
        shellEnabled: true,
        defaultOpen: true
      })}
    </Thread>
  )
};

/** The phone row with the globe and no approval control. */
export const PhoneApproval: Story = {
  name: "Phone row with capability controls",
  args: {
    ...CAPABILITY_ARGS,
    // Real native chats pass the thinking picker; below 400px it folds into
    // the model list, freeing the row for the model name and capability
    // controls.
    onSelectThinking: () => {},
    value: "Summarise this folder",
    agentMode: true,
    agentAvailable: true,
    dictationFixture: "available"
  },
  render: (args) => <Thread streaming={false}>{withApprovalTray(<M1Composer {...args} />)}</Thread>
};

/** The phone popover open over the 390px composer. */
export const PhonePermissionOpen: Story = {
  name: "Phone row with approval popover",
  args: {
    ...(PhoneApproval.args ?? {}),
    webSearchEnabled: true
  },
  render: (args) => (
    <Thread streaming={false}>
      {withApprovalTray(<M1Composer {...args} />, {
        mode: "auto",
        shellEnabled: true,
        defaultOpen: true
      })}
    </Thread>
  )
};

export const ModelChoices: Story = {
  name: "Model choices",
  args: MODEL_ARGS,
  render: (args) => (
    <Thread streaming={false}>
      <M1Composer {...args} />
    </Thread>
  )
};

/** The open list: every model the router serves, with its window. */
export const ModelChoicesOpen: Story = {
  name: "Model choices open",
  args: { ...MODEL_ARGS, defaultModelPickerOpen: true },
  render: (args) => (
    <Thread streaming={false}>
      <M1Composer {...args} />
    </Thread>
  )
};

/** The first open: the fallback model is usable while the catalog arrives. */
export const ModelChoicesLoading: Story = {
  name: "Model choices loading",
  args: { ...MODEL_ARGS, defaultModelPickerOpen: true, modelsState: "loading" },
  render: (args) => (
    <Thread streaming={false}>
      <M1Composer {...args} />
    </Thread>
  )
};

/** A catalog that could not be read: the default still answers, and a retry is offered. */
export const ModelChoicesFallback: Story = {
  name: "Model choices fallback",
  args: {
    ...MODEL_ARGS,
    defaultModelPickerOpen: true,
    models: [MODELS[0]!],
    modelsState: "fallback"
  },
  render: (args) => (
    <Thread streaming={false}>
      <M1Composer {...args} />
    </Thread>
  )
};

/** A conversation on a model the router no longer lists: it keeps its model, and is told. */
export const ModelChoicesUnlisted: Story = {
  name: "Model choices unlisted",
  args: {
    ...MODEL_ARGS,
    defaultModelPickerOpen: true,
    models: MODELS.slice(1)
  },
  render: (args) => (
    <Thread streaming={false}>
      <M1Composer {...args} />
    </Thread>
  )
};

/** A failed catalog with a stored choice: the name and the row must agree. */
export const ModelChoicesFallbackStored: Story = {
  name: "Model choices fallback stored",
  args: {
    ...MODEL_ARGS,
    defaultModelPickerOpen: true,
    model: "deepseek-v4-1-flash",
    models: [MODELS[1]!],
    modelsState: "fallback"
  },
  render: (args) => (
    <Thread streaming={false}>
      <M1Composer {...args} />
    </Thread>
  )
};

/** The longest short name the toolbar has to carry at phone width. */
export const ModelChoicesLongName: Story = {
  name: "Model choices long name",
  args: { ...MODEL_ARGS, model: "deepseek-v4-1-flash" },
  render: (args) => (
    <Thread streaming={false}>
      <M1Composer {...args} />
    </Thread>
  )
};

/**
 * Dictation on the toolbar. The mic is a toggle beside Attach, carrying its
 * state in `aria-pressed` while the name stays `Dictate`. The browser has no
 * recogniser, so this state is drawn from a fixture: the control is inert here.
 */
export const DictationReady: Story = {
  name: "Dictation",
  args: { ...MODEL_ARGS, dictationFixture: "available" },
  render: (args) => (
    <Thread streaming={false}>
      <M1Composer {...args} />
    </Thread>
  )
};

/**
 * Recording: the sheet becomes the voice card. The transcript is live, the
 * wave is drawn from the levels the shell reports, and the field is read-only
 * until the session ends.
 */
const DICTATION_LEVELS = Array.from(
  { length: 48 },
  (_, index) => 0.08 + Math.abs(Math.sin(index * 0.61)) * 0.82
);

export const DictationRecording: Story = {
  name: "Dictation recording",
  args: {
    ...MODEL_ARGS,
    value: "",
    dictationFixture: "recording",
    dictationPreview: {
      committed: "Move the design review",
      tentative: "to Thursday afternoon",
      levels: DICTATION_LEVELS
    }
  },
  render: (args) => (
    <Thread streaming={false}>
      <M1Composer {...args} />
    </Thread>
  )
};

/**
 * Settling: the microphone has closed and the wave is at rest while the
 * recogniser finishes. Stop is disabled and the send waits for the words.
 */
export const DictationTranscribing: Story = {
  name: "Dictation transcribing",
  args: {
    ...MODEL_ARGS,
    value: "",
    dictationFixture: "transcribing",
    dictationPreview: {
      committed: "Move the design review to Thursday afternoon.",
      tentative: "",
      levels: Array.from({ length: 48 }, () => 0)
    }
  },
  render: (args) => (
    <Thread streaming={false}>
      <M1Composer {...args} />
    </Thread>
  )
};

/** A shell with no model: the control is drawn disabled so it can say why. */
export const DictationUnavailable: Story = {
  name: "Dictation unavailable",
  args: { ...MODEL_ARGS, dictationFixture: "unavailable" },
  render: (args) => (
    <Thread streaming={false}>
      <M1Composer {...args} />
    </Thread>
  )
};

export const PhoneAgent: Story = {
  name: "Phone row with agent mode",
  args: {
    value: "Ask the phone to set an alarm for six thirty",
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
    now: new Date("2026-12-03T14:32:00Z"),
    variant: "thread",
    models: MODELS,
    model: "gpt-oss-120b",
    modelsState: "ready",
    onSelectModel: async () => {},
    onSelectThinking: () => {},
    dictationFixture: "available",
    agentMode: true,
    agentAvailable: true
  },
  render: (args) => (
    <Thread streaming={false}>
      <M1Composer {...args} />
    </Thread>
  )
};

/**
 * The longest short name the toolbar has to carry beside three actions. Proof
 * for the 360px band is this frame, not the default `GPT-OSS`.
 */
export const PhoneAgentWidestName: Story = {
  name: "Phone row with the longest model name",
  args: {
    ...PhoneAgent.args,
    model: "deepseek-v4-1-flash"
  },
  render: (args) => (
    <Thread streaming={false}>
      <M1Composer {...args} />
    </Thread>
  )
};

/**
 * Recording on the phone row. The card takes the sheet, the model and thinking
 * controls step aside, and the same measured wave runs at 390 px.
 */
export const PhoneAgentRecording: Story = {
  name: "Phone row recording with agent available",
  args: {
    ...PhoneAgent.args,
    value: "",
    dictationFixture: "recording",
    dictationPreview: {
      committed: "Set an alarm",
      tentative: "for six thirty",
      levels: DICTATION_LEVELS
    }
  },
  render: (args) => (
    <Thread streaming={false}>
      <M1Composer {...args} />
    </Thread>
  )
};

/**
 * The fold, open. Below 400px the row has no slot for a second trigger, so the
 * model list carries the thinking level; from 400px up this sheet shows the
 * models alone and the trigger is back on the row.
 */
export const PhoneAgentSheet: Story = {
  name: "Phone model sheet with thinking",
  args: {
    ...PhoneAgent.args,
    defaultModelPickerOpen: true
  },
  render: (args) => (
    <Thread streaming={false}>
      <M1Composer {...args} />
    </Thread>
  )
};

/**
 * Voice mode's entry control. It is a mode, not a press: one press starts a
 * hands-free conversation and the same control ends it. It sits beside the
 * dictation mic rather than replacing it, and the mic is drawn so the two are
 * reviewed together: dictation types a draft, voice mode holds a turn.
 *
 * The control is a fixture here because Storybook is a browser, and the browser
 * is the one realm the contract calls absent. The same build draws nothing.
 */
export const VoiceReady: Story = {
  name: "Voice mode",
  args: {
    ...MODEL_ARGS,
    dictationFixture: "available",
    voiceChat: true,
    voiceActive: false,
    onToggleVoice: () => {}
  },
  render: (args) => (
    <Thread streaming={false}>
      <M1Composer {...args} />
    </Thread>
  )
};

/**
 * The mode's states themselves are the voice surface's own stories
 * (`M1/Voice`): the orb sits above this sheet rather than in it, so a frame of
 * the sheet alone cannot show one. This sheet keeps the entry control, which is
 * where the mode is reached from, and the mic that mutes the mode once it is on.
 */

const OFFLINE_HOST: ExecutionDeviceEntry = {
  key: "host:motorola-edge",
  persistedId: "motorola-edge",
  target: { kind: "host", deviceId: "motorola-edge" },
  deviceId: "motorola-edge",
  label: "motorola edge 60 pro",
  kind: "host",
  depth: 0,
  local: false,
  chatOnly: false,
  online: false,
  capabilities: { host: false, agent: false, ssh: false, push: false },
  available: false,
  disabledReason: DEVICE_OFFLINE_REASON
};

const PROJECT_CONTROL_PROJECTS = [
  {
    id: "pilot-renewal",
    name: "Pilot renewal",
    createdAt: "2026-12-01T09:00:00.000Z",
    instructions: null
  }
] as const;

/** The project choice sits compactly in the toolbar, not in a footer tray. */
export const ProjectInToolbar: Story = {
  name: "Project control in toolbar",
  args: {
    ...MODEL_ARGS,
    variant: "start",
    value: "Turn on flash"
  },
  render: (args) => (
    <Thread streaming={false}>
      <M1Composer
        {...args}
        projectControl={
          <ProjectPicker
            variant="compact"
            projects={PROJECT_CONTROL_PROJECTS}
            currentProjectId="pilot-renewal"
            projectTargets={{}}
            draftTarget={{
              kind: "local",
              key: "local",
              alias: null,
              path: null,
              label: "This device"
            }}
            projectRoots={{ "pilot-renewal": "/Projects/pilot-renewal" }}
            canChooseFolder
            canCreateProject
            onSelectProject={() => {}}
            onChooseFolder={() => {}}
            onPickFolder={async () => null}
            onCreateProject={async () => null}
          />
        }
      />
    </Thread>
  )
};

/**
 * A start screen whose chosen host is offline: the console greys out and the
 * tray pill carries the state. No prose notice sits above the tray; the picker
 * titles and accessibility labels keep the full reason.
 */
export const BlockedOfflineTarget: Story = {
  name: "Blocked · offline target",
  args: {
    ...MODEL_ARGS,
    variant: "start",
    value: "Turn on flash",
    canSend: false,
    blocked: true,
    blockedReason: DEVICE_OFFLINE_REASON
  },
  render: (args) => (
    <div data-m1-app className="flex min-h-dvh w-full flex-col bg-m1-canvas text-m1-ink">
      <div className="m1-scroll flex min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto flex min-h-full w-full max-w-[896px] flex-col justify-center gap-8 px-4 pt-6 pb-10 md:px-6">
          <div className="m1-start-stage w-full m1-wide:pr-2.5">
            <M1EmptyState reduceMotion />
            <div className="m1-start-console" data-testid="m1-start-console" data-state="blocked">
              <M1Composer
                {...args}
                projectControl={
                  <ProjectPicker
                    variant="compact"
                    projects={[]}
                    currentProjectId={null}
                    projectTargets={{}}
                    draftTarget={{
                      kind: "host",
                      key: "host:motorola-edge",
                      alias: null,
                      path: null,
                      label: "motorola edge 60 pro"
                    }}
                    projectRoots={{}}
                    canChooseFolder
                    canCreateProject
                    onSelectProject={() => {}}
                    onChooseFolder={() => {}}
                    onPickFolder={async () => null}
                    onCreateProject={async () => null}
                    notice={null}
                    needsProject
                  />
                }
              />
              <div className="m1-start-tray" data-testid="m1-start-tray">
                <div className="m1-start-tray-row">
                  <DevicePicker
                    entries={[OFFLINE_HOST]}
                    currentTarget={{ kind: "host", deviceId: "motorola-edge" }}
                    onSelect={() => {}}
                    variant="tray"
                    inlineNotice={false}
                    notice={DEVICE_OFFLINE_REASON}
                    className="min-w-0 flex-1"
                  />
                </div>
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  )
};
