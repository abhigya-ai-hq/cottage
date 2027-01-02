import type { Meta, StoryObj } from "@storybook/react";
import { createRef, useMemo, type ComponentProps, type ReactElement } from "react";
import { Menu } from "lucide-react";
import {
  AttestationError,
  NetworkError,
  type VerificationReport,
  type VerificationReportJSON
} from "@/m1/coreProxy";
import { M1Chat, type M1ChatHistory } from "@/m1/M1Chat";
import { M1Composer } from "@/m1/M1Composer";
import { initialTrustState, trustSurface } from "@/m1/trustStatus";
import { ChatFailure, connectM1, streamM1Chat, type M1Connection } from "@/m1/inference";
import { writeConversations, type ConversationStorage } from "@/m1/conversationStore";
import {
  createDictation,
  type DictationEngine,
  type DictationPort,
  type DictationStreamEvent
} from "@/m1/dictation";
import { appendMessage, createMessage, newConversation } from "@/m1/session";
import { M1_LOCAL_ONLY_DETAIL, M1_LOCAL_ONLY_LABEL } from "@/m1/connectivity";
import { M1ChatHeader } from "@/m1/chat/M1ChatHeader";
import { M1DayDivider } from "@/m1/chat/M1DayDivider";
import { M1EmptyState } from "@/m1/chat/M1EmptyState";
import { M1FailureNotice, M1TurnRecovery } from "@/m1/chat/M1Notice";
import { M1AssistantMessage, M1UserMessage } from "@/m1/chat/M1Turn";
import { M1Wordmark } from "@/m1/ui/M1Wordmark";
import { AuthFailure, type AuthPort } from "@/ports/auth";
import type { BillingOverview, BillingPlan, BillingPort } from "@/ports/billing";
import type { SpeechOutput } from "@/ports/speech";
import type { WorkspacePort } from "@/ports/workspace";

const CODE_DIGEST = "a3".repeat(32);

const fixtureReport: VerificationReportJSON = {
  schema_version: 1,
  steps: [
    { layer: "envelope", status: "passed" },
    { layer: "provenance", status: "passed" },
    { layer: "quote", status: "passed" },
    { layer: "policy", status: "passed" }
  ],
  verified_facts: {
    config_repo: "tinfoilsh/confidential-model-router",
    code_digest: CODE_DIGEST,
    code_tag: "v2.0.0",
    code_measurement: {
      platform: "sev-snp",
      launch: "1f".repeat(48)
    },
    enclave_measurement: {
      platform: "sev-snp",
      launch: "7c".repeat(48)
    },
    runtime: {
      source: "endorsement",
      repo: "tinfoilsh/confidential-model-router",
      tag: "v2.0.0",
      digest: CODE_DIGEST
    },
    crypto_material: [
      {
        id: "hpke",
        format: "application/vnd.tinfoil.key.x25519-hpke.v1",
        data: "12".repeat(32)
      },
      {
        id: "tls",
        format: "application/vnd.tinfoil.key.spki-sha256.v1",
        data: "34".repeat(32)
      }
    ],
    freshness_expires_at: "2099-01-01T00:00:00.000Z"
  },
  metadata: {
    verified_at: "2026-11-27T12:00:00.000Z",
    verifier: {
      name: "@tinfoilsh/verifier",
      version: "2.0.0-rc.6"
    },
    host: "inference.tinfoil.sh"
  }
};

const fixtureVerification = {
  metadata: {
    verifiedAt: "2026-11-27T12:00:00.000Z",
    host: "inference.tinfoil.sh"
  },
  steps: fixtureReport.steps,
  verifiedFacts: {},
  toJSON: () => fixtureReport
} as unknown as VerificationReport;

const fixtureConnection = {
  client: {
    baseURL: "http://localhost:8080/",
    ensureVerified: async () => fixtureVerification,
    fetch: async () =>
      new Response(JSON.stringify({ choices: [{ message: { content: "Fixture reply" } }] }), {
        status: 200
      }),
    close: async () => {}
  },
  host: "inference.tinfoil.sh",
  baseURL: "http://localhost:8080/",
  proxyUrl: "http://localhost:8080/",
  report: fixtureVerification
} as unknown as M1Connection;

class StoryStorage implements ConversationStorage {
  private readonly values = new Map<string, string>();

  getItem(key: string): string | null {
    return this.values.get(key) ?? null;
  }

  setItem(key: string, value: string): void {
    this.values.set(key, value);
  }

  removeItem(key: string): void {
    this.values.delete(key);
  }
}

function seededStorage(
  messages: ReadonlyArray<{ role: "user" | "assistant"; text: string; at?: string }>,
  title: string
): ConversationStorage {
  const storage = new StoryStorage();
  const conversation = newConversation("gpt-oss-120b", title);
  let list: ReturnType<typeof appendMessage> = [];
  for (const message of messages) {
    list = [
      ...list,
      createMessage(
        conversation,
        list,
        { role: message.role, text: message.text, deviceId: "storybook" },
        message.at === undefined ? new Date("2026-11-27T12:00:00.000Z") : new Date(message.at)
      )
    ];
  }
  writeConversations(storage, "story-user", [{ ...conversation, messages: list }]);
  return storage;
}

/**
 * A returned session: one finished conversation and one empty chat that is
 * newer, so the empty chat is active and the finished one waits in the rail.
 */
function recentConversationStorage(): ConversationStorage {
  const storage = new StoryStorage();
  writeConversations(storage, "story-user", [
    {
      id: "story-recent",
      title: "Offer or lateral move",
      model: "gpt-oss-120b",
      createdAt: "2026-11-27T09:00:00.000Z",
      messages: [
        {
          id: "story-recent-1",
          conversationId: "story-recent",
          role: "user",
          text: "Is this offer a promotion or a lateral move?",
          createdAt: "2026-11-27T09:00:00.000Z",
          deviceId: "storybook",
          status: "complete"
        },
        {
          id: "story-recent-2",
          conversationId: "story-recent",
          role: "assistant",
          text: "It is a lateral move with a new title. The band is what changed.",
          createdAt: "2026-11-27T09:04:00.000Z",
          deviceId: "storybook",
          status: "complete"
        }
      ]
    },
    {
      id: "story-new",
      title: "New chat",
      model: "gpt-oss-120b",
      createdAt: "2026-11-27T12:30:00.000Z",
      messages: []
    }
  ]);
  return storage;
}

/** The longest title a conversation can carry (`TITLE_MAX` in `session.ts`). */
const TITLE_AT_LIMIT = "Pilot renewal terms for 2027 supplier agreements";

/**
 * One prompt that was edited once, so the transcript has a branch point: the
 * edited turn and its answer are the newest branch, and the turn it replaced
 * keeps its own answer one control away.
 */
function branchedStorage(title = "Invoice subject"): ConversationStorage {
  const storage = new StoryStorage();
  const conversationId = "story-branched";
  const base = {
    conversationId,
    deviceId: "storybook",
    status: "complete" as const
  };

  writeConversations(storage, "story-user", [
    {
      id: conversationId,
      title,
      model: "gpt-oss-120b",
      createdAt: "2026-11-27T09:00:00.000Z",
      messages: [
        {
          ...base,
          id: "story-branched-1",
          role: "user" as const,
          text: "Give me a subject line for the invoice email.",
          createdAt: "2026-11-27T09:00:00.000Z"
        },
        {
          ...base,
          id: "story-branched-2",
          role: "assistant" as const,
          text: "Invoice for November — due 15 December",
          createdAt: "2026-11-27T09:01:00.000Z",
          parentId: "story-branched-1"
        },
        // The edit: same parent as the turn above, so the two are siblings.
        {
          ...base,
          id: "story-branched-3",
          role: "user" as const,
          text: "Give me a subject line for the chase email instead.",
          createdAt: "2026-11-27T09:05:00.000Z",
          branchAt: "2026-11-27T09:05:00.000Z"
        },
        {
          ...base,
          id: "story-branched-4",
          role: "assistant" as const,
          text: "Chasing invoice INV-2481 — second reminder",
          createdAt: "2026-11-27T09:06:00.000Z",
          parentId: "story-branched-3"
        }
      ]
    },
    // A chat branched from the reply above, so its turn carries a count and the
    // header has a child to list. It is older than the parent's last activity,
    // so the parent stays the active conversation.
    {
      id: "story-branched-child",
      title: "Chase email next steps",
      model: "gpt-oss-120b",
      createdAt: "2026-11-27T08:00:00.000Z",
      forkedFromConversationId: conversationId,
      forkedFromMessageId: "story-branched-4",
      messages: [
        {
          id: "story-branched-child-1",
          conversationId: "story-branched-child",
          role: "user" as const,
          text: "Give me a subject line for the chase email instead.",
          createdAt: "2026-11-27T09:05:00.000Z",
          deviceId: "storybook",
          status: "complete" as const
        },
        {
          id: "story-branched-child-2",
          conversationId: "story-branched-child",
          role: "assistant" as const,
          text: "Chasing invoice INV-2481 — second reminder",
          createdAt: "2026-11-27T09:06:00.000Z",
          deviceId: "storybook",
          status: "complete" as const,
          parentId: "story-branched-child-1"
        }
      ]
    }
  ]);
  return storage;
}

/**
 * A branch that is already open, with the chat it came from behind it in the
 * same store. The origin is live, so the caption is the way back.
 */
function branchedFromStorage(): ConversationStorage {
  const storage = new StoryStorage();
  const originId = "story-invoice-origin";
  const branchId = "story-invoice-branch";

  writeConversations(storage, "story-user", [
    {
      id: branchId,
      title: "Chase email",
      model: "gpt-oss-120b",
      // Later than the copied turns, so this chat sorts first and is active.
      createdAt: "2026-11-27T11:00:00.000Z",
      forkedFromConversationId: originId,
      forkedFromMessageId: "story-origin-2",
      messages: [
        {
          id: "story-branch-1",
          conversationId: branchId,
          role: "user" as const,
          text: "Give me a subject line for the invoice email.",
          createdAt: "2026-11-27T09:00:00.000Z",
          deviceId: "storybook",
          status: "complete" as const
        },
        {
          id: "story-branch-2",
          conversationId: branchId,
          role: "assistant" as const,
          text: "Invoice for November — due 15 December",
          createdAt: "2026-11-27T09:01:00.000Z",
          deviceId: "storybook",
          status: "complete" as const,
          parentId: "story-branch-1"
        },
        {
          id: "story-branch-3",
          conversationId: branchId,
          role: "user" as const,
          text: "Now draft the chase email instead.",
          createdAt: "2026-11-27T09:05:00.000Z",
          deviceId: "storybook",
          status: "complete" as const,
          parentId: "story-branch-2"
        },
        {
          id: "story-branch-4",
          conversationId: branchId,
          role: "assistant" as const,
          text: "Here is a short chase email that names the invoice and the due date.",
          createdAt: "2026-11-27T09:06:00.000Z",
          deviceId: "storybook",
          status: "complete" as const,
          parentId: "story-branch-3"
        }
      ]
    },
    {
      id: originId,
      title: "Invoice subject",
      model: "gpt-oss-120b",
      createdAt: "2026-11-27T09:00:00.000Z",
      messages: [
        {
          id: "story-origin-1",
          conversationId: originId,
          role: "user" as const,
          text: "Give me a subject line for the invoice email.",
          createdAt: "2026-11-27T09:00:00.000Z",
          deviceId: "storybook",
          status: "complete" as const
        },
        {
          id: "story-origin-2",
          conversationId: originId,
          role: "assistant" as const,
          text: "Invoice for November — due 15 December",
          createdAt: "2026-11-27T09:01:00.000Z",
          deviceId: "storybook",
          status: "complete" as const,
          parentId: "story-origin-1"
        }
      ]
    }
  ]);
  return storage;
}

/**
 * One prompt with two answers: asking again stores the new attempt beside the
 * answer it replaced, so the reply on screen is the newest version and the
 * arrows under it switch back. This is the state the reply footer has to hold.
 */
function regeneratedStorage(): ConversationStorage {
  const storage = new StoryStorage();
  const conversationId = "story-regenerated";
  const base = {
    conversationId,
    deviceId: "storybook",
    status: "complete" as const
  };

  writeConversations(storage, "story-user", [
    {
      id: conversationId,
      title: "Invoice subject",
      model: "gpt-oss-120b",
      createdAt: "2026-11-27T09:00:00.000Z",
      messages: [
        {
          ...base,
          id: "story-regenerated-1",
          role: "user" as const,
          text: "Give me a subject line for the invoice email.",
          createdAt: "2026-11-27T09:00:00.000Z"
        },
        {
          ...base,
          id: "story-regenerated-2",
          role: "assistant" as const,
          text: "Invoice for November — due 15 December",
          createdAt: "2026-11-27T09:01:00.000Z",
          parentId: "story-regenerated-1"
        },
        // The regenerate: same parent as the reply above, so the two answers
        // are siblings and the arrows switch between them.
        {
          ...base,
          id: "story-regenerated-3",
          role: "assistant" as const,
          text: "November invoice — payment due 15 December",
          createdAt: "2026-11-27T09:05:00.000Z",
          branchAt: "2026-11-27T09:05:00.000Z",
          parentId: "story-regenerated-1"
        }
      ]
    }
  ]);
  return storage;
}

/**
 * A reply asked again days later. The fork is written today, but it is a new
 * version of the answer to the 27 Nov prompt, not a new exchange. The folio
 * must stay above the prompt and not open between a prompt and its own answer.
 */
function regeneratedLaterStorage(): ConversationStorage {
  const storage = new StoryStorage();
  const conversationId = "story-regenerated-later";
  const base = {
    conversationId,
    deviceId: "storybook",
    status: "complete" as const
  };

  writeConversations(storage, "story-user", [
    {
      id: conversationId,
      title: "Invoice subject",
      model: "gpt-oss-120b",
      createdAt: "2026-11-27T09:00:00.000Z",
      messages: [
        {
          ...base,
          id: "story-regenerated-later-1",
          role: "user" as const,
          text: "Give me a subject line for the invoice email.",
          createdAt: "2026-11-27T09:00:00.000Z"
        },
        {
          ...base,
          id: "story-regenerated-later-2",
          role: "assistant" as const,
          text: "Invoice for November — due 15 December",
          createdAt: "2026-11-27T09:01:00.000Z",
          parentId: "story-regenerated-later-1"
        },
        {
          ...base,
          id: "story-regenerated-later-3",
          role: "assistant" as const,
          text: "November invoice — payment due 15 December",
          createdAt: "2026-12-02T09:05:00.000Z",
          branchAt: "2026-12-02T09:05:00.000Z",
          parentId: "story-regenerated-later-1"
        }
      ]
    }
  ]);
  return storage;
}

const LONG_MARKDOWN = `Here is a answer that exercises the Markdown skin.

**Bold** and *italic* stay in the reading rhythm. Inline \`code\` sits on a warm pill.

## What is verified

- The router attestation
- The code digest
- The verifier report

1. Connect
2. Verify the enclave
3. Send nothing until it passes

\`\`\`ts
const answer = 42;
console.log(answer);
\`\`\`

| Layer | Status |
| --- | --- |
| Envelope | Passed |
| Provenance | Passed |
| Quote | Passed |

> The host is contacted, not attested. The caveat stays at title size.

A final paragraph keeps the measure honest and gives the scroll a reason to exist.`;

const verifiedConnect: typeof connectM1 = async () => fixtureConnection;
const failedConnect: typeof connectM1 = async () => {
  throw new AttestationError("Simulated attestation rejection: the router's report did not verify");
};
const unreachableConnect: typeof connectM1 = async () => {
  throw new NetworkError("Simulated attestation fetch failure: atc.tinfoil.sh is unreachable");
};
const fixtureStream: typeof streamM1Chat = async (_client, _context, model, options) => {
  options?.onRequestStarted?.();
  options?.onDelta?.("Fixture ");
  options?.onDelta?.("streamed ");
  options?.onDelta?.("reply");
  return { text: "Fixture streamed reply", model };
};
const slowStream: typeof streamM1Chat = async (_client, _context, model, options) => {
  options?.onRequestStarted?.();
  const chunks = ["A streamed ", "answer ", "arrives ", "one ", "token ", "at a time."];
  for (const chunk of chunks) {
    await new Promise((resolve) => setTimeout(resolve, 350));
    options?.onDelta?.(chunk);
  }
  return { text: chunks.join(""), model };
};
const trustLossStream: typeof streamM1Chat = async (_client, _context, _model, options) => {
  options?.onRequestStarted?.();
  throw new ChatFailure("attestation", "Simulated attestation rejection during inference");
};
const protocolFailureStream: typeof streamM1Chat = async (_client, _context, _model, options) => {
  options?.onRequestStarted?.();
  throw new ChatFailure("protocol", "Simulated malformed SSE frame");
};

function encodeSegment(value: unknown): string {
  return btoa(JSON.stringify(value)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function storyToken(): string {
  const payload = encodeSegment({
    exp: Math.floor(Date.now() / 1000) + 900,
    sub: "story-user",
    scope: "chat"
  });
  return `${payload}.${encodeSegment("storybook-signature")}`;
}

const signedInAuth: AuthPort = {
  getSession: async () => ({
    userId: "story-user",
    entitled: true,
    email: "story@example.test"
  }),
  mintToken: async () => storyToken(),
  signIn: async () => {},
  signUp: async () => ({ sessionCreated: true }),
  sendVerificationEmail: async () => {},
  signOut: async () => {}
};

const signedOutAuth: AuthPort = {
  getSession: async () => null,
  mintToken: async () => storyToken(),
  signIn: async () => {},
  signUp: async () => ({ sessionCreated: true }),
  sendVerificationEmail: async () => {},
  signOut: async () => {}
};

const unentitledAuth: AuthPort = {
  getSession: async () => ({ userId: "story-user", entitled: false }),
  mintToken: async () => {
    throw new AuthFailure("entitlement", 402);
  },
  signIn: async () => {},
  signUp: async () => ({ sessionCreated: true }),
  sendVerificationEmail: async () => {},
  signOut: async () => {}
};

/**
 * A native shell's workspace port, listing nothing. The header draws its Files
 * control because the surface has a workspace for this chat, not because the
 * folder has files, so an empty listing is all this fixture needs.
 */
const STORY_WORKSPACE: WorkspacePort = {
  list: async () => [],
  read: async () => ({ name: "", path: "", text: "", size: 0, truncated: false }),
  preview: async () => {
    throw new Error("agent-preview-unavailable");
  }
};

const NOW = () => new Date("2026-11-27T13:00:00.000Z");
const NOW_LATER = () => new Date("2026-12-02T13:00:00.000Z");

const CHAT_OFFER_PLANS: readonly BillingPlan[] = [
  {
    id: "free",
    name: "Free",
    tagline: "Try Cottage",
    models: ["GPT-OSS"],
    usageMultiplier: 1,
    prices: null
  },
  {
    id: "pro",
    name: "Pro",
    tagline: "For everyday work",
    models: ["GPT-OSS", "DeepSeek V4.1 Flash", "Gemma 4", "Inkling 2"],
    usageMultiplier: 20,
    prices: {
      USD: { monthlyMinor: 2900, yearlyMinor: 29900, taxIncluded: false },
      INR: { monthlyMinor: 353900, yearlyMinor: 3539900, taxIncluded: true }
    }
  },
  {
    id: "max",
    name: "Max",
    tagline: "For power users",
    models: ["GPT-OSS", "DeepSeek V4.1 Flash", "Gemma 4", "Inkling 2", "Kimi K3.1 Pro", "GLM-5.3"],
    usageMultiplier: 80,
    prices: {
      USD: { monthlyMinor: 9900, yearlyMinor: 99900, taxIncluded: false },
      INR: { monthlyMinor: 1207800, yearlyMinor: 12087900, taxIncluded: true }
    }
  },
  {
    id: "ultra",
    name: "Ultra",
    tagline: "For maximum throughput",
    models: ["GPT-OSS", "DeepSeek V4.1 Flash", "Gemma 4", "Inkling 2", "Kimi K3.1 Pro", "GLM-5.3"],
    usageMultiplier: 240,
    prices: {
      USD: { monthlyMinor: 19900, yearlyMinor: 199900, taxIncluded: false },
      INR: { monthlyMinor: 2427800, yearlyMinor: 24287900, taxIncluded: true }
    }
  }
];

const CHAT_MODEL_POLICY = [
  { id: "gpt-oss-120b", name: "GPT-OSS 120B", minPlan: "free" as const },
  { id: "deepseek-v4-1-flash", name: "DeepSeek V4.1 Flash", minPlan: "pro" as const },
  { id: "gemma4-31b", name: "Gemma 4 31B", minPlan: "pro" as const },
  { id: "inkling-2-small", name: "Inkling 2 Small", minPlan: "pro" as const },
  { id: "kimi-k3-1-pro", name: "Kimi K3.1 Pro", minPlan: "max" as const },
  { id: "glm-5-3", name: "GLM-5.3", minPlan: "max" as const }
];

const CHAT_TRIAL_END = "2027-01-08T10:30:00.000Z";

const CHAT_TRIAL_ACTIVE: BillingOverview = {
  plan: "pro",
  modelPolicy: CHAT_MODEL_POLICY,
  entitlementSource: "trial",
  subscription: {
    plan: "pro",
    status: "trialing",
    billingCycle: "monthly",
    currency: "USD",
    amountMinor: 2900,
    baseMinor: 2900,
    taxMinor: 0,
    taxIncluded: false,
    currentPeriodEnd: CHAT_TRIAL_END,
    cancelAtPeriodEnd: false,
    channel: "razorpay",
    trialEndsAt: CHAT_TRIAL_END
  },
  usage: { state: "low", resetsAt: CHAT_TRIAL_END },
  plans: CHAT_OFFER_PLANS,
  canPurchase: true,
  manageProvider: null,
  manageUrl: null,
  trial: {
    status: "active",
    eligible: true,
    days: 7,
    plan: "pro",
    consentVersion: "trial-2026-01",
    endsAt: CHAT_TRIAL_END,
    firstChargeAt: CHAT_TRIAL_END
  },
  components: [{ source: "trial", plan: "pro", state: "low", resetsAt: CHAT_TRIAL_END }],
  referral: {
    enabled: true,
    canClaim: false,
    rewards: [],
    rewardDays: { pro: 15, max: 30, ultra: 60 }
  }
};

const CHAT_TRIAL_CANCELED: BillingOverview = {
  ...CHAT_TRIAL_ACTIVE,
  subscription: { ...CHAT_TRIAL_ACTIVE.subscription!, cancelAtPeriodEnd: true },
  trial: { ...CHAT_TRIAL_ACTIVE.trial!, status: "canceled", accessEndsAt: CHAT_TRIAL_END },
  usage: { state: "low", resetsAt: CHAT_TRIAL_END },
  components: [{ source: "trial", plan: "pro", state: "low", resetsAt: CHAT_TRIAL_END }]
};

const CHAT_TRIAL_AVAILABLE: BillingOverview = {
  plan: "free",
  modelPolicy: CHAT_MODEL_POLICY,
  entitlementSource: "free",
  subscription: null,
  usage: { state: "normal", resetsAt: null },
  plans: CHAT_OFFER_PLANS,
  canPurchase: true,
  manageProvider: null,
  manageUrl: null,
  trial: {
    status: "available",
    eligible: true,
    days: 7,
    plan: "pro",
    consentVersion: "trial-2026-01",
    endsAt: CHAT_TRIAL_END,
    firstChargeAt: CHAT_TRIAL_END
  },
  components: [{ source: "free", plan: "free", state: "normal", resetsAt: CHAT_TRIAL_END }],
  referral: {
    enabled: true,
    canClaim: false,
    rewards: [],
    rewardDays: { pro: 15, max: 30, ultra: 60 }
  }
};

function chatBilling(overview: BillingOverview): BillingPort {
  return {
    async getOverview() {
      return { kind: "ok", overview };
    },
    async checkout() {
      return { kind: "unknown" };
    }
  };
}

const meta = {
  title: "M1/Chat",
  component: M1Chat,
  parameters: {
    layout: "fullscreen"
  }
} satisfies Meta<typeof M1Chat>;

const VERIFIED_SURFACE = trustSurface({
  ...initialTrustState,
  status: "verified",
  digestTrust: "match"
});

export default meta;
type Story = StoryObj<typeof meta>;

export const Empty: Story = {
  name: "Start sheet",
  args: {
    auth: signedInAuth,
    connect: verifiedConnect,
    streamChat: fixtureStream,
    storage: null,
    conversationStorage: new StoryStorage(),
    now: NOW
  }
};

/**
 * The start sheet with history, inside the real shell: the empty chat is
 * active while the finished conversation waits in the rail.
 */
export const StartSheetRecentShell: Story = {
  name: "Start sheet in the app shell",
  args: {
    auth: signedInAuth,
    connect: verifiedConnect,
    streamChat: fixtureStream,
    storage: null,
    conversationStorage: recentConversationStorage(),
    now: NOW
  }
};

/**
 * The certificate refusal in the real shell. The strip is app chrome: it spans
 * the rail and the canvas above both, and the workspace starts below it. The
 * frame exists so the moved surface has a reference at both widths and themes,
 * rather than only a story that fakes the shell.
 */
export const CertificateNotice: Story = {
  name: "Certificate notice in the app shell",
  args: {
    auth: signedInAuth,
    connect: verifiedConnect,
    streamChat: fixtureStream,
    storage: null,
    conversationStorage: recentConversationStorage(),
    now: NOW,
    certificateNotice: {
      copy: {
        title: "This device isn't linked",
        body: "Link this device again from a device you still control. Local chats stay readable here.",
        action: "relink",
        actionLabel: "Link again"
      },
      onAction: () => {}
    }
  }
};

/**
 * A ready, empty external history so a story can reach shell states that only
 * exist once the workspace has loaded (for example the linked-device banner).
 */
const EMPTY_HISTORY: M1ChatHistory = {
  userId: "story-user",
  records: [],
  projects: [],
  status: "ready",
  error: null,
  notices: [],
  syncStatus: null,
  appendMessage: async () => {},
  branchConversation: async () => {},
  removeMessage: async () => {},
  deleteConversation: async () => {},
  createProject: async () => "story-project",
  renameProject: async () => {},
  deleteProject: async () => {},
  clearAll: async () => {}
};

export const LinkedSyncPaused: Story = {
  name: "Linked device moved to another device",
  args: {
    auth: signedInAuth,
    connect: verifiedConnect,
    streamChat: fixtureStream,
    storage: null,
    history: EMPTY_HISTORY,
    now: NOW,
    linkedWorkspace: true,
    admission: { status: "blocked", reason: "replace-required" },
    onRelinkDevice: () => {}
  }
};

export const Conversation: Story = {
  name: "Conversation",
  args: {
    auth: signedInAuth,
    connect: verifiedConnect,
    streamChat: fixtureStream,
    storage: null,
    conversationStorage: seededStorage(
      [
        {
          role: "user",
          text: "What does the verified pill actually mean?"
        },
        {
          role: "assistant",
          text: "The client verified the router's **attestation** before the request left this device.\n\n- The contacted host is not an attested fact.\n- The transcript stays on this device.\n\nTry `Verified` beside the input for the report."
        }
      ],
      "Verified pill"
    ),
    now: NOW
  }
};

/**
 * Two calendar days in one transcript. The first day opens with a prompt; the
 * reply lands after midnight, so the second day opens with an answer. That is
 * the pair of cases the day folio has to space identically.
 */
export const TwoDays: Story = {
  name: "Two days",
  args: {
    auth: signedInAuth,
    connect: verifiedConnect,
    streamChat: fixtureStream,
    storage: null,
    conversationStorage: seededStorage(
      [
        {
          role: "user",
          text: "Is this offer a promotion or a lateral move?",
          at: "2026-11-26T23:54:00.000Z"
        },
        {
          role: "assistant",
          text: "A lateral move with a new title. The **band** is what changed, and the band is what you negotiate against.",
          at: "2026-11-27T00:03:00.000Z"
        },
        {
          role: "user",
          text: "Then how do I ask for the title to match?",
          at: "2026-11-27T00:12:00.000Z"
        },
        {
          role: "assistant",
          text: "Ask for the band first. A title follows a band, not the other way round.",
          at: "2026-11-27T00:14:00.000Z"
        }
      ],
      "Offer or lateral move"
    ),
    now: NOW
  }
};

export const ShortExchanges: Story = {
  name: "Short exchanges",
  args: {
    auth: signedInAuth,
    connect: verifiedConnect,
    streamChat: fixtureStream,
    storage: null,
    conversationStorage: seededStorage(
      [
        { role: "user", text: "Hello" },
        { role: "assistant", text: "Hi there! How can I help you today?" },
        { role: "user", text: "hey there" },
        { role: "assistant", text: "Hey! What's on your mind today?" },
        { role: "user", text: "I am Sam" },
        {
          role: "assistant",
          text: "Got it! Could you tell me a bit more about what you'd like to discuss or get help with? Whether it's something technical or anything else, just let me know."
        },
        { role: "user", text: "what is my name" },
        {
          role: "assistant",
          text: "I don't actually have a record of your name. If you'd like me to address you by name, tell me what you'd prefer to be called."
        },
        { role: "user", text: "I told you I am Sam" },
        {
          role: "assistant",
          text: "Got it, Sam! Nice to meet you. What can I help you with today?"
        }
      ],
      "Short exchanges"
    ),
    now: NOW
  }
};

export const Streaming: Story = {
  name: "Streaming (send to watch the reply reveal)",
  args: {
    auth: signedInAuth,
    connect: verifiedConnect,
    streamChat: slowStream,
    storage: null,
    conversationStorage: new StoryStorage(),
    now: NOW
  }
};

export const SendError: Story = {
  name: "Send error (send to see the block)",
  args: {
    auth: signedInAuth,
    connect: verifiedConnect,
    streamChat: protocolFailureStream,
    storage: null,
    conversationStorage: new StoryStorage(),
    now: NOW
  }
};

/**
 * A failed turn without an interaction. `M1Chat` only reaches this state after
 * a send fails, so the fixture composes the same pieces in the same shell: the
 * folio, the exchange that led to the retry, the saved prompt, the notice, and
 * the composer that will retry it. This is the only reference for
 * `M1FailureNotice`.
 */
export const FailedTurn: Story = {
  name: "Failed turn",
  render: () => (
    <div data-m1-app className="flex h-dvh w-full flex-col bg-m1-canvas text-m1-ink">
      <M1ChatHeader
        title="Salary band"
        transcript=""
        onOpenSidebar={() => {}}
        onNewChat={() => {}}
        busy={false}
        compact={true}
        showNewChat={false}
        sidebarTriggerRef={createRef<HTMLButtonElement>()}
      />
      <div
        data-testid="m1-message-log"
        className="m1-scroll flex min-h-0 flex-1 overflow-y-auto"
        role="log"
        aria-label="Failed turn"
      >
        <div className="mx-auto flex min-h-full w-full max-w-[720px] flex-col justify-end px-4 pt-6 pb-8 md:px-6 m1-wide:px-0">
          <div className="m1-wide:pl-16 m1-wide:pr-4">
            <div className="max-w-[640px]">
              <M1DayDivider label="Today" />
              <div data-m1-day-stack className="flex flex-col gap-8">
                <div data-m1-exchange className="flex flex-col gap-4">
                  <M1UserMessage text="I need to push back on the salary band they offered." />
                  <M1AssistantMessage text="Push back on the band, not the title. The band sets the floor for everything that follows, and a title can be revisited in six months." />
                </div>
                <div data-m1-exchange className="flex flex-col gap-4">
                  <M1UserMessage text="Draft the first two sentences of that reply." />
                </div>
              </div>
              {/* The production column that follows the day stacks: `gap-3 pt-4`
                  owns the 16px above a trailing note and the 12px between two. */}
              <div data-m1-transcript-notices className="flex flex-col gap-3 pt-4">
                <M1FailureNotice
                  title="No reply"
                  message="The request timed out after 60 seconds. Retry the last turn or discard it below."
                  onRetry={() => {}}
                  onDiscard={() => {}}
                />
              </div>
            </div>
          </div>
        </div>
      </div>
      <div className="shrink-0 m1-wide:pr-2.5">
        <div className="mx-auto w-full max-w-[720px] px-4 pb-[calc(var(--m1-safe-b)+16px)] md:px-6 md:pb-[calc(var(--m1-safe-b)+24px)] m1-wide:pl-16 m1-wide:pr-4">
          <M1Composer
            value=""
            onChange={() => {}}
            onSubmit={() => {}}
            onStop={() => {}}
            inFlight={false}
            canSend={false}
            verifying={false}
            trustSurface={VERIFIED_SURFACE}
            trustOpen={false}
            onToggleTrust={() => {}}
            onRetryTrust={() => {}}
            onAcceptTrust={() => {}}
            onOpenTrustDetails={() => {}}
            now={new Date("2026-12-03T14:32:00Z")}
            variant="thread"
          />
        </div>
      </div>
    </div>
  )
};

/**
 * An agent run that failed, in the same shell as `Failed turn`. The saved
 * prompt is the one the retry sends again, so the note's recovery verb is
 * `Try again` rather than the chat's `Retry`; the composition, the order and
 * the 16px gap between the two actions are unchanged. This is the 390/1280
 * reference for that label.
 */
export const AgentFailedTurn: Story = {
  name: "Agent failed turn",
  render: () => (
    <div data-m1-app className="flex h-dvh w-full flex-col bg-m1-canvas text-m1-ink">
      <M1ChatHeader
        title="Salary band"
        transcript=""
        onOpenSidebar={() => {}}
        onNewChat={() => {}}
        busy={false}
        compact={true}
        showNewChat={false}
        sidebarTriggerRef={createRef<HTMLButtonElement>()}
      />
      <div
        data-testid="m1-message-log"
        className="m1-scroll flex min-h-0 flex-1 overflow-y-auto"
        role="log"
        aria-label="Agent failed turn"
      >
        <div className="mx-auto flex min-h-full w-full max-w-[720px] flex-col justify-end px-4 pt-6 pb-8 md:px-6 m1-wide:px-0">
          <div className="m1-wide:pl-16 m1-wide:pr-4">
            <div className="max-w-[640px]">
              <M1DayDivider label="Today" />
              <div data-m1-day-stack className="flex flex-col gap-8">
                <div data-m1-exchange className="flex flex-col gap-4">
                  <M1UserMessage text="I need to push back on the salary band they offered." />
                  <M1AssistantMessage text="Push back on the band, not the title. The band sets the floor for everything that follows, and a title can be revisited in six months." />
                </div>
                <div data-m1-exchange className="flex flex-col gap-4">
                  <M1UserMessage text="Draft the first two sentences of that reply." />
                </div>
              </div>
              {/* The production column that follows the day stacks: `gap-3 pt-4`
                  owns the 16px above a trailing note and the 12px between two. */}
              <div data-m1-transcript-notices className="flex flex-col gap-3 pt-4">
                <M1FailureNotice
                  title="No reply"
                  message="The agent run stopped unexpectedly. Run the saved prompt again, or discard it below."
                  onRetry={() => {}}
                  onDiscard={() => {}}
                  retryLabel="Try again"
                />
              </div>
            </div>
          </div>
        </div>
      </div>
      <div className="shrink-0 m1-wide:pr-2.5">
        <div className="mx-auto w-full max-w-[720px] px-4 pb-[calc(var(--m1-safe-b)+16px)] md:px-6 md:pb-[calc(var(--m1-safe-b)+24px)] m1-wide:pl-16 m1-wide:pr-4">
          <M1Composer
            value=""
            onChange={() => {}}
            onSubmit={() => {}}
            onStop={() => {}}
            inFlight={false}
            canSend={false}
            verifying={false}
            trustSurface={VERIFIED_SURFACE}
            trustOpen={false}
            onToggleTrust={() => {}}
            onRetryTrust={() => {}}
            onAcceptTrust={() => {}}
            onOpenTrustDetails={() => {}}
            now={new Date("2026-12-03T14:32:00Z")}
            variant="thread"
          />
        </div>
      </div>
    </div>
  )
};

/**
 * A restored prompt that never got an answer, in the same shell as `Failed
 * turn`. There is no note and no reason: nothing failed on screen, the turn
 * simply waits. The recovery lives on the prompt's own row, and the composer
 * beside it is live — typing a second wording continues the same branch
 * instead of being refused. This is the 390/1280 reference for that row.
 */
export const UnansweredPrompt: Story = {
  name: "Prompt with no reply",
  render: () => (
    <div data-m1-app className="flex h-dvh w-full flex-col bg-m1-canvas text-m1-ink">
      <M1ChatHeader
        title="Salary band"
        transcript=""
        onOpenSidebar={() => {}}
        onNewChat={() => {}}
        busy={false}
        compact={true}
        showNewChat={false}
        sidebarTriggerRef={createRef<HTMLButtonElement>()}
      />
      <div
        data-testid="m1-message-log"
        className="m1-scroll flex min-h-0 flex-1 overflow-y-auto"
        role="log"
        aria-label="Prompt with no reply"
      >
        <div className="mx-auto flex min-h-full w-full max-w-[720px] flex-col justify-end px-4 pt-6 pb-8 md:px-6 m1-wide:px-0">
          <div className="m1-wide:pl-16 m1-wide:pr-4">
            <div className="max-w-[640px]">
              <M1DayDivider label="Today" />
              <div data-m1-day-stack className="flex flex-col gap-8">
                <div data-m1-exchange className="flex flex-col gap-4">
                  <M1UserMessage text="I need to push back on the salary band they offered." />
                  <M1AssistantMessage text="Push back on the band, not the title. The band sets the floor for everything that follows, and a title can be revisited in six months." />
                </div>
                <div data-m1-exchange className="flex flex-col gap-4">
                  <M1UserMessage
                    text="Draft the first two sentences of that reply."
                    status={
                      <M1TurnRecovery
                        retryLabel="Retry"
                        retryAriaLabel="Retry last turn"
                        onRetry={() => {}}
                        onDiscard={() => {}}
                      />
                    }
                  />
                </div>
              </div>
            </div>
          </div>
        </div>
      </div>
      <div className="shrink-0 m1-wide:pr-2.5">
        <div className="mx-auto w-full max-w-[720px] px-4 pb-[calc(var(--m1-safe-b)+16px)] md:px-6 md:pb-[calc(var(--m1-safe-b)+24px)] m1-wide:pl-16 m1-wide:pr-4">
          <M1Composer
            value="Second wording"
            onChange={() => {}}
            onSubmit={() => {}}
            onStop={() => {}}
            inFlight={false}
            canSend={true}
            verifying={false}
            trustSurface={VERIFIED_SURFACE}
            trustOpen={false}
            onToggleTrust={() => {}}
            onRetryTrust={() => {}}
            onAcceptTrust={() => {}}
            onOpenTrustDetails={() => {}}
            now={new Date("2026-12-03T14:32:00Z")}
            variant="thread"
          />
        </div>
      </div>
    </div>
  )
};

/**
 * The anchored regenerate failure, composed without an interaction so the
 * reference is deterministic. The reply has no version row yet, so its actions
 * join the turn's layout and stay shown while the note is present; the note
 * sits below their 44px targets. The 390 capture sees the touch state; the
 * 1280 capture proves the actions are real height, not an invisible band.
 */
export const RegenerateFailed: Story = {
  name: "Regenerate failed under the reply",
  render: () => (
    <div data-m1-app className="flex h-dvh w-full flex-col bg-m1-canvas text-m1-ink">
      <M1ChatHeader
        title="Salary band"
        transcript=""
        onOpenSidebar={() => {}}
        onNewChat={() => {}}
        busy={false}
        compact={true}
        showNewChat={false}
        sidebarTriggerRef={createRef<HTMLButtonElement>()}
      />
      <div
        data-testid="m1-message-log"
        className="m1-scroll flex min-h-0 flex-1 overflow-y-auto"
        role="log"
        aria-label="Regenerate failed"
      >
        <div className="mx-auto flex min-h-full w-full max-w-[720px] flex-col justify-end px-4 pt-6 pb-8 md:px-6 m1-wide:px-0">
          <div className="m1-wide:pl-16 m1-wide:pr-4">
            <div className="max-w-[640px]">
              <M1DayDivider label="Today" />
              <div data-m1-day-stack className="flex flex-col gap-8">
                <div data-m1-exchange className="flex flex-col gap-4">
                  <div className="flex flex-col">
                    <M1UserMessage text="Draft the first two sentences of that reply." />
                  </div>
                  <div className="flex flex-col gap-4">
                    <M1AssistantMessage
                      text="I've drafted the opening and kept the tone direct: the band is the constraint, not the title."
                      onRegenerate={() => {}}
                      actionsInFlow
                      revealed
                    />
                    <M1FailureNotice
                      title="Regenerate failed"
                      message="The request timed out after 60 seconds. The earlier answer is still here."
                    />
                  </div>
                </div>
              </div>
            </div>
          </div>
        </div>
      </div>
      <div className="shrink-0 m1-wide:pr-2.5">
        <div className="mx-auto w-full max-w-[720px] px-4 pb-[calc(var(--m1-safe-b)+16px)] md:px-6 md:pb-[calc(var(--m1-safe-b)+24px)] m1-wide:pl-16 m1-wide:pr-4">
          <M1Composer
            value=""
            onChange={() => {}}
            onSubmit={() => {}}
            onStop={() => {}}
            inFlight={false}
            canSend={false}
            verifying={false}
            trustSurface={VERIFIED_SURFACE}
            trustOpen={false}
            onToggleTrust={() => {}}
            onRetryTrust={() => {}}
            onAcceptTrust={() => {}}
            onOpenTrustDetails={() => {}}
            now={new Date("2026-12-03T14:32:00Z")}
            variant="thread"
          />
        </div>
      </div>
    </div>
  )
};

/**
 * The branch point, in the real shell: the edited prompt is the branch on
 * screen, and the count plus the two arrows under it are the only UI the fork
 * added. Pressing the left arrow shows the prompt it replaced and the answer
 * that belonged to it; typing and editing again adds a third.
 */
export const Branched: Story = {
  name: "Edited prompt with two versions",
  args: {
    auth: signedInAuth,
    connect: verifiedConnect,
    streamChat: fixtureStream,
    storage: null,
    conversationStorage: branchedStorage(),
    now: NOW
  }
};

/**
 * The header with the longest title the app keeps. On a phone the row has a
 * 36px drawer trigger on the left and Branches plus New chat on the right, so a
 * title this long is the case that cannot fit: it has to truncate inside its own
 * cell instead of running under either cluster.
 */
export const LongTitle: Story = {
  name: "Title at the 48-character limit",
  args: {
    auth: signedInAuth,
    connect: verifiedConnect,
    streamChat: fixtureStream,
    storage: null,
    conversationStorage: branchedStorage(TITLE_AT_LIMIT),
    now: NOW
  }
};

/**
 * A branched chat in a native workspace with the longest title the app keeps:
 * Files, Branches and New chat all draw, which is the widest the right-hand
 * cluster gets. On a phone that cluster is 108px, so the title still has to
 * truncate between the drawer and the controls without leaving the axis.
 */
export const BranchedFiles: Story = {
  name: "Branched chat with Files and a full title",
  args: {
    auth: signedInAuth,
    connect: verifiedConnect,
    streamChat: fixtureStream,
    storage: null,
    workspace: STORY_WORKSPACE,
    conversationStorage: branchedStorage(TITLE_AT_LIMIT),
    now: NOW
  }
};

/**
 * An open branch: the copied turns, the caption back to the chat it came from,
 * and a header control because the origin has a branch row. The caption is the
 * transcript's only route back without the sidebar.
 */
export const BranchedFrom: Story = {
  name: "Branched from another chat",
  args: {
    auth: signedInAuth,
    connect: verifiedConnect,
    streamChat: fixtureStream,
    storage: null,
    conversationStorage: branchedFromStorage(),
    now: NOW
  }
};

/**
 * The reply branch point, in the real shell: the answer on screen is the newest
 * version, and the arrows under it switch to the answer it replaced. The
 * version nav and the copy, read aloud and regenerate controls are one row.
 */
export const Regenerated: Story = {
  name: "Reply with two versions",
  args: {
    auth: signedInAuth,
    connect: verifiedConnect,
    streamChat: fixtureStream,
    storage: null,
    conversationStorage: regeneratedStorage(),
    now: NOW
  }
};

/**
 * The cross-day fork: the prompt and its new answer stay under 27 Nov even
 * though the version was written on 2 Dec. The folio cannot open between a
 * prompt and the answer that belongs to it.
 */
export const RegeneratedLater: Story = {
  name: "Reply regenerated on a later day",
  args: {
    auth: signedInAuth,
    connect: verifiedConnect,
    streamChat: fixtureStream,
    storage: null,
    conversationStorage: regeneratedLaterStorage(),
    now: NOW_LATER
  }
};

export const TrustFailure: Story = {
  name: "Trust failure",
  args: {
    auth: signedInAuth,
    connect: failedConnect,
    storage: null,
    conversationStorage: null,
    now: NOW
  }
};

/**
 * A lost path to the router, not a rejected report: the transcript stays
 * readable and the composer is paused.
 */
export const TrustUnreachable: Story = {
  name: "Trust not checked (offline)",
  args: {
    auth: signedInAuth,
    connect: unreachableConnect,
    storage: null,
    conversationStorage: new StoryStorage(),
    offline: true,
    now: NOW
  }
};

/**
 * A readable workspace that the relay has not admitted yet, with a populated
 * local transcript. The composer stays usable and quiet; the connectivity line
 * names the saved-here state while conversation storage holds the thread.
 */
export const SavedHere: Story = {
  name: "Saved here (not saving to your account)",
  args: {
    auth: signedInAuth,
    connect: verifiedConnect,
    streamChat: fixtureStream,
    storage: null,
    conversationStorage: seededStorage(
      [
        {
          role: "user",
          text: "Draft a short note to the team about the pilot timeline."
        },
        {
          role: "assistant",
          text: "Here is a direct version: the pilot starts on Monday, runs for two weeks, and we will share findings at the Friday review."
        }
      ],
      "Pilot timeline"
    ),
    connectivity: {
      label: M1_LOCAL_ONLY_LABEL,
      detail: M1_LOCAL_ONLY_DETAIL,
      tone: "ok"
    },
    admission: { status: "retryable" },
    now: NOW
  }
};

/**
 * A device whose account registration moved elsewhere. One compact line plus
 * the explicit confirmation lives in the composition root.
 */
export const ReplaceRequired: Story = {
  name: "Registration moved to another device",
  args: {
    auth: signedInAuth,
    connect: verifiedConnect,
    streamChat: fixtureStream,
    storage: null,
    conversationStorage: new StoryStorage(),
    admission: { status: "blocked", reason: "replace-required" },
    onUseThisDevice: () => {},
    now: NOW
  }
};

export const TrustLossDuringSend: Story = {
  name: "Trust loss during a send (send to see it)",
  args: {
    auth: signedInAuth,
    connect: verifiedConnect,
    streamChat: trustLossStream,
    storage: null,
    conversationStorage: new StoryStorage(),
    now: NOW
  }
};

export const LongMarkdown: Story = {
  name: "Long Markdown reply",
  args: {
    auth: signedInAuth,
    connect: verifiedConnect,
    streamChat: fixtureStream,
    storage: null,
    conversationStorage: seededStorage(
      [
        { role: "user", text: "Show me every Markdown shape" },
        { role: "assistant", text: LONG_MARKDOWN }
      ],
      "Markdown shapes"
    ),
    now: NOW
  }
};

/**
 * A reply the reader stopped. The partial text is ordinary transcript content;
 * the marker and its Retry are the only additions. The turn components are
 * composed directly because the marker is session state, not a stored message
 * property, so a seeded transcript cannot produce it.
 */
export const Interrupted: Story = {
  name: "Interrupted reply",
  render: () => (
    <div data-m1-app className="flex h-dvh min-h-dvh w-full flex-col bg-m1-canvas text-m1-ink">
      <div data-testid="m1-message-log" className="m1-scroll flex min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto flex min-h-full w-full max-w-[720px] flex-col justify-end px-4 pt-6 pb-8 md:px-6 m1-wide:px-0">
          <div className="max-w-[640px] m1-wide:pl-16 m1-wide:pr-4">
            <M1DayDivider label="Today" />
            <div data-m1-day-stack className="flex flex-col gap-8">
              <div data-m1-exchange className="flex flex-col gap-4">
                <M1UserMessage text="Summarise how the router is verified, then list what is checked." />
                <M1AssistantMessage
                  text={
                    "The client verifies the router before the request leaves this device.\n\n- The attestation report\n- The code digest\n- The freshness expiry\n\nThen it seals the prompt and"
                  }
                  interrupted
                  actionsInFlow
                  revealed
                  onRetry={() => {}}
                />
              </div>
            </div>
          </div>
        </div>
      </div>
      <div className="shrink-0 m1-wide:pr-2.5">
        <div className="mx-auto w-full max-w-[720px] px-4 pb-[calc(var(--m1-safe-b)+16px)] md:px-6 md:pb-[calc(var(--m1-safe-b)+24px)] m1-wide:pl-16 m1-wide:pr-4">
          <M1Composer
            value=""
            onChange={() => {}}
            onSubmit={() => {}}
            onStop={() => {}}
            inFlight={false}
            canSend={false}
            verifying={false}
            trustSurface={VERIFIED_SURFACE}
            trustOpen={false}
            onToggleTrust={() => {}}
            onRetryTrust={() => {}}
            onAcceptTrust={() => {}}
            onOpenTrustDetails={() => {}}
            now={new Date("2026-12-03T14:32:00Z")}
            variant="thread"
          />
        </div>
      </div>
    </div>
  )
};

export const StorageNotice: Story = {
  name: "Storage notice (expanded in the rail)",
  args: {
    auth: signedInAuth,
    connect: verifiedConnect,
    streamChat: fixtureStream,
    storage: null,
    conversationStorage: null,
    now: NOW
  }
};

export const Narrow390: Story = {
  name: "390 — start sheet",
  render: () => (
    <div
      data-m1-app
      className="mx-auto flex h-[844px] w-[390px] flex-col overflow-hidden bg-m1-canvas text-m1-ink"
    >
      <header className="shrink-0">
        <div className="mx-auto flex h-14 w-full max-w-[720px] items-center gap-2 px-4">
          <button
            type="button"
            aria-label="Open sidebar"
            className="inline-flex h-9 w-9 items-center justify-center rounded-m1-xs text-m1-ink-3"
          >
            <Menu className="h-5 w-5" aria-hidden="true" />
          </button>
          <M1Wordmark size="sm" />
        </div>
      </header>
      <div className="m1-scroll flex min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto flex min-h-full w-full max-w-[720px] flex-col justify-center px-4 pt-6 pb-8">
          <M1EmptyState onStarter={() => {}} />
        </div>
      </div>
      <div className="shrink-0">
        <div className="mx-auto w-full max-w-[720px] px-4 pb-[calc(var(--m1-safe-b)+16px)] md:pb-[calc(var(--m1-safe-b)+24px)]">
          <M1Composer
            value=""
            onChange={() => {}}
            onSubmit={() => {}}
            onStop={() => {}}
            inFlight={false}
            canSend={false}
            verifying={false}
            trustSurface={VERIFIED_SURFACE}
            trustOpen={false}
            onToggleTrust={() => {}}
            onRetryTrust={() => {}}
            onAcceptTrust={() => {}}
            onOpenTrustDetails={() => {}}
            now={new Date("2026-12-03T14:32:00Z")}
            variant="start"
          />
        </div>
      </div>
    </div>
  )
};

/**
 * The quote waiting above the field: an annotation with a rule, an author line
 * and the preview, not a card inside the composer's sheet. This is the 1280 and
 * 390 reference for the chip's label and its remove control.
 */
export const ComposerQuote: Story = {
  name: "Composer with a quote",
  render: () => (
    <div data-m1-app className="flex h-dvh w-full flex-col justify-end bg-m1-canvas text-m1-ink">
      <div className="shrink-0">
        <div className="mx-auto w-full max-w-[720px] px-4 pb-[calc(var(--m1-safe-b)+16px)] md:px-6 md:pb-[calc(var(--m1-safe-b)+24px)]">
          <M1Composer
            value=""
            onChange={() => {}}
            onSubmit={() => {}}
            onStop={() => {}}
            inFlight={false}
            canSend={false}
            verifying={false}
            trustSurface={VERIFIED_SURFACE}
            trustOpen={false}
            onToggleTrust={() => {}}
            onRetryTrust={() => {}}
            onAcceptTrust={() => {}}
            onOpenTrustDetails={() => {}}
            now={new Date("2026-12-03T14:32:00Z")}
            variant="thread"
            quote={{
              text: "They say think deep. Fine: I've got excellent depth perception — I can tell exactly how far a horizon is and it is never as far as the brochure promised.",
              role: "user"
            }}
            onClearQuote={() => {}}
          />
        </div>
      </div>
    </div>
  )
};

export const SignedOut: Story = {
  name: "Signed out (auth gate)",
  args: {
    auth: signedOutAuth,
    connect: verifiedConnect,
    storage: null,
    conversationStorage: null,
    now: NOW
  }
};

export const Unentitled: Story = {
  name: "Signed in but unentitled",
  args: {
    auth: unentitledAuth,
    connect: verifiedConnect,
    storage: null,
    conversationStorage: null,
    now: NOW
  }
};

export const TrialActive: Story = {
  name: "Active Pro trial",
  args: {
    auth: signedInAuth,
    connect: verifiedConnect,
    streamChat: fixtureStream,
    billing: chatBilling(CHAT_TRIAL_ACTIVE),
    storage: null,
    conversationStorage: seededStorage(
      [
        { role: "user", text: "Draft a launch checklist for the trial." },
        {
          role: "assistant",
          text: "Here is a short checklist:\n\n- Confirm the trial dates.\n- Invite two teammates.\n- Review the allowance notice."
        }
      ],
      "Trial launch"
    ),
    now: NOW
  }
};

export const TrialCanceled: Story = {
  name: "Canceled Pro trial with access",
  args: {
    auth: signedInAuth,
    connect: verifiedConnect,
    streamChat: fixtureStream,
    billing: chatBilling(CHAT_TRIAL_CANCELED),
    storage: null,
    conversationStorage: seededStorage(
      [
        { role: "user", text: "What happens after I cancel the trial?" },
        {
          role: "assistant",
          text: "You keep Pro until the end date shown in the sidebar. You will not be charged."
        }
      ],
      "Trial cancellation"
    ),
    now: NOW
  }
};

export const UnentitledTrialOffer: Story = {
  name: "Unentitled with trial and referral",
  args: {
    auth: unentitledAuth,
    billing: chatBilling(CHAT_TRIAL_AVAILABLE),
    connect: verifiedConnect,
    storage: null,
    conversationStorage: null,
    now: NOW
  }
};

/**
 * The one dictation session voice mode listens through, with a port that opens
 * on command and says nothing. The story needs the real loop to run, and the
 * loop needs a shell that answers; nothing here claims a microphone was read.
 */
function storyDictation(): DictationEngine {
  const listeners = new Set<(event: DictationStreamEvent) => void>();
  const port: DictationPort = {
    status: async () => ({ available: true, code: null }),
    start: async () => {},
    stop: async () => ({ text: "", capped: false }),
    cancel: async () => {},
    startStream: async () => {},
    stopStream: async () => "",
    cancelStream: async () => {},
    onTranscript: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    }
  };
  return createDictation(() => port);
}

/** A speaker that answers and plays nothing. */
const STORY_SPEECH: SpeechOutput = {
  availability: async () => ({ available: true, reason: null }),
  speak: async () => {},
  stop: () => {},
  isSpeaking: () => false
};

/**
 * The voice surface over the chat it belongs to.
 *
 * Every other voice frame composes the orb on its own; this one mounts it
 * where it ships, inside the real shell with the rail and the conversation
 * behind it. The frame is the proof that the mode is a row above the composer:
 * the sidebar, the transcript and the sheet are all still there, readable and
 * pressable, with one orb between the last message and the field.
 */
function VoiceOverChatFrame(args: ComponentProps<typeof M1Chat>): ReactElement {
  // One engine for the composer and the loop, made once: a fresh one per render
  // would hand the loop a session the composer never saw.
  const devices = useMemo(() => ({ dictation: storyDictation(), speech: STORY_SPEECH }), []);
  return <M1Chat {...args} voiceDevices={devices} />;
}

export const VoiceOverChat: Story = {
  name: "Voice mode over the chat",
  args: {
    auth: signedInAuth,
    connect: verifiedConnect,
    streamChat: fixtureStream,
    storage: null,
    conversationStorage: seededStorage(
      [
        { role: "user", text: "Book a table for two on Thursday." },
        {
          role: "assistant",
          text: "Riverside has a table at seven. Should I hold it?"
        }
      ],
      "Table for two"
    ),
    now: NOW,
    voiceChat: true
  },
  render: (args) => <VoiceOverChatFrame {...args} />,
  play: async ({ canvasElement }) => {
    // The chat mounts its session asynchronously, so the entry control is not
    // in the canvas when the play function starts.
    for (let attempt = 0; attempt < 80; attempt += 1) {
      const entry = canvasElement.querySelector<HTMLButtonElement>(
        'button[aria-label="Voice mode"]'
      );
      if (entry !== null) {
        entry.click();
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    // The mode opens on a promise; give the loop its frame before the capture.
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
};

/**
 * The phone's docked voice deck over the real chat. At a phone width the mode
 * starts centred; opening the hint docks the orb into the paper deck and
 * reveals the conversation above it. The chat is the normal transcript, so a
 * spoken reply would stream into the same reading column as a typed one.
 */
export const PhoneVoiceDeck: Story = {
  name: "Phone voice deck over the chat",
  args: {
    auth: signedInAuth,
    connect: verifiedConnect,
    streamChat: fixtureStream,
    storage: null,
    conversationStorage: seededStorage(
      [
        { role: "user", text: "When does the domain renew?" },
        {
          role: "assistant",
          text: "The domain renews on 3 December. I can remind you a week before."
        }
      ],
      "Domain renewal"
    ),
    now: NOW,
    voiceChat: true
  },
  render: (args) => <VoiceOverChatFrame {...args} />,
  play: async ({ canvasElement }) => {
    const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
    for (let attempt = 0; attempt < 80; attempt += 1) {
      const entry = canvasElement.querySelector<HTMLButtonElement>(
        'button[aria-label="Voice mode"]'
      );
      if (entry !== null) {
        entry.click();
        break;
      }
      await wait(50);
    }
    await wait(200);
    const hint = canvasElement.querySelector<HTMLButtonElement>(
      '[data-testid="m1-voice-phone-hint"]'
    );
    if (hint !== null) {
      hint.click();
      await wait(100);
    }
  }
};
