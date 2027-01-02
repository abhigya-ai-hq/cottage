# Main-page device and project picker

## Intent

A new chat runs in a project's folder on one device. Projects themselves are
account-level rows: the folder and any remote target are device facts, stored
per project on this device. So the start screen names the device first, then
only the projects saved on it, above the composer.

## Design

### Placement and order

- Two pills render in the composer column, 12px above the sheet, only on the
  start state (`conversation === null`).
- **Device first, then project.** The device menu is the first control and is
  never empty: it defaults to `This device`. The project menu filters its rows
  to projects available on the selected device.
- A project's new-chat action preselects both its project and the device that
  project is saved on. The global New chat starts on `This device` with
  `No project`.
- Once the first turn is saved, the draft's device and project are spent and
  the picker is replaced by the conversation.

### Device pill and menu

- Shows a device icon, the `Device` tag, the selected alias or `This device`,
  and a chevron. `aria-haspopup="menu"`, `aria-expanded`, and an accessible
  label that names the current device.
- The menu loads SSH aliases from the shell's host list each time it opens.
  Rows are `menuitemradio`, with `This device` first (meta: local folder on this
  device), then each host alias with its `user@hostname:port` address.
- Loading, empty, unavailable, and unsupported states stay in the menu. The
  unavailable and empty states offer **Try again** without closing it.
- A saved alias missing from the current list still appears as `Saved host`,
  so the reader can see and move off a stale choice.
- Choosing a device changes the draft's device only. Projects not saved on that
  device leave the project menu; if one was selected, it is cleared and a
  notice says so (`Pilot renewal isn't on studio. Choose a project.`). The
  project's saved folder and remote target are never silently changed.

### Project pill and menu

- Shows a folder icon, the `Project` tag, the selected project name or
  `No project`, and a chevron.
- The menu starts with `No project` on every valid target (`This device`, a
  linked host, or an SSH alias). It shows only its title and no metadata line.
  An invalid or unavailable target hides the row. `This device` is never used
  to mean "no project".
- Project rows are `menuitemradio`, newest first, filtered to the selected
  device:
  - on this device: projects with no remote target; meta is the saved folder
    path, or no metadata line when no local root is stored;
  - on a remote host: projects whose saved target alias matches that host; meta
    is the absolute path on the host.
- Choosing `No project` clears the draft project. On a remote target the run
  uses that target's app-managed folder for the conversation; on `This device`
  it uses the local app-managed folder.
- The selected row uses the signal-soft background and a check icon.
- Actions after the list:
  - `Remote host…` (or `Change remote host…`) opens the host sheet for the
    selected project when remote commands exist;
  - `Project folder…` edits the selected remote project's path on the same
    host;
  - `Run on this device` forgets the remote target, closes its remote
    sessions, and leaves the project selected on this device;
  - `New project…` creates a project on the selected device;
  - `Open folder as project…` appears on this device on desktop only.
- Arrow keys, Home, and End move focus. Escape closes the menu and returns
  focus to its pill. Choosing a row closes the menu and returns focus to the
  pill. A sheet opened from a menu returns focus to the project pill.

### Creating a project

- `New project…` opens the centered create dialog. The name field is required
  and capped at the store's limit.
- On local desktop, choosing a source folder is required. Until a folder is
  chosen, the create action is disabled and does not submit. A chosen folder
  fills an empty name from its basename. Browser and phone explain that folder
  choosing is desktop-only and still create a named project without a folder.
- On a remote host, the dialog asks for a required absolute folder path on that
  host (must start with `/`) instead of a native folder picker.
- Creating writes the project row first. A folder that cannot be stored removes
  the new project again and shows the refusal in the dialog, so a project never
  exists without the folder the reader chose.
- A successful create selects the project and keeps the selected device.
- Cancel writes nothing. A cancelled native folder picker leaves the dialog as
  it was.

### Remote host and folder sheets

- `Remote host…` opens the host sheet: pick an SSH alias, enter the absolute
  folder path, and save. Saving closes open sessions on the old target and
  rebuilds the panel; existing chats stay in the project.
- `Project folder…` opens the same sheet with the host fixed: only the folder
  path on that host changes. It cannot move the project to another host.
- Saving a refused target keeps the sheet open and shows the error there.

### Choosing a folder from the menu

- Desktop only. Opens the native folder picker directly, creates a project
  named from the folder's basename, stores the folder as that project's local
  root, and selects both the project and `This device`.
- A cancelled picker changes nothing. A folder that cannot be stored shows a
  notice above the composer and creates nothing.
- The item is absent on browser and phone.

### Sending on a remote device

- A remote device with `No project` can send. On a linked host the run uses the
  host's app-managed folder for the conversation; on an SSH target it uses the
  helper-created `$HOME/.cottage/workspaces/<conversationId>` folder. The
  request omits `workspaceRoot` (control) or `workspace` (native remote
  connect) so the host resolves that folder itself. A saved project keeps using
  its explicit folder.
- A remote target that is invalid, offline, pending, or unavailable keeps its
  existing blocker and disables or refuses the send.
- A conversation whose project was deleted or removed keeps any locally saved
  folder or remote target still stored for its project id on this device. When
  none remains, the next remote turn omits `workspaceRoot` (or `workspace`) and
  the host uses its conversation-id app-managed folder rather than blocking.
- When the selected target cannot take a turn (an offline or unavailable
  device), the composer console greys out and its field, model choices, voice,
  dictation, attach, and send controls are disabled. The tray stays live so the
  target can be fixed in one click.
- The tray replaces prose notices with state in the controls themselves: an
  offline device pill shows `Offline`, and a stale or missing target shows
  `Unavailable`. The full reason stays in each pill's title and accessibility
  label.
- A draft never falls back to a local run without the reader choosing
  `This device`. Explicit action feedback (for example, a project cleared when
  switching devices, or a folder that was not saved) still appears above the
  tray.

### Failure states

- Project creation fails: keep the create dialog open and show
  `Couldn't create the project.`.
- Folder or remote target store fails: remove the project just created, keep
  the dialog or sheet open, and show `That folder was not saved.`.
- Native folder chooser fails: keep the dialog open and show
  `The folder chooser could not open.`.
- The host list cannot be read: say so in the device menu and offer `Try again`.

### Files

- `src/m1/project/ProjectPicker.tsx` and `CreateProjectDialog.tsx` with their
  tests and stories.
- `src/m1/remoteControl/DevicePicker.tsx` with its tests and stories.
- `src/m1/M1Chat.tsx`: owns the draft's device and project, filters the project
  menu, clears an unavailable project with a notice, saves or clears remote
  targets, and sends remote drafts with `No project` without a workspace while
  invalid or unavailable targets still block.

## Testing

- Device is chosen first; the project menu only lists that device's projects.
- `No project` appears on every valid target with only its title and no
  metadata line; it is never called `This device`, selecting it clears the
  project, and an invalid target hides it. Selecting a host project leaves
  `No project` unchecked and keeps the separator. Local project rows show the
  saved folder path, or no metadata line when no local root is stored.
- Switching to a device without the selected project clears it and shows the
  notice; switching back keeps the project's saved folder/target intact.
- Device menu covers loading, empty, unavailable, unsupported, and retry.
- Creating a local desktop project requires a chosen folder; browser and phone
  can still create a named project without one. A local project stores its
  folder; a remote project stores its alias and absolute path.
- Editing a remote project's folder keeps its host; `Run on this device` clears
  the target and remote host sessions.
- A linked-host draft or peer SSH draft with `No project` starts remotely
  without `workspaceRoot`; a native SSH draft or a remote conversation whose
  project is gone connects without `workspace`. A failed no-project remote start
  keeps the draft and never runs locally, and an invalid saved target still
  blocks the send. A project's new chat opens on that project's device.
