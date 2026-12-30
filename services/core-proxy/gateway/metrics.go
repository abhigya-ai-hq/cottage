package gateway

import (
	"net/http"
	"strconv"
	"time"

	"github.com/prometheus/client_golang/prometheus"
	"github.com/prometheus/client_golang/prometheus/promhttp"
)

// Metrics is the gateway's Prometheus collector set.
//
// Labels are the route bucket, method, and numeric status code. There is no
// label that can carry user content: no path, no query, no header, no body.
type Metrics struct {
	registry           *prometheus.Registry
	requests           *prometheus.CounterVec
	durations          *prometheus.HistogramVec
	bytes              *prometheus.CounterVec
	rateLimited        prometheus.Counter
	concurrencyLimited prometheus.Counter
	streamLimited      prometheus.Counter
}

// NewMetrics builds and registers the collectors.
func NewMetrics() *Metrics {
	registry := prometheus.NewRegistry()
	metrics := &Metrics{
		registry: registry,
		requests: prometheus.NewCounterVec(prometheus.CounterOpts{
			Name: "confide_gateway_requests_total",
			Help: "Requests handled by the gateway.",
		}, []string{"route", "method", "status"}),
		durations: prometheus.NewHistogramVec(prometheus.HistogramOpts{
			Name:    "confide_gateway_request_duration_seconds",
			Help:    "Request duration in seconds.",
			Buckets: prometheus.DefBuckets,
		}, []string{"route"}),
		bytes: prometheus.NewCounterVec(prometheus.CounterOpts{
			Name: "confide_gateway_response_bytes_total",
			Help: "Response bytes written, by route.",
		}, []string{"route"}),
		rateLimited: prometheus.NewCounter(prometheus.CounterOpts{
			Name: "confide_gateway_rate_limited_total",
			Help: "Requests refused by the per-peer rate limiter.",
		}),
		concurrencyLimited: prometheus.NewCounter(prometheus.CounterOpts{
			Name: "confide_gateway_concurrency_limited_total",
			Help: "Requests refused by the global concurrent request cap.",
		}),
		streamLimited: prometheus.NewCounter(prometheus.CounterOpts{
			Name: "confide_gateway_stream_limited_total",
			Help: "Streaming responses refused by the global active stream cap.",
		}),
	}
	registry.MustRegister(metrics.requests, metrics.durations, metrics.bytes, metrics.rateLimited, metrics.concurrencyLimited, metrics.streamLimited)
	return metrics
}

func (m *Metrics) observe(route, method string, status int, duration time.Duration, bytes int64) {
	m.requests.WithLabelValues(route, method, strconv.Itoa(status)).Inc()
	m.durations.WithLabelValues(route).Observe(duration.Seconds())
	if bytes > 0 {
		m.bytes.WithLabelValues(route).Add(float64(bytes))
	}
}

// Handler serves the metrics endpoint. It is bound on its own listener, not on
// a route, so the public surface stays three paths.
func (m *Metrics) Handler() http.Handler {
	return promhttp.HandlerFor(m.registry, promhttp.HandlerOpts{})
}
