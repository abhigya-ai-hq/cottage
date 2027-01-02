# Releasing

Releases build from tags. Proxy tags `core-proxy-vX.Y.Z` run `.github/workflows/release-proxy.yml` on the self-hosted ephemeral worker pool (`[self-hosted, ci, x64]`); client tags `vX.Y.Z` run `.github/workflows/release-client.yml` on GitHub-hosted runners. Both validate the tag ref and commit, fail closed on missing or placeholder inputs, and build reproducibly. Workflow files are the source of truth for exact steps and tool pins.

## Client

1. Bump the same version in `package.json`, `src-tauri/tauri.conf.json`, `src-tauri/Cargo.toml`, `src-tauri/crates/*/Cargo.toml`, and `src-tauri/Cargo.lock`; run `bash scripts/release/check-client-version.sh vX.Y.Z`.
2. Commit, tag `vX.Y.Z`, and push the tag.
3. The workflow publishes signed/notarized universal macOS DMG/ZIP, unsigned Windows NSIS x64, unsigned Linux x64 DEB/RPM/AppImage, checksums, SPDX SBOMs, and provenance attestations.

macOS builds are universal (arm64 + x86_64), signed with a Developer ID Application certificate, notarized by Apple, and stapled for both the app and the DMG; Gatekeeper should accept them. The Windows NSIS x64 and Linux x64 packages remain unsigned: Windows has no Authenticode signature (SmartScreen may require More info then Run anyway), and Linux packages have no package signature. Verify downloads with `sha256sum -c SHA256SUMS` (macOS: `shasum -a 256 -c SHA256SUMS`) and `gh attestation verify <file> --repo <owner>/<repo>`.

## Proxy

Proxy releases build from a tagged clean commit with an owner-supplied measurement manifest build input stored in the protected `release` environment. Follow `services/core-proxy/measurements/README.md` to construct and validate the measurement manifest; the workflow inspects its source tag, source revision, and core image digest as build/reproducibility inputs only. Before staging, the workflow rejects a placeholder manifest, missing inspected fields, known fixture marker literals, and placeholder/dev/test/synthetic/fixture marker classes in every inspected measurement field. The measurement manifest is not a client trust anchor or connection policy.

The manifest records the published core image `oci_image_digest`. Both reproducible builds of the core image must match before push. The workflow publishes the measurement manifest build input, SBOMs, digest manifests, checksums, signatures, and attestations. Client trust uses the signed release-policy bundle and build-time trust roots documented in `docs/release-trust.md` and `services/core-proxy/release/README.md`; the proxy release workflow does not create production root or release keys and fails closed when owner inputs are absent.

Verify assets with `services/core-proxy/scripts/verify-manifest.sh` (optional measurement-signature provenance check), `check-release.sh`, and `verify-release-images.sh` (measurement build-input digest binding). Verify images with `cosign verify`, `cosign verify-attestation --type spdxjson`, and `gh attestation verify`.

## Release environment

The protected `release` environment stores:

- `COTTAGE_TRUST_ROOTS_B64` — base64 of the owner-supplied trust-root JSON for client release builds; decoded into a runner-temp file and consumed through `COTTAGE_TRUST_ROOTS_FILE` with `COTTAGE_RELEASE_BUILD=1`
- `COTTAGE_MEASUREMENT_MANIFEST_B64` — base64 of the owner-supplied measurement manifest build input for proxy releases (inspection and core digest binding only; not a client trust anchor)
- `COTTAGE_PROXY_URL`
- `APPLE_CERTIFICATE` — base64-encoded Developer ID Application `.p12` certificate and private key
- `APPLE_CERTIFICATE_PASSWORD` — password for the `.p12`
- `APPLE_SIGNING_IDENTITY` — exact string `Developer ID Application: Abhigya AI Private Limited (UVLRK3ZDWK)`
- `APPLE_API_ISSUER` — App Store Connect API issuer UUID for notarization
- `APPLE_API_KEY` — App Store Connect API key ID for notarization
- `APPLE_API_KEY_P8` — `.p8` private key contents for notarization

Release workflows fail closed on missing owner inputs. The client release rejects missing, empty, malformed-base64, non-UTF-8, placeholder, test-only, synthetic, or non-production marker, malformed, and fixture trust-root inputs. The proxy release rejects a missing or placeholder measurement manifest and placeholder/dev/test/synthetic/fixture marker classes in the inspected measurement fields, plus known fixture marker literals in the raw manifest. The client release stages `COTTAGE_TRUST_ROOTS_B64` into a runner-temp file, validates it with `scripts/generate-trust-roots.ts` in release mode, and uses only that owner file for the final packaged build; tests and typecheck use the committed dev root. No production root, release private key, or measurement signing key is stored in GitHub (the Apple certificate/private key and `.p8` key are separate release-environment secrets listed above). The macOS release job fails closed unless all six Apple secrets are non-empty and the signing identity matches the exact expected string; it imports the certificate into a temporary keychain that is removed after the job. Apple secrets are passed only to macOS-only steps.

## CI

CI runs on the self-hosted ephemeral worker pool (`[self-hosted, ci, x64]`), one disposable worker per job, with no repository secrets or OIDC token. PR jobs run only after the repository owner or a `CI_ADMIN_USERS` login comments `/ci` (or `/ci <40-hex-sha>`). Plain `/ci` runs on the latest PR head; an explicit SHA must match that head. Pushes to `main` run without approval.

After the `/ci` gate, CI runs in three fail-fast phases: static and hygiene checks, then client verification and helper builds, then heavy runtime, proxy, and advisory jobs. A failure in an earlier phase skips the later phases.

## Mobile and signing blockers

Mobile releases require real hosted association files, the iOS associated-domains entitlement, an audited `PrivacyInfo.xcprivacy`, store privacy answers, legal documents, and `scripts/release/check-mobile-release.sh --target <ios|android|all>`.

macOS signing and notarization are configured through the `release` environment Apple secrets above; Windows Authenticode, Linux package signing, and an in-app updater remain unconfigured, so Windows/Linux packages are unsigned and there is no updater. Never claim Windows or Linux signing or an in-app updater.
