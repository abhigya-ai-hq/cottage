//! Fixed, user-facing agent failures.
//!
//! The webview and the model both receive these strings, so they name the
//! problem without repeating an upstream body, a token, or a hostname. A code
//! is stable enough to branch on; the message is what the person reads.
//!
//! Command rejections carry a code, because the webview owns the copy for
//! those surfaces; events carry both. The whole set lives here so the two
//! cannot drift, which is why the constants the runtime does not itself emit
//! are still listed.
#![allow(dead_code)]

/// The prompt was empty or only whitespace.
pub const CODE_EMPTY_PROMPT: &str = "agent-empty-prompt";
pub const MESSAGE_EMPTY_PROMPT: &str = "Enter a message before sending it to the agent.";

/// No session exists for this conversation, or it was stopped.
pub const CODE_NOT_STARTED: &str = "agent-not-started";
pub const MESSAGE_NOT_STARTED: &str = "This conversation has no running agent.";

/// The conversation id or another argument was not usable.
pub const CODE_INVALID_INPUT: &str = "agent-invalid-input";
pub const MESSAGE_INVALID_INPUT: &str = "The agent request was not valid.";

/// A saved project folder needs the person to approve it again this run.
pub const CODE_WORKSPACE_APPROVAL_REQUIRED: &str = "agent-workspace-approval-required";
pub const MESSAGE_WORKSPACE_APPROVAL_REQUIRED: &str =
    "Approve this folder again to let the agent use it.";

/// The app-managed workspace could not be created or resolved.
pub const CODE_WORKSPACE: &str = "agent-workspace-unavailable";
pub const MESSAGE_WORKSPACE: &str = "The agent workspace could not be prepared.";

/// A binary file is larger than the in-app preview can safely carry.
pub const CODE_PREVIEW_TOO_LARGE: &str = "agent-preview-too-large";
pub const MESSAGE_PREVIEW_TOO_LARGE: &str = "This file is too large to preview. Open it instead.";

/// No proxy is configured for this build, or the configured URL is unusable.
pub const CODE_NOT_CONFIGURED: &str = "agent-not-configured";
pub const MESSAGE_NOT_CONFIGURED: &str = "The agent is not configured on this build.";

/// The session could not be constructed.
pub const CODE_UNAVAILABLE: &str = "agent-unavailable";
pub const MESSAGE_UNAVAILABLE: &str = "The agent could not be started.";

/// The build selected no model, so a prompt has nothing to run against.
pub const CODE_MODEL_UNAVAILABLE: &str = "agent-model-unavailable";
pub const MESSAGE_MODEL_UNAVAILABLE: &str = "This build has no agent model.";

/// The signed-in session could not mint an inference token.
pub const CODE_SIGNED_OUT: &str = "agent-signed-out";
pub const MESSAGE_SIGNED_OUT: &str = "Sign in to use the agent.";

/// The model service is busy and refused the request for now.
pub const CODE_RATE_LIMITED: &str = "agent-rate-limited";
pub const MESSAGE_RATE_LIMITED: &str = "The model service is busy. Try again in a moment.";

/// The signed-in plan does not include access to the selected model.
pub const CODE_USAGE_DENIED: &str = "agent-usage-denied";
pub const MESSAGE_USAGE_DENIED: &str = "Your plan does not include access to this model.";

/// A prompt arrived while another turn was still being prepared.
pub const CODE_BUSY: &str = "agent-busy";
pub const MESSAGE_BUSY: &str = "The agent is already working on this conversation.";

/// The sealed model service could not be reached, or the request failed.
pub const CODE_PROVIDER: &str = "agent-provider-unavailable";
pub const MESSAGE_PROVIDER: &str = "The sealed model service could not be reached.";

/// The sealed model service failed verification.
pub const CODE_ATTESTATION: &str = "agent-attestation-failed";
pub const MESSAGE_ATTESTATION: &str = "The sealed model service could not be verified.";

/// The attested code digest is not the one this install accepted.
pub const CODE_PIN_CHANGED: &str = "agent-trust-pin-changed";
pub const MESSAGE_PIN_CHANGED: &str =
    "The sealed model service changed since this device accepted it.";

/// The pin file exists but could not be read or understood.
pub const CODE_PIN_UNREADABLE: &str = "agent-trust-pin-unreadable";
pub const MESSAGE_PIN_UNREADABLE: &str = "The saved trust pin could not be read.";

/// The pin file could not be written.
pub const CODE_PIN_UNWRITABLE: &str = "agent-trust-pin-unwritable";
pub const MESSAGE_PIN_UNWRITABLE: &str = "The trust pin could not be saved.";

/// The device tool allow list could not be written.
pub const CODE_GRANTS: &str = "agent-grants-unavailable";

/// The device tool allow list is full.
pub const CODE_GRANTS_FULL: &str = "agent-grants-full";

/// The run failed for a reason the runtime could not classify.
pub const CODE_RUN_FAILED: &str = "agent-run-failed";
pub const MESSAGE_RUN_FAILED: &str = "The agent run stopped unexpectedly.";

/// The SSH alias is not one the SSH config names, or is not a safe argument.
pub const CODE_REMOTE_HOST: &str = "agent-remote-host";

/// A remote session could not be reached, or its protocol did not match.
pub const CODE_REMOTE_SESSION: &str = "agent-remote-session";

/// The daemon no longer has the remote session the app asked about.
pub const CODE_REMOTE_SESSION_GONE: &str = "agent-remote-session-gone";

/// The daemon refused the remote workspace.
pub const CODE_REMOTE_WORKSPACE: &str = "agent-remote-workspace";

/// The remote helper could not be detected, installed, or used.
pub const CODE_REMOTE_INSTALL: &str = "agent-remote-install";

/// A remote prompt was rejected before it reached the wire.
pub const CODE_REMOTE_PROMPT: &str = "agent-remote-prompt";

/// The fixed copy for a trust-pin failure.
pub fn pin_failure(error: &crate::agent::trust::PinError) -> (&'static str, &'static str) {
    use crate::agent::trust::PinError;
    match error {
        PinError::Changed => (CODE_PIN_CHANGED, MESSAGE_PIN_CHANGED),
        PinError::Unreadable => (CODE_PIN_UNREADABLE, MESSAGE_PIN_UNREADABLE),
        PinError::Write => (CODE_PIN_UNWRITABLE, MESSAGE_PIN_UNWRITABLE),
        PinError::InvalidDigest | PinError::InvalidHost | PinError::InvalidProxy => {
            (CODE_INVALID_INPUT, MESSAGE_INVALID_INPUT)
        }
    }
}

/// The fixed copy and code for a failed provider response.
///
/// Pi keeps the transport's error text on the assistant message that ended the
/// attempt, so the classification is by that text: the strings are this
/// crate's own fixed copy, never an upstream body.
pub fn provider_failure(message: &str) -> (&'static str, &'static str) {
    for (needle, code, copy) in [
        (MESSAGE_PIN_CHANGED, CODE_PIN_CHANGED, MESSAGE_PIN_CHANGED),
        (
            MESSAGE_PIN_UNREADABLE,
            CODE_PIN_UNREADABLE,
            MESSAGE_PIN_UNREADABLE,
        ),
        (
            MESSAGE_PIN_UNWRITABLE,
            CODE_PIN_UNWRITABLE,
            MESSAGE_PIN_UNWRITABLE,
        ),
        (MESSAGE_SIGNED_OUT, CODE_SIGNED_OUT, MESSAGE_SIGNED_OUT),
        (
            MESSAGE_RATE_LIMITED,
            CODE_RATE_LIMITED,
            MESSAGE_RATE_LIMITED,
        ),
        (
            MESSAGE_USAGE_DENIED,
            CODE_USAGE_DENIED,
            MESSAGE_USAGE_DENIED,
        ),
        (MESSAGE_ATTESTATION, CODE_ATTESTATION, MESSAGE_ATTESTATION),
        (
            crate::agent::provider::TRANSPORT_RELEASE_DOWNGRADE,
            "release-downgrade",
            crate::agent::provider::TRANSPORT_RELEASE_DOWNGRADE,
        ),
        (
            crate::agent::provider::TRANSPORT_RELEASE_CONFLICT,
            "release-conflict",
            crate::agent::provider::TRANSPORT_RELEASE_CONFLICT,
        ),
        (
            crate::agent::provider::TRANSPORT_RELEASE_MISSING,
            "release-missing",
            crate::agent::provider::TRANSPORT_RELEASE_MISSING,
        ),
        (
            crate::agent::provider::TRANSPORT_RELEASE_UNTRUSTED,
            "release-untrusted",
            crate::agent::provider::TRANSPORT_RELEASE_UNTRUSTED,
        ),
        (
            crate::agent::provider::TRANSPORT_RELEASE_MISMATCH,
            "release-mismatch",
            crate::agent::provider::TRANSPORT_RELEASE_MISMATCH,
        ),
        (
            crate::agent::provider::TRANSPORT_RELEASE_MIGRATION,
            "release-migration-required",
            crate::agent::provider::TRANSPORT_RELEASE_MIGRATION,
        ),
        (
            crate::agent::provider::TRANSPORT_RELEASE_STORAGE,
            "release-storage",
            crate::agent::provider::TRANSPORT_RELEASE_STORAGE,
        ),
        (
            MESSAGE_NOT_CONFIGURED,
            CODE_NOT_CONFIGURED,
            MESSAGE_NOT_CONFIGURED,
        ),
    ] {
        if message.contains(needle) {
            return (code, copy);
        }
    }
    (CODE_PROVIDER, MESSAGE_PROVIDER)
}
