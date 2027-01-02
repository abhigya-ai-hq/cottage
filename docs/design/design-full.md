# DESIGN.md

The visual contract for Cottage. Loaded into every agent session.

If this file and the code disagree, **this file is correct and the code is a bug.**

---

## Scope

Applies to `src/m1/**` — the whole product surface. The legacy router app was
removed, so there is no second direction to keep out of `src/m1` and no styling
to port into it. A marketing surface, when it exists, is covered separately by
the marketing reference.

What renders on the default chat path — metadata, copy length, control
ownership — is governed by [`docs/design/chatgpt-parity.md`](chatgpt-parity.md).
That file changes structure, never the direction below.

## Words users see

User copy names outcomes, never mechanisms. The approved vocabulary lives here.

| Never in user copy                                         | Say instead                              |
| ---------------------------------------------------------- | ---------------------------------------- |
| Evolu                                                      | your account, chats saved on this device |
| relay                                                      | our servers                              |
| sync                                                       | save to your account                     |
| router                                                     | AI service                               |
| digest, fingerprint                                        | security fingerprint                     |
| attestation                                                | security check                           |
| admission                                                  | device approval                          |
| Account Secret, device key, certificate, envelope, locator | Cottage's saved key on this device       |
| workspace                                                  | account                                  |
| agent                                                      | Cottage                                  |
| tool, tool call                                            | action                                   |
| branch                                                     | version                                  |
| provider, connector                                        | app                                      |
| session                                                    | signed-in device                         |
| revoke                                                     | sign out, turn off                       |
| build                                                      | version                                  |
| client                                                     | app                                      |

Reword security facts; never remove one. A term may stay when it is the only
accurate word, but then the sentence must explain it in plain language.

## Locked

**Direction: Quiet Instrument.** Paper sheets on a cream desk, ink text, one
teal signal, peach on the light user bubble, Bricolage Grotesque for display and
Archivo as the product's voice, and hard geometry: 2 px ink borders, offset
shadows, 9 px controls, 14 px panels, 18 px composer, bubbles and dialogs. The
composer is an instrument, the answer has an author, and the transcript is one
symmetrical reading column.

The structure is Quiet Instrument's, recorded in
[`docs/design/quiet-instrument.md`](quiet-instrument.md), which
superseded Paper Desk. Its palette, typefaces and geometry are superseded by
the F2 amendment below.

**Approved amendment: F2 — Teal + Peach.** The F2 theme replaces the palette
and the typefaces — cream, paper, teal and peach instead of grey-white and
coral, and Archivo and Bricolage Grotesque — and nothing else.
The reading column, the flush rail, the composer's shape, the spacing scale,
the type steps, the contrast floors and the motion rules are unchanged. The
values and the scope boundary are in
[`docs/design/f2-theme.md`](f2-theme.md).

- Do not propose, rename, or replace a visual direction.
- Do not run a design pass.
- Do not restyle a screen to "freshen" it.
- Do not treat an existing screen as evidence that the direction is unresolved.
- Never add or reintroduce the circular seal mark (ring, centre dot, short tail; formerly `M1Seal`) anywhere in the app.

A change to this direction requires a new file in `docs/design/` approved in
review — not a commit message, not a prompt.

Baseline: commit `e4b3128`.

---

## Type

Six steps for interface text, plus four scoped roles. Nothing else exists.

| Step    | Token                       | Size  | Line-height              | Role                                      |
| ------- | --------------------------- | ----- | ------------------------ | ----------------------------------------- |
| micro   | `text-m1-2xs`               | 11 px | 16 px                    | Uppercase labels, mono digests            |
| small   | `text-m1-xs` · `text-m1-sm` | 13 px | 20 px                    | Sidebar items, secondary text, timestamps |
| body    | `text-m1-body`              | 15 px | 24 px (chat prose 26 px) | Message text, inputs, descriptions        |
| title   | `text-m1-title`             | 17 px | 22 px                    | Dialog titles, section headings           |
| heading | `text-m1-heading`           | 22 px | 28 px                    | Screen headings                           |
| display | `text-m1-display`           | 30 px | 36 px                    | Screen headlines                          |

`m1-xs` and `m1-sm` are aliases for the same 13 px step. They exist because
the codebase grew two names before the scale was fixed; use either.

**Scoped roles.** Not steps in the scale. Each owns one job, and adding a role
is an escalation, not a design decision:

| Role  | Token                                | Size       | Used by                                              |
| ----- | ------------------------------------ | ---------- | ---------------------------------------------------- |
| Hero  | `text-m1-hero` · `text-m1-hero-lg`   | 36 / 44 px | `M1EmptyState`, the `AuthPageLayout` brand statement |
| Code  | `text-m1-code`                       | 26 px      | Recovery-key display                                 |
| Brand | official horizontal lockup         | 17 / 24 / 30 px | `M1Wordmark`                                         |

Weights: **400 / 500 / 600** (`font-normal`, `font-medium`, `font-semibold`),
plus **700** (`font-bold`) on the display face only. No others.

**Faces.** Body and interface text is Archivo at 400 / 500 / 600. Display —
h1–h3 and markdown headings — is Bricolage Grotesque at 700, carried by
`--m1-font-display`. The wordmark is the official SVG horizontal lockup, not
type.

**One role, one size.** A page `<h1>` is `display`. A sheet, dialog, alert or
section title is `title`. A description is `body`; a hint, timestamp or
secondary line is `small`; an uppercase label is `micro`. A component never
takes a title step from its caller: the step belongs to the role.

**Settings is the one documented scale exception.** It is a panel on the desk,
not a headline, so it runs 22 / 15 / 13 instead of the full scale and has no
page `<h1>`: a section heading is 22 px (`text-m1-heading`), a row label and
an inline dialog title are 15 px (`text-m1-body`), and a hint, a section note
and metadata are 13 px (`text-m1-xs`). The hierarchy is carried by weight and
spacing, never by a fourth size, and no other surface may borrow this one.
Every other page `<h1>` stays `display`; `src/m1/tokens.test.ts` asserts that,
the Settings 22/15/13 split, and that no heading outside Settings takes the
`body` or `xs` step.

- Measure: 50–75 characters at the **standard** text size. Target ~65. The
  larger steps scale the type but not the reading column, so the measure
  tightens to about 45 characters at `larger`; that is the accepted trade for
  the reader who needs larger text, not a second target.
- Prose is never centred beyond two lines.
- `text-xs`, `text-sm`, `text-base`, `text-lg` and arbitrary `text-[...]`
  values are banned on every M1 surface — `src/m1`, the components it renders,
  and its fixtures. `ui:check` fails on them.
- Serif (`--m1-font-serif`, written `font-m1` or `.m1-serif`) is reserved for
  one role: the auth brand statement. It is never the product voice. Closed
  list:

  | Role                     | Where                           |
  | ------------------------ | ------------------------------- |
  | The auth brand statement | `AuthPageLayout`, both variants |

  The wordmark is the official SVG horizontal lockup. h1–h3, screen titles,
  sheet titles, the empty-state hero, markdown headings, account monograms,
  buttons, labels, inputs and navigation take a sans face: Bricolage Grotesque
  for h1–h3 and markdown headings, Archivo for the rest. An additional serif
  role is an escalation, not a style choice.
  `### Serif` below states the weight and face.

- Mono (`--m1-font-mono`) is for codes, digests, and uppercase micro labels.

**One platform floor.** On a coarse pointer, fields are 16 px in `m1.css`:
every input, every textarea (including the composer's), and every
`.m1-field-input` (text fields, textareas, the export select). iOS Safari zooms
the page when a focused control is under that size and does not zoom back out,
so 15 px cannot hold there. 16 px is a floor, not a step: it exists only inside
a `(hover: none) and (pointer: coarse)` block on a form control, and `ui:check`
rejects it anywhere else. The start-sheet composer input's 17 px `md` step
loses one pixel to it on a coarse pointer rather than gaining a second,
width-split rule.

The composer's reply-length select is the recorded exception: it stays 13 px at
rest, because 16 px in the 13 px chrome row reads as body text beside the model
name, and rises to 16 px on focus, which is what the zoom rule measures. The
focus rule is the literal 16 px, not `1rem`, so a larger text setting cannot
turn it into an 18 px jump.

### Serif

**The serif weight is 600, everywhere.** 400 is the inherited default and is
never a serif weight; 500 is a sans weight. Every serif line — `font-m1` or
`.m1-serif` — sets `font-semibold`. There is no below-600 exception; a second
500 fails `bun test`.

A serif heading that reads heavy in dark is a contrast problem — solve it with
the ink tokens, never by dropping weight per theme.

The face is the **platform's own**, not a bundled file:

```css
--m1-font-serif:
  ui-serif, "New York", "Iowan Old Style", "Palatino Linotype", Palatino, Georgia, serif;
```

`ui-serif` is first and wins wherever it is understood: New York on Apple
platforms, and on Windows and Linux the platform's default serif — Times New
Roman in a typical Windows WebView, fontconfig's choice on Linux. The named
faces after it are a **fallback for engines that do not understand `ui-serif`**.
They do not choose the Windows or Linux face today, and the chain is not a
per-platform preference; only macOS gets New York, the face the chain leads
with.

The consequence is accepted deliberately: the auth statement changes width and
texture between macOS, Windows and Linux. Nothing may depend on that width:

- No fixed-width serif box in px or rem, and no clipped or truncated serif
  line. Containers size to their content and titles wrap (`text-wrap: balance`).
- No layout measured from serif text in absolute units.
- A `ch` measure is not a fixed width — it is defined by the winning face's
  "0" glyph, so it scales with the face and is the right unit for a serif
  measure. The auth statement (`max-w-[16ch]` and `max-w-[24ch]`) uses it on
  purpose and conforms.

Bundling a serif contradicts the locked direction ("system serif"), so it is a
direction change rather than a font tweak: it needs an approved file in
`docs/design/` and its licence in `THIRD_PARTY_NOTICES.md`.

---

## Spacing

Six steps. Containers own spacing; children never do.

| Value | Use                       |
| ----- | ------------------------- |
| 4 px  | Icon ↔ label, tight pairs |
| 8 px  | Items within a line       |
| 12 px | Control padding           |
| 16 px | Items within a group      |
| 24 px | Between groups            |
| 32 px | Page padding              |

**Budget: six distinct values per surface.** That is the cardinality of the
scale, not a round number. A seventh distinct value cannot be a step: it is
either off-scale or a second name for a step already in use. Counting alone is
not enough — six arbitrary values pass a budget of six — so `ui:check` tests
membership, not only count. A surface above six is over budget; the report
prints the value count against the six-value budget.

**Permitted values: 4, 8, 12, 16, 24, 32 px.** Nothing else. 20 px is a multiple
of 4 and is still not a step: "on the 4 px grid" is not the test, the scale is.

**Documented exceptions.** Neither is a spacing step:

- **Layout constants** position a surface rather than space its children:
  viewport, percentage and `calc()` values, such as the command palette's 18vh
  top offset. The gate reports such a value as geometry and excludes it from the
  value budget; a margin that carries one is still a margin violation. The
  reading column, gutter and header height in the token index are layout
  constants of the same kind.
- **Zero** is a reset, not spacing: `first:mt-0` cancels a margin the container
  would otherwise stack. Resets are reported, not counted as values, and are
  legitimate only where the container owns the gap.

Rules:

- Use `display: flex; gap` on the parent. `mt-*`, `mb-*`, `my-*`, `ms-*`,
  `me-*` and `space-x/y-*` are banned as a spacing mechanism: the container owns
  the gap. A zero margin is a reset, not a step.
- **Group gap ≥ 2 × item gap.** Preferably 3×. This is the grouping cue; it is
  perceived in ~88 ms and it overrides colour.
- Prefer space to a new container. A border or card groups more strongly than
  space and over-groups if nested.
- Whitespace is spent unevenly: generous around the reading column and
  composer, tight in the sidebar. Uniform generosity hurts task density.

### Chat rhythm

One exchange is a container with a 16 px gap; exchanges are 32 px apart. Every
boundary below is measured on the committed stories by `bun run ui:rhythm` at
1280×800 and 390×800 with a ±1 px tolerance.

| Boundary                                                      | Value                           |
| ------------------------------------------------------------- | ------------------------------- |
| User turn bottom → answer top                                 | 16 px                           |
| Answer bottom → next bubble top                               | 32 px                           |
| Day divider block (space + label + space)                     | 80 px (32 + 16 + 32)            |
| Last reply → composer top edge (visible sheet/console border) | 32 px                           |
| Transcript top padding                                        | 24 px                           |
| User bubble padding                                           | 12 px horizontal, 8 px vertical |

The phone action strip is part of the user turn, not of the gap. On a phone the
edit and branch controls sit in flow under the bubble; from 768 px up they are
absolutely positioned beside it. The 16 px boundary is therefore measured from
the user turn's bottom edge, which is the bubble's own edge on a desktop and the
strip's on a phone. Do not add the strip's height to the gap.

The transcript ends at the composer top edge (the visible sheet/console border).
What sits below that edge is the shell's own inset, owned by the shell, not a
boundary of this contract.

Sheet heights are not spacing. The thread sheet has a **112 px minimum height**,
which is a size constant: the minimum of one control, not a gap between two
things, so it does not enter the six-step budget. The start sheet has no minimum;
it is content-sized and renders 60 px at 1280×800 and 58 px at 390×800 in
`m1-chat--empty`. Those numbers describe its content, not a step to enforce.

### Sidebar rhythm

| Boundary                                 | Value                                    |
| ---------------------------------------- | ---------------------------------------- |
| Window edge → content                    | 16 px                                    |
| Text rail (labels, row titles, wordmark) | 32 px, desktop and phone                 |
| Content edge → row pill                  | 8 px inside the content (24 px absolute) |
| Row title inside the pill                | 8 px                                     |
| Column divider                           | 1 px `border-m1-line`                    |
| Column radius                            | none                                     |
| Column shadow                            | none                                     |
| Section label bottom → first row top     | 12 px                                    |
| Row height (conversations, settings)     | 32 px desktop, 44 px phone               |
| Row to row                               | 4 px (pitch 36 px desktop, 48 phone)     |
| New thread → Connectors                  | 8 px                                     |
| Section to section                       | 24 px                                    |
| Nav top padding                          | 24 px                                    |

The rail is one flush column attached to the window's top and left edges, full
height, divided from the chat by a single 1 px hairline. There is no gutter, no
radius and no shadow. One app-level band can sit above it: the
device-certificate strip spans the rail and the canvas and the workspace starts
below its bottom hairline. `docs/design/sidebar-flush.md` records the
amendment, the strip and the geometry; it supersedes the earlier card. The content inset is 16 px, the
row pill sits 8 px inside it and the title 8 px inside the pill, so labels, row
titles and the wordmark share one 32 px text rail in both frames. Collapsed, the
same column is 64 px wide; the peeked history opens at its right hairline.

Section labels are one style everywhere they name a group — Pinned, Threads,
Projects, Archived and the settings sections: 11/16 at weight 500,
uppercase, `0.06em` tracking, tertiary ink. A conversation title is never
uppercased. Every row is weight 500, so weight never carries state: the selected
row is the same pill filled with `--m1-signal-soft` and stepped to primary ink,
and that ink step belongs to selection alone. Hover keeps a row on secondary ink
and tints only the fill, with `--m1-surface-2`, so a hovered row cannot read as
the selected one: the coral wash is the only fill that means "this is the one".

The 4 px row gap sits under the 20 px line box, so the row's own pill — not the
gap — is what reads as the list. Proximity alone would leave the rows loose
text; the 32 px desktop row and its fill keep them one bounded list. Connectors
is a destination beside New thread, not a section, so it takes 8 px rather than
the 24 px section gap. The footer
carries no divider: its vertical separation is the nav's 8 px bottom padding
above it and the 64 px footer's own centring around the account row, while
`px-4` is the horizontal inset. The wordmark runs at the `md` brand step so the
56 px header holds a publisher's mark rather than a label.

Projects is the one list that does not take the conversation row step. Its
disclosure is a 20 px line inside a 30 px card on a desktop (46 px on a phone),
so the project list pitches 38 px there and 54 px on a phone. It is a
disclosure card, not a conversation row; forcing the 36/44 row would enlarge
the card rather than calm it.

### Enforcement

`ui:check` → `layout-spacing` rejects an off-scale `gap-*`, `p*` or `space-*`
value in `M1Chat.tsx`, `chat/**`, `M1Composer.tsx` and `M1Sidebar.tsx`. It also
rejects the two bypasses that carry spacing without a utility name: an arbitrary
property (`[gap:10px]`, `[padding:13px]`, `[margin-left:7px]`) and an inline
declaration (`style={{ gap: 10 }}`, `style={{ padding: "13px" }}`). Those forms
are a violation whenever the value is an absolute length, even when it equals a
step: the token is `gap-4`, not `gap-[16px]` or `gap: 16`. Numeric JSX values
are read as px. `calc()`, `env()`, percentages and variables remain layout
geometry.

The baseline records what still violates the rule: **17 gap/padding uses** in
those four files (2, 6, 10, 18 and 64 px) when this contract landed. Only a
new value or a new use fails; replacing one of them with a scale step shrinks the
baseline without failing. The 64 px inset is the wide layout's rail clearance:
it stays recorded as a violation until the shell is converted, not exempted.

The rule is scoped to those files on purpose. The rest of `src/m1` still carries
off-scale padding and is a follow-up; a surface outside the scope is not fixed
by this gate. `bun run ui:rhythm`
measures the rendered boundaries above, after `bun run build-storybook`. It is
a separate gate because it needs the static build and a Chromium binary; see
`docs/design/README.md` for the order.

### What the spacing gate can and cannot see

`ui:check` reads the source text of `src/m1/**/*.tsx`, not the rendered tree. A
utility on an element that `opacity-0` hides, or in a branch that never runs,
still counts; a class assembled at runtime is missed. It strips comments, so a
utility named in prose is not a use. The static unit is the source file, not the
surface: a file that renders two surfaces is measured as one.

The scan reads literal declarations. A spacing value held in a variable and
passed to `style` or a class builder, computed at runtime, or set from a
stylesheet rather than a utility or an inline literal is missed. Arbitrary
property values and inline declarations are parsed for absolute lengths only;
anything with a computed value is treated as geometry, by design. An
`!important` suffix is stripped before parsing. `inset-*` positions a surface
rather than spacing its children, so it is a layout constant and is not
charged.

Rendered visibility and the rendered distinct-value budget belong to `ui:shot`,
which walks the DOM of a story. `ui:rhythm` asserts the named boundaries above;
it does not measure every gap. Neither tool sees a state no story captures.

---

## Radii

Four values, one bubble shape.

| Value  | Use                                             |
| ------ | ----------------------------------------------- |
| 9 px   | Controls: buttons, inputs, chips, menu items    |
| 14 px  | Panels: cards, sheets, menus, popovers          |
| 18 px  | Composer, bubbles, sheets, dialogs, code blocks |
| 999 px | Pills, avatars, status dots                     |

`rounded-m1-bubble` is 18 px on all four corners. A bubble has no tail.

Nested rounded surfaces are **concentric** — the inner arc must share the outer
arc's centre:

```css
.inner {
  border-radius: max(0px, calc(var(--radius) - var(--pad) - var(--border)));
}
```

A border counts as part of the gap. Keep every radius ≤ half the shortest side
of its box; above that CSS scales the radius silently and the `calc()` is wrong.

---

## Surfaces

Five planes, one warm family: a cream desk, a sand rail, a paper sheet, a sand
well, and a peach turn. Never invent a sixth.

> **Token format.** Every `--m1-*` colour is an HSL channel triple
> (`30 8% 10%`), not a hex string. Always consume it as
> `hsl(var(--m1-ink))`. Writing `color: var(--m1-ink)` is invalid CSS and the
> declaration is silently dropped. The hex values below are reference only.

| Token            | Light     | Dark      |
| ---------------- | --------- | --------- |
| `--m1-canvas`    | `#FBFBFA` | `#0F1514` |
| `--m1-rail`      | `#F3F5F3` | `#161D1C` |
| `--m1-surface`   | `#FFFFFF` | `#25312F` |
| `--m1-surface-2` | `#F2F4F2` | `#2F3D3A` |
| `--m1-user`      | `#FAE8D0` | `#1B3E3D` |

`--m1-user` is the message-bubble plane. It is a surface, not an accent, and it
carries a 2 px `--m1-ink` border and `--m1-shadow-pop`.

Rules:

- Dark is **designed**, never inverted. Its tokens live in the `.dark` block of
  `m1.css` and are their own composition.
- Never pure `#FFF` body text on near-black. Light-on-dark reads bolder, so use
  the ink tokens, not white, and do not increase weight in dark.
- Dark ink is tuned to the size it is read, not to a single ratio: secondary
  copy clears 75 Lc at 13 px and tertiary copy clears 70 Lc at 11 px, instead of
  borrowing the 15 px body floor. A timestamp is not decoration.
- Portalled content must carry `data-m1-portal` or `data-m1-app`, or the tokens
  will not resolve.
- Shadows are cast in `--m1-shadow-ink`, which each theme sets against its own
  canvas: `#14201F` in light, `#F3F0E7` in dark. Dark ink on porcelain sinks the
  plate; cream ink on the dark canvas lifts it. The token is per-theme for that
  reason, and it is its own decision even where its values match `--m1-ink`, so
  moving one cannot move the other. Popups are the dark-mode exception: menus,
  popovers, sheets, and dialogs drop the cast and rely on their border and the
  scrim.

### Plane steps

A sheet is paper and the desk is cream, so the step is visible without a
shadow: canvas to surface clears 1.06:1, canvas to rail 1.07:1 and canvas to
surface-2 1.09:1 in light. Dark lifts the planes instead: canvas to surface
clears 1.37:1, canvas to rail 1.08:1, canvas to surface-2 1.63:1 and canvas to
user 1.58:1. The hairline still divides where the step is small. A card, a
dialog and a control sit _on_ the canvas and carry a 2 px ink border;
the composer is an outlined instrument, and its `shadow-m1-composer` keeps it
sitting on the desk.

`--m1-verify-soft` and `--m1-success-soft` are one lightness family with a 23°
hue rotation. The tint is not the signal — the icon and the solid ink are
(`--m1-verify` and `--m1-success` are ΔE 22 apart in light and 9.05 in dark).
Each semantic owns its own tint so that tuning one cannot move the other.

The sidebar rail is a flush column attached to the window's top and left edges
and divided from the chat by one hairline. It has no gutter, radius or shadow,
and is not a floating surface. The chat, the composer and every in-page panel
stay on the same plane. The app-level certificate strip is the one band above
the column, and it too is a band on the plane, not a fourth elevation. The
amendment, the geometry and the rejected alternatives are in
`docs/design/sidebar-flush.md`.

### Tiles on the connectors page

The connectors page is the one surface allowed a grid of tiles. Each provider is
one bounded 14 px plane on the canvas, and each tile is one control: mark, name,
one secondary line, one action. In light a tile carries a 1 px hairline and no
shadow: the paper plane already separates from cream. Dark cannot rely on that
step, so a tile takes the same 2 px ink border and `shadow-m1-pop` as the other
key surfaces; otherwise the plane reads as a hole in the canvas rather than a
card on it. "Space, not another card" governs a reading surface whose groups are
separated by rhythm; the catalog is instead a set of peers, and a peer needs a
face to be recognised and selected without repeating a row label on every tile.
Tiles are not licence for cards elsewhere, and they never nest.

The page, its states and the mark policy are in `docs/design/connections.md`.
The earlier "rows, not cards; names as text" decision was reversed on
2026-12-09.

### Lines

`--m1-line` divides; `--m1-line-strong` is a control boundary and holds 3:1.
Both are measured against the plane they are drawn on, in both themes. Dark
sets the hairline _lighter_ than its plane: a shadow-dark line on a dark plane
has nowhere to go.

| Token              | Light     | Dark      | Floor in dark                  |
| ------------------ | --------- | --------- | ------------------------------ |
| `--m1-line`        | `#E3E7E4` | `#4A5956` | ≥ 1.35:1 on surface and canvas |
| `--m1-line-strong` | `#7B8983` | `#859994` | ≥ 3:1 on every plane           |

Dark `--m1-line` measures 1.83:1 on surface, 2.51:1 on canvas, and 1.54–2.33:1
on rail, surface-2 and user; `--m1-line-strong` measures 3.77:1 (surface-2) to
6.14:1 (canvas). Re-measure after a palette change; the floor is the rule, the
ratio is the result.

### Scrim

The scrim is a token with its alpha already in it: `24 10% 10% / 0.55`. Consume
it as `hsl(var(--m1-scrim))`; never append a second alpha. It is declared once
and not overridden in dark — a dimmed room is dimmed in both themes. A component
that repeats the literal instead of reading the token is a bug even when the
value matches today: the next change to this line leaves that copy behind.

### Shadows

Three elevations, three tokens: `shadow-m1-pop` for menus and popovers,
`shadow-m1-composer` for the composer, and `shadow-m1-dialog` for sheets,
dialogs and the peeked history. The sidebar is a flush column and casts no
shadow. The composer carries `shadow-m1-composer`
(`3px 3px 0`) as its resting elevation: it is an outlined instrument on the
canvas, not a card. `shadow-none` is a reset, never an elevation. A shadow is a
token, never a literal: a `box-shadow` that reproduces one of these values
drifts the first time the token changes, and a copy written with `--m1-ink`
happens to match today but is a second decision, not the same one.

F2 makes every elevation a **hard offset shadow**: `shadow-m1-pop` is
`2px 2px 0`, `shadow-m1-composer` is `3px 3px 0` and `shadow-m1-dialog` is
`8px 8px 0`, offset down-right in `--m1-shadow-ink`, with no blur and no spread.
The ink is per theme, so the offset reads in both: `#14201F` on the porcelain
desk, `#F3F0E7` on the dark one. A soft or blurred shadow is not an F2
elevation, and neither is a cast that cannot be seen. In dark mode a popup is
the exception: it carries no shadow and lets the border and scrim separate it.

## Ink

| Token        | Light     | Dark      | Use                                  |
| ------------ | --------- | --------- | ------------------------------------ |
| `--m1-ink`   | `#101615` | `#F3F0E7` | Primary text                         |
| `--m1-ink-2` | `#35423E` | `#DED8C9` | Secondary text                       |
| `--m1-ink-3` | `#5B6862` | `#D5D0C6` | Tertiary, timestamps                 |
| `--m1-ink-4` | `#78857F` | `#989081` | **Disabled marks only. Never text.** |

`--m1-ink-4` is a mark ink, not a text ink: it is under AA wherever text sits.
An icon may fade to it; a label may not. `ui:check` fails on `text-m1-ink-4`
unless it is scoped to a descendant svg (`[&_svg]:text-m1-ink-4`), which is the
one statically checkable form of "this is a mark".

Contrast is checked **per surface**, not against white. The same grey looks
different on canvas, rail, surface, and popover — that is simultaneous
contrast, not a bug.

| Use                                           | APCA minimum               |
| --------------------------------------------- | -------------------------- |
| Body copy (message prose, 15 px)              | \|Lc\| ≥ 75                |
| Secondary text, labels (13 px)                | \|Lc\| ≥ 75                |
| Tertiary: timestamps, micro labels (11–13 px) | \|Lc\| ≥ 60 light, 70 dark |
| Accent text, links, focus rings (13 px)       | \|Lc\| ≥ 65                |
| Danger text (13 px)                           | \|Lc\| ≥ 65                |
| Semantic text on its own soft plane           | \|Lc\| ≥ 65                |
| Filled control label on `--m1-signal`         | \|Lc\| ≥ 55                |
| Filled control label on `--m1-danger`         | \|Lc\| ≥ 65                |
| Large headings (22 px and up)                 | \|Lc\| ≥ 45                |
| Placeholders                                  | \|Lc\| ≥ 30                |

These are measured in `scripts/apca.ts` (`bun run ui:contrast`) against the
surface the text actually sits on, plus the state tints and filled controls.
Current worst cases: body 92.8 (light) / 90.1 (dark); secondary 82.2 / 75.1;
tertiary 67.0 / 70.3; accent 73.5 / 69.5; danger 78.9 / 65.2; state text on its
soft plane 65.3 / 65.5.

WCAG AA (4.5:1 / 3:1) still applies as the legal floor. Where the two disagree
in dark mode, **APCA wins** — WCAG overstates contrast for light-on-dark.
Note that APCA is a house rule here, not a standard: it is not normative in
WCAG 2.2 and `ui:check` does not yet compute it.

## Signal and state

One accent: teal. `--m1-signal` is `#0F766E` in light and `#39BFC6` in dark.
`--m1-signal-text` is the text-safe member (`#0B5F58` light, `#88DDDD` dark) and
is used for links, labels and focus. `--m1-coral` (`#F1CFB1` light, `#E4AE67`
dark) is the peach wash for avatars and decorative marks only: it never carries
text and never fills a control. `--m1-signal-soft` is the pale teal plane in
light (`#E2F1EE`) and the deep teal plane in dark.

Semantic states are the only other hues: `--m1-verify`, `--m1-success`,
`--m1-warning`, `--m1-danger`. Each has a `-soft` surface variant
(`--m1-verify-soft`, `--m1-success-soft`, `--m1-warning-soft`,
`--m1-danger-soft`) and, where filled, an `-on-` foreground (`--m1-on-signal`,
`--m1-on-danger`).

- Never use a state colour decoratively.
- Never convey state by colour alone — pair with an icon, weight, or border.
- Disabled is a **made state** (`--m1-disabled`, `--m1-disabled-ink`), not
  `opacity: 0.5`.

---

## Motion

Durations are Tailwind steps: `duration-120` for press, toggle and hover tint;
`duration-180` for expand, fade and inline reveal; `duration-260` for sheet,
dialog and drawer. Nothing is slower than 260 ms. A transition set in an inline
style cannot reach a class, so it reads `--m1-dur-3` instead — the same 260 ms
step, for that one case.

| Use                                | Duration                          |
| ---------------------------------- | --------------------------------- |
| Press, toggle, hover tint          | `duration-120` · ease `m1-out`    |
| Expand, fade, inline reveal        | `duration-180` · ease `m1-out`    |
| Sheet, dialog, drawer              | `duration-260` · ease `m1-drawer` |
| Inline transition (`M1EmptyState`) | `--m1-dur-3` (260 ms)             |

- Exit is ~20 % faster than enter.
- Never linear. Use the existing easing tokens: `--m1-ease-out`,
  `--m1-ease-in-out`, `--m1-ease-drawer`.
- Focus is instant. Never animate a focus ring.
- Animate `transform` and `opacity` only. Never width, height, top, left.
- **No decorative or looping animation.** The only permitted loops are the
  thinking dot (`.m1-thinking-dot`) and the voice surface's state rings
  (`.m1-voice-breathe`, `.m1-voice-turn`, `.m1-voice-speak`), which indicate
  that the app or the mode is working. Nothing else may loop.
- `prefers-reduced-motion: reduce` collapses duration to 0.01 ms and iteration
  to 1, with no exception.

---

## Do / Don't

| Do                                      | Don't                                   |
| --------------------------------------- | --------------------------------------- |
| Compose from `src/m1/ui`                | Add a primitive                         |
| Use `gap` on the container              | Add `mt-4` to a child                   |
| Use a token                             | Use a hex value or `bg-blue-500`        |
| One accent per screen                   | Colour-code groups                      |
| Space to separate groups                | Add another card                        |
| 11/13/15/17/22/30 (+ four scoped roles) | 13.5 px or `text-[0.8125rem]`           |
| 9/14/18/999 radius                      | `rounded-xl` everywhere                 |
| `hsl(var(--m1-ink))`                    | `var(--m1-ink)` in a `color:` value     |
| `font-semibold` on serif                | `font-medium` on a serif title          |
| `max-w-[20ch]` on a serif measure       | A px or rem width on serif text         |
| `hsl(var(--m1-scrim))`                  | Repeating the scrim's literal           |
| `shadow-m1-composer`                    | A literal `box-shadow` matching a token |
| Verify contrast per surface             | Trust a ratio measured against white    |

---

## Token index

Every `--m1-*` token defined in `m1.css` appears here. `ui:check` fails on a
token that does not.

**Layout**

`--m1-sidebar-w` `17.5rem` default (280 px at a 16 px root). It is a rem value
on purpose: the rail follows the text-size step (297.5 px at `large`, 315 px at
`larger`) until the reader stores a pixel width. The rail is resizable from
240 px to 420 px; the **main column** keeps a 476 px floor, so the effective
maximum falls with the viewport (292 px at 768, 358 px at 834). The reading
column (896 px outer, 680 px prose), the composer (768 px in a thread and on the
start screen), the gutter (16 px, 24 px from `md`) and the header
height are authored as Tailwind values in the chat surfaces, not as tokens.
`src/m1/sidebar/sidebarWidth.ts` owns the range, the rem default and the clamp;
`--m1-sidebar-w` is the authored default it mirrors.

**Safe area**

`--m1-safe-t` · `--m1-safe-b` — the bar heights the page still has to clear. The
Android activity publishes them as `--m1-safe-top` and `--m1-safe-bottom`; the
browser `env(safe-area-inset-top)` / `env(safe-area-inset-bottom)` is the
fallback for a page served outside the app. The page draws under the status and
navigation bars, so the surfaces at the top edge read the top value and the
composer reads the bottom one; nothing else pads for either.

**Lines and scrim**

`--m1-line` · `--m1-line-strong` (control boundary, 3:1) · `--m1-scrim`

**Signal and state variants**

`--m1-signal-hover` · `--m1-signal-soft` · `--m1-signal-text` ·
`--m1-on-signal` · `--m1-coral` · `--m1-verify-soft` · `--m1-success-soft` ·
`--m1-danger-hover` · `--m1-danger-soft` · `--m1-on-danger` ·
`--m1-warning-soft` · `--m1-selection`

**Surfaces**

`--m1-rail-hover` · `--m1-auth-panel` · `--m1-auth-ink` ·
`--m1-auth-sand-panel` · `--m1-auth-sand-ink`

**Elevation**

`--m1-shadow-ink` · `--m1-shadow-composer` · `--m1-shadow-pop` · `--m1-shadow-dialog`

**Faces**

`--m1-font-serif` · `--m1-font-mono`

**Motion**

`--m1-dur-3` · `--m1-ease-out` · `--m1-ease-in-out` · `--m1-ease-drawer`

---

## Rejected

Rejected proposals are recorded with dates and reasons in pull requests and
review notes. Add an entry whenever a proposal is refused. Do not grow this
file with history — it is read every session and must stay stable.
