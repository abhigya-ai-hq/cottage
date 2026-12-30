//! One receipt per local bash call, and the seam that publishes it.
//!
//! Every `exec` path emits exactly one [`ShellReceipt`], including the paths
//! that never start a process: a rule denial, a rejected approval, a wrap
//! failure, a timeout, and a cancellation. The receipt is the record the
//! webview shows, so it carries what the policy decided, which backend would
//! have run the command, and what the run cost.
//!
//! The shape is serializable and camelCase, so the app can forward it without
//! a second mirror. Field names are part of the webview contract.

use std::sync::Arc;

use serde::Serialize;

/// Why a command did or did not run.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum ReceiptDecision {
    /// A rule allowed the command without asking.
    Allow,
    /// The approver allowed a command the policy asked about.
    AskApproved,
    /// The live approval mode allowed a command the policy would have asked about.
    ModeApproved,
    /// The approver refused, or the wait was cancelled.
    AskRejected,
    /// A rule denied the command; nothing was spawned.
    Denied,
    /// The call failed before or during the run.
    Error,
}

/// One local bash call, as the webview records it.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ShellReceipt {
    /// The command exactly as the model wrote it.
    pub command: String,
    /// The resolved directory the command ran in, or the one asked for when it
    /// could not be resolved.
    pub cwd: String,
    pub decision: ReceiptDecision,
    /// The rule id the engine matched, when one matched.
    pub matched_rule: Option<String>,
    /// `seatbelt`, `bwrap`, `landlock`, or `none`.
    pub sandbox_kind: String,
    /// True when the backend confines the file system only, not the network.
    pub filesystem_only: bool,
    /// The exit code, or `None` when no process produced one.
    pub exit_code: Option<i32>,
    /// Wall time from the call's start to its decision or end.
    pub duration_ms: u64,
    /// True when a stream reached the 1 MiB cap and lost output.
    pub truncated: bool,
    /// True when cancellation ended the call.
    pub cancelled: bool,
}

/// Where a session sends its receipts.
pub trait ReceiptSink: Send + Sync {
    fn emit(&self, receipt: ShellReceipt);
}

/// The shared sink the bash operations hold.
pub type SharedReceiptSink = Arc<dyn ReceiptSink>;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_receipt_serializes_to_the_camel_case_webview_shape() {
        let receipt = ShellReceipt {
            command: "echo hello".into(),
            cwd: "/work".into(),
            decision: ReceiptDecision::Denied,
            matched_rule: Some("deny-rm".into()),
            sandbox_kind: "seatbelt".into(),
            filesystem_only: false,
            exit_code: None,
            duration_ms: 4,
            truncated: false,
            cancelled: false,
        };

        let value = serde_json::to_value(&receipt).expect("the receipt serializes");
        assert_eq!(value["command"], "echo hello");
        assert_eq!(value["cwd"], "/work");
        assert_eq!(value["decision"], "denied");
        assert_eq!(value["matchedRule"], "deny-rm");
        assert_eq!(value["sandboxKind"], "seatbelt");
        assert_eq!(value["filesystemOnly"], false);
        assert!(value["exitCode"].is_null());
        assert_eq!(value["durationMs"], 4);
        assert_eq!(value["truncated"], false);
        assert_eq!(value["cancelled"], false);
    }

    #[test]
    fn every_decision_has_a_stable_name() {
        for (decision, name) in [
            (ReceiptDecision::Allow, "allow"),
            (ReceiptDecision::AskApproved, "askApproved"),
            (ReceiptDecision::ModeApproved, "modeApproved"),
            (ReceiptDecision::AskRejected, "askRejected"),
            (ReceiptDecision::Denied, "denied"),
            (ReceiptDecision::Error, "error"),
        ] {
            assert_eq!(
                serde_json::to_value(decision).expect("the decision serializes"),
                name
            );
        }
    }
}
