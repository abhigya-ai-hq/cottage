import { expect, test } from "bun:test";
import { Loader2 } from "lucide-react";
import { act, create, type ReactTestInstance, type ReactTestRenderer } from "react-test-renderer";
import { ConnectSheet, type ConnectSheetProps } from "./ConnectSheet";
import {
  API_KEY_REFUSAL,
  connectorFailureFor,
  type ConnectorAppCredentials,
  type ConnectorCatalogEntry,
  type ConnectorFailure,
  type ConnectorStatus,
  type ConnectorsPort
} from "./useConnectors";

function entry(id: string, overrides: Partial<ConnectorCatalogEntry> = {}): ConnectorCatalogEntry {
  return {
    id,
    name: id === "github" ? "GitHub" : id[0]!.toUpperCase() + id.slice(1),
    summary: `Notes about ${id}.`,
    category: "productivity",
    kind: id === "github" ? "native" : "remoteMcp",
    auth: id === "github" ? "apiKey" : "mcpDcr",
    available: true,
    setup: null,
    ...overrides
  };
}

function readyStatus(): ConnectorStatus {
  return { kind: "ready", provider: "notion", accountId: "acct-studio", actions: 3 };
}

interface FakePort extends ConnectorsPort {
  readonly calls: string[];
  readonly begins: Array<[string, ConnectorAppCredentials | undefined]>;
}

function fakePort(options: {
  readonly refusal?: ConnectorFailure;
  readonly opened?: boolean;
  readonly reopenFailure?: ConnectorFailure;
  readonly beginFailure?: ConnectorFailure;
}): FakePort {
  const calls: string[] = [];
  const begins: Array<[string, ConnectorAppCredentials | undefined]> = [];
  return {
    calls,
    begins,
    catalog: async () => ({ ok: true, value: [] }),
    list: async () => ({ ok: true, value: [] }),
    begin: async (provider, app) => {
      calls.push(`begin:${provider}`);
      begins.push([provider, app]);
      if (options.beginFailure !== undefined) return options.beginFailure;
      return {
        ok: true,
        value: {
          attemptId: "attempt-1",
          authorizeUrl: "https://provider.example/authorize",
          opened: options.opened ?? true
        }
      };
    },
    reopen: async (attemptId) => {
      calls.push(`reopen:${attemptId}`);
      return options.reopenFailure === undefined
        ? { ok: true, value: undefined }
        : options.reopenFailure;
    },
    complete: async (attemptId) => {
      calls.push(`complete:${attemptId}`);
      return { ok: true, value: readyStatus() };
    },
    cancel: async (attemptId) => {
      calls.push(`cancel:${attemptId}`);
      return { ok: true, value: undefined };
    },
    disconnect: async () => ({ ok: true, value: undefined }),
    apiKey: async (provider, token) => {
      calls.push(`apiKey:${provider}:${token}`);
      return options.refusal === undefined ? { ok: true, value: readyStatus() } : options.refusal;
    }
  };
}

function textContent(node: ReactTestInstance): string {
  return node.children
    .map((child) => (typeof child === "string" ? child : textContent(child)))
    .join("");
}

function button(root: ReactTestRenderer, label: string): ReactTestInstance | undefined {
  return root.root.findAllByType("button").find((node) => textContent(node).trim() === label);
}

function spinners(root: ReactTestRenderer): ReactTestInstance[] {
  return root.root.findAllByType(Loader2);
}

async function render(
  overrides: Partial<ConnectSheetProps> & {
    readonly port: ConnectorsPort;
    readonly focused?: string[];
  }
): Promise<ReactTestRenderer> {
  let root!: ReactTestRenderer;
  const { port, focused, ...rest } = overrides;
  const createOptions =
    focused === undefined
      ? undefined
      : {
          createNodeMock: (element: {
            readonly type?: unknown;
            readonly props?: Record<string, unknown>;
          }) => {
            if (element.type !== "button") return null;
            const label = element.props?.["aria-label"];
            return {
              focus: () => {
                if (typeof label === "string") focused.push(label);
              }
            };
          }
        };
  await act(async () => {
    root = create(
      <ConnectSheet
        open
        entry={entry("notion")}
        onOpenChange={() => {}}
        begin={port.begin}
        reopen={port.reopen}
        cancel={port.cancel}
        apiKey={port.apiKey}
        onConnected={() => {}}
        {...rest}
      />,
      createOptions
    );
  });
  return root;
}

async function startWaiting(root: ReactTestRenderer): Promise<void> {
  const continueButton = button(root, "Continue");
  expect(continueButton).toBeDefined();
  await act(async () => continueButton?.props.onClick());
}

const SLACK_SETUP = {
  callbackUrl: "http://127.0.0.1:53682/auth/callback",
  scopes: ["search:read.public", "channels:read", "chat:write"]
};

const ZOOM_SETUP = {
  callbackUrl: "http://127.0.0.1:53682/auth/callback",
  scopes: ["meeting:read", "cloud_recording:read"]
};

function setupEntry(
  id: "slack" | "zoom",
  overrides: Partial<ConnectorCatalogEntry> = {}
): ConnectorCatalogEntry {
  const isSlack = id === "slack";
  return entry(id, {
    name: isSlack ? "Slack" : "Zoom",
    category: "communication",
    kind: "remoteMcp",
    auth: "oauth2",
    setup: isSlack ? SLACK_SETUP : ZOOM_SETUP,
    ...overrides
  });
}

async function fillSetup(
  root: ReactTestRenderer,
  clientId = "test-client-id",
  clientSecret = "test-client-secret"
): Promise<void> {
  const idField = root.root.findByProps({ "data-testid": "m1-connector-client-id" });
  const secretField = root.root.findByProps({ "data-testid": "m1-connector-client-secret" });
  await act(async () => idField.props.onChange({ target: { value: clientId } }));
  await act(async () => secretField.props.onChange({ target: { value: clientSecret } }));
}

async function continueFromSetup(
  root: ReactTestRenderer,
  clientId = "test-client-id",
  clientSecret = "test-client-secret"
): Promise<void> {
  await fillSetup(root, clientId, clientSecret);
  // Setup Continue moves to consent; consent Continue starts the attempt.
  await act(async () => button(root, "Continue")?.props.onClick());
  await act(async () => button(root, "Continue")?.props.onClick());
}

test("the connector sheet stays flat in both themes", async () => {
  const root = await render({ port: fakePort({}) });
  const sheet = root.root.findByProps({ "data-testid": "m1-connector-sheet" });
  const tokens = new Set((sheet.props.className as string).split(/\s+/));
  expect(tokens.has("shadow-m1-dialog")).toBe(false);
  expect(tokens.has("dark:shadow-none")).toBe(false);
  root.unmount();
});

test("consent names the provider, what it is for, and where sign-in happens", async () => {
  const root = await render({ port: fakePort({}) });

  const consent = textContent(
    root.root.findByProps({ "data-testid": "m1-connector-consent-name" })
  );
  expect(consent).toBe("Notion");

  const text = textContent(root.root);
  expect(text).toContain("The agent can use Notion for notes about notion.");
  expect(text).toContain("Sign-in happens in your browser on Notion's site.");
  expect(text).toContain("Your sign-in is saved here and never sent to Cottage");
  // The trust line appears once in this state.
  expect(text.split("Cottage signs in from this device.").length - 1).toBe(1);
  // Nothing says what the Continue button already says.
  expect(text).not.toContain("does not ask for your password");
  expect(text).not.toContain("receives the requests the agent sends");

  root.unmount();
});

test("the waiting state names the browser host and can open the page again", async () => {
  const port = fakePort({});
  const root = await render({ port });
  await startWaiting(root);

  const waiting = textContent(root.root.findByProps({ "data-testid": "m1-connector-waiting" }));
  expect(waiting).toContain("The sign-in page should be open in your browser.");
  expect(waiting).toContain("provider.example");
  expect(waiting).not.toContain("The browser did not open.");
  expect(textContent(root.root.findByProps({ "data-testid": "m1-connector-authorize-url" }))).toBe(
    "https://provider.example/authorize"
  );
  expect(spinners(root)).toHaveLength(1);

  await act(async () => button(root, "Open again")?.props.onClick());
  expect(port.calls).toContain("reopen:attempt-1");

  await act(async () => button(root, "Cancel")?.props.onClick());
  expect(port.calls).toContain("cancel:attempt-1");

  root.unmount();
});

test("a browser that did not open is said plainly and can be opened again", async () => {
  const root = await render({ port: fakePort({ opened: false }) });
  await startWaiting(root);

  const waiting = () =>
    textContent(root.root.findByProps({ "data-testid": "m1-connector-waiting" }));
  expect(waiting()).toContain("The browser did not open.");
  expect(waiting()).toContain("provider.example");
  expect(waiting()).not.toContain("should be open in your browser");

  await act(async () => button(root, "Open again")?.props.onClick());
  expect(waiting()).toContain("The sign-in page should be open in your browser.");

  root.unmount();
});

test("a failed reopen keeps the body and shows one alert", async () => {
  const failure = connectorFailureFor("pending");
  const root = await render({ port: fakePort({ reopenFailure: failure }) });
  await startWaiting(root);

  await act(async () => button(root, "Open again")?.props.onClick());

  const alerts = root.root.findAllByProps({ role: "alert" }).map((node) => textContent(node));
  expect(alerts).toContain(failure.error);
  expect(textContent(root.root.findByProps({ "data-testid": "m1-connector-waiting" }))).toContain(
    "The sign-in page should be open in your browser."
  );

  root.unmount();
});

test("an expired attempt returns to consent instead of retrying", async () => {
  const expired = connectorFailureFor("expired");
  const root = await render({ port: fakePort({ reopenFailure: expired }) });
  await startWaiting(root);

  await act(async () => button(root, "Open again")?.props.onClick());

  expect(root.root.findAllByProps({ "data-testid": "m1-connector-waiting" })).toHaveLength(0);
  expect(button(root, "Continue")).toBeDefined();
  const alerts = root.root.findAllByProps({ role: "alert" }).map((node) => textContent(node));
  expect(alerts).toContain(expired.error);

  root.unmount();
});

test("a consumed attempt returns to consent without claiming expiry", async () => {
  const used = connectorFailureFor("used");
  const root = await render({ port: fakePort({ reopenFailure: used }) });
  await startWaiting(root);

  await act(async () => button(root, "Open again")?.props.onClick());

  expect(root.root.findAllByProps({ "data-testid": "m1-connector-waiting" })).toHaveLength(0);
  expect(button(root, "Continue")).toBeDefined();
  const alerts = root.root.findAllByProps({ role: "alert" }).map((node) => textContent(node));
  expect(alerts).toContain(used.error);
  expect(alerts.join(" ")).not.toContain("expired");

  root.unmount();
});

test("a browser-open failure collapses into the body and adds no alert", async () => {
  const root = await render({ port: fakePort({ reopenFailure: connectorFailureFor("browser") }) });
  await startWaiting(root);

  await act(async () => button(root, "Open again")?.props.onClick());

  expect(root.root.findAllByProps({ role: "alert" })).toHaveLength(0);
  expect(textContent(root.root.findByProps({ "data-testid": "m1-connector-waiting" }))).toContain(
    "The browser did not open."
  );

  root.unmount();
});

test("a refused token shows the fixed sentence and adds nothing", async () => {
  const port = fakePort({ refusal: connectorFailureFor("token") });
  const root = await render({ port, entry: entry("github") });

  const field = root.root.findByProps({ "data-testid": "m1-connector-token" });
  await act(async () => field.props.onChange({ target: { value: "not-a-real-token" } }));

  await act(async () => button(root, "Connect")?.props.onClick());

  expect(textContent(root.root.findByProps({ "data-testid": "m1-connector-token-error" }))).toBe(
    API_KEY_REFUSAL
  );
  expect(port.calls).toContain("apiKey:github:not-a-real-token");

  root.unmount();
});

test("Slack setup shows the guide, exact callback, scopes from the catalog, and password secret field", async () => {
  const port = fakePort({});
  const root = await render({ port, entry: setupEntry("slack") });

  expect(root.root.findByProps({ "data-testid": "m1-connector-setup" })).toBeDefined();
  expect(root.root.findAllByProps({ "data-testid": "m1-connector-consent-name" })).toHaveLength(0);

  const text = textContent(root.root);
  expect(text).toContain("https://api.slack.com/apps");
  expect(text).toContain("internal app");
  expect(text).toContain("OAuth & Permissions");
  expect(text).toContain("User Token Scopes");
  expect(text).toContain("Basic Information");
  expect(text).toContain("A workspace admin may need to approve or install the app.");

  const link = root.root
    .findAllByType("a")
    .find((node) => node.props.href === "https://api.slack.com/apps");
  expect(link?.props.target).toBe("_blank");
  expect(link?.props.rel).toContain("noopener");
  expect(textContent(link!)).toContain("https://api.slack.com/apps");

  expect(textContent(root.root.findByProps({ "data-testid": "m1-connector-callback-url" }))).toBe(
    SLACK_SETUP.callbackUrl
  );
  expect(
    root.root
      .findByProps({ "data-testid": "m1-connector-scopes" })
      .findAllByType("li")
      .map((node) => textContent(node))
  ).toEqual(SLACK_SETUP.scopes);

  const secret = root.root.findByProps({ "data-testid": "m1-connector-client-secret" });
  expect(secret.props.type).toBe("password");
  expect(secret.props.autoComplete).toBe("off");
  // The trust line appears once in this state.
  expect(text.split("Cottage signs in from this device.").length - 1).toBe(1);

  root.unmount();
});

test("Zoom setup shows the guide, exact callback, scopes from the catalog, and password secret field", async () => {
  const port = fakePort({});
  const root = await render({ port, entry: setupEntry("zoom") });

  const text = textContent(root.root);
  expect(text).toContain("https://marketplace.zoom.us/develop/create");
  expect(text).toContain("General App");
  expect(text).toContain("Basic Information");
  expect(text).toContain("Scopes");
  expect(text).toContain("Some Zoom features need a paid plan or license.");

  const link = root.root
    .findAllByType("a")
    .find((node) => node.props.href === "https://marketplace.zoom.us/develop/create");
  expect(link?.props.target).toBe("_blank");
  expect(link?.props.rel).toContain("noopener");

  expect(textContent(root.root.findByProps({ "data-testid": "m1-connector-callback-url" }))).toBe(
    ZOOM_SETUP.callbackUrl
  );
  expect(
    root.root
      .findByProps({ "data-testid": "m1-connector-scopes" })
      .findAllByType("li")
      .map((node) => textContent(node))
  ).toEqual(ZOOM_SETUP.scopes);

  const secret = root.root.findByProps({ "data-testid": "m1-connector-client-secret" });
  expect(secret.props.type).toBe("password");
  expect(text.split("Cottage signs in from this device.").length - 1).toBe(1);

  root.unmount();
});

test("setup refuses empty or whitespace-only app credentials and stays on setup", async () => {
  const port = fakePort({});
  const root = await render({ port, entry: setupEntry("slack") });

  await act(async () => button(root, "Continue")?.props.onClick());
  expect(root.root.findByProps({ "data-testid": "m1-connector-setup" })).toBeDefined();
  expect(textContent(root.root.findByProps({ "data-testid": "m1-connector-setup-error" }))).toBe(
    "Add this app's client ID and secret to connect."
  );

  await fillSetup(root, "client-id", "   ");
  await act(async () => button(root, "Continue")?.props.onClick());
  expect(root.root.findByProps({ "data-testid": "m1-connector-setup" })).toBeDefined();
  expect(textContent(root.root.findByProps({ "data-testid": "m1-connector-setup-error" }))).toBe(
    "Add this app's client ID and secret to connect."
  );
  expect(port.begins).toEqual([]);

  root.unmount();
});

test("setup continue moves to consent and consent begin receives the app credentials", async () => {
  const port = fakePort({});
  const root = await render({ port, entry: setupEntry("slack") });

  await fillSetup(root);
  await act(async () => button(root, "Continue")?.props.onClick());

  expect(root.root.findAllByProps({ "data-testid": "m1-connector-setup" })).toHaveLength(0);
  const consentText = textContent(root.root);
  expect(consentText).toContain("The agent can use Slack for notes about slack.");
  expect(consentText).toContain("Sign-in happens in your browser on Slack's site.");
  expect(consentText).toContain(
    "Slack connects as a workspace app, and a workspace admin may need to approve it."
  );
  expect(consentText.split("Cottage signs in from this device.").length - 1).toBe(1);
  expect(port.begins).toEqual([]);

  await act(async () => button(root, "Continue")?.props.onClick());

  expect(port.begins).toEqual([
    ["slack", { clientId: "test-client-id", clientSecret: "test-client-secret" }]
  ]);
  expect(root.root.findByProps({ "data-testid": "m1-connector-waiting" })).toBeDefined();

  root.unmount();
});

test("the secret leaves component state after a successful begin", async () => {
  const port = fakePort({ reopenFailure: connectorFailureFor("expired") });
  const root = await render({ port, entry: setupEntry("zoom") });

  await continueFromSetup(root);
  expect(root.root.findByProps({ "data-testid": "m1-connector-waiting" })).toBeDefined();

  // Expiry returns to consent; Back then shows the setup fields with no secret.
  await act(async () => button(root, "Open again")?.props.onClick());
  await act(async () => button(root, "Back")?.props.onClick());

  expect(root.root.findByProps({ "data-testid": "m1-connector-setup" })).toBeDefined();
  expect(root.root.findByProps({ "data-testid": "m1-connector-client-secret" }).props.value).toBe(
    ""
  );
  expect(root.root.findByProps({ "data-testid": "m1-connector-client-id" }).props.value).toBe("");

  root.unmount();
});

test("setup has one Cancel control that leaves without beginning and clears the secret", async () => {
  const opened: boolean[] = [];
  const port = fakePort({});
  const root = await render({
    port,
    entry: setupEntry("slack"),
    onOpenChange: (open) => opened.push(open)
  });

  // The first step has no Back control; Back belongs to consent.
  expect(button(root, "Back")).toBeUndefined();
  await fillSetup(root);
  await act(async () => button(root, "Cancel")?.props.onClick());

  expect(opened).toEqual([false]);
  expect(port.begins).toEqual([]);
  expect(root.root.findByProps({ "data-testid": "m1-connector-client-secret" }).props.value).toBe(
    ""
  );

  root.unmount();
});

test("setup and consent step transitions park focus on the sheet close control", async () => {
  const focused: string[] = [];
  const port = fakePort({});
  const root = await render({ port, entry: setupEntry("slack"), focused });

  await fillSetup(root);
  focused.length = 0;
  await act(async () => button(root, "Continue")?.props.onClick());
  expect(root.root.findByProps({ "data-testid": "m1-connector-consent-name" })).toBeDefined();
  expect(focused).toContain("Close");

  focused.length = 0;
  await act(async () => button(root, "Back")?.props.onClick());
  expect(root.root.findByProps({ "data-testid": "m1-connector-setup" })).toBeDefined();
  expect(focused).toContain("Close");

  focused.length = 0;
  await act(async () => button(root, "Continue")?.props.onClick());
  expect(root.root.findByProps({ "data-testid": "m1-connector-consent-name" })).toBeDefined();
  expect(focused).toContain("Close");

  focused.length = 0;
  await act(async () => button(root, "Continue")?.props.onClick());
  expect(root.root.findByProps({ "data-testid": "m1-connector-waiting" })).toBeDefined();
  expect(focused).toContain("Close");

  root.unmount();
});

test("consent Back returns to setup with the credentials kept, and consent Cancel closes", async () => {
  const opened: boolean[] = [];
  const port = fakePort({});
  const root = await render({
    port,
    entry: setupEntry("slack"),
    onOpenChange: (open) => opened.push(open)
  });

  await fillSetup(root);
  await act(async () => button(root, "Continue")?.props.onClick());
  await act(async () => button(root, "Back")?.props.onClick());

  expect(root.root.findByProps({ "data-testid": "m1-connector-setup" })).toBeDefined();
  expect(root.root.findByProps({ "data-testid": "m1-connector-client-secret" }).props.value).toBe(
    "test-client-secret"
  );

  await act(async () => button(root, "Continue")?.props.onClick());
  await act(async () => button(root, "Cancel")?.props.onClick());
  expect(opened).toEqual([false]);
  expect(port.begins).toEqual([]);

  root.unmount();
});

test("an appCredentials refusal returns to setup with the error and keeps the fields", async () => {
  const failure = connectorFailureFor("appCredentials");
  const port = fakePort({ beginFailure: failure });
  const root = await render({ port, entry: setupEntry("zoom") });

  await continueFromSetup(root);

  expect(root.root.findByProps({ "data-testid": "m1-connector-setup" })).toBeDefined();
  expect(textContent(root.root.findByProps({ "data-testid": "m1-connector-setup-error" }))).toBe(
    failure.error
  );
  expect(root.root.findByProps({ "data-testid": "m1-connector-client-id" }).props.value).toBe(
    "test-client-id"
  );
  expect(root.root.findByProps({ "data-testid": "m1-connector-client-secret" }).props.value).toBe(
    "test-client-secret"
  );
  expect(port.begins).toHaveLength(1);

  root.unmount();
});

test("other begin failures stay on consent with the error", async () => {
  const failure = connectorFailureFor("port");
  const port = fakePort({ beginFailure: failure });
  const root = await render({ port, entry: setupEntry("slack") });

  await continueFromSetup(root);

  expect(root.root.findAllByProps({ "data-testid": "m1-connector-setup" })).toHaveLength(0);
  expect(root.root.findByProps({ "data-testid": "m1-connector-consent-name" })).toBeDefined();
  const alerts = root.root.findAllByProps({ role: "alert" }).map((node) => textContent(node));
  expect(alerts).toContain(failure.error);
  expect(alerts).toContain(
    "The local sign-in port is in use. Close the other sign-in and try again."
  );

  root.unmount();
});

test("the setup callback Copy control copies the exact callback URL", async () => {
  const copied: string[] = [];
  const original = Object.getOwnPropertyDescriptor(navigator, "clipboard");
  Object.defineProperty(navigator, "clipboard", {
    value: {
      writeText: async (value: string) => {
        copied.push(value);
      }
    },
    configurable: true
  });
  try {
    const root = await render({ port: fakePort({}), entry: setupEntry("slack") });
    const copyButton = root.root.findByProps({ "data-testid": "m1-connector-copy-callback" });
    await act(async () => {
      copyButton.props.onClick();
      await Promise.resolve();
    });
    expect(copied).toEqual([SLACK_SETUP.callbackUrl]);
    expect(
      textContent(root.root.findByProps({ "data-testid": "m1-connector-copy-callback" }))
    ).toBe("Copied");

    // Advancing to the waiting step starts with a fresh copy state.
    await fillSetup(root);
    await act(async () => button(root, "Continue")?.props.onClick());
    await act(async () => button(root, "Continue")?.props.onClick());
    expect(root.root.findByProps({ "data-testid": "m1-connector-waiting" })).toBeDefined();
    expect(button(root, "Copy link")).toBeDefined();
    expect(button(root, "Copied")).toBeUndefined();
    root.unmount();
  } finally {
    if (original === undefined) {
      delete (navigator as unknown as { clipboard?: unknown }).clipboard;
    } else {
      Object.defineProperty(navigator, "clipboard", original);
    }
  }
});

test("the app secret is not logged, stored, or put in the address", async () => {
  const secret = "very-private-test-secret";
  const logged: unknown[][] = [];
  const original = {
    log: console.log,
    info: console.info,
    warn: console.warn,
    error: console.error,
    debug: console.debug
  };
  for (const key of Object.keys(original) as Array<keyof typeof original>) {
    console[key] = (...args: unknown[]) => {
      logged.push(args);
    };
  }
  try {
    const port = fakePort({});
    const root = await render({ port, entry: setupEntry("slack") });
    await fillSetup(root, "test-client-id", secret);
    await act(async () => button(root, "Continue")?.props.onClick());
    await act(async () => button(root, "Continue")?.props.onClick());

    expect(port.begins).toEqual([["slack", { clientId: "test-client-id", clientSecret: secret }]]);
    expect(JSON.stringify(logged)).not.toContain(secret);
    if (typeof window !== "undefined") {
      expect(window.location.href).not.toContain(secret);
    }
    if (typeof localStorage !== "undefined") {
      const stored = Object.keys(localStorage).map(
        (key) => `${key}:${localStorage.getItem(key) ?? ""}`
      );
      expect(stored.join("\n")).not.toContain(secret);
    }
    if (typeof sessionStorage !== "undefined") {
      const stored = Object.keys(sessionStorage).map(
        (key) => `${key}:${sessionStorage.getItem(key) ?? ""}`
      );
      expect(stored.join("\n")).not.toContain(secret);
    }
    root.unmount();
  } finally {
    Object.assign(console, original);
  }
});

test("consent writes one factual requirement note for each provider that has one", async () => {
  const notes: ReadonlyArray<readonly [string, string]> = [
    [
      "microsoft_teams",
      "Microsoft Teams needs a work or school account, and some permissions also need an administrator's consent."
    ],
    [
      "google_meet",
      "Recording and transcript features need a Google Workspace edition or add-on that includes them."
    ],
    [
      "loom",
      "Loom signs in with Atlassian and needs a Loom workspace linked to an Atlassian site."
    ],
    [
      "google_cloud",
      "Enable the Cloud APIs and MCP servers you use in your Google Cloud project before connecting."
    ],
    ["zoom", "Some Zoom actions need a paid plan or license."],
    ["slack", "Slack connects as a workspace app, and a workspace admin may need to approve it."]
  ];

  for (const [id, expected] of notes) {
    const isSetup = id === "slack" || id === "zoom";
    const entryValue = isSetup
      ? setupEntry(id as "slack" | "zoom")
      : entry(id, {
          name:
            id === "microsoft_teams"
              ? "Microsoft Teams"
              : id === "google_meet"
                ? "Google Meet"
                : id === "google_cloud"
                  ? "Google Cloud"
                  : "Loom",
          category: "communication"
        });
    const root = await render({ port: fakePort({}), entry: entryValue });
    if (isSetup) {
      await fillSetup(root);
      await act(async () => button(root, "Continue")?.props.onClick());
    }
    const note = root.root.findByProps({ "data-testid": "m1-connector-requirement" });
    expect(textContent(note)).toBe(expected);
    root.unmount();
  }

  const plain = await render({ port: fakePort({}), entry: entry("notion") });
  expect(plain.root.findAllByProps({ "data-testid": "m1-connector-requirement" })).toHaveLength(0);
  plain.unmount();
});
