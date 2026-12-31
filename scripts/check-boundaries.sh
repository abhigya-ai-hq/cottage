#!/usr/bin/env bash
#
# Cottage repository boundary check.
#
# Fails when tracked files cross the public client-and-proxy boundary: server or
# deployment code outside services/core-proxy/, signing material, secrets,
# private backend endpoints or schema names, removed upstream components, or
# generated output. Intended to run in CI and locally before opening a PR.
#
# Bash 3.2 compatible (macOS default).

set -uo pipefail

ROOT=$(git rev-parse --show-toplevel 2>/dev/null)
if [ -z "${ROOT:-}" ]; then
    echo "ERROR: not inside a Git repository." >&2
    exit 2
fi
cd "$ROOT" || exit 2

FAILURES=0
TRACKED=$(git ls-files | wc -l | tr -d ' ')

add_error() {
    FAILURES=$((FAILURES + 1))
    printf 'ERROR: %s\n' "$1" >&2
}

# Test files may use arbitrary mock endpoints, temporary certificates, and SQL
# fixtures. They are not shipped configuration. Secret patterns are still
# checked in tests.
is_test_path() {
    case "/$1/" in
        */test/*|*/tests/*|*/__tests__/*|*/fixtures/*|*/testdata/*|*/test-data/*|*/test_fixtures/*)
            return 0
            ;;
    esac
    case "${1##*/}" in
        *.test.*|*.spec.*|*_test.rs|*_tests.rs|test.rs|tests.rs|*_test.go|test_*.py)
            return 0
            ;;
    esac
    return 1
}

echo "Cottage boundary check"
echo "Repository: $ROOT"
echo "Tracked files: $TRACKED"
echo

# ---------------------------------------------------------------------------
# 1. Top-level layout
# ---------------------------------------------------------------------------

SEEN_DENIED_DIRS=""

while IFS= read -r -d '' path; do
    case "$path" in
        */*)
            top=${path%%/*}
            case "$top" in
                src|public|src-tauri|scripts|.github|docs|.storybook)
                    ;;
                services)
                    case "$path" in
                        services/core-proxy/*)
                            ;;
                        *)
                            rest=${path#services/}
                            key="services/${rest%%/*}"
                            case " $SEEN_DENIED_DIRS " in
                                *" $key "*)
                                    ;;
                                *)
                                    SEEN_DENIED_DIRS="$SEEN_DENIED_DIRS $key"
                                    add_error "'$path' is under services/ but outside services/core-proxy/. Only the open-source attested proxy is allowed as server code; it is intentionally public for reproducible image verification."
                                    ;;
                            esac
                            ;;
                    esac
                    ;;
                server|backend|proxy|deploy|infra|migrations|db|k8s|terraform|docker)
                    case " $SEEN_DENIED_DIRS " in
                        *" $top "*)
                            ;;
                        *)
                            SEEN_DENIED_DIRS="$SEEN_DENIED_DIRS $top"
                            add_error "forbidden top-level directory '$top/' (tracked files: $(git ls-files -- "$top" | wc -l | tr -d ' ')). Server, proxy, database, and deployment code is outside the public client-and-proxy boundary; the only server exception is services/core-proxy/."
                            ;;
                    esac
                    ;;
                node_modules|dist|target|coverage|.next|.turbo|.cache)
                    add_error "generated or dependency directory '$top/' is tracked (file: $path). Remove it from Git and keep it in .gitignore."
                    ;;
                *)
                    add_error "unexpected top-level directory '$top/' (file: $path). Allowed: src/, public/, src-tauri/, scripts/, .github/, .storybook/, docs/, services/core-proxy/."
                    ;;
            esac
            ;;
        *)
            # Root files are limited to project configuration and documentation.
            case "$path" in
                LICENSE|LICENSE.*|NOTICE|NOTICE.*|README*|SECURITY*|AGENTS.md|UPSTREAM.md|THIRD_PARTY_NOTICES.md|CONTRIBUTING.md)
                    ;;
                .env.example|.gitignore|.gitattributes|.editorconfig|.prettierignore|.prettierrc|.prettierrc.*|.nvmrc)
                    ;;
                *.md)
                    ;;
                bun.lock|bun.lockb|bunfig.toml|package.json|tsconfig.json|tsconfig.*.json)
                    ;;
                *.config.js|*.config.cjs|*.config.mjs|*.config.ts|*.config.json)
                    ;;
                index.html|icon.svg|components.json)
                    ;;
                *)
                    add_error "unexpected root file '$path'. Root files must be project config or documentation; move application code under src/ or src-tauri/."
                    ;;
            esac
            ;;
    esac
done < <(git ls-files -z)

# Generated or server-shaped paths can also appear below an allowed directory.
while IFS= read -r -d '' path; do
    case "/$path/" in
        */node_modules/*|*/dist/*|*/target/*|*/coverage/*|*/.next/*|*/.turbo/*|*/.cache/*)
            add_error "generated or dependency path '$path' is tracked. Remove it from Git and keep it in .gitignore."
            ;;
        */server/*|*/backend/*|*/migrations/*|*/proxy/*|*/deploy/*|*/infra/*|*/terraform/*|*/k8s/*|*/docker/*|*/db/*)
            add_error "server/backend/deployment path '$path' is tracked. Hosted backend, deployment, infrastructure, and database code is outside the public client-and-proxy boundary."
            ;;
    esac
    case "$path" in
        *.tsbuildinfo)
            add_error "TypeScript build metadata '$path' is tracked. Remove it and rebuild locally."
            ;;
    esac
done < <(git ls-files -z)

# ---------------------------------------------------------------------------
# 2. Forbidden files anywhere
# ---------------------------------------------------------------------------

while IFS= read -r -d '' path; do
    base=${path##*/}

    case "$base" in
        Dockerfile|Dockerfile.*|dockerfile|dockerfile.*)
            case "$path" in
                services/core-proxy/*)
                    ;;
                *)
                    add_error "container build file '$path' is not allowed outside services/core-proxy/."
                    ;;
            esac
            ;;
        docker-compose.yml|docker-compose.dev.yml|compose.yaml|compose.yml)
            case "$path" in
                services/core-proxy/*)
                    ;;
                *)
                    add_error "compose file '$path' is not allowed outside services/core-proxy/."
                    ;;
            esac
            ;;
        docker-compose*|[Cc]ompose*.[yY]*[mM][lL])
            add_error "compose file '$path' is not allowed. Only compose.yaml, compose.yml, docker-compose.yml, and docker-compose.dev.yml may appear under services/core-proxy/."
            ;;
    esac

    case "$path" in
        *.sql)
            if ! is_test_path "$path"; then
                add_error "SQL file '$path' is not allowed outside test fixtures. Database schema and migrations are outside the public client-and-proxy boundary."
            fi
            ;;
        *.tf|*.tfvars)
            add_error "Terraform file '$path' is not allowed. Infrastructure is outside the public client-and-proxy boundary."
            ;;
    esac

    case "$base" in
        .env*)
            if [ "$base" != ".env.example" ]; then
                add_error "environment file '$path' is tracked. Commit only .env.example; real values belong in the local environment."
            fi
            ;;
    esac

    case "$base" in
        *.pem)
            if ! is_test_path "$path"; then
                add_error "certificate/key file '$path' is tracked. Published test certificates are the only exception."
            fi
            ;;
        *.der)
            add_error "signing/credential file '$path' is tracked. Remove it from Git, rotate the credential, and keep it in a local secret store."
            ;;
        *.cer|*.p7b|*.csr|*.p8|*.p12|*.mobileprovision|*.jks|*.keystore|google-services.json|id_rsa*|id_ed25519*)
            add_error "signing/credential file '$path' is tracked. Remove it from Git, rotate the credential, and keep it in a local secret store."
            ;;
        *.mp3|*.wav|*.m4a|*.aac|*.flac|*.ogg|*.mp4|*.mov)
            add_error "audio/video file '$path' is tracked. Do not ship copyrighted media."
            ;;
        server.ts|server.js|server.py|server.go|backend.ts|backend.js|backend.py|backend.go)
            add_error "server/backend source file '$path' is tracked. Server code is allowed only under services/core-proxy/."
            ;;
    esac
done < <(git ls-files -z)

if ! git ls-files --error-unmatch -- bun.lock >/dev/null 2>&1; then
    add_error "bun.lock is not tracked. The lockfile must be committed so CI can run 'bun install --frozen-lockfile'."
fi

# ---------------------------------------------------------------------------
# 3. Content checks (all tracked files, including hidden and binary files)
# ---------------------------------------------------------------------------

# Wire/protocol identifiers are intentionally retained. Do not rename these.
PROTOCOL_ALLOW='(confide/core/v1|confide/core/v1:measurement:|X-Confide-Session|X-Confide-Enc|application/x-confide-envelope|application/x-confide-frames|confide-core-v1|confide/account-secret-wrap/v1|confide/tinfoil-cache-secret/v1|confide-control-v1|confide-control/session/v1|x-maple-client-app|maple\.remote\.registration\.v1|@mapleai/sdk|application/vnd\.confide\.key\.x25519-session\.v1|confide-core-proxy|confide-device-machine-v1|CONFIDE_MODEL_ID|CONFIDE_PROVIDER="confide")'
LEGAL_ALLOW='^(UPSTREAM\.md|NOTICE|THIRD_PARTY_NOTICES\.md|LICENSE)$'
SECRETS='(BEGIN ENCRYPTED PRIVATE KEY|BEGIN (RSA|EC|OPENSSH|PRIVATE) KEY|AKIA[0-9A-Z]{16}|ASIA[0-9A-Z]{16}|ghp_[A-Za-z0-9]{30,}|gh[ousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|glpat-[A-Za-z0-9_-]{20,}|npm_[A-Za-z0-9]{36}|sk_(live|test)_[A-Za-z0-9]{16,}|sk-proj-[A-Za-z0-9_-]{20,}|sk-[A-Za-z0-9]{20,}|AIza[0-9A-Za-z_-]{35}|GOCSPX-[A-Za-z0-9_-]{16,}|xox[baprs]-|https://hooks\.slack\.com/services/[A-Za-z0-9_/-]{20,})'
PRIVATE_BACKEND='(abhigya\.ai|CONFIDE_BILLING(_[A-Z0-9_]+)?|[Xx]-[Cc]onfide-[Ii]nternal|/internal/usage(/[a-z]+)?|usage_exhausted|model_not_allowed|plan_required|RELAY_ADMISSION_KEYS|RELAY_DEV_REGISTER_TOKEN|AUTH_ADMISSION_PRIVATE_KEY|AUTH_QUOTA_SECRET|billing_workspace(_member|_invite|_preference)?|billing_subscription|platform_invite_codes)'
REMOVED_COMPONENTS='(maple[-_]?proxy|legacy[-_]?tts[-_]?cleanup|updater[-_]?preferences|tauri[-_]?plugin[-_]?updater|mapleProxy|legacyTtsCleanup|updaterPreferences|MHYwEAYHKoZIzj0CAQYFK4EEACIDYgAE|(raw\.)?github(usercontent)?\.com/MaplePrivacyLabs)'
BRAND='(ConfideAI/confide|confide\.ai|ai\.confide|trymaple\.ai|maple\.ai)'
EMAIL='[A-Za-z][A-Za-z0-9._%+-]{2,}@([A-Za-z0-9-]+\.)+[A-Za-z]{2,}'

scan_content() {
    label=$1
    regex=$2
    mode=$3
    # Scan the index, not the working tree: pre-commit must inspect exactly what
    # is about to be committed, and CI checks the checked-out commit. -a scans
    # every tracked file including hidden and binary files; no file is silently
    # skipped. Scanner errors fail closed.
    out=$(git grep --cached -a -n -E -e "$regex" -- . 2>/dev/null)
    status=$?
    if [ "$status" -eq 1 ]; then
        return 0
    fi
    if [ "$status" -ne 0 ]; then
        printf 'ERROR: %s scan failed (git grep exit %s).\n' "$label" "$status" >&2
        exit 2
    fi

    while IFS= read -r hit; do
        [ -n "$hit" ] || continue
        file=${hit%%:*}
        rest=${hit#*:}
        line=${rest%%:*}
        text=${rest#*:}

        # This script defines the patterns; do not scan its own source.
        if [ "$file" = "scripts/check-boundaries.sh" ]; then
            continue
        fi

        case "$mode" in
            private-backend)
                # Legal attribution documents are allowed to name upstream
                # projects and licenses.
                if grep -Eq "$LEGAL_ALLOW" <<<"$file"; then
                    continue
                fi
                # Test fixtures and mock servers are not shipped endpoints or
                # production schema.
                if is_test_path "$file"; then
                    continue
                fi
                # Retained protocol constants are allowed, but never on a line
                # that also carries a private backend reference.
                if grep -Eq "$PROTOCOL_ALLOW" <<<"$text"; then
                    if ! grep -Eq "$PRIVATE_BACKEND" <<<"$text"; then
                        continue
                    fi
                fi
                # The operator-approved public origins may appear, but only as
                # exact host/token occurrences. Lookalikes, userinfo, ports,
                # and every other abhigya.ai reference remain violations.
                approved_text=$(printf '%s\n' "$text" | sed -E \
                    -e 's#(^|[^A-Za-z0-9._@:/-])(https|wss)://app\.cottage\.abhigya\.ai([^A-Za-z0-9._:-]|$)#\1\3#g' \
                    -e 's#(^|[^A-Za-z0-9._@:/-])https://cottage\.abhigya\.ai([^A-Za-z0-9._:-]|$)#\1\2#g' \
                    -e 's#(^|[^A-Za-z0-9._@:/-])applinks:app\.cottage\.abhigya\.ai([^A-Za-z0-9._:-]|$)#\1\2#g' \
                    -e 's#(^|[^A-Za-z0-9._@:/-])app\.cottage\.abhigya\.ai([^A-Za-z0-9._:-]|$)#\1\2#g')
                if ! grep -Eq "$PRIVATE_BACKEND" <<<"$approved_text"; then
                    continue
                fi
                ;;
            component)
                # Documentation may explain what was removed. The vendored SDK
                # carries an interoperability doc comment naming the removed
                # proxy; source comments there are documentation, not code.
                case "$file" in
                    *.md|*.mdx|NOTICE|LICENSE|docs/*)
                        continue
                        ;;
                esac
                if is_test_path "$file"; then
                    continue
                fi
                ;;
            brand)
                # Legal notices and retained protocol constants may name old
                # projects/origins for compatibility and attribution.
                if grep -Eq "$LEGAL_ALLOW" <<<"$file"; then
                    continue
                fi
                if grep -Eq "$PROTOCOL_ALLOW" <<<"$text"; then
                    continue
                fi
                ;;
            email)
                # Legal attribution, preserved vendored license comments, and
                # upstream project docs may carry copyright contact addresses.
                if grep -Eq "$LEGAL_ALLOW" <<<"$file"; then
                    continue
                fi
                case "$file" in
                    CODE_OF_CONDUCT.md|src/chat.css|src-tauri/patches/*)
                        continue
                        ;;
                esac
                if is_test_path "$file"; then
                    continue
                fi
                personal=0
                while IFS= read -r email; do
                    [ -n "$email" ] || continue
                    email_lc=$(printf '%s' "$email" | tr '[:upper:]' '[:lower:]')
                    case "$email_lc" in
                        *@example.com|*@example.test|*@example.org|*@example.net|*@example.invalid|*@localhost|*@invalid|*@cottage.ai)
                            continue
                            ;;
                    esac
                    # Credentials embedded in URLs are not contact addresses.
                    if grep -Eiq "[A-Za-z][A-Za-z0-9+.-]*://[^[:space:]\"'<>]*${email}" <<<"$text"; then
                        continue
                    fi
                    # An address embedded in a longer token (for example an
                    # icon filename such as 128x128@2x.png) is not an email.
                    embedded=0
                    for prefix in a b c d e f g h i j k l m n o p q r s t u v w x y z \
                        A B C D E F G H I J K L M N O P Q R S T U V W X Y Z \
                        0 1 2 3 4 5 6 7 8 9 . _ % + -; do
                        case "$text" in
                            *"${prefix}${email}"*)
                                embedded=1
                                break
                                ;;
                        esac
                    done
                    if [ "$embedded" -eq 1 ]; then
                        continue
                    fi
                    personal=1
                    break
                done < <(grep -Eo "$EMAIL" <<<"$text" || true)
                if [ "$personal" -eq 0 ]; then
                    continue
                fi
                ;;
        esac

        case "$mode" in
            secret)
                add_error "possible secret in '$file:$line'. Remove it, rotate the credential, and purge it from history. The matched value is redacted."
                ;;
            private-backend)
                add_error "private backend reference in '$file:$line'. Remove private endpoints, internal environment names, and backend schema names; use https://app.cottage.abhigya.ai or https://cottage.ai for Cottage origins. Match: $text"
                ;;
            component)
                add_error "removed component reference in '$file:$line'. Delete the code/config; only docs may describe the removal. Match: $text"
                ;;
            brand)
                add_error "old brand or upstream origin in '$file:$line'. Use Cottage names and origins; only legal notices and retained protocol constants may mention upstream identifiers. Match: $text"
                ;;
            email)
                add_error "personal email address in '$file:$line'. Use a Cottage project address or a test fixture; legal attribution and vendor notices are exempt. Match: $text"
                ;;
        esac
    done <<< "$out"
}

scan_content "secret" "$SECRETS" "secret"
scan_content "private backend" "$PRIVATE_BACKEND" "private-backend"
scan_content "removed component" "$REMOVED_COMPONENTS" "component"
scan_content "old brand or upstream origin" "$BRAND" "brand"
scan_content "personal email" "$EMAIL" "email"

# ---------------------------------------------------------------------------
# Result
# ---------------------------------------------------------------------------

if [ "$FAILURES" -ne 0 ]; then
    cat >&2 <<'EOF'

Boundary check FAILED.

How to fix:
  - Server, proxy, database, migration, and deployment code: keep only the
    open-source attested proxy under services/core-proxy/. It is intentionally
    public for reproducible image verification. Do not add any other server
    code in this repository or embed a local proxy in the client.
  - Secrets or signing material: remove the file, rotate the credential, and
    purge it from Git history. Deleting only the working-tree copy is not enough.
  - Private backend references: remove private endpoints, internal environment
    names, routes, headers, and backend schema names. Use the Cottage origins
    https://app.cottage.abhigya.ai / https://cottage.ai where an origin is needed.
    Protocol constants in AGENTS.md are exempt.
  - Removed components (upstream proxy, updater preferences, legacy TTS
    cleanup): remove the code/config. Documentation may describe the removal.
  - Environment files: commit .env.example only.
  - SQL: test fixtures only. Schema and migrations are outside the public
    client-and-proxy boundary.
  - Generated output: remove it from the index and keep it in .gitignore.

Do not weaken this script or add a broad allowlist exception to make CI pass.
EOF
    printf '\n%d boundary violation(s).\n' "$FAILURES" >&2
    exit 1
fi

printf 'Boundary check passed (%s tracked files).\n' "$TRACKED"
exit 0
