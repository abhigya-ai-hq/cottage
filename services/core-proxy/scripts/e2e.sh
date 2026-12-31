#!/usr/bin/env bash
#
# End-to-end check for the attested proxy.
#
# Starts the mock upstream, the core, and mock Kagi on loopback, then proves
# the good path and the failure paths over real HTTP using the reference
# protocol client:
#
#   client probe -> core -> mock upstream
#
# Every server binds port 0, so the script reads the real ports from the logs.
# Nothing is left running and nothing is written outside a temporary directory.
# Set E2E_KEEP=1 to keep the logs from a failing run.

set -euo pipefail

service_dir=$(cd "$(dirname "$0")/.." && pwd)
cd "$service_dir"

work=$(mktemp -d "${TMPDIR:-/tmp}/cottage-e2e.XXXXXX")
logs="$work/logs"
mkdir -p "$logs"
web_query_canary="canary-web-query-e2e-do-not-log"
web_url_canary="https://example.com/canary-open-url-e2e-do-not-log"
pids=()

step() { printf '\n== %s\n' "$1"; }
fail() {
    printf 'e2e FAILED: %s\n' "$1" >&2
    exit 1
}
pass() { printf 'ok: %s\n' "$1"; }

GO=$(command -v go) || fail "go is not on PATH: install Go 1.27 or set PATH"

cleanup() {
    for pid in "${pids[@]:-}"; do
        if [ -n "${pid:-}" ]; then
            kill "$pid" 2>/dev/null || true
        fi
    done
    for pid in "${pids[@]:-}"; do
        if [ -n "${pid:-}" ]; then
            wait "$pid" 2>/dev/null || true
        fi
    done
    if [ -n "${E2E_KEEP:-}" ]; then
        printf 'e2e logs kept in %s\n' "$work" >&2
    else
        rm -rf "$work"
    fi
}
trap cleanup EXIT

json_listen_port() {
    # Extract the port from the line for a specific event. The event name must
    # be part of the match so listeners cannot be confused.
    grep "\"msg\":\"$2\"" "$1" 2>/dev/null \
        | head -1 \
        | grep -o '"listen":"[^"]*"' \
        | cut -d'"' -f4 \
        | sed 's/.*://'
}

wait_for_json_port() {
    label=$1
    file=$2
    event=$3
    for _ in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20 21 22 23 24 25 26 27 28 29 30 31 32 33 34 35 36 37 38 39 40; do
        port=$(json_listen_port "$file" "$event")
        if [ -n "$port" ]; then
            printf '%s' "$port"
            return 0
        fi
        sleep 0.1
    done
    fail "$label did not start: $(cat "$file" 2>/dev/null || true)"
}

wait_for_health() {
    url=$1
    for _ in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20 21 22 23 24 25 26 27 28 29 30; do
        if curl -sf "$url/healthz" >/dev/null 2>&1; then
            return 0
        fi
        sleep 0.1
    done
    fail "$url never became healthy"
}

upstream_requests() {
    curl -sS "http://127.0.0.1:$1/stats" | sed -n 's/.*"requests":\([0-9]*\).*/\1/p'
}

# probe <route> <body-file> <out-file> <head-file> [token] [measurement]
probe() {
    "$work/probe" \
        --core "http://127.0.0.1:$core_port" \
        --root "$DEV_ROOT_PUBLIC" \
        --token "${5:-$token}" \
        --measurement "${6:-dev-measurement-v1}" \
        --route "$1" \
        --body-file "$2" \
        --head "$4" \
        --out "$3"
}

step "build"
"$GO" build -o "$work/core" ./core/cmd/core
"$GO" build -o "$work/mock-upstream" ./mocks/cmd/mock-upstream
"$GO" build -o "$work/mock-kagi" ./mocks/cmd/mock-kagi
"$GO" build -o "$work/mint-token" ./mocks/cmd/mint-token
"$GO" build -o "$work/gen-keys" ./mocks/cmd/gen-keys
"$GO" build -o "$work/replay" ./mocks/cmd/replay
"$GO" build -o "$work/probe" ./mocks/cmd/probe

step "keys"
eval "$("$work/gen-keys" --format shell)"
[ -n "${DEV_ROOT_SEED:-}" ] || fail "gen-keys produced no dev root"
now=$(date +%s)
token=$("$work/mint-token" --seed "$ENTITLEMENT_SEED" --exp "$((now + 3600))")
expired_token=$("$work/mint-token" --seed "$ENTITLEMENT_SEED" --exp 1000000000)
[ -n "$token" ] || fail "mint-token produced no token"

step "start upstream, mock Kagi, and core"
kagi_key="test-kagi-key-e2e-do-not-log"
"$work/mock-upstream" -listen 127.0.0.1:0 >"$logs/upstream.log" 2>&1 &
pids+=("$!")
upstream_port=$(wait_for_json_port "mock upstream" "$logs/upstream.log" mock_upstream_started)

"$work/mock-kagi" -listen 127.0.0.1:0 >"$logs/mock-kagi.log" 2>&1 &
pids+=("$!")
kagi_port=$(wait_for_json_port "mock Kagi" "$logs/mock-kagi.log" mock_kagi_started)

COTTAGE_LISTEN=127.0.0.1:0 \
    KAGI_API_KEY="$kagi_key" \
    COTTAGE_KAGI_BASE_URL="http://127.0.0.1:$kagi_port/api/v1" \
    COTTAGE_DEV_ROOT_PRIVATE_KEY="$DEV_ROOT_SEED" \
    COTTAGE_ENTITLEMENT_PUBLIC_KEY="$ENTITLEMENT_PUBLIC" \
    COTTAGE_UPSTREAM_URL="http://127.0.0.1:$upstream_port/v1/chat/completions" \
    "$work/core" >"$logs/core.log" 2>&1 &
core_pid=$!
pids+=("$core_pid")
core_port=$(wait_for_json_port "core" "$logs/core.log" core_started)
pass "all three processes are up (core $core_port, upstream $upstream_port, mock Kagi $kagi_port)"

step "binary --healthcheck probes local /healthz without secrets"
env -i COTTAGE_LISTEN="127.0.0.1:$core_port" "$work/core" --healthcheck \
    || fail "core --healthcheck failed against a healthy core"
if env -i COTTAGE_LISTEN="127.0.0.1:0" "$work/core" --healthcheck >/dev/null 2>&1; then
    fail "core --healthcheck succeeded against a closed port"
fi
pass "core healthcheck passes when healthy and fails when closed"

step "streaming chat completes"
canary="canary-prompt-e2e-do-not-log"
printf '%s' "{\"model\":\"confide-core-v1\",\"stream\":true,\"messages\":[{\"role\":\"user\",\"content\":\"$canary\"}]}" >"$work/request.json"
probe chat "$work/request.json" "$work/stream.txt" "$work/stream.head"
grep -q '"status":200' "$work/stream.head" || fail "streaming chat head is not 200: $(cat "$work/stream.head")"
grep -q '"content-type":"text/event-stream"' "$work/stream.head" || fail "streaming chat head lost text/event-stream: $(cat "$work/stream.head")"
grep -q 'data: \[DONE\]' "$work/stream.txt" || fail "the stream has no [DONE] terminator: $(cat "$work/stream.txt")"
grep -q '"content":"hello"' "$work/stream.txt" || fail "the stream is missing the upstream content: $(cat "$work/stream.txt")"
pass "the client received SSE with [DONE]"

step "the upstream received the request body byte for byte"
curl -sS "http://127.0.0.1:$upstream_port/stats/body?path=%2Fv1%2Fchat%2Fcompletions" >"$work/forwarded.json"
cmp -s "$work/request.json" "$work/forwarded.json" || fail "the forwarded body differs from the request object: $(cat "$work/forwarded.json")"
pass "the sealed body reached the upstream unchanged"

step "chat carries the model and chat-only upstream hints"
chat_headers=$(curl -sS "http://127.0.0.1:$upstream_port/stats/headers?path=%2Fv1%2Fchat%2Fcompletions")
printf '%s' "$chat_headers" >"$work/chat-headers.json"
grep -q '"X-Tinfoil-Model":\["confide-core-v1"\]' "$work/chat-headers.json" || fail "chat model hint missing: $chat_headers"
grep -q '"X-Tinfoil-Max-Output-Tokens":\["1024"\]' "$work/chat-headers.json" || fail "chat max-output hint missing: $chat_headers"
grep -q '"X-Tinfoil-Completion-Count":\["1"\]' "$work/chat-headers.json" || fail "chat completion-count hint missing: $chat_headers"
grep -q '"X-Tinfoil-Request-Usage-Metrics":\["true"\]' "$work/chat-headers.json" || fail "chat usage-request hint missing: $chat_headers"
grep -q '"Accept-Encoding":\["identity"\]' "$work/chat-headers.json" || fail "transport compression was not disabled: $chat_headers"
pass "chat hints and identity encoding reached the upstream"

step "non-streaming chat returns JSON"
printf '%s' '{"model":"confide-core-v1","stream":false,"messages":[{"role":"user","content":"nonstream-check"}]}' >"$work/nonstream.json"
probe chat "$work/nonstream.json" "$work/nonstream.out" "$work/nonstream.head"
grep -q '"status":200' "$work/nonstream.head" || fail "non-streaming chat head is not 200: $(cat "$work/nonstream.head")"
grep -q '"content-type":"application/json"' "$work/nonstream.head" || fail "non-streaming chat was not JSON: $(cat "$work/nonstream.head")"
grep -q '"object":"chat.completion"' "$work/nonstream.out" || fail "non-streaming chat body is not a completion: $(cat "$work/nonstream.out")"
grep -q '"content":"hello"' "$work/nonstream.out" || fail "non-streaming chat is missing the answer: $(cat "$work/nonstream.out")"
pass "non-streaming chat completed as JSON"

step "sealed POST models returns the rich catalog"
printf '%s' '{}' >"$work/models-request.json"
probe models "$work/models-request.json" "$work/models.json" "$work/models.head"
grep -q '"status":200' "$work/models.head" || fail "models head is not 200: $(cat "$work/models.head")"
grep -q '"content-type":"application/json"' "$work/models.head" || fail "models response was not JSON: $(cat "$work/models.head")"
grep -q '"object":"list"' "$work/models.json" || fail "models response is not a list: $(cat "$work/models.json")"
for model in confide-core-v1 voxtral-tts gpt-oss-120b; do
    grep -q "\"id\":\"$model\"" "$work/models.json" || fail "models catalog is missing $model: $(cat "$work/models.json")"
done
models_headers=$(curl -sS "http://127.0.0.1:$upstream_port/stats/headers?path=%2Fv1%2Fmodels")
if grep -qi 'X-Tinfoil-\(Max-Output-Tokens\|Completion-Count\|Request-Usage-Metrics\)' <<<"$models_headers"; then
    fail "models route received chat-only hints: $models_headers"
fi
if grep -q '"X-Tinfoil-Model"' <<<"$models_headers"; then
    fail "models route received a model hint without a model field: $models_headers"
fi
pass "POST models returned the catalog without chat-only hints"

step "sealed speech returns binary WAV"
printf '%s' '{"model":"voxtral-tts","input":"say hello","response_format":"wav"}' >"$work/speech.json"
probe speech "$work/speech.json" "$work/speech.wav" "$work/speech.head"
grep -q '"status":200' "$work/speech.head" || fail "speech head is not 200: $(cat "$work/speech.head")"
grep -q '"content-type":"audio/wav"' "$work/speech.head" || fail "speech was not audio/wav: $(cat "$work/speech.head")"
[ "$(head -c 4 "$work/speech.wav")" = "RIFF" ] || fail "speech body does not start with RIFF"
[ "$(dd if="$work/speech.wav" bs=1 skip=8 count=4 2>/dev/null)" = "WAVE" ] || fail "speech body is not WAVE"
[ "$(wc -c <"$work/speech.wav" | tr -d ' ')" -gt 44 ] || fail "speech body is only a header"
[ "$(od -An -tu1 -j 44 -N 2 "$work/speech.wav" | tr -s ' ' | sed 's/^ //;s/ $//')" = "248 255" ] || fail "speech body contains no binary samples"
speech_headers=$(curl -sS "http://127.0.0.1:$upstream_port/stats/headers?path=%2Fv1%2Faudio%2Fspeech")
grep -q '"X-Tinfoil-Model":\["voxtral-tts"\]' <<<"$speech_headers" || fail "speech model hint missing: $speech_headers"
if grep -qi 'X-Tinfoil-\(Max-Output-Tokens\|Completion-Count\|Request-Usage-Metrics\)' <<<"$speech_headers"; then
    fail "speech route received chat-only hints: $speech_headers"
fi
pass "speech streamed unchanged binary WAV with only the model hint"

step "sealed web search returns plain JSON results"
printf '%s' "{\"version\":1,\"query\":\"$web_query_canary\",\"limit\":2}" >"$work/web-search.json"
probe web_search "$work/web-search.json" "$work/web-search.out" "$work/web-search.head"
grep -q '"status":200' "$work/web-search.head" || fail "web search head is not 200: $(cat "$work/web-search.head")"
grep -q '"content-type":"application/json"' "$work/web-search.head" \
    || fail "web search was not JSON: $(cat "$work/web-search.head")"
grep -q '"version":1' "$work/web-search.out" || fail "web search body is missing version: $(cat "$work/web-search.out")"
grep -q '"url":"https://example.com/"' "$work/web-search.out" \
    || fail "web search did not return the mock result: $(cat "$work/web-search.out")"
grep -q '"Example Domain"' "$work/web-search.out" \
    || fail "web search result title is missing: $(cat "$work/web-search.out")"
pass "web search returned normalized JSON from the mock Kagi provider"

step "sealed web open returns plain JSON page content"
printf '%s' "{\"version\":1,\"url\":\"$web_url_canary\"}" >"$work/web-open.json"
probe web_open "$work/web-open.json" "$work/web-open.out" "$work/web-open.head"
grep -q '"status":200' "$work/web-open.head" || fail "web open head is not 200: $(cat "$work/web-open.head")"
grep -q '"content-type":"application/json"' "$work/web-open.head" \
    || fail "web open was not JSON: $(cat "$work/web-open.head")"
grep -q '"url":"https://example.com/canary-open-url-e2e-do-not-log"' "$work/web-open.out" \
    || fail "web open did not return the opened URL: $(cat "$work/web-open.out")"
grep -q '"truncated":false' "$work/web-open.out" \
    || fail "web open did not return truncation state: $(cat "$work/web-open.out")"
grep -q 'Deterministic mock content' "$work/web-open.out" \
    || fail "web open did not return mock page content: $(cat "$work/web-open.out")"
pass "web open returned the normalized URL and page content as JSON"

step "web open rejects invalid and private URLs with fixed errors"
for bad_url in "https://127.0.0.1/secret-path-canary" "http://example.com/plain-http-canary"; do
    printf '{"version":1,"url":"%s"}' "$bad_url" >"$work/web-bad-url.json"
    probe web_open "$work/web-bad-url.json" "$work/web-bad-url.out" "$work/web-bad-url.head"
    [ ! -e "$work/web-bad-url.head" ] || fail "invalid URL returned a response head"
    grep -q '"code":"bad_request"' "$work/web-bad-url.out" \
        || fail "invalid URL did not map to a fixed bad_request error: $(cat "$work/web-bad-url.out")"
    grep -q '"status":400' "$work/web-bad-url.out" \
        || fail "invalid URL did not carry status 400: $(cat "$work/web-bad-url.out")"
    if grep -q -e "$bad_url" -e "secret-path-canary" -e "plain-http-canary" "$work/web-bad-url.out"; then
        fail "the invalid URL error echoed the URL: $(cat "$work/web-bad-url.out")"
    fi
done
pass "invalid and private URLs are sealed bad_request errors with no echoed URL"

step "oversized web inputs are refused by the core"
oversized=$(head -c 9000 /dev/zero | tr '\0' 'a')
printf '{"version":1,"query":"%s"}' "$oversized" >"$work/web-search-oversize.json"
probe web_search "$work/web-search-oversize.json" "$work/web-search-oversize.out" "$work/web-search-oversize.head"
grep -q '"code":"payload_too_large"' "$work/web-search-oversize.out" \
    || fail "oversized web search error shape is wrong: $(cat "$work/web-search-oversize.out")"
if grep -q 'aaaa' "$work/web-search-oversize.out"; then
    fail "oversized web search error echoed the body"
fi
oversized=$(head -c 5000 /dev/zero | tr '\0' 'a')
printf '{"version":1,"url":"https://example.com/%s"}' "$oversized" >"$work/web-open-oversize.json"
probe web_open "$work/web-open-oversize.json" "$work/web-open-oversize.out" "$work/web-open-oversize.head"
grep -q '"code":"payload_too_large"' "$work/web-open-oversize.out" \
    || fail "oversized web open error shape is wrong: $(cat "$work/web-open-oversize.out")"
pass "8 KiB search and 4 KiB open caps return fixed payload_too_large errors"

step "upstream 429 status, Retry-After, usage header, and body pass through"
curl -sf -X POST "http://127.0.0.1:$upstream_port/config" \
    -H 'Content-Type: application/json' \
    --data-binary '{"status":429,"retry_after":"7","usage_metrics":"prompt_tokens=3,completion_tokens=1"}' >/dev/null
probe chat "$work/nonstream.json" "$work/error.body" "$work/error.head"
grep -q '"status":429' "$work/error.head" || fail "upstream 429 did not stay 429: $(cat "$work/error.head")"
grep -q '"content-type":"application/json"' "$work/error.head" || fail "429 lost its content type: $(cat "$work/error.head")"
grep -q '"retry-after":"7"' "$work/error.head" || fail "429 lost Retry-After: $(cat "$work/error.head")"
grep -q '"x-tinfoil-usage-metrics":"prompt_tokens=3,completion_tokens=1"' "$work/error.head" || fail "429 lost usage header: $(cat "$work/error.head")"
grep -q '"message":"mock upstream error"' "$work/error.body" || fail "429 body was not passed through: $(cat "$work/error.body")"
pass "non-2xx status, headers, and body reached the client"

step "usage header is visible on a successful response and in logs"
curl -sf -X POST "http://127.0.0.1:$upstream_port/config" \
    -H 'Content-Type: application/json' \
    --data-binary '{"status":200,"retry_after":"","usage_metrics":"prompt_tokens=3,completion_tokens=1"}' >/dev/null
probe chat "$work/nonstream.json" "$work/usage.out" "$work/usage.head"
grep -q '"status":200' "$work/usage.head" || fail "usage check head is not 200: $(cat "$work/usage.head")"
grep -q '"x-tinfoil-usage-metrics":"prompt_tokens=3,completion_tokens=1"' "$work/usage.head" || fail "success lost usage header: $(cat "$work/usage.head")"
grep -q '"usage_header":"completion_tokens=1,prompt_tokens=3"' "$logs/core.log" || fail "core log is missing sanitized usage: $(tail -5 "$logs/core.log")"
pass "usage header is visible to the client and sanitized in the core log"

step "both replay rules are refused"
"$work/replay" --core "http://127.0.0.1:$core_port" --root "$DEV_ROOT_PUBLIC" --token "$token" >"$work/replay.txt" 2>&1 \
    || fail "the replay probe failed to run: $(cat "$work/replay.txt")"
grep -q 'attempt 1: streamed' "$work/replay.txt" || fail "the first attempt did not stream: $(cat "$work/replay.txt")"
grep -q 'request-id replay: {"version":1,"error":{"code":"replayed"' "$work/replay.txt" \
    || fail "a repeated request id in a fresh session was not refused: $(cat "$work/replay.txt")"
grep -q 'enc reuse: {"version":1,"error":{"code":"replayed"' "$work/replay.txt" \
    || fail "a reused enc was not refused: $(cat "$work/replay.txt")"
pass "the request-id replay and the reused enc were both refused"

step "an invalid token is refused without an upstream call"
before=$(upstream_requests "$upstream_port")
probe chat "$work/request.json" "$work/denied.json" "$work/denied.head" "$expired_token"
[ ! -e "$work/denied.head" ] || fail "an expired token returned a response head"
grep -q '"code":"unauthorized"' "$work/denied.json" || fail "the denial was not unauthorized: $(cat "$work/denied.json")"
grep -q '"status":401' "$work/denied.json" || fail "the denial did not carry status 401: $(cat "$work/denied.json")"
after=$(upstream_requests "$upstream_port")
[ "$before" = "$after" ] || fail "the upstream was called for a denied request ($before -> $after)"
pass "the denial is sealed as unauthorized and never reached the upstream"

step "a wrong measurement fails closed"
kill "$core_pid" 2>/dev/null || true
wait "$core_pid" 2>/dev/null || true
COTTAGE_LISTEN="127.0.0.1:$core_port" \
    COTTAGE_DEV_MEASUREMENT="rogue-measurement" \
    COTTAGE_DEV_ROOT_PRIVATE_KEY="$DEV_ROOT_SEED" \
    COTTAGE_ENTITLEMENT_PUBLIC_KEY="$ENTITLEMENT_PUBLIC" \
    COTTAGE_UPSTREAM_URL="http://127.0.0.1:$upstream_port/v1/chat/completions" \
    "$work/core" >"$logs/core-rogue.log" 2>&1 &
rogue_pid=$!
pids+=("$rogue_pid")
wait_for_health "http://127.0.0.1:$core_port"
before=$(upstream_requests "$upstream_port")
if probe chat "$work/request.json" "$work/rogue.json" "$work/rogue.head" "$token" "dev-measurement-v1" >"$work/rogue.err" 2>&1; then
    fail "a document with the wrong measurement was accepted"
fi
[ ! -e "$work/rogue.head" ] || fail "a wrong measurement returned a response head"
after=$(upstream_requests "$upstream_port")
[ "$before" = "$after" ] || fail "the upstream was called after a failed attestation"
pass "a document with the wrong measurement is rejected before sealing"

step "a core without KAGI_API_KEY answers web requests with web_unavailable"
kill "$rogue_pid" 2>/dev/null || true
wait "$rogue_pid" 2>/dev/null || true
COTTAGE_LISTEN="127.0.0.1:$core_port" \
    COTTAGE_DEV_ROOT_PRIVATE_KEY="$DEV_ROOT_SEED" \
    COTTAGE_ENTITLEMENT_PUBLIC_KEY="$ENTITLEMENT_PUBLIC" \
    COTTAGE_UPSTREAM_URL="http://127.0.0.1:$upstream_port/v1/chat/completions" \
    "$work/core" >"$logs/core-missing-kagi.log" 2>&1 &
pids+=("$!")
wait_for_health "http://127.0.0.1:$core_port"
probe web_search "$work/web-search.json" "$work/web-missing-key.out" "$work/web-missing-key.head"
grep -q '"code":"web_unavailable"' "$work/web-missing-key.out" \
    || fail "missing KAGI_API_KEY did not map to web_unavailable: $(cat "$work/web-missing-key.out")"
grep -q '"status":503' "$work/web-missing-key.out" \
    || fail "missing KAGI_API_KEY did not carry status 503: $(cat "$work/web-missing-key.out")"
if grep -q -- "$web_query_canary" "$work/web-missing-key.out"; then
    fail "the missing-key error echoed the query: $(cat "$work/web-missing-key.out")"
fi
pass "a missing KAGI_API_KEY yields a fixed sealed web_unavailable error"

step "logs carry no prompt, token, web payload, or provider key"
for secret in \
    "$canary" \
    "$token" \
    "$web_query_canary" \
    "$web_url_canary" \
    "$kagi_key" \
    "Deterministic mock" \
    "secret-path-canary" \
    "plain-http-canary"; do
    if grep -q -- "$secret" "$logs"/*.log; then
        fail "a sensitive value appears in a log: $(grep -l -- "$secret" "$logs"/*.log)"
    fi
done
pass "no prompt, token, web query, URL, content, provider key, or body in any log"

printf '\ne2e passed\n'
