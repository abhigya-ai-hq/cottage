//go:build !nitro

package main

import (
	"strings"
	"testing"
)

func clearUsageSinkEnv(t *testing.T) {
	t.Helper()
	t.Setenv("CORE_PROXY_USAGE_SINK_URL", "")
	t.Setenv("CORE_PROXY_USAGE_SINK_TOKEN", "")
	t.Setenv("CORE_PROXY_USAGE_SINK_TOKEN_FILE", "")
}

func TestBootUsageSinkDisabledWhenUnset(t *testing.T) {
	clearUsageSinkEnv(t)
	sink, err := bootUsageSink()
	if err != nil {
		t.Fatalf("bootUsageSink: %v", err)
	}
	if sink != nil {
		t.Fatal("sink must be nil when URL and token are unset")
	}
}

func TestBootUsageSinkRequiresURLWhenTokenSet(t *testing.T) {
	clearUsageSinkEnv(t)
	t.Setenv("CORE_PROXY_USAGE_SINK_TOKEN", "token-without-url")
	if _, err := bootUsageSink(); err == nil || !strings.Contains(err.Error(), "CORE_PROXY_USAGE_SINK_URL") {
		t.Fatalf("err = %v, want required URL error", err)
	}

	path := writeSecretFile(t, "token-from-file\n")
	t.Setenv("CORE_PROXY_USAGE_SINK_TOKEN", "")
	t.Setenv("CORE_PROXY_USAGE_SINK_TOKEN_FILE", path)
	if _, err := bootUsageSink(); err == nil || !strings.Contains(err.Error(), "CORE_PROXY_USAGE_SINK_URL") {
		t.Fatalf("file err = %v, want required URL error", err)
	}
}

func TestBootUsageSinkRequiresTokenWhenURLSet(t *testing.T) {
	clearUsageSinkEnv(t)
	t.Setenv("CORE_PROXY_USAGE_SINK_URL", "https://sink.example")
	if _, err := bootUsageSink(); err == nil || !strings.Contains(err.Error(), "CORE_PROXY_USAGE_SINK_TOKEN") {
		t.Fatalf("err = %v, want required token error", err)
	}
}

func TestBootUsageSinkFromTokenEnvAndFile(t *testing.T) {
	clearUsageSinkEnv(t)
	t.Setenv("CORE_PROXY_USAGE_SINK_URL", "https://sink.example")
	t.Setenv("CORE_PROXY_USAGE_SINK_TOKEN", "sink-token")
	sink, err := bootUsageSink()
	if err != nil || sink == nil {
		t.Fatalf("sink = %v, err = %v", sink, err)
	}

	path := writeSecretFile(t, "sink-token-from-file\n")
	t.Setenv("CORE_PROXY_USAGE_SINK_TOKEN", "")
	t.Setenv("CORE_PROXY_USAGE_SINK_TOKEN_FILE", path)
	sink, err = bootUsageSink()
	if err != nil || sink == nil {
		t.Fatalf("file sink = %v, err = %v", sink, err)
	}

	t.Setenv("CORE_PROXY_USAGE_SINK_TOKEN", "sink-token")
	if _, err := bootUsageSink(); err == nil || !strings.Contains(err.Error(), "both set") {
		t.Fatalf("both set err = %v", err)
	}
}

func TestBootUsageSinkRejectsInvalidURL(t *testing.T) {
	for _, raw := range []string{
		"ftp://sink.example",
		"http://sink.example",
		"https://sink.example?token=1",
	} {
		clearUsageSinkEnv(t)
		t.Setenv("CORE_PROXY_USAGE_SINK_URL", raw)
		t.Setenv("CORE_PROXY_USAGE_SINK_TOKEN", "sink-token")
		if _, err := bootUsageSink(); err == nil {
			t.Fatalf("invalid usage sink URL %q must fail startup", raw)
		}
	}
}

func TestBootUsageSinkAllowsLoopbackHTTPForDevelopment(t *testing.T) {
	clearUsageSinkEnv(t)
	t.Setenv("CORE_PROXY_USAGE_SINK_URL", "http://127.0.0.1:4406")
	t.Setenv("CORE_PROXY_USAGE_SINK_TOKEN", "sink-token")
	if sink, err := bootUsageSink(); err != nil || sink == nil {
		t.Fatalf("sink = %v, err = %v", sink, err)
	}
}
