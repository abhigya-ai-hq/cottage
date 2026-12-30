// Package core is the Cottage core proxy: the only component that sees
// plaintext. It runs inside the TEE, serves `/attestation`, unseals one
// request envelope, verifies the entitlement token, calls the upstream, and
// seals the response.
//
// The wire contract is `spec/protocol.md`.
package core

import (
	"crypto/aes"
	"crypto/cipher"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"encoding/binary"
	"errors"
	"fmt"
)

// Protocol constants. Keep in sync with `spec/protocol.md`.
const (
	// Version is the protocol version in documents and envelopes.
	Version = 1
	// HPKEInfo is the HPKE `info` string for SetupBaseS/R.
	HPKEInfo = "confide/core/v1"
	// ExportLabel is the HPKE exporter label for the session secret.
	ExportLabel = "confide/core/v1"
	// C2SInfo is the HKDF info for the client-to-core key.
	C2SInfo = "confide/core/v1/c2s"
	// S2CInfo is the HKDF info for the core-to-client key.
	S2CInfo = "confide/core/v1/s2c"
	// AADRequest is the ASCII suffix of a request AAD.
	AADRequest = "req"
	// AADResponse is the ASCII suffix of a response frame AAD.
	AADResponse = "res"

	// SessionIDLen is the length of a session id.
	SessionIDLen = 16
	// NonceLen is the length of an attestation nonce.
	NonceLen = 32
	// KeyLen is the length of an X25519 or Ed25519 key.
	KeyLen = 32
	// AEADKeyLen is the length of an AES-256-GCM key.
	AEADKeyLen = 32
	// AEADTagLen is the length of a GCM tag.
	AEADTagLen = 16

	// MaxSealedRequest is the largest sealed request body accepted.
	MaxSealedRequest = 4 << 20
	// MaxFramePlaintext is the largest plaintext the core frames at a time.
	MaxFramePlaintext = 32 << 10
	// MaxFrameCiphertext is the largest ciphertext in one frame body.
	MaxFrameCiphertext = 64 << 10
	// FrameNonceLen is the length of the random nonce that prefixes a frame.
	FrameNonceLen = 12
	// MaxFrameBody is the largest frame body a reader accepts: the random
	// nonce followed by the ciphertext.
	MaxFrameBody = FrameNonceLen + MaxFrameCiphertext

	// HeaderSession carries the base64url session id.
	HeaderSession = "X-Confide-Session"
	// HeaderEnc carries the base64url encapsulated HPKE key.
	HeaderEnc = "X-Confide-Enc"

	// ContentTypeEnvelope is the request body type.
	ContentTypeEnvelope = "application/x-confide-envelope"
	// ContentTypeFrames is the response body type.
	ContentTypeFrames = "application/x-confide-frames"
)

// Envelope and attestation field limits.
const (
	// ClockSkewSeconds is the allowed clock difference for issued_at.
	ClockSkewSeconds = 300
	// AttestationTTLSeconds is the validity of a fresh attestation.
	AttestationTTLSeconds = 300
	// ReplayTTLSeconds is how long a request id is remembered.
	ReplayTTLSeconds = 600
	// ReplayCapacity bounds the replay cache.
	ReplayCapacity = 100000
	// EncCapacity bounds the single-use `enc` set. It is separate from
	// ReplayCapacity so unauthenticated `enc` inserts cannot evict request ids.
	EncCapacity = 100000
	// EncTTLSeconds is how long a single-use `enc` marker lives.
	//
	// It must be strictly greater than twice the ±300 s `issued_at` bound plus
	// the gap between the claim and the stale check. A request stamped at the
	// maximum future skew is still inside its own ±300 s window just after
	// claim+600 s, so a shorter TTL would let a captured body be forwarded
	// again once its request id had been evicted. Three times the skew leaves
	// 300 s of margin.
	EncTTLSeconds = 3 * ClockSkewSeconds
	// MaxTokenLen bounds an entitlement token.
	MaxTokenLen = 4 << 10
)

// Errors that map onto sealed error codes.
var (
	// ErrUnavailable means the upstream could not be reached or verified.
	ErrUnavailable = errors.New("upstream unavailable")
	// ErrUpstreamStatus means the upstream answered with a non-2xx status.
	ErrUpstreamStatus = errors.New("upstream returned an error")
)

// wireAttestation is the JSON form of `/attestation`.
type wireAttestation struct {
	Version             int    `json:"version"`
	Mode                string `json:"mode"`
	SessionID           string `json:"session_id"`
	SessionPublicKey    string `json:"session_public_key"`
	AttestationDocument string `json:"attestation_document"`
	ExpiresAt           int64  `json:"expires_at"`
}

func encodeBase64URL(data []byte) string {
	return base64.RawURLEncoding.EncodeToString(data)
}

func decodeBase64URL(value string) ([]byte, error) {
	return base64.RawURLEncoding.DecodeString(value)
}

func decodeBase64URLExact(value string, length int) ([]byte, error) {
	decoded, err := decodeBase64URL(value)
	if err != nil {
		return nil, err
	}
	if len(decoded) != length {
		return nil, errors.New("unexpected length")
	}
	return decoded, nil
}

func decodeBase64Std(value string) ([]byte, error) {
	return base64.StdEncoding.DecodeString(value)
}

func encodeBase64Std(data []byte) string {
	return base64.StdEncoding.EncodeToString(data)
}

// DecodeKey decodes a key from base64url or standard base64 and requires an
// exact length.
func DecodeKey(value string, size int) ([]byte, error) {
	if decoded, err := decodeBase64URL(value); err == nil && len(decoded) == size {
		return decoded, nil
	}
	decoded, err := decodeBase64Std(value)
	if err != nil {
		return nil, errors.New("key is not base64")
	}
	if len(decoded) != size {
		return nil, fmt.Errorf("key must be %d bytes", size)
	}
	return decoded, nil
}

// hkdfSHA256 derives length bytes of key material from ikm, salt, and info.
// length must not exceed 32, which is all the protocol needs (RFC 5869 with a
// single expansion block).
func hkdfSHA256(ikm, salt, info []byte, length int) ([]byte, error) {
	if length <= 0 || length > sha256.Size {
		return nil, errors.New("hkdf: length out of range")
	}
	extract := hmac.New(sha256.New, salt)
	extract.Write(ikm)
	prk := extract.Sum(nil)
	expand := hmac.New(sha256.New, prk)
	expand.Write(info)
	expand.Write([]byte{0x01})
	out := expand.Sum(nil)
	return out[:length], nil
}

// gcmNonce builds the 12-byte nonce: four zero bytes then the sequence.
func gcmNonce(sequence uint64) []byte {
	nonce := make([]byte, 12)
	binary.BigEndian.PutUint64(nonce[4:], sequence)
	return nonce
}

func requestAAD(sessionID []byte) []byte {
	aad := make([]byte, 0, len(sessionID)+len(AADRequest))
	aad = append(aad, sessionID...)
	aad = append(aad, AADRequest...)
	return aad
}

func responseAAD(sessionID []byte, sequence uint64) []byte {
	aad := make([]byte, 0, len(sessionID)+len(AADResponse)+8)
	aad = append(aad, sessionID...)
	aad = append(aad, AADResponse...)
	aad = binary.BigEndian.AppendUint64(aad, sequence)
	return aad
}

func newGCM(key []byte) (cipher.AEAD, error) {
	block, err := aes.NewCipher(key)
	if err != nil {
		return nil, err
	}
	return cipher.NewGCM(block)
}

// frameHeader is the 4-byte big-endian length prefix of one response frame.
func frameHeader(length int) []byte {
	return binary.BigEndian.AppendUint32(nil, uint32(length))
}

// wipe zeroes a byte slice after use. Go cannot guarantee the compiler keeps
// this, but it removes the plaintext from the buffer that held it.
func wipe(data []byte) {
	for index := range data {
		data[index] = 0
	}
}
