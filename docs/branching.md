# Branching

Status: implemented, 2026-12-03. This file is the UX contract; `docs/m1.md` →
**Branches** carries the storage detail.

The transcript already keeps a tree inside one chat: editing a prompt or
regenerating a reply stores a sibling **version**, and the reader switches with
`‹ 2 of 2 ›`. What is missing is the other half of the model — taking a chat in
a second direction as a second chat — and one place to see where the branches
are. `docs/m1.md` → **Branches** describes the storage that already exists.

This document is the UX contract for finishing it. `DESIGN.md` remains the
visual contract.

---

## What we copy from ChatGPT

| ChatGPT behaviour | Keep it | Why |
| --- | --- | --- |
| Editing a message makes a version, never an overwrite | **Yes** | Already built. It is the safest model: nothing the reader wrote disappears. |
| Regenerate makes a version of the reply | **Yes** | Already built. Same control, same mental model. |
| Only one path is visible at a time; arrows switch | **Yes** | The transcript stays a transcript, not a graph. |
| Hover a message → **Branch in new chat** | **Yes** | The missing verb. A new chat inherits the context up to that message; the original is untouched. |
| Branches are easy to lose: no tree, no way back | **No** | This is the failure we fix. Every branch keeps a caption back to its origin and appears in one panel. |
| Branch affordance hidden in a `⋯` menu | **No** | The control sits in the turn's action row, one press, and is always visible once a branch exists. |

---

## Vocabulary

One tree, two verbs. The words are user-facing and fixed.

| Word | Means | Where it lives | Never means |
| --- | --- | --- | --- |
| **Version** | Another attempt at the same turn, inside this chat | Sibling message at the same parent | A separate chat |
| **Branch** | A new chat that starts from a copy of this one up to a chosen turn | A conversation row with a fork origin | A version |
| **Branch to new chat** | The action that creates a branch | Turn action row | Switching versions |
| **Branches** | The panel that lists this chat's versions and branches | Chat header | The sidebar |

Rule of thumb: **version = try again here; branch = take it somewhere else.**

Internal names stay as they are — `parentId`, `branchAt`, `branchPath`,
`chooseBranch` — because `docs/m1.md` and the storage already use them. Only the
visible labels change.

---

## The model

```
Invoice subject                         ← the original chat
├─ version 2  "chase email"             ← the path on screen
│  └─ branch  "Q3 plan"                 ← a separate chat, copied to here
└─ version 1  "invoice email"           ← one press away, still in the original
```

- A **version** is a message. It never leaves the conversation.
- A **branch** is a conversation. Its messages are copies, so the two sides can
  never edit each other.
- A branch is a **snapshot**, not a live link: later edits to the original do
  not reach it.
- The caption in a branch is the way back. The panel is the way around.

---

## Flow A — branch from a turn

1. The reader hovers (or focuses) any completed turn, or taps it on touch. The
   action row shows copy, read aloud, regenerate/edit as today, plus
   **Branch to new chat**.
2. The reader presses it. The chat is validated before anything is written:
   - disabled while a reply is streaming or the queue is draining;
   - refused with a sentence at the point of the press when the queue is paused
     or waiting: the branch navigates away, and the queue belongs to the chat it
     was typed into;
   - refused with a sentence at the point of the press when the chat cap or
     message cap would be exceeded;
   - refused with a sentence when the store refuses the write.
3. The new chat is written, then opened. Order matters: navigate only after the
   write resolves, so a failed branch never looks like a success.
4. The new chat opens with the copied turns, the composer focused, and one
   announcement: `Branched to a new chat`. Focus in the composer is the point
   of the action — the reader branched to continue.
5. The original is unchanged. The turn that was branched from now shows its
   branch count permanently (see **Turn row**).

**What is copied.** Exactly the path on screen at that moment — the reader's
version choices included — from the first message through the chosen turn
inclusive. Not the siblings, not the turns after it, not the queue, not the
composer draft.

**What is not copied.** The draft, the queue, the pin, the archive state. The
project is inherited; the new chat is live and unpinned.

**Branching from a prompt versus a reply.** Both are offered. Branching on a
prompt ends the new chat on that prompt, ready for a different follow-up.
Branching on a reply ends it on the reply. Neither auto-sends anything.

---

## Flow B — switch versions (already exists, restated)

An edited prompt or a regenerated reply is a sibling, and the turn shows
`‹ 2 of 3 ›` under it. The control is visible without hover because a reader
who cannot see it cannot know another version exists. Switching is a view
change: nothing is written, focus stays in the row, and the ends disable rather
than wrap. This flow does not change.

One rule is added: a turn may show both a version control and a branch count.
They are different things and read differently — `‹ 2 of 3 ›` under the turn,
`⑂ 2` in its action row.

---

## Flow C — the Branches panel

The header gains one control: a branch glyph, shown only when this chat has at
least one version group, one live branched chat, or a live origin. It opens a
right sheet (bottom sheet on compact) titled **Branches**, described by the
conversation title.

The panel is a map in list form, not a graph. In order:

1. **Ancestry** — only when this chat is itself a branch: one line of chat
   names, oldest first, each a link, ending in the current chat. A branch of a
   branch reads `Invoice subject ← Chase email ← Q3 plan`.
2. **Versions** — one group per branch point on the current path, oldest first.
   The group label is the shared prompt's first line; the meta is `2 versions`.
   Each version is a row with a one-line excerpt; the row in use carries
   `Current`. Selecting a row switches the transcript in place, closes the
   sheet, scrolls that turn into view, and focuses its version control.
3. **Branched chats** — the chats branched from this one, newest first: title,
   message count, relative time, and an open affordance on hover. Selecting one
   navigates to it.

The ancestry line is the way back. There is no second "open original" row; one
route is easier to learn than two.

Why a list and not a drawn tree: a graph would be a second navigation model
competing with the transcript, it gets expensive to keep honest under sync,
soft deletes and archived rows, and the interesting information is "what can I
jump to", which a list answers exactly. Record a design note under
`docs/design/` (indexed in `docs/design/README.md`) if this is ever revisited.

---

## Surfaces

All measurements use the existing scale in `DESIGN.md`. No new tokens, radii,
shadows, colours or type steps.

### Turn row

- One new control, `GitBranch` from the icon set, same 28 px picture / 44 px
  target and the same hover-or-focus reveal as copy.
- Present on completed user and assistant turns. Absent while streaming.
- When the turn has branches, the control is **permanently visible** and shows
  the count as an 11 px `text-m1-2xs` number in `text-m1-ink-3`, 4 px from the
  glyph. An existing path is never a hover secret.
- Disabled while a reply is in flight or the queue is draining, like
  regenerate. Disabled is the made state, not opacity.
- `aria-label` is stable: `Branch to new chat`. The count is not in the name; it
  is in `title` only, so the accessible name does not change under a reader
  mid-press.

### Branch caption

At the top of a branched chat's transcript, above the first day folio, on the
reading column's left edge:

```
⑂  Branched from “Invoice subject”
```

- One button. `GitBranch` 12 px in `text-m1-ink-3`, 4 px gap, then 13 px
  `text-m1-sm`: the words `Branched from` in `text-m1-ink-3`, the title in
  `text-m1-ink-2` with an underline on hover and focus.
- One line, ellipsis; full title in `title`.
- `aria-label`: `Open the chat this branch came from: Invoice subject`.
- The transcript container owns the gap above and below; the caption carries no
  margins.
- It is not dismissible and it is not a toast. It is the branch's provenance and
  its only route back from the transcript.
- The whole caption is one button, glyph included. Its 44 px target comes from a
  pseudo-element, so the 20 px text line does not move.
- Original deleted: plain text `Branched from a deleted chat`, not a button.
- Original archived: plain text `Branched from an archived chat`, not a button.
  Archive removes the chat from the live list, so the caption names that state
  instead of pretending the row never existed.
- Original not synced: plain text `Branched from a chat that isn't here yet`,
  not a button.

### Chat header

- One `GitBranch` control, 28 px picture / 44 px target, immediately left of
  **Copy conversation**. `aria-label` and `title`: `Branches`;
  `aria-haspopup="dialog"` and `aria-expanded` name the panel it opens.
- Shown when the chat has a version group, a live chat branched from it, or a
  live origin of its own. The origin case is what lets a leaf branch — no
  versions, no children — still open its ancestry. A deleted, archived, or
  not-yet-synced origin has no ancestry row to draw, so it does not show the
  control; the panel would otherwise open on "No versions or branches yet." A
  linear chat with no origin keeps the header unchanged.
- On compact the title truncates first; the control keeps its 44 px target.

### Sidebar row

- A branched chat shows a 12 px `GitBranch` in `text-m1-ink-3` before its title,
  4 px gap. Titles stay left-aligned; the glyph is the only indentation.
- The row menu gains **Open original chat** when the origin is a live
  conversation. Absent when the origin is deleted, archived, or not on this
  device yet.
- No nesting, no tree lines. Forks stay in the flat conversation list; the glyph says
  where they came from, the caption says exactly what.

### Branches panel

- `M1Sheet side="right"` on desktop, `side="bottom"` on compact; the existing
  sheet owns the scrim, focus trap, exit and reduced motion.
- Serif title `Branches`, 13 px description = conversation title.
- Section labels: 11 px uppercase mono micro labels, as elsewhere
  (`VERSIONS`, `BRANCHED CHATS`), each followed by its rows at a 16 px group
  gap.
- A version group label is 13 px `font-medium` `text-m1-ink-2`, one line,
  truncated, with `2 versions` at 11 px `text-m1-ink-3` on the right.
- A version row is a full-width button, 12 px horizontal padding, at least 44 px
  tall, one line at 13 px, `Current` as a 11 px tag in `text-m1-ink-3` (not a
  colour-only signal). While versions are disabled, the excerpt and `Current`
  take the disabled ink, not only the row.
- The ancestry line is one row: the current chat keeps `shrink-0 max-w-[60%]`,
  ancestors truncate. At 390 px the name the reader is looking at stays whole.
- A branch row is a full-width button: title (13 px `text-m1-ink`), meta
  `3 messages · 2 days ago` (11 px `text-m1-ink-3`), `ChevronRight` on hover.
- Selecting anything closes the sheet, except opening a child chat, which
  navigates and closes. Focus lands where the destination explains itself: the
  version control for a version, the composer for a branch.

---

## Copy

| Where | String |
| --- | --- |
| Turn action | `Branch to new chat` |
| Turn action, existing branches | `Branch to new chat (2 branches from this message)` in `title` only |
| Header control | `Branches` |
| Caption | `Branched from “Invoice subject”` |
| Caption, origin gone | `Branched from a deleted chat` |
| Caption, origin archived | `Branched from an archived chat` |
| Caption, origin not here | `Branched from a chat that isn't here yet` |
| Panel, section | `Versions` |
| Panel, section | `Branched chats` |
| Panel, group meta | `2 versions` |
| Panel, current tag | `Current` |
| Panel, branch meta | `3 messages · 2 days ago` |
| Sidebar menu | `Open original chat` |
| Announcement | `Branched to a new chat` |
| Refused, chat cap | `You have 50 chats, the most this build keeps. Delete one to branch.` |
| Refused, message cap | `This chat is too long to branch. The limit is 500 messages.` |
| Refused, queue waiting | `Queued messages are waiting above the composer. Send or remove them before changing conversations.` |
| Refused, store | `The branch couldn't be created.` |

No sentence uses the word "fork", "duplicate", "copy", "sibling" or "tree" in
the interface. Those are implementation words.

---

## States and edge cases

| Situation | Behaviour |
| --- | --- |
| Reply streaming, queue draining | Branch and version controls disabled. The live turn belongs to the branch it was sent from. |
| Queue paused or waiting, no stream | Branch is refused before writing, with the queue sentence. The branch navigates away and the queue belongs to its chat. |
| 50 chats stored | Refuse before writing where the document store truncates. Never evict a chat silently to make room; `writeConversations` truncation is not a user action. The synced store does not truncate, so the cap does not apply there. |
| 500-message cap | Refuse before writing when the copied path would exceed it. |
| Store refuses the write | Stay in the original chat, show `The branch couldn't be created.` Nothing is navigated. A branch exists only after its write resolves: a local-only store that cannot write refuses the branch instead of keeping it in memory, because a branch that vanishes on reload would be a path back to nothing. |
| Branch of a branch | Provenance names the immediate parent; the panel shows the ancestry chain. |
| Origin deleted | Caption degrades to plain text; sidebar item disappears. The branch itself is unaffected. |
| Origin archived | Caption says `Branched from an archived chat` as plain text; no sidebar item, no link. The branch itself is unaffected. |
| Origin not synced to this device | `Branched from a chat that isn't here yet` as plain text; no link, no sidebar item. It appears on its own once the row arrives. |
| Two branches from one turn | Both rows in `Branched chats`; identical derived titles are allowed and renameable. |
| Branch at the opening prompt | Derived title equals the parent's, so it becomes `<parent> · branch`. |
| Branch from an empty chat | Not offered: there is no completed turn to branch from. |
| Long title (>52 characters) | Truncate everywhere with the full value in `title`. |
| 390 px | Caption one line + ellipsis; panel is a bottom sheet; sidebar glyph is unchanged. |
| Deleted branch | Its count disappears from the origin's turn; the panel list shortens. |

---

## Accessibility

- Every new control is a real `button` with a 44 px target, reachable by Tab and
  answered by Enter and Space.
- Branch action: stable name `Branch to new chat`; the count is visual and in
  `title`, never in the accessible name.
- Caption: one button whose name is the full sentence, not just the title.
- Panel: `M1Sheet` owns the trap. Rows are buttons, `Current` is
  `aria-current="true"`, and the section labels are real headings so a screen
  reader can jump between them.
- The announcement uses the chat's existing polite status region, once per
  branch, with a sequence number so two identical branches in a row both speak.
- Focus after branching goes to the composer. Focus after switching a version
  stays on the version control. Focus after opening a child chat goes to that
  chat's composer.
- No state is carried by colour alone: the glyph, the count, the `Current` tag
  and the visible controls carry it.
- Reduce motion: no branch-specific animation. The sheet uses the existing
  `duration-260` enter and `duration-180` exit, which collapse under
  `prefers-reduced-motion`.

---

## Data model

No change to `message`. A branch is a conversation whose messages are copies.

- Copy every field except `id`, `conversationId`, `parentId` and `branchAt`.
  Text, role, `createdAt`, `deviceId`, `status` and `attachments` are preserved.
- New ids for every copied message; `parentId` re-points to the copy before it.
- The first copied message is a root: `parentId` absent, `branchAt` absent. It
  must not be a sibling — it is the only continuation of nothing.
- Timestamps are preserved, so day folios in a branch keep telling the truth
  about when the words were said. Order comes from parent edges, not timestamps.
- The branch conversation gets `createdAt = now`, so it sorts at the top of the
  sidebar by activity without rewriting any message time.

Two nullable columns on `conversation`, following the additive-nullable pattern
already used for `pinnedAt`, `archivedAt`, `projectId`, `parentId` and
`branchAt`:

| Column | Holds | NULL means |
| --- | --- | --- |
| `forkedFromConversationId` | The chat this one was copied from | Not a branch |
| `forkedFromMessageId` | The turn the copy ends at | Not a branch |

- One `alter table "conversation" add column … any` each, no drops, no retypes.
  An older client quarantines the unknown columns, keeps syncing them, and
  applies them on upgrade, exactly as `docs/m1.md` describes for `branchAt`.
- The origin's **title is not stored**. It must follow a rename, and a copy goes
  stale. The caption resolves the live row and degrades when it is gone.
- Provenance points one hop: the immediate parent. The chain is walked from live
  rows, bounded by a visited set, and stops at a missing row.

### Pure function

`src/m1/session.ts` gains one function, no React and no storage:

```ts
branchConversation(
  source: ConversationRecord,
  path: readonly Message[],   // the on-screen path, already cut at the branch point
  now: Date
): ConversationRecord        // new conversation + copied messages
```

`path` is passed truncated, with the branch point last, so the function cannot
copy a turn that is not the one pressed. It derives the title, generates ids,
rewires parents, inherits the project and model, and drops pin and archive
state. Tests cover: copy depth, fresh ids, rewired edges, root shape, preserved
timestamps and attachments, inherited project, dropped pin/archive, and the
title rules.

### Repository

`ConversationHistoryRepository` gains:

```ts
branchConversation(conversation: ConversationRecord): Promise<void>
```

It writes the conversation row and all message rows, and rolls the whole write
back if any message fails: each copied message that was already stored is
soft-deleted, then the new conversation row is soft-deleted — the same rollback
`appendMessage` makes, so a half-written branch with orphaned turns never syncs.
The UI navigates only after the promise resolves.

Cap checks live in the caller, before the write: the 500-message cap always,
and `records.length + 1` against `M1_MAX_STORED_CONVERSATIONS` only where the
store truncates (the legacy document). The synced repository keeps every row,
so refusing there would turn a store limitation into a product limit.

### Export

The archive and the conversation JSON name every field they copy and assert an
exact key set. Add the two provenance fields to a conversation's exported shape
so an archive keeps the link, and update the key-set tests. Provenance is
harmless plaintext; it is not on the excluded list.

---

## Implementation plan

1. **Model** — `src/m1/session.ts`: `branchConversation` + tests in
   `session.test.ts`. Prove the copy is linear under `branchPath`.
2. **Storage** — `evoluSchema.ts` (two columns + row types + mapping),
   `evoluConversations.ts` (repository method with rollback),
   `conversationStore.ts` (legacy document round-trip), `export.ts` (key set),
   plus their tests.
3. **Chat shell** — `M1Chat.tsx`: the handler (busy guard, cap guard, write,
   navigate, announce, focus composer), `onBranch` passed to each turn, header
   button, caption, panel state.
4. **Turn row** — `M1Turn.tsx` / `M1MessageActions.tsx`: the control, the
   persistent count, disabled states, stable accessible name.
5. **New surfaces** — `src/m1/chat/M1BranchOrigin.tsx` (caption) and
   `src/m1/chat/M1BranchesSheet.tsx` (panel), composing `M1Sheet`, `M1Button`
   and the existing row styles.
6. **Sidebar** — `M1Sidebar.tsx`: the glyph and the guarded
   `Open original chat` item.
7. **Stories** — extend `m1-chat--branched`; add a branched-from chat, a chat
   with a branch count, and the panel open. Shoot 390 and 1280, light and dark;
   `ui:check`, `ui:contrast`, `ui:hit`, `ui:test`.
8. **Docs** — this file, the Branches section of `docs/m1.md`, the roadmap line.

Definition of done is the repository's: rendered, looked at, compared, gates
green.

---

## Out of scope

- A drawn tree or graph of every branch.
- A global branch map across chats; the sidebar is that map.
- A `Duplicate chat` row in the sidebar menu. Branching is message-level, the
  same as the reference.
- Merging two branches, or sending a branch's answer back into its origin.
- Persisting the reader's version choice across reloads. It is a view today and
  stays a view.
- Branching a chat that has no completed turn.
- Importing a branch back into the original as a version.

---

## Review questions

1. **Cap.** Keep 50 chats and refuse, or raise it? Recommendation: keep and
   refuse. A silent eviction to make room for a branch is worse than a sentence.
2. **Title.** Derive from the branch point (recommended), or keep the parent
   title and rely on the glyph? Derived titles are distinguishable in a list and
   renameable; identical titles are the reference's weakest point.
3. **Origin on the turn.** Persistent `⑂ 2` on every turn that has branches
   (recommended), or only in the panel? Persistence is what makes the path
   findable later.
4. **Caption.** Keep it permanently (recommended), or only until the first
   message is sent? Permanence costs one quiet line and keeps the way back.
