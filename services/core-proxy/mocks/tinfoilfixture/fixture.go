// Package tinfoilfixture provides offline fetchers for Tinfoil verification
// failure tests. They deliberately never produce a valid attestation; success
// cryptography is covered by tinfoil-go's own verifier tests and the opt-in
// live check.
package tinfoilfixture

import (
	"context"
	"errors"
)

// ErrFetch is the failure cause the fixtures return when none is configured.
var ErrFetch = errors.New("mock Tinfoil fetch refused")

// ForgedDocument is invalid attestation bytes. Verification must reject it
// before any router request is sent.
var ForgedDocument = []byte(`{"mock":"forged attestation"}`)

// RouterFetcher records discovery calls and returns one candidate host with a
// configured document or error.
type RouterFetcher struct {
	Host     string
	Document []byte
	Err      error
	Calls    int
	Excludes [][]string
}

// FetchRouterAttestation implements tinfoil.RouterAttestationFetcher.
func (f *RouterFetcher) FetchRouterAttestation(_ context.Context, _ []byte, exclude []string) (string, []byte, error) {
	f.Calls++
	f.Excludes = append(f.Excludes, append([]string(nil), exclude...))
	if f.Err != nil {
		return "", nil, f.Err
	}
	return f.Host, f.Document, nil
}

// AttestationFetcher records enclave attestation calls and fails or returns a
// configured document.
type AttestationFetcher struct {
	Document []byte
	Err      error
	Calls    int
}

// FetchAttestation implements tinfoil.AttestationFetcher.
func (f *AttestationFetcher) FetchAttestation(_ context.Context, _ string, _ []byte) ([]byte, error) {
	f.Calls++
	if f.Err != nil {
		return nil, f.Err
	}
	return f.Document, nil
}
