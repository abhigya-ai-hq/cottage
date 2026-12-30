package core

// The Go half of the cross-language key-schedule vector. The Rust half is in
// `crates/protocol/src/session.rs`. Both must agree with
// `spec/vectors/session.json`, which is generated from the same rules by
// `mocks/cmd/gen-vectors`.

import (
	"encoding/base64"
	"encoding/json"
	"os"
	"testing"
)

type sessionVectors struct {
	SharedSecret string `json:"shared_secret"`
	SessionID    string `json:"session_id"`
	C2SKey       string `json:"c2s_key"`
	S2CKey       string `json:"s2c_key"`
	Request      struct {
		Plaintext  string `json:"plaintext"`
		AAD        string `json:"aad"`
		Ciphertext string `json:"ciphertext"`
	} `json:"request"`
	Response struct {
		Plaintext  string `json:"plaintext"`
		Nonce      string `json:"nonce"`
		AAD        string `json:"aad"`
		Ciphertext string `json:"ciphertext"`
		Frame      string `json:"frame"`
	} `json:"response"`
}

func loadSessionVectors(t *testing.T) sessionVectors {
	t.Helper()
	raw, err := os.ReadFile("../spec/vectors/session.json")
	if err != nil {
		t.Fatalf("session vectors: %v", err)
	}
	var vectors sessionVectors
	if err := json.Unmarshal(raw, &vectors); err != nil {
		t.Fatalf("session vectors: %v", err)
	}
	return vectors
}

func decodeB64URL(t *testing.T, value string) []byte {
	t.Helper()
	decoded, err := base64.RawURLEncoding.DecodeString(value)
	if err != nil {
		t.Fatalf("base64url: %v", err)
	}
	return decoded
}

func decodeB64(t *testing.T, value string) []byte {
	t.Helper()
	decoded, err := base64.StdEncoding.DecodeString(value)
	if err != nil {
		t.Fatalf("base64: %v", err)
	}
	return decoded
}

func TestSessionVectorKeySchedule(t *testing.T) {
	vectors := loadSessionVectors(t)
	secret := decodeB64URL(t, vectors.SharedSecret)
	sessionID := decodeB64URL(t, vectors.SessionID)

	c2s, err := hkdfSHA256(secret, sessionID, []byte(C2SInfo), AEADKeyLen)
	if err != nil {
		t.Fatalf("c2s: %v", err)
	}
	s2c, err := hkdfSHA256(secret, sessionID, []byte(S2CInfo), AEADKeyLen)
	if err != nil {
		t.Fatalf("s2c: %v", err)
	}
	if got, want := base64.RawURLEncoding.EncodeToString(c2s), vectors.C2SKey; got != want {
		t.Fatalf("c2s key = %q, want %q", got, want)
	}
	if got, want := base64.RawURLEncoding.EncodeToString(s2c), vectors.S2CKey; got != want {
		t.Fatalf("s2c key = %q, want %q", got, want)
	}
}

func TestSessionVectorRequestSeal(t *testing.T) {
	vectors := loadSessionVectors(t)
	secret := decodeB64URL(t, vectors.SharedSecret)
	sessionID := decodeB64URL(t, vectors.SessionID)
	c2sKey, err := hkdfSHA256(secret, sessionID, []byte(C2SInfo), AEADKeyLen)
	if err != nil {
		t.Fatalf("c2s: %v", err)
	}
	aead, err := newGCM(c2sKey)
	if err != nil {
		t.Fatalf("gcm: %v", err)
	}
	plaintext := decodeB64(t, vectors.Request.Plaintext)
	aad := decodeB64(t, vectors.Request.AAD)
	if want := requestAAD(sessionID); !sameBytes(aad, want) {
		t.Fatalf("request AAD = %x, want %x", aad, want)
	}
	sealed := aead.Seal(nil, gcmNonce(0), plaintext, aad)
	if got, want := base64.StdEncoding.EncodeToString(sealed), vectors.Request.Ciphertext; got != want {
		t.Fatalf("request ciphertext = %q, want %q", got, want)
	}
	opened, err := aead.Open(nil, gcmNonce(0), sealed, aad)
	if err != nil {
		t.Fatalf("open: %v", err)
	}
	if !sameBytes(opened, plaintext) {
		t.Fatal("the request did not round trip")
	}
}

func TestSessionVectorResponseFrame(t *testing.T) {
	vectors := loadSessionVectors(t)
	secret := decodeB64URL(t, vectors.SharedSecret)
	sessionID := decodeB64URL(t, vectors.SessionID)
	s2cKey, err := hkdfSHA256(secret, sessionID, []byte(S2CInfo), AEADKeyLen)
	if err != nil {
		t.Fatalf("s2c: %v", err)
	}
	aead, err := newGCM(s2cKey)
	if err != nil {
		t.Fatalf("gcm: %v", err)
	}
	plaintext := decodeB64(t, vectors.Response.Plaintext)
	aad := decodeB64(t, vectors.Response.AAD)
	if want := responseAAD(sessionID, 0); !sameBytes(aad, want) {
		t.Fatalf("response AAD = %x, want %x", aad, want)
	}
	nonce := decodeB64(t, vectors.Response.Nonce)
	if len(nonce) != FrameNonceLen {
		t.Fatalf("response nonce length = %d, want %d", len(nonce), FrameNonceLen)
	}
	ciphertext := aead.Seal(nil, nonce, plaintext, aad)
	if got, want := base64.StdEncoding.EncodeToString(ciphertext), vectors.Response.Ciphertext; got != want {
		t.Fatalf("response ciphertext = %q, want %q", got, want)
	}
	body := append(append([]byte{}, nonce...), ciphertext...)
	frame := append(frameHeader(len(body)), body...)
	if got, want := base64.StdEncoding.EncodeToString(frame), vectors.Response.Frame; got != want {
		t.Fatalf("response frame = %q, want %q", got, want)
	}
}

func sameBytes(left, right []byte) bool {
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
