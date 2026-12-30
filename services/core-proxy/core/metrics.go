package core

import (
	"net/http"
	"strconv"
	"time"

	"github.com/prometheus/client_golang/prometheus"
	"github.com/prometheus/client_golang/prometheus/promhttp"
)

// Route labels exported by the core. The set is fixed so a path, query
// string, or arbitrary value can never become a label.
const (
	metricRouteChat        = "chat"
	metricRouteModels      = "models"
	metricRouteSpeech      = "speech"
	metricRouteWebSearch   = "web_search"
	metricRouteWebOpen     = "web_open"
	metricRouteAttestation = "attestation"
	metricRouteHealthz     = "healthz"
	metricRouteOther       = "other"
)

// Outcome labels exported for a public request.
const (
	metricOutcomeOK             = "ok"
	metricOutcomeSealedError    = "sealed_error"
	metricOutcomeUpstreamNon2xx = "upstream_non_2xx"
	metricOutcomeStreamFailed   = "stream_failed"
	metricOutcomeHTTPError      = "http_error"
)

// Attestation outcome labels.
const (
	metricAttestationOK    = "ok"
	metricAttestationError = "error"
)

// Entitlement failure reasons. Each is a fixed token-free class.
const (
	entitlementReasonMissing      = "missing"
	entitlementReasonMalformed    = "malformed"
	entitlementReasonExpired      = "expired"
	entitlementReasonBadSignature = "bad_signature"
	entitlementReasonWrongScope   = "wrong_scope"
)

// Replay rejection reasons.
const (
	replayReasonRequestID = "request_id"
	replayReasonEnc       = "enc"
)

// Metrics is the core's Prometheus collector set.
//
// Every label is a fixed, low-cardinality value: route bucket, outcome bucket,
// numeric status, or a bounded reason. No label can carry a request id, token,
// subject, email, path, query, header, body, prompt, or error string.
type Metrics struct {
	registry            *prometheus.Registry
	requests            *prometheus.CounterVec
	requestDuration     *prometheus.HistogramVec
	requestsInFlight    prometheus.Gauge
	attestationRequests *prometheus.CounterVec
	entitlementFailures *prometheus.CounterVec
	replayRejections    *prometheus.CounterVec
	upstreamDuration    *prometheus.HistogramVec
	upstreamFailures    *prometheus.CounterVec
}

// NewMetrics builds and registers the collectors on a dedicated registry.
func NewMetrics() *Metrics {
	registry := prometheus.NewRegistry()
	metrics := &Metrics{
		registry: registry,
		requests: prometheus.NewCounterVec(prometheus.CounterOpts{
			Name: "cottage_core_requests_total",
			Help: "Public core requests, by route, outcome, and status.",
		}, []string{"route", "outcome", "status"}),
		requestDuration: prometheus.NewHistogramVec(prometheus.HistogramOpts{
			Name:    "cottage_core_request_duration_seconds",
			Help:    "Public core request duration in seconds, by route.",
			Buckets: prometheus.DefBuckets,
		}, []string{"route"}),
		requestsInFlight: prometheus.NewGauge(prometheus.GaugeOpts{
			Name: "cottage_core_requests_in_flight",
			Help: "Public core requests currently being handled.",
		}),
		attestationRequests: prometheus.NewCounterVec(prometheus.CounterOpts{
			Name: "cottage_core_attestation_requests_total",
			Help: "Attestation requests, by outcome.",
		}, []string{"outcome"}),
		entitlementFailures: prometheus.NewCounterVec(prometheus.CounterOpts{
			Name: "cottage_core_entitlement_failures_total",
			Help: "Entitlement token verification failures, by bounded reason.",
		}, []string{"reason"}),
		replayRejections: prometheus.NewCounterVec(prometheus.CounterOpts{
			Name: "cottage_core_replay_rejections_total",
			Help: "Replay rejections, by bounded reason.",
		}, []string{"reason"}),
		upstreamDuration: prometheus.NewHistogramVec(prometheus.HistogramOpts{
			Name:    "cottage_core_upstream_duration_seconds",
			Help:    "Upstream send duration in seconds, by route.",
			Buckets: prometheus.DefBuckets,
		}, []string{"route"}),
		upstreamFailures: prometheus.NewCounterVec(prometheus.CounterOpts{
			Name: "cottage_core_upstream_failures_total",
			Help: "Upstream send failures including non-2xx responses, by route.",
		}, []string{"route"}),
	}
	registry.MustRegister(
		metrics.requests,
		metrics.requestDuration,
		metrics.requestsInFlight,
		metrics.attestationRequests,
		metrics.entitlementFailures,
		metrics.replayRejections,
		metrics.upstreamDuration,
		metrics.upstreamFailures,
	)
	return metrics
}

// Handler serves the metrics endpoint. It belongs on its own listener, never
// on the public core handler.
func (m *Metrics) Handler() http.Handler {
	return promhttp.HandlerFor(m.registry, promhttp.HandlerOpts{})
}

func (m *Metrics) observeRequest(route, outcome string, status int, duration time.Duration) {
	if m == nil {
		return
	}
	m.requests.WithLabelValues(route, outcome, strconv.Itoa(status)).Inc()
	m.requestDuration.WithLabelValues(route).Observe(duration.Seconds())
}

func (m *Metrics) observeAttestation(outcome string) {
	if m == nil {
		return
	}
	m.attestationRequests.WithLabelValues(outcome).Inc()
}

func (m *Metrics) observeEntitlementFailure(reason string) {
	if m == nil {
		return
	}
	m.entitlementFailures.WithLabelValues(reason).Inc()
}

func (m *Metrics) observeReplayRejection(reason string) {
	if m == nil {
		return
	}
	m.replayRejections.WithLabelValues(reason).Inc()
}

func (m *Metrics) observeUpstream(route string, duration time.Duration, failed bool) {
	if m == nil {
		return
	}
	m.upstreamDuration.WithLabelValues(route).Observe(duration.Seconds())
	if failed {
		m.upstreamFailures.WithLabelValues(route).Inc()
	}
}

// metricRoute maps a public request path to one fixed route label.
func metricRoute(path string) string {
	switch path {
	case RouteChat.Path():
		return metricRouteChat
	case RouteModels.Path():
		return metricRouteModels
	case RouteSpeech.Path():
		return metricRouteSpeech
	case RouteWebSearch.Path():
		return metricRouteWebSearch
	case RouteWebOpen.Path():
		return metricRouteWebOpen
	case "/attestation":
		return metricRouteAttestation
	case "/healthz":
		return metricRouteHealthz
	default:
		return metricRouteOther
	}
}

// requestResult lets a handler override the outcome and result status that the
// instrumentation wrapper records. Sealed errors carry their sealed status,
// and upstream responses carry the upstream status, rather than the outer
// HTTP 200 of the sealed frame stream.
type requestResult struct {
	outcome string
	status  int
}

type resultWriter struct {
	http.ResponseWriter
	status int
	result *requestResult
}

func (w *resultWriter) setResult(outcome string, status int) {
	w.result.outcome = outcome
	w.result.status = status
}

func (w *resultWriter) WriteHeader(status int) {
	if w.status == 0 {
		w.status = status
	}
	w.ResponseWriter.WriteHeader(status)
}

func (w *resultWriter) Write(data []byte) (int, error) {
	if w.status == 0 {
		w.status = http.StatusOK
	}
	return w.ResponseWriter.Write(data)
}

// Flush keeps streaming responses working through the instrumentation wrapper.
func (w *resultWriter) Flush() {
	flusher, ok := w.ResponseWriter.(http.Flusher)
	if !ok {
		return
	}
	if w.status == 0 {
		w.status = http.StatusOK
	}
	flusher.Flush()
}

// Unwrap lets http.ResponseController reach the underlying writer.
func (w *resultWriter) Unwrap() http.ResponseWriter {
	return w.ResponseWriter
}

func setRequestResult(w http.ResponseWriter, outcome string, status int) {
	if setter, ok := w.(interface{ setResult(string, int) }); ok {
		setter.setResult(outcome, status)
	}
}

// instrument records every public request outcome and duration.
func (s *Server) instrument(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		route := metricRoute(r.URL.Path)
		result := &requestResult{}
		recorder := &resultWriter{ResponseWriter: w, result: result}
		started := time.Now()
		s.metrics.requestsInFlight.Inc()
		defer func() {
			s.metrics.requestsInFlight.Dec()
			outcome := result.outcome
			status := result.status
			if outcome == "" {
				status = recorder.status
				if status == 0 {
					status = http.StatusOK
				}
				if status >= http.StatusBadRequest {
					outcome = metricOutcomeHTTPError
				} else {
					outcome = metricOutcomeOK
				}
			}
			s.metrics.observeRequest(route, outcome, status, time.Since(started))
		}()
		next.ServeHTTP(recorder, r)
	})
}
