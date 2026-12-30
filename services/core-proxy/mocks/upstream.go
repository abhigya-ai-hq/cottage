package mocks

import (
	"encoding/json"
	"io"
	"net/http"
	"sync"
)

// Upstream is a deterministic OpenAI-compatible double for the active routes.
//
// It records the exact body and headers it received per route so a test can
// assert byte equality and per-route hints, and it counts calls so a test can
// assert that a denied request never reached the upstream.
type Upstream struct {
	mu           sync.Mutex
	requests     int
	records      []recordedRequest
	status       int
	chunks       []string
	retryAfter   string
	usageMetrics string
}

type recordedRequest struct {
	path    string
	body    []byte
	headers http.Header
}

// NewUpstream builds the mock with a default streaming body.
func NewUpstream(chunks ...string) *Upstream {
	if len(chunks) == 0 {
		chunks = []string{
			`data: {"id":"chatcmpl-1","object":"chat.completion.chunk","choices":[{"index":0,"delta":{"role":"assistant"}}]}`,
			`data: {"id":"chatcmpl-1","object":"chat.completion.chunk","choices":[{"index":0,"delta":{"content":"hello"}}]}`,
			`data: {"id":"chatcmpl-1","object":"chat.completion.chunk","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}`,
			"data: [DONE]",
		}
	}
	return &Upstream{status: http.StatusOK, chunks: chunks}
}

// SetStatus changes the status the mock answers with.
func (u *Upstream) SetStatus(status int) {
	u.mu.Lock()
	defer u.mu.Unlock()
	u.status = status
}

// SetRetryAfter sets the Retry-After response header; an empty value clears it.
func (u *Upstream) SetRetryAfter(value string) {
	u.mu.Lock()
	defer u.mu.Unlock()
	u.retryAfter = value
}

// SetUsageMetrics sets the X-Tinfoil-Usage-Metrics response header.
func (u *Upstream) SetUsageMetrics(value string) {
	u.mu.Lock()
	defer u.mu.Unlock()
	u.usageMetrics = value
}

// Requests reports how many proxy requests were received across all routes.
func (u *Upstream) Requests() int {
	u.mu.Lock()
	defer u.mu.Unlock()
	return u.requests
}

// RequestsOn reports how many requests were received on one path.
func (u *Upstream) RequestsOn(path string) int {
	u.mu.Lock()
	defer u.mu.Unlock()
	return len(u.recordsFor(path))
}

// LastBody returns the last body the mock received on any route.
func (u *Upstream) LastBody() []byte {
	u.mu.Lock()
	defer u.mu.Unlock()
	if len(u.records) == 0 {
		return nil
	}
	return append([]byte(nil), u.records[len(u.records)-1].body...)
}

// LastBodyOn returns the last body the mock received on one path.
func (u *Upstream) LastBodyOn(path string) []byte {
	u.mu.Lock()
	defer u.mu.Unlock()
	records := u.recordsFor(path)
	if len(records) == 0 {
		return nil
	}
	return append([]byte(nil), records[len(records)-1].body...)
}

// LastHeadersOn returns the last request headers the mock received on one path.
func (u *Upstream) LastHeadersOn(path string) http.Header {
	u.mu.Lock()
	defer u.mu.Unlock()
	records := u.recordsFor(path)
	if len(records) == 0 {
		return nil
	}
	return records[len(records)-1].headers.Clone()
}

// Reset clears the counters and the recorded requests.
func (u *Upstream) Reset() {
	u.mu.Lock()
	defer u.mu.Unlock()
	u.requests = 0
	u.records = nil
}

func (u *Upstream) recordsFor(path string) []recordedRequest {
	filtered := make([]recordedRequest, 0, len(u.records))
	for _, record := range u.records {
		if path == "" || record.path == path {
			filtered = append(filtered, record)
		}
	}
	return filtered
}

// Handler serves the mock: the three active routes, a stats view, config, and a reset hook.
func (u *Upstream) Handler() http.Handler {
	mux := http.NewServeMux()
	for _, path := range []string{"/v1/chat/completions", "/v1/models", "/v1/audio/speech"} {
		path := path
		mux.HandleFunc("POST "+path, func(w http.ResponseWriter, r *http.Request) {
			u.serve(w, r, path)
		})
	}
	mux.HandleFunc("POST /config", func(w http.ResponseWriter, r *http.Request) {
		var config struct {
			Status       *int    `json:"status"`
			RetryAfter   *string `json:"retry_after"`
			UsageMetrics *string `json:"usage_metrics"`
		}
		body := readAll(r)
		if len(body) > 0 {
			if err := json.Unmarshal(body, &config); err != nil {
				http.Error(w, "invalid config", http.StatusBadRequest)
				return
			}
		}
		u.mu.Lock()
		if config.Status != nil {
			u.status = *config.Status
		}
		if config.RetryAfter != nil {
			u.retryAfter = *config.RetryAfter
		}
		if config.UsageMetrics != nil {
			u.usageMetrics = *config.UsageMetrics
		}
		u.mu.Unlock()
		w.WriteHeader(http.StatusNoContent)
	})
	mux.HandleFunc("GET /stats", func(w http.ResponseWriter, r *http.Request) {
		u.mu.Lock()
		routes := map[string]int{
			"/v1/chat/completions": 0,
			"/v1/models":           0,
			"/v1/audio/speech":     0,
		}
		for _, record := range u.records {
			routes[record.path]++
		}
		stats := map[string]any{
			"requests":      u.requests,
			"last_body_len": lastLen(u.records),
			"status":        u.status,
			"retry_after":   u.retryAfter,
			"usage_metrics": u.usageMetrics,
			"routes":        routes,
		}
		u.mu.Unlock()
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(stats)
	})
	mux.HandleFunc("GET /stats/body", func(w http.ResponseWriter, r *http.Request) {
		path := r.URL.Query().Get("path")
		u.mu.Lock()
		records := u.recordsFor(path)
		var body []byte
		if len(records) > 0 {
			body = append([]byte(nil), records[len(records)-1].body...)
		}
		u.mu.Unlock()
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write(body)
	})
	mux.HandleFunc("GET /stats/headers", func(w http.ResponseWriter, r *http.Request) {
		path := r.URL.Query().Get("path")
		u.mu.Lock()
		records := u.recordsFor(path)
		headers := http.Header{}
		if len(records) > 0 {
			headers = records[len(records)-1].headers.Clone()
		}
		u.mu.Unlock()
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(headers)
	})
	mux.HandleFunc("POST /reset", func(w http.ResponseWriter, r *http.Request) {
		u.Reset()
		w.WriteHeader(http.StatusNoContent)
	})
	return mux
}

func (u *Upstream) serve(w http.ResponseWriter, r *http.Request, path string) {
	body := readAll(r)
	u.mu.Lock()
	u.requests++
	u.records = append(u.records, recordedRequest{
		path:    path,
		body:    body,
		headers: r.Header.Clone(),
	})
	status := u.status
	chunks := append([]string(nil), u.chunks...)
	retryAfter := u.retryAfter
	usageMetrics := u.usageMetrics
	u.mu.Unlock()

	if retryAfter != "" {
		w.Header().Set("Retry-After", retryAfter)
	}
	if usageMetrics != "" {
		w.Header().Set("X-Tinfoil-Usage-Metrics", usageMetrics)
	}
	if status != http.StatusOK {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(status)
		_, _ = w.Write([]byte(`{"error":{"message":"mock upstream error","type":"mock"}}`))
		return
	}
	switch path {
	case "/v1/chat/completions":
		if wantsStream(body) {
			w.Header().Set("Content-Type", "text/event-stream")
			w.Header().Set("Cache-Control", "no-store")
			w.WriteHeader(http.StatusOK)
			flusher, _ := w.(http.Flusher)
			for _, chunk := range chunks {
				if _, err := w.Write([]byte(chunk + "\n\n")); err != nil {
					return
				}
				if flusher != nil {
					flusher.Flush()
				}
			}
			return
		}
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(`{"id":"chatcmpl-1","object":"chat.completion","created":0,"model":"confide-core-v1","choices":[{"index":0,"message":{"role":"assistant","content":"hello"},"finish_reason":"stop"}]}`))
	case "/v1/models":
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(modelsCatalog))
	case "/v1/audio/speech":
		w.Header().Set("Content-Type", "audio/wav")
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write(speechWAV())
	}
}

const modelsCatalog = `{"object":"list","data":[{"id":"confide-core-v1","object":"model","created":0,"owned_by":"cottage","tinfoil_name":"confide-core-v1","description":"Cottage core chat model"},{"id":"voxtral-tts","object":"model","created":0,"owned_by":"cottage","tinfoil_name":"voxtral-tts","description":"Cloud speech synthesis"},{"id":"gpt-oss-120b","object":"model","created":0,"owned_by":"cottage","tinfoil_name":"gpt-oss-120b","description":"Open weight chat model"}]}`

func wantsStream(body []byte) bool {
	var request struct {
		Stream bool `json:"stream"`
	}
	if err := json.Unmarshal(body, &request); err != nil {
		return false
	}
	return request.Stream
}

func speechWAV() []byte {
	const (
		sampleRate    = 16000
		bitsPerSample = 16
		channels      = 1
		samples       = 800
	)
	dataLen := samples * channels * bitsPerSample / 8
	out := make([]byte, 44+dataLen)
	copy(out[0:4], "RIFF")
	putLE32(out[4:8], uint32(36+dataLen))
	copy(out[8:12], "WAVE")
	copy(out[12:16], "fmt ")
	putLE32(out[16:20], 16)
	putLE16(out[20:22], 1)
	putLE16(out[22:24], channels)
	putLE32(out[24:28], sampleRate)
	putLE32(out[28:32], sampleRate*channels*bitsPerSample/8)
	putLE16(out[32:34], channels*bitsPerSample/8)
	putLE16(out[34:36], bitsPerSample)
	copy(out[36:40], "data")
	putLE32(out[40:44], uint32(dataLen))
	// A quiet deterministic ramp so the body is binary, not all zero bytes.
	for i := 0; i < samples; i++ {
		value := int16(i%16 - 8)
		putLE16(out[44+i*2:46+i*2], uint16(value))
	}
	return out
}

func putLE16(dst []byte, value uint16) {
	dst[0] = byte(value)
	dst[1] = byte(value >> 8)
}

func putLE32(dst []byte, value uint32) {
	dst[0] = byte(value)
	dst[1] = byte(value >> 8)
	dst[2] = byte(value >> 16)
	dst[3] = byte(value >> 24)
}

func lastLen(records []recordedRequest) int {
	if len(records) == 0 {
		return 0
	}
	return len(records[len(records)-1].body)
}

func readAll(r *http.Request) []byte {
	defer r.Body.Close()
	body, err := io.ReadAll(io.LimitReader(r.Body, 1<<20))
	if err != nil {
		return body
	}
	return body
}
