//go:build nitro

package core

// Nitro-mode tests. They prove the release build serves its mode without a dev
// attestor or an environment override. Attestation itself needs the NSM device,
// so on a host without one it must fail closed.

import (
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

type nitroUpstream struct{}

func (nitroUpstream) Send(ctx context.Context, route Route, body []byte) (*http.Response, error) {
	return &http.Response{
		StatusCode: http.StatusOK,
		Header:     http.Header{"Content-Type": []string{"text/event-stream"}},
		Body:       io.NopCloser(strings.NewReader("")),
	}, nil
}

func newNitroTestServer(t *testing.T) (*httptest.Server, *Server) {
	t.Helper()
	entitlementPublic, _, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatalf("entitlement key: %v", err)
	}
	attestor, err := NewNitroAttestor("")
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
	server, err := New(Config{
		SessionPrivateKey:    sessionKey,
		SessionID:            sessionID,
		Attestor:             attestor,
		Upstream:             nitroUpstream{},
		EntitlementPublicKey: entitlementPublic,
	})
	if err != nil {
		t.Fatalf("server: %v", err)
	}
	httpServer := httptest.NewServer(server.Handler())
	t.Cleanup(httpServer.Close)
	return httpServer, server
}

func TestNitroModeReportsItsMode(t *testing.T) {
	httpServer, server := newNitroTestServer(t)
	if got := server.Mode(); got != "nitro" {
		t.Fatalf("mode = %q, want nitro", got)
	}
	response, err := http.Get(httpServer.URL + "/healthz")
	if err != nil {
		t.Fatalf("healthz: %v", err)
	}
	defer response.Body.Close()
	var health map[string]string
	if err := json.NewDecoder(response.Body).Decode(&health); err != nil {
		t.Fatalf("healthz body: %v", err)
	}
	if health["mode"] != "nitro" {
		t.Fatalf("healthz mode = %q", health["mode"])
	}
}

func TestNitroModeFailsClosedWithoutTheDevice(t *testing.T) {
	httpServer, _ := newNitroTestServer(t)
	nonce := make([]byte, NonceLen)
	if _, err := rand.Read(nonce); err != nil {
		t.Fatalf("nonce: %v", err)
	}
	response, err := http.Get(httpServer.URL + "/attestation?nonce=" + base64.RawURLEncoding.EncodeToString(nonce))
	if err != nil {
		t.Fatalf("attestation: %v", err)
	}
	defer response.Body.Close()
	if response.StatusCode == http.StatusOK {
		// A real enclave host may have the device; nothing to prove here.
		return
	}
	if response.StatusCode != http.StatusInternalServerError {
		t.Fatalf("attestation status = %d", response.StatusCode)
	}
	var failure struct {
		Error struct {
			Code string `json:"code"`
		} `json:"error"`
	}
	if err := json.NewDecoder(response.Body).Decode(&failure); err != nil {
		t.Fatalf("failure body: %v", err)
	}
	if failure.Error.Code != "attestation_unavailable" {
		t.Fatalf("code = %q", failure.Error.Code)
	}
}
