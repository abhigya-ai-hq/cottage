package gateway

import (
	"context"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

const testModeHeader = "X-Test-Mode"

func newGatewayWithHandler(t *testing.T, config Config, handler http.Handler) *httptest.Server {
	t.Helper()
	upstream := httptest.NewServer(handler)
	t.Cleanup(upstream.Close)
	config.CoreURL = mustURL(t, upstream.URL)
	gateway, err := New(config)
	if err != nil {
		t.Fatalf("gateway: %v", err)
	}
	proxy := httptest.NewServer(gateway.Handler())
	t.Cleanup(proxy.Close)
	return proxy
}

func waitSignal(t *testing.T, signal <-chan struct{}, message string) {
	t.Helper()
	select {
	case <-signal:
	case <-time.After(2 * time.Second):
		t.Fatal(message)
	}
}

func postWithMode(client *http.Client, url, mode string, body string) (*http.Response, string, error) {
	request, err := http.NewRequest(http.MethodPost, url+"/v1/chat/completions", strings.NewReader(body))
	if err != nil {
		return nil, "", err
	}
	if mode != "" {
		request.Header.Set(testModeHeader, mode)
	}
	response, err := client.Do(request)
	if err != nil {
		return nil, "", err
	}
	defer response.Body.Close()
	contents, readErr := io.ReadAll(response.Body)
	if readErr != nil {
		return response, "", readErr
	}
	return response, string(contents), nil
}

func TestConcurrencyCapRejectsExcessAndReleases(t *testing.T) {
	started := make(chan struct{}, 8)
	release := make(chan struct{})
	var upstreamCalls atomic.Int32
	handler := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = io.Copy(io.Discard, r.Body)
		upstreamCalls.Add(1)
		if r.Header.Get(testModeHeader) != "quick" {
			started <- struct{}{}
			select {
			case <-release:
			case <-r.Context().Done():
				return
			}
		}
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(`{"ok":true}`))
	})
	metrics := NewMetrics()
	proxy := newGatewayWithHandler(t, Config{
		MaxConcurrentRequests: 2,
		RatePerSecond:         100000,
		RateBurst:             100000,
		Metrics:               metrics,
	}, handler)

	type result struct {
		status int
		body   string
		err    error
	}
	results := make(chan result, 2)
	for index := 0; index < 2; index++ {
		go func() {
			client := &http.Client{Timeout: 5 * time.Second}
			response, body, err := postWithMode(client, proxy.URL, "", "{}")
			if err != nil {
				results <- result{err: err}
				return
			}
			results <- result{status: response.StatusCode, body: body}
		}()
	}
	waitSignal(t, started, "first request did not reach upstream")
	waitSignal(t, started, "second request did not reach upstream")

	client := &http.Client{Timeout: 2 * time.Second}
	response, body, err := postWithMode(client, proxy.URL, "quick", "{}")
	if err != nil {
		t.Fatalf("rejected request: %v", err)
	}
	if response.StatusCode != http.StatusServiceUnavailable {
		t.Fatalf("excess request status = %d, want 503", response.StatusCode)
	}
	if got := response.Header.Get("Retry-After"); got != "1" {
		t.Fatalf("Retry-After = %q, want 1", got)
	}
	if response.Header.Get("Content-Type") != "application/json" {
		t.Fatalf("content type = %q", response.Header.Get("Content-Type"))
	}
	if !strings.Contains(body, `"code":"concurrency_limited"`) {
		t.Fatalf("body = %q", body)
	}
	if got := upstreamCalls.Load(); got != 2 {
		t.Fatalf("rejected request reached upstream: calls = %d", got)
	}

	close(release)
	for index := 0; index < 2; index++ {
		select {
		case got := <-results:
			if got.err != nil || got.status != http.StatusOK {
				t.Fatalf("in-flight request status=%d err=%v", got.status, got.err)
			}
		case <-time.After(2 * time.Second):
			t.Fatal("in-flight requests did not finish")
		}
	}

	response, body, err = postWithMode(client, proxy.URL, "quick", "{}")
	if err != nil {
		t.Fatalf("request after release: %v", err)
	}
	if response.StatusCode != http.StatusOK || body != `{"ok":true}` {
		t.Fatalf("request after release status=%d body=%q", response.StatusCode, body)
	}
	if got := upstreamCalls.Load(); got != 3 {
		t.Fatalf("upstream calls = %d, want 3", got)
	}
	eventually(t, func() bool {
		return strings.Contains(scrape(t, metrics), "confide_gateway_concurrency_limited_total 1")
	}, "concurrency limit metric not incremented")
}

func TestConcurrencyCapReleasesOnClientCancel(t *testing.T) {
	started := make(chan struct{}, 1)
	handler := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = io.Copy(io.Discard, r.Body)
		if r.Header.Get(testModeHeader) == "hold" {
			started <- struct{}{}
			<-r.Context().Done()
			return
		}
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(`{"ok":true}`))
	})
	proxy := newGatewayWithHandler(t, Config{
		MaxConcurrentRequests: 1,
		RatePerSecond:         100000,
		RateBurst:             100000,
	}, handler)

	ctx, cancel := context.WithCancel(context.Background())
	request, err := http.NewRequestWithContext(ctx, http.MethodPost, proxy.URL+"/v1/chat/completions", strings.NewReader("{}"))
	if err != nil {
		t.Fatalf("request: %v", err)
	}
	request.Header.Set(testModeHeader, "hold")
	done := make(chan error, 1)
	go func() {
		response, err := http.DefaultClient.Do(request)
		if err != nil {
			done <- err
			return
		}
		response.Body.Close()
		done <- nil
	}()
	waitSignal(t, started, "held request did not reach upstream")
	cancel()
	select {
	case <-done:
	case <-time.After(2 * time.Second):
		t.Fatal("canceled request did not return")
	}

	client := &http.Client{Timeout: time.Second}
	eventually(t, func() bool {
		response, _, err := postWithMode(client, proxy.URL, "quick", "{}")
		return err == nil && response.StatusCode == http.StatusOK
	}, "concurrency slot was not released after client cancel")
}

func TestActiveStreamCapRejectsOverflowAndAllowsNonStreaming(t *testing.T) {
	started := make(chan struct{}, 8)
	release := make(chan struct{})
	handler := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = io.Copy(io.Discard, r.Body)
		if r.Header.Get(testModeHeader) == "stream" {
			w.Header().Set("Content-Type", "application/x-confide-frames")
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte("frame"))
			if flusher, ok := w.(http.Flusher); ok {
				flusher.Flush()
			}
			started <- struct{}{}
			select {
			case <-release:
				_, _ = w.Write([]byte("-tail"))
			case <-r.Context().Done():
			}
			return
		}
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(`{"ok":true}`))
	})
	metrics := NewMetrics()
	proxy := newGatewayWithHandler(t, Config{
		MaxActiveStreams:      1,
		MaxConcurrentRequests: 4,
		RatePerSecond:         100000,
		RateBurst:             100000,
		Metrics:               metrics,
	}, handler)

	streamResult := make(chan error, 1)
	go func() {
		client := &http.Client{Timeout: 5 * time.Second}
		response, _, err := postWithMode(client, proxy.URL, "stream", "{}")
		if err == nil && response.StatusCode != http.StatusOK {
			err = io.ErrUnexpectedEOF
		}
		streamResult <- err
	}()
	waitSignal(t, started, "first stream did not reach upstream")

	client := &http.Client{Timeout: 2 * time.Second}
	response, body, err := postWithMode(client, proxy.URL, "stream", "{}")
	if err != nil {
		t.Fatalf("overflow stream: %v", err)
	}
	if response.StatusCode != http.StatusServiceUnavailable {
		t.Fatalf("overflow stream status = %d, want 503", response.StatusCode)
	}
	if got := response.Header.Get("Retry-After"); got != "1" {
		t.Fatalf("Retry-After = %q, want 1", got)
	}
	if !strings.Contains(body, `"code":"stream_limited"`) {
		t.Fatalf("overflow stream body = %q", body)
	}

	response, body, err = postWithMode(client, proxy.URL, "json", "{}")
	if err != nil {
		t.Fatalf("non-stream request: %v", err)
	}
	if response.StatusCode != http.StatusOK || body != `{"ok":true}` {
		t.Fatalf("non-stream status=%d body=%q", response.StatusCode, body)
	}

	close(release)
	select {
	case err := <-streamResult:
		if err != nil {
			t.Fatalf("held stream failed: %v", err)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("held stream did not finish")
	}

	eventually(t, func() bool {
		response, _, err := postWithMode(client, proxy.URL, "stream", "{}")
		return err == nil && response.StatusCode == http.StatusOK
	}, "stream slot was not released after the stream finished")
	eventually(t, func() bool {
		return strings.Contains(scrape(t, metrics), "confide_gateway_stream_limited_total 1")
	}, "stream limit metric not incremented")
}

func TestActiveStreamCapReleasesOnClientDisconnect(t *testing.T) {
	started := make(chan struct{}, 1)
	handler := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = io.Copy(io.Discard, r.Body)
		if r.Header.Get(testModeHeader) == "hold" {
			w.Header().Set("Content-Type", "text/event-stream")
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte("data: one\n\n"))
			if flusher, ok := w.(http.Flusher); ok {
				flusher.Flush()
			}
			started <- struct{}{}
			<-r.Context().Done()
			return
		}
		w.Header().Set("Content-Type", "text/event-stream")
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte("data: done\n\n"))
	})
	proxy := newGatewayWithHandler(t, Config{
		MaxActiveStreams:      1,
		MaxConcurrentRequests: 4,
		RatePerSecond:         100000,
		RateBurst:             100000,
	}, handler)

	ctx, cancel := context.WithCancel(context.Background())
	request, err := http.NewRequestWithContext(ctx, http.MethodPost, proxy.URL+"/v1/chat/completions", strings.NewReader("{}"))
	if err != nil {
		t.Fatalf("request: %v", err)
	}
	request.Header.Set(testModeHeader, "hold")
	response, err := http.DefaultClient.Do(request)
	if err != nil {
		t.Fatalf("hold stream: %v", err)
	}
	waitSignal(t, started, "held stream did not reach upstream")
	cancel()
	response.Body.Close()

	client := &http.Client{Timeout: time.Second}
	eventually(t, func() bool {
		response, _, err := postWithMode(client, proxy.URL, "quick", "{}")
		return err == nil && response.StatusCode == http.StatusOK
	}, "stream slot was not released after client disconnect")
}

func TestActiveStreamCapReleasesOnUpstreamAbort(t *testing.T) {
	handler := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = io.Copy(io.Discard, r.Body)
		if r.Header.Get(testModeHeader) == "abort" {
			hijacker, ok := w.(http.Hijacker)
			if !ok {
				t.Error("upstream cannot hijack")
				return
			}
			connection, _, err := hijacker.Hijack()
			if err != nil {
				t.Errorf("hijack: %v", err)
				return
			}
			_, _ = connection.Write([]byte("HTTP/1.1 200 OK\r\nContent-Type: application/x-confide-frames\r\nTransfer-Encoding: chunked\r\n\r\n5\r\nhello\r\n"))
			_ = connection.Close()
			return
		}
		w.Header().Set("Content-Type", "application/x-confide-frames")
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte("done"))
	})
	proxy := newGatewayWithHandler(t, Config{
		MaxActiveStreams:      1,
		MaxConcurrentRequests: 4,
		RatePerSecond:         100000,
		RateBurst:             100000,
	}, handler)

	client := &http.Client{Timeout: time.Second}
	response, _, err := postWithMode(client, proxy.URL, "abort", "{}")
	if err == nil {
		response.Body.Close()
	}
	eventually(t, func() bool {
		response, _, err := postWithMode(client, proxy.URL, "quick", "{}")
		return err == nil && response.StatusCode == http.StatusOK
	}, "stream slot was not released after upstream abort")
}

func TestConcurrencyAndStreamCapsInteract(t *testing.T) {
	streamStarted := make(chan struct{}, 2)
	streamRelease := make(chan struct{})
	slowStarted := make(chan struct{}, 1)
	slowRelease := make(chan struct{})
	var quickCalls atomic.Int32
	handler := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = io.Copy(io.Discard, r.Body)
		switch r.Header.Get(testModeHeader) {
		case "stream":
			w.Header().Set("Content-Type", "application/x-confide-frames")
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte("frame"))
			if flusher, ok := w.(http.Flusher); ok {
				flusher.Flush()
			}
			streamStarted <- struct{}{}
			select {
			case <-streamRelease:
			case <-r.Context().Done():
			}
		case "slow":
			slowStarted <- struct{}{}
			select {
			case <-slowRelease:
			case <-r.Context().Done():
				return
			}
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte(`{"ok":true}`))
		default:
			quickCalls.Add(1)
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte(`{"ok":true}`))
		}
	})
	proxy := newGatewayWithHandler(t, Config{
		MaxConcurrentRequests: 2,
		MaxActiveStreams:      1,
		RatePerSecond:         100000,
		RateBurst:             100000,
	}, handler)

	streamDone := make(chan result, 1)
	go func() {
		client := &http.Client{Timeout: 5 * time.Second}
		response, body, err := postWithMode(client, proxy.URL, "stream", "{}")
		if err != nil {
			streamDone <- result{err: err}
			return
		}
		streamDone <- result{status: response.StatusCode, body: body}
	}()
	waitSignal(t, streamStarted, "stream did not reach upstream")

	slowDone := make(chan result, 1)
	go func() {
		client := &http.Client{Timeout: 5 * time.Second}
		response, body, err := postWithMode(client, proxy.URL, "slow", "{}")
		if err != nil {
			slowDone <- result{err: err}
			return
		}
		slowDone <- result{status: response.StatusCode, body: body}
	}()
	waitSignal(t, slowStarted, "slow request did not reach upstream")

	client := &http.Client{Timeout: 2 * time.Second}
	response, body, err := postWithMode(client, proxy.URL, "quick", "{}")
	if err != nil {
		t.Fatalf("over-cap request: %v", err)
	}
	if response.StatusCode != http.StatusServiceUnavailable || !strings.Contains(body, `"code":"concurrency_limited"`) {
		t.Fatalf("over-cap status=%d body=%q", response.StatusCode, body)
	}
	if got := quickCalls.Load(); got != 0 {
		t.Fatalf("rejected request reached upstream: calls = %d", got)
	}

	close(slowRelease)
	select {
	case got := <-slowDone:
		if got.err != nil || got.status != http.StatusOK {
			t.Fatalf("slow request status=%d err=%v", got.status, got.err)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("slow request did not finish")
	}

	eventually(t, func() bool {
		response, body, err := postWithMode(client, proxy.URL, "stream", "{}")
		return err == nil && response.StatusCode == http.StatusServiceUnavailable &&
			response.Header.Get("Retry-After") == "1" &&
			strings.Contains(body, `"code":"stream_limited"`)
	}, "second stream should be rejected by the stream cap after a concurrency slot frees")

	close(streamRelease)
	select {
	case got := <-streamDone:
		if got.err != nil || got.status != http.StatusOK {
			t.Fatalf("held stream status=%d err=%v", got.status, got.err)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("held stream did not finish")
	}
	eventually(t, func() bool {
		response, _, err := postWithMode(client, proxy.URL, "quick", "{}")
		return err == nil && response.StatusCode == http.StatusOK
	}, "caps did not recover after releasing both requests")
}

type result struct {
	status int
	body   string
	err    error
}

func TestNewRejectsNegativeLimitsAndUsesDefaults(t *testing.T) {
	for _, config := range []Config{
		{CoreURL: mustURL(t, "http://127.0.0.1:1"), MaxConcurrentRequests: -1},
		{CoreURL: mustURL(t, "http://127.0.0.1:1"), MaxActiveStreams: -1},
	} {
		if _, err := New(config); err == nil {
			t.Fatalf("negative limit was accepted: %+v", config)
		}
	}
	gateway, err := New(Config{CoreURL: mustURL(t, "http://127.0.0.1:1")})
	if err != nil {
		t.Fatalf("gateway: %v", err)
	}
	if got := cap(gateway.concurrent); got != defaultMaxConcurrentRequests {
		t.Fatalf("default concurrent cap = %d, want %d", got, defaultMaxConcurrentRequests)
	}
	if got := cap(gateway.streams); got != defaultMaxActiveStreams {
		t.Fatalf("default stream cap = %d, want %d", got, defaultMaxActiveStreams)
	}
}

func TestIsStreamingResponse(t *testing.T) {
	cases := []struct {
		name        string
		contentType string
		accept      string
		want        bool
	}{
		{"sealed frames", "application/x-confide-frames", "", true},
		{"sealed frames with params", "application/x-confide-frames; charset=utf-8", "", true},
		{"server sent events", "text/event-stream", "", true},
		{"server sent events case", "Text/Event-Stream; charset=utf-8", "", true},
		{"json", "application/json", "", false},
		{"audio", "audio/wav", "", false},
		{"missing content type with sse accept", "", "text/event-stream", true},
		{"json with sse accept", "application/json", "text/event-stream", false},
	}
	for _, testCase := range cases {
		t.Run(testCase.name, func(t *testing.T) {
			response := &http.Response{
				Header:  http.Header{},
				Request: httptest.NewRequest(http.MethodPost, "/v1/chat/completions", nil),
			}
			if testCase.contentType != "" {
				response.Header.Set("Content-Type", testCase.contentType)
			}
			if testCase.accept != "" {
				response.Request.Header.Set("Accept", testCase.accept)
			}
			if got := isStreamingResponse(response); got != testCase.want {
				t.Fatalf("isStreamingResponse = %v, want %v", got, testCase.want)
			}
		})
	}
}
