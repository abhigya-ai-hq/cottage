import { expect, test } from "bun:test";
import { act, create, type ReactTestInstance, type ReactTestRenderer } from "react-test-renderer";
import {
  ConnectorsPage,
  type ConnectorCallbackHandler,
  type ConnectorCallbackSubscribe
} from "./ConnectorsPage";
import { connectorMarkAsset } from "./connectorMarks";
import {
  connectorKey,
  connectorFailureFor,
  type ConnectorCatalogEntry,
  type ConnectorFailure,
  type ConnectorStatus,
  type ConnectorsPort
} from "./useConnectors";

function entry(
  id: string,
  name: string,
  category: ConnectorCatalogEntry["category"],
  overrides: Partial<ConnectorCatalogEntry> = {}
): ConnectorCatalogEntry {
  return {
    id,
    name,
    summary: `Notes about ${id}.`,
    category,
    kind: "remoteMcp",
    auth: "mcpDcr",
    available: true,
    setup: null,
    ...overrides
  };
}

const CATALOG: readonly ConnectorCatalogEntry[] = [
  entry("notion", "Notion", "productivity"),
  entry("todoist", "Todoist", "productivity"),
  entry("monday", "Monday", "productivity"),
  entry("gmail", "Gmail", "communication"),
  entry("linear", "Linear", "teams"),
  entry("stripe", "Stripe", "business"),
  entry("github", "GitHub", "developer", { kind: "native", auth: "apiKey" })
];

function status(
  kind: ConnectorStatus["kind"],
  provider: string,
  accountId: string
): ConnectorStatus {
  if (kind === "ready") return { kind, provider, accountId, actions: 3 };
  if (kind === "expired") return { kind, provider, accountId };
  return { kind, provider, reason: "unsupported" };
}

interface FakePort extends ConnectorsPort {
  readonly calls: string[];
  readonly disconnects: Array<[string, string]>;
}

function fakePort(
  options: {
    readonly catalog?: readonly ConnectorCatalogEntry[];
    readonly statuses?: readonly ConnectorStatus[];
    readonly completeFailure?: ConnectorFailure;
    readonly disconnectFailure?: ConnectorFailure;
    readonly attemptFor?: (provider: string) => string;
  } = {}
): FakePort {
  const calls: string[] = [];
  const disconnects: Array<[string, string]> = [];
  const catalog = options.catalog ?? CATALOG;
  const current: ConnectorStatus[] = [...(options.statuses ?? [])];
  const attemptFor = options.attemptFor ?? (() => "attempt-1");
  return {
    calls,
    disconnects,
    catalog: async () => {
      calls.push("catalog");
      return { ok: true, value: catalog };
    },
    list: async () => {
      calls.push("list");
      return { ok: true, value: current };
    },
    begin: async (provider) => {
      calls.push(`begin:${provider}`);
      return {
        ok: true,
        value: {
          attemptId: attemptFor(provider),
          authorizeUrl: "https://provider.example/authorize",
          opened: true
        }
      };
    },
    reopen: async () => ({ ok: true, value: undefined }),
    complete: async (attemptId) => {
      calls.push(`complete:${attemptId}`);
      if (options.completeFailure !== undefined) return options.completeFailure;
      const next = status("ready", "notion", "acct-studio");
      if (!current.some((item) => connectorKey(item) === connectorKey(next))) current.push(next);
      return { ok: true, value: next };
    },
    cancel: async () => ({ ok: true, value: undefined }),
    disconnect: async (provider, accountId) => {
      disconnects.push([provider, accountId]);
      if (options.disconnectFailure !== undefined) return options.disconnectFailure;
      return { ok: true, value: undefined };
    },
    apiKey: async () => ({ ok: true, value: status("ready", "github", "acct-code") })
  };
}

function textContent(node: ReactTestInstance): string {
  return node.children
    .map((child) => (typeof child === "string" ? child : textContent(child)))
    .join("");
}

function allText(root: ReactTestRenderer): string {
  return textContent(root.root);
}

function tile(root: ReactTestRenderer, id: string): ReactTestInstance | undefined {
  return root.root.findAll((node) => node.props["data-testid"] === `m1-connector-tile-${id}`)[0];
}

function button(root: ReactTestRenderer, label: string): ReactTestInstance | undefined {
  return root.root.findAllByType("button").find((node) => textContent(node).trim() === label);
}

function disconnectButton(root: ReactTestRenderer, id: string): ReactTestInstance | undefined {
  return tile(root, id)?.findAllByType("button")[0];
}

function buttonContaining(root: ReactTestRenderer, label: string): ReactTestInstance | undefined {
  return root.root.findAllByType("button").find((node) => textContent(node).includes(label));
}

function fakeSubscribe(): {
  readonly subscribe: ConnectorCallbackSubscribe;
  readonly emit: (attemptId: string, callbackUrl: string) => void;
} {
  let handler: ConnectorCallbackHandler | null = null;
  return {
    subscribe: async (next) => {
      handler = next;
      return () => {
        handler = null;
      };
    },
    emit: (attemptId, callbackUrl) => handler?.(attemptId, callbackUrl)
  };
}

async function render(
  port: ConnectorsPort,
  options: {
    readonly subscribe?: ConnectorCallbackSubscribe;
    readonly focused?: string[];
    readonly onRequestApp?: () => void;
  } = {}
): Promise<ReactTestRenderer> {
  let root!: ReactTestRenderer;
  const createOptions =
    options.focused === undefined
      ? undefined
      : {
          createNodeMock: (element: {
            readonly type?: unknown;
            readonly props?: Record<string, unknown>;
          }) => {
            const testId = element.props?.["data-testid"];
            if (element.type !== "button" && testId !== "m1-connectors-page") return null;
            return {
              focus: () => {
                if (typeof testId === "string") options.focused?.push(testId);
              }
            };
          }
        };
  await act(async () => {
    root = create(
      <ConnectorsPage
        onBack={() => {}}
        port={port}
        subscribe={options.subscribe}
        onRequestApp={options.onRequestApp}
      />,
      createOptions
    );
  });
  return root;
}

async function search(root: ReactTestRenderer, value: string): Promise<void> {
  const field = root.root.findByProps({ "data-testid": "m1-connectors-search" });
  await act(async () => field.props.onChange({ target: { value } }));
}

test("the catalog groups by category in reading order and keeps catalog order", async () => {
  const root = await render(fakePort());

  const headings = root.root
    .findAllByType("h2")
    .map((node) => textContent(node))
    .filter((text) => text !== "");
  expect(headings).toEqual(["Productivity", "Communication", "Teams", "Business", "Developer"]);

  // The catalog order is preserved: every Provider keeps its native order.
  const page = allText(root);
  expect(page).not.toContain("Apps Cottage can use for you on this device.");
  expect(page.indexOf("Notion")).toBeLessThan(page.indexOf("Todoist"));
  expect(page.indexOf("Todoist")).toBeLessThan(page.indexOf("Monday"));
  expect(page.indexOf("Monday")).toBeLessThan(page.indexOf("Gmail"));
  expect(page.indexOf("Gmail")).toBeLessThan(page.indexOf("Linear"));

  root.unmount();
});

test("search filters both sections and drops empty categories", async () => {
  const root = await render(fakePort());

  await search(root, "stripe");

  expect(tile(root, "stripe")).toBeDefined();
  expect(tile(root, "notion")).toBeUndefined();
  const headings = root.root
    .findAllByType("h2")
    .map((node) => textContent(node))
    .filter((text) => text !== "");
  expect(headings).toEqual(["Business"]);

  await search(root, "zzzz");
  expect(allText(root)).toContain("No app matches that search.");
  const remaining = root.root
    .findAllByType("h2")
    .map((node) => textContent(node))
    .filter((text) => text !== "");
  expect(remaining).toEqual([]);

  root.unmount();
});

test("the search field carries a clear control only once it has a value", async () => {
  const root = await render(fakePort());

  expect(root.root.findAllByProps({ "data-testid": "m1-connectors-search-clear" })).toHaveLength(0);

  await search(root, "stripe");
  const clear = root.root.findByProps({ "data-testid": "m1-connectors-search-clear" });
  expect(clear.props["aria-label"]).toBe("Clear search");

  await act(async () => clear.props.onClick());

  expect(root.root.findByProps({ "data-testid": "m1-connectors-search" }).props.value).toBe("");
  expect(root.root.findAllByProps({ "data-testid": "m1-connectors-search-clear" })).toHaveLength(0);
  expect(tile(root, "notion")).toBeDefined();

  root.unmount();
});

test("a provider with no mark falls back to its monogram", async () => {
  const catalog = [
    entry("unknown_provider", "Unknown provider", "productivity"),
    entry("github", "GitHub", "developer")
  ];
  const root = await render(fakePort({ catalog }));

  const monogram = root.root.findByProps({
    "data-testid": "m1-connector-monogram-unknown_provider"
  });
  expect(textContent(monogram)).toBe("U");
  expect(
    root.root.findAll((node) => node.props["data-testid"] === "m1-connector-monogram-github")
  ).toHaveLength(0);

  root.unmount();
});

test("every visible catalog id draws its local logo asset", async () => {
  const visible: ReadonlyArray<readonly [string, string, ConnectorCatalogEntry["category"]]> = [
    ["github", "GitHub", "developer"],
    ["notion", "Notion", "productivity"],
    ["todoist", "Todoist", "productivity"],
    ["dropbox", "Dropbox", "productivity"],
    ["airtable", "Airtable", "productivity"],
    ["evernote", "Evernote", "productivity"],
    ["miro", "Miro", "productivity"],
    ["zapier", "Zapier", "productivity"],
    ["privacy", "Privacy", "productivity"],
    ["ynab", "YNAB", "productivity"],
    ["google_drive", "Google Drive", "productivity"],
    ["google_docs", "Google Docs", "productivity"],
    ["google_calendar", "Google Calendar", "productivity"],
    ["google_sheets", "Google Sheets", "productivity"],
    ["onedrive", "OneDrive", "productivity"],
    ["gmail", "Gmail", "communication"],
    ["outlook", "Outlook", "communication"],
    ["slack", "Slack", "communication"],
    ["microsoft_teams", "Microsoft Teams", "communication"],
    ["zoom", "Zoom", "communication"],
    ["google_meet", "Google Meet", "communication"],
    ["loom", "Loom", "communication"],
    ["atlassian", "Atlassian", "teams"],
    ["monday", "Monday", "teams"],
    ["clickup", "ClickUp", "teams"],
    ["stripe", "Stripe", "business"],
    ["paypal", "PayPal", "business"],
    ["square", "Square", "business"],
    ["intercom", "Intercom", "business"],
    ["wix", "Wix", "business"],
    ["wordpress", "WordPress", "business"],
    ["gitlab", "GitLab", "developer"],
    ["vercel", "Vercel", "developer"],
    ["cloudflare", "Cloudflare", "developer"],
    ["supabase", "Supabase", "developer"],
    ["linear", "Linear", "developer"],
    ["google_cloud", "Google Cloud", "developer"],
    ["azure", "Azure", "developer"],
    ["sentry", "Sentry", "developer"]
  ];

  for (const [id] of visible) {
    const asset = connectorMarkAsset(id);
    expect(asset).not.toBeNull();
    expect(asset!.src.startsWith("/connectors/")).toBe(true);
  }

  const catalog = visible.map(([id, name, category]) => entry(id, name, category));
  const root = await render(fakePort({ catalog }));

  for (const [id] of visible) {
    expect(
      root.root.findAll((node) => node.props["data-testid"] === `m1-connector-monogram-${id}`)
    ).toHaveLength(0);
    const tileNode = tile(root, id);
    expect(tileNode).toBeDefined();
    const image = tileNode!.findByType("img");
    expect(image.props.src).toBe(connectorMarkAsset(id)!.src);
    expect(image.props.alt).toBe("");
  }

  root.unmount();
});

test("a tile writes its state and never relies on hover", async () => {
  const root = await render(
    fakePort({
      statuses: [
        status("ready", "notion", "acct-studio"),
        status("expired", "todoist", "acct-personal"),
        status("unsupported", "monday", "acct-old")
      ]
    })
  );

  const notion = textContent(tile(root, "notion:acct-studio")!);
  expect(notion).toContain("Connected");
  expect(notion).toContain("Disconnect");
  // A saved account writes its state, not the catalog's summary.
  expect(notion).not.toContain("Notes about notion.");

  const todoist = textContent(tile(root, "todoist:acct-personal")!);
  expect(todoist).toContain("Reconnect needed");
  expect(todoist).toContain("Disconnect");

  // A saved account this build cannot refresh is not shown at all.
  expect(tile(root, "monday:")).toBeUndefined();

  // A connected provider is not offered a second time in the catalog.
  expect(tile(root, "notion")).toBeUndefined();

  root.unmount();
});

test("an unconnected tile writes only its name and offers one plus", async () => {
  const root = await render(fakePort({ statuses: [] }));

  const notion = tile(root, "notion");
  expect(notion).toBeDefined();
  expect(textContent(notion!)).toContain("Notion");
  expect(textContent(notion!)).not.toContain("Notes about notion.");
  // The plus is decorative; the control still announces the action in words.
  expect(textContent(notion!)).toContain("Connect");

  root.unmount();
});

test("an address-only entry is not shown", async () => {
  // A local fixture rather than the shared catalog: the build's catalog drops
  // address-only entries, so the picker's own guard needs a fixture that still
  // reaches it.
  const addressOnly = entry("home-assistant", "Home Assistant", "productivity", {
    kind: "address",
    auth: "none",
    summary: "A home server reached at a user-supplied address."
  });
  const root = await render(fakePort({ catalog: [addressOnly] }));

  expect(tile(root, "home-assistant")).toBeUndefined();
  expect(textContent(root.root)).not.toContain("Not available on this build");

  root.unmount();
});

test("a catalog entry unavailable on this build is not shown", async () => {
  const catalog = [
    entry("notion", "Notion", "productivity"),
    entry("slack", "Slack", "communication", { available: false }),
    entry("stripe", "Stripe", "business")
  ];
  const root = await render(fakePort({ catalog }));

  expect(tile(root, "slack")).toBeUndefined();
  expect(tile(root, "notion")).toBeDefined();
  expect(tile(root, "stripe")).toBeDefined();
  expect(textContent(root.root)).not.toContain("Not available on this build");

  root.unmount();
});

test("only the Disconnect control disconnects a connected tile", async () => {
  const port = fakePort({ statuses: [status("ready", "notion", "acct-studio")] });
  const root = await render(port);

  const notion = tile(root, "notion:acct-studio")!;
  expect(textContent(notion)).toContain("Disconnect");
  expect(notion.type).toBe("div");
  expect(notion.props.onClick).toBeUndefined();
  expect(notion.props["aria-haspopup"]).toBeUndefined();

  // Clicking the tile face does nothing; the action is its own control.
  await act(async () => notion.props.onClick?.());
  expect(port.disconnects).toEqual([]);

  const disconnect = disconnectButton(root, "notion:acct-studio")!;
  expect(disconnect.props["aria-label"]).toBe("Disconnect Notion");
  await act(async () => disconnect.props.onClick());

  expect(port.disconnects).toEqual([["notion", "acct-studio"]]);
  expect(tile(root, "notion:acct-studio")).toBeUndefined();
  expect(tile(root, "notion")).toBeDefined();
  expect(root.root.findAllByProps({ "data-testid": "m1-connector-detail" })).toHaveLength(0);

  root.unmount();
});

test("a reconnect-needed connection disconnects only from its control", async () => {
  const port = fakePort({ statuses: [status("expired", "todoist", "acct-personal")] });
  const root = await render(port);

  const todoist = tile(root, "todoist:acct-personal")!;
  expect(todoist.type).toBe("div");
  await act(async () => todoist.props.onClick?.());
  expect(port.disconnects).toEqual([]);

  await act(async () => disconnectButton(root, "todoist:acct-personal")?.props.onClick());

  expect(port.disconnects).toEqual([["todoist", "acct-personal"]]);
  expect(tile(root, "todoist:acct-personal")).toBeUndefined();
  expect(tile(root, "todoist")).toBeDefined();

  root.unmount();
});

test("a failed disconnect keeps the tile and paints one sentence", async () => {
  const failure = connectorFailureFor("remove");
  const port = fakePort({
    statuses: [status("ready", "notion", "acct-studio")],
    disconnectFailure: failure
  });
  const root = await render(port);

  await act(async () => disconnectButton(root, "notion:acct-studio")?.props.onClick());

  expect(tile(root, "notion:acct-studio")).toBeDefined();
  const alerts = root.root.findAllByProps({ role: "alert" }).map((node) => textContent(node));
  expect(alerts).toContain(failure.error);

  root.unmount();
});

test("a disconnect in flight reads Disconnecting and ignores presses", async () => {
  const base = fakePort({ statuses: [status("ready", "notion", "acct-studio")] });
  let finish!: () => void;
  const port: FakePort = {
    ...base,
    disconnect: async (provider, accountId) => {
      base.disconnects.push([provider, accountId]);
      await new Promise<void>((resolve) => {
        finish = resolve;
      });
      return { ok: true, value: undefined };
    }
  };
  const root = await render(port);

  await act(async () => disconnectButton(root, "notion:acct-studio")?.props.onClick());

  const pending = tile(root, "notion:acct-studio")!;
  expect(textContent(pending)).toContain("Disconnecting…");
  const pendingControl = disconnectButton(root, "notion:acct-studio")!;
  expect(pendingControl.props.disabled).toBe(true);
  expect(pendingControl.props["aria-busy"]).toBe(true);

  await act(async () => {
    pendingControl.props.onClick();
    finish();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });

  expect(base.disconnects).toEqual([["notion", "acct-studio"]]);
  expect(tile(root, "notion:acct-studio")).toBeUndefined();

  root.unmount();
});

test("a disconnected app returns focus to its catalog tile", async () => {
  const focused: string[] = [];
  const port = fakePort({ statuses: [status("ready", "notion", "acct-studio")] });
  const root = await render(port, { focused });

  await act(async () => disconnectButton(root, "notion:acct-studio")?.props.onClick());

  expect(focused.at(-1)).toBe("m1-connector-tile-notion");

  root.unmount();
});

test("a matching callback closes the sheet and focuses the new tile", async () => {
  const { subscribe, emit } = fakeSubscribe();
  const focused: string[] = [];
  const root = await render(fakePort(), { subscribe, focused });

  await act(async () => tile(root, "notion")?.props.onClick());
  await act(async () => buttonContaining(root, "Continue")?.props.onClick());

  await act(async () => {
    emit("attempt-1", "https://127.0.0.1:53211/auth/callback?code=a&state=b");
    await new Promise((resolve) => setTimeout(resolve, 0));
  });

  expect(root.root.findByProps({ "data-testid": "m1-connector-sheet" }).props["data-state"]).toBe(
    "closed"
  );
  expect(focused.at(-1)).toBe("m1-connector-disconnect-notion");

  root.unmount();
});

test("the page takes focus on mount", async () => {
  const focused: string[] = [];
  const root = await render(fakePort(), { focused });

  expect(focused).toEqual(["m1-connectors-page"]);

  root.unmount();
});

test("a connected tile names the app and its Disconnect control, not its account", async () => {
  const root = await render(fakePort({ statuses: [status("ready", "notion", "acct-studio")] }));

  const notion = tile(root, "notion:acct-studio")!;
  const face = textContent(notion);
  expect(face).toContain("Notion");
  expect(face).toContain("Connected");
  expect(face).toContain("Disconnect");
  expect(face).not.toContain("Manage");
  expect(face).not.toContain("acct-studio");
  expect(face).not.toContain("Account");
  expect(disconnectButton(root, "notion:acct-studio")?.props["aria-label"]).toBe(
    "Disconnect Notion"
  );

  root.unmount();
});

test("an empty account list shows no connected section", async () => {
  const root = await render(fakePort());

  expect(allText(root)).not.toContain("No apps connected.");
  expect(allText(root)).not.toContain("Checking connections");
  expect(allText(root)).not.toContain("Manage");
  expect(allText(root)).not.toContain("Disconnect");
  const headings = root.root
    .findAllByType("h2")
    .map((node) => textContent(node))
    .filter((text) => text !== "");
  expect(headings).not.toContain("Connected");

  root.unmount();
});

test("another attempt's callback refreshes without closing the sheet", async () => {
  const { subscribe, emit } = fakeSubscribe();
  const port = fakePort({ attemptFor: (provider) => `${provider}-attempt` });
  const root = await render(port, { subscribe });

  // Start Notion, then cancel and start Linear, so the sheet shows Linear.
  await act(async () => tile(root, "notion")?.props.onClick());
  await act(async () => buttonContaining(root, "Continue")?.props.onClick());
  await act(async () => button(root, "Cancel")?.props.onClick());

  await act(async () => tile(root, "linear")?.props.onClick());
  await act(async () => buttonContaining(root, "Continue")?.props.onClick());

  const listsBefore = port.calls.filter((call) => call === "list").length;
  const catalogsBefore = port.calls.filter((call) => call === "catalog").length;

  await act(async () => {
    emit("notion-attempt", "https://127.0.0.1:53211/auth/callback?code=a&state=b");
    await new Promise((resolve) => setTimeout(resolve, 0));
  });

  // Not the sheet's attempt, so it only reloads: catalog and list once each.
  expect(port.calls.filter((call) => call === "list").length).toBe(listsBefore + 1);
  expect(port.calls.filter((call) => call === "catalog").length).toBe(catalogsBefore + 1);
  expect(root.root.findByProps({ "data-testid": "m1-connector-sheet" }).props["data-state"]).toBe(
    "open"
  );
  expect(root.root.findByProps({ "data-testid": "m1-connector-waiting" })).toBeDefined();
  expect(port.calls).toContain("complete:notion-attempt");

  root.unmount();
});

test("another attempt's failed callback leaves the shown attempt alone", async () => {
  const failure = connectorFailureFor("provider");
  const { subscribe, emit } = fakeSubscribe();
  const port = fakePort({
    attemptFor: (provider) => `${provider}-attempt`,
    completeFailure: failure
  });
  const root = await render(port, { subscribe });

  await act(async () => tile(root, "notion")?.props.onClick());
  await act(async () => buttonContaining(root, "Continue")?.props.onClick());
  await act(async () => button(root, "Cancel")?.props.onClick());

  await act(async () => tile(root, "linear")?.props.onClick());
  await act(async () => buttonContaining(root, "Continue")?.props.onClick());

  await act(async () => {
    emit("notion-attempt", "https://127.0.0.1:53211/auth/callback?code=a&state=b");
    await new Promise((resolve) => setTimeout(resolve, 0));
  });

  expect(root.root.findByProps({ "data-testid": "m1-connector-sheet" }).props["data-state"]).toBe(
    "open"
  );
  expect(root.root.findAllByProps({ role: "alert" })).toHaveLength(0);
  expect(root.root.findByProps({ "data-testid": "m1-connector-waiting" })).toBeDefined();

  root.unmount();
});

test("a failed callback paints one sentence in the waiting sheet", async () => {
  const failure = connectorFailureFor("provider");
  const { subscribe, emit } = fakeSubscribe();
  const root = await render(fakePort({ completeFailure: failure }), { subscribe });

  await act(async () => tile(root, "notion")?.props.onClick());
  await act(async () => buttonContaining(root, "Continue")?.props.onClick());

  await act(async () => {
    emit("attempt-1", "https://127.0.0.1:53211/auth/callback?code=a&state=b");
    await new Promise((resolve) => setTimeout(resolve, 0));
  });

  expect(root.root.findByProps({ "data-testid": "m1-connector-sheet" }).props["data-state"]).toBe(
    "open"
  );
  const alerts = root.root.findAllByProps({ role: "alert" }).map((node) => textContent(node));
  expect(alerts).toContain(failure.error);

  root.unmount();
});

test("the header shows Request an app only when a handler is passed", async () => {
  const withoutHandler = await render(fakePort());
  expect(
    withoutHandler.root.findAllByProps({ "data-testid": "m1-connectors-request-app" })
  ).toHaveLength(0);
  withoutHandler.unmount();

  let calls = 0;
  const root = await render(fakePort(), {
    onRequestApp: () => {
      calls += 1;
    }
  });
  const buttonNode = root.root.findByProps({ "data-testid": "m1-connectors-request-app" });
  expect(textContent(buttonNode).trim()).toBe("Request an app");
  await act(async () => buttonNode.props.onClick());
  expect(calls).toBe(1);
  root.unmount();
});
