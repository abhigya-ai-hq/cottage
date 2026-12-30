package gateway

import (
	"context"
	"errors"
	"log/slog"
	"net"
	"net/http"
	"time"
)

const defaultShutdownTimeout = 15 * time.Second

// Options configures Run.
type Options struct {
	Config          Config
	Listen          string
	MetricsListen   string
	Logger          *slog.Logger
	Metrics         *Metrics
	ShutdownTimeout time.Duration
	// Ready, when set, is called once both listeners are bound with their
	// actual addresses. It is intended for tests.
	Ready func(gatewayAddr, metricsAddr string)
}

// Run starts the HTTP and metrics servers and serves until ctx is canceled or
// a listener fails. On cancellation it shuts both servers down with a bounded
// deadline so in-flight responses, including streams, can finish.
func Run(ctx context.Context, options Options) error {
	logger := options.Logger
	if logger == nil {
		logger = slog.New(slog.DiscardHandler)
	}
	metrics := options.Metrics
	if metrics == nil {
		metrics = NewMetrics()
	}
	config := options.Config
	if config.Logger == nil {
		config.Logger = logger
	}
	if config.Metrics == nil {
		config.Metrics = metrics
	}
	if config.CoreURL == nil {
		return errors.New("core url is required")
	}
	server, err := New(config)
	if err != nil {
		return err
	}
	timeout := options.ShutdownTimeout
	if timeout <= 0 {
		timeout = defaultShutdownTimeout
	}

	metricsListener, err := net.Listen("tcp", options.MetricsListen)
	if err != nil {
		return err
	}
	gatewayListener, err := net.Listen("tcp", options.Listen)
	if err != nil {
		_ = metricsListener.Close()
		return err
	}

	metricsServer := &http.Server{
		Handler:           metrics.Handler(),
		ReadHeaderTimeout: 5 * time.Second,
		ReadTimeout:       10 * time.Second,
		WriteTimeout:      10 * time.Second,
		IdleTimeout:       60 * time.Second,
	}
	httpServer := &http.Server{
		Handler:           server.Handler(),
		ReadHeaderTimeout: 10 * time.Second,
		// A request body can be up to 32 MiB; allow slow clients to finish
		// uploading while ReadHeaderTimeout bounds header stalls.
		ReadTimeout: 5 * time.Minute,
		// No outer write deadline: sealed responses can stream for a long time.
		WriteTimeout:   0,
		IdleTimeout:    120 * time.Second,
		MaxHeaderBytes: 64 << 10,
	}

	serveErrors := make(chan error, 2)
	serve := func(srv *http.Server, listener net.Listener) {
		if err := srv.Serve(listener); err != nil && !errors.Is(err, http.ErrServerClosed) {
			serveErrors <- err
			return
		}
		serveErrors <- nil
	}
	logger.Info("metrics_started", "listen", metricsListener.Addr().String())
	logger.Info("gateway_started", "listen", gatewayListener.Addr().String(), "core", config.CoreURL.String())
	if options.Ready != nil {
		options.Ready(gatewayListener.Addr().String(), metricsListener.Addr().String())
	}
	go serve(metricsServer, metricsListener)
	go serve(httpServer, gatewayListener)

	var serveErr error
	select {
	case serveErr = <-serveErrors:
		if serveErr != nil {
			logger.Error("gateway_failed", "error", serveErr.Error())
		}
	case <-ctx.Done():
		logger.Info("gateway_stopping")
	}

	shutdownCtx, cancel := context.WithTimeout(context.Background(), timeout)
	defer cancel()
	gatewayErr := shutdownServer(shutdownCtx, httpServer)
	metricsErr := shutdownServer(shutdownCtx, metricsServer)
	if gatewayErr == nil {
		logger.Info("gateway_stopped")
	} else {
		logger.Warn("gateway_stopped", "error", gatewayErr.Error())
	}
	if metricsErr == nil {
		logger.Info("metrics_stopped")
	} else {
		logger.Warn("metrics_stopped", "error", metricsErr.Error())
	}
	if serveErr != nil {
		return serveErr
	}
	return errors.Join(gatewayErr, metricsErr)
}

func shutdownServer(ctx context.Context, server *http.Server) error {
	err := server.Shutdown(ctx)
	if err != nil {
		_ = server.Close()
	}
	return err
}
