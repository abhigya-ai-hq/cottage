//! Structured logging with a testable sink.
//!
//! Events carry fixed keys only: route, outcome, status, mode, stage, stream,
//! and duration. The request id is minted inside the sealed envelope and never
//! reaches the log. There is no prompt, token, header, or body field, and no
//! helper that can log one.

#[cfg(test)]
use std::sync::Mutex;

enum Sink {
    Stderr,
    #[cfg(test)]
    Capture(Mutex<Vec<String>>),
}

/// A logger the application and its tests share.
pub struct Logger {
    sink: Sink,
}

impl Logger {
    /// Write events to stderr.
    pub fn stderr() -> Self {
        Self { sink: Sink::Stderr }
    }

    /// Keep events in memory so a test can assert what was logged.
    #[cfg(test)]
    pub fn capture() -> Self {
        Self {
            sink: Sink::Capture(Mutex::new(Vec::new())),
        }
    }

    /// Record one event with its fields.
    pub fn event(&self, event: &str, fields: &[(&str, &str)]) {
        let mut line = String::with_capacity(64);
        line.push_str("event=");
        line.push_str(event);
        for (key, value) in fields {
            line.push(' ');
            line.push_str(key);
            line.push('=');
            line.push_str(value);
        }
        match &self.sink {
            Sink::Stderr => eprintln!("{line}"),
            #[cfg(test)]
            Sink::Capture(buffer) => {
                if let Ok(mut buffer) = buffer.lock() {
                    buffer.push(line);
                }
            }
        }
    }

    /// The captured lines, for tests.
    #[cfg(test)]
    pub fn captured(&self) -> Vec<String> {
        match &self.sink {
            Sink::Stderr => Vec::new(),
            Sink::Capture(buffer) => buffer
                .lock()
                .map(|buffer| buffer.clone())
                .unwrap_or_default(),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn captures_and_formats() {
        let logger = Logger::capture();
        logger.event("request", &[("status", "200"), ("frames", "3")]);
        let lines = logger.captured();
        assert_eq!(lines.len(), 1);
        assert!(lines[0].contains("event=request"));
        assert!(lines[0].contains("status=200"));
    }
}
