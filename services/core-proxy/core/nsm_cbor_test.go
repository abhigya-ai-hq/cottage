package core

import (
	"bytes"
	"encoding/binary"
	"testing"
)

func TestNSMRequestEncoding(t *testing.T) {
	nonce := bytes.Repeat([]byte{0x01}, NonceLen)
	publicKey := bytes.Repeat([]byte{0x02}, KeyLen)
	encoded := NSMDocumentRequest{Nonce: nonce, PublicKey: publicKey}.Encode()

	// The NSM driver expects {"Attestation": {nonce, public_key}}.
	if encoded[0] != 0xa1 {
		t.Fatalf("expected a one-entry outer map, got 0x%02x", encoded[0])
	}
	if !bytes.Contains(encoded, []byte("Attestation")) {
		t.Fatal("request must carry the Attestation envelope")
	}
	if !bytes.Contains(encoded, []byte("nonce")) {
		t.Fatal("request must carry a nonce")
	}
	if !bytes.Contains(encoded, []byte("public_key")) {
		t.Fatal("request must carry a public key")
	}
	if bytes.Contains(encoded, []byte("user_data")) {
		t.Fatal("request must omit user_data")
	}
	if !bytes.Contains(encoded, nonce) {
		t.Fatal("request must carry the nonce bytes")
	}
}

func TestNSMDocumentDecoding(t *testing.T) {
	document := bytes.Repeat([]byte{0x09}, 64)
	response := cborBytesWrapper(document)

	decoded, err := DecodeNSMDocument(response)
	if err != nil {
		t.Fatalf("decode: %v", err)
	}
	if !bytes.Equal(decoded, document) {
		t.Fatal("document bytes changed")
	}
}

func TestNSMDocumentDecodingRejectsGarbage(t *testing.T) {
	document := bytes.Repeat([]byte{0x09}, 64)
	unwrapped := []byte{0xa1}
	unwrapped = append(unwrapped, cborText("document")...)
	unwrapped = append(unwrapped, cborBytes(document)...)
	for _, input := range [][]byte{nil, {0xa1}, {0xa1, 0x68, 'x'}, {0xff, 0xff}, unwrapped} {
		if _, err := DecodeNSMDocument(input); err == nil {
			t.Fatalf("%x must be rejected", input)
		}
	}
}

// cborBytesWrapper builds {"Attestation": {"document": document}} as the NSM
// driver answers.
func cborBytesWrapper(document []byte) []byte {
	inner := []byte{0xa1}
	inner = append(inner, cborText("document")...)
	inner = append(inner, cborBytes(document)...)
	out := []byte{0xa1}
	out = append(out, cborText("Attestation")...)
	out = append(out, inner...)
	return out
}

func TestFrameHeaderIsBigEndian(t *testing.T) {
	if !bytes.Equal(frameHeader(258), []byte{0, 0, 1, 2}) {
		t.Fatalf("frame header is not big endian: %x", frameHeader(258))
	}
	if binary.BigEndian.Uint32(frameHeader(1)) != 1 {
		t.Fatal("frame header round trip failed")
	}
}
