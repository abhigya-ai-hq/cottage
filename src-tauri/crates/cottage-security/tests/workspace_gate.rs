//! Descriptor-based workspace gate: no symlink escapes, no races.

#![cfg(unix)]

use std::ffi::OsStr;
use std::io::{Read, Write};
use std::os::unix::fs::symlink;
use std::path::Path;

use cottage_security::{account_home, WorkspaceError, WorkspaceFs};

fn write_file(path: &Path, contents: &[u8]) {
    let mut file = std::fs::File::create(path).expect("create fixture");
    file.write_all(contents).expect("write fixture");
}

fn read_to_string(mut file: impl Read) -> String {
    let mut contents = String::new();
    file.read_to_string(&mut contents).expect("read");
    contents
}

#[test]
fn open_write_read_and_list_inside_the_root() {
    let workspace = tempfile::tempdir().expect("workspace");
    let fs = WorkspaceFs::open(workspace.path()).expect("open workspace");

    fs.create_dir_all(Path::new("nested/deeper"))
        .expect("create directories");

    let mut file = fs
        .open_write(Path::new("nested/deeper/note.txt"))
        .expect("open for write");
    file.write_all(b"hello workspace").expect("write");
    drop(file);

    let file = fs
        .open_read(Path::new("nested/deeper/note.txt"))
        .expect("open for read");
    assert_eq!(read_to_string(file), "hello workspace");

    let metadata = fs
        .metadata(Path::new("nested/deeper/note.txt"))
        .expect("metadata");
    assert!(metadata.is_file);
    assert!(!metadata.is_dir);
    assert!(!metadata.is_symlink);
    assert_eq!(metadata.len, "hello workspace".len() as u64);

    let entries = fs.read_dir(Path::new("nested/deeper")).expect("read_dir");
    assert_eq!(entries.len(), 1);
    assert_eq!(entries[0].name, OsStr::new("note.txt"));
    assert!(entries[0].is_file);

    // Reopening for write truncates rather than appending.
    let mut file = fs
        .open_write(Path::new("nested/deeper/note.txt"))
        .expect("reopen");
    file.write_all(b"tiny").expect("write");
    drop(file);
    let file = fs
        .open_read(Path::new("nested/deeper/note.txt"))
        .expect("read");
    assert_eq!(read_to_string(file), "tiny");
}

#[test]
fn parent_escape_is_rejected() {
    let workspace = tempfile::tempdir().expect("workspace");
    let fs = WorkspaceFs::open(workspace.path()).expect("open workspace");

    assert!(fs.open_read(Path::new("../outside.txt")).is_err());
    assert!(fs
        .open_write(Path::new("nested/../../outside.txt"))
        .is_err());
    assert!(fs.create_dir_all(Path::new("../outside")).is_err());
    assert!(fs.metadata(Path::new("../")).is_err());
    assert!(fs.read_dir(Path::new("..")).is_err());
}

#[test]
fn absolute_paths_and_empty_paths_are_rejected() {
    let workspace = tempfile::tempdir().expect("workspace");
    let fs = WorkspaceFs::open(workspace.path()).expect("open workspace");

    assert!(fs.open_read(Path::new("/etc/passwd")).is_err());
    assert!(fs.open_write(Path::new("/tmp/cottage-escape")).is_err());
    assert!(fs.open_read(Path::new("")).is_err());
    assert!(fs.read_dir(Path::new("")).is_err());
}

#[test]
fn symlink_file_to_outside_is_rejected_and_not_truncated() {
    let workspace = tempfile::tempdir().expect("workspace");
    let outside = tempfile::tempdir().expect("outside");
    let secret = outside.path().join("secret.txt");
    write_file(&secret, b"outside-secret");

    let link = workspace.path().join("link.txt");
    symlink(&secret, &link).expect("symlink");

    let fs = WorkspaceFs::open(workspace.path()).expect("open workspace");

    let error = fs.open_read(Path::new("link.txt")).expect_err("read");
    assert!(
        !error.to_string().contains(&secret.display().to_string()),
        "error must not name the resolved outside path: {error}"
    );
    assert!(fs.open_write(Path::new("link.txt")).is_err());

    // The metadata call sees the link itself, not the target.
    let metadata = fs.metadata(Path::new("link.txt")).expect("metadata");
    assert!(metadata.is_symlink);
    assert!(!metadata.is_file);

    assert_eq!(
        std::fs::read(&secret).expect("outside file"),
        b"outside-secret"
    );
}

#[test]
fn symlink_directory_to_outside_is_rejected() {
    let workspace = tempfile::tempdir().expect("workspace");
    let outside = tempfile::tempdir().expect("outside");
    write_file(&outside.path().join("secret.txt"), b"outside-secret");
    symlink(outside.path(), workspace.path().join("linkdir")).expect("symlink");

    let fs = WorkspaceFs::open(workspace.path()).expect("open workspace");

    assert!(fs.open_read(Path::new("linkdir/secret.txt")).is_err());
    let error = fs
        .read_dir(Path::new("linkdir"))
        .expect_err("symlinked directory");
    assert!(
        !error.to_string().contains("secret.txt"),
        "error must not name the outside directory contents: {error}"
    );
    assert!(fs.create_dir_all(Path::new("linkdir/nested")).is_err());
}

#[test]
fn symlink_swap_returns_no_outside_bytes() {
    let parent = tempfile::tempdir().expect("parent");
    let workspace = parent.path().join("workspace");
    let outside = parent.path().join("outside");
    std::fs::create_dir(&workspace).expect("workspace dir");
    std::fs::create_dir(&outside).expect("outside dir");
    write_file(&workspace.join("inside.txt"), b"inside-bytes");
    write_file(&outside.join("outside.txt"), b"outside-bytes");

    let fs = WorkspaceFs::open(&workspace).expect("open workspace");
    let link = workspace.join("link.txt");

    // Any symlink in the path is refused, even one that points inside the
    // root, so a swap cannot change what a later open reads.
    symlink("inside.txt", &link).expect("first symlink");
    assert!(fs.open_read(Path::new("link.txt")).is_err());

    std::fs::remove_file(&link).expect("remove link");
    symlink("../outside/outside.txt", &link).expect("second symlink");

    let error = fs
        .open_read(Path::new("link.txt"))
        .expect_err("second open");
    assert!(
        !error.to_string().contains("outside.txt"),
        "error must not name the outside file: {error}"
    );
    // The refused opens never read the outside file.
    assert_eq!(
        std::fs::read(outside.join("outside.txt")).expect("outside file"),
        b"outside-bytes"
    );
}

#[test]
fn write_through_a_symlinked_directory_is_refused() {
    let parent = tempfile::tempdir().expect("parent");
    let workspace = parent.path().join("workspace");
    let outside = parent.path().join("outside");
    std::fs::create_dir(&workspace).expect("workspace dir");
    std::fs::create_dir(&outside).expect("outside dir");
    let target = outside.join("target.txt");
    write_file(&target, b"outside-bytes");
    symlink(&outside, workspace.join("outdir")).expect("symlink");

    let fs = WorkspaceFs::open(&workspace).expect("open workspace");
    assert!(fs.open_write(Path::new("outdir/target.txt")).is_err());
    assert_eq!(
        std::fs::read(&target).expect("outside file"),
        b"outside-bytes"
    );
}

#[test]
fn read_dir_does_not_escape_through_a_symlinked_subdirectory() {
    let workspace = tempfile::tempdir().expect("workspace");
    let outside = tempfile::tempdir().expect("outside");
    write_file(&outside.path().join("secret.txt"), b"outside-secret");
    std::fs::create_dir(workspace.path().join("plain")).expect("plain dir");
    symlink(outside.path(), workspace.path().join("linked")).expect("symlink");

    let fs = WorkspaceFs::open(workspace.path()).expect("open workspace");

    let root_entries = fs.read_dir(Path::new(".")).expect("root listing");
    let linked = root_entries
        .iter()
        .find(|entry| entry.name == OsStr::new("linked"))
        .expect("linked entry");
    assert!(linked.is_symlink);
    assert!(!linked.is_dir);
    assert!(
        !root_entries
            .iter()
            .any(|entry| entry.name == OsStr::new("secret.txt")),
        "root listing must not show the outside directory's contents"
    );

    assert!(fs.read_dir(Path::new("linked")).is_err());
    assert!(fs.read_dir(Path::new("plain")).expect("plain").is_empty());
}

#[test]
fn broad_and_sensitive_roots_are_refused() {
    assert!(WorkspaceFs::open(Path::new("/")).is_err());
    let home = account_home().expect("account home");
    let canonical_home = home.canonicalize().expect("canonical home");
    assert!(WorkspaceFs::open(&home).is_err());
    assert!(WorkspaceFs::open(canonical_home.parent().expect("home parent")).is_err());

    let parent = tempfile::tempdir().expect("parent");
    let ssh = parent.path().join(".ssh");
    std::fs::create_dir(&ssh).expect("sensitive dir");
    assert!(WorkspaceFs::open(&ssh).is_err());
    let workspace = parent.path().join("project");
    std::fs::create_dir(&workspace).expect("project");
    assert!(WorkspaceFs::open(&workspace).is_ok());
}

#[test]
fn credential_paths_are_denied_and_hidden() {
    let workspace = tempfile::tempdir().expect("workspace");
    std::fs::create_dir_all(workspace.path().join(".ssh")).expect("ssh dir");
    write_file(&workspace.path().join(".ssh/id_rsa"), b"secret");
    write_file(&workspace.path().join(".env"), b"TOKEN=x");
    write_file(&workspace.path().join("notes.txt"), b"hello");
    let fs = WorkspaceFs::open(workspace.path()).expect("open workspace");

    for path in [".ssh/id_rsa", ".env"] {
        let error = fs
            .open_read(Path::new(path))
            .expect_err("credential denied");
        assert!(
            matches!(error, WorkspaceError::SensitivePath(_)),
            "{error:?}"
        );
    }
    assert!(matches!(
        fs.metadata(Path::new(".env")),
        Err(WorkspaceError::SensitivePath(_))
    ));
    assert!(fs.open_write(Path::new(".env")).is_err());
    let entries = fs.read_dir(Path::new(".")).expect("root listing");
    let names: Vec<_> = entries.iter().map(|entry| entry.name.as_os_str()).collect();
    assert_eq!(names, [OsStr::new("notes.txt")]);
    assert_eq!(
        read_to_string(fs.open_read(Path::new("notes.txt")).expect("normal read")),
        "hello"
    );
}

#[test]
fn app_data_and_control_identity_files_are_denied() {
    let workspace = tempfile::tempdir().expect("workspace");
    write_file(&workspace.path().join("notes.txt"), b"hello");
    let control = workspace
        .path()
        .join("Library/Application Support/ai.cottage.app");
    std::fs::create_dir_all(&control).expect("app data");
    write_file(
        &control.join("control_identity_deadbeef.json"),
        b"private key",
    );
    write_file(&control.join("settings.json"), b"prefs");
    let fs = WorkspaceFs::open(workspace.path()).expect("open workspace");
    for path in [
        "Library/Application Support/ai.cottage.app/control_identity_deadbeef.json",
        "Library/Application Support/ai.cottage.app/settings.json",
        ".cottage/workspaces/conv-1/notes.txt",
        "control_identity_other.json",
    ] {
        let error = fs.open_read(Path::new(path)).expect_err("denied");
        assert!(
            matches!(error, WorkspaceError::SensitivePath(_)),
            "{path}: {error:?}"
        );
    }
    assert_eq!(
        read_to_string(fs.open_read(Path::new("notes.txt")).expect("normal read")),
        "hello"
    );
}

#[test]
fn fake_daemon_and_app_data_parents_are_refused_as_workspace_roots() {
    let base = tempfile::tempdir().expect("base");
    let daemon_root = base.path().join(".cottage/workspaces");
    let root = daemon_root.join("conv-1");
    std::fs::create_dir_all(root.join(".ssh")).expect("daemon workspace");
    write_file(&root.join("notes.txt"), b"hello");
    write_file(&root.join(".ssh/id_rsa"), b"secret");
    assert!(WorkspaceFs::open(&root).is_err());
    assert!(WorkspaceFs::open(&daemon_root).is_err());
    let configured = WorkspaceFs::open_with_app_roots(&root, &[daemon_root.clone()])
        .expect("configured daemon workspace");
    assert_eq!(
        read_to_string(
            configured
                .open_read(Path::new("notes.txt"))
                .expect("normal read")
        ),
        "hello"
    );
    assert!(matches!(
        configured.open_read(Path::new(".ssh/id_rsa")),
        Err(WorkspaceError::SensitivePath(_))
    ));

    let app_root_parent = base
        .path()
        .join("Library/Application Support/ai.cottage.app/agent-workspaces");
    let app_root = app_root_parent.join("conv-1");
    std::fs::create_dir_all(&app_root).expect("app-data workspace root");
    write_file(&app_root.join("notes.txt"), b"hello");
    assert!(WorkspaceFs::open(&app_root).is_err());
    assert!(
        WorkspaceFs::open_with_app_roots(&app_root, &[app_root_parent])
            .expect("configured app-data workspace")
            .open_read(Path::new("notes.txt"))
            .is_ok()
    );

    let project = base.path().join("project");
    std::fs::create_dir_all(project.join(".ssh")).expect("project ssh dir");
    std::fs::create_dir_all(project.join("Library/Application Support/OtherApp"))
        .expect("generic app data");
    write_file(&project.join("notes.txt"), b"hello");
    write_file(&project.join(".ssh/id_rsa"), b"secret");
    write_file(
        &project.join("Library/Application Support/OtherApp/data.json"),
        b"data",
    );
    let fs = WorkspaceFs::open(&project).expect("project workspace root");
    assert_eq!(
        read_to_string(fs.open_read(Path::new("notes.txt")).expect("normal read")),
        "hello"
    );
    assert!(matches!(
        fs.open_read(Path::new(".ssh/id_rsa")),
        Err(WorkspaceError::SensitivePath(_))
    ));
    assert!(matches!(
        fs.open_read(Path::new("Library/Application Support/OtherApp/data.json")),
        Err(WorkspaceError::SensitivePath(_))
    ));
}

#[test]
fn write_through_a_final_symlink_is_refused_without_truncation() {
    let workspace = tempfile::tempdir().expect("workspace");
    write_file(&workspace.path().join("target.txt"), b"keep-bytes");
    symlink("target.txt", workspace.path().join("link.txt")).expect("symlink");

    let fs = WorkspaceFs::open(workspace.path()).expect("open workspace");
    assert!(fs.open_write(Path::new("link.txt")).is_err());
    assert_eq!(
        std::fs::read(workspace.path().join("target.txt")).expect("target"),
        b"keep-bytes"
    );
}

#[test]
fn a_regular_file_in_a_directory_position_is_not_a_symlink() {
    let workspace = tempfile::tempdir().expect("workspace");
    write_file(&workspace.path().join("plain.txt"), b"data");

    let fs = WorkspaceFs::open(workspace.path()).expect("open workspace");
    let error = fs
        .create_dir_all(Path::new("plain.txt/nested"))
        .expect_err("file component");
    assert!(
        matches!(error, WorkspaceError::NotADirectory(_)),
        "{error:?}"
    );
    assert!(!error.to_string().contains("symlink"), "{error}");
}

#[test]
fn symlinked_parent_errors_are_reported_as_symlink_refusals() {
    let workspace = tempfile::tempdir().expect("workspace");
    let outside = tempfile::tempdir().expect("outside");
    write_file(&outside.path().join("secret.txt"), b"outside-secret");
    symlink(outside.path(), workspace.path().join("linkdir")).expect("symlink");

    let fs = WorkspaceFs::open(workspace.path()).expect("open workspace");
    assert!(matches!(
        fs.metadata(Path::new("linkdir/secret.txt")),
        Err(WorkspaceError::SymlinkRefused(_))
    ));
    assert!(matches!(
        fs.read_dir(Path::new("linkdir")),
        Err(WorkspaceError::SymlinkRefused(_))
    ));
}
