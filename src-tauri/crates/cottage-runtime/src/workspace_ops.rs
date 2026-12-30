//! Pi's six file-operation seams, answered by one workspace descriptor.

use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};
use std::sync::Arc;

use async_trait::async_trait;
use cottage_security::{Metadata, WorkspaceFs};
use pi_coding_agent::tools::{
    resolve_to_cwd, EditOperations, FindGlobOptions, FindOperations, GrepOperations, LsEntry,
    LsOperations, ReadOperations, WriteOperations,
};
use unicode_normalization::UnicodeNormalization;

use crate::find;
use crate::{is_root_relative, to_io};

/// The most a single read may return.
///
/// The remote protocol caps one frame at 64 MiB, so a larger file could not be
/// delivered anyway. The cap is checked against the opened descriptor's metadata
/// and again against a bounded read, so an oversized file is refused instead of
/// being loaded into memory first.
pub const MAX_READ_BYTES: u64 = 64 * 1024 * 1024;

/// How many bytes the image sniffer needs, matching Pi's own `IMAGE_SNIFF_BYTES`.
const IMAGE_SNIFF_BYTES: usize = 4100;

/// The narrow no-break space macOS writes before `AM`/`PM` in a screenshot name.
const NARROW_NO_BREAK_SPACE: char = '\u{202F}';

/// Pi's operation seams, all answered by one workspace root.
///
/// One handle is shared by read, write, edit, ls, find and grep, so every tool
/// sees the same descriptor and the same root.
pub struct WorkspaceOperations {
    fs: Arc<WorkspaceFs>,
}

impl WorkspaceOperations {
    pub fn new(fs: Arc<WorkspaceFs>) -> Self {
        Self { fs }
    }

    pub fn fs(&self) -> &Arc<WorkspaceFs> {
        &self.fs
    }

    /// The workspace-relative form of a path Pi supplied.
    ///
    /// Pi hands an absolute path built from the session's working directory, so
    /// an absolute path that does not start at the root is refused here, before
    /// any system call. A relative path is passed through: `WorkspaceFs` rejects
    /// `..`, absolute components, and empty paths itself.
    fn relative(&self, path: &Path) -> io::Result<PathBuf> {
        if !path.is_absolute() {
            return Ok(path.to_path_buf());
        }
        path.strip_prefix(self.fs.root())
            .map(Path::to_path_buf)
            .map_err(|_| {
                io::Error::new(
                    io::ErrorKind::PermissionDenied,
                    format!("path '{}' is outside the session workspace", path.display()),
                )
            })
    }

    /// The first candidate that exists in the workspace, probed by descriptor.
    async fn first_present(&self, candidates: &[PathBuf]) -> Option<PathBuf> {
        let mut probes = Vec::with_capacity(candidates.len());
        for candidate in candidates {
            if let Ok(relative) = self.relative(candidate) {
                probes.push((candidate.clone(), relative));
            }
        }
        if probes.is_empty() {
            return None;
        }
        let fs = self.fs.clone();
        run(fs, move |fs| {
            Ok(probes
                .into_iter()
                .find(|(_, relative)| metadata_of(fs, relative).is_ok())
                .map(|(candidate, _)| candidate))
        })
        .await
        .ok()
        .flatten()
    }
}

/// Runs a descriptor call off the async runtime's thread.
///
/// `WorkspaceFs` is synchronous and every call may touch the disk, so each one
/// runs on a blocking thread with its own clone of the root handle. A panic in
/// the task becomes an ordinary I/O error rather than a poisoned runtime.
async fn run<T, F>(fs: Arc<WorkspaceFs>, work: F) -> io::Result<T>
where
    T: Send + 'static,
    F: FnOnce(&WorkspaceFs) -> io::Result<T> + Send + 'static,
{
    tokio::task::spawn_blocking(move || work(&fs))
        .await
        .map_err(|error| io::Error::other(format!("workspace task failed: {error}")))?
}

/// Metadata for a workspace-relative path, with the root described directly.
fn metadata_of(fs: &WorkspaceFs, relative: &Path) -> io::Result<Metadata> {
    if is_root_relative(relative) {
        return Ok(Metadata {
            is_file: false,
            is_dir: true,
            is_symlink: false,
            len: 0,
        });
    }
    fs.metadata(relative).map_err(to_io)
}

/// Reads one descriptor to the end, refusing a file over [`MAX_READ_BYTES`].
///
/// The `File` is the one `WorkspaceFs` opened by descriptor; this function never
/// opens a path.
fn read_capped(mut file: std::fs::File) -> io::Result<Vec<u8>> {
    let len = file.metadata()?.len();
    if len > MAX_READ_BYTES {
        return Err(too_large(len));
    }
    let mut bytes = Vec::with_capacity(len as usize);
    // The read is bounded too: metadata is only a hint for a special file.
    Read::by_ref(&mut file)
        .take(MAX_READ_BYTES + 1)
        .read_to_end(&mut bytes)?;
    if bytes.len() as u64 > MAX_READ_BYTES {
        return Err(too_large(bytes.len() as u64));
    }
    Ok(bytes)
}

fn too_large(len: u64) -> io::Error {
    io::Error::other(format!(
        "file is {len} bytes, above the {MAX_READ_BYTES}-byte workspace read cap"
    ))
}

fn read_string(file: std::fs::File) -> io::Result<String> {
    Ok(String::from_utf8_lossy(&read_capped(file)?).into_owned())
}

fn read_dir(fs: &WorkspaceFs, relative: &Path) -> io::Result<Vec<LsEntry>> {
    // `WorkspaceFs` lists the root through `.`, since an empty path is not a
    // path to it.
    let relative = if is_root_relative(relative) {
        Path::new(".")
    } else {
        relative
    };
    let entries = fs.read_dir(relative).map_err(to_io)?;
    Ok(entries
        .into_iter()
        .map(|entry| LsEntry {
            name: entry.name.to_string_lossy().into_owned(),
            // A link is reported as a link, never as the directory it names:
            // the adapter could not open it, so claiming it is a directory
            // would invite the model into a path every later read refuses.
            is_dir: entry.is_dir && !entry.is_symlink,
            is_symlink: entry.is_symlink,
        })
        .collect())
}

#[async_trait]
impl ReadOperations for WorkspaceOperations {
    async fn read_file(&self, path: &Path) -> io::Result<Vec<u8>> {
        let relative = self.relative(path)?;
        run(self.fs.clone(), move |fs| {
            read_capped(fs.open_read(&relative).map_err(to_io)?)
        })
        .await
    }

    async fn access(&self, path: &Path) -> io::Result<()> {
        let relative = self.relative(path)?;
        run(self.fs.clone(), move |fs| {
            fs.open_read(&relative).map_err(to_io).map(drop)
        })
        .await
    }

    async fn detect_image_mime_type(&self, path: &Path) -> io::Result<Option<String>> {
        let relative = self.relative(path)?;
        run(self.fs.clone(), move |fs| {
            let mut file = fs.open_read(&relative).map_err(to_io)?;
            let mut buffer = vec![0u8; IMAGE_SNIFF_BYTES];
            let mut filled = 0;
            while filled < buffer.len() {
                let read = file.read(&mut buffer[filled..])?;
                if read == 0 {
                    break;
                }
                filled += read;
            }
            Ok(
                pi_coding_agent::tools::detect_supported_image_mime_type(&buffer[..filled])
                    .map(str::to_string),
            )
        })
        .await
    }

    async fn resolve_read_path(&self, path: &str, cwd: &Path) -> PathBuf {
        let resolved = resolve_to_cwd(path, cwd);
        let mut candidates = Vec::with_capacity(5);
        candidates.push(resolved.clone());
        candidates.extend(read_variants(&resolved));
        self.first_present(&candidates).await.unwrap_or(resolved)
    }
}

/// The names macOS may have given the same file, after the exact name.
///
/// This mirrors Pi's own resolver: a narrow no-break space before `AM`/`PM`,
/// decomposed Unicode, and a curly apostrophe. Pi's helper is private, so the
/// variants are rebuilt here against the same probe.
fn read_variants(resolved: &Path) -> Vec<PathBuf> {
    let text = resolved.to_string_lossy().into_owned();
    let decomposed: String = text.nfd().collect();
    let variants = [
        am_pm_variant(&text),
        decomposed.clone(),
        text.replace('\'', "\u{2019}"),
        decomposed.replace('\'', "\u{2019}"),
    ];
    variants
        .into_iter()
        .filter(|variant| variant != &text)
        .map(PathBuf::from)
        .collect()
}

/// `path` with a narrow no-break space before every `AM.` or `PM.` marker.
fn am_pm_variant(path: &str) -> String {
    let mut out = String::with_capacity(path.len());
    let mut rest = path;
    while let Some(at) = rest.find(' ') {
        let after = &rest[at + 1..];
        let marker = after.get(..3).map(str::to_ascii_uppercase);
        out.push_str(&rest[..at]);
        if matches!(marker.as_deref(), Some("AM." | "PM.")) {
            out.push(NARROW_NO_BREAK_SPACE);
        } else {
            out.push(' ');
        }
        rest = after;
    }
    out.push_str(rest);
    out
}

#[async_trait]
impl WriteOperations for WorkspaceOperations {
    async fn write_file(&self, path: &Path, content: &str) -> io::Result<()> {
        let relative = self.relative(path)?;
        let content = content.to_owned();
        run(self.fs.clone(), move |fs| {
            let mut file = fs.open_write(&relative).map_err(to_io)?;
            file.write_all(content.as_bytes())
        })
        .await
    }

    async fn mkdir(&self, dir: &Path) -> io::Result<()> {
        let relative = self.relative(dir)?;
        // Pi asks for the parent of every written file, which is the root
        // itself for a top-level file.
        if is_root_relative(&relative) {
            return Ok(());
        }
        run(self.fs.clone(), move |fs| {
            fs.create_dir_all(&relative).map_err(to_io)
        })
        .await
    }
}

#[async_trait]
impl EditOperations for WorkspaceOperations {
    async fn read_file(&self, path: &Path) -> io::Result<Vec<u8>> {
        let relative = self.relative(path)?;
        run(self.fs.clone(), move |fs| {
            read_capped(fs.open_read(&relative).map_err(to_io)?)
        })
        .await
    }

    async fn write_file(&self, path: &Path, content: &str) -> io::Result<()> {
        WriteOperations::write_file(self, path, content).await
    }

    async fn access(&self, path: &Path) -> io::Result<()> {
        let relative = self.relative(path)?;
        // Read-write without truncation: a read-only file fails here, before the
        // read, rather than at `write_file` with a bare errno.
        run(self.fs.clone(), move |fs| {
            fs.open_read_write(&relative).map_err(to_io).map(drop)
        })
        .await
    }
}

#[async_trait]
impl LsOperations for WorkspaceOperations {
    async fn exists(&self, path: &Path) -> bool {
        let Ok(relative) = self.relative(path) else {
            return false;
        };
        run(self.fs.clone(), move |fs| {
            Ok(metadata_of(fs, &relative).is_ok())
        })
        .await
        .unwrap_or(false)
    }

    async fn is_directory(&self, path: &Path) -> io::Result<bool> {
        let relative = self.relative(path)?;
        run(self.fs.clone(), move |fs| {
            Ok(metadata_of(fs, &relative)?.is_dir)
        })
        .await
    }

    async fn read_dir(&self, path: &Path) -> io::Result<Vec<LsEntry>> {
        let relative = self.relative(path)?;
        run(self.fs.clone(), move |fs| read_dir(fs, &relative)).await
    }
}

#[async_trait]
impl FindOperations for WorkspaceOperations {
    async fn exists(&self, path: &Path) -> bool {
        LsOperations::exists(self, path).await
    }

    async fn glob(
        &self,
        pattern: &str,
        search_path: &Path,
        options: &FindGlobOptions,
    ) -> io::Result<Vec<String>> {
        let root = self.relative(search_path)?;
        let pattern = pattern.to_owned();
        let options = options.clone();
        run(self.fs.clone(), move |fs| {
            find::glob(fs, &pattern, &root, &options)
        })
        .await
    }
}

#[async_trait]
impl GrepOperations for WorkspaceOperations {
    async fn is_directory(&self, path: &Path) -> io::Result<bool> {
        LsOperations::is_directory(self, path).await
    }

    async fn read_file(&self, path: &Path) -> io::Result<String> {
        let relative = self.relative(path)?;
        run(self.fs.clone(), move |fs| {
            read_string(fs.open_read(&relative).map_err(to_io)?)
        })
        .await
    }

    fn read_file_sync(&self, path: &Path) -> io::Result<Vec<u8>> {
        // Pi calls this from its blocking search loop, with no runtime to hop
        // onto. The descriptor open and the bounded read are the same ones the
        // async methods use.
        let relative = self.relative(path)?;
        read_capped(self.fs.open_read(&relative).map_err(to_io)?)
    }

    fn is_file_sync(&self, path: &Path) -> io::Result<bool> {
        let relative = self.relative(path)?;
        if is_root_relative(&relative) {
            return Ok(false);
        }
        Ok(self.fs.metadata(&relative).map_err(to_io)?.is_file)
    }

    fn contains(&self, path: &Path) -> bool {
        let Ok(relative) = self.relative(path) else {
            return false;
        };
        // Answering from the descriptor proves where the path lands: every
        // component is opened with `O_NOFOLLOW`, so a symlink anywhere on the
        // way fails the probe. A lexical prefix test would pass a swapped link,
        // and a path that no longer exists is not contained.
        metadata_of(&self.fs, &relative)
            .map(|metadata| !metadata.is_symlink)
            .unwrap_or(false)
    }
}
