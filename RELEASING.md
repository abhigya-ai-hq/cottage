# Releasing Cottage

Cottage releases are built from tags in this repository. Client releases are unsigned today. Proxy releases are reproducible images with signed Nitro pin assets. No workflow deploys a service or commits a signing key.

All CI and release jobs run on GitHub-hosted runners:

| Job family | Runner |
| --- | --- |
| Linux checks/builds, proxy Go/Rust tests, proxy release images (single-arch amd64) | `ubuntu-24.04` |
| macOS client bundles | `macos-14` |
| Windows client bundles | `windows-2022` |
| Linux arm64 agent helper only (`linux-agent-helpers` aarch64) | `ubuntu-24.04-arm` |

There is no self-managed runner requirement and no arm64 core/proxy release matrix: the signed manifest binds one `oci_image_digest` for the single-arch core image. Fork pull requests run the same read-only CI checks with `permissions: contents: read`; no fork PR skip guards remain. Public republishing requires repository-owner approval for fork PR workflows per the repository settings checklist below.

## Versioning and tags

| Tag | Workflow | Output |
| --- | --- | --- |
| `vMAJOR.MINOR.PATCH` | `.github/workflows/release-client.yml` | Unsigned macOS DMG and ZIP, Windows NSIS installer, Linux DEB, RPM, and AppImage, plus checksums, SPDX SBOMs, and attestations |
| `core-proxy-v...` | `.github/workflows/release-proxy.yml` | Reproducible proxy images, signed Nitro manifest assets, image digest manifest, SBOMs, signatures, attestations |

Client tags must match all version sources: `package.json`, `src-tauri/tauri.conf.json`, `src-tauri/Cargo.toml` `[package] version`, every `src-tauri/crates/*/Cargo.toml` workspace member version, and the `cottage` plus workspace-member entries in `src-tauri/Cargo.lock`. Bump all of them together (and refresh `src-tauri/Cargo.lock`) before creating a `vX.Y.Z` tag. `scripts/release/check-client-version.sh vX.Y.Z` enforces the match.

Proxy tags must match the signed manifest `source_tag` exactly and `source_revision` must resolve to the release `HEAD` commit. Both workflows support `workflow_dispatch`, but must run from the tag ref (`gh workflow run <workflow> --ref <tag>`); dispatch from a branch fails closed. Each release checkout validates the tag ref first, checks out the fully qualified `refs/tags/<tag>` ref, and asserts that dereferenced `refs/tags/<tag>^{commit}` equals checked-out `HEAD` before consuming protected inputs or building artifacts. The proxy workflow also checks that the worktree is clean before reading protected secrets.

## CI and local checks

Pull request checks have no direct `pull_request` trigger. On a pull request, the repository owner or a login listed in the comma-separated repository variable `CI_ADMIN_USERS` (trimmed, case-insensitive exact match) comments exactly `/ci <40-hex-sha>`. The `gate` job in `.github/workflows/ci.yml` runs on `ubuntu-24.04` without checkout, secrets, or write permissions, verifies the comment is on a pull request, verifies the SHA equals the current pull request head obtained from the GitHub API, and emits that immutable SHA. It fails closed on malformed comments, mismatched SHAs, and API errors. Every downstream job needs the gate and checks out `${{ needs.gate.outputs.sha }}` with `persist-credentials: false`; non-admin comments cannot cancel approved runs. Push builds on `main` use `github.sha` without an approval comment. Re-running an old approval after the head changes fails closed at the gate.

`ci.yml` runs on GitHub-hosted runners with minimal `contents: read` permissions, job timeouts, and Buildx/build-layer caching for proxy image builds. Gates:
- `verify`: boundary check, `bun install --frozen-lockfile`, `bun run typecheck`, `bun run lint`, `bun run format:check`, `bun run test`, `bun audit --audit-level=high`, `bun run build`, Storybook, `ui:check`, `ui:contrast`, `ui:refs` on every CI run, `ui:fresh` on approved pull-request runs (`issue_comment` gate), Playwright geometry and settings tests, the sidebar rail resize test, and `ui:hit`.
- `proxy-paths` / `verify-proxy`: change detection with quoted shell inputs, Rust fmt/clippy/tests (dev/off/nitro), `cargo audit`, `cargo deny check`, Go format/vet/tests (dev/off/nitro), pinned `govulncheck@v1.1.4`, end-to-end and release-profile checks, compose config validation.
- `build-proxy-images`: Buildx builds of core, gateway, local-proxy, and mocks with GHA layer cache, no push.
- `build-agent-linux`: Linux x86_64 agent helper build and artifact upload.
- `workflow-hygiene`: installs checksum-verified pinned actionlint `v1.7.12` and shellcheck `v0.12.0` via `scripts/release/install-workflow-tools.sh`, then runs boundary, secret scan, action pin check, fail-closed `check-workflows.sh`, and release script fixture tests.
- `client-rust`: touched/workspace client crate fmt check, `cottage-security`/`cottage-runtime`/`cottage-agent` tests, `cargo audit`, and `cargo deny check advisories bans`. The workspace-wide fmt check is not enforced because unrelated existing files are not rustfmt-clean.
- `rust-main`: full main `cottage` crate library suite through `scripts/test-rust-main.sh`, with `src-tauri/models`, `src-tauri/resources/agent`, and `src-tauri/onnxruntime-linux` staged/cached and provisioned from pinned providers on a cache miss.

All third-party actions are pinned to 40-character commit SHAs with version comments; every checkout sets `persist-credentials: false`; shell steps receive GitHub contexts through `env:` and quote them.

Local workflow checks (install actionlint `v1.7.12` and shellcheck `v0.12.0` locally, or use the checksummed Linux installer):

```bash
bash scripts/check-boundaries.sh
bash scripts/release/secret-scan.sh
bash scripts/release/check-action-pins.sh
bash scripts/release/check-workflows.sh
bash scripts/release/test-client-version.sh
bash services/core-proxy/scripts/test-release-promotion.sh
bash services/core-proxy/scripts/test-release-images.sh
```

## Protected release environment and external variables

Create the GitHub Environment `release` with required reviewers and deployment restrictions to release tags. Store the signed release inputs there as environment secrets:

- `COTTAGE_NITRO_MANIFEST_B64` — base64 of the offline-signed Nitro manifest (non-placeholder release manifest).
- `COTTAGE_NITRO_MANIFEST_SIGNATURE_B64` — base64 of its detached Ed25519 signature sidecar JSON.
- `COTTAGE_RELEASE_PUBLIC_KEY_HEX` — 64 lowercase hex characters of the release public key (public key only; never a private key).

Define one non-secret repository or `release` environment variable:

- `COTTAGE_PROXY_URL` — sealed production proxy origin (bare HTTPS origin, matching the exact production CSP `connect-src` token in `src-tauri/tauri.conf.json`).

The client workflow exports that single value to both `COTTAGE_PROXY_URL` and `VITE_PROXY_URL` in the pin-preparing job and every build job, fails fast if it is missing or empty, and never accepts mismatched or placeholder values. The proxy workflow uses the same variable because pin preparation also runs a release-mode client build. Both release workflows fail closed on missing inputs, placeholder manifests, dev/test markers, or the public synthetic test-vector key; no release workflow accepts a placeholder/test-vector path or fixture.

## Client release: unsigned first

1. Bump the version consistently in `package.json`, `src-tauri/tauri.conf.json`, `src-tauri/Cargo.toml`, `src-tauri/crates/*/Cargo.toml`, and `src-tauri/Cargo.lock`; run `bash scripts/release/check-client-version.sh vX.Y.Z`; commit; create and push matching tag `vX.Y.Z`.
2. The `validate` job verifies the tag ref, fully qualified tag commit, and matching version across JSON, Cargo manifests, workspace crates, and the lockfile.
3. The dedicated `prepare` job runs on `ubuntu-24.04` with protected `release` environment, Go (`actions/setup-go`, used by the manifest tool), Node, and Bun. It verifies the signed pin with `scripts/release/stage-client-release-pin.sh` (shared `services/core-proxy/scripts/lib-release-pin.sh` client binding), `scripts/generate-client-pins.ts`, and `scripts/check-client-pins.ts` under `COTTAGE_RELEASE_BUILD=1`. It uploads the verified pin artifact for the build jobs; the pin exists only in runner worktrees and is never committed. Client mode requires a clean worktree, signature/public-key/placeholder/dev-test-marker/test-vector checks, `source_tag` resolving through `refs/tags/<source_tag>^{commit}` to the `source_revision` commit, and source commit equal to or an ancestor of client HEAD. Client `v*` tags stay independent of proxy `core-proxy-v*` tags.
4. Native runners build the unsigned bundles: `ubuntu-24.04` (Linux helpers built in pinned Rust containers on x64 and arm64 runners), `macos-14` (plus local Apple-silicon helper), and `windows-2022`. Toolchains are pinned to Node 20.19.5, Bun 1.3.5, and Rust 1.94.1. Build jobs install the signed pin artifact after the placeholder-pin unit/typecheck tests, stage Linux/macOS/Windows helpers, ONNX Runtime, Windows VC runtime DLLs, and bundled models, then run `node scripts/agent-resources.mjs --release` before `COTTAGE_RELEASE_BUILD=1 bunx tauri build`. Windows inherits the base `tauri.conf.json` legal/base resources, has zero helper targets, and its NSIS bundle stages the signed ONNX Runtime and VC runtime DLLs via `src-tauri/scripts/stage-windows-runtime-dlls.ps1`; verify the Windows installer contains those DLLs and the base legal resources in release QA.
5. The `publish` job generates a real SPDX **source** SBOM over the checked-out source tree and a separate SPDX **release artifact** SBOM over the downloaded bundles, writes `SHA256SUMS`, attests build provenance and both SBOMs, and creates a GitHub Release attached to the tag. Release notes state that builds are unsigned.

Client artifacts are unsigned:

- macOS has no Developer ID signature and no notarization. Gatekeeper may require right-click **Open**.
- Windows has no Authenticode signature. SmartScreen may require **More info** then **Run anyway**.
- Linux packages and AppImage are unsigned too.

Verify downloads outside the repository against `SHA256SUMS`, provenance, and SBOM attestations:

```bash
verify_dir=$(mktemp -d "${TMPDIR:-/tmp}/cottage-verify-client.XXXXXX")
# Download all release assets into "$verify_dir" before continuing.
(cd "$verify_dir" && sha256sum -c SHA256SUMS)
# macOS: (cd "$verify_dir" && shasum -a 256 -c SHA256SUMS)
gh attestation verify "$verify_dir/<downloaded-file>" --repo <owner>/<repo>
gh attestation verify "$verify_dir/<downloaded-file>" --repo <owner>/<repo> --predicate-type https://spdx.dev/Document
```

The macOS DMG/ZIP, Windows NSIS installer, and Linux DEB/RPM/AppImage are attached to the GitHub Release. No updater, backend publish, or signing key is part of the client workflow.

## Proxy release and offline Nitro signing

The Nitro manifest is signed offline. The private signing key stays with the release operator in a file named by `COTTAGE_RELEASE_SIGNING_KEY_FILE`; it must never be committed, placed in a CI secret, or copied into a build context or artifact. Follow `services/core-proxy/measurements/README.md`:

1. Build from a clean tagged commit `core-proxy-v...` with the pinned Dockerfiles and reproducibility flags. Record `source_revision` (the release HEAD commit), `source_tag` (the exact expected `core-proxy-v...` tag), `image_sha256` (EIF digest), `oci_image_digest` (OCI registry digest of the measured **core** image only), `build_recipe_sha256`, `lockfile_hashes`, and PCRs measured from the booted enclave. Record the local-proxy and gateway registry digests separately, never in `oci_image_digest`. Proxy verification requires a clean worktree, `source_revision` resolving to HEAD, and `source_tag` resolving through `refs/tags/<source_tag>^{commit}` (annotated or lightweight) to that HEAD and equal to the expected release tag.
2. The signed manifest must already contain the published core image `oci_image_digest`. Obtain that digest from a controlled reproducible build of the core image pushed by digest to a staging namespace (or an equivalent registry digest calculation) before signing. Only the core image digest is bound by the manifest; the local-proxy image embeds the signed manifest, so its digest is never compared with `oci_image_digest`. The release workflow never invents or edits the signed manifest.
3. Sign the exact manifest bytes offline, for example with `services/core-proxy/scripts/sign-manifest.sh` and a fresh `--key-id`. Keep only the public key, manifest, and signature for publishing.

The proxy release job runs on `ubuntu-24.04` with protected `release` environment and minimal job permissions (`contents: write`, `packages: write`, `id-token: write`, `attestations: write`). It decodes protected inputs, runs `prepare-release-pin.sh`, stages release inputs, explicitly verifies manifest `source_tag` equals the release tag and `source_revision` resolves to `HEAD`, runs `check-release.sh`, and double-builds `core`, `gateway`, and `local-proxy` with `verify-reproducible-build.sh` in Nitro mode. Both clean builds of each image must match before **any** push; the verified image IDs are retained rather than rebuilt.

Those verified image IDs are staged to `ghcr.io/<owner>/<repo>/{core,gateway,local-proxy}` under unique per-run staging tags. Before any staging push, `promote-release-image.sh --preflight-state` checks registry access and reports whether each immutable release tag is absent or already exists (distinguishing a true 404/absent tag from registry/auth errors, network errors, and unknown failures, which all fail closed). The shared `services/core-proxy/scripts/verify-release-images.sh` then compares the staged **core** registry digest with the signed manifest `oci_image_digest` and fails closed on mismatch; it records the local-proxy and gateway digests separately in `image-digests.json` and `image-digests.txt` and never compares local-proxy to the manifest field. A digest-bound preflight (`promote-release-image.sh --preflight`) then checks each existing tag against the staged digest before signing/promotion. Images receive pinned `syft v1.58.0` SPDX SBOMs, keyless cosign signatures and SBOM attestations verified against the release workflow identity, and GitHub build provenance attestations.

Only after digest binding, signatures, and attestations pass does the workflow promote the exact digests to immutable `core-proxy-v...` release tags using `promote-release-image.sh`. Promotion is retry-safe: an existing tag that resolves to the same verified digest succeeds without another push, while an existing tag with a different digest fails closed; a first attempt requires absence. Pinned tooling is installed via pinned action SHAs/checksummed installers (cosign `v2.6.6`, cosign-installer action SHA, anchore/sbom-action SHA with syft `v1.58.0`, Go/Rust/Node/Bun pinned toolchains); no mutable Docker Hub base assumptions are introduced.

The GitHub Release attaches the signed Nitro manifest, detached signature, release public key, `core.spdx.json`, `gateway.spdx.json`, `local-proxy.spdx.json`, image digest manifest (`image-digests.json` and `image-digests.txt`), `image-reproducibility.txt`, and `SHA256SUMS`. Publishing is retry-safe: if the GitHub Release already exists from a partial attempt, assets are uploaded with `gh release upload --clobber` instead of failing on create; signature/tag promotion remains idempotent for the same verified digest.

Verify proxy assets and images (replace `<owner>/<repo>` with the repository path):

```bash
verify_dir=$(mktemp -d "${TMPDIR:-/tmp}/cottage-verify-proxy.XXXXXX")
# Download the release assets into "$verify_dir" before continuing; keep them
# outside the repository because the verification scripts require a clean
# worktree.
(cd "$verify_dir" && sha256sum -c SHA256SUMS)
# macOS: (cd "$verify_dir" && shasum -a 256 -c SHA256SUMS)

(cd services/core-proxy && ./scripts/verify-manifest.sh \
  --manifest "$verify_dir/nitro-manifest.json" \
  --signature "$verify_dir/nitro-manifest.sig.json" \
  --public-key-file "$verify_dir/release-public-key.hex")

(cd services/core-proxy && \
  COTTAGE_NITRO_MANIFEST="$verify_dir/nitro-manifest.json" \
  COTTAGE_NITRO_MANIFEST_SIGNATURE="$verify_dir/nitro-manifest.sig.json" \
  COTTAGE_RELEASE_PUBLIC_KEY_FILE="$verify_dir/release-public-key.hex" \
  ./scripts/verify-release-pin.sh)

(cd services/core-proxy && \
  COTTAGE_NITRO_MANIFEST="$verify_dir/nitro-manifest.json" \
  COTTAGE_NITRO_MANIFEST_SIGNATURE="$verify_dir/nitro-manifest.sig.json" \
  COTTAGE_RELEASE_PUBLIC_KEY_FILE="$verify_dir/release-public-key.hex" \
  ./scripts/check-release.sh)

# The core image digest must match the signed manifest oci_image_digest.
cosign verify \
  --certificate-identity "https://github.com/<owner>/<repo>/.github/workflows/release-proxy.yml@refs/tags/core-proxy-vX.Y.Z" \
  --certificate-oidc-issuer https://token.actions.githubusercontent.com \
  ghcr.io/<owner>/<repo>/core@sha256:<core-digest>

cosign verify-attestation --type spdxjson \
  --certificate-identity "https://github.com/<owner>/<repo>/.github/workflows/release-proxy.yml@refs/tags/core-proxy-vX.Y.Z" \
  --certificate-oidc-issuer https://token.actions.githubusercontent.com \
  ghcr.io/<owner>/<repo>/core@sha256:<core-digest>

# Local-proxy and gateway are verified by their own digests from image-digests.json.
cosign verify \
  --certificate-identity "https://github.com/<owner>/<repo>/.github/workflows/release-proxy.yml@refs/tags/core-proxy-vX.Y.Z" \
  --certificate-oidc-issuer https://token.actions.githubusercontent.com \
  ghcr.io/<owner>/<repo>/local-proxy@sha256:<local-proxy-digest>

cosign verify \
  --certificate-identity "https://github.com/<owner>/<repo>/.github/workflows/release-proxy.yml@refs/tags/core-proxy-vX.Y.Z" \
  --certificate-oidc-issuer https://token.actions.githubusercontent.com \
  ghcr.io/<owner>/<repo>/gateway@sha256:<gateway-digest>

gh attestation verify <downloaded-image-or-asset-subject> --repo <owner>/<repo>
```

Check the downloaded manifest against published digests from `services/core-proxy`:

```bash
(cd services/core-proxy && ./scripts/verify-release-images.sh \
  --manifest "$verify_dir/nitro-manifest.json" \
  --core-digest "sha256:<core-digest>" \
  --local-proxy-digest "sha256:<local-proxy-digest>" \
  --gateway-digest "sha256:<gateway-digest>" \
  --out "$verify_dir/image-digests-verify.json")
```

The script compares `oci_image_digest` with the core digest only and records local-proxy/gateway digests separately. Registry digest inputs may be `sha256:<64 lowercase hex>` or bare 64 lowercase hex.

`check-release.sh` requires Go, Cargo, and the pinned toolchains. It rejects dev, off, mock, placeholder, and test-vector markers and builds positive controls proving the checks can see those markers. Placeholder files in the repository are templates only.

## Dry-run contract

- **Validation-only path:** both release workflows validate tag/ref/version and workflow YAML; validation jobs stop before building or publishing when inputs are absent. Static checks (`check-workflows.sh`, `check-action-pins.sh`, shell fixture tests) are runnable with no release secrets.
- **Full dry run:** a full signed build/sign/publish dry run requires either (a) the real public-release signed Nitro manifest and public key in the protected `release` environment (offline signing already done; no private signing key in CI), or (b) a temporary **non-public** test repository with a separately generated **non-placeholder** test signing key pair whose public key, manifest, and signature are stored only in that test repository's protected `release` environment. Test keys, manifests, and signatures are never checked in and are never the public synthetic test-vector key.
- Placeholder/test-vector keys are always rejected by the shared pin library and both release workflows. Unit/shell synthetic tests live only in local fixture scripts and are never selectable by release workflows.

## Mobile release prerequisites

Mobile packaging and store submission are blocked until all of these are real and reviewed. Do not fabricate values or reuse test fixtures:

- **Hosted association files.** `public/.well-known/apple-app-site-association` must contain non-empty `applinks.details` derived from the real Apple Team ID and bundle ID `ai.cottage.app` (for example, an `appID` of `<TEAM_ID>.ai.cottage.app` with the claimed components). `public/.well-known/assetlinks.json` must contain a non-empty relation for package `ai.cottage.app` and the real Android signing certificate SHA-256 fingerprint(s). Both must be published at `https://app.cottage.ai/.well-known/apple-app-site-association` and `https://app.cottage.ai/.well-known/assetlinks.json` with the deployment's real values. The repository keeps empty placeholder files until those values exist; `scripts/release/check-mobile-release.sh --target ios` and `--target android` fail on them.
- **iOS associated-domains entitlement.** `src-tauri/gen/apple/Cottage_iOS/Cottage_iOS.entitlements` (and the matching `project.yml` target properties) must declare `com.apple.developer.associated-domains` with `applinks:app.cottage.ai`, and the Apple provisioning profile must enable the Associated Domains capability for `ai.cottage.app`.
- **Apple privacy manifest.** Add the audited `src-tauri/gen/apple/Cottage_iOS/PrivacyInfo.xcprivacy` after auditing the binary and bundled SDKs for required-reason APIs and collected data. The manifest must match the audit, not be invented. `PrivacyInfo.xcprivacy` is required by the mobile release gate.
- **App Store privacy answers.** Complete the App Store Connect privacy questionnaire from the real implementation and the audited privacy manifest. It must match `docs/data-flows.md` and the shipped binary.
- **Google Play Data Safety.** Complete the Play Console Data Safety form from the real Android implementation, permissions, and SDKs. It must match `docs/data-flows.md` and the shipped APK.
- **Legal documents.** Publish the hosted privacy policy and terms of service for the deployed services before a public mobile release.
- **Preflight gate.** Run `bash scripts/release/check-mobile-release.sh --target <ios|android|all>` from mobile packaging/release steps (never desktop jobs). `--target desktop` prints a skip and exits 0. `bash scripts/test-mobile-release.sh` exercises the pass/fail contract with temporary fixtures only.

## Signing prerequisites for later

Code signing is not configured and must not be claimed until the credentials and workflows exist:

- **macOS:** Apple Developer ID Application certificate, hardened runtime review, `codesign`, `xcrun notarytool submit`, and `xcrun stapler staple`; update the bundle signing settings and release verification.
- **Windows:** Authenticode signing with an EV or Microsoft Trusted Signing certificate, timestamping, and installer plus executable signing verification.
- **Linux:** distribution package signing and repository key custody for any apt/rpm repository; the current release only publishes unsigned package files with checksums.
- **External legal and package prerequisites still pending:** native signing accounts, certificate procurement and custody, key rotation policy, privacy policy and terms, App Store privacy answers, Google Play Data Safety declarations for any mobile distribution, `PrivacyInfo.xcprivacy`, Homebrew tap/formula accounts, APT/RPM repository accounts and keys, Snap Store accounts and review, legal/license review for distributed models and third-party assets, and update-signing infrastructure if an updater is ever added. See **Mobile release prerequisites** above. None of these are created or claimed by these workflows.

## Repository settings checklist

Configure these in GitHub before treating a release as protected:

- [ ] Enable private vulnerability reporting and a security policy.
- [ ] Enable secret scanning and push protection.
- [ ] Enable Dependabot alerts, security updates, and dependency update configuration.
- [ ] Enable CodeQL code scanning for the default branch.
- [ ] Protect `main` with a ruleset or branch protection: required CI checks, review, and no force pushes.
- [ ] Create the protected `release` environment with required reviewers and restrict deployment branches/tags to release tags.
- [ ] Store only the three signed release secrets and the non-secret `COTTAGE_PROXY_URL` variable in the `release` environment; never store a private signing key in GitHub.
- [ ] Limit GitHub Actions to allowed, pinned actions and require full-SHA pinning.
- [ ] Enable release and tag immutability, and prevent release/tag deletion or overwrite.
- [ ] Require approval for first-time or fork pull-request workflows, and keep fork PRs read-only.
- [ ] Configure package visibility and immutable package tags for GHCR images.
