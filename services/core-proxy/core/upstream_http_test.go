//go:build !nitro

package core

import (
	"bytes"
	"compress/gzip"
	"context"
	"io"
	"net/http"
	"net/http/httptest"
	"sync"
	"testing"
)

func TestNormalizeUpstreamBase(t *testing.T) {
	cases := map[string]string{
		"http://127.0.0.1:8080":                              "http://127.0.0.1:8080",
		"http://127.0.0.1:8080/":                             "http://127.0.0.1:8080",
		"http://127.0.0.1:8080/v1":                           "http://127.0.0.1:8080",
		"http://127.0.0.1:8080/v1/chat/completions":          "http://127.0.0.1:8080",
		"http://127.0.0.1:8080/v1/models":                    "http://127.0.0.1:8080",
		"http://127.0.0.1:8080/v1/audio/speech":              "http://127.0.0.1:8080",
		"https://upstream.example/mount/v1/chat/completions": "https://upstream.example/mount",
		"https://upstream.example/mount/v1":                  "https://upstream.example/mount",
	}
	for input, want := range cases {
		got, err := normalizeUpstreamBase(input)
		if err != nil {
			t.Fatalf("normalize %q: %v", input, err)
		}
		if got != want {
			t.Fatalf("normalize %q = %q, want %q", input, got, want)
		}
	}
	for _, bad := range []string{"", "/", "ftp://host", "http://", "not a url"} {
		if _, err := normalizeUpstreamBase(bad); err == nil {
			t.Fatalf("%q must be rejected", bad)
		}
	}
}

type capturedRequest struct {
	path    string
	headers http.Header
	body    []byte
}

func TestHTTPUpstreamHintsRoutesAndNoCompression(t *testing.T) {
	var compressed bytes.Buffer
	writer := gzip.NewWriter(&compressed)
	if _, err := writer.Write([]byte(`{"data":"gzip payload"}`)); err != nil {
		t.Fatalf("gzip: %v", err)
	}
	if err := writer.Close(); err != nil {
		t.Fatalf("gzip close: %v", err)
	}
	rawGzip := compressed.Bytes()

	var mu sync.Mutex
	var captured []capturedRequest
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		mu.Lock()
		captured = append(captured, capturedRequest{
			path:    r.URL.Path,
			headers: r.Header.Clone(),
			body:    body,
		})
		mu.Unlock()
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("Content-Encoding", "gzip")
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write(rawGzip)
	}))
	defer server.Close()

	t.Setenv(EnvMaxOutputTokens, "77")
	upstream, err := NewHTTPUpstream(server.URL+"/v1/chat/completions", "sk-test")
	if err != nil {
		t.Fatalf("new upstream: %v", err)
	}

	cases := []struct {
		route     Route
		path      string
		body      []byte
		wantModel string
		wantChat  bool
	}{
		{RouteChat, "/v1/chat/completions", []byte(`{"model":"confide-core-v1","stream":true}`), "confide-core-v1", true},
		{RouteModels, "/v1/models", []byte(`{}`), "", false},
		{RouteSpeech, "/v1/audio/speech", []byte(`{"model":"voxtral-tts","input":"hi"}`), "voxtral-tts", false},
	}
	for _, testCase := range cases {
		response, err := upstream.Send(context.Background(), testCase.route, testCase.body)
		if err != nil {
			t.Fatalf("%s send: %v", testCase.route, err)
		}
		gotBody, err := io.ReadAll(response.Body)
		response.Body.Close()
		if err != nil {
			t.Fatalf("%s read: %v", testCase.route, err)
		}
		if !bytes.Equal(gotBody, rawGzip) {
			t.Fatalf("%s body was decoded or changed: %q", testCase.route, gotBody)
		}
		if response.Header.Get("Content-Encoding") != "gzip" {
			t.Fatalf("%s content-encoding = %q", testCase.route, response.Header.Get("Content-Encoding"))
		}
	}

	mu.Lock()
	defer mu.Unlock()
	if len(captured) != len(cases) {
		t.Fatalf("captured %d requests, want %d", len(captured), len(cases))
	}
	for index, testCase := range cases {
		got := captured[index]
		if got.path != testCase.path {
			t.Fatalf("%s path = %q, want %q", testCase.route, got.path, testCase.path)
		}
		if !bytes.Equal(got.body, testCase.body) {
			t.Fatalf("%s body = %q", testCase.route, got.body)
		}
		if got.headers.Get("Content-Type") != "application/json" ||
			got.headers.Get("Authorization") != "Bearer sk-test" ||
			got.headers.Get("Accept-Encoding") != "identity" {
			t.Fatalf("%s headers = %v", testCase.route, got.headers)
		}
		if got.headers.Get(HeaderTinfoilModel) != testCase.wantModel {
			t.Fatalf("%s model hint = %q, want %q", testCase.route, got.headers.Get(HeaderTinfoilModel), testCase.wantModel)
		}
		chatHint := got.headers.Get(HeaderTinfoilMaxOutputTokens)
		if testCase.wantChat {
			if chatHint != "77" || got.headers.Get(HeaderTinfoilCompletionCount) != "1" ||
				got.headers.Get(HeaderTinfoilRequestUsageMetrics) != "true" {
				t.Fatalf("chat hints = %v", got.headers)
			}
		} else if chatHint != "" ||
			got.headers.Get(HeaderTinfoilCompletionCount) != "" ||
			got.headers.Get(HeaderTinfoilRequestUsageMetrics) != "" {
			t.Fatalf("%s carried chat hints: %v", testCase.route, got.headers)
		}
	}
}
