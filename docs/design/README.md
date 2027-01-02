# Design

This directory holds the parts of the visual system that are not code.

| File | Purpose |
| --- | --- |
| `../../DESIGN.md` | The contract: locked direction, tokens, scales, rules |
| `design-full.md` | The full design contract. `DESIGN.md` is the compact map; read a section here when you need its detail |
| `agent-ui-composition.md` | Primitive inventory, layout patterns, and composition rules |
| `chatgpt-parity.md` | Structural chat rules: what renders, not how it is painted |
| `connections.md` | The Connectors page: tiles, provider marks, the connect sheet and its copy |
| `f2-theme.md` | The approved F2 theme: teal and peach palette, Archivo and Bricolage Grotesque, hard borders and offset shadows. Theme only — status `approved` |
| `files-explorer-square.md` | The accepted exception making file explorer surfaces square |
| `quiet-instrument.md` | The approved direction change that superseded Paper Desk |
| `sidebar-card.md` | Superseded sidebar card proposal, kept for history |
| `sidebar-flush.md` | The accepted flush sidebar column amendment |
| `sidebar-porcelain.md` | Proposed sidebar palette amendment, status `proposed` |
| `reference/` | The golden screenshots. The visual regression baseline |

## The reference set

`reference/` is owned by `bun run ui:update`. That command builds Storybook and
regenerates every snapshot from the committed story fixtures. `bun run ui:test`
compares the current rendering against those files and fails on a difference
larger than 0.2 % of pixels.

Do not hand-edit or hand-add images here. If a screen needs to be in the set,
add its story id to `REFERENCE_STORIES` in `scripts/ui-capture.ts` and run
`bun run ui:update`.

```
bun run ui:loop -- --story m1-chat--empty                 render + gate one screen
bun run ui:shot -- --story m1-chat--empty --widths 1280   look at one screen
bun run ui:test                                            verify the set
bun run ui:update                                          accept the rendering
bun run ui:refs                                            duplicate/stale guard
bun run ui:fresh                                           references vs the base branch
bun run ui:budget                                          fail on design-budget excess
bun run ui:rhythm                                          measure the spacing rhythm
bun run ui:hit                                             cover the geometry not in the rules
```

`ui:rhythm` is a separate rendered gate. It needs the static Storybook build and
the Playwright Chromium binary, so it is not part of `ui:check`; the full order
on a fresh machine is:

```bash
bun run build-storybook
bunx playwright install chromium
bun run ui:check && bun run ui:rhythm
```

`ui:rhythm` measures the chat and sidebar boundaries named in `DESIGN.md` →
Spacing at 1280×800 and 390×800. It prints expected, actual and delta for every
assertion and exits non-zero outside ±1 px. It uses fixtures only, like the rest
of the suite; no build means a clear error, not a skipped check.

A fresh clone needs a Storybook build and a Chromium browser before any of this
works:

```bash
bun run build-storybook
bunx playwright install chromium
```

Updating the set is a deliberate act: it produces a diff of 408 images, which
is exactly the review signal a silent restyle should generate.

## Coverage

The reference set captures 104 M1 stories, two themes (light and dark), two
widths (390 and 1280) — 416 images:

- chat: empty, conversation, two days, short exchanges, branched, branched with
  files, regenerated, regenerated later, regenerate failed, failed turn, agent
  failed turn, unanswered prompt, long markdown, interrupted, trust failure,
  trust unreachable, saved here, certificate notice, voice over chat, phone
  voice deck
- chat files: ready, empty, unavailable, and the four preview states
- agent surface: settled transcript, failed tool, denied tool, long trace, long
  trace failed, live run, permission draft, tool only
- project home: empty, instructions, folder and files, phone edges
- connectors: connected, empty, consent, and waiting
- turn: actions revealed
- auth: signed out, password step, sign up, Google pending, Google error, verify
  email, native trouble, native forgot password (initial and sent), native
  waiting, create account (loading and error), recovery key (initial, saved,
  refused), devices and sessions, unavailable
- settings: default, larger text, local failure, instructions, data, trust,
  export
- sidebar: settings, account menu, archived, pinned and archived, projects
- sidebar width: drawer open
- overlays: command palette (resting and searched), sheet center, help and about
- composer: document staged (with and without a prompt), document failed send,
  queued, sent, dictation ready, dictation recording, dictation unavailable,
  voice ready
- voice: listening, level, muted, transcribing, thinking, speaking, error
- voice phone: transcribing, thinking, speaking, muted, stopped, and deck
  listening, speaking, thinking, muted

`M1/Sidebar width` also has desktop-only `Rail 240` and `Rail 420` stories. They
are captured ad hoc at 1280 and are deliberately absent from this set: at 390
they render the same drawer frame as `Drawer open`.

The legacy router app (`pages--*` stories) is **not** in this set. It predates
the Paper Desk contract and is tracked as migration debt; freezing it here would
make the inconsistency the target. See `DESIGN.md` → Scope.

The 834 px tablet width is available ad hoc via `ui:shot --widths 834`, but is
not committed: it duplicates the desktop layout for most screens.

Desktop-only evidence that would duplicate the phone frame at 390 is also ad
hoc, not in the set. The sidebar rail's 240/420 states live in
`M1SidebarWidth.stories.tsx`; `ui:fresh` treats that file as a soft input
because its reference story, `Drawer open`, is still checked by `ui:test`. Do
not add a second reference story to that file without a new reference rule.

## Rules

- **Fixture data only.** These images are published in a public repository. No
  real conversations, addresses, account identifiers, or recovery material.
- **Snapshots are platform-specific.** They are captured and verified on
  macOS. CI runs `ui:check` but not `ui:test`, to avoid a permanently red
  pipeline from font rasterisation differences.
- **A direction change is a document, not a screenshot.** Replacing the
  reference set is not how a direction changes. `DESIGN.md` is.
