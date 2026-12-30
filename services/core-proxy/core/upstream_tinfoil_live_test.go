//go:build nitro

package core

import (
	"context"
	"encoding/json"
	"io"
	"os"
	"strings"
	"testing"
	"time"
)

// TestTinfoilLiveUpstream is the opt-in live check. It verifies a real Tinfoil
// router and sends one minimal chat request. It prints only status, route,
// model, and timing; it never prints the API key, request body, or response
// body. Offline runs skip it.
func TestTinfoilLiveUpstream(t *testing.T) {
	if os.Getenv("TINFOIL_LIVE_TEST") != "1" {
		t.Skip("live Tinfoil check skipped: set TINFOIL_LIVE_TEST=1 and TINFOIL_API_KEY to run")
	}
	apiKey := os.Getenv("TINFOIL_API_KEY")
	if apiKey == "" {
		t.Skip("live Tinfoil check skipped: TINFOIL_API_KEY is not set")
	}
	model := strings.TrimSpace(os.Getenv("TINFOIL_LIVE_MODEL"))
	if model == "" {
		model = "gpt-oss-120b"
	}
	body, err := json.Marshal(map[string]any{
		"model":      model,
		"messages":   []map[string]string{{"role": "user", "content": "Reply with ok."}},
		"max_tokens": 8,
		"stream":     false,
	})
	if err != nil {
		t.Fatalf("live check body encoding failed: %v", err)
	}
	upstream, err := NewTinfoilUpstream(apiKey)
	if err != nil {
		t.Fatalf("live Tinfoil setup failed: %v", err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 90*time.Second)
	defer cancel()
	started := time.Now()
	response, err := upstream.Send(ctx, RouteChat, body)
	elapsed := time.Since(started)
	if err != nil {
		t.Fatalf("live Tinfoil send failed after %d ms: %v", elapsed.Milliseconds(), err)
	}
	defer response.Body.Close()
	_, _ = io.Copy(io.Discard, io.LimitReader(response.Body, 1<<20))
	t.Logf("live tinfoil check: status=%d route=%s model=%s duration_ms=%d", response.StatusCode, RouteChat, model, elapsed.Milliseconds())
	if response.StatusCode < 200 || response.StatusCode >= 300 {
		t.Fatalf("live Tinfoil returned status %d", response.StatusCode)
	}
}
