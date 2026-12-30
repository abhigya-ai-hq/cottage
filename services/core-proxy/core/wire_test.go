package core

import (
	"bytes"
	"encoding/hex"
	"testing"
	"time"
)

func TestHKDFMatchesRFC5869Case1(t *testing.T) {
	ikm := bytes.Repeat([]byte{0x0b}, 22)
	salt, _ := hex.DecodeString("000102030405060708090a0b0c")
	info, _ := hex.DecodeString("f0f1f2f3f4f5f6f7f8f9")
	want := "3cb25f25faacd57a90434f64d0362f2a2d2d0a90cf1a5a4c5db02d56ecc4c5bf"

	got, err := hkdfSHA256(ikm, salt, info, 32)
	if err != nil {
		t.Fatalf("hkdf: %v", err)
	}
	if hex.EncodeToString(got) != want {
		t.Fatalf("hkdf mismatch: got %s", hex.EncodeToString(got))
	}
	if _, err := hkdfSHA256(ikm, salt, info, 33); err == nil {
		t.Fatal("hkdf must reject a length over one block")
	}
}

func TestGCMNonceAndAAD(t *testing.T) {
	nonce := gcmNonce(1)
	if !bytes.Equal(nonce[:4], []byte{0, 0, 0, 0}) {
		t.Fatalf("nonce prefix must be zero: %x", nonce)
	}
	if !bytes.Equal(nonce[4:], []byte{0, 0, 0, 0, 0, 0, 0, 1}) {
		t.Fatalf("nonce suffix must be the sequence: %x", nonce)
	}
	sessionID := []byte{1, 2, 3}
	if !bytes.Equal(requestAAD(sessionID), append(append([]byte{}, sessionID...), 'r', 'e', 'q')) {
		t.Fatal("request AAD must be session id then req")
	}
	response := responseAAD(sessionID, 7)
	if !bytes.Equal(response[:3], sessionID) {
		t.Fatal("response AAD must start with the session id")
	}
	if !bytes.Equal(response[3:6], []byte("res")) {
		t.Fatal("response AAD must carry res")
	}
	if !bytes.Equal(response[6:], []byte{0, 0, 0, 0, 0, 0, 0, 7}) {
		t.Fatal("response AAD must end with the sequence")
	}
}

func TestEnvelopePreservesBodyBytes(t *testing.T) {
	body := []byte(`{ "model":"m",  "stream":true }`)
	requestID := "00000000-0000-4000-8000-000000000000"
	envelope, err := buildEnvelope(RouteChat, requestID, 1700000000, "abc.def", body)
	if err != nil {
		t.Fatalf("build: %v", err)
	}
	parsed, err := parseEnvelope(envelope)
	if err != nil {
		t.Fatalf("parse: %v", err)
	}
	if !bytes.Equal(parsed.Body, body) {
		t.Fatalf("body changed: %q", parsed.Body)
	}
	if parsed.RequestID != requestID || parsed.IssuedAt != 1700000000 || parsed.Token != "abc.def" {
		t.Fatalf("envelope fields changed: %+v", parsed)
	}
}

func TestEnvelopeRejectsUnsafeFields(t *testing.T) {
	body := []byte(`{}`)
	if _, err := buildEnvelope(RouteChat, "not-a-uuid", 0, "abc.def", body); err == nil {
		t.Fatal("non-uuid request id must be rejected")
	}
	if _, err := buildEnvelope(RouteChat, "00000000-0000-4000-8000-000000000000", 0, "abc\"def", body); err == nil {
		t.Fatal("a token with a quote must be rejected")
	}
	if _, err := buildEnvelope(RouteChat, "00000000-0000-4000-8000-000000000000", 0, "abc.def", []byte("[]")); err == nil {
		t.Fatal("a non-object body must be rejected")
	}
	tooBig := append([]byte{'{'}, bytes.Repeat([]byte{'a'}, MaxSealedRequest)...)
	if _, err := buildEnvelope(RouteChat, "00000000-0000-4000-8000-000000000000", 0, "abc.def", tooBig); err == nil {
		t.Fatal("an oversized body must be rejected")
	}
}

func TestParseEnvelopeRejectsStaleShape(t *testing.T) {
	cases := [][]byte{
		[]byte(`{}`),
		[]byte(`{"version":2,"request_id":"00000000-0000-4000-8000-000000000000","issued_at":0,"token":"a.b","body":{}}`),
		[]byte(`{"version":1,"request_id":"nope","issued_at":0,"token":"a.b","body":{}}`),
		[]byte(`{"version":1,"request_id":"00000000-0000-4000-8000-000000000000","issued_at":0,"token":"","body":{}}`),
		[]byte(`{"version":1,"request_id":"00000000-0000-4000-8000-000000000000","issued_at":0,"token":"a.b","body":[]}`),
	}
	for index, input := range cases {
		if _, err := parseEnvelope(input); err == nil {
			t.Fatalf("case %d must be rejected", index)
		}
	}
}

func TestSealedErrorShape(t *testing.T) {
	encoded := newSealedError("unauthorized", "token rejected", 401).bytes()
	parseBack := string(encoded)
	for _, want := range []string{`"version":1`, `"code":"unauthorized"`, `"status":401`} {
		if !bytes.Contains([]byte(parseBack), []byte(want)) {
			t.Fatalf("sealed error missing %s: %s", want, parseBack)
		}
	}
}

func TestWipeZeroes(t *testing.T) {
	buffer := []byte("secret")
	wipe(buffer)
	for _, character := range buffer {
		if character != 0 {
			t.Fatal("wipe left data behind")
		}
	}
}

func TestDecodeKeyAcceptsBothAlphabets(t *testing.T) {
	raw := bytes.Repeat([]byte{0xab}, KeyLen)
	if _, err := DecodeKey(encodeBase64URL(raw), KeyLen); err != nil {
		t.Fatalf("base64url: %v", err)
	}
	if _, err := DecodeKey(encodeBase64Std(raw), KeyLen); err != nil {
		t.Fatalf("base64: %v", err)
	}
	if _, err := DecodeKey("short", KeyLen); err == nil {
		t.Fatal("a short key must be rejected")
	}
}

func TestUUIDsAreGeneratedAndValidated(t *testing.T) {
	id, err := newUUID()
	if err != nil {
		t.Fatalf("uuid: %v", err)
	}
	if !isUUID(id) {
		t.Fatalf("generated id is not canonical: %s", id)
	}
	for _, bad := range []string{"", "00000000-0000-4000-8000-00000000000", "00000000000040008000000000000000", "00000000-0000-4000-8000-00000000000g"} {
		if isUUID(bad) {
			t.Fatalf("%q must be rejected", bad)
		}
	}
	_ = time.Now
}
