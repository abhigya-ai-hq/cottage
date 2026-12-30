//! Workspace-scoped `find`, with Pi's pattern and ignore semantics.
//!
//! The walk binds to the same rules Pi asks of fd: hidden files are found,
//! ignore files are respected, a pattern without `/` matches names and one with
//! `/` matches paths from the search folder at any depth, and a pattern without
//! capitals ignores case. Folders end with `/`.
//!
//! The walk itself reads directories by path because that is what the ignore
//! engine does; every candidate it produces is then re-checked through the
//! workspace descriptor, and one that is not a regular in-root entry is
//! dropped. A symlink is never reported: the adapter could not open it, and
//! reporting it would hand the model a path that every later read refuses.

use std::io;
use std::path::{Component, Path};

use cottage_security::WorkspaceFs;
use globset::{GlobBuilder, GlobMatcher, GlobSet, GlobSetBuilder};
use ignore::WalkBuilder;
use pi_coding_agent::tools::FindGlobOptions;

/// The custom ignore file Pi's `find` reads in each directory.
const IGNORE_FILE: &str = ".fdignore";

/// One search, rooted at a directory that must be inside the workspace.
///
/// `root` is workspace-relative. Results are relative to that root, with `/`
/// between their parts and a trailing `/` on folders, exactly as Pi expects.
pub(crate) fn glob(
    fs: &WorkspaceFs,
    pattern: &str,
    root: &Path,
    options: &FindGlobOptions,
) -> io::Result<Vec<String>> {
    let is_root = is_root(root);
    let absolute = if is_root {
        fs.root().to_path_buf()
    } else {
        let metadata = fs.metadata(root).map_err(super::to_io)?;
        if !metadata.is_dir {
            return Err(io::Error::new(
                io::ErrorKind::NotADirectory,
                format!("not a directory: {}", root.display()),
            ));
        }
        fs.root().join(root)
    };

    let matcher = PatternMatcher::new(pattern)?;
    let skip = skip_set(&options.ignore)?;
    let mut builder = WalkBuilder::new(&absolute);
    builder
        .hidden(false)
        .follow_links(false)
        .require_git(inside_git_repository(fs, &absolute))
        .add_custom_ignore_filename(IGNORE_FILE)
        .sort_by_file_name(|left, right| left.cmp(right));
    let filter_root = absolute.clone();
    builder.filter_entry(move |entry| {
        if entry.file_name() == ".git" {
            return false;
        }
        if let Ok(relative_path) = entry.path().strip_prefix(&filter_root) {
            if cottage_security::is_sensitive_path(relative_path) {
                return false;
            }
        }
        let Some(relative) = relative_slash_path(entry.path(), &filter_root) else {
            return true;
        };
        let is_dir = entry.file_type().is_some_and(|kind| kind.is_dir());
        !(skip.is_match(&relative) || (is_dir && skip.is_match(format!("{relative}/"))))
    });

    let mut found = Vec::new();
    if options.limit == 0 {
        return Ok(found);
    }
    for entry in builder.build() {
        if found.len() >= options.limit {
            break;
        }
        // Entries that cannot be read are passed over.
        let Ok(entry) = entry else {
            continue;
        };
        if entry.depth() == 0 {
            continue;
        }
        let Ok(relative) = entry.path().strip_prefix(&absolute) else {
            continue;
        };
        let relative_slash = slash_path(relative);
        let workspace_relative = if is_root {
            relative.to_path_buf()
        } else {
            root.join(relative)
        };
        // The descriptor decides what is really there: a directory entry is
        // only a hint, and a link is answered as a link.
        let Ok(metadata) = fs.metadata(&workspace_relative) else {
            continue;
        };
        if metadata.is_symlink {
            continue;
        }
        if matcher.is_match(entry.path(), &relative_slash) {
            if metadata.is_dir {
                found.push(format!("{relative_slash}/"));
            } else {
                found.push(relative_slash);
            }
        }
    }
    Ok(found)
}

fn invalid_glob(error: globset::Error) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidInput, error.to_string())
}

fn skip_set(ignore: &[String]) -> io::Result<GlobSet> {
    let mut builder = GlobSetBuilder::new();
    for glob in ignore {
        builder.add(
            GlobBuilder::new(glob)
                .literal_separator(true)
                .build()
                .map_err(invalid_glob)?,
        );
    }
    builder.build().map_err(invalid_glob)
}

fn is_root(path: &Path) -> bool {
    path.components()
        .all(|component| matches!(component, Component::CurDir))
}

/// `path` relative to the walk root, with `/` between its parts.
fn relative_slash_path(path: &Path, root: &Path) -> Option<String> {
    Some(slash_path(path.strip_prefix(root).ok()?))
}

/// `path` with `/` between its parts.
fn slash_path(path: &Path) -> String {
    let parts: Vec<_> = path
        .components()
        .map(|part| part.as_os_str().to_string_lossy())
        .collect();
    parts.join("/")
}

/// Whether the search root or a folder above it holds a `.git`.
///
/// Only the part at or below the workspace root can be probed through the
/// descriptor; an ancestor above it is not reachable and does not count. The
/// result is passed to `require_git` exactly as Pi does.
fn inside_git_repository(fs: &WorkspaceFs, root: &Path) -> bool {
    root.ancestors().any(|dir| {
        let Ok(relative) = dir.strip_prefix(fs.root()) else {
            return false;
        };
        if is_root(relative) {
            fs.metadata(Path::new(".git")).is_ok()
        } else {
            fs.metadata(&relative.join(".git")).is_ok()
        }
    })
}

/// What a pattern is matched against.
enum Target {
    Name,
    PathFromRoot,
    AbsolutePath,
}

/// fd's matching of a glob, as Pi implements it.
struct PatternMatcher {
    glob: GlobMatcher,
    target: Target,
}

impl PatternMatcher {
    fn new(pattern: &str) -> io::Result<Self> {
        // `./` is the search folder.
        let pattern = pattern.strip_prefix("./").unwrap_or(pattern);
        let (glob, target) = if !pattern.contains('/') {
            (pattern.to_string(), Target::Name)
        } else if pattern.starts_with('/') || Path::new(pattern).is_absolute() {
            (pattern.to_string(), Target::AbsolutePath)
        } else if pattern.starts_with("**/") {
            (pattern.to_string(), Target::PathFromRoot)
        } else {
            // As Pi has fd do, a path pattern matches at any depth.
            (format!("**/{pattern}"), Target::PathFromRoot)
        };
        let glob = GlobBuilder::new(&glob)
            .literal_separator(true)
            // fd's smart case: a pattern without capitals ignores case.
            .case_insensitive(!pattern.chars().any(char::is_uppercase))
            .build()
            .map_err(invalid_glob)?;
        Ok(Self {
            glob: glob.compile_matcher(),
            target,
        })
    }

    fn is_match(&self, path: &Path, from_root: &str) -> bool {
        match self.target {
            Target::Name => path
                .file_name()
                .is_some_and(|name| self.glob.is_match(name)),
            Target::PathFromRoot => self.glob.is_match(from_root),
            Target::AbsolutePath => self.glob.is_match(path),
        }
    }
}
