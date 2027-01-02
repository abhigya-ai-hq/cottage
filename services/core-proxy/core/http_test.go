//go:build !nitro && !off

package core_test

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"cottage.ai/core-proxy/core"
)

const devMeasurement = "dev-measurement-v1"

// fakeUpstream records what it received and streams a fixed body.
type fakeUpstream struct {
	mu       sync.Mutex
	calls    int
	bodies   [][]byte
	routes   []core.Route
	body     string
	status   int
	failWith error
	header   http.Header
	trailer  http.Header
	bodyErr  error
}

func newFakeUpstream(body string) *fakeUpstream {
	return &fakeUpstream{body: body, status: http.StatusOK}
}

func (f *fakeUpstream) Send(ctx context.Context, route core.Route, body []byte) (*http.Response, error) {
	f.mu.Lock()
	f.calls++
	f.bodies = append(f.bodies, append([]byte(nil), body...))
	f.routes = append(f.routes, route)
	status := f.status
	failure := f.failWith
	content := f.body
	header := f.header
	if header == nil {
		header = http.Header{"Content-Type": []string{"text/event-stream"}}
	}
	trailer := f.trailer
	bodyErr := f.bodyErr
	f.mu.Unlock()
	if failure != nil {
		return nil, failure
	}
	var responseBody io.ReadCloser = io.NopCloser(strings.NewReader(content))
	if bodyErr != nil {
		responseBody = &errAfterReader{reader: strings.NewReader(content), err: bodyErr}
	}
	return &http.Response{
		StatusCode: status,
		Header:     header,
		Trailer:    trailer,
		Body:       responseBody,
	}, nil
}

type errAfterReader struct {
	reader *strings.Reader
	err    error
}

func (r *errAfterReader) Read(p []byte) (int, error) {
	if r.reader.Len() > 0 {
		return r.reader.Read(p)
	}
	return 0, r.err
}

func (r *errAfterReader) Close() error {
	return nil
}

func (f *fakeUpstream) Calls() int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.calls
}

func (f *fakeUpstream) LastBody() []byte {
	f.mu.Lock()
	defer f.mu.Unlock()
	if len(f.bodies) == 0 {
		return nil
	}
	return f.bodies[len(f.bodies)-1]
}

type harness struct {
	root       ed25519.PrivateKey
	rootPublic ed25519.PublicKey
	issuer     ed25519.PrivateKey
	upstream   *fakeUpstream
	usageSink  core.UsageSink
	server     *httptest.Server
	logs       *bytes.Buffer
	logMu      *sync.Mutex
	client     *core.Client
}

func newHarness(t *testing.T) *harness {
	return newHarnessWithUsageSink(t, nil)
}

func newHarnessWithUsageSink(t *testing.T, usageSink core.UsageSink) *harness {
	t.Helper()
	rootPublic, root, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatalf("root: %v", err)
	}
	issuerPublic, issuer, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatalf("issuer: %v", err)
	}
	attestor, err := core.NewDevAttestor(root, devMeasurement, 0)
	if err != nil {
		t.Fatalf("attestor: %v", err)
	}
	upstream := newFakeUpstream("data: one\n\ndata: two\n\ndata: [DONE]\n\n")
	sessionID := make([]byte, core.SessionIDLen)
	if _, err := rand.Read(sessionID); err != nil {
		t.Fatalf("session id: %v", err)
	}
	sessionKey := make([]byte, core.KeyLen)
	if _, err := rand.Read(sessionKey); err != nil {
		t.Fatalf("session key: %v", err)
	}
	logs := &bytes.Buffer{}
	logMu := &sync.Mutex{}
	logger := slog.New(slog.NewTextHandler(lockedWriter{writer: logs, lock: logMu}, nil))

	server, err := core.New(core.Config{
		SessionPrivateKey:    sessionKey,
		SessionID:            sessionID,
		Attestor:             attestor,
		Upstream:             upstream,
		UsageSink:            usageSink,
		EntitlementPublicKey: issuerPublic,
		Logger:               logger,
	})
	if err != nil {
		t.Fatalf("server: %v", err)
	}
	http := httptest.NewServer(server.Handler())
	t.Cleanup(http.Close)

	return &harness{
		root:       root,
		rootPublic: rootPublic,
		issuer:     issuer,
		upstream:   upstream,
		usageSink:  usageSink,
		server:     http,
		logs:       logs,
		logMu:      logMu,
		client: &core.Client{
			BaseURL:     http.URL,
			Root:        rootPublic,
			Measurement: devMeasurement,
		},
	}
}

type lockedWriter struct {
	writer io.Writer
	lock   *sync.Mutex
}

func (w lockedWriter) Write(data []byte) (int, error) {
	w.lock.Lock()
	defer w.lock.Unlock()
	return w.writer.Write(data)
}

func (h *harness) token(t *testing.T, expiry int64, scope string) string {
	t.Helper()
	token, err := core.IssueEntitlement(h.issuer, "user-test-1", expiry, scope)
	if err != nil {
		t.Fatalf("token: %v", err)
	}
	return token
}

func (h *harness) logContents() string {
	h.logMu.Lock()
	defer h.logMu.Unlock()
	return h.logs.String()
}

const canaryPrompt = "canary-prompt-please-never-log"

func chatBody() []byte {
	return []byte(`{"model":"confide-core-v1","stream":true,"messages":[{"role":"user","content":"` + canaryPrompt + `"}]}`)
}

func TestAttestationShapeAndBinding(t *testing.T) {
	h := newHarness(t)
	attestation, nonce, err := h.client.FetchAttestation(context.Background())
	if err != nil {
		t.Fatalf("attestation: %v", err)
	}
	if attestation.Version != 1 {
		t.Fatalf("version = %d", attestation.Version)
	}
	if attestation.Mode != "dev" {
		t.Fatalf("mode = %q", attestation.Mode)
	}
	if len(nonce) != core.NonceLen {
		t.Fatalf("nonce length = %d", len(nonce))
	}
	if attestation.ExpiresAt <= time.Now().Unix() {
		t.Fatalf("attestation must not already be expired")
	}
	if _, err := core.VerifyDevDocument(
		attestation.AttestationDocument,
		h.rootPublic,
		expectation(t, attestation, nonce),
		time.Now(),
		core.ClockSkewSeconds*time.Second,
	); err != nil {
		t.Fatalf("document: %v", err)
	}

	// A second call returns a fresh nonce and still verifies, and the session
	// id is stable while the process runs.
	second, secondNonce, err := h.client.FetchAttestation(context.Background())
	if err != nil {
		t.Fatalf("second attestation: %v", err)
	}
	if bytes.Equal(nonce, secondNonce) {
		t.Fatal("each attestation must carry a fresh nonce")
	}
	if second.SessionID != attestation.SessionID {
		t.Fatal("the session id is stable for the process lifetime")
	}
	if _, err := core.VerifyDevDocument(
		second.AttestationDocument,
		h.rootPublic,
		expectation(t, second, secondNonce),
		time.Now(),
		core.ClockSkewSeconds*time.Second,
	); err != nil {
		t.Fatalf("second document: %v", err)
	}
}

func expectation(t *testing.T, attestation core.Attestation, nonce []byte) core.DevExpectation {
	t.Helper()
	sessionID, err := base64URL(attestation.SessionID)
	if err != nil {
		t.Fatalf("session id: %v", err)
	}
	publicKey, err := base64URL(attestation.SessionPublicKey)
	if err != nil {
		t.Fatalf("session key: %v", err)
	}
	return core.DevExpectation{
		Nonce:            nonce,
		SessionID:        sessionID,
		SessionPublicKey: publicKey,
		Measurement:      devMeasurement,
	}
}

func base64URL(value string) ([]byte, error) {
	return base64.RawURLEncoding.DecodeString(value)
}

func TestAttestationRejectsABadNonce(t *testing.T) {
	h := newHarness(t)
	for _, query := range []string{"", "?nonce=", "?nonce=short", "?nonce=!!!!"} {
		response, err := http.Get(h.server.URL + "/attestation" + query)
		if err != nil {
			t.Fatalf("get: %v", err)
		}
		body, _ := io.ReadAll(response.Body)
		response.Body.Close()
		if response.StatusCode != http.StatusBadRequest {
			t.Fatalf("%q: status = %d (%s)", query, response.StatusCode, body)
		}
		if !bytes.Contains(body, []byte("invalid_nonce")) {
			t.Fatalf("%q: unexpected body %s", query, body)
		}
	}
}

func TestChatStreamsTheUpstreamVerbatim(t *testing.T) {
	h := newHarness(t)
	body := chatBody()
	stream, err := h.client.Do(context.Background(), h.token(t, farFuture(), "chat"), body)
	if err != nil {
		t.Fatalf("do: %v", err)
	}
	plaintext, err := stream.ReadAll()
	if err != nil {
		t.Fatalf("read: %v", err)
	}
	if !bytes.Equal(plaintext, []byte("data: one\n\ndata: two\n\ndata: [DONE]\n\n")) {
		t.Fatalf("stream = %q", plaintext)
	}
	if got := h.upstream.LastBody(); !bytes.Equal(got, body) {
		t.Fatalf("upstream body changed:\n got %s\nwant %s", got, body)
	}
	if h.upstream.Calls() != 1 {
		t.Fatalf("upstream calls = %d", h.upstream.Calls())
	}

	logs := h.logContents()
	if strings.Contains(logs, canaryPrompt) {
		t.Fatalf("prompt leaked into logs: %s", logs)
	}
	if strings.Contains(logs, "canary-token") {
		t.Fatalf("token leaked into logs: %s", logs)
	}
	if !strings.Contains(logs, "request_id") {
		t.Fatalf("expected a request log line: %s", logs)
	}
}

func TestChatSealsAnErrorForABadToken(t *testing.T) {
	h := newHarness(t)
	stream, err := h.client.Do(context.Background(), "not.a.token", chatBody())
	if err != nil {
		t.Fatalf("do: %v", err)
	}
	plaintext, err := stream.ReadAll()
	if err != nil {
		t.Fatalf("read: %v", err)
	}
	error := sealedError(t, plaintext)
	if error.Code != "unauthorized" || error.Status != http.StatusUnauthorized {
		t.Fatalf("sealed error = %+v", error)
	}
	if h.upstream.Calls() != 0 {
		t.Fatal("a denied request must never reach the upstream")
	}
}

func TestChatRejectsAWrongScopeAndAnExpiredToken(t *testing.T) {
	h := newHarness(t)
	for _, token := range []string{
		h.token(t, farFuture(), "admin"),
		h.token(t, 1000000000, "chat"),
	} {
		stream, err := h.client.Do(context.Background(), token, chatBody())
		if err != nil {
			t.Fatalf("do: %v", err)
		}
		plaintext, err := stream.ReadAll()
		if err != nil {
			t.Fatalf("read: %v", err)
		}
		if got := sealedError(t, plaintext); got.Code != "unauthorized" {
			t.Fatalf("sealed error = %+v", got)
		}
	}
	if h.upstream.Calls() != 0 {
		t.Fatal("no denied request may reach the upstream")
	}
}

func TestChatRejectsAReplay(t *testing.T) {
	h := newHarness(t)
	token := h.token(t, farFuture(), "chat")
	sealed, err := h.client.Seal(context.Background(), token, chatBody(), "0b7f1c4a-9d1e-4f6a-8a3b-2c5d7e9f1a2b", 0)
	if err != nil {
		t.Fatalf("seal: %v", err)
	}
	first, err := h.client.DoSealed(context.Background(), sealed)
	if err != nil {
		t.Fatalf("first: %v", err)
	}
	if _, err := first.ReadAll(); err != nil {
		t.Fatalf("first read: %v", err)
	}
	if h.upstream.Calls() != 1 {
		t.Fatalf("upstream calls = %d", h.upstream.Calls())
	}

	replay, err := h.client.Seal(context.Background(), token, chatBody(), "0b7f1c4a-9d1e-4f6a-8a3b-2c5d7e9f1a2b", 0)
	if err != nil {
		t.Fatalf("second seal: %v", err)
	}
	stream, err := h.client.DoSealed(context.Background(), replay)
	if err != nil {
		t.Fatalf("replay: %v", err)
	}
	plaintext, err := stream.ReadAll()
	if err != nil {
		t.Fatalf("replay read: %v", err)
	}
	if got := sealedError(t, plaintext); got.Code != "replayed" || got.Status != http.StatusConflict {
		t.Fatalf("sealed error = %+v", got)
	}
	if h.upstream.Calls() != 1 {
		t.Fatal("a replayed request must not reach the upstream again")
	}
}

func TestChatRejectsAStaleTimestamp(t *testing.T) {
	h := newHarness(t)
	stale := time.Now().Add(-1 * time.Hour).Unix()
	sealed, err := h.client.Seal(context.Background(), h.token(t, farFuture(), "chat"), chatBody(), "", stale)
	if err != nil {
		t.Fatalf("seal: %v", err)
	}
	stream, err := h.client.DoSealed(context.Background(), sealed)
	if err != nil {
		t.Fatalf("do: %v", err)
	}
	plaintext, err := stream.ReadAll()
	if err != nil {
		t.Fatalf("read: %v", err)
	}
	if got := sealedError(t, plaintext); got.Code != "stale_request" {
		t.Fatalf("sealed error = %+v", got)
	}
	if h.upstream.Calls() != 0 {
		t.Fatal("a stale request must not reach the upstream")
	}
}

func TestChatRejectsAnUnsealedRequest(t *testing.T) {
	h := newHarness(t)
	response, err := http.Post(h.server.URL+"/v1/chat/completions", "application/json", strings.NewReader(`{"model":"m"}`))
	if err != nil {
		t.Fatalf("post: %v", err)
	}
	defer response.Body.Close()
	if response.StatusCode != http.StatusBadRequest {
		t.Fatalf("status = %d", response.StatusCode)
	}
	body, _ := io.ReadAll(response.Body)
	if !bytes.Contains(body, []byte("sealed_session_required")) {
		t.Fatalf("body = %s", body)
	}
}

func TestChatSealsAnUpstreamFailure(t *testing.T) {
	h := newHarness(t)
	h.upstream.mu.Lock()
	h.upstream.failWith = errors.New("attestation failed")
	h.upstream.mu.Unlock()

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
}

func TestChatPreservesAnUpstreamErrorStatus(t *testing.T) {
	h := newHarness(t)
	h.upstream.mu.Lock()
	h.upstream.status = http.StatusTooManyRequests
	h.upstream.body = `{"error":{"code":"rate_limit","message":"slow down"}}`
	h.upstream.header = http.Header{
		"Content-Type":             []string{"application/json"},
		"Retry-After":              []string{"12"},
		"X-Tinfoil-Usage-Metrics":  []string{"prompt_tokens=4,completion_tokens=0"},
		"X-Not-Allowlisted-Header": []string{"drop me"},
	}
	h.upstream.mu.Unlock()

	stream, err := h.client.Do(context.Background(), h.token(t, farFuture(), "chat"), chatBody())
	if err != nil {
		t.Fatalf("do: %v", err)
	}
	head, ok := stream.Head()
	if !ok {
		t.Fatal("expected a sealed response head")
	}
	if head.Version != core.Version || head.Status != http.StatusTooManyRequests {
		t.Fatalf("head = %+v", head)
	}
	if head.Headers["content-type"] != "application/json" || head.Headers["retry-after"] != "12" {
		t.Fatalf("allowlisted headers = %v", head.Headers)
	}
	if head.Headers["x-tinfoil-usage-metrics"] != "prompt_tokens=4,completion_tokens=0" {
		t.Fatalf("usage header = %v", head.Headers)
	}
	if _, leaked := head.Headers["x-not-allowlisted-header"]; leaked {
		t.Fatalf("non-allowlisted header was exposed: %v", head.Headers)
	}
	plaintext, err := stream.ReadAll()
	if err != nil {
		t.Fatalf("read: %v", err)
	}
	if string(plaintext) != `{"error":{"code":"rate_limit","message":"slow down"}}` {
		t.Fatalf("body = %q", plaintext)
	}
	logs := h.logContents()
	if !strings.Contains(logs, "status=429") || !strings.Contains(logs, "usage_header=") {
		t.Fatalf("expected status and usage in logs: %s", logs)
	}
	if strings.Contains(logs, "slow down") {
		t.Fatalf("upstream body leaked into logs: %s", logs)
	}
}

func TestChatPreservesSseOrderAcrossManyChunks(t *testing.T) {
	h := newHarness(t)
	var want strings.Builder
	for index := 0; index < 200; index++ {
		want.WriteString("data: {\"index\":")
		want.WriteString(strings.Repeat("x", 500))
		want.WriteString("}\n\n")
	}
	h.upstream.mu.Lock()
	h.upstream.body = want.String()
	h.upstream.mu.Unlock()

	stream, err := h.client.Do(context.Background(), h.token(t, farFuture(), "chat"), chatBody())
	if err != nil {
		t.Fatalf("do: %v", err)
	}
	plaintext, err := stream.ReadAll()
	if err != nil {
		t.Fatalf("read: %v", err)
	}
	if string(plaintext) != want.String() {
		t.Fatal("the stream was reordered or truncated")
	}
}

func TestHealthzHasNoUserData(t *testing.T) {
	h := newHarness(t)
	response, err := http.Get(h.server.URL + "/healthz")
	if err != nil {
		t.Fatalf("get: %v", err)
	}
	defer response.Body.Close()
	body, _ := io.ReadAll(response.Body)
	if response.StatusCode != http.StatusOK {
		t.Fatalf("status = %d", response.StatusCode)
	}
	if !bytes.Contains(body, []byte(`"status":"ok"`)) || !bytes.Contains(body, []byte(`"mode":"dev"`)) {
		t.Fatalf("body = %s", body)
	}
}

func TestUnknownPathIs404(t *testing.T) {
	h := newHarness(t)
	response, err := http.Get(h.server.URL + "/search")
	if err != nil {
		t.Fatalf("get: %v", err)
	}
	defer response.Body.Close()
	if response.StatusCode != http.StatusNotFound {
		t.Fatalf("status = %d", response.StatusCode)
	}
}

func TestServerRequiresAnEntitlementKey(t *testing.T) {
	if _, err := core.New(core.Config{SessionID: make([]byte, core.SessionIDLen)}); err == nil {
		t.Fatal("a server without an entitlement key must not start")
	}
}

type sealedErrorBody struct {
	Code    string `json:"code"`
	Message string `json:"message"`
	Status  int    `json:"status"`
}

func sealedError(t *testing.T, plaintext []byte) sealedErrorBody {
	t.Helper()
	var envelope struct {
		Version int `json:"version"`
		Error   struct {
			Code    string `json:"code"`
			Message string `json:"message"`
			Status  int    `json:"status"`
		} `json:"error"`
	}
	if err := json.Unmarshal(plaintext, &envelope); err != nil {
		t.Fatalf("sealed error is not JSON: %q", plaintext)
	}
	if envelope.Version != 1 || envelope.Error.Code == "" {
		t.Fatalf("not a sealed error: %q", plaintext)
	}
	return sealedErrorBody{Code: envelope.Error.Code, Message: envelope.Error.Message, Status: envelope.Error.Status}
}

func farFuture() int64 {
	return time.Now().Add(24 * time.Hour).Unix()
}

func TestChatRequiresTheAttestedSessionID(t *testing.T) {
	h := newHarness(t)
	token := h.token(t, farFuture(), "chat")
	sealed, err := h.client.Seal(context.Background(), token, chatBody(), "", 0)
	if err != nil {
		t.Fatalf("seal: %v", err)
	}
	request, err := http.NewRequest(http.MethodPost, h.server.URL+"/v1/chat/completions", bytes.NewReader(sealed.Body))
	if err != nil {
		t.Fatalf("request: %v", err)
	}
	request.Header.Set("Content-Type", core.ContentTypeEnvelope)
	request.Header.Set(core.HeaderSession, "AAAAAAAAAAAAAAAAAAAAAA")
	request.Header.Set(core.HeaderEnc, sealed.EncHeader)
	response, err := http.DefaultClient.Do(request)
	if err != nil {
		t.Fatalf("do: %v", err)
	}
	defer response.Body.Close()
	if response.StatusCode != http.StatusBadRequest {
		t.Fatalf("status = %d", response.StatusCode)
	}
	body, _ := io.ReadAll(response.Body)
	if !bytes.Contains(body, []byte("sealed_session_required")) {
		t.Fatalf("body = %s", body)
	}
	if h.upstream.Calls() != 0 {
		t.Fatal("a request bound to another session must not reach the upstream")
	}
}

func TestChatRefusesASecondRequestOnOneSealedSession(t *testing.T) {
	h := newHarness(t)
	token := h.token(t, farFuture(), "chat")
	sealed, err := h.client.Seal(context.Background(), token, chatBody(), "", 0)
	if err != nil {
		t.Fatalf("seal: %v", err)
	}
	first, err := h.client.DoSealed(context.Background(), sealed)
	if err != nil {
		t.Fatalf("first: %v", err)
	}
	if _, err := first.ReadAll(); err != nil {
		t.Fatalf("first read: %v", err)
	}

	second, err := h.client.DoSealed(context.Background(), sealed)
	if err != nil {
		t.Fatalf("second: %v", err)
	}
	plaintext, err := second.ReadAll()
	if err != nil {
		t.Fatalf("second read: %v", err)
	}
	if got := sealedError(t, plaintext); got.Code != "replayed" || got.Status != http.StatusConflict {
		t.Fatalf("sealed error = %+v", got)
	}
	if h.upstream.Calls() != 1 {
		t.Fatalf("upstream calls = %d, want 1", h.upstream.Calls())
	}
}

func TestChatMapsAnOversizedEnvelopeBodyTo413(t *testing.T) {
	h := newHarness(t)
	// A body just over the envelope limit but inside the sealed-body limit:
	// the envelope still fits, so the core reaches its own size check.
	tooBig := append([]byte{'{'}, bytes.Repeat([]byte{'a'}, core.MaxEnvelopeBody)...)
	body := append([]byte(`{"model":"m","stream":true,"messages":[{"role":"user","content":"`), tooBig...)
	body = append(body, []byte(`"}]}`)...)

	sealed, err := h.client.Seal(context.Background(), h.token(t, farFuture(), "chat"), body, "", 0)
	if err != nil {
		t.Fatalf("seal: %v", err)
	}
	stream, err := h.client.DoSealed(context.Background(), sealed)
	if err != nil {
		t.Fatalf("do: %v", err)
	}
	plaintext, err := stream.ReadAll()
	if err != nil {
		t.Fatalf("read: %v", err)
	}
	if got := sealedError(t, plaintext); got.Code != "payload_too_large" || got.Status != http.StatusRequestEntityTooLarge {
		t.Fatalf("sealed error = %+v", got)
	}
	if h.upstream.Calls() != 0 {
		t.Fatal("an oversized request must not reach the upstream")
	}
}

// rawFrames posts a sealed request and returns every complete frame:
// len || nonce || ciphertext.
func rawFrames(t *testing.T, h *harness, sealed *core.Sealed) [][]byte {
	t.Helper()
	request, err := http.NewRequest(http.MethodPost, h.server.URL+"/v1/chat/completions", bytes.NewReader(sealed.Body))
	if err != nil {
		t.Fatalf("request: %v", err)
	}
	request.Header.Set("Content-Type", core.ContentTypeEnvelope)
	request.Header.Set(core.HeaderSession, sealed.SessionHeader)
	request.Header.Set(core.HeaderEnc, sealed.EncHeader)
	response, err := http.DefaultClient.Do(request)
	if err != nil {
		t.Fatalf("do: %v", err)
	}
	defer response.Body.Close()
	if response.StatusCode != http.StatusOK {
		t.Fatalf("status = %d", response.StatusCode)
	}
	stream, err := io.ReadAll(response.Body)
	if err != nil {
		t.Fatalf("body: %v", err)
	}
	var frames [][]byte
	for len(stream) > 0 {
		if len(stream) < 4 {
			t.Fatal("truncated frame header")
		}
		length := int(binary.BigEndian.Uint32(stream[:4]))
		if length <= 0 || 4+length > len(stream) {
			t.Fatalf("frame length %d does not fit in %d bytes", length, len(stream))
		}
		frames = append(frames, append([]byte(nil), stream[:4+length]...))
		stream = stream[4+length:]
	}
	return frames
}

func TestRequestIDReplayIsRefusedWithAFreshSession(t *testing.T) {
	h := newHarness(t)
	token := h.token(t, farFuture(), "chat")
	const requestID = "11111111-2222-4333-8444-555555555555"

	first, err := h.client.Seal(context.Background(), token, chatBody(), requestID, 0)
	if err != nil {
		t.Fatalf("first seal: %v", err)
	}
	second, err := h.client.Seal(context.Background(), token, chatBody(), requestID, 0)
	if err != nil {
		t.Fatalf("second seal: %v", err)
	}
	if first.EncHeader == second.EncHeader {
		t.Fatal("the two seals must use different sessions")
	}

	stream, err := h.client.DoSealed(context.Background(), first)
	if err != nil {
		t.Fatalf("first: %v", err)
	}
	if _, err := stream.ReadAll(); err != nil {
		t.Fatalf("first read: %v", err)
	}

	replay, err := h.client.DoSealed(context.Background(), second)
	if err != nil {
		t.Fatalf("second: %v", err)
	}
	plaintext, err := replay.ReadAll()
	if err != nil {
		t.Fatalf("second read: %v", err)
	}
	if got := sealedError(t, plaintext); got.Code != "replayed" || got.Status != http.StatusConflict {
		t.Fatalf("sealed error = %+v", got)
	}
	if h.upstream.Calls() != 1 {
		t.Fatalf("upstream calls = %d, want 1", h.upstream.Calls())
	}
}

func TestNoTwoFramesForOneEncShareANonce(t *testing.T) {
	h := newHarness(t)
	// More than one frame of response, so the layout and the per-frame nonce
	// are checked across a real stream rather than a single frame.
	h.upstream.body = strings.Repeat("data: padding\n\n", 4000)
	token := h.token(t, farFuture(), "chat")
	sealed, err := h.client.Seal(context.Background(), token, chatBody(), "", 0)
	if err != nil {
		t.Fatalf("seal: %v", err)
	}

	first := rawFrames(t, h, sealed)
	// The same enc again: the core answers a sealed `replayed` error under the
	// same session key. With a random per-frame nonce that frame cannot share a
	// key and nonce with any frame of the first response.
	replay := rawFrames(t, h, sealed)
	if len(replay) != 1 {
		t.Fatalf("the replay answer has %d frames, want 1", len(replay))
	}

	all := append(append([][]byte{}, first...), replay...)
	seen := make(map[string]int, len(all))
	var firstNonce string
	for index, frame := range all {
		// The layout is a 4-byte length, the 12-byte nonce, then the
		// ciphertext and tag.
		if len(frame) < 4+core.FrameNonceLen+core.AEADTagLen {
			t.Fatalf("frame %d is %d bytes", index, len(frame))
		}
		if length := int(binary.BigEndian.Uint32(frame[:4])); length != len(frame)-4 {
			t.Fatalf("frame %d length field = %d, body is %d bytes", index, length, len(frame)-4)
		}
		nonce := frame[4 : 4+core.FrameNonceLen]
		ciphertext := frame[4+core.FrameNonceLen:]
		if len(ciphertext) < core.AEADTagLen {
			t.Fatalf("frame %d ciphertext is %d bytes", index, len(ciphertext))
		}
		// The stream decrypted, so every frame is a real GCM message; a nonce
		// of zeros with the sequence in its tail is the old on-wire format and
		// must not appear.
		sequence := make([]byte, core.FrameNonceLen)
		binary.BigEndian.PutUint64(sequence[4:], uint64(index))
		if bytes.Equal(nonce, sequence) {
			t.Fatalf("frame %d carries the sequence as its nonce", index)
		}
		if index == 0 {
			firstNonce = string(nonce)
		}
		if previous, duplicate := seen[string(nonce)]; duplicate {
			t.Fatalf("frames %d and %d share a nonce for one enc", previous, index)
		}
		seen[string(nonce)] = index
	}
	if len(seen) != len(all) {
		t.Fatalf("%d unique nonces for %d frames", len(seen), len(all))
	}
	// The first response has several frames and they differ, which is the
	// property a prefix check alone would not prove.
	if len(first) < 2 {
		t.Fatalf("the first response has %d frames", len(first))
	}
	if string(first[1][4:4+core.FrameNonceLen]) == firstNonce {
		t.Fatal("two frames of one response share a nonce")
	}
}

func TestActiveRoutesShareTheSealedPath(t *testing.T) {
	cases := []struct {
		name        string
		route       core.Route
		body        []byte
		upstream    string
		status      int
		contentType string
	}{
		{
			name:        "chat streaming",
			route:       core.RouteChat,
			body:        []byte(`{"model":"confide-core-v1","stream":true,"messages":[{"role":"user","content":"hi"}]}`),
			upstream:    "data: {\"choices\":[{\"delta\":{\"content\":\"hi\"}}]}\n\ndata: [DONE]\n\n",
			status:      http.StatusOK,
			contentType: "text/event-stream",
		},
		{
			name:        "chat non-streaming",
			route:       core.RouteChat,
			body:        []byte(`{"model":"confide-core-v1","stream":false,"messages":[{"role":"user","content":"hi"}]}`),
			upstream:    `{"id":"chatcmpl-1","object":"chat.completion","choices":[{"index":0,"message":{"role":"assistant","content":"hello"},"finish_reason":"stop"}]}`,
			status:      http.StatusOK,
			contentType: "application/json",
		},
		{
			name:        "models catalog",
			route:       core.RouteModels,
			body:        []byte(`{}`),
			upstream:    `{"object":"list","data":[{"id":"confide-core-v1","object":"model"}]}`,
			status:      http.StatusOK,
			contentType: "application/json",
		},
		{
			name:        "speech binary",
			route:       core.RouteSpeech,
			body:        []byte(`{"model":"voxtral-tts","input":"hello","voice":"alloy"}`),
			upstream:    "RIFF\x00\x00\x00\x00WAVEfmt \x10\x00\x00\x00\x01\x00\x01\x00\x00\x7d\x00\x00\x00\xfa\x00\x00\x02\x00\x10\x00data\x00\x00\x00\x00",
			status:      http.StatusOK,
			contentType: "audio/wav",
		},
	}
	for _, testCase := range cases {
		t.Run(testCase.name, func(t *testing.T) {
			h := newHarness(t)
			h.upstream.mu.Lock()
			h.upstream.body = testCase.upstream
			h.upstream.status = testCase.status
			h.upstream.header = http.Header{"Content-Type": []string{testCase.contentType}}
			h.upstream.mu.Unlock()

			stream, err := h.client.DoRoute(context.Background(), testCase.route, h.token(t, farFuture(), "chat"), testCase.body)
			if err != nil {
				t.Fatalf("do: %v", err)
			}
			head, ok := stream.Head()
			if !ok {
				t.Fatal("missing response head")
			}
			if head.Status != testCase.status || head.Headers["content-type"] != testCase.contentType {
				t.Fatalf("head = %+v", head)
			}
			plaintext, err := stream.ReadAll()
			if err != nil {
				t.Fatalf("read: %v", err)
			}
			if string(plaintext) != testCase.upstream {
				t.Fatalf("body = %q, want %q", plaintext, testCase.upstream)
			}
			h.upstream.mu.Lock()
			defer h.upstream.mu.Unlock()
			if len(h.upstream.routes) != 1 || h.upstream.routes[0] != testCase.route {
				t.Fatalf("routes = %v", h.upstream.routes)
			}
			if !bytes.Equal(h.upstream.bodies[0], testCase.body) {
				t.Fatalf("upstream body changed: %s", h.upstream.bodies[0])
			}
		})
	}
}

func TestRouteMustMatchTheRequestPath(t *testing.T) {
	h := newHarness(t)
	sealed, err := h.client.SealRoute(context.Background(), core.RouteModels, h.token(t, farFuture(), "chat"), []byte(`{}`), "", 0)
	if err != nil {
		t.Fatalf("seal: %v", err)
	}
	// The envelope says models but is sent to the chat path. DoSealed picks the
	// path from Sealed.Route, so redirect it to produce the mismatch.
	sealed.Route = core.RouteChat
	stream, err := h.client.DoSealed(context.Background(), sealed)
	if err != nil {
		t.Fatalf("do: %v", err)
	}
	plaintext, err := stream.ReadAll()
	if err != nil {
		t.Fatalf("read: %v", err)
	}
	if got := sealedError(t, plaintext); got.Code != "bad_request" || got.Status != http.StatusBadRequest {
		t.Fatalf("sealed error = %+v", got)
	}
	if h.upstream.Calls() != 0 {
		t.Fatal("a mismatched route must not reach the upstream")
	}
}

func TestEmptyUpstreamBodyHasOnlyTheHeadFrame(t *testing.T) {
	h := newHarness(t)
	h.upstream.mu.Lock()
	h.upstream.body = ""
	h.upstream.status = http.StatusNoContent
	h.upstream.header = http.Header{}
	h.upstream.mu.Unlock()

	stream, err := h.client.Do(context.Background(), h.token(t, farFuture(), "chat"), chatBody())
	if err != nil {
		t.Fatalf("do: %v", err)
	}
	head, ok := stream.Head()
	if !ok || head.Status != http.StatusNoContent || len(head.Headers) != 0 {
		t.Fatalf("head = %+v, ok = %v", head, ok)
	}
	plaintext, err := stream.ReadAll()
	if err != nil {
		t.Fatalf("read: %v", err)
	}
	if len(plaintext) != 0 {
		t.Fatalf("body = %q, want empty", plaintext)
	}
}

func TestUsageTrailerIsLoggedSafely(t *testing.T) {
	h := newHarness(t)
	h.upstream.mu.Lock()
	h.upstream.body = "data: ok\n\n"
	h.upstream.trailer = http.Header{
		"X-Tinfoil-Usage-Metrics": []string{"completion_tokens=5,prompt_tokens=3"},
	}
	h.upstream.mu.Unlock()

	stream, err := h.client.Do(context.Background(), h.token(t, farFuture(), "chat"), chatBody())
	if err != nil {
		t.Fatalf("do: %v", err)
	}
	if _, err := stream.ReadAll(); err != nil {
		t.Fatalf("read: %v", err)
	}
	logs := h.logContents()
	if !strings.Contains(logs, `usage_trailer="completion_tokens=5,prompt_tokens=3"`) {
		t.Fatalf("expected sorted sanitized usage trailer in logs: %s", logs)
	}
	if strings.Contains(logs, canaryPrompt) {
		t.Fatalf("prompt leaked into logs: %s", logs)
	}
}
