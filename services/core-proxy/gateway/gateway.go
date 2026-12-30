// Package gateway is the untrusted edge in front of the core.
//
// It forwards sealed bytes unchanged, bounds request size, rate limits per
// peer, and exports metrics. It never inspects, logs, or rewrites a body.
package gateway

import (
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"mime"
	"net"
	"net/http"
	"net/http/httputil"
	"net/netip"
	"net/url"
	"strings"
	"sync"
	"time"
)

// Config is everything the gateway needs.
type Config struct {
	// CoreURL is the core origin, for example http://127.0.0.1:8080.
	CoreURL *url.URL
	// MaxBodyBytes bounds a request body. Zero uses 32 MiB.
	MaxBodyBytes int64
	// RatePerSecond is the per-peer request rate. Zero uses 50.
	RatePerSecond float64
	// RateBurst is the per-peer burst. Zero uses 100.
	RateBurst int
	// AllowedOrigins is an exact-match CORS origin allowlist. Empty sends no
	// CORS headers.
	AllowedOrigins []string
	// TrustedProxies is the list of proxy IPs or CIDRs whose X-Forwarded-For
	// entries may name the client. Empty trusts only the TCP peer.
	TrustedProxies []string
	// Logger receives one line per forwarded request. Nil discards.
	Logger *slog.Logger
	// Metrics is the collector set. Nil creates one.
	Metrics *Metrics
	// MaxConcurrentRequests caps in-flight proxied requests across all peers.
	// Zero uses 256. Negative is rejected by New.
	MaxConcurrentRequests int
	// MaxActiveStreams caps concurrent streaming responses across all peers.
	// Zero uses 64. Negative is rejected by New.
	MaxActiveStreams int
}

// Gateway is the reverse proxy.
type Gateway struct {
	proxy      *httputil.ReverseProxy
	limiter    *limiter
	metrics    *Metrics
	logger     *slog.Logger
	body       int64
	origins    map[string]struct{}
	trusted    []netip.Prefix
	concurrent chan struct{}
	streams    chan struct{}
}

const (
	defaultMaxConcurrentRequests = 256
	defaultMaxActiveStreams      = 64
	// sealedFramesContentType is the core's framed response type. Every sealed
	// response is a stream of frames, including non-streaming upstream bodies.
	sealedFramesContentType = "application/x-confide-frames"
	streamEventContentType  = "text/event-stream"
)

var errStreamLimit = errors.New("active stream limit reached")

// New validates the configuration and builds the gateway.
func New(config Config) (*Gateway, error) {
	if config.CoreURL == nil {
		return nil, errors.New("core url is required")
	}
	if config.CoreURL.Scheme != "http" && config.CoreURL.Scheme != "https" {
		return nil, errors.New("core url must be http or https")
	}
	if config.CoreURL.Host == "" {
		return nil, errors.New("core url must have a host")
	}
	logger := config.Logger
	if logger == nil {
		logger = slog.New(slog.DiscardHandler)
	}
	metrics := config.Metrics
	if metrics == nil {
		metrics = NewMetrics()
	}
	maxBody := config.MaxBodyBytes
	if maxBody <= 0 {
		maxBody = 32 << 20
	}
	rateLimit := config.RatePerSecond
	if rateLimit <= 0 {
		rateLimit = 50
	}
	burst := config.RateBurst
	if burst <= 0 {
		burst = 100
	}
	origins := make(map[string]struct{}, len(config.AllowedOrigins))
	for _, origin := range config.AllowedOrigins {
		trimmed := strings.TrimSpace(origin)
		if trimmed != "" {
			origins[trimmed] = struct{}{}
		}
	}
	trusted, err := parseTrustedProxies(config.TrustedProxies)
	if err != nil {
		return nil, err
	}
	maxConcurrent := config.MaxConcurrentRequests
	if maxConcurrent < 0 {
		return nil, errors.New("max concurrent requests must not be negative")
	}
	if maxConcurrent == 0 {
		maxConcurrent = defaultMaxConcurrentRequests
	}
	maxStreams := config.MaxActiveStreams
	if maxStreams < 0 {
		return nil, errors.New("max active streams must not be negative")
	}
	if maxStreams == 0 {
		maxStreams = defaultMaxActiveStreams
	}
	gateway := &Gateway{
		limiter:    newLimiter(rateLimit, burst),
		metrics:    metrics,
		logger:     logger,
		body:       maxBody,
		origins:    origins,
		trusted:    trusted,
		concurrent: make(chan struct{}, maxConcurrent),
		streams:    make(chan struct{}, maxStreams),
	}

	target := config.CoreURL
	proxy := &httputil.ReverseProxy{
		Rewrite: func(request *httputil.ProxyRequest) {
			request.SetURL(target)
			request.Out.Host = target.Host
			// The gateway forwards sealed bytes; it must not add or drop a
			// credential on the way through.
			request.Out.Header.Del("X-Forwarded-For")
			request.Out.Header.Del("X-Forwarded-Host")
		},
		FlushInterval: -1,
		Transport: &http.Transport{
			Proxy:                 http.ProxyFromEnvironment,
			MaxIdleConns:          64,
			MaxIdleConnsPerHost:   32,
			IdleConnTimeout:       90 * time.Second,
			ResponseHeaderTimeout: 120 * time.Second,
			ExpectContinueTimeout: 5 * time.Second,
		},
		ModifyResponse: func(response *http.Response) error {
			if !isStreamingResponse(response) {
				return nil
			}
			if !tryAcquire(gateway.streams) {
				gateway.metrics.streamLimited.Inc()
				return errStreamLimit
			}
			response.Body = &releasingBody{
				ReadCloser: response.Body,
				release: func() {
					<-gateway.streams
				},
			}
			return nil
		},
		ErrorHandler: func(w http.ResponseWriter, r *http.Request, err error) {
			var tooLarge *http.MaxBytesError
			if errors.As(err, &tooLarge) {
				writeError(w, http.StatusRequestEntityTooLarge, "payload_too_large", "request body is too large")
				return
			}
			if errors.Is(err, errStreamLimit) {
				w.Header().Set("Retry-After", "1")
				writeError(w, http.StatusServiceUnavailable, "stream_limited", "too many active streams")
				return
			}
			writeError(w, http.StatusBadGateway, "upstream_unavailable", "the core could not be reached")
		},
	}
	gateway.proxy = proxy
	return gateway, nil
}

func tryAcquire(semaphore chan struct{}) bool {
	select {
	case semaphore <- struct{}{}:
		return true
	default:
		return false
	}
}

// releasingBody releases a stream permit exactly once when the response body
// closes, including on client disconnect, context cancellation, or upstream
// copy errors.
type releasingBody struct {
	io.ReadCloser
	once    sync.Once
	release func()
}

func (b *releasingBody) Close() error {
	err := b.ReadCloser.Close()
	b.once.Do(b.release)
	return err
}

// isStreamingResponse reports whether a proxied response is a long-lived
// stream. The core seals every response as application/x-confide-frames and
// flushes frames incrementally; plain SSE upstream responses are also treated
// as streams. Ordinary JSON, attestation, and binary responses pass through
// without taking a stream permit.
func isStreamingResponse(response *http.Response) bool {
	if response == nil {
		return false
	}
	contentType := response.Header.Get("Content-Type")
	mediaType, _, err := mime.ParseMediaType(contentType)
	if err != nil {
		mediaType = strings.ToLower(strings.TrimSpace(strings.Split(contentType, ";")[0]))
	}
	if mediaType == streamEventContentType || mediaType == sealedFramesContentType {
		return true
	}
	if mediaType == "" && response.Request != nil &&
		strings.Contains(strings.ToLower(response.Request.Header.Get("Accept")), streamEventContentType) {
		return true
	}
	return false
}

// Handler returns the CORS, routed, limited, instrumented handler.
func (g *Gateway) Handler() http.Handler {
	return g.instrument(g.cors(g.limit(http.HandlerFunc(g.route))))
}

var (
	preflightMethods = map[string]string{
		"/attestation": "GET, HEAD, OPTIONS",
	}
	defaultPreflightMethods = "GET, POST, OPTIONS"
	allowedRequestHeaders   = "Authorization, Content-Type, Accept, X-Confide-Session, X-Confide-Enc"
	exposedResponseHeaders  = "Retry-After, X-Tinfoil-Usage-Metrics"
	corsMaxAge              = "600"
)

func isV1Path(path string) bool {
	return strings.HasPrefix(path, "/v1/")
}

func (g *Gateway) cors(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Add("Vary", "Origin")
		origin := r.Header.Get("Origin")
		// A CORS preflight always carries an Origin header. A plain OPTIONS
		// without one is not a preflight and routes normally.
		preflight := origin != "" && r.Method == http.MethodOptions &&
			(r.URL.Path == "/attestation" || isV1Path(r.URL.Path))
		if preflight {
			methods := defaultPreflightMethods
			if pathMethods, ok := preflightMethods[r.URL.Path]; ok {
				methods = pathMethods
			}
			if _, allowed := g.origins[origin]; !allowed {
				writeError(w, http.StatusForbidden, "origin_not_allowed", "origin is not allowed")
				return
			}
			w.Header().Set("Access-Control-Allow-Origin", origin)
			w.Header().Set("Access-Control-Allow-Methods", methods)
			w.Header().Set("Access-Control-Allow-Headers", allowedRequestHeaders)
			w.Header().Set("Access-Control-Max-Age", corsMaxAge)
			w.WriteHeader(http.StatusNoContent)
			return
		}
		if origin != "" {
			if _, allowed := g.origins[origin]; allowed {
				w.Header().Set("Access-Control-Allow-Origin", origin)
				w.Header().Set("Access-Control-Expose-Headers", exposedResponseHeaders)
			}
		}
		next.ServeHTTP(w, r)
	})
}

func (g *Gateway) route(w http.ResponseWriter, r *http.Request) {
	switch {
	case r.URL.Path == "/attestation":
		if r.Method != http.MethodGet && r.Method != http.MethodHead {
			w.Header().Set("Allow", "GET, HEAD")
			writeError(w, http.StatusMethodNotAllowed, "method_not_allowed", "attestation is read-only")
			return
		}
		g.forward(w, r)
	case strings.HasPrefix(r.URL.Path, "/v1/"):
		g.forward(w, r)
	case r.URL.Path == "/healthz":
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("Cache-Control", "no-store")
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(`{"status":"ok"}`))
	default:
		writeError(w, http.StatusNotFound, "not_found", "unknown path")
	}
}

type statusRecorder struct {
	http.ResponseWriter
	status int
	bytes  int64
}

func (r *statusRecorder) WriteHeader(status int) {
	if r.status == 0 {
		r.status = status
	}
	r.ResponseWriter.WriteHeader(status)
}

func (r *statusRecorder) Write(data []byte) (int, error) {
	if r.status == 0 {
		r.status = http.StatusOK
	}
	written, err := r.ResponseWriter.Write(data)
	r.bytes += int64(written)
	return written, err
}

// Flush keeps server-sent event streaming intact through the recorder.
func (r *statusRecorder) Flush() {
	if flusher, ok := r.ResponseWriter.(http.Flusher); ok {
		if r.status == 0 {
			r.status = http.StatusOK
		}
		flusher.Flush()
	}
}

// Unwrap lets http.ResponseController reach the underlying writer.
func (r *statusRecorder) Unwrap() http.ResponseWriter {
	return r.ResponseWriter
}

func (g *Gateway) instrument(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		started := time.Now()
		route := routeLabel(r.Method, r.URL.Path)
		recorder := &statusRecorder{ResponseWriter: w}
		defer func() {
			if recovered := recover(); recovered != nil {
				g.logger.Error("panic", "route", route)
				if recorder.status == 0 {
					writeError(recorder, http.StatusInternalServerError, "internal", "the gateway failed")
				}
			}
			status := recorder.status
			if status == 0 {
				status = http.StatusOK
			}
			g.metrics.observe(route, r.Method, status, time.Since(started), recorder.bytes)
			g.logger.Info("request",
				"route", route,
				"method", r.Method,
				"status", status,
				"duration_ms", time.Since(started).Milliseconds(),
				"bytes", recorder.bytes,
			)
		}()
		next.ServeHTTP(recorder, r)
	})
}

// forward admits a proxied request under the global in-flight cap, then
// hands it to the reverse proxy. The permit is always released, including on
// panics, upstream failures, and early disconnects.
func (g *Gateway) forward(w http.ResponseWriter, r *http.Request) {
	if !tryAcquire(g.concurrent) {
		g.metrics.concurrencyLimited.Inc()
		w.Header().Set("Retry-After", "1")
		writeError(w, http.StatusServiceUnavailable, "concurrency_limited", "too many concurrent requests")
		return
	}
	defer func() { <-g.concurrent }()
	g.proxy.ServeHTTP(w, r)
}

func (g *Gateway) limit(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		peer := peerOf(r, g.trusted)
		if !g.limiter.allow(peer) {
			g.metrics.rateLimited.Inc()
			writeError(w, http.StatusTooManyRequests, "rate_limited", "too many requests")
			return
		}
		if r.Body != nil {
			r.Body = http.MaxBytesReader(w, r.Body, g.body)
		}
		next.ServeHTTP(w, r)
	})
}

func routeLabel(method, path string) string {
	switch {
	case path == "/attestation":
		return "attestation"
	case path == "/healthz":
		return "healthz"
	case method == http.MethodPost && path == "/v1/models":
		return "models"
	case method == http.MethodPost && path == "/v1/audio/speech":
		return "speech"
	case method == http.MethodPost && path == "/v1/chat/completions":
		return "chat"
	case method == http.MethodPost && path == "/v1/tools/web/search":
		return "web_search"
	case method == http.MethodPost && path == "/v1/tools/web/open":
		return "web_open"
	default:
		return "other"
	}
}

func parseTrustedProxies(entries []string) ([]netip.Prefix, error) {
	prefixes := make([]netip.Prefix, 0, len(entries))
	for _, entry := range entries {
		trimmed := strings.TrimSpace(entry)
		if trimmed == "" {
			continue
		}
		if prefix, err := netip.ParsePrefix(trimmed); err == nil {
			prefixes = append(prefixes, prefix.Masked())
			continue
		}
		address, err := netip.ParseAddr(trimmed)
		if err != nil {
			return nil, errors.New("invalid trusted proxy: " + trimmed)
		}
		address = address.Unmap()
		prefixes = append(prefixes, netip.PrefixFrom(address, address.BitLen()))
	}
	return prefixes, nil
}

func isTrusted(addr netip.Addr, trusted []netip.Prefix) bool {
	for _, prefix := range trusted {
		if prefix.Contains(addr) {
			return true
		}
	}
	return false
}

func peerOf(r *http.Request, trusted []netip.Prefix) string {
	host, _, err := net.SplitHostPort(r.RemoteAddr)
	if err != nil {
		host = r.RemoteAddr
	}
	tcpPeer := strings.Trim(host, "[]")
	peerAddr, err := netip.ParseAddr(tcpPeer)
	if err != nil {
		// Unknown peer format: keep the raw value and never trust XFF.
		if host == "" {
			return r.RemoteAddr
		}
		return host
	}
	peerAddr = peerAddr.Unmap()
	if len(trusted) == 0 || !isTrusted(peerAddr, trusted) {
		// A forwarded-for header from an untrusted peer is client controlled
		// and would let a caller pick its own bucket.
		return peerAddr.String()
	}
	values := r.Header.Values("X-Forwarded-For")
	entries := make([]string, 0, len(values))
	for _, value := range values {
		for _, part := range strings.Split(value, ",") {
			entries = append(entries, strings.TrimSpace(part))
		}
	}
	for index := len(entries) - 1; index >= 0; index-- {
		entry := entries[index]
		if entry == "" {
			continue
		}
		addr, err := netip.ParseAddr(entry)
		if err != nil {
			// A malformed hop makes the chain untrustworthy; fall back to the
			// TCP peer instead of guessing.
			return peerAddr.String()
		}
		addr = addr.Unmap()
		if isTrusted(addr, trusted) {
			continue
		}
		return addr.String()
	}
	return peerAddr.String()
}

func writeError(w http.ResponseWriter, status int, code, message string) {
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(map[string]any{
		"error": map[string]string{"code": code, "message": message},
	})
}
