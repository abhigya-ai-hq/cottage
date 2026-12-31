#!/usr/bin/env bash
#
# Builds the per-platform `cottage-agent` helpers that the desktop bundle ships
# as resources.
#
# The helpers are platform binaries and are never committed; the desktop build
# runs `bundle` first so a missing helper fails the build instead of silently
# shipping a client that cannot reach a remote host.
#
# Usage:
#   scripts/provide-agent-helper.sh [bundle]   build every helper this OS bundles
#   scripts/provide-agent-helper.sh check      verify config and bundled helpers
#   scripts/provide-agent-helper.sh hashes     print the SHA-256 of each helper
#   scripts/provide-agent-helper.sh build <t>  build one target
#
# macOS bundles four helpers: the two Darwin builds (`aarch64-apple-darwin` and
# `x86_64-apple-darwin`) plus the two Linux builds a remote host may need.
# Linux bundles the two Linux builds.
# Linux targets are built in Docker so the host toolchain is never modified:
# no `sudo`, no host install, no `PATH` edit.
#
# Reproducibility:
#   RUST_TOOLCHAIN is 1.94.1, the workspace `rust-version`. The Docker image is
#   pinned to `rust:1.94-bookworm@sha256:6ae102bd...`, which contains rustc
#   1.94.1. The macOS builds run `cargo +1.94.1`, so they use the same compiler
#   release as the containers and CI; install that toolchain once with
#   `rustup toolchain install 1.94.1` if it is missing. The same target built
#   twice with this script is byte-identical. The CI job builds natively on
#   ubuntu-latest with the same rustc, but the runner's glibc and linker differ
#   from bookworm, so its bytes are not comparable to the container build: the
#   job records the hash of the artifact it produced (`sha256sum` next to the
#   binary, uploaded with it) instead of comparing against a stale value.
#
# Bash 3.2 compatible (macOS default).

set -euo pipefail

ROOT=$(git rev-parse --show-toplevel 2>/dev/null || true)
if [ -z "${ROOT:-}" ]; then
    printf 'error: not inside a Git repository\n' >&2
    exit 1
fi
cd "$ROOT" || exit 1

AGENT_DIR="$ROOT/src-tauri/resources/agent"
CARGO_MANIFEST_DIR="$ROOT/src-tauri"
CHECKER="$ROOT/scripts/agent-resources.mjs"

# The workspace `rust-version`; the macOS build selects it explicitly.
RUST_TOOLCHAIN="1.94.1"

# Pinned digest for rust:1.94-bookworm (rustc 1.94.1). The digest is the
# multi-arch index, so `--platform` still selects amd64 or arm64.
DOCKER_IMAGE="rust:1.94-bookworm@sha256:6ae102bdbf528294bc79ad6e1fae682f6f7c2a6e6621506ba959f9685b308a55"

MACOS_TARGETS="aarch64-apple-darwin x86_64-apple-darwin x86_64-unknown-linux-gnu aarch64-unknown-linux-gnu"
LINUX_TARGETS="x86_64-unknown-linux-gnu aarch64-unknown-linux-gnu"
ALL_TARGETS="aarch64-apple-darwin x86_64-apple-darwin x86_64-unknown-linux-gnu aarch64-unknown-linux-gnu"

info() {
    printf '%s\n' "$1"
}

fail() {
    printf 'error: %s\n' "$1" >&2
    exit 1
}

# Prints the failure for one target, naming the exact command that failed.
fail_target() {
    target=$1
    command=$2
    printf 'error: helper build failed for target %s\n' "$target" >&2
    printf 'error:   command: %s\n' "$command" >&2
    printf 'error:   workdir: %s\n' "$CARGO_MANIFEST_DIR" >&2
    exit 1
}

host_os() {
    case "$(uname -s)" in
        Darwin)
            printf 'macos\n'
            ;;
        Linux)
            printf 'linux\n'
            ;;
        *)
            fail "unsupported host OS '$(uname -s)'; this script builds macOS and Linux bundles only"
            ;;
    esac
}

targets_for() {
    case "$1" in
        macos)
            for target in $MACOS_TARGETS; do
                printf '%s\n' "$target"
            done
            ;;
        linux)
            for target in $LINUX_TARGETS; do
                printf '%s\n' "$target"
            done
            ;;
        *)
            fail "unknown OS '$1'"
            ;;
    esac
}

is_linux_target() {
    case "$1" in
        x86_64-unknown-linux-gnu | aarch64-unknown-linux-gnu)
            return 0
            ;;
    esac
    return 1
}

sha256_of() {
    if command -v sha256sum >/dev/null 2>&1; then
        sha256sum "$1" | cut -d' ' -f1
    else
        shasum -a 256 "$1" | cut -d' ' -f1
    fi
}

# Prints a file's permission bits in octal, without the ACL marker macOS appends
# to `ls -l`.
mode_of() {
    if stat -f '%Lp' "$1" >/dev/null 2>&1; then
        stat -f '%Lp' "$1"
    else
        stat -c '%a' "$1"
    fi
}

require_docker() {
    if ! command -v docker >/dev/null 2>&1; then
        return 1
    fi
    if ! docker info >/dev/null 2>&1; then
        return 1
    fi
    return 0
}

# Resolves the pinned multi-arch index digest to the manifest digest for one
# platform. The legacy Docker graph driver cannot pull the same index digest
# twice for different platforms ("cannot overwrite digest"), so each helper
# build uses its platform-specific digest from the same pinned index.
platform_image_for() {
    platform=$1
    case "$platform" in
        linux/amd64)
            arch="amd64"
            ;;
        linux/arm64)
            arch="arm64"
            ;;
        *)
            fail "unknown platform '$platform'"
            ;;
    esac
    if ! resolved=$(docker buildx imagetools inspect "$DOCKER_IMAGE" --format \
        "{{range .Manifest.Manifests}}{{if and (eq .Platform.OS \"linux\") (eq .Platform.Architecture \"$arch\")}}{{.Digest}}{{end}}{{end}}" 2>/dev/null); then
        resolved=""
    fi
    case "$resolved" in
        sha256:*) ;;
        *)
            fail "could not resolve the $platform manifest digest from $DOCKER_IMAGE (docker buildx is required)"
            ;;
    esac
    repository=${DOCKER_IMAGE%%:*}
    printf '%s@%s\n' "$repository" "$resolved"
}

require_toolchain() {
    if ! cargo "+$RUST_TOOLCHAIN" --version >/dev/null 2>&1; then
        printf 'error: the macOS helper needs Rust %s, matching the Linux containers and CI\n' \
            "$RUST_TOOLCHAIN" >&2
        printf 'error:   install it once with: rustup toolchain install %s\n' "$RUST_TOOLCHAIN" >&2
        exit 1
    fi
}

# Lists one target per line when its helper is not built yet.
missing_helpers_for() {
    for target in $(targets_for "$1"); do
        if [ ! -f "$AGENT_DIR/$target/cottage-agent" ]; then
            printf '%s\n' "$target"
        fi
    done
}

missing_linux_helpers() {
    for target in $LINUX_TARGETS; do
        if [ ! -f "$AGENT_DIR/$target/cottage-agent" ]; then
            printf '%s\n' "$target"
        fi
    done
}

build_macos_target() {
    target=$1
    require_toolchain
    command="cargo +$RUST_TOOLCHAIN build --release -p cottage-agent --target $target"
    info "building $target: $command"
    if ! (cd "$CARGO_MANIFEST_DIR" && cargo "+$RUST_TOOLCHAIN" build --release -p cottage-agent --target "$target"); then
        fail_target "$target" "$command"
    fi
    install_helper "$target" "$CARGO_MANIFEST_DIR/target/$target/release/cottage-agent"
}

build_linux_target() {
    target=$1
    case "$target" in
        x86_64-unknown-linux-gnu)
            platform="linux/amd64"
            ;;
        aarch64-unknown-linux-gnu)
            platform="linux/arm64"
            ;;
        *)
            fail "unknown Linux target '$target'; expected one of: $LINUX_TARGETS"
            ;;
    esac

    if ! require_docker; then
        printf 'error: Docker is required to build %s\n' "$target" >&2
        printf 'error:   start Docker Desktop or install the Docker CLI, then re-run\n' >&2
        printf 'error:   command: docker run --platform %s %s cargo build --release -p cottage-agent --target %s\n' \
            "$platform" "$DOCKER_IMAGE" "$target" >&2
        exit 1
    fi

    image=$(platform_image_for "$platform")

    # The target directory and the cargo cache live inside the repository so
    # the container writes where the host can copy from, and so a Linux host
    # does not end up with root-owned output: the container runs as the caller.
    helper_root="/repo/src-tauri/target/agent-helper"
    cargo_target_dir="$helper_root/$target"
    mkdir -p "$CARGO_MANIFEST_DIR/target/agent-helper/$target" \
        "$CARGO_MANIFEST_DIR/target/agent-helper/cargo-home" \
        "$CARGO_MANIFEST_DIR/target/agent-helper/home"

    command="docker run --rm --platform $platform --user $(id -u):$(id -g) -v $ROOT:/repo -w /repo/src-tauri -e CARGO_TARGET_DIR=$cargo_target_dir -e CARGO_HOME=$helper_root/cargo-home -e HOME=$helper_root/home $image cargo build --release -p cottage-agent --target $target"
    info "building $target: docker run --platform $platform -e CARGO_TARGET_DIR=$cargo_target_dir $image cargo build --release -p cottage-agent --target $target"
    if ! docker run --rm \
        --platform "$platform" \
        --user "$(id -u):$(id -g)" \
        -v "$ROOT:/repo" \
        -w /repo/src-tauri \
        -e CARGO_TARGET_DIR="$cargo_target_dir" \
        -e CARGO_HOME="$helper_root/cargo-home" \
        -e HOME="$helper_root/home" \
        -e CARGO_TERM_COLOR=never \
        "$image" \
        cargo build --release -p cottage-agent --target "$target"; then
        fail_target "$target" "$command"
    fi
    install_helper "$target" "$CARGO_MANIFEST_DIR/target/agent-helper/$target/$target/release/cottage-agent"
}

# Copies one built helper into place. Only this target's directory is
# recreated; the other helpers are left untouched.
install_helper() {
    target=$1
    artifact=$2
    destination_dir="$AGENT_DIR/$target"

    case "$destination_dir" in
        "$AGENT_DIR"/*) ;;
        *)
            fail "refusing to install outside $AGENT_DIR: $destination_dir"
            ;;
    esac

    if [ ! -f "$artifact" ]; then
        fail_target "$target" "expected artifact $artifact after the build"
    fi

    rm -rf "$destination_dir"
    mkdir -p "$destination_dir"
    cp "$artifact" "$destination_dir/cottage-agent"
    chmod 700 "$destination_dir/cottage-agent"
    info "installed $destination_dir/cottage-agent (mode 700)"
}

build_target() {
    target=$1
    case "$target" in
        aarch64-apple-darwin | x86_64-apple-darwin)
            build_macos_target "$target"
            ;;
        x86_64-unknown-linux-gnu | aarch64-unknown-linux-gnu)
            build_linux_target "$target"
            ;;
        *)
            fail "unknown target '$target'; expected one of: $ALL_TARGETS"
            ;;
    esac
}

command_bundle() {
    os=$(host_os)
    targets=$(targets_for "$os")

    if ! require_docker; then
        missing_linux=$(missing_linux_helpers)
        if [ -n "$missing_linux" ]; then
            printf 'error: Docker is required to build the Linux helpers for this bundle\n' >&2
            printf 'error:   start Docker Desktop or install the Docker CLI, then re-run\n' >&2
            printf 'error:   missing helpers:\n' >&2
            for target in $missing_linux; do
                printf 'error:     %s\n' "$target" >&2
            done
            printf 'error:   a bundle without them cannot reach a remote host\n' >&2
            exit 1
        fi
        printf 'warning: Docker is not available; rebuilding the Linux helpers requires it\n' >&2
        printf 'warning:   using the Linux helpers already in %s\n' "$AGENT_DIR" >&2
    fi

    for target in $targets; do
        if is_linux_target "$target" && ! require_docker; then
            info "skipping $target: Docker is not available and the existing helper is kept"
            continue
        fi
        build_target "$target"
    done
}

command_check() {
    os=$(host_os)

    if [ ! -f "$CHECKER" ]; then
        fail "missing $CHECKER"
    fi
    node "$CHECKER" --check || fail "resource config check failed; run: node scripts/agent-resources.mjs --check"

    status=0
    for target in $(targets_for "$os"); do
        file="$AGENT_DIR/$target/cottage-agent"
        if [ ! -f "$file" ]; then
            printf 'error: missing helper for %s: %s\n' "$target" "$file" >&2
            printf 'error:   build it with: bash scripts/provide-agent-helper.sh build %s\n' "$target" >&2
            status=1
            continue
        fi
        if [ ! -x "$file" ]; then
            printf 'error: helper for %s is not executable: %s\n' "$target" "$file" >&2
            status=1
        fi
        mode=$(mode_of "$file")
        if [ "$mode" != "700" ]; then
            printf 'error: helper for %s has mode %s, expected 700: %s\n' \
                "$target" "$mode" "$file" >&2
            status=1
        fi
    done

    if [ "$status" -ne 0 ]; then
        exit 1
    fi
    info "agent resources OK for $os"
}

command_hashes() {
    os=$(host_os)
    found=0
    for target in $(targets_for "$os"); do
        file="$AGENT_DIR/$target/cottage-agent"
        if [ ! -f "$file" ]; then
            printf 'warning: no helper for %s (not built)\n' "$target" >&2
            continue
        fi
        printf '%s %s\n' "$(sha256_of "$file")" "$target"
        found=1
    done
    if [ "$found" -eq 0 ]; then
        fail "no helpers built for $os; run: bash scripts/provide-agent-helper.sh bundle"
    fi
}

main() {
    command=${1:-bundle}
    # Accept `--check` as an alias for `check`.
    command=${command#--}
    case "$command" in
        bundle)
            command_bundle
            ;;
        check)
            command_check
            ;;
        hashes)
            command_hashes
            ;;
        build)
            if [ $# -lt 2 ]; then
                fail "usage: bash scripts/provide-agent-helper.sh build <target>"
            fi
            build_target "$2"
            ;;
        *)
            fail "unknown command '$command'; expected bundle, check, hashes, or build <target>"
            ;;
    esac
}

main "$@"
