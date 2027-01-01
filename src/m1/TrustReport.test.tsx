import { expect, test } from "bun:test";
import { create, type ReactTestInstance } from "react-test-renderer";
import { TrustReport } from "./TrustReport";
import {
  initialTrustState,
  trustDialogDescription,
  trustDialogTitle,
  trustProtectionFacts,
  type TrustState
} from "./trustStatus";
import type { M1Connection } from "./inference";

const HOST = "router.example.test";

const CONNECTION = {
  client: {},
  host: HOST,
  baseURL: "http://localhost:8080/",
  proxyUrl: "http://localhost:8080/",
  report: {}
} as unknown as M1Connection;

const VERIFIED: TrustState = {
  ...initialTrustState,
  status: "verified",
  digestTrust: "match"
};

const CONNECTED: TrustState = {
  ...VERIFIED,
  connection: CONNECTION,
  summary: {
    verified: true,
    host: HOST,
    verifiedAt: "2026-12-01T10:00:00.000Z",
    verifier: "tinfoil 2.0.0-rc.6",
    steps: [],
    codeDigest: "a".repeat(64),
    freshness: { state: "fresh", label: "Fresh" },
    cryptoMaterial: []
  }
};

function render(trust: TrustState = VERIFIED): ReactTestInstance {
  return create(<TrustReport trust={trust} onRetry={() => {}} onAcceptDigest={() => {}} />).root;
}

function textOf(node: ReactTestInstance): string {
  return node.children.map((child) => (typeof child === "string" ? child : textOf(child))).join("");
}

test("the report is a section, not a dialog", () => {
  const report = render().findByProps({ "data-testid": "m1-trust-report" });

  expect(report.props["role"]).toBeUndefined();
  expect(report.props["aria-modal"]).toBeUndefined();
});

test("the verified card states the verdict once and backs it with three facts", () => {
  const report = render(CONNECTED).findByProps({ "data-testid": "m1-trust-report" });
  const card = report.findByProps({ "data-testid": "m1-trust-card" });

  expect(textOf(card.findByType("h3"))).toBe(trustDialogTitle("verified", "match"));
  expect(textOf(card.findByProps({ "data-testid": "m1-trust-caveat" }))).toBe(
    trustDialogDescription("verified", HOST, "match")
  );
  expect(textOf(card.findByProps({ "data-testid": "m1-trust-facts" }))).toBe(
    trustProtectionFacts.join("")
  );
  expect(card.findAllByProps({ "data-testid": "m1-trust-facts" })).toHaveLength(1);

  const mechanism = textOf(card.findByProps({ "data-testid": "m1-trust-mechanism" })).replace(
    /\s+/g,
    " "
  );
  expect(mechanism).toContain("Shell commands stay sandboxed to the project folder.");
  expect(mechanism).toContain("Web search sends queries and page addresses through Kagi");
  expect(mechanism).toContain("outside the secure environment");
  expect(mechanism).toContain("Both live in the composer.");
});

test("no technical panel survives: no disclosure, table, digest, host or JSON", () => {
  const report = render(CONNECTED).findByProps({ "data-testid": "m1-trust-report" });
  const visible = textOf(report).replace(/\s+/g, " ");

  expect(report.findAllByType("details")).toHaveLength(0);
  expect(report.findAllByType("table")).toHaveLength(0);
  expect(report.findAllByType("pre")).toHaveLength(0);
  expect(visible).not.toContain(HOST);
  expect(visible).not.toContain("a".repeat(64));
  expect(visible).not.toContain("tinfoil 2.0.0-rc.6");
  expect(visible).not.toContain("digest");
});

test("the check time is the card's only metadata", () => {
  const report = render(CONNECTED).findByProps({ "data-testid": "m1-trust-report" });
  const meta = report.findByProps({ "data-testid": "m1-trust-checked" });

  expect(textOf(meta).startsWith("Checked")).toBe(true);
  // Nothing to time before a summary exists.
  const checking = render({ ...VERIFIED, status: "connecting" });
  expect(checking.findAllByProps({ "data-testid": "m1-trust-checked" })).toHaveLength(0);
});

test("a failure after the send renders the may-have-sent copy, not the no-prompt copy", () => {
  const after = render({
    ...VERIFIED,
    status: "failed",
    digestTrust: "unchecked",
    requestStarted: true,
    error: {
      category: "attestation",
      reason: "rejected",
      message: "The router report expired during the send."
    }
  });
  const visible = textOf(after).replace(/\s+/g, " ");

  expect(visible).toContain("The router report expired during the send.");
  expect(visible).toContain("may have been submitted");
  expect(visible).not.toContain("No prompt was sent");

  const before = render({
    ...VERIFIED,
    status: "failed",
    digestTrust: "unchecked",
    error: {
      category: "attestation",
      reason: "rejected",
      message: "The router report did not verify."
    }
  });
  const beforeText = textOf(before).replace(/\s+/g, " ");
  expect(beforeText).toContain("No prompt was sent.");
  expect(beforeText).not.toContain("may have been submitted");
});

test("a non-verified state drops the facts so nothing claims protection", () => {
  const failed = render({
    ...VERIFIED,
    status: "failed",
    digestTrust: "unchecked",
    error: { category: "attestation", reason: "rejected", message: "Rejected." }
  });

  expect(failed.findAllByProps({ "data-testid": "m1-trust-facts" })).toHaveLength(0);
});

test("retry is offered in every state except while a check is running", () => {
  const retry = (trust: TrustState) =>
    render(trust)
      .findAllByProps({ "aria-label": "Check again" })
      .filter((node) => typeof node.type === "string").length;

  expect(retry(VERIFIED)).toBe(1);
  expect(retry({ ...VERIFIED, status: "connecting" })).toBe(0);
  expect(retry({ ...VERIFIED, status: "unreachable" })).toBe(1);
});

test("a changed digest keeps both values and the accept action", () => {
  const changed = render({
    ...CONNECTED,
    digestTrust: "changed",
    previousDigest: "b".repeat(64)
  });
  const block = changed.findByProps({ "data-testid": "m1-trust-digest-block" });
  const visible = textOf(block);

  expect(visible).toContain("b".repeat(64));
  expect(visible).toContain("a".repeat(64));
  expect(visible).toContain("The attested code digest changed");
});
