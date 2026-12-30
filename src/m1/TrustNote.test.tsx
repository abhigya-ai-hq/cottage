import { expect, test } from "bun:test";
import { act, create, type ReactTestInstance } from "react-test-renderer";
import { TrustNote } from "./TrustNote";
import {
  initialTrustState,
  trustSurface,
  type TrustState,
  type TrustSurface
} from "./trustStatus";

const NOW = new Date("2026-12-03T14:32:00");
const CHECKED_AT = "2026-12-03T14:32:00";

function surface(trust: Partial<TrustState> = {}): TrustSurface {
  return trustSurface({
    ...initialTrustState,
    status: "verified",
    digestTrust: "match",
    summary: {
      verified: true,
      host: "router.example.test",
      verifiedAt: CHECKED_AT,
      steps: [],
      codeDigest: "a".repeat(64),
      freshness: { state: "fresh", label: "Fresh" },
      cryptoMaterial: []
    },
    ...trust
  });
}

function render(view: TrustSurface, overrides: Partial<Parameters<typeof TrustNote>[0]> = {}) {
  const calls = { retry: 0, accept: 0, close: 0, details: 0 };
  const root = create(
    <TrustNote
      surface={view}
      now={NOW}
      onRetry={() => (calls.retry += 1)}
      onAccept={() => (calls.accept += 1)}
      onClose={() => (calls.close += 1)}
      onDetails={() => (calls.details += 1)}
      {...overrides}
    />
  ).root;
  return { root, calls };
}

function textOf(node: ReactTestInstance): string {
  return node.children.map((child) => (typeof child === "string" ? child : textOf(child))).join("");
}

function buttonNamed(root: ReactTestInstance, name: string): ReactTestInstance | undefined {
  return root.findAll((node) => node.type === "button" && textOf(node).trim() === name)[0];
}

test("the checked note is one paragraph, a date, and Details", () => {
  const { root, calls } = render(surface());
  const note = root.findByProps({ "data-testid": "m1-trust-note" });
  const visible = textOf(note).replace(/\s+/g, " ");

  expect(visible).toContain("Locked before it leaves this device.");
  expect(visible).toContain("The network sees the envelope, not the letter.");
  expect(visible).toContain("Checked Today, 14:32");

  act(() => buttonNamed(note, "Details")?.props.onClick());
  expect(calls.details).toBe(1);
});

test("first use claims no comparison, only that the fingerprint was saved now", () => {
  const { root } = render(surface({ previousDigest: null }));
  expect(textOf(root).replace(/\s+/g, " ")).toContain("Checked Today, 14:32 · first time");
});

test("a failure before the request keeps the no-prompt sentence", () => {
  const { root, calls } = render(
    surface({ status: "failed", digestTrust: "unchecked", requestStarted: false })
  );
  const visible = textOf(root).replace(/\s+/g, " ");

  expect(visible).toContain("The server didn't pass the check.");
  expect(visible).toContain("No prompt was sent.");
  expect(visible).not.toContain("may have been submitted");

  act(() => buttonNamed(root, "Try again")?.props.onClick());
  expect(calls.retry).toBe(1);
});

test("a failure after the request says the prompt may have been submitted", () => {
  const { root } = render(
    surface({ status: "failed", digestTrust: "unchecked", requestStarted: true })
  );
  const visible = textOf(root).replace(/\s+/g, " ");

  expect(visible).toContain("may have been sent");
  expect(visible).toContain("The last prompt may have been submitted; no reply was accepted.");
  expect(visible).not.toContain("No prompt was sent.");
});

test("a changed program shows both measurements and takes two taps to accept", async () => {
  const { root, calls } = render(
    surface({
      digestTrust: "changed",
      previousDigest: "a".repeat(64),
      summary: {
        verified: true,
        host: "router.example.test",
        verifiedAt: CHECKED_AT,
        steps: [],
        codeDigest: "b".repeat(64),
        freshness: { state: "fresh", label: "Fresh" },
        cryptoMaterial: []
      }
    })
  );
  const visible = textOf(root).replace(/\s+/g, " ");
  expect(visible).toContain("Saved aaaaaa…aaaa");
  expect(visible).toContain("Now bbbbbb…bbbb");
  expect(visible).toContain("Sending is off.");

  await act(async () => {
    root.findAllByProps({ children: "Use the new version" })[0]?.props.onClick();
  });
  const confirming = textOf(root).replace(/\s+/g, " ");
  expect(confirming).toContain("Let the new version read your messages?");
  expect(confirming).toContain("This replaces the saved fingerprint.");

  await act(async () => buttonNamed(root, "Yes, use it")?.props.onClick());
  expect(calls.accept).toBe(1);
});

test("unreadable is its own state, not a mismatch", () => {
  const { root } = render(surface({ digestTrust: "unreadable" }));
  const visible = textOf(root).replace(/\s+/g, " ");

  expect(visible).toContain("We can't read the saved fingerprint");
  expect(visible).toContain("not the same as a change");
  expect(visible).not.toContain("Program changed");
  expect(visible).toContain("Use this fingerprint");
});

test("a browser with no pin storage admits change detection is off", () => {
  const { root } = render(surface({ digestTrust: "unstored" }));
  const visible = textOf(root).replace(/\s+/g, " ");

  expect(visible).toContain("This browser can't save a fingerprint");
  expect(visible).toContain("changes won't show");
  expect(visible).toContain("Sending still works.");
  expect(visible).toContain("Details");
});

test("a failed acceptance says the block is still on", () => {
  const { root } = render(surface({ digestTrust: "changed", digestAcceptFailed: true }));
  expect(textOf(root)).toContain("The new fingerprint couldn't be saved.");
});
