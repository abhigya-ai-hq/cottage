package core

import (
	"context"
	"crypto/ed25519"
	"crypto/hpke"
	"crypto/subtle"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"time"
)

// Attestor produces attestation documents for `/attestation`.
type Attestor interface {
	// Mode is the build mode: dev, nitro, or off.
	Mode() string
	// Document returns a document binding nonce, sessionID, and
	// sessionPublicKey, and the Unix expiry of the whole response.
	Document(nonce, sessionID, sessionPublicKey []byte, now time.Time) ([]byte, int64, error)
}

// Upstream is the sealed workload backend: chat completions, model catalogue,
// and speech synthesis.
//
// Send must post the original OpenAI request body unchanged to the route and
// return the upstream response for streaming. A verification failure of the
// upstream must be an error, never a fallback request.
type Upstream interface {
	Send(ctx context.Context, route Route, body []byte) (*http.Response, error)
}

// Config is everything a core needs to start.
type Config struct {
	// SessionPrivateKey is the raw 32-byte X25519 key for this boot.
	SessionPrivateKey []byte
	// SessionID is the 16-byte session id for this boot.
	SessionID []byte
	// Attestor serves attestation documents.
	Attestor Attestor
	// Upstream is the active workload backend.
	Upstream Upstream
	// Web is the optional web search and page extraction provider. Nil leaves
	// the web routes answering sealed web_unavailable.
	Web Web
	// UsageSink is the optional public usage integration. Nil disables usage
	// metering and keeps the unattested local behavior unchanged.
	UsageSink UsageSink
	// EntitlementPublicKey verifies entitlement tokens. Required.
	EntitlementPublicKey ed25519.PublicKey
	// RequiredScope is the scope a token must carry, normally "chat".
	RequiredScope string
	// Logger receives one line per request. Nil discards.
	Logger *slog.Logger
	// Now returns the current time. Nil uses time.Now.
	Now func() time.Time
	// ReplayCapacity bounds the replay cache. Zero uses the protocol default.
	ReplayCapacity int
	// Metrics is the collector set. Nil creates a private registry.
	Metrics *Metrics
	// ReleaseBundlePath is the runtime file served at GET/HEAD
	// /release/v1/bundle. Empty leaves the route answering 503.
	ReleaseBundlePath string
}

// Server serves the core HTTP surface.
type Server struct {
	sessionID        []byte
	sessionPublicKey []byte
	sessionKey       hpke.PrivateKey
	attestor         Attestor
	upstream         Upstream
	web              Web
	usageSink        UsageSink
	entitlementKey   ed25519.PublicKey
	requiredScope    string
	replay           *replayCache
	encs             *seenSet
	logger           *slog.Logger
	now              func() time.Time
	metrics          *Metrics
	bundlePath       string
}

// New validates the configuration and builds a server.
func New(config Config) (*Server, error) {
	if len(config.SessionID) != SessionIDLen {
		return nil, fmt.Errorf("session id must be %d bytes", SessionIDLen)
	}
	if len(config.SessionPrivateKey) != KeyLen {
		return nil, fmt.Errorf("session private key must be %d bytes", KeyLen)
	}
	if config.Attestor == nil {
		return nil, errors.New("attestor is required")
	}
	if config.Upstream == nil {
		return nil, errors.New("upstream is required")
	}
	if len(config.EntitlementPublicKey) != ed25519.PublicKeySize {
		return nil, errors.New("entitlement public key is required")
	}
	privateKey, err := hpkeKEM.NewPrivateKey(config.SessionPrivateKey)
	if err != nil {
		return nil, fmt.Errorf("session private key: %w", err)
	}
	scope := config.RequiredScope
	if scope == "" {
		scope = "chat"
	}
	logger := config.Logger
	if logger == nil {
		logger = slog.New(slog.NewTextHandler(io.Discard, nil))
	}
	now := config.Now
	if now == nil {
		now = time.Now
	}
	metrics := config.Metrics
	if metrics == nil {
		metrics = NewMetrics()
	}
	return &Server{
		sessionID:        append([]byte(nil), config.SessionID...),
		sessionPublicKey: privateKey.PublicKey().Bytes(),
		sessionKey:       privateKey,
		attestor:         config.Attestor,
		upstream:         config.Upstream,
		web:              config.Web,
		usageSink:        config.UsageSink,
		entitlementKey:   config.EntitlementPublicKey,
		requiredScope:    scope,
		replay:           newReplayCache(config.ReplayCapacity),
		encs:             newSeenSet(EncCapacity, EncTTLSeconds*time.Second),
		logger:           logger,
		now:              now,
		metrics:          metrics,
		bundlePath:       config.ReleaseBundlePath,
	}, nil
}

// Mode reports the build mode of the attestor.
func (s *Server) Mode() string {
	return s.attestor.Mode()
}

// SessionPublicKey is the X25519 key this process sealed to.
func (s *Server) SessionPublicKey() []byte {
	return append([]byte(nil), s.sessionPublicKey...)
}

// Handler returns the core routes: /attestation, GET and HEAD
// /release/v1/bundle, the sealed POST routes /v1/chat/completions, /v1/models,
// /v1/audio/speech, /v1/tools/web/search, /v1/tools/web/open, and /healthz.
func (s *Server) Handler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /attestation", s.handleAttestation)
	mux.HandleFunc(releaseBundlePath, s.handleReleaseBundle)
	for _, route := range []Route{RouteChat, RouteModels, RouteSpeech, RouteWebSearch, RouteWebOpen} {
		mux.HandleFunc("POST "+route.Path(), s.handleSealed(route))
	}
	mux.HandleFunc("GET /healthz", s.handleHealth)
	mux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
		writePlainError(w, http.StatusNotFound, "not_found", "unknown path")
	})
	return s.instrument(mux)
}

// MetricsHandler serves the core's Prometheus metrics. Callers bind it to a
// separate listener; it is deliberately not part of Handler.
func (s *Server) MetricsHandler() http.Handler {
	return s.metrics.Handler()
}

func (s *Server) handleHealth(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(http.StatusOK)
	_ = json.NewEncoder(w).Encode(map[string]string{"status": "ok", "mode": s.Mode()})
}

func (s *Server) handleAttestation(w http.ResponseWriter, r *http.Request) {
	nonce, err := decodeBase64URLExact(r.URL.Query().Get("nonce"), NonceLen)
	if err != nil {
		s.metrics.observeAttestation(metricAttestationError)
		writePlainError(w, http.StatusBadRequest, "invalid_nonce", "nonce must be 32 base64url bytes")
		return
	}
	document, expiresAt, err := s.attestor.Document(nonce, s.sessionID, s.sessionPublicKey, s.now())
	if err != nil {
		s.metrics.observeAttestation(metricAttestationError)
		s.logger.Warn("attestation_failed", "error", err.Error())
		writePlainError(w, http.StatusInternalServerError, "attestation_unavailable", "attestation is unavailable")
		return
	}
	s.metrics.observeAttestation(metricAttestationOK)
	response := wireAttestation{
		Version:             Version,
		Mode:                s.Mode(),
		SessionID:           encodeBase64URL(s.sessionID),
		SessionPublicKey:    encodeBase64URL(s.sessionPublicKey),
		AttestationDocument: encodeBase64Std(document),
		ExpiresAt:           expiresAt,
	}
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(http.StatusOK)
	_ = json.NewEncoder(w).Encode(response)
}

func (s *Server) handleSealed(route Route) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		s.handleProxy(w, r, route)
	}
}

func (s *Server) handleProxy(w http.ResponseWriter, r *http.Request, route Route) {
	started := s.now()
	pathRoute, err := routeForPath(r.URL.Path)
	if err != nil || pathRoute != route {
		writePlainError(w, http.StatusNotFound, "not_found", "unknown path")
		return
	}
	sessionID, err := decodeBase64URLExact(r.Header.Get(HeaderSession), SessionIDLen)
	if err != nil {
		writePlainError(w, http.StatusBadRequest, "sealed_session_required", "a sealed session is required")
		return
	}
	enc, err := decodeBase64URLExact(r.Header.Get(HeaderEnc), KeyLen)
	if err != nil {
		writePlainError(w, http.StatusBadRequest, "sealed_session_required", "a sealed session is required")
		return
	}
	// The session id the client attested is the core's own boot id. A request
	// that names another id is not bound to the document the client verified.
	if subtle.ConstantTimeCompare(sessionID, s.sessionID) != 1 {
		writePlainError(w, http.StatusBadRequest, "sealed_session_required", "a sealed session is required")
		return
	}
	receiver, err := newReceiver(sessionID, enc, s.sessionKey)
	if err != nil {
		writePlainError(w, http.StatusBadRequest, "sealed_session_required", "a sealed session is required")
		return
	}
	body, err := io.ReadAll(http.MaxBytesReader(w, r.Body, MaxSealedRequest))
	if err != nil {
		s.deny(w, receiver, started, "payload_too_large", "request body is too large", http.StatusRequestEntityTooLarge)
		return
	}

	// One request per HPKE encapsulated key. Reusing an `enc` would reuse the
	// request key with request nonce 0, so a repeat is refused before the body
	// is unsealed.
	//
	// The claim is taken after the body is read, so a failed read never records
	// one, and released on every failure before an upstream forward. Only a
	// forwarded request keeps it. Markers expire after EncTTLSeconds: a replay
	// that arrives later is refused as stale_request, because issued_at is
	// bound to ±300 s.
	key := encReplayKey(enc)
	claimed, full := s.encs.Add(key, s.now())
	if full {
		// Full of live markers. Nothing is evicted; refusing the new session
		// fails closed rather than forgetting a spent one. The warning carries
		// occupancy so an operator can see the set fill.
		s.metrics.observeReplayRejection(replayReasonEnc)
		s.logger.Warn("enc_set_full", "live", s.encs.Size(s.now()), "capacity", EncCapacity)
		s.deny(w, receiver, started, "overloaded", "the core is at its session limit", http.StatusServiceUnavailable)
		return
	}
	if !claimed {
		s.metrics.observeReplayRejection(replayReasonEnc)
		s.deny(w, receiver, started, "replayed", "this sealed session already carried a request", http.StatusConflict)
		return
	}
	released := false
	release := func() {
		if !released {
			s.encs.Remove(key)
			released = true
		}
	}

	plaintext, err := receiver.openRequest(body)
	if err != nil {
		release()
		s.deny(w, receiver, started, "bad_request", "request could not be unsealed", http.StatusBadRequest)
		return
	}
	defer wipe(plaintext)
	envelope, err := parseEnvelope(plaintext)
	if err != nil {
		release()
		if errors.Is(err, errTooLarge) {
			s.deny(w, receiver, started, "payload_too_large", "the request body is too large", http.StatusRequestEntityTooLarge)
			return
		}
		s.deny(w, receiver, started, "bad_request", "request envelope is invalid", http.StatusBadRequest)
		return
	}
	if Route(envelope.Route) != route {
		release()
		s.deny(w, receiver, started, "bad_request", "request route does not match the path", http.StatusBadRequest)
		return
	}

	now := s.now()
	if issued := time.Unix(envelope.IssuedAt, 0); now.Sub(issued) > ClockSkewSeconds*time.Second || issued.Sub(now) > ClockSkewSeconds*time.Second {
		release()
		s.deny(w, receiver, started, "stale_request", "request timestamp is outside the allowed window", http.StatusBadRequest)
		return
	}
	claims, err := verifyEntitlement(envelope.Token, s.entitlementKey, now, s.requiredScope)
	if err != nil {
		release()
		s.metrics.observeEntitlementFailure(entitlementFailureReason(err))
		s.deny(w, receiver, started, "unauthorized", "entitlement token is not valid", http.StatusUnauthorized)
		return
	}
	if !s.replay.Accept(envelope.RequestID, now, ReplayTTLSeconds*time.Second) {
		release()
		s.metrics.observeReplayRejection(replayReasonRequestID)
		s.deny(w, receiver, started, "replayed", "request was already processed", http.StatusConflict)
		return
	}

	action := route.String()
	model := requestModel(envelope.Body)
	usage := UsageRecord{
		UserID:    claims.Subject,
		RequestID: envelope.RequestID,
		Action:    action,
		Model:     model,
	}
	admitted := false
	if s.usageSink != nil {
		allowed, err := s.usageSink.Admit(r.Context(), claims.Subject, envelope.RequestID, action, model)
		if err != nil {
			release()
			s.logger.Warn("usage_sink_admit_failed", "request_id", envelope.RequestID, "class", usageSinkFailureClass(err))
			s.deny(w, receiver, started, "usage_sink_unavailable", "usage sink is unavailable", http.StatusServiceUnavailable)
			return
		}
		if !allowed {
			release()
			s.deny(w, receiver, started, "usage_denied", "usage is not allowed", http.StatusPaymentRequired)
			return
		}
		admitted = true
	}

	// From here the request is forwarded, so the marker is kept: the `enc` is
	// spent even if the upstream answers with an error.
	if route == RouteWebSearch || route == RouteWebOpen {
		ok := s.handleWeb(w, r, receiver, started, route, envelope)
		if admitted {
			if ok {
				s.recordUsage(usage)
			} else {
				s.releaseUsage(usage.UserID, usage.RequestID)
			}
		}
		return
	}
	upstreamStarted := time.Now()
	response, err := s.upstream.Send(r.Context(), route, envelope.Body)
	upstreamFailed := err != nil || response == nil ||
		response.StatusCode < http.StatusOK || response.StatusCode >= http.StatusMultipleChoices
	s.metrics.observeUpstream(route.String(), time.Since(upstreamStarted), upstreamFailed)
	if err != nil || response == nil {
		if admitted {
			s.releaseUsage(usage.UserID, usage.RequestID)
		}
		s.logger.Warn("upstream_failed", "request_id", envelope.RequestID, "class", upstreamFailureClass(err))
		s.deny(w, receiver, started, "upstream_unavailable", "the upstream could not be reached", http.StatusBadGateway)
		return
	}
	defer response.Body.Close()

	rawUsageHeader, _ := headerValueFold(response.Header, HeaderTinfoilUsageMetrics)
	usageHeader := sanitizeUsageMetrics(rawUsageHeader)
	frames, wrote, err := s.streamResponse(w, receiver, response)
	if err != nil && !wrote {
		s.finishUpstreamUsage(usage, admitted, response.StatusCode, wrote, err)
		s.deny(w, receiver, started, "internal", "response could not be sealed", http.StatusInternalServerError)
		return
	}
	outcome := metricOutcomeOK
	if response.StatusCode < http.StatusOK || response.StatusCode >= http.StatusMultipleChoices {
		outcome = metricOutcomeUpstreamNon2xx
	}
	if err != nil {
		outcome = metricOutcomeStreamFailed
	}
	setRequestResult(w, outcome, response.StatusCode)
	usageTrailer := ""
	rawUsageTrailer := ""
	if err == nil {
		rawUsageTrailer, _ = headerValueFold(response.Trailer, HeaderTinfoilUsageMetrics)
		usageTrailer = sanitizeUsageMetrics(rawUsageTrailer)
	}
	attributes := []any{
		"request_id", envelope.RequestID,
		"outcome", outcomeOf(err),
		"status", response.StatusCode,
		"frames", frames,
		"duration_ms", s.now().Sub(started).Milliseconds(),
	}
	if usageHeader != "" {
		attributes = append(attributes, "usage_header", usageHeader)
	}
	if usageTrailer != "" {
		attributes = append(attributes, "usage_trailer", usageTrailer)
	}
	s.logger.Info("request", attributes...)

	if measured, ok := usageCostMicros(rawUsageHeader, rawUsageTrailer); ok {
		usage.CostMicros = &measured
	}
	if tokens, ok := usageTokenCount(rawUsageHeader, rawUsageTrailer, "prompt_tokens"); ok {
		usage.PromptTokens = &tokens
	}
	if tokens, ok := usageTokenCount(rawUsageHeader, rawUsageTrailer, "completion_tokens"); ok {
		usage.CompletionTokens = &tokens
	}
	s.finishUpstreamUsage(usage, admitted, response.StatusCode, wrote, err)
}

// finishUpstreamUsage applies the terminal usage lifecycle for a forwarded
// upstream response. A 2xx stream that started is potentially billable and is
// recorded, even when it later fails or the client disconnects. A non-2xx
// response or a failure before any response write releases the admission.
func (s *Server) finishUpstreamUsage(record UsageRecord, admitted bool, status int, wrote bool, streamErr error) {
	if !admitted || s.usageSink == nil {
		return
	}
	if streamErr != nil && !wrote {
		s.releaseUsage(record.UserID, record.RequestID)
		return
	}
	if status < http.StatusOK || status >= http.StatusMultipleChoices {
		s.releaseUsage(record.UserID, record.RequestID)
		return
	}
	s.recordUsage(record)
}

// recordUsage sends measured usage to the configured sink best-effort, after
// the response has been streamed. It attempts the record twice so a transient
// sink failure can recover without delaying or retrying the client response. A
// final failure is logged only as a fixed, token-free class.
func (s *Server) recordUsage(record UsageRecord) {
	sink := s.usageSink
	if sink == nil {
		return
	}
	go func() {
		var lastErr error
		for attempt := 0; attempt < 2; attempt++ {
			ctx, cancel := context.WithTimeout(context.Background(), UsageSinkTimeout)
			err := sink.Record(ctx, record)
			cancel()
			if err == nil {
				return
			}
			lastErr = err
		}
		s.logger.Warn("usage_sink_record_failed", "request_id", record.RequestID, "class", usageSinkFailureClass(lastErr))
	}()
}

// releaseUsage returns an admitted request that never established a billable
// upstream stream. It runs best-effort on a bounded background context so a
// client disconnect cannot cancel the release; a failed release leaves cleanup
// to sink-side reservation expiry.
func (s *Server) releaseUsage(userID, requestID string) {
	sink := s.usageSink
	if sink == nil {
		return
	}
	go func() {
		ctx, cancel := context.WithTimeout(context.Background(), UsageSinkTimeout)
		defer cancel()
		if err := sink.Release(ctx, userID, requestID); err != nil {
			s.logger.Warn("usage_sink_release_failed", "request_id", requestID, "class", usageSinkFailureClass(err))
		}
	}()
}

// streamResponse writes the sealed response head frame followed by sealed body
// frames. The head frame is sealed before any HTTP header is written so a seal
// failure can still be reported as a sealed internal error. An upstream
// response with an empty body has only the head frame.
func (s *Server) streamResponse(w http.ResponseWriter, receiver *receiver, response *http.Response) (int, bool, error) {
	head := newResponseHead(response.StatusCode, response.Header)
	headPayload, err := head.encode()
	if err != nil {
		return 0, false, err
	}
	defer wipe(headPayload)
	headFrame, err := receiver.sealFrame(headPayload)
	if err != nil {
		return 0, false, err
	}
	w.Header().Set("Content-Type", ContentTypeFrames)
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(http.StatusOK)
	flusher, _ := w.(http.Flusher)
	if _, err := w.Write(frameHeader(len(headFrame))); err != nil {
		return 0, true, err
	}
	if _, err := w.Write(headFrame); err != nil {
		return 0, true, err
	}
	if flusher != nil {
		flusher.Flush()
	}
	frames := 0
	buffer := make([]byte, MaxFramePlaintext)
	for {
		read, readErr := response.Body.Read(buffer)
		if read > 0 {
			frame, err := receiver.sealFrame(buffer[:read])
			if err != nil {
				return frames, true, err
			}
			if _, err := w.Write(frameHeader(len(frame))); err != nil {
				return frames, true, err
			}
			if _, err := w.Write(frame); err != nil {
				return frames, true, err
			}
			frames++
			if flusher != nil {
				flusher.Flush()
			}
		}
		if errors.Is(readErr, io.EOF) {
			return frames, true, nil
		}
		if readErr != nil {
			return frames, true, readErr
		}
	}
}

func (s *Server) deny(w http.ResponseWriter, receiver *receiver, started time.Time, code, message string, status int) {
	s.writeSealedError(w, receiver, code, message, status)
	setRequestResult(w, metricOutcomeSealedError, status)
	s.logger.Info("request",
		"outcome", code,
		"status", status,
		"frames", 1,
		"duration_ms", s.now().Sub(started).Milliseconds(),
	)
}

func (s *Server) writeSealedError(w http.ResponseWriter, receiver *receiver, code, message string, status int) {
	payload := newSealedError(code, message, status).bytes()
	defer wipe(payload)
	frame, err := receiver.sealFrame(payload)
	if err != nil {
		writePlainError(w, http.StatusInternalServerError, "internal", "response could not be sealed")
		return
	}
	w.Header().Set("Content-Type", ContentTypeFrames)
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(http.StatusOK)
	if _, err := w.Write(frameHeader(len(frame))); err != nil {
		return
	}
	_, _ = w.Write(frame)
}

// upstreamFailureClass reduces an upstream error to a fixed class. The error
// text can name the verified router, its host, or a transport detail, so it is
// never logged.
func upstreamFailureClass(err error) string {
	switch {
	case errors.Is(err, ErrUnavailable):
		return "unavailable"
	case errors.Is(err, context.Canceled):
		return "canceled"
	case errors.Is(err, context.DeadlineExceeded):
		return "timeout"
	default:
		return "other"
	}
}

func outcomeOf(err error) string {
	if err == nil {
		return "ok"
	}
	return "stream_failed"
}

func writePlainError(w http.ResponseWriter, status int, code, message string) {
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(map[string]any{
		"error": map[string]string{"code": code, "message": message},
	})
}

func drain(body io.Reader) {
	_, _ = io.Copy(io.Discard, io.LimitReader(body, 1<<16))
}
