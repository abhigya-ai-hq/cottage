#!/usr/bin/env bash
#
# Fixture tests for promote-release-image.sh. Uses a fake docker binary and
# temporary files only; never contacts a registry or requires credentials.

set -euo pipefail

service_dir=$(cd "$(dirname "$0")/.." && pwd)
script="$service_dir/scripts/promote-release-image.sh"
work=$(mktemp -d "${TMPDIR:-/tmp}/cottage-promotion-test.XXXXXX")
trap 'rm -rf "$work"' EXIT

expected_digest="sha256:$(printf 'a%.0s' {1..64})"
other_digest="sha256:$(printf 'b%.0s' {1..64})"
expected_id="sha256:$(printf 'c%.0s' {1..64})"
image="ghcr.io/example/cottage/core"
tag="core-proxy-v1.2.3"

fake_docker="$work/docker"
cat >"$fake_docker" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
state="${FAKE_DOCKER_STATE:?}"
action_log="$state/actions.log"
echo "$*" >>"$action_log"
case "$1 ${2:-}" in
    "manifest inspect")
        # manifest inspect -v <ref> is only used to resolve an existing digest.
        if [ "${2:-}" = "-v" ] || [ "${3:-}" = "-v" ]; then
            ref="${!#}"
            printf '{\n  "SchemaV2Manifest": {\n    "config": {\n      "digest": "sha256:%064d"\n    }\n  },\n  "Descriptor": {\n    "digest": "%s"\n  }\n}\n' 0 "${FAKE_EXISTING_DIGEST:?}"
            exit 0
        fi
        case "${FAKE_TAG_STATE:-absent}" in
            absent)
                echo "ERROR: manifest unknown" >&2
                exit 1
                ;;
            auth)
                echo "unauthorized: authentication required" >&2
                exit 1
                ;;
            network)
                echo "dial tcp: i/o timeout" >&2
                exit 1
                ;;
            unknown)
                echo "some unexpected registry failure" >&2
                exit 1
                ;;
            present)
                printf '{}\n'
                exit 0
                ;;
        esac
        ;;
    "buildx imagetools")
        if [ "${FAKE_BUILDX_FAIL:-0}" = "1" ]; then
            echo "buildx plugin unavailable" >&2
            exit 1
        fi
        printf '%s\n' "${FAKE_EXISTING_DIGEST:?}"
        ;;
    "image inspect")
        # image inspect --format '{{.Id}}' <ref>
        ref="${!#}"
        if [ "$ref" = "${FAKE_IMAGE_ID:-}" ] || [ "$ref" = "${FAKE_RELEASE_REF:-}" ]; then
            printf '%s\n' "${FAKE_IMAGE_ID:?}"
        else
            exit 1
        fi
        ;;
    "tag "*)
        echo "1" >"$state/tag_happened"
        ;;
    "push "*)
        if [ "${FAKE_PUSH_MODE:-ok}" = "fail" ]; then
            echo "denied: failed to push" >&2
            exit 1
        fi
        if [ "${FAKE_PUSH_MODE:-ok}" = "wrong-digest" ]; then
            printf '%s: digest: %s size: 100\n' "${!#}" "${FAKE_WRONG_DIGEST:?}"
            exit 0
        fi
        printf '%s: digest: %s size: 100\n' "${!#}" "${FAKE_IMAGE_DIGEST:?}"
        ;;
esac
EOF
chmod +x "$fake_docker"

run_case() {
    local label=$1 expect=$2
    shift 2
    local status=0
    DOCKER="$fake_docker" "$script" "$@" >"$work/out" 2>"$work/err" || status=$?
    if [ "$expect" = pass ] && [ "$status" -ne 0 ]; then
        printf 'FAIL: %s should pass: %s\n' "$label" "$(cat "$work/err")" >&2
        exit 1
    fi
    if [ "$expect" = fail ] && [ "$status" -eq 0 ]; then
        printf 'FAIL: %s should fail\n' "$label" >&2
        exit 1
    fi
    if [ "$expect" = fail ]; then
        [ -s "$work/err" ] || {
            printf 'FAIL: %s did not report an error\n' "$label" >&2
            exit 1
        }
    fi
}

fresh_state() {
    rm -rf "$work/state"
    mkdir -p "$work/state"
}

export FAKE_IMAGE_ID="$expected_id"
export FAKE_IMAGE_DIGEST="$expected_digest"
export FAKE_RELEASE_REF="$image:$tag"
export FAKE_WRONG_DIGEST="$other_digest"

# Preflight absence succeeds and does not push.
fresh_state
export FAKE_DOCKER_STATE="$work/state"
export FAKE_TAG_STATE=absent
run_case "preflight absent" pass --preflight --image "$image" --tag "$tag" --digest "$expected_digest"
! grep -q '^push ' "$work/state/actions.log" || {
    printf 'FAIL: preflight absent pushed\n' >&2
    exit 1
}

# Preflight state checks registry access and existence before any staging push.
fresh_state
export FAKE_TAG_STATE=absent
run_case "preflight state absent" pass --preflight-state --image "$image" --tag "$tag"
! grep -q '^push ' "$work/state/actions.log" || {
    printf 'FAIL: preflight state absent pushed\n' >&2
    exit 1
}

fresh_state
export FAKE_TAG_STATE=present
export FAKE_EXISTING_DIGEST="$expected_digest"
run_case "preflight state present" pass --preflight-state --image "$image" --tag "$tag"
grep -q "digest binding will be checked after staging" "$work/out" || {
    printf 'FAIL: preflight state present did not explain deferred digest check\n' >&2
    exit 1
}

fresh_state
export FAKE_TAG_STATE=auth
run_case "preflight state auth" fail --preflight-state --image "$image" --tag "$tag"

# Preflight classifies auth, network, and unknown (fail closed), no absence.
for case_name in auth network unknown; do
    fresh_state
    export FAKE_TAG_STATE="$case_name"
    run_case "preflight $case_name" fail --preflight --image "$image" --tag "$tag" --digest "$expected_digest"
    grep -q "not treated as absent" "$work/err" || {
        printf 'FAIL: %s failure did not say it was not treated as absent: %s\n' "$case_name" "$(cat "$work/err")" >&2
        exit 1
    }
done

# Preflight existing same digest passes (idempotent retry); different fails.
fresh_state
export FAKE_TAG_STATE=present
export FAKE_EXISTING_DIGEST="$expected_digest"
run_case "preflight same digest" pass --preflight --image "$image" --tag "$tag" --digest "$expected_digest"

# Fallback manifest inspect -v selects the top-level Descriptor digest, not a
# nested config digest that appears earlier in the JSON.
fresh_state
export FAKE_TAG_STATE=present
export FAKE_EXISTING_DIGEST="$expected_digest"
export FAKE_BUILDX_FAIL=1
run_case "preflight same digest via manifest fallback" pass --preflight --image "$image" --tag "$tag" --digest "$expected_digest"
export FAKE_BUILDX_FAIL=0

fresh_state
export FAKE_TAG_STATE=present
export FAKE_EXISTING_DIGEST="$other_digest"
run_case "preflight different digest" fail --preflight --image "$image" --tag "$tag" --digest "$expected_digest"
grep -q "expected verified digest" "$work/err" || {
    printf 'FAIL: different digest failure did not name expected digest\n' >&2
    exit 1
}

# Promote absent: tags, pushes, verifies digest.
fresh_state
export FAKE_TAG_STATE=absent
run_case "promote absent" pass --image "$image" --tag "$tag" --digest "$expected_digest" --image-id "$expected_id"
grep -q '^tag ' "$work/state/actions.log" || {
    printf 'FAIL: promote absent did not tag\n' >&2
    exit 1
}
grep -q '^push ' "$work/state/actions.log" || {
    printf 'FAIL: promote absent did not push\n' >&2
    exit 1
}
grep -q "promoted $image:$tag" "$work/out" || {
    printf 'FAIL: promote absent did not report promotion\n' >&2
    exit 1
}

# Promote existing same digest is idempotent and does not push.
fresh_state
export FAKE_TAG_STATE=present
export FAKE_EXISTING_DIGEST="$expected_digest"
run_case "promote existing same" pass --image "$image" --tag "$tag" --digest "$expected_digest" --image-id "$expected_id"
! grep -q '^push ' "$work/state/actions.log" || {
    printf 'FAIL: idempotent promote pushed again\n' >&2
    exit 1
}
grep -q "no push needed" "$work/out" || {
    printf 'FAIL: idempotent promote did not explain skip\n' >&2
    exit 1
}

# Promote existing different digest fails and does not push.
fresh_state
export FAKE_TAG_STATE=present
export FAKE_EXISTING_DIGEST="$other_digest"
run_case "promote existing different" fail --image "$image" --tag "$tag" --digest "$expected_digest" --image-id "$expected_id"
! grep -q '^push ' "$work/state/actions.log" || {
    printf 'FAIL: different digest promote pushed\n' >&2
    exit 1
}

# Push returning the wrong digest fails closed.
fresh_state
export FAKE_TAG_STATE=absent
export FAKE_PUSH_MODE=wrong-digest
run_case "promote wrong pushed digest" fail --image "$image" --tag "$tag" --digest "$expected_digest" --image-id "$expected_id"
grep -q "expected verified digest" "$work/err" || {
    printf 'FAIL: wrong pushed digest failure did not explain itself\n' >&2
    exit 1
}
export FAKE_PUSH_MODE=ok

# Invalid digest formats fail closed.
fresh_state
export FAKE_TAG_STATE=absent
run_case "invalid digest" fail --image "$image" --tag "$tag" --digest "sha256:short" --image-id "$expected_id"

printf 'test-release-promotion passed\n'
