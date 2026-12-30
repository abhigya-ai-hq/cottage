# The sidebar is a card

Status: **superseded by sidebar-flush.md** — 5 December 2026. Amends DESIGN.md for the sidebar rail
only. It supersedes the "close planes are not a defect" rule in `Surfaces` for
this one surface, and adds a fourth elevation to `Shadows`.

## Why

The rail and the chat share one canvas. Every seam is a hairline: a full-height
rule between them, a rule under the sidebar header, a rule above the footer.
The column reads as a wall cut into the page, and the gaps inside it read as
margins that were left over rather than space that was drawn.

The reference is an object. The rail is one plane that floats a little off the
desk: 16 px of canvas on every side, a soft corner, a quiet edge, and a shadow
that says "this sits on top". Inside a card, an inner gap reads as intentional
because the card's own edge is the thing that is deliberate.

This is a direction amendment, not a cleanup. It was chosen after looking at the
alternative rendered at 1:1. Expanded, it costs the chat nothing: the rail keeps
its 280 px and the card is drawn inside it. Collapsed, the rail grows from 52 to
64 px, and only then does the chat give up 12 px.

## Geometry

Expanded, at the default 280 px rail:

| Boundary                          | Value                                  |
| --------------------------------- | -------------------------------------- |
| Window edge → card                | 16 px                                  |
| Card width                        | 248 px (the rail minus 16 px per side) |
| Card radius                       | 10 px (the panel step)                 |
| Card padding                      | 8 px                                   |
| Card edge → row pill              | 8 px inside the card (24 px absolute)  |
| Text rail (labels, titles, marks) | 32 px from the window edge             |
| Footer content                    | 32 px from the window edge             |
| Card top / bottom                 | 16 px from the window edge             |

The card's 1 px edge sits inside the card's own box (border-box), so the
rendered rail is one pixel further in than the authored number: text renders at
33 px, the row pill at 25 px and the footer content at 33 px. The table keeps
32/24 because those are the edges the layout is drawn to; the rhythm gate's ±1 px
tolerance carries the border.

Collapsed (the icon rail):

| Boundary           | Value                                         |
| ------------------ | --------------------------------------------- |
| Rail width         | 64 px (was 52)                                |
| Window edge → card | 8 px                                          |
| Card width         | 48 px                                         |
| Icon column        | 28 px buttons centred at x = 32               |
| History            | absent, as today: the rail holds search, open |

The inset shrinks with the rail because 16 px inside a 52 px rail leaves 20 px
for a 28 px button. Eight inside 64 keeps the icon column intact. The rail is
still one card at both widths.

The resize target starts on the card's right edge, 16 px inside the rail, and
runs 12 px into the chat gutter; its hover hairline and grip draw on the card's
edge rather than on the old flush boundary. The hairline stops one card radius
(`inset-y-3`) short of the card's top and bottom, so it ends where the rounded
corner begins instead of running past it, and the grip is centred on the seam
(`-translate-x-1/2`) so its marks draw on the edge rather than beside it. The
44 px coarse-pointer area is anchored on the card edge, not centred on the
strip, so it never reaches across
the rail's scrollbar: a thumb drag on the scrollbar still scrolls. The width
memory is unchanged.

The peeked history is the same object seen from the collapsed rail: one 8 px
gutter to the right of the card, the card's vertical inset (`inset-y-2`), radius
10, the 40% edge and the `--m1-rail` / `--m1-surface` fill ladder. Its elevation
is `shadow-m1-dialog`, because it is an overlay over the chat rather than a
persistent surface. Its inner column is transparent, so the panel has one edge,
not two.

## Edge, fill, shadow

- **Edge.** One hairline, `--m1-line-strong` at 40% alpha. It is a container
  edge, not a control boundary, so the 3:1 rule in `Lines` does not apply. On
  the card fill it composites to about 1.5:1 in light and 1.7:1 in dark; on the
  canvas behind it, 1.75:1 and 2.0:1. That is enough to draw the corner without
  drawing attention. The full-strength line reads as a box and was rejected.
- **Fill.** `--m1-rail` in light. In dark, `--m1-surface`: the dark rail
  (`#26201C`) sits only 1.05:1 above the dark canvas (`#211C1A`) and is lighter,
  not darker, so a rail-toned card would be a flat patch and the edge would have
  to carry it alone. `--m1-surface` gives the 1.16:1 lift the light card already
  gets from the rail (1.17:1). The fill ladder stays canvas → card →
  signal-soft (selected row, the pale selection plane) → surface in light, and
  canvas → card (surface) → surface-2 → signal-soft (selected row) in dark.
- **Shadow.** One elevation, `--m1-shadow-rail`: a 1 px contact layer and a wide,
  low-alpha cast. It reads in light, and in dark the elevation ink is set to
  cream against the dark canvas, so the offset stays visible. No other
  persistent surface casts a shadow; the composer keeps `shadow-m1-composer`,
  menus keep `shadow-m1-pop`, sheets keep `shadow-m1-dialog`.

## What does not change

- The phone drawer stays **full-bleed**. It already floats over a scrim; a
  second edge inside it would cost 24 px of a 390 px screen for no gain.
- Row rhythm: 36 px desktop / 44 px phone, 8 px gap, 12 px label gap,
  24 px between sections, 24 px nav top.
- Labels, weights, the selected fill and the ink step shipped in the calm
  sidebar pass.
- The chat sheet, the composer and the transcript are not cards. This is one
  object on the desk, not a stack of them.
- The rail's width memory and drag behaviour.

## Consequences

- **Width.** Expanded, the chat does not move: the rail stays 280 px and
  `#m1-chat-main` starts at x = 280, exactly as before. The card is 248 px, its
  inner column 246 px; the nav's content box drops from 248 to 230 px (the
  card's 8 px inset replaces the nav's 16 px padding, and the 1 px edge sits
  inside the card), so a long desktop title truncates about 17 px earlier: the
  measured title box goes from 220 to 203 px. Collapsed, the rail grows 52 → 64
  and the chat loses 12 px.
- **Text rail.** Desktop moves from 24 to 32 px (33 rendered, including the 1 px
  edge). The phone drawer stays at 24.
- **Gates.** The rhythm check asserts 32 px on desktop and 24 px in the drawer;
  further assertions pin the card inset at 16 px (8 px collapsed), its top and
  bottom edges (16/784 and 8/792), and the 64 px collapsed rail. The baseline
  does not grow: the card's edge is a border, and the radii and shadow are
  tokens.
- **References.** Every frame containing the rail changes, including chat
  frames; regenerate the whole set once.

## Rejected alternatives

| Option                              | Why not                                                        |
| ----------------------------------- | -------------------------------------------------------------- |
| Keep the flush rail, tune gaps only | The seams stay; gap tuning cannot turn a wall into an object.  |
| Border only, no shadow              | Reads as a table cell at this width; the card needs the lift.  |
| Shadow only, no border              | The edge disappears at high brightness and in forced colours.  |
| 12 px radius                        | Adds a fourth radius for 2 px nobody sees at 248 px wide.      |
| Inset the phone drawer too          | Costs 24 px of title width on a 390 px screen; scrim suffices. |
