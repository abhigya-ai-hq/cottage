import type { VerificationReportJSON } from "./coreProxy/types";
import type { AttestationReportSummary } from "./attestation";
import type { M1Connection } from "./inference";
import type { CoreVerificationFailure } from "./coreProxy/errors";
import type { DigestTrust } from "./trustPin";

export type TrustStatus = "connecting" | "verified" | "failed" | "unreachable";

/**
 * The verification result the shell renders. The trust model itself lives in
 * `verify`, `onTrustLost`, and the inference transport; this is only the view
 * model shared by the chip, the footnote, and the details dialog.
 *
 * `status` reports whether attestation passed. `digestTrust` reports whether
 * the attested measurement is the one this browser's user accepted. They are
 * separate because a report can verify while its digest is not accepted, and
 * that combination blocks sending without pretending attestation failed.
 */
export type TrustState = {
  status: TrustStatus;
  digestTrust: DigestTrust;
  connection: M1Connection | null;
  summary: AttestationReportSummary | null;
  report: VerificationReportJSON | null;
  error: CoreVerificationFailure | null;
  previousDigest: string | null;
  /** True when an explicit acceptance could not be written to storage. */
  digestAcceptFailed: boolean;
  /** True when the failing send had already started a network request. */
  requestStarted: boolean;
};

export const initialTrustState: TrustState = {
  status: "connecting",
  digestTrust: "unchecked",
  connection: null,
  summary: null,
  report: null,
  error: null,
  previousDigest: null,
  digestAcceptFailed: false,
  requestStarted: false
};

/**
 * True when a fresh attestation passed but its measurement is not accepted.
 * The shell renders the blocked screen instead of the chat, so no prompt can
 * be sent from this state.
 */
export function trustBlockedByDigest(trust: TrustState): boolean {
  return trust.digestTrust === "changed" || trust.digestTrust === "unreadable";
}

export type TrustTone = "ok" | "warn" | "bad" | "idle";

/**
 * The one line in the composer, and the short note it opens. Every field is
 * derived from {@link TrustState}: no screen may state a fact the state does
 * not hold, and no state may fall back to the copy of another.
 */
export type TrustSurface = {
  label: string;
  tone: TrustTone;
  body: string;
  /** ISO timestamp of the check, for the note's meta line. */
  checkedAt: string | null;
  /** True when no earlier pin existed, so no comparison can be claimed. */
  firstUse: boolean;
  /** The two measurements, shortened only at render time. */
  compare: { saved: string; now: string } | null;
  /** Sending stays off until this clears. */
  blocked: boolean;
  canRetry: boolean;
  canAccept: boolean;
  /** The explicit acceptance could not be written; the block stays. */
  acceptFailed: boolean;
  /** The contract sentence for a failure, shown under the plain body. */
  detail: string | null;
};

/**
 * The verified sentence. It keeps the four facts that make the seal honest:
 * the message is locked here, the checked server opens it, that server reads
 * it to answer, and the network sees the envelope only.
 */
export const trustCheckedBody =
  "Locked before it leaves this device. Only the checked server can open it, to read and answer. The network sees a sealed message, not what it says.";

export const trustCheckingBody = "Nothing is sent until this finishes.";
export const trustFailedBody = "The server didn't pass the check. Nothing left this device.";

/** Shared release failure code shown with the contract sentence. */
export function trustReleaseErrorDetail(code: string): string {
  return `Release check failed: ${code}.`;
}
export const trustAfterSendBody =
  "Your message may have been sent. The connection dropped; no reply came back.";
export const trustChangedBody =
  "This server's program changed. Maybe an update, maybe a different server. Sending is off.";
/** Unreadable is not changed: nothing was read, so a match cannot be claimed. */
export const trustUnreadableBody =
  "We can't read the saved fingerprint, so a change can't be ruled out — not the same as a change.";
/** Storage is absent, so the pin cannot detect a change; sending still works. */
export const trustUnstoredBody =
  "This browser can't save a fingerprint, so changes won't show. Sending still works.";

const NO_FACTS = {
  checkedAt: null,
  firstUse: false,
  compare: null,
  canRetry: false,
  canAccept: false,
  acceptFailed: false,
  detail: null
} as const;

export function trustSurface(trust: TrustState): TrustSurface {
  if (
    trust.status === "unreachable" ||
    (trust.status === "failed" && trust.error?.category === "network")
  ) {
    return {
      ...NO_FACTS,
      label: "Can't check",
      tone: "warn",
      body: "We can't check right now — offline, or no answer. Your message stays here.",
      blocked: true,
      canRetry: true
    };
  }

  if (trust.status === "connecting") {
    return {
      ...NO_FACTS,
      label: "Checking…",
      tone: "idle",
      body: trustCheckingBody,
      blocked: true
    };
  }

  if (trust.status === "failed") {
    const releaseError = trust.error?.releaseError;
    const detailFor = (base: string) =>
      releaseError === undefined ? base : `${base} ${trustReleaseErrorDetail(releaseError)}`;
    return trust.requestStarted
      ? {
          ...NO_FACTS,
          label: "Not confirmed",
          tone: "warn",
          body: trustAfterSendBody,
          detail: detailFor(trustFailureAfterSend),
          blocked: true,
          canRetry: true
        }
      : {
          ...NO_FACTS,
          label: "Not sent",
          tone: "bad",
          body: trustFailedBody,
          detail: detailFor(trustFailureBeforeSend),
          blocked: true,
          canRetry: true
        };
  }

  if (trust.digestTrust === "changed") {
    const saved = trust.previousDigest;
    const now = trust.summary?.codeDigest ?? null;
    return {
      ...NO_FACTS,
      label: "Program changed",
      tone: "bad",
      body: trustChangedBody,
      compare: saved !== null && now !== null ? { saved, now } : null,
      blocked: true,
      canAccept: true,
      acceptFailed: trust.digestAcceptFailed
    };
  }

  if (trust.digestTrust === "unreadable") {
    return {
      ...NO_FACTS,
      label: "Can't check",
      tone: "warn",
      body: trustUnreadableBody,
      blocked: true,
      canAccept: true,
      acceptFailed: trust.digestAcceptFailed
    };
  }

  if (trust.digestTrust === "unstored") {
    return {
      ...NO_FACTS,
      label: "Encrypted",
      tone: "warn",
      body: trustUnstoredBody,
      blocked: false
    };
  }

  const release = trust.summary?.release;
  return {
    ...NO_FACTS,
    label: "Encrypted",
    tone: "ok",
    body:
      release === undefined
        ? trustCheckedBody
        : `${trustCheckedBody} Release ${release.sequence} (${release.release_id}).`,
    checkedAt: trust.summary?.verifiedAt ?? null,
    firstUse:
      release === undefined && trust.previousDigest === null && trust.digestTrust === "match",
    blocked: false
  };
}

/** What was actually proven, not a claim about the whole enclave. */
export function trustDialogTitle(
  status: TrustStatus,
  digestTrust: DigestTrust = "unchecked"
): string {
  if (status === "verified") {
    if (digestTrust === "changed") return "Server changed";
    if (digestTrust === "unreadable") return "Can't read the saved version";
  }

  switch (status) {
    case "connecting":
      return "Checking the server";
    case "failed":
      return "Couldn't verify the server";
    case "unreachable":
      return "Can't check right now";
    default:
      return "Protected";
  }
}

/**
 * The verified card states the protection in one sentence, so the contacted
 * host is never presented as an attested fact. The blocked descriptions name
 * the host because that is the one state where "which server" decides.
 */
export function trustDialogDescription(
  status: TrustStatus,
  host: string | undefined,
  digestTrust: DigestTrust = "unchecked"
): string {
  if (status === "verified") {
    if (digestTrust === "changed") {
      return `${host ?? "The AI service"} is the contacted host. Its code changed since you accepted it, and prompts are sealed to the code you accept, so sending stays off until you accept the new measurement.`;
    }
    if (digestTrust === "unreadable") {
      return `${host ?? "The AI service"} is the contacted host. The saved code measurement can't be read, so a change can't be ruled out. Sending stays off until you accept the measurement just attested.`;
    }
  }

  switch (status) {
    case "connecting":
      return "Checking the server directly. Nothing is sent until this finishes.";
    case "failed":
      return "Sending stays off until a fresh check passes.";
    case "unreachable":
      return "Your threads stay readable. Sending resumes after a check.";
    default:
      return "Your messages are locked on this device and opened only by the server we checked.";
  }
}

/**
 * True when the check never reached the router: no attestation was rejected,
 * and nothing says the enclave is unsafe. The transcript stays readable and
 * only sending is paused. A genuine rejection stays `failed`.
 */
export function trustUnreachable(trust: TrustState): boolean {
  return (
    trust.status === "unreachable" ||
    (trust.status === "failed" && trust.error?.category === "network")
  );
}

/**
 * The verified card's three facts, in the order a person asks them: who can
 * read the message, what the network sees, and what happens before it is sent.
 * They restate the sealed envelope without naming a mechanism.
 */
export const trustProtectionFacts: readonly string[] = [
  "Only that server can read a message.",
  "The network sees who and when, never what.",
  "Nothing is sent until this check passes."
];

/**
 * The two failure outcomes, in one wording shared by the dialog's error block
 * and the egress ledger. A failure after the request started may have sent a
 * prompt; a failure before it cannot have one. Neither is allowed to say the
 * other's sentence — that distinction is the difference between "nothing
 * left" and "something may have".
 */
export const trustFailureAfterSend =
  "The last prompt may have been submitted; no reply was accepted.";

export const trustFailureBeforeSend = "No prompt was sent.";

/** Heading for the screen that replaces the chat while the digest is blocked. */
export function trustDigestBlockTitle(trust: TrustState): string {
  return trust.digestTrust === "unreadable"
    ? "The saved code can't be read"
    : "The AI service's code changed";
}

/**
 * Names what changed and why it matters. Kept next to the dialog copy so the
 * screen and the dialog cannot drift apart.
 */
export function trustDigestBlockDescription(trust: TrustState, host: string | undefined): string {
  const contacted = host ?? "This AI service";

  if (trust.digestTrust === "unreadable") {
    return `${contacted} has a saved code measurement that can't be read. Sending stays off until you accept the one just attested.`;
  }

  return `${contacted} attested different code from the one you accepted, either an update or a different secure environment. Chat stays off until you accept it.`;
}
