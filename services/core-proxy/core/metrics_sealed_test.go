//go:build !nitro

package core

import (
	"bytes"
	"crypto/ed25519"
	"crypto/rand"
	"errors"
	"io"
	"net/http"
	"strings"
	"testing"
	"time"
)

func (e *metricsEnv) seal(t *testing.T, route Route, requestID string, issuedAt int64, token string, body []byte) ([]byte, *sender) {
	t.Helper()
	sender, err := newSender(e.server.sessionID, e.server.SessionPublicKey())
	if err != nil {
		t.Fatalf("sender: %v", err)
	}
	envelope, err := buildEnvelope(route, requestID, issuedAt, token, body)
	if err != nil {
		t.Fatalf("envelope: %v", err)
	}
	sealed, err := sender.sealRequest(envelope)
	if err != nil {
		t.Fatalf("seal: %v", err)
	}
	return sealed, sender
}

func (e *metricsEnv) postSealed(t *testing.T, route Route, sealed []byte, sender *sender) int {
	t.Helper()
	request, err := http.NewRequest(http.MethodPost, e.public.URL+route.Path(), strings.NewReader(string(sealed)))
	if err != nil {
		t.Fatalf("request: %v", err)
	}
	request.Header.Set("Content-Type", ContentTypeEnvelope)
	request.Header.Set(HeaderSession, encodeBase64URL(e.server.sessionID))
	request.Header.Set(HeaderEnc, encodeBase64URL(sender.enc))
	response, err := http.DefaultClient.Do(request)
	if err != nil {
		t.Fatalf("do: %v", err)
	}
	defer response.Body.Close()
	_, _ = io.Copy(io.Discard, response.Body)
	return response.StatusCode
}

func assertNoMetric(t *testing.T, samples []metricSample, name string, labels map[string]string) {
	t.Helper()
	if value, ok := findSample(samples, name, labels); ok {
		t.Fatalf("unexpected metric %s%v = %v", name, labels, value)
	}
}

func TestMetricsSealedRoutesAndNoLeakage(t *testing.T) {
	env := newMetricsEnv(t)
	now := time.Now()
	const (
		canaryEmail     = "canary-user-email@example.test"
		canaryPrompt    = "canary-sealed-prompt-do-not-export"
		canaryModelBody = "canary-model-body-do-not-export"
		canarySpeech    = "canary-speech-input-do-not-export"
		canaryQuery     = "canary-query-do-not-export"
		chatRequestID   = "11111111-2222-4333-8444-555555555555"
		modelsRequestID = "22222222-3333-4444-8555-666666666666"
		speechRequestID = "33333333-4444-4555-8666-777777777777"
	)
	token := env.token(t, canaryEmail, now.Add(time.Hour).Unix(), "chat")

	routes := []struct {
		route     Route
		requestID string
		body      []byte
	}{
		{RouteChat, chatRequestID, []byte(`{"model":"confide-core-v1","stream":true,"messages":[{"role":"user","content":"` + canaryPrompt + `"}]}`)},
		{RouteModels, modelsRequestID, []byte(`{"model":"` + canaryModelBody + `"}`)},
		{RouteSpeech, speechRequestID, []byte(`{"model":"voxtral-tts","input":"` + canarySpeech + `"}`)},
	}
	for _, testCase := range routes {
		sealed, sender := env.seal(t, testCase.route, testCase.requestID, now.Unix(), token, testCase.body)
		if status := env.postSealed(t, testCase.route, sealed, sender); status != http.StatusOK {
			t.Fatalf("%s outer status = %d, want 200", testCase.route, status)
		}
	}
	if calls := env.upstream.callCount(); calls != 3 {
		t.Fatalf("upstream calls = %d, want 3", calls)
	}
	response, err := http.Get(env.public.URL + "/search?q=" + canaryQuery)
	if err != nil {
		t.Fatalf("search: %v", err)
	}
	response.Body.Close()

	raw, samples := scrapeMetrics(t, env.metrics.URL+"/metrics")
	for _, route := range []string{"chat", "models", "speech"} {
		assertMetric(t, samples, "cottage_core_requests_total", map[string]string{"route": route, "outcome": "ok", "status": "200"}, 1)
		assertMetric(t, samples, "cottage_core_request_duration_seconds_count", map[string]string{"route": route}, 1)
		assertMetric(t, samples, "cottage_core_upstream_duration_seconds_count", map[string]string{"route": route}, 1)
		assertNoMetric(t, samples, "cottage_core_upstream_failures_total", map[string]string{"route": route})
	}
	assertMetric(t, samples, "cottage_core_requests_total", map[string]string{"route": "other", "outcome": "http_error", "status": "404"}, 1)
	assertMetric(t, samples, "cottage_core_requests_in_flight", nil, 0)

	canaries := []string{
		canaryEmail,
		canaryPrompt,
		canaryModelBody,
		canarySpeech,
		canaryQuery,
		chatRequestID,
		modelsRequestID,
		speechRequestID,
		token,
	}
	for _, canary := range canaries {
		if strings.Contains(raw, canary) {
			t.Fatalf("user data leaked into metrics: %q", canary)
		}
	}
	for _, forbiddenLabel := range []string{"request_id=", "token=", "subject=", "email=", "path=", "query=", "body=", "prompt="} {
		if strings.Contains(raw, forbiddenLabel) {
			t.Fatalf("forbidden label key in metrics: %q", forbiddenLabel)
		}
	}
}

func TestMetricsRejectsMalformedAndOversizedRequests(t *testing.T) {
	t.Run("missing sealed headers", func(t *testing.T) {
		env := newMetricsEnv(t)
		response, err := http.Post(env.public.URL+RouteChat.Path(), "application/json", strings.NewReader(`{}`))
		if err != nil {
			t.Fatalf("post: %v", err)
		}
		response.Body.Close()
		if response.StatusCode != http.StatusBadRequest {
			t.Fatalf("status = %d, want 400", response.StatusCode)
		}
		_, samples := scrapeMetrics(t, env.metrics.URL+"/metrics")
		assertMetric(t, samples, "cottage_core_requests_total", map[string]string{"route": "chat", "outcome": "http_error", "status": "400"}, 1)
		if calls := env.upstream.callCount(); calls != 0 {
			t.Fatalf("upstream calls = %d, want 0", calls)
		}
	})

	t.Run("oversized sealed body", func(t *testing.T) {
		env := newMetricsEnv(t)
		now := time.Now()
		token := env.token(t, "user-test-1", now.Add(time.Hour).Unix(), "chat")
		_, sender := env.seal(t, RouteChat, "11111111-2222-4333-8444-555555555555", now.Unix(), token, []byte(`{}`))
		request, err := http.NewRequest(http.MethodPost, env.public.URL+RouteChat.Path(), bytes.NewReader(make([]byte, MaxSealedRequest+1)))
		if err != nil {
			t.Fatalf("request: %v", err)
		}
		request.Header.Set("Content-Type", ContentTypeEnvelope)
		request.Header.Set(HeaderSession, encodeBase64URL(env.server.sessionID))
		request.Header.Set(HeaderEnc, encodeBase64URL(sender.enc))
		response, err := http.DefaultClient.Do(request)
		if err != nil {
			t.Fatalf("do: %v", err)
		}
		_, _ = io.Copy(io.Discard, response.Body)
		response.Body.Close()
		if response.StatusCode != http.StatusOK {
			t.Fatalf("outer status = %d, want 200 (sealed error frame)", response.StatusCode)
		}
		_, samples := scrapeMetrics(t, env.metrics.URL+"/metrics")
		assertMetric(t, samples, "cottage_core_requests_total", map[string]string{"route": "chat", "outcome": "sealed_error", "status": "413"}, 1)
		if calls := env.upstream.callCount(); calls != 0 {
			t.Fatalf("upstream calls = %d, want 0", calls)
		}
	})
}

func TestMetricsEntitlementFailureReasons(t *testing.T) {
	now := time.Now()
	_, stranger, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatalf("stranger key: %v", err)
	}
	const canaryEmail = "canary-entitlement-email@example.test"
	const canaryPrompt = "canary-entitlement-prompt-do-not-export"

	cases := []struct {
		name   string
		token  func(t *testing.T, env *metricsEnv) string
		reason string
	}{
		{
			name: "expired",
			token: func(t *testing.T, env *metricsEnv) string {
				return env.token(t, canaryEmail, now.Add(-time.Minute).Unix(), "chat")
			},
			reason: entitlementReasonExpired,
		},
		{
			name: "wrong scope",
			token: func(t *testing.T, env *metricsEnv) string {
				return env.token(t, canaryEmail, now.Add(time.Hour).Unix(), "models")
			},
			reason: entitlementReasonWrongScope,
		},
		{
			name: "bad signature",
			token: func(t *testing.T, env *metricsEnv) string {
				token, err := IssueEntitlement(stranger, canaryEmail, now.Add(time.Hour).Unix(), "chat")
				if err != nil {
					t.Fatalf("token: %v", err)
				}
				return token
			},
			reason: entitlementReasonBadSignature,
		},
		{
			name: "malformed",
			token: func(t *testing.T, env *metricsEnv) string {
				return "not-a-token"
			},
			reason: entitlementReasonMalformed,
		},
	}
	for _, testCase := range cases {
		t.Run(testCase.name, func(t *testing.T) {
			env := newMetricsEnv(t)
			token := testCase.token(t, env)
			sealed, sender := env.seal(t, RouteChat, "44444444-5555-4666-8777-888888888888", now.Unix(), token, []byte(`{"messages":[{"content":"`+canaryPrompt+`"}]}`))
			if status := env.postSealed(t, RouteChat, sealed, sender); status != http.StatusOK {
				t.Fatalf("outer status = %d, want 200 (sealed error frame)", status)
			}
			if calls := env.upstream.callCount(); calls != 0 {
				t.Fatalf("upstream calls = %d, want 0", calls)
			}
			raw, samples := scrapeMetrics(t, env.metrics.URL+"/metrics")
			assertMetric(t, samples, "cottage_core_requests_total", map[string]string{"route": "chat", "outcome": "sealed_error", "status": "401"}, 1)
			assertMetric(t, samples, "cottage_core_entitlement_failures_total", map[string]string{"reason": testCase.reason}, 1)
			assertMetric(t, samples, "cottage_core_requests_in_flight", nil, 0)
			for _, canary := range []string{canaryEmail, canaryPrompt, token} {
				if len(canary) > 8 && strings.Contains(raw, canary) {
					t.Fatalf("user data leaked into metrics: %q", canary)
				}
			}
		})
	}
}

func TestMetricsReplayRejections(t *testing.T) {
	now := time.Now()
	const validRequestID = "55555555-6666-4777-8888-999999999999"

	t.Run("enc reuse", func(t *testing.T) {
		env := newMetricsEnv(t)
		token := env.token(t, "user-test-1", now.Add(time.Hour).Unix(), "chat")
		sealed, sender := env.seal(t, RouteChat, validRequestID, now.Unix(), token, []byte(`{"model":"m"}`))
		if status := env.postSealed(t, RouteChat, sealed, sender); status != http.StatusOK {
			t.Fatalf("first outer status = %d", status)
		}
		if status := env.postSealed(t, RouteChat, sealed, sender); status != http.StatusOK {
			t.Fatalf("second outer status = %d", status)
		}
		raw, samples := scrapeMetrics(t, env.metrics.URL+"/metrics")
		assertMetric(t, samples, "cottage_core_requests_total", map[string]string{"route": "chat", "outcome": "ok", "status": "200"}, 1)
		assertMetric(t, samples, "cottage_core_requests_total", map[string]string{"route": "chat", "outcome": "sealed_error", "status": "409"}, 1)
		assertMetric(t, samples, "cottage_core_replay_rejections_total", map[string]string{"reason": replayReasonEnc}, 1)
		assertNoMetric(t, samples, "cottage_core_replay_rejections_total", map[string]string{"reason": replayReasonRequestID})
		if calls := env.upstream.callCount(); calls != 1 {
			t.Fatalf("upstream calls = %d, want 1", calls)
		}
		if strings.Contains(raw, validRequestID) {
			t.Fatal("request id leaked into metrics")
		}
	})

	t.Run("request id replay", func(t *testing.T) {
		env := newMetricsEnv(t)
		token := env.token(t, "user-test-1", now.Add(time.Hour).Unix(), "chat")
		first, firstSender := env.seal(t, RouteChat, validRequestID, now.Unix(), token, []byte(`{"model":"m"}`))
		second, secondSender := env.seal(t, RouteChat, validRequestID, now.Unix(), token, []byte(`{"model":"m"}`))
		if status := env.postSealed(t, RouteChat, first, firstSender); status != http.StatusOK {
			t.Fatalf("first outer status = %d", status)
		}
		if status := env.postSealed(t, RouteChat, second, secondSender); status != http.StatusOK {
			t.Fatalf("second outer status = %d", status)
		}
		raw, samples := scrapeMetrics(t, env.metrics.URL+"/metrics")
		assertMetric(t, samples, "cottage_core_requests_total", map[string]string{"route": "chat", "outcome": "ok", "status": "200"}, 1)
		assertMetric(t, samples, "cottage_core_requests_total", map[string]string{"route": "chat", "outcome": "sealed_error", "status": "409"}, 1)
		assertMetric(t, samples, "cottage_core_replay_rejections_total", map[string]string{"reason": replayReasonRequestID}, 1)
		assertNoMetric(t, samples, "cottage_core_replay_rejections_total", map[string]string{"reason": replayReasonEnc})
		if calls := env.upstream.callCount(); calls != 1 {
			t.Fatalf("upstream calls = %d, want 1", calls)
		}
		if strings.Contains(raw, validRequestID) {
			t.Fatal("request id leaked into metrics")
		}
	})

	t.Run("enc set full is overloaded", func(t *testing.T) {
		env := newMetricsEnv(t)
		env.server.encs = newSeenSet(1, EncTTLSeconds*time.Second)
		token := env.token(t, "user-test-1", now.Add(time.Hour).Unix(), "chat")
		first, firstSender := env.seal(t, RouteChat, "66666666-7777-4888-9999-aaaaaaaaaaaa", now.Unix(), token, []byte(`{"model":"m"}`))
		second, secondSender := env.seal(t, RouteChat, "77777777-8888-4999-aaaa-bbbbbbbbbbbb", now.Unix(), token, []byte(`{"model":"m"}`))
		if status := env.postSealed(t, RouteChat, first, firstSender); status != http.StatusOK {
			t.Fatalf("first outer status = %d", status)
		}
		if status := env.postSealed(t, RouteChat, second, secondSender); status != http.StatusOK {
			t.Fatalf("second outer status = %d", status)
		}
		_, samples := scrapeMetrics(t, env.metrics.URL+"/metrics")
		assertMetric(t, samples, "cottage_core_requests_total", map[string]string{"route": "chat", "outcome": "ok", "status": "200"}, 1)
		assertMetric(t, samples, "cottage_core_requests_total", map[string]string{"route": "chat", "outcome": "sealed_error", "status": "503"}, 1)
		assertMetric(t, samples, "cottage_core_replay_rejections_total", map[string]string{"reason": replayReasonEnc}, 1)
		if calls := env.upstream.callCount(); calls != 1 {
			t.Fatalf("upstream calls = %d, want 1", calls)
		}
	})
}

func TestMetricsUpstreamFailuresAndNon2xx(t *testing.T) {
	now := time.Now()

	t.Run("upstream error", func(t *testing.T) {
		env := newMetricsEnv(t)
		const upstreamError = "canary-upstream-error-secret"
		env.upstream.configure(0, nil, errors.New(upstreamError))
		token := env.token(t, "user-test-1", now.Add(time.Hour).Unix(), "chat")
		sealed, sender := env.seal(t, RouteChat, "88888888-9999-4aaa-bbbb-cccccccccccc", now.Unix(), token, []byte(`{"model":"m"}`))
		if status := env.postSealed(t, RouteChat, sealed, sender); status != http.StatusOK {
			t.Fatalf("outer status = %d, want 200 (sealed error frame)", status)
		}
		raw, samples := scrapeMetrics(t, env.metrics.URL+"/metrics")
		assertMetric(t, samples, "cottage_core_requests_total", map[string]string{"route": "chat", "outcome": "sealed_error", "status": "502"}, 1)
		assertMetric(t, samples, "cottage_core_upstream_failures_total", map[string]string{"route": "chat"}, 1)
		assertMetric(t, samples, "cottage_core_upstream_duration_seconds_count", map[string]string{"route": "chat"}, 1)
		if strings.Contains(raw, upstreamError) {
			t.Fatal("upstream error text leaked into metrics")
		}
	})

	t.Run("upstream non 2xx", func(t *testing.T) {
		env := newMetricsEnv(t)
		const upstreamBody = "canary-upstream-body-secret"
		env.upstream.configure(http.StatusTooManyRequests, []byte(`{"error":"`+upstreamBody+`"}`), nil)
		token := env.token(t, "user-test-1", now.Add(time.Hour).Unix(), "chat")
		sealed, sender := env.seal(t, RouteChat, "99999999-aaaa-4bbb-cccc-dddddddddddd", now.Unix(), token, []byte(`{"model":"m"}`))
		if status := env.postSealed(t, RouteChat, sealed, sender); status != http.StatusOK {
			t.Fatalf("outer status = %d, want 200 (sealed head frame)", status)
		}
		raw, samples := scrapeMetrics(t, env.metrics.URL+"/metrics")
		assertMetric(t, samples, "cottage_core_requests_total", map[string]string{"route": "chat", "outcome": "upstream_non_2xx", "status": "429"}, 1)
		assertMetric(t, samples, "cottage_core_upstream_failures_total", map[string]string{"route": "chat"}, 1)
		assertMetric(t, samples, "cottage_core_upstream_duration_seconds_count", map[string]string{"route": "chat"}, 1)
		if strings.Contains(raw, upstreamBody) {
			t.Fatal("upstream body text leaked into metrics")
		}
	})
}
