package gateway

import (
	"context"
	"io"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"
)

func TestRunServesHealthAndMetrics(t *testing.T) {
	core := &coreDouble{}
	coreServer := newCoreServer(t, core)
	ready := make(chan [2]string, 1)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	done := make(chan error, 1)
	go func() {
		done <- Run(ctx, Options{
			Config:          Config{CoreURL: mustURL(t, coreServer.URL)},
			Listen:          "127.0.0.1:0",
			MetricsListen:   "127.0.0.1:0",
			ShutdownTimeout: 2 * time.Second,
			Ready: func(gatewayAddr, metricsAddr string) {
				ready <- [2]string{gatewayAddr, metricsAddr}
			},
		})
	}()
	addrs := <-ready
	response, err := http.Get("http://" + addrs[0] + "/healthz")
	if err != nil {
		t.Fatalf("healthz: %v", err)
	}
	body, _ := io.ReadAll(response.Body)
	response.Body.Close()
	if response.StatusCode != http.StatusOK || string(body) != `{"status":"ok"}` || response.Header.Get("Cache-Control") != "no-store" {
		t.Fatalf("healthz status=%d body=%q cache=%q", response.StatusCode, body, response.Header.Get("Cache-Control"))
	}
	response, err = http.Get("http://" + addrs[1] + "/metrics")
	if err != nil {
		t.Fatalf("metrics: %v", err)
	}
	response.Body.Close()
	if response.StatusCode != http.StatusOK {
		t.Fatalf("metrics status = %d", response.StatusCode)
	}
	cancel()
	select {
	case err := <-done:
		if err != nil {
			t.Fatalf("run returned %v", err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("run did not stop")
	}
}

func TestRunLetsInFlightStreamFinishOnShutdown(t *testing.T) {
	started := make(chan struct{})
	release := make(chan struct{})
	core := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/x-confide-frames")
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte("first"))
		if flusher, ok := w.(http.Flusher); ok {
			flusher.Flush()
		}
		close(started)
		<-release
		_, _ = w.Write([]byte("last"))
	}))
	defer core.Close()
	ready := make(chan [2]string, 1)
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan error, 1)
	go func() {
		done <- Run(ctx, Options{
			Config:          Config{CoreURL: mustURL(t, core.URL)},
			Listen:          "127.0.0.1:0",
			MetricsListen:   "127.0.0.1:0",
			ShutdownTimeout: 3 * time.Second,
			Ready: func(gatewayAddr, metricsAddr string) {
				ready <- [2]string{gatewayAddr, metricsAddr}
			},
		})
	}()
	addrs := <-ready
	request, _ := http.NewRequest(http.MethodPost, "http://"+addrs[0]+"/v1/chat/completions", nil)
	type result struct {
		body string
		err  error
	}
	results := make(chan result, 1)
	go func() {
		response, err := http.DefaultClient.Do(request)
		if err != nil {
			results <- result{err: err}
			return
		}
		defer response.Body.Close()
		body, err := io.ReadAll(response.Body)
		results <- result{body: string(body), err: err}
	}()
	<-started
	cancel()
	time.Sleep(50 * time.Millisecond)
	close(release)
	got := <-results
	if got.err != nil || got.body != "firstlast" {
		t.Fatalf("in-flight stream body=%q err=%v", got.body, got.err)
	}
	select {
	case err := <-done:
		if err != nil {
			t.Fatalf("run returned %v", err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("run did not stop")
	}
}

func TestRunFailsOnListenerError(t *testing.T) {
	err := Run(context.Background(), Options{
		Config:        Config{CoreURL: mustURL(t, "http://127.0.0.1:1")},
		Listen:        "127.0.0.1:0",
		MetricsListen: "127.0.0.1:-1",
	})
	if err == nil {
		t.Fatal("an invalid listen address must fail")
	}
}

func newCoreServer(t *testing.T, core *coreDouble) *httptest.Server {
	t.Helper()
	server := httptest.NewServer(core.handler())
	t.Cleanup(server.Close)
	return server
}
