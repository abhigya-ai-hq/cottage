//go:build !nitro

package main

import (
	"bytes"
	"io"
	"log/slog"
	"net/http"
	"os"
	"path/filepath"
	"syscall"
	"testing"
	"time"
)

func TestRunServesReleaseBundleFromRuntimeFile(t *testing.T) {
	t.Setenv("COTTAGE_ENTITLEMENT_PUBLIC_KEY", testKey(1))
	t.Setenv("COTTAGE_DEV_ROOT_PRIVATE_KEY", testKey(2))
	t.Setenv("COTTAGE_OFF_PRIVATE_KEY", testKey(3))
	t.Setenv("COTTAGE_UPSTREAM_URL", "http://127.0.0.1:1/v1/chat/completions")
	t.Setenv("COTTAGE_LISTEN", "127.0.0.1:0")
	t.Setenv("COTTAGE_METRICS_LISTEN", "127.0.0.1:0")
	path := filepath.Join(t.TempDir(), "bundle.json")
	payload := []byte(`{"signed":true,"sequence":1}`)
	if err := os.WriteFile(path, payload, 0o600); err != nil {
		t.Fatalf("write bundle: %v", err)
	}
	t.Setenv("COTTAGE_RELEASE_BUNDLE_PATH", path)

	logs := &lockedBuffer{}
	logger := slog.New(slog.NewJSONHandler(logs, nil))
	done := make(chan error, 1)
	go func() {
		done <- run(logger)
	}()

	var publicAddr string
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		publicAddr = eventListen(logs.String(), "core_started")
		if publicAddr != "" {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	if publicAddr == "" {
		t.Fatalf("server did not start: %s", logs.String())
	}

	response, err := http.Get("http://" + publicAddr + "/release/v1/bundle")
	if err != nil {
		t.Fatalf("bundle get: %v", err)
	}
	body, _ := io.ReadAll(response.Body)
	response.Body.Close()
	if response.StatusCode != http.StatusOK {
		t.Fatalf("bundle status = %d, body = %s", response.StatusCode, body)
	}
	if !bytes.Equal(body, payload) {
		t.Fatalf("bundle body = %q, want %q", body, payload)
	}
	if got := response.Header.Get("Cache-Control"); got != "no-store" {
		t.Fatalf("Cache-Control = %q, want no-store", got)
	}

	request, err := http.NewRequest(http.MethodHead, "http://"+publicAddr+"/release/v1/bundle", nil)
	if err != nil {
		t.Fatalf("new head request: %v", err)
	}
	response, err = http.DefaultClient.Do(request)
	if err != nil {
		t.Fatalf("bundle head: %v", err)
	}
	body, _ = io.ReadAll(response.Body)
	response.Body.Close()
	if response.StatusCode != http.StatusOK {
		t.Fatalf("bundle HEAD status = %d", response.StatusCode)
	}
	if len(body) != 0 {
		t.Fatalf("bundle HEAD body = %q, want empty", body)
	}

	if err := syscall.Kill(os.Getpid(), syscall.SIGINT); err != nil {
		t.Fatalf("signal: %v", err)
	}
	select {
	case err := <-done:
		if err != nil {
			t.Fatalf("run returned %v", err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("run did not shut down after SIGINT")
	}
}
