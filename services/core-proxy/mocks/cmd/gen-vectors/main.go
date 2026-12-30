//go:build !nitro

package main

// Command gen-vectors regenerates the known-answer vectors in spec/vectors.
//
// The seeds are fixed and public. They exist so the Rust client and the Go core
// agree on the bytes; they are not production keys.
import (
	"crypto/aes"
	"crypto/cipher"
	"crypto/ed25519"
	"crypto/sha256"
	"encoding/base64"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"

	"golang.org/x/crypto/hkdf"

	"cottage.ai/core-proxy/core"
	"cottage.ai/core-proxy/mocks"
)

const devMeasurement = "dev-measurement-v1"

func main() {
	if err := run(); err != nil {
		fmt.Fprintf(os.Stderr, "gen-vectors: %v\n", err)
		os.Exit(1)
	}
}

func run() error {
	rootDir, err := repoRoot()
	if err != nil {
		return err
	}

	entitlementSeed := seedFrom(0x00)
	issuer, err := mocks.NewIssuer(entitlementSeed)
	if err != nil {
		return err
	}
	entitlement, err := buildEntitlementVectors(issuer, entitlementSeed)
	if err != nil {
		return err
	}
	if err := writeJSON(filepath.Join(rootDir, "spec/vectors/entitlement.json"), entitlement); err != nil {
		return err
	}

	dev, err := buildDevVectors()
	if err != nil {
		return err
	}
	if err := writeJSON(filepath.Join(rootDir, "spec/vectors/dev-attestation.json"), dev); err != nil {
		return err
	}

	session, err := buildSessionVectors()
	if err != nil {
		return err
	}
	return writeJSON(filepath.Join(rootDir, "spec/vectors/session.json"), session)
}

func repoRoot() (string, error) {
	directory, err := os.Getwd()
	if err != nil {
		return "", err
	}
	for {
		if _, err := os.Stat(filepath.Join(directory, "spec")); err == nil {
			if _, err := os.Stat(filepath.Join(directory, "go.mod")); err == nil {
				return directory, nil
			}
		}
		parent := filepath.Dir(directory)
		if parent == directory {
			return "", fmt.Errorf("run this from inside services/core-proxy")
		}
		directory = parent
	}
}

func seedFrom(start byte) []byte {
	seed := make([]byte, ed25519.SeedSize)
	for index := range seed {
		seed[index] = start + byte(index)
	}
	return seed
}

type entitlementVectors struct {
	Note         string    `json:"note"`
	SeedHex      string    `json:"seed_hex"`
	PublicKeyB64 string    `json:"public_key_b64"`
	Scope        string    `json:"scope"`
	Valid        tokenCase `json:"valid"`
	Expired      tokenCase `json:"expired"`
	WrongScope   tokenCase `json:"wrong_scope"`
	BadSignature tokenCase `json:"bad_signature"`
	MissingSub   tokenCase `json:"missing_sub"`
}

type tokenCase struct {
	Token string `json:"token"`
	Sub   string `json:"sub,omitempty"`
	Exp   int64  `json:"exp"`
	Scope string `json:"scope,omitempty"`
}

func buildEntitlementVectors(issuer *mocks.Issuer, seed []byte) (*entitlementVectors, error) {
	const farFuture = int64(4102444800) // 2100-01-01
	valid, err := issuer.Issue("user-test-1", farFuture, "chat")
	if err != nil {
		return nil, err
	}
	expired, err := issuer.Issue("user-test-1", 1000000000, "chat")
	if err != nil {
		return nil, err
	}
	wrongScope, err := issuer.Issue("user-test-1", farFuture, "admin")
	if err != nil {
		return nil, err
	}
	missingSub, err := issuer.Issue("", farFuture, "chat")
	if err != nil {
		return nil, err
	}

	// Re-sign the same payload with a different key: the token stays
	// well-formed and only the signature is wrong.
	bad, err := wrongSignature(valid)
	if err != nil {
		return nil, err
	}

	return &entitlementVectors{
		Note:         "Fixed Ed25519 test seed. Public test material, not a production key.",
		SeedHex:      hex.EncodeToString(seed),
		PublicKeyB64: issuer.Keys.PublicBase64URL(),
		Scope:        "chat",
		Valid:        tokenCase{Token: valid, Sub: "user-test-1", Exp: farFuture, Scope: "chat"},
		Expired:      tokenCase{Token: expired, Exp: 1000000000, Scope: "chat"},
		WrongScope:   tokenCase{Token: wrongScope, Exp: farFuture, Scope: "admin"},
		BadSignature: tokenCase{Token: bad, Exp: farFuture, Scope: "chat"},
		MissingSub:   tokenCase{Token: missingSub, Exp: farFuture, Scope: "chat"},
	}, nil
}

func wrongSignature(token string) (string, error) {
	payloadPart, _, found := strings.Cut(token, ".")
	if !found {
		return "", fmt.Errorf("token has no separator")
	}
	payload, err := base64.RawURLEncoding.DecodeString(payloadPart)
	if err != nil {
		return "", err
	}
	other, err := mocks.KeyPairFromSeed(seedFrom(0x80))
	if err != nil {
		return "", err
	}
	signature := ed25519.Sign(other.Private, payload)
	return payloadPart + "." + base64.RawURLEncoding.EncodeToString(signature), nil
}

type devVectors struct {
	Note                 string            `json:"note"`
	RootSeedHex          string            `json:"root_seed_hex"`
	RootSeedB64URL       string            `json:"root_seed_b64url"`
	RootSeedB64          string            `json:"root_seed_b64"`
	RootPublicKeyB64     string            `json:"root_public_key_b64"`
	RootPublicKeyB64Std  string            `json:"root_public_key_b64_std"`
	RootPublicKeyHex     string            `json:"root_public_key_hex"`
	Measurement          string            `json:"measurement"`
	Nonce                string            `json:"nonce"`
	SessionID            string            `json:"session_id"`
	SessionPublicKey     string            `json:"session_public_key"`
	Valid                devVectorDocument `json:"valid"`
	Expired              devVectorDocument `json:"expired"`
	DifferentMeasurement devVectorDocument `json:"different_measurement"`
}

type devVectorDocument struct {
	Document  string `json:"document"`
	IssuedAt  int64  `json:"issued_at"`
	ExpiresAt int64  `json:"expires_at"`
}

func buildDevVectors() (*devVectors, error) {
	rootSeed := seedFrom(0x40)
	root := ed25519.NewKeyFromSeed(rootSeed)

	nonce := make([]byte, core.NonceLen)
	for index := range nonce {
		nonce[index] = byte(index)
	}
	sessionID := make([]byte, core.SessionIDLen)
	for index := range sessionID {
		sessionID[index] = 0xa0 + byte(index)
	}
	sessionPublicKey := make([]byte, core.KeyLen)
	for index := range sessionPublicKey {
		sessionPublicKey[index] = 0x01 + byte(index)
	}

	const issuedAt = int64(1700000000)
	build := func(measurement string, expiresAt int64) (devVectorDocument, error) {
		payload := core.DevPayload{
			Version:          core.Version,
			Mode:             "dev",
			Nonce:            base64.RawURLEncoding.EncodeToString(nonce),
			SessionID:        base64.RawURLEncoding.EncodeToString(sessionID),
			SessionPublicKey: base64.RawURLEncoding.EncodeToString(sessionPublicKey),
			Measurement:      measurement,
			IssuedAt:         issuedAt,
			ExpiresAt:        expiresAt,
		}
		document, err := core.SignDevDocument(root, payload)
		if err != nil {
			return devVectorDocument{}, err
		}
		return devVectorDocument{
			Document:  base64.StdEncoding.EncodeToString(document),
			IssuedAt:  issuedAt,
			ExpiresAt: expiresAt,
		}, nil
	}

	valid, err := build(devMeasurement, issuedAt+300)
	if err != nil {
		return nil, err
	}
	expired, err := build(devMeasurement, issuedAt+10)
	if err != nil {
		return nil, err
	}
	different, err := build("rogue-measurement", issuedAt+300)
	if err != nil {
		return nil, err
	}

	return &devVectors{
		Note:                 "Fixed Ed25519 test root. Public test material, not a production key. Dev only, never deploy: no release binary may trust this root or the measurement below.",
		RootSeedHex:          hex.EncodeToString(rootSeed),
		RootSeedB64URL:       base64.RawURLEncoding.EncodeToString(rootSeed),
		RootSeedB64:          base64.StdEncoding.EncodeToString(rootSeed),
		RootPublicKeyB64:     base64.RawURLEncoding.EncodeToString(root.Public().(ed25519.PublicKey)),
		RootPublicKeyB64Std:  base64.StdEncoding.EncodeToString(root.Public().(ed25519.PublicKey)),
		RootPublicKeyHex:     hex.EncodeToString(root.Public().(ed25519.PublicKey)),
		Measurement:          devMeasurement,
		Nonce:                base64.RawURLEncoding.EncodeToString(nonce),
		SessionID:            base64.RawURLEncoding.EncodeToString(sessionID),
		SessionPublicKey:     base64.RawURLEncoding.EncodeToString(sessionPublicKey),
		Valid:                valid,
		Expired:              expired,
		DifferentMeasurement: different,
	}, nil
}

// sessionVectors is the known-answer vector for the key schedule and sealing.
//
// Both halves of the protocol derive the directional keys from the exported
// HPKE secret and then seal with AES-256-GCM at nonce 0. This vector fixes both
// steps, so a change to either language shows up as a failing test rather than
// as an interoperability bug.
type sessionVectors struct {
	Note         string       `json:"note"`
	SharedSecret string       `json:"shared_secret"`
	SessionID    string       `json:"session_id"`
	C2SKey       string       `json:"c2s_key"`
	S2CKey       string       `json:"s2c_key"`
	Request      sealedVector `json:"request"`
	Response     sealedVector `json:"response"`
}

type sealedVector struct {
	Plaintext  string `json:"plaintext"`
	Nonce      string `json:"nonce,omitempty"`
	AAD        string `json:"aad"`
	Ciphertext string `json:"ciphertext"`
	Frame      string `json:"frame,omitempty"`
	Sequence   uint64 `json:"sequence,omitempty"`
}

func buildSessionVectors() (*sessionVectors, error) {
	sharedSecret := make([]byte, core.KeyLen)
	for index := range sharedSecret {
		sharedSecret[index] = 0x80 + byte(index)
	}
	sessionID := make([]byte, core.SessionIDLen)
	for index := range sessionID {
		sessionID[index] = 0xa0 + byte(index)
	}

	c2sKey, err := deriveDirectionKey(sharedSecret, sessionID, core.C2SInfo)
	if err != nil {
		return nil, err
	}
	s2cKey, err := deriveDirectionKey(sharedSecret, sessionID, core.S2CInfo)
	if err != nil {
		return nil, err
	}

	requestPlaintext := []byte(`{"version":1,"request_id":"00000000-0000-4000-8000-000000000000","issued_at":1700000000,"token":"vector.token","route":"chat","body":{}}`)
	requestAAD := append(append([]byte{}, sessionID...), core.AADRequest...)
	requestCiphertext, err := sealDirectionKey(c2sKey, gcmNonce(0), requestAAD, requestPlaintext)
	if err != nil {
		return nil, err
	}

	// Response frames carry a random 12-byte nonce on the wire. The vector
	// fixes one so both languages can assert the exact frame bytes.
	responseNonce := make([]byte, core.FrameNonceLen)
	for index := range responseNonce {
		responseNonce[index] = 0x70 + byte(index)
	}
	responsePlaintext := []byte(`{"version":1,"status":200,"headers":{"content-type":"text/event-stream"}}`)
	responseAAD := append(append([]byte{}, sessionID...), core.AADResponse...)
	responseAAD = binary.BigEndian.AppendUint64(responseAAD, 0)
	responseCiphertext, err := sealDirectionKey(s2cKey, responseNonce, responseAAD, responsePlaintext)
	if err != nil {
		return nil, err
	}
	responseBody := append(append([]byte{}, responseNonce...), responseCiphertext...)
	frame := binary.BigEndian.AppendUint32(nil, uint32(len(responseBody)))
	frame = append(frame, responseBody...)

	return &sessionVectors{
		Note:         "Fixed session key schedule and sealing vector. Public test material, not a production key.",
		SharedSecret: base64.RawURLEncoding.EncodeToString(sharedSecret),
		SessionID:    base64.RawURLEncoding.EncodeToString(sessionID),
		C2SKey:       base64.RawURLEncoding.EncodeToString(c2sKey),
		S2CKey:       base64.RawURLEncoding.EncodeToString(s2cKey),
		Request: sealedVector{
			Plaintext:  base64.StdEncoding.EncodeToString(requestPlaintext),
			AAD:        base64.StdEncoding.EncodeToString(requestAAD),
			Ciphertext: base64.StdEncoding.EncodeToString(requestCiphertext),
		},
		Response: sealedVector{
			Plaintext:  base64.StdEncoding.EncodeToString(responsePlaintext),
			Nonce:      base64.StdEncoding.EncodeToString(responseNonce),
			AAD:        base64.StdEncoding.EncodeToString(responseAAD),
			Ciphertext: base64.StdEncoding.EncodeToString(responseCiphertext),
			Frame:      base64.StdEncoding.EncodeToString(frame),
			Sequence:   0,
		},
	}, nil
}

func deriveDirectionKey(secret, sessionID []byte, info string) ([]byte, error) {
	reader := hkdf.New(sha256.New, secret, sessionID, []byte(info))
	key := make([]byte, core.KeyLen)
	if _, err := reader.Read(key); err != nil {
		return nil, err
	}
	return key, nil
}

func sealDirectionKey(key, nonce, aad, plaintext []byte) ([]byte, error) {
	block, err := aes.NewCipher(key)
	if err != nil {
		return nil, err
	}
	aead, err := cipher.NewGCM(block)
	if err != nil {
		return nil, err
	}
	return aead.Seal(nil, nonce, plaintext, aad), nil
}

// gcmNonce builds the 12-byte request nonce: four zero bytes then the
// sequence, as the request direction fixes it at 0.
func gcmNonce(sequence uint64) []byte {
	nonce := make([]byte, 12)
	binary.BigEndian.PutUint64(nonce[4:], sequence)
	return nonce
}

func writeJSON(path string, value any) error {
	encoded, err := json.MarshalIndent(value, "", "  ")
	if err != nil {
		return err
	}
	encoded = append(encoded, '\n')
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		return err
	}
	return os.WriteFile(path, encoded, 0o644)
}
