#!/usr/bin/env bash
#
# End-to-end check for the attested proxy.
#
# Starts the mock upstream, the core, the gateway, and the local proxy on
# loopback, then proves the good path and the failure paths over real HTTP:
#
#   client -> local proxy -> gateway -> core -> mock upstream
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
CARGO=$(command -v cargo) || fail "cargo is not on PATH: install Rust or set PATH"
export CARGO_TERM_COLOR="${CARGO_TERM_COLOR:-never}"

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
    # Extract the port from the line for a specific event. The gateway logs two
    # listeners (HTTP and metrics), so the event name must be part of the match.
    grep "\"msg\":\"$2\"" "$1" 2>/dev/null \
        | head -1 \
        | grep -o '"listen":"[^"]*"' \
        | cut -d'"' -f4 \
        | sed 's/.*://'
}

key_value_port() {
    # Extract the port from the local proxy's key=value log line.
    grep -o 'listen=[0-9.]*:[0-9]*' "$1" 2>/dev/null | head -1 | sed 's/.*://'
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

wait_for_key_value_port() {
    label=$1
    file=$2
    for _ in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20 21 22 23 24 25 26 27 28 29 30 31 32 33 34 35 36 37 38 39 40; do
        port=$(key_value_port "$file")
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

step "build"
"$GO" build -o "$work/core" ./core/cmd/core
"$GO" build -o "$work/gateway" ./gateway/cmd/gateway
"$GO" build -o "$work/mock-upstream" ./mocks/cmd/mock-upstream
"$GO" build -o "$work/mock-kagi" ./mocks/cmd/mock-kagi
"$GO" build -o "$work/mint-token" ./mocks/cmd/mint-token
"$GO" build -o "$work/gen-keys" ./mocks/cmd/gen-keys
"$GO" build -o "$work/replay" ./mocks/cmd/replay
"$CARGO" build --locked -p cottage-local-proxy --quiet
proxy_bin="$service_dir/target/debug/cottage-local-proxy"
[ -x "$proxy_bin" ] || fail "the local proxy binary is missing at $proxy_bin"

step "keys"
eval "$("$work/gen-keys" --format shell)"
[ -n "${DEV_ROOT_SEED:-}" ] || fail "gen-keys produced no dev root"
now=$(date +%s)
token=$("$work/mint-token" --seed "$ENTITLEMENT_SEED" --exp "$((now + 3600))")
expired_token=$("$work/mint-token" --seed "$ENTITLEMENT_SEED" --exp 1000000000)
[ -n "$token" ] || fail "mint-token produced no token"

step "start upstream, mock Kagi, core, gateway, proxy"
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

CORE_URL="http://127.0.0.1:$core_port" \
    COTTAGE_LISTEN=127.0.0.1:0 \
    COTTAGE_METRICS_LISTEN=127.0.0.1:0 \
    "$work/gateway" >"$logs/gateway.log" 2>&1 &
pids+=("$!")
gateway_port=$(wait_for_json_port "gateway" "$logs/gateway.log" gateway_started)

COTTAGE_LISTEN=127.0.0.1:0 \
    COTTAGE_CORE_URL="http://127.0.0.1:$gateway_port" \
    COTTAGE_DEV_ROOT="$DEV_ROOT_PUBLIC" \
    COTTAGE_TOKEN="$token" \
    "$proxy_bin" >"$logs/proxy.log" 2>&1 &
pids+=("$!")
proxy_port=$(wait_for_key_value_port "local proxy" "$logs/proxy.log")
wait_for_health "http://127.0.0.1:$proxy_port"
pass "all five processes are up (proxy $proxy_port, gateway $gateway_port, core $core_port, upstream $upstream_port, mock Kagi $kagi_port)"

step "binary --healthcheck probes local /healthz without secrets"
env -i COTTAGE_LISTEN="127.0.0.1:$core_port" "$work/core" --healthcheck \
    || fail "core --healthcheck failed against a healthy core"
env -i COTTAGE_LISTEN="127.0.0.1:$gateway_port" "$work/gateway" --healthcheck \
    || fail "gateway --healthcheck failed against a healthy gateway"
env -i COTTAGE_LISTEN="127.0.0.1:$proxy_port" "$proxy_bin" --healthcheck \
    || fail "local proxy --healthcheck failed against a healthy proxy"
for probe in core gateway proxy; do
    case "$probe" in
        core) probe_bin="$work/core" ;;
        gateway) probe_bin="$work/gateway" ;;
        proxy) probe_bin="$proxy_bin" ;;
    esac
    if env -i COTTAGE_LISTEN="127.0.0.1:0" "$probe_bin" --healthcheck >/dev/null 2>&1; then
        fail "$probe --healthcheck succeeded against a closed port"
    fi
done
pass "core, gateway, and local proxy healthchecks pass when healthy and fail when closed"

step "streaming chat completes"
canary="canary-prompt-e2e-do-not-log"
cat >"$work/request.json" <<JSON
{"model":"confide-core-v1","stream":true,"messages":[{"role":"user","content":"$canary"}]}
JSON
curl -sS -N -X POST "http://127.0.0.1:$proxy_port/v1/chat/completions" \
    -H 'Content-Type: application/json' \
    --data-binary @"$work/request.json" >"$work/stream.txt"
grep -q 'data: \[DONE\]' "$work/stream.txt" || fail "the stream has no [DONE] terminator: $(cat "$work/stream.txt")"
grep -q '"content":"hello"' "$work/stream.txt" || fail "the stream is missing the upstream content: $(cat "$work/stream.txt")"
pass "the client received OpenAI SSE with [DONE]"

step "the upstream received the request body byte for byte"
# The request file ends with a newline. That newline is outside the JSON object,
# so the proxy trims it and the object itself must arrive unchanged.
body=$(cat "$work/request.json")
printf '%s' "$body" >"$work/expected.json"
curl -sS "http://127.0.0.1:$upstream_port/stats/body?path=%2Fv1%2Fchat%2Fcompletions" >"$work/forwarded.json"
cmp -s "$work/expected.json" "$work/forwarded.json" || fail "the forwarded body differs from the request object: $(cat "$work/forwarded.json")"
pass "the object is identical, and the trailing newline was trimmed as specified"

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
cat >"$work/nonstream.json" <<JSON
{"model":"confide-core-v1","stream":false,"messages":[{"role":"user","content":"nonstream-check"}]}
JSON
status=$(curl -sS -D "$work/nonstream.headers" -o "$work/nonstream.out" -w '%{http_code}' -X POST \
    "http://127.0.0.1:$proxy_port/v1/chat/completions" \
    -H 'Content-Type: application/json' \
    --data-binary @"$work/nonstream.json")
[ "$status" = "200" ] || fail "non-streaming chat returned $status: $(cat "$work/nonstream.out")"
grep -qi '^content-type: application/json' "$work/nonstream.headers" || fail "non-streaming chat was not JSON: $(cat "$work/nonstream.headers")"
grep -q '"object":"chat.completion"' "$work/nonstream.out" || fail "non-streaming chat body is not a completion: $(cat "$work/nonstream.out")"
grep -q '"content":"hello"' "$work/nonstream.out" || fail "non-streaming chat is missing the answer: $(cat "$work/nonstream.out")"
pass "non-streaming chat completed as JSON"

step "sealed POST models returns the rich catalog"
status=$(curl -sS -D "$work/models.headers" -o "$work/models.json" -w '%{http_code}' -X POST \
    "http://127.0.0.1:$proxy_port/v1/models" \
    -H 'Content-Type: application/json' \
    --data-binary '{}')
[ "$status" = "200" ] || fail "POST models returned $status: $(cat "$work/models.json")"
grep -qi '^content-type: application/json' "$work/models.headers" || fail "models response was not JSON: $(cat "$work/models.headers")"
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
cat >"$work/speech.json" <<'JSON'
{"model":"voxtral-tts","input":"say hello","response_format":"wav"}
JSON
status=$(curl -sS -D "$work/speech.headers" -o "$work/speech.wav" -w '%{http_code}' -X POST \
    "http://127.0.0.1:$proxy_port/v1/audio/speech" \
    -H 'Content-Type: application/json' \
    --data-binary @"$work/speech.json")
[ "$status" = "200" ] || fail "speech returned $status: $(cat "$work/speech.wav")"
grep -qi '^content-type: audio/wav' "$work/speech.headers" || fail "speech was not audio/wav: $(cat "$work/speech.headers")"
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
cat >"$work/web-search.json" <<JSON
{"version":1,"query":"$web_query_canary","limit":2}
JSON
status=$(curl -sS -D "$work/web-search.headers" -o "$work/web-search.out" -w '%{http_code}' -X POST \
    "http://127.0.0.1:$proxy_port/v1/tools/web/search" \
    -H 'Content-Type: application/json' \
    --data-binary @"$work/web-search.json")
[ "$status" = "200" ] || fail "web search returned $status: $(cat "$work/web-search.out")"
grep -qi '^content-type: application/json' "$work/web-search.headers" \
    || fail "web search was not JSON: $(cat "$work/web-search.headers")"
grep -qi '^cache-control: no-store' "$work/web-search.headers" \
    || fail "web search is missing Cache-Control: no-store: $(cat "$work/web-search.headers")"
if grep -qi '^x-accel-buffering' "$work/web-search.headers"; then
    fail "web search exposed a streaming header: $(cat "$work/web-search.headers")"
fi
grep -q '"version":1' "$work/web-search.out" || fail "web search body is missing version: $(cat "$work/web-search.out")"
grep -q '"url":"https://example.com/"' "$work/web-search.out" \
    || fail "web search did not return the mock result: $(cat "$work/web-search.out")"
grep -q '"Example Domain"' "$work/web-search.out" \
    || fail "web search result title is missing: $(cat "$work/web-search.out")"
pass "web search returned normalized JSON from the mock Kagi provider"

step "sealed web open returns plain JSON page content"
cat >"$work/web-open.json" <<JSON
{"version":1,"url":"$web_url_canary"}
JSON
status=$(curl -sS -D "$work/web-open.headers" -o "$work/web-open.out" -w '%{http_code}' -X POST \
    "http://127.0.0.1:$proxy_port/v1/tools/web/open" \
    -H 'Content-Type: application/json' \
    --data-binary @"$work/web-open.json")
[ "$status" = "200" ] || fail "web open returned $status: $(cat "$work/web-open.out")"
grep -qi '^content-type: application/json' "$work/web-open.headers" \
    || fail "web open was not JSON: $(cat "$work/web-open.headers")"
if grep -qi '^x-accel-buffering' "$work/web-open.headers"; then
    fail "web open exposed a streaming header: $(cat "$work/web-open.headers")"
fi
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
    status=$(curl -sS -o "$work/web-bad-url.out" -w '%{http_code}' -X POST \
        "http://127.0.0.1:$proxy_port/v1/tools/web/open" \
        -H 'Content-Type: application/json' \
        --data-binary @"$work/web-bad-url.json")
    [ "$status" = "400" ] || fail "invalid URL $bad_url returned $status: $(cat "$work/web-bad-url.out")"
    grep -q '"code":"invalid_request_error"' "$work/web-bad-url.out" \
        || fail "invalid URL did not map to a fixed bad_request error: $(cat "$work/web-bad-url.out")"
    if grep -q -e "$bad_url" -e "secret-path-canary" -e "plain-http-canary" "$work/web-bad-url.out"; then
        fail "the invalid URL error echoed the URL: $(cat "$work/web-bad-url.out")"
    fi
done
pass "invalid and private URLs are sealed bad_request errors with no echoed URL"

step "oversized web inputs are refused by the local proxy"
oversized=$(head -c 9000 /dev/zero | tr '\0' 'a')
printf '{"version":1,"query":"%s"}' "$oversized" >"$work/web-search-oversize.json"
status=$(curl -sS -o "$work/web-search-oversize.out" -w '%{http_code}' -X POST \
    "http://127.0.0.1:$proxy_port/v1/tools/web/search" \
    -H 'Content-Type: application/json' \
    --data-binary @"$work/web-search-oversize.json")
[ "$status" = "413" ] || fail "oversized web search returned $status: $(cat "$work/web-search-oversize.out")"
grep -q '"code":"payload_too_large"' "$work/web-search-oversize.out" \
    || fail "oversized web search error shape is wrong: $(cat "$work/web-search-oversize.out")"
if grep -q 'aaaa' "$work/web-search-oversize.out"; then
    fail "oversized web search error echoed the body"
fi
oversized=$(head -c 5000 /dev/zero | tr '\0' 'a')
printf '{"version":1,"url":"https://example.com/%s"}' "$oversized" >"$work/web-open-oversize.json"
status=$(curl -sS -o "$work/web-open-oversize.out" -w '%{http_code}' -X POST \
    "http://127.0.0.1:$proxy_port/v1/tools/web/open" \
    -H 'Content-Type: application/json' \
    --data-binary @"$work/web-open-oversize.json")
[ "$status" = "413" ] || fail "oversized web open returned $status: $(cat "$work/web-open-oversize.out")"
grep -q '"code":"payload_too_large"' "$work/web-open-oversize.out" \
    || fail "oversized web open error shape is wrong: $(cat "$work/web-open-oversize.out")"
pass "8 KiB search and 4 KiB open caps return fixed 413 errors"

step "upstream 429 status, Retry-After, usage header, and body pass through"
curl -sf -X POST "http://127.0.0.1:$upstream_port/config" \
    -H 'Content-Type: application/json' \
    --data-binary '{"status":429,"retry_after":"7","usage_metrics":"prompt_tokens=3,completion_tokens=1"}' >/dev/null
status=$(curl -sS -D "$work/error.headers" -o "$work/error.body" -w '%{http_code}' -X POST \
    "http://127.0.0.1:$proxy_port/v1/chat/completions" \
    -H 'Content-Type: application/json' \
    --data-binary @"$work/nonstream.json")
[ "$status" = "429" ] || fail "upstream 429 became $status: $(cat "$work/error.body")"
grep -qi '^content-type: application/json' "$work/error.headers" || fail "429 lost its content type: $(cat "$work/error.headers")"
grep -qi '^retry-after: 7' "$work/error.headers" || fail "429 lost Retry-After: $(cat "$work/error.headers")"
grep -qi '^x-tinfoil-usage-metrics: prompt_tokens=3,completion_tokens=1' "$work/error.headers" || fail "429 lost usage header: $(cat "$work/error.headers")"
grep -qi '^cache-control: no-store' "$work/error.headers" || fail "response is missing Cache-Control: no-store"
grep -q '"message":"mock upstream error"' "$work/error.body" || fail "429 body was not passed through: $(cat "$work/error.body")"
pass "non-2xx status, headers, and body reached the client"

step "usage header is visible on a successful response and in logs"
curl -sf -X POST "http://127.0.0.1:$upstream_port/config" \
    -H 'Content-Type: application/json' \
    --data-binary '{"status":200,"retry_after":"","usage_metrics":"prompt_tokens=3,completion_tokens=1"}' >/dev/null
status=$(curl -sS -D "$work/usage.headers" -o "$work/usage.out" -w '%{http_code}' -X POST \
    "http://127.0.0.1:$proxy_port/v1/chat/completions" \
    -H 'Content-Type: application/json' \
    --data-binary @"$work/nonstream.json")
[ "$status" = "200" ] || fail "usage check returned $status: $(cat "$work/usage.out")"
grep -qi '^x-tinfoil-usage-metrics: prompt_tokens=3,completion_tokens=1' "$work/usage.headers" || fail "success lost usage header: $(cat "$work/usage.headers")"
grep -q '"usage_header":"completion_tokens=1,prompt_tokens=3"' "$logs/core.log" || fail "core log is missing sanitized usage: $(tail -5 "$logs/core.log")"
pass "usage header is visible to the client and sanitized in the core log"

step "both replay rules are refused"
"$work/replay" --core "http://127.0.0.1:$gateway_port" --root "$DEV_ROOT_PUBLIC" --token "$token" >"$work/replay.txt" 2>&1 \
    || fail "the replay probe failed to run: $(cat "$work/replay.txt")"
grep -q 'attempt 1: streamed' "$work/replay.txt" || fail "the first attempt did not stream: $(cat "$work/replay.txt")"
grep -q 'request-id replay: {"version":1,"error":{"code":"replayed"' "$work/replay.txt" \
    || fail "a repeated request id in a fresh session was not refused: $(cat "$work/replay.txt")"
grep -q 'enc reuse: {"version":1,"error":{"code":"replayed"' "$work/replay.txt" \
    || fail "a reused enc was not refused: $(cat "$work/replay.txt")"
pass "the request-id replay and the reused enc were both refused"

step "an invalid token is refused without an upstream call"
before=$(upstream_requests "$upstream_port")
status=$(curl -sS -o "$work/denied.json" -w '%{http_code}' -X POST \
    "http://127.0.0.1:$proxy_port/v1/chat/completions" \
    -H 'Content-Type: application/json' \
    -H "Authorization: Bearer $expired_token" \
    --data-binary @"$work/request.json")
[ "$status" = "401" ] || fail "an expired token returned $status: $(cat "$work/denied.json")"
grep -q 'invalid_api_key' "$work/denied.json" || fail "the denial was not an OpenAI error: $(cat "$work/denied.json")"
after=$(upstream_requests "$upstream_port")
[ "$before" = "$after" ] || fail "the upstream was called for a denied request ($before -> $after)"
pass "the denial is sealed, mapped to 401, and never reached the upstream"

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
status=$(curl -sS -o "$work/rogue.json" -w '%{http_code}' -X POST \
    "http://127.0.0.1:$proxy_port/v1/chat/completions" \
    -H 'Content-Type: application/json' \
    --data-binary @"$work/request.json")
[ "$status" = "502" ] || fail "a wrong measurement returned $status: $(cat "$work/rogue.json")"
grep -q 'attestation_failed' "$work/rogue.json" || fail "the failure was not attributed to attestation: $(cat "$work/rogue.json")"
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
status=$(curl -sS -o "$work/web-missing-key.out" -w '%{http_code}' -X POST \
    "http://127.0.0.1:$proxy_port/v1/tools/web/search" \
    -H 'Content-Type: application/json' \
    --data-binary @"$work/web-search.json")
[ "$status" = "503" ] || fail "missing KAGI_API_KEY returned $status: $(cat "$work/web-missing-key.out")"
grep -q '"code":"web_unavailable"' "$work/web-missing-key.out" \
    || fail "missing KAGI_API_KEY did not map to web_unavailable: $(cat "$work/web-missing-key.out")"
if grep -q -- "$web_query_canary" "$work/web-missing-key.out"; then
    fail "the missing-key error echoed the query: $(cat "$work/web-missing-key.out")"
fi
pass "a missing KAGI_API_KEY yields a fixed 503 web_unavailable error"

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
