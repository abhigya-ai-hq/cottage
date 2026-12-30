<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/cottage-logo-dark.svg">
    <img src="docs/assets/cottage-logo-light.svg" width="320" alt="Cottage logo">
  </picture>
</p>

<p align="center"><strong>Cottage client for web, desktop, and mobile, with its open-source attested proxy.</strong></p>

<p align="center">
  <a href="LICENSE"><img alt="MIT license" src="https://img.shields.io/badge/license-MIT-141618"></a>
  <img alt="Tauri 2" src="https://img.shields.io/badge/Tauri-2-141618">
  <img alt="Bun 1.3.5" src="https://img.shields.io/badge/Bun-1.3.5-141618">
</p>

## Start

Requires Bun 1.3.5 and Rust 1.94.1.

```bash
bun install --frozen-lockfile
bun run dev          # web
bun run desktop:dev  # desktop
```

## Run checks

```bash
bun run typecheck
bun run test
bun run build
```

## Repository

- `src/` — React and Vite client
- `src-tauri/` — Tauri 2 desktop and mobile shell
- `services/core-proxy/` — attested proxy

## Documentation

- [`docs/`](docs/) — architecture and product docs
- [`CONTRIBUTING.md`](CONTRIBUTING.md) — contribution guide
- [`SECURITY.md`](SECURITY.md) — vulnerability reporting
- [`RELEASING.md`](RELEASING.md) — release workflow
- [`LICENSE`](LICENSE) and [`NOTICE`](NOTICE) — license and attribution

> [!NOTE]
> Development build. No hosted backend is included. The transitional transport is fail-closed and no active trust verification is deployed. Do not use it for sensitive, regulated, or production data.
