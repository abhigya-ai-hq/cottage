# Square file explorer

**Status:** accepted by the owner, 2026-12-12. Scoped exception to the Quiet
Instrument radius scale.

The file explorer is square: the chat Files panel, the project Files card, the
breadcrumb rail, file rows and the preview block carry no corner radius.
Controls inside the explorer keep the normal 8 px control radius.

## Why

The explorer is a tool surface, not another card on the desk. A dense listing
with a radius on every row reads as a stack of pills; square rows and a square
panel read as a table. The owner asked for this explicitly while reviewing the
Files surfaces.

## Boundaries

- Applies to `src/m1/chat/ChatFilesSheet.tsx`, the Files card in
  `src/m1/project/ProjectHome.tsx`, `src/m1/chat/FilesBreadcrumb.tsx`, and the
  panel option that removes `M1Sheet`'s radius.
- Does not change the radius of any other card, menu, dialog, button, field or
  chat surface.
- `M1Sheet` gains a `square` option rather than changing its default, so no
  other sheet inherits the exception.

## Rejected alternatives

| Proposal                                     | Verdict  | Reason                                                                               |
| -------------------------------------------- | -------- | ------------------------------------------------------------------------------------ |
| Keep 8/12 px radii and only tighten spacing  | Rejected | The rows still read as pills; the issue was geometry, not density.                   |
| Square the outer panel but keep rounded rows | Rejected | The panel and rows would disagree, and the listing would still read as a pill stack. |
| Square every card on the project page        | Rejected | That restyles unrelated surfaces and is outside the file explorer concern.           |
