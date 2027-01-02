//go:build !nitro

package core

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"
)

type wireSinkCall struct {
	userID    string
	requestID string
	action    string
	model     string
}

type wireUsageContext struct {
	err      error
	deadline bool
}

type wireReleaseCall struct {
	userID    string
	requestID string
	ctx       wireUsageContext
}

type wireUsageSink struct {
	mu             sync.Mutex
	allowed        bool
	admitErr       error
	recordErr      error
	releaseErr     error
	onAdmit        func()
	admitCalls     []wireSinkCall
	records        []UsageRecord
	recordContexts []wireUsageContext
	releaseCalls   []wireReleaseCall
}

func newWireUsageSink() *wireUsageSink {
	return &wireUsageSink{allowed: true}
}

func captureUsageContext(ctx context.Context) wireUsageContext {
	_, deadline := ctx.Deadline()
	return wireUsageContext{err: ctx.Err(), deadline: deadline}
}

func (m *wireUsageSink) Admit(ctx context.Context, userID, requestID, action, model string) (bool, error) {
	m.mu.Lock()
	m.admitCalls = append(m.admitCalls, wireSinkCall{userID: userID, requestID: requestID, action: action, model: model})
	hook := m.onAdmit
	admitErr := m.admitErr
	allowed := m.allowed
	m.mu.Unlock()
	if hook != nil {
		hook()
	}
	if admitErr != nil {
		return false, admitErr
	}
	return allowed, nil
}

func (m *wireUsageSink) Record(ctx context.Context, record UsageRecord) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.records = append(m.records, record)
	m.recordContexts = append(m.recordContexts, captureUsageContext(ctx))
	return m.recordErr
}

func (m *wireUsageSink) Release(ctx context.Context, userID, requestID string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.releaseCalls = append(m.releaseCalls, wireReleaseCall{
		userID:    userID,
		requestID: requestID,
		ctx:       captureUsageContext(ctx),
	})
	return m.releaseErr
}

func (m *wireUsageSink) snapshot() (admits []wireSinkCall, records []UsageRecord) {
	m.mu.Lock()
	defer m.mu.Unlock()
	return append([]wireSinkCall(nil), m.admitCalls...), append([]UsageRecord(nil), m.records...)
}

func (m *wireUsageSink) recordContextsSnapshot() []wireUsageContext {
	m.mu.Lock()
	defer m.mu.Unlock()
	return append([]wireUsageContext(nil), m.recordContexts...)
}

func (m *wireUsageSink) releaseSnapshot() []wireReleaseCall {
	m.mu.Lock()
	defer m.mu.Unlock()
	return append([]wireReleaseCall(nil), m.releaseCalls...)
}

func (m *wireUsageSink) waitRecords(t *testing.T, n int) []UsageRecord {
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

func (m *wireUsageSink) waitReleases(t *testing.T, n int) []wireReleaseCall {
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

func TestWebSearchRecordsUsage(t *testing.T) {
	web := &fakeWeb{searchResp: WebSearchResponse{Results: []WebResult{{Title: "Example", URL: "https://example.com/a", Snippet: "S"}}}}
	sink := newWireUsageSink()
	env := newWebEnvWithUsageSink(t, web, sink)
	reply := env.send(t, RouteWebSearch, RouteWebSearch, env.chatToken(t), []byte(`{"version":1,"query":"hello"}`), "", 0)
	if reply.err != nil || reply.head == nil || reply.head.Status != http.StatusOK {
		t.Fatalf("reply err=%+v head=%+v", reply.err, reply.head)
	}
	admits, _ := sink.snapshot()
	if len(admits) != 1 || admits[0].action != "web_search" || admits[0].model != "" || admits[0].userID != "user-test-1" {
		t.Fatalf("web admit = %+v", admits)
	}
	records := sink.waitRecords(t, 1)
	record := records[0]
	if record.Action != "web_search" || record.Model != "" || record.UserID != "user-test-1" || record.RequestID != admits[0].requestID {
		t.Fatalf("web record = %+v, admit = %+v", record, admits[0])
	}
	if record.CostMicros != nil || record.PromptTokens != nil || record.CompletionTokens != nil {
		t.Fatalf("web record unexpected usage fields = %+v", record)
	}
	if releases := sink.releaseSnapshot(); len(releases) != 0 {
		t.Fatalf("web releases = %+v, want none", releases)
	}
}

func TestWebOpenRecordsUsage(t *testing.T) {
	web := &fakeWeb{openResp: WebOpenResponse{URL: "https://example.com/page", Content: "body"}}
	sink := newWireUsageSink()
	env := newWebEnvWithUsageSink(t, web, sink)
	reply := env.send(t, RouteWebOpen, RouteWebOpen, env.chatToken(t), []byte(`{"version":1,"url":"https://example.com/page"}`), "", 0)
	if reply.err != nil || reply.head == nil || reply.head.Status != http.StatusOK {
		t.Fatalf("reply err=%+v head=%+v", reply.err, reply.head)
	}
	admits, _ := sink.snapshot()
	if len(admits) != 1 || admits[0].action != "web_open" {
		t.Fatalf("open admit = %+v", admits)
	}
	records := sink.waitRecords(t, 1)
	if records[0].Action != "web_open" || records[0].RequestID != admits[0].requestID {
		t.Fatalf("open record = %+v", records[0])
	}
	if releases := sink.releaseSnapshot(); len(releases) != 0 {
		t.Fatalf("open releases = %+v, want none", releases)
	}
}

func TestWebFailuresRelease(t *testing.T) {
	t.Run("provider error", func(t *testing.T) {
		web := &fakeWeb{searchErr: errWebUnavailable}
		sink := newWireUsageSink()
		env := newWebEnvWithUsageSink(t, web, sink)
		reply := env.send(t, RouteWebSearch, RouteWebSearch, env.chatToken(t), []byte(`{"version":1,"query":"hello"}`), "", 0)
		if reply.err == nil || reply.err.Code != "upstream_unavailable" || reply.err.Status != http.StatusBadGateway {
			t.Fatalf("sealed error = %+v", reply.err)
		}
		admits, records := sink.snapshot()
		if len(admits) != 1 || len(records) != 0 {
			t.Fatalf("admits=%+v records=%+v", admits, records)
		}
		releases := sink.waitReleases(t, 1)
		if releases[0].userID != admits[0].userID || releases[0].requestID != admits[0].requestID || releases[0].ctx.err != nil || !releases[0].ctx.deadline {
			t.Fatalf("releases=%+v admits=%+v", releases, admits)
		}
	})
	t.Run("invalid request", func(t *testing.T) {
		web := &fakeWeb{}
		sink := newWireUsageSink()
		env := newWebEnvWithUsageSink(t, web, sink)
		reply := env.send(t, RouteWebSearch, RouteWebSearch, env.chatToken(t), []byte(`{"version":1,"query":""}`), "", 0)
		if reply.err == nil || reply.err.Code != "bad_request" || reply.err.Status != http.StatusBadRequest {
			t.Fatalf("sealed error = %+v", reply.err)
		}
		admits, records := sink.snapshot()
		if len(admits) != 1 || len(records) != 0 {
			t.Fatalf("admits=%+v records=%+v", admits, records)
		}
		releases := sink.waitReleases(t, 1)
		if releases[0].userID != admits[0].userID || releases[0].requestID != admits[0].requestID {
			t.Fatalf("releases=%+v admits=%+v", releases, admits)
		}
	})
	t.Run("nil provider", func(t *testing.T) {
		sink := newWireUsageSink()
		env := newWebEnvWithUsageSink(t, nil, sink)
		reply := env.send(t, RouteWebOpen, RouteWebOpen, env.chatToken(t), []byte(`{"version":1,"url":"https://example.com/"}`), "", 0)
		if reply.err == nil || reply.err.Code != "web_unavailable" || reply.err.Status != http.StatusServiceUnavailable {
			t.Fatalf("sealed error = %+v", reply.err)
		}
		admits, records := sink.snapshot()
		if len(admits) != 1 || len(records) != 0 {
			t.Fatalf("admits=%+v records=%+v", admits, records)
		}
		releases := sink.waitReleases(t, 1)
		if releases[0].userID != admits[0].userID || releases[0].requestID != admits[0].requestID {
			t.Fatalf("releases=%+v admits=%+v", releases, admits)
		}
	})
}

type wireUpstream struct {
	status int
	header http.Header
	body   string
	err    error
}

func (u *wireUpstream) Send(ctx context.Context, route Route, body []byte) (*http.Response, error) {
	if u.err != nil {
		return nil, u.err
	}
	header := u.header
	if header == nil {
		header = http.Header{"Content-Type": []string{"text/event-stream"}}
	}
	status := u.status
	if status == 0 {
		status = http.StatusOK
	}
	return &http.Response{
		StatusCode: status,
		Header:     header,
		Body:       io.NopCloser(strings.NewReader(u.body)),
	}, nil
}

type wireEnv struct {
	server *Server
	issuer ed25519.PrivateKey
	logs   *webLogBuffer
}

func newWireEnv(t *testing.T, usageSink UsageSink, upstream Upstream) *wireEnv {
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
	logs := &webLogBuffer{}
	server, err := New(Config{
		SessionPrivateKey:    sessionKey,
		SessionID:            sessionID,
		Attestor:             &webTestAttestor{},
		Upstream:             upstream,
		UsageSink:            usageSink,
		EntitlementPublicKey: entitlementPublic,
		Logger:               slog.New(slog.NewTextHandler(logs, nil)),
	})
	if err != nil {
		t.Fatalf("server: %v", err)
	}
	return &wireEnv{server: server, issuer: issuer, logs: logs}
}

func (e *wireEnv) sealedRequest(t *testing.T, route Route, body []byte) *http.Request {
	t.Helper()
	sender, err := newSender(e.server.sessionID, e.server.SessionPublicKey())
	if err != nil {
		t.Fatalf("sender: %v", err)
	}
	token, err := IssueEntitlement(e.issuer, "user-test-1", time.Now().Add(time.Hour).Unix(), "chat")
	if err != nil {
		t.Fatalf("token: %v", err)
	}
	requestID, err := newUUID()
	if err != nil {
		t.Fatalf("uuid: %v", err)
	}
	envelope, err := buildEnvelope(route, requestID, time.Now().Unix(), token, body)
	if err != nil {
		t.Fatalf("envelope: %v", err)
	}
	sealed, err := sender.sealRequest(envelope)
	if err != nil {
		t.Fatalf("seal: %v", err)
	}
	request := httptest.NewRequest(http.MethodPost, route.Path(), bytes.NewReader(sealed))
	request.Header.Set("Content-Type", ContentTypeEnvelope)
	request.Header.Set(HeaderSession, encodeBase64URL(e.server.sessionID))
	request.Header.Set(HeaderEnc, encodeBase64URL(sender.enc))
	return request
}

type failingResponseWriter struct {
	header http.Header
	writes int
	failAt int
}

func (w *failingResponseWriter) Header() http.Header {
	if w.header == nil {
		w.header = make(http.Header)
	}
	return w.header
}

func (w *failingResponseWriter) WriteHeader(status int) {}

func (w *failingResponseWriter) Write(data []byte) (int, error) {
	if w.failAt == 0 || w.writes >= w.failAt {
		return 0, errors.New("client write failed")
	}
	w.writes++
	return len(data), nil
}

func TestUsageSinkStreamWriteErrorRecordsUsage(t *testing.T) {
	sink := newWireUsageSink()
	upstream := &wireUpstream{body: "data: one\n\ndata: [DONE]\n\n"}
	env := newWireEnv(t, sink, upstream)
	request := env.sealedRequest(t, RouteChat, []byte(`{"model":"confide-core-v1","stream":true,"messages":[]}`))
	env.server.handleProxy(&failingResponseWriter{}, request, RouteChat)
	admits, _ := sink.snapshot()
	records := sink.waitRecords(t, 1)
	if len(admits) != 1 || records[0].RequestID != admits[0].requestID || records[0].Action != "chat" || records[0].Model != "confide-core-v1" {
		t.Fatalf("admits=%+v records=%+v", admits, records)
	}
	if releases := sink.releaseSnapshot(); len(releases) != 0 {
		t.Fatalf("releases=%+v, want none for 2xx stream write failure", releases)
	}
	if strings.Contains(env.logs.String(), "data: one") {
		t.Fatalf("response body leaked into logs: %s", env.logs.String())
	}
}

func TestUsageSinkMidStreamClientAbortRecordsUsage(t *testing.T) {
	sink := newWireUsageSink()
	upstream := &wireUpstream{
		header: http.Header{
			"Content-Type":            []string{"text/event-stream"},
			"X-Tinfoil-Usage-Metrics": []string{"prompt_tokens=2,cost_usd=0.000123"},
		},
		body: "data: one\n\ndata: [DONE]\n\n",
	}
	env := newWireEnv(t, sink, upstream)
	request := env.sealedRequest(t, RouteChat, []byte(`{"model":"confide-core-v1","stream":true,"messages":[]}`))
	// Allow the head frame through, then fail while writing the body frames.
	env.server.handleProxy(&failingResponseWriter{failAt: 2}, request, RouteChat)
	admits, _ := sink.snapshot()
	records := sink.waitRecords(t, 1)
	record := records[0]
	if len(admits) != 1 || record.RequestID != admits[0].requestID || record.Action != "chat" {
		t.Fatalf("admits=%+v records=%+v", admits, records)
	}
	if record.CostMicros == nil || *record.CostMicros != 123 || record.PromptTokens == nil || *record.PromptTokens != 2 {
		t.Fatalf("record metrics = %+v", record)
	}
	if releases := sink.releaseSnapshot(); len(releases) != 0 {
		t.Fatalf("releases=%+v, want none after 2xx head was written", releases)
	}
}

func TestUsageSinkPreWriteFailureReleases(t *testing.T) {
	sink := newWireUsageSink()
	env := newWireEnv(t, sink, &wireUpstream{})
	usage := UsageRecord{UserID: "user-test-1", RequestID: "req-pre-write", Action: "chat", Model: "confide-core-v1"}
	env.server.finishUpstreamUsage(usage, true, http.StatusOK, false, errors.New("head seal failed"))
	releases := sink.waitReleases(t, 1)
	if len(releases) != 1 || releases[0].userID != usage.UserID || releases[0].requestID != usage.RequestID {
		t.Fatalf("releases=%+v", releases)
	}
	if releases[0].ctx.err != nil || !releases[0].ctx.deadline {
		t.Fatalf("release context not bounded background: %+v", releases[0])
	}
	if _, records := sink.snapshot(); len(records) != 0 {
		t.Fatalf("records=%+v, want none", records)
	}
}

func TestUsageSinkTerminalContextSurvivesRequestCancel(t *testing.T) {
	t.Run("record", func(t *testing.T) {
		sink := newWireUsageSink()
		requestCtx, cancel := context.WithCancel(context.Background())
		defer cancel()
		sink.onAdmit = cancel
		env := newWireEnv(t, sink, &wireUpstream{body: "data: one\n\ndata: [DONE]\n\n"})
		request := env.sealedRequest(t, RouteChat, []byte(`{"model":"confide-core-v1","stream":true,"messages":[]}`)).WithContext(requestCtx)
		env.server.handleProxy(httptest.NewRecorder(), request, RouteChat)
		if requestCtx.Err() == nil {
			t.Fatal("test setup did not cancel the request context")
		}
		records := sink.waitRecords(t, 1)
		if len(records) != 1 || records[0].Action != "chat" {
			t.Fatalf("records=%+v", records)
		}
		contexts := sink.recordContextsSnapshot()
		if len(contexts) != 1 || contexts[0].err != nil || !contexts[0].deadline {
			t.Fatalf("record contexts=%+v, want live bounded background context", contexts)
		}
	})
	t.Run("release", func(t *testing.T) {
		sink := newWireUsageSink()
		requestCtx, cancel := context.WithCancel(context.Background())
		defer cancel()
		sink.onAdmit = cancel
		env := newWireEnv(t, sink, &wireUpstream{err: errors.New("upstream unavailable")})
		request := env.sealedRequest(t, RouteChat, []byte(`{"model":"confide-core-v1","stream":true,"messages":[]}`)).WithContext(requestCtx)
		env.server.handleProxy(httptest.NewRecorder(), request, RouteChat)
		if requestCtx.Err() == nil {
			t.Fatal("test setup did not cancel the request context")
		}
		releases := sink.waitReleases(t, 1)
		if len(releases) != 1 || releases[0].ctx.err != nil || !releases[0].ctx.deadline {
			t.Fatalf("releases=%+v, want live bounded background context", releases)
		}
		if _, records := sink.snapshot(); len(records) != 0 {
			t.Fatalf("records=%+v, want none", records)
		}
	})
}

func TestNoUsageSinkBehaviorUnchanged(t *testing.T) {
	env := newWireEnv(t, nil, &wireUpstream{body: "data: one\n\ndata: [DONE]\n\n"})
	request := env.sealedRequest(t, RouteChat, []byte(`{"model":"confide-core-v1","stream":true,"messages":[]}`))
	recorder := httptest.NewRecorder()
	env.server.handleProxy(recorder, request, RouteChat)
	if recorder.Code != http.StatusOK || recorder.Body.Len() == 0 {
		t.Fatalf("status=%d body_len=%d", recorder.Code, recorder.Body.Len())
	}
	if strings.Contains(env.logs.String(), "usage_sink") {
		t.Fatalf("no-sink request logged usage sink events: %s", env.logs.String())
	}
}
