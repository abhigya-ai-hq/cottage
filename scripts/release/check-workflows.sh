#!/usr/bin/env bash
#
# Workflow and shell lint gate. Fails closed when actionlint or shellcheck is
# missing: a runner without the tools must install them, not silently skip the
# gate. Every tracked shell script is checked except documented sourced
# fragments that have no shebang; workflow files under .github/workflows/ are
# checked by actionlint.

set -euo pipefail

ROOT=$(git rev-parse --show-toplevel 2>/dev/null || true)
if [ -z "${ROOT:-}" ]; then
    printf 'check-workflows FAILED: not inside a Git repository\n' >&2
    exit 2
fi
cd "$ROOT"

if ! command -v actionlint >/dev/null 2>&1; then
    printf 'check-workflows FAILED: actionlint is not installed\n' >&2
    exit 2
fi
actionlint
printf 'ok: actionlint passed\n'

if ! command -v python3 >/dev/null 2>&1; then
    printf 'check-workflows FAILED: python3 is not installed\n' >&2
    exit 2
fi
python3 "$ROOT/scripts/release/check-ci-gate-policy.py" "$ROOT"

if ! command -v shellcheck >/dev/null 2>&1; then
    printf 'check-workflows FAILED: shellcheck is not installed\n' >&2
    exit 2
fi

# Documented exclusions: sourced data fragments without a shebang are loaded by
# other scripts and cannot be linted as standalone programs.
is_excluded() {
    case "$1" in
        src-tauri/scripts/whisper-model-pins.sh)
            return 0
            ;;
    esac
    return 1
}

count=0
while IFS= read -r -d '' file; do
    [ -n "$file" ] || continue
    if is_excluded "$file"; then
        printf 'skip: %s (sourced fragment without shebang)\n' "$file"
        continue
    fi
    shellcheck -x -P SCRIPTDIR "$file"
    count=$((count + 1))
done < <(git ls-files -z -- '*.sh')

if [ "$count" -eq 0 ]; then
    printf 'check-workflows FAILED: no tracked shell scripts found\n' >&2
    exit 1
fi
printf 'ok: shellcheck passed for %d tracked shell script(s)\n' "$count"
