# The sidebar is a flush column

Status: **accepted** — 9 December 2026. Amends DESIGN.md for the sidebar rail
only. It supersedes `sidebar-card.md` and its "the rail is an object" rule.
The rail is no longer a persistent surface with an edge, a radius or a shadow.

## Why

The card made the rail a second surface floating on the desk. It bought a clear
object edge, but it spent 16 px of canvas on every side, drew a rounded corner
that no other persistent surface needs, and floated above the chat it is part
of. At 280 px the rail read as a box next to a page rather than as the page's
own index.

The rail and the chat share one plane and one window. The rail is the first
column of that plane: attached to the top and left window edges, full height,
and divided from the chat by one hairline. The row pills and section labels
carry the hierarchy inside the column, so the column does not need an object
edge around them.

The change is geometric, not a direction change. Quiet Instrument keeps its fills,
inks and hairlines. The rail simply stops floating.

## Geometry

Expanded, at the default 280 px rail:

| Boundary                                 | Value                                    |
| ---------------------------------------- | ---------------------------------------- |
| Window edge → content                    | 16 px                                    |
| Column width                             | 280 px (`--m1-sidebar-w`; 240–420)       |
| Column edge → row pill                   | 8 px inside the content (24 px absolute) |
| Text rail (labels, row titles, wordmark) | 32 px from the window edge               |
| Row title inside the pill                | 8 px (pill starts at 24 px)              |
| Section label inside the content         | 16 px (label starts at 32 px)            |
| Header actions / footer content          | 24 px from the window edge               |
| Column divider                           | 1 px `border-r border-m1-line`           |
| Column top / bottom                      | 0 / full height of the workspace         |
| Column radius                            | none                                     |
| Column shadow                            | none                                     |

The column has no outer padding. The 16 px content inset is authored on the
header, the nav, the new-chat action and the footer; the row pill and the
section labels then take their own insets inside it. The 1 px hairline is inside
the 280 px column box (border-box), so the reserved width does not change.

### The strip above the column

The column stops at the window's top edge unless the app has a strip to show
above it. The device-certificate refusal is app chrome, not chat chrome: it
spans the column and the canvas as one strip at the very top of the window, and
the workspace below it — rail, chat and composer — starts under the strip's
bottom hairline. This is the one exception to "column top = 0"; it is recorded
here so the geometry gate and the design agree.

| Boundary              | Value                                                                                                  |
| --------------------- | ------------------------------------------------------------------------------------------------------ |
| Strip width           | full window, above the column and the canvas                                                           |
| Content inset         | 16 px, 24 px from `md` up                                                                              |
| Strip height          | content-sized, border box: one compact row (title and actions), growing only when they wrap on a phone |
| Fill                  | `--m1-surface-2`                                                                                       |
| Bottom edge           | 1 px `border-b border-m1-line`                                                                         |
| Radius / shadow       | none: it is a band on the plane, not a floating surface                                                |
| Column top when shown | the strip's bottom edge, not the window's top edge                                                     |

The strip owns the polite live region (`role="status"`) and is not a dialog.
The skip link paints above it when focused, so it is never hidden behind the
band. Its action sits at the strip's right edge on a desktop and wraps under the
copy on a phone, so the strip grows in height instead of truncating the copy.
`m1-chat--certificate-notice` is its reference at 1280 and 390, light and dark.

Collapsed (the icon rail):

| Boundary    | Value                                                    |
| ----------- | -------------------------------------------------------- |
| Rail width  | 64 px                                                    |
| Rail inset  | 0                                                        |
| Icon column | 28 px buttons centred on x = 32 (31.5 rendered)          |
| Divider     | the same 1 px right hairline                             |
| History     | absent: the rail holds search, open, plan and account    |
| Footer      | plan icon and account avatar share the 28 px icon column |

The collapsed rail is the same flush column at 64 px. It is no longer a 48 px
card inside an 8 px gutter.

The phone drawer is also flush. It already floats over a scrim and had no card;
it now uses the same 16 px content inset and 8 px row-pill inset, so the text
rail is 32 px there too. `sidebar-card.md` kept the phone at 24 px to save title
width; the flush column treats both frames the same, and the 390 px frame still
holds a 32 px label, a 24 px pill and a 32 px / 44 px row without a card edge.

The resize target starts on the column's right hairline and runs 28 px into the
chat. Its hover hairline and grip draw on that edge for the full height. The
44 px coarse-pointer area is anchored on the rail edge, not centred on the
strip, so it never reaches across the rail's scrollbar. The width memory and
drag behaviour are unchanged.

The peeked history is the column's second face: flush at the collapsed rail's
right edge, full height, no radius, the same `--m1-rail` / `--m1-surface` fill
ladder, one hairline, and `shadow-m1-dialog` because it is an overlay over the
chat rather than a persistent surface.

## Edge, fill, shadow

- **Edge.** One 1 px `--m1-line` hairline on the column's right. It is the
  system's ordinary divider, not a container edge, so it no longer needs the
  40 % `--m1-line-strong` exemption recorded in `sidebar-card.md`.
- **Fill.** `--m1-rail` in light, `--m1-surface` in dark, exactly as the card
  used. The fill ladder is unchanged: canvas → rail → surface-2 → signal-soft
  in light, canvas → surface → surface-2 → signal-soft in dark.
- **Shadow.** None. The column is part of the window, not a floating surface.
  `--m1-shadow-rail` is removed; menus keep `shadow-m1-pop`, sheets keep
  `shadow-m1-dialog`, and the composer keeps its optional `shadow-m1-composer`
  token. The peek keeps the dialog elevation because it overlays the chat.

## What does not change

- The width token, range, clamp, stored width, keyboard steps and double-click
  reset.
- Row heights: 32 px desktop / 44 px phone.
- The 4 px row gap, the 12 px label-to-row gap and the 24 px section gap.
- Nav top padding: 24 px.
- Pinned, Projects and the Archived disclosure. The remaining conversations are
  one flat list in repository activity order, named `Chats`; the date headings
  are gone.
- The Connectors destination: one rail row above Pinned and outside the
  scrolling history, so a long list never scrolls the top-level place away. It
  is a destination, not a section, so it sits 8 px under New chat rather than the
  24 px section gap, and it is absent in a build with no connector runtime
  (`docs/design/connections.md`).
- Labels, weights, selected fill and ink steps.
- The chat sheet, the composer and the transcript. This is one window, not a
  stack of cards.

## Consequences

- **Width.** Expanded, the chat still starts at x = 280. Collapsed, the rail is
  64 px and the chat loses 64, not 52.
- **Text rail.** Desktop and phone both read at 32 px. The card's 33 px
  border-box offset is gone; the rhythm gate expects the authored numbers.
- **Gates.** `ui:rhythm` asserts the column at x = 0, full height, 280 px
  expanded and 64 px collapsed. `ui:check` does not grow: the change removes a
  radius, a shadow and three padding classes in favour of scale steps.
- **References.** Every frame containing the rail changes. The reference set is
  regenerated once after the amendment lands.

## Rejected alternatives

| Option                                   | Why not                                                        |
| ---------------------------------------- | -------------------------------------------------------------- |
| Keep the card, reduce the gutter to 8 px | The object edge and radius still make the rail float.          |
| Flush column with no content inset       | Rows touch the window edge and the hairline reads as a border. |
| Keep the 40 % strong edge                | A container edge is no longer needed on a flush divider.       |
| Phone keeps its 24 px text rail          | Two geometries for one column; the 8 px cost is affordable.    |
| Remove the peek shadow                   | The peek overlays the chat and needs separation from it.       |
