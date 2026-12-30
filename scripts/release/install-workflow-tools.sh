#!/usr/bin/env bash
#
# Install pinned workflow lint tools with checksum verification. Used by CI
# workflow-hygiene so actionlint and shellcheck never come from mutable runner
# preinstalls or an unverified download.
#
# Usage:
#   scripts/release/install-workflow-tools.sh <destination-dir>
#
# Supports Linux x86_64, the GitHub-hosted ubuntu-24.04 runner. Other hosts
# should use their local package manager; check-workflows.sh fails closed if
# the tools are missing.

set -euo pipefail

ACTIONLINT_VERSION="1.7.12"
ACTIONLINT_SHA256="8aca8db96f1b94770f1b0d72b6dddcb1ebb8123cb3712530b08cc387b349a3d8"
SHELLCHECK_VERSION="0.12.0"
SHELLCHECK_SHA256="28827970d4166f58329182a0593f506ea54b40e34f18414ff43392baff9dc754"

dest=${1:-}
if [ -z "$dest" ]; then
    printf 'usage: %s <destination-dir>\n' "$0" >&2
    exit 2
fi

case "$(uname -s)" in
    Linux) ;;
    *)
        printf 'install-workflow-tools FAILED: unsupported OS %s (Linux x86_64 only)\n' "$(uname -s)" >&2
        exit 2
        ;;
esac
case "$(uname -m)" in
    x86_64 | amd64) ;;
    *)
        printf 'install-workflow-tools FAILED: unsupported architecture %s (x86_64 only)\n' "$(uname -m)" >&2
        exit 2
        ;;
esac

for tool in curl tar sha256sum; do
    if ! command -v "$tool" >/dev/null 2>&1; then
        printf 'install-workflow-tools FAILED: required tool %s is missing\n' "$tool" >&2
        exit 2
    fi
done

bin_dir="$dest/bin"
work=$(mktemp -d "${TMPDIR:-/tmp}/cottage-workflow-tools.XXXXXX")
trap 'rm -rf "$work"' EXIT
mkdir -p "$bin_dir"

actionlint_archive="$work/actionlint.tar.gz"
curl --fail --silent --show-error --location \
    "https://github.com/rhysd/actionlint/releases/download/v${ACTIONLINT_VERSION}/actionlint_${ACTIONLINT_VERSION}_linux_amd64.tar.gz" \
    --output "$actionlint_archive"
actual=$(sha256sum "$actionlint_archive" | awk '{print $1}')
if [ "$actual" != "$ACTIONLINT_SHA256" ]; then
    printf 'install-workflow-tools FAILED: actionlint checksum mismatch (expected %s, got %s)\n' \
        "$ACTIONLINT_SHA256" "$actual" >&2
    exit 1
fi
tar -xzf "$actionlint_archive" -C "$work" actionlint
install -m 0755 "$work/actionlint" "$bin_dir/actionlint"

shellcheck_archive="$work/shellcheck.tar.xz"
curl --fail --silent --show-error --location \
    "https://github.com/koalaman/shellcheck/releases/download/v${SHELLCHECK_VERSION}/shellcheck-v${SHELLCHECK_VERSION}.linux.x86_64.tar.xz" \
    --output "$shellcheck_archive"
actual=$(sha256sum "$shellcheck_archive" | awk '{print $1}')
if [ "$actual" != "$SHELLCHECK_SHA256" ]; then
    printf 'install-workflow-tools FAILED: shellcheck checksum mismatch (expected %s, got %s)\n' \
        "$SHELLCHECK_SHA256" "$actual" >&2
    exit 1
fi
tar -xJf "$shellcheck_archive" -C "$work" "shellcheck-v${SHELLCHECK_VERSION}/shellcheck"
install -m 0755 "$work/shellcheck-v${SHELLCHECK_VERSION}/shellcheck" "$bin_dir/shellcheck"

"$bin_dir/actionlint" -version >/dev/null
"$bin_dir/shellcheck" --version >/dev/null
printf 'ok: installed actionlint %s and shellcheck %s into %s\n' \
    "$ACTIONLINT_VERSION" "$SHELLCHECK_VERSION" "$bin_dir"
