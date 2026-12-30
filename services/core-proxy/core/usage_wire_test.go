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

type wireUsageSink struct {
	mu         sync.Mutex
	allowed    bool
	admitErr   error
	recordErr  error
	admitCalls []wireSinkCall
	records    []UsageRecord
}

func newWireUsageSink() *wireUsageSink {
	return &wireUsageSink{allowed: true}
}

func (m *wireUsageSink) Admit(ctx context.Context, userID, requestID, action, model string) (bool, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.admitCalls = append(m.admitCalls, wireSinkCall{userID: userID, requestID: requestID, action: action, model: model})
	if m.admitErr != nil {
		return false, m.admitErr
	}
	return m.allowed, nil
}

func (m *wireUsageSink) Record(ctx context.Context, record UsageRecord) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.records = append(m.records, record)
	return m.recordErr
}

func (m *wireUsageSink) snapshot() (admits []wireSinkCall, records []UsageRecord) {
	m.mu.Lock()
	defer m.mu.Unlock()
	return append([]wireSinkCall(nil), m.admitCalls...), append([]UsageRecord(nil), m.records...)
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
}

func TestWebFailuresRecordNothing(t *testing.T) {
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
	})
}

type wireUpstream struct {
	status int
	header http.Header
	body   string
}

func (u *wireUpstream) Send(ctx context.Context, route Route, body []byte) (*http.Response, error) {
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
}

func (w *failingResponseWriter) Header() http.Header {
	if w.header == nil {
		w.header = make(http.Header)
	}
	return w.header
}

func (w *failingResponseWriter) WriteHeader(status int) {}

func (w *failingResponseWriter) Write(data []byte) (int, error) {
	return 0, errors.New("client write failed")
}

func TestUsageSinkStreamWriteErrorRecordsNothing(t *testing.T) {
	sink := newWireUsageSink()
	upstream := &wireUpstream{body: "data: one\n\ndata: [DONE]\n\n"}
	env := newWireEnv(t, sink, upstream)
	request := env.sealedRequest(t, RouteChat, []byte(`{"model":"confide-core-v1","stream":true,"messages":[]}`))
	env.server.handleProxy(&failingResponseWriter{}, request, RouteChat)
	admits, records := sink.snapshot()
	if len(admits) != 1 || len(records) != 0 {
		t.Fatalf("admits=%+v records=%+v", admits, records)
	}
	if strings.Contains(env.logs.String(), "data: one") {
		t.Fatalf("response body leaked into logs: %s", env.logs.String())
	}
}
