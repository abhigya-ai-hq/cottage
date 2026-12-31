import { describe, expect, test } from "bun:test";
import { agentFailureCode, agentFailureMessage } from "./agentFailure";

describe("agentFailureMessage", () => {
  test("names the proxy when the build has none", () => {
    expect(agentFailureMessage("agent-not-configured")).toBe(
      "This build has no agent proxy configured."
    );
  });

  test("names the build having no agent model", () => {
    expect(agentFailureMessage("agent-model-unavailable")).toBe("This build has no agent model.");
  });

  test("reads a code out of an Error as well as a bare rejection", () => {
    expect(agentFailureMessage(new Error("agent-not-started"))).toBe(
      "The agent session ended. Try again."
    );
    expect(agentFailureMessage("agent-signed-out")).toBe("Sign in to use the agent.");
  });

  test("keeps the general sentence for a code it does not know", () => {
    expect(agentFailureMessage("boom")).toBe(
      "The agent couldn't start. Check the connection and try again."
    );
    expect(agentFailureMessage(new Error("invalid reply shape"))).toBe(
      "The agent couldn't start. Check the connection and try again."
    );
    expect(agentFailureMessage(undefined)).toBe(
      "The agent couldn't start. Check the connection and try again."
    );
  });

  test("a busy model service reads as busy, not as an unreachable one", () => {
    expect(agentFailureMessage("agent-rate-limited")).toBe(
      "The model service is busy. Try again in a moment."
    );
  });

  test("an unknown code takes the caller's sentence, a known code keeps its own", () => {
    const stopped = "The agent stopped before it could finish. Try again.";
    expect(agentFailureMessage("boom", stopped)).toBe(stopped);
    expect(agentFailureMessage(undefined, stopped)).toBe(stopped);
    // The fallback never overrides a code this build knows.
    expect(agentFailureMessage("agent-run-failed", stopped)).toBe(
      "The agent run stopped unexpectedly."
    );
    expect(agentFailureMessage("agent-provider-unavailable", stopped)).toBe(
      "The sealed model service couldn't be reached."
    );
  });

  test("a full device list reads as an answer, not as a lost reply", () => {
    // The tool ran and the list refused one more name: the sentence says so
    // without the failure wording the run uses.
    expect(agentFailureCode("agent-grants-full")).toBe("agent-grants-full");
    expect(agentFailureMessage("agent-grants-full")).toBe(
      "This device already allows the most tools it can, so this one is approved once only."
    );
    expect(agentFailureCode(new Error("boom"))).toBe("boom");
    expect(agentFailureCode(undefined)).toBe("");
  });

  test("a saved project needing approval gets its own action copy, not invalid input", () => {
    expect(agentFailureCode("agent-workspace-approval-required")).toBe(
      "agent-workspace-approval-required"
    );
    expect(agentFailureMessage("agent-workspace-approval-required")).toBe(
      "Approve this folder again to let the agent use it."
    );
    expect(agentFailureMessage("agent-workspace-approval-required")).not.toBe(
      agentFailureMessage("agent-invalid-input")
    );
    expect(agentFailureMessage(new Error("agent-workspace-approval-required"))).toBe(
      "Approve this folder again to let the agent use it."
    );
  });

  test("does not read the code out of a message that merely contains it", () => {
    expect(agentFailureMessage(new Error("agent-not-started: extra"))).toBe(
      "The agent couldn't start. Check the connection and try again."
    );
  });

  test("each release failure keeps its shared code and fixed copy", () => {
    const stopped = "The agent stopped before it could finish. Try again.";
    for (const [code, copy] of [
      ["release-missing", "The release policy for the sealed model service is unavailable."],
      [
        "release-untrusted",
        "The release policy for the sealed model service couldn't be verified."
      ],
      [
        "release-mismatch",
        "The sealed model service didn't match its verified release policy."
      ],
      [
        "release-downgrade",
        "The sealed model service is older than the version this device accepts."
      ],
      [
        "release-conflict",
        "The sealed model service release conflicts with the policy this device accepted."
      ],
      [
        "release-migration-required",
        "This device needs a release policy that includes its previously accepted measurement."
      ],
      ["release-storage", "The release trust state couldn't be read or saved."]
    ] as const) {
      expect(agentFailureMessage(code, stopped)).toBe(copy);
      expect(agentFailureMessage(new Error(code), stopped)).toBe(copy);
    }
  });

  test("each remote refusal names the part that failed", () => {
    expect(agentFailureMessage("agent-remote-host")).toBe(
      "The remote host couldn't be read. Check this device's SSH config."
    );
    expect(agentFailureMessage("agent-remote-session")).toBe(
      "The remote session couldn't be opened."
    );
    expect(agentFailureMessage("agent-remote-session-gone")).toBe("The remote session ended.");
    expect(agentFailureMessage("agent-remote-workspace")).toBe(
      "The remote folder couldn't be opened. Check that it exists and is readable."
    );
    expect(agentFailureMessage("agent-remote-install")).toBe(
      "The remote helper couldn't be installed on that host."
    );
    expect(agentFailureMessage("agent-remote-prompt")).toBe(
      "The remote agent couldn't accept that message."
    );
  });
});
