# Upstream provenance

Cottage's client is a fork of [`MaplePrivacyLabs/Maple`](https://github.com/MaplePrivacyLabs/Maple) tag `v3.4.10`, commit `58bca75907877313b0db0ed969514b1a61ccab13`, imported 2026-11-27 under MIT, Copyright (c) 2025 Cottage.

Only `apps/maple-research/frontend/` was imported. Backend, proxy, SDK, deployment, and monorepo orchestration code were not.

## Cottage changes

- Rebranded to Cottage (`ai.cottage.app`, `app.cottage.abhigya.ai`, `cottage.ai`).
- Removed the embedded local proxy. Cottage does not ship or include a local proxy; the client implements the proxy protocol directly. The attested proxy service is Cottage code, not upstream.
- Removed the updater and remote feature flags; behavior is local and build-time.
- Removed upstream trust roots; no runtime trust anchors. Nitro verification remains; unverifiable trust fails closed.
- Replaced or properly licensed assets, updated mobile identifiers, removed monorepo path dependencies, and enforced client/server boundaries with `scripts/check-boundaries.sh`.

## Updating

Diff the new tag against `v3.4.10`, re-apply these changes, preserve license files, update this file and `THIRD_PARTY_NOTICES.md`, then run boundary checks, typecheck, tests, and build.
