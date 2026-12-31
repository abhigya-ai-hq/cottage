//go:build unix

package core

import (
	"bytes"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"syscall"
	"testing"
	"time"
)

func TestReleaseBundleRejectsFIFOWithoutHanging(t *testing.T) {
	path := filepath.Join(t.TempDir(), "bundle.fifo")
	if err := syscall.Mkfifo(path, 0o600); err != nil {
		t.Fatalf("mkfifo: %v", err)
	}
	handler := newReleaseBundleHandler(t, path)

	for _, method := range []string{http.MethodGet, http.MethodHead} {
		t.Run(method, func(t *testing.T) {
			type result struct {
				status int
				header http.Header
				body   []byte
			}
			done := make(chan result, 1)
			go func() {
				request := httptest.NewRequest(method, "/release/v1/bundle", nil)
				recorder := httptest.NewRecorder()
				handler.ServeHTTP(recorder, request)
				done <- result{
					status: recorder.Code,
					header: recorder.Header().Clone(),
					body:   append([]byte(nil), recorder.Body.Bytes()...),
				}
			}()
			select {
			case got := <-done:
				if got.status != http.StatusServiceUnavailable {
					t.Fatalf("status = %d, want 503", got.status)
				}
				if len(got.body) != 0 && method == http.MethodHead {
					t.Fatalf("HEAD body = %q, want empty", got.body)
				}
				if got := got.header.Get("Cache-Control"); got != "no-store" {
					t.Fatalf("Cache-Control = %q, want no-store", got)
				}
			case <-time.After(2 * time.Second):
				t.Fatal("request on FIFO hung instead of failing closed with 503")
			}
		})
	}
}

func TestReleaseBundleFollowsSymlinkToRegularFile(t *testing.T) {
	dir := t.TempDir()
	target := filepath.Join(dir, "bundle.json")
	payload := []byte(`{"signed":true,"via":"symlink"}`)
	writeBundle(t, target, payload)
	link := filepath.Join(dir, "bundle-link.json")
	if err := os.Symlink(target, link); err != nil {
		t.Fatalf("symlink: %v", err)
	}
	public := newReleaseBundleServer(t, link)

	response, body := releaseBundleRequest(t, public.URL, http.MethodGet)
	if response.StatusCode != http.StatusOK {
		t.Fatalf("status = %d, body = %s", response.StatusCode, body)
	}
	if !bytes.Equal(body, payload) {
		t.Fatalf("body = %q, want %q", body, payload)
	}
}
