//go:build !nitro && !off

package main

import (
	"bytes"
	"encoding/base64"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestDevSessionKeyFromFile(t *testing.T) {
	keyBytes := bytes.Repeat([]byte{4}, 32)
	path := filepath.Join(t.TempDir(), "session")
	if err := os.WriteFile(path, []byte(base64.RawURLEncoding.EncodeToString(keyBytes)+"\r\n"), 0o600); err != nil {
		t.Fatalf("write session file: %v", err)
	}
	t.Setenv("COTTAGE_SESSION_PRIVATE_KEY", "")
	t.Setenv("COTTAGE_SESSION_PRIVATE_KEY_FILE", path)
	key, err := bootSessionKey()
	if err != nil {
		t.Fatalf("bootSessionKey: %v", err)
	}
	if !bytes.Equal(key, keyBytes) {
		t.Fatal("session key does not match file contents")
	}
}

func TestDevSessionKeyRejectsBothSources(t *testing.T) {
	path := filepath.Join(t.TempDir(), "session")
	if err := os.WriteFile(path, []byte(testKey(4)), 0o600); err != nil {
		t.Fatalf("write session file: %v", err)
	}
	t.Setenv("COTTAGE_SESSION_PRIVATE_KEY", testKey(4))
	t.Setenv("COTTAGE_SESSION_PRIVATE_KEY_FILE", path)
	if _, err := bootSessionKey(); err == nil || !strings.Contains(err.Error(), "both set") {
		t.Fatalf("err = %v, want both set error", err)
	}
}

func TestDevAttestorRootFromFile(t *testing.T) {
	path := filepath.Join(t.TempDir(), "root")
	if err := os.WriteFile(path, []byte(testKey(2)+"\n"), 0o600); err != nil {
		t.Fatalf("write root file: %v", err)
	}
	t.Setenv("COTTAGE_DEV_ROOT_PRIVATE_KEY", "")
	t.Setenv("COTTAGE_DEV_ROOT_PRIVATE_KEY_FILE", path)
	attestor, err := bootAttestor()
	if err != nil {
		t.Fatalf("bootAttestor: %v", err)
	}
	if attestor.Mode() != "dev" {
		t.Fatalf("mode = %q, want dev", attestor.Mode())
	}
}

func TestDevAttestorRejectsBothSources(t *testing.T) {
	path := filepath.Join(t.TempDir(), "root")
	if err := os.WriteFile(path, []byte(testKey(2)), 0o600); err != nil {
		t.Fatalf("write root file: %v", err)
	}
	t.Setenv("COTTAGE_DEV_ROOT_PRIVATE_KEY", testKey(2))
	t.Setenv("COTTAGE_DEV_ROOT_PRIVATE_KEY_FILE", path)
	if _, err := bootAttestor(); err == nil || !strings.Contains(err.Error(), "both set") {
		t.Fatalf("err = %v, want both set error", err)
	}
}

func TestDevAttestorRejectsMalformedFile(t *testing.T) {
	path := filepath.Join(t.TempDir(), "root")
	if err := os.WriteFile(path, []byte("not a key\n"), 0o600); err != nil {
		t.Fatalf("write root file: %v", err)
	}
	t.Setenv("COTTAGE_DEV_ROOT_PRIVATE_KEY", "")
	t.Setenv("COTTAGE_DEV_ROOT_PRIVATE_KEY_FILE", path)
	if _, err := bootAttestor(); err == nil {
		t.Fatal("malformed root file must fail")
	}
}

func TestDevAttestorMissingRootError(t *testing.T) {
	t.Setenv("COTTAGE_DEV_ROOT_PRIVATE_KEY", "")
	t.Setenv("COTTAGE_DEV_ROOT_PRIVATE_KEY_FILE", "")
	_, err := bootAttestor()
	if err == nil || err.Error() != "COTTAGE_DEV_ROOT_PRIVATE_KEY is required in dev mode" {
		t.Fatalf("err = %v, want dev required error", err)
	}
}

func TestDevUpstreamAcceptsKeyFileAndEmptyEnv(t *testing.T) {
	t.Setenv("TINFOIL_API_KEY", "")
	t.Setenv("TINFOIL_API_KEY_FILE", "")
	if _, err := bootUpstream(); err != nil {
		t.Fatalf("bootUpstream without key: %v", err)
	}
	path := filepath.Join(t.TempDir(), "api-key")
	if err := os.WriteFile(path, []byte("test-key\n"), 0o600); err != nil {
		t.Fatalf("write api key file: %v", err)
	}
	t.Setenv("TINFOIL_API_KEY_FILE", path)
	if _, err := bootUpstream(); err != nil {
		t.Fatalf("bootUpstream with key file: %v", err)
	}
}

func TestDevUpstreamRejectsBothKeySources(t *testing.T) {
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

func TestDevBootWeb(t *testing.T) {
	t.Setenv("KAGI_API_KEY", "")
	t.Setenv("KAGI_API_KEY_FILE", "")
	t.Setenv("COTTAGE_KAGI_BASE_URL", "")
	web, err := bootWeb()
	if err != nil || web != nil {
		t.Fatalf("missing key: web=%v err=%v", web, err)
	}
	t.Setenv("KAGI_API_KEY", "test-kagi-key")
	web, err = bootWeb()
	if err != nil || web == nil {
		t.Fatalf("key set: web=%v err=%v", web, err)
	}
	if got := kagiBaseURL(); got != "https://kagi.com/api/v1" {
		t.Fatalf("default base = %q", got)
	}
	t.Setenv("COTTAGE_KAGI_BASE_URL", "http://127.0.0.1:9999/api/v1")
	web, err = bootWeb()
	if err != nil || web == nil {
		t.Fatalf("loopback override: web=%v err=%v", web, err)
	}
	for _, bad := range []string{
		"http://example.com/api/v1",
		"https://user:pass@kagi.com/api/v1",
		"https://kagi.com/api/v1?x=1",
		"https://kagi.com/api/v1#frag",
	} {
		t.Setenv("COTTAGE_KAGI_BASE_URL", bad)
		if _, err := bootWeb(); err == nil {
			t.Fatalf("base %q must fail", bad)
		}
	}

	path := filepath.Join(t.TempDir(), "kagi-key")
	if err := os.WriteFile(path, []byte("file-kagi-key\n"), 0o600); err != nil {
		t.Fatalf("write key file: %v", err)
	}
	t.Setenv("KAGI_API_KEY", "")
	t.Setenv("KAGI_API_KEY_FILE", path)
	t.Setenv("COTTAGE_KAGI_BASE_URL", "")
	if web, err := bootWeb(); err != nil || web == nil {
		t.Fatalf("key file: web=%v err=%v", web, err)
	}
	t.Setenv("KAGI_API_KEY", "env-key")
	t.Setenv("KAGI_API_KEY_FILE", path)
	if _, err := bootWeb(); err == nil || !strings.Contains(err.Error(), "both set") {
		t.Fatalf("both sources err = %v", err)
	}
}
