# Running an agent on a remote host

Cottage can run a conversation's agent loop on another machine over SSH. The
model stays local: the remote host sends model requests back over the SSH
channel, and the app answers them with the sealed provider. The remote host
never receives the model token.

## Requirements

- macOS app. The remote host may be Linux or macOS.
- A host already reachable with `ssh <alias>` using key authentication. The
  picker lists aliases from `~/.ssh/config`; password prompts and interactive
  TTYs are not supported.
- Linux sandbox: `bubblewrap` (`bwrap`) is required to claim no network. A host
  without it can run with Landlock filesystem confinement, which does not stop
  network access.
- macOS sandbox: the built-in Seatbelt sandbox. No extra install.

## Connecting

1. On the start screen open the **Device** pill and choose an SSH alias, or
   open the **Project** menu for a local project and choose **Remote host…**.
2. On the host, pick a project saved there, choose **No project**, or choose
   **New project…** and enter a name and the folder. Use **Browse…** to start at
   the account home and click into folders, or type the absolute path on that
   host. The account home, its ancestors, and `/` can be chosen too, but the
   picker warns that the agent then gets the same read and write access as the
   SSH account there, including credentials such as `~/.ssh`; a project
   subfolder is narrower. To edit an existing remote project's folder, open the
   **Project** menu and choose **Project folder…**; the host stays fixed.
3. The first connect uploads the matching helper to
   `~/.cottage/bin/cottage-agent`, sets mode `700`, and checks its SHA-256 and
   protocol version. Nothing is added to `PATH`; no root or system service is
   used.
4. The app starts the daemon when needed and waits for its user-only socket at
   `~/.cottage/agent.sock`. The daemon log is `~/.cottage/agent.log`.
5. The app reaches the daemon through
   `ssh <alias> ~/.cottage/bin/cottage-agent attach --stdio`.

The target is saved per project, on this device only. Switching device clears a
draft project not saved on the new device; it never changes the saved target.
Changing or clearing a target closes the previous remote sessions. Existing
conversations stay in their project and keep the target they ran on; a new chat
on a remote device can use a saved project or **No project**, and never falls
back to a local run when the target is invalid, offline, or unavailable.

## Conversations without a project

Choosing **No project** on an SSH target runs the conversation in
`$HOME/.cottage/workspaces/<conversationId>` on the host. The helper creates the
folder on first use, with the `workspaces` root and conversation folder private
(mode `0700`). The conversation id is validated on the desktop and again by the
helper before any directory is created: 1–128 ASCII letters, digits, `-`, or
`_`. The same conversation reuses its folder on later turns and reconnects;
different conversations get separate folders and never share workspace files.
The workspace grant is only that subfolder below `$HOME/.cottage`, not the
account home or its ancestors. A conversation that loses its project keeps any
locally saved folder or remote target still stored for its project id on this
device; when none remains, the next remote turn omits the workspace and the
helper uses the conversation-id folder.

Selecting an explicit project folder keeps the existing behavior described
below, including the broad-folder warnings when the folder is the account home,
an ancestor, or `/`. The install flow replaces a helper whose bundled hash
differs before a no-project session starts; if an older or unavailable helper
refuses the request, the error is reported and the turn never runs locally.

## What runs remotely

- One Pi agent session per conversation, with `read`, `write`, `edit`, `grep`,
  `find`, `ls`, and, when a sandbox is available, `bash`.
- File operations go through one workspace descriptor, so `..`, absolute paths,
  and symlinks cannot leave the workspace folder (the chosen project folder or
  the conversation's app-managed folder).
- Shell commands run in the host's OS sandbox: the workspace and a private temp
  directory are writable, and the network is unavailable unless the sandbox
  cannot provide it. With a project folder below home or a conversation's
  app-managed folder, the rest of the real home and credential files stay
  unreadable. Choosing the account home, an ancestor, or `/` as the project
  folder broadens the workspace grant to match; only Unix account permissions
  then limit access to credentials.
- Each shell command that is not covered by an allow rule asks the local app.
  Approval, denial, timeout, cancellation, or losing the SSH link all happen
  before the command starts.
- `write` and `edit` always ask. They never include file contents in the
  approval request.
- Every shell call sends one receipt to the app: command, working directory,
  decision, matched rule, sandbox, exit code, duration, truncation, and whether
  it was cancelled.
- The conversation transcript is sent when the remote session is created, so a
  reconnect keeps the model context.

## Approvals

The local permission card shows the tool and a short summary: the command for
`bash`, the path for `write`/`edit`. A command outside the built-in floor asks;
the card can remember that command as a prefix rule. The remote header's **Remote
command rules** control lists the rules the host keeps, adds one, and revokes it.
Rules match the start of a command and its arguments; allowing `python3` also
allows `python3 -c`. The sandbox still applies.
Closing the app or losing the link denies pending requests.

Built-in rules auto-allow reads (`read`, `grep`, `find`, `ls`) and ask for
mutations. Deny wins over ask, and ask wins over allow. The rule engine is the
same one the local desktop agent uses.

## Limitations in this version

- No phone client, Windows client or Windows remote host.
- No interactive or long-running TTY; commands are one-shot with a ten-minute
  cap and capped output.
- No remote watchers, scheduled work, connectors, device actions, or voice.
- One machine per conversation; multiple conversations may use different hosts.
- Remote approvals are denied when the link drops rather than queued for
  reconnect.
- Rules match an argv prefix. There are no glob or per-argument patterns, and
  file writes always ask. Allowing a bare interpreter name allows every script
  and `-c` expression it can run. The daemon applies the built-in floor plus the
  rules saved for the host.
- Ubuntu 24.04 may block unprivileged user namespaces for `bwrap`. If `bwrap`
  cannot start, the daemon falls back to Landlock, which is filesystem-only.

## Troubleshooting

- `ssh <alias> true` must succeed without a prompt. The app requires a host
  key that is already trusted in `known_hosts`; connect once from a terminal
  to review and accept a new key. An unknown key fails the connection instead
  of trusting it on first use.
- `~/.cottage/bin/cottage-agent version` must print
  `cottage-agent <version> (protocol 1)`.
- If the helper is missing or the version differs, reconnect; the app uploads a
  matching helper.
- On Linux, install `bubblewrap` for network isolation. Run
  `bwrap --unshare-user --ro-bind / / true` to check whether user namespaces
  are allowed.
- `~/.cottage/agent.log` records the daemon start. Socket or permission errors
  point at `~/.cottage` modes or the helper mode.
