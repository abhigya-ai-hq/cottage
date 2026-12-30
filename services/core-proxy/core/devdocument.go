package core

import (
	"crypto/ed25519"
	"encoding/json"
	"errors"
	"time"
)

// DevPayload is the signed body of a dev attestation document.
type DevPayload struct {
	Version          int    `json:"version"`
	Mode             string `json:"mode"`
	Nonce            string `json:"nonce"`
	SessionID        string `json:"session_id"`
	SessionPublicKey string `json:"session_public_key"`
	Measurement      string `json:"measurement"`
	IssuedAt         int64  `json:"issued_at"`
	ExpiresAt        int64  `json:"expires_at"`
}

// devDocument is the unsigned wrapper of a dev attestation document.
type devDocument struct {
	Payload   string `json:"payload"`
	Signature string `json:"signature"`
}

// DevExpectation is what a verifier requires the document to bind to.
type DevExpectation struct {
	Nonce            []byte
	SessionID        []byte
	SessionPublicKey []byte
	Measurement      string
}

// VerifyDevDocument checks a dev attestation document.
//
// The signature is verified over the exact payload bytes, before they are
// parsed. Any mismatch is an error; there is no fallback.
func VerifyDevDocument(document []byte, root ed25519.PublicKey, expect DevExpectation, now time.Time, maxSkew time.Duration) (DevPayload, error) {
	var zero DevPayload
	if len(root) != ed25519.PublicKeySize {
		return zero, errors.New("dev root is missing")
	}
	var wrapper devDocument
	if err := json.Unmarshal(document, &wrapper); err != nil {
		return zero, errors.New("dev document is malformed")
	}
	payloadBytes, err := decodeBase64Std(wrapper.Payload)
	if err != nil {
		return zero, errors.New("dev payload is not base64")
	}
	signature, err := decodeBase64Std(wrapper.Signature)
	if err != nil {
		return zero, errors.New("dev signature is not base64")
	}
	if !ed25519.Verify(root, payloadBytes, signature) {
		return zero, errors.New("dev signature rejected")
	}
	var payload DevPayload
	if err := json.Unmarshal(payloadBytes, &payload); err != nil {
		return zero, errors.New("dev payload is malformed")
	}
	if payload.Version != Version || payload.Mode != "dev" {
		return zero, errors.New("dev payload version or mode rejected")
	}
	nonce, err := decodeBase64URLExact(payload.Nonce, NonceLen)
	if err != nil || !equalBytes(nonce, expect.Nonce) {
		return zero, errors.New("nonce mismatch")
	}
	sessionID, err := decodeBase64URLExact(payload.SessionID, SessionIDLen)
	if err != nil || !equalBytes(sessionID, expect.SessionID) {
		return zero, errors.New("session id mismatch")
	}
	sessionPublicKey, err := decodeBase64URLExact(payload.SessionPublicKey, KeyLen)
	if err != nil || !equalBytes(sessionPublicKey, expect.SessionPublicKey) {
		return zero, errors.New("session public key mismatch")
	}
	if payload.Measurement != expect.Measurement {
		return zero, errors.New("measurement rejected")
	}
	if now.After(time.Unix(payload.ExpiresAt, 0).Add(maxSkew)) {
		return zero, errors.New("dev attestation expired")
	}
	if time.Unix(payload.IssuedAt, 0).After(now.Add(maxSkew)) {
		return zero, errors.New("dev attestation not yet valid")
	}
	return payload, nil
}

func equalBytes(left, right []byte) bool {
	if len(left) != len(right) {
		return false
	}
	for index := range left {
		if left[index] != right[index] {
			return false
		}
	}
	return true
}
