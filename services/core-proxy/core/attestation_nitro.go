//go:build nitro

package core

import (
	"errors"
	"time"
)

// NitroAttestor asks the Nitro Security Module for a document binding the
// session key and the caller's nonce.
//
// The document is a COSE Sign1 blob signed by the NSM; it is not re-encoded or
// wrapped here.
type NitroAttestor struct {
	device string
	ttl    time.Duration
}

// NewNitroAttestor builds the Nitro attestor for a device path.
func NewNitroAttestor(device string) (*NitroAttestor, error) {
	if device == "" {
		device = NSMDevicePath
	}
	return &NitroAttestor{device: device, ttl: AttestationTTLSeconds * time.Second}, nil
}

// Mode reports "nitro".
func (a *NitroAttestor) Mode() string {
	return "nitro"
}

// Document requests a fresh document from the NSM.
func (a *NitroAttestor) Document(nonce, sessionID, sessionPublicKey []byte, now time.Time) ([]byte, int64, error) {
	if len(nonce) != NonceLen {
		return nil, 0, errors.New("nonce must be 32 bytes")
	}
	if len(sessionPublicKey) != KeyLen {
		return nil, 0, errors.New("session public key must be 32 bytes")
	}
	// user_data stays empty: the client requires it, and the nonce plus the
	// client-chosen session id already bind the document to this request.
	document, err := requestNSMDocument(a.device, nonce, sessionPublicKey)
	if err != nil {
		return nil, 0, err
	}
	return document, now.Add(a.ttl).Unix(), nil
}
