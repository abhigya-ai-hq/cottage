#!/usr/bin/env bash
#
# Secret scan over every tracked file, including hidden and binary files.
# Patterns are split in source so this scanner never matches itself. Only file
# and line are printed; a matching value is never echoed to CI logs.
#
# Policy:
#   - High-confidence patterns (keys, tokens, webhooks) are scanned in every
#     tracked file with `git grep --cached -a`, so binary blobs cannot hide an
#     embedded literal.
#   - Generic high-entropy candidates are scanned in indexed (staged) text and
#     in strings extracted from indexed binary files, the same bytes `git
#     grep --cached` checks, never the working tree copy. The allowlist below covers
#     lockfiles, vendored source/tests/fixtures, and approved bundled binary
#     assets (fonts, icons, images, and the pinned attestation trust root).
#   - Missing tools, unreadable files, or scanner errors fail closed.

set -euo pipefail

ROOT=$(git rev-parse --show-toplevel 2>/dev/null || true)
if [ -z "${ROOT:-}" ]; then
    printf 'secret-scan FAILED: not inside a Git repository\n' >&2
    exit 2
fi
cd "$ROOT"

for tool in git python3 strings; do
    if ! command -v "$tool" >/dev/null 2>&1; then
        printf 'secret-scan FAILED: required tool %s is not installed\n' "$tool" >&2
        exit 2
    fi
done

ALLOWLIST="$ROOT/scripts/release/secret-scan-allowlist.txt"
if [ ! -f "$ALLOWLIST" ]; then
    printf 'secret-scan FAILED: allowlist %s is missing\n' "$ALLOWLIST" >&2
    exit 2
fi

failures=0
scan() {
    local label=$1 pattern=$2 status=0
    local output
    output=$(git grep --cached -a -n -E -e "$pattern" -- . 2>/dev/null) || status=$?
    if [ "$status" -eq 1 ]; then
        return 0
    fi
    if [ "$status" -ne 0 ]; then
        printf 'secret-scan FAILED: %s scan error (git grep exit %s)\n' "$label" "$status" >&2
        exit 2
    fi
    if [ -n "$output" ]; then
        local hit file rest line
        while IFS= read -r hit; do
            [ -n "$hit" ] || continue
            file=${hit%%:*}
            rest=${hit#*:}
            line=${rest%%:*}
            printf 'secret-scan FAILED: possible %s at %s:%s\n' "$label" "$file" "$line" >&2
            failures=$((failures + 1))
        done <<<"$output"
    fi
}

scan "private key block" '-----BEGIN ''(RSA |EC |OPENSSH |ENCRYPTED )?PRIVATE KEY-----'
scan "AWS access key" 'AK''IA[0-9A-Z]{16}'
scan "AWS temporary access key" 'AS''IA[0-9A-Z]{16}'
scan "GitHub personal access token" 'gh''p_[A-Za-z0-9]{30,}'
scan "GitHub OAuth token" 'gh''[ousr]_[A-Za-z0-9]{20,}'
scan "GitHub fine-grained token" 'github_''pat_[A-Za-z0-9_]{20,}'
scan "GitLab token" 'gl''pat-[A-Za-z0-9_-]{20,}'
scan "npm token" 'npm_''[A-Za-z0-9]{36}'
scan "Stripe secret key" 'sk_''(live|test)_[A-Za-z0-9]{16,}'
scan "OpenAI-style project key" 'sk-''proj-[A-Za-z0-9_-]{20,}'
scan "OpenAI-style secret key" 'sk-''[A-Za-z0-9]{20,}'
scan "Google API key" 'AI''za[0-9A-Za-z_-]{35}'
scan "Google OAuth client secret" 'GOCS''PX-[A-Za-z0-9_-]{16,}'
scan "Slack token" 'xo''x[baprs]-'
scan "Slack webhook" 'https://hooks\.sl''ack\.com/services/[A-Za-z0-9_/-]{20,}'

entropy_status=0
entropy_hits=$(python3 - "$ROOT" "$ALLOWLIST" <<'PY'
import fnmatch
import math
import os
import re
import subprocess
import sys

root, allowlist_path = sys.argv[1], sys.argv[2]


def fail(message):
    print(f"secret-scan FAILED: {message}", file=sys.stderr)
    sys.exit(2)


def load_patterns(path):
    patterns = []
    try:
        with open(path, encoding="utf-8") as handle:
            for raw in handle:
                line = raw.strip()
                if not line or line.startswith("#"):
                    continue
                pattern = line.split("|", 1)[0].strip()
                if pattern:
                    patterns.append(pattern)
    except OSError as error:
        fail(f"cannot read allowlist {path}: {error}")
    return patterns


patterns = load_patterns(allowlist_path)


def allowed(path):
    return any(fnmatch.fnmatchcase(path, pattern) for pattern in patterns)


try:
    listed = subprocess.run(
        ["git", "ls-files", "-z"], cwd=root, check=True, capture_output=True
    ).stdout
except (OSError, subprocess.CalledProcessError) as error:
    fail(f"cannot list tracked files: {error}")

paths = [item.decode("utf-8", "surrogateescape") for item in listed.split(b"\0") if item]
candidate_re = re.compile(
    r"(?<![A-Za-z0-9+/_.-])([A-Za-z0-9][A-Za-z0-9+_-]{39,}={0,2})(?![A-Za-z0-9+/_.-])"
)


def entropy(value):
    body = value.rstrip("=")
    counts = {}
    for char in body:
        counts[char] = counts.get(char, 0) + 1
    total = len(body)
    if total == 0:
        return 0.0
    return -sum((count / total) * math.log2(count / total) for count in counts.values())


def suspicious(token):
    body = token.rstrip("=")
    if len(body) < 40 or len(set(body)) < 12:
        return False
    if not (
        any(ch.islower() for ch in body)
        and any(ch.isupper() for ch in body)
        and any(ch.isdigit() for ch in body)
    ):
        return False
    if re.fullmatch(r"[0-9a-fA-F]+", body):
        return False
    return entropy(body) >= 4.6


hits = []
for rel in paths:
    if allowed(rel):
        continue
    try:
        data = subprocess.run(
            ["git", "show", f":{rel}"], cwd=root, check=True, capture_output=True
        ).stdout
    except (OSError, subprocess.CalledProcessError) as error:
        fail(f"cannot read indexed {rel}: {error}")
    if b"\0" in data[:8192]:
        try:
            text = subprocess.run(
                ["strings", "-n", "8"], input=data, check=True, capture_output=True
            ).stdout.decode("utf-8", "replace")
        except (OSError, subprocess.CalledProcessError) as error:
            fail(f"cannot extract strings from {rel}: {error}")
        for line_text in text.splitlines():
            for match in candidate_re.finditer(line_text):
                if suspicious(match.group(1)):
                    hits.append(rel)
                    break
    else:
        text = data.decode("utf-8", "replace")
        for number, line_text in enumerate(text.splitlines(), 1):
            for match in candidate_re.finditer(line_text):
                if suspicious(match.group(1)):
                    hits.append(f"{rel}:{number}")
                    break

if hits:
    for hit in hits:
        print(hit)
    sys.exit(1)
PY
) || entropy_status=$?

if [ "$entropy_status" -eq 1 ]; then
    while IFS= read -r hit; do
        [ -n "$hit" ] || continue
        printf 'secret-scan FAILED: possible high-entropy secret at %s\n' "$hit" >&2
        failures=$((failures + 1))
    done <<<"$entropy_hits"
elif [ "$entropy_status" -ne 0 ]; then
    exit 2
fi

if [ "$failures" -ne 0 ]; then
    printf 'secret-scan failed with %d pattern match(es)\n' "$failures" >&2
    exit 1
fi
printf 'ok: no secret patterns found in tracked files (including binaries)\n'
