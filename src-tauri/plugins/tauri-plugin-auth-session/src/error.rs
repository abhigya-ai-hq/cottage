//! Stable failure codes shared by every platform and by the renderer.

/// Why an auth surface was not opened.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum OpenError {
    /// The URL failed validation. Nothing was opened.
    InvalidUrl,
    /// This platform has no native auth surface, or the native plugin did not
    /// register. The caller uses the system browser.
    Unsupported,
    /// The native surface exists but refused to open, or the window is gone.
    Unavailable,
}

impl OpenError {
    /// The wire code the renderer maps. Only `unsupported` permits a fallback.
    #[must_use]
    pub const fn code(self) -> &'static str {
        match self {
            Self::InvalidUrl => "invalid-url",
            Self::Unsupported => "unsupported",
            Self::Unavailable => "unavailable",
        }
    }
}

impl std::fmt::Display for OpenError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str(self.code())
    }
}
