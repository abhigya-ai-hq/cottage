#!/usr/bin/env bash
# Submit one archive or disk image to the Apple notary service and wait for
# acceptance. Polling is separate from submission so a transient network error
# on the runner does not discard the submission or stop the wait.
set -euo pipefail

if [ "$#" -ne 1 ]; then
  echo "usage: $0 <archive-or-disk-image>" >&2
  exit 2
fi

artifact=$1
: "${APPLE_API_KEY_PATH:?APPLE_API_KEY_PATH is required}"
: "${APPLE_API_KEY:?APPLE_API_KEY is required}"
: "${APPLE_API_ISSUER:?APPLE_API_ISSUER is required}"

timeout_seconds=${NOTARY_TIMEOUT_SECONDS:-5400}
poll_seconds=${NOTARY_POLL_SECONDS:-30}
work_dir=$(mktemp -d "${RUNNER_TEMP:-/tmp}/cottage-notary.XXXXXX")
trap 'rm -rf "$work_dir"' EXIT
submit_json="$work_dir/submit.json"
info_json="$work_dir/info.json"

parse_field() {
  node -e '
    const fs = require("node:fs");
    const payload = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
    process.stdout.write(String(payload[process.argv[2]] ?? ""));
  ' "$1" "$2"
}

submit_rc=0
xcrun notarytool submit "$artifact" \
  --key "$APPLE_API_KEY_PATH" \
  --key-id "$APPLE_API_KEY" \
  --issuer "$APPLE_API_ISSUER" \
  --no-wait --output-format json > "$submit_json" || submit_rc=$?
submission_id=$(parse_field "$submit_json" id 2>/dev/null || true)
status=$(parse_field "$submit_json" status 2>/dev/null || true)
if [ "$submit_rc" -ne 0 ] || [ -z "$submission_id" ]; then
  echo "notarization submit failed for $artifact (status ${status:-unknown})" >&2
  cat "$submit_json" >&2 || true
  exit 1
fi
echo "notary submission $submission_id accepted for $artifact (initial status ${status:-unknown})"

deadline=$((SECONDS + timeout_seconds))
while :; do
  info_rc=0
  xcrun notarytool info "$submission_id" \
    --key "$APPLE_API_KEY_PATH" \
    --key-id "$APPLE_API_KEY" \
    --issuer "$APPLE_API_ISSUER" \
    --output-format json > "$info_json" 2>"$work_dir/info.err" || info_rc=$?
  status=""
  if [ "$info_rc" -eq 0 ]; then
    status=$(parse_field "$info_json" status 2>/dev/null || true)
  fi
  case "$status" in
    Accepted)
      echo "notarization accepted: submission $submission_id"
      exit 0
      ;;
    Invalid|Rejected)
      echo "notarization failed: submission $submission_id status $status" >&2
      xcrun notarytool log "$submission_id" \
        --key "$APPLE_API_KEY_PATH" \
        --key-id "$APPLE_API_KEY" \
        --issuer "$APPLE_API_ISSUER" >&2 || true
      exit 1
      ;;
  esac
  if [ "$SECONDS" -ge "$deadline" ]; then
    echo "notarization timed out after ${timeout_seconds}s: submission $submission_id status ${status:-unavailable}" >&2
    exit 1
  fi
  if [ "$info_rc" -ne 0 ]; then
    echo "notarization poll error for ${submission_id}; retrying: $(tr '\n' ' ' < "$work_dir/info.err" | cut -c1-240)" >&2
  else
    echo "notarization pending: submission $submission_id status ${status:-unknown}"
  fi
  sleep "$poll_seconds"
done
