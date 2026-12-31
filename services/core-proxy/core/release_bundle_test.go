package core

import (
	"bytes"
	"crypto/ed25519"
	"crypto/rand"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
)

func newReleaseBundleServer(t *testing.T, bundlePath string) *httptest.Server {
	t.Helper()
	entitlementPublic, _, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatalf("entitlement key: %v", err)
	}
	sessionID := make([]byte, SessionIDLen)
	if _, err := rand.Read(sessionID); err != nil {
		t.Fatalf("session id: %v", err)
	}
	sessionKey := make([]byte, KeyLen)
	if _, err := rand.Read(sessionKey); err != nil {
		t.Fatalf("session key: %v", err)
	}
	server, err := New(Config{
		SessionPrivateKey:    sessionKey,
		SessionID:            sessionID,
		Attestor:             &testAttestor{},
		Upstream:             &metricsUpstream{},
		EntitlementPublicKey: entitlementPublic,
		ReleaseBundlePath:    bundlePath,
	})
	if err != nil {
		t.Fatalf("server: %v", err)
	}
	public := httptest.NewServer(server.Handler())
	t.Cleanup(public.Close)
	return public
}

func writeBundle(t *testing.T, path string, data []byte) {
	t.Helper()
	if err := os.WriteFile(path, data, 0o600); err != nil {
		t.Fatalf("write bundle: %v", err)
	}
}

func releaseBundleRequest(t *testing.T, baseURL, method string) (*http.Response, []byte) {
	t.Helper()
	request, err := http.NewRequest(method, baseURL+"/release/v1/bundle", nil)
	if err != nil {
		t.Fatalf("new request: %v", err)
	}
	response, err := http.DefaultClient.Do(request)
	if err != nil {
		t.Fatalf("%s bundle: %v", method, err)
	}
	defer response.Body.Close()
	body, err := io.ReadAll(response.Body)
	if err != nil {
		t.Fatalf("%s bundle body: %v", method, err)
	}
	return response, body
}

func TestReleaseBundleGetServesExactBytes(t *testing.T) {
	path := filepath.Join(t.TempDir(), "bundle.json")
	payload := []byte("{ \"signed\": true,\n  \"version\": 1 }\n")
	writeBundle(t, path, payload)
	public := newReleaseBundleServer(t, path)

	response, body := releaseBundleRequest(t, public.URL, http.MethodGet)
	if response.StatusCode != http.StatusOK {
		t.Fatalf("status = %d, body = %s", response.StatusCode, body)
	}
	if !bytes.Equal(body, payload) {
		t.Fatalf("body = %q, want %q", body, payload)
	}
	if got := response.Header.Get("Cache-Control"); got != "no-store" {
		t.Fatalf("Cache-Control = %q, want no-store", got)
	}
	if got := response.Header.Get("Content-Type"); got != "application/json" {
		t.Fatalf("Content-Type = %q, want application/json", got)
	}
	if got := response.Header.Get("Content-Length"); got != strconv.Itoa(len(payload)) {
		t.Fatalf("Content-Length = %q, want %d", got, len(payload))
	}
}

func TestReleaseBundleHeadServesHeadersWithoutBody(t *testing.T) {
	path := filepath.Join(t.TempDir(), "bundle.json")
	payload := []byte(`{"signed":true,"sequence":1}`)
	writeBundle(t, path, payload)
	public := newReleaseBundleServer(t, path)

	response, body := releaseBundleRequest(t, public.URL, http.MethodHead)
	if response.StatusCode != http.StatusOK {
		t.Fatalf("status = %d", response.StatusCode)
	}
	if len(body) != 0 {
		t.Fatalf("HEAD body = %q, want empty", body)
	}
	if got := response.Header.Get("Cache-Control"); got != "no-store" {
		t.Fatalf("Cache-Control = %q, want no-store", got)
	}
	if got := response.Header.Get("Content-Type"); got != "application/json" {
		t.Fatalf("Content-Type = %q, want application/json", got)
	}
	if got := response.Header.Get("Content-Length"); got != strconv.Itoa(len(payload)) {
		t.Fatalf("Content-Length = %q, want %d", got, len(payload))
	}

	// A GET after HEAD remains independent and still serves the body.
	response, body = releaseBundleRequest(t, public.URL, http.MethodGet)
	if response.StatusCode != http.StatusOK {
		t.Fatalf("GET status = %d", response.StatusCode)
	}
	if !bytes.Equal(body, payload) {
		t.Fatalf("GET body = %q, want %q", body, payload)
	}
}

func TestReleaseBundleDoesNotParseOrValidateContent(t *testing.T) {
	path := filepath.Join(t.TempDir(), "bundle.json")
	payload := []byte("not json\x00\xff\n")
	writeBundle(t, path, payload)
	public := newReleaseBundleServer(t, path)

	response, body := releaseBundleRequest(t, public.URL, http.MethodGet)
	if response.StatusCode != http.StatusOK {
		t.Fatalf("status = %d, body = %s", response.StatusCode, body)
	}
	if !bytes.Equal(body, payload) {
		t.Fatalf("body = %q, want %q", body, payload)
	}
}

func TestReleaseBundleRejectsUnavailableRuntimeFile(t *testing.T) {
	dir := t.TempDir()
	empty := filepath.Join(dir, "empty.json")
	writeBundle(t, empty, nil)
	missing := filepath.Join(dir, "missing.json")
	cases := []struct {
		name string
		path string
	}{
		{name: "unset path", path: ""},
		{name: "missing file", path: missing},
		{name: "empty file", path: empty},
		{name: "directory", path: dir},
	}
	for _, testCase := range cases {
		t.Run(testCase.name, func(t *testing.T) {
			public := newReleaseBundleServer(t, testCase.path)
			response, body := releaseBundleRequest(t, public.URL, http.MethodGet)
			if response.StatusCode != http.StatusServiceUnavailable {
				t.Fatalf("status = %d, want 503", response.StatusCode)
			}
			if got := response.Header.Get("Cache-Control"); got != "no-store" {
				t.Fatalf("Cache-Control = %q, want no-store", got)
			}
			if testCase.path != "" && strings.Contains(string(body), testCase.path) {
				t.Fatalf("503 body leaked runtime path: %s", body)
			}
			if !strings.Contains(string(body), "release_bundle_unavailable") {
				t.Fatalf("503 body = %s", body)
			}
		})
	}
}

func TestReleaseBundleRejectsOversizedFile(t *testing.T) {
	dir := t.TempDir()
	atLimit := filepath.Join(dir, "at-limit.json")
	payload := bytes.Repeat([]byte("a"), MaxReleaseBundleBytes)
	writeBundle(t, atLimit, payload)
	public := newReleaseBundleServer(t, atLimit)
	response, body := releaseBundleRequest(t, public.URL, http.MethodGet)
	if response.StatusCode != http.StatusOK {
		t.Fatalf("at-limit status = %d, body = %s", response.StatusCode, body)
	}
	if !bytes.Equal(body, payload) {
		t.Fatal("at-limit body changed")
	}

	overLimit := filepath.Join(dir, "over-limit.json")
	writeBundle(t, overLimit, bytes.Repeat([]byte("a"), MaxReleaseBundleBytes+1))
	public = newReleaseBundleServer(t, overLimit)
	response, body = releaseBundleRequest(t, public.URL, http.MethodGet)
	if response.StatusCode != http.StatusServiceUnavailable {
		t.Fatalf("over-limit status = %d, want 503", response.StatusCode)
	}
	if got := response.Header.Get("Cache-Control"); got != "no-store" {
		t.Fatalf("Cache-Control = %q, want no-store", got)
	}
	if strings.Contains(string(body), overLimit) {
		t.Fatalf("503 body leaked runtime path: %s", body)
	}
}

func TestReleaseBundleObservesAtomicReplacementWithoutRestart(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "bundle.json")
	first := []byte(`{"sequence":1,"state":"first"}`)
	writeBundle(t, path, first)
	public := newReleaseBundleServer(t, path)

	response, body := releaseBundleRequest(t, public.URL, http.MethodGet)
	if response.StatusCode != http.StatusOK || !bytes.Equal(body, first) {
		t.Fatalf("first GET = %d %q", response.StatusCode, body)
	}

	second := []byte(`{"sequence":2,"state":"second","longer":true}`)
	temp := filepath.Join(dir, "bundle.json.tmp")
	writeBundle(t, temp, second)
	if err := os.Rename(temp, path); err != nil {
		t.Fatalf("rename: %v", err)
	}

	response, body = releaseBundleRequest(t, public.URL, http.MethodGet)
	if response.StatusCode != http.StatusOK || !bytes.Equal(body, second) {
		t.Fatalf("second GET = %d %q, want %q", response.StatusCode, body, second)
	}
	response, body = releaseBundleRequest(t, public.URL, http.MethodHead)
	if response.StatusCode != http.StatusOK || len(body) != 0 {
		t.Fatalf("second HEAD = %d %q", response.StatusCode, body)
	}
	if got := response.Header.Get("Content-Length"); got != strconv.Itoa(len(second)) {
		t.Fatalf("second HEAD Content-Length = %q, want %d", got, len(second))
	}
}

func TestReleaseBundleRejectsNonGetMethods(t *testing.T) {
	path := filepath.Join(t.TempDir(), "bundle.json")
	payload := []byte(`{"signed":true,"secret":"bundle-body-canary"}`)
	writeBundle(t, path, payload)
	public := newReleaseBundleServer(t, path)

	for _, method := range []string{http.MethodPost, http.MethodPut, http.MethodPatch, http.MethodDelete, http.MethodOptions} {
		t.Run(method, func(t *testing.T) {
			request, err := http.NewRequest(method, public.URL+"/release/v1/bundle", strings.NewReader(string(payload)))
			if err != nil {
				t.Fatalf("new request: %v", err)
			}
			response, err := http.DefaultClient.Do(request)
			if err != nil {
				t.Fatalf("%s bundle: %v", method, err)
			}
			body, _ := io.ReadAll(response.Body)
			response.Body.Close()
			if response.StatusCode != http.StatusMethodNotAllowed {
				t.Fatalf("status = %d, want 405", response.StatusCode)
			}
			if bytes.Contains(body, []byte("bundle-body-canary")) {
				t.Fatalf("%s served bundle bytes: %s", method, body)
			}
			if got := response.Header.Get("Allow"); got != "GET, HEAD" {
				t.Fatalf("Allow = %q, want GET, HEAD", got)
			}
			if got := response.Header.Get("Cache-Control"); got != "no-store" {
				t.Fatalf("Cache-Control = %q, want no-store", got)
			}
		})
	}
}

func TestReleaseBundleLeavesUnknownPathsUnchanged(t *testing.T) {
	path := filepath.Join(t.TempDir(), "bundle.json")
	payload := []byte(`{"signed":true,"secret":"bundle-body-canary"}`)
	writeBundle(t, path, payload)
	public := newReleaseBundleServer(t, path)

	if _, err := routeForPath("/release/v1/bundle"); err == nil {
		t.Fatal("release bundle must not be a sealed route")
	}
	for _, unknown := range []string{
		"/release/v1/bundle/",
		"/release/v1/bundle/extra",
		"/release/v1/bundles",
		"/release/v1",
		"/release",
		"/unknown",
	} {
		t.Run(unknown, func(t *testing.T) {
			request, err := http.NewRequest(http.MethodGet, public.URL+unknown, nil)
			if err != nil {
				t.Fatalf("new request: %v", err)
			}
			response, err := http.DefaultClient.Do(request)
			if err != nil {
				t.Fatalf("GET %s: %v", unknown, err)
			}
			body, _ := io.ReadAll(response.Body)
			response.Body.Close()
			if response.StatusCode != http.StatusNotFound {
				t.Fatalf("status = %d, want 404", response.StatusCode)
			}
			if bytes.Contains(body, []byte("bundle-body-canary")) {
				t.Fatalf("unknown path served bundle bytes: %s", body)
			}
			if !strings.Contains(string(body), "unknown path") {
				t.Fatalf("body = %s", body)
			}
		})
	}
}
