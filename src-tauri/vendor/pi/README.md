# Vendored Pi crates

This directory holds the three Rust crates from Maple Work's port of Pi that
Cottage runs its agent loop on. The crates build as a small Cargo workspace so
they can be checked and tested on their own.

## Provenance

| Item          | Value                                                                            |
| ------------- | -------------------------------------------------------------------------------- |
| Repository    | https://github.com/MaplePrivacyLabs/Maple                                          |
| Pin           | `d7b6bf25cf4f7d2c94e0e0de21e1bcf164fcda3f`                                         |
| Source paths  | `apps/maple-agent/crates/{pi-ai,pi-agent-core,pi-coding-agent}`                    |
| Pi version    | `v1.4.0` (`4a080252f06caf63a525d7873c5d94d3c23887e0`, 2026-10-22)                 |
| Maple license | MIT, copyright (c) 2025 Cottage                                                     |
| Pi license    | MIT, copyright (c) 2025 Mario Zechner and contributors                             |

## What is vendored

- `pi-ai` — model messages, streaming events, and an OpenAI-compatible provider.
- `pi-agent-core` — the agent loop, tools, hooks, and message queues.
- `pi-coding-agent` — sessions, compaction, resources, extensions, and the built-in
  tools.

Only these three crates are copied. Maple's runtime crate, billing, storage, ACP
server, UI, and provider code are not part of this tree.

## Local changes

No source file differs from the pinned commit. Two kinds of manifest-only change
were needed:

1. Package fields Maple's workspace supplied (`edition = "2024"`,
   `version = "0.0.27"`, `license = "MIT"`) are written out explicitly.
2. Dependency entries that used `workspace = true` are written out explicitly
   with the same versions and features Maple's workspace declared, and the
   workspace root here lists the three members.

`docs/pi-port.md` records the import, the manifest changes, and the update
policy.

## Build and test

```bash
cargo check --manifest-path src-tauri/vendor/pi/Cargo.toml
cargo test --manifest-path src-tauri/vendor/pi/Cargo.toml
```

The desktop app depends on these crates by path. Mobile targets do not.

## License

MIT. `LICENSE` in this directory is Maple's MIT license text with the copyright
holder updated to Cottage, and each crate carries the same text plus a `NOTICE`
recording the provenance.
