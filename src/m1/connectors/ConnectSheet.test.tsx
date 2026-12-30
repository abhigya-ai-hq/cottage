import { expect, test } from "bun:test";
import { Loader2 } from "lucide-react";
import { act, create, type ReactTestInstance, type ReactTestRenderer } from "react-test-renderer";
import { ConnectSheet, type ConnectSheetProps } from "./ConnectSheet";
import {
  API_KEY_REFUSAL,
  connectorFailureFor,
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
    ...overrides
  };
}

function readyStatus(): ConnectorStatus {
  return { kind: "ready", provider: "notion", accountId: "acct-studio", actions: 3 };
}

interface FakePort extends ConnectorsPort {
  readonly calls: string[];
}

function fakePort(options: {
  readonly refusal?: ConnectorFailure;
  readonly opened?: boolean;
  readonly reopenFailure?: ConnectorFailure;
}): FakePort {
  const calls: string[] = [];
  return {
    calls,
    catalog: async () => ({ ok: true, value: [] }),
    list: async () => ({ ok: true, value: [] }),
    begin: async (provider) => {
      calls.push(`begin:${provider}`);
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
  overrides: Partial<ConnectSheetProps> & { readonly port: ConnectorsPort }
): Promise<ReactTestRenderer> {
  let root!: ReactTestRenderer;
  const { port, ...rest } = overrides;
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
      />
    );
  });
  return root;
}

async function startWaiting(root: ReactTestRenderer): Promise<void> {
  const continueButton = button(root, "Continue");
  expect(continueButton).toBeDefined();
  await act(async () => continueButton?.props.onClick());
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
