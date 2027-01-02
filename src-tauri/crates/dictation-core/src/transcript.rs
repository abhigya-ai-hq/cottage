//! Transcript reconciliation for TinyASR streaming events.
//!
//! TinyASR emits final `Commit` words, a replaceable `Partial { open, tail }`,
//! `Replace` for a full re-write (paragraph formatting at finish, or future
//! tinypar), and diagnostic `Eou` probabilities. This state keeps committed
//! and tentative words separately so a host can publish committed text and an
//! in-progress suffix without the two ever duplicating each other.

use crate::events::{CoreEvent, TinyEvent, Word};

/// Result of applying TinyASR's finish events.
///
/// This is deliberately data, not an error classification: a silent finish is
/// `final_text: None` with no error. The host decides whether that is
/// dictation `no-speech` or a live re-listen.
#[derive(Debug, Clone, PartialEq)]
pub struct FinishResult {
    pub events: Vec<CoreEvent>,
    pub final_text: Option<String>,
}

#[derive(Debug, Clone, Default)]
pub struct TranscriptState {
    committed_words: Vec<Word>,
    tentative_words: Vec<Word>,
}

impl TranscriptState {
    pub fn new() -> Self {
        Self::default()
    }

    /// Apply TinyASR events in order and return the host-facing snapshots.
    pub fn apply(&mut self, events: &[TinyEvent]) -> Vec<CoreEvent> {
        let mut out = Vec::new();
        for event in events {
            self.apply_one(event, &mut out);
        }
        out
    }

    /// Apply the final events from TinyASR's finish and fold any remaining
    /// tentative words into the final text exactly once.
    pub fn finish_events(&mut self, events: &[TinyEvent]) -> FinishResult {
        let mut out = self.apply(events);
        if !self.tentative_words.is_empty() {
            self.committed_words.append(&mut self.tentative_words);
            out.push(self.transcript_event());
        }
        let committed = self.committed_text();
        FinishResult {
            events: out,
            final_text: if committed.is_empty() { None } else { Some(committed) },
        }
    }

    pub fn committed_text(&self) -> String {
        join_words(&self.committed_words)
    }

    pub fn tentative_text(&self) -> String {
        join_words(&self.tentative_words)
    }

    /// Combined text with the committed/tentative boundary joined by the
    /// first tentative word's `join` flag.
    pub fn combined_text(&self) -> String {
        let mut all = self.committed_words.clone();
        all.extend(self.tentative_words.iter().cloned());
        join_words(&all)
    }

    fn apply_one(&mut self, event: &TinyEvent, out: &mut Vec<CoreEvent>) {
        match event {
            TinyEvent::Commit { words } => {
                // Committed words supersede whatever partial preview was
                // showing them; the following Partial, if any, replaces it.
                self.tentative_words.clear();
                self.committed_words.extend(words.iter().cloned());
                out.push(self.transcript_event());
            }
            TinyEvent::Partial { open, tail } => {
                // A partial replaces the previous partial, never appends.
                self.tentative_words = open.iter().chain(tail.iter()).cloned().collect();
                out.push(self.transcript_event());
            }
            TinyEvent::Replace { words } => {
                self.committed_words = words.clone();
                out.push(self.transcript_event());
            }
            TinyEvent::Eou { p, .. } => {
                // Exactly 0.5 is not an end; NaN is ignored (comparisons with
                // NaN are false, and the explicit check documents it).
                if !p.is_nan() && *p > 0.5 {
                    out.push(CoreEvent::TurnEnded { p: *p });
                }
            }
        }
    }

    fn transcript_event(&self) -> CoreEvent {
        CoreEvent::Transcript {
            committed: self.committed_text(),
            tentative: self.tentative_text(),
        }
    }
}

/// Join words using TinyASR's `join` flag. `join == true` means no space
/// before the word; `join == false` means one space before it when something
/// already precedes it. The first word never gets a leading space, whatever
/// its flag says.
fn join_words(words: &[Word]) -> String {
    let mut out = String::new();
    let mut has_text = false;
    for word in words {
        if word.text.is_empty() {
            continue;
        }
        if has_text && !word.join {
            out.push(' ');
        }
        out.push_str(&word.text);
        has_text = true;
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn word(text: &str, join: bool) -> Word {
        Word::new(text, join)
    }

    fn commit(words: &[&str]) -> TinyEvent {
        TinyEvent::Commit {
            words: words.iter().map(|text| word(text, false)).collect(),
        }
    }

    fn commit_join(words: &[(&str, bool)]) -> TinyEvent {
        TinyEvent::Commit {
            words: words.iter().map(|(text, join)| word(text, *join)).collect(),
        }
    }

    fn partial(open: &[&str], tail: &[&str]) -> TinyEvent {
        TinyEvent::Partial {
            open: open.iter().map(|text| word(text, false)).collect(),
            tail: tail.iter().map(|text| word(text, false)).collect(),
        }
    }

    fn partial_join(open: &[(&str, bool)], tail: &[(&str, bool)]) -> TinyEvent {
        TinyEvent::Partial {
            open: open.iter().map(|(text, join)| word(text, *join)).collect(),
            tail: tail.iter().map(|(text, join)| word(text, *join)).collect(),
        }
    }

    fn eou(p: f32) -> TinyEvent {
        TinyEvent::Eou { at: 0.0, p }
    }

    fn transcript(committed: &str, tentative: &str) -> CoreEvent {
        CoreEvent::Transcript {
            committed: committed.into(),
            tentative: tentative.into(),
        }
    }

    #[test]
    fn commit_then_partial_splits_committed_and_tentative() {
        let mut state = TranscriptState::new();
        let events = state.apply(&[commit(&["Hello,"]), partial(&["world"], &[])]);
        assert_eq!(
            events,
            vec![
                transcript("Hello,", ""),
                transcript("Hello,", "world"),
            ]
        );
        assert_eq!(state.committed_text(), "Hello,");
        assert_eq!(state.tentative_text(), "world");
        assert_eq!(state.combined_text(), "Hello, world");
    }

    #[test]
    fn partial_replaces_previous_partial_and_concatenates_open_tail() {
        let mut state = TranscriptState::new();
        state.apply(&[partial(&["old"], &["previous", "words"])]);
        assert_eq!(state.tentative_text(), "old previous words");

        // Replacing the partial drops every repeated word from the old one.
        state.apply(&[partial(&["new"], &["start"])]);
        assert_eq!(state.tentative_text(), "new start");

        state.apply(&[partial(&["Hello"], &["world"])]);
        assert_eq!(state.tentative_text(), "Hello world");
        let events = state.apply(&[partial(&["Fresh"], &[])]);
        assert_eq!(events, vec![transcript("", "Fresh")]);
        assert_eq!(state.tentative_text(), "Fresh");
    }

    #[test]
    fn open_and_tail_preserve_join_flags() {
        let mut state = TranscriptState::new();
        let events = state.apply(&[partial_join(&[("Hello", false)], &[(",", true), ("world", false)])]);
        assert_eq!(events, vec![transcript("", "Hello, world")]);
        assert_eq!(state.tentative_words.len(), 3);
        assert_eq!(
            state.tentative_text(),
            "Hello, world",
            "the comma keeps its no-space join flag inside tentative text"
        );
    }

    #[test]
    fn boundary_join_flag_and_first_word_spacing() {
        let mut state = TranscriptState::new();
        let events = state.apply(&[commit_join(&[("你好", false), ("，", true)])]);
        assert_eq!(events, vec![transcript("你好，", "")]);

        state.apply(&[partial_join(&[("世界", true)], &[])]);
        assert_eq!(state.tentative_text(), "世界");
        let finish = state.finish_events(&[]);
        assert_eq!(finish.final_text.as_deref(), Some("你好，世界"));

        // A first committed word with join true still has no leading space.
        let mut joined = TranscriptState::new();
        assert_eq!(
            joined.apply(&[commit_join(&[("first", true)])]),
            vec![transcript("first", "")]
        );
        // A first committed word with join false also has no leading space.
        let mut unjoined = TranscriptState::new();
        assert_eq!(
            unjoined.apply(&[commit_join(&[("first", false)])]),
            vec![transcript("first", "")]
        );
    }

    #[test]
    fn non_latin_join_across_commit_and_tentative() {
        let mut state = TranscriptState::new();
        state.apply(&[commit_join(&[("你", false), ("好", true)])]);
        state.apply(&[partial_join(&[("世", true)], &[("界", true)])]);
        assert_eq!(state.committed_text(), "你好");
        assert_eq!(state.tentative_text(), "世界");
        assert_eq!(state.combined_text(), "你好世界");

        // Unjoined CJK words still get the normal word separator.
        let mut spaced = TranscriptState::new();
        spaced.apply(&[commit_join(&[("你好", false)])]);
        spaced.apply(&[partial_join(&[("世界", false)], &[])]);
        assert_eq!(spaced.combined_text(), "你好 世界");
    }

    #[test]
    fn unicode_text_is_unchanged() {
        let mut state = TranscriptState::new();
        state.apply(&[commit(&["café", "naïve", "日本語"])]);
        assert_eq!(state.committed_text(), "café naïve 日本語");
    }

    #[test]
    fn committed_then_tentative_join_flag_controls_space() {
        let mut state = TranscriptState::new();
        state.apply(&[commit(&["Hello,"])]);
        state.apply(&[partial_join(&[("!", true)], &[])]);
        // join:true attaches punctuation directly to the committed word.
        assert_eq!(state.tentative_text(), "!");
        let finish = state.finish_events(&[]);
        assert_eq!(finish.final_text.as_deref(), Some("Hello,!"));

        let mut spaced = TranscriptState::new();
        spaced.apply(&[commit(&["Hello,"])]);
        spaced.apply(&[partial_join(&[("world", false)], &[])]);
        assert_eq!(spaced.finish_events(&[]).final_text.as_deref(), Some("Hello, world"));
    }

    #[test]
    fn replace_rewrites_all_committed_words_and_later_commits_append() {
        let mut state = TranscriptState::new();
        state.apply(&[commit(&["Hello,"]), commit(&["world"])]);
        let events = state.apply(&[TinyEvent::Replace {
            words: vec![word("Good", false), word("morning", false)],
        }]);
        assert_eq!(events, vec![transcript("Good morning", "")]);
        state.apply(&[commit(&["again"])]);
        assert_eq!(state.committed_text(), "Good morning again");
    }

    #[test]
    fn empty_replace_clears_committed_without_panic() {
        let mut state = TranscriptState::new();
        state.apply(&[commit(&["Hello,"])]);
        let events = state.apply(&[TinyEvent::Replace { words: vec![] }]);
        assert_eq!(events, vec![transcript("", "")]);
        assert_eq!(state.committed_text(), "");
        assert_eq!(state.finish_events(&[]).final_text, None);
    }

    #[test]
    fn eou_threshold_is_strictly_greater_than_half() {
        let mut state = TranscriptState::new();
        assert!(state.apply(&[eou(0.49)]).is_empty());
        assert!(state.apply(&[eou(0.50)]).is_empty());
        assert!(state.apply(&[eou(0.5)]).is_empty());
        assert_eq!(
            state.apply(&[eou(0.51)]),
            vec![CoreEvent::TurnEnded { p: 0.51 }]
        );
        assert!(state.apply(&[eou(f32::NAN)]).is_empty());
        assert!(state.apply(&[eou(-0.0)]).is_empty());
        assert!(state.apply(&[eou(0.0)]).is_empty());
    }

    #[test]
    fn eou_mixed_with_transcript_keeps_order() {
        let mut state = TranscriptState::new();
        let events = state.apply(&[
            commit(&["Hello,"]),
            eou(0.49),
            eou(0.51),
            partial_join(&[("more", false)], &[]),
        ]);
        assert_eq!(
            events,
            vec![
                transcript("Hello,", ""),
                CoreEvent::TurnEnded { p: 0.51 },
                transcript("Hello,", "more"),
            ]
        );
    }

    #[test]
    fn finish_with_no_words_is_none_and_not_an_error() {
        let mut state = TranscriptState::new();
        let finish = state.finish_events(&[]);
        assert_eq!(finish.events, vec![]);
        assert_eq!(finish.final_text, None);

        // A trailing empty partial also stays silent.
        let finish = state.finish_events(&[partial(&[], &[])]);
        assert_eq!(finish.events, vec![transcript("", "")]);
        assert_eq!(finish.final_text, None);
    }

    #[test]
    fn finish_folds_remaining_partial_once() {
        let mut state = TranscriptState::new();
        state.apply(&[commit(&["Hello,"])]);
        state.apply(&[partial(&["world"], &[])]);
        let finish = state.finish_events(&[]);
        assert_eq!(
            finish.events,
            vec![transcript("Hello, world", "")]
        );
        assert_eq!(finish.final_text.as_deref(), Some("Hello, world"));
        assert_eq!(state.tentative_text(), "");
        assert_eq!(state.committed_text(), "Hello, world");
    }

    #[test]
    fn finish_accepts_tinyasr_final_commit_and_empty_partial() {
        let mut state = TranscriptState::new();
        state.apply(&[partial(&["Hello,"], &["world"])]);
        let finish = state.finish_events(&[commit(&["Hello,", "world"]), partial(&[], &[])]);
        assert_eq!(
            finish.events,
            vec![
                transcript("Hello, world", ""),
                transcript("Hello, world", ""),
            ]
        );
        assert_eq!(finish.final_text.as_deref(), Some("Hello, world"));
    }

    #[test]
    fn finish_with_partial_and_no_committed_yields_final_text() {
        let mut state = TranscriptState::new();
        state.apply(&[partial(&["only", "partial"], &[])]);
        let finish = state.finish_events(&[]);
        assert_eq!(finish.final_text.as_deref(), Some("only partial"));
    }

    #[test]
    fn empty_word_texts_do_not_create_spaces() {
        let mut state = TranscriptState::new();
        state.apply(&[TinyEvent::Commit {
            words: vec![word("", false), word("Hello", false), word("", false), word(",", true)],
        }]);
        assert_eq!(state.committed_text(), "Hello,");
    }
}
