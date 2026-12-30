# AGENTS.md

Repository rules for contributors working on Cottage. This is a public monorepo for the Cottage client and the open-source attested proxy under `services/core-proxy/`.

## Boundaries

- **The proxy is the only server code.** Allowed work is the web UI, the Tauri native shell, shared assets, tests, repository tooling, and `services/core-proxy/`. Do not add backend, authentication, billing, control-plane, database, migration, queue, KMS, or deployment source anywhere else. The proxy may verify tokens and API keys locally and must remain reproducible without proprietary code or secrets.
- **No local proxy in the client.** The client talks to the proxy protocol directly. The standalone local proxy is `services/core-proxy/local-proxy`.
- **No updater.** Do not add the Tauri updater plugin, update endpoints, update preferences, or an in-app update checker. Releases are handled outside.
- **No remote feature flags.** Do not add a flag service, flag fetch, or remote configuration endpoint. Behavior is local and build-time.
- **No upstream endpoints or trust anchors.** Do not add upstream hosts, deployment URLs, or update URLs. The only attestation trust anchors allowed are the proxy root and release measurement manifest, pinned at build time and never fetched at runtime. A dev root is allowed only in a dev build and must never ship in a release. The transitional transport stays fail-closed and must never be presented as verified E2EE.
- **No credentials in Git.** Never commit secrets, tokens, private keys, `.env` values, signing certificates, provisioning profiles, keystores, service account files, or other platform credentials.

## Public repository hygiene

Assume every commit, branch, and issue is public and permanent. No secrets, recovery codes, private hostnames, internal URLs, account IDs, customer or personal data, personal notes, scratch files, debug leftovers, dead code, or generated build output. Keep `bun.lock` committed. Do not alter third-party notices to make a check pass.

## Protocol constants

Some upstream and protocol names are wire-format identifiers, not branding. **Never rename these or other HKDF/AAD labels and domain-separation constants:** `confide/core/v1`, `confide/core/v1:measurement:*`, `X-Confide-Session`, `X-Confide-Enc`, `application/x-confide-envelope`, `application/x-confide-frames`, `confide-core-v1`, `confide/account-secret-wrap/v1`, `confide/tinfoil-cache-secret/v1`, `confide-control-v1`, `confide-control/session/v1`, `x-maple-client-app`, `maple.remote.registration.v1`, and `@mapleai/sdk` while present.

Frozen Lane E protocol labels are also wire-format constants and must not be renamed: `application/vnd.confide.key.x25519-session.v1`, the verifier `confide-core-proxy`, `confide-device-machine-v1`, `CONFIDE_MODEL_ID`, and `CONFIDE_PROVIDER="confide"`.

Rename user-facing strings, not protocol constants. Do not add new upstream protocol headers or identifiers without reviewed design.

## Layout

Allowed top-level directories: `src/`, `public/`, `src-tauri/`, `scripts/`, `.github/`, `.storybook/`, `docs/`, and `services/core-proxy/`. Root files are limited to project configuration and documentation. Forbidden directories include `server/`, `backend/`, `proxy/`, `deploy/`, `infra/`, `migrations/`, `db/`, `k8s/`, `terraform/`, and `docker/`; paths under `services/` outside `services/core-proxy/` are forbidden.

`scripts/check-boundaries.sh` enforces layout, forbidden files, secrets, and private-endpoint patterns. Do not weaken it or add a broad exception; fix the underlying file.

## Licensing and assets

- Source code is MIT-licensed. Preserve upstream license and copyright notices, and licenses under `src-tauri/patches/`, `src-tauri/plugins/`, and `src-tauri/vendor/`.
- Bundled fonts are under the SIL Open Font License 1.1. The Cottage wordmark, app icons, and other brand assets are owned by the project and excluded from the MIT license unless explicitly licensed.
- New dependencies need a compatible license, a lockfile update, and required attribution in `THIRD_PARTY_NOTICES.md`. Add only assets that are project-owned or carry a compatible license and attribution, with source and license recorded in `THIRD_PARTY_NOTICES.md`.

## Style and pull requests

- Keep one concern per branch and one logical change per pull request. Do not mix a rebrand with a refactor or dependency upgrade.
- Do not commit directly to `main` and do not force-push shared branches. Keep diffs focused; do not reformat or rename unrelated code.
- Commit messages are short, imperative, and scoped, for example `fix: reject unverified transport session`.
- Open a pull request describing what changed and why, user-visible impact and security implications, commands run and results, screenshots for UI changes, and licensing notes. Address review with new commits.

## UI work

`DESIGN.md` is the locked visual contract; `docs/design/design-full.md` holds the full detail. Read `DESIGN.md` before changing a surface. Compose from the primitives in `src/m1/ui/`, `src/m1/chat/`, and `src/components/ui/`; update the inventory in `docs/design/agent-ui-composition.md` when adding a primitive, and add any UI dependency to `THIRD_PARTY_NOTICES.md`.

A UI change is done only after rendering it and looking at 1280 and 390 in light and dark against `docs/design/reference/`. Reference screenshots use fixture data only. If `DESIGN.md` and the code disagree, `DESIGN.md` is correct.

## Verification and releases

Run before opening a pull request:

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

CI also runs `bun run ui:fresh -- --base origin/<base>`, Playwright `geometry.pw.ts`, and `shell.pw.ts --grep "the rail resizes"` on pull requests. Pull request CI is gated on an exact `/ci <40-hex-sha>` comment by the repository owner or a `CI_ADMIN_USERS` login matching the current pull request head; pushes to `main` run without approval. `bun run ui:test` is local only because snapshots are platform-specific; `parity-advisory` in `ci.yml` runs `bun run parity:check --report --fail-on-new` as advisory. Run `cargo check` and a desktop build when touching Rust or Tauri code, and state what you could not verify.

For proxy changes, run from `services/core-proxy/`:

```bash
cargo fmt --all -- --check
cargo clippy --locked --workspace --all-targets -- -D warnings
cargo test --locked --workspace --all-targets
cargo test --locked --workspace --all-targets --no-default-features --features off
cargo test --locked --workspace --all-targets --no-default-features --features nitro
cargo audit
cargo deny check
test -z "$(gofmt -l core gateway mocks measurements/tool)"
go vet ./...
go test ./...
go test -tags off ./...
go test -tags nitro ./...
go run golang.org/x/vuln/cmd/govulncheck@v1.1.4 ./...
./scripts/e2e.sh
./scripts/check-release.sh
docker compose -f build/compose.yaml --env-file build/.env.example config >/dev/null
```

Client and proxy releases are independent. Proxy tags use `core-proxy-v<version>`. A proxy release publishes reproducible build inputs and the measurement manifest for verification; changing a pinned manifest or trust anchor requires review. Direct client builds are currently unsigned: macOS Developer ID signing and notarization and Windows Authenticode signing are not configured. Signing is planned, not done. Bundled models are verified against pinned SHA-256 hashes, not signed by the app. Do not claim an in-app updater exists.
