package core

import (
	"os"
	"strings"
	"testing"
)

// TestComposeKagiBaseURLPassesCoreValidator keeps the dev compose topology
// valid under the loopback-only HTTP policy: the mock Kagi service shares the
// core's network namespace and the configured base URL must pass validation.
func TestComposeKagiBaseURLPassesCoreValidator(t *testing.T) {
	raw, err := os.ReadFile("../build/compose.yaml")
	if err != nil {
		t.Fatalf("read compose: %v", err)
	}
	var configured string
	for _, line := range strings.Split(string(raw), "\n") {
		trimmed := strings.TrimSpace(line)
		if strings.HasPrefix(trimmed, "COTTAGE_KAGI_BASE_URL:") {
			configured = strings.TrimSpace(strings.TrimPrefix(trimmed, "COTTAGE_KAGI_BASE_URL:"))
			configured = strings.Trim(configured, `"'`)
		}
	}
	if configured == "" {
		t.Fatal("build/compose.yaml must configure COTTAGE_KAGI_BASE_URL for the core")
	}
	if _, err := NewKagiClient("test-kagi-key", configured, nil); err != nil {
		t.Fatalf("compose COTTAGE_KAGI_BASE_URL %q fails core validation: %v", configured, err)
	}
	if !strings.Contains(string(raw), `network_mode: "service:core"`) {
		t.Fatal("mock-kagi must share the core network namespace for loopback HTTP")
	}
	if strings.Contains(string(raw), "http://mock-kagi:") {
		t.Fatal("compose must not use a non-loopback mock-kagi hostname")
	}
}
