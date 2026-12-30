//go:build !nitro && !off

package core

// The single-use `enc` set has a claim/release/TTL lifecycle. These tests drive
// the real HTTP surface with a deliberately small capacity and an injectable
// clock.

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

type encTestUpstream struct {
	calls int
}

func (u *encTestUpstream) Send(ctx context.Context, route Route, body []byte) (*http.Response, error) {
	u.calls++
	return &http.Response{
		StatusCode: http.StatusOK,
		Header:     http.Header{"Content-Type": []string{"text/event-stream"}},
		Body:       io.NopCloser(strings.NewReader("data: ok\n\ndata: [DONE]\n\n")),
	}, nil
}

type sealedRequest struct {
	session   string
	enc       string
	body      []byte
	requestID string
	sender    *sender
}

type encHarness struct {
	server   *Server
	http     *httptest.Server
	upstream *encTestUpstream
	issuer   ed25519.PrivateKey
	now      time.Time
}

func newEncHarness(t *testing.T, capacity int) *encHarness {
	t.Helper()
	_, root, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatalf("dev root: %v", err)
	}
	attestor, err := NewDevAttestor(root, "dev-measurement-v1", 0)
	if err != nil {
		t.Fatalf("attestor: %v", err)
	}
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
	upstream := &encTestUpstream{}
	server, err := New(Config{
		SessionPrivateKey:    sessionKey,
		SessionID:            sessionID,
		Attestor:             attestor,
		Upstream:             upstream,
		EntitlementPublicKey: entitlementPublic,
	})
	if err != nil {
		t.Fatalf("server: %v", err)
	}
	harness := &encHarness{
		server:   server,
		upstream: upstream,
		issuer:   issuer,
		now:      time.Now(),
	}
	server.encs = newSeenSet(capacity, EncTTLSeconds*time.Second)
	server.now = func() time.Time { return harness.now }
	httpServer := httptest.NewServer(server.Handler())
	t.Cleanup(httpServer.Close)
	harness.http = httpServer
	return harness
}

// newSender establishes a fresh HPKE sender against the harness server.
func (h *encHarness) newSender(t *testing.T) *sender {
	t.Helper()
	created, err := newSender(h.server.sessionID, h.server.SessionPublicKey())
	if err != nil {
		t.Fatalf("sender: %v", err)
	}
	return created
}

// token mints a valid entitlement token.
func (h *encHarness) token(t *testing.T) string {
	t.Helper()
	token, err := IssueEntitlement(h.issuer, "user-test-1", h.now.Add(time.Hour).Unix(), "chat")
	if err != nil {
		t.Fatalf("token: %v", err)
	}
	return token
}

// sealOn seals body for sender on a fresh request id, stamped at issuedAt.
func (h *encHarness) sealOn(t *testing.T, sender *sender, token string, issuedAt time.Time, body []byte) sealedRequest {
	t.Helper()
	requestID, err := newUUID()
	if err != nil {
		t.Fatalf("request id: %v", err)
	}
	return h.sealOnID(t, sender, token, issuedAt, body, requestID)
}

// sealOnID seals body for sender with an explicit request id.
func (h *encHarness) sealOnID(t *testing.T, sender *sender, token string, issuedAt time.Time, body []byte, requestID string) sealedRequest {
	t.Helper()
	envelope, err := buildEnvelope(RouteChat, requestID, issuedAt.Unix(), token, body)
	if err != nil {
		t.Fatalf("envelope: %v", err)
	}
	sealed, err := sender.sealRequest(envelope)
	if err != nil {
		t.Fatalf("seal: %v", err)
	}
	return sealedRequest{
		session:   base64.RawURLEncoding.EncodeToString(h.server.sessionID),
		enc:       base64.RawURLEncoding.EncodeToString(sender.enc),
		body:      sealed,
		requestID: requestID,
		sender:    sender,
	}
}

// sealRaw seals an arbitrary plaintext on sender. It exists to build an
// envelope that fails to parse.
func (h *encHarness) sealRaw(t *testing.T, sender *sender, plaintext []byte) sealedRequest {
	t.Helper()
	sealed, err := sender.sealRequest(plaintext)
	if err != nil {
		t.Fatalf("seal: %v", err)
	}
	return sealedRequest{
		session: base64.RawURLEncoding.EncodeToString(h.server.sessionID),
		enc:     base64.RawURLEncoding.EncodeToString(sender.enc),
		body:    sealed,
		sender:  sender,
	}
}

// seal builds one sealed request on a fresh session, issued at the harness
// clock.
func (h *encHarness) seal(t *testing.T) sealedRequest {
	t.Helper()
	return h.sealOn(t, h.newSender(t), h.token(t), h.now, []byte(`{"model":"m","stream":true,"messages":[]}`))
}

// sealAt builds one sealed request stamped at issuedAt.
func (h *encHarness) sealAt(t *testing.T, issuedAt time.Time) sealedRequest {
	t.Helper()
	return h.sealOn(t, h.newSender(t), h.token(t), issuedAt, []byte(`{"model":"m","stream":true,"messages":[]}`))
}

// sealAgain sends a valid request on an existing sender, so the test can prove
// the `enc` marker was released.
func (h *encHarness) sealAgain(t *testing.T, request sealedRequest) sealedRequest {
	t.Helper()
	return h.sealOn(t, request.sender, h.token(t), h.now, []byte(`{"model":"m","stream":true,"messages":[]}`))
}

// post sends one sealed request and returns the status and the first frame body.
func (h *encHarness) post(t *testing.T, request sealedRequest) (int, []byte) {
	t.Helper()
	httpRequest, err := http.NewRequest(http.MethodPost, h.http.URL+"/v1/chat/completions", bytes.NewReader(request.body))
	if err != nil {
		t.Fatalf("request: %v", err)
	}
	httpRequest.Header.Set("Content-Type", ContentTypeEnvelope)
	httpRequest.Header.Set(HeaderSession, request.session)
	httpRequest.Header.Set(HeaderEnc, request.enc)
	response, err := http.DefaultClient.Do(httpRequest)
	if err != nil {
		t.Fatalf("do: %v", err)
	}
	defer response.Body.Close()
	raw, err := io.ReadAll(response.Body)
	if err != nil {
		t.Fatalf("body: %v", err)
	}
	if len(raw) < 4 {
		t.Fatalf("response is %d bytes", len(raw))
	}
	length := int(binary.BigEndian.Uint32(raw[:4]))
	if length <= 0 || 4+length > len(raw) {
		t.Fatalf("frame length %d does not fit in %d bytes", length, len(raw))
	}
	return response.StatusCode, raw[4 : 4+length]
}

func sealedErrorCode(t *testing.T, request sealedRequest, frame []byte) (string, int) {
	t.Helper()
	opener, err := request.sender.opener()
	if err != nil {
		t.Fatalf("opener: %v", err)
	}
	plaintext, err := opener.openFrame(frame)
	if err != nil {
		t.Fatalf("open frame: %v", err)
	}
	var parsed struct {
		Error struct {
			Code   string `json:"code"`
			Status int    `json:"status"`
		} `json:"error"`
	}
	if err := json.Unmarshal(plaintext, &parsed); err != nil {
		t.Fatalf("sealed error: %v", err)
	}
	return parsed.Error.Code, parsed.Error.Status
}

// TestEncMarkerIsReleasedOnAFailedRequest fills far past the capacity with
// failed requests and proves no marker survives a failure.
func TestEncMarkerIsReleasedOnAFailedRequest(t *testing.T) {
	const attempts = 100
	h := newEncHarness(t, 2)

	for index := 0; index < attempts; index++ {
		request := h.seal(t)
		// A body that is not the sealed envelope: the claim happens first, then
		// the unseal fails and the marker must be released.
		request.body = []byte("not a sealed envelope")
		status, frame := h.post(t, request)
		if status != http.StatusOK {
			t.Fatalf("attempt %d status = %d", index, status)
		}
		code, sealedStatus := sealedErrorCode(t, request, frame)
		if code == "overloaded" {
			t.Fatalf("attempt %d was refused as overloaded at capacity %d", index, 2)
		}
		if code != "bad_request" || sealedStatus != http.StatusBadRequest {
			t.Fatalf("attempt %d sealed error = %q/%d, want bad_request/400", index, code, sealedStatus)
		}
		if size := h.server.encs.Size(h.now); size != 0 {
			t.Fatalf("attempt %d left %d markers", index, size)
		}
	}
	if h.upstream.calls != 0 {
		t.Fatalf("upstream calls = %d, want 0", h.upstream.calls)
	}
}

// TestEncMarkerIsKeptOnlyForForwardedRequests proves the capacity bound applies
// to live forwarded sessions, that a duplicate is still `replayed`, and that
// the full set refuses a new session instead of evicting.
func TestEncMarkerIsKeptOnlyForForwardedRequests(t *testing.T) {
	h := newEncHarness(t, 2)

	first := h.seal(t)
	if status, _ := h.post(t, first); status != http.StatusOK {
		t.Fatalf("first status = %d", status)
	}
	second := h.seal(t)
	if status, _ := h.post(t, second); status != http.StatusOK {
		t.Fatalf("second status = %d", status)
	}
	if size := h.server.encs.Size(h.now); size != 2 {
		t.Fatalf("set size = %d, want 2", size)
	}

	// A duplicate of a live marker is `replayed`, never `overloaded`, even at
	// capacity: the duplicate check runs before the capacity check.
	status, frame := h.post(t, first)
	if status != http.StatusOK {
		t.Fatalf("replay status = %d", status)
	}
	if code, sealedStatus := sealedErrorCode(t, first, frame); code != "replayed" || sealedStatus != http.StatusConflict {
		t.Fatalf("replay sealed error = %q/%d, want replayed/409", code, sealedStatus)
	}

	// A third live session does not fit, and nothing was evicted.
	third := h.seal(t)
	status, frame = h.post(t, third)
	if status != http.StatusOK {
		t.Fatalf("third status = %d", status)
	}
	if code, sealedStatus := sealedErrorCode(t, third, frame); code != "overloaded" || sealedStatus != http.StatusServiceUnavailable {
		t.Fatalf("third sealed error = %q/%d, want overloaded/503", code, sealedStatus)
	}
	if size := h.server.encs.Size(h.now); size != 2 {
		t.Fatalf("set size = %d after a refused insert, want 2", size)
	}
	// The first marker survived the refused insert.
	status, frame = h.post(t, first)
	if status != http.StatusOK {
		t.Fatalf("second replay status = %d", status)
	}
	if code, _ := sealedErrorCode(t, first, frame); code != "replayed" {
		t.Fatalf("first marker was lost: sealed error = %q", code)
	}
	if h.upstream.calls != 2 {
		t.Fatalf("upstream calls = %d, want 2", h.upstream.calls)
	}
}

// TestEncMarkerExpires proves that a marker forgotten by expiry cannot produce
// a second forward: the replayed envelope is outside the issued_at window and is
// refused as stale.
func TestEncMarkerExpires(t *testing.T) {
	h := newEncHarness(t, 2)

	first := h.seal(t)
	if status, _ := h.post(t, first); status != http.StatusOK {
		t.Fatalf("first status = %d", status)
	}
	if size := h.server.encs.Size(h.now); size != 1 {
		t.Fatalf("set size = %d, want 1", size)
	}

	// Move past the marker TTL. The request id is older than the replay window
	// and issued_at is outside ±300 s, so the only acceptable answer is
	// stale_request with no forward.
	h.now = h.now.Add(EncTTLSeconds*time.Second + time.Second)
	if size := h.server.encs.Size(h.now); size != 0 {
		t.Fatalf("set size after expiry = %d, want 0", size)
	}
	status, frame := h.post(t, first)
	if status != http.StatusOK {
		t.Fatalf("expired replay status = %d", status)
	}
	if code, sealedStatus := sealedErrorCode(t, first, frame); code != "stale_request" || sealedStatus != http.StatusBadRequest {
		t.Fatalf("expired replay sealed error = %q/%d, want stale_request/400", code, sealedStatus)
	}
	if h.upstream.calls != 1 {
		t.Fatalf("upstream calls = %d, want 1: an expired marker must not forward again", h.upstream.calls)
	}
}

func TestSeenSetLifecycle(t *testing.T) {
	now := time.Now()
	set := newSeenSet(2, EncTTLSeconds*time.Second)

	if added, full := set.Add("a", now); !added || full {
		t.Fatal("a must be accepted")
	}
	if added, full := set.Add("b", now); !added || full {
		t.Fatal("b must be accepted")
	}
	if added, full := set.Add("c", now); added || !full {
		t.Fatalf("c = %v/%v, want refused/full", added, full)
	}
	if added, full := set.Add("a", now); added || full {
		t.Fatalf("a repeat = %v/%v, want duplicate", added, full)
	}
	set.Remove("a")
	if size := set.Size(now); size != 1 {
		t.Fatalf("size after remove = %d, want 1", size)
	}
	if added, full := set.Add("c", now); !added || full {
		t.Fatalf("c after release = %v/%v, want accepted", added, full)
	}
	// Both markers expire together and the set empties without an eviction.
	later := now.Add(EncTTLSeconds*time.Second + time.Second)
	if size := set.Size(later); size != 0 {
		t.Fatalf("size after TTL = %d, want 0", size)
	}
	if added, full := set.Add("d", later); !added || full {
		t.Fatalf("d after expiry = %v/%v, want accepted", added, full)
	}
}

// TestEncMarkerIsReleasedOnEveryPreForwardFailure drives each release trigger
// with an injectable clock and capacity. A leaked marker would make the follow
// up on the same `enc` a `replayed` refusal instead of a forward.
func TestEncMarkerIsReleasedOnEveryPreForwardFailure(t *testing.T) {
	body := []byte(`{"model":"m","stream":true,"messages":[]}`)
	oversized := []byte(`{"k":"` + strings.Repeat("a", MaxEnvelopeBody) + `"}`)

	cases := []struct {
		name   string
		code   string
		status int
		build  func(t *testing.T, h *encHarness) sealedRequest
	}{
		{
			name:   "invalid envelope",
			code:   "bad_request",
			status: http.StatusBadRequest,
			build: func(t *testing.T, h *encHarness) sealedRequest {
				return h.sealRaw(t, h.newSender(t), []byte("not an envelope"))
			},
		},
		{
			name:   "oversized envelope",
			code:   "payload_too_large",
			status: http.StatusRequestEntityTooLarge,
			build: func(t *testing.T, h *encHarness) sealedRequest {
				return h.sealOn(t, h.newSender(t), h.token(t), h.now, oversized)
			},
		},
		{
			name:   "stale issued_at",
			code:   "stale_request",
			status: http.StatusBadRequest,
			build: func(t *testing.T, h *encHarness) sealedRequest {
				return h.sealAt(t, h.now.Add(-time.Hour))
			},
		},
		{
			name:   "rejected token",
			code:   "unauthorized",
			status: http.StatusUnauthorized,
			build: func(t *testing.T, h *encHarness) sealedRequest {
				_, stranger, err := ed25519.GenerateKey(rand.Reader)
				if err != nil {
					t.Fatalf("stranger key: %v", err)
				}
				token, err := IssueEntitlement(stranger, "user-test-1", h.now.Add(time.Hour).Unix(), "chat")
				if err != nil {
					t.Fatalf("token: %v", err)
				}
				return h.sealOn(t, h.newSender(t), token, h.now, body)
			},
		},
		{
			name:   "duplicate request id",
			code:   "replayed",
			status: http.StatusConflict,
			build: func(t *testing.T, h *encHarness) sealedRequest {
				// Forward one request, then present its id on a fresh session.
				first := h.seal(t)
				if status, _ := h.post(t, first); status != http.StatusOK {
					t.Fatalf("precondition status = %d", status)
				}
				return h.sealOnID(t, h.newSender(t), h.token(t), h.now, body, first.requestID)
			},
		},
	}

	for _, testCase := range cases {
		t.Run(testCase.name, func(t *testing.T) {
			h := newEncHarness(t, 2)
			request := testCase.build(t, h)
			calls := h.upstream.calls
			size := h.server.encs.Size(h.now)

			status, frame := h.post(t, request)
			if status != http.StatusOK {
				t.Fatalf("status = %d", status)
			}
			code, sealedStatus := sealedErrorCode(t, request, frame)
			if code != testCase.code || sealedStatus != testCase.status {
				t.Fatalf("sealed error = %q/%d, want %q/%d", code, sealedStatus, testCase.code, testCase.status)
			}
			if h.upstream.calls != calls {
				t.Fatalf("upstream calls = %d, want %d", h.upstream.calls, calls)
			}
			if got := h.server.encs.Size(h.now); got != size {
				t.Fatalf("set size = %d after the failure, want %d", got, size)
			}

			// The marker is gone: the same `enc` can carry a valid request.
			follow := h.sealAgain(t, request)
			if status, _ := h.post(t, follow); status != http.StatusOK {
				t.Fatalf("follow up status = %d", status)
			}
			if h.upstream.calls != calls+1 {
				t.Fatalf("follow up was not forwarded: calls = %d, want %d", h.upstream.calls, calls+1)
			}
			if got := h.server.encs.Size(h.now); got != size+1 {
				t.Fatalf("set size = %d after the follow up, want %d", got, size+1)
			}
		})
	}
}

// TestEncMarkerTTLOutlivesTheFutureSkewWindow pins the TTL bound: a request
// stamped at the maximum future skew cannot be forwarded again after the old
// 600 s TTL, even when its request id has been evicted from the replay cache.
func TestEncMarkerTTLOutlivesTheFutureSkewWindow(t *testing.T) {
	h := newEncHarness(t, 2)
	// The request-id cache is bounded and may evict, so it must not be the
	// control this test relies on.
	h.server.replay = newReplayCache(1)

	// A request stamped at the maximum allowed future skew is accepted once.
	first := h.sealAt(t, h.now.Add(ClockSkewSeconds*time.Second))
	if status, _ := h.post(t, first); status != http.StatusOK {
		t.Fatalf("future-dated request status = %d", status)
	}
	if h.upstream.calls != 1 {
		t.Fatalf("upstream calls = %d, want 1", h.upstream.calls)
	}

	// A second forwarded request evicts the first request id.
	second := h.seal(t)
	if status, _ := h.post(t, second); status != http.StatusOK {
		t.Fatalf("second status = %d", status)
	}
	if h.upstream.calls != 2 {
		t.Fatalf("upstream calls = %d, want 2", h.upstream.calls)
	}

	// Past the old 600 s TTL the marker is still live, so the replay is
	// refused as a duplicate rather than forwarded or reported stale.
	h.now = h.now.Add(600*time.Second + 500*time.Millisecond)
	status, frame := h.post(t, first)
	if status != http.StatusOK {
		t.Fatalf("600.5 s replay status = %d", status)
	}
	if code, sealedStatus := sealedErrorCode(t, first, frame); code != "replayed" || sealedStatus != http.StatusConflict {
		t.Fatalf("600.5 s replay = %q/%d, want replayed/409", code, sealedStatus)
	}
	if h.upstream.calls != 2 {
		t.Fatalf("upstream calls at 600.5 s = %d, want 2", h.upstream.calls)
	}

	// Past the 900 s TTL the marker is gone and the request id was evicted, so
	// only the stale check remains: it refuses the forward.
	h.now = h.now.Add(301 * time.Second)
	status, frame = h.post(t, first)
	if status != http.StatusOK {
		t.Fatalf("901 s replay status = %d", status)
	}
	if code, sealedStatus := sealedErrorCode(t, first, frame); code != "stale_request" || sealedStatus != http.StatusBadRequest {
		t.Fatalf("901 s replay = %q/%d, want stale_request/400", code, sealedStatus)
	}
	if h.upstream.calls != 2 {
		t.Fatalf("upstream calls at 901 s = %d, want 2: a replay must not be forwarded", h.upstream.calls)
	}
	if got := h.server.encs.Size(h.now); got != 0 {
		t.Fatalf("set size = %d after an expired replay, want 0", got)
	}
}
