//go:build !nitro

package main

// Command mock-attestor serves dev attestation documents for a core that is not
// running.
//
// It is attestation only: it cannot decrypt a request. Use it to exercise the
// local proxy's verification paths offline, never as a substitute for the core.
import (
	"crypto/ed25519"
	"encoding/base64"
	"flag"
	"fmt"
	"log/slog"
	"net"
	"net/http"
	"os"
	"time"

	"cottage.ai/core-proxy/core"
	"cottage.ai/core-proxy/mocks"
)

func main() {
	listen := flag.String("listen", "127.0.0.1:0", "address to listen on")
	measurement := flag.String("measurement", "dev-measurement-v1", "measurement to report")
	flag.Parse()
	logger := slog.New(slog.NewJSONHandler(os.Stderr, nil))

	keys, err := mocks.KeyPairFromBase64(os.Getenv("COTTAGE_DEV_ROOT_PRIVATE_KEY"))
	if err != nil {
		fmt.Fprintf(os.Stderr, "mock-attestor: COTTAGE_DEV_ROOT_PRIVATE_KEY: %v\n", err)
		os.Exit(1)
	}
	sessionPublicKey, err := core.DecodeKey(os.Getenv("COTTAGE_SESSION_PUBLIC_KEY"), core.KeyLen)
	if err != nil {
		fmt.Fprintf(os.Stderr, "mock-attestor: COTTAGE_SESSION_PUBLIC_KEY: %v\n", err)
		os.Exit(1)
	}
	sessionID := make([]byte, core.SessionIDLen)
	copy(sessionID, "mock-attestor-id")

	handler := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		nonce, err := decodeNonce(r.URL.Query().Get("nonce"))
		if err != nil {
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusBadRequest)
			_, _ = w.Write([]byte(`{"error":{"code":"invalid_nonce","message":"nonce must be 32 base64url bytes"}}`))
			return
		}
		now := time.Now()
		payload := core.DevPayload{
			Version:          core.Version,
			Mode:             "dev",
			Nonce:            encodeURL(nonce),
			SessionID:        encodeURL(sessionID),
			SessionPublicKey: encodeURL(sessionPublicKey),
			Measurement:      *measurement,
			IssuedAt:         now.Unix(),
			ExpiresAt:        now.Add(300 * time.Second).Unix(),
		}
		document, err := core.SignDevDocument(ed25519.PrivateKey(keys.Private), payload)
		if err != nil {
			w.WriteHeader(http.StatusInternalServerError)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = fmt.Fprintf(w,
			`{"version":1,"mode":"dev","session_id":%q,"session_public_key":%q,"attestation_document":%q,"expires_at":%d}`,
			encodeURL(sessionID), encodeURL(sessionPublicKey), encodeStd(document), payload.ExpiresAt,
		)
	})

	listener, err := net.Listen("tcp", *listen)
	if err != nil {
		logger.Error("listen_failed", "error", err.Error())
		os.Exit(1)
	}
	server := &http.Server{
		Handler:           handler,
		ReadHeaderTimeout: 10 * time.Second,
		ReadTimeout:       30 * time.Second,
		WriteTimeout:      30 * time.Second,
	}
	logger.Info("mock_attestor_started", "listen", listener.Addr().String(), "measurement", *measurement)
	if err := server.Serve(listener); err != nil {
		logger.Error("mock_attestor_stopped", "error", err.Error())
		os.Exit(1)
	}
}

var (
	base64RawURL = base64.RawURLEncoding
	base64Std    = base64.StdEncoding
)

func encodeURL(data []byte) string {
	return base64RawURL.EncodeToString(data)
}

func encodeStd(data []byte) string {
	return base64Std.EncodeToString(data)
}

func decodeNonce(value string) ([]byte, error) {
	decoded, err := base64RawURL.DecodeString(value)
	if err != nil {
		return nil, err
	}
	if len(decoded) != core.NonceLen {
		return nil, fmt.Errorf("nonce must be %d bytes", core.NonceLen)
	}
	return decoded, nil
}
