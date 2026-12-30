# Contributing

Thanks for helping improve Cottage. This is a public repository; treat every
commit, branch, issue, and screenshot as publishable.

## Before you start

- Read [`AGENTS.md`](AGENTS.md) for repository boundaries, protocol constants,
  layout, and licensing rules.
- Read [`DESIGN.md`](DESIGN.md) before changing a UI surface. UI work follows
  the locked direction and `docs/design/agent-ui-composition.md`.
- Report security issues privately as described in [`SECURITY.md`](SECURITY.md).
  Do not open a public issue with exploit details, credentials, or personal
  data.
- Never commit secrets, `.env` values, signing material, keystores, service
  account files, internal hostnames, or private endpoints.

## Development workflow

1. Branch from `main` with a scoped name such as `fix/deep-link` or
   `docs/voice`. Keep one concern per branch.
2. Make focused changes. Do not reformat, rename, or clean up unrelated code.
3. Run the checks that match your change before opening a pull request. See
   the verification section below.
4. Commit with a short, imperative, scoped message, for example
   `fix: reject unverified transport session`.
5. Open a pull request against `main` describing what changed and why,
   user-visible impact, security implications, commands run and their results,
   and any new attribution or licensing notes. Include before/after screenshots
   for UI changes and render them at 1280 and 390 in light and dark.
6. Address review comments with new commits. Do not force-push shared branches.

Pull request CI runs only after the repository owner or a member of the
`CI_ADMIN_USERS` repository variable approves the current head by commenting
exactly `/ci <40-hex-sha>` on the pull request. The comment must match the
current pull request head SHA; any new push needs a new approval comment.
Non-admin comments are ignored and cannot cancel an approved run. Pushes to
`main` run without an approval comment.

Do not weaken `scripts/check-boundaries.sh` or add a broad exception to make a
check pass. Fix the underlying file. Do not rename protocol constants listed
in `AGENTS.md`.

## Verification

Client checks, run from the repository root:

```bash
bash scripts/check-boundaries.sh
bun install --frozen-lockfile
bun run typecheck
bun run test
bun run build
bun run build-storybook
bun run ui:check
bun run ui:contrast
bun run ui:refs
bun run ui:hit
bun run lint
bun run format:check
```

Before a UI change, also run the rendered gates and look at the affected states
with `bun run ui:shot -- --story <id>`. `bun run ui:test` is local only because
reference snapshots are platform-specific. `bun run parity:check --report
--fail-on-new` is advisory.

For changes under `services/core-proxy/`, run the Rust and Go checks listed in
`AGENTS.md` and `services/core-proxy/README.md`.

If you touch Rust, Tauri, or mobile code and cannot run a native build, say so
in the pull request.

## Licensing and attribution

Source code is MIT-licensed. Bundled fonts are under the SIL Open Font License
1.1; the Cottage wordmark, app icons, and other brand assets are excluded from
the MIT license unless explicitly licensed. Preserve upstream and third-party
notices, add required attribution to [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md)
when adding dependencies or assets, and keep license files with vendored or
patched code.
