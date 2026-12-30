//go:build off

package core

import (
	"time"
)

// OffAttestor serves no attestation document.
//
// The static-key mode proves the sealing path in tests. It makes no trust
// claim, and a release build rejects it.
type OffAttestor struct {
	ttl time.Duration
}

// NewOffAttestor builds the static-key attestor.
func NewOffAttestor() (*OffAttestor, error) {
	return &OffAttestor{ttl: AttestationTTLSeconds * time.Second}, nil
}

// Mode reports "off".
func (a *OffAttestor) Mode() string {
	return "off"
}

// Document reports the expiry and no document.
func (a *OffAttestor) Document(nonce, sessionID, sessionPublicKey []byte, now time.Time) ([]byte, int64, error) {
	// The nonce and session binding still matter: they are what an off-mode
	// client checks against the pinned key.
	_ = nonce
	_ = sessionID
	_ = sessionPublicKey
	return nil, now.Add(a.ttl).Unix(), nil
}
