import type { Meta, StoryObj } from "@storybook/react";
import { ConnectorsPage } from "./ConnectorsPage";
import type { ConnectorCatalogEntry, ConnectorStatus, ConnectorsPort } from "./useConnectors";

/**
 * A representative slice of the closed catalog: one category each and one
 * provider without a published mark (Monday). The real catalog carries 39
 * visible entries (41 with the hidden address entries).
 */
const CATALOG: readonly ConnectorCatalogEntry[] = [
  {
    id: "notion",
    name: "Notion",
    summary: "Workspace pages, databases, and search.",
    category: "productivity",
    kind: "remoteMcp",
    auth: "mcpDcr",
    available: true,
    setup: null
  },
  {
    id: "todoist",
    name: "Todoist",
    summary: "Tasks, projects, and due dates.",
    category: "productivity",
    kind: "remoteMcp",
    auth: "mcpDcr",
    available: true,
    setup: null
  },
  {
    id: "monday",
    name: "Monday",
    summary: "Boards, items, and columns.",
    category: "productivity",
    kind: "remoteMcp",
    auth: "mcpDcr",
    available: true,
    setup: null
  },
  {
    id: "linear",
    name: "Linear",
    summary: "Issues, projects, and cycles.",
    category: "teams",
    kind: "remoteMcp",
    auth: "mcpDcr",
    available: true,
    setup: null
  },
  {
    id: "stripe",
    name: "Stripe",
    summary: "Payments, customers, and invoices.",
    category: "business",
    kind: "remoteMcp",
    auth: "mcpDcr",
    available: true,
    setup: null
  },
  {
    id: "intercom",
    name: "Intercom",
    summary: "Customer conversations and contacts.",
    category: "business",
    kind: "remoteMcp",
    auth: "mcpDcr",
    available: true,
    setup: null
  },
  {
    id: "github",
    name: "GitHub",
    summary: "Repositories, issues, and code search.",
    category: "developer",
    kind: "native",
    auth: "apiKey",
    available: true,
    setup: null
  },
  {
    id: "vercel",
    name: "Vercel",
    summary: "Projects, deployments, and logs.",
    category: "developer",
    kind: "remoteMcp",
    auth: "mcpDcr",
    available: true,
    setup: null
  }
];

const CONNECTED: readonly ConnectorStatus[] = [
  { kind: "ready", provider: "notion", accountId: "acct-studio", actions: 3 },
  { kind: "expired", provider: "github", accountId: "acct-code" }
];

const EMPTY: readonly ConnectorStatus[] = [];

/** A port with fixed answers. Nothing here reaches IPC. */
function storyPort(
  statuses: readonly ConnectorStatus[],
  catalog: readonly ConnectorCatalogEntry[] = CATALOG
): ConnectorsPort {
  return {
    catalog: async () => ({ ok: true, value: catalog }),
    list: async () => ({ ok: true, value: statuses }),
    begin: async () => ({
      ok: true,
      value: {
        attemptId: "story-attempt",
        authorizeUrl: "https://mcp.notion.com/authorize",
        opened: true
      }
    }),
    reopen: async () => ({ ok: true, value: undefined }),
    complete: async () => ({
      ok: true,
      value: { kind: "ready", provider: "notion", accountId: "acct-studio", actions: 3 }
    }),
    cancel: async () => ({ ok: true, value: undefined }),
    disconnect: async () => ({ ok: true, value: undefined }),
    apiKey: async () => ({
      ok: true,
      value: { kind: "ready", provider: "github", accountId: "acct-code", actions: 4 }
    })
  };
}

function Stage({
  statuses,
  catalog = CATALOG
}: {
  statuses: readonly ConnectorStatus[];
  catalog?: readonly ConnectorCatalogEntry[];
}) {
  return (
    <div data-m1-app className="flex min-h-screen flex-col bg-m1-canvas text-m1-ink">
      <ConnectorsPage onBack={() => {}} port={storyPort(statuses, catalog)} />
    </div>
  );
}

function buttonByText(label: string, scope: ParentNode = document): HTMLButtonElement | undefined {
  return Array.from(scope.querySelectorAll<HTMLButtonElement>("button")).find((node) =>
    (node.textContent ?? "").includes(label)
  );
}

async function settle(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 20));
}

const meta = {
  title: "M1/Connectors",
  parameters: {
    layout: "fullscreen"
  }
} satisfies Meta;

export default meta;
type Story = StoryObj<typeof meta>;

/** The page on a working device: two connected apps, the rest available. */
export const Connected: Story = {
  name: "Connectors — connected",
  render: () => <Stage statuses={CONNECTED} />
};

/** A saved account this build cannot refresh: the state must stay readable. */
export const Unsupported: Story = {
  name: "Connectors — unsupported account",
  render: () => (
    <Stage
      statuses={[
        { kind: "ready", provider: "notion", accountId: "acct-studio", actions: 3 },
        { kind: "unsupported", provider: "monday", reason: "unsupported" }
      ]}
    />
  )
};

/** Nothing connected yet: the catalog starts directly, with no connected section. */
export const Empty: Story = {
  name: "Connectors — nothing connected",
  render: () => <Stage statuses={EMPTY} />
};

/** The consent step, opened from the Notion tile. */
export const Consent: Story = {
  name: "Connectors — consent",
  render: () => <Stage statuses={EMPTY} />,
  play: async ({ canvasElement }) => {
    await settle();
    buttonByText("Notion", canvasElement)?.click();
    await settle();
  }
};

/** The wait after the browser round trip starts. */
export const Waiting: Story = {
  name: "Connectors — waiting",
  render: () => <Stage statuses={EMPTY} />,
  play: async ({ canvasElement }) => {
    await settle();
    buttonByText("Notion", canvasElement)?.click();
    await settle();
    buttonByText("Continue")?.click();
    await settle();
  }
};

/** A search that matches nothing: one sentence, and no standing headings. */
export const NoMatches: Story = {
  name: "Connectors — no matches",
  render: () => <Stage statuses={CONNECTED} />,
  play: async ({ canvasElement }) => {
    await settle();
    const input = canvasElement.querySelector<HTMLInputElement>(
      '[data-testid="m1-connectors-search"]'
    );
    if (input === null) return;
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")?.set;
    setter?.call(input, "zzzz");
    input.dispatchEvent(new Event("input", { bubbles: true }));
    await settle();
  }
};

/** The longest names in the catalog, at the narrowest tile the page renders. */
export const LongNames: Story = {
  name: "Connectors — long names",
  render: () => (
    <Stage
      statuses={EMPTY}
      catalog={[
        CATALOG[0]!,
        {
          id: "privacy",
          name: "Privacy.com",
          summary: "Virtual cards and card transactions.",
          category: "productivity",
          kind: "remoteMcp",
          auth: "mcpDcr",
          available: true,
          setup: null
        },
        {
          id: "cloudflare",
          name: "Cloudflare",
          summary: "Zones, DNS records, and workers.",
          category: "developer",
          kind: "remoteMcp",
          auth: "mcpDcr",
          available: true,
          setup: null
        }
      ]}
    />
  )
};
