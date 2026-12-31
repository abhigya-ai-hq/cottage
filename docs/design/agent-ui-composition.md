# Composition

Build by assembling what exists. If a task seems to need a new primitive, it
usually needs a new arrangement of old ones.

## Inventory

### `src/m1/ui/`

| Primitive | Use | Do not |
| --- | --- | --- |
| `M1Button` | Text actions, primary and secondary | Use for icon-only |
| `M1IconButton` | Icon-only action with `aria-label` | Use without a label |
| `M1Field`, `M1Textarea` | Label + input (or textarea) + helper + error | Recreate label markup locally |
| `M1Sheet` | Panel, dialog, mobile sheet; `variant="viewer"` for full-screen media | Build a second overlay system |
| `M1Seal` | Verification seal | Use as decoration |
| `M1Wordmark` | Official horizontal brand lockup | Recreate with text |

### `src/m1/chat/`

| Primitive | Use |
| --- | --- |
| `M1Turn` | One message pair |
| `MediaViewer` | Full-screen photo and PDF page viewer over `M1Sheet` |
| `M1Notice` | System/inline message |
| `M1EmptyState` | Zero-conversation screen |
| `M1DayDivider` | Date grouping |
| `M1MessageActions` | Copy, retry, feedback |
| `M1ChatHeader` | Conversation title and actions |
| `M1Colophon` | Trust footnote |

### `src/components/ui/`

shadcn primitives: `button`, `input`, `textarea`, `label`, `select`, `checkbox`,
`switch`, `tabs`, `dialog`, `alert-dialog`, `sheet`, `dropdown-menu`, `tooltip`,
`separator`, `badge`, `card`, `alert`.

Use these for anything the M1 set does not cover. They carry **legacy sizing**:
`text-sm` is 14 px, and `rounded-md` resolves to `calc(var(--radius) - 2px)` =
8 px, neither on the M1 scale. (`rounded-lg` is 10 px here and does happen to
match, but do not rely on it.) Inside `src/m1`, always add an explicit
`text-m1-*` and `rounded-m1-*` when you use one, or the legacy scale leaks into
the screen.

## Layout patterns

### App shell

```
[ sidebar 280px ] [ main, flex: 1, min-width: 0 ]
```

- The sidebar is a fixed 280 px (`--m1-sidebar-w`) from `md`; below `md` it is a
  drawer over the same width. There is no collapsed rail.
- `min-width: 0` on the main column, or long content will push the layout.
- One scroll container: the thread. The sidebar scrolls only if it must, and
  then independently.

### Reading column

```
container max-width: 720px
text column:         640px
prose measure:       600px
```

- Authored in the chat surfaces as Tailwind values, not tokenised: 720 px
  container, 640 px text column, 600 px prose measure. The transcript header is
  56 px (`h-14`), also inline.
- The column is centred in the main area, not in the viewport.
- At < 720 px the column goes full width with a 16 px gutter (`px-4`), 24 px
  from `md` (`md:px-6`).
- Measure 50–75 characters. At 15 px, 600 px is roughly 70 characters.

### Thread

Current rhythm, and it is **debt**: the per-turn margins are being replaced by
container ownership.

- A new user turn: 32 px above (`mt-8`).
- The assistant reply: 8 px above (`mt-2`).
- Blocks inside a turn: 16 px.
- Assistant text is not in a bubble. User text is.
- Preserve the user/assistant ratio when converting. A uniform `gap` flattens
  the pairing, which is the whole reason the margins exist.

### Composer

- Pinned to the bottom of the main column, above the safe area.
- Grows to a maximum of ~8 lines, then scrolls internally.
- The send control does not move when the field grows.
- Never overlay the last message with a gradient fade.

### Grouping in lists and forms

```
item gap  = 8 or 12 px
group gap = 24 or 32 px    (≥ 2× item gap)
```

Only these four values. `gap-5` (20 px), `gap-1.5` (6 px) and `gap-[14px]` are
how the old sprawl comes back.

## Composition rules

1. **Prefer a layout change to a new element.** Extra containers group more
   strongly than space and will over-group when nested.
2. **One primary action per view.** Everything else is secondary or quiet.
3. **No wrapper solely to add margin.** If you need space, the parent owns it.
4. **No component with more than three visual weights** (size, colour,
   background) competing at once.
5. **Text is not a component.** Headings, labels and helper text use the type
   scale directly; do not wrap them in a styled div.

## When to add a primitive

Only when all four hold:

1. The same three-plus properties repeat in three or more places.
2. It cannot be expressed as composition of existing primitives.
3. It has a state matrix of its own.
4. It is added to this inventory and to `DESIGN.md` in the same change.
