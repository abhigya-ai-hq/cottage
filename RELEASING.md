# Releasing

Releases build from tags. Proxy tags `core-proxy-vX.Y.Z` run `.github/workflows/release-proxy.yml` on the self-hosted ephemeral worker pool (`[self-hosted, ci, x64]`); client tags `vX.Y.Z` run `.github/workflows/release-client.yml` on GitHub-hosted runners. Both validate the tag ref and commit, fail closed on missing or placeholder inputs, and build reproducibly. Workflow files are the source of truth for exact steps and tool pins.

## Client

1. Bump the same version in `package.json`, `src-tauri/tauri.conf.json`, `src-tauri/Cargo.toml`, `src-tauri/crates/*/Cargo.toml`, and `src-tauri/Cargo.lock`; run `bash scripts/release/check-client-version.sh vX.Y.Z`.
2. Commit, tag `vX.Y.Z`, and push the tag.
3. The workflow publishes signed/notarized universal macOS DMG/ZIP, unsigned Windows NSIS x64, unsigned Linux x64 DEB/RPM/AppImage, checksums, SPDX SBOMs, and provenance attestations.

macOS builds are universal (arm64 + x86_64), signed with a Developer ID Application certificate, notarized by Apple, and stapled for both the app and the DMG; Gatekeeper should accept them. The Windows NSIS x64 and Linux x64 packages remain unsigned: Windows has no Authenticode signature (SmartScreen may require More info then Run anyway), and Linux packages have no package signature. Verify downloads with `sha256sum -c SHA256SUMS` (macOS: `shasum -a 256 -c SHA256SUMS`) and `gh attestation verify <file> --repo <owner>/<repo>`.

## Proxy

Proxy releases need an offline-signed Nitro manifest. Follow `services/core-proxy/measurements/README.md`; the private signing key stays offline and is never committed, placed in a CI secret, or copied into a build context.

The manifest binds only the published core image `oci_image_digest`. Both reproducible builds of the core image must match before push. The workflow publishes the signed manifest, signature, public key, SBOMs, digest manifests, checksums, signatures, and attestations.

Verify assets with `services/core-proxy/scripts/verify-manifest.sh`, `verify-release-pin.sh`, `check-release.sh`, and `verify-release-images.sh`. Verify images with `cosign verify`, `cosign verify-attestation --type spdxjson`, and `gh attestation verify`.

## Release environment

The protected `release` environment stores:

- `COTTAGE_NITRO_MANIFEST_B64`
- `COTTAGE_NITRO_MANIFEST_SIGNATURE_B64`
- `COTTAGE_RELEASE_PUBLIC_KEY_HEX`
- `COTTAGE_PROXY_URL`
- `APPLE_CERTIFICATE` — base64-encoded Developer ID Application `.p12` certificate and private key
- `APPLE_CERTIFICATE_PASSWORD` — password for the `.p12`
- `APPLE_SIGNING_IDENTITY` — exact string `Developer ID Application: Abhigya AI Private Limited (UVLRK3ZDWK)`
- `APPLE_API_ISSUER` — App Store Connect API issuer UUID for notarization
- `APPLE_API_KEY` — App Store Connect API key ID for notarization
- `APPLE_API_KEY_P8` — `.p8` private key contents for notarization

Workflows reject missing, placeholder, dev/test, or test-vector inputs. The private Nitro release-manifest signing key is never stored in GitHub (the Apple certificate/private key and `.p8` key are separate release-environment secrets listed above). The macOS release job fails closed unless all six Apple secrets are non-empty and the signing identity matches the exact expected string; it imports the certificate into a temporary keychain that is removed after the job. Apple secrets are passed only to macOS-only steps.

## CI

CI runs on the self-hosted ephemeral worker pool (`[self-hosted, ci, x64]`), one disposable worker per job, with no repository secrets or OIDC token. PR jobs run only after the repository owner or a `CI_ADMIN_USERS` login comments `/ci` (or `/ci <40-hex-sha>`). Plain `/ci` runs on the latest PR head; an explicit SHA must match that head. Pushes to `main` run without approval.

## Mobile and signing blockers

Mobile releases require real hosted association files, the iOS associated-domains entitlement, an audited `PrivacyInfo.xcprivacy`, store privacy answers, legal documents, and `scripts/release/check-mobile-release.sh --target <ios|android|all>`.

macOS signing and notarization are configured through the `release` environment Apple secrets above; Windows Authenticode, Linux package signing, and an in-app updater remain unconfigured, so Windows/Linux packages are unsigned and there is no updater. Never claim Windows or Linux signing or an in-app updater.
