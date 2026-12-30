package mocks

import (
	"encoding/json"
	"net/http"
	"strings"
	"sync"
)

// Kagi is a deterministic double for the Kagi API v1 search and extract
// endpoints. It never logs keys or request bodies.
type Kagi struct {
	mu       sync.Mutex
	requests int
	byPath   map[string]int
	status   int
	lastBody map[string][]byte
	lastAuth map[string]string
}

// NewKagi builds the mock with status 200.
func NewKagi() *Kagi {
	return &Kagi{
		status:   http.StatusOK,
		byPath:   make(map[string]int),
		lastBody: make(map[string][]byte),
		lastAuth: make(map[string]string),
	}
}

// SetStatus changes the status the mock answers with.
func (k *Kagi) SetStatus(status int) {
	k.mu.Lock()
	defer k.mu.Unlock()
	k.status = status
}

// Requests reports how many requests the mock received across both routes.
func (k *Kagi) Requests() int {
	k.mu.Lock()
	defer k.mu.Unlock()
	return k.requests
}

// RequestsOn reports how many requests the mock received on one path.
func (k *Kagi) RequestsOn(path string) int {
	k.mu.Lock()
	defer k.mu.Unlock()
	return k.byPath[path]
}

// LastAuthOn returns the Authorization header seen on one path.
func (k *Kagi) LastAuthOn(path string) string {
	k.mu.Lock()
	defer k.mu.Unlock()
	return k.lastAuth[path]
}

// LastBodyOn returns the last request body seen on one path.
func (k *Kagi) LastBodyOn(path string) []byte {
	k.mu.Lock()
	defer k.mu.Unlock()
	return append([]byte(nil), k.lastBody[path]...)
}

// Handler serves POST /api/v1/search and POST /api/v1/extract.
func (k *Kagi) Handler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("POST /api/v1/search", func(w http.ResponseWriter, r *http.Request) {
		k.serve(w, r, "/api/v1/search")
	})
	mux.HandleFunc("POST /api/v1/extract", func(w http.ResponseWriter, r *http.Request) {
		k.serve(w, r, "/api/v1/extract")
	})
	return mux
}

const (
	mockKagiSearchPath  = "/api/v1/search"
	mockKagiExtractPath = "/api/v1/extract"
)

func (k *Kagi) serve(w http.ResponseWriter, r *http.Request, path string) {
	body := readAll(r)
	authorization := r.Header.Get("Authorization")
	k.mu.Lock()
	k.requests++
	k.byPath[path]++
	k.lastBody[path] = append([]byte(nil), body...)
	k.lastAuth[path] = authorization
	status := k.status
	k.mu.Unlock()

	if status != http.StatusOK {
		writeMockKagiError(w, status, "upstream.mock_status")
		return
	}
	token := strings.TrimSpace(strings.TrimPrefix(authorization, "Bearer "))
	if !strings.HasPrefix(authorization, "Bearer ") || token == "" {
		writeMockKagiError(w, http.StatusUnauthorized, "auth.missing")
		return
	}

	switch path {
	case mockKagiSearchPath:
		k.serveSearch(w, body)
	case mockKagiExtractPath:
		k.serveExtract(w, body)
	default:
		writeMockKagiError(w, http.StatusNotFound, "not_found")
	}
}

func (k *Kagi) serveSearch(w http.ResponseWriter, body []byte) {
	var request struct {
		Query    string `json:"query"`
		Workflow string `json:"workflow"`
		Format   string `json:"format"`
		Limit    int    `json:"limit"`
	}
	if err := json.Unmarshal(body, &request); err != nil || strings.TrimSpace(request.Query) == "" {
		writeMockKagiError(w, http.StatusBadRequest, "search.invalid_request")
		return
	}
	results := []map[string]string{
		{
			"url":     "https://example.com/",
			"title":   "Example Domain",
			"snippet": "Deterministic mock search result from the Cottage mock Kagi server.",
		},
		{
			"url":     "https://example.org/",
			"title":   "Example Organization",
			"snippet": "Second deterministic mock result for page opening tests.",
		},
	}
	limit := request.Limit
	if limit <= 0 || limit > len(results) {
		limit = len(results)
	}
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(http.StatusOK)
	_ = json.NewEncoder(w).Encode(map[string]any{
		"meta": map[string]any{"ms": 1},
		"data": map[string]any{"search": results[:limit]},
	})
}

func (k *Kagi) serveExtract(w http.ResponseWriter, body []byte) {
	var request struct {
		Pages []struct {
			URL string `json:"url"`
		} `json:"pages"`
		Format  string  `json:"format"`
		Timeout float64 `json:"timeout"`
	}
	if err := json.Unmarshal(body, &request); err != nil || len(request.Pages) == 0 || request.Pages[0].URL == "" {
		writeMockKagiError(w, http.StatusBadRequest, "extract.invalid_request")
		return
	}
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(http.StatusOK)
	_ = json.NewEncoder(w).Encode(map[string]any{
		"meta": map[string]any{"ms": 1},
		"data": []map[string]any{{
			"url":      request.Pages[0].URL,
			"markdown": "# Mock page\n\nDeterministic mock content from the Cottage mock Kagi server.",
		}},
	})
}

func writeMockKagiError(w http.ResponseWriter, status int, code string) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(map[string]any{
		"meta":   map[string]any{"ms": 1},
		"data":   nil,
		"errors": []map[string]any{{"code": code}},
	})
}
