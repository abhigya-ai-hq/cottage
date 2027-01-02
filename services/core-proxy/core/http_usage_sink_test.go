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

type usageReleaseCall struct {
	userID    string
	requestID string
	ctxErr    error
	deadline  bool
}

type fakeUsageSink struct {
	mu           sync.Mutex
	allowed      bool
	admitErr     error
	recordErr    error
	recordErrs   []error
	releaseErr   error
	admitCalls   []usageSinkCall
	recordCalls  []core.UsageRecord
	releaseCalls []usageReleaseCall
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
	index := len(m.recordCalls) - 1
	if index < len(m.recordErrs) {
		return m.recordErrs[index]
	}
	return m.recordErr
}

func (m *fakeUsageSink) Release(ctx context.Context, userID, requestID string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	_, hasDeadline := ctx.Deadline()
	m.releaseCalls = append(m.releaseCalls, usageReleaseCall{
		userID:    userID,
		requestID: requestID,
		ctxErr:    ctx.Err(),
		deadline:  hasDeadline,
	})
	return m.releaseErr
}

func (m *fakeUsageSink) snapshot() (admits []usageSinkCall, records []core.UsageRecord) {
	m.mu.Lock()
	defer m.mu.Unlock()
	return append([]usageSinkCall(nil), m.admitCalls...), append([]core.UsageRecord(nil), m.recordCalls...)
}

func (m *fakeUsageSink) releaseSnapshot() []usageReleaseCall {
	m.mu.Lock()
	defer m.mu.Unlock()
	return append([]usageReleaseCall(nil), m.releaseCalls...)
}

func (m *fakeUsageSink) waitReleases(t *testing.T, n int) []usageReleaseCall {
	t.Helper()
	deadline := time.Now().Add(2 * time.Second)
	for {
		releases := m.releaseSnapshot()
		if len(releases) >= n {
			return releases
		}
		if time.Now().After(deadline) {
			t.Fatalf("releases = %d, want %d", len(releases), n)
		}
		time.Sleep(5 * time.Millisecond)
	}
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
	var pathMu sync.Mutex
	var sinkPaths []string
	sinkServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		pathMu.Lock()
		sinkPaths = append(sinkPaths, r.URL.Path)
		pathMu.Unlock()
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
	pathMu.Lock()
	paths := append([]string(nil), sinkPaths...)
	pathMu.Unlock()
	if len(paths) != 1 || paths[0] != "/v1/admit" {
		t.Fatalf("sink paths = %v, want only admit", paths)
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
	if got := sealedError(t, plaintext); got.Code != "usage_denied" || got.Status != http.StatusPaymentRequired || got.Message != "usage is not allowed" {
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
	if releases := sink.releaseSnapshot(); len(releases) != 0 {
		t.Fatalf("releases = %+v, want none for denied admission", releases)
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
	if got := sealedError(t, plaintext); got.Code != "usage_sink_unavailable" || got.Status != http.StatusServiceUnavailable || got.Message != "usage sink is unavailable" {
		t.Fatalf("sealed error = %+v", got)
	}
	if strings.Contains(string(plaintext), "canary-admit-body-secret-token") {
		t.Fatalf("admit error leaked into sealed payload: %s", plaintext)
	}
	if h.upstream.Calls() != 0 {
		t.Fatal("a failed admission must not reach the upstream")
	}
	_, records := sink.snapshot()
	if len(records) != 0 {
		t.Fatalf("records=%d", len(records))
	}
	if releases := sink.releaseSnapshot(); len(releases) != 0 {
		t.Fatalf("releases = %+v, want none for failed admission", releases)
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

func TestUsageSinkUpstreamErrorReleases(t *testing.T) {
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
	releases := sink.waitReleases(t, 1)
	if len(releases) != 1 || releases[0].userID != "user-test-1" || releases[0].requestID != admits[0].requestID {
		t.Fatalf("releases = %+v, admit = %+v", releases, admits[0])
	}
	if releases[0].ctxErr != nil || !releases[0].deadline {
		t.Fatalf("release context not bounded background: %+v", releases[0])
	}
}

func TestUsageSinkNon2xxReleases(t *testing.T) {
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
	releases := sink.waitReleases(t, 1)
	if len(releases) != 1 || releases[0].userID != "user-test-1" || releases[0].requestID != admits[0].requestID {
		t.Fatalf("releases = %+v, admit = %+v", releases, admits[0])
	}
	if releases[0].ctxErr != nil || !releases[0].deadline {
		t.Fatalf("release context not bounded background: %+v", releases[0])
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
	records = sink.waitRecords(t, 2)
	if len(records) != 2 {
		t.Fatalf("record attempts = %d, want 2", len(records))
	}
	if records[1] != records[0] {
		t.Fatalf("retry record = %+v, want %+v", records[1], records[0])
	}
	if strings.Contains(logs, "canary-record-body-secret-token") {
		t.Fatalf("record error body leaked into logs: %s", logs)
	}
	if releases := sink.releaseSnapshot(); len(releases) != 0 {
		t.Fatalf("releases = %+v, want none for completed stream", releases)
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
	if releases := sink.releaseSnapshot(); len(releases) != 0 {
		t.Fatalf("models releases = %+v, want none", releases)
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
	if releases := sink2.releaseSnapshot(); len(releases) != 0 {
		t.Fatalf("speech releases = %+v, want none", releases)
	}
}

func TestUsageSinkRecordRetriesOnceAndSucceeds(t *testing.T) {
	sink := newFakeUsageSink()
	sink.recordErrs = []error{errors.New("transient record failure"), nil}
	h := newHarnessWithUsageSink(t, sink)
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
	records := sink.waitRecords(t, 2)
	if len(records) != 2 || records[0] != records[1] {
		t.Fatalf("records = %+v, want two identical attempts", records)
	}
	if logs := h.logContents(); strings.Contains(logs, "usage_sink_record_failed") {
		t.Fatalf("successful retry must not log record failure: %s", logs)
	}
	if releases := sink.releaseSnapshot(); len(releases) != 0 {
		t.Fatalf("releases = %+v, want none", releases)
	}
}

func TestUsageSinkReleaseFailureLogsBoundedClass(t *testing.T) {
	sink := newFakeUsageSink()
	sink.releaseErr = errors.New("canary-release-body-secret-token")
	h := newHarnessWithUsageSink(t, sink)
	h.upstream.configure(func(f *fakeUpstream) {
		f.status = http.StatusBadGateway
		f.body = `{"error":{"code":"upstream"}}`
		f.header = http.Header{"Content-Type": []string{"application/json"}}
	})
	stream, err := h.client.Do(context.Background(), h.token(t, farFuture(), "chat"), chatBody())
	if err != nil {
		t.Fatalf("do: %v", err)
	}
	if _, err := stream.ReadAll(); err != nil {
		t.Fatalf("read: %v", err)
	}
	logs := waitForLog(t, h, "usage_sink_release_failed", "class=other")
	if strings.Contains(logs, "canary-release-body-secret-token") {
		t.Fatalf("release error body leaked into logs: %s", logs)
	}
	sink.waitReleases(t, 1)
	if _, records := sink.snapshot(); len(records) != 0 {
		t.Fatalf("records = %+v, want none", records)
	}
}

func TestUsageSinkMidStreamFailureRecordsUsage(t *testing.T) {
	sink := newFakeUsageSink()
	h := newHarnessWithUsageSink(t, sink)
	h.upstream.configure(func(f *fakeUpstream) {
		f.body = "data: partial\n\n"
		f.bodyErr = errors.New("upstream stream ended unexpectedly")
		f.header = http.Header{
			"Content-Type":            []string{"text/event-stream"},
			"X-Tinfoil-Usage-Metrics": []string{"prompt_tokens=2,cost_usd=0.000123"},
		}
	})
	stream, err := h.client.Do(context.Background(), h.token(t, farFuture(), "chat"), chatBody())
	if err != nil {
		t.Fatalf("do: %v", err)
	}
	_, _ = stream.ReadAll()
	waitForLog(t, h, "outcome=stream_failed")
	records := sink.waitRecords(t, 1)
	record := records[0]
	if record.Action != "chat" || record.Model != "confide-core-v1" {
		t.Fatalf("record = %+v", record)
	}
	if record.CostMicros == nil || *record.CostMicros != 123 || record.PromptTokens == nil || *record.PromptTokens != 2 {
		t.Fatalf("record metrics = %+v", record)
	}
	if releases := sink.releaseSnapshot(); len(releases) != 0 {
		t.Fatalf("releases = %+v, want none after 2xx stream started", releases)
	}
}

func TestUsageSinkPreAdmitFailureMakesNoTerminalCalls(t *testing.T) {
	sink := newFakeUsageSink()
	h := newHarnessWithUsageSink(t, sink)
	stream, err := h.client.Do(context.Background(), "not.a.token", chatBody())
	if err != nil {
		t.Fatalf("do: %v", err)
	}
	plaintext, err := stream.ReadAll()
	if err != nil {
		t.Fatalf("read: %v", err)
	}
	if got := sealedError(t, plaintext); got.Code != "unauthorized" || got.Status != http.StatusUnauthorized {
		t.Fatalf("sealed error = %+v", got)
	}
	admits, records := sink.snapshot()
	if len(admits) != 0 || len(records) != 0 || len(sink.releaseSnapshot()) != 0 {
		t.Fatalf("pre-admit failure triggered sink calls: admits=%+v records=%+v releases=%+v", admits, records, sink.releaseSnapshot())
	}
	if h.upstream.Calls() != 0 {
		t.Fatal("a pre-admit failure must not reach the upstream")
	}
}
