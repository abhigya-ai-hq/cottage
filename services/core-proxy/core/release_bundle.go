package core

import (
	"encoding/json"
	"io"
	"net/http"
	"os"
	"strconv"
)

// MaxReleaseBundleBytes is the largest signed release bundle served.
const MaxReleaseBundleBytes = 16 << 10

const releaseBundlePath = "/release/v1/bundle"

// handleReleaseBundle serves the signed release bundle from the runtime file.
// The file is read on every request and never cached; the core does not parse
// or validate the bundle content.
func (s *Server) handleReleaseBundle(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet && r.Method != http.MethodHead {
		w.Header().Set("Allow", "GET, HEAD")
		writePlainError(w, http.StatusMethodNotAllowed, "method_not_allowed", "method not allowed")
		return
	}
	data, ok := readReleaseBundle(s.bundlePath)
	if !ok {
		writeReleaseBundleError(w, r, http.StatusServiceUnavailable, "release_bundle_unavailable", "release bundle is unavailable")
		return
	}
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("Content-Length", strconv.Itoa(len(data)))
	w.WriteHeader(http.StatusOK)
	if r.Method == http.MethodHead {
		return
	}
	_, _ = w.Write(data)
}

func writeReleaseBundleError(w http.ResponseWriter, r *http.Request, status int, code, message string) {
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(status)
	if r.Method == http.MethodHead {
		return
	}
	_ = json.NewEncoder(w).Encode(map[string]any{
		"error": map[string]string{"code": code, "message": message},
	})
}

// readReleaseBundle reads at most MaxReleaseBundleBytes plus one byte so an
// oversized or unbounded file is never read whole. Missing, unreadable, empty,
// non-regular, or oversized files fail closed.
func readReleaseBundle(path string) ([]byte, bool) {
	if path == "" {
		return nil, false
	}
	info, err := os.Stat(path)
	if err != nil || !info.Mode().IsRegular() {
		return nil, false
	}
	file, err := openReleaseBundleFile(path)
	if err != nil {
		return nil, false
	}
	defer file.Close()
	// Re-check the opened descriptor so a swap between Stat and open cannot
	// substitute a FIFO or device for the regular file.
	opened, err := file.Stat()
	if err != nil || !opened.Mode().IsRegular() {
		return nil, false
	}
	data, err := io.ReadAll(io.LimitReader(file, MaxReleaseBundleBytes+1))
	if err != nil || len(data) == 0 || len(data) > MaxReleaseBundleBytes {
		return nil, false
	}
	return data, true
}
