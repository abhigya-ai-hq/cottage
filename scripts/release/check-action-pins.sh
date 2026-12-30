#!/usr/bin/env bash
#
# Fail when a GitHub Actions workflow uses a mutable action reference or a
# checkout step can leave credentials in the worktree. Remote actions must use
# a full 40-character commit SHA with a version comment; local actions are
# allowed. Every actions/checkout step must set persist-credentials: false.

set -euo pipefail

ROOT=$(git rev-parse --show-toplevel 2>/dev/null || true)
if [ -z "${ROOT:-}" ]; then
    printf 'check-action-pins FAILED: not inside a Git repository\n' >&2
    exit 2
fi

failures=0
fail() {
    printf 'check-action-pins FAILED: %s\n' "$1" >&2
    failures=$((failures + 1))
}

shopt -s nullglob
workflows=("$ROOT"/.github/workflows/*.yml "$ROOT"/.github/workflows/*.yaml)
if [ "${#workflows[@]}" -eq 0 ]; then
    printf 'check-action-pins FAILED: no workflow files found\n' >&2
    exit 1
fi

for workflow in "${workflows[@]}"; do
    rel=${workflow#"$ROOT"/}
    while IFS= read -r match; do
        [ -n "$match" ] || continue
        line=${match%%:*}
        text=${match#*:}
        ref=${text#*uses:}
        ref=${ref%%#*}
        ref=$(printf '%s' "$ref" | tr -d '[:space:]')
        case "$ref" in
            ./*)
                continue
                ;;
            http://*|https://*|docker://*)
                fail "$rel:$line uses a non-action reference: $ref"
                continue
                ;;
        esac
        if [[ ! "$ref" =~ ^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+(/[A-Za-z0-9_.-]+)*@[0-9a-f]{40}$ ]]; then
            fail "$rel:$line action is not pinned to a full 40-character commit SHA: $ref"
        fi
        if [[ ! "$text" =~ \#[[:space:]]*v?[0-9] ]]; then
            fail "$rel:$line pinned action is missing a version comment: $ref"
        fi
    done < <(grep -nE '^[[:space:]]*(-[[:space:]]+)?uses:' "$workflow" || true)

    checkout_report=$(awk '
        BEGIN { in_checkout = 0; has_persist = 0 }
        function report() {
            if (in_checkout && !has_persist) {
                printf "%s:%d: actions/checkout must set persist-credentials: false\n", FILENAME, start
                bad = 1
            }
        }
        /^[[:space:]]*-[[:space:]]+/ {
            report()
            in_checkout = 0
            has_persist = 0
        }
        /uses:[[:space:]]*actions\/checkout@/ {
            in_checkout = 1
            start = FNR
        }
        in_checkout && /persist-credentials:[[:space:]]*false/ {
            has_persist = 1
        }
        END {
            report()
            exit bad
        }
    ' "$workflow" || true)
    if [ -n "$checkout_report" ]; then
        while IFS= read -r problem; do
            [ -n "$problem" ] || continue
            fail "$rel:$problem"
        done <<<"$checkout_report"
    fi
done

if [ "$failures" -ne 0 ]; then
    printf 'check-action-pins failed with %d problem(s)\n' "$failures" >&2
    exit 1
fi
printf 'ok: all workflow actions are pinned to full SHAs and checkout credentials are disabled\n'
