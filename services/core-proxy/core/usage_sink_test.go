package core

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

const testSinkToken = "canary-usage-sink-token-never-log"

type sinkRequest struct {
	method string
	path   string
	header http.Header
	body   map[string]json.RawMessage
}

func newSinkRecorder(t *testing.T, status int, responses ...string) (*httptest.Server, func() []sinkRequest) {
	t.Helper()
	var mu sync.Mutex
	var requests []sinkRequest
	index := 0
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		raw, _ := io.ReadAll(r.Body)
		var body map[string]json.RawMessage
		_ = json.Unmarshal(raw, &body)
		mu.Lock()
		requests = append(requests, sinkRequest{
			method: r.Method,
			path:   r.URL.Path,
			header: r.Header.Clone(),
			body:   body,
		})
		response := `{"ok":true}`
		if len(responses) > 0 {
			response = responses[index%len(responses)]
			index++
		}
		mu.Unlock()
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(status)
		_, _ = w.Write([]byte(response))
	}))
	t.Cleanup(server.Close)
	return server, func() []sinkRequest {
		mu.Lock()
		defer mu.Unlock()
		return append([]sinkRequest(nil), requests...)
	}
}

func assertSinkJSONString(t *testing.T, body map[string]json.RawMessage, key, want string) {
	t.Helper()
	var got string
	if err := json.Unmarshal(body[key], &got); err != nil {
		t.Fatalf("%s is not a string: %s", key, body[key])
	}
	if got != want {
		t.Fatalf("%s = %q, want %q", key, got, want)
	}
}

func assertSinkJSONInt(t *testing.T, body map[string]json.RawMessage, key string, want int64) {
	t.Helper()
	var got int64
	if err := json.Unmarshal(body[key], &got); err != nil {
		t.Fatalf("%s is not an integer: %s", key, body[key])
	}
	if got != want {
		t.Fatalf("%s = %d, want %d", key, got, want)
	}
}

func TestHTTPUsageSinkAdmitRequestShapeAndSuccess(t *testing.T) {
	server, recorded := newSinkRecorder(t, http.StatusOK, `{"allowed":true}`)
	sink, err := NewHTTPUsageSink(server.URL+"/", testSinkToken, server.Client())
	if err != nil {
		t.Fatalf("NewHTTPUsageSink: %v", err)
	}
	allowed, err := sink.Admit(context.Background(), "user-1", "req-1", "chat", "confide-core-v1")
	if err != nil {
		t.Fatalf("Admit: %v", err)
	}
	if !allowed {
		t.Fatal("Admit must report allowed")
	}
	if allowed, err := sink.Admit(context.Background(), "user-1", "req-2", "models", ""); err != nil || !allowed {
		t.Fatalf("Admit models = %v, %v", allowed, err)
	}
	requests := recorded()
	if len(requests) != 2 {
		t.Fatalf("requests = %d", len(requests))
	}
	first := requests[0]
	if first.method != http.MethodPost || first.path != "/v1/admit" {
		t.Fatalf("request = %s %s", first.method, first.path)
	}
	if first.header.Get("Authorization") != "Bearer "+testSinkToken {
		t.Fatalf("authorization header = %q", first.header.Get("Authorization"))
	}
	if first.header.Get("Content-Type") != "application/json" {
		t.Fatalf("content type = %q", first.header.Get("Content-Type"))
	}
	assertSinkJSONString(t, first.body, "userId", "user-1")
	assertSinkJSONString(t, first.body, "requestId", "req-1")
	assertSinkJSONString(t, first.body, "action", "chat")
	assertSinkJSONString(t, first.body, "model", "confide-core-v1")
	if len(first.body) != 4 {
		t.Fatalf("admit body fields = %v", first.body)
	}
	second := requests[1]
	if string(second.body["model"]) != "null" {
		t.Fatalf("missing model encoded as %s, want null", second.body["model"])
	}
	assertSinkJSONString(t, second.body, "action", "models")
}

func TestHTTPUsageSinkAdmitDenied(t *testing.T) {
	server, _ := newSinkRecorder(t, http.StatusOK, `{"allowed":false}`)
	sink, err := NewHTTPUsageSink(server.URL, testSinkToken, server.Client())
	if err != nil {
		t.Fatalf("NewHTTPUsageSink: %v", err)
	}
	allowed, err := sink.Admit(context.Background(), "user-1", "req-1", "chat", "m")
	if err != nil {
		t.Fatalf("Admit: %v", err)
	}
	if allowed {
		t.Fatal("Admit must report denied")
	}
}

func TestHTTPUsageSinkAdmitErrorsFailClosed(t *testing.T) {
	server, _ := newSinkRecorder(t, http.StatusServiceUnavailable, `{"error":"down"}`)
	sink, err := NewHTTPUsageSink(server.URL, testSinkToken, server.Client())
	if err != nil {
		t.Fatalf("NewHTTPUsageSink: %v", err)
	}
	if _, err := sink.Admit(context.Background(), "user-1", "req-1", "chat", "m"); err == nil {
		t.Fatal("503 must return an error")
	} else if usageSinkFailureClass(err) != "status" {
		t.Fatalf("503 class = %q, want status", usageSinkFailureClass(err))
	}

	release := make(chan struct{})
	slow := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		<-release
	}))
	t.Cleanup(slow.Close)
	t.Cleanup(func() { close(release) })
	slowSink, err := NewHTTPUsageSink(slow.URL, testSinkToken, slow.Client())
	if err != nil {
		t.Fatalf("NewHTTPUsageSink slow: %v", err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 40*time.Millisecond)
	defer cancel()
	_, err = slowSink.Admit(ctx, "user-1", "req-1", "chat", "m")
	if err == nil {
		t.Fatal("timeout must fail closed")
	}
	if usageSinkFailureClass(err) != "timeout" {
		t.Fatalf("class = %q, want timeout", usageSinkFailureClass(err))
	}
}

func TestHTTPUsageSinkStrictAdmitResponses(t *testing.T) {
	responses := []string{
		`{"allowed":true,`,
		`{}`,
		`{"allowed":"true"}`,
		`{"allowed":true,"extra":1}`,
		`{"allowed":true} trailing`,
		`{"allowed":true}{"allowed":false}`,
		`null`,
		`{"allowed":true}` + strings.Repeat(" ", 64<<10),
	}
	for _, response := range responses {
		server, _ := newSinkRecorder(t, http.StatusOK, response)
		sink, err := NewHTTPUsageSink(server.URL, testSinkToken, server.Client())
		if err != nil {
			t.Fatalf("NewHTTPUsageSink: %v", err)
		}
		if _, err := sink.Admit(context.Background(), "user-1", "req-1", "chat", "m"); err == nil {
			t.Fatalf("response %q must be rejected", response)
		}
	}
}

func TestHTTPUsageSinkRecordRequestShapeAndSuccess(t *testing.T) {
	server, recorded := newSinkRecorder(t, http.StatusOK, `{"ok":true}`, `{"ok":true}`)
	sink, err := NewHTTPUsageSink(server.URL, testSinkToken, server.Client())
	if err != nil {
		t.Fatalf("NewHTTPUsageSink: %v", err)
	}
	cost := int64(123)
	promptTokens := int64(2)
	completionTokens := int64(3)
	record := UsageRecord{
		UserID:           "user-1",
		RequestID:        "req-1",
		Action:           "chat",
		Model:            "confide-core-v1",
		CostMicros:       &cost,
		PromptTokens:     &promptTokens,
		CompletionTokens: &completionTokens,
	}
	if err := sink.Record(context.Background(), record); err != nil {
		t.Fatalf("Record: %v", err)
	}
	if err := sink.Record(context.Background(), UsageRecord{
		UserID:    "user-1",
		RequestID: "req-2",
		Action:    "web_search",
	}); err != nil {
		t.Fatalf("Record minimal: %v", err)
	}
	requests := recorded()
	if len(requests) != 2 {
		t.Fatalf("requests = %d", len(requests))
	}
	first := requests[0]
	if first.method != http.MethodPost || first.path != "/v1/record" {
		t.Fatalf("request = %s %s", first.method, first.path)
	}
	if first.header.Get("Authorization") != "Bearer "+testSinkToken {
		t.Fatalf("authorization header = %q", first.header.Get("Authorization"))
	}
	assertSinkJSONString(t, first.body, "userId", "user-1")
	assertSinkJSONString(t, first.body, "requestId", "req-1")
	assertSinkJSONString(t, first.body, "action", "chat")
	assertSinkJSONString(t, first.body, "model", "confide-core-v1")
	assertSinkJSONInt(t, first.body, "costMicros", 123)
	assertSinkJSONInt(t, first.body, "promptTokens", 2)
	assertSinkJSONInt(t, first.body, "completionTokens", 3)
	if len(first.body) != 7 {
		t.Fatalf("record body fields = %v", first.body)
	}
	second := requests[1]
	assertSinkJSONString(t, second.body, "action", "web_search")
	if string(second.body["model"]) != "null" {
		t.Fatalf("missing model encoded as %s, want null", second.body["model"])
	}
	if len(second.body) != 4 {
		t.Fatalf("minimal record body fields = %v", second.body)
	}
}

func TestHTTPUsageSinkRecordValidationAndErrors(t *testing.T) {
	server, recorded := newSinkRecorder(t, http.StatusOK, `{"ok":true}`)
	sink, err := NewHTTPUsageSink(server.URL, testSinkToken, server.Client())
	if err != nil {
		t.Fatalf("NewHTTPUsageSink: %v", err)
	}
	negative := int64(-1)
	for _, record := range []UsageRecord{
		{UserID: "u", RequestID: "r", Action: "chat", CostMicros: &negative},
		{UserID: "u", RequestID: "r", Action: "chat", PromptTokens: &negative},
		{UserID: "u", RequestID: "r", Action: "chat", CompletionTokens: &negative},
	} {
		if err := sink.Record(context.Background(), record); err == nil {
			t.Fatalf("record %+v must be rejected locally", record)
		}
	}
	if len(recorded()) != 0 {
		t.Fatal("locally rejected records must not reach the sink")
	}

	for _, status := range []int{http.StatusNotFound, http.StatusInternalServerError} {
		rejected, _ := newSinkRecorder(t, status, `{"ok":true}`)
		rejectedSink, err := NewHTTPUsageSink(rejected.URL, testSinkToken, rejected.Client())
		if err != nil {
			t.Fatalf("NewHTTPUsageSink: %v", err)
		}
		if err := rejectedSink.Record(context.Background(), UsageRecord{UserID: "u", RequestID: "r", Action: "chat"}); err == nil {
			t.Fatalf("%d record must return an error", status)
		}
	}

	for _, response := range []string{
		`{"ok":false}`,
		`{}`,
		`{"ok":true,`,
		`{"ok":true,"extra":1}`,
		`{"ok":true} trailing`,
		`{"ok":true}{"ok":true}`,
		`{"ok":true}` + strings.Repeat(" ", 64<<10),
	} {
		bad, _ := newSinkRecorder(t, http.StatusOK, response)
		badSink, err := NewHTTPUsageSink(bad.URL, testSinkToken, bad.Client())
		if err != nil {
			t.Fatalf("NewHTTPUsageSink: %v", err)
		}
		if err := badSink.Record(context.Background(), UsageRecord{UserID: "u", RequestID: "r", Action: "chat"}); err == nil {
			t.Fatalf("record response %q must be rejected", response)
		}
	}
}

func TestHTTPUsageSinkReleaseRequestShapeAndSuccess(t *testing.T) {
	server, recorded := newSinkRecorder(t, http.StatusOK, `{"ok":true}`, `{"ok":true}`)
	sink, err := NewHTTPUsageSink(server.URL, testSinkToken, server.Client())
	if err != nil {
		t.Fatalf("NewHTTPUsageSink: %v", err)
	}
	if err := sink.Release(context.Background(), "user-1", "req-1"); err != nil {
		t.Fatalf("Release: %v", err)
	}
	if err := sink.Release(context.Background(), "user-2", "req-2"); err != nil {
		t.Fatalf("second Release: %v", err)
	}
	requests := recorded()
	if len(requests) != 2 {
		t.Fatalf("requests = %d", len(requests))
	}
	first := requests[0]
	if first.method != http.MethodPost || first.path != "/v1/release" {
		t.Fatalf("request = %s %s", first.method, first.path)
	}
	if first.header.Get("Authorization") != "Bearer "+testSinkToken {
		t.Fatalf("authorization header = %q", first.header.Get("Authorization"))
	}
	if first.header.Get("Content-Type") != "application/json" {
		t.Fatalf("content type = %q", first.header.Get("Content-Type"))
	}
	assertSinkJSONString(t, first.body, "userId", "user-1")
	assertSinkJSONString(t, first.body, "requestId", "req-1")
	if len(first.body) != 2 {
		t.Fatalf("release body fields = %v", first.body)
	}
	assertSinkJSONString(t, requests[1].body, "userId", "user-2")
	assertSinkJSONString(t, requests[1].body, "requestId", "req-2")
}

func TestHTTPUsageSinkReleaseErrorsAndStrictResponses(t *testing.T) {
	for _, status := range []int{http.StatusNotFound, http.StatusInternalServerError} {
		rejected, _ := newSinkRecorder(t, status, `{"ok":true}`)
		rejectedSink, err := NewHTTPUsageSink(rejected.URL, testSinkToken, rejected.Client())
		if err != nil {
			t.Fatalf("NewHTTPUsageSink: %v", err)
		}
		if err := rejectedSink.Release(context.Background(), "user-1", "req-1"); err == nil {
			t.Fatalf("%d release must return an error", status)
		}
	}

	for _, response := range []string{
		`{"ok":false}`,
		`{"allowed":true}`,
		`{}`,
		`{"ok":true,`,
		`{"ok":true,"extra":1}`,
		`{"ok":true} trailing`,
		`{"ok":true}{"ok":true}`,
		`{"ok":true}` + strings.Repeat(" ", 64<<10),
	} {
		bad, _ := newSinkRecorder(t, http.StatusOK, response)
		badSink, err := NewHTTPUsageSink(bad.URL, testSinkToken, bad.Client())
		if err != nil {
			t.Fatalf("NewHTTPUsageSink: %v", err)
		}
		if err := badSink.Release(context.Background(), "user-1", "req-1"); err == nil {
			t.Fatalf("release response %q must be rejected", response)
		}
	}

	release := make(chan struct{})
	slow := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		<-release
	}))
	t.Cleanup(slow.Close)
	t.Cleanup(func() { close(release) })
	slowSink, err := NewHTTPUsageSink(slow.URL, testSinkToken, slow.Client())
	if err != nil {
		t.Fatalf("NewHTTPUsageSink slow: %v", err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 40*time.Millisecond)
	defer cancel()
	if err := slowSink.Release(ctx, "user-1", "req-1"); err == nil {
		t.Fatal("release timeout must return an error")
	} else if usageSinkFailureClass(err) != "timeout" {
		t.Fatalf("class = %q, want timeout", usageSinkFailureClass(err))
	}
}

func TestHTTPUsageSinkBaseURLValidation(t *testing.T) {
	valid := []string{
		"http://127.0.0.1:4406",
		"http://localhost:4406",
		"http://[::1]:4406",
		"https://sink.example",
		"https://sink.example/prefix/",
	}
	for _, raw := range valid {
		if _, err := NewHTTPUsageSink(raw, testSinkToken, nil); err != nil {
			t.Fatalf("valid base %q rejected: %v", raw, err)
		}
	}
	invalid := []string{
		"",
		"sink.example",
		"/relative",
		"ftp://sink.example",
		"https://",
		"http://sink.example",
		"http://192.168.1.1:4406",
		"http://127.0.0.1.evil.example",
		"https://sink.example?token=1",
		"https://sink.example?",
		"https://sink.example#fragment",
		"https://user:pass@sink.example",
		"https://user@sink.example",
	}
	for _, raw := range invalid {
		if _, err := NewHTTPUsageSink(raw, testSinkToken, nil); err == nil {
			t.Fatalf("invalid base %q accepted", raw)
		}
	}
	for _, token := range []string{"", "line\nbreak", "line\rbreak"} {
		if _, err := NewHTTPUsageSink("https://sink.example", token, nil); err == nil {
			t.Fatalf("invalid token %q accepted", token)
		}
	}
}

func TestHTTPUsageSinkNeverFollowsRedirects(t *testing.T) {
	var hits atomic.Int32
	target := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits.Add(1)
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"allowed":true,"ok":true}`))
	}))
	t.Cleanup(target.Close)
	redirect := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, target.URL+r.URL.Path, http.StatusFound)
	}))
	t.Cleanup(redirect.Close)

	// Passing the test client proves its redirect policy is overridden too.
	sink, err := NewHTTPUsageSink(redirect.URL, testSinkToken, redirect.Client())
	if err != nil {
		t.Fatalf("NewHTTPUsageSink: %v", err)
	}
	if _, err := sink.Admit(context.Background(), "user-1", "req-1", "chat", "m"); err == nil {
		t.Fatal("redirect on admit must fail closed")
	}
	if err := sink.Record(context.Background(), UsageRecord{UserID: "user-1", RequestID: "req-1", Action: "chat"}); err == nil {
		t.Fatal("redirect on record must fail")
	}
	if err := sink.Release(context.Background(), "user-1", "req-1"); err == nil {
		t.Fatal("redirect on release must fail")
	}
	if got := hits.Load(); got != 0 {
		t.Fatalf("redirect target reached %d times", got)
	}
}

func TestHTTPUsageSinkNeverLeaksToken(t *testing.T) {
	server, _ := newSinkRecorder(t, http.StatusUnauthorized, `{"error":"denied","echo":"`+testSinkToken+`"}`)
	sink, err := NewHTTPUsageSink(server.URL, testSinkToken, server.Client())
	if err != nil {
		t.Fatalf("NewHTTPUsageSink: %v", err)
	}
	_, admitErr := sink.Admit(context.Background(), "user-1", "req-1", "chat", "m")
	if admitErr == nil || strings.Contains(admitErr.Error(), testSinkToken) || strings.Contains(admitErr.Error(), server.URL) {
		t.Fatalf("admit error = %v", admitErr)
	}
	recordErr := sink.Record(context.Background(), UsageRecord{UserID: "user-1", RequestID: "req-1", Action: "chat"})
	if recordErr == nil || strings.Contains(recordErr.Error(), testSinkToken) || strings.Contains(recordErr.Error(), server.URL) {
		t.Fatalf("record error = %v", recordErr)
	}
	releaseErr := sink.Release(context.Background(), "user-1", "req-1")
	if releaseErr == nil || strings.Contains(releaseErr.Error(), testSinkToken) || strings.Contains(releaseErr.Error(), server.URL) {
		t.Fatalf("release error = %v", releaseErr)
	}
	if errors.Is(admitErr, context.DeadlineExceeded) {
		t.Fatal("unexpected timeout class")
	}
}
