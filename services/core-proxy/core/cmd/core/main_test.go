//go:build !nitro

package main

import (
	"bytes"
	"encoding/base64"
	"io"
	"log/slog"
	"net"
	"net/http"
	"os"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"
)

type lockedBuffer struct {
	mu  sync.Mutex
	buf bytes.Buffer
}

func (b *lockedBuffer) Write(data []byte) (int, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.Write(data)
}

func (b *lockedBuffer) String() string {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.String()
}

func testKey(seed byte) string {
	return base64.RawURLEncoding.EncodeToString(bytes.Repeat([]byte{seed}, 32))
}

func eventListen(logs, event string) string {
	for _, line := range strings.Split(logs, "\n") {
		if !strings.Contains(line, `"msg":"`+event+`"`) {
			continue
		}
		const prefix = `"listen":"`
		start := strings.Index(line, prefix)
		if start < 0 {
			continue
		}
		rest := line[start+len(prefix):]
		end := strings.IndexByte(rest, '"')
		if end >= 0 {
			return rest[:end]
		}
	}
	return ""
}

func TestRunServesMetricsSeparatelyAndShutsDown(t *testing.T) {
	t.Setenv("COTTAGE_ENTITLEMENT_PUBLIC_KEY", testKey(1))
	t.Setenv("COTTAGE_DEV_ROOT_PRIVATE_KEY", testKey(2))
	t.Setenv("COTTAGE_OFF_PRIVATE_KEY", testKey(3))
	t.Setenv("COTTAGE_UPSTREAM_URL", "http://127.0.0.1:1/v1/chat/completions")
	t.Setenv("COTTAGE_LISTEN", "127.0.0.1:0")
	t.Setenv("COTTAGE_METRICS_LISTEN", "127.0.0.1:0")

	logs := &lockedBuffer{}
	logger := slog.New(slog.NewJSONHandler(logs, nil))
	done := make(chan error, 1)
	go func() {
		done <- run(logger)
	}()

	var publicAddr, metricsAddr string
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		text := logs.String()
		publicAddr = eventListen(text, "core_started")
		metricsAddr = eventListen(text, "metrics_started")
		if publicAddr != "" && metricsAddr != "" {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	if publicAddr == "" || metricsAddr == "" {
		t.Fatalf("servers did not start: %s", logs.String())
	}
	if publicAddr == metricsAddr {
		t.Fatal("metrics listener reused the public address")
	}

	client := &http.Client{Timeout: 2 * time.Second}
	response, err := client.Get("http://" + metricsAddr + "/metrics")
	if err != nil {
		t.Fatalf("metrics get: %v", err)
	}
	body, _ := io.ReadAll(response.Body)
	response.Body.Close()
	if response.StatusCode != http.StatusOK {
		t.Fatalf("metrics status = %d", response.StatusCode)
	}
	if !strings.Contains(string(body), "cottage_core_requests_in_flight") {
		t.Fatal("metrics response is missing core metrics")
	}

	response, err = client.Get("http://" + publicAddr + "/metrics")
	if err != nil {
		t.Fatalf("public metrics get: %v", err)
	}
	response.Body.Close()
	if response.StatusCode != http.StatusNotFound {
		t.Fatalf("public /metrics status = %d, want 404", response.StatusCode)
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
	for _, addr := range []string{publicAddr, metricsAddr} {
		conn, err := net.DialTimeout("tcp", addr, 200*time.Millisecond)
		if err == nil {
			conn.Close()
			t.Fatalf("listener %s still accepting after shutdown", addr)
		}
	}
}
