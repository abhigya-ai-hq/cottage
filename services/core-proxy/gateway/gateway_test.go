package gateway

import (
	"bytes"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"net/url"
	"strings"
	"sync"
	"testing"
	"time"
)

type lockedBuffer struct {
	mu     sync.Mutex
	buffer bytes.Buffer
}

func (b *lockedBuffer) Write(data []byte) (int, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buffer.Write(data)
}

func (b *lockedBuffer) String() string {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buffer.String()
}

// newCore returns a core double that records requests.
type coreDouble struct {
	mu      sync.Mutex
	paths   []string
	bodies  [][]byte
	headers []http.Header
	sse     bool
}

func (c *coreDouble) handler() http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(io.LimitReader(r.Body, 64<<20))
		c.mu.Lock()
		c.paths = append(c.paths, r.URL.Path)
		c.bodies = append(c.bodies, body)
		c.headers = append(c.headers, r.Header.Clone())
		sse := c.sse
		c.mu.Unlock()
		if r.URL.Path == "/attestation" {
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"version":1}`))
			return
		}
		if sse {
			w.Header().Set("Content-Type", "application/x-confide-frames")
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte("frame"))
			return
		}
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte("ok"))
	})
}

// eventually waits for a condition that a response handler satisfies after the
// client has already seen the last byte.
func eventually(t *testing.T, condition func() bool, message string) {
	t.Helper()
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		if condition() {
			return
		}
		time.Sleep(2 * time.Millisecond)
	}
	t.Fatal(message)
}

func newTestGateway(t *testing.T, config Config, core *coreDouble) *httptest.Server {
	t.Helper()
	server := httptest.NewServer(core.handler())
	t.Cleanup(server.Close)
	target, err := url.Parse(server.URL)
	if err != nil {
		t.Fatalf("parse: %v", err)
	}
	config.CoreURL = target
	gateway, err := New(config)
	if err != nil {
		t.Fatalf("gateway: %v", err)
	}
	proxy := httptest.NewServer(gateway.Handler())
	t.Cleanup(proxy.Close)
	return proxy
}

func TestRoutes(t *testing.T) {
	core := &coreDouble{}
	proxy := newTestGateway(t, Config{}, core)

	cases := []struct {
		method string
		path   string
		status int
	}{
		{http.MethodGet, "/attestation?nonce=abc", http.StatusOK},
		{http.MethodPost, "/v1/chat/completions", http.StatusOK},
		{http.MethodGet, "/healthz", http.StatusOK},
		{http.MethodGet, "/metrics", http.StatusNotFound},
		{http.MethodGet, "/search", http.StatusNotFound},
		{http.MethodPost, "/attestation", http.StatusMethodNotAllowed},
	}
	for _, testCase := range cases {
		request, err := http.NewRequest(testCase.method, proxy.URL+testCase.path, strings.NewReader("{}"))
		if err != nil {
			t.Fatalf("request: %v", err)
		}
		response, err := http.DefaultClient.Do(request)
		if err != nil {
			t.Fatalf("%s %s: %v", testCase.method, testCase.path, err)
		}
		response.Body.Close()
		if response.StatusCode != testCase.status {
			t.Fatalf("%s %s: status = %d, want %d", testCase.method, testCase.path, response.StatusCode, testCase.status)
		}
	}
}

func TestSealedBytesAreForwardedUnchanged(t *testing.T) {
	core := &coreDouble{sse: true}
	proxy := newTestGateway(t, Config{}, core)

	payload := []byte("sealed-bytes-\x00\x01\x02")
	request, err := http.NewRequest(http.MethodPost, proxy.URL+"/v1/chat/completions", bytes.NewReader(payload))
	if err != nil {
		t.Fatalf("request: %v", err)
	}
	request.Header.Set("Content-Type", "application/x-confide-envelope")
	request.Header.Set("X-Confide-Session", "session")
	request.Header.Set("X-Confide-Enc", "enc")
	response, err := http.DefaultClient.Do(request)
	if err != nil {
		t.Fatalf("do: %v", err)
	}
	defer response.Body.Close()
	body, _ := io.ReadAll(response.Body)
	if string(body) != "frame" {
		t.Fatalf("body = %q", body)
	}
	if len(core.bodies) != 1 || !bytes.Equal(core.bodies[0], payload) {
		t.Fatalf("core received %q", core.bodies)
	}
	if core.headers[0].Get("X-Confide-Session") != "session" {
		t.Fatal("session header was dropped")
	}
	if core.headers[0].Get("X-Forwarded-For") != "" {
		t.Fatal("a client-controlled forwarded header must not be forwarded")
	}
}

func TestBodyLimit(t *testing.T) {
	core := &coreDouble{}
	proxy := newTestGateway(t, Config{MaxBodyBytes: 16}, core)
	response, err := http.Post(proxy.URL+"/v1/chat/completions", "application/json", strings.NewReader(strings.Repeat("a", 64)))
	if err != nil {
		t.Fatalf("post: %v", err)
	}
	defer response.Body.Close()
	if response.StatusCode != http.StatusRequestEntityTooLarge {
		t.Fatalf("status = %d", response.StatusCode)
	}
}

func TestRateLimit(t *testing.T) {
	core := &coreDouble{}
	metrics := NewMetrics()
	proxy := newTestGateway(t, Config{RatePerSecond: 1, RateBurst: 1, Metrics: metrics}, core)

	statuses := make([]int, 0, 4)
	for index := 0; index < 4; index++ {
		response, err := http.Get(proxy.URL + "/healthz")
		if err != nil {
			t.Fatalf("get: %v", err)
		}
		response.Body.Close()
		statuses = append(statuses, response.StatusCode)
	}
	limited := 0
	for _, status := range statuses {
		if status == http.StatusTooManyRequests {
			limited++
		}
	}
	if limited == 0 {
		t.Fatalf("expected at least one rate-limited response, got %v", statuses)
	}
	recorder := httptest.NewRecorder()
	metrics.Handler().ServeHTTP(recorder, httptest.NewRequest(http.MethodGet, "/metrics", nil))
	if !strings.Contains(recorder.Body.String(), "confide_gateway_rate_limited_total") {
		t.Fatalf("metrics missing the rate limiter counter:\n%s", recorder.Body.String())
	}
}

func TestMetricsCarryNoUserContent(t *testing.T) {
	core := &coreDouble{sse: true}
	metrics := NewMetrics()
	proxy := newTestGateway(t, Config{Metrics: metrics}, core)

	canary := "metrics-canary-prompt"
	request, err := http.NewRequest(http.MethodPost, proxy.URL+"/v1/chat/completions?prompt="+canary, strings.NewReader(canary))
	if err != nil {
		t.Fatalf("request: %v", err)
	}
	response, err := http.DefaultClient.Do(request)
	if err != nil {
		t.Fatalf("do: %v", err)
	}
	response.Body.Close()

	var body string
	eventually(t, func() bool {
		recorder := httptest.NewRecorder()
		metrics.Handler().ServeHTTP(recorder, httptest.NewRequest(http.MethodGet, "/metrics", nil))
		body = recorder.Body.String()
		return strings.Contains(body, `route="chat"`)
	}, "metrics did not record the request")
	for _, want := range []string{"confide_gateway_requests_total", `route="chat"`, "confide_gateway_request_duration_seconds"} {
		if !strings.Contains(body, want) {
			t.Fatalf("metrics missing %q:\n%s", want, body)
		}
	}
	if strings.Contains(body, canary) {
		t.Fatal("metrics must not carry request content")
	}
}

func TestLogsCarryNoBodyOrToken(t *testing.T) {
	core := &coreDouble{sse: true}
	logs := &lockedBuffer{}
	logger := slog.New(slog.NewTextHandler(logs, nil))
	proxy := newTestGateway(t, Config{Logger: logger}, core)

	canary := "log-canary-secret-prompt"
	request, err := http.NewRequest(http.MethodPost, proxy.URL+"/v1/chat/completions", strings.NewReader(canary))
	if err != nil {
		t.Fatalf("request: %v", err)
	}
	request.Header.Set("Authorization", "Bearer "+canary)
	response, err := http.DefaultClient.Do(request)
	if err != nil {
		t.Fatalf("do: %v", err)
	}
	response.Body.Close()

	eventually(t, func() bool { return logs.String() != "" }, "expected a log line")
	contents := logs.String()
	if strings.Contains(contents, canary) {
		t.Fatalf("the gateway logged request content: %s", contents)
	}
}

func TestCoreDownIsABadGateway(t *testing.T) {
	target, err := url.Parse("http://127.0.0.1:1")
	if err != nil {
		t.Fatalf("parse: %v", err)
	}
	gateway, err := New(Config{CoreURL: target})
	if err != nil {
		t.Fatalf("gateway: %v", err)
	}
	proxy := httptest.NewServer(gateway.Handler())
	defer proxy.Close()
	response, err := http.Post(proxy.URL+"/v1/chat/completions", "application/json", strings.NewReader("{}"))
	if err != nil {
		t.Fatalf("post: %v", err)
	}
	defer response.Body.Close()
	if response.StatusCode != http.StatusBadGateway {
		t.Fatalf("status = %d", response.StatusCode)
	}
}

func TestNewRejectsABadCoreURL(t *testing.T) {
	if _, err := New(Config{}); err == nil {
		t.Fatal("a missing core url must be rejected")
	}
	parsed, _ := url.Parse("ftp://core")
	if _, err := New(Config{CoreURL: parsed}); err == nil {
		t.Fatal("a non-http core url must be rejected")
	}
}

func TestCORSAllowedAndDisallowedOrigins(t *testing.T) {
	core := &coreDouble{sse: true}
	proxy := newTestGateway(t, Config{AllowedOrigins: []string{
		"https://app.example",
		"tauri://localhost",
		"http://tauri.localhost",
	}}, core)

	for _, origin := range []string{"https://app.example", "tauri://localhost", "http://tauri.localhost"} {
		request, _ := http.NewRequest(http.MethodGet, proxy.URL+"/attestation", nil)
		request.Header.Set("Origin", origin)
		response, err := http.DefaultClient.Do(request)
		if err != nil {
			t.Fatalf("get: %v", err)
		}
		response.Body.Close()
		if response.StatusCode != http.StatusOK {
			t.Fatalf("origin %s: status = %d", origin, response.StatusCode)
		}
		if got := response.Header.Get("Access-Control-Allow-Origin"); got != origin {
			t.Fatalf("origin %s: allow-origin = %q", origin, got)
		}
		if !strings.Contains(response.Header.Get("Access-Control-Expose-Headers"), "Retry-After") ||
			!strings.Contains(response.Header.Get("Access-Control-Expose-Headers"), "X-Tinfoil-Usage-Metrics") {
			t.Fatalf("origin %s: expose headers = %q", origin, response.Header.Get("Access-Control-Expose-Headers"))
		}
		if response.Header.Get("Access-Control-Allow-Credentials") != "" {
			t.Fatal("allow-credentials must not be set")
		}
	}

	// A near-miss origin must not match by prefix, case, or URL normalization.
	for _, origin := range []string{"https://app.example.evil", "https://app.example/", "tauri://localhost/", "https://APP.example", "null"} {
		request, _ := http.NewRequest(http.MethodGet, proxy.URL+"/attestation", nil)
		request.Header.Set("Origin", origin)
		response, err := http.DefaultClient.Do(request)
		if err != nil {
			t.Fatalf("get: %v", err)
		}
		response.Body.Close()
		if got := response.Header.Get("Access-Control-Allow-Origin"); got != "" {
			t.Fatalf("origin %s: reflected allow-origin %q", origin, got)
		}
	}

	// No origin, or an empty allowlist, sends no CORS headers.
	request, _ := http.NewRequest(http.MethodGet, proxy.URL+"/healthz", nil)
	request.Header.Set("Origin", "https://app.example")
	response, err := http.DefaultClient.Do(request)
	if err != nil {
		t.Fatalf("get: %v", err)
	}
	response.Body.Close()
	if response.StatusCode != http.StatusOK || response.Header.Get("Cache-Control") != "no-store" {
		t.Fatalf("healthz status=%d cache=%q", response.StatusCode, response.Header.Get("Cache-Control"))
	}
	if got := response.Header.Get("Access-Control-Allow-Origin"); got != "https://app.example" {
		t.Fatalf("healthz allow-origin = %q", got)
	}
}

func TestCORSHeadersOnErrorsAndStreams(t *testing.T) {
	core := &coreDouble{sse: true}
	metrics := NewMetrics()
	proxy := newTestGateway(t, Config{
		AllowedOrigins: []string{"https://app.example"},
		RatePerSecond:  1,
		RateBurst:      2,
		Metrics:        metrics,
	}, core)

	// Unknown paths keep CORS headers on their error.
	request, _ := http.NewRequest(http.MethodGet, proxy.URL+"/nope", nil)
	request.Header.Set("Origin", "https://app.example")
	response, err := http.DefaultClient.Do(request)
	if err != nil {
		t.Fatalf("do: %v", err)
	}
	response.Body.Close()
	if response.StatusCode != http.StatusNotFound || response.Header.Get("Access-Control-Allow-Origin") != "https://app.example" {
		t.Fatalf("404 status=%d allow-origin=%q", response.StatusCode, response.Header.Get("Access-Control-Allow-Origin"))
	}

	request, _ = http.NewRequest(http.MethodPost, proxy.URL+"/v1/chat/completions", strings.NewReader("{}"))
	request.Header.Set("Origin", "https://app.example")
	response, err = http.DefaultClient.Do(request)
	if err != nil {
		t.Fatalf("do: %v", err)
	}
	body, _ := io.ReadAll(response.Body)
	response.Body.Close()
	if string(body) != "frame" || response.Header.Get("Access-Control-Allow-Origin") != "https://app.example" {
		t.Fatalf("stream status=%d body=%q allow-origin=%q", response.StatusCode, body, response.Header.Get("Access-Control-Allow-Origin"))
	}

	// The next request is rate limited; the error response keeps CORS headers.
	request, _ = http.NewRequest(http.MethodPost, proxy.URL+"/v1/chat/completions", strings.NewReader("{}"))
	request.Header.Set("Origin", "https://app.example")
	response, err = http.DefaultClient.Do(request)
	if err != nil {
		t.Fatalf("do: %v", err)
	}
	response.Body.Close()
	if response.StatusCode != http.StatusTooManyRequests {
		t.Fatalf("status = %d", response.StatusCode)
	}
	if response.Header.Get("Access-Control-Allow-Origin") != "https://app.example" {
		t.Fatalf("rate limited allow-origin = %q", response.Header.Get("Access-Control-Allow-Origin"))
	}

}

func TestCORSPreflight(t *testing.T) {
	core := &coreDouble{}
	proxy := newTestGateway(t, Config{AllowedOrigins: []string{"https://app.example", "tauri://localhost"}}, core)

	cases := []struct {
		path    string
		methods string
	}{
		{"/attestation", "GET, HEAD, OPTIONS"},
		{"/v1/chat/completions", "GET, POST, OPTIONS"},
		{"/v1/models", "GET, POST, OPTIONS"},
		{"/v1/audio/speech", "GET, POST, OPTIONS"},
		{"/v1/tools/web/search", "GET, POST, OPTIONS"},
		{"/v1/tools/web/open", "GET, POST, OPTIONS"},
	}
	for _, origin := range []string{"https://app.example", "tauri://localhost"} {
		for _, testCase := range cases {
			request, _ := http.NewRequest(http.MethodOptions, proxy.URL+testCase.path, nil)
			request.Header.Set("Origin", origin)
			request.Header.Set("Access-Control-Request-Method", http.MethodPost)
			request.Header.Set("Access-Control-Request-Headers", "authorization, x-confide-session")
			response, err := http.DefaultClient.Do(request)
			if err != nil {
				t.Fatalf("preflight: %v", err)
			}
			body, _ := io.ReadAll(response.Body)
			response.Body.Close()
			if response.StatusCode != http.StatusNoContent || len(body) != 0 {
				t.Fatalf("%s preflight status=%d body=%q", testCase.path, response.StatusCode, body)
			}
			if response.Header.Get("Access-Control-Allow-Origin") != origin {
				t.Fatalf("allow-origin = %q", response.Header.Get("Access-Control-Allow-Origin"))
			}
			if response.Header.Get("Access-Control-Allow-Methods") != testCase.methods {
				t.Fatalf("%s allow-methods = %q", testCase.path, response.Header.Get("Access-Control-Allow-Methods"))
			}
			allowedHeaders := response.Header.Get("Access-Control-Allow-Headers")
			for _, header := range []string{"Authorization", "Content-Type", "Accept", "X-Confide-Session", "X-Confide-Enc"} {
				if !strings.Contains(allowedHeaders, header) {
					t.Fatalf("allow-headers %q missing %q", allowedHeaders, header)
				}
			}
			if response.Header.Get("Access-Control-Max-Age") == "" {
				t.Fatal("max-age missing")
			}
			if response.Header.Get("Access-Control-Allow-Credentials") != "" {
				t.Fatal("allow-credentials must not be set")
			}
		}
	}

	request, _ := http.NewRequest(http.MethodOptions, proxy.URL+"/v1/chat/completions", nil)
	request.Header.Set("Origin", "https://evil.example")
	request.Header.Set("Access-Control-Request-Method", http.MethodPost)
	response, err := http.DefaultClient.Do(request)
	if err != nil {
		t.Fatalf("preflight: %v", err)
	}
	response.Body.Close()
	if response.StatusCode == http.StatusOK || response.StatusCode == http.StatusNoContent {
		t.Fatalf("disallowed preflight succeeded: %d", response.StatusCode)
	}
	if response.Header.Get("Access-Control-Allow-Origin") != "" {
		t.Fatalf("disallowed preflight reflected %q", response.Header.Get("Access-Control-Allow-Origin"))
	}
	if len(core.paths) != 0 {
		t.Fatalf("preflight reached core: %v", core.paths)
	}
}

func TestPeerOfTrustedProxy(t *testing.T) {
	trusted := []netip.Prefix{netip.MustParsePrefix("10.0.0.0/8"), netip.MustParsePrefix("192.0.2.10/32")}
	cases := []struct {
		name       string
		remoteAddr string
		xff        []string
		trusted    []netip.Prefix
		want       string
	}{
		{"untrusted ignores xff", "203.0.113.9:1234", []string{"198.51.100.77"}, trusted, "203.0.113.9"},
		{"no trusted proxies ignores xff", "10.0.0.2:1234", []string{"198.51.100.77"}, nil, "10.0.0.2"},
		{"trusted picks client", "10.0.0.2:1234", []string{"198.51.100.77"}, trusted, "198.51.100.77"},
		{"spoof left ignored", "10.0.0.2:1234", []string{"1.1.1.1, 198.51.100.77"}, trusted, "198.51.100.77"},
		{"skips trusted hops right to left", "10.0.0.2:1234", []string{"198.51.100.77, 10.1.2.3, 192.0.2.10"}, trusted, "198.51.100.77"},
		{"multiple header lines", "10.0.0.2:1234", []string{"1.1.1.1", "198.51.100.77"}, trusted, "198.51.100.77"},
		{"malformed falls back to peer", "10.0.0.2:1234", []string{"1.1.1.1, not-an-ip"}, trusted, "10.0.0.2"},
		{"missing xff falls back to peer", "10.0.0.2:1234", nil, trusted, "10.0.0.2"},
		{"all trusted falls back to peer", "10.0.0.2:1234", []string{"10.0.0.3"}, trusted, "10.0.0.2"},
		{"single ip trusted proxy", "192.0.2.10:443", []string{"198.51.100.77"}, trusted, "198.51.100.77"},
	}
	for _, testCase := range cases {
		request := httptest.NewRequest(http.MethodGet, "/healthz", nil)
		request.RemoteAddr = testCase.remoteAddr
		for _, value := range testCase.xff {
			request.Header.Add("X-Forwarded-For", value)
		}
		if got := peerOf(request, testCase.trusted); got != testCase.want {
			t.Errorf("%s: peerOf = %q, want %q", testCase.name, got, testCase.want)
		}
	}
}

func TestRateLimitPerDerivedClient(t *testing.T) {
	gateway, err := New(Config{
		CoreURL:        mustURL(t, "http://127.0.0.1:1"),
		RatePerSecond:  0.01,
		RateBurst:      1,
		TrustedProxies: []string{"10.0.0.0/8"},
	})
	if err != nil {
		t.Fatalf("gateway: %v", err)
	}
	handler := gateway.Handler()
	call := func(remote, xff string) int {
		request := httptest.NewRequest(http.MethodGet, "/healthz", nil)
		request.RemoteAddr = remote
		request.Header.Set("X-Forwarded-For", xff)
		recorder := httptest.NewRecorder()
		handler.ServeHTTP(recorder, request)
		return recorder.Code
	}
	if got := call("10.0.0.2:1234", "198.51.100.1"); got != http.StatusOK {
		t.Fatalf("client A first = %d", got)
	}
	if got := call("10.0.0.2:1234", "198.51.100.1"); got != http.StatusTooManyRequests {
		t.Fatalf("client A second = %d", got)
	}
	if got := call("10.0.0.2:1234", "198.51.100.2"); got != http.StatusOK {
		t.Fatalf("client B should have its own bucket, got %d", got)
	}
	// Untrusted TCP peer cannot spoof a fresh bucket with XFF.
	if got := call("203.0.113.5:1234", "198.51.100.3"); got != http.StatusOK {
		t.Fatalf("untrusted first = %d", got)
	}
	if got := call("203.0.113.5:1234", "198.51.100.4"); got != http.StatusTooManyRequests {
		t.Fatalf("untrusted second should share its TCP bucket, got %d", got)
	}
}

func TestPeerOfRejectsInvalidTrustedProxies(t *testing.T) {
	if _, err := New(Config{CoreURL: mustURL(t, "http://127.0.0.1:1"), TrustedProxies: []string{"not-a-cidr"}}); err == nil {
		t.Fatal("invalid trusted proxy must be rejected")
	}
	if _, err := parseTrustedProxies([]string{" 10.0.0.0/8 ", "192.0.2.10", ""}); err != nil {
		t.Fatalf("parse trusted proxies: %v", err)
	}
}

func mustURL(t *testing.T, raw string) *url.URL {
	t.Helper()
	parsed, err := url.Parse(raw)
	if err != nil {
		t.Fatalf("parse url: %v", err)
	}
	return parsed
}

func TestOptionsWithoutOriginIsNotPreflight(t *testing.T) {
	for _, allowlist := range [][]string{nil, {"https://app.example"}} {
		core := &coreDouble{}
		proxy := newTestGateway(t, Config{AllowedOrigins: allowlist}, core)

		request, _ := http.NewRequest(http.MethodOptions, proxy.URL+"/attestation", nil)
		response, err := http.DefaultClient.Do(request)
		if err != nil {
			t.Fatalf("options attestation: %v", err)
		}
		response.Body.Close()
		if response.StatusCode != http.StatusMethodNotAllowed {
			t.Fatalf("allowlist %v: OPTIONS /attestation status = %d, want 405", allowlist, response.StatusCode)
		}
		for _, header := range []string{"Access-Control-Allow-Origin", "Access-Control-Allow-Methods", "Access-Control-Allow-Headers", "Access-Control-Max-Age"} {
			if got := response.Header.Get(header); got != "" {
				t.Fatalf("allowlist %v: OPTIONS without Origin emitted %s=%q", allowlist, header, got)
			}
		}

		request, _ = http.NewRequest(http.MethodOptions, proxy.URL+"/v1/chat/completions", nil)
		response, err = http.DefaultClient.Do(request)
		if err != nil {
			t.Fatalf("options v1: %v", err)
		}
		response.Body.Close()
		if response.StatusCode != http.StatusOK {
			t.Fatalf("allowlist %v: OPTIONS /v1 status = %d, want proxied 200", allowlist, response.StatusCode)
		}
		for _, header := range []string{"Access-Control-Allow-Origin", "Access-Control-Allow-Methods", "Access-Control-Allow-Headers", "Access-Control-Max-Age"} {
			if got := response.Header.Get(header); got != "" {
				t.Fatalf("allowlist %v: OPTIONS /v1 without Origin emitted %s=%q", allowlist, header, got)
			}
		}
		if len(core.paths) != 1 {
			t.Fatalf("allowlist %v: OPTIONS /v1 should reach core, paths = %v", allowlist, core.paths)
		}
	}
}

func TestVaryOriginRegardlessOfMatch(t *testing.T) {
	core := &coreDouble{}
	proxy := newTestGateway(t, Config{AllowedOrigins: []string{"https://app.example"}}, core)

	check := func(name, method, path, origin string, wantStatus int) {
		t.Helper()
		request, _ := http.NewRequest(method, proxy.URL+path, nil)
		if origin != "" {
			request.Header.Set("Origin", origin)
		}
		response, err := http.DefaultClient.Do(request)
		if err != nil {
			t.Fatalf("%s: %v", name, err)
		}
		response.Body.Close()
		if response.StatusCode != wantStatus {
			t.Fatalf("%s: status = %d, want %d", name, response.StatusCode, wantStatus)
		}
		if !strings.Contains(strings.Join(response.Header.Values("Vary"), ","), "Origin") {
			t.Fatalf("%s: Vary = %v, want Origin", name, response.Header.Values("Vary"))
		}
		if origin == "https://evil.example" && response.Header.Get("Access-Control-Allow-Origin") != "" {
			t.Fatalf("%s: reflected disallowed origin", name)
		}
	}
	check("allowed origin", http.MethodGet, "/attestation", "https://app.example", http.StatusOK)
	check("disallowed origin", http.MethodPost, "/v1/chat/completions", "https://evil.example", http.StatusOK)
	check("no origin", http.MethodGet, "/healthz", "", http.StatusOK)
	check("unknown path", http.MethodGet, "/nope", "", http.StatusNotFound)

	emptyCore := &coreDouble{}
	emptyProxy := newTestGateway(t, Config{}, emptyCore)
	request, _ := http.NewRequest(http.MethodGet, emptyProxy.URL+"/attestation", nil)
	request.Header.Set("Origin", "https://app.example")
	response, err := http.DefaultClient.Do(request)
	if err != nil {
		t.Fatalf("empty allowlist: %v", err)
	}
	response.Body.Close()
	if response.Header.Get("Access-Control-Allow-Origin") != "" {
		t.Fatalf("empty allowlist reflected origin %q", response.Header.Get("Access-Control-Allow-Origin"))
	}
	if !strings.Contains(strings.Join(response.Header.Values("Vary"), ","), "Origin") {
		t.Fatalf("empty allowlist Vary = %v, want Origin", response.Header.Values("Vary"))
	}
}

func TestWebRouteLabels(t *testing.T) {
	cases := []struct {
		method string
		path   string
		want   string
	}{
		{http.MethodPost, "/v1/tools/web/search", "web_search"},
		{http.MethodPost, "/v1/tools/web/open", "web_open"},
		{http.MethodGet, "/v1/tools/web/search", "other"},
		{http.MethodPost, "/v1/tools/web/other", "other"},
		{http.MethodPost, "/v1/chat/completions", "chat"},
		{http.MethodPost, "/v1/models", "models"},
		{http.MethodPost, "/v1/audio/speech", "speech"},
		{http.MethodPost, "/v1/responses", "other"},
		{http.MethodGet, "/attestation", "attestation"},
		{http.MethodGet, "/healthz", "healthz"},
	}
	for _, testCase := range cases {
		if got := routeLabel(testCase.method, testCase.path); got != testCase.want {
			t.Errorf("routeLabel(%s %s) = %q, want %q", testCase.method, testCase.path, got, testCase.want)
		}
	}
}

func TestWebSealedBytesAreForwardedUnchangedWithLabels(t *testing.T) {
	for _, testCase := range []struct {
		path  string
		label string
	}{
		{"/v1/tools/web/search", "web_search"},
		{"/v1/tools/web/open", "web_open"},
	} {
		t.Run(testCase.label, func(t *testing.T) {
			core := &coreDouble{sse: true}
			metrics := NewMetrics()
			logs := &lockedBuffer{}
			logger := slog.New(slog.NewTextHandler(logs, nil))
			proxy := newTestGateway(t, Config{Metrics: metrics, Logger: logger}, core)

			payload := []byte("sealed-web-bytes-\x00\x01\x02")
			request, err := http.NewRequest(http.MethodPost, proxy.URL+testCase.path, bytes.NewReader(payload))
			if err != nil {
				t.Fatalf("request: %v", err)
			}
			response, err := http.DefaultClient.Do(request)
			if err != nil {
				t.Fatalf("do: %v", err)
			}
			body, _ := io.ReadAll(response.Body)
			response.Body.Close()
			if string(body) != "frame" {
				t.Fatalf("body = %q", body)
			}
			if len(core.bodies) != 1 || !bytes.Equal(core.bodies[0], payload) {
				t.Fatalf("core received %q", core.bodies)
			}
			recorder := httptest.NewRecorder()
			metrics.Handler().ServeHTTP(recorder, httptest.NewRequest(http.MethodGet, "/metrics", nil))
			if !strings.Contains(recorder.Body.String(), `route="`+testCase.label+`"`) {
				t.Fatalf("metrics missing route label %q:\n%s", testCase.label, recorder.Body.String())
			}
			if strings.Contains(recorder.Body.String(), "sealed-web-bytes") {
				t.Fatal("metrics leaked body bytes")
			}
			eventually(t, func() bool { return strings.Contains(logs.String(), "route="+testCase.label) }, "expected route label in logs")
			if strings.Contains(logs.String(), "sealed-web-bytes") {
				t.Fatalf("logs leaked body bytes: %s", logs.String())
			}
		})
	}
}
