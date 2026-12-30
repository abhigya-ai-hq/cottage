//go:build off

package main

import (
	"testing"

	"cottage.ai/core-proxy/core"
)

func TestOffBootWeb(t *testing.T) {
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
	t.Setenv("COTTAGE_KAGI_BASE_URL", "http://127.0.0.1:9999/api/v1")
	web, err = bootWeb()
	if err != nil || web == nil {
		t.Fatalf("loopback override: web=%v err=%v", web, err)
	}
	t.Setenv("COTTAGE_KAGI_BASE_URL", "http://example.com/api/v1")
	if _, err := bootWeb(); err == nil {
		t.Fatal("non-loopback http override must fail")
	}
	if got := kagiBaseURL(); got != "http://example.com/api/v1" {
		t.Fatalf("kagiBaseURL = %q", got)
	}
	if core.DefaultKagiBaseURL != "https://kagi.com/api/v1" {
		t.Fatalf("default base = %q", core.DefaultKagiBaseURL)
	}
}
