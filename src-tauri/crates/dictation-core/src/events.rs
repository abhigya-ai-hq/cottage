//! TinyASR event JSON and the host-facing core event shape.

use serde::{Deserialize, Serialize};

use crate::DictationError;

/// A recognized word with timing and TinyASR's `join` flag.
///
/// `join` means the word is written without a space before it (Khmer
/// syllables, Chinese characters, punctuation attached to a word).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Word {
    pub text: String,
    pub start: f32,
    pub end: f32,
    #[serde(default)]
    pub join: bool,
}

impl Word {
    pub fn new(text: impl Into<String>, join: bool) -> Self {
        Self {
            text: text.into(),
            start: 0.0,
            end: 0.0,
            join,
        }
    }
}

/// Events as TinyASR emits them (already parsed from its JSON array).
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(tag = "type", rename_all = "lowercase")]
pub enum TinyEvent {
    Commit {
        words: Vec<Word>,
    },
    Partial {
        open: Vec<Word>,
        tail: Vec<Word>,
    },
    Replace {
        words: Vec<Word>,
    },
    Eou {
        #[serde(default)]
        at: f32,
        p: f32,
    },
}

/// Reconciled events a host needs.
///
/// `Transcript` is a snapshot of the visible text; `TurnEnded` is emitted for
/// each decision with `p > 0.5`, never for exactly `0.5` or NaN.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(tag = "type", rename_all = "kebab-case")]
pub enum CoreEvent {
    Transcript {
        committed: String,
        tentative: String,
    },
    TurnEnded {
        p: f32,
    },
}

/// Parse one TinyASR push or finish JSON array into typed events.
///
/// Malformed JSON, an unknown event type, or a missing required field is a
/// runtime parse failure and maps to `decode-failed`.
pub fn parse_tiny_events(json: &str) -> Result<Vec<TinyEvent>, DictationError> {
    serde_json::from_str::<Vec<TinyEvent>>(json)
        .map_err(|error| DictationError::decode_failed(format!("invalid TinyASR event JSON: {error}")))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_commit_partial_replace_and_eou() {
        let json = r#"[
            {"type":"commit","words":[{"text":"Hello,","start":0.12,"end":0.48}]},
            {"type":"partial","open":[{"text":"world","start":0.51,"end":0.90,"join":true}],"tail":[]},
            {"type":"replace","words":[{"text":"Good","start":0.00,"end":0.20,"join":false}]},
            {"type":"eou","at":1.25,"p":0.512}
        ]"#;
        let events = parse_tiny_events(json).expect("valid event array");
        assert_eq!(events.len(), 4);
        assert_eq!(
            events[0],
            TinyEvent::Commit {
                words: vec![Word {
                    text: "Hello,".into(),
                    start: 0.12,
                    end: 0.48,
                    join: false,
                }]
            }
        );
        assert_eq!(
            events[1],
            TinyEvent::Partial {
                open: vec![Word {
                    text: "world".into(),
                    start: 0.51,
                    end: 0.90,
                    join: true,
                }],
                tail: vec![],
            }
        );
        match &events[3] {
            TinyEvent::Eou { at, p } => {
                assert!((at - 1.25).abs() < 1e-4);
                assert!((p - 0.512).abs() < 1e-4);
            }
            other => panic!("expected eou, got {other:?}"),
        }
    }

    #[test]
    fn malformed_json_is_decode_failed() {
        for bad in [
            "not json",
            "{\"type\":\"commit\"}",
            "[{\"type\":\"bogus\"}]",
            "[{\"type\":\"partial\",\"open\":\"words\",\"tail\":[]}]",
            "[{\"type\":\"commit\",\"words\":[{\"text\":\"hi\"}]}]",
            "null",
        ] {
            let error = parse_tiny_events(bad).expect_err(bad);
            assert_eq!(error.code(), "decode-failed", "{bad}");
        }
    }

    #[test]
    fn empty_array_is_valid() {
        assert_eq!(parse_tiny_events("[]").unwrap(), vec![]);
    }
}
