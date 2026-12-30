//go:build nitro

package core

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"cottage.ai/core-proxy/mocks/tinfoilfixture"

	"github.com/tinfoilsh/tinfoil-go"
	"github.com/tinfoilsh/tinfoil-go/verify"
)

func newInjectedTinfoilUpstream(options *tinfoil.RouterOptions) *TinfoilUpstream {
	if options.Transport == nil {
		options.Transport = tinfoil.EHBP{}
	}
	return &TinfoilUpstream{
		apiKey:          "test-api-key-not-secret",
		maxOutputTokens: 128,
		newClient: func(ctx context.Context) (routerClient, error) {
			client, err := tinfoil.NewRouterHTTPClient(ctx, options)
			if err != nil {
				return nil, err
			}
			return client, nil
		},
	}
}

// countingHTTPServer stands in for a router host. Its hit count must stay zero
// when verification fails: no request, sealed or plaintext, may reach it.
func countingHTTPServer(t *testing.T) (*httptest.Server, *atomic.Int32, string) {
	t.Helper()
	var hits atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits.Add(1)
		w.WriteHeader(http.StatusOK)
	}))
	t.Cleanup(server.Close)
	return server, &hits, strings.TrimPrefix(server.URL, "http://")
}

func TestTinfoilRouterConstructorFailsClosedOnRouterFetchError(t *testing.T) {
	_, hits, host := countingHTTPServer(t)
	routerFetcher := &tinfoilfixture.RouterFetcher{Err: tinfoilfixture.ErrFetch}
	attestationFetcher := &tinfoilfixture.AttestationFetcher{Err: tinfoilfixture.ErrFetch}
	var checkCalls atomic.Int32
	var attempts []string
	upstream := newInjectedTinfoilUpstream(&tinfoil.RouterOptions{
		FetchRouterAttestation: routerFetcher,
		FetchAttestation:       attestationFetcher,
		VerificationCheck: func(*verify.VerifiedFacts) error {
			checkCalls.Add(1)
			return nil
		},
		OnVerificationAttempt: func(attemptHost string, _ *verify.VerificationReport, _ error) {
			attempts = append(attempts, attemptHost)
		},
	})
	response, err := upstream.Send(context.Background(), RouteChat, []byte(`{"model":"m","messages":[]}`))
	if response != nil {
		_ = response.Body.Close()
		t.Fatal("a failed verification returned a response")
	}
	if !errors.Is(err, ErrUnavailable) {
		t.Fatalf("send error = %v, want ErrUnavailable", err)
	}
	if routerFetcher.Calls != 1 {
		t.Fatalf("router fetch calls = %d, want 1", routerFetcher.Calls)
	}
	if attestationFetcher.Calls == 0 {
		t.Fatal("discovery fallback was not passed through the injected attestation fetcher")
	}
	if checkCalls.Load() != 0 {
		t.Fatalf("VerificationCheck ran %d times without verified facts", checkCalls.Load())
	}
	if hits.Load() != 0 {
		t.Fatalf("a failed verification sent %d requests to %s", hits.Load(), host)
	}
	if len(attempts) == 0 {
		t.Fatal("expected verification attempt reports")
	}
}

func TestTinfoilRouterConstructorFailsClosedOnForgedRouterDocument(t *testing.T) {
	_, hits, host := countingHTTPServer(t)
	routerFetcher := &tinfoilfixture.RouterFetcher{Host: host, Document: tinfoilfixture.ForgedDocument}
	attestationFetcher := &tinfoilfixture.AttestationFetcher{Err: tinfoilfixture.ErrFetch}
	var checkCalls atomic.Int32
	upstream := newInjectedTinfoilUpstream(&tinfoil.RouterOptions{
		FetchRouterAttestation: routerFetcher,
		FetchAttestation:       attestationFetcher,
		VerificationCheck: func(*verify.VerifiedFacts) error {
			checkCalls.Add(1)
			return nil
		},
	})
	response, err := upstream.Send(context.Background(), RouteChat, []byte(`{"model":"m","messages":[]}`))
	if response != nil {
		_ = response.Body.Close()
		t.Fatal("a forged router document returned a response")
	}
	if !errors.Is(err, ErrUnavailable) {
		t.Fatalf("send error = %v, want ErrUnavailable", err)
	}
	if routerFetcher.Calls < 2 {
		t.Fatalf("router fetch calls = %d, want discovery to exclude the forged router and retry", routerFetcher.Calls)
	}
	foundExclude := false
	for _, exclude := range routerFetcher.Excludes {
		for _, excludedHost := range exclude {
			if excludedHost == host {
				foundExclude = true
			}
		}
	}
	if !foundExclude {
		t.Fatalf("forged router %q was never excluded; fetcher excludes = %v", host, routerFetcher.Excludes)
	}
	if checkCalls.Load() != 0 {
		t.Fatalf("VerificationCheck ran %d times for a forged document", checkCalls.Load())
	}
	if hits.Load() != 0 {
		t.Fatalf("a forged router document sent %d requests to %s", hits.Load(), host)
	}
}

func TestTinfoilRouterConstructorFailsClosedOnInvalidFallbackDocument(t *testing.T) {
	_, hits, host := countingHTTPServer(t)
	routerFetcher := &tinfoilfixture.RouterFetcher{Err: tinfoilfixture.ErrFetch}
	attestationFetcher := &tinfoilfixture.AttestationFetcher{Document: tinfoilfixture.ForgedDocument}
	upstream := newInjectedTinfoilUpstream(&tinfoil.RouterOptions{
		FetchRouterAttestation: routerFetcher,
		FetchAttestation:       attestationFetcher,
		VerificationCheck: func(*verify.VerifiedFacts) error {
			t.Error("VerificationCheck ran for an invalid attestation document")
			return errors.New("unexpected call")
		},
	})
	response, err := upstream.Send(context.Background(), RouteChat, []byte(`{"model":"m","messages":[]}`))
	if response != nil {
		_ = response.Body.Close()
		t.Fatal("an invalid attestation document returned a response")
	}
	if !errors.Is(err, ErrUnavailable) {
		t.Fatalf("send error = %v, want ErrUnavailable", err)
	}
	if attestationFetcher.Calls == 0 {
		t.Fatal("the fallback attestation fetcher was never called")
	}
	if hits.Load() != 0 {
		t.Fatalf("an invalid fallback document sent %d requests to %s", hits.Load(), host)
	}
}

type blockingRouterFetcher struct {
	calls atomic.Int32
}

func (f *blockingRouterFetcher) FetchRouterAttestation(ctx context.Context, _ []byte, _ []string) (string, []byte, error) {
	f.calls.Add(1)
	<-ctx.Done()
	return "", nil, ctx.Err()
}

func TestTinfoilRouterConstructorFailsClosedOnContextTimeout(t *testing.T) {
	_, hits, host := countingHTTPServer(t)
	routerFetcher := &blockingRouterFetcher{}
	attestationFetcher := &tinfoilfixture.AttestationFetcher{Err: tinfoilfixture.ErrFetch}
	upstream := newInjectedTinfoilUpstream(&tinfoil.RouterOptions{
		FetchRouterAttestation: routerFetcher,
		FetchAttestation:       attestationFetcher,
	})
	ctx, cancel := context.WithTimeout(context.Background(), 80*time.Millisecond)
	defer cancel()
	started := time.Now()
	response, err := upstream.Send(ctx, RouteChat, []byte(`{"model":"m","messages":[]}`))
	if response != nil {
		_ = response.Body.Close()
		t.Fatal("a timed out verification returned a response")
	}
	if !errors.Is(err, ErrUnavailable) || !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("send error = %v, want ErrUnavailable wrapping deadline", err)
	}
	if time.Since(started) > 2*time.Second {
		t.Fatalf("timed out verification took %v", time.Since(started))
	}
	if routerFetcher.calls.Load() != 1 {
		t.Fatalf("router fetch calls = %d, want 1", routerFetcher.calls.Load())
	}
	if attestationFetcher.Calls != 0 {
		t.Fatalf("fallback verification ran %d times after caller timeout", attestationFetcher.Calls)
	}
	if hits.Load() != 0 {
		t.Fatalf("a timed out verification sent %d requests to %s", hits.Load(), host)
	}
}

// VerificationCheck runs only after tinfoil-go cryptographically verifies an
// attestation document. A full valid Nitro/Tinfoil fixture is not kept in this
// repository, so offline tests prove the constructor fails closed before the
// check for fetch errors, forged documents, and timeouts. The rejected-check
// error mapping is covered by the fake-router tests, and tinfoil-go's verifier
// tests cover the success cryptography; the opt-in live script covers a real
// verified router.
