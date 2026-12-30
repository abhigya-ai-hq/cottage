//go:build nitro

package main

// Tests for the release mode's key handling. The build tag keeps them out of
// the dev harness, and `go test -tags nitro ./...` runs them.

import (
	"bytes"
	"encoding/base64"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"cottage.ai/core-proxy/core"
)

// TestNitroSessionKeyIsNeverTakenFromTheEnvironment proves that the release
// build cannot be handed a session key by the process environment: the host
// operator sets that environment, so an override would leak the plaintext.
func TestNitroSessionKeyIsNeverTakenFromTheEnvironment(t *testing.T) {
	hostKey := bytes.Repeat([]byte{0x7f}, core.KeyLen)
	t.Setenv("COTTAGE_SESSION_PRIVATE_KEY", base64.RawURLEncoding.EncodeToString(hostKey))

	key, err := bootSessionKey()
	if err != nil {
		t.Fatalf("bootSessionKey: %v", err)
	}
	if len(key) != core.KeyLen {
		t.Fatalf("session key length = %d, want %d", len(key), core.KeyLen)
	}
	if bytes.Equal(key, hostKey) {
		t.Fatal("the nitro build took the session key from COTTAGE_SESSION_PRIVATE_KEY")
	}

	second, err := bootSessionKey()
	if err != nil {
		t.Fatalf("second bootSessionKey: %v", err)
	}
	if bytes.Equal(key, second) {
		t.Fatal("the session key must be fresh per boot")
	}
}

// TestNitroAttestorMode keeps the mode string pinned to the release verifier.
func TestNitroAttestorMode(t *testing.T) {
	attestor, err := bootAttestor()
	if err != nil {
		t.Fatalf("bootAttestor: %v", err)
	}
	if got := attestor.Mode(); got != "nitro" {
		t.Fatalf("mode = %q, want nitro", got)
	}
}

// TestNitroUpstreamRequiresAKey keeps the release upstream fail-closed.
func TestNitroUpstreamRequiresAKey(t *testing.T) {
	t.Setenv("TINFOIL_API_KEY", "")
	t.Setenv("TINFOIL_API_KEY_FILE", "")
	_, err := bootUpstream()
	if err == nil || err.Error() != "TINFOIL_API_KEY is required in nitro mode" {
		t.Fatalf("err = %v, want nitro required error", err)
	}
}

func TestNitroUpstreamAcceptsKeyFile(t *testing.T) {
	path := filepath.Join(t.TempDir(), "api-key")
	if err := os.WriteFile(path, []byte("test-key\n"), 0o600); err != nil {
		t.Fatalf("write api key file: %v", err)
	}
	t.Setenv("TINFOIL_API_KEY", "")
	t.Setenv("TINFOIL_API_KEY_FILE", path)
	if _, err := bootUpstream(); err != nil {
		t.Fatalf("bootUpstream with key file: %v", err)
	}
}

func TestNitroUpstreamRejectsBothKeySources(t *testing.T) {
	path := filepath.Join(t.TempDir(), "api-key")
	if err := os.WriteFile(path, []byte("file-key\n"), 0o600); err != nil {
		t.Fatalf("write api key file: %v", err)
	}
	t.Setenv("TINFOIL_API_KEY", "env-key")
	t.Setenv("TINFOIL_API_KEY_FILE", path)
	if _, err := bootUpstream(); err == nil || !strings.Contains(err.Error(), "both set") {
		t.Fatalf("err = %v, want both set error", err)
	}
}

func TestNitroUpstreamRejectsEmptyKeyFile(t *testing.T) {
	path := filepath.Join(t.TempDir(), "api-key")
	if err := os.WriteFile(path, []byte("\n"), 0o600); err != nil {
		t.Fatalf("write api key file: %v", err)
	}
	t.Setenv("TINFOIL_API_KEY", "")
	t.Setenv("TINFOIL_API_KEY_FILE", path)
	if _, err := bootUpstream(); err == nil || !strings.Contains(err.Error(), "is empty") {
		t.Fatalf("err = %v, want empty file error", err)
	}
}

func TestNitroUpstreamRejectsMissingKeyFile(t *testing.T) {
	t.Setenv("TINFOIL_API_KEY", "")
	t.Setenv("TINFOIL_API_KEY_FILE", filepath.Join(t.TempDir(), "missing"))
	if _, err := bootUpstream(); err == nil || !strings.Contains(err.Error(), "could not be read") {
		t.Fatalf("err = %v, want read error", err)
	}
}

func TestNitroUpstreamAcceptsEnvKey(t *testing.T) {
	t.Setenv("TINFOIL_API_KEY", "env-key")
	t.Setenv("TINFOIL_API_KEY_FILE", "")
	if _, err := bootUpstream(); err != nil {
		t.Fatalf("bootUpstream with env key: %v", err)
	}
}

// TestNitroKagiBaseURLIgnoresOverride keeps the release provider pinned to the
// real Kagi endpoint: the dev mock override is compiled out.
func TestNitroKagiBaseURLIgnoresOverride(t *testing.T) {
	t.Setenv("COTTAGE_KAGI_BASE_URL", "http://127.0.0.1:9999/api/v1")
	if got := kagiBaseURL(); got != "https://kagi.com/api/v1" {
		t.Fatalf("nitro kagiBaseURL = %q, want hardcoded kagi.com", got)
	}
	if got := kagiBaseURL(); got != core.DefaultKagiBaseURL {
		t.Fatalf("nitro kagiBaseURL = %q, want default", got)
	}
}

func TestNitroBootWebOptionalKey(t *testing.T) {
	t.Setenv("KAGI_API_KEY", "")
	t.Setenv("KAGI_API_KEY_FILE", "")
	web, err := bootWeb()
	if err != nil || web != nil {
		t.Fatalf("missing key: web=%v err=%v", web, err)
	}
	t.Setenv("KAGI_API_KEY", "test-kagi-key")
	web, err = bootWeb()
	if err != nil || web == nil {
		t.Fatalf("key set: web=%v err=%v", web, err)
	}
}
