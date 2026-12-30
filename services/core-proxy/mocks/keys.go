// Package mocks is the offline dev harness for the core proxy.
//
// It holds the dev attestation signer, the entitlement issuer, a deterministic
// OpenAI upstream, and the binaries under `mocks/cmd`. Nothing here is used by
// a Nitro release build except through the dev build tags.
package mocks

import (
	"crypto/ed25519"
	"crypto/rand"
	"encoding/base64"
	"errors"

	"cottage.ai/core-proxy/core"
)

// KeyPair is an Ed25519 seed with its derived key pair.
type KeyPair struct {
	Seed    []byte
	Private ed25519.PrivateKey
	Public  ed25519.PublicKey
}

// NewKeyPair generates a fresh test key pair.
func NewKeyPair() (*KeyPair, error) {
	seed := make([]byte, ed25519.SeedSize)
	if _, err := rand.Read(seed); err != nil {
		return nil, err
	}
	return KeyPairFromSeed(seed)
}

// KeyPairFromSeed derives a key pair from a 32-byte seed.
func KeyPairFromSeed(seed []byte) (*KeyPair, error) {
	if len(seed) != ed25519.SeedSize {
		return nil, errors.New("seed must be 32 bytes")
	}
	private := ed25519.NewKeyFromSeed(seed)
	return &KeyPair{
		Seed:    append([]byte(nil), seed...),
		Private: private,
		Public:  private.Public().(ed25519.PublicKey),
	}, nil
}

// KeyPairFromBase64 decodes a seed from base64url or base64.
func KeyPairFromBase64(value string) (*KeyPair, error) {
	seed, err := core.DecodeKey(value, ed25519.SeedSize)
	if err != nil {
		return nil, err
	}
	return KeyPairFromSeed(seed)
}

// SeedBase64URL encodes the seed without padding.
func (k *KeyPair) SeedBase64URL() string {
	return base64.RawURLEncoding.EncodeToString(k.Seed)
}

// PublicBase64URL encodes the public key without padding.
func (k *KeyPair) PublicBase64URL() string {
	return base64.RawURLEncoding.EncodeToString(k.Public)
}

// Issuer mints entitlement tokens with an Ed25519 key.
type Issuer struct {
	Keys *KeyPair
}

// NewIssuerFor builds an issuer around an existing key pair.
func NewIssuerFor(keys *KeyPair) (*Issuer, error) {
	if keys == nil || len(keys.Private) != ed25519.PrivateKeySize {
		return nil, errors.New("a private key is required")
	}
	return &Issuer{Keys: keys}, nil
}

// NewIssuer builds an issuer from a seed.
func NewIssuer(seed []byte) (*Issuer, error) {
	keys, err := KeyPairFromSeed(seed)
	if err != nil {
		return nil, err
	}
	return &Issuer{Keys: keys}, nil
}

// Issue signs a token for subject, exp, and scope.
func (i *Issuer) Issue(subject string, expiry int64, scope string) (string, error) {
	return core.IssueEntitlement(i.Keys.Private, subject, expiry, scope)
}
