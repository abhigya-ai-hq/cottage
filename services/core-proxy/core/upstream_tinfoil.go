//go:build nitro

package core

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"net/http"
	"strings"
	"sync"

	"github.com/tinfoilsh/tinfoil-go"
	"github.com/tinfoilsh/tinfoil-go/verify"
)

// routerClient is the verified-router surface that TinfoilUpstream uses. The
// production implementation is *tinfoil.RouterHTTPClient; tests inject a fake
// or exercise the real constructor with offline attestation fetchers.
type routerClient interface {
	BaseURL() string
	EnsureVerified(ctx context.Context) (*verify.VerificationReport, error)
	Do(req *http.Request) (*http.Response, error)
}

type pendingVerification struct {
	done chan struct{}
	err  error
}

// TinfoilUpstream sends requests through a verified Tinfoil router.
//
// Any verification failure is an error for that request. There is no HTTP
// fallback, no unsealed retry, and no cache of a rejected router: a client that
// fails verification is dropped so the next request verifies again.
type TinfoilUpstream struct {
	mu              sync.Mutex
	client          routerClient
	pending         *pendingVerification
	newClient       func(ctx context.Context) (routerClient, error)
	apiKey          string
	maxOutputTokens int
}

// NewTinfoilUpstream builds the upstream. Verification happens on first use,
// because discovery needs network access and a boot must not block on it.
func NewTinfoilUpstream(apiKey string) (*TinfoilUpstream, error) {
	if apiKey == "" {
		return nil, errors.New("TINFOIL_API_KEY is required")
	}
	maxOutputTokens, err := readMaxOutputTokens()
	if err != nil {
		return nil, err
	}
	return &TinfoilUpstream{
		apiKey:          apiKey,
		maxOutputTokens: maxOutputTokens,
		newClient: func(ctx context.Context) (routerClient, error) {
			return tinfoil.NewRouterHTTPClient(ctx, &tinfoil.RouterOptions{Transport: tinfoil.EHBP{}})
		},
	}, nil
}

// routeEndpoint joins the selected route path under a verified base URL.
//
// A RouterHTTPClient reports its origin plus a slash, and the route paths live
// under the API prefix `/v1`. A base that already ends in `/v1` is not given a
// second one. A base that already names a full route path is stripped back to
// its base first.
func routeEndpoint(baseURL string, route Route) (string, error) {
	if !route.valid() {
		return "", errors.New("upstream route is not supported")
	}
	trimmed := strings.TrimRight(baseURL, "/")
	if trimmed == "" {
		return "", errors.New("upstream base url is empty")
	}
	for _, known := range []Route{RouteChat, RouteModels, RouteSpeech} {
		if strings.HasSuffix(trimmed, known.Path()) {
			trimmed = strings.TrimSuffix(trimmed, known.Path())
			break
		}
	}
	trimmed = strings.TrimRight(trimmed, "/")
	if trimmed == "" {
		return "", errors.New("upstream base url is empty")
	}
	trimmed = strings.TrimSuffix(trimmed, "/v1")
	if trimmed == "" {
		return "", errors.New("upstream base url is empty")
	}
	return trimmed + route.Path(), nil
}

// chatEndpoint joins the chat completions path under a verified base URL.
func chatEndpoint(baseURL string) (string, error) {
	return routeEndpoint(baseURL, RouteChat)
}

// Send verifies the router and posts the original OpenAI body unchanged to the
// selected route with the Tinfoil request hints.
func (u *TinfoilUpstream) Send(ctx context.Context, route Route, body []byte) (*http.Response, error) {
	if !route.valid() {
		return nil, fmt.Errorf("%w: %w", ErrUnavailable, errors.New("upstream route is not supported"))
	}
	client, err := u.verified(ctx)
	if err != nil {
		return nil, fmt.Errorf("%w: %w", ErrUnavailable, err)
	}
	endpoint, err := routeEndpoint(client.BaseURL(), route)
	if err != nil {
		return nil, fmt.Errorf("%w: %w", ErrUnavailable, err)
	}
	request, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, bytes.NewReader(body))
	if err != nil {
		return nil, fmt.Errorf("%w: %w", ErrUnavailable, err)
	}
	request.Header.Set("Content-Type", "application/json")
	request.Header.Set("Authorization", "Bearer "+u.apiKey)
	applyUpstreamHints(request, route, body, u.maxOutputTokens)
	response, err := client.Do(request)
	if err != nil {
		u.invalidate(client)
		return nil, fmt.Errorf("%w: %w", ErrUnavailable, err)
	}
	return response, nil
}

func (u *TinfoilUpstream) verified(ctx context.Context) (routerClient, error) {
	for {
		u.mu.Lock()
		client := u.client
		if client != nil {
			u.mu.Unlock()
			if _, err := client.EnsureVerified(ctx); err != nil {
				u.invalidate(client)
				return nil, err
			}
			return client, nil
		}
		if pending := u.pending; pending != nil {
			u.mu.Unlock()
			select {
			case <-pending.done:
				if pending.err != nil {
					return nil, pending.err
				}
				continue
			case <-ctx.Done():
				return nil, ctx.Err()
			}
		}
		factory := u.newClient
		if factory == nil {
			u.mu.Unlock()
			return nil, errors.New("router client factory is not configured")
		}
		pending := &pendingVerification{done: make(chan struct{})}
		u.pending = pending
		u.mu.Unlock()

		created, err := factory(ctx)
		if err == nil {
			_, err = created.EnsureVerified(ctx)
		}

		u.mu.Lock()
		if err == nil {
			u.client = created
		}
		pending.err = err
		u.pending = nil
		close(pending.done)
		u.mu.Unlock()
		if err != nil {
			return nil, err
		}
		return created, nil
	}
}

func (u *TinfoilUpstream) invalidate(client routerClient) {
	u.mu.Lock()
	defer u.mu.Unlock()
	if u.client == client {
		u.client = nil
	}
}
