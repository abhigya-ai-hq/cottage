//go:build !nitro && !off

package core_test

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"cottage.ai/core-proxy/core"
)

type usageSinkCall struct {
	userID    string
	requestID string
	action    string
	model     string
}

type fakeUsageSink struct {
	mu          sync.Mutex
	allowed     bool
	admitErr    error
	recordErr   error
	admitCalls  []usageSinkCall
	recordCalls []core.UsageRecord
}

func newFakeUsageSink() *fakeUsageSink {
	return &fakeUsageSink{allowed: true}
}

func (m *fakeUsageSink) Admit(ctx context.Context, userID, requestID, action, model string) (bool, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.admitCalls = append(m.admitCalls, usageSinkCall{userID: userID, requestID: requestID, action: action, model: model})
	if m.admitErr != nil {
		return false, m.admitErr
	}
	return m.allowed, nil
}

func (m *fakeUsageSink) Record(ctx context.Context, record core.UsageRecord) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.recordCalls = append(m.recordCalls, record)
	return m.recordErr
}

func (m *fakeUsageSink) snapshot() (admits []usageSinkCall, records []core.UsageRecord) {
	m.mu.Lock()
	defer m.mu.Unlock()
	return append([]usageSinkCall(nil), m.admitCalls...), append([]core.UsageRecord(nil), m.recordCalls...)
}

func (m *fakeUsageSink) waitRecords(t *testing.T, n int) []core.UsageRecord {
	t.Helper()
	deadline := time.Now().Add(2 * time.Second)
	for {
		_, records := m.snapshot()
		if len(records) >= n {
			return records
		}
		if time.Now().After(deadline) {
			t.Fatalf("records = %d, want %d", len(records), n)
		}
		time.Sleep(5 * time.Millisecond)
	}
}

func waitForLog(t *testing.T, h *harness, fragments ...string) string {
	t.Helper()
	deadline := time.Now().Add(2 * time.Second)
	for {
		logs := h.logContents()
		found := true
		for _, fragment := range fragments {
			if !strings.Contains(logs, fragment) {
				found = false
				break
			}
		}
		if found {
			return logs
		}
		if time.Now().After(deadline) {
			t.Fatalf("logs missing %q: %s", fragments, logs)
		}
		time.Sleep(5 * time.Millisecond)
	}
}

func (f *fakeUpstream) configure(mutate func(*fakeUpstream)) {
	f.mu.Lock()
	defer f.mu.Unlock()
	mutate(f)
}

func TestUsageSinkHTTPFailureLogsNoTokenOrURL(t *testing.T) {
	const token = "canary-http-sink-token-never-log"
	sinkServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusServiceUnavailable)
		_, _ = w.Write([]byte(`{"error":"` + token + `"}`))
	}))
	t.Cleanup(sinkServer.Close)
	sink, err := core.NewHTTPUsageSink(sinkServer.URL, token, sinkServer.Client())
	if err != nil {
		t.Fatalf("NewHTTPUsageSink: %v", err)
	}
	h := newHarnessWithUsageSink(t, sink)
	stream, err := h.client.Do(context.Background(), h.token(t, farFuture(), "chat"), chatBody())
	if err != nil {
		t.Fatalf("do: %v", err)
	}
	plaintext, err := stream.ReadAll()
	if err != nil {
		t.Fatalf("read: %v", err)
	}
	if got := sealedError(t, plaintext); got.Code != "usage_sink_unavailable" || got.Status != http.StatusServiceUnavailable {
		t.Fatalf("sealed error = %+v", got)
	}
	logs := waitForLog(t, h, "usage_sink_admit_failed")
	if strings.Contains(logs, token) || strings.Contains(logs, sinkServer.URL) {
		t.Fatalf("sink token or URL leaked into logs: %s", logs)
	}
	if h.upstream.Calls() != 0 {
		t.Fatal("a failed admission must not reach the upstream")
	}
}

func TestUsageSinkDeniedBlocksUpstreamAndSeals402(t *testing.T) {
	sink := newFakeUsageSink()
	sink.allowed = false
	h := newHarnessWithUsageSink(t, sink)
	stream, err := h.client.Do(context.Background(), h.token(t, farFuture(), "chat"), chatBody())
	if err != nil {
		t.Fatalf("do: %v", err)
	}
	plaintext, err := stream.ReadAll()
	if err != nil {
		t.Fatalf("read: %v", err)
	}
	if got := sealedError(t, plaintext); got.Code != "usage_denied" || got.Status != http.StatusPaymentRequired {
		t.Fatalf("sealed error = %+v", got)
	}
	lowered := strings.ToLower(string(plaintext))
	for _, forbidden := range []string{"plan", "quota", "subscription"} {
		if strings.Contains(lowered, forbidden) {
			t.Fatalf("denial leaked %q: %s", forbidden, plaintext)
		}
	}
	if h.upstream.Calls() != 0 {
		t.Fatal("a denied request must not reach the upstream")
	}
	admits, records := sink.snapshot()
	if len(admits) != 1 || len(records) != 0 {
		t.Fatalf("sink admits=%d records=%d", len(admits), len(records))
	}
	if admits[0].userID != "user-test-1" || admits[0].action != "chat" || admits[0].model != "confide-core-v1" || admits[0].requestID == "" {
		t.Fatalf("admit call = %+v", admits[0])
	}
}

func TestUsageSinkAdmitFailureSeals503(t *testing.T) {
	sink := newFakeUsageSink()
	sink.admitErr = errors.New("canary-admit-body-secret-token")
	h := newHarnessWithUsageSink(t, sink)
	stream, err := h.client.Do(context.Background(), h.token(t, farFuture(), "chat"), chatBody())
	if err != nil {
		t.Fatalf("do: %v", err)
	}
	plaintext, err := stream.ReadAll()
	if err != nil {
		t.Fatalf("read: %v", err)
	}
	if got := sealedError(t, plaintext); got.Code != "usage_sink_unavailable" || got.Status != http.StatusServiceUnavailable {
		t.Fatalf("sealed error = %+v", got)
	}
	if h.upstream.Calls() != 0 {
		t.Fatal("a failed admission must not reach the upstream")
	}
	_, records := sink.snapshot()
	if len(records) != 0 {
		t.Fatalf("records=%d", len(records))
	}
	logs := waitForLog(t, h, "usage_sink_admit_failed")
	if strings.Contains(logs, "canary-admit-body-secret-token") {
		t.Fatalf("admit error leaked into logs: %s", logs)
	}
}

func TestUsageSinkRecordsUsageFromHeaderAndTrailer(t *testing.T) {
	cost123 := int64(123)
	cost200 := int64(200)
	cost124 := int64(124)
	prompt2 := int64(2)
	prompt3 := int64(3)
	completion3 := int64(3)
	cases := []struct {
		name             string
		header           http.Header
		trailer          http.Header
		expectedCost     *int64
		expectedPrompt   *int64
		expectedComplete *int64
	}{
		{
			name: "header",
			header: http.Header{
				"Content-Type":            []string{"text/event-stream"},
				"X-Tinfoil-Usage-Metrics": []string{"prompt_tokens=2,cost_usd=0.000123"},
			},
			expectedCost:   &cost123,
			expectedPrompt: &prompt2,
		},
		{
			name: "trailer",
			header: http.Header{
				"Content-Type": []string{"text/event-stream"},
			},
			trailer: http.Header{
				"X-Tinfoil-Usage-Metrics": []string{"completion_tokens=3,cost_usd=0.000200"},
			},
			expectedCost:     &cost200,
			expectedComplete: &completion3,
		},
		{
			name: "tokens only",
			header: http.Header{
				"Content-Type":            []string{"text/event-stream"},
				"X-Tinfoil-Usage-Metrics": []string{"prompt_tokens=3,completion_tokens=3"},
			},
			expectedPrompt:   &prompt3,
			expectedComplete: &completion3,
		},
		{
			name:   "missing usage still records",
			header: http.Header{"Content-Type": []string{"text/event-stream"}},
		},
		{
			name: "unparseable usage still records without cost",
			header: http.Header{
				"Content-Type":            []string{"text/event-stream"},
				"X-Tinfoil-Usage-Metrics": []string{"cost_usd=not-a-number"},
			},
		},
		{
			name: "fractional micro rounds up",
			header: http.Header{
				"Content-Type":            []string{"text/event-stream"},
				"X-Tinfoil-Usage-Metrics": []string{"cost_usd=0.0001234"},
			},
			expectedCost: &cost124,
		},
	}
	for _, testCase := range cases {
		t.Run(testCase.name, func(t *testing.T) {
			sink := newFakeUsageSink()
			h := newHarnessWithUsageSink(t, sink)
			const upstreamBody = "data: one\n\ndata: [DONE]\n\n"
			h.upstream.configure(func(f *fakeUpstream) {
				f.body = upstreamBody
				f.header = testCase.header
				f.trailer = testCase.trailer
			})
			body := chatBody()
			stream, err := h.client.Do(context.Background(), h.token(t, farFuture(), "chat"), body)
			if err != nil {
				t.Fatalf("do: %v", err)
			}
			plaintext, err := stream.ReadAll()
			if err != nil {
				t.Fatalf("read: %v", err)
			}
			if string(plaintext) != upstreamBody {
				t.Fatalf("body = %q, want %q", plaintext, upstreamBody)
			}
			if h.upstream.Calls() != 1 {
				t.Fatalf("upstream calls = %d", h.upstream.Calls())
			}
			admits, _ := sink.snapshot()
			if len(admits) != 1 {
				t.Fatalf("admits = %d", len(admits))
			}
			records := sink.waitRecords(t, 1)
			record := records[0]
			if record.UserID != "user-test-1" || record.RequestID != admits[0].requestID {
				t.Fatalf("record = %+v, admit = %+v", record, admits[0])
			}
			if record.Action != "chat" || record.Model != "confide-core-v1" {
				t.Fatalf("record action/model = %+v", record)
			}
			assertOptionalInt64(t, "cost", record.CostMicros, testCase.expectedCost)
			assertOptionalInt64(t, "prompt tokens", record.PromptTokens, testCase.expectedPrompt)
			assertOptionalInt64(t, "completion tokens", record.CompletionTokens, testCase.expectedComplete)
			if strings.Contains(h.logContents(), canaryPrompt) {
				t.Fatalf("prompt leaked into logs: %s", h.logContents())
			}
		})
	}
}

func assertOptionalInt64(t *testing.T, name string, got, want *int64) {
	t.Helper()
	if got == nil || want == nil {
		if got != want {
			t.Fatalf("%s = %v, want %v", name, valueOf(got), valueOf(want))
		}
		return
	}
	if *got != *want {
		t.Fatalf("%s = %d, want %d", name, *got, *want)
	}
}

func valueOf(value *int64) any {
	if value == nil {
		return nil
	}
	return *value
}

func TestUsageSinkUpstreamErrorRecordsNothing(t *testing.T) {
	sink := newFakeUsageSink()
	h := newHarnessWithUsageSink(t, sink)
	h.upstream.configure(func(f *fakeUpstream) {
		f.failWith = errors.New("upstream unreachable")
	})
	stream, err := h.client.Do(context.Background(), h.token(t, farFuture(), "chat"), chatBody())
	if err != nil {
		t.Fatalf("do: %v", err)
	}
	plaintext, err := stream.ReadAll()
	if err != nil {
		t.Fatalf("read: %v", err)
	}
	if got := sealedError(t, plaintext); got.Code != "upstream_unavailable" || got.Status != http.StatusBadGateway {
		t.Fatalf("sealed error = %+v", got)
	}
	admits, records := sink.snapshot()
	if len(admits) != 1 || len(records) != 0 {
		t.Fatalf("admits=%d records=%d", len(admits), len(records))
	}
}

func TestUsageSinkNon2xxRecordsNothing(t *testing.T) {
	sink := newFakeUsageSink()
	h := newHarnessWithUsageSink(t, sink)
	h.upstream.configure(func(f *fakeUpstream) {
		f.status = http.StatusTooManyRequests
		f.body = `{"error":{"code":"rate_limit"}}`
		f.header = http.Header{
			"Content-Type":            []string{"application/json"},
			"Retry-After":             []string{"12"},
			"X-Tinfoil-Usage-Metrics": []string{"cost_usd=0.000100"},
		}
	})
	stream, err := h.client.Do(context.Background(), h.token(t, farFuture(), "chat"), chatBody())
	if err != nil {
		t.Fatalf("do: %v", err)
	}
	head, ok := stream.Head()
	if !ok || head.Status != http.StatusTooManyRequests || head.Headers["retry-after"] != "12" {
		t.Fatalf("head = %+v, ok = %v", head, ok)
	}
	plaintext, err := stream.ReadAll()
	if err != nil {
		t.Fatalf("read: %v", err)
	}
	if string(plaintext) != `{"error":{"code":"rate_limit"}}` {
		t.Fatalf("body = %q", plaintext)
	}
	admits, records := sink.snapshot()
	if len(admits) != 1 || len(records) != 0 {
		t.Fatalf("admits=%d records=%d", len(admits), len(records))
	}
}

func TestUsageSinkRecordFailureLogsBoundedClass(t *testing.T) {
	sink := newFakeUsageSink()
	sink.recordErr = errors.New("canary-record-body-secret-token")
	h := newHarnessWithUsageSink(t, sink)
	h.upstream.configure(func(f *fakeUpstream) {
		f.header = http.Header{
			"Content-Type":            []string{"text/event-stream"},
			"X-Tinfoil-Usage-Metrics": []string{"cost_usd=0.000123"},
		}
	})
	stream, err := h.client.Do(context.Background(), h.token(t, farFuture(), "chat"), chatBody())
	if err != nil {
		t.Fatalf("do: %v", err)
	}
	plaintext, err := stream.ReadAll()
	if err != nil {
		t.Fatalf("read: %v", err)
	}
	if string(plaintext) != "data: one\n\ndata: two\n\ndata: [DONE]\n\n" {
		t.Fatalf("body = %q", plaintext)
	}
	records := sink.waitRecords(t, 1)
	if records[0].CostMicros == nil || *records[0].CostMicros != 123 {
		t.Fatalf("record = %+v", records[0])
	}
	logs := waitForLog(t, h, "usage_sink_record_failed", "class=other")
	if strings.Contains(logs, "canary-record-body-secret-token") {
		t.Fatalf("record error body leaked into logs: %s", logs)
	}
}

func TestUsageSinkModelsAndSpeech(t *testing.T) {
	sink := newFakeUsageSink()
	h := newHarnessWithUsageSink(t, sink)
	h.upstream.configure(func(f *fakeUpstream) {
		f.body = `{"object":"list","data":[{"id":"confide-core-v1"}]}`
		f.header = http.Header{"Content-Type": []string{"application/json"}}
	})
	stream, err := h.client.DoRoute(context.Background(), core.RouteModels, h.token(t, farFuture(), "chat"), []byte(`{}`))
	if err != nil {
		t.Fatalf("models do: %v", err)
	}
	head, ok := stream.Head()
	if !ok || head.Status != http.StatusOK {
		t.Fatalf("models head = %+v", head)
	}
	plaintext, err := stream.ReadAll()
	if err != nil || string(plaintext) != `{"object":"list","data":[{"id":"confide-core-v1"}]}` {
		t.Fatalf("models body = %q err = %v", plaintext, err)
	}
	admits, _ := sink.snapshot()
	if len(admits) != 1 || admits[0].action != "models" || admits[0].model != "" {
		t.Fatalf("models admit = %+v", admits)
	}
	records := sink.waitRecords(t, 1)
	if records[0].Action != "models" || records[0].Model != "" || records[0].CostMicros != nil {
		t.Fatalf("models record = %+v", records[0])
	}

	// Speech uses the same sealed path with its own action and model.
	sink2 := newFakeUsageSink()
	h2 := newHarnessWithUsageSink(t, sink2)
	h2.upstream.configure(func(f *fakeUpstream) {
		f.body = "RIFFdata"
		f.header = http.Header{
			"Content-Type":            []string{"audio/wav"},
			"X-Tinfoil-Usage-Metrics": []string{"cost_usd=0.0000456"},
		}
	})
	stream, err = h2.client.DoRoute(context.Background(), core.RouteSpeech, h2.token(t, farFuture(), "chat"), []byte(`{"model":"voxtral-tts","input":"hello"}`))
	if err != nil {
		t.Fatalf("speech do: %v", err)
	}
	plaintext, err = stream.ReadAll()
	if err != nil || string(plaintext) != "RIFFdata" {
		t.Fatalf("speech body = %q err = %v", plaintext, err)
	}
	admits2, _ := sink2.snapshot()
	if len(admits2) != 1 || admits2[0].action != "speech" || admits2[0].model != "voxtral-tts" {
		t.Fatalf("speech admit = %+v", admits2)
	}
	records2 := sink2.waitRecords(t, 1)
	if records2[0].Action != "speech" || records2[0].Model != "voxtral-tts" || records2[0].CostMicros == nil || *records2[0].CostMicros != 46 {
		t.Fatalf("speech record = %+v", records2[0])
	}
}
