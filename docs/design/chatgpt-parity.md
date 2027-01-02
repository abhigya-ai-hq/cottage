# ChatGPT parity

Structural rules for the chat surface. The visual direction is unchanged: Paper
Desk, its tokens, faces, spacing and motion are still the contract in
[`../../DESIGN.md`](../../DESIGN.md). This file governs **what renders**, not how
it is painted.

Adopted 2026-12 after a default-path audit. The direction was not the problem;
the amount of metadata and explanation around the message was.

## Rules

### No per-turn metadata

A message is the text and, on hover or focus, its three controls. No model name,
attestation time, storage location, timestamp, or author label renders under a
reply. The conversation-level facts appear once, in the header and in the trust
dialog, never once per turn.

The end-of-transcript colophon is deleted. `M1Colophon` does not exist.

### One sentence per state

- Default path: at most one line of non-message copy per region. The start sheet
  is the exception and stays under 20 words in total.
- An error states the symptom and one action. Cause, mechanism and reassurance
  live behind `Details`.
- Empty, loading and failure states never explain internals. Terms such as
  router, attestation, enclave, envelope, transcript, digest and device
  certificate do not appear on the default path.
- Settings controls carry a label and a value. A note under a control is allowed
  only when the control is destructive or irreversible.

### Trust placement

- No trust seal renders anywhere in the app. A normal or checking state leaves
  the composer input to the prompt, the model, the thinking level, and the
  actions.
- A failed check or a changed digest still opens its disclosure in place above
  the toolbar. The disclosure is the only security content on the default path,
  and only while it needs an action.
- Every security fact — attestation, digest, proxy, egress, storage — lives in
  the verification report, reachable from the account menu's Security details
  and from Settings → Trust.
- Relocation is not deletion. No disclosure leaves the product; it moves.

### One owner per control

- The model selector has one owner. It stays in the composer in this pass;
  moving it to the header is listed under Later.
- The web-search globe, the approval-mode pill, and the shell switch in that
  popover have one owner: the composer toolbar. Settings → Trust keeps the
  security facts as a static disclosure and no controls for them.
- Copy, read aloud and regenerate belong to the message, hover-only, except on
  the latest reply where they stay visible.

### Chrome

- The composer floats over the transcript with a fade, so a long reply ends
  under it rather than against a hard edge.
- The header keeps the title and the conversation controls it already had.

## Later

These follow the same rules but are not in this pass:

- Move the model selector from the composer to the header.
- Make the command palette commands-only so the rail is the single search entry
  point.
- Merge the five settings tabs into three.

## Out of scope

No new features. Feedback buttons, share links, image attachments and temporary
chats are not part of this pass.
