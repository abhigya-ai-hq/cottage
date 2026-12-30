//go:build !nitro && !off

package core

import (
	"crypto/ed25519"
	"errors"
	"time"
)

// DevAttestor signs dev attestation documents with an Ed25519 test root.
//
// It is the dev-mode half of the harness. It makes no trust claim: anyone with
// the dev root seed can mint the same document.
type DevAttestor struct {
	root        ed25519.PrivateKey
	measurement string
	ttl         time.Duration
}

// NewDevAttestor builds a dev attestor. The root must be a 32-byte seed.
func NewDevAttestor(root ed25519.PrivateKey, measurement string, ttl time.Duration) (*DevAttestor, error) {
	if len(root) != ed25519.PrivateKeySize {
		return nil, errors.New("dev root private key is required")
	}
	if measurement == "" {
		return nil, errors.New("dev measurement is required")
	}
	if ttl <= 0 {
		ttl = AttestationTTLSeconds * time.Second
	}
	return &DevAttestor{root: root, measurement: measurement, ttl: ttl}, nil
}

// Mode reports "dev".
func (a *DevAttestor) Mode() string {
	return "dev"
}

// Document signs a dev attestation document binding nonce and session key.
func (a *DevAttestor) Document(nonce, sessionID, sessionPublicKey []byte, now time.Time) ([]byte, int64, error) {
	expiresAt := now.Add(a.ttl).Unix()
	payload := DevPayload{
		Version:          Version,
		Mode:             a.Mode(),
		Nonce:            encodeBase64URL(nonce),
		SessionID:        encodeBase64URL(sessionID),
		SessionPublicKey: encodeBase64URL(sessionPublicKey),
		Measurement:      a.measurement,
		IssuedAt:         now.Unix(),
		ExpiresAt:        expiresAt,
	}
	document, err := SignDevDocument(a.root, payload)
	if err != nil {
		return nil, 0, err
	}
	return document, expiresAt, nil
}
