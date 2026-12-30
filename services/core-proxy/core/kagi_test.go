package core

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"
	"unicode/utf8"
)

const testKagiKey = "canary-kagi-key-never-return"

func newTestKagiServer(t *testing.T, handler http.HandlerFunc) (*httptest.Server, *KagiClient) {
	t.Helper()
	server := httptest.NewServer(handler)
	t.Cleanup(server.Close)
	client, err := NewKagiClient(testKagiKey, server.URL+"/api/v1", server.Client())
	if err != nil {
		t.Fatalf("NewKagiClient: %v", err)
	}
	return server, client
}

func TestKagiSearchRequestShapeAndBearer(t *testing.T) {
	var gotAuth, gotContentType, gotPath string
	var gotBody map[string]any
	var gotMethod string
	server, client := newTestKagiServer(t, func(w http.ResponseWriter, r *http.Request) {
		gotAuth = r.Header.Get("Authorization")
		gotContentType = r.Header.Get("Content-Type")
		gotMethod = r.Method
		gotPath = r.URL.Path
		body, _ := io.ReadAll(r.Body)
		_ = json.Unmarshal(body, &gotBody)
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"meta":{"ms":1},"data":{"search":[{"url":"https://example.com/a","title":"A","snippet":"S"},{"url":"https://example.org/b","title":"B","snippet":"T"}]}}`))
	})
	_ = server
	response, err := client.Search(context.Background(), "rust hpke", 3)
	if err != nil {
		t.Fatalf("Search: %v", err)
	}
	if gotMethod != http.MethodPost || gotPath != "/api/v1/search" {
		t.Fatalf("request = %s %s", gotMethod, gotPath)
	}
	if gotAuth != "Bearer "+testKagiKey {
		t.Fatalf("Authorization = %q", gotAuth)
	}
	if gotContentType != "application/json" {
		t.Fatalf("Content-Type = %q", gotContentType)
	}
	if gotBody["query"] != "rust hpke" || gotBody["workflow"] != "search" || gotBody["format"] != "json" || gotBody["limit"] != float64(3) {
		t.Fatalf("search body = %#v", gotBody)
	}
	if response.Version != 1 || len(response.Results) != 2 {
		t.Fatalf("response = %+v", response)
	}
	if response.Results[0].URL != "https://example.com/a" || response.Results[0].Title != "A" || response.Results[0].Snippet != "S" {
		t.Fatalf("first result = %+v", response.Results[0])
	}
}

func TestKagiOpenRequestShape(t *testing.T) {
	var gotAuth, gotPath string
	var gotBody map[string]any
	_, client := newTestKagiServer(t, func(w http.ResponseWriter, r *http.Request) {
		gotAuth = r.Header.Get("Authorization")
		gotPath = r.URL.Path
		body, _ := io.ReadAll(r.Body)
		_ = json.Unmarshal(body, &gotBody)
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"meta":{"ms":1},"data":[{"url":"https://example.com/page","markdown":"# Page\n\nBody"}]}`))
	})
	response, err := client.Open(context.Background(), "https://example.com/page")
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	if gotPath != "/api/v1/extract" || gotAuth != "Bearer "+testKagiKey {
		t.Fatalf("request path=%q auth=%q", gotPath, gotAuth)
	}
	if gotBody["format"] != "json" || gotBody["timeout"] != float64(10) {
		t.Fatalf("extract body = %#v", gotBody)
	}
	pages, ok := gotBody["pages"].([]any)
	if !ok || len(pages) != 1 {
		t.Fatalf("pages = %#v", gotBody["pages"])
	}
	page, _ := pages[0].(map[string]any)
	if page["url"] != "https://example.com/page" {
		t.Fatalf("page = %#v", page)
	}
	if response.Version != 1 || response.URL != "https://example.com/page" || response.Content != "# Page\n\nBody" || response.Truncated {
		t.Fatalf("response = %+v", response)
	}
}

func TestKagiOpenTruncatesOnUTF8Boundary(t *testing.T) {
	long := strings.Repeat("é", MaxWebContentBytes/2+10)
	_, client := newTestKagiServer(t, func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"meta": map[string]any{"ms": 1},
			"data": []map[string]any{{"url": "https://example.com/", "markdown": long}},
		})
	})
	response, err := client.Open(context.Background(), "https://example.com/")
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	if !response.Truncated {
		t.Fatal("expected truncated flag")
	}
	if len(response.Content) > MaxWebContentBytes || !utf8Valid(response.Content) {
		t.Fatalf("content length=%d valid=%v", len(response.Content), utf8Valid(response.Content))
	}
	if len(response.Content) != MaxWebContentBytes {
		t.Fatalf("content length = %d, want %d", len(response.Content), MaxWebContentBytes)
	}
}

func utf8Valid(value string) bool {
	return utf8.ValidString(value)
}

func TestKagiSearchDropsInvalidResults(t *testing.T) {
	_, client := newTestKagiServer(t, func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"data":{"search":[
			{"url":"http://insecure.example/","title":"Bad","snippet":"x"},
			{"url":"https://127.0.0.1/","title":"Loopback","snippet":"x"},
			{"url":"https://example.com/ok","title":"Good","snippet":"ok"},
			{"url":"https://example.com/ok","title":"Dup","snippet":"dup"}
		]}}`))
	})
	response, err := client.Search(context.Background(), "query", 5)
	if err != nil {
		t.Fatalf("Search: %v", err)
	}
	if len(response.Results) != 1 || response.Results[0].URL != "https://example.com/ok" {
		t.Fatalf("results = %+v", response.Results)
	}
}

func TestKagiDoesNotFollowRedirects(t *testing.T) {
	var targetHits atomic.Int32
	mux := http.NewServeMux()
	mux.HandleFunc("/api/v1/search", func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, "/redirected", http.StatusFound)
	})
	mux.HandleFunc("/redirected", func(w http.ResponseWriter, r *http.Request) {
		targetHits.Add(1)
		_, _ = w.Write([]byte(`{"data":{"search":[]}}`))
	})
	server := httptest.NewServer(mux)
	defer server.Close()
	client, err := NewKagiClient(testKagiKey, server.URL+"/api/v1", server.Client())
	if err != nil {
		t.Fatalf("client: %v", err)
	}
	_, err = client.Search(context.Background(), "query", 5)
	if !errors.Is(err, errWebRejected) {
		t.Fatalf("err = %v, want errWebRejected", err)
	}
	if targetHits.Load() != 0 {
		t.Fatal("redirect target was contacted")
	}
	_, openErr := client.Open(context.Background(), "https://example.com/")
	if !errors.Is(openErr, errWebRejected) {
		t.Fatalf("open err = %v", openErr)
	}
	if targetHits.Load() != 0 {
		t.Fatal("redirect target was contacted on extract path")
	}
}

func TestKagiTimeoutMapsToUnavailable(t *testing.T) {
	slow := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		select {
		case <-time.After(2 * time.Second):
		case <-r.Context().Done():
		}
	}))
	defer slow.Close()
	httpClient := slow.Client()
	httpClient.Timeout = 25 * time.Millisecond
	client, err := NewKagiClient(testKagiKey, slow.URL+"/api/v1", httpClient)
	if err != nil {
		t.Fatalf("client: %v", err)
	}
	started := time.Now()
	_, err = client.Search(context.Background(), "query", 5)
	if !errors.Is(err, errWebUnavailable) {
		t.Fatalf("err = %v, want errWebUnavailable", err)
	}
	if elapsed := time.Since(started); elapsed > time.Second {
		t.Fatalf("timeout took %s", elapsed)
	}
}

func TestKagiTimeoutContextMapsToUnavailable(t *testing.T) {
	slow := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		select {
		case <-time.After(2 * time.Second):
		case <-r.Context().Done():
		}
	}))
	defer slow.Close()
	client, err := NewKagiClient(testKagiKey, slow.URL+"/api/v1", slow.Client())
	if err != nil {
		t.Fatalf("client: %v", err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 25*time.Millisecond)
	defer cancel()
	_, err = client.Open(ctx, "https://example.com/")
	if !errors.Is(err, errWebUnavailable) {
		t.Fatalf("err = %v, want errWebUnavailable", err)
	}
}

func TestKagiStatusMappingAndNoLeakage(t *testing.T) {
	const providerBody = "canary-provider-body-secret"
	cases := []struct {
		name   string
		status int
		want   error
	}{
		{"unauthorized", http.StatusUnauthorized, errWebDisabled},
		{"forbidden", http.StatusForbidden, errWebDisabled},
		{"rate limited", http.StatusTooManyRequests, errWebBusy},
		{"server error", http.StatusInternalServerError, errWebUnavailable},
		{"bad gateway", http.StatusBadGateway, errWebUnavailable},
		{"bad request", http.StatusBadRequest, errWebRejected},
		{"not found", http.StatusNotFound, errWebRejected},
		{"redirect", http.StatusFound, errWebRejected},
	}
	for _, testCase := range cases {
		t.Run(testCase.name, func(t *testing.T) {
			server, client := newTestKagiServer(t, func(w http.ResponseWriter, r *http.Request) {
				w.Header().Set("Content-Type", "application/json")
				w.WriteHeader(testCase.status)
				_, _ = w.Write([]byte(`{"errors":[{"code":"` + providerBody + `"}],"body":"` + providerBody + `"}`))
			})
			_ = server
			_, err := client.Search(context.Background(), "canary-query-secret", 5)
			if !errors.Is(err, testCase.want) {
				t.Fatalf("err = %v, want %v", err, testCase.want)
			}
			assertNoKagiLeak(t, err)
		})
	}
}

func TestKagiMalformedAndOversizedResponses(t *testing.T) {
	cases := []struct {
		name   string
		body   string
		status int
		want   error
	}{
		{"malformed json", `{"data":`, http.StatusOK, errWebRejected},
		{"trailing data", `{"data":{"search":[]}} {}`, http.StatusOK, errWebRejected},
		{"array root", `[]`, http.StatusOK, errWebRejected},
		{"missing data", `{"meta":{"ms":1}}`, http.StatusOK, errWebRejected},
		{"missing search", `{"data":{"image":[]}}`, http.StatusOK, errWebRejected},
		{"null results", `{"data":{"search":null}}`, http.StatusOK, errWebRejected},
		{"wrong field type", `{"data":{"search":[{"url":1}]}}`, http.StatusOK, errWebRejected},
	}
	for _, testCase := range cases {
		t.Run(testCase.name, func(t *testing.T) {
			_, client := newTestKagiServer(t, func(w http.ResponseWriter, r *http.Request) {
				w.WriteHeader(testCase.status)
				_, _ = w.Write([]byte(testCase.body))
			})
			_, err := client.Search(context.Background(), "canary-query-secret", 5)
			if !errors.Is(err, testCase.want) {
				t.Fatalf("err = %v, want %v", err, testCase.want)
			}
			assertNoKagiLeak(t, err)
		})
	}

	t.Run("search response too large", func(t *testing.T) {
		_, client := newTestKagiServer(t, func(w http.ResponseWriter, r *http.Request) {
			_, _ = w.Write([]byte(`{"data":{"search":[]},"pad":"` + strings.Repeat("a", MaxKagiSearchBytes) + `"}`))
		})
		_, err := client.Search(context.Background(), "canary-query-secret", 5)
		if !errors.Is(err, errWebTooLarge) {
			t.Fatalf("err = %v, want errWebTooLarge", err)
		}
		assertNoKagiLeak(t, err)
	})

	t.Run("extract response too large", func(t *testing.T) {
		_, client := newTestKagiServer(t, func(w http.ResponseWriter, r *http.Request) {
			_, _ = w.Write([]byte(`{"data":[{"url":"https://example.com/","markdown":"` + strings.Repeat("a", MaxKagiExtractBytes) + `"}]}`))
		})
		_, err := client.Open(context.Background(), "https://example.com/")
		if !errors.Is(err, errWebTooLarge) {
			t.Fatalf("err = %v, want errWebTooLarge", err)
		}
		assertNoKagiLeak(t, err)
	})

	t.Run("extract extraction error", func(t *testing.T) {
		for _, body := range []string{
			`{"data":[]}`,
			`{"data":[{"url":"https://example.com/","error":"canary-provider-body-secret"}]}`,
			`{"data":[{"url":"https://example.com/"}],"errors":[{"code":"x"}]}`,
			`{"meta":{}}`,
		} {
			_, client := newTestKagiServer(t, func(w http.ResponseWriter, r *http.Request) {
				_, _ = w.Write([]byte(body))
			})
			_, err := client.Open(context.Background(), "https://example.com/")
			if !errors.Is(err, errWebRejected) {
				t.Fatalf("body %s: err = %v, want errWebRejected", body, err)
			}
			assertNoKagiLeak(t, err)
		}
	})
}

func assertNoKagiLeak(t *testing.T, err error) {
	t.Helper()
	if err == nil {
		t.Fatal("expected an error")
	}
	message := err.Error()
	for _, canary := range []string{testKagiKey, "canary-query-secret", "canary-provider-body-secret", "https://example.com/"} {
		if strings.Contains(message, canary) {
			t.Fatalf("error leaked %q: %q", canary, message)
		}
	}
}

func TestNewKagiClientValidatesBaseURLAndKey(t *testing.T) {
	valid := []string{
		"https://kagi.com/api/v1",
		"https://kagi.com/api/v1/",
		"http://127.0.0.1:8080",
		"http://127.0.0.1:8080/api/v1",
		"http://localhost:8080/api/v1",
		"http://[::1]:8080/api/v1",
	}
	for _, base := range valid {
		if _, err := NewKagiClient("key", base, nil); err != nil {
			t.Errorf("base %q rejected: %v", base, err)
		}
	}
	invalid := []string{
		"",
		"ftp://kagi.com/api/v1",
		"http://kagi.com/api/v1",
		"http://10.0.0.1/api/v1",
		"https://user:pass@kagi.com/api/v1",
		"https://kagi.com/api/v1?x=1",
		"https://kagi.com/api/v1#frag",
		"https://kagi.com/api/v1?",
		"https:kagi.com/api/v1",
	}
	for _, base := range invalid {
		if _, err := NewKagiClient("key", base, nil); err == nil {
			t.Errorf("base %q accepted", base)
		}
	}
	for _, key := range []string{"", "   ", "key\nx", "key\rx"} {
		if _, err := NewKagiClient(key, DefaultKagiBaseURL, nil); err == nil {
			t.Errorf("key %q accepted", key)
		}
	}
	client, err := NewKagiClient("key", DefaultKagiBaseURL, nil)
	if err != nil {
		t.Fatalf("default client: %v", err)
	}
	if client.baseURL != DefaultKagiBaseURL {
		t.Fatalf("baseURL = %q", client.baseURL)
	}
}
