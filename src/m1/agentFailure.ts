/**
 * Fixed copy for an agent command that refused.
 *
 * A Tauri command rejects with its own stable code, not a sentence: the
 * webview owns what the person reads. Mapping the codes here keeps that copy
 * in one place and stops every failure from collapsing into "couldn't start",
 * which is what hid an unreadable pin store before.
 *
 * An unknown code keeps the caller's general sentence: a client-side shape
 * check, a transport failure and a code this build has not learned all read the
 * same way, and none of them can say anything more specific truthfully. The
 * caller names that sentence because only it knows what was being attempted: a
 * refused command could not start, and a live run that reported an unknown code
 * had already started and then stopped.
 */

const AGENT_START_FAILED = "Cottage couldn't start. Check the connection and try again.";

/** The saved project's folder needs the person to approve it again this run. */
export const AGENT_WORKSPACE_APPROVAL_REQUIRED = "agent-workspace-approval-required";

const FAILURE_COPY: Readonly<Record<string, string>> = {
  "agent-not-configured": "This version has no Cottage AI service configured.",
  "agent-not-started": "Your Cottage session ended. Try again.",
  "agent-empty-prompt": "Enter a message before sending it to Cottage.",
  "agent-invalid-input": "Cottage couldn't accept that request.",
  [AGENT_WORKSPACE_APPROVAL_REQUIRED]: "Approve this folder again to let Cottage use it.",
  "agent-workspace-unavailable": "Cottage couldn't prepare that folder.",
  "agent-unavailable": "Cottage couldn't be started.",
  "agent-model-unavailable": "This version has no Cottage AI model.",
  "agent-signed-out": "Sign in to use Cottage.",
  "agent-busy": "Cottage is already working on this conversation.",
  "agent-rate-limited": "Cottage's AI service is busy. Try again in a moment.",
  "agent-provider-unavailable": "Cottage's AI service couldn't be reached.",
  "agent-attestation-failed": "Cottage's secure AI service couldn't be verified.",
  "agent-trust-pin-changed": "Cottage's secure AI service changed since this device accepted it.",
  "agent-trust-pin-unreadable": "The saved trust pin couldn't be read.",
  "agent-trust-pin-unwritable": "The trust pin couldn't be saved.",
  "release-missing": "The release policy for Cottage's AI service is unavailable.",
  "release-untrusted": "The release policy for Cottage's AI service couldn't be verified.",
  "release-mismatch": "Cottage's AI service didn't match its verified release policy.",
  "release-downgrade": "Cottage's AI service is older than the version this device accepts.",
  "release-conflict":
    "Cottage's AI service release conflicts with the policy this device accepted.",
  "release-migration-required":
    "This device needs a release policy that includes its previously accepted measurement.",
  "release-storage": "The release trust state couldn't be read or saved.",
  "agent-run-failed": "Cottage stopped unexpectedly.",
  "agent-grants-full":
    "This device already allows the most tools it can, so this one is approved once only.",
  "agent-remote-host": "The remote host couldn't be read. Check this device's SSH config.",
  "agent-remote-session": "The remote session couldn't be opened.",
  "agent-remote-session-gone": "The remote session ended.",
  "agent-remote-workspace":
    "The remote folder couldn't be opened. Check that it exists and is readable.",
  "agent-remote-install": "The remote helper couldn't be installed on that host.",
  "agent-remote-prompt": "Cottage on the remote host couldn't accept that message."
};

/**
 * The stable code a rejected command carried, or `""` for anything else. A
 * caller that must tell one refusal from the rest compares this, while the
 * sentence it shows still comes from [`agentFailureMessage`].
 */
export function agentFailureCode(error: unknown): string {
  return typeof error === "string" ? error : error instanceof Error ? error.message : "";
}

/**
 * The sentence to show for one rejected agent command. `fallback` is what an
 * unrecognised code reads as; it defaults to the start refusal.
 */
export function agentFailureMessage(error: unknown, fallback: string = AGENT_START_FAILED): string {
  return FAILURE_COPY[agentFailureCode(error)] ?? fallback;
}
