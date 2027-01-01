import { expect, test } from "bun:test";
import {
  initialTrustState,
  trustBlockedByDigest,
  trustDialogDescription,
  trustDialogTitle,
  trustDigestBlockDescription,
  trustDigestBlockTitle,
  trustProtectionFacts,
  trustReleaseErrorDetail,
  trustSurface,
  trustCheckedBody,
  trustUnreadableBody,
  trustUnstoredBody,
  type TrustState
} from "./trustStatus";
import type { DigestTrust } from "./trustPin";

const HOST = "inference.tinfoil.sh";

function trustWith(digestTrust: DigestTrust): TrustState {
  return { ...initialTrustState, status: "verified", digestTrust };
}

test("the verified card says what a person is, not what a router did", () => {
  expect(trustDialogTitle("verified")).toBe("Protected");
});

test("the verified description states the protection without naming a host", () => {
  expect(trustDialogDescription("verified", HOST)).toBe(
    "Your messages are locked on this device and opened only by the server we checked."
  );
  expect(trustDialogDescription("verified", undefined)).toBe(
    "Your messages are locked on this device and opened only by the server we checked."
  );
});

test("failure copy never claims a verification result", () => {
  expect(trustDialogTitle("failed")).toBe("Couldn't verify the server");
  expect(trustDialogDescription("failed", HOST)).toContain(
    "Sending stays off until a fresh check passes."
  );
  expect(trustDialogTitle("connecting")).toBe("Checking the server");
});

test("only an unaccepted digest blocks sending", () => {
  expect(trustBlockedByDigest(trustWith("changed"))).toBe(true);
  expect(trustBlockedByDigest(trustWith("unreadable"))).toBe(true);
  expect(trustBlockedByDigest(trustWith("match"))).toBe(false);
  expect(trustBlockedByDigest(trustWith("unstored"))).toBe(false);
  expect(trustBlockedByDigest(trustWith("unchecked"))).toBe(false);
  expect(trustBlockedByDigest({ ...initialTrustState, status: "failed" })).toBe(false);
});

test("a changed digest is its own state, not a verification failure", () => {
  expect(trustDialogTitle("verified", "changed")).toBe("Server changed");
  expect(trustDialogTitle("verified", "unreadable")).toBe("Can't read the saved version");
  expect(trustDialogDescription("verified", HOST, "changed")).toContain(
    "Its code changed since you accepted it"
  );
  expect(trustDialogDescription("verified", HOST, "changed")).toContain(
    "sending stays off until you accept the new measurement."
  );
  expect(trustDialogDescription("verified", HOST, "unreadable")).toContain("can't be read");
  // A matching digest keeps the ordinary verified copy.
  expect(trustDialogTitle("verified", "match")).toBe("Protected");
});

test("the blocked screen names what changed and why it matters", () => {
  const changed = trustWith("changed");
  expect(trustDigestBlockTitle(changed)).toBe("The AI service's code changed");
  expect(trustDigestBlockDescription(changed, HOST)).toContain(HOST);
  expect(trustDigestBlockDescription(changed, HOST)).toContain(
    "attested different code from the one you accepted"
  );
  expect(trustDigestBlockDescription(changed, HOST)).toContain(
    "Chat stays off until you accept it."
  );

  const unreadable = trustWith("unreadable");
  expect(trustDigestBlockTitle(unreadable)).toBe("The saved code can't be read");
  expect(trustDigestBlockDescription(unreadable, HOST)).toContain("can't be read");
  expect(trustDigestBlockDescription(unreadable, undefined)).toContain("This AI service");
});

test("the card's three facts stay in the plain voice, in order", () => {
  expect(trustProtectionFacts).toEqual([
    "Only that server can read a message.",
    "The network sees who and when, never what.",
    "Nothing is sent until this check passes."
  ]);
});

test("the checked line claims the four facts and nothing else", () => {
  const surface = trustSurface({
    ...initialTrustState,
    status: "verified",
    digestTrust: "match",
    previousDigest: "a".repeat(64)
  });

  expect(surface.label).toBe("Encrypted");
  expect(surface.tone).toBe("ok");
  expect(surface.body).toBe(trustCheckedBody);
  expect(surface.blocked).toBe(false);
  expect(surface.canAccept).toBe(false);
  expect(surface.firstUse).toBe(false);
});

test("first use is not a comparison", () => {
  const surface = trustSurface({
    ...initialTrustState,
    status: "verified",
    digestTrust: "match",
    previousDigest: null
  });

  expect(surface.firstUse).toBe(true);
  expect(surface.compare).toBeNull();
});

test("a browser with no pin says change detection is off but still sends", () => {
  const surface = trustSurface({
    ...initialTrustState,
    status: "verified",
    digestTrust: "unstored"
  });

  expect(surface.label).toBe("Encrypted");
  expect(surface.tone).toBe("warn");
  expect(surface.blocked).toBe(false);
  expect(surface.body).toBe(trustUnstoredBody);
});

test("changed and unreadable are different states with different sentences", () => {
  const changed = trustSurface({
    ...initialTrustState,
    status: "verified",
    digestTrust: "changed",
    previousDigest: "a".repeat(64),
    summary: {
      verified: true,
      codeDigest: "b".repeat(64),
      steps: [],
      freshness: { state: "fresh", label: "Fresh" },
      cryptoMaterial: []
    }
  });
  expect(changed.label).toBe("Program changed");
  expect(changed.blocked).toBe(true);
  expect(changed.canAccept).toBe(true);
  expect(changed.compare).toEqual({ saved: "a".repeat(64), now: "b".repeat(64) });

  const unreadable = trustSurface({
    ...initialTrustState,
    status: "verified",
    digestTrust: "unreadable"
  });
  expect(unreadable.label).toBe("Can't check");
  expect(unreadable.blocked).toBe(true);
  expect(unreadable.body).toBe(trustUnreadableBody);
  expect(unreadable.body).not.toContain("Program changed");
});

test("failure before and after the request keep their contract sentences", () => {
  const before = trustSurface({
    ...initialTrustState,
    status: "failed",
    error: null,
    requestStarted: false
  });
  expect(before.label).toBe("Not sent");
  expect(before.detail).toBe("No prompt was sent.");
  expect(before.canRetry).toBe(true);

  const after = trustSurface({
    ...initialTrustState,
    status: "failed",
    error: null,
    requestStarted: true
  });
  expect(after.label).toBe("Not confirmed");
  expect(after.detail).toBe("The last prompt may have been submitted; no reply was accepted.");
});

test("a verified release identity renders its sequence and release id, and failures render the release code", () => {
  const release = {
    origin: "https://core.example",
    sequence: "42",
    release_id: "core-2026-12-a",
    key_id: "core-example-2026-01-a",
    root_id: "release-root-dev-2026-01",
    policy_sha256: "bb".repeat(32)
  };
  const verified = trustSurface({
    ...initialTrustState,
    status: "verified",
    digestTrust: "match",
    summary: {
      verified: true,
      steps: [],
      freshness: { state: "fresh", label: "Fresh" },
      cryptoMaterial: [],
      release
    }
  });
  expect(verified.label).toBe("Encrypted");
  expect(verified.body).toContain("Release 42 (core-2026-12-a)");
  expect(verified.firstUse).toBe(false);

  const failed = trustSurface({
    ...initialTrustState,
    status: "failed",
    error: {
      category: "attestation",
      reason: "rejected",
      message: "release check failed",
      releaseError: "release-mismatch"
    }
  });
  expect(failed.label).toBe("Not sent");
  expect(failed.detail).toContain(trustReleaseErrorDetail("release-mismatch"));
  expect(failed.detail).toContain("release-mismatch");
  expect(failed.blocked).toBe(true);
});
