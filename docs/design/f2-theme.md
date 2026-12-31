# F2 — Teal + Peach

Status: approved theme amendment, 2026-12-12. Theme only.

F2 is a theme change to the existing Quiet Instrument structure, not a new
layout direction. It replaces the palette and the typefaces. Every structural
contract stands unchanged: the one reading column, the flush rail, the
composer's shape, the six-step spacing scale, the type steps, the contrast
floors and the motion rules.

## Palette

Light is the F2 palette. The desk is cream, a sheet is paper, and the one signal
is teal.

| Role      | Light     | Use                                |
| --------- | --------- | ---------------------------------- |
| cream     | `#FAF5ED` | Page and desk                      |
| paper     | `#FDFCFA` | Sheets, composer, cards            |
| ink       | `#14201F` | Primary text                       |
| teal      | `#13737A` | The one signal: filled control     |
| teal-dark | `#0E5459` | Signal hover, links, labels, focus |
| tomato    | `#A94420` | Danger only                        |
| peach     | `#F1CFB1` | User bubble, selection wash        |
| muted     | `#5D665F` | Secondary and tertiary text        |
| rule      | `#D5CBBB` | Hairline between planes            |

`--m1-canvas` is cream, `--m1-surface` is paper, `--m1-user` is peach, `--m1-line`
is rule, `--m1-signal` is teal, `--m1-signal-hover` and `--m1-signal-text` are
teal-dark, `--m1-danger` is tomato and `--m1-ink` is ink. Every colour stays an
HSL channel triple consumed as `hsl(var(--m1-*))`, never a hex declaration.

## Dark

Dark is derived, never inverted. The planes go green-black, so the shell reads
as a dark room rather than the same cream with the light switched off. The
signal is teal `#39BFC6` (`183 55% 50%`): the ratio gate raised it from the
brief's `183 55% 38%` because `--m1-on-signal` on `--m1-signal` measured 38.8 Lc
against the 55 floor for a label on a filled control.
The user bubble uses Teal ink `#1B3E3D` (`177 40% 17.5%`), keeping the bubble in
the dark room; warm peach remains decorative `--m1-coral` (`#E4AE67`,
`34 70% 65%`). Ink is `#F3F0E7` (`42 35% 93%`), not white: light on dark reads
bolder, and the ink tokens carry that correction.

The planes are lifted, not inverted: canvas stays `#0F1514`, but surface is
`#25312F` (`168 14% 17%`) and surface-2 is `#2F3D3A` (`168 13% 21%`), so canvas
to surface clears 1.37:1 and canvas to surface-2 clears 1.63:1 instead of the
1.14:1 a direct inversion gave. The hairline rises with them to `#4A5956`
(`170 9% 32%`) and the control boundary to `#859994` (`165 9% 56%`).

Connector tiles get the same 2 px ink border and `shadow-m1-pop` as the other
key surfaces in both themes, so a tile reads as a card at its plane step and a
peer in a grid has a face before it can be selected.

Every dark value follows the same HSL-triple rule. A sampled hex is never
authoritative over the triple: the triple is what the code consumes, and the hex
is only its reference.

## Type

Archivo is the body and interface face at 400 / 500 / 600. Bricolage Grotesque
is the display face at 700: h1–h3 and markdown headings. The wordmark is the
official SVG horizontal lockup. Manrope
is removed; F2 replaces it. The six type steps and the four scoped roles are
unchanged, and so is the rule that the serif is the auth brand statement only.

## Surface

Two rules, and no others; the radius scale moves with them.

- **2 px ink borders on the key surfaces.** Buttons, icon buttons, the composer,
  the user bubble and code blocks carry a 2 px `--m1-ink` border. A hairline
  stays `--m1-line` everywhere else.
- **Hard offset shadows.** Pop is `2px 2px 0`, composer is `3px 3px 0`, dialog
  is `8px 8px 0`. Offset down-right, no blur, no spread. `--m1-shadow-ink` is
  per theme so the offset always contrasts with its canvas: `#14201F` in light,
  `#F3F0E7` in dark. Cast in that token, never in `--m1-ink`. Menus, popovers,
  pickers, and tooltips never cast a shadow in either theme; modal surfaces
  such as the search palette, sheets, and dialogs keep the dialog cast in light
  and drop it in dark, relying on their border and the scrim. The connector
  sheet stays flat in both themes because it opens from a tile grid.

Radii are 9 / 14 / 18 / 999: controls, panels, composer and bubbles, pills. No
gradients, no glass, no blur, and no soft shadow anywhere in the theme.

## Scope

Theme only. The theme does not:

- change the DOM, the layout or the component tree;
- add agent cards — plan, result, sources and actions stay out of scope;
- touch the sidebar structure, add a Files surface or change a chat row;
- give the assistant a per-message identity or a name above the reply;
- redesign the composer.

Anything on that list needs its own approved document in this directory.

## Contrast

Measured in light. WCAG AA (4.5:1) is the legal floor; the APCA floors in
`DESIGN.md` still apply per surface and are measured by `bun run ui:contrast`.

| Pair               | Ratio   |
| ------------------ | ------- |
| teal on cream      | 5.14:1  |
| teal-dark on cream | 7.96:1  |
| tomato on cream    | 5.47:1  |
| ink on cream       | 15.40:1 |
| cream on teal      | 5.14:1  |
| rule on cream      | 1.48:1  |

The rule is decorative only at 1.48:1. It divides planes and never carries text,
never marks a control boundary and never states a state; a control boundary is
ink, and a state is an icon plus a colour.

## Source

The palette, type and surface values come from the owner's approved F2 handoff
design document. That document is not vendored here; this file is the copy the
repository holds, and the values above are the ones later work copies.

Archivo and Bricolage Grotesque are licensed under the SIL Open Font License
1.1. The licence texts land beside the faces in `public/fonts/` and the
attribution in `THIRD_PARTY_NOTICES.md` in the font task.
