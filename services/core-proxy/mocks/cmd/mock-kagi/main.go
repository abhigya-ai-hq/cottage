package main

// Command mock-kagi is a deterministic Kagi API v1 double for local dev and
// tests. It serves POST /api/v1/search and POST /api/v1/extract and never logs
// API keys or request bodies.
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

	kagi := mocks.NewKagi()
	listener, err := net.Listen("tcp", *listen)
	if err != nil {
		logger.Error("listen_failed", "error", err.Error())
		os.Exit(1)
	}
	server := &http.Server{
		Handler:           kagi.Handler(),
		ReadHeaderTimeout: 10 * time.Second,
		ReadTimeout:       60 * time.Second,
		WriteTimeout:      10 * time.Minute,
	}
	logger.Info("mock_kagi_started", "listen", listener.Addr().String())
	if err := server.Serve(listener); err != nil {
		logger.Error("mock_kagi_stopped", "error", err.Error())
		os.Exit(1)
	}
}
