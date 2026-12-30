package core

import (
	"crypto/ed25519"
	"encoding/base64"
	"encoding/json"
	"os"
	"testing"
	"time"
)

type devVectors struct {
	RootPublicKeyB64 string `json:"root_public_key_b64"`
	RootSeedHex      string `json:"root_seed_hex"`
	Measurement      string `json:"measurement"`
	Nonce            string `json:"nonce"`
	SessionID        string `json:"session_id"`
	SessionPublicKey string `json:"session_public_key"`
	Valid            struct {
		Document  string `json:"document"`
		IssuedAt  int64  `json:"issued_at"`
		ExpiresAt int64  `json:"expires_at"`
	} `json:"valid"`
	Expired struct {
		Document  string `json:"document"`
		IssuedAt  int64  `json:"issued_at"`
		ExpiresAt int64  `json:"expires_at"`
	} `json:"expired"`
	DifferentMeasurement struct {
		Document  string `json:"document"`
		IssuedAt  int64  `json:"issued_at"`
		ExpiresAt int64  `json:"expires_at"`
	} `json:"different_measurement"`
}

type entitlementVectors struct {
	PublicKeyB64 string `json:"public_key_b64"`
	Scope        string `json:"scope"`
	Valid        struct {
		Token string `json:"token"`
		Exp   int64  `json:"exp"`
	} `json:"valid"`
	Expired struct {
		Token string `json:"token"`
		Exp   int64  `json:"exp"`
	} `json:"expired"`
	WrongScope struct {
		Token string `json:"token"`
	} `json:"wrong_scope"`
	BadSignature struct {
		Token string `json:"token"`
	} `json:"bad_signature"`
	MissingSub struct {
		Token string `json:"token"`
	} `json:"missing_sub"`
}

func loadDevVectors(t *testing.T) devVectors {
	t.Helper()
	raw, err := os.ReadFile("../spec/vectors/dev-attestation.json")
	if err != nil {
		t.Fatalf("read vectors: %v", err)
	}
	var vectors devVectors
	if err := json.Unmarshal(raw, &vectors); err != nil {
		t.Fatalf("parse vectors: %v", err)
	}
	return vectors
}

func loadEntitlementVectors(t *testing.T) entitlementVectors {
	t.Helper()
	raw, err := os.ReadFile("../spec/vectors/entitlement.json")
	if err != nil {
		t.Fatalf("read vectors: %v", err)
	}
	var vectors entitlementVectors
	if err := json.Unmarshal(raw, &vectors); err != nil {
		t.Fatalf("parse vectors: %v", err)
	}
	return vectors
}

func decodeVector(t *testing.T, value string) []byte {
	t.Helper()
	decoded, err := base64.StdEncoding.DecodeString(value)
	if err != nil {
		t.Fatalf("decode: %v", err)
	}
	return decoded
}

func (v devVectors) expectation(t *testing.T) DevExpectation {
	t.Helper()
	nonce, err := decodeBase64URLExact(v.Nonce, NonceLen)
	if err != nil {
		t.Fatalf("nonce: %v", err)
	}
	sessionID, err := decodeBase64URLExact(v.SessionID, SessionIDLen)
	if err != nil {
		t.Fatalf("session id: %v", err)
	}
	publicKey, err := decodeBase64URLExact(v.SessionPublicKey, KeyLen)
	if err != nil {
		t.Fatalf("session key: %v", err)
	}
	return DevExpectation{
		Nonce:            nonce,
		SessionID:        sessionID,
		SessionPublicKey: publicKey,
		Measurement:      v.Measurement,
	}
}

func (v devVectors) root(t *testing.T) ed25519.PublicKey {
	t.Helper()
	raw, err := base64.RawURLEncoding.DecodeString(v.RootPublicKeyB64)
	if err != nil {
		t.Fatalf("root: %v", err)
	}
	return ed25519.PublicKey(raw)
}

func TestDevVectorVerifies(t *testing.T) {
	vectors := loadDevVectors(t)
	now := time.Unix(vectors.Valid.IssuedAt+1, 0)
	payload, err := VerifyDevDocument(
		decodeVector(t, vectors.Valid.Document),
		vectors.root(t),
		vectors.expectation(t),
		now,
		ClockSkewSeconds*time.Second,
	)
	if err != nil {
		t.Fatalf("verify: %v", err)
	}
	if payload.Measurement != vectors.Measurement {
		t.Fatalf("measurement = %q", payload.Measurement)
	}
	if payload.ExpiresAt != vectors.Valid.ExpiresAt {
		t.Fatalf("expiry = %d", payload.ExpiresAt)
	}
}

func TestDevVectorRejections(t *testing.T) {
	vectors := loadDevVectors(t)
	document := decodeVector(t, vectors.Valid.Document)
	now := time.Unix(vectors.Valid.IssuedAt+1, 0)

	unsigned := append([]byte{}, document...)
	unsigned[len(unsigned)/2] ^= 0x01
	if _, err := VerifyDevDocument(unsigned, vectors.root(t), vectors.expectation(t), now, ClockSkewSeconds*time.Second); err == nil {
		t.Fatal("a tampered document must be rejected")
	}

	otherRoot := ed25519.NewKeyFromSeed(bytesRepeat(0x11)).Public().(ed25519.PublicKey)
	if _, err := VerifyDevDocument(document, otherRoot, vectors.expectation(t), now, ClockSkewSeconds*time.Second); err == nil {
		t.Fatal("a document from another root must be rejected")
	}

	expiredNow := time.Unix(vectors.Valid.ExpiresAt+ClockSkewSeconds+1, 0)
	if _, err := VerifyDevDocument(document, vectors.root(t), vectors.expectation(t), expiredNow, ClockSkewSeconds*time.Second); err == nil {
		t.Fatal("an expired document must be rejected")
	}

	wrongMeasurement, err := VerifyDevDocument(
		decodeVector(t, vectors.DifferentMeasurement.Document),
		vectors.root(t),
		vectors.expectation(t),
		time.Unix(vectors.DifferentMeasurement.IssuedAt+1, 0),
		ClockSkewSeconds*time.Second,
	)
	if err == nil {
		t.Fatalf("a document with another measurement must be rejected: %+v", wrongMeasurement)
	}

	wrongNonce := vectors.expectation(t)
	wrongNonce.Nonce = bytesRepeat(0x22)
	if _, err := VerifyDevDocument(document, vectors.root(t), wrongNonce, now, ClockSkewSeconds*time.Second); err == nil {
		t.Fatal("a wrong nonce must be rejected")
	}

	wrongSession := vectors.expectation(t)
	wrongSession.SessionPublicKey = bytesRepeat(0x23)
	if _, err := VerifyDevDocument(document, vectors.root(t), wrongSession, now, ClockSkewSeconds*time.Second); err == nil {
		t.Fatal("a wrong session key must be rejected")
	}

	if _, err := VerifyDevDocument(document, nil, vectors.expectation(t), now, ClockSkewSeconds*time.Second); err == nil {
		t.Fatal("a missing root must be rejected")
	}
}

func TestEntitlementVectors(t *testing.T) {
	vectors := loadEntitlementVectors(t)
	publicKey, err := decodeBase64URL(vectors.PublicKeyB64)
	if err != nil {
		t.Fatalf("public key: %v", err)
	}
	now := time.Unix(1700000000, 0)

	claims, err := verifyEntitlement(vectors.Valid.Token, ed25519.PublicKey(publicKey), now, vectors.Scope)
	if err != nil {
		t.Fatalf("valid token: %v", err)
	}
	if claims.Subject != "user-test-1" || claims.Expiry != vectors.Valid.Exp {
		t.Fatalf("claims = %+v", claims)
	}

	if _, err := verifyEntitlement(vectors.Expired.Token, ed25519.PublicKey(publicKey), time.Unix(vectors.Expired.Exp+1, 0), vectors.Scope); err == nil {
		t.Fatal("an expired token must be rejected")
	}
	if _, err := verifyEntitlement(vectors.WrongScope.Token, ed25519.PublicKey(publicKey), now, vectors.Scope); err == nil {
		t.Fatal("a wrong scope must be rejected")
	}
	if _, err := verifyEntitlement(vectors.BadSignature.Token, ed25519.PublicKey(publicKey), now, vectors.Scope); err == nil {
		t.Fatal("a bad signature must be rejected")
	}
	if _, err := verifyEntitlement(vectors.MissingSub.Token, ed25519.PublicKey(publicKey), now, vectors.Scope); err == nil {
		t.Fatal("a missing subject must be rejected")
	}
	if _, err := verifyEntitlement(vectors.Valid.Token, nil, now, vectors.Scope); err == nil {
		t.Fatal("a missing key must be rejected")
	}
}

func bytesRepeat(value byte) []byte {
	buffer := make([]byte, KeyLen)
	for index := range buffer {
		buffer[index] = value
	}
	return buffer
}
