# Pi port

Cottage's agent mode runs Pi's agent loop in the Tauri Rust core. The loop comes
from Maple Work's Rust port of Pi, vendored under `src-tauri/vendor/pi/`.

This file records what was imported, what changed on import, and how the tree is
updated.

## Provenance

| Item           | Value                                                                            |
| -------------- | -------------------------------------------------------------------------------- |
| Repository     | https://github.com/MaplePrivacyLabs/Maple                                          |
| Pinned commit  | `d7b6bf25cf4f7d2c94e0e0de21e1bcf164fcda3f`                                         |
| Source paths   | `apps/maple-agent/crates/{pi-ai,pi-agent-core,pi-coding-agent}`                    |
| Pi version     | `v1.4.0` (`4a080252f06caf63a525d7873c5d94d3c23887e0`, 2026-10-22)                 |
| Maple license  | MIT, copyright (c) 2025 Cottage                                                    |
| Pi license     | MIT, copyright (c) 2025 Mario Zechner and contributors                             |

The Maple port is a Rust rewrite of Pi's TypeScript packages. The three vendored
crates carry no Maple product code: Maple's runtime crate, billing, storage, ACP
server, UI, and provider code are not copied.

## Imported crates

| Crate             | Location                                 | Role                                                                    |
| ----------------- | ---------------------------------------- | ----------------------------------------------------------------------- |
| `pi-ai`           | `src-tauri/vendor/pi/pi-ai`              | Model messages, streaming events, OpenAI-compatible provider.           |
| `pi-agent-core`   | `src-tauri/vendor/pi/pi-agent-core`      | Agent loop, tools, hooks, message queues.                               |
| `pi-coding-agent` | `src-tauri/vendor/pi/pi-coding-agent`    | Sessions, compaction, resources, extensions, built-in tools.            |

Tests and fixtures are copied with the crates.

The app depends on all three by path from the shared dependency table in
`src-tauri/Cargo.toml`, so macOS, Windows, Linux, iOS and Android all build the
agent. The phone shells register the same eight agent commands and manage the
same `AgentState`. Teardown is the run-event callback: Android destroys the
activity, reports `Exit`, and cleanup runs. iOS terminates the process without
returning to the event loop, so that callback is effectively unreachable there.
A force quit or a system kill runs no cleanup on either platform, which is why
a session is also bounded by the idle sweeper.

## Local manifest changes

No source file was edited on import. The manifests needed three changes because
Maple's workspace supplied values that are not present here:

1. Package fields inherited from Maple's `[workspace.package]` are written out
   explicitly: `edition = "2024"`, `version = "0.0.27"`, `license = "MIT"`.
2. Dependencies declared as `workspace = true` are written out explicitly with
   the versions and features Maple's `[workspace.dependencies]` declared. The
   feature unions are unchanged, so the compiled feature set matches Maple's.
3. `src-tauri/vendor/pi/Cargo.toml` declares a `[workspace]` with the three
   members and `resolver = "3"`. Internal dependencies remain relative path
   dependencies inside this workspace.

The `pi-ai` crate keeps its optional `reqwest` feature. Cottage depends on it
with `default-features = false`, because the host supplies the HTTP transport;
`pi-agent-core` and `pi-coding-agent` already disable it for the same reason.

Adopted source patches: four, listed below, each with the test that covers it.

### Local source patches

The built-in file tools open, probe and list through their `*Operations`
traits, so a workspace handle can replace the host later. Four patches, all in
`pi-coding-agent/src/tools/`. Three leave files on this machine unchanged; the
`grep` read cost changed, as noted in patch 3.

1. `ReadOperations::resolve_read_path` resolves the path the tool opens. Its
   default is the previous free function, including the host existence probes
   and the screenshot name variants; the tool no longer calls it directly, and
   the free function is no longer exported.
2. `LsOperations::read_dir` returns `LsEntry` (name, folder, symlink) from one
   listing. `ls` takes each entry's kind from that listing instead of a
   metadata call per entry. A link's target is still asked for once per link at
   listing time, so a link to a folder keeps the `/` suffix and a broken link is
   still left out; that one probe follows the link, is where the brief's "do not
   follow links" is deliberately not met, and reads no contents. An entry that
   cannot be typed is left out and the rest of the folder is still listed; a
   plain entry is no longer probed at all, so one whose metadata read would have
   failed is now listed.
3. `GrepOperations` adds `read_file_sync`, `is_file_sync` and `contains`, and
   `Search` holds the operations: the walk's files are read through
   `read_file_sync` only after `contains`, and the walker does not follow links.
   `contains` must resolve a path physically, not by prefix: every read is
   filtered by it, and that is what stops a folder swapped for a link after the
   walk. `read_file` stays for context lines. Local behaviour change: the loop
   used to read 64 KiB at a time and stop early; `read_file_sync` hands back the
   whole file, so every searched file on this machine is now allocated whole
   before its first line is examined. `limit` and the NUL byte still end the
   scan, not the read. A streaming seam would restore the old cost.
4. `mutation_queue` keys a file by its lexically folded path instead of
   `std::fs::canonicalize`, so serialization touches no disk. Two spellings
   share one queue; a link alias does not, which the workspace gate refuses.

Tests: `tools::tests` fakes each trait and asserts every path went through it;
`mutation_queue` tests the alias key. The `grep` fake resolves `contains`
physically, as an adapter must.

## Licensing

- Maple `pi-*` crates: MIT, copyright (c) 2025 Cottage.
- Upstream Pi: MIT, copyright (c) 2025 Mario Zechner and contributors.

`LICENSE` in each directory is Maple's MIT license text with the copyright
holder updated to Cottage. Each directory also carries a `NOTICE` with the
provenance. `THIRD_PARTY_NOTICES.md` lists the three crates under vendored Rust
components.

## Update policy

The port is pinned. It is not merged continuously and it never updates itself.

- Review Maple's `apps/maple-agent/crates/UPSTREAM.md` and the Pi changelog
  about once a month.
- Diff the three crates against the pinned commit.
- Adopt fixes that affect Cottage. Skip UI, provider, terminal, and
  Maple-specific changes.
- Record each adopted change, and every local source patch, in this file.
- Update the pin in this file, `src-tauri/vendor/pi/README.md`, and
  `THIRD_PARTY_NOTICES.md` in the same commit as the re-import.
- Never auto-update the vendored tree, and never fetch Maple during a build.
  The repository must build from a clone with no extra network access.

## Build and test

```bash
cargo check --manifest-path src-tauri/Cargo.toml
cargo test --manifest-path src-tauri/vendor/pi/Cargo.toml
```

The vendored workspace keeps no lockfile of its own; the app's
`src-tauri/Cargo.lock` pins the versions that ship.
