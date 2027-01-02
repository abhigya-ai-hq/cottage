// Command core serves the Cottage core proxy.
//
// The build tag selects the mode: the default dev build signs dev attestation
// documents, `-tags nitro` uses the Nitro Security Module, and `-tags off`
// serves no document for local tests. There is no runtime mode switch.
package main

import (
	"crypto/ed25519"
	"crypto/rand"
	"errors"
	"log/slog"
	"net"
	"net/http"
	"os"
	"os/signal"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"

	"cottage.ai/core-proxy/core"
)

func main() {
	if healthcheckRequested(os.Args[1:]) {
		os.Exit(runHealthcheck("COTTAGE_LISTEN", "127.0.0.1:8080"))
	}
	logger := slog.New(slog.NewJSONHandler(os.Stderr, &slog.HandlerOptions{Level: level()}))
	if err := run(logger); err != nil {
		logger.Error("startup_failed", "error", err.Error())
		os.Exit(1)
	}
}

func level() slog.Level {
	if os.Getenv("COTTAGE_LOG_DEBUG") == "1" {
		return slog.LevelDebug
	}
	return slog.LevelInfo
}

func run(logger *slog.Logger) error {
	entitlementKey, err := decodeKeyEnv("COTTAGE_ENTITLEMENT_PUBLIC_KEY", ed25519.PublicKeySize)
	if err != nil {
		return err
	}
	sessionID := make([]byte, core.SessionIDLen)
	if _, err := rand.Read(sessionID); err != nil {
		return err
	}
	sessionKey, err := bootSessionKey()
	if err != nil {
		return err
	}
	attestor, err := bootAttestor()
	if err != nil {
		return err
	}
	upstream, err := bootUpstream()
	if err != nil {
		return err
	}
	web, err := bootWeb()
	if err != nil {
		return err
	}
	usageSink, err := bootUsageSink()
	if err != nil {
		return err
	}
	server, err := core.New(core.Config{
		SessionPrivateKey:    sessionKey,
		SessionID:            sessionID,
		Attestor:             attestor,
		Upstream:             upstream,
		Web:                  web,
		UsageSink:            usageSink,
		EntitlementPublicKey: ed25519.PublicKey(entitlementKey),
		Logger:               logger,
		ReleaseBundlePath:    os.Getenv("COTTAGE_RELEASE_BUNDLE_PATH"),
	})
	if err != nil {
		return err
	}

	address := envOr("COTTAGE_LISTEN", "127.0.0.1:8080")
	listener, err := net.Listen("tcp", address)
	if err != nil {
		return err
	}
	defer listener.Close()
	metricsAddress := envOr("COTTAGE_METRICS_LISTEN", "127.0.0.1:9091")
	metricsListener, err := net.Listen("tcp", metricsAddress)
	if err != nil {
		return err
	}
	defer metricsListener.Close()
	httpServer := &http.Server{
		Addr:              address,
		Handler:           server.Handler(),
		ReadHeaderTimeout: 10 * time.Second,
		ReadTimeout:       60 * time.Second,
		WriteTimeout:      10 * time.Minute,
		IdleTimeout:       120 * time.Second,
		MaxHeaderBytes:    64 << 10,
	}
	metricsServer := &http.Server{
		Addr:              metricsAddress,
		Handler:           server.MetricsHandler(),
		ReadHeaderTimeout: 5 * time.Second,
		ReadTimeout:       10 * time.Second,
		WriteTimeout:      10 * time.Second,
	}

	stop := make(chan os.Signal, 1)
	signal.Notify(stop, syscall.SIGINT, syscall.SIGTERM)
	defer signal.Stop(stop)
	shutdown := make(chan struct{})
	go func() {
		select {
		case <-stop:
			_ = metricsServer.Close()
			_ = httpServer.Close()
		case <-shutdown:
		}
	}()

	var metricsDone sync.WaitGroup
	metricsDone.Add(1)
	go func() {
		defer metricsDone.Done()
		logger.Info("metrics_started", "listen", metricsListener.Addr().String())
		if err := metricsServer.Serve(metricsListener); err != nil && !errors.Is(err, http.ErrServerClosed) {
			logger.Warn("metrics_stopped", "error", err.Error())
		}
	}()

	logger.Info("core_started", "mode", server.Mode(), "listen", listener.Addr().String())
	serveErr := httpServer.Serve(listener)
	close(shutdown)
	_ = metricsServer.Close()
	metricsDone.Wait()
	if serveErr != nil && !errors.Is(serveErr, http.ErrServerClosed) {
		return serveErr
	}
	return nil
}

// bootUsageSink builds the public usage sink. By default an unset
// CORE_PROXY_USAGE_SINK_URL and unset token leave metering disabled; setting
// the URL requires a token, setting the token without the URL fails, and an
// invalid combination fails startup. When CORE_PROXY_USAGE_SINK_REQUIRED is
// true, missing URL or token fails startup instead of leaving metering
// disabled. Required mode is intended for deployments where every request must
// be admitted by a usage sink; local and test runs leave it false.
func bootUsageSink() (core.UsageSink, error) {
	required := false
	if raw := strings.TrimSpace(os.Getenv("CORE_PROXY_USAGE_SINK_REQUIRED")); raw != "" {
		parsed, err := strconv.ParseBool(raw)
		if err != nil {
			return nil, errors.New("CORE_PROXY_USAGE_SINK_REQUIRED must be a boolean")
		}
		required = parsed
	}
	baseURL := os.Getenv("CORE_PROXY_USAGE_SINK_URL")
	token, err := secretValue("CORE_PROXY_USAGE_SINK_TOKEN")
	if err != nil {
		return nil, err
	}
	if baseURL == "" {
		if token != "" {
			return nil, errors.New("CORE_PROXY_USAGE_SINK_URL is required when CORE_PROXY_USAGE_SINK_TOKEN is set")
		}
		if required {
			return nil, errors.New("CORE_PROXY_USAGE_SINK_URL and CORE_PROXY_USAGE_SINK_TOKEN are required when CORE_PROXY_USAGE_SINK_REQUIRED is true")
		}
		return nil, nil
	}
	if token == "" {
		return nil, errors.New("CORE_PROXY_USAGE_SINK_TOKEN is required when CORE_PROXY_USAGE_SINK_URL is set")
	}
	sink, err := core.NewHTTPUsageSink(baseURL, token, nil)
	if err != nil {
		return nil, err
	}
	return sink, nil
}

func decodeKeyEnv(name string, size int) ([]byte, error) {
	value, err := secretValue(name)
	if err != nil {
		return nil, err
	}
	if value == "" {
		return nil, errors.New(name + " is required")
	}
	return core.DecodeKey(value, size)
}

// secretValue reads a secret from NAME or from the file named by NAME_FILE.
// Setting both is an error. A file is read whole and stripped of trailing or
// leading whitespace; an empty file is rejected. Missing secrets return "".
func secretValue(name string) (string, error) {
	direct := os.Getenv(name)
	file := os.Getenv(name + "_FILE")
	if direct != "" && file != "" {
		return "", errors.New(name + " and " + name + "_FILE are both set")
	}
	if direct != "" {
		return direct, nil
	}
	if file == "" {
		return "", nil
	}
	data, err := os.ReadFile(file)
	if err != nil {
		return "", errors.New(name + "_FILE could not be read")
	}
	value := strings.TrimSpace(string(data))
	if value == "" {
		return "", errors.New(name + "_FILE is empty")
	}
	return value, nil
}

func envOr(name, fallback string) string {
	if value := os.Getenv(name); value != "" {
		return value
	}
	return fallback
}
