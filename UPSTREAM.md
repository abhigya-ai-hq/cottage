# Upstream provenance

Cottage's client is a fork of the upstream client frontend. This file records
where the imported code came from and what changed after import. It is the
authoritative provenance note for this repository.

## Import source

| Field | Value |
| --- | --- |
| Upstream repository | https://github.com/MaplePrivacyLabs/Maple |
| Upstream tag | `v3.4.10` |
| Upstream commit | `58bca75907877313b0db0ed969514b1a61ccab13` |
| Import date | 2026-11-27 |
| Upstream license | MIT, Copyright (c) 2025 Cottage |

## Imported paths

The upstream repository is a monorepo. Only the client frontend was imported;
backend, proxy, SDK, deployment, and monorepo orchestration code were not.

| Upstream path | Path in this repository |
| --- | --- |
| `apps/maple-research/frontend/` | repository root (`/`) |

## Changes from upstream

The client fork is intentionally client-only. The repository also carries an
attested proxy service under `services/core-proxy/`;
that service is not part of the upstream fork. The main client divergences are:

- **Rebrand.** Product name, user-facing copy, window title, bundle identifier,
  origins, and package metadata are being changed from Maple to Cottage.
  Target identifiers are `ai.cottage.app`, `https://app.cottage.ai`, and
  `https://cottage.ai`.
- **Local proxy removed.** The embedded desktop proxy crate, its Tauri commands,
  its settings UI, and its local API surface are removed. Cottage does not ship
  a local proxy; the standalone local proxy is under
  `services/core-proxy/local-proxy`.
- **Updater removed.** The Tauri updater plugin, update endpoints, updater
  preferences, and the in-app update service are removed. Releases are handled
  outside the client.
- **Remote feature flags removed.** The remote flag client and flag-driven
  branches are removed or replaced with local, build-time behavior. The client
  does not fetch feature flags at runtime.
- **Trust roots disabled.** No PCR0 roots, verification key, or history URL
  ship for the transitional transport. Nitro document verification is still
  enforced; PCR0 identity is rejected unless explicitly configured. Missing or
  unverifiable trust data fails closed. See the warning in `README.md`.
- **Assets replaced.** Maple logos, app icons, social cards, marketing images,
  and fonts are being replaced with Cottage-owned or properly licensed assets.
  Retained upstream assets keep their own attribution and are not relicensed
  under MIT.
- **Mobile identifiers updated.** Apple and Android application identifiers,
  deep-link schemes, associated domains, and signing configuration are being
  moved to Cottage identifiers. No signing material is committed.
- **Monorepo paths removed.** Upstream `pre*` scripts and `file:`/`path:`
  dependencies that pointed outside the imported subtree are removed or
  rewritten to repo-relative paths.
- **Client boundaries enforced.** Server, database, migration, infrastructure,
  and deployment code are out of scope for this repository.
  `scripts/check-boundaries.sh` enforces the layout and content boundaries.

## Updating from upstream

When pulling a newer upstream tag:

1. Diff the new tag against `v3.4.10` and review changes that touch the imported
   paths.
2. Re-apply the Cottage changes listed above. Do not restore upstream proxy,
   updater, flags, trust anchors, or monorepo path dependencies.
3. Preserve all third-party license files in
   `src-tauri/patches/`, `src-tauri/plugins/`, and `src-tauri/vendor/`.
4. Update this file and `THIRD_PARTY_NOTICES.md` with the new tag, commit, import
   date, and any new or removed components.
5. Run `bash scripts/check-boundaries.sh`, `bun run typecheck`, `bun test`, and
   `bun run build` before opening a pull request.

## Not imported

The upstream repository also contained server-side services, an embedded proxy,
deployment automation, CI orchestration, and SDK publishing tooling. None of
that is part of Cottage's public client repository. Do not re-import it here.
