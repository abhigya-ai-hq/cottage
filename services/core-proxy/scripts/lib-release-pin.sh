# shellcheck shell=bash
#
# Shared helpers for release-pin scripts. Callers provide bash, Go, a `fail`
# function, a `pass` function, and a writable work directory. Nothing here
# reads, prints, or writes private signing material.

# shellcheck disable=SC2154
# Callers assign service_dir before sourcing this file.
: "${service_dir:=}"

# Public key of the checked-in synthetic test-vector signing seed. The seed is
# public test material and can never anchor a release pin.
TEST_VECTOR_PUBLIC_KEY_HEX="700c955399a5361ad6969e61399fc7786fc4d52979818cbc1a88541f51c35048"

release_repo_root() {
    git -C "$service_dir" rev-parse --show-toplevel 2>/dev/null \
        || fail "cannot resolve the git worktree root for $service_dir"
}

require_clean_release_worktree() {
    local strict=${1:-} root status
    root=$(release_repo_root)
    status=$(git -C "$root" status --porcelain --untracked-files=all) \
        || fail "cannot read git status for the release worktree"
    if [ "$strict" != "strict" ] && [ "${COTTAGE_RELEASE_ALLOW_PIN_FILES_DIRTY:-}" = "1" ]; then
        local line path
        while IFS= read -r line; do
            [ -n "$line" ] || continue
            path=${line:3}
            case "$path" in
                services/core-proxy/measurements/nitro-manifest.json|\
                services/core-proxy/measurements/nitro-manifest.sig.json|\
                services/core-proxy/measurements/release-public-key.hex|\
                src/m1/coreProxy/pinnedManifest.generated.ts)
                    ;;
                *)
                    fail "release worktree has changes outside installed pin files: $path"
                    ;;
            esac
        done <<<"$status"
        pass "only installed release pin files differ from git HEAD"
    else
        [ -z "$status" ] \
            || fail "the release worktree is dirty; commit or use a clean checkout at source_revision before verifying a release pin"
        pass "git worktree is clean"
    fi
}

# Verify the manifest's source_tag and source_revision against git history.
#
# mode=client: source_tag must resolve (annotated or lightweight) to the commit
# named by source_revision; that commit must be an ancestor of (or equal to)
# client HEAD. Client release tags v* are independent of proxy tags.
# mode=proxy: source_revision must equal HEAD and source_tag must equal the
# expected release tag (COTTAGE_RELEASE_TAG / RELEASE_TAG / RELEASING_TAG, or a
# unique core-proxy-v* tag pointing at HEAD).
verify_release_pin_source_binding() {
    local revision=$1 source_tag=$2 mode=${3:-proxy}
    local root head source_commit tag_commit expected derived
    case "$mode" in
        client|proxy) ;;
        *) fail "unknown release pin binding mode: $mode" ;;
    esac
    case "$revision" in
        ''|*[!0-9a-f]*)
            fail "manifest source_revision is not lowercase hex: $revision"
            ;;
    esac
    [ "${#revision}" -ge 7 ] || fail "manifest source_revision must be at least 7 hex characters"
    [ -n "$source_tag" ] || fail "the release manifest is missing source_tag"
    root=$(release_repo_root)
    if [ "$mode" = "client" ]; then
        require_clean_release_worktree strict
    else
        require_clean_release_worktree
    fi
    head=$(git -C "$root" rev-parse --verify "HEAD^{commit}" 2>/dev/null) \
        || fail "cannot resolve git HEAD for the release source check"
    git -C "$root" check-ref-format "refs/tags/$source_tag" >/dev/null 2>&1 \
        || fail "manifest source_tag $source_tag is not a valid git tag name"
    tag_commit=$(git -C "$root" rev-parse --verify "refs/tags/$source_tag^{commit}" 2>/dev/null) \
        || fail "manifest source_tag $source_tag does not resolve to a git tag commit (tagless or missing)"
    source_commit=$(git -C "$root" rev-parse --verify "${revision}^{commit}" 2>/dev/null) \
        || fail "manifest source_revision $revision does not resolve to a unique commit"
    [ "$tag_commit" = "$source_commit" ] \
        || fail "manifest source_tag $source_tag resolves to $tag_commit, not source_revision $revision ($source_commit)"
    pass "manifest source_tag $source_tag resolves to the source_revision commit ($source_commit)"
    if [ "$mode" = "client" ]; then
        git -C "$root" merge-base --is-ancestor "$source_commit" "$head" 2>/dev/null \
            || fail "manifest source_revision $revision ($source_commit) is not an ancestor of client HEAD $head"
        pass "manifest source commit is an ancestor of client HEAD ($head)"
    else
        [ "$source_commit" = "$head" ] \
            || fail "manifest source_revision $revision ($source_commit) does not match git HEAD $head"
        expected=${COTTAGE_RELEASE_TAG:-${RELEASE_TAG:-${RELEASING_TAG:-}}}
        if [ -z "$expected" ]; then
            derived=$(git -C "$root" tag --points-at "$head" --list 'core-proxy-v*')
            [ -n "$derived" ] \
                || fail "no RELEASE_TAG was supplied and git HEAD has no core-proxy-v* tag"
            if [ "$(printf '%s\n' "$derived" | wc -l | tr -d ' ')" -ne 1 ]; then
                fail "no RELEASE_TAG was supplied and git HEAD has multiple core-proxy-v* tags"
            fi
            expected=$derived
        fi
        [ "$source_tag" = "$expected" ] \
            || fail "manifest source_tag $source_tag does not match expected release tag $expected"
        pass "manifest source_revision equals git HEAD and source_tag equals the expected release tag ($expected)"
    fi
}

hex_to_raw() {
    local hex=$1 out=$2 i byte
    : >"$out"
    for ((i = 0; i < ${#hex}; i += 2)); do
        byte=${hex:i:2}
        printf '%b' "\\$(printf '%03o' "0x$byte")" >>"$out"
    done
}

sha256_file() {
    local path=$1
    if command -v sha256sum >/dev/null 2>&1; then
        sha256sum "$path" | awk '{print $1}'
    else
        shasum -a 256 "$path" | awk '{print $1}'
    fi
}

manifest_value() {
    local inspect_file=$1 key=$2
    sed -n "s/^${key}=//p" "$inspect_file" | head -1
}

inspect_manifest_to_file() {
    local manifest=$1 out=$2 err="$2.err"
    [ -f "$manifest" ] || fail "the Nitro manifest is missing: $manifest"
    "$GO" run ./measurements/tool inspect --manifest "$manifest" >"$out" 2>"$err" || {
        fail "the Nitro manifest is invalid: $(cat "$err")"
    }
}

canonical_public_key_hex() {
    local keyfile=$1
    local outhex=$2
    local err="$outhex.err"
    [ -f "$keyfile" ] || fail "the release public key file is missing: $keyfile"
    [ -s "$keyfile" ] || fail "the release public key file is empty: $keyfile"
    "$GO" run ./measurements/tool key-to-hex --public-key-file "$keyfile" >"$outhex" 2>"$err" || {
        fail "the release public key file is invalid (never use a private key): $(cat "$err")"
    }
    local hex
    hex=$(tr -d '[:space:]' <"$outhex")
    case "$hex" in
        *[!0-9a-f]*) fail "the release public key file did not decode to lowercase hex" ;;
    esac
    [ "${#hex}" -eq 64 ] || fail "the release public key file did not decode to a 32-byte key"
    [ "$hex" != "$TEST_VECTOR_PUBLIC_KEY_HEX" ] \
        || fail "the release public key is the public test-vector key and can never anchor a release pin"
    printf '%s\n' "$hex" >"$outhex"
}

verify_release_pin_bindings() {
    local manifest=$1 signature=$2 keyfile=$3 work=$4 mode=${5:-proxy}
    case "$mode" in
        client|proxy) ;;
        *) fail "unknown release pin binding mode: $mode" ;;
    esac
    [ -f "$signature" ] || fail "the detached signature is missing: $signature"

    canonical_public_key_hex "$keyfile" "$work/release-public-key.hex"
    VERIFIED_KEY_HEX_FILE="$work/release-public-key.hex"
    VERIFIED_KEY_HEX=$(tr -d '[:space:]' <"$work/release-public-key.hex")
    export VERIFIED_KEY_HEX_FILE

    inspect_manifest_to_file "$manifest" "$work/manifest.inspect"
    VERIFIED_MANIFEST_INSPECT="$work/manifest.inspect"
    export VERIFIED_MANIFEST_INSPECT
    local placeholder measurement revision source_tag image oci recipe lockfiles
    placeholder=$(manifest_value "$work/manifest.inspect" placeholder)
    measurement=$(manifest_value "$work/manifest.inspect" measurement)
    revision=$(manifest_value "$work/manifest.inspect" source_revision)
    source_tag=$(manifest_value "$work/manifest.inspect" source_tag)
    image=$(manifest_value "$work/manifest.inspect" image_sha256)
    oci=$(manifest_value "$work/manifest.inspect" oci_image_digest)
    recipe=$(manifest_value "$work/manifest.inspect" build_recipe_sha256)
    lockfiles=$(manifest_value "$work/manifest.inspect" lockfile_count)

    [ "$placeholder" = "false" ] \
        || fail "the Nitro manifest is a placeholder; release pins must be signed non-placeholder manifests"
    case "$measurement" in
        *placeholder*|*synthetic-test*|*test-only*|dev-*|*-dev)
            fail "the Nitro manifest measurement has a dev/test/placeholder marker: $measurement"
            ;;
    esac
    if grep -Eq 'unreleased-placeholder|dev-measurement-v1|synthetic-test-release|test-only-synthetic-key|placeholder-not-a-release-key' "$manifest" "$signature"; then
        fail "the release manifest or sidecar carries a dev/test/placeholder marker"
    fi

    local key_id
    key_id=$(sed -n 's/.*"key_id"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$signature" | head -1)
    case "$key_id" in
        *placeholder*|*test-only*|*synthetic*|dev-*|*-dev)
            fail "the signature key_id carries a dev/test/placeholder marker: $key_id"
            ;;
        "") ;;
    esac
    [ -n "$revision" ] || fail "the release manifest is missing source_revision"
    [ -n "$source_tag" ] || fail "the release manifest is missing source_tag"
    [ -n "$image" ] || fail "the release manifest is missing image_sha256"
    [ -n "$oci" ] || fail "the release manifest is missing oci_image_digest"
    [ -n "$recipe" ] || fail "the release manifest is missing build_recipe_sha256"
    case "$lockfiles" in
        ""|0) fail "the release manifest is missing lockfile_hashes" ;;
    esac

    hex_to_raw "$VERIFIED_KEY_HEX" "$work/release-public-key.raw"
    [ "$(wc -c <"$work/release-public-key.raw" | tr -d ' ')" -eq 32 ] \
        || fail "the public key did not decode to 32 raw bytes"
    "$GO" run ./measurements/tool verify \
        --manifest "$manifest" \
        --signature "$signature" \
        --public-key-file "$work/release-public-key.raw" \
        || fail "the Nitro manifest signature or payload is invalid"
    pass "the release manifest signature and payload verify against the pinned public key"

    verify_release_pin_source_binding "$revision" "$source_tag" "$mode"

    if [ -n "${COTTAGE_OCI_IMAGE_DIGEST:-}" ]; then
        [ "$COTTAGE_OCI_IMAGE_DIGEST" = "$oci" ] \
            || fail "manifest oci_image_digest $oci does not match COTTAGE_OCI_IMAGE_DIGEST $COTTAGE_OCI_IMAGE_DIGEST"
        pass "manifest oci_image_digest matches COTTAGE_OCI_IMAGE_DIGEST"
    else
        pass "COTTAGE_OCI_IMAGE_DIGEST not supplied; oci_image_digest format validated only (image binding not independently checked)"
    fi

    if [ -n "${COTTAGE_EIF_SHA256:-}" ]; then
        [ "$COTTAGE_EIF_SHA256" = "$image" ] \
            || fail "manifest image_sha256 $image does not match COTTAGE_EIF_SHA256 $COTTAGE_EIF_SHA256"
        pass "manifest image_sha256 matches COTTAGE_EIF_SHA256"
    fi
    if [ -n "${COTTAGE_EIF_FILE:-}" ]; then
        [ -f "$COTTAGE_EIF_FILE" ] || fail "COTTAGE_EIF_FILE is missing: $COTTAGE_EIF_FILE"
        local actual_eif
        actual_eif=$(sha256_file "$COTTAGE_EIF_FILE")
        [ "$actual_eif" = "$image" ] \
            || fail "manifest image_sha256 $image does not match COTTAGE_EIF_FILE sha256 $actual_eif"
        pass "manifest image_sha256 matches the sha256 of COTTAGE_EIF_FILE"
    fi
    if [ -z "${COTTAGE_EIF_SHA256:-}" ] && [ -z "${COTTAGE_EIF_FILE:-}" ]; then
        pass "COTTAGE_EIF_SHA256/COTTAGE_EIF_FILE not supplied; image_sha256 format validated only (EIF binding not independently checked)"
    fi
}
