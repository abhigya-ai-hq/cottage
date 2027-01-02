# AGENTS.md

Cottage is a public monorepo for the client and the open-source attested proxy at `services/core-proxy/`.

## Boundaries

- The proxy is the only server code. Never add backend, auth, billing, control-plane, database, migration, queue, KMS, or deployment source elsewhere. The proxy may verify tokens and API keys locally and must stay reproducible without proprietary code or secrets.
- No local proxy. The client talks to the proxy protocol directly. Do not add a local proxy component to the client, the service, or the tooling.
- No updater plugin, endpoints, preferences, or in-app update checker.
- No remote feature flags or runtime flag fetches; behavior is local and build-time.
- No upstream hosts, deployment URLs, update URLs, or runtime-fetched trust anchors. Only the proxy root, build-time release trust roots (selected from an owner-supplied `COTTAGE_TRUST_ROOTS_FILE`), and the signed release-policy bundle served by the core may be trust anchors. The measurement manifest is a build input, not a client trust anchor. A dev root is allowed only in dev builds and must never ship in a release.
- The transitional transport stays fail-closed and must never be presented as verified E2EE.
- Never commit secrets, tokens, private keys, `.env` values, signing certificates, provisioning profiles, keystores, service-account files, or platform credentials.

## Public repo hygiene

Assume every commit, branch, and issue is public and permanent. No secrets, recovery codes, private hostnames, internal URLs, account IDs, customer or personal data, personal notes, scratch files, debug leftovers, dead code, or generated build output. Keep `bun.lock` committed. Do not alter third-party notices to make a check pass.

## Protocol constants

Never rename these wire-format identifiers:

`confide/core/v1`, `confide/core/v1:measurement:*`, `X-Confide-Session`, `X-Confide-Enc`, `application/x-confide-envelope`, `application/x-confide-frames`, `confide-core-v1`, `confide/account-secret-wrap/v1`, `confide/tinfoil-cache-secret/v1`, `confide-control-v1`, `confide-control/session/v1`, `x-maple-client-app`, `maple.remote.registration.v1`, `@mapleai/sdk`.

Frozen Lane E identifiers: `application/vnd.confide.key.x25519-session.v1`, `confide-core-proxy`, `confide-device-machine-v1`, `CONFIDE_MODEL_ID`, `CONFIDE_PROVIDER="confide"`.

Rename user-facing strings, not protocol constants. Do not add protocol headers or identifiers without reviewed design.

## Layout

Allowed top-level dirs: `src/`, `public/`, `src-tauri/`, `scripts/`, `.github/`, `.storybook/`, `docs/`, and `services/core-proxy/`. Root files are project config and docs only. Forbidden: `server/`, `backend/`, `proxy/`, `deploy/`, `infra/`, `migrations/`, `db/`, `k8s/`, `terraform/`, `docker/`, and paths under `services/` outside `services/core-proxy/`.

`scripts/check-boundaries.sh` enforces layout, forbidden files, secrets, and private-endpoint patterns. Fix the underlying file; never weaken the check or add a broad exception.

## Licensing

Code is MIT. Preserve upstream copyrights and licenses under `src-tauri/patches/`, `src-tauri/plugins/`, and `src-tauri/vendor/`. Fonts are SIL OFL 1.1. The Cottage wordmark, app icons, and brand assets are project-owned and excluded from MIT unless explicitly licensed.

New dependencies need a compatible license, lockfile update, and `THIRD_PARTY_NOTICES.md` attribution. Only add project-owned or compatibly licensed assets, with source and license recorded in `THIRD_PARTY_NOTICES.md`.

## Style and PRs

One concern per branch and PR; never mix a rebrand with a refactor or dependency upgrade. Do not commit to `main` or force-push shared branches. Keep diffs focused; do not reformat or rename unrelated code. Use short, imperative, scoped commit messages, e.g. `fix: reject unverified transport session`.

PRs state what changed and why, user-visible impact, security implications, commands run and results, licensing notes, and screenshots for UI changes. Address review with new commits.

## UI

`DESIGN.md` is the locked visual contract; `docs/design/design-full.md` holds full detail. Read `DESIGN.md` before changing a UI surface. Compose from `src/m1/ui/`, `src/m1/chat/`, and `src/components/ui/`; update `docs/design/agent-ui-composition.md` when adding a primitive, and record UI dependencies in `THIRD_PARTY_NOTICES.md`. Never add or reintroduce the circular seal mark (ring, centre dot, short tail; formerly `M1Seal`) anywhere in the app.

A UI change is done only after rendering 1280 and 390 in light and dark against `docs/design/reference/`. Reference screenshots use fixture data only. If `DESIGN.md` and code disagree, `DESIGN.md` wins.

## Checks

Client, before a PR:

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
bun run lint && bun run format:check
```

CI also runs `bun run ui:fresh -- --base origin/<base>`, Playwright `geometry.pw.ts`, and `shell.pw.ts --grep "the rail resizes"`. PR CI is gated on a `/ci` comment (or legacy `/ci <40-hex-sha>`) by the repository owner or a `CI_ADMIN_USERS` login; plain `/ci` runs on the PR head, and an explicit SHA must match that head. `main` pushes run without approval. `bun run ui:test` is local only; `ci.yml` runs `bun run parity:check --report --fail-on-new` as advisory. Run `cargo check` and a desktop build for Rust or Tauri changes, and state what you could not verify.

Proxy, from `services/core-proxy/`:

```bash
cargo fmt --all -- --check
cargo clippy --locked --workspace --all-targets -- -D warnings
cargo test --locked --workspace --all-targets
cargo test --locked --workspace --all-targets --no-default-features --features off
cargo test --locked --workspace --all-targets --no-default-features --features nitro
cargo audit
cargo deny check
test -z "$(gofmt -l core mocks measurements/tool)"
go vet ./...
go test ./...
go test -tags off ./...
go test -tags nitro ./...
go run golang.org/x/vuln/cmd/govulncheck@v1.1.4 ./...
./scripts/e2e.sh
./scripts/check-release.sh
docker compose -f build/compose.yaml --env-file build/.env.example config >/dev/null
```

Client and proxy releases are independent; proxy tags are `core-proxy-v<version>`. Proxy releases publish reproducible build inputs and the measurement manifest; changing build-time trust roots or client trust-anchor handling requires review. macOS client builds are universal, signed with Developer ID Application, and notarized/stapled; Windows and Linux client packages remain unsigned (no Authenticode or Linux package signing). Bundled models are verified against pinned SHA-256 hashes, not signed. Never claim an in-app updater exists.
