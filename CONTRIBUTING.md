# Contributing

Treat every commit, branch, issue, and screenshot as public. Never commit secrets, internal URLs, private data, or signing material.

Read `AGENTS.md` before changing the repo, `DESIGN.md` before UI work, and `SECURITY.md` for vulnerability reporting.

## Workflow

- Branch from `main`; one concern per branch.
- Keep changes focused; no unrelated cleanup or formatting.
- Use short, imperative, scoped commits.
- Open a PR with what/why, impact, checks run, and licensing notes. UI PRs include 1280/390 light and dark screenshots.
- Address review with new commits; do not force-push shared branches.

CI runs on `/ci` (or `/ci <40-hex-sha>`) from the owner or a `CI_ADMIN_USERS` login. Plain `/ci` runs on the latest PR head; an explicit SHA must match that head. Pushes to `main` run without approval.

## Checks

Run the checks in `AGENTS.md` that match your change. Never weaken `scripts/check-boundaries.sh` or rename protocol constants.

## Licensing

Code is MIT. Preserve notices, update `THIRD_PARTY_NOTICES.md` for new dependencies or assets, and keep license files with vendored or patched code.
