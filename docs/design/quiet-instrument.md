# Quiet Instrument

Status: approved direction change, 2026-12-05. Supersedes Paper Desk.

## Why

Paper Desk made the product warm, literary and quiet. It also made it flat:
beige planes that barely separate, a serif voice on every title, 6/10 px
geometry, a tall form-like composer and an anonymous wall of assistant prose.
The result reads as a document, not as an instrument.

Quiet Instrument keeps Cottage's privacy content and its contrast discipline.
It changes the composition to a neutral, product-led shell: white surfaces on a
near-white canvas, one coral action, soft geometry, a compact composer, a wide
reading column and an assistant with a name.

This is a direction, not a theme. The tokens, the component roles and the gates
change together.

## The direction

- **Neutral planes, one warm accent.** The shell is grey-white. The accent is a
  coral family: a text-safe deep coral for labels and links, a saturated coral
  for fills, and a pale coral wash for selection and avatars. No second hue.
- **Ink, not paper.** Primary ink is near-black. Surfaces are white. The canvas
  is a quiet off-white. Separation comes from a visible plane step and a
  hairline, not from warming every plane.
- **Manrope is the product voice.** Interface, titles, empty-state headline and
  markdown headings are sans. The serif survives only as the auth brand
  statement. The wordmark is sans.
- **Soft geometry.** 8 px controls, 12 px panels, 16 px composer, bubbles and
  dialogs, 999 px pills. Corners are concentric.
- **The composer is an instrument.** One shape in both states, 16 px radius, a
  single 1 px focus border, no shadow. Compact at rest; it grows with the text.
- **The answer has an author.** A 32 px avatar and a 13 px name sit beside the
  reply. The user keeps the only bubble.
- **One reading column.** 896 px outer transcript, 680 px prose, symmetric
  gutters. No 64 px inset, no three right edges.
- **Quiet navigation.** A neutral rail with text actions, 36 px rows, 8 px gaps
  and a soft selected pill. No boxed New chat, no boxed Search.
- **Motion is a press, not a performance.** 120 ms press and hover, 180 ms
  enter, 120–180 ms exit, `active:scale-[0.98]`. One entrance on the start
  sheet.

## Tokens

HSL channel triples, consumed as `hsl(var(--m1-*))`.

### Light

| Token | Value | Hex | Use |
| --- | --- | --- | --- |
| `--m1-canvas` | `40 20% 98%` | `#FBFAF8` | Page |
| `--m1-rail` | `36 20% 95%` | `#F6F3EF` | Sidebar |
| `--m1-rail-hover` | `36 18% 92%` | `#EFEBE6` | Row hover |
| `--m1-surface` | `0 0% 100%` | `#FFFFFF` | Sheets, composer, cards |
| `--m1-surface-2` | `36 24% 94%` | `#F6F1EB` | Secondary fill, user bubble |
| `--m1-user` | `36 24% 94%` | `#F6F1EB` | User bubble |
| `--m1-ink` | `30 8% 10%` | `#1B1917` | Primary text |
| `--m1-ink-2` | `30 8% 30%` | `#534C46` | Secondary text |
| `--m1-ink-3` | `30 7% 39%` | `#6A6259` | Tertiary, timestamps |
| `--m1-ink-4` | `32 14% 60%` | `#A79A8B` | Disabled marks only |
| `--m1-line` | `34 18% 89%` | `#E7E1D8` | Hairline |
| `--m1-line-strong` | `33 10% 48%` | `#877D71` | Control boundary, 3:1 |
| `--m1-signal` | `17 74% 43%` | `#BF4A22` | Primary fill |
| `--m1-signal-hover` | `17 78% 36%` | `#A33C16` | Primary fill hover |
| `--m1-signal-soft` | `17 100% 94%` | `#FFE8E0` | Selection, soft accent |
| `--m1-signal-text` | `15.5 75% 36%` | `#A23B17` | Links, labels, focus |
| `--m1-on-signal` | `0 0% 100%` | `#FFFFFF` | Label on primary fill |
| `--m1-coral` | `17 100% 72%` | `#FF9771` | Avatar wash, decorative mark |

`--m1-coral` is a wash, not a text colour and not a control fill.

### Dark

| Token | Value | Hex |
| --- | --- | --- |
| `--m1-canvas` | `30 8% 7%` | `#131110` |
| `--m1-rail` | `30 8% 10%` | `#1C1917` |
| `--m1-surface` | `30 8% 13%` | `#241F1C` |
| `--m1-surface-2` | `30 8% 17%` | `#2F2925` |
| `--m1-user` | `30 8% 17%` | `#2F2925` |
| `--m1-ink` | `34 30% 93%` | `#F4EFE9` |
| `--m1-ink-2` | `33 16% 86%` | `#E2DCD4` |
| `--m1-ink-3` | `32 10% 78%` | `#CFC8C0` |
| `--m1-line` | `28 13% 26%` | `#4B4038` |
| `--m1-line-strong` | `29 14% 52%` | `#96826F` |
| `--m1-signal` | `17 100% 68%` | `#FF8A5C` |
| `--m1-signal-hover` | `17 100% 78%` | `#FFAE8C` |
| `--m1-signal-soft` | `17 40% 18%` | `#40251B` |
| `--m1-signal-text` | `17 100% 80%` | `#FFB799` |
| `--m1-on-signal` | `23 33% 5%` | `#110C09` |

## Type

Six steps, unchanged: 11 / 13 / 15 / 17 / 22 / 30, plus the 36/44 hero role and
the 24/30 brand role. Weights 400 / 500 / 600.

Serif is one role: the auth brand statement. It is not used in the product
chrome, the wordmark, the start hero, markdown headings or any title.

## Geometry

| Value | Use |
| --- | --- |
| 8 px | Controls, fields, chips, menu items |
| 12 px | Panels, cards, menus, popovers |
| 16 px | Composer, bubbles, sheets, dialogs, code blocks |
| 999 px | Pills, avatars, status dots, send |

Spacing stays 4 / 8 / 12 / 16 / 24 / 32. Containers own it.

## Layout

| Region | Value |
| --- | --- |
| Sidebar | 280 px default, 240–420 range, 16 px gutter, 12 px card |
| Sidebar rows | 36 px, 8 px gap, 12 px panel radius |
| Transcript | 896 px outer, 24 px gutter |
| Prose | 680 px |
| Composer | 768 px thread, 640 px start, 16 px radius |
| Header | 56 px |
| Dialog | 512 px, 16 px radius, 24 px padding |

## What does not change

- The APCA floors and the per-surface contrast gate.
- The six-step spacing scale, its container rule and its gates.
- The 44 px touch target.
- The focus ring: 2 px, 2 px offset, instant.
- Reduced motion.
- The trust content: the verification report, the digest pin, the egress
  ledger.

## Rejected

Do not copy Maple's assets: the Array and Mondwest faces, the wordmark, the
avatar. Their licence is not established here.
Do not use coral for body text; the bright wash fails text contrast.
