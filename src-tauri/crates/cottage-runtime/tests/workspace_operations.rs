//! Pi's six file tools, answered by one workspace descriptor.

#![cfg(unix)]

use std::io;
use std::os::unix::fs::symlink;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use cottage_runtime::{WorkspaceOperations, MAX_READ_BYTES};
use cottage_security::WorkspaceFs;
use pi_coding_agent::tools::{
    EditOperations, FindGlobOptions, FindOperations, GrepOperations, LsOperations, ReadOperations,
    WriteOperations,
};

/// A workspace opened at its canonical path.
///
/// `WorkspaceFs` canonicalizes the root, and Pi's working directory is
/// canonical too, so the tests build their absolute paths from the same form.
fn workspace() -> (tempfile::TempDir, PathBuf, Arc<WorkspaceOperations>) {
    let directory = tempfile::tempdir().expect("workspace");
    let root = std::fs::canonicalize(directory.path()).expect("canonical root");
    let fs = Arc::new(WorkspaceFs::open(&root).expect("open workspace"));
    (directory, root, Arc::new(WorkspaceOperations::new(fs)))
}

fn write(path: &Path, contents: &[u8]) {
    std::fs::write(path, contents).expect("write fixture");
}

fn ignored() -> FindGlobOptions {
    FindGlobOptions {
        ignore: ["**/node_modules/**".to_string(), "**/.git/**".to_string()].to_vec(),
        limit: 100,
    }
}

#[tokio::test]
async fn read_returns_the_bytes_inside_the_root() {
    let (_directory, root, operations) = workspace();
    write(&root.join("note.txt"), b"hello workspace");

    let absolute = ReadOperations::read_file(&*operations, &root.join("note.txt"))
        .await
        .expect("absolute read");
    assert_eq!(absolute, b"hello workspace");

    let relative = ReadOperations::read_file(&*operations, Path::new("note.txt"))
        .await
        .expect("relative read");
    assert_eq!(relative, b"hello workspace");

    ReadOperations::access(&*operations, &root.join("note.txt"))
        .await
        .expect("access");
}

#[tokio::test]
async fn read_outside_the_root_is_refused_without_touching_the_file() {
    let (_directory, _root, operations) = workspace();
    let outside = tempfile::tempdir().expect("outside");
    let secret = outside.path().join("secret.txt");
    write(&secret, b"outside-secret");

    let error = ReadOperations::read_file(&*operations, &secret)
        .await
        .expect_err("outside read");
    assert_eq!(error.kind(), io::ErrorKind::PermissionDenied);
    assert!(
        ReadOperations::access(&*operations, &secret).await.is_err(),
        "access must refuse the same path"
    );
    assert_eq!(
        std::fs::read(&secret).expect("outside file"),
        b"outside-secret",
        "the refused read must not alter the file"
    );
}

#[tokio::test]
async fn write_creates_a_file_once_the_parent_exists() {
    let (_directory, root, operations) = workspace();
    let note = root.join("note.txt");

    // Pi asks for the file's parent first, which is the root for a top-level
    // file.
    WriteOperations::mkdir(&*operations, &root)
        .await
        .expect("mkdir root");
    WriteOperations::write_file(&*operations, &note, "hello")
        .await
        .expect("write");
    assert_eq!(std::fs::read(&note).expect("read back"), b"hello");

    let nested = root.join("nested/note.txt");
    let error = WriteOperations::write_file(&*operations, &nested, "nested")
        .await
        .expect_err("missing parent");
    assert_eq!(error.kind(), io::ErrorKind::NotFound);

    WriteOperations::mkdir(&*operations, &root.join("nested"))
        .await
        .expect("mkdir nested");
    WriteOperations::write_file(&*operations, &nested, "nested")
        .await
        .expect("write nested");
    assert_eq!(std::fs::read(&nested).expect("read back"), b"nested");

    // A write truncates rather than appends.
    WriteOperations::write_file(&*operations, &note, "tiny")
        .await
        .expect("rewrite");
    assert_eq!(std::fs::read(&note).expect("read back"), b"tiny");
}

#[tokio::test]
async fn edit_reads_then_writes_the_same_file() {
    let (_directory, root, operations) = workspace();
    let note = root.join("note.txt");
    write(&note, b"one two");

    EditOperations::access(&*operations, &note)
        .await
        .expect("access");
    let bytes = EditOperations::read_file(&*operations, &note)
        .await
        .expect("read");
    let text = String::from_utf8(bytes)
        .expect("utf8")
        .replace("two", "three");
    EditOperations::write_file(&*operations, &note, &text)
        .await
        .expect("write");

    let read_back = ReadOperations::read_file(&*operations, &note)
        .await
        .expect("read back");
    assert_eq!(read_back, b"one three");
}

#[tokio::test]
async fn ls_reports_names_and_kinds_without_following_a_link() {
    let (_directory, root, operations) = workspace();
    let outside = tempfile::tempdir().expect("outside");
    let secret = outside.path().join("secret.txt");
    write(&secret, b"outside-secret");

    std::fs::create_dir(root.join("folder")).expect("folder");
    write(&root.join("a.txt"), b"a");
    symlink(&secret, root.join("link.txt")).expect("symlink");

    assert!(LsOperations::exists(&*operations, &root).await);
    assert!(LsOperations::is_directory(&*operations, &root)
        .await
        .expect("root is a directory"));

    let entries = LsOperations::read_dir(&*operations, &root)
        .await
        .expect("read_dir");
    let names: Vec<&str> = entries.iter().map(|entry| entry.name.as_str()).collect();
    assert_eq!(names, ["a.txt", "folder", "link.txt"]);

    let folder = entries.iter().find(|entry| entry.name == "folder").unwrap();
    assert!(folder.is_dir);
    assert!(!folder.is_symlink);

    let link = entries
        .iter()
        .find(|entry| entry.name == "link.txt")
        .unwrap();
    assert!(link.is_symlink);
    assert!(!link.is_dir, "a link is never reported as its target");
}

#[tokio::test]
async fn find_returns_in_root_matches_within_the_limit() {
    let (_directory, root, operations) = workspace();
    let outside = tempfile::tempdir().expect("outside");
    let outside_file = outside.path().join("outside.md");
    write(&outside_file, b"outside");

    write(&root.join("a.md"), b"a");
    std::fs::create_dir(root.join("dir")).expect("dir");
    write(&root.join("dir/b.md"), b"b");
    write(&root.join("dir/c.txt"), b"c");
    std::fs::create_dir(root.join("node_modules")).expect("node_modules");
    write(&root.join("node_modules/skip.md"), b"skip");
    symlink(&outside_file, root.join("link.md")).expect("symlink");

    let found = FindOperations::glob(&*operations, "*.md", &root, &ignored())
        .await
        .expect("glob");
    assert!(found.contains(&"a.md".to_string()), "{found:?}");
    assert!(found.contains(&"dir/b.md".to_string()), "{found:?}");
    assert!(
        !found.iter().any(|path| path.contains("node_modules")),
        "ignored folders are left out: {found:?}"
    );
    assert!(
        !found.contains(&"link.md".to_string()),
        "a link outside the root is never reported: {found:?}"
    );
    for path in &found {
        assert!(!path.starts_with('/'), "results are relative: {found:?}");
        assert!(!path.contains(".."), "results stay inside: {found:?}");
    }

    // A subfolder search returns paths from that subfolder.
    let nested = FindOperations::glob(&*operations, "*.txt", &root.join("dir"), &ignored())
        .await
        .expect("nested glob");
    assert_eq!(nested, ["c.txt"]);

    // The limit is a hard stop.
    let mut options = ignored();
    options.limit = 1;
    let limited = FindOperations::glob(&*operations, "**/*.md", &root, &options)
        .await
        .expect("limited glob");
    assert_eq!(limited.len(), 1);
}

#[tokio::test]
async fn find_and_read_skip_sensitive_files_inside_a_workspace() {
    let (_directory, root, operations) = workspace();
    std::fs::create_dir_all(root.join(".ssh")).expect("ssh dir");
    write(&root.join(".ssh/id_rsa"), b"secret");
    write(&root.join(".env"), b"TOKEN=secret");
    write(&root.join("notes.txt"), b"hello");

    let found = FindOperations::glob(&*operations, "**/*", &root, &ignored())
        .await
        .expect("glob");
    assert_eq!(found, ["notes.txt"]);
    assert!(ReadOperations::read_file(&*operations, &root.join(".env"))
        .await
        .is_err());
    assert!(
        GrepOperations::read_file(&*operations, &root.join(".ssh/id_rsa"))
            .await
            .is_err()
    );
}

#[tokio::test]
async fn grep_reads_and_answers_containment_from_the_descriptor() {
    let (_directory, root, operations) = workspace();
    let outside = tempfile::tempdir().expect("outside");
    let secret = outside.path().join("secret.txt");
    write(&secret, b"outside-secret");

    write(&root.join("a.txt"), b"alpha");
    let file = root.join("a.txt");

    assert_eq!(
        GrepOperations::read_file_sync(&*operations, &file).expect("sync read"),
        b"alpha"
    );
    assert_eq!(
        GrepOperations::read_file(&*operations, &file)
            .await
            .expect("async read"),
        "alpha"
    );
    assert!(GrepOperations::is_file_sync(&*operations, &file).expect("is_file"));
    assert!(GrepOperations::is_directory(&*operations, &root)
        .await
        .expect("is_directory"));

    assert!(GrepOperations::contains(&*operations, &file));
    assert!(GrepOperations::contains(&*operations, &root));
    assert!(!GrepOperations::contains(&*operations, &secret));
    assert!(
        !GrepOperations::contains(&*operations, &root.join("missing.txt")),
        "a path that does not exist is not contained"
    );

    // Swap the file for a link to the outside between the walk and the read.
    let swapped = root.join("swapped.txt");
    write(&swapped, b"regular");
    assert!(GrepOperations::contains(&*operations, &swapped));
    std::fs::remove_file(&swapped).expect("remove");
    symlink(&secret, &swapped).expect("symlink");
    assert!(
        !GrepOperations::contains(&*operations, &swapped),
        "the link must fail containment even though its spelling is inside"
    );
}

#[tokio::test]
async fn a_link_inside_the_root_is_refused_by_every_operation_that_opens_it() {
    let (_directory, root, operations) = workspace();
    let outside = tempfile::tempdir().expect("outside");
    let secret = outside.path().join("secret.txt");
    write(&secret, b"outside-secret");

    write(&root.join("real.txt"), b"inside");
    let link = root.join("link.txt");
    symlink(&secret, &link).expect("symlink");

    let error = ReadOperations::read_file(&*operations, &link)
        .await
        .expect_err("read");
    assert_eq!(error.kind(), io::ErrorKind::PermissionDenied);
    assert!(ReadOperations::access(&*operations, &link).await.is_err());
    assert!(ReadOperations::detect_image_mime_type(&*operations, &link)
        .await
        .is_err());
    assert!(WriteOperations::write_file(&*operations, &link, "no")
        .await
        .is_err());
    assert!(EditOperations::access(&*operations, &link).await.is_err());
    assert!(EditOperations::read_file(&*operations, &link)
        .await
        .is_err());
    assert!(EditOperations::write_file(&*operations, &link, "no")
        .await
        .is_err());
    assert!(GrepOperations::read_file(&*operations, &link)
        .await
        .is_err());
    assert!(GrepOperations::read_file_sync(&*operations, &link).is_err());
    assert!(!GrepOperations::is_file_sync(&*operations, &link).expect("is_file"));

    let entries = LsOperations::read_dir(&*operations, &root)
        .await
        .expect("read_dir");
    let entry = entries
        .iter()
        .find(|entry| entry.name == "link.txt")
        .unwrap();
    assert!(entry.is_symlink);
    assert!(!entry.is_dir);

    assert_eq!(
        std::fs::read(&secret).expect("outside file"),
        b"outside-secret",
        "no refused write may reach the link's target"
    );

    // A link to a file inside the root is refused too: the descriptor never
    // follows one, so the tool could not open what the link names.
    let inside_link = root.join("inside-link.txt");
    symlink(root.join("real.txt"), &inside_link).expect("inside symlink");
    assert!(ReadOperations::read_file(&*operations, &inside_link)
        .await
        .is_err());
}

#[tokio::test]
async fn path_mapping_refuses_every_escape() {
    let (_directory, root, operations) = workspace();
    let outside = tempfile::tempdir().expect("outside");
    let secret = outside.path().join("secret.txt");
    write(&secret, b"outside-secret");
    write(&root.join("a.txt"), b"a");

    // Absolute inside the root and a bare relative path both read.
    assert!(ReadOperations::read_file(&*operations, &root.join("a.txt"))
        .await
        .is_ok());
    assert!(ReadOperations::read_file(&*operations, Path::new("a.txt"))
        .await
        .is_ok());

    // `..` through an absolute path is a shape the descriptor refuses.
    let escape = root.join("..").join("escape.txt");
    let error = ReadOperations::read_file(&*operations, &escape)
        .await
        .expect_err("parent escape");
    assert_eq!(error.kind(), io::ErrorKind::PermissionDenied);

    // A bare relative escape is refused the same way.
    let error = ReadOperations::read_file(&*operations, Path::new("../escape.txt"))
        .await
        .expect_err("relative escape");
    assert_eq!(error.kind(), io::ErrorKind::PermissionDenied);

    // An absolute path outside the root never reaches a system call.
    let error = ReadOperations::read_file(&*operations, &secret)
        .await
        .expect_err("absolute outside");
    assert_eq!(error.kind(), io::ErrorKind::PermissionDenied);
    assert!(!LsOperations::exists(&*operations, &secret).await);
    assert!(!LsOperations::exists(&*operations, Path::new("../escape.txt")).await);
}

#[tokio::test]
async fn read_refuses_a_file_over_the_cap_without_loading_it() {
    let (_directory, root, operations) = workspace();
    let big = root.join("big.bin");
    let file = std::fs::File::create(&big).expect("create");
    // Sparse, so the test does not write 64 MiB.
    file.set_len(MAX_READ_BYTES + 1).expect("set_len");
    drop(file);

    let error = ReadOperations::read_file(&*operations, &big)
        .await
        .expect_err("oversized read");
    assert_eq!(error.kind(), io::ErrorKind::Other);
    assert!(
        error.to_string().contains("workspace read cap"),
        "the error names the cap: {error}"
    );
}

#[tokio::test]
async fn image_sniffing_reads_the_descriptor() {
    let (_directory, root, operations) = workspace();
    let mut png = vec![0x89, b'P', b'N', b'G', 0x0d, 0x0a, 0x1a, 0x0a];
    png.extend_from_slice(&13u32.to_be_bytes());
    png.extend_from_slice(b"IHDR");
    png.extend_from_slice(&[0u8; 13]);
    write(&root.join("image.png"), &png);
    write(&root.join("note.txt"), b"plain text");

    assert_eq!(
        ReadOperations::detect_image_mime_type(&*operations, &root.join("image.png"))
            .await
            .expect("sniff"),
        Some("image/png".to_string())
    );
    assert_eq!(
        ReadOperations::detect_image_mime_type(&*operations, &root.join("note.txt"))
            .await
            .expect("sniff text"),
        None
    );
}

#[tokio::test]
async fn edit_probe_refuses_a_read_only_file_before_the_read() {
    use std::os::unix::fs::PermissionsExt;

    let (_directory, root, operations) = workspace();
    let locked = root.join("locked.txt");
    write(&locked, b"keep me");
    std::fs::set_permissions(&locked, std::fs::Permissions::from_mode(0o444)).expect("read-only");

    let error = EditOperations::access(&*operations, &locked)
        .await
        .expect_err("read-only access");
    assert_eq!(error.kind(), io::ErrorKind::PermissionDenied);
    // The probe does not truncate or otherwise touch the file.
    assert_eq!(std::fs::read(&locked).expect("unchanged"), b"keep me");

    // A normal edit still succeeds, and its access probe precedes the read.
    let editable = root.join("editable.txt");
    write(&editable, b"before");
    EditOperations::access(&*operations, &editable)
        .await
        .expect("access");
    EditOperations::write_file(&*operations, &editable, "after")
        .await
        .expect("write");
    assert_eq!(std::fs::read(&editable).expect("edited"), b"after");
}

#[tokio::test]
async fn find_refuses_a_search_root_outside_the_workspace() {
    let (_directory, _root, operations) = workspace();
    let outside = tempfile::tempdir().expect("outside");
    write(&outside.path().join("secret.txt"), b"outside");

    let error = FindOperations::glob(&*operations, "**/*", outside.path(), &ignored())
        .await
        .expect_err("outside search root");
    assert_eq!(error.kind(), io::ErrorKind::PermissionDenied);
    assert!(!FindOperations::exists(&*operations, outside.path()).await);
}

#[tokio::test]
async fn find_refuses_a_symlinked_search_root() {
    let (_directory, root, operations) = workspace();
    let outside = tempfile::tempdir().expect("outside");
    write(&outside.path().join("secret.txt"), b"outside");
    symlink(outside.path(), root.join("linked-outside")).expect("symlink");

    let error = FindOperations::glob(
        &*operations,
        "**/*",
        &root.join("linked-outside"),
        &ignored(),
    )
    .await
    .expect_err("symlinked search root");
    assert_eq!(error.kind(), io::ErrorKind::NotADirectory);

    // Nothing is returned from the outside tree, and a walk of the workspace
    // does not surface the link or anything behind it.
    let all = FindOperations::glob(&*operations, "**/*", Path::new("."), &ignored())
        .await
        .expect("workspace walk");
    assert!(
        all.iter().all(|entry| !entry.contains("secret")),
        "outside entry escaped the workspace: {all:?}"
    );
    assert!(
        all.iter().all(|entry| !entry.starts_with("linked-outside")),
        "symlink appeared in the listing: {all:?}"
    );

    // The marker is still only reachable outside, and the link itself is not a
    // directory the adapter will open.
    assert!(outside.path().join("secret.txt").exists());
    assert!(
        LsOperations::read_dir(&*operations, &root.join("linked-outside"))
            .await
            .is_err()
    );
}

#[tokio::test]
async fn grep_refuses_a_search_root_outside_the_workspace() {
    let (_directory, _root, operations) = workspace();
    let outside = tempfile::tempdir().expect("outside");
    let secret = outside.path().join("secret.txt");
    write(&secret, b"outside-secret");

    let error = GrepOperations::is_directory(&*operations, outside.path())
        .await
        .expect_err("outside search root");
    assert_eq!(error.kind(), io::ErrorKind::PermissionDenied);
    assert!(!GrepOperations::contains(&*operations, &secret));
    assert!(GrepOperations::read_file_sync(&*operations, &secret).is_err());
}

#[tokio::test]
async fn mkdir_refuses_a_parent_that_escapes_the_workspace() {
    let (_directory, root, operations) = workspace();
    let outside = tempfile::tempdir().expect("outside");
    let escape = outside.path().join("created");

    let error = WriteOperations::mkdir(&*operations, &escape)
        .await
        .expect_err("outside mkdir");
    assert_eq!(error.kind(), io::ErrorKind::PermissionDenied);
    assert!(!escape.exists());

    // The lexical shape is refused too, so no `..` reaches a system call. The
    // name is unique so a leftover entry cannot mask a created directory.
    let escaped = format!("created-{}", std::process::id());
    let lexical = root.join("..").join(&escaped);
    let error = WriteOperations::mkdir(&*operations, &lexical)
        .await
        .expect_err("parent escape");
    assert_eq!(error.kind(), io::ErrorKind::PermissionDenied);
    assert!(!root.parent().expect("parent").join(&escaped).exists());
}

#[test]
fn attach_refuses_broad_roots_and_accepts_a_workspace() {
    use cottage_runtime::attach;
    use pi_coding_agent::tools::ToolsOptions;

    for root in [
        PathBuf::from("/"),
        cottage_security::account_home().expect("account home"),
    ] {
        let mut broad = ToolsOptions::default();
        assert!(attach(&mut broad, &root).is_err(), "{root:?}");
        assert!(broad.read.operations.is_none());
    }

    let (_directory, root, _operations) = workspace();
    let mut routed = ToolsOptions::default();
    attach(&mut routed, &root).expect("attach");
    assert!(routed.read.operations.is_some());
    assert!(routed.write.operations.is_some());
    assert!(routed.edit.operations.is_some());
    assert!(routed.ls.operations.is_some());
    assert!(routed.find.operations.is_some());
    assert!(routed.grep.operations.is_some());
}

#[test]
fn only_a_workspace_policy_refusal_is_tolerated() {
    use cottage_runtime::is_policy_refusal;
    use cottage_security::WorkspaceError;

    assert!(is_policy_refusal(&WorkspaceError::FilesystemRoot));
    assert!(is_policy_refusal(&WorkspaceError::HomeDirectory(
        PathBuf::from("/home/user")
    )));
    assert!(is_policy_refusal(&WorkspaceError::AboveHome {
        path: PathBuf::from("/home"),
        home: PathBuf::from("/home/user"),
    }));
    assert!(is_policy_refusal(&WorkspaceError::ForbiddenRoot(
        PathBuf::from("/etc")
    )));
    assert!(is_policy_refusal(&WorkspaceError::SensitivePath(
        PathBuf::from(".ssh/id_rsa")
    )));

    // A descriptor that cannot be opened, or a root that is the wrong shape,
    // must abort the session instead of falling back to unconfined tools.
    assert!(!is_policy_refusal(&WorkspaceError::NotADirectory(
        PathBuf::from("/workspace")
    )));
    assert!(!is_policy_refusal(&WorkspaceError::CannotResolve {
        path: PathBuf::from("/workspace"),
        source: io::Error::new(io::ErrorKind::NotFound, "gone"),
    }));
    assert!(!is_policy_refusal(&WorkspaceError::Io {
        path: PathBuf::from("file.txt"),
        source: io::Error::other("broken"),
    }));
}

#[test]
fn a_non_policy_open_failure_leaves_no_operations_attached() {
    use cottage_runtime::attach;
    use cottage_security::WorkspaceError;
    use pi_coding_agent::tools::ToolsOptions;

    // A path that does not exist is a `CannotResolve`: the caller treats it as
    // fatal, and nothing is attached, so Pi cannot silently use local tools.
    let directory = tempfile::tempdir().expect("workspace");
    let missing = directory.path().join("absent");
    let mut options = ToolsOptions::default();
    let error = attach(&mut options, &missing).expect_err("missing workspace");
    assert!(matches!(error, WorkspaceError::CannotResolve { .. }));
    assert!(options.read.operations.is_none());
    assert!(options.grep.operations.is_none());
}
