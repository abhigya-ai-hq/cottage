# Sandbox seam

`cottage-security` is the boundary between the remote agent runtime and the
operating system. It answers three questions before a command runs: which
sandbox exists, which directory the session is allowed to touch, and how to
start the command inside that sandbox.

## Usage

```rust
use cottage_security::{detect, run, validate_workspace_root, wrap, SandboxSpec};
use std::time::Duration;

let workspace = validate_workspace_root("/path/to/workspace")?;
let temp_root = std::env::temp_dir().join("session-temp");
std::fs::create_dir_all(&temp_root)?;
let spec = SandboxSpec {
    workspace: workspace.clone(),
    cwd: workspace,
    temp_root,
    network: false,
    allow_unsandboxed: false,
};
let wrapped = wrap(&spec, "git status")?;
let output = run(&wrapped, Duration::from_secs(60))?;
```

`wrap` returns the program, arguments, working directory, and environment to
execute. It does not run anything. `run` starts the command in the wrapped
working directory with a cleared environment, a new process group, and a
1 MiB cap on each output stream. A timeout kills the whole process group. When
the direct child exits, the group is killed again so background children in it
cannot hold the session open, and output collection is bounded by the same
deadline.

## Capability rules

- macOS: Seatbelt through `/usr/bin/sandbox-exec`. The profile starts from
  `(deny default)` and allows only process execution, the system runtime, the
  workspace, the session temp root, and reads of public system paths.
  `mach-lookup` is limited to `com.apple.system.logger` and
  `com.apple.cfprefsd.agent`; every other bootstrap lookup fails, so keychain
  and launchd IPC stay denied. `launchctl` is also denied execution as defence
  in depth.
  Network access is always denied in this lane. Credential paths (`~/.ssh`,
  `~/.aws`, `~/.gnupg`, `~/.git-credentials`, `~/.kube`,
  `~/.docker/config.json`, keychains, shell history) stay denied even when a
  session points `HOME` somewhere else.
- Linux: bubblewrap is the primary backend. `detect` only reports it after
  `bwrap --unshare-user --ro-bind / / true` exits 0, so a present binary on a
  host that forbids user namespaces is not enough. The wrapper unshares every
  namespace (`--unshare-all`, including network), drops all capabilities,
  clears the environment, and binds only the runtime paths, selected `/etc`
  files, the workspace, and the session temp root. `no_network` is true.
  Landlock is the fallback when bubblewrap cannot create a user namespace. It
  confines the file system only: `filesystem_only` is true and `no_network`
  stays false because Landlock cannot express network isolation. `wrap` builds
  the ruleset, and `run` applies it in the child between fork and exec.
  Landlock grants read/execute on runtime directories (including
  `/usr/local`), read-only on the selected `/etc` files, `/proc`, `/sys`, and
  `/dev`, read-write on the workspace, temp root, and ordinary device nodes.
  Unless the workspace itself includes them, the real home, `/root`, and
  `/etc/shadow` stay unreadable. Per-user toolchains
  are reachable without exposing the home: `~/.cargo/bin`, `~/.cargo/registry`,
  `~/.rustup/toolchains`, and `~/.local/bin` are bound read-only when they
  exist, never all of `~/.cargo` (it can hold registry credentials). The Linux
  `PATH` lists those existing directories plus
  `/usr/local/cargo/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin`, and a
  parent-provided `RUSTUP_HOME`/`CARGO_HOME` is passed through only when the
  directory exists. The macOS `PATH` is unchanged. `spec.network == true`
  remains `SandboxError::Unsupported` on Linux in this lane.
- No backend: `wrap` refuses unless `SandboxSpec::allow_unsandboxed` is true.
  An opt-in command is labelled `SandboxKind::None` so the caller can mark the
  session as unsandboxed.

## Workspace policy

`validate_workspace_root` requires an absolute path with no `..` traversal and
canonicalizes it to an existing directory. It rejects the file-system root `/`,
the account home and its ancestors (and on Unix the home `Library` directory),
system trees and directories (`/etc`, `/usr`, `/bin`, `/sbin`, `/System`,
`/Library`, `/Applications`, `/dev`, `/proc`, `/sys`, `/boot`, `/opt`,
`/private`, and the Windows system roots), and credential or private
configuration paths such as `.ssh`, `.aws`, `.gnupg`, `.config`, keychains,
browser profiles, `.app`/`.bundle` bundles, `.env` files, and private keys.
Relative paths, missing paths, and files are refused.

The one narrow exception is an app-managed conversation leaf under a
configured root: `~/.cottage/workspaces`, the platform app data
`ai.cottage.app/agent-workspaces` directories, or roots passed explicitly by
the embedding app (for example the mobile app). The leaf must be a real
directory whose name is 1-128 ASCII alphanumeric, `-`, or `_` characters and
is not a sensitive name; the configured root must exist as a real directory,
not a symlink. An arbitrary directory that merely uses the name
`.cottage/workspaces` or `agent-workspaces` is not accepted. The root remains
the access boundary for the agent session.

`validate_temp_root` canonicalizes the session temp root and rejects the
account home, anything inside the account home, ancestors of the account home,
the workspace, and ancestors of the workspace. The profile grants read-write
on exactly that path, and `run` sets `TMPDIR` to it rather than the host temp
directory. Create app temp roots under the system temp directory or another
non-home session directory, never under the account home.

## Residual risks

- The post-exit group kill uses the numeric process-group id after the direct
  child was reaped. If that id were reused as a new group leader in the
  microseconds before `kill`, the signal could reach an unrelated group. The
  window requires PID reuse as a group leader and is accepted for this lane.
- The success-path group kill also terminates processes the command
  deliberately backgrounded inside its group. That is the intended session
  semantics: the session ends when its shell exits.
- A descendant that calls `setsid` escapes the process group and stays inside
  the sandbox. The call no longer waits for it or for its inherited output
  pipes; `run` returns at the deadline instead.
- Landlock never mediates network access, and this lane does not handle
  `AccessNet`. A host that falls back to Landlock therefore has file-system
  confinement only; `detect` reports `no_network: false` so the caller can
  escalate network-capable commands to an explicitly unsandboxed run.
- Landlock rules cannot be added for `/dev/stdin`, `/dev/stdout`, or
  `/dev/stderr`: those paths resolve to the host's descriptors, and
  `landlock_add_rule` rejects a pipe or socket with `EBADFD`. The device rules
  therefore cover `/dev/null`, `/dev/zero`, `/dev/urandom`, `/dev/random`, and
  `/dev/tty` only. Already-open stdio descriptors need no rule, so ordinary
  redirection still works.
- Bubblewrap needs user namespaces. Docker Desktop's Linux VM starts with
  `user.max_user_namespaces=0`, and Docker's default seccomp profile also blocks
  `clone(CLONE_NEWUSER)`. Raise the sysctl and run the container with
  `--privileged` (or `--security-opt seccomp=unconfined`) or the probe fails
  and `detect` falls through to Landlock without claiming bubblewrap.
- `effective_abi` mirrors the private version probe in `landlock` 0.4.8 with a
  raw `landlock_create_ruleset` syscall. Keep it in sync when the crate exposes
  a public ABI query.

## Rules, shell policy, and workspace gate

`cottage-security` also owns the per-call decision for the agent tools. The rule
engine is pure: `evaluate(rules, action, argv)` matches an argv prefix and
returns `Allowed`, `Ask`, or `Denied`. Deny wins over ask, ask wins over allow,
and anything unmatched asks, so no tool call falls through to an implicit
allow. `RuleStore` keeps an in-memory set with the built-in floor prepended; the
floor denies `sudo`, `ssh`, `docker`, `eval`, `source`, and similar programs,
asks for `bash -c` and command wrappers, and denies `rm -rf /`. It is
convenience, not the security boundary: the sandbox is.

`parse` turns a raw bash command into literal argv segments without expanding
anything. It splits `&&`, `||`, `;`, `|`, and `&`, strips leading
`NAME=value` assignments, follows a shell's `-c` script up to three levels
(including clustered flags such as `-lc` and the joined form `-c"..."`), and
records redirection targets. Variables, command substitution, process
substitution, dangerous assignments such as `LD_PRELOAD` or `PATH`, and
unparseable input set `has_dynamic`; the policy then asks and never auto-allows.

`evaluate_shell` requires every segment to pass and checks redirection before
the dynamic branch. A target that is absolute and outside the workspace and
temp roots is denied even when the command is dynamic; a tilde target, a
relative escape, or a path through an existing symlink component asks. Only
exact device paths are accepted (`/dev/null`, `/dev/zero`, `/dev/full`,
`/dev/random`, `/dev/urandom`, `/dev/tty`, the standard streams, and
`/dev/fd/<digits>`), so `2>/dev/null` works and `/dev/fd/../..` does not. ANSI-C
and translated strings are never decoded: they make the command dynamic and it
asks. The symlink-component check is advisory, not a race closure: the shell
opens by path after approval, so a link swapped between the check and the write
is caught by the sandbox. For `bash`, `sh`, `dash`, and `zsh`, only a
recognized `-c` script is inspected; a script operand, `-s`, stdin, a heredoc,
or a here-string is not parsed, so the invocation asks and cannot be
auto-allowed. Shells this parser does not support (`fish`, `nu`, `elvish`,
`pwsh`, `powershell`, `csh`, `tcsh`, `ksh`, `mksh`, `ash`, `yash`, `oksh`) are
always dynamic, so a segment such as `fish -C 'sudo id'` asks too.

`WorkspaceFs` opens the root once and walks every child one component at a time
with `O_NOFOLLOW` relative to the parent descriptor. Absolute paths, `..`, and
a symlink in any component are refused, so `open_write` cannot truncate a file
through a link and a link cannot be swapped between a check and an open. Read
and write opens take the same path, `read_dir` reports names and file types, and
errors never name a resolved outside path.

## Approval modes and live controls

Approval policy is separate from the sandbox, in the Codex CLI model: a mode
changes whether an otherwise allowed action prompts, never whether it is
sandboxed or bounded. The OS sandbox, workspace boundary, workspace consent,
write size cap, unknown-tool block, read clamp, and deny rules stay in force in
every mode; a command never runs unsandboxed.

The composer owns the live controls: the globe toggle for web search, the
shell switch in the approval popover, and the per-conversation approval mode
pill (`Ask`, `Auto`, or `Full`). Web search and shell commands remain
device-wide preferences, off by default, each saved on the device; the
composer updates every live session's active tools on save, so no restart or
new chat is needed. The tool gate reads both live preferences on every call
and blocks a web tool while search is off or the bash tool while shell is off
or unavailable. Web tools are registered at session creation whenever the
toolset can be built and start inactive while off; sandboxed bash operations
are prepared and registered inactive whenever the workspace, platform, and
sandbox allow, so a later switch applies live. Turning shell on where it
cannot run keeps the existing warning and leaves it unavailable. Settings →
Trust only states the security facts and has no controls.

Approval modes are saved per conversation (new chats default to `Ask`) and
apply live to the next tool call; a change never auto-resolves a permission
card already on screen. They are shown only for local chats; remote hosts keep
their own rules and an Ask cell.

- **Ask** — the original behavior above: file writes, shell commands the
  policy asks about, device `Ask` actions, and connector writes prompt.
- **Auto** — workspace writes and edits and sandboxed shell commands run
  without asking after the same path, consent, and size checks; device
  `Ask` actions and connector writes still ask unless already remembered or
  silent. Explicit user-authored `Ask` rules still prompt for file and shell
  actions. Built-in shell parsing asks (wrappers, `sh -c`) and the default
  unmatched shell ask become allowed because the sandbox is the boundary.
  Deny rules, built-in and user, always block and never run.
- **Full** — no prompts for otherwise allowed actions: workspace writes and
  edits, file reads with an `Ask` rule, shell `Ask`/dynamic/unparseable cases,
  device `Ask` actions, and connector writes. Explicit user `Ask` rules are
  bypassed for all actions. User and built-in `Deny` rules still block, and
  the workspace path boundary, workspace consent, write size cap, unknown-tool
  block, read clamp, and OS sandbox always apply.

`evaluate_shell_with_mode` implements the shell side: it checks every deny
across all segments and redirections before converting any ask, preserves
explicit user `Ask` rules in Auto, converts every ask in Full, and reports
deny before approval. Mode-based shell approval is only allowed when the
detected sandbox enforces network-off (`no_network == true`). On the
Landlock-only Linux fallback (`no_network == false`) the mode cannot approve
an ask: shell stays ask-on-every-command for mode-based approvals while still
file-system sandboxed, in both Auto and Full. Explicit user `Allow` rules keep
their existing behavior in Ask.

The bash operations take the live mode cell and the network capability; when
the mode approves a shell command that would otherwise ask, the approver is
skipped, the command runs in the same sandbox, and the receipt decision is
`modeApproved` (shown as `auto-approved`) instead of `allow`. Denied commands
never spawn, and an approved-by-mode command is still wrapped and never run
unsandboxed.

## Receipts

Every local bash call emits exactly one receipt, including a call that never
starts a process. `SandboxedBashOperations` takes a `ReceiptSink`, and each
`exec` path reports the command, the resolved working directory, the decision
(`allow`, `modeApproved`, `askApproved`, `askRejected`, `denied`, or `error`),
the rule id the engine matched, the sandbox kind (`seatbelt`, `bwrap`,
`landlock`, or `none`),
whether that backend confines the file system only, the exit code when one
exists, the wall time, and whether output was truncated or the call cancelled.

The app wires the sink to `agent://receipt`, so the webview shows one compact
row per call and the reader dismisses it. A denied command, a rejected
approval, a wrap failure, a timeout, and a cancellation each emit a receipt
with no exit code: the record says the command did not run, not that it ran and
failed. `RunOutput::truncated` reports a stream that reached the 1 MiB cap, and
the runner does not change that cap. A stream still held open at the drain
deadline is reported truncated when it hit the cap, and the bytes that did
arrive are kept.

A receipt is emitted on return. A panic inside the approver, the wrap, or the
output callback, or a dropped `exec` future that never returns, emits none;
those paths are not caught.

## Tests

`tests/gate0_macos.rs` proves the Gate 0 macOS criteria with real commands:
toolchain startup, workspace writes, refused outside writes, credential
fixtures, denied network from the shell and from a child, symlink escape,
process-group teardown, and the workspace policy.

`tests/gate0_linux.rs` proves the Linux criteria on a Linux host: the bwrap
user-namespace probe, hello through bubblewrap, workspace writes, refused
outside writes and real-home credential reads, denied network, the private
`TMPDIR`, toolchain versions (`cargo`, `git`), Landlock execution and its
rules, and the Landlock capability flags.

`tests/rules.rs` covers rule precedence, wildcards, validation, revocation, and
the built-in floor. `tests/shell.rs` covers segmentation, assignments,
dynamic constructs, redirection, nested `bash -c`, and the every-segment rule.
`tests/workspace_gate.rs` covers traversal, absolute paths, symlink escapes,
the link-swap race, and `read_dir` confinement.

A test skips only when its backend is absent; a backend that is present but
fails is a test failure, and a denial test asserts the sandbox error text. Set
`COTTAGE_REQUIRE_LINUX_SANDBOX=1` to turn every skip into a failure, which is
how CI should run it:

```bash
docker run --rm --privileged --pid=host alpine:3.20 \
  nsenter -t 1 -p -m sysctl -w user.max_user_namespaces=15000
docker run --rm --privileged \
  -v "$PWD":/w -v cottage-cargo:/root/.cargo -v cottage-target:/tmp/target \
  -w /w/src-tauri -e CARGO_TARGET_DIR=/tmp/target \
  -e COTTAGE_REQUIRE_LINUX_SANDBOX=1 rust:1.99-slim \
  bash -lc 'export PATH=/usr/local/cargo/bin:$PATH; apt-get update -qq && apt-get install -y -qq bubblewrap git >/dev/null && cargo test -p cottage-security'
```

The container must be privileged for the kernel to allow `bwrap`; otherwise
only the Landlock cases can execute. The image needs `git` for the toolchain
test, and `/usr/local/cargo/bin` on `PATH` for its own `cargo`.
