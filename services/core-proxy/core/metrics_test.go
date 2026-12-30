package core

import (
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"
)

// testAttestor is a deterministic Attestor for metrics tests. It has no build
// mode dependency, so the same tests run under dev, off, and nitro tags.
type testAttestor struct {
	mu   sync.Mutex
	fail bool
}

func (a *testAttestor) Mode() string {
	return "test"
}

func (a *testAttestor) Document(nonce, sessionID, sessionPublicKey []byte, now time.Time) ([]byte, int64, error) {
	a.mu.Lock()
	fail := a.fail
	a.mu.Unlock()
	if fail {
		return nil, 0, errors.New("canary-attestor-error-secret")
	}
	return []byte("test-attestation-document"), now.Add(time.Hour).Unix(), nil
}

func (a *testAttestor) setFail(fail bool) {
	a.mu.Lock()
	a.fail = fail
	a.mu.Unlock()
}

// metricsUpstream is a deterministic Upstream double.
type metricsUpstream struct {
	mu     sync.Mutex
	status int
	body   []byte
	err    error
	calls  int
}

func (u *metricsUpstream) Send(ctx context.Context, route Route, body []byte) (*http.Response, error) {
	u.mu.Lock()
	defer u.mu.Unlock()
	u.calls++
	if u.err != nil {
		return nil, u.err
	}
	status := u.status
	if status == 0 {
		status = http.StatusOK
	}
	content := u.body
	if content == nil {
		content = []byte("data: ok\n\ndata: [DONE]\n\n")
	}
	return &http.Response{
		StatusCode: status,
		Header:     http.Header{"Content-Type": []string{"text/event-stream"}},
		Body:       io.NopCloser(strings.NewReader(string(content))),
	}, nil
}

func (u *metricsUpstream) configure(status int, body []byte, err error) {
	u.mu.Lock()
	defer u.mu.Unlock()
	u.status = status
	u.body = body
	u.err = err
}

func (u *metricsUpstream) callCount() int {
	u.mu.Lock()
	defer u.mu.Unlock()
	return u.calls
}

type metricsEnv struct {
	server    *Server
	public    *httptest.Server
	metrics   *httptest.Server
	collector *Metrics
	upstream  *metricsUpstream
	attestor  *testAttestor
	issuer    ed25519.PrivateKey
	publicKey ed25519.PublicKey
}

func newMetricsEnv(t *testing.T) *metricsEnv {
	t.Helper()
	entitlementPublic, issuer, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatalf("entitlement key: %v", err)
	}
	sessionID := make([]byte, SessionIDLen)
	if _, err := rand.Read(sessionID); err != nil {
		t.Fatalf("session id: %v", err)
	}
	sessionKey := make([]byte, KeyLen)
	if _, err := rand.Read(sessionKey); err != nil {
		t.Fatalf("session key: %v", err)
	}
	attestor := &testAttestor{}
	upstream := &metricsUpstream{}
	collector := NewMetrics()
	server, err := New(Config{
		SessionPrivateKey:    sessionKey,
		SessionID:            sessionID,
		Attestor:             attestor,
		Upstream:             upstream,
		EntitlementPublicKey: entitlementPublic,
		Metrics:              collector,
	})
	if err != nil {
		t.Fatalf("server: %v", err)
	}
	public := httptest.NewServer(server.Handler())
	t.Cleanup(public.Close)
	metricsServer := httptest.NewServer(collector.Handler())
	t.Cleanup(metricsServer.Close)
	return &metricsEnv{
		server:    server,
		public:    public,
		metrics:   metricsServer,
		collector: collector,
		upstream:  upstream,
		attestor:  attestor,
		issuer:    issuer,
		publicKey: entitlementPublic,
	}
}

func (e *metricsEnv) token(t *testing.T, subject string, expiry int64, scope string) string {
	t.Helper()
	token, err := IssueEntitlement(e.issuer, subject, expiry, scope)
	if err != nil {
		t.Fatalf("token: %v", err)
	}
	return token
}

func assertMetric(t *testing.T, samples []metricSample, name string, labels map[string]string, want float64) {
	t.Helper()
	value, ok := findSample(samples, name, labels)
	if !ok {
		t.Fatalf("missing metric %s%v", name, labels)
	}
	if value != want {
		t.Fatalf("metric %s%v = %v, want %v", name, labels, value, want)
	}
}

func TestMetricsHealthzAttestationAndPublicMetricsIsNotFound(t *testing.T) {
	env := newMetricsEnv(t)
	canaryQuery := "canary-query-value-do-not-export"
	nonce := encodeBase64URL(make([]byte, NonceLen))

	get := func(path string) int {
		response, err := http.Get(env.public.URL + path)
		if err != nil {
			t.Fatalf("get %s: %v", path, err)
		}
		defer response.Body.Close()
		_, _ = io.Copy(io.Discard, response.Body)
		return response.StatusCode
	}
	if status := get("/healthz"); status != http.StatusOK {
		t.Fatalf("healthz status = %d", status)
	}
	if status := get("/attestation?nonce=" + nonce); status != http.StatusOK {
		t.Fatalf("attestation status = %d", status)
	}
	if status := get("/attestation?nonce=bad"); status != http.StatusBadRequest {
		t.Fatalf("bad nonce status = %d", status)
	}
	if status := get("/metrics"); status != http.StatusNotFound {
		t.Fatalf("public /metrics status = %d, want 404", status)
	}
	if status := get("/search?q=" + canaryQuery); status != http.StatusNotFound {
		t.Fatalf("unknown path status = %d", status)
	}

	raw, samples := scrapeMetrics(t, env.metrics.URL+"/metrics")
	assertMetric(t, samples, "cottage_core_requests_total", map[string]string{"route": "healthz", "outcome": "ok", "status": "200"}, 1)
	assertMetric(t, samples, "cottage_core_requests_total", map[string]string{"route": "attestation", "outcome": "ok", "status": "200"}, 1)
	assertMetric(t, samples, "cottage_core_requests_total", map[string]string{"route": "attestation", "outcome": "http_error", "status": "400"}, 1)
	assertMetric(t, samples, "cottage_core_requests_total", map[string]string{"route": "other", "outcome": "http_error", "status": "404"}, 2)
	assertMetric(t, samples, "cottage_core_attestation_requests_total", map[string]string{"outcome": "ok"}, 1)
	assertMetric(t, samples, "cottage_core_attestation_requests_total", map[string]string{"outcome": "error"}, 1)
	assertMetric(t, samples, "cottage_core_request_duration_seconds_count", map[string]string{"route": "healthz"}, 1)
	assertMetric(t, samples, "cottage_core_request_duration_seconds_count", map[string]string{"route": "attestation"}, 2)
	assertMetric(t, samples, "cottage_core_requests_in_flight", nil, 0)
	if strings.Contains(raw, canaryQuery) || strings.Contains(raw, "/search") {
		t.Fatal("path or query string leaked into metrics")
	}
}

func TestMetricsAttestationFailureOutcome(t *testing.T) {
	env := newMetricsEnv(t)
	env.attestor.setFail(true)
	nonce := encodeBase64URL(make([]byte, NonceLen))
	response, err := http.Get(env.public.URL + "/attestation?nonce=" + nonce)
	if err != nil {
		t.Fatalf("attestation: %v", err)
	}
	response.Body.Close()
	if response.StatusCode != http.StatusInternalServerError {
		t.Fatalf("attestation status = %d", response.StatusCode)
	}
	raw, samples := scrapeMetrics(t, env.metrics.URL+"/metrics")
	assertMetric(t, samples, "cottage_core_requests_total", map[string]string{"route": "attestation", "outcome": "http_error", "status": "500"}, 1)
	assertMetric(t, samples, "cottage_core_attestation_requests_total", map[string]string{"outcome": "error"}, 1)
	if strings.Contains(raw, "canary-attestor-error-secret") {
		t.Fatal("attestor error text leaked into metrics")
	}
}

func TestMetricsPublicHandlerDoesNotServeMetrics(t *testing.T) {
	env := newMetricsEnv(t)
	response, err := http.Get(env.public.URL + "/metrics")
	if err != nil {
		t.Fatalf("get: %v", err)
	}
	body, _ := io.ReadAll(response.Body)
	response.Body.Close()
	if response.StatusCode != http.StatusNotFound {
		t.Fatalf("public /metrics status = %d, want 404", response.StatusCode)
	}
	if strings.Contains(string(body), "cottage_core_") {
		t.Fatal("public handler served metrics output")
	}
	raw, samples := scrapeMetrics(t, env.metrics.URL+"/metrics")
	if !strings.Contains(raw, "# HELP cottage_core_") {
		t.Fatal("metrics listener did not serve Prometheus exposition")
	}
	assertMetric(t, samples, "cottage_core_requests_total", map[string]string{"route": "other", "outcome": "http_error", "status": "404"}, 1)
	if env.public.URL == env.metrics.URL {
		t.Fatal("metrics must use a separate listener")
	}
}

func TestEntitlementFailureReasonsAreBounded(t *testing.T) {
	public, issuer, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatalf("key: %v", err)
	}
	_, stranger, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatalf("stranger key: %v", err)
	}
	now := time.Unix(1700000000, 0)
	valid, err := IssueEntitlement(issuer, "user-test-1", now.Add(time.Hour).Unix(), "chat")
	if err != nil {
		t.Fatalf("valid token: %v", err)
	}
	expired, err := IssueEntitlement(issuer, "user-test-1", now.Add(-time.Second).Unix(), "chat")
	if err != nil {
		t.Fatalf("expired token: %v", err)
	}
	wrongScope, err := IssueEntitlement(issuer, "user-test-1", now.Add(time.Hour).Unix(), "models")
	if err != nil {
		t.Fatalf("wrong scope token: %v", err)
	}
	badSignature, err := IssueEntitlement(stranger, "user-test-1", now.Add(time.Hour).Unix(), "chat")
	if err != nil {
		t.Fatalf("bad signature token: %v", err)
	}

	cases := []struct {
		name   string
		token  string
		reason string
	}{
		{"valid", valid, ""},
		{"missing", "", entitlementReasonMissing},
		{"malformed", "not-a-token", entitlementReasonMalformed},
		{"expired", expired, entitlementReasonExpired},
		{"bad signature", badSignature, entitlementReasonBadSignature},
		{"wrong scope", wrongScope, entitlementReasonWrongScope},
	}
	for _, testCase := range cases {
		_, err := verifyEntitlement(testCase.token, public, now, "chat")
		if testCase.reason == "" {
			if err != nil {
				t.Fatalf("%s: unexpected error %v", testCase.name, err)
			}
			continue
		}
		if err == nil {
			t.Fatalf("%s: token must be rejected", testCase.name)
		}
		if got := entitlementFailureReason(err); got != testCase.reason {
			t.Fatalf("%s: reason = %q, want %q", testCase.name, got, testCase.reason)
		}
		if strings.Contains(err.Error(), testCase.token) && testCase.token != "" {
			t.Fatalf("%s: error text contains the token", testCase.name)
		}
	}
}

type metricSample struct {
	name   string
	labels map[string]string
	value  float64
}

func findSample(samples []metricSample, name string, labels map[string]string) (float64, bool) {
	for _, sample := range samples {
		if sample.name != name || len(sample.labels) != len(labels) {
			continue
		}
		match := true
		for key, want := range labels {
			if sample.labels[key] != want {
				match = false
				break
			}
		}
		if match {
			return sample.value, true
		}
	}
	return 0, false
}

func scrapeMetrics(t *testing.T, url string) (string, []metricSample) {
	t.Helper()
	response, err := http.Get(url)
	if err != nil {
		t.Fatalf("scrape %s: %v", url, err)
	}
	defer response.Body.Close()
	body, err := io.ReadAll(response.Body)
	if err != nil {
		t.Fatalf("scrape body: %v", err)
	}
	if response.StatusCode != http.StatusOK {
		t.Fatalf("scrape status = %d, body = %s", response.StatusCode, body)
	}
	raw := string(body)
	var samples []metricSample
	for _, line := range strings.Split(raw, "\n") {
		line = strings.TrimSpace(line)
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		sample, ok := parseMetricSample(line)
		if !ok {
			t.Fatalf("unparseable metric line: %q", line)
		}
		samples = append(samples, sample)
	}
	return raw, samples
}

func parseMetricSample(line string) (metricSample, bool) {
	space := strings.IndexByte(line, ' ')
	if space <= 0 {
		return metricSample{}, false
	}
	head := line[:space]
	valueText := strings.TrimSpace(line[space+1:])
	if fields := strings.Fields(valueText); len(fields) > 0 {
		valueText = fields[0]
	}
	value, err := strconv.ParseFloat(valueText, 64)
	if err != nil {
		return metricSample{}, false
	}
	sample := metricSample{labels: map[string]string{}, value: value}
	brace := strings.IndexByte(head, '{')
	if brace < 0 {
		sample.name = head
		return sample, true
	}
	if !strings.HasSuffix(head, "}") {
		return metricSample{}, false
	}
	sample.name = head[:brace]
	labelText := head[brace+1 : len(head)-1]
	if labelText == "" {
		return sample, true
	}
	for _, pair := range strings.Split(labelText, ",") {
		key, quoted, found := strings.Cut(pair, "=")
		if !found {
			return metricSample{}, false
		}
		decoded, err := strconv.Unquote(quoted)
		if err != nil {
			return metricSample{}, false
		}
		sample.labels[key] = decoded
	}
	return sample, true
}
