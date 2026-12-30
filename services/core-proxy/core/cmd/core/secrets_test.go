//go:build !nitro

package main

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func writeSecretFile(t *testing.T, content string) string {
	t.Helper()
	path := filepath.Join(t.TempDir(), "secret")
	if err := os.WriteFile(path, []byte(content), 0o600); err != nil {
		t.Fatalf("write secret file: %v", err)
	}
	return path
}

func TestDecodeKeyEnvFromEnvOnly(t *testing.T) {
	t.Setenv("COTTAGE_ENTITLEMENT_PUBLIC_KEY", testKey(1))
	t.Setenv("COTTAGE_ENTITLEMENT_PUBLIC_KEY_FILE", "")
	key, err := decodeKeyEnv("COTTAGE_ENTITLEMENT_PUBLIC_KEY", 32)
	if err != nil {
		t.Fatalf("decodeKeyEnv: %v", err)
	}
	if key[0] != 1 {
		t.Fatalf("key[0] = %d, want 1", key[0])
	}
}

func TestDecodeKeyEnvFromFileOnly(t *testing.T) {
	path := writeSecretFile(t, testKey(2)+"\n")
	t.Setenv("COTTAGE_ENTITLEMENT_PUBLIC_KEY", "")
	t.Setenv("COTTAGE_ENTITLEMENT_PUBLIC_KEY_FILE", path)
	key, err := decodeKeyEnv("COTTAGE_ENTITLEMENT_PUBLIC_KEY", 32)
	if err != nil {
		t.Fatalf("decodeKeyEnv: %v", err)
	}
	if key[0] != 2 {
		t.Fatalf("key[0] = %d, want 2", key[0])
	}
}

func TestDecodeKeyEnvRejectsBothEnvAndFile(t *testing.T) {
	path := writeSecretFile(t, testKey(2)+"\n")
	t.Setenv("COTTAGE_ENTITLEMENT_PUBLIC_KEY", testKey(1))
	t.Setenv("COTTAGE_ENTITLEMENT_PUBLIC_KEY_FILE", path)
	_, err := decodeKeyEnv("COTTAGE_ENTITLEMENT_PUBLIC_KEY", 32)
	if err == nil || !strings.Contains(err.Error(), "both set") {
		t.Fatalf("err = %v, want both set error", err)
	}
}

func TestDecodeKeyEnvRejectsMissingFile(t *testing.T) {
	t.Setenv("COTTAGE_ENTITLEMENT_PUBLIC_KEY", "")
	t.Setenv("COTTAGE_ENTITLEMENT_PUBLIC_KEY_FILE", filepath.Join(t.TempDir(), "missing"))
	_, err := decodeKeyEnv("COTTAGE_ENTITLEMENT_PUBLIC_KEY", 32)
	if err == nil || !strings.Contains(err.Error(), "could not be read") {
		t.Fatalf("err = %v, want read error", err)
	}
}

func TestDecodeKeyEnvRejectsEmptyFile(t *testing.T) {
	path := writeSecretFile(t, "\n\n")
	t.Setenv("COTTAGE_ENTITLEMENT_PUBLIC_KEY", "")
	t.Setenv("COTTAGE_ENTITLEMENT_PUBLIC_KEY_FILE", path)
	_, err := decodeKeyEnv("COTTAGE_ENTITLEMENT_PUBLIC_KEY", 32)
	if err == nil || !strings.Contains(err.Error(), "is empty") {
		t.Fatalf("err = %v, want empty file error", err)
	}
}

func TestDecodeKeyEnvRejectsMalformedKeyFile(t *testing.T) {
	path := writeSecretFile(t, "not a key\n")
	t.Setenv("COTTAGE_ENTITLEMENT_PUBLIC_KEY", "")
	t.Setenv("COTTAGE_ENTITLEMENT_PUBLIC_KEY_FILE", path)
	if _, err := decodeKeyEnv("COTTAGE_ENTITLEMENT_PUBLIC_KEY", 32); err == nil {
		t.Fatal("malformed key file must fail")
	}
}

func TestDecodeKeyEnvRequiresSecretWhenNeitherSet(t *testing.T) {
	t.Setenv("COTTAGE_ENTITLEMENT_PUBLIC_KEY", "")
	t.Setenv("COTTAGE_ENTITLEMENT_PUBLIC_KEY_FILE", "")
	_, err := decodeKeyEnv("COTTAGE_ENTITLEMENT_PUBLIC_KEY", 32)
	if err == nil || err.Error() != "COTTAGE_ENTITLEMENT_PUBLIC_KEY is required" {
		t.Fatalf("err = %v, want required error", err)
	}
}
