## What changed

<!-- One paragraph. What is different for the user. -->

## Why

<!-- The problem this solves. Link an issue if there is one. -->

## Verification

- [ ] `bash scripts/check-boundaries.sh`
- [ ] `bun run typecheck`
- [ ] `bun run test`
- [ ] `bun run build`
- [ ] `bun run ui:check` (UI changes)
- [ ] `bun run ui:contrast` (UI changes)
- [ ] `bun run ui:test` (UI changes, run locally)
- [ ] `bun run parity:check --report --fail-on-new` (advisory in CI; explain any new platform check)

## Parity

- [ ] Feature, cell or gap changes are mirrored in
      `src/platform/parity-baseline.json` (or N/A)
- [ ] New platform checks are behind a port/adapter, or explained in this PR
- [ ] `scripts/parity-check-baseline.json` was updated deliberately if the
      scanner inventory changed

## UI changes

Skip this section if the change does not touch `src/m1`, `src/components/ui`, or
`src/stories`.

- [ ] Screenshots attached at 1280 and 390, light and dark
- [ ] Compared against the matching reference in `docs/design/reference/`
- [ ] `DESIGN.md` was read first
- [ ] **No design direction change** — the Quiet Instrument direction is unchanged
- [ ] No new type size, spacing value, radius, or colour token
- [ ] No new UI dependency

## Licensing

- [ ] No new dependency, or `THIRD_PARTY_NOTICES.md` is updated
- [ ] No third-party asset without a recorded source and licence

## Screenshots

<!-- Drag images here. For UI changes this is required, not optional. -->
