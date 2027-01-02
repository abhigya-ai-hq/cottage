# Remove the mark from the new-chat empty state

## Intent

The new-chat empty state currently shows the standalone fingerprint mark above
the headline "What are we working on?". Remove that mark so the empty chat
shows only the headline above the composer. The sidebar and compact chat header
keep their existing horizontal Cottage wordmark.

## Goals

- New-chat empty state renders the headline without the centered standalone
  mark.
- Existing entrance motion and layout stay intact.
- Tests assert the mark is gone and the headline remains accessible.

## Non-goals

- No change to sidebar or header wordmarks.
- No brand asset changes.
- No composer, spacing-scale, or dependency changes.

## Approach

Delete the `m1-start-seal` span and its two theme-swapped `<img>` elements from
`src/m1/chat/M1EmptyState.tsx`, and update the surrounding comments and tests.
The headline remains inside the same entrance wrapper.

## Verification

- `src/m1/chat/M1EmptyState.test.tsx` covers the removed mark and retained
  headline.
- Run targeted tests, typecheck, lint/format, and the build checks required by
  the repository before opening the PR.
