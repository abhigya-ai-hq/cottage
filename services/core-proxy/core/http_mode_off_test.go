//go:build off

package core

// Off-mode tests. The static-key mode exists to prove the sealing path without
// an attestation document, so the test drives the real HTTP surface with a
// hand-built sealed request.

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

type offUpstream struct {
	calls int
	body  string
}

func (u *offUpstream) Send(ctx context.Context, route Route, body []byte) (*http.Response, error) {
	u.calls++
	return &http.Response{
		StatusCode: http.StatusOK,
		Header:     http.Header{"Content-Type": []string{"text/event-stream"}},
		Body:       io.NopCloser(strings.NewReader(u.body)),
	}, nil
}

func TestOffModeServesAStaticKeySession(t *testing.T) {
	entitlementPublic, issuer, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatalf("entitlement key: %v", err)
	}
	attestor, err := NewOffAttestor()
	if err != nil {
		t.Fatalf("attestor: %v", err)
	}
	sessionID := make([]byte, SessionIDLen)
	if _, err := rand.Read(sessionID); err != nil {
		t.Fatalf("session id: %v", err)
	}
	sessionKey := make([]byte, KeyLen)
	if _, err := rand.Read(sessionKey); err != nil {
		t.Fatalf("session key: %v", err)
	}
	upstream := &offUpstream{body: "data: one\n\ndata: [DONE]\n\n"}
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
	httpServer := httptest.NewServer(server.Handler())
	t.Cleanup(httpServer.Close)

	nonce := make([]byte, NonceLen)
	if _, err := rand.Read(nonce); err != nil {
		t.Fatalf("nonce: %v", err)
	}
	response, err := http.Get(httpServer.URL + "/attestation?nonce=" + base64.RawURLEncoding.EncodeToString(nonce))
	if err != nil {
		t.Fatalf("attestation: %v", err)
	}
	defer response.Body.Close()
	if response.StatusCode != http.StatusOK {
		t.Fatalf("attestation status = %d", response.StatusCode)
	}
	var attestation Attestation
	if err := json.NewDecoder(response.Body).Decode(&attestation); err != nil {
		t.Fatalf("attestation body: %v", err)
	}
	if attestation.Mode != "off" {
		t.Fatalf("mode = %q, want off", attestation.Mode)
	}
	if len(attestation.AttestationDocument) != 0 {
		t.Fatal("off mode must not serve a document")
	}
	if want := base64.RawURLEncoding.EncodeToString(server.SessionPublicKey()); attestation.SessionPublicKey != want {
		t.Fatalf("session public key = %q, want %q", attestation.SessionPublicKey, want)
	}

	sender, err := newSender(sessionID, server.SessionPublicKey())
	if err != nil {
		t.Fatalf("sender: %v", err)
	}
	token, err := IssueEntitlement(issuer, "user-test-1", time.Now().Add(time.Hour).Unix(), "chat")
	if err != nil {
		t.Fatalf("token: %v", err)
	}
	envelope, err := buildEnvelope(
		RouteChat,
		"00000000-0000-4000-8000-000000000000",
		time.Now().Unix(),
		token,
		[]byte(`{"model":"mock","stream":true,"messages":[]}`),
	)
	if err != nil {
		t.Fatalf("envelope: %v", err)
	}
	sealed, err := sender.sealRequest(envelope)
	if err != nil {
		t.Fatalf("seal: %v", err)
	}
	request, err := http.NewRequest(http.MethodPost, httpServer.URL+"/v1/chat/completions", bytes.NewReader(sealed))
	if err != nil {
		t.Fatalf("request: %v", err)
	}
	request.Header.Set("Content-Type", ContentTypeEnvelope)
	request.Header.Set(HeaderSession, base64.RawURLEncoding.EncodeToString(sessionID))
	request.Header.Set(HeaderEnc, base64.RawURLEncoding.EncodeToString(sender.enc))
	response, err = http.DefaultClient.Do(request)
	if err != nil {
		t.Fatalf("chat: %v", err)
	}
	defer response.Body.Close()
	if response.StatusCode != http.StatusOK {
		t.Fatalf("chat status = %d", response.StatusCode)
	}
	framed, err := io.ReadAll(response.Body)
	if err != nil {
		t.Fatalf("chat body: %v", err)
	}
	if len(framed) < 4 {
		t.Fatalf("chat body is %d bytes", len(framed))
	}
	opener, err := sender.opener()
	if err != nil {
		t.Fatalf("opener: %v", err)
	}
	remaining := framed
	openNext := func() []byte {
		if len(remaining) < 4 {
			t.Fatal("truncated frame header")
		}
		length := int(binary.BigEndian.Uint32(remaining[:4]))
		if length <= 0 || 4+length > len(remaining) {
			t.Fatalf("frame length %d does not fit in %d bytes", length, len(remaining))
		}
		body := remaining[4 : 4+length]
		remaining = remaining[4+length:]
		plaintext, err := opener.openFrame(body)
		if err != nil {
			t.Fatalf("open frame: %v", err)
		}
		return plaintext
	}
	headPayload := openNext()
	head, err := parseResponseHead(headPayload)
	if err != nil {
		t.Fatalf("parse head: %v", err)
	}
	if head.Status != http.StatusOK || head.Headers["content-type"] != "text/event-stream" {
		t.Fatalf("head = %+v", head)
	}
	plaintext := openNext()
	if string(plaintext) != upstream.body {
		t.Fatalf("plaintext = %q, want %q", plaintext, upstream.body)
	}
	if len(remaining) != 0 {
		t.Fatalf("unexpected trailing frame bytes: %d", len(remaining))
	}
	if upstream.calls != 1 {
		t.Fatalf("upstream calls = %d, want 1", upstream.calls)
	}
}
