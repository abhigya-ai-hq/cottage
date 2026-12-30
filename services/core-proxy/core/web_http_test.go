//go:build !nitro

package core

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"
)

type fakeWeb struct {
	mu         sync.Mutex
	searchResp WebSearchResponse
	openResp   WebOpenResponse
	searchErr  error
	openErr    error
	searchCall int
	openCall   int
	lastQuery  string
	lastLimit  int
	lastURL    string
}

func (f *fakeWeb) Search(ctx context.Context, query string, limit int) (WebSearchResponse, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.searchCall++
	f.lastQuery = query
	f.lastLimit = limit
	if f.searchErr != nil {
		return WebSearchResponse{}, f.searchErr
	}
	return f.searchResp, nil
}

func (f *fakeWeb) Open(ctx context.Context, rawURL string) (WebOpenResponse, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.openCall++
	f.lastURL = rawURL
	if f.openErr != nil {
		return WebOpenResponse{}, f.openErr
	}
	return f.openResp, nil
}

type webLogBuffer struct {
	mu  sync.Mutex
	buf bytes.Buffer
}

func (b *webLogBuffer) Write(data []byte) (int, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.Write(data)
}

func (b *webLogBuffer) String() string {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.String()
}

type webEnv struct {
	server  *Server
	http    *httptest.Server
	web     *fakeWeb
	issuer  ed25519.PrivateKey
	logs    *webLogBuffer
	metrics *Metrics
}

func newWebEnv(t *testing.T, web *fakeWeb) *webEnv {
	t.Helper()
	return newWebEnvWithUsageSink(t, web, nil)
}

func newWebEnvWithUsageSink(t *testing.T, web *fakeWeb, usageSink UsageSink) *webEnv {
	t.Helper()
	entitlementPublic, issuer, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatalf("entitlement key: %v", err)
	}
	attestor := &webTestAttestor{}
	sessionID := make([]byte, SessionIDLen)
	if _, err := rand.Read(sessionID); err != nil {
		t.Fatalf("session id: %v", err)
	}
	sessionKey := make([]byte, KeyLen)
	if _, err := rand.Read(sessionKey); err != nil {
		t.Fatalf("session key: %v", err)
	}
	logs := &webLogBuffer{}
	metrics := NewMetrics()
	config := Config{
		SessionPrivateKey:    sessionKey,
		SessionID:            sessionID,
		Attestor:             attestor,
		Upstream:             &webNilUpstream{},
		EntitlementPublicKey: entitlementPublic,
		Logger:               slog.New(slog.NewTextHandler(logs, nil)),
		Metrics:              metrics,
	}
	if web != nil {
		config.Web = web
	}
	if usageSink != nil {
		config.UsageSink = usageSink
	}
	server, err := New(config)
	if err != nil {
		t.Fatalf("server: %v", err)
	}
	httpServer := httptest.NewServer(server.Handler())
	t.Cleanup(httpServer.Close)
	return &webEnv{server: server, http: httpServer, web: web, issuer: issuer, logs: logs, metrics: metrics}
}

type webTestAttestor struct{}

func (*webTestAttestor) Mode() string { return "test" }

func (*webTestAttestor) Document(nonce, sessionID, sessionPublicKey []byte, now time.Time) ([]byte, int64, error) {
	return []byte("web-test-document"), now.Add(time.Hour).Unix(), nil
}

type webNilUpstream struct{}

func (*webNilUpstream) Send(ctx context.Context, route Route, body []byte) (*http.Response, error) {
	return nil, errors.New("unexpected upstream call")
}

func (e *webEnv) token(t *testing.T, scope string, expiry int64) string {
	t.Helper()
	token, err := IssueEntitlement(e.issuer, "user-test-1", expiry, scope)
	if err != nil {
		t.Fatalf("token: %v", err)
	}
	return token
}

func (e *webEnv) chatToken(t *testing.T) string {
	t.Helper()
	return e.token(t, "chat", time.Now().Add(time.Hour).Unix())
}

type webReply struct {
	frames [][]byte
	head   *ResponseHead
	err    *sealedErrorBody
}

func (e *webEnv) send(t *testing.T, envelopeRoute, path Route, token string, body []byte, requestID string, issuedAt int64) webReply {
	t.Helper()
	sender, err := newSender(e.server.sessionID, e.server.SessionPublicKey())
	if err != nil {
		t.Fatalf("sender: %v", err)
	}
	if requestID == "" {
		requestID, err = newUUID()
		if err != nil {
			t.Fatalf("uuid: %v", err)
		}
	}
	if issuedAt == 0 {
		issuedAt = time.Now().Unix()
	}
	envelope, err := buildEnvelope(envelopeRoute, requestID, issuedAt, token, body)
	if err != nil {
		t.Fatalf("envelope: %v", err)
	}
	sealed, err := sender.sealRequest(envelope)
	if err != nil {
		t.Fatalf("seal: %v", err)
	}
	request, err := http.NewRequest(http.MethodPost, e.http.URL+path.Path(), bytes.NewReader(sealed))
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
	if response.StatusCode != http.StatusOK {
		raw, _ := io.ReadAll(response.Body)
		t.Fatalf("outer status = %d body=%s", response.StatusCode, raw)
	}
	raw, err := io.ReadAll(response.Body)
	if err != nil {
		t.Fatalf("body: %v", err)
	}
	opener, err := sender.opener()
	if err != nil {
		t.Fatalf("opener: %v", err)
	}
	reply := webReply{}
	for len(raw) > 0 {
		if len(raw) < 4 {
			t.Fatal("truncated frame header")
		}
		length := int(binary.BigEndian.Uint32(raw[:4]))
		if length <= 0 || 4+length > len(raw) {
			t.Fatalf("frame length %d does not fit in %d", length, len(raw))
		}
		plaintext, err := opener.openFrame(raw[4 : 4+length])
		if err != nil {
			t.Fatalf("open frame: %v", err)
		}
		reply.frames = append(reply.frames, plaintext)
		raw = raw[4+length:]
	}
	if len(reply.frames) == 0 {
		t.Fatal("no response frames")
	}
	first := reply.frames[0]
	if isSealedErrorPayload(first) {
		var envelope struct {
			Error sealedErrorBody `json:"error"`
		}
		if err := json.Unmarshal(first, &envelope); err != nil {
			t.Fatalf("sealed error: %v", err)
		}
		reply.err = &envelope.Error
		return reply
	}
	head, err := parseResponseHead(first)
	if err != nil {
		t.Fatalf("parse head: %v", err)
	}
	reply.head = head
	return reply
}

func (r webReply) body() []byte {
	if len(r.frames) < 2 {
		return nil
	}
	return bytes.Join(r.frames[1:], nil)
}

func TestWebSearchSealedSuccessHeadAndBody(t *testing.T) {
	web := &fakeWeb{searchResp: WebSearchResponse{Results: []WebResult{{
		Title:   "Example",
		URL:     "https://example.com/result",
		Snippet: "A snippet",
	}}}}
	env := newWebEnv(t, web)
	token := env.chatToken(t)
	const query = "canary-query-secret-do-not-log"
	reply := env.send(t, RouteWebSearch, RouteWebSearch, token, []byte(`{"version":1,"query":"  `+query+`  ","limit":3}`), "", 0)
	if reply.err != nil {
		t.Fatalf("unexpected sealed error: %+v", reply.err)
	}
	if reply.head == nil || reply.head.Version != Version || reply.head.Status != http.StatusOK || reply.head.Headers["content-type"] != "application/json" {
		t.Fatalf("head = %+v", reply.head)
	}
	if len(reply.frames) < 2 {
		t.Fatalf("expected head plus body frame, got %d frames", len(reply.frames))
	}
	var decoded WebSearchResponse
	if err := json.Unmarshal(reply.body(), &decoded); err != nil {
		t.Fatalf("body JSON: %v", err)
	}
	if decoded.Version != 1 || len(decoded.Results) != 1 || decoded.Results[0].URL != "https://example.com/result" {
		t.Fatalf("decoded = %+v", decoded)
	}
	web.mu.Lock()
	queryGot, limitGot, calls := web.lastQuery, web.lastLimit, web.searchCall
	web.mu.Unlock()
	if queryGot != query || limitGot != 3 || calls != 1 {
		t.Fatalf("web call query=%q limit=%d calls=%d", queryGot, limitGot, calls)
	}
	logs := env.logs.String()
	if !strings.Contains(logs, "route=web_search") || !strings.Contains(logs, "request_id=") {
		t.Fatalf("expected route log line: %s", logs)
	}
	for _, canary := range []string{query, "https://example.com/result", token} {
		if strings.Contains(logs, canary) {
			t.Fatalf("payload leaked into logs: %q in %s", canary, logs)
		}
	}
	recorder := httptest.NewRecorder()
	env.metrics.Handler().ServeHTTP(recorder, httptest.NewRequest(http.MethodGet, "/metrics", nil))
	if !strings.Contains(recorder.Body.String(), `cottage_core_requests_total{outcome="ok",route="web_search",status="200"} 1`) {
		t.Fatalf("web_search route metric missing:\n%s", recorder.Body.String())
	}
	if strings.Contains(recorder.Body.String(), query) {
		t.Fatal("query leaked into metrics")
	}
}

func TestWebOpenSealedSuccessAcrossMultipleFrames(t *testing.T) {
	content := strings.Repeat("page-content-", 10000) // ~130 KB, multiple frames
	web := &fakeWeb{openResp: WebOpenResponse{URL: "https://example.com/page", Content: content}}
	env := newWebEnv(t, web)
	token := env.chatToken(t)
	const rawURL = "https://example.com/page"
	reply := env.send(t, RouteWebOpen, RouteWebOpen, token, []byte(`{"version":1,"url":"HTTPS://EXAMPLE.COM:443/page"}`), "", 0)
	if reply.err != nil {
		t.Fatalf("unexpected sealed error: %+v", reply.err)
	}
	if reply.head == nil || reply.head.Status != http.StatusOK || reply.head.Headers["content-type"] != "application/json" {
		t.Fatalf("head = %+v", reply.head)
	}
	if len(reply.frames) < 3 {
		t.Fatalf("expected head plus multiple body frames, got %d frames", len(reply.frames))
	}
	var decoded WebOpenResponse
	if err := json.Unmarshal(reply.body(), &decoded); err != nil {
		t.Fatalf("body JSON: %v", err)
	}
	if decoded.Version != 1 || decoded.URL != rawURL || decoded.Content != content || decoded.Truncated {
		t.Fatalf("decoded url=%q len=%d truncated=%v", decoded.URL, len(decoded.Content), decoded.Truncated)
	}
	web.mu.Lock()
	lastURL, calls := web.lastURL, web.openCall
	web.mu.Unlock()
	if lastURL != rawURL || calls != 1 {
		t.Fatalf("web open url=%q calls=%d", lastURL, calls)
	}
	logs := env.logs.String()
	if !strings.Contains(logs, "route=web_open") {
		t.Fatalf("expected web_open route log: %s", logs)
	}
	for _, canary := range []string{rawURL, "page-content-", token} {
		if strings.Contains(logs, canary) {
			t.Fatalf("payload leaked into logs: %q", canary)
		}
	}
}

func TestWebRoutesWithNilProviderReturnWebUnavailable(t *testing.T) {
	env := newWebEnv(t, nil)
	token := env.chatToken(t)
	for _, testCase := range []struct {
		route Route
		body  []byte
	}{
		{RouteWebSearch, []byte(`{"version":1,"query":"hello"}`)},
		{RouteWebOpen, []byte(`{"version":1,"url":"https://example.com/"}`)},
	} {
		reply := env.send(t, testCase.route, testCase.route, token, testCase.body, "", 0)
		if reply.err == nil || reply.err.Code != "web_unavailable" || reply.err.Status != http.StatusServiceUnavailable {
			t.Fatalf("%s: sealed error = %+v", testCase.route, reply.err)
		}
	}
}

func TestWebRoutesRejectInvalidBodiesAndOversizeInput(t *testing.T) {
	web := &fakeWeb{}
	env := newWebEnv(t, web)
	token := env.chatToken(t)
	invalid := []struct {
		route  Route
		body   []byte
		code   string
		status int
	}{
		{RouteWebSearch, []byte(`{not json`), "bad_request", http.StatusBadRequest},
		{RouteWebSearch, []byte(`{"version":1,"query":"ok","extra":1}`), "bad_request", http.StatusBadRequest},
		{RouteWebSearch, []byte(`{"version":1,"query":""}`), "bad_request", http.StatusBadRequest},
		{RouteWebSearch, []byte(`{"version":1,"query":"` + strings.Repeat("a", MaxWebQueryRunes+1) + `"}`), "bad_request", http.StatusBadRequest},
		{RouteWebSearch, []byte(`{"version":1,"query":"ok","limit":9}`), "bad_request", http.StatusBadRequest},
		{RouteWebSearch, []byte(`{"version":1,"query":"` + strings.Repeat("a", MaxWebSearchBody) + `"}`), "payload_too_large", http.StatusRequestEntityTooLarge},
		{RouteWebOpen, []byte(`{"version":1,"url":"http://example.com/"}`), "bad_request", http.StatusBadRequest},
		{RouteWebOpen, []byte(`{"version":1,"url":"https://127.0.0.1/"}`), "bad_request", http.StatusBadRequest},
		{RouteWebOpen, []byte(`{"version":1,"url":"https://example.com/","extra":1}`), "bad_request", http.StatusBadRequest},
		{RouteWebOpen, []byte(`{"version":1,"url":"https://example.com/` + strings.Repeat("a", MaxWebOpenBody) + `"}`), "payload_too_large", http.StatusRequestEntityTooLarge},
	}
	for _, testCase := range invalid {
		reply := env.send(t, testCase.route, testCase.route, token, testCase.body, "", 0)
		if reply.err == nil || reply.err.Code != testCase.code || reply.err.Status != testCase.status {
			t.Fatalf("%s body %.60q: sealed error = %+v, want %s %d", testCase.route, testCase.body, reply.err, testCase.code, testCase.status)
		}
	}
	web.mu.Lock()
	defer web.mu.Unlock()
	if web.searchCall != 0 || web.openCall != 0 {
		t.Fatalf("invalid web requests reached provider: search=%d open=%d", web.searchCall, web.openCall)
	}
}

func TestWebRoutesRejectWrongRouteScopeReplayAndStale(t *testing.T) {
	web := &fakeWeb{searchResp: WebSearchResponse{Results: []WebResult{}}}
	env := newWebEnv(t, web)
	token := env.chatToken(t)

	// Envelope route disagrees with the HTTP path.
	mismatch := env.send(t, RouteWebSearch, RouteWebOpen, token, []byte(`{"version":1,"query":"hello"}`), "", 0)
	if mismatch.err == nil || mismatch.err.Code != "bad_request" || mismatch.err.Status != http.StatusBadRequest {
		t.Fatalf("mismatched route error = %+v", mismatch.err)
	}

	// Wrong scope and expired tokens.
	for _, badToken := range []string{
		env.token(t, "admin", time.Now().Add(time.Hour).Unix()),
		env.token(t, "chat", nowForWebTest().Add(-time.Hour).Unix()),
		"not-a-token",
	} {
		reply := env.send(t, RouteWebSearch, RouteWebSearch, badToken, []byte(`{"version":1,"query":"hello"}`), "", 0)
		if reply.err == nil || reply.err.Code != "unauthorized" || reply.err.Status != http.StatusUnauthorized {
			t.Fatalf("token rejected error = %+v", reply.err)
		}
	}

	// Stale timestamp.
	stale := env.send(t, RouteWebSearch, RouteWebSearch, token, []byte(`{"version":1,"query":"hello"}`), "", time.Now().Add(-time.Hour).Unix())
	if stale.err == nil || stale.err.Code != "stale_request" {
		t.Fatalf("stale error = %+v", stale.err)
	}

	// Request id replay.
	const requestID = "0b7f1c4a-9d1e-4f6a-8a3b-2c5d7e9f1a2b"
	first := env.send(t, RouteWebSearch, RouteWebSearch, token, []byte(`{"version":1,"query":"hello"}`), requestID, 0)
	if first.err != nil {
		t.Fatalf("first request error = %+v", first.err)
	}
	replayed := env.send(t, RouteWebSearch, RouteWebSearch, token, []byte(`{"version":1,"query":"hello"}`), requestID, 0)
	if replayed.err == nil || replayed.err.Code != "replayed" || replayed.err.Status != http.StatusConflict {
		t.Fatalf("request replay error = %+v", replayed.err)
	}

	// Enc replay: resubmit the exact sealed body.
	sender, err := newSender(env.server.sessionID, env.server.SessionPublicKey())
	if err != nil {
		t.Fatalf("sender: %v", err)
	}
	secondToken := env.chatToken(t)
	payload := []byte(`{"version":1,"query":"hello"}`)
	envelope, err := buildEnvelope(RouteWebSearch, "1b7f1c4a-9d1e-4f6a-8a3b-2c5d7e9f1a2b", time.Now().Unix(), secondToken, payload)
	if err != nil {
		t.Fatalf("envelope: %v", err)
	}
	sealed, err := sender.sealRequest(envelope)
	if err != nil {
		t.Fatalf("seal: %v", err)
	}
	postOnce := func() webReply {
		request, _ := http.NewRequest(http.MethodPost, env.http.URL+RouteWebSearch.Path(), bytes.NewReader(sealed))
		request.Header.Set("Content-Type", ContentTypeEnvelope)
		request.Header.Set(HeaderSession, encodeBase64URL(env.server.sessionID))
		request.Header.Set(HeaderEnc, encodeBase64URL(sender.enc))
		response, err := http.DefaultClient.Do(request)
		if err != nil {
			t.Fatalf("post: %v", err)
		}
		defer response.Body.Close()
		raw, _ := io.ReadAll(response.Body)
		opener, _ := sender.opener()
		reply := webReply{}
		for len(raw) > 0 {
			length := int(binary.BigEndian.Uint32(raw[:4]))
			plain, err := opener.openFrame(raw[4 : 4+length])
			if err != nil {
				t.Fatalf("open: %v", err)
			}
			reply.frames = append(reply.frames, plain)
			raw = raw[4+length:]
		}
		if isSealedErrorPayload(reply.frames[0]) {
			var errorEnvelope struct {
				Error sealedErrorBody `json:"error"`
			}
			_ = json.Unmarshal(reply.frames[0], &errorEnvelope)
			reply.err = &errorEnvelope.Error
		}
		return reply
	}
	if reply := postOnce(); reply.err != nil {
		t.Fatalf("first enc use error = %+v", reply.err)
	}
	if reply := postOnce(); reply.err == nil || reply.err.Code != "replayed" || reply.err.Status != http.StatusConflict {
		t.Fatalf("enc replay error = %+v", reply.err)
	}
	web.mu.Lock()
	defer web.mu.Unlock()
	if web.searchCall != 2 {
		t.Fatalf("provider calls = %d, want 2 (only accepted requests)", web.searchCall)
	}
}

func nowForWebTest() time.Time { return time.Now() }

func TestWebProviderSentinelErrorMapping(t *testing.T) {
	cases := []struct {
		name   string
		err    error
		code   string
		status int
	}{
		{"invalid", errWebInvalid, "bad_request", http.StatusBadRequest},
		{"too large", errWebTooLarge, "payload_too_large", http.StatusRequestEntityTooLarge},
		{"disabled", errWebDisabled, "web_unavailable", http.StatusServiceUnavailable},
		{"busy", errWebBusy, "overloaded", http.StatusServiceUnavailable},
		{"wrapped busy", fmt.Errorf("provider detail: %w", errWebBusy), "overloaded", http.StatusServiceUnavailable},
		{"unavailable", errWebUnavailable, "upstream_unavailable", http.StatusBadGateway},
		{"rejected", errWebRejected, "upstream_error", http.StatusBadGateway},
		{"internal", errors.New("canary-provider-error-secret"), "internal", http.StatusInternalServerError},
	}
	for _, testCase := range cases {
		t.Run(testCase.name, func(t *testing.T) {
			web := &fakeWeb{searchErr: testCase.err}
			env := newWebEnv(t, web)
			token := env.chatToken(t)
			reply := env.send(t, RouteWebSearch, RouteWebSearch, token, []byte(`{"version":1,"query":"hello"}`), "", 0)
			if reply.err == nil || reply.err.Code != testCase.code || reply.err.Status != testCase.status {
				t.Fatalf("sealed error = %+v, want %s %d", reply.err, testCase.code, testCase.status)
			}
			logs := env.logs.String()
			for _, canary := range []string{"canary-provider-error-secret", "provider detail", "hello", token} {
				if strings.Contains(logs, canary) {
					t.Fatalf("log leaked %q: %s", canary, logs)
				}
			}
			if !strings.Contains(logs, "route=web_search") {
				t.Fatalf("error log missing route label: %s", logs)
			}
		})
	}

	t.Run("open route mapping", func(t *testing.T) {
		web := &fakeWeb{openErr: errWebUnavailable}
		env := newWebEnv(t, web)
		token := env.chatToken(t)
		reply := env.send(t, RouteWebOpen, RouteWebOpen, token, []byte(`{"version":1,"url":"https://example.com/"}`), "", 0)
		if reply.err == nil || reply.err.Code != "upstream_unavailable" || reply.err.Status != http.StatusBadGateway {
			t.Fatalf("sealed error = %+v", reply.err)
		}
		logs := env.logs.String()
		if strings.Contains(logs, "https://example.com/") || strings.Contains(logs, token) {
			t.Fatalf("open leak in logs: %s", logs)
		}
	})
}
