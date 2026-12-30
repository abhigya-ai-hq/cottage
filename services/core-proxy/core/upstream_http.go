//go:build !nitro

package core

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"strings"
	"time"
)

// HTTPUpstream posts to a plain HTTP upstream for the active routes.
//
// It exists for dev mode and tests: the point is to exercise the sealing path
// against a deterministic mock, not to talk to a production service.
type HTTPUpstream struct {
	// URL is the upstream base URL. A full chat completions URL is accepted
	// and normalised to its base so all active routes share it.
	URL string
	// APIKey is sent as a bearer token when it is not empty.
	APIKey string
	// Client is the transport. Nil uses a client without a whole-request
	// timeout, because responses stream.
	Client *http.Client
	// maxOutputTokens is the chat max output token hint.
	maxOutputTokens int
}

// normalizeUpstreamBase validates an upstream URL and returns the origin or
// base path without a known route suffix or trailing `/v1`. Both a base URL
// and the full `/v1/chat/completions` endpoint are accepted.
func normalizeUpstreamBase(endpoint string) (string, error) {
	trimmed := strings.TrimRight(strings.TrimSpace(endpoint), "/")
	parsed, err := url.Parse(trimmed)
	if err != nil {
		return "", fmt.Errorf("upstream url: %w", err)
	}
	if parsed.Scheme != "http" && parsed.Scheme != "https" {
		return "", errors.New("upstream url must be http or https")
	}
	if parsed.Host == "" {
		return "", errors.New("upstream url must have a host")
	}
	path := strings.TrimRight(parsed.Path, "/")
	for _, route := range []Route{RouteChat, RouteModels, RouteSpeech} {
		if strings.HasSuffix(path, route.Path()) {
			path = strings.TrimSuffix(path, route.Path())
			break
		}
	}
	path = strings.TrimSuffix(path, "/v1")
	return parsed.Scheme + "://" + parsed.Host + path, nil
}

// NewHTTPUpstream validates the endpoint and builds the upstream.
func NewHTTPUpstream(endpoint, apiKey string) (*HTTPUpstream, error) {
	base, err := normalizeUpstreamBase(endpoint)
	if err != nil {
		return nil, err
	}
	maxOutputTokens, err := readMaxOutputTokens()
	if err != nil {
		return nil, err
	}
	return &HTTPUpstream{
		URL:             base,
		APIKey:          apiKey,
		maxOutputTokens: maxOutputTokens,
		Client: &http.Client{
			Transport: &http.Transport{
				Proxy:                 http.ProxyFromEnvironment,
				MaxIdleConns:          16,
				IdleConnTimeout:       60 * time.Second,
				ResponseHeaderTimeout: 60 * time.Second,
				DisableCompression:    true,
			},
		},
	}, nil
}

// Send posts the original OpenAI body unchanged to the selected route.
func (u *HTTPUpstream) Send(ctx context.Context, route Route, body []byte) (*http.Response, error) {
	base, err := normalizeUpstreamBase(u.URL)
	if err != nil {
		return nil, fmt.Errorf("%w: %w", ErrUnavailable, err)
	}
	if !route.valid() {
		return nil, fmt.Errorf("%w: unknown route", ErrUnavailable)
	}
	request, err := http.NewRequestWithContext(ctx, http.MethodPost, base+route.Path(), bytes.NewReader(body))
	if err != nil {
		return nil, err
	}
	request.Header.Set("Content-Type", "application/json")
	if u.APIKey != "" {
		request.Header.Set("Authorization", "Bearer "+u.APIKey)
	}
	applyUpstreamHints(request, route, body, u.maxOutputTokens)
	client := u.Client
	if client == nil {
		client = &http.Client{Transport: &http.Transport{DisableCompression: true}}
	}
	response, err := client.Do(request)
	if err != nil {
		return nil, fmt.Errorf("%w: %w", ErrUnavailable, err)
	}
	return response, nil
}
