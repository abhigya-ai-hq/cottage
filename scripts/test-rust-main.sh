#!/usr/bin/env bash
#
# Runs the main `src-tauri` crate's library tests with the ignored resources
# that its Tauri build expects.
#
# Usage:
#   scripts/test-rust-main.sh [cargo test args...]
#   COTTAGE_RUST_RESOURCES_DIR=/path/to/prepared scripts/test-rust-main.sh agent::
#
# With no arguments (the CI path), the main library tests run with
# host_ssh::tests_ssh skipped, then host_ssh::tests_ssh runs in its own serial
# pass (`--test-threads=1`) so its multi-peer control fixtures are not starved
# by the rest of the suite. With arguments, a single targeted cargo test
# invocation is run with those arguments, unchanged.
#
# Resource staging:
#   - `src-tauri/models`, `src-tauri/resources/agent`, and the desktop ONNX
#     Runtime directory (`src-tauri/onnxruntime-macos` or `-linux`) are
#     gitignored. When a directory is already prepared in this checkout, it is
#     used as-is.
#   - COTTAGE_RUST_MODELS_DIR / COTTAGE_RUST_AGENT_DIR /
#     COTTAGE_RUST_ONNXRUNTIME_DIR, or the single COTTAGE_RUST_RESOURCES_DIR
#     containing those directories, may point at a prepared local cache.
#     Missing targets are linked to that cache for the run and the symlinks
#     are removed on exit; the cache is never modified.
#   - Otherwise the repository providers fetch or build them:
#     `bun run model:provide`, `scripts/provide-agent-helper.sh bundle`, and
#     `src-tauri/scripts/provide-{macos,linux}-onnxruntime.sh`. Those leave the
#     ignored directories in place for the next run.
#   - `COTTAGE_RUST_TEST_STUB_AGENTS=1` stages temporary executable stubs when
#     `src-tauri/resources/agent` is missing. Library tests only need the Tauri
#     resource paths to exist; they never execute a bundled helper. This avoids
#     cross-architecture Docker builds on hosted CI runners.
#
# The script works from a linked worktree and never writes to another checkout.
# Bash 3.2 compatible (macOS default).

set -euo pipefail

ROOT=$(git rev-parse --show-toplevel 2>/dev/null || true)
if [ -z "${ROOT:-}" ]; then
    printf 'error: not inside a Git repository\n' >&2
    exit 1
fi
cd "$ROOT" || exit 1

TAURI_DIR="$ROOT/src-tauri"
MODELS_DIR="$TAURI_DIR/models"
AGENT_DIR="$TAURI_DIR/resources/agent"
case "$(uname -s)" in
    Darwin)
        ONNX_NAME="onnxruntime-macos"
        ONNX_PROVIDER="$TAURI_DIR/scripts/provide-macos-onnxruntime.sh"
        ;;
    Linux)
        ONNX_NAME="onnxruntime-linux"
        ONNX_PROVIDER="$TAURI_DIR/scripts/provide-linux-onnxruntime.sh"
        ;;
    *)
        printf 'error: unsupported host OS %s\n' "$(uname -s)" >&2
        exit 1
        ;;
esac
ONNX_DIR="$TAURI_DIR/$ONNX_NAME"
PREPARED_ROOT="${COTTAGE_RUST_RESOURCES_DIR:-}"
PREPARED_MODELS="${COTTAGE_RUST_MODELS_DIR:-${PREPARED_ROOT:+${PREPARED_ROOT}/models}}"
PREPARED_AGENT="${COTTAGE_RUST_AGENT_DIR:-${PREPARED_ROOT:+${PREPARED_ROOT}/agent}}"
PREPARED_ONNX="${COTTAGE_RUST_ONNXRUNTIME_DIR:-${PREPARED_ROOT:+${PREPARED_ROOT}/${ONNX_NAME}}}"

MODELS_LINKED=0
AGENT_LINKED=0
AGENT_STUBBED=0
ONNX_LINKED=0

cleanup() {
    if [ "$MODELS_LINKED" = 1 ] && [ -L "$MODELS_DIR" ]; then
        rm -f "$MODELS_DIR"
    fi
    if [ "$AGENT_LINKED" = 1 ] && [ -L "$AGENT_DIR" ]; then
        rm -f "$AGENT_DIR"
    fi
    if [ "$AGENT_STUBBED" = 1 ] && [ -d "$AGENT_DIR" ]; then
        rm -rf "$AGENT_DIR"
    fi
    if [ "$ONNX_LINKED" = 1 ] && [ -L "$ONNX_DIR" ]; then
        rm -f "$ONNX_DIR"
    fi
}
trap cleanup EXIT INT TERM

models_ready() {
    [ -d "$MODELS_DIR" ] || return 1
    for file in \
        ggml-base-q5_1.bin \
        LICENSE.whisper.cpp \
        LICENSE.openai-whisper \
        ggml-silero-v5.1.2.bin \
        LICENSE.silero-vad \
        kokoro/model.onnx \
        kokoro/voices.bin \
        kokoro/tokens.txt \
        kokoro/lexicon-us-en.txt \
        kokoro/LICENSE.sherpa-onnx-model \
        kokoro/LICENSE.kokoro \
        ocr/det.onnx \
        ocr/rec.onnx \
        ocr/en_dict.txt \
        ocr/LICENSE.rapidocr \
        ocr/LICENSE.paddleocr
    do
        [ -f "$MODELS_DIR/$file" ] || return 1
    done
}

agent_targets() {
    case "$(uname -s)" in
        Darwin)
            printf '%s\n' \
                aarch64-apple-darwin \
                x86_64-apple-darwin \
                x86_64-unknown-linux-gnu \
                aarch64-unknown-linux-gnu
            ;;
        Linux)
            printf '%s\n' x86_64-unknown-linux-gnu aarch64-unknown-linux-gnu
            ;;
        *)
            printf 'error: unsupported host OS %s\n' "$(uname -s)" >&2
            return 1
            ;;
    esac
}

agent_ready() {
    [ -d "$AGENT_DIR" ] || return 1
    for target in $(agent_targets); do
        [ -x "$AGENT_DIR/$target/cottage-agent" ] || return 1
    done
}

onnx_ready() {
    [ -d "$ONNX_DIR" ] || return 1
    if [ "$(uname -s)" = "Darwin" ]; then
        compgen -G "$ONNX_DIR/onnxruntime-osx-*/lib/libonnxruntime.*.dylib" >/dev/null
    else
        compgen -G "$ONNX_DIR/onnxruntime-linux-*/lib/libonnxruntime.so*" >/dev/null
    fi
}

link_prepared() {
    target=$1
    source=$2
    label=$3
    if [ -z "$source" ] || [ ! -d "$source" ]; then
        return 1
    fi
    if [ -e "$target" ] || [ -L "$target" ]; then
        printf 'error: %s exists but is incomplete; move it aside or use a prepared cache\n' \
            "$label" >&2
        exit 1
    fi
    mkdir -p "$(dirname "$target")"
    ln -s "$source" "$target"
    printf 'staged %s from %s\n' "$label" "$source"
    return 0
}

if ! models_ready; then
    if [ ! -e "$MODELS_DIR" ] || [ -L "$MODELS_DIR" ]; then
        if link_prepared "$MODELS_DIR" "$PREPARED_MODELS" "src-tauri/models"; then
            MODELS_LINKED=1
        fi
    fi
    if [ "$MODELS_LINKED" != 1 ] && ! models_ready; then
        if [ -e "$MODELS_DIR" ] || [ -L "$MODELS_DIR" ]; then
            printf 'error: %s exists but is incomplete; run bun run model:provide\n' \
                "$MODELS_DIR" >&2
            exit 1
        fi
        printf 'provisioning src-tauri/models...\n'
        bun run model:provide
    fi
fi
models_ready || {
    printf 'error: src-tauri/models is still incomplete after staging\n' >&2
    exit 1
}

if ! agent_ready; then
    if [ ! -e "$AGENT_DIR" ] || [ -L "$AGENT_DIR" ]; then
        if link_prepared "$AGENT_DIR" "$PREPARED_AGENT" "src-tauri/resources/agent"; then
            AGENT_LINKED=1
        fi
    fi
    if [ "$AGENT_LINKED" != 1 ] && ! agent_ready; then
        if [ -e "$AGENT_DIR" ] || [ -L "$AGENT_DIR" ]; then
            printf 'error: %s exists but is incomplete; run scripts/provide-agent-helper.sh bundle\n' \
                "$AGENT_DIR" >&2
            exit 1
        fi
        if [ "${COTTAGE_RUST_TEST_STUB_AGENTS:-0}" = 1 ]; then
            printf 'staging test-only helper placeholders in src-tauri/resources/agent...\n'
            for target in $(agent_targets); do
                mkdir -p "$AGENT_DIR/$target"
                printf '#!/bin/sh\nexit 1\n' > "$AGENT_DIR/$target/cottage-agent"
                chmod 755 "$AGENT_DIR/$target/cottage-agent"
            done
            AGENT_STUBBED=1
        else
            printf 'provisioning src-tauri/resources/agent...\n'
            bash scripts/provide-agent-helper.sh bundle
        fi
    fi
fi
agent_ready || {
    printf 'error: src-tauri/resources/agent is still incomplete after staging\n' >&2
    exit 1
}

if ! onnx_ready; then
    if [ ! -e "$ONNX_DIR" ] || [ -L "$ONNX_DIR" ]; then
        if link_prepared "$ONNX_DIR" "$PREPARED_ONNX" "src-tauri/$ONNX_NAME"; then
            ONNX_LINKED=1
        fi
    fi
    if [ "$ONNX_LINKED" != 1 ] && ! onnx_ready; then
        if [ -e "$ONNX_DIR" ] || [ -L "$ONNX_DIR" ]; then
            printf 'error: %s exists but is incomplete; run %s\n' \
                "$ONNX_DIR" "$ONNX_PROVIDER" >&2
            exit 1
        fi
        printf 'provisioning src-tauri/%s...\n' "$ONNX_NAME"
        bash "$ONNX_PROVIDER"
    fi
fi
onnx_ready || {
    printf 'error: src-tauri/%s is still incomplete after staging\n' "$ONNX_NAME" >&2
    exit 1
}

if [ "${COTTAGE_RUST_CHECK_ONLY:-0}" = 1 ]; then
    cargo check --manifest-path src-tauri/Cargo.toml --lib --locked
    exit
fi
if [ "$#" -gt 0 ]; then
    cargo test --manifest-path src-tauri/Cargo.toml --lib --locked "$@"
else
    cargo test --manifest-path src-tauri/Cargo.toml --lib --locked -- --skip host_ssh::tests_ssh
    cargo test --manifest-path src-tauri/Cargo.toml --lib --locked host_ssh::tests_ssh -- --test-threads=1
fi
