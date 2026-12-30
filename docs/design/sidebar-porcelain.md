# Sidebar — Porcelain

Status: **proposed** — 20 December 2026. Amends DESIGN.md, the light palette in
`docs/design/f2-theme.md`, and the sidebar label and row rules in
`docs/design/sidebar-flush.md`. The dark theme is unchanged. The sidebar stays a
flush column: no gutter, no radius, no shadow, 280 px default (240–420).

## Why

The F2 light theme is warm cream and sand with a peach selection wash. It reads
soft and document-like, which fits the transcript but hides two facts the rail
must state while a reader scans history:

- which chats run on a remote device;
- what that device is called.

Porcelain moves the light planes to cool neutrals so the teal signal carries
selection and remote state. Peach stays only on the user's own turn. The rail
gains a compact trailing device tag, a leading glyph slot with meaning, and a
chat header pill that states the device in full.

## Light palette

Values are HSL channel triples consumed as `hsl(var(--m1-*))`.

| Token               | Value               | Hex       | Role                            |
| ------------------- | ------------------- | --------- | ------------------------------- |
| `--m1-canvas`       | `60 11.1% 98.2%`    | `#FBFBFA` | Thread canvas                   |
| `--m1-rail`         | `120 9.1% 95.7%`    | `#F3F5F3` | Sidebar column                  |
| `--m1-rail-hover`   | `120 7.3% 92%`      | `#E9ECE9` | Row hover                       |
| `--m1-surface`      | `0 0% 100%`         | `#FFFFFF` | Menus, composer, raised plane   |
| `--m1-surface-2`    | `120 8.3% 95.3%`    | `#F2F4F2` | Secondary plane                 |
| `--m1-user`         | `34.3 80.8% 89.8%`  | `#FAE8D0` | User turn only                  |
| `--m1-ink`          | `170 15.8% 7.5%`    | `#101615` | Primary text                    |
| `--m1-ink-2`        | `161.5 10.9% 23.3%` | `#35423E` | Secondary text                  |
| `--m1-ink-3`        | `152.3 6.7% 38.2%`  | `#5B6862` | Tertiary text, inactive glyphs  |
| `--m1-ink-4`        | `152.3 5.1% 49.6%`  | `#78857F` | Disabled mark ink only          |
| `--m1-line`         | `135 7.7% 89.8%`    | `#E3E7E4` | Hairlines and dividers          |
| `--m1-line-strong`  | `154.3 5.6% 51%`    | `#7B8983` | Control boundaries              |
| `--m1-signal`       | `175.3 77.4% 26.1%` | `#0F766E` | Filled primary control          |
| `--m1-signal-hover` | `175.8 79.4% 21%`   | `#0B605A` | Primary hover                   |
| `--m1-signal-soft`  | `168 34.9% 91.6%`   | `#E2F1EE` | Every selection and active wash |
| `--m1-signal-text`  | `175 79.2% 20.8%`   | `#0B5F58` | Signal ink on light planes      |
| `--m1-on-signal`    | `0 0% 100%`         | `#FFFFFF` | Ink on a filled signal control  |

Rules:

- `--m1-signal-soft` is the only selection wash. Peach no longer marks
  selection anywhere; `--m1-user` is reserved for the user's turn.
- The light user bubble is `#FAE8D0`, one step lighter than the prototype's
  `#F7D9A8`, so ink-2, ink-3 and line-strong clear their contrast floors on it.
- `--m1-signal` / `--m1-signal-hover` are fills, never text on a light plane.
  Text uses `--m1-signal-text` (6.5:1 on signal-soft, 7.3:1 on surface).
- `--m1-ink-3` holds 5.3:1 or better on surface, rail and canvas. `--m1-ink-4`
  is a disabled mark ink and never labels text.
- `--m1-line-strong` holds 3.3:1 or better on surface, rail and canvas.
- The dark theme keeps every F2 value. `--m1-verify-soft` and signal-soft are
  close in lightness; the verify icon and text still carry status, and the two
  tokens stay separate.
- F2 elevation is unchanged: hard offset shadows, 2 px ink borders on key
  surfaces, no soft shadows, no gradients, no blur.

## Header and search

- The header carries the wordmark and one control: collapse on desktop, close
  on the phone drawer. The header search icon is removed.
- A search row sits under the header, 8 px above New thread: 32 px desktop /
  44 px phone, radius `m1-sm`, `--m1-surface-2` fill, search glyph, the label
  `Search`, and a `⌘K` keycap. It opens the same palette as before; the
  shortcut is unchanged.
- New thread stays 32 px desktop / 44 px phone, radius `m1-sm`, the pen glyph
  and the label. It is not a rail row, and it is not a filled primary button:
  at rest it is a quiet rail action with a transparent fill, `--m1-ink-2`
  label and `--m1-signal-text` pen. While the blank New thread surface is on
  screen it takes the same quiet selected wash as destination rows
  (`--m1-signal-soft` fill, `--m1-ink` label), with no border in either state.
  The wash marks the current surface; New thread is never solid filled.
- Connectors stays a rail row, 8 px under New thread, outside the scroll area.

## Rows

Geometry, row heights, gaps and text rail stay as recorded in
`sidebar-flush.md`. Row weight stays 500 in every state; selection never
changes weight.

- **Leading glyph slot (14 px, desktop chat rows).** A chat shows `GitBranch`
  when it was forked from another chat, and `MessageSquare` otherwise. Inactive
  glyphs are `--m1-ink-3`; the selected row steps them to `--m1-signal-text`.
- **Running thread.** A reply continues in the background when the user opens
  another thread or starts a new one; rows, New thread and thread creation stay
  enabled while a reply runs. Only the running row gains a thin rotating signal
  arc (2 px, 1.65 s linear, low-opacity full track and solid moving arc) around
  the whole row; its leading glyph does not change. Motion is removed under
  `prefers-reduced-motion`.
- **Project row.** The disclosure chevron stays outside the pill's 8 px inset,
  and its 44 px touch target sits above the name's hit area so a tap around
  the chevron expands the project. Inside the row a `Folder` / `FolderOpen`
  glyph (15 px) precedes the name. When one of the project's chats is
  selected, the folder glyph steps to `--m1-signal-text` without changing the
  project title's weight or ink.
- **Selected row.** `--m1-signal-soft` fill, title and glyphs stepped to
  `--m1-signal-text`, plus a 2.5 px `--m1-signal` bar on the pill's left edge
  (inset 8 px top and bottom, radius 0 2px 2px 0). A selected project page uses
  the same fill and bar.
- **Device tag (remote only).** A thread runs on this device by default, so a
  local row carries no mark. Only a remote target is named: a `Server` glyph
  (11 px) plus the project's saved SSH alias, in `--m1-signal-text`, weight
  600, `title` and `aria-label` `Runs on <alias>`.
  - The tag sits on a remote project row and on root thread rows that belong
    to it — Pinned, Threads, Archived. Nested rows under the project omit the
    tag because the parent project row already names the target.
  - Hover and focus-within fade the device tag out while the kebab appears in
    the same trailing slot, so the row never shifts. Touch keeps both visible
    and the row reserves the existing 44 px action width.
- **Section labels.** Sentence case, `text-m1-2xs` 11/16, weight 600, tracking
  0, `--m1-ink-3`. No uppercase. This one style names Pinned, Projects, Threads,
  Archived and every settings group.
- **Terminology.** The user-facing noun is Thread: `New thread`, the `Threads`
  section, `Open thread <title>`, `Thread actions`, and `No threads yet`, with
  counts read as `thread` / `threads`. Internal record names (`ConversationRecord`)
  and test ids stay unchanged.
- **No visible counts.** Project rows and the Archived disclosure drop their
  numeric count. The number stays in the accessible name
  (`Archived, 3 threads`; `Pilot renewal, 2 threads`) so screen-reader and menu
  users keep it.

## Thread header device pill

The right cluster of the chat header carries a static device pill before the
chat actions:

- Local: `--m1-surface` fill, 1 px `--m1-line` border, `Laptop` glyph and
  `This device`, `--m1-ink-2` at 12 px weight 600, radius 8 px, height 28 px.
- Remote: `--m1-signal-soft` fill, no border, `Server` glyph and the SSH alias,
  `--m1-signal-text`.
- It is status, not a menu: a thread's device is fixed by its project's saved
  target, and changing it would be a new project target, not a per-chat choice.
- It replaces the `Remote · alias` line under the title and carries the
  `m1-chat-remote` hook. The existing remote-command rules control stays beside
  it for remote chats.

## What does not change

- Geometry, width token, range, clamp, drag grip and stored width.
- Collapsed 64 px rail and phone drawer behaviour, except that the active
  project's tooltip names its device.
- Chat sheet, composer, transcript and every F2 elevation and border rule.
- Dark theme tokens.
- Remote run semantics: a remote chat with `No project` runs in the target's
  app-managed folder, and a draft never falls back to a local run.
- Focus rings, menus, confirmation dialogs and keyboard paths.

## Rejected alternatives

| Option                                  | Why not                                                                 |
| --------------------------------------- | ----------------------------------------------------------------------- |
| Keep cream, add a device badge          | Two unrelated accents compete; the badge reads as an alert.             |
| Write `This device` on every local row  | Truncates titles at 280 px and adds noise to the common case.           |
| Put the device on a second line         | Doubles row height and breaks the 32 px rhythm.                         |
| Let the header pill switch the device   | A chat runs where its project runs; a menu here would promise a move.   |
| Count pills on every section            | Chrome without a decision; accessible names keep the number.            |
| Bold the selected title                 | Weight would carry state and shift the row on selection.                |
| Adopt soft shadows with the cool planes | F2 elevation is hard offset ink; the palette change does not reopen it. |

## Consequences

- `src/m1/m1.css` light tokens change; `src/m1/tokens.test.ts` and
  `ui:contrast` must be updated and pass. `ui:check` must confirm
  `--m1-ink-4` is still used only for marks.
- The sidebar needs the per-project remote targets already held by the chat
  shell; no new store or schema.
- Every reference frame containing the rail or the chat header is regenerated
  once through `bun run ui:update`.
- `sidebar-flush.md` remains the geometry source; where it names uppercase
  labels, section counts or peach selection, this document supersedes it.
