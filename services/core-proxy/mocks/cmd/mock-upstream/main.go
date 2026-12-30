package main

// Command mock-upstream is a deterministic OpenAI-compatible server for the
// active chat, models, and speech routes.
//
// It answers chat with fixed SSE or JSON, models with a fixed catalog, and
// speech with fixed WAV bytes. It records exact request bytes and headers per
// route and exposes /stats, /stats/body, /stats/headers, /config, and /reset
// so tests can prove byte equality, upstream hints, custom statuses, and that
// a denied request never arrived.
import (
	"flag"
	"log/slog"
	"net"
	"net/http"
	"os"
	"time"

	"cottage.ai/core-proxy/mocks"
)

func main() {
	listen := flag.String("listen", "127.0.0.1:0", "address to listen on")
	flag.Parse()
	logger := slog.New(slog.NewJSONHandler(os.Stderr, nil))

	upstream := mocks.NewUpstream()
	listener, err := net.Listen("tcp", *listen)
	if err != nil {
		logger.Error("listen_failed", "error", err.Error())
		os.Exit(1)
	}
	server := &http.Server{
		Handler:           upstream.Handler(),
		ReadHeaderTimeout: 10 * time.Second,
		ReadTimeout:       60 * time.Second,
		WriteTimeout:      10 * time.Minute,
	}
	logger.Info("mock_upstream_started", "listen", listener.Addr().String())
	if err := server.Serve(listener); err != nil {
		logger.Error("mock_upstream_stopped", "error", err.Error())
		os.Exit(1)
	}
}
