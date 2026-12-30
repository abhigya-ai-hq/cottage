package gateway

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func scrape(t *testing.T, metrics *Metrics) string {
	t.Helper()
	recorder := httptest.NewRecorder()
	metrics.Handler().ServeHTTP(recorder, httptest.NewRequest(http.MethodGet, "/metrics", nil))
	return recorder.Body.String()
}

func TestMetricsUseNumericStatusAndRouteBuckets(t *testing.T) {
	core := &coreDouble{}
	metrics := NewMetrics()
	proxy := newTestGateway(t, Config{Metrics: metrics}, core)

	requests := []struct {
		method string
		path   string
	}{
		{http.MethodGet, "/attestation"},
		{http.MethodPost, "/v1/models"},
		{http.MethodPost, "/v1/audio/speech"},
		{http.MethodPost, "/v1/chat/completions"},
		{http.MethodGet, "/healthz"},
		{http.MethodGet, "/nope"},
	}
	for _, item := range requests {
		request, err := http.NewRequest(item.method, proxy.URL+item.path, strings.NewReader("{}"))
		if err != nil {
			t.Fatalf("request: %v", err)
		}
		response, err := http.DefaultClient.Do(request)
		if err != nil {
			t.Fatalf("%s %s: %v", item.method, item.path, err)
		}
		response.Body.Close()
	}

	// A dead core records a 502 with a numeric status label.
	dead, err := New(Config{CoreURL: mustURL(t, "http://127.0.0.1:1"), Metrics: metrics})
	if err != nil {
		t.Fatalf("gateway: %v", err)
	}
	recorder := httptest.NewRecorder()
	dead.Handler().ServeHTTP(recorder, httptest.NewRequest(http.MethodPost, "/v1/chat/completions", strings.NewReader("{}")))
	if recorder.Code != http.StatusBadGateway {
		t.Fatalf("dead core status = %d", recorder.Code)
	}

	body := scrape(t, metrics)
	for _, want := range []string{
		`confide_gateway_requests_total{method="GET",route="attestation",status="200"} 1`,
		`confide_gateway_requests_total{method="POST",route="models",status="200"} 1`,
		`confide_gateway_requests_total{method="POST",route="speech",status="200"} 1`,
		`confide_gateway_requests_total{method="POST",route="chat",status="200"} 1`,
		`confide_gateway_requests_total{method="POST",route="chat",status="502"} 1`,
		`confide_gateway_requests_total{method="GET",route="healthz",status="200"} 1`,
		`confide_gateway_requests_total{method="GET",route="other",status="404"} 1`,
		`confide_gateway_request_duration_seconds_count{route="chat"} 2`,
		`confide_gateway_request_duration_seconds_bucket{route="models",le="+Inf"} 1`,
	} {
		if !strings.Contains(body, want) {
			t.Fatalf("metrics missing %q:\n%s", want, body)
		}
	}
	if strings.Contains(body, `status="OK"`) || strings.Contains(body, `status="Bad Gateway"`) {
		t.Fatalf("metrics must use numeric status codes:\n%s", body)
	}
}

func TestRateLimitedCounterIncrements(t *testing.T) {
	metrics := NewMetrics()
	gateway, err := New(Config{
		CoreURL:       mustURL(t, "http://127.0.0.1:1"),
		RatePerSecond: 0.01,
		RateBurst:     1,
		Metrics:       metrics,
	})
	if err != nil {
		t.Fatalf("gateway: %v", err)
	}
	handler := gateway.Handler()
	for index := 0; index < 2; index++ {
		recorder := httptest.NewRecorder()
		handler.ServeHTTP(recorder, httptest.NewRequest(http.MethodGet, "/healthz", nil))
	}
	body := scrape(t, metrics)
	if !strings.Contains(body, "confide_gateway_rate_limited_total 1") {
		t.Fatalf("rate limited counter missing:\n%s", body)
	}
	if !strings.Contains(body, `route="healthz",status="429"`) {
		t.Fatalf("rate limited request not recorded with status 429:\n%s", body)
	}
}
