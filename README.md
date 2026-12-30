# Cottage

Cottage is a monorepo for the Cottage client and the open-source attested proxy
service under [`services/core-proxy/`](services/core-proxy/). The client is a
React/Vite web UI wrapped in a Tauri 2 native shell for desktop and mobile.

Cottage is in development. Hosted services are not part of this repository, and
production Nitro attestation is not deployed.

> [!WARNING]
> **Transitional transport, no active trust verification.**
>
> The transitional transport retained for UI development is fail-closed. End-to-end encryption and attestation guarantees do not apply to
> this build. Do not use it for sensitive, regulated, or production data.
> Do not "fix" a trust failure by disabling a check or accepting an unverified
> key.

`services/core-proxy/` is intentionally public so anyone can inspect its source
and verify its reproducible container images and measurement inputs.

## Status

- **Client and proxy.** Web UI, native shell, shared assets, tests, and the
  attested proxy live here.
- **No hosted backend.** Authentication, databases, the control plane, billing,
  KMS policy, server APIs, and deployment are out of scope for this repository.
- **No local proxy in the client.** The standalone local proxy is
  `services/core-proxy/local-proxy`.
- **No updater.** The client does not check for or install updates.
- **No remote feature flags.** Behavior is local and build-time.
- **Target identifiers.** Bundle identifier `ai.cottage.app`, origins
  `https://app.cottage.ai` and `https://cottage.ai`.
- **Provenance.** See [`UPSTREAM.md`](UPSTREAM.md).

## Requirements

- Bun 1.3.5 (pinned in `package.json`)
- Node.js 20.19+ for Storybook
- Rust 1.94.1 and Cargo for the Tauri shell and proxy service
- Go for the proxy service
- [Tauri 2 platform prerequisites](https://v2.tauri.app/start/prerequisites/)
- Xcode or Android Studio with a JDK, SDK, and NDK for mobile builds

## Quick start

Run client commands from the repository root:

```bash
bun install --frozen-lockfile
bun run typecheck
bun run test
bun run build
```

Run proxy checks from `services/core-proxy/`:

```bash
cargo fmt --all -- --check
cargo clippy --locked --workspace --all-targets -- -D warnings
cargo test --locked --workspace --all-targets
go vet ./...
go test ./...
```

`package.json` is authoritative for script names. `bun run desktop:dev` and
`bun run desktop:build` fetch and SHA-256 check the bundled models first.
`.env.example` is fail-closed and names no upstream host or trust root; copy it
to `.env.local` for local overrides and never commit environment values.

## Release notes

Direct client builds are currently unsigned: macOS Developer ID signing and
notarization and Windows Authenticode signing are not configured. Signing is
planned, not done. On macOS, right-click the app and choose **Open** to pass
Gatekeeper; on Windows, choose **More info** then **Run anyway** on the
SmartScreen prompt. Bundled models are verified against pinned SHA-256 hashes;
they are not signed by the app. See [`docs/android-build.md`](docs/android-build.md)
for mobile signing and native build steps.

## Documentation

- [`docs/m1.md`](docs/m1.md) — trust boundary, auth contract, proxy contract
- [`docs/m1-sync.md`](docs/m1-sync.md) — Account Secret, envelope, Evolu sync
- [`docs/voice.md`](docs/voice.md), [`docs/voice-input.md`](docs/voice-input.md) — voice and dictation
- [`docs/phone-control.md`](docs/phone-control.md) — remote agent control
- [`docs/data-flows.md`](docs/data-flows.md) — network and data flows
- [`CONTRIBUTING.md`](CONTRIBUTING.md) — contribution guide
- [`AGENTS.md`](AGENTS.md) — contributor repository rules
- [`SECURITY.md`](SECURITY.md) — vulnerability reporting

## License and attribution

Source code is MIT-licensed; see [`LICENSE`](LICENSE) and [`NOTICE`](NOTICE).
Bundled fonts are under the SIL Open Font License 1.1. The Cottage wordmark, app
icons, and other brand assets are owned by the project and excluded from the MIT
license unless explicitly licensed. See [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md)
for attribution and media licensing.
