//! Workspace-root policy and unsandboxed refusal.

use std::path::Path;

use cottage_security::{
    account_home, validate_workspace_root, validate_workspace_root_with_app_roots, wrap_with_kind,
    SandboxError, SandboxKind, SandboxSpec,
};

#[test]
fn workspace_root_policy_rejects_broad_and_system_directories() {
    assert!(validate_workspace_root(Path::new("/")).is_err());
    let home = account_home().expect("account home is available");
    assert!(validate_workspace_root(&home).is_err());
    assert!(validate_workspace_root(home.parent().expect("home has a parent")).is_err());
    for path in ["/etc", "/usr", "/var", "/tmp/../etc"] {
        assert!(validate_workspace_root(Path::new(path)).is_err(), "{path}");
    }
    assert!(validate_workspace_root(Path::new("relative/folder")).is_err());
    let sensitive = tempfile::tempdir().expect("sensitive parent");
    let ssh = sensitive.path().join(".ssh");
    std::fs::create_dir(&ssh).expect("sensitive dir");
    assert!(validate_workspace_root(&ssh).is_err());

    let workspace = tempfile::tempdir().expect("workspace");
    let canonical = validate_workspace_root(workspace.path()).expect("valid workspace");
    assert_eq!(canonical, workspace.path().canonicalize().unwrap());

    let missing = workspace.path().join("does-not-exist");
    assert!(validate_workspace_root(&missing).is_err());
}

#[test]
fn app_managed_workspace_names_do_not_authorize_an_arbitrary_base() {
    let base = tempfile::tempdir().expect("base");
    let cottage = base.path().join(".cottage");
    let workspaces = cottage.join("workspaces");
    let conversation = workspaces.join("conv-1");
    std::fs::create_dir_all(&conversation).expect("fake daemon workspace");
    assert!(validate_workspace_root(&cottage).is_err());
    assert!(validate_workspace_root(&workspaces).is_err());
    assert!(validate_workspace_root(&conversation).is_err());
    let nested = conversation.join("nested");
    std::fs::create_dir(&nested).expect("nested");
    assert!(validate_workspace_root(&nested).is_err());

    let data = base
        .path()
        .join("Library/Application Support/ai.cottage.app");
    let app_managed = data.join("agent-workspaces").join("conv-1");
    std::fs::create_dir_all(&app_managed).expect("fake app workspace");
    assert!(validate_workspace_root(&data).is_err());
    assert!(validate_workspace_root(&data.join("agent-workspaces")).is_err());
    assert!(validate_workspace_root(&app_managed).is_err());
    assert!(validate_workspace_root(&app_managed.join("nested")).is_err());

    let project = base.path().join("projects").join("project");
    std::fs::create_dir_all(&project).expect("project");
    assert!(validate_workspace_root(&project).is_ok());
}

#[test]
fn generic_app_data_is_forbidden_but_windows_temp_is_allowed() {
    let base = tempfile::tempdir().expect("base");
    for relative in [
        "Library/Application Support/OtherApp/project",
        ".local/share/OtherApp/project",
        "AppData/Local/OtherApp/project",
        "AppData/Roaming/OtherApp/project",
        "AppData/LocalLow/OtherApp/project",
    ] {
        let path = base.path().join(relative);
        std::fs::create_dir_all(&path).expect("generic app data");
        assert!(
            validate_workspace_root(&path).is_err(),
            "{relative} must stay sensitive"
        );
    }
    let temp_workspace = base.path().join("AppData/Local/Temp/cottage/project");
    std::fs::create_dir_all(&temp_workspace).expect("windows temp workspace");
    assert_eq!(
        validate_workspace_root(&temp_workspace).expect("windows temp workspace is allowed"),
        temp_workspace.canonicalize().unwrap()
    );
}

#[test]
fn configured_app_roots_allow_custom_and_mobile_workspaces() {
    let base = tempfile::tempdir().expect("base");
    let mobile_root = base
        .path()
        .join("mobile/ai.cottage.app/files/agent-workspaces");
    let mobile_workspace = mobile_root.join("conv-1");
    std::fs::create_dir_all(&mobile_workspace).expect("mobile workspace");
    assert!(validate_workspace_root(&mobile_workspace).is_err());
    assert_eq!(
        validate_workspace_root_with_app_roots(&mobile_workspace, &[mobile_root.clone()])
            .expect("configured mobile workspace"),
        mobile_workspace.canonicalize().unwrap()
    );

    let custom_xdg_root = base.path().join("xdg/ai.cottage.app/agent-workspaces");
    let custom_xdg = custom_xdg_root.join("conv-2");
    std::fs::create_dir_all(&custom_xdg).expect("custom xdg workspace");
    assert!(validate_workspace_root(&custom_xdg).is_err());
    assert_eq!(
        validate_workspace_root_with_app_roots(&custom_xdg, &[custom_xdg_root.clone()])
            .expect("configured custom xdg workspace"),
        custom_xdg.canonicalize().unwrap()
    );

    let daemon_root = base.path().join("home/.cottage/workspaces");
    let daemon_workspace = daemon_root.join("conv-3");
    std::fs::create_dir_all(&daemon_workspace).expect("daemon workspace");
    assert!(validate_workspace_root(&daemon_workspace).is_err());
    assert_eq!(
        validate_workspace_root_with_app_roots(&daemon_workspace, &[daemon_root.clone()])
            .expect("configured daemon workspace"),
        daemon_workspace.canonicalize().unwrap()
    );
    // Only a direct safe leaf under the configured parent is accepted.
    let nested = daemon_workspace.join("nested");
    std::fs::create_dir_all(&nested).expect("nested");
    assert!(
        validate_workspace_root_with_app_roots(&nested, &[daemon_root]).is_err(),
        "nested paths are not direct app-managed workspaces"
    );
}

#[test]
#[cfg(not(target_os = "linux"))]
fn unsandboxed_command_is_refused_without_permission() {
    let workspace = tempfile::tempdir().expect("workspace");
    let temp = tempfile::tempdir().expect("temp root");
    let spec = SandboxSpec {
        workspace: workspace.path().to_path_buf(),
        cwd: workspace.path().to_path_buf(),
        temp_root: temp.path().to_path_buf(),
        network: false,
        allow_unsandboxed: false,
    };

    let error = wrap_with_kind(SandboxKind::None, &spec, "echo hello")
        .expect_err("unsandboxed command must be refused");
    assert!(
        matches!(error, SandboxError::Unavailable(_)),
        "got {error:?}"
    );

    let allowed = SandboxSpec {
        allow_unsandboxed: true,
        ..spec
    };
    let wrapped =
        wrap_with_kind(SandboxKind::None, &allowed, "echo hello").expect("explicit opt-in runs");
    assert_eq!(wrapped.kind, SandboxKind::None);
    assert_eq!(wrapped.program, std::path::PathBuf::from("/bin/bash"));
}

#[test]
fn invalid_temp_root_is_refused() {
    let workspace = tempfile::tempdir().expect("workspace");
    let home = account_home().expect("account home");
    let spec = SandboxSpec {
        workspace: workspace.path().to_path_buf(),
        cwd: workspace.path().to_path_buf(),
        temp_root: home.clone(),
        network: false,
        allow_unsandboxed: false,
    };

    let generic = home.join(format!(".cottage-gate0-temp-{}", std::process::id()));
    std::fs::create_dir_all(&generic).expect("home subdirectory");
    let mut temp_roots = vec![
        home.clone(),
        home.parent().unwrap().to_path_buf(),
        workspace.path().to_path_buf(),
        generic.clone(),
    ];
    let ssh = home.join(".ssh");
    if ssh.is_dir() {
        temp_roots.push(ssh);
    }

    for temp_root in temp_roots {
        let candidate = SandboxSpec {
            temp_root,
            ..spec.clone()
        };
        let error = wrap_with_kind(SandboxKind::None, &candidate, "echo hello")
            .expect_err("dangerous temp root must be refused");
        assert!(
            matches!(error, SandboxError::InvalidTempRoot(_)),
            "got {error:?}"
        );
    }
    let _ = std::fs::remove_dir(&generic);
}

#[test]
fn requested_network_is_refused() {
    let workspace = tempfile::tempdir().expect("workspace");
    let temp = tempfile::tempdir().expect("temp root");
    let spec = SandboxSpec {
        workspace: workspace.path().to_path_buf(),
        cwd: workspace.path().to_path_buf(),
        temp_root: temp.path().to_path_buf(),
        network: true,
        allow_unsandboxed: false,
    };

    let error = wrap_with_kind(SandboxKind::None, &spec, "echo hello")
        .expect_err("network request must be refused");
    assert!(
        matches!(error, SandboxError::Unsupported(_)),
        "got {error:?}"
    );
}
