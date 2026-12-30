import { expect, test } from "bun:test";
import {
  API_KEY_REFUSAL,
  connectorFailureFor,
  connectorFailureKind,
  createConnectorsPort,
  parseStatus,
  statusAccount,
  statusState,
  type ConnectorStatus
} from "./useConnectors";

const READY: ConnectorStatus = {
  kind: "ready",
  provider: "notion",
  accountId: "acct-studio",
  actions: 4
};
const EXPIRED: ConnectorStatus = {
  kind: "expired",
  provider: "todoist",
  accountId: "acct-personal"
};
const UNSUPPORTED: ConnectorStatus = {
  kind: "unsupported",
  provider: "pagerduty",
  reason: "unknown provider"
};

test("each status shape writes one state word", () => {
  expect(statusState(READY)).toBe("Connected");
  expect(statusState(EXPIRED)).toBe("Reconnect needed");
  expect(statusState(UNSUPPORTED)).toBe("Not available yet");

  expect(statusAccount(READY)).toBe("acct-studio");
  expect(statusAccount(EXPIRED)).toBe("acct-personal");
  expect(statusAccount(UNSUPPORTED)).toBeNull();
});

test("the native tagged status parses without a raw payload", () => {
  expect(
    parseStatus({ ready: { provider: "notion", accountId: "acct-studio", actions: 2 } })
  ).toEqual({ kind: "ready", provider: "notion", accountId: "acct-studio", actions: 2 });
  expect(parseStatus({ expired: { provider: "notion", accountId: "acct-studio" } })).toEqual({
    kind: "expired",
    provider: "notion",
    accountId: "acct-studio"
  });
  expect(
    parseStatus({ unsupported: { provider: "pagerduty", reason: "unknown provider" } })
  ).toEqual({
    kind: "unsupported",
    provider: "pagerduty",
    reason: "unknown provider"
  });
  expect(parseStatus({ ready: { provider: "notion", accountId: "acct-studio" } })).toEqual({
    kind: "ready",
    provider: "notion",
    accountId: "acct-studio",
    actions: null
  });
  expect(
    parseStatus({ ready: { provider: "notion", accountId: "acct-studio", actions: null } })
  ).toEqual({
    kind: "ready",
    provider: "notion",
    accountId: "acct-studio",
    actions: null
  });
  expect(parseStatus({ ready: { provider: "notion" } })).toBeNull();
  expect(
    parseStatus({ ready: { provider: "notion", accountId: "acct-studio", actions: -1 } })
  ).toBeNull();
  expect(parseStatus("ready")).toBeNull();
});

function sentence(error: unknown): string {
  return connectorFailureFor(connectorFailureKind(error)).error;
}

test("a rejection becomes a short sentence, never the raw error", () => {
  expect(sentence("transport: socket closed")).toBe("No connection. The call was not sent.");
  expect(sentence(new Error("provider returned 503"))).toBe(
    "The provider is not responding. Try again."
  );
  expect(sentence("authExpired")).toBe("The sign-in expired. Reconnect.");
  expect(sentence("authRequired")).toBe("The sign-in did not finish. Try again.");
  expect(sentence("notAllowed: policy")).toBe("Cottage blocked that request. Try again.");
  expect(sentence("denied: any sentence")).toBe(
    "The sign-in was cancelled in the browser. Start again."
  );
  expect(sentence("something private")).toBe("Something went wrong. Try again.");
});

test("a refused token keeps the one fixed sentence and adds no account", async () => {
  const calls: string[] = [];
  const port = createConnectorsPort({
    invoke: async (command) => {
      calls.push(command);
      throw new Error("unauthorized");
    }
  });

  const result = await port.apiKey("github", "not-a-real-token");

  expect(calls).toEqual(["connectors_api_key"]);
  expect(result).toEqual({ ok: false, kind: "token", error: API_KEY_REFUSAL });
});

test("begin keeps the opened flag the native shell reported", async () => {
  const calls: string[] = [];
  const port = createConnectorsPort({
    invoke: async (command) => {
      calls.push(command);
      return {
        attemptId: "attempt-1",
        authorizeUrl: "https://provider.example/authorize",
        opened: false
      };
    }
  });

  const result = await port.begin("notion");

  expect(calls).toEqual(["connectors_begin"]);
  expect(result).toEqual({
    ok: true,
    value: {
      attemptId: "attempt-1",
      authorizeUrl: "https://provider.example/authorize",
      opened: false
    }
  });
});

test("begin without the opened flag is refused rather than guessed", async () => {
  const port = createConnectorsPort({
    invoke: async () => ({
      attemptId: "attempt-1",
      authorizeUrl: "https://provider.example/authorize"
    })
  });

  expect(await port.begin("notion")).toEqual({
    ok: false,
    kind: "unknown",
    error: "Something went wrong. Try again."
  });
});

test("reopen asks the shell to open the stored attempt again", async () => {
  const calls: Array<[string, Record<string, unknown>]> = [];
  const port = createConnectorsPort({
    invoke: async (command, args) => {
      calls.push([command, args]);
    }
  });

  expect(await port.reopen("attempt-1")).toEqual({ ok: true, value: undefined });
  expect(calls).toEqual([["connectors_open", { attemptId: "attempt-1" }]]);
});

test("a failed reopen becomes the browser sentence", async () => {
  const port = createConnectorsPort({
    invoke: async () => {
      throw new Error("browser: The browser did not open.");
    }
  });

  expect(await port.reopen("attempt-1")).toEqual({
    ok: false,
    kind: "browser",
    error: "The browser did not open. Try again."
  });
});

test("a native refusal is read from its token, not its English prose", () => {
  expect(connectorFailureKind("used: any sentence")).toBe("used");
  expect(connectorFailureKind("failed: any sentence")).toBe("failed");
  expect(connectorFailureKind("expired: any sentence")).toBe("expired");
  expect(connectorFailureKind("pending: any sentence")).toBe("pending");
  expect(connectorFailureKind("browser: any sentence")).toBe("browser");
  expect(connectorFailureKind("list: any sentence")).toBe("unreadable");
  expect(connectorFailureKind("remove: any sentence")).toBe("remove");
  expect(connectorFailureKind("configured: any sentence")).toBe("configured");
  expect(connectorFailureKind("apiKeyOnly: any sentence")).toBe("apiKeyOnly");
  expect(connectorFailureKind("verify: any sentence")).toBe("verify");
  expect(connectorFailureKind("denied: any sentence")).toBe("denied");
  expect(connectorFailureKind("exchange: any sentence")).toBe("exchange");
  expect(connectorFailureKind("store: any sentence")).toBe("store");
  // Only the allowlisted tokens count; a provider sentence with a colon does not.
  expect(connectorFailureKind("usedx: any sentence")).toBe("unknown");
  expect(connectorFailureKind("something private")).toBe("unknown");

  expect(connectorFailureFor("used").error).toBe("That sign-in already finished. Start again.");
  expect(connectorFailureFor("failed").error).toBe(
    "That sign-in could not be completed. Start again."
  );
  expect(connectorFailureFor("pending").error).toBe("That sign-in is still finishing.");
  expect(connectorFailureFor("expired").error).toBe("The sign-in expired. Reconnect.");
  expect(connectorFailureFor("browser").error).toBe("The browser did not open. Try again.");
  expect(connectorFailureFor("unreadable").error).toBe("Could not read the app list. Try again.");
  expect(connectorFailureFor("remove").error).toBe("That connection could not be removed.");
});
