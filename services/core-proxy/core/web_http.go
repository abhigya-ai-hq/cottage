package core

import (
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"time"
)

// handleWeb serves the sealed web_search and web_open routes after the shared
// authentication, replay, and clock checks have passed. Success uses the same
// sealed ResponseHead frame plus body frames as the other sealed routes.
func (s *Server) handleWeb(w http.ResponseWriter, r *http.Request, receiver *receiver, started time.Time, route Route, envelope *requestEnvelope) bool {
	if s.web == nil {
		s.denyWeb(w, receiver, started, route, envelope.RequestID, "web_unavailable", "web search is unavailable", http.StatusServiceUnavailable)
		return false
	}

	var payload []byte
	var err error
	providerStarted := time.Now()
	switch route {
	case RouteWebSearch:
		var request WebSearchRequest
		request, err = parseWebSearchRequest(envelope.Body)
		if err != nil {
			code, message, status := webErrorCode(err)
			s.denyWeb(w, receiver, started, route, envelope.RequestID, code, message, status)
			return false
		}
		var response WebSearchResponse
		response, err = s.web.Search(r.Context(), request.Query, request.Limit)
		s.metrics.observeUpstream(route.String(), time.Since(providerStarted), err != nil)
		if err != nil {
			code, message, status := webErrorCode(err)
			s.denyWeb(w, receiver, started, route, envelope.RequestID, code, message, status)
			return false
		}
		response.Version = Version
		if response.Results == nil {
			response.Results = []WebResult{}
		}
		payload, err = json.Marshal(response)
	case RouteWebOpen:
		var request WebOpenRequest
		request, err = parseWebOpenRequest(envelope.Body)
		if err != nil {
			code, message, status := webErrorCode(err)
			s.denyWeb(w, receiver, started, route, envelope.RequestID, code, message, status)
			return false
		}
		var response WebOpenResponse
		response, err = s.web.Open(r.Context(), request.URL)
		s.metrics.observeUpstream(route.String(), time.Since(providerStarted), err != nil)
		if err != nil {
			code, message, status := webErrorCode(err)
			s.denyWeb(w, receiver, started, route, envelope.RequestID, code, message, status)
			return false
		}
		response.Version = Version
		if response.URL == "" {
			response.URL = request.URL
		}
		payload, err = json.Marshal(response)
	default:
		s.denyWeb(w, receiver, started, route, envelope.RequestID, "not_found", "unknown path", http.StatusNotFound)
		return false
	}
	if err != nil {
		s.denyWeb(w, receiver, started, route, envelope.RequestID, "internal", "response could not be encoded", http.StatusInternalServerError)
		return false
	}

	response := &http.Response{
		StatusCode: http.StatusOK,
		Header:     http.Header{"Content-Type": []string{"application/json"}},
		Body:       io.NopCloser(bytes.NewReader(payload)),
	}
	frames, wrote, err := s.streamResponse(w, receiver, response)
	if err != nil && !wrote {
		s.denyWeb(w, receiver, started, route, envelope.RequestID, "internal", "response could not be sealed", http.StatusInternalServerError)
		return false
	}
	outcome := metricOutcomeOK
	if err != nil {
		outcome = metricOutcomeStreamFailed
	}
	setRequestResult(w, outcome, http.StatusOK)
	s.logger.Info("request",
		"route", route.String(),
		"request_id", envelope.RequestID,
		"outcome", outcomeOf(err),
		"status", http.StatusOK,
		"frames", frames,
		"bytes", len(payload),
		"duration_ms", s.now().Sub(started).Milliseconds(),
	)
	return true
}

// webErrorCode maps web sentinel errors and parse failures to a fixed sealed
// error code, generic message, and status. Provider text is never included.
func webErrorCode(err error) (code, message string, status int) {
	switch {
	case errors.Is(err, errWebInvalid):
		return "bad_request", "request body is invalid", http.StatusBadRequest
	case errors.Is(err, errWebTooLarge):
		return "payload_too_large", "the request or response is too large", http.StatusRequestEntityTooLarge
	case errors.Is(err, errWebDisabled):
		return "web_unavailable", "web search is unavailable", http.StatusServiceUnavailable
	case errors.Is(err, errWebBusy):
		return "overloaded", "web search is busy", http.StatusServiceUnavailable
	case errors.Is(err, errWebUnavailable):
		return "upstream_unavailable", "web search provider could not be reached", http.StatusBadGateway
	case errors.Is(err, errWebRejected):
		return "upstream_error", "web search provider rejected the request", http.StatusBadGateway
	default:
		return "internal", "web search failed", http.StatusInternalServerError
	}
}

func (s *Server) denyWeb(w http.ResponseWriter, receiver *receiver, started time.Time, route Route, requestID string, code, message string, status int) {
	s.writeSealedError(w, receiver, code, message, status)
	setRequestResult(w, metricOutcomeSealedError, status)
	s.logger.Info("request",
		"route", route.String(),
		"request_id", requestID,
		"outcome", code,
		"status", status,
		"frames", 1,
		"duration_ms", s.now().Sub(started).Milliseconds(),
	)
}
