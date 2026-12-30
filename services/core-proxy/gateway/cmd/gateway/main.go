// Command gateway is the untrusted edge in front of the core proxy.
//
// It forwards sealed bytes, bounds request size, and rate limits per peer. It
// has no key material and cannot read a request or a response.
package main

import (
	"context"
	"log/slog"
	"net/url"
	"os"
	"os/signal"
	"strconv"
	"strings"
	"syscall"

	"cottage.ai/core-proxy/gateway"
)

func main() {
	if healthcheckRequested(os.Args[1:]) {
		os.Exit(runHealthcheck("COTTAGE_LISTEN", "127.0.0.1:8088"))
	}
	logger := slog.New(slog.NewJSONHandler(os.Stderr, nil))
	coreURL, err := url.Parse(envOr("CORE_URL", "http://127.0.0.1:8080"))
	if err != nil {
		logger.Error("startup_failed", "error", err.Error())
		os.Exit(1)
	}
	metrics := gateway.NewMetrics()
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	err = gateway.Run(ctx, gateway.Options{
		Config: gateway.Config{
			CoreURL:        coreURL,
			MaxBodyBytes:   32 << 20,
			RatePerSecond:  floatEnv("COTTAGE_RATE_PER_SECOND", 50),
			RateBurst:      int(floatEnv("COTTAGE_RATE_BURST", 100)),
			AllowedOrigins: listEnv("COTTAGE_ALLOWED_ORIGINS"),
			TrustedProxies: listEnv("COTTAGE_TRUSTED_PROXIES"),
			Logger:         logger,
			Metrics:        metrics,
		},
		Listen:        envOr("COTTAGE_LISTEN", "127.0.0.1:8088"),
		MetricsListen: envOr("COTTAGE_METRICS_LISTEN", "127.0.0.1:9090"),
		Logger:        logger,
		Metrics:       metrics,
	})
	if err != nil {
		logger.Error("gateway_stopped", "error", err.Error())
		os.Exit(1)
	}
}

func envOr(name, fallback string) string {
	if value := os.Getenv(name); value != "" {
		return value
	}
	return fallback
}

func floatEnv(name string, fallback float64) float64 {
	value := os.Getenv(name)
	if value == "" {
		return fallback
	}
	parsed, err := strconv.ParseFloat(value, 64)
	if err != nil || parsed <= 0 {
		return fallback
	}
	return parsed
}

func listEnv(name string) []string {
	value := os.Getenv(name)
	if value == "" {
		return nil
	}
	items := make([]string, 0, strings.Count(value, ",")+1)
	for _, item := range strings.Split(value, ",") {
		trimmed := strings.TrimSpace(item)
		if trimmed != "" {
			items = append(items, trimmed)
		}
	}
	return items
}
